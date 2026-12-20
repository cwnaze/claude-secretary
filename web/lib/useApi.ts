'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

const REFRESH_MS = 60_000;

export type ApiState<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'not_set_up'; message: string }
  | { status: 'offline' };

// Fetches a read-only /api/* view, refreshing every minute and when the tab regains focus,
// so a pinned tab keeps up with the vault and the clock. `url` null = wait. Bumping `refresh`
// reloads now (after a write) without going back to the loading state.
export function useApi<T>(url: string | null, refresh = 0): ApiState<T> {
  const [state, setState] = useState<ApiState<T>>({ status: 'loading' });
  const req = useRef(0);

  const load = useCallback(async () => {
    if (!url) return;
    const id = ++req.current;
    try {
      const res = await fetch(url, { cache: 'no-store' });
      const body = await res.json().catch(() => null);
      if (id !== req.current) return;
      if (res.ok && body) setState({ status: 'ready', data: body });
      else if (res.status === 503) setState({ status: 'not_set_up', message: body?.message ?? '' });
      else setState({ status: 'offline' });
    } catch {
      if (id === req.current) setState({ status: 'offline' });
    }
  }, [url]);

  useEffect(() => {
    load();
    // About once a minute, jittered ±25% so polls (and the Google Calendar sync behind /api/home,
    // #78) don't line up, as Google's quota guide suggests.
    let t: ReturnType<typeof setTimeout>;
    const next = () => { t = setTimeout(() => { load(); next(); }, REFRESH_MS * (0.75 + Math.random() * 0.5)); };
    next();
    const onFocus = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onFocus);
    return () => { clearTimeout(t); document.removeEventListener('visibilitychange', onFocus); };
  }, [load, refresh]);

  return state;
}
