// The start of a live channel, sent along with the answer to "play this".
//
// Before the first picture a player needs three things, each of which names the next: the
// channel's address on this server, its playlist and its first segment. Asked for one after
// another they cost three trips over the viewer's connection, 150 ms each on mobile data, and at
// every stop the provider is asked while the player waits. This server is close to the provider:
// it reads the playlist and opens the first segment while its answer is still on the way, and
// sends all three as one answer, the segment as it arrives.
//
// Both are read through the very handler that answers the player's own requests, so tickets,
// renewed addresses, second attempts and limits are the same. Whatever does not arrive here the
// player asks for itself, as it does without this.
import { Writable } from "node:stream";
import { explainSilence, SILENT_MS } from "./silent-channel.js";
import { firstPictureAndSound } from "./ts-order.js";

export const LIVE_START_TYPE = "application/x-tesplay-live-start";
/**
 * What a piece holds. Each piece is its kind (one byte), its length (four bytes) and its bytes.
 * `settled`: what was sent so far is the segment's beginning, whole though in another order, and
 * what follows is in the provider's order. From here on the rest can be asked for by its place.
 * `nothing` comes in the playlist's place when the channel has none, with the reason.
 */
export const PIECE = { playback: 0, playlist: 1, segment: 2, bytes: 3, complete: 4, settled: 5, nothing: 6 };
/** How long the first sound may keep the rest of the segment waiting. */
const SOUND_WAIT_MS = 400;
/** Headers of a segment's answer the player reads. */
const KEPT_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "x-csp-representation-id"];

/** Stands in for the response to a browser, as far as the media handler uses one. */
class Reply extends Writable {
  statusCode = 200;
  headers = new Map();
  headersSent = false;
  constructor(take) { super(); this.take = take; }
  status(code) { this.statusCode = code; return this; }
  setHeader(name, value) { this.headers.set(name.toLowerCase(), String(value)); return this; }
  getHeader(name) { return this.headers.get(name.toLowerCase()); }
  set(name, value) {
    if (typeof name === "string") return this.setHeader(name, value);
    for (const [key, item] of Object.entries(name)) this.setHeader(key, item);
    return this;
  }
  type(value) { return this.setHeader("content-type", value); }
  json(value) { return this.type("application/json").send(JSON.stringify(value)); }
  send(text) { return this.end(text); }
  _write(chunk, _encoding, done) { this.headersSent = true; this.take(chunk, this).then(() => done(), done); }
}

/** The segment playback begins with, `behind` from the end; null for a list of qualities or one with keys or init sections. */
export function firstSegment(playlist, behind) {
  if (/#EXT-X-(?:STREAM-INF|KEY|MAP|BYTERANGE|ENDLIST|PART)/.test(playlist)) return null;
  const lines = playlist.split(/\r?\n/).filter((text) => text.trim() && !text.startsWith("#")), line = lines.slice(-behind)[0];
  return line ? /^\/api\/media\/([A-Za-z0-9_-]+)$/.exec(line.trim()) : null;
}

/**
 * Answers `res` with `playback`, then with the playlist behind `playback.url` and its first
 * segment, `behind` from the end of the list. `handler` is the media handler, `asStream` asks the
 * provider for the channel in another way (see silent-channel.js).
 */
export async function sendLiveStart(req, res, playback, handler, behind, asStream) {
  // Without this header some reverse proxies hold small pieces back until more has arrived.
  res.status(200).set({ "Content-Type": LIVE_START_TYPE, "Cache-Control": "private, no-store", "X-Accel-Buffering": "no" });
  const gone = () => res.destroyed || res.writableEnded;
  const send = async (kind, bytes, ahead = false) => {
    if (gone()) throw new Error("The viewer left.");
    const head = Buffer.alloc(5);
    head[0] = kind;
    head.writeUInt32BE(bytes.length, 1);
    res.write(head);
    if (res.write(bytes) || ahead) return;
    await new Promise((resolve) => {
      const go = () => { res.off("drain", go); res.off("close", go); resolve(); };
      res.on("drain", go).on("close", go);
    });
  };
  /** Asks the media handler for a ticket, until `stop`; resolves with whether all of it came. */
  const ask = (token, range, take, stop) => new Promise((resolve) => {
    const reply = new Reply(take), leave = () => reply.destroy();
    if (gone()) return resolve(false);
    res.once("close", leave);
    stop?.addEventListener("abort", leave, { once: true });
    reply.on("error", () => {});
    reply.once("close", () => { res.off("close", leave); resolve(reply.writableFinished && reply.statusCode < 300); });
    const headers = { ...req.headers };
    for (const name of ["range", "if-none-match", "if-range"]) delete headers[name];
    if (range) headers.range = range;
    handler(Object.create(req, { method: { value: "GET" }, params: { value: { token } }, query: { value: {} }, headers: { value: headers } }), reply, () => reply.status(502).end());
  });
  try {
    await send(PIECE.playback, Buffer.from(JSON.stringify(playback)));
    const parts = [], silence = new AbortController();
    let reason = null;
    const silent = asStream && setTimeout(() => explainSilence(asStream, silence.signal).then((why) => { reason = why; silence.abort(); }, () => { /* The playlist came. */ }), SILENT_MS);
    const listed = await ask(playback.url.slice("/api/media/".length), null, async (chunk) => { parts.push(chunk); }, silence.signal);
    clearTimeout(silent); silence.abort();
    if (!listed) { if (reason) await send(PIECE.nothing, Buffer.from(reason)); return; }
    const playlist = Buffer.concat(parts);
    await send(PIECE.playlist, playlist);
    const first = firstSegment(playlist.toString("utf8"), behind);
    if (!first) return;
    let described = false, waiting, settled = false;
    const order = firstPictureAndSound();
    const whole = await ask(first[1], "bytes=0-", async (chunk, reply) => {
      // A refusal is explained in a few bytes; the player asks itself and shows what it is told.
      if (reply.statusCode >= 300) return;
      if (!described) {
        described = true;
        const headers = Object.fromEntries(KEPT_HEADERS.filter((name) => reply.getHeader(name)).map((name) => [name, reply.getHeader(name)]));
        await send(PIECE.segment, Buffer.from(JSON.stringify({ url: first[0], status: reply.statusCode, headers })));
      }
      const pieces = order.push(chunk);
      if (order.holding) waiting ??= setTimeout(() => { for (const piece of order.end()) if (!gone()) void send(PIECE.bytes, piece, true); }, SOUND_WAIT_MS);
      // While looking for the first sound the provider is read as fast as it sends (up to LEAD_LIMIT);
      // from then on only as fast as the viewer's connection takes it.
      for (const piece of pieces) await send(PIECE.bytes, piece, order.holding);
      if (order.holding || settled) return;
      clearTimeout(waiting);
      settled = true;
      await send(PIECE.settled, Buffer.alloc(0));
    });
    clearTimeout(waiting);
    for (const piece of order.end()) await send(PIECE.bytes, piece);
    if (whole && described) await send(PIECE.complete, Buffer.alloc(0));
  } catch { /* The viewer left. */ } finally { if (!gone()) res.end(); }
}
