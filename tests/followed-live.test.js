import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
const code = name => ts.transpileModule(fs.readFileSync(new URL(`../src/${name}.ts`, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const asModule = text => 'data:text/javascript;base64,' + Buffer.from(text).toString('base64');
const pages = asModule(code('youtube-pages'));
// The hook itself runs in a browser; here only the parts without React are used.
const { readFollowedLive, writeFollowedLive, liveSummary } = await import(asModule(code('followed-live').replace(/^import .* from 'react';$/m, '').replace(/^import .* from '\.\/api';$/m, '').replace("'./youtube-pages'", JSON.stringify(pages))));
const { forgetKeptPages } = await import(pages);
const storage = () => { const map = new Map(); return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key), key: index => [...map.keys()][index] ?? null, get length() { return map.size; } }; };
const item = (id, channelId, subtitle) => ({ id, title: id, type: 'video', source: 'YouTube', contentKind: 'live', channelId, subtitle });

test('the Home tile names the channels on air, each once, and says when nobody is', () => {
  assert.equal(liveSummary([item('a', 'c1', 'News'), item('b', 'c2', 'Radio'), item('c', 'c1', 'News')], false), '2 live · News, Radio');
  assert.equal(liveSummary([], false), 'Checking who is live…'); assert.equal(liveSummary([], true), 'Nobody is live right now');
});
test('coming back to Home shows who was live a moment ago, never longer than ten minutes, and only to that account', () => {
  const kept = storage(), now = 1e12;
  writeFollowedLive('user:profile', 'yt', { at: now, items: [item('a', 'c1', 'News')], answered: true }, kept);
  assert.deepEqual(readFollowedLive('user:profile', 'yt', kept, now + 9 * 60000).items.map(i => i.id), ['a']);
  assert.equal(readFollowedLive('user:profile', 'yt', kept, now + 11 * 60000), undefined); assert.equal(readFollowedLive('user:other', 'yt', kept, now), undefined);
  forgetKeptPages('yt', kept); assert.equal(readFollowedLive('user:profile', 'yt', kept, now), undefined, 'gone with the Google account');
});
