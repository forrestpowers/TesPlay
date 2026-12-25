import test from 'node:test';
import assert from 'node:assert/strict';
import { createInnertubeService } from '../server/youtube-innertube.js';
import { createAnswerCache, gather, interleave } from '../server/youtube-pages.js';
import { fakeYouTube, channelId, videoId, tile } from './fixtures/fake-youtube.js';

const NOW = Date.parse('2026-12-24T12:00:00Z');
const [news, radio, quiet, space] = ['news', 'radio', 'quiet', 'space'].map(channelId);
const world = () => ({
  channels: {
    [news]: { title: 'News', live: [{ id: videoId('news1'), title: 'Rolling news', watching: '5.7K' }], streamed: [{ id: videoId('newsold'), title: 'Yesterday' }] },
    [radio]: { title: 'Radio', live: [{ id: videoId('radio1'), title: 'Beats to relax to', watching: '6.5K' }, { id: videoId('radio2'), title: 'Beats to sleep to' }] },
    [quiet]: { title: 'Quiet' },
    [space]: { title: 'Space', scheduled: [{ id: videoId('spacewalk'), title: 'Spacewalk' }], streamed: [{ id: videoId('landing'), title: 'Landing' }] },
  },
  feeds: {
    FEsubscriptions: [[
      tile({ id: videoId('news1'), title: 'Rolling news', lines: ['News', '5.7K watching'], badge: 'LIVE', live: true, channel: news }),
      tile({ id: videoId('sub1'), title: 'Harbor cam', lines: ['Harbor', '49 watching'], badge: 'LIVE', live: true, channel: channelId('harbor') }),
      tile({ id: videoId('sub2'), title: 'An upload', lines: ['Harbor', '1 day ago'] }),
    ]],
    FEwhat_to_watch: [[
      tile({ id: videoId('home1'), title: 'Game night', lines: ['Gamer', '47K watching'], badge: 'LIVE', live: true }),
      tile({ id: videoId('home2'), title: 'Finished stream', lines: ['Gamer', 'Streamed 3 days ago'], badge: '' }),
      tile({ id: videoId('sub1'), title: 'Harbor cam', lines: ['Harbor', '49 watching'], badge: 'LIVE', live: true }),
    ]],
  },
  popular: [
    { id: videoId('home1'), title: 'Game night', author: 'Gamer', channel: channelId('gamer'), watching: '47K' },
    { id: videoId('pop1'), title: 'Big show', author: 'Show', channel: channelId('show'), watching: '75K' },
    { id: videoId('pop2'), title: 'Just ended', author: 'Show', channel: channelId('show'), ended: true },
  ],
});
export function service(youtube, { signedIn = true, clock = { now: NOW }, ...options } = {}) {
  const connection = { id: 'c1', type: 'youtube', config: { authMode: 'innertube', tvClientId: 'id', tvClientSecret: 'secret', ...(signedIn ? { tvAccessToken: 'at', tvRefreshToken: 'rt', tvExpiresAt: NOW + 1e9 } : {}) } };
  return { connection, clock, req: { user: { id: 'owner' } }, service: createInnertubeService({
    getConnection: () => connection, saveConfig: (_req, _c, patch) => { connection.config = { ...connection.config, ...patch }; }, env: {}, now: () => clock.now, createInnertube: youtube.createInnertube,
    visitorData: async () => 'visitor', log: { warn() {}, info() {} }, fetchImpl: async () => { throw new Error('offline'); }, requestTimeout: 2000, ...options,
  }) };
}
const favorites = (...ids) => ids.map(id => ({ id, title: id }));
const shape = groups => Object.fromEntries(groups.map(g => [g.id, g.items.map(i => i.id)]));

test('the Live tab holds broadcasts on air now: favorites asked directly, then subscriptions, then the rest', async () => {
  const youtube = fakeYouTube(world()), f = service(youtube);
  const page = await f.service.live(f.req, f.connection, undefined, { favorites: favorites(radio, news, quiet, space) });
  assert.deepEqual(shape(page.groups), {
    // One broadcast per channel before a channel's second one.
    favorites: [videoId('radio1'), videoId('news1'), videoId('radio2')],
    subscriptions: [videoId('sub1')],
    more: [videoId('home1'), videoId('pop1')],
  }, 'no finished, just ended or scheduled stream, and nothing twice');
  assert.equal(page.partial, false); assert.equal(page.nextPageToken, null);
  const [first] = page.groups[0].items;
  assert.equal(first.contentKind, 'live'); assert.equal(first.viewers, '6.5K'); assert.equal(first.subtitle, 'Radio'); assert.equal(first.channelId, radio); assert.equal(first.connectionId, 'c1');
  assert.equal(page.groups[0].items[2].viewers, undefined, 'no count when YouTube gives none');
  assert.equal(youtube.asked(quiet).length, 1, 'a channel that is not on air costs one small request');
  assert.ok(youtube.requests.filter(r => r.client === 'WEB').every(r => !r.player), 'reading public pages does not fetch the player script');
  // A favorite that also shows up in the feed is listed once, among the favorites.
  assert.ok(!page.groups[1].items.some(i => i.id === videoId('news1')));
});

test('live answers are shared and kept briefly; the Refresh button asks YouTube again', async () => {
  const youtube = fakeYouTube(world()), f = service(youtube), list = favorites(news, quiet);
  await Promise.all([1, 2, 3].map(() => f.service.live(f.req, f.connection, undefined, { favorites: list })));
  assert.equal(youtube.asked(quiet).length, 1, 'three visitors at once, one request per channel');
  youtube.world.channels[quiet].live = [{ id: videoId('quiet1'), title: 'Now on air' }];
  assert.ok(!shape((await f.service.live(f.req, f.connection, undefined, { favorites: list })).groups).favorites.includes(videoId('quiet1')));
  assert.ok(shape((await f.service.live(f.req, f.connection, undefined, { favorites: list, fresh: true })).groups).favorites.includes(videoId('quiet1')));
  youtube.world.channels[quiet].live = [];
  f.clock.now += 2 * 60000 + 1;
  assert.ok(!shape((await f.service.live(f.req, f.connection, undefined, { favorites: list })).groups).favorites.includes(videoId('quiet1')), 'and looks again after two minutes');
});

test('one failing or silent channel leaves the rest of the Live tab, marked partial', async () => {
  const youtube = fakeYouTube(world()), f = service(youtube, { requestTimeout: 60 });
  youtube.world.channels[radio].fail = true;
  youtube.world.channels[quiet].hang = true;
  const page = await f.service.live(f.req, f.connection, undefined, { favorites: favorites(radio, news, quiet) });
  assert.equal(page.partial, true);
  assert.deepEqual(shape(page.groups).favorites, [videoId('news1')]);
  // The account's own feeds failing leaves the public part.
  youtube.world.feedsFail = true; f.clock.now += 3 * 60000;
  const publicOnly = await f.service.live(f.req, f.connection, undefined, { favorites: favorites(news) });
  assert.equal(publicOnly.partial, true); assert.deepEqual(shape(publicOnly.groups), { favorites: [videoId('news1')], more: [videoId('home1'), videoId('pop1')] });
  const gone = service(fakeYouTube({ ...world(), down: true }));
  await assert.rejects(gone.service.live(gone.req, gone.connection, undefined, { favorites: favorites(news) }), { status: 502 }, 'nothing at all: the page says why');
});

test('an account that has to sign in again still gets the public broadcasts, and is told', async () => {
  const youtube = fakeYouTube(world()), f = service(youtube, { fetchImpl: async () => ({ ok: false, json: async () => ({ error: 'invalid_grant' }) }) });
  f.connection.config.tvExpiresAt = 0;
  const page = await f.service.live(f.req, f.connection, undefined, { favorites: favorites(news) });
  assert.deepEqual(page.groups.map(g => g.id), ['favorites', 'more']);
  assert.match(page.notice, /sign in on this screen again/); assert.equal(page.partial, true);
});

test('hundreds of favorites are asked in pages', async () => {
  const many = Array.from({ length: 150 }, (_, n) => channelId(`many${n}`)), base = world();
  for (const id of many) base.channels[id] = { title: id, live: [{ id: videoId(`v${many.indexOf(id)}`), title: 'On air' }] };
  const youtube = fakeYouTube(base), f = service(youtube);
  const first = await f.service.live(f.req, f.connection, undefined, { favorites: favorites(...many) });
  assert.equal(first.groups[0].items.length, 60); assert.ok(first.nextPageToken);
  assert.equal(youtube.requests.filter(r => r.endpoint === '/navigation/resolve_url').length, 60);
  const second = await f.service.live(f.req, f.connection, first.nextPageToken, { favorites: favorites(...many) });
  assert.deepEqual(second.groups.map(g => [g.id, g.items.length]), [['favorites', 60]]);
  const third = await f.service.live(f.req, f.connection, second.nextPageToken);
  assert.equal(third.groups[0].items.length, 30); assert.equal(third.nextPageToken, null);
});

test('gather keeps to its limits: order, concurrency, the deadline and a service that is down', async () => {
  let open = 0, most = 0;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const answers = await gather([5, 1, 3, 2], async n => { most = Math.max(most, ++open); await wait(n); open--; if (n === 3) throw new Error('three'); return n * 10; }, { concurrency: 2 });
  assert.deepEqual(answers.map(a => a?.value ?? a?.error?.message), [50, 10, 'three', 20]); assert.equal(most, 2);
  const late = await gather([1, 0], async n => { if (n) await wait(200); return 'in time'; }, { deadline: 30 });
  assert.deepEqual(late, [undefined, { value: 'in time' }]);
  let asked = 0;
  const down = await gather(Array(100).fill(0), async () => { asked++; throw new Error('down'); }, { concurrency: 4 });
  assert.equal(asked, 4, 'nothing but failures: the other 96 are not asked'); assert.equal(down.filter(Boolean).length, 4);
  assert.deepEqual(await gather([], async () => 1), []);
  assert.deepEqual(interleave([['a1', 'a2', 'a3'], [], ['b1']]), ['a1', 'b1', 'a2', 'a3']);
});

test('the answer cache shares requests, forgets on time and does not keep an answer that was dropped on its way', async () => {
  let clock = 0, calls = 0;
  const cache = createAnswerCache({ lifetime: 100, max: 2, now: () => clock });
  const ask = async () => ++calls;
  assert.deepEqual(await Promise.all([cache.load('a', ask), cache.load('a', ask)]), [1, 1]);
  clock = 99; assert.equal(await cache.load('a', ask), 1);
  assert.equal(await cache.load('a', ask, { maxAge: 50 }), 2, 'a stricter reader asks again');
  assert.equal(await cache.load('a', ask, { fresh: true }), 3);
  clock = 300;
  await assert.rejects(cache.load('a', async () => { throw new Error('down'); }));
  assert.equal(cache.last('a'), 3, 'a failure keeps the last answer');
  const flight = cache.load('b:1', async () => { await new Promise(resolve => setTimeout(resolve, 5)); return 'old account'; });
  cache.drop('b:');
  assert.equal(await flight, 'old account'); assert.equal(cache.last('b:1'), undefined);
  for (const key of ['x', 'y', 'z']) await cache.load(key, ask);
  assert.equal(cache.size, 2);
});

test("Home's live subscriptions: favorites first, then the feed, then channels that have been on air for days", async () => {
  const [harbor, days, asleep] = ['harbor', 'days', 'asleep'].map(channelId), base = world();
  const youtube = fakeYouTube({ ...base, channels: { ...base.channels, [harbor]: { title: 'Harbor' }, [asleep]: { title: 'Asleep' }, [days]: { title: 'Days', live: [{ id: videoId('days1'), title: 'Since Monday', watching: '12' }] } },
    // The list of channels goes on after its first page.
    feeds: { ...base.feeds, FEchannels: [[radio, harbor].map(id => tile({ id, title: id, type: 'CHANNEL', badge: '' })), [days, asleep].map(id => tile({ id, title: id, type: 'CHANNEL', badge: '' }))] } });
  const f = service(youtube), page = await f.service.followedLive(f.req, f.connection, { favorites: favorites(radio) });
  assert.deepEqual(page.items.map(i => i.id), ['radio1', 'radio2', 'news1', 'sub1', 'days1'].map(videoId), 'nothing from the rest of YouTube, and nothing twice');
  assert.equal(page.checking, false); assert.equal(page.items.at(-1).subtitle, 'Days'); assert.equal(page.items.at(-1).connectionId, 'c1');
  assert.equal(youtube.asked(asleep).length, 1);
  const lists = youtube.asked('FEchannels').length;
  f.clock.now += 9 * 60000; await f.service.followedLive(f.req, f.connection, { favorites: favorites(radio) });
  assert.equal(youtube.asked(asleep).length, 1, 'a quiet channel is asked again after ten minutes, not on every visit'); assert.equal(youtube.asked('FEchannels').length, lists);
  await f.service.followedLive(f.req, f.connection, { fresh: true }); assert.equal(youtube.asked(asleep).length, 2, 'Refresh asks');
  const tab = await f.service.live(f.req, f.connection, undefined, { favorites: favorites(radio) });
  assert.ok(shape(tab.groups).subscriptions.includes(videoId('days1')), 'the Live tab lists it under the subscriptions too');
});
test('Live subscriptions answer in time when channels are slow, and say that there is more to come', async () => {
  const ids = Array.from({ length: 20 }, (_, n) => channelId(`slow${n}`)), base = world();
  const youtube = fakeYouTube({ channels: { ...base.channels, ...Object.fromEntries(ids.map((id, n) => [id, { title: id, live: n === 19 ? [{ id: videoId('last'), title: 'Last' }] : [] }])) },
    feeds: { FEsubscriptions: base.feeds.FEsubscriptions, FEchannels: [ids.map(id => tile({ id, title: id, type: 'CHANNEL', badge: '' }))] }, delay: 60 });
  const f = service(youtube), first = await f.service.followedLive(f.req, f.connection, { patience: 150 });
  assert.deepEqual(first.items.map(i => i.id), ['news1', 'sub1'].map(videoId)); assert.equal(first.checking, true);
  let page = first; for (let more = 0; page.checking && more < 10; more++) page = await f.service.followedLive(f.req, f.connection, { patience: 150 });
  assert.equal(page.checking, false); assert.ok(page.items.some(i => i.id === videoId('last')));
  assert.ok(ids.every(id => youtube.asked(id).filter(r => r.endpoint !== '/browse').length === 1), 'each channel once');
  // YouTube refuses everything: the reason is told, and a browser is not kept asking.
  const down = service(fakeYouTube({ ...world(), down: true })); await assert.rejects(down.service.followedLive(down.req, down.connection, {}));
  const signedOut = service(fakeYouTube(world()), { signedIn: false }); await assert.rejects(signedOut.service.followedLive(signedOut.req, signedOut.connection), { status: 409 });
});
