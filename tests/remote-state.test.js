import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import express from 'express';
import { registerRemoteRoutes } from '../server/remote.js';
import { validateMediaItem } from '../server/security.js';
import ts from 'typescript';
const code = ts.transpileModule(readFileSync(new URL('../src/remote-state.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { remoteReportInterval } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const remoteServer = readFileSync(new URL('../server/remote.js', import.meta.url), 'utf8');

test('the screen reports every second only while a paired phone follows something playing', () => {
  assert.equal(remoteReportInterval(true, true), 1000);
});

test('an idle or unpaired screen reports slowly, yet often enough to stay shown as online', () => {
  // The server calls a screen offline once its last report is this old.
  const offlineAfter = Number(/stateUpdatedAt\s*<\s*(\d+)/.exec(remoteServer)?.[1]);
  assert.ok(offlineAfter > 0, 'the offline limit is still in server/remote.js');
  for (const [playerOpen, paired] of [[false, false], [false, true], [true, false]]) {
    const wait = remoteReportInterval(playerOpen, paired);
    assert.ok(wait > 1000, 'slower than once a second');
    // Two reports in a row may be lost before the phone would see the screen as offline.
    assert.ok(wait * 3 <= offlineAfter, `${wait} ms leaves room for two lost reports`);
  }
});

/** A server with one screen, for its own browser and its phone alike. */
async function screenWithPhone(t) {
  const app = express(), screen = { id: 'room', user_id: 'u', profile_id: 'p', host_session_id: 's', joined: 1 };
  app.use(express.json(), (req, _res, next) => { req.user = { id: 'u' }; req.session = { id: 's' }; req.cookies = {}; next(); });
  const remote = registerRemoteRoutes(app, { getProfileId: () => 'p', requireAuth: (_req, _res, next) => next(), validateRemoteItem: (req) => validateMediaItem(req.body.item),
    store: { screenById: () => screen, screenHasRemote: () => true, getSession: () => ({ session: { profileId: 'p' } }) } });
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await new Promise((ready) => server.once('listening', ready));
  const base = `http://127.0.0.1:${server.address().port}/api/remote`, abort = new AbortController();
  t.after(async () => { abort.abort(); remote.close(); server.closeAllConnections(); await new Promise((closed) => server.close(closed)); });
  const reader = (await fetch(`${base}/events?roomId=room`, { signal: abort.signal })).body.getReader();
  let text = '';
  const told = async () => { for (;;) { const found = /^data: (\{"command".*)\n\n/m.exec(text); if (found) { text = text.slice(found.index + found[0].length); return JSON.parse(found[1]); } text += Buffer.from((await reader.read()).value).toString(); } };
  const send = async (path, body) => (await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ roomId: 'room', ...body }) })).status;
  return { send, told, state: async () => (await (await fetch(`${base}/state?roomId=room`)).json()).state };
}
const past = { id: 'catchup:12:1766260800:1766264400', type: 'video', title: 'Evening film', subtitle: 'Seven HD', source: 'My TV', connectionId: 'c1' };

test('a phone can have a title begin at 0:00 on the screen', async (t) => {
  const { send, told } = await screenWithPhone(t), load = (more) => send('/command', { command: 'load', item: past, ...more });
  assert.equal(await load({ startOver: true }), 200); assert.deepEqual(await told(), { command: 'load', item: past, startOver: true });
  for (const more of [{}, { startOver: false }]) { assert.equal(await load(more), 200); assert.deepEqual(await told(), { command: 'load', item: past }); }
  assert.equal(await load({ startOver: 'yes' }), 400);
  assert.equal(await send('/command', { command: 'mute', value: 1, startOver: true }), 200); assert.deepEqual(await told(), { command: 'mute', value: 1 });
});

test('the phone is told which channel a past program was on', async (t) => {
  const { send, state } = await screenWithPhone(t);
  const said = { phase: 'playing', positionSeconds: 1, durationSeconds: 3600, seekableStartSeconds: 0, seekableEndSeconds: 3600, volume: 1, muted: false, isLive: false, needsAudioUnlock: false, fullscreen: false, subtitlesAvailable: false, subtitlesEnabled: false };
  assert.equal(await send('/state', { state: said, item: past }), 200); assert.equal((await state()).item.subtitle, 'Seven HD');
});
