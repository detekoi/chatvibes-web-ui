/**
 * Import from Twitch, the OAuth half.
 *
 * An AltStream session cannot start a Twitch login directly, because the
 * browser navigation that starts OAuth carries no Authorization header. So:
 *
 *   1. POST /api/auth/twitch-import/start (with the session) returns a URL with
 *      a short-lived signed ticket that names the AltStream user.
 *   2. GET /auth/twitch?intent=import&ticket=... checks the ticket and puts a
 *      new signed ticket in the state cookie.
 *   3. The Twitch callback hands over to handleImportCallback, which verifies
 *      the ticket from the cookie again. The cookie is not signed, so the
 *      signed ticket is the only proof of which channel the import writes to.
 *
 * The import flow never creates a Twitch session and never changes the Twitch
 * channel. It asks Twitch only who the person is (no scopes), reads that
 * channel's TTS config, and copies the allowed fields to the AltStream
 * channel's config. Nothing from Twitch is stored: the access token is dropped.
 */

import axios from "axios";
import jwt from "jsonwebtoken";
import type { Request, Response } from "express";
import { config, secrets } from "../config";
import { db, COLLECTIONS } from "../services/firestore";
import { validateTwitchToken } from "../services/twitch";
import { buildImportUpdate, changedImportFields } from "../services/twitchImport";
import { PLATFORM_ALTSTREAM, isValidPlatformKey, platformOf } from "../services/platform";
import { SESSION_ISSUER } from "./session";
import type { OAuthStatePayload } from "./state";
import { logger, redactSensitive } from "../logger";

const TWITCH_TOKEN_URL = "https://id.twitch.tv/oauth2/token";

/** Not a session audience, so a ticket cannot be used as a session token. */
export const IMPORT_TICKET_AUDIENCE = "wildcat-tts-import";
export const IMPORT_TICKET_TTL = "5m";
/** The ticket in the state cookie lives as long as the cookie does. */
export const IMPORT_STATE_TICKET_TTL = "10m";

/** The result flags that the dashboard reads from `?import=`. */
export type ImportResult =
  | "ok"
  | "cancelled"
  | "no_source"
  | "needs_confirmation"
  | "invalid"
  | "failed";

/**
 * Sign the ticket that starts an import.
 * @param userId - The AltStream session's user id ("as:<id>")
 * @param overwrite - Whether the streamer confirmed replacing existing settings
 * @param expiresIn - How long the ticket is valid
 * @return The signed ticket
 */
export function signImportTicket(
  userId: string,
  overwrite: boolean,
  expiresIn: "5m" | "10m" = IMPORT_TICKET_TTL,
): string {
  return jwt.sign({ userId, overwrite, purpose: "twitch-import" }, secrets.JWT_SECRET, {
    expiresIn,
    issuer: SESSION_ISSUER,
    audience: IMPORT_TICKET_AUDIENCE,
  });
}

/**
 * Check a ticket.
 * @param ticket - The value of the `ticket` query parameter
 * @return The user and the overwrite flag, or null when the ticket is not valid
 */
export function verifyImportTicket(ticket: unknown): { userId: string; overwrite: boolean } | null {
  if (typeof ticket !== "string" || !ticket) return null;
  try {
    const decoded = jwt.verify(ticket, secrets.JWT_SECRET, {
      issuer: SESSION_ISSUER,
      audience: IMPORT_TICKET_AUDIENCE,
    }) as { userId?: unknown; overwrite?: unknown; purpose?: unknown };
    if (decoded.purpose !== "twitch-import" || typeof decoded.userId !== "string") return null;
    if (!isValidPlatformKey(decoded.userId) || platformOf(decoded.userId) !== PLATFORM_ALTSTREAM) return null;
    return { userId: decoded.userId, overwrite: decoded.overwrite === true };
  } catch {
    return null;
  }
}

/**
 * Send the browser back to the dashboard with the result.
 * @param res - Express response object
 * @param result - The result flag
 * @param copied - How many fields were copied, for "ok"
 */
export function redirectToDashboard(res: Response, result: ImportResult, copied?: number): void {
  if (!config.FRONTEND_URL) {
    res.status(500).send("Server configuration error");
    return;
  }
  const url = new URL(config.FRONTEND_URL);
  url.pathname = "/dashboard.html";
  url.searchParams.set("import", result);
  if (copied !== undefined) url.searchParams.set("copied", String(copied));
  res.redirect(url.toString());
}

/**
 * The Twitch callback for the import flow.
 * @param req - Express request object
 * @param res - Express response object
 * @param payload - The state cookie's payload, which holds the signed ticket
 */
export async function handleImportCallback(req: Request, res: Response, payload: OAuthStatePayload): Promise<void> {
  const { code, error: twitchError } = req.query;
  // The cookie is not signed. Only the signed ticket in it names the channel.
  const ticket = verifyImportTicket(payload.k);

  if (twitchError) {
    logger.info({ twitchError }, "[TwitchImport] The Twitch login was cancelled");
    redirectToDashboard(res, "cancelled");
    return;
  }
  if (!ticket) {
    logger.warn("[TwitchImport] The callback had no valid ticket");
    redirectToDashboard(res, "invalid");
    return;
  }
  const altstreamUserId = ticket.userId;

  try {
    const tokenResponse = await axios.post<{ access_token?: string }>(TWITCH_TOKEN_URL, null, {
      params: {
        client_id: secrets.TWITCH_CLIENT_ID,
        client_secret: secrets.TWITCH_CLIENT_SECRET,
        code,
        grant_type: "authorization_code",
        redirect_uri: config.CALLBACK_URL,
      },
    });
    const accessToken = tokenResponse.data.access_token;
    if (!accessToken) throw new Error("No access token received from Twitch");

    // Who the person is on Twitch. The token is not kept.
    const twitchUser = await validateTwitchToken(accessToken);

    const managedRef = db.collection(COLLECTIONS.MANAGED_CHANNELS).doc(altstreamUserId);
    const managed = await managedRef.get();
    if (!managed.exists || managed.data()?.platform !== PLATFORM_ALTSTREAM) {
      redirectToDashboard(res, "invalid");
      return;
    }

    const sourceSnap = await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(twitchUser.user_id).get();
    if (!sourceSnap.exists) {
      redirectToDashboard(res, "no_source");
      return;
    }

    const targetRef = db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(altstreamUserId);
    const targetSnap = await targetRef.get();
    const target = (targetSnap.exists ? targetSnap.data() : {}) ?? {};

    // The start route asked already. This asks again for the case that the
    // channel changed in between, or the ticket was made with no confirmation.
    const wouldReplace = changedImportFields(target).length > 0 || Boolean(managed.data()?.importedFromTwitch);
    if (wouldReplace && !ticket.overwrite) {
      redirectToDashboard(res, "needs_confirmation");
      return;
    }

    const { update, copied } = buildImportUpdate(sourceSnap.data() ?? {});
    if (copied.length > 0) {
      // update() replaces each named field as a whole, so a map such as the
      // pronunciations does not end up half old and half new.
      if (targetSnap.exists) await targetRef.update(update);
      else await targetRef.set(update);
    }
    await managedRef.set({
      importedFromTwitch: { twitchUserId: twitchUser.user_id, at: new Date() },
    }, { merge: true });

    logger.info({ copied: copied.length }, "[TwitchImport] Imported");
    redirectToDashboard(res, "ok", copied.length);
  } catch (error) {
    const err = error as { message: string; response?: { data?: unknown } };
    logger.error({ error: err.message, responseData: redactSensitive(err.response?.data) }, "[TwitchImport] Failed");
    redirectToDashboard(res, "failed");
  }
}
