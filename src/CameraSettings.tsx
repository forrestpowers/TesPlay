import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowDown, ArrowUp, Cctv, Plus, Trash2, X } from 'lucide-react';
import { api, errorMessage } from './api';
import { camerasSaved, type CameraList } from './cameras';
import { Busy } from './components';
import HomeAssistantSettings, { type HomeAssistant } from './HomeAssistantSettings';
import './cameras.css';

/** `key` tells the rows apart; `id` is there once a camera was saved. */
type Draft = { key: number; id?: string; title: string; stream: string; still: string; host?: string; stillHost?: string; noStill?: boolean; entities: string[]; entity: string };
type Known = { id: string; name: string };
/** Chosen from the list: what is typed may only be the beginning of a longer name. */
const picked = (event: Event) => ['insertReplacementText', undefined, ''].includes((event as InputEvent).inputType);
const withTyped = ({ entities, entity }: Draft) => [...new Set([...entities, ...entity.split(/[\s,]+/).map(id => id.toLowerCase())])].filter(Boolean);

export default function CameraSettings({ onToast }: { onToast: (value: string) => void }) {
  const [rows, setRows] = useState<Draft[] | null>(null), [available, setAvailable] = useState(true);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const keys = useRef(0);
  const blank = (): Draft => ({ key: keys.current++, title: '', stream: '', still: '', entities: [], entity: '' });
  const [home, setHome] = useState<HomeAssistant | null>(null), [known, setKnown] = useState<Known[]>([]);
  const show = (list: CameraList) => {
    setAvailable(list.available);
    setRows(list.cameras.length ? list.cameras.map(camera => ({ ...blank(), ...camera })) : [blank()]);
  };
  useEffect(() => {
    const controller = new AbortController();
    void api<CameraList>('/cameras', undefined, undefined, controller.signal).then(show, reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    void api<HomeAssistant>('/home-assistant', undefined, undefined, controller.signal).then(setHome, () => { /* The cameras work without. */ });
    return () => controller.abort();
  }, []);
  const connected = !!home?.connected, names = new Map(known.map(({ id, name }) => [id, name]));
  useEffect(() => {
    if (!connected) { setKnown([]); return; }
    const controller = new AbortController();
    // Only to choose from: an ID can be typed as well.
    void api<{ entities: Known[] }>('/home-assistant/entities', undefined, undefined, controller.signal).then(({ entities }) => setKnown(entities), () => {});
    return () => controller.abort();
  }, [connected, home?.host]);
  const change = (key: number, value: Partial<Draft>) => setRows(all => all && all.map(row => row.key === key ? { ...row, ...value } : row));
  const move = (index: number, by: number) => setRows(all => { if (!all) return all; const next = [...all]; next.splice(index + by, 0, ...next.splice(index, 1)); return next; });
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!rows) return;
    setBusy(true); setError('');
    // A row that was left empty is no camera.
    const cameras = rows.filter(row => row.id || row.title.trim() || row.stream.trim() || row.still.trim())
      .map(row => ({ ...(row.id ? { id: row.id } : {}), title: row.title, stream: row.stream.trim(), still: row.still.trim() || (row.noStill ? null : ''), entities: withTyped(row) }));
    try { const list = await api<CameraList>('/cameras', { cameras }, 'PUT'); show(list); camerasSaved(list); onToast('Cameras saved.'); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  if (!rows) return error ? <p className="form-error" role="alert">{error}</p> : <Busy label="Loading your cameras…" />;
  return <>{home && <HomeAssistantSettings home={home} onChange={setHome} onToast={onToast} />}
  <form className="settings-card dashboard-panel camera-form" onSubmit={event => void save(event)}>
    <div className="dashboard-panel-heading"><Cctv size={21} /><div><h2>Your cameras</h2><p>They appear on Home and under Security, for this profile only.</p></div></div>
    {!available && <p className="form-error" role="alert">Cameras need the transcoder at home, which is not set up on this server.</p>}
    <p className="form-help">In Scrypted, open a camera, choose Streams and copy its RTSP Rebroadcast Url, with the Scrypted server’s own address in place of localhost. An H.264 stream plays as it is, so a camera’s smaller stream or a Synthetic Stream made by Scrypted saves the transcoder work. H.265 is converted. The screenshot address is optional: without one the picture is taken from the stream.</p>
    {rows.map((row, index) => <fieldset key={row.key} disabled={busy}>
      <legend>{row.title || `Camera ${index + 1}`}</legend>
      <label>Title<input value={row.title} maxLength={60} placeholder="Driveway" required={!!(row.id || row.stream || row.still)} onChange={event => change(row.key, { title: event.target.value })} /></label>
      <label className="camera-address">Rebroadcast URL<input value={row.stream} type="text" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} required={!row.id && !!(row.title || row.still)} placeholder={row.host ? `Saved · ${row.host}` : 'rtsp://192.168.1.20:34135/…'} onChange={event => change(row.key, { stream: event.target.value })} /></label>
      <label className="camera-address">Screenshot URL (optional)<input value={row.still} type="text" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder={row.stillHost && !row.noStill ? `Saved · ${row.stillHost}` : 'http://192.168.1.20/snapshot.jpg'} onChange={event => change(row.key, { still: event.target.value })} /></label>
      {(connected || row.entities.length > 0) && <div className="camera-form-entities">
        <label>Home Assistant entities<input value={row.entity} type="text" list="home-entities" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="cover.garage_door" onChange={event => change(row.key, picked(event.nativeEvent) && names.has(event.target.value) ? { entities: withTyped({ ...row, entity: event.target.value }), entity: '' } : { entity: event.target.value })} onKeyDown={event => { if (event.key !== 'Enter' || !row.entity.trim()) return; event.preventDefault(); change(row.key, { entities: withTyped(row), entity: '' }); }} /></label>
        <button type="button" className="button ghost" disabled={!row.entity.trim()} onClick={() => change(row.key, { entities: withTyped(row), entity: '' })}>Add</button>
        {row.entities.length > 0 && <ul>{row.entities.map(id => <li key={id}><span>{names.get(id) ?? id}{names.has(id) && <small>{id}</small>}</span><button type="button" className="icon-button" aria-label={`Remove ${names.get(id) ?? id}`} onClick={() => change(row.key, { entities: row.entities.filter(other => other !== id) })}><X size={18} /></button></li>)}</ul>}
      </div>}
      <span className="camera-form-actions">
        {row.stillHost && !row.noStill && !row.still && <button type="button" className="text-button" onClick={() => change(row.key, { noStill: true })}>Remove screenshot URL</button>}
        <button type="button" className="icon-button" aria-label={`Move ${row.title || 'camera'} up`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={20} /></button>
        <button type="button" className="icon-button" aria-label={`Move ${row.title || 'camera'} down`} disabled={index === rows.length - 1} onClick={() => move(index, 1)}><ArrowDown size={20} /></button>
        <button type="button" className="icon-button" aria-label={`Remove ${row.title || 'camera'}`} onClick={() => setRows(rows.filter(({ key }) => key !== row.key))}><Trash2 size={20} /></button>
      </span>
    </fieldset>)}
    <datalist id="home-entities">{known.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</datalist>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="form-actions">
      <button type="button" className="button ghost" disabled={busy || rows.length >= 24} onClick={() => setRows([...rows, blank()])}><Plus size={18} />Add a camera</button>
      <button className="button primary" disabled={busy}>{busy ? 'Saving…' : 'Save cameras'}</button>
    </div>
  </form></>;
}
