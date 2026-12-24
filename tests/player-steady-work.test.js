// What the player does over and over while a video plays: these hold down the amount of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CanvasPlayerEngine } from '../vendor/tesplayer/packages/player/dist/engine.js';

function screen() {
  const copied = [];
  const canvas = (name, drawn = []) => {
    const element = { name, width: 1920, height: 1080, clientWidth: 1180, clientHeight: 664, drawn, ownerDocument: { createElement: () => canvas('copy', copied) } };
    element.getContext = () => ({ canvas: element, save() {}, restore() {}, translate() {}, rotate() {}, fillRect() {}, drawImage(source) { drawn.push(source.name); } });
    return element;
  };
  // Every decoded frame is drawn onto the renderer's copy first, and from there onto the screen.
  return { visible: canvas('visible'), copied };
}
/** Plays `count` made-up frames, `step` seconds apart, through the real decode and present loop. */
async function playFrames({ count, step, maxVideoFrames = 4, failAt = Infinity }) {
  const { visible, copied } = screen(), log = { drawn: [], open: 0, peakOpen: 0, timers: 0, decoded: 0 };
  let output, fail, pending = 0;
  const player = new CanvasPlayerEngine({
    canvas: visible, capabilities: {}, services: { now: () => performance.now() }, policy: { maxVideoFrames },
    dependencies: {
      createVideoDecoder: init => { output = init.output; fail = init.error; return { state: 'configured', decodeQueueSize: 0, configure() {}, async flush() { while (pending) await new Promise(resolve => setImmediate(resolve)); }, close() {}, decode(chunk) {
        log.decoded++;
        if (log.decoded >= failAt) { queueMicrotask(() => fail(new Error('broken picture'))); return; }
        pending++;
        setImmediate(() => { let open = true; pending--; log.open++; log.peakOpen = Math.max(log.peakOpen, log.open);
          output({ timestamp: chunk.timestamp, displayWidth: 640, displayHeight: 360, name: chunk.timestamp, close() { if (open) { open = false; log.open--; } } }); });
      } }; },
      createPacketSink: () => ({ getKeyPacket: async () => ({}), async *packets() { for (let i = 0; i < count; i++) yield { type: i ? 'delta' : 'key', timestamp: i * step, duration: step, data: new Uint8Array(8) }; } }),
    },
  });
  Object.assign(player.state, { phase: 'playing', isLive: false, positionSeconds: 0 });
  const operation = player.operation; operation.pipeline = { videoTrack: {}, audioTrack: null, timelineOrigin: 0 };
  const now = performance.now(); operation.basePresentationTime = now / 1000; player.clock.start(0, now);
  const chunk = globalThis.EncodedVideoChunk, timer = globalThis.setTimeout;
  globalThis.EncodedVideoChunk = class { constructor(init) { Object.assign(this, init); } };
  globalThis.setTimeout = (fn, ms, ...rest) => { if (ms <= 100) log.timers++; return timer(fn, ms, ...rest); };
  let error = null;
  try { await player.runVideo({ getDecoderConfig: async () => ({ codec: 'avc1.4d401f' }) }, 0, 0, operation); } catch (reason) { error = reason; } finally { globalThis.setTimeout = timer; globalThis.EncodedVideoChunk = chunk; }
  log.drawn = copied; log.shown = visible.drawn.length; log.dropped = player.getSnapshot().diagnostics.droppedFrames;
  await player.destroy();
  return { ...log, error };
}

test('with a full queue the decoder is woken by a shown frame, not by asking every millisecond', async () => {
  const run = await playFrames({ count: 30, step: 0.02 });
  assert.equal(run.error, null);
  assert.equal(run.decoded, 30);
  assert.equal(run.drawn.length + run.dropped, 30, 'every frame is accounted for');
  assert.equal(run.shown, run.drawn.length);
  assert.deepEqual(run.drawn, [...run.drawn].sort((a, b) => a - b), 'in order');
  assert.ok(run.timers <= 60, `at most two short waits a frame, not one a millisecond (${run.timers})`);
  assert.ok(run.peakOpen <= 5, `the queue plus the frame being drawn (${run.peakOpen})`);
  assert.equal(run.open, 0, 'every frame was closed');
});

test('a decoder that fails while the queue is full ends the picture instead of waiting for ever', { timeout: 5000 }, async () => {
  const run = await playFrames({ count: 30, step: 0.02, failAt: 8 });
  assert.ok(run.error, 'the failure is reported');
  assert.equal(run.open, 0);
});

test('a full sound queue is topped up a quarter second at a time', async t => {
  const context = { state: 'running', currentTime: 10, destination: {} };
  const player = new CanvasPlayerEngine({ canvas: screen().visible, capabilities: {}, services: { now: () => 0 }, audioContext: context, policy: { maxAudioSeconds: 8 } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const operation = player.operation; let done = false;
  try {
    operation.nextAudioTime = 18.02;
    const waiting = player.waitForAudioCapacity(operation).then(() => { done = true; });
    const pass = async ms => { context.currentTime += ms / 1000; t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
    await pass(200); assert.equal(done, false, 'not woken for a single buffer');
    await pass(75); assert.equal(done, true); await waiting;
    assert.ok(operation.nextAudioTime - context.currentTime > 7.7, 'with nearly all of the 8 seconds still ahead');
    operation.nextAudioTime = context.currentTime + 5; done = false;
    await player.waitForAudioCapacity(operation); // Room left: no wait at all.
  } finally { t.mock.timers.reset(); await player.destroy(); }
});

test('progress is noted for every frame but written out only when somebody looks', async () => {
  const player = new CanvasPlayerEngine({ canvas: screen().visible, capabilities: {}, services: { now: () => 0 } });
  try {
    assert.equal(player.getSnapshot().diagnostics.lastProgressAt, null);
    const before = Date.now(); player.markPresentedProgress(1, player.operation);
    const { lastProgressAt } = player.getSnapshot().diagnostics;
    assert.equal(new Date(lastProgressAt).toISOString(), lastProgressAt); assert.ok(Date.parse(lastProgressAt) >= before);
    assert.equal(player.getSnapshot().diagnostics.lastProgressAt, lastProgressAt, 'it stays until the next frame');
  } finally { await player.destroy(); }
});
