import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { requestRemote } from '../server/media.js';
import { registerProviderRoutes } from '../server/providers.js';
import { mkv, RECORDS, track } from './fixtures/films.js';

const film = (video, record, sound) => mkv({ tracks: [track(1, video, { record }), track(2, sound)], pictureBytes: 20_000 }).bytes;
const FILMS = { 1: film('V_MPEG4/ISO/AVC', RECORDS.h264, 'A_AAC'), 2: film('V_MPEGH/ISO/HEVC', RECORDS.hevc, 'A_EAC3'), 3: film('V_MPEG4/ISO/AVC', RECORDS.h264, 'A_AC3') };
FILMS[4] = FILMS[1];
const listen = async (t, handler) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
};
/** Bytes each of which can be told from its neighbours, so that none can go missing or come twice unnoticed. */
const numbered = (size, from = 0) => { const bytes = Buffer.alloc(size); for (let i = 0; i + 4 <= size; i += 4) bytes.writeUInt32BE(from + i, i); return bytes; };
const until = async (condition, what) => { for (let i = 0; i < 400; i++) { if (condition()) return; await delay(5); } assert.fail(what); };

/** The app with a provider and a transcoder that only notes what it is asked and sends `state.sends` bytes without end. */
async function fixture(t, { openingWaitMs, conversionWaitMs, userInfo, extension = 'mkv' } = {}) {
  const state = { log: [], asked: 0, open: 0, most: 0, converting: 0, health: { ok: true, excerpts: true }, status: 200, sends: 188 * 40 };
  const provider = await listen(t, async (req, res) => {
    if (state.refuse > 0) { state.refuse--; return res.writeHead(403).end(); }
    const bytes = FILMS[/(\d+)\.\w+$/.exec(req.url)?.[1]], start = Number(/\d+/.exec(req.headers.range)?.[0]);
    state.most = Math.max(state.most, ++state.open); state.log.push('provider');
    let drained = () => {};
    res.once('close', () => { state.open--; drained(); }).on('drain', () => drained());
    res.writeHead(206, { 'Content-Type': 'video/x-matroska', 'Content-Range': `bytes ${start}-${bytes.length - 1}/${bytes.length}` });
    for (let at = start; at < bytes.length && !res.destroyed; at += 65536) if (!res.write(bytes.subarray(at, at + 65536))) await new Promise((resolve) => { drained = resolve; });
    res.end();
  });
  const transcoder = await listen(t, async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    if (req.url === '/health') return state.health ? res.end(JSON.stringify(state.health)) : undefined;
    state.log.push({ path: req.url, open: state.open, converting: state.converting, ...JSON.parse(text) });
    if (req.url === '/probe') return res.end(JSON.stringify(state.probe));
    state.converting++; res.once('close', () => { state.converting--; });
    if (state.status !== 200) return res.writeHead(state.status).end(JSON.stringify({ error: 'This title could not be converted.' }));
    res.writeHead(200, { 'Content-Type': 'video/mp2t' }).write(numbered(state.sends)); state.more = (bytes) => res.write(bytes); state.finish = (bytes) => res.end(bytes); state.breakOff = () => res.destroy();
  });
  const original = http.request;
  t.mock.method(http, 'request', (url, options, callback) => original(new URL((String(url).startsWith('http://203.0.113.40') ? transcoder : provider) + url.pathname), { ...options, agent: false, lookup: undefined }, callback));
  const app = express(), rows = new Map();
  app.use((req, _res, next) => { req.user = { id: 'owner' }; req.session = { id: req.headers['x-session'] || 'one' }; next(); });
  registerProviderRoutes(app, {
    transcoderUrl: 'http://203.0.113.40:4190', transcoderToken: 'title-playback-test-token-0123456789', openingWaitMs, conversionWaitMs, stars: () => [], getProfileId: () => 'p1',
    getConnection: () => ({ id: '1', type: 'xtream', name: 'tv', config: { url: 'http://203.0.113.10/', username: 'user', password: 'secret' } }),
    readProviderCatalog: (id, name) => rows.get(name) ?? null, writeProviderCatalog: (id, name, _fingerprint, value) => rows.set(name, structuredClone(value)), deleteProviderCatalog: (id, name) => rows.delete(name),
  }, { remoteData: async (url) => {
    if (!new URL(url).searchParams.has('action')) { state.asked++; return { user_info: userInfo }; }
    return { movie_data: { container_extension: extension }, info: { duration_secs: 600 } };
  }, innertube: null, iptvOnDemand: true });
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const base = await listen(t, app);
  const play = async (id, query = '', headers = {}) => { const response = await fetch(`${base}/api/playback?connectionId=1&kind=movie&itemId=${id}${query}`, { headers }); assert.equal(response.status, 200); return response.json(); };
  return { state, base, play, conversions: () => state.log.filter((entry) => entry.path === '/transcode'), rows };
}
const take = async (response, size) => {
  const reader = response.body.getReader(), parts = []; let got = 0;
  while (got < size) { const { value, done } = await reader.read(); if (done) break; parts.push(value); got += value.length; }
  return { got, bytes: Buffer.concat(parts), cancel: () => reader.cancel() };
};

test('a film that plays as it is starts with a transcoder that never answers', async (t) => {
  const { state, base, play } = await fixture(t);
  state.health = null;
  const began = performance.now(), answer = await play(1, '&start=0');
  assert.equal(answer.streamKind, 'direct-file'); assert.equal(answer.opening, true); assert.ok(performance.now() - began < 1500);
  assert.equal((await fetch(`${base}${answer.url}?opening=1`)).status, 200);
  assert.deepEqual(state.log.filter((entry) => entry.path), []); assert.equal(state.most, 1);
});

test('a conversion begins while the answer travels, from the header read here, with the provider free', async (t) => {
  const { state, base, play, conversions } = await fixture(t);
  assert.equal((await play(2)).streamKind, 'continuous-ts');
  await delay(50); assert.equal(conversions().length, 0, "a title's details convert nothing");
  const answer = await play(2, '&start=125');
  assert.equal(answer.startSeconds, 125); assert.equal(answer.durationSeconds, 600);
  await until(() => conversions().length, 'before the player has asked for the stream');
  const [asked] = conversions();
  assert.deepEqual([asked.mode, asked.start, asked.height, asked.open], ['vod', 125, 1080, 0]); assert.ok(asked.viewer && !asked.viewer.includes('one'));
  assert.ok(asked.input.from > 0 && asked.input.size === FILMS[2].length);
  const player = await fetch(base + answer.url);
  assert.equal(player.headers.get('content-type'), 'video/mp2t');
  const { got, cancel } = await take(player, state.sends);
  assert.equal(got, state.sends, 'nothing is missing from the beginning'); assert.equal(conversions().length, 1); assert.equal(state.most, 1);
  // Another place in the same film: the conversion before is over when the next one is asked for.
  await play(2, '&start=300');
  await until(() => conversions().length === 2, 'the next conversion'); await until(() => state.converting === 1, 'only one goes on');
  assert.equal(conversions()[1].viewer, asked.viewer);
  // Somebody else watching the same film is left alone.
  await play(2, '&start=10', { 'x-session': 'two' });
  await until(() => state.converting === 2, 'both go on'); assert.notEqual(conversions()[2].viewer, asked.viewer);
  await cancel().catch(() => {});
});

test('a kind of file that no browser reads is converted whatever is in it, and only the transcoder looks into it', async (t) => {
  const { state, play, conversions } = await fixture(t, { extension: 'avi' }), asked = () => state.log.map((entry) => entry.path).filter(Boolean);
  const facts = (container, codec, sound) => ({ container, durationSeconds: 6367, bitrateKbps: 1847, video: { codec, height: 400, fps: 25, eightBit: true, progressive: true, hdr: null }, audio: { codec: sound } });
  for (const [id, codec, sound, query] of [[1, 'mpeg4', 'ac3', ''], [2, 'h264', 'mp3', ''], [3, 'h264', 'aac', '&compatibility=video&carHeight=720']]) {
    state.probe = facts('avi', codec, sound); state.log.length = 0;
    const answer = await play(id, `&start=0${query}`);
    assert.equal(answer.compatibility, 'vod', codec); assert.equal(answer.durationSeconds, 6367); assert.equal(answer.carModeHeight, query ? 720 : undefined);
    await until(() => conversions().length, 'the conversion should begin');
    assert.deepEqual(asked(), ['/probe', '/transcode']); assert.ok(!state.log.includes('provider'), 'not opened here');
    assert.equal(conversions()[0].copyVideo, undefined, 'the picture in such a file has no times of its own to pass on');
  }
  // Many a file is called something it is not.
  state.probe = facts('mov,mp4,m4a,3gp,3g2,mj2', 'h264', 'aac'); state.log.length = 0;
  assert.equal((await play(4, '&start=0')).streamKind, 'direct-file'); assert.deepEqual(asked(), ['/probe']);
});

test('a conversion nobody comes for ends, and one whose player has gone after a while', async (t) => {
  const { state, base, play } = await fixture(t, { openingWaitMs: 300, conversionWaitMs: 300 });
  await play(2, '&start=60'); await until(() => state.converting === 1, 'it begins'); await until(() => state.converting === 0, 'nobody came');
  const { url } = await play(2, '&start=60'), player = await take(await fetch(base + url), 188);
  await delay(400); assert.equal(state.converting, 1, 'it goes on for its player');
  await player.cancel(); await delay(150); assert.equal(state.converting, 1, 'the player may come back'); await until(() => state.converting === 0, 'the player has gone');
  assert.equal((await fetch(base + url, { headers: { 'X-TesPlay-From': '188' } })).status, 410);
  const other = await play(2, '&start=60'), watching = await take(await fetch(base + other.url), 188); assert.equal(state.converting, 1);
  await watching.cancel(); await fetch(base + other.url, { method: 'DELETE' }); await until(() => state.converting === 0, 'the title was closed');
});

test('a player whose connection broke goes on with the same conversion, at the byte where it stopped', async (t) => {
  const { state, base, play, conversions } = await fixture(t);
  state.sends = 400_000;
  const { url } = await play(2, '&start=60'), before = await take(await fetch(base + url), 100_000), from = (at, headers) => fetch(base + url, { headers: { 'X-TesPlay-From': String(at), ...headers } });
  await before.cancel(); state.more(numbered(4000, 400_000));
  const response = await from(before.got);
  assert.deepEqual([response.status, response.headers.get('x-tesplay-from'), response.headers.get('content-type')], [200, String(before.got), 'video/mp2t']);
  const after = await take(response, 404_000 - before.got);
  assert.ok(Buffer.concat([before.bytes, after.bytes]).equals(numbered(404_000))); assert.equal(conversions().length, 1);
  // The connection before has not noticed that it is gone: the new one takes its place.
  const third = await from(404_000); state.finish(numbered(8, 404_000));
  assert.ok((await take(third, Infinity)).bytes.equals(numbered(8, 404_000)));
  // The end can be heard once more, a place that is not there yet cannot.
  assert.equal((await take(await from(404_008), Infinity)).got, 0);
  const refused = await from(500_000); assert.equal(refused.status, 410); assert.match(refused.headers.get('cache-control'), /no-store/); assert.equal((await refused.arrayBuffer()).byteLength, 0);
  // Opened from the beginning it is converted again.
  await take(await fetch(base + url), 188); assert.equal(conversions().length, 2); assert.equal(state.converting, 1);
});

test('a conversion that waits for its player gives way to whatever the same browser opens next', async (t) => {
  const { state, base, play, conversions } = await fixture(t);
  const leave = async ({ url }) => { await (await take(await fetch(base + url), 188)).cancel(); await delay(50); assert.equal(state.converting, 1, 'it waits'); };
  await leave(await play(2, '&start=60'));
  await play(1, '&start=0', { 'x-session': 'two' }); await delay(50); assert.equal(state.converting, 1, 'another browser is another viewer');
  // The provider goes on counting that connection for a moment. The next film is converted all the same.
  state.refuse = 1;
  const next = await play(3, '&start=0');
  assert.equal(next.streamKind, 'continuous-ts'); assert.equal(state.refuse, 0);
  await until(() => conversions().length === 2, 'the next conversion'); assert.equal(conversions()[1].converting, 0, 'the one before is over by then');
  await leave(next);
  await play(1, '&start=0'); await until(() => state.converting === 0, 'the connection is needed');
});

test('a passed-through picture is asked for by its keyframe, and an older transcoder gets no header', async (t) => {
  const { state, play, conversions } = await fixture(t);
  state.health = { ok: true };
  assert.equal((await play(3, '&start=127')).startSeconds, 120);
  await until(() => conversions().length, 'the conversion');
  const [asked] = conversions();
  assert.equal(asked.copyVideo, true); assert.equal(asked.input, undefined);
  // FFmpeg looks 3/23 s before the place it is given.
  assert.equal(asked.start, 120.133);
});

test('a conversion that fails says why, and the second time has the file looked at again', async (t) => {
  for (const health of [{ ok: true, excerpts: true }, { ok: true }]) {
    const { state, base, play, rows } = await fixture(t), reads = () => state.log.filter((entry) => entry === 'provider').length;
    Object.assign(state, { health, status: 502 });
    const attempt = async () => {
      const before = reads(), { url } = await play(2, '&start=0'), answer = await fetch(base + url);
      assert.equal(answer.status, 502); assert.match((await answer.json()).error, /could not be converted/);
      return reads() > before;
    };
    // The provider may still have counted the reading of the header, so the second attempt does without one. Then the file is in doubt.
    assert.deepEqual([await attempt(), await attempt(), await attempt()], [true, false, true]); assert.equal(rows.size, 0);
    t.mock.restoreAll();
  }
});

test('a conversion that the provider ends does not take the stream back from another screen by itself', async (t) => {
  const { state, base, play } = await fixture(t), FILM = 'kind=movie&itemId=2&start=0', CHANNEL = 'kind=live&itemId=7&compatibility=video';
  const ask = (screen, what, more = '') => fetch(`${base}/api/playback?connectionId=1&${what}${more}`, { headers: { 'x-session': screen } });
  const watch = async (screen, what, more) => { const response = await fetch(base + (await (await ask(screen, what, more)).json()).url, { headers: { 'x-session': screen } }); await take({ body: response.body }, 188); return response; };
  const refused = async (response) => { assert.equal(response.status, 409); const { error } = await response.json(); return error; };
  // Another app cannot be seen. A channel that ends right after it was opened, and then again and again, is left to it.
  for (const more of ['', '&again=1', '&again=1']) { await watch('one', CHANNEL, more); state.finish(); await delay(30); }
  assert.match(await refused(await ask('one', CHANNEL, '&again=1')), /^The provider keeps ending this stream/); assert.equal((await ask('one', CHANNEL)).status, 200);
  for (const [older, newer] of [[FILM, CHANNEL], [CHANNEL, FILM], [CHANNEL, CHANNEL]]) {
    await watch('one', older); const { breakOff } = state;
    await watch('two', newer); breakOff(); await delay(30);
    assert.match(await refused(await ask('one', older, '&again=1')), /^Another screen started watching/);
    assert.equal((await ask('two', newer, '&again=1')).status, 200); assert.equal((await ask('one', older)).status, 200);
  }
  // The transcoder opens a film anew by itself when the provider breaks it off, which ends the channel. Then the film is over.
  await watch('one', FILM); await watch('two', CHANNEL); const running = state.converting;
  state.breakOff(); await until(() => state.converting === running - 2, 'the conversion of the film goes on');
  assert.match(await refused(await ask('one', FILM, '&again=1')), /^Another screen started watching/); assert.equal((await ask('two', CHANNEL, '&again=1')).status, 200);
});

test('two screens watch side by side on an account whose provider allows it', async (t) => {
  const { state, base } = await fixture(t, { userInfo: { auth: 1, max_connections: '2' } }), FILM = 'kind=movie&itemId=2&start=0', CHANNEL = 'kind=live&itemId=7&compatibility=video';
  const ask = (screen, what, more = '') => fetch(`${base}/api/playback?connectionId=1&${what}${more}`, { headers: { 'x-session': screen } });
  const watch = async (screen, what) => take({ body: (await fetch(base + (await (await ask(screen, what)).json()).url, { headers: { 'x-session': screen } })).body }, 188);
  await watch('one', FILM); assert.equal(state.asked, 0); await watch('two', CHANNEL); assert.equal(state.asked, 1);
  state.breakOff(); await delay(30); assert.equal(state.converting, 1, 'the film goes on');
  assert.equal((await ask('two', CHANNEL, '&again=1')).status, 200); assert.equal((await ask('one', FILM, '&again=1')).status, 200); assert.equal(state.asked, 1);
});

test('a stream that stands still because its viewer has paused is not given up', async (t) => {
  const provider = await listen(t, (_req, res) => { res.writeHead(200).write('first'); setTimeout(() => res.end('last'), 900); });
  const original = http.request;
  t.mock.method(http, 'request', (url, options, callback) => original(new URL(provider + url.pathname), { ...options, agent: false, lookup: undefined }, callback));
  const read = async (paused) => { let text = ''; for await (const chunk of await requestRemote('http://203.0.113.10/film', { timeout: 250, paused })) text += chunk; return text; };
  assert.equal(await read(() => true), 'firstlast');
  await assert.rejects(read(() => false));
});

test('a film that a browser can only begin at its start is converted from any other place, and as it is from there', async (t) => {
  const { state, play, conversions } = await fixture(t), kind = async (...asked) => (await play(...asked)).streamKind;
  assert.equal(await kind(1, '&start=0'), 'direct-file'); assert.equal(await kind(1, '&start=300'), 'direct-file');
  const joined = await play(1, '&start=300&convertFrom=1'); assert.deepEqual([joined.streamKind, joined.startSeconds, joined.compatibility], ['continuous-ts', 300, 'vod']);
  await until(() => conversions().length === 1, 'the conversion'); assert.deepEqual([conversions()[0].start, conversions()[0].height, conversions()[0].copyVideo], [300, 1080, undefined]);
  // From now on for everybody, unless there is nothing to convert it.
  assert.equal(await kind(1, '&start=200', { 'x-session': 'two' }), 'continuous-ts'); assert.equal(await kind(1, '&start=0'), 'direct-file'); assert.equal(await kind(1), 'direct-file', 'what its details say');
  // One whose sound has to be converted anyway keeps its picture from the start only.
  const before = conversions().length; await play(3, '&start=300'); await until(() => conversions().length > before, 'passed through'); assert.equal(conversions().at(-1).copyVideo, true);
  const again = conversions().length; await play(3, '&start=300&convertFrom=1'); await until(() => conversions().length > again, 'converted'); assert.equal(conversions().at(-1).copyVideo, undefined); assert.equal(conversions().at(-1).start, 300);
  for (const nonsense of ['2', '-1', '', 'x']) assert.equal(await kind(1, `&start=0&convertFrom=${nonsense}`), 'direct-file');
});
