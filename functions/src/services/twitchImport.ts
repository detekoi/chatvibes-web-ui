/**
 * Import of a Twitch channel's TTS setup into an AltStream channel.
 *
 * An AltStream streamer who also has a Twitch channel can copy the settings
 * once, instead of setting everything again. What is copied is a list of
 * names, not "everything except": a field that nobody has thought about does
 * not travel. These never travel: the OBS token, the ignore list, muted rewards,
 * channel point rewards, viewer preferences, YouTube fields, and any setting
 * that needs a capability the AltStream channel lacks (cheers, watch streaks,
 * follows, VIP).
 *
 * Whether the AltStream channel has changed a field is not recorded, so the
 * test is: the field is set to something other than what the first sign-in
 * seeds. A channel with such fields, or one that has imported before, needs the
 * streamer's confirmation before an import replaces them.
 */

import { platformAllowsSetting } from "./settingCapabilities";
import type { SessionPlatform } from "./platform";

/** The channel config fields that an import copies. */
export const IMPORT_FIELDS: readonly string[] = [
  // Voice
  "voiceId", "voiceStyle", "voiceLanguage", "voiceVolumes", "style", "pitch", "speed",
  "disabledSoundTags", "emoteMode",
  // Language
  "languageBoost",
  // Engine and behavior
  "engineEnabled", "speakEvents", "speakRedemptionEvents", "announceUnfulfilledRedemptions",
  "readCommandMessages", "readFullUrls", "maxMessageLength",
  "allowViewerPreferences", "botRespondsInChat", "mode", "ttsPermissionLevel",
  "spotlightCard", "spotlightGuidance",
  // Words
  "bannedWords", "pronunciationEnabled", "pronunciations", "profanityFilterEnabled",
];

/** What a first sign-in seeds. A field with this value counts as unchanged. */
const SEEDED: Record<string, unknown> = { botRespondsInChat: true, mode: "command" };

/** Values that exist on AltStream. A Twitch-only value is skipped, not copied. */
const ALLOWED_VALUES: Record<string, readonly string[]> = {
  mode: ["all", "spotlight", "command", "highlighted_only"],
  ttsPermissionLevel: ["everyone", "subs", "mods"],
};

const isPlainSet = (value: unknown): boolean => value !== undefined && value !== null;

/** A copy that shares no reference with the source document's data. */
const clone = <T>(value: T): T => (value !== null && typeof value === "object" ? JSON.parse(JSON.stringify(value)) as T : value);

/**
 * The fields to write, taken from the Twitch channel's config.
 * @param source - The Twitch channel's ttsChannelConfigs document data
 * @param platform - The platform that receives the copy
 * @return The update, and the names of the fields in it
 */
export function buildImportUpdate(
  source: Record<string, unknown>,
  platform: SessionPlatform = "altstream",
): { update: Record<string, unknown>; copied: string[] } {
  const update: Record<string, unknown> = {};
  for (const key of IMPORT_FIELDS) {
    const value = source[key];
    if (!isPlainSet(value)) continue;
    const allowedValues = ALLOWED_VALUES[key];
    if (allowedValues && !allowedValues.includes(value as string)) continue;
    if (!platformAllowsSetting(platform, key, value)) continue;
    update[key] = clone(value);
  }
  return { update, copied: Object.keys(update) };
}

/**
 * The importable fields that the target channel already holds with a value
 * other than the seeded one. An import would replace these.
 * @param target - The AltStream channel's ttsChannelConfigs document data
 * @return The names of the fields
 */
export function changedImportFields(target: Record<string, unknown>): string[] {
  return IMPORT_FIELDS.filter((key) => {
    const value = target[key];
    if (!isPlainSet(value)) return false;
    if (key in SEEDED && value === SEEDED[key]) return false;
    // An empty list or map is the same as nothing.
    if (Array.isArray(value) && value.length === 0) return false;
    if (typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length === 0) return false;
    return true;
  });
}
