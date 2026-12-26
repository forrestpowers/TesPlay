import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import ts from 'typescript';
import { createSponsorBlock, sponsorParts } from '../server/sponsorblock.js';
import { createApp } from '../server/index.js';

const id = 'eRsGyueVLvQ';
const mark = (start, end, more) => ({ category: 'sponsor', actionType: 'skip', segment: [start, end], UUID: 'x', videoDuration: 600.4, locked: 0, votes: 1, description: '', ...more });
const answer = (value, statusCode = 200) => Object.assign(Readable.from([Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))]), { statusCode, headers: {} });

test('of an answer about many videos, only the paid parts of this one are used', () => {
  const found = sponsorParts([
    { videoID: 'another-one', segments: [mark(1, 50)] },
    { videoID: id, segments: [mark(300, 360, { videoDuration: 0 }), mark(10.5, 40.25), mark(50, 52), mark(60, 90, { category: 'selfpromo' }), mark(60, 90, { actionType: 'mute' }), mark(90, 60), mark(-5, 20), mark('1', 20), mark(null, 20), { category: 'sponsor', actionType: 'skip' }, null] },
  ], id);
  assert.deepEqual(found, [{ start: 10.5, end: 40.25, duration: 600.4 }, { start: 300, end: 360 }]);
  assert.deepEqual(sponsorParts([{ videoID: 'another-one', segments: [mark(1, 50)] }], id), []);
  assert.deepEqual(sponsorParts([null, { videoID: id }], id), []);
  assert.throws(() => sponsorParts({ error: 'no' }, id));
});

test('SponsorBlock is not told which video it is, and is asked once an hour at most', async () => {
  let time = 1000; const asked = [];
  const sponsors = createSponsorBlock({ now: () => time, request: async (url, options) => { asked.push(url); assert.deepEqual(Object.keys(options.headers), ['Accept']); assert.deepEqual(options.allowedPrivateHosts, []); return answer([{ videoID: id, segments: [mark(10, 40)] }]); } });
  const [one, two] = await Promise.all([sponsors(id), sponsors(id)]);
  assert.deepEqual(one, [{ start: 10, end: 40, duration: 600.4 }]); assert.deepEqual(two, one); assert.equal(asked.length, 1);
  assert.equal(asked[0].pathname, `/api/skipSegments/${createHash('sha256').update(id).digest('hex').slice(0, 4)}`);
  assert.equal(asked[0].host, 'sponsor.ajay.app'); assert.ok(!asked[0].href.includes(id));
  assert.equal(asked[0].searchParams.get('categories'), '["sponsor"]');
  time += 59 * 60_000; await sponsors(id); assert.equal(asked.length, 1);
  time += 2 * 60_000; await sponsors(id); assert.equal(asked.length, 2);
});

test('a video without paid parts is remembered like the others, and a failure only briefly', async () => {
  let time = 1000, asked = 0; const answers = [answer('Not Found', 404), answer('Bad gateway', 502), answer('<html>'), answer([{ videoID: id, segments: [mark(10, 40)] }])];
  const sponsors = createSponsorBlock({ now: () => time, request: async () => { asked++; const next = answers.shift(); if (!next) throw new Error('offline'); return next; } });
  assert.deepEqual(await sponsors(id), []); assert.deepEqual(await sponsors(id), []); assert.equal(asked, 1);
  time += 61 * 60_000;
  await assert.rejects(sponsors(id), { status: 502, message: 'SponsorBlock did not answer.' });
  await assert.rejects(sponsors(id), { status: 502 }); assert.equal(asked, 2, 'not asked again at once');
  time += 21_000; await assert.rejects(sponsors(id), { status: 502 }); assert.equal(asked, 3);
  time += 21_000; assert.equal((await sponsors(id)).length, 1); assert.equal(asked, 4);
});

test('signed-in viewers can ask for the paid parts of a video, and switch skipping off for their account', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'tesplay-sponsors-')), asked = [];
  const sponsors = async (video) => { asked.push(video); if (video === 'aaaaaaaaaaa') throw Object.assign(new Error('SponsorBlock did not answer.'), { status: 502 }); return [{ start: 1, end: 9 }]; };
  const instance = await createApp({ dataDir, setupToken: 'fixture-owner-setup', quiet: true, providerDependencies: { innertube: null, sponsors } });
  const server = instance.app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); instance.close(); await rm(dataDir, { recursive: true, force: true }); });
  let cookie = '';
  const request = async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    cookie = response.headers.get('set-cookie')?.split(';')[0] || cookie;
    return [response.status, await response.json()];
  };
  assert.equal((await request(`/api/youtube/sponsors/${id}`))[0], 401);
  await request('/api/auth/setup', { name: 'Owner', email: 'owner@tesplay.test', password: 'owner password for sponsors', setupToken: 'fixture-owner-setup' });
  assert.deepEqual(await request(`/api/youtube/sponsors/${id}`), [200, { parts: [{ start: 1, end: 9 }] }]);
  assert.equal((await request('/api/youtube/sponsors/short'))[0], 400);
  assert.deepEqual(await request('/api/youtube/sponsors/aaaaaaaaaaa'), [502, { error: 'SponsorBlock did not answer.' }]);
  assert.deepEqual(asked, [id, 'aaaaaaaaaaa']);

  const saved = async () => (await request('/api/settings'))[1].preferences;
  assert.deepEqual(await saved(), { autoPlayNext: true }, 'on until switched off, which the page knows');
  await request('/api/settings', { preferences: { skipSponsors: false } }, 'PATCH');
  await request('/api/settings', { preferences: { hideYouTubeShorts: true } }, 'PATCH');
  assert.deepEqual(await saved(), { autoPlayNext: true, hideYouTubeShorts: true, skipSponsors: false });
  await request('/api/settings', { preferences: { skipSponsors: true } }, 'PATCH');
  assert.equal((await saved()).skipSponsors, true);
  for (const invalid of ['off', 1, null]) assert.equal((await request('/api/settings', { preferences: { skipSponsors: invalid } }, 'PATCH'))[0], 400, String(invalid));
});

const { followSponsors, partsOf } = await import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(readFileSync(new URL('../src/sponsor-parts.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText).toString('base64')}`);

test('marks that overlap are one part, and those made on another length of the video are left out', () => {
  const marked = [{ start: 10, end: 20, duration: 600 }, { start: 15, end: 40 }, { start: 40.3, end: 50, duration: 601 }, { start: 100, end: 160, duration: 540 }];
  assert.deepEqual(partsOf(marked, 600.9), [{ start: 10, end: 50 }]);
  assert.deepEqual(partsOf(marked, null), [{ start: 10, end: 50 }, { start: 100, end: 160 }], 'unknown length: all of them');
  assert.deepEqual(marked[0], { start: 10, end: 20, duration: 600 }, 'the marks themselves stay as they are');
});

test('a paid part is skipped when it is reached or jumped into, and left to play when the viewer goes back into it', () => {
  const follow = followSponsors([{ start: 10, end: 40 }, { start: 100, end: 130 }]);
  const told = (...positions) => positions.map(position => { const met = follow(position, 600); return met ? `${met.back ? 'back' : 'skip'} ${met.start}` : '-'; }).join(' ');
  assert.equal(told(9, 9.25, 9.5, 9.75, 9.9), '- - - - skip 10', 'as near to its beginning as a report every quarter of a second allows');
  assert.equal(told(39.98, 40.2, 41), '- - -', 'the jump may end a little early');
  assert.equal(told(31, 31.3, 39, 41), 'back 10 - - -', 'ten seconds back: it plays, to its end');
  assert.equal(told(31, 21, 11, 1, 5), 'back 10 - - - -', 'back past it');
  assert.equal(told(10), 'skip 10', 'and it is skipped when it comes again');
  assert.equal(told(40, 10, 9.8, 10.1, 25), '- back 10 - - -', '"Go back" plays it, even when the picture starts a little before');
  assert.equal(told(41, 115, 130), '- skip 100 -', 'jumped into the middle of the next one');
  assert.equal(told(200, 120), '- back 100');
  const failing = followSponsors([{ start: 10, end: 40 }]);
  assert.deepEqual([10, 12, 20, 35].map(position => !!failing(position, 600)), [true, false, false, false], 'a jump that does not get there is not tried without end');
  const first = followSponsors([{ start: 0, end: 15 }]);
  assert.equal(first(0, 600).back, false, 'one at the very beginning');
  assert.deepEqual([15, 300, 599.8].map(position => first(position, 600)), [null, null, null]);
  assert.equal(first(0, 600)?.back, false, '"Play again" after the end is a new start');
  first(300, 600); assert.equal(first(0, 600)?.back, true, 'from the middle it is the viewer\'s wish');
  const last = followSponsors([{ start: 500, end: 600 }]);
  assert.deepEqual([499.9, 599, 599.8, 500].map(position => last(position, 600)?.back), [false, undefined, undefined, true], '"Go back" after the end plays it');
});
