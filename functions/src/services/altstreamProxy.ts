/**
 * The AltStream chat proxy: where a channel's chat subscription lives.
 *
 * AltStream chat does not reach the TTS bot by itself. The proxy keeps one
 * connection per channel and pushes events to the bot, so a channel needs a
 * subscription there for the bot to hear it. This module adds and removes it:
 *
 *   PUT    {ALTSTREAM_PROXY_URL}/altstream/subscriptions/tts/{login}   body {"botToken": "..."}
 *   DELETE {ALTSTREAM_PROXY_URL}/altstream/subscriptions/tts/{login}
 *
 * Both send the header X-Wildcat-Admin-Secret. When the URL or the secret is not
 * set (local development), the call is skipped with a warning and reports
 * `skipped`. A failure throws, and the caller decides what to leave behind.
 * The token and the secret are never logged.
 */

import axios from "axios";
import { config, secrets } from "../config";
import { logger } from "../logger";

const log = logger.child({ module: "altstreamProxy" });

const REQUEST_TIMEOUT_MS = 10000;

export class AltstreamProxyError extends Error {
  constructor(readonly status?: number) {
    super(`AltStream proxy request failed${status ? ` (${status})` : ""}`);
    this.name = "AltstreamProxyError";
  }
}

export type ProxyResult = { skipped: boolean };

/**
 * Whether the proxy is set up.
 * @return True when both the URL and the admin secret are present
 */
export function isProxyConfigured(): boolean {
  return Boolean(config.ALTSTREAM_PROXY_URL && secrets.ALTSTREAM_PROXY_ADMIN_SECRET);
}

async function send(method: "PUT" | "DELETE", login: string, body?: { botToken: string }): Promise<ProxyResult> {
  if (!isProxyConfigured()) {
    log.warn({ method, login }, "AltStream proxy is not configured; skipping the subscription call");
    return { skipped: true };
  }

  const base = config.ALTSTREAM_PROXY_URL.replace(/\/+$/, "");
  try {
    const response = await axios.request({
      method,
      url: `${base}/altstream/subscriptions/tts/${encodeURIComponent(login)}`,
      headers: { "X-Wildcat-Admin-Secret": secrets.ALTSTREAM_PROXY_ADMIN_SECRET },
      data: body,
      timeout: REQUEST_TIMEOUT_MS,
      validateStatus: () => true,
    });
    // DELETE of a subscription that is already gone is the state that was asked for.
    const ok = response.status >= 200 && response.status < 300 || (method === "DELETE" && response.status === 404);
    if (!ok) throw new AltstreamProxyError(response.status);
  } catch (error) {
    if (error instanceof AltstreamProxyError) {
      log.error({ method, login, status: error.status }, "AltStream proxy refused the request");
      throw error;
    }
    // The axios error holds the request headers. Only a fixed message is kept.
    log.error({ method, login }, "AltStream proxy could not be reached");
    throw new AltstreamProxyError();
  }
  return { skipped: false };
}

/**
 * Subscribe the TTS bot to a channel's chat.
 * @param login - The channel login
 * @param botToken - The channel's bot token, which the proxy uses to read chat
 * @return Whether the call was skipped for lack of configuration
 */
export function registerSubscription(login: string, botToken: string): Promise<ProxyResult> {
  return send("PUT", login, { botToken });
}

/**
 * Remove the TTS bot's subscription to a channel's chat.
 * @param login - The channel login
 * @return Whether the call was skipped for lack of configuration
 */
export function removeSubscription(login: string): Promise<ProxyResult> {
  return send("DELETE", login);
}
