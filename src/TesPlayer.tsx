import { remotePlayback, type RemotePlayback } from './remote-state';
import {playbackBufferLimits} from './playback-buffer-limits';
import { api, arrival, clearMediaError, errorMessage, recentMediaError } from './api';
import { isRecording } from './catchup';
import { ClosedCaptions, SkipTen } from "./PlayerIcons";
import type { ProgramNow } from "./useProgramNow";
import { clockTime } from "./live-guide";
import LiveIndicator from "./LiveIndicator";
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import PlaybackStats from './PlaybackStats';
import { carModeChannel, carModeChosenByViewer, HALF_FRAME_RATE_KEY, needsCarMode, PLAYBACK_STATS_KEY, readDevicePreference, writeCarModeOverride, writeDevicePreference, type CarModeHeight } from './device-preferences';
import { readYouTubeHeight, writeYouTubeAutoHeight, writeYouTubeHeight, youtubeAutoDefault } from './playback-selection';
import { FORMAT_NAMES, readYouTubeFormat, refuseYouTubeFormat, writeYouTubeFormat, youtubeFormats, type YouTubeFormat } from './youtube-formats';
import { playerViewChanged } from './player-view';
import { createPlaybackHealth, cutOff, largerSize, smallerSize, type HealthVerdict } from './playback-health';
import { conversionEnd, mayFollow } from './conversion-end';
import { followSponsors, type SponsorPart } from './sponsor-parts';
import { LoaderCircle, Radio, ChevronRight, ChevronLeft, Languages, Pause, Play, Settings, SkipBack, SkipForward, Volume2, VolumeX } from 'lucide-react';
import { createTesPlayerEngine, probeMediaCapabilities } from '@canvas-stream-player/player';
import { DEFAULT_PLAYER_POLICY } from '@canvas-stream-player/contracts';
import type { PlayerEngine, PlayerSnapshot, PlayerCommand } from '@canvas-stream-player/contracts';
import { itemKey, type MediaItem, type Playback, type PlayerPreferences, type YouTubeQuality } from './types';
import { defaultPlayerPreferences, preferredSubtitleTrack } from './player-preferences';
import { createTesPlayAdapter, TesPlaySourceError } from './tesplayer-adapter';
import { captionChannel, captionRows, captionsToSwitchOn, readCaptionChannel, subtitleLabel, writeCaptionChannel } from './closed-captions';
import { registerAacMainRelabelDecoder } from './aac-main-decoder';
import { pictureDecoders } from './picture-decoder';
import { isIPhone } from './phone-device';
import { createWebGlPicture } from './webgl-picture';
import { cannotBegin } from './film-beginnings';
import { ENGINE_READS, NO_BEGINNING } from './ts-picture';
import { decodesDolby, loadDolbyDecoder, playDolby, refuseDolby, registerDolbyDecoder } from './dolby-decoder';

const time = (seconds: number) => {
  const whole = Math.floor(Math.max(0, seconds));
  return whole >= 3600 ? `${Math.floor(whole / 3600)}:${String(Math.floor(whole / 60) % 60).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}` : `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
};
const INITIAL_MESSAGE = 'Press play to begin';
/** A picture that stands still for this long while playing is explained. */
const STARVED_MS = 2000;
/**
 * What this browser can decode. Finding out asks the browser about ten codecs one after another
 * and opens a graphics and a sound context, so it is done once per page, not for every title or
 * channel change. A probe that failed is tried again next time.
 */
let capabilityProbe: ReturnType<typeof probeMediaCapabilities> | undefined;
function browserCapabilities() {
  if (!capabilityProbe) {
    const probe = probeMediaCapabilities();
    capabilityProbe = probe;
    probe.catch(() => { if (capabilityProbe === probe) capabilityProbe = undefined; });
  }
  return capabilityProbe;
}
type Notice = { text: string; until: number; /** What it is about, for that to take it away again. */ about?: 'subtitles'; action?: { label: string; run: () => void } };
// What the player last changed on its own, shown for a few seconds after the stream reopens.
let adaptNotice: Notice & { item: string } | null = null;
// Automatic YouTube sizes go no smaller than this.
const SMALLEST_AUTO_HEIGHT = 360;
/** 1080p60, 720p, 480p… */
const sizeLabel = (size: Pick<YouTubeQuality, 'fps'> & { height: number | null }) => `${size.height}p${size.fps > 31 ? '60' : ''}`;
/**
 * What stays with a title that is opened again, by itself or because a converted film was jumped in: the
 * sound and subtitles as the viewer set them, where a conversion of it ended (see conversion-end.ts), and the paid
 * parts of a YouTube video, with what the viewer wanted of them (see sponsor-parts.ts).
 */
export type Kept = { item: string; volume: number; muted: boolean; audioTrackId: string | null; endedAt: number | null; /** Absent until the viewer chooses, null for none. */ subtitleTrackId?: string | null; sponsors?: ReturnType<typeof followSponsors> | null };
export default function TesPlayer({ playback, item, resume, kept, skipSponsors = false, fullscreen = false, immersive = false, onFullscreen, onRetry, onVodSeek, getAudioContext, autoStart, onProgress, onEnded, onPlaying, onError, onRemoteState, previous, next, onNavigate, program = null, remoteOnly = false }: {
  playback: Playback; item: MediaItem; resume: number; kept: RefObject<Kept | null>; skipSponsors?: boolean; onRetry:(again?:boolean)=>void;
  /** Full screen belongs to the page around the player; `immersive` is the page's own, for browsers without it. */
  fullscreen?: boolean; immersive?: boolean; onFullscreen: () => void;
  /** Restart a converted movie or episode at this position in the title. */
  onVodSeek?:(seconds:number,again?:boolean)=>void;
  getAudioContext: () => AudioContext | undefined; autoStart: boolean;
  onRemoteState?: (state:RemotePlayback)=>void;
  remoteOnly?: boolean;
  previous?:MediaItem; next?:MediaItem; onNavigate?:(item:MediaItem)=>void;
  /** What is on the channel that plays, where its guide says so. */
  program?: ProgramNow | null;
  onProgress: (seconds: number, duration: number, state?:"playing"|"paused"|"stopped") => void; onEnded: () => void; onPlaying: () => void; /** `broke`: the connection broke before the first picture. The page answers whether it opens the title again already. */ onError: (message: string, taken?: boolean, broke?: boolean) => boolean | void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const engine = useRef<PlayerEngine | null>(null);
  const [snapshot, setSnapshot] = useState<PlayerSnapshot | null>(null);
  // A converted IPTV movie or episode, or what a channel showed earlier, arrives as a
  // stream that begins at startSeconds. Show, save and seek on the title's own timeline;
  // seeking restarts the stream at the new position.
  const vod = playback.compatibility === 'vod';
  const vodOffset = vod ? playback.startSeconds || 0 : 0;
  const vodDuration = vod ? playback.durationSeconds ?? null : null;
  const timeline = (state: PlayerSnapshot): PlayerSnapshot => vod ? { ...state, positionSeconds: vodOffset + state.positionSeconds, durationSeconds: vodDuration, seekableStartSeconds: 0, seekableEndSeconds: vodDuration, isLive: false } : state;
  const view = snapshot ? timeline(snapshot) : null;
  // `snapshot` is what is drawn; `latest` is the engine's newest state, which most of the time
  // differs in its position only and is not worth drawing (see player-view.ts).
  const latest = useRef<PlayerSnapshot | null>(null), drawn = useRef<PlayerSnapshot | null>(null);
  const draw = (state: PlayerSnapshot | null) => { drawn.current = state; setSnapshot(state); };
  const seekBarShown = useRef(true);
  const now = () => latest.current ? timeline(latest.current) : null;
  const range = (state: PlayerSnapshot | null) => ({ start: state?.seekableStartSeconds ?? 0, end: state?.seekableEndSeconds ?? state?.durationSeconds ?? 0, position: state?.positionSeconds ?? 0 });
  const vodSeek = useRef(onVodSeek); vodSeek.current = onVodSeek;
  // Per-device settings: a car screen and a phone can differ.
  const [showStats, setShowStats] = useState(() => readDevicePreference(PLAYBACK_STATS_KEY));
  const [halfFrameRate, setHalfFrameRate] = useState(() => readDevicePreference(HALF_FRAME_RATE_KEY));
  // Live car mode, or a movie or episode converted to a car mode size.
  const carModeHeight: CarModeHeight | null = playback.compatibility === 'video' || ((playback.compatibility === 'vod' || playback.carModeDirect) && playback.carModeHeight) ? (playback.carModeHeight === 480 ? 480 : 720) : null;
  /** What a channel showed earlier. Of its picture and sound the same is known as of the channel's. */
  const recorded = isRecording(item);
  // Live channels restart at the live edge; anything else carries on from where it is.
  const chooseCarMode = (height: CarModeHeight | null) => { if (height === carModeHeight) return; writeCarModeOverride(carModeChannel(item), height ?? 'off'); setQualityMenu(false); if (item.type === 'live') freshRetry.current(); else vodSeek.current?.(range(now()).position); };
  // YouTube picture sizes, served straight from YouTube: the choice is kept on this screen for
  // later videos, and this one reopens at the same place (a live broadcast at its live edge).
  const youtubeSizes = playback.provider === 'youtube' ? playback.youtubeQualities || [] : [];
  const chooseYouTubeHeight = (height: number | null) => { if (height === (playback.youtubeHeight ?? null) && !(height === null && playback.youtubeAutoHeight)) return; writeYouTubeAutoHeight(null); writeYouTubeHeight(height); setQualityMenu(false); freshRetry.current(); };
  // What YouTube sends the picture in: H.264, or what else this browser decodes (see youtube-formats.ts).
  const youtubeFormat = playback.provider === 'youtube' && !playback.isLive ? playback.youtubePicture?.codec : undefined;
  const [formats, setFormats] = useState<YouTubeFormat[]>([]);
  useEffect(() => { if (!youtubeFormat) return; let current = true; void youtubeFormats().then(({ plays }) => { if (current) setFormats(plays); }); return () => { current = false; }; }, [youtubeFormat]);
  const chooseYouTubeFormat = (format: YouTubeFormat | null) => { if (format && format === readYouTubeFormat() && format === youtubeFormat) return; writeYouTubeFormat(format); setQualityMenu(false); freshRetry.current(); };
  /** A video that does not play well in VP9 or AV1 goes on in H.264 where it is, and so do the next ones. */
  const withoutFormat = (why: string) => {
    if (!youtubeFormat || youtubeFormat === 'h264') return false;
    refuseYouTubeFormat(youtubeFormat);
    reopen(`Switched to H.264: ${why} ${FORMAT_NAMES[youtubeFormat]}`);
    return true;
  };
  // The engine takes the frame rate when it is made, and a media link belongs to one engine: this title opens again as well.
  const chooseHalfFrameRate = () => { const value = !halfFrameRate; writeDevicePreference(HALF_FRAME_RATE_KEY, value); setHalfFrameRate(value); setSettings(false); if (isLive) freshRetry.current(); else vodSeek.current?.(range(now()).position); };
  // A stream that keeps stalling or dropping frames moves to a lighter one on its own: a smaller
  // YouTube size on Auto, or car mode for a live channel. Choices made in the player are kept.
  const [notice, setNotice] = useState<Notice | null>(() => adaptNotice?.item === itemKey(item) && adaptNotice.until > Date.now() ? adaptNotice : null);
  useEffect(() => { if (!notice || notice.until === Infinity) return; const timer = setTimeout(() => setNotice(null), Math.max(1000, notice.until - Date.now())); return () => clearTimeout(timer); }, [notice]);
  /** Opens this title again, a film at `seconds`, and says there why. */
  const reopen = (text: string, seconds?: number) => { adaptNotice = { item: itemKey(item), text, until: Date.now() + 6000 }; if (seconds === undefined) freshRetry.current(true); else vodSeek.current?.(seconds, true); };
  const adapt = useRef<(verdict: HealthVerdict, dropping: boolean) => void>(() => undefined);
  adapt.current = (verdict, dropping) => {
    if (!verdict) return;
    if (playback.provider === 'youtube') {
      // Pictures dropped for want of time: the format is the first thing to change, at the same size.
      if (verdict === 'step-down' && dropping && !readYouTubeFormat() && withoutFormat('this screen was too slow for')) return;
      if (readYouTubeHeight() !== null || !youtubeSizes.length) return;
      const current = playback.youtubePicture?.height ?? null;
      if (verdict === 'step-down') {
        const next = smallerSize(youtubeSizes.filter(size => size.height >= SMALLEST_AUTO_HEIGHT), current);
        if (next) { writeYouTubeAutoHeight(next); reopen(`Switched to ${next}p to keep playing smoothly`); }
      } else if (playback.youtubeAutoHeight) {
        const next = largerSize(youtubeSizes, current), full = youtubeAutoDefault();
        writeYouTubeAutoHeight(next && (!full || next < full) ? next : null);
        reopen(next && (!full || next < full) ? `Back up to ${next}p` : 'Back to Auto quality');
      }
      return;
    }
    if (item.type !== 'live' && !recorded || !playback.carMode || verdict !== 'step-down') return;
    const channel = carModeChannel(item);
    if (carModeChosenByViewer(channel) || carModeHeight === 480) return;
    const next: CarModeHeight = carModeHeight === 720 ? 480 : 720;
    writeCarModeOverride(channel, next, true);
    const what = recorded ? 'program' : 'channel';
    reopen(carModeHeight ? `Car mode ${next}p to keep this ${what} smooth` : `Car mode on to keep this ${what} smooth`, recorded ? range(now()).position : undefined);
  };
  const getEngineSnapshot = useCallback(() => engine.current?.getSnapshot() ?? null, []);
  const pictures = useRef<ReturnType<typeof pictureDecoders> | null>(null);
  const deviceRefuses = useCallback(() => !!pictures.current?.software, []);
  const [message, setMessage] = useState(INITIAL_MESSAGE);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  /** Playing, but the picture stands still because nothing more has arrived. */
  const [starved, setStarved] = useState(false);
  const retries=useRef(0), lastPosition=useRef(resume),lastDuration=useRef(0);
  const freshRetry=useRef(onRetry);freshRetry.current=onRetry;
  const [subtitleMenu,setSubtitleMenu]=useState(false),[audioMenu,setAudioMenu]=useState(false);
  const subtitlePreferences=useRef<PlayerPreferences>(defaultPlayerPreferences);
  // Closed captions are switched on by themselves when subtitles are on, until the viewer picks something in the menu.
  const subtitlesChosen=useRef(false);
  // What was picked for this title, by menu or phone: a track, or null for none.
  const picked=useRef(kept.current?.item===itemKey(item)?kept.current.subtitleTrackId:undefined);
  const subtitleTurn=useRef(0);
  /**
   * Shows a subtitle track, or none. One that comes separately is fetched first, beside the video: that plays on
   * meanwhile, and also when the subtitles cannot be had.
   */
  const showSubtitles=async(trackId:string|null)=>{
    const turn=++subtitleTurn.current,adapter=adapterRef.current,player=engine.current;
    setNotice(shown=>shown?.about==='subtitles'?null:shown);
    try{
      if(trackId&&adapter?.comesSeparately(trackId))await adapter.readSubtitles(trackId);
      if(turn!==subtitleTurn.current||player!==engine.current)return false;
      await player?.dispatch({type:'select-subtitle-track',trackId});
      return true;
    }catch(reason){
      if(turn!==subtitleTurn.current||player!==engine.current)return false;
      // The video jumped meanwhile, and shows them from there.
      if((reason as {code?:string})?.code==='STALE_OPERATION')return true;
      if(trackId&&adapter?.comesSeparately(trackId))setNotice({text:errorMessage(reason),until:Date.now()+6000,about:'subtitles'});else error(reason);
      return false;
    }
  };
  const sponsors=useRef(kept.current?.item===itemKey(item)?kept.current.sponsors??null:null);
  // Asked for beside the video, which waits for nothing. Without an answer it plays whole.
  useEffect(()=>{
    if(!skipSponsors||!playback.youtubeId||playback.isLive||sponsors.current)return;
    const controller=new AbortController();let timer=0,tries=3;
    const ask=()=>void api<{parts:SponsorPart[]}>(`/youtube/sponsors/${playback.youtubeId}`,undefined,undefined,controller.signal).then(({parts})=>{sponsors.current=followSponsors(parts);},()=>{if(--tries&&!controller.signal.aborted)timer=window.setTimeout(ask,30_000);});
    ask();
    return()=>{controller.abort();window.clearTimeout(timer);};
  },[playback,skipSponsors]);
  /** Goes past a paid part that the video has come to, unless the viewer went back into it; either can be undone. */
  const meetSponsor=(state:PlayerSnapshot)=>{
    const met=sponsors.current?.(state.positionSeconds,state.durationSeconds),player=engine.current;
    if(!met||!player)return;
    const jump=async(seconds:number)=>{
      if(player!==engine.current)return;
      // The engine plays on after a jump if it was playing. After the end of the video it has to be told.
      const over=player.getSnapshot().phase==='ended';
      try{await player.dispatch({type:'seek',positionSeconds:seconds});if(over)await player.dispatch({type:'play'});}catch(reason){error(reason);}
    };
    // The last second is played, so that the video ends as it always does.
    const past=()=>void jump(Math.min(met.end,Math.max(met.start,(state.seekableEndSeconds??state.durationSeconds??Infinity)-1)));
    if(met.back){if(!remoteOnly)setNotice({text:'This part is a sponsor',until:Date.now()+6000,action:{label:'Skip it',run:past}});return;}
    const from=Math.max(met.start,state.positionSeconds);
    // The engine is telling where it is: it is not interrupted in that.
    window.setTimeout(()=>{
      if(player!==engine.current||player.getSnapshot().phase!=='playing')return;
      past();
      setNotice({text:'Skipped a sponsor',until:Date.now()+6000,...(remoteOnly?{}:{action:{label:'Go back',run:()=>void jump(from)}})});
    });
  };
  const [scrub, setScrub] = useState<number | null>(null);
  const surface=useRef<HTMLDivElement>(null);
  const controls=useRef<HTMLDivElement>(null);
  useEffect(() => {
    const bar = controls.current, player = surface.current;
    if (!bar || !player) return;
    // Reserve the actual toolbar height, including wrapped controls.
    const measure = () => player.style.setProperty('--player-controls-height', `${bar.getBoundingClientRect().height}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [remoteOnly]);
  const [settings,setSettings]=useState(false),[qualityMenu,setQualityMenu]=useState(false);
  const [controlsVisible,setControlsVisible]=useState(true),[seekFeedback,setSeekFeedback]=useState<{side:'left'|'right';seconds:number;key:number}|null>(null);
  const hideTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),tapTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),feedbackTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),lastTap=useRef<{time:number;side:string}>({time:0,side:''}),lastTouchSeek=useRef(0);
  const reveal=()=>{if(!seekBarShown.current&&latest.current)draw(latest.current);setControlsVisible(true);clearTimeout(hideTimer.current);hideTimer.current=setTimeout(()=>setControlsVisible(false),2500);};
  // The keys work from the start, unless a button is in use already.
  useEffect(()=>{if(!remoteOnly&&(!document.activeElement||document.activeElement.matches('body,dialog')))surface.current?.focus({preventScroll:true});},[remoteOnly]);
  // The title above the picture is the page's own, and in full screen comes and goes with the controls: using it keeps them.
  const revealed=useRef(reveal);revealed.current=reveal;
  useEffect(()=>{
    const header=surface.current?.closest('.player-shell')?.querySelector('.player-header'),used=()=>revealed.current();
    if(!header||remoteOnly)return;
    header.addEventListener('pointermove',used);header.addEventListener('focusin',used);
    return()=>{header.removeEventListener('pointermove',used);header.removeEventListener('focusin',used);};
  },[remoteOnly]);
  useEffect(()=>()=>{clearTimeout(hideTimer.current);clearTimeout(feedbackTimer.current);},[]);
  useEffect(()=>{registerAacMainRelabelDecoder();registerDolbyDecoder();},[]);
  useEffect(()=>{if(snapshot?.phase==='playing')reveal();},[snapshot?.phase]);
  const toggleFullscreen=()=>{if(remoteOnly)return;onFullscreen();reveal();};
  useEffect(()=>{const remote=(e:Event)=>{if((e as CustomEvent).detail.command==='fullscreen')toggleFullscreen();};window.addEventListener('aperture:remote',remote);return()=>window.removeEventListener('aperture:remote',remote);},[onFullscreen,remoteOnly]);
  const remoteReporter = useRef(onRemoteState); remoteReporter.current = onRemoteState;
  const reportRemote = useRef(() => {});
  reportRemote.current = () => { const state=remotePlayback(now(), remoteOnly || fullscreen, remoteOnly);remoteReporter.current?.(failed?{...state,phase:"error"}:state); };
  useEffect(()=>reportRemote.current(),[snapshot,fullscreen,remoteOnly,failed]);
  useEffect(()=>{
    const remote=(event:Event)=>{
      if ((event as CustomEvent).detail.command !== 'captions') return;
      const state=engine.current?.getSnapshot();
      if (state?.subtitleTracks.length) {
        const trackId=state.selectedSubtitleTrackId ? null : (preferredSubtitleTrack(state.subtitleTracks,{...subtitlePreferences.current,subtitlesEnabled:true}) || state.subtitleTracks[0]).id;
        picked.current=trackId;void showSubtitles(trackId);
      }
    };
    window.addEventListener('aperture:remote',remote);
    return ()=>window.removeEventListener('aperture:remote',remote);
  },[]);
  const playing = useRef(onPlaying); playing.current = onPlaying;
  const progress = useRef(onProgress), ended = useRef(onEnded), reportError = useRef(onError);
  progress.current = onProgress; ended.current = onEnded; reportError.current = onError;
  const setupQueue = useRef<Promise<void>>(Promise.resolve());
  const options = useRef({ resume, item });
  options.current = { resume, item };
  const adapterRef = useRef<Awaited<ReturnType<typeof createTesPlayAdapter>> | null>(null);
  const error = (reason: unknown) => {
    const typed = reason as { code?: string };
    const unavailable = reason instanceof Error && reason.message === 'Canvas playback is unavailable.';
    if (typed?.code === 'STALE_OPERATION' || (reason instanceof DOMException && reason.name === 'AbortError')) return;
    // Engine errors are already sanitized. Avoid showing raw fetch URLs or credentials.
    console.warn('[TesPlayer] playback error', typed?.code ?? '', reason instanceof Error ? reason.message : reason, (reason as { safeCause?: string })?.safeCause ?? '');
    // A codec the browser cannot decode surfaces as an exhausted recovery; name the real cause instead.
    const unsupported = adapterRef.current?.compatibilityFailure;
    // Name what the server said about the failed stream (car mode, a provider refusal), not just the code.
    const said = recentMediaError(), told = said?.taken || ['DEMUX_FAILED','NETWORK_TIMEOUT','NETWORK_FAILED','RECOVERY_EXHAUSTED'].includes(typed?.code || '') ? said : null;
    const text = told ? `${told.message.replace(/\.?$/, '.')}${told.taken ? '' : playback.compatibility === 'video' ? ' Try again, or play the native stream.' : ' Reopen this title or try another stream.'}`
      : reason instanceof TesPlaySourceError ? reason.message : unavailable ? 'This browser does not support TesPlayer canvas playback. Use an updated browser with WebCodecs enabled.' : unsupported && ['RECOVERY_EXHAUSTED','DEMUX_FAILED','DECODE_FAILED'].includes(typed?.code || '') ? `${unsupported} Try another ${item.type === 'live' ? 'channel' : 'title'}.` : typed?.code ? `Playback could not continue (${typed.code}${reason instanceof Error && reason.message ? `: ${reason.message}` : ''}). Reopen this title or try another stream.` : 'This source could not play. Check its connection and browser codec support, then try again.';
    if (!told && (typed?.code === 'DECODE_FAILED' || pictures.current?.failed) && withoutFormat('this browser could not play')) return;
    // The connection broke in the first moments of a channel: what came of it cannot be continued, and the page opens it again.
    const broke = reason instanceof TesPlaySourceError ? reason.broke : !said && !unsupported && typed?.code === 'DEMUX_FAILED' && !latest.current?.diagnostics.renderedFrames;
    if (reportError.current(text, told?.taken, broke)) return;
    setMessage(text); setFailed(true); setBusy(false);
  };
  useEffect(() => {
    const controller = new AbortController();
    let active: PlayerEngine | null = null;
    let unsubscribe = () => {};
    let didPlay = false, loaded = false;
    let didComplete = false;
    let lastSavedPhase = '';
    adapterRef.current = null;
    const decoders = pictures.current = pictureDecoders();
    // What the server said of the stream before does not hold for this one.
    clearMediaError();
    latest.current = null; draw(null); setBusy(true); setFailed(false); setMessage('Getting your stream ready');
    const save = (completed = false, stopped = false) => {
      if (!active || !didPlay || didComplete) return;
      const state = timeline(active.getSnapshot());
      if (!completed && !stopped && !['playing','paused','stalled'].includes(state.phase)) return;
      const duration = state.durationSeconds || 0;
      progress.current(completed && duration ? duration : state.positionSeconds, duration, completed||stopped?'stopped':state.phase==='ended'||state.phase==='error'?'stopped':state.phase==='paused'?'paused':'playing');
      if (completed) didComplete = true;
    };
    // A channel with nothing on it may take a while to say so (see server/silent-channel.js).
    const quiet = window.setTimeout(() => { if (!adapterRef.current && !controller.signal.aborted && options.current.item.type === 'live') setMessage(options.current.item.providerType === 'camera' ? 'Nothing has come from this camera yet.' : 'Nothing has come from this channel yet. It may be off the air.'); }, 8000);
    const resumeAt = options.current.resume;
    let captionsWanted = false, captionsSeenAt: number | undefined;
    const subtitleTurnBefore = subtitleTurn.current;
    // Dolby sound that cannot be decoded here after all: the title opens again where it is, converted by the server as it always was.
    const withoutDolby = () => {
      if (controller.signal.aborted) return;
      // A decoder that could not be loaded says nothing about this title: every title rests for a while then.
      if (decodesDolby(options.current.item)) refuseDolby(options.current.item);
      // The server converts the sound of what was recorded with the picture, or not at all.
      const channel = carModeChannel(options.current.item);
      if (recorded && playback.carMode && !carModeHeight && !carModeChosenByViewer(channel)) writeCarModeOverride(channel, 720, true);
      if (options.current.item.type === 'live') freshRetry.current(true);
      else vodSeek.current?.(didPlay && active ? timeline(active.getSnapshot()).positionSeconds : resumeAt, true);
    };
    if (kept.current?.item !== itemKey(options.current.item)) kept.current = null;
    const before = kept.current;
    // Where this conversion was asked for. A picture that is passed through begins at a keyframe before that.
    const asked = Math.max(vodOffset, resumeAt);
    // Goes on with a new conversion from the place on screen, unless this one has hardly begun: one that
    // keeps failing there would be followed by another without end. After a pause it is the viewer who asks.
    let rested = false;
    const elsewhere = () => {
      const at = active ? timeline(active.getSnapshot()).positionSeconds : 0;
      if (!vodSeek.current || !rested && !mayFollow({ at, from: asked })) return false;
      vodSeek.current(at, !rested);
      return true;
    };
    // A film that this browser cannot begin at this place goes on from there converted, if there is a transcoder.
    const cannotBeginHere = (seconds: number) => {
      if (playback.carMode && vodSeek.current && cannotBegin(options.current.item, seconds)) {
        reopen('This film cannot be joined here as it is, so it goes on converted', seconds);
        return true;
      }
      setNotice({ text: 'This film can only be joined at its beginning. Finding the picture for this place may take very long.', until: Date.now() + 60_000 });
      return false;
    };
    // A channel with a picture this browser has no decoder for, or cannot begin with, is opened again, converted, unless somebody has chosen the native stream.
    const cannotShow = (kind: string, seconds = asked) => {
      const { item } = options.current, channel = carModeChannel(item), none = kind === NO_BEGINNING;
      if (controller.signal.aborted) return true;
      if (!none && withoutFormat('this browser cannot play')) return true;
      if (item.type !== 'live' && !recorded) return none && cannotBeginHere(seconds);
      if (playback.carMode && !carModeHeight && !carModeChosenByViewer(channel)) {
        needsCarMode(channel);
        reopen(`This browser cannot ${none ? 'begin with the pictures of this channel, so it' : `show ${kind ? `${kind} pictures` : 'this picture'}, so the channel`} is converted to 720p`, recorded ? seconds : undefined);
        return true;
      }
      // What the engine cannot show it reports itself. What it does not know it leaves out, and plays the sound.
      if (none) setNotice({ text: 'This browser cannot begin with the pictures that this channel sends.', until: Infinity });
      else if (kind && !ENGINE_READS.includes(kind)) setNotice({ text: `Only the sound of this channel plays. This browser cannot show its picture (${kind}).`, until: Infinity });
      return false;
    };
    const dolbyDone = playDolby(options.current.item, withoutDolby);
    const task = setupQueue.current.then(async () => {
      if (controller.signal.aborted) return;
      try {
        const dolby = decodesDolby(options.current.item);
        // The stream is looked up (a round trip to the server or more) while this browser's decoders are probed, not after.
        const adapterReady = createTesPlayAdapter(before?.audioTrackId ? { ...playback, settings: { ...playback.settings, audioTrackId: before.audioTrackId } } : playback, options.current.item, controller.signal, { dolby, withoutDolby, elsewhere, cannotShow });
        adapterReady.catch(() => { /* Reported below, after the checks that come first. */ });
        const [capabilities,preferences] = await Promise.all([browserCapabilities(),playback.defaults || api<PlayerPreferences>('/player/preferences',undefined,undefined,controller.signal).catch(()=>subtitlePreferences.current)]);
        subtitlePreferences.current=preferences;
        captionsWanted = preferences.subtitlesEnabled && playback.settings?.subtitleTrackId !== 'off' && picked.current !== null;
        if (controller.signal.aborted) return;
        if (!capabilities.canvas2d || (playback.type !== 'audio' && !capabilities.webCodecs.videoDecoder)) throw new Error('Canvas playback is unavailable.');
        const adapter = await adapterReady;
        adapterRef.current = adapter;
        if (controller.signal.aborted || !canvas.current) return;
        // The decoder gets ready while the engine opens the file.
        if (dolby && ['ac3', 'eac3'].includes(adapter.session.tracks.find(track => track.id === adapter.session.selectedAudioTrackId)?.codec || '')) void loadDolbyDecoder();
        const audioContext = getAudioContext();
        // Once what was read ahead has been played, and somebody else has the stream, the engine need not try again and again.
        let gone = false;
        const taken = () => {
          if (gone || controller.signal.aborted || !recentMediaError(5000)?.taken || !['loading', 'seeking', 'stalled'].includes(active?.getSnapshot().phase || '')) return;
          gone = true; error(new Error('Somebody else has the stream.'));
        };
        const read: typeof fetch = async (input, init) => { const response = await adapter.fetch(input, init); if (response.status === 409) taken(); return response; };
        active = createTesPlayerEngine({ canvas: canvas.current, capabilities, services: adapter.services, audioContext, dependencies: { fetch: read, createVideoDecoder: decoders.create, ...(isIPhone(navigator.userAgent) ? { createRenderer: createWebGlPicture } : {}), createInput: adapter.createInput, createPacketSink: adapter.createPacketSink, readsAtOnce: adapter.readsAtOnce, decodesAudio: async config => ['ac-3', 'ec-3'].includes(config.codec) && decodesDolby(options.current.item) && loadDolbyDecoder() },
          policy: { ...DEFAULT_PLAYER_POLICY, ...playbackBufferLimits(navigator.userAgent, adapter.session.streamKind === 'continuous-ts'), halfFrameRate, directProbeTimeoutMs: 10000, progressTimeoutMs: 30000, softStallMs: 30000, hardStallMs: 90000, startupTimeoutMs: { direct: 30000, provider: 60000, compatibility: 120000 } },
        });
        engine.current = active;
        unsubscribe = active.subscribe((event) => {
          if (controller.signal.aborted) return;
          if (event.type === 'state') {
            taken();
            const state = event.snapshot;
            latest.current = state;
            if (!drawn.current || playerViewChanged(timeline(drawn.current), timeline(state), seekBarShown.current)) draw(state);
            else reportRemote.current();
            if (captionsWanted && !subtitlesChosen.current && !state.selectedSubtitleTrackId && state.subtitleTracks.some(track => captionChannel(track.id))) {
              captionsSeenAt ??= performance.now();
              const trackId = captionsToSwitchOn({ enabled: true, selectedId: null, tracks: state.subtitleTracks, preferred: readCaptionChannel(), waitedMs: performance.now() - captionsSeenAt });
              if (trackId) { captionsWanted = false; void active?.dispatch({ type: 'select-subtitle-track', trackId }).catch(() => {}); }
            }
            if(state.phase==='playing'||state.phase==='paused'){const shown=timeline(state);lastPosition.current=shown.positionSeconds;lastDuration.current=shown.durationSeconds||lastDuration.current;}
            if(state.phase==='error')return;
            setBusy(['loading', 'seeking', 'stalled'].includes(state.phase));
            if (state.phase === 'playing' && loaded && sponsors.current) meetSponsor(state);
            if (state.phase === 'playing') { didPlay = true; setFailed(false); if (lastSavedPhase !== 'playing') {didComplete=false;playing.current();save();} reportError.current(''); }
            if (state.phase === 'playing' || state.phase === 'paused') {
              rested = state.phase === 'paused';
              kept.current = { item: itemKey(options.current.item), volume: state.volume, muted: state.muted, audioTrackId: state.selectedAudioTrackId, endedAt: kept.current?.endedAt ?? null, subtitleTrackId: picked.current, sponsors: sponsors.current };
            }
            if (state.phase === 'paused' && lastSavedPhase !== 'paused') save();
            lastSavedPhase = state.phase;
            setMessage(state.phase === 'stalled' ? 'Reconnecting to your stream' : state.phase === 'seeking' ? 'Finding your place' : state.phase === 'loading' ? 'Getting your stream ready' : state.phase === 'ended' ? 'Finished' : state.phase === 'paused' ? 'Paused' : INITIAL_MESSAGE);
          }
          if (event.type === 'error') error(event.error);
          if (event.type === 'ended') {
            const at = timeline(active!.getSnapshot()).positionSeconds, whole = adapter.conversionWhole;
            const end = vod ? conversionEnd({ at, from: asked, duration: vodDuration, whole, endedAt: kept.current?.endedAt ?? null }) : 'over';
            if (whole && kept.current) kept.current.endedAt = at;
            if (end === 'over') { save(true); ended.current(); }
            else if (end === 'go-on') vodSeek.current?.(at, true);
            else error(new TesPlaySourceError('This title stopped before its end. Check the connection, then try again.'));
          }
          if (event.type === 'audio-unlock-required') { setMessage('Press play to enable sound'); setBusy(false); }
        });
        if (before) {
          await active.dispatch({ type: 'set-volume', volume: before.volume }); await active.dispatch({ type: 'set-muted', muted: before.muted });
          if (controller.signal.aborted) return;
        }
        const tracks = adapter.session.subtitles, preset = playback.settings?.subtitleTrackId;
        const subtitles = picked.current !== undefined ? tracks.find(track => track.id === picked.current)?.id ?? null
          : preset && preset !== 'default' ? tracks.find(track => track.id === preset)?.id ?? null
          : preferredSubtitleTrack(tracks, preferences)?.id ?? null;
        // Those are fetched meanwhile, and shown once they are here.
        const separate = adapter.comesSeparately(subtitles);
        if (separate) adapter.readSubtitles(subtitles!).catch(() => { /* Said when they are to be shown. */ });
        // A live channel always joins at its live edge: a position saved earlier means nothing in a new live stream.
        await active.load({ session: adapter.session, resumePositionSeconds: adapter.session.isLive || vod ? null : resumeAt || null, autoplay: autoStart, startAtLiveEdge: adapter.session.isLive, preferredQualityId: adapter.session.selectedQualityId ?? null, preferredAudioTrackId: adapter.session.selectedAudioTrackId ?? null, preferredSubtitleTrackId: separate ? null : subtitles, signedAvOffsetMs: 0 }, controller.signal);
        loaded = true;
        if (!controller.signal.aborted) { setBusy(false); if(active.getSnapshot().phase!=='playing')setMessage(INITIAL_MESSAGE); }
        if (separate && !controller.signal.aborted && subtitleTurn.current === subtitleTurnBefore) void showSubtitles(subtitles);
      } catch (reason) { if (!controller.signal.aborted) error(reason); }
    });
    setupQueue.current = task.catch(() => {});
    const interval = window.setInterval(()=>save(), 10000);
    const health = createPlaybackHealth(), began = performance.now();
    let still = { at: 0, position: -1 }, shown = { at: 0, pictures: -1 };
    const watch = window.setInterval(() => {
      if (!active || controller.signal.aborted) return;
      const state = active.getSnapshot();
      if (state.diagnostics.renderedFrames !== shown.pictures) shown = { at: performance.now(), pictures: state.diagnostics.renderedFrames };
      // All that came of the channel has been shown: it goes on with a new stream, or the server says who has it now.
      // (One that ends right after it began would only do so again. That is left to the engine.)
      if (adapterRef.current?.channelBrokeOff && state.phase === 'playing' && performance.now() - shown.at >= 1000 && performance.now() - began >= 20000) { window.clearInterval(watch); freshRetry.current(true); return; }
      if (state.phase !== 'playing' || state.positionSeconds !== still.position) still = { at: performance.now(), position: state.positionSeconds };
      setStarved(performance.now() - still.at >= STARVED_MS);
      const gap = cutOff({ at: performance.now(), began, arrivedAt: arrival.at, movedAt: still.at });
      const verdict = health.observe({ at: performance.now(), phase: gap ? 'waiting' : state.phase, positionSeconds: state.positionSeconds, renderedFrames: state.diagnostics.renderedFrames, droppedFrames: state.diagnostics.droppedFrames });
      if (verdict) adapt.current(verdict, health.dropping);
    }, 500);
    // A page that is closed for good lets go of its stream: a conversion would wait for it to come back.
    const beforeLeaving = (event: PageTransitionEvent) => { save(false,true); if (!event.persisted) controller.abort(); };
    const hidden = () => { if (document.visibilityState === 'hidden') save(); };
    const remote = (event: Event) => {
      const { command, value } = (event as CustomEvent<{ command: string; value?: number }>).detail;
      if (!active) return;
      const state = timeline(active.getSnapshot());
      if (state.isLive && (command === 'seek' || command === 'seek-to')) return;
      const seekTo = (target: number, snapToKeyframe = false) => vod ? vodSeek.current?.(Math.max(0, Math.min(state.seekableEndSeconds ?? Infinity, target))) : void active?.dispatch({ type: 'seek', positionSeconds: target, ...(snapToKeyframe ? { snapToKeyframe } : {}) }).catch(error);
      // A remote device cannot grant this browser a user gesture for Web Audio.
      if (command === 'play' && state.audioTracks.length > 0 && !state.audioUnlocked) { setMessage('Enable playback on this screen'); return; }
      if (command === 'play' && state.phase === 'ended' && vod) vodSeek.current?.(0);
      else if (command === 'play' && state.phase === 'ended') void active.dispatch({type:'seek',positionSeconds:state.seekableStartSeconds || 0}).then(()=>active?.dispatch({type:'play'})).catch(error);
      else if (command === 'play' || command === 'pause') void active.dispatch({ type: command }).catch(error);
      if (command === 'seek') seekTo(Math.max(state.seekableStartSeconds || 0, Math.min(state.seekableEndSeconds ?? Infinity, state.positionSeconds + (value || 0))), true);
      if (command === 'seek-to') seekTo(Math.max(state.seekableStartSeconds || 0,Math.min(state.seekableEndSeconds ?? state.durationSeconds ?? Infinity,value || 0)));
      if (command === 'mute') void active.dispatch({type:'set-muted',muted:value === 1}).catch(error);
      if (command === 'volume') void active.dispatch({ type: 'set-volume', volume: Math.min(1, Math.max(0, value ?? 1)) }).catch(error);
    };
    window.addEventListener('pagehide', beforeLeaving);
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('aperture:remote', remote);
    return () => {
      save(false,true); controller.abort(); unsubscribe(); dolbyDone(); setStarved(false);
      window.clearTimeout(quiet);
      window.clearInterval(interval);
      window.clearInterval(watch);
      window.removeEventListener('pagehide', beforeLeaving);
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('aperture:remote', remote);
      if (engine.current === active) engine.current = null;
      // Serialize resource destruction before a new item can create another engine.
      setupQueue.current = task.catch(() => {}).then(async () => { await active?.destroy(); }).catch(() => {});
    };
  }, [playback]);
  const dispatch = async (command: PlayerCommand) => { try { await engine.current?.dispatch(command); } catch (reason) { error(reason); } };
  const toggle = async () => {
    const player = engine.current;
    if (!player || busy || failed) return;
    try {
      const state = player.getSnapshot();
      if (state.phase === 'playing' && (state.audioUnlocked || state.audioTracks.length === 0)) await player.dispatch({ type: 'pause' });
      else {
        // Call directly from the click/keyboard handler, before other asynchronous work.
        if (state.audioTracks.length > 0) await player.unlockAudio();
        if (player.getSnapshot().phase === 'ended') { if (vod) { vodSeek.current?.(0); return; } await player.dispatch({ type: 'seek', positionSeconds: 0 }); }
        await player.dispatch({ type: 'play' });
      }
    } catch (reason) { error(reason); }
  };
  const { start, end, position } = range(view);
  const isLive = view?.isLive ?? item.type === 'live';
  // Skips (buttons, double-tap, arrow keys) land on the nearest keyframe so the picture shows
  // at once; the seek bar goes to the exact time.
  const seek = (value: number, snapToKeyframe = false) => { setScrub(null); if (isLive) return; const {start,end}=range(now()); const target = Math.max(start, Math.min(end, value)); if (vod) vodSeek.current?.(target); else void dispatch({ type: 'seek', positionSeconds: target, ...(snapToKeyframe ? { snapToKeyframe } : {}) }); };
  const skip=(side:'left'|'right')=>{
    const {start,end,position}=range(now());
    if(isLive || end<=start || failed)return;
    const amount=side==='left'?-10:10;seek(position+amount,true);
    setSeekFeedback(previous=>({side,seconds:previous?.side===side?previous.seconds+10:10,key:Date.now()}));
    clearTimeout(feedbackTimer.current);feedbackTimer.current=setTimeout(()=>setSeekFeedback(null),850);reveal();
  };
  const tap=(side:'left'|'right',pointerType:string)=>{
    reveal();if(pointerType==='mouse')return;
    // The browser makes a click of this tap in a moment. It must not press the button that has just appeared there.
    const shell=surface.current?.closest('.player-shell');shell?.toggleAttribute('data-tapped',true);
    clearTimeout(tapTimer.current);tapTimer.current=setTimeout(()=>shell?.removeAttribute('data-tapped'),350);
    const now=performance.now();if(lastTap.current.side===side && now-lastTap.current.time<350){lastTouchSeek.current=now;skip(side);lastTap.current={time:0,side:''};}else lastTap.current={time:now,side};
  };
  const chooseSubtitle=async(trackId:string|null)=>{
    const track=snapshot?.subtitleTracks.find(s=>s.id===trackId);setSubtitleMenu(false);subtitlesChosen.current=true;
    const channel=captionChannel(trackId);if(channel)writeCaptionChannel(channel);
    if(!await showSubtitles(trackId))return;
    picked.current=trackId;
    // Kept on the server for the next title. When that fails for want of a connection, this one plays on.
    const value={subtitleLanguage:track?.language||subtitlePreferences.current.subtitleLanguage,subtitlesEnabled:!!trackId};
    try{subtitlePreferences.current=await api<PlayerPreferences>('/player/preferences',value,'PATCH');}catch{subtitlePreferences.current={...subtitlePreferences.current,...value};}
  };
  /** One menu at a time: opens it, or closes it when it is the one that is open. */
  const menu=(set:typeof setSettings,open:boolean)=>{for(const other of [setSettings,setSubtitleMenu,setAudioMenu,setQualityMenu])other(other===set&&!open);};
  const quality=youtubeSizes.length?(playback.youtubeHeight?sizeLabel(youtubeSizes.find(size=>size.height===playback.youtubeHeight)??{height:playback.youtubeHeight,fps:0}):playback.youtubePicture?.height?sizeLabel(playback.youtubePicture):'Auto'):playback.carMode||carModeHeight?(carModeHeight?`${carModeHeight}p`:'Native'):null;
  const audioUnlockRequired = !!snapshot && snapshot.audioTracks.length > 0 && !snapshot.audioUnlocked;
  const showControls=controlsVisible || snapshot?.phase!=='playing' || audioUnlockRequired || busy || settings || subtitleMenu || audioMenu || qualityMenu;
  seekBarShown.current=showControls&&!remoteOnly;
  const captions = snapshot?.activeSubtitleCues || [];
  return <div ref={surface} className={`tesplayer ${!remoteOnly&&showControls?'controls-visible':''}`} aria-label="TesPlayer" onPointerMove={remoteOnly?undefined:reveal} onKeyDownCapture={event=>{if(remoteOnly)return;reveal();if(event.key==='Escape' && immersive){event.preventDefault();event.stopPropagation();onFullscreen();}}} onKeyDown={(event) => {
    if(remoteOnly)return;
    if (!(event.target instanceof HTMLElement) || event.target.closest('input, select, button')) return;
    if(event.key.toLowerCase()==='f'){event.preventDefault();toggleFullscreen();}
    if (event.code === 'Space' || event.key.toLowerCase() === 'k') { event.preventDefault(); void toggle(); }
    const {start,end,position}=range(now());
    if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && end > start) { event.preventDefault(); seek(position + (event.key === 'ArrowLeft' ? -10 : 10), true); }
    if (event.key.toLowerCase() === 'm') void dispatch({ type: 'set-muted', muted: !snapshot?.muted });
  }} tabIndex={remoteOnly?-1:0}>
    <div className="tesplayer-picture">
      <canvas ref={canvas} aria-label={`${item.title} video`} />
      {(!snapshot || snapshot.diagnostics.renderedFrames === 0) && item.poster && <img className="tesplayer-poster" src={item.backdrop || item.poster} alt="" />}
      {item.type === 'audio' && <div className="tesplayer-audio"><Radio size={48} /><span>{item.title}</span></div>}
      {!remoteOnly&&<div className="tesplayer-touch-zones"><div aria-hidden="true" onPointerUp={e=>tap('left',e.pointerType)} onDoubleClick={()=>{if(performance.now()-lastTouchSeek.current>500)skip('left');}}/><div aria-hidden="true" onPointerUp={e=>tap('right',e.pointerType)} onDoubleClick={()=>{if(performance.now()-lastTouchSeek.current>500)skip('right');}}/></div>}
      {seekFeedback&&<div key={seekFeedback.key} className={`seek-feedback ${seekFeedback.side}`} role="status">{seekFeedback.side==='right'?<><ChevronRight/><ChevronRight/><ChevronRight/></>:<><ChevronLeft/><ChevronLeft/><ChevronLeft/></>}<span>{seekFeedback.seconds} seconds</span></div>}
      {remoteOnly ? ((busy || starved || audioUnlockRequired || failed || snapshot?.phase==='paused')&&<div className="tesplayer-overlay">
        {busy||starved?<LoaderCircle className="spin" size={32}/>:audioUnlockRequired?<button className="button primary" onClick={()=>void toggle()}>Enable sound</button>:null}
        <span role="status">{busy?message:starved?'Waiting for the connection':audioUnlockRequired?'Tap once to enable picture and sound. Then use your phone.':failed?'Choose another title on your phone.':'Paused · Use your phone to resume.'}</span>
      </div>) : (busy || starved || snapshot?.phase !== 'playing' || audioUnlockRequired) && <div className="tesplayer-overlay">
        {busy || starved ? <LoaderCircle className="spin" size={32} /> : failed ? <><button className="button primary" onClick={() => { reportError.current('');clearMediaError();retries.current=0;freshRetry.current(); }}>Try again</button>{playback.compatibility === 'video' && <button className="button ghost" onClick={() => { reportError.current('');clearMediaError();retries.current=0;writeCarModeOverride(carModeChannel(item),'off');freshRetry.current(); }}>Play native</button>}</> : audioUnlockRequired ? <button className="button primary" onClick={() => {reveal();void toggle();}}>Enable playback on this screen</button> : <button className="tesplayer-big-play" onClick={() => {reveal();void toggle();}} aria-label={snapshot?.phase === 'ended' ? 'Play again' : 'Play video'}><Play/></button>}
        {(snapshot?.phase!=='playing' || audioUnlockRequired || starved)&&<span role="status">{audioUnlockRequired ? 'Your phone is ready. Tap once here to start picture and sound.' : starved && !busy ? 'Waiting for the connection' : message}</span>}
      </div>}
      {showStats && <PlaybackStats getSnapshot={getEngineSnapshot} deviceRefuses={deviceRefuses} />}
      {notice && <div key={notice.until} className={`tesplayer-notice ${notice.until === Infinity ? 'lasting' : ''}`} role="status">{notice.text}{notice.action && <button onClick={() => { const { run } = notice.action!; setNotice(null); surface.current?.focus({ preventScroll: true }); run(); }}>{notice.action.label}</button>}</div>}
      {captions.length > 0 && (captionChannel(snapshot?.selectedSubtitleTrackId)
        ? <div className="tesplayer-captions closed-captions" aria-live="off">{captionRows(captions[captions.length-1].text).map((row, index) => <span key={index} style={{marginLeft:`${row.indent}ch`}}>{row.text}</span>)}</div>
        : <div className="tesplayer-captions" aria-live="off">{captions.map((cue, index) => <span key={`${cue.id}-${index}`}>{cue.text}</span>)}</div>)}
    </div>
    {!remoteOnly&&<div ref={controls} className="tesplayer-controls" onFocusCapture={reveal}>
      <div className="tesplayer-timeline">
        {isLive ? <>
          <LiveIndicator playing={snapshot?.phase === 'playing'} />
          {program && <><span>{clockTime(program.start)}</span><div className="tesplayer-program" role="progressbar" aria-label={`${program.title}, on now`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(program.progress*100)}><i style={{width:`${program.progress*100}%`}}/></div><span>{clockTime(program.end)}</span></>}
        </> : <>
          <span>{time(scrub ?? position)}</span>
          <input aria-label="Seek playback" type="range" min={start} max={Math.max(start, end)} step="0.1" value={scrub ?? Math.min(end, position)} disabled={!snapshot || end <= start || busy} onChange={(e) => setScrub(Number(e.target.value))} onPointerUp={(e) => seek(Number(e.currentTarget.value))} onKeyUp={(e) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) seek(Number(e.currentTarget.value)); }} style={{ '--progress': `${end > start ? ((scrub ?? position) - start) / (end - start) * 100 : 0}%` } as React.CSSProperties} />
          <span>{time(view?.durationSeconds || 0)}</span>
        </>}
      </div>
      <div className="tesplayer-toolbar">
        <div className="tesplayer-choices">
          <button className={`icon-button ${snapshot?.selectedSubtitleTrackId?'active':''}`} aria-label="Choose subtitles" aria-expanded={subtitleMenu} disabled={!snapshot} onClick={()=>menu(setSubtitleMenu,subtitleMenu)}><ClosedCaptions/></button>
          {(snapshot?.audioTracks.length||0)>1&&<button className="icon-button" aria-label="Choose audio track" aria-expanded={audioMenu} onClick={()=>menu(setAudioMenu,audioMenu)}><Languages/></button>}
          {quality&&<button className="icon-button tesplayer-quality" aria-label={`Picture quality: ${quality}`} aria-expanded={qualityMenu} onClick={()=>menu(setQualityMenu,qualityMenu)}>{quality}</button>}
        </div>
        <div className="tesplayer-transport">
          {previous&&onNavigate&&<button className="icon-button" aria-label={item.providerType==='camera'?'Previous camera':'Previous episode or video'} title={`Previous: ${previous.title}`} onClick={()=>onNavigate(previous)}><SkipBack/></button>}
          {!isLive&&<button className="icon-button" aria-label="Back 10 seconds" disabled={!snapshot||busy||failed||end<=start} onClick={()=>skip('left')}><SkipTen/></button>}
          <button className="icon-button tesplayer-play" aria-label={snapshot?.phase === 'playing' ? 'Pause' : 'Play'} disabled={!snapshot || busy || failed} onClick={() => void toggle()}>{snapshot?.phase==='playing'?<Pause/>:<Play/>}</button>
          {!isLive&&<button className="icon-button" aria-label="Forward 10 seconds" disabled={!snapshot||busy||failed||end<=start} onClick={()=>skip('right')}><SkipTen forward/></button>}
          {next&&onNavigate&&<button className="icon-button" aria-label={item.providerType==='camera'?'Next camera':'Next episode or video'} title={`Next: ${next.title}`} onClick={()=>onNavigate(next)}><SkipForward/></button>}
        </div>
        <div className="tesplayer-sound">
          <button className="icon-button" aria-label={snapshot?.muted ? 'Unmute' : 'Mute'} disabled={!snapshot} onClick={() => void dispatch({ type: 'set-muted', muted: !snapshot?.muted })}>{snapshot?.muted?<VolumeX/>:<Volume2/>}</button>
          <input className="tesplayer-volume" aria-label="Volume" type="range" min="0" max="1" step="0.05" value={snapshot?.volume ?? 1} disabled={!snapshot} onChange={(e) => void dispatch({ type: 'set-volume', volume: Number(e.target.value) })} style={{ '--progress': `${(snapshot?.volume ?? 1) * 100}%` } as React.CSSProperties} />
          <button className="icon-button" aria-label="Player settings" aria-expanded={settings} onClick={()=>menu(setSettings,settings)}><Settings/></button>
        </div>
      </div>
      {settings&&<div className="tesplayer-settings" role="dialog" aria-label="Player settings">
          <div className="player-settings-heading"><strong>Settings</strong><button className="text-button" aria-label="Close player settings" onClick={()=>setSettings(false)}>Close</button></div>
          <div className="player-setting-row"><span>Limit to 30 fps</span><button className={`player-mode-toggle ${halfFrameRate?'enabled':''}`} role="switch" aria-checked={halfFrameRate} aria-label="Limit 60 fps video to 30 fps" title="Shows every other frame of 50/60 fps video. Can look smoother on slower screens." disabled={busy} onClick={chooseHalfFrameRate}><span className="toggle-track"><i/></span><span>{halfFrameRate?'On':'Off'}</span></button></div>
          <div className="player-setting-row"><span>Playback stats</span><button className={`player-mode-toggle ${showStats?'enabled':''}`} role="switch" aria-checked={showStats} aria-label="Show playback stats" onClick={()=>{const value=!showStats;writeDevicePreference(PLAYBACK_STATS_KEY,value);setShowStats(value);}}><span className="toggle-track"><i/></span><span>{showStats?'On':'Off'}</span></button></div>
          <button className="text-button" disabled={!snapshot} onClick={()=>void dispatch({type:'set-aspect-mode',mode:snapshot?.aspectMode==='fill'?'fit':'fill'})}>{snapshot?.aspectMode==='fill'?'Fit picture':'Fill picture'}</button>
        </div>}
      {qualityMenu&&<div className="tesplayer-settings" role="dialog" aria-label="Picture quality">
          <div className="player-settings-heading"><strong>Picture quality</strong><button className="text-button" aria-label="Close picture quality" onClick={()=>setQualityMenu(false)}>Close</button></div>
          {youtubeSizes.length>0 && <div className="player-setting-row" title="Sizes YouTube offers for this video. Taller looks sharper and uses more data; 60 fps sizes take more work to show."><span>Resolution</span><div className="player-track-choices" role="group" aria-label="YouTube resolution"><button className="player-choice" aria-pressed={!playback.youtubeHeight} disabled={busy} onClick={()=>chooseYouTubeHeight(null)}>{!playback.youtubeHeight&&playback.youtubePicture?.height?`Auto · ${sizeLabel(playback.youtubePicture)}`:'Auto'}</button>{youtubeSizes.map(size=><button key={size.height} className="player-choice" aria-pressed={playback.youtubeHeight===size.height} aria-label={`${size.upTo?'Up to ':''}${sizeLabel(size)}`} disabled={busy} onClick={()=>chooseYouTubeHeight(size.height)}>{sizeLabel(size)}</button>)}</div></div>}
          {youtubeFormat && formats.length>0 && <div className="player-setting-row" title="How YouTube sends the picture. VP9 and AV1 usually need less data than H.264 for the same picture; Auto uses them where this device decodes them well."><span>Format</span><div className="player-track-choices" role="group" aria-label="YouTube format">{([null,'h264',...formats] as (YouTubeFormat|null)[]).map(format=><button key={format??'auto'} className="player-choice" aria-pressed={readYouTubeFormat()===format} disabled={busy} onClick={()=>chooseYouTubeFormat(format)}>{format?FORMAT_NAMES[format]:readYouTubeFormat()?'Auto':`Auto · ${FORMAT_NAMES[youtubeFormat]}`}</button>)}</div></div>}
          {(playback.carMode || carModeHeight)&&<div className="player-setting-row" title="The server converts this channel or title to a smaller size at 30 fps or less: smoother on a car screen and lighter on mobile data (720p about 3 Mbps, 480p about 1.3 Mbps)."><span>Car mode</span><div className="player-track-choices" role="group" aria-label="Car mode">{([[null,'Native'],[720,'720p'],[480,'480p']] as [CarModeHeight|null,string][]).map(([height,label])=><button key={label} className="player-choice" aria-pressed={carModeHeight===height} aria-label={height?`Car mode ${label}`:'Native stream, no car mode'} disabled={busy} onClick={()=>chooseCarMode(height)}>{label}</button>)}</div></div>}
        </div>}
      {audioMenu&&<div className="tesplayer-settings subtitle-choices" role="dialog" aria-label="Audio tracks"><strong>Audio</strong>{snapshot?.audioTracks.length?snapshot.audioTracks.map(track=><button className="player-choice" key={track.id} disabled={busy} aria-pressed={snapshot.selectedAudioTrackId===track.id} onClick={()=>{setAudioMenu(false);void dispatch({type:'select-audio-track',trackId:track.id});}}>{track.label||track.language||'Audio'}</button>):<p>This source supplies its default audio track only.</p>}<button className="text-button" onClick={()=>setAudioMenu(false)}>Close</button></div>}
      {subtitleMenu&&<div className="tesplayer-settings subtitle-choices" role="dialog" aria-label="Subtitle languages"><strong>Subtitles</strong><button className="player-choice" aria-pressed={!snapshot?.selectedSubtitleTrackId} onClick={()=>void chooseSubtitle(null)}>Off</button>{snapshot?.subtitleTracks.length?snapshot.subtitleTracks.map(track=><button className="player-choice" key={track.id} aria-pressed={snapshot.selectedSubtitleTrackId===track.id} onClick={()=>void chooseSubtitle(track.id)}>{subtitleLabel(track)}</button>):<p>No subtitle tracks available for this title.</p>}<button className="text-button" onClick={()=>setSubtitleMenu(false)}>Close</button></div>}
    </div>}
  </div>;
}
