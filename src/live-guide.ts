/** Time arithmetic for the Live TV guide: the window shown, its half-hour marks and where each program sits. */
export type GuideProgram = { title: string; description?: string; start: string; end: string };
export type GuideWindow = { start: number; end: number };
export type PlacedProgram = GuideProgram & {
  /** Minutes from the window's start to where the block begins (0 when it began earlier). */
  offset: number;
  /** Minutes of the block inside the window. */
  length: number;
  live: boolean;
  /** Share of a live program already shown, 0 to 1. */
  progress: number;
  /** It began before the window: its start time is not on screen. */
  clippedStart: boolean;
};

const HALF_HOUR = 30 * 60_000;
export const GUIDE_HOURS = 4;

/** From the half hour that has begun, for `hours` hours: the program on air is always at the left. */
export function guideWindow(now: number, hours = GUIDE_HOURS): GuideWindow {
  const start = Math.floor(now / HALF_HOUR) * HALF_HOUR;
  return { start, end: start + hours * 3_600_000 };
}

export function windowMinutes(window: GuideWindow): number {
  return (window.end - window.start) / 60_000;
}

export function halfHourMarks(window: GuideWindow): number[] {
  const marks: number[] = [];
  for (let at = window.start; at < window.end; at += HALF_HOUR) marks.push(at);
  return marks;
}

/** The programs that overlap the window, cut to it. Overlapping or malformed entries are dropped. */
export function placePrograms(programs: GuideProgram[], window: GuideWindow, now: number): PlacedProgram[] {
  const placed: PlacedProgram[] = [];
  let lastEnd = -Infinity;
  for (const program of [...programs].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    const start = Date.parse(program.start), end = Date.parse(program.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    if (end <= window.start || start >= window.end) continue;
    // Providers sometimes list the same slot twice or overlap one program into the next.
    const from = Math.max(start, window.start, lastEnd), to = Math.min(end, window.end);
    if (to - from < 60_000) continue;
    lastEnd = to;
    placed.push({
      ...program,
      offset: (from - window.start) / 60_000,
      length: (to - from) / 60_000,
      live: start <= now && now < end,
      progress: Math.min(1, Math.max(0, (now - start) / (end - start))),
      clippedStart: start < from,
    });
  }
  return placed;
}

/** The program on air at `now`, if the schedule has one. */
export function onAir(programs: GuideProgram[], now: number): GuideProgram | undefined {
  return programs.find(program => Date.parse(program.start) <= now && now < Date.parse(program.end));
}

export function clockTime(at: number | string): string {
  return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** One sweep of the "loading" shimmer; the stylesheet uses the same length. */
export const SHIMMER_MS = 1400;
/**
 * Rows start shimmering when they come near the screen, at different moments. Starting each
 * one part-way through, by the clock, keeps all of them moving together.
 */
export const shimmerDelay = (nowMs: number) => `${-Math.round(((nowMs % SHIMMER_MS) + SHIMMER_MS) % SHIMMER_MS)}ms`;
