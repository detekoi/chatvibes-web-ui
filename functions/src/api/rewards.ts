/**
 * Channel Points Rewards API routes
 */

import express, { Request, Response, Router } from "express";
import axios, { AxiosInstance } from "axios";
import { db, COLLECTIONS } from "../services/firestore";
import { getValidTwitchTokenForUser } from "../services/twitch";
import { authenticateApiRequest, assertAuthenticated, userPlatform, requireBroadcasterSession } from "../middleware/auth";
import { PLATFORM_TWITCH } from "../services/platform";
import { AltstreamError, listChannelRewards, type AltstreamReward } from "../services/altstream";
import { isValidRewardId } from "../services/mutedRewards";
import { secrets } from "../config";
import { logger, redactSensitive } from "../logger";
import { apiError } from "./utils";
import { isValidMessageLimit } from "../services/messageLength";

const router: Router = express.Router();

/**
 * Whether the session is an AltStream one. The Twitch routes below create,
 * change, list and delete Twitch custom rewards through Helix. An AltStream
 * session never reaches them: it is handed to the AltStream handler beside
 * each, which only reads the channel's rewards and records which one is used.
 * Nothing is created on AltStream, because its API cannot.
 * @param req - The authenticated request
 * @return True for an AltStream session
 */
function isAltstreamSession(req: Request): boolean {
  assertAuthenticated(req);
  return userPlatform(req.user) !== PLATFORM_TWITCH;
}

/** The rewards of the session's AltStream channel, as the dashboard lists them. */
async function listAltstreamRewards(req: Request, res: Response): Promise<AltstreamReward[] | null> {
  assertAuthenticated(req);
  try {
    return await listChannelRewards(req.user.userLogin);
  } catch (error) {
    logger.warn({ code: (error as AltstreamError).code }, "Listing AltStream rewards failed");
    apiError(res, 502, "altstream_unavailable", "AltStream did not answer. Please try again in a moment.");
    return null;
  }
}

/** The shape of GET /api/rewards/all, which the Twitch route also sends. */
function dashboardReward(reward: AltstreamReward) {
  return {
    id: reward.id,
    title: reward.title,
    prompt: "",
    cost: reward.cost,
    isEnabled: true,
    isPaused: false,
    imageUrl: null,
  };
}

/**
 * Save which AltStream reward is the TTS reward. Nothing is created on
 * AltStream: the streamer made the reward there, and this records the choice
 * and the enable flags for the bot. The bot reads `altstreamTtsRewardId` and
 * `channelPoints.enabled`. The Twitch fields (`rewardId`, `channelPointRewardId`)
 * are not written.
 */
async function saveAltstreamTtsReward(req: Request, res: Response): Promise<void> {
  assertAuthenticated(req);
  const log = logger.child({ endpoint: `${req.method} /api/rewards/tts`, channelLogin: req.user.userLogin, platform: "altstream" });
  const body = req.body || {};
  const enabled = body.enabled === true;
  const rawId = body.altstreamRewardId;
  const rewardId = typeof rawId === "number" ? String(rawId) : rawId;

  if (rewardId !== undefined && rewardId !== null && rewardId !== "" && !isValidRewardId(rewardId)) {
    apiError(res, 400, "reward_id_invalid", "A reward ID is required");
    return;
  }
  const hasReward = typeof rewardId === "string" && rewardId !== "";
  if (enabled && !hasReward) {
    apiError(res, 400, "reward_id_invalid", "A reward ID is required");
    return;
  }

  try {
    const existing = await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(req.user.userId).get();
    const existingPoints = ((existing.exists ? existing.data()?.channelPoints : null) || {}) as ChannelPointsConfig & { altstreamTtsRewardId?: string | null };

    // The reward must be one of the channel's own, so the bot is never pointed
    // at an id that someone typed.
    let title = existingPoints.title;
    let cost = existingPoints.cost;
    // Switching the reward off with the stored reward unchanged needs no
    // answer from AltStream. Without this, a streamer cannot switch it off
    // when the reward was deleted there or AltStream is down.
    const keepsStoredReward = !enabled && hasReward && rewardId === (existingPoints.altstreamTtsRewardId ?? existing.data()?.altstreamTtsRewardId);
    if (hasReward && !keepsStoredReward) {
      const rewards = await listAltstreamRewards(req, res);
      if (!rewards) return;
      const chosen = rewards.find((r) => r.id === rewardId);
      if (!chosen) {
        apiError(res, 404, "reward_not_found", "That reward does not exist on your channel.");
        return;
      }
      title = chosen.title;
      cost = chosen.cost ?? undefined;
    }

    const contentPolicy: ContentPolicy = {
      blockLinks: body.contentPolicy?.blockLinks !== false,
      bannedWords: Array.isArray(body.contentPolicy?.bannedWords) ? body.contentPolicy.bannedWords.slice(0, 100) : [],
    };
    const altstreamTtsRewardId = hasReward ? (rewardId as string) : null;
    const channelPoints = {
      enabled,
      altstreamTtsRewardId,
      ...(title !== undefined && { title }),
      ...(cost !== undefined && { cost }),
      skipQueue: body.skipQueue !== false,
      contentPolicy,
      lastSyncedAt: Date.now(),
    };

    await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(req.user.userId).set({
      channelPoints,
      altstreamTtsRewardId,
      channelPointsEnabled: enabled,
    }, { merge: true });

    log.info({ enabled, rewardId: altstreamTtsRewardId }, "Saved the AltStream TTS reward");
    res.json({
      success: true,
      channelPoints,
      message: enabled ? "Channel point reward configured successfully" : "Channel point reward disabled",
    });
  } catch (error) {
    log.error({ error: (error as Error).message }, "Error saving the AltStream TTS reward");
    apiError(res, 500, "reward_save_failed", "Failed to configure channel point reward");
  }
}

// Type definitions
interface ValidationResult {
  ok: boolean;
  /** English prose, kept so a client that only reads `error` is unaffected. */
  reason?: string;
  /**
   * Stable code for the same failure. The caller splices `reason` into a
   * response the dashboard shows verbatim, so a fragment here becomes an
   * English sentence inside an otherwise translated page -- the same trap
   * `validateSay` in services/pronunciation.ts was restructured to avoid.
   */
  reasonCode?: string;
  reasonParams?: Record<string, unknown>;
}

interface ContentPolicy {
  blockLinks?: boolean;
  bannedWords?: string[];
}

interface ChannelPointsConfig {
  enabled?: boolean;
  rewardId?: string | null;
  title?: string;
  cost?: number;
  prompt?: string;
  skipQueue?: boolean;
  cooldownSeconds?: number;
  perStreamLimit?: number;
  perUserPerStreamLimit?: number;
  contentPolicy?: ContentPolicy;
  limitsEnabled?: boolean;
  lastSyncedAt?: number;
}

interface TwitchRewardBody {
  title: string;
  cost: number;
  prompt: string;
  is_user_input_required: boolean;
  should_redemptions_skip_request_queue: boolean;
  is_enabled: boolean;
  is_global_cooldown_enabled?: boolean;
  global_cooldown_seconds?: number;
  is_max_per_stream_enabled?: boolean;
  max_per_stream?: number;
  is_max_per_user_per_stream_enabled?: boolean;
  max_per_user_per_stream?: number;
}

interface EnsureRewardResult {
  status: string;
  rewardId: string;
}

// Utility to escape RegExp special characters
function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Validate a prospective Channel Points message against channel policy
async function validateChannelPointsTestMessage(_channelLogin: string, twitchUserId: string, text: string): Promise<ValidationResult> {
  if (typeof text !== "string" || text.trim().length === 0) {
    return { ok: false, reason: "Message is empty", reasonCode: "reward_message_empty" };
  }

  const doc = await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(twitchUserId).get();
  const data = doc.exists ? doc.data() : {};
  const channelPoints = (data?.channelPoints as ChannelPointsConfig) || {};
  const policy = channelPoints.contentPolicy || {};

  const blockLinks = policy.blockLinks !== false; // default true
  const bannedWords = Array.isArray(policy.bannedWords) ? policy.bannedWords : [];

  const trimmed = text.trim();

  // The channel's character limit. The bot refunds a redemption over it, and
  // counts the typed text in code points, as here.
  const limit = data?.maxMessageLength;
  const count = Array.from(trimmed).length;
  if (isValidMessageLimit(limit) && count > limit) {
    return {
      ok: false,
      reason: `Message has ${count} characters and the limit is ${limit}`,
      reasonCode: "reward_message_too_long",
      reasonParams: { count, max: limit },
    };
  }

  if (blockLinks) {
    const linkRegex = /(https?:\/\/\S+|\b\w+\.[a-z]{2,}\b)/i;
    if (linkRegex.test(trimmed)) {
      return { ok: false, reason: "Links are not allowed", reasonCode: "reward_links_blocked" };
    }
  }

  if (bannedWords.length > 0) {
    const lower = trimmed.toLowerCase();
    for (const word of bannedWords) {
      const w = (word || "").trim();
      if (!w) continue;
      // word boundary match, case-insensitive
      const re = new RegExp(`\\b${escapeRegExp(w)}\\b`, "i");
      if (re.test(lower)) {
        return { ok: false, reason: `Contains banned word: "${w}"`, reasonCode: "reward_banned_word", reasonParams: { word: w } };
      }
    }
  }

  return { ok: true };
}

/**
 * Ensures a TTS channel point reward exists for a channel
 * @param channelLogin - The channel login
 * @param twitchUserId - The Twitch user ID
 * @return Result with status and rewardId
 */
async function ensureTtsChannelPointReward(channelLogin: string, twitchUserId: string): Promise<EnsureRewardResult> {
  if (!secrets.TWITCH_CLIENT_ID) {
    throw new Error("Server configuration error: missing TWITCH_CLIENT_ID");
  }

  // Acquire broadcaster token with required scopes
  const accessToken = await getValidTwitchTokenForUser(twitchUserId, secrets);

  const helix: AxiosInstance = axios.create({
    baseURL: "https://api.twitch.tv/helix",
    headers: {
      "Client-ID": secrets.TWITCH_CLIENT_ID,
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    timeout: 15000,
  });

  const desiredTitle = "Text-to-Speech Message";
  const desiredBody: TwitchRewardBody = {
    title: desiredTitle,
    cost: 500,
    prompt: "Enter a message to be read aloud by the TTS bot",
    is_user_input_required: true,
    // Always off on Twitch. A redemption that skips the queue is FULFILLED at
    // once, and Twitch refunds only an UNFULFILLED one, so the bot could never
    // refund a message it refuses. The bot settles each redemption itself
    // instead; see redemptionStatus.js in the bot.
    should_redemptions_skip_request_queue: false,
    is_enabled: true,
  };

  // First, see if we already have a stored reward id
  let storedRewardId: string | null = null;
  try {
    const ttsDoc = await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(twitchUserId).get();
    if (ttsDoc.exists) {
      const data = ttsDoc.data();
      storedRewardId = data?.channelPointRewardId || null;
    }
  } catch (e) {
    const err = e as Error;
    logger.warn({ channelLogin, error: err.message }, "[ensureTtsChannelPointReward] Could not read ttsChannelConfigs");
  }

  // Helper to upsert the Firestore record
  const setFirestoreReward = async (rewardId: string): Promise<void> => {
    await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(twitchUserId).set({
      // New structured config
      channelPoints: {
        enabled: false,
        rewardId: rewardId,
        title: desiredBody.title,
        cost: desiredBody.cost,
        prompt: desiredBody.prompt,
        // "Approve automatically": the bot fulfills a clean redemption at once.
        skipQueue: true,
        cooldownSeconds: 0,
        perStreamLimit: 0,
        perUserPerStreamLimit: 0,
        contentPolicy: {
          blockLinks: true,
          bannedWords: [],
        },
        lastSyncedAt: Date.now(),
      },
      // Legacy fields for backward compatibility (to be phased out)
      channelPointRewardId: rewardId,
      channelPointsEnabled: false,
    }, { merge: true });
  };

  // If we have an ID, try to update to desired settings for idempotency
  if (storedRewardId) {
    try {
      await helix.patch(`/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(twitchUserId)}&id=${encodeURIComponent(storedRewardId)}`, desiredBody);
      await setFirestoreReward(storedRewardId);
      return { status: "updated", rewardId: storedRewardId };
    } catch (e) {
      const err = e as { response?: { status?: number; data?: unknown }; message?: string };
      logger.warn({
        channelLogin,
        status: err?.response?.status,
        error: err?.message,
        responseData: redactSensitive(err?.response?.data),
      }, "[ensureTtsChannelPointReward] Update existing reward failed");
      // Fall through to search/create
    }
  }

  // Query existing manageable rewards and try to find by title
  try {
    const listResp = await helix.get<{ data: Array<{ id: string; title: string }> }>(`/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(twitchUserId)}&only_manageable_rewards=true`);
    const rewards = Array.isArray(listResp.data?.data) ? listResp.data.data : [];
    const existing = rewards.find((r) => r.title === desiredTitle);
    if (existing) {
      // Update to desired settings in case they differ
      try {
        await helix.patch(`/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(twitchUserId)}&id=${encodeURIComponent(existing.id)}`, desiredBody);
      } catch (_e) {
        // Non-fatal if update fails; we can still use the reward as-is
        logger.warn({ channelLogin, rewardId: existing.id }, "[ensureTtsChannelPointReward] Failed to update existing reward");
      }
      await setFirestoreReward(existing.id);
      return { status: "reused", rewardId: existing.id };
    }
  } catch (e) {
    const err = e as { response?: { status?: number; data?: unknown }; message?: string };
    logger.warn({
      channelLogin,
      status: err?.response?.status,
      error: err?.message,
      responseData: redactSensitive(err?.response?.data),
    }, "[ensureTtsChannelPointReward] Listing rewards failed");
  }

  // Create new reward
  try {
    const createResp = await helix.post<{ data: Array<{ id: string }> }>(`/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(twitchUserId)}`, desiredBody);
    const newReward = Array.isArray(createResp.data?.data) && createResp.data.data.length > 0 ? createResp.data.data[0] : null;
    if (newReward?.id) {
      await setFirestoreReward(newReward.id);
      return { status: "created", rewardId: newReward.id };
    }
    throw new Error("No reward data returned from Twitch");
  } catch (e) {
    const err = e as { response?: { status?: number; data?: { message?: string } }; message?: string };
    const errorMessage = err?.response?.data?.message || "";

    // Handle duplicate reward error - user likely created one manually
    if (err?.response?.status === 400 && errorMessage === "CREATE_CUSTOM_REWARD_DUPLICATE_REWARD") {
      logger.warn({ channelLogin }, "[ensureTtsChannelPointReward] Duplicate reward detected, checking for manual reward");

      // Query ALL rewards (not just manageable) to find the conflicting one
      try {
        const allRewardsResp = await helix.get<{ data: Array<{ id: string; title: string }> }>(
          `/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(twitchUserId)}`
        );
        const allRewards = Array.isArray(allRewardsResp.data?.data) ? allRewardsResp.data.data : [];
        const conflicting = allRewards.find((r) => r.title === desiredTitle);

        if (conflicting) {
          logger.info({ channelLogin, conflictingRewardId: conflicting.id }, "[ensureTtsChannelPointReward] Found manually created reward");
          throw new Error(`A channel point reward named "${desiredTitle}" already exists but was created manually through Twitch. Please delete it from your Twitch Creator Dashboard (Viewer Rewards > Channel Points > Manage Rewards) and try again.`);
        }
      } catch (listErr) {
        // If this is our custom error, rethrow it
        if (listErr instanceof Error && listErr.message.includes("already exists but was created manually")) {
          throw listErr;
        }
        // Otherwise log and fall through to generic error
        logger.warn({ channelLogin, error: (listErr as Error).message }, "[ensureTtsChannelPointReward] Failed to list all rewards");
      }
    }

    logger.error({
      channelLogin,
      status: err?.response?.status,
      error: err?.message,
      responseData: redactSensitive(err?.response?.data),
    }, "[ensureTtsChannelPointReward] Create new reward failed");
    throw new Error("Failed to create TTS channel point reward");
  }
}


interface TwitchCustomReward {
  id: string;
  title: string;
  prompt?: string;
  cost: number;
  is_enabled?: boolean;
  is_paused?: boolean;
  image?: { url_1x?: string } | null;
  default_image?: { url_1x?: string } | null;
}

// GET /api/rewards/all - every custom reward on the channel
//
// Feeds the dashboard's per-reward announcement toggles. Only custom rewards
// are listed: Twitch's built-in ones ("Highlight My Message" and so on) are not
// custom rewards, and the bot receives no redemption event for them either, so
// there is nothing to mute.
router.get("/all", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  assertAuthenticated(req);
  if (isAltstreamSession(req)) {
    // The rewards that the streamer made on AltStream. The list has no
    // image, prompt or paused state, so those fields keep their neutral values.
    const rewards = await listAltstreamRewards(req, res);
    if (rewards) res.json({ success: true, rewards: rewards.map(dashboardReward) });
    return;
  }
  const log = logger.child({ endpoint: "GET /api/rewards/all", channelLogin: req.user.userLogin });

  try {
    const accessToken = await getValidTwitchTokenForUser(req.user.userId, secrets);
    const helix = axios.create({
      baseURL: "https://api.twitch.tv/helix",
      headers: { "Client-ID": secrets.TWITCH_CLIENT_ID, "Authorization": `Bearer ${accessToken}` },
      timeout: 10000,
    });
    const resp = await helix.get<{ data: TwitchCustomReward[] }>(
      `/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(req.user.userId)}`
    );
    const rewards = (Array.isArray(resp.data?.data) ? resp.data.data : []).map((r) => ({
      id: r.id,
      title: r.title,
      prompt: r.prompt || "",
      cost: r.cost,
      isEnabled: r.is_enabled !== false,
      isPaused: r.is_paused === true,
      imageUrl: r.image?.url_1x || r.default_image?.url_1x || null,
    }));
    res.json({ success: true, rewards });
  } catch (e) {
    const err = e as { response?: { status?: number; data?: unknown }; message?: string };
    const status = err.response?.status;
    log.warn({ status, error: err.message, responseData: redactSensitive(err.response?.data) }, "Listing custom rewards failed");
    // 403 is what Twitch returns for a channel without channel points (not an
    // affiliate or partner); 401 means the stored token no longer works.
    if (status === 401 || status === 403) {
      apiError(res, 403, "rewards_unavailable", "Twitch would not list this channel's rewards");
      return;
    }
    apiError(res, 502, "rewards_list_failed", "Failed to list channel point rewards");
  }
});

// GET current TTS reward config and Twitch status
router.get("/tts", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  assertAuthenticated(req);

  const channelLogin = req.user.userLogin;
  const log = logger.child({ endpoint: "GET /api/rewards/tts", channelLogin });

  try {
    const doc = await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(req.user.userId).get();
    const data = doc.exists ? doc.data() : {};
    const channelPoints = (data?.channelPoints as ChannelPointsConfig) || null;

    let twitchStatus = null;
    // The stored config is returned for every platform. Only Twitch has a
    // custom reward to look up.
    if (channelPoints?.rewardId && userPlatform(req.user) === PLATFORM_TWITCH) {
      try {
        const accessToken = await getValidTwitchTokenForUser(req.user.userId, secrets);
        const helix = axios.create({
          baseURL: "https://api.twitch.tv/helix",
          headers: { "Client-ID": secrets.TWITCH_CLIENT_ID, "Authorization": `Bearer ${accessToken}` },
          timeout: 10000,
        });
        const broadcasterId = data?.twitchUserId || req.user.userId; // fallback to JWT user id
        const resp = await helix.get<{ data: unknown[] }>(`/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(broadcasterId)}&id=${encodeURIComponent(channelPoints.rewardId)}`);
        twitchStatus = Array.isArray(resp.data?.data) && resp.data.data.length > 0 ? resp.data.data[0] : null;
      } catch (e) {
        const err = e as { response?: { status?: number; data?: unknown }; message: string };
        log.warn({
          status: err.response?.status,
          error: err.message,
          responseData: redactSensitive(err.response?.data),
        }, "Twitch lookup failed");
      }
    }

    res.json({ success: true, channelPoints, twitchStatus });
  } catch (error) {
    const err = error as Error;
    log.error({ error: err.message }, "Error getting reward config");
    apiError(res, 500, "reward_load_failed", "Failed to load reward config");
  }
});

// Shared handler to create or update TTS reward and persist config
async function handleUpsertTtsReward(req: Request, res: Response): Promise<void> {
  assertAuthenticated(req);
  if (isAltstreamSession(req)) {
    await saveAltstreamTtsReward(req, res);
    return;
  }

  const channelLogin = req.user.userLogin;
  const broadcasterId = req.user.userId;
  const log = logger.child({ endpoint: `${req.method} /api/rewards/tts`, channelLogin });

  try {
    const body = req.body || {};

    // Normalize and validate incoming config minimally (server-side)
    const enabled = !!body.enabled;
    const title = (body.title || "Text-to-Speech Message").toString().slice(0, 45);
    const cost = Math.max(1, Math.min(999999, parseInt(body.cost || 500, 10)));
    const prompt = (body.prompt || "Enter a message to be read aloud").toString().slice(0, 100);
    const skipQueue = body.skipQueue !== false;
    const rawCooldown = parseInt(body.cooldownSeconds ?? 0, 10);
    const rawPerStream = parseInt(body.perStreamLimit ?? 0, 10);
    const rawPerUser = parseInt(body.perUserPerStreamLimit ?? 0, 10);

    // Interpret empty/NaN as 0 (disabled for per-stream/per-user)
    const perStreamLimit = Number.isFinite(rawPerStream) ? Math.max(0, Math.min(1000, rawPerStream)) : 0;
    const perUserPerStreamLimit = Number.isFinite(rawPerUser) ? Math.max(0, Math.min(1000, rawPerUser)) : 0;
    // For cooldown: when limits are enabled, we enforce minimum 1; when disabled, allow 0
    const limitsEnabled = body.limitsEnabled === true;
    const cooldownSeconds = Number.isFinite(rawCooldown) ? Math.max(limitsEnabled ? 1 : 0, Math.min(3600, rawCooldown)) : (limitsEnabled ? 1 : 0);
    const contentPolicy: ContentPolicy = {
      blockLinks: body.contentPolicy?.blockLinks !== false,
      bannedWords: Array.isArray(body.contentPolicy?.bannedWords) ? body.contentPolicy.bannedWords.slice(0, 100) : [],
    };

    // Get existing config
    const existingDoc = await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(req.user.userId).get();
    const existingData = existingDoc.exists ? existingDoc.data() : {};
    const existingChannelPoints = (existingData?.channelPoints as ChannelPointsConfig) || {};
    const rewardId = existingChannelPoints.rewardId;

    let finalRewardId = rewardId;

    // If enabling and no reward exists, create one
    if (enabled && !rewardId) {
      const result = await ensureTtsChannelPointReward(channelLogin, broadcasterId);
      finalRewardId = result.rewardId;
    }

    // If we have a reward ID, sync settings to Twitch
    if (finalRewardId) {
      try {
        const accessToken = await getValidTwitchTokenForUser(broadcasterId, secrets);
        const helix = axios.create({
          baseURL: "https://api.twitch.tv/helix",
          headers: {
            "Client-ID": secrets.TWITCH_CLIENT_ID,
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          timeout: 10000,
        });

        const normalizedCooldown = cooldownSeconds > 0 ? cooldownSeconds : 1;
        const effectiveGlobalEnabled = limitsEnabled && cooldownSeconds > 0;
        // Per Twitch 400 error, if we specify either is_max_per_stream_enabled or max_per_stream, both must be present.
        // Always send both fields; use a safe default of 1 when disabled or unset.
        const normalizedPerStream = perStreamLimit > 0 ? perStreamLimit : 0;
        const effectivePerStreamEnabled = limitsEnabled && perStreamLimit > 0;
        const normalizedPerUser = perUserPerStreamLimit > 0 ? perUserPerStreamLimit : 0;
        const effectivePerUserEnabled = limitsEnabled && perUserPerStreamLimit > 0;

        const twitchUpdateBody: Partial<TwitchRewardBody> = {
          title,
          cost,
          prompt,
          is_enabled: enabled,
          // Off whatever the toggle says; `skipQueue` tells the bot whether to
          // approve at once or wait for the streamer (see desiredBody above).
          should_redemptions_skip_request_queue: false,
          // Cooldown and limits must include the corresponding enable flags per Twitch docs
          is_global_cooldown_enabled: limitsEnabled ? !!effectiveGlobalEnabled : false,
          global_cooldown_seconds: normalizedCooldown,
          is_max_per_stream_enabled: limitsEnabled ? !!effectivePerStreamEnabled : false,
          max_per_stream: normalizedPerStream,
          is_max_per_user_per_stream_enabled: limitsEnabled ? !!effectivePerUserEnabled : false,
          max_per_user_per_stream: normalizedPerUser,
        };

        await helix.patch(`/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(broadcasterId)}&id=${encodeURIComponent(finalRewardId)}`, twitchUpdateBody);
        log.info({ rewardId: finalRewardId }, "Updated Twitch reward");
      } catch (twitchError) {
        const err = twitchError as { response?: { data?: { message?: string }; status?: number }; message: string };
        const errorMessage = err.response?.data?.message || err.message;
        const errorStatus = err.response?.status;
        log.error({
          status: errorStatus,
          error: errorMessage,
          responseData: redactSensitive(err.response?.data),
        }, "Failed to update Twitch reward");

        // If reward not found (404), create a new one if we're enabling
        if (errorStatus === 404 && enabled) {
          log.info("Reward not found, creating new reward");
          try {
            const result = await ensureTtsChannelPointReward(channelLogin, broadcasterId);
            finalRewardId = result.rewardId;
            log.info({ rewardId: finalRewardId }, "Created new reward");
          } catch (createError) {
            const createErr = createError as Error;
            log.error({ error: createErr.message }, "Failed to create new reward");
            apiError(res, 500, "reward_create_failed", "Failed to create new Channel Points reward", undefined, { details: createErr.message });
            return;
          }
        } else {
          // Provide helpful error messages for common issues
          let userFriendlyMessage = `Failed to update Twitch reward: ${errorMessage}`;
          if (errorStatus === 403 && errorMessage.includes("Client-Id header must match")) {
            userFriendlyMessage = "The reward was created with a different client ID. Please delete the reward and create a new one.";
          }

          // Return error to frontend so user knows the update failed
          apiError(res, errorStatus || 500, "reward_twitch_error", userFriendlyMessage, undefined, { details: err.response?.data });
          return;
        }
      }
    }

    // Update Firestore configuration
    const updatedChannelPoints: ChannelPointsConfig = {
      enabled,
      rewardId: finalRewardId,
      title,
      cost,
      prompt,
      skipQueue,
      cooldownSeconds,
      perStreamLimit,
      perUserPerStreamLimit,
      contentPolicy,
      limitsEnabled,
      lastSyncedAt: Date.now(),
    };

    await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(req.user.userId).set({
      channelPoints: updatedChannelPoints,
      // Legacy fields for backward compatibility
      channelPointRewardId: finalRewardId,
      channelPointsEnabled: enabled,
    }, { merge: true });

    log.info({ enabled, rewardId: finalRewardId }, "Updated config");

    res.json({
      success: true,
      channelPoints: updatedChannelPoints,
      message: enabled ? "Channel point reward configured successfully" : "Channel point reward disabled",
    });
  } catch (error) {
    const err = error as Error;
    log.error({ error: err.message }, "Error in handleUpsertTtsReward");

    if (err.message.includes("re-authenticate")) {
      apiError(res, 401, "twitch_reauth_required", "Authentication required", undefined, { details: { needsReauth: true, message: "Please re-authenticate with Twitch to manage channel point rewards" } });
      return;
    }

    apiError(res, 500, "reward_save_failed", "Failed to configure channel point reward", undefined, { details: { message: err.message } });
  }
}

// POST create or update TTS reward and persist config
router.post("/tts", authenticateApiRequest, requireBroadcasterSession, handleUpsertTtsReward);
// Allow PUT for idempotent updates (front-end refactor compatibility)
router.put("/tts", authenticateApiRequest, requireBroadcasterSession, handleUpsertTtsReward);

// DELETE TTS reward
router.delete("/tts", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  assertAuthenticated(req);
  if (isAltstreamSession(req)) {
    // Stop using the reward. The reward itself stays on AltStream: the API
    // cannot delete it, and the streamer made it.
    try {
      await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(req.user.userId).set({
        channelPoints: { enabled: false, altstreamTtsRewardId: null, lastSyncedAt: Date.now() },
        altstreamTtsRewardId: null,
        channelPointsEnabled: false,
      }, { merge: true });
      res.json({ success: true, twitchDeleted: false, message: "Disabled" });
    } catch (error) {
      logger.error({ error: (error as Error).message }, "Error clearing the AltStream TTS reward");
      apiError(res, 500, "reward_delete_failed", "Failed to remove channel point reward");
    }
    return;
  }

  const channelLogin = req.user.userLogin;
  const log = logger.child({ endpoint: "DELETE /api/rewards/tts", channelLogin });

  try {
    // Load current config
    const doc = await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(req.user.userId).get();
    const data = doc.exists ? doc.data() : {};
    const channelPointsData = data?.channelPoints as ChannelPointsConfig | undefined;
    const rewardId = channelPointsData?.rewardId || data?.channelPointRewardId;

    let twitchDeleted = false;
    if (rewardId) {
      try {
        // Delete on Twitch using Helix Delete Custom Reward
        const accessToken = await getValidTwitchTokenForUser(req.user.userId, secrets);
        const twitchUserId = req.user.userId;
        if (twitchUserId) {
          const helix = axios.create({
            baseURL: "https://api.twitch.tv/helix",
            headers: {
              "Client-ID": secrets.TWITCH_CLIENT_ID,
              "Authorization": `Bearer ${accessToken}`,
            },
            timeout: 10000,
          });
          await helix.delete(`/channel_points/custom_rewards?broadcaster_id=${encodeURIComponent(twitchUserId)}&id=${encodeURIComponent(rewardId)}`);
          twitchDeleted = true;
        }
      } catch (twitchError) {
        // If Twitch deletion fails due to permission or already-deleted, we still proceed to clear local state
        const err = twitchError as { response?: { status?: number; data?: unknown }; message: string };
        log.warn({
          status: err.response?.status,
          error: err.message,
          responseData: redactSensitive(err.response?.data),
        }, "Twitch delete failed");
      }
    }

    // Disable locally and only clear stored reward id if Twitch confirmed deletion
    await db.collection(COLLECTIONS.TTS_CHANNEL_CONFIGS).doc(req.user.userId).set({
      channelPoints: {
        ...(channelPointsData || {}),
        enabled: false,
        rewardId: twitchDeleted ? null : (channelPointsData?.rewardId || null),
        lastSyncedAt: Date.now(),
      },
      // keep legacy flags consistent
      channelPointsEnabled: false,
      channelPointRewardId: twitchDeleted ? null : (data?.channelPointRewardId || null),
    }, { merge: true });

    res.json({
      success: true,
      twitchDeleted,
      message: twitchDeleted ? "Disabled & deleted reward" : "Disabled locally; delete may require re-auth or manual removal",
    });
  } catch (error) {
    const err = error as Error;
    log.error({ error: err.message }, "Error deleting TTS reward");
    apiError(res, 500, "reward_delete_failed", "Failed to disable/delete TTS reward");
  }
});

// POST test TTS reward
router.post("/tts/test", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  assertAuthenticated(req);

  const channelLogin = req.user.userLogin;
  const log = logger.child({ endpoint: "POST /api/rewards/tts:test", channelLogin });

  try {
    const text = (req.body?.text ?? "").toString();

    const result = await validateChannelPointsTestMessage(channelLogin, req.user.userId, text);
    log.info("Test requested");

    if (!result.ok) {
      apiError(res, 400, result.reasonCode || "reward_validation_failed", result.reason || "Validation failed", result.reasonParams);
      return;
    }

    res.json({ success: true, message: "TTS test validated" });
  } catch (error) {
    const err = error as Error;
    log.error({ error: err.message }, "Error testing TTS reward");
    apiError(res, 500, "reward_test_failed", "Failed to test TTS reward");
  }
});

// Legacy alias to accept colon-based route used by older dashboard builds
router.post("/tts:test", authenticateApiRequest, requireBroadcasterSession, async (req: Request, res: Response): Promise<void> => {
  assertAuthenticated(req);

  const channelLogin = req.user.userLogin;
  const log = logger.child({ endpoint: "POST /api/rewards/tts:test (legacy)", channelLogin });

  try {
    const text = (req.body?.text ?? "").toString();
    const result = await validateChannelPointsTestMessage(channelLogin, req.user.userId, text);
    log.info("Test requested (legacy alias)");
    if (!result.ok) {
      apiError(res, 400, result.reasonCode || "reward_validation_failed", result.reason || "Validation failed", result.reasonParams);
      return;
    }
    res.json({ success: true, message: "TTS test validated" });
  } catch (error) {
    const err = error as Error;
    log.error({ error: err.message }, "Error testing TTS reward (legacy)");
    apiError(res, 500, "reward_test_failed", "Failed to test TTS reward");
  }
});

export default router;
