/**
 * The AltStream API client: defensive parsing, status handling, and that a bot
 * token never leaves in an error.
 */

const mockGet = jest.fn();
jest.mock("axios", () => ({ __esModule: true, default: { get: (...a: unknown[]) => mockGet(...a) } }));
jest.mock("../../config", () => ({ config: { ALTSTREAM_API_BASE: "https://alt.example" } }));

import { AltstreamError, getUser, isBotTokenShape, listChannelRewards, lookupBotToken } from "../altstream";

const TOKEN = "as_bot_" + "0123456789abcdef".repeat(3);
const reply = (status: number, data?: unknown) => mockGet.mockResolvedValue({ status, data });

describe("isBotTokenShape", () => {
  it("accepts as_bot_ plus 16 to 128 letters or digits", () => {
    expect(isBotTokenShape(TOKEN)).toBe(true);
    expect(isBotTokenShape("as_bot_" + "a".repeat(16))).toBe(true);
    expect(isBotTokenShape("as_bot_" + "a".repeat(15))).toBe(false);
    expect(isBotTokenShape("as_bot_" + "a".repeat(129))).toBe(false);
    expect(isBotTokenShape("bot_" + "a".repeat(20))).toBe(false);
    expect(isBotTokenShape(`${TOKEN} `)).toBe(false);
    expect(isBotTokenShape(5)).toBe(false);
  });
});

describe("lookupBotToken", () => {
  it("sends the token as a query parameter, with a 10 second timeout and no auth header", async () => {
    reply(200, { tokens: [] });
    await lookupBotToken(TOKEN);
    expect(mockGet).toHaveBeenCalledWith("https://alt.example/api/v2/auth/bot-token", expect.objectContaining({
      params: { token: TOKEN }, timeout: 10000, headers: undefined,
    }));
  });

  it("reads the record", async () => {
    reply(200, { tokens: [{
      id: "cbt_1", channel: "ParfaitFair", botName: "wildcatBot", tokenPrefix: "as_bot_33de6f...",
      createdById: "uuid-1", createdAt: "2026-01-01", revokedAt: null,
    }] });
    expect(await lookupBotToken(TOKEN)).toEqual({
      id: "cbt_1", channel: "parfaitfair", botName: "wildcatBot", tokenPrefix: "as_bot_33de6f...",
      createdById: "uuid-1", createdAt: "2026-01-01", revokedAt: null,
    });
  });

  it("reads a revoked token as revoked", async () => {
    reply(200, { tokens: [{ id: "x", channel: "foo", revokedAt: "2026-02-02T00:00:00Z" }] });
    expect((await lookupBotToken(TOKEN))?.revokedAt).toBe("2026-02-02T00:00:00Z");
  });

  it("returns null for an empty list, a 404 and a 400", async () => {
    reply(200, { tokens: [] });
    expect(await lookupBotToken(TOKEN)).toBeNull();
    reply(404);
    expect(await lookupBotToken(TOKEN)).toBeNull();
    reply(400);
    expect(await lookupBotToken(TOKEN)).toBeNull();
  });

  it("throws bad_response for a shape it does not know", async () => {
    for (const body of [null, "text", { tokens: "no" }, { tokens: ["x"] }, { tokens: [{ id: "a" }] }]) {
      reply(200, body);
      await expect(lookupBotToken(TOKEN)).rejects.toMatchObject({ code: "bad_response" });
    }
  });

  it("maps 429 and 5xx to rate_limited and unavailable", async () => {
    reply(429);
    await expect(lookupBotToken(TOKEN)).rejects.toMatchObject({ code: "rate_limited" });
    reply(503);
    await expect(lookupBotToken(TOKEN)).rejects.toMatchObject({ code: "unavailable" });
  });

  it("never puts the token in the error, even when the network call throws with it", async () => {
    mockGet.mockRejectedValue(Object.assign(new Error(`connect failed for ?token=${TOKEN}`), { config: { params: { token: TOKEN } } }));
    const error = await lookupBotToken(TOKEN).catch((e) => e);
    expect(error).toBeInstanceOf(AltstreamError);
    expect(error.code).toBe("unavailable");
    expect(JSON.stringify(error)).not.toContain(TOKEN);
    expect(error.message).not.toContain(TOKEN);
    expect(error.stack).not.toContain(TOKEN);
  });
});

describe("getUser", () => {
  it("sends the bot token as a bearer token and encodes the name", async () => {
    reply(200, { id: "u1", displayName: "Foo", channelName: "foo", roles: { broadcaster: true } });
    await getUser("a/b", TOKEN);
    expect(mockGet).toHaveBeenCalledWith("https://alt.example/api/v2/users/a%2Fb", expect.objectContaining({
      headers: { Authorization: `Bearer ${TOKEN}` }, timeout: 10000,
    }));
  });

  it("reads the user and the roles it needs, with missing roles false", async () => {
    reply(200, { id: "u1", displayName: "Foo", channelName: "foo", roles: { broadcaster: true, isBot: false }, badges: [] });
    expect(await getUser("foo", TOKEN)).toEqual({
      id: "u1", displayName: "Foo", channelName: "foo", roles: { broadcaster: true, moderator: false, isBot: false },
    });
    reply(200, { id: "u2" });
    expect((await getUser("x", TOKEN))?.roles).toEqual({ broadcaster: false, moderator: false, isBot: false });
  });

  it("returns null for 404, and throws unauthorized for 401 and bad_response for a missing id", async () => {
    reply(404);
    expect(await getUser("x", TOKEN)).toBeNull();
    reply(401);
    await expect(getUser("x", TOKEN)).rejects.toMatchObject({ code: "unauthorized" });
    reply(200, { displayName: "no id" });
    await expect(getUser("x", TOKEN)).rejects.toMatchObject({ code: "bad_response" });
  });
});

describe("listChannelRewards", () => {
  it("tolerates id, name or title, and a numeric id", async () => {
    reply(200, { data: { channel: "foo", rewards: [
      { id: "a", title: "Title", cost: 10 },
      { id: 7, name: "Named", cost: "free" },
      { id: "c" },
      { name: "no id" },
      "junk",
    ] } });
    expect(await listChannelRewards("foo")).toEqual([
      { id: "a", title: "Title", cost: 10 },
      { id: "7", title: "Named", cost: null },
      { id: "c", title: "c", cost: null },
    ]);
  });

  it("gives an empty list for an unknown channel or an unexpected shape", async () => {
    reply(404);
    expect(await listChannelRewards("nobody")).toEqual([]);
    reply(200, { data: "weird" });
    expect(await listChannelRewards("foo")).toEqual([]);
  });

  it("needs no credential", async () => {
    reply(200, { data: { rewards: [] } });
    await listChannelRewards("foo");
    expect(mockGet.mock.calls[0][1].headers).toBeUndefined();
  });
});
