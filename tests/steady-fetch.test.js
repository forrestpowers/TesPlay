// Films over a connection that comes and goes: files and conversions are read on from where they stopped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
function moduleUrl(path, replacements = {}) {
  let code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  for (const [name, url] of Object.entries(replacements)) code = code.replaceAll(`'${name}'`, `'${url}'`).replaceAll(`"${name}"`, `"${url}"`);
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}
const apiUrl = moduleUrl('../src/api.ts');
const { steadyFetch, readAhead, wholePieces } = await import(moduleUrl('../src/steady-fetch.ts', { './api': apiUrl }));
const { AccessSessionExpiredError, errorMessage } = await import(apiUrl);
const { conversionEnd, mayFollow } = await import(moduleUrl('../src/conversion-end.ts'));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Seconds pass here in hundredths of one. */
const TIMES = { retry: [3, 7, 15, 20], silence: 60, answer: 200, again: [50, 50, 50, 100, 200], giveUp: 450, starved: 250 };
const SIZE = 300_000, FILE = Uint8Array.from({ length: SIZE }, (_, i) => i * 31 + (i >> 8));
const all = async (response) => new Uint8Array(await response.arrayBuffer());
const same = (got, from, to = SIZE - 1) => assert.ok(Buffer.from(got).equals(Buffer.from(FILE.subarray(from, to + 1))), `${got.length} bytes instead of ${to + 1 - from}`);

/** A server with one file. `fault(n, from)` may say what becomes of the n-th request: { after: bytes, then: 'break' | 'silence' } or an answer. */
function server(fault = () => undefined, { version = () => 'v1', piece = 10_000 } = {}) {
  const asked = [];
  const network = async (_input, init) => {
    const headers = new Headers(init.headers), [, first, last] = /bytes=(\d+)-(\d*)/.exec(headers.get('range')), from = Number(first), to = last ? Number(last) : SIZE - 1;
    asked.push({ from, name: headers.get('x-tesplay-read'), signal: init.signal });
    init.signal.throwIfAborted();
    const what = await fault(asked.length, from, init.signal); init.signal.throwIfAborted();
    if (what instanceof Response) return what;
    let at = from;
    const body = new ReadableStream({ async pull(controller) {
      if (what && at - from >= what.after) {
        if (what.then === 'break') return controller.error(new TypeError('network error'));
        if (what.then === 'end') return controller.close();
        await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
      }
      if (at > to) return controller.close();
      const next = FILE.slice(at, Math.min(at + piece, to + 1)); at += next.length; controller.enqueue(next);
    } }, { highWaterMark: 0 });
    return new Response(body, { status: 206, headers: { 'Content-Range': `bytes ${from}-${to}/${SIZE}`, 'X-CSP-Representation-Id': version(asked.length) } });
  };
  return { asked, network };
}
const read = (network, from = 1000, options = {}) => steadyFetch(network, options.closing, TIMES)('https://tesplay.test/api/media/m_film', { headers: { Range: `bytes=${from}-${options.to ?? ''}` }, signal: options.signal ?? new AbortController().signal });

test('a file is read on from the byte where the connection broke, went silent or ended too early', async () => {
  const faults = [{ after: 50_000, then: 'break' }, { after: 20_000, then: 'silence' }, { after: 70_000, then: 'end' }];
  const { asked, network } = server((n) => faults[n - 1]);
  const response = await read(network);
  assert.equal(response.status, 206); assert.equal(response.headers.get('content-range'), `bytes 1000-${SIZE - 1}/${SIZE}`);
  same(await all(response), 1000);
  assert.deepEqual(asked.map((ask) => ask.from), [1000, 51_000, 71_000, 141_000]);
  assert.equal(new Set(asked.map((ask) => ask.name)).size, 1, 'under one name, so that the server knows which transfer it goes on with');
  assert.equal(asked[1].signal.aborted, true, 'the silent one is closed');
});

test('a part of a file ends where it was asked to, and two parts have two names', async () => {
  const { asked, network } = server((n) => n === 1 ? { after: 10_000, then: 'break' } : undefined);
  same(await all(await read(network, 5000, { to: 40_000 })), 5000, 40_000); same(await all(await read(network, 0, { to: 9 })), 0, 9);
  assert.deepEqual(asked.map((ask) => ask.from), [5000, 15_000, 0]); assert.notEqual(asked[0].name, asked[2].name);
});

test('while there is no connection it goes on trying, and what has not begun is given up in time', async () => {
  let gone = true; const { asked, network } = server((n) => { if (n === 1) return { after: 30_000, then: 'break' }; if (gone) throw new TypeError('Failed to fetch'); });
  const reading = all(await read(network)); setTimeout(() => { gone = false; }, 200);
  same(await reading, 1000); assert.ok(asked.length > 6 && asked.length < 30, `${asked.length} requests`);
  const never = server(() => { throw new TypeError('Failed to fetch'); }), began = performance.now();
  await assert.rejects(read(never.network), /interrupted/); assert.ok(performance.now() - began < 1500);
});

test('a refusal, another version of the file and an expired sign-in are not asked for again', async () => {
  for (const [fault, version] of [[(n) => n > 1 ? new Response(null, { status: 404 }) : { after: 20_000, then: 'break' }], [(n) => n === 1 ? { after: 20_000, then: 'break' } : undefined, (n) => `v${n}`], [(n) => { if (n > 1) throw new AccessSessionExpiredError(); return { after: 20_000, then: 'break' }; }]]) {
    const { asked, network } = server(fault, { version });
    await assert.rejects(all(await read(network))); assert.equal(asked.length, 2);
  }
  // The server is there, but its provider is not for a moment.
  const { asked, network } = server((n) => n === 1 ? { after: 20_000, then: 'break' } : n < 4 ? new Response(null, { status: 502 }) : undefined);
  same(await all(await read(network)), 1000); assert.equal(asked.length, 4);
});

test('answers that are not a part of a file pass as they are', async () => {
  for (const response of [new Response('{}', { status: 404 }), new Response('whole', { status: 200 })]) assert.equal(await read(async () => response), response);
  const plain = new Response('list'), seen = [];
  assert.equal(await steadyFetch(async (...asked) => { seen.push(asked); return plain; }, undefined, TIMES)('https://tesplay.test/api/media/m_list'), plain); assert.equal(seen[0][1], undefined);
});

test('closing the player or leaving a read ends it at once', async () => {
  for (const which of ['closing', 'signal']) {
    const end = new AbortController(), { asked, network } = server(() => ({ after: 10_000, then: 'silence' })), response = await read(network, 1000, { [which]: end.signal });
    const reading = all(response); setTimeout(() => end.abort(), 20); await assert.rejects(reading);
    const { length } = asked; await wait(150); assert.equal(asked.length, length); assert.ok(asked.every((ask) => ask.signal.aborted));
  }
  const { asked, network } = server(), reader = (await read(network)).body.getReader();
  await reader.read(); await wait(100); await reader.cancel();
  assert.equal(asked.length, 1, 'a player that has enough for now is not a silence');
});

/** A transport stream: a table, then `count` pictures of three packets each. */
const packet = (begins, fill, body = [0, 0, 1, 0xe0]) => { const bytes = new Uint8Array(188).fill(fill); bytes.set([0x47, begins ? 0x41 : 0x01, 0, 0x10, ...(begins ? body : [])]); return bytes; };
const pictures = (count) => Buffer.concat([packet(true, 0, [0, 0, 0xb0]), ...Array.from({ length: count }, (_, i) => [packet(true, i + 1), packet(false, i + 1), packet(false, i + 1)]).flat()]);

test('of a transport stream only whole pictures are passed on, however it arrives', () => {
  const stream = pictures(5);
  for (const size of [1, 100, 188, 500, 5000]) {
    const pieces = wholePieces(), out = [];
    for (let at = 0; at < stream.length; at += size) { out.push(Buffer.from(pieces.take(Uint8Array.from(stream.subarray(at, at + size))))); assert.equal((Buffer.concat(out).length - 188) % 564 === 0 || !Buffer.concat(out).length, true); }
    assert.equal(Buffer.concat(out).length, 188 + 4 * 564); assert.ok(Buffer.concat([...out, pieces.rest()]).equals(stream));
  }
  const other = wholePieces(), bytes = Uint8Array.from({ length: 1000 }, (_, i) => i); assert.equal(other.take(bytes), bytes, 'something else is not held back');
});

/** A conversion the server keeps. `rest` answers for it from a byte on, unless `fault` says otherwise. */
function conversion(stream, faults = []) {
  const asked = [];
  const answer = (from, signal, what = {}) => {
    let at = from;
    return new Response(new ReadableStream({ async pull(controller) {
      if (what.after !== undefined && at - from >= what.after) {
        if (what.then === 'break') return controller.error(new TypeError('network error'));
        await new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      if (at >= stream.length) return controller.close();
      const next = Uint8Array.from(stream.subarray(at, at + 300)); at += next.length; controller.enqueue(next);
    } }, { highWaterMark: 0 }), { headers: { 'Content-Type': 'video/mp2t', ...(from ? { 'X-TesPlay-From': String(from) } : {}) } });
  };
  const rest = async (from, signal) => { asked.push(from); signal.throwIfAborted(); const what = faults[asked.length]; if (typeof what === 'function') return what(); return answer(from, signal, what); };
  return { asked, first: () => answer(0, undefined, faults[0]), rest };
}
const convert = (c, signal = new AbortController().signal, limit) => readAhead(c.first(), signal, c.rest, TIMES, limit);

test('a conversion goes on at the byte where the connection broke or went silent', async () => {
  const stream = pictures(40), c = conversion(stream, [{ after: 6000, then: 'break' }, () => { throw new TypeError('Failed to fetch'); }, { after: 3000, then: 'silence' }, () => new Response(null, { status: 502 })]);
  assert.ok(Buffer.from(await all(convert(c))).equals(stream));
  assert.deepEqual(c.asked, [6000, 6000, 9000, 9000]);
});

test('a conversion that is over ends with its last whole picture, and one that stays away is given up', async () => {
  const stream = pictures(40), whole = (bytes) => bytes - (bytes - 188) % 564;
  const over = conversion(stream, [{ after: 6300, then: 'break' }, () => new Response(null, { status: 410 })]);
  assert.ok(Buffer.from(await all(convert(over))).equals(stream.subarray(0, whole(6300)))); assert.equal(over.asked.length, 1);
  const away = conversion(stream, [{ after: 6300, then: 'break' }, ...Array(200).fill(() => { throw new TypeError('Failed to fetch'); })]), began = performance.now();
  assert.equal((await all(convert(away))).length, whole(6300));
  const took = performance.now() - began; assert.ok(took > 200 && took < 1200, `${took} ms`);
  const { length } = away.asked; await wait(80); assert.equal(away.asked.length, length, 'and not asked for any more');
});

test('a conversion is read ahead up to a limit, and one that never begins is for the engine to judge', async () => {
  const stream = pictures(400); let sent = 0;
  const c = conversion(stream), first = c.first(), counted = new Response(first.body.pipeThrough(new TransformStream({ transform(chunk, controller) { sent += chunk.length; controller.enqueue(chunk); } })), { headers: first.headers });
  const response = readAhead(counted, new AbortController().signal, c.rest, TIMES, 20_000); await wait(120);
  assert.ok(sent >= 20_000 && sent < 25_000, `${sent} bytes`);
  assert.ok(Buffer.from(await all(response)).equals(stream)); assert.equal(c.asked.length, 0, 'waiting for the player is not a silence');
  const broken = new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError('network error')); } }));
  await assert.rejects(all(readAhead(broken, new AbortController().signal, c.rest, TIMES)), /network error/);
  const refused = new Response('{}', { status: 502 }); assert.equal(readAhead(refused, new AbortController().signal, c.rest, TIMES), refused);
});

test('closing the player ends a conversion, also while it is asked for again', async () => {
  const end = new AbortController(), c = conversion(pictures(40), [{ after: 6000, then: 'break' }, ...Array(200).fill(() => { throw new TypeError('Failed to fetch'); })]);
  const reading = all(convert(c, end.signal)); setTimeout(() => end.abort(), 60); await assert.rejects(reading);
  const { length } = c.asked; await wait(80); assert.equal(c.asked.length, length);
});

test('a conversion that ends before the film does is not the end of the film', () => {
  assert.equal(conversionEnd({ at: 7195, from: 0, duration: 7200 }), 'over'); assert.equal(conversionEnd({ at: 7060, from: 0, duration: 7200 }), 'over', 'the length in the header is often a little too long');
  assert.equal(conversionEnd({ at: 1200, from: 0, duration: 7200 }), 'go-on'); assert.equal(conversionEnd({ at: 1203, from: 1200, duration: 7200 }), 'stopped', 'one that brings nothing is not followed by another at once');
  assert.equal(conversionEnd({ at: 40, from: 0, duration: null }), 'over'); assert.equal(conversionEnd({ at: 57, from: 0, duration: 60 }), 'over');
  assert.deepEqual([mayFollow({ at: 1203, from: 1200 }), mayFollow({ at: 1211, from: 1200 })], [false, true]);
});

test('a request that nobody answers is explained', () => {
  for (const said of ['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.']) assert.equal(errorMessage(new TypeError(said)), 'There is no connection to your server.');
  assert.equal(errorMessage(new TypeError('x is not a function')), 'x is not a function');
});
