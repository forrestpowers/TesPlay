import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const code = ts.transpileModule(readFileSync(new URL('../src/Player.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

// Exercise the actual parent component's JSX and callbacks with controlled
// browser effects. TesPlayer reports onError('') when it enters playing.
async function mount(item = { id: 'fixture', type: 'video', title: 'Playback regression', source: 'Local' }) {
  const slots = [], calls = [], events = [], timers = [], resolved = [];
  let cursor = 0, pending = [];
  function slot(create) { const index = cursor++; return slots[index] ??= create(); }
  const hooks = {
    useState(initial) {
      const current = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [current.value, value => { current.value = typeof value === 'function' ? value(current.value) : value; }];
    },
    useRef(initial) { return slot(() => ({ current: initial })); },
    useEffect(effect, dependencies) {
      const current = slot(() => ({}));
      if (!current.dependencies || dependencies?.some((value, i) => !Object.is(value, current.dependencies[i]))) {
        pending.push(() => { current.cleanup?.(); current.cleanup = effect(); });
        current.dependencies = dependencies;
      }
    },
  };
  function TesPlayerStub() {}
  class ApiError extends Error {}
  const modules = {
    react: hooks,
    'react/jsx-runtime': require('react/jsx-runtime'),
    'lucide-react': { X: 'icon', LoaderCircle: 'icon', SkipForward: 'icon', MonitorPlay: 'icon' },
    './playback-audio': { getPlaybackAudio() {} },
    './retain-player-dialog': { retainPlayerDialog: () => () => {} },
    './api': {
      ApiError, errorMessage: error => error.message,
      async api(path, body) { calls.push({ path, body }); return {}; },
    },
    './playback-selection': { async resolvePlayback(asked) { resolved.push(asked.id); return { url: '/api/media/fixture', type: 'video' }; } },
    './dolby-decoder': { decodesDolby: () => false },
    './TesPlayer': { default: TesPlayerStub },
    './EpisodeSelector': { default: () => null },
    './remote-state': { idleRemotePlayback: {} },
    './device-preferences': { effectiveCarMode: () => null, writeCarModeOverride() {}, clearCarMode() {}, carModeChannel: item => `${item.connectionId || ''}:${item.type}:${item.id}` },
  };
  const exports = {};
  vm.runInNewContext(code, {
    exports, crypto: webcrypto, AbortController,
    require(name) { if (name.endsWith('.css')) return {}; assert.ok(modules[name], `Unexpected dependency ${name}`); return modules[name]; },
    EventSource: class { constructor(url) { this.url = url; this.closed = false; events.push(this); } close() { this.closed = true; } },
    window: { addEventListener() {}, removeEventListener() {}, setInterval: () => 1, clearInterval() {}, setTimeout: (run, ms) => timers.push({ run, ms }), clearTimeout(id) { if (id) timers[id - 1].cancelled = true; } },
  });
  const props = { item, onClose() {} };
  let tree;
  function render() {
    cursor = 0; pending = []; tree = exports.default(props);
    for (const effect of pending) effect();
    return tree;
  }
  function find(value, predicate) {
    if (!value || typeof value !== 'object') return null;
    if (Array.isArray(value)) { for (const child of value) { const match = find(child, predicate); if (match) return match; } return null; }
    if (predicate(value)) return value;
    return find(value.props?.children, predicate);
  }
  render();
  await new Promise(resolve => setImmediate(resolve));
  render();
  const player = () => find(tree, node => node.type === TesPlayerStub);
  assert.ok(player(), 'Resolved playback mounts TesPlayer');
  return { player, calls, events, timers, resolved, props, render, alert: () => find(tree, node => node.props?.role === 'alert') };
}

test('the playing error-clear callback retains the resolved video', async () => {
  const f = await mount();
  f.player().props.onError('');
  f.render();
  assert.ok(f.player(), 'A successful playing state must not unmount the video');
  assert.equal(f.calls.length, 0, 'Playback does not require billing or stream acquisition');
  assert.equal(f.alert(), null);
});

test('a real player error removes the failed video and displays its message', async () => {
  const f = await mount();
  f.player().props.onError('The decoder could not play this source.');
  f.render();
  assert.equal(f.player(), null);
  assert.ok(f.alert());
});

const settle = async f => { await new Promise(resolve => setImmediate(resolve)); f.render(); };
const channel = { id: '7', type: 'live', providerType: 'xtream', connectionId: 'c', title: 'Channel', source: 'IPTV' };

test('a live channel that was playing is asked for again by itself, less and less often', async () => {
  const f = await mount(channel), waits = [];
  f.player().props.onPlaying();
  for (let i = 0; i < 9; i++) {
    f.player().props.onError('The connection was lost.'); f.render();
    assert.ok(f.alert(), 'the message and its button are there meanwhile');
    const timer = f.timers.at(-1); if (timer.used) break;
    waits.push(timer.ms / 1000); timer.used = true; timer.run(); f.render();
    await settle(f); assert.equal(f.alert(), null); assert.ok(f.player());
  }
  assert.deepEqual(waits, [3, 5, 10, 20, 30, 30, 60, 60]);
  assert.equal(f.resolved.length, 1 + waits.length);
});

test('a channel that never played, a film and a YouTube stream keep their message', async () => {
  const quiet = await mount(channel);
  quiet.player().props.onError('This channel is off the air.'); quiet.render();
  assert.equal(quiet.timers.length, 0);
  for (const item of [{ ...channel, type: 'movie' }, { ...channel, providerType: 'youtube' }]) {
    const f = await mount(item);
    f.player().props.onPlaying(); f.player().props.onError('The connection was lost.'); f.render();
    assert.equal(f.timers.length, 0);
  }
});

test('choosing another channel never opens the old stream once more', async () => {
  const f = await mount(channel);
  assert.ok(f.player());
  f.props.item = { ...channel, id: '8' }; f.render();
  assert.equal(f.player(), null, 'the answer on hand is for the channel before');
  await settle(f);
  assert.equal(f.player().props.item.id, '8'); assert.deepEqual(f.resolved, ['7', '8']);
});
