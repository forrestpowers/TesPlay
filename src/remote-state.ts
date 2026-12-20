import type { PlayerSnapshot } from "@canvas-stream-player/contracts";
import type { MediaItem } from "./types";

export type RemotePlayback = Pick<
  PlayerSnapshot,
  | "phase"
  | "positionSeconds"
  | "durationSeconds"
  | "seekableStartSeconds"
  | "seekableEndSeconds"
  | "volume"
  | "muted"
  | "isLive"
> & {
  needsAudioUnlock: boolean;
  fullscreen: boolean;
  fullscreenLocked?: boolean;
  subtitlesAvailable: boolean;
  subtitlesEnabled: boolean;
};
export type RemoteState = RemotePlayback & {
  item: Pick<
    MediaItem,
    | "id"
    | "title"
    | "type"
    | "source"
    | "poster"
    | "backdrop"
    | "year"
    | "connectionId"
  > | null;
};
export const idleRemotePlayback: RemotePlayback = {
  phase: "idle",
  positionSeconds: 0,
  durationSeconds: null,
  seekableStartSeconds: null,
  seekableEndSeconds: null,
  volume: 1,
  muted: false,
  isLive: false,
  needsAudioUnlock: false,
  fullscreen: false,
  fullscreenLocked: false,
  subtitlesAvailable: false,
  subtitlesEnabled: false,
};
export function remotePlayback(
  snapshot: PlayerSnapshot | null,
  fullscreen: boolean,
  fullscreenLocked = false,
): RemotePlayback {
  if (!snapshot) return { ...idleRemotePlayback, phase: "loading", fullscreen, fullscreenLocked };
  return {
    phase: snapshot.phase,
    positionSeconds: snapshot.positionSeconds,
    durationSeconds: snapshot.durationSeconds,
    seekableStartSeconds: snapshot.seekableStartSeconds,
    seekableEndSeconds: snapshot.seekableEndSeconds,
    volume: snapshot.volume,
    muted: snapshot.muted,
    isLive: snapshot.isLive,
    needsAudioUnlock:
      snapshot.audioTracks.length > 0 && !snapshot.audioUnlocked,
    fullscreen,
    fullscreenLocked,
    subtitlesAvailable: snapshot.subtitleTracks.length > 0,
    subtitlesEnabled: !!snapshot.selectedSubtitleTrackId,
  };
}

/**
 * How long the screen waits before telling the server its playback state again. A phone
 * needs the position every second only while it follows something playing. The rest of the
 * time nothing changes between reports (a change is sent at once), so a slow beat is enough
 * to keep the screen shown as online: phones mark it offline after 12 seconds of silence.
 */
export function remoteReportInterval(playerOpen: boolean, phonePaired: boolean): number {
  return playerOpen && phonePaired ? 1000 : 4000;
}
