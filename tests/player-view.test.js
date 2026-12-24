// The engine reports four times a second; the player is drawn again only when the viewer can see a difference.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const { outputText } = ts.transpileModule(readFileSync(new URL('../src/player-view.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { playerViewChanged } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

const state = (changes = {}) => ({
  phase: 'playing', isLive: false, positionSeconds: 100.1, durationSeconds: 3600, seekableStartSeconds: 0, seekableEndSeconds: 3600,
  muted: false, volume: 1, audioTracks: [{ id: 'a' }], subtitleTracks: [], activeSubtitleCues: [], diagnostics: { renderedFrames: 50 }, ...changes,
});

test('a new position alone redraws the player only when the seek bar shows it', () => {
  const shown = state();
  assert.equal(playerViewChanged(shown, state({ positionSeconds: 100.35, diagnostics: { renderedFrames: 57 } }), true), false, 'the same second on the clock');
  assert.equal(playerViewChanged(shown, state({ positionSeconds: 101.1 }), true), true, 'the clock moves on');
  assert.equal(playerViewChanged(shown, state({ positionSeconds: 160 }), false), false, 'the controls are hidden');
  assert.equal(playerViewChanged(state({ isLive: true }), state({ isLive: true, positionSeconds: 160, seekableEndSeconds: 3660 }), true), false, 'a live channel has no seek bar');
  const clip = { durationSeconds: 20, seekableEndSeconds: 20 };
  assert.equal(playerViewChanged(state({ ...clip, positionSeconds: 5.1 }), state({ ...clip, positionSeconds: 5.35 }), true), true, 'on a short video a quarter second is a visible step');
});

test('everything else the viewer sees redraws the player at once, controls hidden or not', () => {
  const shown = state();
  for (const changes of [{ phase: 'paused' }, { phase: 'buffering' }, { muted: true }, { volume: 0.5 }, { audioTracks: [{ id: 'a' }, { id: 'b' }] },
    { subtitleTracks: [{ id: 'cea608-cc1' }] }, { selectedSubtitleTrackId: 'cea608-cc1' }, { activeSubtitleCues: [{ id: '1', text: 'HELLO' }] }])
    assert.equal(playerViewChanged(shown, state(changes), false), true, JSON.stringify(changes));
  const caption = (text, endSeconds) => state({ activeSubtitleCues: [{ id: '1', startSeconds: 100, endSeconds, text }] });
  assert.equal(playerViewChanged(caption('HELLO', 101), caption('HELLO', 102), false), false, 'the same words, still on screen');
  assert.equal(playerViewChanged(caption('HELLO', 101), caption('HELLO THERE', 101), false), true);
  assert.equal(playerViewChanged(state({ diagnostics: { renderedFrames: 0 } }), state(), false), true, 'the first frame takes the poster away');
});

test('the player reads the newest position, not the last one drawn, when it is used', () => {
  const player = readFileSync(new URL('../src/TesPlayer.tsx', import.meta.url), 'utf8');
  assert.match(player, /const now = \(\) => latest\.current \? timeline\(latest\.current\) : null;/);
  assert.equal(player.match(/\{start,end,position\}=range\(now\(\)\)/g)?.length, 2, 'skips and the arrow keys');
  assert.match(player, /reportRemote\.current = \(\) => \{ const state=remotePlayback\(now\(\)/, 'the phone remote gets every position');
  assert.match(player, /if\(!seekBarShown\.current&&latest\.current\)draw\(latest\.current\);setControlsVisible\(true\)/, 'the bar is up to date when it appears');
});
