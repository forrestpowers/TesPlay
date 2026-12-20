/** Closed captions the player reads from the video itself (broadcast CC1 to CC4), next to ordinary subtitle tracks. */
export const CAPTION_CHANNEL_KEY = 'tesplay.captionChannel';
/** How long to wait for the remembered channel before settling for another one the stream does carry. */
export const CAPTION_FALLBACK_MS = 6000;
type Track = { id: string; label: string; origin?: string };

/** 1 to 4 for a closed-caption track, otherwise null. */
export function captionChannel(trackId?: string | null): number | null {
  const match = /^cea608-cc([1-4])$/.exec(trackId || '');
  return match ? Number(match[1]) : null;
}
export function subtitleLabel(track: Track): string {
  return captionChannel(track.id) ? `Closed captions ${track.label}` : track.label;
}
/** The caption channel last chosen in this browser; CC1 (the programme's main language) until one is. */
export function readCaptionChannel(): number {
  try { const stored = Number(localStorage.getItem(CAPTION_CHANNEL_KEY)); return stored >= 1 && stored <= 4 ? stored : 1; } catch { return 1; }
}
export function writeCaptionChannel(channel: number): void {
  try { localStorage.setItem(CAPTION_CHANNEL_KEY, String(channel)); } catch { /* Private browsing: nothing is remembered. */ }
}
/**
 * The caption track to switch on by itself, or null. Captions only show up in the track list once the
 * stream has sent some, so this is asked again as the list grows: the remembered channel wins as soon
 * as it appears, and after a wait any channel the stream carries will do.
 */
export function captionsToSwitchOn(state: { enabled: boolean; selectedId: string | null; tracks: Track[]; preferred: number; waitedMs: number }): string | null {
  if (!state.enabled || state.selectedId) return null;
  const captions = state.tracks.filter(track => captionChannel(track.id));
  return captions.find(track => captionChannel(track.id) === state.preferred)?.id || (state.waitedMs >= CAPTION_FALLBACK_MS ? captions[0]?.id : null) || null;
}
/** Rows of a caption with the indent the broadcaster gave each one on the 32-column caption grid. */
export function captionRows(text: string): { indent: number; text: string }[] {
  return text.split('\n').map(line => ({ indent: line.length - line.trimStart().length, text: line.trim() })).filter(row => row.text);
}
