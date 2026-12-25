// Transport streams made up packet by packet: the tables at the start, and pictures that hold no more than their parts' numbers.
/** A packet of `id`: `begins` with a table or a piece of picture, after `filler` bytes of its own. */
export function packet(id, content, { begins = true, filler = 0 } = {}) {
  const out = Buffer.alloc(188, 0xff);
  out[0] = 0x47; out.writeUInt16BE((begins ? 0x4000 : 0) | id, 1); out[3] = filler ? 0x30 : 0x10;
  let at = 4;
  if (filler) { out[4] = filler - 1; at += filler; }
  if (begins && content) out[at++] = 0;
  if (content) Buffer.from(content).copy(out, at);
  return out;
}
/** A table: its header, `rest` and a checksum. */
export const table = (number, rest) => [number, 0xb0, rest.length + 9, 0, 1, 0xc1, 0, 0, ...rest, 0, 0, 0, 0];
export const programs = (...ids) => packet(0, table(0, ids.flatMap(([program, id]) => [program >> 8, program & 255, 0xe0 | id >> 8, id & 255])));
/** `streams`: the number of each stream's kind, with the length of what is said about it. */
export const contents = (id, streams, about = 0, options) => packet(id, table(2, [0xe1, 0, 0xf0, about, ...Array(about).fill(9), ...streams.flatMap(([kind, says = 0], i) => [kind, 0xe1, i + 1, 0xf0, says, ...Array(says).fill(5)])]), options);
export const PICTURE = packet(0x101, [1, 2, 3]), stream = (...packets) => Buffer.concat(packets);

// Parts of a picture by their number: 9 a separator, 7 and 8 the headers of a full picture, 6 a remark, 5 a full picture that nothing looks past, 1 any other.
export const TABLES = stream(programs([1, 0x1000]), contents(0x1000, [[0x1b], [0x0f]])), FULL = [9, 7, 8, 6, 1], TRUE = [9, 7, 8, 6, 5], OTHER = [9, 1];
/** A picture to be shown at `seconds`, its parts `long` bytes each, in as many packets as that takes. */
export function shown(seconds, parts, { long = 20, id = 0x101 } = {}) {
  const time = Math.round(seconds * 90000), high = Math.floor(time / 2 ** 30), low = time % 2 ** 30;
  const bytes = [0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5, 0x21 | high << 1, low >> 22 & 255, low >> 14 & 254 | 1, low >> 7 & 255, low << 1 & 254 | 1, ...parts.flatMap((part) => [0, 0, 0, 1, 0x60 | part, ...Array(long).fill(0xaa)])];
  const out = [];
  for (let at = 0; at < bytes.length; at += 184) {
    const piece = bytes.slice(at, at + 184), packet = Buffer.alloc(188, 0xff), spare = 184 - piece.length;
    packet[0] = 0x47; packet.writeUInt16BE((at ? 0 : 0x4000) | id, 1); packet[3] = spare ? 0x30 : 0x10;
    if (spare) { packet[4] = spare - 1; if (spare > 1) packet[5] = 0; }
    Buffer.from(piece).copy(packet, 4 + spare); out.push(packet);
  }
  return Buffer.concat(out);
}
