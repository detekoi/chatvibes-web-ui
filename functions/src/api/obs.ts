/**
 * OBS integration API routes
 */

import express, {Request, Response, Router} from "express";
import {randomBytes} from "crypto";
import {db, FieldValue, COLLECTIONS} from "../services/firestore";
import {checkChannelCredential} from "../services/credentials";
import {PLATFORM_TWITCH} from "../services/platform";
import {authenticateApiRequest, assertAuthenticated, userPlatform, userChannelName, requireBroadcasterSession } from "../middleware/auth";
import {secrets, config} from "../config";
import {logger} from "../logger";
import {apiError} from "./utils";

/**
 * An OBS failure.
 *
 * These endpoints have always put their prose in `message` rather than `error`,
 * so both carry it: `code` is what a localized client reads, `error` is the
 * shape every other endpoint uses, and `message` is the field this route's
 * existing callers already look at.
 */
function fail(
  res: Response,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
) {
  apiError(res, status, code, message, undefined, {...extra, message});
}

/**
 * The browser-source URL for OBS. `channel` is the channel name as the bot
 * knows it: the bare login on Twitch, "as:<login>" on AltStream, where the
 * colon is URL-encoded.
 * @param channelName - The channel name, from userChannelName
 * @param token - The OBS socket token
 * @return The URL to paste into OBS
 */
export function obsBrowserSourceUrl(channelName: string, token: string): string {
  return `${config.OBS_BROWSER_BASE_URL}/?channel=${encodeURIComponent(channelName)}&token=${token}`;
}

/**
 * Check that the channel is connected on its own platform, and answer the
 * request when it is not. These routes read and write only a Firestore
 * document, so they need the channel connected, not Twitch.
 * @param req - The authenticated request
 * @param res - Express response object
 * @param log - Request logger
 * @return True when the route may go on
 */
async function requireConnectedChannel(req: Request, res: Response, log: typeof logger): Promise<boolean> {
  assertAuthenticated(req);
  const platform = userPlatform(req.user);
  const check = await checkChannelCredential(platform, req.user.userId, secrets);
  if (check.ok) return true;

  log.error({platform, reason: check.reason, error: check.message}, "Token validation failed");
  if (platform === PLATFORM_TWITCH) {
    fail(res, 403, "twitch_reauth_required",
      "Your Twitch authentication has expired. Please reconnect your account.",
      {needsReAuth: true});
  } else {
    fail(res, 403, "platform_reauth_required",
      "Your AltStream connection is missing or expired. Please sign in again.",
      {needsReAuth: true});
  }
  return false;
}

const router: Router = express.Router();

// Route: /api/obs/getToken
router.get("/getToken", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  assertAuthenticated(req);

  const channelLogin = userChannelName(req.user);
  const log = logger.child({endpoint: "/api/obs/getToken", channelLogin});
  log.info("OBS token retrieval requested");

  if (!db) {
    log.error("Firestore client not initialized!");
    fail(res, 500, "server_misconfigured", "Server configuration error.");
    return;
  }

  try {
    // The channel must be connected on its own platform.
    if (!(await requireConnectedChannel(req, res, log))) return;

    // Try to read existing OBS token from Firestore
    const ttsDocRef = db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(req.user.userId);
    const ttsDoc = await ttsDocRef.get();
    const ttsData = ttsDoc.exists ? ttsDoc.data() : null;

    // Check if token exists in Firestore
    if (ttsData?.obsSocketToken) {
      log.info("Retrieved existing OBS token from Firestore");
      res.json({
        success: true,
        token: ttsData.obsSocketToken,
        browserSourceUrl: obsBrowserSourceUrl(channelLogin, ttsData.obsSocketToken),
      });
      return;
    }

    // Generate new OBS token and store in Firestore
    const obsToken = randomBytes(32).toString("hex");
    log.info("Generating new OBS token");

    try {
      // Store token directly in Firestore
      await ttsDocRef.set({
        obsSocketToken: obsToken,
        obsTokenGeneratedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      }, {merge: true});

      log.info("Generated new OBS token and stored in Firestore");

      res.json({
        success: true,
        token: obsToken,
        browserSourceUrl: obsBrowserSourceUrl(channelLogin, obsToken),
      });
    } catch (error) {
      const err = error as Error;
      log.error({error: err.message}, "Failed to store OBS token");
      fail(res, 500, "obs_token_store_failed", "Failed to generate OBS token. Please try again.");
    }
  } catch (error) {
    const err = error as Error;
    log.error({error: err.message}, "Error retrieving OBS token");
    fail(res, 500, "obs_token_fetch_failed", "Failed to retrieve OBS token.");
  }
});

// Route: /api/obs/generateToken
router.post("/generateToken", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  assertAuthenticated(req);

  const channelLogin = userChannelName(req.user);
  const log = logger.child({endpoint: "/api/obs/generateToken", channelLogin});
  log.info("OBS token generation requested");

  if (!db) {
    log.error("Firestore client not initialized!");
    fail(res, 500, "server_misconfigured", "Server configuration error.");
    return;
  }

  try {
    // The channel must be connected on its own platform.
    if (!(await requireConnectedChannel(req, res, log))) return;

    // Generate new OBS token
    const obsToken = randomBytes(32).toString("hex");

    // Store token directly in Firestore
    const ttsDocRef = db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(req.user.userId);
    await ttsDocRef.set({
      obsSocketToken: obsToken,
      obsTokenGeneratedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});

    log.info("Generated new OBS token and stored in Firestore");

    res.json({
      success: true,
      token: obsToken,
      browserSourceUrl: obsBrowserSourceUrl(channelLogin, obsToken),
      message: "New OBS token generated successfully",
    });
  } catch (error) {
    const err = error as Error;
    log.error({error: err.message}, "Error generating OBS token");
    fail(res, 500, "obs_token_generate_failed", "Failed to generate new OBS token.");
  }
});

export default router;
