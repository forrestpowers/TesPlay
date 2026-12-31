import type { LiveStart } from "./live-start";
import type { YouTubeFormat } from "./youtube-formats";
export type MediaItem = {
  id: string;
  connectionId?: string;
  title: string;
  type: "movie" | "series" | "episode" | "live" | "folder" | "video" | "audio";
  source: string;
  poster?: string;
  backdrop?: string;
  description?: string;
  year?: string;
  duration?: number;
  category?: string;
  categoryLabel?: string;
  accessCategory?: string;
  playbackUrl?: string;
  externalUrl?: string;
  subtitle?: string;
  channelId?: string;
  publishedAt?: string;
  addedAt?: string;
  providerType?: string;
  /** A camera that something in Home Assistant is assigned to. */
  homeEntities?: boolean;
  contentKind?: string;
  /** How many watch a YouTube broadcast that is on air, as YouTube writes it ("5.2K"). */
  viewers?: string;
  /** How often a YouTube video was watched, as YouTube writes it ("9.7K"). */
  views?: string;
  artwork?: "poster" | "logo" | "thumbnail";
  watched?: boolean;
  resumeSeconds?: number;
  unavailable?: boolean;
  unavailableReason?: string;
  /** For how many days a channel, or the channel a past program was on, keeps what it has shown (see catchup.ts). */
  catchupDays?: number;
  seriesId?: string;
  seasonNumber?: number;
  episodeNumber?: number;
};
export type Profile = { id: string; name: string; color: string };
export type Auth = {
  scope?: "full" | "remote";
  deviceMode?: "browser" | "screen" | "remote";
  remoteRoomId?: string | null;
  setupRequired: boolean;
  user: { id: string; name: string; email: string | null; username: string; role: "owner" | "member"; canManageConnections?:boolean } | null;
  profiles: Profile[];
  activeProfileId: string | null;
  /** The server owner left a greeting: shown on opening the app or before something plays, `left` more times. */
  greeting?: { id: string; moment: 'open' | 'play'; left: number };
};
export type Connection = {
  id: string;
  type: string;
  name: string;
  createdAt: string;
  configured: boolean;
  authMode?: "innertube";
  oauthAuthorized?: boolean;
  summary?: string;
  shared?: boolean;
  access?: Grant;
  loadedCategories?: string[] | null;
  /** IPTV only: whether the server offers the provider's movies and series (IPTV_ON_DEMAND). */
  onDemand?: boolean;
};
export type Grant = { connectionId: string; kinds: string[]; categories: string[] | null };
/** A starred IPTV category, or a favorite YouTube channel with its picture once the server knows it. */
export type Starred = { connectionId: string; kind: "channel" | "category"; id: string; title: string; thumbnail?: string };
export type Library = {
  stars?: Starred[];
  /** How often each live channel is started and for how long it plays (by item key), recent use weighted more. */
  channelUse?: Record<string, { plays: number; seconds: number }>;
  queue?: MediaItem[];
  favorites: MediaItem[];
  progress: {
    item: MediaItem;
    seconds: number;
    duration: number;
    updatedAt: string;
  }[];
};
export type Preferences = { autoPlayNext: boolean; hideYouTubeShorts?: boolean; /** Paid parts of YouTube videos; on until switched off. */ skipSponsors?: boolean; carMode?: 'off' | '720' | '480'; homeLayout?: { order: string[]; hidden: string[] } | null };
export type PlayerPreferences = { audioLanguage: string | null; subtitleLanguage: string | null; subtitlesEnabled: boolean; qualityId: 'auto' | '1080p' | '720p' | '480p' };
export type PlaybackSettings = { audioTrackId?: string; subtitleTrackId?: string; qualityId?: string; audioRemux?: boolean; carMode?: 720 | 480; vodStart?: number; startOver?: boolean; dolby?: boolean; convertFrom?: 0 | 1;
  /** The player goes on by itself: it does not take an IPTV account's stream from somebody who has chosen something since. */
  again?: boolean };
export type PlaybackChoice = { id: string; label: string; language?: string; codec?: string; selected?: boolean };
export type PlaybackOptions = { audio: PlaybackChoice[]; subtitles: PlaybackChoice[]; qualities: PlaybackChoice[] };
export type Playback = {
  defaults?: PlayerPreferences;
  provider?: "youtube";
  url: string;
  type: "hls" | "video" | "audio";
  streamKind?: "direct-file" | "continuous-ts" | "dual-input" | "growing-fmp4";
  /** The server is reading this film's index ahead of the player (see kept-files.ts). */
  opening?: boolean;
  /** A live channel's playlist and first segment, on their way with this answer (see live-start.ts). */
  liveStart?: LiveStart;
  compatibility?: "audio" | "video" | "vod";
  /** A converted movie or episode: its full length and where this stream starts within it. */
  durationSeconds?: number | null;
  startSeconds?: number;
  /** The server can convert this live channel to 720p30 (car mode). */
  carMode?: boolean;
  /** The car mode size this stream was converted to. */
  carModeHeight?: number;
  /** Car mode is on, and this title was already light enough to play as it is. */
  carModeDirect?: boolean;
  audioUrl?: string;
  isLive?: boolean;
  settings?: PlaybackSettings;
  /** Subtitles that come separately from the video, one link for all of them. */
  subtitles?: { url: string; tracks: { id: string; label: string; language: string; automatic?: boolean }[] };
  /** YouTube: the video, unless it is live. */
  youtubeId?: string;
  /** YouTube: the H.264 sizes this video offers (`upTo` when the server could not list them). */
  youtubeQualities?: YouTubeQuality[];
  /** YouTube: the size asked for; absent for the automatic choice. */
  youtubeHeight?: number;
  /** YouTube on Auto: the smaller size the player switched to after stalls. */
  youtubeAutoHeight?: number;
  /** YouTube: the size, frame rate and format playing. */
  youtubePicture?: { height: number | null; fps: number; codec?: YouTubeFormat };
};
export type YouTubeQuality = { height: number; fps: number; upTo?: boolean };
export const itemKey = (item: MediaItem) =>
  `${item.connectionId || item.source}:${item.type}:${item.id}`;
