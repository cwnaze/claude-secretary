// Closing items in Today's "Held for you" panel (#107), for the dashboard and `sec`:
// - a follow-up marked done: `status: done`, `completed: <date>` (what the followups skill writes);
// - a draft the user sent themselves (`status: sent`, `sent: <date>`, `sent_by: user`) or no longer
//   wants (`status: discarded`, `discarded: <date>`);
// - a blocked action dismissed from the panel.
// Notes are edited in place with setFields (the code `sec note set` uses): never moved, renamed or
// deleted. Only a note that is one of the panel's own items can be changed: an open follow-up or a
// held draft that findNotes lists, by its vault-relative path, never an arbitrary file.
// Nothing here sends anything, so no permission gate applies; each change adds a Log.md row.
//
// Dismissed blocked actions stay in Log.md (the record never changes). Which ones were dismissed
// is kept outside the vault, in ~/.cache/claude-secretary/held-dismissed.json (600): a chat
// session's file tools reach the vault but not the cache, so a page or a model can't hide a
// blocked attempt by writing a vault file, and the vault holds no dashboard state.

import fs from 'node:fs';
import path from 'node:path';
import { findNotes, setFields, resolveNotePath, logAction } from './vault.mjs';
import { logRows } from './views.mjs';
import { todayIn, formatLocal } from './tz.mjs';
import { cacheDir } from './calendar.mjs';
import { parseFrontmatter } from './yaml.mjs';

export class HeldError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const norm = (p) => String(p).split(path.sep).join('/').replace(/\\/g, '/');
const isOpenFollowup = (n) => !['done', 'dropped'].includes(String(n.status || 'open'));

// The note behind a panel row: `rel` must be a plain vault-relative path that findNotes lists as
// an open follow-up (kind "followup") or a held draft (kind "draft").
export function heldNote(cfg, rel, kind) {
  const p = norm(rel);
  if (!p || path.isAbsolute(String(rel)) || /^[A-Za-z]:/.test(p) || p.split('/').some((x) => x === '..' || x === '.' || x === '')) {
    throw new HeldError(400, 'bad_path', 'path must be a note path inside the vault, as the dashboard lists it');
  }
  const items = kind === 'followup'
    ? findNotes(cfg, { type: 'followup' }).filter(isOpenFollowup)
    : findNotes(cfg, { type: 'draft', where: { status: 'draft|' } });
  const hit = items.find((n) => norm(n.path) === p);
  if (!hit) throw new HeldError(404, 'not_held', kind === 'followup' ? 'No open follow-up at that path.' : 'No held draft at that path.');
  const abs = resolveNotePath(cfg, path.join(cfg.vault, hit.path));
  // findNotes never follows links, but check the real path too.
  const vaultReal = fs.realpathSync(cfg.vault);
  if (!fs.realpathSync(abs).startsWith(vaultReal + path.sep)) throw new HeldError(400, 'bad_path', 'Refusing a note outside the vault');
  return { abs, rel: hit.path, title: hit.title };
}

// One held draft in full, for the Inbox's Review (#120): who, subject and the body as written.
// Read only. `external` is where else the draft lives (e.g. "gmail:<draft id>").
export function draftView(cfg, rel) {
  const n = heldNote(cfg, rel, 'draft');
  const raw = fs.readFileSync(n.abs, 'utf8');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  const fm = m ? parseFrontmatter(m[1]) : {};
  const s = (v) => (v === null || v === undefined ? '' : String(v));
  return {
    path: n.rel, title: n.title, to: s(fm.to), cc: s(fm.cc), subject: s(fm.subject) || n.title,
    inbox: s(fm.inbox), in_reply_to: s(fm.in_reply_to), external: s(fm.external), created: s(fm.created),
    body: (m ? raw.slice(m[0].length) : raw).trim().slice(0, 50000),
  };
}

// `sec followups done <path>` / `sec drafts sent|discard <path>` take any path sec note set takes.
export function relFromRef(cfg, ref) {
  let abs;
  try { abs = resolveNotePath(cfg, String(ref ?? '')); } catch (e) { throw new HeldError(404, 'not_found', e.message); }
  return path.relative(cfg.vault, abs);
}

const where = (via) => (via === 'dashboard' ? 'from the dashboard' : 'with sec');

export function followupDone(cfg, rel, { now = Date.now(), via = 'sec' } = {}) {
  const n = heldNote(cfg, rel, 'followup');
  const completed = todayIn(cfg.settings.timezone, now);
  setFields(cfg, n.abs, { status: 'done', completed });
  logAction(cfg, { action: 'followup_done', target: n.title, summary: `marked done ${where(via)}`, status: 'marked' });
  return { path: n.rel, title: n.title, status: 'done', completed };
}

export const DRAFT_MARKS = ['sent', 'discarded'];

// sent: the user sent it themselves (nothing is sent from here). discarded: kept as a note.
export function markDraft(cfg, rel, status, { now = Date.now(), via = 'sec' } = {}) {
  if (!DRAFT_MARKS.includes(status)) throw new HeldError(400, 'bad_value', 'status must be sent or discarded');
  const n = heldNote(cfg, rel, 'draft');
  const date = todayIn(cfg.settings.timezone, now);
  const fields = status === 'sent' ? { status, sent: date, sent_by: 'user' } : { status, discarded: date };
  setFields(cfg, n.abs, fields);
  logAction(cfg, { action: status === 'sent' ? 'draft_marked_sent' : 'draft_discarded', target: n.title, summary: `${status === 'sent' ? 'you sent it yourself; marked' : 'discarded'} ${where(via)}`, status: 'marked' });
  return { path: n.rel, title: n.title, ...fields };
}

// ---------- dismissed blocked actions ----------

const MAX_DISMISSED = 300;
const KEEP_DAYS = 60;
const dismissFile = () => path.join(cacheDir(), 'held-dismissed.json');
export const rowKey = (r) => `${r.when}\u0000${r.action}\u0000${r.target}`;

function readDismissed() {
  try { const d = JSON.parse(fs.readFileSync(dismissFile(), 'utf8')); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; } catch { return {}; }
}
function writeDismissed(all) {
  const f = dismissFile(); const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
  fs.renameSync(tmp, f);
  try { fs.chmodSync(f, 0o600); } catch { /* best effort */ }
}

// Keys of what this vault's user dismissed: blocked Log.md rows (rowKey) and, from Needs your
// input (#120), any other item by its own key ("conflict:<id>", "draft:<path>", "followup:<path>").
export function dismissedKeys(cfg) {
  const list = readDismissed()[cfg.rootDir];
  return new Set(Array.isArray(list) ? list.filter((r) => r && typeof r === 'object').map((r) => (typeof r.key === 'string' ? r.key : rowKey(r))) : []);
}

export const ITEM_KEY = /^(conflict:[0-9a-f]{12}|draft:[^\u0000-\u001f]{1,400}|followup:[^\u0000-\u001f]{1,400}|debt:[^\u0000-\u001f]{1,160})$/;

// Hides one item from Needs your input. The note or conflict itself is untouched: a draft stays a
// draft, a follow-up stays open, a conflict stays on the calendar as it is.
export function dismissItem(cfg, key, { now = Date.now() } = {}) {
  if (!ITEM_KEY.test(String(key))) throw new HeldError(400, 'bad_key', 'That is not an item from Needs your input.');
  const all = readDismissed();
  const cutoff = formatLocal(now - KEEP_DAYS * 86400000, cfg.settings.timezone);
  const mine = (Array.isArray(all[cfg.rootDir]) ? all[cfg.rootDir] : []).filter((r) => r && typeof r === 'object' && String(r.at || '') >= cutoff);
  if (mine.some((r) => r.key === key)) return { dismissed: true, already: true };
  mine.push({ key, at: formatLocal(now, cfg.settings.timezone) });
  all[cfg.rootDir] = mine.slice(-MAX_DISMISSED);
  writeDismissed(all);
  return { dismissed: true };
}

export function dismissBlocked(cfg, { when, action, target }, { now = Date.now() } = {}) {
  const row = logRows(cfg, '').find((r) => r.status === 'blocked' && r.when === when && r.action === action && r.target === target);
  if (!row) throw new HeldError(404, 'not_blocked', 'No blocked action like that in Log.md.');
  const all = readDismissed();
  const cutoff = formatLocal(now - KEEP_DAYS * 86400000, cfg.settings.timezone);
  const mine = (Array.isArray(all[cfg.rootDir]) ? all[cfg.rootDir] : []).filter((r) => r && typeof r === 'object' && String(r.at || '') >= cutoff);
  if (mine.some((r) => typeof r.key !== 'string' && rowKey(r) === rowKey(row))) return { dismissed: true, already: true };
  mine.push({ when: row.when, action: row.action, target: row.target, at: formatLocal(now, cfg.settings.timezone) });
  all[cfg.rootDir] = mine.slice(-MAX_DISMISSED);
  writeDismissed(all);
  logAction(cfg, { action: 'blocked_dismissed', target: row.action, summary: `dismissed the ${row.when} block from the dashboard (the blocked row stays above)`, status: 'marked' });
  return { dismissed: true };
}
