// A film on a line that is slower than the film: it stands still now and then, and plays well in between.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CanvasPlayerEngine } from '../vendor/tesplayer/packages/player/dist/engine.js';

/** An engine that plays a film from second 100, with a clock that only the test moves. */
function player({ isLive = false } = {}) {
  let now = 0;
  const sound = [], context = { state: 'running', currentTime: 10, destination: {}, createGain: () => ({ connect() {}, disconnect() {}, gain: { setValueAtTime() {} } }) };
  context.createBufferSource = () => { const node = { playbackRate: {}, connect() {}, disconnect() {}, start(at) { sound.push({ from: at, to: at + node.buffer.duration, asked: context.currentTime }); } }; return node; };
  const element = { width: 640, height: 360, clientWidth: 640, clientHeight: 360 };
  element.getContext = () => ({ canvas: element, save() {}, restore() {}, translate() {}, rotate() {}, fillRect() {}, drawImage() {} });
  const engine = new CanvasPlayerEngine({ canvas: element, capabilities: {}, services: { now: () => now }, audioContext: context, dependencies: {} });
  Object.assign(engine.state, { phase: 'playing', isLive, positionSeconds: 100 });
  let at = 100;
  return {
    engine, sound, context,
    wait(seconds) { now += seconds * 1000; context.currentTime += seconds; },
    /** The next piece of the film's sound has arrived. */
    piece(duration = 0.5) { engine.playOrGather({ buffer: { duration }, mediaTimestamp: at }, 100, engine.operation); at += duration; },
    /** How long the sound went on without a break each time. */
    stretches() {
      const found = [];
      for (const { from, to } of sound) if (found.length && from - found.at(-1).to < 0.02) found.at(-1).to = to; else found.push({ from, to });
      return found.map((stretch) => +(stretch.to - stretch.from).toFixed(1));
    },
  };
}

test('a film that arrives more slowly than it plays goes on for some seconds at a time, not in crumbs', async () => {
  const f = player();
  for (let i = 0; i < 6; i++) f.piece();
  // Half a second of film comes every 0.7 seconds.
  for (let i = 0; i < 200; i++) {
    f.wait(0.7); f.piece();
    // The player does not open the film again while it collects: what arrives is progress.
    if (f.engine.operation.gathered) assert.equal(f.engine.lastProgressMonotonic, f.engine.services.now());
  }
  const [first, , ...later] = f.stretches();
  assert.ok(first > 8 && first < 12, `what was there at first: ${first} s`);
  assert.ok(later.length >= 5 && later.length <= 9, `${later.length} breaks in more than two minutes`);
  assert.ok(later.slice(0, -1).every((length) => length >= 10), `at least ten seconds in a row: ${later}`);
  assert.equal(f.sound.length + (f.engine.operation.gathered?.pieces.length ?? 0), 206, 'nothing is left out');
  await f.engine.destroy();
});

test('after a gap on a good line a film goes on with the first second of sound', async () => {
  const f = player();
  f.piece(); f.wait(8);
  for (let i = 0; i < 12; i++) { f.wait(0.02); f.piece(0.1); }
  assert.ok(Math.abs(f.sound[1].asked - 18.2) < 0.03, `ten pieces of a tenth of a second: ${f.sound[1].asked}`);
  assert.deepEqual(f.stretches(), [0.5, 1.2]);
  // Again soon after: twice as much, and so on, as the line is not that good.
  f.wait(4);
  for (let i = 0; i < 30; i++) { f.wait(0.02); f.piece(0.1); }
  assert.ok(Math.abs(f.sound[13].asked - 22.64) < 0.03, `${f.sound[13].asked}`);
  await f.engine.destroy();
});

test('one short gap in the sound is played over, the next one soon after is not', async () => {
  const f = player();
  f.piece(); f.wait(0.7); f.piece(); f.piece();
  assert.equal(f.sound.length, 3); assert.equal(f.sound[1].asked, 10.7);
  f.wait(1.2); f.piece();
  assert.equal(f.sound.length, 3, 'a line that is only just good enough');
  f.piece();
  assert.equal(f.sound.length, 5);
  await f.engine.destroy();
});

test('sound that was collected when the film ends is heard, and a channel never collects', async () => {
  const f = player(), pieces = [100, 100.5].map((timestamp) => ({ timestamp, buffer: { duration: 0.5 } }));
  Object.assign(f.engine.dependencies, { createPacketSink: () => ({ getPacket: async () => null, getFirstPacket: async () => null }), createAudioSink: () => ({ async *buffers() { yield pieces[0]; f.wait(5); yield pieces[1]; } }) });
  f.engine.canDecodeAudio = async () => true;
  await f.engine.runAudio({ getDecoderConfig: async () => ({ codec: 'mp4a.40.2' }) }, 0, 100, f.engine.operation);
  assert.equal(f.sound.length, 2);
  await f.engine.destroy();
  const channel = player({ isLive: true });
  for (let i = 0; i < 4; i++) { channel.piece(); channel.wait(3); }
  assert.equal(channel.sound.length, 4);
  await channel.engine.destroy();
});
