import { AccessSessionExpiredError, arrived, tesPlayFetch } from './api';
import type { FirstSegment } from './live-start';

/*
 * Reading a live channel over a connection that comes and goes.
 *
 * The player engine asks for a channel's playlist once per segment length and for the next segment
 * when it has used up the one before it. In a moving car that leaves a few seconds in reserve, and a
 * request that fails a few times in a row ends the channel. This stands between the engine and the
 * network and gives the same answers, but
 *  - fetches every segment the provider has published as soon as the one before it is here, so what
 *    could be waiting on this side does;
 *  - looks for a new segment when it is due, and holds the engine's question until there is one,
 *    rather than letting it find nothing and look again a whole segment length later;
 *  - goes on where a transfer broke off, for as long as it takes, instead of failing;
 *  - keeps the last seconds, so that the engine can open the channel again without fetching anything;
 *  - leaves out a segment the provider does not have, and follows a channel that began to count anew.
 *
 * Only for a plain list of whole segments. Anything else goes to the network as it always did.
 */

/** The most read ahead of what the engine reads. A provider's list rarely holds more than this beyond it. */
const AHEAD_SECONDS = 30;
/** Kept behind what the engine reads: it opens the channel again at the picture on screen, which is behind. */
const BEHIND_SECONDS = 20;
/** The most kept in all; about 40 seconds of a 10 Mbit/s channel. */
const MAX_BYTES = 48 * 1024 * 1024;
/** How many segments behind the newest a channel starts (LIVE_START_SEGMENTS in server/media.js). */
const START_SEGMENTS = 2;

export const LIVE_TIMES = {
  /** Between two attempts to go on after the connection broke. */
  retry: [300, 700, 1500, 2000],
  /**
   * Nothing arriving for this long: ask again. Before the first byte the provider may merely be
   * slow, so that doubles each time; after a transfer broke off it is the connection, and a new one
   * made during a gap may itself wait many seconds longer than the gap lasts.
   */
  silence: 5000, firstByte: 12000, broken: [5000, 5000, 5000, 10000, 20000],
  /** The engine gives up on a request after a minute; it is told before that. */
  giveUp: 45000,
  /** The least between two looks at the playlist. */
  look: 1000,
  playlistAnswer: 5000,
};

const PLAIN = /^#(?:EXTM3U$|EXT-X-VERSION:|EXT-X-TARGETDURATION:|EXT-X-MEDIA-SEQUENCE:|EXT-X-DISCONTINUITY|EXT-X-INDEPENDENT-SEGMENTS$|EXT-X-ALLOW-CACHE:|EXTINF:|EXT-X-PROGRAM-DATE-TIME:|(?!EXT))/;
type Listed = { sequence: number; url: string; seconds: number; lines: string[] };
type List = { header: string[]; target: number; entries: Listed[] };

/** A rolling list of whole segments, or null for anything else. */
export function parseLiveList(text: string, base: string): List | null {
  const header: string[] = [], entries: Listed[] = [];
  let sequence = 0, target = 0, lines: string[] = [], seconds = -1, started = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (!started) { if (line !== '#EXTM3U') return null; started = true; header.push(line); continue; }
    if (!line.startsWith('#')) {
      if (seconds < 0) return null;
      entries.push({ sequence: sequence + entries.length, url: new URL(line, base).href, seconds, lines });
      lines = []; seconds = -1;
      continue;
    }
    if (!PLAIN.test(line)) return null;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) sequence = Number(line.slice(22));
    else if (line.startsWith('#EXT-X-TARGETDURATION:')) { target = Number(line.slice(22)); header.push(line); }
    else if (line.startsWith('#EXTINF:')) { seconds = parseFloat(line.slice(8)); lines.push(line); }
    else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:') || line === '#EXT-X-DISCONTINUITY') lines.push(line);
    else if (line.startsWith('#EXT-X-') && !line.startsWith('#EXT-X-DISCONTINUITY') && !entries.length) header.push(line);
  }
  return started && target > 0 && Number.isSafeInteger(sequence) && entries.every(entry => entry.seconds >= 0) ? { header, target, entries } : null;
}

/** A segment as far as it is here. */
class Part {
  chunks: Uint8Array[] = [];
  size = 0;
  total: number | null = null;
  headers: Record<string, string> | null = null;
  /** For a segment that came with the start: whether the rest can be asked for by its place. */
  settled: (() => boolean) | null = null;
  done = false;
  /** Answers for the engine that are not read to their end yet. */
  readers = 0;
  /** The provider's refusal, and how often in a row. */
  refused: { status: number; text: string; type: string } | null = null;
  refusals = 0;
  retryAt = 0;
  /** Refused, and not in the provider's list any more: it can no longer be had. */
  gone = false;
  error: unknown;
  private waiting = new Set<() => void>();
  changed() { const waiting = [...this.waiting]; this.waiting.clear(); for (const wake of waiting) wake(); }
  /** Resolves when anything about this part changed. */
  change(signal?: AbortSignal | null, ms?: number) {
    return new Promise<void>(resolve => {
      const done = () => { this.waiting.delete(done); signal?.removeEventListener('abort', done); clearTimeout(timer); resolve(); };
      const timer = ms === undefined ? undefined : setTimeout(done, ms);
      this.waiting.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}
/** `number` is the place in the list the engine sees: like the provider's, unless that jumped or began again. */
type Segment = Listed & { number: number; jump: boolean; part?: Part };

export type LiveReaderOptions = {
  /** Address and content of the playlist, just read. */
  url: string; text: string; at: number;
  /** The first segment, when it is already on its way (see live-start.ts). */
  first?: Promise<FirstSegment | null>;
  network?: typeof fetch; now?: () => number; times?: typeof LIVE_TIMES;
};

export class LiveReader {
  private segments: Segment[] = [];
  private byUrl = new Map<string, Segment>();
  private header: string[] = [];
  private target = 0;
  private url: string;
  /** When the list was read last, and when its newest segment appeared at the latest: `known` when that is nearly exact. */
  private readAt = 0; private newAt = 0; private known = false;
  private lowest = 0;
  /** The newest segment the engine was told of, when it asked last, and whether it dropped that question. */
  private given = -1; private askedAt = -Infinity; private dropped = false;
  private wanted: Segment | undefined;
  private loading: { segment: Segment; stop: AbortController } | null = null;
  private first: LiveReaderOptions['first'];
  private bad: Segment | null = null;
  private playlistError: unknown; private playlistFailedSince = 0;
  private closing = new AbortController();
  private wakes = new Set<() => void>();
  private network: typeof fetch; private now: () => number; private times: typeof LIVE_TIMES;
  /** The channel turned into something this cannot read ahead: everything goes to the network. */
  private aside = false;

  /** A reader for this playlist, or null when it is not a plain live one. */
  static open(options: LiveReaderOptions): LiveReader | null {
    const list = parseLiveList(options.text, options.url);
    return list?.entries.length ? new LiveReader(options, list) : null;
  }
  private constructor(options: LiveReaderOptions, list: List) {
    this.url = options.url;
    this.first = options.first;
    this.network = options.network ?? tesPlayFetch; this.now = options.now ?? (() => performance.now()); this.times = options.times ?? LIVE_TIMES;
    this.accept({ ...list, entries: list.entries.slice(-START_SEGMENTS) }, options.at);
    this.lowest = list.entries[0].sequence;
    if (typeof window !== 'undefined') window.addEventListener('online', this.wake, { signal: this.closing.signal });
  }

  close() {
    if (this.closing.signal.aborted) return;
    this.closing.abort(new DOMException('The channel was closed.', 'AbortError'));
    void this.first?.then(first => first?.response.body?.cancel().catch(() => {}));
    this.first = undefined;
    for (const segment of this.segments) { segment.part?.changed(); segment.part = undefined; }
    this.wake();
  }

  /** Whether this address is one this reader answers. */
  answers(input: RequestInfo | URL, init?: RequestInit) {
    return !this.aside && typeof input === 'string' && (!init?.method || init.method === 'GET') && (input === this.url || this.byUrl.has(input));
  }
  fetch: typeof fetch = async (input, init) => {
    if (!this.answers(input, init)) return this.network(input, init);
    this.closing.signal.throwIfAborted(); init?.signal?.throwIfAborted();
    if (input === this.url) return this.playlist(init?.signal);
    return this.segment(this.byUrl.get(input as string)!, new Headers(init?.headers).get('range'), init?.signal);
  };

  // ---- The playlist

  /** Takes in what the provider lists. */
  private accept(list: List, at: number) {
    const last = this.segments.at(-1), entries = list.entries, newest = entries.at(-1);
    this.header = list.header; this.target = list.target;
    // The provider started the channel again and counts from the beginning. Below what it listed
    // before there is no doubt; otherwise it shows in nothing new coming for a long while.
    const anew = !!last && !!newest && newest.sequence < last.sequence && (newest.sequence < this.lowest || at - this.newAt > 2500 * list.target);
    if (entries.length) this.lowest = entries[0].sequence;
    let previous = last, added = 0;
    for (const entry of entries) {
      const same = anew ? undefined : this.segments.filter(segment => segment.sequence === entry.sequence).at(-1);
      // Listed under a new address after the provider renewed its token: the old one may no longer work.
      if (same) { if (same.url !== entry.url) { same.url = entry.url; this.byUrl.set(entry.url, same); } continue; }
      if (previous && !anew && entry.sequence < previous.sequence) continue;
      const segment: Segment = { ...entry, number: previous ? previous.number + 1 : entry.sequence, jump: !!previous && ((anew && !added) || entry.sequence !== previous.sequence + 1) };
      this.segments.push(segment); this.byUrl.set(entry.url, segment);
      previous = segment; added += entry.seconds * 1000;
    }
    if (added) {
      // It was not there at the look before this one. When that is long ago, count on from the one before it: a look
      // that came just too early must not leave the next one as early.
      this.newAt = Math.max(this.known && at - this.readAt > 2 * this.times.look ? Math.min(at, this.newAt + added) : at, this.readAt);
      this.known ||= !!last && at - this.readAt <= 3000;
    }
    this.readAt = at;
    // What is neither listed nor here can no longer be had.
    const listed = new Set(entries.map(entry => entry.url));
    while (this.segments.length > 1 && this.segments[0] !== this.wanted && !this.segments[0].part && !listed.has(this.segments[0].url)) this.forget(this.segments[0]);
  }
  private forget(segment: Segment) {
    this.segments.splice(this.segments.indexOf(segment), 1);
    // Its addresses go on being known for a while: the engine may still ask for them.
    if (this.byUrl.size > 200) for (const [url, item] of this.byUrl) { if (this.byUrl.size <= 100) break; if (!this.segments.includes(item)) this.byUrl.delete(url); }
  }
  private get text() {
    const lines = [...this.header, `#EXT-X-MEDIA-SEQUENCE:${this.segments[0].number}`];
    this.segments.forEach((segment, index) => {
      if (segment.jump && index && !segment.lines.includes('#EXT-X-DISCONTINUITY')) lines.push('#EXT-X-DISCONTINUITY');
      lines.push(...segment.lines, segment.url);
    });
    return `${lines.join('\n')}\n`;
  }

  private looking: Promise<void> | null = null;
  /** Reads the list once. */
  private look() {
    return this.looking ??= (async () => {
      const at = this.now();
      try {
        const response = await this.network(this.url, { credentials: 'same-origin', referrerPolicy: 'no-referrer', signal: AbortSignal.any([this.closing.signal, AbortSignal.timeout(this.times.playlistAnswer)]) });
        const text = await response.text();
        if (!response.ok) throw new Refusal(response, text);
        const list = parseLiveList(text, this.url);
        if (!list) { this.aside = true; return; }
        this.accept(list, this.now());
        this.playlistError = undefined; this.playlistFailedSince = 0;
      } catch (error) {
        if (this.closing.signal.aborted) return;
        this.readAt = at; this.playlistError = error; this.playlistFailedSince ||= at;
      } finally { this.looking = null; this.wake(); }
    })();
  }
  /** When it makes sense to look for a new segment. */
  private get dueAt() {
    const length = (this.segments.at(-1)?.seconds || this.target) * 1000, { look } = this.times;
    /** The longer something has gone on, the longer until the next look. */
    const slower = (since: number, most: number) => this.readAt + Math.max(look, Math.min(most, (this.readAt - since) / 4));
    if (this.playlistError) return this.playlistError instanceof Refusal ? slower(this.playlistFailedSince, 5000) : this.readAt + look;
    // A little early each time, until it is too early: so the first look finds a segment soon after it is published.
    const expected = this.known ? this.newAt + length - Math.min(400, length / 10) : 0;
    return Math.max(this.readAt > this.newAt ? slower(this.newAt + length, length) : this.readAt + Math.min(2500, Math.max(look, length / 4)), expected);
  }

  private async playlist(signal?: AbortSignal | null) {
    this.run();
    const newer = () => this.segments.at(-1)!.number > this.given;
    const asked = this.now(), length = this.target * 1000;
    // It looks for news once per segment length. Sooner, or after dropping a question or a segment, it
    // is opening the channel afresh; then it needs a list, not news. After a pause the list is out of date.
    const afresh = this.dropped || !!this.bad || asked - this.askedAt < length * 0.9;
    this.askedAt = asked; this.dropped = false;
    if (this.bad) this.leaveOut(this.bad);
    const refusedTooLong = () => this.playlistError instanceof Refusal && (this.playlistError.gone || this.now() - this.playlistFailedSince > this.times.giveUp);
    if (!afresh || asked - this.readAt > length * 1.5) {
      this.asking++;
      try {
        // Told there is nothing new, it would not ask again for a whole segment length.
        while (!(newer() && this.readAt > asked - length * 1.5) && this.now() - asked < this.times.giveUp && !this.aside && !refusedTooLong()) {
          this.wake();
          await this.woken(signal, Math.max(1, this.times.giveUp - (this.now() - asked)));
          if (signal?.aborted) this.dropped = true;
          this.closing.signal.throwIfAborted(); signal?.throwIfAborted();
          if (this.playlistError instanceof AccessSessionExpiredError) throw this.playlistError;
        }
      } finally { this.asking--; }
      if (this.aside) return this.network(this.url, { signal });
    }
    // Refused all along, not merely out of reach: that is for the engine, and the viewer, to know. The
    // engine believes it after asking a few times more, at once, which is not opening the channel afresh.
    if (refusedTooLong()) return (this.playlistError as Refusal).response();
    this.given = this.segments.at(-1)!.number;
    return new Response(this.text, { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
  }
  private asking = 0;
  /** The engine gave up on this segment and opens the channel again: let it go on with the next one there is. */
  private leaveOut(segment: Segment) {
    this.bad = null;
    const index = this.segments.indexOf(segment);
    if (index < 0 || this.segments.length < 2) return;
    let count = 1;
    // After a gap those that followed it are not listed any more either.
    if (segment.part?.gone) while (index + count < this.segments.length - 1 && this.unlisted(this.segments[index + count]) && !this.segments[index + count].part?.size) count++;
    this.segments.splice(index, count);
    for (const later of this.segments.slice(index)) later.number -= count;
    if (this.segments[index]) this.segments[index].jump = true;
    if (this.wanted === segment) this.wanted = this.segments[index] ?? this.segments[index - 1];
  }

  /** Whether the provider's list has moved on past this segment. */
  private unlisted({ sequence }: Segment) { return sequence < this.lowest; }

  // ---- The segments

  private async segment(segment: Segment, range: string | null, signal?: AbortSignal | null): Promise<Response> {
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range || '') || [], start = Number(from || 0);
    this.want(segment);
    const part = segment.part!, asked = this.now();
    let reading = true; part.readers++;
    const over = () => { if (reading) { reading = false; part.readers--; } };
    try {
      while (!part.headers && !part.refused && !part.error) {
        const left = this.times.giveUp - (this.now() - asked);
        if (left <= 0) throw new TypeError('The connection was interrupted.');
        await part.change(signal, left);
        this.closing.signal.throwIfAborted(); signal?.throwIfAborted();
      }
    } catch (error) { over(); throw error; }
    if (part.refused || part.error) over();
    if (part.error) { const { error } = part; part.error = undefined; if (error instanceof TypeError && !part.settled) this.bad = segment; throw error; }
    if (part.refused) {
      const { status, text, type } = part.refused;
      if (part.refusals >= 3 || status < 500 && ![408, 429].includes(status)) this.bad = segment;
      return new Response(text, { status, headers: { 'Content-Type': type } });
    }
    if (part.total !== null && start >= part.total) { over(); return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${part.total}` } }); }
    // Without a known length it can only be read from the front, and the answer says so.
    const whole = part.total === null, end = whole ? Infinity : Math.min(part.total! - 1, to ? Number(to) : Infinity);
    let index = 0, at = whole ? 0 : start, chunkStart = 0;
    const closing = this.closing.signal, gone = signal ? AbortSignal.any([closing, signal]) : closing;
    gone.addEventListener('abort', over, { once: true });
    const body = new ReadableStream<Uint8Array>({
      pull: async controller => {
        for (;;) {
          if (gone.aborted) return controller.error(gone.reason);
          while (index < part.chunks.length && chunkStart + part.chunks[index].length <= at) chunkStart += part.chunks[index++].length;
          if (at > end || part.done && !part.chunks[index]) { over(); return controller.close(); }
          const chunk = part.chunks[index];
          if (chunk) {
            const bytes = chunk.subarray(at - chunkStart, Math.min(chunk.length, end + 1 - chunkStart));
            at += bytes.length;
            return controller.enqueue(bytes);
          }
          if (part.refused || part.error) { over(); if (!part.settled) this.bad = segment; return controller.error(new TypeError('The segment ended early.')); }
          await part.change(gone);
        }
      },
      cancel: over,
    }, { highWaterMark: 0 });
    return new Response(body, { status: whole ? 200 : 206, headers: { ...part.headers, ...(whole ? {} : { 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${part.total}` }) } });
  }

  /** The engine reads this one now. */
  private want(segment: Segment) {
    this.wanted = segment;
    const part = segment.part ??= new Part();
    if (part.refused && !part.gone) { part.refused = null; part.retryAt = 0; }
    // What is on its way gives way to it, unless it comes before this one and is still being read: the
    // engine begins with the sound of one segment and the last key picture before it, which may be in another.
    const { loading } = this;
    if (loading && loading.segment !== segment && !part.done && !loading.segment.part?.done && !this.awaited(loading.segment)) loading.stop.abort();
    // Let go of what is well behind.
    let behind = 0, bytes = this.segments.reduce((sum, item) => sum + (item.part?.size ?? 0), 0);
    for (let i = this.segments.indexOf(segment) - 1; i >= 0; i--) {
      const item = this.segments[i];
      if (item.part && (behind >= BEHIND_SECONDS || bytes > MAX_BYTES)) { bytes -= item.part.size; item.part = undefined; }
      behind += item.seconds;
    }
    this.run(); this.wake();
  }
  /** Whether this segment comes before the one the engine asked for last and is still being read. */
  private awaited({ number, part }: Segment) { return !!part?.readers && !!this.wanted && number < this.wanted.number; }
  /** What to fetch now: what the engine reads, then what comes after it. */
  private next(): Segment | null {
    if (!this.wanted) return null;
    const open = this.segments.find(segment => this.awaited(segment) && !segment.part!.done && !segment.part!.refused && !segment.part!.error);
    if (open) return open;
    let ahead = 0, bytes = 0;
    const from = this.segments.indexOf(this.wanted);
    for (const segment of from < 0 ? [this.wanted, ...this.segments.filter(item => item.number > this.wanted!.number)] : this.segments.slice(from)) {
      const { part } = segment;
      if (!part?.done && !part?.refused && !part?.error && (segment === this.wanted || ahead < AHEAD_SECONDS && bytes < MAX_BYTES / 2)) return segment;
      if (part?.refused && segment !== this.wanted && !this.wanted.part?.refused && this.now() >= part.retryAt) { part.refused = null; return segment; }
      if (segment !== this.wanted) ahead += segment.seconds;
      bytes += part?.size ?? 0;
    }
    return null;
  }

  private running = false;
  private run() {
    if (this.running || this.closing.signal.aborted) return;
    this.running = true;
    void (async () => { while (!this.closing.signal.aborted) { const segment = this.next(); if (segment) await this.load(segment); else await this.woken(null, 500); } })();
    void (async () => {
      while (!this.closing.signal.aborted && !this.aside) {
        // Needed once everything listed is here, or when the engine waits for more.
        const last = this.segments.at(-1), needed = this.asking > 0 || !!last?.part?.done || this.loading?.segment === last && this.segments.length > 0;
        const wait = this.dueAt - this.now();
        if (needed && wait <= 0) await this.look(); else await this.woken(null, needed ? Math.min(wait, 500) : 500);
      }
    })();
  }

  /** Fetches the rest of a segment, however often the connection breaks. */
  private async load(segment: Segment) {
    const part = segment.part ??= new Part(), stop = new AbortController();
    this.loading = { segment, stop };
    const signal = AbortSignal.any([this.closing.signal, stop.signal]);
    let looked = false, broken = false;
    try {
      for (let failures = 0; !part.done;) {
        const before = part.size;
        try {
          const { firstByte, broken: again } = this.times;
          const refused = await this.transfer(segment, part, signal, failures > 0, broken ? again[Math.min(failures, again.length) - 1] : firstByte * 2 ** Math.min(failures, 2));
          if (refused) {
            // Its address may carry a token that ran out: the list has the new one.
            const { url } = segment;
            if (!looked) { looked = true; await this.look(); }
            if (signal.aborted) return;
            if (segment.url !== url) continue;
            // The engine asks three times for what a server has trouble with, and not again for what is not there.
            part.gone = this.unlisted(segment);
            part.refused = part.gone ? { ...refused, status: 404 } : refused; part.retryAt = this.now() + Math.min(8000, 1000 * 2 ** part.refusals++);
            return;
          }
        } catch (error) {
          if (signal.aborted || part.done) return;
          // What is missing cannot be fitted to what is here: this segment is fetched again from its beginning.
          if (part.size && part.settled?.() === false) { part.error = new TypeError('The connection was interrupted.'); segment.part = undefined; return; }
          part.settled = null;
          if (error instanceof AccessSessionExpiredError || error instanceof Different) { part.error = error instanceof Different ? new TypeError(error.message) : error; return; }
          failures = part.size > before ? 1 : failures + 1;
          broken ||= part.size > before || !(error instanceof Silence);
          // Out of silence it goes on at once; a refused connection is left alone for a moment.
          if (!(error instanceof Silence)) await this.woken(signal, this.times.retry[Math.min(failures, this.times.retry.length) - 1], true);
          if (signal.aborted) return;
        }
      }
    } finally { this.loading = null; part.changed(); this.wake(); }
  }
  private async transfer(segment: Segment, part: Part, signal: AbortSignal, resumed: boolean, firstByte: number) {
    const own = new AbortController(), either = AbortSignal.any([signal, own.signal]);
    let silent: ReturnType<typeof setTimeout> | undefined;
    const patience = (ms: number) => { clearTimeout(silent); silent = setTimeout(() => own.abort(new Silence()), ms); };
    patience(firstByte);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cancel = () => { void reader?.cancel(either.reason).catch(() => {}); };
    either.addEventListener('abort', cancel, { once: true });
    try {
      const { first } = this;
      this.first = undefined;
      const early = first && await Promise.race([first, new Promise<null>(resolve => either.addEventListener('abort', () => resolve(null), { once: true }))]);
      const usable = early && new URL(early.url, this.url).href === segment.url;
      if (early && !usable) void early.response.body?.cancel().catch(() => {});
      either.throwIfAborted();
      if (usable) part.settled = early.settled;
      const response = usable ? early.response : await this.network(segment.url, {
        credentials: 'same-origin', referrerPolicy: 'no-referrer', signal: either,
        // The server ends a transfer of this segment that this one takes over from.
        headers: { Range: `bytes=${part.size}-`, ...(resumed || part.size ? { 'X-TesPlay-Resume': '1' } : {}) },
      });
      if (!response.ok) {
        return { status: response.status, text: await response.text().catch(() => ''), type: response.headers.get('content-type') || 'application/json' };
      }
      const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(response.headers.get('content-range') || '');
      const length = response.headers.get('content-length'), total = response.status === 206 ? range && Number(range[2]) : length ? Number(length) : null;
      if (response.status === 206 && Number(range?.[1]) !== part.size || part.headers && total !== part.total) { void response.body?.cancel().catch(() => {}); throw new Different(); }
      let skip = response.status === 206 ? 0 : part.size;
      if (!part.headers) {
        part.total = total; part.headers = {};
        for (const name of ['content-type', 'x-csp-representation-id', 'accept-ranges']) { const value = response.headers.get(name); if (value) part.headers[name] = value; }
        part.changed();
      }
      reader = response.body!.getReader();
      for (;;) {
        // As long as the rest cannot be asked for by its place, a break would end the start of the channel.
        patience(part.settled?.() === false ? this.times.giveUp : this.times.silence);
        const { value, done } = await reader.read();
        either.throwIfAborted();
        if (done) break;
        const bytes = skip ? value.subarray(Math.min(skip, value.length)) : value;
        skip -= value.length - bytes.length;
        if (!bytes.length) continue;
        part.chunks.push(bytes); part.size += bytes.length; part.refusals = 0; arrived();
        // The end of the answer is still to be read, but nothing depends on it any more.
        if (part.size === part.total) part.done = true;
        part.changed();
      }
      if (part.total !== null && part.size < part.total) throw new TypeError('The connection was interrupted.');
      part.done = true;
      return null;
    } catch (error) { throw own.signal.aborted && !signal.aborted ? own.signal.reason : error; }
    finally { clearTimeout(silent); either.removeEventListener('abort', cancel); }
  }

  // ---- Waiting

  private wake = () => { const wakes = [...this.wakes]; this.wakes.clear(); for (const wake of wakes) wake(); };
  /** Until something changed or `ms` passed. With `online`, only the connection coming back counts. */
  private woken(signal: AbortSignal | null | undefined, ms: number, online = false) {
    return new Promise<void>(resolve => {
      const done = () => { this.wakes.delete(done); clearTimeout(timer); signal?.removeEventListener('abort', done); if (online && typeof window !== 'undefined') window.removeEventListener('online', done); resolve(); };
      const timer = setTimeout(done, ms);
      if (!online) this.wakes.add(done); else if (typeof window !== 'undefined') window.addEventListener('online', done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

/** An answer that is an error, kept to be passed on. */
class Refusal extends Error {
  constructor(private from: Response, private text: string) { super(`HTTP ${from.status}`); }
  /** The server does not know the channel's address any more, after a restart for example, or somebody else has the account's stream. A provider's refusal comes as another status. */
  get gone() { return [404, 409].includes(this.from.status); }
  response() { return new Response(this.text, { status: this.from.status, headers: { 'Content-Type': this.from.headers.get('content-type') || 'text/plain' } }); }
}
class Silence extends Error {}
class Different extends Error { constructor() { super('The segment changed while it was read.'); } }
