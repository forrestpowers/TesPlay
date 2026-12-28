// Pops: where pieces of decoded sound meet, and where sound begins or is cut off.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SoundJoiner } from '../vendor/tesplayer/packages/player/dist/index.js';
import { CanvasPlayerEngine } from '../vendor/tesplayer/packages/player/dist/engine.js';

const HERTZ = 440, PIECE = 1024;
const buffer = (rate, channels) => ({ sampleRate: rate, numberOfChannels: channels.length, length: channels[0].length, duration: channels[0].length / rate,
  getChannelData: (index) => channels[index], copyToChannel: (data, index) => channels[index].set(data) });
const tone = (rate, piece) => Float32Array.from({ length: PIECE }, (_, i) => Math.cos(2 * Math.PI * HERTZ * (piece * PIECE + i) / rate));
const largestStep = (sound) => sound.reduce((most, value, i) => i ? Math.max(most, Math.abs(value - sound[i - 1])) : 0, 0);
/** What a tone of this loudness itself does from one sample to the next, and a little more. */
const smooth = (rate) => 2 * Math.PI * HERTZ / rate * 1.05;

for (const [from, to] of [[48000, 44100], [44100, 48000], [32000, 48000], [22050, 48000], [96000, 44100]])
  test(`pieces of ${from} Hz become one run of ${to} Hz`, () => {
    const joiner = new SoundJoiner(from, to, 1), out = [];
    for (let piece = 0; piece < 60; piece++) {
      const { channels, offsetSeconds } = joiner.push([tone(from, piece)]);
      // Each piece says itself where it belongs: right behind the last.
      assert.ok(Math.abs(piece * PIECE / from + offsetSeconds - out.length / to) < 1e-9);
      out.push(...channels[0]);
    }
    assert.ok(Math.abs(out.length / to - 60 * PIECE / from) < 0.002);
    // The first samples have nothing before them to be worked out from.
    const wrong = out.slice(100).reduce((most, value, i) => Math.max(most, Math.abs(value - Math.cos(2 * Math.PI * HERTZ * (i + 100) / to))), 0);
    assert.ok(wrong < 0.002, `off by ${wrong}`);
  });

test('rates without a small common measure are left to the browser', () => {
  assert.equal(SoundJoiner.canJoin(48000, 44100), true);
  assert.equal(SoundJoiner.canJoin(48000, 44099), false);
  assert.equal(SoundJoiner.canJoin(48000, undefined), false);
});

/** The engine with a sound device that writes down what it is given to play. */
function player(rate, { isLive = true } = {}) {
  const played = [], levels = [], stops = [];
  const context = { state: 'running', currentTime: 10, sampleRate: rate, destination: {},
    createBuffer: (channels, length, sampleRate) => buffer(sampleRate, Array.from({ length: channels }, () => new Float32Array(length))),
    createBufferSource: () => { const node = { playbackRate: {}, connect() {}, disconnect() {}, start(at) { played.push({ at, buffer: node.buffer }); }, stop(at) { stops.push(at); } }; return node; },
    createGain: () => ({ connect() {}, disconnect() {}, gain: { setValueAtTime: (value, at) => levels.push(['set', value, at]), cancelScheduledValues() {}, linearRampToValueAtTime: (value, at) => levels.push(['ramp', value, at]) } }) };
  const element = { width: 640, height: 360, clientWidth: 640, clientHeight: 360 };
  element.getContext = () => ({ canvas: element, save() {}, restore() {}, translate() {}, rotate() {}, fillRect() {}, drawImage() {} });
  const engine = new CanvasPlayerEngine({ canvas: element, capabilities: {}, services: { now: () => performance.now() }, audioContext: context });
  Object.assign(engine.state, { phase: 'playing', isLive, positionSeconds: 100, volume: 0.8 });
  const heard = () => {
    const first = played[0].at, sound = new Float32Array(Math.round((played.at(-1).at - first) * rate) + played.at(-1).buffer.length);
    for (const { at, buffer: piece } of played) {
      const place = (at - first) * rate; assert.ok(Math.abs(place - Math.round(place)) < 1e-4, 'on a whole sample');
      piece.getChannelData(0).forEach((value, i) => { sound[Math.round(place) + i] += value; });
    }
    return sound;
  };
  const play = (from, count, { first = 0, time = (piece) => 100 + piece * PIECE / from } = {}) => {
    for (let piece = first; piece < first + count; piece++) engine.scheduleAudioBuffer(buffer(from, [tone(from, piece)]), time(piece), 100, engine.operation);
  };
  return { engine, context, played, levels, stops, heard, play };
}

for (const rate of [44100, 48000])
  test(`48 kHz sound has no seams and begins softly on a ${rate} Hz device`, async () => {
    const f = player(rate); f.play(48000, 100);
    const sound = f.heard();
    assert.ok(largestStep(sound) < smooth(rate), `a step of ${largestStep(sound)}`);
    assert.ok(Math.abs(sound[0]) < 0.001 && Math.abs(sound[1]) < 0.01);
    await f.engine.destroy();
  });

test('times that are off by a millisecond open no gaps, and a real gap stays one', async () => {
  const f = player(48000);
  f.play(48000, 50, { time: (piece) => 100 + Math.round(piece * PIECE / 48) / 1000 + (piece % 3) / 1000 });
  assert.ok(largestStep(f.heard()) < smooth(48000));
  const end = f.engine.operation.nextAudioTime;
  f.play(48000, 1, { first: 50, time: (piece) => 100 + piece * PIECE / 48000 + 0.1 });
  assert.ok(f.played.at(-1).at - end > 0.09);
  assert.ok(Math.abs(f.played.at(-1).buffer.getChannelData(0)[0]) < 0.001, 'and what follows it begins softly');
  await f.engine.destroy();
});

test('a playback that ends fades away instead of being cut off', async () => {
  const f = player(48000); f.play(48000, 10);
  await f.engine.destroy();
  assert.deepEqual(f.levels.slice(-2).map(([kind, value]) => [kind, value]), [['set', 0.8], ['ramp', 0]]);
  assert.equal(f.stops.length, 10);
  assert.ok(f.stops.every((at) => at === f.levels.at(-1)[2] && at > 10 && at < 10.05));
});
