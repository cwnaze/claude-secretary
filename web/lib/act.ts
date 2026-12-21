'use client';

// POST /api/<action>: the dashboard's narrow writes (lib/dashboard-actions.mjs). Same-site JSON only.
// A 428 means the action needs the user's yes: the caller shows its confirm step and only then
// resends with confirmed: true. Nothing here confirms on the user's behalf.

export type ActOk<T> = { ok: true; data: T };
export type ActFail = { ok: false; status: number; error: string; message: string };
export type ActResult<T> = ActOk<T> | ActFail;

// `keepalive` lets a write that was already chosen finish while the page closes (Held for you's undo window).
export async function act<T = Record<string, unknown>>(name: string, body: Record<string, unknown> = {}, opts: { keepalive?: boolean } = {}): Promise<ActResult<T>> {
  try {
    const res = await fetch(`/api/${name}`, {
      method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      ...(opts.keepalive ? { keepalive: true } : {}),
    });
    const json = await res.json().catch(() => null);
    if (res.ok && json) return { ok: true, data: json as T };
    return { ok: false, status: res.status, error: json?.error ?? 'failed', message: json?.message ?? `The dashboard server answered ${res.status}.` };
  } catch {
    return { ok: false, status: 0, error: 'offline', message: 'The dashboard server stopped answering. Start it again with sec ui.' };
  }
}

export const needsYes = (r: ActResult<unknown>): r is ActFail => !r.ok && r.status === 428;

// Settings.md changes from outside the Settings form (Study setup): read the version, then patch.
export async function saveSettings(changes: Record<string, unknown>): Promise<ActResult<{ changed: string[] }>> {
  try {
    const v = await (await fetch('/api/settings', { cache: 'no-store' })).json();
    const res = await fetch('/api/settings', {
      method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: v.version, changes }),
    });
    const json = await res.json().catch(() => null);
    if (res.ok && json) return { ok: true, data: json };
    const errs: string[] = json?.errors ?? [];
    return { ok: false, status: res.status, error: json?.error ?? 'failed', message: [json?.message, ...errs].filter(Boolean).join(' ') || 'Not saved.' };
  } catch {
    return { ok: false, status: 0, error: 'offline', message: 'The dashboard server stopped answering. Start it again with sec ui.' };
  }
}
