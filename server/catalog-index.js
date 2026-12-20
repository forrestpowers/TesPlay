// A provider's catalogue, prepared once so a request costs the page it returns.
//
// A provider lists films, series and channels by the hundred thousand. Answering a page,
// a search or "may this account play this title?" used to walk the whole list every time,
// which held up everything else the server does, video relay included.
//
// Here each list a provider sends is turned once into a "part": the titles exactly as the
// API serves them, already written out as JSON, beside small numeric columns (category,
// date added, whether the poster address is usable) and the lower-cased titles for search.
// A part is one block of bytes, so it is stored encrypted as it is, read back without
// parsing, and handed between threads without copying. Parts are joined into an index per
// connection and kind; a request reads only the entries it returns.
import { plainText, mediaDate } from "./text.js";
import { validateRemoteUrl } from "./media.js";

export const TMDB_CARD = "w342", TMDB_STILL = "w300", TMDB_BACKDROP = "w1280";
// An ordinary TMDB picture address: parsing and rebuilding it would give the same text back.
const TMDB_PLAIN = /^https:\/\/image\.tmdb\.org\/t\/p\/[A-Za-z0-9_]+\/(?=[A-Za-z0-9_.~-]*[A-Za-z0-9_~-])([A-Za-z0-9_.~-]+)$/;

/**
 * TMDB serves every picture in several widths, named in the address (/t/p/<size>/<file>).
 * Providers usually link the full-size original (often 0.2 to 0.5 MB); cards need far less.
 * Other addresses are returned unchanged.
 */
export function tmdbSized(url, size) {
  if (!url || typeof url !== "string") return url;
  const plain = TMDB_PLAIN.exec(url);
  if (plain) return `https://image.tmdb.org/t/p/${size}/${plain[1]}`;
  try {
    const u = new URL(url);
    if (u.hostname !== "image.tmdb.org") return url;
    const match = /^\/t\/p\/[^/]+\/([^/]+)$/.exec(u.pathname);
    if (!match) return url;
    u.pathname = `/t/p/${size}/${match[1]}`;
    return u.toString();
  } catch { return url; }
}
const firstUrl = (value) => (Array.isArray(value) ? value : [value]).find((v) => typeof v === "string" && /^https?:\/\//i.test(v));
const usableArtwork = (poster) => {
  if (!poster) return false;
  if (typeof poster === "string" && TMDB_PLAIN.test(poster)) return true;
  try { validateRemoteUrl(poster); return true; } catch { return false; }
};

/** How many titles one part holds: small enough to prepare, encrypt or store in a few milliseconds. */
export const PART_ITEMS = 2048;
const MAGIC = "TPC1";
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const align8 = (n) => (n + 7) & ~7;

/** A provider's answer as a list: providers send one object where a list of one is meant. */
export const listOf = (value) => (value == null ? [] : Array.isArray(value) ? value : [value]);

/**
 * Entries `from` to `to` of an Xtream list as one part. Entries without an identifier are
 * left out, as the catalogue always has.
 */
export function buildPart(kind, raw, from = 0, to = raw.length) {
  const size = Math.max(0, to - from);
  let json = Buffer.allocUnsafeSlow(Math.max(1024, size * 320)), used = 0, count = 0, differingKeys = false;
  const offsets = new Uint32Array(size + 1), cats = new Uint32Array(size), added = new Float64Array(size), flags = new Uint8Array(size);
  const idLens = new Uint32Array(size), keyLens = new Uint32Array(size), titleLens = new Uint32Array(size);
  const ids = [], keys = [], titles = [], catNames = [], catIndex = new Map();
  for (let n = from; n < to; n++) {
    const x = raw[n];
    if (!x || (x.stream_id == null && x.series_id == null)) continue;
    const id = String(x.series_id || x.stream_id), key = String(x.series_id ?? x.stream_id);
    const title = plainText(x.name), addedAt = mediaDate(x.added || x.last_modified);
    const poster = kind === "live" ? x.stream_icon : tmdbSized(x.stream_icon || x.cover, TMDB_CARD);
    const backdrop = kind === "series" ? firstUrl(x.backdrop_path) : undefined;
    const categoryName = String(x.category_id ?? "");
    const text = JSON.stringify({
      id, title, addedAt, type: kind, poster,
      ...(backdrop ? { backdrop: tmdbSized(backdrop, TMDB_BACKDROP) } : {}),
      description: plainText(x.plot),
      year: String(x.year || x.releaseDate?.slice?.(0, 4) || ""),
      category: `${kind}:${categoryName}`,
    });
    if (used + text.length * 3 > json.length) {
      const grown = Buffer.allocUnsafeSlow(Math.max(json.length * 2, used + text.length * 3));
      json.copy(grown, 0, 0, used);
      json = grown;
    }
    used += json.write(text, used);
    offsets[count + 1] = used;
    let category = catIndex.get(categoryName);
    if (category === undefined) { category = catNames.length; catNames.push(categoryName); catIndex.set(categoryName, category); }
    cats[count] = category;
    added[count] = Date.parse(addedAt || "") || 0;
    // Only film and series rows ask for titles with a poster.
    flags[count] = kind !== "live" && usableArtwork(poster) ? 1 : 0;
    const lower = title.toLowerCase();
    ids.push(id); keys.push(key); titles.push(lower);
    idLens[count] = id.length; keyLens[count] = key.length; titleLens[count] = lower.length;
    if (key !== id) differingKeys = true;
    count++;
  }
  const sections = [
    ["json", json.subarray(0, used)],
    ["offsets", offsets.subarray(0, count + 1)],
    ["cats", cats.subarray(0, count)],
    ["added", added.subarray(0, count)],
    ["flags", flags.subarray(0, count)],
    ["ids", Buffer.from(ids.join(""), "utf8")],
    ["idLens", idLens.subarray(0, count)],
    ["titles", Buffer.from(titles.join(""), "utf8")],
    ["titleLens", titleLens.subarray(0, count)],
    // The key a title is looked up by differs from the identifier served only for odd provider data.
    ...(differingKeys ? [["keys", Buffer.from(keys.join(""), "utf8")], ["keyLens", keyLens.subarray(0, count)]] : []),
  ];
  const layout = {};
  let length = 0;
  for (const [name, data] of sections) { layout[name] = [length, data.byteLength]; length = align8(length + data.byteLength); }
  const header = Buffer.from(JSON.stringify({ v: 1, kind, count, le: LITTLE_ENDIAN, catNames, sections: layout }), "utf8");
  const base = align8(8 + header.length);
  const out = Buffer.allocUnsafeSlow(base + length).fill(0);
  out.write(MAGIC, 0, "latin1");
  out.writeUInt32LE(header.length, 4);
  header.copy(out, 8);
  for (const [name, data] of sections)
    Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, base + layout[name][0]);
  return out;
}

/** The parts of a whole list, as their bytes. `pause`, when given, is awaited between parts. */
export async function buildParts(kind, value, pause) {
  const raw = listOf(value), parts = [];
  for (let from = 0; from < raw.length || !parts.length; from += PART_ITEMS) {
    parts.push(buildPart(kind, raw, from, Math.min(raw.length, from + PART_ITEMS)));
    if (pause) await pause();
  }
  return parts;
}

/** A part's bytes as readable columns. Nothing is copied unless the bytes are misaligned. */
export function decodePart(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (buffer.length < 8 || buffer.toString("latin1", 0, 4) !== MAGIC) throw new Error("Not a catalogue part.");
  const headerLength = buffer.readUInt32LE(4);
  const header = JSON.parse(buffer.toString("utf8", 8, 8 + headerLength));
  if (header.v !== 1 || header.le !== LITTLE_ENDIAN) throw new Error("Unsupported catalogue part.");
  const base = align8(8 + headerLength);
  const bytes = (name) => { const [offset, length] = header.sections[name]; return buffer.subarray(base + offset, base + offset + length); };
  const column = (name, Type) => {
    const data = bytes(name), start = data.byteOffset;
    return start % Type.BYTES_PER_ELEMENT === 0
      ? new Type(data.buffer, start, data.byteLength / Type.BYTES_PER_ELEMENT)
      : new Type(data.buffer.slice(start, start + data.byteLength));
  };
  const strings = (name, lengths) => {
    const text = bytes(name).toString("utf8"), out = new Array(lengths.length);
    for (let i = 0, at = 0; i < lengths.length; at += lengths[i++]) out[i] = text.slice(at, at + lengths[i]);
    return out;
  };
  const idLens = column("idLens", Uint32Array), titleLens = column("titleLens", Uint32Array);
  return {
    kind: header.kind, count: header.count, bytes: buffer.length, catNames: header.catNames,
    json: bytes("json"), offsets: column("offsets", Uint32Array), cats: column("cats", Uint32Array),
    added: column("added", Float64Array), flags: column("flags", Uint8Array),
    ids: () => strings("ids", idLens),
    keys: () => (header.sections.keys ? strings("keys", column("keyLens", Uint32Array)) : strings("ids", idLens)),
    titles: () => strings("titles", titleLens),
  };
}

/** Positions of `added`, newest first; equal dates keep their order. One linear pass per step. */
async function newestFirst(added, count, pause) {
  let order = new Uint32Array(count), spare = new Uint32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  for (let width = 1; width < count; width *= 2) {
    for (let low = 0; low < count; low += 2 * width) {
      const middle = Math.min(low + width, count), high = Math.min(low + 2 * width, count);
      let i = low, j = middle, k = low;
      while (i < middle && j < high) spare[k++] = added[order[j]] > added[order[i]] ? order[j++] : order[i++];
      while (i < middle) spare[k++] = order[i++];
      while (j < high) spare[k++] = order[j++];
    }
    [order, spare] = [spare, order];
    if (pause) await pause();
  }
  return order;
}

/** The last position in `starts` (ascending) that is at or before `at`. */
function positionOf(starts, count, at) {
  let low = 0, high = count - 1;
  while (low < high) {
    const middle = (low + high + 1) >>> 1;
    if (starts[middle] <= at) low = middle; else high = middle - 1;
  }
  return low;
}

/**
 * Joins parts into the index of one connection and kind.
 * `selected` is the set of chosen category ids ("movie:12"), or null when every category is
 * loaded. With a selection, a title is kept only when its own category is chosen, and a
 * title listed in several chosen categories appears once: where it was first listed, with
 * the details of its last listing.
 */
export async function composeIndex(kind, parts, selected = null, pause) {
  const total = parts.reduce((sum, part) => sum + part.count, 0);
  const partOf = new Uint32Array(total), localOf = new Uint32Array(total), cats = new Uint32Array(total);
  const added = new Float64Array(total), flags = new Uint8Array(total);
  const keys = new Array(total), titles = new Array(total), catIds = [], catIndex = new Map();
  const seen = selected ? new Map() : null;
  let count = 0;
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    const category = part.catNames.map((name) => {
      const id = `${kind}:${name}`;
      if (selected && !selected.has(id)) return -1;
      let index = catIndex.get(id);
      if (index === undefined) { index = catIds.length; catIds.push(id); catIndex.set(id, index); }
      return index;
    });
    if (category.some((index) => index >= 0)) {
      const partKeys = part.keys(), partTitles = part.titles();
      for (let i = 0; i < part.count; i++) {
        const global = category[part.cats[i]];
        if (global < 0) continue;
        let slot = count;
        if (seen) {
          const earlier = seen.get(partKeys[i]);
          if (earlier !== undefined) slot = earlier; else seen.set(partKeys[i], count);
        }
        partOf[slot] = p; localOf[slot] = i; cats[slot] = global; added[slot] = part.added[i]; flags[slot] = part.flags[i];
        keys[slot] = partKeys[i]; titles[slot] = partTitles[i];
        if (slot === count) count++;
      }
    }
    if (pause) await pause();
  }
  keys.length = count; titles.length = count;
  const titleStarts = new Uint32Array(count + 1), keyStarts = new Uint32Array(count + 1);
  let titleAt = 0, keyAt = 1;
  for (let i = 0; i < count; i++) {
    titleStarts[i] = titleAt; titleAt += titles[i].length + 1;
    keyStarts[i] = keyAt; keyAt += keys[i].length + 1;
  }
  titleStarts[count] = titleAt; keyStarts[count] = keyAt;
  if (pause) await pause();
  const titleText = titles.join("\n"), keyText = `\n${keys.join("\n")}\n`;
  if (pause) await pause();
  const recent = await newestFirst(added, count, pause);
  const used = new Set(partOf.subarray(0, count));
  return {
    kind, count, catIds,
    cats: cats.subarray(0, count), added: added.subarray(0, count), flags: flags.subarray(0, count), recent,
    titleText, titleStarts,
    bytes: [...used].reduce((sum, p) => sum + parts[p].bytes, 0) + count * 29 + 2 * (titleText.length + keyText.length),
    /** The title at `position`, as the API serves it (before per-request fields). */
    item(position) {
      const part = parts[partOf[position]], local = localOf[position];
      return JSON.parse(part.json.toString("utf8", part.offsets[local], part.offsets[local + 1]));
    },
    /** The position of the title a provider lists under `key`, or -1. */
    find(key) {
      if (key.includes("\n")) return -1;
      const needle = `\n${key}\n`;
      for (let at = keyText.indexOf(needle); at !== -1; at = keyText.indexOf(needle, at + 1)) {
        const position = positionOf(keyStarts, count, at + 1);
        if (keyStarts[position] === at + 1 && keyStarts[position + 1] === at + 1 + key.length + 1) return position;
      }
      return -1;
    },
    /** The category ("movie:12") of the title listed under `key`, or undefined. */
    categoryOf(key) {
      const position = this.find(key);
      return position < 0 ? undefined : catIds[cats[position]];
    },
  };
}

/** Marks, per title, whether its lower-cased title contains `needle`; or the next match from `from`. */
function nextMatch(index, needle, from) {
  const text = index.titleText, starts = index.titleStarts;
  for (let at = text.indexOf(needle, from); at !== -1; at = text.indexOf(needle, at + 1)) {
    const position = positionOf(starts, index.count, at);
    // A match must lie inside one title, not run across the line that separates two.
    if (at + needle.length <= starts[position + 1] - 1) return position;
  }
  return -1;
}

/**
 * One page of the titles that pass, with whether more follow.
 * `sources` are `{ index, mask }` in the order their titles are listed; `mask[c]` is 1 when
 * the category `index.catIds[c]` may be shown to this request (access and category filter).
 * Returns `{ hits: [{ source, position }], hasMore }`.
 */
export function queryIndexes(sources, { q = "", sortRecent = false, preferArtwork = false, page = 1, limit = 60 } = {}) {
  const needle = q.toLowerCase();
  const active = sources.filter(({ index, mask }) => index.count && mask.includes(1));
  // Home rows prefer titles with a usable poster, when the selection has any.
  const artwork = preferArtwork && active.some(({ index, mask }) => {
    for (let i = 0; i < index.count; i++) if (index.flags[i] && mask[index.cats[i]]) return true;
    return false;
  });
  const skip = (page - 1) * limit, hits = [];
  let passed = 0, hasMore = false;
  /** Counts a passing title; false once the page is full and another title is known to follow. */
  const take = (source, position) => {
    if (passed++ < skip) return true;
    if (hits.length < limit) { hits.push({ source, position }); return true; }
    hasMore = true;
    return false;
  };
  if (!sortRecent) {
    scan: for (const source of active) {
      const { index, mask } = source;
      const open = !artwork && !mask.includes(0);
      if (!needle) {
        let i = 0;
        // Nothing to test per title: step over the pages before this one.
        if (open && passed < skip) { i = Math.min(index.count, skip - passed); passed += i; }
        for (; i < index.count; i++)
          if ((open || (mask[index.cats[i]] && (!artwork || index.flags[i]))) && !take(source, i)) break scan;
      } else {
        for (let i = nextMatch(index, needle, 0); i !== -1; i = nextMatch(index, needle, index.titleStarts[i + 1]))
          if ((open || (mask[index.cats[i]] && (!artwork || index.flags[i]))) && !take(source, i)) break scan;
      }
    }
    return { hits, hasMore };
  }
  // Newest first across every source; equal dates keep the listed order.
  const cursors = active.map((source) => {
    const { index, mask } = source;
    let matched = null;
    if (needle) {
      matched = new Uint8Array(index.count);
      for (let i = nextMatch(index, needle, 0); i !== -1; i = nextMatch(index, needle, index.titleStarts[i + 1])) matched[i] = 1;
    }
    const cursor = { source, at: -1, position: -1, advance() {
      for (this.at++; this.at < index.count; this.at++) {
        const i = index.recent[this.at];
        if (mask[index.cats[i]] && (!artwork || index.flags[i]) && (!matched || matched[i])) { this.position = i; return; }
      }
      this.position = -1;
    } };
    cursor.advance();
    return cursor;
  });
  for (;;) {
    let best = null;
    for (const cursor of cursors)
      if (cursor.position !== -1 && (!best || cursor.source.index.added[cursor.position] > best.source.index.added[best.position])) best = cursor;
    if (!best || !take(best.source, best.position)) break;
    best.advance();
  }
  return { hits, hasMore };
}
