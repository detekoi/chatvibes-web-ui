/**
 * Unit tests for the per-platform credential check.
 */

const mockGet = jest.fn();
const mockDoc = jest.fn();
const mockCollection = jest.fn();
const mockDb: Record<string, unknown> = {};
mockDb.collection = mockCollection;

jest.mock("../firestore", () => ({
  get db() {
    return mockDb;
  },
  COLLECTIONS: { MANAGED_CHANNELS: "managedChannels" },
}));

const mockGetValidTwitchTokenForUser = jest.fn();
jest.mock("../twitch", () => ({
  getValidTwitchTokenForUser: (...args: unknown[]) => mockGetValidTwitchTokenForUser(...args),
}));

const mockLookupBotToken = jest.fn();
jest.mock("../altstream", () => ({
  lookupBotToken: (...args: unknown[]) => mockLookupBotToken(...args),
}));

import {
  ALTSTREAM_CHECK_TTL_MS,
  checkChannelCredential,
  clearAltstreamCredentialCache,
  credentialProviderFor,
  getStoredAltstreamToken,
} from "../credentials";

const liveToken = { id: "cbt_1", channel: "foo", createdById: "usr_1", revokedAt: null };

const secrets = {} as never;

describe("credentials", () => {
  beforeEach(() => {
    clearAltstreamCredentialCache();
    // A chain that records its path: users/<id>/private/altstream.
    const path: string[] = [];
    mockCollection.mockImplementation((name: string) => {
      path.push(name);
      return { doc: mockDoc };
    });
    mockDoc.mockImplementation((id: string) => {
      path.push(id);
      return { collection: mockCollection, get: () => mockGet(path.join("/")) };
    });
  });

  it("selects a provider for each session platform", () => {
    expect(credentialProviderFor("twitch").platform).toBe("twitch");
    expect(credentialProviderFor("altstream").platform).toBe("altstream");
  });

  describe("twitch", () => {
    it("is ok when a valid token comes back", async () => {
      mockGetValidTwitchTokenForUser.mockResolvedValue("token");
      await expect(checkChannelCredential("twitch", "4242", secrets)).resolves.toEqual({ ok: true });
      expect(mockGetValidTwitchTokenForUser).toHaveBeenCalledWith("4242", secrets);
    });

    it("reports a failed refresh as needing re-authentication", async () => {
      mockGetValidTwitchTokenForUser.mockRejectedValue(new Error("User needs to re-authenticate with Twitch."));
      const result = await checkChannelCredential("twitch", "4242", secrets);
      expect(result).toMatchObject({ ok: false, reason: "needs_reauth" });
    });

    it("reports an unknown channel as not found", async () => {
      mockGetValidTwitchTokenForUser.mockRejectedValue(new Error("User not found in managed channels."));
      expect(await checkChannelCredential("twitch", "4242", secrets)).toMatchObject({ ok: false, reason: "not_found" });
    });
  });

  describe("altstream", () => {
    const stored = (botToken: unknown) => mockGet.mockResolvedValue({ exists: true, data: () => ({ botToken }) });

    it("is ok when the stored token is live and made by the owner", async () => {
      stored("as_bot_abc");
      mockLookupBotToken.mockResolvedValue(liveToken);
      await expect(checkChannelCredential("altstream", "as:usr_1", secrets)).resolves.toEqual({ ok: true });
      expect(mockGet).toHaveBeenCalledWith("users/as:usr_1/private/altstream");
      expect(mockLookupBotToken).toHaveBeenCalledWith("as_bot_abc");
      // AltStream never goes near Twitch.
      expect(mockGetValidTwitchTokenForUser).not.toHaveBeenCalled();
    });

    it("is missing when the document has no botToken, and does not call AltStream", async () => {
      stored(" ");
      expect(await checkChannelCredential("altstream", "as:usr_1", secrets)).toMatchObject({ ok: false, reason: "missing" });
      expect(mockLookupBotToken).not.toHaveBeenCalled();
    });

    it("is missing when there is no document", async () => {
      mockGet.mockResolvedValue({ exists: false, data: () => undefined });
      expect(await checkChannelCredential("altstream", "as:usr_1", secrets)).toMatchObject({ ok: false, reason: "missing" });
    });

    it("needs re-authentication when the token was revoked", async () => {
      stored("as_bot_abc");
      mockLookupBotToken.mockResolvedValue({ ...liveToken, revokedAt: "2026-01-01T00:00:00Z" });
      expect(await checkChannelCredential("altstream", "as:usr_1", secrets)).toMatchObject({ ok: false, reason: "needs_reauth" });
    });

    it("needs re-authentication when AltStream no longer knows the token", async () => {
      stored("as_bot_abc");
      mockLookupBotToken.mockResolvedValue(null);
      expect(await checkChannelCredential("altstream", "as:usr_1", secrets)).toMatchObject({ ok: false, reason: "needs_reauth" });
    });

    it("needs re-authentication when the token was made by another account", async () => {
      stored("as_bot_abc");
      mockLookupBotToken.mockResolvedValue({ ...liveToken, createdById: "usr_2" });
      expect(await checkChannelCredential("altstream", "as:usr_1", secrets)).toMatchObject({ ok: false, reason: "needs_reauth" });
    });

    it("reuses a check for 5 minutes, then asks again", async () => {
      stored("as_bot_abc");
      mockLookupBotToken.mockResolvedValue(liveToken);
      const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
      await checkChannelCredential("altstream", "as:usr_1", secrets);
      now.mockReturnValue(1_000_000 + ALTSTREAM_CHECK_TTL_MS - 1);
      await checkChannelCredential("altstream", "as:usr_1", secrets);
      expect(mockLookupBotToken).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_000_000 + ALTSTREAM_CHECK_TTL_MS);
      await checkChannelCredential("altstream", "as:usr_1", secrets);
      expect(mockLookupBotToken).toHaveBeenCalledTimes(2);
    });

    it("checks a new token at once, and a revoked one ends access after the cache expires", async () => {
      stored("as_bot_old");
      mockLookupBotToken.mockResolvedValue(liveToken);
      await checkChannelCredential("altstream", "as:usr_1", secrets);
      stored("as_bot_new");
      mockLookupBotToken.mockResolvedValue({ ...liveToken, revokedAt: "x" });
      expect(await checkChannelCredential("altstream", "as:usr_1", secrets)).toMatchObject({ ok: false });
    });

    it("lets the check pass, without caching it, when AltStream cannot answer", async () => {
      stored("as_bot_abc");
      mockLookupBotToken.mockRejectedValue(Object.assign(new Error("down"), { code: "unavailable" }));
      expect(await checkChannelCredential("altstream", "as:usr_1", secrets)).toEqual({ ok: true });
      mockLookupBotToken.mockResolvedValue({ ...liveToken, revokedAt: "x" });
      expect(await checkChannelCredential("altstream", "as:usr_1", secrets)).toMatchObject({ ok: false });
    });

    it("does not read a Twitch channel's credential document for the same login", async () => {
      mockGet.mockResolvedValue({ exists: false, data: () => undefined });
      await checkChannelCredential("altstream", "as:usr_1", secrets);
      expect(mockGet).not.toHaveBeenCalledWith("users/usr_1/private/altstream");
    });

    it("reads the stored token, trimmed, or null", async () => {
      stored("  as_bot_abc ");
      expect(await getStoredAltstreamToken("as:usr_1")).toBe("as_bot_abc");
      mockGet.mockResolvedValue({ exists: false, data: () => undefined });
      expect(await getStoredAltstreamToken("as:usr_1")).toBeNull();
    });
  });
});
