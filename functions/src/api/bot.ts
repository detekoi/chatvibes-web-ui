/**
 * Bot management API routes
 */

import express, { Request, Response, Router } from "express";
import { db, COLLECTIONS } from "../services/firestore";
import { getValidTwitchTokenForUser, getUserIdFromUsername, addModerator } from "../services/twitch";
import { checkChannelCredential, getStoredAltstreamToken } from "../services/credentials";
import { registerSubscription, removeSubscription } from "../services/altstreamProxy";
import { PLATFORM_TWITCH, withPlatform } from "../services/platform";
import { authenticateApiRequest, assertAuthenticated, userPlatform, userChannelName, requireBroadcasterSession } from "../middleware/auth";
import { secrets, config, secretsLoadedPromise } from "../config";
import { logger } from "../logger";
import { apiError } from "./utils";

const router: Router = express.Router();

const NOT_AUTHORIZED_MESSAGE = "Your channel is not authorized to use this bot. Contact me for access.";
const CONTACT_PARAMS = { contactUrl: "https://parfaitfair.com/#contact" };

/**
 * Activate an AltStream channel: subscribe the TTS bot to its chat on the
 * proxy, then mark the channel active. The order is the point. A channel is
 * marked active only after the subscription exists, and a failed write after
 * the subscription removes it again, so the channel is never left half active.
 * @param req - The authenticated request
 * @param res - Express response object
 */
async function addAltstreamChannel(req: Request, res: Response): Promise<void> {
  assertAuthenticated(req);
  const { userId, userLogin: login, displayName } = req.user;
  const log = logger.child({ endpoint: "/api/bot/add", channelLogin: login, platform: "altstream" });

  const docRef = db.collection(COLLECTIONS.MANAGED_CHANNELS).doc(userId);
  try {
    const existing = await docRef.get();
    if (!existing.exists) {
      log.warn("Channel not approved in Firestore");
      apiError(res, 403, "channel_not_authorized", NOT_AUTHORIZED_MESSAGE, CONTACT_PARAMS);
      return;
    }

    const credential = await checkChannelCredential("altstream", userId, secrets);
    const botToken = credential.ok ? await getStoredAltstreamToken(userId) : null;
    if (!credential.ok || !botToken) {
      apiError(res, 403, "platform_reauth_required",
        "Your AltStream connection is missing or expired. Please sign in again.",
        undefined, { needsReAuth: true });
      return;
    }

    try {
      await registerSubscription(login, botToken);
    } catch {
      apiError(res, 502, "altstream_proxy_failed",
        "Could not connect the bot to your AltStream chat. Please try again in a moment.");
      return;
    }

    try {
      await docRef.set({
        isActive: true,
        channelName: login,
        platformUserLogin: login,
        platformDisplayName: displayName,
        addedAt: new Date(),
      }, { merge: true });
    } catch (writeError) {
      log.error({ error: (writeError as Error).message }, "Could not mark the channel active; removing the subscription");
      try {
        await removeSubscription(login);
      } catch {
        log.error("Could not remove the subscription either");
      }
      apiError(res, 500, "bot_add_failed", "Failed to add bot to your channel. Please try again.");
      return;
    }

    log.info("Bot added to the AltStream channel");
    res.json({
      success: true,
      message: "Bot added to your channel successfully!",
      platform: "altstream",
      channelName: userChannelName(req.user),
    });
  } catch (error) {
    log.error({ error: (error as Error).message }, "Error adding bot");
    apiError(res, 500, "bot_add_failed", "Failed to add bot to your channel. Please try again.");
  }
}

/**
 * Deactivate an AltStream channel. The subscription is removed first. If that
 * fails the channel stays active and the error is returned, so a retry works
 * and the proxy never keeps a subscription for an inactive channel.
 * @param req - The authenticated request
 * @param res - Express response object
 */
async function removeAltstreamChannel(req: Request, res: Response): Promise<void> {
  assertAuthenticated(req);
  const { userId, userLogin: login } = req.user;
  const log = logger.child({ endpoint: "/api/bot/remove", channelLogin: login, platform: "altstream" });

  try {
    try {
      await removeSubscription(login);
    } catch {
      apiError(res, 502, "altstream_proxy_failed",
        "Could not disconnect the bot from your AltStream chat. Please try again in a moment.");
      return;
    }

    await db.collection(COLLECTIONS.MANAGED_CHANNELS).doc(userId).update({
      isActive: false,
      removedAt: new Date(),
    });

    log.info("Bot removed from the AltStream channel");
    res.json({
      success: true,
      message: "Bot removed from your channel successfully!",
      platform: "altstream",
      channelName: userChannelName(req.user),
    });
  } catch (error) {
    log.error({ error: (error as Error).message }, "Error removing bot");
    apiError(res, 500, "bot_remove_failed", "Failed to remove bot from your channel. Please try again.");
  }
}

// Route: /api/bot/status
router.get("/status", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  assertAuthenticated(req);

  // The channel name as the dashboard addresses it: bare on Twitch, "as:<login>" on AltStream.
  const platform = userPlatform(req.user);
  const channelLogin = userChannelName(req.user);
  const log = logger.child({ endpoint: "/api/bot/status", channelLogin });

  if (!db) {
    log.error("Firestore (db) not initialized!");
    apiError(res, 500, "storage_unavailable", "Firestore not available.");
    return;
  }

  try {
    // Ensure the channel's credential is usable. A failure does not stop the
    // status check: the page still shows whether the bot is active.
    const credential = await checkChannelCredential(platform, req.user.userId, secrets);
    if (!credential.ok) {
      log.warn({ platform, reason: credential.reason, error: credential.message }, "Token validation failed, but continuing");
    }

    const docRef = db.collection(COLLECTIONS.MANAGED_CHANNELS).doc(req.user.userId);
    const docSnap = await docRef.get();
    const data = docSnap.data();

    if (docSnap.exists && data?.isActive) {
      res.json({
        success: true,
        isActive: true,
        platform,
        channelName: withPlatform(platform, data.channelName || req.user.userLogin),
        needsReAuth: data.needsTwitchReAuth === true,
      });
    } else {
      res.json({
        success: true,
        isActive: false,
        platform,
        channelName: channelLogin,
        needsReAuth: docSnap.exists && data?.needsTwitchReAuth === true,
      });
    }
  } catch (error) {
    const err = error as Error;
    log.error({ error: err.message }, "Error getting status");
    apiError(res, 500, "bot_status_failed", "Error fetching bot status.");
  }
});

// Route: /api/bot/add
router.post("/add", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  // Ensure secrets are loaded before accessing config
  await secretsLoadedPromise;

  assertAuthenticated(req);

  // On Twitch, adding the bot sets up EventSub and makes the bot a moderator.
  // AltStream has neither: its chat subscription lives on the proxy.
  if (userPlatform(req.user) !== PLATFORM_TWITCH) {
    await addAltstreamChannel(req, res);
    return;
  }

  const { userId: twitchUserId, userLogin: channelLogin, displayName } = req.user;
  const log = logger.child({ endpoint: "/api/bot/add", channelLogin, twitchUserId });

  if (!db) {
    log.error("Firestore (db) not initialized!");
    apiError(res, 500, "storage_unavailable", "Firestore not available.");
    return;
  }

  try {
    // Ensure we have a valid Twitch token for this user
    await getValidTwitchTokenForUser(twitchUserId, secrets);

    log.info("Adding bot to channel");

    const docRef = db.collection(COLLECTIONS.MANAGED_CHANNELS).doc(twitchUserId);

    // Defense-in-depth: verify doc exists (admin-created) even if JWT is valid
    const existingDoc = await docRef.get();
    if (!existingDoc.exists) {
      log.warn("Channel not approved in Firestore");
      // The contact URL travels as a parameter, not embedded in the sentence.
      // The dashboard used to string-match it out of the prose to decide how to
      // render this, which tied the copy to the presentation and broke the
      // moment either changed.
      apiError(
        res,
        403,
        "channel_not_authorized",
        // No URL in the sentence: the client appends it as a link from params,
        // and leaving it here too showed it to the user twice. auth/routes.ts
        // sends the same message without it.
        "Your channel is not authorized to use this bot. Contact me for access.",
        { contactUrl: "https://parfaitfair.com/#contact" },
      );
      return;
    }

    await docRef.set({
      isActive: true,
      twitchUserId,
      twitchUserLogin: channelLogin,
      twitchDisplayName: displayName,
      channelName: channelLogin,
      addedAt: new Date(),
    }, { merge: true });

    log.info("Bot successfully added to channel");

    // Automatically add bot as moderator
    let modStatus: { success: boolean; error?: string } = { success: false, error: "Bot username not configured" };

    if (config.TWITCH_BOT_USERNAME) {
      try {
        log.debug({ botUsername: config.TWITCH_BOT_USERNAME }, "Attempting to add bot as moderator");
        const botUserId = await getUserIdFromUsername(config.TWITCH_BOT_USERNAME, secrets);

        if (botUserId) {
          modStatus = await addModerator(channelLogin, twitchUserId, botUserId, secrets);
          if (modStatus.success) {
            log.info("Bot successfully added as moderator");
          } else {
            log.warn({ error: modStatus.error }, "Failed to add bot as moderator");
          }
        } else {
          log.warn({ botUsername: config.TWITCH_BOT_USERNAME }, "Could not find user ID for bot username");
          modStatus = { success: false, error: "Bot user not found" };
        }
      } catch (modError) {
        const err = modError as Error;
        log.error({ error: err.message }, "Error adding bot as moderator");
        modStatus = { success: false, error: err.message };
      }
    } else {
      log.warn("TWITCH_BOT_USERNAME not configured, skipping moderator setup");
    }

    res.json({
      success: true,
      message: "Bot added to your channel successfully!",
      channelName: channelLogin,
      moderatorStatus: modStatus.success ? "added" : "failed",
      moderatorError: modStatus.success ? undefined : modStatus.error,
    });
  } catch (error) {
    const err = error as Error;
    log.error({ error: err.message }, "Error adding bot");
    if (err.message.includes("re-authenticate")) {
      apiError(res, 401, "twitch_reauth_required", "Please re-authenticate with Twitch to add the bot.", undefined, { details: { needsReauth: true } });
    } else {
      apiError(res, 500, "bot_add_failed", "Failed to add bot to your channel. Please try again.");
    }
  }
});

// Route: /api/bot/remove
router.post("/remove", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  assertAuthenticated(req);

  if (userPlatform(req.user) !== PLATFORM_TWITCH) {
    await removeAltstreamChannel(req, res);
    return;
  }

  // The session's userId is the document key.
  const { userId: twitchUserId } = req.user;
  const channelLogin = userChannelName(req.user);
  const log = logger.child({ endpoint: "/api/bot/remove", channelLogin, twitchUserId });

  if (!db) {
    log.error("Firestore (db) not initialized!");
    apiError(res, 500, "storage_unavailable", "Firestore not available.");
    return;
  }

  try {
    log.info("Removing bot from channel");

    const docRef = db.collection(COLLECTIONS.MANAGED_CHANNELS).doc(twitchUserId);
    await docRef.update({
      isActive: false,
      removedAt: new Date(),
    });

    log.info("Bot successfully removed from channel");
    res.json({
      success: true,
      message: "Bot removed from your channel successfully!",
      channelName: channelLogin,
    });
  } catch (error) {
    const err = error as Error;
    log.error({ error: err.message }, "Error removing bot");
    apiError(res, 500, "bot_remove_failed", "Failed to remove bot from your channel. Please try again.");
  }
});

export default router;