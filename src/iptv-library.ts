import type { Connection, MediaItem } from './types';
import type { CatalogResult } from './library-browser';

export const isIptv = (c: Connection) => ['xtream', 'm3u'].includes(c.type);
export const supportsIptvKind = (c: Connection, kind: string) => isIptv(c) &&
  (c.type !== 'm3u' || kind === 'live') && (!c.access || c.access.kinds.includes(kind)) &&
  (!Array.isArray(c.loadedCategories) || c.loadedCategories.some(id => c.type === 'm3u' || id.startsWith(`${kind}:`)));

/** Whether two answers name the same categories: then the list on screen stays as it is. */
export const sameCategories = (a: CatalogResult['categories'], b: CatalogResult['categories']) =>
  a === b || !!a && !!b && a.length === b.length && a.every((x, i) => x.id === b[i].id && x.name === b[i].name);
export type IptvCategory = { name: string; sources: { connectionId: string; id: string }[] };
export function bundleIptvCategories(results: Record<string, CatalogResult>): IptvCategory[] {
  const groups = new Map<string, IptvCategory>();
  for (const [connectionId, result] of Object.entries(results)) for (const category of result.categories || []) {
    const key = category.name.trim().toLowerCase();
    const group = groups.get(key) || { name: category.name, sources: [] };
    group.sources.push({ connectionId, id: category.id }); groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The first of each list, then the second of each, and so on. */
export const takeTurns = <T,>(lists: T[][]): T[] => Array.from({ length: Math.max(0, ...lists.map(list => list.length)) }, (_, i) => lists.flatMap(list => i < list.length ? [list[i]] : [])).flat();
// "4K: Kill" belongs beside "Kill". Channels keep their prefix: "US: " is how people know them.
const sortTitle = (item: MediaItem) => item.type === 'live' ? item.title : item.title.replace(/^(?:[48]K\w*|UHD|HDR\w*|HEVC)\s*[:|\-–]\s*/i, '');
/**
 * One page from every connection. A search keeps the server's order, best matches first; a page
 * of the library goes by title, copies of one film in the server's order: easiest to play first.
 */
export function bundleIptvItems(results: Record<string, CatalogResult>, searched = false): MediaItem[] {
  if (searched) return takeTurns(Object.values(results).map(result => result.items));
  return Object.values(results).flatMap(result => result.items).map(item => ({ item, title: sortTitle(item) }))
    .sort((a, b) => a.title.localeCompare(b.title)).map(({ item }) => item);
}
