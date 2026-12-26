// A recording from a provider's archive, made into a stream that a player can begin with and join.
//
// An archive is what the provider received, written to a new file every minute. Such a file begins anywhere: in
// the middle of a packet, of a picture, or of the pictures that build on each other, with the tables that say
// what is what some way on. And it can be asked for from a whole minute on, not from a second.
//
// Here the stream is put in order. It begins with tables and a full picture, the one nearest to the second that
// was asked for, and with the sound from there on. Every later full picture is a place where it can be joined as
// well (a "mark"): the tables come again, and all the sound from before that picture is ahead of it.
//
// More can be added at the end, where the provider broke off or had not recorded further yet; what is there
// already is left out. Where something is missing, or the clock in the stream was set anew, the times are written
// anew too: a player sees one recording from beginning to end.

import { httpError } from "./security.js";

const PACKET = 188, HZ = 90000, WRAP = 2 ** 33;
/** Pictures and sound by their number in the tables. Whatever else a channel sends no player here shows, and it is left out. */
const PICTURES = new Set([0x01, 0x02, 0x10, 0x1b, 0x24, 0x33]), SOUNDS = new Set([0x03, 0x04, 0x0f, 0x11, 0x1c, 0x81, 0x82, 0x87, 0x8a, 0xc1, 0xc2]);
/** The kinds that a browser reads: where there are several pictures, one of these. */
const FOR_BROWSERS = new Set([0x1b, 0x24]);
/** What says "sound" about a stream of no particular kind: AC-3, E-AC-3 (two signs), DTS, AAC. The first three, and these numbers, are Dolby's. */
const SOUND_SIGNS = new Set([0x6a, 0x7a, 0xcc, 0x7b, 0x7c]), DOLBY_SIGNS = new Set([0x6a, 0x7a, 0xcc]), DOLBY = new Set([0x81, 0x87, 0xc1, 0xc2]);
/** The numbers that the tables and the picture have in what comes out. The sounds have those after the picture's. */
const TABLES_ID = 0x1000, FIRST_ID = 0x100;
/** The times begin here, so that nothing comes before zero. */
const FIRST_TIME = 2 * HZ;
/** A step of the clock further than this, ahead or back, is a jump. Sound and picture of a moment lie closer together. */
const JUMP_AHEAD = 2 * HZ, JUMP_BACK = 10 * HZ;
/** After a step ahead of up to this much something is missing. A longer one, or one back, means another clock. */
const MISSING = 600 * HZ;
/** Seconds between where an added part should begin and where it does by its clock. With more it is another clock. */
const SAME_PLACE = 30;
/** A full picture this shortly before the second asked for is near enough; past that a nearer one behind it is worth waiting for. */
const NEAR = 3 * HZ;
/** Places to join are at least this far apart. */
const APART = 0.5 * HZ;
/** Pictures wait no longer than this for the sound from before them. */
const SOUND_LATE = 3 * HZ;
/** So many full pictures that a browser cannot begin with, over so long, and there is no other sort (as in src/ts-picture.ts). */
const OPEN_ONES = 3, OPEN_FOR = 4 * HZ;
/** Without tables after so many bytes this is no transport stream. */
const NO_TABLES = 4 * 1024 * 1024;
/**
 * More than this is never kept for one full picture and those that build on it (20 seconds at 20 Mbit/s are 50 MB). Where
 * a channel stops saying when its pictures are shown, or has no more full ones, that would be all that the provider sends.
 */
const LARGEST = 64 * 1024 * 1024;
/** Seconds: what is no further than this past the last picture is nothing new. */
const NEW = 0.1;
const NOTHING = Buffer.alloc(0);
const unreadable = () => Object.assign(httpError(502, "The provider sent this recording in a form that TesPlay cannot read."), { unreadable: true });

/** How far `a` is ahead of `b`. The clock of a stream has 33 bits and starts again after 26 hours. */
export const ahead = (a, b) => { const distance = (a - b) % WRAP; return distance > WRAP / 2 ? distance - WRAP : distance < -WRAP / 2 ? distance + WRAP : distance; };
const shifted = (time, by) => ((time + by) % WRAP + WRAP) % WRAP;
const readTime = (b, at) => (b[at] & 0x0e) * 2 ** 29 + (b[at + 1] << 22 | (b[at + 2] & 0xfe) << 14 | b[at + 3] << 7 | b[at + 4] >> 1);
const writeTime = (b, at, time) => {
  b[at] = b[at] & 0xf1 | Math.floor(time / 2 ** 30) << 1; b[at + 1] = time >>> 22 & 0xff;
  b[at + 2] = time >>> 14 & 0xfe | 1; b[at + 3] = time >>> 7 & 0xff; b[at + 4] = time << 1 & 0xfe | 1;
};
/** Where the content of the packet at `at` begins; its end when it has none. */
const contentOf = (b, at) => { const control = b[at + 3] >> 4 & 3; return control & 1 ? Math.min(at + PACKET, at + 4 + (control & 2 ? 1 + b[at + 4] : 0)) : at + PACKET; };

/** A table as packets with the number `id`. */
function tablePackets(id, kind, content) {
  const size = content.length + 9, body = Buffer.concat([Buffer.from([0, kind, 0xb0 | size >> 8, size & 0xff, 0, 1, 0xc1, 0, 0]), content, Buffer.alloc(4)]);
  let sum = -1;
  for (const byte of body.subarray(1, -4)) { sum ^= byte << 24; for (let i = 0; i < 8; i++) sum = sum < 0 ? sum << 1 ^ 0x04c11db7 : sum << 1; }
  body.writeInt32BE(sum, body.length - 4);
  const room = PACKET - 4, out = Buffer.alloc(Math.ceil(body.length / room) * PACKET, 0xff);
  for (let i = 0; i * room < body.length; i++) { out.set([0x47, (i ? 0 : 0x40) | id >> 8, id & 0xff, 0x10], i * PACKET); body.copy(out, i * PACKET + 4, i * room, (i + 1) * room); }
  return out;
}
const PROGRAMMES = tablePackets(0, 0, Buffer.from([0, 1, 0xe0 | TABLES_ID >> 8, TABLES_ID & 0xff]));

/**
 * What a picture is: "full" when a player can begin with it, "open" when it is a full picture that some behind it
 * look past (a television begins there, Chrome does not), null for one that builds on others.
 */
function kindOfPicture({ stream: { type }, runs }) {
  let zeros = 0, marked = false, header = false, first = true;
  for (const { data, from, to } of runs) for (let at = from; at < to; at += PACKET) {
    let i = contentOf(data, at);
    if (first) {
      first = false;
      // Of kinds that are not read here the packet itself may say so.
      if (![0x01, 0x02, 0x1b, 0x24].includes(type)) return data[at + 3] & 0x20 && data[at + 4] && data[at + 5] & 0x40 ? "full" : null;
      i += 9 + data[i + 8];
    }
    // The parts of a picture are set apart by 0 0 1. The byte after that says what follows.
    for (; i < at + PACKET; i++) {
      const byte = data[i];
      if (marked) {
        if (type === 0x1b) {
          const part = byte & 0x1f;
          if (part === 5) return "full";
          if (part === 7) header = true;
          if (part >= 1 && part <= 4) return header ? "open" : null;
        } else if (type === 0x24) {
          const part = byte >> 1 & 0x3f;
          if (part < 32) return part >= 16 && part <= 23 ? "full" : null;
        } else if (byte === 0xb3) return "full";
        else if (byte === 0) return null;
      }
      marked = byte === 1 && zeros >= 2;
      zeros = byte ? 0 : zeros + 1;
    }
  }
  return null;
}

/** Looks for the picture to begin with among those that `accepts` allows, the one nearest to `wanted`, and keeps what follows it. */
function createFinder(accepts, wanted) {
  const finder = {
    /** The picture, when it is shown, everything since and its bytes, and whether the search is over. Before there is one only a little sound is kept. */
    first: null, at: 0, held: [], size: 0, found: false,
    take(piece, time) {
      finder.size += piece.size;
      if (!piece.stream.lead || finder.found) {
        if (finder.first || piece.stream.sound) finder.held.push(piece);
        if (!finder.first) while (ahead(piece.shown, finder.held[0]?.shown) > SOUND_LATE) finder.held.shift();
        return;
      }
      const late = wanted === null ? 0 : time - wanted, early = finder.first ? wanted - finder.at : Infinity, good = accepts(piece);
      if (good && (late <= 0 || late < early)) {
        // Sound can come a little ahead of its picture.
        finder.held = [...finder.held.filter(({ stream, shown }) => stream.sound && ahead(shown, piece.shown) >= 0), piece];
        finder.first = piece; finder.at = time; finder.size = piece.size; finder.found = late >= 0;
      } else if (finder.first) { finder.held.push(piece); finder.found = late >= 0 && (good || early <= NEAR || late >= early); }
    },
  };
  return finder;
}

/**
 * Puts a recording in order. Its bytes go in with `push`, which writes the new times into them, and `write` is
 * given the stream that comes out.
 *
 * `wanted` is the second of the recording to begin near. `locate(time)` tells which second of the recording the
 * first picture of an answer is, from the time written in it; the clock runs on from there. `begun` is called once
 * with the second that the stream begins at, how many sounds are in it, and whether they are all Dolby.
 */
export function createCutter({ wanted = 0, locate, write, begun = () => {} }) {
  /** Bytes that are no whole packet yet, and whether it is known where packets begin. */
  let rest = NOTHING, inStep = false;
  /** The table that is being read, what the last ones said, the packets that came before there were any, and how many bytes did. */
  let table = null, programmes = NOTHING, contents = NOTHING, tablesId = -1, early = [], untold = 0;
  /** The streams that are passed on, by the number they come with, and the tables that go out. */
  let streams = null, tables = null;
  /** The clock of the recording: the time of the newest picture, which second a time is (and how many marks there were then), the second of the last whole picture, and the last one that was passed on. */
  let newest = null, place = null, here = 0, reached = 0;
  /** What is added to the times, or null while a picture to begin with is looked for; and that picture's own time. */
  let shift = null, start = 0, seek = wanted * HZ, finders = null, opens = null;
  /** Whether the pictures of this channel can only be joined where a browser cannot. */
  let joinsOpen = false;
  /** The newest time that was written, and which second the times that are written begin at. */
  let end = null, origin = null;
  /** An added part follows, and what it repeats is left out: the second it is at, whether that has another clock, and whether it did repeat something. */
  let joining = null;
  /** Full pictures that wait for the sound from before them, each with what follows it. */
  let waiting = [], lastMark = 0;
  let pending = [], written = 0, over = false;
  const counts = new Map(), marks = [];

  const known = () => streams ? [...streams.values()] : [];
  const secondsOf = (time) => place.seconds + ahead(time, place.time) / HZ;
  /** The second that a player shows for a time that was written. Behind a gap in the recording it is another one than the recording's. */
  const playerSecond = (time) => origin.seconds + (time - origin.time) / HZ;
  const look = () => {
    finders = [createFinder(({ kind }) => kind === "full", seek), createFinder(({ kind }) => !!kind, seek)];
    opens = null; shift = null;
  };
  const counted = (id) => { const count = counts.get(id) ?? 0; counts.set(id, count + 1 & 15); return count; };

  /** Writes one piece, with the times, the number and the count of packets that belong here. */
  const put = ({ stream, runs, time, shown }) => {
    for (const [index, { data, from, to }] of runs.entries()) {
      for (let at = from; at < to; at += PACKET) {
        data[at + 1] = data[at + 1] & 0xe0 | stream.out >> 8; data[at + 2] = stream.out & 0xff;
        data[at + 3] = data[at + 3] & 0x30 | counted(stream.out);
        if (!(data[at + 3] & 0x20) || !data[at + 4]) continue;
        data[at + 5] &= 0x7f;
        // The clock itself. Its last bit stands in the byte behind the others.
        if (data[at + 4] >= 7 && data[at + 5] & 0x10) {
          const clock = shifted(data.readUInt32BE(at + 6) * 2 + (data[at + 10] >> 7), shift);
          data.writeUInt32BE(Math.floor(clock / 2), at + 6); data[at + 10] = data[at + 10] & 0x7f | clock % 2 << 7;
        }
      }
      if (!index) { const at = contentOf(data, from); writeTime(data, at + 9, shifted(shown, shift)); if (data[at + 7] & 0x40) writeTime(data, at + 14, shifted(time, shift)); }
      pending.push(data.subarray(from, to)); written += to - from;
    }
    end = Math.max(end ?? 0, shifted(shown, shift));
  };
  /** Writes a full picture that can be joined, and what waited behind it: the sound first, as a player shows nothing without. */
  const release = () => {
    const [first, ...others] = waiting.shift(), copy = Buffer.from(tables);
    marks.push({ byte: written, seconds: playerSecond(shifted(first.shown, shift)), place: secondsOf(first.shown) });
    for (let at = 0; at < copy.length; at += PACKET) copy[at + 3] = 0x10 | counted((copy[at + 1] & 0x1f) << 8 | copy[at + 2]);
    pending.push(copy); written += copy.length;
    for (const piece of [first, ...others.filter(({ stream }) => stream.sound), ...others.filter(({ stream }) => !stream.sound)]) put(piece);
  };
  /** Whether the sound has come up to the full picture that waits first, or is not to be waited for. */
  const heard = () => {
    const at = waiting[0][0].shown;
    return ahead(newest, at) > SOUND_LATE || known().every(({ lead, last }) => lead || last === undefined || ahead(at, last) <= 0 || ahead(at, last) > JUMP_BACK);
  };
  /** A piece of the stream that has begun. */
  const flow = (piece) => {
    const { stream, shown, kind } = piece;
    // Sound from before, and pictures that come behind the full one but are shown ahead of it: they build on what is not there.
    if (ahead(shown, start) < 0) return;
    if (stream.lead) reached = Math.max(reached, secondsOf(shown));
    if (stream.lead && (kind === "full" || kind && joinsOpen) && shifted(shown, shift) >= lastMark + APART) { lastMark = shifted(shown, shift); waiting.push([piece]); }
    else {
      // Sound goes behind the last picture that it is not from before. Pictures stay in their order.
      const behind = stream.sound ? waiting.findLast(([first]) => ahead(shown, first.shown) >= 0) : waiting.at(-1);
      if (behind) behind.push(piece); else put(piece);
    }
    while (waiting.length && heard()) release();
  };
  /** Begins with what a finder has. */
  const begin = ({ first, held }) => {
    const news = !origin;
    shift = end === null ? FIRST_TIME - first.shown : end + HZ / 25 - first.time;
    start = first.shown; finders = null; lastMark = -Infinity; joinsOpen ||= first.kind === "open";
    if (news) {
      const sounds = known().filter(({ sound }) => sound);
      origin = { time: FIRST_TIME, seconds: secondsOf(first.shown) }; reached = origin.seconds;
      begun({ seconds: origin.seconds, sounds: sounds.length, dolby: sounds.length > 0 && sounds.every(({ dolby }) => dolby) });
    }
    held.forEach(flow);
  };

  /** A whole piece of picture or sound has come. */
  const finish = (stream) => {
    const piece = stream.open;
    stream.open = null;
    if (!piece) return;
    stream.last = piece.time;
    if (piece.damaged) return;
    // Of a channel without a picture any piece will do.
    if (stream.lead) { piece.kind = stream.sound ? "full" : kindOfPicture(piece); here = secondsOf(piece.shown); }
    if (shift !== null) return flow(piece);
    const [full, any] = finders;
    for (const finder of finders) finder.take(piece, secondsOf(piece.shown) * HZ);
    if (piece.kind === "open") { opens ??= { since: piece.shown, count: 0 }; opens.count++; }
    if (full.found) begin(full);
    // It gets too much: the one there is has to do, though it is not near the second asked for or a browser may not begin with it.
    else if (finders.some(({ first, size }) => first && size > LARGEST)) begin(full.first ? full : any);
    else if (any.found && !full.first && (joinsOpen || opens?.count >= OPEN_ONES && ahead(piece.shown, opens.since) >= OPEN_FOR)) begin(any);
  };
  /** Nothing more of this stream follows. A piece whose length is given can be whole all the same. */
  const close = (stream) => { const { open } = stream; if (open && !(open.length && open.size >= open.length)) stream.open = null; finish(stream); };
  /** The clock has jumped to `time`, at `seconds` where that is known: what has come so far is written, and the rest begins with a full picture again. */
  const jumped = (time, seconds) => {
    for (const stream of known()) if (!stream.lead) { close(stream); stream.last = undefined; }
    while (waiting.length) release();
    const distance = ahead(time, newest);
    if (seconds !== undefined || distance < 0 || distance > MISSING) place = { time, seconds: seconds ?? here, marks: marks.length };
    if (shift !== null) seek = null;
    look();
  };
  /** Whether a piece that begins at `time` belongs to the recording as it runs, and is new. */
  const follows = (stream, time) => {
    if (!stream.lead) return newest !== null && !joining?.other && ahead(time, newest) <= JUMP_AHEAD && ahead(time, newest) >= -JUMP_BACK && !(ahead(time, stream.last) <= 0);
    const distance = ahead(time, stream.last ?? newest ?? time), step = ahead(time, stream.seen);
    stream.seen = time;
    if (joining) {
      // It can begin before the clock was set anew, with what is here already: then only the place says so.
      if (step >= -HZ && step <= MISSING) joining.second += step / HZ;
      // Where the clock was set anew in a gap, no one says how long that was. When a time that has been here since then
      // comes at a later second than reckoned, it was longer.
      const longer = joining.second - secondsOf(time);
      if (longer > SAME_PLACE && ahead(time, place.time) >= 0 && ahead(time, newest) <= 0) {
        for (const mark of marks.slice(place.marks)) mark.place += longer;
        place.seconds += longer; here += longer; reached += longer;
      }
      joining.other = Math.abs(secondsOf(time) - joining.second) > SAME_PLACE;
      if (joining.other ? joining.second < reached : distance <= 0) { joining.repeats = true; return false; }
    }
    if (newest === null) { place = { time, seconds: locate(time), marks: marks.length }; here = place.seconds; look(); }
    // An added part that repeats nothing begins behind what is there: some pictures are missing in between.
    else if (distance > JUMP_AHEAD || distance < -HZ || joining && (joining.other || !joining.repeats)) jumped(time, joining?.other ? joining.second : undefined);
    joining = null;
    if (newest === null || distance > 0 || shift === null) newest = time;
    return true;
  };

  const take = (data, at) => {
    const id = (data[at + 1] & 0x1f) << 8 | data[at + 2], begins = !!(data[at + 1] & 0x40), body = contentOf(data, at);
    if (data[at + 1] & 0x80 || body >= at + PACKET) return;
    if (id === 0 || id === tablesId) return readTables(data, at, body, id, begins);
    if (!streams) { early.push([data, at]); return; }
    const stream = streams.get(id);
    if (!stream) return;
    const count = data[at + 3] & 15, times = data[body + 7] >> 6;
    // A piece begins that cannot be read, as it is scrambled: what is there is whole, and nothing is kept until one can be.
    if (begins && (data[body] || data[body + 1] || data[body + 2] !== 1)) return finish(stream);
    // Without a time it is one more part of what is there.
    if (begins && times & 2 && body + (times === 3 ? 19 : 14) <= at + PACKET) {
      finish(stream);
      const shown = readTime(data, body + 9), time = times === 3 ? readTime(data, body + 14) : shown;
      if (!follows(stream, time)) return;
      stream.open = { stream, time, shown, runs: [{ data, from: at, to: at + PACKET }], size: at + PACKET - body - 6, length: data.readUInt16BE(body + 4), damaged: false };
    } else {
      const { open } = stream;
      // The same packet sent twice.
      if (!open || count === stream.count) return;
      // Some are missing.
      if (count !== (stream.count + 1 & 15)) open.damaged = true;
      open.size += at + PACKET - body;
      if (open.size > LARGEST) open.damaged = true;
      // Of one that is not passed on nothing is kept.
      if (open.damaged) open.runs = [];
      else {
        const run = open.runs.at(-1);
        if (run.data === data && run.to === at) run.to += PACKET; else open.runs.push({ data, from: at, to: at + PACKET });
      }
    }
    stream.count = count;
  };
  function readTables(data, at, body, id, begins) {
    if (begins) { const from = body + 1 + data[body]; table = from < at + PACKET && data[from] === (id ? 2 : 0) ? { id, bytes: Buffer.from(data.subarray(from, at + PACKET)) } : null; }
    else if (table?.id === id) table.bytes = Buffer.concat([table.bytes, data.subarray(body, at + PACKET)]);
    if (table?.id !== id || table.bytes.length < 3) return;
    const length = 3 + ((table.bytes[1] & 0x0f) << 8 | table.bytes[2]);
    if (table.bytes.length < length) return;
    // Without the sum at its end.
    const bytes = table.bytes.subarray(0, length - 4);
    table = null;
    if (bytes.equals(id ? contents : programmes)) return;
    if (!id) {
      programmes = bytes;
      for (let i = 8; i + 4 <= bytes.length; i += 4) if (bytes.readUInt16BE(i)) { tablesId = bytes.readUInt16BE(i + 2) & 0x1fff; return; }
      return;
    }
    const all = [];
    for (let i = 12 + (bytes.readUInt16BE(10) & 0x0fff), next; i + 5 <= bytes.length; i = next) {
      const type = bytes[i], signs = [];
      next = i + 5 + (bytes.readUInt16BE(i + 3) & 0x0fff);
      for (let k = i + 5; k + 2 <= next; k += 2 + bytes[k + 1]) signs.push(bytes[k] === 5 && /^(?:AC-3|EAC3)/.test(bytes.toString("latin1", k + 2, k + 6)) ? 0x6a : bytes[k]);
      const special = type === 6;
      all.push({ id: bytes.readUInt16BE(i + 1) & 0x1fff, type, sound: SOUNDS.has(type) || special && signs.some((sign) => SOUND_SIGNS.has(sign)), dolby: DOLBY.has(type) || special && signs.some((sign) => DOLBY_SIGNS.has(sign)), entry: bytes.subarray(i, next) });
    }
    const picture = all.find(({ type }) => FOR_BROWSERS.has(type)) ?? all.find(({ type }) => PICTURES.has(type)), chosen = [...picture ? [picture] : [], ...all.filter(({ sound }) => sound)];
    if (!chosen.length) return;
    contents = bytes;
    const before = streams, waited = early;
    streams = new Map(chosen.map((stream, index) => {
      const out = FIRST_ID + index, entry = Buffer.from(stream.entry);
      entry.writeUInt16BE(0xe000 | out, 1);
      // What is known of a stream stays: its times, and the piece that is under way.
      return [stream.id, Object.assign(before?.get(stream.id) ?? {}, { ...stream, entry, out, lead: !index })];
    }));
    tables = Buffer.concat([PROGRAMMES, tablePackets(TABLES_ID, 2, Buffer.concat([Buffer.from([0xe0 | FIRST_ID >> 8, FIRST_ID & 0xff, 0xf0, 0]), ...known().map(({ entry }) => entry)]))]);
    early = [];
    for (const [bytes, from] of waited) take(bytes, from);
  }

  const flush = () => { if (pending.length) { const bytes = Buffer.concat(pending); pending = []; write(bytes); } };
  return {
    /** Where a player can join: the byte of the stream that comes out, the second that a player shows there, and which second of the recording (its `place`) that is. */
    marks,
    /** How far a player can show it. */
    get shown() { return origin ? playerSecond(end) : 0; },
    /** The second of the newest picture that was passed on, before there is one that has come; whether there was one to begin with, and the number of its kind in the tables. */
    get reached() { return origin ? reached : here; },
    get begun() { return !!origin; },
    get picture() { const lead = known()[0]; return lead && !lead.sound ? lead.type : null; },
    push(chunk) {
      if (over) return;
      const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      let at = 0;
      while (at + PACKET <= data.length) {
        if (!inStep) {
          // Three marks in a row at the distance of a packet: this is where one begins.
          while (at + 2 * PACKET < data.length && !(data[at] === 0x47 && data[at + PACKET] === 0x47 && data[at + 2 * PACKET] === 0x47)) at++;
          if (at + 2 * PACKET >= data.length) break;
          inStep = true;
        }
        if (data[at] === 0x47) { take(data, at); at += PACKET; continue; }
        // Some bytes are missing here.
        inStep = false;
        for (const { open } of known()) if (open) open.damaged = true;
      }
      rest = Buffer.from(data.subarray(at));
      if (!streams && (untold += chunk.length) > NO_TABLES) throw unreadable();
      flush();
    },
    /**
     * Another answer of the provider follows, which begins at about this second and may repeat some of what is there. With
     * `anew` its times have nothing to do with those before. As long as there is no picture to begin with, it takes the
     * place of the one before.
     */
    join({ second, anew = false } = {}) {
      rest = NOTHING; inStep = false; table = null; early = []; untold = 0;
      for (const stream of known()) { stream.open = null; stream.seen = undefined; }
      joining = origin && !anew ? { second, other: false, repeats: false } : null;
      if (joining) return;
      if (origin) { while (waiting.length) release(); seek = (reached + NEW) * HZ; flush(); }
      for (const stream of known()) stream.last = undefined;
      newest = null; finders = null; shift = null;
    },
    /** Begins with the best that has come, if there is anything to begin with. When an answer has brought nothing new, what is there is not shown again. */
    settle() {
      const best = finders?.find(({ first }) => first);
      if (best && !(origin && here <= reached + NEW)) { begin(best); flush(); }
      return !!origin;
    },
    /** Nothing more follows. */
    end() {
      if (over) return;
      for (const stream of known()) close(stream);
      while (waiting.length) release();
      flush(); over = true;
    },
  };
}
