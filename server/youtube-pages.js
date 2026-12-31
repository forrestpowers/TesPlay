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

/** When each entry of a list that runs newest first was published; one without a date takes its neighbour's. */
function dated(items, now) {
  const times = items.map(item => Date.parse(item.publishedAt || ''));
  let known = times.find(Number.isFinite) ?? now;
  return items.map((item, index) => ({ item, at: known = Number.isFinite(times[index]) ? times[index] : known }));
}
/**
 * One list, newest first, out of many that each run newest first. `sources` are functions that
 * answer { items, more } where `more` goes on from there. A page asks at most `budget` times:
 * every source once, and one again only when what it still holds could belong on this page.
 * What was not asked yet (`waiting`) is asked by the pages after it.
 */
export function newestFirst(sources, { count = 40, budget = 30, now = Date.now, ...limits } = {}) {
  // Nothing a source has not given yet is newer than its `bound`.
  let open = sources.map(load => ({ load, bound: Infinity })), pool = [];
  const seen = new Set();
  return async function page(...context) {
    const errors = [];
    let left = budget, partial = false;
    const started = Date.now();
    while (left > 0 && Date.now() - started < (limits.deadline ?? 12000)) {
      const edge = pool.length >= count ? pool[count - 1].at : -Infinity;
      const due = open.filter(source => source.bound > edge).sort((a, b) => b.bound === a.bound ? 0 : b.bound - a.bound).slice(0, left);
      if (!due.length) break;
      left -= due.length;
      const answers = await gather(due, source => source.load(...context), limits);
      due.forEach((source, index) => {
        const { value, error } = answers[index] || {};
        source.bound = -Infinity;
        if (!value) { if (error?.status !== 404) { partial = true; if (error) errors.push(error); } return; }
        if (value.stale) partial = true;
        const list = dated(value.items, now());
        for (const entry of list) if (!seen.has(entry.item.id)) { seen.add(entry.item.id); pool.push(entry); }
        if (value.more && list.length) { source.load = value.more; source.bound = list.at(-1).at; }
      });
      open = open.filter(source => source.bound > -Infinity);
      pool.sort((a, b) => b.at - a.at);
    }
    const items = pool.splice(0, count).map(entry => entry.item);
    return { items, partial, errors, waiting: open.filter(source => source.bound === Infinity).length, more: pool.length || open.length ? page : null };
  };
}

/** What people come to a list for: no broadcast, no Short, and nothing so short that hiding Shorts hides it too. */
const ordinary = item => !item.contentKind && !(item.duration <= 180);
/**
 * One page out of the short ones YouTube sends, eight to ten videos each: goes on until it holds
 * `enough` ordinary videos nobody was shown before, or `asks` more pages were read. `ordered` puts
 * it newest first: YouTube begins a feed with a few picks that are older than what follows them,
 * and those wait for the page on which the feed has come that far. What it holds back is kept
 * with the way on (`next`), so any number of visitors can go on from the same page.
 */
export async function fullPage(page, { enough = 18, asks = 4, ordered = false, patience = 5000, now = Date.now, held = [], sent = new Set() } = {}, ...context) {
  const pool = new Map(held.map(entry => [entry.item.id, entry]));
  let ready = [], reached = Infinity, next = null, timer;
  const enoughWaiting = new Promise(resolve => { timer = setTimeout(resolve, patience); });
  for (let asked = 0; ; asked++) {
    const list = dated(page.items, now());
    for (const entry of list) if (!pool.has(entry.item.id) && !sent.has(entry.item.id)) pool.set(entry.item.id, entry);
    next = page.next;
    reached = !ordered || !next ? -Infinity : list.at(-1)?.at ?? reached;
    ready = [...pool.values()].filter(entry => entry.at >= reached);
    if (!next || asked >= asks || ready.filter(entry => ordinary(entry.item)).length >= enough) break;
    // A page that fails or is slow is asked for again by "Load more"; the videos there are do not wait for it.
    const asking = next(...context);
    const more = await (ready.length ? Promise.race([asking.catch(() => undefined), enoughWaiting]) : asking).catch(error => { clearTimeout(timer); throw error; });
    if (!more) break;
    page = more;
  }
  clearTimeout(timer);
  if (ordered) ready.sort((a, b) => b.at - a.at);
  const shown = new Set([...sent, ...ready.map(entry => entry.item.id)]), rest = [...pool.values()].filter(entry => !shown.has(entry.item.id));
  return {
    items: ready.map(entry => entry.item),
    next: next ? async (...current) => fullPage(await next(...current), { enough, asks, ordered, patience, now, held: rest, sent: shown }, ...current) : null,
  };
}
