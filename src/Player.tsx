import { getPlaybackAudio } from "./playback-audio";
import {retainPlayerDialog} from "./retain-player-dialog";
import { useEffect, useRef, useState } from "react";
import {
  Bookmark,
  CalendarClock,
  ChevronLeft,
  LoaderCircle,
  Maximize,
  Minimize,
  SkipForward,
} from "lucide-react";
import { ApiError, STREAM_TAKEN, errorMessage, reachable, unanswered } from "./api";
import { isRecording, whenShown } from "./catchup";
import type { MediaItem, Playback, PlaybackSettings } from "./types";
import EpisodeSelector from "./EpisodeSelector";
import CameraEntities from "./CameraEntities";
import useProgramNow from "./useProgramNow";
import "./player.css";
import {resolvePlayback} from "./playback-selection";
import {decodesDolby} from "./dolby-decoder";
import {convertFrom} from "./film-beginnings";
import { carModeChannel as channelOf, carModePlays, clearCarMode, effectiveCarMode, leaveFailedCarMode, writeCarModeOverride, type CarModeDefault } from "./device-preferences";
import TesPlayer, { type Kept } from "./TesPlayer";
import { idleRemotePlayback, type RemotePlayback } from "./remote-state";
/** Seconds until what stopped is asked for again: on the road the connection is often gone for a few minutes. */
const RETRY_SECONDS = [3, 5, 10, 20, 30, 30, 60, 60];
/**
 * While the server cannot be reached it is looked for this often, after a quarter of an hour less often, and
 * after two hours no more: nobody expects a film to begin by itself the next morning. Looks are counted, not
 * hours, so that a car that slept goes on where it stopped.
 */
const LOOK_MS = 1500, OFTEN_LOOKS = 600, LOOK_SELDOM_MS = 30_000, LOOKS = 800;
/** After playing this long, and getting this much further, the next trouble is a new one. */
const WELL_AGAIN_MS = 60_000;
export default function Player({
  item,
  chosen = 0,
  resume = 0,
  onClose,
  onProgress,
  onRemoteState,
  onGuide,
  saved = false,
  onSave,
  next,
  previous,
  episodes = [],
  episodesLoading = false,
  episodesError = "",
  settings = {},
  onNext,
  autoPlayNext = true,
  defaultCarMode,
  skipSponsors = false,
  remoteOnly = false,
}: {
  item: MediaItem;
  /** Counts how often the title that is in the player already was chosen to begin anew. */
  chosen?: number;
  resume?: number;
  autoPlayNext?: boolean;
  /** The account's car mode default for live channels; a choice made in the player overrides it per channel. */
  defaultCarMode?: CarModeDefault;
  /** Whether this account skips the paid parts of YouTube videos. */
  skipSponsors?: boolean;
  remoteOnly?: boolean;
  onClose: () => void;
  onRemoteState?: (state:RemotePlayback)=>void;
  /** Shows the programs of the channel that is playing, live or from what it has kept. */
  onGuide?: () => void;
  /** Whether the title is in My list, and to put it there or take it out. */
  saved?: boolean;
  onSave?: () => void;
  onProgress?: (item: MediaItem, seconds: number, duration: number, state?:"playing"|"paused"|"stopped") => void;
  settings?: PlaybackSettings;
  episodes?: MediaItem[];
  episodesLoading?: boolean;
  episodesError?: string;
  previous?: MediaItem;
  next?: MediaItem;
  onNext?: (item: MediaItem) => void;
}) {
  // An answer belongs to the title it was asked for. With another one chosen, the old stream must not be opened once more.
  // The same goes for a title that begins anew.
  const itemId = `${item.connectionId || item.source}:${item.type}:${item.id}:${chosen}`;
  const [answer, setAnswer] = useState<{ item: string; playback: Playback } | null>(null),
    playback = answer?.item === itemId ? answer.playback : null,
    setPlayback = (value: Playback | null) => setAnswer(value && { item: itemId, playback: value });
  const [error, setError] = useState(""),
    // Somebody else has the IPTV account's stream: only a person takes it back.
    [taken, setTaken] = useState(false),
    [loading, setLoading] = useState(true),
    [ended, setEnded] = useState(false),
    [started, setStarted] = useState(""),
    [countdown, setCountdown] = useState<number | null>(null),
    [autoplayCancelled, setAutoplayCancelled] = useState(false),
    [resolveAttempt,setResolveAttempt]=useState(0);
  // Whether the player goes on by itself or somebody has asked for it.
  const byItself = useRef(false), openAgain = (again = false) => { byItself.current = again; if (!again) broken.current.item = ''; setResolveAttempt(n => n + 1); };
  // The connection broke before a channel had begun, which leaves nothing to go on from: it is opened again at once,
  // and once more when the server answers. After that something else is the matter.
  const broken = useRef({ item: '', attempt: 0, times: 0 });
  /** Takes note of such a break, and tells whether the channel is being opened again already. */
  const brokeOff = () => {
    const { item: before, attempt, times } = broken.current;
    if (item.type !== 'live') return false;
    // One break can be reported twice.
    if (before === itemId && attempt === resolveAttempt) return times === 1;
    broken.current = { item: itemId, attempt: resolveAttempt, times: before === itemId ? times + 1 : 1 };
    if (broken.current.times > 1) return false;
    openAgain(true);
    return true;
  };
  // A player that is being taken down may report once more that it plays. That does not take back what it has told before.
  const failed = useRef<Playback | null>(null);
  // A converted IPTV movie or episode seeks by restarting its conversion at a new position. The next title does not begin there.
  const [jump, setJump] = useState<{ item: string; at: number } | null>(null), jumped = jump?.item === itemId ? jump.at : null;
  const kept = useRef<Kept | null>(null);
  const convertible = item.providerType === 'xtream' && (item.type === 'movie' || item.type === 'episode');
  // What a channel showed earlier: it comes as one stream from the place asked for, like a converted film.
  const recorded = isRecording(item);
  // Car mode covers cameras at home, IPTV channels, live and recorded, and Xtream movies and episodes.
  const carModeItem = convertible || recorded || (item.type === 'live' && ['xtream','m3u','camera'].includes(item.providerType || ''));
  // Car mode belongs to this channel: changing channel or closing the player turns it off.
  const carModeChannel = channelOf(item);
  useEffect(() => () => clearCarMode(), [carModeChannel]);
  const dialog = useRef<HTMLDialogElement>(null),
    nextCallback = useRef(onNext),
    progressCallback = useRef(onProgress),
    resumeRef = useRef(resume), resumeLoaded=useRef(false);
  // Full screen is asked for the page around the picture: that stays while a title is opened again, and for the
  // next episode, and a page may not go back to full screen by itself. Without it the page fills the window.
  const shell=useRef<HTMLDivElement>(null),[fullscreen,setFullscreen]=useState(false),[immersive,setImmersive]=useState(false),filled=fullscreen||immersive;
  useEffect(()=>{const changed=()=>setFullscreen(!!shell.current&&document.fullscreenElement===shell.current);document.addEventListener('fullscreenchange',changed);return()=>document.removeEventListener('fullscreenchange',changed);},[]);
  const toggleFullscreen=()=>{
    if(immersive)setImmersive(false);
    else if(document.fullscreenElement)void document.exitFullscreen().catch(()=>{});
    else if(shell.current?.requestFullscreen)void shell.current.requestFullscreen().catch(()=>setImmersive(true));
    else setImmersive(true);
  };
  const remoteReporter=useRef(onRemoteState);remoteReporter.current=onRemoteState;
  useEffect(()=>{if(loading||error)remoteReporter.current?.({...idleRemotePlayback,phase:error?'error':'loading',fullscreen:remoteOnly||filled,fullscreenLocked:remoteOnly});},[loading,error,remoteOnly,filled]);
  useEffect(()=>{
    if(remoteOnly && ended && (!next || !autoPlayNext))onClose();
  },[remoteOnly,ended,next,autoPlayNext,onClose]);
  const getAudioContext = getPlaybackAudio;
  progressCallback.current = onProgress;
  nextCallback.current = onNext;
  useEffect(() => {
    if (
      !ended ||
      !["episode","video","movie","audio"].includes(item.type) ||
      !next ||
      !autoPlayNext ||
      autoplayCancelled
    ) {
      setCountdown(null);
      return;
    }
    let remaining = 5;
    setCountdown(remaining);
    const timer = window.setInterval(() => {
      remaining -= 1;
      setCountdown(remaining);
      if (remaining === 0) {
        window.clearInterval(timer);
        nextCallback.current?.(next);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [
    ended,
    item.type,
    next?.id,
    next?.connectionId,
    autoPlayNext,
    autoplayCancelled,
  ]);
  useEffect(() => {
    const d = dialog.current!;
    const release = retainPlayerDialog(d);
    // Not the first button, which closes the player: the keys are for the picture once it is there.
    d?.focus();
    return release;
  }, []);
  useEffect(()=>{resumeRef.current=settings.startOver?0:resume;resumeLoaded.current=false;},[itemId]);
  useEffect(() => {
    const controller = new AbortController();
    let dead = false;
    const again = byItself.current;
    byItself.current = false;
    setLoading(true);
    setError(""); setTaken(false);
    setEnded(false);
    setAutoplayCancelled(false);
    setPlayback(null);

    (async () => {
      try {
        // Car mode is a per-device choice for live IPTV; the server ignores it without a transcoder.
        const carMode = carModeItem ? effectiveCarMode(carModeChannel, defaultCarMode) : null;
        const p = await resolvePlayback(item,{...settings,...(carMode?{carMode}:{}),...(convertible||recorded?{vodStart:jumped ?? resumeRef.current ?? 0,dolby:decodesDolby(item),convertFrom:convertFrom(item)}:{}),again},controller.signal);
        if (!dead&&!resumeLoaded.current) {
          if (settings.startOver) resumeRef.current=0;
          resumeLoaded.current=true;
        }
        if (!dead) { setPlayback(p); setLoading(false); }
      } catch (e) {
        if (!dead && !(unanswered(e) && brokeOff())) {
          setError(errorMessage(e)); setTaken(e instanceof ApiError && e.code === STREAM_TAKEN);
          setLoading(false);
        }
      }
    })();
    return () => { dead = true; controller.abort(); };
    // Progress updates must not restart the stream.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, item.connectionId, item.playbackUrl, chosen, resolveAttempt, settings.audioTrackId, settings.qualityId, settings.subtitleTrackId]);
  // What was playing comes back by itself once the connection does: a channel as it is by then, a film where it stopped.
  // "Try again" stays there for the impatient.
  const played = useRef<{ item: string; at: number; retries: number; failedAt?: number } | null>(null);
  const stopped = !!error && !playback, playing = played.current?.item === itemId ? played.current : null;
  // A film that fails at the same place each time has not got over it, however long that took.
  const wellAgain = () => !!playing?.at && Date.now() - playing.at > WELL_AGAIN_MS &&
    (item.type === 'live' || playing.failedAt === undefined || Math.abs(resumeRef.current - playing.failedAt) * 1000 > WELL_AGAIN_MS);
  // Whether it goes on trying, once the first look has told: without a connection also what never played.
  const [trying, setTrying] = useState<{ attempt: number; on: boolean } | null>(null);
  const keepsTrying = stopped && !taken && (trying?.attempt === resolveAttempt ? trying.on : !!playing && (wellAgain() || playing.retries < RETRY_SECONDS.length));
  useEffect(() => {
    if (!stopped) return;
    leaveFailedCarMode(carModeChannel);
    if (playing) {
      if (wellAgain()) playing.retries = 0;
      playing.at = 0; playing.failedAt = resumeRef.current;
    }
    if (taken) return;
    let timer = 0, over = false, looks = 0;
    const again = () => { over = true; if (playing) playing.retries++; openAgain(true); };
    // Without a connection there is nothing to ask for, and once it is back no reason to wait.
    const look = async (gone = false) => {
      const there = await reachable();
      if (over) return;
      const on = there ? gone || !!playing && playing.retries < RETRY_SECONDS.length : ++looks < LOOKS;
      setTrying(last => last?.attempt === resolveAttempt && last.on === on ? last : { attempt: resolveAttempt, on });
      if (!on) return;
      if (there) timer = window.setTimeout(again, gone ? 0 : RETRY_SECONDS[playing!.retries] * 1000);
      else timer = window.setTimeout(() => void look(true), looks < OFTEN_LOOKS ? LOOK_MS : LOOK_SELDOM_MS);
    };
    const { item: before, attempt, times } = broken.current;
    void look(before === itemId && attempt === resolveAttempt && times === 2);
    window.addEventListener('online', again, { once: true });
    return () => { over = true; window.clearTimeout(timer); window.removeEventListener('online', again); };
  }, [stopped]);
  const program = useProgramNow(item, started === itemId && !remoteOnly);
  const about = whenShown(item) ?? program?.title ?? item.subtitle ?? ([item.year, item.categoryLabel || item.category].filter(Boolean).join(" · ") || item.source);
  return (
    <dialog
      ref={dialog}
      tabIndex={-1}
      className={`player-modal ${remoteOnly?"rear-player":""}`}
      aria-label={`Playing ${item.title}`}
      onCancel={event=>{if(remoteOnly||filled)event.preventDefault();if(filled)toggleFullscreen();else if(!remoteOnly)onClose();}}
    >
      <div ref={shell} className={`player-shell ${immersive?"immersive":""}`}>
        {!remoteOnly && <header className="player-header">
          <button className="player-back" aria-label={filled?"Leave full screen":"Close player"} onClick={filled?toggleFullscreen:onClose}><ChevronLeft /></button>
          <div className="player-title">
            <h2>{item.title}</h2>
            <p>{about}</p>
          </div>
          <div className="player-actions">
            {onGuide && !filled && (recorded || item.type === "live" && item.providerType === "xtream") && <button className="icon-button" aria-label="Programs on this channel" title="Programs on this channel" onClick={onGuide}>
              <CalendarClock /><span>Programs</span>
            </button>}
            <button className="icon-button" aria-label={filled?"Exit fullscreen":"Fullscreen video"} aria-pressed={filled} onClick={toggleFullscreen}>{filled?<Minimize />:<Maximize />}</button>
            {onSave && !recorded && <button className="icon-button" aria-label={saved?"Remove from My list":"Add to My list"} title={saved?"Remove from My list":"Add to My list"} aria-pressed={saved} onClick={onSave}><Bookmark /></button>}
          </div>
        </header>}
        <div className="video-stage canvas-stage">
          {loading && !error && (
            <div className="player-loading">
              <LoaderCircle size={35} className="spin" />
              <span>Getting your video ready</span>
            </div>
          )}
          {playback && <TesPlayer onRemoteState={onRemoteState} remoteOnly={remoteOnly}
              key={itemId}
              playback={playback}
              item={item}
              resume={jumped ?? resumeRef.current}
              kept={kept} skipSponsors={skipSponsors}
              fullscreen={filled} immersive={immersive} onFullscreen={toggleFullscreen}
              getAudioContext={getAudioContext}
              autoStart={true}
              onRetry={openAgain}
              onVodSeek={(seconds,again)=>{const at=Math.max(0,seconds);setJump({item:itemId,at});resumeRef.current=at;openAgain(again);}}
              previous={previous} next={next} onNavigate={onNext} program={program}
              onProgress={(seconds, duration, state) => {
                resumeRef.current=seconds;
                progressCallback.current?.(item, Math.min(seconds, 604800), Math.min(duration, 604800),state);
              }}
              onPlaying={() => {
                setEnded(false); setStarted(itemId);
                // From here on the place to go on from is the one on screen, not where the last jump went.
                setJump(null);
                if (played.current?.item !== itemId) played.current = { item: itemId, at: 0, retries: 0 };
                played.current.at ||= Date.now(); broken.current.item = '';
                if (playback.compatibility === 'video' || recorded && playback.carModeHeight) carModePlays(carModeChannel);
              }}
              onEnded={() => setEnded(true)}
              onError={(message,taken=false,broke=false)=>{
                if(!message&&failed.current===playback)return;
                if(broke&&brokeOff())return true;
                setError(message); setTaken(taken);
                // TesPlayer clears its error when playing; keep that successful stream mounted.
                if(!message)return;
                failed.current=playback;
                setPlayback(null);
              }}
            />
          }
          {!remoteOnly && item.homeEntities && <CameraEntities key={`home ${item.id}`} cameraId={item.id} />}
        </div>
        {!remoteOnly&&item.type==='episode'&&<div className="player-episode-picker">{episodesLoading?<p role="status">Loading seasons and episodes…</p>:episodesError?<p className="form-error" role="alert">{episodesError}</p>:episodes.length>0&&onNext?<EpisodeSelector compact items={episodes} current={item} onSelect={onNext}/>:null}</div>}
        {error && (
          <div className="player-error" role="alert">
            <span>{error}{keepsTrying?" TesPlay keeps trying.":remoteOnly?" Choose another title on your phone.":taken?" Try again to watch here instead.":""}</span>{!remoteOnly&&!playback&&<button className="button ghost small" onClick={()=>openAgain()}>Try again</button>}{!remoteOnly&&!playback&&carModeItem&&effectiveCarMode(carModeChannel, defaultCarMode)&&<button className="button ghost small" onClick={()=>{writeCarModeOverride(carModeChannel,'off');setResolveAttempt(n=>n+1);}}>Play native</button>}
          </div>
        )}
        {!remoteOnly && ended && next && onNext && <footer className="player-footer">
          <span className="next-episode-actions">
            {countdown !== null && (
              <>
                <span role="status">{item.type === "episode" ? "Next episode" : recorded ? "Next program" : "Next video"} in {countdown}s</span>
                <button
                  className="button ghost small"
                  onClick={() => setAutoplayCancelled(true)}
                >
                  Stay here
                </button>
              </>
            )}
            <button
              className="button primary small"
              onClick={() => onNext(next)}
            >
              Next: {next.title}
              <SkipForward size={16} />
            </button>
          </span>
        </footer>}
      </div>
    </dialog>
  );
}
