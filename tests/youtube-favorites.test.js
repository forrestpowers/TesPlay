import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/index.js';
import { createInnertubeService } from '../server/youtube-innertube.js';
import { newestFirst } from '../server/youtube-pages.js';
import { fakeYouTube, channelId, videoId, tile } from './fixtures/fake-youtube.js';

const NOW = Date.parse('2026-12-24T12:00:00Z'), password = 'test password for favorites';
const [news, radio, quiet, space] = ['news', 'radio', 'quiet', 'space'].map(channelId);
const video = (name, ago, more) => ({ id: videoId(name), title: name, ago, ...more });
const world = () => ({
  channels: {
    [news]: { title: 'News', videos: [video('news1', '1 hour ago'), video('news2', '2 days ago'), video('news3', '3 weeks ago')], live: [{ id: videoId('newslive'), title: 'Rolling news', watching: '5.7K' }] },
    [radio]: { title: 'Radio', videos: [video('soon', '', { about: ['Premieres 12/28/26, 11:00 AM'], badge: 'Upcoming' }), video('radio1', '1 day ago'), video('radio2', '1 month ago')] },
    [quiet]: { title: 'Quiet' },
    [space]: { title: 'Space', videos: [video('space1', '5 hours ago')] },
  },
  feeds: { FEsubscriptions: [[tile({ id: videoId('sub'), title: 'Upload', lines: ['Harbor', '1 day ago'] })]], FEwhat_to_watch: [[]],
    FEchannels: [[tile({ id: quiet, title: 'Quiet', type: 'CHANNEL', badge: '', lines: ['@quiet', '1 subscriber'], thumb: '//yt3.googleusercontent.com/quiet-list=s88' })]] },
});
function service(youtube, options = {}) {
  const connection = { id: 'c1', type: 'youtube', config: { authMode: 'innertube', tvClientId: 'id', tvClientSecret: 'secret', tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: NOW + 1e9, ...options.config } }, clock = { now: NOW };
  return { connection, clock, req: { user: { id: 'owner' } }, service: createInnertubeService({ getConnection: () => connection, saveConfig() {}, env: {}, now: () => clock.now, createInnertube: youtube.createInnertube, visitorData: async () => 'visitor', log: { warn() {}, info() {} }, requestTimeout: 2000, ...options }) };
}
const favorites = (...ids) => ids.map(id => ({ id, title: id }));
const ids = page => page.items.map(i => i.id.replace(/-+$/, ''));

test('favorites: the newest videos of only those channels, newest first, with what is on air beside them', async () => {
  const youtube = fakeYouTube(world()), f = service(youtube);
  const page = await f.service.favorites(f.req, f.connection, undefined, { favorites: favorites(news, radio, quiet, space) });
  assert.deepEqual(ids(page), ['news1', 'space1', 'radio1', 'news2', 'news3', 'radio2'], 'a premiere still to come is left out');
  assert.deepEqual(page.live.map(i => [i.id, i.contentKind, i.viewers]), [[videoId('newslive'), 'live', '5.7K']]);
  assert.equal(page.partial, false, 'a channel without uploads is not a failure'); assert.equal(page.nextPageToken, null); assert.equal(page.waiting, 0);
  assert.equal(page.items[0].connectionId, 'c1'); assert.equal(page.items[0].channelId, news); assert.equal(page.items[0].subtitle, 'News');
  assert.ok(!youtube.requests.some(r => r.client === 'TVHTML5'), 'no account needed: a favorite outlives the subscription');
  const before = youtube.requests.length;
  await f.service.favorites(f.req, f.connection, undefined, { favorites: favorites(news, radio, quiet, space) });
  assert.equal(youtube.requests.length - before, 1, 'a second visit is answered from the last few minutes; only the channel without uploads is looked at again');
  await f.service.channelVideos(f.req, f.connection, news);
  assert.equal(youtube.requests.length - before, 1, "and so is the channel's own page");
  youtube.world.channels[space].videos.unshift(video('space2', '1 minute ago'));
  assert.equal(ids(await f.service.favorites(f.req, f.connection, undefined, { favorites: favorites(news, space), fresh: true }))[0], 'space2', 'Refresh asks YouTube');
  assert.deepEqual(await f.service.favorites(f.req, f.connection, undefined, {}), { items: [], live: [], partial: false, waiting: 0, nextPageToken: null });
});

test('favorites go on with "Load more", reading further only in the channels that need it', async () => {
  const base = world();
  base.channels[news].videos = Array.from({ length: 65 }, (_, n) => video(`n${n}`, `${n + 1} hours ago`));
  base.channels[space].videos = Array.from({ length: 65 }, (_, n) => video(`s${n}`, `${n + 1} weeks ago`));
  const youtube = fakeYouTube(base), f = service(youtube), order = [];
  let page = await f.service.favorites(f.req, f.connection, undefined, { favorites: favorites(news, space) });
  assert.equal(youtube.asked('videos:' + space).length, 0, 'the slow channel is not read further yet');
  order.push(...ids(page));
  for (let guard = 0; page.nextPageToken && guard < 10; guard++) {
    const token = page.nextPageToken;
    page = await f.service.favorites(f.req, f.connection, token);
    order.push(...ids(page));
    await assert.rejects(f.service.favorites(f.req, f.connection, token), { status: 410 });
  }
  assert.equal(order.length, 130); assert.equal(new Set(order).size, 130);
  assert.deepEqual(order, [...base.channels[news].videos, ...base.channels[space].videos].map(v => v.title));
});

test('a failing channel is left out and said so; a list from an earlier visit stands in for it', async () => {
  const youtube = fakeYouTube(world()), f = service(youtube, { config: { tvRefreshToken: null } }), list = favorites(news, space);
  youtube.world.channels[space].fail = true;
  const without = await f.service.favorites(f.req, f.connection, undefined, { favorites: list });
  assert.equal(without.partial, true); assert.deepEqual(ids(without), ['news1', 'news2', 'news3']);
  youtube.world.channels[space].fail = false;
  assert.equal((await f.service.favorites(f.req, f.connection, undefined, { favorites: list })).partial, false, 'the next visit asks again');
  youtube.world.down = true; f.clock.now += 3600000;
  const stale = await f.service.favorites(f.req, f.connection, undefined, { favorites: list });
  assert.equal(stale.partial, true); assert.deepEqual(ids(stale), ['news1', 'space1', 'news2', 'news3']);
  const cold = service(fakeYouTube({ ...world(), down: true }));
  await assert.rejects(cold.service.favorites(cold.req, cold.connection, undefined, { favorites: list }), { status: 502 });
  // "Load more" that fails can be tried again: the page was never delivered.
  const long = world(); long.channels[news].videos = Array.from({ length: 65 }, (_, n) => video(`n${n}`, `${n + 1} hours ago`));
  const flaky = fakeYouTube(long), g = service(flaky, { config: { tvRefreshToken: null } });
  const channel = await g.service.channelVideos(g.req, g.connection, news);
  flaky.world.down = true;
  await assert.rejects(g.service.channelVideos(g.req, g.connection, news, channel.nextPageToken), { status: 502 });
  flaky.world.down = false;
  assert.equal(ids(await g.service.channelVideos(g.req, g.connection, news, channel.nextPageToken))[0], 'n30');
});

test('a server YouTube does not answer without an account reads the channels through the account', async () => {
  const base = world();
  base.channels[news].fail = true;
  base.feeds[news] = [[tile({ id: videoId('tvnews'), title: 'From the TV app', lines: ['1 day ago'] }), tile({ id: videoId('other'), title: 'A collaboration', lines: ['Space', '1 day ago'], channel: space })]];
  // Only the TV client gets an answer.
  const { createInnertube } = fakeYouTube(base);
  const g = service({ createInnertube: async options => ({ ...await createInnertube(options), ...(options.client_type ? {} : { actions: { execute: async () => { throw new Error('Request failed with status code 403'); } } }) }) });
  const page = await g.service.favorites(g.req, g.connection, undefined, { favorites: favorites(news) });
  assert.deepEqual(ids(page), ['tvnews']); assert.equal(page.items[0].channelId, news);
});

test('with many favorites a page reads 30 channels, the recently active first, and says how many wait', async () => {
  const many = Array.from({ length: 70 }, (_, n) => channelId(`many${n}`)), base = world();
  many.forEach((id, n) => { base.channels[id] = { title: id, videos: [video(`v${n}`, `${n + 2} weeks ago`)] }; });
  // The Latest list knows that the last channel uploaded an hour ago.
  base.channels[many[69]].videos.unshift(video('fresh', '1 hour ago'));
  base.feeds.FEsubscriptions = [[tile({ id: videoId('fresh'), title: 'fresh', lines: ['Many', '1 hour ago'], channel: many[69] })]];
  const youtube = fakeYouTube(base), f = service(youtube);
  await f.service.subscriptionsFeed(f.req, f.connection);
  youtube.requests.length = 0;
  const reads = () => youtube.requests.filter(r => r.args.params === 'EgZ2aWRlb3PyBgQKAjoA').length;
  const page = await f.service.favorites(f.req, f.connection, undefined, { favorites: favorites(...many) });
  assert.equal(reads(), 30); assert.equal(page.waiting, 40); assert.equal(ids(page)[0], 'fresh'); assert.ok(page.nextPageToken);
  const second = await f.service.favorites(f.req, f.connection, page.nextPageToken);
  assert.equal(reads(), 60); assert.equal(second.waiting, 10);
});

test('newestFirst keeps undated videos beside their neighbours and drops a video two channels share', async () => {
  const at = day => new Date(NOW - day * 86400000).toISOString();
  const list = newestFirst([
    async () => ({ items: [{ id: 'a' }, { id: 'b', publishedAt: at(3) }, { id: 'shared', publishedAt: at(9) }] }),
    async () => ({ items: [{ id: 'c', publishedAt: at(1) }, { id: 'd' }, { id: 'shared', publishedAt: at(9) }, { id: 'e', publishedAt: at(10) }] }),
  ], { now: () => NOW });
  const page = await list();
  assert.deepEqual(page.items.map(i => i.id), ['c', 'd', 'a', 'b', 'shared', 'e']); assert.equal(page.more, null);
});

async function app(t, youtube) {
  const dataDir = await mkdtemp(join(tmpdir(), 'tesplay-favorites-'));
  let instance;
  const innertube = createInnertubeService({ getConnection: (req, id) => instance.ctx.getConnection(req, id), saveConfig() {}, env: {}, createInnertube: youtube.createInnertube, visitorData: async () => 'visitor', log: { warn() {}, info() {} } });
  instance = await createApp({ dataDir, setupToken: 'fixture-owner-setup', quiet: true, providerDependencies: { innertube } });
  const server = instance.app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); instance.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = () => { let cookie = ''; return async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return { status: response.status, data: await response.json() };
  }; };
  const owner = client();
  await owner('/api/auth/setup', { name: 'Owner', email: 'owner@tesplay.test', password, setupToken: 'fixture-owner-setup' });
  const connection = instance.store.saveConnection(instance.store.findUser('owner@tesplay.test').id, { type: 'youtube', name: 'YouTube', config: { authMode: 'innertube', tvClientId: 'id', tvClientSecret: 'secret', tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: Date.now() + 1e9 } });
  return { instance, owner, client, connection, store: instance.store };
}
const star = (c, id, extra = {}) => ({ connectionId: c.id, kind: 'channel', id, title: id, ...extra });

test("a favorite's picture comes from YouTube's answers, is filled in for older stars, and no outside address is sent", async t => {
  const youtube = fakeYouTube(world()), f = await app(t, youtube), c = f.connection;
  const profileId = (await f.owner('/api/auth/status')).data.activeProfileId;
  // A star from before pictures were kept, and one whose client claims a picture.
  f.store.toggleStar(profileId, star(c, news));
  const added = await f.owner('/api/library/stars', star(c, radio, { thumbnail: 'https://evil.example/x.jpg', picture: 'https://evil.example/x.jpg' }));
  assert.equal(added.status, 200); assert.deepEqual(added.data.stars, [star(c, news), star(c, radio)], 'nothing known yet, nothing taken from the browser');
  const favorites = (await f.owner(`/api/youtube/${c.id}/favorites`)).data;
  assert.deepEqual(favorites.channels.map(ch => ch.title), [news, radio]);
  assert.ok(favorites.channels.every(ch => ch.thumbnail.startsWith('/api/media/a_')));
  assert.ok(favorites.items.length && favorites.live.length && [...favorites.items, ...favorites.live].every(i => i.poster.startsWith('/api/media/a_')));
  const state = (await f.owner('/api/library/state')).data;
  assert.deepEqual(state.stars.map(s => s.thumbnail), favorites.channels.map(ch => ch.thumbnail), 'the same picture keeps the same link');
  assert.equal(f.store.stars(profileId)[0].picture, `https://yt3.googleusercontent.com/${news}=s176-c-k-c0x00ffffff-no-rj`);
  // A channel seen in the Subscriptions list brings its picture along when it is added.
  await f.owner(`/api/youtube/${c.id}/subscriptions`);
  const third = await f.owner('/api/library/stars', star(c, quiet));
  assert.ok(third.data.stars[2].thumbnail.startsWith('/api/media/a_'));
  const sent = JSON.stringify([favorites, state, third.data, (await f.owner(`/api/youtube/${c.id}/live`)).data]);
  assert.ok(!/ytimg|googleusercontent|"picture"|evil/.test(sent));
  // YouTube down: the channels still come from this server.
  youtube.world.down = true;
  assert.equal((await f.owner('/api/library/state')).data.stars.length, 3);
  assert.equal((await f.owner('/api/library/stars', star(c, news))).data.stars.length, 2, 'and can be removed');
});

test('favorites and live belong to the profile; members see them on a shared connection, remotes and strangers do not', async t => {
  const youtube = fakeYouTube(world()), f = await app(t, youtube), c = f.connection;
  await f.owner('/api/library/stars', star(c, news));
  const live = `/api/youtube/${c.id}/live`, favorites = `/api/youtube/${c.id}/favorites`;
  assert.deepEqual((await f.owner(live)).data.groups.map(g => g.id), ['favorites']);
  assert.equal((await f.owner('/api/accounts', { name: 'Passenger', email: 'passenger@tesplay.test', password, grants: [{ connectionId: c.id, kinds: ['video'], sections: null, categories: null }] })).status, 201);
  const member = f.client();
  await member('/api/auth/login', { email: 'passenger@tesplay.test', password });
  assert.deepEqual((await member(favorites)).data.channels, []); assert.deepEqual((await member(live)).data.groups, []);
  assert.equal((await member('/api/library/stars', star(c, space))).status, 200);
  assert.deepEqual((await member(favorites)).data.channels.map(ch => ch.id), [space]);
  assert.deepEqual((await f.owner(favorites)).data.channels.map(ch => ch.id), [news]);
  // Another profile of the owner starts with none.
  const second = (await f.owner('/api/profiles', { name: 'Second', color: '#658a73' })).data.profiles.at(-1);
  await f.owner(`/api/profiles/${second.id}/select`, {});
  assert.deepEqual((await f.owner(favorites)).data.channels, []);
  assert.equal((await f.client()(favorites)).status, 401);
  const stranger = f.client();
  await f.owner('/api/accounts', { name: 'Stranger', email: 'stranger@tesplay.test', password, grants: [] });
  await stranger('/api/auth/login', { email: 'stranger@tesplay.test', password });
  for (const path of [favorites, live]) assert.equal((await stranger(path)).status, 403);
  const remote = f.client(), pairing = (await member('/api/remote/pair', {})).data;
  assert.equal((await remote('/api/auth/remote/redeem', { code: pairing.code, token: pairing.token })).status, 200);
  assert.equal((await remote(`/api/youtube/${c.id}/feed`)).status, 200);
  for (const path of [favorites, live]) assert.equal((await remote(path)).status, 403, 'a remote-only browser gets no new rights');
  assert.deepEqual((await remote('/api/library/state')).data.stars.map(s => s.id), [space], 'but still sees and changes the favorites');
});
