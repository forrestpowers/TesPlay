/** A conversion that brought less than this is not followed by another one at once: that could go on forever. */
const BROUGHT_SECONDS = 10;
/** Conversions that ended closer together than this ended at the same place. */
const SAME_SECONDS = 3;
type Place = { at: number; from: number };

/** Whether another conversion may follow at once the one that was asked for from `from` and has been played up to `at`. */
export const mayFollow = ({ at, from }: Place) => at - from >= BROUGHT_SECONDS;

/**
 * What it means that a converted film's stream has ended. A conversion can end before the film does:
 * the connection broke, the provider closed it, or it was given up while the viewer had paused. The
 * film then goes on with a new one from the same place, and must neither count as watched nor give
 * way to the next episode.
 *
 * `whole` says that the server ended the stream, not a connection that was gone for too long. `endedAt`
 * is where another conversion of this film ended like that before, or null.
 */
export function conversionEnd({ at, from, duration, whole, endedAt }: Place & { duration: number | null; whole: boolean; endedAt: number | null }): 'over' | 'go-on' | 'stopped' {
  if (!whole) return duration && at >= duration - 1 ? 'over' : mayFollow({ at, from }) ? 'go-on' : 'stopped';
  // The length in a file's header is often a little more than its picture and sound.
  if (!duration || at >= Math.min(duration - 5, duration * 0.98)) return 'over';
  // Sometimes it is much more, or the file is cut short. Where two conversions end, so does the film.
  if (endedAt === null || at >= endedAt + SAME_SECONDS) return 'go-on';
  return at > endedAt - SAME_SECONDS ? 'over' : 'stopped';
}
