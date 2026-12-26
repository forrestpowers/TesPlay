// A conversion waits for a player whose connection broke, and goes on at the byte where it stopped.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { relayConversion } from '../server/conversion-relay.js';

const PIECE = 16 * 1024;
/** `count` pieces, each byte of which can be told from those around it. */
const film = (count) => { const bytes = Buffer.alloc(count * PIECE); for (let i = 0; i < bytes.length; i += 4) bytes.writeUInt32BE(i, i); return bytes; };
const until = async (condition, what) => { for (let i = 0; i < 400; i++) { if (condition()) return; await delay(5); } assert.fail(what); };

/** A relay behind a server. `ask(from)` answers with a reader for what a player gets from there, or null when it is refused. */
async function fixture(t, options = {}) {
  const source = new PassThrough({ highWaterMark: PIECE }), state = { closed: 0, read: 0, open: 0 };
  const relay = relayConversion(source, { wait: 5000, closed: () => { state.closed++; }, read: () => { state.read++; }, ...options });
  const server = http.createServer((req, res) => {
    state.open++; res.once('close', () => { state.open--; });
    if (!relay.attach(Number(req.headers['x-from']), res)) res.writeHead(410).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { relay.end(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const ask = async (from) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}`, { headers: { 'x-from': from } });
    if (response.status !== 200) return null;
    const reader = response.body.getReader();
    return {
      async take(size = Infinity) { const parts = []; let got = 0; while (got < size) { const { value, done } = await reader.read(); if (done) break; parts.push(Buffer.from(value)); got += value.length; } return Buffer.concat(parts); },
      leave: () => reader.cancel(),
    };
  };
  return { source, relay, state, ask };
}

test('a player goes on at the byte where its connection broke, and nothing is missing or there twice', async (t) => {
  const { source, relay, state, ask } = await fixture(t), bytes = film(40);
  source.write(bytes.subarray(0, 25 * PIECE));
  const first = await ask(0), start = await first.take(5 * PIECE);
  assert.ok(start.equals(bytes.subarray(0, start.length)));
  await first.leave(); await until(() => !relay.attached, 'the connection is gone');
  // The conversion goes on meanwhile.
  source.end(bytes.subarray(25 * PIECE));
  const rest = await (await ask(start.length)).take();
  assert.ok(Buffer.concat([start, rest]).equals(bytes));
  assert.equal(state.read, 1); assert.equal(state.closed, 0, 'the end can be asked for again');
  assert.equal((await (await ask(bytes.length)).take()).length, 0);
});

test('one that nobody comes for is ended, and it says what can still be had', async (t) => {
  const { source, relay, state } = await fixture(t, { wait: 40, keep: 2 * PIECE });
  source.write(film(3)); await until(() => relay.last === 3 * PIECE, 'it is read'); assert.deepEqual([relay.first, state.closed], [0, 0]);
  await until(() => state.closed === 1, 'it is over'); assert.ok(source.destroyed);
  const other = await fixture(t, { wait: 40, keep: 2 * PIECE }), bytes = film(6); for (let at = 0; at < bytes.length; at += PIECE) other.source.write(bytes.subarray(at, at + PIECE));
  const player = await other.ask(0); assert.ok((await player.take(6 * PIECE)).equals(bytes));
  await until(() => other.relay.first > 0, 'what was sent long ago is let go of'); assert.equal(other.relay.last, 6 * PIECE); assert.ok(other.relay.first <= 4 * PIECE);
  await delay(80); assert.equal(other.state.closed, 0, 'its player is there'); assert.equal(await other.ask(0), null);
});

test('a player that reads on learns so at once, and takes the place of a connection that has not noticed', async (t) => {
  const { source, state, ask } = await fixture(t), bytes = film(4);
  source.write(bytes.subarray(0, PIECE));
  await (await ask(0)).take(PIECE);
  const again = await ask(PIECE);
  assert.ok(again, 'an answer before there is anything new');
  await until(() => state.open === 1, 'the connection before is closed');
  source.end(bytes.subarray(PIECE));
  assert.ok((await again.take()).equals(bytes.subarray(PIECE)));
});

test('a player is given no more than it may have by now, and the rest by itself', async (t) => {
  let most = 6 * PIECE;
  const { source, relay, ask } = await fixture(t, { upTo: () => most }), bytes = film(20);
  for (let i = 0; i < 20; i++) source.write(bytes.subarray(i * PIECE, (i + 1) * PIECE)); source.end();
  const player = await ask(0), start = await player.take(6 * PIECE), rest = player.take();
  assert.equal(start.length, 6 * PIECE); assert.equal(await Promise.race([rest, delay(600, 'nothing')]), 'nothing'); assert.ok(relay.attached);
  most = Infinity; assert.ok(Buffer.concat([start, await rest]).equals(bytes));
});

test('what is no longer here, or not yet, is refused', async (t) => {
  const { source, ask } = await fixture(t, { keep: 3 * PIECE }), bytes = film(20);
  for (let i = 0; i < 20; i++) source.write(bytes.subarray(i * PIECE, (i + 1) * PIECE)); source.end();
  assert.equal((await (await ask(0)).take()).length, bytes.length);
  assert.equal(await ask(0), null); assert.equal(await ask(bytes.length + 1), null);
  assert.ok((await (await ask(18 * PIECE)).take()).equals(bytes.subarray(18 * PIECE)));
});

test('while nobody reads, the conversion rests after a little', async (t) => {
  const { source, relay, ask } = await fixture(t, { ahead: 4 * PIECE }), bytes = film(40);
  let taken = 0; (async () => { for (let i = 0; i < 40; i++) { if (!source.write(bytes.subarray(i * PIECE, (i + 1) * PIECE))) await new Promise((resolve) => source.once('drain', resolve)); taken++; } source.end(); })();
  await until(() => relay.full, 'it rests'); await delay(50);
  assert.ok(taken < 9, `${taken} pieces taken`);
  assert.ok((await (await ask(0)).take()).equals(bytes)); assert.equal(relay.full, false);
});

test('it waits only so long for a player that does not come back', async (t) => {
  const { source, relay, state, ask } = await fixture(t, { wait: 80 });
  source.write(film(1));
  const player = await ask(0); await player.take(PIECE);
  await delay(120); assert.equal(state.closed, 0, 'not while the player is there');
  await player.leave(); await until(() => state.closed === 1, 'given up');
  assert.equal(source.destroyed, true); assert.equal(await ask(PIECE), null);
  relay.end(); assert.equal(state.closed, 1, 'closed once');
});

test('a conversion that breaks off does not look like the end of the film', async (t) => {
  const { source, relay, state, ask } = await fixture(t), bytes = film(3);
  source.write(bytes);
  const player = await ask(0); await player.take(2 * PIECE);
  source.destroy(new Error('the transcoder is gone'));
  await assert.rejects(player.take(), 'the player sees a broken connection');
  assert.equal(state.read, 1);
  const rest = await ask(PIECE); await assert.rejects(rest.take(10 * PIECE));
  assert.equal(await ask(bytes.length), null, 'nothing more will come');
  relay.end(); await until(() => state.closed === 1, 'closed');
});

test('what is here of a conversion that broke off still reaches its player', async (t) => {
  const { source, state, ask } = await fixture(t), bytes = film(60);
  source.write(bytes); await delay(10); source.destroy(new Error('the transcoder is gone')); await until(() => state.read === 1, 'broken off');
  for (const left of [1000, 5 * PIECE, bytes.length]) {
    const player = await ask(bytes.length - left), parts = [];
    const reading = (async () => { for (;;) { const part = await player.take(1); if (!part.length) return; parts.push(part); } })();
    await assert.rejects(reading, 'not the end of the film'); assert.ok(Buffer.concat(parts).equals(bytes.subarray(bytes.length - left)), `${Buffer.concat(parts).length} of ${left} bytes`);
  }
});

test('ending it closes the connection of its player', async (t) => {
  const { source, relay, state, ask } = await fixture(t);
  source.write(film(1));
  const player = await ask(0); await player.take(PIECE);
  relay.end();
  await assert.rejects(player.take()); assert.deepEqual([state.closed, source.destroyed], [1, true]);
});
