import { ALL_FORMATS, Input, UrlSource } from 'mediabunny';
import type { MediaTrack } from '@canvas-stream-player/contracts';
import { AccessSessionExpiredError, api, tesPlayFetch, youtubeId } from './api';
import type { MediaItem, Playback, PlaybackSettings, PlayerPreferences } from './types';
import { defaultPlayerPreferences } from './player-preferences';

/** The YouTube picture size chosen in the player, kept for later videos on this screen; null is automatic. */
export const YOUTUBE_HEIGHT_KEY = 'tesplay.youtubeHeight';
const YOUTUBE_HEIGHTS = [1080, 720, 480, 360, 240, 144];
export function readYouTubeHeight(): number | null {
  try { const value = Number(localStorage.getItem(YOUTUBE_HEIGHT_KEY)); return YOUTUBE_HEIGHTS.includes(value) ? value : null; } catch { return null; }
}
export function writeYouTubeHeight(height: number | null): void {
  try { if (height && YOUTUBE_HEIGHTS.includes(height)) localStorage.setItem(YOUTUBE_HEIGHT_KEY, String(height)); else localStorage.removeItem(YOUTUBE_HEIGHT_KEY); } catch { /* Private browsing: automatic. */ }
}
// A smaller YouTube size the player switched to on its own because Auto kept stalling: kept
// for later videos while this page is open, never saved, and cleared by any choice made in
// the player. `autoDefault` is the size Auto plays when nothing is reduced.
let youtubeAuto: { height: number | null; autoDefault: number | null } = { height: null, autoDefault: null };
export function writeYouTubeAutoHeight(height: number | null): void { youtubeAuto = { ...youtubeAuto, height }; }
export function youtubeAutoDefault(): number | null { return youtubeAuto.autoDefault; }
export function playbackPath(item: MediaItem, settings: PlaybackSettings & { youtubeHeight?: number | null } = {}) {
  const params = new URLSearchParams({connectionId:item.connectionId || '',itemId:item.id,kind:item.type});
  // Car mode also converts the audio, so it takes the place of audio conversion.
  if (settings.carMode) { params.set('compatibility','video'); params.set('carHeight',String(settings.carMode)); }
  // Where a converted IPTV movie or episode starts; ignored when the title plays directly.
  if (settings.vodStart !== undefined) params.set('start', String(Math.max(0, Math.floor(settings.vodStart))));
  else if (settings.audioRemux) params.set('compatibility','audio');
  // This browser decodes AC-3 and E-AC-3 sound itself (see dolby-decoder.ts): no need to convert a title for it.
  if (settings.dolby) params.set('sound','dolby');
  // A YouTube picture size chosen on this screen, served straight from YouTube.
  if (settings.youtubeHeight) params.set('height', String(settings.youtubeHeight));
  return `/playback?${params}`;
}
export async function resolvePlayback(item: MediaItem, settings: PlaybackSettings, signal: AbortSignal, defaults?: PlayerPreferences): Promise<Playback> {
  // Ask for the preferences alongside the stream rather than one round trip before it.
  const preferencesRequest = defaults ? Promise.resolve(defaults) : api<PlayerPreferences>('/player/preferences',undefined,undefined,signal).catch(() => { signal.throwIfAborted(); return defaultPlayerPreferences; });
  preferencesRequest.catch(() => {});
  const effective = { ...settings };
  let playback: Playback;
  const isYouTube = item.providerType === 'youtube' || !!(item.playbackUrl && youtubeId(item.playbackUrl));
  const chosenHeight = isYouTube ? readYouTubeHeight() : null;
  const reducedHeight = isYouTube && !chosenHeight ? youtubeAuto.height : null;
  const youtubeHeight = chosenHeight ?? reducedHeight;
  const sized = (path: string) => youtubeHeight ? `${path}${path.includes('?') ? '&' : '?'}height=${youtubeHeight}` : path;
  if (!item.playbackUrl) playback = await api<Playback>(playbackPath(item,{...effective,youtubeHeight}),undefined,undefined,signal);
  else {
    const id = youtubeId(item.playbackUrl);
    const resolver = id ? sized(`/youtube/resolve/${id}`) : item.playbackUrl.startsWith('/api/youtube/resolve/') ? sized(item.playbackUrl.slice(4)) : null;
    playback = resolver ? await api<Playback>(resolver,undefined,undefined,signal) : {url:item.playbackUrl,type:item.type==='audio'?'audio':/\.m3u8(?:[?#]|$)/i.test(item.playbackUrl)?'hls':'video',...(/\.ts(?:[?#]|$)/i.test(item.playbackUrl)?{streamKind:'continuous-ts' as const}:{})};
  }
  if (reducedHeight) playback = { ...playback, youtubeHeight: undefined, youtubeAutoHeight: reducedHeight };
  else if (isYouTube && !chosenHeight && playback.youtubePicture?.height) youtubeAuto = { ...youtubeAuto, autoDefault: playback.youtubePicture.height };
  return {...playback,settings:effective,defaults:await preferencesRequest};
}
const base64Url = (bytes:Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
async function representation(response:Response, proxied:boolean):Promise<string|null> {
  if(proxied) {const value=response.headers.get('x-csp-representation-id');return value && /^mr1_[A-Za-z0-9_-]{43}$/.test(value)?value:null;}
  const etag=response.headers.get('etag'),range=/^bytes \d+-\d+\/(\d+)$/.exec(response.headers.get('content-range')||'');
  const total=range?.[1] || response.headers.get('content-length');
  if(!etag || !/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag) || !total || !/^\d+$/.test(total) || !response.url)return null;
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`canvas-stream-player-media-representation-v1\0${response.url}\0${etag}\0${Number(total)}`));
  return `mr1_${base64Url(new Uint8Array(digest))}`;
}
/** Read container metadata, without creating decoders or starting playback. `fetchFn` can keep what is read (see kept-files.ts). */
export async function discoverAudioTracks(url: string, resourceId: string, signal: AbortSignal, fetchFn: typeof fetch = tesPlayFetch): Promise<{tracks:MediaTrack[];representationId:string|null}> {
  signal.throwIfAborted();
  const proxied=new URL(url,location.href).origin===location.origin;
  let representationId:string|null=null;
  const probe = new AbortController();
  let input: Input | undefined;
  let disposed = false, active = true, retries = 0;
  let rejectStopped!: (reason: unknown) => void;
  const stopped = new Promise<never>((_, reject) => { rejectStopped = reject; });
  const dispose = () => { if (input && !disposed) { disposed = true; input.dispose(); } };
  const stop = (reason: unknown) => {
    if (!active || probe.signal.aborted) return;
    probe.abort(reason);
    // Aborting fetch alone does not cancel Mediabunny's reads and retry loops.
    dispose();
    rejectStopped(reason);
  };
  const abort = () => stop(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  // Ten seconds with nothing arriving. The index of a long film can take longer than that on a
  // weak connection; playback needs those same bytes, so giving up on it would save nothing.
  const expire = () => stop(new DOMException('Audio track discovery timed out.', 'TimeoutError'));
  let deadline = setTimeout(expire, 10000);
  try {
    const source = new UrlSource(url,{
      fetchFn:async(resource,init)=>{
        const requestSignal=AbortSignal.any([probe.signal,...(init?.signal?[init.signal]:[])]);
        requestSignal.throwIfAborted();
        const response=await fetchFn(resource,{...init,signal:requestSignal});
        try {
          requestSignal.throwIfAborted();
          const observed=await representation(response,proxied);
          requestSignal.throwIfAborted();
          if(representationId && observed!==representationId){
            const reason=new Error('The file changed while reading its audio tracks.');
            stop(reason);
            throw reason;
          }
          representationId=observed;
          return response;
        } catch (reason) { void response.body?.cancel().catch(()=>undefined); throw reason; }
      },
      getRetryDelay:(_attempts,error)=>{
        if (probe.signal.aborted || error instanceof AccessSessionExpiredError || error instanceof DOMException && error.name==='AbortError' || retries>=2) return null;
        // Body-read resumes reset Mediabunny's attempt count, so bound the whole probe.
        return ++retries * 0.25;
      },
      handleUnhandledError:stop,
      requestInit:{credentials:proxied?'same-origin':'omit'},maxCacheSize:4*1024*1024,
    });
    source.on('read', () => { if (!active) return; clearTimeout(deadline); deadline = setTimeout(expire, 10000); });
    input = new Input({formats:ALL_FORMATS,source});
    const discover = async (sourceInput: Input) => {
      const tracks = await sourceInput.getAudioTracks();
      if(!representationId)return {tracks:[],representationId:null};
      const pinned=representationId;
      const catalogue=await Promise.all(tracks.slice(0,128).map(async (track,index) => {
        const [codec,format,language,name,disposition] = await Promise.all([track.getCodec(),track.getInternalCodecId(),track.getLanguageCode(),track.getName(),track.getDisposition()]);
        return {id:`file-audio-${track.number}`,kind:'audio' as const,codec:codec || (/truehd|mlp/i.test(String(format)) ? 'truehd' : 'unknown'),language:language==='und'?null:language,label:name || (language && language!=='und'?language:`Audio ${index+1}`),default:disposition.default,forced:false,selector:{kind:'file-track' as const,resourceId,trackKind:'audio' as const,trackNumber:track.number,representation:'mediabunny-track-number-per-type-v1' as const,representationId:pinned}};
      }));
      return {tracks:catalogue,representationId:pinned};
    };
    return await Promise.race([discover(input), stopped]);
  } catch (reason) { probe.signal.throwIfAborted(); throw reason; }
  finally {
    active = false;
    clearTimeout(deadline);
    signal.removeEventListener('abort', abort);
    dispose();
  }
}
