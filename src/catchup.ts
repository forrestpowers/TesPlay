import type { GuideProgram } from './live-guide';
import type { MediaItem } from './types';

/*
 * Catch-up TV: some channels keep what they have shown for a number of days. Here a past program becomes a title
 * that can be played, and a channel's guide becomes the list of them. The server's side of it is server/catchup.js.
 */

const HOUR = 3_600_000, DAY = 24 * HOUR;
/** A gap between two programs that is shorter than this is a break, and not worth offering. */
const GAP = 10 * 60_000;
/** A longer entry is no program: a channel that shows one series day and night says so once a day. */
const LONGEST = 6 * HOUR;
/** Without a program to go by, one can begin at every full hour. It goes on for this long, so that a film is not cut in two. */
const STRETCH = 3 * HOUR;
/** The provider writes a program down with some delay: so long after its beginning it can be watched from the start. */
const WRITTEN = 3.5 * 60_000;

/** Times in milliseconds. The title is empty where the guide says nothing. */
export type PastProgram = { title: string; description?: string; start: number; end: number };

/** The channel a past program was on, and when; null for every other title. */
export function recordingOf(item: Pick<MediaItem, 'type' | 'id'>): { channel: string; start: number; end: number } | null {
  const [, channel, start, end] = (item.type === 'video' && /^catchup:(\d+):(\d+):(\d+)$/.exec(item.id)) || [];
  return channel ? { channel, start: Number(start) * 1000, end: Number(end) * 1000 } : null;
}
export const isRecording = (item: Pick<MediaItem, 'type' | 'id'>) => !!recordingOf(item);

/** A past program of a channel as a title. */
export function recording(channel: MediaItem, { title, description, start, end }: PastProgram): MediaItem {
  const { connectionId, source, providerType, poster, category, categoryLabel, accessCategory, catchupDays } = channel;
  const from = Math.round(start / 1000), to = Math.round(end / 1000);
  return {
    id: `catchup:${channel.id}:${from}:${to}`, type: 'video', title: (title || channel.title).slice(0, 300), subtitle: channel.title, ...(description ? { description } : {}),
    // It belongs to its channel in all that decides who may watch it.
    contentKind: 'live', connectionId, source, providerType, poster, artwork: 'logo', category, categoryLabel, accessCategory, catchupDays, duration: to - from,
  };
}
/** The channel that a past program was on; any other title as it is. */
export function channelOf(item: MediaItem): MediaItem {
  const program = recordingOf(item);
  if (!program) return item;
  const { connectionId, source, providerType, poster, category, categoryLabel, accessCategory, catchupDays } = item;
  return { id: program.channel, type: 'live', title: item.subtitle || source, connectionId, source, providerType, poster, category, categoryLabel, accessCategory, catchupDays };
}

const nextHour = (at: number) => new Date(at).setMinutes(60, 0, 0);
/** What can be played of a channel in the order it was shown: from `from` on, up to what is on `now`. */
export function pastPrograms(guide: GuideProgram[], from: number, now: number): PastProgram[] {
  const past: PastProgram[] = [], programs: PastProgram[] = [], entries: PastProgram[] = [];
  for (const { title, description, start, end } of guide.map(program => ({ ...program, start: Date.parse(program.start), end: Date.parse(program.end) })).sort((a, b) => a.start - b.start)) {
    const list = end - start > LONGEST ? entries : programs;
    // Providers sometimes list the same program twice.
    if (end > start && start >= (list.at(-1)?.start ?? -Infinity) + 60_000) list.push({ title, description, start, end });
  }
  // A stretch ends on the hour, where another one begins to go on with.
  const stretches = (start: number, end: number, about: Pick<PastProgram, 'title' | 'description'>) => {
    for (let at = start; at <= now && end - at >= GAP; at = nextHour(at + GAP)) if (at >= from) past.push({ ...about, start: at, end: Math.min(nextHour(at) + STRETCH - HOUR, end) });
  };
  /** Where no program is: by the hour, under the name of the long entry that covers it, if one does. */
  const between = (start: number, end: number) => {
    if (end - start < GAP) return;
    for (const entry of entries) {
      if (entry.end <= start || entry.start >= end) continue;
      stretches(start, entry.start, { title: '' });
      stretches(Math.max(start, entry.start), start = Math.min(entry.end, end), { title: entry.title, description: entry.description });
    }
    stretches(start, end, { title: '' });
  };
  // Up to where it is known what was on.
  let told = nextHour(from), coming = Infinity;
  for (const program of programs) {
    if (program.start > now) { coming = program.start; break; }
    between(told, program.start);
    if (program.start >= from) past.push(program);
    told = Math.max(told, program.end);
  }
  between(told, coming);
  return past;
}
/** What is on at a time, out of a list in the order of time: a program rather than a long entry around it. */
export function onAt<T extends Pick<PastProgram, 'start' | 'end'>>(programs: T[], now: number): T | undefined {
  const on = programs.filter(({ start, end }) => start <= now && now < end);
  return on.filter(({ start, end }) => end - start <= LONGEST).at(-1) ?? on.at(-1);
}
/** Whether enough of a program that is on has been written down for it to be watched from the start. */
export const canStartOver = ({ start }: Pick<PastProgram, 'start'>, now: number) => now - start >= WRITTEN;
/** What was on before and after a past program, out of its channel's list. */
export function aroundRecording(item: MediaItem, past: PastProgram[]): { previous?: PastProgram; next?: PastProgram } {
  const program = recordingOf(item);
  return program ? { previous: past.filter(({ start }) => start < program.start).at(-1), next: past.find(({ start }) => start > program.start && start >= program.end - GAP) } : {};
}

/** The day that a time is in, by this device's clock. */
export const dayOf = (at: number) => new Date(at).setHours(0, 0, 0, 0);
export function dayName(at: number, now = Date.now()): string {
  const ago = Math.round((dayOf(now) - dayOf(at)) / DAY);
  return ago === 0 ? 'Today' : ago === 1 ? 'Yesterday' : ago === -1 ? 'Tomorrow' : new Date(at).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
}
/** Said with a past program: its channel, and when it was on. Undefined for every other title. */
export function whenShown(item: MediaItem, now = Date.now()): string | undefined {
  const program = recordingOf(item);
  return program ? `${item.subtitle || item.source} · ${dayName(program.start, now)}, ${new Date(program.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : undefined;
}
