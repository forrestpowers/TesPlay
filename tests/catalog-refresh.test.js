import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createCatalogRefresh } from '../server/catalog-refresh.js';
import { remoteData, requestRemote } from '../server/media.js';
import { createApp } from '../server/index.js';
// These tests cover IPTV movies and series, which are off unless switched on.
process.env.IPTV_ON_DEMAND = '1';

const MINUTE = 60000, HOUR = 60 * MINUTE;
function setup(names, options = {}) {
  const clock = { now: 100 * HOUR }, log = [], state = { busy: false, outcome: () => 'replaced' };
  const stored = names.map((name, i) => ({ id: name, provider: name[0], group: name[0], storedAt: i * MINUTE,
    async renew(signal, believe) { log.push(name); const outcome = await state.outcome(name, signal, believe); if (outcome !== 'kept') stored[i].storedAt = clock.now; return outcome; },
    join: async () => { log.push(`join ${name[0]}`); } }));
  const refresh = createCatalogRefresh({ lists: () => stored, busy: () => state.busy, now: () => clock.now, ...options });
  return { refresh, clock, log, state, stored };
}

test('old lists are fetched one per step, the oldest first, and joined after the last of them', async (t) => {
  const { refresh, clock, log, state } = setup(['a1', 'a2', 'b1']); t.after(() => refresh.close());
  state.busy = true; assert.equal(await refresh.step(), MINUTE); assert.deepEqual(log, [], 'never while someone watches');
  state.busy = false;
  assert.equal(await refresh.step(), 20_000); assert.deepEqual(log, ['a1']);
  await refresh.step(); assert.deepEqual(log, ['a1', 'a2', 'join a']);
  await refresh.step(); assert.deepEqual(log.slice(3), ['b1', 'join b']);
  assert.equal(await refresh.step(), 10 * MINUTE); assert.equal(log.length, 5, 'nothing is due');
  clock.now += 11.9 * HOUR; await refresh.step(); assert.equal(log.length, 5);
  clock.now += HOUR; await refresh.step(); assert.equal(log[5], 'a1');
});

test('a provider that fails is left alone, longer each time, while others go on', async (t) => {
  const { refresh, clock, log, state } = setup(['a1', 'a2', 'b1']); t.after(() => refresh.close());
  state.outcome = (name) => { if (name[0] === 'a') throw new Error('down'); return 'same'; };
  await refresh.step(); await refresh.step(); await refresh.step();
  assert.deepEqual(log, ['a1', 'b1'], 'an unchanged list is not joined again');
  clock.now += 11 * MINUTE; await refresh.step(); await refresh.step(); assert.deepEqual(log.slice(2), ['a2'], 'the next of its lists has its turn');
  clock.now += 11 * MINUTE; await refresh.step(); assert.equal(log.length, 3);
  clock.now += 10 * MINUTE; await refresh.step(); assert.equal(log.length, 4);
});

test('many small lists: some that fail do not hold up the others for long', async (t) => {
  const { refresh, clock, state, stored } = setup(Array.from({ length: 60 }, (_, i) => `a${i}`), { restMs: 20 * MINUTE }); t.after(() => refresh.close());
  state.outcome = (name) => { if (Number(name.slice(1)) < 12) throw new Error('nothing of this channel'); return 'same'; };
  const began = clock.now, until = began + 6 * HOUR; while (clock.now < until) clock.now += await refresh.step();
  assert.ok(stored.slice(12).every((list) => list.storedAt >= began), 'every other one was renewed');
});

test('one list that always fails does not keep the others of its provider old', async (t) => {
  const { refresh, clock, state, stored } = setup(['a1', 'a2', 'a3']); t.after(() => refresh.close());
  state.outcome = (name) => { if (name === 'a1') throw new Error('this category is broken'); return 'same'; };
  const until = clock.now + 7 * 24 * HOUR;
  while (clock.now < until) clock.now += await refresh.step();
  const age = (name) => (clock.now - stored.find((list) => list.id === name).storedAt) / HOUR;
  assert.ok(age('a2') < 24 && age('a3') < 24, `${age('a2')} and ${age('a3')} hours old`); assert.ok(age('a1') > 160);
});

test('next to nothing is never believed unasked, and an account that is renewed has its lists back within half a day', async (t) => {
  // How some providers answer an account that has run out: with one entry that says so.
  const { refresh, clock, log, state } = setup(['a1']); t.after(() => refresh.close());
  let items = 1;
  state.outcome = (_name, _signal, believe) => (items * 2 >= 12_000 || believe(items, 12_000) ? 'replaced' : 'kept');
  const until = clock.now + 5 * 24 * HOUR; while (clock.now < until) clock.now += await refresh.step();
  assert.ok(!log.includes('join a')); assert.ok(log.length > 8 && log.length < 30, `${log.length} times in five days`);
  items = 12_000; const renewed = clock.now; while (!log.includes('join a')) { clock.now += await refresh.step(); assert.ok(clock.now - renewed < 12.5 * HOUR); }
});

test('a short answer is believed only when it comes back the same, and a refresh stops for a viewer', async (t) => {
  const { refresh, clock, log, state } = setup(['a1']); t.after(() => refresh.close());
  const believed = [];
  state.outcome = (_name, _signal, believe) => { const yes = believe(400, 1000); believed.push(yes); return yes ? 'replaced' : 'kept'; };
  await refresh.step(); await refresh.step(); clock.now += 1.1 * HOUR; await refresh.step(); clock.now += 1.1 * HOUR; await refresh.step(); clock.now += HOUR; await refresh.step();
  assert.deepEqual(believed, [false, false, true]); assert.deepEqual(log, ['a1', 'a1', 'a1', 'join a']);
  // An empty answer never empties a list, however short it is: chosen categories often are.
  for (const stored of [5000, 100, 1]) {
    const empty = setup(['a1']); t.after(() => empty.refresh.close());
    const answers = []; empty.state.outcome = (_name, _signal, believe) => { answers.push(believe(0, stored)); return 'kept'; };
    for (let i = 0; i < 6; i++) { await empty.refresh.step(); empty.clock.now += 40 * HOUR; }
    assert.deepEqual(answers, Array(6).fill(false));
  }
  const viewer = setup(['a1'], { stop: () => viewer.state.watching }); t.after(() => viewer.refresh.close());
  const awake = setInterval(() => {}, 100); t.after(() => clearInterval(awake));
  viewer.state.outcome = (_name, signal) => new Promise((_resolve, reject) => { viewer.state.watching = true; signal.addEventListener('abort', () => reject(signal.reason)); });
  assert.equal(await viewer.refresh.step(), MINUTE);
  viewer.state.outcome = () => 'same'; await viewer.refresh.step(); assert.deepEqual(viewer.log, ['a1', 'a1'], 'giving way is not a failure');
});

test('the timer runs by itself, not at once, and stops when the server closes', async () => {
  const { refresh, log } = setup(['a1', 'a2'], { firstMs: -MINUTE, gapMs: 1, tidy: async () => { log.push('tidy'); } });
  assert.deepEqual(log, []);
  await new Promise((resolve) => setTimeout(resolve, 60)); refresh.close();
  assert.deepEqual(log.slice(0, 3), ['tidy', 'a1', 'a2']);
  const off = setup(['a1'], { firstMs: -MINUTE, gapMs: 1, hours: 0 });
  await new Promise((resolve) => setTimeout(resolve, 30)); off.refresh.close(); assert.deepEqual(off.log, []);
});

/** A provider at an address that is not this computer's, answered by a server that is. */
async function provider(t, answer) {
  const asked = [], server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://iptv.example'), action = url.searchParams.get('action');
    asked.push({ action, category: url.searchParams.get('category_id'), encoding: req.headers['accept-encoding'] });
    answer({ action, url, req, res });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const original = http.request;
  http.request = (url, options, callback) => (url.hostname === '192.0.2.10'
    ? original(`http://127.0.0.1:${server.address().port}${url.pathname}${url.search}`, { ...options, agent: undefined, lookup: undefined }, callback) : original(url, options, callback));
  t.after(() => { http.request = original; server.closeAllConnections(); server.close(); });
  return asked;
}
const send = (res, value, { gzip = false, headers = {} } = {}) => { const body = Buffer.from(JSON.stringify(value)); res.writeHead(200, { ...(gzip ? { 'content-encoding': 'gzip' } : {}), ...headers }); res.end(gzip ? gzipSync(body) : body); };

test('answers are asked for compressed and read either way; one that does not unpack is asked for again as before', async (t) => {
  let mode = 'gzip';
  const asked = await provider(t, ({ res, req }) => {
    if (mode === 'broken' && /gzip/.test(req.headers['accept-encoding'])) { res.writeHead(200, { 'content-encoding': 'gzip' }); return res.end(gzipSync('{"ok":true}').subarray(0, 15)); }
    send(res, mode === 'large' ? 'x'.repeat(100_000) : { ok: mode }, { gzip: mode === 'gzip' || mode === 'large' });
  });
  const url = 'http://192.0.2.10/player_api.php';
  assert.deepEqual(await remoteData(url, { gzip: true }), { ok: 'gzip' }); assert.equal(asked[0].encoding, 'gzip');
  mode = 'ignored'; assert.deepEqual(await remoteData(url, { gzip: true }), { ok: 'ignored' });
  mode = 'broken'; assert.deepEqual(await remoteData(url, { gzip: true }), { ok: 'broken' }); assert.deepEqual(asked.slice(2).map((x) => x.encoding), ['gzip', 'identity']);
  mode = 'large'; await assert.rejects(remoteData(url, { gzip: true, maxBytes: 50_000 }), /too large/);
  // Media goes on being asked for as it is.
  (await requestRemote(url)).resume(); assert.equal(asked.at(-1).encoding, 'identity');
});

test('a list that does not unpack is asked for once more, whatever the provider says about its answers', async (t) => {
  // This one calls everything compressed, also what it was asked to send as it is.
  const cases = { cut: () => gzipSync('[{"stream_id":1,"name":"Film"}]').subarray(0, 20), page: () => gzipSync('<html>busy</html>'), empty: () => Buffer.alloc(0) };
  let which; const asked = await provider(t, ({ action, res }) => (action === 'get_vod_streams' ? res.writeHead(200, { 'content-encoding': 'gzip' }).end(cases[which]()) : send(res, [])));
  const dataDir = await mkdtemp(join(tmpdir(), 'tesplay-unpack-')); t.after(() => rm(dataDir, { recursive: true, force: true }));
  const app = await createApp({ dataDir, setupToken: 'fixture-owner-setup', quiet: true, providerDependencies: { innertube: null } }), server = app.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); app.close(); });
  let cookie = '';
  const call = async (path, body) => { const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: body ? 'POST' : 'GET', headers: { cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000) }); cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie; return response; };
  await call('/api/auth/setup', { name: 'Owner', email: 'owner@refresh.test', password: 'refresh fixture password', setupToken: 'fixture-owner-setup' });
  const { connection } = await (await call('/api/connections', { type: 'xtream', name: 'IPTV', config: { url: 'http://192.0.2.10', username: 'u', password: 'p' } })).json();
  for (which of Object.keys(cases)) {
    asked.length = 0;
    assert.equal((await call(`/api/catalog?connectionId=${connection.id}&kind=movie`)).status, 502);
    assert.deepEqual(asked.filter((x) => x.action === 'get_vod_streams').map((x) => x.encoding), ['gzip', 'identity'], which);
  }
});

test('a library is kept current by itself: lists, categories and an open series, within what an account may see', async (t) => {
  const world = { films: 300, series: 1, episodes: 1, fail: false, gzip: true };
  const asked = await provider(t, ({ action, url, res }) => {
    if (world.fail) { res.writeHead(503); return res.end(); }
    const category = url.searchParams.get('category_id'), only = (list) => list.filter((x) => !category || String(x.category_id) === category);
    const film = (id) => ({ stream_id: id, name: `Film ${id}`, category_id: 1 + (id % 2), added: String(1700000000 + id), plot: 'x'.repeat(400) });
    const answers = {
      get_vod_streams: () => only(Array.from({ length: world.films }, (_, i) => film(i + 1))), get_series: () => only([5, 6].map((id) => ({ series_id: id, name: `Show ${id}`, category_id: 1 }))), get_live_streams: () => [],
      get_vod_categories: () => [{ category_id: 1, category_name: 'Odd' }, { category_id: 2, category_name: `Even ${world.films}` }],
      get_series_info: () => ({ info: { name: 'Show' }, episodes: { 1: Array.from({ length: world.episodes }, (_, i) => ({ id: 50 + i, episode_num: i + 1, title: `Episode ${i + 1}`, container_extension: 'mp4' })) } }),
    };
    send(res, answers[action]?.() ?? [], { gzip: world.gzip });
  });
  const dataDir = await mkdtemp(join(tmpdir(), 'tesplay-refresh-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  let app, server, cookie = '';
  const start = async () => { app = await createApp({ dataDir, setupToken: 'fixture-owner-setup', quiet: true, providerDependencies: { innertube: null } }); server = app.app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve)); };
  const stop = async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); app.close(); };
  const call = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: body ? 'POST' : 'GET', headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return response.json();
  };
  await start(); t.after(() => stop());
  await call('/api/auth/setup', { name: 'Owner', email: 'owner@refresh.test', password: 'refresh fixture password', setupToken: 'fixture-owner-setup' });
  const add = async (config) => (await call('/api/connections', { type: 'xtream', name: 'IPTV', config: { url: 'http://192.0.2.10', username: 'u', password: 'p', ...config } })).connection.id;
  const id = await add({}), some = await add({ loadedCategories: ['movie:1'] });
  const films = async (connectionId = id) => (await call(`/api/catalog?connectionId=${connectionId}&kind=movie&limit=1&sort=recent`));
  const series = (more = '') => call(`/api/catalog?connectionId=${id}&kind=series&parentId=5${more}`), episodes = async () => (await series()).items.length;
  assert.equal((await films()).items[0].title, 'Film 300'); assert.equal((await films(some)).items[0].title, 'Film 300'); assert.equal(await episodes(), 1);
  const picker = (more = '') => call(`/api/episodes?connectionId=${id}&itemId=6&kind=series${more}`); assert.equal((await picker()).items.length, 1);
  assert.ok(asked.every((x) => x.encoding === 'gzip'));
  // Steps as the timer takes them, with every wait gone by: `aged` makes what is stored old.
  const real = Date.now, aged = () => { for (const table of ['provider_catalog_lists', 'provider_catalog_cache']) app.store.db.prepare(`UPDATE ${table} SET stored_at=stored_at-?`).run(13 * HOUR); };
  const steps = async (n = 12) => { const from = asked.length; Date.now = () => real() + 5 * MINUTE; try { for (let i = 0; i < n; i++) await app.ctx.catalogRefresh.step(); } finally { Date.now = real; } return asked.slice(from).map((x) => x.action); };
  world.films = 320; world.episodes = 3;
  assert.deepEqual(await steps(), [], 'nothing is old yet');
  assert.equal(await app.ctx.catalogRefresh.step(), MINUTE, 'someone is browsing right now');
  aged();
  await stop(); await start();
  assert.equal((await films()).items[0].title, 'Film 300', 'the stored list is shown at once');
  const fetched = await steps();
  assert.deepEqual(fetched.filter((action) => action === 'get_vod_streams').length, 2); assert.ok(fetched.includes('get_vod_categories')); assert.ok(!fetched.includes('get_live_streams'), 'only what someone opened');
  let now = await films(); assert.equal(now.items[0].title, 'Film 320'); assert.ok(now.categories.some((x) => x.name === 'Even 320'));
  now = await films(some); assert.equal(now.items[0].title, 'Film 320'); assert.deepEqual(now.categories.map((x) => x.id), ['movie:1']); assert.equal((await call(`/api/catalog?connectionId=${some}&kind=movie&category=movie:2`)).items.length, 0);
  // The episodes of a series: the stored ones at once, the new ones on the next look.
  const shown = await series(); assert.equal(shown.items.length, 1); assert.equal(shown.renewing, true);
  const newer = await series('&renewed=1'); assert.equal(newer.items.length, 3); assert.equal(newer.renewing, undefined);
  assert.equal(await episodes(), 3);
  // The window about a series and the player's episode list go the same way.
  const picked = await picker(); assert.equal(picked.items.length, 1); assert.equal(picked.renewing, true);
  const more = await picker('&renewed=1'); assert.equal(more.items.length, 3); assert.equal(more.renewing, undefined);
  // Trouble at the provider leaves everything as it was.
  for (const trouble of [{ fail: true }, { fail: false, films: 40 }, { films: 0 }]) {
    Object.assign(world, trouble); aged(); await steps();
    assert.equal((await films()).items[0].title, 'Film 320'); assert.equal((await films(some)).items[0].title, 'Film 320');
  }
});
