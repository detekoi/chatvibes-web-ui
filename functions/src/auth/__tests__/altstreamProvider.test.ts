/**
 * The AltStream auth provider: what makes a pasted bot token an identity.
 */

const mockLookupBotToken = jest.fn();
const mockGetUser = jest.fn();
jest.mock("../../services/altstream", () => {
  class AltstreamError extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  }
  return {
    AltstreamError,
    isBotTokenShape: (v: unknown) => typeof v === "string" && /^as_bot_[A-Za-z0-9]{16,128}$/.test(v),
    lookupBotToken: (...a: unknown[]) => mockLookupBotToken(...a),
    getUser: (...a: unknown[]) => mockGetUser(...a),
  };
});
jest.mock("../../config", () => ({ secrets: { TWITCH_CLIENT_ID: "x", JWT_SECRET: "s" } }));

import { altstreamAuthProvider, AuthProviderError, getAuthProvider } from "../providers";

const TOKEN = "as_bot_" + "ab12".repeat(12);
const info = { id: "cbt_1", channel: "parfaitfair", botName: "WildcatBot", tokenPrefix: "as_bot_ab12ab", createdById: "uuid-1", revokedAt: null };
const owner = { id: "uuid-1", displayName: "ParfaitFair", channelName: "parfaitfair", roles: { broadcaster: true, moderator: false, isBot: false } };

const failure = async (token: string): Promise<string> => {
  const error = await altstreamAuthProvider.authenticate({ token }).catch((e) => e);
  expect(error).toBeInstanceOf(AuthProviderError);
  return error.code;
};

describe("altstreamAuthProvider", () => {
  beforeEach(() => {
    mockLookupBotToken.mockResolvedValue(info);
    mockGetUser.mockResolvedValue(owner);
  });

  it("is registered for the altstream platform", () => {
    expect(getAuthProvider("altstream")).toBe(altstreamAuthProvider);
  });

  it("gives the as:<uuid> identity with the bare lowercase login", async () => {
    const result = await altstreamAuthProvider.authenticate({ token: TOKEN });
    expect(result.platform).toBe("altstream");
    expect(result.identity).toEqual({ userId: "as:uuid-1", userLogin: "parfaitfair", displayName: "ParfaitFair" });
    expect(result.details).toMatchObject({ botToken: TOKEN, botName: "WildcatBot", tokenId: "cbt_1", platformUserId: "uuid-1" });
    expect(mockGetUser).toHaveBeenCalledWith("parfaitfair", TOKEN);
  });

  it("refuses a token of the wrong shape before any call", async () => {
    expect(await failure("nope")).toBe("invalid_token");
    expect(mockLookupBotToken).not.toHaveBeenCalled();
  });

  it("refuses an unknown token and a revoked one", async () => {
    mockLookupBotToken.mockResolvedValue(null);
    expect(await failure(TOKEN)).toBe("invalid_token");
    mockLookupBotToken.mockResolvedValue({ ...info, revokedAt: "2026-01-01" });
    expect(await failure(TOKEN)).toBe("token_revoked");
    expect(mockGetUser).not.toHaveBeenCalled();
  });

  it("requires the channel user to be a broadcaster", async () => {
    mockGetUser.mockResolvedValue({ ...owner, roles: { broadcaster: false, moderator: true, isBot: false } });
    expect(await failure(TOKEN)).toBe("not_channel_owner");
    mockGetUser.mockResolvedValue(null);
    expect(await failure(TOKEN)).toBe("not_channel_owner");
  });

  it("requires createdById, when present, to be the owner", async () => {
    mockLookupBotToken.mockResolvedValue({ ...info, createdById: "someone-else" });
    expect(await failure(TOKEN)).toBe("not_channel_owner");
    mockLookupBotToken.mockResolvedValue({ ...info, createdById: null });
    await expect(altstreamAuthProvider.authenticate({ token: TOKEN })).resolves.toBeDefined();
  });

  it("refuses a channel or an id that cannot be a key", async () => {
    mockLookupBotToken.mockResolvedValue({ ...info, channel: "Bad Name!" });
    expect(await failure(TOKEN)).toBe("invalid_channel");
    mockLookupBotToken.mockResolvedValue({ ...info, createdById: null });
    mockGetUser.mockResolvedValue({ ...owner, id: "has/slash" });
    expect(await failure(TOKEN)).toBe("invalid_channel");
  });

  it("maps AltStream being down to unavailable, and a 401 to an invalid token", async () => {
    const { AltstreamError } = require("../../services/altstream");
    mockLookupBotToken.mockRejectedValue(new AltstreamError("unavailable"));
    expect(await failure(TOKEN)).toBe("unavailable");
    mockLookupBotToken.mockResolvedValue(info);
    mockGetUser.mockRejectedValue(new AltstreamError("unauthorized"));
    expect(await failure(TOKEN)).toBe("invalid_token");
  });
});
