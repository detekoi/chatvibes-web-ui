/**
 * Which channel settings need a platform capability.
 *
 * Some settings are about Twitch features (cheers, watch streaks, follows, the
 * YouTube satellite, VIP). A channel on a platform without the capability
 * cannot store them: the settings route refuses them, and the import from
 * Twitch does not copy them. One table serves both.
 */

import { platformCapabilities, type Capability, type SessionPlatform } from "./platform";

/**
 * The capability that a setting needs, when the setting is Twitch-only. A
 * channel on a platform without the capability cannot store the setting: the
 * route answers `platform_unsupported` rather than keep a value that the bot
 * would never act on. A value can be what needs the capability (the "vip"
 * permission level, the bits mode), so the value is passed too.
 */
export const SETTING_CAPABILITIES: Record<string, Capability> = {
    speakCheerEvents: "cheers",
    readCheerMessages: "cheers",
    bitsMinimumAmount: "cheers",
    speakWatchStreakEvents: "watchStreaks",
    anonymizeFollowers: "follows",
    youtubeEnabled: "youtubeSatellite",
    youtubeHandle: "youtubeSatellite",
};

export function capabilityForSetting(key: string, value: unknown): Capability | null {
    if (key === "mode" && value === "bits_points_only") return "cheers";
    if (key === "ttsPermissionLevel" && value === "vip") return "vip";
    return SETTING_CAPABILITIES[key] ?? null;
}

/**
 * Whether a platform can store a setting. Everything is allowed on Twitch.
 * @param platform - The session's platform
 * @param key - The setting key
 * @param value - The proposed value
 * @return True when the platform has the capability that the setting needs
 */
export function platformAllowsSetting(platform: SessionPlatform, key: string, value: unknown): boolean {
    const needed = capabilityForSetting(key, value);
    return needed === null || platformCapabilities(platform)[needed];
}
