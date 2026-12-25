import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createInputRelay } from '../server/input-relay.js';
import { filmExcerpt, filmMap, readCues } from '../server/film-excerpt.js';
import { readFilmOpening } from '../server/film-opening.js';
import { mkv } from './fixtures/films.js';

const MB = 1024 * 1024, bytes = Buffer.alloc(24 * MB);
for (let i = 0; i < bytes.length; i += 4) bytes.writeUInt32LE(i, i);

/** A provider that allows `limit` connections and counts them, and the relay in front of it. */
async function fixture(t, { body = bytes, limit = Infinity, rememberMs } = {}) {
  const state = { ranges: [], open: 0, most: 0, refused: 0, body, limit, cutAfter: Infinity, stopAt: Infinity, status: 206 };
  const provider = http.createServer(async (req, res) => {
    state.ranges.push(req.headers.range); state.open++; state.most = Math.max(state.most, state.open);
    let drained = () => {};
    res.once('close', () => { state.open--; drained(); }).on('drain', () => drained());
    if (state.open > state.limit || state.status !== 206) { state.refused++; return res.writeHead(state.status === 206 ? 403 : state.status).end(); }
    const start = Number(/bytes=(\d+)-$/.exec(req.headers.range)[1]);
    res.writeHead(206, { 'Content-Type': 'video/x-matroska', 'Content-Range': `bytes ${start}-${state.body.length - 1}/${state.body.length}`, 'Content-Length': state.body.length - start });
    for (let at = start, sent = 0; at < state.body.length && !res.destroyed; at += 65536, sent += 65536) {
      if (sent >= state.cutAfter || at >= state.stopAt) return res.destroy();
      if (!res.write(state.body.subarray(at, at + 65536))) await new Promise((resolve) => { drained = resolve; });
    }
    res.end();
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const relay = createInputRelay({ rememberMs, request: (url, options) => new Promise((resolve, reject) => {
    const request = http.request(new URL(new URL(url).pathname, `http://127.0.0.1:${provider.address().port}`), { headers: options.headers, signal: options.signal, agent: false }, resolve);
    request.on('error', reject).end();
  }) });
  t.after(async () => { relay.close(); provider.closeAllConnections(); await new Promise((resolve) => provider.close(resolve)); });
  return { state, relay };
}
/** Reads `length` bytes from `start`, as FFmpeg does: with an open range, leaving when it has enough. */
async function read(url, start, length) {
  const controller = new AbortController(), response = await fetch(url, { headers: { Range: `bytes=${start}-` }, signal: controller.signal });
  if (!response.ok) return { status: response.status };
  const parts = []; let size = 0;
  for await (const chunk of response.body) { parts.push(chunk); size += chunk.length; if (size >= length) break; }
  return { status: response.status, got: Buffer.concat(parts).subarray(0, length), leave: () => controller.abort() };
}
const FILM = 'http://203.0.113.9/movie/user/secret/1.mkv';

test('one job reads a film from several places over one provider connection at a time', async (t) => {
  // The provider allows no second connection; FFmpeg opens the next one before it closes the one before.
  const { state, relay } = await fixture(t, { limit: 1 }), job = await relay.register(FILM), reads = [];
  for (const [start, length] of [[0, 3 * MB], [23 * MB, MB], [2 * MB, MB], [12 * MB, 6 * MB], [18 * MB, MB]]) {
    const { got, leave } = await read(job.url, start, length);
    assert.ok(got.equals(bytes.subarray(start, start + length)), `from ${start}`);
    reads.push(leave);
  }
  assert.equal(state.most, 1); assert.equal(state.refused, 0);
  // What was read before is still there, and reading on needs no new connection.
  assert.deepEqual(state.ranges, ['bytes=0-', `bytes=${23 * MB}-`, `bytes=${12 * MB}-`]);
  for (const leave of reads) leave();
  await job.release();
  assert.equal(relay.open, 0);
  await delay(50); assert.equal(state.open, 0);
});

test('the next job of a film finds its front and its index here, and opens the file only where it goes on', async (t) => {
  const { state, relay } = await fixture(t, { limit: 1 }), front = [0, 3 * MB], index = [17 * MB, 7 * MB];
  const opened = async (film, ...places) => {
    const job = await relay.register(film), before = state.ranges.length;
    for (const [start, length] of places) {
      const { got, leave } = await read(job.url, start, length);
      assert.ok(got.equals(bytes.subarray(start, start + length)), `from ${start}`);
      leave();
    }
    await job.release();
    return state.ranges.slice(before).map((range) => Number(/\d+/.exec(range)[0]) / MB);
  };
  // Looking into the file, converting it, and going to another place are a job each.
  assert.deepEqual(await opened(FILM, front, index), [0, 17]);
  assert.deepEqual(await opened(FILM, front, index, [11 * MB, 2 * MB]), [11]);
  assert.deepEqual(await opened(FILM, front, index, front), []);
  assert.equal(state.most, 1); assert.equal(state.refused, 0);
  // What was read for long was the film itself, and is not kept.
  const other = FILM.replace('1.mkv', '2.mkv');
  assert.deepEqual(await opened(other, [0, 23 * MB]), [0]);
  assert.deepEqual(await opened(other, [20 * MB, MB]), [20]);
});

test('what was read of a film is not mixed with another file that has taken its place', async (t) => {
  const { state, relay } = await fixture(t), other = Buffer.concat([bytes.subarray(MB), bytes.subarray(0, 2 * MB)]);
  let job = await relay.register(FILM);
  (await read(job.url, 0, MB)).leave(); await job.release();
  state.body = other;
  job = await relay.register(FILM);
  (await read(job.url, 0, MB)).leave();
  assert.equal((await read(job.url, 12 * MB, MB)).status, 502); assert.equal(job.replaced, true); assert.equal(job.refused, null);
  await job.release();
  job = await relay.register(FILM);
  assert.ok((await read(job.url, 0, MB)).got.equals(other.subarray(0, MB))); assert.equal(job.replaced, false);
  await job.release();
});

test('only the latest films are remembered, and not for long', async (t) => {
  const { state, relay } = await fixture(t, { rememberMs: 300 }), film = (n) => FILM.replace('1.mkv', `${n}.mkv`);
  const opened = async (n) => { const before = state.ranges.length, job = await relay.register(film(n)); (await read(job.url, 0, MB)).leave(); await job.release(); return state.ranges.length - before; };
  for (const n of [1, 2, 3, 4]) assert.equal(await opened(n), 1);
  assert.deepEqual([await opened(4), await opened(1)], [0, 1]);
  await delay(400);
  assert.equal(await opened(1), 1);
});

test('it does not run far ahead of FFmpeg, and takes up a connection that broke where it stopped', async (t) => {
  const { state, relay } = await fixture(t), job = await relay.register(FILM);
  state.cutAfter = 5 * MB;
  const response = await fetch(job.url, { headers: { Range: 'bytes=0-' } }), reader = response.body.getReader(), parts = [];
  let size = 0;
  const take = async (until) => { while (size < until) { const { value, done } = await reader.read(); assert.ok(!done); parts.push(value); size += value.length; } };
  await take(MB); await delay(200);
  assert.deepEqual(state.ranges, ['bytes=0-']);
  await take(bytes.length);
  assert.ok(Buffer.concat(parts).equals(bytes));
  assert.ok(state.ranges.length >= 5 && state.most === 1);
  await job.release();
});

test('a provider that still counts the connection before is asked again; one that has no such film is not', async (t) => {
  const { state, relay } = await fixture(t);
  let job = await relay.register(FILM);
  state.status = 403; setTimeout(() => { state.status = 206; }, 400);
  assert.ok((await read(job.url, 0, MB)).got.equals(bytes.subarray(0, MB))); assert.equal(job.refused, null);
  await job.release();
  // The front of the first film is still there; whoever reads on is told.
  for (const [film, start, status, times] of [['2.mkv', 0, 404, 1], ['3.mkv', 0, 403, 4], ['1.mkv', 12 * MB, 404, 1]]) {
    job = await relay.register(FILM.replace('1.mkv', film)); state.status = status; state.refused = 0;
    if (start) { const { got, leave } = await read(job.url, 0, MB); assert.ok(got.equals(bytes.subarray(0, MB))); assert.equal(job.refused, null); leave(); }
    assert.equal((await read(job.url, start, MB)).status, status);
    assert.equal(state.refused, times); assert.equal(job.refused, status);
    await job.release();
  }
});

test('a film that cannot be read to its end is told from one that has ended', async (t) => {
  const { state, relay } = await fixture(t), size = bytes.length, whole = async (url, start) => Buffer.from(await (await fetch(url, { headers: { Range: `bytes=${start}-` } })).arrayBuffer());
  let job = await relay.register(FILM);
  // Looking at the end of the file fails, the film itself is read to its end.
  state.stopAt = 23 * MB; await assert.rejects(whole(job.url, size - 6 * MB)); assert.equal(job.broken, true);
  state.stopAt = Infinity; assert.ok((await whole(job.url, 0)).equals(bytes)); assert.equal(job.broken, false);
  assert.equal((await fetch(job.url, { headers: { Range: `bytes=${size}-` } })).status, 416); assert.equal(job.broken, false);
  await job.release();
  // The provider hangs up at the same place each time.
  job = await relay.register(FILM); state.stopAt = 12 * MB;
  const { got, leave } = await read(job.url, 0, 11 * MB); assert.ok(got.equals(bytes.subarray(0, 11 * MB))); leave(); assert.equal(job.broken, false, 'FFmpeg left');
  await assert.rejects(whole(job.url, 0)); assert.equal(job.broken, true); assert.equal((await fetch(job.url, { headers: { Range: `bytes=${size}-` } })).status, 416); assert.equal(job.broken, true);
  await job.release();
});

test('an excerpt is asked for at once, and is one file for FFmpeg; a film that has changed is noticed', async (t) => {
  const film = mkv({ minutes: 2, pictureBytes: 60_000 }), { state, relay } = await fixture(t, { body: film.bytes });
  let facts;
  const { starts, cues, rest } = await readFilmOpening(async (from) => ({ total: film.bytes.length, identity: 'same', close() {}, body: (async function* () { yield film.bytes.subarray(from); })() }), () => {}, { header: (found) => { facts = found; } });
  rest?.connection.close();
  const map = filmMap({ ...facts, starts });
  map.cues = readCues(cues, map);
  const { head, from } = filmExcerpt(map, 65), excerpt = { head, from, size: film.bytes.length };
  let job = await relay.register(FILM, { excerpt });
  for (let i = 0; i < 100 && !state.ranges.length; i++) await delay(5);
  assert.deepEqual(state.ranges, [`bytes=${film.places[6]}-`], 'before FFmpeg has asked for anything');
  const whole = Buffer.concat([head, film.bytes.subarray(from)]);
  assert.ok((await read(job.url, 0, whole.length)).got.equals(whole)); assert.equal(job.replaced, false);
  assert.equal(state.ranges.length, 1);
  await job.release();
  for (const changed of [Buffer.concat([film.bytes, Buffer.from('more')]), Buffer.concat([film.bytes.subarray(0, 1000), Buffer.alloc(8), film.bytes.subarray(1000, -8)])]) {
    state.body = changed;
    job = await relay.register(FILM, { excerpt });
    // The header is there, and then nothing.
    await assert.rejects(read(job.url, 0, whole.length)); assert.equal(job.replaced, true); assert.equal(job.refused, null);
    await job.release();
  }
});
