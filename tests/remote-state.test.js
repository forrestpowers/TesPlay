import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const code = ts.transpileModule(readFileSync(new URL('../src/remote-state.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { remoteReportInterval } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const remoteServer = readFileSync(new URL('../server/remote.js', import.meta.url), 'utf8');

test('the screen reports every second only while a paired phone follows something playing', () => {
  assert.equal(remoteReportInterval(true, true), 1000);
});

test('an idle or unpaired screen reports slowly, yet often enough to stay shown as online', () => {
  // The server calls a screen offline once its last report is this old.
  const offlineAfter = Number(/stateUpdatedAt\s*<\s*(\d+)/.exec(remoteServer)?.[1]);
  assert.ok(offlineAfter > 0, 'the offline limit is still in server/remote.js');
  for (const [playerOpen, paired] of [[false, false], [false, true], [true, false]]) {
    const wait = remoteReportInterval(playerOpen, paired);
    assert.ok(wait > 1000, 'slower than once a second');
    // Two reports in a row may be lost before the phone would see the screen as offline.
    assert.ok(wait * 3 <= offlineAfter, `${wait} ms leaves room for two lost reports`);
  }
});
