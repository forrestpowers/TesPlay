// A conversion on its way to a player, or a recording (see recording.js).
//
// The rest of a file can be asked for at any time. A conversion only runs forward, and starting
// another one takes seconds. So what was sent last is kept here, and when the player's connection
// breaks the conversion waits: the player goes on at the very byte where it stopped (see readAhead
// in src/steady-fetch.ts), and a gap on the road that is shorter than what it had read ahead goes
// unnoticed.

/** What was sent may still be lost: in this server's buffers, in a proxy's, on the road, in the browser's. */
const KEEP_BYTES = 24 * 1024 * 1024;
/** How far the conversion is read ahead of the connection. */
const AHEAD_BYTES = 2 * 1024 * 1024;
/** How long it waits for a player that is gone. Meanwhile it holds a connection to the provider. */
const WAIT_MS = 60_000;
const BREAK_MS = 500;
/** How often it looks whether a player that has all it may have by now may have more. */
const AGAIN_MS = 500;

/**
 * Relays `source`. `attach(from, res)` gives `res` the conversion from byte `from` on, in place of the
 * response before, and says false when that is not possible any more. `end()` ends it, and `closed` is
 * called once it has ended, by itself or not. `read` is called when everything has been read from the source.
 * `upTo()` gives the byte up to which a player may have it by now: some browsers and proxies take whatever they get.
 */
export function relayConversion(source, { keep = KEEP_BYTES, ahead = AHEAD_BYTES, wait = WAIT_MS, upTo = () => Infinity, read = () => {}, closed = () => {} } = {}) {
  /** What is here: from byte `first` of the conversion up to byte `last`. */
  let chunks = [], first = 0, last = 0;
  /** The player's response, and up to where it was given the conversion. */
  let res = null, sent = 0;
  let over = false, broken = false, gone = false, running = false;

  const at = (position) => {
    let start = first;
    for (const chunk of chunks) { if (position < start + chunk.length) return chunk.subarray(position - start); start += chunk.length; }
  };
  const end = () => {
    if (gone) return;
    gone = true; clearTimeout(timer); clearTimeout(later); chunks = [];
    const open = res; res = null;
    source.destroy(); open?.destroy();
    closed();
  };
  // Nobody has asked for it yet.
  let timer = setTimeout(end, wait), later = null;
  timer.unref?.();
  const send = () => {
    const most = upTo();
    while (res && sent < last && sent < most && !res.writableNeedDrain) { const chunk = at(sent); sent += chunk.length; res.write(chunk); }
    if (res && sent < last && sent >= most) later ??= setTimeout(() => { later = null; send(); }, AGAIN_MS).unref();
    while (chunks.length && first + chunks[0].length <= sent - keep) first += chunks.shift().length;
    if (!over && source.isPaused() && last - sent <= ahead / 2) source.resume();
    if (!res || !over || sent < last) return;
    if (!broken) return res.end();
    // Broken off, it must not look like the end of the film. When a connection breaks, a browser forgets what has
    // arrived and was not read yet: the break comes a moment after the last bytes.
    const open = res;
    open.write("", () => setTimeout(() => open.destroy(), BREAK_MS).unref());
  };
  const finish = (failed) => {
    if (over || gone) return;
    over = true; broken = failed;
    read(); send();
  };
  source.on("data", (chunk) => {
    if (gone) return;
    chunks.push(chunk); last += chunk.length;
    if (running) sent = last;
    send();
    if (last - sent > ahead) source.pause();
  });
  source.once("end", () => finish(false));
  source.on("error", () => finish(true));
  source.once("close", () => finish(true));
  // Broken already, it tells nobody any more.
  if (source.destroyed) finish(true);
  const alone = () => { res = null; clearTimeout(timer); timer = setTimeout(end, wait); timer.unref?.(); };

  return {
    attach(from, response) {
      if (gone || from < first || from > last || broken && from === last) return false;
      clearTimeout(timer);
      // The response before may not have noticed that its connection is gone.
      const before = res, left = () => { if (res === response) alone(); };
      res = response; sent = from; running = false;
      before?.destroy();
      if (response.destroyed) { left(); return true; }
      response.on("drain", () => { if (res === response) send(); });
      response.once("close", left);
      // The player learns at once that it can go on, even when nothing new is there yet.
      response.flushHeaders();
      send();
      return true;
    },
    end,
    /** Lets go of the player and reads on as fast as anything comes, until the next one: for a place that is not here yet. */
    run(on = true) {
      if (gone || running === on) return;
      running = on;
      if (!on) return;
      const before = res;
      alone(); before?.destroy();
      sent = last; send();
    },
    /** What can still be had: from this byte up to that one. */
    get first() { return first; },
    get last() { return last; },
    /** Whether the conversion is held up on this side: nothing coming is not the transcoder's silence then. */
    get full() { return source.isPaused(); },
    /** Whether a player is reading. */
    get attached() { return !!res; },
  };
}
