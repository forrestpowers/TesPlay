import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import express from 'express';
import ts from 'typescript';
import { createMediaService } from '../server/media.js';
import { createYouTubeResolver } from '../server/youtube.js';
import { createInnertubeService } from '../server/youtube-innertube.js';
import { needsToken, readSubtitles, subtitleTracks, timedTextToVtt } from '../server/youtube-subtitles.js';
import { parseSubtitles, activeCuesAt } from '../vendor/tesplayer/packages/player/dist/subtitles.js';

const id = 'eRsGyueVLvQ';
const address = (query, site = 'https://www.youtube.com') => `${site}/api/timedtext?v=${id}&expire=1798267033&signature=secret&${query}`;
const line = (start, length, text, more) => ({ tStartMs: start, dDurationMs: length, segs: [].concat(text).map(utf8 => ({ utf8 })), ...more });

test('a video lists the subtitles of its uploader and the automatic ones, each once, and only from YouTube', () => {
  const tracks = subtitleTracks([
    { url: address('lang=en&fmt=vtt&xosf=1'), name: ' English ' }, { url: address('lang=en&fmt=srv3'), name: 'English' },
    // One of YouTube's clients is given addresses without the site's name.
    { url: address('kind=asr&lang=en', ''), name: 'English (auto-generated)' },
    { url: address('lang=en&name=Commentary'), name: 'English - Commentary' }, { url: address('lang=zh-TW') },
    { url: address('kind=asr&lang=en&tlang=nl'), name: 'Dutch' },
    { url: address('lang=en', 'https://www.youtube.com.evil.example') }, { url: address('lang=fr', 'http://www.youtube.com') }, { url: 'https://www.youtube.com/watch?v=x&lang=fr' },
    { url: address('lang=../x') }, { url: address('') }, { url: 5 }, null,
  ]);
  assert.deepEqual(tracks.map(({ id, label, language, automatic }) => [id, label, language, automatic]), [
    ['en', 'English', 'en', false], ['en.automatic', 'English (automatic)', 'en', true], ['en.Commentary', 'English - Commentary', 'en', false], ['zh-TW', 'Chinese (Taiwan)', 'zh-TW', false],
  ]);
  for (const track of tracks) { const url = new URL(track.url); assert.equal(url.origin, 'https://www.youtube.com'); assert.equal(url.searchParams.get('fmt'), 'json3'); assert.ok(!url.searchParams.has('xosf')); }
  const languages = Array.from({ length: 676 }, (_, i) => String.fromCharCode(97 + Math.floor(i / 26), 97 + i % 26));
  assert.equal(subtitleTracks(languages.map(lang => ({ url: address(`lang=${lang}`) }))).length, 100, 'no more than the player takes');
  assert.deepEqual([undefined, null, {}, 'x'].map(subtitleTracks), [[], [], [], []]);
});

test('automatic subtitles become two lines that roll up, without the repeats of YouTube\'s own format', () => {
  // As YouTube sends them: every line lasts until the second one after it, with a line break in between.
  const vtt = timedTextToVtt({ events: [
    { tStartMs: 0, dDurationMs: 1345600, id: 1, wpWinPosId: 1 },
    line(10240, 4240, ['hey', ' everybody', ' uh']), line(12070, 2410, '\n', { aAppend: 1 }), line(12080, 4240, ['show', ' of']), line(14470, 1850, '\n', { aAppend: 1 }), line(14480, 3320, 'posnik'),
  ] });
  assert.equal(vtt, 'WEBVTT\n\n00:00:10.240 --> 00:00:14.480\nhey everybody uh\n\n00:00:12.080 --> 00:00:16.320\nshow of\n\n00:00:14.480 --> 00:00:17.800\nposnik\n');
  const cues = parseSubtitles(vtt, 'webvtt'), at = seconds => activeCuesAt(cues, seconds).map(cue => cue.text);
  assert.deepEqual([9, 11, 13, 15, 17, 18].map(at), [[], ['hey everybody uh'], ['hey everybody uh', 'show of'], ['show of', 'posnik'], ['posnik'], []]);
});

test('written subtitles keep their lines and characters, and are never more than the player takes', () => {
  const vtt = timedTextToVtt({ events: [
    line(3_723_004, 0, 'A <b> & "c" --> d'), line(1000, 500, '  first\n\n\u200bsecond   line \n'), line(1500, 300, ' typed on', { aAppend: 1 }), line(2000, 100, ' \n '), line(2000, 100, [undefined]), { segs: null }, null,
  ] });
  const cues = parseSubtitles(vtt, 'webvtt');
  assert.deepEqual(cues.map(cue => [cue.startSeconds, cue.endSeconds, cue.text]), [[1, 1.8, 'first\nsecond line\ntyped on'], [3723.004, 3727.004, 'A <b> & "c" --> d']]);
  for (const nothing of [{}, null, { events: [] }, { events: 'x' }]) assert.equal(timedTextToVtt(nothing), '');
  const long = timedTextToVtt({ events: Array.from({ length: 25_001 }, (_, i) => line(i * 1000, 2000, `line ${i}`)) }), read = parseSubtitles(long, 'webvtt');
  assert.equal(read.length, Math.ceil(25_001 / 3)); assert.equal(read[0].text, 'line 0\nline 1\nline 2'); assert.equal(read.at(-1).text, 'line 24999\nline 25000');
  assert.ok(parseSubtitles(timedTextToVtt({ events: [line(0, 1000, '&'.repeat(9000))] }), 'webvtt')[0].text.length <= 2000);
});

test('colored and animated subtitles show a line once, and others stay exactly as they are', () => {
  const read = events => parseSubtitles(timedTextToVtt({ events }), 'webvtt').map(cue => [cue.startSeconds, cue.endSeconds, cue.text]);
  const drawn = (start, length, text) => ({ ...line(start, length, text), pPenId: 2, wpWinPosId: 1 }), inside = (start, length, text) => ({ ...line(start, length, text), segs: [{ utf8: text, pPenId: 3 }] });
  assert.deepEqual(read([drawn(1000, 1000, 'WHAT ARE YOU?!'), drawn(1000, 1000, 'WHAT ARE YOU?!'), inside(1500, 1000, 'Two  layers'), inside(1500, 1000, '\u200bTwo layers')]), [[1, 2, 'WHAT ARE YOU?!'], [1.5, 2.5, 'Two layers']]);
  assert.deepEqual(read([...Array.from({ length: 5 }, (_, i) => drawn(1000 + i * 67, 66, 'moving')), drawn(9000, 1000, 'moving')]), [[1, 1.334, 'moving'], [9, 10, 'moving']], 'a new event for each picture, and the same words later');
  assert.deepEqual(read([line(1000, 4000, '>> Yes.'), line(3000, 4000, '>> Yes.'), line(7000, 1000, '>> Yes.')]), [[1, 5, '>> Yes.'], [3, 7, '>> Yes.'], [7, 8, '>> Yes.']], 'said twice');
});

test('a line without anything to read does not take the other lines away', () => {
  for (const nothing of ['&nbsp;', ' &NBSP;\n&nbsp; ', '\u0007', '\u007f', '&\u0001nbsp;']) {
    assert.deepEqual(parseSubtitles(timedTextToVtt({ events: [line(0, 1000, 'one'), line(2000, 1000, nothing), line(4000, 1000, 'two&nbsp;words\u0007\tmore')] }), 'webvtt').map(cue => cue.text), ['one', 'two words more'], JSON.stringify(nothing));
  }
});

test('subtitles that YouTube does not send are explained without their address, and a token goes along where one is needed', async () => {
  const [track] = subtitleTracks([{ url: address('lang=en') }]), asked = [];
  const answers = [new Error(`HTTP 429 for ${track.url}`), '', {}, { events: [] }];
  for (const answer of answers) await assert.rejects(readSubtitles(track, { request: async () => { if (answer instanceof Error) throw answer; return answer; } }), error => error.status === 502 && /YouTube did not send these subtitles/.test(error.message) && !error.message.includes('secret'));
  const request = async url => { asked.push(url); return { events: [line(0, 1000, 'hello')] }; };
  assert.match(await readSubtitles(track, { request }), /^WEBVTT\n\n00:00:00\.000 --> 00:00:01\.000\nhello\n$/);
  assert.equal(asked[0].href, track.url);
  await readSubtitles({ ...track, token: async () => ({ pot: 'video-token', potc: '1', c: 'WEB', nothing: undefined }) }, { request });
  assert.deepEqual(['pot', 'potc', 'c', 'nothing'].map(name => asked[1].searchParams.get(name)), ['video-token', '1', 'WEB', null]);
  await assert.rejects(readSubtitles({ ...track, token: async () => { throw new Error('no provider'); } }, { request }), { status: 502 });
  assert.deepEqual(['exp=xpe', 'exp=xpv,other', 'exp=xpo', 'x=1'].map(query => needsToken(subtitleTracks([{ url: address(`lang=en&${query}`) }])[0])), [true, true, false, false]);
});

test('yt-dlp hands over the subtitles with the streams, here and through the resolver service', async () => {
  const formats = [{ url: 'https://test.googlevideo.com/video', vcodec: 'avc1', acodec: 'none' }, { url: 'https://test.googlevideo.com/audio', vcodec: 'none', acodec: 'mp4a' }];
  const each = (query, name) => ['json3', 'vtt'].map(ext => ({ ext, url: address(`${query}&fmt=${ext}`), name }));
  const listed = { subtitles: { en: each('lang=en', 'English'), live_chat: [{ ext: 'json', url: `https://www.youtube.com/watch?v=${id}` }] }, automatic: { 'en-orig': each('kind=asr&lang=en', 'English (Original)'), en: each('kind=asr&lang=en', 'English'), nl: each('kind=asr&lang=en&tlang=nl', 'Dutch') } };
  const resolver = (more, info = {}) => createYouTubeResolver({ enabled: true, resolverUrl: '', run: async (_binary, args) => {
    assert.ok(args[args.indexOf('--print') + 1].includes('"subtitles":%(subtitles|null)j,"automatic":%(automatic_captions|null)j'));
    return { stdout: JSON.stringify({ info: { id, ...info }, formats, ...more }) };
  } })(id);
  const found = await resolver(listed);
  assert.deepEqual(found.subtitles.map(track => track.id), ['en', 'en.automatic']);
  assert.deepEqual((await resolver({ subtitles: null, automatic: null })).subtitles, []);
  assert.deepEqual((await resolver({})).subtitles, [], 'what an older yt-dlp may leave out');
  assert.deepEqual((await resolver(listed, { is_live: true })).subtitles, [], 'none for a live broadcast');
  const server = express().get('/resolve/:id', (_req, res) => res.json({ ...found, subtitles: [...found.subtitles, { url: 'https://evil.example/api/timedtext?lang=fr', label: 'French' }] })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { assert.deepEqual((await createYouTubeResolver({ resolverUrl: `http://127.0.0.1:${server.address().port}` })(id)).subtitles, found.subtitles, 'its answer is checked again'); }
  finally { server.close(); server.closeAllConnections(); }
});

test('the subtitles in YouTube\'s answer to its own apps come with the video, and take a token for the video where needed', async () => {
  const format = (mime_type, more) => ({ mime_type, url: 'https://r1.googlevideo.com/videoplayback', decipher: async () => 'https://r1.googlevideo.com/videoplayback?expire=9999999999', content_length: 1000, bitrate: 1000, ...more });
  const player = tracks => ({ playability_status: { status: 'OK' }, basic_info: { title: 'Video' }, captions: tracks && { caption_tracks: tracks },
    streaming_data: { adaptive_formats: [format('video/mp4; codecs="avc1.64001f"', { itag: 136, height: 720, has_video: true }), format('audio/mp4; codecs="mp4a.40.2"', { itag: 140, has_audio: true, audio_channels: 2 })] } });
  const asked = [], service = tracks => createInnertubeService({
    getConnection: () => null, saveConfig() {}, env: {}, log: {}, probe: async () => true, visitorData: async () => 'visitor', potProviderUrl: 'http://pot:4416',
    fetchImpl: async (_url, init) => { const binding = JSON.parse(init.body).content_binding; asked.push(binding); return Response.json({ poToken: `token for ${binding}` }); },
    createInnertube: async () => ({ session: { on() {}, player: {}, context: { client: { clientName: 'VISIONOS' } } }, getBasicInfo: async () => player(tracks) }),
  });
  const name = value => ({ text: value, toString: () => value });
  const found = await service([{ base_url: address('lang=en', ''), name: name('English'), kind: undefined }, { base_url: address('kind=asr&lang=en&exp=xpe'), name: name('English (auto-generated)'), kind: 'asr' }]).resolve({}, null, id);
  assert.deepEqual(found.subtitles.map(track => [track.id, track.label, typeof track.token]), [['en', 'English', 'undefined'], ['en.automatic', 'English (automatic)', 'function']]);
  assert.deepEqual(asked, ['visitor'], 'no token is asked for before the subtitles are chosen');
  assert.deepEqual(await found.subtitles[1].token(), { pot: `token for ${id}`, potc: '1', c: 'VISIONOS' });
  assert.deepEqual((await service(undefined).resolve({}, null, id)).subtitles, []);
});

test('of automatic subtitles in many languages, the one that is spoken comes first, however the video was found', async () => {
  const codes = ['ar', 'bn', 'nl', 'en'], list = codes.map(code => ({ base_url: address(`kind=asr&lang=${code}`), name: { text: code }, kind: 'asr' }));
  const format = (mime_type, more) => ({ mime_type, decipher: async () => 'https://r1.googlevideo.com/videoplayback?expire=9999999999', url: 'x', content_length: 1000, bitrate: 1000, ...more });
  const found = async captions => (await createInnertubeService({ getConnection: () => null, saveConfig() {}, env: {}, log: {}, probe: async () => true, visitorData: async () => 'visitor',
    createInnertube: async () => ({ session: { on() {}, player: {}, context: { client: {} } }, getBasicInfo: async () => ({ playability_status: { status: 'OK' }, basic_info: { title: 'Video' }, captions,
      streaming_data: { adaptive_formats: [format('video/mp4; codecs="avc1.64001f"', { itag: 136, height: 720, has_video: true }), format('audio/mp4; codecs="mp4a.40.2"', { itag: 140, has_audio: true })] } }) }),
  }).resolve({}, null, id)).subtitles.map(track => track.language);
  assert.deepEqual(await found({ caption_tracks: list, audio_tracks: [{ caption_track_indices: [0, 1, 2, 3] }, { caption_track_indices: [3, 0, 1, 9] }], default_audio_track_index: 1 }), ['en', 'ar', 'bn', 'nl']);
  assert.deepEqual(await found({ caption_tracks: list, audio_tracks: [{ caption_track_indices: [3, 0, 1, 2] }] }), ['en', 'ar', 'bn', 'nl']);
  assert.deepEqual(await found({ caption_tracks: list }), codes); assert.deepEqual(await found({ caption_tracks: list, audio_tracks: [{}], default_audio_track_index: 4 }), codes);
  const each = query => [{ ext: 'json3', url: address(`kind=asr&${query}`) }];
  const automatic = { 'ar-orig': each('lang=ar'), ar: each('lang=ar'), en: each('lang=ar&tlang=en'), 'nl-orig': each('lang=nl'), 'en-orig': each('lang=en') };
  const listed = async language => (await createYouTubeResolver({ enabled: true, resolverUrl: '', run: async (_binary, args) => {
    assert.match(args[args.indexOf('--print') + 1], /^\{"info":%\(\.\{[^}]*\blanguage\b/);
    return { stdout: JSON.stringify({ info: { id, language }, formats: [{ url: 'https://test.googlevideo.com/video', vcodec: 'avc1', acodec: 'none' }, { url: 'https://test.googlevideo.com/audio', vcodec: 'none', acodec: 'mp4a' }], subtitles: { de: [{ url: address('lang=de') }] }, automatic }) };
  } })(id)).subtitles.map(track => track.id);
  assert.deepEqual(await listed('en-US'), ['en.automatic', 'de', 'ar.automatic', 'nl.automatic']);
  assert.deepEqual(await listed('ar+en-US'), ['en.automatic', 'de', 'ar.automatic', 'nl.automatic'], 'the sound comes after the picture');
  for (const unknown of [null, undefined, 'sv']) assert.deepEqual(await listed(unknown), ['de', 'ar.automatic', 'nl.automatic', 'en.automatic']);
});

test('one link serves all subtitles of a video: read once, for its viewer only, and again after a failure', async (t) => {
  let viewer = 'one', fails = true; const reads = [];
  const media = createMediaService({ getProfileId: () => 'profile', getConnection: () => null }), app = express();
  app.use((req, _res, next) => { req.user = { id: viewer }; next(); });
  const track = name => ({ read: async () => { reads.push(name); if (name === 'refused' && fails) throw Object.assign(new Error('YouTube did not send these subtitles.'), { status: 502 }); return `WEBVTT ${name}`; } });
  app.get('/register', (req, res) => res.json({ url: media.register(req, null, { kind: 'subtitles', subtitles: [track('english'), track('refused')] }) }));
  app.get('/api/media/:token', media.handler); app.delete('/api/media/:token', media.releaseHandler);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${server.address().port}`, { url } = await (await fetch(`${base}/register`)).json();
  const ask = async (query, options) => { const answer = await fetch(base + url + query, options); return [answer.status, await answer.json()]; };
  assert.deepEqual(await Promise.all([ask('?track=0'), ask('?track=0')]), [[200, { text: 'WEBVTT english' }], [200, { text: 'WEBVTT english' }]]);
  await ask('?track=0'); assert.deepEqual(reads, ['english']);
  for (const query of ['?track=2', '?track=-1', '?track=x', '', '?track=0&track=1']) assert.equal((await ask(query))[0], 404, query);
  assert.deepEqual(await ask('?track=1'), [502, { error: 'YouTube did not send these subtitles.' }]);
  fails = false; assert.deepEqual(await ask('?track=1'), [200, { text: 'WEBVTT refused' }]);
  viewer = 'another'; assert.equal((await ask('?track=0'))[0], 404); viewer = 'one';
  await ask('', { method: 'DELETE' }); assert.equal((await ask('?track=0'))[0], 404);
});

const transpiled = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
test('the languages a viewer reads come first, then the spoken one, and written subtitles before automatic ones', async () => {
  const { arrangeSubtitles, preferredSubtitleTrack } = await import(`data:text/javascript;base64,${Buffer.from(transpiled('../src/player-preferences.ts')).toString('base64')}`);
  const track = (language, label, automatic) => ({ id: label, language, label, ...(automatic ? { automatic } : {}) });
  const tracks = [track('ar', 'Arabic'), track('zh-CN', 'Chinese (China)'), track('zh-TW', 'Chinese (Taiwan)'), track('nl', 'Dutch'), track('en', 'English (automatic)', true), track('en', 'English'), track('fr', 'French')];
  const order = languages => arrangeSubtitles(tracks, languages).map(entry => entry.label);
  assert.deepEqual(order(['nl', 'fr-FR']), ['Dutch', 'French', 'English', 'English (automatic)', 'Arabic', 'Chinese (China)', 'Chinese (Taiwan)']);
  assert.deepEqual(order([null, undefined, 'zh-TW']).slice(0, 3), ['Chinese (Taiwan)', 'Chinese (China)', 'English'], 'the very same language before its relatives');
  assert.deepEqual(order([]).slice(0, 2), ['English', 'English (automatic)']);
  assert.equal(tracks[0].label, 'Arabic', 'the list itself keeps its order: the server knows the tracks by their place');
  const wanted = subtitleLanguage => preferredSubtitleTrack(arrangeSubtitles(tracks, [subtitleLanguage, 'en-US']), { audioLanguage: null, subtitleLanguage, subtitlesEnabled: true, qualityId: 'auto' })?.label;
  assert.deepEqual([null, 'en', 'zh-TW', 'de'].map(wanted), ['English', 'English', 'Chinese (Taiwan)', undefined]);
});
