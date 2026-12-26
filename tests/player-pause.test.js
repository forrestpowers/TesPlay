// A pause stops the sound device and keeps everything else, so that playing on takes no time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CanvasPlayerEngine } from '../vendor/tesplayer/packages/player/dist/engine.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** A sound device as browsers have it: it stops at once, takes a moment to start, and its clock stands meanwhile. */
function device(startMs = 15) {
  const context = Object.assign(new EventTarget(), { state: 'running', destination: {}, asked: [], createGain: () => ({ connect() {}, disconnect() {}, gain: { setValueAtTime() {} } }) });
  let at = 10, since = performance.now(), stopped = false, pending = [];
  Object.defineProperty(context, 'currentTime', { get: () => (context.state === 'running' ? at + (performance.now() - since) / 1000 : at) });
  const become = (state) => { if (context.state === state) return; at = context.currentTime; since = performance.now(); context.state = state; setImmediate(() => context.dispatchEvent(new Event('statechange'))); };
  context.suspend = async () => { context.asked.push('suspend'); stopped = true; become('suspended'); };
  context.resume = () => { context.asked.push('resume'); stopped = false; return new Promise((resolve) => { pending.push(resolve); setTimeout(() => { if (stopped) return; become('running'); pending.forEach((done) => done()); pending = []; }, startMs); }); };
  return context;
}
/** A title that plays from second 12; what reads and decodes it ends only when the test says so. */
async function playing({ isLive = false, sound = true, context = device() } = {}) {
  const player = new CanvasPlayerEngine({ canvas: { width: 1, height: 1, getContext: () => ({ save() {}, fillRect() {}, restore() {} }) }, capabilities: {}, services: { now: () => performance.now() }, audioContext: context });
  const f = { player, context, started: 0, opened: 0, events: [], tasks: [] };
  const track = { getLiveRefreshInterval: async () => null }, pipeline = () => ({ videoTrack: track, audioTrack: sound ? track : null, timelineOrigin: 0 });
  player.session = { id: 's', isLive, route: 'secure-proxy', streamKind: 'direct-file', qualities: [], tracks: [], subtitles: [] }; player.request = { autoplay: true };
  player.dependencies.openPipeline = async () => { f.opened++; return pipeline(); };
  player.inspectTracks = async () => ({}); player.applyPipelineMetadata = () => {};
  player.operation.pipeline = pipeline();
  Object.assign(player.state, { phase: 'ready', isLive, positionSeconds: 12, durationSeconds: 120, seekableStartSeconds: 0, seekableEndSeconds: 120 });
  for (const kind of ['runVideo', 'runAudio']) player[kind] = (_track, _origin, start, operation) => {
    f.started++;
    if (kind === 'runAudio') { player.clock.start(start, performance.now()); player.clock.anchorAudio(start, context.currentTime); operation.nextAudioTime = context.currentTime + 100; }
    return new Promise((resolve, reject) => { f.tasks.push({ resolve, reject }); operation.controller.signal.addEventListener('abort', () => reject(operation.controller.signal.reason), { once: true }); });
  };
  player.subscribe((event) => { f.events.push(event); });
  f.phase = () => player.getSnapshot().phase; f.place = () => player.getSnapshot().positionSeconds;
  f.do = (type, more) => player.dispatch({ type, ...more });
  await f.do('play'); assert.equal(f.phase(), 'playing'); await wait(20);
  return f;
}

test('a pause keeps the title open, and playing on starts and opens nothing', async () => {
  const f = await playing(), { operation } = f.player;
  try {
    await f.do('pause');
    const at = f.place(); assert.equal(f.phase(), 'paused'); assert.equal(f.context.state, 'suspended'); assert.ok(at > 12 && at < 12.5, `${at}`);
    await wait(60); assert.equal(f.place(), at, 'the place stands'); assert.equal(operation.controller.signal.aborted, false);
    await f.player.unlockAudio(); assert.equal(f.context.state, 'suspended', 'the button asks for sound first; that alone starts nothing');
    await f.do('play');
    assert.equal(f.phase(), 'playing'); assert.equal(f.context.state, 'running'); assert.equal(f.player.operation, operation);
    await wait(60); const now = f.player.clock.now(performance.now(), f.context.currentTime); assert.ok(now > at && now < at + 0.2, `${now - at} s on`);
    assert.deepEqual([f.started, f.opened], [2, 0]);
  } finally { await f.player.destroy(); }
});

test('of two quick taps the last one counts', async () => {
  const f = await playing(), both = (...types) => Promise.allSettled(types.map((type) => f.do(type)));
  const settled = async (phase) => { await wait(60); assert.deepEqual([f.phase(), f.context.state], phase === 'playing' ? ['playing', 'running'] : ['paused', 'suspended']); };
  try {
    await both('pause', 'play'); await settled('playing');
    await both('pause', 'pause'); await settled('paused');
    await both('play', 'pause'); await settled('paused');
    await both('play', 'pause', 'play'); await settled('playing');
    await both('pause', 'play', 'pause'); await settled('paused');
    await both('play', 'play'); await settled('playing');
    const slowly = f.do('pause'); await slowly; const start = f.do('play').catch(() => {}); await wait(5); await f.do('pause'); await start; await settled('paused');
  } finally { await f.player.destroy(); }
});

test('nothing but the player ends a pause', async () => {
  const f = await playing();
  try {
    await f.do('pause'); await f.context.resume(); await wait(30);
    assert.deepEqual([f.phase(), f.context.state], ['paused', 'suspended']);
    await f.do('play'); await wait(30); assert.deepEqual([f.phase(), f.context.state], ['playing', 'running']);
  } finally { await f.player.destroy(); }
});

test('after a minute the title is closed, and playing on opens it again at the same place', async (t) => {
  const f = await playing(), { operation } = f.player;
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await f.do('pause'); const at = f.place();
    t.mock.timers.tick(59_000); assert.equal(operation.controller.signal.aborted, false);
    t.mock.timers.tick(1000); t.mock.timers.tick(100); t.mock.timers.reset(); await wait(30);
    assert.equal(operation.controller.signal.aborted, true); assert.deepEqual([f.phase(), f.place(), f.context.state], ['paused', at, 'running']);
    await f.do('play'); assert.deepEqual([f.phase(), f.opened, f.started], ['playing', 1, 4]); assert.ok(Math.abs(f.place() - at) < 0.1);
  } finally { await f.player.destroy(); }
});

test('trouble during a pause is not shown; playing on opens the title again', async () => {
  const f = await playing();
  try {
    await f.do('pause'); const at = f.place();
    f.tasks[0].reject(new Error('the connection was lost')); await wait(30);
    assert.deepEqual([f.phase(), f.place(), f.opened], ['paused', at, 0]); assert.equal(f.events.some((event) => event.type === 'error'), false);
    await f.do('play'); assert.deepEqual([f.phase(), f.opened], ['playing', 1]); assert.equal(f.player.getSnapshot().diagnostics.hardRecoveryCount, 0);
  } finally { await f.player.destroy(); }
});

test('a title paused in its last moment ends when it is played on', async () => {
  const f = await playing(), ended = () => f.events.filter((event) => event.type === 'ended').length;
  try {
    await f.do('pause'); f.tasks.forEach((task) => task.resolve()); await wait(30);
    assert.deepEqual([f.phase(), ended()], ['paused', 0]);
    await f.do('play'); await wait(10); assert.deepEqual([f.phase(), ended()], ['ended', 1]);
  } finally { await f.player.destroy(); }
});

test('a sound device on its way back needs a moment, not a tap', async () => {
  for (const act of [
    async (f) => { await f.do('seek', { positionSeconds: 40 }); await f.do('play'); },
    async (f) => { await Promise.allSettled([f.do('seek', { positionSeconds: 40 }), f.do('play')]); },
    async (f) => { await f.player.closeStill(f.player.operation); await f.do('play'); },
  ]) {
    const f = await playing({ context: device(80) });
    try {
      await f.do('pause'); await act(f);
      assert.deepEqual([f.phase(), f.context.state], ['playing', 'running']); assert.equal(f.events.some((event) => event.type === 'audio-unlock-required'), false);
    } finally { await f.player.destroy(); }
  }
  // The next title has a player of its own, and the same device.
  const f = await playing({ context: device(80) });
  await f.do('pause'); void f.player.destroy();
  const next = await playing({ context: f.context });
  try { assert.equal(next.events.some((event) => event.type === 'audio-unlock-required'), false); } finally { await next.player.destroy(); }
});

test('a pause that interrupts a jump ends where the jump was going', async () => {
  const jump = (f) => f.do('seek', { positionSeconds: 40 });
  for (const act of [
    (f) => [jump(f), f.do('pause')],
    (f) => [jump(f), f.do('play'), f.do('pause')],
    // The jump is reading already.
    async (f) => { f.slow = true; const going = jump(f); await wait(30); assert.equal(f.phase(), 'seeking'); f.slow = false; await f.do('pause'); await going.catch(() => {}); },
    async (f) => { await f.do('pause'); await Promise.allSettled([jump(f), f.do('pause')]); },
  ]) {
    const f = await playing(), open = f.player.dependencies.openPipeline;
    f.player.dependencies.openPipeline = async () => { if (f.slow) await wait(100); return open(); };
    try {
      const doing = act(f); await (Array.isArray(doing) ? Promise.allSettled(doing) : doing); await wait(60);
      assert.equal(f.phase(), 'paused'); assert.ok(Math.abs(f.place() - 40) < 0.05, `${f.place()}`);
      await f.do('play'); assert.equal(f.phase(), 'playing'); assert.ok(Math.abs(f.place() - 40) < 0.2, `${f.place()}`);
    } finally { await f.player.destroy(); }
  }
});

test('a jump that interrupts another one plays on if the first would have, and stays paused if not', async () => {
  const start = (f, type, positionSeconds) => { void f.do(type, { positionSeconds }).catch(() => {}); return wait(20); };
  for (const [before, during, phase] of [[[], [], 'playing'], [['pause'], [], 'paused'], [[], ['pause'], 'paused'], [['pause'], ['play'], 'playing']]) {
    const f = await playing(), open = f.player.dependencies.openPipeline;
    f.player.dependencies.openPipeline = async () => { if (f.slow) await wait(200); return open(); };
    try {
      for (const command of before) await f.do(command);
      f.slow = true; await start(f, 'seek', 40); assert.equal(f.phase(), 'seeking');
      for (const command of during) await start(f, command);
      await start(f, 'seek', 60); f.slow = false; await f.do('seek', { positionSeconds: 70 });
      assert.equal(f.phase(), phase, `${before} | ${during}`); assert.ok(Math.abs(f.place() - 70) < 0.2, `${f.place()}`);
    } finally { await f.player.destroy(); }
  }
});

test('jumping, another setting and closing the player give the sound device back', async () => {
  for (const act of [(f) => f.do('seek', { positionSeconds: 40 }), (f) => f.do('set-av-offset', { signedAvOffsetMs: 80 }), (f) => f.do('stop'), (f) => f.player.destroy()]) {
    const f = await playing(), { operation } = f.player;
    await f.do('pause'); await act(f); await wait(30);
    assert.equal(operation.controller.signal.aborted, true); assert.equal(f.context.state, 'running');
    const listeners = f.context.asked.length; f.context.dispatchEvent(new Event('statechange')); assert.equal(f.context.asked.length, listeners, 'and nobody holds it down any more');
    await f.player.destroy();
  }
});

test('a live channel, a silent film and a device that cannot be stopped pause as before', async () => {
  const fixed = device(); delete fixed.suspend;
  for (const options of [{ isLive: true }, { sound: false }, { context: fixed }]) {
    const f = await playing(options), { operation } = f.player;
    await f.do('pause'); assert.equal(f.phase(), 'paused'); assert.equal(operation.controller.signal.aborted, true); assert.equal(f.context.state, 'running');
    await f.player.destroy();
  }
});

test('a picture that is due during a pause waits for its end', async () => {
  const f = await playing();
  try {
    const { operation } = f.player; operation.basePresentationTime = f.context.currentTime; operation.nextAudioTime = f.context.currentTime + 5;
    let shown = false; const due = f.player.waitUntilVideoDue(12.05, 12, operation).then(() => { shown = true; });
    await f.do('pause'); await wait(100); assert.equal(shown, false);
    await f.do('play'); await wait(80); assert.equal(shown, true); await due;
  } finally { await f.player.destroy(); }
});

test('a channel that comes as one stream begins anew after a pause, and one with a window goes on where it was', async () => {
  for (const [seekableEnd, place] of [[null, 0], [120, 12]]) {
    const f = await playing({ isLive: true }), { player } = f, { runVideo } = player, starts = [];
    player.runVideo = (track, origin, start, operation) => { starts.push(Math.floor(start)); return runVideo(track, origin, start, operation); };
    player.applyPipelineMetadata = CanvasPlayerEngine.prototype.applyPipelineMetadata; player.inspectTracks = async () => ({ duration: null, seekableStart: 0, seekableEnd });
    try {
      await f.do('pause'); assert.equal(f.phase(), 'paused'); await f.do('play'); assert.equal(f.phase(), 'playing');
      assert.equal(f.opened, 1); assert.deepEqual(starts, [place]);
      // The same when it is opened again after a break.
      await f.do('seek', { positionSeconds: 12 }); assert.deepEqual(starts, [place, place]);
      // Breaks with a good while of playing between them do not add up.
      if (seekableEnd === null) for (let i = 0; i < 6; i++) {
        player.state.positionSeconds = 40; player.clock.seek(40, performance.now());
        await player.recover(true, 'test', player.operation); assert.equal(f.phase(), 'playing');
        assert.equal(player.getSnapshot().diagnostics.hardRecoveryCount, 1); assert.equal(starts.at(-1), 0);
      }
    } finally { await player.destroy(); }
  }
});
