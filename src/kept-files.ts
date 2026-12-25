import { Input } from 'mediabunny';
import { tesPlayFetch } from './api';
import { fragmentIndex } from './fragment-index';
import { interleaved } from './interleaved';
import { readClustersInParts } from './matroska-clusters';

/*
 * Opening a film means reading its index: where every picture and sound sits in the file, about 5 MB
 * for two hours. The adapter reads it to list the sound tracks, the engine reads it again to play, and
 * the engine opens the file afresh after every seek, pause and sound-track change. The bytes read the
 * first time are kept here and answer those later reads, so each costs the network only the picture
 * and sound at the new place.
 *
 * An answer from here is an exact byte range with the file's own identity in its headers, and it stops
 * where the kept bytes stop: the reader asks the network for the rest, as it does when a server sends
 * less than was asked for. A file that changed shows a new identity on that next request.
 */

/** The most kept of one file. Reading beyond it goes to the network each time, as it always did. */
export const MAX_KEPT_BYTES = 24 * 1024 * 1024;
/**
 * The front of the file is kept as far as this also once it plays. Every opening of a Matroska file
 * reads its first cluster, often some megabytes, to learn at what time the film begins.
 */
const HEAD_BYTES = 8 * 1024 * 1024;
/** The same for a file in fragments, which opens with a short table; also the most searched for that table. */
const FRAGMENTS_HEAD_BYTES = 1024 * 1024;
/** How much of a film is asked for at a time when its two places take turns at a provider that allows one connection. */
const TURN_BYTES = 2 * 1024 * 1024;
/** A read-ahead index that stops arriving for this long is given up on. */
const SILENCE_MS = 10_000;

type Facts = { total: number; type: string; identity: string; headers: Record<string, string>; url: string };

const RANGE = /^bytes=(\d+)-(\d*)$/;
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;

/** What identifies this version of the file; without it a changed file could not be told apart, so nothing is kept. */
function factsOf(response: Response, start: number): Facts | null {
  const range = CONTENT_RANGE.exec(response.headers.get('content-range') || '');
  if (response.status !== 206 || !range || Number(range[1]) !== start) return null;
  const own = response.headers.get('x-csp-representation-id'), etag = response.headers.get('etag');
  if (!own && !(etag && !etag.startsWith('W/'))) return null;
  const headers: Record<string, string> = {};
  for (const name of ['x-csp-representation-id', 'etag']) { const value = response.headers.get(name); if (value) headers[name] = value; }
  return { total: Number(range[3]), type: response.headers.get('content-type') || 'application/octet-stream', identity: identityOf(range[3], own, etag), headers, url: response.url };
}
const identityOf = (total: string | number, own: string | null, etag: string | null) => `${total}\n${own || ''}\n${etag || ''}`;

/** Pieces of a file in order, none overlapping. */
class Pieces {
  list: { start: number; bytes: Uint8Array }[] = [];
  private size = 0;

  /** How far the file is here without a gap from its first byte. */
  get head() {
    let end = 0;
    for (const piece of this.list) { if (piece.start !== end) break; end += piece.bytes.length; }
    return end;
  }
  /** A copy in one piece, or null when not all of it is here. */
  copy(start: number, end: number) {
    const out = new Uint8Array(end - start);
    let at = start;
    for (const piece of this.list) {
      if (piece.start > at || at === end) break;
      const part = piece.bytes.subarray(at - piece.start, end - piece.start);
      out.set(part, at - start); at += part.length;
    }
    return at === end ? out : null;
  }
  /** The content of an MP4 film's index, when it is here. */
  get moov() {
    for (let at = 0, head; (head = this.copy(at, at + 16));) {
      const view = new DataView(head.buffer), short = view.getUint32(0), size = short === 1 ? Number(view.getBigUint64(8)) : short;
      if (size < 8 || size > Number.MAX_SAFE_INTEGER) break;
      if (view.getUint32(4) === 0x6d6f6f76) return size > MAX_KEPT_BYTES ? null : this.copy(at + (short === 1 ? 16 : 8), at + size);
      at += size;
    }
    return null;
  }
  /** Keeps what is not here yet, up to the limit. */
  add(start: number, bytes: Uint8Array) {
    const end = start + bytes.length;
    let index = this.list.findIndex(piece => piece.start + piece.bytes.length > start);
    if (index < 0) index = this.list.length;
    for (let at = start; at < end && this.size < MAX_KEPT_BYTES;) {
      const next = this.list[index];
      if (next && next.start <= at) { at = next.start + next.bytes.length; index++; continue; }
      const stop = Math.min(end, next?.start ?? end, at + MAX_KEPT_BYTES - this.size);
      this.list.splice(index++, 0, { start: at, bytes: bytes.subarray(at - start, stop - start) });
      this.size += stop - at;
      at = stop;
    }
  }
}

/*
 * The film opened last. Its details list the sound tracks, which takes its index; pressing Play a
 * moment later needs the same bytes. The server says whether the file is still the same one.
 */
const REMEMBER_MS = 10 * 60_000;
type Starts = Record<number, number>;
let last: { version: string; pieces: Pieces; starts: Starts | null } | null = null;
let forgetting: ReturnType<typeof setTimeout> | undefined;
function remember(version: string, { pieces, starts }: KeptFile) {
  clearTimeout(forgetting);
  last = { version, pieces, starts };
  forgetting = setTimeout(() => { last = null; }, REMEMBER_MS);
}

class KeptFile {
  facts: Facts | null = null;
  pieces = new Pieces();
  /** At what second each of the film's tracks begins, by track number, when the server said so. */
  starts: Starts | null = null;
  /** Where an MP4 film's sound lies, beside its picture or apart from it (see interleaved.ts); null when its index does not say. */
  sound: 'beside' | 'apart' | null = null;
  /** The table added after the last byte (see fragment-index.ts), null when there is none; undefined until known. */
  table: Uint8Array | null | undefined;

  constructor(public keeping: boolean, readonly fragments: boolean) { if (!fragments) this.table = null; }

  /** Whether what is read at `start` is worth keeping: part of the index, or more of the front. */
  wants(start: number) { return this.keeping || (!!this.facts && start < (this.fragments ? FRAGMENTS_HEAD_BYTES : HEAD_BYTES) && start === this.pieces.head); }
  forget() { if (last?.pieces === this.pieces) last = null; this.release(); }
  release() { this.pieces = new Pieces(); this.starts = null; this.facts = null; this.keeping = false; this.table = this.fragments ? undefined : null; }
  /** The length readers see. */
  get length() { return this.facts!.total + (this.table?.length ?? 0); }
  /** Whether this is still the file the kept bytes are of. YouTube's address already names one exact file; its length is enough. */
  matches(facts: Facts) { return !this.facts || (this.fragments ? this.facts.total === facts.total : this.facts.identity === facts.identity); }
  /** Decides on the table once enough of the front is here; true when it has. */
  settleTable(front: Uint8Array) {
    const table = fragmentIndex(front, this.facts!.total);
    if (table === undefined && front.length < FRAGMENTS_HEAD_BYTES) return false;
    this.table = table ?? null;
    if (table) this.pieces.add(this.facts!.total, table);
    return true;
  }

  /** The kept bytes from `start` on, as the partial answer a server could have given; undefined when there are none. */
  answer(start: number, final: number): Response | undefined {
    if (!this.facts) return undefined;
    const parts: Uint8Array[] = [];
    let at = start;
    for (const piece of this.pieces.list) {
      const end = piece.start + piece.bytes.length;
      if (end <= at) continue;
      if (piece.start > at || at > final) break;
      parts.push(piece.bytes.subarray(at - piece.start, Math.min(end, final + 1) - piece.start));
      at = Math.min(end, final + 1);
    }
    if (at === start) return undefined;
    const body = new ReadableStream<Uint8Array>({ start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); } });
    return located(new Response(body, { status: 206, headers: {
      ...this.facts.headers, 'content-type': this.facts.type, 'accept-ranges': 'bytes',
      'content-length': String(at - start), 'content-range': `bytes ${start}-${at - 1}/${this.length}`,
    } }), this.facts.url);
  }
}

/** A made response has no address of its own; readers bind a file's identity to it. */
function located(response: Response, url: string): Response {
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

/** Reads an exact number of bytes at a time from a stream; null when it ends first. */
function exactly(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let held: Uint8Array[] = [new Uint8Array(0)], size = 0;
  return async (length: number): Promise<Uint8Array | null> => {
    while (size < length) {
      const { value, done } = await reader.read();
      if (done) return null;
      held = size ? [...held, value] : [value]; size += value.length;
    }
    let joined = held[0];
    if (held.length > 1 && joined.length < length) {
      joined = new Uint8Array(size);
      let at = 0;
      for (const part of held) { joined.set(part, at); at += part.length; }
      held = [joined];
    }
    held[0] = joined.subarray(length); size -= length;
    return joined.subarray(0, length);
  };
}

/** A fetch for reading media files that keeps what is read of the files it is told to (see above). */
export function keepFiles(ask: typeof fetch = tesPlayFetch) {
  const files = new Map<string, KeptFile>();
  let oneAtATime = false;
  const network: typeof fetch = async (input, init) => {
    const response = await ask(input, init);
    if (response.headers.has('x-tesplay-one-at-a-time')) oneAtATime = true;
    return response;
  };
  const address = (input: RequestInfo | URL) => { try { return input instanceof Request ? null : new URL(input, location.href).href; } catch { return null; } };

  const keepingFetch: typeof fetch = async (input, init) => {
    const file = files.size && (!init?.method || init.method === 'GET') ? files.get(address(input) ?? '') : undefined;
    const range = file && RANGE.exec(new Headers(init?.headers).get('range') || '');
    if (!file || !range) return network(input, init);
    const start = Number(range[1]);
    init?.signal?.throwIfAborted();
    const kept = file.answer(start, range[2] ? Number(range[2]) : Infinity);
    if (kept) return kept;
    // The reader goes on from where an answer ends, so the other place gets its turn in between.
    const turn = oneAtATime && file.sound === 'apart' && !range[2];
    const response = await network(input, turn ? { ...init, headers: { Range: `bytes=${start}-${start + TURN_BYTES - 1}` } } : init);
    if (!response.ok) return response;
    const facts = factsOf(response, start);
    const changed = !!facts && !file.matches(facts);
    if (!facts || changed) {
      // One that cannot be recognised again, or a different file by now: nothing kept may be mixed in.
      file.forget();
      if (!changed || !file.fragments) return response;
      // The engine checks a film's identity on every answer, but has none to check these against.
      void response.body?.cancel();
      throw new Error('The file changed while it was being played.');
    }
    file.facts ??= facts;
    if (!response.body) return response;
    const reader = response.body.getReader();
    let at = start, front = new Uint8Array(0);
    if (file.table === undefined && start) file.table = null;
    while (file.table === undefined && !file.settleTable(front)) {
      const { done, value } = await reader.read();
      if (done) { file.table = null; break; }
      const longer = new Uint8Array(front.length + value.length);
      longer.set(front); longer.set(value, front.length); front = longer;
    }
    if (!file.table && !front.length && !file.wants(start)) { reader.releaseLock(); return response; }
    const pass = (controller: ReadableStreamDefaultController<Uint8Array>, value: Uint8Array) => {
      if (file.wants(at)) file.pieces.add(at, value);
      at += value.length;
      controller.enqueue(value);
    };
    const headers = new Headers(response.headers);
    if (file.table) headers.set('content-range', headers.get('content-range')!.replace(/\d+$/, String(file.length)));
    return located(new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (front.length) { pass(controller, front); front = new Uint8Array(0); return; }
        const { done, value } = await reader.read();
        if (done) controller.close(); else pass(controller, value);
      },
      cancel: reason => reader.cancel(reason),
      // Read only what the reader takes: this must not run ahead of it.
    }, { highWaterMark: 0 }), { status: response.status, headers }), response.url);
  };

  return {
    fetch: keepingFetch,
    /** Keep what is read of this film from now on, until `settle`. */
    keep(url: string) { const key = address(url); if (key && !files.has(key)) files.set(key, new KeptFile(true, false)); },
    /** Keep the front of this file in fragments, and add the table that finds them. */
    keepFragments(url: string) { const key = address(url); if (key && !files.has(key)) files.set(key, new KeptFile(false, true)); },
    /**
     * Takes the index the server read ahead (server/film-opening.js) in one answer, compressed.
     * Whatever is missing of it afterwards is read from the file in the ordinary way.
     */
    async open(url: string, signal: AbortSignal) {
      const file = files.get(address(url) ?? '');
      if (!file?.keeping) return;
      const index = new URL(url, location.href);
      index.searchParams.set('opening', last?.version ?? '');
      const silence = new AbortController(), stop = () => silence.abort();
      let timer = setTimeout(stop, SILENCE_MS);
      const heard = () => { clearTimeout(timer); timer = setTimeout(stop, SILENCE_MS); };
      const use = (about: { total: number; type: string; id: string }) => {
        file.facts = { total: about.total, type: about.type, identity: identityOf(about.total, about.id, null), headers: { 'x-csp-representation-id': about.id }, url: new URL(url, location.href).href };
      };
      try {
        const response = await network(index.href, { signal: AbortSignal.any([signal, silence.signal]), credentials: 'same-origin' });
        const type = response.headers.get('content-type') || '';
        if (response.status !== 200 || !response.body) return void response.body?.cancel();
        if (type.startsWith('application/json')) {
          const about = await response.json();
          if (last && about.version === last.version) { file.pieces = last.pieces; file.starts = last.starts; use(about); remember(about.version, file); }
          return;
        }
        if (type !== 'application/x-tesplay-opening') return void response.body.cancel();
        const reader = response.body.getReader(), read = exactly(reader);
        const number = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset);
        const length = await read(4), description = length && await read(number(length).getUint32(0));
        if (!description) return;
        const about = JSON.parse(new TextDecoder().decode(description));
        use(about);
        for (let head = await read(12); head; head = await read(12)) {
          const bytes = await read(number(head).getUint32(8));
          if (!bytes) return;
          const position = number(head).getFloat64(0);
          if (position < 0) file.starts = JSON.parse(new TextDecoder().decode(bytes)); else file.pieces.add(position, bytes);
          heard();
        }
        remember(about.version, file);
      } catch { signal.throwIfAborted(); }
      finally { clearTimeout(timer); silence.abort(); }
    },
    /** The index has been read: what follows is picture and sound, of which only the front is kept. */
    settle(url: string) {
      const file = files.get(address(url) ?? '');
      if (!file?.keeping) return;
      file.keeping = false;
      const index = file.pieces.moov;
      file.sound = index && (interleaved(index) ? 'beside' : 'apart');
    },
    /**
     * Opens the film for the engine. It asks at what second the film begins before it goes to any
     * place in it, for which the demuxer reads the first cluster of a Matroska file.
     */
    createInput(options: ConstructorParameters<typeof Input>[0]) {
      const input = new Input(options), read = input.getFirstTimestamp.bind(input);
      readClustersInParts(input);
      input.getFirstTimestamp = async tracks => {
        const starts = [...files.values()].find(file => file.starts)?.starts, known = (starts && tracks?.map(track => starts[track.id])) || [];
        return known.length && known.every(Number.isFinite) ? Math.min(...known) : read(tracks);
      };
      return input;
    },
    /** In how many places the engine reads a film at once: one where that is as quick, or where the provider wants it and the sound is not far away. */
    readsAtOnce() {
      const sounds = [...files.values()].map(file => file.sound);
      return sounds.includes('beside') || oneAtATime && !sounds.includes('apart') ? 1 : 2;
    },
    release() { for (const file of files.values()) file.release(); files.clear(); },
  };
}
