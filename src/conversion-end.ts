/** A conversion that brought less than this is not followed by another one at once: that could go on forever. */
const BROUGHT_SECONDS = 10;
type Place = { at: number; from: number };

/** Whether another conversion may follow at once the one that began at `from` and has been played up to `at`. */
export const mayFollow = ({ at, from }: Place) => at - from >= BROUGHT_SECONDS;

/**
 * What it means that a converted film's stream has ended. A conversion can end before the film does:
 * the connection broke, the provider or the transcoder closed it, or it was given up while the viewer
 * had paused. The film then goes on with a new one from the same place, and must neither count as
 * watched nor give way to the next episode.
 */
export function conversionEnd({ at, from, duration }: Place & { duration: number | null }): 'over' | 'go-on' | 'stopped' {
  // The length in a file's header is often a little more than its picture and sound.
  if (!duration || at >= Math.min(duration - 5, duration * 0.98)) return 'over';
  return mayFollow({ at, from }) ? 'go-on' : 'stopped';
}
