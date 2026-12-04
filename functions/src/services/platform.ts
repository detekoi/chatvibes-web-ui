/**
 * Platform identity: which streaming service an account, channel or viewer is on.
 *
 * Twitch values stay bare, exactly as they were before a second platform
 * existed, so no stored document moves. AltStream values carry the prefix
 * "as:" everywhere a key, a name or an id is stored or passed:
 *
 *                     Twitch            AltStream
 *   channel doc key   "141981764"       "as:usr_10492819"
 *   channel name      "somestreamer"    "as:somestreamer"   (also the ?channel= of the OBS URL)
 *   viewer id         "4242"            "as:usr_77"
 *   ignore-list key   "twitch:4242"     "altstream:usr_77"  (raw id after the colon)
 *
 * `youtube` is not a login platform. It is a satellite chat of a Twitch
 * channel, and it appears only as the platform of an ignore-list key or a
 * spotlight pick.
 *
 * The bot repo owns these rules (src/lib/platform.js and src/lib/ignoreList.js
 * in tts-twitch). The repos share no package, so this file is a hand mirror.
 * Change them together.
 */

export const PLATFORM_TWITCH = "twitch";
export const PLATFORM_YOUTUBE = "youtube";
export const PLATFORM_ALTSTREAM = "altstream";

export type Platform = typeof PLATFORM_TWITCH | typeof PLATFORM_YOUTUBE | typeof PLATFORM_ALTSTREAM;

/** A platform that a person can sign in to the dashboard with. */
export type SessionPlatform = typeof PLATFORM_TWITCH | typeof PLATFORM_ALTSTREAM;

export const PLATFORMS: readonly Platform[] = [PLATFORM_TWITCH, PLATFORM_YOUTUBE, PLATFORM_ALTSTREAM];
export const SESSION_PLATFORMS: readonly SessionPlatform[] = [PLATFORM_TWITCH, PLATFORM_ALTSTREAM];

/** The prefix that marks an AltStream key, name or id. It is case sensitive: callers lowercase names first. */
export const ALTSTREAM_PREFIX = "as:";

/** An AltStream account id: opaque, such as "usr_10492819". */
export const ALTSTREAM_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * An AltStream login. UNCONFIRMED: the real rule is not published. This is the
 * one place to change it once it is known.
 */
export const ALTSTREAM_LOGIN_PATTERN = /^[a-z0-9_]{1,40}$/;

/**
 * Whether a value is a known platform name.
 * @param value - The candidate
 * @return True for "twitch", "youtube" and "altstream"
 */
export function isPlatform(value: unknown): value is Platform {
  return typeof value === "string" && (PLATFORMS as readonly string[]).includes(value);
}

/**
 * Whether a value is a platform that can hold a dashboard session.
 * @param value - The candidate
 * @return True for "twitch" and "altstream"
 */
export function isSessionPlatform(value: unknown): value is SessionPlatform {
  return typeof value === "string" && (SESSION_PLATFORMS as readonly string[]).includes(value);
}

/**
 * The platform of a channel key, channel name or viewer id. Anything without
 * the AltStream prefix is Twitch, which is what keeps every existing value valid.
 * @param value - A key, name or id
 * @return "altstream" for an "as:" value, else "twitch"
 */
export function platformOf(value: string): SessionPlatform {
  return typeof value === "string" && value.startsWith(ALTSTREAM_PREFIX) ? PLATFORM_ALTSTREAM : PLATFORM_TWITCH;
}

/**
 * The value without its platform prefix: the raw account id or login.
 * @param value - A key, name or id
 * @return The raw value
 */
export function stripPlatform(value: string): string {
  return value.startsWith(ALTSTREAM_PREFIX) ? value.slice(ALTSTREAM_PREFIX.length) : value;
}

/**
 * The stored form of a raw id or login on a platform. It never doubles the
 * prefix, so it is safe to call on a value that already has one.
 * @param platform - The platform the value belongs to
 * @param raw - A raw id or login, or an already prefixed value
 * @return Bare for Twitch and YouTube, "as:<raw>" for AltStream
 */
export function withPlatform(platform: Platform, raw: string): string {
  const bare = stripPlatform(raw);
  return platform === PLATFORM_ALTSTREAM ? `${ALTSTREAM_PREFIX}${bare}` : bare;
}

/**
 * The name to show a person.
 * @param platform - A platform
 * @return "Twitch", "YouTube" or "AltStream"
 */
export function platformDisplayName(platform: Platform): string {
  switch (platform) {
  case PLATFORM_ALTSTREAM:
    return "AltStream";
  case PLATFORM_YOUTUBE:
    return "YouTube";
  default:
    return "Twitch";
  }
}

/**
 * Whether a string is a raw AltStream account id.
 * @param id - The candidate, without the prefix
 * @return True for a non-empty run of letters, digits, "_" and "-"
 */
export function isAltstreamId(id: unknown): id is string {
  return typeof id === "string" && ALTSTREAM_ID_PATTERN.test(id);
}

/**
 * Whether a string is a raw AltStream login.
 * @param login - The candidate, without the prefix
 * @return True when it fits ALTSTREAM_LOGIN_PATTERN
 */
export function isAltstreamLogin(login: unknown): login is string {
  return typeof login === "string" && ALTSTREAM_LOGIN_PATTERN.test(login);
}

/**
 * Whether a string can be a channel doc key or viewer id. AltStream needs the
 * prefix and a valid id after it. Twitch is bare, so it has no prefix and no
 * colon (which would also make it read as an ignore-list key).
 * @param key - The candidate
 * @return True when the key is well formed for its platform
 */
export function isValidPlatformKey(key: unknown): key is string {
  if (typeof key !== "string" || !key) return false;
  if (platformOf(key) === PLATFORM_ALTSTREAM) return isAltstreamId(stripPlatform(key));
  return !key.includes(":");
}

/**
 * Whether a string can be a channel name: a bare login (Twitch) or "as:<login>".
 * Twitch logins are not checked beyond the shape here, because the dashboard
 * has never validated them.
 * @param name - The candidate, lowercase
 * @return True when the name is well formed for its platform
 */
export function isValidChannelName(name: unknown): name is string {
  if (typeof name !== "string" || !name) return false;
  if (platformOf(name) === PLATFORM_ALTSTREAM) return isAltstreamLogin(stripPlatform(name));
  return !name.includes(":");
}

/**
 * The key of one account on an ignore list: "<platform>:<accountId>". The id
 * is the raw one, so an AltStream account is "altstream:usr_77" and never
 * "altstream:as:usr_77". Mirrors ignoreKey() in the bot's src/lib/ignoreList.js,
 * except that a missing id throws here instead of returning null: the callers
 * here hold an authenticated session, so a missing id is a bug to fail on.
 * @param platform - The account's platform
 * @param rawId - The account id, with or without the AltStream prefix
 * @return The map key
 */
export function ignoreKey(platform: Platform, rawId: string | number): string {
  if (!isPlatform(platform)) throw new TypeError(`Unknown platform: ${String(platform)}`);
  const id = stripPlatform(String(rawId).trim());
  if (!id) throw new TypeError("An ignore key needs an account id");
  return `${platform}:${id}`;
}

/**
 * Split an ignore-list key back into its parts. A key with no separator reads
 * as Twitch, as in the bot, so a hand-edited document degrades predictably.
 * @param key - A stored key
 * @return The platform name as stored, and the raw account id
 */
export function parseIgnoreKey(key: string): { platform: string; accountId: string } {
  const separator = key.indexOf(":");
  if (separator === -1) return { platform: PLATFORM_TWITCH, accountId: key };
  return { platform: key.slice(0, separator), accountId: key.slice(separator + 1) };
}

/**
 * A platform read from a session token's `platform` claim. An absent claim is
 * Twitch, so a token issued before the claim existed keeps working.
 * @param claim - The decoded claim
 * @return The platform, or null for a value that is not a session platform
 */
export function platformFromClaim(claim: unknown): SessionPlatform | null {
  if (claim === undefined || claim === null) return PLATFORM_TWITCH;
  return isSessionPlatform(claim) ? claim : null;
}

// ==========================================
// CAPABILITIES
// ==========================================

export type Capability =
  | "cheers"
  | "follows"
  | "vip"
  | "subscribers"
  | "rewardCreate"
  | "sharedChat"
  | "watchStreaks"
  | "giftSubs"
  | "youtubeSatellite";

export type CapabilityMap = Record<Capability, boolean>;

/**
 * What each platform offers. Features and dashboard cards read this instead of
 * testing for a platform by name. YouTube is a satellite of a Twitch channel
 * and offers none of these itself.
 */
export const PLATFORM_CAPABILITIES: Readonly<Record<Platform, Readonly<CapabilityMap>>> = Object.freeze({
  [PLATFORM_TWITCH]: Object.freeze({
    cheers: true,
    follows: true,
    vip: true,
    subscribers: true,
    rewardCreate: true,
    sharedChat: true,
    watchStreaks: true,
    giftSubs: true,
    youtubeSatellite: true,
  }),
  [PLATFORM_ALTSTREAM]: Object.freeze({
    cheers: false,
    follows: false,
    vip: false,
    subscribers: true,
    rewardCreate: false,
    sharedChat: false,
    watchStreaks: false,
    giftSubs: false,
    youtubeSatellite: false,
  }),
  [PLATFORM_YOUTUBE]: Object.freeze({
    cheers: false,
    follows: false,
    vip: false,
    subscribers: false,
    rewardCreate: false,
    sharedChat: false,
    watchStreaks: false,
    giftSubs: false,
    youtubeSatellite: false,
  }),
});

/**
 * The capability map of a platform, as a copy that a caller may serialize or edit.
 * @param platform - A platform
 * @return Every capability and whether the platform has it
 */
export function platformCapabilities(platform: Platform): CapabilityMap {
  return { ...PLATFORM_CAPABILITIES[platform] };
}

/**
 * Whether a platform has one capability.
 * @param platform - A platform
 * @param capability - The capability to test
 * @return True when it has it
 */
export function hasCapability(platform: Platform, capability: Capability): boolean {
  return PLATFORM_CAPABILITIES[platform][capability] === true;
}
