// The order in which the first segment of a live channel is sent.
//
// A player shows nothing until it has the first picture and the first piece of sound, and it knows
// that either is complete only when the next one begins. In a broadcast the sound of a moment is
// sent up to a second after its picture, so between the two lie some hundred kilobytes of later
// pictures: 0.3 to 1 s of a mobile connection. This server has them in a moment. It sends the first
// picture, the sound of the first second, and then everything else.
//
// Only the order changes, and only between picture and sound: every packet is sent once and
// unchanged, and those of one kind stay in their order, which is all a transport stream promises.
// From LEAD_LIMIT on every byte is where it was. Anything not recognised is passed on as it came.

const PACKET = 188;
/** The most held back. Beyond this many bytes the order is the provider's. */
export const LEAD_LIMIT = 2 * 1024 * 1024;
const SOUND_SECONDS = 1;
const PICTURE_TYPES = new Set([0x02, 0x1b, 0x24]), SOUND_TYPES = new Set([0x03, 0x04, 0x0f, 0x11, 0x81, 0x87]);

/** The table that begins in this packet, without its header and checksum; null when it does not end in it. */
function table(packet, payload) {
  const start = payload + 1 + packet[payload], length = ((packet[start + 1] & 0x0f) << 8) | packet[start + 2];
  return start + 3 + length <= PACKET ? packet.subarray(start + 8, start + 3 + length - 4) : null;
}
/** When the picture or sound that begins in this packet is due, in seconds; null when it does not say. */
function dueTime(packet, payload) {
  if (payload + 14 > PACKET || packet.readUIntBE(payload, 3) !== 1 || !(packet[payload + 7] & 0x80)) return null;
  const at = payload + 9;
  return ((packet[at] & 0x0e) * 2 ** 29 + ((packet.readUInt16BE(at + 1) & 0xfffe) << 14 >>> 0) + (packet.readUInt16BE(at + 3) >> 1)) / 90000;
}

/** Give it the segment's bytes as they come; it returns the pieces to send now. */
export function firstPictureAndSound() {
  let rest = Buffer.alloc(0), held = [], size = 0, tables = -1, picture = null;
  const sounds = new Map();
  const order = {
    /** False once everything is passed on as it comes. */
    holding: true,
    push(chunk) {
      if (!order.holding) return [chunk];
      const data = rest.length ? Buffer.concat([rest, chunk]) : chunk, out = [];
      let at = 0, from = 0, now = true;
      rest = Buffer.alloc(0);
      const cut = () => { if (at > from) (now ? out : held).push(data.subarray(from, at)); from = at; };
      for (; at + PACKET <= data.length; at += PACKET) {
        const first = data[at] === 0x47 && (size += PACKET) <= LEAD_LIMIT ? leads(data.subarray(at, at + PACKET)) : null;
        if (first === null) break;
        if (first !== now) { cut(); now = first; }
        if (picture?.begun > 1 && sounds.size && [...sounds.values()].every((sound) => sound.enough)) { at += PACKET; cut(); return [...out, ...order.end(), data.subarray(at)].filter((piece) => piece.length); }
      }
      cut();
      rest = data.subarray(at);
      // Stopped before the end: something unknown, or more than is worth holding.
      if (rest.length >= PACKET) return [...out, ...order.end()];
      return out;
    },
    /** What is still held, in its own order. */
    end() {
      const pieces = rest.length && order.holding ? [...held, rest] : held;
      order.holding = false; held = []; rest = Buffer.alloc(0);
      return pieces;
    },
  };
  /** Whether this packet goes first; null when the stream is not one to rearrange. */
  function leads(packet) {
    const pid = ((packet[1] & 0x1f) << 8) | packet[2], begins = !!(packet[1] & 0x40), control = (packet[3] >> 4) & 3;
    const payload = control & 1 ? 4 + (control & 2 ? 1 + packet[4] : 0) : PACKET;
    if (payload > PACKET - 14 && begins) return null;
    if (pid === 0 && begins) {
      const programs = table(packet, payload);
      for (let i = 0; tables < 0 && programs && i + 4 <= programs.length; i += 4) if (programs.readUInt16BE(i)) tables = programs.readUInt16BE(i + 2) & 0x1fff;
      return tables < 0 ? null : true;
    }
    if (pid === tables && begins && !picture) {
      const streams = table(packet, payload);
      if (!streams || streams.length < 4) return null;
      for (let i = 4 + (streams.readUInt16BE(2) & 0x0fff); i + 5 <= streams.length; i += 5 + (streams.readUInt16BE(i + 3) & 0x0fff)) {
        const id = streams.readUInt16BE(i + 1) & 0x1fff;
        if (PICTURE_TYPES.has(streams[i])) { if (picture) return null; picture = { id, begun: 0 }; }
        else if (SOUND_TYPES.has(streams[i])) sounds.set(id, { from: null, enough: false });
      }
      return picture && sounds.size ? true : null;
    }
    if (!picture) return true;
    if (pid === picture.id) {
      // Up to where the second picture begins, which ends the first.
      const wanted = picture.begun < 2;
      if (begins) picture.begun++;
      return wanted;
    }
    const sound = sounds.get(pid);
    if (!sound) return !held.length;
    const wanted = !sound.enough;
    if (begins && wanted) {
      const due = dueTime(packet, payload);
      if (due === null) return null;
      sound.from ??= due;
      if (due >= sound.from + SOUND_SECONDS || due < sound.from - 1) sound.enough = true;
    }
    return wanted;
  }
  return order;
}
