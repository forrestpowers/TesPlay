# Credits and licenses

## TesPlay

Required Notice: Copyright 2026 rdvnit. TesPlay — https://github.com/rdvnit/TesPlay

The original TesPlay code and the owner-authored TesPlayer engine/contracts bundled here are available under the [PolyForm Noncommercial License 1.0.0](../LICENSE). Keep the [required credit notice](../NOTICE) with copies and modifications. The licenses below continue to govern third-party material.

## Fonts

The interface self-hosts DM Sans (weights 400, 500, 600 and 700) and Manrope (weights 400, 500, 600, 700 and 800). Both are distributed under the **SIL Open Font License 1.1**. The full copyright notices and license texts are included beside the font files and are copied into production builds.

| Font | Copyright | Included license | Official source |
|---|---|---|---|
| DM Sans | Copyright 2014 The DM Sans Project Authors | [LICENSE-DM-Sans.txt](../public/fonts/LICENSE-DM-Sans.txt) | [Google Fonts OFL.txt](https://github.com/google/fonts/blob/main/ofl/dmsans/OFL.txt) |
| Manrope | Copyright 2018 The Manrope Project Authors | [LICENSE-Manrope.txt](../public/fonts/LICENSE-Manrope.txt) | [Google Fonts OFL.txt](https://github.com/google/fonts/blob/main/ofl/manrope/OFL.txt) |

## TesPlayer engine

The user-owned canvas-stream-player source is pinned and retained in `vendor/tesplayer`. Player dependency notices and licenses are shipped in [public/licenses](../public/licenses), including Mediabunny (MPL-2.0), the MPEG audio decoder wrapper (MIT), embedded mpg123 (LGPL-2.1), the AC-3 and E-AC-3 decoder [@mediabunny/ac3](https://github.com/Vanilagy/mediabunny/tree/main/packages/ac3) (MPL-2.0) with embedded FFmpeg libavcodec code (LGPL-2.1-or-later, built without FFmpeg's GPL parts), web-worker (Apache-2.0) and puff (zlib). MPEG audio decoder code and the AC-3 decoder are each emitted as an independent browser file. See [integration notes](tesplayer.md).

TesPlayer's controls use SVG artwork adapted from Mux's [Sutro theme](https://player.style/themes/sutro), distributed under the [MIT license](../vendor/sutro/LICENSE). The canvas playback engine remains canvas-stream-player.

## Sponsor marks

Which parts of a YouTube video are paid promotion comes from [SponsorBlock](https://sponsor.ajay.app), whose viewers mark them. Its data is used under the [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) license. TesPlay asks for it while a video plays and keeps an answer in memory for an hour.
