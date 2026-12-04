/**
 * Import from Twitch: an AltStream session copies its owner's Twitch TTS setup.
 *
 * The whole flow runs through the real routes: the start route, the Twitch
 * redirect with its state cookie, and the callback. Firestore is an in-memory
 * fake, and the two Twitch HTTP calls are mocked.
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

const mockAxiosPost = jest.fn<any>();
const mockAxiosGet = jest.fn<any>();
jest.mock('axios', () => {
  const axiosMock: any = { post: mockAxiosPost, get: mockAxiosGet, create: jest.fn(), request: jest.fn(), isAxiosError: () => false };
  axiosMock.default = axiosMock;
  return axiosMock;
});

const mockValidateTwitchToken = jest.fn<any>();
jest.mock('../../services/twitch', () => ({
  getValidTwitchTokenForUser: jest.fn(),
  getUserByUsername: jest.fn(),
  getUserIdFromUsername: jest.fn(),
  addModerator: jest.fn(),
  validateTwitchToken: mockValidateTwitchToken,
}));

import request from 'supertest';
import * as jwt from 'jsonwebtoken';
import { createTestApp } from './appHelper';

const fake = () => (require('../../services/firestore') as any).__fake;

const ALT_KEY = 'as:usr_77';
const TWITCH_ID = '4242';

/** The Twitch channel's TTS config: some of it may travel, some must not. */
const twitchConfig = {
  voiceId: 'puck', style: 'warm', pitch: 1.2, speed: 0.9, languageBoost: 'English',
  voiceVolumes: { puck: 1.5 }, disabledSoundTags: ['laugh'], emoteMode: 'skip',
  engineEnabled: true, speakEvents: true, readFullUrls: false, allowViewerPreferences: true, botRespondsInChat: false,
  mode: 'all', ttsPermissionLevel: 'subs', spotlightGuidance: 'be kind',
  bannedWords: ['spoiler'], pronunciationEnabled: true, pronunciations: { gif: 'jif' }, profanityFilterEnabled: true,
  // None of these may be copied.
  obsSocketToken: 'TWITCH-OBS', obsTokenGeneratedAt: 'x',
  ignoredUserIds: { 'twitch:1': { label: 'x', source: 'moderator' } },
  mutedRewardIds: { abc: { title: 't' } },
  youtubeEnabled: true, youtubeHandle: '@me',
  speakCheerEvents: true, readCheerMessages: true, bitsMinimumAmount: 50, speakWatchStreakEvents: true, anonymizeFollowers: true,
  channelPoints: { enabled: true, rewardId: 'twitch-reward' }, channelPointRewardId: 'twitch-reward',
};

describe('Import from Twitch', () => {
  let app: any;
  let altToken: string;
  let twitchToken: string;

  const sign = (payload: Record<string, unknown>, audience = 'wildcat-tts-api') =>
    jwt.sign(payload, process.env.JWT_SECRET as string, { expiresIn: '1h', issuer: 'wildcat-tts-auth', audience });
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  const seedAltChannel = (target?: Record<string, unknown>, managed: Record<string, unknown> = {}) => {
    fake().seed(`managedChannels/${ALT_KEY}`, { platform: 'altstream', platformUserId: 'usr_77', channelName: 'foo', isActive: false, ...managed });
    fake().seed(`ttsChannelConfigs/${ALT_KEY}`, target ?? { botRespondsInChat: true, mode: 'command', obsSocketToken: 'ALT-OBS' });
  };

  /** Runs start, the Twitch redirect and the callback; returns the callback response. */
  async function runImport(overwrite = false, callbackQuery: Record<string, string> = { code: 'abc' }) {
    const start = await request(app).post('/api/auth/twitch-import/start').set(auth(altToken)).send({ overwrite }).expect(200);
    const redirect = await request(app).get(start.body.url).expect(302);
    const cookie = (redirect.headers['set-cookie'] as unknown as string[]).map(c => c.split(';')[0]).join('; ');
    const state = new URL(redirect.headers.location).searchParams.get('state') as string;
    return request(app).get('/auth/twitch/callback').query({ ...callbackQuery, state }).set('Cookie', cookie);
  }

  beforeAll(async () => {
    app = await createTestApp();
    altToken = sign({ userId: ALT_KEY, userLogin: 'foo', displayName: 'Foo', platform: 'altstream' });
    twitchToken = sign({ userId: TWITCH_ID, userLogin: 'foo', displayName: 'Foo' });
  });

  beforeEach(() => {
    fake().reset();
    mockAxiosPost.mockResolvedValue({ data: { access_token: 'twitch-access' } });
    mockValidateTwitchToken.mockResolvedValue({ user_id: TWITCH_ID, login: 'foo' });
    fake().seed(`ttsChannelConfigs/${TWITCH_ID}`, twitchConfig);
    fake().seed(`managedChannels/${TWITCH_ID}`, { channelName: 'foo', twitchUserId: TWITCH_ID, isActive: true });
  });

  describe('POST /api/auth/twitch-import/start', () => {
    it('is not for a Twitch session', async () => {
      const res = await request(app).post('/api/auth/twitch-import/start').set(auth(twitchToken)).send({}).expect(400);
      expect(res.body.code).toBe('platform_unsupported');
    });

    it('returns a URL for the Twitch login when the channel has only its seeded defaults', async () => {
      seedAltChannel();
      const res = await request(app).post('/api/auth/twitch-import/start').set(auth(altToken)).send({}).expect(200);
      expect(res.body.url).toMatch(/^\/auth\/twitch\?intent=import&ticket=/);
    });

    it('asks for confirmation when the channel already has settings', async () => {
      seedAltChannel({ botRespondsInChat: true, mode: 'command', voiceId: 'kore' });
      const res = await request(app).post('/api/auth/twitch-import/start').set(auth(altToken)).send({}).expect(409);
      expect(res.body).toMatchObject({ code: 'import_needs_confirmation', needsConfirmation: true, params: { count: 1 } });
      await request(app).post('/api/auth/twitch-import/start').set(auth(altToken)).send({ overwrite: true }).expect(200);
    });

    it('asks for confirmation when the channel imported before', async () => {
      seedAltChannel(undefined, { importedFromTwitch: { twitchUserId: TWITCH_ID } });
      await request(app).post('/api/auth/twitch-import/start').set(auth(altToken)).send({}).expect(409);
    });
  });

  describe('GET /auth/twitch?intent=import', () => {
    it('does not start without a valid ticket', async () => {
      for (const ticket of ['', 'garbage', altToken]) {
        const res = await request(app).get('/auth/twitch').query({ intent: 'import', ticket }).expect(302);
        expect(res.headers.location).toContain('/dashboard.html?import=invalid');
        expect(res.headers['set-cookie']).toBeUndefined();
      }
    });

    it('refuses a ticket signed for a Twitch user', async () => {
      const forged = sign({ userId: TWITCH_ID, overwrite: true, purpose: 'twitch-import' }, 'wildcat-tts-import');
      const res = await request(app).get('/auth/twitch').query({ intent: 'import', ticket: forged }).expect(302);
      expect(res.headers.location).toContain('import=invalid');
    });

    it('sends the browser to Twitch with no scopes, and keeps the user in a signed ticket in the state cookie', async () => {
      seedAltChannel();
      const start = await request(app).post('/api/auth/twitch-import/start').set(auth(altToken)).send({}).expect(200);
      const res = await request(app).get(start.body.url).expect(302);
      const url = new URL(res.headers.location);
      expect(url.origin + url.pathname).toBe('https://id.twitch.tv/oauth2/authorize');
      expect(url.searchParams.get('scope')).toBe('');
      expect(res.headers.location).not.toContain(ALT_KEY);
      const raw = decodeURIComponent((res.headers['set-cookie'] as unknown as string[])[0].split(';')[0].split('=').slice(1).join('='));
      const stored = JSON.parse(raw) as { p: { t: string; k: string; u?: string; o?: boolean } };
      expect(stored.p.t).toBe('import');
      expect(stored.p.u).toBeUndefined();
      expect(stored.p.o).toBeUndefined();
      expect(jwt.verify(stored.p.k, process.env.JWT_SECRET as string, { audience: 'wildcat-tts-import' })).toMatchObject({ userId: ALT_KEY, overwrite: false });
    });
  });

  describe('the callback', () => {
    it('copies the allowed fields only, records the import, and creates no Twitch session', async () => {
      seedAltChannel();
      const res = await runImport();
      expect(res.status).toBe(302);
      const back = new URL(res.headers.location);
      expect(back.pathname).toBe('/dashboard.html');
      expect(back.searchParams.get('import')).toBe('ok');
      // No exchange code and no session token in the redirect.
      expect(back.searchParams.has('code')).toBe(false);
      expect(res.headers.location).not.toContain('session');

      const target = fake().get(`ttsChannelConfigs/${ALT_KEY}`);
      expect(target).toMatchObject({
        voiceId: 'puck', style: 'warm', pitch: 1.2, speed: 0.9, languageBoost: 'English',
        voiceVolumes: { puck: 1.5 }, disabledSoundTags: ['laugh'], emoteMode: 'skip',
        engineEnabled: true, speakEvents: true, readFullUrls: false, botRespondsInChat: false,
        mode: 'all', ttsPermissionLevel: 'subs', bannedWords: ['spoiler'], pronunciations: { gif: 'jif' },
      });
      // Never copied.
      for (const key of [
        'obsTokenGeneratedAt', 'ignoredUserIds', 'mutedRewardIds', 'youtubeEnabled', 'youtubeHandle',
        'speakCheerEvents', 'readCheerMessages', 'bitsMinimumAmount', 'speakWatchStreakEvents', 'anonymizeFollowers',
        'channelPoints', 'channelPointRewardId',
      ]) {
        expect(target).not.toHaveProperty(key);
      }
      expect(target.obsSocketToken).toBe('ALT-OBS');
      expect(res.headers.location).toContain(`copied=${back.searchParams.get('copied')}`);
      expect(Number(back.searchParams.get('copied'))).toBeGreaterThan(10);

      expect(fake().get(`managedChannels/${ALT_KEY}`).importedFromTwitch).toMatchObject({ twitchUserId: TWITCH_ID });

      // The Twitch channel and Twitch session data are untouched.
      expect(fake().get(`ttsChannelConfigs/${TWITCH_ID}`)).toEqual(twitchConfig);
      expect(fake().get(`managedChannels/${TWITCH_ID}`)).toEqual({ channelName: 'foo', twitchUserId: TWITCH_ID, isActive: true });
      expect(fake().get(`users/${TWITCH_ID}/private/oauth`)).toBeUndefined();
      expect([...fake().store.keys()].some((k: string) => k.startsWith('authExchangeCodes'))).toBe(false);
      // The Twitch access token was used for the identity lookup and dropped.
      expect(JSON.stringify([...fake().store.values()])).not.toContain('twitch-access');
    });

    it('skips Twitch-only values of fields that it does copy', async () => {
      seedAltChannel();
      fake().seed(`ttsChannelConfigs/${TWITCH_ID}`, { ...twitchConfig, mode: 'bits_points_only', ttsPermissionLevel: 'vip' });
      await runImport();
      const target = fake().get(`ttsChannelConfigs/${ALT_KEY}`);
      expect(target.mode).toBe('command');
      expect(target).not.toHaveProperty('ttsPermissionLevel');
    });

    it('leaves a channel with settings of its own unchanged unless the streamer confirmed', async () => {
      seedAltChannel({ botRespondsInChat: true, mode: 'command', voiceId: 'kore' });
      // Started with no confirmation while the channel was still plain, then the channel changed.
      const start = await request(app).post('/api/auth/twitch-import/start').set(auth(altToken)).send({}).expect(409);
      expect(start.body.code).toBe('import_needs_confirmation');
      expect(fake().get(`ttsChannelConfigs/${ALT_KEY}`).voiceId).toBe('kore');
    });

    it('replaces them when the streamer confirmed', async () => {
      seedAltChannel({ botRespondsInChat: true, mode: 'command', voiceId: 'kore', pronunciations: { old: 'x' } });
      const res = await runImport(true);
      expect(new URL(res.headers.location).searchParams.get('import')).toBe('ok');
      const target = fake().get(`ttsChannelConfigs/${ALT_KEY}`);
      expect(target.voiceId).toBe('puck');
      // A map is replaced as a whole, not merged with the old one.
      expect(target.pronunciations).toEqual({ gif: 'jif' });
    });

    it('stops at the callback when the channel changed after an unconfirmed start', async () => {
      seedAltChannel();
      const start = await request(app).post('/api/auth/twitch-import/start').set(auth(altToken)).send({}).expect(200);
      const redirect = await request(app).get(start.body.url).expect(302);
      const cookie = (redirect.headers['set-cookie'] as unknown as string[]).map(c => c.split(';')[0]).join('; ');
      const state = new URL(redirect.headers.location).searchParams.get('state') as string;
      fake().seed(`ttsChannelConfigs/${ALT_KEY}`, { botRespondsInChat: true, mode: 'command', voiceId: 'kore' });
      const res = await request(app).get('/auth/twitch/callback').query({ code: 'abc', state }).set('Cookie', cookie);
      expect(new URL(res.headers.location).searchParams.get('import')).toBe('needs_confirmation');
      expect(fake().get(`ttsChannelConfigs/${ALT_KEY}`).voiceId).toBe('kore');
    });

    it('reports a Twitch channel with no TTS setup', async () => {
      seedAltChannel();
      fake().store.delete(`ttsChannelConfigs/${TWITCH_ID}`);
      const res = await runImport();
      expect(new URL(res.headers.location).searchParams.get('import')).toBe('no_source');
    });

    it('reports a cancelled Twitch login', async () => {
      seedAltChannel();
      const res = await runImport(false, { error: 'access_denied' });
      expect(new URL(res.headers.location).searchParams.get('import')).toBe('cancelled');
      expect(mockAxiosPost).not.toHaveBeenCalled();
    });

    it('reports a failure of the Twitch exchange', async () => {
      seedAltChannel();
      mockAxiosPost.mockRejectedValue(new Error('twitch down'));
      const res = await runImport();
      expect(new URL(res.headers.location).searchParams.get('import')).toBe('failed');
    });

    it('does not trust a cookie that a client wrote', async () => {
      seedAltChannel({ botRespondsInChat: true, mode: 'command', obsSocketToken: 'ALT-OBS', voiceId: 'kore' });
      const nonce = 'a'.repeat(64);
      const badTicket = jwt.sign({ userId: ALT_KEY, overwrite: true, purpose: 'twitch-import' }, 'not-the-secret', { expiresIn: '5m', issuer: 'wildcat-tts-auth', audience: 'wildcat-tts-import' });
      const payloads = [
        { t: 'import', u: ALT_KEY, o: true },
        { t: 'import', k: badTicket },
        { t: 'import', k: altToken },
      ];
      for (const p of payloads) {
        const cookie = `__session=${encodeURIComponent(JSON.stringify({ n: nonce, p }))}`;
        const res = await request(app).get('/auth/twitch/callback').query({ code: 'abc', state: nonce }).set('Cookie', cookie);
        expect(new URL(res.headers.location).searchParams.get('import')).toBe('invalid');
      }
      expect(mockAxiosPost).not.toHaveBeenCalled();
      expect(fake().get(`ttsChannelConfigs/${ALT_KEY}`)).toMatchObject({ voiceId: 'kore' });
      expect(fake().get(`managedChannels/${ALT_KEY}`)).not.toHaveProperty('importedFromTwitch');
    });

    it('does not run for a callback without the matching cookie', async () => {
      seedAltChannel();
      const start = await request(app).post('/api/auth/twitch-import/start').set(auth(altToken)).send({}).expect(200);
      const redirect = await request(app).get(start.body.url).expect(302);
      const state = new URL(redirect.headers.location).searchParams.get('state') as string;
      const res = await request(app).get('/auth/twitch/callback').query({ code: 'abc', state });
      expect(res.headers.location).toContain('auth-error.html');
      expect(fake().get(`ttsChannelConfigs/${ALT_KEY}`)).toMatchObject({ obsSocketToken: 'ALT-OBS' });
      expect(fake().get(`ttsChannelConfigs/${ALT_KEY}`)).not.toHaveProperty('voiceId');
    });
  });
});
