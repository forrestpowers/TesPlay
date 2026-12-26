// A provider's catalogue, prepared once so a request costs the page it returns.
//
// A provider lists films, series and channels by the hundred thousand. Answering a page,
// a search or "may this account play this title?" used to walk the whole list every time,
// which held up everything else the server does, video relay included.
//
// Here each list a provider sends is turned once into a "part": the titles exactly as the
// API serves them, already written out as JSON, beside small numeric columns (category,
// date added, TMDB number, whether the poster address is usable) and the words of its titles
// for search. A part is one block of bytes, so it is stored encrypted as it is, read back
// without parsing, and handed between threads without copying. Parts are joined into an index
// per connection and kind; a request reads only the entries it returns.
import { plainText, mediaDate } from "./text.js";
import { validateRemoteUrl } from "./media.js";
import { readName } from "./catalog-text.js";
import { search } from "./catalog-search.js";
import { archiveDays } from "./catchup.js";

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

// What `flags` says about a title: it has a poster that can be shown; its name says 4K, HDR or H.265; its channel keeps
// what it has shown (see catchup.js).
export const HAS_POSTER = 1, HEAVY = 2, ARCHIVED = 4;
/** The form a part is written in now. Channels have a newer one, since they say how long they keep what they have shown. */
const formOf = (kind) => (kind === "live" ? 3 : 2);
/** Names as numbers: the words used, and per name which words in what order (see `readName`). */
function wordColumns(kind, names, years) {
  const words = [], wordIndex = new Map(), ids = [], shape = new Uint8Array(names.length * 3), heavy = new Uint8Array(names.length);
  for (let i = 0; i < names.length; i++) {
    const name = readName(names[i], { live: kind === "live", year: years?.[i] });
    for (const word of name.words) {
      let id = wordIndex.get(word);
      if (id === undefined) { id = words.length; words.push(word); wordIndex.set(word, id); }
      ids.push(id);
    }
    shape[i * 3] = name.lead; shape[i * 3 + 1] = name.main; shape[i * 3 + 2] = name.words.length;
    if (name.heavy) heavy[i] = 1;
  }
  return { words, wordIds: Uint32Array.from(ids), shape, heavy };
}
/**
 * What a channel's programme guide is kept under: channels that carry the same guide id show
 * the same programmes, except one that runs an hour later ("BBC One +1").
 */
const guideKey = (x) => {
  const id = String(x.epg_channel_id ?? "").trim().toLowerCase().slice(0, 200).replace(/\s+/g, " ");
  return id && `${id}${/\+\s?(\d{1,2})\b/.exec(String(x.name ?? ""))?.[0].replace(/\s/g, "") ?? ""}`;
};

/**
 * Entries `from` to `to` of an Xtream list as one part. Entries without an identifier are
 * left out, as the catalogue always has.
 */
export function buildPart(kind, raw, from = 0, to = raw.length) {
  const size = Math.max(0, to - from);
  let json = Buffer.allocUnsafeSlow(Math.max(1024, size * 320)), used = 0, count = 0, differingKeys = false;
  const offsets = new Uint32Array(size + 1), cats = new Uint32Array(size), added = new Float64Array(size), flags = new Uint8Array(size);
  const idLens = new Uint32Array(size), keyLens = new Uint32Array(size), tmdb = new Uint32Array(size), guides = new Uint32Array(size);
  const ids = [], keys = [], titles = [], years = [], catNames = [], catIndex = new Map(), guideNames = [], guideIndex = new Map();
  for (let n = from; n < to; n++) {
    const x = raw[n];
    if (!x || (x.stream_id == null && x.series_id == null)) continue;
    const id = String(x.series_id || x.stream_id), key = String(x.series_id ?? x.stream_id);
    const title = plainText(x.name), addedAt = mediaDate(x.added || x.last_modified);
    const poster = kind === "live" ? x.stream_icon : tmdbSized(x.stream_icon || x.cover, TMDB_CARD);
    const backdrop = kind === "series" ? firstUrl(x.backdrop_path) : undefined;
    const categoryName = String(x.category_id ?? ""), year = String(x.year || x.releaseDate?.slice?.(0, 4) || "");
    const catchupDays = kind === "live" ? archiveDays(x) : 0;
    const text = JSON.stringify({
      id, title, addedAt, type: kind, poster,
      ...(backdrop ? { backdrop: tmdbSized(backdrop, TMDB_BACKDROP) } : {}),
      description: plainText(x.plot), year, category: `${kind}:${categoryName}`, ...(catchupDays ? { catchupDays } : {}),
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
    flags[count] = kind === "live" ? (catchupDays ? ARCHIVED : 0) : usableArtwork(poster) ? HAS_POSTER : 0;
    const film = kind === "live" ? 0 : Number(x.tmdb_id ?? x.tmdb);
    if (film > 0 && film < 2 ** 32) tmdb[count] = film;
    const guide = kind === "live" ? guideKey(x) : "";
    if (guide) {
      let at = guideIndex.get(guide);
      if (at === undefined) { guideNames.push(guide); guideIndex.set(guide, at = guideNames.length); }
      guides[count] = at;
    }
    ids.push(id); keys.push(key); titles.push(title); years.push(year);
    idLens[count] = id.length; keyLens[count] = key.length;
    if (key !== id) differingKeys = true;
    count++;
  }
  const names = wordColumns(kind, titles, years);
  for (let i = 0; i < count; i++) if (names.heavy[i]) flags[i] |= HEAVY;
  const sections = [
    ["json", json.subarray(0, used)],
    ["offsets", offsets.subarray(0, count + 1)],
    ["cats", cats.subarray(0, count)],
    ["added", added.subarray(0, count)],
    ["flags", flags.subarray(0, count)],
    ["ids", Buffer.from(ids.join(""), "utf8")],
    ["idLens", idLens.subarray(0, count)],
    ["words", Buffer.from(names.words.join("\n"), "utf8")],
    ["wordIds", names.wordIds],
    ["shape", names.shape],
    ...(kind === "live"
      ? [["guideNames", Buffer.from(guideNames.join("\n"), "utf8")], ["guides", guides.subarray(0, count)]]
      : [["tmdb", tmdb.subarray(0, count)]]),
    // The key a title is looked up by differs from the identifier served only for odd provider data.
    ...(differingKeys ? [["keys", Buffer.from(keys.join(""), "utf8")], ["keyLens", keyLens.subarray(0, count)]] : []),
  ];
  const layout = {};
  let length = 0;
  for (const [name, data] of sections) { layout[name] = [length, data.byteLength]; length = align8(length + data.byteLength); }
  const header = Buffer.from(JSON.stringify({ v: formOf(kind), kind, count, le: LITTLE_ENDIAN, catNames, sections: layout }), "utf8");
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

/**
 * A part's bytes as readable columns. Nothing is copied unless the bytes are misaligned.
 * Parts of version 1 have no TMDB numbers, guide ids or words, and channels of version 2 do not say
 * whether they keep what they have shown: they are shown and searched all the same until the list is
 * fetched again, which `outdated` asks for.
 */
export function decodePart(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (buffer.length < 8 || buffer.toString("latin1", 0, 4) !== MAGIC) throw new Error("Not a catalogue part.");
  const headerLength = buffer.readUInt32LE(4);
  const header = JSON.parse(buffer.toString("utf8", 8, 8 + headerLength));
  if (![1, 2, 3].includes(header.v) || header.le !== LITTLE_ENDIAN) throw new Error("Unsupported catalogue part.");
  const base = align8(8 + headerLength), { kind, count, sections } = header;
  const bytes = (name) => { const [offset, length] = sections[name]; return buffer.subarray(base + offset, base + offset + length); };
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
  const lines = (name) => { const text = bytes(name).toString("utf8"); return text ? text.split("\n") : []; };
  const idLens = column("idLens", Uint32Array), outdated = header.v < formOf(kind);
  return {
    kind, count, bytes: buffer.length, outdated, catNames: header.catNames,
    json: bytes("json"), offsets: column("offsets", Uint32Array), cats: column("cats", Uint32Array),
    added: column("added", Float64Array), flags: column("flags", Uint8Array),
    tmdb: sections.tmdb ? column("tmdb", Uint32Array) : null,
    guides: sections.guides ? { names: lines("guideNames"), ids: column("guides", Uint32Array) } : null,
    ids: () => strings("ids", idLens),
    keys: () => (sections.keys ? strings("keys", column("keyLens", Uint32Array)) : strings("ids", idLens)),
    names: () => (header.v === 1 ? wordColumns(kind, strings("titles", column("titleLens", Uint32Array)))
      : { words: lines("words"), wordIds: column("wordIds", Uint32Array), shape: column("shape", Uint8Array) }),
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
  const added = new Float64Array(total), flags = new Uint8Array(total), keys = new Array(total), catIds = [], catIndex = new Map();
  const seen = selected ? new Map() : null, step = pause || (() => {});
  const guideNames = [null], guideIndex = new Map(), guides = kind === "live" ? new Uint32Array(total) : null, NO_ANSWER = 0xffffffff;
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
    if (!category.some((index) => index >= 0)) continue;
    const guideOf = guides && part.guides?.names.map((name) => {
      let at = guideIndex.get(name);
      if (at === undefined) { at = guideNames.length; guideNames.push(name); guideIndex.set(name, at); }
      return at;
    });
    const partKeys = part.keys();
    for (let i = 0; i < part.count; i++) {
      const global = category[part.cats[i]];
      if (global < 0) continue;
      let slot = count;
      if (seen) {
        const earlier = seen.get(partKeys[i]);
        if (earlier !== undefined) slot = earlier; else seen.set(partKeys[i], count);
      }
      partOf[slot] = p; localOf[slot] = i; cats[slot] = global; added[slot] = part.added[i]; flags[slot] = part.flags[i];
      if (guides) guides[slot] = !guideOf ? NO_ANSWER : part.guides.ids[i] && guideOf[part.guides.ids[i] - 1];
      keys[slot] = partKeys[i];
      if (slot === count) count++;
    }
    await step();
  }
  keys.length = count;
  const archived = new Uint8Array(catIds.length);
  for (let i = 0; i < count; i++) if (flags[i] & ARCHIVED) archived[cats[i]] = 1;
  const keyStarts = new Uint32Array(count + 1);
  let keyAt = 1;
  for (let i = 0; i < count; i++) { keyStarts[i] = keyAt; keyAt += keys[i].length + 1; }
  keyStarts[count] = keyAt;
  const keyText = `\n${keys.join("\n")}\n`;
  await step();
  // The copies of one film ("Kill", "4K: Kill"), each pointing to the next, the last to the first.
  let copies = null, tmdb = null;
  if (parts.some((part) => part.tmdb)) {
    copies = new Uint32Array(count); tmdb = new Uint32Array(count);
    const last = new Map();
    for (let i = 0; i < count; i++) {
      const film = tmdb[i] = parts[partOf[i]].tmdb?.[localOf[i]] ?? 0, before = film ? last.get(film) : undefined;
      if (before === undefined) copies[i] = i; else { copies[i] = copies[before]; copies[before] = i; }
      if (film) last.set(film, i);
      if (!(i & 8191)) await step();
    }
  }
  const recent = await newestFirst(added, count, pause);
  const used = new Set(partOf.subarray(0, count));
  let searchable = null, archives = null;
  /** What a search needs: which words each title has, in order, and which titles have each word. */
  async function prepare(step = () => {}) {
    // Every word once, with a number; `spelled[p]` turns a part's own word numbers into these.
    const words = new Map(), spelled = [];
    for (const [p, part] of parts.entries()) {
      if (!used.has(p)) { spelled.push(null); continue; }
      const names = part.names(), numbers = new Uint32Array(names.words.length), starts = new Uint32Array(part.count + 1);
      await step();
      for (let i = 0; i < numbers.length; i++) {
        let number = words.get(names.words[i]);
        if (number === undefined) words.set(names.words[i], number = words.size);
        numbers[i] = number;
      }
      for (let i = 0; i < part.count; i++) starts[i + 1] = starts[i] + names.shape[i * 3 + 2];
      spelled.push({ numbers, starts, wordIds: names.wordIds, shape: names.shape });
      await step();
    }
    const shape = new Uint8Array(count * 3), nameStarts = new Uint32Array(count + 1), uses = new Uint32Array(words.size + 1);
    for (let i = 0; i < count; i++) {
      const { shape: from } = spelled[partOf[i]], local = localOf[i] * 3;
      shape[i * 3] = from[local]; shape[i * 3 + 1] = from[local + 1]; shape[i * 3 + 2] = from[local + 2];
      nameStarts[i + 1] = nameStarts[i] + from[local + 2];
      if (!(i & 8191)) await step();
    }
    const nameWords = new Uint32Array(nameStarts[count]);
    for (let i = 0; i < count; i++) {
      const { numbers, starts, wordIds } = spelled[partOf[i]];
      for (let from = starts[localOf[i]], at = nameStarts[i]; at < nameStarts[i + 1]; at++) uses[(nameWords[at] = numbers[wordIds[from++]]) + 1]++;
      if (!(i & 8191)) await step();
    }
    for (let w = 0; w < words.size; w++) uses[w + 1] += uses[w];
    const titlesOf = new Uint32Array(nameWords.length), filled = uses.slice();
    for (let i = 0; i < count; i++) {
      for (let at = nameStarts[i]; at < nameStarts[i + 1]; at++) titlesOf[filled[nameWords[at]]++] = i;
      if (!(i & 8191)) await step();
    }
    const list = [...words.keys()], wordStarts = new Uint32Array(list.length + 1);
    for (let w = 0, at = 1; w <= list.length; w++) { wordStarts[w] = at; if (w < list.length) at += list[w].length + 1; }
    const wordText = `\n${list.join("\n")}\n`;
    await step();
    // The word map takes about 80 bytes a word.
    this.bytes += count * 7 + 8 * nameWords.length + words.size * 88 + 2 * wordText.length;
    Object.assign(this, { words, wordText, wordStarts, uses, titlesOf, nameWords, nameStarts, shape });
  }
  return {
    kind, count, catIds,
    cats: cats.subarray(0, count), added: added.subarray(0, count), flags: flags.subarray(0, count), recent, copies, tmdb,
    outdated: parts.some((part) => part.outdated),
    /** For each category whether channels in it keep what they have shown. */
    archived,
    bytes: [...used].reduce((sum, p) => sum + parts[p].bytes, 0) + count * (25 + (copies ? 8 : 0) + (guides ? 4 : 0)) + keyText.length,
    /** Makes ready for searches; until then the lists can be shown, not searched. Done once. */
    prepareSearch(pause) { return searchable ??= prepare.call(this, pause); },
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
    /** The channels that keep what they have shown, each with for how many days: `[key, days]`. */
    get archives() {
      if (archives) return archives;
      archives = [];
      for (let i = 0; i < count; i++) if (flags[i] & ARCHIVED) archives.push([keyText.slice(keyStarts[i], keyStarts[i + 1] - 1), this.item(i).catchupDays]);
      return archives;
    },
    /** For how many days the channel listed under `key` keeps what it has shown; 0 for none, or when that is not known. */
    archiveOf(key) {
      const position = this.find(key);
      return position >= 0 && flags[position] & ARCHIVED ? this.item(position).catchupDays : 0;
    },
    /**
     * What the programme guide of the channel listed under `key` is kept under: null when the
     * provider gives it no guide id, undefined when that is not known.
     */
    guideOf(key) {
      const position = guides ? this.find(key) : -1;
      return position < 0 || guides[position] === NO_ANSWER ? undefined : guideNames[guides[position]];
    },
  };
}

/** The titles that match (`match[i]` is not 255), best first; equals stay in `order`, or in the list's when that is null. */
function ranked(match, order) {
  const at = new Uint32Array(257), count = match.length;
  for (let i = 0; i < count; i++) at[match[i] + 1]++;
  const result = new Uint32Array(count - at[256]);
  for (let how = 1; how < 256; how++) at[how] += at[how - 1];
  for (let n = 0; n < count; n++) { const i = order === null ? n : order[n], how = match[i]; if (how !== 255) result[at[how]++] = i; }
  return result;
}
/**
 * One page of the titles that pass, with whether more follow.
 * `sources` are `{ index, mask, heavy }` in the order their titles are listed; `mask[c]` is 1
 * when the category `index.catIds[c]` may be shown to this request (access and category
 * filter), `heavy[c]` (optional) when the category holds titles that are hard to play.
 * A search (`index.prepareSearch` first) puts the best matches first, then the newest; `sortRecent` puts the newest first.
 * Where a film is listed several times, the copy that plays most easily takes the first of
 * their places; with `onePerFilm` it is the only one shown. `archived` leaves only channels
 * that keep what they have shown.
 * Returns `{ hits: [{ source, position }], hasMore }`.
 */
export function queryIndexes(sources, { q = "", sortRecent = false, preferArtwork = false, onePerFilm = false, archived = false, page = 1, limit = 60 } = {}) {
  const active = sources.filter(({ index, mask }) => index.count && mask.includes(1));
  // Home rows prefer titles with a usable poster, when the selection has any.
  const artwork = preferArtwork && active.some(({ index, mask }) => {
    for (let i = 0; i < index.count; i++) if (index.flags[i] & HAS_POSTER && mask[index.cats[i]]) return true;
    return false;
  });
  const skip = (page - 1) * limit, hits = [];
  let passed = 0, hasMore = false;
  /** Counts a passing title; false once the page is full and another title is known to follow. */
  const take = (cursor, position) => {
    if (passed++ < skip) return true;
    if (hits.length < limit) { hits.push({ source: cursor.source, position: onePerFilm ? position : cursor.place(position) }); return true; }
    hasMore = true;
    return false;
  };
  const cursors = [];
  for (const source of active) {
    const { index, mask, heavy } = source, { added, cats, flags, copies } = index;
    // How well each title matches: 0 is best, 255 not at all.
    const found = q ? search(index, q) : null, match = found?.how;
    if (q && !match) continue;
    const passes = (i) => mask[cats[i]] && (!artwork || flags[i] & HAS_POSTER) && (!archived || flags[i] & ARCHIVED) && (!match || match[i] !== 255);
    // Channels keep the provider's order, films and series go by date.
    const dated = sortRecent || (match && index.kind !== "live");
    const before = (a, b) => (match && !sortRecent && match[a] - match[b]) || (dated && added[b] - added[a]) || a - b;
    const hard = (i) => (flags[i] & HEAVY || heavy?.[cats[i]] ? 1 : 0);
    /** The copies of the title at `i` that pass, in the order they are listed. */
    const listed = (i) => {
      const all = [i];
      for (let next = copies[i]; next !== i; next = copies[next]) if (passes(next)) all.push(next);
      return all.length > 1 ? all.sort(before) : all;
    };
    const easiest = (list) => list.slice().sort((a, b) => hard(a) - hard(b) || before(a, b));
    cursors.push({
      source, match, dated, passes, before, matches: found?.titles,
      place(i) {
        if (!copies || copies[i] === i) return i;
        const places = listed(i);
        return places.length > 1 ? easiest(places)[places.indexOf(i)] : i;
      },
      chosen: (i) => (copies && copies[i] !== i ? easiest(listed(i))[0] : i),
    });
  }
  if (!sortRecent && !q) {
    scan: for (const cursor of cursors) {
      const { index, mask } = cursor.source, open = !artwork && !archived && !mask.includes(0);
      let i = 0;
      // Nothing to test per title: step over the pages before this one.
      if (open && passed < skip) { i = Math.min(index.count, skip - passed); passed += i; }
      for (; i < index.count; i++) if ((open || cursor.passes(i)) && !take(cursor, i)) break scan;
    }
    return { hits, hasMore };
  }
  for (const cursor of cursors) {
    const { source: { index }, match, dated, passes } = cursor, seen = onePerFilm && index.tmdb ? new Set() : null;
    let order = dated ? index.recent : null, end = index.count;
    // The matches in order: by how well they match, then as listed above.
    if (match && !sortRecent) { order = cursor.matches ? cursor.matches.sort(cursor.before) : ranked(match, order); end = order.length; }
    cursor.at = -1;
    cursor.advance = () => {
      for (cursor.at++; cursor.at < end; cursor.at++) {
        const i = order ? order[cursor.at] : cursor.at;
        if (!passes(i)) continue;
        if (!seen || !index.tmdb[i]) { cursor.position = cursor.shown = i; return; }
        if (seen.has(index.tmdb[i])) continue;
        seen.add(index.tmdb[i]);
        cursor.position = i; cursor.shown = cursor.chosen(i);
        return;
      }
      cursor.position = -1;
    };
    cursor.advance();
  }
  // The next title of all sources: the better match, films and series before channels, the newer one.
  const first = (a, b) => {
    const { index: x } = a.source, { index: y } = b.source;
    return (a.match && !sortRecent && a.match[a.position] - b.match[b.position]) ||
      (!sortRecent && (x.kind === "live") - (y.kind === "live")) || y.added[b.position] - x.added[a.position];
  };
  for (;;) {
    let best = null;
    for (const cursor of cursors) if (cursor.position !== -1 && (!best || first(cursor, best) < 0)) best = cursor;
    if (!best || !take(best, best.shown)) break;
    best.advance();
  }
  return { hits, hasMore };
}
