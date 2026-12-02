import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { availableParallelism } from "node:os";

// Posters and channel logos arrive at the provider's full size (often 600x900
// and 100 KB or more) and are shown at a fraction of it. A thumbnail at the
// size asked for, as WebP, is about a tenth of that. Each one is made once with
// FFmpeg and kept on disk; anything that goes wrong serves the original instead.

/** Widths a page may ask for. */
export const ARTWORK_WIDTHS = Object.freeze([240, 360, 600]);
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const KEEP_MS = 30 * 24 * 3600000;

/** The requested width, or null when it is not one of the sizes offered. */
export function artworkWidth(value) {
  const width = Number(value);
  return ARTWORK_WIDTHS.includes(width) ? width : null;
}

/**
 * The FFmpeg input format for an image, from its first bytes. Naming the format
 * (and allowing pipes only) keeps a file that merely claims to be an image, such
 * as a playlist, from making FFmpeg open other addresses or files.
 */
export function imageFormat(bytes) {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg_pipe";
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png_pipe";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "webp_pipe";
  if (["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6))) return "gif_pipe";
  return null;
}

export function thumbnailArguments(format, width) {
  return ["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe",
    "-max_pixels", "40000000", "-f", format, "-i", "pipe:0",
    // Never enlarge; keep the shape. A still, even from an animated source.
    "-vf", `scale=w='min(iw,${width})':h=-2:flags=lanczos`, "-frames:v", "1",
    "-c:v", "libwebp", "-quality", "74", "-compression_level", "4", "-f", "webp", "pipe:1"];
}

const MISSING = Symbol("ffmpeg missing");
const WAITING = Symbol("still converting");
function convert(ffmpeg, spawnProcess, source, format, width) {
  return new Promise((resolve) => {
    let child;
    try { child = spawnProcess(ffmpeg, thumbnailArguments(format, width), { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }); }
    catch { return resolve(null); }
    const parts = [];
    let size = 0, done = false;
    const finish = (value) => { if (done) return; done = true; clearTimeout(timer); resolve(value); };
    const stop = () => { child.kill("SIGKILL"); finish(null); };
    const timer = setTimeout(stop, 15000);
    // FFmpeg is not installed: say so, so thumbnails are not attempted again.
    child.once("error", (error) => finish(error?.code === "ENOENT" ? MISSING : null));
    child.stdout.on("data", (chunk) => { size += chunk.length; if (size > MAX_OUTPUT_BYTES) stop(); else parts.push(chunk); });
    child.once("close", (code) => finish(code === 0 && size > 0 ? Buffer.concat(parts) : null));
    child.stdin.on("error", () => {});
    child.stdin.end(source);
  });
}

/** The content type of an image FFmpeg can read, for relaying the original bytes. */
export function imageType(bytes) {
  return { jpeg_pipe: "image/jpeg", png_pipe: "image/png", webp_pipe: "image/webp", gif_pipe: "image/gif" }[imageFormat(bytes)] || null;
}

/**
 * `thumbnail(url, width, fetchSource, { waitMs })` resolves to
 * `{ webp }` (the thumbnail), `{ original }` (the picture as fetched, when a
 * thumbnail is not ready within `waitMs` or cannot be made), `{ unavailable }`
 * (the provider did not supply it) or null (thumbnails do not apply here; the
 * caller relays the picture its usual way).
 *
 * The provider is asked for each picture once: a request that outlasts
 * `waitMs` keeps waiting for that same fetch instead of starting another.
 *
 * A picture never waits on other pictures' providers: each source is fetched
 * on its own, and only FFmpeg's short run is queued. A conversion carries on
 * after its request has been answered or abandoned, so the next request finds
 * the thumbnail on disk.
 */
export function createArtworkThumbnails({ directory, ffmpeg = process.env.FFMPEG_PATH || "ffmpeg", spawnProcess = spawn, concurrency = Math.min(4, Math.max(2, availableParallelism())), maxFiles = 20000, now = Date.now, log = console } = {}) {
  const pending = new Map();
  // Sources that could not be fetched or converted are not tried again for a while.
  const failed = new Map();
  const reported = new Map();
  let ready = null, running = 0, written = 0, missing = false;
  const queue = [];
  const slot = () => new Promise((resolve) => { if (running < concurrency) { running++; resolve(); } else queue.push(resolve); });
  const release = () => { const next = queue.shift(); if (next) next(); else running--; };
  const prepare = () => (ready ??= mkdir(directory, { recursive: true }).then(() => true, () => false));
  const file = (key) => path.join(directory, `${key}.webp`);
  /** One line per image host every ten minutes; the host only, never the address. */
  const report = (url, reason) => {
    let host = "an image host";
    try { host = new URL(url).host; } catch { /* Keep the generic name. */ }
    const last = reported.get(host);
    if (last && now() - last < 10 * 60000) return;
    if (reported.size > 500) reported.clear();
    reported.set(host, now());
    log.warn?.(`Artwork from ${host} ${reason}; the original picture is served instead.`);
  };
  /** Removes thumbnails unused for a month, then the least recently used beyond the limit. */
  async function prune() {
    try {
      const entries = await Promise.all((await readdir(directory)).filter((name) => name.endsWith(".webp")).map(async (name) => ({ name, used: (await stat(path.join(directory, name))).mtimeMs })));
      entries.sort((a, b) => b.used - a.used);
      const old = entries.filter((entry, index) => index >= maxFiles || now() - entry.used > KEEP_MS);
      await Promise.all(old.map((entry) => rm(path.join(directory, entry.name), { force: true })));
    } catch { /* The cache is only a cache. */ }
  }
  function start(key, url, width, fetchSource) {
    const job = { source: null, fetched: null, done: null };
    // Outside the queue: a provider that is slow or never answers delays only its own picture.
    job.fetched = Promise.resolve().then(() => fetchSource(MAX_SOURCE_BYTES)).then(
      (bytes) => { job.source = bytes || null; if (!bytes) report(url, "could not be fetched (nothing was returned)"); },
      (error) => { report(url, `could not be fetched (${String(error?.message || "no answer").slice(0, 120)})`); });
    job.done = (async () => {
      try {
        await job.fetched;
        if (!job.source) return null;
        const format = imageFormat(job.source);
        if (!format) return null;
        await slot();
        let output;
        try { output = await convert(ffmpeg, spawnProcess, job.source, format, width); }
        finally { release(); }
        if (output === MISSING) {
          if (!missing) { missing = true; log.warn?.("Artwork thumbnails are off: FFmpeg was not found. Pictures are served at their original size."); }
          return null;
        }
        if (!output) { report(url, "could not be converted by FFmpeg"); return null; }
        // A thumbnail that is no smaller than the source is not worth keeping.
        if (output.length >= job.source.length) return null;
        // Keeping it is best effort: a thumbnail that cannot be saved is still served.
        const save = async () => {
          const temporary = `${file(key)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
          await writeFile(temporary, output);
          await rename(temporary, file(key));
        };
        await save().catch(async () => { await mkdir(directory, { recursive: true }); await save(); }).catch(() => {});
        if (++written % 500 === 0) void prune();
        return output;
      } catch { return null; }
    })();
    job.done.then((result) => {
      pending.delete(key);
      if (result) return;
      if (failed.size > 5000) failed.clear();
      failed.set(key, now() + 10 * 60000);
    });
    return job;
  }
  async function thumbnail(url, width, fetchSource, { waitMs = 2500 } = {}) {
    if (!(await prepare()) || missing) return null;
    const key = createHash("sha256").update(`${width}\0${url}`).digest("hex");
    const refused = failed.get(key);
    if (refused && refused > now()) return null;
    try {
      const cached = await readFile(file(key));
      // Mark it used, so pruning keeps what is still being shown.
      void utimes(file(key), new Date(now()), new Date(now())).catch(() => {});
      return { webp: cached };
    } catch { /* Not made yet. */ }
    let job = pending.get(key);
    if (!job) { job = start(key, url, width, fetchSource); pending.set(key, job); }
    let timer;
    const result = await Promise.race([job.done, new Promise((resolve) => { timer = setTimeout(() => resolve(WAITING), waitMs); })]);
    clearTimeout(timer);
    if (result && result !== WAITING) return { webp: result };
    // Not ready in time, or not convertible: the picture as fetched. If it is still on
    // its way, wait for that same fetch; the provider is never asked twice.
    await job.fetched;
    return job.source ? { original: job.source } : { unavailable: true };
  }
  return { thumbnail, prune, get pending() { return pending.size; }, get concurrency() { return concurrency; } };
}
