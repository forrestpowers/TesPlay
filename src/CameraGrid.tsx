import { useEffect, useState } from 'react';
import { Cctv, Play } from 'lucide-react';
import { answerOf, errorMessage, tesPlayFetch } from './api';
import type { MediaItem } from './types';
import './cameras.css';

/** An open page gets new pictures this often, while somebody can see it. */
const RENEW_MS = 60_000;

function CameraCard({ camera, paused, onOpen }: { camera: MediaItem; paused: boolean; onOpen: (item: MediaItem) => void }) {
  const [still, setStill] = useState<{ url: string; at: Date } | null>(null), [trouble, setTrouble] = useState('');
  useEffect(() => () => { if (still) URL.revokeObjectURL(still.url); }, [still]);
  useEffect(() => {
    if (paused) return;
    const controller = new AbortController();
    let timer = 0, asked = 0;
    const renew = async () => {
      window.clearTimeout(timer);
      if (document.visibilityState !== 'visible') return;
      asked = Date.now();
      try {
        const response = await tesPlayFetch(`/api/cameras/${encodeURIComponent(camera.id)}/still`, { credentials: 'same-origin', signal: controller.signal });
        if (!response.ok) await answerOf(response);
        const picture = await response.blob();
        if (controller.signal.aborted) return;
        setStill({ url: URL.createObjectURL(picture), at: new Date() }); setTrouble('');
      } catch (error) { if (!controller.signal.aborted) setTrouble(errorMessage(error)); }
      if (!controller.signal.aborted) timer = window.setTimeout(renew, RENEW_MS);
    };
    const shown = () => { if (Date.now() - asked >= RENEW_MS) void renew(); };
    void renew();
    document.addEventListener('visibilitychange', shown);
    return () => { controller.abort(); window.clearTimeout(timer); document.removeEventListener('visibilitychange', shown); };
  }, [camera.id, paused]);
  return <button type="button" className="camera-card" onClick={() => onOpen(camera)} aria-label={`Watch ${camera.title} live`}>
    <span className="camera-picture">
      {still ? <img src={still.url} alt="" /> : <Cctv aria-hidden="true" />}
      <span className="camera-play"><Play size={20} fill="currentColor" aria-hidden="true" /></span>
    </span>
    <span className="camera-title">{camera.title}</span>
    <span className="camera-note" title={trouble || undefined}>{still ? `Picture from ${still.at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : trouble || 'Getting a picture…'}</span>
  </button>;
}

/** The cameras with a recent picture each. As a `row` they stand beside each other on the home page. */
export default function CameraGrid({ cameras, paused = false, row = false, onOpen }: { cameras: MediaItem[]; paused?: boolean; row?: boolean; onOpen: (item: MediaItem) => void }) {
  return <div className={row ? 'camera-row' : 'camera-grid'}>{cameras.map(camera => <CameraCard key={camera.id} camera={camera} paused={paused} onOpen={onOpen} />)}</div>;
}
