import { createHash, randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import { buildParts, composeIndex, decodePart } from "./catalog-index.js";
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

const INVALID = "The provider returned an invalid response.";
const REJECTED = "The IPTV provider rejected these credentials.";
/**
 * Turns a provider's list into catalogue parts. A long list arrives as bytes and is read
 * and prepared on a second thread, so the thread that answers requests and relays video
 * never stops for it; a short one is done in place.
 */
export function createPartBuilder({ workerBytes = 64 * 1024, idleMs = 30_000 } = {}) {
  let worker = null, idle = null, sequence = 0, unavailable = false;
  const jobs = new Map();
  function stop() {
    clearTimeout(idle);
    const stopped = worker;
    worker = null;
    stopped?.terminate();
    for (const job of jobs.values()) job.reject(new Error("The catalogue worker stopped."));
    jobs.clear();
  }
  function start() {
    const started = new Worker(new URL("./catalog-worker.js", import.meta.url));
    worker = started;
    started.unref();
    started.on("message", ({ id, parts, error }) => {
      const job = jobs.get(id);
      if (!job) return;
      jobs.delete(id);
      if (!jobs.size) { idle = setTimeout(stop, idleMs); idle.unref(); }
      if (error === "invalid") job.reject(providerError(INVALID, 502));
      else if (error === "rejected") job.reject(providerError(REJECTED));
      else if (error) job.reject(new Error("The catalogue worker failed."));
      else job.resolve(parts.map((part) => Buffer.from(part.buffer, part.byteOffset, part.byteLength)));
    });
    const ended = () => { if (worker === started) stop(); };
    started.on("error", ended);
    started.on("exit", ended);
  }
  function onWorker(kind, slabs) {
    if (!worker) start();
    clearTimeout(idle);
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      jobs.set(id, { resolve, reject });
      // The slabs own their memory, so they move to the worker without being copied.
      worker.postMessage({ id, kind, body: slabs }, [...new Set(slabs.map((slab) => slab.buffer))]);
    });
  }
  function parse(bytes) {
    let value;
    try { value = JSON.parse(bytes.toString("utf8")); } catch { throw providerError(INVALID, 502); }
    if (value?.user_info && String(value.user_info.auth) !== "1") throw providerError(REJECTED);
    return value;
  }
  return {
    /** Parts from a list already read into objects. */
    fromValue: (kind, value, pause) => buildParts(kind, value, pause),
    /**
     * Parts from a provider's answer as it arrived: `slabs` are its bytes in order, in
     * buffers nothing else uses (see `readSlabs`), `size` their total length.
     */
    async fromBytes(kind, slabs, size, pause) {
      const joined = () => (slabs.length === 1 ? slabs[0] : Buffer.concat(slabs, size));
      if (size < workerBytes || unavailable) return buildParts(kind, parse(joined()), pause);
      // The worker takes the bytes away; keep a copy only when falling back here is affordable.
      const spare = size <= 4 * 1024 * 1024 ? Buffer.concat(slabs, size) : null;
      let sent;
      try { sent = onWorker(kind, slabs); }
      catch {
        // This system cannot start a second thread: everything is prepared here from now on.
        unavailable = true;
        return buildParts(kind, parse(joined()), pause);
      }
      try { return await sent; }
      catch (error) {
        if (error.status) throw error;
        if (!spare) throw providerError(INVALID, 502);
        return buildParts(kind, parse(spare), pause);
      }
    },
    close: stop,
  };
}
let sharedBuilder = null;

const SLAB_BYTES = 1024 * 1024;
/**
 * Reads a response into buffers of its own, a little at a time as the bytes arrive: one
 * buffer when the response says how long it is (`expected`), 1 MB buffers otherwise.
 * Returns `{ slabs, size }`; past `limit` bytes it stops and throws `tooLarge()`.
 */
export async function readSlabs(stream, limit, tooLarge, expected = 0) {
  const slabs = [];
  let slab = null, used = 0, size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) { stream.destroy(); throw tooLarge(); }
    for (let at = 0; at < chunk.length;) {
      if (!slab || used === slab.length) {
        if (slab) slabs.push(slab);
        slab = Buffer.allocUnsafeSlow(!slabs.length && expected > 0 && expected <= limit ? expected : SLAB_BYTES);
        used = 0;
      }
      const copied = chunk.copy(slab, used, at, Math.min(chunk.length, at + slab.length - used));
      used += copied; at += copied;
    }
  }
  if (slab) slabs.push(used < slab.length ? Buffer.from(slab.buffer, 0, used) : slab);
  return { slabs, size };
}

/** `bytes` in memory nothing else uses, so it can be handed to another thread. */
function owned(bytes) {
  if (bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.byteLength) return bytes;
  const copy = Buffer.allocUnsafeSlow(bytes.length);
  bytes.copy(copy);
  return copy;
}

/** Keeps catalogue parts when no store is given (tests, tools): plain memory, oldest dropped first. */
function memoryParts(limit = 4096) {
  const rows = new Map();
  const name = (connectionId, resource) => `${connectionId}\n${resource}`;
  return {
    readCatalogPart(connectionId, resource, part) {
      const saved = rows.get(name(connectionId, resource));
      return saved?.parts[part];
    },
    writeCatalogPart(connectionId, resource, part, details, bytes) {
      const key = name(connectionId, resource);
      let saved = rows.get(key);
      if (!saved) { rows.set(key, saved = { parts: [] }); if (rows.size > limit) rows.delete(rows.keys().next().value); }
      saved.parts[part] = { ...details, bytes };
    },
    deleteCatalogParts(connectionId, resource, from = 0) {
      const key = name(connectionId, resource), saved = rows.get(key);
      if (!saved) return;
      if (from) saved.parts.length = Math.min(saved.parts.length, from); else rows.delete(key);
    },
  };
}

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
  const cacheKey = (c) => fingerprintsOf(c).full;
  const catalogFlights = new Map();
  // Catalogs remain usable until the user explicitly refreshes or changes the
  // connection. Persist raw data; access filtering and image authorization still
  // run for each request, so cached catalogs cannot bypass household grants.
  async function catalogCached(c, resource, get, force = false) {
    const { full, content } = fingerprintsOf(c),
      key = `${content}:${resource}`;
    if (!force) {
      let existing = cache.get(key)?.catalog;
      if (existing === undefined) existing = persistence.readProviderCatalog?.(c.id, resource, content);
      // Saved before the category selection stopped counting as a change.
      if (existing === undefined && full !== content) existing = persistence.readProviderCatalog?.(c.id, resource, full);
      if (existing !== undefined) {
        remember(key, { catalog: existing });
        return existing;
      }
    }
    if (catalogFlights.has(key)) return catalogFlights.get(key);
    const flight = (async () => {
      const value = await get();
      persistence.writeProviderCatalog?.(c.id, resource, content, value);
      remember(key, { catalog: value });
      return value;
    })();
    catalogFlights.set(key, flight);
    try {
      return await flight;
    } finally {
      catalogFlights.delete(key);
    }
  }

  // Film, series and channel lists: kept as prepared parts, joined into one index per
  // connection and kind. Only indexes stay in memory, within `memoryBytes`; parts are
  // read back from the store when an index is needed again.
  const parts = persistence.readCatalogPart ? persistence : memoryParts();
  const partBuilder = builder || (sharedBuilder ??= createPartBuilder());
  const partFlights = new Map(), writing = new Set();
  const indexes = new Map(), indexFlights = new Map(), changes = new Map();
  // A replaced list ends the indexes of its connection and kind; the next request joins them again.
  const changed = (connectionId, kind) => {
    const scope = `${connectionId}\n${kind}\n`;
    changes.set(scope, (changes.get(scope) || 0) + 1);
    for (const key of indexes.keys()) if (key.startsWith(scope)) indexes.delete(key);
  };

  async function storedParts(c, resource, fingerprint, pause) {
    try {
      const first = parts.readCatalogPart(c.id, resource, 0);
      if (!first || first.fingerprint !== fingerprint) return undefined;
      const decoded = [decodePart(first.bytes)];
      for (let part = 1; part < first.parts; part++) {
        await pause();
        const next = parts.readCatalogPart(c.id, resource, part);
        // A set that was being replaced when the server stopped is not used.
        if (!next || next.generation !== first.generation || next.fingerprint !== fingerprint) return undefined;
        decoded.push(decodePart(next.bytes));
      }
      return { generation: first.generation, parts: decoded };
    } catch {
      return undefined;
    }
  }
  async function storeParts(c, kind, resource, fingerprint, buffers, pause) {
    const key = `${fingerprint}:${resource}`, generation = randomBytes(9).toString("base64url");
    writing.add(key);
    try {
      for (let part = 0; part < buffers.length; part++) {
        parts.writeCatalogPart(c.id, resource, part, { fingerprint, parts: buffers.length, generation }, buffers[part]);
        await pause();
      }
      parts.deleteCatalogParts(c.id, resource, buffers.length);
    } finally {
      writing.delete(key);
    }
    changed(c.id, kind);
    return { generation, parts: buffers.map(decodePart) };
  }
  /**
   * The parts of one provider list. `load` fetches it: `{ slabs, size }` as it arrived
   * (see `readSlabs`), or `{ value }` already read. A saved list is used until `force` asks for a new one.
   */
  async function listParts(c, kind, resource, load, force, pause) {
    const { full, content } = fingerprintsOf(c), key = `${content}:${resource}`;
    if (!force) {
      // A refresh being written is finished first, so its parts are never read half old, half new.
      if (writing.has(key)) await partFlights.get(key)?.catch(() => {});
      const saved = await storedParts(c, resource, content, pause);
      if (saved) return saved;
      // A list saved by an earlier version, as the provider sent it: prepare it once.
      const legacy = (fingerprint) => persistence.readProviderCatalogBytes?.(c.id, resource, fingerprint) ?? persistence.readProviderCatalog?.(c.id, resource, fingerprint);
      const earlier = legacy(content) ?? (full !== content ? legacy(full) : undefined);
      if (earlier !== undefined) {
        const buffers = Buffer.isBuffer(earlier)
          ? await partBuilder.fromBytes(kind, [owned(earlier)], earlier.length, pause)
          : await partBuilder.fromValue(kind, earlier, pause);
        const moved = await storeParts(c, kind, resource, content, buffers, pause);
        persistence.deleteProviderCatalog?.(c.id, resource);
        return moved;
      }
    }
    if (partFlights.has(key)) return partFlights.get(key);
    const flight = (async () => {
      const answer = await load();
      const buffers = answer.slabs ? await partBuilder.fromBytes(kind, answer.slabs, answer.size, pause) : await partBuilder.fromValue(kind, answer.value, pause);
      return storeParts(c, kind, resource, content, buffers, pause);
    })();
    partFlights.set(key, flight);
    try {
      return await flight;
    } finally {
      partFlights.delete(key);
    }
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
        lists.push(...await Promise.all(resources.slice(i, i + parallel).map((r) => listParts(c, kind, r.name, r.load, force, pause))));
        await pause();
      }
      const version = changes.get(scope) || 0;
      const index = await composeIndex(kind, lists.flatMap((list) => list.parts), selected ? new Set(selected) : null, pause);
      // Changes with any list it is made of, and survives a restart: used to tell a browser its copy is current.
      index.version = sha256(`${key}\n${lists.map((list) => list.generation).join("\n")}`).slice(0, 32);
      // A list replaced while this index was being joined: the next request joins again.
      if ((changes.get(scope) || 0) === version) { indexes.set(key, index); keepWithinMemory(key); }
      return index;
    })();
    indexFlights.set(flightKey, flight);
    try {
      return await flight;
    } finally {
      indexFlights.delete(flightKey);
    }
  }
  /** Drops what is held in memory for a connection that was changed or removed. */
  function forget(connectionId) {
    for (const key of indexes.keys()) if (key.startsWith(`${connectionId}\n`)) indexes.delete(key);
    for (const scope of changes.keys()) if (scope.startsWith(`${connectionId}\n`)) changes.set(scope, changes.get(scope) + 1);
    for (const key of cache.keys()) if (key.startsWith(`${connectionId}:`)) cache.delete(key);
  }
  return { cached, cacheKey, catalogCached, catalogIndex, forget };
}
