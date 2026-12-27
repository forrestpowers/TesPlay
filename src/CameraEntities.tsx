import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from './api';
import './cameras.css';

type Action = { action: string; label: string; ask?: boolean };
type Entity = { id: string; name: string; text: string; at?: string; moving?: boolean; actions: Action[] };

const LOOK_MS = 5000, SOON_MS = 1000, SOON_FOR_MS = 40_000;

/** What Home Assistant has for a camera, on its picture: a garage door with its state and a button for it. */
export default function CameraEntities({ cameraId }: { cameraId: string }) {
  const [entities, setEntities] = useState<Entity[]>([]), [trouble, setTrouble] = useState('');
  const [asked, setAsked] = useState<{ id: string; action: string } | null>(null), [sending, setSending] = useState(''), [failed, setFailed] = useState<{ id: string; text: string } | null>(null);
  const look = useRef<() => void>(() => {}), soonUntil = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer = 0, failures = 0, turn = 0;
    const next = (ms: number) => { window.clearTimeout(timer); timer = window.setTimeout(() => void read(), ms); };
    const read = async () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const mine = ++turn;
      try {
        const { entities } = await api<{ entities: Entity[] }>(`/cameras/${encodeURIComponent(cameraId)}/entities`, undefined, undefined, controller.signal);
        if (controller.signal.aborted || mine !== turn) return;
        failures = 0; setEntities(entities); setTrouble('');
        next(entities.some(({ moving }) => moving) || Date.now() < soonUntil.current ? SOON_MS : LOOK_MS);
      } catch (reason) {
        if (controller.signal.aborted || mine !== turn) return;
        // A state from a while ago is worse than none: the door may have closed since.
        if (++failures > 1) { setEntities([]); setTrouble(errorMessage(reason)); }
        next(Math.min(LOOK_MS * failures, 30_000));
      }
    };
    const shown = () => { if (!document.hidden) void read(); };
    look.current = () => void read();
    document.addEventListener('visibilitychange', shown);
    void read();
    return () => { controller.abort(); window.clearTimeout(timer); document.removeEventListener('visibilitychange', shown); };
  }, [cameraId]);
  // Gone once it no longer applies: somebody else has opened the door meanwhile, or nobody knows how it is.
  const entity = asked && entities.find(({ id }) => id === asked.id), action = asked && entity ? entity.actions.find(one => one.action === asked.action) : undefined;
  const asking = !!action, confirm = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (asking) confirm.current?.focus({ preventScroll: true }); else setAsked(null); }, [asking]);
  async function use(entity: Entity, { action }: Action) {
    if (sending) return;
    setAsked(null); setFailed(null); setSending(`${entity.id} ${action}`);
    try { await api(`/cameras/${encodeURIComponent(cameraId)}/entities/${encodeURIComponent(entity.id)}`, { action }); soonUntil.current = Date.now() + SOON_FOR_MS; }
    catch (reason) { setFailed({ id: entity.id, text: errorMessage(reason) }); }
    finally { setSending(''); look.current(); }
  }
  if (!entities.length && !trouble) return null;
  const busy = asking || !!sending || !!failed || entities.some(({ moving }) => moving);
  return <><div className={`camera-entities ${busy ? 'under-way' : ''}`} role="group" aria-label="Home Assistant">
    {trouble && <p className="camera-entity" role="status">{trouble}</p>}
    {entities.map(entity => <div className="camera-entity" key={entity.id}>
      <span className="camera-entity-words"><strong>{entity.name}</strong>
        {failed?.id === entity.id ? <span className="camera-entity-failed" role="alert">{failed.text}</span> : (entity.at || entity.text) && <span role="status">{entity.at && !Number.isNaN(Date.parse(entity.at)) ? new Date(entity.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : entity.text}</span>}</span>
      {entity.actions.map(one => { const key = `${entity.id} ${one.action}`; return <button type="button" key={one.action} disabled={!!sending} aria-label={`${one.label} ${entity.name}`} onClick={() => { if (one.ask) { setFailed(null); setAsked({ id: entity.id, action: one.action }); } else void use(entity, one); }}>{sending === key ? '…' : one.label}</button>; })}
    </div>)}
  </div>
  {entity && action && <div className="camera-confirm" onClick={event => { if (event.target === event.currentTarget) setAsked(null); }}
    onKeyDown={event => { event.stopPropagation(); if (event.key === 'Escape') { event.preventDefault(); setAsked(null); } }}>
    <div role="alertdialog" aria-modal="true" aria-labelledby="camera-confirm-title" aria-describedby="camera-confirm-state">
      <strong id="camera-confirm-title">{action.label} {entity.name}?</strong>
      <p id="camera-confirm-state">Now: {entity.text}</p>
      <div><button type="button" onClick={() => setAsked(null)}>Cancel</button><button type="button" ref={confirm} className="confirm" onClick={() => void use(entity, action)}>{action.label}</button></div>
    </div>
  </div>}</>;
}
