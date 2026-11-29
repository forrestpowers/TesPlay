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
  dropRatio: 0.3, dropWindowMs: 10_000, dropMinFrames: 100, warmupMs: 5000, calmMs: 180_000,
};

export function createPlaybackHealth(options: Partial<HealthOptions> = {}) {
  const o = { ...DEFAULT_HEALTH, ...options };
  let playingSince: number | null = null, movingSince: number | null = null;
  let lastPosition = 0, lastMoved = 0, stallCounted = false, longReported = false;
  let stalls: number[] = [];
  let window: { at: number; rendered: number; dropped: number } | null = null;
  let calmSince: number | null = null;
  let verdictGiven = false;
  const reset = () => { playingSince = null; movingSince = null; stallCounted = false; longReported = false; window = null; calmSince = null; };
  return {
    observe(sample: HealthSample): HealthVerdict {
      // One verdict per stream: the player reloads with another stream and a new monitor.
      if (verdictGiven) return null;
      const playing = sample.phase === 'playing' || sample.phase === 'stalled';
      if (!playing) { reset(); return null; }
      if (playingSince === null) {
        playingSince = sample.at; lastPosition = sample.positionSeconds; lastMoved = sample.at; calmSince = sample.at;
        window = { at: sample.at, rendered: sample.renderedFrames, dropped: sample.droppedFrames };
        return null;
      }
      const verdict = (value: Exclude<HealthVerdict, null>): HealthVerdict => { verdictGiven = true; return value; };
      if (Math.abs(sample.positionSeconds - lastPosition) >= 0.05) {
        lastPosition = sample.positionSeconds; lastMoved = sample.at; stallCounted = false; longReported = false;
        movingSince ??= sample.at;
      }
      const frozenFor = sample.at - lastMoved;
      const warm = movingSince !== null && sample.at - movingSince >= o.warmupMs;
      if (warm && frozenFor >= o.stallMs) {
        calmSince = null;
        if (!stallCounted) {
          stallCounted = true;
          stalls = [...stalls.filter(at => sample.at - at < o.stallWindowMs), sample.at];
          if (stalls.length >= o.stalls) { stalls = []; return verdict('step-down'); }
        }
        if (frozenFor >= o.longStallMs && !longReported) { longReported = true; stalls = []; return verdict('step-down'); }
      }
      if (window && sample.at - window.at >= o.dropWindowMs) {
        const rendered = sample.renderedFrames - window.rendered, dropped = sample.droppedFrames - window.dropped;
        window = { at: sample.at, rendered: sample.renderedFrames, dropped: sample.droppedFrames };
        if (warm && rendered + dropped >= o.dropMinFrames && dropped / (rendered + dropped) >= o.dropRatio) return verdict('step-down');
        if (dropped / Math.max(1, rendered + dropped) >= o.dropRatio / 2) calmSince = sample.at;
      }
      calmSince ??= sample.at;
      if (sample.at - calmSince >= o.calmMs) return verdict('step-up');
      return null;
    },
  };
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
