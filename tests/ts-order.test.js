import test from 'node:test';
import assert from 'node:assert/strict';
import { firstPictureAndSound, LEAD_LIMIT } from '../server/ts-order.js';

const PACKET = 188, TABLES = 0x100, PICTURE = 0x101, SOUND = 0x102;
let marked = 0;
/** One packet; its last bytes hold a number of its own, so that any mix-up shows. */
function packet(pid, { begins = false, body = Buffer.alloc(0) } = {}) {
  const out = Buffer.alloc(PACKET, 0xff);
  out[0] = 0x47; out[1] = (begins ? 0x40 : 0) | (pid >> 8); out[2] = pid & 0xff; out[3] = 0x10;
  body.copy(out, 4); out.writeUInt32BE(++marked, PACKET - 4);
  return out;
}
const section = (id, content) => Buffer.concat([Buffer.from([0, id, 0xb0, content.length + 9, 0, 1, 0xc1, 0, 0]), content, Buffer.alloc(4)]);
const pat = () => packet(0, { begins: true, body: section(0, Buffer.from([0, 1, 0xe0 | (TABLES >> 8), TABLES & 0xff])) });
const pmt = (streams) => packet(TABLES, { begins: true, body: section(2, Buffer.concat([Buffer.from([0xe1, 1, 0xf0, 0]), ...streams.map(([type, pid]) => Buffer.from([type, 0xe0 | (pid >> 8), pid & 0xff, 0xf0, 0]))])) });
function starts(pid, seconds) {
  const at = Math.round(seconds * 90000), body = Buffer.alloc(14);
  body.set([0, 0, 1, pid === SOUND ? 0xc0 : 0xe0, 0, 0, 0x80, 0x80, 5]);
  body[9] = 0x21 | (Math.floor(at / 2 ** 30) & 7) << 1; body.writeUInt16BE(((at >> 15 & 0x7fff) << 1) | 1, 10); body.writeUInt16BE((at & 0x7fff) << 1 | 1, 12);
  return packet(pid, { begins: true, body });
}
/** A broadcast: 25 pictures a second of `size` packets each, with the sound of a moment sent `late` seconds after it. */
function broadcast({ seconds = 4, size = 40, late = 0.8, from = 95443, streams = [[0x1b, PICTURE], [0x0f, SOUND]] } = {}) {
  const out = [pat(), pmt(streams)];
  for (let i = 0; i < seconds * 25; i++) {
    const at = i / 25;
    out.push(starts(PICTURE, from + at)); for (let j = 1; j < size; j++) out.push(packet(PICTURE));
    if (i % 5 === 0) out.push(pat(), pmt(streams));
    if (at >= late && i % 4 === 0) { out.push(starts(SOUND, from + at - late)); for (let j = 0; j < 12; j++) out.push(packet(SOUND)); }
  }
  return Buffer.concat(out);
}
function run(data, sizes = () => 1 + Math.floor(Math.random() * 60000)) {
  const order = firstPictureAndSound(), out = []; let read = null;
  for (let at = 0; at < data.length;) { const size = sizes(); out.push(...order.push(data.subarray(at, at + size))); at += size; if (!order.holding) read ??= Math.min(at, data.length); }
  out.push(...order.end());
  return { out: Buffer.concat(out), read };
}
const packets = (data) => Array.from({ length: Math.floor(data.length / PACKET) }, (_, i) => data.subarray(i * PACKET, (i + 1) * PACKET));
const pidOf = (item) => (item[1] & 0x1f) << 8 | item[2], begins = (item) => !!(item[1] & 0x40);
const byPid = (data) => { const all = new Map(); for (const item of packets(data)) all.set(pidOf(item), [...all.get(pidOf(item)) || [], item.toString('latin1')]); return all; };

test('the first picture and the first second of sound go ahead of the pictures sent between them', () => {
  const data = broadcast();
  for (let round = 0; round < 8; round++) {
    const { out } = run(data);
    assert.equal(out.length, data.length);
    // Every packet once, unchanged, and in the order of its own stream.
    assert.deepEqual(byPid(out), byPid(data));
  }
  const { out } = run(data, () => 1000), first = packets(out);
  const second = first.findIndex((item, i) => i && pidOf(item) === PICTURE && begins(item) && first.slice(0, i).filter((x) => pidOf(x) === PICTURE).length === 40);
  assert.equal(second, 44, 'tables, the first picture, tables again, and the packet that ends it');
  const third = first.findIndex((item, i) => i > second && pidOf(item) === PICTURE);
  const sound = first.slice(0, third).filter((item) => pidOf(item) === SOUND && begins(item)).length;
  assert.ok(sound >= 6, `one second of sound, one piece every 0.16 s, before the third picture: ${sound}`);
  assert.ok(third * PACKET < 40000, 'where the provider had it 160 KB on');
});

test('where the opening ends the bytes are again where the provider had them', () => {
  const data = broadcast(), { out, read } = run(data, () => 1500);
  assert.ok(read < LEAD_LIMIT && read < data.length);
  assert.deepEqual(out.subarray(read), data.subarray(read));
});

test('what cannot be rearranged is passed on as it came, without waiting for all of it', () => {
  const same = (data, label) => { const { out, read } = run(data, () => 4096); assert.deepEqual(out, data, label); return read; };
  assert.equal(same(Buffer.from('not a transport stream at all'.repeat(500)), 'text'), 4096);
  assert.ok(same(broadcast({ streams: [[0x1b, PICTURE]], late: 99 }), 'no sound') <= 4096);
  assert.ok(same(broadcast({ streams: [[0x0f, SOUND]], late: 0 }), 'no picture') <= 4096);
  assert.ok(same(broadcast({ streams: [[0x1b, PICTURE], [0x1b, 0x105], [0x0f, SOUND]] }), 'two pictures') <= 4096);
  // Encrypted or damaged sound: its time cannot be read.
  const blind = broadcast(); for (let at = 0; at < blind.length; at += PACKET) if (pidOf(blind.subarray(at)) === SOUND && begins(blind.subarray(at, at + PACKET))) blind[at + 11] = 0;
  assert.deepEqual(byPid(run(blind).out), byPid(blind));
  // A segment cut off in the middle of a packet keeps every byte.
  const cut = broadcast({ seconds: 0.5 }).subarray(0, 50001);
  assert.equal(run(cut).out.length, cut.length);
});

test('sound that never comes holds back no more than the limit', () => {
  const data = broadcast({ seconds: 12, late: 99 });
  assert.ok(data.length > LEAD_LIMIT + 100000);
  const { out, read } = run(data, () => 8192);
  assert.ok(read <= LEAD_LIMIT + 8192);
  assert.deepEqual(byPid(out), byPid(data));
  assert.deepEqual(out.subarray(LEAD_LIMIT + 8192), data.subarray(LEAD_LIMIT + 8192));
});
