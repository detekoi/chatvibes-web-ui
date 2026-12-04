/**
 * AltStream sign-in: POST /auth/altstream/token.
 *
 * The streamer pastes a bot token. The altstreamAuthProvider checks it, this
 * handler decides whether the channel may use the bot, stores what the TTS bot
 * needs, and issues a session through signSessionToken, the same way the Twitch
 * callback does.
 *
 * Allow-list. An administrator approves a channel by creating
 * altstreamApprovals/{login} before the channel's AltStream id is known. The
 * first sign-in of an approved channel creates managedChannels/as:<id> and
 * deletes the approval, in one transaction. After that the managed document is
 * the allow-list entry, as it is for Twitch. An approval works one time only,
 * so a channel whose managed document was deleted stays out, and a different
 * account that later takes the same login does not get in. A channel with
 * neither gets the same answer that an unapproved Twitch channel gets: 403
 * `channel_not_authorized`.
 *
 * Nothing is written for a channel that is not approved. The token is stored
 * only after every check has passed.
 */

import { randomBytes } from "crypto";
import type { Request, Response } from "express";
import { db, COLLECTIONS, FieldValue } from "../services/firestore";
import { altstreamAuthProvider, AuthProviderError, type AltstreamAuthFailure } from "./providers";
import { signSessionToken } from "./session";
import { ALTSTREAM_CREDENTIAL_PATH, clearAltstreamCredentialCache } from "../services/credentials";
import { registerSubscription } from "../services/altstreamProxy";
import { PLATFORM_ALTSTREAM } from "../services/platform";
import { apiError } from "../api/utils";
import { logger } from "../logger";

const FAILURES: Record<AltstreamAuthFailure, { status: number; code: string; message: string }> = {
  invalid_token: { status: 400, code: "altstream_invalid_token", message: "AltStream does not accept this bot token. Check that you copied all of it." },
  token_revoked: { status: 400, code: "altstream_token_revoked", message: "This bot token was revoked. In AltStream, open Settings, then Channel Bots, and select Generate Bot Token." },
  not_channel_owner: { status: 403, code: "altstream_not_owner", message: "This bot token was not made by the owner of the channel." },
  invalid_channel: { status: 400, code: "altstream_invalid_channel", message: "This channel name cannot be used with WildcatTTS." },
  unavailable: { status: 502, code: "altstream_unavailable", message: "AltStream did not answer. Please try again in a moment." },
};

/**
 * What a channel's TTS config holds right after the first sign-in. It matches
 * what the Twitch callback seeds, plus the OBS token. A field is written only
 * when the channel has not set it, so signing in again changes nothing.
 */
export function seedTtsConfig(existing: Record<string, unknown>): Record<string, unknown> {
  const update: Record<string, unknown> = {};
  if (existing.botRespondsInChat === undefined) update.botRespondsInChat = true;
  if (existing.mode === undefined) update.mode = "command";
  if (!existing.obsSocketToken) {
    update.obsSocketToken = randomBytes(32).toString("hex");
    update.obsTokenGeneratedAt = FieldValue.serverTimestamp();
  }
  return update;
}

export async function handleAltstreamLogin(req: Request, res: Response): Promise<void> {
  const token = req.body?.token;
  if (typeof token !== "string") {
    apiError(res, 400, "altstream_invalid_token", FAILURES.invalid_token.message);
    return;
  }

  try {
    let result;
    try {
      result = await altstreamAuthProvider.authenticate({ token: token.trim() });
    } catch (error) {
      if (error instanceof AuthProviderError) {
        const failure = FAILURES[error.code];
        logger.info({ reason: error.code }, "[AltstreamLogin] Sign-in refused");
        apiError(res, failure.status, failure.code, failure.message);
        return;
      }
      throw error;
    }

    const { identity, details } = result;
    const login = identity.userLogin;
    const managedRef = db.collection(COLLECTIONS.MANAGED_CHANNELS).doc(identity.userId);
    const ttsRef = db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(identity.userId);
    const approvalRef = db.collection(COLLECTIONS.ALTSTREAM_APPROVALS).doc(login);
    const names = {
      channelName: login,
      platformUserLogin: login,
      platformDisplayName: identity.displayName,
    };

    // One transaction, so that an approval is used one time only and two
    // sign-ins at the same moment cannot write over each other.
    const access = await db.runTransaction(async (tx) => {
      const managed = await tx.get(managedRef);
      const approval = managed.exists ? null : await tx.get(approvalRef);
      if (!managed.exists && !approval?.exists) return { approved: false as const };
      const ttsSnap = await tx.get(ttsRef);

      // Past this point the channel may use the bot.
      if (managed.exists) {
        tx.set(managedRef, { ...names, lastLoginAt: new Date() }, { merge: true });
      } else {
        tx.create(managedRef, {
          platform: PLATFORM_ALTSTREAM,
          platformUserId: details.platformUserId,
          ...names,
          isActive: false,
          createdAt: new Date(),
          lastLoginAt: new Date(),
        });
        tx.delete(approvalRef);
      }
      const seed = seedTtsConfig((ttsSnap.data() ?? {}) as Record<string, unknown>);
      if (Object.keys(seed).length > 0) tx.set(ttsRef, seed, { merge: true });
      return {
        approved: true as const,
        created: !managed.exists,
        isActive: managed.exists && managed.data()?.isActive === true,
      };
    });

    if (!access.approved) {
      logger.warn({ login }, "[AltstreamLogin] Channel not approved");
      apiError(res, 403, "channel_not_authorized",
        "Your channel is not authorized to use this bot. Contact me for access.",
        { contactUrl: "https://parfaitfair.com/#contact" });
      return;
    }
    if (access.created) logger.info({ login }, "[AltstreamLogin] Created the managed channel");

    // The TTS bot reads this document. A plain set, so that no field of an
    // older token stays behind.
    await db.collection(ALTSTREAM_CREDENTIAL_PATH.collection)
      .doc(identity.userId)
      .collection(ALTSTREAM_CREDENTIAL_PATH.subcollection)
      .doc(ALTSTREAM_CREDENTIAL_PATH.doc)
      .set({
        botToken: details.botToken,
        botName: details.botName,
        tokenId: details.tokenId,
        tokenPrefix: details.tokenPrefix,
        verifiedAt: FieldValue.serverTimestamp(),
      });
    clearAltstreamCredentialCache(identity.userId);

    // An active channel's subscription holds the old token. Give it the new one.
    // Best effort: the sign-in has worked, and Activate can be run again.
    if (access.isActive) {
      try {
        await registerSubscription(login, details.botToken);
      } catch {
        logger.warn({ login }, "[AltstreamLogin] Could not refresh the chat subscription");
      }
    }

    const sessionToken = signSessionToken({
      userId: identity.userId,
      userLogin: login,
      displayName: identity.displayName,
      platform: PLATFORM_ALTSTREAM,
    });

    logger.info({ login }, "[AltstreamLogin] Signed in");
    res.json({
      success: true,
      session_token: sessionToken,
      user: { login, id: identity.userId, displayName: identity.displayName, platform: PLATFORM_ALTSTREAM },
    });
  } catch (error) {
    logger.error({ error: (error as Error).message }, "[AltstreamLogin] Failed");
    apiError(res, 500, "altstream_login_failed", "Could not sign you in. Please try again.");
  }
}
