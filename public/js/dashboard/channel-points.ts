import { ApiError, fetchWithAuth } from '../common/api.js';
import { showToast } from '../common/ui.js';
import { apiErrorMessage, getLocale, t } from '../common/i18n.js';
import type { DashboardContext, DashboardServices } from './types.js';

/**
 * Content policy configuration
 */
interface ContentPolicy {
  blockLinks: boolean;
  bannedWords: string[];
}

/**
 * Channel Points reward configuration
 */
interface ChannelPointsConfig {
  enabled: boolean;
  title: string;
  cost: number;
  prompt: string;
  skipQueue: boolean;
  limitsEnabled: boolean;
  cooldownSeconds: number;
  perStreamLimit: number;
  perUserPerStreamLimit: number;
  rewardId?: string;
  /** AltStream: the reward that the streamer picked. */
  altstreamTtsRewardId?: string | null;
  lastSyncedAt?: string;
  contentPolicy?: ContentPolicy;
}

/**
 * One reward from `/api/rewards/all`. AltStream sends `cost: null` when the
 * list does not carry a price.
 */
interface RewardListItem {
  id: string;
  title: string;
  cost: number | null;
}

interface RewardListResponse {
  rewards?: RewardListItem[];
}

/**
 * API response for loading Channel Points configuration
 */
interface ChannelPointsData {
  channelPoints?: ChannelPointsConfig;
}

/**
 * API response for saving Channel Points configuration
 */
interface SaveResponse {
  channelPoints?: {
    rewardId?: string;
  };
  rewardId?: string;
  error?: string;
}

/**
 * API response for testing Channel Points redemption
 */
interface TestResponse {
  status?: string;
  error?: string;
}

/**
 * API response for deleting Channel Points reward
 */
interface DeleteResponse {
  error?: string;
}

/**
 * Dependencies for Channel Points module
 */
interface ChannelPointsDependencies {
  onSettingsRefresh?: () => Promise<void>;
}

/**
 * Channel Points module return type
 */
export interface ChannelPointsModule {
  load: () => Promise<void>;
}

/**
 * Channel Points reward management.
 */
export function initChannelPointsModule(
  context: DashboardContext,
  services: DashboardServices,
  deps: ChannelPointsDependencies = {}
): ChannelPointsModule {
  const { apiBaseUrl, testMode } = context;
  const { getSessionToken } = services;
  const { onSettingsRefresh } = deps;

  const cpEnabled = document.getElementById('cp-enabled') as HTMLInputElement | null;
  const cpTitle = document.getElementById('cp-title') as HTMLInputElement | null;
  const cpCost = document.getElementById('cp-cost') as HTMLInputElement | null;
  const cpPrompt = document.getElementById('cp-prompt') as HTMLTextAreaElement | null;
  const cpSkipQueue = document.getElementById('cp-skip-queue') as HTMLInputElement | null;
  const cpLimitsEnabled = document.getElementById('cp-limits-enabled') as HTMLInputElement | null;
  const cpCooldown = document.getElementById('cp-cooldown') as HTMLInputElement | null;
  const cpPerStream = document.getElementById('cp-per-stream') as HTMLInputElement | null;
  const cpPerUser = document.getElementById('cp-per-user') as HTMLInputElement | null;
  const cpBlockLinks = document.getElementById('cp-block-links') as HTMLInputElement | null;
  const cpBannedWords = document.getElementById('cp-banned-words') as HTMLTextAreaElement | null;
  const cpSaveBtn = document.getElementById('cp-save') as HTMLButtonElement | null;
  const cpTestBtn = document.getElementById('cp-test') as HTMLButtonElement | null;
  const cpDeleteBtn = document.getElementById('cp-delete') as HTMLButtonElement | null;
  const cpMsg = document.getElementById('cp-msg') as HTMLElement | null;
  const cpStatusLine = document.getElementById('cp-status-line') as HTMLElement | null;
  // AltStream: the streamer picks a reward that already exists on AltStream.
  const cpAltReward = document.getElementById('cp-altstream-reward') as HTMLSelectElement | null;
  const cpAltRefresh = document.getElementById('cp-altstream-refresh') as HTMLButtonElement | null;
  const cpAltStatus = document.getElementById('cp-altstream-status') as HTMLElement | null;
  const cpStopBtn = document.getElementById('cp-stop') as HTMLButtonElement | null;
  // The reward id that the server holds. The list may not contain it any more.
  let storedAltstreamRewardId = '';

  const isAltstream = (): boolean => services.getLoggedInUser()?.platform === 'altstream';

  let lastSaveAt = 0;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  const MIN_INTERVAL_MS = 1500;
  const DEBOUNCE_MS = 800;

  if (cpSaveBtn) cpSaveBtn.addEventListener('click', () => saveChannelPointsConfig(false));
  if (cpTestBtn) cpTestBtn.addEventListener('click', testChannelPointsRedeem);
  if (cpDeleteBtn) cpDeleteBtn.addEventListener('click', deleteChannelPointsReward);
  if (cpStopBtn) cpStopBtn.addEventListener('click', deleteChannelPointsReward);
  if (cpAltRefresh) cpAltRefresh.addEventListener('click', () => void loadAltstreamRewards());

  bindAutoSave();

  /**
   * "<reward> · Last synced: <time>", assembled from the catalog so the
   * separator and the label are the translator's to place.
   */
  function renderStatusLine(rewardId?: string | null, syncedAt?: string | null): string {
    const reward = rewardId ? t('msg.cp.rewardId', { id: rewardId }) : t('msg.cp.noReward');
    const time = syncedAt === undefined
      ? new Date().toLocaleTimeString(getLocale())
      : (syncedAt ? new Date(syncedAt).toLocaleTimeString(getLocale()) : t('msg.cp.never'));
    return t('msg.cp.lastSynced', { reward, time });
  }

  return {
    load: async () => {
      if (isAltstream()) await loadAltstreamRewards();
      await loadChannelPointsConfig();
    },
  };

  function setAltStatus(message: string): void {
    if (cpAltStatus) cpAltStatus.textContent = message;
  }

  /** The text of one option: the title, with the price when AltStream gave one. */
  function rewardLabel(reward: RewardListItem): string {
    return reward.cost === null || reward.cost === undefined
      ? t('msg.cp.rewardOptionNoCost', { title: reward.title })
      : t('msg.cp.rewardOption', { title: reward.title, cost: reward.cost });
  }

  /** Fill the picker. The stored reward stays selectable even if the list lost it, so that a refresh never changes the choice. */
  function renderAltstreamRewards(rewards: RewardListItem[]): void {
    if (!cpAltReward) return;
    cpAltReward.replaceChildren();
    const none = document.createElement('option');
    none.value = '';
    none.textContent = t('msg.cp.rewardNone');
    cpAltReward.appendChild(none);
    for (const reward of rewards) {
      const option = document.createElement('option');
      option.value = reward.id;
      option.textContent = rewardLabel(reward);
      cpAltReward.appendChild(option);
    }
    if (storedAltstreamRewardId && !rewards.some(r => r.id === storedAltstreamRewardId)) {
      const missing = document.createElement('option');
      missing.value = storedAltstreamRewardId;
      missing.textContent = t('msg.cp.rewardMissing', { id: storedAltstreamRewardId });
      cpAltReward.appendChild(missing);
    }
    cpAltReward.value = storedAltstreamRewardId;
  }

  async function loadAltstreamRewards(): Promise<void> {
    if (!cpAltReward) return;
    if (testMode) {
      renderAltstreamRewards([{ id: 'demo-reward', title: 'Say it', cost: 100 }]);
      return;
    }
    setAltStatus(t('msg.cp.rewardsLoading'));
    cpAltReward.setAttribute('aria-busy', 'true');
    try {
      const res = await fetchWithAuth(`${apiBaseUrl}/api/rewards/all`, { method: 'GET' });
      const data = await res.json() as RewardListResponse;
      const rewards = Array.isArray(data.rewards) ? data.rewards : [];
      renderAltstreamRewards(rewards);
      setAltStatus(rewards.length === 0 ? t('msg.cp.rewardsEmpty') : t('msg.cp.rewardsLoaded', { count: rewards.length }));
    } catch (error) {
      console.warn('Failed to list AltStream rewards:', error);
      setAltStatus(error instanceof ApiError ? apiErrorMessage(error.body, 'msg.cp.rewardsFailed') : t('msg.cp.rewardsFailed'));
    } finally {
      cpAltReward.removeAttribute('aria-busy');
    }
  }

  async function loadChannelPointsConfig(): Promise<void> {
    if (testMode) {
      if (cpEnabled) cpEnabled.checked = false;
      if (cpStatusLine) cpStatusLine.textContent = t('msg.cp.noRewardTestMode');
      return;
    }

    try {
      const res = await fetchWithAuth(`${apiBaseUrl}/api/rewards/tts`, {
        method: 'GET',
        credentials: 'include'
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        console.warn('Failed to load Channel Points config:', err);
        return;
      }

      const data = await res.json() as ChannelPointsData;
      const cp = data.channelPoints || {} as ChannelPointsConfig;
      if (isAltstream()) {
        storedAltstreamRewardId = cp.altstreamTtsRewardId || '';
        if (cpAltReward) {
          // Add the stored reward if the list does not have it, then select it.
          if (storedAltstreamRewardId && ![...cpAltReward.options].some(o => o.value === storedAltstreamRewardId)) {
            const missing = document.createElement('option');
            missing.value = storedAltstreamRewardId;
            missing.textContent = t('msg.cp.rewardMissing', { id: storedAltstreamRewardId });
            cpAltReward.appendChild(missing);
          }
          cpAltReward.value = storedAltstreamRewardId;
        }
      }
      const policy = cp.contentPolicy || {} as ContentPolicy;
      if (cpEnabled) cpEnabled.checked = !!cp.enabled;
      if (cpTitle) cpTitle.value = cp.title ?? 'Text-to-Speech Message';
      if (cpCost) cpCost.value = String(cp.cost ?? 500);
      if (cpPrompt) cpPrompt.value = cp.prompt ?? 'Enter a message to be read aloud';
      if (cpSkipQueue) cpSkipQueue.checked = cp.skipQueue !== false;
      if (cpLimitsEnabled) cpLimitsEnabled.checked = cp.limitsEnabled ?? (cp.perStreamLimit > 0 || cp.perUserPerStreamLimit > 0);
      if (cpCooldown) cpCooldown.value = String(cp.limitsEnabled ? Math.max(1, cp.cooldownSeconds ?? 1) : (cp.cooldownSeconds ?? 0));
      if (cpPerStream) cpPerStream.value = cp.perStreamLimit > 0 ? String(cp.perStreamLimit) : '';
      if (cpPerUser) cpPerUser.value = cp.perUserPerStreamLimit > 0 ? String(cp.perUserPerStreamLimit) : '';
      if (cpBlockLinks) cpBlockLinks.checked = policy.blockLinks ?? false;
      if (cpBannedWords) cpBannedWords.value = (policy.bannedWords || []).join(', ');
      if (cpMsg) cpMsg.className = 'text-muted';
      if (cpStatusLine) {
        cpStatusLine.textContent = renderStatusLine(isAltstream() ? cp.altstreamTtsRewardId : cp.rewardId, cp.lastSyncedAt ?? null);
      }
    } catch (error) {
      console.warn('Failed to load Channel Points config:', error);
    }
  }

  async function saveChannelPointsConfig(isAuto: boolean = false): Promise<void> {
    if (testMode) {
      showToast(t('msg.cp.savedTestMode'), 'success');
      if (cpStatusLine) cpStatusLine.textContent = renderStatusLine();
      return;
    }
    if (!getSessionToken()) {
      showToast(t('msg.auth.required'), 'error');
      return;
    }

    if (isAltstream()) {
      await saveAltstreamReward(isAuto);
      return;
    }

    const payload: Omit<ChannelPointsConfig, 'rewardId' | 'lastSyncedAt'> = {
      enabled: !!cpEnabled?.checked,
      title: cpTitle?.value || 'Text-to-Speech Message',
      cost: parseInt(cpCost?.value || '500', 10),
      prompt: cpPrompt?.value || 'Enter a message to be read aloud',
      skipQueue: !!cpSkipQueue?.checked,
      limitsEnabled: !!cpLimitsEnabled?.checked,
      cooldownSeconds: parseInt(cpCooldown?.value || '0', 10),
      perStreamLimit: parseInt((cpPerStream?.value || '').toString().trim() || '0', 10),
      perUserPerStreamLimit: parseInt((cpPerUser?.value || '').toString().trim() || '0', 10),
      contentPolicy: {
        blockLinks: !!cpBlockLinks?.checked,
        bannedWords: (cpBannedWords?.value || '')
          .split(',')
          .map(word => word.trim())
          .filter(Boolean)
      }
    };

    if (!isAuto) {
      showToast(t('msg.cp.saving'), 'info');
    }

    try {
      const res = await fetchWithAuth(`${apiBaseUrl}/api/rewards/tts`, {
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({})) as SaveResponse;
      if (!res.ok) {
        showToast(apiErrorMessage(data, 'msg.cp.saveFailed'), 'error');
        return;
      }
      showToast(t('msg.cp.saved'), 'success');
      if (cpStatusLine) {
        cpStatusLine.textContent = renderStatusLine(data.channelPoints?.rewardId || data.rewardId);
      }
      await loadChannelPointsConfig();
      await onSettingsRefresh?.();
    } catch (error) {
      console.error('Failed to save Channel Points config:', error);
      showToast(t('msg.cp.saveFailed'), 'error');
    }
  }

  /**
   * AltStream: save the reward that the streamer picked. The server checks that
   * the reward exists on the channel. It makes and changes nothing on AltStream.
   */
  async function saveAltstreamReward(isAuto: boolean): Promise<void> {
    const rewardId = cpAltReward?.value || '';
    let enabled = !!cpEnabled?.checked;
    if (enabled && !rewardId) {
      // No reward to use. Switch back off and say why.
      if (cpEnabled) cpEnabled.checked = false;
      showToast(t('msg.cp.pickReward'), 'warning');
      // Nothing is stored yet, so there is nothing to save.
      if (!storedAltstreamRewardId) return;
      // The server still uses the stored reward. Save the switch-off, so that
      // the form and the server agree.
      enabled = false;
    }
    const payload = {
      enabled,
      altstreamRewardId: rewardId || undefined,
      skipQueue: !!cpSkipQueue?.checked,
      contentPolicy: {
        blockLinks: !!cpBlockLinks?.checked,
        bannedWords: (cpBannedWords?.value || '')
          .split(',')
          .map(word => word.trim())
          .filter(Boolean),
      },
    };
    if (!isAuto) showToast(t('msg.cp.saving'), 'info');
    try {
      await fetchWithAuth(`${apiBaseUrl}/api/rewards/tts`, {
        method: 'PUT',
        credentials: 'include',
        body: JSON.stringify(payload),
      });
      showToast(t('msg.cp.saved'), 'success');
      await loadChannelPointsConfig();
      await onSettingsRefresh?.();
    } catch (error) {
      console.error('Failed to save the AltStream reward:', error);
      showToast(error instanceof ApiError ? apiErrorMessage(error.body, 'msg.cp.saveFailed') : t('msg.cp.saveFailed'), 'error');
      // The save did not happen. Show what the server has, not the unsaved form.
      await loadChannelPointsConfig().catch(() => undefined);
    }
  }

  async function testChannelPointsRedeem(): Promise<void> {
    if (testMode) {
      const text = prompt(t('msg.cp.testPrompt'));
      if (text) showToast(t('msg.cp.testCompletedTestMode'), 'success');
      return;
    }
    if (!getSessionToken()) {
      showToast(t('msg.auth.required'), 'error');
      return;
    }
    const text = prompt(t('msg.cp.testPrompt'));
    if (!text) return;
    try {
      showToast(t('msg.cp.testing'), 'info');
      const res = await fetchWithAuth(`${apiBaseUrl}/api/rewards/tts/test`, {
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({ text })
      });
      const data = await res.json().catch(() => ({})) as TestResponse;
      showToast(t('msg.cp.testCompleted', { status: data.status || 'ok' }), 'success');
    } catch (e) {
      // fetchWithAuth throws for every answer that is not 2xx. The body says
      // why the message was refused: a link, a banned word, or its length.
      showToast(e instanceof ApiError ? apiErrorMessage(e.body, 'msg.cp.testFailed') : t('msg.cp.testFailed'), 'error');
    }
  }

  async function deleteChannelPointsReward(): Promise<void> {
    if (testMode) {
      if (cpEnabled) cpEnabled.checked = false;
      if (cpStatusLine) cpStatusLine.textContent = renderStatusLine();
      showToast(t('msg.cp.deletedTestMode'), 'success');
      return;
    }
    if (!getSessionToken()) {
      showToast(t('msg.auth.required'), 'error');
      return;
    }
    if (!confirm(t(isAltstream() ? 'msg.cp.confirmStop' : 'msg.cp.confirmDelete'))) return;
    try {
      showToast(t('msg.cp.deleting'), 'info');
      const res = await fetchWithAuth(`${apiBaseUrl}/api/rewards/tts`, {
        method: 'DELETE',
        credentials: 'include'
      });
      const data = await res.json().catch(() => ({})) as DeleteResponse;
      if (!res.ok) {
        showToast(apiErrorMessage(data, 'msg.cp.deleteFailed'), 'error');
        return;
      }
      if (cpEnabled) cpEnabled.checked = false;
      if (cpStatusLine) cpStatusLine.textContent = renderStatusLine();
      showToast(t(isAltstream() ? 'msg.cp.stopped' : 'msg.cp.deleted'), 'success');
      if (isAltstream()) storedAltstreamRewardId = '';
      await loadChannelPointsConfig();
      await onSettingsRefresh?.();
    } catch (e) {
      showToast(t('msg.cp.deleteFailed'), 'error');
    }
  }

  function bindAutoSave(): void {
    const bind = (el: HTMLElement | null, events: string[] = ['input', 'change']): void => {
      if (!el) return;
      events.forEach(evt => el.addEventListener(evt, scheduleAutoSave));
    };

    bind(cpEnabled, ['change']);
    bind(cpAltReward, ['change']);
    bind(cpTitle);
    bind(cpCost);
    bind(cpPrompt);
    bind(cpSkipQueue, ['change']);
    bind(cpLimitsEnabled, ['change']);
    bind(cpCooldown);
    bind(cpPerStream);
    bind(cpPerUser);
    bind(cpBlockLinks, ['change']);
    bind(cpBannedWords);

    const normalizeZeroToBlank = (el: HTMLInputElement | null): void => {
      if (!el) return;
      el.addEventListener('change', () => {
        if ((el.value || '').trim() === '0') {
          el.value = '';
        }
      });
    };
    normalizeZeroToBlank(cpPerStream);
    normalizeZeroToBlank(cpPerUser);

    if (cpCooldown) {
      cpCooldown.addEventListener('change', () => {
        const v = parseInt(cpCooldown.value || '0', 10);
        if (cpLimitsEnabled?.checked && v === 0) {
          cpCooldown.value = '1';
        }
      });
    }
  }

  function scheduleAutoSave(): void {
    const now = Date.now();
    const wait = Math.max(DEBOUNCE_MS, MIN_INTERVAL_MS - (now - lastSaveAt));

    if (timerId) {
      clearTimeout(timerId);
    }

    timerId = setTimeout(async () => {
      timerId = null;
      lastSaveAt = Date.now();
      await saveChannelPointsConfig(true);
    }, wait);
  }
}
