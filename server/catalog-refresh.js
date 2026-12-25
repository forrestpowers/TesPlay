// Keeps stored provider lists current by themselves.
//
// A provider's lists are fetched once and then read from the store, so new films, episodes and
// channels would appear only when someone presses Refresh. This fetches each list again when
// it has reached an age: one at a time, with time between them, and never while someone is
// watching or browsing. The library shows the earlier lists until the new ones are stored.
const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** A list this short may lose all its entries for good (a category for one event). */
const FEW = 200;

/**
 * `lists()` gives what is stored now: `{ id, provider, group, storedAt, renew(signal, believe), join() }`.
 * `renew` fetches one list again and says "replaced", "same" or "kept" (the answer was not
 * plausible); `join` brings the lists of one group into use. `busy()` says whether to wait,
 * `stop()` whether to give up what was begun. `hours` is the age at which a list is fetched
 * again; 0 never does. `tidy()` runs once, first.
 */
export function createCatalogRefresh({ lists, busy = () => false, stop = busy, tidy, hours = 12, firstMs = 2 * MINUTE, gapMs = 20_000, now = Date.now }) {
  // Providers that failed and lists with odd answers: left alone until a time, longer each time.
  const failed = new Map(), odd = new Map(), replaced = new Map(), tried = new Map();
  /** A list is as old as its last answer or attempt, so one that keeps failing does not stay the first in line. */
  const lastSeen = (list) => Math.max(list.storedAt, tried.get(list.id) ?? 0);
  let timer = null, controller = null, closed = false;
  const resting = (list) => failed.get(list.provider)?.until > now() || odd.get(list.id)?.until > now();

  /**
   * The same short answer three times over hours is not trouble: the list has become short. Next to
   * nothing is never believed unasked: that is how some providers answer an account that has run out.
   */
  const believe = (id) => (items, stored) => {
    const before = odd.get(id), times = before && Math.abs(before.items - items) <= before.items * 0.05 ? before.times + 1 : 1;
    odd.set(id, { items, times, until: now() + Math.min(12, 2 ** (times - 1)) * HOUR });
    return times >= 3 && (items * 10 >= stored || stored < FEW);
  };
  /** One step: at most one list. Returns how long to wait before the next. */
  async function step() {
    if (busy()) return MINUTE;
    const waiting = lists().filter((list) => list.storedAt + hours * HOUR <= now() && !resting(list)).sort((a, b) => lastSeen(a) - lastSeen(b));
    const list = waiting[0], started = now();
    if (list) {
      const { signal } = controller = new AbortController();
      // Someone who starts watching goes first: the list is fetched later.
      const watch = setInterval(() => { if (stop()) controller?.abort(); }, 1000);
      watch.unref?.();
      try {
        const outcome = await list.renew(signal, believe(list.id));
        failed.delete(list.provider);
        if (outcome !== "kept") odd.delete(list.id);
        if (outcome === "replaced" && !replaced.has(list.group)) replaced.set(list.group, { since: now(), join: list.join });
      } catch {
        if (signal.aborted) return MINUTE;
        tried.set(list.id, now());
        const times = (failed.get(list.provider)?.times || 0) + 1;
        failed.set(list.provider, { times, until: now() + Math.min(6 * HOUR, 10 * MINUTE * 2 ** (times - 1)) });
      } finally { clearInterval(watch); controller = null; }
    }
    // Many lists make one library: it is joined again after the last of them, or now and then.
    for (const [group, { since, join }] of replaced) {
      if (now() - since < 10 * MINUTE && waiting.some((other) => other !== list && other.group === group && !resting(other))) continue;
      replaced.delete(group);
      await join();
    }
    return list ? Math.max(gapMs, 3 * (now() - started)) : 10 * MINUTE;
  }
  function schedule(ms, run = step) {
    if (closed) return;
    // Whatever goes wrong here must not reach the requests this runs beside.
    timer = setTimeout(async () => {
      const next = await run().catch(() => 10 * MINUTE);
      if (hours > 0) schedule(next);
    }, ms);
    timer.unref?.();
  }
  // Not at the same moment on every server, and not while it is starting.
  schedule(firstMs + Math.random() * MINUTE, async () => { await tidy?.(); return gapMs; });
  return { step, close() { closed = true; clearTimeout(timer); controller?.abort(); } };
}
