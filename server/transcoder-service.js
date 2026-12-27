import http from "node:http";
import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { PassThrough } from "node:stream";
import { createOrderWriter } from "./camera-order.js";
import { createHomeClient } from "./home-assistant.js";
import { cameraTrouble, createCameraProbe, createCameraStill, openableCamera, planCamera, withoutAddress } from "./camera-input.js";
import { createInputRelay } from "./input-relay.js";
import { requestRemote, validateRemoteUrl } from "./media.js";
import { browserBegins, createTranscoder, describeProbe, detectEncoder, DEFAULT_PROFILE, fileProbeArguments, keyframeProbeArguments, lightEnough, liveProbeArguments, profileForHeight, tonemapChoices } from "./transcoder.js";

// TesPlay transcoder: a small service for a machine with a GPU (for example an
// Intel mini PC). For car mode, TesPlay posts a live channel's address; this
// service opens it, converts it to 720p30 H.264 with stereo AAC and streams
// MPEG-TS back. For IPTV movies and episodes the browser cannot decode (such as
// H.265), it describes the file (/probe) and converts it from any start
// position. It also opens security cameras in its own network, which TesPlay
// cannot reach (see camera-input.js), and asks Home Assistant there (see home-assistant.js). Only requests carrying TRANSCODER_TOKEN are served, so it is not an
// open relay.

// A conversion's request can carry the header of the film to convert (see film-excerpt.js).
const MAX_BODY_BYTES = 128 * 1024;
const FIRST_BYTES_MS = 30_000;
// A live channel's first bytes are inspected before FFmpeg starts, to see whether
// its picture can be passed through: this much of it, or this long after it begins.
const LIVE_PROBE_BYTES = 1024 * 1024;
const LIVE_PROBE_MS = 2500;
/** So much of a channel shows how evenly its provider sends. */
const LEARN_MS = 20_000;
// A channel whose picture could not be passed through is converted for a while.
const NO_COPY_MS = 10 * 60_000;
/** What a camera sends is looked at again after this long. */
const SEEN_MS = 60 * 60_000;
const number = (value, fallback, min, max) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};
export { createInputRelay };
/** The film's own header for the place a conversion starts at, as TesPlay read it from the file (see film-excerpt.js). */
function excerptOf(input) {
  const head = typeof input?.head === "string" ? Buffer.from(input.head, "base64") : null, whole = (value) => Number.isSafeInteger(value) && value > 0;
  return head?.length && whole(input.from) && whole(input.size) && input.from < input.size && Math.abs(input.origin) < 86400 ? { head, from: input.from, size: input.size, origin: input.origin } : null;
}
const digest = (value) => createHash("sha256").update(String(value)).digest();

export function transcoderConfig(env = process.env) {
  return {
    token: env.TRANSCODER_TOKEN || "",
    port: number(env.TRANSCODER_PORT, 4190, 1, 65535),
    ffmpeg: env.FFMPEG_PATH || "ffmpeg",
    ffprobe: env.FFPROBE_PATH || "ffprobe",
    device: env.TRANSCODER_DEVICE || "/dev/dri/renderD128",
    encoder: ["auto", "vaapi", "vaapi-lp", "software"].includes(env.TRANSCODER_ENCODER) ? env.TRANSCODER_ENCODER : "auto",
    limit: number(env.TRANSCODE_LIMIT, 3, 1, 32),
    // Seconds of converted output held back at the start and then sent at once,
    // so the player begins with a buffer instead of playing at the live edge.
    prebufferMs: number(env.TRANSCODE_PREBUFFER_MS, 3000, 0, 10000),
    // Pictures that are already light enough for car mode are passed through
    // untouched; TRANSCODE_PASSTHROUGH=off converts everything, as before.
    passthrough: env.TRANSCODE_PASSTHROUGH !== "off",
    // Provider addresses on a private network are refused unless listed here.
    allowedPrivateHosts: String(env.TRANSCODER_ALLOWED_PRIVATE_HOSTS || "").split(",").map((host) => host.trim()).filter(Boolean),
    profile: {
      height: number(env.TRANSCODE_HEIGHT, DEFAULT_PROFILE.height, 144, 1080),
      fps: number(env.TRANSCODE_FPS, DEFAULT_PROFILE.fps, 10, 60),
      videoKbps: number(env.TRANSCODE_VIDEO_KBPS, DEFAULT_PROFILE.videoKbps, 300, 20000),
      audioKbps: number(env.TRANSCODE_AUDIO_KBPS, DEFAULT_PROFILE.audioKbps, 64, 320),
    },
  };
}

function authorized(req, token) {
  const match = /^Bearer (.+)$/.exec(String(req.headers.authorization || ""));
  return !!match && timingSafeEqual(digest(match[1]), digest(token));
}

async function readJson(req) {
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("Request is too large."), { status: 413 });
    parts.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(parts).toString("utf8")); }
  catch { throw Object.assign(new Error("Send a JSON body."), { status: 400 }); }
}

/**
 * Reads a file's duration and codecs through the relay. With `keyframeBefore`
 * it answers instead where a copied picture would begin for that position.
 */
export function createFileProbe({ ffprobe = "ffprobe", run = execFile } = {}) {
  return (url, { keyframeBefore } = {}) => keyframeBefore !== undefined ? new Promise((resolve, reject) =>
    run(ffprobe, keyframeProbeArguments(url, keyframeBefore), { timeout: 30000, maxBuffer: 64 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) return reject(Object.assign(new Error("This title could not be read."), { status: 502 }));
      try {
        const seconds = Number(JSON.parse(stdout).packets?.[0]?.pts_time);
        resolve({ keyframeSeconds: Number.isFinite(seconds) && seconds >= 0 && seconds <= keyframeBefore + 0.5 ? seconds : null });
      } catch { reject(Object.assign(new Error("This title could not be read."), { status: 502 })); }
    })) : new Promise((resolve, reject) =>
    run(ffprobe, fileProbeArguments(url), { timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) return reject(Object.assign(new Error("This title could not be read."), { status: 502 }));
      try { resolve(describeProbe(JSON.parse(stdout))); }
      catch { reject(Object.assign(new Error("This title could not be read."), { status: 502 })); }
    }));
}

/**
 * Describes the first seconds of a live channel (held in memory) so the service
 * can tell whether its picture can be passed through. Resolves null when the
 * channel cannot be read this way; it is then converted as usual.
 */
export function createLiveProbe({ ffprobe = "ffprobe", run = execFile } = {}) {
  return (head) => new Promise((resolve) => {
    const child = run(ffprobe, liveProbeArguments(), { timeout: 5000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        const report = JSON.parse(stdout), described = describeProbe(report, { live: true });
        // The bitrate of a live stream: the bytes held over the time their pictures span.
        const video = (report.streams || []).find((stream) => stream.codec_type === "video");
        const times = (report.packets || []).filter((packet) => packet.stream_index === video?.index).map((packet) => Number(packet.pts_time)).filter(Number.isFinite);
        const span = times.length > 1 ? Math.max(...times) - Math.min(...times) : 0;
        resolve({ ...described, bitrateKbps: span >= 1 ? Math.round(head.length * 8 / span / 1000) : null });
      } catch { resolve(null); }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(head);
  });
}

/**
 * Follows a live transport stream by the clock that it carries. After each piece it tells how many milliseconds of the
 * stream have come (`span`), and how far they have fallen behind the time that went by, at the worst, since they were
 * furthest ahead of it (`behind`). A player that starts with more than that in hand never runs out.
 */
export function streamClock(now = () => performance.now()) {
  let rest = Buffer.alloc(0), first = null, last = null, span = 0, ahead = -Infinity, behind = 0;
  return (chunk) => {
    const data = rest.length ? Buffer.concat([rest, chunk]) : chunk, time = now();
    behind = Math.max(behind, ahead - (span - time));
    let at = 0;
    for (; at + 188 <= data.length; at += 188) {
      // The clock is in the extra part of some packets: 33 bits, 90 to a millisecond.
      if (data[at] !== 0x47 || !(data[at + 3] & 0x20) || data[at + 4] < 7 || !(data[at + 5] & 0x10)) continue;
      last = data.readUInt32BE(at + 6) * 2 + (data[at + 10] >> 7);
      first ??= last;
    }
    rest = data.subarray(at);
    if (first !== null) span = (last - first) / 90;
    ahead = Math.max(ahead, span - time);
    return { span, behind };
  };
}

/**
 * Collects the start of a stream: up to `bytes`, or `ms` of it. Those take as long to arrive, unless the provider sends
 * a channel's last seconds at once.
 */
function readHead(stream, bytes, ms, signal) {
  return new Promise((resolve) => {
    const chunks = [], clock = streamClock();
    let size = 0, timer;
    const done = () => {
      clearTimeout(timer);
      stream.off("data", onData); stream.off("end", done); stream.off("error", done); signal?.removeEventListener("abort", done);
      stream.pause();
      resolve(Buffer.concat(chunks));
    };
    const onData = (chunk) => {
      chunks.push(chunk); size += chunk.length;
      timer ??= setTimeout(done, ms);
      if (clock(chunk).span >= ms || size >= bytes) done();
    };
    stream.on("data", onData); stream.once("end", done); stream.once("error", done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function createTranscoderHandler({ token, transcoder, profile = DEFAULT_PROFILE, allowedPrivateHosts = [], prebufferMs = 0, relay = null, probe = null, liveProbe = null, cameras = null, home = null, passthrough = true, firstBytesMs = FIRST_BYTES_MS, request = requestRemote, log = console, now = Date.now }) {
  const json = (res, status, body) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
  };
  // How far each provider's channels have fallen behind of late, by its address (see streamClock).
  const uneven = new Map();
  // Channels whose picture failed to pass through recently, by address digest.
  const noCopy = new Map();
  const copyAllowed = (url) => {
    const key = digest(url).toString("hex"), until = noCopy.get(key);
    if (until && until > now()) return false;
    noCopy.delete(key);
    return true;
  };
  const refuseCopy = (url) => {
    if (noCopy.size > 500) noCopy.clear();
    noCopy.set(digest(url).toString("hex"), now() + NO_COPY_MS);
  };
  // The conversions that are running, by who is watching: going to another place in a film starts a
  // new one, and the one before must let go of the provider first, as many accounts allow one connection.
  const viewers = new Map();
  // A way of converting HDR colours that has never worked here is skipped after two failures.
  const tonemapHealth = new Map();
  const tonemapUsable = (choice) => { const health = tonemapHealth.get(choice); return !choice || !health || health.worked || health.failed < 2; };
  const tonemapResult = (choice, worked) => {
    if (!choice) return;
    const health = tonemapHealth.get(choice) || { worked: false, failed: 0 };
    tonemapHealth.set(choice, worked ? { worked: true, failed: 0 } : { ...health, failed: health.failed + 1 });
  };
  // What each camera sends. Looking takes a second or two, and it rarely changes.
  const seen = new Map();
  const seenCamera = async (address, signal) => {
    const known = seen.get(address);
    if (known && known.until > now()) return known.probe;
    const probe = await cameras.probe(address, signal);
    if (seen.size > 100) seen.clear();
    seen.set(address, { probe, until: now() + SEEN_MS });
    return probe;
  };
  /** Waits until a job has produced output (true) or ended without any (false). */
  const produced = async (job) => {
    for (;;) {
      if (job.output.readableLength > 0) return true;
      const event = await Promise.race([
        new Promise((resolve) => job.output.once("readable", () => resolve("readable"))),
        job.exit.then(() => "exit"),
      ]);
      if (event === "exit") return job.output.readableLength > 0;
    }
  };
  return async (req, res) => {
    const controller = new AbortController();
    res.once("close", () => { if (!res.writableFinished) controller.abort(); });
    try {
      if (req.method === "GET" && req.url === "/health")
        return json(res, 200, { ok: true, encoder: transcoder.encoder, active: transcoder.active, limit: transcoder.limit, ...(relay ? { excerpts: true } : {}), ...(cameras ? { cameras: true } : {}) });
      if (req.method !== "POST" || !["/transcode", "/probe", ...(cameras ? ["/still"] : []), ...(home ? ["/home"] : [])].includes(req.url)) return json(res, 404, { error: "Not found" });
      if (!authorized(req, token)) return json(res, 401, { error: "A valid transcoder token is required." });
      const body = await readJson(req);
      if (controller.signal.aborted) return;
      if (req.url === "/still") {
        const picture = await cameras.still({ url: body?.url, stream: body?.stream }, controller.signal);
        return res.writeHead(200, { "content-type": "image/jpeg", "content-length": picture.length, "cache-control": "no-store" }).end(picture);
      }
      if (req.url === "/home") return json(res, 200, await home(body ?? {}, controller.signal));
      const camera = body?.camera === true;
      if (camera && !cameras) return json(res, 404, { error: "This transcoder does not show cameras." });
      let source;
      if (camera) source = await cameras.openable(body?.url);
      else try { source = validateRemoteUrl(String(body?.url || "")); }
      catch { return json(res, 400, { error: "Send the title's http(s) address." }); }
      // Movies and episodes: describe the file so TesPlay can decide whether it needs converting.
      if (req.url === "/probe") {
        if (!relay || !probe) return json(res, 404, { error: "This transcoder does not convert movies." });
        const entry = await relay.register(source.toString());
        const at = Number(body?.keyframeBefore);
        try { return json(res, 200, await probe(entry.url, Number.isFinite(at) && at > 0 && at < 86400 ? { keyframeBefore: at } : {})); }
        finally { void entry.release(); }
      }
      // A past programme comes like a channel, only faster. TesPlay may want some seconds at its start left out.
      const vod = body?.mode === "vod", recording = !vod && body?.recording === true, skip = recording ? number(body.skip, 0, 0, 120) : 0;
      if (vod && !relay) return json(res, 404, { error: "This transcoder does not convert movies." });
      let job, entry = null, sent = 0, skipped = 0, changed = false, stuck = false, watchdog, named = false, corrected = null, whole = () => false;
      // A conversion that never produces output is stuck on the provider.
      const watch = () => { watchdog = setTimeout(() => { if (sent) return; stuck = true; job?.stop(); }, firstBytesMs); };
      const viewer = (vod || recording) && typeof body.viewer === "string" ? body.viewer.slice(0, 100) : null, before = viewers.get(viewer);
      if (viewer) {
        const leave = async () => { res.destroy(); controller.abort(); job?.stop(); await job?.exit; await entry?.release(); };
        viewers.set(viewer, leave);
        res.once("close", () => { if (viewers.get(viewer) === leave) viewers.delete(viewer); });
        await before?.();
        if (controller.signal.aborted) return;
      }
      if (transcoder.active >= transcoder.limit)
        return json(res, 503, { error: "Too many titles are converting right now. Try again shortly." });
      // The player chooses the size; the bitrate follows it. Files keep their own
      // frame rate unless TesPlay asks for 30 (a 50/60 fps source).
      const sized = profileForHeight(profile, body?.height);
      if (vod) {
        const start = Number(body?.start), begin = Number.isFinite(start) && start > 0 && start < 86400 ? start : 0;
        const converting = { signal: controller.signal, profile: { ...sized, fps: Number(body?.fps) === 30 ? 30 : null } };
        // TesPlay asks for the picture to be passed through when its probe found it
        // light enough; an HDR title has its colours converted, by the best way that
        // works here. Each way that fails before producing anything gives way to the next.
        const copying = passthrough && body?.copyVideo === true && copyAllowed(source.toString()), excerpt = excerptOf(body?.input);
        const ways = [
          ...(copying ? [{ copyVideo: true }] : []),
          ...tonemapChoices(transcoder.encoder, body?.hdr).filter(tonemapUsable).map((tonemap) => ({ tonemap })),
        ];
        // With the header TesPlay has read, and when that does not work from the film's file alone.
        const attempts = [...(excerpt ? ways.map((way) => ({ way, excerpt })) : []), ...ways.map((way) => ({ way, excerpt: null }))];
        res.once("close", () => { clearTimeout(watchdog); void entry?.release(); });
        watch();
        let given;
        for (const [index, { way, excerpt }] of attempts.entries()) {
          // Another file than TesPlay has read: neither its header nor what was decided about the picture holds.
          if (changed && (excerpt || way.copyVideo)) continue;
          if (given !== excerpt) {
            await entry?.release();
            entry = await relay.register(source.toString(), { excerpt: given = excerpt });
            if (controller.signal.aborted) return void entry.release();
          }
          job = transcoder.start({ ...converting, ...way, file: { url: entry.url, start: begin, ...(excerpt ? { origin: excerpt.origin } : {}) } });
          if (stuck) job.stop();
          if (index === attempts.length - 1) break;
          const worked = await produced(job), { replaced, refused } = entry;
          changed ||= replaced;
          // The way is not to blame when the viewer left, or the provider does not give the file.
          if (controller.signal.aborted || !worked && (stuck || refused != null)) break;
          if (worked || !replaced) tonemapResult(way.tonemap, worked);
          if (worked) break;
          const { code, stderr } = await job.exit;
          if (way.copyVideo && !replaced) refuseCopy(source.toString());
          log.warn?.(`${replaced ? "The film is not the file TesPlay read; converting it" : way.copyVideo ? "Passing the picture through" : way.tonemap ? `HDR colour conversion (${way.tonemap})` : "Converting from the film's header"} failed (exit ${code ?? "?"}), trying another way: ${String(stderr || "").trim().slice(0, 300)}`);
        }
      } else if (camera) {
        const address = source.toString();
        const { copyVideo, ordered, height, fps } = planCamera(await seenCamera(address, controller.signal), Number(body?.height) || null, { passthrough: passthrough && copyAllowed(address) });
        if (controller.signal.aborted) return;
        job = transcoder.start({ camera: address, signal: controller.signal, profile: { ...profileForHeight(profile, height), fps }, copyVideo });
        if (ordered) corrected = createOrderWriter();
        // Perhaps it sends something else by now: next time it is looked at again, and converted.
        job.exit.then(() => { if (sent || controller.signal.aborted) return; seen.delete(address); if (copyVideo) refuseCopy(address); });
      } else {
        const upstream = await request(source.toString(), {
          allowedPrivateHosts, timeout: 45000, signal: controller.signal, paused: () => recording && !!job?.output.isPaused(),
        });
        if (upstream.statusCode >= 400) {
          upstream.resume();
          return json(res, 502, { error: `Media provider returned HTTP ${upstream.statusCode}.` });
        }
        const contentType = String(upstream.headers["content-type"] || "application/octet-stream");
        if (!/^(?:video\/|audio\/|application\/octet-stream(?:;|$))/i.test(contentType)) {
          upstream.destroy();
          return json(res, 502, { error: "The provider returned an unsupported media response." });
        }
        // Look at the channel's first seconds: a picture that is already light enough
        // for this size is passed through, and only its sound is converted.
        let input = upstream, copyVideo = false;
        if (passthrough && liveProbe && copyAllowed(source.toString())) {
          const head = await readHead(upstream, LIVE_PROBE_BYTES, LIVE_PROBE_MS, controller.signal);
          if (controller.signal.aborted) { upstream.destroy(); return; }
          copyVideo = browserBegins(head) && lightEnough(head.length ? await liveProbe(head) : null, sized.height, profile);
          input = new PassThrough();
          input.once("close", () => upstream.destroy());
          upstream.once("error", (error) => input.destroy(error));
          // A stream that already ended while its start was read has nothing more to pipe.
          if (upstream.readableEnded || upstream.destroyed) input.end(head);
          else { input.write(head); upstream.pipe(input); }
        }
        // Whoever left meanwhile gets no conversion: nobody would take what it gives, nor end it.
        if (controller.signal.aborted) { upstream.destroy(); return; }
        job = transcoder.start({ input, signal: controller.signal, profile: sized, copyVideo, skip });
        whole = () => recording && upstream.readableEnded;
        // Its provider says how much there is: a recording that ends has come to that end then.
        named = recording && Number(upstream.headers["content-length"]) > 0;
        // A picture that is passed through begins where the provider's stream does.
        if (!copyVideo) skipped = skip;
        if (skipped) {
          // Nothing is given before the seconds left out have come, and a slow provider needs long for those: as long
          // as they keep coming, the conversion is not stuck.
          const clock = streamClock();
          input.on("data", (chunk) => { if (!sent && clock(chunk).span < skipped * 1000) watchdog?.refresh(); });
        }
        if (copyVideo) job.exit.then(async () => { if (!sent && !controller.signal.aborted) refuseCopy(source.toString()); });
      }
      // A live conversion arrives in real time, so the player can only stay as
      // far ahead as it starts. Hold the first seconds and send them at once.
      // Many providers send a channel's last seconds as soon as it is opened, so
      // those are there much sooner. That is enough where the rest is known to
      // follow evenly, as from a camera in the same network. Where it comes in lumps,
      // only waiting gives a head start.
      // A file or a recording converts faster than real time and needs none.
      let held = prebufferMs > 0 && !vod && !recording ? [] : null;
      const clock = held && streamClock(), enough = camera ? prebufferMs : Math.max(prebufferMs, uneven.get(source.host) + prebufferMs / 2);
      let holdTimer;
      const release = () => {
        clearTimeout(holdTimer);
        if (!held) return;
        for (const chunk of held) res.write(chunk);
        held = null;
      };
      job.output.on("data", (chunk) => {
        if (corrected && !(chunk = corrected(chunk)).length) return;
        sent += chunk.length;
        if (!res.headersSent) res.writeHead(200, { "content-type": "video/mp2t", "cache-control": "no-store", ...(changed ? { "x-tesplay-replaced": "1" } : {}), ...(skipped ? { "x-tesplay-skipped": String(skipped) } : {}), ...(named ? { "x-tesplay-whole": "1" } : {}) });
        const come = clock?.(chunk);
        if (come?.span >= LEARN_MS) uneven.set(source.host, come.behind);
        if (held) {
          held.push(chunk);
          holdTimer ??= setTimeout(release, prebufferMs);
          if (come.span >= enough) release();
          return;
        }
        if (!res.write(chunk)) {
          job.output.pause();
          res.once("drain", () => job.output.resume());
        }
      });
      if (!vod) watch();
      res.once("close", () => { clearTimeout(watchdog); clearTimeout(holdTimer); job.stop(); });
      const { error, code, stderr } = await job.exit;
      clearTimeout(watchdog);
      release();
      if (controller.signal.aborted || res.writableFinished) return;
      // A film that could not be read to its end does not end like one: TesPlay opens it again from there.
      if (sent && (entry?.broken || named && !whole()) && res.socket) return res.socket.destroySoon();
      if (sent) return res.end();
      // The provider's file was read to its end, and holds no more than the seconds left out: no failure, there is nothing
      // more. The type is what a TesPlay server that knows no 204 goes by: it takes this for a recording without content.
      if (code === 0 && whole()) return res.writeHead(204, { "content-type": "video/mp2t", "cache-control": "no-store" }).end();
      if (camera) {
        // Here FFmpeg has the address, and names it.
        log.warn?.(`A camera could not be shown (exit ${code ?? error?.code ?? "?"}): ${withoutAddress(stderr)}`);
        return json(res, 502, { error: cameraTrouble(stuck ? "timed out" : stderr) });
      }
      // FFmpeg only sees pipes, so its messages name no provider address or credential.
      log.warn?.(`Car-mode conversion ended (exit ${code ?? error?.code ?? "?"}): ${String(stderr || "").trim().slice(0, 500)}`);
      return json(res, error?.code === "ENOENT" ? 503 : 502, { error: error?.code === "ENOENT" ? "FFmpeg is not installed on the transcoder." : entry?.refused >= 400 ? `Media provider returned HTTP ${entry.refused}.` : vod ? "This title could not be converted." : "This channel could not be converted." });
    } catch (error) {
      if (controller.signal.aborted) return;
      json(res, error.status && error.status < 600 ? error.status : 502, { error: error.message || "The transcoder failed." });
    }
  };
}

async function main() {
  const config = transcoderConfig();
  if (config.token.length < 24) {
    console.error("Set TRANSCODER_TOKEN to a random secret of at least 24 characters (for example: openssl rand -hex 32).");
    process.exit(1);
  }
  const detected = await detectEncoder({ ffmpeg: config.ffmpeg, device: config.device, preference: config.encoder });
  if (!detected.encoder) {
    console.error("No working video encoder:", JSON.stringify(detected.failures));
    process.exit(1);
  }
  for (const [name, reason] of Object.entries(detected.failures)) console.warn(`Encoder ${name} unavailable: ${reason}`);
  const transcoder = createTranscoder({ ffmpeg: config.ffmpeg, limit: config.limit, encoder: detected.encoder, device: config.device, profile: config.profile });
  const relay = createInputRelay({ allowedPrivateHosts: config.allowedPrivateHosts });
  const probe = createFileProbe({ ffprobe: config.ffprobe });
  const liveProbe = createLiveProbe({ ffprobe: config.ffprobe });
  const server = http.createServer(createTranscoderHandler({ token: config.token, transcoder, profile: config.profile, allowedPrivateHosts: config.allowedPrivateHosts, prebufferMs: config.prebufferMs, relay, probe, liveProbe, passthrough: config.passthrough,
    cameras: { openable: openableCamera, probe: createCameraProbe({ ffprobe: config.ffprobe }), still: createCameraStill({ ffmpeg: config.ffmpeg }) }, home: createHomeClient() }));
  server.listen(config.port, "0.0.0.0", () =>
    console.log(`TesPlay car-mode transcoder on port ${config.port}: ${detected.encoder} encoder, ${config.profile.height}p${config.profile.fps}, up to ${config.limit} channels`));
  const stop = () => { server.close(); server.closeAllConnections(); relay.close(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
