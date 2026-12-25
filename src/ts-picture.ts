/*
 * What kind of picture a stream sends, and whether a browser can begin with it.
 *
 * The player engine passes over what it has no name for. Of a channel with an MPEG-2 picture, as many of
 * those in standard definition have, it plays the sound, and nothing says why the screen stays dark. The
 * tables at the start of a transport stream name the kind, so they are read here as the stream passes.
 *
 * With H.264 there is another trouble. Chrome and its relatives, the browser in a Tesla among them, begin with
 * one sort of full picture only, the one after which nothing looks back beyond it. Many broadcasters send that
 * sort never, or once in a blue moon: theirs are full pictures too, but some behind them still refer to what
 * came before. Television sets do not mind. The engine would wait for the right sort for as long as the channel
 * is on. Other browsers also begin where the broadcaster marks a place for it; that is left to the engine.
 */

const PACKET = 188;
/** Kinds of picture by their number in the table. */
const KINDS: Record<number, string> = { 0x01: 'MPEG-1', 0x02: 'MPEG-2', 0x10: 'MPEG-4', 0x1b: 'H.264', 0x24: 'HEVC', 0x33: 'VVC', 0x42: 'AVS', 0xd2: 'AVS2', 0xd4: 'AVS3', 0xea: 'VC-1' };
/** The kinds the engine reads. Whether the browser can show them the engine finds out by itself. */
export const ENGINE_READS = ['H.264', 'HEVC'];
/** Said in place of a kind: there is no picture that a browser can begin with. */
export const NO_BEGINNING = 'no beginning';
/** The tables come at the start of a segment, and every fraction of a second in a stream without an end. */
const LOOK_AT_MOST = 1024 * 1024;
/** Seconds of picture in which one to begin with has come, where there are any: they are ten seconds apart at the most. */
const PATIENCE = 10.5;
/** So many full pictures of the other sort, over so many seconds, say it sooner. */
const OTHERS = 3, OTHERS_SECONDS = 4;
/** Pictures further apart than this do not follow each other: something was left out, or the clock was set anew. */
const APART = 5;
/** What follows a mark, whatever its importance: a full picture that nothing looks past, or the header that goes before full pictures of both sorts. */
const what = (mark: number) => mark & 0x9f, BEGINS = 5, HEADER = 7;

export type PictureNews = {
  /** The kind of the picture; null when there is none or it cannot be told, undefined as long as more is needed. */
  kind?: string | null;
  /** Of an H.264 picture: whether one came that a browser can begin with. False when it is not worth waiting for. */
  begins?: boolean;
  /** There is nothing more to learn. */
  settled: boolean;
};

/** The same question as in Mediabunny, which decides for the engine what this browser can begin with. */
const chromium = () => typeof navigator !== 'undefined' && (!!navigator.vendor?.includes('Google Inc') || /Chrome/.test(navigator.userAgent));

/**
 * Reads the pictures of one stream. Each answer it comes in gets a `reader`, to be given the bytes as they come; what
 * is known by then is returned. A stream that is known to start with a full picture needs no `patience`.
 */
export function pictureLook(patience = PATIENCE) {
  const news: PictureNews = { settled: false }, looks = chromium();
  let seen = 0, tables = -1, pictures = -1, first: number | null = null, last = 0;
  /** The full pictures of the other sort: how many, and when the first of them was to be shown. */
  let others = 0, since = 0;
  /** The table that begins in this packet, from its header on; null when it does not end in it. */
  const table = (packet: Uint8Array) => {
    const start = payload(packet) + 1 + packet[payload(packet)];
    const end = start + 3 + ((packet[start + 1] & 0x0f) << 8 | packet[start + 2]) - 4;
    return end <= PACKET ? packet.subarray(start, end) : null;
  };
  const readTable = (packet: Uint8Array, id: number) => {
    const found = table(packet);
    if (!found) { news.kind = null; return; }
    if (id === 0) {
      for (let i = 8; tables < 0 && i + 4 <= found.length; i += 4) if (found[i] || found[i + 1]) tables = (found[i + 2] & 0x1f) << 8 | found[i + 3];
      return;
    }
    const streams: { kind: string; id: number }[] = [];
    for (let i = 12 + ((found[10] & 0x0f) << 8 | found[11]); i + 5 <= found.length; i += 5 + ((found[i + 3] & 0x0f) << 8 | found[i + 4]))
      if (KINDS[found[i]]) streams.push({ kind: KINDS[found[i]], id: (found[i + 1] & 0x1f) << 8 | found[i + 2] });
    const chosen = streams.find(({ kind }) => ENGINE_READS.includes(kind)) ?? streams[0];
    news.kind = chosen?.kind ?? null;
    pictures = chosen?.id ?? -1;
  };
  /** A picture begins, to be shown at `time`. */
  const picture = (time: number) => {
    if (first === null || Math.abs(time - last) > APART) { first = time; others = 0; }
    else if (time - first >= patience || others >= OTHERS && time - since >= OTHERS_SECONDS) news.begins = false;
    last = time;
  };
  return {
    reader() {
      let rest = new Uint8Array(0), zeros = 0, marked = false;
      const read = (packet: Uint8Array) => {
        let at = payload(packet);
        if (packet[1] & 0x40) {
          if (packet[at] || packet[at + 1] || packet[at + 2] !== 1) return;
          if (packet[at + 7] & 0x80) picture(((packet[at + 9] >> 1 & 7) * 2 ** 30 + (packet[at + 10] << 22 | packet[at + 11] >> 1 << 15 | packet[at + 12] << 7 | packet[at + 13] >> 1)) / 90000);
          at += 9 + packet[at + 8]; zeros = 0; marked = false;
        }
        // The parts of a picture are set apart by 0 0 1. The byte after that says what follows.
        for (; at < PACKET && news.begins === undefined; at++) {
          const byte = packet[at];
          if (marked && what(byte) === BEGINS) news.begins = true;
          if (marked && what(byte) === HEADER && !others++) since = last;
          marked = byte === 1 && zeros >= 2;
          zeros = byte ? 0 : zeros + 1;
        }
      };
      return (bytes: Uint8Array): Readonly<PictureNews> => {
        if (news.settled) return news;
        seen += bytes.length;
        let data = bytes, at = 0;
        if (rest.length) { data = new Uint8Array(rest.length + bytes.length); data.set(rest); data.set(bytes, rest.length); }
        for (; at + PACKET <= data.length && !news.settled; at += PACKET) {
          const packet = data.subarray(at, at + PACKET), id = (packet[1] & 0x1f) << 8 | packet[2];
          if (packet[0] !== 0x47) { news.kind ??= null; news.settled = true; }
          else if (news.kind !== undefined) { if (id === pictures) read(packet); }
          else if (packet[1] & 0x40 && (id === 0 || id === tables)) readTable(packet, id);
          if (news.kind !== undefined) news.settled ||= !looks || news.kind !== 'H.264' || news.begins !== undefined;
        }
        rest = data.slice(at);
        if (news.kind === undefined && seen > LOOK_AT_MOST) { news.kind = null; news.settled = true; }
        return news;
      };
    },
  };
}
/** Where in a packet its content begins; its end when it has none. */
function payload(packet: Uint8Array) {
  const control = packet[3] >> 4 & 3;
  return control & 1 ? 4 + (control & 2 ? 1 + packet[4] : 0) : PACKET;
}
