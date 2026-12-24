/*
 * YouTube's picture and sound files come in fragments of a few seconds, with a table near the front
 * (`sidx`) of how long and how large each one is. The demuxer does not read that table. It looks for
 * one of another kind (`mfra`) at the end of the file, which YouTube does not write, and without it
 * reads the head of every fragment from the first one on until it reaches the wanted time: a jump to
 * the middle of an hour took hundreds of requests, one after the other.
 *
 * `fragmentIndex` says the same thing in the form the demuxer reads. The caller presents it as the
 * last bytes of the file (see kept-files.ts); every byte of the file itself stays what it is.
 */

/**
 * The demuxer's reader asks for the last bytes of a file from up to 128 KB before them. This much
 * filler, a box that readers skip, keeps that read within the added part.
 */
const FILLER = 192 * 1024;

const type = (view: DataView, at: number) => String.fromCharCode(view.getUint8(at + 4), view.getUint8(at + 5), view.getUint8(at + 6), view.getUint8(at + 7));
type Box = { name: string; start: number; content: number; end: number };
/** The box at `at`; null when its header is not complete, or is not one. */
function boxAt(view: DataView, at: number, limit: number): Box | null {
  if (at + 8 > limit) return null;
  let size = view.getUint32(at), content = at + 8;
  if (size === 1) { if (at + 16 > limit) return null; size = Number(view.getBigUint64(at + 8)); content += 8; }
  return size < content - at ? null : { name: type(view, at), start: at, content, end: at + size };
}
function* boxes(view: DataView, start: number, end: number) {
  for (let box = boxAt(view, start, end); box && box.end <= end; box = boxAt(view, box.end, end)) yield box;
}
const child = (view: DataView, parent: Box, name: string) => [...boxes(view, parent.content, parent.end)].filter(box => box.name === name);

/** The one track of the file, and the unit its times are in. */
function trackOf(view: DataView, moov: Box) {
  const tracks = child(view, moov, 'trak');
  if (tracks.length !== 1 || !child(view, moov, 'mvex').length) return null;
  const [header] = child(view, tracks[0], 'tkhd'), [media] = child(view, tracks[0], 'mdia'), [mediaHeader] = media ? child(view, media, 'mdhd') : [];
  if (!header || !mediaHeader) return null;
  const after = (box: Box) => box.content + (view.getUint8(box.content) === 1 ? 20 : 12);
  return { id: view.getUint32(after(header)), timescale: view.getUint32(after(mediaHeader)) };
}

/** When and where each fragment starts, in the track's own unit of time. */
function fragmentsOf(view: DataView, sidx: Box, timescale: number, total: number) {
  const wide = view.getUint8(sidx.content) === 1;
  const own = view.getUint32(sidx.content + 8);
  let at = sidx.content + 12;
  const number = () => { const value = wide ? Number(view.getBigUint64(at)) : view.getUint32(at); at += wide ? 8 : 4; return value; };
  let time = number(), offset = sidx.end + number();
  const count = view.getUint16(at + 2);
  at += 4;
  if (!own || at + count * 12 > sidx.end) return null;
  const fragments: { time: number; offset: number }[] = [];
  for (let i = 0; i < count; i++, at += 12) {
    const size = view.getUint32(at);
    // The top bit marks a further table instead of a fragment.
    if (size >= 0x80000000) return null;
    fragments.push({ time: Math.floor(time * timescale / own), offset });
    offset += size; time += view.getUint32(at + 4);
  }
  return fragments.length && offset <= total ? fragments : null;
}

function write(track: number, fragments: { time: number; offset: number }[]): Uint8Array {
  const tfra = 24 + fragments.length * 19, mfra = 8 + tfra + 16, out = new Uint8Array(FILLER + mfra), view = new DataView(out.buffer);
  let at = 0;
  const u32 = (value: number) => { view.setUint32(at, value); at += 4; };
  const head = (size: number, name: string) => { u32(size); for (const letter of name) out[at++] = letter.charCodeAt(0); };
  head(FILLER, 'free'); at = FILLER;
  head(mfra, 'mfra');
  head(tfra, 'tfra'); u32(0x01000000); u32(track); u32(0); u32(fragments.length);
  for (const { time, offset } of fragments) {
    view.setBigUint64(at, BigInt(time)); view.setBigUint64(at + 8, BigInt(offset)); at += 16;
    out[at++] = 1; out[at++] = 1; out[at++] = 1;
  }
  head(16, 'mfro'); u32(0); u32(mfra);
  return out;
}

/**
 * The bytes to add after a file of `total` bytes that begins with `front`, null when it has no
 * table to go by, or undefined when more of the front is needed to tell.
 */
export function fragmentIndex(front: Uint8Array, total: number): Uint8Array | null | undefined {
  const view = new DataView(front.buffer, front.byteOffset, front.byteLength);
  let track: ReturnType<typeof trackOf> = null;
  for (let at = 0; ;) {
    if (at + 16 > front.length) return undefined;
    const box = boxAt(view, at, front.length);
    if (!box || box.end > total || !['ftyp', 'styp', 'free', 'skip', 'moov', 'sidx'].includes(box.name)) return null;
    if (box.end > front.length) return undefined;
    if (box.name === 'moov' && !(track = trackOf(view, box))) return null;
    if (box.name === 'sidx') {
      const fragments = track && fragmentsOf(view, box, track.timescale, total);
      return fragments ? write(track!.id, fragments) : null;
    }
    at = box.end;
  }
}
