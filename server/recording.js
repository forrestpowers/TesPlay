// A past programme on its way from the provider's archive to one viewer.
//
// The provider sends its archive from a whole minute on, and no further than it had recorded when it was asked. Here
// the second asked for is found in that, what comes is put in order (see archive-stream.js), and the archive is asked
// again for what is missing, where the provider broke off or was still recording. What was sent lately is kept: a
// viewer who goes a little ahead or back joins what is here, and the provider is not asked.
//
// Every question is a stream of the account, and some providers count it for minutes after it has ended. So what lies a
// little further on is read up to rather than asked for, when that takes no longer.

import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { ahead, createCutter } from "./archive-stream.js";
import { relayConversion } from "./conversion-relay.js";
import { httpError } from "./security.js";

export const RECORDING_TIMES = {
  /** A viewer waits no longer than this for a recording to begin; for one that is converted, a little longer. */
  begin: 20_000, convert: 55_000,
  /** So long what comes is read to get to the second asked for. After that it begins where it is. */
  skip: 6_000,
  /**
   * A place further on is read up to when that takes no longer than `on`: to ask for it would be sooner by a second or two,
   * but many providers count every question as a stream for minutes. How fast it comes is looked at so often.
   */
  look: 300, on: 3000,
  /** Between two questions to a provider that has refused or broken off. */
  again: [700, 1500, 3000, 6000, 12_000, 15_000, 15_000],
  /** The same before there is anything to show. Some providers count a connection for some seconds after it was closed. */
  tries: 3,
  /**
   * Between two questions for what was recorded since: at least so long, and until this is all that the viewer has left.
   * And how long nothing new may come.
   */
  poll: 60_000, left: 45_000, idle: 300_000,
};
/** The last minutes of a programme take a while to get into the archive. */
export const RECORDED_LATE = 180;
/**
 * What was sent and can be joined again. The player gets it no further than half of that ahead of the picture, so that the
 * other half is what was seen last: about a minute of a broadcast in high definition (5 Mbit/s).
 */
const KEEP_BYTES = 80 * 1024 * 1024;
/** A question costs about as much time as reading this. A second one for the same place has to save that many times more. */
const HOP_BYTES = 4 * 1024 * 1024, HOPS = 3, WORTH = 4;
/** An archive's minutes do not begin with the clock's. Two places further apart than this are not the same. */
const DRIFT = 90;
/** Asked again, the archive is to repeat at least so many seconds. */
const OVERLAP = 15;
/** Seconds that a place to join may lie before the one that was asked for, when another one behind it is nearer. */
const NEAR = 3;
/** Places to join that lie further apart than this many seconds are too few to go back by. */
const SPARSE = 10;
/** To a place that is further on than this many seconds it is never read. */
const FURTHER = 180;
/** So close to where a recording has ended too early it is not joined any more: the provider is asked anew. */
const LAST = 10;
/** What is converted does not say when something was missing in the archive. It is that much shorter then, and no reason to ask again. */
const MISSING = 600;

const NO_RECORDING = "The provider has no recording of this program.";
const TOO_SLOW = "The provider did not send this recording in time. Try again in a moment.";
const BROKEN_OFF = "The provider broke off this recording. Try again in a moment.";

/**
 * Opens a recording of the time from `start` to `end` (seconds since 1970) at its second `from`.
 *
 * `ask({ second, minutes, byte, wanted, signal, paused })` asks the archive for so many minutes from that second on, which
 * is where a minute of the clock begins, and gives the answer; with `byte` for the part of it that begins there. When the
 * answer is `converted` (see car mode) its times say nothing about the recording. An error with `refused` holds the provider's
 * status. `known` keeps what was learned of the recording for the next time it is opened. `opened`, `served` and `broken`
 * follow the provider's stream; `broken` says why it must not be opened again, if there is a reason. `closed` is called when
 * all is over. `keep` bytes that were sent stay here, and a player is given it `lead` bytes ahead of the picture.
 */
export function openRecording({ ask, start, end, from = 0, known = {}, converted = false, wait, keep = KEEP_BYTES, lead = keep / 2, times = RECORDING_TIMES,
  opened = () => {}, served = () => {}, broken = () => null, closed = () => {} }) {
  const duration = end - start, leaving = new AbortController(), { signal } = leaving, ready = Promise.withResolvers();
  const out = new PassThrough({ highWaterMark: 1024 * 1024 });
  /** Whether the viewer has enough for now: then the provider is not read. And whether nothing more comes. */
  let full = false, over = false;
  /**
   * The answer that is being read: the second it should begin at and the byte it was asked for from, and the second it
   * does begin at once that shows. `points` are the places found in this minute's recording, to reckon others from.
   */
  let answer = null, points = [], hops = 0, reading = 0, noted = 0;
  /** Where the viewer was last known to be, as a second of the player, and when. Up to `target` it is read whether they have enough or not. */
  let seen = { second: from, at: Date.now() }, target = -Infinity;
  /** The last call of `reach`: one before it has no say any more. */
  let reaching = null;
  ready.promise.catch(() => {});
  out.on("error", () => {}).on("drain", () => { full = false; });
  /**
   * Up to where the player may have it by now. The picture is where it began and as much further as time went by, or behind
   * that. Where there is hardly a place to join, nothing is held back: that would only be in the way.
   */
  const upTo = () => {
    const second = seen.second + (Date.now() - seen.at) / 1000, mark = cutter.marks.findLast(({ seconds }) => seconds <= second);
    return mark && second - mark.seconds > SPARSE ? Infinity : (mark?.byte ?? 0) + lead;
  };
  const relay = relayConversion(out, { keep, upTo, ...(wait ? { wait } : {}), closed: () => { leaving.abort(); clearTimeout(limit); ready.reject(httpError(410, "This recording was closed.")); closed(); } });
  const cutter = createCutter({
    wanted: from,
    locate(time) {
      if (!converted) {
        const { anchor } = known, said = anchor ? anchor.second + ahead(time, anchor.time) / 90_000 : NaN;
        if (Math.abs(said - answer.second) <= DRIFT) answer.second = said;
        else if (!answer.byte) known.anchor = { time, second: answer.second };
      }
      answer.found = true;
      return answer.second;
    },
    write: (bytes) => { full = !out.write(bytes); },
    begun: (what) => { clearTimeout(limit); seen = { second: what.seconds, at: Date.now() }; ready.resolve({ ...what, picture: cutter.picture }); },
  });
  const fail = (error) => { over = true; ready.reject(error); if (cutter.begun) out.destroy(error); else relay.end(); };
  const limit = setTimeout(() => { if (!cutter.settle()) fail(httpError(504, TOO_SLOW)); }, converted ? times.convert : times.begin);

  const room = () => new Promise((resolve) => {
    if (!full || signal.aborted) return resolve();
    const done = () => { out.off("drain", done); signal.removeEventListener("abort", done); resolve(); };
    out.on("drain", done); signal.addEventListener("abort", done, { once: true });
  });
  /** The minute of the clock in which a second of the recording lies, as a second of the recording. */
  const minuteOf = (second) => Math.floor((start + second) / 60) * 60 - start;
  /** The byte to ask from in order to come out shortly before the second that was asked for. */
  const aim = () => {
    if (converted || known.ranges === false || !known.anchor || !(known.rate > 0)) return 0;
    const next = points.find(({ second }) => second > from), last = points.findLast(({ second }) => second <= from) ?? points[0], span = from - last.second;
    const rate = next && next !== last ? (next.byte - last.byte) / (next.second - last.second) : known.rate, byte = last.byte + (span - 4 - span / 10) * rate;
    return byte > HOP_BYTES ? Math.floor(byte) : 0;
  };
  /**
   * Looks at how fast the recording comes. The function it gives says whether that is fast enough to get to a second soon:
   * null as long as that cannot be told, as a connection takes a moment to get to its speed.
   */
  const pace = (second, on = times.on) => {
    let at = Date.now(), here = cutter.reached, looks = 0;
    return () => {
      const took = Date.now() - at, came = cutter.reached - here;
      if (took < times.look) return null;
      at += took; here += came;
      return looks++ ? (second - cutter.reached) * took <= on * came : null;
    };
  };
  /** Where this answer begins has shown. Returns another byte to ask from, when that gets there sooner than to read on. */
  const hop = () => {
    const { byte, second } = answer, left = from - second;
    points = [...points.filter((point) => point.byte !== byte), { byte, second }].sort((a, b) => a.byte - b.byte);
    if (points.length > 1 && points.at(-1).second - points[0].second > NEAR) known.rate = (points.at(-1).byte - points[0].byte) / (points.at(-1).second - points[0].second);
    if (hops >= HOPS || !(left * known.rate > HOP_BYTES || byte && left < -1)) return null;
    const next = aim();
    if (left > 0 && next - byte - answer.read < HOP_BYTES / 2) return null;
    hops++;
    return next;
  };
  /** Asks for one answer and reads it. Returns the byte to ask from instead, or null when it has been read. */
  async function part(second, byte, wanted) {
    // One minute more: the archive's may begin a little before the clock's.
    const minutes = Math.ceil((duration - second) / 60) + 1;
    opened();
    const response = await ask({ second, minutes, byte, wanted, signal, paused: () => full }), { statusCode: status, headers } = response;
    if (status >= 400) { response.destroy(); throw Object.assign(httpError(502, `The provider refused this recording (HTTP ${status}).`), { refused: status }); }
    if (!/^(?:video\/|application\/(?:octet-stream|x-mpegts?)\b|binary\/)/i.test(headers["content-type"] || "video/")) { response.destroy(); throw Object.assign(httpError(502, NO_RECORDING), { refused: 404 }); }
    // One that sends no parts sends everything.
    const place = /^bytes (\d+)-/.exec(headers["content-range"] || ""), length = Number(headers["content-length"]);
    if (byte && !(status === 206 && place)) { known.ranges = false; byte = 0; } else if (byte) byte = Number(place[1]);
    if (!byte && length) known.rate ??= length / Math.max(60, Math.min(minutes * 60, Date.now() / 1000 - start - second));
    answer = { byte, second: second + (Number(headers["x-tesplay-skipped"]) || 0) + (byte ? byte / known.rate : 0), found: false, read: 0, flows: true, soon: null, whole: headers["x-tesplay-whole"] === "1" };
    try {
      for await (const chunk of response) {
        signal.throwIfAborted();
        if (Date.now() - noted >= 1000) { noted = Date.now(); served(); }
        cutter.push(chunk); answer.read += chunk.length;
        if (cutter.begun && cutter.reached >= duration) return null;
        if (!cutter.begun && answer.found) {
          // Behind the place that was asked for there is nothing to wait for.
          const wrong = !answer.soon && answer.second > from + 1;
          answer.soon ??= pace(from, hops ? WORTH * times.on : times.on);
          const next = wrong || answer.soon() === false ? hop() : null;
          if (next !== null) return next;
          reading ||= Date.now();
          if (Date.now() - reading > times.skip) cutter.settle();
        }
        if (full && !(cutter.reached < target)) await room();
      }
      return null;
    } finally { answer.flows = false; }
  }

  (async () => {
    let second = minuteOf(from), failures = 0, news = Date.now(), byte = 0;
    points = [{ byte: 0, second }];
    for (byte = aim(); ;) {
      const asked = Date.now(), before = cutter.begun ? cutter.reached : -Infinity;
      let failed = null, next = null;
      try { next = await part(second, byte, cutter.begun ? cutter.reached : from); } catch (error) { signal.throwIfAborted(); failed = error; }
      if (next !== null) { byte = next; cutter.join(); continue; }
      // When it ends before the place that was asked for, the last one is taken. One that broke off is asked for again first.
      const begun = failed && failures < times.tries ? !!cutter.begun : cutter.settle(), fresh = begun && cutter.reached > before + 0.1, recording = Date.now() / 1000 < end + RECORDED_LATE;
      if (begun && cutter.reached >= duration - 1) break;
      // Asked for when the programme was over, and come to the end that its provider had named: there is no more.
      if (converted && begun && !failed && answer.whole && asked / 1000 > end + RECORDED_LATE && duration - cutter.reached < MISSING) break;
      // Of a programme that is over everything should have come. What breaks off may have been ended for another screen.
      const why = (failed || !recording) && broken();
      if (why) throw failed ?? httpError(502, why);
      if (failed?.unreadable || failed?.status === 409) throw failed;
      if (failed?.refused === 404) { if (!begun) throw httpError(404, NO_RECORDING); failed = null; }
      if (!begun && !failed) throw httpError(404, NO_RECORDING);
      if (fresh) news = Date.now();
      if (!failed && !fresh && !recording || Date.now() - news > times.idle) break;
      failures = failed && !fresh ? failures + 1 : 0;
      if (failures > (begun ? times.again.length : times.tries)) throw failed;
      // What was recorded since is asked for when the viewer needs it. Nobody gets further in a time than that time.
      if (failed) await delay(times.again[Math.max(0, failures - 1)], undefined, { signal });
      else if (recording) {
        // They may have gone further on meanwhile: that is looked at again and again.
        const ended = Date.now(), left = () => Math.max(asked + times.poll, Math.min(seen.at + (cutter.shown - seen.second) * 1000 - times.left, ended + times.idle / 2)) - Date.now();
        for (let ms; (ms = left()) > 0;) await delay(Math.min(ms, 1000), undefined, { signal });
      }
      await room();
      // Where it breaks off before it gets to anything new, it is asked for less of what is here already.
      if (begun) second = minuteOf(cutter.reached - (failures ? 0 : OVERLAP));
      // A part that was not given, or held nothing to begin with: then everything is read, from the front.
      if (byte && !begun) hops = HOPS;
      byte = 0;
      cutter.join({ second, anew: converted });
    }
    cutter.end(); over = true; out.end();
  })().catch((error) => fail(error?.status ? error : httpError(502, BROKEN_OFF)));

  /** The place nearest to a second of its player where another player can join what is here: `{ byte, seconds }`, or null. */
  const near = (second) => {
    const before = cutter.marks.findLast(({ seconds }) => seconds <= second), after = cutter.marks.find(({ seconds }) => seconds > second), early = second - before?.seconds;
    if (!before || early > NEAR && !after && second > cutter.shown || over && cutter.reached < duration - 1 && second > cutter.shown - LAST) return null;
    const place = after && early > NEAR && after.seconds - second < early ? after : before;
    return place.byte >= relay.first && place.byte <= relay.last ? place : null;
  };
  /** Which second of the recording a second of its player is. */
  const placeOf = (second) => {
    const mark = cutter.marks.findLast(({ seconds }) => seconds <= second);
    return mark ? second + mark.place - mark.seconds : second;
  };
  return {
    /** Resolves when the recording begins, with the second it begins at; see `begun` in archive-stream.js. */
    ready: ready.promise,
    relay,
    placeOf, near,
    /**
     * Where another player joins that is to begin at a second of the one before. When that is a little further on it is
     * read up to there, and the player before gets nothing any more. Null when the provider has to be asked for it.
     */
    async reach(second) {
      const wanted = placeOf(second), mine = reaching = {};
      let place = near(second);
      if (!place && !converted && answer?.flows && wanted > cutter.reached && wanted - cutter.reached <= FURTHER) {
        const soon = pace(wanted);
        target = wanted + NEAR; relay.run();
        while (reaching === mine && !(place = near(second)) && answer.flows && !signal.aborted && soon() !== false) await delay(10);
      }
      if (reaching !== mine) throw httpError(410, "This recording was closed.");
      target = -Infinity; relay.run(false);
      if (signal.aborted) return null;
      if (place) seen = { second: place.seconds, at: Date.now() };
      return place;
    },
    end: relay.end,
  };
}
