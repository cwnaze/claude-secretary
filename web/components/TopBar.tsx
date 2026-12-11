'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import s from './TopBar.module.css';

export const SECTIONS = [
  { href: '/', label: 'Briefing' },
  { href: '/inbox', label: 'Inbox' },
  { href: '/study', label: 'Study', optional: 'study' },
  { href: '/contacts', label: 'Contacts' },
  { href: '/expenses', label: 'Expenses' },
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

export function TopBar({ current, counts = {}, vault }: { current: string; counts?: Counts; vault?: string }) {
  const study = useStudyEnabled(current);
  return (
    <header className={s.bar}>
      <Link href="/" className={s.brand}>Secretary</Link>
      <nav aria-label="Sections" className={s.nav}>
        {SECTIONS.filter((x) => !('optional' in x) || study).map(({ href, label }) => {
          const c = counts[href];
          return (
            <Link key={href} href={href} className={s.link} aria-current={current === href ? 'page' : undefined}>
              {label}
              {c && c.n > 0 && <span className={s.count} aria-label={c.label}>{c.n}</span>}
            </Link>
          );
        })}
      </nav>
      {vault && <span className={s.vault} title="Everything here is read from this vault">Vault: {vault}</span>}
    </header>
  );
}
