# Using TesPlay

[Back to the README](../README.md)

## Tesla rear screen

Launch your deployed TesPlay URL from a link in a YouTube video description: use your own video (**Private recommended**), open it in the Tesla rear-screen YouTube app, expand the description and tap the website link. For a private video, sign into an account allowed to view it. Follow the [rear-screen walkthrough and screenshots](../README.md#on-the-rear-screen) for the full setup.

On a Tesla browser reporting 1280 × 720 (measured Model 3 rear-browser size) or 1280 × 800 (supplied panel specification), TesPlay opens the Soft Glass phone-remote screen automatically. Detection uses the reported display size and pixel ratio, including CSS-pixel rounding, rather than the browser viewport. A desktop or tablet at the same resolution keeps the regular interface; other Tesla display resolutions also keep it.

Scan the QR on your phone. A signed-out screen asks you to sign in and approve it on the phone, then opens that phone's remote automatically. An authorized screen pairs a guest phone directly. Once connected, the QR disappears and a short icon guide, connection indicator and Disconnect remote button appear. Media selection and playback controls stay on the phone; video fills the rear-screen page. Disconnect stops playback, revokes guest remotes and replaces the pairing code. Some browser versions require one tap to enable sound. Exact vehicle-model identification and the browser's surrounding system UI remain firmware-dependent; verify the flow on the actual rear screen.


## QR login and account settings

On the screen choose **Sign in with your phone**, scan the QR, sign in on the phone if necessary, compare the six-digit code, and explicitly approve the screen. The code expires after five minutes and works once. The QR contains a short-lived approval credential, not your password. It is rendered locally; no QR service receives it. First-time owners can create their account on the phone using the server setup token before approving the screen.

In **Settings → Your connections → Set up with QR**, scan to open account settings on your phone. Add or edit provider URLs, passwords and playlists there. Your screen refreshes the connections while the setup panel is open. Empty secret fields on an edit preserve saved values. Changing a Google OAuth client requires fresh consent for that client.

Both devices must reach the same installation. A QR containing `localhost` or `127.0.0.1` cannot connect a phone to your Mac: publish the installation and set `PUBLIC_URL=https://media.example.com`, or configure a reachable LAN address for local testing. Any existing Cloudflare Access login remains required on both devices. QR login authenticates TesPlay; it does not bypass the outer Access layer.

**Watch history** includes started and completed titles for the selected profile. Progress is checkpointed during playback, pauses and leaving the player. **Settings → Play next episode automatically** defaults on and is saved to your account. Xtream episode metadata determines the next episode across seasons, including when resumed from history. There is a five-second countdown with a **Stay here** option.

When the connection goes away on the road, what has been loaded plays on. Then the player says **Waiting for the connection** and goes on by itself once it is back; a channel returns to what is on the air by then, a film to where it stopped.

Many IPTV accounts allow one stream at a time. Then the screen where something was chosen last plays, and the other one says **Another screen started watching** once it has played what it had ready. **Try again** brings the stream back there. The same message in other words (**The provider keeps ending this stream**) means that another app on the account keeps taking it.

Existing accounts keep using the original database filename, session cookie and Docker volume name. These internal names are retained deliberately so the TesPlay rename does not create a fresh installation or sign out saved accounts.


## Home screen

Home shows your libraries, Continue watching rows (one for your IPTV provider, one for YouTube and one for anything else), the rows from each connection, My list and a YouTube shortcut. Choose **Customize home** to move sections up or down or hide them, then **Done**. The arrangement is saved to your account and used on every screen; **Reset to default** restores the original order. New rows, such as a newly starred subscription, appear in their default place.

## Libraries, playlists and shared accounts

Home keeps the last successful preview across page reloads. IPTV and playlist catalogs persist encrypted on the server. Lists of the connections you use are fetched again in the background once they are 12 hours old (`CATALOG_REFRESH_HOURS`; 0 turns this off): one at a time, and not while anyone is watching. The saved list is shown until the new one is complete, and stays when the provider answers with an error, an empty list or less than half of what it had. The episodes of a series you open are brought up to date when they are more than three hours old. **Refresh** fetches everything at once. IPTV Home previews prefer recent titles with artwork supplied by the provider and show each film once, in the copy that plays most easily; Movies and Series keep the complete collection.

Search puts the exact title first, then titles that begin with what you typed, then those that contain it; within each group the newest comes first. Accents, punctuation and prefixes such as "4K:" make no difference, the words may come in any order, and a year after the title narrows it down ("dune 2021").

Settings uses an overview dashboard for connections, authorized browsers, profiles and playback preferences. The compact browser table marks the current browser and lets you revoke access. The phone remote fits the viewport; Browse and Queue scroll inside the fixed header and bottom menu.

Movies, Series and Live TV combine supported libraries from connected services, with a connector filter beside search. Posters, contained channel logos and wide YouTube thumbnails follow their source. Star sidebar categories to keep them first.

In **YouTube → Subscriptions**, star channels to show their newest-first rows in **For you** and on Home. The add button saves videos to **YouTube → Playlists → Watch playlist** in order. **Play all** starts the first video; TesPlayer advances after its five-second countdown. This is a saved TesPlay playlist, separate from Google-owned playlists. Existing YouTube favorites migrate into it.

The owner manages people in **Settings → Household accounts**: create an account, share selected connectors and content types, restrict IPTV categories, reset passwords, or disable access. Each account can also add and manage its own connections under **Settings → Connections**, alongside the libraries shared with it. Personal connections stay private to that account; shared connections can only be edited or reauthorized by their owner. Shared credentials remain encrypted on the server. Each account has independent profiles, history, stars and playlists. Password resets/disable revoke sessions and approved sign-in QR codes. Every account, the owner included, changes its own password in **Settings → Account → Change password**; that device stays signed in and the account's other browsers and screens are signed out. A forgotten owner password is reset on the server with `scripts/reset-password.mjs` (see [deployment](deployment.md#reset-a-forgotten-password)). Changing grants takes effect on ongoing media requests too. Multiple accounts can stream independently, within the connected provider’s own simultaneous-stream allowance.

Anonymous visitors see only the QR/password login screen; private catalog, account and playback APIs require authentication.


## Rear screen troubleshooting

Open `/?screen-check=1` on the vehicle screen to see its browser identity, CSS screen size, pixel ratio and page dimensions. This opt-in page sends only those readings to the server log under `tesplay-screen-check` and displays a check code. Normal visits do not send diagnostic reports. The scaled pixel estimate is not a hardware measurement, particularly when page zoom is enabled. Rear mode recognises either the `Tesla` or `QtCarBrowser` browser identifier and still requires the specified display resolution.


## Title details and episodes

Click a poster/title or its **ⓘ** to open the cinematic information modal, with artwork and title above the synopsis and playback settings. Choose audio, subtitles, quality and whether to start over before pressing Play. The play overlay starts that title directly. For a series, tap the **S/E** button to expand the floating season and episode number grids. Selecting an episode prepares its settings without playing it, and **Play S2 · E4** starts the selected episode. A resume indicator shows its current watch time. Phone browsers use a compact bottom sheet with a small poster, expandable summary and tappable audio/subtitle/quality rows. Play remains visible while the content scrolls. The player has audio selection beside subtitles, previous/next controls beside play/pause, and the same floating picker below the picture. The phone remote uses its season rail. Previous/next follow series order or the saved Watch playlist.

Available tracks depend on the source. Direct files expose their container audio tracks; HLS exposes advertised audio, subtitle and quality renditions. Unsupported/absent tracks are not manufactured.

### Closed captions on live TV

North American channels carry closed captions inside the picture itself (CEA-608, the "CC1" to "CC4" a television offers). The player reads them as the channel plays. Open **Subtitles** in the player (the captions button): each caption channel the stream has shown text on is listed as **Closed captions CC1**, **CC3** and so on. CC1 is the programme's main language; CC3 is usually a second language such as Spanish. A channel appears in the list a moment after its first caption arrives, so the list can be empty for the first seconds, during silence, or on channels that send none.

Captions are drawn as a television draws them: on the broadcaster's 32-column grid, so roll-up captions grow from the left and pop-on captions keep their centring.

Choosing a caption channel turns subtitles on for the profile and remembers the channel in this browser. From then on captions come up by themselves on every channel that has them, on the remembered channel if the stream carries it, otherwise on the one it does carry. **Off** turns that off again.

Captions also work in car mode. A picture that is passed through keeps them as they are; a picture that is converted keeps them when the transcoder runs FFmpeg 6.1 or newer (the transcoder image does).

### Catch-up TV

Some providers keep what a channel has shown for a few days. When yours does, Live TV has a **Catch-up** entry above the categories with the channels that do, and each card says for how many days. Choose a channel to see its programs by day: tap one to play it from its beginning, or on the program that is on now choose **Watch live** or **From the start**. The same list opens with **Catch-up** below a channel's card, with the button beside its name in the **Guide**, with the calendar button at the top of the player, and on the phone.

A past program has a time line to jump on. The buttons beside play lead to the program before and after it, and the next one follows by itself after the five-second countdown, like an episode. Where you stop is kept: the program is under **Continue watching** until its channel does not keep it any more. A program that is still on can be watched up to about three minutes ago.

Where the guide says nothing about a day, the list offers times instead, one for every hour. The guide of many providers forgets a program after some hours. TesPlay therefore asks for it once a day, one channel after the other and never while someone is watching, and remembers what was on for a month at most; the days before the first time show times only. `CATALOG_REFRESH_HOURS=0` turns this off as well, and only what you look at is remembered.

Car mode and the choice of sound tracks work as on the channel itself. The provider counts a past program as one stream of your account, like a channel, and some go on counting it for a few minutes after it was closed. TesPlay therefore asks as rarely as it can: a short jump, back or ahead, usually plays from what it has read already. That is kept in the server's memory while the program is open, up to 80 MB for each viewer.

Catch-up needs an Xtream connection. If past programs do not play, `docker exec tesplay node --no-warnings scripts/iptv-service-report.mjs` shows what the provider's archive answers, among other things about the service. It prints neither its address nor your login.

### Home security

The server owner can watch the cameras at home. In **Settings → Home security** give each a title and its rebroadcast address, which begins with `rtsp://` or `rtsps://`. The cameras belong to the profile you enter them in: no other profile and no other account sees them. Once saved, an address is stored encrypted and never shown again, only the host it leads to; leave the field empty to keep it.

Home shows the cameras with a picture that is at most half a minute old when the page opens, and gets new ones every minute while it is in sight and nothing plays. The **Security** page shows them all. The picture comes from the screenshot address, made small for mobile data, or from the stream when a camera has none. Tap a camera to watch it; the buttons beside play lead to the one before and after it. The quality menu offers **Native**, **720p** and **480p**, and begins with your car mode setting.

This needs the transcoder, in the same network as the cameras (see [deployment](deployment.md)). H.264 passes through as it is, unless a smaller size is chosen; H.265 is always converted, to 1080p at most.

With **Scrypted**, open a camera, choose **Streams** and copy the **RTSP Rebroadcast Url**, with the Scrypted server's own address in place of `localhost`. Most cameras have a smaller H.264 stream too: its address saves both data and conversion. Scrypted can also make one itself, under **Synthetic Streams**, and that has a rebroadcast address as well. For the screenshot, Scrypted's Webhook plugin gives an address for `takePicture`; the ones of its Snapshot plugin need a Scrypted login.

#### Home Assistant

What Home Assistant knows about the place a camera looks at can be on its picture. In **Settings → Home security** enter Home Assistant's address, such as `http://192.168.1.10:8123`, and a long-lived access token, which you make in Home Assistant in your profile, under **Security**. TesPlay tries them at once and says what is wrong. Then give each camera its entities: type an ID such as `cover.garage_door` or choose one from the list, and save the cameras. Up to 12 fit one camera.

While you watch the camera, each entity shows its state, at most five seconds old, and what can be done with it now: covers and valves open, close and stop, locks lock and unlock, lights, switches, fans, sirens and humidifiers go on and off, buttons, scenes and scripts run. Other kinds, such as sensors, are only shown. A garage door, a gate or another door, a valve, a siren, unlocking, buttons and scripts ask for a second tap within five seconds. In full screen the entities come and go with the controls.

The token gives access to all of Home Assistant, so it is stored encrypted, never shown again and sent to no other address than the one it was entered for. TesPlay uses it for the entities you assigned and those actions only. They belong to your profile like the cameras: no other profile or account sees or uses them. A user of its own in Home Assistant, without administrator rights, keeps the token's reach smaller.

### Subtitles and sponsors on YouTube

**Subtitles** in the player lists a YouTube video's own subtitles and the automatic ones, with the languages you read first. YouTube is asked for a subtitle file only when you choose it, and the video never waits for it. The choice stays on for the next titles, like the subtitle setting in **Settings → Playback**. Live broadcasts have none here, and YouTube's machine translations are not offered: YouTube refuses those to servers.

Paid promotion inside videos is skipped where viewers have marked it for [SponsorBlock](https://sponsor.ajay.app). The player says so for a few seconds, with **Go back** to see that part after all. Going ten seconds back into it, or dragging the time bar there, plays it too. Only parts marked as paid sponsors are skipped, not what makers say about their own things, and marks made before a video was edited are ignored. Switch it off under **Settings → Playback → Skip sponsors on YouTube**; the choice is saved to your account. The TesPlay server asks SponsorBlock, with a short code that a great many videos share, so it does not learn who is watching or which video.

Account creation includes **Playback defaults** for audio language, subtitles and quality. Change them later under **Settings → Playback** for the selected profile. Direct playback applies these defaults, and the information modal preselects the matching available options. A title's selections take priority. Missing languages fall back to the source's audio or no subtitles; unavailable HLS resolutions use the nearest supported quality, and direct files retain their original resolution. Existing profiles keep their subtitle preferences while audio and quality begin at Automatic / Auto.


**Settings → Content → Hide YouTube Reels / Shorts** applies across Home, Highlights, YouTube, search, saved lists, history and phone browsing. It is saved to your account and shared across profiles and browsers. YouTube videos with known duration up to three minutes are hidden, including ordinary short uploads; explicitly marked Shorts are also hidden, while videos with unknown duration may remain visible. Hidden saved items are retained and return when you turn the setting off. Automatic queue navigation skips hidden videos without interrupting current playback. An existing browser choice is imported once when the account has no saved choice.
