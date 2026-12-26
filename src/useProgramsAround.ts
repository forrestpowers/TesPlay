import { useEffect, useState } from 'react';
import { api } from './api';
import { aroundRecording, canStartOver, channelOf, pastPrograms, recording, recordingOf } from './catchup';
import type { GuideProgram } from './live-guide';
import type { MediaItem } from './types';

/** While a past program plays: what was on before and after it on its channel, for the player's buttons and to go on with. */
export default function useProgramsAround(playing: MediaItem | null): { previous?: MediaItem; next?: MediaItem } {
  const [around, setAround] = useState<{ previous?: MediaItem; next?: MediaItem }>({});
  const program = playing ? recordingOf(playing) : null, id = program ? `${playing!.connectionId}:${playing!.id}` : '';
  useEffect(() => {
    setAround(found => found.previous || found.next ? {} : found);
    if (!program || !playing) return;
    const controller = new AbortController(), channel = channelOf(playing);
    let timer = 0;
    const later = (at: number) => { timer = window.setTimeout(look, Math.max(20_000, at - Date.now())); };
    const look = () => void api<{ programs: GuideProgram[]; days: number; failed?: boolean }>(`/epg/past?connectionId=${encodeURIComponent(channel.connectionId || '')}&itemId=${encodeURIComponent(channel.id)}`, undefined, undefined, controller.signal).then(({ programs, days, failed }) => {
      if (controller.signal.aborted) return;
      // The provider did not answer: the hours offered instead would lead into the middle of its programs.
      if (failed) return later(Date.now() + 60_000);
      // A channel that was saved before there was catch-up does not know how long it keeps its programs.
      const kept = { ...channel, catchupDays: days || channel.catchupDays };
      const now = Date.now(), { previous, next } = aroundRecording(playing, pastPrograms(programs, now - days * 86_400_000, now)), ready = next && canStartOver(next, now);
      setAround({ previous: previous && recording(kept, previous), next: ready ? recording(kept, next) : undefined });
      // The one that follows has only just begun, or is still to come.
      if (days && !ready) later((next?.start ?? Math.max(now, program.end)) + 4 * 60_000);
    }, () => { if (!controller.signal.aborted) later(Date.now() + 60_000); });
    look();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [id]);
  return around;
}
