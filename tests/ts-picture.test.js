import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { contents, FULL, OTHER, packet, PICTURE, programs, shown, stream, TABLES, TRUE } from './fixtures/ts-pictures.js';
/** What kind of browser this is said to be. */
const browser = (userAgent) => Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true });
browser('Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0.0.0 Safari/537.36');
const code = ts.transpileModule(readFileSync(new URL('../src/ts-picture.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { pictureLook, ENGINE_READS } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

/** Reads one answer, and says what kind of picture it holds. */
const pictureKind = () => { const read = pictureLook().reader(); return (bytes) => read(bytes).kind; };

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

/** `seconds` of a channel at ten pictures a second, a full one every `every` seconds; `sort` says which sort the one at a time is. */
const channel = (seconds, every, sort, from = 0) => Array.from({ length: seconds * 10 }, (_, i) => shown(from + i / 10, i % (every * 10) ? OTHER : sort(i / 10)));
/** Reads pictures one by one: what was found, and at which second of them. */
const until = (pictures, look = pictureLook()) => { const read = look.reader(); read(TABLES); for (const [i, one] of pictures.entries()) { const news = read(one); if (news.settled) return { begins: news.begins, at: i / 10 }; } return null; };

test('a channel with a picture to begin with is known by the first one', () => {
  assert.deepEqual(until(channel(3, 1, () => TRUE)), { begins: true, at: 0 });
  assert.deepEqual(until(channel(12, 10, (at) => at ? TRUE : OTHER)), { begins: true, at: 10 }, 'joined long before the next one, in a channel that says nothing between');
  assert.deepEqual(until(channel(12, 2, (at) => at === 4 ? TRUE : FULL)), { begins: true, at: 4 }, 'every third');
  // In pieces of any size, and with marks that two packets share.
  const whole = Buffer.concat([TABLES, ...channel(3, 2, (at) => at === 2 ? TRUE : FULL), ...channel(1, 1, () => TRUE, 3)]);
  for (const long of [20, 83, 84, 85, 86, 87, 88, 200]) assert.equal(pictureLook().reader()(Buffer.concat([TABLES, shown(0, TRUE, { long })])).begins, true, `parts of ${long} bytes`);
  for (const size of [1, 100, 188, 5000]) { const read = pictureLook().reader(); let news; for (let at = 0; at < whole.length; at += size) news = read(new Uint8Array(whole.subarray(at, at + size))); assert.equal(news.begins, true, `pieces of ${size}`); }
});

test('a channel that never sends one is known after three of its other full pictures, or ten seconds', () => {
  assert.deepEqual(until(channel(12, 2, () => FULL)), { begins: false, at: 4.1 });
  assert.deepEqual(until(channel(12, 1, () => FULL)), { begins: false, at: 4 }); assert.deepEqual(until(channel(12, 0.5, () => FULL)), { begins: false, at: 4 });
  assert.equal(until(channel(12, 3, () => FULL)).at, 6.1);
  assert.deepEqual(until(channel(12, 20, () => OTHER)), { begins: false, at: 10.5 }, 'with no full pictures at all');
  // Every half of a picture for itself, as broadcasters send them.
  const halves = channel(6, 1, () => FULL).flatMap((one, i) => [one, shown(i / 10 + 0.05, OTHER)]);
  assert.equal(until(halves).begins, false);
});

test('what a channel leaves out, or two answers at once, do not count as waiting', () => {
  // The clock jumps, as at the start of another programme.
  assert.equal(until([...channel(3, 1, () => FULL), ...channel(3, 1, () => FULL, 90)]), null);
  const look = pictureLook(), one = look.reader(), two = look.reader(), first = channel(6, 2, (at) => at === 4 ? TRUE : FULL), second = channel(6, 2, () => FULL, 6);
  one(TABLES); two(TABLES); let news;
  for (let i = 0; i < 60 && !news?.settled; i++) { two(second[i]); news = one(first[i]); }
  assert.equal(news.begins, true, 'the one that is there is found');
  // Other kinds of picture are not looked into, and a stream that falls out of step says nothing.
  const read = pictureLook().reader(); assert.deepEqual({ ...read(stream(programs([1, 0x1000]), contents(0x1000, [[0x24]]))) }, { settled: true, kind: 'HEVC' });
  const odd = pictureLook().reader(); odd(TABLES); assert.deepEqual({ ...odd(Buffer.alloc(188, 1)) }, { settled: true, kind: 'H.264' });
});

test('in another family of browsers it is left to the engine', () => {
  const tesla = navigator.userAgent; browser('Mozilla/5.0 (Macintosh) Version/26.0 Safari/605.1.15');
  try { assert.deepEqual({ ...pictureLook().reader()(TABLES) }, { settled: true, kind: 'H.264' }); assert.deepEqual({ ...pictureLook(0).reader()(TABLES) }, { settled: true, kind: 'H.264' }); }
  finally { browser(tesla); }
});

test('a conversion has to begin with one', () => {
  assert.deepEqual(until(channel(2, 1, () => TRUE), pictureLook(0)), { begins: true, at: 0 });
  assert.deepEqual(until(channel(2, 1, () => FULL), pictureLook(0)), { begins: false, at: 0.1 });
});
