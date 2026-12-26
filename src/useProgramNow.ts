import { useEffect, useState } from 'react';
import { api } from './api';
import { onAt } from './catchup';
import type { GuideProgram } from './live-guide';
import { itemKey, type MediaItem } from './types';

/** What is on a channel now, in milliseconds, and how much of it is over (0 to 1). */
export type ProgramNow = { title: string; start: number; end: number; progress: number };
const LOOK_AGAIN = 10 * 60_000, STEP = 30_000;

/**
 * While an IPTV channel plays: what is on, for the player's title and in place of its time bar. The guide is
 * asked once the channel plays, so that it never stands in the way of the picture, and again when its list ends.
 */
export default function useProgramNow(item: MediaItem, playing: boolean): ProgramNow | null {
  const [found, setFound] = useState<{ channel: string; program: ProgramNow | null } | null>(null);
  const channel = item.type === 'live' && item.providerType === 'xtream' ? itemKey(item) : '', wanted = playing && !!channel;
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    let timer = 0, guide: { title: string; start: number; end: number }[] = [], askAgain = 0;
    const show = () => {
      const now = Date.now(), on = onAt(guide, now);
      setFound({ channel, program: on?.title ? { ...on, progress: (now - on.start) / (on.end - on.start) } : null });
      if (!on && now >= askAgain) return void look();
      timer = window.setTimeout(show, on ? Math.min(STEP, on.end - now + 50) : askAgain - now);
    };
    const look = async () => {
      askAgain = Date.now() + LOOK_AGAIN;
      const { programs } = await api<{ programs: GuideProgram[] }>(`/epg?connectionId=${encodeURIComponent(item.connectionId || '')}&itemId=${encodeURIComponent(item.id)}`, undefined, undefined, controller.signal).catch(() => ({ programs: [] }));
      if (controller.signal.aborted) return;
      guide = programs.map(({ title, start, end }) => ({ title, start: Date.parse(start), end: Date.parse(end) })).filter(({ start, end }) => end > start);
      show();
    };
    void look();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [wanted, channel]);
  return found?.channel === channel ? found.program : null;
}
