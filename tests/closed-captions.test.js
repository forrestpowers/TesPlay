import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Input, ALL_FORMATS, BufferSource, EncodedPacketSink } from 'mediabunny';
import { spawnSync } from 'node:child_process';
import { transcodeArguments, DEFAULT_PROFILE } from '../server/transcoder.js';
import { Cea608Decoder, EmbeddedCaptions, captionPacketFormat, embeddedCaptionChannel, readCaptionData } from '../vendor/tesplayer/packages/player/dist/cea608.js';

// Line-21 bytes carry odd parity in their top bit.
const parity = (byte) => { let ones = 0; for (let bit = 0; bit < 7; bit++) ones += (byte >> bit) & 1; return ones % 2 ? byte & 0x7f : byte | 0x80; };
const twice = (field, first, second) => [[field, first, second], [field, first, second]];
const letters = (field, text) => (text.match(/.{1,2}/gsu) || []).map(part => [field, part.charCodeAt(0), part.length > 1 ? part.charCodeAt(1) : 0]);
// What each channel shows after every change, from [field, first, second] pairs sent one per frame.
function decode(pairs, raw = false) {
  const shown = [];
  const decoder = new Cea608Decoder((channel, seconds, text) => shown.push([channel, text]));
  pairs.forEach(([field, first, second], index) => decoder.push(index / 30, field, raw ? first : parity(first), raw ? second : parity(second)));
  return shown;
}
const last = (shown, channel) => shown.filter(entry => entry[0] === channel).at(-1)?.[1];
const RU2 = 0x25, RCL = 0x20, EDM = 0x2c, CR = 0x2d, EOC = 0x2f, RDC = 0x29, TR = 0x2a, BS = 0x21;

test('roll-up captions grow as they are typed and scroll on a carriage return', () => {
  const shown = decode([...twice(0, 0x14, RU2), ...twice(0, 0x14, 0x60), ...letters(0, 'HI THERE'), ...twice(0, 0x14, CR), ...letters(0, 'NEXT')]);
  assert.deepEqual(shown.slice(0, 2), [[1, 'HI'], [1, 'HI T']]);
  assert.equal(last(shown, 1), 'HI THERE\nNEXT');
  const more = decode([...twice(0, 0x14, RU2), ...twice(0, 0x14, 0x60), ...letters(0, 'ONE'), ...twice(0, 0x14, CR), ...letters(0, 'TWO'), ...twice(0, 0x14, CR), ...letters(0, 'THREE')]);
  assert.equal(last(more, 1), 'TWO\nTHREE', 'a two-row window keeps only the last two lines');
});

test('pop-on captions appear all at once, keep their indent, and are erased on command', () => {
  const shown = decode([...twice(0, 0x14, RCL), ...twice(0, 0x14, 0x52), ...letters(0, 'TOP'), ...twice(0, 0x14, 0x60), ...letters(0, 'BOTTOM'), ...twice(0, 0x14, EOC), ...twice(0, 0x14, EDM)]);
  assert.deepEqual(shown, [[1, '    TOP\nBOTTOM'], [1, '']]);
});

test('paint-on captions, backspace and tab offsets', () => {
  const shown = decode([...twice(0, 0x14, RDC), ...twice(0, 0x13, 0x40), ...letters(0, 'MISTAKX'), ...twice(0, 0x14, BS), ...letters(0, 'E'), ...twice(0, 0x17, 0x22), ...letters(0, 'OK')]);
  assert.equal(last(shown, 1), 'MISTAKE  OK');
});

test('a control code sent twice counts once, and a later identical one counts again', () => {
  const shown = decode([...twice(0, 0x14, RU2), ...twice(0, 0x14, 0x60), ...letters(0, 'A'), ...twice(0, 0x14, CR), ...twice(0, 0x14, CR), ...letters(0, 'B')]);
  assert.equal(last(shown, 1), 'B', 'two real carriage returns scroll the first line out of a two-row window');
});

test('the four channels are kept apart, and programme information on field 2 is not caption text', () => {
  const shown = decode([
    ...twice(0, 0x14, RU2), ...letters(0, 'ONE'), ...twice(0, 0x1c, RU2), ...letters(0, 'TWO'),
    [1, 0x01, 0x03], ...letters(1, 'XDS!'), [1, 0x0f, 0x1d],
    ...twice(1, 0x15, RU2), ...letters(1, 'THREE'), ...twice(1, 0x1d, RU2), ...letters(1, 'FOUR'),
    ...twice(0, 0x14, RU2), ...letters(0, '!'),
  ]);
  assert.deepEqual([1, 2, 3, 4].map(channel => last(shown, channel)), ['ONE!', 'TWO', 'THREE', 'FOUR']);
});

test('special and accented characters', () => {
  const shown = decode([...twice(0, 0x14, RU2), ...twice(0, 0x11, 0x37), ...letters(0, ' E'), ...twice(0, 0x12, 0x21), [0, 0x7e, 0x2a], ...letters(0, 'I'), ...twice(0, 0x13, 0x22)]);
  assert.equal(last(shown, 1), '♪ ÉñáÍ');
});

test('bytes that fail the parity check, and the text service, are ignored', () => {
  const good = [...twice(0, 0x14, RU2), ...letters(0, 'OK')].map(([field, first, second]) => [field, parity(first), parity(second)]);
  assert.equal(last(decode([...good, [0, parity(0x41) ^ 0x80, parity(0x42)]], true), 1), 'OK');
  const shown = decode([...twice(0, 0x14, RU2), ...letters(0, 'CAPTION'), ...twice(0, 0x14, TR), ...letters(0, 'TEXT PAGE'), ...twice(0, 0x14, RU2), ...letters(0, '!')]);
  assert.equal(last(shown, 1), 'CAPTION!');
});

// Encoded video packets with an ATSC A/53 caption block in an SEI message.
const a53 = (triplets) => [0xb5, 0x00, 0x31, 0x47, 0x41, 0x39, 0x34, 0x03, 0x40 | triplets.length, 0xff, ...triplets.flat(), 0xff];
const sei = (...messages) => [...messages.flatMap(([type, payload]) => [type, payload.length, ...payload]), 0x80];
const escaped = (bytes) => { const out = []; let zeros = 0; for (const byte of bytes) { if (zeros >= 2 && byte <= 3) { out.push(3); zeros = 0; } out.push(byte); zeros = byte === 0 ? zeros + 1 : 0; } return out; };
const annexB = (...nals) => Uint8Array.from(nals.flatMap(nal => [0, 0, 0, 1, ...escaped(nal)]));
const prefixed = (size, ...nals) => Uint8Array.from(nals.flatMap(nal => { const body = escaped(nal); return [...Array.from({ length: size }, (_, index) => (body.length >> (8 * (size - 1 - index))) & 0xff), ...body]; }));
const captions = [[0xfc, 0x94, 0x25], [0xfd, 0xc1, 0xc2], [0xf8, 0x80, 0x80], [0xfe, 0x11, 0x22], [0xfc, 0x80, 0x80]];
const slice = [0x65, 0x88, 0x84, 0x00, 0x00, 0x01, 0x10, 0x01, 0x01, 0x30];

test('caption bytes are found in H.264 and HEVC packets, in both packet layouts', () => {
  const avc = { codec: 'avc', lengthSize: 0 };
  assert.deepEqual(readCaptionData(annexB([0x09, 0xf0], [0x06, ...sei([4, a53(captions)])], slice), avc), [0, 0x94, 0x25, 1, 0xc1, 0xc2], 'only valid line-21 pairs that carry something');
  assert.equal(readCaptionData(annexB([0x09, 0xf0], slice), avc), null);
  assert.equal(readCaptionData(annexB([0x06, ...sei([4, a53([[0xfc, 0x80, 0x80]])])], slice), avc), null, 'padding alone is nothing');
  // An earlier SEI message full of zeros forces emulation-prevention bytes into the NAL unit.
  const withZeros = [0x06, ...sei([5, [0, 0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0]], [4, a53(captions)])];
  assert.ok(escaped(withZeros).length > withZeros.length);
  assert.deepEqual(readCaptionData(annexB(withZeros, slice), avc), [0, 0x94, 0x25, 1, 0xc1, 0xc2]);
  // A second field's SEI after the first field's slice is still read.
  assert.deepEqual(readCaptionData(annexB([0x06, ...sei([4, a53([captions[0]])])], slice, [0x06, ...sei([4, a53([captions[1]])])], [0x41, 0x9a, 0x01]), avc), [0, 0x94, 0x25, 1, 0xc1, 0xc2]);
  assert.deepEqual(readCaptionData(prefixed(4, [0x06, ...sei([4, a53(captions)])], slice), { codec: 'avc', lengthSize: 4 }), [0, 0x94, 0x25, 1, 0xc1, 0xc2]);
  assert.deepEqual(readCaptionData(prefixed(2, [0x4e, 0x01, ...sei([4, a53(captions)])], [0x02, 0x01, 0x90, 0x00]), { codec: 'hevc', lengthSize: 2 }), [0, 0x94, 0x25, 1, 0xc1, 0xc2]);
  assert.deepEqual(readCaptionData(annexB([0x4e, 0x01, ...sei([4, a53(captions)])], [0x02, 0x01, 0x90, 0x00]), { codec: 'hevc', lengthSize: 0 }), [0, 0x94, 0x25, 1, 0xc1, 0xc2]);
  assert.equal(readCaptionData(Uint8Array.from([0, 0, 0, 9, 6, 4]), { codec: 'avc', lengthSize: 4 }), null, 'a truncated packet is not read past its end');
});

test('packet layout comes from the decoder configuration', () => {
  assert.deepEqual(captionPacketFormat({ codec: 'avc1.64001f' }), { codec: 'avc', lengthSize: 0 });
  assert.deepEqual(captionPacketFormat({ codec: 'avc1.64001f', description: Uint8Array.from([1, 100, 0, 31, 0xff, 0xe1]) }), { codec: 'avc', lengthSize: 4 });
  const hvcc = new Uint8Array(23); hvcc[21] = 0xf1;
  assert.deepEqual(captionPacketFormat({ codec: 'hev1.1.6.L93.B0', description: hvcc.buffer }), { codec: 'hevc', lengthSize: 2 });
  assert.equal(captionPacketFormat({ codec: 'vp09.00.10.08' }), null);
  assert.equal(embeddedCaptionChannel('cea608-cc3'), 3);
  assert.equal(embeddedCaptionChannel('hls-subtitle-0'), null);
  assert.equal(embeddedCaptionChannel(null), null);
});

// tests/fixtures/closed-captions.mpegts: H.264 with B-frames, so packets arrive out of presentation order.
const fixtureBytes = () => readFileSync(new URL('./fixtures/closed-captions.mpegts', import.meta.url));
async function fixturePackets(bytes = fixtureBytes()) {
  const input = new Input({ source: new BufferSource(bytes), formats: ALL_FORMATS });
  const track = await input.getPrimaryVideoTrack(), config = await track.getDecoderConfig(), packets = [];
  for await (const packet of new EncodedPacketSink(track).packets()) packets.push({ at: packet.timestamp, data: packet.data });
  return { config, packets };
}
// Reads packets a few frames ahead of the picture on screen, as the player does.
function play(config, packets, channel, selectAfter = 0) {
  const captions = new EmbeddedCaptions(), order = [...packets].sort((a, b) => a.at - b.at), origin = order[0].at, cues = new Map();
  if (!selectAfter) captions.select(channel, 0);
  captions.start(config);
  let read = 0, announced = 0;
  order.forEach((picture, index) => {
    while (read < packets.length && read < index + 6) { captions.collect(packets[read].at, packets[read].data); read++; }
    if (selectAfter && picture.at - origin >= selectAfter && !cues.size && captions.cues.length === 0 && !announced++) captions.select(channel, picture.at - origin);
    captions.advance(picture.at, -origin);
    for (const cue of captions.cues) cues.set(cue.id, cue);
  });
  return { captions, cues: [...cues.values()] };
}

test('a real stream: captions come out in order although packets are not, one track per channel', async () => {
  const { config, packets } = await fixturePackets();
  assert.ok(packets.some((packet, index) => index && packet.at < packets[index - 1].at), 'the fixture must have reordered frames');
  const english = play(config, packets, 1);
  assert.deepEqual(english.captions.tracks().map(track => [track.id, track.label, track.origin]), [['cea608-cc1', 'CC1', 'in-band'], ['cea608-cc2', 'CC2', 'in-band'], ['cea608-cc3', 'CC3', 'in-band']]);
  const texts = english.cues.map(cue => cue.text);
  for (const expected of ['HELLO FROM CC1', 'HELLO FROM CC1\n>> SECOND ROLL-UP LINE', '>> SECOND ROLL-UP LINE\nTHIRD LINE, MUSIC ♪', '    POP-ON LINE ONE\n        SECOND LINE', 'MISTAKE FIXED  TAB', 'PAINT-ON TEXT'])
    assert.ok(texts.includes(expected), `missing ${JSON.stringify(expected)}`);
  assert.ok(!texts.some(text => /SERVICE|QUÉ/u.test(text)), 'other channels stay out of CC1');
  english.cues.forEach((cue, index) => {
    assert.ok(cue.endSeconds > cue.startSeconds);
    if (index) assert.ok(cue.startSeconds >= english.cues[index - 1].endSeconds - 1e-9, 'cues never overlap');
  });
  const popOn = english.cues.find(cue => cue.text.includes('POP-ON'));
  assert.ok(Math.abs(popOn.startSeconds - 3.57) < 0.1 && Math.abs(popOn.endSeconds - 5.24) < 0.1, 'shown and replaced at the frames that carried the commands');
  assert.equal(play(config, packets, 3).cues.at(-1).text, 'ÚLTIMA LÍNEA\nDESPUÉS DE XDS');
  assert.equal(play(config, packets, 2).cues.at(-1).text, 'SERVICE TWO HERE');
});

test('choosing a channel part-way shows what is on screen at once; a silent channel is erased after 16 seconds', async () => {
  const { config, packets } = await fixturePackets();
  const late = play(config, packets, 1, 4);
  assert.equal(late.cues[0].text, '    POP-ON LINE ONE\n        SECOND LINE');
  assert.ok(Math.abs(late.cues[0].startSeconds - 4) < 0.1);
  const captions = new EmbeddedCaptions(); captions.select(1, 0); captions.start({ codec: 'avc1.64001f' });
  const picture = (seconds, ...pairs) => { captions.collect(seconds, annexB([0x06, ...sei([4, a53(pairs.map(([first, second]) => [0xfc, parity(first), parity(second)]))])], slice)); return captions.advance(seconds, 0); };
  assert.equal(picture(0, [0x14, RU2]), false);
  assert.equal(picture(1, [0x48, 0x49]), true);
  assert.deepEqual(captions.cues.map(cue => [cue.text, cue.startSeconds, cue.endSeconds]), [['HI', 1, 17]]);
  // The channel keeps sending (a repeated roll-up command) without changing the screen: the caption stays up.
  for (let seconds = 2; seconds <= 12; seconds += 2) picture(seconds, [0x14, RU2]);
  assert.deepEqual(captions.cues.map(cue => [cue.text, cue.startSeconds, cue.endSeconds]), [['HI', 1, 28]]);
  captions.select(null, 12);
  assert.deepEqual(captions.cues, []);
  assert.deepEqual(captions.tracks().map(track => track.id), ['cea608-cc1']);
  captions.forget();
  assert.deepEqual(captions.tracks(), []);
});

// FFmpeg carries captions through a conversion from 6.1 on; older builds lose them when frames are dropped.
function captionSafeFfmpeg() {
  const version = /^ffmpeg version n?(\d+)\.(\d+)/.exec(spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).stdout || '');
  if (!version || Number(version[1]) * 100 + Number(version[2]) < 601) return false;
  return /libx264/.test(spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout || '');
}
test('car mode keeps the captions when it converts the picture', { skip: captionSafeFfmpeg() ? false : 'needs FFmpeg 6.1 or newer with libx264' }, async () => {
  const lines = async (bytes) => { const { config, packets } = await fixturePackets(bytes); return [1, 2, 3].map(channel => play(config, packets, channel).cues.map(cue => cue.text)); };
  const source = await lines();
  for (const [name, options] of [['re-encoded to 30 fps', { profile: { ...DEFAULT_PROFILE, height: 480 } }], ['passed through', { copyVideo: true }]]) {
    const converted = spawnSync('ffmpeg', transcodeArguments({ encoder: 'software', ...options }), { input: fixtureBytes(), maxBuffer: 64 * 1024 * 1024 });
    assert.equal(converted.status, 0, String(converted.stderr).slice(-400));
    assert.deepEqual(await lines(converted.stdout), source, name);
  }
});

test('subtitle tracks may be in-band captions or point at the media relay', async () => {
  const { SubtitleTrackSchema } = await import('../vendor/tesplayer/packages/contracts/dist/media.js');
  const track = { id: 'hls-subtitle-0', label: 'English', language: 'en', format: 'webvtt', origin: 'hls-rendition', deliveryFormat: 'hls-webvtt', default: false, forced: false };
  assert.equal(SubtitleTrackSchema.safeParse({ ...track, url: '/api/media/a_Zm9v-YmFy' }).success, true);
  assert.equal(SubtitleTrackSchema.safeParse({ ...track, url: '/api/v1/media/abc' }).success, true);
  assert.equal(SubtitleTrackSchema.safeParse({ ...track, url: 'https://elsewhere.example/subs.vtt' }).success, false);
  assert.equal(SubtitleTrackSchema.safeParse({ ...track, url: '/api/media/../settings' }).success, false);
  const { embeddedCaptionTrack } = await import('../vendor/tesplayer/packages/player/dist/cea608.js');
  assert.equal(SubtitleTrackSchema.safeParse(embeddedCaptionTrack(1)).success, true);
});

// The player's own side: menu names, switching captions on by themselves, and laying rows out.
async function playerHelpers() {
  const ts = (await import('typescript')).default;
  const source = readFileSync(new URL('../src/closed-captions.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}
test('captions switch on by themselves on the remembered channel, or on another one after a wait', async () => {
  const { captionsToSwitchOn, captionChannel, subtitleLabel, captionRows, CAPTION_FALLBACK_MS } = await playerHelpers();
  const cc = (n) => ({ id: `cea608-cc${n}`, label: `CC${n}`, origin: 'in-band' }), other = { id: 'hls-subtitle-0', label: 'English', origin: 'hls-rendition' };
  const ask = (changes) => captionsToSwitchOn({ enabled: true, selectedId: null, tracks: [other, cc(1), cc(3)], preferred: 1, waitedMs: 0, ...changes });
  assert.equal(ask({}), 'cea608-cc1');
  assert.equal(ask({ preferred: 3 }), 'cea608-cc3');
  assert.equal(ask({ enabled: false }), null, 'subtitles are off');
  assert.equal(ask({ selectedId: 'hls-subtitle-0' }), null, 'something is already showing');
  assert.equal(ask({ preferred: 2 }), null, 'CC2 may still turn up');
  assert.equal(ask({ preferred: 2, waitedMs: CAPTION_FALLBACK_MS }), 'cea608-cc1', 'after the wait, any channel the stream carries');
  assert.equal(ask({ tracks: [other] }), null);
  assert.equal(captionChannel('cea608-cc4'), 4);
  assert.equal(captionChannel('cea608-cc5'), null);
  assert.equal(subtitleLabel(cc(1)), 'Closed captions CC1');
  assert.equal(subtitleLabel(other), 'English');
  assert.deepEqual(captionRows('    POP-ON LINE ONE\n        SECOND LINE'), [{ indent: 4, text: 'POP-ON LINE ONE' }, { indent: 8, text: 'SECOND LINE' }]);
  assert.deepEqual(captionRows('>> ROLL-UP'), [{ indent: 0, text: '>> ROLL-UP' }]);
});
