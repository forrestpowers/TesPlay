// What a screen takes YouTube's pictures in: which formats are used without asking, and what happens after one did not play.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const code = ts.transpileModule(readFileSync(new URL('../src/youtube-formats.ts', import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
let pages = 0;
/** The module as a newly opened page has it. `able`: which decoder takes each codec. */
async function page(t, { able = {}, saved = new Map(), storage = true } = {}) {
  const old = { VideoDecoder: globalThis.VideoDecoder, localStorage: globalThis.localStorage }, probes = [];
  const refuse = () => { throw new Error('No storage.'); };
  globalThis.localStorage = storage ? { getItem: k => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, String(v)), removeItem: k => saved.delete(k) } : { getItem: refuse, setItem: refuse, removeItem: refuse };
  globalThis.VideoDecoder = { isConfigSupported: async config => { probes.push(config); const by = able[config.codec.slice(0, 4)]; return { supported: by === 'device' || by === 'browser' && config.hardwareAcceleration !== 'prefer-hardware' }; } };
  t.after(() => { for (const [k, v] of Object.entries(old)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; });
  return { ...await import(`data:text/javascript;base64,${Buffer.from(`${code}\n// ${++pages}`).toString('base64')}`), saved, probes };
}

test('VP9 and AV1 are used without asking only where they are no more work than H.264', async t => {
  const automatic = async able => (await (await page(t, { able })).youtubeFormats()).automatic;
  assert.deepEqual(await automatic({ avc1: 'device', vp09: 'device', av01: 'device' }), ['av1', 'vp9']);
  assert.deepEqual(await automatic({ avc1: 'device', vp09: 'device', av01: 'browser' }), ['vp9']);
  assert.deepEqual(await automatic({ avc1: 'device', vp09: 'browser', av01: 'browser' }), [], 'only H.264 has a chip');
  assert.deepEqual(await automatic({ avc1: 'browser', vp09: 'browser', av01: 'browser' }), ['vp9'], 'the processor does all of it anyway');
  assert.deepEqual(await automatic({ avc1: 'device' }), []);
  const some = await page(t, { able: { avc1: 'device', vp09: 'browser', av01: 'browser' } });
  assert.deepEqual((await some.youtubeFormats()).plays, ['vp9', 'av1'], 'they can still be chosen');
  const probes = some.probes.length; await some.youtubeFormats(); assert.equal(some.probes.length, probes, 'asked once per page');
});

test('a format that did not play is left alone for two weeks, also after the page is opened again', async t => {
  const able = { avc1: 'device', vp09: 'device', av01: 'device' }, first = await page(t, { able });
  assert.deepEqual(await first.askedFormats(), ['av1', 'vp9']);
  first.refuseYouTubeFormat('av1'); assert.deepEqual(await first.askedFormats(), ['vp9'], 'the other one may be fine');
  first.refuseYouTubeFormat('vp9'); assert.deepEqual(await first.askedFormats(), []);
  const later = await page(t, { able, saved: first.saved }); assert.deepEqual(await later.askedFormats(), []);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 15 * 86400_000 });
  assert.deepEqual(await (await page(t, { able, saved: first.saved })).askedFormats(), ['av1', 'vp9'], 'a browser update may have helped');
});

test("the viewer's choice counts, and gives every format another chance", async t => {
  const f = await page(t, { able: { avc1: 'device', vp09: 'browser' } });
  assert.deepEqual(await f.askedFormats(), []);
  f.writeYouTubeFormat('vp9'); assert.deepEqual(await f.askedFormats(), ['vp9']);
  f.refuseYouTubeFormat('vp9'); assert.deepEqual(await f.askedFormats(), [], 'but a picture comes first');
  f.writeYouTubeFormat('vp9'); assert.deepEqual(await f.askedFormats(), ['vp9'], 'chosen again');
  assert.equal((await page(t, { saved: f.saved })).readYouTubeFormat(), 'vp9', 'kept on this screen');
  f.writeYouTubeFormat('h264'); assert.deepEqual(await f.askedFormats(), []);
  f.writeYouTubeFormat(null); assert.equal(f.saved.size, 0);
});

test('without storage or without WebCodecs it still answers', async t => {
  const f = await page(t, { able: { avc1: 'device', vp09: 'device' }, storage: false });
  assert.deepEqual(await f.askedFormats(), ['vp9']); f.refuseYouTubeFormat('vp9'); assert.deepEqual(await f.askedFormats(), []);
  f.writeYouTubeFormat('vp9'); assert.equal(f.readYouTubeFormat(), 'vp9');
  const old = await page(t); delete globalThis.VideoDecoder;
  assert.deepEqual(await old.youtubeFormats(), { plays: [], automatic: [] });
});
