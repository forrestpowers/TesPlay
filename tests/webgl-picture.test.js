import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const compiled = (path) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const module = (code) => 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
const geometry = module(compiled('../vendor/tesplayer/packages/player/src/geometry.ts'));
const { createWebGlPicture, pictureMatrix } = await import(module(compiled('../src/webgl-picture.ts').replace("'@canvas-stream-player/player'", `'${geometry}'`)));

const upright = { rotationDegrees: 0, aspectMode: 'fit' }, film = { displayWidth: 1920, displayHeight: 1080 };
/** Where a corner of the picture (±½, y down) comes to lie, in pixels of a canvas of this size. */
const corner = (m, x, y, width, height) => [Math.round((m[0] * x + m[2] * y + 1) * width / 2), Math.round((1 - (m[1] * x + m[3] * y)) * height / 2)];

/** A canvas whose WebGL only notes what it is asked to do. */
function stage({ refuses = false, webgl = true } = {}) {
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible', createElement: () => made() });
  const loaded = [], draws = []; let lost = false, error = 0;
  function made() {
    const canvas = Object.assign(new EventTarget(), { width: 300, height: 150, clientWidth: 400, clientHeight: 300, isConnected: true, ownerDocument: page });
    const constants = { NO_ERROR: 0, TEXTURE_2D: 'texture', TRIANGLE_STRIP: 'strip' };
    const gl = new Proxy({}, { get: (_, name) => ({ ...constants,
      isContextLost: () => lost, getError: () => { const value = error; error = 0; return value; },
      texImage2D: (...given) => { const picture = given.at(-1); loaded.push(picture); if (refuses && picture?.decoded) error = 1282; },
      uniformMatrix2fv: (_place, _transpose, matrix) => draws.push({ matrix, width: canvas.width, height: canvas.height }),
      getExtension: () => ({ loseContext: () => { lost = true; } }) })[name] ?? (() => ({})) });
    const flat = { drawImage: (source) => { canvas.holds = source; } };
    canvas.getContext = (kind) => (kind === 'webgl' ? (webgl ? gl : null) : flat);
    return canvas;
  }
  const canvas = made();
  const tell = (name) => canvas.dispatchEvent(Object.assign(new Event(name, { cancelable: true })));
  return { canvas, page, loaded, draws, lose() { lost = true; tell('webglcontextlost'); }, giveBack() { lost = false; tell('webglcontextrestored'); }, isLost: () => lost };
}
const sample = (name) => ({ ...film, frame: { decoded: name }, draw: (context) => context.drawImage(name) });

test('a picture lies where the engine lays it out, for every rotation and aspect mode', () => {
  const place = (width, height, view) => { const m = pictureMatrix(film, width, height, { ...upright, ...view }); return [corner(m, -.5, -.5, width, height), corner(m, .5, .5, width, height)]; };
  assert.deepEqual(place(400, 300), [[0, 38], [400, 263]]);
  assert.deepEqual(place(400, 300, { aspectMode: 'fill' }), [[-67, 0], [467, 300]]);
  // Turned by a quarter, its top left corner is at the top right.
  assert.deepEqual(place(1080, 1920, { rotationDegrees: 90 }), [[1080, 0], [0, 1920]]);
  assert.deepEqual(place(1920, 1080, { rotationDegrees: 180 }), [[1920, 1080], [0, 0]]);
  assert.deepEqual(place(1080, 1920, { rotationDegrees: 270 }), [[0, 1920], [1080, 0]]);
});

test('pictures go to WebGL as they are, and another aspect mode needs no new one', () => {
  const { canvas, loaded, draws } = stage(), picture = createWebGlPicture(canvas);
  picture.drawSample(sample('one'), upright); picture.drawSample(sample('two'), upright);
  assert.deepEqual(loaded.map((x) => x.decoded), ['one', 'two']);
  picture.redrawPicture({ rotationDegrees: 0, aspectMode: 'fill' });
  assert.equal(loaded.length, 2); assert.equal(draws.length, 3); assert.notDeepEqual(draws[2].matrix, draws[1].matrix);
  assert.deepEqual([canvas.width, canvas.height], [400, 300]);
});

test('a picture WebGL refuses is drawn by way of Canvas 2D, and the next title is tried as it is again', () => {
  const { canvas, loaded } = stage({ refuses: true }), picture = createWebGlPicture(canvas);
  picture.drawSample(sample('one'), upright); picture.drawSample(sample('two'), upright);
  assert.deepEqual(loaded.map((x) => x.decoded ?? x.holds), ['one', 'two', 'two']); assert.equal(loaded[1], loaded[2]);
  picture.clearPicture(); picture.drawSample(sample('three'), upright);
  assert.ok(loaded.some((x) => x?.decoded === 'three'));
});

test('without WebGL the engine keeps its own renderer', () => { assert.equal(createWebGlPicture(stage({ webgl: false }).canvas), undefined); });

test('a paused picture is there again when the phone took the graphics memory of a page in the background', () => {
  const { canvas, page, loaded, draws, lose, giveBack } = stage(), picture = createWebGlPicture(canvas);
  picture.drawSample(sample('paused'), upright);
  page.visibilityState = 'hidden'; page.dispatchEvent(new Event('visibilitychange'));
  // Kept in its own size, then the canvas is as it was.
  assert.deepEqual([draws[1].width, draws[1].height], [1920, 1080]); assert.deepEqual([canvas.width, canvas.height], [400, 300]);
  lose(); picture.redrawPicture(upright); const before = draws.length;
  page.visibilityState = 'visible'; page.dispatchEvent(new Event('visibilitychange')); giveBack();
  assert.equal(loaded.at(-1).holds, canvas); assert.equal(draws.length, before + 1);
  picture.drawSample(sample('next'), upright); assert.equal(loaded.at(-1).decoded, 'next');
});

test('closing the player gives the graphics context back; a new title on the same canvas keeps it', () => {
  const { canvas, isLost } = stage(), picture = createWebGlPicture(canvas);
  picture.drawSample(sample('one'), upright); picture.clearPicture(); assert.equal(isLost(), false);
  canvas.isConnected = false; picture.clearPicture(); assert.equal(isLost(), true);
});
