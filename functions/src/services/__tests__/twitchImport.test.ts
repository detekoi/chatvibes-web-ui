import { buildImportUpdate, changedImportFields, IMPORT_FIELDS } from "../twitchImport";
import { capabilityForSetting, platformAllowsSetting } from "../settingCapabilities";

describe("buildImportUpdate", () => {
  it("copies listed fields, deep, and nothing else", () => {
    const source = { voiceId: "puck", voiceVolumes: { puck: 1.5 }, bannedWords: ["a"], obsSocketToken: "t", ignoredUserIds: { x: 1 }, mutedRewardIds: { y: 1 }, channelPoints: { rewardId: "r" } };
    const { update, copied } = buildImportUpdate(source);
    expect(update).toEqual({ voiceId: "puck", voiceVolumes: { puck: 1.5 }, bannedWords: ["a"] });
    expect(copied.sort()).toEqual(["bannedWords", "voiceId", "voiceVolumes"]);
    (update.voiceVolumes as Record<string, number>).puck = 9;
    expect(source.voiceVolumes.puck).toBe(1.5);
  });

  it("drops a setting that needs a capability AltStream lacks, and Twitch-only values", () => {
    const { update } = buildImportUpdate({
      speakCheerEvents: true, youtubeEnabled: true, mode: "bits_points_only", ttsPermissionLevel: "vip", speed: 1.1,
    });
    expect(update).toEqual({ speed: 1.1 });
    expect(buildImportUpdate({ mode: "highlighted_only" }).update).toEqual({ mode: "highlighted_only" });
    expect(buildImportUpdate({ mode: "bits_points_only" }).update).toEqual({});
    expect(buildImportUpdate({ mode: "spotlight", ttsPermissionLevel: "mods" }).update).toEqual({ mode: "spotlight", ttsPermissionLevel: "mods" });
  });

  it("skips fields that are unset, and never lists a forbidden field", () => {
    expect(buildImportUpdate({ voiceId: null, speed: undefined }).update).toEqual({});
    for (const forbidden of ["obsSocketToken", "ignoredUserIds", "mutedRewardIds", "channelPoints", "youtubeEnabled", "youtubeHandle", "speakCheerEvents"]) {
      expect(IMPORT_FIELDS).not.toContain(forbidden);
    }
  });
});

describe("changedImportFields", () => {
  it("treats the seeded defaults and empty values as unchanged", () => {
    expect(changedImportFields({ botRespondsInChat: true, mode: "command", obsSocketToken: "x", bannedWords: [], pronunciations: {} })).toEqual([]);
    expect(changedImportFields({})).toEqual([]);
  });

  it("lists a field that differs from the seed", () => {
    expect(changedImportFields({ botRespondsInChat: false, mode: "all", voiceId: "kore", obsSocketToken: "x" }).sort())
      .toEqual(["botRespondsInChat", "mode", "voiceId"]);
  });
});

describe("settingCapabilities", () => {
  it("maps settings and values to capabilities", () => {
    expect(capabilityForSetting("speakCheerEvents", true)).toBe("cheers");
    expect(capabilityForSetting("mode", "bits_points_only")).toBe("cheers");
    expect(capabilityForSetting("mode", "all")).toBeNull();
    expect(capabilityForSetting("ttsPermissionLevel", "vip")).toBe("vip");
    expect(capabilityForSetting("ttsPermissionLevel", "subs")).toBeNull();
    expect(capabilityForSetting("speed", 1)).toBeNull();
  });

  it("allows everything on Twitch and only supported settings on AltStream", () => {
    expect(platformAllowsSetting("twitch", "speakCheerEvents", true)).toBe(true);
    expect(platformAllowsSetting("altstream", "speakCheerEvents", true)).toBe(false);
    expect(platformAllowsSetting("altstream", "readBotMessages", true)).toBe(true);
  });
});
