/**
 * Posters and logos come through the server's artwork address. Asking for a
 * width gets a thumbnail of about that size instead of the provider's original,
 * roughly a tenth of the bytes. The widths match the server's (server/artwork.js).
 * Using the same size for the same picture everywhere lets the browser reuse it.
 */
export type ArtworkSize = 'small' | 'card' | 'large';

export function artworkWidth(size: ArtworkSize, pixelRatio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1): number {
  if (size === 'small') return 240;
  if (size === 'large') return 600;
  // Cards are under 200 px wide: 360 covers a car screen, 600 a phone's denser one.
  return pixelRatio > 1.5 ? 600 : 360;
}

/** The address of `src` at a display size; other addresses are returned unchanged. */
export function sizedArtwork(src: string | undefined, size: ArtworkSize = 'card', pixelRatio?: number): string | undefined {
  if (!src) return src;
  const match = /^(?:https?:\/\/[^/]+)?(\/api\/media\/a_[A-Za-z0-9_-]+)(\?[^#]*)?$/.exec(src);
  if (!match) return src;
  if (typeof location !== 'undefined' && /^https?:/.test(src) && !src.startsWith(location.origin + '/')) return src;
  const params = new URLSearchParams(match[2] || '');
  params.set('w', String(artworkWidth(size, pixelRatio)));
  return `${src.slice(0, src.length - (match[2] || '').length)}?${params}`;
}
