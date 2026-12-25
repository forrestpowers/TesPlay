import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { createMediaService } from '../server/media.js';

// A stand-in for YouTube's videoplayback hosts: only bounded ranges of at most
// one mebibyte are served; open-ended or larger requests get HTTP 403.
async function upstream(size, limit = 1024 * 1024) {
  const body = randomBytes(size);
  const log = [];
  const server = http.createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    log.push(req.headers.range || '(none)');
    if (log.refuse) { res.writeHead(403).end(); return; }
    if (!match || match[2] === '' || Number(match[2]) - Number(match[1]) + 1 > limit) { res.writeHead(403).end(); return; }
    const start = Number(match[1]);
    if (start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end(); return; }
    const end = Math.min(Number(match[2]), size - 1);
    res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' });
    res.end(body.subarray(start, end + 1));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  // The proxy refuses loopback destinations, so route a public-looking host to this server.
  const original = http.request;
  http.request = (url, options, callback) => original(new URL(`http://127.0.0.1:${server.address().port}${url.pathname}`), { ...options, lookup: undefined }, callback);
  return { body, log, url: 'http://203.0.113.20/videoplayback', close: () => { http.request = original; return new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }); } };
}

async function proxy(t, remote, extra = {}) {
  const app = express();
  app.use((req, _res, next) => { req.user = { id: 'owner' }; next(); });
  const media = createMediaService({ getProfileId: () => 'p1', getConnection: () => null });
  app.get('/api/media/:token', media.handler);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const path = media.register({ user: { id: 'owner' } }, null, { url: remote.url, headers: {}, kind: 'video', chunkBytes: 1024 * 1024, ...extra });
  return { path, fetch: (range, init = {}) => fetch(base + path, { ...init, headers: { ...(range ? { Range: range } : {}), ...init.headers } }) };
}

test('chunked proxy serves open-ended and large ranges through bounded upstream range requests', async t => {
  const remote = await upstream(2.5 * 1024 * 1024);
  t.after(remote.close);
  const p = await proxy(t, remote);
  const open = await p.fetch('bytes=0-');
  assert.equal(open.status, 206, await open.clone().text());
  assert.equal(open.headers.get('content-range'), `bytes 0-${remote.body.length - 1}/${remote.body.length}`);
  assert.equal(open.headers.get('content-length'), String(remote.body.length));
  assert.equal(open.headers.get('content-type'), 'video/mp4');
  assert.ok(open.headers.get('x-csp-representation-id')?.startsWith('mr1_'));
  assert.ok(Buffer.from(await open.arrayBuffer()).equals(remote.body));
  assert.deepEqual(remote.log, ['bytes=0-1048575', 'bytes=1048576-2097151', 'bytes=2097152-2621439']);
  remote.log.length = 0;
  const middle = await p.fetch('bytes=1048000-1049999');
  assert.equal(middle.status, 206);
  assert.equal(middle.headers.get('content-range'), `bytes 1048000-1049999/${remote.body.length}`);
  assert.ok(Buffer.from(await middle.arrayBuffer()).equals(remote.body.subarray(1048000, 1050000)));
  assert.deepEqual(remote.log, ['bytes=1048000-1049999']);
  const tail = await p.fetch(`bytes=${remote.body.length - 10}-${remote.body.length + 500}`);
  assert.equal(tail.headers.get('content-length'), '10');
  assert.equal((await tail.arrayBuffer()).byteLength, 10);
  const none = await p.fetch(undefined);
  assert.equal(none.status, 206);
  assert.equal((await none.arrayBuffer()).byteLength, remote.body.length);
  const head = await p.fetch('bytes=0-', { method: 'HEAD' });
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-length'), String(remote.body.length));
  assert.equal((await p.fetch(`bytes=${remote.body.length + 5}-`)).status, 416);
});

test('chunked proxy reports an upstream refusal as a gateway error before any byte is sent', async t => {
  const remote = await upstream(512 * 1024, 1024);
  t.after(remote.close);
  const p = await proxy(t, remote);
  const response = await p.fetch('bytes=0-');
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /HTTP 403/);
});

test('the opening bytes are fetched when the link is handed out and served from memory, then the rest is read upstream', async t => {
  const remote = await upstream(2.5 * 1024 * 1024);
  t.after(remote.close);
  const p = await proxy(t, remote, { prefetchBytes: 256 * 1024 });
  // The prefetch starts at registration, before the player asks for anything.
  for (let i = 0; i < 50 && !remote.log.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(remote.log, ['bytes=0-262143']);
  const open = await p.fetch('bytes=0-');
  assert.equal(open.status, 206);
  assert.equal(open.headers.get('content-range'), `bytes 0-${remote.body.length - 1}/${remote.body.length}`);
  assert.ok(Buffer.from(await open.arrayBuffer()).equals(remote.body));
  assert.deepEqual(remote.log, ['bytes=0-262143', 'bytes=262144-1310719', 'bytes=1310720-2359295', 'bytes=2359296-2621439']);
  remote.log.length = 0;
  const header = await p.fetch('bytes=100-1099');
  assert.ok(Buffer.from(await header.arrayBuffer()).equals(remote.body.subarray(100, 1100)));
  assert.deepEqual(remote.log, [], 'a read inside the opening bytes needs no upstream request');
  const later = await p.fetch('bytes=2000000-2000099');
  assert.ok(Buffer.from(await later.arrayBuffer()).equals(remote.body.subarray(2000000, 2000100)));
  assert.deepEqual(remote.log, ['bytes=2000000-2000099']);
});

test('a refused link reports itself so remembered stream URLs are dropped', async t => {
  const remote = await upstream(512 * 1024, 1024);
  t.after(remote.close);
  let refused = 0;
  const p = await proxy(t, remote, { prefetchBytes: 128 * 1024, onRefused: () => { refused++; } });
  assert.equal((await p.fetch('bytes=0-')).status, 502);
  assert.equal(refused, 2, 'both the prefetch and the read saw HTTP 403');
});

test('an address that has worked and is refused from then on is reported as gone, a passing refusal is not', async t => {
  const remote = await upstream(512 * 1024), p = await proxy(t, remote, { onRefused() {} }), ask = async () => (await p.fetch('bytes=1000-1999')).status;
  t.after(remote.close);
  let later = 0; const { now } = Date; t.mock.method(Date, 'now', () => now() + later);
  // Never served before: the player asks as often as it does for any other trouble.
  remote.log.refuse = true; assert.equal(await ask(), 502); later += 5000; assert.equal(await ask(), 502);
  remote.log.refuse = false; assert.equal(await ask(), 206);
  remote.log.refuse = true; assert.equal(await ask(), 502); later += 2000; assert.equal(await ask(), 502);
  remote.log.refuse = false; assert.equal(await ask(), 206);
  remote.log.refuse = true; later += 5000; assert.equal(await ask(), 502); later += 3500; assert.equal(await ask(), 410);
});

test('a viewer who leaves while the answer waits for them leaves nothing running', async t => {
  const remote = await upstream(24 * 1024 * 1024), running = new Set(), { setInterval: start, clearInterval: stop } = globalThis;
  t.after(remote.close);
  t.mock.method(globalThis, 'setInterval', (...asked) => { const timer = start(...asked); running.add(timer); return timer; });
  t.mock.method(globalThis, 'clearInterval', timer => { running.delete(timer); stop(timer); });
  const p = await proxy(t, remote);
  const until = async (count) => { for (let i = 0; i < 300 && running.size !== count; i++) await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(running.size, count); };
  for (let i = 0; i < 3; i++) {
    const reader = (await p.fetch('bytes=0-')).body.getReader();
    await reader.read(); let asked; do { asked = remote.log.length; await new Promise(resolve => setTimeout(resolve, 100)); } while (remote.log.length > asked);
    assert.ok(asked < 24, 'the answer waits'); await until(1);
    await reader.cancel(); await until(0); remote.log.length = 0;
  }
});
