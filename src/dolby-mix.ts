/*
 * Turns decoded Dolby sound (AC-3 and E-AC-3, usually 5.1) into stereo, the way FFmpeg does when the
 * server converts a title: the centre and each surround channel at 0.707 beside the front ones, the
 * bass channel left out. Films therefore sound as loud as they did converted. Browsers would mix 5.1
 * the same way, but cut off what adds up to more than full scale, and play only the first two
 * channels of 7.1; here a limiter turns such peaks down instead.
 */

const HALF_POWER = Math.SQRT1_2;
/** Peaks are turned down to this, a little under full scale. */
const CEILING = 0.98;
/** The limiter works in steps of this many samples (2.7 ms at 48 kHz)... */
const STEP = 128;
/** ...and gives back this share of what it took at each of them: about 0.2 s to recover. */
const RECOVERY = 0.013;

/** How much of a channel goes to the left and to the right. */
export type Weights = readonly [left: number, right: number];
const LEFT: Weights = [1, 0], RIGHT: Weights = [0, 1], BASS: Weights = [0, 0];
const CENTRE: Weights = [HALF_POWER, HALF_POWER], AROUND: readonly Weights[] = [[HALF_POWER, 0], [0, HALF_POWER]], BEHIND: Weights = [0.5, 0.5];

/** What a sound frame says about itself; null when it does not begin like one. */
export function frameHeader(data: Uint8Array) {
  if (data.length < 8 || data[0] !== 0x0b || data[1] !== 0x77) return null;
  const enhanced = data[5] >> 3 > 10;
  if (enhanced) return {
    size: (((data[2] & 7) << 8 | data[3]) + 1) * 2, mode: data[4] >> 1 & 7, bass: !!(data[4] & 1),
    // A frame that adds channels to the one before it, or belongs to a second programme beside the main one.
    extra: data[2] >> 6 === 1 || !!(data[2] >> 3 & 7),
  };
  const mode = data[6] >> 5;
  // Mix levels stand before the bass flag: the centre's, the surrounds' and one about matrixed stereo.
  const skip = (mode & 1 && mode !== 1 ? 2 : 0) + (mode & 4 ? 2 : 0) + (mode === 2 ? 2 : 0);
  return { size: data.length, mode, bass: !!((data[6] << 8 | data[7]) >> 12 - skip & 1), extra: false };
}

/**
 * The frames of a packet, each with the ones that add channels to it. A packet is usually one frame, but
 * E-AC-3 allows several shorter ones. Transport streams send what belongs together in packets of its own:
 * nothing is returned for a packet that only adds to another one.
 */
export function soundFrames(packet: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  let start = 0, wanted = false, at = 0;
  for (let header = frameHeader(packet); header; header = frameHeader(packet.subarray(at))) {
    if (!header.extra) {
      if (wanted) frames.push(packet.subarray(start, at));
      start = at; wanted = true;
    }
    at += header.size;
  }
  if (!at) return [packet];
  if (wanted) frames.push(packet.subarray(start));
  return frames;
}

/** Where each of the decoder's channels goes. It gives them in FFmpeg's order: left, right, centre, bass, then those around. */
export function stereoWeights(channels: number, header: { mode: number; bass: boolean } | null): readonly Weights[] {
  const { mode, bass } = header ?? { mode: 7, bass: true };
  const described = [...(mode === 1 ? [CENTRE] : mode & 1 ? [LEFT, RIGHT, CENTRE] : [LEFT, RIGHT]), ...(bass ? [BASS] : []), ...(mode > 5 ? AROUND : mode > 3 ? [BEHIND] : [])];
  if (described.length === channels) return described;
  // 6.1 and 7.1: the header still describes the 5.1 that the added channels belong to.
  const around = Math.max(0, channels - 4);
  return channels === 1 ? [CENTRE] : [LEFT, RIGHT, CENTRE, BASS, ...(around % 2 ? [BEHIND] : []), ...AROUND, ...AROUND].slice(0, channels);
}

/** Mixes one stream's channels to stereo: the left samples, then the right ones. */
export function createStereoMix() {
  /** What the limiter was at when the last frame ended. */
  let gain = 1;
  return {
    reset() { gain = 1; },
    mix(planes: readonly Float32Array[], weights: readonly Weights[]): Float32Array<ArrayBuffer> {
      const length = planes[0].length, sound = new Float32Array(length * 2);
      for (let side = 0; side < 2; side++) {
        const out = sound.subarray(side * length, (side + 1) * length);
        planes.forEach((plane, channel) => {
          const weight = weights[channel]?.[side] ?? 0;
          if (weight) for (let i = 0; i < length; i++) out[i] += plane[i] * weight;
        });
      }
      const steps = Math.ceil(length / STEP), most = new Float32Array(steps);
      let loud = false;
      for (let step = 0; step < steps; step++) {
        let peak = 0;
        for (let i = step * STEP, end = Math.min(length, i + STEP); i < end; i++) {
          const left = Math.abs(sound[i]), right = Math.abs(sound[length + i]);
          if (left > peak) peak = left;
          if (right > peak) peak = right;
        }
        most[step] = peak > CEILING ? CEILING / peak : 1;
        if (peak > CEILING) loud = true;
      }
      if (!loud && gain === 1) return sound;
      // The gain runs in straight lines between the ends of the steps, each low enough for the steps on both its sides.
      // Only a frame that begins too loud has had no step before it to get there: its first 2.7 ms are cut off instead.
      const abrupt = most[0] < gain;
      let from = gain;
      for (let step = 0; step < steps; step++) {
        const to = Math.min(from + (1 - from) * RECOVERY, most[step], most[step + 1] ?? 1), start = step * STEP, end = Math.min(length, start + STEP);
        const slope = (to - from) / (end - start);
        for (let i = start; i < end; i++) { const now = from + slope * (i - start); sound[i] *= now; sound[length + i] *= now; }
        if (!step && abrupt) for (let i = 0; i < end; i++) for (const at of [i, length + i]) sound[at] = Math.max(-CEILING, Math.min(CEILING, sound[at]));
        from = to;
      }
      gain = from > 0.9999 ? 1 : from;
      return sound;
    },
  };
}
