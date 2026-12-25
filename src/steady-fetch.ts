import { AccessSessionExpiredError, arrived, tesPlayFetch } from './api';

/*
 * Reading a film over a connection that comes and goes.
 *
 * The player engine reads a film in long answers. When one broke off it opened the film afresh, a few
 * times within seconds, and then gave up: ten seconds without a connection ended a film for good, and
 * the first of them threw away everything that had been read ahead. Here an answer that breaks off, or
 * from which nothing more arrives, is asked for again from where it stopped, for as long as that takes.
 * The engine plays on from what it has and, at worst, waits.
 */

export const STEADY_TIMES = {
  /** Between two attempts to go on after the connection broke. */
  retry: [300, 700, 1500, 2000],
  /** Nothing arriving for this long, while it is waited for: ask again from there. */
  silence: 6000,
  /** How long the first answer may take. A provider can be slow to begin: the second time it gets twice as long. */
  answer: 18000,
  /** After a break it is the connection: a request made during a gap may wait much longer than the gap lasts. */
  again: [5000, 5000, 5000, 10000, 20000],
  /**
   * The engine gives up on a request after a minute; it is told before that. So long a server may go
   * on refusing, too, or answering without a byte of the file: some files have a place where the
   * provider sends nothing, or closes.
   */
  giveUp: 45000,
  /** A conversion is given up after this long with nothing left to hand to the engine, which would otherwise read it from its beginning again. */
  starved: 25000,
};

const RANGE = /^bytes=(\d+)-(\d*)$/, CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;
class Silence extends Error {}
/** Asking again will not help. */
class Final extends TypeError {}
const interrupted = () => new TypeError('The connection was interrupted.');

/** Resolves after `ms`, when the browser says that it is online again, or when `signal` ends the wait. */
function moment(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); if (typeof window !== 'undefined') window.removeEventListener('online', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    if (typeof window !== 'undefined') window.addEventListener('online', done);
  });
}
/** Which version of which file an answer is from. */
const versionOf = (response: Response, total: string) => [total, response.headers.get('x-csp-representation-id'), response.headers.get('etag')].join('\n');

/** A read that stops up to this many bytes before another one stops at the same place: what was under way is lost with a connection. */
const NEAR = 1024 * 1024;

/** A fetch for parts of files on the TesPlay server. `closing` ends whatever is still being read. */
export function steadyFetch(network: typeof fetch = tesPlayFetch, closing?: AbortSignal, times = STEADY_TIMES, now: () => number = () => performance.now()): typeof fetch {
  /**
   * For each file, the place where the server answers without bringing a read any further, by refusing or
   * without a byte; since when, and how often. It outlives the read: a player that has waited for too long
   * begins a new one, and that comes to the same place.
   */
  const stuck = new Map<string, { at: number; since: number; answers: number }>();
  return async (input, init) => {
    const headers = new Headers(init?.headers), range = RANGE.exec(headers.get('range') || '');
    if (!range || input instanceof Request || (init?.method && init.method !== 'GET')) return network(input, init);
    /** Ends with the player, with the request, and when what it brings is not read any more. */
    const left = new AbortController(), signal = AbortSignal.any([left.signal, closing, init?.signal].filter((item): item is AbortSignal => !!item));
    // Under this name the server knows which transfer a new request takes over from: that one may not
    // have noticed yet that its connection is gone, and many providers allow one at a time.
    headers.set('X-TesPlay-Read', crypto.randomUUID());
    /** Failures in a row, and whether it is clear by now that the connection is to blame. */
    let failures = 0, broken = false;
    const file = String(input), answered = (at: number) => {
      let place = stuck.get(file);
      if (!place || at > place.at || at < place.at - NEAR) stuck.set(file, place = { at, since: now(), answers: 0 });
      return ++place.answers > 3 && now() - place.since >= times.giveUp;
    };

    const ask = async (at: number) => {
      const own = new AbortController(), silent = new Silence();
      const timer = setTimeout(() => own.abort(silent), broken ? times.again[Math.min(Math.max(failures, 1), times.again.length) - 1] : times.answer * (failures + 1));
      headers.set('Range', `bytes=${at}-${range[2]}`);
      try { return { own, response: await network(input, { ...init, headers: new Headers(headers), signal: AbortSignal.any([signal, own.signal]) }) }; }
      catch (error) { throw own.signal.aborted && !signal.aborted ? silent : error; }
      finally { clearTimeout(timer); }
    };
    /** After a failure: whether to try again, and not before a moment has passed. */
    const failed = async (error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof AccessSessionExpiredError || error instanceof Final || !(error instanceof TypeError || error instanceof Silence)) throw error;
      broken ||= !(error instanceof Silence);
      failures++;
      // Out of silence it goes on at once; a refused connection is left alone for a moment.
      if (!(error instanceof Silence)) await moment(times.retry[Math.min(failures, times.retry.length) - 1], signal);
      signal.throwIfAborted();
    };

    const asked = now();
    let first: Awaited<ReturnType<typeof ask>> | undefined;
    while (!first) {
      try { first = await ask(Number(range[1])); }
      catch (error) {
        if (!signal.aborted && now() - asked >= times.giveUp) throw interrupted();
        await failed(error);
      }
    }
    const { response } = first, place = response.status === 206 ? CONTENT_RANGE.exec(response.headers.get('content-range') || '') : null;
    if (!place || place[1] !== range[1] || !response.body) return response;

    const last = Number(place[2]), version = versionOf(response, place[3]);
    let at = Number(place[1]), own = first.own, reader: ReadableStreamDefaultReader<Uint8Array> | null = response.body.getReader();
    const goOn = async () => {
      const next = await ask(at), rest = next.response, from = CONTENT_RANGE.exec(rest.headers.get('content-range') || '');
      const drop = () => { next.own.abort(); void rest.body?.cancel().catch(() => {}); };
      if (!rest.ok) {
        drop();
        // Not there any more, or refused all along: that is for the engine, and the viewer, to know.
        if (rest.status < 500 && ![408, 425, 429].includes(rest.status) || answered(at)) throw new Final(`The server answered HTTP ${rest.status}.`);
        throw interrupted();
      }
      if (answered(at)) { drop(); throw new Final('Nothing more arrives from this place of the file.'); }
      if (rest.status !== 206 || Number(from?.[1]) !== at || versionOf(rest, from![3]) !== version || !rest.body) { drop(); throw new Final('The file changed while it was being read.'); }
      own = next.own;
      return rest.body.getReader();
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        for (;;) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            reader ??= await goOn();
            const { value, done } = await Promise.race([reader.read(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Silence()), times.silence); })]);
            signal.throwIfAborted();
            if (done && at <= last) throw interrupted();
            if (done) return controller.close();
            at += value.length; failures = 0; broken = false; arrived();
            if (at > (stuck.get(file)?.at ?? Infinity) && Number(range[1]) <= stuck.get(file)!.at) stuck.delete(file);
            return controller.enqueue(value);
          } catch (error) {
            // Everything is here; only the end of the answer is missing.
            if (at > last && !signal.aborted) return controller.close();
            // Whatever a broken transfer calls its error, the connection is to blame.
            const reason = reader && !(error instanceof Silence) && !signal.aborted ? interrupted() : error;
            if (reader) { own.abort(); void reader.cancel().catch(() => {}); reader = null; broken = true; }
            await failed(reason);
          } finally { clearTimeout(timer); }
        }
      },
      cancel(reason) { left.abort(reason); return reader?.cancel(reason).catch(() => {}); },
      // Read only what the reader takes: this must not run ahead of it.
    }, { highWaterMark: 0 });
    const steady = new Response(body, { status: 206, headers: response.headers });
    // A made response has no address of its own; readers bind a file's identity to it.
    Object.defineProperty(steady, 'url', { value: response.url });
    return steady;
  };
}

/** How much of a conversion is read ahead of the player: about half a minute of a film at 720p. */
const AHEAD_BYTES = 16 * 1024 * 1024;
/** The length of a transport stream's packets. */
const PACKET = 188;
/** Whether the packet at `at` begins a piece of picture or sound. Tables begin otherwise. */
function begins(bytes: Uint8Array, at: number) {
  const body = at + 4 + (bytes[at + 3]! & 0x20 ? 1 + bytes[at + 4]! : 0);
  return !!(bytes[at + 1]! & 0x40) && body + 3 <= at + PACKET && !bytes[body] && !bytes[body + 1] && bytes[body + 2] === 1;
}
/**
 * Passes on a transport stream up to where its last piece of picture or sound begins. When the stream
 * breaks off, that piece is incomplete, and a decoder refuses half a picture.
 */
export function wholePieces() {
  let open = new Uint8Array(0), looked = 0, other = false;
  return {
    /** Takes what arrived and returns what is complete by now. */
    take(chunk: Uint8Array): Uint8Array {
      if (other) return chunk;
      let bytes = chunk, cut = 0;
      if (open.length) { bytes = new Uint8Array(open.length + chunk.length); bytes.set(open); bytes.set(chunk, open.length); }
      for (; looked + PACKET <= bytes.length; looked += PACKET) {
        // Not a transport stream: nothing is held back.
        if (bytes[looked] !== 0x47) { other = true; open = new Uint8Array(0); return bytes; }
        if (begins(bytes, looked)) cut = looked;
      }
      looked -= cut; open = bytes.slice(cut);
      return bytes.subarray(0, cut);
    },
    /** The last piece, for a stream that ended as it should. */
    rest: () => open,
  };
}
/** Asks for a conversion from one of its bytes on (see server/conversion-relay.js). */
export type Rest = (from: number, signal: AbortSignal) => Promise<Response>;
/**
 * Reads a conversion ahead of the player, so that a gap in the connection passes unnoticed. When the
 * connection breaks or goes silent the server keeps the conversion for a while, and it is read on from
 * the byte where it stopped. When that is not possible the stream ends as if it were over, after all
 * that has arrived, and the player goes on with a new conversion from there (see conversion-end.ts).
 * `whole` is called when it was the server that ended it.
 */
export function readAhead(response: Response, signal: AbortSignal, rest: Rest, whole = () => {}, times = STEADY_TIMES, limit = AHEAD_BYTES): Response {
  if (!response.ok || !response.body) return response;
  const pieces = wholePieces(), held: Uint8Array[] = [], own = new AbortController(), either = AbortSignal.any([signal, own.signal]);
  let source: ReadableStreamDefaultReader<Uint8Array> | null = response.body.getReader();
  let at = 0, size = 0, over = false, error: unknown, fruitless = 0;
  const waiting = new Set<() => void>();
  const changed = () => { const all = [...waiting]; waiting.clear(); for (const wake of all) wake(); };
  /** Resolves when something was read or taken; false when nothing was for `ms`. */
  const change = (ms?: number) => new Promise<boolean>(resolve => {
    const wake = () => { clearTimeout(timer); resolve(true); };
    const timer = ms === undefined ? undefined : setTimeout(() => { waiting.delete(wake); resolve(false); }, ms);
    waiting.add(wake);
  });
  const hold = (bytes: Uint8Array) => { if (bytes.length) { held.push(bytes); size += bytes.length; } };
  const stop = () => { over = true; own.abort(); void source?.cancel().catch(() => {}); changed(); };
  signal.addEventListener('abort', stop, { once: true });
  const read = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A conversion may take its time to begin. After that, silence means that the connection is gone.
    try { return await Promise.race([source!.read(), ...(at ? [new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Silence()), times.silence); })] : [])]); }
    finally { clearTimeout(timer); }
  };
  /** A reader for the rest, as soon as there is a connection; null when the conversion is over. */
  const goOn = async (failures: number) => {
    for (; !over; failures++) {
      if (failures) await moment(times.retry[Math.min(failures, times.retry.length) - 1], either);
      const patience = new AbortController(), timer = setTimeout(() => patience.abort(), times.again[Math.min(failures, times.again.length - 1)]);
      try {
        const next = await rest(at, AbortSignal.any([either, patience.signal]));
        if (next.ok && next.body && next.headers.get('x-tesplay-from') === String(at)) return next.body.getReader();
        void next.body?.cancel().catch(() => {});
        if (next.status < 500 && ![408, 425, 429].includes(next.status)) return null;
      } catch (reason) { if (reason instanceof AccessSessionExpiredError) return null; }
      finally { clearTimeout(timer); }
    }
    return null;
  };
  void (async () => {
    while (!over && source) {
      if (size >= limit) { await change(); continue; }
      try {
        const { value, done } = await read();
        if (done) { if (!over) { hold(pieces.rest()); whole(); } break; }
        at += value.length; fruitless = 0; arrived(); hold(pieces.take(value)); changed();
      } catch (reason) {
        // Nothing has come yet: that is for the engine to know.
        if (!at) { error = reason; break; }
        void source.cancel().catch(() => {});
        source = await goOn(fruitless++);
      }
    }
    over = true; signal.removeEventListener('abort', stop); changed();
  })();
  const ahead = new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (!held.length && !over) if (!await change(at ? times.starved : undefined)) stop();
      signal.throwIfAborted();
      if (error) throw error;
      const next = held.shift();
      if (!next) return controller.close();
      size -= next.length; changed();
      controller.enqueue(next);
    },
    cancel: stop,
  }, { highWaterMark: 0 }), { status: response.status, headers: response.headers });
  Object.defineProperty(ahead, 'url', { value: response.url });
  return ahead;
}
