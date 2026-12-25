import type { Auth } from './types';

/** Whether the player is closed, waits behind a greeting, or runs. */
export type PlayTurn = 'closed' | 'greeting' | 'playing';
/**
 * Decided once, when the player opens: the next episode or another channel in an open player is not
 * a new start, and a greeting that arrives while something plays does not interrupt it.
 */
export function nextPlayTurn(turn: PlayTurn, playerOpen: boolean, greeting: Auth['greeting']): PlayTurn {
  if (!playerOpen) return 'closed';
  // Without a greeting to show there is nothing to wait for, also when it was withdrawn just now.
  return turn !== 'playing' && greeting?.moment === 'play' ? 'greeting' : 'playing';
}
/** What is left of a greeting after it was shown once more. */
export const greetingShown = (greeting: Auth['greeting']): Auth['greeting'] => greeting && greeting.left > 1 ? { ...greeting, left: greeting.left - 1 } : undefined;
