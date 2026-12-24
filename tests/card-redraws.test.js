// Typing in a search box and saving the position of a playing video both draw the page again;
// the cards on it are left alone as long as what they show and call stays the same.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = name => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');

test('a stable callback is the same function on every render and always runs the newest version', async () => {
  // Two renders of one component, with React's two hooks reduced to what they promise.
  const react = 'const slots=[];let at=0;export const render=fn=>{at=0;return fn();};const useRef=v=>slots[at]?slots[at++]:(slots[at++]={current:v});const useCallback=fn=>(slots[at]??={fn},slots[at++].fn);';
  const { outputText } = ts.transpileModule(source('stable-callback.ts'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
  const { render, useStableCallback } = await import('data:text/javascript;base64,' + Buffer.from(react + outputText.replace(/^import .*$/m, '')).toString('base64'));
  const first = render(() => useStableCallback(x => `old ${x}`)), second = render(() => useStableCallback((x, y) => `new ${x} ${y}`));
  assert.equal(first, second);
  assert.equal(first('a', 'b'), 'new a b');
});

test('every page hands its cards the same functions from one render to the next', () => {
  assert.match(source('components.tsx'), /export const Card = memo\(function Card\(/);
  const app = source('App.tsx');
  assert.match(app, /const openItem = useStableCallback\(open\), inspectItem = useStableCallback\(inspect\);/);
  assert.match(app, /<MediaDetailsContext\.Provider value=\{cardActions\}>/);
  assert.doesNotMatch(app, /onOpen=\{open\}|onDetails=\{inspect\}/);
  for (const file of ['LibraryBrowser.tsx', 'IptvBundleBrowser.tsx']) assert.match(source(file), /const open ?= ?useStableCallback\(/, file);
});

test('the glass bars are not redrawn behind the player, and catch up when it closes', () => {
  const optics = source('navigation/glass-optics.ts'), schedule = optics.slice(optics.indexOf('  private schedule() {'), optics.lastIndexOf('  destroy() {'));
  assert.ok(schedule.indexOf("if (document.querySelector('.player-modal[open]')) return;") > 0);
  assert.ok(schedule.indexOf('.player-modal[open]') < schedule.indexOf('requestAnimationFrame('), 'checked before a frame is asked for');
  assert.match(source('Player.tsx'), /<dialog[\s\S]{0,200}className=\{`player-modal /);
  // Both layers over the bar are opaque; a see-through one would show a bar that stands still.
  const css = source('styles.css');
  assert.match(css, /\.player-modal \{[^}]*background: #08080a;/); assert.match(css, /\.player-modal::backdrop \{\s*background: #050507;/);
});
