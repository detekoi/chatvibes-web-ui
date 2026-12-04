import { ApiError, fetchWithAuth } from '../common/api.js';
import { showToast } from '../common/ui.js';
import { apiErrorMessage, t } from '../common/i18n.js';
import type { DashboardContext, DashboardServices } from './types.js';

/**
 * Import from Twitch: an AltStream channel copies the TTS settings of its
 * owner's Twitch channel.
 *
 * The start call returns the Twitch sign-in URL. The browser goes there and
 * comes back to this page with `?import=<result>&copied=<n>`. The session on
 * this page stays the AltStream session the whole time.
 */

export interface ImportTwitchModule {
  /** Read the result of an import from the address and tell the streamer. */
  showResultFromUrl: () => boolean;
  /** Remember that an earlier import happened. */
  setAlreadyImported: (value: boolean) => void;
}

interface StartResponse {
  success?: boolean;
  url?: string;
}

/** Result flags the server puts in the redirect, mapped to the catalog key of their message. */
const RESULT_MESSAGES: Record<string, string> = {
  cancelled: 'msg.import.cancelled',
  no_source: 'msg.import.noSource',
  needs_confirmation: 'msg.import.needsConfirmation',
  invalid: 'msg.import.invalid',
  failed: 'msg.import.failed',
};

export function initImportTwitch(
  context: DashboardContext,
  services: DashboardServices,
  onImported: () => Promise<void> | void,
): ImportTwitchModule {
  const { apiBaseUrl, testMode } = context;
  const button = document.getElementById('import-twitch-btn') as HTMLButtonElement | null;
  const statusEl = document.getElementById('import-twitch-status') as HTMLElement | null;
  let alreadyImported = false;

  function setStatus(message: string, isError = false): void {
    if (!statusEl) return;
    statusEl.textContent = message;
    // The text says what happened, so the colour only repeats it.
    statusEl.classList.toggle('text-danger', isError);
    statusEl.classList.toggle('text-muted', !isError);
  }

  async function start(overwrite: boolean): Promise<void> {
    const res = await fetchWithAuth(`${apiBaseUrl}/api/auth/twitch-import/start`, {
      method: 'POST',
      body: JSON.stringify({ overwrite }),
    });
    const data = await res.json() as StartResponse;
    if (!data.url) throw new Error(t('msg.import.startFailed'));
    setStatus(t('msg.import.starting'));
    window.location.href = data.url;
  }

  async function handleClick(): Promise<void> {
    if (!button || button.disabled) return;
    if (testMode) {
      showToast(t('msg.import.demo'), 'info');
      return;
    }
    if (!services.getSessionToken()) {
      showToast(t('msg.auth.tokenMissing'), 'error');
      return;
    }
    if (!confirm(t('msg.import.confirmStart'))) return;

    button.disabled = true;
    setStatus('');
    try {
      try {
        await start(false);
      } catch (error) {
        // The channel has settings of its own, or imported before. Ask again,
        // with the number of fields that the import replaces.
        if (error instanceof ApiError && error.status === 409 && error.body.code === 'import_needs_confirmation') {
          const count = error.body.params?.count ?? '';
          if (!confirm(t('msg.import.confirmReplace', { count }))) {
            button.disabled = false;
            return;
          }
          await start(true);
          return;
        }
        throw error;
      }
    } catch (error) {
      const message = error instanceof ApiError
        ? apiErrorMessage(error.body, 'msg.import.startFailed')
        : t('msg.import.startFailed');
      setStatus(message, true);
      showToast(message, 'error');
      button.disabled = false;
    }
  }

  button?.addEventListener('click', () => void handleClick());

  function showResultFromUrl(): boolean {
    const params = new URLSearchParams(window.location.search);
    const result = params.get('import');
    if (!result) return false;

    const copied = Number.parseInt(params.get('copied') || '0', 10) || 0;
    // Drop the flags, so that a reload does not show the message again.
    params.delete('import');
    params.delete('copied');
    const rest = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`);

    if (result === 'ok') {
      const message = t('msg.import.ok', { count: copied });
      setStatus(message);
      showToast(message, 'success');
      void onImported();
    } else {
      const message = t(RESULT_MESSAGES[result] ?? 'msg.import.failed');
      setStatus(message, true);
      showToast(message, 'error');
    }
    return true;
  }

  return {
    showResultFromUrl,
    setAlreadyImported(value: boolean): void {
      alreadyImported = value;
      if (alreadyImported && statusEl && !statusEl.textContent) setStatus(t('msg.import.alreadyImported'));
    },
  };
}
