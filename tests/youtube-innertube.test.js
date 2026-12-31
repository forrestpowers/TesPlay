import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  createInnertubeService, registerInnertubeRoutes, videoItem, channelItem, playlistItem, chooseStreams, pickVideo, videoCodec, videoQualities, youtubeCodecs, youtubeHeight, audioRank, relativeDate, viewCount, clockDuration, rawTvPage, TV_SCOPES, TV_PLAYER_CLIENT, SIGN_IN_REQUIRED,
} from '../server/youtube-innertube.js';
import { channelPage, lockup as webVideo } from './fixtures/fake-youtube.js';

const NOW = Date.parse('2026-11-23T12:00:00Z');
const run = v => ({ toString: () => v, runs: [{ text: v }] });
const lockup = (id, title, parts = [], { type = 'VIDEO', badge = '12:34', image = 'https://i.ytimg.com/vi/x/hq720.jpg' } = {}) => ({
  type: 'LockupView', content_id: id, content_type: type,
  metadata: { title: run(title), metadata: { metadata_rows: [{ metadata_parts: parts.map(p => ({ text: typeof p === 'string' ? run(p) : p })) }] } },
  content_image: { image: [{ url: image, width: 720 }, { url: image.replace('hq720', 'mq'), width: 320 }], overlays: [{ badges: [{ text: badge }] }] },
  duration: { text: badge, seconds: clockDuration(badge) || 0 },
});
const rawTile = (id, title, lines, { type = 'VIDEO', badge = '12:34', thumb = `https://i.ytimg.com/vi/${id}/hqdefault.jpg` } = {}) => ({ tileRenderer: {
  contentId: id, contentType: `TILE_CONTENT_TYPE_${type}`,
  header: { tileHeaderRenderer: { thumbnail: { thumbnails: [{ url: thumb, width: 480, height: 360 }] }, thumbnailOverlays: [{ thumbnailOverlayResumePlaybackRenderer: { percentDurationWatched: 10 } }, { thumbnailOverlayTimeStatusRenderer: { text: { simpleText: badge }, style: badge === 'LIVE' ? 'LIVE' : 'DEFAULT' } }] } },
  metadata: { tileMetadataRenderer: { title: { simpleText: title }, lines: lines.map(parts => ({ lineRenderer: { items: parts.map(p => ({ lineItemRenderer: { text: typeof p === 'string' ? { simpleText: p } : { runs: [{ text: p.run }] } } })) } })) } },
} });
const tvResponse = (tiles, continuation) => ({ contents: { tvBrowseRenderer: { content: { tvSurfaceContentRenderer: { content: { gridRenderer: { items: tiles, ...(continuation ? { continuations: [{ nextContinuationData: { continuation } }] } : {}) } } } } } } });
const format = (itag, mime, extra = {}) => ({ itag, mime_type: mime, has_video: mime.startsWith('video'), has_audio: mime.startsWith('audio'), url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=${itag}`, bitrate: 1000 * itag, ...extra, decipher: async () => `https://rr1---sn-test.googlevideo.com/videoplayback?itag=${itag}&n=ok` });
const streaming = (heights = [1080, 720, 2160]) => ({ adaptive_formats: [
  ...heights.map(h => format(h === 2160 ? 313 : h === 1080 ? 137 : 136, h === 2160 ? 'video/webm; codecs="vp9"' : 'video/mp4; codecs="avc1.640028"', { height: h, fps: 30 })),
  format(140, 'audio/mp4; codecs="mp4a.40.2"'), format(251, 'audio/webm; codecs="opus"'), format(139, 'audio/mp4; codecs="mp4a.40.5"', { bitrate: 48000 }),
] });

test('item mappers read youtubei.js nodes into MediaItem shapes and reject malformed ids', () => {
  const classic = videoItem({ type: 'Video', video_id: 'aqz-KE-bpKQ', title: run('Big Buck Bunny'), author: { id: 'UCSMOQeBJ2RAnuFungnQOxLg', name: 'Blender' }, thumbnails: [{ url: '//i.ytimg.com/vi/aqz-KE-bpKQ/hq720.jpg', width: 720 }], duration: { seconds: 635 }, published: run('13 days ago'), is_live: false, description_snippet: run('An <b>open</b> movie') }, { connectionId: 'c1' }, NOW);
  assert.deepEqual(classic, { id: 'aqz-KE-bpKQ', connectionId: 'c1', source: 'YouTube', providerType: 'youtube', type: 'video', title: 'Big Buck Bunny', description: 'An open movie', poster: 'https://i.ytimg.com/vi/aqz-KE-bpKQ/hq720.jpg', subtitle: 'Blender', categoryLabel: 'Blender', channelId: 'UCSMOQeBJ2RAnuFungnQOxLg', duration: 635, publishedAt: '2026-11-10T12:00:00.000Z' });
  const channelPage = videoItem(lockup('pvUy69I_Xuk', "What's New", ['322K views', '2 weeks ago'], { badge: '28:01' }), { connectionId: 'c1', channel: { id: 'UCSMOQeBJ2RAnuFungnQOxLg', title: 'Blender' } }, NOW);
  assert.equal(channelPage.subtitle, 'Blender'); assert.equal(channelPage.channelId, 'UCSMOQeBJ2RAnuFungnQOxLg'); assert.equal(channelPage.duration, 1681); assert.equal(channelPage.publishedAt, '2026-11-09T12:00:00.000Z');
  assert.equal(channelPage.poster, 'https://i.ytimg.com/vi/x/hq720.jpg'); assert.equal(channelPage.views, '322K');
  const author = { ...run('Blender'), runs: [{ text: 'Blender', endpoint: { payload: { browseId: 'UCSMOQeBJ2RAnuFungnQOxLg' } } }] };
  const playlistVideo = videoItem(lockup('MF1qEhBSfq4', 'First Steps', [author, '4.4M views']), {}, NOW);
  assert.equal(playlistVideo.subtitle, 'Blender'); assert.equal(playlistVideo.channelId, 'UCSMOQeBJ2RAnuFungnQOxLg'); assert.equal(playlistVideo.duration, 754);
  assert.equal(videoItem(lockup('MF1qEhBSfq4', 'Clip', [], { type: 'SHORT' }), {}, NOW).contentKind, 'short');
  assert.equal(videoItem({ type: 'ShortsLockupView', on_tap_endpoint: { payload: { videoId: 'MF1qEhBSfq4' } }, overlay_metadata: { primary_text: run('A short') } }, {}, NOW).contentKind, 'short');
  assert.equal(videoItem({ type: 'Video', video_id: 'MF1qEhBSfq4', title: run('Live now'), is_live: true }, {}, NOW).contentKind, 'live');
  // A broadcast that ended is a video like any other, also when YouTube has no length for it yet; so is a scheduled one.
  assert.equal(videoItem(lockup('MF1qEhBSfq4', 'Over', ['12K views', 'Streamed 3 days ago'], { badge: '' }), {}, NOW).contentKind, undefined);
  assert.equal(videoItem(lockup('MF1qEhBSfq4', 'Over', ['12K views', 'Streamed 3 days ago'], { badge: '1:10:00' }), {}, NOW).contentKind, undefined);
  assert.equal(videoItem(lockup('MF1qEhBSfq4', 'Later', ['4 waiting', 'Scheduled for 12/28/26, 11:00 AM'], { badge: 'Upcoming' }), {}, NOW).contentKind, 'upcoming');
  assert.equal(videoItem(lockup('MF1qEhBSfq4', 'Premiere', ['Premieres 12/28/26, 11:00 AM'], { badge: '' }), {}, NOW).contentKind, 'upcoming');
  assert.equal(videoItem({ type: 'Video', video_id: 'MF1qEhBSfq4', title: run('No length given'), is_live: true, thumbnail_overlays: [], published: run('2 days ago') }, {}, NOW).contentKind, undefined, 'youtubei.js calls every video without a length live');
  const onAir = videoItem(lockup('MF1qEhBSfq4', 'On air', ['5.2K watching'], { badge: 'LIVE' }), {}, NOW);
  assert.equal(onAir.contentKind, 'live'); assert.equal(onAir.viewers, '5.2K'); assert.equal(onAir.views, undefined); assert.equal(onAir.duration, undefined);
  assert.equal(videoItem(lockup('MF1qEhBSfq4', 'Upright broadcast', ['12 watching'], { type: 'SHORT', badge: 'LIVE' }), {}, NOW).contentKind, 'live', 'a broadcast is never a Short');
  assert.equal(videoItem({ type: 'Video', video_id: 'short', title: run('bad') }, {}, NOW), null);
  assert.equal(videoItem({ type: 'Video', video_id: 'MF1qEhBSfq4', title: run('[Private video]') }, {}, NOW), null);
  assert.equal(videoItem(lockup('MF1qEhBSfq4', 'Not a video', [], { type: 'PLAYLIST' }), {}, NOW), null);
  assert.equal(videoItem({ type: 'Video', video_id: 'MF1qEhBSfq4', title: run('http thumb'), thumbnails: [{ url: 'http://evil.example/x.jpg', width: 9 }] }, {}, NOW).poster, 'https://i.ytimg.com/vi/MF1qEhBSfq4/hqdefault.jpg');
  const channel = channelItem({ type: 'Channel', author: { id: 'UCSMOQeBJ2RAnuFungnQOxLg', name: 'Blender', thumbnails: [{ url: '//yt3.ggpht.com/a', width: 88 }] }, subscriber_count: run('1.2M subscribers'), video_count: run('1,234 videos') });
  assert.deepEqual(channel, { id: 'UCSMOQeBJ2RAnuFungnQOxLg', title: 'Blender', description: '', thumbnail: 'https://yt3.ggpht.com/a', videoCount: 1234, subtitle: '1,234 videos' });
  assert.equal(channelItem({ type: 'Channel', author: { id: 'not-a-channel', name: 'x' } }), null);
  const playlist = playlistItem({ ...lockup('PLa1F2ddGya_-UvuAqHAksYnB0qL9yWDO6', 'Fundamentals', [], { type: 'PLAYLIST', badge: '43 videos' }) });
  assert.equal(playlist.id, 'PLa1F2ddGya_-UvuAqHAksYnB0qL9yWDO6'); assert.equal(playlist.videoCount, 43); assert.equal(playlist.title, 'Fundamentals');
  assert.equal(playlistItem({ type: 'GridPlaylist', id: 'aqz-KE-bpKQ', title: run('looks like a video id') }), null);
  assert.equal(relativeDate('Streamed 3 hours ago', NOW), '2026-11-23T09:00:00.000Z');
  assert.equal(relativeDate('in 2 hours', NOW), undefined);
  for (const [said, count] of [['9.7K views', '9.7K'], ['2M views', '2M'], ['1 view', '1'], ['999 views', '999'], ['1,234,567 views', '1.2M'], ['12,999 views', '12K'], ['No views', undefined], ['5.2K watching', undefined], ['Top 10 views in Norway', undefined], ['', undefined]]) assert.equal(viewCount(said), count, said);
  assert.equal(clockDuration('1:02:03'), 3723); assert.equal(clockDuration('LIVE'), undefined);
});

test('the service defaults to a 720p ceiling for the car and honours YOUTUBE_MAX_HEIGHT', async () => {
  const seen = [];
  const service = createInnertubeService({ getConnection: () => null, saveConfig: () => {}, env: {}, createInnertube: async () => ({ session: { on() {}, signIn: async () => {}, oauth: {}, player: {} }, getBasicInfo: async () => ({ playability_status: { status: 'OK' }, basic_info: {}, streaming_data: streaming([1080, 720]) }) }), visitorData: async () => 'v', probe: async () => true, log: { warn: () => {} } });
  assert.equal((await service.resolve({ user: { id: 'o' } }, { id: 'c', type: 'youtube', config: {} }, 'aqz-KE-bpKQ')).video.height, 720);
  const tall = createInnertubeService({ getConnection: () => null, saveConfig: () => {}, env: { YOUTUBE_MAX_HEIGHT: '1080' }, createInnertube: async () => ({ session: { on() {}, signIn: async () => {}, oauth: {}, player: {} }, getBasicInfo: async () => ({ playability_status: { status: 'OK' }, basic_info: {}, streaming_data: streaming([1080, 720]) }) }), visitorData: async () => 'v', probe: async () => true, log: { warn: () => {} } });
  assert.equal((await tall.resolve({ user: { id: 'o' } }, { id: 'c', type: 'youtube', config: {} }, 'aqz-KE-bpKQ')).video.height, 1080);
  void seen;
});

test('chooseStreams picks the best H.264 track at or below 1080p with AAC itag 140 and refuses DRM or SABR-only data', () => {
  const chosen = chooseStreams(streaming());
  assert.equal(chosen.video.itag, 137); assert.equal(chosen.video.height, 1080); assert.equal(chosen.audio.itag, 140);
  const sixty = streaming(); sixty.adaptive_formats.push(format(299, 'video/mp4; codecs="avc1.64002a"', { height: 1080, fps: 60, bitrate: 299000 }));
  assert.equal(chooseStreams(sixty).video.itag, 137, '30 fps is preferred over 60 fps at the same height');
  const onlySixtyAt1080 = streaming([720, 2160]); onlySixtyAt1080.adaptive_formats.push(format(299, 'video/mp4; codecs="avc1.64002a"', { height: 1080, fps: 60, bitrate: 299000 }));
  assert.equal(chooseStreams(onlySixtyAt1080).video.itag, 136, '720p30 beats 1080p60, as the TV app chooses on a car');
  assert.equal(chooseStreams(streaming(), { maxHeight: 720 }).video.itag, 136);
  const sabr = streaming(); sabr.adaptive_formats.forEach(f => { delete f.url; });
  assert.equal(chooseStreams(sabr), null);
  const drm = streaming(); drm.adaptive_formats.forEach(f => { f.drm_families = ['widevine']; });
  assert.equal(chooseStreams(drm), null);
  const noAac = streaming(); noAac.adaptive_formats = noAac.adaptive_formats.filter(f => !/mp4a/.test(f.mime_type));
  assert.equal(chooseStreams(noAac), null);
  // Dubbed videos: several itag 140 tracks; the original wins even when a dub is marked default.
  const dubbed = streaming();
  dubbed.adaptive_formats = dubbed.adaptive_formats.filter(f => f.itag !== 140).concat([
    { ...format(140, 'audio/mp4; codecs="mp4a.40.2"'), audio_track: { id: 'es.4', display_name: 'Spanish', audio_is_default: true }, is_dubbed: true, language: 'es' },
    { ...format(140, 'audio/mp4; codecs="mp4a.40.2"'), audio_track: { id: 'fr.10', display_name: 'French (auto)', audio_is_default: false }, is_auto_dubbed: true, language: 'fr' },
    { ...format(140, 'audio/mp4; codecs="mp4a.40.2"'), audio_track: { id: 'en.4', display_name: 'English original', audio_is_default: false }, is_original: true, language: 'en' },
  ]);
  assert.equal(chooseStreams(dubbed).audio.language, 'en');
  const sabrLike = [
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', hasAudio: true, bitrate: 130000, audioTrackId: 'de.4', isDubbed: true, language: 'de' },
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', hasAudio: true, bitrate: 130000, audioTrackId: 'en.4', isOriginal: true, language: 'en' },
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', hasAudio: true, bitrate: 130000, audioTrackId: 'pt.10', isAutoDubbed: true, language: 'pt' },
  ];
  assert.deepEqual(sabrLike.map(audioRank), [4, 0, 4]);
  assert.equal(audioRank({ itag: 140, hasAudio: true }), 1, 'a single-track video has no track id and counts as the default');
  // Three copies of the original: compressed, plain, voice-boosted. Plain wins.
  const copies = streaming();
  copies.adaptive_formats = copies.adaptive_formats.filter(f => f.itag !== 140).concat([
    { ...format(140, 'audio/mp4; codecs="mp4a.40.2"'), is_original: true, is_drc: true, xtags: 'drc' },
    { ...format(140, 'audio/mp4; codecs="mp4a.40.2"'), is_original: true, xtags: 'plain' },
    { ...format(140, 'audio/mp4; codecs="mp4a.40.2"'), is_original: true, is_vb: true, xtags: 'vb' },
  ]);
  assert.equal(chooseStreams(copies).audio.xtags, 'plain');
  const surround = streaming();
  surround.adaptive_formats.push({ ...format(258, 'audio/mp4; codecs="mp4a.40.2"'), audio_channels: 6, bitrate: 384000 });
  assert.equal(chooseStreams(surround).audio.itag, 140, 'stereo is preferred over a louder 5.1 track');
});

// A 60 fps gaming upload: 1080p and 720p only at 60 fps, smaller sizes at 30 fps.
const sizes = () => ({ adaptive_formats: [
  format(299, 'video/mp4; codecs="avc1.64002a"', { height: 1080, fps: 60 }), format(298, 'video/mp4; codecs="avc1.4d4020"', { height: 720, fps: 60 }),
  format(135, 'video/mp4; codecs="avc1.4d401f"', { height: 480, fps: 30 }), format(134, 'video/mp4; codecs="avc1.4d401e"', { height: 360, fps: 30 }),
  format(303, 'video/webm; codecs="vp9"', { height: 1080, fps: 60 }), format(401, 'video/mp4; codecs="av01.0.12M.08"', { height: 2160, fps: 60 }),
  format(140, 'audio/mp4; codecs="mp4a.40.2"'),
] });

test('a chosen YouTube height plays that H.264 size, even at 60 fps, and the sizes offered are listed tallest first', () => {
  const data = sizes();
  assert.deepEqual(chooseStreams(data).qualities, [{ height: 1080, fps: 60 }, { height: 720, fps: 60 }, { height: 480, fps: 30 }, { height: 360, fps: 30 }], 'H.264 only: no VP9 or AV1 sizes');
  assert.equal(chooseStreams(data).video.itag, 135, 'automatic keeps preferring 30 fps on a car screen');
  assert.equal(chooseStreams(data, { height: 1080 }).video.itag, 299);
  assert.equal(chooseStreams(data, { height: 720 }).video.itag, 298);
  assert.equal(chooseStreams(data, { height: 360 }).video.itag, 134);
  assert.equal(chooseStreams(data, { height: 240 }), null);
  // A size the video lacks plays the tallest below it.
  const plain = streaming([1080, 480]);
  assert.equal(pickVideo(plain.adaptive_formats.filter(f => /avc1/.test(f.mime_type)), { height: 720 }).height, 480);
  // Both frame rates at one height: the 30 fps track plays, so the size is listed as 30 fps.
  assert.deepEqual(videoQualities([{ height: 1080, fps: 60 }, { height: 1080, fps: 30 }]), [{ height: 1080, fps: 30 }]);
  assert.equal(youtubeHeight('720'), 720); assert.equal(youtubeHeight('2160'), undefined); assert.equal(youtubeHeight('auto'), undefined); assert.equal(youtubeHeight(undefined), undefined);
});

test('each YouTube size resolves and is remembered on its own', async () => {
  const f = fixture({ config: { tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: NOW + 3600000 }, info: () => ({ playability_status: { status: 'OK' }, basic_info: { title: 'Speedrun', is_live: false }, streaming_data: sizes() }) });
  const c = f.connections.get('c1');
  const auto = await f.service.resolve(f.req, c, 'aqz-KE-bpKQ');
  assert.deepEqual(auto.picture, { height: 480, fps: 30, codec: 'h264' });
  assert.equal(auto.qualities.length, 4);
  const tall = await f.service.resolve(f.req, c, 'aqz-KE-bpKQ', undefined, { height: 1080 });
  assert.deepEqual(tall.picture, { height: 1080, fps: 60, codec: 'h264' });
  assert.equal(tall.video.url, 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=299&n=ok');
  assert.equal(await f.service.resolve(f.req, c, 'aqz-KE-bpKQ', undefined, { height: 1080 }), tall, 'reopening at the same size reuses its URLs');
  assert.equal(await f.service.resolve(f.req, c, 'aqz-KE-bpKQ'), auto);
  assert.equal(f.created[0].calls.length, 2, 'one YouTube request per size');
  f.service.forget(c, 'aqz-KE-bpKQ');
  await f.service.resolve(f.req, c, 'aqz-KE-bpKQ', undefined, { height: 1080 });
  assert.equal(f.created[0].calls.length, 3, 'forgetting a video drops every size of it');
});

test('VP9 or AV1 takes the place of H.264 at the same size and frame rate, for a screen that asks for it', () => {
  const data = sizes(), pick = (codecs, more = {}) => chooseStreams(data, { codecs, ...more }).video.itag;
  data.adaptive_formats.push(
    format(244, 'video/webm; codecs="vp9"', { height: 480, fps: 30 }), format(333, 'video/webm; codecs="vp9.2"', { height: 480, fps: 60 }),
    format(397, 'video/mp4; codecs="av01.0.04M.08"', { height: 480, fps: 30 }), format(334, 'video/webm; codecs="vp9.2"', { height: 720, fps: 60 }),
    format(698, 'video/mp4; codecs="av01.0.08M.10.0.110.09.16.09.0"', { height: 720, fps: 60 }), format(243, 'video/webm; codecs="vp9"', { height: 360, fps: 60 }));
  assert.equal(pick([]), 135); assert.equal(pick(['vp9']), 244); assert.equal(pick(['av1', 'vp9']), 397, 'the first one asked for');
  assert.equal(pick(['av1', 'vp9'], { height: 1080 }), 303, 'the next one where a size lacks it');
  assert.equal(pick(['vp9', 'av1'], { height: 720 }), 298, 'HDR tracks are left alone');
  assert.equal(pick(['vp9'], { height: 360 }), 134, 'never 60 fps in place of 30');
  const chosen = chooseStreams(data, { codecs: ['vp9'] });
  assert.equal(chosen.audio.itag, 140); assert.deepEqual(chosen.qualities, chooseStreams(data).qualities, 'the sizes on offer stay the same');
  assert.equal(chooseStreams({ adaptive_formats: data.adaptive_formats.filter(f => !/avc1/.test(f.mime_type)) }, { codecs: ['vp9'] }), null, 'there has to be an H.264 to go back to');
  assert.deepEqual(['h264', 'vp9', 'av1', null, 'vp9'], ['video/mp4; codecs="avc1.4d401f"', 'video/webm; codecs="vp09.00.31.08"', 'video/mp4; codecs="av01.0.05M.08"', 'video/webm; codecs="vp09.02.31.10"', 'video/webm; codecs=vp9'].map(mime_type => videoCodec({ mime_type })));
  assert.deepEqual(youtubeCodecs('av1,vp9,vp9,hevc,h264'), ['av1', 'vp9']); assert.deepEqual(youtubeCodecs(undefined), []); assert.deepEqual(youtubeCodecs(['vp9', 'av1']), ['vp9', 'av1']);
});

test('each YouTube format is remembered on its own, and says which it is', async () => {
  const f = fixture({ config: { tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: NOW + 3600000 }, info: () => ({ playability_status: { status: 'OK' }, basic_info: { title: 'Speedrun', is_live: false }, streaming_data: sizes() }) });
  const c = f.connections.get('c1'), ask = codecs => f.service.resolve(f.req, c, 'aqz-KE-bpKQ', undefined, { height: 1080, ...(codecs ? { codecs } : {}) });
  const vp9 = await ask(['vp9']);
  assert.deepEqual(vp9.picture, { height: 1080, fps: 60, codec: 'vp9' }); assert.equal(vp9.video.itag, 303);
  assert.equal((await ask()).video.itag, 299, 'a screen that goes back to H.264 gets H.264');
  assert.equal(await ask(['vp9']), vp9); assert.equal(f.created[0].calls.length, 2);
  f.service.forget(c, 'aqz-KE-bpKQ'); await ask(['vp9']);
  assert.equal(f.created[0].calls.length, 3, 'forgetting a video drops every format of it');
});

function fixture({ config = {}, info, fetchResponses = [], probe = async () => true, visitors = ['visitor-1', 'visitor-2'], potProviderUrl = '', sabr = null, sabrMode = 'auto', liveSession } = {}) {
  const connections = new Map([['c1', { id: 'c1', type: 'youtube', name: 'YouTube', config: { authMode: 'innertube', tvClientId: 'tv-client', tvClientSecret: 'tv-secret', ...config } }]]);
  const saved = [];
  const fetchCalls = [];
  const fetchImpl = async (url, init) => {
    const raw = String(init?.body || '');
    fetchCalls.push({ url: String(url), json: raw.startsWith('{'), body: raw.startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw)) });
    if (String(url).endsWith('/get_pot')) return { ok: true, status: 200, json: async () => ({ poToken: `pot-for-${JSON.parse(raw).content_binding}`, contentBinding: JSON.parse(raw).content_binding, expiresAt: new Date(NOW + 6 * 3600000).toISOString() }) };
    const next = fetchResponses.shift() || { status: 500, body: { error: 'unexpected' } };
    return { ok: next.status < 300, status: next.status, json: async () => next.body };
  };
  const created = [];
  const feedOf = (videos, more) => ({ videos, channels: [], playlists: [], has_continuation: !!more, getContinuation: async () => feedOf(more, null) });
  const createInnertube = async (options = {}) => {
    const events = {};
    const yt = { options,
      session: { on: (name, fn) => { events[name] = fn; }, signIn: async tokens => { yt.session.oauth.oauth2_tokens = tokens; yt.session.logged_in = true; }, oauth: { oauth2_tokens: null, setTokens(t) { this.oauth2_tokens = t; }, getClientID: async () => ({ client_id: 'yt-tv-client.apps.googleusercontent.com', client_secret: 'yt-tv-secret' }) }, player: { id: 'p' }, logged_in: false, context: { client: { clientName: 'TVHTML5', clientVersion: '7.20260311.12.00' } } },
      calls: [], events,
      // No client override means the request goes out as the session is: the TV client here.
      getBasicInfo: async (id, options) => { yt.calls.push(['getBasicInfo', id, options.client]); return info(options.client || 'TV', yt); },
      browses: [],
      actions: { execute: async (endpoint, args) => {
        yt.browses.push({ endpoint, args });
        // The web client's channel page; the TV client answers the same request with tiles.
        if (!options.client_type && args.browseId === 'UCSMOQeBJ2RAnuFungnQOxLg') return { data: channelPage({ id: args.browseId, title: 'Blender' }, 'videos', [webVideo({ id: 'pvUy69I_Xuk', title: 'Channel upload', about: ['1K views', '2 days ago'] })]) };
        const pages = {
          FEwhat_to_watch: tvResponse([rawTile('aqz-KE-bpKQ', 'Home one', [[{ run: 'Blender' }], ['9.7K views', '3 days ago']], { badge: '10:35' })], 'home-page-2'),
          'home-page-2': tvResponse([rawTile('MF1qEhBSfq4', 'Home two', [['Blender'], ['1K views']])]),
          FEsubscriptions: tvResponse([rawTile('MF1qEhBSfq4', 'New upload', [['Scott Manley'], ['111K views', '1 day ago']]), rawTile('pvUy69I_Xuk', 'A short', [['Someone']], { type: 'SHORTS', badge: '0:45' })]),
          FEhistory: tvResponse([rawTile('aqz-KE-bpKQ', 'Watched', [['Blender'], ['49 watching']], { badge: 'LIVE' })]),
          FEchannels: tvResponse([rawTile('UCSMOQeBJ2RAnuFungnQOxLg', 'Blender', [['@BlenderOfficial'], ['1.73M subscribers']], { type: 'CHANNEL', thumb: '//yt3.googleusercontent.com/avatar=s176' })]),
          FEplaylist_aggregation: tvResponse([rawTile('WL', 'Watch later', [['Private']], { type: 'PLAYLIST', badge: '33 videos' }), rawTile('PLa1F2ddGya_-UvuAqHAksYnB0qL9yWDO6', 'Fundamentals', [['Blender']], { type: 'PLAYLIST', badge: '43 videos' })]),
          VLWL: tvResponse([rawTile('MF1qEhBSfq4', 'Lesson 1', [['ThoracicSurgeons'], ['2 years ago']])]),
          UCSMOQeBJ2RAnuFungnQOxLg: tvResponse([rawTile('pvUy69I_Xuk', 'Channel reel', [['Blender']])]),
        };
        const data = pages[args.continuation || args.browseId] || tvResponse([]);
        return { data: Promise.resolve(data) };
      } },
      search: async (q, filters) => filters?.type === 'video' ? feedOf([{ type: 'Video', video_id: 'aqz-KE-bpKQ', title: run(`Result for ${q}`) }]) : { ...feedOf([]), channels: [{ type: 'Channel', author: { id: 'UCSMOQeBJ2RAnuFungnQOxLg', name: 'Blender' } }] },
    };
    created.push(yt);
    return yt;
  };
  const service = createInnertubeService({
    getConnection: (_req, id) => connections.get(id), saveConfig: (_req, c, patch) => { saved.push(patch); const current = connections.get(c.id); current.config = { ...current.config, ...patch }; },
    env: {}, fetchImpl, now: () => NOW, createInnertube, log: { warn: () => {} }, requestTimeout: 2000, videosPerPage: 1, probe, visitorData: async () => visitors.shift() || 'visitor-n', potProviderUrl, maxHeight: 1080, sabr, sabrMode, ...(liveSession ? { liveSession } : {}),
  });
  return { service, connections, saved, fetchCalls, created, req: { user: { id: 'owner' } } };
}

test('device sign-in: start requests a code with the TV scopes, status polls Google and saves encrypted-config tokens once approved', async () => {
  const f = fixture({ config: { tvRefreshToken: undefined }, fetchResponses: [
    { status: 400, body: { error: 'invalid_scope' } },
    { status: 200, body: { device_code: 'dev', user_code: 'ABCD-EFGH', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5 } },
    { status: 428, body: { error: 'authorization_pending' } },
    { status: 200, body: { access_token: 'at', refresh_token: 'rt', expires_in: 3600 } },
  ] });
  const c = f.connections.get('c1');
  const start = await f.service.startSignIn(f.req, c);
  assert.deepEqual(start, { status: 'pending', userCode: 'ABCD-EFGH', verificationUrl: 'https://www.google.com/device', expiresAt: new Date(NOW + 1800000).toISOString(), interval: 5 });
  assert.deepEqual(f.fetchCalls.map(x => x.body.scope), TV_SCOPES);
  assert.equal((await f.service.signInStatus(f.req, c)).status, 'pending');
  assert.equal(f.fetchCalls.length, 3);
  assert.equal(f.fetchCalls[2].body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
  // Polling again inside Google's interval does not hit Google.
  assert.equal((await f.service.signInStatus(f.req, c)).status, 'pending');
  assert.equal(f.fetchCalls.length, 3);
  f.service._internal.pending.get('c1').nextPoll = 0;
  assert.deepEqual(await f.service.signInStatus(f.req, c), { status: 'authorized' });
  assert.deepEqual(f.saved.at(-1), { authMode: 'innertube', tvAccessToken: 'at', apiKey: null, clientId: null, clientSecret: null, accessToken: null, refreshToken: null, expiresAt: null, tvRefreshToken: 'rt', tvExpiresAt: NOW + 3600000, tvScope: TV_SCOPES[1], tvBuiltinClientId: null, tvBuiltinClientSecret: null });
  // Settings of the retired Data API connection are dropped by the phone sign-in.
  assert.ok(f.service.signedIn(f.connections.get('c1')));
  // Another user cannot read the owner's pending code.
  assert.equal((await f.service.signInStatus({ user: { id: 'other' } }, c)).status, 'authorized');
});

test('device sign-in reports denied and expired codes and rejects an unknown client', async () => {
  const f = fixture({ fetchResponses: [
    { status: 200, body: { device_code: 'dev', user_code: 'X', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5 } },
    { status: 403, body: { error: 'access_denied' } },
    { status: 401, body: { error: 'invalid_client' } },
  ] });
  const c = f.connections.get('c1');
  await f.service.startSignIn(f.req, c);
  assert.deepEqual(await f.service.signInStatus(f.req, c), { status: 'denied' });
  await assert.rejects(f.service.startSignIn(f.req, c), { status: 409 });
  await assert.rejects(f.service.startSignIn(f.req, { ...c, shared: true }), { status: 403 });
});

test("without a custom client the sign-in uses YouTube's own TV-app client through youtube.com's OAuth endpoints and keeps it for refreshes", async () => {
  const f = fixture({ config: { tvClientId: undefined, tvClientSecret: undefined }, fetchResponses: [
    { status: 200, body: { device_code: 'dev', user_code: 'WXYZ-1234', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5 } },
    { status: 200, body: { error_code: 'authorization_pending' } },
    { status: 200, body: { access_token: 'at', refresh_token: 'rt', expires_in: 3600 } },
    { status: 200, body: { access_token: 'at2', expires_in: 3600 } },
  ] });
  const c = f.connections.get('c1');
  assert.equal(f.service.configured(c), false);
  const start = await f.service.startSignIn(f.req, c);
  assert.equal(start.userCode, 'WXYZ-1234');
  assert.equal(start.verificationUrl, 'https://www.google.com/device');
  assert.equal(f.fetchCalls[0].url, 'https://www.youtube.com/o/oauth2/device/code');
  assert.ok(f.fetchCalls[0].json);
  assert.equal(f.fetchCalls[0].body.client_id, 'yt-tv-client.apps.googleusercontent.com');
  assert.equal(f.fetchCalls[0].body.scope, TV_SCOPES[0]);
  assert.equal(f.fetchCalls[0].body.device_model, 'ytlr::');
  assert.equal(f.created.length, 1, 'one lightweight client reads the TV client identity');
  assert.equal(f.created[0].options.retrieve_player, false);
  assert.equal((await f.service.signInStatus(f.req, c)).status, 'pending');
  assert.equal(f.fetchCalls[1].url, 'https://www.youtube.com/o/oauth2/token');
  assert.deepEqual(f.fetchCalls[1].body, { client_id: 'yt-tv-client.apps.googleusercontent.com', client_secret: 'yt-tv-secret', code: 'dev', grant_type: 'http://oauth.net/grant_type/device/1.0' });
  f.service._internal.pending.get('c1').nextPoll = 0;
  assert.deepEqual(await f.service.signInStatus(f.req, c), { status: 'authorized' });
  assert.equal(f.saved.at(-1).tvBuiltinClientId, 'yt-tv-client.apps.googleusercontent.com');
  assert.equal(f.saved.at(-1).tvBuiltinClientSecret, 'yt-tv-secret');
  // Refreshing later uses the remembered client without reading youtube.com/tv again.
  c.config.tvExpiresAt = 0;
  await f.service.home(f.req, c);
  assert.equal(f.fetchCalls[3].url, 'https://www.youtube.com/o/oauth2/token');
  assert.equal(f.fetchCalls[3].body.grant_type, 'refresh_token');
  assert.equal(f.fetchCalls[3].body.client_secret, 'yt-tv-secret');
  assert.equal(f.created.length, 2);
  await f.service.signOut(f.req, c);
  assert.equal(f.saved.at(-1).tvBuiltinClientId, null);
});

test('browsing uses one signed-in TV client per connection, refreshes expired tokens through Google and pages through TV continuations', async () => {
  const f = fixture({ config: { tvAccessToken: 'stale', tvRefreshToken: 'rt', tvExpiresAt: NOW - 1 }, fetchResponses: [{ status: 200, body: { access_token: 'fresh', expires_in: 3600 } }] });
  const c = f.connections.get('c1');
  const home = await f.service.home(f.req, c);
  assert.deepEqual(home.items.map(i => i.id), ['aqz-KE-bpKQ']);
  assert.equal(home.items[0].subtitle, 'Blender');
  assert.equal(home.items[0].duration, 635);
  assert.equal(home.items[0].publishedAt, '2026-11-20T12:00:00.000Z');
  assert.equal(home.items[0].poster, 'https://i.ytimg.com/vi/aqz-KE-bpKQ/hqdefault.jpg');
  assert.equal(f.created[0].options.client_type, 'TVHTML5', 'the TV app token only works on TV-client requests');
  assert.deepEqual(f.created[0].browses[0], { endpoint: '/browse', args: { browseId: 'FEwhat_to_watch' } });
  assert.ok(home.nextPageToken);
  assert.equal(f.fetchCalls[0].body.grant_type, 'refresh_token');
  assert.deepEqual(f.saved[0], { tvAccessToken: 'fresh', tvExpiresAt: NOW + 3600000 });
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].session.oauth.oauth2_tokens.access_token, 'fresh');
  assert.deepEqual(f.created[0].session.oauth.oauth2_tokens.client, { client_id: 'tv-client', client_secret: 'tv-secret' });
  const page2 = await f.service.home(f.req, c, home.nextPageToken);
  assert.deepEqual(page2.items.map(i => i.id), ['MF1qEhBSfq4']);
  assert.deepEqual(f.created[0].browses[1], { endpoint: '/browse', args: { continuation: 'home-page-2' } });
  assert.equal(page2.nextPageToken, null);
  await assert.rejects(f.service.home(f.req, c, home.nextPageToken), { status: 410 });
  await assert.rejects(f.service.home({ user: { id: 'other' } }, c, 'nope'), { status: 410 });
  const latest = await f.service.subscriptionsFeed(f.req, c);
  assert.equal(latest.items[0].publishedAt, '2026-11-22T12:00:00.000Z');
  assert.equal(latest.items[0].subtitle, 'Scott Manley');
  assert.equal(latest.items[1].contentKind, 'short');
  const watched = (await f.service.history(f.req, c)).items[0];
  assert.equal(watched.title, 'Watched'); assert.equal(watched.contentKind, 'live'); assert.equal(watched.duration, undefined);
  const channelsPage = await f.service.channels(f.req, c);
  assert.deepEqual(channelsPage.channels, [{ id: 'UCSMOQeBJ2RAnuFungnQOxLg', title: 'Blender', description: '', thumbnail: 'https://yt3.googleusercontent.com/avatar=s176', subtitle: '1.73M subscribers' }]);
  assert.deepEqual((await f.service.playlists(f.req, c)).playlists, [
    { id: 'WL', title: 'Watch later', thumbnail: 'https://i.ytimg.com/vi/WL/hqdefault.jpg', videoCount: 33 },
    { id: 'PLa1F2ddGya_-UvuAqHAksYnB0qL9yWDO6', title: 'Fundamentals', thumbnail: 'https://i.ytimg.com/vi/PLa1F2ddGya_-UvuAqHAksYnB0qL9yWDO6/hqdefault.jpg', videoCount: 43 },
  ]);
  const search = await f.service.search(f.req, c, '  blender ');
  assert.equal(search.items[0].title, 'Result for blender'); assert.equal(search.channels.length, 1);
  assert.deepEqual(await f.service.search(f.req, c, ''), { items: [], channels: [], nextPageToken: null });
  const channel = await f.service.channelVideos(f.req, c, 'UCSMOQeBJ2RAnuFungnQOxLg');
  assert.equal(channel.items[0].title, 'Channel upload', 'public channel uploads come from the anonymous web client, newest first');
  assert.equal(channel.items[0].subtitle, 'Blender'); assert.equal(channel.items[0].channelId, 'UCSMOQeBJ2RAnuFungnQOxLg');
  assert.equal(f.created.length, 2, 'channel pages use the anonymous client');
  assert.equal(f.created[1].options.retrieve_player, false, 'which needs no player script to read a page'); assert.equal(f.created[1].browses.length, 1, 'and one request');
  await assert.rejects(f.service.channelVideos(f.req, c, 'bad'), { status: 400 });
  const lesson = (await f.service.playlistVideos(f.req, c, 'WL')).items[0];
  assert.equal(lesson.title, 'Lesson 1'); assert.equal(lesson.subtitle, 'ThoracicSurgeons');
  assert.equal(f.fetchCalls.length, 1);
});

test('with a proof-of-origin token provider the anonymous client carries a token bound to its visitor data', async () => {
  let calls = 0;
  const f = fixture({ potProviderUrl: 'http://pot:4416/', info: (_client, yt) => ({ playability_status: { status: yt.options.visitor_data === 'visitor-2' ? 'OK' : 'LOGIN_REQUIRED', reason: '' }, basic_info: {}, streaming_data: yt.options.visitor_data === 'visitor-2' ? streaming() : undefined }) });
  assert.equal(f.service.potConfigured(), true);
  const resolved = await f.service.resolve(f.req, { id: 'c2', type: 'youtube', config: { apiKey: 'k' } }, 'aqz-KE-bpKQ');
  assert.equal(resolved.via, 'innertube-visionos');
  assert.equal(f.fetchCalls[0].url, 'http://pot:4416/get_pot');
  assert.deepEqual(f.fetchCalls[0].body, { content_binding: 'visitor-1' });
  assert.equal(f.created[0].options.visitor_data, 'visitor-1');
  assert.equal(f.created[0].options.po_token, 'pot-for-visitor-1');
  // The bot check renews the visitor data and its token once, then visionOS succeeds.
  assert.deepEqual(f.created.map(yt => yt.options.po_token), ['pot-for-visitor-1', 'pot-for-visitor-2']);
  assert.equal(f.fetchCalls.length, 2, 'one token per visitor data');
  void calls;
  const none = fixture({ info: () => ({ playability_status: { status: 'LOGIN_REQUIRED' }, basic_info: {} }) });
  assert.equal(none.service.potConfigured(), false);
  assert.equal(await none.service.resolve(none.req, { id: 'c2', type: 'youtube', config: {} }, 'aqz-KE-bpKQ'), null, 'without a provider only visionOS is tried');
  assert.ok(none.created.every(yt => !yt.options.po_token));
});

test('rawTvPage reads tiles and continuation tokens out of a TV browse response', () => {
  const page = rawTvPage(tvResponse([rawTile('aqz-KE-bpKQ', 'Tile <b>title</b>', [[{ run: 'Author' }], ['1 view']], { badge: '1:00:00' })], 'next-token'));
  assert.equal(page.continuation, 'next-token');
  assert.equal(page.tiles.length, 1);
  const item = videoItem(page.tiles[0], { connectionId: 'c1' }, NOW);
  assert.equal(item.title, 'Tile title'); assert.equal(item.subtitle, 'Author'); assert.equal(item.duration, 3600);
  assert.deepEqual(rawTvPage({ contents: {} }), { tiles: [], continuation: null });
  assert.equal(rawTvPage({ continuationCommand: { token: 'x'.repeat(5000) } }).continuation?.length, 5000, 'tokens grow with every page of a list');
  assert.equal(rawTvPage({ continuationCommand: { token: 'x'.repeat(20000) } }).continuation, null);
});

test('browsing without a completed sign-in asks for it, and a revoked refresh token asks to reconnect', async () => {
  const none = fixture();
  await assert.rejects(none.service.home(none.req, none.connections.get('c1')), { status: 409, message: SIGN_IN_REQUIRED });
  const revoked = fixture({ config: { tvRefreshToken: 'rt', tvExpiresAt: 0 }, fetchResponses: [{ status: 400, body: { error: 'invalid_grant' } }] });
  await assert.rejects(revoked.service.home(revoked.req, revoked.connections.get('c1')), error => error.status === 409 && /sign in on this screen again/.test(error.message));
  assert.equal(revoked.created.length, 0);
});

test('stream resolution prefers the signed-in TV client at the older player version, falls back to anonymous visionOS with page visitor data, defers live videos and gives up on SABR-only data', async () => {
  const statuses = { TV: 'OK', VISIONOS: 'OK' };
  const infoFor = (client) => ({ playability_status: { status: statuses[client], reason: statuses[client] === 'OK' ? '' : 'Sign in to confirm you’re not a bot' }, basic_info: { title: 'Big Buck Bunny', is_live: false }, streaming_data: statuses[client] === 'OK' ? streaming() : undefined });
  const f = fixture({ config: { tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: NOW + 3600000 }, info: infoFor });
  const c = f.connections.get('c1');
  const resolved = await f.service.resolve(f.req, c, 'aqz-KE-bpKQ');
  assert.equal(resolved.via, 'innertube-tv');
  assert.equal(resolved.video.url, 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&n=ok');
  assert.equal(resolved.audio.url, 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&n=ok');
  assert.equal(resolved.isLive, false);
  assert.deepEqual(f.created[0].calls, [['getBasicInfo', 'aqz-KE-bpKQ', undefined]], 'the player session is not overridden back to the current TV client');
  assert.equal(f.created[0].options.client_type, 'TVHTML5');
  assert.deepEqual(f.created[0].session.context.client, { clientName: 'TVHTML5', ...TV_PLAYER_CLIENT }, 'the player session declares the TV version that still returns plain URLs');
  assert.equal(await f.service.resolve(f.req, c, 'aqz-KE-bpKQ'), resolved, 'reopening the video reuses its stream URLs');
  assert.equal(f.created[0].calls.length, 1, 'without asking YouTube again');
  f.service.forget(c, 'aqz-KE-bpKQ');
  statuses.TV = 'LOGIN_REQUIRED';
  const anonymous = await f.service.resolve(f.req, c, 'aqz-KE-bpKQ');
  assert.equal(anonymous.via, 'innertube-visionos');
  assert.equal(f.created.length, 2, 'anonymous client is separate from the signed-in one');
  assert.equal(f.created[1].session.logged_in, false);
  assert.equal(f.created[1].options.visitor_data, 'visitor-1', 'anonymous client carries visitor data from a page view');
  // Connections without InnerTube sign-in skip the TV attempt entirely and reuse the anonymous client.
  const anon = await f.service.resolve(f.req, { id: 'c2', type: 'youtube', config: { apiKey: 'k' } }, 'aqz-KE-bpKQ');
  assert.equal(anon.via, 'innertube-visionos');
  assert.equal(f.created.length, 2);
  // A bot check on stale visitor data mints fresh visitor data once and retries.
  statuses.VISIONOS = 'LOGIN_REQUIRED';
  const seen = [];
  const f2 = fixture({ config: { tvRefreshToken: undefined }, info: (_client, yt) => { seen.push(yt.options.visitor_data); return yt.options.visitor_data === 'visitor-2' ? { playability_status: { status: 'OK' }, basic_info: {}, streaming_data: streaming() } : { playability_status: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' }, basic_info: {} }; } });
  const retried = await f2.service.resolve(f2.req, f2.connections.get('c1'), 'aqz-KE-bpKQ');
  assert.equal(retried.via, 'innertube-visionos');
  assert.deepEqual(seen, ['visitor-1', 'visitor-2']);
  statuses.VISIONOS = 'UNPLAYABLE';
  f.service.forget(c, 'aqz-KE-bpKQ');
  assert.equal(await f.service.resolve(f.req, c, 'aqz-KE-bpKQ'), null);
  await assert.rejects(f.service.resolve(f.req, c, 'nope'), { status: 400 });
  const live = fixture({ info: () => ({ playability_status: { status: 'OK' }, basic_info: { is_live: true }, streaming_data: streaming() }) });
  assert.deepEqual((await live.service.resolve(live.req, live.connections.get('c1'), 'aqz-KE-bpKQ')).isLive, true);
  const sabr = fixture({ info: () => { const data = streaming(); data.adaptive_formats.forEach(x => { delete x.url; }); return { playability_status: { status: 'OK' }, basic_info: {}, streaming_data: data }; } });
  assert.equal(await sabr.service.resolve(sabr.req, sabr.connections.get('c1'), 'aqz-KE-bpKQ'), null);
  assert.equal(sabr.created.length, 1, 'without a SABR bridge the current TV client is never asked');
  const probed = [];
  const limited = fixture({ config: { tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: NOW + 3600000 }, info: () => ({ playability_status: { status: 'OK' }, basic_info: {}, streaming_data: streaming() }), probe: async url => { probed.push(url); return false; } });
  assert.equal((await limited.service.resolve(limited.req, limited.connections.get('c1'), 'aqz-KE-bpKQ')).via, 'innertube-tv', 'signed-in TV URLs serve any range and are not checked first');
  assert.deepEqual(probed, []);
  assert.equal(await limited.service.resolve(limited.req, { id: 'c2', type: 'youtube', config: {} }, 'aqz-KE-bpKQ'), null, 'anonymous URLs that refuse mid-file ranges are not handed to the player');
  assert.equal(probed.length, 2);
  const foreign = fixture({ info: () => ({ playability_status: { status: 'OK' }, basic_info: {}, streaming_data: { adaptive_formats: [ { ...format(137, 'video/mp4; codecs="avc1"', { height: 720 }), decipher: async () => 'https://evil.example/video' }, format(140, 'audio/mp4; codecs="mp4a"') ] } }) });
  assert.equal(await foreign.service.resolve(foreign.req, foreign.connections.get('c1'), 'aqz-KE-bpKQ'), null);
});

async function routesFixture(mode) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 'owner' }; next(); });
  const connections = new Map([['c1', { id: 'c1', type: 'youtube', name: 'YouTube', config: { authMode: mode } }]]);
  const service = {
    mode: c => c.config.authMode === 'innertube', signedIn: () => true,
    startSignIn: async () => ({ status: 'pending', userCode: 'CODE' }), signInStatus: async () => ({ status: 'pending' }), cancelSignIn: () => {}, signOut: async () => {},
    home: async (_req, c, token) => ({ items: [{ id: 'aqz-KE-bpKQ', title: token ? 'page 2' : 'page 1', poster: 'https://i.ytimg.com/vi/aqz-KE-bpKQ/hq720.jpg' }], nextPageToken: token ? null : 'tok' }),
    search: async (_req, _c, q) => ({ items: [], channels: [{ id: 'UCSMOQeBJ2RAnuFungnQOxLg', title: q, thumbnail: 'https://yt3.ggpht.com/a' }], nextPageToken: null }),
    history: async () => ({ items: [] }), subscriptionsFeed: async () => ({ items: [] }), channels: async () => ({ channels: [] }), playlists: async () => ({ playlists: [] }),
    channelVideos: async () => ({ items: [] }), playlistVideos: async () => ({ items: [] }),
  };
  const route = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  registerInnertubeRoutes(app, { connection: (_req, id) => { const c = connections.get(id); if (!c) throw Object.assign(new Error('missing'), { status: 404 }); return c; }, route, art: (_req, _c, url) => url ? `/api/media/a_${Buffer.from(url).toString('base64url')}` : undefined, service });
  app.get('/api/youtube/:connectionId/home', (_req, res) => res.status(409).json({ error: 'data api fallthrough' }));
  app.get('/api/youtube/:connectionId/search', (_req, res) => res.json({ dataApi: true }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { request: (path, init) => fetch(base + path, init), close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}

test('routes serve InnerTube connections with proxied artwork and fall through to the Data API handlers otherwise', async t => {
  const inner = await routesFixture('innertube'); t.after(inner.close);
  const home = await (await inner.request('/api/youtube/c1/home')).json();
  assert.equal(home.items[0].title, 'page 1'); assert.ok(home.items[0].poster.startsWith('/api/media/a_')); assert.equal(home.nextPageToken, 'tok');
  assert.equal((await (await inner.request('/api/youtube/c1/home?pageToken=tok')).json()).items[0].title, 'page 2');
  assert.equal((await inner.request('/api/youtube/c1/home?pageToken=not%20valid!')).status, 400);
  const search = await (await inner.request('/api/youtube/c1/search?q=blender')).json();
  assert.equal(search.channels[0].title, 'blender'); assert.ok(search.channels[0].thumbnail.startsWith('/api/media/a_'));
  assert.deepEqual(await (await inner.request('/api/youtube/c1/signin/start', { method: 'POST' })).json(), { status: 'pending', userCode: 'CODE' });
  assert.equal((await inner.request('/api/youtube/c1/feed')).status, 200);
  assert.equal((await inner.request('/api/youtube/missing/home')).status, 404);
  const data = await routesFixture('apiKey'); t.after(data.close);
  assert.equal((await data.request('/api/youtube/c1/home')).status, 409);
  assert.deepEqual(await (await data.request('/api/youtube/c1/search?q=x')).json(), { dataApi: true });
  assert.equal((await data.request('/api/youtube/c1/signin/start', { method: 'POST' })).status, 404);
});

test('when the older TV player client also gets SABR-only data, the current TV client opens a SABR session before anonymous clients are tried', async () => {
  const opened = [];
  const bridge = { open: async (key, run) => { opened.push({ key, run }); return { video: 'video-spool', audio: 'audio-spool' }; } };
  const sabrOnly = () => { const data = streaming(); data.adaptive_formats.forEach(x => { delete x.url; }); data.server_abr_streaming_url = 'https://rr1---sn-test.googlevideo.com/videoplayback?sabr=1'; return data; };
  const infoFor = client => client === 'TV' ? { playability_status: { status: 'OK' }, basic_info: { title: 'Adaptive only' }, streaming_data: sabrOnly(), player_config: {} } : { playability_status: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' }, basic_info: {} };
  const f = fixture({ config: { tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: NOW + 3600000 }, info: infoFor, sabr: bridge });
  const resolved = await f.service.resolve(f.req, f.connections.get('c1'), 'aqz-KE-bpKQ');
  assert.equal(resolved.via, 'innertube-sabr');
  assert.deepEqual(resolved.video, { spool: 'video-spool' });
  assert.deepEqual(opened.map(o => o.key), ['c1:aqz-KE-bpKQ:1080']);
  assert.deepEqual(f.created.map(yt => yt.calls), [[['getBasicInfo', 'aqz-KE-bpKQ', undefined]], [['getBasicInfo', 'aqz-KE-bpKQ', 'TV']], [['getBasicInfo', 'aqz-KE-bpKQ', 'VISIONOS']], [['getBasicInfo', 'aqz-KE-bpKQ', 'VISIONOS']]], 'player session, then the current TV client for SABR, then visionOS (rebuilt once with fresh visitor data)');
  assert.equal(f.created[1].session.context.client.clientVersion, '7.20260311.12.00', 'the SABR session keeps the current TV client');
  // With YOUTUBE_SABR=prefer the SABR session opens as soon as the plain TV path fails, before any anonymous client.
  const preferred = fixture({ config: { tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: NOW + 3600000 }, info: infoFor, sabr: bridge, sabrMode: 'prefer' });
  assert.equal((await preferred.service.resolve(preferred.req, preferred.connections.get('c1'), 'aqz-KE-bpKQ')).via, 'innertube-sabr');
  assert.equal(preferred.created.length, 2, 'no anonymous client was created');
  // Plain URLs from the older TV client still win over SABR whatever the mode.
  const plain = fixture({ config: { tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: NOW + 3600000 }, info: () => ({ playability_status: { status: 'OK' }, basic_info: {}, streaming_data: streaming() }), sabr: bridge, sabrMode: 'prefer' });
  assert.equal((await plain.service.resolve(plain.req, plain.connections.get('c1'), 'aqz-KE-bpKQ')).via, 'innertube-tv');
  assert.equal(plain.created.length, 1);
});

test('a live broadcast for a signed-in connection is relayed from the older TV client segment URLs instead of going to yt-dlp', async () => {
  const sessions = [];
  const liveSession = options => { const session = { options }; sessions.push(session); return session; };
  const liveInfo = () => { const data = streaming(); data.adaptive_formats.forEach(f => { f.target_duration_sec = 2; }); return { playability_status: { status: 'OK' }, basic_info: { title: 'Harbor cam', is_live: true }, streaming_data: data }; };
  const f = fixture({ config: { tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: NOW + 3600000 }, info: liveInfo, liveSession });
  const resolved = await f.service.resolve(f.req, f.connections.get('c1'), 'aqz-KE-bpKQ');
  assert.equal(resolved.isLive, true);
  assert.equal(resolved.via, 'innertube-tv-live');
  assert.equal(resolved.live, sessions[0]);
  assert.equal(sessions[0].options.video.url, 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&n=ok');
  assert.equal(sessions[0].options.audio.url, 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&n=ok');
  assert.equal(sessions[0].options.targetDurationSec, 2);
  assert.deepEqual(f.created[0].calls, [['getBasicInfo', 'aqz-KE-bpKQ', undefined]], 'asked as the older TV client, nothing else');
  assert.deepEqual(await sessions[0].options.refresh(), { video: { url: 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&n=ok', itag: 137 }, audio: { url: 'https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&n=ok', itag: 140 } }, 'refresh asks the same client for the same itags');
  // Without sign-in a live broadcast still defers to the yt-dlp path.
  const anonymous = fixture({ info: liveInfo, liveSession });
  assert.deepEqual(await anonymous.service.resolve(anonymous.req, anonymous.connections.get('c1'), 'aqz-KE-bpKQ'), { isLive: true, info: { title: 'Harbor cam', is_live: true } });
  assert.equal(sessions.length, 1);
});
