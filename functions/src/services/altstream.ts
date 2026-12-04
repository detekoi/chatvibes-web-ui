/**
 * The AltStream API client. Every call to AltStream goes through this module,
 * as every call to Twitch goes through services/twitch.ts.
 *
 * Rules for this file:
 *   - Each call has a 10 second timeout.
 *   - A response is parsed defensively. The API is an early preview, so a field
 *     may be missing or have another type. Nothing here trusts a shape.
 *   - A bot token is never logged, and never put in an error message. Axios
 *     errors carry the request URL (which holds the token for the lookup call),
 *     so this module throws its own AltstreamError with a fixed message.
 *   - AltStream allows 60 requests a minute for each IP address. Callers should
 *     cache (see services/credentials.ts) and rate limit (middleware/rateLimit.ts).
 *
 * Endpoints used:
 *   GET /api/v2/auth/bot-token?token=<token>      no auth; who owns a token
 *   GET /api/v2/users/{username}                  Bearer bot token; a user, relative to the token's channel
 *   GET /api/v1/channels/{login}/rewards          no auth; the channel's rewards
 */

import axios from "axios";
import { config } from "../config";
import { logger } from "../logger";

const log = logger.child({ module: "altstream" });

const REQUEST_TIMEOUT_MS = 10000;

/** Bot tokens are "as_bot_" and 48 hex digits. The check is looser, in case that changes. */
export const ALTSTREAM_TOKEN_PATTERN = /^as_bot_[A-Za-z0-9]{16,128}$/;

/**
 * Whether a value has the shape of a bot token. It does not say the token exists.
 * @param value - The candidate
 * @return True for a string that fits ALTSTREAM_TOKEN_PATTERN
 */
export function isBotTokenShape(value: unknown): value is string {
  return typeof value === "string" && ALTSTREAM_TOKEN_PATTERN.test(value);
}

export type AltstreamErrorCode = "unavailable" | "rate_limited" | "unauthorized" | "bad_response";

/** A failure to get a usable answer from AltStream. The message never holds a token. */
export class AltstreamError extends Error {
  constructor(readonly code: AltstreamErrorCode, readonly status?: number) {
    super(`AltStream request failed: ${code}${status ? ` (${status})` : ""}`);
    this.name = "AltstreamError";
  }
}

export interface BotTokenInfo {
  id: string;
  /** The channel login the token is locked to, lowercase. */
  channel: string;
  botName: string;
  tokenPrefix: string;
  /** The account that created the token: the channel owner for a token made in their settings. */
  createdById: string | null;
  createdAt: string | null;
  revokedAt: string | null;
}

export interface AltstreamUser {
  id: string;
  displayName: string;
  channelName: string;
  roles: {
    broadcaster: boolean;
    moderator: boolean;
    isBot: boolean;
  };
}

export interface AltstreamReward {
  id: string;
  title: string;
  cost: number | null;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** An id as a string. AltStream ids are UUIDs, but a reward id may be a number. */
const idText = (value: unknown): string => {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
};

/**
 * One GET. Returns the parsed body for 200, undefined for 404, and throws an
 * AltstreamError for anything else. A 400 also reads as "no such thing", which
 * is what the lookup answers for a token it cannot parse.
 */
async function getJson(path: string, opts: { params?: Record<string, string>; bearer?: string } = {}): Promise<unknown> {
  let response;
  try {
    response = await axios.get(`${config.ALTSTREAM_API_BASE}${path}`, {
      params: opts.params,
      headers: opts.bearer ? { Authorization: `Bearer ${opts.bearer}` } : undefined,
      timeout: REQUEST_TIMEOUT_MS,
      // Statuses are handled here, not thrown by axios, so no error object
      // (which holds the URL and the headers) ever leaves this function.
      validateStatus: () => true,
    });
  } catch {
    throw new AltstreamError("unavailable");
  }

  const { status } = response;
  if (status >= 200 && status < 300) return response.data;
  if (status === 404 || status === 400) return undefined;
  if (status === 401 || status === 403) throw new AltstreamError("unauthorized", status);
  if (status === 429) throw new AltstreamError("rate_limited", status);
  throw new AltstreamError("unavailable", status);
}

/**
 * Look up who owns a bot token. This call needs no credential.
 * @param token - The bot token
 * @return The token's record, or null when AltStream does not know the token
 */
export async function lookupBotToken(token: string): Promise<BotTokenInfo | null> {
  const body = await getJson("/api/v2/auth/bot-token", { params: { token } });
  if (body === undefined) return null;

  const tokens = isObject(body) ? body.tokens : undefined;
  if (!Array.isArray(tokens)) throw new AltstreamError("bad_response");
  const first = tokens[0];
  if (first === undefined) return null;
  if (!isObject(first)) throw new AltstreamError("bad_response");

  const channel = text(first.channel).trim().toLowerCase();
  if (!channel) throw new AltstreamError("bad_response");

  return {
    id: idText(first.id),
    channel,
    botName: text(first.botName),
    tokenPrefix: text(first.tokenPrefix),
    createdById: idText(first.createdById) || null,
    createdAt: text(first.createdAt) || null,
    revokedAt: first.revokedAt ? (text(first.revokedAt) || "revoked") : null,
  };
}

/**
 * Look up a user, relative to the channel that the bot token belongs to. For
 * the channel's own login this is the owner. For another login it is that
 * viewer, with the viewer's id.
 * @param username - The login to look up
 * @param botToken - The channel's bot token
 * @return The user, or null when there is no such user
 */
export async function getUser(username: string, botToken: string): Promise<AltstreamUser | null> {
  const body = await getJson(`/api/v2/users/${encodeURIComponent(username)}`, { bearer: botToken });
  if (body === undefined) return null;
  if (!isObject(body)) throw new AltstreamError("bad_response");

  const id = idText(body.id);
  if (!id) throw new AltstreamError("bad_response");
  const roles = isObject(body.roles) ? body.roles : {};

  return {
    id,
    displayName: text(body.displayName),
    channelName: text(body.channelName),
    roles: {
      broadcaster: roles.broadcaster === true,
      moderator: roles.moderator === true,
      isBot: roles.isBot === true,
    },
  };
}

/**
 * The rewards of a channel. Rewards cannot be created through the API, so this
 * is the list that a streamer made on AltStream. The field names are not
 * confirmed, so `id`, `name` or `title`, and `cost` are all tolerated.
 * @param login - The channel login
 * @return The rewards. An unknown channel gives an empty list.
 */
export async function listChannelRewards(login: string): Promise<AltstreamReward[]> {
  const body = await getJson(`/api/v1/channels/${encodeURIComponent(login)}/rewards`);
  if (body === undefined) return [];

  const data = isObject(body) ? body.data : undefined;
  const list = isObject(data) ? data.rewards : (Array.isArray(data) ? data : undefined);
  if (!Array.isArray(list)) {
    log.warn("Reward list had an unexpected shape");
    return [];
  }

  const rewards: AltstreamReward[] = [];
  for (const entry of list) {
    if (!isObject(entry)) continue;
    const id = idText(entry.id);
    if (!id) continue;
    const title = text(entry.title) || text(entry.name) || id;
    const cost = typeof entry.cost === "number" && Number.isFinite(entry.cost) ? entry.cost : null;
    rewards.push({ id, title, cost });
  }
  return rewards;
}
