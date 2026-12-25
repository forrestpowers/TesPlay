import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ALL_FORMATS, CustomSource, EncodedPacketSink, Input } from 'mediabunny';
import ts from 'typescript';

const code = ts.transpileModule(readFileSync(new URL('../src/matroska-clusters.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
const { partEnd, readClustersInParts } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

const size = length => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(BigInt(length)); bytes[0] = 1; return bytes; };
const id = value => Buffer.from(value.toString(16), 'hex');
const element = (name, ...content) => { const data = Buffer.concat(content); return Buffer.concat([id(name), size(data.length), data]); };
const whole = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };
const block = (track, time, key, data) => { const head = Buffer.from([0x80 | track, 0, 0, key ? 0x80 : 0]); head.writeInt16BE(time, 1); return Buffer.concat([head, data]); };

const CLUSTER_MS = 4000, FRAME_MS = 40, SOUND_MS = 32;
/**
 * A film of 25 frames a second in clusters of four seconds and about a megabyte, a keyframe every two,
 * its pictures in decoding order (1 5 3 2 4 9 7 6 8 ...), and sound. `shape` changes a cluster.
 */
function film({ clusters = 3, groups = false, shape = content => element(0x1f43b675, ...content), junk } = {}) {
  let seed = 7;
  const noise = length => Buffer.from(Uint8Array.from({ length }, () => (seed = Math.imul(seed, 1103515245) + 12345 | 0) >>> 16 & 255));
  const parts = [], cues = [];
  const head = Buffer.concat([
    element(0x1549a966, element(0x2ad7b1, whole(1_000_000))),
    element(0x1654ae6b,
      element(0xae, element(0xd7, Buffer.from([1])), element(0x73c5, Buffer.from([1])), element(0x83, Buffer.from([1])), element(0x86, Buffer.from('V_THEORA')), element(0x23e383, whole(FRAME_MS * 1e6)), element(0xe0, element(0xb0, whole(640)), element(0xba, whole(360)))),
      element(0xae, element(0xd7, Buffer.from([2])), element(0x73c5, Buffer.from([2])), element(0x83, Buffer.from([2])), element(0x86, Buffer.from('A_AC3')), element(0x23e383, whole(SOUND_MS * 1e6)), element(0xe1, element(0xb5, Buffer.from([0x47, 0x3b, 0x80, 0])), element(0x9f, Buffer.from([2]))))),
  ]);
  let at = head.length;
  for (let n = 0; n < clusters; n++) {
    const blocks = [];
    const picture = (frame, key) => {
      const time = frame * FRAME_MS, data = noise(key ? 180_000 : 8_000);
      blocks.push([time - (key ? 0 : 0.5), groups && !key ? element(0xa0, element(0xa1, block(1, time, false, data)), element(0xfb, whole(1))) : element(0xa3, block(1, time, key, data))]);
    };
    const count = CLUSTER_MS / FRAME_MS;
    for (let first = 0; first < count; first += 50) {
      picture(first, true);
      for (let g = first + 1; g < first + 50; g += 4) for (const frame of [g + 3, g + 1, g, g + 2]) if (frame < first + 50) picture(frame, false);
    }
    // Sound between the pictures, in the order of time as far as the pictures' own order leaves one.
    const ordered = []; let sound = 0;
    blocks.forEach(([, bytes], index) => { for (; sound < CLUSTER_MS && sound <= index * FRAME_MS; sound += SOUND_MS) ordered.push(element(0xa3, block(2, sound, true, noise(1700)))); ordered.push(bytes); });
    for (; sound < CLUSTER_MS; sound += SOUND_MS) ordered.push(element(0xa3, block(2, sound, true, noise(1700))));
    if (junk) ordered.splice(ordered.length >> 1, 0, junk);
    const cluster = shape([element(0xe7, whole(n * CLUSTER_MS)), element(0xab, whole(9)), ...ordered]);
    cues.push(element(0xbb, element(0xb3, whole(n * CLUSTER_MS)), element(0xb7, element(0xf7, Buffer.from([1])), element(0xf1, whole(at)))));
    parts.push(cluster); at += cluster.length;
  }
  const list = place => element(0x114d9b74, element(0x4dbb, element(0x53ab, id(0x1c53bb6b)), element(0x53ac, whole(place)))), length = list(0).length, seek = list(at + length);
  // The places above count from behind this list, which comes first.
  for (const cue of cues) { const place = cue.length - 4; cue.writeUInt32BE(cue.readUInt32BE(place) + length, place); }
  return Buffer.concat([element(0x1a45dfa3, element(0x4282, Buffer.from('matroska'))), element(0x18538067, seek, head, ...parts, element(0x1c53bb6b, ...cues))]);
}

function opened(bytes, inParts) {
  let read = 0;
  const input = new Input({ formats: ALL_FORMATS, source: new CustomSource({ getSize: () => bytes.length, read: (start, end) => { read += end - start; return Uint8Array.prototype.slice.call(bytes, start, end); } }) });
  if (inParts) readClustersInParts(input);
  return { input, read: () => read };
}
const plain = packet => packet && { type: packet.type, timestamp: packet.timestamp, duration: packet.duration, data: Buffer.from(packet.data).toString('base64') };
async function everything(bytes, inParts) {
  const { input } = opened(bytes, inParts), found = [];
  for (const track of await input.getTracks()) { const packets = []; for await (const packet of new EncodedPacketSink(track).packets()) packets.push(plain(packet)); found.push(packets); }
  return found;
}

test('a film read in parts has the same pictures and sound, each as long, in the same order', async () => {
  for (const options of [{}, { groups: true }]) {
    const bytes = film(options), whole = await everything(bytes, false), parts = await everything(bytes, true);
    assert.equal(whole[0].length, 300); assert.equal(whole[1].length, 375);
    assert.deepEqual(parts, whole);
  }
});

test('the first picture is there without the rest of its cluster', async () => {
  const bytes = film(), amounts = [];
  for (const inParts of [false, true]) {
    const { input, read } = opened(bytes, inParts), track = await input.getPrimaryVideoTrack(), before = read();
    assert.equal((await new EncodedPacketSink(track).getFirstPacket()).type, 'key');
    amounts.push(read() - before);
  }
  assert.ok(amounts[0] > 1_000_000, `whole: ${amounts[0]}`);
  assert.ok(amounts[1] < 300_000, `in parts: ${amounts[1]}`);
});

test('a jump finds the same keyframe and the same sound, and the next keyframe after it', async () => {
  const bytes = film(), a = opened(bytes, false), b = opened(bytes, true);
  const sinks = [];
  for (const { input } of [a, b]) sinks.push([new EncodedPacketSink(await input.getPrimaryVideoTrack()), new EncodedPacketSink(await input.getPrimaryAudioTrack())]);
  for (const time of [9.99, 0, 2, 1.96, 3.999, 4, 5.5, 7.1, 11.9, 6.02]) {
    const [whole, parts] = await Promise.all(sinks.map(async ([video, audio]) => {
      // The engine reads both at once.
      const [key, sound] = await Promise.all([video.getKeyPacket(time, { verifyKeyPackets: true }), audio.getPacket(time)]);
      return [key, sound, await video.getNextKeyPacket(key, { verifyKeyPackets: true }), await video.getNextPacket(key), await audio.getNextPacket(sound)].map(plain);
    }));
    assert.deepEqual(parts, whole, `at ${time}`);
    assert.equal(parts[0].timestamp, Math.floor(time / 2) * 2);
  }
});

test('a cluster that is not as expected is left to the demuxer as it is', async () => {
  // Without a size, as in a recording that was broken off; and with an element that does not belong there.
  const open = content => { const cluster = element(0x1f43b675, ...content); cluster.fill(0xff, 5, 12); cluster[4] = 1; return cluster; };
  for (const options of [{ shape: open }, { junk: element(0xa6, Buffer.alloc(40)) }]) {
    const bytes = film(options), whole = await everything(bytes, false);
    assert.ok(whole[0].length > 100);
    assert.deepEqual(await everything(bytes, true), whole);
  }
});

test('a file that ends early gives what it gave before', async () => {
  const bytes = film(), short = bytes.subarray(0, Math.round(bytes.length * 0.55));
  const [whole, parts] = await Promise.all([false, true].map(inParts => everything(short, inParts).then(found => found.map(packets => packets.length), error => error.constructor.name)));
  assert.ok(typeof whole === 'string' ? parts === whole : parts.every((count, track) => count >= whole[track]), `${whole} / ${parts}`);
});

test('a part ends before a picture that is shown later than all so far', () => {
  const isVideo = track => track === 1, data = Buffer.alloc(50), at = (time, key = false) => element(0xa3, block(1, time, key, data)), sound = time => element(0xa3, block(2, time, true, data));
  const time = element(0xe7, whole(1000)), first = [time, at(0, true), at(160), sound(0), at(80), at(40), at(120)];
  const length = parts => Buffer.concat(parts).length;
  assert.deepEqual(partEnd(Buffer.concat([...first, at(320), at(240)]), isVideo), { end: length(first), timestamp: 1000 });
  // The next picture's first bytes say enough; without them there may be another one to come before it.
  assert.equal(partEnd(Buffer.concat([...first, at(320).subarray(0, 14)]), isVideo).end, length(first));
  assert.equal(partEnd(Buffer.concat(first), isVideo).end, length(first.slice(0, 2)));
  assert.equal(partEnd(Buffer.concat([time, at(0, true).subarray(0, 40)]), isVideo).end, null);
  // Sound alone may be divided anywhere.
  assert.equal(partEnd(Buffer.concat([time, sound(0), sound(32), sound(64).subarray(0, 30)]), isVideo).end, length([time, sound(0), sound(32)]));
  assert.equal(partEnd(Buffer.concat([time, element(0x1f43b675, data)]), isVideo), undefined);
});
