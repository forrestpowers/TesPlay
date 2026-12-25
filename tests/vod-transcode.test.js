import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import express from "express";
import { createTranscoder, describeProbe, fileProbeArguments, transcodeArguments, FILE_FORMATS } from "../server/transcoder.js";
import { createFileProbe, createInputRelay, createTranscoderHandler } from "../server/transcoder-service.js";
import { createMediaService } from "../server/media.js";
import { filmExcerpt, filmMap, readCues } from "../server/film-excerpt.js";
import { readFilmOpening } from "../server/film-opening.js";
import { planTitleConversion, titleNeedsConversion } from "../server/providers.js";

const run = promisify(execFile);
const hasFfmpeg = await run("ffmpeg", ["-version"]).then(() => true, () => false);
const TOKEN = "vod-transcode-test-token-0123456789";

test("files are read through the relay from a start position, with only ordinary containers", () => {
  for (const encoder of ["software", "vaapi", "vaapi-lp"]) {
    const args = transcodeArguments({ encoder, source: { url: "http://127.0.0.1:9/job", start: 754.9 }, profile: { height: 1080, fps: null, videoKbps: 6750, audioKbps: 128 } });
    assert.equal(args[args.indexOf("-protocol_whitelist") + 1], "http,tcp");
    assert.equal(args[args.indexOf("-format_whitelist") + 1], FILE_FORMATS);
    assert.equal(args[args.indexOf("-ss") + 1], "754");
    assert.ok(args.indexOf("-ss") < args.indexOf("-i"), "input seeking, before the input");
    assert.equal(args[args.indexOf("-i") + 1], "http://127.0.0.1:9/job");
    const filters = args[args.indexOf("-vf") + 1];
    assert.ok(!/fps=/.test(filters), "a film keeps its own frame rate");
    assert.ok(!/deinterlace_vaapi/.test(filters));
    assert.match(filters, /min\(ih\\,1080\)/);
    assert.equal(args.at(-1), "pipe:1");
  }
  const capped = transcodeArguments({ encoder: "software", source: { url: "http://127.0.0.1:9/job", start: 0 }, profile: { height: 1080, fps: 30, videoKbps: 6750, audioKbps: 128 } });
  assert.match(capped[capped.indexOf("-vf") + 1], /fps=30,/);
  assert.ok(!capped.includes("-ss"), "no seek from the start");
  assert.deepEqual(fileProbeArguments("http://127.0.0.1:9/job").slice(1, 6), ["error", "-protocol_whitelist", "http,tcp", "-format_whitelist", FILE_FORMATS]);
});

test("a probe report becomes duration and codecs", () => {
  assert.deepEqual(describeProbe({ format: { format_name: "matroska,webm", duration: "7265.4" }, streams: [
    { codec_type: "video", codec_name: "hevc", height: 2160, avg_frame_rate: "24000/1001" },
    { codec_type: "audio", codec_name: "eac3" }, { codec_type: "audio", codec_name: "aac" },
  ] }), { container: "matroska,webm", durationSeconds: 7265, bitrateKbps: null, video: { codec: "hevc", height: 2160, fps: 24000 / 1001, eightBit: false, progressive: true, hdr: null }, audio: { codec: "eac3" } });
  assert.deepEqual(describeProbe({}), { container: null, durationSeconds: null, bitrateKbps: null, video: null, audio: null });
});

test("only titles the browser cannot decode are converted", () => {
  assert.equal(titleNeedsConversion({ video: { codec: "hevc" }, audio: { codec: "aac" } }), true);
  assert.equal(titleNeedsConversion({ video: { codec: "h264" }, audio: { codec: "ac3" } }), true);
  assert.equal(titleNeedsConversion({ video: { codec: "h264" }, audio: { codec: "eac3" } }), true);
  assert.equal(titleNeedsConversion({ video: { codec: "h264" }, audio: { codec: "aac" } }), false);
  assert.equal(titleNeedsConversion({ video: { codec: "h264" }, audio: null }), false);
  assert.equal(titleNeedsConversion({ video: null, audio: { codec: "aac" } }), false, "nothing to convert without video");
  // A browser that decodes Dolby sound itself.
  for (const [codec, needed] of [["ac3", false], ["eac3", false], ["aac", false], ["dts", true], ["truehd", true]]) assert.equal(titleNeedsConversion({ video: { codec: "h264" }, audio: { codec } }, { dolby: true }), needed, codec);
  assert.equal(titleNeedsConversion({ video: { codec: "hevc" }, audio: { codec: "eac3" } }, { dolby: true }), true);
});

test("car mode converts any movie to its size; otherwise only what the car cannot decode", () => {
  const h264 = { video: { codec: "h264", fps: 23.976 }, audio: { codec: "aac" } };
  const hevc60 = { video: { codec: "hevc", fps: 59.94 }, audio: { codec: "aac" } };
  assert.equal(planTitleConversion(h264, null), null, "H.264 plays directly without car mode");
  assert.deepEqual(planTitleConversion(h264, 480), { height: 480, carModeHeight: 480 });
  assert.deepEqual(planTitleConversion({ ...h264, audio: { codec: "ac3" } }, null), { height: 1080 }, "an older transcoder's probe says nothing about the picture format, so it is converted as before");
  assert.deepEqual(planTitleConversion(hevc60, null), { height: 1080, fps: 30 });
  assert.deepEqual(planTitleConversion(hevc60, 720), { height: 720, fps: 30, carModeHeight: 720 });
  assert.equal(planTitleConversion(null, 720), null, "without a probe the title plays directly");
});

test("the relay forwards byte ranges through the address checks and serves only live jobs", async (t) => {
  const asked = [];
  const relay = createInputRelay({
    request: async (url, options) => {
      asked.push({ url, range: options.headers.Range ?? null, privateHosts: options.allowedPrivateHosts });
      return Object.assign(Readable.from([Buffer.from("abcd")]), { statusCode: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 10-13/100", "content-length": "4", "set-cookie": "secret" } });
    },
    allowedPrivateHosts: ["nas.local"],
  });
  t.after(() => relay.close());
  const job = await relay.register("http://203.0.113.9/movie/user/secret/1.mp4");
  assert.match(job.url, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{24}$/);
  const response = await fetch(job.url, { headers: { Range: "bytes=10-13" } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 10-13/100");
  assert.equal(response.headers.get("set-cookie"), null, "only media headers pass");
  assert.equal(await response.text(), "abcd");
  assert.deepEqual(asked, [{ url: "http://203.0.113.9/movie/user/secret/1.mp4", range: "bytes=10-", privateHosts: ["nas.local"] }], "open-ended, so that reading on needs no other connection");
  await job.release();
  assert.equal((await fetch(job.url)).status, 404, "a finished job's address stops working");
  assert.equal((await fetch(job.url.replace(/\/[^/]+$/, "/guess"))).status, 404);
});

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

test("the service probes files and converts them from the requested position without a head start", async (t) => {
  const started = [];
  const transcoder = { encoder: "software", active: 0, limit: 3, start({ file, profile }) {
    started.push({ start: file.start, fps: profile.fps, height: profile.height, relay: /^http:\/\/127\.0\.0\.1:/.test(file.url) });
    const output = Readable.from([Buffer.alloc(188, 0x47)]);
    return { output, stop() {}, exit: new Promise((resolve) => output.once("end", () => setTimeout(() => resolve({ code: 0 }), 5))) };
  } };
  const relay = createInputRelay({ request: async () => { throw new Error("not used"); } });
  t.after(() => relay.close());
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder, relay, prebufferMs: 5000,
    probe: async (url) => ({ durationSeconds: 5400, video: { codec: "hevc", height: 2160, fps: 23.976 }, audio: { codec: "eac3" }, readThrough: /^http:\/\/127\.0\.0\.1:/.test(url) }) }));
  const post = (path, body) => fetch(base + path, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
  assert.equal((await fetch(base + "/probe", { method: "POST", body: "{}" })).status, 401);
  assert.deepEqual(await (await post("/probe", { url: "http://203.0.113.9/movie/u/p/1.mkv" })).json(),
    { durationSeconds: 5400, video: { codec: "hevc", height: 2160, fps: 23.976 }, audio: { codec: "eac3" }, readThrough: true });
  assert.equal(relay.open, 0, "the probe's relay address is released");
  const began = performance.now();
  const response = await post("/transcode", { url: "http://203.0.113.9/movie/u/p/1.mkv", mode: "vod", start: 1800, height: 1080 });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.ok(performance.now() - began < 2000, "no live head start for files");
  await post("/transcode", { url: "http://203.0.113.9/movie/u/p/2.mkv", mode: "vod", start: -5, height: 1080, fps: 30 });
  assert.deepEqual(started, [{ start: 1800, fps: null, height: 1080, relay: true }, { start: 0, fps: 30, height: 1080, relay: true }]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(relay.open, 0, "conversion relay addresses are released when they end");
});

test("an H.265 movie with its index at the end converts from a later position", { skip: !hasFfmpeg }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tesplay-vod-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "movie.mp4");
  // No faststart: the index sits at the end, so reading it needs byte ranges.
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-t", "8", "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error", "-tag:v", "hvc1", "-c:a", "ac3", "-y", source], { timeout: 60_000 }).catch(() => t.skip("FFmpeg without libx265"));
  const body = await readFile(source).catch(() => null);
  if (!body) return;
  let open = 0, most = 0;
  const provider = await serve(t, (req, res) => {
    most = Math.max(most, ++open); res.once("close", () => { open--; });
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
    const start = m ? Number(m[1]) : 0, end = m && m[2] ? Number(m[2]) : body.length - 1;
    res.writeHead(m ? 206 : 200, { "content-type": "video/mp4", "content-length": end - start + 1, "accept-ranges": "bytes", ...(m ? { "content-range": `bytes ${start}-${end}/${body.length}` } : {}) });
    res.end(body.subarray(start, end + 1));
  });
  // The relay's checks refuse loopback; route its requests to the local provider instead.
  const relay = createInputRelay({ request: (url, options) => new Promise((resolve, reject) => {
    const target = new URL(new URL(url).pathname, provider);
    http.request(target, { method: options.method, headers: options.headers, signal: options.signal, agent: false }, resolve).on("error", reject).end();
  }) });
  t.after(() => relay.close());
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder: createTranscoder({ encoder: "software", limit: 1 }), relay, probe: createFileProbe() }));
  const post = (path, payload) => fetch(base + path, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(payload) });
  const probed = await (await post("/probe", { url: "http://203.0.113.9/movie/u/p/1.mp4" })).json();
  assert.equal(probed.video.codec, "hevc");
  assert.equal(probed.audio.codec, "ac3");
  assert.equal(probed.durationSeconds, 8);
  const response = await post("/transcode", { url: "http://203.0.113.9/movie/u/p/1.mp4", mode: "vod", start: 5, height: 1080 });
  assert.equal(response.status, 200);
  const output = join(directory, "out.ts");
  await writeFile(output, Buffer.from(await response.arrayBuffer()));
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,height,avg_frame_rate,channels:format=duration", "-of", "json", output]);
  const report = JSON.parse(stdout);
  const video = report.streams.find((s) => s.codec_name === "h264");
  assert.deepEqual({ height: video.height, fps: video.avg_frame_rate }, { height: 180, fps: "24/1" });
  assert.equal(report.streams.find((s) => s.codec_name === "aac")?.channels, 2);
  assert.ok(Number(report.format.duration) > 2 && Number(report.format.duration) < 4, `about 3 s from 0:05, got ${report.format.duration}`);
  assert.equal(most, 1, "over one provider connection at a time");
});

test("the media proxy asks the transcoder for a file conversion from the saved position", async (t) => {
  const received = [];
  const fake = http.createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.url === "/health") return res.end('{"ok":true}');
    received.push(JSON.parse(text));
    res.writeHead(200, { "content-type": "video/mp2t" });
    res.end(Buffer.alloc(188, 0x47));
  });
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const original = http.request;
  http.request = (url, options, callback) => original(new URL(`http://127.0.0.1:${fake.address().port}${url.pathname}`), { ...options, agent: false, lookup: undefined }, callback);
  const service = createMediaService({ getProfileId: () => "profile", getConnection: () => null, transcoderUrl: "http://203.0.113.40:4190", transcoderToken: TOKEN });
  const app = express();
  app.use((req, _res, next) => { req.user = { id: "viewer" }; next(); });
  app.get("/api/media/:token", service.handler);
  const viewer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => viewer.once("listening", resolve));
  t.after(async () => { http.request = original; fake.closeAllConnections(); viewer.closeAllConnections(); await Promise.all([new Promise((r) => fake.close(r)), new Promise((r) => viewer.close(r))]); });
  const path = service.register({ user: { id: "viewer" } }, null, { url: "http://203.0.113.21/movie/user/secret/7.mkv", kind: "video", remux: "vod", transcodeStart: 1234, transcodeHeight: 1080, transcodeFps: 30 });
  const response = await fetch(`http://127.0.0.1:${viewer.address().port}${path}`);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.deepEqual(received, [{ url: "http://203.0.113.21/movie/user/secret/7.mkv", height: 1080, mode: "vod", start: 1234, fps: 30 }]);
});

/** The media service with a transcoder that answers as `answer(res, count)` does, and says `health` of itself. */
async function converting(t, answer, health = { ok: true, excerpts: true }) {
  const state = { asked: 0, open: 0 };
  const fake = http.createServer(async (req, res) => {
    for await (const _ of req);
    if (req.url === "/health") return res.end(JSON.stringify(health));
    state.open++; res.once("close", () => { state.open--; });
    answer(res, ++state.asked);
  });
  await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const original = http.request;
  http.request = (url, options, callback) => original(new URL(`http://127.0.0.1:${fake.address().port}${url.pathname}`), { ...options, agent: false, lookup: undefined }, callback);
  const service = createMediaService({ getProfileId: () => "profile", getConnection: () => null, transcoderUrl: "http://203.0.113.40:4190", transcoderToken: TOKEN });
  const app = express(), session = { id: "browser" };
  app.use((req, _res, next) => { Object.assign(req, { user: { id: "viewer" }, session }); next(); });
  app.get("/api/media/:token", service.handler);
  const viewer = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => viewer.once("listening", resolve));
  t.after(async () => { http.request = original; fake.closeAllConnections(); viewer.closeAllConnections(); await Promise.all([new Promise((r) => fake.close(r)), new Promise((r) => viewer.close(r))]); });
  let forgotten = 0;
  const register = (more) => `http://127.0.0.1:${viewer.address().port}${service.register({ user: { id: "viewer" }, session }, { id: "account" }, { url: "http://203.0.113.21/movie/user/secret/7.mkv", kind: "video", remux: "vod", transcodeStart: 0, transcodeHeight: 720, failed: () => { forgotten++; }, ...more })}`;
  return { state, service, session, register, get forgotten() { return forgotten; } };
}
const video = (res, headers) => { res.writeHead(200, { "content-type": "video/mp2t", ...headers }); res.write(Buffer.alloc(188 * 10, 0x47)); };
const refusal = (res) => { res.writeHead(502, { "content-type": "application/json" }); res.end('{"error":"This title could not be converted."}'); };

test("a transcoder that opens a film only once is asked again while the provider still counts the connection before", async (t) => {
  const older = await converting(t, (res, count) => { if (count < 2) return refusal(res); video(res); res.end(); }, { ok: true });
  assert.equal((await fetch(older.register())).status, 200); assert.equal(older.state.asked, 2); assert.equal(older.forgotten, 0);
});

test("one that asks the provider again by itself is asked once", async (t) => {
  const newer = await converting(t, refusal);
  const answer = await fetch(newer.register());
  assert.equal(answer.status, 502); assert.match((await answer.json()).error, /could not be converted/); assert.equal(newer.state.asked, 1);
  assert.equal(newer.forgotten, 1);
});

test("a conversion begun ahead that broke before its player came is asked for again", async (t) => {
  const { state, register } = await converting(t, (res, count) => { video(res); if (count === 1) setTimeout(() => res.destroy(), 20); else res.end(); });
  const url = register({ viewer: "someone" });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200); assert.equal((await response.arrayBuffer()).byteLength, 1880); assert.equal(state.asked, 2);
});

test("a conversion no player has come for gives its place to what is opened next in the same browser", async (t) => {
  const { state, service, session, register } = await converting(t, (res) => video(res)), open = async (count) => { for (let i = 0; i < 100 && state.open !== count; i++) await new Promise((resolve) => setTimeout(resolve, 10)); return state.open; };
  register({ viewer: "someone" });
  assert.equal(await open(1), 1);
  service.endWaiting({ session: { id: "another browser" } }, { id: "account" }); service.endWaiting({ session }, { id: "another account" });
  await new Promise((resolve) => setTimeout(resolve, 50)); assert.equal(state.open, 1);
  service.endWaiting({ session }, { id: "account" });
  assert.equal(await open(0), 0);
  // One that is being watched is left alone.
  const response = await fetch(register({ viewer: "someone" })); await response.body.getReader().read();
  service.endWaiting({ session }, { id: "account" });
  await new Promise((resolve) => setTimeout(resolve, 50)); assert.equal(state.open, 1);
});

test("a passed-through picture begins where the transcoder says, however far before the place that is", async (t) => {
  let keyframeSeconds = 296;
  const { service } = await converting(t, (res) => res.end(JSON.stringify({ keyframeSeconds }))), before = () => service.keyframeBefore("http://203.0.113.21/movie/user/secret/7.mkv", 300);
  assert.equal(await before(), 296);
  // A provider that sends no ranges: the film can only come from its beginning, and the clock has to say so.
  keyframeSeconds = 0; assert.equal(await before(), 0);
  keyframeSeconds = 310; assert.equal(await before(), null);
});

test("what was learned of a file is forgotten when the transcoder finds another one", async (t) => {
  const film = await converting(t, (res) => { video(res, { "x-tesplay-replaced": "1" }); res.end(); });
  assert.equal((await fetch(film.register())).status, 200); assert.equal(film.forgotten, 1);
});

// A service with a transcoder that only notes what it is asked, and fails where `works(attempt)` says so.
async function noted(t, { works = () => true, reads = false, stalls = false, request = async () => { throw new Error("not used"); }, limit = 3, ...options } = {}) {
  const started = [], running = new Set();
  const transcoder = { encoder: "software", limit, get active() { return running.size; }, start({ file, copyVideo = false, tonemap = null, signal }) {
    const attempt = { start: file.start, origin: file.origin, url: file.url, copyVideo, tonemap }, output = new PassThrough(), good = works(attempt);
    started.push(attempt); running.add(attempt);
    let ended; const exit = new Promise((resolve) => { ended = resolve; });
    const stop = () => { if (!running.has(attempt)) return; setTimeout(() => { running.delete(attempt); ended({ code: good ? null : 1, stderr: "" }); }, 20); output.end(); };
    if (stalls) { /* Neither a picture nor an end. */ } else if (good) output.write(Buffer.alloc(188, 0x47)); else if (reads) fetch(file.url).then((answer) => answer.arrayBuffer()).catch(() => {}).finally(stop); else stop();
    signal?.addEventListener("abort", stop, { once: true });
    return { output, stop, exit };
  } };
  const relay = createInputRelay({ request });
  t.after(() => relay.close());
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder, relay, probe: async () => ({}), log: {}, ...options }));
  return { started, running, relay, post: (body, signal) => fetch(base + "/transcode", { method: "POST", signal, headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ mode: "vod", height: 1080, url: "http://203.0.113.9/movie/u/p/1.mkv", ...body }) }), health: async () => (await fetch(base + "/health")).json() };
}
const input = { head: Buffer.alloc(20_000, 1).toString("base64"), from: 5000, size: 90_000_000, origin: 0.04 };

test("a conversion from the film's own header falls back to the film alone, and a bad header is ignored", async (t) => {
  const film = (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", reject)), leave = new AbortController();
  const all = await noted(t, { request: film, limit: 9 });
  assert.equal((await all.health()).excerpts, true);
  assert.equal((await all.post({ start: 60, input }, leave.signal)).status, 200);
  assert.deepEqual([all.started[0].start, all.started[0].origin], [60, 0.04]);
  for (const bad of [{ ...input, from: -1 }, { ...input, head: 7 }, { ...input, size: 10 }, { ...input, origin: "x" }, "text"]) await all.post({ start: 60, input: bad }, leave.signal);
  assert.ok(all.started.length === 6 && all.started.slice(1).every(({ origin }) => origin === undefined), "such a header is not used");
  leave.abort();
  const plain = await noted(t, { request: film, works: ({ origin }) => origin === undefined });
  const response = await plain.post({ start: 60, copyVideo: true, input }, AbortSignal.timeout(5000));
  assert.equal(response.status, 200); await response.body.cancel();
  assert.deepEqual(plain.started.map(({ copyVideo, origin }) => [copyVideo, origin]), [[true, 0.04], [false, 0.04], [true, undefined]]);
  assert.notEqual(plain.started[1].url, plain.started[2].url);
});

test("a film that the provider has replaced is converted afresh, and TesPlay learns of it", async (t) => {
  const service = await noted(t, { works: ({ origin }) => origin === undefined, reads: true, request: async (_url, { headers }) => Object.assign(Readable.from([Buffer.alloc(188, 0x47)]), { statusCode: 206, headers: { "content-range": `${headers.Range.replace("=", " ")}1999/2000` } }) });
  const response = await service.post({ start: 60, copyVideo: true, input });
  assert.equal(response.status, 200); assert.equal(response.headers.get("x-tesplay-replaced"), "1"); await response.body.cancel();
  // What was decided about the picture was decided about another file.
  assert.deepEqual(service.started.map(({ copyVideo, origin }) => [copyVideo, origin]), [[true, 0.04], [false, undefined]]);
  assert.notEqual(service.started[0].url, service.started[1].url);
  const same = await service.post({ start: 60, copyVideo: true });
  assert.equal(same.headers.get("x-tesplay-replaced"), null); assert.equal(service.started[2].copyVideo, true); await same.body.cancel();
});

test("a provider that accepts the connection and then says nothing is given up after a while", async (t) => {
  const service = await noted(t, { stalls: true, firstBytesMs: 300 }), began = performance.now();
  const response = await service.post({ start: 60, copyVideo: true });
  assert.equal(response.status, 502); assert.match((await response.json()).error, /could not be converted/);
  assert.ok(performance.now() - began < 2000); assert.equal(service.started.length, 1, "nor is it asked in another way");
  assert.equal(service.running.size, 0); assert.equal(service.relay.open, 0);
});

test("another place in a film waits until the conversion before has let go of the provider", async (t) => {
  const service = await noted(t, { limit: 1 });
  const first = await service.post({ start: 60, viewer: "someone" });
  assert.equal(first.status, 200);
  const second = await service.post({ start: 900, viewer: "someone" });
  assert.equal(second.status, 200, "not refused for the limit of one");
  assert.deepEqual(service.started.map(({ start }) => start), [60, 900]); assert.equal(service.running.size, 1); assert.equal(service.relay.open, 1);
  assert.equal((await service.post({ start: 60, viewer: "someone else" })).status, 503);
  await first.body.cancel().catch(() => {}); await second.body.cancel();
});

test("a film the provider refuses is said to be refused, after one try and without blaming the way it was converted", async (t) => {
  let status = 404;
  const service = await noted(t, { reads: true, works: () => status === 200, request: async () => Object.assign(Readable.from([]), { statusCode: status, headers: {} }) });
  const answer = await service.post({ start: 60, copyVideo: true, input });
  assert.equal(answer.status, 502); assert.match((await answer.json()).error, /provider returned HTTP 404/); assert.equal(service.started.length, 1);
  status = 200;
  await (await service.post({ start: 60, copyVideo: true })).body.cancel();
  assert.equal(service.started[1].copyVideo, true, "the picture may still be passed through next time");
});

test("the service converts the film's own header and the bytes after it, over one connection", { skip: !hasFfmpeg }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tesplay-excerpt-")), source = join(directory, "film.mkv");
  t.after(() => rm(directory, { recursive: true, force: true }));
  await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25", "-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", "20", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-g", "50", "-c:a", "ac3", source], { timeout: 60_000 });
  const bytes = await readFile(source); let facts;
  const { starts, cues, rest } = await readFilmOpening(async (from) => ({ total: bytes.length, identity: "same", close() {}, body: (async function* () { yield bytes.subarray(from); })() }), () => {}, { header: (found) => { facts = found; } });
  rest?.connection.close();
  const map = filmMap({ ...facts, starts }); map.cues = readCues(cues, map);
  const { head, from } = filmExcerpt(map, 12), asked = [];
  const provider = await serve(t, (req, res) => {
    asked.push(req.headers.range);
    const start = Number(/\d+/.exec(req.headers.range)[0]);
    res.writeHead(206, { "content-type": "video/x-matroska", "content-range": `bytes ${start}-${bytes.length - 1}/${bytes.length}` }).end(bytes.subarray(start));
  });
  const relay = createInputRelay({ request: (url, options) => new Promise((resolve, reject) => { http.request(new URL(new URL(url).pathname, provider), { headers: options.headers, signal: options.signal, agent: false }, resolve).on("error", reject).end(); }) });
  t.after(() => relay.close());
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder: createTranscoder({ encoder: "software", limit: 1 }), relay, probe: createFileProbe() }));
  const convert = async (payload) => {
    const response = await fetch(base + "/transcode", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ url: "http://203.0.113.9/movie/u/p/1.mkv", mode: "vod", start: 12, height: 1080, ...payload }) }), output = join(directory, "out.ts");
    assert.equal(response.status, 200);
    await writeFile(output, Buffer.from(await response.arrayBuffer()));
    return Number(JSON.parse((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", output])).stdout).format.duration);
  };
  const sent = { head: head.toString("base64"), from, size: bytes.length, origin: map.origin };
  assert.ok(Math.abs(await convert({ input: sent }) - 8) < 0.2); assert.deepEqual(asked, [`bytes=${from}-`]);
  // The provider has another file there now: the conversion reads that one from its front.
  asked.length = 0;
  assert.ok(Math.abs(await convert({ input: { ...sent, size: bytes.length + 1 } }) - 8) < 0.2); assert.equal(asked[1], "bytes=0-");
});
