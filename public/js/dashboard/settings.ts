import { showToast } from '../common/ui.js';
import { channelNameFor } from '../common/auth.js';
import { apiErrorMessage, displayError, fillLanguageSelect, getLocale, languageBoostOptions, t } from '../common/i18n.js';
import { debounce } from '../common/utils.js';
import { performVoiceTest, TTSPayload, PlayerElements, HintElements } from '../common/voice-preview.js';
import { VoicePicker } from '../common/voice-picker.js';
import { buildVoiceCatalog, languageName, loadVoiceCatalog, type VoiceCatalog } from '../common/voice-catalog.js';
import {
  MESSAGE_LENGTH_MAX, MESSAGE_LENGTH_MIN, SOUND_TAGS, SPOTLIGHT_GUIDANCE_MAX, STYLE_MAX_LENGTH, VALID_EMOTIONS,
  createStepControl, createStylePresets, emotionStyleText, stepLabel, styleSummary,
  type StepControl, type StylePresetControl,
} from '../common/tts-options.js';
import { DashboardServices, SpotlightPick, TtsSettings } from './types.js';
import { SettingsApi } from './services/settings-api.js';
import { VoiceCalibration } from './components/voice-calibration.js';
import type { StoredIgnoreValue } from '../common/ignoreEntries.js';
import type { StoredMutedRewardValue } from './muted-rewards.js';

const previewState = {
  cachedAudioUrl: null as string | null,
};

export interface SettingsModuleContext {
  apiPrefix: string;
  testMode: boolean;
}

export interface SettingsModuleDependencies {
  displayIgnoreList: (type: 'tts', entries: Record<string, StoredIgnoreValue>) => void;
  displayBannedWords: (words: string[]) => void;
  displayPronunciations: (entries: Record<string, string>) => void;
  displayMutedRewards: (muted: Record<string, StoredMutedRewardValue>, ttsRewardId?: string | null) => void;
}

export interface SettingsModule {
  initialize: () => Promise<void>;
  loadSettings: () => Promise<void>;
}

export function initSettingsModule(
  context: SettingsModuleContext,
  services: DashboardServices,
  dependencies: SettingsModuleDependencies
): SettingsModule {
  const { apiPrefix, testMode } = context;
  const { getLoggedInUser, getSessionToken } = services;
  const { displayIgnoreList } = dependencies;

  const api = new SettingsApi(apiPrefix, getSessionToken);

  // Settings Panel Elements
  const defaultStylePresets = document.getElementById('default-style-presets') as HTMLElement | null;
  const defaultStyleInput = document.getElementById('default-style') as HTMLInputElement | null;
  const defaultStyleCount = document.getElementById('default-style-count') as HTMLElement | null;
  const soundTagsList = document.getElementById('sound-tags-list') as HTMLElement | null;
  const defaultVolumeSlider = document.getElementById('default-volume') as HTMLInputElement | null;
  const volumeValueSpan = document.getElementById('volume-value') as HTMLSpanElement | null;
  const resetVolumeBtn = document.getElementById('reset-volume-btn') as HTMLButtonElement | null;
  const defaultLanguageSelect = document.getElementById('default-language') as HTMLSelectElement | null;

  if (defaultLanguageSelect) {
    fillLanguageSelect(defaultLanguageSelect);
  }
  const emoteModeSelect = document.getElementById('emote-mode') as HTMLSelectElement | null;

  const ttsEnabledCheckbox = document.getElementById('tts-enabled') as HTMLInputElement | null;
  const botRespondsInChatCheckbox = document.getElementById('bot-responds-in-chat') as HTMLInputElement | null;
  const ttsModeSelect = document.getElementById('tts-mode') as HTMLSelectElement | null;
  const ttsModeSummaries = document.querySelectorAll<HTMLElement>('[data-tts-mode-summary]');
  const ttsPermissionSelect = document.getElementById('tts-permission') as HTMLSelectElement | null;
  const eventsEnabledCheckbox = document.getElementById('events-enabled') as HTMLInputElement | null;
  const allowViewerPreferencesCheckbox = document.getElementById('allow-viewer-preferences') as HTMLInputElement | null;
  const readFullUrlsCheckbox = document.getElementById('read-full-urls') as HTMLInputElement | null;
  const pronunciationEnabledCheckbox = document.getElementById('pronunciation-enabled') as HTMLInputElement | null;
  const profanityFilterCheckbox = document.getElementById('profanity-filter-enabled') as HTMLInputElement | null;
  const readCheerMessagesCheckbox = document.getElementById('read-cheer-messages') as HTMLInputElement | null;
  const readCheerMessagesModeNote = document.getElementById('read-cheer-messages-mode-note') as HTMLElement | null;
  const bitsAmountInput = document.getElementById('bits-amount') as HTMLInputElement | null;
  const maxMessageLengthInput = document.getElementById('max-message-length') as HTMLInputElement | null;
  // The limit that the server holds, so that a value is not saved twice.
  let storedMaxMessageLength: number | null = null;
  let lastStoredReadCheerMessages = true;
  const readCommandMessagesCheckbox = document.getElementById('read-command-messages') as HTMLInputElement | null;
  const readCommandMessagesModeNote = document.getElementById('read-command-messages-mode-note') as HTMLElement | null;
  let lastStoredReadCommandMessages = true;
  const anonymizeFollowersCheckbox = document.getElementById('anonymize-followers') as HTMLInputElement | null;
  const readBotMessagesCheckbox = document.getElementById('read-bot-messages') as HTMLInputElement | null;

  // Spotlight group, shown only while the mode is Spotlight
  const spotlightGroup = document.getElementById('spotlight-settings') as HTMLElement | null;
  const spotlightGuidanceInput = document.getElementById('spotlight-guidance') as HTMLTextAreaElement | null;
  const spotlightGuidanceCount = document.getElementById('spotlight-guidance-count') as HTMLElement | null;
  const spotlightCardCheckbox = document.getElementById('spotlight-card') as HTMLInputElement | null;
  const spotlightPicksDetails = document.getElementById('spotlight-picks') as HTMLDetailsElement | null;
  const spotlightPicksRefresh = document.getElementById('spotlight-picks-refresh') as HTMLButtonElement | null;
  const spotlightPicksStatus = document.getElementById('spotlight-picks-status') as HTMLElement | null;
  const spotlightPicksList = document.getElementById('spotlight-picks-list') as HTMLElement | null;

  // YouTube integration elements
  const youtubeEnabledCheckbox = document.getElementById('youtube-enabled') as HTMLInputElement | null;
  const youtubeHandleInput = document.getElementById('youtube-handle') as HTMLInputElement | null;

  const saveSettingsBtn = document.getElementById('save-settings-btn') as HTMLButtonElement | null;

  const voiceTestTextInput = document.getElementById('voice-test-text') as HTMLTextAreaElement | null;
  const voiceTestBtn = document.getElementById('voice-test-btn') as HTMLButtonElement | null;

  if (voiceTestBtn) voiceTestBtn.disabled = true;

  let isInitializing = true;
  let lastSuccessToastAt = 0;
  let settingsInitializedPromiseResolve: (() => void) | undefined;
  const settingsInitializedPromise = new Promise<void>((resolve) => {
    settingsInitializedPromiseResolve = resolve;
  });

  let catalog: VoiceCatalog = buildVoiceCatalog([]);
  let currentVoiceVolumes: Record<string, number> = {};
  // The emotion and the style as the server holds them. The page writes only
  // the style. An emotion is a setting of the old provider that an old record
  // can still hold. The box shows it as words, and a save of the style removes it.
  let storedEmotion = 'neutral';
  let storedStyle = '';
  let stylePresets: StylePresetControl | null = null;
  // The saves of the style go out one at a time, in the order of the clicks.
  // With two requests in flight, the older text can arrive last and stay stored.
  // Declared above the `return`, because a `let` below it never gets its value.
  let styleSaveQueue: Promise<unknown> = Promise.resolve();
  let disabledSoundTags = new Set<string>();
  // The guidance as the server holds it. Its saves go out one at a time, like the style.
  let storedSpotlightGuidance = '';
  let spotlightGuidanceSaveQueue: Promise<unknown> = Promise.resolve();
  // A newer load of the pick log owns the list. An older answer is dropped.
  let spotlightPicksRequest = 0;

  // Components
  let defaultVoiceDropdown: VoicePicker | null = null;
  let calibrationVoiceDropdown: VoicePicker | null = null;
  let voiceCalibration: VoiceCalibration | null = null;
  let pitchControl: StepControl | null = null;
  let speedControl: StepControl | null = null;

  return {
    async initialize(): Promise<void> {
      await initializeSettingsPanel();
    },
    loadSettings: () => loadBotSettings(),
  };

  function maybeSuccessToast(message: string): void {
    const now = Date.now();
    if (now - lastSuccessToastAt > 5000) {
      showToast(message, 'success');
      lastSuccessToastAt = now;
    }
  }

  function getChannelName(): string | undefined {
    return channelNameFor(getLoggedInUser());
  }

  /** Save one setting. A failure ends in a toast. Resolves to true when the server holds the value. */
  async function saveSettingWrapper(key: string, value: any, label: string): Promise<boolean> {
    if (isInitializing) return false;
    const channelName = getChannelName();
    if (testMode) {
      maybeSuccessToast(t('msg.action.saved'));
      return true;
    }
    if (!channelName) {
      showToast(t('msg.auth.signedOut'), 'error');
      return false;
    }
    try {
      await api.saveTtsSetting(channelName, key, value);
      maybeSuccessToast(t('msg.action.saved'));
      return true;
    } catch (e) {
      const err = e as Error;
      showToast(t('msg.settings.saveFailed', { label, reason: displayError(err) }), 'error');
      return false;
    }
  }

  function saveStyleSetting(value: string, label: string): Promise<boolean> {
    const run = styleSaveQueue.then(() => saveSettingWrapper('style', value, label));
    styleSaveQueue = run;
    return run;
  }

  /** The voice that the channel uses: the stored one, else the default that the API reports. */
  function currentVoiceId(): string {
    return defaultVoiceDropdown?.getValue() || catalog.defaultVoiceId;
  }

  function saveVoiceVolume(vol: number): void {
    const voiceId = currentVoiceId();
    // No stored voice and no catalog: there is no ID to key the volume by.
    if (!voiceId) return;
    currentVoiceVolumes[voiceId] = vol;
    voiceCalibration?.updateVolumes(currentVoiceVolumes); // Sync calibration component
    saveSettingWrapper(`voiceVolumes.${voiceId}`, vol, t('msg.setting.voiceVolume'));
  }

  function currentStyle(): string {
    return (defaultStyleInput?.value || '').trim().slice(0, STYLE_MAX_LENGTH);
  }

  /** The words that the box shows for the stored values. */
  function shownStyle(): string {
    return storedStyle || emotionStyleText(storedEmotion);
  }

  function updateStyleCount(): void {
    if (!defaultStyleCount) return;
    defaultStyleCount.textContent = t('msg.style.count', {
      count: (defaultStyleInput?.value || '').length,
      max: STYLE_MAX_LENGTH,
    });
  }

  function showStyle(): void {
    if (defaultStyleInput) defaultStyleInput.value = shownStyle();
    updateStyleCount();
    stylePresets?.refresh();
  }

  function saveStyle(): void {
    const style = currentStyle();
    if (style === shownStyle()) return;
    const previousEmotion = storedEmotion;
    const previousStyle = storedStyle;
    // The server removes the emotion of an old record when it saves a style,
    // so an empty box means no style at all.
    storedEmotion = 'neutral';
    storedStyle = style;
    updateSidebarPreview();
    void saveStyleSetting(style, t('msg.setting.style')).then((saved) => {
      // A newer change owns the values now.
      if (saved || storedStyle !== style) return;
      // The server still holds the previous values.
      storedEmotion = previousEmotion;
      storedStyle = previousStyle;
      // Text that the person still types stays in the box, so that the next blur
      // sends it again. In every other case (a removed style, a click on a chip)
      // no blur follows, so the box, the chips and the sidebar go back to the
      // stored style.
      if (!style || document.activeElement !== defaultStyleInput) showStyle();
      updateSidebarPreview();
    });
  }

  /** The typed guidance on one line, as the server stores it. */
  function currentSpotlightGuidance(): string {
    return (spotlightGuidanceInput?.value || '').replace(/\s+/g, ' ').trim().slice(0, SPOTLIGHT_GUIDANCE_MAX);
  }

  function updateSpotlightGuidanceCount(): void {
    if (!spotlightGuidanceCount) return;
    spotlightGuidanceCount.textContent = t('msg.style.count', {
      count: (spotlightGuidanceInput?.value || '').length,
      max: SPOTLIGHT_GUIDANCE_MAX,
    });
  }

  function showSpotlightGuidance(): void {
    if (spotlightGuidanceInput) spotlightGuidanceInput.value = storedSpotlightGuidance;
    updateSpotlightGuidanceCount();
  }

  function saveSpotlightGuidance(): void {
    const guidance = currentSpotlightGuidance();
    if (guidance === storedSpotlightGuidance) return;
    const previous = storedSpotlightGuidance;
    storedSpotlightGuidance = guidance;
    const run = spotlightGuidanceSaveQueue.then(() => saveSettingWrapper('spotlightGuidance', guidance, t('msg.setting.spotlightGuidance')));
    spotlightGuidanceSaveQueue = run;
    void run.then((saved) => {
      // A newer change owns the value now.
      if (saved || storedSpotlightGuidance !== guidance) return;
      // The server still holds the previous guidance. Text that the person still
      // types stays in the box, so that the next blur sends it again.
      storedSpotlightGuidance = previous;
      if (!guidance || document.activeElement !== spotlightGuidanceInput) showSpotlightGuidance();
    });
  }

  function setSpotlightPicksStatus(text: string, isError = false): void {
    if (!spotlightPicksStatus) return;
    spotlightPicksStatus.textContent = text;
    spotlightPicksStatus.classList.toggle('text-danger', isError);
    spotlightPicksStatus.classList.toggle('text-muted', !isError);
  }

  function formatPickTime(at: number): string {
    try {
      return new Date(at).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' });
    } catch {
      return new Date(at).toLocaleString();
    }
  }

  /**
   * Chat text is not trusted: the viewer, the message and the reason all go in
   * through textContent, never as markup.
   */
  function renderSpotlightPicks(picks: SpotlightPick[]): void {
    if (!spotlightPicksList) return;
    spotlightPicksList.replaceChildren();
    for (const pick of picks) {
      const item = document.createElement('li');
      item.className = 'list-group-item spotlight-pick';

      const head = document.createElement('div');
      head.className = 'd-flex justify-content-between gap-2';
      const user = document.createElement('strong');
      user.textContent = pick.user || t('msg.spotlight.unknownUser');
      const time = document.createElement('time');
      time.className = 'small text-muted flex-shrink-0';
      time.dateTime = new Date(pick.at).toISOString();
      time.textContent = formatPickTime(pick.at);
      head.append(user, time);

      const text = document.createElement('p');
      text.className = 'mb-1';
      text.textContent = pick.text;
      item.append(head, text);

      if (pick.reason) {
        const reason = document.createElement('p');
        reason.className = 'small text-muted mb-0';
        reason.textContent = t('msg.spotlight.reason', { reason: pick.reason });
        item.appendChild(reason);
      }
      spotlightPicksList.appendChild(item);
    }
  }

  /** Load the pick log. The status line says what happened: it is the live region. */
  async function loadSpotlightPicks(): Promise<void> {
    if (!spotlightPicksList) return;
    const request = ++spotlightPicksRequest;
    spotlightPicksList.setAttribute('aria-busy', 'true');
    setSpotlightPicksStatus(t('msg.spotlight.loading'));

    let picks: SpotlightPick[] | null = null;
    let failure = t('msg.spotlight.loadFailed');
    if (testMode) {
      picks = [
        { user: 'DemoViewer', userId: null, text: 'Did you plan that clutch on purpose?', reason: 'A real question for the streamer', at: Date.now() - 60_000 },
        { user: 'AnotherViewer', userId: null, text: 'That boss never had a chance.', reason: 'A strong reaction to the moment', at: Date.now() - 600_000 },
      ];
    } else {
      const channelName = getChannelName();
      if (!channelName) {
        failure = t('msg.auth.signedOut');
      } else {
        const response = await api.getSpotlightPicks(channelName);
        if ('picks' in response && Array.isArray(response.picks)) picks = response.picks;
        else if ('error' in response) failure = apiErrorMessage(response, 'msg.spotlight.loadFailed');
      }
    }
    if (request !== spotlightPicksRequest) return;

    spotlightPicksList.removeAttribute('aria-busy');
    if (!picks) {
      // The old list stays: it is still the last that the bot picked.
      setSpotlightPicksStatus(failure, true);
      return;
    }
    renderSpotlightPicks(picks);
    setSpotlightPicksStatus(picks.length === 0
      ? t('msg.spotlight.empty')
      : t('msg.spotlight.count', { count: picks.length }));
  }

  // The group exists only for Spotlight mode. The pick log loads when the list
  // opens, and again when the group appears with the list open, so that it is
  // current when the streamer looks at it. A closed list loads nothing.
  function syncSpotlightGroup(): void {
    if (!spotlightGroup) return;
    const show = ttsModeSelect?.value === 'spotlight';
    const wasHidden = spotlightGroup.hidden;
    spotlightGroup.hidden = !show;
    if (show && wasHidden && spotlightPicksDetails?.open) void loadSpotlightPicks();
  }

  function renderSoundTags(): void {
    if (!soundTagsList) return;
    soundTagsList.replaceChildren();
    for (const tag of SOUND_TAGS) {
      const label = document.createElement('label');
      label.className = 'sound-tag';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.className = 'form-check-input';
      input.checked = !disabledSoundTags.has(tag);
      input.addEventListener('change', () => {
        if (input.checked) disabledSoundTags.delete(tag);
        else disabledSoundTags.add(tag);
        // Catalog order, so the stored array does not depend on the click order.
        saveSettingWrapper('disabledSoundTags', SOUND_TAGS.filter(name => disabledSoundTags.has(name)), t('msg.setting.soundTags'));
      });
      // Tag names are what the viewer types, so they are not translated.
      const name = document.createElement('code');
      name.textContent = `<${tag}>`;
      label.append(input, name);
      soundTagsList.appendChild(label);
    }
  }

  function updateVolumeSlider(voiceId: string): void {
    if (!defaultVolumeSlider || !volumeValueSpan) return;
    const raw = currentVoiceVolumes[voiceId] ?? 1.0;
    const vol = Number.isFinite(raw) ? Math.min(2.0, Math.max(0.1, raw)) : 1.0;
    defaultVolumeSlider.value = String(vol);
    volumeValueSpan.textContent = defaultVolumeSlider.value;
  }

  function setupAutoSaveListeners(): void {
    if (ttsEnabledCheckbox) ttsEnabledCheckbox.addEventListener('change', () => saveSettingWrapper('engineEnabled', !!ttsEnabledCheckbox.checked, t('msg.setting.ttsEngine')));
    if (botRespondsInChatCheckbox) botRespondsInChatCheckbox.addEventListener('change', () => saveSettingWrapper('botRespondsInChat', !!botRespondsInChatCheckbox.checked, t('msg.setting.botRespondsInChat')));
    if (ttsModeSelect) ttsModeSelect.addEventListener('change', () => {
      saveSettingWrapper('mode', ttsModeSelect.value || 'command', t('msg.setting.ttsMode'));
      syncTtsModeSummary();
      syncSpotlightGroup();
      syncReadCheerMessagesToMode();
      syncReadCommandMessagesToMode();
    });
    if (ttsPermissionSelect) ttsPermissionSelect.addEventListener('change', () => saveSettingWrapper('ttsPermissionLevel', ttsPermissionSelect.value || 'everyone', t('msg.setting.ttsPermission')));
    if (eventsEnabledCheckbox) eventsEnabledCheckbox.addEventListener('change', () => saveSettingWrapper('speakEvents', eventsEnabledCheckbox.checked !== false, t('msg.setting.eventAnnouncements')));
    const cheerEventsEnabledCheckbox = document.getElementById('cheer-events-enabled') as HTMLInputElement | null;
    if (cheerEventsEnabledCheckbox) cheerEventsEnabledCheckbox.addEventListener('change', () => saveSettingWrapper('speakCheerEvents', cheerEventsEnabledCheckbox.checked !== false, t('msg.setting.cheerAnnouncements')));
    const redemptionEventsEnabledCheckbox = document.getElementById('redemption-events-enabled') as HTMLInputElement | null;
    if (redemptionEventsEnabledCheckbox) redemptionEventsEnabledCheckbox.addEventListener('change', () => saveSettingWrapper('speakRedemptionEvents', redemptionEventsEnabledCheckbox.checked !== false, t('msg.setting.redemptionAnnouncements')));
    const announceUnfulfilledCheckbox = document.getElementById('announce-unfulfilled-redemptions') as HTMLInputElement | null;
    if (announceUnfulfilledCheckbox) announceUnfulfilledCheckbox.addEventListener('change', () => saveSettingWrapper('announceUnfulfilledRedemptions', !!announceUnfulfilledCheckbox.checked, t('msg.setting.announceQueuedRedeems')));
    const watchStreakEventsEnabledCheckbox = document.getElementById('watch-streak-events-enabled') as HTMLInputElement | null;
    if (watchStreakEventsEnabledCheckbox) watchStreakEventsEnabledCheckbox.addEventListener('change', () => saveSettingWrapper('speakWatchStreakEvents', !!watchStreakEventsEnabledCheckbox.checked, t('msg.setting.watchStreakAnnouncements')));
    if (readBotMessagesCheckbox) readBotMessagesCheckbox.addEventListener('change', () => saveSettingWrapper('readBotMessages', !!readBotMessagesCheckbox.checked, t('msg.setting.readBotMessages')));
    if (anonymizeFollowersCheckbox) anonymizeFollowersCheckbox.addEventListener('change', () => saveSettingWrapper('anonymizeFollowers', anonymizeFollowersCheckbox.checked !== false, t('msg.setting.anonymizeFollowers')));
    if (allowViewerPreferencesCheckbox) allowViewerPreferencesCheckbox.addEventListener('change', () => saveSettingWrapper('allowViewerPreferences', !!allowViewerPreferencesCheckbox.checked, t('msg.setting.allowViewerPreferences')));
    if (readFullUrlsCheckbox) readFullUrlsCheckbox.addEventListener('change', () => saveSettingWrapper('readFullUrls', !!readFullUrlsCheckbox.checked, t('msg.setting.readFullUrls')));
    if (pronunciationEnabledCheckbox) pronunciationEnabledCheckbox.addEventListener('change', () => saveSettingWrapper('pronunciationEnabled', !!pronunciationEnabledCheckbox.checked, t('msg.setting.expandAcronyms')));
    if (profanityFilterCheckbox) profanityFilterCheckbox.addEventListener('change', () => saveSettingWrapper('profanityFilterEnabled', !!profanityFilterCheckbox.checked, t('msg.setting.profanityFilter')));
    if (readCheerMessagesCheckbox) readCheerMessagesCheckbox.addEventListener('change', () => {
      lastStoredReadCheerMessages = readCheerMessagesCheckbox.checked !== false;
      saveSettingWrapper('readCheerMessages', lastStoredReadCheerMessages, t('msg.setting.readCheerMessages'));
    });
    if (readCommandMessagesCheckbox) readCommandMessagesCheckbox.addEventListener('change', () => {
      lastStoredReadCommandMessages = readCommandMessagesCheckbox.checked !== false;
      saveSettingWrapper('readCommandMessages', lastStoredReadCommandMessages, t('msg.setting.readCommandMessages'));
    });
    if (bitsAmountInput) {
      const debouncedBitsAmountSave = debounce(
        () => saveSettingWrapper('bitsMinimumAmount', Math.max(1, parseInt(bitsAmountInput.value || '1', 10) || 1), t('msg.setting.minimumBits')),
        600
      );
      bitsAmountInput.addEventListener('input', () => { if (!isInitializing) debouncedBitsAmountSave(); });
      bitsAmountInput.addEventListener('change', () => saveSettingWrapper('bitsMinimumAmount', Math.max(1, parseInt(bitsAmountInput.value || '1', 10) || 1), t('msg.setting.minimumBits')));
    }

    if (maxMessageLengthInput) {
      // An empty box removes the limit: the server reads null as "no limit". So
      // null must go out only for a box that is really empty. A number input
      // also reports "" for text that it cannot read ("150e", "--"), and JSON
      // writes Infinity ("1e999") as null. Both go out as text, which the
      // server refuses, and the toast then gives the range.
      const typedMaxMessageLength = (): number | string | null => {
        if (maxMessageLengthInput.validity.badInput) return 'invalid';
        const raw = maxMessageLengthInput.value.trim();
        if (raw === '') return null;
        const value = Number(raw);
        return Number.isFinite(value) ? value : raw;
      };
      const saveMaxMessageLength = async (): Promise<void> => {
        const value = typedMaxMessageLength();
        if (value === storedMaxMessageLength) return;
        const saved = await saveSettingWrapper('maxMessageLength', value, t('msg.setting.maxMessageLength'));
        if (saved && typeof value !== 'string') storedMaxMessageLength = value;
      };
      const debouncedMaxMessageLengthSave = debounce(() => {
        // While a person types "150", "1" and "15" are out of range. Wait for the change event.
        const value = typedMaxMessageLength();
        if (value === null || (typeof value === 'number' && Number.isInteger(value) && value >= MESSAGE_LENGTH_MIN && value <= MESSAGE_LENGTH_MAX)) void saveMaxMessageLength();
      }, 600);
      maxMessageLengthInput.addEventListener('input', () => { if (!isInitializing) debouncedMaxMessageLengthSave(); });
      maxMessageLengthInput.addEventListener('change', () => {
        debouncedMaxMessageLengthSave.cancel();
        void saveMaxMessageLength();
      });
    }

    if (spotlightCardCheckbox) spotlightCardCheckbox.addEventListener('change', () => saveSettingWrapper('spotlightCard', !!spotlightCardCheckbox.checked, t('msg.setting.spotlightCard')));
    spotlightPicksRefresh?.addEventListener('click', () => void loadSpotlightPicks());
    spotlightPicksDetails?.addEventListener('toggle', () => {
      if (spotlightPicksDetails.open) void loadSpotlightPicks();
    });

    // The same rule as the style: while the reader types, an empty box is a step on the way to new text. Do not save it.
    const debouncedSpotlightGuidanceSave = debounce(() => { if (currentSpotlightGuidance()) saveSpotlightGuidance(); }, 800);
    if (spotlightGuidanceInput) {
      spotlightGuidanceInput.maxLength = SPOTLIGHT_GUIDANCE_MAX;
      spotlightGuidanceInput.addEventListener('input', () => {
        updateSpotlightGuidanceCount();
        if (!isInitializing) debouncedSpotlightGuidanceSave();
      });
      spotlightGuidanceInput.addEventListener('blur', () => {
        debouncedSpotlightGuidanceSave.cancel();
        saveSpotlightGuidance();
        // Show the text as it is stored: on one line, with no space around it.
        if (currentSpotlightGuidance() === storedSpotlightGuidance) showSpotlightGuidance();
      });
    }

    // While the reader types, an empty box is a step on the way to new text. Do not save it.
    const debouncedStyleSave = debounce(() => { if (currentStyle()) saveStyle(); }, 800);

    if (defaultStyleInput) {
      defaultStyleInput.maxLength = STYLE_MAX_LENGTH;
      defaultStyleInput.addEventListener('input', () => {
        updateStyleCount();
        if (!isInitializing) debouncedStyleSave();
      });
      defaultStyleInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') defaultStyleInput.blur(); });
      defaultStyleInput.addEventListener('blur', () => {
        debouncedStyleSave.cancel();
        saveStyle();
        updateSidebarPreview();
      });
    }

    stylePresets = createStylePresets(defaultStylePresets, defaultStyleInput, {
      onPick: () => {
        // The choice is made. A save of typed text that still waits would undo it.
        debouncedStyleSave.cancel();
        updateStyleCount();
        saveStyle();
        // The preview listens for this event to know that it is out of date.
        defaultStyleInput?.dispatchEvent(new Event('change'));
        updateSidebarPreview();
      },
    });

    if (defaultVolumeSlider) {
      const debouncedVolumeSave = debounce(() => saveVoiceVolume(parseFloat(defaultVolumeSlider.value || '1.0')), 400);
      defaultVolumeSlider.addEventListener('input', () => { if (!isInitializing) debouncedVolumeSave(); updateSidebarPreview(); });
      defaultVolumeSlider.addEventListener('change', () => saveVoiceVolume(parseFloat(defaultVolumeSlider.value || '1.0')));
    }

    if (defaultLanguageSelect) defaultLanguageSelect.addEventListener('change', () => { saveSettingWrapper('languageBoost', defaultLanguageSelect.value || 'auto', t('msg.setting.defaultLanguage')); updateSidebarPreview(); });
    if (emoteModeSelect) emoteModeSelect.addEventListener('change', () => saveSettingWrapper('emoteMode', emoteModeSelect.value || 'describe', t('msg.setting.emoteMode')));

    // YouTube integration auto-save
    if (youtubeEnabledCheckbox) {
      youtubeEnabledCheckbox.addEventListener('change', () => {
        if (youtubeEnabledCheckbox?.checked && !youtubeHandleInput?.value?.trim()) {
          showToast(t('msg.settings.youtubeHandleRequired'), 'warning');
          youtubeEnabledCheckbox.checked = false;
          return;
        }
        saveSettingWrapper('youtubeEnabled', !!youtubeEnabledCheckbox.checked, t('msg.setting.youtubeTts'));
      });
    }
    if (youtubeHandleInput) {
      const debouncedHandleSave = debounce(
        () => {
          const handle = youtubeHandleInput.value.trim();
          youtubeHandleInput.value = handle; // reflect trimmed value in the input
          saveSettingWrapper('youtubeHandle', handle, t('msg.setting.youtubeHandle'));
        },
        800
      );
      youtubeHandleInput.addEventListener('input', () => { if (!isInitializing) debouncedHandleSave(); });
      youtubeHandleInput.addEventListener('change', () => {
        const handle = youtubeHandleInput.value.trim();
        youtubeHandleInput.value = handle; // reflect trimmed value in the input
        saveSettingWrapper('youtubeHandle', handle, t('msg.setting.youtubeHandle'));
      });
    }
  }

  // Cheers and the Channel Points reward are read in every mode; the mode only
  // decides which unpaid chat is read, so the line under the select spells out
  // what the selected one reads. Matched on the option value, never its label.
  function syncTtsModeSummary(): void {
    const mode = ttsModeSelect?.value;
    ttsModeSummaries.forEach((el) => { el.hidden = el.dataset.ttsModeSummary !== mode; });
  }

  // bits_points_only always reads cheer messages (that is what the mode is
  // for), so the toggle is shown on and locked there rather than offering a
  // switch that would do nothing. The stored value is left alone, so the
  // channel's choice comes back when it changes mode again.
  function syncReadCheerMessagesToMode(): void {
    if (!readCheerMessagesCheckbox) return;
    const locked = ttsModeSelect?.value === 'bits_points_only';
    readCheerMessagesCheckbox.disabled = locked;
    if (locked) readCheerMessagesCheckbox.checked = true;
    else readCheerMessagesCheckbox.checked = lastStoredReadCheerMessages;
    if (readCheerMessagesModeNote) readCheerMessagesModeNote.hidden = !locked;
  }

  // The mirror image for chat commands: only All Chat mode ever reads a
  // "!"-prefixed message, so in every other mode the switch is shown off
  // and locked. The stored value is kept, as above.
  function syncReadCommandMessagesToMode(): void {
    if (!readCommandMessagesCheckbox) return;
    const locked = ttsModeSelect?.value !== 'all';
    readCommandMessagesCheckbox.disabled = locked;
    if (locked) readCommandMessagesCheckbox.checked = false;
    else readCommandMessagesCheckbox.checked = lastStoredReadCommandMessages;
    if (readCommandMessagesModeNote) readCommandMessagesModeNote.hidden = !locked;
  }

  function getEffectiveTtsSettings(): Omit<TTSPayload, 'text'> {
    const typed = currentStyle();
    // The words of an old emotion are not a style: the bot reads the emotion.
    const style = !storedStyle && typed === emotionStyleText(storedEmotion) ? '' : typed;
    return {
      voiceId: currentVoiceId() || undefined,
      emotion: storedEmotion,
      style,
      pitch: pitchControl?.getValue() ?? 0,
      speed: speedControl?.getValue() ?? 1.0,
      volume: parseFloat(defaultVolumeSlider?.value || '1.0'),
      languageBoost: defaultLanguageSelect?.value || 'auto',
    };
  }

  function updateSidebarPreview(): void {
    const { voiceId, emotion, style, pitch, speed, volume, languageBoost } = getEffectiveTtsSettings();

    const voiceNameEl = document.getElementById('sidebar-voice-name');
    const pitchValEl = document.getElementById('sidebar-pitch-val');
    const speedValEl = document.getElementById('sidebar-speed-val');
    const volumeValEl = document.getElementById('sidebar-volume-val');
    const styleValEl = document.getElementById('sidebar-style-val');
    const languageValEl = document.getElementById('sidebar-language-val');

    if (voiceNameEl) voiceNameEl.textContent = catalog.displayName(voiceId) || '—';
    // These overwrite markup that has already been translated, so they have to
    // be translated too -- capitalizing the raw enum value put an English word
    // back into every locale's sidebar.
    if (pitchValEl) pitchValEl.textContent = stepLabel('pitch', pitch);
    if (speedValEl) speedValEl.textContent = stepLabel('speed', speed);
    if (volumeValEl) volumeValEl.textContent = (volume ?? 1).toFixed(1);
    if (styleValEl) styleValEl.textContent = styleSummary(emotion, style);
    if (languageValEl) {
      // The endonym, matching both language pickers, rather than the English
      // name the `languageBoost` enum happens to use.
      const named = languageBoostOptions().find(o => o.value === languageBoost);
      languageValEl.textContent = languageBoost === 'auto'
        ? t('msg.lang.automatic')
        : (named?.label ?? languageBoost ?? '');
    }
  }

  function attachVoicePreview(): void {
    const playerEl = document.getElementById('voice-preview-player') as HTMLElement | null;
    const sourceEl = document.getElementById('voice-preview-source') as HTMLSourceElement | null;
    const hintEl = document.getElementById('voice-preview-hint') as HTMLElement | null;

    const testVoice = async (): Promise<void> => {
      await settingsInitializedPromise;
      const text = voiceTestTextInput?.value?.trim() || '';

      if (!text) {
        showToast(t('msg.preview.enterText'), 'warning');
        return;
      }
      if (text.length > 500) {
        showToast(t('msg.preview.tooLong'), 'error');
        return;
      }
      if (testMode) {
        showToast(t('msg.preview.playingTestMode'), 'success');
        return;
      }

      const payload: TTSPayload = { text, ...getEffectiveTtsSettings() };
      const playerElements: PlayerElements = { playerEl, sourceEl };
      const hintElements: HintElements = { hintEl };

      const onAudioGenerated = (audioUrl: string): void => {
        if (previewState.cachedAudioUrl) URL.revokeObjectURL(previewState.cachedAudioUrl);
        previewState.cachedAudioUrl = audioUrl;
      };

      await performVoiceTest(payload, [voiceTestBtn], { playerElements, hintElements, onAudioGenerated });
    };

    if (voiceTestBtn) voiceTestBtn.addEventListener('click', () => void testVoice());

    // Watch for changes that invalidate preview. The voice picker and the step
    // controls call markPreviewStale from their own callbacks.
    defaultStyleInput?.addEventListener('change', markPreviewStale);
    defaultVolumeSlider?.addEventListener('change', markPreviewStale);
    defaultLanguageSelect?.addEventListener('change', markPreviewStale);

    window.addEventListener('beforeunload', () => {
      if (previewState.cachedAudioUrl) URL.revokeObjectURL(previewState.cachedAudioUrl);
    });
  }

  function markPreviewStale(): void {
    const hintEl = document.getElementById('voice-preview-hint');
    if (hintEl && previewState.cachedAudioUrl) hintEl.style.display = 'block';
  }

  async function initializeSettingsPanel(): Promise<void> {
    if (defaultVolumeSlider && volumeValueSpan) {
      defaultVolumeSlider.addEventListener('input', () => { volumeValueSpan.textContent = defaultVolumeSlider.value; });
    }

    // Pitch and speed: five steps each, stored as the same numbers as before.
    pitchControl = createStepControl(document.getElementById('default-pitch'), 'pitch', (value) => {
      saveSettingWrapper('pitch', value, t('msg.setting.defaultPitch'));
      markPreviewStale();
      updateSidebarPreview();
    });
    speedControl = createStepControl(document.getElementById('default-speed'), 'speed', (value) => {
      saveSettingWrapper('speed', value, t('msg.setting.defaultSpeed'));
      markPreviewStale();
      updateSidebarPreview();
    });
    pitchControl.setValue(0);
    speedControl.setValue(1.0);
    renderSoundTags();

    // Reset Buttons
    resetVolumeBtn?.addEventListener('click', () => {
      if (!defaultVolumeSlider || !volumeValueSpan) return;
      defaultVolumeSlider.value = '1.0';
      volumeValueSpan.textContent = '1.0';
      saveVoiceVolume(1.0);
      updateSidebarPreview();
    });

    // Load the voice catalog. A failed load leaves it empty: the page still
    // works, and a stored voice shows as a legacy voice.
    catalog = await loadVoiceCatalog(`${apiPrefix}/voices`, { demoFallback: testMode });

    defaultVoiceDropdown = new VoicePicker({
      root: document.getElementById('default-voice-picker'),
      labelId: 'default-voice-label',
      onSelect: (voiceId) => {
        if (!isInitializing) updateVolumeSlider(voiceId);
        saveSettingWrapper('voiceId', voiceId, t('msg.setting.defaultVoice'));
        markPreviewStale();
        updateSidebarPreview();
      },
    });
    defaultVoiceDropdown.setCatalog(catalog);

    // Init Calibration picker. VoiceCalibration only handles "Edit" clicks in
    // the list, which set the picker value programmatically — picking a voice
    // from the picker directly has to update the slider itself. voiceCalibration
    // is assigned just below and the callback only fires on user interaction.
    calibrationVoiceDropdown = new VoicePicker({
      root: document.getElementById('calibration-voice-picker'),
      labelId: 'calibration-voice-label',
      onSelect: (voiceId) => voiceCalibration?.selectVoice(voiceId),
    });
    calibrationVoiceDropdown.setCatalog(catalog);

    // Init Voice Calibration
    voiceCalibration = new VoiceCalibration({
      voiceDropdown: calibrationVoiceDropdown,
      voiceName: describeVoice,
      currentVoiceVolumes: currentVoiceVolumes,
      onSave: async (voiceId, volume) => {
        await api.saveTtsSetting(getChannelName() || '', `voiceVolumes.${voiceId}`, volume);
        maybeSuccessToast(t('msg.action.saved'));
        // If this is also the default voice, update the main slider too
        if (currentVoiceId() === voiceId && defaultVolumeSlider) {
          defaultVolumeSlider.value = String(volume);
          if (volumeValueSpan) volumeValueSpan.textContent = String(volume);
          updateSidebarPreview();
        }
      },
      onReset: async (voiceId) => {
        await api.saveTtsSetting(getChannelName() || '', `voiceVolumes.${voiceId}`, 1.0);
        maybeSuccessToast(t('msg.action.saved'));
        if (currentVoiceId() === voiceId && defaultVolumeSlider) {
          defaultVolumeSlider.value = '1.0';
          if (volumeValueSpan) volumeValueSpan.textContent = '1.0';
          updateSidebarPreview();
        }
      },
      sliderId: 'calibration-volume',
      valueSpanId: 'calibration-volume-value',
      saveBtnId: 'calibration-save-btn',
      listId: 'calibrated-voices-list'
    });

    attachVoicePreview();
    setupAutoSaveListeners();
    setupVoiceLookup();

    if (saveSettingsBtn) {
      saveSettingsBtn.style.display = 'none';
      saveSettingsBtn.disabled = true;
    }

    await loadBotSettings();
    isInitializing = false;
    if (voiceTestBtn) voiceTestBtn.disabled = false;

    settingsInitializedPromiseResolve?.();
  }

  /**
   * A voice name that tells two voices with the same name apart: display names
   * repeat across languages. An ID that is not in the catalog shows as a legacy voice.
   */
  function describeVoice(voiceId: string): string {
    const voice = catalog.get(voiceId);
    return voice ? `${voice.name} (${languageName(voice.language)})` : catalog.displayName(voiceId);
  }

  function setupVoiceLookup(): void {
    const lookupInput = document.getElementById('lookup-username') as HTMLInputElement | null;
    const lookupBtn = document.getElementById('lookup-voice-btn') as HTMLButtonElement | null;
    const lookupResult = document.getElementById('lookup-result') as HTMLElement | null;
    if (!lookupInput || !lookupBtn || !lookupResult) return;

    const performLookup = async (): Promise<void> => {
      const username = lookupInput.value.trim();
      if (!username) { showToast(t('msg.ignore.enterUsername'), 'warning'); return; }

      lookupBtn.disabled = true;
      const originalBtnText = lookupBtn.textContent;
      lookupBtn.textContent = t('msg.lookup.searching');
      lookupResult.style.display = 'none';
      lookupResult.className = 'mt-3';

      try {
        const data = await api.lookupUserVoice(username);
        lookupResult.style.display = 'block';
        if (data.voiceId) {
          lookupResult.className = 'mt-3 alert alert-success';
          // Both values are attacker-controlled — the username is echoed back
          // from the lookup and the voice ID is whatever the viewer stored — so
          // this goes through textContent. That costs the bold emphasis the two
          // values used to carry: keeping it would mean either splicing them
          // into markup, or splitting the translated sentence on its own
          // placeholders, and neither is worth a visual accent.
          const summary = document.createElement('div');
          summary.textContent = t('msg.lookup.hasVoice', { user: data.username, voice: describeVoice(data.voiceId) });
          lookupResult.replaceChildren(summary);

          // The record can still hold a MiniMax ID. `voiceId` is the Gemini
          // voice that the bot speaks with, and that is the one to calibrate.
          if (data.storedVoiceId) {
            const stored = document.createElement('div');
            stored.className = 'small mt-1';
            stored.textContent = t('msg.lookup.storedVoice', { stored: data.storedVoiceId });
            lookupResult.appendChild(stored);
          }

          const voice = catalog.get(data.voiceId);
          if (voice) {
            const calibrateBtn = document.createElement('button');
            calibrateBtn.className = 'btn btn-sm btn-success mt-2';
            calibrateBtn.textContent = t('msg.lookup.calibrate', { voice: voice.name });
            calibrateBtn.onclick = () => {
              voiceCalibration?.selectVoice(voice.id);
            };
            lookupResult.appendChild(calibrateBtn);
          } else {
            const warning = document.createElement('div');
            warning.className = 'text-warning small mt-1';
            warning.textContent = t('msg.lookup.voiceUnknown');
            lookupResult.appendChild(warning);
          }
        } else {
          lookupResult.className = 'mt-3 alert alert-info';
          lookupResult.textContent = t('msg.lookup.noVoice', { user: data.username });
        }
      } catch (e) {
        const err = e as Error;
        lookupResult.style.display = 'block';
        lookupResult.className = 'mt-3 alert alert-danger';
        lookupResult.textContent = t('msg.lookup.error', { reason: displayError(err) });
      } finally {
        lookupBtn.disabled = false;
        lookupBtn.textContent = originalBtnText || t('msg.lookup.button');
      }
    };

    lookupBtn.addEventListener('click', () => void performLookup());
    lookupInput.addEventListener('keypress', (e) => { if (e.key === 'Enter') void performLookup(); });
  }

  async function loadBotSettings(): Promise<void> {
    const user = getLoggedInUser();
    if (!user?.login) {
      console.warn('No logged in user, cannot load bot settings');
      return;
    }

    if (testMode) {
      // Demo settings...
      const demoTts: TtsSettings = {
        engineEnabled: true,
        botRespondsInChat: true,
        mode: 'command',
        ttsPermissionLevel: 'everyone',
        speakEvents: true,
        readFullUrls: false,
        readCheerMessages: true,
        readCommandMessages: true,
        bitsMinimumAmount: 1,
        voiceId: catalog.defaultVoiceId,
        emotion: 'neutral',
        style: '',
        pitch: 0,
        speed: 1.0,
        languageBoost: 'auto',
        disabledSoundTags: ['scream'],
        // One of each shape, so test mode exercises both provenance badges: a
        // viewer who opted out themselves and someone the broadcaster muted.
        ignoredUserIds: {
          'twitch:52343457': { label: 'Spammer1', source: 'moderator', by: 'twitch:1', at: null },
          'twitch:19571641': { label: 'Troll2', source: 'self', by: 'twitch:19571641', at: null },
        },
        pronunciationEnabled: true,
        profanityFilterEnabled: false,
        spotlightGuidance: 'Prefer questions about the game. Skip backseating.',
        spotlightCard: false,
        pronunciations: { wcat: 'wildcat', lfg: '' },
        mutedRewardIds: { 'demo-horn': { title: 'Air Horn', by: null, at: null } },
      };
      applyTtsSettings(demoTts);
      displayIgnoreList('tts', demoTts.ignoredUserIds || {});
      dependencies.displayBannedWords(['testbadword', 'naughtyword']);
      dependencies.displayPronunciations(demoTts.pronunciations || {});
      dependencies.displayMutedRewards(demoTts.mutedRewardIds || {}, null);
      return;
    }

    const response = await api.getSettings(channelNameFor(user) as string);
    if ('error' in response && response.error) {
      showToast(apiErrorMessage(response, 'msg.settings.loadFailed'), 'error');
      return;
    }

    if ('settings' in response) {
      applyTtsSettings(response.settings || {});
      displayIgnoreList('tts', response.settings?.ignoredUserIds || {});
      dependencies.displayBannedWords(response.settings?.bannedWords || []);
      dependencies.displayPronunciations(response.settings?.pronunciations || {});
      dependencies.displayMutedRewards(response.settings?.mutedRewardIds || {}, response.settings?.channelPoints?.rewardId || response.settings?.channelPoints?.altstreamTtsRewardId || null);
    }
  }

  function applyTtsSettings(settings: TtsSettings): void {
    if (settings.voiceVolumes) {
      currentVoiceVolumes = settings.voiceVolumes;
      voiceCalibration?.updateVolumes(currentVoiceVolumes);
    }

    if (ttsEnabledCheckbox) ttsEnabledCheckbox.checked = settings.engineEnabled || false;
    if (botRespondsInChatCheckbox) botRespondsInChatCheckbox.checked = settings.botRespondsInChat !== false;
    if (ttsModeSelect) ttsModeSelect.value = settings.mode || 'command';
    syncTtsModeSummary();
    syncSpotlightGroup();
    if (ttsPermissionSelect) ttsPermissionSelect.value = settings.ttsPermissionLevel || 'everyone';
    if (eventsEnabledCheckbox) eventsEnabledCheckbox.checked = settings.speakEvents !== false;
    const cheerEventsEnabledCheckbox = document.getElementById('cheer-events-enabled') as HTMLInputElement | null;
    if (cheerEventsEnabledCheckbox) {
      // Default to speakEvents value (or true if everything undefined) if speakCheerEvents not set
      const defaultState = settings.speakEvents !== false;
      cheerEventsEnabledCheckbox.checked = settings.speakCheerEvents !== undefined ? settings.speakCheerEvents : defaultState;
    }
    const redemptionEventsEnabledCheckbox = document.getElementById('redemption-events-enabled') as HTMLInputElement | null;
    if (redemptionEventsEnabledCheckbox) {
      const defaultRedemptionState = settings.speakEvents !== false;
      redemptionEventsEnabledCheckbox.checked = settings.speakRedemptionEvents !== undefined ? settings.speakRedemptionEvents : defaultRedemptionState;
    }
    const announceUnfulfilledCheckbox = document.getElementById('announce-unfulfilled-redemptions') as HTMLInputElement | null;
    // On unless the channel turned it off, matching the bot's default — a config
    // saved before this setting existed has no field and still announces.
    if (announceUnfulfilledCheckbox) announceUnfulfilledCheckbox.checked = settings.announceUnfulfilledRedemptions !== false;
    const watchStreakEventsEnabledCheckbox = document.getElementById('watch-streak-events-enabled') as HTMLInputElement | null;
    if (watchStreakEventsEnabledCheckbox) {
      const defaultWatchStreakState = settings.speakEvents !== false;
      watchStreakEventsEnabledCheckbox.checked = settings.speakWatchStreakEvents !== undefined ? settings.speakWatchStreakEvents : defaultWatchStreakState;
    }
    if (anonymizeFollowersCheckbox) anonymizeFollowersCheckbox.checked = settings.anonymizeFollowers !== false;
    // Off unless the channel turned it on, matching the bot's default.
    if (readBotMessagesCheckbox) readBotMessagesCheckbox.checked = settings.readBotMessages === true;
    if (allowViewerPreferencesCheckbox) allowViewerPreferencesCheckbox.checked = settings.allowViewerPreferences !== false;
    if (readFullUrlsCheckbox) readFullUrlsCheckbox.checked = settings.readFullUrls || false;
    // Acronym expansion defaults ON, the profanity filter defaults OFF, so the
    // two undefined cases resolve in opposite directions.
    if (pronunciationEnabledCheckbox) pronunciationEnabledCheckbox.checked = settings.pronunciationEnabled !== false;
    if (profanityFilterCheckbox) profanityFilterCheckbox.checked = settings.profanityFilterEnabled || false;
    // On unless the channel turned it off, matching the bot's default.
    lastStoredReadCheerMessages = settings.readCheerMessages !== false;
    syncReadCheerMessagesToMode();
    lastStoredReadCommandMessages = settings.readCommandMessages !== false;
    syncReadCommandMessagesToMode();
    if (bitsAmountInput) bitsAmountInput.value = String(Math.max(1, Number(settings.bitsMinimumAmount) || 1));
    if (maxMessageLengthInput) {
      const limit = Number(settings.maxMessageLength);
      storedMaxMessageLength = Number.isInteger(limit) && limit >= MESSAGE_LENGTH_MIN && limit <= MESSAGE_LENGTH_MAX ? limit : null;
      maxMessageLengthInput.value = storedMaxMessageLength === null ? '' : String(storedMaxMessageLength);
    }

    // A channel that never chose a voice uses the default that the API reports.
    // An ID that is not in the catalog stays as it is and shows as a legacy voice.
    defaultVoiceDropdown?.setValue(settings.voiceId || catalog.defaultVoiceId);

    // "auto" and any other value that is not a preset read as neutral, as on the server.
    storedEmotion = (VALID_EMOTIONS as readonly string[]).includes(settings.emotion || '') ? settings.emotion! : 'neutral';
    storedStyle = (settings.style || '').trim();
    showStyle();
    pitchControl?.setValue(settings.pitch ?? 0);
    speedControl?.setValue(settings.speed ?? 1.0);

    disabledSoundTags = new Set(Array.isArray(settings.disabledSoundTags) ? settings.disabledSoundTags : []);
    renderSoundTags();

    const voiceId = currentVoiceId();
    if (voiceId) updateVolumeSlider(voiceId);

    // Channels saved before the dropdown used "auto" still store the old
    // "Automatic"/"None" spellings; map them so the right option stays selected.
    if (defaultLanguageSelect) {
      const stored = settings.languageBoost || 'auto';
      defaultLanguageSelect.value = (stored === 'Automatic' || stored === 'None') ? 'auto' : stored;
    }
    if (emoteModeSelect) emoteModeSelect.value = settings.emoteMode || 'describe';

    // YouTube integration
    if (youtubeEnabledCheckbox) youtubeEnabledCheckbox.checked = settings.youtubeEnabled || false;
    if (youtubeHandleInput) youtubeHandleInput.value = settings.youtubeHandle || '';

    storedSpotlightGuidance = (settings.spotlightGuidance || '').trim();
    showSpotlightGuidance();
    if (spotlightCardCheckbox) spotlightCardCheckbox.checked = settings.spotlightCard === true;

    updateSidebarPreview();
  }
}
