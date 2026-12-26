// Subtitles of YouTube videos: the uploader's own and the automatic ones.
//
// YouTube lists them with a video's streams, so nothing extra is asked before one is chosen.
// Machine translations are left out: YouTube refuses those to servers (HTTP 429).
import { providerError, remoteData } from './media.js';

const SITE = 'https://www.youtube.com';
/** The player takes 128 tracks, and of each 10,000 lines. */
const MAX_TRACKS = 100, MAX_CUES = 10_000, MAX_TEXT = 2000;
/** A day of automatic subtitles is about 28 MB. */
const MAX_BYTES = 32 * 1024 * 1024;
const LANGUAGE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;
const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'code' });
const languageName = code => { try { return languageNames.of(code) || code; } catch { return code; } };

/** The subtitles among the addresses YouTube lists for a video, as `{ url, name }`: each once, without translations. */
export function subtitleTracks(listed) {
  const tracks = new Map();
  for (const entry of Array.isArray(listed) ? listed : []) {
    if (tracks.size >= MAX_TRACKS) break;
    if (typeof entry?.url !== 'string') continue;
    let address;
    // One of YouTube's clients is given addresses without the site's name.
    try { address = new URL(entry.url, SITE); } catch { continue; }
    const query = address.searchParams, language = query.get('lang') || '';
    if (address.origin !== SITE || address.pathname !== '/api/timedtext' || address.username || query.has('tlang') || language.length > 35 || !LANGUAGE.test(language)) continue;
    query.set('fmt', 'json3');
    // Adds positions to every word.
    query.delete('xosf');
    const automatic = query.get('kind') === 'asr';
    const id = [language, automatic ? 'automatic' : '', query.get('name') || ''].filter(Boolean).join('.').slice(0, 200);
    if (tracks.has(id)) continue;
    const name = typeof entry.name === 'string' ? entry.name.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    tracks.set(id, { id, label: automatic ? `${languageName(language)} (automatic)` : name || languageName(language), language, automatic, url: address.href });
  }
  return [...tracks.values()];
}

/** Some of YouTube's clients are given addresses that answer with nothing unless a proof-of-origin token comes along. */
export const needsToken = track => /(?:^|,)xp[ev](?:,|$)/.test(new URL(track.url).searchParams.get('exp') || '');

const clock = milliseconds => {
  const at = Math.max(0, Math.round(milliseconds)), two = value => String(value).padStart(2, '0');
  return `${two(Math.floor(at / 3_600_000))}:${two(Math.floor(at / 60_000) % 60)}:${two(Math.floor(at / 1000) % 60)}.${String(at % 1000).padStart(3, '0')}`;
};
const escaped = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** What the player would leave out goes here already, "&nbsp;" too: it refuses all subtitles for a single empty one. */
const readable = text => text.replace(/[\0-\x08\x0e-\x1f\x7f\u200b\ufeff]/g, '').replace(/&nbsp;/gi, ' ').split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').slice(0, MAX_TEXT);

/**
 * YouTube's timed text as WebVTT. Automatic subtitles come line by line, each to be shown until the
 * second line after it begins: two lines that roll up, as on YouTube. (Its own WebVTT repeats them.)
 * Colored and animated ones repeat a line for each layer and step of it: shown once, for as long as any of them.
 */
export function timedTextToVtt(document) {
  const lines = [];
  for (const event of Array.isArray(document?.events) ? document.events : []) {
    const text = Array.isArray(event?.segs) ? event.segs.map(part => typeof part?.utf8 === 'string' ? part.utf8 : '').join('') : '';
    const start = Number(event?.tStartMs) || 0, last = lines.at(-1);
    if (!text.trim()) continue;
    const length = Number(event.dDurationMs) > 0 ? Number(event.dDurationMs) : 4000;
    // More of what is already on the screen, as subtitles that were typed live have it.
    if (event.aAppend && last) { last.text += text; last.end = Math.max(last.end, start + length); }
    else lines.push({ start, end: start + length, text, styled: [event, ...event.segs].some(part => part?.pPenId !== undefined) });
  }
  lines.sort((a, b) => a.start - b.start);
  const shown = [];
  for (const { start, end, text: raw, styled } of lines) {
    const text = readable(raw), same = styled && shown.slice(-20).findLast(line => line.text === text && start <= line.end + 50);
    if (same) same.end = Math.max(same.end, end);
    else if (text) shown.push({ start, end, text });
  }
  // A recording of half a day has more lines than the player takes: several to a subtitle then.
  const together = Math.max(1, Math.ceil(shown.length / MAX_CUES)), cues = [];
  for (let index = 0; index < shown.length; index += together) {
    const group = shown.slice(index, index + together);
    cues.push(`${clock(group[0].start)} --> ${clock(group.at(-1).end)}\n${escaped(group.map(line => line.text).join('\n').slice(0, MAX_TEXT))}\n`);
  }
  return cues.length ? `WEBVTT\n\n${cues.join('\n')}` : '';
}

/** Fetches one of a video's subtitles from YouTube, ready for the player. */
export async function readSubtitles(track, { request = remoteData } = {}) {
  let text = '';
  try {
    const address = new URL(track.url);
    for (const [name, value] of Object.entries(await track.token?.() ?? {})) if (value) address.searchParams.set(name, value);
    text = timedTextToVtt(await request(address, { gzip: true, maxBytes: MAX_BYTES, timeout: 12_000, allowedPrivateHosts: [], headers: { 'Accept-Language': 'en' } }));
  } catch { /* Said below, without the address. */ }
  if (!text) throw providerError('YouTube did not send these subtitles. Choose others, or open the video again.', 502);
  return text;
}
