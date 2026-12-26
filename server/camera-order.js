/*
 * Cameras send their pictures in the order they are shown, but few say so in the H.264 header. A device's decoder and
 * the player's reader then each hold back as many pictures as the header's level has room for: up to 16, which is
 * seconds at a camera's five or ten a second, and every picture is shown too late or not at all. This writes into the
 * header that nothing has to be put in order. The pictures themselves stay as they are.
 *
 * The header has to keep its length inside MPEG-TS. The place comes from its clock rate, which nobody needs beside the
 * stream's own times; FFmpeg writes one where there is none (CAMERA_HEADER in transcoder.js).
 */
const PACKET = 188;

function reader(bytes) {
  let at = 0;
  const bit = () => { if (at >= bytes.length * 8) throw new RangeError("The header ends early."); return bytes[at >> 3] >> (7 - at++ % 8) & 1; };
  const bits = (count) => { let value = 0; while (count--) value = value * 2 + bit(); return value; };
  const golomb = () => { let zeros = 0; while (!bit()) if (++zeros > 31) throw new RangeError("Not a number."); return 2 ** zeros - 1 + bits(zeros); };
  return { bit, bits, golomb, get at() { return at; } };
}
const golombOf = (value) => { const digits = (value + 1).toString(2); return "0".repeat(digits.length - 1) + digits; };
const DETAILED = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

/** The same header, saying that its pictures come in order; null when it says something about that already, or is not understood. */
export function inOrder(header) {
  // A 3 after two zeros is only there so that nothing looks like the start of a unit.
  const bytes = [];
  let zeros = 0;
  for (const byte of header) { if (zeros >= 2 && byte === 3) { zeros = 0; continue; } bytes.push(byte); zeros = byte ? 0 : zeros + 1; }
  try {
    const read = reader(bytes);
    read.bits(8);
    const profile = read.bits(8);
    read.bits(16); read.golomb();
    if (DETAILED.includes(profile)) {
      if (read.golomb() === 3) read.bit();
      read.golomb(); read.golomb(); read.bit();
      if (read.bit()) return null; // Its own scaling lists: no camera's.
    }
    read.golomb();
    const order = read.golomb();
    if (order === 0) read.golomb();
    else if (order === 1) { read.bit(); read.golomb(); read.golomb(); for (let left = read.golomb(); left > 0; left--) read.golomb(); }
    const references = read.golomb();
    read.bit(); read.golomb(); read.golomb();
    if (!read.bit()) read.bit();
    read.bit();
    if (read.bit()) for (let side = 0; side < 4; side++) read.golomb();
    if (!read.bit()) return null; // Nothing about how it is shown: no place either.
    if (read.bit() && read.bits(8) === 255) read.bits(32);
    if (read.bit()) read.bit();
    if (read.bit()) { read.bits(4); if (read.bit()) read.bits(24); }
    if (read.bit()) { read.golomb(); read.golomb(); }
    const clock = read.at;
    if (!read.bit()) return null;
    read.bits(65);
    const after = read.at;
    const buffer = () => {
      let left = read.golomb() + 1;
      for (read.bits(8); left > 0; left--) { read.golomb(); read.golomb(); read.bit(); }
      read.bits(20);
      return true;
    };
    const first = read.bit() && buffer(), second = read.bit() && buffer();
    if (first || second) read.bit();
    read.bit();
    const restriction = read.at;
    if (read.bit()) return null;
    const all = bytes.map((byte) => byte.toString(2).padStart(8, "0")).join("");
    let said = `${all.slice(0, clock)}0${all.slice(after, restriction)}1` + "1" + golombOf(0) + golombOf(0) + golombOf(15) + golombOf(15) + golombOf(0) + golombOf(references) + "1";
    said = said.padEnd(Math.ceil(said.length / 8) * 8, "0");
    const out = [];
    zeros = 0;
    for (let at = 0; at < said.length; at += 8) {
      const byte = parseInt(said.slice(at, at + 8), 2);
      if (zeros >= 2 && byte <= 3) { out.push(3); zeros = 0; }
      out.push(byte); zeros = byte ? 0 : zeros + 1;
    }
    return Buffer.from(out);
  } catch { return null; }
}

/** Corrects the headers in one packet. One that goes on in the next packet stays as it is. */
function correct(packet) {
  const START = Buffer.from([0, 0, 1]);
  for (let start = packet.indexOf(START, 4); start >= 0;) {
    const next = packet.indexOf(START, start + 3);
    if (next < 0) return;
    if ((packet[start + 3] & 31) === 7) {
      let end = next;
      while (packet[end - 1] === 0) end--;
      const header = inOrder(packet.subarray(start + 3, end)), spare = header ? end - start - 3 - header.length : -1;
      // What is left over goes before it, where zeros mean nothing.
      if (spare >= 0) { packet.fill(0, start, start + spare); START.copy(packet, start + spare); header.copy(packet, start + spare + 3); }
    }
    start = next;
  }
}

/** Takes MPEG-TS as it comes and gives it back in whole packets, corrected. */
export function createOrderWriter() {
  let rest = Buffer.alloc(0);
  return (chunk) => {
    const all = rest.length ? Buffer.concat([rest, chunk]) : chunk, whole = all.length - all.length % PACKET;
    // Only where a unit of a stream begins, which is where FFmpeg writes the header.
    for (let at = 0; at < whole; at += PACKET) if (all[at] === 0x47 && all[at + 1] & 0x40) correct(all.subarray(at, at + PACKET));
    rest = Buffer.from(all.subarray(whole));
    return all.subarray(0, whole);
  };
}
