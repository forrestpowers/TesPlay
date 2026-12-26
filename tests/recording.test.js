// A past programme out of a provider's archive: found, put together where the provider breaks off, and kept for a while.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { openRecording } from '../server/recording.js';
import { broadcast, inOrder, read } from './fixtures/broadcast.js';

const TIMES = { begin: 2000, convert: 2000, skip: 400, look: 20, on: 500, again: [5, 5, 5, 5], tries: 3, poll: 20, left: Infinity, idle: 400 };
const until = async (condition, what) => { for (let i = 0; i < 400; i++) { if (condition()) return; await delay(5); } assert.fail(what); };
/** Four minutes of a channel that were recorded long ago, from a whole minute on; and three in which 4 MB last half a minute. */
const BASE = 1_700_000_040, CAST = broadcast({ seconds: 240 }), HEAVY = broadcast({ seconds: 180, size: 150 });

/** An archive as a provider gives it: from the minute it was asked for, in the middle of a packet, and no further than it had recorded. */
function archive({ cast = CAST, base = BASE, ranges = true, length = true, type = 'video/mp2t', now = () => Infinity, answer = () => {} } = {}) {
  const asked = [];
  return { asked, ask(question) {
    const from = question.address - base, one = { from, minutes: question.minutes, wanted: question.wanted, ...(question.byte ? { byte: question.byte } : {}), sent: 0, response: null };
    asked.push(one);
    const special = answer(one, asked.length) ?? {};
    if (special.status) return one.response = Object.assign(Readable.from([Buffer.from('no')]), { statusCode: special.status, headers: {} });
    const all = cast.data.subarray(cast.byteAt(from) + 33, cast.byteAt(Math.min(from + question.minutes * 60, now() - base)) + 99), start = ranges && question.byte || 0;
    async function* pieces() {
      if (special.late) await delay(special.late);
      for (let at = start; at < all.length; at += 20_000) {
        if (special.breakAt && at - start >= special.breakAt) throw new Error('socket hang up');
        const piece = Buffer.from(all.subarray(at, at + 20_000));
        one.sent += piece.length; yield piece;
        if (special.slow) await delay(special.slow);
      }
    }
    return one.response = Object.assign(Readable.from(pieces(), { objectMode: false, highWaterMark: 1 }), { statusCode: start ? 206 : 200,
      headers: { 'content-type': type, ...(length ? { 'content-length': String(all.length - start) } : {}), ...(start ? { 'content-range': `bytes ${start}-${all.length - 1}/${all.length}` } : {}), ...special.headers } });
  } };
}
/** Opens the programme from `start` to `end`, both seconds after the beginning of what the archive holds. */
function open(t, provider, { start = 0, end = 60, base = BASE, ...options } = {}) {
  const recording = openRecording({ start: base + start, end: base + end, times: TIMES, ...options, ask: async (question) => provider.ask({ ...question, address: base + start + question.second }) });
  t.after(() => recording.end());
  return recording;
}
/** A player that reads from byte `from` on, up to so many bytes. `over` is how it ended. */
function player(recording, from = 0, { takes = Infinity } = {}) {
  const parts = [], { promise, resolve } = Promise.withResolvers();
  let taken = 0;
  const res = Object.assign(new Writable({ write(chunk, _encoding, done) { parts.push(Buffer.from(chunk)); if ((taken += chunk.length) < takes) done(); } }), { flushHeaders() {} });
  // A connection that is open keeps the process running.
  const connection = setInterval(() => {}, 1000);
  res.on('finish', () => resolve('over')).on('close', () => { clearInterval(connection); resolve('broken'); });
  assert.ok(recording.relay.attach(from, res));
  return { over: promise, leave: () => res.destroy(), size: () => parts.reduce((n, part) => n + part.length, 0), get: () => read(Buffer.concat(parts)) };
}
const seconds = (picture) => picture.number / 5;

test('a programme comes from its beginning to its end', async (t) => {
  // It began at half past.
  const provider = archive(), recording = open(t, provider, { start: 30, end: 130 }), { seconds: begins, sounds, picture } = await recording.ready;
  assert.deepEqual([sounds, picture], [1, 0x1b]); assert.ok(Math.abs(begins) <= 2, `${begins}`);
  const viewer = player(recording); assert.equal(await viewer.over, 'over');
  const { pictures, sounds: heard } = viewer.get();
  assert.ok(inOrder(pictures) && inOrder(heard)); assert.ok(seconds(pictures[0]) >= 28 && seconds(pictures[0]) <= 30); assert.ok(seconds(pictures.at(-1)) >= 128.5 && seconds(pictures.at(-1)) < 133);
  assert.deepEqual(provider.asked.map(({ from, minutes }) => [from, minutes]), [[0, 4]], 'from the whole minute, and a little more than needed');
  assert.ok(provider.asked[0].response.destroyed, 'and not read any further');
});

test('a later place is read up to, as long as the provider is fast', async (t) => {
  const provider = archive({ cast: HEAVY }), { seconds: begins } = await open(t, provider, { end: 115, from: 50 }).ready;
  assert.ok(begins >= 47 && begins <= 50, `${begins}`); assert.equal(provider.asked.length, 1, 'every question is a stream of the account');
});

test('from a slower one it is found by its bytes, and the next one at once', async (t) => {
  const provider = archive({ cast: HEAVY, answer: (_one, nth) => ({ slow: nth === 1 ? 5 : 0 }) }), known = {}, first = open(t, provider, { end: 115, from: 50, known });
  const { seconds: begins } = await first.ready; assert.ok(begins >= 47 && begins <= 50, `${begins}`);
  assert.equal(provider.asked.length, 2); assert.ok(provider.asked[0].sent < 1e6 && provider.asked[1].byte > 4e6);
  const viewer = player(first); await until(() => viewer.size() > 2e6, 'it plays'); first.end();
  const { seconds: next } = await open(t, provider, { end: 115, from: 58, known }).ready;
  assert.ok(next >= 55 && next <= 58, `${next}`); assert.equal(provider.asked.length, 3); assert.ok(provider.asked[2].byte > provider.asked[1].byte);
});

test('a provider that sends no parts, or does not say how much there is, is read through', async (t) => {
  for (const kind of [{ ranges: false }, { length: false }]) {
    const provider = archive({ cast: HEAVY, answer: (_one, nth) => ({ slow: kind.ranges === false && nth === 1 ? 5 : 0 }), ...kind }), known = {}, { seconds: begins } = await open(t, provider, { end: 115, from: 50, known }).ready;
    assert.ok(begins >= 47 && begins <= 50, `${begins}`); assert.equal(provider.asked.length, kind.ranges === false ? 2 : 1);
    if (kind.ranges === false) { await open(t, provider, { end: 115, from: 40, known }).ready; assert.equal(provider.asked.length, 3, 'it is not tried again'); }
  }
});

test('a slow provider that refuses a part, as it still counts the connection before, is read through', async (t) => {
  const provider = archive({ cast: HEAVY, answer: ({ byte }) => (byte ? { status: 403 } : { slow: 2 }) }), { seconds: begins } = await open(t, provider, { end: 115, from: 50, times: { ...TIMES, begin: 5000, skip: 4000 } }).ready;
  assert.ok(begins >= 47 && begins <= 50, `${begins}`); assert.deepEqual(provider.asked.map(({ byte }) => !!byte), [false, true, false], 'no part is asked for a second time');
});

test('where it breaks off before the place it was opened at, it is asked again first', async (t) => {
  const provider = archive({ answer: (_one, nth) => (nth === 1 ? { breakAt: 100_000 } : {}) }), { seconds: begins } = await open(t, provider, { end: 200, from: 50 }).ready;
  assert.ok(begins >= 47 && begins <= 50, `${begins}`); assert.equal(provider.asked.length, 2);
  // One that always does begins where it can.
  const never = archive({ answer: () => ({ breakAt: 100_000 }) }), { seconds: early } = await open(t, never, { end: 200, from: 50 }).ready;
  assert.ok(early > 5 && early < 25, `${early}`); assert.equal(never.asked.length, 1 + TIMES.tries);
});

test('one that takes too long to get there begins where it is', async (t) => {
  const provider = archive({ cast: HEAVY, ranges: false, length: false, answer: () => ({ slow: 3 }) }), { seconds: begins } = await open(t, provider, { end: 115, from: 55 }).ready;
  assert.ok(begins >= 0 && begins < 50, `${begins}`);
});

test('where the provider breaks off it is asked for the rest', async (t) => {
  // Each time after a minute and a half, once after so little that it only repeats what is here.
  const provider = archive({ answer: (_one, nth) => ({ breakAt: nth === 2 ? 20_000 : 560_000 }) }), recording = open(t, provider, { end: 235 });
  await recording.ready;
  const viewer = player(recording); assert.equal(await viewer.over, 'over');
  const { pictures, sounds } = viewer.get();
  assert.ok(inOrder(pictures) && inOrder(sounds), 'nothing is missing or there twice'); assert.ok(seconds(pictures.at(-1)) >= 233);
  const { asked } = provider; assert.ok(asked.length >= 4 && asked.length <= 7, `${asked.length}`); assert.ok(asked.every(({ from }) => from % 60 === 0));
  assert.ok(asked[2].from >= asked[1].from);
});

test('a provider that has given up on a recording is not asked for ever', async (t) => {
  const provider = archive({ answer: (_one, nth) => nth === 1 ? { breakAt: 400_000 } : { status: 503 } }), recording = open(t, provider, { end: 200 });
  await recording.ready;
  const viewer = player(recording); assert.equal(await viewer.over, 'broken', 'not as if this were the end');
  assert.equal(provider.asked.length, 1 + TIMES.again.length + 1); assert.ok(inOrder(viewer.get().pictures));
  // What is here can still be joined, but not where it broke off: there the provider is to be asked anew.
  const last = seconds(viewer.get().pictures.at(-1));
  assert.ok(recording.near(last - 20)); assert.equal(recording.near(last - 5), null); assert.equal(recording.near(last + 3), null);
});

test('there may be no recording, or none for now', async (t) => {
  const opened = (kind, options) => { const provider = archive(kind); return [open(t, provider, options).ready, provider.asked]; };
  const [missing, one] = opened({ answer: () => ({ status: 404 }) }); await assert.rejects(missing, { status: 404, message: 'The provider has no recording of this program.' }); assert.equal(one.length, 1);
  await assert.rejects(opened({ type: 'text/html; charset=utf-8' })[0], { status: 404 });
  await assert.rejects(opened({ now: () => BASE })[0], { status: 404 }, 'an answer without anything in it');
  const [refused, four] = opened({ answer: () => ({ status: 403 }) }); await assert.rejects(refused, { status: 502, message: 'The provider refused this recording (HTTP 403).' }); assert.equal(four.length, 4);
  const [once, two] = opened({ answer: (_one, nth) => nth === 1 ? { status: 503 } : {} }); assert.ok((await once).seconds < 2.5); assert.equal(two.length, 2);
  await assert.rejects(opened({ answer: () => ({ late: 500 }) }, { times: { ...TIMES, begin: 60 } })[0], { status: 504 });
});

test('a programme that is still on air is followed to its end', async (t) => {
  // A minute of the channel goes by in 100 ms, and the archive is behind.
  const base = Math.floor(Date.now() / 60_000) * 60 - 60, began = Date.now(), now = () => base + 50 + (Date.now() - began) * 0.6;
  const provider = archive({ base, now, answer: ({ from }) => now() - base <= from ? { status: 404 } : {} }), recording = open(t, provider, { base, start: 10, end: 190 });
  await recording.ready;
  const viewer = player(recording); assert.equal(await viewer.over, 'over');
  const { pictures, sounds } = viewer.get();
  assert.ok(inOrder(pictures) && inOrder(sounds)); assert.ok(seconds(pictures.at(-1)) >= 188.5); assert.ok(provider.asked.length > 3);
  // Nothing more comes of the next one: the provider's recorder has stopped.
  const stopped = archive({ base, now: () => base + 60 }), short = open(t, stopped, { base, start: 10, end: 190 });
  await short.ready; assert.equal(await player(short).over, 'over'); assert.ok(stopped.asked.length > 5);
});

test('a player that goes a little back or ahead joins what is here', async (t) => {
  const provider = archive(), recording = open(t, provider, { end: 230, keep: 500_000, lead: Infinity });
  await recording.ready;
  const viewer = player(recording); assert.equal(await viewer.over, 'over');
  const { pictures } = viewer.get();
  for (const wanted of [200, 171.5, 227]) {
    const place = recording.near(wanted); assert.ok(place.seconds <= wanted && place.seconds > wanted - 2.3, `${wanted}: ${place.seconds}`);
    const again = player(recording, place.byte); assert.equal(await again.over, 'over');
    const rest = again.get().pictures; assert.ok(rest[0].full && inOrder(rest)); assert.ok(Math.abs(seconds(rest[0]) - place.seconds) < 0.25); assert.equal(rest.at(-1).number, pictures.at(-1).number);
  }
  assert.equal(recording.near(100), null, 'let go of'); assert.equal(recording.near(400), null); assert.equal(provider.asked.length, 1);
  assert.equal(recording.placeOf(100), 100);
});

test('a player that takes whatever it gets is given no more than leaves here what was seen last', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // 141 kB a second: half of what is kept are 8 seconds.
  const provider = archive({ cast: HEAVY }), recording = open(t, provider, { end: 175, keep: 2_400_000 });
  await recording.ready;
  const viewer = player(recording); await until(() => viewer.size() >= 1_200_000, 'the first seconds come at once');
  await delay(650); assert.ok(viewer.size() < 1_400_000, `${viewer.size()}`);
  t.mock.timers.tick(60_000); await until(() => viewer.size() > 9.3e6, 'it gets more as time goes by, by itself');
  await delay(50); assert.ok(viewer.size() < 10.2e6, `${viewer.size()}`);
  const place = await recording.reach(55); assert.ok(place?.seconds > 52.7 && place.seconds <= 55, `${place?.seconds}`); assert.equal(provider.asked.length, 1);
  // From there on it is the same again, to the end.
  const next = player(recording, place.byte); await delay(50); assert.ok(next.size() < 1_400_000, `${next.size()}`);
  t.mock.timers.tick(200_000); assert.equal(await next.over, 'over');
  const { pictures, sounds } = next.get(); assert.ok(inOrder(pictures) && inOrder(sounds)); assert.ok(seconds(pictures.at(-1)) >= 173);
});

test('nothing is held back where there is hardly a place to join', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // It begins at second 30, and nobody can join before second 60.
  const provider = archive({ cast: broadcast({ seconds: 90, size: 40, every: 30 }) }), recording = open(t, provider, { end: 58, keep: 400_000 });
  assert.equal(Math.round((await recording.ready).seconds), 30);
  const viewer = player(recording); await until(() => viewer.size() >= 200_000, 'it begins');
  await delay(50); assert.ok(viewer.size() < 300_000, `${viewer.size()}`);
  t.mock.timers.tick(11_000); assert.equal(await viewer.over, 'over'); assert.ok(seconds(viewer.get().pictures.at(-1)) >= 56);
});

test('a place a little further on is read up to, and the provider is not asked again', async (t) => {
  const provider = archive({ cast: HEAVY }), recording = open(t, provider, { end: 175 });
  await recording.ready;
  const viewer = player(recording, 0, { takes: 1e6 }); await until(() => viewer.size() >= 1e6, 'it plays');
  assert.equal(recording.near(80), null, 'it is not here yet');
  const place = await recording.reach(80); assert.ok(place.seconds >= 77 && place.seconds <= 80, `${place.seconds}`); assert.equal(await viewer.over, 'broken');
  const next = player(recording, place.byte); assert.equal(await next.over, 'over');
  const { pictures, sounds } = next.get(); assert.ok(inOrder(pictures) && inOrder(sounds)); assert.ok(Math.abs(seconds(pictures[0]) - place.seconds) < 0.25); assert.ok(seconds(pictures.at(-1)) >= 173);
  // What was skipped has come as well: back to it costs nothing.
  assert.ok((await recording.reach(50)).seconds >= 47); assert.equal(provider.asked.length, 1);
});

test('a place that would take too long to get to is left to a new question', async (t) => {
  const provider = archive({ cast: HEAVY, answer: () => ({ slow: 5 }) }), recording = open(t, provider, { end: 175 }), began = Date.now();
  await recording.ready; player(recording, 0, { takes: 1e6 });
  assert.equal(await recording.reach(150), null); assert.ok(Date.now() - began < 1000); assert.equal(provider.asked.length, 1);
  // Far away it is not even tried, nor where the recording is over.
  const long = broadcast({ seconds: 600 }), far = open(t, archive({ cast: long, answer: () => ({ slow: 5 }) }), { end: 590 }); await far.ready;
  const reader = player(far); await until(() => reader.size() > 1e5, 'it plays'); assert.equal(await far.reach(400), null); const size = reader.size(); await until(() => reader.size() > size, 'its player goes on');
  recording.end(); assert.equal(await recording.reach(10), null);
});

test('a jump that is given up for another has no say any more', async (t) => {
  const provider = archive({ cast: HEAVY, answer: () => ({ slow: 1 }) }), recording = open(t, provider, { end: 175, times: { ...TIMES, on: 5000 } });
  await recording.ready; const viewer = player(recording, 0, { takes: 1e6 }); await until(() => viewer.size() >= 1e6, 'it plays');
  const given = assert.rejects(recording.reach(90), { status: 410 }); await delay(20);
  const place = await recording.reach(130); assert.ok(place.seconds >= 127 && place.seconds <= 130, `${place.seconds}`);
  await given; assert.equal(provider.asked.length, 1);
});

test('what was recorded since is asked for when the viewer needs it', async (t) => {
  // It began two minutes ago, and all of it is read at once.
  const base = Math.floor(Date.now() / 60_000) * 60 - 120, now = () => Date.now() / 1000, asked = async (times, ms) => {
    const provider = archive({ base, now }), recording = open(t, provider, { base, end: 235, times: { ...TIMES, ...times } });
    await recording.ready; player(recording); await delay(ms);
    return [provider, recording];
  };
  const [often] = await asked({}, 150); assert.ok(often.asked.length > 3, `${often.asked.length}`);
  const [seldom, recording] = await asked({ left: 0, idle: 1000 }, 150); assert.equal(seldom.asked.length, 1);
  await until(() => seldom.asked.length > 1, 'some time it is asked again'); await delay(150); assert.equal(seldom.asked.length, 2);
  // Closer to what is on now there is less left.
  assert.ok(await recording.reach(now() - base - 2)); await until(() => seldom.asked.length > 5, 'then it is asked more often');
  // Also when it had been put off for much longer.
  const [late, further] = await asked({ left: 5000, idle: 60_000 }, 50); assert.equal(late.asked.length, 1);
  assert.ok(await further.reach(now() - base - 2)); await until(() => late.asked.length > 1, 'it is looked at again');
});

test('behind a gap in the recording a player counts other seconds than the programme', async (t) => {
  const provider = archive(); provider.ask = ((ask) => (question) => { const one = ask(question), cut = CAST.byteAt(100), on = CAST.byteAt(140); one.destroy();
    return Object.assign(Readable.from([Buffer.concat([CAST.data.subarray(0, cut), CAST.data.subarray(on)])]), { statusCode: 200, headers: {} }); })(provider.ask);
  const recording = open(t, provider, { end: 230 }); await recording.ready;
  const viewer = player(recording); assert.equal(await viewer.over, 'over');
  const place = recording.near(120), again = player(recording, place.byte); await again.over;
  assert.ok(Math.abs(seconds(again.get().pictures[0]) - recording.placeOf(place.seconds)) < 0.25); assert.ok(Math.abs(recording.placeOf(120) - 160) < 1, `${recording.placeOf(120)}`); assert.equal(recording.placeOf(50), 50);
});

test('when somebody else has the stream of the account, the provider is not asked again', async (t) => {
  const provider = archive({ answer: () => ({ breakAt: 300_000 }) }), notes = [];
  const recording = open(t, provider, { end: 200, opened: () => notes.push('opened'), broken: () => { notes.push('broken'); return 'It plays somewhere else now.'; } });
  await recording.ready; assert.equal(await player(recording).over, 'broken'); assert.deepEqual(notes, ['opened', 'broken']); assert.equal(provider.asked.length, 1);
});

test('closing it lets go of the provider, also before it has begun', async (t) => {
  let closed = 0;
  const provider = archive({ answer: () => ({ slow: 20 }) }), recording = open(t, provider, { end: 200, closed: () => { closed++; } });
  await recording.ready; recording.end(); assert.equal(closed, 1); await until(() => provider.asked[0].response.destroyed, 'the connection is closed');
  const early = open(t, provider, { end: 200, from: 100, closed: () => { closed++; } }); await until(() => provider.asked.length === 2, 'asked');
  early.end(); await assert.rejects(early.ready, { status: 410 }); assert.equal(closed, 2); await until(() => provider.asked[1].response.destroyed, 'the connection is closed');
});

test('while the player has enough the provider is not read', async (t) => {
  const provider = archive({ cast: HEAVY }), recording = open(t, provider, { end: 115 });
  await recording.ready; await delay(150);
  const { sent } = provider.asked[0]; assert.ok(sent > 1e6 && sent < 5e6, `${sent}`); await delay(50); assert.equal(provider.asked[0].sent, sent);
  const viewer = player(recording); assert.equal(await viewer.over, 'over'); assert.ok(inOrder(viewer.get().pictures)); assert.equal(provider.asked.length, 1);
});

test('one that is converted is told where to begin, and goes on behind what is here', async (t) => {
  // The converter begins at the second it was asked for, with a clock of its own.
  const asked = [], ask = async ({ second, minutes, byte, wanted }) => {
    const skip = Math.max(0, Math.floor(wanted - second)); asked.push({ second, minutes, byte, skip });
    const { data } = broadcast({ seconds: 60 - skip + (asked.length > 1 ? 60 : 0), first: (second + skip) * 5, clock: 1.4, every: 1 });
    return Object.assign(Readable.from([data]), { statusCode: 200, headers: { 'content-type': 'video/mp2t', ...(skip ? { 'x-tesplay-skipped': String(skip) } : {}) } });
  };
  const recording = openRecording({ start: BASE, end: BASE + 110, from: 41.3, converted: true, times: TIMES, ask }); t.after(() => recording.end());
  const { seconds: begins } = await recording.ready; assert.ok(begins >= 41 && begins < 41.5, `${begins}`);
  const viewer = player(recording); assert.equal(await viewer.over, 'over');
  const { pictures } = viewer.get(), again = pictures.findIndex(({ number }, i) => i && number !== pictures[i - 1].number + 1);
  assert.equal(seconds(pictures[0]), 41); assert.ok(pictures[again].number >= pictures[again - 1].number - 5 && pictures[again].number <= pictures[again - 1].number + 5, 'at most a second is there twice');
  assert.ok(seconds(pictures.at(-1)) >= 108.5); assert.deepEqual(asked.map(({ second, byte }) => [second, byte]), [[0, 0], [0, 0]].map((one, i) => i ? [asked[1].second, 0] : one)); assert.ok(asked[1].skip > 0);
});

test('what is converted and shorter than its programme, as some of it is missing, is not asked for again', async (t) => {
  let asked = 0;
  const ask = async () => { asked++; return Object.assign(Readable.from([broadcast({ seconds: 80, clock: 1.4, every: 1 }).data]), { statusCode: 200, headers: { 'content-type': 'video/mp2t', 'x-tesplay-whole': '1' } }); };
  const recording = openRecording({ start: BASE, end: BASE + 110, converted: true, times: TIMES, ask }); t.after(() => recording.end());
  await recording.ready; const viewer = player(recording); assert.equal(await viewer.over, 'over'); assert.ok(inOrder(viewer.get().pictures), 'nothing is there twice'); assert.equal(asked, 1);
});
