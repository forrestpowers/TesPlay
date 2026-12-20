/**
 * TesPlay patch: CEA-608 closed captions (CC1 to CC4).
 *
 * North American broadcasts carry captions inside the video itself. Every coded
 * picture has an ATSC A/53 "cc_data" block in an H.264 or HEVC SEI message,
 * holding one byte pair per caption field. This module finds those blocks in
 * encoded video packets, puts them back in presentation order, and decodes the
 * line-21 protocol (pop-on, roll-up and paint-on captions on four channels)
 * into ordinary subtitle cues.
 */
import type { PlayerSubtitleCue, SubtitleTrack } from '@canvas-stream-player/contracts';

export const CAPTION_ROWS = 15;
export const CAPTION_COLUMNS = 32;
/** A caption left on screen is erased this long after its channel falls silent. */
const HOLD_SECONDS = 16;
const MAX_PENDING_PICTURES = 240;
const MAX_CUES = 64;

export interface CaptionPacketFormat {
  readonly codec: 'avc' | 'hevc';
  /** Bytes in each NAL length prefix; 0 means Annex B start codes. */
  readonly lengthSize: number;
}

export interface CaptionDecoderConfig {
  readonly codec: string;
  readonly description?: AllowSharedBufferSource | undefined;
}

/** How to walk the NAL units of this track's packets, or null when it cannot carry captions. */
export function captionPacketFormat(config: CaptionDecoderConfig): CaptionPacketFormat | null {
  const codec = /^avc[13]/u.test(config.codec)
    ? 'avc'
    : /^(?:hvc1|hev1)/u.test(config.codec)
      ? 'hevc'
      : null;
  if (!codec) return null;
  const description = config.description;
  if (description === undefined) return { codec, lengthSize: 0 };
  const bytes = ArrayBuffer.isView(description)
    ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength)
    : new Uint8Array(description);
  const at = codec === 'avc' ? 4 : 21;
  if (bytes.length <= at) return null;
  return { codec, lengthSize: ((bytes[at] ?? 0) & 3) + 1 };
}

/** Index just past the next 00 00 01 start code, or -1. */
function startCode(data: Uint8Array, from: number): number {
  for (let at = data.indexOf(1, from + 2); at !== -1; at = data.indexOf(1, at + 1))
    if (data[at - 1] === 0 && data[at - 2] === 0) return at + 1;
  return -1;
}

/** NAL payload without its emulation-prevention bytes (00 00 03 -> 00 00). */
function rawPayload(data: Uint8Array, start: number, end: number): Uint8Array {
  let zeros = 0;
  let escaped = false;
  for (let index = start; index < end; index++) {
    const byte = data[index];
    if (zeros >= 2 && byte === 3) {
      escaped = true;
      break;
    }
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  if (!escaped) return data.subarray(start, end);
  const out = new Uint8Array(end - start);
  let length = 0;
  zeros = 0;
  for (let index = start; index < end; index++) {
    const byte = data[index] ?? 0;
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    out[length++] = byte;
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, length);
}

/** ITU-T T.35 user data registered by ATSC ("GA94", type 3): the cc_data block. */
function readA53(
  bytes: Uint8Array,
  at: number,
  size: number,
  found: number[] | null,
): number[] | null {
  if (
    size < 11 ||
    bytes[at] !== 0xb5 ||
    bytes[at + 1] !== 0x00 ||
    bytes[at + 2] !== 0x31 ||
    bytes[at + 3] !== 0x47 ||
    bytes[at + 4] !== 0x41 ||
    bytes[at + 5] !== 0x39 ||
    bytes[at + 6] !== 0x34 ||
    bytes[at + 7] !== 0x03
  )
    return found;
  const flags = bytes[at + 8] ?? 0;
  if ((flags & 0x40) === 0) return found;
  const count = flags & 0x1f;
  const end = at + size;
  let result = found;
  for (let index = 0, offset = at + 10; index < count && offset + 3 <= end; index++, offset += 3) {
    const head = bytes[offset] ?? 0;
    // cc_valid must be set; cc_type 0 and 1 are the two line-21 fields (2 and 3 are CEA-708).
    if ((head & 0x04) === 0 || (head & 0x03) > 1) continue;
    const first = bytes[offset + 1] ?? 0;
    const second = bytes[offset + 2] ?? 0;
    if ((first & 0x7f) === 0 && (second & 0x7f) === 0) continue;
    (result ??= []).push(head & 0x03, first, second);
  }
  return result;
}

function readSei(
  data: Uint8Array,
  start: number,
  end: number,
  found: number[] | null,
): number[] | null {
  const bytes = rawPayload(data, start, end);
  let result = found;
  let at = 0;
  while (at + 2 <= bytes.length) {
    let type = 0;
    while (bytes[at] === 0xff) {
      type += 255;
      at++;
    }
    type += bytes[at++] ?? 0;
    let size = 0;
    while (bytes[at] === 0xff) {
      size += 255;
      at++;
    }
    size += bytes[at++] ?? 0;
    if (at + size > bytes.length) break;
    if (type === 4) result = readA53(bytes, at, size, result);
    at += size;
  }
  return result;
}

/**
 * The line-21 byte pairs carried by one encoded video packet, flattened as
 * [field, first, second, ...] with field 0 or 1, or null when it has none.
 */
export function readCaptionData(data: Uint8Array, format: CaptionPacketFormat): number[] | null {
  const header = format.codec === 'avc' ? 1 : 2;
  let found: number[] | null = null;
  const visit = (start: number, end: number): void => {
    if (end - start <= header) return;
    const first = data[start] ?? 0;
    const sei = format.codec === 'avc' ? (first & 0x1f) === 6 : ((first >> 1) & 0x3f) === 39;
    if (sei) found = readSei(data, start + header, end, found);
  };
  if (format.lengthSize > 0) {
    let at = 0;
    while (at + format.lengthSize < data.length) {
      let size = 0;
      for (let index = 0; index < format.lengthSize; index++)
        size = size * 256 + (data[at + index] ?? 0);
      at += format.lengthSize;
      if (size <= 0 || at + size > data.length) break;
      visit(at, at + size);
      at += size;
    }
    return found;
  }
  let start = startCode(data, 0);
  while (start !== -1) {
    const next = startCode(data, start);
    visit(start, next === -1 ? data.length : next - 3);
    start = next;
  }
  return found;
}

const BASIC: Readonly<Record<number, string>> = {
  0x2a: 'á',
  0x5c: 'é',
  0x5e: 'í',
  0x5f: 'ó',
  0x60: 'ú',
  0x7b: 'ç',
  0x7c: '÷',
  0x7d: 'Ñ',
  0x7e: 'ñ',
  0x7f: '█',
};
// Index 9 is the transparent space.
const SPECIAL = '®°½¿™¢£♪à èâêîôû';
const EXTENDED_ONE = 'ÁÉÓÚÜü‘¡*\'—©℠•“”ÀÂÇÈÊËëÎÏïÔÙùÛ«»';
const EXTENDED_TWO = 'ÃãÍÌìÒòÕõ{}\\^_¦~ÄäÖöß¥¤│ÅåØø┌┐└┘';
// First row addressed by each preamble code 0x10..0x17; the code's 0x20 bit selects the next row.
const PREAMBLE_ROW = [11, 1, 3, 12, 14, 5, 7, 9] as const;

type CaptionMode = 'pop-on' | 'roll-up' | 'paint-on';
type CaptionMemory = string[][];

const emptyMemory = (): CaptionMemory => Array.from({ length: CAPTION_ROWS }, () => []);

function oddParity(byte: number): boolean {
  let value = byte ^ (byte >> 4);
  value ^= value >> 2;
  value ^= value >> 1;
  return (value & 1) === 1;
}

/** The rows that hold text, each keeping its indent on the 32-column grid, joined by newlines. */
function renderMemory(memory: CaptionMemory): string {
  const lines: string[] = [];
  for (const row of memory) {
    if (row.length === 0) continue;
    let line = '';
    for (let column = 0; column < row.length; column++) line += row[column] || ' ';
    line = line.trimEnd();
    if (line.trim() !== '') lines.push(line);
  }
  return lines.join('\n');
}

class CaptionService {
  mode: CaptionMode | null = null;
  /** The data channel is carrying its text service (T1 to T4), not captions. */
  textMode = false;
  rollRows = 2;
  shown = emptyMemory();
  hidden = emptyMemory();
  row = CAPTION_ROWS - 1;
  column = 0;
  dirty = false;
  displayed = '';
  activity = Number.NEGATIVE_INFINITY;

  private get writable(): CaptionMemory | null {
    if (this.textMode || this.mode === null) return null;
    return this.mode === 'pop-on' ? this.hidden : this.shown;
  }

  private touch(memory: CaptionMemory): void {
    if (memory === this.shown) this.dirty = true;
  }

  write(character: string): void {
    const memory = this.writable;
    const row = memory?.[this.row];
    if (!memory || !row) return;
    row[this.column] = character;
    if (this.column < CAPTION_COLUMNS - 1) this.column++;
    this.touch(memory);
  }

  /** Extended characters replace the plain stand-in sent just before them. */
  replace(character: string): void {
    if (this.writable && this.column > 0) this.column--;
    this.write(character);
  }

  backspace(): void {
    const memory = this.writable;
    const row = memory?.[this.row];
    if (!memory || !row || this.column === 0) return;
    this.column--;
    row[this.column] = '';
    this.touch(memory);
  }

  deleteToEndOfRow(): void {
    const memory = this.writable;
    const row = memory?.[this.row];
    if (!memory || !row) return;
    if (row.length > this.column) row.length = this.column;
    this.touch(memory);
  }

  tab(columns: number): void {
    if (this.writable) this.column = Math.min(this.column + columns, CAPTION_COLUMNS - 1);
  }

  preamble(row: number, indent: number): void {
    if (!this.writable) return;
    if (this.mode === 'roll-up') {
      // The whole roll-up window follows its base row.
      const base = Math.max(row, this.rollRows - 1);
      if (base !== this.row) {
        const window: string[][] = [];
        for (let index = 0; index < this.rollRows; index++)
          window.push(this.shown[this.row - index] ?? []);
        this.shown = emptyMemory();
        window.forEach((line, index) => {
          if (base - index >= 0) this.shown[base - index] = line;
        });
        this.row = base;
        this.dirty = true;
      }
    } else this.row = row;
    this.column = indent;
  }

  rollUp(rows: number): void {
    if (this.mode !== 'roll-up') {
      this.shown = emptyMemory();
      this.hidden = emptyMemory();
      this.row = CAPTION_ROWS - 1;
      this.column = 0;
      this.dirty = true;
    }
    this.mode = 'roll-up';
    this.textMode = false;
    this.rollRows = rows;
    this.row = Math.max(this.row, rows - 1);
    for (let row = 0; row < CAPTION_ROWS; row++) {
      if (row <= this.row && row > this.row - rows) continue;
      if ((this.shown[row]?.length ?? 0) > 0) {
        this.shown[row] = [];
        this.dirty = true;
      }
    }
  }

  carriageReturn(): void {
    if (this.textMode || this.mode !== 'roll-up') return;
    for (let row = Math.max(this.row - this.rollRows + 1, 0); row < this.row; row++)
      this.shown[row] = this.shown[row + 1] ?? [];
    this.shown[this.row] = [];
    this.column = 0;
    this.dirty = true;
  }

  enter(mode: 'pop-on' | 'paint-on'): void {
    this.mode = mode;
    this.textMode = false;
  }

  eraseShown(): void {
    this.shown = emptyMemory();
    this.dirty = true;
  }

  eraseHidden(): void {
    this.hidden = emptyMemory();
  }

  flip(): void {
    const shown = this.shown;
    this.shown = this.hidden;
    this.hidden = shown;
    this.enter('pop-on');
    this.dirty = true;
  }
}

interface FieldState {
  /** Data channel (0 or 1) named by the latest control code on this field. */
  channel: 0 | 1 | null;
  lastFirst: number;
  lastSecond: number;
  /** Field 2 is in the middle of an XDS packet (programme information, not captions). */
  xds: boolean;
}

export type CaptionChannel = 1 | 2 | 3 | 4;

/**
 * Decodes line-21 byte pairs in presentation order. `onDisplay` is called each
 * time what a channel shows on screen changes; an empty text means erased.
 */
export class Cea608Decoder {
  private services: CaptionService[] = [];
  private fields: FieldState[] = [];

  constructor(
    private readonly onDisplay: (
      channel: CaptionChannel,
      seconds: number,
      text: string,
    ) => void,
  ) {
    this.reset();
  }

  reset(): void {
    this.services = [0, 1, 2, 3].map(() => new CaptionService());
    this.fields = [0, 1].map(() => ({
      channel: null,
      lastFirst: -1,
      lastSecond: -1,
      xds: false,
    }));
  }

  /** What the channel shows right now. */
  displayed(channel: number): string {
    return this.services[channel - 1]?.displayed ?? '';
  }

  /** When data for the channel last arrived. */
  activity(channel: number): number {
    return this.services[channel - 1]?.activity ?? Number.NEGATIVE_INFINITY;
  }

  push(seconds: number, field: number, firstByte: number, secondByte: number): void {
    const state = this.fields[field];
    if (!state || !oddParity(firstByte) || !oddParity(secondByte)) return;
    const first = firstByte & 0x7f;
    const second = secondByte & 0x7f;
    if (first === 0 && second === 0) return;
    if (first < 0x10) {
      state.lastFirst = -1;
      // XDS start and continue codes; 0x0f closes the packet. Only field 2 carries XDS.
      if (field === 1) state.xds = first !== 0x0f;
      return;
    }
    if (first < 0x20) {
      // Control codes are sent twice in a row; the repeat is dropped.
      if (state.lastFirst === first && state.lastSecond === second) {
        state.lastFirst = -1;
        const repeated = this.services[field * 2 + ((first & 0x08) === 0 ? 0 : 1)];
        if (repeated) repeated.activity = seconds;
        return;
      }
      state.lastFirst = first;
      state.lastSecond = second;
      state.xds = false;
      state.channel = (first & 0x08) === 0 ? 0 : 1;
      const service = this.services[field * 2 + state.channel];
      if (!service) return;
      this.control(service, first & 0xf7, second);
      this.settle(service, field * 2 + state.channel, seconds);
      return;
    }
    state.lastFirst = -1;
    if (state.xds || state.channel === null) return;
    const service = this.services[field * 2 + state.channel];
    if (!service) return;
    service.write(BASIC[first] ?? String.fromCharCode(first));
    if (second >= 0x20) service.write(BASIC[second] ?? String.fromCharCode(second));
    this.settle(service, field * 2 + state.channel, seconds);
  }

  private settle(service: CaptionService, index: number, seconds: number): void {
    service.activity = seconds;
    if (!service.dirty) return;
    service.dirty = false;
    const text = renderMemory(service.shown);
    if (text === service.displayed) return;
    service.displayed = text;
    this.onDisplay((index + 1) as CaptionChannel, seconds, text);
  }

  private control(service: CaptionService, code: number, second: number): void {
    if (second >= 0x40) {
      // Preamble address code: row, then either an indent or a colour/italic style.
      const next = (second & 0x20) !== 0;
      if (code === 0x10 && next) return;
      const row = (PREAMBLE_ROW[code - 0x10] ?? CAPTION_ROWS) + (next ? 1 : 0) - 1;
      service.preamble(row, (second & 0x10) === 0 ? 0 : ((second >> 1) & 0x07) * 4);
      return;
    }
    if (second < 0x20) return;
    if (code === 0x11) {
      // 0x20..0x2f change colour or italics and take one cell; 0x30..0x3f are special characters.
      service.write(second >= 0x30 ? (SPECIAL[second - 0x30] ?? ' ') : ' ');
      return;
    }
    if (code === 0x12 || code === 0x13) {
      service.replace((code === 0x12 ? EXTENDED_ONE : EXTENDED_TWO)[second - 0x20] ?? ' ');
      return;
    }
    if (code === 0x17) {
      if (second >= 0x21 && second <= 0x23) service.tab(second - 0x20);
      return;
    }
    // Field 1 sends these as 0x14 and field 2 as 0x15.
    if (code !== 0x14 && code !== 0x15) return;
    switch (second) {
      case 0x20:
        service.enter('pop-on');
        break;
      case 0x21:
        service.backspace();
        break;
      case 0x24:
        service.deleteToEndOfRow();
        break;
      case 0x25:
      case 0x26:
      case 0x27:
        service.rollUp(second - 0x23);
        break;
      case 0x29:
        service.enter('paint-on');
        break;
      case 0x2a:
      case 0x2b:
        service.textMode = true;
        break;
      case 0x2c:
        service.eraseShown();
        break;
      case 0x2d:
        service.carriageReturn();
        break;
      case 0x2e:
        service.eraseHidden();
        break;
      case 0x2f:
        service.flip();
        break;
      default:
        break;
    }
  }
}

const TRACK_ID = /^cea608-cc([1-4])$/u;

/** The caption channel a subtitle track id names, or null for any other track. */
export function embeddedCaptionChannel(trackId: string | null | undefined): number | null {
  const match = TRACK_ID.exec(trackId ?? '');
  return match ? Number(match[1]) : null;
}

export function embeddedCaptionTrack(channel: number): SubtitleTrack {
  return {
    id: `cea608-cc${String(channel)}`,
    label: `CC${String(channel)}`,
    language: null,
    format: 'cea608',
    origin: 'in-band',
    deliveryFormat: 'in-band',
    default: false,
    forced: false,
  };
}

interface PendingPicture {
  readonly at: number;
  readonly data: number[];
}

/**
 * Captions of the video that is playing: collects caption bytes as packets are
 * read (decode order), decodes them as their pictures come up for display, and
 * keeps the cues of the selected channel.
 */
export class EmbeddedCaptions {
  cues: PlayerSubtitleCue[] = [];
  private format: CaptionPacketFormat | null = null;
  private pending: PendingPicture[] = [];
  private readonly channels = new Set<number>();
  private selected: number | null = null;
  private serial = 0;
  private open = false;
  private changed = false;
  private readonly decoder = new Cea608Decoder((channel, seconds, text) => {
    this.display(channel, seconds, text);
  });

  /** A different source: forget the channels found so far. */
  forget(): void {
    this.channels.clear();
    if (this.selected !== null) this.channels.add(this.selected);
    this.start(null);
  }

  /** A new run of video packets (load, seek or recovery) starts from a clean decoder. */
  start(config: CaptionDecoderConfig | null): void {
    this.format = config ? captionPacketFormat(config) : null;
    this.pending = [];
    this.decoder.reset();
    this.cues = [];
    this.open = false;
  }

  /** Channels seen so far, plus the selected one, as subtitle tracks. */
  tracks(): SubtitleTrack[] {
    return [...this.channels].sort((left, right) => left - right).map(embeddedCaptionTrack);
  }

  select(channel: number | null, positionSeconds: number): void {
    this.selected = channel;
    this.cues = [];
    this.open = false;
    if (channel === null) return;
    this.channels.add(channel);
    const text = this.decoder.displayed(channel);
    if (text !== '') this.show(channel, positionSeconds, text);
  }

  /** Reads the caption bytes of one encoded packet; `timestamp` is its raw presentation time. */
  collect(timestamp: number, data: Uint8Array): void {
    if (!this.format) return;
    const bytes = readCaptionData(data, this.format);
    if (!bytes) return;
    let index = this.pending.length;
    while (index > 0 && (this.pending[index - 1]?.at ?? 0) > timestamp) index--;
    this.pending.splice(index, 0, { at: timestamp, data: bytes });
  }

  /**
   * Decodes everything up to the picture now due. `offset` maps raw packet
   * time onto the playback timeline. Returns true when tracks or cues changed.
   */
  advance(rawTimestamp: number, offset: number): boolean {
    while (
      this.pending.length > 0 &&
      ((this.pending[0]?.at ?? 0) <= rawTimestamp + 0.0005 ||
        this.pending.length > MAX_PENDING_PICTURES)
    ) {
      const picture = this.pending.shift();
      if (!picture) break;
      const seconds = Math.max(0, picture.at + offset);
      for (let index = 0; index + 2 < picture.data.length; index += 3)
        this.decoder.push(
          seconds,
          picture.data[index] ?? 0,
          picture.data[index + 1] ?? 0,
          picture.data[index + 2] ?? 0,
        );
    }
    // Keep a caption up while its channel is still sending, and for 16 s after.
    const last = this.cues[this.cues.length - 1];
    if (this.open && last && this.selected !== null) {
      const until = this.decoder.activity(this.selected) + HOLD_SECONDS;
      if (until - last.endSeconds > HOLD_SECONDS / 4) {
        this.cues[this.cues.length - 1] = { ...last, endSeconds: until };
        this.changed = true;
      }
    }
    const changed = this.changed;
    this.changed = false;
    return changed;
  }

  private display(channel: number, seconds: number, text: string): void {
    if (text !== '' && !this.channels.has(channel)) {
      this.channels.add(channel);
      this.changed = true;
    }
    if (channel === this.selected) this.show(channel, seconds, text);
  }

  private show(channel: number, seconds: number, text: string): void {
    const last = this.cues[this.cues.length - 1];
    if (last && seconds < last.startSeconds) this.cues = [];
    else if (last && last.endSeconds > seconds) {
      if (seconds > last.startSeconds)
        this.cues[this.cues.length - 1] = { ...last, endSeconds: seconds };
      else this.cues.pop();
    }
    this.open = text !== '';
    if (this.open)
      this.cues.push({
        id: `cea608-cc${String(channel)}-${String(++this.serial)}`,
        startSeconds: seconds,
        endSeconds: seconds + HOLD_SECONDS,
        text,
      });
    if (this.cues.length > MAX_CUES) this.cues.splice(0, this.cues.length - MAX_CUES);
    this.changed = true;
  }
}
