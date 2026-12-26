import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { PassThrough, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { browserBegins, describeProbe, keyframeProbeArguments, lightEnough, liveProbeArguments, tonemapChoices, transcodeArguments, DEFAULT_PROFILE } from "../server/transcoder.js";
import { createInputRelay, createLiveProbe, createTranscoderHandler, transcoderConfig } from "../server/transcoder-service.js";
import { planTitleConversion } from "../server/providers.js";

const TOKEN = "passthrough-test-token-0123456789";
async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}
const packet = Buffer.alloc(188, 0x47);
/** A job that produces one packet, or none and fails. */
const job = (works) => {
  const output = Readable.from(works ? [packet] : []);
  return { output, stop() {}, exit: new Promise((resolve) => output.once("end", () => setTimeout(() => resolve({ code: works ? 0 : 1, stderr: works ? "" : "filter failed" }), 5))) };
};
const light = { bitrateKbps: 2500, video: { codec: "h264", height: 720, fps: 25, eightBit: true, progressive: true, hdr: null }, audio: { codec: "aac" } };

test("a probe reports what pass-through and colour conversion need", () => {
  const probe = describeProbe({ format: { duration: "5400", bit_rate: "2515912" }, streams: [
    { codec_type: "video", codec_name: "h264", height: 720, avg_frame_rate: "25/1", pix_fmt: "yuv420p", field_order: "progressive" }, { codec_type: "audio", codec_name: "ac3" }] });
  assert.deepEqual(probe, { container: null, durationSeconds: 5400, bitrateKbps: 2516, video: { codec: "h264", height: 720, fps: 25, eightBit: true, progressive: true, hdr: null }, audio: { codec: "ac3" } });
  const hdr = (transfer) => describeProbe({ streams: [{ codec_type: "video", codec_name: "hevc", pix_fmt: "yuv420p10le", color_transfer: transfer }] }).video;
  assert.equal(hdr("smpte2084").hdr, "pq"); assert.equal(hdr("arib-std-b67").hdr, "hlg"); assert.equal(hdr("bt709").hdr, null);
  assert.equal(hdr("smpte2084").eightBit, false);
  // A live stream is only called progressive when the stream says so; a file without the field is.
  const unknown = { streams: [{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p" }] };
  assert.equal(describeProbe(unknown, { live: true }).video.progressive, false);
  assert.equal(describeProbe(unknown).video.progressive, true);
  assert.equal(describeProbe({ streams: [{ codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", field_order: "tt" }] }).video.progressive, false);
});

test("a picture is passed through only when it is already as light as car mode would make it", () => {
  assert.equal(lightEnough(light, 720), true);
  assert.equal(lightEnough(light, 480), false, "taller than asked");
  const not = (change, why) => assert.equal(lightEnough({ ...light, ...change.top, video: { ...light.video, ...change.video } }, 720), false, why);
  not({ video: { codec: "hevc" } }, "not H.264"); not({ video: { fps: 59.94 } }, "60 fps"); not({ video: { fps: null } }, "unknown frame rate");
  not({ video: { eightBit: false } }, "10-bit"); not({ video: { progressive: false } }, "interlaced"); not({ video: { height: 1080 } }, "1080p");
  not({ top: { bitrateKbps: 6000 } }, "twice the car mode bitrate"); not({ top: { bitrateKbps: null } }, "unknown bitrate");
  assert.equal(lightEnough({ ...light, bitrateKbps: 1600, video: { ...light.video, height: 480 } }, 480), true);
  assert.equal(lightEnough(null, 720), false);
});

test("titles are played directly, passed through or converted, whichever does the least work", () => {
  const ac3 = { ...light, audio: { codec: "ac3" } };
  assert.equal(planTitleConversion(light, null), null, "native: plays directly");
  assert.deepEqual(planTitleConversion(light, 720), { direct: true, carModeHeight: 720 }, "car mode on a light title: still direct");
  assert.deepEqual(planTitleConversion(light, 480), { height: 480, carModeHeight: 480 }, "smaller than the title: converted");
  assert.deepEqual(planTitleConversion(ac3, null), { height: 1080, copyVideo: true }, "only the sound is in the way");
  assert.deepEqual(planTitleConversion(ac3, 720), { height: 720, copyVideo: true, carModeHeight: 720 });
  assert.equal(planTitleConversion(ac3, null, { dolby: true }), null, "the browser decodes the sound: plays directly");
  assert.deepEqual(planTitleConversion(ac3, 720, { dolby: true }), { direct: true, carModeHeight: 720 });
  assert.deepEqual(planTitleConversion(ac3, 480, { dolby: true }), planTitleConversion(ac3, 480), "too large for this size either way");
  const heavy = { bitrateKbps: 9000, video: { codec: "h264", height: 1080, fps: 23.976, eightBit: true, progressive: true, hdr: null }, audio: { codec: "eac3" } };
  assert.deepEqual(planTitleConversion(heavy, null), { height: 1080, copyVideo: true }, "native keeps the full-size picture");
  assert.deepEqual(planTitleConversion(heavy, 720), { height: 720, carModeHeight: 720 });
  const hdr = { bitrateKbps: 16000, video: { codec: "hevc", height: 2160, fps: 23.976, eightBit: false, progressive: true, hdr: "pq" }, audio: { codec: "eac3" } };
  assert.deepEqual(planTitleConversion(hdr, null), { height: 1080, hdr: "pq" });
  assert.deepEqual(planTitleConversion(hdr, 720), { height: 720, hdr: "pq", carModeHeight: 720 });
  assert.deepEqual(planTitleConversion({ ...ac3, video: { ...ac3.video, eightBit: false } }, null), { height: 1080 }, "10-bit H.264 is re-encoded");
  // A picture that the browser cannot begin with at this place is made anew, whatever else would do.
  const anew = { anew: true };
  assert.deepEqual(planTitleConversion(light, null, anew), { height: 1080 }); assert.deepEqual(planTitleConversion(ac3, null, { ...anew, dolby: true }), { height: 1080 });
  assert.deepEqual(planTitleConversion(light, 720, anew), { height: 720, carModeHeight: 720 }); assert.deepEqual(planTitleConversion(ac3, 720, anew), { height: 720, carModeHeight: 720 });
  assert.deepEqual(planTitleConversion(hdr, null, anew), planTitleConversion(hdr, null)); assert.equal(planTitleConversion(null, null, anew), null);
});

test("a passed-through picture is copied, with the sound still converted", () => {
  const live = transcodeArguments({ encoder: "vaapi-lp", copyVideo: true });
  assert.equal(live[live.indexOf("-c:v") + 1], "copy");
  assert.equal(live[live.indexOf("-c:a") + 1], "aac");
  for (const unused of ["-vf", "-b:v", "-init_hw_device", "-hwaccel"]) assert.equal(live.includes(unused), false, `${unused} is not needed for a copy`);
  assert.deepEqual(live.slice(live.indexOf("-protocol_whitelist"), live.indexOf("-protocol_whitelist") + 2), ["-protocol_whitelist", "pipe"], "still pipes only");
  const file = transcodeArguments({ encoder: "vaapi", copyVideo: true, source: { url: "http://127.0.0.1:9/x", start: 30.03 } });
  assert.deepEqual(file.slice(file.indexOf("-noaccurate_seek"), file.indexOf("-i")), ["-noaccurate_seek", "-ss", "30.031"], "starts on the keyframe itself, sound included");
  assert.equal(file[file.indexOf("-c:v") + 1], "copy");
  assert.ok(keyframeProbeArguments("http://127.0.0.1:9/x", 37).includes("37.000%+#1"));
  assert.ok(liveProbeArguments().includes("pipe:0"));
});

test("HDR titles have their colours converted on the GPU, on the processor, or as before", () => {
  assert.deepEqual(tonemapChoices("vaapi-lp", "pq"), ["vaapi", "software", null]);
  assert.deepEqual(tonemapChoices("vaapi", "hlg"), ["software", null], "the GPU's tone mapping is HDR10 only");
  assert.deepEqual(tonemapChoices("software", "pq"), ["software", null]);
  assert.deepEqual(tonemapChoices("vaapi", undefined), [null]);
  assert.deepEqual(tonemapChoices("vaapi", "anything"), [null]);
  const source = { url: "http://127.0.0.1:9/x", start: 0 }, profile = { ...DEFAULT_PROFILE, fps: null };
  const vf = (options) => { const args = transcodeArguments({ source, profile, ...options }); return args[args.indexOf("-vf") + 1]; };
  assert.equal(vf({ encoder: "vaapi-lp", tonemap: "vaapi" }), "format=p010le|vaapi,hwupload,scale_vaapi=w=-2:h=min(ih\\,720),tonemap_vaapi=format=nv12:t=bt709:m=bt709:p=bt709");
  assert.match(vf({ encoder: "vaapi", tonemap: "software" }), /^format=p010le\|vaapi,hwupload,scale_vaapi=w=-2:h=min\(ih\\,720\),hwdownload,format=p010le,zscale=t=linear.*tonemap=tonemap=mobius.*,format=nv12,hwupload$/);
  assert.match(vf({ encoder: "software", tonemap: "software" }), /scale=w=-2:h=min\(ih\\,720\),zscale=t=linear.*zscale=t=bt709:m=bt709:r=tv,format=yuv420p$/);
  assert.equal(vf({ encoder: "vaapi-lp" }), "format=nv12|vaapi,hwupload,scale_vaapi=w=-2:h=min(ih\\,720):format=nv12", "ordinary titles convert exactly as before");
});

test("a file conversion falls back when passing through or colour conversion fails", async (t) => {
  const started = [];
  const failing = new Set(["copy", "vaapi"]);
  const transcoder = { encoder: "vaapi-lp", active: 0, limit: 3, start({ copyVideo, tonemap }) {
    const way = copyVideo ? "copy" : tonemap || "plain";
    started.push(way);
    return job(!failing.has(way));
  } };
  const relay = createInputRelay({ request: async () => { throw new Error("not used"); } });
  t.after(() => relay.close());
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder, relay, log: {} }));
  const post = async (body) => { const response = await fetch(`${base}/transcode`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ mode: "vod", ...body }) }); await response.arrayBuffer(); return response.status; };
  const hdr = { url: "http://203.0.113.9/movie/u/p/1.mkv", hdr: "pq" };
  assert.equal(await post(hdr), 200);
  assert.deepEqual(started.splice(0), ["vaapi", "software"], "the GPU's way failed, the processor's worked");
  assert.equal(await post(hdr), 200);
  assert.equal(await post(hdr), 200);
  assert.deepEqual(started.splice(0), ["vaapi", "software", "software"], "a way that never worked is skipped after failing twice");
  const copy = { url: "http://203.0.113.9/movie/u/p/2.mp4", copyVideo: true };
  assert.equal(await post(copy), 200);
  assert.equal(await post(copy), 200);
  assert.deepEqual(started.splice(0), ["copy", "plain", "plain"], "a title that could not be passed through is converted, and not tried again for a while");
  failing.clear();
  assert.equal(await post({ url: "http://203.0.113.9/movie/u/p/3.mp4", copyVideo: true }), 200);
  assert.equal(await post({ url: "http://203.0.113.9/movie/u/p/4.mkv" }), 200);
  assert.deepEqual(started.splice(0), ["copy", "plain"]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(relay.open, 0, "relay addresses are released");
});

test("a film that could not be read to its end does not end like one", async (t) => {
  const packets = 40, transcoder = { encoder: "software", active: 0, limit: 3, start: () => { const output = Readable.from(Array.from({ length: packets }, () => packet)); return { output, stop() {}, exit: new Promise((resolve) => output.once("end", () => resolve({ code: 0, stderr: "" }))) }; } };
  let broken = false;
  const relay = { register: async () => ({ url: "http://127.0.0.1:1/film", replaced: false, refused: null, get broken() { return broken; }, release() {} }) };
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder, relay, log: {} }));
  const read = async () => {
    const response = await fetch(`${base}/transcode`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ mode: "vod", url: "http://203.0.113.9/movie/u/p/1.mkv" }) });
    let size = 0; try { for await (const chunk of response.body) size += chunk.length; } catch { return { size, whole: false }; }
    return { size, whole: true };
  };
  assert.deepEqual(await read(), { size: packets * 188, whole: true });
  broken = true; assert.deepEqual(await read(), { size: packets * 188, whole: false }, "all there is arrives, and then the connection breaks");
});

test("a live channel is inspected first: light pictures pass through, others are converted", async (t) => {
  const started = [];
  let received = 0;
  const transcoder = { encoder: "software", active: 0, limit: 3, start({ input, copyVideo }) {
    started.push(copyVideo);
    input.on("data", (chunk) => { received += chunk.length; });
    return job(true);
  } };
  let probe = light, probed = 0;
  const request = async () => Object.assign(Readable.from([packet, packet, packet]), { statusCode: 200, headers: { "content-type": "video/mp2t" } });
  const handler = (extra = {}) => createTranscoderHandler({ token: TOKEN, transcoder, request, liveProbe: async (head) => { probed += head.length; return probe; }, ...extra });
  const base = await serve(t, handler());
  const post = async (address, body = {}) => { const response = await fetch(`${address}/transcode`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ url: "http://203.0.113.5/live/u/p/1.ts", ...body }) }); await response.arrayBuffer(); return response.status; };
  assert.equal(await post(base), 200);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(probed, 3 * 188, "the channel's start was inspected");
  assert.equal(received, 3 * 188, "and still reached FFmpeg in full");
  assert.equal(await post(base, { height: 480 }), 200);
  probe = { ...light, video: { ...light.video, fps: 59.94 } };
  assert.equal(await post(base), 200);
  probe = null;
  assert.equal(await post(base), 200);
  assert.deepEqual(started.splice(0), [true, false, false, false], "720p30 passes through; a 480p request, 60 fps and an unreadable start are converted");
  const off = await serve(t, handler({ passthrough: false }));
  probe = light; probed = 0;
  assert.equal(await post(off), 200);
  assert.deepEqual([started.splice(0), probed], [[false], 0], "TRANSCODE_PASSTHROUGH=off converts everything without inspecting");
  assert.equal(transcoderConfig({}).passthrough, true);
  assert.equal(transcoderConfig({ TRANSCODE_PASSTHROUGH: "off" }).passthrough, false);
});

test("a recording begins at the second TesPlay asks for, and only one runs for a viewer", async (t) => {
  // The seconds are left out behind the converter: from a stream, FFmpeg cannot skip any before it.
  const args = transcodeArguments({ encoder: "vaapi-lp", skip: 41 });
  assert.ok(args.indexOf("-ss") > args.indexOf("-c:a")); assert.deepEqual(args.slice(args.indexOf("-ss"), args.indexOf("-ss") + 2), ["-ss", "41"]); assert.equal(args.at(-1), "pipe:1");
  assert.equal(transcodeArguments({ encoder: "vaapi-lp" }).includes("-ss"), false);
  const started = [], endless = () => { const output = new Readable({ read() {} }); output.push(packet); let over; return { output, exit: new Promise((resolve) => { over = resolve; }), stop() { output.destroy(); over({ code: 255 }); } }; };
  const transcoder = { encoder: "software", active: 0, limit: 3, start({ copyVideo, skip }) { const one = endless(); started.push({ copyVideo, skip, over: false }); const mine = started.at(-1); void one.exit.then(() => { mine.over = true; }); return one; } };
  let probe = null;
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder, prebufferMs: 5000, liveProbe: async () => probe, request: async () => Object.assign(Readable.from([packet]), { statusCode: 200, headers: { "content-type": "video/mp2t" } }) }));
  const post = (body) => fetch(`${base}/transcode`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ url: "http://203.0.113.5/timeshift/u/p/60/2026-12-26:20-00/1.ts", ...body }) });
  const began = performance.now(), first = await post({ recording: true, skip: 41, viewer: "me" });
  assert.ok(performance.now() - began < 3000, "nothing is held back: more follows at once"); assert.equal(first.headers.get("x-tesplay-skipped"), "41"); assert.equal(first.headers.get("content-type"), "video/mp2t");
  // The same viewer goes to another place: the first is over before the provider is asked again. Another viewer stays.
  const other = await post({ recording: true, skip: 900, viewer: "you" }), second = await post({ recording: true, viewer: "me" });
  assert.equal(other.headers.get("x-tesplay-skipped"), "120", "a minute of the archive's, and one more"); assert.equal(second.headers.get("x-tesplay-skipped"), null);
  assert.deepEqual(started.map(({ skip, over }) => [skip, over]), [[41, true], [120, false], [0, false]]);
  // Passed through, a picture begins where the provider's stream does.
  probe = light;
  const passed = await post({ recording: true, skip: 41, viewer: "me" }); assert.equal(passed.headers.get("x-tesplay-skipped"), null); assert.equal(started.at(-1).copyVideo, true);
  for (const { body } of [other, passed]) await body.cancel();
  await first.arrayBuffer().catch(() => {}); await second.arrayBuffer().catch(() => {});
});

test("who leaves while the start of a stream is looked at leaves no conversion behind", async (t) => {
  let looked, look, upstream;
  const started = [], transcoder = { encoder: "software", active: 0, limit: 3, start() { started.push(1); return job(true); } };
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder, liveProbe: () => { looked(); return new Promise((resolve) => { look = resolve; }); },
    request: async () => { upstream = new Readable({ read() {} }); upstream.push(Buffer.alloc(1024 * 1024, 0x47)); return Object.assign(upstream, { statusCode: 200, headers: { "content-type": "video/mp2t" } }); } }));
  for (const recording of [true, false]) {
    const looking = new Promise((resolve) => { looked = resolve; });
    const asked = http.request(`${base}/transcode`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } }).on("error", () => {}).end(JSON.stringify({ url: "http://203.0.113.5/live/u/p/1.ts", recording }));
    await looking; asked.destroy(); await new Promise((resolve) => setTimeout(resolve, 50));
    look(light); await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(started, []); assert.equal(upstream.destroyed, true, "the provider is let go");
  }
});

/** A recording's bytes that only say what time it is there, in milliseconds. */
const tick = (ms) => { const one = Buffer.alloc(188, 0xff); one[0] = 0x47; one[3] = 0x20; one[4] = 183; one[5] = 0x10; one.writeUInt32BE(ms * 45, 6); one[10] = 0x7e; return one; };

test("a slow provider has the time it needs for the seconds of a recording that are left out", async (t) => {
  let upstream, output;
  const transcoder = { encoder: "software", active: 0, limit: 3, start({ input }) { let over; output = new Readable({ read() {} }); const exit = new Promise((resolve) => { over = resolve; }); input.resume(); return { output, exit, stop() { input.destroy(); output.destroy(); over({ code: null }); } }; } };
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder, firstBytesMs: 200, log: {}, request: async () => Object.assign(upstream = new Readable({ read() {} }), { statusCode: 200, headers: { "content-type": "video/mp2t" } }) }));
  /** Sends a second of the recording every 40 ms, so many of them, and has the first converted bytes come after `gives`. */
  const open = async (seconds, gives = null) => {
    upstream = null; const began = performance.now(), response = fetch(`${base}/transcode`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ url: "http://203.0.113.5/timeshift/1.ts", recording: true, skip: 12 }) });
    while (!upstream) await new Promise((resolve) => setTimeout(resolve, 2));
    const own = upstream; let second = 0;
    const timer = setInterval(() => { if (second > seconds || own.destroyed) return clearInterval(timer); own.push(tick(second * 1000)); if (second++ === gives) output.push(packet); }, 40);
    const { status, body } = await response; await body.cancel(); clearInterval(timer);
    return { status, took: performance.now() - began };
  };
  assert.equal((await open(14, 13)).status, 200);
  const silent = await open(3); assert.equal(silent.status, 502, "a provider that sends nothing more is not waited for"); assert.ok(silent.took < 1500);
  const stuck = await open(100); assert.equal(stuck.status, 502, "nor a conversion that gives nothing when they are all there"); assert.ok(stuck.took < 2500, `${Math.round(stuck.took)} ms`);
});

test("a recording that ends within the seconds left out is no failure", async (t) => {
  let code = 0, broken = false;
  // Converts to the end of what comes, and has nothing to give.
  const transcoder = { encoder: "software", active: 0, limit: 3, start({ input }) { const output = Readable.from([]); return { output, stop() {}, exit: new Promise((resolve) => { input.resume(); for (const over of ["end", "error"]) input.once(over, () => resolve({ code, stderr: "" })); }) }; } };
  const request = async () => Object.assign(Readable.from((async function* () { yield packet; if (broken) throw new Error("broken off"); })()), { statusCode: 200, headers: { "content-type": "video/mp2t" } });
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder, request, log: {} }));
  const post = async (recording) => { const response = await fetch(`${base}/transcode`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ url: "http://203.0.113.5/timeshift/1.ts", recording, skip: 50 }) }); await response.arrayBuffer(); return response; };
  const nothing = await post(true); assert.equal(nothing.status, 204);
  assert.equal(nothing.headers.get("content-type"), "video/mp2t", "or an older TesPlay server takes it for a sign-in page");
  assert.equal((await post(false)).status, 502, "a channel has no end");
  broken = true; assert.equal((await post(true)).status, 502, "the provider broke off: there may be more");
  broken = false; code = 1; assert.equal((await post(true)).status, 502);
});

test("the end of a converted recording is told from a provider that breaks off", async (t) => {
  let length = "1000", broken = false;
  const transcoder = { encoder: "software", active: 0, limit: 3, start({ input }) { const output = new PassThrough(); return { output, stop() {}, exit: new Promise((resolve) => { input.on("data", () => output.write(packet)); for (const over of ["end", "error"]) input.once(over, () => { output.end(); setImmediate(resolve, { code: 0, stderr: "" }); }); }) }; } };
  const request = async () => Object.assign(Readable.from((async function* () { yield packet; await delay(20); if (broken) throw new Error("broken off"); })()), { statusCode: 200, headers: { "content-type": "video/mp2t", ...(length ? { "content-length": length } : {}) } });
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder, request, log: {} }));
  const post = async (recording) => { const response = await fetch(`${base}/transcode`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ url: "http://203.0.113.5/timeshift/1.ts", recording }) }); return [response.headers.get("x-tesplay-whole"), await response.arrayBuffer().then((body) => body.byteLength, () => "broken off")]; };
  assert.deepEqual(await post(true), ["1", 188]); assert.deepEqual(await post(false), [null, 188]);
  broken = true; assert.deepEqual(await post(true), ["1", "broken off"]);
  // Without a length nobody can tell: it ends as it always did.
  length = ""; assert.deepEqual(await post(true), [null, 188]);
});

test("a light picture that no browser can begin with is not passed through", async (t) => {
  // Parts of a picture by their number: 7 the header of a full picture, 5 one that nothing looks past, 1 any other.
  const parts = (...numbers) => Buffer.concat([packet, ...numbers.map((number) => Buffer.from([0, 0, 1, 0x60 | number, 1, 2, 3]))]);
  assert.equal(browserBegins(parts(9, 7, 8, 5, 1)), true); assert.equal(browserBegins(parts(9, 7, 8, 1, 9, 7, 8, 5)), true);
  assert.equal(browserBegins(parts(9, 7, 8, 6, 1)), false); assert.equal(browserBegins(parts(9, 1)), true, "no full picture has come yet"); assert.equal(browserBegins(Buffer.alloc(0)), true);
  const started = [], transcoder = { encoder: "software", active: 0, limit: 3, start({ copyVideo }) { started.push(copyVideo); return job(true); } };
  let head;
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder, liveProbe: async () => light, request: async () => Object.assign(Readable.from([head]), { statusCode: 200, headers: { "content-type": "video/mp2t" } }) }));
  for (head of [parts(7, 8, 5), parts(7, 8, 1)]) await (await fetch(`${base}/transcode`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ url: "http://203.0.113.5/live/u/p/1.ts" }) })).arrayBuffer();
  assert.deepEqual(started, [true, false]);
});

test("a channel's start is inspected as soon as enough of it is there", async (t) => {
  const began = [], transcoder = { encoder: "software", active: 0, limit: 3, start() { return job(true); } };
  let sent = 0;
  const base = await serve(t, createTranscoderHandler({ token: TOKEN, transcoder, liveProbe: async (head) => { began.push([head.length, performance.now() - sent]); return light; },
    // Three seconds of a small picture at once, and nothing more for a while.
    request: async () => { const channel = new Readable({ read() {} }); setTimeout(() => { sent = performance.now(); channel.push(tick(0)); channel.push(tick(1500)); channel.push(tick(3000)); }, 5); return Object.assign(channel, { statusCode: 200, headers: { "content-type": "video/mp2t" } }); } }));
  await (await fetch(`${base}/transcode`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ url: "http://203.0.113.5/live/u/p/1.ts" }) })).arrayBuffer();
  const [[size, waited]] = began; assert.equal(size, 3 * 188); assert.ok(waited < 1000, `${Math.round(waited)} ms`);
});

test("the live probe estimates the bitrate from the bytes held and the time they span", async () => {
  const report = { streams: [{ index: 0, codec_type: "video", codec_name: "h264", height: 720, avg_frame_rate: "30/1", pix_fmt: "yuv420p", field_order: "progressive" }, { index: 1, codec_type: "audio", codec_name: "aac" }],
    packets: [{ stream_index: 0, pts_time: "10.0" }, { stream_index: 1, pts_time: "9.0" }, { stream_index: 0, pts_time: "12.0" }] };
  let stdin;
  const run = (_binary, _args, _options, done) => { setTimeout(() => done(null, JSON.stringify(report)), 1); return { stdin: { on() {}, end: (data) => { stdin = data; } } }; };
  const head = Buffer.alloc(750_000);
  const probe = await createLiveProbe({ run })(head);
  assert.equal(stdin, head, "the held bytes are FFprobe's input");
  assert.equal(probe.bitrateKbps, 3000, "750 kB over the 2 s its pictures span");
  assert.equal(lightEnough(probe, 720), true);
  report.packets = [{ stream_index: 0, pts_time: "10.0" }, { stream_index: 0, pts_time: "10.4" }];
  assert.equal((await createLiveProbe({ run })(head)).bitrateKbps, null, "too short to judge");
  assert.equal(await createLiveProbe({ run: (_b, _a, _o, done) => { setTimeout(() => done(new Error("bad")), 1); return {}; } })(head), null);
});
