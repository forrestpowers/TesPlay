import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowLeft, ArrowRight, CalendarClock, Film, History, LayoutGrid, Radio, Search, Star, Tv } from 'lucide-react';
import { api, errorMessage } from './api';
import { Busy, Empty, RefreshButton } from './components';
import { invalidateHomePreview } from './home-library';
import { readDevicePreference, writeDevicePreference } from './device-preferences';
import LiveGuide from './LiveGuide';
import { bundleIptvCategories, bundleIptvItems, isIptv, sameCategories, supportsIptvKind, takeTurns } from './iptv-library';
import type { IptvCategory } from './iptv-library';
import { useStableCallback } from './stable-callback';
import type { CatalogResult } from './library-browser';
import type { Connection, Library, MediaItem, Starred } from './types';

/** Live TV as cards or as a program guide, remembered in this browser. */
const LIVE_GUIDE_KEY = 'tesplay.liveGuide';
const kinds = [['live', 'Live TV', Radio], ['movie', 'Movies', Film], ['series', 'TV shows', Tv]] as const;
// A provider can have hundreds of categories: only what changes about one draws it again.
type CategoryActions = { onChoose: (value: IptvCategory) => void; onStar: (value: IptvCategory, starred: boolean) => void };
const CategoryRow = memo(function CategoryRow({ value, chosen, starred, onChoose, onStar }: { value: IptvCategory; chosen: boolean; starred: boolean } & CategoryActions) {
  return <div className="sidebar-category"><button className={`sidebar-link ${chosen ? 'selected' : ''}`} onClick={() => onChoose(value)}>{value.name}</button><button className={`category-star icon-button ${starred ? 'selected' : ''}`} aria-pressed={starred} aria-label={`${starred ? 'Unstar' : 'Star'} ${value.name}`} onClick={() => onStar(value, starred)}><Star size={16} fill={starred ? 'currentColor' : 'none'}/></button></div>;
});
const Categories = memo(function Categories({ categories, chosen, stars, ...actions }: { categories: IptvCategory[]; chosen?: string; stars: Library['stars'] } & CategoryActions) {
  const marked = new Set(stars?.flatMap(s => s.kind === 'category' ? [`${s.connectionId}\n${s.id}`] : []));
  return <div className="sidebar-categories">{categories.map(value => <CategoryRow key={value.name} value={value} chosen={chosen === value.name} starred={value.sources.every(source => marked.has(`${source.connectionId}\n${source.id}`))} {...actions}/>)}</div>;
});
export default function IptvBundleBrowser({ connections: allConnections, library, onStar, onOpen, onGuide, onConnect, query: globalQuery,
  renderItems, renderParent, initialKind = 'all', initialConnection, initialCategory = '', onBack, lockKind = false }: {
  connections: Connection[]; library: Library; onStar: (s:Starred) => void; onOpen: (item:MediaItem) => void;
  /** Shows the programs of a channel, and what it has kept of them. */
  onGuide: (channel:MediaItem) => void;
  onConnect: () => void; query: string; initialKind?: string; initialConnection?: Connection; initialCategory?: string; onBack?: () => void;
  /** Opened from the Live TV, Movies or Series tab: that kind only, its chosen categories in the sidebar. */
  lockKind?: boolean;
  renderItems: (items:MediaItem[], onOpen:(item:MediaItem) => void, /** They are channels that a tap shows the past programs of. */ lists?: boolean) => ReactNode;
  renderParent: (parent:MediaItem, onBack:() => void) => ReactNode;
}) {
  const connections = allConnections.filter(isIptv);
  const [kind,setKind] = useState(initialKind !== 'all' ? initialKind : kinds.find(([id]) => connections.some(c => supportsIptvKind(c,id)))?.[0] || 'live');
  const [category,setCategory] = useState<IptvCategory | null>(initialCategory && initialConnection ? {name:'Selected category',sources:[{connectionId:initialConnection.id,id:initialCategory}]} : null);
  const [draft,setDraft] = useState(globalQuery), [query,setQuery] = useState(globalQuery), [page,setPage] = useState(1), [refresh,setRefresh] = useState(0);
  const [results,setResults] = useState<Record<string,CatalogResult>>({}), [categoryResults,setCategoryResults] = useState<Record<string,CatalogResult>>({});
  const [errors,setErrors] = useState<string[]>([]), [busy,setBusy] = useState(true), [parent,setParent] = useState<MediaItem | null>(null);
  const lastRefresh = useRef(refresh);
  // Channels that keep what they have shown: whether there are any, and whether only those are listed.
  const [keeps,setKeeps] = useState(false), [catchup,setCatchup] = useState(false);
  const [guide,setGuide] = useState(() => readDevicePreference(LIVE_GUIDE_KEY));
  const chooseGuide = (value:boolean) => { setGuide(value); writeDevicePreference(LIVE_GUIDE_KEY,value); };
  useEffect(() => { const t=setTimeout(() => {setQuery(draft);setPage(1);},300);return () => clearTimeout(t); },[draft]);
  useEffect(() => setDraft(globalQuery),[globalQuery]);
  useEffect(() => {setCategoryResults({});setKeeps(false);},[allConnections,kind]);
  useEffect(() => {
    const controller = new AbortController(); setBusy(true); setErrors([]); setResults({});
    const force = refresh !== lastRefresh.current; lastRefresh.current = refresh;
    // Only Xtream services keep what their channels have shown.
    const available = allConnections.filter(c => supportsIptvKind(c,kind) && (!catchup || c.type === 'xtream') && (!category || category.sources.some(s => s.connectionId === c.id)));
    const requests = available.map(async c => {
      const selected = category?.sources.filter(s => s.connectionId === c.id);
      const batches = await Promise.all((selected?.length ? selected : [undefined]).map(source => {
        const params = new URLSearchParams({ connectionId:c.id, kind, q:query, page:String(page), limit:'60', ...(source ? {category:source.id} : {}), ...(catchup ? {catchup:'1'} : {}), ...(force ? {refresh:'1'} : {}) });
        return api<CatalogResult>(`/catalog?${params}`,undefined,undefined,controller.signal);
      }));
      const result:CatalogResult = {
        items: [...new Map(takeTurns(batches.map(r => r.items)).map(item => [`${item.type}:${item.id}`,item])).values()],
        categories: batches[0]?.categories, hasMore: batches.some(r => r.hasMore),
      };
      if (controller.signal.aborted) return;
      if (batches.some(r => r.catchup)) setKeeps(true);
      if (force) invalidateHomePreview(c.id);
      setResults(previous => ({...previous,[c.id]:result}));
      setCategoryResults(previous => sameCategories(previous[c.id]?.categories,result.categories) ? previous : {...previous,[c.id]:result});
    });
    void Promise.allSettled(requests).then(outcomes => {
      if (controller.signal.aborted) return;
      setErrors(outcomes.flatMap((r,index) => r.status === 'rejected' ? [`${available[index].name}: ${errorMessage(r.reason)}`] : []));setBusy(false);
    });
    return () => controller.abort();
  },[allConnections,kind,category,catchup,query,page,refresh]);
  const choose = (value:IptvCategory | null, kept = false) => {setCategory(value);setCatchup(kept);setPage(1);};
  const changeKind = (value:string) => {setKind(value);choose(null);setCategoryResults({});setDraft('');};
  const items = useMemo(() => bundleIptvItems(results,!!query.trim()),[results]), categories = useMemo(() => bundleIptvCategories(categoryResults),[categoryResults]);
  const open = useStableCallback((item:MediaItem) => item.type === 'series' ? setParent(item) : catchup ? onGuide(item) : onOpen(item));
  const chooseCategory = useStableCallback((value:IptvCategory) => choose(value));
  const starCategory = useStableCallback(async (value:IptvCategory, starred:boolean) => {
    for (const source of value.sources) if (Boolean(library.stars?.some(s => s.connectionId === source.connectionId && s.id === source.id && s.kind === 'category')) === starred) await onStar({...source,kind:'category',title:value.name});
  });
  if (parent) return renderParent(parent, () => setParent(null));
  return <div className="library-layout">
    <aside className="library-sidebar" aria-label="IPTV bundle categories">{!lockKind && <><div className="sidebar-label">IPTV · {connections.length} {connections.length === 1 ? 'connection' : 'connections'}</div>
      {kinds.filter(([id]) => connections.some(c => c.type === 'xtream' && (id === 'live' || c.onDemand) && (!c.access || c.access.kinds.includes(id)) || c.type === 'm3u' && id === 'live' && (!c.access || c.access.kinds.includes(id)))).map(([id,title,Icon]) => <button key={id} className={`sidebar-link ${kind === id ? 'selected' : ''}`} onClick={() => changeKind(id)}><Icon size={18}/>{title}</button>)}</>}
      <div className="sidebar-label">Categories</div><button className={`sidebar-link ${!category && !catchup ? 'selected' : ''}`} onClick={() => choose(null)}>All {kind === 'live' ? 'channels' : kind === 'series' ? 'shows' : 'movies'}</button>
      {kind === 'live' && (keeps || catchup) && <button className={`sidebar-link ${catchup ? 'selected' : ''}`} onClick={() => choose(null,true)}><History size={17}/>Catch-up</button>}
      <Categories categories={categories} chosen={category?.name} stars={library.stars} onChoose={chooseCategory} onStar={starCategory}/>
    </aside>
    <div className="library-main"><div className="library-heading"><div>{onBack && <button className="text-button iptv-library-back" onClick={onBack}><ArrowLeft size={17}/>All sources</button>}<span className="eyebrow">YOUR IPTV, TOGETHER</span><h1>{kinds.find(k => k[0] === kind)?.[1] || 'IPTV'}</h1><p>{catchup ? 'These channels keep what they have shown for some days. Choose one to see its past programs.' : 'Selected categories from all your IPTV connections.'}</p></div><RefreshButton label="Refresh IPTV library" onRefresh={() => setRefresh(value => value + 1)}/></div>
      <div className="library-search"><div className="inline-search"><Search size={18}/><input aria-label="Search this library" value={draft} placeholder="Search IPTV…" onChange={e => setDraft(e.target.value)}/></div>
        {kind === 'live' && <div className="view-switch" role="group" aria-label="Show channels as">
          <button type="button" aria-pressed={!guide} onClick={() => chooseGuide(false)} title="Cards"><LayoutGrid size={16} aria-hidden="true"/><span>Cards</span></button>
          <button type="button" aria-pressed={guide} onClick={() => chooseGuide(true)} title="Guide"><CalendarClock size={16} aria-hidden="true"/><span>Guide</span></button>
        </div>}</div>
      {errors.map(error => <div className="form-error" role="alert" key={error}>{error}</div>)}
      {items.length > 0 && (kind === 'live' && guide ? <LiveGuide items={items} onOpen={onOpen} onGuide={onGuide}/> : renderItems(items,open,catchup))}{busy && <Busy label="Loading your IPTV bundle…"/>}
      {!busy && !items.length && !errors.length && <Empty title="No titles in this selection" action={<button className="button ghost" onClick={onConnect}>IPTV settings<ArrowRight size={16}/></button>}>Choose categories using the filter icon next to your IPTV connection’s edit button.</Empty>}
      {(page > 1 || Object.values(results).some(r => r.hasMore)) && <div className="pagination"><button className="button ghost" disabled={page === 1 || busy} onClick={() => setPage(value => value - 1)}>Previous</button><span>Page {page}</span><button className="button ghost" disabled={busy || !Object.values(results).some(r => r.hasMore)} onClick={() => setPage(value => value + 1)}>Next<ArrowRight size={16}/></button></div>}
    </div>
  </div>;
}
