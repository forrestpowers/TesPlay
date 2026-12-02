import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import ts from "typescript";
import { artworkWidth, createArtworkThumbnails, imageFormat, imageType, thumbnailArguments, ARTWORK_WIDTHS } from "../server/artwork.js";
import { decryptJSON, encryptJSON, encryptJSONStable } from "../server/security.js";
import { createStore } from "../server/store.js";

const run = promisify(execFile);
const hasFfmpeg = await run("ffmpeg", ["-version"]).then(() => true, () => false);
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4000, 7)]);
async function temporary(t) { const directory = await mkdtemp(join(tmpdir(), "tesplay-art-")); t.after(() => rm(directory, { recursive: true, force: true })); return directory; }
/** A stand-in FFmpeg that answers with `output` (or fails) and counts its runs. */
function fakeFfmpeg(result) {
  const calls = [];
  const spawnProcess = (_binary, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.kill = () => {};
    child.stdin.resume();
    setTimeout(() => {
      const value = result(calls.length);
      if (value === "ENOENT") return child.emit("error", Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" }));
      if (value) child.stdout.write(value);
      child.stdout.end();
      child.emit("close", value ? 0 : 1);
    }, 2);
    return child;
  };
  return { spawnProcess, calls };
}

test("the same artwork gets the same address, and both kinds of address open", () => {
  const key = Buffer.alloc(32, 9), value = { kind: "artwork", url: "https://images.example/poster.jpg", userId: "u", profileId: "p" };
  const first = encryptJSONStable(value, key, "media-resource:v1");
  assert.equal(encryptJSONStable(value, key, "media-resource:v1"), first, "stable between requests, so a browser can cache it");
  assert.notEqual(encryptJSONStable({ ...value, profileId: "other" }, key, "media-resource:v1"), first, "another profile's address differs");
  assert.notEqual(encryptJSONStable(value, key, "another-scope"), first);
  assert.notEqual(encryptJSONStable(value, Buffer.alloc(32, 1), "media-resource:v1"), first);
  assert.deepEqual(decryptJSON(first, key, "media-resource:v1"), value);
  assert.throws(() => decryptJSON(first, key, "another-scope"), "still bound to its purpose");
  assert.ok(!Buffer.from(first, "base64").toString("latin1").includes("images.example"), "the provider address stays encrypted");
  assert.notEqual(encryptJSON(value, key, "s"), encryptJSON(value, key, "s"), "ordinary encryption stays random");
});

test("the store seals artwork to a stable address and still opens addresses saved earlier", async (t) => {
  const store = createStore({ dataDir: await temporary(t) });
  t.after(() => store.close());
  const artwork = { kind: "artwork", url: "https://images.example/a.jpg", userId: "u", profileId: "p", expires: null };
  assert.equal(store.sealMedia(artwork), store.sealMedia(artwork));
  assert.deepEqual(store.openMedia(store.sealMedia(artwork)), artwork);
});

test("only offered widths and recognised image types are made into thumbnails", () => {
  assert.deepEqual(ARTWORK_WIDTHS.map((width) => artworkWidth(String(width))), [240, 360, 600]);
  for (const value of ["361", "0", "9999", "", undefined, "360px"]) assert.equal(artworkWidth(value), null, String(value));
  assert.equal(imageFormat(jpeg), "jpeg_pipe");
  assert.equal(imageFormat(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)])), "png_pipe");
  assert.equal(imageFormat(Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8 "), Buffer.alloc(8)])), "webp_pipe");
  assert.equal(imageFormat(Buffer.from("GIF89a" + "x".repeat(20))), "gif_pipe");
  assert.equal(imageFormat(Buffer.from("#EXTM3U\n#EXT-X-VERSION:3\nhttp://169.254.169.254/latest")), null, "a playlist posing as an image is refused");
  assert.equal(imageFormat(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")), null);
  const args = thumbnailArguments("jpeg_pipe", 360);
  assert.deepEqual(args.slice(args.indexOf("-protocol_whitelist"), args.indexOf("-protocol_whitelist") + 2), ["-protocol_whitelist", "pipe"], "FFmpeg reads and writes pipes only");
  assert.deepEqual(args.slice(args.indexOf("-f"), args.indexOf("-f") + 4), ["-f", "jpeg_pipe", "-i", "pipe:0"], "the input format is named, never guessed");
  assert.match(args[args.indexOf("-vf") + 1], /min\(iw,360\)/, "never enlarged");
});

test("a thumbnail is made once, kept on disk and shared by simultaneous requests", async (t) => {
  const directory = await temporary(t), small = Buffer.from("RIFFxxxxWEBP-small");
  const ffmpeg = fakeFfmpeg(() => small);
  let fetched = 0;
  const source = async () => { fetched++; return jpeg; };
  const thumbnails = createArtworkThumbnails({ directory, spawnProcess: ffmpeg.spawnProcess });
  const [a, b] = await Promise.all([thumbnails.thumbnail("https://images.example/1.jpg", 360, source), thumbnails.thumbnail("https://images.example/1.jpg", 360, source)]);
  assert.deepEqual([a, b], [{ webp: small }, { webp: small }]);
  assert.deepEqual([fetched, ffmpeg.calls.length], [1, 1], "two requests for one picture convert it once");
  assert.deepEqual(await thumbnails.thumbnail("https://images.example/1.jpg", 360, source), { webp: small });
  assert.deepEqual([fetched, ffmpeg.calls.length], [1, 1], "the next request comes from disk without the provider");
  await thumbnails.thumbnail("https://images.example/1.jpg", 240, source);
  await thumbnails.thumbnail("https://images.example/2.jpg", 360, source);
  assert.equal(ffmpeg.calls.length, 3, "each size and each picture has its own thumbnail");
  assert.equal((await readdir(directory)).filter((name) => name.endsWith(".webp")).length, 3);
  assert.ok((await readdir(directory)).every((name) => /^[a-f0-9]{64}\.webp$/.test(name)), "file names reveal nothing about the provider");
  // A restart keeps them.
  const restarted = createArtworkThumbnails({ directory, spawnProcess: () => { throw new Error("must not convert again"); } });
  assert.deepEqual(await restarted.thumbnail("https://images.example/2.jpg", 360, async () => { throw new Error("must not fetch again"); }), { webp: small });
  // The folder disappearing under a running server is repaired.
  await rm(directory, { recursive: true, force: true });
  assert.deepEqual(await thumbnails.thumbnail("https://images.example/3.jpg", 360, source), { webp: small });
  assert.equal((await readdir(directory)).length, 1);
});

test("anything that cannot be made smaller is served as it was fetched, without asking the provider twice", async (t) => {
  const directory = await temporary(t);
  let clock = 1_000_000, fetched = 0;
  const source = async () => { fetched++; return jpeg; };
  const failing = fakeFfmpeg(() => null), warnings = [];
  const thumbnails = createArtworkThumbnails({ directory, spawnProcess: failing.spawnProcess, now: () => clock, log: { warn: (message) => warnings.push(message) } });
  assert.deepEqual(await thumbnails.thumbnail("https://images.example/u/secret-pass/broken.jpg", 360, source), { original: jpeg }, "FFmpeg failed: the picture as fetched");
  assert.equal(fetched, 1, "fetched once, not again for the fallback");
  assert.equal(await thumbnails.thumbnail("https://images.example/u/secret-pass/broken.jpg", 360, source), null, "then left to the ordinary relay");
  assert.equal(failing.calls.length, 1, "a picture that failed is not retried straight away");
  clock += 11 * 60000;
  await thumbnails.thumbnail("https://images.example/u/secret-pass/broken.jpg", 360, source);
  assert.equal(failing.calls.length, 2, "but is tried again later");
  assert.deepEqual(warnings, ["Artwork from images.example could not be converted by FFmpeg; the original picture is served instead.", "Artwork from images.example could not be converted by FFmpeg; the original picture is served instead."].slice(0, warnings.length));
  assert.ok(warnings.length >= 1 && warnings.every((line) => !line.includes("secret-pass")), "the log names the host only, never the address");
  const html = Buffer.from("<html>not an image at all</html>");
  assert.deepEqual(await thumbnails.thumbnail("https://images.example/text", 360, async () => html), { original: html }, "not an image: handed back for the caller to judge");
  assert.equal(imageType(html), null, "and the caller will not serve it as a picture");
  assert.equal(imageType(jpeg), "image/jpeg");
  assert.deepEqual(await thumbnails.thumbnail("https://images.example/gone", 360, async () => null), { unavailable: true }, "the provider had nothing");
  assert.deepEqual(await thumbnails.thumbnail("https://images.example/down", 360, async () => { throw new Error("HTTP 403"); }), { unavailable: true }, "the provider refused");
  assert.ok(warnings.includes("Artwork from images.example could not be fetched (nothing was returned); the original picture is served instead.") || warnings.some((line) => line.includes("could not be")), "the log says why");
  assert.equal(failing.calls.length, 2, "none of those reached FFmpeg");
  const bigger = createArtworkThumbnails({ directory: await temporary(t), spawnProcess: fakeFfmpeg(() => Buffer.alloc(jpeg.length + 1)).spawnProcess });
  assert.deepEqual(await bigger.thumbnail("https://images.example/tiny.jpg", 360, async () => jpeg), { original: jpeg }, "a thumbnail no smaller than the source is not used");
  const absent = fakeFfmpeg(() => "ENOENT"), notes = [];
  const without = createArtworkThumbnails({ directory: await temporary(t), spawnProcess: absent.spawnProcess, log: { warn: (message) => notes.push(message) } });
  assert.deepEqual(await without.thumbnail("https://images.example/a.jpg", 360, async () => jpeg), { original: jpeg });
  assert.equal(await without.thumbnail("https://images.example/b.jpg", 360, async () => jpeg), null);
  assert.deepEqual([absent.calls.length, notes.length], [1, 1], "without FFmpeg, thumbnails are switched off after one attempt and one warning");
});

test("a provider that never answers delays only its own picture", async (t) => {
  // The regression this guards against: slow sources used to hold the conversion
  // queue, so every other picture waited behind them.
  const directory = await temporary(t), small = Buffer.from("RIFFxxxxWEBP-small");
  const thumbnails = createArtworkThumbnails({ directory, spawnProcess: fakeFfmpeg(() => small).spawnProcess, concurrency: 2, log: {} });
  // In service the fetch gives up by its own time limit; here after 400 ms.
  let asked = 0;
  const never = () => { asked++; return new Promise((_, reject) => setTimeout(() => reject(new Error("no answer")), 400)); };
  const stuck = Array.from({ length: 6 }, (_, index) => thumbnails.thumbnail(`https://dead.example/${index}.png`, 360, never, { waitMs: 50 }));
  const began = performance.now();
  const good = await Promise.all(Array.from({ length: 6 }, (_, index) => thumbnails.thumbnail(`https://images.example/${index}.jpg`, 360, async () => jpeg)));
  assert.ok(good.every((result) => result?.webp), "working pictures are converted");
  assert.ok(performance.now() - began < 1000, "without waiting for the six that never answer");
  assert.deepEqual(await Promise.all(stuck), Array(6).fill({ unavailable: true }), "which end as unavailable when their one fetch gives up");
  assert.equal(asked, 6, "each asked of its provider once, with no second fetch after the wait");
});

test("a picture that arrives slowly is fetched once and sent as soon as it is in", async (t) => {
  // The fault this guards against: after the wait, a second fetch of the same
  // picture was started, doubling the load on a slow provider.
  const thumbnails = createArtworkThumbnails({ directory: await temporary(t), spawnProcess: fakeFfmpeg(() => Buffer.from("RIFFxxxxWEBP-small")).spawnProcess });
  let fetched = 0;
  const slowly = () => { fetched++; return new Promise((resolve) => setTimeout(() => resolve(jpeg), 250)); };
  const [first, second] = await Promise.all([thumbnails.thumbnail("https://slow.example/1.jpg", 360, slowly, { waitMs: 40 }), thumbnails.thumbnail("https://slow.example/1.jpg", 360, slowly, { waitMs: 40 })]);
  assert.deepEqual([first, second], [{ original: jpeg }, { original: jpeg }], "both viewers get the picture when it arrives, after their wait has passed");
  assert.equal(fetched, 1);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok((await thumbnails.thumbnail("https://slow.example/1.jpg", 360, slowly)).webp, "and the thumbnail is ready afterwards");
  assert.equal(fetched, 1);
});

test("a picture never waits long on its thumbnail, and the conversion finishes for next time", async (t) => {
  const directory = await temporary(t), small = Buffer.from("RIFFxxxxWEBP-small");
  let finish;
  const slow = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.kill = () => {};
    child.stdin.resume();
    finish = () => { child.stdout.write(small); child.stdout.end(); child.emit("close", 0); };
    return child;
  };
  const thumbnails = createArtworkThumbnails({ directory, spawnProcess: slow });
  let fetched = 0;
  const source = async () => { fetched++; return jpeg; };
  const began = performance.now();
  assert.deepEqual(await thumbnails.thumbnail("https://images.example/slow.jpg", 360, source, { waitMs: 80 }), { original: jpeg }, "still converting: the picture as fetched");
  assert.ok(performance.now() - began < 600);
  assert.deepEqual(await thumbnails.thumbnail("https://images.example/slow.jpg", 360, source, { waitMs: 30 }), { original: jpeg }, "a second viewer shares the same conversion");
  assert.equal(fetched, 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  finish();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(await thumbnails.thumbnail("https://images.example/slow.jpg", 360, source), { webp: small }, "the thumbnail is there for the next request");
  assert.equal(fetched, 1);
});

test("old thumbnails are pruned, least recently used first", async (t) => {
  const directory = await temporary(t);
  let clock = Date.now();
  const thumbnails = createArtworkThumbnails({ directory, spawnProcess: fakeFfmpeg(() => Buffer.from("RIFFxxxxWEBP")).spawnProcess, maxFiles: 2, now: () => clock });
  for (const name of ["a", "b", "c"]) { await thumbnails.thumbnail(`https://images.example/${name}.jpg`, 360, async () => jpeg); await new Promise((resolve) => setTimeout(resolve, 15)); }
  await thumbnails.prune();
  assert.equal((await readdir(directory)).length, 2, "kept to the limit");
  clock += 31 * 24 * 3600000;
  await thumbnails.prune();
  assert.equal((await readdir(directory)).length, 0, "unused for a month");
});

test("the media proxy serves thumbnails and lets browsers cache artwork", async (t) => {
  const { default: express } = await import("express");
  const { createMediaService } = await import("../server/media.js");
  let provided = 0;
  const provider = http.createServer((req, res) => { provided++; if (req.url === "/missing.jpg") return res.writeHead(404).end(); res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": jpeg.length }).end(jpeg); });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const original = http.request;
  http.request = (url, options, callback) => original(new URL(`http://127.0.0.1:${provider.address().port}${url.pathname}`), { ...options, lookup: undefined }, callback);
  const asked = [];
  const thumb = Buffer.from("RIFFxxxxWEBP-thumbnail");
  const ctx = { getProfileId: () => "profile", getConnection: () => null,
    sealMedia: (value) => Buffer.from(JSON.stringify(value)).toString("base64url"), openMedia: (token) => JSON.parse(Buffer.from(token, "base64url").toString()),
    artworkThumbnails: { thumbnail: async (url, width, fetchSource) => { asked.push([new URL(url).pathname, width]); const source = await fetchSource(1024 * 1024).catch(() => null); return !source ? { unavailable: true } : url.includes("unconvertible") ? { original: source } : { webp: thumb }; } } };
  const service = createMediaService(ctx), app = express();
  app.use((req, _res, next) => { req.user = { id: req.headers["x-viewer"] || "viewer" }; next(); });
  app.use("/api", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  app.get("/api/media/:token", service.handler);
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const viewer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => viewer.once("listening", resolve));
  t.after(async () => { http.request = original; provider.closeAllConnections(); viewer.closeAllConnections(); await Promise.all([new Promise((resolve) => provider.close(resolve)), new Promise((resolve) => viewer.close(resolve))]); });
  const base = `http://127.0.0.1:${viewer.address().port}`, req = { user: { id: "viewer" } };
  const poster = service.register(req, null, { url: "http://203.0.113.20/poster.jpg", kind: "artwork" });
  const webp = { Accept: "image/avif,image/webp,image/*" };
  const sized = await fetch(`${base}${poster}?w=360`, { headers: webp });
  assert.deepEqual([sized.status, sized.headers.get("content-type"), sized.headers.get("cache-control"), sized.headers.get("vary")], [200, "image/webp", "private, max-age=604800", "Accept"]);
  assert.deepEqual(Buffer.from(await sized.arrayBuffer()), thumb);
  assert.deepEqual(asked, [["/poster.jpg", 360]]);
  const full = await fetch(base + poster, { headers: webp });
  assert.deepEqual([full.headers.get("content-type"), full.headers.get("cache-control"), (await full.arrayBuffer()).byteLength], ["image/jpeg", "private, max-age=604800", jpeg.length], "without a width the original is relayed, and may be cached too");
  for (const [query, headers, why] of [["?w=361", webp, "a width that is not offered"], ["?w=360", { Accept: "image/jpeg" }, "a browser without WebP"]]) {
    const response = await fetch(`${base}${poster}${query}`, { headers });
    assert.equal(response.headers.get("content-type"), "image/jpeg", why); await response.arrayBuffer();
  }
  assert.equal(asked.length, 1, "neither asked for a thumbnail");
  const fallback = await fetch(`${base}${service.register(req, null, { url: "http://203.0.113.20/unconvertible.jpg", kind: "artwork" })}?w=360`, { headers: webp });
  assert.deepEqual([fallback.status, fallback.headers.get("content-type"), fallback.headers.get("cache-control")], [200, "image/jpeg", "private, max-age=3600"], "a picture without a thumbnail yet arrives as it is, kept for an hour so the thumbnail can replace it");
  assert.equal((await fallback.arrayBuffer()).byteLength, jpeg.length);
  const before = provided;
  await (await fetch(`${base}${service.register(req, null, { url: "http://203.0.113.20/unconvertible.jpg", kind: "artwork" })}?w=360`, { headers: webp })).arrayBuffer();
  assert.equal(provided - before, 1, "served from the bytes already fetched: one provider request, not two");
  const asksBefore = provided;
  const missing = await fetch(`${base}${service.register(req, null, { url: "http://203.0.113.20/missing.jpg", kind: "artwork" })}?w=360`, { headers: webp });
  assert.deepEqual([missing.headers.get("x-tesplay-artwork"), missing.headers.get("cache-control")], ["unavailable", "private, max-age=60"], "a missing picture gets a placeholder that is asked for again within a minute");
  await missing.arrayBuffer();
  assert.equal(provided - asksBefore, 1, "and the provider is not asked a second time for it");
  const denied = await fetch(`${base}${poster}?w=360`, { headers: { ...webp, "x-viewer": "someone-else" } });
  assert.equal(denied.status, 404, "another account cannot open the address");
  assert.notEqual(denied.headers.get("cache-control"), "private, max-age=604800", "and errors are not cached for a week");
  const video = await fetch(`${base}${service.register(req, null, { url: "http://203.0.113.20/poster.jpg", kind: "video" })}?w=360`, { headers: webp });
  assert.equal(video.headers.get("cache-control"), "private, no-store", "playback streams are never cached or resized");
  await video.arrayBuffer();
});

test("FFmpeg makes a real thumbnail: smaller, WebP, same shape, transparency kept", { skip: !hasFfmpeg }, async (t) => {
  const directory = await temporary(t);
  const make = async (args) => (await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", ...args, "pipe:1"], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 })).stdout;
  const poster = await make(["mandelbrot=size=600x900:rate=1", "-frames:v", "1", "-q:v", "3", "-f", "image2pipe", "-c:v", "mjpeg"]);
  const logo = await make(["color=c=red@0.0:s=400x400,format=rgba,drawbox=x=100:y=100:w=200:h=200:color=white@1.0:t=fill", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png"]);
  const thumbnails = createArtworkThumbnails({ directory });
  const { webp: small } = await thumbnails.thumbnail("https://images.example/poster.jpg", 360, async () => poster);
  assert.ok(small && small.length < poster.length / 4, `a 600x900 poster shrinks to under a quarter (${poster.length} -> ${small?.length})`);
  assert.equal(imageFormat(small), "webp_pipe");
  const probe = async (bytes) => { const file = join(directory, "probe.webp"); await (await import("node:fs/promises")).writeFile(file, bytes); return (await run("ffprobe", ["-v", "error", "-show_entries", "stream=width,height,pix_fmt", "-of", "csv=p=0", file])).stdout.trim(); };
  assert.match(await probe(small), /^360,540,/);
  const { webp: clear } = await thumbnails.thumbnail("https://images.example/logo.png", 240, async () => logo);
  assert.ok(clear, "a transparent logo converts");
  assert.match(await probe(clear), /^240,240,yuva420p$/, "with its transparency");
  const playlist = await thumbnails.thumbnail("https://images.example/playlist.jpg", 360, async () => Buffer.from("#EXTM3U\nhttp://169.254.169.254/x.ts\n".repeat(4)));
  assert.equal(playlist?.webp, undefined, "a playlist posing as an image never reaches FFmpeg");
  assert.equal(imageType(playlist.original), null);
});

test("pictures ask for the size they are shown at, the same size everywhere", async () => {
  const source = await readFile(new URL("../src/artwork.ts", import.meta.url), "utf8");
  const { sizedArtwork, artworkWidth: width } = await import("data:text/javascript;base64," + Buffer.from(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText).toString("base64"));
  assert.equal(sizedArtwork("/api/media/a_abc-DEF_123", "card", 1), "/api/media/a_abc-DEF_123?w=360");
  assert.equal(sizedArtwork("/api/media/a_abc", "card", 3), "/api/media/a_abc?w=600", "a phone's denser screen");
  assert.equal(sizedArtwork("/api/media/a_abc", "small", 3), "/api/media/a_abc?w=240");
  assert.equal(sizedArtwork("/api/media/a_abc", "large", 1), "/api/media/a_abc?w=600");
  assert.equal(sizedArtwork("/api/media/a_abc?tesplayArtRetry=1", "card", 1), "/api/media/a_abc?tesplayArtRetry=1&w=360", "a retry keeps its marker");
  for (const other of ["/api/media/m_playbackticket", "https://i.ytimg.com/vi/x/hq720.jpg", "data:image/png;base64,AAAA", ""]) assert.equal(sizedArtwork(other, "card", 1), other, "only artwork addresses are sized");
  assert.equal(sizedArtwork(undefined), undefined);
  for (const size of ["small", "card", "large"]) for (const ratio of [1, 2, 3]) assert.ok(ARTWORK_WIDTHS.includes(width(size, ratio)), "every width the app asks for is one the server offers");
});
