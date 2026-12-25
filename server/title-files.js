// How an IPTV movie or episode plays: as it is, or converted by the transcoder, and from where.
//
// The answer is in the file's own header, which the server reads anyway to hand the player its
// index (openFilm in media.js). So it is known here, usually within one provider round trip. The
// transcoder is asked to look into the file only when the header does not say enough, and a film
// that plays as it is never waits for it: it may as well be switched off.
//
// What was learned about a file is remembered, also across a restart. Playing on from where one
// stopped, or going to another place in a converted film, then needs no reading at all here.
//
// Throughout, one title has one provider connection at a time: the reading here is closed before
// the transcoder is told to open the file.
import { setTimeout as delay } from "node:timers/promises";
import { filmExcerpt, filmMap, keyframeAt, packMap, readCues, unpackMap } from "./film-excerpt.js";

/** How long to wait for a file's header, and for the rest of its index, before asking the transcoder instead. */
const READ_MS = 10_000;
const OFF = Symbol("no transcoder");
const KEEP_MS = 14 * 86400_000, KEEP_TITLES = 200;

/** `store` keeps one value by connection and name (readProviderCatalog and writeProviderCatalog in store.js). */
export function createTitleFiles({ media, store = {}, now = Date.now, waitMs = READ_MS }) {
  /** What is known of each title, and the readings under way, by `title.key`. */
  const known = new Map(), readings = new Map();
  const within = (promise) => Promise.race([promise, delay(waitMs, null, { ref: false })]);

  /**
   * What is known of a title's file, or null: `{ extension, duration, probe, complete, size, map, searched, asked, convertFrom }`.
   * `searched` says that `map` has the film's index, if there is one; `asked` that the transcoder made `probe`.
   * `convertFrom` is there when a browser could not begin with the film's own picture: from that second on.
   */
  function recall(title) {
    let facts = known.get(title.key);
    if (facts === undefined) {
      try { facts = store.readProviderCatalog?.(title.connectionId, title.name, title.fingerprint); } catch { /* Read again below. */ }
      if (facts) known.set(title.key, facts = { ...facts, map: unpackMap(facts.map), saved: true });
    }
    return facts && now() - facts.at < KEEP_MS ? facts : null;
  }
  function remember(title, facts, { save = true } = {}) {
    // What a player has found out about this file stays, also when a reading that began before that ends after it.
    const before = recall(title), another = before?.size && facts.size && before.size !== facts.size;
    const told = [facts.convertFrom, another ? undefined : before?.convertFrom].filter((second) => second !== undefined);
    const record = { ...facts, convertFrom: told.length ? Math.min(...told) : undefined, doubted: undefined, extension: title.extension, duration: title.duration, at: now(), saved: save };
    known.delete(title.key); known.set(title.key, record);
    if (known.size > KEEP_TITLES) known.delete(known.keys().next().value);
    if (save) try { store.writeProviderCatalog?.(title.connectionId, title.name, title.fingerprint, { ...record, map: packMap(record.map) }); } catch { /* It is read again next time. */ }
    return record;
  }
  /** A conversion was refused: what was read is kept for one more attempt. False when that has been given already. */
  function doubt(title) {
    const facts = recall(title);
    if (!facts || facts.doubted) return false;
    return facts.doubted = true;
  }
  /** A browser could not begin with this film's own picture: 0 at all, 1 anywhere but at its start. */
  function convertFrom(title, second) {
    const facts = recall(title);
    if (!(facts?.convertFrom <= second)) remember(title, { ...facts, convertFrom: second });
  }
  function forget(title) {
    known.set(title.key, null);
    try { store.deleteProviderCatalog?.(title.connectionId, title.name); } catch { /* Nothing was kept. */ }
  }

  /** Reads the file's header and index. `header` and `whole` resolve to what is known then, or null. */
  function read(title, { fromStart = false, answer }) {
    const opening = title.readable ? media.openFilm({ url: title.url, allowedPrivateHosts: title.allowedPrivateHosts, fromStart, facts: true, failed: () => title.failed() }, answer) : null;
    if (!opening) return null;
    const header = opening.header.then((found) => {
      if (!found) return null;
      const before = recall(title);
      // Nothing new about a file that has not changed.
      return before && before.size === found.size ? before
        : remember(title, { probe: found.probe, complete: found.complete, size: found.size, map: found.ebml ? filmMap(found) : null, searched: false, asked: false }, { save: false });
    }).catch(() => null);
    const whole = Promise.all([opening.header, opening.index, header]).then(([found, index, facts]) => {
      if (!found || !index || facts.searched) return facts;
      // A film that plays as it is needs no list of places here; the player has its own.
      if (title.direct) return facts.saved && now() - facts.at < 86400_000 ? facts : remember(title, facts);
      const map = found.ebml ? filmMap({ ...found, starts: index.starts }) : null;
      if (map && index.cues) map.cues = readCues(index.cues, map);
      return remember(title, { ...facts, map, searched: true });
    }).catch(() => null).finally(() => { if (readings.get(title.key) === reading) readings.delete(title.key); });
    const reading = { opening, header, whole };
    readings.set(title.key, reading);
    return reading;
  }

  /**
   * Decides how a title plays. `plan(probe, facts)` says what is to be done with a file like that: null or
   * `{ direct }` to play it as it is. Resolves `{ probe, plan, opening }`; `opening` is the reading of the
   * index that a film played as it is goes on with (see openFilm).
   */
  async function decide(title, plan, { fromStart, answer }) {
    let facts = recall(title), reading = readings.get(title.key), own = null;
    const direct = (chosen) => {
      title.direct = true;
      return { probe: facts?.probe ?? null, plan: chosen, opening: (own ?? read(title, { fromStart, answer }))?.opening };
    };
    if (!facts?.probe) {
      // Asked now, in case it is needed; a film that plays as it is does not wait for the answer.
      const state = media.transcoderState();
      reading ??= own = read(title, { fromStart, answer });
      facts = await Promise.race([within(reading?.header), state.then(({ up }) => up === false ? OFF : new Promise(() => {}))]);
      // Without the transcoder there is nothing to choose, so no need to wait for the header either.
      if (facts === OFF) { facts = null; return direct(null); }
    }
    let chosen = facts && plan(facts.probe, facts);
    if (facts && (!chosen || chosen.direct)) return direct(chosen);
    const { up } = await media.transcoderState();
    // Without the transcoder a title plays as it is, on the screens that can.
    if (up === false) return direct(null);
    if (facts && (up || facts.asked) && (facts.complete || chosen.copyVideo)) return { probe: facts.probe, plan: chosen };
    await reading?.opening.close();
    const probe = await media.probeTitle(title.url).catch(() => null);
    if (probe) facts = remember(title, { size: null, map: null, searched: false, ...facts, probe, complete: true, asked: true });
    chosen = plan(probe, facts ?? undefined);
    own = null;
    return !chosen || chosen.direct ? direct(chosen) : { probe, plan: chosen };
  }

  /**
   * Where and from what a conversion starts: `{ start, input }`. A passed-through picture can only
   * begin on a keyframe, so `start` is one; the timeline then shows where playback really is.
   * `input` is the film's own header for that place, for a transcoder that can use it (see
   * film-excerpt.js).
   */
  async function place(title, plan, start, { answer }) {
    const { excerpts } = await media.transcoderState();
    let facts = recall(title), reading = readings.get(title.key);
    if (start > 0 && facts?.map && !facts.searched && (excerpts || plan.copyVideo))
      facts = await within((reading ??= read(title, { answer }))?.whole) ?? facts;
    await reading?.opening.close();
    const map = facts?.map, origin = map?.origin ?? 0;
    if (plan.copyVideo && start > 0) {
      const keyframe = keyframeAt(map, start + origin);
      start = keyframe === null ? (await media.keyframeBefore?.(title.url, start)) ?? start : Math.max(0, +(keyframe - origin).toFixed(3));
    }
    const excerpt = excerpts ? filmExcerpt(map, start > 0 ? start + origin : 0, { keyframe: !!plan.copyVideo }) : null;
    return { start, input: excerpt ? { head: excerpt.head.toString("base64"), from: excerpt.from, size: facts.size, origin } : null };
  }
  return { recall, doubt, forget, convertFrom, decide, place };
}
