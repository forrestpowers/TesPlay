import createModule from '../node_modules/@mediabunny/ac3/dist/modules/build/ac3.js';
import { createStereoMix, frameHeader, soundFrames, stereoWeights } from './dolby-mix';

/*
 * Decodes Dolby Digital (AC-3) and Dolby Digital Plus (E-AC-3) sound and mixes it to stereo, away from
 * the page's own thread. The decoder is FFmpeg's, compiled to WebAssembly by @mediabunny/ac3; that
 * package's own worker would send all six channels back for the page to mix.
 */

/** The functions of @mediabunny/ac3's src/bridge.c that decode. */
type Bridge = {
  HEAPU8: Uint8Array;
  _init_decoder(codec: 0 | 1): number;
  _configure_decode_packet(decoder: number, size: number): number;
  _decode_packet(decoder: number, pts: bigint): number;
  _get_decoded_format(decoder: number): number;
  _get_decoded_plane_ptr(decoder: number, plane: number): number;
  _get_decoded_channels(decoder: number): number;
  _get_decoded_sample_rate(decoder: number): number;
  _get_decoded_sample_count(decoder: number): number;
  _flush_decoder(decoder: number): void;
  _close_decoder(decoder: number): void;
};
export type DolbyCodec = 'ac3' | 'eac3';
export type DolbyWork =
  | { type: 'ready' }
  | { type: 'open'; codec: DolbyCodec }
  | { type: 'decode'; decoder: number; packet: ArrayBuffer }
  | { type: 'flush' | 'close'; decoder: number };
/** Stereo sound: the left samples, then the right ones. */
export type DolbySound = { samples: Float32Array<ArrayBuffer>; rate: number };
export type DolbyAnswer = { id: number; error?: string; decoder?: number; sound?: DolbySound | null };

/** FFmpeg's number for 32-bit float samples, one plane for each channel: what these two decoders give. */
const FLOAT_PLANES = 8;
/** What FFmpeg answers when a packet held no sound of its own. */
const NO_SOUND = -6;
/** Damaged frames are played as silence, unless this many follow each other: half a second. */
const MOST_DAMAGED = 16;

/** One title's decoder. */
function createDecoder(bridge: Bridge, codec: DolbyCodec) {
  const decoder = bridge._init_decoder(codec === 'ac3' ? 0 : 1), stereo = createStereoMix();
  if (!decoder) throw new Error('The Dolby decoder did not start.');
  let damaged = 0, length = 1536, rate = 48000;
  const decode = (frame: Uint8Array): Float32Array<ArrayBuffer> | null => {
    const place = bridge._configure_decode_packet(decoder, frame.length);
    if (!place) throw new Error('The Dolby decoder ran out of memory.');
    bridge.HEAPU8.set(frame, place);
    const result = bridge._decode_packet(decoder, 0n);
    if (result === NO_SOUND) return null;
    if (result < 0) {
      if (++damaged >= MOST_DAMAGED) throw new Error(`This Dolby sound could not be decoded (${result}).`);
      return new Float32Array(length * 2);
    }
    if (bridge._get_decoded_format(decoder) !== FLOAT_PLANES) throw new Error('The Dolby decoder gave an unknown kind of sound.');
    damaged = 0; length = bridge._get_decoded_sample_count(decoder); rate = bridge._get_decoded_sample_rate(decoder);
    const channels = bridge._get_decoded_channels(decoder);
    const planes = Array.from({ length: channels }, (_, channel) => new Float32Array(bridge.HEAPU8.buffer, bridge._get_decoded_plane_ptr(decoder, channel), length));
    return stereo.mix(planes, stereoWeights(channels, frameHeader(frame)));
  };
  return {
    decode(packet: Uint8Array): DolbySound | null {
      const parts = soundFrames(packet).map(decode).filter(part => part !== null);
      if (parts.length < 2) return parts.length ? { samples: parts[0], rate } : null;
      const half = parts.reduce((sum, part) => sum + part.length / 2, 0), samples = new Float32Array(half * 2);
      let at = 0;
      for (const part of parts) { const size = part.length / 2; samples.set(part.subarray(0, size), at); samples.set(part.subarray(size), half + at); at += size; }
      return { samples, rate };
    },
    flush() { bridge._flush_decoder(decoder); stereo.reset(); damaged = 0; },
    close() { bridge._close_decoder(decoder); },
  };
}

export function createDolbyDecoders(module: Promise<unknown>) {
  const decoders = new Map<number, ReturnType<typeof createDecoder>>();
  let opened = 0;
  return async (request: DolbyWork & { id: number }): Promise<DolbyAnswer> => {
    const { id } = request;
    try {
      const bridge = await module as Bridge;
      if (request.type === 'ready') return { id };
      if (request.type === 'open') { decoders.set(++opened, createDecoder(bridge, request.codec)); return { id, decoder: opened }; }
      const decoder = decoders.get(request.decoder);
      if (!decoder) throw new Error('This Dolby decoder is closed.');
      if (request.type === 'decode') return { id, sound: decoder.decode(new Uint8Array(request.packet)) };
      decoder[request.type]();
      if (request.type === 'close') decoders.delete(request.decoder);
      return { id };
    } catch (error) { return { id, error: error instanceof Error ? error.message : String(error) }; }
  };
}

if ('WorkerGlobalScope' in globalThis) {
  const answer = createDolbyDecoders(createModule({ printErr() { /* A line for every damaged frame. */ } }));
  self.addEventListener('message', event => void answer(event.data).then(reply => self.postMessage(reply, { transfer: reply.sound ? [reply.sound.samples.buffer] : [] })));
}
