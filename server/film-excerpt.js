// A film from a chosen place on, as a file of its own.
//
// To convert a film from its middle, FFmpeg opens it at the provider three to six times: the
// front, the tags at the end, the front again, the index, the front once more, and at last the
// chosen place. Each is a new connection over the internet, and the last ones overlap, which an
// account that allows one connection refuses.
//
// The server has read the front and the index already (film-opening.js). From them it makes a
// short header, a few kilobytes: the film's own picture and first sound track, and the two index
// entries around the chosen place. Followed by the film's own bytes from that place on, it is a
// complete Matroska file, read once from front to back over one connection. The transcoder puts
// the two together (input-relay.js). Text and picture subtitles are left out, as a conversion
// never carried them.
import { element, elements, unsigned } from "./film-facts.js";

const SEGMENT = 0x18538067, TRACKS = 0x1654ae6b, CUES = 0x1c53bb6b, CUE_POINT = 0xbb, CUE_TIME = 0xb3, CUE_POSITIONS = 0xb7, CUE_TRACK = 0xf7, CUE_CLUSTER = 0xf1,
  TRACK_ENTRY = 0xae, TRACK_NUMBER = 0xd7, TRACK_UID = 0x73c5, TRACK_TYPE = 0x83, CONTROL = 0x20;
/** A longer header is not worth sending along; an index is seldom a tenth as long as this. */
const MAX_HEAD_BYTES = 64 * 1024, MAX_CUES = 50_000;

const idBytes = (id) => Buffer.from(id.toString(16), "hex");
/** One element, its length written in eight bytes. */
function write(id, ...parts) {
  const size = Buffer.alloc(8), data = Buffer.concat(parts);
  size.writeUIntBE(data.length, 2, 6); size[0] = 1;
  return Buffer.concat([idBytes(id), size, data]);
}
function number(id, value) { const data = Buffer.alloc(6); data.writeUIntBE(value, 0, 6); return write(id, data); }

/**
 * What has to be remembered of a Matroska film to make excerpts of it: its header without the
 * parts a conversion leaves out, and where its first pictures are. `starts` tells at what second
 * each track begins.
 */
export function filmMap({ ebml, info, tracks, base, first, scale, video, starts }) {
  const head = Buffer.concat([ebml, idBytes(SEGMENT), Buffer.from("01ffffffffffffff", "hex")]);
  // FFmpeg counts a delay in the file's own units.
  const begins = tracks.filter((track) => track.whole).map((track) => starts?.[track.number] - Math.round(track.delay * 1e9 / scale) * scale / 1e9).filter(Number.isFinite);
  // A track left out keeps its number, as one with nothing to play: its blocks are still in the file.
  const nothing = (track) => write(TRACK_ENTRY, number(TRACK_NUMBER, track), number(TRACK_UID, track), number(TRACK_TYPE, CONTROL));
  const map = {
    head: Buffer.concat([head, info, write(TRACKS, ...tracks.map((track) => track.whole ?? nothing(track.number)))]), segment: head.length,
    // Seeking counts from the film's own first moment, which is seldom exactly zero.
    base, first, video, scale, origin: begins.length ? Math.min(...begins) : 0, cues: null,
  };
  return video && map.head.length <= MAX_HEAD_BYTES ? map : null;
}

/** The index of the picture track: `{ times, places }`, in the file's own time units and byte positions; null when it has none. */
export function readCues(bytes, { video, base }) {
  const top = element(bytes), times = [], places = [];
  if (top?.id !== CUES) return null;
  for (const { id, data } of elements(bytes.subarray(top.header))) if (id === CUE_POINT) {
    let time = NaN, place = NaN;
    for (const field of elements(data)) {
      if (field.id === CUE_TIME) time = unsigned(field.data);
      if (field.id === CUE_POSITIONS && Number.isNaN(place)) {
        let track = NaN, cluster = NaN;
        for (const part of elements(field.data)) { if (part.id === CUE_TRACK) track = unsigned(part.data); if (part.id === CUE_CLUSTER) cluster = unsigned(part.data); }
        if (track === video) place = base + cluster;
      }
    }
    if (Number.isNaN(time) || Number.isNaN(place)) continue;
    // An index out of order is not one to rely on.
    if (times.length && (time < times.at(-1) || place < places.at(-1)) || times.length >= MAX_CUES) return null;
    if (time !== times.at(-1)) { times.push(time); places.push(place); }
  }
  return times.length > 1 ? { times, places } : null;
}

/** The index entry to decode from for the picture shown at `seconds`, counted as the file counts them. */
function entryAt({ cues: { times }, scale }, seconds) {
  const time = seconds * 1e9 / scale + 0.5;
  let low = 0, high = times.length - 1;
  while (low < high) { const middle = (low + high + 1) >> 1; if (times[middle] <= time) low = middle; else high = middle - 1; }
  return low;
}
/** The keyframe a copied picture begins with for a place in the film, in seconds; null without an index. */
export const keyframeAt = (map, seconds) => map?.cues ? map.cues.times[entryAt(map, seconds)] * map.scale / 1e9 : null;

/** FFmpeg begins this much before the place it is asked for, as pictures are not stored in the order they are shown. */
export const FFMPEG_EARLY = 3 / 23;
/**
 * The film from `seconds` on, or from its beginning for 0: a file made of `head` followed by the
 * film's own bytes from `from`. The times in it stay the film's own. `keyframe` says that a
 * picture begins exactly there. Null without an index.
 */
export function filmExcerpt(map, seconds, { keyframe = false } = {}) {
  if (!map) return null;
  if (!(seconds > 0)) return { head: map.head, from: map.first };
  if (!map.cues) return null;
  const { times, places } = map.cues, at = entryAt(map, keyframe ? seconds : seconds - FFMPEG_EARLY), from = places[at];
  // FFmpeg goes on to the entry after the one it wants, to be sure there is none closer.
  const entries = [at, at + 1].filter((entry) => entry < times.length);
  const list = (begin) => write(CUES, ...entries.map((entry) => write(CUE_POINT, number(CUE_TIME, times[entry]),
    write(CUE_POSITIONS, number(CUE_TRACK, map.video), number(CUE_CLUSTER, begin + places[entry] - from)))));
  // Places count from the start of the segment; the list is equally long whatever they are.
  return { head: Buffer.concat([map.head, list(map.head.length + list(0).length - map.segment)]), from };
}

/** A map as plain values, to be stored, and back. The index is kept as the steps between its numbers. */
const steps = (list) => list.map((value, i) => value - (i ? list[i - 1] : 0));
const sums = (list) => { let sum = 0; return list.map((step) => sum += step); };
export const packMap = (map) => map && { ...map, head: map.head.toString("base64"), cues: map.cues && { times: steps(map.cues.times), places: steps(map.cues.places) } };
export const unpackMap = (map) => map && { ...map, head: Buffer.from(map.head, "base64"), cues: map.cues && { times: sums(map.cues.times), places: sums(map.cues.places) } };
