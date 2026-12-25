import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import { createMediaService, parseRange } from '../server/media.js';
import { frame, readFilmOpening } from '../server/film-opening.js';

const KB = 1024, MB = 1024 * KB;
const noise = (length, seed = 1) => { const out = Buffer.alloc(length); for (let i = 0, x = seed; i < length; i++) { x = (x * 1103515245 + 12345) >>> 0; out[i] = x >>> 16; } return out; };
const box = (type, body, wide = false) => {
  const head = Buffer.alloc(wide ? 16 : 8);
  head.writeUInt32BE(wide ? 1 : 8 + body.length); head.write(type, 4, 'latin1');
  if (wide) head.writeBigUInt64BE(BigInt(16 + body.length), 8);
  return Buffer.concat([head, body]);
};
const element = (id, body) => {
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(body.length) | (1n << 56n));
  return Buffer.concat([Buffer.from(id, 'hex'), size, body]);
};
const same = async (response, bytes) => { const got = Buffer.from(await response.arrayBuffer()); assert.equal(got.length, bytes.length); assert.ok(got.equals(bytes)); };
const number = value => { const out = Buffer.alloc(4); out.writeUInt32BE(value); return out; };

const mp4 = ({ indexAt = 'front', index = 2 * MB, pictures = 3 * MB } = {}) => {
  const ftyp = box('ftyp', Buffer.from('isom0000isom')), moov = box('moov', noise(index)), mdat = box('mdat', noise(pictures, 5), true);
  return indexAt === 'front' ? Buffer.concat([ftyp, moov, mdat]) : Buffer.concat([ftyp, box('free', Buffer.alloc(8)), mdat, moov]);
};
/** A block of `track` at `time` milliseconds after its cluster's time. */
const block = (id, track, time, size) => { const head = Buffer.alloc(4); head[0] = 0x80 | track; head.writeInt16BE(time, 1); return element(id, Buffer.concat([head, noise(size, track)])); };
const mkv = () => {
  const cues = element('1c53bb6b', noise(40 * KB, 9)), cluster = element('1f43b675', Buffer.concat([
    element('e7', number(1000)), block('a3', 1, 21, 90 * KB), element('a0', block('a1', 2, -7, 400)), block('a3', 1, 61, 400), block('a3', 2, 14, 400), block('a3', 1, 101, 3 * MB), block('a3', 3, 0, 400)]));
  const seekHead = position => element('114d9b74', element('4dbb', Buffer.concat([element('53ab', Buffer.from('1c53bb6b', 'hex')), element('53ac', number(position))])));
  const front = position => Buffer.concat([seekHead(position), element('1549a966', Buffer.concat([element('2ad7b1', number(500_000)), element('4d80', noise(200))])), element('1654ae6b', noise(900))]);
  const cuesAt = front(0).length + cluster.length;
  return Buffer.concat([element('1a45dfa3', noise(30)), element('18538067', Buffer.concat([front(cuesAt), cluster, cues]))]);
};

/** Opens a file held in memory, 16 KB at a time, counting what is open. */
function source(bytes, change = {}) {
  const state = { opened: [], open: 0, most: 0, read: 0 };
  state.connect = async from => {
    state.opened.push(from); state.most = Math.max(state.most, ++state.open);
    let closed = false;
    const close = () => { if (!closed) { closed = true; state.open--; } };
    return {
      total: bytes.length, identity: 'same', ...(state.opened.length > 1 ? change : {}), close,
      body: (async function* () { for (let at = from; at < bytes.length && !closed; at += 16 * KB) { state.read += Math.min(16 * KB, bytes.length - at); yield bytes.subarray(at, at + 16 * KB); } close(); })(),
    };
  };
  return state;
}
async function read(bytes, { change, ...options } = {}) {
  const file = source(bytes, change), got = new Map();
  let start = null, end = null;
  const { rest, starts } = await readFilmOpening(file.connect, (position, chunk) => {
    if (position !== end) { start = position; got.set(start, []); }
    assert.ok(chunk.equals(bytes.subarray(position, position + chunk.length)));
    got.get(start).push(chunk); end = position + chunk.length;
  }, options);
  const pieces = [...got].map(([from, chunks]) => [from, from + chunks.reduce((sum, chunk) => sum + chunk.length, 0)]);
  return { file, pieces, rest, starts };
}

test('an index at the front is read in one go, and the connection stays open where the pictures begin', async () => {
  const film = mp4(), { file, pieces, rest } = await read(film);
  assert.deepEqual(file.opened, [0]);
  assert.equal(pieces.length, 1);
  assert.ok(pieces[0][1] >= 2 * MB && pieces[0][1] < 2 * MB + 64 * KB);
  assert.equal(rest.at, pieces[0][1]); assert.equal(file.open, 1);
  const next = await rest.iterator.next();
  assert.ok(next.value.equals(film.subarray(rest.at, rest.at + next.value.length)));
  rest.connection.close(); assert.equal(file.open, 0);
});

test('an index at the end takes a second connection, opened after the first is closed', async () => {
  for (const [name, film, indexAt] of [['MP4', mp4({ indexAt: 'end' }), 3 * MB], ['Matroska', mkv(), 3 * MB]]) {
    const { file, pieces, rest } = await read(film);
    assert.equal(rest, null, name); assert.equal(file.most, 1, name); assert.equal(file.open, 0, name);
    assert.equal(pieces.length, 2, name);
    // The least the player reads from any place it opens, so that it finds all of it here.
    assert.deepEqual(pieces[0], [0, 512 * KB], name);
    assert.ok(pieces[1][0] <= indexAt && pieces[1][0] % (64 * KB) === 0, name);
    assert.ok(film.length - pieces[1][1] === 0, name);
  }
});

test('it is noted when each track of a Matroska film begins, as far as the part that is read shows', async () => {
  // In units of half a millisecond, as the file says; the third track begins after 3 MB of picture.
  assert.deepEqual((await read(mkv())).starts, { 1: 0.5105, 2: 0.4965 });
  assert.equal((await read(mp4())).starts, null);
});

test('what is not a film, is cut short, is too large or changes on the way is left to the player', async () => {
  assert.deepEqual((await read(noise(2 * MB))).rest, null);
  const broken = mp4().subarray(0, MB), short = await read(broken);
  assert.equal(short.rest, null); assert.equal(short.file.open, 0);
  for (const indexAt of ['front', 'end']) {
    const large = await read(mp4({ indexAt, index: 2 * MB }), { maxBytes: MB });
    assert.equal(large.rest, null); assert.equal(large.file.open, 0);
    assert.ok(large.file.read < MB, 'its size is known before it is read');
  }
  // An AVI: read as an MP4, its first bytes would say that something follows 1.4 GB further on. It is not looked for there.
  const avi = Buffer.concat([Buffer.from('RIFF'), number(0x12345678), Buffer.from('AVI LIST'), noise(MB)]), opened = [];
  await readFilmOpening(async (from) => { opened.push(from); return { total: 3 * 1024 * MB, identity: 'same', close() {}, body: (async function* () { yield avi; })() }; }, () => {});
  assert.deepEqual(opened, [0]);
  for (const change of [{ total: 5 }, { identity: 'other' }]) await assert.rejects(read(mp4({ indexAt: 'end' }), { change }), /changed/);
  await assert.rejects(readFilmOpening(async () => { throw new Error('refused'); }, () => {}), /refused/);
});

/** The relay in front of a provider that serves `state.bytes` slowly enough to see what is left open. */
async function relay(t, bytes, options = {}) {
  const state = { bytes, etag: '"one"', ranges: [], open: 0, refused: 0, failed: 0, partial: true, running: [] };
  const provider = http.createServer(async (req, res) => {
    state.ranges.push(req.headers.range); state.open++;
    let drained = () => {};
    // A provider may go on counting a connection for `lag` milliseconds after it was closed.
    const uncount = () => { state.open--; };
    // Or let the newest one end those before it.
    if (state.newest) { for (const other of state.running) other.destroy(); state.running = [res]; }
    res.once('close', () => { if (state.lag) setTimeout(uncount, state.lag).unref(); else uncount(); drained(); }).on('drain', () => drained());
    if (state.open > (state.limit ?? Infinity)) { state.refused++; res.writeHead(state.refusal ?? 403); return res.end('Too many connections'); }
    const range = state.partial && parseRange(req.headers.range, state.bytes.length);
    res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/mp4', ETag: state.etag, ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${state.bytes.length}` } : {}) });
    const end = range ? range.end + 1 : state.bytes.length;
    for (let at = range ? range.start : 0; at < end && !res.destroyed; at += 64 * KB) {
      if (state.stopAt && at >= state.stopAt) return;
      if (state.cut && at >= range.start + 128 * KB) return res.destroy();
      if (!res.write(state.bytes.subarray(at, Math.min(end, at + 64 * KB)))) await new Promise(resolve => { drained = resolve; });
    }
    res.end();
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  const original = http.request;
  http.request = (url, options, callback) => original(new URL(`http://127.0.0.1:${provider.address().port}${url.pathname}`), { ...options, agent: false, lookup: undefined }, callback);
  const service = createMediaService({ getProfileId: () => 'profile', getConnection: () => null, ...options }), app = express();
  app.use((req, _res, next) => { req.user = { id: req.headers['x-viewer'] || 'viewer' }; req.session = { id: 'browser' }; next(); });
  app.get('/play', (req, res) => {
    const url = service.register(req, { id: req.query.account, config: { url: 'http://203.0.113.10', username: req.query.account } }, { url: 'http://203.0.113.10/film.mp4', kind: 'video', chosen: {}, film: { fromStart: req.query.start === '0', failed: () => { state.failed++; } } });
    if (req.query.hang === undefined) res.json({ url });
  });
  app.get('/api/media/:token', service.handler);
  app.delete('/api/media/:token', service.releaseHandler);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: 'unavailable' }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    http.request = original; provider.closeAllConnections(); server.closeAllConnections();
    await Promise.all([new Promise(resolve => provider.close(resolve)), new Promise(resolve => server.close(resolve))]);
  });
  const play = async (start = 0, account = 'one', screen = 'screen-one') => base + (await (await fetch(`${base}/play?start=${start}&account=${account}`, { headers: { 'x-tesplay-screen': screen } })).json()).url;
  const quiet = async () => { for (let i = 0; i < 400 && state.open; i++) await delay(10); return state.open; };
  return { state, base, play, quiet };
}
async function opening(url, { have = '', encoding = 'br, gzip', viewer } = {}) {
  const response = await fetch(`${url}?opening=${have}`, { headers: { 'Accept-Encoding': encoding, ...(viewer ? { 'x-viewer': viewer } : {}) } });
  if (response.status !== 200) return { response };
  const body = Buffer.from(await response.arrayBuffer()), length = body.readUInt32BE();
  if (/json/.test(response.headers.get('content-type'))) return { response, about: JSON.parse(body) };
  const about = JSON.parse(body.subarray(4, 4 + length)), pieces = [];
  for (let at = 4 + length; at < body.length;) {
    const position = body.readDoubleBE(at), size = body.readUInt32BE(at + 8);
    pieces.push({ position, bytes: body.subarray(at + 12, at + 12 + size) }); at += 12 + size;
  }
  return { response, about, pieces, end: pieces.length ? pieces.at(-1).position + pieces.at(-1).bytes.length : 0 };
}

/** Where the pieces begin, and where the last one ends. Each has to hold what the film has there. How far one goes on depends on what the network had delivered when it was enough. */
function places({ pieces, end }, film) {
  const from = [];
  let last;
  for (const { position, bytes } of pieces) { assert.ok(film.subarray(position, position + bytes.length).equals(bytes), `the film's own bytes at ${position}`); if (position !== last) from.push(position); last = position + bytes.length; }
  return [...from, end];
}

test('the player gets the index compressed, then plays on over the same provider connection', async t => {
  const film = mp4(), { state, play, quiet } = await relay(t, film);
  for (const [encoding, expected] of [['br, gzip', 'br'], ['gzip', 'gzip'], ['identity', null]]) {
    state.ranges.length = 0;
    const url = await play(), { response, about, pieces, end } = await opening(url, { encoding });
    assert.equal(response.headers.get('content-encoding'), expected);
    assert.equal(about.total, film.length); assert.equal(about.type, 'video/mp4');
    assert.ok(Buffer.concat(pieces.map(piece => piece.bytes)).equals(film.subarray(0, end)));
    assert.ok(end >= 2 * MB);
    const next = await fetch(url, { headers: { Range: `bytes=${end}-` } });
    assert.equal(next.status, 206);
    assert.equal(next.headers.get('content-range'), `bytes ${end}-${film.length - 1}/${film.length}`);
    assert.equal(next.headers.get('content-length'), String(film.length - end));
    assert.equal(next.headers.get('x-csp-representation-id'), about.id);
    await same(next, film.subarray(end));
    assert.deepEqual(state.ranges, ['bytes=0-']);
    // Later reads are plain ones, of the same file as far as the player can tell.
    const later = await fetch(url, { headers: { Range: 'bytes=100-199' } });
    assert.equal(later.headers.get('x-csp-representation-id'), about.id);
    await same(later, film.subarray(100, 200));
    assert.equal(await quiet(), 0);
  }
});

// More than the connections between them can hold, so an unread one stays open.
const long = mp4({ pictures: 24 * MB });
test('playing from another place closes the waiting connection before opening its own', async t => {
  const film = long, { state, play, quiet } = await relay(t, film);
  const url = await play();
  await opening(url);
  assert.equal(state.open, 1);
  await same((await fetch(url, { headers: { Range: 'bytes=4000000-4999999' } })), film.subarray(4000000, 5000000));
  assert.equal(await quiet(), 0);
  // Resuming a film never leaves one waiting.
  const resumed = await play(4000);
  await opening(resumed);
  assert.equal(await quiet(), 0);
});

test('a read elsewhere leaves the one that plays on from the index alone', async t => {
  const { state, play, quiet } = await relay(t, long);
  const url = await play(0), { end } = await opening(url);
  const picture = await fetch(url, { headers: { Range: `bytes=${end}-` } });
  const sound = await fetch(url, { headers: { Range: `bytes=${20 * MB}-` } });
  assert.equal(state.open, 2);
  await same(sound, long.subarray(20 * MB));
  await same(picture, long.subarray(end));
  assert.deepEqual(state.ranges, ['bytes=0-', `bytes=${20 * MB}-`]);
  assert.equal(await quiet(), 0);
});

test('closing the film at any moment leaves nothing open at the provider', async t => {
  const { state, base, play, quiet } = await relay(t, long);
  // While the index is being read and nobody has asked for it yet.
  state.stopAt = MB;
  let url = await play();
  while (!state.open) await delay(5);
  await fetch(url, { method: 'DELETE' });
  assert.equal(await quiet(), 0);
  // While it is being sent.
  url = await play();
  const leaving = new AbortController(), asked = await fetch(`${url}?opening=`, { signal: leaving.signal });
  assert.equal(asked.status, 200); assert.equal(state.open, 1);
  leaving.abort();
  assert.equal(await quiet(), 0);
  // Before the player was even told the address.
  const early = new AbortController(), pending = fetch(`${base}/play?start=0&hang=1`, { signal: early.signal });
  while (!state.open) await delay(5);
  early.abort(); await assert.rejects(pending);
  assert.equal(await quiet(), 0);
  // While the connection waits just before the first pictures.
  state.stopAt = 0;
  url = await play(); await opening(url);
  assert.equal(state.open, 1);
  await fetch(url, { method: 'DELETE' });
  assert.equal(await quiet(), 0);
});

test('an index nobody comes for, or plays on from, does not keep the provider waiting', async t => {
  const { state, play, quiet } = await relay(t, long, { openingWaitMs: 1500 });
  const url = await play();
  while (!state.open) await delay(5);
  assert.equal(await quiet(), 0);
  assert.equal((await opening(url)).response.status, 204);
  const collected = await play();
  await opening(collected);
  assert.equal(state.open, 1);
  assert.equal(await quiet(), 0);
});

test('a player that reads the file by itself is served as before', async t => {
  const film = mp4(), { state, play, quiet } = await relay(t, film);
  const url = await play();
  await same((await fetch(url, { headers: { Range: 'bytes=0-999' } })), film.subarray(0, 1000));
  assert.equal(await quiet(), 0);
  assert.equal((await opening(url)).response.status, 204, 'there is no second reading of the index');
  // A provider that ignores ranges: nothing is read ahead.
  state.partial = false;
  assert.equal((await opening(await play())).response.status, 204);
  assert.equal(await quiet(), 0);
  // The index belongs to the viewer who pressed play.
  state.partial = true;
  assert.equal((await opening(await play(), { viewer: 'someone else' })).response.status, 404);
});

test('a player that still has this version of the file is not sent it again; a changed file is', async t => {
  const { state, play, quiet } = await relay(t, mp4());
  const first = await opening(await play(4000));
  const again = await opening(await play(0), { have: first.about.version });
  assert.equal(again.about.version, first.about.version); assert.equal(again.pieces, undefined);
  assert.notEqual(again.about.id, first.about.id, 'each playback has its own identity for the file');
  assert.equal(await quiet(), 0);
  state.etag = '"two"';
  const changed = await opening(await play(4000), { have: first.about.version });
  assert.notEqual(changed.about.version, first.about.version); assert.ok(changed.pieces.length > 0);
});

test('at an account that allows one connection, reading in two places takes turns instead of failing', async t => {
  const { state, play, quiet } = await relay(t, long), told = response => response.headers.get('x-tesplay-one-at-a-time');
  const read = (url, from, options) => fetch(url, { headers: { Range: `bytes=${from}-` }, ...options }), start = response => response.body.getReader();
  const url = await play(0), other = await play(4000, 'two'), { about, end } = await opening(url);
  await opening(other);
  state.limit = 1;
  // The picture plays on over the connection that read the index; the sound is asked for further on.
  const leave = new AbortController(), picture = await read(url, end, { signal: leave.signal });
  await start(picture).read();
  assert.equal(told(picture), null);
  let answered = false;
  const waiting = read(url, 9 * MB).then(response => { answered = true; return response; });
  while (!state.refused) await delay(5);
  await delay(50);
  assert.equal(answered, false); assert.equal(state.open, 1, 'the picture is still being read');
  leave.abort();
  const sound = await waiting;
  assert.equal(sound.status, 206); assert.equal(told(sound), '1');
  assert.equal(sound.headers.get('content-range'), `bytes ${9 * MB}-${long.length - 1}/${long.length}`);
  assert.equal(sound.headers.get('x-csp-representation-id'), about.id);
  // From now on the next read waits its turn without trying first, unless its reader has left.
  const gone = new AbortController(), left = read(url, 5 * MB, { signal: gone.signal }), next = read(url, 10 * MB);
  await delay(50); gone.abort(); await assert.rejects(left);
  const asked = state.ranges.length;
  await same(sound, long.subarray(9 * MB));
  await same(await next, long.subarray(10 * MB));
  assert.equal(state.refused, 1); assert.equal(state.ranges.length, asked + 1);
  assert.equal(await quiet(), 0);
  // So does the next film of the same account, but nobody else's.
  assert.equal(told(await fetch(`${await play(4000)}?opening=`)), '1');
  assert.equal(told(await fetch(`${other}?opening=`)), null);
});

test('a film that the provider cuts off time after time is left alone for longer', async t => {
  const { state, play } = await relay(t, long);
  // One viewer of an account whose only connection somebody else takes back each time.
  const url = await play(4000); await opening(url);
  const broken = async () => { const at = performance.now(), response = await fetch(url, { headers: { Range: `bytes=${5 * MB}-` } }), asked = performance.now() - at; await assert.rejects(response.arrayBuffer()); return asked; };
  state.cut = true; const waits = []; for (let i = 0; i < 5; i++) waits.push(await broken());
  assert.ok(waits[0] < 150 && waits[1] < 150, `at once: ${waits.map(Math.round)} ms`);
  assert.ok(waits[2] > 350 && waits[3] > 850 && waits[4] > 1800 && waits[4] < 2600, `then later and later: ${waits.map(Math.round)} ms`);
  // The viewer's own line breaking is not that.
  state.cut = false; const other = await play(4000, 'two'); await opening(other);
  for (let i = 0; i < 5; i++) { const leave = new AbortController(), at = performance.now(), response = await fetch(other, { headers: { Range: `bytes=${5 * MB}-` }, signal: leave.signal }); await response.body.getReader().read(); assert.ok(performance.now() - at < 150); leave.abort(); await delay(20); }
});

test('a film gives way to what somebody chose on another screen, and does not end it again', async t => {
  const { state, play } = await relay(t, long), at = (url, from, to = '') => fetch(url, { headers: { Range: `bytes=${from}-${to}` } });
  const taken = async response => { assert.equal(response.status, 409); const { error, code } = await response.json(); assert.equal(code, 'stream-taken'); return error; };
  // Read up to there, a transfer stays open.
  state.newest = true; state.stopAt = 6 * MB;
  const read = async url => { const response = await at(url, 5 * MB); assert.equal(response.status, 206); return { cut: assert.rejects(response.arrayBuffer()) }; };
  const first = await play(4000); await opening(first); const older = await read(first);
  const second = await play(4000, 'one', 'screen-two'); await opening(second); const newer = await read(second);
  await older.cut; assert.match(await taken(await at(first, 5 * MB)), /^Another screen started watching/);
  const { length } = state.ranges; await taken(await at(first, 0)); assert.equal(state.ranges.length, length, 'the provider is not asked any more');
  // Asked for there again, it plays on. If the other one had nothing open, it hears of it only after it has read on once more.
  const again = await play(4000); await opening(again); await newer.cut; await taken(await at(second, 0));
  const third = await play(4000, 'one', 'screen-two'); await opening(third); await same(await at(third, 0, 9999), long.subarray(0, 10000));
  const last = await play(4000); await opening(last); const open = await read(last);
  await same(await at(third, 0, 9999), long.subarray(0, 10000)); await open.cut;
  await read(last); await taken(await at(third, 0, 9999));
  // An account of its own is nobody else's concern.
  const other = await play(4000, 'two', 'screen-two'); await opening(other); assert.equal((await at(other, 5 * MB)).status, 206);
});

test('the index at the end is read as well while the provider still counts the connection before', async t => {
  const film = mp4({ indexAt: 'end' }), { state, play, quiet } = await relay(t, film);
  const whole = await opening(await play(4000));
  assert.equal(await quiet(), 0);
  state.limit = 1; state.lag = 300; state.ranges.length = 0;
  const again = await opening(await play(4000));
  assert.deepEqual(places(again, film), places(whole, film)); assert.equal(places(whole, film).length, 3, 'the front, the index and its end');
  assert.ok(state.refused >= 1); assert.equal(state.ranges.length, 2 + state.refused, 'the front, and the end as often as it takes');
  assert.equal(await quiet(), 0);
  // The front was read, so the file is the right one, whatever became of the index.
  state.limit = 1; state.lag = 60_000;
  assert.equal((await opening(await play(4000))).pieces.length > 0, true); await delay(2200);
  assert.equal(state.failed, 0);
  // One that does not open at all is looked up again.
  assert.equal((await opening(await play(4000))).response.status, 204);
  assert.equal(state.failed, 1); state.open = 0;
});

test('a refusal is passed on when it is not about a second connection', async t => {
  const { state, play } = await relay(t, long);
  const url = await play(4000); await opening(url);
  state.limit = 0;
  assert.equal((await fetch(url, { headers: { Range: 'bytes=0-9' } })).status, 502);
  assert.equal(state.refused, 1);
  state.limit = 1; state.refusal = 404;
  const leave = new AbortController(), first = await fetch(url, { headers: { Range: 'bytes=0-' }, signal: leave.signal });
  const second = await fetch(url, { headers: { Range: `bytes=${9 * MB}-` } });
  assert.equal(first.status, 206); assert.equal(second.status, 502); assert.equal(state.refused, 2);
  leave.abort();
});

test('a piece carries its place in the file, beyond 4 GB as well', () => {
  const [head, bytes] = frame(6 * 1024 ** 3 + 7, Buffer.from('abc'));
  assert.equal(head.length, 12); assert.equal(head.readDoubleBE(), 6 * 1024 ** 3 + 7); assert.equal(head.readUInt32BE(8), 3); assert.equal(bytes.toString(), 'abc');
});
