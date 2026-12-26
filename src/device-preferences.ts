/** Player settings remembered in this browser only: a car screen and a phone can differ. */
export const PLAYBACK_STATS_KEY = 'tesplay.playbackStats';
export const HALF_FRAME_RATE_KEY = 'tesplay.halfFrameRate';
export const CAR_MODE_KEY = 'tesplay.carMode';
export type CarModeHeight = 720 | 480;
export type CarModeChoice = CarModeHeight | 'off';
/** The account's car mode default, as stored in its preferences. */
export type CarModeDefault = 'off' | '720' | '480';
// A choice made in the player lasts for that channel only: another channel, or
// the same one opened again later, starts from the account's default. It is
// kept in memory; an earlier version remembered it in the browser, so clear that.
let carModeOverride: { channel: string; choice: CarModeChoice; automatic: boolean; played?: boolean } | null = null;
try { localStorage.removeItem(CAR_MODE_KEY); } catch { /* Nothing stored. */ }
/** The car mode chosen in the player for this channel, or undefined to use the default. */
export function readCarModeOverride(channel: string): CarModeChoice | undefined {
  return carModeOverride?.channel === channel ? carModeOverride.choice : undefined;
}
/** `automatic`: switched on by the player because the channel was struggling, not chosen by the viewer. */
export function writeCarModeOverride(channel: string, choice: CarModeChoice, automatic = false): void {
  carModeOverride = { channel, choice, automatic };
}
/** The viewer picked car mode for this channel in the player; automatic changes leave it alone. */
export function carModeChosenByViewer(channel: string): boolean {
  return carModeOverride?.channel === channel && !carModeOverride.automatic;
}
export function clearCarMode(): void { carModeOverride = null; }
/** The channel plays converted. */
export function carModePlays(channel: string): void { if (carModeOverride?.channel === channel) carModeOverride.played = true; }
/** A car mode that the player switched on by itself and that never played helps nobody (the transcoder may be off): this channel stays as it is. */
export function leaveFailedCarMode(channel: string): void {
  if (carModeOverride?.channel === channel && carModeOverride.automatic && !carModeOverride.played) writeCarModeOverride(channel, 'off');
}
/**
 * Channels whose picture this browser cannot show, or cannot begin with. Converted they play. Finding that out takes
 * some seconds, so it is remembered in the browser, and tried again after two weeks: a channel may change.
 */
export const NEEDS_CAR_MODE_KEY = 'tesplay.needsCarMode';
const NEEDS_CAR_MODE_MS = 14 * 86400_000, MOST_CHANNELS = 200;
let undecodable: Map<string, number> | null = null;
function converted(): Map<string, number> {
  if (undecodable) return undecodable;
  undecodable = new Map();
  try { for (const [channel, until] of JSON.parse(localStorage.getItem(NEEDS_CAR_MODE_KEY) || '[]')) if (typeof channel === 'string' && until > Date.now()) undecodable.set(channel, until); } catch { /* Nothing stored, or nothing that can be read. */ }
  return undecodable;
}
export function needsCarMode(channel: string): void {
  const channels = converted();
  channels.delete(channel); channels.set(channel, Date.now() + NEEDS_CAR_MODE_MS);
  try { localStorage.setItem(NEEDS_CAR_MODE_KEY, JSON.stringify([...channels].slice(-MOST_CHANNELS))); } catch { /* Private browsing: known until the page is closed. */ }
}
/** The size to request for this channel: its own choice first, then the account default. */
export function effectiveCarMode(channel: string, accountDefault?: CarModeDefault): CarModeHeight | null {
  const choice = readCarModeOverride(channel) ?? (accountDefault === '720' ? 720 : accountDefault === '480' ? 480 : (converted().get(channel) ?? 0) > Date.now() ? 720 : 'off');
  return choice === 'off' ? null : choice;
}
/** The identity car mode is tied to: one channel of one connection. What the channel showed earlier (see catchup.ts) goes with it. */
export function carModeChannel(item: { connectionId?: string; type: string; id: string }): string {
  const channel = item.type === 'video' && /^catchup:(\d+):/.exec(item.id)?.[1];
  return channel ? `${item.connectionId || ''}:live:${channel}` : `${item.connectionId || ''}:${item.type}:${item.id}`;
}
/** Chosen since the page was opened. A browser may store nothing (private browsing). */
const chosen = new Map<string, boolean>();
export function readDevicePreference(key: string): boolean {
  try { return chosen.get(key) ?? localStorage.getItem(key) === '1'; } catch { return false; }
}
export function writeDevicePreference(key: string, value: boolean): void {
  chosen.set(key, value);
  try { if (value) localStorage.setItem(key, '1'); else localStorage.removeItem(key); } catch { /* Private browsing. */ }
}
