import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Play, RotateCcw, X } from 'lucide-react';
import { api, errorMessage } from './api';
import { canStartOver, channelOf, dayName, dayOf, onAt, pastPrograms, recording, recordingOf, type PastProgram } from './catchup';
import { Busy, Modal } from './components';
import { clockTime, type GuideProgram } from './live-guide';
import { itemKey, type MediaItem, type PlaybackSettings } from './types';
import './channel-guide.css';

/** Midnight `ago` days before the day that begins at `today`. Days are not all of the same length. */
const before = (today: number, ago: number) => { const day = new Date(today); return day.setDate(day.getDate() - ago); };
const clock = (program: PastProgram) => clockTime(program.start);

/**
 * The programs of one channel: what is on now and what comes, and where the channel keeps what it has shown also
 * what was, by day, each to be played from its beginning.
 */
export default function ChannelGuide({ channel, playing, onOpen, onClose }: {
  channel: MediaItem;
  /** What is in the player behind it, if anything. */
  playing?: MediaItem | null;
  onOpen: (item: MediaItem, settings?: PlaybackSettings) => void; onClose: () => void;
}) {
  const [now, setNow] = useState(() => Date.now()), today = dayOf(now);
  // Opened from a past program of this channel, it shows that one among its neighbors.
  const watched = playing && itemKey(channelOf(playing)) === itemKey(channel) ? recordingOf(playing) : null;
  // Today is no date here: a guide that is open at midnight goes on with what is on now.
  const [chosen, choose] = useState(() => watched && watched.end <= now && dayOf(watched.start) !== today ? dayOf(watched.start) : null), day = chosen ?? today, live = day === today;
  const [coming, setComing] = useState<{ programs: GuideProgram[]; error?: string } | null>(null);
  const [past, setPast] = useState<{ programs: GuideProgram[]; days: number; /** The provider did not answer. */ failed?: boolean; error?: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController(), { signal } = controller;
    const about = `connectionId=${encodeURIComponent(channel.connectionId || '')}&itemId=${encodeURIComponent(channel.id)}`;
    void api<{ programs: GuideProgram[] }>(`/epg?${about}`, undefined, undefined, signal).then(setComing, reason => { if (!signal.aborted) setComing({ programs: [], error: errorMessage(reason) }); });
    void api<{ programs: GuideProgram[]; days: number; failed?: boolean }>(`/epg/past?${about}`, undefined, undefined, signal).then(setPast, reason => { if (!signal.aborted) setPast({ programs: [], days: 0, error: errorMessage(reason) }); });
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [channel.connectionId, channel.id]);

  const kept = useMemo(() => past?.days ? pastPrograms([...past.programs, ...coming?.programs ?? []], before(now, past.days), now) : [], [past, coming, now]);
  const guide = useMemo(() => (coming?.programs ?? []).map(program => ({ ...program, start: Date.parse(program.start), end: Date.parse(program.end) })), [coming]);
  // Without an archive, and until it is known what has been, only the guide tells what is on.
  const aired = onAt(kept, now), onAir = aired ?? onAt(guide, now);
  const later = guide.filter(({ start }) => start > now);
  const keeps = past ? past.days : channel.catchupDays ?? 0;
  const days = Array.from({ length: keeps ? keeps + 1 : 0 }, (_, ago) => before(today, ago)).filter(date => date === today || !past || kept.some(({ start }) => dayOf(start) === date));
  const shown = kept.filter(program => program !== onAir && dayOf(program.start) === day);
  // A day of which the guide knows nothing is offered as times.
  const byHour = shown.length > 0 && shown.every(({ title }) => !title);

  const current = (program: PastProgram) => program.start === watched?.start || undefined;

  // What is on now, or in the player, is what one looks for first. Room is left around "On now" for that (see .whole).
  const middle = useRef<HTMLLIElement>(null), head = useRef<HTMLElement>(null), watch = useRef<HTMLButtonElement>(null);
  const placed = useRef<number | null | undefined>(undefined), touched = useRef(false);
  const stood = watch.current?.getBoundingClientRect().top;
  // What is put in above "Watch live" must not move it under the finger. Not every browser sees to that by itself.
  // Without an archive nothing is above it, and what is on would go out of sight at the top.
  useLayoutEffect(() => {
    if ((!past || past.days) && stood !== undefined && stood < window.innerHeight && watch.current) head.current!.closest('dialog')!.scrollTop += watch.current.getBoundingClientRect().top - stood;
  });
  useEffect(() => {
    if (!live && !past) return;
    head.current?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
    const again = placed.current === chosen; placed.current = chosen;
    // The past programs have come in where "On now" stands already.
    if (again && (touched.current || !shown.some(current))) return;
    if (middle.current) middle.current.scrollIntoView({ block: 'center' });
    else head.current?.closest('dialog')?.scrollTo({ top: 0 });
  }, [chosen, !past]);
  useEffect(() => {
    const dialog = head.current!.closest('dialog')!, touch = () => { touched.current = true; }, kinds = ['wheel', 'touchmove', 'pointerdown', 'keydown'];
    for (const kind of kinds) dialog.addEventListener(kind, touch, { passive: true });
    return () => { for (const kind of kinds) dialog.removeEventListener(kind, touch); };
  }, []);

  // The days are those the server has just told: a channel that was saved before there was catch-up does not know them.
  const play = (program: PastProgram, settings?: PlaybackSettings) => onOpen(recording({ ...channel, catchupDays: past?.days || channel.catchupDays }, program), settings);
  const name = (program: PastProgram) => `Play ${program.title || channel.title}, ${dayName(program.start, now)} ${clock(program)}`;
  return <Modal title={`Programs on ${channel.title}`} onClose={onClose} className={`channel-guide ${!past || past.days ? 'whole' : coming ? '' : 'tall'}`} header={<header className="channel-guide-head" ref={head}>
    <div className="modal-head"><h2>{channel.title}</h2><button className="icon-button" onClick={onClose} aria-label="Close dialog"><X/></button></div>
    {days.length > 0 && <div className="channel-guide-days" role="group" aria-label="Day">{days.map(date => <button key={date} type="button" aria-pressed={date === day} onClick={() => choose(date === today ? null : date)}>{dayName(date, now)}</button>)}</div>}
  </header>}>
    <div className="channel-guide-past">
      {!past && <Busy label="Loading programs"/>}
      {past?.error && channel.catchupDays && <p className="channel-guide-note" role="alert">{past.error}</p>}
      {past?.failed ? <p className="channel-guide-note" role="alert">Your provider did not answer, so it is not known what was on.{byHour && ' Choose a time to start from.'}</p>
        : byHour && <p className="channel-guide-note">There is no program information for this day. Choose a time to start from.</p>}
      {byHour ? <ul className="channel-guide-hours">{shown.map(program => <li key={program.start} ref={current(program) && middle}><button type="button" aria-current={current(program)} aria-label={name(program)} onClick={() => play(program)}>{clock(program)}</button></li>)}</ul>
        : shown.length > 0 && <ul className="channel-guide-list">{shown.map(program => <li key={`${program.start}:${program.title}`} ref={current(program) && middle}>
          <button type="button" className={`guide-entry ${program.title ? '' : 'unknown'}`} aria-current={current(program)} aria-label={name(program)} onClick={() => play(program)}>
            <time dateTime={new Date(program.start).toISOString()}>{clock(program)}</time>
            <span><strong>{program.title || 'No program information'}</strong>{program.description && <small>{program.description}</small>}</span>
            <span className="guide-entry-play" aria-hidden="true"><Play size={17} fill="currentColor"/></span>
          </button>
        </li>)}</ul>}
      {!live && past && !past.error && !shown.length && <p className="channel-guide-note">Nothing is kept of this day.</p>}
    </div>
    {live && <ul className="channel-guide-list channel-guide-now">
      <li ref={shown.some(current) ? undefined : middle}><div className="guide-on-air">
        <div className="guide-on-air-label">On now{onAir?.title && ` · ${clock(onAir)} – ${clockTime(onAir.end)}`}</div>
        <div className="guide-entry"><span><strong>{onAir?.title || channel.title}</strong><small>{onAir?.title ? onAir.description : coming && (coming.error || 'Your provider has no program information for this channel right now.')}</small></span></div>
        {onAir?.title && <div className="guide-on-air-progress"><span style={{ width: `${Math.min(100, (now - onAir.start) / (onAir.end - onAir.start) * 100)}%` }}/></div>}
        <div className="guide-on-air-actions">
          <button type="button" className="button primary" ref={watch} onClick={() => onOpen(channel)}><Play size={17} fill="currentColor"/>Watch live</button>
          {aired && canStartOver(aired, now) && <button type="button" className="button ghost" onClick={() => play(aired, { startOver: true })}><RotateCcw size={17}/>{aired.title ? 'From the start' : `From ${clock(aired)}`}</button>}
        </div>
      </div></li>
      {later.map((program, index) => <Fragment key={program.start}>
        {dayOf(program.start) !== dayOf(later[index - 1]?.start ?? now) && <li className="guide-day">{dayName(program.start, now)}</li>}
        <li><div className="guide-entry later">
          <time dateTime={new Date(program.start).toISOString()}>{clock(program)}</time>
          <span><strong>{program.title}</strong>{program.description && <small>{program.description}</small>}</span>
        </div></li>
      </Fragment>)}
    </ul>}
  </Modal>;
}
