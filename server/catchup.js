// Catch-up TV: some channels of an Xtream provider keep what they have shown for a number of days.
//
// The provider knows no programmes in its archive, only times. TesPlay's guide does, and a past programme is
// named by them: its channel, and when it began and ended. See recording.js for how it is played.

const DAY = 86_400;
/** Longer than any programme; a guide that says otherwise is wrong. */
const LONGEST = 12 * 3600;

/** "catchup:<channel>:<start>:<end>", in seconds since 1970, as `{ channel, start, end }`; null for anything else. */
export function parseCatchupId(id) {
  const [, channel, from, to] = /^catchup:(\d{1,20}):(\d{9,11}):(\d{9,11})$/.exec(String(id ?? "")) ?? [], start = Number(from), end = Number(to);
  return end > start && end - start <= LONGEST ? { channel, start, end } : null;
}

/** For how many days a channel, as the provider lists it, keeps what it has shown; 0 when it keeps nothing. */
export function archiveDays({ tv_archive: archive, tv_archive_duration: days } = {}) {
  return Number(archive) === 1 ? Math.min(30, Math.max(1, Math.floor(Number(days)) || 1)) : 0;
}

/** A function that says how far a time zone's clock is ahead of UTC at a time, in seconds; null for a zone that is not known. */
function zoneClock(timeZone) {
  let format;
  // Made once: that takes far longer than using it, and a guide is read by it a thousand times over.
  try { format = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }); } catch { return null; }
  return (seconds) => {
    const parts = Object.fromEntries(format.formatToParts(new Date(seconds * 1000)).map(({ type, value }) => [type, Number(value)]));
    return Math.round((Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute) / 1000 - seconds) / 900) * 900;
  };
}

/**
 * The provider's own clock: a function that says how far it is ahead of UTC at a time. The archive is addressed by that
 * clock. `info` is what the provider says about itself ("server_info"). The zone it names knows about summer time, so that
 * is used; but some name one and keep another, and then what their clock shows now counts.
 */
export function providerClock(info, now = Date.now() / 1000) {
  const { timezone, time_now: shown, timestamp_now: stamp } = info ?? {};
  const reads = Date.parse(`${String(shown ?? "").trim().replace(" ", "T")}Z`) / 1000;
  const said = Math.round((reads - (Number(stamp) > 0 ? Number(stamp) : now)) / 900) * 900;
  const known = Math.abs(said) <= 14 * 3600, zone = typeof timezone === "string" && timezone ? zoneClock(timezone) : null;
  if (zone && (!known || zone(now) === said)) return zone;
  return () => (known ? said : 0);
}

/** Where the archive has `minutes` from `seconds` on, seen from the provider's address (which ends in "/"). */
export function archivePath({ username, password }, channel, seconds, minutes, clock) {
  const [date, time] = new Date((seconds + clock(seconds)) * 1000).toISOString().split("T");
  return `timeshift/${encodeURIComponent(username)}/${encodeURIComponent(password)}/${minutes}/${date}:${time.slice(0, 5).replace(":", "-")}/${channel}.ts`;
}

/**
 * What was on, out of what a guide told `before` and what it tells `now`: many a guide forgets a programme after hours that
 * the channel keeps for days. Where both say something the newer one counts. What ended before `since` is left out.
 */
export function joinGuides(before, now, since) {
  const times = now.map(({ start, end }) => [Date.parse(start), Date.parse(end)]);
  const told = ({ start, end }) => { const middle = (Date.parse(start) + Date.parse(end)) / 2; return times.some(([from, to]) => from <= middle && middle < to); };
  return [...before.filter((programme) => !told(programme)), ...now].filter(({ end }) => Date.parse(end) > since * 1000).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

/** What can be played of a channel that keeps `days`: from when on. */
export const keptSince = (days, now = Date.now() / 1000) => now - days * DAY;
