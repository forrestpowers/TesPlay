/**
 * TesPlay addition: decoded sound comes in small pieces (1024 samples for AAC). When the sound device runs at
 * another rate than the sound, the browser converts each piece on its own; the pieces then neither begin nor end
 * on a sample of the device, and every seam is heard as a faint click, some ten a second. This converts them as
 * one run instead: it remembers the end of a piece until the next one comes, and hands out whole device samples.
 */
const HALF_WIDTH = 16;
/** Leaves the filter room to fall off below half the lower rate, near 21 kHz for 44.1 kHz. */
const PASS_BAND = 0.95;
const MOST_PHASES = 2048;

export interface JoinedSound {
  readonly channels: Float32Array<ArrayBuffer>[];
  /** Where the first sample lies, seen from the beginning of the piece: at or a little before it. */
  readonly offsetSeconds: number;
}

function commonDivisor(a: number, b: number): number {
  return b === 0 ? a : commonDivisor(b, a % b);
}

export class SoundJoiner {
  /** Places between two samples of the sound on which a device sample can fall, and how many lie between two of those. */
  private readonly phases: number;
  private readonly step: number;
  private readonly half: number;
  private readonly filters: Float32Array[];
  private kept: Float32Array[];
  /** The next device sample, in phases from the first kept sample. */
  private position: number;

  static canJoin(from: number, to: number): boolean {
    return (
      Number.isInteger(from) &&
      Number.isInteger(to) &&
      from > 0 &&
      to > 0 &&
      to / commonDivisor(from, to) <= MOST_PHASES
    );
  }

  constructor(
    readonly from: number,
    readonly to: number,
    readonly channelCount: number,
  ) {
    const divisor = commonDivisor(from, to);
    this.phases = to / divisor;
    this.step = from / divisor;
    const cutoff = Math.min(1, to / from) * PASS_BAND;
    this.half = Math.ceil(HALF_WIDTH / cutoff);
    this.filters = Array.from({ length: this.phases }, (_, phase) =>
      this.filterAt(phase / this.phases, cutoff),
    );
    this.kept = Array.from(
      { length: channelCount },
      () => new Float32Array(this.half - 1),
    );
    this.position = (this.half - 1) * this.phases;
  }

  push(piece: readonly Float32Array[]): JoinedSound {
    const before = this.kept[0]?.length ?? 0;
    const arrived = piece[0]?.length ?? 0;
    const offsetSeconds = (this.position / this.phases - before) / this.from;
    // The last sample that has everything the filter asks for on its right.
    const end = (before + arrived - this.half) * this.phases;
    const count = Math.max(0, Math.ceil((end - this.position) / this.step));
    const after = this.position + count * this.step;
    const drop = Math.min(
      before + arrived,
      Math.floor(after / this.phases) - (this.half - 1),
    );
    const channels = this.kept.map((kept, index) => {
      const all = new Float32Array(before + arrived);
      all.set(kept);
      all.set(piece[index] ?? new Float32Array(arrived), before);
      const out = new Float32Array(count);
      for (let sample = 0, at = this.position; sample < count; sample++, at += this.step) {
        const whole = Math.floor(at / this.phases);
        const filter = this.filters[at - whole * this.phases] as Float32Array;
        const first = whole - this.half + 1;
        let sum = 0;
        for (let tap = 0; tap < filter.length; tap++)
          sum += (all[first + tap] as number) * (filter[tap] as number);
        out[sample] = sum;
      }
      this.kept[index] = all.slice(drop);
      return out;
    });
    this.position = after - drop * this.phases;
    return { channels, offsetSeconds };
  }

  private filterAt(fraction: number, cutoff: number): Float32Array {
    const taps = new Float32Array(this.half * 2);
    let sum = 0;
    for (let tap = 0; tap < taps.length; tap++) {
      const x = fraction - (tap - this.half + 1);
      const angle = Math.PI * cutoff * x;
      const around = (Math.PI * x) / this.half;
      const window = 0.42 + 0.5 * Math.cos(around) + 0.08 * Math.cos(2 * around);
      const value = (x === 0 ? 1 : Math.sin(angle) / angle) * window;
      taps[tap] = value;
      sum += value;
    }
    // Every phase is equally loud, or their order would be heard as a tone.
    return taps.map((value) => value / sum);
  }
}
