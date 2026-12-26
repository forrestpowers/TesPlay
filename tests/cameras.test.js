import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAvcSps } from "../node_modules/mediabunny/dist/modules/src/codec-data.js";
import { createOrderWriter, inOrder } from "../server/camera-order.js";
import { assertCameraHost, cameraStill, cameraStream, cameraTrouble, createCameraProbe, createCameraStill, planCamera, withoutAddress } from "../server/camera-input.js";
import express from "express";
import { registerCameraRoutes } from "../server/cameras.js";
import { createApp } from "../server/index.js";
import { createTranscoder, transcodeArguments } from "../server/transcoder.js";
import { createTranscoderHandler } from "../server/transcoder-service.js";
import { startCamera } from "./rtsp-camera.js";

const TOKEN = "t".repeat(32);
const listen = async (handler) => { const server = http.createServer(handler); await new Promise((done) => server.listen(0, "127.0.0.1", done)); return { port: server.address().port, close: () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); } }; };
/** The transcoder with a camera on this machine, which it refuses otherwise. */
const service = ({ openable = async (address) => new URL(address), ...options } = {}) => {
  return listen(createTranscoderHandler({ token: TOKEN, transcoder: createTranscoder({ limit: 8 }), log: { warn: (line) => options.lines?.push(line) },
    cameras: { openable, probe: createCameraProbe(), still: createCameraStill({ openable }) }, ...options }));
};
const ask = (port, path, body, signal) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body), signal });
/** The first of a stream, and what ffprobe finds in it. */
async function begins(response, bytes) {
  const parts = []; let size = 0;
  for await (const part of response.body) { parts.push(part); size += part.length; if (size >= bytes) break; }
  const report = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,height", "-of", "json", "pipe:0"], { input: Buffer.concat(parts) });
  return JSON.parse(report.stdout).streams.map(({ codec_name, height }) => height ? `${codec_name} ${height}` : codec_name);
}

test("a camera's address leads into the home network and nowhere else", async () => {
  assert.equal(cameraStream(" rtsps://192.168.1.1:7441/abc?enableSrtp ").toString(), "rtsps://192.168.1.1:7441/abc");
  assert.equal(cameraStream("rtsp://me:secret@192.168.1.20:8554/yard?prebuffer=0").toString(), "rtsp://me:secret@192.168.1.20:8554/yard?prebuffer=0");
  for (const address of ["", "file:///etc/passwd", "http://192.168.1.20/", "concat:rtsp://192.168.1.20/", "-i"]) assert.throws(() => cameraStream(address), { status: 400 });
  for (const host of ["localhost", "127.0.0.1", "169.254.169.254", "[::1]", "0.0.0.0", "metadata.google.internal"]) {
    assert.throws(() => cameraStream(`rtsp://${host}:554/x`), /not localhost/);
    assert.throws(() => cameraStill(`http://${host}/x.jpg`), /not localhost/);
  }
  const { url, headers } = cameraStill("http://me:p%40ss@192.168.1.20/x.jpg");
  assert.equal(url.toString(), "http://192.168.1.20/x.jpg");
  assert.equal(headers.Authorization, `Basic ${Buffer.from("me:p@ss").toString("base64")}`);
  await assert.rejects(assertCameraHost(new URL("rtsp://camera.test/x"), async () => [{ address: "127.0.0.1" }]), /not allowed/);
  await assert.rejects(assertCameraHost(new URL("rtsp://camera.test/x"), async () => { throw new Error(); }), /IP address/);
  await assertCameraHost(new URL("rtsp://camera.test/x"), async () => [{ address: "192.168.1.20" }]);
});

test("H.264 passes through where it fits, and everything else is converted", () => {
  const camera = (codec, height, fps = 15) => ({ video: { codec, height, fps, eightBit: true, progressive: true, ordered: true } });
  assert.deepEqual(planCamera(camera("h264", 2160), null), { copyVideo: true, ordered: true, height: 1080, fps: 15 });
  assert.deepEqual(planCamera(camera("h264", 1080), 720), { copyVideo: false, ordered: false, height: 720, fps: 15 });
  assert.equal(planCamera(camera("h264", 480), 720).copyVideo, true);
  assert.equal(planCamera(camera("h264", 480, 60), 720).copyVideo, false);
  assert.deepEqual(planCamera(camera("hevc", 1440, 60), null), { copyVideo: false, ordered: false, height: 1080, fps: 30 });
  assert.equal(planCamera(camera("h264", 480), 720, { passthrough: false }).copyVideo, false);
  for (const encoder of ["vaapi", "vaapi-lp", "software"]) {
    const given = transcodeArguments({ encoder, camera: "rtsp://192.168.1.20/x" });
    assert.equal(given[given.indexOf("-i") + 1], "rtsp://192.168.1.20/x");
    assert.equal(given[given.indexOf("-rtsp_transport") + 1], "tcp");
    assert.ok(!given.includes("pipe:0"));
  }
});

test("a passed-through picture's header says that nothing has to be put in order", () => {
  const ue = (value) => { const digits = (value + 1).toString(2); return "0".repeat(digits.length - 1) + digits; };
  const bytes = (bits) => Buffer.from(bits.padEnd(Math.ceil(bits.length / 8) * 8, "0").match(/.{8}/g).map((byte) => parseInt(byte, 2)));
  // As a camera from Scrypted sends it: 1280x720, Main, level 5.1, one reference, a clock rate and nothing about the order.
  const size = `${ue(1)}0${ue(79)}${ue(44)}1` + "10", clock = "1" + (1000).toString(2).padStart(32, "0") + (20000).toString(2).padStart(32, "0") + "0";
  const plain = bytes("01100111" + "01001101" + "00000000" + "00110011" + ue(0) + ue(0) + ue(0) + ue(4) + size + "1" + "0000" + clock + "00" + "0" + "0" + "1");
  const escaped = Buffer.from([...plain].flatMap((byte, i, all) => i > 1 && !all[i - 1] && !all[i - 2] && byte <= 3 ? [3, byte] : [byte]));
  const fixed = inOrder(escaped), told = parseAvcSps(fixed);
  assert.ok(fixed.length <= escaped.length);
  assert.deepEqual([told.codedWidth, told.codedHeight, told.numReorderFrames, told.maxDecFrameBuffering], [1280, 720, 0, 1]);
  assert.equal(parseAvcSps(escaped).maxDecFrameBuffering, 16);
  assert.equal(inOrder(fixed), null); assert.equal(inOrder(Buffer.from([0x67, 77])), null);
  // Inside MPEG-TS everything else stays where it is, however the bytes arrive.
  const packet = Buffer.alloc(188, 0xab), start = [0, 0, 1], picture = [...start, 0x65, 1, 2, 3];
  Buffer.from([0x47, 0x41, 0, 0x10, ...start, 0xe0, 0, 0, 0x80, 0x80, 5, 1, 1, 1, 1, 1, ...start, 9, 0xf0, 0, ...start, ...escaped, ...start, 0x68, 7, ...picture]).copy(packet);
  const given = Buffer.concat([packet, Buffer.from(packet)]), write = createOrderWriter(), out = Buffer.concat([given.subarray(0, 100), given.subarray(100, 250), given.subarray(250)].map((part) => write(Buffer.from(part))));
  assert.equal(out.length, given.length);
  assert.ok(out.includes(Buffer.concat([Buffer.from(start), fixed, Buffer.from([...start, 0x68, 7, ...picture])])));
  assert.ok(!out.includes(escaped)); assert.deepEqual(out.subarray(0, 188), out.subarray(188));
});

test("messages and the log never hold a camera's address", () => {
  const said = "[tcp @ 0x1] Connection to tcp://192.168.1.20:554?timeout=0 failed: Connection refused\nrtsp://me:secret@192.168.1.20/x: Connection refused";
  assert.match(cameraTrouble(said), /does not answer/);
  assert.match(cameraTrouble("Server returned 401 Unauthorized"), /login/);
  assert.match(cameraTrouble("method DESCRIBE failed: 404 Not Found"), /does not know this address/);
  assert.doesNotMatch(withoutAddress(said), /secret|192\.168/);
});

test("the transcoder opens cameras in H.264 and H.265, with and without sound", { timeout: 60000 }, async (t) => {
  const lines = [], transcoder = await service({ lines });
  t.after(() => transcoder.close());
  const watch = async (options, height, bytes = 250_000) => {
    const camera = await startCamera(options), stop = new AbortController();
    try {
      const response = await ask(transcoder.port, "/transcode", { url: camera.url, camera: true, ...(height ? { height } : {}) }, stop.signal);
      if (response.status !== 200) return [response.status, (await response.json()).error];
      return await begins(response, bytes);
    } finally { stop.abort(); await camera.close(); }
  };
  // Two at a time: each camera is a program that makes a picture.
  const [light, heavy] = await Promise.all([
    watch({ size: "640x360" }, null, 150_000), watch({ codec: "libx265", size: "640x480", fps: 10 }, 360, 150_000)]);
  const [silent, login] = await Promise.all([watch({ size: "640x360", audio: null }, null, 150_000), watch({ login: "me:secret" }, null, 150_000)]);
  const wrong = await (async () => { const camera = await startCamera({ login: "me:secret" }); try { const response = await ask(transcoder.port, "/transcode", { url: camera.url.replace("secret", "guess"), camera: true }); return [response.status, (await response.json()).error]; } finally { await camera.close(); } })();
  assert.deepEqual(light, ["h264 360", "aac"]);
  assert.deepEqual(heavy, ["h264 360", "aac"]);
  assert.deepEqual(silent, ["h264 360"]);
  assert.deepEqual(login, ["h264 360", "aac"]);
  assert.deepEqual([wrong[0], /login/.test(wrong[1])], [502, true]);
  assert.ok(!lines.some((line) => /secret|guess|127\.0\.0\.1/.test(line)), lines.join("\n"));
});

test("a camera whose last seconds come at once begins at one time, with picture and sound together", { timeout: 40000 }, async () => {
  const times = async (copyVideo) => {
    const camera = await startCamera({ fps: 10, keyEvery: 4, burst: 4, audio: "aac", rate: 16000 }), parts = [];
    const job = createTranscoder().start({ camera: camera.url, copyVideo, profile: { height: 360, fps: 10, videoKbps: 750, audioKbps: 96 } });
    job.output.on("data", (part) => parts.push(part));
    setTimeout(job.stop, 5000);
    await job.exit; await camera.close();
    const said = spawnSync("ffprobe", ["-v", "error", "-show_entries", "packet=codec_type,pts_time", "-of", "csv=p=0", "pipe:0"], { input: Buffer.concat(parts) }).stdout.toString();
    return said.trim().split("\n").map((line) => line.split(",")).map(([kind, time]) => [kind, Number(time)]);
  };
  for (const packets of await Promise.all([times(true), times(false)])) {
    const at = {};
    let apart = 0;
    for (const [kind, time] of packets) { at[kind] = time; if (at.video && at.audio) apart = Math.max(apart, Math.abs(at.video - at.audio)); }
    // Before time zero would be a day from now in MPEG-TS.
    assert.ok(packets.length > 100 && packets.every(([, time]) => time > 0.9 && time < 60));
    assert.ok(apart < 1.5, `picture and sound are ${apart} s apart`);
  }
  for (const copyVideo of [true, false]) { const given = transcodeArguments({ camera: "rtsp://192.168.1.20/x", copyVideo }); assert.equal(given[given.indexOf("-output_ts_offset") + 1], "1"); }
});

test("a still comes from the screenshot's address made small, or out of the stream", { timeout: 40000 }, async (t) => {
  const large = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=2560x1440", "-frames:v", "1", "-f", "mjpeg", "pipe:1"], { maxBuffer: 1e8 }).stdout;
  let asked;
  const request = async (url, options) => { asked = { url: url.toString(), ...options }; const { Readable } = await import("node:stream"); return Object.assign(Readable.from([url.pathname === "/page" ? Buffer.from("<html>") : large]), { statusCode: url.pathname === "/closed" ? 401 : 200, headers: {} }); };
  const openable = async (address) => new URL(address), still = createCameraStill({ request, openable });
  const size = (picture) => spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height", "-of", "csv=p=0", "pipe:0"], { input: picture }).stdout.toString().trim();
  assert.equal(size(await still({ url: "https://me:secret@192.168.1.20/x.jpg" })), "mjpeg,800,450");
  assert.equal(asked.url, "https://192.168.1.20/x.jpg");
  assert.deepEqual([asked.ownCertificate, asked.allowedPrivateHosts], [true, ["192.168.1.20"]]);
  await assert.rejects(still({ url: "http://192.168.1.20/page" }), /does not give a picture/);
  await assert.rejects(still({ url: "http://192.168.1.20/closed" }), /refuses the login/);
  const cameras = await Promise.all([1, 2, 3, 4].map(() => startCamera({ codec: "libx264" })));
  t.after(() => Promise.all(cameras.map((camera) => camera.close())));
  for (const picture of await Promise.all(cameras.map(({ url }) => still({ stream: url })))) assert.equal(size(picture), "mjpeg,640,360");
});

test("cameras belong to one profile of the owner, and their addresses stay on the server", { timeout: 60000 }, async (t) => {
  const camera = await startCamera({});
  // The transcoder finds the camera on this machine under the address it was saved with.
  const opened = [], transcoder = await service({ openable: async (address) => { opened.push(address); return new URL(camera.url); } });
  const original = http.request;
  http.request = (url, options, callback) => original(new URL(`http://127.0.0.1:${transcoder.port}${url.pathname}`), { ...options, agent: false, lookup: undefined }, callback);
  const dataDir = await mkdtemp(join(tmpdir(), "tesplay-cameras-"));
  process.env.TRANSCODER_URL = "http://203.0.113.40:4190"; process.env.TRANSCODER_TOKEN = TOKEN;
  const instance = await createApp({ dataDir, setupToken: "fixture-owner-setup", quiet: true });
  delete process.env.TRANSCODER_URL; delete process.env.TRANSCODER_TOKEN;
  const server = await listen(instance.app);
  t.after(async () => { http.request = original; await server.close(); instance.close(); await transcoder.close(); await camera.close(); await rm(dataDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.port}`;
  const client = () => { let cookie = ""; return async (path, body, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(`${base}/api${path}`, { method, headers: { origin: base, cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (response.headers.get("set-cookie")) cookie = response.headers.get("set-cookie").split(";", 1)[0];
    const kind = response.headers.get("content-type") || "";
    return { status: response.status, kind, body: kind.includes("json") ? await response.json() : response };
  }; };
  const owner = client(), other = client();
  assert.equal((await owner("/auth/setup", { username: "owner", name: "Owner", password: "a long password 1", setupToken: "fixture-owner-setup" })).status, 201);
  const secret = "rtsp://me:hush-hush@192.168.1.20:8554/driveway";
  let answer = await owner("/cameras", { cameras: [{ title: "Driveway", stream: secret, still: "http://192.168.1.21/pic?token=hush-hush" }, { title: "Yard", stream: "rtsp://192.168.1.20:8555/yard" }] }, "PUT");
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const [driveway, yard] = answer.body.cameras;
  assert.deepEqual({ ...driveway, id: 0 }, { id: 0, title: "Driveway", host: "192.168.1.20:8554", stillHost: "192.168.1.21" });
  assert.ok(!JSON.stringify(answer.body).includes("hush"));
  for (const file of await readdir(dataDir)) if (file.includes("sqlite")) assert.ok(!(await readFile(join(dataDir, file))).includes("hush-hush"), file);
  // Another order and title: the addresses stay. The screenshot's goes when that is asked for.
  answer = await owner("/cameras", { cameras: [{ id: yard.id, title: "Garden" }, { id: driveway.id, title: "Driveway", still: null }] }, "PUT");
  assert.deepEqual(answer.body.cameras, [{ id: yard.id, title: "Garden", host: "192.168.1.20:8555" }, { id: driveway.id, title: "Driveway", host: "192.168.1.20:8554" }]);
  for (const [cameras, status] of [[[{ title: "New" }], 400], [[{ title: "Here", stream: "rtsp://127.0.0.1/x" }], 400], [[{ id: "none", title: "x" }], 409], [[{ title: "", stream: secret }], 400], ["x", 400]])
    assert.equal((await owner("/cameras", { cameras }, "PUT")).status, status);
  assert.equal((await owner("/cameras")).body.cameras.length, 2);
  // The picture and the stream come through the transcoder.
  const still = await owner(`/cameras/${yard.id}/still`);
  assert.deepEqual([still.status, still.kind], [200, "image/jpeg"]);
  assert.equal(Buffer.from(await still.body.arrayBuffer()).readUInt16BE(0), 0xffd8);
  await (await owner(`/cameras/${yard.id}/still`)).body.arrayBuffer();
  assert.deepEqual(opened, ["rtsp://192.168.1.20:8555/yard"], "a picture from a moment ago serves the next screen, too");
  const native = (await owner(`/cameras/${driveway.id}/playback`)).body, small = (await owner(`/cameras/${driveway.id}/playback?carHeight=480`)).body;
  assert.deepEqual([native.streamKind, native.isLive, native.carMode, native.compatibility], ["continuous-ts", true, true, undefined]);
  assert.deepEqual([small.compatibility, small.carModeHeight], ["video", 480]);
  assert.ok(!JSON.stringify([native, small]).includes("192.168"));
  const stream = await owner(native.url.replace("/api", ""));
  assert.deepEqual([stream.status, stream.kind], [200, "video/mp2t"]);
  assert.deepEqual(await begins(stream.body, 250_000), ["h264 360", "aac"]);
  assert.equal(opened.at(-1), secret);
  // Another profile has its own, and does not get at these.
  const profiles = (await owner("/profiles", { name: "Kids" })).body, kids = profiles.profiles.find(({ name }) => name === "Kids");
  await owner(`/profiles/${kids.id}/select`, {});
  assert.deepEqual((await owner("/cameras")).body.cameras, []);
  assert.equal((await owner(`/cameras/${yard.id}/still`)).status, 404);
  assert.equal((await owner(`/cameras/${yard.id}/playback`)).status, 404);
  await owner(`/profiles/${profiles.activeProfileId}/select`, {});
  assert.equal((await other("/cameras")).status, 401);
  const account = await owner("/accounts", { username: "guest", name: "Guest", password: "a long password 2", role: "member" });
  assert.equal(account.status, 201, JSON.stringify(account.body));
  assert.equal((await other("/auth/login", { username: "guest", password: "a long password 2" })).status, 200);
  assert.equal((await other("/cameras")).status, 403);
  assert.equal((await other(`/cameras/${yard.id}/still`)).status, 403);
});

test("a transcoder from before there were cameras is named as the reason", async (t) => {
  const app = express(), media = { carModeAvailable: true, transcoderState: async () => ({ up: true, cameras: false }), register: () => "/x" };
  registerCameraRoutes(app, { cameras: { get: () => ({ id: "1", stream: "rtsp://192.168.1.20/x" }), list: () => [] }, media, requireOwner: (_req, _res, next) => next(), getProfileId: () => "p" });
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: error.message }));
  const server = await listen(app);
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.port}/api/cameras/1/playback`);
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Rebuild it/);
});
