import { EncodedPacketSink, type EncodedPacket, type InputAudioTrack, type InputVideoTrack, type PacketRetrievalOptions } from 'mediabunny';
import { itemKey, type MediaItem } from './types';

/*
 * Films that a browser can begin at their start only.
 *
 * A film is joined part way at one of its full pictures, which its index lists. In most films nothing after such a
 * picture looks back beyond it. Copies of discs and recordings of broadcasts often have, after their first, full
 * pictures only that some behind them still look past, and most browsers do not begin with one of those (see
 * ts-picture.ts). The engine then goes back from one to the one before, looking for one that will do. In such a film
 * it finds the first picture of all: after reading in thousands of places, one after another, it would decode
 * everything from there.
 *
 * So after a few of them the player is told. It has the film opened again at that place with its picture converted,
 * and from then on the server knows that this film needs it (server/title-files.js).
 */

/** How many full pictures are looked at for one to begin with. They are seconds apart, and each is read from its own place in the file. */
const LOOKS = 3;

/** From which second on a film's picture has to be converted: from its first, or from everywhere but its start. */
export type ConvertFrom = 0 | 1;
const known = new Map<string, ConvertFrom>();
export const convertFrom = (item: MediaItem): ConvertFrom | undefined => known.get(itemKey(item));
/** This film could not be begun at `seconds`. False when that was known already, and it came as it is all the same. */
export function cannotBegin(item: MediaItem, seconds: number): boolean {
  const from: ConvertFrom = seconds < 1 ? 0 : 1, before = known.get(itemKey(item));
  if (before !== undefined && before <= from) return false;
  known.set(itemKey(item), from);
  return true;
}

/** Looks for the picture to begin with as the engine asks for it, and says so when there is none near. */
class FilmPictures extends EncodedPacketSink {
  /** One was found at or before the place that was asked for. */
  private found = false;
  constructor(private readonly pictures: InputVideoTrack, private readonly none: (seconds: number) => Promise<void>) { super(pictures); }

  private async begins(packet: EncodedPacket) { return await this.pictures.determinePacketType(packet) !== 'delta'; }

  override async getKeyPacket(seconds: number, options: PacketRetrievalOptions = {}) {
    const any = { ...options, verifyKeyPackets: false };
    let packet = await super.getKeyPacket(seconds, any);
    if (!options.verifyKeyPackets) return packet;
    for (let looks = 1; packet && !await this.begins(packet); looks++) {
      if (looks === LOOKS) await this.none(seconds);
      packet = await super.getKeyPacket(packet.timestamp - 1 / await this.pictures.getTimeResolution(), any);
    }
    this.found ||= !!packet;
    return packet;
  }

  override async getNextKeyPacket(packet: EncodedPacket, options: PacketRetrievalOptions = {}) {
    const any = { ...options, verifyKeyPackets: false };
    let next = await super.getNextKeyPacket(packet, any);
    if (!options.verifyKeyPackets) return next;
    for (let looks = 1; next && !await this.begins(next); looks++) {
      if (looks === LOOKS) {
        // For a skip the engine wants to know the one after the place as well. The one before will do.
        if (this.found) return null;
        await this.none(packet.timestamp);
      }
      next = await super.getNextKeyPacket(next, any);
    }
    return next;
  }
}

/**
 * For the engine, in place of its own way to read a film's pictures. `none` hears of a place that has nothing near to
 * begin with; when it returns, the search goes on.
 */
export const filmPictures = (none: (seconds: number) => Promise<void>) =>
  (track: InputAudioTrack | InputVideoTrack) => track.isVideoTrack() ? new FilmPictures(track, none) : new EncodedPacketSink(track);
