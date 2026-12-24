import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const url = path => 'data:text/javascript;base64,' + Buffer.from(ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText).toString('base64');
const { interleaved } = await import(url('../src/interleaved.ts'));

const KB = 1024, MB = 1024 * KB;
const numbers = (...values) => { const out = Buffer.alloc(values.length * 4); values.forEach((value, index) => out.writeUInt32BE(value, index * 4)); return out; };
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([numbers(8 + body.length), Buffer.from(type), body]); };

/**
 * One track of a ten-minute film: `perChunk` samples to a chunk, each chunk where `place` puts the
 * second it begins at. The last quarter has half as many samples to a chunk.
 */
function trak(kind, { rate, perChunk, size, place, wide = false, long = false, seconds = 600 }) {
  const samples = rate * seconds, offsets = [], runs = [[1, perChunk]];
  for (let sample = 0, per = perChunk; sample < samples; sample += per) {
    if (runs.length === 1 && sample >= samples * 0.75) { per = perChunk / 2; runs.push([offsets.length + 1, per]); }
    offsets.push(place(sample / rate));
  }
  const table = wide ? Buffer.alloc(offsets.length * 8) : numbers(...offsets);
  if (wide) offsets.forEach((offset, index) => table.writeBigUInt64BE(BigInt(offset), index * 8));
  const scale = 1000, step = scale / rate, half = samples / 2;
  return box('trak', box('tkhd', Buffer.alloc(80)), box('mdia',
    box('mdhd', long ? numbers(1 << 24, 0, 0, 0, 0, scale, 0, seconds * scale, 0) : numbers(0, 0, 0, scale, seconds * scale, 0)),
    box('hdlr', numbers(0, 0), Buffer.from(kind), Buffer.alloc(13)),
    box('minf', box('stbl',
      box('stts', numbers(0, 2, half, step, samples - half, step)),
      box('stsc', numbers(0, runs.length, ...runs.flatMap(run => [...run, 1]))),
      box('stsz', typeof size === 'number' ? numbers(0, size, samples) : numbers(0, 0, samples, ...Array.from({ length: samples }, (_, index) => size[index % size.length]))),
      wide ? box('co64', numbers(0, offsets.length), table) : box('stco', numbers(0, offsets.length), table)))));
}
/** Picture of `bytes` a second, a fifth of a second to a chunk, and each chunk of sound `after` bytes behind where its picture begins. */
const film = ({ bytes = 300 * KB, after = bytes / 5, base = 0, sounds = 1, ...options } = {}) => Buffer.concat([
  box('mvhd', Buffer.alloc(100)),
  trak('vide', { rate: 20, perChunk: 4, size: [bytes / 20 + 100, bytes / 20 - 100], place: second => base + Math.floor(second * bytes), ...options }),
  ...Array.from({ length: sounds }, (_, index) => trak('soun', { rate: 40, perChunk: 8, size: 400, place: second => base + Math.floor(second * bytes) + (typeof after === 'function' ? after(second, index) : after), ...options })),
]);

test('one read will do when the sound of each moment lies beside its picture', () => {
  assert.equal(interleaved(film()), true);
  assert.equal(interleaved(film({ sounds: 12, after: (_, index) => 60 * KB + index * 16 * KB })), true, 'with many sound tracks');
  assert.equal(interleaved(film({ base: 5 * 1024 * MB, wide: true, long: true })), true, 'beyond 4 GB');
  assert.equal(interleaved(film({ after: 0 })), true, 'sound first, within what the reader takes along before its place');
  assert.equal(interleaved(film({ bytes: 1.8 * MB })), true);
});

test('two connections stay where one would have to wait: sound far before, far behind or at the end of the file', () => {
  assert.equal(interleaved(film({ after: 2 * MB })), false);
  assert.equal(interleaved(film({ after: -300 * KB, base: MB })), false);
  assert.equal(interleaved(film({ after: second => 200 * MB - Math.floor(second * 290 * KB) })), false);
  assert.equal(interleaved(film({ after: second => second > 400 ? 3 * MB : 60 * KB })), false, 'only in a part of the film');
  assert.equal(interleaved(film({ sounds: 3, after: (_, index) => index === 2 ? 4 * MB : 100 * KB })), false, 'one of its sound tracks');
  assert.equal(interleaved(film({ bytes: 2.2 * MB })), false, 'so many bytes a second that the reader cannot hold what lies between');
});

test('an index that cannot be read this way changes nothing', () => {
  const picture = trak('vide', { rate: 20, perChunk: 10, size: 5000, place: second => second * 100 * KB });
  assert.equal(interleaved(new Uint8Array(0)), false);
  assert.equal(interleaved(picture), false, 'no sound');
  assert.equal(interleaved(Buffer.concat([picture, box('trak', box('mdia', Buffer.alloc(40)))])), false);
  const whole = film();
  for (const length of [50, 400, 5000, whole.length - 3000]) assert.equal(interleaved(whole.subarray(0, length)), false);
  const fragments = Buffer.concat([trak('vide', { rate: 20, perChunk: 10, size: 5000, place: () => 0, seconds: 0 }), trak('soun', { rate: 40, perChunk: 40, size: 5000, place: () => 0, seconds: 0 })]);
  assert.equal(interleaved(fragments), false, 'a film in fragments has empty tables');
});
