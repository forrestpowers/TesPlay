import type { Input } from 'mediabunny';

/*
 * A Matroska film is a row of clusters, each with up to five seconds of picture and sound, and the
 * demuxer hands out nothing of one before all of it has arrived: 5 MB of a 1080p film, seven seconds
 * on a car's connection, at the start and after every seek. Here the demuxer is shown each large
 * cluster as a row of small ones, every one as soon as its bytes are there.
 *
 * It reads clusters through two functions of its reader: `requestSliceRange` for a header, then
 * `requestSlice` for the content. Those answer for the small clusters; everything else is untouched,
 * and so is every file this does not recognise. tests/matroska-clusters.test.js checks that the
 * frames come out the same, also after an update of Mediabunny.
 */

type Slice = { readonly bytes: Uint8Array; readonly start: number; readonly end: number; bufferPos: number };
type SliceOf = new (bytes: Uint8Array, view: DataView, offset: number, start: number, end: number) => Slice;
type Later<T> = T | Promise<T>;
type Reader = { requestSlice(start: number, length: number): Later<Slice | null>; requestSliceRange(start: number, least: number, most: number): Later<Slice | null> };
type Demuxer = { reader?: Partial<Reader>; readMetadata(): Promise<void>; readCluster?: unknown; segments?: { tracks: { id: number; info: { type: string } | null }[] }[] };
/** A small cluster: a stretch of a large one, `from` its first byte `to` its last. */
type Part = { header: Uint8Array; content: Uint8Array; from: number; to: number };

/** How much more to wait for each time before looking whether a part is complete. */
const STEP = 128 * 1024;
/** The parts read last: the picture and the sound each come by for them. */
const KEPT = 8;
const CLUSTER = 0x1f43b675, TIMESTAMP = 0xe7, SIMPLE_BLOCK = 0xa3, BLOCK_GROUP = 0xa0, BLOCK = 0xa1;
/** What else a cluster may hold: position, size of the previous one, silent tracks, filling, checksum. */
const OTHERS = new Set([0xa7, 0xab, 0x5854, 0xec, 0xbf]);

/** An EBML number at `at`: with its length marker for an id, without for a size (null when that is left open). */
function number(bytes: Uint8Array, at: number, id = false): { value: number | null; end: number } | null {
  const length = Math.clz32(bytes[at]) - 23;
  if (!(length <= 8) || at + length > bytes.length) return null;
  let value = id ? bytes[at] : bytes[at] & 0xff >> length, open = value === 0xff >> length;
  for (let i = 1; i < length; i++) { value = value * 256 + bytes[at + i]; open &&= bytes[at + i] === 0xff; }
  return { value: !id && open ? null : value, end: at + length };
}
function element(bytes: Uint8Array, at: number) {
  const id = number(bytes, at, true), size = id && number(bytes, id.end);
  return id && size ? { id: id.value!, size: size.value, content: size.end } : null;
}

/**
 * Where the first part of these bytes ends, `null` when more of them are needed, `undefined` when this
 * is not a cluster as expected. A part ends before a picture that is shown later than all so far:
 * pictures are stored in another order than they are shown in, and none may be left out of a part that
 * is shown before the last one in it. The demuxer works out by that how long each is on screen.
 */
export function partEnd(bytes: Uint8Array, isVideo: (track: number) => boolean) {
  let end = 0, latest: number | null = null, timestamp: number | null = null, at = 0;
  for (let head = element(bytes, at); head; head = element(bytes, at)) {
    let { id, size, content } = head;
    if (size === null || !(id === TIMESTAMP || id === SIMPLE_BLOCK || id === BLOCK_GROUP || OTHERS.has(id))) return undefined;
    const next = content + size;
    if (id === TIMESTAMP) { if (next > bytes.length) break; timestamp = 0; for (let i = content; i < next; i++) timestamp = timestamp * 256 + bytes[i]; }
    if (id === BLOCK_GROUP) { const inner = element(bytes, content); if (!inner) break; if (inner.id === BLOCK) { id = SIMPLE_BLOCK; content = inner.content; } }
    if (id === SIMPLE_BLOCK) {
      const track = number(bytes, content);
      if (!track || track.end + 2 > bytes.length) break;
      if (isVideo(track.value!)) {
        const shown = (bytes[track.end] << 8 | bytes[track.end + 1]) << 16 >> 16;
        if (latest !== null && shown > latest) end = at;
        latest = Math.max(latest ?? shown, shown);
      }
    }
    if (next > bytes.length) break;
    at = next;
    // Without a picture in it a part may end after any sound.
    if (latest === null && id === SIMPLE_BLOCK) end = at;
  }
  return { end: end || null, timestamp };
}

/** The header of a cluster of this size, as long as the one it takes the place of. */
function clusterHeader(size: number, length: number) {
  const header = new Uint8Array(length);
  header.set([0x1f, 0x43, 0xb6, 0x75]);
  for (let i = length - 1; i > 3; i--) { header[i] = size % 256; size = Math.floor(size / 256); }
  header[4] |= 0x80 >> length - 5;
  return header;
}
/** The time of the large cluster, repeated in front of every part after its first. */
function clusterTime(timestamp: number) {
  const time = new Uint8Array(10);
  time.set([TIMESTAMP, 0x88]);
  new DataView(time.buffer).setBigUint64(2, BigInt(timestamp));
  return time;
}

function split(demuxer: Demuxer) {
  const reader = demuxer.reader as Reader, slice = reader.requestSlice.bind(reader), range = reader.requestSliceRange.bind(reader);
  const video = new Set(demuxer.segments!.flatMap(segment => segment.tracks).filter(track => track.info?.type === 'video').map(track => track.id));
  /** Where parts after a first one begin, with the time and the end of the cluster they are of. */
  const starts = new Map<number, { timestamp: number; clusterEnd: number }>();
  const parts = new Map<number, Promise<Part | null>>();
  let FileSlice: SliceOf | undefined;
  /** A piece of the file as the demuxer reads it, its last byte at `end` whatever its length. */
  const made = (bytes: Uint8Array, end: number) => new FileSlice!(bytes, new DataView(bytes.buffer, bytes.byteOffset, bytes.length), end - bytes.length, end - bytes.length, end);

  /** Waits for enough of the cluster's content; null to leave the cluster as it is. */
  async function read(from: number, content: number, clusterEnd: number, headerLength: number, timestamp?: number): Promise<Part | null> {
    // Anything odd further on: the rest of the cluster comes in one part, and the demuxer sees what it makes of it.
    let odd = false;
    for (let wanted = STEP; ; wanted = odd ? Infinity : wanted + STEP) {
      const to = Math.min(clusterEnd, content + wanted), piece = await slice(content, to - content);
      if (!piece) return null;
      const bytes = piece.bytes.subarray(piece.bufferPos, piece.bufferPos + to - content);
      const found = odd ? null : partEnd(bytes, track => video.has(track));
      if (found === undefined) { if (headerLength) return null; odd = true; continue; }
      const length = to === clusterEnd && (!found?.end || bytes.length - found.end < STEP) ? bytes.length : found?.end;
      if (!length) continue;
      timestamp ??= found?.timestamp ?? undefined;
      if (timestamp === undefined) return null;
      const end = content + length;
      if (end < clusterEnd) starts.set(end, { timestamp, clusterEnd });
      const time = headerLength ? new Uint8Array(0) : clusterTime(timestamp), whole = new Uint8Array(time.length + length);
      whole.set(time); whole.set(bytes.subarray(0, length), time.length);
      return { header: clusterHeader(whole.length, headerLength || 12), content: whole, from, to: end };
    }
  }
  function part(from: number, load: () => Promise<Part | null>) {
    const known = parts.get(from), loading = known ?? load();
    parts.delete(from); parts.set(from, loading);
    if (!known) loading.then(value => value || parts.delete(from), () => parts.delete(from));
    if (parts.size > KEPT) parts.delete(parts.keys().next().value!);
    return loading;
  }
  /** The contents handed out next, by where the demuxer will ask for them. */
  const contents = new Map<number, Part>();
  const answer = (found: Part) => {
    const content = found.from + found.header.length;
    contents.delete(content); contents.set(content, found);
    if (contents.size > KEPT) contents.delete(contents.keys().next().value!);
    return made(found.header, content);
  };

  reader.requestSliceRange = async (start, least, most) => {
    const later = starts.get(start);
    if (later) {
      const found = await part(start, () => read(start, start, later.clusterEnd, 0, later.timestamp));
      return found && answer(found);
    }
    const header = await range(start, least, most);
    if (!header) return header;
    FileSlice ??= header.constructor as SliceOf;
    const head = element(header.bytes.subarray(header.bufferPos, header.bufferPos + header.end - header.start), 0);
    if (head?.id !== CLUSTER || head.size === null || head.size <= 2 * STEP) return header;
    const content = start + head.content, found = await part(start, () => read(start, content, content + head.size!, head.content));
    return found ? answer(found) : header;
  };
  reader.requestSlice = (start, length) => {
    const found = contents.get(start);
    return found?.content.length === length ? made(found.content, found.to) : slice(start, length);
  };
}

/** Has this input hand out a Matroska film's frames as they arrive, not cluster by cluster. */
export function readClustersInParts(input: Input): void {
  const own = input as unknown as { _getDemuxer?: () => Promise<Demuxer> }, get = own._getDemuxer;
  if (typeof get !== 'function') return;
  let ready: Promise<Demuxer> | null = null;
  own._getDemuxer = () => ready ??= get.call(input).then(async demuxer => {
    // A file that does not open says so to whoever asks for its tracks.
    if (demuxer.segments && demuxer.readCluster && demuxer.reader?.requestSliceRange) await demuxer.readMetadata().then(() => split(demuxer), () => {});
    return demuxer;
  });
}
