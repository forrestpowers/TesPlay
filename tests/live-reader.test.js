import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
function moduleUrl(path, replacements = {}) {
  let code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  for (const [name, url] of Object.entries(replacements)) code = code.replaceAll(`'${name}'`, `'${url}'`).replaceAll(`"${name}"`, `"${url}"`);
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}
const { LiveReader, parseLiveList } = await import(moduleUrl('../src/live-reader.ts', { './api': moduleUrl('../src/api.ts') }));

const LIST = 'https://tesplay.test/api/media/m_list', SIZE = 100_000, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** What the engine would ask for in a second or more passes here in milliseconds: segments of 0.2 s. */
const TIMES = { retry: [20, 40], silence: 120, firstByte: 300, broken: [120, 120, 240], giveUp: 900, look: 20, playlistAnswer: 300 };
const segment = (n) => Buffer.alloc(SIZE, n);
const url = (n) => `https://tesplay.test/api/media/m_seg${n}`;
/** A provider behind the server's relay. `list` names the segments; `fault` may answer in its place. */
function channel(options = {}) {
  const state = { list: [1, 2], first: undefined, asked: [], open: 0, most: 0, fault: null, kbPerMs: 20, ...options };
  state.text = () => `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${state.target ?? 0.2}\n#EXT-X-MEDIA-SEQUENCE:${state.sequence ?? state.list[0]}\n${state.list.map((n) => `#EXTINF:${state.seconds ?? 0.2},\n/api/media/m_seg${n}\n`).join('')}`;
  state.network = async (input, init = {}) => {
    const range = new Headers(init.headers).get('range'), ask = { url: String(input), range, resume: new Headers(init.headers).get('x-tesplay-resume'), signal: init.signal };
    state.asked.push(ask);
    init.signal?.throwIfAborted();
    const fault = await state.fault?.(ask, state.asked.filter((other) => other.url === ask.url).length);
    if (fault instanceof Response) return fault;
    if (ask.url === LIST) return new Response(state.text(), { headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    const n = Number(/m_seg(\d+)$/.exec(ask.url)[1]), whole = segment(n), from = Number(/bytes=(\d+)-/.exec(range || '')?.[1] || 0);
    let at = from; state.open++; state.most = Math.max(state.most, state.open);
    let over = false; const close = () => { if (!over) { over = true; state.open--; } };
    const body = new ReadableStream({
      async pull(controller) {
        await wait(1);
        if (init.signal?.aborted) { close(); return controller.error(init.signal.reason); }
        if (fault?.breakAt !== undefined && at >= fault.breakAt) { if (fault.silent) return new Promise((resolve) => init.signal.addEventListener('abort', () => { close(); controller.error(init.signal.reason); resolve(); })); close(); return controller.error(new TypeError('Failed to fetch')); }
        if (at >= whole.length) { close(); return controller.close(); }
        const piece = whole.subarray(at, Math.min(whole.length, at + state.kbPerMs * 1000)); at += piece.length; controller.enqueue(new Uint8Array(piece));
      },
      cancel: close,
    });
    return new Response(body, { status: 206, headers: { 'Content-Type': 'video/mp2t', 'Content-Length': String(whole.length - from), 'Content-Range': `bytes ${from}-${whole.length - 1}/${whole.length}`, 'X-Csp-Representation-Id': `mr${n}` } });
  };
  state.segments = () => state.asked.filter((ask) => ask.url !== LIST);
  state.lists = () => state.asked.filter((ask) => ask.url === LIST);
  return state;
}
const opened = (t, state, more = {}) => {
  const reader = LiveReader.open({ url: LIST, text: state.text(), at: performance.now(), network: state.network, times: TIMES, ...more });
  t.after(() => reader?.close());
  return reader;
};
const names = (text) => [...text.matchAll(/m_seg(\d+)/g)].map((match) => Number(match[1]));
const bytes = async (response) => Buffer.from(await response.arrayBuffer());
const until = async (check, ms = 2000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) assert.fail(`not in time: ${check}`); await wait(5); } };

test('only a plain rolling list of segments is read ahead', () => {
  const plain = channel().text();
  const list = parseLiveList(plain, LIST);
  assert.deepEqual(list.entries.map((entry) => [entry.sequence, entry.url]), [[1, url(1)], [2, url(2)]]);
  for (const line of ['#EXT-X-KEY:METHOD=AES-128,URI="k"', '#EXT-X-MAP:URI="i"', '#EXT-X-ENDLIST', '#EXT-X-BYTERANGE:5@0', '#EXT-X-STREAM-INF:BANDWIDTH=1', '#EXT-X-PART:DURATION=1,URI="p"', '#EXT-X-PLAYLIST-TYPE:EVENT'])
    assert.equal(parseLiveList(`${plain}${line}\n`, LIST), null, line);
  assert.equal(parseLiveList('<html>', LIST), null);
  assert.equal(LiveReader.open({ url: LIST, text: `${plain}#EXT-X-ENDLIST\n`, at: 0 }), null);
});

test('it answers for its own channel only, and gives the engine what the server would', async (t) => {
  const state = channel(), reader = opened(t, state);
  assert.equal(reader.answers(LIST), true); assert.equal(reader.answers(url(1)), true);
  assert.equal(reader.answers('https://tesplay.test/api/media/m_other'), false); assert.equal(reader.answers(url(1), { method: 'DELETE' }), false);
  const whole = await reader.fetch(url(1), { headers: { Range: 'bytes=0-' } });
  assert.equal(whole.status, 206); assert.equal(whole.headers.get('content-range'), `bytes 0-${SIZE - 1}/${SIZE}`); assert.equal(whole.headers.get('content-length'), String(SIZE));
  assert.equal(whole.headers.get('x-csp-representation-id'), 'mr1'); assert.equal(whole.headers.get('content-type'), 'video/mp2t');
  assert.deepEqual(await bytes(whole), segment(1));
  const middle = await reader.fetch(url(1), { headers: { Range: 'bytes=70000-79999' } });
  assert.equal(middle.headers.get('content-range'), `bytes 70000-79999/${SIZE}`); assert.equal((await bytes(middle)).length, 10_000);
  assert.equal((await reader.fetch(url(1), { headers: { Range: `bytes=${SIZE}-` } })).status, 416);
  assert.equal(state.segments().filter((ask) => ask.url === url(1)).length, 1, 'asked for once');
});

test('what is published is fetched one after another before the engine asks for it', async (t) => {
  const state = channel(), reader = opened(t, state);
  void reader.fetch(url(1)).then(bytes);
  await until(() => state.segments().length === 2 && !state.open);
  // The next one appears; the engine has not asked for anything since.
  state.list = [1, 2, 3];
  await until(() => state.segments().length === 3 && !state.open);
  assert.deepEqual(state.segments().map((ask) => ask.url), [url(1), url(2), url(3)]);
  assert.equal(state.most, 1, 'never two transfers at once');
  const asked = state.segments().length;
  assert.deepEqual(await bytes(await reader.fetch(url(3))), segment(3));
  assert.equal(state.segments().length, asked, 'answered from memory');
});

test('nothing is fetched before the engine reads, and nothing after the channel is closed', async (t) => {
  const state = channel(), reader = opened(t, state);
  await wait(60);
  assert.equal(state.asked.length, 0);
  const reading = reader.fetch(url(1)).then(bytes);
  await until(() => state.open === 1);
  reader.close();
  await assert.rejects(reading);
  state.list = [1, 2, 3];
  const asked = state.asked.length;
  await wait(300);
  assert.equal(state.asked.length, asked); assert.equal(state.open, 0);
  await assert.rejects(reader.fetch(LIST));
});

test('the engine’s question for the list waits for a new segment instead of coming back empty', async (t) => {
  const state = channel(), reader = opened(t, state);
  await bytes(await reader.fetch(url(1)));
  assert.deepEqual(names(await (await reader.fetch(LIST)).text()), [1, 2]);
  await wait(190);
  setTimeout(() => { state.list = [1, 2, 3]; }, 60);
  const before = performance.now(), text = await (await reader.fetch(LIST)).text();
  assert.ok(names(text).includes(3)); assert.ok(performance.now() - before < 190, 'told as soon as it was there');
  // Told there is nothing new, the engine would wait another segment length: it is kept waiting for longer than that.
  await wait(190);
  const patient = performance.now(); setTimeout(() => { state.list = [2, 3, 4]; }, 450);
  assert.equal(names(await (await reader.fetch(LIST)).text()).at(-1), 4);
  assert.ok(performance.now() - patient > 440);
  // And in the end it gets the list as it is.
  await wait(200);
  assert.equal(names(await (await reader.fetch(LIST)).text()).at(-1), 4);
});

test('a transfer that breaks off goes on where it stopped, for as long as it takes', async (t) => {
  let broken = 0;
  const state = channel({ fault: (ask, time) => {
    if (ask.url !== url(1)) return null;
    if (time === 1) return { breakAt: 40_000 };
    if (time <= 5) { broken++; throw new TypeError('Failed to fetch'); }
    if (time === 6) return { breakAt: 60_000, silent: true };
    return null;
  } });
  const reader = opened(t, state);
  assert.deepEqual(await bytes(await reader.fetch(url(1), { headers: { Range: 'bytes=0-' } })), segment(1));
  assert.equal(broken, 4, 'the engine alone gives up after three');
  const ranges = state.segments().filter((ask) => ask.url === url(1)).map((ask) => ask.range);
  assert.deepEqual(ranges, ['bytes=0-', ...Array(5).fill('bytes=40000-'), 'bytes=60000-']);
  assert.deepEqual(state.segments().filter((ask) => ask.url === url(1)).map((ask) => ask.resume), [null, ...Array(6).fill('1')]);
  assert.equal(state.most, 1);
});

test('a segment that is still being read is finished before the one asked for after it', async (t) => {
  // The first takes its time; meanwhile the engine begins with the sound of the second, and needs the key picture of the first.
  const slow = channel({ fault: async (ask, time) => { if (ask.url === url(1) && time === 1) await wait(100); return null; } }), reader = opened(t, slow);
  const picture = reader.fetch(url(1)).then(bytes); await wait(20);
  const sound = reader.fetch(url(2)).then(bytes);
  assert.deepEqual(await picture, segment(1)); assert.deepEqual(await sound, segment(2));
  assert.deepEqual(slow.segments().map((ask) => [ask.url, ask.range]), [[url(1), 'bytes=0-'], [url(2), 'bytes=0-']]);
  // The other way round the earlier one goes first, and the later one goes on where it was.
  const other = channel({ list: [1, 2], kbPerMs: 5 }), second = opened(t, other);
  const later = second.fetch(url(2)).then(bytes); await until(() => other.open === 1); await wait(8);
  assert.deepEqual(await bytes(await second.fetch(url(1))), segment(1)); assert.deepEqual(await later, segment(2));
  const [begun, earlier, rest] = other.segments();
  assert.deepEqual([begun.url, earlier.url, rest.url], [url(2), url(1), url(2)]); assert.ok(Number(/=(\d+)-/.exec(rest.range)[1]) > 0);
  // One that nobody reads any more gives way.
  const left = channel({ kbPerMs: 1 }), third = opened(t, left), stop = new AbortController();
  const gone = third.fetch(url(1), { signal: stop.signal }).then(bytes); await until(() => left.open === 1); stop.abort(); await assert.rejects(gone);
  left.kbPerMs = 50; assert.deepEqual(await bytes(await third.fetch(url(2))), segment(2));
  assert.deepEqual(left.segments().slice(0, 2).map((ask) => ask.url), [url(1), url(2)]);
});

test('while the segment it needs is refused, those after it are not asked for over and over', async (t) => {
  const state = channel({ list: [1, 2, 3] }), reader = opened(t, state);
  state.fault = (ask) => ask.url === LIST ? null : new Response('{"error":"no"}', { status: 502 });
  assert.equal((await reader.fetch(url(2))).status, 502);
  await wait(1200);
  assert.deepEqual(state.segments().map((ask) => ask.url).sort(), [url(2), url(3)]);
});

test('a look at the list that came too early is not repeated for every segment', (t) => {
  // One segment every six seconds, on a clock of its own.
  for (const [length, look] of [[6000, 1000], [2000, 1000], [10000, 1000]]) {
    let at = 1000, looks = 0, late = 0; const state = channel({ seconds: length / 1000, target: length / 1000, list: [1, 2, 3] }), published = () => 3 + Math.floor((at + length * 0.6) / length);
    const reader = LiveReader.open({ url: LIST, text: state.text(), at, network: state.network, times: { ...TIMES, look }, now: () => at }); t.after(() => reader.close());
    for (let seen = 3; seen < 103;) {
      at = Math.max(at, reader.dueAt); looks++;
      const newest = published(); if (newest > seen) { late += (at + length * 0.6) % length; seen = newest; }
      state.list = [newest - 2, newest - 1, newest]; reader.accept(parseLiveList(state.text(), LIST), at);
    }
    assert.ok(looks < 150, `${looks} looks for 100 segments of ${length} ms`); assert.ok(late / 100 < 600, `found ${late / 100} ms after they appear`);
  }
});

test('a list that stands still is asked for less and less often', async (t) => {
  const state = channel(), reader = opened(t, state);
  await bytes(await reader.fetch(url(1))); await until(() => state.segments().length === 2 && !state.open);
  await wait(300); const early = state.lists().length;
  await wait(1200);
  assert.ok(state.lists().length - early <= 16, `${state.lists().length - early} times`); assert.ok(state.lists().length - early >= 4);
  // Something new is still found soon.
  state.list = [1, 2, 3]; await until(() => state.segments().length === 3, 400);
});

test('a list the server does not know any more, or that somebody else took the stream of, is reported at once', async (t) => {
  for (const status of [404, 409]) {
    const state = channel(), reader = opened(t, state);
    await bytes(await reader.fetch(url(1))); await reader.fetch(LIST);
    state.fault = (ask) => ask.url === LIST ? new Response('{"error":"This media link expired."}', { status }) : null;
    await wait(190); const before = performance.now(), answer = await reader.fetch(LIST);
    assert.equal(answer.status, status); assert.ok(performance.now() - before < 300);
  }
});

test('lists that fail are asked for again without troubling the engine', async (t) => {
  let failed = 0;
  const state = channel(), reader = opened(t, state);
  await bytes(await reader.fetch(url(1))); await reader.fetch(LIST);
  state.fault = (ask) => { if (ask.url !== LIST || failed >= 4) return null; failed++; if (failed % 2) throw new TypeError('Failed to fetch'); return new Response('{}', { status: 502 }); };
  state.list = [1, 2, 3];
  await wait(190);
  assert.ok(names(await (await reader.fetch(LIST)).text()).includes(3));
  assert.equal(failed, 4);
});

test('a list the provider goes on refusing is reported', async (t) => {
  const state = channel(), reader = opened(t, state);
  await bytes(await reader.fetch(url(1))); await reader.fetch(LIST);
  state.fault = (ask) => ask.url === LIST ? new Response('{"error":"no"}', { status: 502 }) : null;
  let answer = await reader.fetch(LIST), times = 0;
  // The engine asks once per segment length; for a while it is only told there is nothing new.
  while (answer.ok && times++ < 20) { await wait(200); answer = await reader.fetch(LIST); }
  assert.equal(answer.status, 502); assert.equal(await answer.text(), '{"error":"no"}');
  // It asks a few times more before it believes that, and at once: this is not opening the channel afresh.
  for (let i = 0; i < 3; i++) { await wait(10); assert.equal((await reader.fetch(LIST)).status, 502); }
  // When the provider has it again, so has the player.
  state.fault = null; await wait(250); assert.equal((await reader.fetch(LIST)).status, 200);
});

test('opening the channel again is answered from what is kept', async (t) => {
  const state = channel({ list: [1, 2, 3, 4] }), reader = opened(t, state);
  // Playback begins with the second newest.
  assert.deepEqual(names(await (await reader.fetch(LIST)).text()), [3, 4]);
  await bytes(await reader.fetch(url(3))); await bytes(await reader.fetch(url(4)));
  const segments = state.segments().length, before = performance.now();
  // Asked again so soon: no waiting for something new.
  const text = await (await reader.fetch(LIST)).text();
  assert.ok(performance.now() - before < 60); assert.ok(names(text).includes(3));
  assert.deepEqual(await bytes(await reader.fetch(url(3))), segment(3));
  // Nor when it gave up waiting for news, which is what a stalled player does.
  await wait(200);
  const stop = new AbortController(), given = reader.fetch(LIST, { signal: stop.signal });
  setTimeout(() => stop.abort(), 250); await assert.rejects(given);
  const after = performance.now();
  assert.ok(names(await (await reader.fetch(LIST)).text()).includes(4)); assert.ok(performance.now() - after < 60);
  assert.deepEqual(state.segments().map((ask) => ask.url), [url(3), url(4)]); assert.equal(segments, 2);
});

test('a segment the provider does not have is passed over once the engine gave up on it', async (t) => {
  const state = channel({ list: [1, 2, 3] }), reader = opened(t, state);
  state.fault = (ask) => ask.url === url(2) ? new Response('{"error":"gone"}', { status: 404 }) : null;
  assert.deepEqual(names(await (await reader.fetch(LIST)).text()), [2, 3]);
  const answer = await reader.fetch(url(2));
  assert.equal(answer.status, 404); assert.equal(await answer.text(), '{"error":"gone"}');
  const text = await (await reader.fetch(LIST)).text();
  assert.ok(!names(text).includes(2)); assert.ok(names(text).includes(3));
  // The one after it takes its place in the count and is marked as a jump.
  assert.match(text, /#EXT-X-MEDIA-SEQUENCE:2\n[^]*#EXTINF:0.2,\n[^\n]*m_seg3/);
  assert.deepEqual(await bytes(await reader.fetch(url(3))), segment(3));
});

test('after a long gap it goes on with what the provider lists by then', async (t) => {
  const state = channel({ list: [1, 2, 3], kbPerMs: 5 }), reader = opened(t, state);
  assert.deepEqual(names(await (await reader.fetch(LIST)).text()), [2, 3]);
  // The connection breaks in the middle of the second; when it is back, the provider has moved on.
  let gone = false;
  state.fault = (ask, time) => { if (gone && /m_seg[23]$/.test(ask.url)) return new Response('{"error":"Media provider returned HTTP 404."}', { status: 502 }); if (ask.url === url(2) && time === 1) return { breakAt: 40_000 }; if (!gone) throw new TypeError('Failed to fetch'); return null; };
  const reading = reader.fetch(url(2)).then(bytes); reading.catch(() => {});
  await wait(100); gone = true; state.list = [7, 8, 9]; await assert.rejects(reading);
  const asked = state.segments().length, answer = await reader.fetch(url(2), { headers: { Range: 'bytes=40000-' } });
  assert.equal(answer.status, 404, 'the engine need not ask again'); assert.equal(state.segments().filter((ask) => ask.url === url(2)).length, state.segments().slice(0, asked).filter((ask) => ask.url === url(2)).length);
  const text = await (await reader.fetch(LIST)).text();
  assert.deepEqual(names(text), [7, 8, 9]); assert.match(text, /MEDIA-SEQUENCE:2\n/, 'and the count goes on');
  assert.deepEqual(await bytes(await reader.fetch(url(7))), segment(7));
});

test('a channel the provider starts again goes on counting for the engine', async (t) => {
  const state = channel({ list: [50, 51] }), reader = opened(t, state);
  await bytes(await reader.fetch(url(50))); await reader.fetch(LIST);
  state.list = [1, 2]; await wait(190);
  const text = await (await reader.fetch(LIST)).text();
  assert.deepEqual(names(text).slice(-2), [1, 2]);
  assert.match(text, /#EXT-X-DISCONTINUITY\n#EXTINF:0.2,\n[^\n]*m_seg1\n/);
  const first = Number(/MEDIA-SEQUENCE:(\d+)/.exec(text)[1]);
  assert.equal(first + names(text).length - 1, 53, 'the engine only takes what counts on');
});

test('a segment listed under a new address after a renewal stays the same segment', async (t) => {
  const state = channel(), reader = opened(t, state);
  await bytes(await reader.fetch(url(1)));
  const text = state.text; state.text = () => text().replace('m_seg2', 'm_seg902').replace('m_seg1\n', 'm_seg901\n') + '#EXTINF:0.2,\n/api/media/m_seg903\n';
  await wait(190);
  const list = await (await reader.fetch(LIST)).text();
  assert.deepEqual(names(list).slice(-2), [902, 903]); assert.equal((list.match(/#EXTINF/g) || []).length, new Set(names(list)).size);
  assert.equal(reader.answers(url(2)), true, 'the engine may still use the old address');
});

test('a segment refused at its old address is fetched at the one the list has now, without troubling the engine', async (t) => {
  const state = channel(), reader = opened(t, state);
  state.fault = (ask) => /m_seg[12]$/.test(ask.url) ? new Response('{"error":"expired"}', { status: 502 }) : null;
  const text = state.text; state.text = () => text().replace('m_seg1', 'm_seg101').replace('m_seg2', 'm_seg102');
  const answer = await reader.fetch(url(1));
  assert.equal(answer.status, 206); assert.deepEqual(await bytes(answer), segment(101));
  assert.deepEqual(state.asked.map((ask) => ask.url).slice(0, 3), [url(1), LIST, url(101)]);
});

test('the first segment that came with the answer is used, and fetched whole again if it broke off early', async (t) => {
  const first = (upTo, settled = false) => Promise.resolve({ url: '/api/media/m_seg1', response: response(upTo), settled: () => settled });
  const response = (upTo) => { let sent = false; return new Response(new ReadableStream({ pull(controller) { if (!sent) { sent = true; return controller.enqueue(new Uint8Array(segment(1).subarray(0, upTo))); } if (upTo === SIZE) controller.close(); else controller.error(new TypeError('gone')); } }), { status: 206, headers: { 'Content-Type': 'video/mp2t', 'Content-Range': `bytes 0-${SIZE - 1}/${SIZE}` } }); };
  const good = channel(), whole = opened(t, good, { first: first(SIZE) });
  assert.deepEqual(await bytes(await whole.fetch(url(1))), segment(1));
  assert.equal(good.segments().filter((ask) => ask.url === url(1)).length, 0);
  // Its packets may be in another order than the provider's: the rest cannot be asked for by its place.
  const bad = channel(), broken = opened(t, bad, { first: first(30_000) });
  await assert.rejects(broken.fetch(url(1)).then(bytes));
  assert.ok(names(await (await broken.fetch(LIST)).text()).includes(1), 'nothing is wrong with the segment');
  assert.deepEqual(await bytes(await broken.fetch(url(1))), segment(1));
  assert.equal(bad.segments().filter((ask) => ask.url === url(1))[0].range, 'bytes=0-');
  // Once the server said the beginning is whole, only the rest is.
  const later = channel(), whole2 = opened(t, later, { first: first(30_000, true) });
  assert.deepEqual(await bytes(await whole2.fetch(url(1))), segment(1));
  assert.deepEqual(later.segments().filter((ask) => ask.url === url(1)).map((ask) => ask.range), ['bytes=30000-']);
  // A pause within the beginning is waited out: broken off there, the channel would not start.
  const pause = channel(), patient = opened(t, pause, { first: Promise.resolve({ url: '/api/media/m_seg1', settled: () => false, response: new Response(new ReadableStream({
    async start(controller) { controller.enqueue(new Uint8Array(segment(1).subarray(0, 30_000))); await wait(350); controller.enqueue(new Uint8Array(segment(1).subarray(30_000))); controller.close(); },
  }), { status: 206, headers: { 'Content-Type': 'video/mp2t', 'Content-Range': `bytes 0-${SIZE - 1}/${SIZE}` } }) }) });
  assert.deepEqual(await bytes(await patient.fetch(url(1))), segment(1)); assert.equal(pause.segments().filter((ask) => ask.url === url(1)).length, 0);
  // One that never came is asked for as usual.
  const none = channel(), usual = opened(t, none, { first: Promise.resolve(null) });
  assert.deepEqual(await bytes(await usual.fetch(url(1))), segment(1));
});

test('no more is kept than playback can use', async (t) => {
  // Ten-second segments: thirty seconds ahead and twenty behind.
  const state = channel({ list: Array.from({ length: 12 }, (_, i) => i + 1), seconds: 10, target: 10, kbPerMs: 100 });
  const reader = LiveReader.open({ url: LIST, text: state.text().replace(/#EXTINF:10,\n\/api\/media\/m_seg(1|2|3|4|5|6|7|8|9|10)\n/g, ''), at: performance.now(), network: state.network, times: { ...TIMES, look: 20 } });
  t.after(() => reader.close());
  const held = () => reader.segments.filter((item) => item.part?.size).length;
  state.list = [11, 12]; await bytes(await reader.fetch(url(11)));
  assert.ok(held() <= 2);
  assert.equal(state.segments().filter((ask) => Number(/\d+$/.exec(ask.url)[0]) < 11).length, 0);
});

test('a channel that turns into something else is left to the engine', async (t) => {
  const state = channel(), reader = opened(t, state);
  await bytes(await reader.fetch(url(1))); await reader.fetch(LIST);
  const text = state.text; state.text = () => `${text()}#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:0.2,\n/api/media/m_seg3\n`;
  await wait(190);
  assert.match(await (await reader.fetch(LIST)).text(), /EXT-X-KEY/);
  assert.equal(reader.answers(url(2)), false);
});
