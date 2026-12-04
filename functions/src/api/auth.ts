/**
 * Authentication API routes for status and token management
  */

import express, { Request, Response, Router } from "express";
import { db, COLLECTIONS } from "../services/firestore";
import { getValidTwitchTokenForUser } from "../services/twitch";
import { checkChannelCredential } from "../services/credentials";
import { PLATFORM_TWITCH, platformCapabilities } from "../services/platform";
import { authenticateApiRequest, assertAuthenticated, userPlatform, requireBroadcasterSession } from "../middleware/auth";
import { signImportTicket } from "../auth/twitchImport";
import { changedImportFields } from "../services/twitchImport";
import { apiError, platformUnsupported } from "./utils";
import { secrets } from "../config";
import { logger } from "../logger";

const router: Router = express.Router();

// Route: /api/auth/status
router.get("/status", authenticateApiRequest, async (req: Request, res: Response): Promise<void> => {
  const log = logger.child({ endpoint: "/api/auth/status", userLogin: req.user?.userLogin });
  log.info("--- /api/auth/status HIT ---");
  log.debug({ user: req.user }, "Authenticated user from middleware");

  try {
    assertAuthenticated(req);

    // What the session's platform can do. The dashboard reads this to decide
    // which cards to show, so it never tests for a platform by name.
    const platform = userPlatform(req.user);
    const platformInfo = { platform, capabilities: platformCapabilities(platform) };

    const userDocRef = db.collection(COLLECTIONS.MANAGED_CHANNELS).doc(req.user.userId);
    const userDoc = await userDocRef.get();

    if (!userDoc.exists) {
      log.warn({ userLogin: req.user.userLogin, platform }, "User not found in managed channels");
      res.json({
        success: true,
        user: req.user,
        ...platformInfo,
        twitchTokenStatus: "not_found",
        needsTwitchReAuth: true,
      });
      return;
    }

    const userData = userDoc.data();
    if (!userData) {
      res.status(500).json({ success: false, error: "User data not found" });
      return;
    }

    // Another platform has no Twitch token. Its own credential is reported
    // under `credentialStatus`, and the Twitch fields say "not applicable"
    // rather than claim a Twitch token is valid.
    if (platform !== PLATFORM_TWITCH) {
      const credential = await checkChannelCredential(platform, req.user.userId, secrets);
      log.info({ userLogin: req.user.userLogin, platform, credential: credential.ok ? "valid" : credential.reason }, "User auth status");
      res.json({
        success: true,
        user: req.user,
        ...platformInfo,
        credentialStatus: credential.ok ? "valid" : credential.reason,
        importedFromTwitch: Boolean(userData.importedFromTwitch),
        twitchTokenStatus: "not_applicable",
        needsTwitchReAuth: false,
      });
      return;
    }

    const { needsTwitchReAuth, twitchAccessTokenExpiresAt } = userData;

    let twitchTokenStatus = "valid";
    if (needsTwitchReAuth) {
      twitchTokenStatus = "needs_reauth";
    } else if (twitchAccessTokenExpiresAt) {
      const expiresAt = twitchAccessTokenExpiresAt.toDate();
      const now = new Date();
      if (expiresAt <= now) {
        twitchTokenStatus = "expired";
      }
    }

    log.info({ userLogin: req.user.userLogin, twitchTokenStatus }, "User auth status");

    res.json({
      success: true,
      user: req.user,
      ...platformInfo,
      twitchTokenStatus: twitchTokenStatus,
      needsTwitchReAuth: needsTwitchReAuth || false,
    });
  } catch (error) {
    const err = error as Error;
    logger.error({ error: err.message }, "Error checking auth status");
    res.status(500).json({
      success: false,
      error: "Failed to check authentication status",
    });
  }
});

// Route: /api/auth/refresh
router.post("/refresh", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  const log = logger.child({ endpoint: "/api/auth/refresh", userLogin: req.user?.userLogin });
  log.info("--- /api/auth/refresh HIT ---");

  try {
    assertAuthenticated(req);

    const platform = userPlatform(req.user);
    if (platform !== PLATFORM_TWITCH) {
      // No token to refresh yet: report whether the platform's credential is present.
      const credential = await checkChannelCredential(platform, req.user.userId, secrets);
      if (!credential.ok) throw new Error(`${credential.message} Please re-authenticate.`);
    } else {
      // This will automatically refresh the token if needed
      await getValidTwitchTokenForUser(req.user.userLogin, secrets);
    }

    log.info("Token refresh successful");
    res.json({
      success: true,
      message: "Token refreshed successfully",
    });
  } catch (error) {
    const err = error as Error;
    log.error({ error: err.message }, "Token refresh failed");
    res.status(400).json({
      success: false,
      error: err.message,
      needsReauth: err.message.includes("re-authenticate"),
    });
  }
});

// Route: /api/auth/twitch-import/start
// An AltStream session asks to copy its owner's Twitch TTS setup. The answer is
// the URL that starts the Twitch login (see auth/twitchImport.ts). When the
// channel already has settings of its own, or has imported before, the body
// must say `overwrite: true` after the streamer confirmed; otherwise 409.
router.post("/twitch-import/start", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  assertAuthenticated(req);
  const platform = userPlatform(req.user);
  if (platform === PLATFORM_TWITCH) {
    platformUnsupported(res, platform, "twitch_import");
    return;
  }

  const overwrite = req.body?.overwrite === true;
  try {
    const [config, managed] = await Promise.all([
      db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(req.user.userId).get(),
      db.collection(COLLECTIONS.MANAGED_CHANNELS).doc(req.user.userId).get(),
    ]);
    const fields = changedImportFields((config.exists ? config.data() : {}) ?? {});
    const alreadyImported = Boolean(managed.data()?.importedFromTwitch);
    if ((fields.length > 0 || alreadyImported) && !overwrite) {
      apiError(res, 409, "import_needs_confirmation",
        "Your channel already has settings. Importing will replace them.",
        { count: fields.length, alreadyImported }, { needsConfirmation: true });
      return;
    }

    const ticket = signImportTicket(req.user.userId, overwrite);
    res.json({ success: true, url: `/auth/twitch?intent=import&ticket=${encodeURIComponent(ticket)}` });
  } catch (error) {
    logger.error({ error: (error as Error).message }, "Could not start the Twitch import");
    apiError(res, 500, "import_start_failed", "Could not start the import. Please try again.");
  }
});

export default router;
