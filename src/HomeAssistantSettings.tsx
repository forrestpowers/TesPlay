import { useState } from 'react';
import type { FormEvent } from 'react';
import { House } from 'lucide-react';
import { api, errorMessage } from './api';

export type HomeAssistant = { connected: boolean; host?: string };

/** Where Home Assistant is and the token for it, for the entities that belong to cameras. */
export default function HomeAssistantSettings({ home, onChange, onToast }: { home: HomeAssistant; onChange: (value: HomeAssistant) => void; onToast: (value: string) => void }) {
  const [url, setUrl] = useState(''), [token, setToken] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function run(work: () => Promise<HomeAssistant>, done: string) {
    setBusy(true); setError('');
    try { onChange(await work()); setUrl(''); setToken(''); onToast(done); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  const save = (event: FormEvent) => { event.preventDefault(); void run(() => api<HomeAssistant>('/home-assistant', { url: url.trim(), token: token.trim() }, 'PUT'), 'Home Assistant is connected.'); };
  return <form className="settings-card dashboard-panel camera-form" onSubmit={save}>
    <div className="dashboard-panel-heading"><House size={21} /><div><h2>Home Assistant</h2><p>{home.connected ? `Connected to ${home.host}. Assign entities to your cameras below.` : 'Show a garage door, a lock or a light with the camera that sees it.'}</p></div></div>
    <p className="form-help">The transcoder has to reach this address in your home network. For the token, open your profile in Home Assistant, choose Security and create a long-lived access token. It is stored encrypted and never shown again.</p>
    <fieldset disabled={busy}>
      <legend>Home Assistant</legend>
      <label className="home-address">Address<input value={url} type="text" inputMode="url" autoComplete="off" autoCapitalize="none" spellCheck={false} required={!home.connected} placeholder={home.connected ? `Saved · ${home.host}` : 'http://192.168.1.10:8123'} onChange={event => setUrl(event.target.value)} /></label>
      <label className="home-token">Access token<input value={token} type="password" autoComplete="off" required={!home.connected} placeholder={home.connected ? 'Saved' : ''} onChange={event => setToken(event.target.value)} /></label>
    </fieldset>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="form-actions">
      {home.connected && <button type="button" className="button ghost" disabled={busy} onClick={() => void run(() => api<HomeAssistant>('/home-assistant', {}, 'DELETE'), 'Home Assistant is disconnected.')}>Disconnect</button>}
      <button className="button primary" disabled={busy || home.connected && !url.trim() && !token.trim()}>{busy ? 'Checking…' : home.connected ? 'Save changes' : 'Connect'}</button>
    </div>
  </form>;
}
