import { getPlaybackAudio } from "./playback-audio";
import {retainPlayerDialog} from "./retain-player-dialog";
import { useEffect, useRef, useState } from "react";
import {
  X,
  LoaderCircle,
  SkipForward,
} from "lucide-react";
import { errorMessage, reachable } from "./api";
import type { MediaItem, Playback, PlaybackSettings } from "./types";
import EpisodeSelector from "./EpisodeSelector";
import {resolvePlayback} from "./playback-selection";
import {decodesDolby} from "./dolby-decoder";
import { carModeChannel as channelOf, clearCarMode, effectiveCarMode, writeCarModeOverride, type CarModeDefault } from "./device-preferences";
import TesPlayer from "./TesPlayer";
import { idleRemotePlayback, type RemotePlayback } from "./remote-state";
/** Seconds until what stopped is asked for again: on the road the connection is often gone for a few minutes. */
const RETRY_SECONDS = [3, 5, 10, 20, 30, 30, 60, 60];
/** While the server cannot be reached, how often it is looked for, and for how long. */
const LOOK_MS = 1500, LOOK_FOR_MS = 15 * 60_000;
/** After playing this long the next trouble is a new one. */
const WELL_AGAIN_MS = 60_000;
export default function Player({
  item,
  resume = 0,
  onClose,
  onProgress,
  onRemoteState,
  next,
  previous,
  episodes = [],
  episodesLoading = false,
  episodesError = "",
  settings = {},
  onNext,
  autoPlayNext = true,
  defaultCarMode,
  remoteOnly = false,
}: {
  item: MediaItem;
  resume?: number;
  autoPlayNext?: boolean;
  /** The account's car mode default for live channels; a choice made in the player overrides it per channel. */
  defaultCarMode?: CarModeDefault;
  remoteOnly?: boolean;
  onClose: () => void;
  onRemoteState?: (state:RemotePlayback)=>void;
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
  const itemId = `${item.connectionId || item.source}:${item.type}:${item.id}`;
  const [answer, setAnswer] = useState<{ item: string; playback: Playback } | null>(null),
    playback = answer?.item === itemId ? answer.playback : null,
    setPlayback = (value: Playback | null) => setAnswer(value && { item: itemId, playback: value });
  const [error, setError] = useState(""),
    [loading, setLoading] = useState(true),
    [ended, setEnded] = useState(false),
    [countdown, setCountdown] = useState<number | null>(null),
    [autoplayCancelled, setAutoplayCancelled] = useState(false),
    [resolveAttempt,setResolveAttempt]=useState(0);
  // A converted IPTV movie or episode seeks by restarting its conversion at a new position.
  const [vodStart, setVodStart] = useState<number | null>(null);
  const convertible = item.providerType === 'xtream' && (item.type === 'movie' || item.type === 'episode');
  // Car mode covers live IPTV channels and Xtream movies and episodes.
  const carModeItem = convertible || (item.type === 'live' && ['xtream','m3u'].includes(item.providerType || ''));
  // Car mode belongs to this channel: changing channel or closing the player turns it off.
  const carModeChannel = channelOf(item);
  useEffect(() => () => clearCarMode(), [carModeChannel]);
  const dialog = useRef<HTMLDialogElement>(null),
    nextCallback = useRef(onNext),
    progressCallback = useRef(onProgress),
    resumeRef = useRef(resume), resumeLoaded=useRef(false);
  const remoteReporter=useRef(onRemoteState);remoteReporter.current=onRemoteState;
  useEffect(()=>{if(loading||error)remoteReporter.current?.({...idleRemotePlayback,phase:error?'error':'loading',fullscreen:remoteOnly,fullscreenLocked:remoteOnly});},[loading,error,remoteOnly]);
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
    return retainPlayerDialog(d);
  }, []);
  useEffect(()=>{resumeRef.current=settings.startOver?0:resume;resumeLoaded.current=false;setVodStart(null);},[item.id,item.connectionId,item.type,settings.startOver]);
  useEffect(() => {
    const controller = new AbortController();
    let dead = false;
    setLoading(true);
    setError("");
    setEnded(false);
    setAutoplayCancelled(false);
    setPlayback(null);

    (async () => {
      try {
        // Car mode is a per-device choice for live IPTV; the server ignores it without a transcoder.
        const carMode = carModeItem ? effectiveCarMode(carModeChannel, defaultCarMode) : null;
        const p = await resolvePlayback(item,{...settings,...(carMode?{carMode}:{}),...(convertible?{vodStart:vodStart ?? resumeRef.current ?? 0,dolby:decodesDolby(item)}:{})},controller.signal);
        if (!dead&&!resumeLoaded.current) {
          if (settings.startOver) resumeRef.current=0;
          resumeLoaded.current=true;
        }
        if (!dead) { setPlayback(p); setLoading(false); }
      } catch (e) {
        if (!dead) {
          setError(errorMessage(e));
          setLoading(false);
        }
      }
    })();
    return () => { dead = true; controller.abort(); };
    // Progress updates must not restart the stream.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, item.connectionId, item.playbackUrl, resolveAttempt, settings.audioTrackId, settings.qualityId, settings.subtitleTrackId]);
  // What was playing comes back by itself once the connection does: a channel as it is by then, a film where it stopped.
  // "Try again" stays there for the impatient.
  const played = useRef<{ item: string; at: number; retries: number } | null>(null);
  const stopped = !!error && !playback && played.current?.item === itemId;
  const wellAgain = () => !!played.current?.at && Date.now() - played.current.at > WELL_AGAIN_MS;
  const keepsTrying = stopped && (wellAgain() || played.current!.retries < RETRY_SECONDS.length);
  useEffect(() => {
    const state = played.current;
    if (!stopped || !state) return;
    if (wellAgain()) state.retries = 0;
    state.at = 0;
    if (state.retries >= RETRY_SECONDS.length) return;
    const since = Date.now();
    let timer = 0, over = false;
    const again = () => { over = true; state.retries++; setResolveAttempt(n => n + 1); };
    // Without a connection there is nothing to ask for, and once it is back no reason to wait.
    const look = async (gone = false) => {
      const there = await reachable();
      if (over) return;
      if (there) timer = window.setTimeout(again, gone ? 0 : RETRY_SECONDS[state.retries] * 1000);
      else if (Date.now() - since < LOOK_FOR_MS) timer = window.setTimeout(() => void look(true), LOOK_MS);
    };
    void look();
    window.addEventListener('online', again, { once: true });
    return () => { over = true; window.clearTimeout(timer); window.removeEventListener('online', again); };
  }, [stopped]);
  return (
    <dialog
      ref={dialog}
      className={`player-modal ${remoteOnly?"rear-player":""}`}
      aria-label={`Playing ${item.title}`}
      onCancel={event=>{if(remoteOnly)event.preventDefault();else onClose();}}
    >
      <div className="player-shell">
        {!remoteOnly && <header className="player-header">
          <div>
            <span className="small-caps">{item.source}</span>
            <h2>{item.title}</h2>
          </div>
          <div className="player-actions">
            <button
              className="icon-button"
              aria-label="Close player"
              onClick={onClose}
            >
              <X />
            </button>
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
              resume={vodStart ?? resumeRef.current}
              getAudioContext={getAudioContext}
              autoStart={true}
              onRetry={()=>setResolveAttempt(n=>n+1)}
              onVodSeek={seconds=>{const at=Math.max(0,seconds);setVodStart(at);resumeRef.current=at;setResolveAttempt(n=>n+1);}}
              previous={previous} next={next} onNavigate={onNext}
              onProgress={(seconds, duration, state) => {
                resumeRef.current=seconds;
                progressCallback.current?.(item, Math.min(seconds, 604800), Math.min(duration, 604800),state);
              }}
              onPlaying={() => {
                setEnded(false);
                // From here on the place to go on from is the one on screen, not where the last jump went.
                setVodStart(null);
                if (played.current?.item !== itemId) played.current = { item: itemId, at: 0, retries: 0 };
                played.current.at ||= Date.now();
              }}
              onEnded={() => setEnded(true)}
              onError={message=>{
                setError(message);
                // TesPlayer clears its error when playing; keep that successful stream mounted.
                if(!message)return;
                setPlayback(null);
              }}
            />
          }
        </div>
        {!remoteOnly&&item.type==='episode'&&<div className="player-episode-picker">{episodesLoading?<p role="status">Loading seasons and episodes…</p>:episodesError?<p className="form-error" role="alert">{episodesError}</p>:episodes.length>0&&onNext?<EpisodeSelector compact items={episodes} current={item} onSelect={onNext}/>:null}</div>}
        {error && (
          <div className="player-error" role="alert">
            <span>{error}{keepsTrying?" TesPlay keeps trying.":remoteOnly?" Choose another title on your phone.":""}</span>{!remoteOnly&&!playback&&<button className="button ghost small" onClick={()=>setResolveAttempt(n=>n+1)}>Try again</button>}{!remoteOnly&&!playback&&carModeItem&&effectiveCarMode(carModeChannel, defaultCarMode)&&<button className="button ghost small" onClick={()=>{writeCarModeOverride(carModeChannel,'off');setResolveAttempt(n=>n+1);}}>Play native</button>}
          </div>
        )}
        {!remoteOnly && <footer className={`player-footer ${ended && next ? "has-next" : ""}`}>
          <span>
            {item.type === "audio"
              ? "AUDIO"
              : item.source === "Open cinema"
                ? "Open movie collection"
                : ""}
          </span>
          <span>
            {ended && next && onNext ? (
              <span className="next-episode-actions">
                {countdown !== null && (
                  <>
                    <span role="status">{item.type === "episode" ? "Next episode" : "Next video"} in {countdown}s</span>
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
            ) : (
              item.categoryLabel || item.category
            )}
          </span>
        </footer>}
      </div>
    </dialog>
  );
}
