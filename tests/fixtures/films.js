// Small films in memory: real codec headers in containers written here.
const noise = (length, seed = 1) => { const out = Buffer.alloc(length); for (let i = 0, x = seed; i < length; i++) { x = (x * 1103515245 + 12345) >>> 0; out[i] = x >>> 16; } return out; };
const base64 = (text) => Buffer.from(text, 'base64');
const u16 = (value) => { const out = Buffer.alloc(2); out.writeUInt16BE(value); return out; };
const u32 = (value) => { const out = Buffer.alloc(4); out.writeUInt32BE(value); return out; };
const avcC = (sps) => Buffer.concat([Buffer.from([1, 100, 0, 30, 255, 0xe1]), u16(base64(sps).length), base64(sps), Buffer.from([1, 0, 1, 0x68])]);
const hvcC = (sps) => Buffer.concat([Buffer.from([1]), Buffer.alloc(21), Buffer.from([2, 32, 0, 1, 0, 2, 0x40, 1, 33, 0, 1]), u16(base64(sps).length), base64(sps)]);

/** Codec configuration records as x264 and x265 write them; all pictures are 640 by 360. */
export const RECORDS = {
  h264: avcC('Z0LAHtoCgL/lwEQAAAMABAAAAwDIPFi6gA=='), h264TenBit: avcC('Z24AHqbLQFAX/LgIgAAAAwCAAAAYB4sXUA=='), h264Interlaced: avcC('Z01AHvQFAx+fARAAAAMAEAAAAwMh8UKq'),
  h264Lists: avcC('Z2QAHqzZQKAv+XARAAADAAEAAAMAMA8WLZY='), h264Full: avcC('Z/QAHpGWgKAv+JwEQAAAAwBAAAAMA8WLqA=='),
  hevc: hvcC('QgEBAWAAAAMAkAAAAwAAAwA/oAUCAXHy5ZWVKTC8BaAgAAADACAAAAMDIQ=='), hevcPq: hvcC('QgEBAiAAAAMAkAAAAwAAAwA/oAUCAXHytllZUpMLwFqEiASCAAADAAIAAAMAMBA='),
  hevcHlg: hvcC('QgEBAiAAAAMAkAAAAwAAAwBaoAUCAXHytllZUpMLwFqEiQSCAAADAAIAAAMAZBA='), hevcOldHlg: hvcC('QgEBAiAAAAMAkAAAAwAAAwBaoAUCAXHytllZUpMLwFqEhwSCAAADAAIAAAMAZBA='),
  hevcLists: hvcC('QgEBAWAAAAMAkAAAAwAAAwA/oAUCAWllmYqSTleAtAQAAAMABAAAAwBgIA=='), hevcLayers: hvcC('QgEBAWAAAAMAkAAAAwAAAwA/oAUCAWlllZpJMrwFoCAAAAMAIAAAAwMMApLLwABbjYAAtxsQ'),
};

export const element = (id, ...body) => {
  const data = Buffer.concat(body), size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(data.length) | (1n << 56n));
  return Buffer.concat([Buffer.from(id, 'hex'), size, data]);
};
const text = (value) => Buffer.from(value), byte = (value) => Buffer.from([value]);
const block = (track, time, size) => { const head = Buffer.alloc(4); head[0] = 0x80 | track; head.writeInt16BE(time, 1); return element('a3', head, noise(size, track)); };
/** A track of a Matroska film. */
export const track = (number, codec, { type = codec.startsWith('V_') ? 1 : 2, record, height = 360, step = 40_000_000, more = [] } = {}) => element('ae', element('d7', byte(number)), element('73c5', byte(number)), element('83', byte(type)),
  element('86', text(codec)), ...(record ? [element('63a2', record)] : []), ...(type === 1 ? [...(step ? [element('23e383', u32(step))] : []), element('e0', element('b0', u16(640)), element('ba', u16(height)))] : []), ...more);
/**
 * A Matroska film of `minutes`, 25 pictures a second in clusters of ten seconds, with its index at the end.
 * `begin` is its first moment, in milliseconds.
 */
export function mkv({ tracks = [track(1, 'V_MPEGH/ISO/HEVC', { record: RECORDS.hevc }), track(2, 'A_EAC3')], minutes = 10, begin = 0, index = true, pictureBytes = 4000, list = Buffer.concat(tracks) } = {}) {
  const duration = Buffer.alloc(8), count = minutes * 6;
  duration.writeDoubleBE(minutes * 60_000);
  const clusters = Array.from({ length: count }, (_, i) => element('1f43b675', element('e7', u32(begin + i * 10_000)), ...[0, 80, 40, 120, 160, 200].map((time) => block(1, time, pictureBytes)), block(2, 7, 300), ...(tracks.length > 2 ? [block(3, 20, 60)] : [])));
  const front = (at) => Buffer.concat([element('114d9b74', element('4dbb', element('53ab', Buffer.from('1c53bb6b', 'hex')), element('53ac', u32(at)))), element('1549a966', element('2ad7b1', u32(1_000_000)), element('4489', duration)), element('1654ae6b', list)]);
  const places = []; let at = front(0).length;
  for (const cluster of clusters) { places.push(at); at += cluster.length; }
  const cues = element('1c53bb6b', ...places.map((place, i) => element('bb', element('b3', u32(begin + i * 10_000)), element('b7', element('f7', byte(1)), element('f1', u32(place))))));
  const ebml = element('1a45dfa3', element('4282', text('matroska'))), bytes = Buffer.concat([ebml, element('18538067', front(index ? at : 0), ...clusters, ...(index ? [cues] : []))]);
  // Where each cluster begins in the file.
  return { bytes, places: places.map((place) => place + ebml.length + 12) };
}

export const box = (type, ...body) => { const data = Buffer.concat(body), head = Buffer.alloc(8); head.writeUInt32BE(8 + data.length); head.write(type, 4, 'latin1'); return Buffer.concat([head, data]); };
const clock = (scale, length) => Buffer.concat([Buffer.alloc(12), u32(scale), u32(length), Buffer.alloc(8)]);
const mp4Track = (kind, entry, { scale = 25, pictures = 15_000 } = {}) => box('trak', box('mdia', box('mdhd', clock(scale, pictures)), box('hdlr', Buffer.alloc(8), text(kind), Buffer.alloc(12)),
  box('minf', box('stbl', box('stsd', Buffer.alloc(4), u32(1), entry), box('stts', Buffer.alloc(4), u32(1), u32(pictures), u32(1))))));
export const picture = (type, record, more = []) => { const fixed = Buffer.alloc(78); fixed.writeUInt16BE(640, 24); fixed.writeUInt16BE(360, 26); return mp4Track('vide', box(type, fixed, ...(record ? [box(type.startsWith('avc') ? 'avcC' : 'hvcC', record)] : []), ...more)); };
export const sound = (type, ...more) => mp4Track('soun', box(type, Buffer.alloc(28), ...more), { scale: 48000 });
export const esds = (objectType) => box('esds', Buffer.alloc(4), Buffer.from([3, 0x80, 0x80, 0x80, 22, 0, 1, 0, 4, 17, objectType, 0x15]), Buffer.alloc(15));
/** An MP4 film of ten minutes. */
export function mp4({ tracks = [picture('avc1', RECORDS.h264), sound('mp4a', esds(0x40))], indexAt = 'front', pictures = 700_000, more = [] } = {}) {
  const ftyp = box('ftyp', text('isom0000isom')), moov = box('moov', box('mvhd', clock(1000, 600_000)), ...tracks, ...more), mdat = box('mdat', noise(pictures, 5));
  return indexAt === 'front' ? Buffer.concat([ftyp, moov, mdat]) : Buffer.concat([ftyp, mdat, moov]);
}
