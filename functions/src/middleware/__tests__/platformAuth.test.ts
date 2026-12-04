/**
 * The platform claim of the session token, and the channel access check that
 * compares platform and login together.
 */

import jwt from "jsonwebtoken";
import type { Request, Response } from "express";

const SECRET = "platform-auth-test-secret";
jest.mock("../../config", () => ({ secrets: { JWT_SECRET: "platform-auth-test-secret" } }));

import { authorizeChannelAccess, ownsChannelName, userChannelName, userPlatform, verifySessionToken } from "../auth";
import { signSessionToken, SESSION_AUDIENCE, SESSION_ISSUER } from "../../auth/session";

/** A token as the sign-in code before the platform claim signed it. */
const legacyToken = (payload: Record<string, unknown>): string =>
  jwt.sign(payload, SECRET, { issuer: "chatvibes-auth", audience: "chatvibes-api", expiresIn: "1h" });

describe("session token platform claim", () => {
  it("reads a token with no platform claim as Twitch, so existing tokens keep working", () => {
    const user = verifySessionToken(legacyToken({ userId: "4242", userLogin: "foo", displayName: "Foo" }));
    expect(user.platform).toBe("twitch");
    expect(user.userId).toBe("4242");
  });

  it("signs a Twitch session without the claim, as before", () => {
    const token = signSessionToken({ userId: "4242", userLogin: "foo", displayName: "Foo", platform: "twitch" });
    const payload = jwt.decode(token) as Record<string, unknown>;
    expect(payload).not.toHaveProperty("platform");
    expect(payload.iss).toBe(SESSION_ISSUER);
    expect(payload.aud).toBe(SESSION_AUDIENCE);
    expect(verifySessionToken(token).platform).toBe("twitch");
  });

  it("keeps the viewer scope on a Twitch viewer session", () => {
    const token = signSessionToken({ userId: "4242", userLogin: "foo", displayName: "Foo", platform: "twitch", scope: "viewer" });
    expect(verifySessionToken(token)).toMatchObject({ scope: "viewer", platform: "twitch" });
  });

  it("round-trips an AltStream session: as:<id> user id, bare login, claim named platform", () => {
    const token = signSessionToken({ userId: "as:usr_1", userLogin: "foo", displayName: "Foo", platform: "altstream" });
    expect((jwt.decode(token) as Record<string, unknown>).platform).toBe("altstream");
    expect(verifySessionToken(token)).toMatchObject({ userId: "as:usr_1", userLogin: "foo", platform: "altstream" });
  });

  it("refuses a platform claim that is not a session platform", () => {
    for (const platform of ["youtube", "kick", 7]) {
      const token = legacyToken({ userId: "1", userLogin: "foo", displayName: "Foo", platform });
      expect(() => verifySessionToken(token)).toThrow();
    }
  });

  it("defaults a hand-built user to Twitch", () => {
    expect(userPlatform({})).toBe("twitch");
    expect(userPlatform({ platform: "altstream" })).toBe("altstream");
  });

  it("names the channel a user owns as the bare login on Twitch and as:<login> on AltStream", () => {
    expect(userChannelName({ userLogin: "foo" })).toBe("foo");
    expect(userChannelName({ userLogin: "foo", platform: "twitch" })).toBe("foo");
    expect(userChannelName({ userLogin: "foo", platform: "altstream" })).toBe("as:foo");
  });
});

describe("channel access compares platform and login", () => {
  const twitchFoo = { userId: "4242", userLogin: "foo", displayName: "Foo", platform: "twitch" as const };
  const altstreamFoo = { userId: "as:usr_1", userLogin: "foo", displayName: "Foo", platform: "altstream" as const };

  it("lets a Twitch session reach its bare login, in any case", () => {
    expect(ownsChannelName(twitchFoo, "foo")).toBe(true);
    expect(ownsChannelName(twitchFoo, "FOO")).toBe(true);
  });

  it("denies a Twitch session the AltStream channel with the same login", () => {
    expect(ownsChannelName(twitchFoo, "as:foo")).toBe(false);
    expect(ownsChannelName(twitchFoo, "AS:foo")).toBe(false);
  });

  it("lets an AltStream session reach as:<login>", () => {
    expect(ownsChannelName(altstreamFoo, "as:foo")).toBe(true);
    expect(ownsChannelName(altstreamFoo, "AS:Foo")).toBe(true);
  });

  it("denies an AltStream session the Twitch channel with the same login", () => {
    expect(ownsChannelName(altstreamFoo, "foo")).toBe(false);
  });

  it("denies another login on either platform", () => {
    expect(ownsChannelName(twitchFoo, "bar")).toBe(false);
    expect(ownsChannelName(altstreamFoo, "as:bar")).toBe(false);
    expect(ownsChannelName(altstreamFoo, "as:")).toBe(false);
  });

  it("treats a user with no platform as Twitch", () => {
    expect(ownsChannelName({ userLogin: "foo" }, "foo")).toBe(true);
    expect(ownsChannelName({ userLogin: "foo" }, "as:foo")).toBe(false);
  });

  describe("authorizeChannelAccess", () => {
    const run = (user: Request["user"], channelName: string) => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
      const next = jest.fn();
      authorizeChannelAccess({ user, params: { channelName } } as unknown as Request, res as unknown as Response, next);
      return { res, next };
    };

    it("answers 403 when a Twitch session asks for as:<same login>", () => {
      const { res, next } = run(twitchFoo, "as:foo");
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });

    it("answers 403 when an AltStream session asks for the bare login", () => {
      const { res, next } = run(altstreamFoo, "foo");
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });

    it("lets each session through to its own channel", () => {
      expect(run(twitchFoo, "foo").next).toHaveBeenCalled();
      expect(run(altstreamFoo, "as:foo").next).toHaveBeenCalled();
    });
  });
});
