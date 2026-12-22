'use client';

import { useCallback, useEffect, useMemo, useState, useRef } from 'react';
import { TopBar, homeCounts } from '@/components/TopBar';
import { Dial } from '@/components/Dial';
import { Agenda, BriefingPanel, EarlyPanel, type Early, GlanceLine, HeldPanel, InboxLine, NowPanel, Stepper, dayName, useStepper } from '@/components/Today';
import { EventDetails } from '@/components/EventDetails';
import { Loading, Message } from '@/components/Message';
import { useHome } from '@/lib/useHome';
import { useApi } from '@/lib/useApi';
import { type Day, type Placed, type TrackAction, readDay, hhmm, nextWork } from '@/lib/day';
import type { CalEvent } from '@/lib/types';
import type { StudyData } from '@/lib/study';
import { burst, pressed } from '@/lib/sky';
import s from './page.module.css';

// The selected day lives in ?date= so a reload or a bookmark keeps it.
function readDate(): string | null {
  const d = new URLSearchParams(window.location.search).get('date');
  return d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
}

// Study is optional: the probe says whether to fetch it at all.
function useStudy(): Extract<StudyData, { enabled: true }> | null {
  const [on, setOn] = useState(false);
  useEffect(() => {
    fetch('/api/study?probe=1', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((d) => setOn(d?.enabled === true)).catch(() => {});
  }, []);
  const st = useApi<StudyData>(on ? '/api/study' : null);
  return st.status === 'ready' && st.data.enabled ? st.data : null;
}

export default function Home() {
  const [date, setDate] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [open, setOpen] = useState<CalEvent | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  // Clock or agenda (#123), remembered on this browser.
  const [view, setView] = useState<'clock' | 'agenda'>('clock');
  useEffect(() => { try { if (localStorage.getItem('secretary.day.view') === 'agenda') setView('agenda'); } catch { /* private mode */ } }, []);
  const chooseView = (v: 'clock' | 'agenda') => { setView(v); try { localStorage.setItem('secretary.day.view', v); } catch { /* private mode */ } };
  const [pending, setPending] = useState<string | null>(null);
  const [trackError, setTrackError] = useState<string | null>(null);
  const [early, setEarly] = useState<Early | null>(null);
  useEffect(() => { setDate(readDate()); setReady(true); }, []);
  const [refresh, setRefresh] = useState(0);
  const state = useHome(ready ? date : null, refresh);
  const study = useStudy();

  // The dashboard's second write (after Settings): one start/finish row in today's Time log note.
  // The server records its own clock and checks the block is on today's calendar.
  const onTrack = useCallback(async (p: Placed, action: TrackAction, day?: Day) => {
    const e = p.e;
    setPending(p.key); setTrackError(null); setEarly(null);
    try {
      let res: Response;
      try {
        res = await fetch('/api/timelog', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
          body: JSON.stringify({ action, uid: e.uid ?? '', summary: e.uid ? '' : (e.summary ?? ''), start: e.start }),
        });
      } catch { throw new Error('The time was not logged: the dashboard server stopped answering.'); }
      const body = await res.json().catch(() => null);
      setRefresh((n) => n + 1);
      if (res.ok) burst(pressed(), action === 'finish' ? 'ok' : 'accent');
      if (!res.ok) throw new Error(body?.message || 'The time was not logged.');
      // Finished with time left and something after it today: offer to pull it in or take the gap (#73).
      if (action === 'finish' && day?.isToday && e.uid) {
        const at = day.nowMin; // the server's clock in your zone; it trims to its own now
        const next = p.end > at ? nextWork(day, p, at) : null;
        if (next && p.start < at) setEarly({ done: p, next, at });
      }
    } catch (err) {
      setTrackError(err instanceof Error ? err.message : 'The time was not logged.');
    } finally { setPending(null); }
  }, []);

  // Refresh: the server downloads the calendar feeds again now (skipping its cache), then the page reloads (#74, #77).
  const [refreshing, setRefreshing] = useState(false);
  // With a connector calendar (#64) it also reads the connector again (a short read-only Claude run).
  const connectorOn = state.status === 'ready' && !!state.data.connector;
  const syncConnector = useCallback(async () => {
    try {
      await fetch('/api/calendar/connector-sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', body: '{}' });
    } catch { /* the reload below shows offline */ }
  }, []);
  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        fetch(`/api/home?refresh=1${date ? `&date=${date}` : ''}`, { cache: 'no-store' }).catch(() => null),
        connectorOn ? syncConnector() : null,
      ]);
    } finally { setRefresh((n) => n + 1); setRefreshing(false); }
  }, [date, connectorOn, syncConnector]);
  // A stale connector copy is read again once when the page opens (connector_cache_minutes).
  const autoSynced = useRef(false);
  const stale = state.status === 'ready' && !!state.data.connector?.stale;
  useEffect(() => {
    if (!stale || autoSynced.current) return;
    autoSynced.current = true;
    setRefreshing(true);
    syncConnector().finally(() => { setRefresh((n) => n + 1); setRefreshing(false); });
  }, [stale, syncConnector]);

  const go = useCallback((d: string | null) => {
    setDate(d); setHover(null);
    window.history.replaceState(null, '', d ? `/?date=${d}` : '/');
  }, []);

  const data = state.status === 'ready' ? state.data : null;
  const today = data ? data.now.slice(0, 10) : '';
  const day = useMemo(() => (data ? readDay(data, today) : null), [data, today]);
  const stepper = useStepper(data ?? ({ date: today } as never), today, go);

  if (state.status === 'not_set_up') {
    return (<><TopBar current="/" /><Message title="Secretary isn't set up yet"><p>Run <code>/secretary:setup</code> in Claude Code, or <code>npx claude-secretary init</code> in a terminal, then reload this page.</p></Message></>);
  }
  if (state.status === 'offline') {
    return (<><TopBar current="/" /><Message title="Can't reach your vault"><p>The dashboard server stopped answering. Start it again with <code>sec ui</code>, then reload.</p></Message></>);
  }
  if (!data || !day) return (<><TopBar current="/" /><Loading label="Loading your day" columns="minmax(0, 620px) minmax(0, 1fr)" /></>);

  const { weekday, nth } = dayName(data.date);
  const openEvent = (p: Placed) => setOpen(p.e);
  const track = (p: Placed, a: TrackAction) => onTrack(p, a, day);
  const agenda = <Agenda embedded data={data} day={day} hover={hover} onHover={setHover} onOpen={setOpen} onTrack={track} pending={pending} trackError={trackError} onRefresh={onRefresh} refreshing={refreshing} />;

  return (
    <>
      <TopBar current="/" counts={homeCounts(data)} vault={`${data.vault} / ${data.root}`} now={data.now} />
      <main className={`frame ${s.main}`}>
        <div className={`${s.left} stagger`}>
          <section className={`panel ${s.dial}`} aria-labelledby="day-title">
            <div className="plabel">
              <span>{view === 'clock' ? 'the day, as a sky' : 'the day, in order'}</span>
              {/* One card, two views of the same day (#123): the clock or the agenda list. */}
              <div className={`segment ${s.viewSwitch}`} role="radiogroup" aria-label="Show the day as">
                {(['clock', 'agenda'] as const).map((v) => (
                  <label key={v}><input type="radio" name="day-view" checked={view === v} onChange={() => chooseView(v)} /><span>{v === 'clock' ? 'Clock' : 'Agenda'}</span></label>
                ))}
              </div>
            </div>
            {view === 'clock' ? (
              <Dial
                day={day} hover={hover} onHover={setHover} onOpen={openEvent}
                center={day.isToday ? { big: hhmm(day.nowMin), small: 'now' } : { big: weekday.slice(0, 3), small: data.date.slice(5).replace('-', ' · ') }}
              />
            ) : <div className={s.agendaView}>{agenda}</div>}
            <div className={s.dialFoot}>
              <h1 id="day-title" className={s.dayTitle}>{weekday} <em>{nth}</em></h1>
              <Stepper isToday={day.isToday} onPrev={stepper.prev} onNext={stepper.next} onToday={stepper.today} />
            </div>
          </section>
        </div>

        <div className={`${s.right} stagger`}>
          <NowPanel data={data} day={day} today={today} pending={pending} onTrack={track} onOpen={setOpen} onToday={stepper.today} />
          {early && day.isToday && <EarlyPanel key={early.done.key} data={data} early={early} onDone={(changed) => { setEarly(null); if (changed) setRefresh((n) => n + 1); }} />}
          <InboxLine data={data} today={today} />
          <HeldPanel data={data} today={today} onChanged={() => setRefresh((n) => n + 1)} />
          {/* Ledger, study and people live on their own tabs (#103): one quiet line links to them. */}
          <GlanceLine data={data} study={study} />
          <BriefingPanel data={data} today={today} />
        </div>
      </main>
      <EventDetails event={open} vault={data.vault} today={today} onClose={() => setOpen(null)} />
    </>
  );
}
