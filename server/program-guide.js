// The programme guide of live channels, asked from the provider as little as possible.
//
// A provider is asked per channel. But half its channels have no guide, and those that do come
// in several qualities (HD, FHD, a backup) with one guide between them. The channel list says
// which: channels with the same guide id are asked for once, channels without one not at all.
// Not every panel keeps to its own list, so a few channels are asked for all the same.
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const FRESH_MS = 15 * MINUTE, KEEP_MS = 12 * HOUR, ENTRIES = 5000, PARALLEL = 6;
/** The guide on screen shows four hours from the half hour that has begun. */
const SCREEN_MS = 4.5 * HOUR;
/** How many empty answers show how a provider behaves, and how long that is believed. */
const SAMPLES = 6, BELIEVED_MS = 24 * HOUR;

/** Runs at most `parallel` jobs at once; those someone waits for go before the others. */
function queue(parallel) {
  const urgent = [], later = [];
  let running = 0;
  const next = () => {
    while (running < parallel && (urgent.length || later.length)) {
      running++;
      const { job, resolve, reject } = (urgent.length ? urgent : later).shift();
      job().then(resolve, reject).finally(() => { running--; next(); });
    }
  };
  return (job, waited) => new Promise((resolve, reject) => { (waited ? urgent : later).push({ job, resolve, reject }); next(); });
}

/**
 * `ask(c, streamId, limit)` fetches one channel's programmes, in time order.
 * `store`, when given, keeps them across restarts (`readGuide`, `writeGuides`).
 */
export function createProgramGuide({ ask, store, now = Date.now, saveMs = 1000 }) {
  const cache = new Map(), connections = new Map();
  const about = (c) => {
    if (!connections.has(c.id)) connections.set(c.id, { run: queue(PARALLEL), unsaved: new Map(), timer: null });
    return connections.get(c.id);
  };
  const lastEnd = (programs) => (programs.length ? Date.parse(programs.at(-1).end) : 0);

  function entry(c, key) {
    const name = `${c.id}\n${key}`;
    if (!cache.has(name)) {
      const saved = store?.readGuide?.(c.id, key);
      if (saved && now() - saved.at < KEEP_MS) cache.set(name, saved);
    }
    return cache.get(name);
  }
  function keep(c, key, value) {
    const name = `${c.id}\n${key}`, { unsaved } = about(c);
    cache.delete(name); cache.set(name, value);
    while (cache.size > ENTRIES) cache.delete(cache.keys().next().value);
    if (!value.programs?.length || !store?.writeGuides) return;
    unsaved.set(key, value);
    about(c).timer ??= setTimeout(() => {
      about(c).timer = null;
      const guides = [...unsaved].map(([guide, { at, programs }]) => ({ guide, at, programs }));
      unsaved.clear();
      try { store.writeGuides(c.id, guides, now() - KEEP_MS); } catch { /* The next restart asks again. */ }
    }, saveMs);
    about(c).timer.unref?.();
  }
  /** `{ programs, by }` kept under `key`, asked for as channel `streamId`. Simultaneous callers share one request. */
  async function kept(c, key, streamId, limit) {
    const name = `${c.id}\n${key}`, at = now(), hit = entry(c, key);
    const showable = hit?.programs && lastEnd(hit.programs) >= at + SCREEN_MS;
    if (hit?.flight) return showable ? hit : hit.flight;
    // A schedule that has run out (its last programme ended) is fetched again early.
    if (hit && at - hit.at < FRESH_MS && !(hit.programs.length && lastEnd(hit.programs) < at)) return hit;
    const next = { ...hit };
    next.flight = about(c).run(() => ask(c, streamId, limit), !showable).then((programs) => {
      const value = { at: now(), programs, by: streamId };
      keep(c, key, value);
      return value;
    }).catch((error) => {
      if (cache.get(name) === next) { if (hit) cache.set(name, hit); else cache.delete(name); }
      throw error;
    });
    cache.set(name, next);
    // An earlier schedule that still fills the screen is shown while the new one is fetched.
    if (showable) { next.flight.catch(() => {}); return hit; }
    return next.flight;
  }
  /**
   * Asks for a channel that is not expected to have a guide, until enough such answers were
   * empty. Once one was not, all of them are asked for.
   */
  async function unlikely(c, kind, streamId, limit) {
    const state = about(c), own = `${streamId}:${limit}`;
    if (!state[kind] || now() - state[kind].since > BELIEVED_MS) state[kind] = { since: now(), asked: [], found: false };
    const seen = state[kind];
    if (!entry(c, own)) {
      if (!seen.found && seen.asked.length >= SAMPLES) await Promise.allSettled(seen.asked);
      if (!seen.found && seen.asked.length >= SAMPLES) return [];
      const asking = kept(c, own, streamId, limit).then(({ programs }) => { if (programs.length) seen.found = true; return programs; });
      if (!seen.found) {
        seen.asked.push(asking);
        // An outage says nothing about what the provider has.
        asking.catch(() => { seen.asked = seen.asked.filter((other) => other !== asking); });
      }
      return asking;
    }
    return (await kept(c, own, streamId, limit)).programs;
  }
  return {
    /**
     * The programmes of one channel. `guide` is what the channel list says they are kept
     * under: an id that channels may share, null for none, undefined when it is not known.
     */
    async programs(c, streamId, guide, limit) {
      if (guide === undefined) return (await kept(c, `${streamId}:${limit}`, streamId, limit)).programs;
      if (guide === null) return unlikely(c, "without", streamId, limit);
      const key = `=${guide}:${limit}`, shared = await kept(c, key, streamId, limit);
      if (shared.programs.length || shared.by === streamId) return shared.programs;
      // Another channel was asked and has nothing: this one may, where the panel keeps them apart.
      const programs = await unlikely(c, "apart", streamId, limit);
      if (programs.length) keep(c, key, { at: now(), programs, by: streamId });
      return programs;
    },
    forget(connectionId) {
      clearTimeout(connections.get(connectionId)?.timer);
      connections.delete(connectionId);
      for (const name of cache.keys()) if (name.startsWith(`${connectionId}\n`)) cache.delete(name);
    },
  };
}
