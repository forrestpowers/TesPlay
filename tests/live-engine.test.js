// What the player does differently for a live channel: its start, its sound and its recoveries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CanvasPlayerEngine } from '../vendor/tesplayer/packages/player/dist/engine.js';

function player({ isLive = true, services = {}, dependencies = {} } = {}) {
  const drawn = [], context = { state: 'running', currentTime: 10, destination: {}, createGain: () => ({ connect() {}, disconnect() {}, gain: { setValueAtTime() {} } }) }, sound = [];
  context.createBufferSource = () => ({ playbackRate: {}, connect() {}, disconnect() {}, start(at) { sound.push(at); } });
  const element = { width: 640, height: 360, clientWidth: 640, clientHeight: 360 };
  element.getContext = () => ({ canvas: element, save() {}, restore() {}, translate() {}, rotate() {}, fillRect() {}, drawImage() {} });
  const engine = new CanvasPlayerEngine({ canvas: element, capabilities: {}, services: { now: () => performance.now(), ...services }, audioContext: context, dependencies });
  engine.drawSample = (sample) => { drawn.push(sample.timestamp); };
  Object.assign(engine.state, { phase: 'playing', isLive, positionSeconds: 100 });
  return { engine, drawn, sound, context };
}
/** Hands the engine decoded pictures while the sound has not begun, or, with `sound`, after it has begun at second 100. */
async function pictures(isLive, { count = 3, from = 100, sound = false, shown = 0 } = {}) {
  let output;
  const f = player({ isLive, dependencies: {
    createVideoDecoder: (init) => { output = init.output; return { state: 'configured', decodeQueueSize: 0, configure() {}, async flush() {}, close() {}, decode(chunk) { queueMicrotask(() => output({ timestamp: chunk.timestamp, displayWidth: 640, displayHeight: 360, close() {} })); } }; },
    createPacketSink: () => ({ getKeyPacket: async () => ({}), async *packets() { for (let i = 0; i < count; i++) yield { type: i ? 'delta' : 'key', timestamp: from + i * 0.04, duration: 0.04, data: new Uint8Array(8) }; } }),
  } });
  const operation = f.engine.operation, chunk = globalThis.EncodedVideoChunk;
  operation.pipeline = { videoTrack: {}, audioTrack: {}, timelineOrigin: 0 };
  f.engine.state.diagnostics.renderedFrames = shown;
  if (sound) { operation.liveTimelineOffset = 0; f.engine.scheduleAudioBuffer({ duration: 5 }, 100, 100, operation); }
  globalThis.EncodedVideoChunk = class { constructor(init) { Object.assign(this, init); } };
  const running = f.engine.runVideo({ getDecoderConfig: async () => ({ codec: 'avc1.4d401f' }) }, 0, 100, operation).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 120));
  const before = Object.assign([...f.drawn], { offset: operation.liveTimelineOffset });
  await f.engine.destroy(); await running;
  globalThis.EncodedVideoChunk = chunk;
  return before;
}

test('the first picture of a channel is shown when it is decoded, and only that one before the sound', async () => {
  assert.equal((await pictures(true)).length, 1);
  assert.equal((await pictures(false)).length, 0, 'a film starts with picture and sound together');
});

test('a channel goes on after a pause where its sound does, and does not hurry through what lies before', async () => {
  // From the keyframe two seconds before that place.
  const after = await pictures(true, { count: 55, from: 98, sound: true, shown: 500 });
  // The sound is scheduled a fifth of a second ahead: the pictures just before it are in time.
  assert.ok(after.length >= 1 && after.length < 10); assert.ok(after.every((at) => at > 99.5), `${after}`);
  assert.equal((await pictures(true, { count: 20, from: 98, sound: true })).length, 1, 'a channel that has shown nothing yet shows its very first picture');
  // A picture that is there before any sound does not become that place: the sound would be held back by as much.
  const early = await pictures(true, { count: 5, from: 98, shown: 500 });
  assert.equal(early.length, 0); assert.equal(early.offset, 0); assert.equal((await pictures(true, { count: 5, from: 98 })).offset, 2, 'one that starts begins with it');
});

test('live sound that begins or ran dry collects a little before it is heard', async () => {
  const buffer = { duration: 0.02 };
  for (const isLive of [true, false]) {
    const { engine, sound, context } = player({ isLive }), { operation } = engine;
    const play = (at) => engine.scheduleAudioBuffer(buffer, at, 100, operation);
    play(100); play(100.02); play(100.04);
    const lead = isLive ? 0.2 : 0.01;
    assert.ok(Math.abs(sound[0] - (10 + lead)) < 1e-6, `${sound[0]}`);
    assert.ok(Math.abs(sound[2] - sound[0] - 0.04) < 1e-6, 'and then without a break');
    context.currentTime = 12; play(100.06); play(100.08);
    assert.ok(Math.abs(sound[3] - (12 + lead)) < 1e-6); assert.ok(Math.abs(sound[4] - sound[3] - 0.02) < 1e-6);
    await engine.destroy();
  }
});

test('three troubles in a row end a channel or a film, three in an evening do not', async () => {
  const fixture = (isLive) => {
    const f = player({ isLive, services: { reportDiagnostic: async () => {} } });
    f.engine.session = { route: 'secure-proxy', isLive }; f.engine.seek = async () => {}; f.engine.updatePosition = () => {};
    f.trouble = async (position) => { Object.assign(f.engine.state, { phase: 'playing', positionSeconds: position }); await f.engine.recover(true, 'test', f.engine.operation).catch(() => {}); return f.engine.state.phase; };
    return f;
  };
  for (const isLive of [true, false]) {
    const evening = fixture(isLive);
    for (let i = 0; i < 8; i++) assert.notEqual(await evening.trouble(100 + i * 600), 'error');
    await evening.engine.destroy();
    const stuck = fixture(isLive), phases = [];
    for (let i = 0; i < 4; i++) phases.push(await stuck.trouble(100 + i));
    assert.deepEqual(phases.map((phase) => phase === 'error'), [false, false, false, true]);
    await stuck.engine.destroy();
  }
});
