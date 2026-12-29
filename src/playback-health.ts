/**
 * Watches a playing stream for the two signs that it is too heavy for the connection or the
 * screen: stalls (playback stops moving while it should be playing) and heavy frame dropping.
 * The player answers a `step-down` with a lighter stream (a smaller YouTube size, or car mode
 * for a live channel) and a `step-up` after a long calm stretch with the size it came from.
 */
export type HealthSample = {
  /** Milliseconds, any monotonic clock. */
  at: number;
  phase: string;
  positionSeconds: number;
  renderedFrames: number;
  droppedFrames: number;
};
export type HealthVerdict = 'step-down' | 'step-up' | null;
export type HealthOptions = {
  /** Playback frozen this long while playing counts as one stall. */
  stallMs: number;
  /** This many stalls within `stallWindowMs` call for a lighter stream. */
  stalls: number;
  stallWindowMs: number;
  /** One stall this long calls for a lighter stream on its own. */
  longStallMs: number;
  /** Over `dropWindowMs`, playing less than this share of the time counts as a stall: on a slow connection the sound comes in crumbs, and each standstill is short. */
  progressRatio: number;
  /** Over `dropWindowMs`, this share of frames dropped (with at least `dropMinFrames` frames) calls for a lighter stream. */
  dropRatio: number;
  dropWindowMs: number;
  dropMinFrames: number;
  /** Ignore the first moments after playback starts moving, while the decoder and buffers settle. A slow start never counts. */
  warmupMs: number;
  /** After this long playing without trouble, a lighter stream may step back up. */
  calmMs: number;
};
export const DEFAULT_HEALTH: HealthOptions = {
  stallMs: 1500, stalls: 2, stallWindowMs: 90_000, longStallMs: 6000,
  progressRatio: 0.6, dropRatio: 0.3, dropWindowMs: 10_000, dropMinFrames: 100, warmupMs: 5000, calmMs: 180_000,
};

export function createPlaybackHealth(options: Partial<HealthOptions> = {}) {
  const o = { ...DEFAULT_HEALTH, ...options };
  let playingSince: number | null = null, movingSince: number | null = null;
  let lastPosition = 0, lastMoved = 0, stallCounted = false, longReported = false;
  let stalls: number[] = [];
  let window: { at: number; playedMs: number; rendered: number; dropped: number } | null = null;
  let calmSince: number | null = null;
  let verdictGiven = false, dropping = false;
  const open = (sample: HealthSample) => { window = { at: sample.at, playedMs: 0, rendered: sample.renderedFrames, dropped: sample.droppedFrames }; };
  /** Whether this stall is one too many. */
  const stalled = (at: number) => { stalls = [...stalls.filter(earlier => at - earlier < o.stallWindowMs), at]; return stalls.length >= o.stalls; };
  const reset = () => { playingSince = null; movingSince = null; stallCounted = false; longReported = false; window = null; calmSince = null; };
  return {
    /** Whether the verdict was for dropped pictures: the screen cannot keep up, whatever the connection does. */
    get dropping() { return dropping; },
    observe(sample: HealthSample): HealthVerdict {
      // One verdict per stream: the player reloads with another stream and a new monitor.
      if (verdictGiven) return null;
      const playing = sample.phase === 'playing' || sample.phase === 'stalled';
      if (!playing) { reset(); return null; }
      if (playingSince === null) {
        playingSince = sample.at; lastPosition = sample.positionSeconds; lastMoved = sample.at; calmSince = sample.at;
        open(sample);
        return null;
      }
      const verdict = (value: Exclude<HealthVerdict, null>): HealthVerdict => { verdictGiven = true; return value; };
      if (Math.abs(sample.positionSeconds - lastPosition) >= 0.05) {
        // A jump is not playing: it counts for no more than the time it took.
        if (window) window.playedMs += Math.max(0, Math.min((sample.positionSeconds - lastPosition) * 1000, sample.at - lastMoved, 1000));
        lastPosition = sample.positionSeconds; lastMoved = sample.at; stallCounted = false; longReported = false;
        if (movingSince === null) { movingSince = sample.at; open(sample); }
      }
      const frozenFor = sample.at - lastMoved;
      const warm = movingSince !== null && sample.at - movingSince >= o.warmupMs;
      if (warm && frozenFor >= o.stallMs) {
        calmSince = null;
        if (!stallCounted) {
          stallCounted = true;
          if (stalled(sample.at)) return verdict('step-down');
        }
        if (frozenFor >= o.longStallMs && !longReported) { longReported = true; return verdict('step-down'); }
      }
      if (window && sample.at - window.at >= o.dropWindowMs) {
        const rendered = sample.renderedFrames - window.rendered, dropped = sample.droppedFrames - window.dropped;
        const { at, playedMs } = window, crumbs = playedMs < (sample.at - at) * o.progressRatio;
        open(sample);
        if (warm && crumbs) {
          calmSince = null;
          if (!stalls.some(stall => stall > at) && stalled(sample.at)) return verdict('step-down');
        }
        if (warm && rendered + dropped >= o.dropMinFrames && dropped / (rendered + dropped) >= o.dropRatio) { dropping = true; return verdict('step-down'); }
        if (dropped / Math.max(1, rendered + dropped) >= o.dropRatio / 2) calmSince = sample.at;
      }
      calmSince ??= sample.at;
      if (sample.at - calmSince >= o.calmMs) return verdict('step-up');
      return null;
    },
  };
}

/**
 * Whether the picture stands still because nothing arrives at all. That is a gap in the connection and
 * says nothing about the stream: a lighter one would not arrive either. (On a very slow connection one
 * piece can take three seconds.) All times on one clock; `arrivedAt` says nothing before `began`, when
 * the stream was opened.
 */
export function cutOff({ at, began, arrivedAt, movedAt }: { at: number; began: number; arrivedAt: number; movedAt: number }): boolean {
  return arrivedAt > began && at - arrivedAt >= 4000 && at - movedAt >= 1000;
}

/** The next smaller size on offer below `height`, or null when it is already the smallest. */
export function smallerSize(sizes: { height: number }[], height: number | null | undefined): number | null {
  if (height == null) return null;
  const below = sizes.map(size => size.height).filter(value => value < height).sort((a, b) => b - a);
  return below[0] ?? null;
}
/** The next larger size on offer above `height`, or null when none is. */
export function largerSize(sizes: { height: number }[], height: number | null | undefined): number | null {
  if (height == null) return null;
  const above = sizes.map(size => size.height).filter(value => value > height).sort((a, b) => a - b);
  return above[0] ?? null;
}
