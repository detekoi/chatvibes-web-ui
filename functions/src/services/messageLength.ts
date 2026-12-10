/**
 * The character limit of a viewer message that TTS reads (`maxMessageLength`).
 *
 * The bot owns the behavior (src/lib/messageLength.js in the bot): a TTS reward
 * over the limit is refunded, and every other message is read cut short. This
 * module holds only the range that the web UI validates.
 */

import * as ttsConfig from "./tts-config.json";

const range = (ttsConfig as { MESSAGE_LENGTH?: { MIN?: number; MAX?: number } }).MESSAGE_LENGTH;

/**
 * The range of the limit. The bot mirrors it in tts-config.json as
 * MESSAGE_LENGTH. That file is copied from the bot by a sync script, so an
 * older copy can lack the key. The fallback is 20 to 500.
 */
export const MESSAGE_LENGTH_MIN: number = range?.MIN ?? 20;
export const MESSAGE_LENGTH_MAX: number = range?.MAX ?? 500;

/**
 * @param value - The proposed limit
 * @return True for a whole number in the range
 */
export function isValidMessageLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MESSAGE_LENGTH_MIN && value <= MESSAGE_LENGTH_MAX;
}
