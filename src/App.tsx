import { beginPlaybackGesture, closePlaybackAudio } from "./playback-audio";
import { askLive } from "./live-start";
import { carModeChannel, effectiveCarMode } from "./device-preferences";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Plus,
  Check,
  Search,
  X,
  ArrowRight,
  Smartphone,
  Settings,
  Cable,
  RefreshCw,
  Clock,
  Info,
} from "lucide-react";
import { api, errorMessage } from "./api";
import { Brand, Busy, Card, Empty, Modal, MediaDetailsContext, ProgramButton } from "./components";
import type {
  Auth,
  Connection,
  MediaItem,
  PlaybackSettings,
} from "./types";
import useProfileLibrary from "./useProfileLibrary";
import { useStableCallback } from "./stable-callback";
import useAccountPreferences from "./useAccountPreferences";
import { filterLibraryForYouTubeVisibility, filterYouTubeItems, visibleQueueNeighbors } from "./youtube-visibility";
import { forgetKeptPages } from "./youtube-pages";
import type { LibraryIdentity } from "./profile-library";
import { episodesPath, showEpisodes, type EpisodeCatalog } from "./episodes";
import { itemKey } from "./types";
import { channelOf } from "./catchup";
import useProgramsAround from "./useProgramsAround";
import { idleRemotePlayback, remoteReportInterval, type RemotePlayback } from "./remote-state";
import AuthScreen from "./Auth";
// The phone remote, connection setup and device approval are fetched when first shown: the sign-in
// and home screens do not need their code. Their styles stay in the main stylesheet, imported here
// in the position they always had, so no style rule changes its order.
import "./live-indicator.css";
import "./navigation/glass.css";
import "./remote.css";
import "./remote-layout.css";
import "./phone.css";
import { isTeslaRearScreen } from "./rear-screen";
import { isPhoneBrowser } from './phone-device';
import Navigation from './Navigation';
import { isRetiredService } from './catalog';
import { groupMyList } from "./my-list";
import { blankLibrary } from "./profile-library";
import { loadHomeConnection } from "./home-library";
import CameraGrid from "./CameraGrid";
import { useCameras } from "./cameras";
import { homeReads } from "./startup-requests";
import { startupRequests } from "./startup";
import { greetingShown, nextPlayTurn, type PlayTurn } from "./greeting-turn";
const loadRemote = () => import("./Remote");
const Remote = lazy(loadRemote);
const PairRemote = lazy(() => loadRemote().then(module => ({ default: module.PairRemote })));
const loadConnections = () => import("./Connections");
const Connections = lazy(loadConnections);
const DeviceApproval = lazy(() => import("./DeviceApproval"));
// A phone opening a remote link needs the remote at once: fetch it alongside the first request.
if (/[?&](remote=|view=remote)/.test(location.search)) void loadRemote().catch(() => {});
const RearScreen=lazy(()=>import("./RearScreen"));
const MediaDetails = lazy(() => import("./MediaDetails"));
const loadPlayer = () => import("./Player");
const Player = lazy(loadPlayer);
const YouTubeHub = lazy(() => import("./YouTube"));
const Home = lazy(() => import("./Home"));
const Greeting = lazy(() => import("./Greeting"));
const LibraryBrowser = lazy(() => import("./LibraryBrowser"));
const ChannelGuide = lazy(() => import("./ChannelGuide"));
const GlobalSearch=lazy(()=>import("./GlobalSearch"));

const SettingsDashboard = lazy(() => import("./SettingsDashboard"));
const HISTORY_PAGE_SIZE = 20;
type View =
  | "home"
  | "live"
  | "movies"
  | "series"
  | "list"
  | "history"
  | "apps"
  | "cameras"
  | "connections"
  | "settings"
  | "remote"
  | "catalog";
function initialView(): View {
  const params = new URLSearchParams(location.search);
  if (params.has("remote")) return "remote";
  const view = params.get("view");
  return (
    [
      "home",
      "live",
      "movies",
      "series",
      "list",
      "history",
      "apps",
      "cameras",
      "connections",
      "settings",
      "remote",
    ] as string[]
  ).includes(view || "")
    ? (view as View)
    : "home";
}
export default function App() {
  const [rearScreen]=useState(()=>isTeslaRearScreen({userAgent:navigator.userAgent,width:screen.width,height:screen.height,pixelRatio:devicePixelRatio}));
  const [phone]=useState(()=>isPhoneBrowser(navigator.userAgent,(navigator as Navigator & {userAgentData?:{mobile?:boolean}}).userAgentData?.mobile));
  const [screenPaired,setScreenPaired]=useState(false);
  const [remoteLoadId,setRemoteLoadId]=useState(0);
  const [approval, setApproval] = useState(() => {
    const id = new URLSearchParams(location.search).get("approve");
    const token = new URLSearchParams(location.hash.slice(1)).get("token");
    return id && token ? { id, token } : null;
  });
  const [playTurn, setPlayTurn] = useState<PlayTurn>("closed");
  const [auth, setAuth] = useState<Auth | null>(null),
    [fatal, setFatal] = useState(""),
    [preview, setPreview] = useState(false);
  const [view, setView] = useState<View>(initialView),
    [allConnections, setConnections] = useState<Connection[]>([]),
    [selectedConnection, setSelectedConnection] = useState<Connection | null>(
      null,
    ),
    [kind, setKind] = useState("all");
  // Connections of a type TesPlay no longer supports are listed in Settings only, to be removed.
  const connections = useMemo(() => allConnections.filter(c => !isRetiredService(c.type)), [allConnections]);
  const hasIptv = useRef(false);
  hasIptv.current = connections.some(c => c.type === 'xtream' || c.type === 'm3u');
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE_SIZE);
  const [search, setSearch] = useState(""),
    [query, setQuery] = useState(""),
    [searchOpen, setSearchOpen] = useState(false),
    [player, setPlayer] = useState<MediaItem | null>(null),
    [playerSettings,setPlayerSettings]=useState<PlaybackSettings>({}),
    [seriesEpisodes,setSeriesEpisodes]=useState<MediaItem[]>([]),
    [episodesLoading,setEpisodesLoading]=useState(false),
    [episodesError,setEpisodesError]=useState(""),
    [previousEpisode,setPreviousEpisode]=useState<MediaItem|undefined>(),
    [nextEpisode, setNextEpisode] = useState<MediaItem | undefined>(),
    [playerIdentity, setPlayerIdentity] = useState<LibraryIdentity | null>(null),
    [details, setDetails] = useState<MediaItem | null>(null),
    [profileOpen, setProfileOpen] = useState(false),
    [profileName, setProfileName] = useState(""),
    [profileBusy, setProfileBusy] = useState(false),
    [initialConnection, setInitialConnection] = useState<string | undefined>(),
    [toast, setToast] = useState(""),
    [pairOpen, setPairOpen] = useState(false),
    [roomId, setRoomId] = useState(""),
    [controllerRoom,setControllerRoom]=useState("");
  const [deleteProfileId,setDeleteProfileId]=useState<string|null>(null);
  const seriesOpenRequest=useRef<AbortController|null>(null);
  useEffect(()=>()=>seriesOpenRequest.current?.abort(),[auth?.activeProfileId]);
  const remoteSnapshot = useRef<{key:string;state:RemotePlayback}|null>(null);
  const remoteMode=!rearScreen&&(auth?.scope==='remote'||auth?.deviceMode==='remote'||view==='remote');
  useEffect(()=>{
    if(!auth?.user||remoteMode)return;
    // The player is the largest part of the app. Fetch it while the home screen sits idle so the
    // first tap on a title does not also wait for the player code to download.
    const idle=(window as Window&{requestIdleCallback?:(callback:()=>void,options?:{timeout:number})=>number}).requestIdleCallback;
    // The phone remote (with "Pair phone") and connection setup follow, so they open without a wait too.
    // Half of an IPTV provider's films need the Dolby sound decoder (about 225 KB) as well.
    const load=()=>{void loadPlayer().then(async()=>{if(hasIptv.current)(await import('./dolby-decoder')).fetchDolbyDecoder();}).catch(()=>{});void loadRemote().catch(()=>{});void loadConnections().catch(()=>{});};
    const timer=window.setTimeout(()=>idle?idle(load,{timeout:5000}):load(),1500);
    return ()=>window.clearTimeout(timer);
  },[auth?.user,remoteMode]);
  // QR sessions already carry their target. Identity resets must not erase it.
  const activeRemoteRoom=remoteMode ? auth?.remoteRoomId || controllerRoom : controllerRoom;
  const bootRequest=useRef<Promise<Auth>|null>(null);
  const [remoteLink]=useState(()=>new URLSearchParams(location.search).has("remote")&&new URLSearchParams(location.hash.slice(1)).has("token"));
  const [connectionsReady, setConnectionsReady] = useState(false), [connectionsError, setConnectionsError] = useState("");
  const activeLibraryRef=useRef("");
  activeLibraryRef.current=`${auth?.user?.id||""}:${auth?.activeProfileId||""}`;
  /** The channel whose programs are shown. */
  const [guideOf, setGuideOf] = useState<MediaItem | null>(null), [chosenAgain, setChosenAgain] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const signedIn = !!auth?.user && (!rearScreen || auth?.scope!=='remote');
  const [browseCategory,setBrowseCategory]=useState('');
  const [browseParent,setBrowseParent] = useState<MediaItem|undefined>();
  const [youtubeChannel,setYouTubeChannel] = useState<{id:string;title:string}|undefined>();
  const [youtubeLive,setYouTubeLive] = useState(false);
  const activeProfile = auth?.profiles?.find(
    (p) => p.id === auth.activeProfileId,
  );
  const showToast = useCallback((text: string) => setToast(text), []);
  const onPreferencesError = useCallback((reason: unknown) => showToast(errorMessage(reason)), [showToast]);
  const { preferences, ready: preferencesReady, busy: preferencesBusy, reloadPreferences, updatePreferences } = useAccountPreferences({
    userId: auth?.user?.id,
    canWrite: auth?.scope !== 'remote',
    onError: onPreferencesError,
  });
  // Avoid briefly showing hidden videos while this account's choice is loading.
  const hideYouTubeShorts = !!auth?.user && (!preferencesReady || !!preferences.hideYouTubeShorts);
  const { library: rawLibrary, libraryIdentity, loadLibrary, favorite, star, updateQueue, saveLibraryProgress } = useProfileLibrary({
    userId: auth?.user?.id,
    profileId: auth?.activeProfileId,
    connections,
    onToast: showToast,
  });
  const library = useMemo(() => filterLibraryForYouTubeVisibility(rawLibrary, hideYouTubeShorts, connections), [rawLibrary, hideYouTubeShorts, connections]);
  // The owner's cameras at home, for the profile they were entered in.
  const cameras = useCameras(signedIn && auth?.user?.role === 'owner' && auth.scope !== 'remote' ? `${auth.user.id}:${auth.activeProfileId}` : '');
  // Movies and Series only appear when IPTV movies and series are switched on.
  const hiddenDestinations = useMemo(() => {
    const types = new Set(connections.map(c => c.type === 'xtream' && c.onDemand ? 'xtream-on-demand' : c.type));
    const any = (...wanted: string[]) => wanted.some(type => types.has(type));
    return [...(any('xtream-on-demand') ? [] : ['movies', 'series']), ...(cameras.length ? [] : ['cameras'])];
  }, [connections, cameras]);
  useEffect(() => {
    setHistoryLimit(HISTORY_PAGE_SIZE);
  }, [view, libraryIdentity]);
  const historyTotal = library.progress.length;
  const historyShown = Math.min(historyLimit, historyTotal);
  const playerProfileId = playerIdentity?.profileId || null;
  const favorites = useMemo(
    () => new Set([...library.favorites,...(library.queue||[])].map(itemKey)),
    [library.favorites,library.queue],
  );
  const reloadConnections = useCallback(async () => {
    const identity=activeLibraryRef.current;
    try {
      const r = await api<{ connections: Connection[] }>("/connections");
      if(identity!==activeLibraryRef.current)return;
      setConnections(previous=>JSON.stringify(previous)===JSON.stringify(r.connections)?previous:r.connections); setConnectionsError("");
    } catch (e) { if(identity===activeLibraryRef.current)setConnectionsError(errorMessage(e)); throw e; }
    finally { if(identity===activeLibraryRef.current)setConnectionsReady(true); }
  }, []);
  const reloadAuth = useCallback(async () => {
    setAuth(await api<Auth>("/auth/status"));
  }, []);
  const refreshManagedConnections = useCallback(async () => {
    await reloadConnections();
    await loadLibrary();
  }, [reloadConnections, loadLibrary]);
  const finishRemoteApproval=useCallback((value:Auth)=>{
    setAuth(value);setControllerRoom(value.remoteRoomId||"");setApproval(null);setView("remote");
    history.replaceState(null,"",`${location.pathname}?view=remote`);
  },[]);
  const disconnectRearRemote=useCallback(async()=>{
    const result=await api<{roomId:string}>("/remote/screen/disconnect",{roomId});
    setPlayer(null);setScreenPaired(false);setRoomId(result.roomId);
  },[roomId]);
  useEffect(()=>{if(rearScreen&&!screenPaired)setPlayer(null);},[rearScreen,screenPaired]);
  useEffect(() => {
    let stopped=false;
    if(!bootRequest.current)bootRequest.current=(async()=>{
      const code=new URLSearchParams(location.search).get('remote');
      const token=new URLSearchParams(location.hash.slice(1)).get('token');
      if(code&&token){
        const value=await api<Auth & {roomId:string}>('/auth/remote/redeem',{code,token});
        const url=new URL(location.href);url.searchParams.delete('remote');url.searchParams.set('view','remote');url.hash='';history.replaceState(null,'',url.pathname+url.search);
        return value;
      }
      return api<Auth>('/auth/status');
    })();
    bootRequest.current.then(value=>{if(!stopped)setAuth(value);}).catch(e=>{if(!stopped)setFatal(errorMessage(e));});
    return()=>{stopped=true;};
  }, []);
  useEffect(()=>{
    if(!rearScreen || !fatal)return;
    const controller=new AbortController();
    let timer:ReturnType<typeof setTimeout>;
    const retry=async()=>{
      try{
        const value=await api<Auth>('/auth/status',undefined,undefined,controller.signal);
        if(!controller.signal.aborted){setAuth(value);setFatal('');}
      }catch{if(!controller.signal.aborted)timer=setTimeout(retry,15000);}
    };
    timer=setTimeout(retry,2500);
    return()=>{controller.abort();clearTimeout(timer);};
  },[rearScreen,fatal]);
  useEffect(()=>{
    if(!signedIn||remoteMode||approval){setRoomId('');return;}
    const controller=new AbortController();
    void api<{roomId:string}>('/remote/screen',{},undefined,controller.signal).then(value=>{if(!controller.signal.aborted)setRoomId(value.roomId);}).catch(e=>{if(!controller.signal.aborted)showToast(errorMessage(e));});
    return()=>controller.abort();
  },[signedIn,auth?.user?.id,auth?.activeProfileId,remoteMode,approval,showToast]);
  const exitRemote=useCallback(async()=>{
    if(auth?.scope==='remote')await api('/auth/logout',{});
    else await api('/remote/disconnect',{});
    setControllerRoom('');setView('home');history.replaceState(null,'',location.pathname);await reloadAuth();
  },[auth?.scope,reloadAuth]);
  useEffect(() => {
    if (!signedIn) {
      setConnections([]); setConnectionsReady(false); setConnectionsError("");
      return;
    }
    void Promise.all([reloadConnections(), loadLibrary()]).catch((e) =>
      showToast(errorMessage(e)),
    );
  }, [
    signedIn,
    auth?.user?.id,
    auth?.activeProfileId,
    reloadConnections,
    loadLibrary,
    showToast,
  ]);
  // Remember what this viewer's start-up reads, so the next visit can ask while the app's code loads.
  const libraryLoaded = rawLibrary !== blankLibrary;
  const starsKey = (rawLibrary.stars || []).map(star => `${star.connectionId}:${star.kind}:${star.id}`).join(",");
  useEffect(() => {
    if (!auth) return;
    if (!auth.user) { startupRequests.forget(); return; }
    if (!signedIn || !connectionsReady || connectionsError || !libraryLoaded) return;
    let stale = false;
    void homeReads(connections, rawLibrary.stars || [], loadHomeConnection).then(paths => { if (!stale) startupRequests.remember(paths); });
    return () => { stale = true; };
  }, [auth, signedIn, connectionsReady, connectionsError, connections, libraryLoaded, starsKey]);
  useEffect(() => {
    if (!signedIn) return;
    const refreshWhenVisible = () => {
      if (document.visibilityState !== "visible") return;
      void reloadAuth().catch(()=>{});
      void reloadPreferences();
      void loadLibrary().catch(() => {});
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [signedIn, loadLibrary, reloadAuth, reloadPreferences]);
  useEffect(() => {
    setNextEpisode(undefined);setPreviousEpisode(undefined);setSeriesEpisodes([]);setEpisodesError('');setEpisodesLoading(false);
    if (!signedIn || player?.type !== "episode" || !player.connectionId) return;
    const controller = new AbortController();setEpisodesLoading(true);
    void showEpisodes(episodesPath(player),path=>api<EpisodeCatalog>(path,undefined,undefined,controller.signal),
      result=>{if(!controller.signal.aborted){setNextEpisode(result.next||undefined);setPreviousEpisode(result.previous||undefined);setSeriesEpisodes(result.items);}})
      .catch(e=>{if(!controller.signal.aborted)setEpisodesError(errorMessage(e));})
      .finally(()=>{if(!controller.signal.aborted)setEpisodesLoading(false);});
    return()=>controller.abort();
  },[signedIn,player?.id,player?.connectionId,player?.type]);
  async function updateAutoplay(autoPlayNext: boolean) {
    await updatePreferences({ autoPlayNext });
  }
  async function updateYouTubeShorts(hideYouTubeShorts: boolean) {
    await updatePreferences({ hideYouTubeShorts });
  }
  async function updateSkipSponsors(skipSponsors: boolean) {
    await updatePreferences({ skipSponsors });
  }
  async function updateCarMode(carMode: 'off' | '720' | '480') {
    await updatePreferences({ carMode });
  }
  async function updateHomeLayout(homeLayout: { order: string[]; hidden: string[] } | null) {
    await updatePreferences({ homeLayout });
  }
  useEffect(() => {
    const id = setTimeout(() => {
      setQuery(search.trim());

    }, 300);
    return () => clearTimeout(id);
  }, [search]);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(""), 6500);
    return () => clearTimeout(id);
  }, [toast]);
  useEffect(() => {
    if (searchOpen) searchRef.current?.focus();
  }, [searchOpen]);
  useEffect(() => {
    const restoreView = () => {
      setView(initialView());
      setBrowseParent(undefined);
      setSearch("");
      setQuery("");
      setSearchOpen(false);
    };
    window.addEventListener("popstate", restoreView);
    return () => window.removeEventListener("popstate", restoreView);
  }, []);
  useEffect(() => {
    if (!roomId || !signedIn || remoteMode || approval) return;
    const events = new EventSource(
      `/api/remote/events?roomId=${encodeURIComponent(roomId)}`,
    );
    events.onmessage = (e) => {
      try {
        const command = JSON.parse(e.data);
        if(command.command === "queue-changed") {void loadLibrary().catch(()=>{});return;}
        if(command.command === "load" && command.item) { setPlayerIdentity(libraryIdentity);setRemoteLoadId(n=>n+1);const settings:PlaybackSettings=command.startOver?{startOver:true}:{};setPlayerSettings(settings);askAheadLatest(command.item);beginAnewLatest(command.item,settings);setGuideOf(null);setPlayer(command.item);void loadLibrary().catch(()=>{});return;}
        window.dispatchEvent(
          new CustomEvent("aperture:remote", { detail: command }),
        );
      } catch {
        /* Heartbeats contain no command. */
      }
    };
    events.addEventListener("paired", () => {
      setScreenPaired(true);
      setPairOpen(false);
      showToast("Phone remote connected. Choose a video on your phone.");
    });
    events.addEventListener("ready",event=>{
      try{setScreenPaired(JSON.parse((event as MessageEvent).data).paired===true);}catch{/* Reconnect will provide fresh pairing state. */}
    });
    events.onerror = () =>
      !rearScreen&&showToast(
        "Reconnecting your phone remote…",
      );
    return () => events.close();
  }, [roomId, signedIn, showToast, auth?.activeProfileId,libraryIdentity,loadLibrary,rearScreen,remoteMode,approval]);
  useEffect(() => {
    if (!roomId || !signedIn || remoteMode || approval) return;
    const controller = new AbortController();
    let pending = false, reported = false;
    const publish = async () => {
      if (pending) return;
      pending = true;
      const state = player && remoteSnapshot.current?.key === itemKey(player) ? remoteSnapshot.current.state : {...idleRemotePlayback, phase: player ? 'loading' as const : 'idle' as const};
      try { await api('/remote/state', {roomId, item:player, state}, undefined, controller.signal); reported=false; }
      catch (reason) { if (!controller.signal.aborted && !reported) {reported=true;showToast(errorMessage(reason));} }
      finally { pending = false; }
    };
    void publish();
    // Every second only while a paired phone follows something playing; otherwise a slow beat.
    const timer = window.setInterval(publish, remoteReportInterval(!!player, screenPaired));
    return () => {controller.abort(); window.clearInterval(timer);};
  }, [roomId, signedIn, player, showToast,remoteMode,approval,screenPaired]);
  function navigate(next: View) {
    if(signedIn && ['history','list'].includes(next))void loadLibrary().catch(e=>showToast(errorMessage(e)));
    setBrowseParent(undefined);
    if(next === "apps") { setYouTubeChannel(undefined); setYouTubeLive(false); }
    setView(next);
    const params = new URLSearchParams(location.search);
    params.set("view", next);
    if (next !== "remote") params.delete("remote");
    if (next !== "settings") params.delete("section");
    const url = `${location.pathname}?${params}${location.hash}`;
    if (url !== `${location.pathname}${location.search}${location.hash}`) {
      if (view === "settings" || next === "settings") history.pushState(history.state, "", url);
      else history.replaceState(history.state, "", url);
    }
    setSearch("");
    setQuery("");



    setSearchOpen(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  function editCameras() {
    const url = new URL(location.href);
    url.searchParams.set("section", "cameras");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
    navigate("settings");
  }
  function openFullscreen() {
    // Keep account approval and pairing credentials out of the Theater redirect.
    const returnUrl = new URL('/', location.origin);
    returnUrl.searchParams.set('view', view);
    location.assign(`https://www.youtube.com/redirect?q=${encodeURIComponent(returnUrl.href)}`);
  }
  function pairPhone() {
    if (!signedIn) { showToast("Sign in to pair your phone."); return; }
    beginPlaybackGesture();
    setPairOpen(true);
  }
  function signIn() {
    setPreview(false);
    setPlayer(null);
    setControllerRoom("");
    setRoomId("");
    closePlaybackAudio();
    const params = new URLSearchParams(location.search);
    params.delete("preview");
    history.replaceState(
      null,
      "",
      `${location.pathname}${params.size ? `?${params}` : ""}${location.hash}`,
    );
  }
  function browse(c: Connection) {
    setBrowseParent(undefined); setYouTubeChannel(undefined);setYouTubeLive(false);setBrowseCategory('');
    setSelectedConnection(c);


    setKind("all");


    setSearch("");
    setView(c.type === "youtube" ? "apps" : "catalog");
    window.scrollTo({ top: 0 });
  }
  function connect(type?: string) {
    if (!signedIn) {
      if (preview) {
        showToast("Sign in to save your connections.");
      }
      setPreview(false);
      return;
    }
    setInitialConnection(type);
    navigate("connections");
  }
  const saveProgress = useCallback(
    (item: MediaItem, seconds: number, duration: number, state: "playing" | "paused" | "stopped" = "stopped") => {
      // What a camera shows is nothing to go on with later.
      if (signedIn && playerIdentity && item.providerType !== 'camera') void saveLibraryProgress(playerIdentity, item, seconds, duration, state);
    },
    [signedIn, playerIdentity, saveLibraryProgress],
  );
  useEffect(()=>{setControllerRoom("");setRoomId("");setScreenPaired(false);},[auth?.user?.id,auth?.activeProfileId]);
  // The same functions on every render, so the cards on a page are not all drawn again with it.
  const askAheadLatest = useStableCallback(askAhead), beginAnewLatest = useStableCallback(beginAnew);
  const openItem = useStableCallback(open), inspectItem = useStableCallback(inspect);
  const cardActions = useMemo(() => ({ onDetails: inspectItem, onPlay: openItem }), [inspectItem, openItem]);
  function inspect(item:MediaItem) {seriesOpenRequest.current?.abort();setDetails(item);}
  /** Asks for a live channel before the player is drawn; with the settings the player will ask with. */
  function askAhead(item: MediaItem, settings:PlaybackSettings = {}) {
    if(player&&itemKey(player)===itemKey(item))return;
    // Behind a greeting the channel is asked for when the player opens, not to run while nobody sees it.
    if(nextPlayTurn(player?playTurn:'closed',true,auth?.greeting)==='greeting')return;
    const carMode=effectiveCarMode(carModeChannel(item),preferencesReady?preferences.carMode:undefined);
    askLive(item,{...settings,...(carMode?{carMode}:{})});
  }
  /** The player goes on with the title it has. Chosen to begin at 0:00, or when it is over or has failed, that title is opened again. */
  function beginAnew(item: MediaItem, settings:PlaybackSettings) {
    const said=remoteSnapshot.current;
    if(player&&itemKey(player)===itemKey(item)&&(settings.startOver||said?.key===itemKey(item)&&['ended','error'].includes(said.state.phase)))setChosenAgain(n=>n+1);
  }
  function open(item: MediaItem, settings:PlaybackSettings = {}) {
    seriesOpenRequest.current?.abort();
    if(item.type==='series') {
      if(!rearScreen)beginPlaybackGesture();
      const controller=new AbortController(),identity=activeLibraryRef.current;seriesOpenRequest.current=controller;
      void api<EpisodeCatalog>(episodesPath(item),undefined,undefined,controller.signal).then(({items})=>{
        if(controller.signal.aborted||identity!==activeLibraryRef.current)return;
        const recent=library.progress.find(p=>p.seconds>0&&(!p.duration||p.seconds/p.duration<.97)&&items.some(i=>itemKey(i)===itemKey(p.item)));
        const episode=items.find(i=>recent&&itemKey(i)===itemKey(recent.item))||items.find(i=>(i.resumeSeconds||0)>0&&!i.watched)||items.find(i=>!i.watched&&!library.progress.some(p=>itemKey(p.item)===itemKey(i)&&p.duration>0&&p.seconds/p.duration>=.97))||items[0];
        if(episode)open(episode,settings);else showToast('No episodes available for this series.');
      }).catch(e=>{if(!controller.signal.aborted)showToast(errorMessage(e));});return;
    }
    if (item.type === "folder") {
      setBrowseParent(item);
      if (item.connectionId) {
        const connection = connections.find((c) => c.id === item.connectionId);
        if (connection) setSelectedConnection(connection);
        setView("catalog");


        setSearch("");

      }
      return;
    }
    if(activeRemoteRoom) {
      void api('/remote/command',{roomId:activeRemoteRoom,command:'load',item,...(settings.startOver?{startOver:true}:{})}).then(()=>showToast(`Opening ${item.title} on your paired screen.`)).catch(e=>showToast(errorMessage(e)));return;
    }
    if(remoteMode){showToast("Connect a screen before choosing a title.");return;}
    askAhead(item,settings);
    if(!rearScreen)beginPlaybackGesture();
    setPlayerIdentity(libraryIdentity);
    beginAnew(item,settings);
    setPlayerSettings(settings);
    setPlayer(item);
  }
  const filter = (items: MediaItem[]) => {
    const visible = filterYouTubeItems(items, hideYouTubeShorts, connections, rawLibrary.progress);
    return query
      ? visible.filter((i) =>
          `${i.title} ${i.source} ${i.categoryLabel || i.category || ""}`
            .toLowerCase()
            .includes(query.toLowerCase()),
        )
      : visible;
  };
  const progressFor = (item: MediaItem) => {
    const p = library.progress.find((p) => itemKey(p.item) === itemKey(item));
    return p && p.duration > 0 ? (p.seconds / p.duration) * 100 : undefined;
  };
  const cards = (items: MediaItem[]) => (
    <div className="catalog-grid">
      {filterYouTubeItems(items, hideYouTubeShorts, connections, rawLibrary.progress).map((item) => (
        <div key={itemKey(item)}>
          <Card
            item={item}
            onOpen={openItem}
            onFavorite={favorite}
            saved={favorites.has(itemKey(item))}
            progress={progressFor(item)}
          />
          <ProgramButton item={item} onGuide={setGuideOf} />
        </div>
      ))}
    </div>
  );
  const camera = player?.providerType === 'camera' ? cameras.findIndex(({ id }) => id === player.id) : -1;
  const queueNavigation = player ? visibleQueueNeighbors(rawLibrary.queue || [], player, hideYouTubeShorts, connections, rawLibrary.progress) : null;
  // A greeting that goes before what is played: the player opens once it is over.
  const nextTurn=nextPlayTurn(playTurn,!!player,auth?.greeting);
  if(nextTurn!==playTurn)setPlayTurn(nextTurn);
  const held=nextTurn==='greeting';
  const greetingView=auth?.greeting&&!remoteMode&&<Suspense fallback={null}><Greeting key={auth.greeting.id} open={auth.greeting.moment==='play'?held:!player} holding={held} onDone={shown=>{
    if(held)setPlayTurn('playing');
    if(shown||!held)setAuth(value=>value&&{...value,greeting:shown?greetingShown(value.greeting):undefined});
  }}/></Suspense>;
  const programs=useProgramsAround(signedIn?player:null);
  const playerView=player&&!held&&<Suspense fallback={rearScreen?<div className="rear-opening-player"><Busy label="Opening player"/></div>:<Busy label="Opening player"/>}>
    <Player key={rearScreen?`${playerProfileId}:remote:${remoteLoadId}`:playerProfileId||"player"}
      item={player} chosen={chosenAgain} remoteOnly={rearScreen} settings={playerSettings}
      episodes={seriesEpisodes} episodesLoading={episodesLoading} episodesError={episodesError}
      previous={camera >= 0 ? cameras[camera - 1] : preferencesReady ? (queueNavigation?.inQueue ? queueNavigation.previous : previousEpisode ?? programs.previous) : undefined}
      resume={(()=>{const saved=rawLibrary.progress.find(p=>itemKey(p.item)===itemKey(player));return saved&&saved.duration>0&&saved.seconds/saved.duration<.97?saved.seconds:0;})()}
      onClose={()=>{setPlayer(null);if(!rearScreen)closePlaybackAudio();}}
      onRemoteState={state=>{remoteSnapshot.current={key:itemKey(player),state};}}
      onProgress={saveProgress}
      onGuide={()=>setGuideOf(channelOf(player))}
      saved={rawLibrary.favorites.some(saved=>itemKey(saved)===itemKey(player))} onSave={player.providerType==='camera'?undefined:()=>void favorite(player)}
      next={camera >= 0 ? cameras[camera + 1] : preferencesReady ? (queueNavigation?.inQueue ? queueNavigation.next : nextEpisode ?? programs.next) : undefined}
      autoPlayNext={preferencesReady && (!!queueNavigation?.inQueue || preferences.autoPlayNext)}
      defaultCarMode={preferencesReady ? preferences.carMode : undefined}
      skipSponsors={preferencesReady && preferences.skipSponsors}
      onNext={item=>open(item)}/>
  </Suspense>;
  if (rearScreen)return <><Suspense fallback={<div className="boot"><Brand/></div>}><RearScreen auth={auth} roomId={roomId} paired={screenPaired} onPairState={setScreenPaired} onAuth={setAuth} onDisconnect={disconnectRearRemote} serverError={fatal}/></Suspense>{playerView}{greetingView}</>;
  if (fatal)
    return (
      <div className="fatal">
        <Brand />
        <Empty title={remoteLink?"This remote link couldn’t connect":"Your server is taking a moment"}>
          {fatal}
          <br />
          {remoteLink?"Scan a new QR code from your screen.":"Start the TesPlay server, then refresh."}
        </Empty>
        <button className="button primary" onClick={() => location.reload()}>
          <RefreshCw size={17} />
          Try again
        </button>
      </div>
    );
  if (!auth)
    return (
      <div className="boot">
        <Brand />
        <Busy label="Opening your cinema" />
      </div>
    );
  if (!auth.user)
    return (
      <AuthScreen
        auth={auth}
        onAuth={(a) => {
          setAuth(a);
          setPreview(false);
        }}
      />
    );
  const opening = <div className="boot"><Brand /><Busy label="Opening your cinema" /></div>;
  if (approval && auth.user && !rearScreen)
    return (
      <Suspense fallback={opening}>
      <DeviceApproval
        {...approval}
        onRemoteConnected={finishRemoteApproval}
        onDone={() => {
          history.replaceState(null, "", location.pathname);
          setApproval(null);
          setView("home");
        }}
      />
      </Suspense>
    );
  if(remoteMode)return <><Suspense fallback={opening}><Remote hideYouTubeShorts={hideYouTubeShorts} key={auth.activeProfileId} auth={auth} onAuth={setAuth} onExit={exitRemote} onSessionLost={reloadAuth} room={activeRemoteRoom} setRoom={setControllerRoom} connections={connections} library={rawLibrary} onOpen={openItem} onFavorite={favorite} onStar={star} onAddQueue={item=>updateQueue('add',item)} onClearQueue={()=>updateQueue('clear')} onRemoveQueue={item=>updateQueue('remove',item)} onReloadLibrary={loadLibrary}/></Suspense>{toast&&<div className="toast" role="status">{toast}</div>}</>;
  return (
    <MediaDetailsContext.Provider value={cardActions}><div className="app-shell" data-navigation-overlay={view === "home" && !searchOpen && !controllerRoom}>
      {controllerRoom&&<div className="remote-casting-bar" role="status"><Smartphone size={16}/><span>Select a video to play on your paired screen</span><button className="text-button" onClick={()=>navigate('remote')}>Controls</button><button className="text-button" onClick={()=>setControllerRoom('')}>Disconnect</button></div>}
      <Navigation view={view} phone={phone} signedIn={signedIn} searchOpen={searchOpen} profileOpen={profileOpen} hidden={hiddenDestinations} onNavigate={navigate}
        onSearch={()=>{setSearchOpen(value=>!value);if(searchOpen){setSearch('');setQuery('');}}}
        onRemote={()=>signedIn?navigate('remote'):signIn()} onProfile={()=>setProfileOpen(true)} onSignIn={signIn}/>
      {searchOpen && (
        <div className="search-bar">
          <Search size={20} />
          <input
            ref={searchRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search your library…"
            aria-label="Search titles"
          />
          <button
            className="icon-button"
            aria-label="Close search"
            onClick={() => {
              setSearchOpen(false);
              setSearch("");setQuery("");
            }}
          >
            <X size={19} />
          </button>
        </div>
      )}
      <main>
        {searchOpen&&query&&<Suspense fallback={<Busy label="Searching your libraries…"/>}><GlobalSearch hideYouTubeShorts={hideYouTubeShorts} key={auth.activeProfileId} query={query} connections={connections} library={rawLibrary} onOpen={openItem} onFavorite={favorite} onChannel={(c,channel)=>{browse(c);setYouTubeChannel(channel);setSearchOpen(false);setSearch('');setQuery('');}}/></Suspense>}
        <div hidden={searchOpen&&!!query}>
        {view === "home" && (
          <Suspense fallback={<Busy label="Loading your home…" />}>
            <Home cameras={cameras} camerasPaused={!!player} hideYouTubeShorts={hideYouTubeShorts} cacheIdentity={`${auth.user.id}:${auth.activeProfileId}`} key={auth?.activeProfileId || "preview"} connections={connections} library={rawLibrary} signedIn={signedIn} query={query} connectionsReady={connectionsReady} connectionsError={connectionsError} onReloadConnections={reloadConnections} canManage={auth.user.canManageConnections ?? auth.user.role === "owner"} homeLayout={preferencesReady ? preferences.homeLayout : undefined} onHomeLayout={updateHomeLayout}
              onOpen={openItem} onFavorite={favorite} onDetails={inspectItem} onConnect={connect} onNavigate={navigate}
              onBrowse={(c, parent, nextKind, channel, category) => { browse(c); if (parent) open(parent); else if (nextKind) setKind(nextKind); if(channel) setYouTubeChannel(channel);if(c.type === 'youtube' && nextKind === 'live')setYouTubeLive(true);if(category)setBrowseCategory(category); }} />
          </Suspense>
        )}
        {view === "connections" && !(auth.user.canManageConnections ?? auth.user.role === "owner") && <section className="page-section"><div className="page-heading"><div><span className="eyebrow">Shared with you</span><h1>Your connections</h1><p>Your server owner manages these libraries and their settings.</p></div></div><div className="shared-connections">{connections.map(c=><button className="button ghost" key={c.id} onClick={()=>browse(c)}>{c.type==="youtube"?"YouTube":c.name}<ArrowRight size={17}/></button>)}</div>{!connections.length&&<Empty title="No libraries shared yet">Your server owner can give your account access in Accounts & access.</Empty>}</section>}
        {view === "connections" && (auth.user.canManageConnections ?? auth.user.role === "owner") && (
          <Suspense fallback={<Busy label="Loading your connections…" />}>
          <Connections
            connections={connections}
            onRefresh={refreshManagedConnections}
            onBrowse={browse}
            initialType={initialConnection}
            onInitialUsed={() => setInitialConnection(undefined)}
            preview={!signedIn}
            onSignIn={signIn}
          />
          </Suspense>
        )}
        {["movies","series","live","catalog"].includes(view) && (
          <Suspense fallback={<Busy label="Loading your libraries…"/>}>
            <LibraryBrowser hideYouTubeShorts={hideYouTubeShorts} key={`${auth.activeProfileId}:${view}:${selectedConnection?.id||"all"}`} mode={view as "movies"|"series"|"live"|"catalog"} selectedConnection={selectedConnection} initialParent={browseParent} initialKind={kind} initialCategory={browseCategory} connections={connections} library={rawLibrary} query={query} onOpen={openItem} onFavorite={favorite} onStar={star} onConnect={()=>navigate("connections")} onYouTube={()=>navigate("apps")} onGuide={setGuideOf}/>
          </Suspense>
        )}
        {view === "list" && (
          <section className="page-section">
            <div className="page-heading">
              <div>
                <span className="eyebrow">Save it for later</span>
                <h1>My list</h1>
                <p>A few things to look forward to.</p>
              </div>
              <span className="count-pill">
                {library.favorites.length} titles
              </span>
            </div>
            {library.favorites.length ? (
              groupMyList(filter(library.favorites)).map((group) => (
                <section className="my-list-group" key={group.id}>
                  <h2>{group.title}</h2>
                  {cards(group.items)}
                </section>
              ))
            ) : (
              <Empty
                title="Your next favorites live here"
                action={
                  <button
                    className="button primary"
                    onClick={() => navigate("home")}
                  >
                    Find something to watch <ArrowRight size={18} />
                  </button>
                }
              >
                Tap the plus on a title to keep it for your next break.
                {!signedIn && " Sign in to save your list."}
              </Empty>
            )}
          </section>
        )}
        {view === "history" && (
          <section className="page-section">
            <div className="page-heading">
              <div>
                <span className="eyebrow">Your recent watches</span>
                <h1>Watch history</h1>
                <p>
                  {activeProfile?.name || "Your profile"}’s playback history and
                  saved progress.
                </p>
              </div>
              <span className="count-pill" aria-live="polite">
                {historyShown < historyTotal ? `${historyShown} of ` : ""}
                {historyTotal} {historyTotal === 1 ? "title" : "titles"}
              </span>
            </div>
            {historyTotal ? (
              <div className="catalog-grid" id="watch-history-grid">
                {library.progress.slice(0, historyLimit).map((entry) => (
                  <div key={itemKey(entry.item)}>
                    <Card
                      item={entry.item}
                      onOpen={openItem}
                      onFavorite={favorite}
                      saved={favorites.has(itemKey(entry.item))}
                      progress={entry.duration > 0 ? (entry.seconds / entry.duration) * 100 : undefined}
                    />
                    <div className="history-meta">
                      <span>
                        {entry.duration > 0
                          ? entry.seconds / entry.duration >= 0.97
                            ? "Finished"
                            : `${Math.floor(entry.seconds / 60)} of ${Math.ceil(entry.duration / 60)} min`
                          : "Recently played"}
                      </span>
                      <time dateTime={entry.updatedAt}>
                        {new Date(entry.updatedAt).toLocaleDateString(
                          undefined,
                          { month: "short", day: "numeric" },
                        )}
                      </time>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <Empty
                icon={<Clock size={34} />}
                title={
                  signedIn
                    ? "Your story starts here"
                    : "Sign in to keep your history"
                }
                action={
                  <button
                    className="button primary"
                    onClick={signedIn ? () => navigate("home") : signIn}
                  >
                    {signedIn ? "Find something to watch" : "Sign in"}
                  </button>
                }
              >
                Titles appear here when you start watching. Your place is saved
                automatically.
              </Empty>
            )}
            {historyShown < historyTotal && (
              <div className="pagination">
                <button
                  className="button ghost"
                  aria-controls="watch-history-grid"
                  onClick={() => setHistoryLimit(limit => limit + HISTORY_PAGE_SIZE)}
                >
                  Show {Math.min(HISTORY_PAGE_SIZE, historyTotal - historyShown)} more
                </button>
              </div>
            )}
          </section>
        )}
        {view === "apps" && (
          <Suspense fallback={<Busy label="Loading YouTube…" />}>
            <YouTubeHub key={auth.activeProfileId || "preview"} hideYouTubeShorts={hideYouTubeShorts} cacheIdentity={`${auth.user.id}:${auth.activeProfileId}`} connections={connections} library={rawLibrary} onOpen={openItem} onFavorite={favorite} canManage={auth.user.canManageConnections ?? auth.user.role === "owner"} onReloadConnections={reloadConnections}
              onConnect={() => connect(connections.some(c => c.type === "youtube") ? undefined : "youtube")} initialConnectionId={selectedConnection?.type === "youtube" ? selectedConnection.id : undefined} initialChannel={youtubeChannel} initialLive={youtubeLive} onStar={star} onClearQueue={()=>void updateQueue("clear").catch(e=>showToast(errorMessage(e)))} onRemoveQueue={item=>void updateQueue("remove",item).catch(e=>showToast(errorMessage(e)))} />
          </Suspense>
        )}
        {view === "cameras" && <section className="page-section">
          <div className="page-heading"><div><span className="eyebrow">Your cameras</span><h1>Home security</h1></div>{auth.user.role === "owner" && <button className="button ghost small" onClick={editCameras}>Edit cameras</button>}</div>
          {cameras.length ? <CameraGrid cameras={cameras} paused={!!player} onOpen={openItem} /> : <Empty title="No cameras here">Cameras belong to the server owner's profile they were added in.</Empty>}
        </section>}
        {view === "settings" && <Suspense fallback={<Busy label="Loading settings…"/>}><SettingsDashboard preferencesReady={preferencesReady} onHideYouTubeShorts={updateYouTubeShorts} onSkipSponsors={updateSkipSponsors} onReloadPreferences={reloadPreferences} auth={auth} connections={allConnections} preferences={preferences} preferencesBusy={preferencesBusy} profileBusy={profileBusy} onAutoplay={updateAutoplay} onCarMode={updateCarMode} onRemovedCurrent={reloadAuth} onReloadConnections={refreshManagedConnections} onBrowse={browse} onManageProfiles={()=>setProfileOpen(true)} onSwitchProfile={async id=>{
          setProfileBusy(true);try{await api(`/profiles/${id}/select`,{});await reloadAuth();setPlayer(null);}catch(e){showToast(errorMessage(e));}finally{setProfileBusy(false);}
        }} phone={phone} onFullscreen={openFullscreen} onRemote={()=>navigate('remote')} onPairPhone={pairPhone} onHistory={()=>navigate('history')} onSignOut={async()=>{await api('/auth/logout',{});forgetKeptPages();setPlayer(null);setRoomId('');setControllerRoom('');closePlaybackAudio();await reloadAuth();setView('home');}} onToast={showToast} initialConnection={initialConnection} onInitialUsed={()=>setInitialConnection(undefined)}/></Suspense>}
        </div>
      </main>
      <footer className="app-footer">
        <div>
          <Brand />
          <span>Your screen. Your stories.</span>
        </div>
        <nav aria-label="Additional navigation">
          <button onClick={() => navigate("connections")}>
            <Cable size={16} />
            Connections
          </button>
          <button onClick={() => navigate("history")}>
            <Clock size={16} />
            History
          </button>
          <button onClick={() => navigate("settings")}>
            <Settings size={16} />
            Settings
          </button>
        </nav>
        <span className="footer-note">
          Personal cinema
        </span>
      </footer>
      {toast && (
        <div className="toast" role="status">
          <Info size={18} />
          {toast}
          <button
            className="icon-button"
            aria-label="Dismiss notification"
            onClick={() => setToast("")}
          >
            <X size={17} />
          </button>
        </div>
      )}
      {details&&<Suspense fallback={<Busy label="Opening title details"/>}><MediaDetails key={itemKey(details)} item={details} saved={favorites.has(itemKey(details))} onClose={()=>setDetails(null)} onFavorite={favorite} onPlay={(item,settings)=>{open(item,settings);setDetails(null);}}/></Suspense>}
      {playerView}
      {pairOpen && (
        <Suspense fallback={null}>
          <PairRemote onClose={() => setPairOpen(false)} onReady={setRoomId} />
        </Suspense>
      )}
      {deleteProfileId&&<Modal title="Remove this profile?" onClose={()=>{if(!profileBusy)setDeleteProfileId(null);}}><p>{auth.profiles.find(p=>p.id===deleteProfileId)?.name}’s viewing history, watchlist, playlist and saved preferences will be removed. This cannot be undone.</p><div className="form-actions"><button className="button danger" disabled={profileBusy} onClick={async()=>{setProfileBusy(true);try{await api(`/profiles/${deleteProfileId}`,{},'DELETE');if(deleteProfileId===auth.activeProfileId){setPlayer(null);setRoomId('');setControllerRoom('');setView('home');}await reloadAuth();setDeleteProfileId(null);showToast('Profile removed.');}catch(e){showToast(errorMessage(e));}finally{setProfileBusy(false);}}}>{profileBusy?'Removing…':'Remove profile'}</button><button className="button ghost" disabled={profileBusy} onClick={()=>setDeleteProfileId(null)}>Cancel</button></div></Modal>}
      {profileOpen && (
        <Modal title="Who’s watching?" onClose={() => setProfileOpen(false)}>
          <p className="form-help">
            Your watchlist and progress follow your profile.
          </p>
          <div className="profile-grid">
            {auth.profiles.map((p) => (
              <div className="profile-choice-row" key={p.id}><button
                className={`profile-choice ${p.id === auth.activeProfileId ? "selected" : ""}`}
                key={p.id}
                disabled={profileBusy}
                onClick={async () => {
                  setProfileBusy(true);
                  try {
                    await api(`/profiles/${p.id}/select`, {});
                    await reloadAuth();
                    setProfileOpen(false);
                    setPlayer(null);
                    setView("home");
                  } catch (e) {
                    showToast(errorMessage(e));
                  } finally {
                    setProfileBusy(false);
                  }
                }}
              >
                <span className="avatar" style={{ background: p.color }}>
                  {p.name.slice(0, 1).toUpperCase()}
                </span>
                <span>{p.name}</span>
                {p.id === auth.activeProfileId && <Check size={16} />}
              </button><button className="text-button profile-remove" disabled={profileBusy||auth.profiles.length<2} onClick={()=>{setProfileOpen(false);setDeleteProfileId(p.id);}} aria-label={`Remove ${p.name} profile`}>Remove</button></div>
            ))}
          </div>
          <form
            className="profile-form"
            onSubmit={async (e) => {
              e.preventDefault();
              setProfileBusy(true);
              try {
                await api("/profiles", {
                  name: profileName,
                  color: ["#bd7056", "#5269ae", "#658a73", "#9169a9"][
                    auth.profiles.length % 4
                  ],
                });
                await reloadAuth();
                setProfileName("");
              } catch (err) {
                showToast(errorMessage(err));
              } finally {
                setProfileBusy(false);
              }
            }}
          >
            <label>
              Add a profile
              <input
                required
                value={profileName}
                onChange={(e) => setProfileName(e.target.value)}
                placeholder="Name"
                maxLength={40}
              />
            </label>
            <button className="button ghost" disabled={profileBusy}>
              <Plus size={17} />
              Add
            </button>
          </form>
        </Modal>
      )}
      {guideOf && <Suspense fallback={<Modal title={guideOf.title} onClose={()=>setGuideOf(null)}><Busy label="Loading programs"/></Modal>}><ChannelGuide key={itemKey(guideOf)} channel={guideOf} playing={player} onClose={()=>setGuideOf(null)} onOpen={(item,settings)=>{setGuideOf(null);open(item,settings);}}/></Suspense>}
      {greetingView}
    </div></MediaDetailsContext.Provider>
  );
}
