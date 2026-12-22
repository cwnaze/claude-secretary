'use client';

// The Inbox page's mail client: shapes of GET /api/mail and /api/mail/message
// (skills/secretary/scripts/lib/mailbox.mjs), the writes, search and small formatters.

import type { Level } from './types';

export interface MailPerson { name: string; address: string; me?: boolean }
export interface MailAttachment { id: string; filename: string; size: number; content_type: string; inline?: boolean }
export interface MailItem {
  id: string; kind: 'received' | 'sent'; from: string; to: string[]; cc: string[]; at: string | null; subject: string;
  read: boolean; starred: boolean; from_self?: boolean; attachments: MailAttachment[]; last_event?: string;
}
export interface MailThread {
  key: string; inbox: string; subject: string; people: MailPerson[]; last_at: string | null; snippet: string;
  count: number; unread: number; starred: boolean; attachments: boolean; in_inbox: boolean; sent: boolean;
  trashed: boolean; snoozed_until: string | null; last_event: string | null; messages: MailItem[]; all_ids: string[];
}
export interface MailList {
  inboxes: { name: string; from: string; addresses: string[]; provider: string }[];
  default_inbox: string | null; connector_inboxes: string[];
  permission_send_email: Level; email_mode: 'normal' | 'draft_only'; own: string[];
  counts: { inbox: number; unread: number; starred: number; snoozed: number; sent: number; all: number; trash: number };
  threads: MailThread[]; has_more: boolean; fetched_at: string;
  unreachable: { inbox: string; error: string }[]; warnings: { inbox: string; message: string }[];
}
export interface MailMessage {
  id: string; kind: 'received' | 'sent'; inbox: string; from: string; to: string[]; cc: string[]; bcc: string[]; reply_to: string[];
  subject: string; at: string | null; message_id: string; text: string; html: string | null; remote_images: number;
  authentication: { spf?: string; dkim?: string; dmarc?: string } | null; attachments: MailAttachment[]; last_event?: string; untrusted: boolean;
}

export type Folder = 'inbox' | 'starred' | 'snoozed' | 'sent' | 'drafts' | 'all' | 'trash';
export const FOLDERS: { id: Folder; label: string; key: string }[] = [
  { id: 'inbox', label: 'Inbox', key: 'g i' },
  { id: 'starred', label: 'Starred', key: 'g s' },
  { id: 'snoozed', label: 'Snoozed', key: 'g z' },
  { id: 'sent', label: 'Sent', key: 'g t' },
  { id: 'drafts', label: 'Drafts', key: 'g d' },
  { id: 'all', label: 'All mail', key: 'g a' },
  { id: 'trash', label: 'Trash', key: 'g #' },
];

export function inFolder(t: MailThread, f: Folder): boolean {
  switch (f) {
    case 'inbox': return t.in_inbox;
    case 'starred': return t.starred && !t.trashed;
    case 'snoozed': return !!t.snoozed_until && !t.trashed;
    case 'sent': return t.sent && !t.trashed;
    case 'all': return !t.trashed;
    case 'trash': return t.trashed;
    default: return false;
  }
}

export type StateAction = 'read' | 'unread' | 'star' | 'unstar' | 'archive' | 'unarchive' | 'trash' | 'untrash' | 'snooze' | 'unsnooze';
// The inverse of each action, for Undo.
export const UNDO: Partial<Record<StateAction, StateAction>> = {
  archive: 'unarchive', unarchive: 'archive', trash: 'untrash', untrash: 'trash', read: 'unread', unread: 'read',
  star: 'unstar', unstar: 'star', snooze: 'unsnooze',
};

export type Res<T> = { ok: true; data: T } | { ok: false; status: number; error: string; message: string };

export async function mailPost<T = Record<string, unknown>>(path: 'state' | 'send' | 'draft', body: unknown): Promise<Res<T>> {
  try {
    const res = await fetch(`/api/mail/${path}`, { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await res.json().catch(() => null);
    if (res.ok && json) return { ok: true, data: json as T };
    return { ok: false, status: res.status, error: json?.error ?? 'failed', message: json?.message ?? `The dashboard server answered ${res.status}.` };
  } catch {
    return { ok: false, status: 0, error: 'offline', message: 'The dashboard server stopped answering. Start it again with sec ui.' };
  }
}

export async function mailGet<T>(url: string): Promise<Res<T>> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    const json = await res.json().catch(() => null);
    if (res.ok && json) return { ok: true, data: json as T };
    return { ok: false, status: res.status, error: json?.error ?? 'failed', message: json?.message ?? `The dashboard server answered ${res.status}.` };
  } catch {
    return { ok: false, status: 0, error: 'offline', message: 'The dashboard server stopped answering. Start it again with sec ui.' };
  }
}

// ---------- addresses ----------

export function parseAddr(a: string): MailPerson {
  const m = a.match(/^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/);
  if (m) return { name: m[1].trim(), address: m[2].trim().toLowerCase() };
  return { name: '', address: a.trim().toLowerCase() };
}
export const displayName = (a: string) => { const p = parseAddr(a); return p.name || p.address.split('@')[0] || p.address; };
export const bare = (a: string) => parseAddr(a).address;
export const isEmail = (a: string) => { const p = parseAddr(a).address; return /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(p); };

// ---------- search ----------
// Words match anywhere (subject, people, snippet); from:, to:, subject:, in:, is:unread|read|starred|snoozed,
// has:attachment, inbox:<name>, before:/after:YYYY-MM-DD; "quoted phrases" stay together; -word excludes.
export interface Query { terms: { field: string; value: string; not: boolean }[] }
export function parseQuery(q: string): Query {
  const terms: Query['terms'] = [];
  const re = /(-?)(?:(\w+):)?("([^"]*)"|(\S+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(q))) {
    const value = (m[4] ?? m[5] ?? '').toLowerCase();
    if (!value) continue;
    terms.push({ not: m[1] === '-', field: (m[2] || '').toLowerCase(), value });
  }
  return { terms };
}
export function matches(t: MailThread, q: Query): boolean {
  const people = t.messages.flatMap((m) => [m.from, ...m.to, ...m.cc]).join(' ').toLowerCase();
  const from = t.messages.map((m) => m.from).join(' ').toLowerCase();
  const to = t.messages.flatMap((m) => [...m.to, ...m.cc]).join(' ').toLowerCase();
  const subject = t.subject.toLowerCase();
  const all = `${subject} ${people} ${t.snippet.toLowerCase()} ${t.messages.flatMap((m) => m.attachments.map((a) => a.filename)).join(' ').toLowerCase()}`;
  for (const { field, value, not } of q.terms) {
    let hit: boolean;
    switch (field) {
      case 'from': hit = from.includes(value); break;
      case 'to': hit = to.includes(value); break;
      case 'subject': hit = subject.includes(value); break;
      case 'inbox': hit = t.inbox.toLowerCase() === value; break;
      case 'has': hit = value.startsWith('attach') ? t.attachments : false; break;
      case 'is': hit = value === 'unread' ? t.unread > 0 : value === 'read' ? t.unread === 0 : value === 'starred' ? t.starred : value === 'snoozed' ? !!t.snoozed_until : false; break;
      case 'in': hit = inFolder(t, (value === 'archive' ? 'all' : value) as Folder); break;
      case 'before': hit = !!t.last_at && t.last_at.slice(0, 10) < value; break;
      case 'after': hit = !!t.last_at && t.last_at.slice(0, 10) >= value; break;
      default: hit = all.includes(field ? `${field}:${value}` : value);
    }
    if (hit === not) return false;
  }
  return true;
}

// ---------- time ----------

export function listTime(isoAt: string | null, now = new Date()): string {
  if (!isoAt) return '';
  const d = new Date(isoAt);
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  if (now.getTime() - d.getTime() < 6 * 86400000) return d.toLocaleDateString(undefined, { weekday: 'short' });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
export function fullTime(isoAt: string | null): string {
  if (!isoAt) return '';
  return new Date(isoAt).toLocaleString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
export function sizeOf(n: number): string {
  if (!n && n !== 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// Snooze choices, from the local clock.
export function snoozeChoices(now = new Date()): { label: string; at: Date }[] {
  const at = (days: number, h: number) => { const d = new Date(now); d.setDate(d.getDate() + days); d.setHours(h, 0, 0, 0); return d; };
  const out: { label: string; at: Date }[] = [];
  const later = new Date(now.getTime() + 3 * 3600000); later.setMinutes(0, 0, 0);
  if (later.getDate() === now.getDate() && later.getHours() < 21) out.push({ label: 'Later today', at: later });
  out.push({ label: 'Tomorrow morning', at: at(1, 8) });
  const toSat = (6 - now.getDay() + 7) % 7 || 7;
  if (toSat > 1) out.push({ label: 'This weekend', at: at(toSat, 9) });
  const toMon = (8 - now.getDay()) % 7 || 7;
  out.push({ label: 'Next week', at: at(toMon, 8) });
  out.push({ label: 'In a month', at: at(30, 8) });
  return out;
}

// ---------- replies ----------

export const reSubject = (s: string) => (/^\s*re\s*:/i.test(s) ? s : `Re: ${s}`);
export const fwdSubject = (s: string) => (/^\s*fwd?\s*:/i.test(s) ? s : `Fwd: ${s}`);

export function quoteBody(m: MailMessage): string {
  const when = fullTime(m.at);
  const lines = (m.text || '').replace(/\s+$/, '').split(/\r?\n/).map((l) => `> ${l}`.trimEnd());
  return `\n\nOn ${when}, ${m.from} wrote:\n${lines.join('\n')}\n`;
}
export function forwardBody(m: MailMessage): string {
  return `\n\n---------- Forwarded message ---------\nFrom: ${m.from}\nDate: ${fullTime(m.at)}\nSubject: ${m.subject}\nTo: ${m.to.join(', ')}${m.cc.length ? `\nCc: ${m.cc.join(', ')}` : ''}\n\n${m.text || ''}\n`;
}

// Splits a plain-text body into the writer's own part and the quoted history.
export function splitQuoted(text: string): { own: string; quoted: string } {
  const lines = text.split(/\r?\n/);
  let cut = lines.findIndex((l, i) => /^\s*(on .{3,200} wrote:)\s*$/i.test(l) || /^\s*-{2,}\s*(original|forwarded) message/i.test(l) || (/^\s*>/.test(l) && lines.slice(i).every((x) => /^\s*(>|$)/.test(x))));
  if (cut <= 0) return { own: text, quoted: '' };
  while (cut > 0 && !lines[cut - 1].trim()) cut--;
  return { own: lines.slice(0, cut).join('\n'), quoted: lines.slice(cut).join('\n').replace(/^\s+/, '') };
}

// Local per-inbox signatures (this browser only).
export function getSignature(inbox: string): string {
  try { return localStorage.getItem(`mail-signature:${inbox}`) || ''; } catch { return ''; }
}
export function setSignature(inbox: string, text: string) {
  try { if (text.trim()) localStorage.setItem(`mail-signature:${inbox}`, text); else localStorage.removeItem(`mail-signature:${inbox}`); } catch { /* storage blocked */ }
}
