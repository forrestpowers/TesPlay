// A provider's archive begins anywhere in a broadcast. What comes out of it begins where a player can.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCutter } from '../server/archive-stream.js';
import { AAC, AC3, broadcast, H264, HEVC, inOrder, PACKET, read } from './fixtures/broadcast.js';

const near = (value, expected, what) => assert.ok(Math.abs(value - expected) < 0.001, `${what ?? 'about'} ${expected}, not ${value}`);
/** `parts` are the provider's answers one after another. The first picture of the first is at the second `base`, and `seconds` say where the others begin. */
function cut(parts, { wanted = 0, base = 0, seconds = [], anew = false, sizes = () => 1 + Math.floor(Math.random() * 3000) } = {}) {
  const out = [], located = []; let told = null;
  const cutter = createCutter({ wanted, locate: (time) => { located.push(time); return seconds[located.length - 1] ?? base; }, write: (bytes) => out.push(bytes), begun: (what) => { told = what; } });
  [parts].flat().forEach((part, i) => {
    if (i) { if (anew) cutter.settle(); cutter.join({ anew, second: seconds[i] }); }
    // The times are written into what goes in.
    const bytes = Buffer.from(part);
    for (let at = 0; at < bytes.length;) { const size = sizes(); cutter.push(bytes.subarray(at, at + size)); at += size; }
  });
  cutter.end();
  const bytes = Buffer.concat(out);
  return { bytes, told, located, marks: cutter.marks, reached: cutter.reached, picture: cutter.picture, ...read(bytes) };
}

test('it begins with tables and the full picture shortly before the second that was asked for, and holds everything from there on', () => {
  const { data, byteAt } = broadcast();
  // In the middle of a packet, in the middle of the picture of second 5: the first whole one is that of 5.2.
  const { told, tables, pictures, sounds, picture, streams } = cut(data.subarray(byteAt(5) + 77), { wanted: 3 });
  near(told.seconds, 3, 'the picture of second 8'); assert.deepEqual([told.sounds, told.dolby, picture], [1, false, H264]);
  assert.equal(tables[0], 0); assert.deepEqual([...streams], [[0x100, H264], [0x101, AAC]], 'numbers of their own');
  assert.deepEqual([pictures[0].number, pictures[0].full, pictures.at(-1).number], [40, true, 98], 'all but the last, of which no one knows whether it is whole');
  assert.deepEqual([sounds[0].number, sounds.at(-1).number], [80, 195]);
  assert.ok(inOrder(pictures) && inOrder(sounds));
  for (const { number, time, sent, clock } of pictures) { near(time, 2 + (number - 40) / 5); near(sent, time - 0.2); near(clock, sent - 0.3, 'the clock goes along'); }
  for (const { number, time } of sounds) near(time, 2 + (number - 80) / 10);
  assert.ok(sounds[0].at < pictures[1].at, 'a player shows nothing without sound');
});

test('of two full pictures the nearer one is taken when the one before is far', () => {
  const { data } = broadcast({ seconds: 40, every: 10 });
  assert.deepEqual([4, 12, 14, 17, 21].map((wanted) => cut(data, { wanted }).pictures[0].number / 5), [0, 10, 10, 20, 20]);
  // There is none behind it.
  assert.equal(cut(data, { wanted: 38 }).pictures.length, 0);
});

test('it makes no difference how the bytes come', () => {
  const { data, byteAt } = broadcast({ turnAt: 12 }), part = data.subarray(byteAt(3) + 100), whole = cut(part, { wanted: 2, sizes: () => Infinity });
  assert.ok(whole.pictures.length > 60);
  for (const sizes of [() => 188, () => 1, () => 1000, undefined, undefined, undefined]) {
    const { bytes, marks } = cut(part, { wanted: 2, sizes });
    assert.ok(bytes.equals(whole.bytes)); assert.deepEqual(marks, whole.marks);
  }
});

test('every full picture is a place where a player can join, with all the sound from there on', () => {
  const { data } = broadcast({ late: 0.9 }), { bytes, marks, pictures, sounds } = cut(data);
  assert.deepEqual(marks.map(({ seconds }) => Math.round(seconds * 10) / 10), [0.2, 2.2, 4.2, 6.2, 8.2, 10.2, 12.2, 14.2, 16.2, 18.2]);
  for (const { byte, seconds } of marks) {
    const rest = read(bytes.subarray(byte)), [first] = rest.pictures, heard = (list) => list.filter(({ time }) => time >= first.time - 0.0001).length;
    assert.equal(rest.tables[0], 0); assert.ok(first.full); near(first.time - pictures[0].time, seconds - marks[0].seconds);
    assert.equal(heard(rest.sounds), heard(sounds)); assert.ok(rest.sounds[0].time >= first.time - 0.0001, 'and none from before');
  }
});

test('full pictures that come close together are not all given tables', () => {
  const { data } = broadcast({ every: 0.2 }), { marks, pictures } = cut(data);
  assert.ok(pictures.every(({ full }) => full)); assert.equal(marks.length, 33, 'at least half a second apart');
});

test('sound that stays away is waited for only so long', () => {
  const { data } = broadcast({ seconds: 20, late: 30 }), { pictures, sounds, told } = cut(data);
  assert.equal(told.sounds, 1); assert.equal(sounds.length, 0); assert.ok(inOrder(pictures) && pictures.length === 99);
});

test('what the provider repeats after it broke off is left out', () => {
  const { data, byteAt } = broadcast();
  for (const [end, again] of [[13.4, 8], [13.4, 13], [9, 0], [14, 13.4]]) {
    const { pictures, sounds, located, reached } = cut([data.subarray(0, byteAt(end) + 300), data.subarray(byteAt(again) + 33)], { seconds: [0, again] });
    assert.ok(inOrder(pictures) && inOrder(sounds), `up to ${end}, then from ${again}`); assert.equal(pictures.length, 99); assert.equal(sounds.length, 196);
    pictures.forEach(({ time, number }) => near(time, 2 + number / 5)); assert.equal(located.length, 1); near(reached, 19.8);
  }
});

test('where something is missing the recording goes on behind it, and its places tell the truth', () => {
  const { data, byteAt } = broadcast(), { pictures, sounds, marks } = cut([data.subarray(0, byteAt(8)), data.subarray(byteAt(11))], { seconds: [0, 11] });
  const next = pictures.findIndex(({ number }) => number > 39);
  assert.deepEqual([pictures[next - 1].number, pictures[next].number, pictures[next].full], [38, 60, true]);
  assert.ok(pictures.every(({ sent }, i) => !i || sent > pictures[i - 1].sent && sent - pictures[i - 1].sent < 0.25), 'without a gap in the times');
  assert.ok(sounds.every(({ time }, i) => !i || time > sounds[i - 1].time));
  // A player that goes on 30 seconds from there means those that it has shown.
  const mark = marks.find(({ byte }) => byte === pictures[next].at - 2 * PACKET); near(mark.place, 12.2); near(mark.seconds, 0.2 + pictures[next].time - pictures[0].time);
});

test('a broadcast whose clock starts anew is one recording all the same', () => {
  // Set back, and set to a little ahead.
  for (const clock of [1000, 5]) {
    const { data } = broadcast({ clock, turnAt: 10, turnTo: clock === 5 ? 700 : 5 }), { pictures, sounds, marks, reached } = cut(data);
    assert.ok(inOrder(pictures), 'no picture is lost'); assert.equal(pictures.length, 99);
    assert.ok(pictures.every(({ time }, i) => !i || time > pictures[i - 1].time) && sounds.every(({ time }, i) => !i || time > sounds[i - 1].time));
    assert.ok(Math.abs(reached - 19.8) < 0.3, `${reached}`); assert.ok(marks.at(-1).seconds > 17.9 && marks.at(-1).seconds < 18.5);
  }
});

test('the clock has 33 bits', () => {
  const { data } = broadcast({ clock: 2 ** 33 / 90000 - 7 }), { pictures, sounds } = cut(data);
  assert.ok(inOrder(pictures) && inOrder(sounds)); pictures.forEach(({ time, number }) => near(time, 2 + number / 5));
});

test('asked again from before the clock was set anew, the provider still repeats what is here', () => {
  for (const [clock, turnTo] of [[1000, 5], [400, 5], [60, 5]]) {
    const { data, byteAt } = broadcast({ clock, turnAt: 10, turnTo });
    for (const [end, again] of [[14, 8], [10.4, 0], [16, 12]]) {
      const { pictures, sounds, reached } = cut([data.subarray(0, byteAt(end) + 300), data.subarray(byteAt(again) + 33)], { seconds: [0, again] });
      assert.ok(inOrder(pictures), `${clock} to ${turnTo}, up to ${end}, then from ${again}: ${pictures.map(({ number }) => number)}`);
      assert.equal(pictures.length, 99); assert.ok(sounds.every(({ number }, i) => !i || number > sounds[i - 1].number)); assert.ok(Math.abs(reached - 19.8) < 0.3);
    }
  }
});

test('behind a gap of unknown length, what the provider repeats is left out all the same', () => {
  // 80 seconds are missing, and the clock is set anew in them, or the recording begins with them. The archive is asked twice more, from where the end seems to be.
  for (const clock of [5, 5000]) for (const start of [20, 0]) {
    const before = start ? broadcast({ seconds: start }).data : Buffer.alloc(0), { data, byteAt } = broadcast({ seconds: 50, first: (start + 80) * 5, clock });
    // From within the gap, that much of it is known then. From behind it, all of it.
    const { pictures, marks, reached } = cut([Buffer.concat([before, data.subarray(0, byteAt(40))]), data, data.subarray(byteAt(35))], { seconds: [0, start + 35, start + 115] });
    const behind = pictures.findIndex(({ number }) => number >= (start + 80) * 5);
    assert.ok(inOrder(pictures.slice(0, behind)) && inOrder(pictures.slice(behind)), `clock ${clock}, ${start} seconds before`); assert.equal(pictures.at(-1).number, (start + 130) * 5 - 2);
    near(reached, start + 129.8); for (const { byte, place } of marks) near(place, pictures.find(({ at }) => at > byte).number / 5 + 0.2);
  }
});

test('a conversion that was begun anew goes on where the one before stopped', () => {
  const one = broadcast({ seconds: 12 }), two = broadcast({ seconds: 12, first: 40, clock: 77 });
  const { pictures, marks, reached } = cut([one.data, two.data], { anew: true, seconds: [0, 8] });
  // It had come to 58. The full picture before that is shown again.
  const next = pictures.findIndex(({ number }, i) => i && number <= pictures[i - 1].number);
  assert.deepEqual([pictures[next - 1].number, pictures[next].number, pictures[next].full], [58, 50, true]);
  assert.ok(pictures.every(({ sent }, i) => !i || sent > pictures[i - 1].sent)); near(marks.at(-1).place, 18.2); near(reached, 19.8);
});

test('a conversion that was begun anew and holds nothing new is not shown', () => {
  // What is new begins with the full picture before it or the one behind.
  for (const [every, next] of [[2, 90], [10, 100]]) {
    const { data, byteAt } = broadcast({ seconds: 32, every }), { pictures } = cut([data.subarray(0, byteAt(20)), data.subarray(0, byteAt(20)), data.subarray(0, byteAt(19)), data], { anew: true, seconds: [0, 0, 0, 0] });
    assert.deepEqual([pictures[98].number, pictures[99].number, pictures.at(-1).number], [98, next, 158]); assert.ok(inOrder(pictures.slice(0, 99)) && inOrder(pictures.slice(99)), `one every ${every} seconds`);
  }
});

test('where no full picture is one that a browser can begin with, the others have to do', () => {
  const { data } = broadcast({ open: true }), { pictures, marks } = cut(data, { wanted: 5 });
  assert.deepEqual([pictures[0].number, pictures[0].full, pictures[0].idr], [20, true, false]); assert.equal(marks.length, 8);
  // With some that it can begin with, nothing else is a place to begin or to join.
  const mixed = Buffer.from(data); for (const second of [2, 8]) mixed[mixed.indexOf(Buffer.from([0, 0, 1, 0x41]), broadcast({ open: true }).byteAt(second)) + 3] = 0x65;
  const { pictures: some, marks: places } = cut(mixed, { wanted: 5 });
  assert.deepEqual([some[0].number, some[0].idr], [10, true]); assert.deepEqual(places.map(({ seconds }) => Math.round(seconds)), [2, 8]);
});

test('of what a channel sends only the picture and the sounds are passed on', () => {
  const language = (code) => Buffer.from([0x0a, 4, ...Buffer.from(code), 0]), ac3 = Buffer.from([0x6a, 1, 0]);
  const { data } = broadcast({ streams: [[HEVC, 0x101], [0x06, 0x44], [AAC, 0x45]], others: [[0x06, 0x50], [0x05, 0x51]], more: { 0x44: Buffer.concat([language('deu'), ac3]), 0x45: language('eng') } });
  const { told, streams, pictures, sounds, bytes, picture } = cut(data, { wanted: 6.5 });
  assert.deepEqual([...streams], [[0x100, HEVC], [0x101, 0x06], [0x102, AAC]]); assert.equal(picture, HEVC);
  assert.deepEqual([told.sounds, told.dolby], [2, false]); assert.ok(bytes.includes('deu') && bytes.includes('eng'), 'with what the tables say of them');
  assert.equal(pictures[0].number, 30); for (const id of [0x101, 0x102]) assert.ok(inOrder(sounds.filter((sound) => sound.id === id)));
  assert.equal(cut(broadcast({ streams: [[H264, 0x31], [AC3, 0x32]] }).data).told.dolby, true);
});

test('a picture of which something is missing is left out, and the rest goes on', () => {
  const { data, byteAt } = broadcast(), hurt = Buffer.concat([data.subarray(0, byteAt(7.4) + PACKET), data.subarray(byteAt(7.4) + 2 * PACKET, byteAt(9.2) + 2 * PACKET + 50), data.subarray(byteAt(9.2) + 3 * PACKET)]);
  const { pictures, sounds } = cut(hurt), missing = Array.from({ length: 99 }, (_, i) => i).filter((number) => !pictures.some((picture) => picture.number === number));
  assert.deepEqual(missing, [37, 46]); pictures.forEach(({ time, number }) => near(time, 2 + number / 5)); assert.ok(sounds.length >= 194);
});

test('what is scrambled is left out, and nothing of it is kept', () => {
  const { data, byteAt } = broadcast(), hurt = Buffer.from(data);
  for (let at = byteAt(7); at < byteAt(11); at += PACKET) if (hurt[at + 2] === 0x31 || hurt[at + 2] === 0x32) { hurt[at + 3] |= 0x80; hurt.fill(0xa5, hurt[at + 3] & 0x20 ? at + 5 + hurt[at + 4] : at + 4, at + PACKET); }
  const { pictures, bytes } = cut(hurt), next = pictures.findIndex(({ number }) => number > 34);
  assert.deepEqual([pictures[next - 1].number, pictures[next].number, pictures.at(-1).number], [34, 60, 98]); assert.ok(!bytes.includes(Buffer.alloc(100, 0xa5)));
});

test('a picture without an end is not kept, and neither is everything behind a full one that a browser cannot begin with', () => {
  // The picture's packets go on and none says a time.
  const { data, byteAt } = broadcast(), more = Buffer.alloc(16 * PACKET, 0x55), sizes = () => 1 << 20;
  for (let i = 0; i < 16; i++) more.set([0x47, 0, 0x31, 0x10 | i + 50 * 4 & 15], i * PACKET);
  const { pictures, bytes } = cut([Buffer.concat([data.subarray(0, byteAt(10)), Buffer.alloc(24_000 * more.length, more), data.subarray(byteAt(10))])], { sizes });
  assert.ok(bytes.length < data.length * 1.1); assert.deepEqual([pictures.length, pictures[49].number], [98, 50]);
  // There are two, and no other comes.
  const { pictures: some } = cut([Buffer.concat([broadcast({ seconds: 2.2, open: true }).data, broadcast({ seconds: 30, first: 11, clock: 1002.2, every: 100, size: 2500 }).data])], { sizes });
  assert.deepEqual([some[0]?.number, some.length], [0, 160]); assert.ok(inOrder(some));
});

test('what is no broadcast is told apart', () => {
  for (const data of [Buffer.from('<html>'.repeat(800_000)), Buffer.alloc(5e6, 0x47)]) assert.throws(() => cut(data, { sizes: () => 65536 }), { status: 502, unreadable: true });
  assert.equal(cut(Buffer.from('nothing here')).told, null);
});
