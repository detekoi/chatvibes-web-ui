/**
 * Route-level tests of the platform seams, with Firestore and Twitch mocked
 * (no emulator needed).
 *
 * A Twitch channel and an AltStream channel can share a login. These tests pin
 * that they stay apart: access, channel lookup, ignore keys, viewer preference
 * documents and the OBS URL. They also pin that a route which needs Twitch
 * refuses an AltStream session before it calls Twitch.
 */

import { describe, it, expect, beforeAll, beforeEach, jest } from '@jest/globals';

jest.mock('../../services/firestore', () => {
  const mockDbInstance: any = {
    collection: jest.fn(),
    doc: jest.fn(),
    where: jest.fn(),
    limit: jest.fn(),
    get: jest.fn(),
    set: jest.fn(),
    update: jest.fn(),
  };
  class MockFieldPath {
    segments: string[];
    constructor(...segments: string[]) {
      this.segments = segments;
    }
  }
  return {
    db: mockDbInstance,
    COLLECTIONS: {
      MANAGED_CHANNELS: 'managedChannels',
      TTS_CHANNEL_CONFIGS: 'ttsChannelConfigs',
      TTS_USER_PREFS: 'ttsUserPreferences',
      TTS_SPOTLIGHT_LOG: 'ttsSpotlightLog',
      SHORTLINKS: 'shortlinks',
    },
    FieldValue: { delete: jest.fn(() => ({ type: 'delete' })), serverTimestamp: jest.fn(() => ({ type: 'serverTimestamp' })), arrayUnion: jest.fn(), arrayRemove: jest.fn() },
    FieldPath: MockFieldPath,
  };
});

const mockLoadGlobalUserPreferences = jest.fn<any>();
jest.mock('../../services/preferences', () => ({
  loadGlobalUserPreferences: mockLoadGlobalUserPreferences,
}));

const mockGetValidTwitchTokenForUser = jest.fn<any>();
const mockGetUserByUsername = jest.fn<any>();
const mockGetUserIdFromUsername = jest.fn<any>();
jest.mock('../../services/twitch', () => ({
  getValidTwitchTokenForUser: mockGetValidTwitchTokenForUser,
  getUserByUsername: mockGetUserByUsername,
  getUserIdFromUsername: mockGetUserIdFromUsername,
  addModerator: jest.fn(),
  validateTwitchToken: jest.fn(),
}));

const mockLookupBotToken = jest.fn<any>();
const mockGetAltstreamUser = jest.fn<any>();
const mockListChannelRewards = jest.fn<any>();
// Not requireActual: loading the real module here would load config before
// createTestApp sets the test secrets.
jest.mock('../../services/altstream', () => ({
  AltstreamError: class AltstreamError extends Error {},
  isBotTokenShape: () => true,
  lookupBotToken: mockLookupBotToken,
  getUser: mockGetAltstreamUser,
  listChannelRewards: mockListChannelRewards,
}));

import request from 'supertest';
import * as jwt from 'jsonwebtoken';
import { createTestApp } from './appHelper';
import { db as realDb, FieldValue } from '../../services/firestore';

const db: any = realDb;
const mocked = (fn: unknown): any => fn;

describe('platform seams (mocked Firestore and Twitch)', () => {
  let app: any;

  // The same login on both platforms, with different ids.
  const twitchFoo = { userId: '4242', userLogin: 'foo', displayName: 'Foo' };
  const altstreamFoo = { userId: 'as:usr_77', userLogin: 'foo', displayName: 'Foo', platform: 'altstream' };

  const tokenFor = (user: { userId: string; userLogin: string; displayName: string; platform?: string }, scope?: string) =>
    jwt.sign(
      { ...user, ...(scope ? { scope } : {}) },
      process.env.JWT_SECRET as string,
      { expiresIn: '1h', issuer: 'wildcat-tts-auth', audience: 'wildcat-tts-api' },
    );

  let twitchToken: string;
  let altstreamToken: string;

  /** The document keys that the route read or wrote, per collection call. */
  const docIds = () => mocked(db.doc).mock.calls.map((c: any[]) => c[0]);
  const collections = () => mocked(db.collection).mock.calls.map((c: any[]) => c[0]);

  beforeAll(async () => {
    app = await createTestApp();
    twitchToken = tokenFor(twitchFoo);
    altstreamToken = tokenFor(altstreamFoo);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mocked(db.collection).mockReturnValue(db);
    mocked(db.doc).mockReturnValue(db);
    mocked(db.where).mockReturnValue(db);
    mocked(db.limit).mockReturnValue(db);
    mocked(db.set).mockResolvedValue({});
    mocked(db.update).mockResolvedValue({});
    mocked(FieldValue.delete).mockImplementation(() => ({ type: 'delete' }));
    mocked(FieldValue.serverTimestamp).mockImplementation(() => ({ type: 'serverTimestamp' }));
    mockLoadGlobalUserPreferences.mockResolvedValue({});
    // A live bot token that belongs to the channel owner (the AltStream user id is usr_77).
    // Required here, after createTestApp has loaded the config.
    require('../../services/credentials').clearAltstreamCredentialCache();
    mockLookupBotToken.mockResolvedValue({ id: 'cbt_1', channel: 'foo', botName: 'bot', tokenPrefix: 'as_bot_x', createdById: 'usr_77', createdAt: null, revokedAt: null });
  });

  describe('channel access', () => {
    it('lets each session read its own channel settings, under its own document key', async () => {
      mocked(db.get).mockResolvedValue({ exists: true, data: () => ({ voiceId: 'v' }) });

      await request(app).get('/api/tts/settings/channel/foo').set('Authorization', `Bearer ${twitchToken}`).expect(200);
      expect(docIds()).toEqual(['4242']);

      jest.clearAllMocks();
      mocked(db.collection).mockReturnValue(db);
      mocked(db.doc).mockReturnValue(db);
      mocked(db.get).mockResolvedValue({ exists: true, data: () => ({ voiceId: 'v' }) });

      await request(app).get('/api/tts/settings/channel/as:foo').set('Authorization', `Bearer ${altstreamToken}`).expect(200);
      expect(docIds()).toEqual(['as:usr_77']);
    });

    it('denies a Twitch session the as:<same login> channel, and reads nothing', async () => {
      await request(app).get('/api/tts/settings/channel/as:foo').set('Authorization', `Bearer ${twitchToken}`).expect(403);
      await request(app).put('/api/tts/settings/channel/as:foo').set('Authorization', `Bearer ${twitchToken}`).send({ key: 'speed', value: 1 }).expect(403);
      expect(db.get).not.toHaveBeenCalled();
      expect(db.set).not.toHaveBeenCalled();
    });

    it('denies an AltStream session the bare-login channel, and reads nothing', async () => {
      await request(app).get('/api/tts/settings/channel/foo').set('Authorization', `Bearer ${altstreamToken}`).expect(403);
      await request(app).put('/api/tts/settings/channel/foo').set('Authorization', `Bearer ${altstreamToken}`).send({ key: 'speed', value: 1 }).expect(403);
      expect(db.get).not.toHaveBeenCalled();
      expect(db.set).not.toHaveBeenCalled();
    });

    it('writes an AltStream channel setting to the as: document, not to a Twitch one', async () => {
      await request(app)
        .put('/api/tts/settings/channel/as:foo')
        .set('Authorization', `Bearer ${altstreamToken}`)
        .send({ key: 'speakEvents', value: true })
        .expect(200);
      expect(collections()).toEqual(['ttsChannelConfigs']);
      expect(docIds()).toEqual(['as:usr_77']);
    });
  });

  describe('ignore keys per platform', () => {
    it('keys a Twitch broadcaster\'s ignore entry as twitch:<id> and the muted-reward author as twitch:<id>', async () => {
      mockGetUserByUsername.mockResolvedValue({ id: '99', login: 'troll', displayName: 'Troll' });
      const res = await request(app)
        .post('/api/tts/ignore/channel/foo')
        .set('Authorization', `Bearer ${twitchToken}`)
        .send({ username: 'troll' })
        .expect(200);
      expect(res.body.entry.key).toBe('twitch:99');
      const [payload] = mocked(db.set).mock.calls[0] as any[];
      expect(payload.ignoredUserIds['twitch:99']).toMatchObject({ source: 'moderator', by: 'twitch:4242' });

      jest.clearAllMocks();
      mocked(db.collection).mockReturnValue(db);
      mocked(db.doc).mockReturnValue(db);
      mocked(db.set).mockResolvedValue({});

      await request(app)
        .post('/api/tts/muted-rewards/channel/foo')
        .set('Authorization', `Bearer ${twitchToken}`)
        .send({ rewardId: 'abc-123', title: 'Hydrate' })
        .expect(200);
      const [mutedPayload] = mocked(db.set).mock.calls[0] as any[];
      expect(mutedPayload.mutedRewardIds['abc-123'].by).toBe('twitch:4242');
    });

    it('keys an AltStream broadcaster\'s muted-reward author as altstream:<raw id>, never double-prefixed', async () => {
      await request(app)
        .post('/api/tts/muted-rewards/channel/as:foo')
        .set('Authorization', `Bearer ${altstreamToken}`)
        .send({ rewardId: 'abc-123', title: 'Hydrate' })
        .expect(200);
      const [payload] = mocked(db.set).mock.calls[0] as any[];
      expect(payload.mutedRewardIds['abc-123'].by).toBe('altstream:usr_77');
    });

    it('keys a viewer\'s own opt-out by their platform', async () => {
      const viewerTwitch = tokenFor({ userId: '77', userLogin: 'viewer', displayName: 'Viewer' }, 'viewer');
      const viewerAltstream = tokenFor({ userId: 'as:77', userLogin: 'viewer', displayName: 'Viewer', platform: 'altstream' }, 'viewer');

      mocked(db.get)
        .mockResolvedValueOnce({ empty: false, docs: [{ id: '555', data: () => ({ twitchUserId: '555' }) }] })
        .mockResolvedValueOnce({ exists: true, data: () => ({ ignoredUserIds: {} }) });
      await request(app).post('/api/viewer/ignore/tts/foo').set('Authorization', `Bearer ${viewerTwitch}`).send({ ignored: true }).expect(200);
      const [twitchPayload] = mocked(db.set).mock.calls[0] as any[];
      expect(Object.keys(twitchPayload.ignoredUserIds)).toEqual(['twitch:77']);

      jest.clearAllMocks();
      mocked(db.collection).mockReturnValue(db);
      mocked(db.doc).mockReturnValue(db);
      mocked(db.where).mockReturnValue(db);
      mocked(db.limit).mockReturnValue(db);
      mocked(db.set).mockResolvedValue({});
      mocked(db.get)
        .mockResolvedValueOnce({ empty: false, docs: [{ id: 'as:usr_5', data: () => ({}) }] })
        .mockResolvedValueOnce({ exists: true, data: () => ({ ignoredUserIds: {} }) });
      await request(app).post('/api/viewer/ignore/tts/as:foo').set('Authorization', `Bearer ${viewerAltstream}`).send({ ignored: true }).expect(200);
      const [altPayload] = mocked(db.set).mock.calls[0] as any[];
      expect(Object.keys(altPayload.ignoredUserIds)).toEqual(['altstream:77']);
    });

    it('reads an ignore entry for an AltStream viewer under altstream:<id>, so a Twitch entry with the same raw id does not apply', async () => {
      const viewerAltstream = tokenFor({ userId: 'as:77', userLogin: 'viewer', displayName: 'Viewer', platform: 'altstream' }, 'viewer');
      mocked(db.get)
        .mockResolvedValueOnce({ empty: false, docs: [{ id: 'as:usr_5', data: () => ({}) }] })
        .mockResolvedValueOnce({ exists: true, data: () => ({ allowViewerPreferences: true, ignoredUserIds: { 'twitch:77': { label: 'x', source: 'moderator' } } }) });
      const res = await request(app).get('/api/viewer/preferences/as:foo').set('Authorization', `Bearer ${viewerAltstream}`).expect(200);
      expect(res.body.ignoreStatus.tts).toBe(false);

      jest.clearAllMocks();
      mocked(db.collection).mockReturnValue(db);
      mocked(db.doc).mockReturnValue(db);
      mocked(db.where).mockReturnValue(db);
      mocked(db.limit).mockReturnValue(db);
      mocked(db.get)
        .mockResolvedValueOnce({ empty: false, docs: [{ id: 'as:usr_5', data: () => ({}) }] })
        .mockResolvedValueOnce({ exists: true, data: () => ({ ignoredUserIds: { 'altstream:77': { label: 'x', source: 'moderator' } } }) });
      const hit = await request(app).get('/api/viewer/preferences/as:foo').set('Authorization', `Bearer ${viewerAltstream}`).expect(200);
      expect(hit.body.ignoreStatus.tts).toBe(true);
    });
  });

  describe('channel lookup by name', () => {
    const bothDocs = {
      empty: false,
      docs: [
        { id: 'as:usr_5', data: () => ({ channelName: 'foo' }) },
        { id: '555', data: () => ({ channelName: 'foo', twitchUserId: '555' }) },
      ],
    };

    it('finds the Twitch channel for a Twitch viewer when two documents share the login', async () => {
      const viewer = tokenFor({ userId: '77', userLogin: 'viewer', displayName: 'Viewer' }, 'viewer');
      mocked(db.get).mockResolvedValueOnce(bothDocs).mockResolvedValueOnce({ exists: false });
      await request(app).get('/api/viewer/preferences/foo').set('Authorization', `Bearer ${viewer}`).expect(404);
      expect(mocked(db.where)).toHaveBeenCalledWith('channelName', '==', 'foo');
      expect(docIds()).toEqual(['555']);
    });

    it('finds the AltStream channel for an AltStream viewer, querying the bare login', async () => {
      const viewer = tokenFor({ userId: 'as:77', userLogin: 'viewer', displayName: 'Viewer', platform: 'altstream' }, 'viewer');
      mocked(db.get).mockResolvedValueOnce(bothDocs).mockResolvedValueOnce({ exists: false });
      await request(app).get('/api/viewer/preferences/as:foo').set('Authorization', `Bearer ${viewer}`).expect(404);
      expect(mocked(db.where)).toHaveBeenCalledWith('channelName', '==', 'foo');
      expect(docIds()).toEqual(['as:usr_5']);
    });

    it('does not pair a viewer with a channel on the other platform, and does not query', async () => {
      const twitchViewer = tokenFor({ userId: '77', userLogin: 'viewer', displayName: 'Viewer' }, 'viewer');
      const altViewer = tokenFor({ userId: 'as:77', userLogin: 'viewer', displayName: 'Viewer', platform: 'altstream' }, 'viewer');
      const a = await request(app).get('/api/viewer/preferences/as:foo').set('Authorization', `Bearer ${twitchViewer}`).expect(404);
      const b = await request(app).get('/api/viewer/preferences/foo').set('Authorization', `Bearer ${altViewer}`).expect(404);
      expect(a.body.code).toBe('channel_not_found');
      expect(b.body.code).toBe('channel_not_found');
      expect(db.where).not.toHaveBeenCalled();
    });

    it('is not found when only the other platform has a document of that name', async () => {
      const viewer = tokenFor({ userId: '77', userLogin: 'viewer', displayName: 'Viewer' }, 'viewer');
      mocked(db.get).mockResolvedValueOnce({ empty: false, docs: [bothDocs.docs[0]] });
      const res = await request(app).get('/api/viewer/preferences/foo').set('Authorization', `Bearer ${viewer}`).expect(404);
      expect(res.body.code).toBe('channel_not_found');
    });
  });

  describe('viewer preference documents', () => {
    it('never uses the same document for an AltStream viewer and a Twitch viewer with the same raw id', async () => {
      const twitchViewer = tokenFor({ userId: '77', userLogin: 'viewer', displayName: 'Viewer' }, 'viewer');
      const altViewer = tokenFor({ userId: 'as:77', userLogin: 'viewer', displayName: 'Viewer', platform: 'altstream' }, 'viewer');

      await request(app).put('/api/viewer/preferences').set('Authorization', `Bearer ${twitchViewer}`).send({ pitch: 1 }).expect(200);
      await request(app).put('/api/viewer/preferences').set('Authorization', `Bearer ${altViewer}`).send({ pitch: 1 }).expect(200);
      await request(app).put('/api/viewer/opt-out').set('Authorization', `Bearer ${altViewer}`).send({ optedOut: true }).expect(200);

      const calls = mocked(db.doc).mock.calls.map((c: any[]) => c[0]);
      expect(calls).toEqual(['77', 'as:77', 'as:77']);
      expect(new Set(collections())).toEqual(new Set(['ttsUserPreferences']));
    });

    it('reads the preferences of an AltStream viewer from the as: document', async () => {
      const altViewer = tokenFor({ userId: 'as:77', userLogin: 'viewer', displayName: 'Viewer', platform: 'altstream' }, 'viewer');
      await request(app).get('/api/viewer/preferences').set('Authorization', `Bearer ${altViewer}`).expect(200);
      expect(mockLoadGlobalUserPreferences).toHaveBeenCalledWith('as:77');
    });
  });

  describe('routes that need Twitch', () => {
    const refused = (res: request.Response) => {
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ success: false, code: 'platform_unsupported' });
      expect(res.body.params).toMatchObject({ platform: 'altstream', platformName: 'AltStream' });
    };

    afterEach(() => {
      // None of these may reach Twitch or Firestore for an AltStream session.
      expect(mockGetValidTwitchTokenForUser).not.toHaveBeenCalled();
      expect(db.get).not.toHaveBeenCalled();
      expect(db.set).not.toHaveBeenCalled();
    });

    it('GET /api/tts/user-voice/:username', async () => {
      refused(await request(app).get('/api/tts/user-voice/someone').set('Authorization', `Bearer ${altstreamToken}`));
      expect(mockGetUserIdFromUsername).not.toHaveBeenCalled();
    });
  });

  describe('routes that need Twitch still run for a Twitch session', () => {
    it('GET /api/rewards/all goes on to Twitch', async () => {
      mockGetValidTwitchTokenForUser.mockRejectedValue(new Error('no token'));
      const res = await request(app).get('/api/rewards/all').set('Authorization', `Bearer ${twitchToken}`);
      expect(res.body.code).not.toBe('platform_unsupported');
      expect(mockGetValidTwitchTokenForUser).toHaveBeenCalledWith('4242', expect.anything());
    });

    it('POST /api/bot/add goes on to Twitch', async () => {
      mockGetValidTwitchTokenForUser.mockRejectedValue(new Error('no token'));
      const res = await request(app).post('/api/bot/add').set('Authorization', `Bearer ${twitchToken}`);
      expect(res.body.code).not.toBe('platform_unsupported');
      expect(mockGetValidTwitchTokenForUser).toHaveBeenCalled();
    });
  });

  describe('routes that touch only Firestore work for either platform', () => {
    it('GET /api/rewards/tts returns the stored config for AltStream and skips the Twitch lookup', async () => {
      mocked(db.get).mockResolvedValue({ exists: true, data: () => ({ channelPoints: { enabled: true, rewardId: 'r1' } }) });
      const res = await request(app).get('/api/rewards/tts').set('Authorization', `Bearer ${altstreamToken}`).expect(200);
      expect(res.body.channelPoints).toMatchObject({ rewardId: 'r1' });
      expect(res.body.twitchStatus).toBeNull();
      expect(mockGetValidTwitchTokenForUser).not.toHaveBeenCalled();
      expect(docIds()).toEqual(['as:usr_77']);
    });

    it('POST /api/bot/remove deactivates the as: document', async () => {
      const res = await request(app).post('/api/bot/remove').set('Authorization', `Bearer ${altstreamToken}`).expect(200);
      expect(res.body.channelName).toBe('as:foo');
      expect(docIds()).toEqual(['as:usr_77']);
      expect(collections()).toEqual(['managedChannels']);
    });

    it('GET /api/bot/status reads the as: document and reports the as: channel name', async () => {
      // 1: credential check (users/as:usr_77/private/altstream), 2: managedChannels doc
      mocked(db.get)
        .mockResolvedValueOnce({ exists: true, data: () => ({ botToken: 'as_bot_x' }) })
        .mockResolvedValueOnce({ exists: true, data: () => ({ isActive: true, channelName: 'foo' }) });
      const res = await request(app).get('/api/bot/status').set('Authorization', `Bearer ${altstreamToken}`).expect(200);
      expect(res.body).toMatchObject({ success: true, isActive: true, platform: 'altstream', channelName: 'as:foo' });
      expect(mockGetValidTwitchTokenForUser).not.toHaveBeenCalled();
    });
  });

  describe('OBS token routes', () => {
    it('does not ask Twitch for an AltStream session, and builds channel=as%3A<login>', async () => {
      mocked(db.get)
        .mockResolvedValueOnce({ exists: true, data: () => ({ botToken: 'as_bot_x' }) })
        .mockResolvedValueOnce({ exists: true, data: () => ({ obsSocketToken: 'tok123' }) });
      const res = await request(app).get('/api/obs/getToken').set('Authorization', `Bearer ${altstreamToken}`).expect(200);
      expect(mockGetValidTwitchTokenForUser).not.toHaveBeenCalled();
      expect(res.body.browserSourceUrl).toContain('/?channel=as%3Afoo&token=tok123');
    });

    it('answers a stored-token-less AltStream channel with a re-auth error, not a Twitch one', async () => {
      mocked(db.get).mockResolvedValueOnce({ exists: false, data: () => undefined });
      const res = await request(app).post('/api/obs/generateToken').set('Authorization', `Bearer ${altstreamToken}`).expect(403);
      expect(res.body.code).toBe('platform_reauth_required');
      expect(res.body.needsReAuth).toBe(true);
      expect(db.set).not.toHaveBeenCalled();
    });

    it('keeps the Twitch URL and the Twitch check as they were', async () => {
      mockGetValidTwitchTokenForUser.mockResolvedValue('twitch-access');
      mocked(db.get).mockResolvedValueOnce({ exists: true, data: () => ({ obsSocketToken: 'tok123' }) });
      const res = await request(app).get('/api/obs/getToken').set('Authorization', `Bearer ${twitchToken}`).expect(200);
      expect(mockGetValidTwitchTokenForUser).toHaveBeenCalledWith('4242', expect.anything());
      expect(res.body.browserSourceUrl).toContain('/?channel=foo&token=tok123');
    });

    it('keeps the Twitch re-auth error for a Twitch session', async () => {
      mockGetValidTwitchTokenForUser.mockRejectedValue(new Error('User needs to re-authenticate with Twitch.'));
      const res = await request(app).get('/api/obs/getToken').set('Authorization', `Bearer ${twitchToken}`).expect(403);
      expect(res.body.code).toBe('twitch_reauth_required');
    });
  });

  describe('auth status', () => {
    it('reports platform and capabilities for Twitch', async () => {
      mockGetValidTwitchTokenForUser.mockResolvedValue('x');
      mocked(db.get).mockResolvedValue({ exists: true, data: () => ({}) });
      const res = await request(app).get('/api/auth/status').set('Authorization', `Bearer ${twitchToken}`).expect(200);
      expect(res.body.platform).toBe('twitch');
      expect(res.body.capabilities).toMatchObject({ cheers: true, rewardCreate: true, subscribers: true });
      expect(res.body.twitchTokenStatus).toBe('valid');
    });

    it('reports platform, capabilities and credential status for AltStream, with no Twitch token claim', async () => {
      mocked(db.get)
        .mockResolvedValueOnce({ exists: true, data: () => ({}) })
        .mockResolvedValueOnce({ exists: true, data: () => ({ botToken: 'as_bot_x' }) });
      const res = await request(app).get('/api/auth/status').set('Authorization', `Bearer ${altstreamToken}`).expect(200);
      expect(res.body.platform).toBe('altstream');
      expect(res.body.capabilities).toMatchObject({ cheers: false, rewardCreate: false, subscribers: true });
      expect(res.body.credentialStatus).toBe('valid');
      expect(res.body.twitchTokenStatus).toBe('not_applicable');
      expect(res.body.needsTwitchReAuth).toBe(false);
      expect(res.body.user.platform).toBe('altstream');
    });
  });
});
