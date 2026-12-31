import type { MediaItem } from './types';

export type LiveGroup = { id: 'favorites' | 'subscriptions' | 'more'; items: MediaItem[] };
/** Broadcasts met on Home, Latest or Favorites, so that the Live tab shows them too. */
export type SeenLive = { group: LiveGroup['id']; at: number; items: MediaItem[] };

const GROUPS = ['favorites', 'subscriptions', 'more'] as const;
export const LIVE_TITLES: Record<LiveGroup['id'], string> = {
  favorites: 'Live from your favorites', subscriptions: 'Live from your subscriptions', more: 'More live on YouTube',
};
/** Later than this, a broadcast that was on air may well have ended. */
export const LIVE_FOR = 10 * 60000;
export const isOnAir = (item: MediaItem): boolean => item.contentKind === 'live';

const DAY = 24 * 60, AGES = [['year', 365 * DAY, 365 * DAY], ['month', 30 * DAY, 30 * DAY], ['week', 7 * DAY, 14 * DAY], ['day', DAY, DAY], ['hour', 60, 60], ['minute', 1, 1]] as const;
/** "3 days ago", in the steps YouTube counts in: days up to 13, then weeks. */
export function videoAge(publishedAt?: string, now = Date.now()): string | undefined {
  const minutes = Math.floor((now - Date.parse(publishedAt || '')) / 60000);
  if (Number.isNaN(minutes)) return;
  const [unit, length] = AGES.find(([, , from]) => minutes >= from) || [];
  if (!unit || !length) return 'Just now';
  const count = Math.floor(minutes / length);
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}
/** Said below the channel of a video: how many watch it now, or how often it was watched and how old it is. */
export function videoFacts(item: MediaItem, onAir = isOnAir(item), now = Date.now()): string {
  if (onAir) return item.viewers ? `${item.viewers} watching` : '';
  return [item.views && `${item.views} ${item.views === '1' ? 'view' : 'views'}`, videoAge(item.publishedAt, now)].filter(Boolean).join(' · ');
}

/** One group per kind in a fixed order, every broadcast once; a favorite channel's always count as favorites. */
export function mergeLiveGroups(lists: LiveGroup[], favorites: ReadonlySet<string>): LiveGroup[] {
  const known = new Set<string>();
  const place = (group: LiveGroup['id'], item: MediaItem) => item.channelId && favorites.has(item.channelId) ? 'favorites' : group;
  return GROUPS.map(id => ({
    id,
    items: lists.flatMap(list => list.items.filter(item => place(list.id, item) === id && !known.has(item.id) && known.add(item.id))),
  })).filter(group => group.items.length > 0);
}
export const recentlySeen = (seen: SeenLive[], now = Date.now()): LiveGroup[] =>
  seen.filter(entry => now - entry.at < LIVE_FOR).map(entry => ({ id: entry.group, items: entry.items }));

/** Newest first; a video without a date stays next to the one above it. */
export function newestFirst(items: MediaItem[]): MediaItem[] {
  let at = Infinity;
  return items.map(item => ({ item, at: at = Date.parse(item.publishedAt || '') || at })).sort((a, b) => b.at === a.at ? 0 : b.at - a.at).map(entry => entry.item);
}
/** Add a page to a list, every entry once. */
export const append = <T extends { id: string }>(list: T[], more: T[] = []): T[] => [...new Map([...list, ...more].map(value => [value.id, value])).values()];

/** What a tab showed last, for this browser tab: it is there at once the next time, while YouTube is asked again. */
export type KeptPage<C = unknown> = { items: MediaItem[]; collections: C[]; groups: LiveGroup[]; live: MediaItem[] };
const KEPT = 'tesplay:youtube:v1:', KEEP_FOR = 12 * 3600000, KEPT_TABS = /\/(?:home|live|favorites|feed|subscriptions)$/;
export function readKeptPage<C>(identity: string, screen: string, storage: Pick<Storage, 'getItem'>, now = Date.now()): KeptPage<C> | undefined {
  if (!identity || !KEPT_TABS.test(screen)) return;
  try {
    const saved = JSON.parse(storage.getItem(`${KEPT}${identity}:${screen}`) || 'null') as { at: number; page: KeptPage<C> } | null;
    if (!saved || !(now - saved.at < KEEP_FOR) || ![saved.page.items, saved.page.collections, saved.page.groups, saved.page.live].every(Array.isArray)) return;
    const page = saved.page;
    if (now - saved.at < LIVE_FOR) return page;
    // The videos are still worth showing; what was on air then may be over.
    return page.groups.length ? undefined : { ...page, items: page.items.filter(item => !isOnAir(item)), live: [] };
  } catch { return; }
}
export function writeKeptPage(identity: string, screen: string, { items, collections, groups, live }: KeptPage, storage: Pick<Storage, 'setItem'>, now = Date.now()): void {
  if (!identity || !KEPT_TABS.test(screen)) return;
  try {
    const json = JSON.stringify({ at: now, page: { items, collections, groups, live } });
    if (json.length < 500_000) storage.setItem(`${KEPT}${identity}:${screen}`, json);
  } catch { /* Private browsing and full storage: the tab loads as it does the first time. */ }
}
/** Another Google account, or nobody: what was kept for this connection (or for all of them) must not show again. */
export function forgetKeptPages(connectionId = '', storage: Pick<Storage, 'length' | 'key' | 'removeItem'> = sessionStorage): void {
  try {
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index) || '');
    for (const key of keys) if (key.startsWith(KEPT) && key.includes(connectionId)) storage.removeItem(key);
  } catch { /* Storage may be disabled. */ }
}
