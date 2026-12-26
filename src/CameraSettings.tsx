import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { ArrowDown, ArrowUp, Cctv, Plus, Trash2 } from 'lucide-react';
import { api, errorMessage } from './api';
import { camerasSaved, type CameraList } from './cameras';
import { Busy } from './components';
import './cameras.css';

/** `key` tells the rows apart; `id` is there once a camera was saved. */
type Draft = { key: number; id?: string; title: string; stream: string; still: string; host?: string; stillHost?: string; noStill?: boolean };

export default function CameraSettings({ onToast }: { onToast: (value: string) => void }) {
  const [rows, setRows] = useState<Draft[] | null>(null), [available, setAvailable] = useState(true);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const keys = useRef(0);
  const blank = (): Draft => ({ key: keys.current++, title: '', stream: '', still: '' });
  const show = (list: CameraList) => {
    setAvailable(list.available);
    setRows(list.cameras.length ? list.cameras.map(camera => ({ ...blank(), ...camera })) : [blank()]);
  };
  useEffect(() => {
    const controller = new AbortController();
    void api<CameraList>('/cameras', undefined, undefined, controller.signal).then(show, reason => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, []);
  const change = (key: number, value: Partial<Draft>) => setRows(all => all && all.map(row => row.key === key ? { ...row, ...value } : row));
  const move = (index: number, by: number) => setRows(all => { if (!all) return all; const next = [...all]; next.splice(index + by, 0, ...next.splice(index, 1)); return next; });
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!rows) return;
    setBusy(true); setError('');
    // A row that was left empty is no camera.
    const cameras = rows.filter(row => row.id || row.title.trim() || row.stream.trim() || row.still.trim())
      .map(({ id, title, stream, still, noStill }) => ({ ...(id ? { id } : {}), title, stream: stream.trim(), still: still.trim() || (noStill ? null : '') }));
    try { const list = await api<CameraList>('/cameras', { cameras }, 'PUT'); show(list); camerasSaved(list); onToast('Cameras saved.'); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  if (!rows) return error ? <p className="form-error" role="alert">{error}</p> : <Busy label="Loading your cameras…" />;
  return <form className="settings-card dashboard-panel camera-form" onSubmit={event => void save(event)}>
    <div className="dashboard-panel-heading"><Cctv size={21} /><div><h2>Your cameras</h2><p>They appear on Home and under Security, for this profile only.</p></div></div>
    {!available && <p className="form-error" role="alert">Cameras need the transcoder at home, which is not set up on this server.</p>}
    <p className="form-help">In Scrypted, open a camera, choose Streams and copy its RTSP Rebroadcast Url, with the Scrypted server’s own address in place of localhost. An H.264 stream plays as it is, so a camera’s smaller stream or a Synthetic Stream made by Scrypted saves the transcoder work. H.265 is converted. The screenshot address is optional: without one the picture is taken from the stream.</p>
    {rows.map((row, index) => <fieldset key={row.key} disabled={busy}>
      <legend>{row.title || `Camera ${index + 1}`}</legend>
      <label>Title<input value={row.title} maxLength={60} placeholder="Driveway" required={!!(row.id || row.stream || row.still)} onChange={event => change(row.key, { title: event.target.value })} /></label>
      <label className="camera-address">Rebroadcast URL<input value={row.stream} type="text" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} required={!row.id && !!(row.title || row.still)} placeholder={row.host ? `Saved · ${row.host}` : 'rtsp://192.168.1.20:34135/…'} onChange={event => change(row.key, { stream: event.target.value })} /></label>
      <label className="camera-address">Screenshot URL (optional)<input value={row.still} type="text" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder={row.stillHost && !row.noStill ? `Saved · ${row.stillHost}` : 'http://192.168.1.20/snapshot.jpg'} onChange={event => change(row.key, { still: event.target.value })} /></label>
      <span className="camera-form-actions">
        {row.stillHost && !row.noStill && !row.still && <button type="button" className="text-button" onClick={() => change(row.key, { noStill: true })}>Remove screenshot URL</button>}
        <button type="button" className="icon-button" aria-label={`Move ${row.title || 'camera'} up`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={20} /></button>
        <button type="button" className="icon-button" aria-label={`Move ${row.title || 'camera'} down`} disabled={index === rows.length - 1} onClick={() => move(index, 1)}><ArrowDown size={20} /></button>
        <button type="button" className="icon-button" aria-label={`Remove ${row.title || 'camera'}`} onClick={() => setRows(rows.filter(({ key }) => key !== row.key))}><Trash2 size={20} /></button>
      </span>
    </fieldset>)}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="form-actions">
      <button type="button" className="button ghost" disabled={busy || rows.length >= 24} onClick={() => setRows([...rows, blank()])}><Plus size={18} />Add a camera</button>
      <button className="button primary" disabled={busy}>{busy ? 'Saving…' : 'Save cameras'}</button>
    </div>
  </form>;
}
