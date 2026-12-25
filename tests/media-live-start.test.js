import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { countFromLess, LIVE_START_SEGMENTS, trimLivePlaylist } from '../server/media.js';

const rolling = (first, count, extra = '') =>
  ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:6', `#EXT-X-MEDIA-SEQUENCE:${first}`, ...extra ? [extra] : [],
    ...Array.from({ length: count }, (_, i) => `#EXTINF:6.000,\nseg${first + i}.ts`), ''].join('\n');
const segments = (text) => text.split(/\r?\n/).filter((line) => line && !line.startsWith('#'));

test('a starting viewer gets a live playlist that begins where playback begins', () => {
  assert.equal(LIVE_START_SEGMENTS, 2, 'must match the player engine, which joins two segments behind the newest');
  const trimmed = trimLivePlaylist(rolling(40, 6));
  assert.deepEqual(segments(trimmed), ['seg44.ts', 'seg45.ts']);
  assert.match(trimmed, /^#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:44\n#EXTINF:6\.000,\nseg44\.ts\n/);
  assert.equal(trimmed.match(/#EXTINF/g).length, 2);
  assert.equal(trimmed.match(/#EXT-X-MEDIA-SEQUENCE/g).length, 1);
  // The segments keep the numbers the provider gave them, so a later, complete playlist continues the same timeline.
  assert.deepEqual(segments(trimLivePlaylist(rolling(41, 6))), ['seg45.ts', 'seg46.ts']);
  assert.match(trimLivePlaylist(rolling(41, 6)), /#EXT-X-MEDIA-SEQUENCE:45\n/);
});

test('trimming keeps each segment with its own tags and copes with provider formatting', () => {
  const dated = ['#EXTM3U', '#EXT-X-TARGETDURATION:4',
    ...[0, 1, 2, 3].flatMap((i) => [`#EXT-X-PROGRAM-DATE-TIME:2025-01-01T00:00:0${i * 2}Z`, '#EXTINF:4.0,', `https://cdn.example/s${i}.ts?token=a,b`])].join('\r\n');
  const trimmed = trimLivePlaylist(dated);
  // No media sequence means the list starts at zero: say where the shortened one starts.
  assert.match(trimmed, /^#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:2\n#EXT-X-TARGETDURATION:4\n#EXT-X-PROGRAM-DATE-TIME:2025-01-01T00:00:04Z\n#EXTINF:4\.0,\nhttps:\/\/cdn\.example\/s2\.ts\?token=a,b\n/);
  assert.deepEqual(segments(trimmed), ['https://cdn.example/s2.ts?token=a,b', 'https://cdn.example/s3.ts?token=a,b']);
  assert.equal(trimmed.match(/#EXT-X-PROGRAM-DATE-TIME/g).length, 2);
  assert.deepEqual(segments(trimLivePlaylist(rolling(7, 5), 3)), ['seg9.ts', 'seg10.ts', 'seg11.ts']);
  assert.deepEqual(segments(trimLivePlaylist(rolling(7, 3))), ['seg8.ts', 'seg9.ts']);
});

test('playlists that are not a plain rolling live list are left exactly as they are', () => {
  // Already as short as the start needs.
  assert.equal(trimLivePlaylist(rolling(3, 2)), null);
  assert.equal(trimLivePlaylist(rolling(3, 1)), null);
  // Films, recordings and finished broadcasts start from their beginning.
  assert.equal(trimLivePlaylist(rolling(0, 6) + '#EXT-X-ENDLIST\n'), null);
  assert.equal(trimLivePlaylist(rolling(0, 6, '#EXT-X-PLAYLIST-TYPE:EVENT')), null);
  assert.equal(trimLivePlaylist(rolling(0, 6, '#EXT-X-PLAYLIST-TYPE:VOD')), null);
  // Tags that apply to the segments after them cannot be cut away safely.
  assert.equal(trimLivePlaylist(rolling(0, 6, '#EXT-X-KEY:METHOD=AES-128,URI="key"')), null);
  assert.equal(trimLivePlaylist(rolling(0, 6, '#EXT-X-MAP:URI="init.mp4"')), null);
  assert.equal(trimLivePlaylist(rolling(0, 6, '#EXT-X-DISCONTINUITY-SEQUENCE:3')), null);
  assert.equal(trimLivePlaylist(rolling(0, 6).replace('#EXTINF:6.000,\nseg3.ts', '#EXT-X-DISCONTINUITY\n#EXTINF:6.000,\nseg3.ts')), null);
  assert.equal(trimLivePlaylist(rolling(0, 6).replace('#EXTINF:6.000,\nseg3.ts', '#EXTINF:6.000,\n#EXT-X-BYTERANGE:100@0\nseg3.ts')), null);
  assert.equal(trimLivePlaylist(rolling(0, 6) + '#EXT-X-PART:DURATION=1,URI="part.ts"\n'), null);
  // A list of qualities, not of segments.
  assert.equal(trimLivePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\nmid.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3\nhigh.m3u8\n'), null);
  // Anything unexpected.
  assert.equal(trimLivePlaylist('<html>Not a playlist</html>'), null);
  assert.equal(trimLivePlaylist('#EXTM3U\nseg1.ts\nseg2.ts\nseg3.ts\n'), null);
  assert.equal(trimLivePlaylist(rolling(0, 6).replace('#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-MEDIA-SEQUENCE:soon')), null);
  assert.equal(trimLivePlaylist(rolling(0, 6) + '#EXTINF:6.000,\n'), null);
  assert.equal(trimLivePlaylist(rolling(0, 6), 0), null);
});

test('a provider that counts segments by the clock is counted from less, and steadily', () => {
  const number = (text) => Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)[1]), list = {};
  // The player's clock begins at this number times the length of a segment, in microseconds. A decoder takes 2^53 at most.
  assert.ok(1798211197 * 6 * 1e6 > Number.MAX_SAFE_INTEGER);
  const from = number(countFromLess(rolling(1798211197, 6), list));
  assert.ok(from < 1e6);
  assert.equal(countFromLess(rolling(1798211197, 6), {}), rolling(1798211197, 6).replace('1798211197', String(from)), 'nothing else is changed');
  assert.equal(number(countFromLess(rolling(1798211203, 6), list)), from + 6);
  // Past a round number the count goes on.
  const late = {}; assert.equal(number(countFromLess(rolling(1798999998, 6), late)), 999998); assert.equal(number(countFromLess(rolling(1799000003, 6), late)), 1000003);
  // The provider starts the channel again and counts from the beginning, or from an earlier time.
  assert.equal(number(countFromLess(rolling(4, 6), late)), 4); assert.equal(number(countFromLess(rolling(1700000007, 6), late)), 7);
  // Microseconds, as FFmpeg can count too.
  assert.ok(number(countFromLess(rolling(1798211197000000, 3), {})) < 1e6);
  for (const as of [rolling(40, 6), rolling(999999, 6), '#EXTM3U\n#EXTINF:6,\na.ts\n', '<html>', rolling(1798211197, 6, '#EXT-X-KEY:METHOD=AES-128,URI="key"')]) assert.equal(countFromLess(as, {}), as);
  for (const key of ['#EXT-X-KEY:METHOD=AES-128,URI="key",IV=0x01', '#EXT-X-KEY:METHOD=NONE']) assert.equal(number(countFromLess(rolling(1798211197, 6, key), {})), from, key);
});

test('the relay shortens a live playlist only until the viewer has asked for a segment', async () => {
  const { default: express } = await import('express');
  const { createMediaService } = await import('../server/media.js');
  let first = 100, playlistReads = 0;
  const provider = http.createServer((request, response) => {
    if (request.url === '/live.m3u8') { playlistReads++; response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }); response.end(rolling(first, 6)); }
    else if (request.url === '/master.m3u8') { response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }); response.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000\n/live.m3u8\n'); }
    else if (request.url === '/clock.m3u8') { response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }); response.end(rolling(1798211000 + first, 6)); }
    else if (request.url === '/film.m3u8') { response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }); response.end(rolling(0, 6) + '#EXT-X-ENDLIST\n'); }
    else { response.writeHead(200, { 'Content-Type': 'video/mp2t' }); response.end(request.url); }
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const original = http.request;
  // Keep DNS/address validation intact; route the transport to this owned server.
  http.request = (url, options, callback) => original(new URL(`http://127.0.0.1:${provider.address().port}${url.pathname}`), { ...options, lookup: undefined }, callback);
  const service = createMediaService({ getProfileId: () => 'profile', getConnection: () => null }), app = express();
  app.use((req, _res, next) => { req.user = { id: 'viewer' }; next(); });
  app.get('/api/media/:token', service.handler);
  app.use((error, _req, res, _next) => res.status(error.status || 500).end());
  const viewer = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => viewer.once('listening', resolve));
  const base = `http://127.0.0.1:${viewer.address().port}`, req = { user: { id: 'viewer' } };
  const read = async (path) => { const response = await fetch(base + path); assert.equal(response.status, 200); return response.text(); };
  const names = async (playlist) => Promise.all(segments(playlist).map(read));
  try {
    const live = service.register(req, null, { url: 'http://203.0.113.21/live.m3u8', kind: 'hls' });
    // The player's two start-up reads see the same short list and cost the provider one request.
    const starting = await read(live);
    assert.match(starting, /#EXT-X-MEDIA-SEQUENCE:104\n/);
    assert.equal(segments(starting).length, 2);
    assert.equal(await read(live), starting);
    assert.equal(playlistReads, 1);
    // Every line still goes through the relay, and the two links lead to the two newest segments.
    assert.ok(segments(starting).every((line) => line.startsWith('/api/media/m_')));
    assert.deepEqual(await names(starting), ['/seg104.ts', '/seg105.ts']);
    // From the first segment on, refreshes carry the provider's whole window, with the same links for the segments already known.
    first = 101;
    const playing = await read(live);
    assert.equal(playlistReads, 2);
    assert.match(playing, /#EXT-X-MEDIA-SEQUENCE:101\n/);
    assert.equal(segments(playing).length, 6);
    assert.deepEqual(segments(playing).slice(3, 5), segments(starting));
    assert.deepEqual(await names(playing), [101, 102, 103, 104, 105, 106].map((n) => `/seg${n}.ts`));
    // Another viewer of the same channel starts with their own short list.
    const second = await read(service.register(req, null, { url: 'http://203.0.113.21/live.m3u8', kind: 'hls' }));
    assert.match(second, /#EXT-X-MEDIA-SEQUENCE:105\n/);
    assert.equal(segments(second).length, 2);
    // A playlist reached through a list of qualities is relayed whole, as before.
    const quality = segments(await read(service.register(req, null, { url: 'http://203.0.113.21/master.m3u8', kind: 'hls' })));
    assert.equal(quality.length, 1);
    assert.equal(segments(await read(quality[0])).length, 6);
    // Numbers taken from the clock reach the player small, and count on from there.
    const clock = service.register(req, null, { url: 'http://203.0.113.21/clock.m3u8', kind: 'hls' });
    const begun = await read(clock); assert.match(begun, /#EXT-X-MEDIA-SEQUENCE:211105\n/); assert.deepEqual(await names(begun), ['/seg1798211105.ts', '/seg1798211106.ts']);
    first = 102; assert.match(await read(clock), /#EXT-X-MEDIA-SEQUENCE:211102\n/);
    // A finished playlist is relayed whole.
    assert.equal(segments(await read(service.register(req, null, { url: 'http://203.0.113.21/film.m3u8', kind: 'hls' }))).length, 6);
  } finally {
    http.request = original;
    provider.closeAllConnections(); viewer.closeAllConnections();
    await Promise.all([new Promise((resolve) => provider.close(resolve)), new Promise((resolve) => viewer.close(resolve))]);
  }
});
