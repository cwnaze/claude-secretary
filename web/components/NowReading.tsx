'use client';

// What's being read aloud, next to the chat launcher (#133): shown only while a briefing, triage or
// sample is being read, on every page, with Pause / Resume and Stop. The reading itself lives in
// lib/now-reading.ts, so it carries on across pages.

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { pauseReading, resumeReading, stopReading, useNowReading } from '@/lib/now-reading';
import s from './NowReading.module.css';

// A link to another dashboard page: same origin, a page path (not /api or a file), opened in this
// tab with no modifier keys.
function pageLink(e: MouseEvent): string | null {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return null;
  const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return null;
  let u: URL;
  try { u = new URL(a.href, location.href); } catch { return null; }
  if (u.origin !== location.origin || u.pathname.startsWith('/api/') || /\.[a-z0-9]+$/i.test(u.pathname)) return null;
  if (u.pathname === location.pathname && u.search === location.search) return null; // same page: an anchor
  return u.pathname + u.search + u.hash;
}

export function NowReading() {
  const now = useNowReading();
  const router = useRouter();
  const active = !!now;
  // The top bar and the pages use plain links, so the browser's view transition carries a page
  // change. That is a full page load, which ends any sound. While something is being read, page
  // links move client-side instead (the layout, and the reading, stay).
  useEffect(() => {
    if (!active) return;
    const onClick = (e: MouseEvent) => {
      const to = pageLink(e);
      if (!to) return;
      e.preventDefault();
      router.push(to);
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [active, router]);
  if (!now) return null;
  const { label, paused, started } = now;
  const state = !started ? 'Loading voice' : paused ? 'Paused' : 'Reading';
  return (
    <div className={s.bar} role="region" aria-label="Reading aloud" data-state={!started ? 'loading' : paused ? 'paused' : 'playing'}>
      <span className={s.dot} aria-hidden="true" />
      <span className={s.text} aria-live="polite"><span className={s.state}>{state}</span> {label}</span>
      <button type="button" className={s.btn} disabled={!started} onClick={paused ? resumeReading : pauseReading}
        aria-label={paused ? `Resume ${label}` : `Pause ${label}`} title={paused ? 'Resume' : 'Pause'}>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          {paused
            ? <path d="M4 2.5v9l7-4.5z" fill="currentColor" />
            : <><rect x="3" y="2.5" width="2.6" height="9" rx="0.8" fill="currentColor" /><rect x="8.4" y="2.5" width="2.6" height="9" rx="0.8" fill="currentColor" /></>}
        </svg>
      </button>
      <button type="button" className={s.btn} onClick={stopReading} aria-label={`Stop ${label}`} title="Stop">
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1" fill="currentColor" /></svg>
      </button>
    </div>
  );
}
