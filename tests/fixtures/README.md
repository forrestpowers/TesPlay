`two-audio.m4a` is a generated 0.2-second MP4 audio container with two silent AAC tracks, labelled English and Dutch. It contains no third-party media. It verifies actual container track discovery and validated file track selection without audio/video decoders.

Generated with FFmpeg using two `anullsrc=r=48000:cl=stereo` inputs, `-t 0.2 -map 0:a -map 1:a -c:a aac -metadata:s:a:0 language=eng -metadata:s:a:1 language=nld -movflags +faststart`.

`closed-captions.mpegts` is a generated 9-second MPEG-TS file (96x54 H.264 with B-frames, FFmpeg's `testsrc2` pattern, no sound) that carries CEA-608 closed captions on CC1, CC2 and CC3 in ATSC A/53 SEI messages: roll-up, pop-on and paint-on captions, Spanish characters, and a programme-information (XDS) packet that must not show up as text. It contains no third-party media. It verifies that captions are read from real demuxed packets and put back in presentation order.

Generated with `scripts/make-caption-fixture.mjs`, which writes the caption bytes into an MPEG-2 stream that FFmpeg then re-encodes (`libx264 -bf 2 -a53cc 1`); the commands are at the top of that script.

`fragments.m4a` is a generated 30-second fragmented MP4 (one mono AAC track of a 300 Hz tone, a fragment about every second) laid out as YouTube serves its separate picture and sound files: a `sidx` table near the front and no `mfra` table at the end. It contains no third-party media. It verifies that a jump finds its fragment through that table.

Generated with FFmpeg: `-f lavfi -i "sine=frequency=300:sample_rate=8000" -t 30 -ac 1 -c:a aac -b:a 6k -movflags empty_moov+default_base_moof+dash+global_sidx -frag_duration 1000000`, after which the `mfra` box was cut off the end and the length (30 × 8000) written into the empty duration of `mdhd`.

`tones-5.1.ac3` and `tones-5.1.eac3` are generated 0.32-second sound files with a tone of its own in each of the six channels: 500 Hz left, 700 Hz right, 1100 Hz centre, 60 Hz bass, 1700 Hz left surround, 2300 Hz right surround, each 0.12 loud. They contain no third-party media. They verify that TesPlay's own decoder puts every channel on the right side and at the right level of the stereo sound.

Generated with FFmpeg: `-f lavfi -i "aevalsrc=exprs='0.12*sin(2*PI*500*t)|0.12*sin(2*PI*700*t)|0.12*sin(2*PI*1100*t)|0.12*sin(2*PI*60*t)|0.12*sin(2*PI*1700*t)|0.12*sin(2*PI*2300*t)':c='5.1(side)':s=48000:d=0.32" -c:a ac3 -b:a 256k -bitexact` (and `-c:a eac3`).

`dolby-tracks.mka` is a generated 0.2-second Matroska file of a 300 Hz tone with three sound tracks: E-AC-3 "English", DTS "English DTS" (the default) and AAC "Commentary" in French. It contains no third-party media. It verifies which track is chosen and offered with and without the Dolby decoder.

Generated with FFmpeg: `-f lavfi -i "sine=f=300:r=48000:d=0.2" -map 0:a -map 0:a -map 0:a -c:a:0 eac3 -ac:a:0 1 -b:a:0 64k -c:a:1 dca -strict -2 -ac:a:1 2 -b:a:1 384k -c:a:2 aac -ac:a:2 1 -b:a:2 32k -bitexact`, with `-metadata:s:a:N language=… title=…` and `-disposition:a:N` for the names and the default.

`begins-anywhere.mkv` and `begins-once.mkv` are generated 12-second Matroska films without sound (64x36 H.264 at 12 pictures a second, FFmpeg's `testsrc2` pattern) with a full picture in the index every second. In the first, a browser can begin at each of them. In the second, only at the first: some pictures behind the others still look back past them. They contain no third-party media. They verify that a film with nothing near to begin with is noticed after a few places, not after all of them.

Generated with FFmpeg: `-f lavfi -i "testsrc2=s=64x36:r=12" -t 12 -an -c:v libx264 -preset veryslow -crf 45 -pix_fmt yuv420p -x264-params "open-gop=0:keyint=12:min-keyint=12:bframes=2:scenecut=0:info=0" -bitexact -map_metadata -1` (and `open-gop=1`).
