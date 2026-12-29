import type { VideoDecoderLike } from '@canvas-stream-player/player';

/*
 * The decoder for a title's picture.
 *
 * A browser hands the picture to the device's own decoder where it says it can. Some streams that one
 * refuses all the same, and it shows only at the first picture: a 1080i channel or film, whose pictures
 * are sent as two fields, is refused by Macs and by most graphics chips, while the decoder inside the
 * browser takes it. A <video> element changes over by itself, WebCodecs does not. So as long as nothing
 * has come of the first pictures they are kept, and given to the browser's decoder when they are refused.
 */

const inBrowser = (config: VideoDecoderConfig): VideoDecoderConfig => ({ ...config, hardwareAcceleration: 'prefer-software' });

/** Makes the decoders of one title: the engine asks for a new one after every jump. */
export function pictureDecoders(open: (init: VideoDecoderInit) => VideoDecoderLike = init => new VideoDecoder(init)) {
  let refused = false, failed = false;
  return {
    /** Whether the device's decoder refused this title and the browser's own shows it. */
    get software() { return refused; },
    /** Whether decoding stopped with an error, and no picture has come since. */
    get failed() { return failed; },
    create(asked: VideoDecoderInit): VideoDecoderLike {
      const init: VideoDecoderInit = { output: frame => { failed = false; asked.output(frame); }, error: error => { failed = true; asked.error(error); } };
      let config: VideoDecoderConfig, reason: DOMException | undefined;
      /** What was handed over so far; null once a picture came back, or when there is no other decoder left. */
      let given: EncodedVideoChunk[] | null = refused ? null : [];
      const shown = (frame: VideoFrame) => { given = null; reason = undefined; init.output(frame); };
      let decoder = open({
        output: shown,
        error: error => {
          if (!given) return init.error(error);
          const again = given;
          given = null; reason = error;
          try {
            decoder = open({
              output: frame => { refused = true; shown(frame); },
              // Neither takes it: what the first one said counts.
              error: later => init.error(reason ?? later),
            });
            decoder.configure(inBrowser(config));
            for (const chunk of again) decoder.decode(chunk);
          } catch { init.error(error); }
        },
      });
      return {
        get state() { return decoder.state; },
        get decodeQueueSize() { return decoder.decodeQueueSize; },
        configure(value) { config = value; return decoder.configure(refused ? inBrowser(value) : value); },
        decode(chunk) { given?.push(chunk); return decoder.decode(chunk); },
        async flush() {
          for (;;) {
            const flushing = decoder;
            try { return await flushing.flush(); }
            catch (error) {
              // Refused before the end of a short stream: the other one takes over in this same moment.
              await new Promise(resolve => setTimeout(resolve));
              if (flushing === decoder) throw error;
            }
          }
        },
        close() { given = null; decoder.close(); },
      };
    },
  };
}
