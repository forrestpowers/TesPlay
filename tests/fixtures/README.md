`two-audio.m4a` is a generated 0.2-second MP4 audio container with two silent AAC tracks, labelled English and Dutch. It contains no third-party media. It verifies actual container track discovery and validated file track selection without audio/video decoders.

Generated with FFmpeg using two `anullsrc=r=48000:cl=stereo` inputs, `-t 0.2 -map 0:a -map 1:a -c:a aac -metadata:s:a:0 language=eng -metadata:s:a:1 language=nld -movflags +faststart`.

`closed-captions.mpegts` is a generated 9-second MPEG-TS file (96x54 H.264 with B-frames, FFmpeg's `testsrc2` pattern, no sound) that carries CEA-608 closed captions on CC1, CC2 and CC3 in ATSC A/53 SEI messages: roll-up, pop-on and paint-on captions, Spanish characters, and a programme-information (XDS) packet that must not show up as text. It contains no third-party media. It verifies that captions are read from real demuxed packets and put back in presentation order.

Generated with `scripts/make-caption-fixture.mjs`, which writes the caption bytes into an MPEG-2 stream that FFmpeg then re-encodes (`libx264 -bf 2 -a53cc 1`); the commands are at the top of that script.

`fragments.m4a` is a generated 30-second fragmented MP4 (one mono AAC track of a 300 Hz tone, a fragment about every second) laid out as YouTube serves its separate picture and sound files: a `sidx` table near the front and no `mfra` table at the end. It contains no third-party media. It verifies that a jump finds its fragment through that table.

Generated with FFmpeg: `-f lavfi -i "sine=frequency=300:sample_rate=8000" -t 30 -ac 1 -c:a aac -b:a 6k -movflags empty_moov+default_base_moof+dash+global_sidx -frag_duration 1000000`, after which the `mfra` box was cut off the end and the length (30 × 8000) written into the empty duration of `mdhd`.
