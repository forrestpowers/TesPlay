import { useEffect, useMemo, useState } from 'react';
import { api } from './api';
import type { MediaItem } from './types';

/** A camera as the server tells of it: never its addresses, only where they lead. */
export type Camera = { id: string; title: string; host: string; stillHost?: string; entities?: string[] };
export type CameraList = { available: boolean; cameras: Camera[] };

const SAVED = 'tesplay:cameras';
export const camerasSaved = (list: CameraList) => window.dispatchEvent(new CustomEvent<CameraList>(SAVED, { detail: list }));

const NONE: Camera[] = [];
/** The cameras of a profile (`identity`, empty for whoever has none), as titles that can be played. */
export function useCameras(identity: string): MediaItem[] {
  const [found, setFound] = useState<{ identity: string; cameras: Camera[] } | null>(null);
  useEffect(() => {
    if (!identity) return;
    const controller = new AbortController();
    const saved = (event: Event) => { controller.abort(); setFound({ identity, cameras: (event as CustomEvent<CameraList>).detail.cameras }); };
    void api<CameraList>('/cameras', undefined, undefined, controller.signal).then(({ cameras }) => { if (!controller.signal.aborted) setFound({ identity, cameras }); }, () => { /* Home does without them. */ });
    window.addEventListener(SAVED, saved);
    return () => { controller.abort(); window.removeEventListener(SAVED, saved); };
  }, [identity]);
  const cameras = found && found.identity === identity ? found.cameras : NONE;
  return useMemo(() => cameras.map(({ id, title, entities }) => ({ id, title, type: 'live' as const, source: 'Home security', providerType: 'camera', ...(entities ? { homeEntities: true } : {}) })), [cameras]);
}
