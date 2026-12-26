/** A paid part of a YouTube video, in seconds, and how long the video was when it was marked (see server/sponsorblock.js). */
export type SponsorPart = { start: number; end: number; duration?: number };
/** A video whose length has changed by more than this was edited since, and its marks are off. */
const SAME_LENGTH_SECONDS = 2;
/** The place comes every quarter of a second: a part is met as near to its beginning as that allows. */
const EARLY_SECONDS = 0.12;
/** A jump may end this much off, and is in the part no more, or still. */
const NEAR_SECONDS = 0.5;

/** The marks that fit this video, with those that overlap as one. */
export function partsOf(marked: SponsorPart[], length: number | null): SponsorPart[] {
  const parts: SponsorPart[] = [];
  for (const { start, end, duration } of marked) {
    if (duration && length && Math.abs(duration - length) > SAME_LENGTH_SECONDS) continue;
    const last = parts.at(-1);
    if (last && start <= last.end + NEAR_SECONDS) last.end = Math.max(last.end, end); else parts.push({ start, end });
  }
  return parts;
}

/**
 * Follows a video that plays, and tells when it comes to a paid part: `back` when the viewer has gone back into it.
 * That is their wish, and it is left to play then; otherwise it is to be skipped. Each time is told once.
 */
export function followSponsors(marked: SponsorPart[]) {
  let parts: SponsorPart[] | null = null, before = -1, current: SponsorPart | null = null;
  return (position: number, length: number | null): (SponsorPart & { back: boolean }) | null => {
    parts ??= partsOf(marked, length);
    // From the end to the beginning is a new start, and not a wish to see the part.
    const again = position < 1 && !!length && before > length - 1, back = position < before && !again;
    before = position;
    if (current && position >= current.start - NEAR_SECONDS && position < current.end - NEAR_SECONDS) return null;
    current = parts.find(part => position >= part.start - EARLY_SECONDS && position < part.end - NEAR_SECONDS) ?? null;
    return current && { ...current, back };
  };
}
