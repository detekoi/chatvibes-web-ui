import { getApiBaseUrl, REAUTH_EVENT } from '../common/api.js';
import { decodeJwtPayload, getStoredSessionToken, getStoredUser, logout, StoredUser } from '../common/auth.js';
import { showToast, trackProgress } from '../common/ui.js';
import { initBotManagement, BotManagementModule } from './bot-management.js';
import { initObsModule, ObsModule } from './obs.js';
import { initSettingsModule } from './settings.js';
import { initChannelPointsModule, ChannelPointsModule } from './channel-points.js';
import { initIgnoreListModule, IgnoreListModule } from './ignore-list.js';
import { initBannedWordsModule, BannedWordsModule } from './banned-words.js';
import { initPronunciationsModule, PronunciationsModule } from './pronunciations.js';
import { initMutedRewardsModule, MutedRewardsModule } from './muted-rewards.js';
import { initI18n, t } from '../common/i18n.js';
import { applyPlatform, loadPlatformInfo, needsReauth } from './platform.js';
import { initImportTwitch, ImportTwitchModule } from './import-twitch.js';

/**
 * Dashboard application state
 */
interface DashboardState {
  sessionToken: string | null;
  loggedInUser: StoredUser | null;
}

/**
 * Services provided to dashboard modules
 */
interface DashboardServices {
  getSessionToken: () => string | null;
  getLoggedInUser: () => StoredUser | null;
}

/**
 * Settings module interface
 */
interface SettingsModule {
  initialize: () => Promise<void>;
  loadSettings: () => Promise<void>;
}

/**
 * JWT token payload
 */
interface JwtPayload {
  scope?: string;
  [key: string]: unknown;
}

document.addEventListener('DOMContentLoaded', async () => {
  // Translate before anything renders. The catalog fetch was started at module
  // evaluation, so this await is nearly free -- and skipping it would let the
  // modules below build markup from `t()` against an empty catalog, which
  // renders bare keys.
  await initI18n();
  const testMode = new URLSearchParams(window.location.search).has('test');
  const authStatus = document.getElementById('auth-status') as HTMLDivElement | null;
  const loadingOverlay = document.getElementById('loading-overlay') as HTMLDivElement | null;
  const loadingBar = document.getElementById('loading-bar');
  const dashboardContent = document.getElementById('dashboard-content') as HTMLDivElement | null;
  const twitchUsernameEl = document.getElementById('twitch-username') as HTMLElement | null;
  const channelNameStatusEl = document.getElementById('channel-name-status') as HTMLElement | null;
  const botStatusEl = document.getElementById('bot-status') as HTMLElement | null;
  const addBotBtn = document.getElementById('add-bot-btn') as HTMLButtonElement | null;
  const removeBotBtn = document.getElementById('remove-bot-btn') as HTMLButtonElement | null;
  const logoutLink = document.getElementById('logout-link') as HTMLAnchorElement | null;
  const ttsUrlField = document.getElementById('tts-url-field') as HTMLInputElement | null;
  const copyTtsUrlBtn = document.getElementById('copy-tts-url-btn') as HTMLButtonElement | null;
  const regenerateTtsUrlBtn = document.getElementById('regenerate-tts-url-btn') as HTMLButtonElement | null;
  const obsToggleBtn = document.getElementById('obs-toggle-btn') as HTMLButtonElement | null;
  const obsPopover = document.getElementById('obs-popover') as HTMLDivElement | null;
  const obsCloseBtn = document.getElementById('obs-close-btn') as HTMLButtonElement | null;
  const apiBaseUrl = getApiBaseUrl();
  // Settings, ignore list and banned words are all served by the webUi function
  // behind the /api hosting rewrite — in local dev too, via the hosting emulator.
  const apiPrefix = `${apiBaseUrl}/api`;

  const state: DashboardState = {
    sessionToken: getStoredSessionToken(),
    loggedInUser: getStoredUser(),
  };

  const services: DashboardServices = {
    getSessionToken: () => state.sessionToken,
    getLoggedInUser: () => state.loggedInUser,
  };

  const ignoreModule: IgnoreListModule = initIgnoreListModule({ apiPrefix, testMode }, services);
  const bannedWordsModule: BannedWordsModule = initBannedWordsModule({ apiPrefix, testMode }, services);
  const pronunciationsModule: PronunciationsModule = initPronunciationsModule({ apiPrefix, testMode }, services);
  const mutedRewardsModule: MutedRewardsModule = initMutedRewardsModule({ apiPrefix, testMode }, services);
  const settingsModule: SettingsModule = initSettingsModule({ apiPrefix, testMode }, services, {
    displayIgnoreList: ignoreModule.displayIgnoreList,
    displayBannedWords: bannedWordsModule.displayBannedWords,
    displayPronunciations: pronunciationsModule.displayPronunciations,
    displayMutedRewards: mutedRewardsModule.displayMutedRewards,
  });
  ignoreModule.setOnChange(() => settingsModule.loadSettings());
  bannedWordsModule.setOnChange(() => settingsModule.loadSettings());
  pronunciationsModule.setOnChange(() => settingsModule.loadSettings());
  mutedRewardsModule.setOnChange(() => settingsModule.loadSettings());

  const botModule: BotManagementModule = initBotManagement({ botStatusEl, addBotBtn, removeBotBtn }, { apiBaseUrl, testMode }, services);
  const obsModule: ObsModule = initObsModule({ ttsUrlField, copyTtsUrlBtn, regenerateTtsUrlBtn, obsToggleBtn, obsPopover, obsCloseBtn }, { apiBaseUrl, testMode }, services);
  const channelPointsModule: ChannelPointsModule = initChannelPointsModule({ apiBaseUrl, testMode }, services, {
    onSettingsRefresh: () => settingsModule.loadSettings(),
  });
  const importModule: ImportTwitchModule = initImportTwitch({ apiBaseUrl, testMode }, services, () => settingsModule.loadSettings());

  const reauthBanner = document.getElementById('reauth-banner') as HTMLElement | null;
  const reauthBtn = document.getElementById('reauth-btn') as HTMLButtonElement | null;
  // One banner for every module: the API client raises this event on a
  // `platform_reauth_required` answer, wherever the call came from.
  window.addEventListener(REAUTH_EVENT, showReauthBanner);
  reauthBtn?.addEventListener('click', () => logout('index.html#altstream-form'));

  if (logoutLink) {
    logoutLink.addEventListener('click', (e: Event) => {
      e.preventDefault();
      logout();
    });
  }

  initializeDashboard();

  async function initializeDashboard(): Promise<void> {
    if (state.sessionToken && isViewerToken(state.sessionToken)) {
      showViewerTokenMessage();
      return;
    }

    if (testMode) {
      state.sessionToken = 'TEST_SESSION_TOKEN';
      state.loggedInUser = { login: 'demostreamer', id: '123456', displayName: t('msg.auth.demoStreamer'), platform: 'twitch' };
      // `?test&platform=altstream` previews the AltStream dashboard.
      const demoPlatform = new URLSearchParams(window.location.search).get('platform') === 'altstream' ? 'altstream' : 'twitch';
      state.loggedInUser.platform = demoPlatform;
      applyPlatform({
        platform: demoPlatform,
        capabilities: demoPlatform === 'altstream' ? { subscribers: true } : {},
      });
      showDashboard();
      showLoading();
      botModule.updateBotStatusUI(false);
      await trackProgress(loadingBar, [
        () => obsModule.loadExistingTtsUrl(state.loggedInUser!.login),
        () => settingsModule.initialize(),
        () => channelPointsModule.load(),
      ]);
      hideLoading();
      return;
    }

    if (state.loggedInUser?.login) {
      showDashboard();
      if (!state.sessionToken) {
        showToast(t('msg.auth.tokenMissing'), 'error');
        return;
      }
      showLoading();
      // The platform comes first: the other modules read it, and the cards
      // that the platform lacks must be gone before the page appears.
      const info = await loadPlatformInfo(apiBaseUrl, state.loggedInUser.platform ?? 'twitch');
      state.loggedInUser.platform = info.platform;
      applyPlatform(info);
      importModule.setAlreadyImported(info.importedFromTwitch === true);
      if (needsReauth(info)) showReauthBanner();
      await trackProgress(loadingBar, [
        () => obsModule.loadExistingTtsUrl(state.loggedInUser!.login),
        () => botModule.refreshStatus(),
        () => settingsModule.initialize(),
        () => channelPointsModule.load(),
      ]);
      hideLoading();
      // Tell the streamer how an import ended. The Twitch round trip lands here.
      importModule.showResultFromUrl();
    } else {
      showLoginPrompt();
    }
  }

  function showReauthBanner(): void {
    if (reauthBanner) reauthBanner.hidden = false;
  }

  function showLoading(): void {
    if (loadingOverlay) loadingOverlay.style.display = '';
    if (dashboardContent) dashboardContent.style.display = 'none';
  }

  function hideLoading(): void {
    if (loadingOverlay) loadingOverlay.style.display = 'none';
    if (dashboardContent) dashboardContent.style.display = 'flex';
  }

  function isViewerToken(token: string): boolean {
    return decodeJwtPayload<JwtPayload>(token)?.scope === 'viewer';
  }

  function showDashboard(): void {
    if (authStatus) {
      authStatus.innerHTML = '';
      authStatus.className = '';
      authStatus.style.display = 'none';
    }
    if (dashboardContent) dashboardContent.style.display = 'flex';
    if (twitchUsernameEl) twitchUsernameEl.textContent = state.loggedInUser?.displayName || state.loggedInUser?.login || t('msg.auth.loading');
    if (channelNameStatusEl) channelNameStatusEl.textContent = state.loggedInUser?.login || '';
  }

  function showViewerTokenMessage(): void {
    if (dashboardContent) dashboardContent.style.display = 'none';
    if (authStatus) {
      authStatus.innerHTML = '';
      authStatus.className = 'alert alert-info text-center';
      authStatus.style.display = 'block';

      const message = document.createElement('p');
      message.textContent = t('msg.auth.needBroadcaster');
      message.style.marginBottom = '1.5rem';
      authStatus.appendChild(message);

      const loginButton = document.createElement('button');
      loginButton.className = 'btn btn-primary';
      loginButton.textContent = t('msg.auth.signInWithTwitch');
      loginButton.onclick = () => redirectToTwitch();
      authStatus.appendChild(loginButton);
    }
  }

  function showLoginPrompt(): void {
    if (dashboardContent) dashboardContent.style.display = 'none';
    if (authStatus) {
      authStatus.innerHTML = '';
      authStatus.className = 'alert alert-info text-center';
      authStatus.style.display = 'block';

      const message = document.createElement('p');
      message.textContent = t('msg.auth.needSignIn');
      message.style.marginBottom = '1.5rem';
      authStatus.appendChild(message);

      const loginButton = document.createElement('button');
      loginButton.className = 'btn btn-primary';
      loginButton.textContent = t('msg.auth.signInWithTwitch');
      loginButton.onclick = () => redirectToTwitch();
      authStatus.appendChild(loginButton);

      // AltStream channels sign in with a bot token on the start page.
      const altstreamLink = document.createElement('a');
      altstreamLink.className = 'btn btn-outline-secondary';
      altstreamLink.style.marginInlineStart = '0.75rem';
      altstreamLink.href = 'index.html#altstream-form';
      altstreamLink.textContent = t('msg.auth.signInWithAltstream');
      authStatus.appendChild(altstreamLink);
    }
  }

  // The server mints the state cookie and issues the redirect, so this just
  // navigates. Nothing to fetch, no state for the browser to hold.
  function redirectToTwitch(): void {
    if (!authStatus) return;
    const notice = document.createElement('p');
    notice.textContent = t('msg.auth.redirecting');
    authStatus.replaceChildren(notice);
    window.location.href = `${apiBaseUrl}/auth/twitch`;
  }
});
