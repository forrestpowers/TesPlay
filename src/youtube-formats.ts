/*
 * What this screen takes YouTube's pictures in. YouTube has every video in H.264, and most in VP9 and
 * AV1 as well, which usually need less data for the same picture. Not every device decodes those as
 * easily: where only H.264 has a chip, the others would cost the processor more than they save.
 */

export type YouTubeFormat = 'h264' | 'vp9' | 'av1';
export const FORMAT_NAMES: Record<YouTubeFormat, string> = { h264: 'H.264', vp9: 'VP9', av1: 'AV1' };
/** The format chosen in the player, kept on this screen; nothing stored is automatic. */
export const YOUTUBE_FORMAT_KEY = 'tesplay.youtubeFormat';
/** Formats that did not play well here, and until when they are left alone: a browser update may change that. */
export const YOUTUBE_REFUSED_KEY = 'tesplay.youtubeFormatsRefused';
const REFUSED_MS = 14 * 86400_000;
/** YouTube's own codecs at 1080p, the largest size played. */
const CODECS: Record<YouTubeFormat, string> = { h264: 'avc1.640028', vp9: 'vp09.00.40.08', av1: 'av01.0.08M.08' };

type Decodes = 'device' | 'browser' | null;
async function decodes(format: YouTubeFormat): Promise<Decodes> {
  if (typeof VideoDecoder === 'undefined' || !VideoDecoder.isConfigSupported) return null;
  const config = { codec: CODECS[format], codedWidth: 1920, codedHeight: 1080 };
  const takes = async (more: Partial<VideoDecoderConfig>) => { try { return !!(await VideoDecoder.isConfigSupported({ ...config, ...more })).supported; } catch { return false; } };
  return await takes({ hardwareAcceleration: 'prefer-hardware' }) ? 'device' : await takes({}) ? 'browser' : null;
}

export type YouTubeFormats = { /** What can be chosen besides H.264. */ plays: YouTubeFormat[]; /** What is used without asking, the best first. */ automatic: YouTubeFormat[] };
/**
 * AV1 takes the least data and the most work, so it is used where the device has a decoder for it. VP9
 * is about as much work as H.264: it is used unless the device decodes H.264 and leaves VP9 to the browser.
 */
export function formatsFor(able: Record<YouTubeFormat, Decodes>): YouTubeFormats {
  const plays = (['vp9', 'av1'] as const).filter(format => able[format]);
  return { plays, automatic: [...(able.av1 === 'device' ? ['av1' as const] : []), ...(able.vp9 === 'device' || able.vp9 && able.h264 !== 'device' ? ['vp9' as const] : [])] };
}
let known: Promise<YouTubeFormats> | undefined;
/** What this browser decodes, asked once per page. */
export function youtubeFormats(): Promise<YouTubeFormats> {
  return known ??= Promise.all([decodes('h264'), decodes('vp9'), decodes('av1')]).then(([h264, vp9, av1]) => formatsFor({ h264, vp9, av1 }));
}

const isFormat = (value: unknown): value is YouTubeFormat => value === 'h264' || value === 'vp9' || value === 'av1';
// Kept here as well: a browser may store nothing (private browsing).
let chosen: YouTubeFormat | null | undefined, refused: Map<YouTubeFormat, number> | undefined;
export function readYouTubeFormat(): YouTubeFormat | null {
  if (chosen === undefined) { try { const value = localStorage.getItem(YOUTUBE_FORMAT_KEY); chosen = isFormat(value) ? value : null; } catch { chosen = null; } }
  return chosen;
}
function refusals(): Map<YouTubeFormat, number> {
  if (refused) return refused;
  refused = new Map();
  try { for (const [format, until] of JSON.parse(localStorage.getItem(YOUTUBE_REFUSED_KEY) || '[]')) if (isFormat(format) && until > Date.now()) refused.set(format, until); } catch { /* Nothing stored, or nothing that can be read. */ }
  return refused;
}
/** The viewer's choice, null for automatic. Either way everything is tried afresh. */
export function writeYouTubeFormat(format: YouTubeFormat | null): void {
  chosen = format; refused = new Map();
  try { localStorage.removeItem(YOUTUBE_REFUSED_KEY); if (format) localStorage.setItem(YOUTUBE_FORMAT_KEY, format); else localStorage.removeItem(YOUTUBE_FORMAT_KEY); } catch { /* Private browsing: known until the page is closed. */ }
}
/** This format did not play well: H.264 for the next two weeks, unless somebody chooses again. */
export function refuseYouTubeFormat(format: YouTubeFormat): void {
  refusals().set(format, Date.now() + REFUSED_MS);
  try { localStorage.setItem(YOUTUBE_REFUSED_KEY, JSON.stringify([...refusals()])); } catch { /* Private browsing. */ }
}
/** What to ask the server for besides H.264, the best first; it answers with H.264 where a video has none of them. */
export async function askedFormats(): Promise<YouTubeFormat[]> {
  const choice = readYouTubeFormat();
  const wanted = choice ? choice === 'h264' ? [] : [choice] : (await youtubeFormats()).automatic;
  return wanted.filter(format => (refusals().get(format) ?? 0) <= Date.now());
}
