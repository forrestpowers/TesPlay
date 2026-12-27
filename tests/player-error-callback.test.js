import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const compiled = file => ts.transpileModule(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const code = compiled('Player.tsx'), catchup = {};
vm.runInNewContext(compiled('catchup.ts'), { exports: catchup, Date });

// Exercise the actual parent component's JSX and callbacks with controlled
// browser effects. TesPlayer reports onError('') when it enters playing.
async function mount(item = { id: 'fixture', type: 'video', title: 'Playback regression', source: 'Local' }) {
  const slots = [], calls = [], events = [], timers = [], resolved = [], looks = [], asked = [], listeners = new Map(), network = { there: true, taken: false, silent: 0 };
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
  class ApiError extends Error { constructor(message, status, code) { super(message); Object.assign(this, { status, code }); } }
  const modules = {
    react: hooks,
    'react/jsx-runtime': require('react/jsx-runtime'),
    'lucide-react': { Bookmark: 'icon', CalendarClock: 'icon', ChevronLeft: 'icon', LoaderCircle: 'icon', Maximize: 'icon', Minimize: 'icon', SkipForward: 'icon' },
    './catchup': catchup,
    './playback-audio': { getPlaybackAudio() {} },
    './retain-player-dialog': { retainPlayerDialog: () => () => {} },
    './api': {
      ApiError, STREAM_TAKEN: 'stream-taken', errorMessage: error => error.message, unanswered: error => error instanceof TypeError,
      async reachable() { looks.push(network.there); return network.there; },
      async api(path, body) { calls.push({ path, body }); return {}; },
    },
    './playback-selection': { async resolvePlayback(title, settings) { resolved.push(title.id); asked.push(settings); if (network.silent-- > 0) throw new TypeError('Failed to fetch'); if (network.taken) throw new ApiError('Another screen started watching.', 409, 'stream-taken'); return { url: '/api/media/fixture', type: 'video' }; } },
    './dolby-decoder': { decodesDolby: () => false },
    './film-beginnings': { convertFrom: () => undefined },
    './TesPlayer': { default: TesPlayerStub },
    './useProgramNow': { default: () => null },
    './EpisodeSelector': { default: () => null },
    './CameraEntities': { default: () => null },
    './remote-state': { idleRemotePlayback: {} },
    './device-preferences': { effectiveCarMode: () => null, writeCarModeOverride() {}, clearCarMode() {}, carModePlays() {}, leaveFailedCarMode() {}, carModeChannel: item => `${item.connectionId || ''}:${item.type}:${item.id}` },
  };
  const exports = {};
  class Clock extends Date { static now() { return clock.now; } }
  vm.runInNewContext(code, {
    exports, crypto: webcrypto, AbortController, Date: Clock,
    require(name) { if (name.endsWith('.css')) return {}; assert.ok(modules[name], `Unexpected dependency ${name}`); return modules[name]; },
    EventSource: class { constructor(url) { this.url = url; this.closed = false; events.push(this); } close() { this.closed = true; } },
    document: { get fullscreenElement() { return page.shown; }, exitFullscreen: async () => { page.shown = null; page.changed?.(); }, addEventListener(name, run) { if (name === 'fullscreenchange') page.changed = run; }, removeEventListener() { page.changed = null; } },
    window: { addEventListener(name, run) { listeners.set(name, run); }, removeEventListener(name, run) { if (listeners.get(name) === run) listeners.delete(name); }, setInterval: () => 1, clearInterval() {}, setTimeout: (run, ms) => timers.push({ run, ms }), clearTimeout(id) { if (id) timers[id - 1].cancelled = true; } },
  });
  const props = { item, onClose() {} }, clock = { now: 1_000_000 };
  /** Which element the browser shows in full screen, and whom it tells. */
  const page = { shown: null, changed: null };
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
  return { player, calls, events, timers, resolved, looks, asked, listeners, network, props, clock, page, render, find: predicate => find(tree, predicate), alert: () => find(tree, node => node.props?.role === 'alert') };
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

test('the message stays when the failing player reports once more that it plays', async () => {
  const f = await mount(), { onError } = f.player().props;
  onError('Another screen started watching.', true); onError('');
  f.render(); assert.equal(f.player(), null); assert.ok(f.alert());
  // The next one may clear it.
  f.alert().props.children.flat().find(child => child?.type === 'button').props.onClick(); f.render(); await settle(f);
  assert.ok(f.player()); f.player().props.onError(''); f.render(); assert.ok(f.player()); assert.equal(f.alert(), null);
});

const settle = async f => { await new Promise(resolve => setImmediate(resolve)); f.render(); };
const channel = { id: '7', type: 'live', providerType: 'xtream', connectionId: 'c', title: 'Channel', source: 'IPTV' };

test('what was playing is asked for again by itself, less and less often', async () => {
  for (const item of [channel, { ...channel, type: 'movie' }, { ...channel, providerType: 'youtube' }]) {
    const f = await mount(item), waits = [];
    f.player().props.onPlaying();
    for (let i = 0; i < 9; i++) {
      f.player().props.onError('The connection was lost.'); f.render(); await settle(f);
      assert.ok(f.alert(), 'the message and its button are there meanwhile');
      const timer = f.timers.at(-1); if (timer.used) break;
      waits.push(timer.ms / 1000); timer.used = true; timer.run(); f.render();
      await settle(f); assert.equal(f.alert(), null); assert.ok(f.player());
    }
    assert.deepEqual(waits, [3, 5, 10, 20, 30, 30, 60, 60]);
    assert.equal(f.resolved.length, 1 + waits.length);
  }
});

const text = value => value == null || typeof value === 'boolean' ? '' : typeof value !== 'object' ? String(value) : Array.isArray(value) ? value.map(text).join('') : text(value.props?.children);

test('what never played keeps its message, unless it was the connection that was missing', async () => {
  const quiet = await mount(channel);
  quiet.player().props.onError('This channel is off the air.'); quiet.render(); await settle(quiet);
  assert.equal(quiet.timers.length, 0); assert.equal(quiet.looks.length, 1); assert.doesNotMatch(text(quiet.alert()), /keeps trying/);
  // The next episode begins by itself in a tunnel.
  quiet.props.item = { ...channel, id: '8' }; quiet.network.there = false; quiet.render(); await settle(quiet);
  quiet.player().props.onError('There is no connection to your server.'); quiet.render(); await settle(quiet); quiet.render();
  assert.match(text(quiet.alert()), /TesPlay keeps trying/); assert.equal(quiet.timers.at(-1).ms, 1500);
  quiet.network.there = true; quiet.timers.at(-1).run(); await settle(quiet); quiet.timers.at(-1).run(); quiet.render(); await settle(quiet);
  assert.equal(quiet.resolved.length, 3); assert.ok(quiet.player());
  // Now it is there and the channel is not.
  quiet.player().props.onError('This channel is off the air.'); quiet.render(); await settle(quiet); quiet.render();
  assert.equal(quiet.timers.length, 2); assert.doesNotMatch(text(quiet.alert()), /keeps trying/);
});

test('a channel whose connection broke before it began is opened again at once, and once more when the server answers', async () => {
  const f = await mount(channel), next = async () => { f.render(); await settle(f); f.render(); };
  const broke = async () => { const { onError } = f.player().props, own = [onError('Playback load failed.', undefined, true), onError('Playback load failed.', undefined, true)]; await next(); assert.equal(own[0], own[1], 'one break, however often it is reported'); return !!own[0]; };
  assert.equal(await broke(), true); assert.equal(f.alert(), null); assert.ok(f.player()); assert.deepEqual(f.asked.map(({ again }) => again), [false, true]);
  // Again: now it is said, and the server is waited for.
  f.network.there = false; assert.equal(await broke(), false); assert.match(text(f.alert()), /TesPlay keeps trying/); assert.equal(f.timers.at(-1).ms, 1500);
  f.network.there = true; f.timers.at(-1).run(); await settle(f); assert.equal(f.timers.at(-1).ms, 0); f.timers.at(-1).run(); await next();
  assert.ok(f.player()); assert.equal(f.asked.length, 3); const { length } = f.timers;
  // Three times is not the connection. The button begins anew, and so does a channel that has played.
  assert.equal(await broke(), false); assert.equal(f.timers.length, length); assert.doesNotMatch(text(f.alert()), /keeps trying/);
  f.find(node => node.type === 'button' && text(node) === 'Try again').props.onClick({}); await next(); assert.equal(await broke(), true); assert.equal(f.alert(), null);
  f.player().props.onPlaying(); assert.equal(await broke(), true); assert.equal(f.asked.length, 6);
  // The question where the channel is got no answer: the same.
  f.props.item = { ...channel, id: '8' }; f.network.silent = 1; await next(); await next(); assert.equal(f.alert(), null); assert.ok(f.player()); assert.equal(f.asked.length, 8);
  // An error of the channel itself is said at once, and so is a film's.
  f.props.item = { ...channel, id: '9' }; await next(); f.player().props.onError('This channel is off the air.', undefined, false); await next(); assert.equal(f.asked.length, 9); assert.ok(f.alert());
  f.props.item = { ...channel, type: 'movie' }; await next(); assert.equal(await broke(), false); assert.equal(f.asked.length, 10); assert.ok(f.alert());
});

test('a stream that somebody else on the account has now is not taken back, unless someone asks for it here', async () => {
  const f = await mount(channel), retry = () => f.find(node => node.type === 'button' && text(node) === 'Try again');
  f.player().props.onPlaying(); f.player().props.onError('Another screen started watching.', true); f.render(); await settle(f); f.render();
  assert.equal(f.timers.length, 0); assert.equal(f.listeners.has('online'), false);
  assert.match(text(f.alert()), /^Another screen started watching\. Try again to watch here instead\./);
  retry().props.onClick({}); f.render(); await settle(f); assert.ok(f.player()); assert.equal(f.asked.at(-1).again, false);
  // The player says so when it goes on by itself, and hears of it then as well.
  f.player().props.onPlaying(); f.network.taken = true; f.player().props.onError('The connection was lost.'); f.render(); await settle(f);
  assert.match(text(f.alert()), /TesPlay keeps trying/); f.timers.at(-1).run(); f.render(); await settle(f); f.render();
  assert.equal(f.asked.at(-1).again, true); assert.equal(f.timers.length, 1); assert.match(text(f.alert()), /^Another screen started watching\. Try again to watch here instead\./);
  // A lighter picture or a new conversion is not a choice either; a jump and another channel are.
  f.network.taken = false; retry().props.onClick({}); f.render(); await settle(f);
  for (const [change, again] of [[() => f.player().props.onRetry(true), true], [() => f.player().props.onRetry(), false], [() => f.player().props.onVodSeek(600, true), true], [() => f.player().props.onVodSeek(600), false], [() => { f.props.item = { ...channel, id: '8' }; }, false]]) {
    change(); f.render(); await settle(f); assert.equal(f.asked.at(-1).again, again);
  }
});

test('a server that stays away is looked for less often after a while, and not for ever', async () => {
  const lost = async () => { const f = await mount({ ...channel, type: 'movie' }); f.player().props.onPlaying(); f.network.there = false; f.player().props.onError('There is no connection to your server.'); f.render(); await settle(f); return f; };
  const look = async f => { const timer = f.timers.at(-1); if (timer.used) return null; timer.used = true; timer.run(); await settle(f); f.render(); return timer.ms; };
  const f = await lost(), waits = [];
  // A car that sleeps for hours in between has not used up its looks.
  for (let i = 0; i < 700; i++) { if (i === 100) f.clock.now += 8 * 3600_000; waits.push(await look(f)); }
  assert.deepEqual([waits.filter(ms => ms === 1500).length, waits.filter(ms => ms === 30_000).length], [599, 101]); assert.match(text(f.alert()), /TesPlay keeps trying/);
  f.network.there = true; assert.equal(await look(f), 30_000); assert.equal(await look(f), 0); await settle(f);
  assert.equal(f.resolved.length, 2); assert.ok(f.player());
  // Nobody expects it to begin by itself the next morning, and it does not say so either.
  const g = await lost(); let looks = 0; while (await look(g) !== null) looks++;
  assert.equal(looks, 799); assert.equal(g.resolved.length, 1); assert.doesNotMatch(text(g.alert()), /keeps trying/);
  g.network.there = true; g.listeners.get('online')(); g.render(); await settle(g); assert.ok(g.player(), 'the device says that it is online again');
});

test('a film that fails at the same place each time is given up, however long it takes to', async () => {
  const f = await mount({ ...channel, type: 'movie' }), fail = async place => {
    f.player().props.onPlaying(); f.render(); f.clock.now += 61_000; f.player().props.onProgress(place, 5400, 'playing');
    f.player().props.onError('The connection was lost.'); f.render(); await settle(f);
    const timer = f.timers.at(-1); if (timer.used) return null;
    timer.used = true; timer.run(); f.render(); await settle(f); return timer.ms / 1000;
  };
  // Trouble at one place after another is new each time.
  for (const place of [600, 700, 800]) assert.equal(await fail(place), 3);
  const waits = []; for (let i = 0; i < 12; i++) { const ms = await fail(801); if (ms === null) break; waits.push(ms); }
  assert.deepEqual(waits, [5, 10, 20, 30, 30, 60, 60]); assert.doesNotMatch(text(f.alert()), /keeps trying/);
});

test('without a connection the server is looked for, and asked at once when it is back', async () => {
  const f = await mount(channel);
  f.player().props.onPlaying(); f.network.there = false;
  f.player().props.onError('There is no connection to your server.'); f.render(); await settle(f);
  for (let i = 0; i < 3; i++) { assert.deepEqual([f.timers.length, f.timers.at(-1).ms], [i + 1, 1500]); f.timers.at(-1).run(); await settle(f); }
  assert.equal(f.resolved.length, 1, 'the stream itself is not asked for meanwhile');
  f.network.there = true; f.timers.at(-1).run(); await settle(f);
  assert.equal(f.timers.at(-1).ms, 0); f.timers.at(-1).run(); f.render(); await settle(f);
  assert.equal(f.resolved.length, 2); assert.ok(f.player());
  // The device may say so before that.
  f.player().props.onPlaying(); f.network.there = false; f.player().props.onError('gone'); f.render(); await settle(f);
  f.listeners.get('online')(); f.render(); await settle(f);
  assert.equal(f.resolved.length, 3); assert.equal(f.listeners.has('online'), false); assert.ok(f.timers.at(-1).cancelled);
});

test('a film goes on where it stopped, not where the last jump went', async () => {
  const f = await mount({ ...channel, type: 'movie' });
  assert.equal(f.asked[0].vodStart, 0);
  f.player().props.onVodSeek(600); f.render(); await settle(f);
  assert.equal(f.asked[1].vodStart, 600);
  f.player().props.onPlaying(); f.player().props.onProgress(745, 5400, 'playing'); f.render();
  assert.equal(f.resolved.length, 2, 'playing on asks for nothing');
  f.player().props.onError('The connection was lost.'); f.render(); await settle(f);
  f.timers.at(-1).run(); f.render(); await settle(f);
  assert.equal(f.asked[2].vodStart, 745); assert.equal(f.player().props.resume, 745);
});

test('the next title does not begin where a jump in the one before should have gone', async () => {
  const f = await mount({ ...channel, type: 'movie' });
  f.player().props.onPlaying(); f.player().props.onVodSeek(2600); f.render(); await settle(f);
  f.player().props.onError('The transcoder is off.'); f.render(); await settle(f);
  f.props.item = { ...channel, type: 'movie', id: '8' }; f.render(); await settle(f);
  assert.equal(f.asked.at(-1).vodStart, 0); assert.equal(f.player().props.resume, 0);
});

test('full screen stays while a title is opened again, and for the next one', async () => {
  const f = await mount({ ...channel, type: 'movie' }), shell = () => f.find(node => /^player-shell/.test(node.props?.className || ''));
  const element = { requestFullscreen: async () => { f.page.shown = element; f.page.changed(); } }; shell().props.ref.current = element;
  assert.equal(f.player().props.fullscreen, false);
  f.player().props.onFullscreen(); f.render(); await settle(f); assert.equal(f.player().props.fullscreen, true); assert.equal(f.player().props.immersive, false);
  f.player().props.onVodSeek(600); f.render(); await settle(f); assert.equal(f.player().props.fullscreen, true); assert.equal(f.page.shown, element);
  f.props.item = { ...channel, type: 'movie', id: '8' }; f.render(); await settle(f); assert.equal(f.player().props.fullscreen, true);
  f.player().props.onFullscreen(); f.render(); await settle(f); assert.equal(f.player().props.fullscreen, false); assert.equal(f.page.shown, null);
  // A browser that has no full screen, or refuses it to a phone's command: the page fills the window instead.
  element.requestFullscreen = async () => { throw new Error('refused'); };
  f.player().props.onFullscreen(); await settle(f); f.render(); assert.match(shell().props.className, /immersive/); assert.equal(f.player().props.fullscreen, true);
  f.player().props.onVodSeek(700); f.render(); await settle(f); assert.match(shell().props.className, /immersive/); assert.equal(f.player().props.immersive, true);
  // The Escape key leaves it before it closes the player.
  let closed = 0; f.props.onClose = () => { closed++; }; f.render(); const dialog = () => f.find(node => node.type === 'dialog');
  dialog().props.onCancel({ preventDefault() {} }); f.render(); assert.equal(closed, 0); assert.doesNotMatch(shell().props.className, /immersive/);
  dialog().props.onCancel({ preventDefault() { assert.fail('closes'); } }); assert.equal(closed, 1);
});

test('a title that is opened again keeps what the player remembers of it', async () => {
  const f = await mount({ ...channel, type: 'movie' }), { kept } = f.player().props;
  kept.current = { item: 'c:movie:7', muted: true };
  f.player().props.onPlaying(); f.player().props.onVodSeek(600); f.render(); await settle(f);
  assert.equal(f.resolved.length, 2); assert.equal(f.player().props.kept.current.muted, true);
});

test('choosing another channel never opens the old stream once more', async () => {
  const f = await mount(channel);
  assert.ok(f.player());
  f.props.item = { ...channel, id: '8' }; f.render();
  assert.equal(f.player(), null, 'the answer on hand is for the channel before');
  await settle(f);
  assert.equal(f.player().props.item.id, '8'); assert.deepEqual(f.resolved, ['7', '8']);
});

test('a past program is asked for at its place like a converted film, and is followed by the next one', async () => {
  const channel = { id: '12', type: 'live', title: 'Seven HD', source: 'My TV', connectionId: 'c1', providerType: 'xtream' };
  const past = (hour, title) => catchup.recording(channel, { title, start: Date.UTC(2026, 11, 20, hour), end: Date.UTC(2026, 11, 20, hour + 1) });
  const f = await mount(past(20, 'News')), button = () => f.find(node => node.props?.['aria-label'] === 'Programs on this channel');
  assert.equal(f.asked[0].vodStart, 0); assert.equal(button(), null, 'only where somebody shows them');
  let shown = 0; f.props.onGuide = () => shown++; f.render(); button().props.onClick(); assert.equal(shown, 1);
  f.player().props.onVodSeek(1200); f.render(); await new Promise(resolve => setImmediate(resolve)); f.render(); assert.equal(f.asked[1].vodStart, 1200);
  Object.assign(f.props, { next: past(21, 'Film'), onNext() {} }); f.player().props.onEnded(); f.render(); f.render();
  assert.ok(f.find(node => node.type === 'span' && node.props.role === 'status' && [node.props.children].flat().includes('Next program')));
  // A channel has them too; a film, and a channel out of a playlist, do not.
  const buttons = []; for (const item of [channel, { ...channel, providerType: 'm3u' }, { ...channel, type: 'movie' }]) { const g = await mount(item); g.props.onGuide = () => {}; g.render(); buttons.push(!!g.find(node => node.props?.['aria-label'] === 'Programs on this channel')); }
  assert.deepEqual(buttons, [true, false, false]);
});
