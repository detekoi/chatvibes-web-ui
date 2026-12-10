/**
 * Integration tests for settings endpoint
 */

import { describe, it, expect, beforeAll, beforeEach, jest } from '@jest/globals';

jest.mock('../../services/firestore', () => {
  const mockDbInstance: any = {
    collection: jest.fn(),
    doc: jest.fn(),
    get: jest.fn(),
    set: jest.fn(),
    update: jest.fn(),
  };
  mockDbInstance.collection.mockReturnValue(mockDbInstance);
  mockDbInstance.doc.mockReturnValue(mockDbInstance);

  // Segments are kept as an array so assertions can inspect them; the real
  // FieldPath treats them literally, which is the whole point of using it.
  class MockFieldPath {
    segments: string[];
    constructor(...segments: string[]) {
      this.segments = segments;
    }
  }

  return {
    db: mockDbInstance,
    COLLECTIONS: {
      TTS_CHANNEL_CONFIGS: 'ttsChannelConfigs',
      TTS_SPOTLIGHT_LOG: 'ttsSpotlightLog',
    },
    FieldValue: {
      arrayUnion: jest.fn((val: any) => ({ type: 'arrayUnion', value: val })),
      arrayRemove: jest.fn((val: any) => ({ type: 'arrayRemove', value: val })),
      delete: jest.fn(() => ({ type: 'delete' })),
    },
    FieldPath: MockFieldPath,
  };
});

// The ignore list keys on immutable Twitch user IDs, so adding an entry resolves
// the typed name through Helix first. Mocked here so the tests stay offline.
const mockGetUserByUsername = jest.fn<any>();
jest.mock('../../services/twitch', () => ({
  getUserByUsername: mockGetUserByUsername,
}));

import request from 'supertest';
import { createTestApp } from './appHelper';
import { createTestToken } from './testHelpers';
import { db, FieldValue } from '../../services/firestore';
import { loadLegacyVoiceMap } from '../../services/voices';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The synced MiniMax map is optional, so the tests bring their own.
const legacyMapFile = join(mkdtempSync(join(tmpdir(), 'voice-map-')), 'map.json');
writeFileSync(legacyMapFile, JSON.stringify({
  'Friendly_Person': { voice: 'puck', style: 'warm and friendly' },
  'Chinese (Mandarin)_News_Anchor': { voice: 'kore', languageCode: 'cmn-CN' },
}));

describe('Settings API Integration Tests (Mocked Firestore)', () => {
  let app: any;
  let authToken: string;
  const channelName = 'testchannel';
  const testUser = {
    userId: 'user-123',
    userLogin: channelName,
    displayName: 'TestChannel',
  };

  beforeAll(async () => {
    app = await createTestApp();
    authToken = createTestToken(testUser);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    loadLegacyVoiceMap([legacyMapFile]);
    ((db as any).collection as any).mockReturnValue(db);
    ((db as any).doc as any).mockReturnValue(db);
    (FieldValue.arrayUnion as any).mockImplementation((val: any) => ({ type: 'arrayUnion', value: val }));
    (FieldValue.arrayRemove as any).mockImplementation((val: any) => ({ type: 'arrayRemove', value: val }));
    (FieldValue.delete as any).mockImplementation(() => ({ type: 'delete' }));
  });

  describe('GET /api/tts/settings/channel/:channelName', () => {
    it('should return 401 without authentication', async () => {
      await request(app)
        .get(`/api/tts/settings/channel/${channelName}`)
        .expect(401);
    });

    it('should return 403 if userLogin does not match channelName', async () => {
      const wrongToken = createTestToken({
        userId: 'user-456',
        userLogin: 'differentchannel',
      });

      await request(app)
        .get(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${wrongToken}`)
        .expect(403);
    });

    it('should fetch settings successfully (happy path)', async () => {
      const mockSettings = { voiceId: 'puck', speed: 1.1, style: 'like a pirate', disabledSoundTags: ['laugh'] };
      ((db as any).get as any).mockResolvedValueOnce({
        exists: true,
        data: () => mockSettings,
      });

      const response = await request(app)
        .get(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .expect(200);

      expect(response.body).toEqual({ settings: mockSettings });
      expect(db.collection).toHaveBeenCalledWith('ttsChannelConfigs');
      expect(db.doc).toHaveBeenCalledWith(testUser.userId);
    });

    it('should return empty settings if document does not exist', async () => {
      ((db as any).get as any).mockResolvedValueOnce({
        exists: false,
      });

      const response = await request(app)
        .get(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .expect(200);

      expect(response.body).toEqual({ settings: { style: '', disabledSoundTags: [] } });
    });

    it('should add style and disabledSoundTags when the document has neither', async () => {
      ((db as any).get as any).mockResolvedValueOnce({
        exists: true,
        data: () => ({ voiceId: 'puck' }),
      });

      const response = await request(app)
        .get(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .expect(200);

      expect(response.body).toEqual({ settings: { voiceId: 'puck', style: '', disabledSoundTags: [] } });
    });

    it('should not return the retired englishNormalization setting', async () => {
      ((db as any).get as any).mockResolvedValueOnce({
        exists: true,
        data: () => ({ voiceId: 'puck', englishNormalization: true }),
      });

      const response = await request(app)
        .get(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .expect(200);

      expect(response.body.settings).not.toHaveProperty('englishNormalization');
    });
  });

  describe('PUT /api/tts/settings/channel/:channelName', () => {
    it('should return 401 without authentication', async () => {
      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .send({ key: 'voiceId', value: 'puck' })
        .expect(401);
    });

    it('should return 400 when key is missing', async () => {
      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ value: 'puck' })
        .expect(400);
    });

    it('should atomically update setting (happy path)', async () => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      const response = await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'voiceId', value: 'puck' })
        .expect(200);

      expect(response.body).toEqual({ success: true, message: 'Setting updated' });
      expect(db.collection).toHaveBeenCalledWith('ttsChannelConfigs');
      expect(db.doc).toHaveBeenCalledWith(testUser.userId);
      // voiceStyle belongs to the voice that was stored before, so it is reset.
      expect((db as any).set).toHaveBeenCalledWith({ voiceId: 'puck', voiceStyle: '', voiceLanguage: '' }, { merge: true });
    });

    it.each([
      ['a regional Gemini voice', 'ar-001-advisor-1', 'ar-001-advisor-1'],
      ['a Gemini voice in another letter case', 'Puck', 'puck'],
      ['a MiniMax voice of the mapping', 'Friendly_Person', 'Friendly_Person'],
    ])('should accept %s as voiceId', async (_label, value, stored) => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'voiceId', value })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith({ voiceId: stored, voiceStyle: '', voiceLanguage: '' }, { merge: true });
    });

    it.each([
      ['voiceId', { key: 'voiceId', value: 'Friendly_Person' }],
      ['a per-voice volume', { key: 'voiceVolumes.Friendly_Person', value: 2 }],
    ])('should reject a MiniMax ID for %s when the mapping is missing', async (_label, body) => {
      loadLegacyVoiceMap([join(tmpdir(), 'no-such-voice-map.json')]);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send(body)
        .expect(400);

      expect((db as any).set).not.toHaveBeenCalled();
    });

    it('should accept the retired englishNormalization setting without writing', async () => {
      const response = await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'englishNormalization', value: true })
        .expect(200);

      expect(response.body.success).toBe(true);
      expect((db as any).set).not.toHaveBeenCalled();
    });

    it.each([
      ['an unknown key', { key: 'notASetting', value: true }],
      ['a boolean setting given a string', { key: 'engineEnabled', value: 'yes' }],
      ['an out-of-range speed', { key: 'speed', value: 99 }],
      ['an unknown emote mode', { key: 'emoteMode', value: 'shout' }],
      ['an unknown TTS mode', { key: 'mode', value: 'bogus' }],
      ['a Spotlight card flag that is not a boolean', { key: 'spotlightCard', value: 'yes' }],
      ['Spotlight guidance that is not a string', { key: 'spotlightGuidance', value: 5 }],
      ['a negative bits minimum', { key: 'bitsMinimumAmount', value: -1 }],
      ['a character limit below the range', { key: 'maxMessageLength', value: 19 }],
      ['a character limit above the range', { key: 'maxMessageLength', value: 501 }],
      ['a character limit that is not a whole number', { key: 'maxMessageLength', value: 99.5 }],
      ['a character limit that is text', { key: 'maxMessageLength', value: '150' }],
      ['an unknown voice', { key: 'voiceId', value: 'Not_A_Real_Voice' }],
      ['a volume for an unknown voice', { key: 'voiceVolumes.Not_A_Real_Voice', value: 2 }],
      ['a volume above the maximum', { key: 'voiceVolumes.puck', value: 2.1 }],
      ['a style that is not a string', { key: 'style', value: 5 }],
      ['sound tags that are not a list', { key: 'disabledSoundTags', value: 'laugh' }],
      ['a sound tag that is not a string', { key: 'disabledSoundTags', value: [1] }],
      ['a key that is not a string', { key: { voiceId: 1 }, value: 'puck' }],
    ])('should reject %s without writing', async (_label, body) => {
      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send(body)
        .expect(400);

      expect((db as any).set).not.toHaveBeenCalled();
    });

    it.each([
      ['auto', 'languageBoost', 'auto'],
      ['the dashboard\'s "Automatic" alias', 'languageBoost', 'Automatic'],
      ['the highlighted_only mode', 'mode', 'highlighted_only'],
      ['the spotlight mode', 'mode', 'spotlight'],
      ['the Spotlight card turned on', 'spotlightCard', true],
      ['the Spotlight card turned off', 'spotlightCard', false],
    ])('should accept %s', async (_label, key, value) => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key, value })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith({ [key]: value }, { merge: true });
    });

    // The emotion is a setting of the old provider. A cached page can still send one.
    it.each([['happy', 'happy and cheerful'], ['auto', ''], ['neutral', '']])('should write the emotion %s as the style %p', async (value, style) => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'emotion', value })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith({ style, emotion: { type: 'delete' } }, { merge: true });
    });

    it.each([
      ['a plain style', 'like a tired pirate', 'like a tired pirate'],
      ['an empty style, which clears it', '', ''],
      ['a style with markup and line breaks', '  <b>calm</b>\n{slow}  ', 'b calm /b slow'],
      ['a style of the maximum length', 'a'.repeat(120), 'a'.repeat(120)],
    ])('should store %s and remove the emotion', async (_label, value, stored) => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'style', value })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith({ style: stored, emotion: { type: 'delete' } }, { merge: true });
    });

    it('should reject a style that is too long with its own code', async () => {
      const response = await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'style', value: 'a'.repeat(121) })
        .expect(400);

      expect(response.body).toMatchObject({ success: false, code: 'style_too_long', params: { key: 'style', max: 120 } });
      expect((db as any).set).not.toHaveBeenCalled();
    });

    it.each([
      ['plain guidance', 'Prefer questions about the game. Skip backseating.', 'Prefer questions about the game. Skip backseating.'],
      ['empty guidance, which clears it', '', ''],
      ['guidance of the maximum length', 'a'.repeat(300), 'a'.repeat(300)],
      ['guidance with spaces and line breaks around it', '  Funny\nmessages  ', 'Funny messages'],
      ['guidance that is 300 characters after the trim', ' ' + 'a'.repeat(300) + ' ', 'a'.repeat(300)],
    ])('should store %s as spotlightGuidance', async (_label, value, stored) => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'spotlightGuidance', value })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith({ spotlightGuidance: stored }, { merge: true });
    });

    it.each([20, 150, 500])('should store the character limit %i', async (value) => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'maxMessageLength', value })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith({ maxMessageLength: value }, { merge: true });
    });

    it('should remove the character limit when the value is null', async () => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'maxMessageLength', value: null })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith({ maxMessageLength: { type: 'delete' } }, { merge: true });
    });

    it('should reject a character limit out of range with its own code and the range', async () => {
      const response = await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'maxMessageLength', value: 5 })
        .expect(400);

      expect(response.body).toMatchObject({
        success: false,
        code: 'message_length_invalid',
        params: { key: 'maxMessageLength', min: 20, max: 500 },
      });
    });

    it('should reject guidance that is too long with its own code', async () => {
      const response = await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'spotlightGuidance', value: 'a'.repeat(301) })
        .expect(400);

      expect(response.body).toMatchObject({
        success: false,
        code: 'spotlight_guidance_too_long',
        params: { key: 'spotlightGuidance', max: 300 },
      });
      expect((db as any).set).not.toHaveBeenCalled();
    });

    it('should store sound tags without duplicates, in catalog order', async () => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'disabledSoundTags', value: ['scream', 'Laugh', 'long pause', 'laugh', 'cough'] })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith(
        { disabledSoundTags: ['cough', 'laugh', 'scream', 'long pause'] },
        { merge: true }
      );
    });

    it('should store an empty sound tag list', async () => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'disabledSoundTags', value: [] })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith({ disabledSoundTags: [] }, { merge: true });
    });

    it.each([
      ['an unknown name', 'burp'],
      // Only canonical names are stored. "laughs" is a spelling the bot reads.
      ['a variant spelling', 'laughs'],
    ])('should reject %s as a sound tag with its own code', async (_label, tag) => {
      const response = await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'disabledSoundTags', value: ['laugh', tag] })
        .expect(400);

      expect(response.body).toMatchObject({ success: false, code: 'sound_tag_unknown', params: { key: 'disabledSoundTags', tag } });
      expect((db as any).set).not.toHaveBeenCalled();
    });

    it('should write a per-voice volume as a nested map, not a dotted field', async () => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'voiceVolumes.puck', value: 1.5 })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith(
        { voiceVolumes: { puck: 1.5 } },
        { merge: true }
      );
    });

    // Voice IDs are not plain identifiers: Gemini IDs contain hyphens, and the
    // MiniMax IDs of the mapping contain spaces and parentheses.
    it.each([
      'ar-001-advisor-1',
      'Chinese (Mandarin)_News_Anchor',
    ])('should accept a volume for voice %s', async (voiceId) => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: `voiceVolumes.${voiceId}`, value: 1.5 })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith(
        { voiceVolumes: { [voiceId]: 1.5 } },
        { merge: true }
      );
    });
    // A volume can be stored under an ID that is no voice any more. The dashboard
    // lists it with a Reset button, so the reset must not be refused.
    it('should accept a reset to 1 for a stored ID that is not a voice', async () => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'voiceVolumes.Not_A_Real_Voice', value: 1 })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith(
        { voiceVolumes: { 'Not_A_Real_Voice': 1 } },
        { merge: true }
      );
    });

    it.each(['', '__name__', 'a/b', 'x'.repeat(200)])('should refuse a reset for the ID %p', async (voiceId) => {
      await request(app)
        .put(`/api/tts/settings/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: `voiceVolumes.${voiceId}`, value: 1 })
        .expect(400);
    });
  });

  describe('POST /api/tts/ignore/channel/:channelName', () => {
    it('should return 401 without authentication', async () => {
      await request(app)
        .post(`/api/tts/ignore/channel/${channelName}`)
        .send({ username: 'spammer' })
        .expect(401);
    });

    it('should return 400 if username is missing', async () => {
      await request(app)
        .post(`/api/tts/ignore/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({})
        .expect(400);
    });

    it('should store the resolved user ID, not the typed name (happy path)', async () => {
      mockGetUserByUsername.mockResolvedValueOnce({ id: '52343457', login: 'spammer', displayName: 'Spammer' });
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      const response = await request(app)
        .post(`/api/tts/ignore/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ username: 'Spammer' })
        .expect(200);

      expect(response.body).toEqual({
        success: true,
        message: 'User added to ignore list',
        entry: { key: 'twitch:52343457', label: 'Spammer' },
      });
      expect(db.collection).toHaveBeenCalledWith('ttsChannelConfigs');
      expect(db.doc).toHaveBeenCalledWith(testUser.userId);
      // A nested map, not a dotted key: set() would otherwise create a literal
      // field named "ignoredUserIds.twitch:52343457".
      expect((db as any).set).toHaveBeenCalledWith(
        {
          ignoredUserIds: {
            'twitch:52343457': expect.objectContaining({
              label: 'Spammer',
              // Added by the broadcaster, so the target cannot lift it from the
              // viewer settings page.
              source: 'moderator',
              by: `twitch:${testUser.userId}`,
            }),
          },
        },
        { merge: true }
      );
    });

    it('should write every provenance field, so a merge cannot inherit a stale source', async () => {
      // set() with merge:true deep-merges into the entry object too. A partial
      // write over someone's existing self-opt-out would leave it marked self,
      // and the viewer could clear the moderator's mute a moment later.
      mockGetUserByUsername.mockResolvedValueOnce({ id: '52343457', login: 'spammer', displayName: 'Spammer' });
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .post(`/api/tts/ignore/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ username: 'spammer' })
        .expect(200);

      const [payload] = ((db as any).set as any).mock.calls[0];
      const entry = payload.ignoredUserIds['twitch:52343457'];
      expect(Object.keys(entry).sort()).toEqual(['at', 'by', 'label', 'source']);
      expect(Date.parse(entry.at)).not.toBeNaN();
    });

    it('should strip a leading @ before resolving', async () => {
      mockGetUserByUsername.mockResolvedValueOnce({ id: '1', login: 'spammer', displayName: 'Spammer' });
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .post(`/api/tts/ignore/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ username: '@Spammer' })
        .expect(200);

      expect(mockGetUserByUsername).toHaveBeenCalledWith('spammer', expect.anything());
    });

    it('should reject a name that resolves to no Twitch account', async () => {
      // Storing it anyway would leave an entry in the list that can never match.
      mockGetUserByUsername.mockResolvedValueOnce(null);

      await request(app)
        .post(`/api/tts/ignore/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ username: 'nosuchaccount' })
        .expect(404);

      expect((db as any).set).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /api/tts/ignore/channel/:channelName', () => {
    it('should return 401 without authentication', async () => {
      await request(app)
        .delete(`/api/tts/ignore/channel/${channelName}`)
        .send({ key: 'twitch:52343457' })
        .expect(401);
    });

    it('should delete the entry by key via a FieldPath', async () => {
      ((db as any).update as any).mockResolvedValueOnce({} as any);

      const response = await request(app)
        .delete(`/api/tts/ignore/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'twitch:52343457' })
        .expect(200);

      expect(response.body).toEqual({ success: true, message: 'User removed from ignore list' });
      expect(db.collection).toHaveBeenCalledWith('ttsChannelConfigs');
      expect(db.doc).toHaveBeenCalledWith(testUser.userId);

      // The colon in the key is why this must not be a dotted string path.
      const [path, sentinel] = ((db as any).update as any).mock.calls[0];
      expect(path.segments).toEqual(['ignoredUserIds', 'twitch:52343457']);
      expect(sentinel).toEqual({ type: 'delete' });
    });

    it('should require a key', async () => {
      await request(app)
        .delete(`/api/tts/ignore/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ username: 'Spammer' })
        .expect(400);
    });

    it('should report success when the entry is already gone', async () => {
      // NOT_FOUND means the desired end state already holds.
      ((db as any).update as any).mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 5 }));

      await request(app)
        .delete(`/api/tts/ignore/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ key: 'twitch:nobody' })
        .expect(200);
    });
  });

  describe('POST /api/tts/banned-words/channel/:channelName', () => {
    it('should return 401 without authentication', async () => {
      await request(app)
        .post(`/api/tts/banned-words/channel/${channelName}`)
        .send({ word: 'badword' })
        .expect(401);
    });

    it('should atomically add word to banned list (happy path)', async () => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      const response = await request(app)
        .post(`/api/tts/banned-words/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ word: ' BadWord ' })
        .expect(200);

      expect(response.body).toEqual({ success: true, message: 'Word added to banned list' });
      expect(db.collection).toHaveBeenCalledWith('ttsChannelConfigs');
      expect(db.doc).toHaveBeenCalledWith(testUser.userId);
      expect(FieldValue.arrayUnion).toHaveBeenCalledWith('badword');
      expect((db as any).set).toHaveBeenCalledWith(
        { bannedWords: { type: 'arrayUnion', value: 'badword' } },
        { merge: true }
      );
    });
  });

  describe('DELETE /api/tts/banned-words/channel/:channelName', () => {
    it('should return 401 without authentication', async () => {
      await request(app)
        .delete(`/api/tts/banned-words/channel/${channelName}`)
        .send({ word: 'badword' })
        .expect(401);
    });

    it('should atomically remove word from banned list (happy path)', async () => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      const response = await request(app)
        .delete(`/api/tts/banned-words/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ word: ' BadWord ' })
        .expect(200);

      expect(response.body).toEqual({ success: true, message: 'Word removed from banned list' });
      expect(db.collection).toHaveBeenCalledWith('ttsChannelConfigs');
      expect(db.doc).toHaveBeenCalledWith(testUser.userId);
      expect(FieldValue.arrayRemove).toHaveBeenCalledWith('badword');
      expect((db as any).set).toHaveBeenCalledWith(
        { bannedWords: { type: 'arrayRemove', value: 'badword' } },
        { merge: true }
      );
    });
  });

  describe('PUT /api/tts/settings/channel/:channelName (new toggles)', () => {
    it.each(['profanityFilterEnabled', 'pronunciationEnabled'])(
      'should accept a boolean for %s',
      async (key) => {
        ((db as any).set as any).mockResolvedValueOnce({} as any);

        await request(app)
          .put(`/api/tts/settings/channel/${channelName}`)
          .set('Authorization', `Bearer ${authToken}`)
          .send({ key, value: true })
          .expect(200);

        expect((db as any).set).toHaveBeenCalledWith({ [key]: true }, { merge: true });
      }
    );

    it.each(['profanityFilterEnabled', 'pronunciationEnabled'])(
      'should reject a non-boolean for %s',
      async (key) => {
        await request(app)
          .put(`/api/tts/settings/channel/${channelName}`)
          .set('Authorization', `Bearer ${authToken}`)
          .send({ key, value: 'yes' })
          .expect(400);
      }
    );
  });

  describe('POST /api/tts/pronunciations/channel/:channelName', () => {
    /** The read-before-write that enforces the entry cap. */
    const mockExisting = (pronunciations: Record<string, string> | null) => {
      ((db as any).get as any).mockResolvedValueOnce({
        exists: pronunciations !== null,
        data: () => ({ pronunciations }),
      } as any);
    };

    it('should return 401 without authentication', async () => {
      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .send({ match: 'lfg', say: 'lets go' })
        .expect(401);
    });

    it('should return 403 for a different channel', async () => {
      await request(app)
        .post('/api/tts/pronunciations/channel/someoneelse')
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'lfg', say: 'lets go' })
        .expect(403);
    });

    it('should store the entry as a nested map (happy path)', async () => {
      mockExisting({});
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      const response = await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: '  LFG  ', say: '  lets   go  ' })
        .expect(200);

      expect(response.body).toMatchObject({ success: true, match: 'lfg', say: 'lets go' });
      expect((db as any).set).toHaveBeenCalledWith(
        { pronunciations: { lfg: 'lets go' } },
        { merge: true }
      );
    });

    it('should reject a match containing a dot', async () => {
      // Firestore splits field paths on ".", so such a key would write to the
      // wrong nesting.
      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'a.b', say: 'ay bee' })
        .expect(400);
    });

    it('should reject the Firestore reserved prefix', async () => {
      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: '__proto', say: 'proto' })
        .expect(400);
    });

    it('should reject a missing match', async () => {
      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ say: 'lets go' })
        .expect(400);
    });

    it('should reject an empty say', async () => {
      // An empty value would let a message reduce to "", which the bot drops
      // instead of speaking.
      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'lfg', say: '   ' })
        .expect(400);
    });

    it('should reject an over-length match', async () => {
      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'x'.repeat(41), say: 'ex' })
        .expect(400);
    });

    it('should reject an over-length say', async () => {
      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'lfg', say: 'x'.repeat(121) })
        .expect(400);
    });

    it('should reject a say containing a link', async () => {
      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'site', say: 'go to example.com' })
        .expect(400);
    });

    it('should reject a new entry once the cap is reached', async () => {
      const full: Record<string, string> = {};
      for (let i = 0; i < 100; i++) full[`word${i}`] = 'thing';
      mockExisting(full);

      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'brandnew', say: 'brand new' })
        .expect(400);

      expect((db as any).set).not.toHaveBeenCalled();
    });

    it('should still allow updating an existing entry at the cap', async () => {
      const full: Record<string, string> = {};
      for (let i = 0; i < 100; i++) full[`word${i}`] = 'thing';
      mockExisting(full);
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'word5', say: 'updated' })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith(
        { pronunciations: { word5: 'updated' } },
        { merge: true }
      );
    });

    it('should not let "constructor" slip past the cap', async () => {
      // It is a legal match key and an Object.prototype member, so an `in`
      // check would report it as already present and skip the cap.
      const full: Record<string, string> = {};
      for (let i = 0; i < 100; i++) full[`word${i}`] = 'thing';
      mockExisting(full);

      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'constructor', say: 'con struct or' })
        .expect(400);

      expect((db as any).set).not.toHaveBeenCalled();
    });

    it('should accept "constructor" as an ordinary entry under the cap', async () => {
      mockExisting({});
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'constructor', say: 'con struct or' })
        .expect(200);

      expect((db as any).set).toHaveBeenCalledWith(
        { pronunciations: { constructor: 'con struct or' } },
        { merge: true }
      );
    });

    it('should handle a channel with no pronunciations field yet', async () => {
      mockExisting(null);
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      await request(app)
        .post(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'lfg', say: 'lets go' })
        .expect(200);
    });
  });

  describe('DELETE /api/tts/pronunciations/channel/:channelName', () => {
    it('should return 401 without authentication', async () => {
      await request(app)
        .delete(`/api/tts/pronunciations/channel/${channelName}`)
        .send({ match: 'lfg' })
        .expect(401);
    });

    it('should delete via a FieldPath, not a dotted string', async () => {
      ((db as any).update as any).mockResolvedValueOnce({} as any);

      await request(app)
        .delete(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: ' LFG ' })
        .expect(200);

      const [path, sentinel] = ((db as any).update as any).mock.calls[0];
      expect(path.segments).toEqual(['pronunciations', 'lfg']);
      expect(sentinel).toEqual({ type: 'delete' });
    });

    it('should handle a key containing a space or hyphen', async () => {
      ((db as any).update as any).mockResolvedValueOnce({} as any);

      await request(app)
        .delete(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'e-girl gamer' })
        .expect(200);

      const [path] = ((db as any).update as any).mock.calls[0];
      expect(path.segments).toEqual(['pronunciations', 'e-girl gamer']);
    });

    it('should reject a missing match', async () => {
      await request(app)
        .delete(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({})
        .expect(400);
    });

    it('should report success when the entry is already gone', async () => {
      // NOT_FOUND means the desired end state already holds.
      const notFound: any = new Error('NOT_FOUND');
      notFound.code = 5;
      ((db as any).update as any).mockRejectedValueOnce(notFound);

      const response = await request(app)
        .delete(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'nothinghere' })
        .expect(200);

      expect(response.body).toEqual({ success: true, message: 'Pronunciation removed' });
    });

    it('should return 500 on an unexpected Firestore error', async () => {
      ((db as any).update as any).mockRejectedValueOnce(new Error('boom'));

      await request(app)
        .delete(`/api/tts/pronunciations/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ match: 'lfg' })
        .expect(500);
    });
  });
  describe('POST /api/tts/muted-rewards/channel/:channelName', () => {
    it('should return 401 without authentication', async () => {
      await request(app)
        .post(`/api/tts/muted-rewards/channel/${channelName}`)
        .send({ rewardId: 'abc-123', title: 'Air Horn' })
        .expect(401);
    });

    it('should reject a missing or malformed reward ID and a missing title', async () => {
      await request(app)
        .post(`/api/tts/muted-rewards/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ title: 'Air Horn' })
        .expect(400);
      await request(app)
        .post(`/api/tts/muted-rewards/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ rewardId: 'not a uuid!', title: 'Air Horn' })
        .expect(400);
      await request(app)
        .post(`/api/tts/muted-rewards/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ rewardId: 'abc-123', title: '   ' })
        .expect(400);
      expect((db as any).set).not.toHaveBeenCalled();
    });

    it('should write the full entry as a nested map keyed by reward ID', async () => {
      ((db as any).set as any).mockResolvedValueOnce({} as any);

      const response = await request(app)
        .post(`/api/tts/muted-rewards/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ rewardId: '92af127c-7326-4483-a52b-b0da0be61c01', title: ' Air Horn ' })
        .expect(200);

      expect(response.body).toEqual({
        success: true,
        message: 'Reward muted',
        entry: { rewardId: '92af127c-7326-4483-a52b-b0da0be61c01', title: 'Air Horn' },
      });
      expect(db.doc).toHaveBeenCalledWith(testUser.userId);
      // A nested map, not a dotted key, and every field present so merge:true
      // cannot inherit a stale one.
      const [payload, options] = ((db as any).set as any).mock.calls[0];
      expect(options).toEqual({ merge: true });
      const entry = payload.mutedRewardIds['92af127c-7326-4483-a52b-b0da0be61c01'];
      expect(Object.keys(entry).sort()).toEqual(['at', 'by', 'title']);
      expect(entry.title).toBe('Air Horn');
      expect(entry.by).toBe(`twitch:${testUser.userId}`);
      expect(Date.parse(entry.at)).not.toBeNaN();
    });
  });

  describe('DELETE /api/tts/muted-rewards/channel/:channelName', () => {
    it('should return 400 without a reward ID', async () => {
      await request(app)
        .delete(`/api/tts/muted-rewards/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({})
        .expect(400);
    });

    it('should delete the one key through a FieldPath', async () => {
      ((db as any).update as any).mockResolvedValueOnce({} as any);

      await request(app)
        .delete(`/api/tts/muted-rewards/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ rewardId: '92af127c-7326-4483-a52b-b0da0be61c01' })
        .expect(200);

      const [fieldPath, value] = ((db as any).update as any).mock.calls[0];
      expect(fieldPath.segments).toEqual(['mutedRewardIds', '92af127c-7326-4483-a52b-b0da0be61c01']);
      expect(value).toEqual({ type: 'delete' });
      expect(FieldValue.delete).toHaveBeenCalled();
    });

    it('should treat an entry that is already gone as success', async () => {
      ((db as any).update as any).mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 5 }));

      await request(app)
        .delete(`/api/tts/muted-rewards/channel/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .send({ rewardId: '92af127c-7326-4483-a52b-b0da0be61c01' })
        .expect(200);
    });
  });
  describe('GET /api/tts/spotlight/picks/:channelName', () => {
    const pick = (n: number, extra: Record<string, unknown> = {}) => ({
      user: `viewer${n}`,
      userId: `id-${n}`,
      text: `message ${n}`,
      reason: `reason ${n}`,
      at: 1_700_000_000_000 + n,
      ...extra,
    });

    it('should return 401 without authentication', async () => {
      await request(app)
        .get(`/api/tts/spotlight/picks/${channelName}`)
        .expect(401);
    });

    it('should return 403 if userLogin does not match channelName', async () => {
      const wrongToken = createTestToken({ userId: 'user-456', userLogin: 'differentchannel' });

      await request(app)
        .get(`/api/tts/spotlight/picks/${channelName}`)
        .set('Authorization', `Bearer ${wrongToken}`)
        .expect(403);

      expect((db as any).get).not.toHaveBeenCalled();
    });

    it('should return no picks when the log document does not exist', async () => {
      ((db as any).get as any).mockResolvedValueOnce({ exists: false });

      const response = await request(app)
        .get(`/api/tts/spotlight/picks/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .expect(200);

      expect(response.body).toEqual({ picks: [] });
      expect(db.collection).toHaveBeenCalledWith('ttsSpotlightLog');
      expect(db.doc).toHaveBeenCalledWith(testUser.userId);
    });

    it('should return no picks when the document has no picks list', async () => {
      ((db as any).get as any).mockResolvedValueOnce({ exists: true, data: () => ({ picks: 'broken' }) });

      const response = await request(app)
        .get(`/api/tts/spotlight/picks/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .expect(200);

      expect(response.body).toEqual({ picks: [] });
    });

    it('should return the picks newest first', async () => {
      ((db as any).get as any).mockResolvedValueOnce({
        exists: true,
        data: () => ({ picks: [pick(1), pick(2, { platform: 'youtube' }), pick(3, { userId: null })] }),
      });

      const response = await request(app)
        .get(`/api/tts/spotlight/picks/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .expect(200);

      expect(response.body.picks.map((p: any) => p.text)).toEqual(['message 3', 'message 2', 'message 1']);
      expect(response.body.picks[0].userId).toBeNull();
      expect(response.body.picks[1].platform).toBe('youtube');
      expect(response.body.picks[2]).not.toHaveProperty('platform');
    });

    it('should return at most 30 picks, keeping the newest', async () => {
      const picks = Array.from({ length: 35 }, (_unused, i) => pick(i + 1));
      ((db as any).get as any).mockResolvedValueOnce({ exists: true, data: () => ({ picks }) });

      const response = await request(app)
        .get(`/api/tts/spotlight/picks/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .expect(200);

      expect(response.body.picks).toHaveLength(30);
      expect(response.body.picks[0].text).toBe('message 35');
      expect(response.body.picks[29].text).toBe('message 6');
    });

    it('should pass only the known fields of each pick', async () => {
      ((db as any).get as any).mockResolvedValueOnce({
        exists: true,
        data: () => ({
          picks: [
            pick(1, { secret: 'x', token: 'y', platform: 'mastodon' }),
            'not an object',
            null,
            { user: 'nobody', at: 1 },
            { text: 'no time' },
          ],
        }),
      });

      const response = await request(app)
        .get(`/api/tts/spotlight/picks/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .expect(200);

      expect(response.body.picks).toEqual([
        { user: 'viewer1', userId: 'id-1', text: 'message 1', reason: 'reason 1', at: 1_700_000_000_001 },
      ]);
    });

    it('should return 500 when the read fails', async () => {
      ((db as any).get as any).mockRejectedValueOnce(new Error('firestore down'));

      const response = await request(app)
        .get(`/api/tts/spotlight/picks/${channelName}`)
        .set('Authorization', `Bearer ${authToken}`)
        .expect(500);

      expect(response.body).toMatchObject({ code: 'spotlight_picks_fetch_failed' });
    });
  });
});
