import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { buildParts, composeIndex, decodePart } from "./catalog-index.js";
import { readList } from "./catalog-reader.js";
import { providerError } from "./media.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));
/**
 * Long jobs call the returned function between steps: once `budgetMs` of work has run, it
 * lets waiting requests and video relay take their turn before the job goes on.
 */
export function pacer(budgetMs = 4) {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < budgetMs) return;
    await tick();
    since = performance.now();
  };
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const fingerprints = new Map();
/**
 * What a connection's saved catalogue depends on. `full` covers every setting. `content`
 * leaves out the category selection: what a provider lists in one category does not depend
 * on which others are chosen, so changing the selection keeps what is already stored.
 */
function fingerprintsOf(c) {
  const config = c.config ?? {}, json = JSON.stringify(config);
  // Settings are hashed once, then recognised by their text until they change.
  const known = fingerprints.get(c.id);
  if (known?.json === json) return known;
  // `full` is spelled as earlier versions saved it, so what they stored is still found.
  const full = `${c.id}:${sha256(json)}`;
  const { loadedCategories, ...content } = config;
  const made = { json, full, content: loadedCategories === undefined ? full : `${c.id}:${sha256(JSON.stringify(content))}` };
  if (fingerprints.size >= 256) fingerprints.delete(fingerprints.keys().next().value);
  fingerprints.set(c.id, made);
  return made;
}

const problems = {
  invalid: () => Object.assign(providerError("The provider returned an invalid response.", 502), { reason: "invalid" }),
  rejected: () => providerError("The IPTV provider rejected these credentials."),
  large: () => providerError("The provider response is too large.", 502),
  stopped: () => providerError("The provider's list could not be read. Try again.", 502),
};
/** What went wrong while a list was read, in words for the viewer; a connection that broke off included. */
const explained = (error) => (error?.status ? error : Object.assign((problems[error?.reason] ?? problems.stopped)(), { cause: error }));
/** Bytes are handed to the second thread in blocks of this size, a few of them ahead of its reading. */
const BLOCK_BYTES = 256 * 1024, AHEAD_BYTES = 4 * 1024 * 1024;
/**
 * Turns a provider's list into catalogue parts. A long list is unpacked, read and prepared on a
 * second thread while it arrives, so the thread that answers requests and relays video never
 * stops for it; a short one is done in place. Both give `{ parts, items, digest }` (see `readList`).
 */
export function createPartBuilder({ workerBytes = 64 * 1024, idleMs = 30_000 } = {}) {
  let worker = null, idle = null, sequence = 0, unavailable = false;
  const jobs = new Map();
  function stop() {
    clearTimeout(idle);
    const stopped = worker;
    worker = null;
    stopped?.terminate();
    for (const job of jobs.values()) job.fail(problems.stopped());
    jobs.clear();
  }
  /** Ends the thread after a while without work. */
  function rest() { if (!jobs.size) { idle = setTimeout(stop, idleMs); idle.unref(); } }
  function start() {
    const started = new Worker(new URL("./catalog-worker.js", import.meta.url));
    worker = started;
    started.unref();
    started.on("message", ({ id, part, used, done, error }) => {
      const job = jobs.get(id);
      if (!job) return;
      if (part) return void job.parts.push(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
      if (used) return job.used(used);
      jobs.delete(id);
      rest();
      if (error) job.fail((problems[error] ?? problems.stopped)());
      else job.done({ parts: job.parts, ...done });
    });
    const ended = (error) => { if (worker !== started) return; if (error instanceof Error) unavailable = true; stop(); };
    started.on("error", ended);
    started.on("exit", ended);
  }
  async function onWorker(kind, chunks, maxBytes) {
    if (!worker) start();
    clearTimeout(idle);
    const id = ++sequence, to = worker;
    let ahead = 0, wake = null, over = false;
    const settled = new Promise((resolve, reject) => {
      jobs.set(id, {
        parts: [], used(bytes) { ahead -= bytes; wake?.(); },
        done(result) { over = true; wake?.(); resolve(result); }, fail(error) { over = true; wake?.(); reject(error); },
      });
    });
    settled.catch(() => {});
    to.postMessage({ id, start: { kind, maxBytes } });
    let block = null, filled = 0;
    const send = () => { const bytes = block.subarray(0, filled); ahead += filled; block = null; filled = 0; to.postMessage({ id, chunk: bytes }, [bytes.buffer]); };
    try {
      for await (const chunk of chunks) {
        // Copied into blocks of our own: the network's buffers cannot be given away.
        for (let at = 0; at < chunk.length;) {
          block ??= Buffer.allocUnsafeSlow(BLOCK_BYTES);
          const copied = chunk.copy(block, filled, at);
          filled += copied; at += copied;
          if (filled === block.length) send();
        }
        while (ahead > AHEAD_BYTES && !over) await new Promise((resolve) => { wake = resolve; });
        if (over) break;
      }
    } catch (error) {
      jobs.delete(id);
      to.postMessage({ id, end: true });
      if (worker === to) rest();
      throw error;
    }
    if (filled && !over) send();
    to.postMessage({ id, end: true });
    return settled;
  }
  return {
    /** Parts from a list already read into objects. */
    async fromValue(kind, value, pause) {
      const parts = await buildParts(kind, value, pause), digest = createHash("sha256");
      for (const part of parts) digest.update(part);
      return { parts, items: parts.reduce((sum, part) => sum + decodePart(part).count, 0), digest: digest.digest("base64url") };
    },
    /** Parts from a provider's answer as it arrives, compressed or not; `maxBytes` limits it as it was before that. */
    async fromStream(kind, chunks, { maxBytes, pause } = {}) {
      const source = chunks[Symbol.asyncIterator]?.() ?? chunks[Symbol.iterator](), held = [];
      const here = (all) => readList(kind, all, (part) => parts.push(part), { maxBytes, pause }).then((done) => ({ parts, ...done })), parts = [];
      let size = 0, more = true;
      try {
        // Compressed, a list is about an eighth of its size.
        while (more && size < (held[0]?.[0] === 0x1f ? workerBytes / 8 : workerBytes)) {
          const next = await source.next();
          if (next.done) more = false; else if (next.value.length) { held.push(next.value); size += next.value.length; }
        }
        if (!more && size < workerBytes) return await here(held);
        const all = (async function* () { yield* held; held.length = 0; for (let next; more && !(next = await source.next()).done;) yield next.value; })();
        if (unavailable) return await here(all);
        try { if (!worker) start(); }
        catch { unavailable = true; return await here(all); }
        return await onWorker(kind, all, maxBytes);
      } catch (error) { throw explained(error); }
      finally { await source.return?.(); }
    },
    close: stop,
  };
}
let sharedBuilder = null;

/** Keeps catalogue lists when no store is given (tests, tools): plain memory, oldest dropped first. */
function memoryLists(limit = 4096) {
  const parts = new Map(), lists = new Map(), name = (...ids) => ids.join("\n");
  return {
    readCatalogPart: (connectionId, resource, part) => parts.get(name(connectionId, resource))?.[part],
    writeCatalogPart(connectionId, resource, part, details, bytes) {
      const key = name(connectionId, resource);
      if (!parts.has(key)) { parts.set(key, []); if (parts.size > limit) parts.delete(parts.keys().next().value); }
      parts.get(key)[part] = { ...details, bytes };
    },
    deleteCatalogParts(connectionId, resource, from = 0) {
      const key = name(connectionId, resource), saved = parts.get(key);
      if (saved && from) saved.length = Math.min(saved.length, from); else parts.delete(key);
    },
    readCatalogList: (connectionId, resource) => lists.get(name(connectionId, resource)),
    writeCatalogList: (connectionId, resource, list) => { lists.set(name(connectionId, resource), list); },
    catalogLists: (connectionId) => [...lists].flatMap(([key, list]) => (key.startsWith(name(connectionId, "")) ? [{ ...list, resource: key.slice(connectionId.length + 1) }] : [])),
  };
}

/** A list this short may well be halved from one day to the next (a match day's channels). */
const SMALL_LIST = 20;
/**
 * Whether an answer fetched unasked may replace the list that is stored. A provider in trouble
 * sends an empty list, or the part it could read: the library is then better off as it was.
 */
export const plausible = (items, stored) => (items ? stored < SMALL_LIST || items * 2 >= stored : !stored);

export function createProviderCache(
  persistence = {},
  { now = Date.now, builder, memoryBytes = Number(process.env.CATALOG_MEMORY_MB) > 0 ? Number(process.env.CATALOG_MEMORY_MB) * 1024 * 1024 : 256 * 1024 * 1024 } = {},
) {
  const cache = new Map();
  function remember(key, record) {
    if (cache.size > 300) cache.delete(cache.keys().next().value);
    cache.set(key, record);
  }
  async function cached(key, get, seconds = 60) {
    if (cache.get(key)?.expires > now()) return cache.get(key).value;
    const value = await get();
    remember(key, { value, expires: now() + seconds * 1000 });
    return value;
  }
  const cacheKey = (c) => fingerprintsOf(c).full, contentKey = (c) => fingerprintsOf(c).content;
  const catalogFlights = new Map();
  // Catalogs remain usable until the user refreshes, the refresh in the background
  // (catalog-refresh.js) brings a new one, or the connection changes. Persist raw
  // data; access filtering and image authorization still run for each request, so
  // cached catalogs cannot bypass household grants.
  // `acceptable(value, earlier)` may refuse a new answer; the earlier one then stays.
  async function catalogCached(c, resource, get, force = false, acceptable = null) {
    const { full, content } = fingerprintsOf(c),
      key = `${content}:${resource}`;
    const saved = () => {
      const existing = cache.get(key)?.catalog ?? persistence.readProviderCatalog?.(c.id, resource, content);
      // Saved before the category selection stopped counting as a change.
      return existing === undefined && full !== content ? persistence.readProviderCatalog?.(c.id, resource, full) : existing;
    };
    if (!force) {
      const existing = saved();
      if (existing !== undefined) {
        remember(key, { catalog: existing });
        return existing;
      }
    }
    const under = catalogFlights.get(key);
    if (under) {
      if (!force || acceptable || !under.unasked) return under;
      // The refresh in the background may be given up, or keep the earlier answer: whoever asks gets one of their own.
      await under.catch(() => {});
      return catalogCached(c, resource, get, force);
    }
    const flight = (async () => {
      const value = await get();
      const earlier = acceptable && saved();
      if (earlier && !acceptable(value, earlier)) return earlier;
      persistence.writeProviderCatalog?.(c.id, resource, content, value);
      remember(key, { catalog: value });
      return value;
    })();
    flight.unasked = !!acceptable;
    catalogFlights.set(key, flight);
    try {
      return await flight;
    } finally {
      catalogFlights.delete(key);
    }
  }

  /** When a saved answer was fetched, or undefined when there is none for these settings. */
  function cachedAt(c, resource) {
    const { full, content } = fingerprintsOf(c), at = (print) => persistence.readProviderCatalogTime?.(c.id, resource, print);
    return at(content) ?? (full === content ? undefined : at(full));
  }
  // Film, series and channel lists: kept as prepared parts, joined into one index per
  // connection and kind. Only indexes stay in memory, within `memoryBytes`; parts are
  // read back from the store when an index is needed again.
  //
  // The parts of a list are stored under its name and a generation, the fingerprint of what
  // they hold ("get_vod_streams@x7…"); the list itself is one row that says which generation is
  // current. A new list is written beside the old one and takes over in one step.
  const store = persistence.readCatalogList ? persistence : memoryLists();
  const partBuilder = builder || (sharedBuilder ??= createPartBuilder());
  const listFlights = new Map(), indexes = new Map(), indexFlights = new Map();
  // Goes up when a connection is changed or removed: what was being joined for it is not kept.
  const forgotten = new Map();
  const partsName = (resource, generation) => `${resource}@${generation}`, writing = new Set();

  /** Parts `0` to `count` stored under `name`, or undefined when one is missing or from another set. */
  async function readParts(c, name, count, fits, pause) {
    const decoded = [];
    for (let part = 0; part < count; part++) {
      const saved = store.readCatalogPart(c.id, name, part);
      if (!saved || !fits(saved)) return undefined;
      try { decoded.push(decodePart(saved.bytes)); } catch { return undefined; }
      await pause();
    }
    return decoded;
  }
  /** A stored list: `{ generation, parts }`. `held` are lists already in memory, by name. */
  async function savedList(c, resource, fingerprint, pause, held) {
    for (;;) {
      const list = store.readCatalogList(c.id, resource);
      if (!list || list.fingerprint !== fingerprint) break;
      const known = held?.get(resource);
      if (known?.generation === list.generation) return known;
      const parts = await readParts(c, partsName(resource, list.generation), list.parts, () => true, pause);
      if (parts) return { generation: list.generation, parts };
      // Replaced while it was being read: read the new one.
      if (store.readCatalogList(c.id, resource)?.generation === list.generation) return undefined;
    }
    // Stored by an earlier version, under the list's own name.
    const first = store.readCatalogPart(c.id, resource, 0);
    if (!first || first.fingerprint !== fingerprint) return undefined;
    const parts = await readParts(c, resource, first.parts, (saved) => saved.fingerprint === fingerprint && saved.generation === first.generation, pause);
    return parts && { generation: first.generation, parts };
  }
  /** Stores a list. The same list again changes its age only, unless its parts turned out unreadable (`rewrite`). */
  async function storeList(c, resource, fingerprint, { parts, items, digest }, pause, { at = now(), rewrite = false } = {}) {
    const generation = digest.slice(0, 24), before = store.readCatalogList(c.id, resource);
    const same = !rewrite && before?.fingerprint === fingerprint && before.generation === generation;
    const name = partsName(resource, generation), old = [], mark = `${c.id}\n${name}`;
    writing.add(mark);
    try {
      if (!same) {
        for (let part = 0; part < parts.length; part++) {
          store.writeCatalogPart(c.id, name, part, { fingerprint, parts: parts.length, generation }, parts[part]);
          await pause();
        }
        if (before) old.push([partsName(resource, before.generation), before.parts]);
        const earlier = store.readCatalogPart(c.id, resource, 0);
        if (earlier) old.push([resource, earlier.parts]);
      }
      store.writeCatalogList(c.id, resource, { fingerprint, generation, parts: parts.length, items, storedAt: at });
    } finally { writing.delete(mark); }
    for (const [gone, count] of old) void drop(c.id, gone, count).catch(() => {});
    return { same, items, generation, parts: parts.map(decodePart) };
  }
  /** Removes the parts stored under `name`, unless they are the current ones or about to be. */
  async function drop(connectionId, name, count) {
    const pause = pacer(), [, resource, generation] = /^(.*)@([^@]+)$/s.exec(name) || [];
    // One at a time from the end: each is freed page by page.
    for (let part = count - 1; part >= 0; part--) {
      await pause();
      if (writing.has(`${connectionId}\n${name}`) || (resource && store.readCatalogList(connectionId, resource)?.generation === generation)) return;
      store.deleteCatalogParts(connectionId, name, part);
    }
  }
  async function read(kind, answer, pause) {
    if (!answer.stream) return partBuilder.fromValue(kind, answer.value, pause);
    try { return await partBuilder.fromStream(kind, answer.stream, { maxBytes: answer.maxBytes, pause }); }
    // A compressed answer that does not unpack is asked for once more, uncompressed.
    catch (error) { if (error?.reason !== "invalid" || !answer.plain) throw error; return read(kind, await answer.plain(), pause); }
  }
  /** Fetches a list and stores it; simultaneous callers share one fetch. */
  function fetchList(c, kind, resource, load, pause, { accept, rewrite } = {}) {
    const { content } = fingerprintsOf(c), key = `${content}:${resource}`;
    if (listFlights.has(key)) return listFlights.get(key);
    const flight = (async () => {
      const built = await read(kind, await load(), pause);
      if (accept && !accept(built)) return { kept: true };
      return storeList(c, resource, content, built, pause, { rewrite });
    })().finally(() => listFlights.delete(key));
    flight.unasked = !!accept;
    listFlights.set(key, flight);
    return flight;
  }
  /**
   * One provider list. `load` fetches it: `{ stream, maxBytes, plain }` as it arrives (`plain`
   * fetches it uncompressed, when it is not), or `{ value }` already read. A saved list is
   * used until `force` asks for a new one or `renewList` brings it.
   */
  async function listParts(c, kind, resource, load, force, pause) {
    const { full, content } = fingerprintsOf(c);
    if (!force) {
      const saved = await savedList(c, resource, content, pause);
      if (saved) return saved;
      // A list saved by a still earlier version, as the provider sent it: prepare it once.
      for (const fingerprint of new Set([content, full])) {
        const bytes = persistence.readProviderCatalogBytes?.(c.id, resource, fingerprint);
        const value = bytes ?? persistence.readProviderCatalog?.(c.id, resource, fingerprint);
        if (value === undefined) continue;
        const built = await read(kind, bytes ? { stream: [bytes] } : { value }, pause);
        const moved = await storeList(c, resource, content, built, pause, { at: persistence.readProviderCatalogTime?.(c.id, resource, fingerprint) });
        persistence.deleteProviderCatalog?.(c.id, resource);
        return moved;
      }
    }
    const flight = fetchList(c, kind, resource, load, pause, { rewrite: !force });
    // A refresh in the background was under way and kept the earlier list, or was given up: this one was asked for.
    const list = await flight.catch((error) => { if (!flight.unasked) throw error; return { kept: true }; });
    return list.kept ? fetchList(c, kind, resource, load, pause) : list;
  }
  function keepWithinMemory(latest) {
    let total = 0;
    for (const index of indexes.values()) total += index.bytes;
    for (const [key, index] of indexes) {
      if (total <= memoryBytes) break;
      if (key === latest) continue;
      indexes.delete(key);
      total -= index.bytes;
    }
  }
  /**
   * The index of one kind (movie, series, live) of a connection.
   * `resources` are the provider lists it is made of, in order: `{ name, load }`.
   * `selected` is the list of chosen category ids, or null when every category is loaded.
   */
  async function catalogIndex(c, kind, resources, { selected = null, force = false, parallel = 4 } = {}) {
    const scope = `${c.id}\n${kind}\n`;
    const key = `${scope}${fingerprintsOf(c).content}\n${selected ? sha256(resources.map((r) => r.name).join("\n")) : "*"}`;
    if (!force) {
      const hit = indexes.get(key);
      if (hit) {
        // Most recently used last: the first entries are dropped when memory runs short.
        indexes.delete(key); indexes.set(key, hit);
        return hit;
      }
    }
    const flightKey = force ? `${key}\nrefresh` : key;
    if (indexFlights.has(flightKey)) return indexFlights.get(flightKey);
    const flight = (async () => {
      const pause = pacer(), lists = [];
      // Limit simultaneous requests for providers with large category lists.
      for (let i = 0; i < resources.length; i += parallel) {
        const some = await Promise.allSettled(resources.slice(i, i + parallel).map((r) => listParts(c, kind, r.name, r.load, force, pause)));
        const failed = some.find((list) => list.status === "rejected");
        // Those that did arrive are stored: the next look joins them instead of showing the lists from before.
        if (failed) { indexes.delete(key); throw failed.reason; }
        lists.push(...some.map((list) => list.value));
        await pause();
      }
      return join(c, kind, key, resources, selected, lists, pause);
    })();
    indexFlights.set(flightKey, flight);
    try {
      return await flight;
    } finally {
      indexFlights.delete(flightKey);
    }
  }
  async function join(c, kind, key, resources, selected, lists, pause, replaces = false) {
    const version = forgotten.get(c.id) || 0;
    const index = await composeIndex(kind, lists.flatMap((list) => list.parts), selected ? new Set(selected) : null, pause);
    // Changes with any list it is made of, and survives a restart: used to tell a browser its copy is current.
    index.version = sha256(`${key}\n${lists.map((list) => list.generation).join("\n")}`).slice(0, 32);
    index.madeOf = { resources, selected, lists: new Map(lists.map((list, i) => [resources[i].name, { generation: list.generation, parts: list.parts }])) };
    // In place of one that can be searched already: nobody should wait for this one.
    if (replaces) await index.prepareSearch(pause);
    // Kept only while every list it is made of is still the current one.
    const current = lists.every((list, i) => (store.readCatalogList(c.id, resources[i].name)?.generation ?? list.generation) === list.generation);
    if (current && (forgotten.get(c.id) || 0) === version) { indexes.delete(key); indexes.set(key, index); keepWithinMemory(key); }
    // The list is answered first; what searches need is made ready right behind it.
    setTimeout(() => index.prepareSearch(pacer()).then(() => { if (indexes.get(key) === index) keepWithinMemory(key); }, () => {}), 250).unref?.();
    return index;
  }
  /** When each list stored for these settings was fetched, by name; 0 for one stored in an earlier form. */
  function listTimes(c) {
    const { content } = fingerprintsOf(c);
    return new Map(store.catalogLists(c.id).filter((list) => list.fingerprint === content).map((list) => [list.resource, list.storedAt]));
  }
  /**
   * Fetches a stored list again, unasked. What is stored stays when the answer fails or is not
   * plausible beside it, unless `believe(items, stored)` says so.
   * Returns "same", "replaced" or "kept". The index in memory goes on as it was until `renewIndex`.
   */
  async function renewList(c, kind, resource, load, { believe = () => false } = {}) {
    const { content } = fingerprintsOf(c), pause = pacer();
    const before = store.readCatalogList(c.id, resource);
    let stored = before?.fingerprint === content ? before.items : 0;
    if (!before) stored = (await savedList(c, resource, content, pause))?.parts.reduce((sum, part) => sum + part.count, 0) ?? 0;
    const list = await fetchList(c, kind, resource, load, pause, { accept: ({ items }) => plausible(items, stored) || believe(items, stored) });
    return list.kept ? "kept" : list.same ? "same" : "replaced";
  }
  /** Joins the index of a kind again from what is stored now, if one is in memory; it answers until the new one is ready. */
  async function renewIndex(c, kind) {
    const scope = `${c.id}\n${kind}\n`, { content } = fingerprintsOf(c);
    for (const [key, index] of [...indexes]) {
      if (!key.startsWith(scope)) continue;
      let total = index.bytes;
      for (const other of indexes.values()) total += other.bytes;
      // Settings changed since, or no room for both: the next request joins it.
      if (!key.startsWith(`${scope}${content}\n`) || total > memoryBytes) { indexes.delete(key); continue; }
      const { resources, selected, lists: held } = index.madeOf, pause = pacer(), lists = [];
      for (const { name } of resources) { lists.push(await savedList(c, name, content, pause, held)); if (!lists.at(-1)) break; }
      if (!lists.length || !lists.at(-1)) { if (indexes.get(key) === index) indexes.delete(key); continue; }
      if (lists.some((list, i) => list.generation !== held.get(resources[i].name).generation)) await join(c, kind, key, resources, selected, lists, pause, true);
    }
  }
  /** Removes parts of lists that were never finished: the server stopped while one was being stored. */
  async function tidy(c) {
    for (const { resource, parts } of store.catalogPartNames?.(c.id) || []) if (resource.includes("@") || store.readCatalogList(c.id, resource)) await drop(c.id, resource, parts);
  }
  /** Drops what is held in memory for a connection that was changed or removed. */
  function forget(connectionId) {
    for (const key of indexes.keys()) if (key.startsWith(`${connectionId}\n`)) indexes.delete(key);
    forgotten.set(connectionId, (forgotten.get(connectionId) || 0) + 1);
    for (const key of cache.keys()) if (key.startsWith(`${connectionId}:`)) cache.delete(key);
  }
  return { cached, cacheKey, contentKey, catalogCached, cachedAt, catalogIndex, listTimes, renewList, renewIndex, tidy, forget };
}
