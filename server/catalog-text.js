// What a title says, in a form that can be searched.
//
// Providers write "4KDV: Amélie (2001)", "US| ESPN ᶠᴴᴰ" or "S.W.A.T.: Under Siege". People type
// "amelie", "espn" and "swat". Names and searches are both brought down to plain words here:
// lower case, no accents, no punctuation. The words a provider puts around a title (its
// language, picture quality, year) are kept apart from the title itself, so "kill" finds
// "4K: Kill (2024)" as the exact title it is.

const PLAIN = { ß: "ss", æ: "ae", œ: "oe", ø: "o", đ: "d", ð: "d", þ: "th", ł: "l", ı: "i", ħ: "h", ŋ: "n", ŧ: "t" };
/** Lower case, accents gone ("Amélie" is "amelie"), decorated letters plain ("ᴴᴰ" is "hd"). */
export function plainLetters(value) {
  const text = String(value ?? "").toLowerCase();
  if (/^[\x00-\x7f]*$/.test(text)) return text;
  // Apostrophes go first: taken apart, some of them become a space.
  return text.replace(/[’‘ʼ´`]/g, "'").normalize("NFKD").toLowerCase()
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670]+/g, "").replace(/[ßæœøđðþłıħŋŧ]/g, (letter) => PLAIN[letter]);
}

// "S.W.A.T.", "M*A*S*H" and "9-1-1" are one word each, however they are typed.
const SPELLED = /(?<![\p{L}\p{N}])(?:(?:[\p{L}\p{N}][.*]){2,}[\p{L}\p{N}]?|[\p{L}\p{N}](?:-[\p{L}\p{N}]){2,})(?![\p{L}\p{N}])/gu;
/** The words of a text that `plainLetters` has been over. */
function wordsOf(plain) {
  if (/^[a-z0-9 ]*$/.test(plain)) return plain.split(" ").filter(Boolean);
  return plain.replace(/'/g, "").replace(SPELLED, (run) => run.replace(/[.*-]/g, ""))
    .replace(/&/g, " and ").replace(/\+/g, " plus ").match(/[\p{L}\p{N}\p{M}]+/gu) || [];
}

const set = (words) => new Set(words.split(" "));
const QUALITY = set("4k 4kdv 8k uhd fhd qhd hd sd lq hq hdr hdr10 dv dovi hevc h264 h265 x264 x265 10bit 60fps 50fps raw vip backup bk 2160p 3840p 1440p 1080p 1080i 720p 576p 540p 480p 3d");
const TAGS = set(`sub subs subbed dub dubbed multi dual vostfr vost vo vf vff vfq omu lat latino new ppv event cam ts hdcam web webdl bluray remux 24/7
  en eng us usa uk gb ca can au nz ie za de ger at ch fr fra es esp mx ar arg br bra pt por it ita nl ned be bel dk den se swe no nor fi fin is pl pol cz sk hu hun ro rou bg gr gre cy tr tur ru rus ua ukr by
  rs srb hr cro ba bih si mk al alb xk ex-yu exyu lt lv ee ge am az kz il isr heb ara iq sy lb jo sa ksa ae uae qa kw om eg ma dz tn ly sd ir irn per af pk pak in ind hin tam tel mal kan pun ben bd lk np
  cn chn tw hk jp jpn kr kor vn viet th tha ph phl my id idn sg afr asia nf amz amzn atv dsnp hmax hbo hulu pcok pmtp`);
const YEAR = /^(?:19|20)\d\d$/;
const PREFIX = /^[^\p{L}\p{N}]*([\p{L}\p{N}][\p{L}\p{N}+/-]{0,9})\s*(?:([|│┃¦★●•»►▎])|[:)\]]|(?<=\s)[-–—](?=\s))\s*(?=.*[\p{L}\p{N}])/u;
const known = (word) => QUALITY.has(word) || TAGS.has(word) || /^4k/.test(word);
// Copies the car cannot play as they are: their H.265 picture has to be converted first.
const HEAVY = /(?:^|[^a-z0-9])(?:[48]k(?:dv|hdr)?|uhd|dv|dovi|hdr(?:10)?|dolby ?vision|2160p?|3840p|hevc|[hx][ .]?265|10 ?bit)(?![a-z0-9])/;
/** Whether a name or category says its titles are 4K, HDR or H.265. */
export const marksHeavy = (value) => HEAVY.test(plainLetters(value));

/** Most words of one name that are searchable. */
export const NAME_WORDS = 32;
/**
 * A name as `{ words, lead, main, heavy }`: `lead` words of prefix ("4K:"), then `main` words of
 * title, then the rest (year, quality, "backup"). `year` is the title's year where the
 * provider gives it beside the name.
 */
export function readName(name, { live = false, year = "" } = {}) {
  let text = plainLetters(name);
  const lead = [], tail = [], heavy = HEAVY.test(text);
  // A row of signs marks a heading in a channel list ("##### SPORTS #####"), not a channel.
  const heading = live && /^\s*([#=*~_•●★▬─■-])\1{2}/.test(text);
  for (let match; lead.length < 3 && (match = PREFIX.exec(text)) && (match[2] || known(match[1]) || /^\d+\/\d+$/.test(match[1]));) {
    lead.push(...wordsOf(match[1].replace("/", " ")));
    text = text.slice(match[0].length);
  }
  for (let match; (match = /^(.*[\p{L}\p{N}].*?)[\s.,-]*(?:[([]([^()[\]]*)[)\]]\W*|\s([a-z0-9]+)[^\w)\]]*)$/u.exec(text));) {
    const words = wordsOf(match[2] ?? match[3]);
    if (!words.length || !(match[2] !== undefined ? words.every((word) => known(word) || YEAR.test(word)) : QUALITY.has(words[0]))) break;
    tail.unshift(...words);
    text = match[1];
  }
  let main = wordsOf(text);
  // A name of signs only ("!!!") is one word, so it can still be found by typing it.
  if (!main.length && !lead.length && !tail.length) main = [text.replace(/\s+/g, "")].filter(Boolean);
  if (YEAR.test(year) && !tail.includes(year)) tail.push(year);
  lead.length = Math.min(lead.length, 4);
  main = main.slice(0, NAME_WORDS - 8);
  const words = [...lead, ...main, ...tail].slice(0, NAME_WORDS).map((word) => word.slice(0, 60));
  return { words, lead: lead.length, main: heading ? 0 : main.length, heavy };
}

/** The words of a search. */
export function searchWords(query) {
  const plain = plainLetters(query), words = wordsOf(plain);
  return (words.length ? words : [plain.replace(/\s+/g, "")].filter(Boolean)).slice(0, 12).map((word) => word.slice(0, 60));
}
export const isYear = (word) => YEAR.test(word);
