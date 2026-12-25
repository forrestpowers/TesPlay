// Finding titles by what someone types, best matches first.
//
// An index keeps every word its titles use once, and which titles have each word. A search
// looks its words up among those (tens of thousands of words, not a hundred thousand titles),
// so its cost follows the number of matches, not the length of the list.
import { searchWords, isYear } from "./catalog-text.js";

/** How well a title matches a search; the lower the better. */
export const EXACT = 0, EXACT_BUT_ARTICLE = 1, BEGINS = 2, PHRASE = 3, ALL_WORDS = 4, BEGINS_PARTLY = 5, WORD_BEGINNINGS = 6, INSIDE = 7, NONE = 255;
const WHOLE = 3, BEGUN = 2, PART = 1;
const ARTICLES = new Set(["the", "a", "an"]);
// "Rocky 2" is listed as "Rocky II" as often as not. A lone "v" or "x" is left a letter.
const ROMAN = ["ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "x"], NUMERALS = new Map();
ROMAN.forEach((roman, i) => { NUMERALS.set(String(i + 2), roman); if (roman.length > 1) NUMERALS.set(roman, String(i + 2)); });

/** The words of the index that match one typed word: `{ whole, begun, part }`, as word numbers. */
function matching(index, typed) {
  const { words, wordText, wordStarts } = index;
  const whole = [words.get(typed), words.get(NUMERALS.get(typed))].filter((word) => word !== undefined), begun = [], part = [];
  // One letter is in nearly every title: only words that begin with it count.
  const lone = typed.length === 1 && typed < "\x7f", needle = lone ? `\n${typed}` : typed;
  let low = 0;
  for (let at = wordText.indexOf(needle); at !== -1;) {
    const from = lone ? at + 1 : at;
    let high = words.size - 1;
    while (low < high) { const middle = (low + high + 1) >>> 1; if (wordStarts[middle] <= from) low = middle; else high = middle - 1; }
    const starts = wordStarts[low] === from;
    if (!starts) part.push(low); else if (wordStarts[low + 1] - 1 !== from + typed.length) begun.push(low);
    at = wordText.indexOf(needle, wordStarts[low + 1] - 1);
  }
  return { whole, begun, part };
}

/**
 * The ways to read what was typed, as lists of words. "spiderman" is also "spider man", and
 * "wall e" also "walle"; `together` marks the two halves of a word taken apart, which must
 * stand side by side.
 */
function readings(index, typed) {
  const list = [{ words: typed }], { words, titlesOf, uses, nameWords, nameStarts, wordStarts, wordText } = index;
  const letters = typed.findIndex((word, i) => word.length === 1 && typed[i + 1]?.length === 1);
  if (letters >= 0) {
    let end = letters;
    while (typed[end]?.length === 1) end++;
    if (end - letters > 2) list.push({ words: [...typed.slice(0, letters), typed.slice(letters, end).join(""), ...typed.slice(end)] });
  }
  for (let i = 0; i + 1 < typed.length && list.length < 4; i++)
    if (words.has(typed[i] + typed[i + 1])) list.push({ words: [...typed.slice(0, i), typed[i] + typed[i + 1], ...typed.slice(i + 2)] });
  for (let i = 0; i < typed.length && list.length < 6; i++) {
    const word = typed[i], last = i === typed.length - 1;
    for (let cut = 1; cut < word.length && word.length > 3 && list.length < 6; cut++) {
      const left = words.get(word.slice(0, cut)), rest = word.slice(cut), right = words.get(rest);
      if (left === undefined || (right === undefined && !(last && cut > 2))) continue;
      // Worth trying only when some title has the two side by side.
      const beside = (next) => next === right || (right === undefined && wordText.startsWith(rest, wordStarts[next]));
      let found = false;
      for (let n = uses[left]; n < uses[left + 1] && !found; n++)
        for (let at = nameStarts[titlesOf[n]]; at + 1 < nameStarts[titlesOf[n] + 1] && !found; at++) found = nameWords[at] === left && beside(nameWords[at + 1]);
      if (found) list.push({ words: [...typed.slice(0, i), word.slice(0, cut), rest, ...typed.slice(i + 1)], together: i });
    }
  }
  return list;
}

/**
 * The same as `read`, for one word. Most searches pass through this while being typed, and
 * "the" or "a" is in a third of all titles: nothing is noted that one word has no use for.
 */
function readWord(index, typed, note) {
  const { uses, titlesOf, nameWords, nameStarts, shape, words } = index, { whole, begun, part } = matching(index, typed);
  const the = words.get("the"), a = words.get("a"), an = words.get("an");
  for (const word of whole) for (let n = uses[word]; n < uses[word + 1]; n++) {
    const title = titlesOf[n], from = nameStarts[title], own = from + shape[title * 3], main = shape[title * 3 + 1], first = nameWords[own];
    if (main > 1 && nameWords[own + 1] === word && (first === the || first === a || first === an)) note(title, main > 2 ? BEGINS : EXACT_BUT_ARTICLE);
    else if (main && first === word) note(title, main > 1 ? BEGINS : EXACT);
    else note(title, main && nameWords[from] === word ? BEGINS : PHRASE);
  }
  for (const word of begun) for (let n = uses[word]; n < uses[word + 1]; n++) {
    const title = titlesOf[n], from = nameStarts[title], own = from + shape[title * 3], first = nameWords[own];
    const leads = first === word || nameWords[from] === word || (own + 1 < nameStarts[title + 1] && nameWords[own + 1] === word && (first === the || first === a || first === an));
    note(title, leads && shape[title * 3 + 1] ? BEGINS_PARTLY : WORD_BEGINNINGS);
  }
  for (const word of part) for (let n = uses[word]; n < uses[word + 1]; n++) note(titlesOf[n], INSIDE);
}

/** Finds the titles one reading matches and notes how well. */
function read(index, { words, together = -1 }, note) {
  const { count, uses, titlesOf, nameWords, nameStarts, shape } = index, size = words.length;
  const found = words.map((word) => matching(index, word));
  const cost = (word) => [...word.whole, ...word.begun, ...word.part].reduce((sum, w) => sum + uses[w + 1] - uses[w], 0);
  const steps = [...new Set(words)].map((word) => found[words.indexOf(word)]).map((word) => ({ word, cost: cost(word) })).sort((a, b) => a.cost - b.cost);
  if (!steps.length || !steps[0].cost) return;
  // `step[t]` words are found in title t; `least[t]` is the weakest way one of them was.
  const step = new Uint8Array(count), least = new Uint8Array(count).fill(WHOLE);
  let titles = [];
  steps.forEach(({ word }, done) => {
    titles = [];
    for (const [how, list] of [[WHOLE, word.whole], [BEGUN, word.begun], [PART, word.part]])
      for (const w of list) for (let n = uses[w]; n < uses[w + 1]; n++) {
        const title = titlesOf[n];
        if (step[title] !== done) continue;
        step[title] = done + 1;
        if (how < least[title]) least[title] = how;
        titles.push(title);
      }
  });
  const last = found[size - 1], begun = new Set(last.begun), year = size > 1 && isYear(words[size - 1]) ? index.words.get(words[size - 1]) : undefined;
  const same = (k, word) => found[k].whole[0] === word || found[k].whole[1] === word;
  /** Whether the first `length` typed words stand at `at`; the last one may be only begun when `partly`. */
  const stands = (at, end, length, partly) => {
    if (at + length > end) return false;
    for (let k = 0; k < length; k++) if (!same(k, nameWords[at + k]) && !(partly && k === size - 1 && begun.has(nameWords[at + k]))) return false;
    return true;
  };
  const articles = [...ARTICLES].map((word) => index.words.get(word));
  for (const title of titles) {
    const from = nameStarts[title], end = nameStarts[title + 1], lead = shape[title * 3], main = shape[title * 3 + 1], own = from + lead, after = own + main;
    let how = NONE;
    if (together >= 0) {
      let beside = false;
      for (let at = from; at + 1 < end && !beside; at++) beside = same(together, nameWords[at]) && (same(together + 1, nameWords[at + 1]) || (together + 1 === size - 1 && begun.has(nameWords[at + 1])));
      if (!beside) continue;
    }
    if (least[title] === WHOLE) {
      // A year typed after the title: the title's own year, not part of its name.
      let length = size;
      if (year !== undefined) for (let at = after; at < end; at++) if (nameWords[at] === year) length = size - 1;
      const article = main > 1 && articles.includes(nameWords[own]);
      for (const at of article ? [from, own, own + 1] : lead ? [from, own] : [from]) {
        if (!main || !stands(at, end, length)) continue;
        how = Math.min(how, at + length < after ? BEGINS : at === own + 1 ? EXACT_BUT_ARTICLE : EXACT);
      }
      if (how === NONE) {
        how = ALL_WORDS;
        for (let at = from; at + size <= end && how !== PHRASE; at++) if (stands(at, end, size)) how = PHRASE;
      }
    } else if (main && (stands(from, end, size, true) || stands(own, end, size, true) || (articles.includes(nameWords[own]) && stands(own + 1, end, size, true)))) how = together < 0 ? BEGINS_PARTLY : WORD_BEGINNINGS;
    else how = least[title] === BEGUN ? WORD_BEGINNINGS : INSIDE;
    note(title, how);
  }
}

/** Up to this many matches are listed by themselves; more are found by going through all titles. */
const FEW = 4096;
/**
 * How well each title of `index` matches `query` (`how`) and, unless there are very many,
 * which titles do (`titles`, in no order). Null when none does.
 */
export function search(index, query) {
  const typed = searchWords(query);
  if (!typed.length || !index.count) return null;
  const how = new Uint8Array(index.count).fill(NONE), titles = [];
  let matches = 0;
  const note = (title, well) => {
    if (how[title] === NONE && matches++ < FEW) titles.push(title);
    if (well < how[title]) how[title] = well;
  };
  const run = (words) => {
    for (const reading of readings(index, words)) if (reading.words.length === 1) readWord(index, reading.words[0], note); else read(index, reading, note);
    return matches && { how, titles: matches > FEW ? null : titles };
  };
  const found = run(typed);
  if (found) return found;
  // Not every list gives a title's year, and people misremember it: look without it.
  return typed.length > 1 && isYear(typed.at(-1)) && run(typed.slice(0, -1)) || null;
}
