// Time tracking (#15): start/finish records for calendar blocks and the estimates built from them.
// Records are rows appended to one `type: timelog` note per day ("Time log YYYY-MM-DD"). Notes are
// only created or appended to, never rewritten, moved or deleted. Estimates are read-only: nothing
// here edits the calendar; skills use `sec time estimate` when sizing a new block.

import fs from 'node:fs';
import path from 'node:path';
import { createNote, appendToNote, findNotes } from './vault.mjs';
import { readNoteText } from './yaml.mjs';
import { collectEvents } from './calendar.mjs';
import { fmtEvents } from './views.mjs';
import { formatLocal, parseWhen, todayIn, addDays } from './tz.mjs';

export const TIME_ACTIONS = ['start', 'finish'];
export const GROUP_BY = ['summary', 'prefix', 'code', 'tag'];
export const STALE_MS = 16 * 3600000; // an open start older than this was forgotten, not still running
export const EARLY_START_MS = 15 * 60000; // Start shows up to 15 minutes before a block
const MAX_TEXT = 200;
export const RECENT = 20; // estimates use each kind's most recent sessions
const ROUND = 5;
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

export class TimeError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const HEADER = '| When | Action | Task | Kind | Block | Planned min | Event |\n|---|---|---|---|---|---|---|\n';
const clean = (v) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
// Table cells escape `\` as `\\` and `|` as `\|`, so any title round-trips exactly.
const esc = (v) => clean(v).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
function cells(line) {
  const s = line.trim().replace(/^\|/, '');
  const out = []; let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && (s[i + 1] === '\\' || s[i + 1] === '|')) { cur += s[++i]; continue; }
    if (c === '|') { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// ---------- grouping ----------

const words = (t) => String(t).toLowerCase()
  .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
  .replace(/[^\p{L}\p{N}\s]/gu, ' ')
  .split(/\s+/).filter((w) => w && !/^\d+$/.test(w)).join(' ');

// The task kind a summary belongs to, so "Homework 4" and "Homework 5" share history.
//   summary: the summary without numbers, dates and punctuation ("Homework 5" → "homework")
//   prefix:  the part before the first ":", " - ", "|", "(" ("Lecture 12: Entropy" → "lecture")
//   code:    the first course-style code ("PHY2048 exam review" → "PHY2048")
//   tag:     the first #tag or leading [tag] ("Write #thesis" → "thesis")
// Anything a mode can't find falls back to `summary`.
export function kindOf(summary, groupBy = 'summary') {
  const t = clean(summary);
  const base = () => words(t) || t.toLowerCase() || 'untitled';
  if (groupBy === 'prefix') { const p = t.split(/\s*(?::|\s[-–—]\s|\||\()\s*/)[0]; return words(p) || base(); }
  if (groupBy === 'code') { const m = t.match(/\b([A-Z]{2,5})[ -]?(\d{3,4}[A-Z]?)\b/); return m ? `${m[1]}${m[2]}` : base(); }
  if (groupBy === 'tag') { const m = t.match(/#([\p{L}\p{N}_/-]+)/u) || t.match(/^\[([^\]]+)\]/); return m ? m[1].toLowerCase() : base(); }
  return base();
}

// ---------- reading ----------

// Every record in every time-log note, oldest first.
export function timeRecords(cfg) {
  const rows = [];
  for (const n of findNotes(cfg, { type: 'timelog' })) {
    let body;
    try { ({ body } = readNoteText(fs.readFileSync(path.join(cfg.vault, n.path), 'utf8'))); } catch { continue; }
    for (const line of body.split('\n')) {
      if (!line.trim().startsWith('|')) continue;
      const [when, action, summary, kind, block, planned, uid] = cells(line);
      if (!LOCAL.test(when || '') || !TIME_ACTIONS.includes(action)) continue;
      const p = Number(planned);
      rows.push({ when, action, summary: summary || '', kind: kind || '', block: LOCAL.test(block || '') ? block : '', planned_min: planned && p > 0 ? p : null, uid: uid || '', note: n.path });
    }
  }
  return rows.sort((a, b) => a.when.localeCompare(b.when));
}

const keyOf = (r) => `${r.uid || clean(r.summary).toLowerCase()}|${r.block || ''}`;

// Pair starts with finishes. Returns finished sessions and still-open starts.
export function sessions(cfg, records = timeRecords(cfg)) {
  const tz = cfg.settings.timezone; const groupBy = cfg.settings.time_group_by;
  const open = new Map(); const done = [];
  for (const r of records) {
    const k = keyOf(r);
    if (r.action === 'start') { open.set(k, r); continue; } // a restart replaces a forgotten start
    const s = open.get(k);
    if (!s) continue;
    open.delete(k);
    const actual = Math.round((parseWhen(r.when, tz) - parseWhen(s.when, tz)) / 60000);
    done.push({ ...view(s, groupBy), finish: r.when, actual_min: actual });
  }
  return { done, open: [...open.values()].map((s) => view(s, groupBy)) };
}

function view(s, groupBy) {
  return { summary: s.summary, kind: s.kind || kindOf(s.summary, groupBy), uid: s.uid || undefined, block: s.block || undefined, planned_min: s.planned_min, start: s.when };
}

const usable = (x) => x.actual_min >= 1 && x.actual_min * 60000 <= STALE_MS;
const median = (xs) => { if (!xs.length) return null; const a = [...xs].sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };
const round = (n, to = ROUND) => Math.max(to, Math.round(n / to) * to);

// ---------- writing ----------

function dayNote(cfg, date) {
  const hit = findNotes(cfg, { type: 'timelog' }).find((n) => String(n.date || '').slice(0, 10) === date);
  if (hit) return hit.path;
  const f = createNote(cfg, {
    type: 'timelog', title: `Time log ${date}`, fields: { date },
    body: `# Time log ${date}\n\nStart and finish times for calendar blocks, logged from the dashboard or \`sec time\`.\nClaude uses them to estimate how long each kind of task really takes. Add rows, don't edit old ones.\n\n${HEADER}`,
  });
  return path.relative(cfg.vault, f);
}

// Open sessions matching the given filters, newest first.
function openMatching(cfg, { uid, summary, block } = {}, now = Date.now()) {
  const tz = cfg.settings.timezone;
  return sessions(cfg).open
    // An event with a UID is matched by UID (+ block) alone, so renaming it mid-block still pairs;
    // the title only identifies tasks that have no UID.
    .filter((o) => (uid ? o.uid === uid : !summary || clean(o.summary).toLowerCase() === clean(summary).toLowerCase()) && (!block || o.block === block))
    .map((o) => ({ ...o, stale: now - parseWhen(o.start, tz) > STALE_MS }))
    .sort((a, b) => b.start.localeCompare(a.start));
}

// Append one start or finish. `at` defaults to now. A start for a block that's already running,
// or a finish with nothing to finish, is refused (409) so the log stays pairable.
export function recordTime(cfg, { action, summary = '', uid = '', block = '', planned_min = null, kind = '', at = Date.now() }) {
  const st = cfg.settings; const tz = st.timezone;
  if (!st.time_tracking) throw new TimeError(403, 'disabled', 'Time tracking is off (time_tracking: false in Settings).');
  if (!TIME_ACTIONS.includes(action)) throw new TimeError(400, 'bad_action', 'action must be start or finish');
  let rec;
  if (action === 'start') {
    if (!clean(summary)) throw new TimeError(400, 'bad_summary', 'A task name is required');
    rec = { summary: clean(summary), uid: clean(uid), block: LOCAL.test(block) ? block : '', planned_min: planned_min > 0 ? Math.round(planned_min) : null, kind: clean(kind) };
    if (openMatching(cfg, rec, at).some((o) => !o.stale && keyOf({ ...o, when: o.start }) === keyOf(rec))) throw new TimeError(409, 'already_started', `"${rec.summary}" is already started.`);
  } else {
    const [s] = openMatching(cfg, { uid: clean(uid), summary, block: LOCAL.test(block) ? block : '' }, at);
    if (!s) throw new TimeError(409, 'not_started', summary || uid ? `"${clean(summary) || uid}" hasn't been started.` : 'Nothing has been started.');
    rec = { summary: s.summary, uid: s.uid || '', block: s.block || '', planned_min: s.planned_min, kind: s.kind && s.kind !== kindOf(s.summary, st.time_group_by) ? s.kind : '' };
  }
  const when = formatLocal(at, tz);
  const note = dayNote(cfg, todayIn(tz, at));
  appendToNote(cfg, note, `| ${when} | ${action} | ${esc(rec.summary)} | ${esc(rec.kind)} | ${rec.block} | ${rec.planned_min ?? ''} | ${esc(rec.uid)} |`);
  return { action, when, note, summary: rec.summary, kind: rec.kind || kindOf(rec.summary, st.time_group_by), uid: rec.uid || undefined, block: rec.block || undefined, planned_min: rec.planned_min };
}

// ---------- views ----------

export function timeStatus(cfg, { now = Date.now() } = {}) {
  const tz = cfg.settings.timezone; const today = todayIn(tz, now);
  const { done, open } = sessions(cfg);
  return {
    enabled: !!cfg.settings.time_tracking, now: formatLocal(now, tz),
    open: open.map((o) => ({ ...o, elapsed_min: Math.round((now - parseWhen(o.start, tz)) / 60000), stale: now - parseWhen(o.start, tz) > STALE_MS })).reverse(),
    today: done.filter((d) => d.finish.slice(0, 10) === today || d.start.slice(0, 10) === today),
  };
}

// Per kind: how long it actually took against what was planned. `days` limits to recent sessions.
export function timeStats(cfg, { days = 0, now = Date.now() } = {}) {
  const tz = cfg.settings.timezone;
  const since = days > 0 ? addDays(todayIn(tz, now), -days) : '';
  const groups = new Map();
  for (const x of sessions(cfg).done.filter(usable)) {
    if (x.start.slice(0, 10) < since) continue;
    if (!groups.has(x.kind)) groups.set(x.kind, []);
    groups.get(x.kind).push(x);
  }
  const kinds = [...groups.entries()].map(([kind, all]) => {
    const xs = all.slice(-RECENT);
    const planned = xs.filter((x) => x.planned_min);
    const ratio = median(planned.map((x) => x.actual_min / x.planned_min));
    return {
      kind, sessions: all.length, used: xs.length, planned_sessions: planned.length,
      median_actual_min: median(xs.map((x) => x.actual_min)),
      median_planned_min: median(planned.map((x) => x.planned_min)),
      ratio: ratio === null ? null : Math.round(ratio * 100) / 100,
      typical_over_min: planned.length ? Math.round(median(planned.map((x) => x.actual_min - x.planned_min))) : null,
      last: xs[xs.length - 1].finish, examples: [...new Set(xs.map((x) => x.summary))].slice(-3),
    };
  }).sort((a, b) => b.sessions - a.sessions || a.kind.localeCompare(b.kind));
  return { group_by: cfg.settings.time_group_by, min_samples: Number(cfg.settings.time_min_samples), days: days || null, kinds };
}

// How long to block for `summary`. With a planned `duration`, scale it by how far this kind
// usually runs over or under; otherwise use the kind's typical length. Too few samples → the plan
// (or default_meeting_min) unchanged.
export function timeEstimate(cfg, summary, { duration = null, stats = null } = {}) {
  const st = cfg.settings;
  const kind = kindOf(summary, st.time_group_by);
  const min = Math.max(1, Number(st.time_min_samples) || 1);
  const k = (stats || timeStats(cfg)).kinds.find((x) => x.kind === kind);
  const planned = Number(duration) > 0 ? Number(duration) : null;
  const base = { summary: clean(summary), kind, group_by: st.time_group_by, samples: k ? k.used : 0, min_samples: min, planned_min: planned };
  const fallback = planned || Number(st.default_meeting_min) || 30;
  if (!st.time_tracking) return { ...base, enough_data: false, suggested_min: fallback, basis: 'default', note: 'Time tracking is off.' };
  if (!k || k.used < min) return { ...base, enough_data: false, suggested_min: fallback, basis: 'default', note: `Fewer than ${min} finished "${kind}" sessions; use the planned length.` };
  const out = { ...base, enough_data: true, median_actual_min: k.median_actual_min, median_planned_min: k.median_planned_min, ratio: k.ratio };
  if (planned && k.ratio && k.planned_sessions >= min) return { ...out, suggested_min: round(planned * k.ratio), basis: 'ratio', note: `"${kind}" usually takes ${Math.round(k.ratio * 100)}% of the time planned.` };
  return { ...out, suggested_min: round(k.median_actual_min), basis: 'median', note: `"${kind}" usually takes about ${Math.round(k.median_actual_min)} min.` };
}

// ---------- calendar lookups ----------

// Timed, non-deadline events overlapping [from, to), formatted in the user's zone.
async function blocks(cfg, fromMs, toMs) {
  const st = cfg.settings;
  const { events } = await collectEvents(st, fromMs, toMs);
  return fmtEvents(events, st.timezone, st.all_day_is_busy).filter((e) => !e.allDay && e.start !== e.end && e.status !== 'CANCELLED' && !/^event-assignment-/.test(e.uid || ''));
}

// The block a start/finish refers to: by UID (or exact summary when the event has none) and its
// local start time. Without a start, the occurrence running at `now`, else the next one today.
export async function findBlock(cfg, { uid = '', summary = '', start = '' }, now = Date.now()) {
  const tz = cfg.settings.timezone;
  const list = await blocks(cfg, now - STALE_MS, now + STALE_MS);
  const hits = list.filter((e) => (uid ? e.uid === uid : clean(e.summary) === clean(summary)) && (!start || e.start === start));
  if (!hits.length) return null;
  const at = (e, k) => parseWhen(e[k], tz);
  return hits.find((e) => at(e, 'start') - EARLY_START_MS <= now && now < at(e, 'end'))
    || hits.filter((e) => at(e, 'start') > now).sort((a, b) => a.start.localeCompare(b.start))[0]
    || hits[hits.length - 1];
}

export const plannedMin = (e, tz) => Math.round((parseWhen(e.end, tz) - parseWhen(e.start, tz)) / 60000);

// POST /api/timelog. Body: { action, uid?, summary?, start } naming one of today's blocks.
// Strict: only these keys, short single-line strings, a real block on the calendar, and Start
// only while the block is on (or just before). The time recorded is the server's clock.
export async function dashboardTime(cfg, body, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TimeError(400, 'bad_request', 'Expected { action, uid, summary, start }');
  for (const k of Object.keys(body)) if (!['action', 'uid', 'summary', 'start'].includes(k)) throw new TimeError(400, 'unknown', `Unknown field "${k}"`);
  const { action, uid = '', summary = '', start } = body;
  if (!TIME_ACTIONS.includes(action)) throw new TimeError(400, 'bad_action', 'action must be start or finish');
  for (const [k, v] of [['uid', uid], ['summary', summary]]) {
    if (typeof v !== 'string' || v.length > MAX_TEXT * 2 || /[\r\n]/.test(v)) throw new TimeError(400, 'bad_value', `${k} must be one short line of text`);
  }
  if (typeof start !== 'string' || !LOCAL.test(start)) throw new TimeError(400, 'bad_value', 'start must be YYYY-MM-DDTHH:MM');
  if (!uid && !summary.trim()) throw new TimeError(400, 'bad_value', 'uid or summary is required');
  if (!cfg.settings.time_tracking) throw new TimeError(403, 'disabled', 'Time tracking is off (time_tracking: false in Settings).');
  const tz = cfg.settings.timezone;
  const ev = await findBlock(cfg, { uid, summary, start }, now);
  if (!ev) throw new TimeError(404, 'no_event', 'That block is not on your calendar today.');
  // findBlock searches ±16 h, so near midnight it can match yesterday's or tomorrow's block. Only
  // today's blocks count; a finish may still close a block started yesterday that is open (overran).
  const today = todayIn(tz, now);
  if (String(ev.start).slice(0, 10) !== today
    && !(action === 'finish' && openMatching(cfg, { uid: ev.uid || '', summary: ev.summary || '', block: ev.start }, now).length)) {
    throw new TimeError(404, 'no_event', 'That block is not on your calendar today.');
  }
  if (action === 'start') {
    const s = parseWhen(ev.start, tz); const e = parseWhen(ev.end, tz);
    if (now < s - EARLY_START_MS || now >= e) throw new TimeError(409, 'not_now', 'You can only start a block while it is on.');
  }
  const recorded = recordTime(cfg, { action, summary: ev.summary || 'Untitled', uid: ev.uid || '', block: ev.start, planned_min: plannedMin(ev, tz), at: now });
  return { recorded, timelog: dashboardTimelog(cfg, now) };
}

// What the home page needs: whether tracking is on, open starts (not stale) and today's finished blocks.
export function dashboardTimelog(cfg, now = Date.now()) {
  const st = timeStatus(cfg, { now });
  const pick = (x) => ({ summary: x.summary, uid: x.uid, block: x.block, start: x.start, planned_min: x.planned_min });
  return {
    enabled: st.enabled,
    open: st.open.filter((o) => !o.stale).map((o) => ({ ...pick(o), elapsed_min: o.elapsed_min })),
    done: st.today.map((d) => ({ ...pick(d), finish: d.finish, actual_min: d.actual_min })),
  };
}
