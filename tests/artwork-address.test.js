import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createApp } from '../server/index.js';
import { createStore } from '../server/store.js';
import { createMediaService, startsLikePicture } from '../server/media.js';
import { encryptJSON, encryptStableJSON, stableNonceKey } from '../server/security.js';
process.env.IPTV_ON_DEMAND = '1';

const picture = (name) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(name.padEnd(2000, '.'))]);
const kept = 'private, max-age=691200, stale-while-revalidate=2592000';

/** A picture host on this machine that stands in for every provider address. */
async function pictureHost(t) {
  const host = { requests: [], answer: (_req, res) => send(res, picture('first')) };
  const server = http.createServer((req, res) => { host.requests.push({ path: req.url, tag: req.headers['if-none-match'], date: req.headers['if-modified-since'] }); host.answer(req, res); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const original = http.request;
  http.request = (url, options, callback) => original(new URL(`http://127.0.0.1:${server.address().port}${url.pathname}`), { ...options, agent: false, lookup: undefined }, callback);
  t.after(async () => { http.request = original; server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return host;
}
const send = (res, body, headers = {}, status = 200) => { res.writeHead(status, { 'Content-Type': 'image/jpeg', 'Content-Length': body.length, ...headers }); res.end(body); };

/** The media service on its own, for one signed-in viewer. */
async function service(t) {
  const host = await pictureHost(t), dataDir = await mkdtemp(join(tmpdir(), 'tesplay-artwork-')), store = createStore({ dataDir });
  const media = createMediaService({ getProfileId: () => 'profile', getConnection: () => null, sealMedia: store.sealMedia, openMedia: store.openMedia });
  const app = express();
  app.use((req, _res, next) => { req.user = { id: 'viewer' }; next(); });
  app.get('/api/media/:token', media.handler);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); store.close(); await rm(dataDir, { recursive: true, force: true }); });
  const address = (path = '/poster.jpg') => media.register({ user: { id: 'viewer' } }, null, { kind: 'artwork', url: `http://203.0.113.20${path}`, headers: {}, allowedPrivateHosts: [] });
  const get = async (url, tag, init = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { cache: 'no-store', ...init, headers: { ...(tag ? { 'If-None-Match': tag } : {}), ...init.headers } });
    return { status: response.status, cache: response.headers.get('cache-control'), tag: response.headers.get('etag'), missing: response.headers.get('x-tesplay-artwork') === 'unavailable', body: Buffer.from(await response.arrayBuffer()) };
  };
  return { host, address, get };
}

test('a picture has one address: the same after a restart, another for every other value, and old addresses open', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'tesplay-artwork-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const encryptionKey = 'ab'.repeat(32), value = { kind: 'artwork', url: 'https://pictures.example/1.jpg', userId: 'one', profileId: 'p' };
  let store = createStore({ dataDir, encryptionKey });
  const first = store.sealMedia(value), old = Buffer.from(encryptJSON(value, Buffer.from(encryptionKey, 'hex'), 'media-resource:v1'), 'base64').toString('base64url');
  assert.equal(store.sealMedia({ ...value }), first);
  store.close();
  store = createStore({ dataDir, encryptionKey });
  t.after(() => store.close());
  assert.equal(store.sealMedia(value), first, 'the address survives a restart');
  assert.deepEqual(store.openMedia(first), value);
  assert.deepEqual(store.openMedia(old), value, 'an address handed out before this change still opens');
  const others = [{ ...value, userId: 'two' }, { ...value, profileId: 'q' }, { ...value, url: 'https://pictures.example/2.jpg' }].map((other) => store.sealMedia(other));
  // The nonce is the first 12 bytes: never shared between different values.
  assert.equal(new Set([first, ...others].map((sealed) => sealed.slice(0, 16))).size, 4);
  assert.throws(() => store.openMedia(first.slice(0, -2) + (first.endsWith('AA') ? 'BB' : 'AA')), { status: 404 });
  const key = Buffer.from(encryptionKey, 'hex'), nonceKey = stableNonceKey(key);
  assert.notDeepEqual(nonceKey, key);
  assert.notEqual(encryptStableJSON(value, key, nonceKey, 'a').slice(0, 16), encryptStableJSON(value, key, nonceKey, 'b').slice(0, 16), 'each scope has nonces of its own');
});

test('only a whole picture may be kept by the browser; anything else is asked for again', async (t) => {
  const { host, address, get } = await service(t);
  const good = await get(address('/good.jpg'));
  assert.equal(good.cache, kept); assert.deepEqual(good.body, picture('first'));
  for (const [name, answer] of Object.entries({
    'a server error': (_req, res) => send(res, Buffer.from('busy'), {}, 503),
    'a missing picture': (_req, res) => send(res, Buffer.alloc(0), {}, 404),
    'a web page': (_req, res) => send(res, Buffer.from('<html>'), { 'Content-Type': 'text/html' }),
    'a closed connection': (_req, res) => res.destroy(),
  })) {
    host.answer = answer;
    const url = address(`/${encodeURIComponent(name)}.jpg`), failed = await get(url);
    assert.equal(failed.status, 200, name); assert.equal(failed.missing, true, name); assert.equal(failed.cache, 'private, no-store', name);
  }
  host.answer = (_req, res) => send(res, Buffer.from('limit reached, try again later'));
  assert.equal((await get(address('/text-as-jpeg.jpg'))).cache, 'private, no-store');
  host.answer = (_req, res) => { res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': 2000 }); res.write(picture('cut').subarray(0, 900)); setTimeout(() => res.destroy(), 20); };
  await assert.rejects(get(address('/cut-off.jpg')), 'the browser sees that the picture is incomplete');
  // Without a length the end of the picture cannot be told from a lost connection.
  host.answer = (_req, res) => { res.useChunkedEncodingByDefault = false; res.removeHeader('Transfer-Encoding'); res.writeHead(200, { 'Content-Type': 'image/jpeg', Connection: 'close' }); res.end(picture('open')); };
  const open = await get(address('/no-length.jpg'));
  assert.deepEqual(open.body, picture('open')); assert.equal(open.cache, 'private, no-store');
  host.answer = (_req, res) => { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.write(picture('chunked')); res.end(); };
  assert.equal((await get(address('/chunked.jpg'))).cache, kept);
  host.answer = (_req, res) => send(res, picture('part'), { 'Content-Range': 'bytes 0-2003/4000' }, 206);
  assert.equal((await get(address('/part.jpg'), null, { headers: { Range: 'bytes=0-2003' } })).cache, 'private, no-store');
  host.answer = (_req, res) => send(res, picture('live'));
  assert.equal((await get(address('/vi/abc/hq720_live.jpg'))).cache, 'private, no-store', 'the still of a live broadcast is not kept');
  const now = Date.now, at = now(); t.after(() => { Date.now = now; });
  Date.now = () => at; const still = address('/vi/abc/hq720_live.jpg'); assert.equal(address('/vi/abc/hq720_live.jpg'), still, 'cards do not flicker when a tab is opened again');
  Date.now = () => at + 300000; assert.notEqual(address('/vi/abc/hq720_live.jpg'), still, 'nor is an old one shown from the open page for long');
  Date.now = now;
  assert.equal((await get(address('/vi/abc/hq720.jpg'))).cache, kept);
  for (const bytes of [[0x89, 0x50, 0x4e, 0x47], 'GIF89a', 'RIFF\n\r\x00\x00WEBPVP8 ', '\x00\x00\x00 ftypavif'].map((value) => Buffer.from(value, 'latin1'))) assert.equal(startsLikePicture(bytes), true);
  assert.equal(startsLikePicture(Buffer.from('<svg xmlns=')), false);
});

test('a picture that failed gets a new address in every answer until it arrives, and keeps that one', async (t) => {
  const { host, address, get } = await service(t), first = address();
  assert.equal(address(), first);
  host.answer = (_req, res) => send(res, Buffer.from('busy'), {}, 503);
  await get(first);
  const second = address(), third = address();
  assert.equal(new Set([first, second, third]).size, 3, 'a browser would show the placeholder again for an address it knows');
  assert.equal((await get(second)).missing, true);
  host.answer = (_req, res) => send(res, picture('first'));
  const arrived = address();
  assert.equal((await get(arrived)).cache, kept);
  assert.equal(address(), arrived); assert.equal(address(), arrived);
  assert.equal(address('/another.jpg').includes('?'), false);
});

test('a kept picture is checked with what its host offered, and stays when the host cannot be asked', async (t) => {
  const { host, address, get } = await service(t), date = 'Thu, 01 Jan 2026 00:00:00 GMT';
  for (const [offered, asked] of [[{ ETag: '"v1"', 'Last-Modified': date }, { tag: '"v1"', date: undefined }], [{ 'Last-Modified': date }, { tag: undefined, date }], [{}, { tag: undefined, date: undefined }]]) {
    const url = address(`/${Object.keys(offered).length}.jpg`), known = Object.keys(offered).length > 0;
    host.answer = (req, res) => (req.headers['if-none-match'] === '"v1"' || req.headers['if-modified-since'] === date ? res.writeHead(304).end() : send(res, picture('first'), offered));
    const { tag } = await get(url);
    assert.match(tag, /^W\/"/);
    const same = await get(url, tag);
    assert.deepEqual({ tag: host.requests.at(-1).tag, date: host.requests.at(-1).date }, asked);
    assert.equal(same.status, known ? 304 : 200); assert.equal(same.cache, kept); assert.equal(same.tag, tag);
    host.answer = (_req, res) => send(res, picture('second'), { ETag: '"v2"' });
    const changed = await get(url, tag);
    assert.equal(changed.status, 200); assert.deepEqual(changed.body, picture('second')); assert.notEqual(changed.tag, tag);
    for (const down of [(_req, res) => send(res, Buffer.from('busy'), {}, 503), (_req, res) => res.destroy()]) {
      host.answer = down;
      const still = await get(url, tag);
      assert.equal(still.status, 304); assert.equal(still.cache, 'private, max-age=0, stale-while-revalidate=2592000', 'asked again next time');
    }
    host.answer = (_req, res) => send(res, Buffer.alloc(0), {}, 404);
    const gone = await get(url, tag);
    assert.equal(gone.missing, true); assert.equal(gone.cache, 'private, no-store');
  }
  // A tag this server did not write asks the host nothing.
  host.answer = (_req, res) => send(res, picture('first'));
  for (const tag of ['"v1"', 'W/"e"extra"', `W/"e${Buffer.from('a\r\nX-Injected: 1').toString('base64url')}"`]) { assert.equal((await get(address('/3.jpg'), tag)).status, 200); assert.equal(host.requests.at(-1).tag, undefined); }
});

test('catalogue answers repeat their picture addresses, and the server still refuses them after sign-out, in another profile, without access or once the connection is gone', async (t) => {
  const host = await pictureHost(t), dataDir = await mkdtemp(join(tmpdir(), 'tesplay-artwork-')), password = 'a password for pictures';
  const remoteData = async (input) => { const action = new URL(input).searchParams.get('action');
    if (/categories/.test(action)) return [{ category_id: '1', category_name: 'One' }];
    if (action === 'get_live_streams') return [{ stream_id: 7, name: 'News', category_id: '1', stream_icon: 'http://203.0.113.20/logo/7.png' }];
    if (action === 'get_vod_streams') return [1, 2].map((id) => ({ stream_id: id, name: `Film ${id}`, category_id: '1', stream_icon: `http://203.0.113.20/poster/${id}.jpg` }));
    if (action === 'get_vod_info') return { movie_data: { container_extension: 'mp4' }, info: {} };
    return []; };
  const youtube = { mode: () => true, home: async () => ({ items: [{ id: 'aaaaaaaaaaa', title: 'Video', type: 'video', poster: 'http://203.0.113.20/vi/aaaaaaaaaaa/hq720.jpg' }] }),
    channels: async () => ({ channels: [{ id: 'UC' + 'a'.repeat(22), title: 'Channel', thumbnail: 'http://203.0.113.20/channel.jpg' }] }) };
  let instance, server, base;
  const start = async () => { instance = await createApp({ dataDir, setupToken: 'fixture-owner-setup', quiet: true, providerDependencies: { remoteData, innertube: youtube } });
    server = instance.app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve)); base = `http://127.0.0.1:${server.address().port}`; };
  const stop = async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); instance.close(); };
  const client = () => { let cookie = ''; return async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(base + path, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return { status: response.status, cache: response.headers.get('cache-control'), data: response.headers.get('content-type')?.includes('json') ? await response.json() : await response.arrayBuffer() }; }; };
  await start(); t.after(async () => { await stop(); await rm(dataDir, { recursive: true, force: true }); });
  const owner = client(); await owner('/api/auth/setup', { name: 'Owner', email: 'owner@tesplay.test', password, setupToken: 'fixture-owner-setup' });
  const c = instance.store.saveConnection(instance.store.findUser('owner@tesplay.test').id, { type: 'xtream', name: 'IPTV', config: { url: 'http://203.0.113.9' } });
  const posters = async (request, kind = 'movie') => (await request(`/api/catalog?connectionId=${c.id}&kind=${kind}`)).data.items?.map((item) => item.poster);

  const first = await posters(owner), logo = (await posters(owner, 'live'))[0];
  assert.equal(new Set(first).size, 2);
  assert.deepEqual(await posters(owner), first); assert.deepEqual(await posters(owner, 'live'), [logo]);
  const shown = await owner(first[0]); assert.equal(shown.status, 200); assert.equal(shown.cache, kept);
  const play = () => owner(`/api/playback?connectionId=${c.id}&itemId=1&kind=movie`);
  assert.notEqual((await play()).data.url, (await play()).data.url, 'playback tickets stay random');
  await stop(); await start();
  assert.deepEqual(await posters(owner), first, 'the same addresses after a restart');

  // A phone paired as a remote belongs to the same viewer and profile.
  const phone = client(), pairing = (await owner('/api/remote/pair', {})).data;
  assert.equal((await phone('/api/auth/remote/redeem', { code: pairing.code, token: pairing.token })).status, 200);
  assert.deepEqual(await posters(phone), first); assert.equal((await phone(first[1])).cache, kept);

  // YouTube thumbnails and channel pictures.
  const tube = instance.store.saveConnection(instance.store.findUser('owner@tesplay.test').id, { type: 'youtube', name: 'YouTube', config: {} });
  for (const [path, picked] of [['home', (data) => data.items[0].poster], ['subscriptions', (data) => data.channels[0].thumbnail]]) {
    const one = picked((await owner(`/api/youtube/${tube.id}/${path}`)).data);
    assert.match(one, /^\/api\/media\/a_/); assert.equal(picked((await owner(`/api/youtube/${tube.id}/${path}`)).data), one); assert.equal((await owner(one)).cache, kept);
  }

  const grants = (categories) => [{ connectionId: c.id, kinds: ['movie'], sections: null, categories }];
  const created = await owner('/api/accounts', { name: 'Passenger', email: 'passenger@tesplay.test', password, grants: grants(null) }); assert.equal(created.status, 201);
  const member = client(); await member('/api/auth/login', { email: 'passenger@tesplay.test', password });
  const theirs = await posters(member);
  assert.ok(theirs.every((poster) => !first.includes(poster)), 'another account has addresses of its own');
  assert.equal((await member(first[0])).status, 404); assert.equal((await member(theirs[0])).status, 200);
  const asked = host.requests.length, held = { 'If-None-Match': 'W/"n"' };
  const profiles = (await owner('/api/profiles', { name: 'Second', color: '#658a73' })).data.profiles;
  assert.equal((await owner(`/api/profiles/${profiles.at(-1).id}/select`, {})).status, 200);
  assert.equal((await owner(first[0])).status, 404);
  assert.ok((await posters(owner)).every((poster) => !first.includes(poster)));
  assert.equal((await owner(`/api/profiles/${profiles[0].id}/select`, {})).status, 200);
  assert.deepEqual(await posters(owner), first);
  assert.equal((await owner(`/api/accounts/${created.data.account.id}`, { grants: [] }, 'PATCH')).status < 300, true);
  assert.equal((await member(theirs[0])).status, 403, 'the connection is no longer shared');
  assert.equal((await owner('/api/auth/logout', {})).status, 200);
  assert.equal((await owner(first[0])).status, 401);
  assert.equal((await fetch(base + first[0], { headers: held })).status, 401, 'also for a browser that kept the picture');
  await owner('/api/auth/login', { email: 'owner@tesplay.test', password });
  assert.equal((await owner(`/api/connections/${c.id}`, {}, 'DELETE')).status, 200);
  assert.equal((await owner(first[0])).status, 404);
  assert.equal(host.requests.length, asked, 'a refused address asks the picture host nothing');
});

test('the app recognises the placeholder by the size the server gives it', async (t) => {
  const { host, address, get } = await service(t);
  host.answer = (_req, res) => send(res, Buffer.from(''), {}, 404);
  const [, width, height] = /<svg [^>]*?width="(\d+)" height="(\d+)"/.exec((await get(address())).body.toString());
  const source = await readFile(new URL('../src/components.tsx', import.meta.url), 'utf8');
  assert.match(source, new RegExp(`STAND_IN = \\{ width: ${width}, height: ${height} \\}`));
});
