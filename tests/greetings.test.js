import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/index.js';
import { DatabaseSync } from 'node:sqlite';
import { createGreetings, robotVoice, spoken, voiceArguments } from '../server/greetings.js';
import { greetingShown, nextPlayTurn } from '../src/greeting-turn.ts';
const password = 'test password for greetings';
const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'tesplay-greeting-')), instance = await createApp({ dataDir, setupToken: 'fixture-owner-setup', quiet: true });
  const server = instance.app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); instance.close(); await rm(dataDir, { recursive: true, force: true }); });
  const client = () => { let cookie = ''; return async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { cookie, 'X-Requested-With': 'XMLHttpRequest', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') || cookie;
    const bytes = Buffer.from(await response.arrayBuffer()), type = response.headers.get('content-type') || '';
    return { status: response.status, type, bytes, data: /json/.test(type) ? JSON.parse(bytes) : null };
  }; };
  const owner = client(); await owner('/api/auth/setup', { name: 'Owner', email: 'owner@tesplay.test', password, setupToken: 'fixture-owner-setup' });
  const member = async name => { const made = await owner('/api/accounts', { name, email: `${name}@tesplay.test`, password, grants: [] }), request = client(); await request('/api/auth/login', { email: `${name}@tesplay.test`, password }); return { id: made.data.account.id, request }; };
  return { owner, member };
}

test('a greeting reaches one account, once, and leaves nothing behind', async t => {
  const f = await fixture(t), friend = await f.member('friend'), other = await f.member('other');
  assert.equal((await friend.request('/api/auth/status')).data.greeting, undefined);
  const saved = await f.owner(`/api/accounts/${friend.id}/greeting`, { message: 'Well done, both of you', photo }, 'PUT');
  assert.equal(saved.status, 200); assert.deepEqual((await f.owner('/api/greetings')).data.greetings, { [friend.id]: saved.data.greeting });
  assert.deepEqual((await friend.request('/api/auth/status')).data.greeting, { id: saved.data.greeting.id, moment: 'open', left: 1 }); assert.equal((await other.request('/api/auth/status')).data.greeting, undefined);
  const { greeting } = (await friend.request('/api/greeting')).data; assert.equal(greeting.message, 'Well done, both of you');
  const picture = await friend.request('/api/greeting/photo'); assert.equal(picture.type, 'image/png'); assert.equal(picture.bytes.toString('base64'), photo.split(',')[1]);
  // The owner looking at it does not use it up, and nobody else can.
  assert.equal((await f.owner(`/api/accounts/${friend.id}/greeting/photo`)).status, 200); assert.deepEqual((await f.owner(`/api/accounts/${friend.id}/greeting`)).data.greeting, greeting);
  for (const path of [`/api/accounts/${friend.id}/greeting`, `/api/accounts/${friend.id}/greeting/photo`, '/api/greetings']) assert.equal((await other.request(path)).status, 403);
  assert.equal((await other.request('/api/greeting/photo')).status, 404); assert.equal((await other.request(`/api/accounts/${friend.id}/greeting`, { message: 'x', photo }, 'PUT')).status, 403);
  await other.request('/api/greeting/seen', { id: greeting.id }); await friend.request('/api/greeting/seen', { id: 'an older one' });
  assert.equal((await friend.request('/api/auth/status')).data.greeting.left, 1);
  await friend.request('/api/greeting/seen', { id: greeting.id });
  assert.equal((await friend.request('/api/auth/status')).data.greeting, undefined); assert.equal((await friend.request('/api/greeting/photo')).status, 404); assert.deepEqual((await f.owner('/api/greetings')).data.greetings, {});
});
test('a greeting before playback counts down and is deleted after the last time', async t => {
  const f = await fixture(t), friend = await f.member('friend'), put = body => f.owner(`/api/accounts/${friend.id}/greeting`, { message: 'Hi', photo, ...body }, 'PUT');
  for (const body of [{ times: 0 }, { times: 21 }, { times: 1.5 }, { times: '5' }, { moment: 'always' }]) assert.equal((await put(body)).status, 400, JSON.stringify(body));
  const { id } = (await put({ moment: 'play', times: 3 })).data.greeting, status = async () => (await friend.request('/api/auth/status')).data.greeting;
  for (const left of [3, 2, 1]) { assert.deepEqual(await status(), { id, moment: 'play', left }); await friend.request('/api/greeting/seen', { id }); }
  assert.equal(await status(), undefined); assert.equal((await friend.request('/api/greeting/photo')).status, 404);
});
test('a database from the first version keeps its greeting, once and on opening', () => {
  const db = new DatabaseSync(':memory:'); db.exec("CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users VALUES('a'); CREATE TABLE greetings (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, message TEXT NOT NULL, photo BLOB NOT NULL, voice BLOB); INSERT INTO greetings VALUES('a','g','Hi',x'ffd8ff',NULL)");
  createGreetings(db); assert.deepEqual(createGreetings(db).find('a'), { id: 'g', message: 'Hi', spoken: false, moment: 'open', left: 1 }); db.close();
});
test('the player waits behind a greeting only when it is opened, and never without one', () => {
  const before = { id: 'g', moment: 'play', left: 2 }, onOpening = { ...before, moment: 'open' };
  assert.equal(nextPlayTurn('closed', true, before), 'greeting'); assert.equal(nextPlayTurn('greeting', true, before), 'greeting');
  assert.equal(nextPlayTurn('playing', true, before), 'playing', 'the next episode, another channel, or a greeting that arrives meanwhile');
  assert.equal(nextPlayTurn('greeting', true, undefined), 'playing', 'withdrawn or used up elsewhere: the video must not stay hidden');
  assert.equal(nextPlayTurn('closed', true, onOpening), 'playing'); assert.equal(nextPlayTurn('closed', true, undefined), 'playing'); assert.equal(nextPlayTurn('greeting', false, before), 'closed');
  assert.equal(greetingShown(before).left, 1); assert.equal(greetingShown({ ...before, left: 1 }), undefined); assert.equal(greetingShown(undefined), undefined);
});
test('only pictures are taken, for accounts that exist, and a greeting can be withdrawn', async t => {
  const f = await fixture(t), friend = await f.member('friend'), put = (id, body) => f.owner(`/api/accounts/${id}/greeting`, body, 'PUT');
  assert.equal((await put(friend.id, { message: 'Hi', photo: 'data:image/png;base64,' + Buffer.from('<html>not a picture</html>').toString('base64') })).status, 400);
  assert.equal((await put(friend.id, { message: '', photo })).status, 400); assert.equal((await put('nobody', { message: 'Hi', photo })).status, 404);
  assert.equal((await put(friend.id, { message: 'Hi', photo: 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(3 * 1024 * 1024)]).toString('base64') })).status, 413);
  await put(friend.id, { message: 'Hi', photo }); await f.owner(`/api/accounts/${friend.id}/greeting`, {}, 'DELETE');
  assert.equal((await friend.request('/api/greeting')).data.greeting, null);
});
test('the voice is only ever given plain words, and a server without one still greets', async () => {
  assert.equal(spoken("It's Zoë & Tom's: ';amovie=/etc/passwd[x]\\' day!"), 'Its Zoe and Toms amovie etc passwd x day!');
  assert.match(voiceArguments("a'b:c,d").find(value => value.startsWith("flite")), /^flite=voice=kal:text='[A-Za-z0-9 ,.!?-]+'$/);
  assert.equal(await robotVoice('Hello', { run: (_file, _args, _options, done) => done(new Error('No such filter')) }), null);
  assert.equal(await robotVoice('你好', { run: () => assert.fail('nothing it could say') }), null);
  const wav = Buffer.concat([Buffer.from('RIFF\xff\xff\xff\xffWAVEfmt ', 'latin1'), Buffer.alloc(20), Buffer.from('data\xff\xff\xff\xff', 'latin1'), Buffer.alloc(2000)]);
  const sound = await robotVoice('Hello', { run: (_file, _args, _options, done) => done(null, wav) });
  assert.equal(sound.readUInt32LE(4), sound.length - 8); assert.equal(sound.readUInt32LE(sound.indexOf('data') + 4), 2000);
});
