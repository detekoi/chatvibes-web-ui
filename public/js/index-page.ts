/**
 * The landing page: the Ko-fi support dialog, plus i18n.
 *
 * Lifted out of an inline `<script>` so the iframe's accessible name comes from
 * the catalog — an inline classic script cannot import, and a screen reader
 * announcing an English name inside an otherwise translated page is exactly the
 * kind of gap that survives a visual check.
 */

import { apiErrorMessage, initI18n, t } from './common/i18n.js';
import { storeSessionData } from './common/auth.js';

const i18nDone = initI18n();

const dialog = document.getElementById('kofi-modal') as HTMLDialogElement | null;
const openBtn = document.getElementById('kofi-open');
const closeBtn = document.getElementById('kofi-close');
const embedContainer = document.getElementById('kofi-embed-container');

if (dialog) {
  const open = (): void => {
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    // Built on first open rather than at load, so the third-party frame is not
    // fetched for the many visitors who never open it.
    if (embedContainer && !embedContainer.querySelector('iframe')) {
      const iframe = document.createElement('iframe');
      iframe.src = 'https://ko-fi.com/parfaitfair/?hidefeed=true&widget=true&embed=true';
      iframe.title = t('msg.kofi.iframeTitle');
      iframe.className = 'kofi-iframe';
      embedContainer.appendChild(iframe);
    }
  };

  const close = (): void => {
    if (typeof dialog.close === 'function') {
      if (dialog.open) dialog.close();
    } else {
      dialog.removeAttribute('open');
    }
  };

  openBtn?.addEventListener('click', (e) => { e.preventDefault(); open(); });
  closeBtn?.addEventListener('click', (e) => { e.preventDefault(); close(); });

  dialog.addEventListener('click', (e) => {
    if (e.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const isInside =
      e.clientX >= rect.left && e.clientX <= rect.right &&
      e.clientY >= rect.top && e.clientY <= rect.bottom;
    if (!isInside) close();
  });
}

/*
 * AltStream sign-in: the streamer pastes a bot token, the server checks it with
 * AltStream and answers with a session. The token goes in the body of a POST,
 * never in an address, and this page keeps nothing of it after the request.
 */
interface AltstreamLoginResponse {
  success?: boolean;
  session_token?: string;
  user?: { login?: string; id?: string; displayName?: string; platform?: string };
  code?: string;
  error?: string;
  params?: Record<string, string>;
}

const altstreamForm = document.getElementById('altstream-form') as HTMLFormElement | null;
const altstreamOpen = document.getElementById('altstream-toggle') as HTMLButtonElement | null;
const altstreamInput = document.getElementById('altstream-token') as HTMLInputElement | null;
const altstreamToggle = document.getElementById('altstream-token-toggle') as HTMLButtonElement | null;
const altstreamSubmit = document.getElementById('altstream-submit') as HTMLButtonElement | null;
const altstreamStatus = document.getElementById('altstream-status') as HTMLElement | null;

if (altstreamForm && altstreamOpen && altstreamInput && altstreamToggle && altstreamSubmit && altstreamStatus) {
  const setStatus = (message: string): void => {
    altstreamStatus.textContent = message;
  };

  // The form stays hidden until the streamer asks for it. The status line sits
  // outside the form, so a message is never lost when the form is closed.
  const setFormOpen = (open: boolean): void => {
    altstreamForm.hidden = !open;
    altstreamOpen.setAttribute('aria-expanded', String(open));
  };

  altstreamOpen.addEventListener('click', () => {
    const open = altstreamForm.hidden;
    setFormOpen(open);
    if (open) altstreamInput.focus();
  });

  // The name stays the same. aria-pressed carries the state, so a screen
  // reader says "Show token, pressed" and not a name that changes under it.
  const syncToggle = async (): Promise<void> => {
    await i18nDone;
    altstreamToggle.textContent = t('msg.altstream.toggleToken');
    altstreamToggle.setAttribute('aria-pressed', String(altstreamInput.type === 'text'));
  };
  void syncToggle();

  altstreamToggle.addEventListener('click', () => {
    altstreamInput.type = altstreamInput.type === 'password' ? 'text' : 'password';
    void syncToggle();
  });

  altstreamForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (altstreamSubmit.disabled) return;

    const token = altstreamInput.value.trim();
    if (!token) {
      setStatus(t('msg.altstream.tokenRequired'));
      altstreamInput.focus();
      return;
    }

    altstreamSubmit.disabled = true;
    setStatus(t('msg.altstream.signingIn'));
    try {
      const response = await fetch('/auth/altstream/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      const data = await response.json().catch(() => ({})) as AltstreamLoginResponse;
      if (!response.ok || !data.success || !data.session_token || !data.user?.login || !data.user.id) {
        const body = { code: data.code, params: data.params, error: data.error };
        // An unapproved channel gets a link to request access.
        const contactUrl = data.params?.contactUrl;
        setStatus(apiErrorMessage(body, 'msg.altstream.failed'));
        if (contactUrl && /^https:\/\//.test(contactUrl)) {
          const link = document.createElement('a');
          link.className = 'wc-link wc-link--underline';
          link.href = contactUrl;
          link.target = '_blank';
          link.rel = 'noopener';
          link.textContent = t('msg.altstream.requestAccess');
          altstreamStatus.append(' ', link);
        }
        altstreamSubmit.disabled = false;
        altstreamInput.focus();
        return;
      }

      storeSessionData({
        login: data.user.login,
        id: data.user.id,
        sessionToken: data.session_token,
        platform: 'altstream',
      });
      // Nothing else on the page needs the token.
      altstreamInput.value = '';
      setStatus(t('msg.altstream.signedIn'));
      window.location.href = 'dashboard.html';
    } catch (error) {
      console.error('AltStream sign-in failed:', error);
      setStatus(apiErrorMessage({ code: 'network_error' }, 'msg.altstream.failed'));
      altstreamSubmit.disabled = false;
    }
  });

  // The dashboard sends a signed-out AltStream streamer here.
  // Delayed until after the load, because scrolling to the #fragment moves
  // focus to the page and would undo an earlier call.
  if (window.location.hash === '#altstream-form') {
    // Open the form first. A hidden input cannot take focus.
    setFormOpen(true);
    const focusToken = (): void => { window.setTimeout(() => altstreamInput.focus(), 0); };
    if (document.readyState === 'complete') focusToken();
    else window.addEventListener('load', focusToken, { once: true });
  }
}
