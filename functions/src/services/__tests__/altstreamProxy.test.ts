/**
 * The AltStream proxy client: the request it sends, the skip when it is not
 * configured, and that the token and the secret are not in what it logs or throws.
 */

const mockRequest = jest.fn();
jest.mock("axios", () => ({ __esModule: true, default: { request: (...a: unknown[]) => mockRequest(...a) } }));

const mockConfig = { ALTSTREAM_PROXY_URL: "https://proxy.example/" };
const mockSecrets = { ALTSTREAM_PROXY_ADMIN_SECRET: "admin-secret-value" };
jest.mock("../../config", () => ({ config: mockConfig, secrets: mockSecrets }));

const mockWarn = jest.fn();
const mockError = jest.fn();
jest.mock("../../logger", () => ({
  logger: { child: () => ({ warn: (...a: unknown[]) => mockWarn(...a), error: (...a: unknown[]) => mockError(...a), info: jest.fn() }) },
}));

import { AltstreamProxyError, isProxyConfigured, registerSubscription, removeSubscription } from "../altstreamProxy";

const TOKEN = "as_bot_" + "f".repeat(48);

describe("altstreamProxy", () => {
  beforeEach(() => {
    mockConfig.ALTSTREAM_PROXY_URL = "https://proxy.example/";
    mockSecrets.ALTSTREAM_PROXY_ADMIN_SECRET = "admin-secret-value";
    mockRequest.mockResolvedValue({ status: 200 });
  });

  it("PUTs the token to /altstream/subscriptions/tts/{login} with the admin header", async () => {
    expect(await registerSubscription("foo", TOKEN)).toEqual({ skipped: false });
    expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: "PUT",
      url: "https://proxy.example/altstream/subscriptions/tts/foo",
      headers: { "X-Wildcat-Admin-Secret": "admin-secret-value" },
      data: { botToken: TOKEN },
      timeout: 10000,
    }));
  });

  it("DELETEs with no body, and treats 404 as done", async () => {
    mockRequest.mockResolvedValue({ status: 404 });
    expect(await removeSubscription("foo")).toEqual({ skipped: false });
    expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({ method: "DELETE", data: undefined }));
  });

  it("encodes the login", async () => {
    await removeSubscription("a/b");
    expect(mockRequest.mock.calls[0][0].url).toContain("/tts/a%2Fb");
  });

  it("skips with a warning when the URL or the secret is not set", async () => {
    mockConfig.ALTSTREAM_PROXY_URL = "";
    expect(isProxyConfigured()).toBe(false);
    expect(await registerSubscription("foo", TOKEN)).toEqual({ skipped: true });
    mockConfig.ALTSTREAM_PROXY_URL = "https://proxy.example";
    mockSecrets.ALTSTREAM_PROXY_ADMIN_SECRET = "";
    expect(await removeSubscription("foo")).toEqual({ skipped: true });
    expect(mockRequest).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalledTimes(2);
  });

  it("throws on a refusal, and a PUT 404 is a refusal", async () => {
    mockRequest.mockResolvedValue({ status: 500 });
    await expect(registerSubscription("foo", TOKEN)).rejects.toBeInstanceOf(AltstreamProxyError);
    mockRequest.mockResolvedValue({ status: 404 });
    await expect(registerSubscription("foo", TOKEN)).rejects.toMatchObject({ status: 404 });
  });

  it("keeps the token and the secret out of the error and the logs when the call throws", async () => {
    mockRequest.mockRejectedValue(Object.assign(new Error("socket hang up"), {
      config: { data: { botToken: TOKEN }, headers: { "X-Wildcat-Admin-Secret": "admin-secret-value" } },
    }));
    const error = await registerSubscription("foo", TOKEN).catch((e) => e);
    expect(error).toBeInstanceOf(AltstreamProxyError);
    const everything = JSON.stringify([error.message, error.stack, mockError.mock.calls, mockWarn.mock.calls]);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain("admin-secret-value");
  });
});
