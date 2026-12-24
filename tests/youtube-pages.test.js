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

test('the hub calls YouTube channels favorites and leaves IPTV category stars as they are', () => {
  const hub = source('../src/YouTube.tsx');
  assert.doesNotMatch(hub, /Unstar|Star the channels/);
  assert.match(hub, /\['live','Live',Radio\],\['favorites','Favorites',Star\]/);
  assert.match(source('../src/LibraryBrowser.tsx') + source('../src/components.tsx'), /[Ss]tar/);
  // The LIVE mark of a YouTube card is given by a page that has just asked, never by a saved item.
  assert.match(source('../src/components.tsx'), /\(onAir \|\| item\.type === "live"\) && <span className="live-badge">/);
  for (const file of ['../src/Home.tsx', '../src/App.tsx', '../src/GlobalSearch.tsx']) assert.doesNotMatch(source(file), /onAir/);
});
