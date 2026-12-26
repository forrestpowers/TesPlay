// Catch-up TV from the channel list to the picture: which channels have it, what was on, and playing that.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { archiveDays, archivePath, joinGuides, parseCatchupId, providerClock } from '../server/catchup.js';
import { createApp } from '../server/index.js';
import { broadcast, inOrder, read } from './fixtures/broadcast.js';

const utc = (text) => Date.parse(`${text}Z`) / 1000, HOUR = 3600;
const until = async (condition, what) => { for (let i = 0; i < 400; i++) { if (await condition()) return; await delay(5); } assert.fail(what); };

test('a past programme is named by its channel and its times', () => {
  assert.deepEqual(parseCatchupId('catchup:77:1700000000:1700003600'), { channel: '77', start: 1700000000, end: 1700003600 });
  for (const id of ['77', 'catchup:77:1700003600:1700000000', 'catchup:77:1700000000:1700000000', 'catchup:7a:1700000000:1700003600', 'catchup:77:1700000000:1700050000', 'catchup:77:1700000000:1700003600/..', ' catchup:77:1700000000:1700003600', '', null, undefined])
    assert.equal(parseCatchupId(id), null, String(id));
});

test('how long a channel keeps what it has shown, in whatever way its provider writes that', () => {
  for (const [archive, days, kept] of [[1, 7, 7], ['1', '7', 7], ['1', 0, 1], [1, null, 1], [1, undefined, 1], ['1', '3.5', 3], [1, 90, 30], [1, -2, 1], [0, 7, 0], ['0', '7', 0], [undefined, 7, 0], [null, null, 0], ['', 3, 0]])
    assert.equal(archiveDays({ tv_archive: archive, tv_archive_duration: days }), kept, `${archive} ${days}`);
  assert.equal(archiveDays(), 0);
});

test("the archive is addressed by the provider's own clock, in summer and in winter", () => {
  const winter = utc('2026-01-15T12:00:00'), summer = utc('2026-07-15T12:00:00');
  const cases = [
    ['a zone and the time in it', { timezone: 'Europe/London', timestamp_now: winter, time_now: '2026-01-15 12:00:03' }, winter, 0, HOUR],
    ['the same in summer', { timezone: 'Europe/London', timestamp_now: summer, time_now: '2026-07-15 13:00:00' }, summer, 0, HOUR],
    ['the other way round', { timezone: 'America/New_York', timestamp_now: summer, time_now: '2026-07-15 08:00:00' }, summer, -5 * HOUR, -4 * HOUR],
    ['half an hour', { timezone: 'Asia/Kolkata', timestamp_now: winter, time_now: '2026-01-15 17:30:00' }, winter, 5.5 * HOUR, 5.5 * HOUR],
    ['a zone it does not keep to', { timezone: 'Europe/London', timestamp_now: summer, time_now: '2026-07-15 14:00:00' }, summer, 2 * HOUR, 2 * HOUR],
    ['no zone', { timestamp_now: String(winter), time_now: '2026-01-15 15:00:00' }, winter, 3 * HOUR, 3 * HOUR],
    ['no stamp', { time_now: '2026-01-15 10:00:10' }, winter, -2 * HOUR, -2 * HOUR],
    ['only a zone', { timezone: 'Europe/Paris' }, winter, HOUR, 2 * HOUR],
    ['a zone that is none', { timezone: 'Mars/Olympus', timestamp_now: winter, time_now: '2026-01-15 13:00:00' }, winter, HOUR, HOUR],
    ['a clock that is wrong altogether', { timezone: 'Europe/Paris', timestamp_now: winter, time_now: '1970-01-01 00:00:00' }, winter, HOUR, 2 * HOUR],
    ['nothing', undefined, winter, 0, 0], ['nothing that can be read', { timezone: 5, time_now: {}, timestamp_now: 'soon' }, winter, 0, 0],
  ];
  for (const [what, info, now, inWinter, inSummer] of cases) {
    const clock = providerClock(info, now);
    assert.deepEqual([clock(winter), clock(summer)], [inWinter, inSummer], what);
  }
  const clock = providerClock({ timezone: 'America/New_York' }, summer);
  assert.equal(archivePath({ username: 'us er', password: 'p/w?' }, '77', utc('2026-07-15T02:05:00'), 31, clock), 'timeshift/us%20er/p%2Fw%3F/31/2026-07-14:22-05/77.ts');
});

test('what a guide told before fills in what it does not tell any more', () => {
  const at = (hour, minute = 0) => new Date(Date.UTC(2026, 0, 15, hour, minute)).toISOString(), one = (title, from, to) => ({ title, start: at(...[from].flat()), end: at(...[to].flat()) });
  const before = [one('Old', 1, 2), one('Early', 2, 4), one('Morning', 4, 6), one('News', 6, 7), one('Film as planned', 7, 9), one('Late', 9, 10)];
  // The film began later than planned, and nothing is told any more of what was before the news. One that ended before four is not kept.
  const now = [one('News', [6, 5], 7), one('Match', 7, [7, 40]), one('Film', [7, 40], [9, 40])], join = (...lists) => joinGuides(...lists, Date.parse(at(4)) / 1000).map(({ title }) => title);
  assert.deepEqual(join(before, now), ['Morning', 'News', 'Match', 'Film']);
  assert.deepEqual(join(before, [...now].reverse()), ['Morning', 'News', 'Match', 'Film']);
  assert.deepEqual(join(before, []), ['Morning', 'News', 'Film as planned', 'Late']); assert.deepEqual(join([], now), ['News', 'Match', 'Film']); assert.deepEqual(join([], []), []);
});

/** A minute that begins a good hour ago; the archive below has four minutes from there. */
const BASE = Math.floor(Date.now() / 60_000) * 60 - 65 * 60, CAST = broadcast({ seconds: 240 });
const NEW_YORK = providerClock({ timezone: 'America/New_York' });
const channels = [
  { stream_id: 1, name: 'News', category_id: 5, stream_icon: 'https://images.example/news.png', tv_archive: 1, tv_archive_duration: '7' },
  { stream_id: 2, name: 'Music', category_id: 5, tv_archive: 0, tv_archive_duration: 7 },
  { stream_id: 3, name: 'Sport', category_id: 6, tv_archive: '1', tv_archive_duration: 2 },
  { stream_id: 4, name: 'News extra', category_id: 6 },
];
/** Programmes of ten minutes, one of which began at BASE. */
const listings = (id, texts) => Array.from({ length: 6 * 24 * 9 }, (_, i) => BASE + (i - 6 * 24 * 8) * 600).map((start) => (
  { title: Buffer.from(`${id} at ${start}`).toString('base64'), description: '', start_timestamp: String(start), stop_timestamp: String(start + 600), has_archive: 0,
    ...(texts ? { start_timestamp: 0, stop_timestamp: undefined, start: shownThere(start), end: shownThere(start + 600) } : {}) }));
/** What the provider's clock shows at a time. */
const shownThere = (seconds) => new Date((seconds + NEW_YORK(seconds)) * 1000).toISOString().slice(0, 19).replace('T', ' ');

/** TesPlay with an owner, beside a provider whose clock is New York's and a transcoder that sends on what it is told to read. */
async function fixture(t, { transcoder = false } = {}) {
  const world = { actions: [], lists: [], archive: [], open: 0, most: 0, converted: [], channels };
  const provider = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://iptv.example'), action = url.searchParams.get('action'), part = /^\/timeshift\/viewer\/secret\/(\d+)\/([\d-]+):(\d\d)-(\d\d)\/(\d+)\.ts$/.exec(url.pathname);
    if (part) {
      const [, minutes, date, hour, minute, id] = part, shown = utc(`${date}T${hour}:${minute}:00`), from = shown - NEW_YORK(shown) - BASE;
      world.archive.push({ id, minutes: Number(minutes), from }); world.most = Math.max(world.most, ++world.open); res.once('close', () => world.open--);
      if (world.refuses) return res.writeHead(world.refuses).end();
      const [gone, back] = world.missing ?? [from, from], sent = (a, b) => CAST.data.subarray(CAST.byteAt(a), CAST.byteAt(Math.max(a, b)));
      const all = Buffer.concat([sent(from, gone), sent(Math.max(from, back), from + minutes * 60)]);
      res.writeHead(200, { 'Content-Type': 'video/mp2t' });
      return void (async () => { for (let at = 0; at < all.length && !res.destroyed; at += 100_000) { res.write(all.subarray(at, at + 100_000)); await delay(world.slow ?? 1); } res.end(); })();
    }
    world.actions.push(action);
    if (action === 'get_live_streams') { const category = url.searchParams.get('category_id'); world.lists.push(category); if (category === world.lost) return res.writeHead(500).end(); }
    const answers = {
      null: () => ({ user_info: { auth: 1, max_connections: '1' }, server_info: { timezone: 'America/New_York' } }),
      get_live_streams: () => world.channels.filter((x) => !url.searchParams.get('category_id') || String(x.category_id) === url.searchParams.get('category_id')),
      get_live_categories: () => [{ category_id: 5, category_name: 'General' }, { category_id: 6, category_name: 'More' }],
      get_simple_data_table: () => (world.noGuide ? null : { epg_listings: listings(url.searchParams.get('stream_id'), world.texts).filter((x) => !(Number(x.stop_timestamp) <= Date.now() / 1000 - (world.back ?? Infinity))) }),
      get_short_epg: () => ({ epg_listings: listings(url.searchParams.get('stream_id'), world.texts).filter((x) => !(Number(x.stop_timestamp) <= Date.now() / 1000)) }),
    };
    const answer = answers[action]?.();
    if (world.thinks) await delay(world.thinks);
    if (!answer) return res.writeHead(500).end();
    res.end(JSON.stringify(answer));
  });
  const converter = http.createServer(async (req, res) => {
    let text = ''; for await (const chunk of req) text += chunk;
    if (req.url === '/health') return res.end('{"ok":true,"excerpts":true}');
    const asked = JSON.parse(text); world.converted.push(asked);
    const [, minutes, id] = /\/(\d+)\/[^/]+\/(\d+)\.ts$/.exec(asked.url); assert.ok(id && minutes);
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'x-tesplay-skipped': String(asked.skip ?? 0) }); res.end(broadcast({ seconds: 200, clock: 1 }).data);
  });
  const ports = [];
  for (const server of [provider, converter]) { await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); ports.push(server.address().port); }
  const original = http.request;
  http.request = (url, options, callback) => {
    const at = { '192.0.2.10': ports[0], '192.0.2.40': ports[1] }[url.hostname];
    return at ? original(`http://127.0.0.1:${at}${url.pathname}${url.search}`, { ...options, agent: false, lookup: undefined }, callback) : original(url, options, callback);
  };
  const dataDir = await mkdtemp(join(tmpdir(), 'tesplay-catchup-'));
  let app, server;
  const start = async () => {
    app = await createApp({ dataDir, setupToken: 'fixture-owner-setup', quiet: true, providerDependencies: { innertube: null } });
    server = app.app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  };
  const stop = async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); app.close(); };
  t.after(async () => { await stop(); http.request = original; for (const one of [provider, converter]) { one.closeAllConnections(); one.close(); } await rm(dataDir, { recursive: true, force: true }); });
  if (transcoder) { Object.assign(process.env, { TRANSCODER_URL: 'http://192.0.2.40:4190', TRANSCODER_TOKEN: 'catch-up-test-token-0123456789abcdef' }); t.after(() => { delete process.env.TRANSCODER_URL; delete process.env.TRANSCODER_TOKEN; }); }
  await start();
  /** A browser: `ask` gives the status and what was answered, `play` reads a recording to its end or to so many bytes. */
  const browser = () => {
    let cookie = '';
    const raw = async (path, init = {}) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { ...init, headers: { cookie, ...init.headers } });
      if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      return response;
    };
    return { raw, async ask(path, body) {
      const response = await raw(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
      return { status: response.status, data: await response.json().catch(() => null) };
    } };
  };
  const owner = browser(), password = 'catch-up fixture password';
  await owner.ask('/api/auth/setup', { name: 'Owner', email: 'owner@catchup.test', password, setupToken: 'fixture-owner-setup' });
  const add = async (config = {}) => (await owner.ask('/api/connections', { type: 'xtream', name: 'IPTV', config: { url: 'http://192.0.2.10', username: 'viewer', password: 'secret', ...config } })).data.connection.id;
  const id = await add();
  const play = (from, { start: begins = 0, end = 200, channel = 1, more = '', who = owner, of = id } = {}) =>
    who.ask(`/api/playback?connectionId=${of}&kind=video&itemId=catchup:${channel}:${BASE + begins}:${BASE + end}&start=${from}${more}`);
  return { world, owner, browser, password, id, add, play, app: () => app, restart: async () => { await stop(); await start(); } };
}
const list = (f, more = '', who = f.owner, id = f.id) => who.ask(`/api/catalog?connectionId=${id}&kind=live${more}`).then(({ data }) => data);
const names = ({ items }) => items.map(({ title }) => title);

test('the channel list says who keeps what was shown, and shows those by themselves', async (t) => {
  const f = await fixture(t), all = await list(f);
  assert.deepEqual(all.items.map(({ title, catchupDays }) => [title, catchupDays]), [['News', 7], ['Music', undefined], ['Sport', 2], ['News extra', undefined]]); assert.equal(all.catchup, true);
  assert.deepEqual(names(await list(f, '&catchup=1')), ['News', 'Sport']);
  assert.deepEqual(names(await list(f, '&catchup=1&q=news')), ['News']); assert.deepEqual(names(await list(f, '&catchup=1&category=live:6')), ['Sport']);
  const second = await list(f, '&catchup=1&limit=1&page=2'); assert.deepEqual(names(second), ['Sport']); assert.equal(second.hasMore, false);
  assert.equal((await list(f, '&limit=1&page=2')).items[0].title, 'Music');
  // It is said whatever category is open, but not to somebody who may not see any such channel.
  assert.equal((await list(f, '&category=live:5&q=nothing')).catchup, true);
  const made = await f.owner.ask('/api/accounts', { name: 'Guest', email: 'guest@catchup.test', password: f.password, grants: [{ connectionId: f.id, kinds: ['live'], categories: ['live:6'] }] }); assert.equal(made.status, 201);
  const guest = f.browser(); assert.equal((await guest.ask('/api/auth/login', { email: 'guest@catchup.test', password: f.password })).status, 200);
  assert.deepEqual(names(await list(f, '&catchup=1', guest)), ['Sport']);
  assert.equal((await guest.ask(`/api/epg/past?connectionId=${f.id}&itemId=3`)).data.days, 2);
  assert.equal((await guest.ask(`/api/epg/past?connectionId=${f.id}&itemId=1`)).status, 403); assert.equal((await f.play(0, { who: guest })).status, 403);
  assert.deepEqual(f.world.archive, []);
});

test('a playlist beside it has nothing among the channels that keep what they have shown', async (t) => {
  const f = await fixture(t), content = '#EXTM3U\n#EXTINF:-1 group-title="Local",List channel\nhttps://list.example/1.m3u8\n';
  const made = await f.owner.ask('/api/connections', { type: 'm3u', name: 'List', config: { content } }); assert.equal(made.status, 201);
  const { id } = made.data.connection, all = await list(f, '', f.owner, id), kept = await list(f, '&catchup=1', f.owner, id);
  assert.deepEqual(names(all), ['List channel']); assert.deepEqual(kept, { items: [], hasMore: false, categories: all.categories }); assert.equal(kept.categories[0].name, 'Local');
});

/** Makes a stored channel list what an earlier version had stored: with an older number and without the days. */
function storedBefore(f, id = f.id, name = 'get_live_streams') {
  const { store } = f.app(), list = store.readCatalogList(id, name), part = store.readCatalogPart(id, `${name}@${list.generation}`, 0);
  const bytes = Buffer.from(part.bytes), head = 8 + bytes.readUInt32LE(4), { sections } = JSON.parse(bytes.subarray(8, head)), from = Math.ceil(head / 8) * 8 + sections.flags[0];
  bytes.write('"v":2', bytes.indexOf('"v":3')); bytes.fill(0, from, from + sections.flags[1]);
  for (let at = 0; (at = bytes.indexOf('"catchupDays"', at)) > 0;) bytes.write('"something  "', at);
  store.writeCatalogPart(id, `${name}@earlier`, 0, { ...part, generation: 'earlier' }, bytes); store.writeCatalogList(id, name, { ...list, generation: 'earlier' });
}

test('channels stored by an earlier version are shown as they are, and fetched again right behind', async (t) => {
  const f = await fixture(t); await list(f);
  storedBefore(f); await f.restart(); f.world.actions.length = 0;
  const shown = await list(f); assert.equal(shown.items.length, 4); assert.equal(shown.catchup, undefined);
  await until(async () => (await list(f)).catchup, 'renewed behind the list');
  assert.deepEqual(names(await list(f, '&catchup=1')), ['News', 'Sport']); assert.equal(f.world.actions.filter((action) => action === 'get_live_streams').length, 1);
});

test('a category that is empty or fails holds up neither the others nor the provider after an update', async (t) => {
  // Also where lists are not refreshed by themselves.
  process.env.CATALOG_REFRESH_HOURS = '0'; t.after(() => { delete process.env.CATALOG_REFRESH_HOURS; });
  const f = await fixture(t), real = Date.now; t.after(() => { Date.now = real; });
  f.world.channels = [...channels, { ...channels[0], stream_id: 5, name: 'Films', category_id: 7 }];
  const id = await f.add({ loadedCategories: ['live:5', 'live:6', 'live:7'] }); assert.equal((await list(f, '', f.owner, id)).items.length, 5);
  for (const category of [5, 6, 7]) storedBefore(f, id, `get_live_streams:live:${category}`);
  await f.restart(); f.world.lists.length = 0; f.world.lost = '5'; f.world.channels = f.world.channels.filter((x) => x.category_id !== 6);
  assert.equal((await list(f, '', f.owner, id)).catchup, undefined);
  await until(async () => (await list(f, '', f.owner, id)).catchup, 'the list that did arrive is in use');
  assert.deepEqual(names(await list(f, '&catchup=1', f.owner, id)), ['Films']); assert.equal((await list(f, '', f.owner, id)).items.length, 5, 'what was stored of the others stays');
  assert.deepEqual(f.world.lists, ['5', '6', '7']);
  const look = async (minutes) => { Date.now = () => real() + minutes * 60_000; await list(f, '', f.owner, id); await delay(100); };
  for (const minutes of [11, 22, 11 * 60]) await look(minutes);
  assert.equal(f.world.lists.length, 3, 'not asked for again');
  // Half a day later only those that are still missing are.
  f.world.lost = null; f.world.channels = [...channels]; await look(13 * 60);
  await until(async () => names(await list(f, '&catchup=1', f.owner, id)).length === 3, 'the others too'); assert.deepEqual(f.world.lists.slice(3), ['5', '6']);
});

test('a guide that gives its times as text means the clock of the provider', async (t) => {
  const f = await fixture(t); await list(f); f.world.actions.length = 0;
  const live = async () => (await f.owner.ask(`/api/epg/guide?connectionId=${f.id}&ids=1`)).data.guides[1];
  assert.ok((await live()).length); assert.ok(!f.world.actions.includes(null), 'its clock is not asked for without need');
  await f.owner.raw(`/api/connections/${f.id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' });
  f.world.texts = true; f.id = await f.add();
  for (const programs of [await live(), (await f.owner.ask(`/api/epg/past?connectionId=${f.id}&itemId=3`)).data.programs]) {
    assert.ok(programs.length > 100);
    for (const { title, start, end } of programs) { assert.equal(Number(title.split(' ').at(-1)), Date.parse(start) / 1000); assert.equal(Date.parse(end) - Date.parse(start), 600_000); }
  }
});

test('what was on: from as far back as the channel keeps it, up to what is on now', async (t) => {
  const f = await fixture(t), past = async (id, who = f.owner, of = f.id) => (await who.ask(`/api/epg/past?connectionId=${of}&itemId=${id}`)).data, now = Date.now();
  const { days, programs } = await past(3); assert.equal(days, 2);
  const first = Date.parse(programs[0].end), last = programs.at(-1);
  assert.ok(first > now - 2 * 86400_000 - 1000 && first < now - 2 * 86400_000 + 601_000); assert.ok(Date.parse(last.start) <= Date.now() && Date.parse(last.end) > now);
  assert.match(programs[0].title, /^3 at \d+$/); assert.equal(programs.length, 2 * 144 + 1);
  assert.equal((await past(1)).programs.length, 7 * 144 + 1); await past(1); await past(3);
  assert.deepEqual(f.world.actions.filter((action) => action === 'get_simple_data_table').length, 2, 'each asked for once');
  assert.deepEqual(await past(2), { days: 0, programs: [] }); assert.equal(f.world.actions.filter((action) => action === 'get_simple_data_table').length, 2, 'a channel that keeps nothing is not asked for');
  assert.equal((await f.owner.ask(`/api/epg/past?connectionId=${f.id}&itemId=x`)).status, 400);
  // Without a guide it can still be played by its times.
  const other = await f.add(); f.world.back = -Infinity; assert.deepEqual(await past(1, f.owner, other), { days: 7, programs: [] }); f.world.back = undefined;
  // That is not what a provider in trouble says. It is asked again the next time.
  f.world.noGuide = true; assert.deepEqual(await past(3, f.owner, other), { days: 2, programs: [], failed: true });
  f.world.noGuide = false; const again = await past(3, f.owner, other); assert.equal(again.programs.length, programs.length); assert.equal(again.failed, undefined);
  // A phone that is a remote only sees the same.
  const phone = f.browser(), pairing = (await f.owner.ask('/api/remote/pair', {})).data;
  assert.equal((await phone.ask('/api/auth/remote/redeem', { code: pairing.code, token: pairing.token })).data.scope, 'remote');
  assert.equal((await past(1, phone)).days, 7); assert.equal((await phone.ask(`/api/epg?connectionId=${f.id}&itemId=1`)).status, 200); assert.equal((await f.play(0, { who: phone })).status, 403);
});

test('a guide that forgets sooner than the channel is remembered, also over a restart', async (t) => {
  const f = await fixture(t); f.world.back = 12 * HOUR;
  const past = async () => (await f.owner.ask(`/api/epg/past?connectionId=${f.id}&itemId=3`)).data.programs, now = Date.now();
  assert.equal((await past()).length, 73); assert.equal((await past()).length, 73);
  // The same provider was asked yesterday, and had another idea of the hours since.
  const { store } = f.app(), [name] = store.guideTimes(f.id, 'past:').keys(), told = Array.from({ length: 60 * 6 }, (_, i) => BASE + (i - 36 * 6) * 600).map((start) => ({ title: `told ${start}`, description: 'x'.repeat(80), start: new Date(start * 1000).toISOString(), end: new Date((start + 600) * 1000).toISOString() }));
  const yesterday = () => store.writeGuides(f.id, [{ guide: name, at: now - 25 * HOUR * 1000, programs: told }]);
  yesterday();
  const programs = await past(), first = programs.findIndex(({ title }) => title.startsWith('3 at')); assert.ok(first >= 149 && first <= 151, `${first}`);
  assert.ok(programs.slice(0, first).every(({ title }) => title.startsWith('told')) && programs.slice(first).every(({ title }) => title.startsWith('3 at')));
  for (const [i, { start }] of programs.entries()) assert.ok(!i || start === programs[i - 1].end);
  assert.equal(f.world.actions.filter((action) => action === 'get_simple_data_table').length, 2);
  // It stays when the provider is not there, when other guides are renewed, and when a setting changes. It goes with its connection.
  await f.restart(); assert.deepEqual(await past(), programs); assert.equal(f.world.actions.filter((action) => action === 'get_simple_data_table').length, 2, 'asked a moment ago');
  const kept = () => f.app().store.guideTimes(f.id, 'past:').size;
  f.app().store.writeGuides(f.id, [{ guide: '=news:12', at: now, programs: [] }], now); assert.equal(kept(), 1);
  assert.equal((await f.owner.raw(`/api/connections/${f.id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'TV' }) })).status, 200);
  assert.deepEqual([kept(), f.app().store.guideTimes(f.id, '=').size], [1, 0]);
  f.app().store.writeGuides(f.id, [{ guide: name, at: now - 25 * HOUR * 1000, programs: told }]); f.world.noGuide = true; assert.equal((await past())[0].title, programs[0].title); assert.equal((await f.owner.ask(`/api/epg/past?connectionId=${f.id}&itemId=3`)).data.failed, undefined);
  // Nor does it go when TesPlay was off for more than a week: another channel may keep more days than this one.
  const other = name.replace(/3$/, '1'); assert.notEqual(other, name); f.world.noGuide = false;
  f.app().store.writeGuides(f.id, [{ guide: other, at: now - 9 * 24 * HOUR * 1000, programs: told }, { guide: name, at: now - 25 * HOUR * 1000, programs: told }]); await past(); assert.equal(kept(), 2);
  assert.equal((await f.owner.raw(`/api/connections/${f.id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200); assert.equal(kept(), 0);
});

test('once a day the guides of all channels that keep something are asked for, one at a time', async (t) => {
  const f = await fixture(t), real = Date.now, asked = () => f.world.actions.filter((action) => action === 'get_simple_data_table').length;
  /** One step of it, so many minutes from now: nobody has been looking through the channels for a while then. */
  const step = async (minutes = 5) => { Date.now = () => real() + minutes * 60_000; try { return await f.app().ctx.pastRefresh.step(); } finally { Date.now = real; } };
  assert.equal(await step(), 600_000); assert.equal(asked(), 0, 'no channels yet');
  await list(f); assert.equal(await f.app().ctx.pastRefresh.step(), 60_000, 'somebody is looking at them right now');
  assert.ok(await step() >= 2000); assert.equal(asked(), 1);
  // What is missing after a restart is asked for, and no more than that.
  await f.restart(); await step(); assert.equal(asked(), 2); assert.equal(await step(), 600_000); assert.equal(asked(), 2);
  const names = [...f.app().store.guideTimes(f.id, 'past:').keys()]; assert.deepEqual(names.map((name) => name.split(':').at(-1)).sort(), ['1', '3']);
  const later = (hours) => { const { store } = f.app(); for (const name of names) { const { at, programs } = store.readGuide(f.id, name); store.writeGuides(f.id, [{ guide: name, at: at - hours * 3600_000, programs }]); } };
  later(23); assert.equal(await step(), 600_000); assert.equal(asked(), 2);
  later(2); await step(); await step(); assert.equal(await step(), 600_000); assert.equal(asked(), 4);
  // A provider that does not answer is left alone, and what is known stays.
  later(25); f.world.noGuide = true; await step(); await step(); assert.equal(asked(), 5); assert.ok((await f.owner.ask(`/api/epg/past?connectionId=${f.id}&itemId=1`)).data.programs.length > 100);
});

/** Reads what a player gets: all of it, or at least so many bytes, after which it goes. */
async function watch(f, url, { bytes = Infinity, who = f.owner, headers = {} } = {}) {
  const response = await who.raw(url, { headers }); assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'video/mp2t');
  const parts = [], reader = response.body.getReader(); let size = 0;
  for (let next; size < bytes && !(next = await reader.read()).done;) { parts.push(Buffer.from(next.value)); size += next.value.length; }
  if (bytes < Infinity) await reader.cancel();
  const all = Buffer.concat(parts);
  return read(all.subarray(0, all.length - all.length % 188));
}
const secondOf = (picture) => picture.number / 5;

test('a past programme plays from any place in it, and a jump to what is here already asks the provider for nothing', async (t) => {
  const f = await fixture(t), { status, data } = await f.play(0); assert.equal(status, 200);
  assert.deepEqual({ ...data, url: '' }, { url: '', type: 'video', streamKind: 'continuous-ts', compatibility: 'vod', durationSeconds: 200, startSeconds: 0.2 });
  assert.deepEqual(f.world.archive, [{ id: '1', minutes: 5, from: 0 }]); assert.doesNotMatch(data.url, /secret|viewer/);
  const whole = await watch(f, data.url); assert.ok(inOrder(whole.pictures) && inOrder(whole.sounds)); assert.equal(whole.pictures[0].number, 0); assert.ok(secondOf(whole.pictures.at(-1)) >= 198.5);
  // Back and forth within what was sent.
  for (const from of [60, 150, 20]) {
    const jump = (await f.play(from)).data, seen = await watch(f, jump.url, { bytes: 50_000 });
    assert.ok(jump.startSeconds <= from && jump.startSeconds >= from - 3, `${jump.startSeconds}`); assert.ok(Math.abs(secondOf(seen.pictures[0]) - jump.startSeconds) < 0.5);
  }
  assert.equal(f.world.archive.length, 1); assert.equal(f.world.most, 1);
  // Another programme, from its middle, which is where a minute begins.
  const other = (await f.play(75, { start: 30, end: 230 })).data; assert.ok(other.startSeconds > 70 && other.startSeconds <= 75, `${other.startSeconds}`);
  const seen = await watch(f, other.url, { bytes: 50_000 }); assert.ok(Math.abs(secondOf(seen.pictures[0]) - 30 - other.startSeconds) < 0.5);
  assert.deepEqual(f.world.archive[1], { id: '1', minutes: 4, from: 60 }); assert.equal(f.world.most, 1);
  // The end is not a place to begin at.
  assert.ok((await f.play(9999)).data.startSeconds > 190); for (const from of [-5, 'x']) assert.equal((await f.play(from)).data.startSeconds, 0.2);
});

test('the player of a recording that is closed frees the provider, and asks for it anew later', async (t) => {
  const f = await fixture(t); f.world.slow = 40;
  const { data } = await f.play(0); await watch(f, data.url, { bytes: 20_000 }); assert.equal(f.world.open, 1);
  assert.equal((await f.owner.raw(data.url, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
  // A jump closes one player and opens the next. Something else that is opened does not wait for that.
  assert.equal(f.world.open, 1); await f.owner.ask(`/api/playback?connectionId=${f.id}&kind=live&itemId=2`); await until(() => !f.world.open, 'the provider is free');
  const gone = await f.owner.raw(data.url, { headers: { 'X-TesPlay-From': '20000' } }); assert.ok([404, 410].includes(gone.status), `${gone.status}`);
  assert.equal((await f.play(0)).status, 200); assert.equal(f.world.most, 1);
});

test('nothing is opened for a viewer who has left before the provider was asked', async (t) => {
  const f = await fixture(t), leaving = new AbortController(); f.world.thinks = 150;
  const asked = f.owner.raw(`/api/playback?connectionId=${f.id}&kind=video&itemId=catchup:1:${BASE}:${BASE + 200}&start=0`, { signal: leaving.signal });
  await until(() => f.world.actions.includes(null), "the provider's clock is asked for"); leaving.abort(); await assert.rejects(asked);
  await delay(300); assert.deepEqual(f.world.archive, []); f.world.thinks = 0;
  assert.equal((await f.play(0)).status, 200); assert.equal(f.world.archive.length, 1);
});

test('behind a gap in the archive the end of a programme can still be jumped to', async (t) => {
  const f = await fixture(t); f.world.missing = [60, 120];
  const { data } = await f.play(0), seen = await watch(f, data.url); assert.ok(secondOf(seen.pictures.at(-1)) >= 198); assert.ok(seen.pictures.length < 160 * 5, `${seen.pictures.length}`);
  // Its player shows a minute less than the bar says.
  const { status, data: end } = await f.play(185); assert.equal(status, 200); assert.ok(secondOf((await watch(f, end.url)).pictures.at(-1)) >= 198);
});

test('what cannot be played says why, and the provider is asked only when it may have it', async (t) => {
  const f = await fixture(t), refused = async (...question) => { const { status, data } = await f.play(...question); return [status, data.error]; };
  assert.deepEqual(await refused(0, { channel: 2 }), [404, 'This channel does not keep what it has shown.']); assert.deepEqual(await refused(0, { channel: 99 }), [404, 'This channel does not keep what it has shown.']);
  assert.deepEqual(await refused(0, { channel: 3, start: -3 * 86400, end: 600 - 3 * 86400 }), [404, 'This program is not kept any more. The channel keeps what it has shown for 2 days.']);
  assert.deepEqual(await refused(0, { start: 2 * HOUR, end: 3 * HOUR }), [404, 'This program has not begun yet.']);
  assert.deepEqual(await refused(0, { start: Math.floor(Date.now() / 1000) - BASE - 60, end: 3 * HOUR }), [404, 'This program has only just begun. It can be watched from the start in a few minutes.']);
  // The page of an earlier version does not say where to begin.
  const old = await f.owner.ask(`/api/playback?connectionId=${f.id}&kind=video&itemId=catchup:1:${BASE}:${BASE + 200}`); assert.deepEqual([old.status, old.data.error], [400, 'TesPlay has been updated. Reload this page to watch past programs.']);
  assert.deepEqual(f.world.archive, []);
  f.world.refuses = 404; assert.deepEqual(await refused(0), [404, 'The provider has no recording of this program.']); f.world.refuses = 0;
  // Kept for seven days: a programme that ended an hour less ago is asked for.
  assert.equal((await f.play(0, { start: 0, end: 200 })).status, 200);
});

test('car mode converts a past programme from the place it is at', async (t) => {
  const f = await fixture(t, { transcoder: true });
  assert.equal((await f.play(0)).data.carMode, true); assert.deepEqual(f.world.converted, []);
  const { status, data } = await f.play(75, { more: '&compatibility=video&carHeight=480' }); assert.equal(status, 200);
  assert.deepEqual([data.compatibility, data.carMode, data.carModeHeight, data.durationSeconds], ['vod', true, 480, 200]); assert.ok(data.startSeconds >= 72 && data.startSeconds <= 78, `${data.startSeconds}`);
  const [asked] = f.world.converted; assert.deepEqual([asked.recording, asked.height], [true, 480]); assert.ok([14, 15].includes(asked.skip), `${asked.skip}`); assert.ok(asked.viewer);
  const at = BASE + 60, shown = new Date((at + NEW_YORK(at)) * 1000).toISOString(); assert.equal(new URL(asked.url).pathname, `/timeshift/viewer/secret/4/${shown.slice(0, 10)}:${shown.slice(11, 13)}-${shown.slice(14, 16)}/1.ts`);
  assert.ok(inOrder((await watch(f, data.url, { bytes: 50_000 })).pictures));
});

test('a recording is kept in the library until its channel does not have it any more', async (t) => {
  const f = await fixture(t), item = (begins, more = {}) => ({ id: `catchup:3:${BASE + begins}:${BASE + begins + 600}`, connectionId: f.id, title: 'Match', subtitle: 'Sport', type: 'video', source: 'IPTV', providerType: 'xtream', contentKind: 'live', category: 'live:6', artwork: 'logo', catchupDays: 2, ...more });
  for (const begins of [0, -47 * HOUR, -49 * HOUR]) assert.equal((await f.owner.ask('/api/library/progress', { item: item(begins), seconds: 100, duration: 600 })).status, 200);
  const { progress } = (await f.owner.ask('/api/library/state')).data;
  assert.deepEqual(progress.map((entry) => [entry.item.id, entry.seconds, entry.item.catchupDays]), [[item(-47 * HOUR).id, 100, 2], [item(0).id, 100, 2]]);
  // The list that comes back after a title was added or removed leaves the same out. One saved without the days goes when nobody can have it.
  const star = async (what) => (await f.owner.ask('/api/library/favorites', { item: what })).data.favorites.map((one) => one.id), last = item(-47 * HOUR), other = { ...item(0), id: '1', type: 'live', title: 'News', category: 'live:5', catchupDays: undefined };
  assert.deepEqual(await star(item(-49 * HOUR)), []); assert.deepEqual(await star(last), [last.id]);
  assert.deepEqual(await star(item(-31 * 24 * HOUR, { catchupDays: undefined })), [last.id]); const early = item(-29 * 24 * HOUR, { catchupDays: undefined });
  assert.deepEqual((await star(early)).sort(), [last.id, early.id].sort()); assert.deepEqual((await star(other)).sort(), ['1', last.id, early.id].sort()); assert.deepEqual((await star(other)).sort(), [last.id, early.id].sort());
  for (const catchupDays of [0, 31, 1.5, '2']) assert.equal((await f.owner.ask('/api/library/progress', { item: item(0, { catchupDays }), seconds: 1, duration: 600 })).status, 400, String(catchupDays));
});
