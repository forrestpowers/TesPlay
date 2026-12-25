// What is in a film, read from its own header.
//
// Whether a browser can play a film, or the transcoder has to convert it, is written at the front
// of a Matroska file and in an MP4's index: which codecs, how tall, how many bits, which colours.
// The server reads those bytes anyway (film-opening.js), so it does not have to ask the
// transcoder, which would open the file at the provider a second time.
//
// The answer has the shape of the transcoder's own (describeProbe in transcoder.js). What the
// header does not say is null, and `complete` is false then: whoever needs that part asks the
// transcoder. A codec that is not recognised gives no answer at all.

/* ---------- Matroska elements ---------- */

/** Id, size and header length of the Matroska element at `offset`; the size is null when the file leaves it open. */
export function element(bytes, offset = 0) {
  const first = bytes[offset];
  const idLength = first ? Math.clz32(first) - 23 : 9;
  if (idLength > 4 || offset + idLength >= bytes.length) return null;
  const lead = bytes[offset + idLength];
  const sizeLength = lead ? Math.clz32(lead) - 23 : 9;
  if (sizeLength > 8 || offset + idLength + sizeLength > bytes.length) return null;
  const mask = (1 << (8 - sizeLength)) - 1;
  let size = lead & mask, open = size === mask;
  for (let i = 1; i < sizeLength; i++) { const byte = bytes[offset + idLength + i]; size = size * 256 + byte; open &&= byte === 255; }
  return { id: bytes.readUIntBE(offset, idLength), size: open ? null : size, header: idLength + sizeLength };
}
export function* elements(bytes) {
  for (let offset = 0; offset < bytes.length;) {
    const found = element(bytes, offset), data = found && offset + found.header;
    if (!found || found.size === null || data + found.size > bytes.length) return;
    yield { id: found.id, data: bytes.subarray(data, data + found.size), whole: bytes.subarray(offset, data + found.size) };
    offset = data + found.size;
  }
}
export const unsigned = (data) => data?.length && data.length <= 6 ? data.readUIntBE(0, data.length) : NaN;
/** No film has a list this long. One made of millions of empty entries would hold up everybody's streams. */
const MAX_ENTRIES = 1000;
export const fieldsOf = (data) => {
  const fields = new Map();
  let count = 0;
  for (const { id, data: value } of elements(data)) { if (++count > MAX_ENTRIES) break; if (!fields.has(id)) fields.set(id, value); }
  return fields;
};

/* ---------- The picture's own header (sequence parameter set) ---------- */

/** Reads bits, skipping the bytes a video stream inserts so that no start code appears by accident. */
class Bits {
  constructor(bytes) {
    const clean = Buffer.allocUnsafe(bytes.length);
    let length = 0;
    for (let i = 0, zeros = 0; i < bytes.length; i++) {
      if (zeros >= 2 && bytes[i] === 3) { zeros = 0; continue; }
      zeros = bytes[i] ? 0 : zeros + 1;
      clean[length++] = bytes[i];
    }
    this.bytes = clean.subarray(0, length); this.at = 0;
  }
  bit() {
    if (this.at >= this.bytes.length * 8) throw new Error("The header ends early.");
    return this.bytes[this.at >> 3] >> (7 - (this.at++ & 7)) & 1;
  }
  read(count) { let value = 0; while (count--) value = value * 2 + this.bit(); return value; }
  skip(count) { this.at += count; if (this.at > this.bytes.length * 8) throw new Error("The header ends early."); }
  /** A number of variable length, unsigned and signed. */
  ue() { let zeros = 0; while (!this.bit()) if (++zeros > 32) throw new Error("Not a header."); return 2 ** zeros - 1 + this.read(zeros); }
  se() { const value = this.ue(); return value % 2 ? (value + 1) / 2 : -value / 2; }
}
/** The part both codecs share: which transfer curve the colours have, or null when it is not said. */
function transferOf(bits) {
  if (bits.bit() && bits.read(8) === 255) bits.skip(32);
  if (bits.bit()) bits.skip(1);
  let transfer = null;
  if (bits.bit()) { bits.skip(4); if (bits.bit()) { bits.skip(8); transfer = bits.read(8); bits.skip(8); } }
  if (bits.bit()) { bits.ue(); bits.ue(); }
  return transfer;
}
const pictureOf = (chroma, luma, chromaDepth) => ({ eightBit: chroma === 1 && !luma && !chromaDepth });

export function readAvcHeader(nal) {
  const bits = new Bits(nal.subarray(1)), profile = bits.read(8);
  bits.skip(16); bits.ue();
  let chroma = 1, luma = 0, chromaDepth = 0;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = bits.ue();
    if (chroma === 3) bits.skip(1);
    luma = bits.ue(); chromaDepth = bits.ue(); bits.skip(1);
    if (bits.bit()) for (let list = 0; list < (chroma === 3 ? 12 : 8); list++) if (bits.bit())
      for (let i = 0, last = 8, next = 8; i < (list < 6 ? 16 : 64); i++) { if (next) next = (last + bits.se() + 256) % 256; last = next || last; }
  }
  bits.ue();
  const order = bits.ue();
  if (order === 0) bits.ue();
  else if (order === 1) { bits.skip(1); bits.se(); bits.se(); for (let count = bits.ue(); count > 0; count--) bits.se(); }
  bits.ue(); bits.skip(1); bits.ue(); bits.ue();
  const progressive = !!bits.bit();
  if (!progressive) bits.skip(1);
  bits.skip(1);
  if (bits.bit()) for (let i = 0; i < 4; i++) bits.ue();
  // Coded in fields, or possibly so: only the pictures themselves tell.
  return { ...pictureOf(chroma, luma, chromaDepth), progressive: progressive || null, transfer: bits.bit() ? transferOf(bits) : null };
}

export function readHevcHeader(nal) {
  const bits = new Bits(nal.subarray(2));
  bits.skip(4);
  const layers = bits.read(3);
  bits.skip(1 + 96);
  const sub = Array.from({ length: layers }, () => [bits.bit(), bits.bit()]);
  if (layers) bits.skip(2 * (8 - layers));
  for (const [profile, level] of sub) bits.skip(88 * profile + 8 * level);
  bits.ue();
  const chroma = bits.ue();
  if (chroma === 3) bits.skip(1);
  bits.ue(); bits.ue();
  if (bits.bit()) for (let i = 0; i < 4; i++) bits.ue();
  const luma = bits.ue(), chromaDepth = bits.ue(), orderBits = bits.ue() + 4;
  for (let i = bits.bit() ? 0 : layers; i <= layers; i++) { bits.ue(); bits.ue(); bits.ue(); }
  for (let i = 0; i < 6; i++) bits.ue();
  if (bits.bit() && bits.bit()) for (let size = 0; size < 4; size++) for (let matrix = 0; matrix < 6; matrix += size === 3 ? 3 : 1) {
    if (!bits.bit()) { bits.ue(); continue; }
    if (size > 1) bits.se();
    for (let i = Math.min(64, 1 << (4 + size * 2)); i > 0; i--) bits.se();
  }
  bits.skip(2);
  if (bits.bit()) { bits.skip(8); bits.ue(); bits.ue(); bits.skip(1); }
  const sets = bits.ue();
  if (sets > 64) throw new Error("Not a header.");
  for (let set = 0, pictures = 0; set < sets; set++) {
    if (set && bits.bit()) {
      bits.skip(1); bits.ue();
      let kept = 0;
      for (let i = 0; i <= pictures; i++) if (bits.bit() || bits.bit()) kept++;
      pictures = kept;
    } else {
      pictures = bits.ue() + bits.ue();
      if (pictures > 32) throw new Error("Not a header.");
      for (let i = 0; i < pictures; i++) { bits.ue(); bits.skip(1); }
    }
  }
  if (bits.bit()) for (let count = bits.ue(); count > 0; count--) bits.skip(orderBits + 1);
  bits.skip(2);
  return { ...pictureOf(chroma, luma, chromaDepth), progressive: true, transfer: bits.bit() ? transferOf(bits) : null };
}

/** The picture's header inside a codec's configuration record (avcC, hvcC); null when it cannot be read. */
function readConfiguration(codec, record) {
  try {
    if (codec === "h264" && record?.[0] === 1 && record[5] & 31) return readAvcHeader(record.subarray(8, 8 + record.readUInt16BE(6)));
    if (codec === "hevc" && record?.length > 23) for (let at = 23, arrays = record[22]; arrays > 0; arrays--) {
      const type = record[at] & 63, count = record.readUInt16BE(at + 1);
      at += 3;
      for (let i = 0; i < count; i++) {
        const length = record.readUInt16BE(at);
        if (type === 33) return readHevcHeader(record.subarray(at + 2, at + 2 + length));
        at += 2 + length;
      }
    }
  } catch { /* Not the record it says it is. */ }
  return null;
}

/* ---------- The answer ---------- */

const CURVES = { 16: "pq", 18: "hlg" };
/**
 * `video` is { codec, height, fps, record, transfer }: the last two are the codec's configuration
 * record and what the container itself says about the colours.
 */
function describe({ duration, total, video, audio }) {
  const header = readConfiguration(video.codec, video.record);
  // FFmpeg, which makes the conversion, goes by H.265's own word on its colours whatever the container
  // says. 14 and 15 are what HLG is called for older screens; the truth is then in the pictures.
  const transfer = header?.transfer ?? (video.codec === "hevc" ? null : video.transfer);
  const probe = {
    durationSeconds: duration > 0 ? Math.round(duration) : null,
    bitrateKbps: duration > 0 ? Math.round(total * 8 / duration / 1000) : null,
    video: {
      codec: video.codec, height: video.height || null, fps: video.fps > 0 && video.fps < 1000 ? video.fps : null,
      eightBit: header?.eightBit ?? null, progressive: header?.progressive ?? null, hdr: CURVES[transfer] ?? null,
    },
    audio: audio ? { codec: audio } : null,
  };
  return { probe, complete: !!(probe.durationSeconds && probe.video.height && probe.video.fps && probe.video.progressive) && ![14, 15].includes(transfer) };
}

/* ---------- Matroska ---------- */

const TRACK_ENTRY = 0xae, TRACK_NUMBER = 0xd7, TRACK_TYPE = 0x83, CODEC = 0x86, CODEC_PRIVATE = 0x63a2, DEFAULT_DURATION = 0x23e383, VIDEO = 0xe0, HEIGHT = 0xba,
  COLOUR = 0x55b0, TRANSFER = 0x55ba, ENCODINGS = 0x6d80, CODEC_DELAY = 0x56aa, TIMESTAMP_SCALE = 0x2ad7b1, DURATION = 0x4489;
const PICTURES = { "V_MPEG4/ISO/AVC": "h264", "V_MPEGH/ISO/HEVC": "hevc", "V_MPEG4/ISO/ASP": "mpeg4", "V_MPEG4/ISO/SP": "mpeg4", "V_MPEG4/ISO/AP": "mpeg4", V_MPEG2: "mpeg2video", V_MPEG1: "mpeg1video", V_VP8: "vp8", V_VP9: "vp9", V_AV1: "av1", V_MJPEG: "mjpeg", V_PRORES: "prores" };
const SOUNDS = [[/^A_AAC/, "aac"], [/^A_AC3/, "ac3"], [/^A_EAC3/, "eac3"], [/^A_DTS/, "dts"], [/^A_TRUEHD/, "truehd"], [/^A_MLP/, "mlp"], [/^A_MPEG\/L3/, "mp3"], [/^A_MPEG\/L2/, "mp2"], [/^A_MPEG\/L1/, "mp1"], [/^A_OPUS/, "opus"], [/^A_FLAC/, "flac"], [/^A_VORBIS/, "vorbis"], [/^A_ALAC/, "alac"], [/^A_PCM/, "pcm"]];
/** A cover stored as a picture track before the film's own is taken for the film by the player. */
const STILLS = ["mjpeg", "png"];
const floating = (data) => data?.length === 8 ? data.readDoubleBE() : data?.length === 4 ? data.readFloatBE() : NaN;

/**
 * Reads a Matroska file's `Info` and `Tracks` elements (whole, with their headers).
 * `sample` gives the times, in seconds, at which the first pictures of a track are shown; it is
 * asked only when the header does not name the frame rate. Null when a codec is not recognised.
 * `tracks` in the answer has the element (`whole`) of the picture and of the sound, and by how many seconds
 * each begins before its first block (`delay`); the others only a number.
 */
export async function matroskaFacts({ info, tracks, total, sample = async () => [] }) {
  const about = fieldsOf([...elements(info)][0]?.data ?? Buffer.alloc(0));
  const scale = unsigned(about.get(TIMESTAMP_SCALE)) || 1e6, duration = floating(about.get(DURATION)) * scale / 1e9;
  const entries = [], others = [];
  const list = [...elements(tracks)][0]?.data ?? Buffer.alloc(0);
  let read = 0, count = 0;
  for (const { id, data, whole } of elements(list)) {
    if (++count > MAX_ENTRIES) return null;
    read += whole.length;
    if (id !== TRACK_ENTRY) continue;
    const fields = fieldsOf(data), type = unsigned(fields.get(TRACK_TYPE)), codecId = String(fields.get(CODEC) ?? "").replace(/\0+$/, "");
    if (type !== 1 && type !== 2) others.push(unsigned(fields.get(TRACK_NUMBER)));
    else entries.push({ type, whole, fields, number: unsigned(fields.get(TRACK_NUMBER)), delay: (unsigned(fields.get(CODEC_DELAY)) || 0) / 1e9, codec: type === 1 ? PICTURES[codecId] : SOUNDS.find(([id]) => id.test(codecId))?.[1] });
  }
  const picture = entries.find((entry) => entry.type === 1), sound = entries.find((entry) => entry.type === 2);
  // A damaged list may leave out the very track that matters.
  if (read !== list.length || !picture?.codec || STILLS.includes(picture.codec) || sound && !sound.codec) return null;
  const { fields } = picture, shape = fieldsOf(fields.get(VIDEO) ?? Buffer.alloc(0)), colour = fieldsOf(shape.get(COLOUR) ?? Buffer.alloc(0)), step = unsigned(fields.get(DEFAULT_DURATION));
  const video = {
    codec: picture.codec, height: unsigned(shape.get(HEIGHT)), fps: step > 0 ? 1e9 / step : pace(await sample(picture.number)),
    // Compressed headers are possible, and rare enough to leave to the transcoder.
    record: fields.has(ENCODINGS) ? null : fields.get(CODEC_PRIVATE), transfer: unsigned(colour.get(TRANSFER)),
  };
  return { ...describe({ duration, total, video, audio: sound?.codec }), video: picture.number,
    tracks: [...entries.map((entry) => entry === picture || entry === sound ? entry : { number: entry.number }), ...others.map((number) => ({ number }))] };
}
/** The frame rate that the times of a few pictures in a row show; they come in the order they are decoded. */
function pace(times) {
  const steps = [...new Set(times)].sort((a, b) => a - b).map((time, i, all) => time - all[i - 1]).slice(1).sort((a, b) => a - b);
  return steps.length >= 4 ? 1 / steps[steps.length >> 1] : NaN;
}

/* ---------- MP4 ---------- */

const PICTURE_BOXES = { avc1: "h264", avc3: "h264", hvc1: "hevc", hev1: "hevc", dvh1: "hevc", dvhe: "hevc", av01: "av1", vp08: "vp8", vp09: "vp9", "jpeg": "mjpeg", "png ": "png", mp4v: "mpeg4" };
const SOUND_BOXES = { "ac-3": "ac3", "ec-3": "eac3", dtsc: "dts", dtsh: "dts", dtsl: "dts", dtse: "dts", mlpa: "truehd", Opus: "opus", fLaC: "flac", ".mp3": "mp3", alac: "alac" };
/** Object types an `esds` box names, for pictures (mp4v) and sound (mp4a). */
const OBJECT_TYPES = { 0x20: "mpeg4", 0x21: "h264", 0x23: "hevc", 0x40: "aac", 0x66: "aac", 0x67: "aac", 0x68: "aac", 0x69: "mp3", 0x6b: "mp3", 0xa5: "ac3", 0xa6: "eac3", 0xa9: "dts", 0xad: "opus" };

function* boxes(bytes, from = 0) {
  for (let at = from, count = 0; at + 8 <= bytes.length && count < MAX_ENTRIES; count++) {
    let size = bytes.readUInt32BE(at), head = 8;
    if (size === 1 && at + 16 <= bytes.length) { size = Number(bytes.readBigUInt64BE(at + 8)); head = 16; }
    if (size < head || at + size > bytes.length) return;
    yield { type: bytes.toString("latin1", at + 4, at + 8), data: bytes.subarray(at + head, at + size), end: at + size };
    at += size;
  }
}
function inside(bytes, ...path) {
  for (const type of path) { bytes = [...boxes(bytes ?? Buffer.alloc(0))].find((box) => box.type === type)?.data; if (!bytes) return null; }
  return bytes;
}
/** The object type in an `esds` box: descriptors within one another, each with a tag and a length of up to four bytes. */
function objectType(esds) {
  for (let at = 4; esds && at < esds.length;) {
    const tag = esds[at++];
    for (let i = 0; i < 4 && esds[at++] & 128; i++);
    if (tag === 4) return OBJECT_TYPES[esds[at]];
    if (tag !== 3) return undefined;
    const flags = esds[at + 2];
    at += 3 + (flags & 128 ? 2 : 0) + (flags & 64 ? 1 + esds[at + 3] : 0) + (flags & 32 ? 2 : 0);
  }
  return undefined;
}
/** Time scale and length of an `mvhd` or `mdhd` box. */
function clock(box) {
  if (!box) return { scale: NaN, length: NaN };
  const long = box[0] === 1;
  return { scale: box.readUInt32BE(long ? 20 : 12), length: long ? Number(box.readBigUInt64BE(24)) : box.readUInt32BE(16) };
}
function mp4Track(trak) {
  const kind = inside(trak, "mdia", "hdlr")?.toString("latin1", 8, 12);
  if (kind !== "vide" && kind !== "soun") return null;
  const table = inside(trak, "mdia", "minf", "stbl"), entry = [...boxes(inside(table, "stsd") ?? Buffer.alloc(0), 8)][0];
  if (!entry) return { kind };
  if (kind === "soun") {
    const version = entry.data.readUInt16BE(8), at = 28 + (version === 1 ? 16 : version === 2 ? 36 : 0);
    const esds = [...boxes(entry.data, at)].find((box) => box.type === "esds")?.data ?? inside([...boxes(entry.data, at)].find((box) => box.type === "wave")?.data, "esds");
    return { kind, codec: entry.type === "mp4a" ? objectType(esds) : SOUND_BOXES[entry.type] };
  }
  const parts = [...boxes(entry.data, 78)], part = (type) => parts.find((box) => box.type === type)?.data;
  const codec = entry.type === "mp4v" ? objectType(part("esds")) : PICTURE_BOXES[entry.type], colours = part("colr");
  const { scale, length } = clock(inside(trak, "mdia", "mdhd")), steps = inside(table, "stts");
  let count = 0;
  for (let i = 0, runs = steps?.readUInt32BE(4) ?? 0; i < runs; i++) count += steps.readUInt32BE(8 + i * 8);
  return { kind, codec, height: entry.data.readUInt16BE(26), fps: count * scale / length, record: part("avcC") ?? part("hvcC"), transfer: colours?.toString("latin1", 0, 4) === "nclx" ? colours.readUInt16BE(6) : NaN };
}
/** Reads the content of an MP4 file's `moov` box. Null when a codec is not recognised. */
export function mp4Facts({ moov, total }) {
  try {
    const { scale, length } = clock(inside(moov, "mvhd"));
    const parts = [...boxes(moov)], tracks = parts.filter((box) => box.type === "trak").map((box) => mp4Track(box.data)).filter(Boolean);
    const picture = tracks.find((track) => track.kind === "vide"), sound = tracks.find((track) => track.kind === "soun");
    // A film in fragments has its times elsewhere; a damaged list may leave out the very track that matters.
    if (parts.at(-1)?.end !== moov.length || inside(moov, "mvex") || !picture?.codec || STILLS.includes(picture.codec) || sound && !sound.codec) return null;
    return describe({ duration: length / scale, total, video: picture, audio: sound?.codec });
  } catch { return null; }
}
