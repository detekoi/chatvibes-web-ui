/**
 * Twitch API service module
 * Handles token management, validation, and API calls
 */

import axios, { AxiosRequestConfig } from "axios";
import { db, FieldValue, COLLECTIONS } from "./firestore";
import { logger, redactSensitive } from "../logger";
import type { Secrets } from "../config";

// Twitch API endpoints
const TWITCH_TOKEN_URL = "https://id.twitch.tv/oauth2/token";
const TWITCH_VALIDATE_URL = "https://id.twitch.tv/oauth2/validate";
const TWITCH_HELIX_BASE = "https://api.twitch.tv/helix";

// Type definitions for Twitch API responses
interface TwitchTokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  scope?: string[];
  token_type?: string;
}

interface TwitchValidateResponse {
  client_id: string;
  login: string;
  scopes: string[];
  user_id: string;
  expires_in: number;
}

interface TwitchUserData {
  twitchUserId?: string;
  twitchAccessTokenExpiresAt?: FirebaseFirestore.Timestamp;
  needsTwitchReAuth?: boolean;
}

interface RefreshTokenResult {
  newAccessToken: string;
  newRefreshToken: string;
  expiresAt: Date;
}

interface ModeratorResult {
  success: boolean;
  error?: string;
}

/** A Twitch account as returned by Helix /users. `id` is immutable; `login` is not. */
interface TwitchAccount {
  id: string;
  login: string;
  displayName: string;
}

/**
 * Refreshes a Twitch access token using the refresh token
 * @param currentRefreshToken - The current refresh token
 * @param secrets - The loaded secrets object
 * @return The new tokens and expiration
 */
async function refreshTwitchToken(currentRefreshToken: string, secrets: Secrets): Promise<RefreshTokenResult> {
  if (!secrets.TWITCH_CLIENT_ID || !secrets.TWITCH_CLIENT_SECRET) {
    logger.error("Twitch client ID or secret not configured for token refresh.");
    throw new Error("Server configuration error for Twitch token refresh.");
  }

  logger.info("Attempting to refresh Twitch token...");

  try {
    const refreshResponse = await axios.post<TwitchTokenResponse>(TWITCH_TOKEN_URL, null, {
      params: {
        client_id: secrets.TWITCH_CLIENT_ID,
        client_secret: secrets.TWITCH_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: currentRefreshToken,
      },
    });

    const { access_token: newAccessToken, refresh_token: newRefreshToken, expires_in: expiresIn } = refreshResponse.data;

    if (!newAccessToken || !newRefreshToken) {
      logger.error({ responseData: redactSensitive(refreshResponse.data) }, "Missing access_token or refresh_token in refresh response");
      throw new Error("Twitch did not return the expected refreshed tokens.");
    }

    const expiresAt = new Date(Date.now() + (expiresIn * 1000));
    logger.info({ expiresAt: expiresAt.toISOString() }, "Successfully refreshed Twitch token");

    return {
      newAccessToken,
      newRefreshToken,
      expiresAt,
    };
  } catch (error) {
    const err = error as { message: string; response?: { status?: number; data: unknown } };
    logger.error({
      error: err.message,
      httpStatus: err.response?.status,
      responseData: redactSensitive(err.response?.data),
    }, "Failed to refresh Twitch token");
    // The caller needs the status: only 400 and 401 mean that Twitch refused
    // the refresh token. A timeout or a 5xx does not.
    throw Object.assign(new Error("Failed to refresh Twitch token"), { httpStatus: err.response?.status });
  }
}

/**
 * Gets a valid Twitch access token for a user, refreshing if necessary
 * @param userId - The user's Twitch broadcaster ID
 * @param secrets - The loaded secrets object
 * @return A valid access token
 */
async function getValidTwitchTokenForUser(userId: string, secrets: Secrets): Promise<string> {
  const log = logger.child({ userId });

  if (!db) {
    log.error("Firestore client not initialized!");
    throw new Error("Server configuration error.");
  }

  const userDocRef = db.collection(COLLECTIONS.MANAGED_CHANNELS).doc(userId);
  const userDoc = await userDocRef.get();

  if (!userDoc.exists) {
    log.error("User not found in managed channels");
    throw new Error("User not found in managed channels.");
  }

  const userData = userDoc.data() as TwitchUserData;
  const { twitchAccessTokenExpiresAt, needsTwitchReAuth } = userData;

  if (needsTwitchReAuth) {
    log.error("User needs to re-authenticate with Twitch");
    throw new Error("User needs to re-authenticate with Twitch.");
  }

  const twitchUserId = userId;

  // Check if token is still valid (5 minute buffer)
  const now = new Date();
  const expiresAt = twitchAccessTokenExpiresAt?.toDate();
  const bufferTime = 5 * 60 * 1000; // 5 minutes

  if (expiresAt && (expiresAt.getTime() - now.getTime()) > bufferTime) {
    // Token is still valid, get it from Firestore
    try {
      const oauthDoc = await db.collection("users").doc(twitchUserId).collection("private").doc("oauth").get();
      const accessToken = oauthDoc.data()?.twitchAccessToken;

      if (!accessToken) {
        throw new Error("Access token not found in Firestore");
      }

      log.info("Using existing valid token from Firestore");
      return accessToken;
    } catch (error) {
      const err = error as Error;
      log.warn({ error: err.message }, "Failed to get access token from Firestore, will refresh");
      // Continue to refresh flow
    }
  }

  // Token is expired or missing, refresh it
  log.info("Token expired or missing, refreshing...");

  // The bot refreshes this token too (broadcasterToken.js in the bot), and
  // writes the same fields. Change both together.
  let refreshToken: string | undefined;
  try {
    // Get refresh token from Firestore
    const oauthDoc = await db.collection("users").doc(twitchUserId).collection("private").doc("oauth").get();
    refreshToken = oauthDoc.data()?.twitchRefreshToken;

    if (!refreshToken) {
      throw new Error("Refresh token not found in Firestore");
    }

    // Refresh the token
    const { newAccessToken, newRefreshToken, expiresAt: newExpiresAt } = await refreshTwitchToken(refreshToken, secrets);

    // Store new tokens in Firestore (instead of Secret Manager)
    await db.collection("users").doc(twitchUserId).collection("private").doc("oauth").set({
      twitchAccessToken: newAccessToken,
      twitchRefreshToken: newRefreshToken,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });

    // Update expiration in main user document
    await userDocRef.update({
      twitchAccessTokenExpiresAt: newExpiresAt,
      lastTokenError: null,
      lastTokenErrorAt: null,
    });

    log.info("Successfully refreshed token");
    return newAccessToken;
  } catch (error) {
    const err = error as Error & { httpStatus?: number };
    log.error({ error: err.message, httpStatus: err.httpStatus }, "Failed to refresh token");

    if (refreshToken) {
      // The bot, or another request, can refresh at the same moment. Twitch can
      // then refuse this refresh token because a newer one replaced it. If the
      // stored refresh token changed, use the access token stored with it.
      const current = (await db.collection("users").doc(twitchUserId).collection("private").doc("oauth").get()).data();
      if (current?.twitchRefreshToken && current.twitchRefreshToken !== refreshToken && current.twitchAccessToken) {
        log.info("Token was refreshed by another process, using it");
        return current.twitchAccessToken;
      }
      // A timeout or a Twitch outage does not mean that the user must sign in again.
      if (err.httpStatus !== 400 && err.httpStatus !== 401) {
        throw new Error("Token refresh failed, try again");
      }
    }

    // Mark user as needing re-auth
    await userDocRef.update({
      needsTwitchReAuth: true,
      lastTokenError: err.message,
      lastTokenErrorAt: new Date(),
    });

    throw new Error("Token refresh failed, user needs to re-authenticate");
  }
}

/**
 * Validates a Twitch access token
 * @param accessToken - The access token to validate
 * @return The validation response data
 */
async function validateTwitchToken(accessToken: string): Promise<TwitchValidateResponse> {
  try {
    const response = await axios.get<TwitchValidateResponse>(TWITCH_VALIDATE_URL, {
      headers: { Authorization: `OAuth ${accessToken}` },
    });
    return response.data;
  } catch (error) {
    const err = error as { message: string; response?: { data: unknown } };
    logger.error({
      error: err.message,
      responseData: redactSensitive(err.response?.data),
    }, "Failed to validate Twitch token");
    throw new Error("Token validation failed");
  }
}

/**
 * Makes a Twitch Helix API request with automatic token handling
 * @param userId - The user's Twitch broadcaster ID for token retrieval
 * @param endpoint - The API endpoint (without base URL)
 * @param secrets - The loaded secrets object
 * @param options - Additional axios options
 * @return The API response data
 */
async function makeTwitchApiRequest<T = unknown>(
  userId: string,
  endpoint: string,
  secrets: Secrets,
  options: AxiosRequestConfig = {},
): Promise<T> {
  const accessToken = await getValidTwitchTokenForUser(userId, secrets);

  const response = await axios<T>({
    url: `${TWITCH_HELIX_BASE}${endpoint}`,
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Client-Id": secrets.TWITCH_CLIENT_ID,
      ...options.headers,
    },
    ...options,
  });

  return response.data;
}

/**
 * Gets an app access token for Twitch API calls that don't require user context
 * @param secrets - The loaded secrets object
 * @return An app access token
 */
// App access tokens last about 60 days. One is kept per function instance and
// renewed this long before it expires, or as soon as Helix rejects it.
const APP_TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;
let appTokenCache: { clientId: string; token: string; expiresAt: number } | null = null;

/** Drops the cached app access token. Also used by tests to isolate cases. */
function clearAppAccessTokenCache(): void {
  appTokenCache = null;
}

async function getAppAccessToken(secrets: Secrets): Promise<string> {
  if (
    appTokenCache &&
    appTokenCache.clientId === secrets.TWITCH_CLIENT_ID &&
    Date.now() < appTokenCache.expiresAt - APP_TOKEN_EXPIRY_BUFFER_MS
  ) {
    return appTokenCache.token;
  }
  try {
    const response = await axios.post<TwitchTokenResponse>(TWITCH_TOKEN_URL, null, {
      params: {
        client_id: secrets.TWITCH_CLIENT_ID,
        client_secret: secrets.TWITCH_CLIENT_SECRET,
        grant_type: "client_credentials",
      },
      timeout: 15000,
    });

    if (!response.data?.access_token) {
      throw new Error("No access token in response");
    }

    if (response.data.expires_in) {
      appTokenCache = {
        clientId: secrets.TWITCH_CLIENT_ID,
        token: response.data.access_token,
        expiresAt: Date.now() + response.data.expires_in * 1000,
      };
    }
    return response.data.access_token;
  } catch (error) {
    const err = error as { message: string; response?: { data: unknown } };
    logger.error({
      error: err.message,
      responseData: redactSensitive(err.response?.data),
    }, "[getAppAccessToken] Error getting app access token");
    throw new Error("Failed to get app access token");
  }
}

/**
 * Looks up a Twitch account by username (login)
 * @param username - The Twitch username
 * @param secrets - The loaded secrets object
 * @return The account's id, login and display name, or null if no such account
 */
async function getUserByUsername(username: string, secrets: Secrets): Promise<TwitchAccount | null> {
  try {
    // Use app access token for this lookup (doesn't require user context)
    const appToken = await getAppAccessToken(secrets);

    interface TwitchUsersResponse {
      data: Array<{ id: string; login: string; display_name: string }>;
    }

    const response = await axios.get<TwitchUsersResponse>(`${TWITCH_HELIX_BASE}/users`, {
      params: { login: username.toLowerCase() },
      headers: {
        "Authorization": `Bearer ${appToken}`,
        "Client-Id": secrets.TWITCH_CLIENT_ID,
      },
      timeout: 15000,
    });

    const user = response.data?.data?.[0];
    if (!user) return null;
    return { id: user.id, login: user.login, displayName: user.display_name || user.login };
  } catch (error) {
    const err = error as { message: string; response?: { status?: number; data: unknown } };
    // A revoked or expired token: fetch a fresh one on the next lookup.
    if (err.response?.status === 401) clearAppAccessTokenCache();
    logger.error({
      username: redactSensitive(username),
      error: err.message,
      responseData: redactSensitive(err.response?.data),
    }, "[getUserByUsername] Error looking up account");
    return null;
  }
}

/**
 * Gets a Twitch user ID from a username (login)
 * @param username - The Twitch username
 * @param secrets - The loaded secrets object
 * @return The user ID or null if not found
 */
async function getUserIdFromUsername(username: string, secrets: Secrets): Promise<string | null> {
  const user = await getUserByUsername(username, secrets);
  return user?.id ?? null;
}

/**
 * Adds a user as a moderator in a broadcaster's channel
 * @param broadcasterLogin - The broadcaster's Twitch login
 * @param broadcasterId - The broadcaster's Twitch user ID
 * @param moderatorUserId - The user ID to add as moderator
 * @param secrets - The loaded secrets object
 * @return Success status and optional error message. Object has success (boolean) and optional error (string) properties.
 */
async function addModerator(
  broadcasterLogin: string,
  broadcasterId: string,
  moderatorUserId: string,
  secrets: Secrets,
): Promise<ModeratorResult> {
  try {
    const accessToken = await getValidTwitchTokenForUser(broadcasterId, secrets);

    const response = await axios.post(
      `${TWITCH_HELIX_BASE}/moderation/moderators`,
      null,
      {
        params: {
          broadcaster_id: broadcasterId,
          user_id: moderatorUserId,
        },
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Client-Id": secrets.TWITCH_CLIENT_ID,
        },
        timeout: 15000,
      },
    );

    // 204 No Content means success (moderator was added)
    if (response.status === 204) {
      logger.info({ broadcasterLogin, moderatorUserId }, "[addModerator] Successfully added moderator");
      return { success: true };
    }

    return { success: false, error: `Unexpected status: ${response.status}` };
  } catch (error) {
    const err = error as { message: string; response?: { status: number; data: { message?: string } } };
    const status = err.response?.status;
    const errorData = err.response?.data;
    const errorMessage = errorData?.message || err.message;
    const log = logger.child({ broadcasterLogin, moderatorUserId, status });

    // 401 Unauthorized - token invalid, expired, or missing scope
    if (status === 401) {
      log.warn("Authentication failed - may be missing channel:manage:moderators scope");
      return { success: false, error: "Authentication failed. Missing required scope or invalid token. Please re-authenticate." };
    }

    // 403 Forbidden - user is already a moderator or other permission issue
    if (status === 403) {
      log.info("User is already a moderator (403 response)");
      return { success: true }; // Already a mod, treat as success
    }

    // 400 Bad Request - could be: invalid parameters, user banned, or VIP
    if (status === 400) {
      log.warn({ errorMessage }, "Cannot add user as moderator");
      return { success: false, error: errorMessage || "User cannot be added as moderator (may be banned, VIP, or invalid parameters)" };
    }

    // Other errors
    log.error({
      errorMessage,
      errorData: redactSensitive(errorData),
    }, "Error adding moderator");
    return { success: false, error: errorMessage || "Unknown error occurred" };
  }
}

export {
  refreshTwitchToken,
  getValidTwitchTokenForUser,
  validateTwitchToken,
  makeTwitchApiRequest,
  getAppAccessToken,
  clearAppAccessTokenCache,
  getUserByUsername,
  getUserIdFromUsername,
  addModerator,
  TWITCH_TOKEN_URL,
  TWITCH_VALIDATE_URL,
  TWITCH_HELIX_BASE,
};

export type {
  TwitchTokenResponse,
  TwitchValidateResponse,
  TwitchUserData,
  RefreshTokenResult,
  ModeratorResult,
  TwitchAccount,
};
