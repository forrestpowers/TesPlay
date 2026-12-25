import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createTitleFiles } from '../server/title-files.js';
import { readFilmOpening } from '../server/film-opening.js';
import { planTitleConversion } from '../server/providers.js';
import { mkv, mp4, RECORDS, track } from './fixtures/films.js';

const AVC = 'V_MPEG4/ISO/AVC', HEVC = 'V_MPEGH/ISO/HEVC', DEAD = () => new Promise(() => {});
const film = (video, record, sound = 'A_AAC') => mkv({ tracks: [track(1, video, { record }), track(2, sound)] }).bytes;
const plan = (probe) => planTitleConversion(probe, null);

/** The media service as far as titles need it, over a film in memory, writing down what happens in order. */
function fixture({ bytes, state = { up: true, excerpts: true }, probe = null, rows = new Map(), now, waitMs = 300 }) {
  const log = []; let reading = 0;
  const media = {
    log, bytes, state, probe,
    openFilm({ fromStart, failed }) {
      log.push(`read${fromStart ? ' from the start' : ''}`); reading++;
      let tellHeader, closed = false;
      const header = new Promise((resolve) => { tellHeader = resolve; }), shut = () => { if (!closed) { closed = true; reading--; log.push('closed'); } };
      const index = (async () => {
        const { starts, cues, rest } = await readFilmOpening(async (from) => ({ total: media.bytes.length, identity: 'same', close() {}, body: (async function* () { for (let at = from; at < media.bytes.length; at += 65536) { if (media.slow) await media.slow; yield media.bytes.subarray(at, at + 65536); } })() }), () => {}, { header: tellHeader });
        if (!fromStart) rest?.connection.close();
        return { starts, cues };
      })().catch(() => { failed(); return null; }).finally(() => { tellHeader(null); if (!fromStart) shut(); });
      return { header, index, close: async () => { shut(); } };
    },
    transcoderState: async () => { log.push('state?'); return media.state; },
    probeTitle: async () => { assert.equal(reading, 0, 'the reading here is over'); log.push('probe'); return media.probe; },
    keyframeBefore: async (_url, seconds) => { assert.equal(reading, 0); log.push('keyframe?'); return seconds - 1; },
  };
  const store = { readProviderCatalog: (id, name, fingerprint) => { const row = rows.get(`${id}/${name}`); return row?.fingerprint === fingerprint ? JSON.parse(row.value) : null; }, writeProviderCatalog: (id, name, fingerprint, value) => rows.set(`${id}/${name}`, { fingerprint, value: JSON.stringify(value) }), deleteProviderCatalog: (id, name) => rows.delete(`${id}/${name}`) };
  const titles = createTitleFiles({ media, store, waitMs, ...(now ? { now } : {}) });
  const title = (more) => ({ key: 'login:movie:7', connectionId: 1, fingerprint: 'login', name: 'title:movie:7', extension: 'mkv', duration: 600, url: 'http://203.0.113.9/movie/u/p/7.mkv', readable: true, failed() { log.push('failed'); titles.forget(this); }, ...more });
  const take = () => log.splice(0);
  return { media, titles, title, take, rows };
}

test('a film that plays as it is does not wait for the transcoder, whatever that is doing', async () => {
  for (const bytes of [film(AVC, RECORDS.h264), mp4()]) {
    const { media, titles, title } = fixture({ bytes });
    media.transcoderState = DEAD; media.probeTitle = DEAD;
    const { plan: chosen, opening, probe } = await titles.decide(title(), plan, { fromStart: true });
    assert.equal(chosen, null); assert.equal(probe.video.codec, 'h264'); assert.ok(opening, 'the player goes on with the same reading');
    assert.deepEqual(media.log.filter((line) => line.startsWith('read')), ['read from the start']);
  }
});

test('a film to convert is decided from its header, without the transcoder looking into it', async () => {
  const { titles, title, take } = fixture({ bytes: film(HEVC, RECORDS.hevc, 'A_EAC3') }), subject = title();
  const { plan: chosen, opening, probe } = await titles.decide(subject, plan, {});
  assert.deepEqual(chosen, { height: 1080 }); assert.equal(opening, undefined); assert.equal(probe.durationSeconds, 600);
  const { start, input } = await titles.place(subject, chosen, 125, {});
  assert.equal(start, 125); assert.ok(input.from > 0 && input.size > input.from && Buffer.from(input.head, 'base64').length < 1000);
  const log = take();
  assert.ok(!log.includes('probe')); assert.equal(log.filter((line) => line === 'read').length, 1); assert.ok(log.includes('closed'));
  // Another place in it: nothing is read here any more.
  await titles.decide(subject, plan, {});
  assert.notEqual((await titles.place(subject, chosen, 300, {})).input.from, input.from); assert.ok(!take().includes('read'));
});

test('without the transcoder a film plays as it is, on the screens that can', async () => {
  const { titles, title, take, media } = fixture({ bytes: film(HEVC, RECORDS.hevc), state: { up: false } });
  const { plan: chosen, opening } = await titles.decide(title(), plan, {});
  assert.equal(chosen, null); assert.ok(opening); assert.ok(!take().includes('probe'));
  media.state = { up: true };
  assert.deepEqual((await titles.decide(title(), plan, {})).plan, { height: 1080 }, 'and is converted as soon as that is there');
  // Nothing depends on the header then, so a slow provider is not waited for either.
  const late = fixture({ bytes: film(AVC, RECORDS.h264), state: { up: false } });
  late.media.slow = delay(200);
  const began = performance.now(), played = await late.titles.decide(late.title(), plan, { fromStart: true });
  assert.ok(played.opening && performance.now() - began < 150); assert.ok(await played.opening.index, 'the reading goes on');
});

test('what the header leaves open is asked of the transcoder, once the provider connection is closed', async () => {
  const known = { durationSeconds: 5400, bitrateKbps: 4000, video: { codec: 'mpeg4', height: 480, fps: 25, eightBit: true, progressive: true, hdr: null }, audio: { codec: 'mp3' } };
  const { titles, title, take, media } = fixture({ bytes: Buffer.alloc(200_000, 7), probe: known });
  assert.equal((await titles.decide(title(), plan, {})).probe, known);
  assert.deepEqual(take().filter((line) => line !== 'state?'), ['read', 'closed', 'probe']);
  // The answer is remembered; from a transcoder that says nothing, there is none.
  await titles.decide(title(), plan, {}); assert.ok(!take().includes('probe'));
  const other = title({ key: 'other', name: 'title:movie:8' });
  media.probe = null;
  assert.deepEqual((await titles.decide(other, plan, {})).plan, null);
  // A provider too slow to show the header does not hold everything up.
  const late = fixture({ bytes: film(AVC, RECORDS.h264), probe: known });
  late.media.slow = delay(1500);
  assert.equal((await late.titles.decide(late.title(), plan, {})).probe, known); assert.deepEqual(late.take().filter((line) => line !== 'state?'), ['read', 'closed', 'probe']);
});

test('what was learned of a file outlives a restart, not a new login, two weeks, or a file that does not open', async () => {
  let at = 1_000_000;
  const bytes = film(HEVC, RECORDS.hevc), first = fixture({ bytes, now: () => at }), subject = first.title();
  const { plan: chosen } = await first.titles.decide(subject, plan, {}), before = await first.titles.place(subject, chosen, 125, {});
  const next = () => fixture({ bytes, rows: first.rows, now: () => at });
  let after = next(); subject.failed = () => after.titles.forget(subject);
  assert.equal(after.titles.recall(subject).extension, 'mkv');
  await after.titles.decide(subject, plan, {});
  assert.deepEqual(await after.titles.place(subject, chosen, 125, {}), before); assert.ok(!after.take().includes('read'));
  assert.equal(next().titles.recall(after.title({ fingerprint: 'changed' })), null);
  at += 15 * 86400_000; assert.equal(next().titles.recall(subject), null); at -= 15 * 86400_000;
  after.titles.forget(subject);
  assert.equal(after.titles.recall(subject), null); assert.equal(next().titles.recall(subject), null);
});

test('a passed-through picture starts on a keyframe, from the index here or else from the transcoder', async () => {
  const bytes = film(AVC, RECORDS.h264, 'A_AC3'), copy = { height: 1080, copyVideo: true };
  const { titles, title, take, media } = fixture({ bytes, state: { up: true, excerpts: false } }), subject = title();
  assert.deepEqual((await titles.decide(subject, plan, {})).plan, copy);
  assert.deepEqual(await titles.place(subject, copy, 127, {}), { start: 120, input: null }, 'a transcoder that does not take a header gets none');
  assert.ok(!take().includes('keyframe?'));
  media.state = { up: true, excerpts: true };
  assert.equal((await titles.place(subject, copy, 127, {})).start, 120); assert.ok((await titles.place(subject, copy, 127, {})).input);
  const bare = fixture({ bytes: mkv({ tracks: [track(1, AVC, { record: RECORDS.h264 }), track(2, 'A_AC3')], index: false }).bytes });
  await bare.titles.decide(bare.title(), plan, {});
  assert.deepEqual(await bare.titles.place(bare.title(), copy, 127, {}), { start: 126, input: null });
  assert.ok(bare.take().includes('keyframe?'));
  assert.deepEqual((await bare.titles.place(bare.title(), copy, 0, {})).start, 0);
});

test('a film that a browser could not begin with part way is converted there, on every screen and after a restart', async () => {
  let at = 1_000_000;
  const now = () => at, bytes = film(AVC, RECORDS.h264, 'A_AC3'), copy = { height: 1080, copyVideo: true }, whole = { height: 1080 };
  /** What is done when the film is opened at this second. */
  const from = (second) => (probe, { convertFrom = Infinity } = {}) => planTitleConversion(probe, null, { anew: second >= convertFrom });
  const first = fixture({ bytes, now }), subject = first.title(), opened = async ({ titles }, second) => (await titles.decide(subject, from(second), {})).plan;
  // The player says so while the film's index is still being read here: that reading does not bring back what was known before.
  Object.defineProperty(first.media, 'slow', { get: () => delay(20) });
  assert.deepEqual(await opened(first, 600), copy);
  first.titles.convertFrom(subject, 1); assert.equal(first.titles.recall(subject).searched, false);
  assert.deepEqual(await opened(first, 600), whole); await first.titles.place(subject, whole, 600, {});
  assert.deepEqual([first.titles.recall(subject).searched, first.titles.recall(subject).convertFrom], [true, 1]); assert.deepEqual(await opened(first, 0), copy, 'its start is as good as in any film');
  const later = (more) => { const next = fixture({ bytes, rows: first.rows, now, ...more }); subject.failed = () => next.titles.forget(subject); return next; }, next = later();
  assert.deepEqual([await opened(next, 600), await opened(next, 0)], [whole, copy]); assert.ok(!next.take().includes('read'));
  // Not even its start will do, says another screen. The first one still knows no better.
  next.titles.convertFrom(subject, 0); next.titles.convertFrom(subject, 1); assert.deepEqual(await opened(later(), 0), whole);
  // Said before anything was known of the film.
  const fresh = fixture({ bytes, now }); fresh.titles.convertFrom(subject, 1); assert.deepEqual([await opened(fresh, 600), await opened(fresh, 0)], [whole, copy]);
  at += 15 * 86400_000; assert.deepEqual(await opened(next, 600), copy, 'it is tried again after two weeks');
});

test('another file in a film\'s place is not taken for the one that had to be converted', async () => {
  const from = (probe, { convertFrom = Infinity } = {}) => planTitleConversion(probe, null, { anew: 0 >= convertFrom });
  const { media, titles, title } = fixture({ bytes: film(AVC, RECORDS.h264) }), subject = title();
  await (await titles.decide(subject, from, {})).opening.index; titles.convertFrom(subject, 1); assert.equal(titles.recall(subject).convertFrom, 1);
  await (await titles.decide(subject, from, {})).opening.index; assert.equal(titles.recall(subject).convertFrom, 1);
  media.bytes = Buffer.concat([media.bytes, Buffer.alloc(5000)]);
  await (await titles.decide(subject, from, {})).opening.index; assert.equal(titles.recall(subject).convertFrom, undefined);
});
