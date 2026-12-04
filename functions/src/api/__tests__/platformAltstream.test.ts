/**
 * AltStream login, bot activation, rewards, ignore by name and setting gating.
 *
 * Firestore is an in-memory fake, and HTTP is mocked at the service modules
 * (services/altstream, services/altstreamProxy, services/twitch), so no
 * emulator and no network are needed. The rate limiters are replaced by
 * pass-throughs here and tested on their own in platformAltstreamRateLimit.test.ts.
 */

import { describe, it, expect, beforeAll, beforeEach, jest } from '@jest/globals';

jest.mock('../../services/firestore', () => {
  const fakeModule = require('./fakeFirestore');
  const fake = fakeModule.createFakeDb();
  return {
    db: fake.db,
    __fake: fake,
    COLLECTIONS: {
      MANAGED_CHANNELS: 'managedChannels',
      TTS_CHANNEL_CONFIGS: 'ttsChannelConfigs',
      TTS_USER_PREFS: 'ttsUserPreferences',
      TTS_SPOTLIGHT_LOG: 'ttsSpotlightLog',
      SHORTLINKS: 'shortlinks',
      ALTSTREAM_APPROVALS: 'altstreamApprovals',
    },
    FieldValue: {
      delete: () => fakeModule.DELETE_SENTINEL,
      serverTimestamp: () => fakeModule.TIMESTAMP_SENTINEL,
      arrayUnion: (...a: unknown[]) => a,
      arrayRemove: (...a: unknown[]) => a,
    },
    FieldPath: fakeModule.FakeFieldPath,
  };
});

const pass = (_req: unknown, _res: unknown, next: () => void) => next();
jest.mock('../../middleware/rateLimit', () => ({
  authLimiter: pass, apiLimiter: pass, ttsTestLimiter: pass,
  altstreamLoginIpLimiter: pass, altstreamLoginGlobalLimiter: pass,
}));

const mockLookupBotToken = jest.fn<any>();
const mockGetAltstreamUser = jest.fn<any>();
const mockListChannelRewards = jest.fn<any>();
jest.mock('../../services/altstream', () => {
  class AltstreamError extends Error {
    code: string;
    constructor(code: string) {
      super(code);
      this.code = code;
    }
  }
  return {
    AltstreamError,
    isBotTokenShape: (v: unknown) => typeof v === 'string' && /^as_bot_[A-Za-z0-9]{16,128}$/.test(v),
    lookupBotToken: mockLookupBotToken,
    getUser: mockGetAltstreamUser,
    listChannelRewards: mockListChannelRewards,
  };
});

const mockRegisterSubscription = jest.fn<any>();
const mockRemoveSubscription = jest.fn<any>();
jest.mock('../../services/altstreamProxy', () => ({
  registerSubscription: mockRegisterSubscription,
  removeSubscription: mockRemoveSubscription,
}));

const mockGetValidTwitchTokenForUser = jest.fn<any>();
const mockGetUserByUsername = jest.fn<any>();
jest.mock('../../services/twitch', () => ({
  getValidTwitchTokenForUser: mockGetValidTwitchTokenForUser,
  getUserByUsername: mockGetUserByUsername,
  getUserIdFromUsername: jest.fn(),
  addModerator: jest.fn(),
  validateTwitchToken: jest.fn(),
}));

jest.mock('../../services/preferences', () => ({ loadGlobalUserPreferences: jest.fn<any>().mockResolvedValue({}) }));

import request from 'supertest';
import * as jwt from 'jsonwebtoken';
import { createTestApp } from './appHelper';

const fake = () => (require('../../services/firestore') as any).__fake;

const TOKEN = 'as_bot_' + 'a1b2c3d4'.repeat(6);
const OWNER_ID = 'usr_77';
const KEY = `as:${OWNER_ID}`;

describe('AltStream (fake Firestore, mocked AltStream and proxy)', () => {
  let app: any;
  let altToken: string;
  let twitchToken: string;

  const sign = (payload: Record<string, unknown>) =>
    jwt.sign(payload, process.env.JWT_SECRET as string, { expiresIn: '1h', issuer: 'wildcat-tts-auth', audience: 'wildcat-tts-api' });
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  const liveToken = { id: 'cbt_1', channel: 'foo', botName: 'WildcatBot', tokenPrefix: 'as_bot_a1b2c3', createdById: OWNER_ID, createdAt: null, revokedAt: null };
  const owner = { id: OWNER_ID, displayName: 'Foo', channelName: 'foo', roles: { broadcaster: true, moderator: false, isBot: false } };

  /** A signed-in AltStream channel: managed doc and a stored, live bot token. */
  const seedChannel = (managed: Record<string, unknown> = {}) => {
    fake().seed(`managedChannels/${KEY}`, { platform: 'altstream', platformUserId: OWNER_ID, channelName: 'foo', isActive: false, ...managed });
    fake().seed(`users/${KEY}/private/altstream`, { botToken: TOKEN, botName: 'WildcatBot' });
  };

  beforeAll(async () => {
    app = await createTestApp();
    altToken = sign({ userId: KEY, userLogin: 'foo', displayName: 'Foo', platform: 'altstream' });
    twitchToken = sign({ userId: '4242', userLogin: 'foo', displayName: 'Foo' });
  });

  beforeEach(() => {
    fake().reset();
    require('../../services/credentials').clearAltstreamCredentialCache();
    mockLookupBotToken.mockResolvedValue(liveToken);
    mockGetAltstreamUser.mockResolvedValue(owner);
    mockListChannelRewards.mockResolvedValue([{ id: 'r1', title: 'Say it', cost: 100 }, { id: '42', title: 'Numeric', cost: null }]);
    mockRegisterSubscription.mockResolvedValue({ skipped: false });
    mockRemoveSubscription.mockResolvedValue({ skipped: false });
  });

  describe('POST /auth/altstream/token', () => {
    const login = (token: unknown = TOKEN) => request(app).post('/auth/altstream/token').send({ token });

    it('signs in an approved channel on its first login and creates what the bots need', async () => {
      fake().seed('altstreamApprovals/foo', { approvedAt: 1 });
      const res = await login().expect(200);

      expect(res.body).toMatchObject({ success: true, user: { login: 'foo', id: KEY, displayName: 'Foo', platform: 'altstream' } });
      // The bot token is stored for the bots. It is not sent back.
      expect(JSON.stringify(res.body)).not.toContain(TOKEN);

      const session = jwt.verify(res.body.session_token, process.env.JWT_SECRET as string, { audience: 'wildcat-tts-api', issuer: 'wildcat-tts-auth' }) as any;
      expect(session).toMatchObject({ userId: KEY, userLogin: 'foo', displayName: 'Foo', platform: 'altstream' });

      expect(fake().get(`managedChannels/${KEY}`)).toMatchObject({
        platform: 'altstream', platformUserId: OWNER_ID, channelName: 'foo',
        platformUserLogin: 'foo', platformDisplayName: 'Foo', isActive: false,
      });
      const config = fake().get(`ttsChannelConfigs/${KEY}`);
      expect(config).toMatchObject({ botRespondsInChat: true, mode: 'command' });
      expect(config.obsSocketToken).toMatch(/^[0-9a-f]{64}$/);
      expect(fake().get(`users/${KEY}/private/altstream`)).toMatchObject({
        botToken: TOKEN, botName: 'WildcatBot', tokenId: 'cbt_1', tokenPrefix: 'as_bot_a1b2c3',
      });
      // Nothing was made under the Twitch keys.
      expect([...fake().store.keys()].filter((k: string) => !k.includes(KEY) && !k.startsWith('altstreamApprovals'))).toEqual([]);
    });

    it('uses an approval one time only', async () => {
      fake().seed('altstreamApprovals/foo', { approvedAt: 1 });
      await login().expect(200);
      expect(fake().get('altstreamApprovals/foo')).toBeUndefined();
      // Signing in again still works through the managed document.
      await login().expect(200);
      // An administrator removes the channel. The old approval does not let it back in.
      fake().store.delete(`managedChannels/${KEY}`);
      const res = await login().expect(403);
      expect(res.body.code).toBe('channel_not_authorized');
      expect(fake().get(`managedChannels/${KEY}`)).toBeUndefined();
    });

    it('refuses a channel with no approval and no managed document, and writes nothing', async () => {
      const res = await login().expect(403);
      expect(res.body).toMatchObject({ success: false, code: 'channel_not_authorized' });
      expect(res.body.params.contactUrl).toBeTruthy();
      expect(fake().store.size).toBe(0);
    });

    it('lets a channel with a managed document in without an approval, and keeps its settings', async () => {
      seedChannel({ isActive: true });
      fake().seed(`ttsChannelConfigs/${KEY}`, { botRespondsInChat: false, mode: 'all', obsSocketToken: 'keepme' });
      await login().expect(200);
      expect(fake().get(`managedChannels/${KEY}`).isActive).toBe(true);
      expect(fake().get(`ttsChannelConfigs/${KEY}`)).toMatchObject({ botRespondsInChat: false, mode: 'all', obsSocketToken: 'keepme' });
      // An active channel gets the new token on the proxy.
      expect(mockRegisterSubscription).toHaveBeenCalledWith('foo', TOKEN);
    });

    it('does not register a subscription for an inactive channel', async () => {
      seedChannel({ isActive: false });
      await login().expect(200);
      expect(mockRegisterSubscription).not.toHaveBeenCalled();
    });

    it('refuses a token of the wrong shape without asking AltStream', async () => {
      const res = await login('nope').expect(400);
      expect(res.body.code).toBe('altstream_invalid_token');
      await request(app).post('/auth/altstream/token').send({}).expect(400);
      expect(mockLookupBotToken).not.toHaveBeenCalled();
    });

    it('refuses an unknown token', async () => {
      mockLookupBotToken.mockResolvedValue(null);
      expect((await login().expect(400)).body.code).toBe('altstream_invalid_token');
    });

    it('refuses a revoked token', async () => {
      mockLookupBotToken.mockResolvedValue({ ...liveToken, revokedAt: '2026-01-01' });
      expect((await login().expect(400)).body.code).toBe('altstream_token_revoked');
    });

    it('refuses a token whose channel user is not a broadcaster', async () => {
      mockGetAltstreamUser.mockResolvedValue({ ...owner, roles: { broadcaster: false, moderator: true, isBot: false } });
      expect((await login().expect(403)).body.code).toBe('altstream_not_owner');
    });

    it('refuses a token made by someone other than the owner', async () => {
      mockLookupBotToken.mockResolvedValue({ ...liveToken, createdById: 'usr_other' });
      expect((await login().expect(403)).body.code).toBe('altstream_not_owner');
    });

    it('answers 502 when AltStream cannot be reached', async () => {
      const { AltstreamError } = require('../../services/altstream');
      mockLookupBotToken.mockRejectedValue(new AltstreamError('unavailable'));
      expect((await login().expect(502)).body.code).toBe('altstream_unavailable');
    });
  });

  describe('POST /api/bot/add and /remove for AltStream', () => {
    it('subscribes on the proxy with the stored token, then marks the channel active', async () => {
      seedChannel();
      const res = await request(app).post('/api/bot/add').set(auth(altToken)).expect(200);
      expect(res.body).toMatchObject({ success: true, platform: 'altstream', channelName: 'as:foo' });
      expect(mockRegisterSubscription).toHaveBeenCalledWith('foo', TOKEN);
      expect(fake().get(`managedChannels/${KEY}`).isActive).toBe(true);
      expect(mockGetValidTwitchTokenForUser).not.toHaveBeenCalled();
    });

    it('does not leave the channel active when the proxy refuses', async () => {
      seedChannel();
      mockRegisterSubscription.mockRejectedValue(new Error('proxy down'));
      const res = await request(app).post('/api/bot/add').set(auth(altToken)).expect(502);
      expect(res.body.code).toBe('altstream_proxy_failed');
      expect(fake().get(`managedChannels/${KEY}`).isActive).toBe(false);
    });

    it('removes the subscription again when the write fails after it', async () => {
      seedChannel();
      fake().failWrites.add(`managedChannels/${KEY}`);
      const res = await request(app).post('/api/bot/add').set(auth(altToken)).expect(500);
      expect(res.body.code).toBe('bot_add_failed');
      expect(mockRemoveSubscription).toHaveBeenCalledWith('foo');
      expect(fake().get(`managedChannels/${KEY}`).isActive).toBe(false);
    });

    it('activates when the proxy is not configured (the call is skipped)', async () => {
      seedChannel();
      mockRegisterSubscription.mockResolvedValue({ skipped: true });
      await request(app).post('/api/bot/add').set(auth(altToken)).expect(200);
      expect(fake().get(`managedChannels/${KEY}`).isActive).toBe(true);
    });

    it('asks for a new sign-in when the stored token was revoked', async () => {
      seedChannel();
      mockLookupBotToken.mockResolvedValue({ ...liveToken, revokedAt: 'x' });
      const res = await request(app).post('/api/bot/add').set(auth(altToken)).expect(403);
      expect(res.body.code).toBe('platform_reauth_required');
      expect(mockRegisterSubscription).not.toHaveBeenCalled();
    });

    it('refuses a channel that has no managed document, as Twitch does', async () => {
      fake().seed(`users/${KEY}/private/altstream`, { botToken: TOKEN });
      const res = await request(app).post('/api/bot/add').set(auth(altToken)).expect(403);
      expect(res.body.code).toBe('channel_not_authorized');
    });

    it('removes the subscription, then marks the channel inactive', async () => {
      seedChannel({ isActive: true });
      const res = await request(app).post('/api/bot/remove').set(auth(altToken)).expect(200);
      expect(res.body.channelName).toBe('as:foo');
      expect(mockRemoveSubscription).toHaveBeenCalledWith('foo');
      expect(fake().get(`managedChannels/${KEY}`).isActive).toBe(false);
    });

    it('keeps the channel active, and says so, when the proxy cannot remove the subscription', async () => {
      seedChannel({ isActive: true });
      mockRemoveSubscription.mockRejectedValue(new Error('proxy down'));
      const res = await request(app).post('/api/bot/remove').set(auth(altToken)).expect(502);
      expect(res.body.code).toBe('altstream_proxy_failed');
      expect(fake().get(`managedChannels/${KEY}`).isActive).toBe(true);
    });
  });

  describe('rewards', () => {
    beforeEach(() => seedChannel());

    it('lists the channel\'s AltStream rewards in the dashboard shape', async () => {
      const res = await request(app).get('/api/rewards/all').set(auth(altToken)).expect(200);
      expect(mockListChannelRewards).toHaveBeenCalledWith('foo');
      expect(res.body.rewards).toEqual([
        expect.objectContaining({ id: 'r1', title: 'Say it', cost: 100 }),
        expect.objectContaining({ id: '42', title: 'Numeric', cost: null }),
      ]);
    });

    it('answers 502 when AltStream cannot list them', async () => {
      mockListChannelRewards.mockRejectedValue(new Error('down'));
      const res = await request(app).get('/api/rewards/all').set(auth(altToken)).expect(502);
      expect(res.body.code).toBe('altstream_unavailable');
    });

    it('saves a chosen reward as the TTS reward and creates nothing on Twitch or AltStream', async () => {
      const res = await request(app).put('/api/rewards/tts').set(auth(altToken))
        .send({ enabled: true, altstreamRewardId: 'r1', skipQueue: true }).expect(200);
      expect(res.body.channelPoints).toMatchObject({ enabled: true, altstreamTtsRewardId: 'r1', title: 'Say it', cost: 100 });
      const config = fake().get(`ttsChannelConfigs/${KEY}`);
      expect(config).toMatchObject({ altstreamTtsRewardId: 'r1', channelPointsEnabled: true });
      expect(config.channelPoints).toMatchObject({ enabled: true, altstreamTtsRewardId: 'r1' });
      // The Twitch reward fields are not written.
      expect(config.channelPoints).not.toHaveProperty('rewardId');
      expect(config).not.toHaveProperty('channelPointRewardId');
      expect(mockGetValidTwitchTokenForUser).not.toHaveBeenCalled();
    });

    it('accepts a numeric reward id', async () => {
      await request(app).post('/api/rewards/tts').set(auth(altToken)).send({ enabled: true, altstreamRewardId: 42 }).expect(200);
      expect(fake().get(`ttsChannelConfigs/${KEY}`).altstreamTtsRewardId).toBe('42');
    });

    it('refuses a reward that is not on the channel', async () => {
      const res = await request(app).put('/api/rewards/tts').set(auth(altToken)).send({ enabled: true, altstreamRewardId: 'nope' }).expect(404);
      expect(res.body.code).toBe('reward_not_found');
      expect(fake().get(`ttsChannelConfigs/${KEY}`)).toBeUndefined();
    });

    it('switches the reward off when the stored reward is gone from AltStream or AltStream is down', async () => {
      const stored = { altstreamTtsRewardId: 'gone', channelPointsEnabled: true, channelPoints: { enabled: true, altstreamTtsRewardId: 'gone', title: 'Old' } };
      fake().seed(`ttsChannelConfigs/${KEY}`, stored);
      await request(app).put('/api/rewards/tts').set(auth(altToken)).send({ enabled: false, altstreamRewardId: 'gone' }).expect(200);
      expect(fake().get(`ttsChannelConfigs/${KEY}`)).toMatchObject({ channelPointsEnabled: false, altstreamTtsRewardId: 'gone', channelPoints: { enabled: false, title: 'Old' } });

      fake().seed(`ttsChannelConfigs/${KEY}`, stored);
      mockListChannelRewards.mockRejectedValue(new Error('down'));
      await request(app).put('/api/rewards/tts').set(auth(altToken)).send({ enabled: false, altstreamRewardId: 'gone' }).expect(200);
      // Switching it on, or choosing a different reward, still asks AltStream.
      await request(app).put('/api/rewards/tts').set(auth(altToken)).send({ enabled: true, altstreamRewardId: 'gone' }).expect(502);
      await request(app).put('/api/rewards/tts').set(auth(altToken)).send({ enabled: false, altstreamRewardId: 'other' }).expect(502);
    });

    it('needs a reward to enable, and refuses a reward id with odd characters', async () => {
      expect((await request(app).put('/api/rewards/tts').set(auth(altToken)).send({ enabled: true }).expect(400)).body.code).toBe('reward_id_invalid');
      expect((await request(app).put('/api/rewards/tts').set(auth(altToken)).send({ enabled: true, altstreamRewardId: 'a/b' }).expect(400)).body.code).toBe('reward_id_invalid');
    });

    it('stops using the reward on DELETE and leaves it on AltStream', async () => {
      fake().seed(`ttsChannelConfigs/${KEY}`, { altstreamTtsRewardId: 'r1', channelPointsEnabled: true, channelPoints: { enabled: true, altstreamTtsRewardId: 'r1' } });
      await request(app).delete('/api/rewards/tts').set(auth(altToken)).expect(200);
      expect(fake().get(`ttsChannelConfigs/${KEY}`)).toMatchObject({
        altstreamTtsRewardId: null, channelPointsEnabled: false, channelPoints: { enabled: false, altstreamTtsRewardId: null },
      });
    });

    it('lets an AltStream channel mute a reward with a numeric or underscore id', async () => {
      await request(app).post('/api/tts/muted-rewards/channel/as:foo').set(auth(altToken)).send({ rewardId: '42', title: 'Numeric' }).expect(200);
      await request(app).post('/api/tts/muted-rewards/channel/as:foo').set(auth(altToken)).send({ rewardId: 'rw_9', title: 'Under' }).expect(200);
      expect(Object.keys(fake().get(`ttsChannelConfigs/${KEY}`).mutedRewardIds).sort()).toEqual(['42', 'rw_9']);
    });
  });

  describe('ignore by name', () => {
    beforeEach(() => seedChannel());

    it('resolves the name with the channel\'s bot token and stores altstream:<id> with the login as label', async () => {
      mockGetAltstreamUser.mockResolvedValue({ id: 'usr_viewer-9', displayName: 'Troll', channelName: 'troll', roles: { broadcaster: false, moderator: false, isBot: false } });
      const res = await request(app).post('/api/tts/ignore/channel/as:foo').set(auth(altToken)).send({ username: '@Troll' }).expect(200);
      expect(mockGetAltstreamUser).toHaveBeenCalledWith('troll', TOKEN);
      expect(mockGetUserByUsername).not.toHaveBeenCalled();
      expect(res.body.entry).toEqual({ key: 'altstream:usr_viewer-9', label: 'troll' });
      expect(fake().get(`ttsChannelConfigs/${KEY}`).ignoredUserIds['altstream:usr_viewer-9']).toMatchObject({
        label: 'troll', source: 'moderator', by: 'altstream:usr_77',
      });
    });

    it('answers 404 for a name that does not exist', async () => {
      mockGetAltstreamUser.mockResolvedValue(null);
      const res = await request(app).post('/api/tts/ignore/channel/as:foo').set(auth(altToken)).send({ username: 'ghost' }).expect(404);
      expect(res.body.code).toBe('altstream_user_not_found');
      expect(fake().get(`ttsChannelConfigs/${KEY}`)).toBeUndefined();
    });

    it('asks for a new sign-in when no live bot token is stored', async () => {
      fake().reset();
      const res = await request(app).post('/api/tts/ignore/channel/as:foo').set(auth(altToken)).send({ username: 'troll' }).expect(403);
      expect(res.body.code).toBe('platform_reauth_required');
      expect(mockGetAltstreamUser).not.toHaveBeenCalled();
    });

    it('asks for a new sign-in when AltStream refuses the token during the lookup', async () => {
      const { AltstreamError } = require('../../services/altstream');
      mockGetAltstreamUser.mockRejectedValue(new AltstreamError('unauthorized'));
      const before = mockLookupBotToken.mock.calls.length;
      const res = await request(app).post('/api/tts/ignore/channel/as:foo').set(auth(altToken)).send({ username: 'troll' }).expect(403);
      expect(res.body).toMatchObject({ code: 'platform_reauth_required' });
      // The cached "token is good" answer is gone: the next request asks AltStream again.
      const afterFirst = mockLookupBotToken.mock.calls.length;
      await request(app).post('/api/tts/ignore/channel/as:foo').set(auth(altToken)).send({ username: 'troll' });
      expect(mockLookupBotToken.mock.calls.length).toBeGreaterThan(afterFirst);
      expect(afterFirst).toBeGreaterThanOrEqual(before);
    });

    it('answers 502 when the lookup fails', async () => {
      mockGetAltstreamUser.mockRejectedValue(new Error('down'));
      expect((await request(app).post('/api/tts/ignore/channel/as:foo').set(auth(altToken)).send({ username: 'troll' }).expect(502)).body.code).toBe('altstream_unavailable');
    });
  });

  describe('a viewer session', () => {
    // The viewer sign-in asks Twitch for no scopes and skips the allow-list.
    it('cannot use a route that manages a channel', async () => {
      const viewer = sign({ userId: '4242', userLogin: 'foo', displayName: 'Foo', scope: 'viewer' });
      const calls = [
        request(app).put('/api/tts/settings/channel/foo').send({ key: 'speed', value: 1.2 }),
        request(app).get('/api/tts/settings/channel/foo'),
        request(app).post('/api/tts/ignore/channel/foo').send({ username: 'troll' }),
        request(app).post('/api/bot/add'),
        request(app).post('/api/bot/remove'),
        request(app).get('/api/bot/status'),
        request(app).get('/api/obs/getToken'),
        request(app).post('/api/obs/generateToken'),
        request(app).get('/api/rewards/all'),
        request(app).put('/api/rewards/tts').send({ enabled: false }),
        request(app).delete('/api/rewards/tts'),
        request(app).post('/api/auth/refresh'),
        request(app).post('/api/auth/twitch-import/start').send({}),
        request(app).get('/api/tts/user-voice/someone'),
      ];
      for (const call of calls) {
        const res = await call.set(auth(viewer));
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('broadcaster_session_required');
      }
      expect(fake().store.size).toBe(0);
    });

    it('still reads its own status', async () => {
      const viewer = sign({ userId: '4242', userLogin: 'foo', displayName: 'Foo', scope: 'viewer' });
      const res = await request(app).get('/api/auth/status').set(auth(viewer)).expect(200);
      expect(res.body.success).toBe(true);
    });
  });

  describe('settings gated by capability', () => {
    const put = (token: string, channel: string, key: string, value: unknown) =>
      request(app).put(`/api/tts/settings/channel/${channel}`).set(auth(token)).send({ key, value });

    beforeEach(() => seedChannel());

    it.each([
      ['speakCheerEvents', true],
      ['readCheerMessages', true],
      ['bitsMinimumAmount', 100],
      ['speakWatchStreakEvents', true],
      ['anonymizeFollowers', true],
      ['youtubeEnabled', true],
      ['youtubeHandle', 'someone'],
      ['mode', 'bits_points_only'],
      ['ttsPermissionLevel', 'vip'],
    ])('refuses %s for an AltStream channel and stores nothing', async (key, value) => {
      const res = await put(altToken, 'as:foo', key, value).expect(400);
      expect(res.body).toMatchObject({ success: false, code: 'platform_unsupported' });
      expect(fake().get(`ttsChannelConfigs/${KEY}`)).toBeUndefined();
    });

    it('still accepts the settings that AltStream has', async () => {
      await put(altToken, 'as:foo', 'ttsPermissionLevel', 'subs').expect(200);
      await put(altToken, 'as:foo', 'mode', 'spotlight').expect(200);
      await put(altToken, 'as:foo', 'speed', 1.1).expect(200);
      expect(fake().get(`ttsChannelConfigs/${KEY}`)).toMatchObject({ ttsPermissionLevel: 'subs', mode: 'spotlight', speed: 1.1 });
    });

    it('stores readBotMessages as a boolean on both platforms', async () => {
      await put(altToken, 'as:foo', 'readBotMessages', true).expect(200);
      expect(fake().get(`ttsChannelConfigs/${KEY}`).readBotMessages).toBe(true);
      await put(twitchToken, 'foo', 'readBotMessages', true).expect(200);
      expect(fake().get('ttsChannelConfigs/4242').readBotMessages).toBe(true);
      expect((await put(altToken, 'as:foo', 'readBotMessages', 'yes').expect(400)).body.code).toBe('setting_invalid');
    });

    it('leaves every setting open to a Twitch channel', async () => {
      await put(twitchToken, 'foo', 'speakCheerEvents', true).expect(200);
      await put(twitchToken, 'foo', 'ttsPermissionLevel', 'vip').expect(200);
      await put(twitchToken, 'foo', 'mode', 'bits_points_only').expect(200);
      expect(fake().get('ttsChannelConfigs/4242')).toMatchObject({ speakCheerEvents: true, ttsPermissionLevel: 'vip', mode: 'bits_points_only' });
    });
  });
});
