import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from 'mediabunny';
import ts from 'typescript';

// Which full pictures one can begin with depends on the browser. This is Chrome or a relative of it.
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0.0.0 Safari/537.36' }, configurable: true });

const moduleUrl = (path, replacements = {}) => {
  let code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  for (const [name, url] of Object.entries(replacements)) code = code.replaceAll(`'${name}'`, `'${url}'`).replaceAll(`"${name}"`, `"${url}"`);
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
};
const load = () => import(moduleUrl('../src/film-beginnings.ts', { mediabunny: import.meta.resolve('mediabunny'), './types': moduleUrl('../src/types.ts') }) + `#${Math.random()}`);
const { filmPictures } = await load();
const VERIFY = { verifyKeyPackets: true };

/** A film's pictures as the engine gets them, the places that had nothing to begin with, and how many full pictures were looked at. */
async function film(t, name, goesOn = true) {
  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(readFileSync(new URL(`./fixtures/${name}.mkv`, import.meta.url))) }), track = await input.getPrimaryVideoTrack();
  t.after(() => input.dispose());
  const none = [], state = { looks: 0 }, judge = track.determinePacketType.bind(track);
  track.determinePacketType = (packet) => { state.looks++; return judge(packet); };
  const pictures = filmPictures((seconds) => { none.push(seconds); return goesOn ? Promise.resolve() : new Promise(() => {}); });
  return { sink: pictures(track), plain: new EncodedPacketSink(track), none, state };
}
const waits = (promise) => Promise.race([promise.then(() => 'answered'), new Promise((resolve) => setTimeout(resolve, 30, 'waits'))]);

test('a film that can be begun anywhere is read as before', async (t) => {
  const { sink, plain, none, state } = await film(t, 'begins-anywhere');
  for (const at of [0, 0.4, 5.5, 11.9]) assert.equal((await sink.getKeyPacket(at, VERIFY)).timestamp, Math.floor(at));
  assert.equal(state.looks, 4, 'one look for each place');
  const before = await sink.getKeyPacket(5.5, VERIFY); assert.equal((await sink.getNextKeyPacket(before, VERIFY)).timestamp, 6);
  assert.equal((await sink.getFirstKeyPacket(VERIFY)).timestamp, 0); assert.equal(await sink.getNextKeyPacket(await sink.getKeyPacket(11.5, VERIFY), VERIFY), null);
  for (const at of [0, 5.5]) assert.equal((await sink.getKeyPacket(at)).timestamp, (await plain.getKeyPacket(at)).timestamp);
  assert.deepEqual(none, []);
});

test('a film with nothing near to begin with is given up after three places', async (t) => {
  const { sink, none, state } = await film(t, 'begins-once', false);
  assert.equal(await waits(sink.getKeyPacket(9.5, VERIFY)), 'waits', 'while the film is opened anew'); assert.deepEqual(none, [9.5]); assert.equal(state.looks, 3);
  // Near its start the first picture is as good as in any film. For a skip the one after the place is asked for as well.
  const near = await film(t, 'begins-once', false), before = await near.sink.getKeyPacket(1.5, VERIFY);
  assert.equal(before.timestamp, 0); assert.equal(await near.sink.getNextKeyPacket(before, VERIFY), null); assert.deepEqual(near.none, []);
});

test('when nobody can convert it, the search goes on to the beginning', async (t) => {
  const { sink, plain, none } = await film(t, 'begins-once');
  assert.equal((await sink.getKeyPacket(9.5, VERIFY)).timestamp, 0); assert.deepEqual(none, [9.5]);
  assert.equal((await plain.getKeyPacket(9.5, VERIFY)).timestamp, 0, 'which is what the engine did by itself');
});

test('a film that does not even start with one is found out at its start', async (t) => {
  const { sink, plain, none } = await film(t, 'begins-once', false), late = await plain.getPacket(3.5);
  // As if it had been cut there.
  sink.getFirstPacket = async () => late;
  assert.equal(await waits(sink.getFirstKeyPacket(VERIFY)), 'waits'); assert.deepEqual(none, [late.timestamp]);
});

test('from where on a film has to be converted is remembered, and told once', async () => {
  const { cannotBegin, convertFrom } = await load(), one = { id: '1', type: 'movie', connectionId: 'c' }, two = { ...one, id: '2' };
  assert.equal(convertFrom(one), undefined);
  assert.equal(cannotBegin(one, 600), true); assert.equal(convertFrom(one), 1); assert.equal(convertFrom(two), undefined);
  assert.equal(cannotBegin(one, 30), false, 'it came as it is all the same: there is no transcoder now');
  assert.equal(cannotBegin(one, 0.4), true, 'not even at its start'); assert.equal(convertFrom(one), 0); assert.equal(cannotBegin(one, 900), false);
});
