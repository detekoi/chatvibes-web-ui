/**
 * Unit tests for the platform identity helpers.
 *
 * These pin the scheme that the bots and the other dashboard also implement:
 * Twitch values bare, AltStream values prefixed with "as:", ignore keys as
 * "<platform>:<rawId>".
 */

import {
  ALTSTREAM_PREFIX,
  PLATFORMS,
  PLATFORM_CAPABILITIES,
  hasCapability,
  ignoreKey,
  isAltstreamId,
  isAltstreamLogin,
  isPlatform,
  isSessionPlatform,
  isValidChannelName,
  isValidPlatformKey,
  parseIgnoreKey,
  platformCapabilities,
  platformDisplayName,
  platformFromClaim,
  platformOf,
  stripPlatform,
  withPlatform,
} from "../platform";

describe("platformOf / stripPlatform / withPlatform", () => {
  it("reads a bare value as Twitch, so every stored value stays valid", () => {
    expect(platformOf("141981764")).toBe("twitch");
    expect(platformOf("somestreamer")).toBe("twitch");
    expect(stripPlatform("141981764")).toBe("141981764");
  });

  it("reads an as: value as AltStream and strips one prefix", () => {
    expect(platformOf("as:usr_10492819")).toBe("altstream");
    expect(platformOf("as:somestreamer")).toBe("altstream");
    expect(stripPlatform("as:usr_10492819")).toBe("usr_10492819");
  });

  it("is case sensitive about the prefix: callers lowercase names first", () => {
    expect(platformOf("AS:foo")).toBe("twitch");
  });

  it("adds the prefix for AltStream only, and never doubles it", () => {
    expect(withPlatform("twitch", "foo")).toBe("foo");
    expect(withPlatform("altstream", "foo")).toBe("as:foo");
    expect(withPlatform("altstream", "as:foo")).toBe("as:foo");
    expect(withPlatform("youtube", "UCabc")).toBe("UCabc");
  });

  it("round-trips", () => {
    for (const raw of ["usr_1", "somestreamer", "4242"]) {
      expect(stripPlatform(withPlatform("altstream", raw))).toBe(raw);
      expect(stripPlatform(withPlatform("twitch", raw))).toBe(raw);
    }
  });

  it("keeps the same login on two platforms apart", () => {
    expect(withPlatform("twitch", "foo")).not.toBe(withPlatform("altstream", "foo"));
    expect(ALTSTREAM_PREFIX).toBe("as:");
  });
});

describe("platform names", () => {
  it("knows the three platforms and which can hold a session", () => {
    expect([...PLATFORMS].sort()).toEqual(["altstream", "twitch", "youtube"]);
    expect(isPlatform("altstream")).toBe(true);
    expect(isPlatform("kick")).toBe(false);
    expect(isSessionPlatform("twitch")).toBe(true);
    expect(isSessionPlatform("altstream")).toBe(true);
    expect(isSessionPlatform("youtube")).toBe(false);
  });

  it("gives display names", () => {
    expect(platformDisplayName("twitch")).toBe("Twitch");
    expect(platformDisplayName("youtube")).toBe("YouTube");
    expect(platformDisplayName("altstream")).toBe("AltStream");
  });
});

describe("validators", () => {
  it("accepts an opaque AltStream id and rejects anything else", () => {
    expect(isAltstreamId("usr_10492819")).toBe(true);
    expect(isAltstreamId("a-b_C9")).toBe(true);
    expect(isAltstreamId("")).toBe(false);
    expect(isAltstreamId("as:usr_1")).toBe(false);
    expect(isAltstreamId("usr 1")).toBe(false);
    expect(isAltstreamId(12)).toBe(false);
  });

  it("checks the (unconfirmed) AltStream login pattern in one place", () => {
    expect(isAltstreamLogin("some_streamer1")).toBe(true);
    expect(isAltstreamLogin("Some")).toBe(false);
    expect(isAltstreamLogin("")).toBe(false);
    expect(isAltstreamLogin("a".repeat(41))).toBe(false);
  });

  it("validates platform keys", () => {
    expect(isValidPlatformKey("141981764")).toBe(true);
    expect(isValidPlatformKey("as:usr_1")).toBe(true);
    expect(isValidPlatformKey("as:")).toBe(false);
    expect(isValidPlatformKey("as:a:b")).toBe(false);
    // A colon would make a bare key read as an ignore-list key.
    expect(isValidPlatformKey("twitch:1")).toBe(false);
    expect(isValidPlatformKey("")).toBe(false);
  });

  it("validates channel names", () => {
    expect(isValidChannelName("somestreamer")).toBe(true);
    expect(isValidChannelName("as:somestreamer")).toBe(true);
    expect(isValidChannelName("as:Some")).toBe(false);
    expect(isValidChannelName("twitch:foo")).toBe(false);
  });
});

describe("ignoreKey / parseIgnoreKey", () => {
  it("builds <platform>:<rawId> for every platform", () => {
    expect(ignoreKey("twitch", "4242")).toBe("twitch:4242");
    expect(ignoreKey("youtube", "UCabc")).toBe("youtube:UCabc");
    expect(ignoreKey("altstream", "usr_77")).toBe("altstream:usr_77");
  });

  it("never double-prefixes an AltStream id", () => {
    expect(ignoreKey("altstream", "as:usr_77")).toBe("altstream:usr_77");
  });

  it("accepts a number and trims", () => {
    expect(ignoreKey("twitch", 4242)).toBe("twitch:4242");
    expect(ignoreKey("twitch", " 4242 ")).toBe("twitch:4242");
  });

  it("gives a Twitch viewer and an AltStream viewer with the same raw id different keys", () => {
    expect(ignoreKey("twitch", "77")).not.toBe(ignoreKey("altstream", "as:77"));
  });

  it("refuses a missing id or an unknown platform", () => {
    expect(() => ignoreKey("twitch", "")).toThrow(TypeError);
    expect(() => ignoreKey("altstream", "as:")).toThrow(TypeError);
    expect(() => ignoreKey("kick" as never, "1")).toThrow(TypeError);
  });

  it("parses a key back, reading a key with no separator as Twitch", () => {
    expect(parseIgnoreKey("altstream:usr_77")).toEqual({ platform: "altstream", accountId: "usr_77" });
    expect(parseIgnoreKey("twitch:4242")).toEqual({ platform: "twitch", accountId: "4242" });
    expect(parseIgnoreKey("4242")).toEqual({ platform: "twitch", accountId: "4242" });
  });
});

describe("platformFromClaim", () => {
  it("reads an absent claim as Twitch, so tokens issued before the claim keep working", () => {
    expect(platformFromClaim(undefined)).toBe("twitch");
    expect(platformFromClaim(null)).toBe("twitch");
  });

  it("accepts a session platform and refuses anything else", () => {
    expect(platformFromClaim("twitch")).toBe("twitch");
    expect(platformFromClaim("altstream")).toBe("altstream");
    expect(platformFromClaim("youtube")).toBeNull();
    expect(platformFromClaim("kick")).toBeNull();
    expect(platformFromClaim(1)).toBeNull();
  });
});

describe("capabilities", () => {
  const KEYS = ["cheers", "follows", "vip", "subscribers", "rewardCreate", "sharedChat", "watchStreaks", "giftSubs", "youtubeSatellite"];

  it("lists the same keys for every platform", () => {
    for (const platform of PLATFORMS) {
      expect(Object.keys(PLATFORM_CAPABILITIES[platform]).sort()).toEqual([...KEYS].sort());
    }
  });

  it("gives Twitch every capability", () => {
    expect(Object.values(platformCapabilities("twitch")).every(Boolean)).toBe(true);
  });

  it("gives AltStream subscribers and nothing else", () => {
    const caps = platformCapabilities("altstream");
    expect(caps.subscribers).toBe(true);
    for (const key of KEYS.filter(k => k !== "subscribers")) {
      expect(caps[key as keyof typeof caps]).toBe(false);
    }
  });

  it("returns a copy that a caller cannot use to change the table", () => {
    const caps = platformCapabilities("altstream");
    caps.cheers = true;
    expect(platformCapabilities("altstream").cheers).toBe(false);
    expect(hasCapability("altstream", "cheers")).toBe(false);
    expect(hasCapability("twitch", "cheers")).toBe(true);
  });
});
