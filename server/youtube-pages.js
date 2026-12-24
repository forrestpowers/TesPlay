// Asking YouTube about many channels at once: answers kept for a while, a few requests at a
// time, a page that is sent even when some channels stay silent, and one list out of many.

/** Answers kept for a while. Everyone who wants the same one while it is on its way shares that request. */
export function createAnswerCache({ lifetime, max = 200, now = Date.now }) {
  const kept = new Map(), flights = new Map();
  const last = key => kept.get(key)?.value;
  /** The kept answer when it is younger than `maxAge`; `fresh` always asks. A failed request keeps the previous answer. */
  function load(key, work, { fresh = false, maxAge = lifetime } = {}) {
    const known = kept.get(key);
    if (!fresh && known && now() - known.at < maxAge) return Promise.resolve(known.value);
    const running = flights.get(key);
    if (running) return running;
    const flight = Promise.resolve().then(work).then(value => {
      // Dropped while on its way: the answer still reaches who asked, but is not kept.
      if (flights.get(key) === flight) {
        kept.delete(key);
        kept.set(key, { value, at: now() });
        while (kept.size > max) kept.delete(kept.keys().next().value);
      }
      return value;
    }).finally(() => { if (flights.get(key) === flight) flights.delete(key); });
    flights.set(key, flight);
    return flight;
  }
  function drop(prefix) { for (const map of [kept, flights]) for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key); }
  return { load, last, drop, get size() { return kept.size; } };
}

/**
 * Runs `work` for every entry, a few at a time, and answers in the same order: { value } or
 * { error }. An entry still open at the deadline stays undefined (its request goes on, so its
 * answer is there for the next page), and so does everything after a run of nothing but failures:
 * when YouTube is down there is no point in asking it fifty more times.
 */
export function gather(entries, work, { concurrency = 6, deadline = 12000 } = {}) {
  return new Promise(resolve => {
    const results = new Array(entries.length).fill(undefined);
    let next = 0, open = 0, failed = 0, worked = false, done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(results); };
    const timer = setTimeout(finish, deadline);
    const pump = () => {
      while (!done && open < concurrency && next < entries.length && (worked || failed < concurrency)) {
        const index = next++;
        open++;
        Promise.resolve().then(() => work(entries[index], index)).then(
          value => { worked = true; if (!done) results[index] = { value }; },
          error => { failed++; if (!done) results[index] = { error }; },
        ).then(() => { open--; pump(); });
      }
      if (!open) finish();
    };
    pump();
  });
}

/** One entry of every list, then the second of every list: no single channel fills the front of the row. */
export function interleave(lists) {
  const longest = Math.max(0, ...lists.map(list => list.length));
  return Array.from({ length: longest }, (_, index) => lists.filter(list => index < list.length).map(list => list[index])).flat();
}
