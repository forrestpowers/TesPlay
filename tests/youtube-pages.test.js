import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const code = ts.transpileModule(source('../src/youtube-pages.ts'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const pages = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const video = (id, extra) => ({ id, title: id, type: 'video', source: 'YouTube', ...extra });

test('the Live tab groups broadcasts once each, favorites first, and takes in what Home and Latest left out', () => {
  const now = 1_000_000_000, live = (id, channelId) => video(id, { channelId, contentKind: 'live' });
  const answer = [{ id: 'favorites', items: [live('news', 'a')] }, { id: 'more', items: [live('match', 'x'), live('radio', 'b')] }];
  const seen = [
    { group: 'more', at: now - 60000, items: [live('match', 'x'), live('camera', 'y')] },
    { group: 'subscriptions', at: now - 60000, items: [live('radio', 'b'), live('storm', 'z')] },
    { group: 'subscriptions', at: now - 11 * 60000, items: [live('long over', 'z')] },
  ];
  const groups = pages.mergeLiveGroups([...answer, ...pages.recentlySeen(seen, now)], new Set(['a', 'b']));
  assert.deepEqual(groups.map(g => [g.id, g.items.map(i => i.id)]), [
    ['favorites', ['news', 'radio']], ['subscriptions', ['storm']], ['more', ['match', 'camera']],
  ]);
  assert.deepEqual(pages.mergeLiveGroups([], new Set()), [], 'no empty groups');
  assert.equal(pages.isOnAir(live('x')), true);
  for (const item of [video('x'), video('x', { contentKind: 'upcoming' }), video('x', { contentKind: 'short' })]) assert.equal(pages.isOnAir(item), false);
});

test('videos of favorites that were read later take their place by date; undated ones stay with their neighbour', () => {
  const list = [video('b', { publishedAt: '2026-12-20T00:00:00Z' }), video('undated'), video('d', { publishedAt: '2026-12-01T00:00:00Z' }), video('a', { publishedAt: '2026-12-24T00:00:00Z' })];
  assert.deepEqual(pages.newestFirst(list).map(i => i.id), ['a', 'b', 'undated', 'd']);
  assert.deepEqual(pages.append([video('a'), video('b')], [video('b', { title: 'new' }), video('c')]).map(i => i.title), ['a', 'new', 'c']);
});

const storage = () => { const map = new Map(); return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key), key: index => [...map.keys()][index] ?? null, get length() { return map.size; } }; };
test('a tab shows what it showed last, without broadcasts that may be over by now', () => {
  const store = storage(), now = 1_000_000_000, minute = 60000;
  const page = { items: [video('a'), video('b', { contentKind: 'live' })], collections: [{ id: 'c', title: 'C' }], groups: [], live: [video('d', { contentKind: 'live' })] };
  pages.writeKeptPage('user:profile', 'c1/home', { ...page, next: 'spent token', starred: new Set() }, store, now);
  assert.deepEqual(pages.readKeptPage('user:profile', 'c1/home', store, now + 9 * minute), page);
  assert.doesNotMatch(store.getItem(store.key(0)), /spent token/, 'page tokens are not kept');
  const later = pages.readKeptPage('user:profile', 'c1/home', store, now + 11 * minute);
  assert.deepEqual([later.items.map(i => i.id), later.live], [['a'], []]);
  assert.equal(pages.readKeptPage('user:profile', 'c1/home', store, now + 13 * 60 * minute), undefined, 'not for ever');
  for (const [identity, screen] of [['user:other', 'c1/home'], ['', 'c1/home'], ['user:profile', 'c2/home']]) assert.equal(pages.readKeptPage(identity, screen, store, now), undefined);
  pages.writeKeptPage('user:profile', 'c1/live', { ...page, items: [], groups: [{ id: 'more', items: [video('d', { contentKind: 'live' })] }] }, store, now);
  assert.equal(pages.readKeptPage('user:profile', 'c1/live', store, now + minute).groups.length, 1);
  assert.equal(pages.readKeptPage('user:profile', 'c1/live', store, now + 11 * minute), undefined, 'an old Live tab says nothing');
  // Searches, channels, playlists and the watch history are not kept.
  for (const screen of ['c1/search?cats', 'c1/channel/UC1/videos', 'c1/playlists', 'c1/history']) { pages.writeKeptPage('user:profile', screen, page, store, now); assert.equal(pages.readKeptPage('user:profile', screen, store, now), undefined); }
  store.setItem('tesplay:youtube:v1:user:profile:c1/feed', '{"at":1000000000,"page":{}}'); assert.equal(pages.readKeptPage('user:profile', 'c1/feed', store, now), undefined, 'damaged');
  pages.writeKeptPage('user:profile', 'c2/home', page, store, now); store.setItem('tesplay:home:v1:user', '{}');
  pages.forgetKeptPages('c1', store);
  assert.deepEqual(Array.from({ length: store.length }, (_, i) => store.key(i)), ['tesplay:youtube:v1:user:profile:c2/home', 'tesplay:home:v1:user'], 'another account on this connection');
  pages.forgetKeptPages('', store); assert.equal(store.length, 1);
  assert.doesNotThrow(() => pages.writeKeptPage('u', 'c1/home', page, { setItem() { throw new Error('full'); } }, now));
});

test('the hub calls YouTube channels favorites and leaves IPTV category stars as they are', () => {
  const hub = source('../src/YouTube.tsx');
  assert.doesNotMatch(hub, /Unstar|Star the channels/);
  assert.match(hub, /\['live','Live',Radio\],\['favorites','Favorites',Star\]/);
  assert.match(source('../src/LibraryBrowser.tsx') + source('../src/components.tsx'), /[Ss]tar/);
  // The LIVE mark of a YouTube card is given by a page that has just asked, never by a saved item.
  assert.match(source('../src/components.tsx'), /\(onAir \|\| item\.type === "live"\) && <span className="live-badge">/);
  for (const file of ['../src/App.tsx', '../src/GlobalSearch.tsx']) assert.doesNotMatch(source(file), /onAir/);
  // On Home only the rows YouTube has just answered carry it, not My list or Continue watching.
  assert.equal(source('../src/Home.tsx').match(/onAir/g).length, 1);
  assert.match(source('../src/Home.tsx'), /<Row onAir title=/);
});

test('a video says how often it was watched and how old it is, a broadcast how many watch it', () => {
  const now = Date.parse('2026-12-30T12:00:00Z'), ago = minutes => new Date(now - minutes * 60000).toISOString(), day = 24 * 60;
  for (const [minutes, said] of [[0, 'Just now'], [1, '1 minute ago'], [59, '59 minutes ago'], [60, '1 hour ago'], [23 * 60 + 59, '23 hours ago'], [day, '1 day ago'], [13 * day, '13 days ago'], [14 * day, '2 weeks ago'], [28 * day, '4 weeks ago'], [30 * day, '1 month ago'], [330 * day, '11 months ago'], [365 * day, '1 year ago'], [11 * 365 * day, '11 years ago'], [-5, 'Just now']])
    assert.equal(pages.videoAge(ago(minutes), now), said);
  assert.equal(pages.videoAge(undefined, now), undefined); assert.equal(pages.videoAge('soon', now), undefined);
  const facts = (extra, onAir) => pages.videoFacts(video('x', extra), onAir, now);
  assert.equal(facts({ views: '2.8M', publishedAt: ago(8 * day) }), '2.8M views · 8 days ago');
  assert.equal(facts({ views: '1' }), '1 view'); assert.equal(facts({ publishedAt: ago(60) }), '1 hour ago'); assert.equal(facts({}), '');
  assert.equal(facts({ viewers: '5.2K', contentKind: 'live' }), '5.2K watching'); assert.equal(facts({ contentKind: 'live' }), '');
  // A saved broadcast cannot know whether it is still on.
  assert.equal(facts({ contentKind: 'live', viewers: '5.2K', publishedAt: ago(day) }, false), '1 day ago');
});
