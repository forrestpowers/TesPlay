/*
 * What kind of picture a channel sends.
 *
 * The player engine passes over what it has no name for. Of a channel with an MPEG-2 picture, as many of
 * those in standard definition have, it plays the sound, and nothing says why the screen stays dark. The
 * tables at the start of a transport stream name the kind, so they are read here as the stream passes.
 */

const PACKET = 188;
/** Kinds of picture by their number in the table. */
const KINDS: Record<number, string> = { 0x01: 'MPEG-1', 0x02: 'MPEG-2', 0x10: 'MPEG-4', 0x1b: 'H.264', 0x24: 'HEVC', 0x33: 'VVC', 0x42: 'AVS', 0xd2: 'AVS2', 0xd4: 'AVS3', 0xea: 'VC-1' };
/** The kinds the engine reads. Whether the browser can show them the engine finds out by itself. */
export const ENGINE_READS = ['H.264', 'HEVC'];
/** The tables come at the start of a segment, and every fraction of a second in a stream without an end. */
const LOOK_AT_MOST = 1024 * 1024;

/**
 * Give it the bytes of a transport stream as they come. It returns the kind of the picture once that is known, null
 * when there is none or it cannot be told, and undefined as long as more is needed.
 */
export function pictureKind() {
  let rest = new Uint8Array(0), seen = 0, tables = -1;
  /** The table that begins in this packet, from its header on; null when it does not end in it. */
  const table = (packet: Uint8Array) => {
    const control = (packet[3] >> 4) & 3, payload = control & 1 ? 4 + (control & 2 ? 1 + packet[4] : 0) : PACKET, start = payload + 1 + packet[payload];
    const end = start + 3 + ((packet[start + 1] & 0x0f) << 8 | packet[start + 2]) - 4;
    return end <= PACKET ? packet.subarray(start, end) : null;
  };
  return (bytes: Uint8Array): string | null | undefined => {
    seen += bytes.length;
    let data = bytes, at = 0;
    if (rest.length) { data = new Uint8Array(rest.length + bytes.length); data.set(rest); data.set(bytes, rest.length); }
    for (; at + PACKET <= data.length; at += PACKET) {
      const packet = data.subarray(at, at + PACKET);
      if (packet[0] !== 0x47) return null;
      const id = (packet[1] & 0x1f) << 8 | packet[2];
      if (!(packet[1] & 0x40) || id !== 0 && id !== tables) continue;
      const found = table(packet);
      if (!found) return null;
      if (id === 0) {
        for (let i = 8; tables < 0 && i + 4 <= found.length; i += 4) if (found[i] || found[i + 1]) tables = (found[i + 2] & 0x1f) << 8 | found[i + 3];
        continue;
      }
      const kinds: string[] = [];
      for (let i = 12 + ((found[10] & 0x0f) << 8 | found[11]); i + 5 <= found.length; i += 5 + ((found[i + 3] & 0x0f) << 8 | found[i + 4])) if (KINDS[found[i]]) kinds.push(KINDS[found[i]]);
      return kinds.find(kind => ENGINE_READS.includes(kind)) ?? kinds[0] ?? null;
    }
    rest = data.slice(at);
    return seen > LOOK_AT_MOST ? null : undefined;
  };
}
