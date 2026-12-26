import { PlaybackSessionSchema, type PlaybackSession, type PlayerEngineServices, type QualityRendition, type MediaTrack, type SubtitleTrack } from '@canvas-stream-player/contracts';
import { MAX_HLS_PLAYLIST_BYTES, readBoundedText } from '@canvas-stream-player/player';
import type { MediaItem, Playback } from './types';
import { discoverAudioTracks, playbackPath } from './playback-selection';
import { filmPictures } from './film-beginnings';
import { keepFiles } from './kept-files';
import { arrangeSubtitles, defaultPlayerPreferences, preferredLanguageTrack, preferredQuality } from './player-preferences';
import { api, clearMediaError, tesPlayFetch, AccessSessionExpiredError } from './api';
import { LiveReader } from './live-reader';
import { liveTickets } from './live-start';
import { readAhead, steadyFetch } from './steady-fetch';
import { ENGINE_READS, NO_BEGINNING, pictureLook } from './ts-picture';

const attributes = (line: string) => Object.fromEntries([...line.matchAll(/([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/g)].map((m) => [m[1], m[2] ?? m[3]]));
/** `broke`: nobody answered, which may be different a moment later. */
export class TesPlaySourceError extends Error { constructor(message: string, readonly broke = false) { super(message); } }
const readableUrl = (raw: string, base = location.href) => {
  const url = new URL(raw, base);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('This media address is unsupported.');
  return url;
};
async function playlist(raw: string, signal: AbortSignal) {
  const url = readableUrl(raw);
  let response: Response;
  try { response = await tesPlayFetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]), credentials: url.origin === location.origin ? 'same-origin' : 'omit', referrerPolicy: 'no-referrer' }); }
  catch (error) { if (signal.aborted) throw error; if (error instanceof AccessSessionExpiredError) throw new TesPlaySourceError(error.message); throw new TesPlaySourceError('The stream playlist could not be reached. Check the provider connection and reopen this title.', true); }
  if (!response.ok) throw new TesPlaySourceError(`The stream playlist could not load (HTTP ${response.status}). Reopen the title or check its connection.`);
  const text = await readBoundedText(response, MAX_HLS_PLAYLIST_BYTES, "Stream playlist");
  if (!text.trimStart().startsWith('#EXTM3U')) throw new TesPlaySourceError('The source did not return a valid stream playlist. Sign in again if your session expired, then reopen this title.');
  return { text, base: response.url || url.href, contentType: response.headers.get('content-type') || 'application/vnd.apple.mpegurl', at: performance.now() };
}

/** How long the server answers a playlist from one copy: a read this recent would be repeated word for word. */
export const PLAYLIST_REPLAY_MS = 1000;
type PlaylistRead = { url: string; text: string; contentType: string; at: number };
/**
 * A fetch for the player engine. Opening a stream, the adapter reads its playlist to learn the
 * stream's kind and tracks, and a moment later the engine reads the same address again. That
 * second read is answered here from the text already in hand: one round trip to the server less
 * before the first picture, which on a mobile connection is 150 ms or more. It stands in once,
 * for that address only, and only while the server would still have sent the same copy.
 */
export function replayingFetch(read: () => PlaylistRead | undefined, used: () => void, network: typeof fetch = tesPlayFetch, now: () => number = () => performance.now()): typeof fetch {
  return async (input, init) => {
    const saved = read();
    if (saved && typeof input === 'string' && (!init?.method || init.method === 'GET')) {
      let same = false;
      try { same = new URL(input, location.href).href === saved.url; } catch { /* Not an address: the network reports it. */ }
      if (same) {
        used();
        if (now() - saved.at < PLAYLIST_REPLAY_MS) {
          init?.signal?.throwIfAborted();
          return new Response(saved.text, { status: 200, headers: { 'Content-Type': saved.contentType } });
        }
      }
    }
    return network(input, init);
  };
}

/** The same answer, with word of each piece that is read of it, and of its end. */
function passing(response: Response, { piece, over }: { piece?: (bytes: Uint8Array) => void; over?: () => void }): Response {
  if (!response.ok || !response.body) return response;
  const reader = response.body.getReader();
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) { const { value, done } = await reader.read(); if (!done) { piece?.(value); return controller.enqueue(value); } over?.(); controller.close(); },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 }), { status: response.status, headers: response.headers });
}

/** What this browser makes of Dolby sound (see dolby-decoder.ts), and how to have the title opened again without that. */
type DolbySound = { dolby?: boolean; withoutDolby?: () => void };
type Conversion = {
  /** Asked when the engine opens a conversion again: whether the player goes on with a new one instead. */
  elsewhere?: () => boolean;
  /**
   * Told what kind of picture this browser cannot show, or that it has none to begin with (NO_BEGINNING), in a film
   * at that second: whether the player has the title opened again, converted.
   */
  cannotShow?: (kind: string, seconds?: number) => boolean;
};
/** A host-side contract adapter over TesPlay's existing authenticated media URLs. */
export async function createTesPlayAdapter(playback: Playback, item: MediaItem, signal: AbortSignal, { dolby = false, withoutDolby, elsewhere, cannotShow }: DolbySound & Conversion = {}) {
  const ownedMedia = new Set<string>();
  const files = keepFiles(steadyFetch(tesPlayFetch, signal));
  let live: LiveReader | null = null;
  const release = () => {
    files.release();
    live?.close();
    for (const path of ownedMedia) void api(path, {}, 'DELETE', undefined, true).catch(() => {});
    ownedMedia.clear();
  };
  signal.addEventListener('abort', release, { once: true });
  const id = crypto.randomUUID();
  const resolutionId = crypto.randomUUID();
  let current: PlaybackSession;
  let root = playback;
  let selectedAudio = playback.settings?.audioTrackId;
  const selectedQuality = playback.settings?.qualityId || 'auto';
  let fileTracks: MediaTrack[] | undefined;
  let representationId:string|undefined;
  // Car mode already delivers AAC, so it never needs audio conversion as well.
  let audioRemuxed = playback.compatibility === 'audio' || playback.compatibility === 'video';
  let compatibilityFailure: string | undefined;
  // Subtitles that come separately. The engine reads them again at each start and skip, and waits for that: it is
  // given an address that only stands for what is kept here, and nothing before that has arrived.
  const subtitleFiles: { id: string; address: string; path: string; text?: Promise<string> }[] = [];
  const subtitleFile = (trackId?: string | null) => subtitleFiles.find(file => file.id === trackId);
  // The media playlist `prepare` read last, for the engine's first read of it (see replayingFetch).
  let startPlaylist: PlaylistRead | undefined;
  // What kind of picture a channel sends, and whether there is one to begin with, read from its first bytes. A film
  // whose picture is passed through by a conversion, and what a channel showed earlier, begins at the place that was
  // asked for, or not at all.
  let kindOfPicture: string | null | undefined, pictures = item.type === 'live' && !playback.compatibility ? pictureLook() : playback.compatibility === 'vod' ? pictureLook(0) : null;
  const looking = (response: Response) => {
    if (!pictures || /mpegurl/i.test(response.headers.get('content-type') || '') || /^bytes [1-9]/.test(response.headers.get('content-range') || '')) return response;
    const read = pictures.reader();
    return passing(response, { piece: bytes => {
      if (!pictures) return;
      const { kind, begins, settled } = read(bytes);
      kindOfPicture = kind;
      if (settled) pictures = null;
      // The engine would play its sound and leave the screen dark.
      if (kind && !ENGINE_READS.includes(kind)) cannotShow?.(kind);
      else if (begins === false) cannotShow?.(NO_BEGINNING);
    } });
  };
  /** The engine waits, so that no error is shown until the player has closed this title and opened it anew. */
  const closing = (operationSignal: AbortSignal) => new Promise<never>((_, reject) => operationSignal.addEventListener('abort', () => reject(operationSignal.reason), { once: true }));
  // Sound that nothing here decodes is neither chosen nor offered, unless the file has no other.
  const playable = (tracks: MediaTrack[]) => { const heard = tracks.filter(track => !(dolby ? ['dts','truehd'] : ['dts','truehd','ac3','eac3']).includes(track.codec)); return heard.length ? heard : tracks; };
  async function prepare(p: Playback, qualityId = 'auto', operationSignal = signal, audioId = selectedAudio, useDefaults = false): Promise<PlaybackSession> {
    for (const raw of [p.url, p.audioUrl, p.subtitles?.url]) {
      if (!raw) continue;
      const url = readableUrl(raw);
      if (url.origin === location.origin && /^\/api\/media\/[A-Za-z0-9_-]+$/.test(url.pathname))
        ownedMedia.add(url.pathname.slice(4));
    }
    if (item.type === 'live') liveTickets(ownedMedia);
    const start = p.liveStart;
    if (signal.aborted) { start?.cancel(); release(); signal.throwIfAborted(); }
    let url = readableUrl(p.url).href;
    let audio: string | undefined = p.audioUrl ? readableUrl(p.audioUrl).href : undefined;
    let kind: PlaybackSession['streamKind'] = p.streamKind || 'direct-file';
    let isLive = p.isLive ?? item.type === 'live';
    let protection: PlaybackSession['protection'] = 'clear';
    let qualities: QualityRendition[] = [];
    let tracks: MediaTrack[] = [];
    const subtitles:SubtitleTrack[] = [];
    if (p.subtitles) {
      const { pathname } = readableUrl(p.subtitles.url), { tracks } = p.subtitles;
      for (const track of arrangeSubtitles(tracks, [playback.defaults?.subtitleLanguage, ...navigator.languages])) {
        const number = tracks.indexOf(track), address = `${pathname}-${number}`;
        if (!subtitleFile(track.id)) subtitleFiles.push({ id: track.id, address, path: `${pathname.slice(4)}?track=${number}` });
        subtitles.push({ id: track.id, label: track.label, language: track.language, format: 'webvtt', origin: 'external', deliveryFormat: 'webvtt', url: address, default: false, forced: false });
      }
    }
    if (p.type === 'hls') {
      // Sent along with the address when the server could read it by then; it is there for one start only.
      p.liveStart = undefined;
      const sent = await start?.playlist;
      if (operationSignal.aborted) { start?.cancel(); operationSignal.throwIfAborted(); }
      if (sent?.nothing !== undefined) throw new TesPlaySourceError(sent.nothing);
      let inspected = sent ? { text: sent.text, base: url, contentType: 'application/vnd.apple.mpegurl', at: sent.at } : await playlist(url, operationSignal);
      const lines = inspected.text.split(/\r?\n/);
      const masterBase = inspected.base;
      const variants: { id: string; url: string; audio?: string; audioGroup?:string; quality: QualityRendition }[] = [];
      for(const [index,a] of lines.filter(line=>line.startsWith('#EXT-X-MEDIA:')).map(attributes).filter(a=>a.TYPE==='SUBTITLES' && a.URI).slice(0,128).entries()) {
        const subtitleUrl=readableUrl(a.URI,masterBase);
        if(subtitleUrl.origin!==location.origin || !/^\/api\/media\/[A-Za-z0-9_-]+$/.test(subtitleUrl.pathname))continue;
        subtitles.push({id:`hls-subtitle-${index}`,label:a.NAME || a.LANGUAGE || `Subtitles ${index+1}`,language:a.LANGUAGE || null,format:'webvtt',origin:'hls-rendition',deliveryFormat:'hls-webvtt',url:subtitleUrl.pathname,default:a.DEFAULT==='YES',forced:a.FORCED==='YES'});
      }
      const audioRenditions = lines.filter(line=>line.startsWith('#EXT-X-MEDIA:')).map(attributes).filter(a=>a.TYPE==='AUDIO' && a.URI).slice(0,128);
      tracks = audioRenditions.map((a,index)=>({id:`hls-audio-${a.LANGUAGE||'und'}-${encodeURIComponent(a.NAME||String(index))}`,kind:'audio' as const,codec:'aac',language:a.LANGUAGE || null,label:a.NAME || a.LANGUAGE || `Audio ${index+1}`,default:a.DEFAULT==='YES',forced:false,selector:{kind:'endpoint' as const,resourceId:'sound',role:'audio' as const}}));
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
        const attr = attributes(lines[i]);
        const child = lines.slice(i + 1).find((line) => line.trim() && !line.startsWith('#'));
        if (!child) continue;
        const [width, height] = (attr.RESOLUTION || '').split('x').map(Number);
        const audioLine = lines.find((line) => line.startsWith('#EXT-X-MEDIA:') && attributes(line).TYPE === 'AUDIO' && attributes(line)['GROUP-ID'] === attr.AUDIO && attributes(line).URI);
        variants.push({
          audioGroup: attr.AUDIO, id: `quality-${variants.length}`, url: readableUrl(child.trim(), inspected.base).href,
          ...(audioLine ? { audio: readableUrl(attributes(audioLine).URI, inspected.base).href } : {}),
          quality: { id: `quality-${variants.length}`, label: height ? `${height}p` : `Stream ${variants.length + 1}`, width: width || null, height: height || null, bandwidth: Number(attr.BANDWIDTH) || null, averageBandwidth: Number(attr['AVERAGE-BANDWIDTH']) || null, videoCodec: null, audioCodec: null, frameRate: Number(attr['FRAME-RATE']) || null, selector: { kind: 'endpoint', resourceId: 'picture', role: 'manifest' } },
        });
      }
      let audioGroup:string|undefined;
      if (variants.length) {
        if (useDefaults && p.settings?.qualityId === undefined) qualityId = preferredQuality(variants.map(variant => variant.quality), playback.defaults?.qualityId || 'auto');
        // Auto is a stable policy choice, rather than a bandwidth-based ABR claim.
        const automatic = [...variants].sort((a, b) => (b.quality.height || 0) - (a.quality.height || 0)).find((v) => (v.quality.height || 0) <= 1080) || variants[0];
        const selected = qualityId === 'auto' ? automatic : variants.find((v) => v.id === qualityId);
        if (!selected) throw new Error('This quality is no longer available.');
        qualities = [{ ...automatic.quality, id: 'auto', label: 'Auto' }, ...variants.map((v) => v.quality)];
        url = selected.url;
        audioGroup = selected.audioGroup;
        audio = selected.audio || audio;
        inspected = await playlist(url, operationSignal);
      }
      if (audioRenditions.length) {
        if (useDefaults && p.settings?.audioTrackId === undefined) audioId = preferredLanguageTrack(tracks, playback.defaults?.audioLanguage || null)?.id || audioId;
        const available=audioRenditions.filter(a=>!audioGroup || a['GROUP-ID']===audioGroup);
        const requested=audioRenditions[tracks.findIndex(t=>t.id===audioId)];
        const selected=available.includes(requested)?requested:available.find(a=>requested && a.LANGUAGE===requested.LANGUAGE)||available.find(a=>a.DEFAULT==='YES')||available[0];
        if(selected){audio=readableUrl(selected.URI,masterBase).href;audioId=tracks[audioRenditions.indexOf(selected)].id;}
        tracks=tracks.filter((_,index)=>available.includes(audioRenditions[index]));
      }
      // Bound nested master chains and inspect the actual media playlist.
      for (let depth = 0; inspected.text.includes('#EXT-X-STREAM-INF:') && depth < 3; depth++) {
        const child = inspected.text.split(/\r?\n/).find((line) => line.trim() && !line.startsWith('#'));
        if (!child) throw new Error('The stream playlist has no playable rendition.');
        url = readableUrl(child.trim(), inspected.base).href;
        inspected = await playlist(url, operationSignal);
      }
      if (inspected.text.includes('#EXT-X-STREAM-INF:')) throw new Error('The stream playlist is nested too deeply.');
      isLive = !inspected.text.includes('#EXT-X-ENDLIST');
      kind = inspected.text.includes('#EXT-X-MAP:') ? 'hls-fmp4' : isLive ? 'hls-live-ts' : 'hls-vod-ts';
      if (/METHOD=AES-128(?:,|\s|$)/.test(inspected.text)) protection = 'hls-aes-128';
      if (/METHOD=SAMPLE-AES/.test(inspected.text)) throw new Error('This stream uses unsupported protected playback.');
      live?.close();
      live = kind === 'hls-live-ts' && !audio && ['xtream', 'm3u'].includes(item.providerType || '') && readableUrl(url).origin === location.origin
        ? LiveReader.open({ url, text: inspected.text, at: inspected.at, first: start?.segment }) : null;
      if (!live) start?.cancel();
      startPlaylist = { url, text: inspected.text, contentType: inspected.contentType, at: inspected.at };
    }
    if (p.type !== 'hls' && kind === 'direct-file') {
      // The engine opens the same file next, and again after each seek: keep its index (see kept-files.ts).
      if(!fileTracks){const file=audio || url;files.keep(file);if(p.opening)await files.open(file,operationSignal);const catalogue=await discoverAudioTracks(file,audio?'sound':'picture',operationSignal,files.fetch).finally(()=>files.settle(file)).catch(reason=>{operationSignal.throwIfAborted();if(reason instanceof AccessSessionExpiredError)throw reason;return {tracks:[],representationId:null};});fileTracks=playable(catalogue.tracks);representationId=catalogue.representationId || undefined;}
      tracks = fileTracks;
    } else if (!tracks.length) tracks = [{id:'default-audio',kind:'audio',codec:'aac',language:null,label:'Default audio',default:true,forced:false,selector:{kind:'endpoint',resourceId:audio?'sound':'picture'}}];
    if (p.type !== 'hls' && kind === 'dual-input') for (const file of [url, audio]) if (file) files.keepFragments(file);
    if (useDefaults && p.settings?.audioTrackId === undefined) audioId = preferredLanguageTrack(tracks, (playback.defaults || defaultPlayerPreferences).audioLanguage)?.id || audioId;
    const expiresAt = new Date(Date.now() + 12 * 3600000).toISOString();
    const endpoint = (raw: string, role: 'muxed' | 'video' | 'manifest' | 'audio', resourceId: string) => ({ resourceId, role, accessUrl: raw, route: readableUrl(raw).origin === location.origin ? 'secure-proxy' as const : 'direct' as const, mimeType: role === 'manifest' ? 'application/vnd.apple.mpegurl' : null, rangeSupported: kind !== 'continuous-ts' && kind !== 'growing-fmp4', expiresAt, ...(p.type!=='hls' && fileTracks?.some(t=>t.selector?.kind==='file-track' && t.selector.resourceId===resourceId) ? {representation:'mediabunny-track-number-per-type-v1' as const,representationId} : {}) });
    const picture = endpoint(url, p.type === 'hls' ? 'manifest' : audio ? 'video' : 'muxed', 'picture');
    return PlaybackSessionSchema.parse({
      id, resolutionId, generationId: crypto.randomUUID(), state: 'ready', route: picture.route, streamKind: kind, isLive, protection, createdAt: new Date().toISOString(), expiresAt,
      endpoints: [picture, ...(audio ? [endpoint(audio, 'audio', 'sound')] : [])], tracks, qualities, selectedAudioTrackId: tracks.some(t=>t.id===audioId)?audioId:tracks.find(t=>t.default)?.id || tracks[0]?.id || null,
      selectedQualityId: qualities.length ? qualityId : null,
      subtitles, restriction: null,
    });
  }
  const checkGeneration = (sessionId: string, generation?: string) => {
    if (sessionId !== current.id || generation !== current.generationId) throw new Error('This playback operation is out of date.');
  };
  current = await prepare(playback,selectedQuality,signal,selectedAudio,true);
  selectedAudio=current.selectedAudioTrackId || undefined;
  const services: PlayerEngineServices = {
    now: () => performance.now(),
    reportDiagnostic: async () => { /* Diagnostics are available through the engine snapshot; never log source credentials. */ },
    requestSelection: async (sessionId, selection, operationSignal) => {
      checkGeneration(sessionId, selection.expectedGenerationId);
      const audioId=selection.audioTrackId || current.selectedAudioTrackId || selectedAudio;
      const qualityId=selection.qualityId || current.selectedQualityId || 'auto';
      const replacement = await prepare(root,qualityId,operationSignal,audioId);
      operationSignal.throwIfAborted();
      checkGeneration(sessionId, selection.expectedGenerationId);
      selectedAudio=replacement.selectedAudioTrackId || undefined;
      current = replacement;
      return replacement;
    },
    requestRouteDemotion: async (sessionId, _reason, _operationSignal, generation) => {
      checkGeneration(sessionId,generation);
      throw new Error('This source does not support refreshing its playback route.');
    },
    requestCompatibility: async (sessionId, mode, reason, operationSignal, _seek, generation) => {
      checkGeneration(sessionId, generation);
      if (mode === 'audio-only' && !audioRemuxed && item.connectionId && item.type === 'live' && ['xtream','m3u'].includes(item.providerType || '')) {
        // The browser cannot decode this channel's audio (typically AC-3 only). Switch to the
        // server's audio conversion, releasing the current stream first so the provider's
        // connection allowance is not used twice.
        release();
        let replacement: Playback;
        try { replacement = await api<Playback>(playbackPath(item,{...root.settings,audioRemux:true,again:true}), undefined, undefined, operationSignal); }
        catch (error) {
          operationSignal.throwIfAborted();
          compatibilityFailure = `${reason}. ${error instanceof Error && error.message ? error.message : 'Audio conversion is unavailable for this channel.'}`;
          throw new TesPlaySourceError(compatibilityFailure);
        }
        replacement.settings = {...root.settings,audioRemux:true};
        const session = await prepare(replacement, 'auto', operationSignal);
        operationSignal.throwIfAborted();
        checkGeneration(sessionId, generation);
        audioRemuxed = true; root = replacement; current = session;
        return session;
      }
      if (mode === 'audio-only' && root.settings?.dolby && withoutDolby) {
        // The server sent the file as it is because its sound was to be decoded here, which turned out not
        // to be possible. The player asks for the title again.
        withoutDolby();
        return closing(operationSignal);
      }
      if (mode === 'full' && cannotShow?.(kindOfPicture || '')) return closing(operationSignal);
      if (mode === 'full') compatibilityFailure = `This browser cannot show the picture of this ${item.type === 'live' ? 'channel' : 'title'}${kindOfPicture ? ` (${kindOfPicture})` : ''}.`;
      else if (mode !== 'subtitle-extract') compatibilityFailure = `${reason}. ${mode === 'audio-only' ? 'Server audio conversion is available for live IPTV channels only.' : 'This source has no compatibility mode.'}`;
      throw new Error(compatibilityFailure || 'This source needs a supported codec.');
    },
  };
  const replaying = replayingFetch(() => startPlaylist, () => { startPlaylist = undefined; }, files.fetch);
  let converting = false, conversionWhole = false, channelBrokeOff = false;
  /** Fetches subtitles that come separately, once. */
  const readSubtitles = async (trackId: string) => {
    const file = subtitleFile(trackId);
    if (!file) return '';
    file.text ??= api<{ text: string }>(file.path, undefined, undefined, signal).then(answer => answer.text);
    // The server's explanation is about these, not about the video.
    try { return await file.text; } catch (reason) { file.text = undefined; clearMediaError(); throw reason; }
  };
  const fetchForEngine: typeof fetch = async (input, init) => {
    const separate = subtitleFiles.length && typeof input === 'string' && subtitleFiles.find(file => new URL(file.address, location.href).href === input);
    if (separate) return new Response(await readSubtitles(separate.id), { headers: { 'Content-Type': 'text/vtt' } });
    if (live?.answers(input, init)) return looking(await live.fetch(input, init));
    // A channel that comes as one long answer, converted for this screen, has no end: something broke it off then.
    if (current.isLive && current.streamKind === 'continuous-ts') { channelBrokeOff = false; return passing(looking(await replaying(input, init)), { over: () => { channelBrokeOff = true; } }); }
    if (playback.compatibility !== 'vod') return looking(await replaying(input, init));
    // After a failure the engine would read the whole conversion again, from its beginning.
    if (converting && elsewhere?.()) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    converting = true; conversionWhole = false;
    return readAhead(looking(await replaying(input, init)), signal, (from, signal) => tesPlayFetch(input, { credentials: 'same-origin', headers: { 'X-TesPlay-From': String(from) }, signal }), () => { conversionWhole = true; });
  };
  // A film that is played as it is may have no picture to begin with but its first. The engine waits while it is opened anew.
  const createPacketSink = ['movie', 'episode'].includes(item.type) && !playback.compatibility ? filmPictures(async seconds => { if (cannotShow?.(NO_BEGINNING, seconds)) await closing(signal); }) : undefined;
  return { session: current, services, fetch: fetchForEngine, readSubtitles, comesSeparately: (trackId: string | null) => !!subtitleFile(trackId), createInput: files.createInput, createPacketSink, readsAtOnce: files.readsAtOnce, get compatibilityFailure() { return compatibilityFailure; }, get conversionWhole() { return conversionWhole; }, get channelBrokeOff() { return channelBrokeOff; } };
}
