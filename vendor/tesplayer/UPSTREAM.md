TesPlayer engine and contracts vendored from https://github.com/rdvnit/TesPlayer
Revision: dfd05ae757652353aa38ec186569477419c5e15a.
Only the engine and contracts are included; reference frontend/API and tests are excluded.
UPSTREAM.json records SHA-256 digests for every imported file.
Run npm run check:player to verify the bundle, and npm run build:player to rebuild dist.
Update using npm run sync:player -- --source /path/to/TesPlayer --revision <full-commit-sha>.
The upstream package metadata is preserved unmodified. The owner-authored copy bundled here is distributed under TesPlay's root LICENSE and NOTICE; third-party terms still apply.
Dependency notices: packages/player/LICENSES.md and public/licenses/.

## Local patches

- `packages/player/src/engine.ts`: the dual-input branch also accepts a `growing-fmp4` session with separate `video` and `audio` endpoints, so two sequentially read fragmented-MP4 tracks (YouTube SABR spooled by the TesPlay server) share the dual-input pipeline. `startupDuration` does not scan a continuous source to its end (which would evict its start from the sequential cache); such sources keep an unknown duration until they finish.
- `packages/player/src/engine.ts`: `chooseAudioTrack` prefers the first pairable audio track whose decoder this browser supports when the demuxed primary track (for example AC-3 in IPTV MPEG-TS) is unsupported and no exact file-track selector pins a track. The `UPSTREAM.json` digest for this file covers the patched content; reapply the patch after `sync:player`.
- `packages/player/src/capabilities.ts`: `probeTrackDecoderCapability` re-probes audio flagged `mp4a.40.1` (AAC Main) as `mp4a.40.2`, because browsers reject the Main codec string while decoding the frames as AAC-LC; TesPlay registers a Mediabunny custom decoder (`src/aac-main-decoder.ts`) that performs the same relabel at decode time.
- `packages/contracts/src/player.ts`, `packages/player/src/engine.ts`: optional `halfFrameRate` and `adaptiveFrameRate` policy flags (both off by default). With either, a source faster than 40 fps can present every other frame on an even cadence (`skipForHalfFrameRate`): from the start with `halfFrameRate`, or once 10% of a 120-frame window misses its deadline after warm-up with `adaptiveFrameRate`. Diagnostics gain optional `skippedFrames` and `frameRateMode`. TesPlay exposes `halfFrameRate` as the per-device "Limit to 30 fps" player setting; `adaptiveFrameRate` is not enabled because it did not measurably improve smoothness in testing.
- `packages/player/src/engine.ts`: on an on-demand start or seek with both tracks, audio waits (at most 8 s) until video has decoded its first frame at the start position (`videoReady`, `waitForVideoReady`). Video decodes from the keyframe before that position, seconds of frames on a long-GOP source such as YouTube, while audio is ready at once; without the wait the sound began first and the video dropped the frames it was late for.
- `packages/contracts/src/player.ts`, `packages/player/src/engine.ts`: the `seek` command takes an optional `snapToKeyframe`. The engine then lands on the keyframe nearest the asked time (the one before it or the next one, within 5 s, and on the same side of the current position) so nothing is decoded only to be discarded. TesPlay uses it for skips (buttons, double-tap, arrow keys, phone remote); the seek bar stays exact.
