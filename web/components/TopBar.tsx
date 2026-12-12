'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { MODES, THEMES, useLook, type ModeId } from '@/lib/theme';
import type { HomeData } from '@/lib/types';
import s from './TopBar.module.css';

export const SECTIONS = [
  { href: '/', label: 'Today' },
  { href: '/inbox', label: 'Inbox' },
  { href: '/contacts', label: 'Contacts' },
  { href: '/expenses', label: 'Expenses' },
  { href: '/study', label: 'Study', optional: 'study' },
  { href: '/settings', label: 'Settings' },
] as const;

export type Counts = Partial<Record<(typeof SECTIONS)[number]['href'], { n: number; label: string }>>;

// Study only shows for students (study_support: on). Remembered for the session so the bar doesn't flicker.
function useStudyEnabled(current: string): boolean {
  const [on, setOn] = useState(current === '/study');
  useEffect(() => {
    try { if (sessionStorage.getItem('study-nav') === '1') setOn(true); } catch { /* storage blocked */ }
    fetch('/api/study?probe=1', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d) return;
        const v = d.enabled === true;
        setOn(v || current === '/study');
        try { sessionStorage.setItem('study-nav', v ? '1' : '0'); } catch { /* storage blocked */ }
      })
      .catch(() => {});
  }, [current]);
  return on;
}

// Badges for every tab, from the home view. Pages pass their own fresher counts; elsewhere the
// bar reads /api/home once and keeps the result for five minutes in the session.
export function homeCounts(d: HomeData): Counts {
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const people = d.people.reconnect.length + d.people.birthdays.filter((b) => b.in_days === 0).length;
  const overdue = d.invoices.filter((i) => i.overdue).length;
  return {
    '/inbox': { n: d.drafts.length + d.blocked.length, label: `${plural(d.drafts.length, 'draft')} held, ${d.blocked.length} blocked` },
    '/contacts': { n: people, label: `${plural(people, 'person')} to get in touch with` },
    '/expenses': { n: overdue, label: `${plural(overdue, 'overdue invoice')}` },
  };
}

function useHomeCounts(skip: boolean): Counts {
  const [c, setC] = useState<Counts>({});
  useEffect(() => {
    if (skip) return;
    try {
      const hit = JSON.parse(sessionStorage.getItem('nav-counts') || 'null');
      if (hit && Date.now() - hit.at < 300_000) { setC(hit.counts); return; }
    } catch { /* storage blocked */ }
    fetch('/api/home', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: HomeData | null) => {
        if (!d) return;
        const counts = homeCounts(d);
        setC(counts);
        try { sessionStorage.setItem('nav-counts', JSON.stringify({ at: Date.now(), counts })); } catch { /* storage blocked */ }
      })
      .catch(() => {});
  }, [skip]);
  return c;
}

// "N° 345 · 21:14": the day of the year and the time, on the user's clock.
function useStamp(now?: string): string {
  const [t, setT] = useState<Date | null>(null);
  useEffect(() => { setT(new Date()); const i = setInterval(() => setT(new Date()), 30_000); return () => clearInterval(i); }, []);
  if (now) {
    const d = new Date(`${now.slice(0, 10)}T00:00:00Z`);
    const doy = Math.round((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000) + 1;
    return `N° ${doy} · ${now.slice(11, 16)}`;
  }
  if (!t) return '';
  const doy = Math.round((Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) - Date.UTC(t.getFullYear(), 0, 1)) / 86400000) + 1;
  return `N° ${doy} · ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
}

export function TopBar({ current, counts = {}, vault, now }: { current: string; counts?: Counts; vault?: string; now?: string }) {
  const study = useStudyEnabled(current);
  const fetched = useHomeCounts(current === '/');
  const all: Counts = { ...fetched, ...counts };
  const stamp = useStamp(now);
  // On a phone the tabs scroll sideways: keep the current one in view.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const n = nav.current; if (!n) return;
    const a = n.querySelector<HTMLElement>('[aria-current="page"]');
    if (a && n.scrollWidth > n.clientWidth) n.scrollLeft += a.getBoundingClientRect().left - n.getBoundingClientRect().left - n.clientWidth / 2 + a.offsetWidth / 2;
    // Fade the edge only while tabs are hidden past it.
    const mark = () => { const more = n.scrollWidth - n.clientWidth - n.scrollLeft > 2; if (more) n.setAttribute('data-more', ''); else n.removeAttribute('data-more'); };
    mark();
    const ro = new ResizeObserver(mark); ro.observe(n);
    n.addEventListener('scroll', mark, { passive: true });
    return () => { ro.disconnect(); n.removeEventListener('scroll', mark); };
  }, [study, current]);
  return (
    <header className={s.bar}>
      <Link href="/" className={s.brand} aria-label="Secretary, today">secretary<span aria-hidden="true">°</span></Link>
      <nav aria-label="Sections" className={s.nav} ref={nav}>
        {SECTIONS.filter((x) => !('optional' in x) || study).map(({ href, label }) => {
          const c = all[href];
          return (
            <Link key={href} href={href} className={s.link} aria-current={current === href ? 'page' : undefined}>
              {label}
              {c && c.n > 0 && <span className={s.count} aria-label={c.label}>{c.n}</span>}
            </Link>
          );
        })}
      </nav>
      <span className={s.meta} title={vault ? `Read from ${vault}` : undefined}>{stamp}</span>
      <Switcher />
    </header>
  );
}

const NEXT_MODE: Record<ModeId, ModeId> = { system: 'dark', dark: 'light', light: 'system' };

function Switcher() {
  const { look, save, error, available } = useLook();
  const mode = MODES.find((m) => m.id === look.mode)!;
  const next = MODES.find((m) => m.id === NEXT_MODE[look.mode])!;
  return (
    <div className={s.switcher}>
      <div role="radiogroup" aria-label="Palette" className={s.dots}>
        {THEMES.map((t) => (
          <button
            key={t.id} type="button" role="radio" aria-checked={look.theme === t.id} aria-label={t.label} title={t.label}
            className={s.dot} disabled={!available} style={{ '--a': t.swatch[0], '--b': t.swatch[1] } as React.CSSProperties}
            onClick={() => look.theme !== t.id && save({ ...look, theme: t.id })}
          />
        ))}
      </div>
      <button
        type="button" className={s.mode} disabled={!available}
        aria-label={`Colour mode: ${mode.label}. Switch to ${next.label.toLowerCase()}`} title={`${mode.label} (switch to ${next.label.toLowerCase()})`}
        onClick={() => save({ ...look, mode: next.id })}
      >
        <ModeIcon mode={look.mode} />
      </button>
      {error && <span className="visually-hidden" role="alert">{error}</span>}
      {error && <span className={s.err} aria-hidden="true" title={error}>!</span>}
    </div>
  );
}

function ModeIcon({ mode }: { mode: ModeId }) {
  const p = { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const, 'aria-hidden': true };
  if (mode === 'dark') return <svg {...p}><path d="M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8Z" /></svg>;
  if (mode === 'light') return <svg {...p}><circle cx="8" cy="8" r="2.8" /><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" /></svg>;
  return <svg {...p}><circle cx="8" cy="8" r="5.8" /><path d="M8 2.2v11.6" /><path d="M8 2.2a5.8 5.8 0 0 1 0 11.6Z" fill="currentColor" stroke="none" /></svg>;
}
