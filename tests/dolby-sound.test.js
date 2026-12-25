import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ALL_FORMATS, AudioSampleSink, BufferSource, Input } from 'mediabunny';
import ts from 'typescript';
import { CanvasPlayerEngine } from '../vendor/tesplayer/packages/player/dist/engine.js';

const dataUrl = code => 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
function moduleUrl(path, replacements = {}) {
  let code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
  for (const [name, url] of Object.entries(replacements)) code = code.replaceAll(`'${name}'`, `'${url}'`).replaceAll(`"${name}"`, `"${url}"`);
  return dataUrl(code);
}
const glue = '../node_modules/@mediabunny/ac3/dist/modules/build/ac3.js';
const glueUrl = dataUrl(readFileSync(new URL(glue, import.meta.url), 'utf8').replace(/^Object\.defineProperty\(exports.*$/m, '').replace('exports.default = Module', 'export default Module'));
const mixUrl = moduleUrl('../src/dolby-mix.ts');
const { createStereoMix, frameHeader, soundFrames, stereoWeights } = await import(mixUrl);
const { createDolbyDecoders } = await import(moduleUrl('../src/dolby-worker.ts', { [glue]: glueUrl, './dolby-mix': mixUrl }));
const { default: createModule } = await import(glueUrl);
const quiet = () => createModule({ printErr() {} });

const fixture = name => new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
/** The frames of the two sound fixtures are 1024 bytes each. */
const frames = name => { const file = fixture(name); return Array.from({ length: file.length / 1024 }, (_, index) => file.slice(index * 1024, (index + 1) * 1024)); };
const buffer = packet => new Uint8Array(packet).buffer;
const strength = (samples, frequency) => {
  let sine = 0, cosine = 0;
  const from = 4800, count = 9600;
  for (let i = from; i < from + count; i++) { sine += samples[i] * Math.sin(2 * Math.PI * frequency * i / 48000); cosine += samples[i] * Math.cos(2 * Math.PI * frequency * i / 48000); }
  return 2 * Math.hypot(sine, cosine) / count;
};

test('5.1 sound becomes stereo with every channel on its own side and the dialogue in both', async () => {
  for (const codec of ['ac3', 'eac3']) {
    const ask = createDolbyDecoders(quiet()), { decoder } = await ask({ id: 1, type: 'open', codec }), left = [], right = [];
    for (const packet of frames(`tones-5.1.${codec}`)) {
      const { sound, error } = await ask({ id: 2, type: 'decode', decoder, packet: buffer(packet) });
      assert.equal(error, undefined); assert.equal(sound.rate, 48000); assert.equal(sound.samples.length, 2 * 1536);
      left.push(...sound.samples.subarray(0, 1536)); right.push(...sound.samples.subarray(1536));
    }
    // The tones of the fixture, 0.12 loud each, and what FFmpeg makes of them when the server converts a title.
    for (const [channel, frequency, toLeft, toRight] of [['left', 500, 1, 0], ['right', 700, 0, 1], ['centre', 1100, 0.7071, 0.7071], ['bass', 60, 0, 0], ['left surround', 1700, 0.7071, 0], ['right surround', 2300, 0, 0.7071]]) {
      assert.ok(Math.abs(strength(left, frequency) / 0.12 - toLeft) < 0.03, `${codec} ${channel}: ${strength(left, frequency) / 0.12} on the left`);
      assert.ok(Math.abs(strength(right, frequency) / 0.12 - toRight) < 0.03, `${codec} ${channel}: ${strength(right, frequency) / 0.12} on the right`);
    }
  }
});

test('the channels of every arrangement are recognised', () => {
  const left = [1, 0], right = [0, 1], centre = [Math.SQRT1_2, Math.SQRT1_2], bass = [0, 0], leftAround = [Math.SQRT1_2, 0], rightAround = [0, Math.SQRT1_2], behind = [0.5, 0.5];
  for (const [channels, mode, hasBass, expected] of [
    [1, 1, false, [centre]], [2, 2, false, [left, right]], [2, 0, false, [left, right]], [3, 2, true, [left, right, bass]], [3, 3, false, [left, right, centre]], [3, 4, false, [left, right, behind]],
    [4, 3, true, [left, right, centre, bass]], [4, 6, false, [left, right, leftAround, rightAround]], [4, 5, false, [left, right, centre, behind]], [5, 7, false, [left, right, centre, leftAround, rightAround]],
    [6, 7, true, [left, right, centre, bass, leftAround, rightAround]],
    // More channels than the first part of the frame speaks of: 6.1 and 7.1.
    [7, 7, true, [left, right, centre, bass, behind, leftAround, rightAround]], [8, 7, true, [left, right, centre, bass, leftAround, rightAround, leftAround, rightAround]],
  ]) assert.deepEqual(stereoWeights(channels, { mode, bass: hasBass }), expected, `${channels} channels, mode ${mode}`);
  assert.equal(stereoWeights(6, null).length, 6);
  for (const codec of ['ac3', 'eac3']) assert.deepEqual(frameHeader(frames(`tones-5.1.${codec}`)[0]), { size: 1024, mode: 7, bass: true, extra: false });
  assert.equal(frameHeader(new Uint8Array(20)), null);
});

test('several frames in one packet all play, and one that only adds channels to another waits for it', async () => {
  const [first, second] = frames('tones-5.1.eac3'), extra = second.slice();
  extra[2] = extra[2] & 0x3f | 0x40;
  assert.deepEqual(soundFrames(Buffer.concat([first, second])).map(frame => frame.length), [1024, 1024]);
  assert.deepEqual(soundFrames(Buffer.concat([first, extra])).map(frame => frame.length), [2048]);
  assert.deepEqual(soundFrames(extra), []);
  const ask = createDolbyDecoders(quiet()), { decoder } = await ask({ id: 1, type: 'open', codec: 'eac3' });
  assert.equal((await ask({ id: 2, type: 'decode', decoder, packet: buffer(Buffer.concat([first, second])) })).sound.samples.length, 4 * 1536);
  assert.equal((await ask({ id: 3, type: 'decode', decoder, packet: buffer(extra) })).sound, null);
});

test('sound that adds up to more than full scale is turned down, not cut off; other sound is left alone', () => {
  const tone = (loud, frequency) => Float32Array.from({ length: 1536 * 4 }, (_, i) => loud * Math.sin(2 * Math.PI * frequency * i / 48000));
  const pieces = planes => [0, 1, 2, 3].map(n => planes.map(plane => plane.subarray(n * 1536, (n + 1) * 1536))), weights = stereoWeights(2, { mode: 2, bass: false });
  const quietSound = createStereoMix(), planes = [tone(0.9, 440), tone(0.5, 440)];
  for (const [left, right] of pieces(planes)) assert.deepEqual(quietSound.mix([left, right], weights), Float32Array.from([...left, ...right]));
  const loudSound = createStereoMix();
  let gain = 1;
  for (const [left, right] of pieces([tone(1.8, 440), tone(0.9, 440)])) {
    const mixed = loudSound.mix([left, right], weights);
    assert.ok(mixed.every(sample => Math.abs(sample) <= 0.9801));
    // Both sides by the same amount, or the voices would wander.
    const ratios = []; for (let i = 200; i < 1536; i++) if (Math.abs(right[i]) > 0.3) ratios.push(mixed[i] / mixed[1536 + i]);
    assert.ok(ratios.every(ratio => Math.abs(ratio - 2) < 0.001));
    gain = mixed[1500] / left[1500];
  }
  assert.ok(gain > 0.5 && gain < 0.6);
  // It comes back slowly afterwards, and at once after a jump.
  const [calm] = pieces([tone(0.5, 440), tone(0.5, 440)]), after = loudSound.mix(calm, weights);
  assert.ok(after[30] / calm[0][30] < 0.6 && after[1500] / calm[0][1500] > 0.58);
  loudSound.reset();
  assert.deepEqual(loudSound.mix(calm, weights).subarray(0, 1536), calm[0]);
});

test('a few damaged frames are silent; sound that cannot be decoded at all is an error', async () => {
  const [good] = frames('tones-5.1.eac3'), broken = good.slice().fill(0xff, 8);
  const ask = createDolbyDecoders(quiet()), { decoder } = await ask({ id: 1, type: 'open', codec: 'eac3' });
  const decode = packet => ask({ id: 2, type: 'decode', decoder, packet: buffer(packet) });
  for (let i = 0; i < 15; i++) { const { sound, error } = await decode(broken); assert.equal(error, undefined); assert.equal(sound.samples.length, 3072); assert.ok(sound.samples.every(sample => sample === 0)); }
  assert.match((await decode(broken)).error, /could not be decoded/);
  assert.equal((await ask({ id: 3, type: 'close', decoder })).error, undefined);
  assert.match((await decode(good)).error, /closed/);
});

/** The browser's side of the decoder with a worker of our own making. */
const film = { id: '1', type: 'movie', title: 'Film', connectionId: 'tv' }, other = { ...film, id: '2' };
let copies = 0;
async function browser(t, respond) {
  const workers = [], old = [globalThis.Worker, console.warn];
  globalThis.Worker = class {
    constructor(url, options) { this.url = url; this.options = options; this.stopped = false; workers.push(this); }
    postMessage(message) { void respond(message, this).then(data => { if (data && !this.stopped) this.onmessage({ data }); }); }
    terminate() { this.stopped = true; }
  };
  console.warn = () => {};
  t.after(() => { [globalThis.Worker, console.warn] = old; });
  const module = await import(moduleUrl('../src/dolby-decoder.ts', { './dolby-worker?worker&url': dataUrl('export default "/assets/dolby-worker.js"'), './types': moduleUrl('../src/types.ts'), mediabunny: import.meta.resolve('mediabunny') }) + `#${copies++}`);
  return { ...module, workers };
}
const failing = (_message, worker) => { queueMicrotask(() => worker.onerror({ preventDefault() {}, message: 'blocked' })); return new Promise(() => {}); };

test('one worker serves every title, and starts only when asked for', async t => {
  const page = await browser(t, async ({ id }) => ({ id }));
  assert.equal(page.decodesDolby(film), true); assert.equal(page.workers.length, 0);
  assert.deepEqual(await Promise.all([page.loadDolbyDecoder(), page.loadDolbyDecoder()]), [true, true]);
  assert.equal(await page.loadDolbyDecoder(), true);
  assert.equal(page.workers.length, 1); assert.equal(page.workers[0].url, '/assets/dolby-worker.js');
  page.refuseDolby(film);
  assert.equal(page.decodesDolby(film), false); assert.equal(page.decodesDolby(other), true);
});

test('when the decoder cannot be loaded titles are converted for a while, then it is tried again', async t => {
  const page = await browser(t, failing);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  assert.equal(await page.loadDolbyDecoder(), false);
  assert.equal(page.workers[0].stopped, true); assert.equal(page.decodesDolby(film), false);
  t.mock.timers.tick(10 * 60_000);
  assert.equal(page.decodesDolby(film), true);
});

test('a browser without workers or WebAssembly plays titles as it did', async t => {
  const page = await browser(t, failing);
  delete globalThis.Worker;
  assert.equal(page.decodesDolby(film), false);
});

const track = async () => new Input({ formats: ALL_FORMATS, source: new BufferSource(fixture('dolby-tracks.mka')) }).getPrimaryAudioTrack();
const dolbyTrack = async () => (await new Input({ formats: ALL_FORMATS, source: new BufferSource(fixture('dolby-tracks.mka')) }).getAudioTracks())[0];

test('the player\'s reader gets stereo sound at the file\'s own times, and ends with an answer when decoding fails', async t => {
  const decoders = createDolbyDecoders(quiet());
  let broken = false;
  const page = await browser(t, async message => broken && message.type === 'decode' ? { id: message.id, error: 'broken' } : decoders(message));
  page.registerDolbyDecoder(); page.registerDolbyDecoder();
  assert.equal((await track()) !== null, true);
  const sound = await dolbyTrack();
  assert.equal(await sound.getCodec(), 'eac3');
  assert.equal(await sound.canDecode(), false, 'only for the title in the player');
  let failed = 0;
  const done = page.playDolby(film, () => { failed++; });
  assert.equal(await (await dolbyTrack()).canDecode(), true);
  const packets = [], samples = [];
  for await (const sample of new AudioSampleSink(await dolbyTrack()).samples()) { samples.push([sample.timestamp, sample.numberOfChannels, sample.numberOfFrames]); sample.close(); }
  for (let time = 0; packets.length < samples.length; time += 0.032) packets.push(time);
  assert.ok(samples.length >= 6);
  samples.forEach(([timestamp, channels, count], index) => { assert.ok(Math.abs(timestamp - packets[index]) < 0.002); assert.equal(channels, 2); assert.equal(count, 1536); });
  // A failure goes to the player, which opens the title another way; its engine is told nothing.
  broken = true;
  const reading = new AudioSampleSink(await dolbyTrack()).samples().next();
  assert.equal(await Promise.race([reading.then(() => 'answered', () => 'failed'), new Promise(resolve => setTimeout(resolve, 200, 'waiting'))]), 'waiting');
  assert.equal(failed, 1); assert.equal(page.workers[0].stopped, true);
  done();
  assert.equal(await (await dolbyTrack()).canDecode(), false);
});

test('the engine asks for sound the browser cannot decode whether the page can, before it asks the server', async () => {
  const asked = [], engine = new CanvasPlayerEngine({
    canvas: { width: 1, height: 1, getContext: () => ({ save() {}, fillRect() {}, restore() {} }) }, capabilities: {}, services: { now: () => 0 },
    dependencies: { decodesAudio: async config => { asked.push(config.codec); return config.codec === 'ec-3'; } },
  });
  try {
    assert.equal(await engine.canDecodeAudio({ codec: 'ec-3', sampleRate: 48000, numberOfChannels: 6 }), true);
    assert.equal(await engine.canDecodeAudio({ codec: 'dtsc', sampleRate: 48000, numberOfChannels: 6 }), false);
    assert.deepEqual(asked, ['ec-3', 'dtsc']);
  } finally { await engine.destroy(); }
});
