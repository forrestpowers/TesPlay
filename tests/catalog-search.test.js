import test from 'node:test';
import assert from 'node:assert/strict';
import { buildParts, decodePart, composeIndex, queryIndexes } from '../server/catalog-index.js';
import { marksHeavy, readName, searchWords } from '../server/catalog-text.js';

let nextId = 1;
/** An index of names, or of `[name, { ...provider fields }]`; each newer than the one after it. */
async function indexOf(kind, names) {
  const raw = names.map((entry, i) => {
    const [name, more] = [entry].flat();
    return { [kind === 'series' ? 'series_id' : 'stream_id']: nextId++, name, category_id: 1, added: String(1700000000 - i * 1000), ...more };
  });
  const index = await composeIndex(kind, (await buildParts(kind, raw)).map(decodePart));
  await index.prepareSearch();
  return index;
}
const all = (index) => ({ index, mask: Uint8Array.from(index.catIds, () => 1) });
const query = (sources, options) => { const { hits, hasMore } = queryIndexes(sources, options); return { titles: hits.map(({ source, position }) => source.index.item(position).title), hasMore }; };
const find = (index, q, options) => query([all(index)], { q, ...options }).titles;

test('names lose what a provider adds to them, and only that', () => {
  const read = (name, options) => { const { words, lead, main, heavy } = readName(name, options); return [words.slice(0, lead).join(' '), words.slice(lead, lead + main).join(' '), words.slice(lead + main).join(' '), heavy]; };
  for (const [name, ...want] of [
    ['4KDV: Kill (2024)', '4kdv', 'kill', '2024', true], ['4K: 1899 (2022)', '4k', '1899', '2022', true], ['Kill (2024)', '', 'kill', '2024', false],
    ['SUB: Monarch: The Big Bear of Tallac (1977)', 'sub', 'monarch the big bear of tallac', '1977', false], ["When the Party's Over (1993)", '', 'when the partys over', '1993', false],
    ['Alien: Romulus (2024)', '', 'alien romulus', '2024', false], ['Amélie (2001) [4K HDR]', '', 'amelie', '2001 4k hdr', true], ['1917', '', '1917', '', false],
    ['US| ESPN ᶠᴴᴰ', 'us', 'espn', 'fhd', false], ['US: ESPN HD (Backup)', 'us', 'espn', 'hd backup', false], ['S.W.A.T. (2017)', '', 'swat', '2017', false], ['M*A*S*H', '', 'mash', '', false], ['WALL·E (2008)', '', 'wall e', '2008', false],
    ['Tom & Jerry', '', 'tom and jerry', '', false], ['Брат 2 (2000)', '', 'брат 2', '2000', false], ['!!!', '', '!!!', '', false],
  ]) assert.deepEqual(read(name), want, name);
  assert.deepEqual(read('##### SPORTS #####', { live: true })[1], '', 'a heading is not a channel');
  assert.deepEqual(read('Kill', { year: '2024' }), ['', 'kill', '2024', false]);
  for (const heavy of ['4K MOVIES', 'UHD | FILMS', 'Movies [HDR]', 'HEVC']) assert.equal(marksHeavy(heavy), true, heavy);
  for (const light of ['Movies', 'Action HD', 'Dvorak', 'Block 4', undefined]) assert.equal(marksHeavy(light), false, String(light));
  assert.deepEqual(searchWords("  Ocean's  ELEVEN "), ['oceans', 'eleven']);
  assert.ok(searchWords('word '.repeat(50)).length <= 12);
});

test('a search puts the exact title first, then beginnings, whole words and the rest, newer first among equals', async () => {
  const index = await indexOf('movie', ['Killer Heat (2024)', 'Skills (2023)', 'To Kill a Mockingbird (1962)', 'Kill Bill: Vol. 1 (2003)', 'Kill Zone (2005)', 'The Kill (1968)', 'SUB: Kill (2008)', '4K: Kill (2024)', 'Kill (2024)', 'Unrelated (2020)']);
  assert.deepEqual(find(index, 'kill'), ['SUB: Kill (2008)', '4K: Kill (2024)', 'Kill (2024)', 'The Kill (1968)', 'Kill Bill: Vol. 1 (2003)', 'Kill Zone (2005)', 'To Kill a Mockingbird (1962)', 'Killer Heat (2024)', 'Skills (2023)']);
  assert.deepEqual(find(index, 'KILL 2024').slice(0, 3), ['4K: Kill (2024)', 'Kill (2024)', 'Killer Heat (2024)']);
  assert.deepEqual(find(index, 'zzz'), []); assert.deepEqual(find(index, '   ').length, 0);
  // Words in any order; accents, punctuation and prefixes make no difference; a year that is wrong is left out.
  const more = await indexOf('movie', ['4KDV: Amélie (2001)', 'Mission: Impossible - Fallout (2018)', 'WALL·E (2008)', 'Spider-Man: No Way Home (2021)', 'The Godfather: Part II (1974)', 'Man of Steel (2013)', 'S.W.A.T. (2003)', 'Brat 2 (2000)', 'Blade Runner 2049 (2017)', "Ocean's Eleven (2001)"]);
  for (const [typed, want] of [['amelie', '4KDV: Amélie (2001)'], ['Amélie 2001', '4KDV: Amélie (2001)'], ['fallout mission impossible', 'Mission: Impossible - Fallout (2018)'], ['wall-e', 'WALL·E (2008)'], ['walle', 'WALL·E (2008)'],
    ['spiderman', 'Spider-Man: No Way Home (2021)'], ['spider man', 'Spider-Man: No Way Home (2021)'], ['spiderma', 'Spider-Man: No Way Home (2021)'], ['godfather 2', 'The Godfather: Part II (1974)'], ['steel man', 'Man of Steel (2013)'],
    ['swat', 'S.W.A.T. (2003)'], ['s.w.a.t', 'S.W.A.T. (2003)'], ['blade runner 2049', 'Blade Runner 2049 (2017)'], ['oceans eleven', "Ocean's Eleven (2001)"], ['brat 1999', 'Brat 2 (2000)']]) assert.equal(find(more, typed)[0], want, typed);
  // A channel is found by its own name before those that only begin like it.
  const live = await indexOf('live', ['US: ESPNEWS HD', 'US: ESPN 2 HD', '##### ESPN #####', 'US: ESPN HD', 'UK: BT ESPN', 'ESPN Deportes']);
  assert.deepEqual(find(live, 'espn'), ['US: ESPN HD', 'US: ESPN 2 HD', 'ESPN Deportes', '##### ESPN #####', 'UK: BT ESPN', 'US: ESPNEWS HD']);
  assert.equal(find(live, 'us espn')[0], 'US: ESPN HD');
  // Films and series go before channels where they match as well; the better match goes first whatever it is.
  const mixed = query([all(await indexOf('movie', ['Fox Hunt (2020)', 'Fox (2010)'])), all(await indexOf('series', ['Fox (2015)'])), all(live), all(await indexOf('live', ['US: FOX HD']))], { q: 'fox' });
  assert.deepEqual(mixed.titles.sort(), ['Fox (2010)', 'Fox (2015)', 'Fox Hunt (2020)', 'US: FOX HD'].sort());
  assert.deepEqual(query([all(await indexOf('movie', ['Fox Hunt (2020)', 'Fox (2010)'])), all(await indexOf('live', ['US: FOX HD']))], { q: 'fox' }).titles, ['Fox (2010)', 'US: FOX HD', 'Fox Hunt (2020)']);
});

test('pages of a search follow each other without gaps or repeats, and only show what the account may see', async () => {
  const names = Array.from({ length: 500 }, (_, i) => [`${['4K: ', '', 'SUB: '][i % 3]}${['Kill', 'Kill Bill', 'The Killing', 'Skill'][i % 4]} ${i % 9 ? '' : '(2024)'}`, { category_id: i % 5, tmdb_id: 1 + (i % 60), added: String(1700000000 + (i % 7)) }]);
  const film = await indexOf('movie', names), channels = await indexOf('live', Array.from({ length: 90 }, (_, i) => [`Kill TV ${i}`, { category_id: i % 3 }]));
  const allowed = new Set(['movie:1', 'movie:3', 'live:2']);
  for (const options of [{}, { sortRecent: true }]) for (const open of [true, false]) {
    const sources = [film, channels].map((index) => ({ index, mask: Uint8Array.from(index.catIds, (id) => (open || allowed.has(id) ? 1 : 0)) }));
    const page = (n, limit) => queryIndexes(sources, { q: 'kill', page: n, limit, ...options });
    const key = ({ source, position }) => `${source.index.kind}:${position}`;
    const whole = page(1, 10_000).hits.map(key);
    assert.equal(new Set(whole).size, whole.length); assert.equal(whole.length, open ? 590 : 230);
    const paged = [];
    for (let n = 1; ; n++) { const { hits, hasMore } = page(n, 37); paged.push(...hits.map(key)); if (!hasMore) break; }
    assert.deepEqual(paged, whole);
    if (!open) for (const { source, position } of page(1, 10_000).hits) assert.ok(allowed.has(source.index.item(position).category));
  }
});

test('a word that is in thousands of titles gives the same order as one in a few', async () => {
  const names = (from, category_id) => Array.from({ length: 3000 }, (_, i) => [['Kill', 'The Kill', 'Kill Bill', 'The Kill Bill', 'To Kill', '4K: Kill', 'Killer', 'Skill', 'The Killing'][(from + i) % 9], { category_id, added: String(1700000000 - (i * 7) % 11) }]);
  const few = await indexOf('movie', names(0, 1)), many = await indexOf('movie', [...names(0, 1), ...names(4, 2)]);
  for (const q of ['kill', 'the', 'the kill']) assert.deepEqual(query([{ index: many, mask: Uint8Array.from(many.catIds, (id) => (id === 'movie:1' ? 1 : 0)) }], { q, limit: 10_000 }), query([all(few)], { q, limit: 10_000 }), q);
  assert.deepEqual([...new Set(find(few, 'kill', { limit: 10_000 }))], ['Kill', '4K: Kill', 'The Kill', 'Kill Bill', 'The Kill Bill', 'To Kill', 'Killer', 'The Killing', 'Skill']);
});

test('a film listed several times: each copy stays, the one that plays most easily first; a Home row shows only that one', async () => {
  const copies = [['4KDV: Kill (2024)', { tmdb_id: 7, category_id: 2 }], ['4K: Kill (2024)', { tmdb_id: 7, category_id: 2 }], ['Other (2024)', { tmdb_id: 8, category_id: 1 }], ['Kill (2024)', { tmdb_id: 7, category_id: 1 }],
    ['Quiet (2023)', { tmdb_id: 9, category_id: 3 }], ['Quiet (2023)', { tmdb_id: 9, category_id: 1 }], ['No number (2022)', { category_id: 1 }], ['No number (2022)', { tmdb_id: 0, category_id: 1 }]].map(([name, more]) => [name, { stream_icon: 'https://image.tmdb.org/t/p/w500/a.jpg', ...more }]);
  const index = await indexOf('movie', copies), category = (id) => index.catIds.indexOf(`movie:${id}`);
  // Category 3 is called "4K Movies": its titles do not say so themselves.
  const heavy = new Uint8Array(index.catIds.length); heavy[category(3)] = 1;
  const items = (options, mask = Uint8Array.from(index.catIds, () => 1)) => queryIndexes([{ index, mask, heavy }], options).hits.map(({ position }) => { const { title, category: at } = index.item(position); return `${title} ${at.slice(6)}`; });
  assert.deepEqual(items({}), ['Kill (2024) 1', '4KDV: Kill (2024) 2', 'Other (2024) 1', '4K: Kill (2024) 2', 'Quiet (2023) 1', 'Quiet (2023) 3', 'No number (2022) 1', 'No number (2022) 1']);
  assert.deepEqual(items({ q: 'kill' }), ['Kill (2024) 1', '4KDV: Kill (2024) 2', '4K: Kill (2024) 2']);
  assert.deepEqual(items({ sortRecent: true })[0], 'Kill (2024) 1');
  const home = { sortRecent: true, preferArtwork: true, onePerFilm: true };
  assert.deepEqual(items(home), ['Kill (2024) 1', 'Other (2024) 1', 'Quiet (2023) 1', 'No number (2022) 1', 'No number (2022) 1']);
  assert.deepEqual([1, 2, 3].flatMap((page) => items({ ...home, page, limit: 2 })), items(home));
  assert.equal(queryIndexes([{ index, mask: Uint8Array.from(index.catIds, () => 1) }], { ...home, limit: 5 }).hasMore, false);
  // Copies in categories an account may not see are never chosen, nor counted.
  const only = Uint8Array.from(index.catIds, (id) => (id === 'movie:2' ? 1 : 0));
  assert.deepEqual(items(home, only), ['4KDV: Kill (2024) 2']); assert.deepEqual(items({}, only), ['4KDV: Kill (2024) 2', '4K: Kill (2024) 2']);
});

test('the index knows which channels share a programme guide', async () => {
  const live = await indexOf('live', [['BBC One HD', { stream_id: 1, epg_channel_id: 'BBC1.uk' }], ['BBC One FHD', { stream_id: 2, epg_channel_id: ' bbc1.UK ' }], ['BBC One +1', { stream_id: 3, epg_channel_id: 'bbc1.uk' }], ['News', { stream_id: 4, epg_channel_id: null }], ['More', { stream_id: 5, epg_channel_id: '' }]]);
  assert.equal(live.guideOf('1'), 'bbc1.uk'); assert.equal(live.guideOf('2'), live.guideOf('1')); assert.equal(live.guideOf('3'), 'bbc1.uk+1');
  assert.equal(live.guideOf('4'), null); assert.equal(live.guideOf('5'), null); assert.equal(live.guideOf('99'), undefined);
  assert.equal((await indexOf('movie', ['Film'])).guideOf('1'), undefined);
});
