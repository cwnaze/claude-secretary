'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { act, type ActResult } from '@/lib/act';

// Three slow dots while something runs. Static under reduced motion.
export function Busy({ label }: { label?: string }) {
  return <span className="busy" role={label ? 'status' : undefined} aria-label={label}><i /><i /><i /></span>;
}

// A button that runs one action: shows progress, never double-fires.
export function RunButton({ busy, children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { busy?: boolean; small?: boolean; primary?: boolean }) {
  const { small, primary, ...btn } = rest;
  return (
    <button type="button" className="btn" data-small={small || undefined} data-primary={primary || undefined} aria-busy={busy || undefined} disabled={busy || btn.disabled} {...btn}>
      {children}{busy && <Busy />}
    </button>
  );
}

// The explicit yes. Shown in place of the action's button; only "yes" sends confirmed: true.
export function Confirm({ text, yes, onYes, onNo, busy, tone }: { text: React.ReactNode; yes: string; onYes: () => void; onNo: () => void; busy?: boolean; tone?: 'alert' }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.querySelector<HTMLButtonElement>('button[data-no]')?.focus(); }, []);
  return (
    <div className="confirm" role="group" aria-label="Confirm" data-tone={tone} ref={ref}>
      <p>{text}</p>
      <div className="confirm-actions">
        <button type="button" className="btn" data-small data-no onClick={onNo} disabled={busy}>Cancel</button>
        <RunButton small primary busy={busy} onClick={onYes}>{yes}</RunButton>
      </div>
    </div>
  );
}

// One line of outcome under an action.
export function Outcome({ tone, children }: { tone: 'ok' | 'alert' | 'muted'; children: React.ReactNode }) {
  return <p className="outcome" data-tone={tone} role={tone === 'alert' ? 'alert' : 'status'}>{children}</p>;
}

type Phase<T> = { busy: boolean; result: ActResult<T> | null };

// Runs an action and keeps its last result. `confirm` holds a pending 428: the caller renders
// <Confirm> and calls `yes()` to resend with confirmed: true.
export function useAction<T = Record<string, unknown>>(name: string, onDone?: (data: T) => void) {
  const [st, setSt] = useState<Phase<T>>({ busy: false, result: null });
  const [pending, setPending] = useState<{ body: Record<string, unknown>; message: string } | null>(null);
  const done = useRef(onDone); done.current = onDone;
  const run = useCallback(async (body: Record<string, unknown> = {}) => {
    setSt({ busy: true, result: null });
    const r = await act<T>(name, body);
    if (!r.ok && r.status === 428) { setPending({ body, message: r.message }); setSt({ busy: false, result: null }); return r; }
    setPending(null);
    setSt({ busy: false, result: r });
    if (r.ok) done.current?.(r.data);
    return r;
  }, [name]);
  const yes = useCallback(() => (pending ? run({ ...pending.body, confirmed: true }) : undefined), [pending, run]);
  const no = useCallback(() => setPending(null), []);
  const clear = useCallback(() => setSt({ busy: false, result: null }), []);
  return { ...st, run, pending, yes, no, clear };
}
