import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const code = ts.transpileModule(readFileSync(new URL('../src/live-guide.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { guideWindow, halfHourMarks, placePrograms, windowMinutes, onAir, shimmerDelay, SHIMMER_MS } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

const at = (hhmm) => Date.parse(`2026-12-04T${hhmm}:00Z`);
const program = (title, start, end) => ({ title, start: new Date(at(start)).toISOString(), end: new Date(at(end)).toISOString() });

test('the guide starts at the half hour that has begun and spans four hours', () => {
  const span = guideWindow(at('19:47'));
  assert.equal(span.start, at('19:30')); assert.equal(span.end, at('23:30'));
  assert.equal(windowMinutes(span), 240);
  assert.equal(halfHourMarks(span).length, 8);
  assert.equal(guideWindow(at('20:00')).start, at('20:00'));
});

test('programs are cut to the window, the one on air is marked, and overlaps are dropped', () => {
  const now = at('19:47'), span = guideWindow(now);
  const placed = placePrograms([
    program('Later', '20:00', '21:00'),
    program('Began earlier', '19:00', '20:00'),
    program('Duplicate slot', '20:00', '21:00'),
    program('Overlaps into next', '20:30', '21:30'),
    program('After the window', '23:30', '23:59'),
    { title: 'Broken', start: 'nonsense', end: 'nonsense' },
    program('Backwards', '22:00', '21:00'),
  ], span, now);
  assert.deepEqual(placed.map(p => p.title), ['Began earlier', 'Later', 'Overlaps into next']);
  const [first, second, third] = placed;
  assert.equal(first.offset, 0); assert.equal(first.length, 30); assert.equal(first.clippedStart, true);
  assert.equal(first.live, true);
  assert.equal(second.offset, 30); assert.equal(second.length, 60); assert.equal(second.live, false);
  // Shown from where the previous one ends, so blocks never sit on top of each other.
  assert.equal(third.offset, 90); assert.equal(third.length, 30);
  assert.equal(onAir([program('A', '19:00', '20:00')], now).title, 'A');
  assert.equal(onAir([program('A', '20:00', '21:00')], now), undefined);
});

test('the bar of a program on air ends at the line for now', () => {
  const css = readFileSync(new URL('../src/live-guide.css', import.meta.url), 'utf8');
  // The bar is measured from the inside of the block, so what the block is moved by comes off its length.
  const moved = css.match(/left: calc\(var\(--at\) \* var\(--guide-minute\) \+ (\d+)px\)/)?.[1];
  assert.ok(moved);
  assert.ok(css.includes(`width: calc((var(--guide-now) - var(--at)) * var(--guide-minute) - ${moved}px)`));
});

test('loading rows that appear at different moments shimmer in step', () => {
  // Where a row is in its sweep at time t, having started at time s with the delay for s.
  const phase = (t, s) => (t - s - parseFloat(shimmerDelay(s))) % SHIMMER_MS;
  for (const t of [9000, 12345, 20000]) assert.equal(phase(t, 100), phase(t, 3777));
  assert.equal(shimmerDelay(0), '0ms');
  assert.equal(shimmerDelay(SHIMMER_MS * 3 + 250), '-250ms');
  assert.match(readFileSync(new URL('../src/live-guide.css', import.meta.url), 'utf8'), new RegExp(`guide-loading ${SHIMMER_MS / 1000}s`));
});
