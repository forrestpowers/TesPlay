import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const code = ts.transpileModule(readFileSync(new URL('../src/ts-picture.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { pictureKind, ENGINE_READS } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

/** A packet of `id`: `begins` with a table or a piece of picture, after `filler` bytes of its own. */
function packet(id, content, { begins = true, filler = 0 } = {}) {
  const out = Buffer.alloc(188, 0xff);
  out[0] = 0x47; out.writeUInt16BE((begins ? 0x4000 : 0) | id, 1); out[3] = filler ? 0x30 : 0x10;
  let at = 4;
  if (filler) { out[4] = filler - 1; at += filler; }
  if (begins && content) out[at++] = 0;
  if (content) Buffer.from(content).copy(out, at);
  return out;
}
/** A table: its header, `rest` and a checksum. */
const table = (number, rest) => [number, 0xb0, rest.length + 9, 0, 1, 0xc1, 0, 0, ...rest, 0, 0, 0, 0];
const programs = (...ids) => packet(0, table(0, ids.flatMap(([program, id]) => [program >> 8, program & 255, 0xe0 | id >> 8, id & 255])));
/** `streams`: the number of each stream's kind, with the length of what is said about it. */
const contents = (id, streams, about = 0, options) => packet(id, table(2, [0xe1, 0, 0xf0, about, ...Array(about).fill(9), ...streams.flatMap(([kind, says = 0], i) => [kind, 0xe1, i + 1, 0xf0, says, ...Array(says).fill(5)])]), options);
const PICTURE = packet(0x101, [1, 2, 3]), stream = (...packets) => Buffer.concat(packets);

test('the kind of a channel’s picture is read from the tables at its start', () => {
  const kind = (streams, about) => pictureKind()(stream(programs([1, 0x1000]), contents(0x1000, streams, about), PICTURE));
  assert.equal(kind([[0x1b], [0x0f, 6]]), 'H.264'); assert.equal(kind([[0x24, 5], [0x0f]], 6), 'HEVC');
  assert.equal(kind([[0x03, 6], [0x02, 3]]), 'MPEG-2', 'the sound comes first'); assert.equal(kind([[0x10]]), 'MPEG-4');
  assert.equal(kind([[0x0f], [0x06, 10]]), null, 'a radio station has none');
  assert.equal(kind([[0x02], [0x1b]]), 'H.264', 'of two, the one the engine reads');
  assert.ok(ENGINE_READS.includes('H.264') && ENGINE_READS.includes('HEVC') && !ENGINE_READS.includes('MPEG-2'));
});

test('it is read from pieces of any size, wherever the tables come', () => {
  const whole = stream(packet(0x1fff, null, { begins: false }), PICTURE, programs([0, 0x10], [7, 0x64]), packet(0x64, [1], { begins: false }), contents(0x64, [[0x02], [0x04]], 0, { filler: 20 }), PICTURE);
  for (const size of [1, 7, 187, 188, 189, 400, whole.length]) {
    const read = pictureKind();
    let told, at = 0;
    for (; at < whole.length && told === undefined; at += size) told = read(new Uint8Array(whole.subarray(at, at + size)));
    assert.equal(told, 'MPEG-2', `pieces of ${size}`); assert.ok(at >= 5 * 188);
  }
});

test('what is not such a stream, or never says, is left alone', () => {
  assert.equal(pictureKind()(new Uint8Array(400)), null);
  assert.equal(pictureKind()(Buffer.from('<html>'.repeat(80))), null);
  const read = pictureKind(), many = stream(...Array(500).fill(PICTURE));
  let told; for (let i = 0; i < 20 && told === undefined; i++) told = read(many);
  assert.equal(told, null);
  // A table that goes on in the next packet is more than any channel needs.
  assert.equal(pictureKind()(stream(programs([1, 0x1000]), contents(0x1000, [[0x02, 100], [0x0f, 100]]))), null);
});
