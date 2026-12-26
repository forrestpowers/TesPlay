// What is on, for the player of a live channel: when the guide is asked, and how it goes on by itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const compiled = file => ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
const catchup = {}; vm.runInNewContext(compiled('catchup.ts'), { exports: catchup, Date });
const MINUTE = 60_000, T0 = Date.parse('2026-12-20T20:00:00Z');
const program = (title, from, to) => ({ title, start: new Date(T0 + from * MINUTE).toISOString(), end: new Date(T0 + to * MINUTE).toISOString() });

function mount(guide) {
  const slots = [], asked = [], timers = new Map(), clock = { now: T0 }; let cursor = 0, effects = [], count = 0;
  const exports = {}, modules = {
    react: {
      useState(first) { const slot = slots[cursor++] ??= { value: first }; return [slot.value, value => { slot.value = value; }]; },
      useEffect(run, on) { const slot = slots[cursor++] ??= {}; if (!slot.on || on.some((value, i) => value !== slot.on[i])) effects.push(() => { slot.stop?.(); slot.stop = run(); }); slot.on = on; },
    },
    './catchup': catchup, './types': { itemKey: item => `${item.connectionId}:${item.id}` },
    './api': { async api(path) { asked.push(path); if (guide.down) throw new Error('down'); return { programs: guide.programs }; } },
  };
  vm.runInNewContext(compiled('useProgramNow.ts'), { exports, AbortController, require: name => modules[name], Date: class extends Date { static now() { return clock.now; } },
    window: { setTimeout(run, ms) { timers.set(++count, { run, at: clock.now + ms }); return count; }, clearTimeout(id) { timers.delete(id); } } });
  const draw = (item, playing) => { cursor = 0; effects = []; exports.default(item, playing); for (const run of effects) run(); cursor = 0; return exports.default(item, playing); };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  /** Lets the time pass, with all that is due on the way. */
  const pass = async minutes => {
    const until = clock.now + minutes * MINUTE;
    for (;;) { const due = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0]; if (!due) break; timers.delete(due[0]); clock.now = Math.max(clock.now, due[1].at); due[1].run(); await settle(); }
    clock.now = until;
  };
  return { draw, asked, settle, pass, timers };
}
const channel = { id: '7', connectionId: 'tv', type: 'live', providerType: 'xtream' };

test('the guide is asked once the channel plays, and the next program follows without asking again', async () => {
  const guide = { programs: [program('News', -30, 30), program('Film', 30, 120)] }, page = mount(guide);
  assert.equal(page.draw(channel, false), null); assert.equal(page.asked.length, 0, 'nothing stands in the way of the picture');
  page.draw(channel, true); await page.settle();
  let now = page.draw(channel, true);
  assert.equal(now.title, 'News'); assert.equal(now.progress, .5);
  await page.pass(15); assert.equal(page.draw(channel, true).progress, .75);
  await page.pass(16); assert.equal(page.draw(channel, true).title, 'Film');
  assert.equal(page.asked.length, 1);
  guide.programs = [program('Late', 120, 180)];
  await page.pass(95); assert.equal(page.draw(channel, true).title, 'Late'); assert.equal(page.asked.length, 2, 'asked again when the list has ended');
  assert.equal(page.draw({ ...channel, id: '8' }, false), null, 'another channel does not show it');
  assert.equal(page.timers.size, 0, 'and the old one has stopped');
});

test('without a guide it is asked again every ten minutes at most, and other titles never ask', async () => {
  const page = mount({ down: true, programs: [] });
  page.draw(channel, true); await page.settle(); await page.pass(59);
  assert.equal(page.draw(channel, true), null); assert.equal(page.asked.length, 6);
  for (const item of [{ ...channel, type: 'movie' }, { ...channel, providerType: 'youtube' }]) { const other = mount({ programs: [] }); other.draw(item, true); await other.settle(); assert.equal(other.asked.length, 0); }
});
