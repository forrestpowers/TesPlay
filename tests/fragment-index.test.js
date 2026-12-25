import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ALL_FORMATS, CustomSource, EncodedPacketSink, Input, UrlSource } from 'mediabunny';
import ts from 'typescript';

function moduleUrl(path, replacements = {}) {
  let code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
  for (const [name, url] of Object.entries(replacements)) code = code.replaceAll(`'${name}'`, `'${url}'`).replaceAll(`"${name}"`, `"${url}"`);
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}
const indexUrl = moduleUrl('../src/fragment-index.ts');
const { fragmentIndex } = await import(indexUrl);
const { keepFiles } = await import(moduleUrl('../src/kept-files.ts', { './interleaved': moduleUrl('../src/interleaved.ts'), './matroska-clusters': moduleUrl('../src/matroska-clusters.ts'), mediabunny: import.meta.resolve('mediabunny'), './api': moduleUrl('../src/api.ts'), './fragment-index': indexUrl }));
globalThis.location ??= { origin: 'https://tesplay.test', href: 'https://tesplay.test/' };
const url = 'https://tesplay.test/api/media/sound';
const file = new Uint8Array(readFileSync(new URL('./fixtures/fragments.m4a', import.meta.url)));
const TIMES = [27.4, 14.02, 0.5, 29.9, 3];

const boxAt = name => Buffer.from(file).indexOf(name) - 4;
/** The first of the table's entries: 12 bytes each, a size, a duration and flags. */
const ENTRIES = boxAt('sidx') + 40;
/** The same file with every fragment made as large as one of picture is, by empty bytes after its sound. */
function large(extra = 200_000) {
  const front = Buffer.from(file.subarray(0, boxAt('moof'))), parts = [front];
  for (let at = front.length, entry = ENTRIES; at < file.length; entry += 12) {
    const size = front.readUInt32BE(entry), part = Buffer.concat([file.subarray(at, at + size), Buffer.alloc(extra)]), mdat = part.indexOf('mdat') - 4;
    part.writeUInt32BE(part.readUInt32BE(mdat) + extra, mdat); front.writeUInt32BE(size + extra, entry);
    parts.push(part); at += size;
  }
  return new Uint8Array(Buffer.concat(parts));
}

/** Where the demuxer finds each of these times, and what it needed to read for that. */
async function seek(source, reads = () => 0) {
  const input = new Input({ formats: ALL_FORMATS, source });
  try {
    const [track] = await input.getTracks(), sink = new EncodedPacketSink(track);
    const duration = await input.getDurationFromMetadata([track], { skipLiveWait: true }), opened = reads(), found = [];
    for (const time of TIMES) { const packet = await sink.getKeyPacket(time); found.push([packet.timestamp, packet.data.length]); }
    return { duration, found, reads: reads() - opened };
  } finally { input.dispose(); }
}
const inMemory = bytes => { let reads = 0; return seek(new CustomSource({ getSize: () => bytes.length, read: (start, end) => { reads++; return bytes.slice(start, end); } }), () => reads); };

test('with the table at the end the demuxer finds the same sound in a fraction of the reads', async () => {
  const sound = large(), table = fragmentIndex(sound.subarray(0, 4096), sound.length);
  const plain = await inMemory(sound), indexed = await inMemory(Buffer.concat([sound, table]));
  assert.equal(plain.duration, 30);
  assert.deepEqual({ ...indexed, reads: 0 }, { ...plain, reads: 0 });
  assert.ok(plain.reads > 40 && indexed.reads < plain.reads / 3, `${plain.reads} reads without, ${indexed.reads} with`);
});

test('the table is made only of what the front of the file really says', () => {
  const changed = change => { const copy = Buffer.from(file); change(copy); return fragmentIndex(new Uint8Array(copy), file.length); };
  assert.ok(fragmentIndex(file, file.length).length > 128 * 1024 + 30 * 19, 'long enough for a read that starts early');
  // More of the front is needed, wherever it was cut.
  for (const length of [0, 7, 31, 40, boxAt('sidx') + 4, boxAt('sidx') + 399]) assert.equal(fragmentIndex(file.subarray(0, length), file.length), undefined, `cut at ${length}`);
  assert.ok(fragmentIndex(file.subarray(0, boxAt('moof')), file.length));
  assert.equal(changed(copy => copy.write('free', boxAt('sidx') + 4)), null, 'no table in the front');
  assert.equal(changed(copy => copy.write('free', boxAt('mvex') + 4)), null, 'not a file in fragments');
  assert.equal(changed(copy => { copy[ENTRIES] |= 0x80; }), null, 'a table of tables');
  assert.equal(changed(copy => copy.writeUInt32BE(0x7fffffff, ENTRIES)), null, 'a fragment beyond the end');
  assert.equal(changed(copy => copy.writeUInt32BE(0, boxAt('sidx') + 16)), null, 'no unit of time');
  assert.equal(fragmentIndex(new Uint8Array(4096).fill(65), 1e6), null, 'something else entirely');
  // A table in another unit of time than the track's says the same.
  const seconds = Buffer.from(file), at = boxAt('sidx');
  seconds.writeUInt32BE(seconds.readUInt32BE(at + 16) * 3, at + 16);
  for (let entry = ENTRIES; entry < at + 400; entry += 12) seconds.writeUInt32BE(seconds.readUInt32BE(entry + 4) * 3, entry + 4);
  assert.deepEqual(fragmentIndex(new Uint8Array(seconds), file.length), fragmentIndex(file, file.length));
});

/** A relay for one file; `step` is how much arrives at a time. */
function server(bytes, step = 1500) {
  const state = { bytes, ranges: [], id: 'mr1_' + 'a'.repeat(43) };
  state.fetch = async (_input, init) => {
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init?.headers).get('range')), start = Number(from), end = to ? Math.min(Number(to) + 1, state.bytes.length) : state.bytes.length;
    state.ranges.push(`${from}-${to}`);
    if (start >= state.bytes.length) return new Response(null, { status: 416 });
    let at = start;
    return new Response(new ReadableStream({ pull(controller) { controller.enqueue(state.bytes.slice(at, Math.min(end, at + step))); at += step; if (at >= end) controller.close(); } }, { highWaterMark: 0 }),
      { status: 206, headers: { 'content-type': 'audio/mp4', 'content-length': String(end - start), 'content-range': `bytes ${start}-${end - 1}/${state.bytes.length}`, 'x-csp-representation-id': state.id } });
  };
  return state;
}
const ask = (files, range) => files.fetch(url, { headers: { Range: range } });
const body = async response => Buffer.from(await response.arrayBuffer());

test('the player is shown the file with the table after its last byte, and every other byte as it is', async () => {
  for (const step of [100, 1500, 100_000]) {
    const sound = server(file, step), files = keepFiles(sound.fetch), table = fragmentIndex(file, file.length), length = file.length + table.length;
    files.keepFragments(url);
    const first = await ask(files, 'bytes=0-');
    assert.equal(first.status, 206); assert.equal(first.headers.get('content-range'), `bytes 0-${file.length - 1}/${length}`);
    assert.equal(first.headers.get('content-length'), String(file.length));
    assert.ok((await body(first)).equals(Buffer.from(file)));
    // The end, read from a little before it as the demuxer's reader does, and the front again: no request.
    const end = await ask(files, `bytes=${file.length + 1000}-`);
    assert.equal(end.headers.get('content-range'), `bytes ${file.length + 1000}-${length - 1}/${length}`);
    assert.ok((await body(end)).equals(Buffer.from(table.subarray(1000))));
    assert.ok((await body(await ask(files, 'bytes=0-'))).subarray(0, file.length).equals(Buffer.from(file)));
    assert.deepEqual(sound.ranges, ['0-']);
  }
  const files = keepFiles(server(file).fetch);
  files.keepFragments(url);
  const played = await seek(new UrlSource(url, { fetchFn: files.fetch }));
  assert.deepEqual({ ...played, reads: 0 }, { ...await inMemory(file), reads: 0 });
});

test('only the front of a long file is kept, and what follows it passes through in place', async () => {
  const long = new Uint8Array(3 * 1024 * 1024); long.set(file);
  const sound = server(long, 64 * 1024), files = keepFiles(sound.fetch);
  files.keepFragments(url);
  assert.ok((await body(await ask(files, 'bytes=0-'))).equals(Buffer.from(long)));
  const kept = Number((await ask(files, 'bytes=0-')).headers.get('content-length'));
  assert.ok(kept >= 1024 * 1024 && kept <= 1024 * 1024 + 64 * 1024);
  const middle = await ask(files, 'bytes=2000000-2000099');
  assert.match(middle.headers.get('content-range'), /^bytes 2000000-2000099\//); assert.equal((await body(middle)).length, 100);
  assert.deepEqual(sound.ranges, ['0-', '2000000-2000099']);
});

test('a file without such a table keeps its own length, and one that changed is not mixed with what was kept', async () => {
  const other = new Uint8Array(50_000).fill(65), sound = server(other), files = keepFiles(sound.fetch);
  files.keepFragments(url);
  const first = await ask(files, 'bytes=0-');
  assert.equal(first.headers.get('content-range'), 'bytes 0-49999/50000'); assert.ok((await body(first)).equals(Buffer.from(other)));
  const changing = server(file), playing = keepFiles(changing.fetch);
  playing.keepFragments(url);
  await (await ask(playing, 'bytes=0-')).body.cancel();
  changing.bytes = other;
  await assert.rejects(ask(playing, 'bytes=30000-'), /changed/);
  // Opened again, it is read afresh.
  assert.ok((await body(await ask(playing, 'bytes=0-'))).equals(Buffer.from(other)));
});
