/**
 * The credential check behind routes that need a channel to be connected.
 *
 * Several routes asked getValidTwitchTokenForUser before they did anything,
 * including routes that never call Twitch (the OBS token routes only read and
 * write a Firestore document). That made the question "is this channel
 * connected?" a Twitch question. It is now a per-platform one, answered by the
 * provider for the session's platform:
 *
 *   Twitch     A valid Twitch token exists, refreshed when it is stale. This is
 *              the existing behavior, unchanged.
 *   AltStream  A bot token is stored at users/<as:id>/private/altstream as
 *              `botToken`. It is checked with AltStream (the token lookup), not
 *              only for presence, so a revoked token ends access. A passing
 *              check is reused for 5 minutes. When AltStream cannot be reached
 *              the check passes and is not cached.
 *
 * A route that needs the Twitch token itself (to call Helix) does not use this.
 * It stays on getValidTwitchTokenForUser and is refused for any other platform
 * first (see platformUnsupported in api/utils.ts).
 */

import { createHash } from "crypto";
import { db } from "./firestore";
import { getValidTwitchTokenForUser } from "./twitch";
import { lookupBotToken, type AltstreamError } from "./altstream";
import { PLATFORM_ALTSTREAM, PLATFORM_TWITCH, stripPlatform, type SessionPlatform } from "./platform";
import { logger } from "../logger";
import type { Secrets } from "../config";

export type CredentialCheck =
  | { ok: true }
  | { ok: false; reason: "missing" | "needs_reauth" | "not_found"; message: string };

export interface CredentialProvider {
  readonly platform: SessionPlatform;
  /**
   * Whether a channel's credential is present and usable. It resolves with a
   * result and does not throw for an expected failure.
   * @param userId - The session's user id (bare for Twitch, "as:<id>" for AltStream)
   * @param secrets - The loaded secrets object
   */
  check(userId: string, secrets: Secrets): Promise<CredentialCheck>;
}

export const twitchCredentialProvider: CredentialProvider = {
  platform: PLATFORM_TWITCH,
  async check(userId, secrets) {
    try {
      await getValidTwitchTokenForUser(userId, secrets);
      return { ok: true };
    } catch (error) {
      const message = (error as Error).message;
      const notFound = message.includes("not found in managed channels");
      return { ok: false, reason: notFound ? "not_found" : "needs_reauth", message };
    }
  },
};

/** Where the AltStream bot token is stored. The login route writes it, and the TTS bot reads it. */
export const ALTSTREAM_CREDENTIAL_PATH = { collection: "users", subcollection: "private", doc: "altstream" } as const;

function altstreamCredentialRef(userId: string) {
  return db
    .collection(ALTSTREAM_CREDENTIAL_PATH.collection)
    .doc(userId)
    .collection(ALTSTREAM_CREDENTIAL_PATH.subcollection)
    .doc(ALTSTREAM_CREDENTIAL_PATH.doc);
}

/**
 * The bot token stored for an AltStream channel, or null when there is none.
 * @param userId - The channel's key ("as:<id>")
 * @return The token. Do not log it.
 */
export async function getStoredAltstreamToken(userId: string): Promise<string | null> {
  const snap = await altstreamCredentialRef(userId).get();
  const token = snap.exists ? snap.data()?.botToken : undefined;
  return typeof token === "string" && token.trim() ? token.trim() : null;
}

/** How long a successful check of a stored token is reused. */
export const ALTSTREAM_CHECK_TTL_MS = 5 * 60 * 1000;

interface CachedCheck {
  /** A short hash of the token, so a new token is checked at once. */
  fingerprint: string;
  at: number;
  result: CredentialCheck;
}

// Per instance, in memory. A second instance checks again, which costs one call.
const altstreamChecks = new Map<string, CachedCheck>();

/** Forget cached checks. The login route calls it for the user it just signed in. */
export function clearAltstreamCredentialCache(userId?: string): void {
  if (userId === undefined) altstreamChecks.clear();
  else altstreamChecks.delete(userId);
}

export const altstreamCredentialProvider: CredentialProvider = {
  platform: PLATFORM_ALTSTREAM,
  async check(userId) {
    let token: string | null;
    try {
      token = await getStoredAltstreamToken(userId);
    } catch (error) {
      return { ok: false, reason: "missing", message: (error as Error).message };
    }
    if (!token) {
      altstreamChecks.delete(userId);
      return { ok: false, reason: "missing", message: "No AltStream bot token is stored for this channel." };
    }

    const fingerprint = createHash("sha256").update(token).digest("hex").slice(0, 16);
    const cached = altstreamChecks.get(userId);
    if (cached && cached.fingerprint === fingerprint && Date.now() - cached.at < ALTSTREAM_CHECK_TTL_MS) {
      return cached.result;
    }

    let info;
    try {
      info = await lookupBotToken(token);
    } catch (error) {
      // AltStream could not answer, so the token is not known to be bad. The
      // check passes and is not cached, so the next call asks again. A revoked
      // token ends access as soon as AltStream is reachable.
      logger.warn({ userId, code: (error as AltstreamError).code }, "Could not verify the AltStream bot token; allowing for now");
      return { ok: true };
    }

    let result: CredentialCheck = { ok: true };
    if (!info) {
      result = { ok: false, reason: "needs_reauth", message: "AltStream does not know this bot token." };
    } else if (info.revokedAt) {
      result = { ok: false, reason: "needs_reauth", message: "The AltStream bot token was revoked." };
    } else if (info.createdById && info.createdById !== stripPlatform(userId)) {
      result = { ok: false, reason: "needs_reauth", message: "The AltStream bot token belongs to another account." };
    }

    altstreamChecks.set(userId, { fingerprint, at: Date.now(), result });
    return result;
  },
};

const PROVIDERS: Record<SessionPlatform, CredentialProvider> = {
  [PLATFORM_TWITCH]: twitchCredentialProvider,
  [PLATFORM_ALTSTREAM]: altstreamCredentialProvider,
};

/**
 * The credential provider of a platform.
 * @param platform - The session's platform
 * @return Its provider
 */
export function credentialProviderFor(platform: SessionPlatform): CredentialProvider {
  return PROVIDERS[platform];
}

/**
 * Check a channel's credential on its own platform.
 * @param platform - The session's platform
 * @param userId - The session's user id
 * @param secrets - The loaded secrets object
 * @return The result of the platform's check
 */
export function checkChannelCredential(platform: SessionPlatform, userId: string, secrets: Secrets): Promise<CredentialCheck> {
  return credentialProviderFor(platform).check(userId, secrets);
}
