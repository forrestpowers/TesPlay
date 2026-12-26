import type { MediaItem } from './types';

/** My List is kept apart by kind: live channels, past programs, movies, shows and YouTube each have their own list. */
export const MY_LIST_GROUPS = [
  { id: 'live', title: 'Live TV' },
  { id: 'catchup', title: 'Catch-up' },
  { id: 'movies', title: 'Movies' },
  { id: 'series', title: 'TV shows' },
  { id: 'youtube', title: 'YouTube' },
  { id: 'other', title: 'Other' },
] as const;
export type MyListGroupId = typeof MY_LIST_GROUPS[number]['id'];

export function myListGroup(item: MediaItem): MyListGroupId {
  if (item.providerType === 'youtube' || item.source === 'YouTube') return 'youtube';
  if (item.type === 'live') return 'live';
  if (item.type === 'video' && item.id.startsWith('catchup:')) return 'catchup';
  if (item.type === 'movie') return 'movies';
  if (item.type === 'series' || item.type === 'episode' || (item.type === 'folder' && !!item.seriesId)) return 'series';
  return 'other';
}

/** The non-empty lists, in a fixed order, each keeping the order items were saved in. */
export function groupMyList(items: MediaItem[]): { id: MyListGroupId; title: string; items: MediaItem[] }[] {
  return MY_LIST_GROUPS.map(group => ({ ...group, items: items.filter(item => myListGroup(item) === group.id) })).filter(group => group.items.length);
}

/** Home section ids of the lists, which replace the single `my-list` section of older arrangements. */
export const myListSectionIds = MY_LIST_GROUPS.map(group => `my-list:${group.id}`);

/**
 * Most-started first, then most-watched. Channels never played keep their saved order after
 * the played ones, and so do equal totals.
 */
export function mostPlayedFirst(items: MediaItem[], use: Record<string, { plays: number; seconds: number }> | undefined, key: (item: MediaItem) => string): MediaItem[] {
  if (!use) return items;
  return items.map((item, index) => ({ item, index, plays: use[key(item)]?.plays || 0, seconds: use[key(item)]?.seconds || 0 }))
    .sort((a, b) => b.plays - a.plays || b.seconds - a.seconds || a.index - b.index)
    .map(entry => entry.item);
}
