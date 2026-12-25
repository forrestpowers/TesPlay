// Reads a provider's list while it arrives.
//
// A list of all films runs to 50 or 70 MB of JSON. Held whole, as text and then as objects, it
// took several times that in memory. Here the answer is unpacked (when it came compressed) and
// cut between two entries every half megabyte or so; each piece is read and turned into
// catalogue parts before the next, so only a little of it exists at any moment.
import { createHash } from "node:crypto";
import { buildPart, decodePart, listOf, PART_ITEMS } from "./catalog-index.js";
import { AnswerError, unpacked } from "./unpack.js";

/** Read this much of a list at a time. */
const PIECE_BYTES = 512 * 1024;
const space = (byte) => byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;

/** Cuts the text of a JSON array into pieces that are whole entries; `take` gets each piece's values. */
class Pieces {
  constructor(take, pieceBytes) { this.take = take; this.pieceBytes = pieceBytes; this.held = []; this.size = 0; this.wanted = pieceBytes; this.array = null; }
  joined() { const all = this.held.length === 1 ? this.held[0] : Buffer.concat(this.held, this.size); this.held = [all]; return all; }
  keep(rest) { this.held = rest.length ? [rest] : []; this.size = rest.length; }
  add(chunk) {
    this.held.push(chunk); this.size += chunk.length;
    if (this.array === null) {
      const all = this.joined();
      let at = all[0] === 0xef && all[1] === 0xbb ? 3 : 0;
      while (at < all.length && space(all[at])) at++;
      if (at >= all.length) return;
      this.array = all[at] === 0x5b;
      if (this.array) this.keep(all.subarray(at + 1));
    }
    // Anything but an array is read at the end, whole.
    if (!this.array || this.size < this.wanted) return;
    const all = this.joined();
    // A brace that closes an entry is followed by a comma. One inside an entry (a text, a list
    // of its own) can be too: what comes before it is then not complete JSON, and the brace before is tried.
    for (let end = all.length, tries = 0; tries < 40; tries++) {
      end = all.lastIndexOf(0x7d, end - 1);
      if (end <= 0) break;
      let comma = end + 1;
      while (comma < all.length && space(all[comma])) comma++;
      if (all[comma] !== 0x2c) continue;
      let values;
      try { values = JSON.parse(`[${all.toString("utf8", 0, end + 1)}]`); } catch { continue; }
      // The rest is copied, so the piece just read can be let go.
      this.keep(Buffer.from(all.subarray(comma + 1)));
      this.wanted = this.pieceBytes;
      return this.take(values);
    }
    this.wanted = this.size * 2;
  }
  end() {
    let value;
    try { value = JSON.parse((this.array ? "[" : "") + (this.held.length ? this.joined().toString("utf8") : "")); } catch { throw new AnswerError("invalid"); }
    if (value?.user_info && String(value.user_info.auth) !== "1") throw new AnswerError("rejected");
    this.take(listOf(value));
  }
}

/**
 * Turns the bytes of a list (`chunks`, sync or async) into catalogue parts, handing each to
 * `emit` as soon as it is made. Returns `{ items, digest }`: how many entries it had, and a
 * fingerprint of the parts, the same whenever the list is.
 */
export async function readList(kind, chunks, emit, { maxBytes, pieceBytes = PIECE_BYTES, pause } = {}) {
  const digest = createHash("sha256");
  let waiting = [], items = 0, made = 0;
  const make = async (raw) => {
    const part = buildPart(kind, raw);
    items += decodePart(part).count;
    digest.update(part); made++;
    emit(part);
    await pause?.();
  };
  const pieces = new Pieces((values) => { waiting = waiting.length ? waiting.concat(values) : values; }, pieceBytes);
  const settle = async (all) => {
    let from = 0;
    for (; waiting.length - from >= PART_ITEMS || (all && (from < waiting.length || !made)); from += PART_ITEMS) await make(waiting.slice(from, from + PART_ITEMS));
    if (from) waiting = waiting.slice(from);
  };
  for await (const chunk of unpacked(chunks, maxBytes)) { pieces.add(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)); if (waiting.length >= PART_ITEMS) await settle(false); }
  pieces.end();
  await settle(true);
  return { digest: digest.digest("base64url"), items };
}
