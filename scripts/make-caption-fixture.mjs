// Writes CEA-608 closed captions (CC1, CC2, CC3) into an MPEG-2 elementary stream as ATSC A/53 user data.
// FFmpeg carries them over when it re-encodes, which gives a small H.264 test file with real captions:
//
//   ffmpeg -f lavfi -i "testsrc2=s=96x54:r=30000/1001" -t 9 -c:v mpeg2video -bf 0 -g 15 -b:v 60k -f mpeg2video base.m2v
//   node scripts/make-caption-fixture.mjs base.m2v captions.m2v
//   ffmpeg -f mpegvideo -framerate 30000/1001 -i captions.m2v -c:v libx264 -preset slow -bf 2 -g 90 -a53cc 1 -crf 38 -f mpegts tests/fixtures/closed-captions.mpegts
//
// Add "p60" as a third argument for a 59.94 frames-a-second source (one field's pair per frame).
// To read the captions back with FFmpeg's own decoder (CC1 only):
//   ffmpeg -f lavfi -i "movie=tests/fixtures/closed-captions.mpegts[out0+subcc]" -map 0:1 -c:s srt captions.srt
import { readFileSync, writeFileSync } from 'node:fs';
const [, , input, output] = process.argv;
const parity = (b) => { let n = 0; for (let i = 0; i < 7; i++) n += (b >> i) & 1; return n % 2 ? b & 0x7f : b | 0x80; };
const STD = { 'á': 0x2a, 'é': 0x5c, 'í': 0x5e, 'ó': 0x5f, 'ú': 0x60, 'ç': 0x7b, '÷': 0x7c, 'Ñ': 0x7d, 'ñ': 0x7e };
const SPECIAL = { '®': 0x30, '°': 0x31, '½': 0x32, '¿': 0x33, '™': 0x34, '¢': 0x35, '£': 0x36, '♪': 0x37, 'à': 0x38, 'è': 0x3a, 'â': 0x3b, 'ê': 0x3c, 'î': 0x3d, 'ô': 0x3e, 'û': 0x3f };
const EXT1 = { 'Á': 0x20, 'É': 0x21, 'Ó': 0x22, 'Ú': 0x23, 'Ü': 0x24, 'ü': 0x25, '¡': 0x27 };
const EXT2 = { 'Í': 0x22, 'ã': 0x21, 'ö': 0x33, 'ß': 0x34 };
const EXT_FALLBACK = { 'Í': 'I', 'ã': 'a', 'ö': 'o', 'ß': 's', 'Á': 'A', 'É': 'E', 'Ó': 'O', 'Ú': 'U', 'Ü': 'U', 'ü': 'u', '¡': '!' };
// A field's queue of byte pairs. chan: 0 or 1 (second data channel sets bit 3 of the first byte).
function service(queue, chan, field2) {
  const c = (b1, b2) => { for (let i = 0; i < 2; i++) queue.push([b1 | (chan ? 8 : 0), b2]); };
  const misc = (b2) => c(field2 ? 0x15 : 0x14, b2);
  const api = {
    ru: (rows) => (misc(0x23 + rows), api), rcl: () => (misc(0x20), api), rdc: () => (misc(0x29), api), edm: () => (misc(0x2c), api), enm: () => (misc(0x2e), api), eoc: () => (misc(0x2f), api), cr: () => (misc(0x2d), api), bs: () => (misc(0x21), api),
    pac: (row, indent = 0) => { const t = { 1: [0x11, 0], 2: [0x11, 1], 3: [0x12, 0], 4: [0x12, 1], 5: [0x15, 0], 6: [0x15, 1], 7: [0x16, 0], 8: [0x16, 1], 9: [0x17, 0], 10: [0x17, 1], 11: [0x10, 0], 12: [0x13, 0], 13: [0x13, 1], 14: [0x14, 0], 15: [0x14, 1] }[row]; c(t[0], 0x40 | (t[1] ? 0x20 : 0) | (indent ? 0x10 | ((indent / 4) << 1) : 0)); return api; },
    tab: (n) => (c(0x17, 0x20 + n), api),
    italics: () => (c(0x11, 0x2e), api),
    text: (s) => {
      let pending = [];
      const flush = () => { if (pending.length) { queue.push([pending[0], pending[1] ?? 0]); pending = []; } };
      for (const ch of s) {
        if (SPECIAL[ch] != null) { flush(); c(0x11, SPECIAL[ch]); }
        else if (EXT1[ch] != null || EXT2[ch] != null) { flush(); queue.push([EXT_FALLBACK[ch].charCodeAt(0), 0]); c(EXT1[ch] != null ? 0x12 : 0x13, EXT1[ch] ?? EXT2[ch]); }
        else { pending.push(STD[ch] ?? ch.charCodeAt(0)); if (pending.length === 2) flush(); }
      }
      flush(); return api;
    },
    wait: (frames) => { for (let i = 0; i < frames; i++) queue.push(null); return api; },
  };
  return api;
}
const f1 = [], f2 = [];
// CC1: roll-up, then pop-on, then paint-on.
const cc1 = service(f1, 0, false), cc2 = service(f1, 1, false), cc3 = service(f2, 0, true);
cc1.ru(2).pac(15, 0).text('HELLO FROM CC1').wait(4).cr().pac(15, 0).text('>> SECOND ROLL-UP LINE').wait(4);
cc2.ru(3).pac(15, 0).text('SERVICE TWO HERE');
cc1.ru(2).cr().pac(15, 0).text('THIRD LINE, MUSIC ').text('♪').wait(20);
cc1.rcl().enm().pac(14, 4).text('POP-ON LINE ONE').pac(15, 8).text('SECOND LINE').edm().eoc().wait(30);
cc1.rcl().pac(15, 0).text('MISTAKX').bs().text('E FIXED').tab(2).text('TAB').eoc().wait(30);
cc1.edm().wait(10).rdc().pac(13, 0).text('PAINT-ON TEXT').wait(20).edm();
// CC3 on field 2, with an XDS packet in the way, and Spanish characters.
f2.push([0x01, 0x03], [0x54, 0x45], [0x53, 0x54], [0x0f, 0x1d]);
cc3.ru(2).pac(15, 0).text('¿QUÉ PASA, SEÑOR? ¡HOLA!').wait(10).cr().pac(15, 0).text('ÚLTIMA LÍNEA').wait(10);
f2.push([0x01, 0x03], [0x58, 0x44], [0x53, 0x20], [0x0f, 0x2a]);
cc3.ru(2).cr().pac(15, 0).text('DESPUÉS DE XDS');

const data = readFileSync(input); const out = []; let last = 0, picture = false, frame = 0;
const P60 = process.argv[4] === 'p60';
const userData = () => {
  const t = (type, p) => [0xfc | type, parity(p ? p[0] : 0), parity(p ? p[1] : 0)];
  // At 59.94 frames a second each frame carries one field's pair, field 1 and field 2 in turn.
  if (P60) { const pair = frame % 2 ? t(1, f2[frame >> 1] ?? null) : t(0, f1[frame >> 1] ?? null); frame++; return Buffer.from([0, 0, 1, 0xb2, 0x47, 0x41, 0x39, 0x34, 0x03, 0x40 | 1, 0xff, ...pair, 0xff]); }
  const a = f1[frame] ?? null, b = f2[frame] ?? null; frame++;
  return Buffer.from([0, 0, 1, 0xb2, 0x47, 0x41, 0x39, 0x34, 0x03, 0x40 | 2, 0xff, ...t(0, a), ...t(1, b), 0xff]);
};
for (let i = 0; i + 3 < data.length; i++) {
  if (data[i] || data[i + 1] || data[i + 2] !== 1) continue;
  const code = data[i + 3];
  if (code === 0x00) picture = true;
  else if (picture && code >= 0x01 && code <= 0xaf) { out.push(data.subarray(last, i), userData()); last = i; picture = false; }
  i += 3;
}
out.push(data.subarray(last)); writeFileSync(output, Buffer.concat(out));
console.log(JSON.stringify({ frames: frame, field1Pairs: f1.length, field2Pairs: f2.length }));
