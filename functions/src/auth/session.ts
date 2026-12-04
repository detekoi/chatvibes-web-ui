/**
 * Session tokens: the one place that signs them.
 *
 * Every sign-in path, whatever the platform, ends here with an identity it has
 * already verified. The claims are {userId, userLogin, displayName, scope?} and
 * `platform` for a platform other than Twitch. The bot verifies the same token
 * with the shared JWT_SECRET_KEY, so the claim names are fixed.
 *
 * On Twitch the claim is left out, which keeps a Twitch token the same as it
 * was before AltStream and tells any reader that "absent" means Twitch. For
 * AltStream the userId is "as:<id>" and the userLogin is the bare login.
 */

import jwt from "jsonwebtoken";
import { secrets } from "../config";
import { PLATFORM_TWITCH, type SessionPlatform } from "../services/platform";

export const SESSION_ISSUER = "wildcat-tts-auth";
export const SESSION_AUDIENCE = "wildcat-tts-api";
export const SESSION_TTL = "7d";

/** A verified account, as a provider reports it. `userId` already carries the platform prefix. */
export interface SessionIdentity {
  userId: string;
  userLogin: string;
  displayName: string;
}

export interface SessionClaims extends SessionIdentity {
  platform?: SessionPlatform;
  /** "viewer" for a viewer session, absent for a broadcaster. */
  scope?: string;
}

/**
 * Sign a session token.
 * @param claims - The verified identity, its platform, and an optional scope
 * @return The signed JWT
 */
export function signSessionToken(claims: SessionClaims): string {
  const { platform, scope, userId, userLogin, displayName } = claims;
  const payload: Record<string, unknown> = { userId, userLogin, displayName };
  if (scope !== undefined) payload.scope = scope;
  if (platform && platform !== PLATFORM_TWITCH) payload.platform = platform;
  return jwt.sign(payload, secrets.JWT_SECRET, {
    expiresIn: SESSION_TTL,
    issuer: SESSION_ISSUER,
    audience: SESSION_AUDIENCE,
  });
}
