import http from "node:http";
import { randomBytes } from "node:crypto";
import { requestRemote } from "./media.js";

// The files FFmpeg reads for a movie or an episode.
//
// FFmpeg reads a film by byte range, so that it can seek. It reads from this loopback relay, one
// random address per job, and the relay makes every provider request itself through the usual
// address checks (private networks refused, redirects validated). FFmpeg never sees the
// provider's address or connects anywhere else.
//
// FFmpeg opens a second connection before it closes the first, and opens the front of a file up to
// three times. Here one job has one provider connection at a time, what was read stays in memory
// for a while, and a connection the provider drops is opened again where it stopped.

/** How much of what FFmpeg has read is kept for it to come back to; it looks at five megabytes before it seeks. */
const KEEP_BYTES = 8 * 1024 * 1024;
/** How far the relay reads ahead of FFmpeg. */
const AHEAD_BYTES = 4 * 1024 * 1024;
/** Skipping less than this is quicker by reading on than by opening the file again. */
const READ_ON = 1024 * 1024;
/** After an answer from memory FFmpeg often goes elsewhere: wait this long before opening the file for more. */
const ELSEWHERE_MS = 150;
/** How long to wait before trying a refused or broken connection again, each time in a row. */
const RETRY_MS = [250, 500, 1000];
/** Answers that may be different a moment later, as when the provider still counts the connection before. */
const PASSING = [403, 408, 409, 429, 500, 502, 503, 504, 509];
const CLUSTER = 0x1f43b675;

/** Bytes in a row, from `start` to `end`. */
class Run {
  constructor(start) { this.start = this.end = start; this.chunks = []; }
  has(position) { return position >= this.start && position < this.end; }
  add(chunk) { this.chunks.push(chunk); this.end += chunk.length; }
  /** What is there from `position` on, up to the end of a chunk. */
  from(position) {
    let at = this.start;
    for (const chunk of this.chunks) { if (position < at + chunk.length) return chunk.subarray(position - at); at += chunk.length; }
  }
  /** Keeps the beginning: the end was read ahead, and FFmpeg comes back to the front of a file. */
  cut(length) { while (this.end - this.start > length) this.end -= this.chunks.pop().length; return this; }
  forgetBefore(position) { while (this.chunks.length && this.start + this.chunks[0].length <= position) this.start += this.chunks.shift().length; }
}

/**
 * One film for FFmpeg. With an excerpt ({ head, from, size }, see film-excerpt.js) it is `head`
 * followed by the film's bytes from `from`; the provider is asked for those at once, while FFmpeg
 * is still starting. Without, it is the film's file as it is.
 */
class Feed {
  constructor({ url, excerpt, request, allowedPrivateHosts }) {
    Object.assign(this, { url, excerpt, request, allowedPrivateHosts });
    /** Where the provider's file is ahead of FFmpeg's. */
    this.shift = excerpt ? excerpt.from - excerpt.head.length : 0;
    this.total = excerpt ? excerpt.size - this.shift : null;
    this.type = "application/octet-stream";
    this.kept = []; this.current = null; this.closing = Promise.resolve(); this.waiting = new Set();
    this.reader = 0; this.turn = 0; this.opening = 0; this.failures = 0; this.closed = false; this.replaced = false;
    /** Why the provider's file cannot be read, once that is certain: its HTTP status, or 0 when it cannot be reached. */
    this.refused = null;
    /** Whether FFmpeg's latest read broke off before its end. FFmpeg takes that for the end of the film. */
    this.broken = false;
    if (!excerpt) return;
    this.kept.push(new Run(0)); this.kept[0].add(excerpt.head);
    this.reader = excerpt.head.length;
    void this.open(this.reader);
  }
  /** Resolves at the next change: bytes, the end of a connection, another request; or after `ms`. */
  news(ms) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.waiting.delete(done); resolve(); }, timer = ms && setTimeout(done, ms);
      this.waiting.add(done);
    });
  }
  tell() { for (const done of [...this.waiting]) done(); }
  /** Lets the provider's connection go, keeping what it brought. Resolves when it is closed. */
  drop() {
    const { current } = this;
    if (current) {
      this.current = null;
      current.controller.abort();
      const run = current.run.cut(KEEP_BYTES - this.kept.reduce((sum, part) => sum + part.end - part.start, 0));
      if (run.end > run.start) this.kept.push(run);
      this.closing = Promise.all([this.closing, current.over]);
    }
    return this.closing;
  }
  /** Opens the file at `position`, once the connection before is closed. */
  async open(position) {
    const opening = ++this.opening;
    await this.drop();
    if (this.closed || opening !== this.opening) return;
    const controller = new AbortController(), run = new Run(position), current = this.current = { controller, run, response: null, done: false, passing: true, status: 0 };
    let over;
    current.over = new Promise((resolve) => { over = resolve; }).then(() => { current.done = true; this.tell(); });
    try {
      const response = current.response = await this.request(this.url, {
        headers: { Range: `bytes=${position + this.shift}-` }, allowedPrivateHosts: this.allowedPrivateHosts, timeout: 45000, signal: controller.signal,
      });
      response.on("error", () => {}); response.once("close", over);
      const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(String(response.headers["content-range"] || "")), { statusCode } = response;
      const partial = statusCode === 206 && Number(range?.[1]) === position + this.shift;
      // A provider that sends the whole file whatever it is asked for.
      current.whole = statusCode === 200 && position === 0 && !this.excerpt;
      this.replaced ||= !!this.excerpt && (statusCode === 200 || partial && Number(range[2]) !== this.excerpt.size);
      if (controller.signal.aborted || this.replaced || !partial && !current.whole) { current.status = statusCode; current.passing = PASSING.includes(statusCode); return void response.destroy(); }
      if (partial) this.total = Number(range[2]) - this.shift;
      this.type = String(response.headers["content-type"] || this.type);
      response.on("data", (chunk) => {
        if (this.current !== current) return;
        // An excerpt goes on where the film's index says a cluster begins.
        if (this.excerpt && position === this.excerpt.head.length && run.end === position && chunk.length >= 4 && chunk.readUInt32BE(0) !== CLUSTER) { this.replaced = true; current.passing = false; return void response.destroy(); }
        run.add(chunk); this.failures = 0;
        run.forgetBefore(this.reader - KEEP_BYTES);
        if (run.end - this.reader > AHEAD_BYTES) response.pause();
        this.tell();
      });
    } catch { over(); }
  }
  /** The bytes at `position`; null at the end, when they cannot be had, or when another request has come. */
  async read(position, turn, fromMemory) {
    let settled = !fromMemory;
    while (!this.closed && turn === this.turn && !(this.total !== null && position >= this.total)) {
      this.reader = position;
      const { current } = this, run = current?.run;
      if (run && current.response?.isPaused() && run.end - position < AHEAD_BYTES / 2) current.response.resume();
      const here = [run, ...this.kept].find((part) => part?.has(position));
      if (here) return here.from(position);
      const next = run && position >= run.end && position - run.end <= READ_ON;
      if (next && !current.done) { await this.news(); continue; }
      if (current?.done && (current.whole || !current.passing)) return this.refuse(current);
      if (!settled) { settled = true; await this.news(ELSEWHERE_MS); continue; }
      if (next) {
        // Refused, broken off or unreachable.
        if (this.failures >= RETRY_MS.length) return this.refuse(current);
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS[this.failures++]));
        if (this.closed || turn !== this.turn) return null;
      }
      void this.open(position);
      await this.news();
    }
    return null;
  }
  refuse({ status, run }) { if (run.end === run.start && !this.replaced) this.refused = status; return null; }
  async serve(req, res) {
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || "")), start = Number(range?.[1] ?? 0), turn = ++this.turn, gone = new Promise((resolve) => res.once("close", resolve));
    let position = start, chunk = await this.read(position, turn, false);
    if (turn !== this.turn || res.destroyed) return void res.destroy();
    if (!chunk) return void (this.total !== null && start >= this.total ? res.writeHead(416, { "content-range": `bytes */${this.total}` }) : res.writeHead(this.refused >= 400 ? this.refused : 502)).end();
    this.broken = false;
    const { total } = this, length = this.current?.whole && this.current.response.headers["content-length"], last = Math.min(range?.[2] ? Number(range[2]) : Infinity, (total ?? Infinity) - 1);
    if (total === null) res.writeHead(200, { "content-type": this.type, ...(length ? { "content-length": length } : {}) });
    else res.writeHead(range ? 206 : 200, { "content-type": this.type, "accept-ranges": "bytes", "content-length": last - start + 1, ...(range ? { "content-range": `bytes ${start}-${last}/${total}` } : {}) });
    if (req.method === "HEAD") return void res.end();
    while (chunk && !res.destroyed) {
      const memory = !this.current?.run.has(position);
      if (position + chunk.length > last + 1) chunk = chunk.subarray(0, last + 1 - position);
      position += chunk.length;
      if (!res.write(chunk)) await Promise.race([gone, new Promise((resolve) => res.once("drain", resolve))]);
      if (position > last) return void res.end();
      chunk = await this.read(position, turn, memory);
    }
    // Only a file of unknown length may simply end here.
    if (total === null) return void res.end();
    this.broken = turn === this.turn && !res.destroyed;
    res.destroy();
  }
  close() { this.closed = true; this.tell(); this.kept = []; return this.drop(); }
}

/**
 * The relay. `register(url, { excerpt })` resolves `{ url, replaced, refused, broken, release }`: the
 * address for FFmpeg; whether the provider's file turned out not to be the one the excerpt was made of;
 * the provider's answer (0 for none) when it does not let the file be read, otherwise null; whether
 * FFmpeg could not read on to the end of the file; and `release()`, which resolves when the job's
 * provider connection is closed.
 */
export function createInputRelay({ request = requestRemote, allowedPrivateHosts = [] } = {}) {
  const jobs = new Map();
  const server = http.createServer((req, res) => {
    const feed = jobs.get(String(req.url || "").slice(1));
    if (!feed || !["GET", "HEAD"].includes(req.method)) return res.writeHead(404).end();
    feed.serve(req, res).catch(() => { if (res.headersSent) res.destroy(); else res.writeHead(502).end(); });
  });
  const ready = new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    async register(url, { excerpt = null } = {}) {
      await ready;
      const id = randomBytes(18).toString("base64url"), feed = new Feed({ url, excerpt, request, allowedPrivateHosts });
      jobs.set(id, feed);
      return { url: `http://127.0.0.1:${server.address().port}/${id}`, get replaced() { return feed.replaced; }, get refused() { return feed.refused; }, get broken() { return feed.broken; }, release: () => { jobs.delete(id); return feed.close(); } };
    },
    get open() { return jobs.size; },
    close() { for (const feed of jobs.values()) void feed.close(); jobs.clear(); server.close(); server.closeAllConnections(); },
  };
}
