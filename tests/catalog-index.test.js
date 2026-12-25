import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gzipSync, inflateRawSync } from 'node:zlib';
import { createStore } from '../server/store.js';
import { encryptBytes, decryptBytes } from '../server/security.js';
import { validateRemoteUrl } from '../server/media.js';
import { plainText, mediaDate } from '../server/text.js';
import { buildParts, decodePart, composeIndex, queryIndexes, tmdbSized, PART_ITEMS } from '../server/catalog-index.js';
import { createProviderCache, createPartBuilder } from '../server/provider-cache.js';
import { unpacked } from '../server/unpack.js';

// How the catalogue was answered before it was prepared ahead: every title mapped, filtered
// and sorted for each request. The prepared index must give the same answers.
const oldTmdbSized = (url, size) => {
  if (!url || typeof url !== 'string') return url;
  try {
    const u = new URL(url);
    if (u.hostname !== 'image.tmdb.org') return url;
    const match = /^\/t\/p\/[^/]+\/([^/]+)$/.exec(u.pathname);
    if (!match) return url;
    u.pathname = `/t/p/${size}/${match[1]}`;
    return u.toString();
  } catch { return url; }
};
const firstUrl = (value) => (Array.isArray(value) ? value : [value]).find((v) => typeof v === 'string' && /^https?:\/\//i.test(v));
function oldList(kind, lists, selected) {
  if (!selected) return lists.flat();
  return [...new Map(lists.flat().filter((x) => selected.includes(`${kind}:${x?.category_id ?? ''}`)).map((x) => [String(x.series_id ?? x.stream_id), x])).values()];
}
function oldAnswer(sources, { sortRecent = false, preferArtwork = false, page = 1, limit = 60, category = '', allowed = () => true }) {
  const items = sources.flatMap(({ kind, raw }) => raw
    .filter((x) => x && (x.stream_id != null || x.series_id != null) && allowed(`${kind}:${x.category_id ?? ''}`))
    .map((x) => ({
      id: String(x.series_id || x.stream_id), title: plainText(x.name), addedAt: mediaDate(x.added || x.last_modified), type: kind,
      poster: kind === 'live' ? x.stream_icon : oldTmdbSized(x.stream_icon || x.cover, 'w342'),
      ...(kind === 'series' && firstUrl(x.backdrop_path) ? { backdrop: oldTmdbSized(firstUrl(x.backdrop_path), 'w1280') } : {}),
      description: plainText(x.plot), year: String(x.year || x.releaseDate?.slice(0, 4) || ''), category: `${kind}:${String(x.category_id ?? '')}`,
    }))).filter((item) => !category || item.category === category);
  const withArtwork = preferArtwork ? items.filter((item) => { if (!item.poster) return false; try { validateRemoteUrl(item.poster); return true; } catch { return false; } }) : [];
  const filtered = [...(withArtwork.length ? withArtwork : items)];
  if (sortRecent) filtered.sort((a, b) => (Date.parse(b.addedAt || '') || 0) - (Date.parse(a.addedAt || '') || 0));
  return { items: JSON.parse(JSON.stringify(filtered.slice((page - 1) * limit, page * limit))), hasMore: filtered.length > page * limit };
}

// A small generator with a fixed seed, so a failure can be repeated.
function random(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }
const words = ['Night', 'Star', 'Dark', 'Étoile', 'The', 'Море', 'night', 'KING', 'Tom &amp; Jerry', 'a', 'İstanbul', '<b>Bold</b>', 'line\nbreak'];
function rawList(kind, count, next, categories, firstId = 1) {
  const posters = ['https://image.tmdb.org/t/p/original/abc.jpg', 'https://image.tmdb.org/t/p/w500/x_y-z.png?v=1', 'http://images.example/p.jpg', 'not an address', '', null, 'http://127.0.0.1/p.jpg', 'https://user:pw@images.example/p.jpg'];
  return Array.from({ length: count }, (_, i) => {
    const id = firstId + Math.floor(next() * count * 0.9), odd = next();
    return odd < 0.02 ? null : odd < 0.04 ? { name: 'No identifier', category_id: categories[0] } : {
      ...(kind === 'series' ? { series_id: odd < 0.06 ? 0 : id, ...(odd < 0.06 ? { stream_id: id } : {}) } : { stream_id: id }),
      name: Array.from({ length: 1 + Math.floor(next() * 3) }, () => words[Math.floor(next() * words.length)]).join(' '),
      ...(next() < 0.8 ? { added: String(1600000000 + Math.floor(next() * 40) * 86400) } : next() < 0.5 ? { last_modified: '2024-03-01' } : {}),
      [kind === 'series' ? 'cover' : 'stream_icon']: posters[Math.floor(next() * posters.length)],
      ...(kind === 'series' && next() < 0.5 ? { backdrop_path: next() < 0.5 ? ['', 'https://image.tmdb.org/t/p/original/back.jpg'] : 'https://images.example/b.jpg' } : {}),
      plot: next() < 0.3 ? 'A <i>plot</i> &quot;quoted&quot;' : undefined, year: next() < 0.3 ? 1990 + i % 30 : undefined, releaseDate: next() < 0.3 ? '2001-02-03' : undefined,
      category_id: next() < 0.03 ? undefined : categories[Math.floor(next() * categories.length)],
    };
  });
}
async function indexOf(kind, lists, selected) {
  const parts = [];
  for (const list of lists) parts.push(...(await buildParts(kind, list)).map(decodePart));
  const index = await composeIndex(kind, parts, selected ? new Set(selected) : null);
  await index.prepareSearch();
  return index;
}
const answer = (sources, options) => {
  const { hits, hasMore } = queryIndexes(sources, options);
  return { items: hits.map(({ source, position }) => source.index.item(position)), hasMore };
};

test('picture addresses are resized exactly as the full address parser would', () => {
  for (const url of ['https://image.tmdb.org/t/p/original/abc.jpg', 'https://image.tmdb.org/t/p/w500/a_b-c~d.png', 'https://image.tmdb.org/t/p/w500/..', 'https://image.tmdb.org/t/p/w500/.', 'https://image.tmdb.org/t/p/w500/a.',
    'https://image.tmdb.org/t/p/w500/a%20b.jpg', 'https://image.tmdb.org/t/p/w500/a.jpg?x=1', 'https://image.tmdb.org/t/p/w500/a.jpg#f', 'https://image.tmdb.org/t/p/w500/a/b.jpg', 'https://image.tmdb.org/t/p//a.jpg',
    'HTTPS://IMAGE.TMDB.ORG/t/p/w500/a.jpg', 'https://image.tmdb.org:443/t/p/w500/a.jpg', 'http://image.tmdb.org/t/p/w500/a.jpg', 'https://image.tmdb.org.evil.example/t/p/w500/a.jpg', 'https://images.example/t/p/w500/a.jpg',
    'https://image.tmdb.org/t/p/w500/é.jpg', 'https://image.tmdb.org/t/p/w500/a b.jpg', 'https://image.tmdb.org/t/p/w500/a.jpg\n', ' https://image.tmdb.org/t/p/w500/a.jpg', 'nonsense', '', null, undefined, 7])
    assert.equal(tmdbSized(url, 'w342'), oldTmdbSized(url, 'w342'), String(url));
});

test('the prepared catalogue answers pages and sorting exactly as mapping every title did', async () => {
  const next = random(20240601);
  const categories = { movie: ['1', '2', '3', '40', ''], series: ['1', '7', '8'], live: ['1', '2', '5', '9'] };
  for (const selection of ['all', 'chosen']) {
    const sources = [], reference = [];
    const selected = selection === 'all' ? null : ['movie:1', 'movie:3', 'movie:40', 'series:7', 'series:8', 'live:1', 'live:5', 'live:9', 'movie:1'];
    for (const kind of ['movie', 'series', 'live']) {
      // One provider list when everything is loaded; one list per chosen category otherwise, with overlaps.
      const lists = selected
        ? [...new Set(selected.filter((id) => id.startsWith(`${kind}:`)))].map((id, n) => rawList(kind, n === 0 ? PART_ITEMS + 300 : 400, next, n % 2 ? categories[kind] : [id.split(':')[1]]))
        : [rawList(kind, PART_ITEMS * 2 + 77, next, categories[kind])];
      const index = await indexOf(kind, lists, selected);
      sources.push({ kind, index });
      reference.push({ kind, raw: oldList(kind, lists, selected) });
    }
    const loaded = (id) => !selected || selected.includes(id);
    const accesses = [() => true, (id) => id === 'movie:1' || id === 'live:5' || id === 'series:8', (id) => id.startsWith('movie:'), () => false];
    for (const allowed of accesses) for (const kinds of [['movie'], ['series'], ['live'], ['movie', 'series', 'live']]) {
      for (const options of [{}, { page: 2 }, { page: 3, limit: 100 }, { limit: 1 }, { page: 9999 }, { sortRecent: true }, { sortRecent: true, page: 4, limit: 37 },
        { sortRecent: true, preferArtwork: true, limit: 12 }, { preferArtwork: true, page: 3, limit: 12 },
        { category: `${kinds[0]}:1` }, { category: `${kinds[0]}:1`, sortRecent: true, preferArtwork: true }, { category: 'series:8', page: 2 }, { category: 'movie:99' }, { category: `${kinds[0]}:` }]) {
        const used = kinds.map((kind) => sources.find((s) => s.kind === kind));
        const pass = (id) => loaded(id) && allowed(id);
        const got = answer(used.map(({ index }) => ({ index, mask: Uint8Array.from(index.catIds, (id) => ((!options.category || id === options.category) && pass(id) ? 1 : 0)) })),
          { ...options, preferArtwork: Boolean(options.preferArtwork) && !kinds.includes('live') });
        const want = oldAnswer(kinds.map((kind) => reference.find((r) => r.kind === kind)), { ...options, preferArtwork: Boolean(options.preferArtwork) && !kinds.includes('live'), allowed: pass });
        assert.deepEqual(got, want, `${selection} ${kinds} ${JSON.stringify(options)}`);
      }
    }
    // "May this account play this title?" looks a title up by the identifier its provider lists it under.
    for (const { kind, index } of sources) {
      const raw = reference.find((r) => r.kind === kind).raw;
      for (const key of ['1', '5', '77', '300', '2100', '0', 'undefined', '99999999', '', '1\n5', ...raw.slice(0, 40).map((x) => String(x?.series_id ?? x?.stream_id))]) {
        const found = raw.find((x) => x && (x.stream_id != null || x.series_id != null) && String(x.series_id ?? x.stream_id) === key);
        assert.equal(index.categoryOf(key), found ? `${kind}:${found.category_id ?? ''}` : undefined, `${selection} ${kind} ${JSON.stringify(key)}`);
      }
    }
  }
});

test('an empty list, a list of one sent as an object and unusual values are prepared without failing', async () => {
  for (const value of [[], null, undefined, {}, 'text', 5]) {
    const index = await indexOf('movie', [value], null);
    assert.equal(index.count, 0);
    assert.deepEqual(answer([{ index, mask: Uint8Array.from(index.catIds, () => 1) }], { q: 'x', sortRecent: true }), { items: [], hasMore: false });
    assert.equal(index.categoryOf('1'), undefined);
  }
  const one = await indexOf('live', [{ stream_id: 9, name: 'Solo', category_id: 4, releaseDate: 20240101, stream_icon: { odd: true } }], null);
  assert.deepEqual(answer([{ index: one, mask: Uint8Array.of(1) }], {}).items, [{ id: '9', title: 'Solo', type: 'live', poster: { odd: true }, description: '', year: '', category: 'live:4' }]);
  assert.throws(() => decodePart(Buffer.from('not a catalogue part at all')), /catalogue part/);
});

test('catalogue parts are stored encrypted, survive a restart and go when their connection is deleted', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tesplay-parts-')); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let store = createStore({ dataDir });
  const owner = store.createOwner({ name: 'Test', username: 'owner', passwordHash: 'unused' });
  const c = store.saveConnection(owner.id, { type: 'xtream', name: 'IPTV', config: { url: 'https://iptv.example', password: 'secret' } });
  const [bytes] = await buildParts('movie', [{ stream_id: 1, name: 'Private collection', stream_icon: 'https://images.example/secret.jpg', category_id: 3 }]);
  store.writeCatalogPart(c.id, 'get_vod_streams', 0, { fingerprint: 'f', parts: 1, generation: 'g1' }, bytes);
  const raw = Buffer.from(store.db.prepare('SELECT encrypted_value FROM provider_catalog_parts').get().encrypted_value);
  for (const secret of ['Private collection', 'private collection', 'secret.jpg', 'TPC1']) assert.equal(raw.includes(secret), false, secret);
  store.close();
  store = createStore({ dataDir }); t.after(() => store.close());
  const saved = store.readCatalogPart(c.id, 'get_vod_streams', 0);
  assert.deepEqual({ fingerprint: saved.fingerprint, parts: saved.parts, generation: saved.generation }, { fingerprint: 'f', parts: 1, generation: 'g1' });
  assert.deepEqual(Buffer.from(saved.bytes), bytes);
  assert.equal(store.readCatalogPart(c.id, 'get_vod_streams', 1), undefined);
  // A part moved to another row (another list, another position) does not open.
  store.db.prepare("UPDATE provider_catalog_parts SET resource='get_series'").run();
  assert.equal(store.readCatalogPart(c.id, 'get_series', 0), undefined);
  store.db.prepare("UPDATE provider_catalog_parts SET resource='get_vod_streams'").run();
  store.writeCatalogPart(c.id, 'get_vod_streams', 1, { fingerprint: 'f', parts: 2, generation: 'g2' }, bytes);
  store.deleteCatalogParts(c.id, 'get_vod_streams', 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM provider_catalog_parts').get().n, 1);
  // A list saved by an earlier version can be read as bytes, then removed once prepared.
  store.writeProviderCatalog(c.id, 'get_series', 'old', [{ series_id: 2, name: 'Earlier' }]);
  assert.deepEqual(JSON.parse(store.readProviderCatalogBytes(c.id, 'get_series', 'old').toString('utf8')), [{ series_id: 2, name: 'Earlier' }]);
  assert.equal(store.readProviderCatalogBytes(c.id, 'get_series', 'changed'), undefined);
  store.deleteProviderCatalog(c.id, 'get_series');
  assert.equal(store.readProviderCatalog(c.id, 'get_series', 'old'), undefined);
  store.db.prepare('DELETE FROM connections WHERE id=?').run(c.id);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM provider_catalog_parts').get().n, 0);
});

test('encrypted bytes open only with the same key and purpose, and never when altered', () => {
  const key = Buffer.alloc(32, 7), bytes = Buffer.from('catalogue bytes \u00e9\u00e8');
  const sealed = encryptBytes(bytes, key, 'scope:a');
  assert.deepEqual(decryptBytes(sealed, key, 'scope:a'), bytes);
  assert.deepEqual(decryptBytes(new Uint8Array(sealed), key, 'scope:a'), bytes);
  assert.notDeepEqual(encryptBytes(bytes, key, 'scope:a'), sealed);
  assert.throws(() => decryptBytes(sealed, key, 'scope:b'));
  assert.throws(() => decryptBytes(sealed, Buffer.alloc(32, 8), 'scope:a'));
  for (const at of [0, 12, 28, sealed.length - 1]) { const altered = Buffer.from(sealed); altered[at] ^= 1; assert.throws(() => decryptBytes(altered, key, 'scope:a')); }
  assert.throws(() => decryptBytes(sealed.subarray(0, 20), key, 'scope:a'), /incomplete/);
  assert.deepEqual(decryptBytes(encryptBytes(Buffer.alloc(0), key, 's'), key, 's'), Buffer.alloc(0));
});

// A stand-in for the store: what the real one keeps, in memory, with counters.
function fakeStore() {
  const rows = new Map(), legacy = new Map(), s = { writes: 0, reads: 0, rows, legacy, lists: new Map() };
  s.readCatalogPart = (id, resource, part) => { s.reads++; return rows.get(`${id}|${resource}|${part}`); };
  s.writeCatalogPart = (id, resource, part, details, bytes) => { s.writes++; rows.set(`${id}|${resource}|${part}`, { ...details, bytes }); };
  s.deleteCatalogParts = (id, resource, from = 0) => { for (const key of [...rows.keys()]) { const [i, r, p] = key.split('|'); if (i === id && r === resource && Number(p) >= from) rows.delete(key); } };
  s.readCatalogList = (id, resource) => s.lists.get(`${id}|${resource}`);
  s.writeCatalogList = (id, resource, list) => { s.lists.set(`${id}|${resource}`, list); };
  s.catalogLists = (id) => [...[...s.lists].map(([key, list]) => [key.split('|'), list, list.storedAt]), ...[...rows].map(([key, row]) => [key.split('|'), row, 0]).filter(([[i, r, p]]) => p === '0' && !r.includes('@') && !s.lists.has(`${i}|${r}`))]
    .filter(([[i]]) => i === id).map(([[, resource], { fingerprint }, storedAt]) => ({ resource, fingerprint, storedAt }));
  s.catalogPartNames = (id) => [...new Set([...rows.keys()].filter((key) => key.startsWith(`${id}|`)).map((key) => key.split('|')[1]))].map((resource) => ({ resource, parts: 1 + Math.max(...[...rows.keys()].filter((key) => key.startsWith(`${id}|${resource}|`)).map((key) => Number(key.split('|')[2]))) }));
  s.readProviderCatalog = (id, resource, fingerprint) => { const row = legacy.get(`${id}|${resource}`); return row?.fingerprint === fingerprint ? row.value : undefined; };
  s.writeProviderCatalog = (id, resource, fingerprint, value) => { legacy.set(`${id}|${resource}`, { fingerprint, value }); };
  s.deleteProviderCatalog = (id, resource) => { legacy.delete(`${id}|${resource}`); };
  return s;
}
const titles = (index) => answer([{ index, mask: Uint8Array.from(index.catIds, () => 1) }], { limit: 100 }).items.map((item) => item.title);
const film = (id, name, category) => ({ stream_id: id, name, category_id: category });
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

test('a list is fetched once, shared by simultaneous requests, kept across restarts and replaced only on refresh', async () => {
  const store = fakeStore(), c = { id: 'c1', config: { url: 'https://iptv.example', password: 'p', loadedCategories: null } };
  let loads = 0, list = [film(1, 'One', 1), film(2, 'Two', 2)];
  const resources = [{ name: 'get_vod_streams', load: async () => { loads++; return { value: list }; } }];
  let cache = createProviderCache(store);
  const [a, b] = await Promise.all([cache.catalogIndex(c, 'movie', resources), cache.catalogIndex(c, 'movie', resources)]);
  assert.equal(a, b); assert.equal(loads, 1); assert.deepEqual(titles(a), ['One', 'Two']);
  assert.equal(await cache.catalogIndex(c, 'movie', resources), a);
  // After a restart the saved parts are used; the provider is not asked again.
  cache = createProviderCache(store);
  const restarted = await cache.catalogIndex(c, 'movie', resources);
  assert.equal(loads, 1); assert.deepEqual(titles(restarted), ['One', 'Two']); assert.equal(restarted.version, a.version);
  // A refresh that fails keeps the saved list.
  await assert.rejects(cache.catalogIndex(c, 'movie', [{ name: 'get_vod_streams', load: async () => { throw new Error('provider down'); } }], { force: true }), /provider down/);
  assert.deepEqual(titles(await cache.catalogIndex(c, 'movie', resources)), ['One', 'Two']);
  // A refresh replaces it, and readers keep the earlier list until the new one is stored.
  list = [film(3, 'Three', 1)];
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const refresh = cache.catalogIndex(c, 'movie', [{ name: 'get_vod_streams', load: async () => { await gate; loads++; return { value: list }; } }], { force: true });
  assert.deepEqual(titles(await cache.catalogIndex(c, 'movie', resources)), ['One', 'Two']);
  release();
  const refreshed = await refresh;
  assert.deepEqual(titles(refreshed), ['Three']); assert.notEqual(refreshed.version, a.version);
  assert.deepEqual(titles(await cache.catalogIndex(c, 'movie', resources)), ['Three']);
  assert.deepEqual(titles(await createProviderCache(store).catalogIndex(c, 'movie', resources)), ['Three']);
  // Other settings (a new password) are a different catalogue: it is fetched again.
  const changed = { ...c, config: { ...c.config, password: 'new' } };
  list = [film(4, 'Four', 1)];
  assert.deepEqual(titles(await cache.catalogIndex(changed, 'movie', resources)), ['Four']); assert.equal(loads, 3);
  // Forgetting a connection drops what memory holds; the saved parts still answer.
  cache.forget('c1');
  assert.deepEqual(titles(await cache.catalogIndex(changed, 'movie', resources)), ['Four']); assert.equal(loads, 3);
});

test('after a refresh in which one category failed, the others show what is new', async () => {
  const cache = createProviderCache(fakeStore()), c = { id: 'c1', config: { url: 'https://iptv.example' } };
  let day = 1;
  const selected = ['movie:1', 'movie:2', 'movie:3'], resources = [1, 2, 3].map((category) => ({ name: `get_vod_streams:${category}`, load: async () => { if (day === 2 && category === 2) throw new Error('busy'); return { value: [film(category, `Film ${category} of day ${day}`, category)] }; } }));
  await cache.catalogIndex(c, 'movie', resources, { selected }); day = 2;
  await assert.rejects(cache.catalogIndex(c, 'movie', resources, { selected, force: true }), /busy/);
  assert.deepEqual(titles(await cache.catalogIndex(c, 'movie', resources, { selected })).sort(), ['Film 1 of day 2', 'Film 2 of day 1', 'Film 3 of day 2']);
});

test('choosing other categories keeps the lists already saved and fetches only the new ones', async () => {
  const store = fakeStore(), cache = createProviderCache(store), asked = [];
  const lists = { 1: [film(1, 'One', 1), film(9, 'Shared first', 1)], 2: [film(2, 'Two', 2), film(9, 'Shared last', 2), film(5, 'Elsewhere', 3)], 3: [film(5, 'Five', 3)] };
  const connection = (loadedCategories) => ({ id: 'c1', config: { url: 'https://iptv.example', loadedCategories } });
  const index = (c) => cache.catalogIndex(c, 'movie', c.config.loadedCategories.map((id) => ({
    name: `get_vod_streams:${id}`, load: async () => { asked.push(id); return { value: lists[id.split(':')[1]] }; },
  })), { selected: c.config.loadedCategories });
  // A title listed in two chosen categories appears once, where it was first listed, with its last details.
  assert.deepEqual(titles(await index(connection(['movie:1', 'movie:2']))), ['One', 'Shared last', 'Two']);
  assert.deepEqual(asked, ['movie:1', 'movie:2']);
  assert.deepEqual(titles(await index(connection(['movie:2', 'movie:3']))), ['Two', 'Shared last', 'Five']);
  assert.deepEqual(asked, ['movie:1', 'movie:2', 'movie:3']);
  assert.deepEqual(titles(await index(connection(['movie:1']))), ['One', 'Shared first']);
  assert.deepEqual(asked, ['movie:1', 'movie:2', 'movie:3']);
});

test('a list saved by an earlier version is prepared once, removed, and not fetched again', async () => {
  const store = fakeStore(), c = { id: 'c1', config: { url: 'https://iptv.example', loadedCategories: ['movie:1'] } };
  // Earlier versions saved the list as the provider sent it, under a fingerprint of every setting.
  const earlier = createProviderCache({ readProviderCatalog: store.readProviderCatalog, writeProviderCatalog: store.writeProviderCatalog });
  await earlier.catalogCached(c, 'get_vod_streams:movie:1', async () => [film(1, 'Saved before', 1)]);
  store.legacy.get('c1|get_vod_streams:movie:1').fingerprint = earlier.cacheKey(c);
  const resources = [{ name: 'get_vod_streams:movie:1', load: () => assert.fail('a saved list must not be fetched again') }];
  const index = await createProviderCache(store).catalogIndex(c, 'movie', resources, { selected: ['movie:1'] });
  assert.deepEqual(titles(index), ['Saved before']);
  assert.equal(store.legacy.size, 0);
  assert.deepEqual(titles(await createProviderCache(store).catalogIndex(c, 'movie', resources, { selected: ['movie:1'] })), ['Saved before']);
});

test('a list whose stored parts are not all there is fetched again, and one never finished is cleared away', async () => {
  const store = fakeStore(), c = { id: 'c1', config: { url: 'https://iptv.example' } };
  const many = Array.from({ length: PART_ITEMS + 5 }, (_, i) => film(i + 1, `Film ${i + 1}`, 1));
  let loads = 0;
  const resources = [{ name: 'get_vod_streams', load: async () => { loads++; return { value: many }; } }];
  assert.equal((await createProviderCache(store).catalogIndex(c, 'movie', resources)).count, PART_ITEMS + 5);
  assert.equal(store.rows.size, 2);
  store.rows.delete([...store.rows.keys()].at(-1));
  assert.equal((await createProviderCache(store).catalogIndex(c, 'movie', resources)).count, PART_ITEMS + 5);
  assert.equal(loads, 2); assert.equal(store.rows.size, 2);
  assert.equal((await createProviderCache(store).catalogIndex(c, 'movie', resources)).count, PART_ITEMS + 5);
  assert.equal(loads, 2);
  // A shorter list replaces a longer one without leaving its parts behind.
  const short = [{ name: 'get_vod_streams', load: async () => ({ value: [film(1, 'Only', 1)] }) }], cache = createProviderCache(store);
  assert.equal((await cache.catalogIndex(c, 'movie', short, { force: true })).count, 1);
  await settled();
  assert.equal(store.rows.size, 1);
  // The server stopped while a new list was being stored: the earlier one is shown, the pieces go.
  store.rows.set('c1|get_vod_streams@unfinished|0', { ...[...store.rows.values()][0], generation: 'unfinished', parts: 9 });
  assert.deepEqual(titles(await createProviderCache(store).catalogIndex(c, 'movie', resources)), ['Only']);
  await cache.tidy(c);
  assert.equal(store.rows.size, 1); assert.deepEqual(titles(await createProviderCache(store).catalogIndex(c, 'movie', resources)), ['Only']);
});

// Three films as the version before this one stored them.
const EARLIER_PART = inflateRawSync(Buffer.from('xZDBattAEIbH57b0Fcx/SmBddkcbJZlb0kshpeRgcmjQQUjrsLUsBWvj1gRDj73nKfIOvfVdQp4ilFXkWKXXQvcyM//+M3wz0/P35oGIbrGCGIW5r0sIFs3KOygUzU0dIIlC5SBheeMUijx8yheuhVzCQIGRKbSuCL6pW8gtvrRNDbnUyuokU2hms9aFaLf6SJk060Z0NVtlOFPIy9KVUbBasc0UZlV+1TlSq+IMX3bVIffVR1d3wpF+HhB8qDoie5wqq7dKbztI0mjbbOKePu4XuTsHBPZMxme+qsZ7rNnuo8c5CRCw5mRizMTYKbOYRFi/01p/ju3raze4VOnaYumv4xEggMLa5cvnrMiDu2qW661bDDY9Bw84/hdDMmA4Wfy6r7yLGNr8haEn+nhikqlh4VTsv8BgbGj7fhDR6xHR3ehFol36/eLp57fTXaTH1Yevp9tfw8mLfzTos3MZz3eHHaT5H6u+JaJXRPSm7/sN', 'base64'));
test('lists stored by the version before are shown and searched as they are, and replaced by the first refresh', async () => {
  const store = fakeStore(), c = { id: 'c1', config: { url: 'https://iptv.example', loadedCategories: null } };
  const cache = createProviderCache(store), full = cache.cacheKey({ id: 'c1', config: { url: 'https://iptv.example' } });
  store.rows.set('c1|get_vod_streams|0', { fingerprint: full, parts: 1, generation: 'before', bytes: EARLIER_PART });
  const load = async () => ({ value: [{ ...film(1, '4K: Kill (2024)', 1), tmdb_id: 7 }, { ...film(2, 'Kill (2024)', 1), tmdb_id: 7 }] });
  const old = await cache.catalogIndex(c, 'movie', [{ name: 'get_vod_streams', load: () => assert.fail('a stored list must not be fetched in front of a viewer') }]);
  assert.deepEqual(titles(old), ['4K: Kill (2024)', 'Kill (2024)', 'Amélie (2001)']); assert.equal(old.outdated, true);
  const found = (index, q) => answer([{ index, mask: Uint8Array.from(index.catIds, () => 1) }], { q }).items.map((item) => item.title);
  await old.prepareSearch();
  assert.deepEqual(found(old, 'amelie'), ['Amélie (2001)']); assert.deepEqual(found(old, 'kill').length, 2);
  assert.equal(cache.listTimes(c).get('get_vod_streams'), 0, 'it is due at once');
  assert.equal(await cache.renewList(c, 'movie', 'get_vod_streams', load), 'replaced');
  await cache.renewIndex(c, 'movie'); await settled();
  const next = await cache.catalogIndex(c, 'movie', [{ name: 'get_vod_streams', load: () => assert.fail('already renewed') }]);
  assert.equal(next.outdated, false); assert.deepEqual(titles(next), ['Kill (2024)', '4K: Kill (2024)']);
  assert.ok(cache.listTimes(c).get('get_vod_streams') > 0); assert.equal(store.rows.has('c1|get_vod_streams|0'), false); assert.equal(store.rows.size, 1);
});

test('a refresh in the background replaces a list in one step, and keeps the stored one when the answer is empty, short or an error', async () => {
  let now = 1000;
  const store = fakeStore(), c = { id: 'c1', config: { url: 'https://iptv.example' } }, cache = createProviderCache(store, { now: () => now });
  const many = (length, name = 'Film') => Array.from({ length }, (_, i) => film(i + 1, `${name} ${i + 1}`, 1));
  const resources = [{ name: 'get_vod_streams', load: async () => ({ value: many(1000) }) }], index = () => cache.catalogIndex(c, 'movie', resources);
  const renew = (value, options) => cache.renewList(c, 'movie', 'get_vod_streams', typeof value === 'function' ? value : async () => ({ value }), options);
  const first = await index();
  assert.equal(cache.listTimes(c).get('get_vod_streams'), 1000);
  now = 2000;
  for (const [answer, why] of [[[], 'empty'], [many(499), 'under half'], [{}, 'not a list']]) {
    assert.equal(await renew(answer), 'kept', why);
    assert.equal(cache.listTimes(c).get('get_vod_streams'), 1000); assert.equal(await index(), first);
  }
  await assert.rejects(renew(async () => { throw new Error('provider down'); }), /provider down/);
  assert.equal(await index(), first);
  // The same list: only its age changes, nothing is written or joined again.
  const writes = store.writes;
  assert.equal(await renew(many(1000)), 'same'); assert.equal(store.writes, writes);
  assert.equal(cache.listTimes(c).get('get_vod_streams'), 2000); await cache.renewIndex(c, 'movie'); assert.equal(await index(), first);
  assert.equal(createProviderCache(store).listTimes(c).get('get_vod_streams'), 2000, 'the age survives a restart');
  assert.equal(cache.listTimes({ ...c, config: { url: 'https://other.example' } }).get('get_vod_streams'), undefined);
  // A new one: readers have the old index until the new one is ready.
  now = 3000;
  assert.equal(await renew(many(1100, 'New')), 'replaced');
  assert.equal(await index(), first);
  const joining = cache.renewIndex(c, 'movie'); assert.equal(await index(), first); await joining;
  assert.equal((await index()).count, 1100); assert.equal(titles(await index())[0], 'New 1');
  // Believed after all, when told so.
  assert.equal(await renew(many(3), { believe: (items, stored) => items === 3 && stored === 1100 }), 'replaced');
  // Someone presses Refresh while a background answer is being turned down: they get what the provider has.
  await renew(many(1000)); await cache.renewIndex(c, 'movie');
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const background = renew(async () => { await gate; return { value: [] }; });
  const asked = cache.catalogIndex(c, 'movie', [{ name: 'get_vod_streams', load: async () => ({ value: many(5, 'Asked') }) }], { force: true });
  release();
  assert.equal(await background, 'kept'); assert.equal((await asked).count, 5);
});

test('memory for prepared catalogues is bounded: the least recently used is dropped and read back when needed', async () => {
  const store = fakeStore(), cache = createProviderCache(store, { memoryBytes: 1 });
  const c = (id) => ({ id, config: { url: 'https://iptv.example' } });
  const resources = (name) => [{ name: 'get_vod_streams', load: async () => ({ value: [film(1, name, 1)] }) }];
  const first = await cache.catalogIndex(c('a'), 'movie', resources('A'));
  await cache.catalogIndex(c('b'), 'movie', resources('B'));
  const again = await cache.catalogIndex(c('a'), 'movie', [{ name: 'get_vod_streams', load: () => assert.fail('read back from the store') }]);
  assert.notEqual(again, first); assert.deepEqual(titles(again), ['A']);
});

test('the second thread ends after a rest, also when the last list broke off', { skip: process.platform !== 'linux' }, async (t) => {
  // In a process of its own, whose threads can be counted.
  const folder = mkdtempSync(join(tmpdir(), 'tesplay-threads-')), file = join(folder, 'broken-list.mjs'); t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(file, `
    import { readFileSync } from 'node:fs';
    import { createPartBuilder } from ${JSON.stringify(new URL('../server/provider-cache.js', import.meta.url).href)};
    const threads = () => Number(/Threads:\\s+(\\d+)/.exec(readFileSync('/proc/self/status', 'utf8'))[1]), wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await wait(100);
    const builder = createPartBuilder({ workerBytes: 0, idleMs: 150 }), before = threads();
    await builder.fromStream('movie', (async function* () { yield Buffer.from('[{"stream_id":1},'); await wait(100); throw new Error('reset'); })()).catch(() => {});
    const after = threads(); for (let i = 0; i < 60 && threads() > before; i++) await wait(50);
    console.log(JSON.stringify({ started: after > before, ended: threads() <= before })); process.exit();
  `);
  assert.deepEqual(JSON.parse((await promisify(execFile)(process.execPath, [file])).stdout), { started: true, ended: true });
});

test('a long list is read on a second thread as it arrives, compressed or not, with the same result and the same errors', async (t) => {
  const builder = createPartBuilder({ workerBytes: 0, idleMs: 50 }), near = createPartBuilder({ workerBytes: 1 << 30 }); t.after(() => { builder.close(); near.close(); });
  const list = Array.from({ length: PART_ITEMS * 3 + 9 }, (_, i) => ({ stream_id: i + 1, name: `Film ${i} é`, plot: i % 5 ? `He said "yes", {twice}, and left. ${'x'.repeat(i % 90)}` : '},{', cast: [{ name: 'A' }, { name: 'B' }], category_id: i % 7, added: String(1700000000 + i) }));
  const text = Buffer.from(JSON.stringify(list)), spaced = Buffer.from(`\ufeff \n${JSON.stringify(list, null, 1)}\n`);
  const chunks = (bytes, size) => Readable.from((function* () { for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size); })());
  const here = await builder.fromValue('movie', list);
  assert.equal(here.items, list.length);
  for (const from of [builder, near]) for (const [bytes, size] of [[text, 16384], [text, text.length], [text, 100_001], [spaced, 65536], [gzipSync(text), 16384], [gzipSync(text), 1777]]) {
    const there = await from.fromStream('movie', chunks(bytes, size), { maxBytes: 1 << 26 });
    assert.deepEqual({ items: there.items, digest: there.digest, parts: there.parts.length }, { items: here.items, digest: here.digest, parts: here.parts.length });
    there.parts.forEach((part, n) => assert.deepEqual(Buffer.from(part), here.parts[n]));
  }
  for (const from of [builder, near]) {
    for (const bad of [Buffer.from('<html>busy</html>'), text.subarray(0, text.length - 40), gzipSync(text).subarray(0, 9000), Buffer.alloc(0), Buffer.concat([text, Buffer.from('more')]), Buffer.from([0x1f, 0x8b, 1, 2, 3])])
      await assert.rejects(from.fromStream('movie', chunks(bad, 5000), { maxBytes: 1 << 26 }), (error) => error.status === 502 && /invalid response/.test(error.message));
    await assert.rejects(from.fromStream('movie', chunks(Buffer.from(JSON.stringify({ user_info: { auth: 0 } })), 10)), /rejected these credentials/);
    // The limit is on what it unpacks to, not on what arrives.
    const small = gzipSync(Buffer.from(JSON.stringify(Array(20_000).fill(film(1, 'Same', 1)))));
    await assert.rejects(from.fromStream('movie', chunks(small, 900), { maxBytes: 500_000 }), /too large/);
    // A connection that breaks off half way is an error, not a short list.
    await assert.rejects(from.fromStream('movie', (async function* () { yield text.subarray(0, 90_000); throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); })()), (error) => error.status === 502);
    assert.equal((await from.fromStream('movie', chunks(Buffer.from('[]'), 1))).items, 0);
  }
  const plain = []; for await (const chunk of unpacked([Buffer.from('one'), Buffer.alloc(0), Buffer.from('two')])) plain.push(chunk.toString());
  assert.equal(plain.join(''), 'onetwo');
});
