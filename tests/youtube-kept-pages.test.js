import test from 'node:test';
import assert from 'node:assert/strict';
import { createInnertubeService, registerInnertubeRoutes } from '../server/youtube-innertube.js';
import { fakeYouTube, channelId, videoId, tile } from './fixtures/fake-youtube.js';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const upload = n => tile({ id: videoId(`up${n}`), title: `Upload ${n}`, lines: ['Harbor', '1 day ago'], channel: channelId('harbor') });
const world = () => ({ channels: { [channelId('harbor')]: { title: 'Harbor' } }, feeds: {
  FEwhat_to_watch: [[upload(1), upload(2)], [upload(3)], [upload(4)]], FEsubscriptions: [[upload(5)]], FEhistory: [[upload(6)]], FEplaylist_aggregation: [[]],
  FEchannels: [[tile({ id: channelId('harbor'), title: 'Harbor', type: 'CHANNEL', badge: '', lines: ['1 subscriber'] })]],
} });
// One of YouTube's pages at a time, unless a test is about putting several into one.
function service(youtube, videosPerPage = 1) {
  const connection = { id: 'c1', type: 'youtube', config: { authMode: 'innertube', tvClientId: 'id', tvClientSecret: 'secret', tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: NOW + 1e9 } }, clock = { now: NOW };
  return { connection, clock, req: { user: { id: 'owner' } }, service: createInnertubeService({ getConnection: () => connection, saveConfig: (_req, _c, patch) => { connection.config = { ...connection.config, ...patch }; }, env: {}, now: () => clock.now, createInnertube: youtube.createInnertube,
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }), visitorData: async () => 'visitor', log: { warn() {}, info() {} }, requestTimeout: 2000, videosPerPage }) };
}
const ids = page => page.items.map(i => i.id.replace(/-+$/, ''));

test('Home, Latest and Subscriptions are asked once in five minutes; Refresh always asks', async () => {
  const youtube = fakeYouTube(world()), f = service(youtube), { req, connection: c } = f;
  for (const [name, browseId] of [['home', 'FEwhat_to_watch'], ['subscriptionsFeed', 'FEsubscriptions'], ['channels', 'FEchannels']]) {
    const count = () => youtube.asked(browseId).length;
    const both = await Promise.all([f.service[name](req, c), f.service[name](req, c)]);
    assert.deepEqual({ ...both[0], nextPageToken: 0 }, { ...both[1], nextPageToken: 0 }); assert.equal(count(), 1, name);
    f.clock.now += 5 * 60000 - 1; await f.service[name](req, c); assert.equal(count(), 1);
    await f.service[name](req, c, undefined, { fresh: true }); assert.equal(count(), 2);
    f.clock.now += 5 * 60000 + 1; await f.service[name](req, c); assert.equal(count(), 3);
  }
  // Live uses the same pages when they are at most two minutes old, and the history is never kept.
  await f.service.subscriptionsFeed(req, c);
  const before = youtube.requests.filter(r => r.client === 'TVHTML5').length;
  await f.service.live(req, c);
  assert.equal(youtube.requests.filter(r => r.client === 'TVHTML5').length - before, 1, 'only Home was too old');
  for (const _ of [1, 2]) await f.service.history(req, c);
  assert.equal(youtube.asked('FEhistory').length, 2);
});

test('every copy of a kept page goes on by itself: page tokens stay single-use and none is handed out twice', async () => {
  const youtube = fakeYouTube(world()), f = service(youtube), { req, connection: c } = f;
  const first = await f.service.home(req, c), copy = await f.service.home(req, c);
  assert.notEqual(first.nextPageToken, copy.nextPageToken); assert.equal(youtube.asked('FEwhat_to_watch').length, 1);
  const second = await f.service.home(req, c, first.nextPageToken);
  assert.deepEqual(ids(second), ['up3']);
  await assert.rejects(f.service.home(req, c, first.nextPageToken), { status: 410 });
  assert.deepEqual(ids(await f.service.home(req, c, copy.nextPageToken)), ['up3'], 'the other copy still has its own');
  const later = await f.service.home(req, c);
  assert.deepEqual(ids(later), ['up1', 'up2']); assert.deepEqual(ids(await f.service.home(req, c, later.nextPageToken)), ['up3']);
  assert.deepEqual(ids(await f.service.home(req, c, second.nextPageToken)), ['up4']);
});

test('kept pages belong to one visitor and one account, and go when the account does', async () => {
  const youtube = fakeYouTube(world()), f = service(youtube), { req, connection: c } = f, count = () => youtube.asked('FEwhat_to_watch').length;
  const page = await f.service.home(req, c);
  await f.service.home({ user: { id: 'member' } }, { ...c, shared: true }); assert.equal(count(), 2, 'not shared between accounts of this server');
  c.config = { ...c.config, tvRefreshToken: 'someone else' }; await f.service.home(req, c); assert.equal(count(), 3, 'another Google account');
  f.service.forgetPages(c.id); await f.service.home(req, c); assert.equal(count(), 4, 'the connection was changed or removed');
  await assert.rejects(f.service.home(req, c, page.nextPageToken), { status: 410 }, 'its page tokens go with it');
  await f.service.signOut(req, c);
  await assert.rejects(f.service.home(req, c), { status: 409 }, 'nothing is shown after signing out');
  // A failed request is not kept, and does not stand in the way of the next.
  const g = service(youtube); youtube.world.feedsFail = true;
  await assert.rejects(g.service.home(g.req, g.connection), { status: 502 });
  youtube.world.feedsFail = false; assert.deepEqual(ids(await g.service.home(g.req, g.connection)), ['up1', 'up2']);
});

test('browsing needs no player script; the player gets its own client once the page has been sent', async () => {
  const youtube = fakeYouTube(world()), built = [], order = [];
  const f = service({ createInnertube: async options => { built.push(options); return youtube.createInnertube(options); } });
  await f.service.home(f.req, f.connection); await f.service.live(f.req, f.connection);
  assert.deepEqual(built.map(o => [o.client_type || 'WEB', o.retrieve_player]), [['TVHTML5', false], ['WEB', false]]);
  const routes = {}, app = { get: (path, ...handlers) => { routes[path] = handlers.at(-1); }, post() {} };
  registerInnertubeRoutes(app, { connection: () => f.connection, art: (_r, _c, url) => url, route: fn => fn, service: { ...f.service, mode: () => true, home: async (...args) => { order.push(['home', args[3]]); return { items: [] }; }, warm: () => order.push('player') } });
  await routes['/api/youtube/:connectionId/home']({ params: { connectionId: 'c1' }, query: { refresh: '1' }, user: { id: 'owner' } }, { json: () => order.push('sent') }, error => { throw error; });
  assert.deepEqual(order, [['home', { fresh: true }], 'sent', 'player']);
});

test('Recommended puts several of YouTube\'s short pages into one; Shorts and broadcasts do not count, repeats are left out', async () => {
  const video = (name, extra = {}) => tile({ id: videoId(name), title: name, lines: ['Harbor', '2.8M views', '8 days ago'], ...extra });
  const feed = [
    [video('a1'), video('live', { badge: 'LIVE', live: true, lines: ['Harbor', '49 watching'] }), video('short', { type: 'SHORTS', lines: ['1.2M views'] }), video('clip', { badge: '2:59' }), video('a2')],
    [video('a2'), video('b1')], [video('c1'), video('a1')], [video('d1')],
  ];
  const youtube = fakeYouTube({ ...world(), feeds: { ...world().feeds, FEwhat_to_watch: feed } }), f = service(youtube, 3), count = () => youtube.asked('FEwhat_to_watch').length;
  const first = await f.service.home(f.req, f.connection);
  assert.deepEqual(ids(first), ['a1', 'live', 'short', 'clip', 'a2', 'b1']); assert.equal(count(), 2);
  assert.deepEqual([first.items[0].views, first.items[0].publishedAt, first.items[1].views, first.items[1].viewers, first.items[2].views], ['2.8M', '2026-12-16T12:00:00.000Z', undefined, '49', '1.2M']);
  // The page as it was put together is kept too, and every copy goes on by itself.
  const copy = await f.service.home(f.req, f.connection); assert.equal(count(), 2);
  for (const page of [first, copy]) assert.deepEqual(ids(await f.service.home(f.req, f.connection, page.nextPageToken)), ['c1', 'd1']);
  // Further pages that fail leave what is there, and "Load more" asks for them.
  let refuse = true; const answer = youtube.createInnertube;
  const flaky = service({ createInnertube: async options => { const yt = await answer(options), { execute } = yt.actions; yt.actions.execute = async (endpoint, args) => { if (args.continuation && refuse) throw new Error('status code 503'); return execute(endpoint, args); }; return yt; } }, 3);
  const short = await flaky.service.home(flaky.req, flaky.connection); assert.deepEqual(ids(short), ['a1', 'live', 'short', 'clip', 'a2']);
  await assert.rejects(flaky.service.home(flaky.req, flaky.connection, short.nextPageToken), { status: 502 });
  refuse = false; assert.deepEqual(ids(await flaky.service.home(flaky.req, flaky.connection, short.nextPageToken)), ['b1', 'c1', 'd1']);
});

test('Latest runs newest first: picks YouTube puts at the front wait until the feed has come that far', async () => {
  const video = (name, ago, extra) => tile({ id: videoId(name), title: name, lines: ['Harbor', ...(ago ? ['1K views', ago] : [])], ...extra });
  const feed = [
    [video('pick10', '10 days ago'), video('pick1', '1 day ago'), video('pick5', '5 days ago'), video('new0', '3 hours ago'), video('new1', '1 day ago'), video('air', '', { badge: 'LIVE', live: true }), video('new2', '2 days ago'), video('short', '', { type: 'SHORTS' })],
    [video('new3', '3 days ago'), video('pick5', '5 days ago'), video('new6', '6 days ago')],
    [video('new9', '9 days ago')], [video('new12', '12 days ago')],
  ];
  const youtube = fakeYouTube({ ...world(), feeds: { ...world().feeds, FEsubscriptions: feed } }), f = service(youtube, 4);
  const pages = []; let token;
  do { const page = await f.service.subscriptionsFeed(f.req, f.connection, token); pages.push(ids(page)); token = page.nextPageToken; } while (token);
  assert.deepEqual(pages, [['new0', 'pick1', 'new1', 'air', 'new2', 'short'], ['new3', 'pick5', 'new6', 'new9'], ['pick10', 'new12']]);
});
