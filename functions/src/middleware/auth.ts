/**
 * Authentication middleware for API requests
 */

import jwt from "jsonwebtoken";
import { logger } from "../logger";
import { secrets } from "../config";
import type { Request, Response, NextFunction } from "express";
import { PLATFORM_TWITCH, platformFromClaim, platformOf, stripPlatform, withPlatform, type SessionPlatform } from "../services/platform";

// Define the JWT payload structure
interface JwtPayload {
  userId: string;
  userLogin: string;
  displayName: string;
  scope?: string;
  /**
   * The platform the session belongs to. Absent means Twitch, so a token issued
   * before this claim existed keeps working. The bot verifies the same token
   * (shared JWT_SECRET_KEY), so the claim name is fixed.
   */
  platform?: string;
}

// Define authenticated user structure
interface AuthenticatedUser {
  /** Bare Twitch id, or "as:<id>" for AltStream. This is also the channel doc key and the viewer id. */
  userId: string;
  /** The bare login on every platform. */
  userLogin: string;
  displayName: string;
  scope?: string;
  /**
   * Always set for a user that verifySessionToken returns. It is optional in
   * the type only so that a hand-built user (as in tests) may leave it out,
   * which means Twitch. Read it with userPlatform().
   */
  platform?: SessionPlatform;
}

// Extend Express Request to include authenticated user
declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

/**
 * The token in an `Authorization: Bearer <token>` header, else null. The rate
 * limiter and authenticateApiRequest both read the token here: if they parsed
 * the header differently, a header that one rejects and the other accepts would
 * move a signed-in user out of their own rate limit bucket.
 */
export function bearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length) || null;
}

/**
 * The session token in a request, verified. Throws when it is not valid.
 * @param token - The token after "Bearer ".
 */
export function verifySessionToken(token: string): AuthenticatedUser {
  if (!secrets.JWT_SECRET) throw new Error("JWT_SECRET is not configured");
  const decoded = jwt.verify(token, secrets.JWT_SECRET, {
    audience: ["wildcat-tts-api", "chatvibes-api"],
    issuer: ["wildcat-tts-auth", "chatvibes-auth"],
  }) as JwtPayload;
  const platform = platformFromClaim(decoded.platform);
  // A claim that names no known session platform is not one this code can
  // honor. Falling back to Twitch would read an AltStream-shaped identity as a
  // Twitch one, so the token is refused.
  if (!platform) throw new Error("Unknown platform claim");
  return {
    userId: decoded.userId,
    userLogin: decoded.userLogin,
    displayName: decoded.displayName,
    scope: decoded.scope,
    platform,
  };
}

/**
 * The platform of a session user. A user without one is Twitch.
 * @param user - The authenticated user
 * @return The session platform
 */
export function userPlatform(user: Pick<AuthenticatedUser, "platform">): SessionPlatform {
  return user.platform ?? PLATFORM_TWITCH;
}

/**
 * The channel name a session user owns, in the form used in URLs and in
 * `?channel=`: the bare login on Twitch, "as:<login>" on AltStream.
 * @param user - The authenticated user
 * @return The channel name
 */
export function userChannelName(user: Pick<AuthenticatedUser, "platform" | "userLogin">): string {
  return withPlatform(userPlatform(user), user.userLogin);
}

/**
 * Whether a session user owns the channel that a URL names. Both the platform
 * and the login must match, so a Twitch account named "foo" cannot reach
 * "as:foo", and an AltStream account named "foo" cannot reach "foo".
 * @param user - The authenticated user
 * @param channelName - The :channelName parameter: a bare login or "as:<login>"
 * @return True when the user owns it
 */
export function ownsChannelName(user: Pick<AuthenticatedUser, "platform" | "userLogin">, channelName: string): boolean {
  if (!channelName) return false;
  const requested = channelName.toLowerCase();
  return platformOf(requested) === userPlatform(user) &&
    stripPlatform(requested) === user.userLogin.toLowerCase();
}

/**
 * Middleware to authenticate API requests using JWT tokens
 * @param req - Express request object
 * @param res - Express response object
 * @param next - Express next function
 * @return Calls next() or sends error response
 */
const authenticateApiRequest = (req: Request, res: Response, next: NextFunction): void => {
  const log = logger.child({ path: req.path });
  log.debug("authenticateApiRequest");

  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    log.warn("Missing or malformed Authorization header");
    res.status(401).json({ success: false, message: "Unauthorized: Missing or malformed token." });
    return;
  }

  const token = bearerToken(req);
  if (!token) {
    log.warn("Token not found after Bearer prefix");
    res.status(401).json({ success: false, message: "Unauthorized: Token not found." });
    return;
  }

  if (!secrets.JWT_SECRET) {
    log.error("JWT_SECRET is not configured. Cannot verify token.");
    res.status(500).json({ success: false, message: "Server error: Auth misconfiguration." });
    return;
  }

  try {
    req.user = verifySessionToken(token);
    log.info({ userLogin: req.user.userLogin, platform: req.user.platform }, "User authenticated successfully");
    next();
  } catch (error) {
    const err = error as Error;
    log.warn({ error: err.message }, "Token verification failed");
    res.status(401).json({ success: false, message: "Unauthorized: Invalid or expired token." });
  }
};

export function assertAuthenticated(req: Request): asserts req is Request & { user: AuthenticatedUser } {
  if (!req.user) {
    throw new Error("Unauthenticated - should never reach here post-middleware");
  }
}

export interface AuthenticatedRequest extends Request {
  user: AuthenticatedUser;
}

/**
 * Whether a session can manage a channel. The viewer sign-in issues a session
 * with `scope: "viewer"`. It asks Twitch for no scopes and skips the allow-list,
 * so it must not reach a route that changes a channel. A streamer session has
 * no `scope` claim.
 * @param user - The authenticated user
 * @return True for a streamer session
 */
export function isBroadcasterSession(user: Pick<AuthenticatedUser, "scope">): boolean {
  return user.scope === undefined || user.scope === null;
}

function rejectLimitedSession(res: Response): void {
  res.status(403).json({
    success: false,
    code: "broadcaster_session_required",
    error: "This session cannot manage a channel. Sign in as the streamer.",
  });
}

/**
 * Middleware that refuses a viewer session. Place it after
 * authenticateApiRequest on each route that only a streamer uses.
 */
const requireBroadcasterSession = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    res.status(401).json({ success: false, message: "Unauthorized: Token not found." });
    return;
  }
  if (!isBroadcasterSession(req.user)) {
    rejectLimitedSession(res);
    return;
  }
  next();
};

/**
 * Middleware to verify the authenticated user owns the :channelName param.
 * It also refuses a viewer session.
 * Must be placed after authenticateApiRequest in the middleware chain.
 */
const authorizeChannelAccess = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.user) {
    res.status(401).json({ success: false, message: "Unauthorized: Token not found." });
    return;
  }
  if (!isBroadcasterSession(req.user)) {
    rejectLimitedSession(res);
    return;
  }
  const channelName = req.params.channelName;
  if (!channelName || !ownsChannelName(req.user, channelName)) {
    res.status(403).json({ error: "Unauthorized access to channel settings" });
    return;
  }
  next();
};

export {
  authenticateApiRequest,
  authorizeChannelAccess,
  requireBroadcasterSession,
};

export type {
  JwtPayload,
  AuthenticatedUser,
};

