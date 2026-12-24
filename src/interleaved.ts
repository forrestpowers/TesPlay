/*
 * In most MP4 films the sound of a moment lies right beside its picture, so one read of the file passes
 * both. The engine's reader opens a second connection all the same: after a seek the picture is read
 * from the key frame before the wanted moment and the sound from the moment itself, often a megabyte
 * further on, which is then sent twice. This looks in the film's index whether one read will do.
 */

/** At how many moments, spread over the film, picture and sound are compared. */
const MOMENTS = 32;
/** The reader starts at least this far before what it needs, so sound may lie this much before its picture. */
const BEFORE = 64 * 1024;
/** Further on than this, a second connection is there sooner. */
const AFTER = 1024 * 1024;
/** The engine reads sound up to this many seconds ahead of the picture; the reader has to hold what lies between. */
const LEAD_SECONDS = 16, LEAD_BYTES = 32 * 1024 * 1024;

const boxes = (view: DataView, start: number, end: number) => {
  const found: Record<string, { start: number; end: number }[]> = {};
  for (let at = start; at + 8 <= end;) {
    const size = view.getUint32(at), stop = at + size;
    if (size < 8 || stop > end) break;
    (found[String.fromCharCode(...[4, 5, 6, 7].map(index => view.getUint8(at + index)))] ??= []).push({ start: at + 8, end: stop });
    at = stop;
  }
  return found;
};

function track(view: DataView, trak: { start: number; end: number }) {
  const inside = (from: { start: number; end: number }, ...names: string[]) => names.reduce((box, name) => boxes(view, box.start, box.end)[name]![0]!, from);
  const media = inside(trak, 'mdia'), header = inside(media, 'mdhd').start, long = view.getUint8(header) === 1;
  const scale = view.getUint32(header + (long ? 20 : 12)), handler = view.getUint32(inside(media, 'hdlr').start + 8);
  const tables = boxes(view, ...Object.values(inside(media, 'minf', 'stbl')) as [number, number]);
  const times = tables.stts![0]!.start, chunks = tables.stsc![0]!.start, sizes = tables.stsz![0]!.start, wide = !tables.stco, offsets = (tables.stco ?? tables.co64)![0]!.start;
  const samples = view.getUint32(sizes + 8), fixed = view.getUint32(sizes + 4);
  return {
    kind: handler === 0x76696465 ? 'picture' : handler === 0x736f756e ? 'sound' : 'other', samples,
    seconds: (long ? Number(view.getBigUint64(header + 24)) : view.getUint32(header + 16)) / scale,
    /** Where in the file the samples of these moments lie, given in order. */
    places(moments: number[]) {
      let entry = 0, first = 0, began = 0, run = 0, runSample = 0;
      return moments.map(moment => {
        const time = moment * scale;
        for (; entry + 1 < view.getUint32(times + 4); entry++) {
          const count = view.getUint32(times + 8 + entry * 8), length = count * view.getUint32(times + 12 + entry * 8);
          if (began + length > time) break;
          first += count; began += length;
        }
        const sample = Math.min(samples - 1, first + Math.floor((time - began) / (view.getUint32(times + 12 + entry * 8) || 1)));
        // Runs of chunks that hold equally many samples each.
        const at = (index: number) => view.getUint32(chunks + 8 + index * 12), per = (index: number) => view.getUint32(chunks + 12 + index * 12);
        for (; run + 1 < view.getUint32(chunks + 4); run++) {
          const next = runSample + (at(run + 1) - at(run)) * per(run);
          if (next > sample) break;
          runSample = next;
        }
        const chunk = at(run) - 1 + Math.floor((sample - runSample) / per(run));
        let place = wide ? Number(view.getBigUint64(offsets + 8 + chunk * 8)) : view.getUint32(offsets + 8 + chunk * 4);
        for (let before = sample - (sample - runSample) % per(run); before < sample; before++) place += fixed || view.getUint32(sizes + 12 + before * 4);
        return place;
      });
    },
  };
}

/** Whether one read of a film passes picture and sound together all the way; `moov` is the content of its index. */
export function interleaved(moov: Uint8Array): boolean {
  try {
    const view = new DataView(moov.buffer, moov.byteOffset, moov.length), tracks = boxes(view, 0, moov.length).trak!.map(trak => track(view, trak));
    const picture = tracks.find(({ kind, samples }) => kind === 'picture' && samples > 1), sounds = tracks.filter(({ kind }) => kind === 'sound');
    if (!picture || !sounds.length) return false;
    const moments = Array.from({ length: MOMENTS }, (_, index) => picture.seconds * (index + 0.5) / MOMENTS), pictures = picture.places(moments);
    const ahead = picture.places(moments.map(moment => moment + LEAD_SECONDS));
    return ahead.every((place, index) => place - pictures[index]! <= LEAD_BYTES)
      && sounds.every(sound => sound.places(moments).every((place, index) => place >= pictures[index]! - BEFORE && place <= pictures[index]! + AFTER));
  } catch { return false; }
}
