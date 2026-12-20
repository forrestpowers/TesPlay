import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import express from 'express';
import { compressJson } from '../server/api-compression.js';

const titles = { items: Array.from({ length: 200 }, (_, n) => ({ id: String(n), title: `Film number ${n}`, category: 'movie:12', poster: `/api/media/a_${'x'.repeat(40)}${n}` })), hasMore: true };

async function fixture(t) {
  const app = express();
  app.use('/api', compressJson());
  app.get('/api/titles', (_req, res) => res.json(titles));
  app.get('/api/small', (_req, res) => res.json({ ok: true }));
  app.get('/api/created', (_req, res) => res.status(201).set('X-Kept', 'yes').json(titles));
  app.get('/api/stream', (_req, res) => { res.type('text/event-stream'); res.write('data: one\n\n'); res.end(); });
  app.get('/api/both', (_req, res, next) => { res.json(titles); next(new Error('late failure')); });
  app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const port = server.address().port;
  // node:http neither asks for nor undoes compression by itself, so the bytes on the wire are seen as sent.
  return (path, accept, method = 'GET') => new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, path, method, headers: accept ? { 'accept-encoding': accept } : {} }, res => {
      const parts = [];
      res.on('data', part => parts.push(part));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    }).on('error', reject).end();
  });
}

test('long JSON answers are sent with Brotli, or gzip for browsers without it, and read back unchanged', async t => {
  const get = await fixture(t), plain = Buffer.from(JSON.stringify(titles));
  const br = await get('/api/titles', 'gzip, deflate, br');
  assert.equal(br.status, 200);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers['content-type'], 'application/json; charset=utf-8');
  assert.match(br.headers.vary, /Accept-Encoding/i);
  assert.equal(Number(br.headers['content-length']), br.body.length);
  assert.ok(br.body.length < plain.length / 4, `${br.body.length} of ${plain.length}`);
  assert.deepEqual(JSON.parse(brotliDecompressSync(br.body)), titles);
  const gz = await get('/api/titles', 'gzip, deflate');
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.deepEqual(JSON.parse(gunzipSync(gz.body)), titles);
  // Plain HTTP (a test over the local network): Chromium offers gzip only.
  assert.notEqual(br.headers.etag, gz.headers.etag);
});

test('answers stay as they were when compression is not offered, would not help, or is not JSON', async t => {
  const get = await fixture(t), plain = JSON.stringify(titles);
  const identity = await get('/api/titles', 'identity');
  assert.equal(identity.headers['content-encoding'], undefined);
  assert.equal(identity.body.toString(), plain);
  assert.equal((await get('/api/titles')).body.toString(), plain);
  const small = await get('/api/small', 'br');
  assert.equal(small.headers['content-encoding'], undefined);
  assert.equal(small.body.toString(), '{"ok":true}');
  const stream = await get('/api/stream', 'br');
  assert.equal(stream.headers['content-encoding'], undefined);
  assert.equal(stream.body.toString(), 'data: one\n\n');
});

test('status, other headers, HEAD requests and a failure after the answer keep working', async t => {
  const get = await fixture(t);
  const created = await get('/api/created', 'br');
  assert.equal(created.status, 201);
  assert.equal(created.headers['x-kept'], 'yes');
  assert.deepEqual(JSON.parse(brotliDecompressSync(created.body)), titles);
  const head = await get('/api/titles', 'br', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers['content-encoding'], 'br');
  // A handler that fails right after answering: one answer is sent, never two.
  const both = await get('/api/both', 'br');
  assert.equal(both.status, 500);
  assert.deepEqual(JSON.parse(both.body), { error: 'late failure' });
  const next = await get('/api/small', 'br');
  assert.equal(next.status, 200);
});
