import { tesPlayFetch } from './api';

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

type Facts = { total: number; type: string; identity: string; headers: Record<string, string>; url: string };
type Chunk = { start: number; bytes: Uint8Array };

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
  return { total: Number(range[3]), type: response.headers.get('content-type') || 'application/octet-stream', identity: `${range[3]}\n${own || ''}\n${etag || ''}`, headers, url: response.url };
}

class KeptFile {
  facts: Facts | null = null;
  keeping = true;
  private chunks: Chunk[] = [];
  private size = 0;

  add(start: number, bytes: Uint8Array) {
    const end = start + bytes.length;
    let index = this.chunks.findIndex(chunk => chunk.start + chunk.bytes.length > start);
    if (index < 0) index = this.chunks.length;
    // Only what is not here yet, up to the limit.
    for (let at = start; at < end && this.size < MAX_KEPT_BYTES;) {
      const next = this.chunks[index];
      if (next && next.start <= at) { at = next.start + next.bytes.length; index++; continue; }
      const stop = Math.min(end, next?.start ?? end, at + MAX_KEPT_BYTES - this.size);
      this.chunks.splice(index++, 0, { start: at, bytes: bytes.subarray(at - start, stop - start) });
      this.size += stop - at;
      at = stop;
    }
  }

  forget() { this.chunks = []; this.size = 0; this.facts = null; this.keeping = false; }

  /** The kept bytes from `start` on, as the partial answer a server could have given; undefined when there are none. */
  answer(start: number, last: number): Response | undefined {
    if (!this.facts) return undefined;
    const parts: Uint8Array[] = [];
    let at = start;
    for (const chunk of this.chunks) {
      const end = chunk.start + chunk.bytes.length;
      if (end <= at) continue;
      if (chunk.start > at || at > last) break;
      parts.push(chunk.bytes.subarray(at - chunk.start, Math.min(end, last + 1) - chunk.start));
      at = Math.min(end, last + 1);
    }
    if (at === start) return undefined;
    const body = new ReadableStream<Uint8Array>({ start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); } });
    return located(new Response(body, { status: 206, headers: {
      ...this.facts.headers, 'content-type': this.facts.type, 'accept-ranges': 'bytes',
      'content-length': String(at - start), 'content-range': `bytes ${start}-${at - 1}/${this.facts.total}`,
    } }), this.facts.url);
  }
}

/** A made response has no address of its own; readers bind a file's identity to it. */
function located(response: Response, url: string): Response {
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

export type FileKeeper = ReturnType<typeof keepFiles>;
/** A fetch for reading media files that keeps what is read of the files it is told to (see above). */
export function keepFiles(network: typeof fetch = tesPlayFetch) {
  const files = new Map<string, KeptFile>();
  const address = (input: RequestInfo | URL) => { try { return input instanceof Request ? null : new URL(input, location.href).href; } catch { return null; } };

  const keepingFetch: typeof fetch = async (input, init) => {
    const file = files.size && (!init?.method || init.method === 'GET') ? files.get(address(input) ?? '') : undefined;
    const range = file && RANGE.exec(new Headers(init?.headers).get('range') || '');
    if (!file || !range) return network(input, init);
    const start = Number(range[1]);
    init?.signal?.throwIfAborted();
    const kept = file.answer(start, range[2] ? Number(range[2]) : Infinity);
    if (kept) return kept;
    const response = await network(input, init);
    if (!response.ok) return response;
    const facts = factsOf(response, start);
    // A different file now, or one that cannot be recognised: nothing kept of it may be mixed in.
    if (!facts || (file.facts && file.facts.identity !== facts.identity)) { file.forget(); return response; }
    file.facts ??= facts;
    if (!file.keeping || !response.body) return response;
    const reader = response.body.getReader();
    let at = start;
    return located(new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        if (file.keeping) file.add(at, value);
        at += value.length;
        controller.enqueue(value);
      },
      cancel: reason => reader.cancel(reason),
      // Read only what the reader takes: this must not run ahead of it.
    }, { highWaterMark: 0 }), { status: response.status, headers: response.headers }), response.url);
  };

  return {
    fetch: keepingFetch,
    /** Keep what is read of this file from now on, until `settle`. */
    keep(url: string) { const key = address(url); if (key && !files.has(key)) files.set(key, new KeptFile()); },
    /** The index has been read: what follows is picture and sound, which is not kept. */
    settle(url: string) { const file = files.get(address(url) ?? ''); if (file) file.keeping = false; },
    release() { for (const file of files.values()) file.forget(); files.clear(); },
  };
}
