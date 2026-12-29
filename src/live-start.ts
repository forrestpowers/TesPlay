import { api, tesPlayFetch, answerOf } from './api';
import type { MediaItem, Playback, PlaybackSettings } from './types';

/*
 * The start of a live channel in one answer: its address, its playlist and its first segment (see
 * server/live-start.js). Asked for one after another they cost three trips over the viewer's
 * connection before the first picture. Whatever is missing here, because the provider refused it or
 * the connection broke, is asked for in the usual way by whoever needs it.
 */

const TYPE = 'application/x-tesplay-live-start';
const PIECE = { playback: 0, playlist: 1, segment: 2, bytes: 3, complete: 4, settled: 5, nothing: 6 };
/** No piece but the first segment's bytes comes near this; more means this is something else. */
const MAX_PIECE = 4 * 1024 * 1024;

/** `settled`: what has arrived is the whole beginning of the segment, so that the rest can be asked for by its place. */
export type FirstSegment = { url: string; response: Response; settled: () => boolean };
export type LiveStart = {
  /** The playlist, or null when it has to be asked for; `nothing` says why there is none. */
  playlist: Promise<{ text: string; at: number; nothing?: undefined } | { nothing: string } | null>;
  /** The first segment as the server answered it, its body still arriving; null when it has to be asked for. */
  segment: Promise<FirstSegment | null>;
  /** Stops what is still arriving. */
  cancel(): void;
};

export function playbackPath(item: MediaItem, settings: PlaybackSettings & { youtubeHeight?: number | null; youtubeFormats?: string[] } = {}) {
  // A camera at home is part of no connection (see cameras.ts).
  if (item.providerType === 'camera') return `/cameras/${encodeURIComponent(item.id)}/playback${settings.carMode ? `?carHeight=${settings.carMode}` : ''}`;
  const params = new URLSearchParams({connectionId:item.connectionId || '',itemId:item.id,kind:item.type});
  // Car mode also converts the audio, so it takes the place of audio conversion.
  if (settings.carMode) { params.set('compatibility','video'); params.set('carHeight',String(settings.carMode)); }
  // Where a converted IPTV movie or episode starts; ignored when the title plays directly.
  if (settings.vodStart !== undefined) params.set('start', String(Math.max(0, Math.floor(settings.vodStart))));
  else if (settings.audioRemux) params.set('compatibility','audio');
  // This browser decodes AC-3 and E-AC-3 sound itself (see dolby-decoder.ts): no need to convert a title for it.
  if (settings.dolby) params.set('sound','dolby');
  // From which second on this film's picture has to be converted: this browser could not begin with it there (see film-beginnings.ts).
  if (settings.convertFrom !== undefined) params.set('convertFrom', String(settings.convertFrom));
  if (settings.again) params.set('again','1');
  // A YouTube picture size chosen on this screen, served straight from YouTube.
  if (settings.youtubeHeight) params.set('height', String(settings.youtubeHeight));
  // What this browser plays well besides H.264 (see youtube-formats.ts).
  if (settings.youtubeFormats?.length) params.set('codecs', settings.youtubeFormats.join());
  return `/playback?${params}`;
}
/** An Xtream channel; car mode and audio conversion are among them, and answered without a start. */
export const sendsStart = (item: MediaItem) => !item.playbackUrl && item.type === 'live' && item.providerType === 'xtream';

/** The tickets of the live channel on this screen, or of the one that just left it. */
let lastTickets: string[] = [];
export function liveTickets(paths: Iterable<string>) { lastTickets = [...paths].map(path => /m_[A-Za-z0-9_-]+$/.exec(path)?.[0] || '').filter(Boolean).slice(0, 4); }

function ask(path: string, signal: AbortSignal) {
  // The server ends the old stream in the same moment, so that its provider connection is closed before the new one opens.
  const replaces = lastTickets;
  lastTickets = [];
  return tesPlayFetch(`/api${path}&ahead=1${replaces.length ? `&replaces=${replaces.join(',')}` : ''}`, { credentials: 'same-origin', signal });
}
/** A channel asked for in the tap, before the player is on screen. */
let tapped: { path: string; response: Promise<Response>; stop: AbortController; timer: ReturnType<typeof setTimeout> } | null = null;
const TAPPED_MS = 4000;
/**
 * Asks for a channel in the tap itself. Putting the player on screen takes a slow browser some
 * tenths of a second, which the request can spend on its way. The player picks it up (requestLive);
 * if it never does, or asks for something else, it is given up.
 */
export function askLive(item: MediaItem, settings: PlaybackSettings) {
  if (!sendsStart(item)) return;
  dropTapped();
  const stop = new AbortController(), path = playbackPath(item, settings), response = ask(path, stop.signal);
  response.catch(() => { /* The player hears of it. */ });
  tapped = { path, response, stop, timer: setTimeout(dropTapped, TAPPED_MS) };
}
function dropTapped() { if (tapped) { clearTimeout(tapped.timer); tapped.stop.abort(); tapped = null; } }
function takeTapped(path: string, signal: AbortSignal) {
  if (tapped?.path !== path || signal.aborted) return dropTapped();
  const { response, stop, timer } = tapped;
  clearTimeout(timer); tapped = null;
  signal.addEventListener('abort', () => stop.abort(signal.reason), { once: true });
  return response;
}

/** Asks to play a live channel, and for its start along with the answer when the server can send it. */
export async function requestLive(path: string, signal: AbortSignal): Promise<Playback> {
  const response = await (takeTapped(path, signal) ?? ask(path, signal));
  if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith(TYPE)) return answerOf<Playback>(response);
  const pieces = readPieces(response.body);
  const first = await pieces.next();
  if (first?.kind !== PIECE.playback) { pieces.cancel(); return api<Playback>(path, undefined, undefined, signal); }
  return { ...JSON.parse(new TextDecoder().decode(first.bytes)) as Playback, liveStart: readStart(pieces) };
}

type Pieces = { next(): Promise<{ kind: number; bytes: Uint8Array } | null>; cancel(): void };
function readPieces(body: ReadableStream<Uint8Array>): Pieces {
  const reader = body.getReader();
  let held: Uint8Array[] = [], size = 0;
  const take = (length: number) => {
    // Most often the bytes lie in one piece of what arrived: hand that out rather than a copy.
    if (held[0] && held[0].length >= length) {
      const out = held[0].subarray(0, length);
      if (held[0].length === length) held.shift(); else held[0] = held[0].subarray(length);
      size -= length;
      return out;
    }
    const out = new Uint8Array(length);
    for (let at = 0; at < length;) {
      const part = held[0].subarray(0, length - at);
      out.set(part, at); at += part.length;
      if (part.length === held[0].length) held.shift(); else held[0] = held[0].subarray(part.length);
    }
    size -= length;
    return out;
  };
  const fill = async (length: number) => {
    while (size < length) {
      const { value, done } = await reader.read();
      if (done) return false;
      if (value.length) { held.push(value); size += value.length; }
    }
    return true;
  };
  let left = 0;
  return {
    /** Null at the end, or where the connection broke. A long piece is handed out as it arrives. */
    async next() {
      try {
        if (!left) {
          if (!await fill(5)) return null;
          const head = take(5), length = new DataView(head.buffer, head.byteOffset).getUint32(1);
          if (length > MAX_PIECE) throw new Error('Unreadable answer.');
          if (head[0] !== PIECE.bytes) return await fill(length) ? { kind: head[0], bytes: take(length) } : null;
          left = length;
          if (!left) return { kind: PIECE.bytes, bytes: new Uint8Array(0) };
        }
        if (!size && !await fill(1)) return null;
        const bytes = take(Math.min(left, held[0].length));
        left -= bytes.length;
        return { kind: PIECE.bytes, bytes };
      } catch { held = []; size = 0; void reader.cancel().catch(() => {}); return null; }
    },
    cancel() { held = []; size = 0; left = 0; void reader.cancel().catch(() => {}); },
  };
}

function readStart(pieces: Pieces): LiveStart {
  const playlist: LiveStart['playlist'] = pieces.next().then(piece => {
    const text = piece && new TextDecoder().decode(piece.bytes);
    return text && piece.kind === PIECE.playlist ? { text, at: performance.now() } : text && piece.kind === PIECE.nothing ? { nothing: text } : null;
  });
  const segment = playlist.then(async list => {
    const piece = list && !list.nothing && await pieces.next();
    if (!piece || piece.kind !== PIECE.segment) { pieces.cancel(); return null; }
    const about = JSON.parse(new TextDecoder().decode(piece.bytes)) as { url: string; status: number; headers: Record<string, string> };
    let settled = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let next = await pieces.next();
        while (next?.kind === PIECE.settled || next?.kind === PIECE.bytes && !next.bytes.length) { settled ||= next.kind === PIECE.settled; next = await pieces.next(); }
        if (next?.kind === PIECE.bytes) controller.enqueue(next.bytes);
        else if (next?.kind === PIECE.complete) controller.close();
        // A segment that was cut off must not pass for a whole one.
        else controller.error(new TypeError('The connection was interrupted.'));
      },
      cancel() { pieces.cancel(); },
    });
    return { url: about.url, response: new Response(body, { status: about.status, headers: about.headers }), settled: () => settled };
  }).catch(() => null);
  return { playlist, segment, cancel: () => pieces.cancel() };
}
