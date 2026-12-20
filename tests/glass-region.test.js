import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const code = ts.transpileModule(readFileSync(new URL('../src/navigation/glass-region.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { SCAN_AHEAD, SCAN_BEHIND, covers, followsPage, grow, intersects, overscan, shifted } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

// The dock near the bottom of a 1180x919 window, with its 40px margin.
const need = { left: 300, top: 780, width: 580, height: 150 };

test('while scrolling, more page is drawn ahead of the bar than behind it', () => {
  assert.deepEqual(overscan(1, 2000, 9000), { above: SCAN_BEHIND, below: SCAN_AHEAD });
  assert.deepEqual(overscan(-1, 2000, 9000), { above: SCAN_AHEAD, below: SCAN_BEHIND });
  assert.deepEqual(overscan(0, 2000, 9000), { above: SCAN_BEHIND, below: SCAN_BEHIND });
});

test('nothing is drawn beyond what the page can still scroll', () => {
  assert.deepEqual(overscan(-1, 30.4, 9000), { above: 31, below: SCAN_BEHIND });
  assert.deepEqual(overscan(1, 8990, 9000), { above: SCAN_BEHIND, below: 10 });
  assert.deepEqual(overscan(1, 0, 0), { above: 0, below: 0 });
  // A page shorter than the window reports a negative scroll range.
  assert.deepEqual(overscan(1, 0, -200), { above: 0, below: 0 });
});

test('a wide picture is the bar region with the strips added', () => {
  assert.deepEqual(grow(need, { above: 120, below: 480 }), { left: 300, top: 660, width: 580, height: 750 });
  assert.deepEqual(grow(need, { above: 0, below: 0 }), need);
});

test('a wide picture is reused until the page has scrolled past its strip', () => {
  const picture = { ...grow(need, overscan(1, 2000, 9000)), scrollX: 0, scrollY: 2000, follows: true };
  assert.ok(covers(picture, need, 0, 2000));
  assert.ok(covers(picture, need, 0, 2000 + SCAN_AHEAD));
  assert.ok(!covers(picture, need, 0, 2000 + SCAN_AHEAD + 1));
  // A small reversal is covered too, a larger one is not.
  assert.ok(covers(picture, need, 0, 2000 - SCAN_BEHIND));
  assert.ok(!covers(picture, need, 0, 2000 - SCAN_BEHIND - 1));
  // Sideways movement is never covered: the picture is no wider than the bar region.
  assert.ok(!covers(picture, need, 5, 2000));
  assert.deepEqual(shifted(picture, 0, 2100), { left: 300, top: 560, width: 580, height: 750 });
});

test('a picture with something that stays put while the page moves is never slid along', () => {
  const picture = { ...grow(need, { above: 120, below: 480 }), scrollX: 0, scrollY: 2000, follows: false };
  assert.ok(covers(picture, need, 0, 2000), 'still good while nothing has moved');
  assert.ok(!covers(picture, need, 0, 2001));
});

test('the picture taken at rest covers the bar only where it was taken', () => {
  const picture = { ...need, scrollX: 0, scrollY: 300, follows: false };
  assert.ok(covers(picture, need, 0, 300));
  assert.ok(!covers(picture, need, 0, 300.5));
  // The bar grew (its actions opened): the old picture no longer holds all of it.
  assert.ok(!covers(picture, { ...need, width: 700 }, 0, 300));
});

test('what travels with the page and what does not', () => {
  assert.ok(followsPage(['plain', 'plain', 'plain']));
  assert.ok(!followsPage(['plain', 'fixed', 'plain']));
  assert.ok(!followsPage(['plain', 'sticky', 'plain']), 'stuck to the window');
  assert.ok(followsPage(['sticky', 'plain', 'scroller', 'plain']), 'stuck inside a list that itself travels');
  assert.ok(!followsPage(['sticky', 'scroller', 'sticky', 'plain']), 'the list is stuck to the window');
  assert.ok(!followsPage(['plain', 'scroller', 'fixed']));
  assert.ok(followsPage([]));
});

test('boxes that only touch do not intersect', () => {
  assert.ok(intersects(need, { left: 879, top: 929, width: 10, height: 10 }));
  assert.ok(!intersects(need, { left: 880, top: 800, width: 10, height: 10 }));
  assert.ok(!intersects(need, { left: 300, top: 930, width: 10, height: 10 }));
});
