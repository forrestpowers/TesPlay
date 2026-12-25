import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { filmExcerpt, filmMap, keyframeAt, packMap, readCues, unpackMap } from '../server/film-excerpt.js';
import { element, elements, unsigned } from '../server/film-facts.js';
import { readFilmOpening } from '../server/film-opening.js';
import { transcodeArguments } from '../server/transcoder.js';
import { mkv, RECORDS, track } from './fixtures/films.js';

const run = promisify(execFile);
const hasFfmpeg = await run('ffmpeg', ['-version']).then(() => true, () => false);
async function mapOf(bytes) {
  let facts;
  const { starts, cues, rest } = await readFilmOpening(async (from) => ({ total: bytes.length, identity: 'same', close() {}, body: (async function* () { for (let at = from; at < bytes.length; at += 65536) yield bytes.subarray(at, at + 65536); })() }), () => {}, { header: (found) => { facts = found; } });
  rest?.connection.close();
  const map = filmMap({ ...facts, starts });
  if (cues) map.cues = readCues(cues, map);
  return map;
}
/** The elements of an excerpt's segment, and its positions in the index. */
function parts({ head }) {
  const ebml = element(head), at = ebml.header + ebml.size, segment = element(head, at), body = head.subarray(at + segment.header);
  assert.equal(segment.id, 0x18538067); assert.equal(segment.size, null, 'it goes on to the end of the file');
  const found = new Map([...elements(body)].map(({ id, data }) => [id, data]));
  assert.equal([...elements(body)].reduce((sum, { whole }) => sum + whole.length, 0), body.length);
  const cues = [...elements(found.get(0x1c53bb6b) ?? Buffer.alloc(0))].map(({ data }) => { const [time, places] = [...elements(data)]; return [unsigned(time.data), unsigned([...elements(places.data)][1].data) - body.length]; });
  const tracks = [...elements(found.get(0x1654ae6b))].map(({ data }) => { const fields = new Map([...elements(data)].map((field) => [field.id, field.data])); return [unsigned(fields.get(0xd7)), unsigned(fields.get(0x83)), fields.has(0x63a2)]; });
  return { cues, tracks, info: found.has(0x1549a966) };
}

test('an excerpt is the film from the cluster its index names, with a header of a few kilobytes', async () => {
  const { bytes, places } = mkv({ tracks: [track(1, 'V_MPEGH/ISO/HEVC', { record: RECORDS.hevc }), track(2, 'A_EAC3'), track(3, 'S_TEXT/UTF8', { type: 17 })] }), map = await mapOf(bytes);
  assert.deepEqual([map.origin, map.cues.times.length, map.cues.places[0]], [0, 60, places[0]]);
  const excerpt = filmExcerpt(map, 127), { cues, tracks, info } = parts(excerpt);
  assert.equal(excerpt.from, places[12]); assert.ok(excerpt.head.length < 1024); assert.ok(info);
  // The place, and the one after it, counted from where the film's bytes begin.
  assert.deepEqual(cues, [[120_000, 0], [130_000, places[13] - places[12]]]);
  assert.deepEqual(tracks, [[1, 1, true], [2, 2, false], [3, 0x20, false]], 'subtitles keep their number, as nothing to play');
  assert.deepEqual(parts(filmExcerpt(map, 599)).cues, [[590_000, 0]]);
  const whole = filmExcerpt(map, 0);
  assert.equal(whole.from, places[0]); assert.deepEqual(parts(whole).cues, []);
});

test('FFmpeg looks a little before the place it is given, except for a passed-through picture that begins there', async () => {
  const { bytes, places } = mkv(), map = await mapOf(bytes);
  assert.equal(filmExcerpt(map, 120.05).from, places[11]);
  assert.equal(filmExcerpt(map, 120.2).from, places[12]);
  assert.equal(filmExcerpt(map, 120, { keyframe: true }).from, places[12]);
  assert.deepEqual([keyframeAt(map, 127), keyframeAt(map, 120), keyframeAt(map, 9.9), keyframeAt(map, 9000)], [120, 120, 0, 590]);
});

test('a film without an index has no excerpt but its beginning, and its times count from its first moment', async () => {
  const bare = await mapOf(mkv({ index: false }).bytes);
  assert.equal(bare.cues, null); assert.equal(filmExcerpt(bare, 60), null); assert.equal(keyframeAt(bare, 60), null); assert.ok(filmExcerpt(bare, 0));
  assert.equal(filmExcerpt(null, 60), null);
  assert.equal((await mapOf(mkv({ begin: 1500 }).bytes)).origin, 1.5);
  const map = await mapOf(mkv().bytes), broken = Buffer.from(map.head);
  assert.equal(readCues(broken, map), null);
});

test('what is remembered of a film survives being stored', async () => {
  const map = await mapOf(mkv().bytes), stored = JSON.stringify(packMap(map));
  assert.deepEqual(unpackMap(JSON.parse(stored)), map); assert.ok(stored.length < 3000);
  assert.equal(packMap(null), null); assert.equal(unpackMap(null), null);
});

test('a conversion of the excerpt is the one of the whole film', { skip: !hasFfmpeg }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tesplay-excerpt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const film = path.join(directory, 'film.mkv'), part = path.join(directory, 'part.mkv');
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25', '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '15', '-map', '0', '-map', '1', '-map', '1', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-g', '75', '-c:a', 'ac3', film], { timeout: 60_000 });
  const bytes = await readFile(film), map = await mapOf(bytes);
  const convert = async (url, start, copyVideo, origin) => {
    const args = transcodeArguments({ source: { url, start, ...(origin === undefined ? {} : { origin }) }, copyVideo, profile: { height: 1080, fps: null, videoKbps: 2000, audioKbps: 128 } }).map((each) => each === 'http,tcp' ? 'file' : each);
    const output = path.join(directory, 'out.ts');
    // The encoder decides a little differently each time when it works on several threads.
    await run('ffmpeg', [...args.slice(0, -1), '-threads', '1', '-y', output], { timeout: 60_000 });
    return (await run('ffmpeg', ['-v', 'error', '-i', output, '-map', '0', '-f', 'framemd5', '-'])).stdout;
  };
  const again = async (start, copyVideo = false) => {
    const excerpt = filmExcerpt(map, start, { keyframe: copyVideo }), asked = copyVideo ? start - map.origin + 0.133 : start;
    await writeFile(part, Buffer.concat([excerpt.head, bytes.subarray(excerpt.from)]));
    return [await convert(part, asked, copyVideo, map.origin), await convert(film, asked, copyVideo)];
  };
  for (const start of [0, 2, 10]) assert.equal(...await again(start), `from ${start} s`);
  // A passed-through picture begins at the very keyframe it was asked for, not at the one before.
  const [copied, plain] = await again(12, true), { stdout } = await run('ffmpeg', ['-v', 'error', '-ss', '12', '-i', film, '-map', '0:v', '-frames:v', '1', '-f', 'framemd5', '-']);
  assert.equal(copied, plain);
  const first = (text) => /^0,.* (\w{32})$/m.exec(text)[1];
  assert.equal(first(copied), first(stdout));
});
