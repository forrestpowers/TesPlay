import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

async function load(path) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
  return import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
}
const myList = await load('../src/my-list.ts');
const layout = await load('../src/home-layout.ts');

test('My List keeps live channels, movies, shows and YouTube apart, in the order they were saved', () => {
  const items = [
    { id: 'm2', type: 'movie', title: 'Second film', source: 'My IPTV', providerType: 'xtream' },
    { id: 'cnn', type: 'live', title: 'CNN', source: 'My IPTV', providerType: 'xtream' },
    { id: 'yt', type: 'video', title: 'Upload', source: 'YouTube', providerType: 'youtube' },
    { id: 's1', type: 'series', title: 'Show', source: 'My IPTV', providerType: 'xtream' },
    { id: 'm1', type: 'movie', title: 'First film', source: 'My IPTV', providerType: 'xtream' },
    { id: 'e1', type: 'episode', title: 'Episode', source: 'My IPTV', providerType: 'xtream' },
    { id: 'bbc', type: 'live', title: 'BBC', source: 'My IPTV', providerType: 'xtream' },
    { id: 'catchup:7:1766600000:1766603600', type: 'video', title: 'Last night', source: 'My IPTV', providerType: 'xtream' },
  ];
  const groups = myList.groupMyList(items);
  assert.deepEqual(groups.map(g => [g.title, g.items.map(i => i.id)]), [
    ['Live TV', ['cnn', 'bbc']], ['Catch-up', ['catchup:7:1766600000:1766603600']], ['Movies', ['m2', 'm1']], ['TV shows', ['s1', 'e1']], ['YouTube', ['yt']],
  ]);
  assert.deepEqual(myList.groupMyList([]), [], 'empty lists are left out');
});

test('a home arrangement saved with the single My List gives each list its place and hidden state', () => {
  const ids = myList.myListSectionIds;
  assert.deepEqual(layout.expandLegacySection({ order: ['my-list', 'libraries'], hidden: [] }, 'my-list', ids), { order: [...ids, 'libraries'], hidden: [] });
  assert.deepEqual(layout.expandLegacySection({ order: ['libraries'], hidden: ['my-list'] }, 'my-list', ids).hidden, ids);
  const current = { order: ['libraries', 'my-list:live'], hidden: [] };
  assert.equal(layout.expandLegacySection(current, 'my-list', ids), current, 'newer arrangements are untouched');
  assert.equal(layout.expandLegacySection(null, 'my-list', ids), null);
});

test('movies, episodes and videos play from their card; only a series opens its details page', async () => {
  const source = await readFile(new URL('../src/components.tsx', import.meta.url), 'utf8');
  assert.match(source, /const hasDetails = !!details && !youtube && \(item\.type === "series" \|\| item\.type === "folder" && !!item\.seriesId\);/);
});

test('the Live TV list puts the most-started channels first, then the most watched, others in saved order', () => {
  const channel = id => ({ id, title: id, type: 'live', connectionId: 'c' });
  const saved = ['a', 'b', 'c', 'd', 'e', 'f'].map(channel);
  const key = item => `c:live:${item.id}`;
  const use = { 'c:live:c': { plays: 4, seconds: 60 }, 'c:live:e': { plays: 1, seconds: 9000 }, 'c:live:b': { plays: 4, seconds: 600 }, 'c:live:f': { plays: 4, seconds: 600 } };
  // Starts first; watch time breaks ties; equal totals and never-played channels keep their saved order.
  assert.deepEqual(myList.mostPlayedFirst(saved, use, key).map(item => item.id), ['b', 'f', 'c', 'e', 'a', 'd']);
  assert.deepEqual(myList.mostPlayedFirst(saved, undefined, key).map(item => item.id), ['a', 'b', 'c', 'd', 'e', 'f']);
});
