// A channel that does not answer.
//
// Channels made for single events are in a provider's list all year, and between events there is
// nothing on them. Some panels then leave the question for the channel's playlist without any
// answer, and its viewer would wait a minute or two without a word. Asked for the same channel as one
// continuous stream, they say at once that there is none. So when a playlist takes its time, that is
// asked as well. A channel that works can need some seconds, too: it is not disturbed by that, and
// goes on being waited for.
import { setTimeout as delay } from "node:timers/promises";

/** A playlist that has not come by now makes the server ask why. */
export const SILENT_MS = 2500;
/** From then on it gets this much longer. Panels that start a channel on demand allow it about 20 seconds in all. */
export const PATIENCE_MS = 17_500;

export const OFF_AIR = "This channel is off the air right now.";
export const NOTHING_SENT = "Nothing is coming from this channel. It may be off the air right now.";

/**
 * Resolves with what to tell the viewer of a channel whose playlist does not come, as soon as that is clear.
 * `asStream(signal)` asks the provider for the channel's stream: it resolves with the status of the answer,
 * or with null when it may not be asked for.
 */
export async function explainSilence(asStream, signal, patience = PATIENCE_MS) {
  const waited = delay(patience, NOTHING_SENT, { signal });
  const answered = asStream(signal).then((status) => [404, 410].includes(status) ? OFF_AIR : waited, () => waited);
  return Promise.race([answered, waited]);
}
