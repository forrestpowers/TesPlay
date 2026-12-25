// The index of a film, collected for the player in one go.
//
// A player finds a film's pictures and sound through its index. An MP4 has it at the front or at the
// very end; a Matroska file has part of it at either end. For a two-hour film it is about 5 MB, and
// the player had to find its way there over the viewer's connection, one trip at a time. The server
// is close to the provider: it reads the index here, over one provider connection at a time, while
// the answer to "play this" is still travelling to the player, and sends it on compressed.
//
// This only finds byte ranges and hands them over unchanged; the player still does all the reading
// of what they mean. Whatever is not recognised is left to the player, which reads the file itself.
//
// On the way past, what the header says is read here too (film-facts.js): whether the film can be
// played as it is, or has to be converted, is known before the index is complete.
import { element, elements, fieldsOf, matroskaFacts, mp4Facts, unsigned } from "./film-facts.js";

/** The least the player's reader fetches from any place it opens (Mediabunny's UrlSource). */
const READ_AT_LEAST = 512 * 1024;
/** Where that reader starts when it wants the bytes at `position`: up to 128 KB before it. */
const readerStart = (position) => Math.max(0, Math.floor((position - 65536) / 65536) * 65536);
/** Skipping less than this is quicker by reading on than by asking the provider again. */
const READ_ON = 256 * 1024;
/** A larger index is left to the player, which keeps no more than this either (src/kept-files.ts). */
export const MAX_OPENING_BYTES = 24 * 1024 * 1024;

/** One provider connection's bytes, from `start` as far as they have been read. */
class Part {
  constructor(start, connection, write) {
    this.start = this.end = start; this.connection = connection; this.write = write;
    this.chunks = []; this.open = true;
    this.iterator = connection.body[Symbol.asyncIterator]();
  }
  async readTo(position) {
    while (this.open && this.end < position) {
      const { value, done } = await this.iterator.next();
      if (done) this.open = false;
      else { this.write(this.end, value); this.chunks.push(value); this.end += value.length; }
    }
    return this.end >= position;
  }
  /** `length` bytes at `position`, which have been read. */
  bytes(position, length) {
    const parts = [];
    let at = this.start;
    for (const chunk of this.chunks) {
      const from = Math.max(position, at), to = Math.min(position + length, at + chunk.length);
      if (from < to) parts.push(chunk.subarray(from - at, to - at));
      at += chunk.length;
      if (at >= position + length) break;
    }
    return Buffer.concat(parts);
  }
  close() { if (this.open) { this.open = false; this.connection.close(); } }
}

/** Walks an MP4's top-level boxes to `moov`, wherever it is. */
async function readMp4Index(file) {
  for (let position = 0, count = 0; position + 8 <= file.total && count < 64; count++) {
    const head = await file.bytes(position, Math.min(16, file.total - position));
    let size = head.readUInt32BE(0);
    const type = head.toString("latin1", 4, 8);
    // Another kind of file, like an AVI: these bytes mean something else, and lead nowhere.
    if (!/^[\w \xa9]{4}$/.test(type)) return false;
    if (size === 1 && head.length === 16) size = Number(head.readBigUInt64BE(8));
    if (size < 8 || position + size > file.total) return false;
    if (type === "moov") {
      if (!await file.reach(position, size)) return false;
      if (file.listening) file.header(mp4Facts({ moov: (await file.bytes(position, size)).subarray(size === head.readUInt32BE(0) ? 8 : 16), total: file.total }));
      return true;
    }
    position += size;
  }
  return false;
}

const EBML = 0x1a45dfa3, SEGMENT = 0x18538067, SEEK_HEAD = 0x114d9b74, SEEK = 0x4dbb, SEEK_ID = 0x53ab, SEEK_POSITION = 0x53ac, CUES = 0x1c53bb6b, CLUSTER = 0x1f43b675;
const INFO = 0x1549a966, TRACKS = 0x1654ae6b, TIMESTAMP_SCALE = 0x2ad7b1, TIMESTAMP = 0xe7, SIMPLE_BLOCK = 0xa3, BLOCK_GROUP = 0xa0, BLOCK = 0xa1;

/**
 * At what second each track begins, by track number: the first block of each in the first cluster.
 * The player needs this before it can go to any other place in the film, and has to read that whole
 * cluster for it, often some megabytes. Tracks that begin beyond the part read anyway are left out.
 * `times` has the times of all the blocks passed, by track.
 */
async function trackStarts(file, position, scale) {
  const starts = {}, times = {};
  let cluster = null;
  for (; position + 32 <= Math.min(READ_AT_LEAST, file.total);) {
    const bytes = await file.bytes(position, 32), found = element(bytes);
    if (!found) break;
    if (found.id === BLOCK_GROUP) { position += found.header; continue; }
    if (found.id === TIMESTAMP) cluster = unsigned(bytes.subarray(found.header, found.header + found.size));
    else if ((found.id === SIMPLE_BLOCK || found.id === BLOCK) && cluster !== null) {
      // The track number, as a number of variable length, then the time since the cluster's.
      const length = Math.clz32(bytes[found.header]) - 23;
      if (length > 4) break;
      const track = bytes.readUIntBE(found.header, length) - 2 ** (7 * length);
      const time = (cluster + bytes.readInt16BE(found.header + length)) / (1e9 / scale);
      starts[track] ??= time; (times[track] ??= []).push(time);
    } else if (found.id > 0xffffff) break;
    if (found.size === null) break;
    position += found.header + found.size;
  }
  return { starts, times };
}

/** Reads a Matroska file's opening elements, up to the first picture, and the cue list they point to. */
async function readMatroskaIndex(file) {
  const header = async (position) => position + 5 <= file.total ? element(await file.bytes(position, Math.min(12, file.total - position))) : null;
  const top = await header(0);
  if (top?.id !== EBML || top.size === null) return false;
  const segmentAt = top.header + top.size, segment = await header(segmentAt);
  if (segment?.id !== SEGMENT) return false;
  const base = segmentAt + segment.header, whole = (position, { header: length, size }) => file.bytes(position, length + size);
  let cues = NaN, scale = 1e6, info = null, tracks = null;
  for (let position = base, count = 0; count < 64; count++) {
    const next = await header(position);
    if (!next) return false;
    if (next.id === CLUSTER) {
      let first = null;
      const passed = () => first ??= trackStarts(file, position + next.header, scale);
      if (file.listening && info && tracks) {
        const facts = await matroskaFacts({ info, tracks, total: file.total, sample: async (track) => (await passed()).times[track] ?? [] });
        file.header(facts && { ...facts, scale, ebml: await file.bytes(0, segmentAt), info, base, first: position });
      }
      file.starts = (await passed()).starts;
      break;
    }
    if (next.size === null || !await file.reach(position, next.header + next.size)) return false;
    if (next.id === INFO) {
      info = await whole(position, next);
      scale = unsigned(fieldsOf(info.subarray(next.header)).get(TIMESTAMP_SCALE)) || 1e6;
    }
    if (file.listening && next.id === TRACKS) tracks = await whole(position, next);
    if (file.listening && next.id === CUES) file.cues = await whole(position, next);
    if (next.id === SEEK_HEAD) for (const entry of elements(await file.bytes(position + next.header, next.size))) {
      const fields = entry.id === SEEK ? new Map([...elements(entry.data)].map((field) => [field.id, field.data])) : new Map();
      if (unsigned(fields.get(SEEK_ID)) === CUES) cues = base + unsigned(fields.get(SEEK_POSITION));
    }
    position += next.header + next.size;
  }
  // No list, or one the loop above has already passed.
  if (!Number.isSafeInteger(cues) || file.cues || !file.listening && file.has(cues, 1)) return true;
  const list = await header(cues);
  if (list?.id !== CUES || list.size === null || !await file.reach(cues, list.header + list.size)) return false;
  if (file.listening) file.cues = await whole(cues, list);
  return true;
}

/**
 * Reads what a player reads before a film's first picture, and gives each piece to `write(position,
 * bytes)` as it arrives.
 *
 * `open(from)` opens the file at a byte and resolves `{ total, identity, body, close }`; it rejects
 * when the file cannot be read by range. At most one connection is open at any time.
 *
 * `header(facts)` is called once, as soon as the header has been read: with what is in the film
 * (film-facts.js), or null when it does not say.
 *
 * Resolves `{ starts, cues, rest }`. `starts` says at what second each track begins, where that saves
 * the player a longer read. `cues` is a Matroska film's list of places, for whoever gave `header`.
 * `rest` is the connection to play on from, still open, and the byte it stands `at`, when the whole
 * index was at the front; the caller closes it. Otherwise it is null and everything is closed.
 */
export async function readFilmOpening(open, write, { maxBytes = MAX_OPENING_BYTES, header = null } = {}) {
  const parts = [];
  let told = !header;
  const tell = (facts) => { if (!told) { told = true; header(facts && { ...facts, size: first.total }); } };
  let current = null, first = null;
  const openAt = async (start) => {
    if (current) {
      await current.readTo(Math.min(current.start + READ_AT_LEAST, first.total));
      current.close();
    }
    const connection = await open(start);
    first ??= connection;
    if (connection.total !== first.total || connection.identity !== first.identity) { connection.close(); throw new Error("The file changed while it was being opened."); }
    parts.push(current = new Part(start, connection, write));
  };
  const has = (position, length) => parts.find((part) => part.start <= position && position + length <= part.end);
  const file = {
    starts: null, cues: null, listening: !!header, header: tell,
    get total() { return first.total; },
    has,
    /** Reads up to the end of these bytes; false when that would be too much. */
    async reach(position, length) {
      if (has(position, length)) return true;
      if (position + length > first.total) return false;
      const read = parts.reduce((sum, part) => sum + part.end - part.start, 0);
      const onward = position >= current.start && position <= current.end + READ_ON;
      if (read + position + length - (onward ? current.end : readerStart(position)) > maxBytes) return false;
      if (!onward) await openAt(readerStart(position));
      return current.readTo(position + length);
    },
    async bytes(position, length) {
      if (!await file.reach(position, length)) throw new Error("The file ends early.");
      return has(position, length).bytes(position, length);
    },
  };
  try {
    await openAt(0);
    if (first.total < 16) throw new Error("The file is too short.");
    const found = await ((await file.bytes(0, 4)).readUInt32BE(0) === EBML ? readMatroskaIndex : readMp4Index)(file);
    tell(null);
    if (found) await current.readTo(Math.min(current.start + READ_AT_LEAST, first.total));
    if (found && parts.length === 1 && current.open && current.end < first.total) return { starts: file.starts, cues: file.cues, rest: { at: current.end, connection: first, iterator: current.iterator } };
    current.close();
    return { starts: file.starts, cues: file.cues, rest: null };
  } catch (error) {
    current?.close();
    throw error;
  }
}

/** One piece as it is sent to the player: where it belongs in the file, its length, its bytes. `starts` goes at -1. */
export function frame(position, bytes) {
  const head = Buffer.alloc(12);
  head.writeDoubleBE(position);
  head.writeUInt32BE(bytes.length, 8);
  return [head, bytes];
}
