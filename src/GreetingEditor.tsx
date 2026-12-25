import './greeting.css';
import { useEffect, useState } from 'react';
import { ImagePlus, Play, Trash2 } from 'lucide-react';
import { api, errorMessage } from './api';
import { Modal } from './components';
import Greeting from './Greeting';

/** The chosen photo at screen size: phones take pictures several times larger than any screen shows. */
async function screenSized(file: File): Promise<string> {
  let picture: ImageBitmap;
  try { picture = await createImageBitmap(file); } catch { throw new Error('This browser cannot open that photo. Choose a JPG or PNG.'); }
  const scale = Math.min(1, 1800 / Math.max(picture.width, picture.height)), canvas = document.createElement('canvas');
  canvas.width = Math.round(picture.width * scale); canvas.height = Math.round(picture.height * scale);
  canvas.getContext('2d')!.drawImage(picture, 0, 0, canvas.width, canvas.height); picture.close();
  return canvas.toDataURL('image/jpeg', .86);
}

export type WaitingGreeting = { message: string; spoken: boolean; moment: 'open' | 'play'; left: number };
const often = (moment: string, times: number) => `the next ${times === 1 ? 'time' : `${times} times`} they ${moment === 'play' ? 'play something' : 'open TesPlay'}`;
/** Leaves a photo and a spoken line for one account, shown a few times and then deleted. */
export default function GreetingEditor({ account, waiting, onClose, onChanged }: { account: { id: string; name: string }; waiting?: WaitingGreeting; onClose: () => void; onChanged: (message: string) => void }) {
  const [message, setMessage] = useState(''), [photo, setPhoto] = useState(''), [moment, setMoment] = useState<'open' | 'play'>('open'), [times, setTimes] = useState(1), [saved, setSaved] = useState(waiting), [preview, setPreview] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => { if (waiting) setSaved(waiting); }, [waiting]);
  const path = `/accounts/${encodeURIComponent(account.id)}/greeting`;
  const run = async (work: () => Promise<void>) => { setBusy(true); setError(''); try { await work(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); } };
  const save = () => run(async () => { const r = await api<{ greeting: WaitingGreeting }>(path, { message, photo, moment, times }, 'PUT'); setSaved(r.greeting); onChanged(`${account.name} will see this ${often(moment, times)}.`); });
  const remove = () => run(async () => { await api(path, {}, 'DELETE'); setSaved(undefined); onChanged('Greeting removed.'); });
  return <Modal title={`Greeting for ${account.name}`} onClose={() => { if (!busy) onClose(); }}>
    {saved ? <>
      <p>“{saved.message}” is waiting. {account.name} sees it {often(saved.moment, saved.left)}; then it is deleted and everything is as usual.</p>
      <img className="greeting-photo" src={`/api${path}/photo?v=${encodeURIComponent(saved.message)}`} alt="The photo of this greeting" />
      {!saved.spoken && <p className="form-help" role="status">This server cannot speak, so it will be shown without sound.</p>}
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="form-actions"><button className="button primary" disabled={busy} onClick={() => setPreview(true)}><Play size={16} />Preview</button><button className="button danger" disabled={busy} onClick={() => void remove()}><Trash2 size={16} />Remove</button></div>
      {preview && <Greeting account={account.id} open onDone={() => setPreview(false)} />}
    </> : <form className="account-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <p className="form-help">A photo and a line that a robot voice says. {account.name} sees it {often(moment, times)}. It stays on this server and is deleted after the last time.</p>
      <label>Message<input required maxLength={200} value={message} onChange={event => setMessage(event.target.value)} placeholder="What the robot says" /></label>
      <label>Photo<input type="file" accept="image/*" required={!photo} disabled={busy} onChange={event => { const file = event.target.files?.[0]; if (file) void run(async () => setPhoto(await screenSized(file))); }} /></label>
      <div className="form-grid"><label>When<select value={moment} disabled={busy} onChange={event => setMoment(event.target.value as 'open' | 'play')}><option value="open">On opening TesPlay</option><option value="play">Before something plays</option></select></label>
        <label>How many times<input type="number" inputMode="numeric" required min={1} max={20} step={1} value={times || ''} disabled={busy} onChange={event => setTimes(Math.floor(Number(event.target.value)))} /></label></div>
      {photo && <img className="greeting-photo" src={photo} alt="The chosen photo" />}
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="form-actions"><button className="button primary" disabled={busy || !photo}><ImagePlus size={17} />{busy ? 'One moment…' : 'Leave greeting'}</button><button type="button" className="button ghost" disabled={busy} onClick={onClose}>Cancel</button></div>
    </form>}
  </Modal>;
}
