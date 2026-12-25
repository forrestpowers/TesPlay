import './greeting.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Volume2 } from 'lucide-react';
import { api } from './api';

type Left = { id: string; message: string; spoken: boolean };
/**
 * The greeting the server owner left: the photo fills the screen, a robot voice says the line, and
 * the app carries on by itself. Browsers hold back sound until the page has been touched; then the
 * first tap starts the voice. `account` shows the owner what it will look like, without using it up.
 */
export default function Greeting({ account, onDone }: { account?: string; onDone: () => void }) {
  const base = account ? `/accounts/${encodeURIComponent(account)}/greeting` : '/greeting';
  const [left, setLeft] = useState<Left | null>(null), [ready, setReady] = useState(false), [waiting, setWaiting] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null), voice = useRef<HTMLAudioElement | null>(null), closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined), ended = useRef(false);
  const done = useRef(onDone); done.current = onDone;
  const close = useCallback(() => {
    if (ended.current) return;
    ended.current = true;
    clearTimeout(closing.current); voice.current?.pause();
    if (!account && left) void api('/greeting/seen', { id: left.id }, 'POST', undefined, true).catch(() => {});
    done.current();
  }, [account, left]);
  useEffect(() => {
    const controller = new AbortController();
    api<{ greeting: Left | null }>(base, undefined, undefined, controller.signal).then(r => { if (controller.signal.aborted) return; if (r.greeting) setLeft(r.greeting); else done.current(); })
      .catch(() => { if (!controller.signal.aborted) done.current(); });
    return () => controller.abort();
  }, [base]);
  const say = useCallback(() => {
    const sound = voice.current;
    if (!sound) { closing.current = setTimeout(close, 8000); return; }
    sound.play().then(() => setWaiting(false), error => {
      if (error?.name === 'NotAllowedError') setWaiting(true); else if (error?.name !== 'AbortError') closing.current = setTimeout(close, 8000);
    });
  }, [close]);
  useEffect(() => {
    if (!left || !ready) return;
    dialog.current?.showModal();
    if (left.spoken) {
      const sound = voice.current = new Audio(`/api${base}/voice?v=${left.id}`);
      sound.onended = () => { closing.current = setTimeout(close, 3500); };
    }
    say();
    return () => { clearTimeout(closing.current); voice.current?.pause(); voice.current = null; };
  }, [left, ready, base, close, say]);
  if (!left) return null;
  // Closed until the photo is there, so that nothing half-drawn appears.
  return <dialog ref={dialog} className="greeting" aria-label={left.message} onCancel={event => { event.preventDefault(); close(); }} onClick={() => waiting ? say() : close()}>
    <img src={`/api${base}/photo?v=${left.id}`} alt="" onLoad={() => setReady(true)} onError={() => setReady(true)} />
    <p>{left.message}</p>
    {waiting && <span className="greeting-tap"><Volume2 size={22} />Tap to hear it</span>}
  </dialog>;
}
