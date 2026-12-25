import { AudioSample, CustomAudioDecoder, registerDecoder } from 'mediabunny';
import type { AudioCodec, EncodedPacket } from 'mediabunny';
import workerUrl from './dolby-worker?worker&url';
import type { DolbyAnswer, DolbyCodec, DolbyWork } from './dolby-worker';
import type { MediaItem } from './types';
import { itemKey } from './types';

/*
 * Dolby Digital (AC-3) and Dolby Digital Plus (E-AC-3) sound, which browsers do not decode. Half of the
 * films at an IPTV provider have it beside a picture the browser can show. Decoded here, they play as
 * the files they are; without it the server has the transcoder convert them.
 *
 * The decoder (about 225 KB as sent) runs in a worker of its own, started when a title first needs it.
 */

/** Nothing heard from a decoder that is being fetched for this long: give up on it. */
const LOAD_MS = 20_000;
/** After it could not be loaded, titles are converted for this long before it is tried again. */
const REST_MS = 10 * 60_000;
/** The smallest module that uses the 128-bit instructions the decoder is built with. */
const SIMD = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);

type Decoder = { ask(work: DolbyWork, move?: Transferable[]): Promise<DolbyAnswer>; stop(reason: Error): void };
let running: Promise<Decoder> | null = null, supported: boolean | undefined, restUntil = 0;
/** Titles whose sound it could not decode, for as long as this page is open. */
const refused = new Set<string>();
/** The title in the player, and what it does when the sound cannot be decoded after all. */
let playing: { item: MediaItem; failed: () => void } | null = null;

/** Whether this title's Dolby sound is to be decoded here. */
export function decodesDolby(item: MediaItem): boolean {
  try { supported ??= typeof Worker !== 'undefined' && WebAssembly.validate(SIMD); } catch { supported = false; }
  return supported && Date.now() >= restUntil && !refused.has(itemKey(item));
}
/** From now on this title is played the way it was before there was a decoder here. */
export function refuseDolby(item: MediaItem): void { refused.add(itemKey(item)); }
/** The player's announcement of the title it opens, whose Dolby sound is decoded here from now on; returns the way to end that. */
export function playDolby(item: MediaItem, failed: () => void): () => void {
  const title = playing = { item, failed };
  return () => { if (playing === title) playing = null; };
}

async function start(): Promise<Decoder> {
  const worker = new Worker(workerUrl, { type: 'module' });
  const waiting = new Map<number, { resolve(answer: DolbyAnswer): void; reject(reason: Error): void }>();
  let asked = 0, stopped: Error | null = null;
  const stop = (reason: Error) => {
    if (stopped) return;
    stopped = reason; running = null;
    worker.terminate();
    for (const { reject } of waiting.values()) reject(reason);
    waiting.clear();
  };
  worker.onmessage = ({ data }: MessageEvent<DolbyAnswer>) => {
    const request = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error === undefined) request?.resolve(data); else request?.reject(new Error(data.error));
  };
  worker.onerror = event => { event.preventDefault(); stop(new Error(event.message || 'The Dolby decoder could not be loaded.')); };
  const decoder: Decoder = {
    stop,
    ask: (work, move = []) => new Promise((resolve, reject) => {
      if (stopped) return reject(stopped);
      waiting.set(asked, { resolve, reject });
      worker.postMessage({ ...work, id: asked++ }, move);
    }),
  };
  const timer = setTimeout(() => stop(new Error('The Dolby decoder took too long to load.')), LOAD_MS);
  try { await decoder.ask({ type: 'ready' }); return decoder; }
  catch (error) { stop(error as Error); throw error; }
  finally { clearTimeout(timer); }
}

/** Gets the decoder ready; false when it cannot be had, and titles are to be converted instead. */
export async function loadDolbyDecoder(): Promise<boolean> {
  try { await (running ??= start()); return true; }
  catch (error) {
    running = null; restUntil = Date.now() + REST_MS;
    console.warn('[TesPlayer] Dolby decoder unavailable', error instanceof Error ? error.message : error);
    return false;
  }
}

/** Fetches the decoder's file into the browser's cache, once the page has nothing better to do. */
export function fetchDolbyDecoder(): void {
  if (document.head.querySelector(`link[href="${workerUrl}"]`)) return;
  document.head.append(Object.assign(document.createElement('link'), { rel: 'prefetch', href: workerUrl }));
}

class DolbyDecoder extends CustomAudioDecoder {
  private readonly title = playing;
  private decoder: Decoder | null = null;
  private number = 0;

  // A browser that has a decoder of its own uses that one for a title refused here.
  static override supports(codec: AudioCodec): boolean { return (codec === 'ac3' || codec === 'eac3') && !!playing && decodesDolby(playing.item); }

  async init(): Promise<void> {
    await this.guard(async () => {
      this.decoder = await loadDolbyDecoder() ? await running : null;
      if (!this.decoder) throw new Error('The Dolby decoder is not there.');
      this.number = (await this.decoder.ask({ type: 'open', codec: this.codec as DolbyCodec })).decoder!;
    });
  }

  async decode(packet: EncodedPacket): Promise<void> {
    await this.guard(async () => {
      const bytes = packet.data.slice().buffer;
      const { sound } = await this.decoder!.ask({ type: 'decode', decoder: this.number, packet: bytes }, [bytes]);
      if (sound) this.onSample(new AudioSample({ data: sound.samples, format: 'f32-planar', numberOfChannels: 2, sampleRate: sound.rate, timestamp: packet.timestamp }));
    });
  }

  async flush(): Promise<void> { await this.guard(async () => { await this.decoder!.ask({ type: 'flush', decoder: this.number }); }); }

  close(): void { void this.decoder?.ask({ type: 'close', decoder: this.number }).catch(() => { /* It has stopped already. */ }); }

  /** The player opens the title another way when this fails, so its engine is left waiting rather than told. */
  private async guard(work: () => Promise<void>): Promise<void> {
    try { await work(); }
    catch (error) {
      // After a crash nothing in the worker can be trusted: the next title starts a new one.
      this.decoder?.stop(error as Error);
      if (!this.title) throw error;
      if (this.title === playing) {
        console.warn('[TesPlayer] Dolby sound could not be decoded', error instanceof Error ? error.message : error);
        this.title.failed();
      }
      await new Promise(() => {});
    }
  }
}

let registered = false;
export function registerDolbyDecoder(): void {
  if (registered) return;
  registered = true;
  registerDecoder(DolbyDecoder);
}
