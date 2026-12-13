# Changelog

## Unreleased

- The sign-in form tells on-screen keyboards not to capitalise, autocorrect or spell-check the username and password, including when the password is shown. A refused sign-in now writes one line to the server log saying why (no matching account, wrong password for which account, disabled account, or a password that begins or ends with a space) and which browser it came from. The name typed is not repeated in the log, in case it was a password.
- Live TV has a program guide view. A Cards/Guide switch beside the search box chooses between the usual channel cards and a guide: channels down the left, the next four hours across, the program on air highlighted with a "now" line. Tap a channel or the program on now to watch; tap a later program for its description. Schedules come from the IPTV provider (Xtream `get_short_epg`) only for the channels on screen, about 15 at a time in one request; the server asks the provider for at most six at once and keeps each schedule for 15 minutes. The choice of view is remembered in each browser. M3U playlists show channels without a guide.
- IPTV movie and series posters hosted on TMDB (`image.tmdb.org`) are fetched at card size (342 px wide) instead of the provider's full-size original: about 15 KB per poster instead of 100 to 500 KB. Episode pictures use TMDB's 300 px size, and a series' details page shows its TMDB backdrop (1280 px) instead of an enlarged poster. Pictures on other hosts are unchanged.
- The bottom bar shows the Movies and Series icons when those tabs are selected. Those buttons appear only after the IPTV connection loads, and the selection highlight drew icons from a set prepared before they existed, so it showed an empty dark capsule.
- Removed the poster thumbnails and artwork caching added earlier this week; posters and logos are relayed from the provider as before.
- YouTube starts and seeks no longer stall for 10 to 35 s. YouTube sometimes trickles one connection to a datacenter server, or closes it part way, and TesPlay waited it out, holding back even the first bytes until the whole 2 MB opening read had arrived. Each YouTube read now watches its speed and, if it falls under 4 Mbps or ends early, continues from where it got to on a fresh connection; the opening bytes reach the player as they arrive. Measured against real YouTube from a datacenter address: worst start 15.4 s before and 3.8 s after, worst seek 11.9 s before and 4.9 s after.
- YouTube phone sign-in works again. YouTube's TV page began answering with about 17 KB of response headers, more than Node's fetch accepts (16 KB), so starting a sign-in failed with a server error. The server now accepts up to 256 KB of response headers on its outgoing requests.
- The transcoder no longer re-encodes pictures that need no work. A live channel or IPTV title that is already H.264 and light enough for the car mode size passes through untouched (only its sound is converted), a title whose sound plays as it is skips the transcoder altogether, and an H.264 title with AC-3 or DTS sound keeps its full picture. `TRANSCODE_PASSTHROUGH=off` restores converting everything.
- HDR movies are converted with their colours mapped to ordinary 8-bit, on the GPU where the driver can and on the processor otherwise, instead of coming out grey and flat.
- Player settings lose the Quality button (IPTV streams have one quality) and playback speed, on the screen and the phone remote. Car mode's off choice is now called Native, in the player and the account default.
- Removed code left from features that are gone: the Plex playback-options and next-episode endpoints, the `/api/v1/media` alias, subtitle-file, inline-playlist and Drive-header branches of the media proxy, the Stremio source setting, Plex audio, quality and section fields, `SERVER_NAME` (unused), `shared/video-formats.json`, `.env.test.example`, and about 700 lines of unused CSS.
- Movies and episodes play as soon as they are tapped; only a series opens its details page, to choose an episode.
- My List is split by kind (Live TV, Movies, TV shows, YouTube), on its page and as separate rows on Home. A saved Home arrangement gives each list the old My List row's place and hidden state.
- The player adapts on its own when a stream struggles (it stalls twice within 90 s, once for 6 s, or drops 30% of its frames): YouTube on Auto steps down one size (no smaller than 360p, shown as "Auto · 480p") and back up after three calm minutes; a live IPTV channel turns on car mode 720p, then 480p. A short notice says what changed. Sizes and car mode chosen in the player are left alone.
- Skips (the ±10 s buttons, double-tap, arrow keys and the phone remote) land on the nearest keyframe, so the picture shows sooner; the seek bar still goes to the exact time.
- Seeking a YouTube video (or any movie or episode) no longer starts the sound before the picture: audio waits until the first frame at the new position is decoded, instead of video catching up by dropping frames.
- Live TV, Movies and Series open the IPTV library of that kind directly, with the categories chosen for it in the sidebar (no All connections step). Movies and Series were blank with `IPTV_ON_DEMAND=1`; they now list the titles.
- YouTube: **Settings → Resolution** in the player lists the H.264 sizes YouTube offers for the video (up to 1080p, 60 fps where that is all a size has) beside **Auto**. The size comes straight from YouTube (no transcoding), the video reopens where it was, and the choice is remembered on that screen.
- YouTube connects only by signing in with your phone: the Data API key and Google web sign-in modes are gone, with `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`. An older connection that used them asks for the phone sign-in, which replaces its old settings.
- Removed features nothing used: Plex, Stremio, Google Drive and server folder connections (an existing one is listed as no longer supported and can be removed), radio search, phone video uploads and pasted video links, Paste subtitles and Rotate picture in the player, the YouTube card on Home, and the Cloudflare tunnel profile and analytics script allowance.
- IPTV shows live TV only: its movies and series (mostly H.265, which the car cannot play without transcoding) are gone from Home, the IPTV library, category setup and sharing. `IPTV_ON_DEMAND=1` brings them back. The Movies and Series tabs appear only when a connected library can fill them.
- Stremio is no longer offered for new connections for now (Home, Connections and the sign-in page); existing Stremio connections keep working.
- Tapping a YouTube video plays it straight away; the details page with audio, subtitle and quality choices is gone for YouTube, which has nothing to choose there.
- Faster starts: signed-in YouTube links are no longer test-read before playback, the first bytes of each track are fetched while the answer travels to the player, resolved links are reused for up to 30 minutes, and the signed-in player client is prepared when the YouTube tab opens. The app's scripts and styles are served compressed (brotli or gzip) with year-long caching, the player code loads in the background after sign-in, and player preferences are requested alongside the stream instead of before it.
- YouTube **Sign in on this screen**: Google's TV device-code flow (enter a short code at google.com/device on your phone) signs the server in to YouTube's InnerTube API through `youtubei.js`. The YouTube hub gains a real **Home** tab, newest uploads from all subscriptions, account watch history, quota-free search, channel and playlist browsing. Works out of the box with YouTube's own TV-app client; your own Google OAuth client of type “TVs and Limited Input devices” is optional (per connection or `GOOGLE_TV_CLIENT_ID` / `GOOGLE_TV_CLIENT_SECRET`).
- YouTube connects only by signing in with your phone: the Data API key, web OAuth client and custom TV OAuth client options are gone from the app. Older Data API connections keep working until edited; `GOOGLE_TV_CLIENT_ID` still works for server owners.
- Adding YouTube from Connections opens the full-screen phone sign-in (code plus QR for google.com/device) instead of the connection form, and a connection left half-way through sign-in is reused.
- Crunchyroll is no longer listed, and Plex is no longer offered for new connections; existing Plex connections keep working.
- Signed-in YouTube live broadcasts play without yt-dlp: the older TV client lists one URL per track that serves numbered segments, and the server relays the H.264 and AAC tracks as growing fragmented MP4 starting a couple of segments behind the live edge. Works from datacenter addresses where yt-dlp is refused.
- Signed-in YouTube playback asks for the player response as an older TV app version (5.x), which still answers with plain H.264 and AAC URLs where the current TV versions return SABR-only data; the stream plays by byte range with instant seeking, from datacenter addresses too. SABR stays as the fallback.
- Signed-in YouTube playback through SABR (YouTube's server-side adaptive streaming, via `googlevideo`): the server spools H.264 and AAC tracks to `DATA_DIR/youtube-cache`, indexed by their `sidx` so TesPlayer plays them by byte range with seeking and a known duration; parts not yet downloaded restart the stream at that time. Works from addresses YouTube refuses anonymously. `YOUTUBE_SABR=auto|prefer|off`.
- YouTube plays at 720p30 by default (`YOUTUBE_MAX_HEIGHT` raises the ceiling); video selection prefers 30 fps over 60 fps before resolution, and the plain original soundtrack over dubbed, compressed or voice-boosted copies.
- Optional `pot` Compose profile with a proof-of-origin token provider (`YOUTUBE_POT_PROVIDER_URL`) for servers on datacenter addresses; the InnerTube path and the yt-dlp resolver both use it.
- YouTube playback resolves streams through InnerTube first (signed-in TV client, then an anonymous visionOS client with page visitor data): best H.264 track at or below 1080p plus AAC audio, re-chunked into bounded byte ranges by the media proxy. yt-dlp remains the fallback and the live-stream path.

## 0.2.2 — 2026-11-05

- Watch History opens with the 20 most recent titles and shows 20 more at a time.
- Docker Compose groups the services under `tesplay` and reuses the existing named data volume.

## 0.2.0 — 2026-11-04

Initial versioned source release of TesPlay, a self-hosted media hub for the Tesla browser.

- Connected-library browsing for Plex, IPTV, Google Drive, Stremio addons, YouTube and radio, subject to source requirements.
- TesPlayer canvas playback, profiles, saved lists, history, resume and episode navigation.
- QR sign-in, paired phone controls and temporary phone-video upload/conversion.
- Native Node.js and Docker Compose setup with SQLite persistence and encrypted connection credentials.
- Maintainer-reported compatibility with six Intel/AMD Tesla configurations; see [tested vehicles](docs/compatibility.md).
- Paid subscription features removed; noncommercial source licensing and attribution requirements documented.
- Public-facing documentation, demo screenshots and community issue-reporting guidance.

Bring your own authorized media and service accounts. Use only while safely parked in Park. See the [README](README.md) for capabilities, current limits, installation and license terms.
