import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { readFilmOpening } from '../server/film-opening.js';
import { describeProbe, fileProbeArguments } from '../server/transcoder.js';
import { box, element, esds, mkv, mp4, picture, RECORDS, sound, track } from './fixtures/films.js';

const run = promisify(execFile);
const hasFfmpeg = await run('ffmpeg', ['-version']).then(() => true, () => false);
/** What the header of a file held in memory says; undefined when the reader never said anything. */
async function facts(bytes) {
  let said, times = 0;
  const { rest } = await readFilmOpening(async (from) => ({ total: bytes.length, identity: 'same', close() {}, body: (async function* () { for (let at = from; at < bytes.length; at += 16384) yield bytes.subarray(at, at + 16384); })() }), () => {}, { header: (found) => { said = found; times++; } }).catch(() => ({}));
  rest?.connection.close();
  assert.ok(times <= 1);
  return said;
}
const HEVC = 'V_MPEGH/ISO/HEVC', AVC = 'V_MPEG4/ISO/AVC';
const film = (codec, record, audio = 'A_AAC', options = {}) => mkv({ tracks: [track(1, codec, { record, ...options }), track(2, audio)] }).bytes;

test("the picture's own header says how many bits it has, whether it is interlaced, and its colours", async () => {
  const said = async (codec, record) => { const { probe, complete } = await facts(film(codec, record)), { eightBit, progressive, hdr } = probe.video; return [eightBit, progressive, hdr, complete]; };
  assert.deepEqual(await said(AVC, RECORDS.h264), [true, true, null, true]);
  assert.deepEqual(await said(AVC, RECORDS.h264TenBit), [false, true, null, true]);
  assert.deepEqual(await said(AVC, RECORDS.h264Lists), [true, true, null, true]);
  assert.deepEqual(await said(AVC, RECORDS.h264Full), [false, true, null, true], '4:4:4');
  assert.deepEqual(await said(AVC, RECORDS.h264Interlaced), [true, null, null, false], 'only the pictures tell');
  for (const record of [RECORDS.hevc, RECORDS.hevcLists, RECORDS.hevcLayers]) assert.deepEqual(await said(HEVC, record), [true, true, null, true]);
  assert.deepEqual(await said(HEVC, RECORDS.hevcPq), [false, true, 'pq', true]);
  assert.deepEqual(await said(HEVC, RECORDS.hevcHlg), [false, true, 'hlg', true]);
  assert.deepEqual(await said(HEVC, RECORDS.hevcOldHlg), [false, true, null, false], 'perhaps HLG under its older name');
  assert.deepEqual(await said(HEVC, null), [null, null, null, false]);
  assert.deepEqual(await said(HEVC, RECORDS.hevc.subarray(0, 40)), [null, null, null, false]);
});

test('a Matroska header says what is in the film, in the words of the transcoder', async () => {
  const bytes = film(HEVC, RECORDS.hevc, 'A_EAC3'), { probe, complete, size } = await facts(bytes);
  assert.deepEqual(probe, { durationSeconds: 600, bitrateKbps: Math.round(bytes.length * 8 / 600_000), video: { codec: 'hevc', height: 360, fps: 25, eightBit: true, progressive: true, hdr: null }, audio: { codec: 'eac3' } });
  assert.equal(complete, true); assert.equal(size, bytes.length);
  for (const [id, codec] of [['A_AAC/MPEG4/LC', 'aac'], ['A_AC3', 'ac3'], ['A_DTS/LOSSLESS', 'dts'], ['A_TRUEHD', 'truehd'], ['A_MPEG/L3', 'mp3'], ['A_MPEG/L2', 'mp2'], ['A_OPUS', 'opus'], ['A_FLAC', 'flac'], ['A_VORBIS', 'vorbis']])
    assert.equal((await facts(film(AVC, RECORDS.h264, id))).probe.audio.codec, codec);
  // Without a frame rate in the header, the first pictures show it: they are 40 ms apart, and not in order.
  assert.ok(Math.abs((await facts(film(AVC, RECORDS.h264, 'A_AAC', { step: 0 }))).probe.video.fps - 25) < 0.01);
  assert.equal((await facts(mkv({ tracks: [track(1, AVC, { record: RECORDS.h264 })] }).bytes)).probe.audio, null);
});

test('the first sound track counts, and a cover stored as a track after the film does not', async () => {
  const several = mkv({ tracks: [track(2, 'A_AC3'), track(3, HEVC, { record: RECORDS.hevc }), track(1, 'V_MJPEG', { height: 600 }), track(4, 'A_AAC')] }).bytes;
  const { probe, video, tracks } = await facts(several);
  assert.deepEqual([probe.video.codec, probe.video.height, probe.audio.codec, video], ['hevc', 360, 'ac3', 3]);
  assert.deepEqual(tracks.map((each) => [each.number, !!each.whole]), [[2, true], [3, true], [1, false], [4, false]]);
});

test('an MP4 index says the same, wherever it is', async () => {
  for (const indexAt of ['front', 'end']) {
    const bytes = mp4({ indexAt, tracks: [picture('hvc1', RECORDS.hevcPq), sound('ec-3')] }), { probe, complete } = await facts(bytes);
    assert.deepEqual(probe, { durationSeconds: 600, bitrateKbps: Math.round(bytes.length * 8 / 600_000), video: { codec: 'hevc', height: 360, fps: 25, eightBit: false, progressive: true, hdr: 'pq' }, audio: { codec: 'eac3' } });
    assert.equal(complete, true);
  }
  for (const [entry, codec] of [[sound('mp4a', esds(0x40)), 'aac'], [sound('mp4a', esds(0x6b)), 'mp3'], [sound('mp4a', esds(0xa5)), 'ac3'], [sound('ac-3'), 'ac3'], [sound('dtsc'), 'dts'], [sound('mlpa'), 'truehd'], [sound('Opus'), 'opus']])
    assert.equal((await facts(mp4({ tracks: [picture('avc1', RECORDS.h264), entry] }))).probe.audio.codec, codec);
});

test('what the header does not say for certain is left to the transcoder', async () => {
  const noAnswer = {
    'a cover stored before the film': mkv({ tracks: [track(1, 'V_MJPEG', { height: 600 }), track(2, AVC, { record: RECORDS.h264 })] }).bytes, 'the same in an MP4 file': mp4({ tracks: [picture('jpeg'), picture('avc1', RECORDS.h264)] }),
    'a codec that is not known': film('V_MS/VFW/FOURCC', null), 'sound that is not known': film(AVC, RECORDS.h264, 'A_QUICKTIME'), 'no picture': mkv({ tracks: [track(1, 'A_AAC'), track(2, 'A_AAC')] }).bytes,
    'a list of tracks that is cut short': mkv({ list: Buffer.concat([track(1, AVC, { record: RECORDS.h264 }), track(2, 'A_AC3').subarray(0, 30)]) }).bytes,
    'MP4 sound that is not known': mp4({ tracks: [picture('avc1', RECORDS.h264), sound('mp4a', esds(0x99))] }), 'an MP4 film in fragments': mp4({ more: [box('mvex', Buffer.alloc(8))] }),
    'a list of tracks that does not end': mkv({ list: Buffer.concat([track(1, AVC, { record: RECORDS.h264 }), track(2, 'A_AC3'), Buffer.from('ae80'.repeat(130_000), 'hex')]) }).bytes,
    'an MP4 index that does not end': mp4({ more: [Buffer.from('0000000866726565'.repeat(130_000), 'hex')] }), 'an MP4 index with something broken in it': mp4({ more: [Buffer.from('000fffff74726163', 'hex')] }), 'another kind of file': Buffer.concat([Buffer.from('RIFF0000AVI LIST'), Buffer.alloc(100_000)]), 'nothing much': Buffer.alloc(40_000),
  };
  for (const [name, bytes] of Object.entries(noAnswer)) assert.equal(await facts(bytes), null, name);
  assert.equal((await facts(mkv().bytes.subarray(0, 100))) ?? null, null, 'a file cut short in its header');
  const hidden = track(1, HEVC, { record: RECORDS.hevc, more: [element('6d80', Buffer.alloc(4))] });
  assert.equal((await facts(mkv({ tracks: [hidden, track(2, 'A_AC3')] }).bytes)).complete, false, 'a compressed codec header');
  // Damage anywhere in the header neither throws nor takes long.
  for (const whole of [mkv().bytes, mp4()]) for (let i = 0; i < 400; i++) { const bytes = Buffer.from(whole.subarray(0, 60_000)); bytes[i] ^= 0x55; bytes[(i * 7) % 900] ^= 0xff; await facts(bytes); }
});

test('it agrees with ffprobe on files FFmpeg writes', { skip: !hasFfmpeg }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tesplay-facts-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = (rate) => ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=${rate}`, '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '2'];
  const x265 = (more = '') => ['-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', `log-level=error${more}`];
  const hdr = (name) => ['-pix_fmt', 'yuv420p10le', '-color_primaries', 'bt2020', '-color_trc', name, '-colorspace', 'bt2020nc'];
  let compared = 0;
  for (const [name, ...args] of [
    ['film.mkv', ...source('24000/1001'), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'ac3'], ['half.mkv', ...source(50), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le', '-c:a', 'libmp3lame'],
    ['tracks.mkv', ...source(25), '-map', '0', '-map', '1', '-map', '1', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a:0', 'eac3', '-c:a:1', 'aac'],
    ['film.mp4', ...source(25), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'], ['hevc.mkv', ...source(25), ...x265(), '-pix_fmt', 'yuv420p', '-c:a', 'eac3'],
    ['pq.mkv', ...source(24), ...x265(':colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc'), ...hdr('smpte2084'), '-c:a', 'ac3'], ['hlg.mp4', ...source(50), ...x265(':colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc'), ...hdr('arib-std-b67'), '-tag:v', 'hvc1', '-c:a', 'aac'],
  ]) {
    const file = path.join(directory, name);
    // An FFmpeg without one of the encoders.
    if (!await run('ffmpeg', [...args, '-y', file], { timeout: 60_000 }).then(() => true, () => false)) continue;
    const { probe, complete } = await facts(await readFile(file)), { stdout } = await run('ffprobe', fileProbeArguments(file).map((each) => each === 'http,tcp' ? 'file' : each));
    // Only the kind of file is not told: what can be read here is one the player reads too.
    const { container, ...known } = describeProbe(JSON.parse(stdout));
    assert.match(container, /matroska|mp4/, name); assert.ok(complete, name); assert.ok(Math.abs(probe.video.fps - known.video.fps) < 0.03, name); assert.ok(Math.abs(probe.bitrateKbps - known.bitrateKbps) <= 2 + known.bitrateKbps / 200, name);
    probe.video.fps = known.video.fps; probe.bitrateKbps = known.bitrateKbps;
    assert.deepEqual(probe, known, name); compared++;
  }
  t.diagnostic(`${compared} files compared`);
});
