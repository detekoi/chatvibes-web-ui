import { Response } from "express";
import { platformDisplayName, type Platform } from "../services/platform";

/**
 * A failure the client can act on, carrying a stable code as well as prose.
 *
 * `error` stays exactly as it was, so any client that reads it keeps working;
 * `code` and `params` are what a localized client uses instead. Without them the
 * only thing crossing the wire is an English sentence, which the dashboard
 * echoes straight into a toast — so localizing the frontend alone would leave
 * every failure message in English.
 *
 * `params` carries the values the message interpolates, so the client can render
 * its own translation rather than parsing them back out of the prose. That is
 * what replaces string-matching a URL to decide how to present an error.
 */
export function apiError(
  res: Response,
  status: number,
  code: string,
  error: string,
  params?: Record<string, unknown>,
  extra?: Record<string, unknown>,
) {
  res.status(status).json({
    success: false as const,
    code,
    error,
    ...(params !== undefined && { params }),
    // Top-level fields the client already reads — `needsReauth`, `details`,
    // `ignored`. They are spread rather than nested so migrating a response to
    // this helper changes what it carries only by adding `code`.
    ...extra,
  });
}


/** The error code for a route that the session's platform cannot use. */
export const PLATFORM_UNSUPPORTED = "platform_unsupported";

/**
 * What a refused route was for. The client gets the token in `params.feature`
 * and translates it, so the English here is only the fallback prose.
 */
const UNSUPPORTED_FEATURES = {
  channel_rewards: "Channel point rewards",
  username_lookup: "Looking up a viewer by name",
  twitch_setting: "This setting",
  twitch_import: "Importing from Twitch",
} as const;

export type UnsupportedFeature = keyof typeof UNSUPPORTED_FEATURES;

/**
 * Refuse a route that needs a feature the session's platform does not have,
 * before anything is read, written or sent to Twitch. It answers 400 rather
 * than 401 or 403: the session is valid and the account is allowed, so a
 * client that signs the user out on 401, or reads 403 as a moderator mute,
 * must not react to it. The `code` is what the client branches on.
 * @param res - Express response object
 * @param platform - The session's platform
 * @param feature - What was asked for
 */
export function platformUnsupported(res: Response, platform: Platform, feature: UnsupportedFeature): void {
  const platformName = platformDisplayName(platform);
  apiError(
    res,
    400,
    PLATFORM_UNSUPPORTED,
    `${UNSUPPORTED_FEATURES[feature]} is not available for ${platformName} channels.`,
    { platform, platformName, feature },
  );
}
