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
const listen = async (t, handler) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
};
const until = async (condition, what) => { for (let i = 0; i < 400; i++) { if (condition()) return; await delay(5); } assert.fail(what); };

/** The app with a provider and a transcoder that only notes what it is asked and sends `state.sends` bytes without end. */
async function fixture(t, { openingWaitMs } = {}) {
  const state = { log: [], open: 0, most: 0, converting: 0, health: { ok: true, excerpts: true }, status: 200, sends: 188 * 40 };
  const provider = await listen(t, async (req, res) => {
    const bytes = FILMS[/(\d+)\.mkv$/.exec(req.url)?.[1]], start = Number(/\d+/.exec(req.headers.range)?.[0]);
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
    state.converting++; res.once('close', () => { state.converting--; });
    if (state.status !== 200) return res.writeHead(state.status).end(JSON.stringify({ error: 'This title could not be converted.' }));
    res.writeHead(200, { 'Content-Type': 'video/mp2t' }).write(Buffer.alloc(state.sends, 0x47));
  });
  const original = http.request;
  t.mock.method(http, 'request', (url, options, callback) => original(new URL((String(url).startsWith('http://203.0.113.40') ? transcoder : provider) + url.pathname), { ...options, agent: false, lookup: undefined }, callback));
  const app = express(), rows = new Map();
  app.use((req, _res, next) => { req.user = { id: 'owner' }; req.session = { id: req.headers['x-session'] || 'one' }; next(); });
  registerProviderRoutes(app, {
    transcoderUrl: 'http://203.0.113.40:4190', transcoderToken: 'title-playback-test-token-0123456789', openingWaitMs, stars: () => [], getProfileId: () => 'p1',
    getConnection: () => ({ id: '1', type: 'xtream', name: 'tv', config: { url: 'http://203.0.113.10/', username: 'user', password: 'secret' } }),
    readProviderCatalog: (id, name) => rows.get(name) ?? null, writeProviderCatalog: (id, name, _fingerprint, value) => rows.set(name, structuredClone(value)), deleteProviderCatalog: (id, name) => rows.delete(name),
  }, { remoteData: async () => ({ movie_data: { container_extension: 'mkv' }, info: { duration_secs: 600 } }), innertube: null, iptvOnDemand: true });
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const base = await listen(t, app);
  const play = async (id, query = '', headers = {}) => { const response = await fetch(`${base}/api/playback?connectionId=1&kind=movie&itemId=${id}${query}`, { headers }); assert.equal(response.status, 200); return response.json(); };
  return { state, base, play, conversions: () => state.log.filter((entry) => entry.path === '/transcode'), rows };
}
const take = async (response, size) => { const reader = response.body.getReader(); let got = 0; while (got < size) got += (await reader.read()).value.length; return { got, cancel: () => reader.cancel() }; };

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

test('a conversion nobody comes for ends, and one whose player leaves too', async (t) => {
  const { state, base, play } = await fixture(t, { openingWaitMs: 300 });
  await play(2, '&start=60'); await until(() => state.converting === 1, 'it begins'); await until(() => state.converting === 0, 'nobody came');
  const { url } = await play(2, '&start=60'), player = await take(await fetch(base + url), 188);
  await delay(400); assert.equal(state.converting, 1, 'it goes on for its player');
  await player.cancel(); await until(() => state.converting === 0, 'the player left');
  const other = await play(2, '&start=60'); await until(() => state.converting === 1, 'it begins');
  await fetch(base + other.url, { method: 'DELETE' }); await until(() => state.converting === 0, 'the title was closed');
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

test('a conversion that fails says why, and has the file looked at again', async (t) => {
  const { state, base, play, rows } = await fixture(t);
  state.status = 502;
  const { url } = await play(2, '&start=60'); assert.equal(rows.size, 1);
  const answer = await fetch(base + url);
  assert.equal(answer.status, 502); assert.match((await answer.json()).error, /could not be converted/); assert.equal(rows.size, 0);
});

test('a stream that stands still because its viewer has paused is not given up', async (t) => {
  const provider = await listen(t, (_req, res) => { res.writeHead(200).write('first'); setTimeout(() => res.end('last'), 900); });
  const original = http.request;
  t.mock.method(http, 'request', (url, options, callback) => original(new URL(provider + url.pathname), { ...options, agent: false, lookup: undefined }, callback));
  const read = async (paused) => { let text = ''; for await (const chunk of await requestRemote('http://203.0.113.10/film', { timeout: 250, paused })) text += chunk; return text; };
  assert.equal(await read(() => true), 'firstlast');
  await assert.rejects(read(() => false));
});
