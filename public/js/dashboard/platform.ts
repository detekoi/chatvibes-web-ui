import { fetchWithAuth } from '../common/api.js';
import type { SessionPlatform } from '../common/auth.js';

/**
 * What the dashboard knows about the signed-in channel's platform.
 *
 * The session's platform and its capabilities come from `/api/auth/status`, so
 * the page never decides what a platform can do by testing its name. A card or
 * a control says what it needs with `data-requires="<capability>"`, and a
 * block that belongs to one platform says so with `data-platform-only`.
 */
export interface PlatformInfo {
  platform: SessionPlatform;
  capabilities: Record<string, boolean>;
  /** AltStream only: "valid", or why the stored bot token no longer works. */
  credentialStatus?: string;
  /** AltStream only: the channel copied its settings from Twitch before. */
  importedFromTwitch?: boolean;
}

interface AuthStatusResponse {
  success?: boolean;
  platform?: string;
  capabilities?: Record<string, boolean>;
  credentialStatus?: string;
  importedFromTwitch?: boolean;
}

/** The display name of a platform. Brand names are not translated. */
export function platformDisplayName(platform: SessionPlatform): string {
  return platform === 'altstream' ? 'AltStream' : 'Twitch';
}

/**
 * Capabilities to use when the status call fails. Twitch channels had every
 * control before AltStream existed, so a failure leaves them as they were. An
 * AltStream channel gets the narrow set, so a failure never shows a control
 * that its platform cannot honor.
 */
function fallbackCapabilities(platform: SessionPlatform): Record<string, boolean> {
  if (platform === 'twitch') return {};
  return { subscribers: true };
}

/**
 * Ask the server what the session's platform can do.
 * @param apiBaseUrl - The API origin
 * @param storedPlatform - The platform that sign-in stored, used if the call fails
 */
export async function loadPlatformInfo(apiBaseUrl: string, storedPlatform: SessionPlatform): Promise<PlatformInfo> {
  try {
    const res = await fetchWithAuth(`${apiBaseUrl}/api/auth/status`, { method: 'GET' });
    const data = await res.json() as AuthStatusResponse;
    const platform: SessionPlatform = data.platform === 'altstream' ? 'altstream' : data.platform === 'twitch' ? 'twitch' : storedPlatform;
    return {
      platform,
      capabilities: data.capabilities && typeof data.capabilities === 'object' ? data.capabilities : fallbackCapabilities(platform),
      credentialStatus: data.credentialStatus,
      importedFromTwitch: data.importedFromTwitch === true,
    };
  } catch (error) {
    console.warn('Could not read the platform of this session:', error);
    return { platform: storedPlatform, capabilities: fallbackCapabilities(storedPlatform) };
  }
}

/**
 * Whether a capability is on. A capability that the server did not list is on
 * for Twitch and off for any other platform, which matches the table on the server.
 */
export function hasCapability(info: PlatformInfo, capability: string): boolean {
  const listed = info.capabilities[capability];
  if (typeof listed === 'boolean') return listed;
  return info.platform === 'twitch';
}

/**
 * Show or hide every control that depends on the platform.
 *
 * `hidden` removes the control from the page and from the accessibility tree.
 * An `<option>` is also disabled, because some browsers still list a hidden option.
 */
export function applyPlatform(info: PlatformInfo, root: ParentNode = document): void {
  document.documentElement.dataset.platform = info.platform;

  root.querySelectorAll<HTMLElement>('[data-requires]').forEach((el) => {
    const allowed = hasCapability(info, el.dataset.requires || '');
    el.hidden = !allowed;
    if (el instanceof HTMLOptionElement) el.disabled = !allowed;
  });

  root.querySelectorAll<HTMLElement>('[data-platform-only]').forEach((el) => {
    el.hidden = el.dataset.platformOnly !== info.platform;
  });

  const nameEl = document.getElementById('platform-name');
  if (nameEl) nameEl.textContent = platformDisplayName(info.platform);
}

/** True when the status says that the stored AltStream bot token no longer works. */
export function needsReauth(info: PlatformInfo): boolean {
  return info.platform !== 'twitch' && !!info.credentialStatus && info.credentialStatus !== 'valid';
}
