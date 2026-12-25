import './greeting.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Volume2 } from 'lucide-react';
import { api } from './api';

type Left = { id: string; message: string; spoken: boolean };
/** How long a photo that has not arrived may hold back what somebody wants to watch. */
const PATIENCE = 4000;
/**
 * The greeting the server owner left: the photo fills the screen, a robot voice says the line, and
 * the app carries on by itself. It is fetched ahead and appears while `open`. `holding` means that
 * a video waits behind it. Browsers hold back sound until the page has been touched; then the first
 * tap starts the voice. `account` shows the owner what it will look like, without using it up.
 */
export default function Greeting({ account, open, holding = false, onDone }: { account?: string; open: boolean; holding?: boolean; onDone: (shown: boolean) => void }) {
  const base = account ? `/accounts/${encodeURIComponent(account)}/greeting` : '/greeting';
  const [left, setLeft] = useState<Left | null>(null), [ready, setReady] = useState(false), [failed, setFailed] = useState(false), [waiting, setWaiting] = useState(false), [wanted, setWanted] = useState(open);
  const dialog = useRef<HTMLDialogElement>(null), speak = useRef(() => {}), finish = useRef(() => {});
  const done = useRef(onDone); done.current = onDone;
  // Fetched ahead of its moment, but after what the page itself needs.
  useEffect(() => { if (open) { setWanted(true); return; } const timer = setTimeout(() => setWanted(true), 3000); return () => clearTimeout(timer); }, [open]);
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    api<{ greeting: Left | null }>(base, undefined, undefined, controller.signal).then(r => { if (controller.signal.aborted) return; if (r.greeting) setLeft(r.greeting); else setFailed(true); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [base, wanted]);
  useEffect(() => {
    if (!open || ready) return;
    if (failed) { done.current(false); return; }
    if (!holding) return;
    const timer = setTimeout(() => done.current(false), PATIENCE);
    return () => clearTimeout(timer);
  }, [open, ready, failed, holding]);
  useEffect(() => {
    if (!open || !left || !ready) return;
    const box = dialog.current!, sound = left.spoken ? new Audio(`/api${base}/voice?v=${left.id}`) : null;
    let timer: ReturnType<typeof setTimeout> | undefined, over = false;
    const closeIn = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => finish.current(), ms); };
    finish.current = () => {
      if (over) return;
      over = true;
      if (!account) void api('/greeting/seen', { id: left.id }, 'POST', undefined, true).catch(() => {});
      done.current(true);
    };
    speak.current = () => {
      setWaiting(false);
      if (!sound) { closeIn(8000); return; }
      sound.play().catch(error => {
        if (over || error?.name === 'AbortError') return;
        if (error?.name === 'NotAllowedError') setWaiting(true);
        if (error?.name !== 'NotAllowedError' || holding) closeIn(8000);
      });
    };
    if (sound) { sound.onplaying = () => clearTimeout(timer); sound.onended = () => closeIn(3500); }
    box.showModal(); speak.current();
    return () => { over = true; clearTimeout(timer); sound?.pause(); setWaiting(false); box.close(); };
  }, [open, left, ready, base, account, holding]);
  const tap = useCallback(() => { if (waiting) speak.current(); else finish.current(); }, [waiting]);
  if (!left) return null;
  // Closed until the photo is there, so that nothing half-drawn appears.
  return <dialog ref={dialog} className="greeting" aria-label={left.message} onCancel={event => { event.preventDefault(); finish.current(); }} onClick={tap}>
    <img src={`/api${base}/photo?v=${left.id}`} alt="" onLoad={() => setReady(true)} onError={() => setFailed(true)} />
    <p>{left.message}</p>
    {waiting && <span className="greeting-tap"><Volume2 size={22} />Tap to hear it</span>}
  </dialog>;
}
