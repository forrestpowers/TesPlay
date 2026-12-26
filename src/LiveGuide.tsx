import { useCallback, useEffect, useRef, useState } from 'react';
import { History, Play, Tv } from 'lucide-react';
import { api } from './api';
import { Modal } from './components';
import { clockTime, guideWindow, halfHourMarks, placePrograms, shimmerDelay, windowMinutes } from './live-guide';
import type { GuideProgram } from './live-guide';
import type { MediaItem } from './types';
import './live-guide.css';

type Entry = { at: number; programs: GuideProgram[] | null; failed: boolean };
/** Kept across page changes and view switches; the server keeps its own copy for longer. */
const cache = new Map<string, Entry>();
const FRESH_MS = 5 * 60_000, BATCH = 40;
const keyOf = (item: MediaItem) => `${item.connectionId || ''}:${item.id}`;
const hasGuide = (item: MediaItem) => item.providerType === 'xtream' && !!item.connectionId && /^\d+$/.test(item.id);
function stale(entry: Entry | undefined, now: number) {
  if (!entry) return true;
  if (now - entry.at > FRESH_MS) return true;
  // The schedule ran out: the provider has probably published the next part.
  const last = entry.programs?.at(-1);
  return !!last && Date.parse(last.end) < now;
}

/**
 * A light program guide: one row per channel, a four-hour timeline from the current half
 * hour. Schedules are asked for only for rows on screen, in batches.
 */
export default function LiveGuide({ items, onOpen, onGuide }: { items: MediaItem[]; onOpen: (item: MediaItem) => void; /** Shows what a channel has kept. */ onGuide: (item: MediaItem) => void }) {
  const [now, setNow] = useState(() => Date.now());
  const [, setVersion] = useState(0);
  const [chosen, setChosen] = useState<{ item: MediaItem; program: GuideProgram } | null>(null);
  const visible = useRef(new Set<string>()), queued = useRef(new Map<string, MediaItem>()), inFlight = useRef(new Set<string>());
  const timer = useRef<number>(0), controller = useRef(new AbortController());
  const container = useRef<HTMLDivElement>(null), observer = useRef<IntersectionObserver | null>(null);
  const itemsByKey = useRef(new Map<string, MediaItem>());
  itemsByKey.current = new Map(items.map(item => [keyOf(item), item]));

  const flush = useCallback(() => {
    timer.current = 0;
    const byConnection = new Map<string, MediaItem[]>();
    for (const item of queued.current.values()) byConnection.set(item.connectionId!, [...(byConnection.get(item.connectionId!) || []), item]);
    queued.current.clear();
    for (const [connectionId, list] of byConnection) for (let i = 0; i < list.length; i += BATCH) {
      const batch = list.slice(i, i + BATCH);
      batch.forEach(item => inFlight.current.add(keyOf(item)));
      const ids = batch.map(item => item.id).join(',');
      void api<{ guides: Record<string, GuideProgram[]>; failed: string[] }>(`/epg/guide?connectionId=${encodeURIComponent(connectionId)}&ids=${ids}`, undefined, undefined, controller.current.signal)
        .then(result => {
          const at = Date.now();
          for (const item of batch) cache.set(keyOf(item), { at, programs: result.guides[item.id] ?? null, failed: !result.guides[item.id] });
        })
        .catch(() => {
          if (controller.current.signal.aborted) return;
          const at = Date.now();
          for (const item of batch) cache.set(keyOf(item), { at, programs: null, failed: true });
        })
        .finally(() => {
          batch.forEach(item => inFlight.current.delete(keyOf(item)));
          if (!controller.current.signal.aborted) setVersion(value => value + 1);
        });
    }
  }, []);
  const want = useCallback((item: MediaItem) => {
    const key = keyOf(item);
    if (!hasGuide(item) || inFlight.current.has(key) || queued.current.has(key) || !stale(cache.get(key), Date.now())) return;
    queued.current.set(key, item);
    if (!timer.current) timer.current = window.setTimeout(flush, 60);
  }, [flush]);

  useEffect(() => {
    const active = new AbortController(); controller.current = active;
    observer.current = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.key || '', item = itemsByKey.current.get(key);
        if (!item) continue;
        if (entry.isIntersecting) { visible.current.add(key); want(item); } else visible.current.delete(key);
        // A row shimmers only once it has come near the screen, which is also when its
        // schedule is asked for. A row far down the list is never asked for, and its
        // shimmer would be repainted every frame for as long as the guide is open.
        const shimmer = entry.isIntersecting && entry.target.querySelector<HTMLElement>('.guide-empty.loading:not([data-near])');
        if (shimmer) { shimmer.style.animationDelay = shimmerDelay(performance.now()); shimmer.setAttribute('data-near', ''); }
      }
    }, { root: container.current, rootMargin: '400px 0px' });
    return () => {
      observer.current?.disconnect(); observer.current = null; active.abort();
      window.clearTimeout(timer.current); timer.current = 0; queued.current.clear(); inFlight.current.clear();
    };
  }, [want]);
  // A new page or search: watch the new rows.
  useEffect(() => {
    const watcher = observer.current; if (!watcher) return;
    watcher.disconnect(); visible.current.clear();
    container.current?.querySelectorAll<HTMLElement>('.guide-row[data-key]').forEach(row => watcher.observe(row));
  }, [items, want]);

  // The clock moves the "now" line, and refreshes schedules on screen that have gone stale.
  useEffect(() => {
    const tick = window.setInterval(() => {
      setNow(Date.now());
      for (const item of items) if (visible.current.has(keyOf(item))) want(item);
    }, 30_000);
    return () => window.clearInterval(tick);
  }, [items, want]);

  const span = guideWindow(now), minutes = windowMinutes(span);
  const nowOffset = (now - span.start) / 60_000;
  // What has been is to the left of now: there is the way to it, where a channel has kept it.
  const kept = items.some(item => item.catchupDays);
  return <div className={`live-guide ${kept ? 'with-past' : ''}`} ref={container} aria-label="Program guide" style={{ '--guide-minutes': minutes, '--guide-now': nowOffset } as React.CSSProperties}>
    <div className="guide-row guide-head">
      <div className="guide-channel guide-corner">{new Date(now).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}</div>
      {kept && <div className="guide-past" aria-hidden="true"/>}
      <div className="guide-track" aria-hidden="true">{halfHourMarks(span).map(mark => <span key={mark} className="guide-mark" style={{ '--at': (mark - span.start) / 60_000 } as React.CSSProperties}>{clockTime(mark)}</span>)}</div>
    </div>
    <div className="guide-body">
      <div className="guide-now" aria-hidden="true"/>
      {items.map(item => {
        const entry = cache.get(keyOf(item));
        const placed = entry?.programs ? placePrograms(entry.programs, span, now) : [];
        return <div className="guide-row" key={keyOf(item)} data-key={keyOf(item)}>
          <button className="guide-channel" onClick={() => onOpen(item)} aria-label={`Watch ${item.title}`}>
            <span className="guide-logo">{item.poster ? <img src={item.poster} alt="" loading="lazy" decoding="async" onError={event => { event.currentTarget.hidden = true; }}/> : null}<Tv size={18} aria-hidden="true"/></span>
            <span className="guide-name">{item.title}</span>
          </button>
          {kept && <div className="guide-past">{item.catchupDays && <button className="icon-button" aria-label={`Past programs on ${item.title}`} title="Catch-up" onClick={() => onGuide(item)}><History size={18}/></button>}</div>}
          <div className="guide-track">
            {placed.map(program => <button key={`${program.start}:${program.title}`} className={`guide-program ${program.live ? 'live' : ''}`}
              style={{ '--at': program.offset, '--length': program.length, '--progress': program.progress } as React.CSSProperties}
              aria-label={`${program.title}, ${clockTime(program.start)} to ${clockTime(program.end)}${program.live ? ', on now. Watch' : ''}`}
              onClick={() => program.live ? onOpen(item) : setChosen({ item, program })}>
              <strong>{program.clippedStart && <span aria-hidden="true">‹ </span>}{program.title}</strong>
              <small>{clockTime(program.start)} – {clockTime(program.end)}</small>
            </button>)}
            {!placed.length && <span className={`guide-empty ${!entry && hasGuide(item) ? 'loading' : ''}`}>{!hasGuide(item) ? 'No guide for this channel' : !entry ? '' : entry.failed ? 'Guide unavailable' : 'No guide information'}</span>}
          </div>
        </div>;
      })}
    </div>
    {chosen && <Modal title={chosen.program.title} onClose={() => setChosen(null)}>
      <p className="guide-detail-time">{chosen.item.title} · {new Date(chosen.program.start).toLocaleDateString([], { weekday: 'short' })} {clockTime(chosen.program.start)} – {clockTime(chosen.program.end)}</p>
      {chosen.program.description && <p className="guide-detail-text">{chosen.program.description}</p>}
      <button className="button primary" onClick={() => { const item = chosen.item; setChosen(null); onOpen(item); }}><Play size={17} fill="currentColor"/>Watch {chosen.item.title}</button>
    </Modal>}
  </div>;
}
