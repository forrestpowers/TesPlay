import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ALL_FORMATS, BufferSource } from 'mediabunny';
import ts from 'typescript';

function moduleUrl(path, replacements = {}) {
  let code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText;
  for (const [name, url] of Object.entries(replacements)) code = code.replaceAll(`'${name}'`, `'${url}'`).replaceAll(`"${name}"`, `"${url}"`);
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}
const { keepFiles, MAX_KEPT_BYTES } = await import(moduleUrl('../src/kept-files.ts', { './interleaved': moduleUrl('../src/interleaved.ts'), './matroska-clusters': moduleUrl('../src/matroska-clusters.ts'), mediabunny: import.meta.resolve('mediabunny'), './api': moduleUrl('../src/api.ts'), './fragment-index': moduleUrl('../src/fragment-index.ts') }));
globalThis.location ??= { origin: 'https://tesplay.test', href: 'https://tesplay.test/' };

// The film opened last is remembered for ten minutes; the tests do not wait for that.
const startTimer = globalThis.setTimeout;
globalThis.setTimeout = (...options) => startTimer(...options).unref();

const url = 'https://tesplay.test/api/media/film';
const identity = letter => 'mr1_' + letter.repeat(43);
const content = (length = 100_000, seed = 7) => Uint8Array.from({ length }, (_, index) => (index * seed + (index >> 8)) & 255);

/** A server for one file, sending 1000 bytes at a time and only when asked for more. */
function server(bytes = content(), { id = identity('a'), status = 206, headers = {} } = {}) {
  const state = { bytes, id, requests: [], sent: 0, cancelled: 0 };
  state.fetch = async (input, init) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(new Headers(init?.headers).get('range') || '');
    state.requests.push({ url: String(input), range: range?.[0] ?? null, method: init?.method || 'GET' });
    const start = Number(range?.[1] || 0), end = range?.[2] ? Number(range[2]) + 1 : state.bytes.length;
    let at = start;
    const body = new ReadableStream({
      pull(controller) {
        init?.signal?.throwIfAborted();
        const stop = Math.min(at + 1000, end);
        controller.enqueue(state.bytes.slice(at, stop)); state.sent += stop - at; at = stop;
        if (at >= end) controller.close();
      },
      cancel() { state.cancelled++; },
    }, { highWaterMark: 0 });
    return new Response(body, { status, headers: {
      'content-type': 'video/mp4', 'content-length': String(end - start), 'content-range': `bytes ${start}-${end - 1}/${state.bytes.length}`,
      ...(state.id ? { 'x-csp-representation-id': state.id } : {}), ...headers,
    } });
  };
  return state;
}
const ask = (fetch, range, init = {}) => fetch(url, { ...init, headers: { Range: range } });
/** Reads `length` bytes and leaves, as the reader of a media file does once it has what it wanted. */
async function take(response, length) {
  const reader = response.body.getReader(), parts = [];
  for (let size = 0; size < length;) { const { value, done } = await reader.read(); if (done) break; parts.push(value); size += value.length; }
  await reader.cancel();
  return Buffer.concat(parts);
}

test('bytes read once are answered from memory as an exact range, and the rest comes from the server', async () => {
  const film = server(), files = keepFiles(film.fetch);
  files.keep(url);
  const first = await ask(files.fetch, 'bytes=0-');
  assert.equal(first.headers.get('x-csp-representation-id'), film.id);
  assert.deepEqual(await take(first, 5000), Buffer.from(film.bytes.subarray(0, 5000)));
  files.settle(url);
  assert.equal(film.cancelled, 1, 'leaving the answer ends the request behind it');
  assert.equal(film.sent, 5000, 'keeping bytes reads nothing the reader did not ask for');
  // Again from the start, from the middle, and a bounded range: no request.
  for (const [range, start, end] of [['bytes=0-', 0, 5000], ['bytes=1234-', 1234, 5000], ['bytes=1500-3499', 1500, 3500], ['bytes=4999-', 4999, 5000]]) {
    const again = await ask(files.fetch, range);
    assert.equal(again.status, 206);
    assert.equal(again.headers.get('content-range'), `bytes ${start}-${end - 1}/${film.bytes.length}`);
    assert.equal(again.headers.get('content-length'), String(end - start));
    assert.equal(again.headers.get('content-type'), 'video/mp4');
    assert.equal(again.headers.get('x-csp-representation-id'), film.id);
    assert.deepEqual(Buffer.from(await again.arrayBuffer()), Buffer.from(film.bytes.subarray(start, end)));
  }
  assert.equal(film.requests.length, 1);
  // What was not read before comes from the server, and is not kept: it is picture and sound.
  for (let i = 0; i < 2; i++) assert.deepEqual(await take(await ask(files.fetch, 'bytes=6000-'), 2000), Buffer.from(film.bytes.subarray(6000, 8000)));
  assert.deepEqual(film.requests.map(request => request.range), ['bytes=0-', 'bytes=6000-', 'bytes=6000-']);
});

test('the front of the file, which every opening reads, is kept further than the index, up to a limit', async () => {
  const film = server(content(9 * 1024 * 1024)), files = keepFiles(film.fetch);
  files.keep(url);
  await take(await ask(files.fetch, 'bytes=0-'), 5000);
  files.settle(url);
  await take(await ask(files.fetch, 'bytes=5000-'), 3000);
  assert.equal((await ask(files.fetch, 'bytes=100-')).headers.get('content-range'), `bytes 100-7999/${film.bytes.length}`);
  assert.ok((await take(await ask(files.fetch, 'bytes=8000-'), film.bytes.length)).equals(Buffer.from(film.bytes.subarray(8000))));
  const front = await ask(files.fetch, 'bytes=0-'), length = Number(front.headers.get('content-length'));
  assert.ok(length >= 8 * 1024 * 1024 && length < 8 * 1024 * 1024 + 1000);
  assert.ok(Buffer.from(await front.arrayBuffer()).equals(Buffer.from(film.bytes.subarray(0, length))));
  assert.equal(film.requests.length, 3);
});

test('separate and overlapping pieces are kept once and joined only where they touch', async () => {
  const film = server(), files = keepFiles(film.fetch);
  files.keep(url);
  await take(await ask(files.fetch, 'bytes=10000-'), 3000);
  await take(await ask(files.fetch, 'bytes=0-'), 2000);
  // Runs into the first piece and past it.
  await take(await ask(files.fetch, 'bytes=8000-'), 6000);
  files.settle(url);
  assert.equal((await ask(files.fetch, 'bytes=0-')).headers.get('content-range'), 'bytes 0-1999/100000');
  const joined = await ask(files.fetch, 'bytes=9000-');
  assert.equal(joined.headers.get('content-range'), 'bytes 9000-13999/100000');
  assert.deepEqual(Buffer.from(await joined.arrayBuffer()), Buffer.from(film.bytes.subarray(9000, 14000)));
  assert.equal(film.requests.length, 3);
});

test('a file that changed is noticed on the next request, and nothing of the old one is used after that', async () => {
  const film = server(), files = keepFiles(film.fetch);
  files.keep(url);
  await take(await ask(files.fetch, 'bytes=0-'), 4000);
  files.settle(url);
  film.bytes = content(100_000, 11); film.id = identity('b');
  const next = await ask(files.fetch, 'bytes=50000-');
  assert.equal(next.headers.get('x-csp-representation-id'), identity('b'), 'the reader sees the new identity and stops');
  await next.body.cancel();
  const fresh = await ask(files.fetch, 'bytes=0-');
  assert.equal(fresh.headers.get('x-csp-representation-id'), identity('b'));
  assert.deepEqual(await take(fresh, 1000), Buffer.from(film.bytes.subarray(0, 1000)));
  assert.equal(film.requests.length, 3);
});

test('a file without an identity, or a server that ignores ranges, is read as before', async () => {
  for (const options of [{ id: null }, { id: null, headers: { etag: 'W/"weak"' } }, { status: 200 }]) {
    const film = server(content(), options), files = keepFiles(film.fetch);
    files.keep(url);
    for (let i = 0; i < 2; i++) assert.deepEqual(await take(await ask(files.fetch, 'bytes=0-'), 1000), Buffer.from(film.bytes.subarray(0, 1000)));
    assert.equal(film.requests.length, 2);
  }
});

test('other addresses, methods and requests without a range pass through untouched', async () => {
  const film = server(), files = keepFiles(film.fetch);
  files.keep(url);
  await take(await ask(files.fetch, 'bytes=0-'), 4000);
  files.settle(url);
  await take(await files.fetch(url), 1000);
  await files.fetch(url, { method: 'DELETE', headers: { Range: 'bytes=0-' } });
  await files.fetch(url + '2', { headers: { Range: 'bytes=0-' } });
  await files.fetch(url, { headers: { Range: 'bytes=-500' } });
  assert.equal(film.requests.length, 5);
});

test('an abandoned read is not answered, and closing the film forgets it', async () => {
  const film = server(), files = keepFiles(film.fetch);
  files.keep(url);
  await take(await ask(files.fetch, 'bytes=0-'), 4000);
  const gone = AbortSignal.abort(new DOMException('Closed', 'AbortError'));
  await assert.rejects(ask(files.fetch, 'bytes=0-', { signal: gone }), { name: 'AbortError' });
  files.release();
  await take(await ask(files.fetch, 'bytes=0-'), 1000);
  assert.equal(film.requests.length, 2);
});

test('what is kept of one file stays within its limit', async () => {
  const chunk = new Uint8Array(1024 * 1024), total = 40 * 1024 * 1024;
  let requests = 0;
  const files = keepFiles(async (_input, init) => {
    requests++;
    let at = Number(/bytes=(\d+)/.exec(new Headers(init.headers).get('range'))[1]);
    const start = at;
    return new Response(new ReadableStream({ pull(controller) { controller.enqueue(chunk); at += chunk.length; if (at >= total) controller.close(); } }, { highWaterMark: 0 }),
      { status: 206, headers: { 'content-range': `bytes ${start}-${total - 1}/${total}`, 'x-csp-representation-id': identity('a') } });
  });
  files.keep(url);
  assert.equal((await take(await ask(files.fetch, 'bytes=0-'), total)).length, total);
  files.settle(url);
  assert.equal((await ask(files.fetch, 'bytes=0-')).headers.get('content-length'), String(MAX_KEPT_BYTES));
  await ask(files.fetch, `bytes=${MAX_KEPT_BYTES}-`);
  assert.equal(requests, 2);
});

const part = (position, bytes) => { const out = Buffer.alloc(12 + bytes.length); out.writeDoubleBE(position); out.writeUInt32BE(bytes.length, 8); out.set(bytes, 12); return out; };
/** A film whose server reads the index ahead: `pieces` are byte ranges of it, sent `step` bytes at a time. */
function readAhead(pieces, { version = 'v1', step = 700, cut = Infinity } = {}) {
  const film = server(), file = film.fetch;
  Object.assign(film, { version, asked: [], answer: null });
  film.fetch = async (input, init) => {
    const asked = new URL(String(input)).searchParams.get('opening');
    if (asked === null) return file(input, init);
    film.asked.push(asked);
    if (film.answer) return film.answer(init);
    const about = { total: film.bytes.length, type: 'video/mp4', id: film.id, version: film.version };
    if (asked === film.version) return Response.json(about);
    const description = Buffer.from(JSON.stringify(about)), length = Buffer.alloc(4);
    length.writeUInt32BE(description.length);
    const body = Buffer.concat([length, description, ...pieces.map(([start, end]) => part(start, film.bytes.subarray(start, end)))]).subarray(0, cut);
    let at = 0;
    return new Response(new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(body.subarray(at, at += step))); if (at >= body.length) controller.close(); } }), { headers: { 'content-type': 'application/x-tesplay-opening' } });
  };
  return film;
}
const alive = new AbortController().signal;

test('the index the server read ahead answers every read of it; the rest comes from the server', async () => {
  for (const step of [1, 13, 700, 100_000]) {
    const film = readAhead([[0, 3000], [3000, 5000], [90_000, 100_000]], { step, version: `steps of ${step}` }), files = keepFiles(film.fetch);
    files.keep(url); await files.open(url, alive); files.settle(url);
    for (const [range, start, end] of [['bytes=0-', 0, 5000], ['bytes=2990-3009', 2990, 3010], ['bytes=95000-', 95_000, 100_000]]) {
      const answer = await ask(files.fetch, range);
      assert.equal(answer.headers.get('content-range'), `bytes ${start}-${end - 1}/100000`);
      assert.equal(answer.headers.get('x-csp-representation-id'), film.id);
      assert.deepEqual(Buffer.from(await answer.arrayBuffer()), Buffer.from(film.bytes.subarray(start, end)));
    }
    assert.equal(film.requests.length, 0);
    await take(await ask(files.fetch, 'bytes=5000-'), 1000);
    assert.deepEqual(film.requests.map(request => request.range), ['bytes=5000-']);
    files.release();
  }
});

test('the engine is told when the film begins instead of reading for it, if the server said so for its tracks', async () => {
  const sound = readFileSync(new URL('./fixtures/fragments.m4a', import.meta.url)), film = readAhead([[0, 5000]], { version: 'begins' });
  const answer = film.fetch;
  film.fetch = async (input, init) => {
    const response = await answer(input, init);
    if (!String(input).includes('opening') || response.headers.get('content-type').includes('json')) return response;
    return new Response(Buffer.concat([Buffer.from(await response.arrayBuffer()), part(-1, Buffer.from('{"1":5.25,"2":3}'))]), { headers: response.headers });
  };
  const first = async files => {
    const input = files.createInput({ formats: ALL_FORMATS, source: new BufferSource(sound) });
    try { const [track] = await input.getTracks(); return [await input.getFirstTimestamp([track]), await input.getFirstTimestamp([track, { id: 9, _backing: track._backing }]), await input.getFirstTimestamp()]; } finally { input.dispose(); }
  };
  const files = await keepOpen(film);
  assert.deepEqual(await first(files), [5.25, 0, 0], 'only when it was said of every track asked about');
  files.release();
  assert.deepEqual(await first(files), [0, 0, 0]);
  assert.deepEqual(await first(await keepOpen(film)), [5.25, 0, 0], 'remembered with the index');
  assert.equal(film.asked.at(-1), 'begins');
});

test('the engine reads a film in one place at a time where that is as quick, or where the provider wants it', async () => {
  const number = (...values) => { const out = Buffer.alloc(values.length * 4); values.forEach((value, index) => out.writeUInt32BE(value, index * 4)); return out; };
  const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([number(8 + body.length), Buffer.from(type), body]); };
  // Ten seconds, one sample a second, each in its own chunk.
  const trak = (kind, place) => box('trak', box('mdia', box('mdhd', number(0, 0, 0, 1, 10, 0)), box('hdlr', number(0, 0), Buffer.from(kind), Buffer.alloc(13)), box('minf', box('stbl',
    box('stts', number(0, 1, 10, 1)), box('stsc', number(0, 1, 1, 1, 1)), box('stsz', number(0, 100, 10)), box('stco', number(0, 10, ...Array.from({ length: 10 }, (_, second) => place(second))))))));
  const film = far => Buffer.concat([box('ftyp', Buffer.from('isom0000')), Buffer.concat([number(1), Buffer.from('mdat'), number(0, 5016), Buffer.alloc(5000)]),
    box('moov', trak('vide', second => second * 200), trak('soun', second => second * 200 + far)), Buffer.alloc(3000)]);
  for (const [far, expected] of [[100, 1], [2_000_000, 2]]) {
    const { fetch, keep, settle, readsAtOnce } = keepFiles(server(film(far)).fetch);
    keep(url);
    await take(await ask(fetch, 'bytes=0-'), 1000);
    assert.equal(readsAtOnce(), 2);
    // The index at the end, read from the middle of a piece on.
    await take(await ask(fetch, 'bytes=5000-'), 2000);
    settle(url);
    assert.equal(readsAtOnce(), expected);
  }
  // An account that allows one connection. Not an MP4 film: one place. Sound far away: two that take turns, a part at a time.
  const headers = { 'x-tesplay-one-at-a-time': '1' };
  for (const [bytes, reads, asked] of [[content(), 1, 'bytes=9000-'], [film(100), 1, 'bytes=9000-'], [film(2_000_000), 2, 'bytes=9000-2106151']]) {
    const refusing = server(Buffer.concat([bytes, Buffer.alloc(100_000)]), { headers }), files = keepFiles(refusing.fetch);
    files.keep(url);
    assert.equal(files.readsAtOnce(), 2);
    await take(await ask(files.fetch, 'bytes=0-'), 8000);
    files.settle(url);
    assert.equal(files.readsAtOnce(), reads);
    await take(await ask(files.fetch, 'bytes=9000-'), 1000);
    assert.equal(refusing.requests.at(-1).range, asked);
    await take(await ask(files.fetch, 'bytes=9000-9099'), 100);
    assert.equal(refusing.requests.at(-1).range, 'bytes=9000-9099');
  }
});

test('opening the same film again takes only the word that it has not changed', async () => {
  const film = readAhead([[0, 5000]], { version: 'first' }), details = keepFiles(film.fetch);
  details.keep(url); await details.open(url, alive); details.settle(url); details.release();
  film.id = identity('c');
  const player = keepFiles(film.fetch);
  player.keep(url); await player.open(url, alive); player.settle(url);
  assert.equal(film.asked.at(-1), 'first');
  const answer = await ask(player.fetch, 'bytes=0-');
  assert.equal(answer.headers.get('x-csp-representation-id'), identity('c'), 'under the identity of this playback');
  assert.deepEqual(Buffer.from(await answer.arrayBuffer()), Buffer.from(film.bytes.subarray(0, 5000)));
  // Replaced at the provider in the meantime: the new one is used, and none of the old.
  film.bytes = content(100_000, 11); film.version = 'second';
  const later = keepFiles(film.fetch);
  later.keep(url); await later.open(url, alive); later.settle(url);
  assert.deepEqual(Buffer.from(await (await ask(later.fetch, 'bytes=0-')).arrayBuffer()), Buffer.from(film.bytes.subarray(0, 5000)));
  assert.equal(film.requests.length, 0);
  // Found to have changed during playback: not offered for the next opening either.
  film.id = identity('d');
  await (await ask(later.fetch, 'bytes=50000-')).body.cancel();
  await keepOpen(film);
  assert.equal(film.asked.at(-1), '');
});
async function keepOpen(film) { const files = keepFiles(film.fetch); files.keep(url); await files.open(url, alive); return files; }

test('an answer that is missing, cut short or something else leaves the file to be read as usual', async () => {
  const cases = {
    'nothing read ahead': film => { film.answer = async () => new Response(null, { status: 204 }); },
    'a refusal': film => { film.answer = async () => Response.json({ error: 'expired' }, { status: 404 }); },
    'a sign-in page': film => { film.answer = async () => new Response('<html>', { headers: { 'content-type': 'text/html' } }); },
    'a failed connection': film => { film.answer = async () => { throw new TypeError('network'); }; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const film = readAhead([[0, 5000]], { version: name }); change(film);
    const files = await keepOpen(film);
    assert.deepEqual(await take(await ask(files.fetch, 'bytes=0-'), 1000), Buffer.from(film.bytes.subarray(0, 1000)), name);
    assert.equal(film.requests.length, 1, name);
  }
  // Ended inside the second piece: the first is used, the rest is read from the file.
  const film = readAhead([[0, 2000], [2000, 5000]], { version: 'cut', cut: 3000 }), files = await keepOpen(film);
  assert.equal((await ask(files.fetch, 'bytes=0-')).headers.get('content-length'), '2000');
  await take(await ask(files.fetch, 'bytes=2000-'), 1000);
  assert.equal(film.requests.length, 1);
  await keepOpen(film);
  assert.notEqual(film.asked.at(-1), 'cut', 'only a complete index is kept for the next opening');
});

test('a read-ahead index that stops arriving is given up on, and closing the film ends it at once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const film = readAhead([[0, 5000]], { version: 'silent' });
  let ended = 0;
  film.answer = async init => new Response(new ReadableStream({ start(controller) { init.signal.addEventListener('abort', () => { ended++; controller.error(init.signal.reason); }); } }), { headers: { 'content-type': 'application/x-tesplay-opening' } });
  const waiting = keepOpen(film);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  await waiting;
  assert.equal(ended, 1);
  const files = keepFiles(film.fetch), closing = new AbortController();
  files.keep(url);
  const opening = files.open(url, closing.signal);
  await new Promise(resolve => setImmediate(resolve));
  closing.abort(new DOMException('Closed', 'AbortError'));
  await assert.rejects(opening, { name: 'AbortError' });
  assert.equal(ended, 2);
});
