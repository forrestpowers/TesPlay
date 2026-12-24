import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Search, Play, Users, Clock, ListVideo, Sparkles, ChevronLeft, ChevronRight, ArrowRight, Star, X, House, Radio, LoaderCircle } from 'lucide-react';
import { api, errorMessage, youtubeId } from './api';
import { Busy, Card, Empty, RefreshButton, YouTubeLogo } from './components';
import type { Connection, Library, MediaItem, Starred } from './types';
import { itemKey } from './types';
import { filterLibraryForYouTubeVisibility, filterYouTubeItems } from './youtube-visibility';
import { LIVE_TITLES, append, isOnAir, keepPictures, mergeLiveGroups, newestFirst, readKeptPage, recentlySeen, writeKeptPage } from './youtube-pages';
import type { LiveGroup, SeenLive } from './youtube-pages';
import YouTubeSignIn from './YouTubeSignIn';
type Pane = 'home' | 'live' | 'favorites' | 'suggestions' | 'subscriptions' | 'playlists' | 'history' | 'search';
type Collection = { id:string;title:string;thumbnail?:string;videoCount?:number;subtitle?:string };
type Result = {items?:MediaItem[];channels?:Collection[];playlists?:Collection[];groups?:LiveGroup[];live?:MediaItem[];nextPageToken?:string|null;partial?:boolean;notice?:string;waiting?:number};
/** What one screen of the hub shows: a tab, a channel or a playlist, with every page loaded so far. */
type Page = {screen:string;items:MediaItem[];collections:Collection[];groups:LiveGroup[];live:MediaItem[];next:string|null;partial:boolean;notice:string;waiting:number;starred:ReadonlySet<string>;/** From an earlier visit; the new answer is on its way. */kept?:boolean;/** An answer's first page, worth keeping for the next visit. */first?:boolean};
const blank=(screen:string):Page=>({screen,items:[],collections:[],groups:[],live:[],next:null,partial:false,notice:'',waiting:0,starred:new Set()});
const tabs=[['home','Home',House],['live','Live',Radio],['favorites','Favorites',Star],['suggestions','Latest',Sparkles],['subscriptions','Subscriptions',Users],['playlists','Playlists',ListVideo],['history','Watched',Clock],['search','Search',Search]] as const;
const paths:Record<Pane,string>={home:'home',live:'live',favorites:'favorites',suggestions:'feed',subscriptions:'subscriptions',playlists:'playlists',search:'search',history:'history'};
/** Where broadcasts taken out of a tab's videos are listed on the Live tab. */
const seenOn:Partial<Record<Pane,LiveGroup['id']>>={home:'more',suggestions:'subscriptions',favorites:'favorites'};
const SHOWN_FAVORITES=8;

function ChannelTile({value,detail,playlist,onAir,favorite,busy,onOpen,onStar}:{value:Collection;detail:string;playlist?:boolean;onAir?:boolean;favorite?:boolean;busy?:boolean;onOpen:()=>void;onStar?:()=>void}) {
  return <div className="youtube-channel-entry"><button className={`youtube-channel ${playlist?'youtube-playlist':''}`} onClick={onOpen}>{value.thumbnail?<img src={value.thumbnail} alt="" loading="lazy"/>:<span className="youtube-channel-fallback"><Users/></span>}<span><strong>{value.title}</strong><small className={onAir?'on-air':undefined}>{detail}</small></span>{playlist&&<Play size={17}/>}</button>{onStar&&<button className={`icon-button channel-star ${favorite?'selected':''}`} aria-label={`${favorite?'Remove':'Add'} ${value.title} ${favorite?'from':'to'} favorites`} aria-pressed={!!favorite} disabled={busy} onClick={onStar}><Star size={20} fill={favorite?'currentColor':'none'}/></button>}</div>;
}

export default function YouTubeHub({connections,library:rawLibrary,hideYouTubeShorts = false,remoteOnly = false,cacheIdentity = '',onOpen,onFavorite,onConnect,onStar,onClearQueue,onRemoveQueue,initialConnectionId,initialChannel,initialLive=false,canManage=false,onReloadConnections}: {
  connections:Connection[];library:Library;hideYouTubeShorts?:boolean;/** A browser that is signed in as a remote only: the server gives it no Live or Favorites videos. */remoteOnly?:boolean;/** The account and profile that pages of an earlier visit belong to; without one, nothing is kept. */cacheIdentity?:string;onOpen:(item:MediaItem)=>void;onFavorite:(item:MediaItem)=>void;onConnect:()=>void;onStar:(value:Starred)=>void|Promise<void>;onClearQueue:()=>void;onRemoveQueue:(item:MediaItem)=>void;initialConnectionId?:string;initialChannel?:Collection;/** Start on the Live tab. */initialLive?:boolean;canManage?:boolean;onReloadConnections?:()=>Promise<void>;
}) {
  const library=useMemo(()=>filterLibraryForYouTubeVisibility(rawLibrary,hideYouTubeShorts,connections),[rawLibrary,hideYouTubeShorts,connections]);
  const accounts=connections.filter(c=>c.type==='youtube');
  const [accountId,setAccountId]=useState(initialConnectionId||accounts[0]?.id||'');
  const c=accounts.find(a=>a.id===accountId)||accounts[0];
  // No YouTube connection yet, or an on-screen one that is not signed in: show the phone sign-in page.
  const showSignIn=!c||!c.oauthAuthorized;
  const createConnection=useCallback(async()=>{const r=await api<{connection:Connection}>('/connections',{type:'youtube',name:'YouTube',config:{authMode:'innertube'}});await onReloadConnections?.();return r.connection;},[onReloadConnections]);
  const signedIn=useCallback(async()=>{await onReloadConnections?.();},[onReloadConnections]);
  const [pane,setPane]=useState<Pane>(initialChannel?'subscriptions':initialLive?'live':'home');
  const [selection,setSelection]=useState<(Collection&{kind:'channel'|'playlist'})|null>(initialChannel?{...initialChannel,kind:'channel'}:null);
  // Every new request object asks once: the first page, a further page, or everything again from YouTube.
  const [draft,setDraft]=useState(''),[query,setQuery]=useState(''),[request,setRequest]=useState<{token?:string;fresh?:boolean}>({});
  const [result,setResult]=useState<Page>(()=>blank(''));
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[starring,setStarring]=useState('');
  const [seen,setSeen]=useState<SeenLive[]>([]),[allFavorites,setAllFavorites]=useState(false),[listed,setListed]=useState<Starred[]|null>(null);
  const personal=!!c?.oauthAuthorized;
  const accountHistory=personal;
  const needsGoogle=!selection&&pane!=='history'&&!personal;
  const rawHistory=rawLibrary.progress.filter(p=>accounts.some(a=>a.id===p.item.connectionId));
  const history=library.progress.filter(p=>accounts.some(a=>a.id===p.item.connectionId));
  const queue=library.queue||[],queued=new Set(queue.map(itemKey));
  const favorites=useMemo(()=>(library.stars||[]).filter(s=>s.connectionId===c?.id&&s.kind==='channel'),[library.stars,c?.id]);
  const favoriteIds=useMemo(()=>new Set(favorites.map(s=>s.id)),[favorites]);
  const row=useRef<HTMLDivElement>(null),starred=useRef(favoriteIds);
  useEffect(()=>{starred.current=favoriteIds;},[favoriteIds]);
  const progress=new Map(history.map(p=>[itemKey(p.item),p.duration?p.seconds/p.duration*100:0]));
  const path=selection?`${selection.kind}/${encodeURIComponent(selection.id)}/videos`:paths[pane];
  const screen=c?`${c.id}/${path}${pane==='search'&&!selection?`?${query}`:''}`:'';
  const page=result.screen===screen?result:blank(screen);
  const idle=!c||needsGoogle||(pane==='history'&&!accountHistory)||(!selection&&(pane==='search'&&!query||pane==='favorites'&&(remoteOnly||!favorites.length)));
  const load=useCallback((value:Pane,choice:typeof selection=null)=>{setPane(value);setSelection(choice);setRequest({});setListed(null);setAllFavorites(false);},[]);
  useEffect(()=>{if(initialChannel)load('subscriptions',{...initialChannel,kind:'channel'});},[initialChannel,load]);
  useEffect(()=>{
    const controller=new AbortController(),{token,fresh}=request;
    setError('');
    if(idle||!c){setResult(blank(screen));setBusy(false);return;}
    setResult(previous=>{
      if(previous.screen===screen)return {...previous,next:null,partial:false,kept:!token,first:false};
      let page;try{page=readKeptPage<Collection>(cacheIdentity,screen,sessionStorage);}catch{/* Storage may be disabled. */}
      return {...blank(screen),...page,starred:starred.current,kept:!!page};
    });
    const params=new URLSearchParams();if(token)params.set('pageToken',token);if(fresh)params.set('refresh','1');if(pane==='search')params.set('q',query);
    setBusy(true);
    void api<Result>(`/youtube/${c.id}/${path}?${params}`,undefined,undefined,controller.signal).then(r=>{
      if(controller.signal.aborted)return;
      const onAir=[...(r.live||[]),...(r.items||[]).filter(isOnAir)],group=selection?undefined:seenOn[pane];
      if(group&&onAir.length)setSeen(previous=>[...previous,{group,at:Date.now(),items:onAir}]);
      setResult(previous=>{
        const before=token?previous:blank(screen),known=previous.screen===screen?previous:before,all=[...known.items,...known.live,...known.groups.flatMap(group=>group.items)];
        const videos=(list:MediaItem[]=[])=>keepPictures(all,list,'poster'),items=append(before.items,videos(r.items));
        return {screen,first:!token,items:before.waiting?newestFirst(items):items,collections:append(before.collections,keepPictures(known.collections,r.channels||r.playlists||[],'thumbnail')),
          groups:[...before.groups,...(r.groups||[]).map(group=>({...group,items:videos(group.items)}))],live:append(before.live,videos(r.live)),
          next:r.nextPageToken||null,partial:!!r.partial,notice:r.notice||'',waiting:r.waiting||0,starred:token?before.starred:starred.current};
      });
    }).catch(e=>{if(!controller.signal.aborted)setError(errorMessage(e));}).finally(()=>{if(!controller.signal.aborted)setBusy(false);});
    return()=>controller.abort();
  },[c?.id,screen,request,idle]);
  useEffect(()=>{if(result.first)try{writeKeptPage(cacheIdentity,result.screen,result,sessionStorage);}catch{/* Storage may be disabled. */}},[result,cacheIdentity]);
  const choose=(value:Collection,kind:'channel'|'playlist'=pane==='playlists'?'playlist':'channel')=>{
    // Opened from far down a list, a channel still starts at its name.
    row.current?.scrollIntoView({block:'nearest',behavior:'instant'});
    load(pane,{...value,kind});
  };
  const again=()=>setRequest(r=>({...r}));
  const refresh=()=>{setSeen([]);setRequest({fresh:true});};
  const search=(e:FormEvent)=>{e.preventDefault();const id=youtubeId(draft);if(id&&c){onOpen({id,title:'YouTube video',type:'video',source:'YouTube',providerType:'youtube',connectionId:c.id});return;}setQuery(draft.trim());load('search');};
  const star=async(value:{id:string;title:string})=>{
    if(!c||starring)return;
    // A channel taken off by accident keeps its place on the Favorites tab, to be added again with one tap.
    if(pane==='favorites'&&!selection)setListed(list=>list||favorites);
    setStarring(value.id);
    try{await onStar({connectionId:c.id,kind:'channel',id:value.id,title:value.title});}finally{setStarring('');}
  };
  useEffect(()=>{
    // Bring the chosen tab into view in the row itself; the page stays where it is.
    const tab=row.current?.querySelector<HTMLElement>('.selected');
    if(row.current&&tab)row.current.scrollTo({left:tab.offsetLeft-row.current.offsetLeft-(row.current.clientWidth-tab.offsetWidth)/2});
  },[pane,showSignIn]);
  if(showSignIn)return <section className="page-section youtube-hub"><YouTubeSignIn connection={c} canManage={canManage} onSignedIn={signedIn} onCreateConnection={createConnection}/></section>;

  const tab=selection?null:pane;
  // What is on air has its own tab; the video tabs say how much of it they left out.
  const apart=!remoteOnly&&!!tab&&!!seenOn[tab];
  const unfiltered=tab==='history'&&!accountHistory?rawHistory.map(p=>p.item):page.items;
  const chosen=tab==='favorites'?unfiltered.filter(item=>!item.channelId||favoriteIds.has(item.channelId)):unfiltered;
  const visible=filterYouTubeItems(apart?chosen.filter(item=>!isOnAir(item)):chosen,hideYouTubeShorts,connections,rawLibrary.progress);
  const onAir=apart?append(page.live,page.items.filter(isOnAir)).filter(item=>tab!=='favorites'||!item.channelId||favoriteIds.has(item.channelId)):[];
  const liveChannels=new Set(onAir.map(item=>item.channelId));
  const groups=tab==='live'?mergeLiveGroups([...page.groups,...recentlySeen(seen)],favoriteIds):[];
  const ordered=pane==='subscriptions'?[...page.collections].sort((a,b)=>Number(page.starred.has(b.id))-Number(page.starred.has(a.id))):page.collections;
  const favoriteList=listed?append(listed,favorites):favorites,shownFavorites=allFavorites?favoriteList:favoriteList.slice(0,SHOWN_FAVORITES);
  // A picture found while reading the channels shows right away; the saved library has it from the next visit on.
  const pictures=new Map(tab==='favorites'?page.collections.map(value=>[value.id,value.thumbnail]):[]);
  const nothing=!visible.length&&(tab==='favorites'||!page.collections.length)&&!groups.length&&!onAir.length;
  const updating=busy&&!!page.kept&&!nothing&&!!tab&&tab!=='search'&&tab!=='playlists';
  const cards=(items:MediaItem[])=><div className="catalog-grid youtube-video-grid">{items.map(item=><Card key={itemKey(item)} item={item} onAir={isOnAir(item)} onOpen={onOpen} onFavorite={onFavorite} saved={queued.has(itemKey(item))} progress={progress.get(itemKey(item))}/>)}</div>;
  const heading=(title:string,detail:string,label:string)=><div className="youtube-feed-heading"><div><h2>{title}</h2><p>{detail}</p></div><div className="youtube-refresh">{updating&&<span className="youtube-updating" role="status"><LoaderCircle className="spin" size={16}/>Updating…</span>}<RefreshButton ask={false} label={label} disabled={busy} onRefresh={refresh}/></div></div>;
  const channel=(value:Collection,detail:string)=><ChannelTile key={value.id} value={value} detail={detail} onAir={liveChannels.has(value.id)} playlist={pane==='playlists'} favorite={favoriteIds.has(value.id)} busy={starring===value.id} onOpen={()=>choose(value)} onStar={pane==='playlists'?undefined:()=>void star(value)}/>;
  const channelFavorite=!!selection&&favoriteIds.has(selection.id);
  return <section className="page-section youtube-hub">
    <div className="page-heading"><div><span className="eyebrow"><YouTubeLogo/>YOUR YOUTUBE</span><h1>Your channels. Your next watch.</h1><p>Keep your favorite channels close. Build a playlist for your next break.</p></div><div className="youtube-account">{accounts.length>1&&<select aria-label="YouTube account" value={c?.id||''} onChange={e=>{setAccountId(e.target.value);load(pane);}}>{accounts.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select>}<button className="button ghost small" onClick={onConnect}>{personal?'Connections':'Connect Google'}<ArrowRight size={15}/></button></div></div>
    <form className="inline-search youtube-hub-search" onSubmit={search}><Search size={20}/><input aria-label="Search YouTube or paste a video link" placeholder="Search YouTube or paste a video link…" value={draft} onChange={e=>setDraft(e.target.value)}/><button className="button primary small">Search<ArrowRight size={16}/></button></form>
    <div className="youtube-tabs" aria-label="YouTube sections" ref={row}>{tabs.filter(([value])=>!remoteOnly||value!=='live').map(([value,label,Icon])=><button key={value} className={pane===value?'selected':''} aria-pressed={pane===value} onClick={()=>load(value)}><Icon size={17}/>{label}</button>)}</div>
    {selection&&<div className="youtube-collection-heading"><button className="text-button" onClick={()=>load(pane)}><ChevronLeft size={18}/>Back to {pane==='playlists'||pane==='favorites'?pane:'channels'}</button><div><h2>{selection.title}</h2>{selection.kind==='channel'&&<button className={`button ghost small channel-favorite ${channelFavorite?'selected':''}`} aria-label={`${channelFavorite?'Remove':'Add'} ${selection.title} ${channelFavorite?'from':'to'} favorites`} aria-pressed={channelFavorite} disabled={!!starring} onClick={()=>void star(selection)}><Star size={17} fill={channelFavorite?'currentColor':'none'}/>{channelFavorite?'Favorite':'Add to favorites'}</button>}</div></div>}
    {tab==='playlists'&&<section className="watch-playlist"><div className="section-heading"><div><h2>Watch playlist</h2><p>{queue.length} videos · saved to this profile</p></div><div className="row-actions">{queue.length>0&&<><button className="text-button" onClick={onClearQueue}>Clear</button><button className="button primary small" onClick={()=>onOpen(queue[0])}><Play size={17} fill="currentColor"/>Play all</button></>}</div></div>{queue.length?<ol className="queue-list">{queue.map((item,index)=><li key={itemKey(item)}><span>{index+1}</span><button className="queue-video" onClick={()=>onOpen(item)}>{item.poster&&<img src={item.poster} alt="" loading="lazy"/>}<span><strong>{item.title}</strong><small>{item.subtitle||item.categoryLabel||'YouTube'}</small></span><Play size={17}/></button><button className="icon-button" aria-label={`Remove ${item.title} from playlist`} onClick={()=>onRemoveQueue(item)}><X size={17}/></button></li>)}</ol>:<p className="form-help">Use the playlist button on any video to add it here. Videos play in this order.</p>}</section>}
    {tab==='home'&&personal&&heading('Your YouTube Home','The same recommendations YouTube shows your account.','Refresh YouTube Home')}
    {tab==='live'&&heading('Live now','Broadcasts that are on air right now.','Refresh live broadcasts')}
    {tab==='suggestions'&&personal&&heading('Latest from your subscriptions','Newest uploads across every channel you follow.','Refresh YouTube feed')}
    {tab==='history'&&accountHistory&&heading('Your YouTube watch history','From your Google account, newest first.','Refresh watch history')}
    {tab==='subscriptions'&&personal&&heading('Your subscribed channels','Tap a star to add a channel to your favorites.','Refresh subscriptions')}
    {tab==='favorites'&&favoriteList.length>0&&<>
      {remoteOnly?<div className="youtube-feed-heading"><div><h2>Your favorite channels</h2><p>Saved on this server for your profile.</p></div></div>:heading('Your favorite channels','Saved on this server for your profile.','Refresh favorites')}
      <div className={`youtube-channels youtube-favorites ${allFavorites?'':'short'}`}>{shownFavorites.map(value=>channel({...value,thumbnail:value.thumbnail||pictures.get(value.id)},!favoriteIds.has(value.id)?'Removed. Tap the star to undo.':liveChannels.has(value.id)?'Live now':'Browse channel'))}</div>
      {favoriteList.length>SHOWN_FAVORITES&&<button className="text-button" aria-expanded={allFavorites} onClick={()=>setAllFavorites(value=>!value)}>{allFavorites?'Show fewer':`Show all ${favoriteList.length} favorites`}</button>}
    </>}
    {onAir.length>0&&<button className="youtube-live-line" onClick={()=>load('live')}><Radio size={18}/><strong>{onAir.length} live now</strong><span>Open Live</span><ChevronRight size={18}/></button>}
    {error&&<div className="form-error" role="alert">{error}<button className="text-button" onClick={again}>Try again</button></div>}
    {page.notice&&<p className="form-help" role="status">{page.notice}</p>}
    {page.partial&&!page.notice&&<p className="form-help" role="status">{tab==='live'?'Some channels could not be checked just now. The others are shown below.':tab==='favorites'?'Some of your favorites could not load just now. The others are shown below.':'Some channels could not load. Your other channels are shown below.'}</p>}
    {needsGoogle?<Empty icon={<Users size={34}/>} title="Sign in with Google on this screen" action={<button className="button primary" onClick={onConnect}>Connections<ArrowRight size={17}/></button>}>Open Connections, edit this YouTube connection and enter the short code on your phone. Your Home feed, subscriptions, history and search then appear here.</Empty>
    :tab==='favorites'&&!rawLibrary.stars?<Busy label="Loading your favorites…"/>
    :tab==='favorites'&&!favoriteList.length?<Empty icon={<Star size={34}/>} title="No favorite channels yet" action={<button className="button primary" onClick={()=>load('subscriptions')}>Choose from your subscriptions<ArrowRight size={17}/></button>}>Tap the star next to a channel in Subscriptions, in Search, or on the channel’s own page. Your favorites are saved on this server, and their newest videos appear here.</Empty>:<>
      {tab==='search'&&page.collections.length>0&&<h2 className="search-section-title">Channels</h2>}
      {page.collections.length>0&&tab!=='favorites'&&!selection&&<div className="youtube-channels">{ordered.map(value=>channel(value,tab==='search'?'Browse channel':value.subtitle||`${value.videoCount||0} videos`))}</div>}
      {visible.length>0&&(tab==='search'||tab==='favorites')&&<h2 className="search-section-title">{tab==='search'?'Videos':'Newest videos'}</h2>}
      {visible.length>0&&cards(visible)}
      {groups.map(group=><section className="youtube-live-group" key={group.id}><h2 className="search-section-title">{LIVE_TITLES[group.id]}</h2>{cards(group.items)}</section>)}
      {busy&&!updating&&<Busy label={tab==='live'?'Looking for live broadcasts…':'Loading your YouTube…'}/>}
      {!busy&&!error&&nothing&&!(remoteOnly&&tab==='favorites')&&<Empty icon={tab==='live'?<Radio size={34}/>:<YouTubeLogo/>} title={tab==='live'?'Nothing is live right now':pane==='home'?'Nothing on Home yet':pane==='history'?'Your next watch starts here':'Nothing here yet'}>{hideYouTubeShorts&&chosen.length?'Short videos are hidden. Change this in Settings or load more videos.':tab==='live'?'Broadcasts from your favorite and subscribed channels appear here as soon as they start.':tab==='favorites'?'Your favorite channels have no videos to show.':pane==='home'?'YouTube has no recommendations for this account yet. Watch a few videos and refresh.':pane==='suggestions'?'Subscribe to channels on YouTube to see their newest uploads here.':pane==='history'?accountHistory?'Your YouTube account has no watch history yet, or history is paused.':'Videos you watch in TesPlay appear here.':'Search for a video or choose another channel.'}</Empty>}
      {tab==='favorites'&&page.waiting>0&&<p className="form-help youtube-waiting">{page.waiting} more of your favorites have not been read yet. Load more to add their videos.</p>}
      {page.next&&<div className="load-more"><button className="button ghost" disabled={busy} onClick={()=>setRequest({token:page.next!})}>Load more<ArrowRight size={16}/></button></div>}
    </>}
  </section>;
}
