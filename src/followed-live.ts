import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { LIVE_FOR } from './youtube-pages';
import type { Connection, MediaItem } from './types';

/** What the channels someone follows broadcast right now, and whether YouTube has been asked yet. */
export type FollowedLive = { at: number; items: MediaItem[]; answered: boolean };
type Answer = { items?: MediaItem[]; checking?: boolean };
// Kept beside the YouTube screen's pages (youtube-pages.ts), so signing out of Google clears it too.
const kept = (identity: string, connectionId: string) => `tesplay:youtube:v1:${identity}:${connectionId}/on-air`;
const ASK_EVERY = 5 * 60000, MORE_AFTER = 3000, MORE_TIMES = 4;

/** From the last visit to Home in this tab, while it is likely to be still true. */
export function readFollowedLive(identity: string, connectionId: string, storage: Pick<Storage, 'getItem'>, now = Date.now()): FollowedLive | undefined {
  try {
    const saved = JSON.parse(storage.getItem(kept(identity, connectionId)) || 'null') as { at: number; items: MediaItem[] } | null;
    if (saved && now - saved.at < LIVE_FOR && Array.isArray(saved.items)) return { ...saved, answered: true };
  } catch { /* Nothing usable was kept. */ }
}
export function writeFollowedLive(identity: string, connectionId: string, { at, items }: FollowedLive, storage: Pick<Storage, 'setItem'>): void {
  try { storage.setItem(kept(identity, connectionId), JSON.stringify({ at, items: items.slice(0, 40) })); } catch { /* Private browsing: asked again on the next visit. */ }
}
/** Channel names in the order of the broadcasts, each once. */
export const liveChannelNames = (items: MediaItem[]): string[] => [...new Map(items.map(item => [item.channelId || item.subtitle || item.id, item.subtitle || item.title])).values()];
/** The line under "Live subscriptions" on its Home tile. */
export function liveSummary(items: MediaItem[], answered: boolean): string {
  const names = liveChannelNames(items);
  return names.length ? `${names.length} live · ${names.join(', ')}` : answered ? 'Nobody is live right now' : 'Checking who is live…';
}

/**
 * Who is on air among the followed channels, for each signed-in YouTube account. Shown at once from
 * the last visit, asked again on every visit and every five minutes while the page is in view. With
 * many subscriptions the server answers before it has asked them all; the rest is picked up after it.
 */
export function useFollowedLive(identity: string, connections: Connection[], refresh: number): Record<string, FollowedLive> {
  const accounts = useMemo(() => connections.filter(c => c.type === 'youtube' && c.configured && c.oauthAuthorized).map(c => c.id).join(','), [connections]);
  const [live, setLive] = useState<Record<string, FollowedLive>>({}), lastRefresh = useRef(refresh);
  useEffect(() => {
    const controller = new AbortController(), timers = new Set<ReturnType<typeof setTimeout>>(), ids = accounts ? accounts.split(',') : [];
    const force = refresh !== lastRefresh.current; lastRefresh.current = refresh;
    setLive(previous => Object.fromEntries(ids.flatMap(id => {
      let last: FollowedLive | undefined;
      try { last = readFollowedLive(identity, id, sessionStorage); } catch { /* Storage may be disabled. */ }
      return last || previous[id] ? [[id, last || previous[id]]] : [];
    })));
    let asked = 0;
    const ask = async (id: string, fresh = false, more = MORE_TIMES) => {
      asked = Date.now();
      let answer: Answer | undefined;
      try { answer = await api<Answer>(`/youtube/${encodeURIComponent(id)}/on-air${fresh ? '?refresh=1' : ''}`, undefined, undefined, controller.signal); } catch { /* What was on air a moment ago stays until it is too old. */ }
      if (controller.signal.aborted) return;
      setLive(previous => {
        const before = previous[id], items = answer ? answer.items || [] : before && Date.now() - before.at < LIVE_FOR ? before.items : [];
        const value = { at: answer ? Date.now() : before?.at || 0, items, answered: !answer?.checking || more <= 0 || !!before?.answered };
        if (answer) try { writeFollowedLive(identity, id, value, sessionStorage); } catch { /* Storage may be disabled. */ }
        return { ...previous, [id]: value };
      });
      if (answer?.checking && more > 0) {
        const timer = setTimeout(() => { timers.delete(timer); void ask(id, false, more - 1); }, MORE_AFTER);
        timers.add(timer);
      }
    };
    for (const id of ids) void ask(id, force);
    const due = () => { if (ids.length && !document.hidden && Date.now() - asked >= ASK_EVERY) for (const id of ids) void ask(id); };
    const interval = ids.length ? setInterval(due, 60000) : undefined;
    document.addEventListener('visibilitychange', due);
    return () => { controller.abort(); clearInterval(interval); for (const timer of timers) clearTimeout(timer); document.removeEventListener('visibilitychange', due); };
  }, [identity, accounts, refresh]);
  return live;
}
