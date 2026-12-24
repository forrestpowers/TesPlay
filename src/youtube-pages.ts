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
