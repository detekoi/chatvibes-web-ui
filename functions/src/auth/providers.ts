/**
 * Auth providers: how an account proves who it is.
 *
 * A provider turns the credentials of one platform into a verified
 * SessionIdentity. It knows nothing about sessions. Session issuing
 * (auth/session.ts) takes the identity and signs the token, so a new provider
 * adds a way to sign in and changes nothing about the token.
 *
 *   Twitch     OAuth. The callback exchanges the code, then asks this provider
 *              to identify the access token. This is the first provider.
 *   AltStream  Token login. The next step adds a provider whose `authenticate`
 *              takes a pasted bot token and checks it with AltStream. It plugs
 *              in with registerAuthProvider and needs no change to the Twitch
 *              flow or to the token.
 */

import axios from "axios";
import { secrets } from "../config";
import { PLATFORM_ALTSTREAM, PLATFORM_TWITCH, isAltstreamId, isAltstreamLogin, withPlatform, type SessionPlatform } from "../services/platform";
import { AltstreamError, getUser, isBotTokenShape, lookupBotToken } from "../services/altstream";
import type { SessionIdentity } from "./session";

/** What a provider returns: the identity, and anything else the caller may store. */
export interface AuthResult<Details = object> {
  platform: SessionPlatform;
  identity: SessionIdentity;
  details: Details;
}

export interface AuthProvider<Credentials = unknown, Details = object> {
  readonly platform: SessionPlatform;
  /**
   * Verify the credentials and report who they belong to. Throws when they are
   * not valid.
   * @param credentials - What the platform's sign-in produced
   */
  authenticate(credentials: Credentials): Promise<AuthResult<Details>>;
}

// ==========================================
// TWITCH
// ==========================================

const TWITCH_VALIDATE_URL = "https://id.twitch.tv/oauth2/validate";
const TWITCH_USERS_URL = "https://api.twitch.tv/helix/users";

interface TwitchValidateResponse {
  client_id: string;
  login: string;
  scopes: string[];
  user_id: string;
  expires_in: number;
}

interface TwitchUsersResponse {
  data: Array<{ id: string; login: string; display_name: string; email?: string }>;
}

export interface TwitchAuthDetails {
  email: string | null;
  /** Seconds until the access token expires, as Twitch reported. */
  expiresIn: number;
}

export interface TwitchCredentials {
  accessToken: string;
}

/** The Twitch OAuth provider. The authorization-code exchange stays in auth/routes.ts. */
export const twitchAuthProvider: AuthProvider<TwitchCredentials, TwitchAuthDetails> = {
  platform: PLATFORM_TWITCH,
  async authenticate({ accessToken }) {
    const validateResponse = await axios.get<TwitchValidateResponse>(TWITCH_VALIDATE_URL, {
      headers: { Authorization: `OAuth ${accessToken}` },
    });
    if (!validateResponse.data || !validateResponse.data.user_id) {
      throw new Error("Failed to validate token or get user info from Twitch.");
    }

    // Fetch user details including email
    const userResponse = await axios.get<TwitchUsersResponse>(TWITCH_USERS_URL, {
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Client-Id": secrets.TWITCH_CLIENT_ID,
      },
    });
    const userData = userResponse.data.data[0];

    return {
      platform: PLATFORM_TWITCH,
      identity: {
        userId: validateResponse.data.user_id,
        userLogin: validateResponse.data.login.toLowerCase(),
        displayName: userData?.display_name || validateResponse.data.login,
      },
      details: {
        email: userData?.email || null,
        expiresIn: validateResponse.data.expires_in,
      },
    };
  },
};

// ==========================================
// ALTSTREAM
// ==========================================

export type AltstreamAuthFailure =
  | "invalid_token"
  | "token_revoked"
  | "not_channel_owner"
  | "invalid_channel"
  | "unavailable";

/** A sign-in that AltStream or the checks below refuse. `code` says why. */
export class AuthProviderError extends Error {
  constructor(readonly code: AltstreamAuthFailure) {
    super(`AltStream sign-in refused: ${code}`);
    this.name = "AuthProviderError";
  }
}

export interface AltstreamCredentials {
  token: string;
}

export interface AltstreamAuthDetails {
  /** The token itself, for the caller to store. Never log it. */
  botToken: string;
  botName: string;
  tokenId: string;
  tokenPrefix: string;
  /** The AltStream account id, without the "as:" prefix. */
  platformUserId: string;
}

/**
 * AltStream token login. The streamer pastes a bot token that they made in
 * their AltStream settings. The token proves the channel only if it was made
 * by the channel's owner, so the provider checks four things: the token exists
 * and is not revoked, the account behind the channel is a broadcaster, and, when
 * the token record names who made it, that account is the owner.
 *
 * Anyone who holds the token passes this check. That is why the sign-in page
 * says to keep the token private.
 */
export const altstreamAuthProvider: AuthProvider<AltstreamCredentials, AltstreamAuthDetails> = {
  platform: PLATFORM_ALTSTREAM,
  async authenticate({ token }) {
    if (!isBotTokenShape(token)) throw new AuthProviderError("invalid_token");

    try {
      const info = await lookupBotToken(token);
      if (!info) throw new AuthProviderError("invalid_token");
      if (info.revokedAt) throw new AuthProviderError("token_revoked");
      // The channel becomes part of keys and URLs, so it must have the login shape.
      if (!isAltstreamLogin(info.channel)) throw new AuthProviderError("invalid_channel");

      const owner = await getUser(info.channel, token);
      if (!owner || !owner.roles.broadcaster) throw new AuthProviderError("not_channel_owner");
      if (info.createdById && info.createdById !== owner.id) throw new AuthProviderError("not_channel_owner");
      if (!isAltstreamId(owner.id)) throw new AuthProviderError("invalid_channel");

      return {
        platform: PLATFORM_ALTSTREAM,
        identity: {
          userId: withPlatform(PLATFORM_ALTSTREAM, owner.id),
          userLogin: info.channel,
          displayName: owner.displayName || info.channel,
        },
        details: {
          botToken: token,
          botName: info.botName,
          tokenId: info.id,
          tokenPrefix: info.tokenPrefix,
          platformUserId: owner.id,
        },
      };
    } catch (error) {
      if (error instanceof AuthProviderError) throw error;
      // The API said no to the token itself, as opposed to being unreachable.
      if (error instanceof AltstreamError && error.code === "unauthorized") throw new AuthProviderError("invalid_token");
      throw new AuthProviderError("unavailable");
    }
  },
};

// ==========================================
// REGISTRY
// ==========================================

// Each provider takes its own credentials, so the registry holds them with the
// input erased. A caller that looks one up by platform knows what to pass it.
type AnyAuthProvider = AuthProvider<never, object>;

const providers = new Map<SessionPlatform, AnyAuthProvider>();

/**
 * Add the provider for a platform. A later registration replaces an earlier one.
 * @param provider - The provider
 */
export function registerAuthProvider<C, D extends object>(provider: AuthProvider<C, D>): void {
  providers.set(provider.platform, provider as unknown as AnyAuthProvider);
}

/**
 * The provider of a platform, if one is registered.
 * @param platform - A session platform
 * @return The provider, or undefined
 */
export function getAuthProvider(platform: SessionPlatform): AnyAuthProvider | undefined {
  return providers.get(platform);
}

registerAuthProvider(twitchAuthProvider);
registerAuthProvider(altstreamAuthProvider);
