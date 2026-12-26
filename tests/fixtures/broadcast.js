// A stand-in broadcast in a transport stream, of which every picture and every sound can be told apart, and a
// reader that says what a stream holds. Neither needs FFmpeg.

export const PACKET = 188, HZ = 90000, WRAP = 2 ** 33;
export const H264 = 0x1b, HEVC = 0x24, AAC = 0x0f, AC3 = 0x81;

const crc = (bytes) => {
  let sum = -1;
  for (const byte of bytes) { sum ^= byte << 24; for (let i = 0; i < 8; i++) sum = sum < 0 ? sum << 1 ^ 0x04c11db7 : sum << 1; }
  return sum;
};
function section(kind, content) {
  const size = content.length + 9, body = Buffer.concat([Buffer.from([kind, 0xb0 | size >> 8, size & 0xff, 0, 1, 0xc1, 0, 0]), content, Buffer.alloc(4)]);
  body.writeInt32BE(crc(body.subarray(0, -4)), body.length - 4);
  return Buffer.concat([Buffer.from([0]), body]);
}
function writeTime(out, at, mark, time) {
  const t = ((Math.round(time) % WRAP) + WRAP) % WRAP;
  out[at] = mark | Math.floor(t / 2 ** 30) << 1 | 1; out[at + 1] = t >>> 22 & 0xff; out[at + 2] = t >>> 14 & 0xfe | 1; out[at + 3] = t >>> 7 & 0xff; out[at + 4] = t << 1 & 0xfe | 1;
}
const readTime = (b, at) => (b[at] & 0x0e) * 2 ** 29 + (b[at + 1] << 22 | (b[at + 2] & 0xfe) << 14 | b[at + 3] << 7 | b[at + 4] >> 1);

/**
 * `seconds` of a channel: `fps` pictures a second of `size` packets each, a full one every `every` seconds, and ten
 * sounds a second, each sent `late` seconds after its picture. Its clock begins at `clock` seconds and is set back to
 * `turnTo` at the second `turnAt`. `open`: full pictures that a browser cannot begin with. `streams` are the numbers
 * and the kinds of picture and sounds; `more` is said of them in the tables. Answers with the bytes, and with where
 * the picture of a second begins.
 */
export function broadcast({ seconds = 20, fps = 5, every = 2, size = 4, late = 0.4, clock = 1000, turnAt = Infinity, turnTo = 5, open = false, first = 0,
  tables = 0x30, streams = [[H264, 0x31], [AAC, 0x32]], others = [], more = {} } = {}) {
  const out = [], counts = new Map(), at = [], [[kind, picture], ...sounds] = streams;
  let length = 0;
  const packet = (id, { begins = false, body = Buffer.alloc(0), clock: time } = {}) => {
    const one = Buffer.alloc(PACKET, 0x55), count = counts.get(id) ?? 0;
    counts.set(id, count + 1 & 15);
    one.set([0x47, (begins ? 0x40 : 0) | id >> 8, id & 0xff, 0x10 | count]);
    let from = 4;
    if (time !== undefined) {
      const t = ((Math.round(time) % WRAP) + WRAP) % WRAP;
      one[3] |= 0x20; one.set([7, 0x10], 4); one.writeUInt32BE(Math.floor(t / 2), 6); one[10] = t % 2 << 7 | 0x7e; one[11] = 0; from = 12;
    }
    body.copy(one, from); out.push(one); length += PACKET;
  };
  const table = (id, body) => packet(id, { begins: true, body: Buffer.concat([body, Buffer.alloc(PACKET - 4 - body.length, 0xff)]) });
  const said = [...streams, ...others].map(([type, id]) => { const text = more[id] ?? Buffer.alloc(0); return Buffer.concat([Buffer.from([type, 0xe0 | id >> 8, id & 0xff, 0xf0, text.length]), text]); });
  const tell = () => {
    table(0, section(0, Buffer.from([0, 7, 0xe0 | tables >> 8, tables & 0xff])));
    table(tables, section(2, Buffer.concat([Buffer.from([0xe0 | picture >> 8, picture & 0xff, 0xf0, 0]), ...said])));
  };
  const timeAt = (second) => (second < turnAt ? clock + second : turnTo + second - turnAt) * HZ;
  /** A piece begins with its times and holds its number, behind what says what sort of picture it is. */
  const piece = (id, mark, number, shown, sent, content, packets) => {
    const body = Buffer.alloc(19 + content.length + 4);
    body.set([0, 0, 1, mark, 0, 0, 0x80, 0xc0, 10]); writeTime(body, 9, 0x30, shown); writeTime(body, 14, 0x10, sent);
    content.copy(body, 19); body.writeUInt32BE(number, 19 + content.length);
    if (mark < 0xe0) body.writeUInt16BE(packets * (PACKET - 4) - 6, 4);
    packet(id, { begins: true, body, clock: mark >= 0xe0 ? sent - 0.3 * HZ : undefined });
    for (let i = 1; i < packets; i++) packet(id);
  };
  const header = kind === HEVC ? [0, 0, 0, 1, 0x40, 1] : [0, 0, 0, 1, 0x67, 0x64], full = Buffer.from([...header, 0, 0, 1, ...(kind === HEVC ? [0x26, 1] : [open ? 0x41 : 0x65])]), other = Buffer.from([0, 0, 0, 1, ...(kind === HEVC ? [0x02, 1] : [0x41])]);
  for (let i = 0; i < seconds * fps; i++) {
    const second = i / fps, number = first + i;
    if (number % Math.round(every * fps) === 0 && i) tell();
    at.push(length);
    piece(picture, 0xe0, number, timeAt(second) + 0.2 * HZ, timeAt(second), number % Math.round(every * fps) ? other : full, size);
    for (let k = Math.round(i * 10 / fps); k < Math.round((i + 1) * 10 / fps); k++) {
      const heard = k / 10 - late;
      if (heard >= 0) for (const [index, [, id]] of sounds.entries()) piece(id, 0xc0 + index, Math.round(first * 10 / fps) + Math.round(heard * 10), timeAt(heard) + 0.2 * HZ, timeAt(heard), Buffer.alloc(0), 1);
    }
    for (const [, id] of others) piece(id, 0xbd, i, timeAt(second), timeAt(second), Buffer.alloc(0), 1);
  }
  const data = Buffer.concat(out);
  return { data, /** Where in the bytes the picture of a second begins. */ byteAt: (second) => at[Math.round(second * fps)] ?? data.length };
}

/** What a stream holds. Throws where a player would stumble: packets out of step or missing, tables that are wrong. */
export function read(bytes) {
  if (bytes.length % PACKET) throw new Error(`no whole packets: ${bytes.length}`);
  const counts = new Map(), pictures = [], sounds = [], tables = [];
  let map = null, streams = new Map();
  for (let at = 0; at < bytes.length; at += PACKET) {
    const one = bytes.subarray(at, at + PACKET), id = (one[1] & 0x1f) << 8 | one[2], count = one[3] & 15;
    if (one[0] !== 0x47) throw new Error(`out of step at ${at}`);
    if (counts.has(id) && count !== (counts.get(id) + 1 & 15)) throw new Error(`a packet of ${id} is missing at ${at}`);
    counts.set(id, count);
    const from = 4 + (one[3] & 0x20 ? 1 + one[4] : 0);
    if (id === 0 || id === map) {
      const body = one.subarray(from + 1), size = 3 + ((body[1] & 0x0f) << 8 | body[2]);
      if (crc(body.subarray(0, size)) !== 0) throw new Error(`the sum of a table at ${at} is wrong`);
      if (!id) { map = (body[10] & 0x1f) << 8 | body[11]; tables.push(at); continue; }
      streams = new Map();
      for (let i = 12 + ((body[10] & 0x0f) << 8 | body[11]); i < size - 4; i += 5 + ((body[i + 3] & 0x0f) << 8 | body[i + 4])) streams.set((body[i + 1] & 0x1f) << 8 | body[i + 2], body[i]);
      continue;
    }
    if (!streams.has(id)) throw new Error(`${id} is in no table, at ${at}`);
    if (!(one[1] & 0x40)) continue;
    const body = one.subarray(from), time = readTime(body, 9) / HZ, sent = readTime(body, 14) / HZ, clock = one[3] & 0x20 && one[5] & 0x10 ? (one.readUInt32BE(6) * 2 + (one[10] >> 7)) / HZ : undefined;
    if (body[3] < 0xe0) { sounds.push({ at, id, number: body.readUInt32BE(19), time, sent }); continue; }
    // Behind the header is what the picture is.
    const kind = streams.get(id), start = body.indexOf(Buffer.from([0, 0, 1]), 23), header = kind === HEVC ? body[23] === 0x40 : body[23] === 0x67, sort = header ? body[start + 3] : body[23], end = (header ? start + 3 : 23) + (kind === HEVC ? 2 : 1);
    pictures.push({ at, id, number: body.readUInt32BE(end), full: header, idr: kind === HEVC ? sort === 0x26 : sort === 0x65, time, sent, clock });
  }
  return { pictures, sounds, tables, streams };
}
/** Whether numbers follow each other without one missing or there twice. */
export const inOrder = (pieces) => pieces.every(({ number }, i) => !i || number === pieces[i - 1].number + 1);
