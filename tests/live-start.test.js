import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import express from 'express';
import ts from 'typescript';
import { registerProviderRoutes } from '../server/providers.js';
import { firstSegment, LIVE_START_TYPE } from '../server/live-start.js';
import { mayRenew } from '../server/media.js';
import { explainSilence, NOTHING_SENT, OFF_AIR } from '../server/silent-channel.js';

function moduleUrl(path, replacements = {}) {
  let code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  for (const [name, url] of Object.entries(replacements)) code = code.replaceAll(`'${name}'`, `'${url}'`).replaceAll(`"${name}"`, `"${url}"`);
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}
const { requestLive, askLive, liveTickets, playbackPath } = await import(moduleUrl('../src/live-start.ts', { './api': moduleUrl('../src/api.ts') }));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, ms = 3000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) assert.fail(`not in time: ${check}`); await wait(5); } };
const SEGMENT = Buffer.alloc(600_000, 7);

/** An Xtream panel that redirects a channel to a second address with a token, and allows one stream at a time. */
async function panel(t, options = {}) {
  const state = { asked: [], active: 0, most: 0, refused: 0, tokens: new Set(), next: 0, slow: false, ...options };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://panel');
    state.asked.push(url.pathname);
    const token = url.searchParams.get('token');
    if (state.silent && /^\/live\/.*\.m3u8$/.test(url.pathname)) { state.waiting = (state.waiting ?? 0) + 1; return res.once('close', () => { state.waiting--; }); }
    if (state.stream && /^\/live\/.*\.ts$/.test(url.pathname)) return state.stream(res, url.pathname);
    if (/^\/live\/.*\.m3u8$/.test(url.pathname) && !token) {
      if (state.closed) return res.writeHead(403).end('no');
      if (state.leadsTo) return res.writeHead(302, { Location: state.leadsTo, 'Content-Length': 0 }).end();
      if (state.newest) state.tokens.clear();
      const id = `t${++state.next}`; state.tokens.add(id);
      return res.writeHead(302, { Location: `http://203.0.113.21${url.pathname}?token=${id}` }).end();
    }
    if (/^\/live\/.*\.ts$/.test(url.pathname)) {
      res.writeHead(200, { 'Content-Type': 'video/mp2t' }); const timer = setInterval(() => res.write(SEGMENT.subarray(0, 1880)), 10);
      return res.once('close', () => clearInterval(timer));
    }
    if (/\.m3u8$/.test(url.pathname)) {
      if (state.moody > 0) { state.moody--; return res.writeHead(403).end('not now'); }
      if (!state.tokens.has(token)) return res.writeHead(state.expired ?? 403).end('expired');
      return res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(state.playlist?.(token) ??
        `#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:40\n${[40, 41, 42, 43].map((n) => `#EXTINF:10,\n/hls/${token}/${n}.ts\n`).join('')}`);
    }
    if (url.pathname === '/player_api.php' && !url.searchParams.get('action')) return res.end(JSON.stringify({ user_info: { auth: 1, ...state.accounts?.[url.searchParams.get('username')] } }));
    if (url.pathname === '/player_api.php') return res.end(JSON.stringify({ movie_data: { container_extension: 'mp4' }, info: {} }));
    if (url.pathname.startsWith('/movie/')) { if (state.newest) state.tokens.clear(); return res.writeHead(404).end(); }
    if (!state.tokens.has(/^\/hls\/(\w+)\//.exec(url.pathname)?.[1])) return res.writeHead(403).end('token');
    if (state.gone?.(Number(/(\d+)\.ts$/.exec(url.pathname)?.[1]))) return res.writeHead(403).end('gone');
    if (state.active >= 1) { state.refused++; return res.writeHead(403).end('too many'); }
    state.active++; state.most = Math.max(state.most, state.active);
    res.once('close', () => { state.active--; });
    const from = Number(/bytes=(\d+)/.exec(req.headers.range || '')?.[1] || 0);
    res.writeHead(206, { 'Content-Type': 'video/mp2t', 'Content-Length': SEGMENT.length - from, 'Content-Range': `bytes ${from}-${SEGMENT.length - 1}/${SEGMENT.length}` });
    if (state.slow) res.write(SEGMENT.subarray(from, from + 1000)); else res.end(SEGMENT.subarray(from));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const original = http.request;
  // Keep DNS/address validation intact; route the transport to this owned server.
  http.request = (target, settings, callback) => original(new URL(`http://127.0.0.1:${server.address().port}${target.pathname}${target.search}`), { ...settings, lookup: undefined }, callback);
  const app = express(), connections = new Map([['c', { id: 'c', type: 'xtream', name: 'IPTV', config: { url: 'http://203.0.113.20', username: 'viewer', password: 'fixture-password', output: state.output } }], ...Object.keys(state.accounts ?? {}).map((username) => [username, { id: username, type: 'xtream', name: 'IPTV', config: { url: 'http://203.0.113.20', username, password: 'fixture-password' } }])]);
  app.use(express.json(), (req, _res, next) => { req.user = { id: 'owner' }; req.session = { id: req.headers['x-session'] || 'session' }; req.profile = req.headers['x-profile'] || 'p1'; next(); });
  registerProviderRoutes(app, { stars: () => [], getProfileId: (req) => req.profile, getConnection: (_req, id) => connections.get(id), sealMedia: () => '', openMedia: () => null }, { innertube: null, iptvOnDemand: true });
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message, code: error.code }));
  const viewer = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => viewer.once('listening', resolve));
  const base = `http://127.0.0.1:${viewer.address().port}`, oldFetch = globalThis.fetch, oldLocation = globalThis.location;
  state.sent = []; state.base = base; state.fetch = (path, init) => oldFetch(base + path, init);
  globalThis.location = { origin: base, href: `${base}/` };
  globalThis.fetch = (input, init) => { state.sent.push(String(input)); return oldFetch(new URL(String(input), base), init); };
  t.after(async () => {
    http.request = original; globalThis.fetch = oldFetch;
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
    liveTickets([]);
    server.closeAllConnections(); viewer.closeAllConnections();
    await Promise.all([new Promise((resolve) => server.close(resolve)), new Promise((resolve) => viewer.close(resolve))]);
  });
  return state;
}
const channel = (id) => ({ id: String(id), type: 'live', providerType: 'xtream', connectionId: 'c', title: 'Channel', source: 'IPTV' });

const asked = (state) => state.asked.filter((path) => path.startsWith('/hls/')).map((path) => path.split('/').at(-1));

test('one question brings the address, the playlist and the first segment', async (t) => {
  const state = await panel(t), playback = await requestLive(playbackPath(channel(7)), new AbortController().signal);
  assert.equal(playback.type, 'hls'); assert.match(playback.url, /^\/api\/media\/m_/);
  const { text } = await playback.liveStart.playlist, listed = text.split('\n').filter((line) => line.startsWith('/api/media/'));
  assert.equal(listed.length, 2, 'the two newest, where playback begins');
  const { url, response, settled } = await playback.liveStart.segment;
  assert.equal(url, listed[0]); assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), `bytes 0-${SEGMENT.length - 1}/${SEGMENT.length}`); assert.ok(response.headers.get('x-csp-representation-id'));
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), SEGMENT);
  assert.equal(settled(), true, 'the rest could have been asked for by its place');
  assert.deepEqual(asked(state), ['42.ts']); assert.equal(state.sent.length, 1);
  // The same tickets go on working in the usual way.
  assert.equal((await state.fetch(playback.url)).status, 200);
  assert.equal((await (await state.fetch(url, { headers: { Range: 'bytes=0-9' } })).arrayBuffer()).byteLength, SEGMENT.length);
  assert.ok(!JSON.stringify([playback, text]).includes('fixture-password'));
});

test('who does not ask for it gets the plain answer', async (t) => {
  const state = await panel(t), response = await state.fetch('/api/playback?connectionId=c&itemId=7&kind=live');
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.equal((await response.json()).type, 'hls');
  // Neither do a film or a converted channel, which have no playlist.
  assert.match((await state.fetch('/api/playback?connectionId=c&itemId=7&kind=movie&ahead=1')).headers.get('content-type'), /^application\/json/);
  assert.equal(state.asked.filter((path) => path.startsWith('/live/')).length, 0);
  assert.equal((await state.fetch('/api/playback?connectionId=c&itemId=7&kind=live&ahead=1')).headers.get('content-type'), LIVE_START_TYPE);
});

test('the provider’s connection closes at once when the viewer leaves or changes channel', async (t) => {
  const state = await panel(t, { slow: true });
  const stop = new AbortController(), first = await requestLive(playbackPath(channel(7)), stop.signal);
  await first.liveStart.segment; assert.equal(state.active, 1);
  stop.abort();
  await until(() => state.active === 0);
  const second = await requestLive(playbackPath(channel(8)), new AbortController().signal);
  await second.liveStart.segment; assert.equal(state.active, 1);
  liveTickets([second.url]);
  // Changing: the old stream is still open when the new one is asked for, and the panel allows one.
  const third = await requestLive(playbackPath(channel(9)), new AbortController().signal);
  assert.match(state.sent.at(-1), /&replaces=m_[\w-]+$/);
  assert.ok(await third.liveStart.segment);
  assert.equal(state.most, 1); assert.equal(state.refused, 0);
  assert.equal((await state.fetch(second.url)).status, 404, 'the old channel’s tickets are given up');
  third.liveStart.cancel();
  await until(() => state.active === 0);
});

test('a channel of another profile is not ended by naming its ticket', async (t) => {
  const state = await panel(t), mine = await (await state.fetch('/api/playback?connectionId=c&itemId=7&kind=live')).json();
  const other = await state.fetch(`/api/playback?connectionId=c&itemId=8&kind=live&replaces=${mine.url.split('/').at(-1)},nonsense`, { headers: { 'x-profile': 'p2' } });
  assert.equal(other.status, 200);
  assert.equal((await state.fetch(mine.url)).status, 200);
});

test('what the provider refuses is left out and asked for in the usual way', async (t) => {
  const state = await panel(t, { closed: true });
  const refused = await requestLive(playbackPath(channel(7)), new AbortController().signal);
  assert.match(refused.url, /^\/api\/media\//);
  assert.equal(await refused.liveStart.playlist, null); assert.equal(await refused.liveStart.segment, null);
  state.closed = false;
  state.playlist = (token) => `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n/hls/${token}/quality.m3u8\n`;
  const qualities = await requestLive(playbackPath(channel(7)), new AbortController().signal);
  assert.match((await qualities.liveStart.playlist).text, /STREAM-INF/); assert.equal(await qualities.liveStart.segment, null);
  assert.equal(asked(state).length, 0);
  await assert.rejects(requestLive('/playback?connectionId=missing&itemId=1&kind=live', new AbortController().signal), (error) => !!error.message);
});

test('a channel with nothing on it says so within seconds, and is not waited for any longer', async (t) => {
  // Its playlist is never answered. As one stream the provider does not find channel 7, while channel 8 is merely slow.
  let open = 0;
  const state = await panel(t, {
    silent: true, accounts: { several: { max_connections: '4', active_cons: '1' }, one: { max_connections: '1' }, full: { max_connections: '4', active_cons: '4' }, unknown: {} },
    stream: (res, path) => { if (!path.endsWith('/8.ts')) return res.writeHead(404).end(); open++; res.writeHead(200, { 'Content-Type': 'video/mp2t' }); res.write(SEGMENT.subarray(0, 1880)); res.once('close', () => { open--; }); },
  });
  const began = Date.now(), leaving = new AbortController(), ask = (id, connectionId, signal = leaving.signal) => requestLive(playbackPath({ ...channel(id), connectionId }), signal);
  const [off, ...others] = await Promise.all([ask(7, 'several', new AbortController().signal), ask(8, 'several'), ask(7, 'one'), ask(7, 'full'), ask(7, 'unknown')]);
  assert.match(off.url, /^\/api\/media\//); await until(() => state.waiting === 5);
  assert.deepEqual(await off.liveStart.playlist, { nothing: 'This channel is off the air right now.' });
  assert.ok(Date.now() - began < 4000); assert.equal(await off.liveStart.segment, null);
  // Whoever waits for the others goes on waiting, and the stream channel 8 was asked for with is left at once.
  await until(() => state.asked.filter((path) => path === '/player_api.php').length === 5); await until(() => open === 0 && state.waiting === 4); await wait(150);
  assert.equal(await Promise.race([...others.map(({ liveStart }) => liveStart.playlist), 'still waiting']), 'still waiting');
  // Where the account allows one stream, or all of them are in use, or nobody knows, it is not asked for that way.
  assert.deepEqual(state.asked.filter((path) => path.endsWith('.ts')).sort(), ['/live/several/fixture-password/7.ts', '/live/several/fixture-password/8.ts']);
  assert.equal(state.sent.length, 5, 'the page has asked for nothing else');
  leaving.abort(); await until(() => state.waiting === 0);
});

test('the reason for a silence is given as soon as it is clear, or when the wait is over', async () => {
  const never = () => new Promise(() => {}), signal = new AbortController().signal, reason = (asStream) => explainSilence(asStream, signal, 60);
  assert.equal(await reason(async () => 404), OFF_AIR); assert.equal(await reason(async () => 410), OFF_AIR);
  const began = Date.now();
  // Alive, refused for another reason, not to be asked, no answer, and out of reach.
  for (const answer of [async () => 200, async () => 403, async () => null, never, async () => { throw new Error('No.'); }]) assert.equal(await reason(answer), NOTHING_SENT);
  assert.ok(Date.now() - began >= 5 * 55);
  const stop = new AbortController(), waiting = explainSilence(never, stop.signal, 10_000);
  stop.abort(); await assert.rejects(waiting, { name: 'AbortError' });
});

test('an address that leads nowhere is explained, and the server goes on for everybody else', async (t) => {
  const state = await panel(t);
  // Refused between the last byte of the provider's answer and its end, when Node listens to no error of the connection.
  for (const leadsTo of ['http://203.0.113.20/live/viewer/fixture-password/7.m3u8', 'http://127.0.0.1/7.m3u8', 'http://192.168.1.10/7.m3u8', 'http://', 'http://a:b@203.0.113.20/7.m3u8']) {
    state.leadsTo = leadsTo;
    for (let i = 0; i < 3; i++) {
      const start = await requestLive(playbackPath(channel(7)), new AbortController().signal);
      assert.equal(await start.liveStart.playlist, null); assert.equal(await start.liveStart.segment, null);
      const plain = await state.fetch(start.url); assert.ok(plain.status >= 400 && plain.status < 600); assert.ok((await plain.json()).error);
    }
  }
  state.leadsTo = undefined;
  assert.match((await (await requestLive(playbackPath(channel(8)), new AbortController().signal)).liveStart.playlist).text, /#EXTM3U/);
});

test('a segment that is cut off does not pass for a whole one', async (t) => {
  const state = await panel(t, { slow: true }), playback = await requestLive(playbackPath(channel(7)), new AbortController().signal);
  const { response } = await playback.liveStart.segment, reading = response.arrayBuffer();
  state.tokens.clear();
  await state.fetch(playback.url, { method: 'DELETE' });
  await assert.rejects(reading);
});

test('a channel asked for in the tap is not asked for again by the player', async (t) => {
  const state = await panel(t);
  askLive(channel(7), {});
  const playback = await requestLive(playbackPath(channel(7)), new AbortController().signal);
  assert.equal(state.sent.length, 1); assert.ok(await playback.liveStart.segment);
  // Another one than the player turns out to play is given up.
  state.slow = true; askLive(channel(8), {});
  await until(() => state.active === 1);
  const other = await requestLive(playbackPath(channel(9)), new AbortController().signal);
  await until(() => asked(state).length === 3 || state.refused); await other.liveStart.segment;
  assert.equal(state.sent.length, 3); other.liveStart.cancel();
  await until(() => state.active === 0);
  askLive({ ...channel(7), providerType: 'm3u' }, {}); askLive({ ...channel(7), type: 'movie' }, {});
  assert.equal(state.sent.length, 3, 'only Xtream channels');
});

test('a player that goes on after a break takes the provider’s connection from its broken transfer', async (t) => {
  const state = await panel(t, { slow: true });
  const { url } = await (await state.fetch('/api/playback?connectionId=c&itemId=7&kind=live')).json();
  const first = (await (await state.fetch(url)).text()).split('\n').find((line) => line.startsWith('/api/media/'));
  const stuck = await state.fetch(first, { headers: { Range: 'bytes=0-' } }); void stuck.arrayBuffer().catch(() => {});
  assert.equal(state.active, 1); state.slow = false;
  const resumed = await state.fetch(first, { headers: { Range: 'bytes=1000-', 'X-TesPlay-Resume': '1' } });
  assert.equal(resumed.status, 206); assert.equal((await resumed.arrayBuffer()).byteLength, SEGMENT.length - 1000);
  assert.equal(state.most, 1);
});

test('a playlist whose token the provider retired is renewed at the account’s address', async (t) => {
  const state = await panel(t); let url;
  const read = async () => { const answer = await state.fetch(url); return { status: answer.status, text: await answer.text() }; };
  for (const status of [502, 404, 403]) {
    ({ url } = await (await state.fetch('/api/playback?connectionId=c&itemId=7&kind=live')).json());
    assert.equal((await read()).status, 200); const { next } = state;
    state.tokens.clear(); state.expired = status; await wait(1050);
    const again = await read(); assert.equal(again.status, 200); assert.match(again.text, /^#EXTM3U/); assert.equal(state.next, next + 1);
  }
  // Not over and over: a provider that ends it again and again at once has somebody else on the account.
  ({ url } = await (await state.fetch('/api/playback?connectionId=c&itemId=7&kind=live&again=1')).json()); assert.equal((await read()).status, 200);
  state.tokens.clear(); await wait(1050); assert.equal((await read()).status, 200);
  const { next } = state; state.tokens.clear(); await wait(1050);
  const ended = await read(); assert.equal(ended.status, 409); assert.match(JSON.parse(ended.text).error, /keeps ending this stream/); assert.equal(state.next, next);
});

test('whoever chose a channel last keeps the account’s only stream, and the other screen does not take it back', async (t) => {
  const state = await panel(t, { newest: true }), on = (screen) => ({ headers: { 'x-session': screen } });
  const play = (screen, more = '') => state.fetch(`/api/playback?connectionId=c&itemId=7&kind=live${more}`, on(screen));
  const watch = async (screen, more) => { const { url } = await (await play(screen, more)).json(); return async () => { const answer = await state.fetch(url, on(screen)); return { status: answer.status, text: await answer.text() }; }; };
  const one = await watch('one'); assert.equal((await one()).status, 200);
  const two = await watch('two'); assert.equal((await two()).status, 200); assert.equal(state.next, 2);
  await wait(1050);
  const refused = await one(); assert.equal(refused.status, 409);
  assert.equal(JSON.parse(refused.text).code, 'stream-taken'); assert.match(JSON.parse(refused.text).error, /^Another screen started watching/);
  assert.equal((await two()).status, 200);
  // By itself the first screen does not get it back. Its viewer does, and then the second one hears of it.
  const again = await play('one', '&again=1'); assert.equal(again.status, 409); assert.equal((await again.json()).code, 'stream-taken');
  assert.equal(state.next, 2, 'nobody signed in meanwhile');
  const asked = await watch('one'); assert.equal((await asked()).status, 200); assert.equal(state.next, 3);
  await wait(1050); assert.equal((await two()).status, 409); assert.equal((await asked()).status, 200); assert.equal(state.next, 3);
});

test('details of films opened on the phone end the car’s channel for a moment, and nobody is blamed for it', async (t) => {
  const { now } = Date; let later = 0; t.mock.method(Date, 'now', () => now() + later);
  const state = await panel(t, { newest: true });
  const ask = (query, screen) => state.fetch(`/api/playback?connectionId=c&${query}`, { headers: { 'x-session': screen } });
  const { url } = await (await ask('itemId=7&kind=live', 'car')).json(), list = async () => (await state.fetch(url, { headers: { 'x-session': 'car' } })).status;
  assert.equal(await list(), 200);
  for (let film = 1; film <= 6; film++) { later += 16_000; assert.equal((await ask(`itemId=${film}&kind=movie`, 'phone')).status, 200); await until(() => !state.tokens.size); assert.equal(await list(), 200); }
  // The same without anybody looking into a film: another app is on the account.
  const cuts = []; later += 32_000; assert.equal(await list(), 200); later += 8000;
  while (cuts.at(-1) !== 409 && cuts.length < 9) { state.tokens.clear(); cuts.push(await list()); later += 8000; if (cuts.at(-1) === 200) assert.equal(await list(), 200); later += 8000; }
  assert.deepEqual(cuts, [200, 200, 200, 409]);
});

test('a segment that has left the list is given up without signing in anew, and no other screen is blamed for it', async (t) => {
  const { now } = Date; let later = 0, first = 40, old = 403; t.mock.method(Date, 'now', () => now() + later);
  const state = await panel(t, { newest: true, gone: (n) => n < first && old, playlist: (token) => `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:${first}\n${[0, 1, 2].map((i) => `#EXTINF:4,\n/hls/${token}/${first + i}.ts\n`).join('')}` });
  const { url } = await (await state.fetch('/api/playback?connectionId=c&itemId=7&kind=live')).json(), list = async () => { const answer = await state.fetch(url); assert.equal(answer.status, 200); return (await answer.text()).match(/^\/api.*$/gm); };
  const read = async (path) => { const answer = await state.fetch(path); await answer.arrayBuffer(); return answer.status; };
  let [segment] = await list(); assert.equal(await read(segment), 206);
  // On a slow line, or after a gap, the player asks for what the provider has let go of meanwhile. Again and again.
  for (let i = 0; i < 8; i++) { [segment] = await list(); first += 5; later += 5000; const asked = state.asked.length; assert.equal(await read(segment), 502); assert.equal(state.asked.length - asked, 2, 'the segment, and the list'); }
  assert.equal(state.next, 1); assert.equal(await read((await list())[1]), 206);
  // One of a viewer that is not known any more is fetched under the new token, as long as it is listed.
  segment = (await list())[2]; state.tokens.clear(); later += 5000; assert.equal(await read(segment), 206); assert.equal(state.next, 2); later += 5000; await list();
  // Both at once: the viewer goes on with the new token, though not with this segment.
  [segment] = await list(); state.tokens.clear(); first += 5; later += 20_000; assert.equal(await read(segment), 502); assert.equal(state.next, 3); await list(); assert.equal(state.next, 3);
});

test('gaps in the connection of the only screen are not taken for somebody else', async (t) => {
  const { now } = Date; let later = 0; t.mock.method(Date, 'now', () => now() + later);
  const state = await panel(t, { newest: true }), { url } = await (await state.fetch('/api/playback?connectionId=c&itemId=7&kind=live')).json();
  const list = async () => (await state.fetch(url)).status; assert.equal(await list(), 200);
  // The viewer's token runs out while nobody asks for anything.
  for (let i = 0; i < 12; i++) { later += 4000; assert.equal(await list(), 200); later += 14_000; state.tokens.clear(); assert.equal(await list(), 200); }
});

test('a list that is refused now and then is asked for once more, and nobody is blamed for it', async (t) => {
  const { now } = Date; let later = 0; t.mock.method(Date, 'now', () => now() + later);
  const state = await panel(t), { url } = await (await state.fetch('/api/playback?connectionId=c&itemId=7&kind=live')).json();
  for (let i = 0; i < 8; i++) { assert.equal((await state.fetch(url)).status, 200); later += 6000; state.moody = 1; }
  assert.equal(state.next, 1, 'it signed in once');
});

test('two channels that come as one stream each show that the account allows both', async (t) => {
  const { now } = Date; let later = 0; t.mock.method(Date, 'now', () => now() + later);
  const state = await panel(t, { output: 'ts' }), on = (screen, init) => ({ ...init, headers: { 'x-session': screen } });
  const ask = async (screen, id, more = '') => { const answer = await state.fetch(`/api/playback?connectionId=c&itemId=${id}&kind=live${more}`, on(screen)); return { status: answer.status, ...await answer.json() }; };
  const watch = async (screen, id) => { const { url } = await ask(screen, id), { body } = await state.fetch(url, on(screen)); const reader = body.getReader(); t.after(() => reader.cancel()); void (async () => { while (!(await reader.read()).done); })().catch(() => {}); };
  await watch('car', 1); later += 3000; await watch('home', 2);
  later += 20_000; await wait(100); assert.equal((await ask('car', 1, '&again=1')).code, 'stream-taken', 'the provider may only be slow to end it');
  later += 15_000; await wait(100); assert.equal((await ask('car', 1, '&again=1')).status, 200);
});

test('two screens that end each other’s session renew it less and less often', () => {
  // Refused every second as soon as the other has signed in, which it does three seconds later.
  const item = {}, times = [];
  for (let at = 0, signedIn = -Infinity; at <= 200; at++) if (at - signedIn >= 3 && mayRenew(item, at * 1000)) { times.push(at); signedIn = at; }
  assert.deepEqual(times, [0, 5, 15, 35, 75, 135, 195]);
  // One that lasts is renewed at once, however often: some providers' tokens live half a minute.
  const lasting = {}; for (let at = 0; at < 300; at += 30) assert.equal(mayRenew(lasting, at * 1000), true);
  assert.equal(mayRenew(lasting, 272_000), false);
});

test('the segment sent ahead is the one playback begins with', () => {
  const list = (n) => `#EXTM3U\n#EXT-X-DISCONTINUITY-SEQUENCE:3\n${Array.from({ length: n }, (_, i) => `#EXTINF:10,\n/api/media/m_${i}\n`).join('')}`;
  assert.equal(firstSegment(list(6), 2)[1], 'm_4'); assert.equal(firstSegment(list(1), 2)[1], 'm_0'); assert.equal(firstSegment(list(0), 2), null);
  for (const tag of ['STREAM-INF:X', 'KEY:X', 'MAP:X', 'ENDLIST', 'BYTERANGE:1', 'PART:X']) assert.equal(firstSegment(`${list(6)}#EXT-X-${tag}\n`, 2), null);
  assert.equal(firstSegment('#EXTM3U\n#EXTINF:1,\nhttps://elsewhere.example/a.ts\n', 2), null);
});
