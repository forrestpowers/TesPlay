import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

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
function convert(ffmpeg, spawnProcess, source, format, width, signal) {
  return new Promise((resolve) => {
    let child;
    try { child = spawnProcess(ffmpeg, thumbnailArguments(format, width), { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }); }
    catch { return resolve(null); }
    const parts = [];
    let size = 0, done = false;
    const finish = (value) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener("abort", stop); resolve(value); };
    const stop = () => { child.kill("SIGKILL"); finish(null); };
    const timer = setTimeout(stop, 15000);
    signal?.addEventListener("abort", stop, { once: true });
    // FFmpeg is not installed: say so, so thumbnails are not attempted again.
    child.once("error", (error) => finish(error?.code === "ENOENT" ? MISSING : null));
    child.stdout.on("data", (chunk) => { size += chunk.length; if (size > MAX_OUTPUT_BYTES) stop(); else parts.push(chunk); });
    child.once("close", (code) => finish(code === 0 && size > 0 ? Buffer.concat(parts) : null));
    child.stdin.on("error", () => {});
    child.stdin.end(source);
  });
}

/**
 * `thumbnail(url, width, fetchSource, signal)` resolves to WebP bytes, or null
 * when the picture cannot be made smaller (unknown format, FFmpeg missing, the
 * source unavailable); the caller then relays the original.
 */
export function createArtworkThumbnails({ directory, ffmpeg = process.env.FFMPEG_PATH || "ffmpeg", spawnProcess = spawn, concurrency = 3, maxFiles = 20000, now = Date.now, log = console } = {}) {
  const pending = new Map();
  // Sources that could not be converted are not tried again for a while.
  const failed = new Map();
  let ready = null, running = 0, written = 0, missing = false;
  const queue = [];
  const slot = () => new Promise((resolve) => { if (running < concurrency) { running++; resolve(); } else queue.push(resolve); });
  const release = () => { const next = queue.shift(); if (next) next(); else running--; };
  const prepare = () => (ready ??= mkdir(directory, { recursive: true }).then(() => true, () => false));
  const file = (key) => path.join(directory, `${key}.webp`);
  /** Removes thumbnails unused for a month, then the least recently used beyond the limit. */
  async function prune() {
    try {
      const entries = await Promise.all((await readdir(directory)).filter((name) => name.endsWith(".webp")).map(async (name) => ({ name, used: (await stat(path.join(directory, name))).mtimeMs })));
      entries.sort((a, b) => b.used - a.used);
      const old = entries.filter((entry, index) => index >= maxFiles || now() - entry.used > KEEP_MS);
      await Promise.all(old.map((entry) => rm(path.join(directory, entry.name), { force: true })));
    } catch { /* The cache is only a cache. */ }
  }
  async function make(key, url, width, fetchSource, signal) {
    await slot();
    try {
      const source = await fetchSource(MAX_SOURCE_BYTES);
      const format = source && imageFormat(source);
      if (!format || signal?.aborted) return null;
      const output = await convert(ffmpeg, spawnProcess, source, format, width, signal);
      if (output === MISSING) {
        if (!missing) { missing = true; log.warn?.("Artwork thumbnails are off: FFmpeg was not found. Pictures are served at their original size."); }
        return null;
      }
      if (!output) return null;
      // A thumbnail that is no smaller than the source is not worth keeping.
      if (output.length >= source.length) return null;
      // Keeping it is best effort: a thumbnail that cannot be saved is still served.
      const save = async () => {
        const temporary = `${file(key)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
        await writeFile(temporary, output);
        await rename(temporary, file(key));
      };
      await save().catch(async () => { await mkdir(directory, { recursive: true }); await save(); }).catch(() => {});
      if (++written % 500 === 0) void prune();
      return output;
    } catch { return null; } finally { release(); }
  }
  async function thumbnail(url, width, fetchSource, signal) {
    if (!(await prepare()) || missing) return null;
    const key = createHash("sha256").update(`${width}\0${url}`).digest("hex");
    const refused = failed.get(key);
    if (refused && refused > now()) return null;
    try {
      const cached = await readFile(file(key));
      // Mark it used, so pruning keeps what is still being shown.
      void utimes(file(key), new Date(now()), new Date(now())).catch(() => {});
      return cached;
    } catch { /* Not made yet. */ }
    let job = pending.get(key);
    if (!job) {
      job = make(key, url, width, fetchSource, signal).finally(() => pending.delete(key));
      pending.set(key, job);
    }
    const result = await job;
    if (!result && !signal?.aborted) {
      if (failed.size > 5000) failed.clear();
      failed.set(key, now() + 10 * 60000);
    }
    return result;
  }
  return { thumbnail, prune, get pending() { return pending.size; } };
}
