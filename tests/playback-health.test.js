import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
function moduleUrl(path, replacements = {}) {
  let code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  for (const [name, url] of Object.entries(replacements)) code = code.replaceAll(`'${name}'`, `'${url}'`).replaceAll(`"${name}"`, `"${url}"`);
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}
const { createPlaybackHealth, cutOff, smallerSize, largerSize } = await import(moduleUrl('../src/playback-health.ts'));

/** Feeds samples every 500 ms. `moving(t)` says whether playback advances at time t (ms). */
function run(health, { until, moving = () => true, phase = () => 'playing', frames = () => ({ rendered: 0, dropped: 0 }) }) {
  let position = 0;
  const verdicts = [];
  for (let at = 0; at <= until; at += 500) {
    if (moving(at)) position += 0.5;
    const { rendered, dropped } = frames(at);
    const verdict = health.observe({ at, phase: phase(at), positionSeconds: position, renderedFrames: rendered, droppedFrames: dropped });
    if (verdict) verdicts.push([at, verdict]);
  }
  return verdicts;
}

test('two stalls within the window call for a lighter stream; one short stall does not', () => {
  const twice = run(createPlaybackHealth(), { until: 60_000, moving: at => !(at >= 10_000 && at < 12_000) && !(at >= 40_000 && at < 42_000) });
  assert.deepEqual(twice.map(v => v[1]), ['step-down']);
  assert.ok(twice[0][0] >= 40_000 && twice[0][0] < 42_000, 'on the second stall');
  assert.deepEqual(run(createPlaybackHealth(), { until: 60_000, moving: at => !(at >= 10_000 && at < 12_000) }), []);
  // Stalls too far apart do not add up.
  assert.deepEqual(run(createPlaybackHealth(), { until: 150_000, moving: at => !(at >= 10_000 && at < 12_000) && !(at >= 120_000 && at < 122_000) }), []);
});

test('one long stall is enough, while startup, pauses and seeks are not stalls', () => {
  const long = run(createPlaybackHealth(), { until: 30_000, moving: at => !(at >= 10_000 && at < 17_000) });
  assert.deepEqual(long.map(v => v[1]), ['step-down']);
  assert.deepEqual(run(createPlaybackHealth(), { until: 30_000, moving: at => at >= 4000 }), [], 'a slow start is not a stall');
  assert.deepEqual(run(createPlaybackHealth(), { until: 40_000, moving: at => at >= 15_000 }), [], 'nor a very slow one');
  assert.deepEqual(run(createPlaybackHealth(), { until: 60_000, moving: at => !(at >= 10_000 && at < 30_000), phase: at => at >= 10_000 && at < 30_000 ? 'paused' : 'playing' }), [], 'paused');
  assert.deepEqual(run(createPlaybackHealth(), { until: 60_000, moving: at => !(at >= 10_000 && at < 20_000), phase: at => at >= 10_000 && at < 20_000 ? 'seeking' : 'playing' }), [], 'seeking');
});

test('playing in crumbs calls for a lighter stream, however short each standstill is', () => {
  // The position moves once a second, by less than half of that: what a line at half the needed speed brings.
  const slow = (share, until = 60_000) => { const health = createPlaybackHealth(), verdicts = []; let position = 0;
    for (let at = 0; at <= until; at += 500) { if (at < 20_000) position += 0.5; else if (at % 1000 === 0) position += share;
      const verdict = health.observe({ at, phase: 'playing', positionSeconds: position, renderedFrames: 0, droppedFrames: 0 }); if (verdict) verdicts.push([verdict, at]); }
    return verdicts; };
  const [[verdict, at]] = slow(0.4); assert.equal(verdict, 'step-down'); assert.ok(at > 30_000 && at <= 42_000, `at ${at}`);
  assert.deepEqual(slow(0.8), []);
  // Jumping back again and again is not that.
  const jumps = createPlaybackHealth(); let position = 1000;
  for (let at = 0; at <= 60_000; at += 500) { position += at % 4000 ? 0.5 : -10; assert.equal(jumps.observe({ at, phase: 'playing', positionSeconds: position, renderedFrames: 0, droppedFrames: 0 }), null); }
});

test('a gap in the connection does not call for a lighter stream, a connection that is too slow does', () => {
  // Nothing arrives from 2 s on; what is here lasts until 10 s, and 25 s later it goes on.
  const watch = (arrivedAt) => { const health = createPlaybackHealth(), verdicts = []; let position = 0, movedAt = 0;
    for (let at = 0; at <= 60_000; at += 500) {
      if (at < 10_000 || at >= 35_000) { position += 0.5; movedAt = at; }
      const verdict = health.observe({ at, phase: cutOff({ at, began: 0, arrivedAt: arrivedAt(at), movedAt }) ? 'waiting' : 'playing', positionSeconds: position, renderedFrames: 0, droppedFrames: 0 });
      if (verdict) verdicts.push(verdict);
    }
    return verdicts; };
  assert.deepEqual(watch((at) => at < 2000 || at >= 34_500 ? at : 2000), []);
  assert.deepEqual(watch((at) => at - at % 3500), ['step-down'], 'something arrives all the time');
  assert.deepEqual(watch(() => 0), ['step-down'], 'a stream of which that is not known');
});

test('heavy frame dropping calls for a lighter stream; light dropping does not', () => {
  const heavy = run(createPlaybackHealth(), { until: 30_000, frames: at => ({ rendered: at / 1000 * 20, dropped: at / 1000 * 10 }) });
  assert.deepEqual(heavy.map(v => v[1]), ['step-down']);
  assert.deepEqual(run(createPlaybackHealth(), { until: 30_000, frames: at => ({ rendered: at / 1000 * 28, dropped: at / 1000 * 2 }) }), []);
});

test('it tells pictures dropped on this screen from a connection that is too slow', () => {
  const dropped = createPlaybackHealth();
  assert.equal(dropped.dropping, false);
  run(dropped, { until: 30_000, frames: at => ({ rendered: at / 1000 * 20, dropped: at / 1000 * 10 }) });
  assert.equal(dropped.dropping, true);
  const stalled = createPlaybackHealth(), verdicts = run(stalled, { until: 60_000, moving: at => at < 10_000 });
  assert.deepEqual(verdicts.map(v => v[1]), ['step-down']); assert.equal(stalled.dropping, false);
});

test('a long calm stretch allows a step back up, and each stream gives one verdict', () => {
  const calm = run(createPlaybackHealth(), { until: 400_000 });
  assert.deepEqual(calm.map(v => v[1]), ['step-up']);
  assert.ok(calm[0][0] >= 180_000 && calm[0][0] < 181_000);
  const troubled = run(createPlaybackHealth(), { until: 400_000, moving: at => !(at >= 100_000 && at < 102_000) });
  assert.ok(troubled.every(v => v[0] >= 280_000), 'a stall restarts the calm stretch');
  const once = run(createPlaybackHealth(), { until: 60_000, moving: at => at < 10_000 });
  assert.equal(once.length, 1, 'no repeated verdicts while frozen');
});

test('stepping between the sizes YouTube offers', () => {
  const sizes = [{ height: 1080 }, { height: 720 }, { height: 480 }, { height: 360 }];
  assert.equal(smallerSize(sizes, 720), 480); assert.equal(smallerSize(sizes, 360), null); assert.equal(smallerSize(sizes, null), null);
  assert.equal(largerSize(sizes, 480), 720); assert.equal(largerSize(sizes, 1080), null);
});

test('car mode the player turned on itself is not mistaken for the viewer\'s choice', async () => {
  const prefs = await import(moduleUrl('../src/device-preferences.ts'));
  prefs.clearCarMode();
  prefs.writeCarModeOverride('tv:live:1', 720, true);
  assert.equal(prefs.carModeChosenByViewer('tv:live:1'), false);
  assert.equal(prefs.effectiveCarMode('tv:live:1', 'off'), 720, 'and it applies to the channel');
  prefs.writeCarModeOverride('tv:live:1', 'off');
  assert.equal(prefs.carModeChosenByViewer('tv:live:1'), true);
  assert.equal(prefs.carModeChosenByViewer('tv:live:2'), false);
});

test('car mode the player turned on itself is taken back when it never played', async () => {
  const prefs = await import(moduleUrl('../src/device-preferences.ts'));
  prefs.clearCarMode(); prefs.writeCarModeOverride('tv:live:1', 720, true);
  prefs.leaveFailedCarMode('tv:live:2'); assert.equal(prefs.effectiveCarMode('tv:live:1', 'off'), 720, 'another channel’s error');
  prefs.leaveFailedCarMode('tv:live:1'); assert.equal(prefs.effectiveCarMode('tv:live:1', 'off'), null);
  assert.equal(prefs.carModeChosenByViewer('tv:live:1'), true, 'and not switched on again for this channel');
  // One that played stays through an error, and so does what the viewer chose.
  prefs.writeCarModeOverride('tv:live:1', 480, true); prefs.carModePlays('tv:live:1'); prefs.leaveFailedCarMode('tv:live:1');
  assert.equal(prefs.effectiveCarMode('tv:live:1', 'off'), 480);
  prefs.writeCarModeOverride('tv:live:1', 720); prefs.leaveFailedCarMode('tv:live:1'); assert.equal(prefs.effectiveCarMode('tv:live:1', 'off'), 720);
});

test('a size the player reduced on its own is used on Auto only, and reported as Auto', async (t) => {
  const old = { fetch: globalThis.fetch, location: globalThis.location, localStorage: globalThis.localStorage };
  const saved = new Map(), requests = [];
  globalThis.localStorage = { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, String(v)), removeItem: (k) => saved.delete(k) };
  globalThis.location = { origin: 'https://tesplay.test', href: 'https://tesplay.test/' };
  globalThis.fetch = async (input) => { requests.push(String(input)); const h = new URL(String(input), 'https://tesplay.test').searchParams.get('height'); return Response.json({ url: '/api/media/x', type: 'video', provider: 'youtube', youtubePicture: { height: Number(h || 720), fps: 30 }, ...(h ? { youtubeHeight: Number(h) } : {}) }); };
  t.after(() => { for (const [k, v] of Object.entries(old)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });
  const selection = await import(moduleUrl('../src/playback-selection.ts', { './youtube-formats': moduleUrl('../src/youtube-formats.ts'), './live-start': moduleUrl('../src/live-start.ts', { './api': moduleUrl('../src/api.ts') }), './api': moduleUrl('../src/api.ts'), './player-preferences': moduleUrl('../src/player-preferences.ts'), mediabunny: import.meta.resolve('mediabunny') }));
  const video = { id: 'abcdefghijk', type: 'video', connectionId: 'yt', providerType: 'youtube' };
  const defaults = { audioLanguage: null, subtitleLanguage: null, subtitlesEnabled: false, qualityId: 'auto' };
  const auto = await selection.resolvePlayback(video, {}, new AbortController().signal, defaults);
  assert.equal(auto.youtubeHeight, undefined); assert.equal(selection.youtubeAutoDefault(), 720, 'Auto plays 720p here');
  selection.writeYouTubeAutoHeight(480);
  const reduced = await selection.resolvePlayback(video, {}, new AbortController().signal, defaults);
  assert.equal(new URL(requests.at(-1), 'https://tesplay.test').searchParams.get('height'), '480');
  assert.equal(reduced.youtubeHeight, undefined, 'still Auto in the picker');
  assert.equal(reduced.youtubeAutoHeight, 480);
  selection.writeYouTubeHeight(1080);
  const chosen = await selection.resolvePlayback(video, {}, new AbortController().signal, defaults);
  assert.equal(chosen.youtubeHeight, 1080, 'a size the viewer picked wins');
  assert.equal(chosen.youtubeAutoHeight, undefined);
});
