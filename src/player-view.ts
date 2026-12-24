import type { PlayerSnapshot } from '@canvas-stream-player/contracts';

const cueText = (state: PlayerSnapshot) => state.activeSubtitleCues.map(cue => `${cue.id}\n${cue.text}`).join('\n\n');
const others = ({ positionSeconds: _at, durationSeconds: _length, seekableStartSeconds: _from, seekableEndSeconds: _to, activeSubtitleCues: _cues, diagnostics: _numbers, ...rest }: PlayerSnapshot) => JSON.stringify(rest);
const length = (state: PlayerSnapshot) => (state.seekableEndSeconds ?? state.durationSeconds ?? 0) - (state.seekableStartSeconds ?? 0);

/**
 * Whether the player has to be drawn again for a new engine state. The engine reports four times
 * a second, and nearly always only the position moved. That shows on the seek bar alone: not on a
 * live channel, not while the controls are hidden, and otherwise once the clock shows another
 * second or the bar has moved a visible step. Work for a picture nobody sees costs video frames.
 */
export function playerViewChanged(shown: PlayerSnapshot, next: PlayerSnapshot, seekBarShown: boolean): boolean {
  if (others(shown) !== others(next) || cueText(shown) !== cueText(next)) return true;
  // The poster stays up until the first frame.
  if ((shown.diagnostics.renderedFrames === 0) !== (next.diagnostics.renderedFrames === 0)) return true;
  if (!seekBarShown || next.isLive) return false;
  return Math.floor(shown.positionSeconds) !== Math.floor(next.positionSeconds)
    || shown.durationSeconds !== next.durationSeconds
    || Math.abs(length(shown) - length(next)) >= 1
    || Math.abs(next.positionSeconds - shown.positionSeconds) * 1000 >= length(next);
}
