/**
 * The limits on POST /auth/altstream/token: 5 a minute for each address, and a
 * cap across all addresses. The real limiters and the real router are used.
 */

import express from "express";
import request from "supertest";

jest.mock("../../config", () => ({ secrets: { JWT_SECRET: "s", TWITCH_CLIENT_ID: "x" }, config: {}, isEmulator: true }));
jest.mock("../../services/firestore", () => ({ db: {}, COLLECTIONS: {}, FieldValue: {} }));
jest.mock("../../services/twitch", () => ({ validateTwitchToken: jest.fn() }));
jest.mock("../../services/altstream", () => ({
  AltstreamError: class extends Error {},
  isBotTokenShape: () => false, // every request fails fast as an invalid token, with no network
  lookupBotToken: jest.fn(),
  getUser: jest.fn(),
}));

import authRoutes from "../../auth/routes";
import { ALTSTREAM_LOGIN_GLOBAL, ALTSTREAM_LOGIN_PER_IP } from "../../middleware/rateLimit";

const app = express();
app.set("trust proxy", true);
app.use(express.json());
app.use("/auth", authRoutes);

const login = (ip: string) => request(app).post("/auth/altstream/token").set("X-Forwarded-For", ip).send({ token: "x" });

describe("AltStream login rate limits", () => {
  it("allows 5 attempts a minute from one address, then answers 429 with a code", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < ALTSTREAM_LOGIN_PER_IP + 1; i++) statuses.push((await login("203.0.113.1")).status);
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
    const blocked = await login("203.0.113.1");
    expect(blocked.body).toMatchObject({ success: false, code: "rate_limited" });
    // Another address is not affected.
    expect((await login("203.0.113.2")).status).toBe(400);
  });

  it("caps the whole service, whatever the addresses", async () => {
    // 6 attempts counted so far (the limited ones do not reach the global cap, so 5 + 1).
    for (let i = 0; i < ALTSTREAM_LOGIN_GLOBAL; i++) await login(`198.51.100.${i + 1}`);
    const res = await login("192.0.2.200");
    expect(res.status).toBe(429);
    expect(res.body.code).toBe("rate_limited");
  });
});
