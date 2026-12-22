// Data for the web dashboard. Read-only: nothing here writes to the vault (the time-log write is in timelog.mjs).

import fs from 'node:fs';
import path from 'node:path';
import { findNotes } from './vault.mjs';
import { readNoteText } from './yaml.mjs';
import { ACTIONS, permission } from './config.mjs';
import { inboxes, inboxLink } from './email.mjs';
import { collectEvents } from './calendar.mjs';
import { connectorStatus } from './connector-cal.mjs';
import { parseWhen, todayIn, addDays, daysBetween, formatLocal } from './tz.mjs';
import { timeStats, kindOf, dashboardTimelog } from './timelog.mjs';
import { planDay, dayPlanningOn, isRoutineItem } from './dayplan.mjs';
import { fmtEvents, followupsDue, peopleDue, invoicesDue, expenseSummary, logRows, nextBirthday, isRemovedExpense } from './views.mjs';
import { plaidSummary, plaidMoney } from './plaid.mjs';
import { incomePicture, budgetPlan, reallocate, DEFAULT_PRIORITY } from './budgetplan.mjs';
import { MAX_TEXT as MAX_SPOKEN } from './tts.mjs';
import { briefingSpeech, spokenTriage, withoutSpokenSection } from './speech-script.mjs';
import { dismissedKeys, rowKey } from './held.mjs';

// First prose paragraph of a note body: skips headings, callouts, lists and embeds.
export function leadParagraph(body) {
  const paras = String(body || '').split(/\n\s*\n/);
  for (const p of paras) {
    const t = p.trim();
    if (!t || /^(#|>|-|\*|\d+\.|!\[\[|\||```)/.test(t)) continue;
    return t.replace(/\s*\n\s*/g, ' ').replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_, a, b) => b || a).replace(/[*_`]/g, '');
  }
  return null;
}

// Body of the briefing after its `#` title and lead sentence, for the full briefing on the home page.
export function briefingRest(body) {
  const lead = leadParagraph(body);
  const paras = String(body || '').replace(/^\s*# [^\n]*\n/, '').split(/\n\s*\n/);
  let dropped = false;
  const rest = paras.filter((p) => {
    if (dropped || !lead) return true;
    const t = p.trim();
    if (/^(#|>|-|\*|\d+\.|!\[\[|\||```)/.test(t) || !t) return true;
    dropped = true; return false;
  });
  return rest.join('\n\n').trim().slice(0, 12000) || null;
}

function noteBody(cfg, n) {
  try { return readNoteText(fs.readFileSync(path.join(cfg.vault, n.path), 'utf8')).body; } catch { return null; }
}

// Notes of `type` titled "<prefix> YYYY-MM-DD..." on or before `date`, newest first.
function datedNotes(cfg, type, prefix, date) {
  const re = new RegExp(`^${prefix} (\\d{4}-\\d{2}-\\d{2})`);
  return findNotes(cfg, { type })
    .map((n) => ({ n, d: n.title.match(re)?.[1] }))
    .filter((x) => x.d && x.d <= date)
    .sort((a, b) => b.n.title.localeCompare(a.n.title));
}
const latestDated = (cfg, type, prefix, date) => datedNotes(cfg, type, prefix, date)[0] || null;

// The latest briefing on or before `date`. `spoken` is what Read aloud says (#109): the brief's own
// "Read aloud" callout when it has one, else a script made from its sections (lib/speech-script.mjs).
// The callout is left out of `body`, so the page doesn't show it twice. With full: true, `text` is the
// note's whole body.
export function latestBriefing(cfg, date, { full = false } = {}) {
  const hit = latestDated(cfg, 'briefing', 'Briefing', date);
  if (!hit) return null;
  const body = noteBody(cfg, hit.n);
  const spoken = body ? briefingSpeech(body, { settings: cfg.settings, data: { kind: hit.n.kind, date: hit.n.date ?? hit.d }, title: hit.n.title, isRoutine: (t, n) => isRoutineItem({ title: t, location: n }, cfg.settings) }).slice(0, MAX_SPOKEN) : null;
  const shown = body ? withoutSpokenSection(body) : null;
  return { title: hit.n.title, date: hit.d, created: hit.n.created ? String(hit.n.created) : null, path: hit.n.path, summary: shown ? leadParagraph(shown) : null, body: shown ? briefingRest(shown) : null, spoken: spoken || null, ...(full ? { text: body || '' } : {}) };
}

// What Read aloud says for a triage note: its buckets as sentences, times and symbols in words.
export const triageSpeech = (body, today) => spokenTriage(triageBuckets(body, Infinity), { lead: leadParagraph(body) || '', today });

// ---------- inbox triage ----------

const BUCKETS = [
  ['Urgent', /urgent/i], ['Reply', /repl/i], ['Delegate', /delegat/i], ['Waiting', /wait/i],
  ['FYI', /fyi|info/i], ['Archive', /archiv|newsletter|promo/i], ['Suspicious', /suspicious|phish/i],
];
const plain = (v) => String(v ?? '').replace(/\[\[([^\]|]+)\|?([^\]]*)\]\]/g, (_, a, b) => b || a).replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`]/g, '').replace(/<[^>]*>/g, '').trim();
// A bucket with no rows or items gives its count only in a clear form (#76): a heading that ends in
// "(2)" or "2", or prose that starts with the number ("14 newsletters", "Archive: 14 newsletters",
// "6 (personal): …"). Stray numbers in prose ("I-9", "due 12-15") and "None …" count as 0.
const headingCount = (text) => { const m = String(text).trim().match(/(?:\((\d{1,4})\)|\s(\d{1,4}))$/); return m ? Number(m[1] ?? m[2]) : 0; };
const textCount = (text) => {
  const t = plain(text);
  if (/^(none|no|nothing)\b/i.test(t)) return 0;
  const m = t.match(/^(?:[^\d:.]{1,40}:\s*)?(\d{1,4})\b/);
  return m ? Number(m[1]) : 0;
};
// Table cells, not splitting on escaped pipes or the alias pipe inside a [[wikilink|alias]].
const cellsOf = (line) => line.trim().replace(/^\||\|$/g, '').replace(/\[\[[^\]]*\]\]/g, (w) => w.replace(/\\?\|/g, '\u0000'))
  .split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|').replace(/\u0000/g, '|'));

// A triage note has one section per bucket (heading like "🔴 Urgent (2)"), usually a table of
// sender / subject / summary / action, or just a count ("Archive: 14 newsletters").
// `limit` caps the threads kept per bucket (the home page shows 5; the inbox page all).
export function triageBuckets(body, limit = 5) {
  const sections = []; let cur = null;
  for (const line of String(body || '').split('\n')) {
    const h = line.match(/^#{2,4}\s+(.*)$/);
    if (h) { cur = { heading: h[1], header: null, sep: false, rows: [], items: [], text: '' }; sections.push(cur); continue; }
    if (!cur) continue;
    const t = line.trim();
    if (t.startsWith('|')) {
      const cells = cellsOf(t);
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) cur.sep = true;
      else if (!cur.sep) cur.header = cells.map((c) => plain(c).toLowerCase());
      else cur.rows.push(cells.map(plain));
    } else if (/^([-*]|\d+\.)\s+/.test(t)) cur.items.push(plain(t.replace(/^([-*]|\d+\.)\s+(\[.\]\s+)?/, '')));
    else if (t) cur.text += ` ${t}`;
  }
  const out = [];
  for (const sec of sections) {
    const b = BUCKETS.find(([, re]) => re.test(sec.heading));
    if (!b || out.some((o) => o.name === b[0])) continue;
    const col = (re, fallback) => { const i = (sec.header || []).findIndex((h) => re.test(h)); return i >= 0 ? i : fallback; };
    const iFrom = col(/sender|from|who/, 0); const iSubj = col(/subject|thread|email/, 1); const iSum = col(/summary|what|note/, 2);
    const iAct = col(/action|next/, -1);
    const iBox = col(/^(inbox|account|mailbox)$/, -1); // which inbox the thread came from (#38)
    const items = sec.rows.length
      ? sec.rows.map((r) => ({ from: r[iFrom] || '', subject: r[iSubj] || '', summary: r[iSum] || '', ...(iAct >= 0 && r[iAct] ? { action: r[iAct] } : {}), ...(iBox >= 0 && r[iBox] ? { inbox: r[iBox] } : {}) }))
      : sec.items.map((x) => ({ from: '', subject: x, summary: '' }));
    const count = items.length || headingCount(sec.heading) || textCount(sec.text);
    // What the bucket says when it lists no threads (#149): "5 threads (personal): promos from three stores…".
    const said = plain(sec.text).trim();
    const note = !items.length && said && !/^(none|no|nothing)\b/i.test(said) ? said.replace(/^\d{1,4}\s+(threads?|emails?|messages?)\s*(\([^)]*\))?\s*:?\s*/i, '').slice(0, 300) : '';
    out.push({ name: b[0], count, items: items.slice(0, limit), ...(note ? { note } : {}) });
  }
  return out.sort((a, b) => BUCKETS.findIndex(([n]) => n === a.name) - BUCKETS.findIndex(([n]) => n === b.name));
}

function latestTriage(cfg, date) {
  const hit = latestDated(cfg, 'triage', 'Triage', date);
  if (!hit) return null;
  const body = noteBody(cfg, hit.n);
  return { title: hit.n.title, date: hit.d, created: hit.n.created ? String(hit.n.created) : null, path: hit.n.path, summary: body ? leadParagraph(body) : null, buckets: body ? triageBuckets(body) : [] };
}

// ---------- event details ----------

const MEETING_HOSTS = /(^|\.)(zoom\.us|meet\.google\.com|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com|meet\.jit\.si)$/i;
const httpUrl = (u) => { try { const x = new URL(String(u).trim()); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };
const urlsIn = (text) => (String(text || '').match(/https?:\/\/[^\s<>"')\]]+/g) || []).map(httpUrl).filter(Boolean);

// `link`: the event's own URL, else a web link in its location. `join`: a video-call link from the
// location or description (Canvas lectures put Zoom there and their own calendar page in URL).
export function eventLinks(e) {
  const inLoc = urlsIn(e.location);
  const join = [...inLoc, ...urlsIn(e.description)].find((u) => MEETING_HOSTS.test(new URL(u).hostname)) || null;
  const link = httpUrl(e.url || '') || inLoc.find((u) => u !== join) || null;
  return { link: link || undefined, join: join && join !== link ? join : undefined };
}

// Feed descriptions (Canvas especially) carry underline rules and long runs of blank lines.
export function cleanDescription(text, max = 1500) {
  const t = String(text || '').split('\n').filter((l) => !/^\s*[-=_]{3,}\s*$/.test(l)).join('\n')
    .replace(/\[\]\s*\(https?:[^)]*\)/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t || undefined;
}

// Assignments: Canvas exports each one as UID event-assignment-<id>, all-day when it is due at
// 11:59 pm and otherwise a zero-length event at the due time. Any zero-length timed event is a deadline too.
export function deadlineOf(f) {
  const canvas = /^event-assignment-/.test(f.uid || '');
  if (f.allDay) return canvas ? `${f.start}T23:59` : null;
  return canvas || f.start === f.end ? f.start : null;
}

const wikiTargets = (v) => [...String(v ?? '').matchAll(/\[\[([^\]|#]+)/g)].map((m) => m[1].split('/').pop().replace(/\.md$/, '').trim().toLowerCase());

// Meeting note for an event (by event_uid, else by its "YYYY-MM-DD <summary>" title) and the open
// follow-ups that came out of it (source links the meeting note, or event_uid matches).
function eventNotes(cfg) {
  const byUid = new Map(); const byTitle = new Map();
  for (const m of findNotes(cfg, { type: 'meeting' })) {
    if (m.event_uid) byUid.set(String(m.event_uid), m);
    byTitle.set(m.title.toLowerCase(), m);
  }
  const open = findNotes(cfg, { type: 'followup' }).filter((n) => !['done', 'dropped'].includes(String(n.status || 'open')));
  return (f) => {
    const m = (f.uid && byUid.get(f.uid)) || byTitle.get(`${f.start.slice(0, 10)} ${f.summary || ''}`.toLowerCase());
    const tasks = open
      .filter((n) => (f.uid && String(n.event_uid || '') === f.uid) || (m && wikiTargets(n.source).includes(m.title.toLowerCase())))
      .map((n) => ({ path: n.path, title: n.title, kind: s(n.kind) || 'todo', due: n.due ? String(n.due).slice(0, 10) : null }));
    return {
      meeting: m ? { path: m.path, title: m.title, status: s(m.status) } : undefined,
      tasks: tasks.length ? tasks : undefined,
    };
  };
}

// `busy` is decided in one place and then narrowed in exactly one way:
//   1. fmtEvents applies the base rule — not transparent/cancelled, and
//      all-day events only count when all_day_is_busy is on.
//   2. a deadline is never occupied time, so it overrides step 1 even when
//      all_day_is_busy is on. This is deliberate, not a leftover: deadlineOf
//      also matches zero-duration *timed* events, which step 1 doesn't cover.
// Passing the setting through is what stops step 1 being silently skipped here.
function dayEvents(cfg, raw, tz) {
  const notesFor = eventNotes(cfg);
  const typicalFor = typicalLengths(cfg);
  return fmtEvents(raw, tz, cfg.settings.all_day_is_busy).map((f, i) => {
    const due = deadlineOf(f);
    return {
      ...f,
      ...(due ? { deadline: true, due, busy: false } : {}),
      ...eventLinks(raw[i]),
      description: cleanDescription(raw[i].description),
      ...notesFor(f),
      ...(!f.allDay && !due ? typicalFor(f.summary) : {}),
    };
  });
}

const s = (v) => (v === null || v === undefined ? undefined : String(v));

// How long blocks like this one usually take, once there are time_min_samples finished ones.
function typicalLengths(cfg) {
  const st = cfg.settings;
  if (!st.time_tracking) return () => ({});
  let kinds = [];
  try { kinds = timeStats(cfg).kinds; } catch { /* unreadable log: no estimates */ }
  const min = Math.max(1, Number(st.time_min_samples) || 1);
  const by = new Map(kinds.filter((k) => k.used >= min).map((k) => [k.kind, k]));
  return (summary) => {
    const k = by.get(kindOf(summary || '', st.time_group_by));
    return k ? { typical_min: Math.round(k.median_actual_min), typical_samples: k.used } : {};
  };
}

// The page polls every minute, so feeds are re-read at most a minute old instead of the CLI's 15
// (#77); `refresh` downloads them now (the Refresh button, after a connector edit, #74).
export const HOME_FEED_TTL_MS = 60000;

// Minutes for a local "YYYY-MM-DDTHH:MM" time, for gaps between two of them (both read the same way).
const localMin = (t) => { const ms = Date.parse(`${String(t || '').slice(0, 16)}:00Z`); return Number.isNaN(ms) ? NaN : ms / 60000; };

// A blocked send that names its recipients ("blocked by guard (to a@x.com)") and is followed, within
// 30 minutes, by a draft to one of them: the draft stands for it (#122). No recipients, no match.
function draftedInstead(r, later) {
  const to = /\(to ([^)]+)\)$/.exec(r.summary || '')?.[1]?.toLowerCase().split(/,\s*/).filter(Boolean) || [];
  if (!to.length) return false;
  return later.some((x) => x.action === 'draft_email' && localMin(x.when) - localMin(r.when) <= 30
    && String(x.target || '').toLowerCase().split(/,\s*/).some((a) => to.includes(a)));
}

export async function homeData(cfg, { date = null, now = Date.now(), refresh = false } = {}) {
  const st = cfg.settings; const tz = st.timezone;
  const day = date || todayIn(tz, now);
  const from = parseWhen(day, tz, now); const to = parseWhen(addDays(day, 1), tz, now);
  let cal = { events: [], warnings: [], feeds_as_of: null };
  try { cal = await collectEvents(st, from, to, { feedTtlMs: refresh ? 0 : HOME_FEED_TTL_MS }); } catch (e) { cal.warnings.push(e.message); }

  const drafts = findNotes(cfg, { type: 'draft', where: { status: 'draft|' } })
    .map((n) => ({ path: n.path, title: n.title, to: s(n.to), subject: s(n.subject), channel: s(n.channel) || 'email', created: s(n.created) }))
    .sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
  const log = logRows(cfg, day);
  const spend = expenseSummary(cfg, day.slice(0, 7));
  // Blocked actions the user dismissed from Held for you (#107); Log.md still has them.
  const dismissed = dismissedKeys(cfg);

  return {
    date: day,
    now: formatLocal(now, tz),
    timezone: tz,
    name: st.name || '',
    work_start: st.work_start,
    work_end: st.work_end,
    break_words: Array.isArray(st.dial_break_words) ? st.dial_break_words.map(String) : [],
    vault: path.basename(cfg.vault),
    root: cfg.root,
    settings_found: cfg.settingsFound,
    calendar_backend: st.calendar_backend,
    events: dayEvents(cfg, cal.events, tz),
    timelog: dashboardTimelog(cfg, now),
    calendar_warnings: cal.warnings,
    calendar_as_of: cal.feeds_as_of ? formatLocal(cal.feeds_as_of, tz) : null,
    ...(cal.google ? { google_calendar: { synced_at: cal.google.synced_at ? formatLocal(cal.google.synced_at, tz) : null, reauth: !!cal.google.reauth } } : {}),
    connector: connectorStatus(st, now), // calendar_backend: connector (#64): cache age, error, stale
    briefing: latestBriefing(cfg, day),
    triage: latestTriage(cfg, day),
    drafts: drafts.filter((d) => !dismissed.has(`draft:${d.path}`)),
    // Where Open in inbox goes, per inbox (#149); only inboxes with a link.
    inbox_links: inboxes(st).map((i) => ({ name: i.name, url: inboxLink(i) })).filter((x) => x.url),
    // #147: a card or loan payment due within 7 days, or overdue, until it is put away.
    debts_due: debtsDue(todayIn(tz, now)).filter((x) => !dismissed.has(`debt:${x.key}`)),
    // A blocked send that was saved as a draft right after shows as that draft only (#122).
    blocked: log.filter((r) => r.status === 'blocked' && !dismissed.has(rowKey(r))
      // The log is in the order things happened, so "after" holds within the same minute too.
      && !(r.action === 'send_email' && draftedInstead(r, log.slice(log.indexOf(r) + 1)))),
    sent_today: log.filter((r) => r.status === 'done').length,
    followups: (() => { const f = followupsDue(cfg, 0, day); return { ...f, due: f.due.filter((n) => !dismissed.has(`followup:${n.path}`)) }; })(),
    people: peopleDue(cfg, 7, day),
    invoices: invoicesDue(cfg, 7, day),
    spend,
    permissions: Object.fromEntries(ACTIONS.map((a) => [a, permission(st, a)])),
    // Minute-by-minute day plan (#70), only with day_planning: on.
    // Its conflicts go to Needs your input (#120); the plan itself is the calendar.
    ...(dayPlanningOn(st) ? { day_plan: await planDay(cfg, day, { events: cal.events }).then((p) => ({ ...p, conflicts: (p.conflicts || []).filter((c) => !dismissed.has(`conflict:${c.id}`)), ...(p.change_id && dismissed.has(`conflict:${p.change_id}`) ? { changes_dismissed: true } : {}) })).catch((e) => ({ enabled: true, items: [], conflicts: [], error: e.message })) } : {}),
  };
}

// "[[Jane Doe|Jane]]" / "[[Jane Doe]]" / "Jane Doe" → "jane doe", for matching notes to people.
const linkKey = (v) => String(v ?? '').trim().replace(/^(["'])(.*)\1$/, '$2').replace(/^\s*\[\[([^\]|#]+)[^\]]*\]\]\s*$/, '$1').trim().toLowerCase();
const list = (v) => (Array.isArray(v) ? v : v === null || v === undefined || v === '' ? [] : [v]).map(String);

// Everyone in the address book, with what's open with them. Read-only, like homeData.
export function contactsData(cfg, { now = Date.now() } = {}) {
  const today = todayIn(cfg.settings.timezone, now);
  const people = findNotes(cfg, { type: 'person' });
  const owner = new Map();
  for (const p of people) for (const k of [p.title, ...list(p.aliases)]) if (!owner.has(linkKey(k))) owner.set(linkKey(k), p.path);
  const byPath = new Map(people.map((p) => [p.path, { followups: [], meetings: [] }]));
  const attach = (who, kind, item) => { const p = owner.get(linkKey(who)); if (p) byPath.get(p)[kind].push(item); };

  for (const f of findNotes(cfg, { type: 'followup' })) {
    if (['done', 'dropped'].includes(String(f.status || 'open'))) continue;
    const due = f.due ? String(f.due).slice(0, 10) : null;
    attach(f.counterpart, 'followups', { path: f.path, title: f.title, kind: f.kind || 'todo', status: f.status || 'open', due, overdue: !!due && due < today });
  }
  for (const m of findNotes(cfg, { type: 'meeting' })) {
    const item = { path: m.path, title: m.title, date: m.date ? String(m.date).slice(0, 10) : m.title.slice(0, 10), status: s(m.status) };
    for (const a of new Set(list(m.attendees).map((x) => owner.get(linkKey(x))).filter(Boolean))) byPath.get(a).meetings.push(item);
  }

  const out = people.map((p) => {
    const nb = p.birthday ? nextBirthday(p.birthday, today) : null;
    const cadence = Number(p.cadence_days || 0) || null;
    const last = p.last_contact ? String(p.last_contact).slice(0, 10) : null;
    const reconnect = cadence ? (last ? addDays(last, cadence) : today) : null;
    let notes = null;
    try { notes = readNoteText(fs.readFileSync(path.join(cfg.vault, p.path), 'utf8')).body.trim().slice(0, 20000) || null; } catch { /* unreadable note */ }
    const { followups, meetings } = byPath.get(p.path);
    followups.sort((a, b) => String(a.due || '9999').localeCompare(String(b.due || '9999')));
    meetings.sort((a, b) => b.date.localeCompare(a.date));
    return {
      path: p.path, name: p.title, aliases: list(p.aliases), email: s(p.email), org: s(p.org), role: s(p.role),
      relationship: s(p.relationship), bio: s(p.bio), source: s(p.source), birthday: s(p.birthday), next_birthday: nb, birthday_in_days: nb ? daysBetween(today, nb) : null,
      last_contact: last, cadence_days: cadence, reconnect_due: reconnect,
      overdue_days: reconnect && reconnect <= today ? daysBetween(reconnect, today) : null,
      followups, meetings: meetings.slice(0, 10), notes,
    };
  }).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  return { today, vault: path.basename(cfg.vault), root: cfg.root, people: out };
}

// ---------- expenses ----------

const yes = (v) => v === true || String(v).toLowerCase() === 'true';
const amountOf = (v) => { const n = Number(v); return v === null || v === undefined || v === '' || Number.isNaN(n) ? null : n; };
const r2 = (x) => Math.round(x * 100) / 100;
// Never show anything that looks like a card or account number, even if one was typed into a note:
// a run of 12+ digits (spaces/dashes allowed between them). Dates and invoice ids like
// INV-2026-000123 stay readable.
export const maskNumbers = (v) => (v === null || v === undefined || v === '' ? undefined : plain(v).replace(/\d[\d -]{10,}\d/g, (m) => {
  const digits = m.replace(/\D/g, '');
  return digits.length >= 12 ? `•••• ${digits.slice(-4)}` : m;
}));
const prevMonth = (ym) => { const [y, m] = ym.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };

// One month of spending against the budget, plus what's still open whatever the month:
// reimbursements not yet paid back and unpaid invoices. Read-only, like homeData.
export function expensesData(cfg, { month = null, now = Date.now() } = {}) {
  const st = cfg.settings; const cur = st.currency || 'USD';
  const today = todayIn(st.timezone, now);
  const ym = month || today.slice(0, 7);
  const all = findNotes(cfg, { type: 'expense' }).filter((e) => !isRemovedExpense(e));
  const row = (e) => ({
    path: e.path, title: maskNumbers(e.title), date: e.date ? String(e.date).slice(0, 10) : null,
    vendor: maskNumbers(e.vendor) || maskNumbers(e.title), amount: amountOf(e.amount), currency: s(e.currency) || cur,
    category: String(e.category || 'uncategorized').toLowerCase(), payment: maskNumbers(e.payment),
    reimbursable: yes(e.reimbursable), reimbursed: yes(e.reimbursed), receipt: !!e.attachment,
    bank: String(e.source || '') === 'plaid', pending: yes(e.pending),
  });
  const byDateDesc = (a, b) => String(b.date || '').localeCompare(String(a.date || '')) || a.title.localeCompare(b.title);

  const summary = expenseSummary(cfg, ym, { today });
  const prev = expenseSummary(cfg, prevMonth(ym));
  const budgetNote = findNotes(cfg, { type: 'budget' })[0] || null;
  const limit = r2(summary.categories.reduce((t, c) => t + (c.limit || 0), 0));
  const months = [...new Set([today.slice(0, 7), ym, ...all.map((e) => String(e.date || '').slice(0, 7))])]
    .filter((m) => /^\d{4}-\d{2}$/.test(m)).sort().reverse();

  const reimburse = all.filter((e) => yes(e.reimbursable) && !yes(e.reimbursed)).map(row).sort(byDateDesc);
  const owed = {};
  for (const r of reimburse) if (r.amount !== null) owed[r.currency] = r2((owed[r.currency] || 0) + r.amount);

  const invoices = findNotes(cfg, { type: 'invoice' })
    .filter((n) => !['paid', 'void'].includes(String(n.status)))
    .map((n) => {
      const due = n.due ? String(n.due).slice(0, 10) : null;
      return {
        path: n.path, title: maskNumbers(n.title), direction: String(n.direction) === 'receivable' ? 'receivable' : 'payable',
        counterparty: maskNumbers(n.counterparty), number: maskNumbers(n.number), amount: amountOf(n.amount), currency: s(n.currency) || cur,
        issued: n.issued ? String(n.issued).slice(0, 10) : null, due, status: s(n.status) || 'open',
        overdue: !!due && due < today, days: due ? daysBetween(today, due) : null,
      };
    })
    .sort((a, b) => String(a.due || '9999').localeCompare(String(b.due || '9999')));

  return {
    today, month: ym, current_month: today.slice(0, 7), months, currency: cur,
    vault: path.basename(cfg.vault), root: cfg.root,
    total: summary.totals_by_currency[cur] || 0,
    totals_by_currency: summary.totals_by_currency,
    // Spend in categories that have a limit, so the headline compares like with like.
    budget: budgetNote ? { path: budgetNote.path, limit: limit || null, spent: r2(summary.categories.reduce((t, c) => t + (c.limit ? c.spent : 0), 0)) } : null,
    categories: summary.categories,
    previous: { month: prev.month, total: prev.totals_by_currency[cur] || 0, count: prev.count },
    expenses: all.filter((e) => String(e.date || '').startsWith(ym)).map(row).sort(byDateDesc),
    unreadable: summary.unreadable_amounts,
    reimbursements: { items: reimburse, totals_by_currency: owed },
    invoices,
    // Savings goals (#71), in priority order, with what each needs per month and its state.
    goals: summary.goals.map((g) => ({ ...g, name: maskNumbers(g.name), note: maskNumbers(g.note), payments: g.payments?.map((p) => ({ ...p, label: maskNumbers(p.label) })), next_payment: g.next_payment ? { ...g.next_payment, label: maskNumbers(g.next_payment.label) } : null })),
    goals_total_saved: summary.goals_total_saved,
    goal_warnings: summary.goal_warnings || [],
    bank_sync: bankSync(),
    ...moneyPicture(cfg, { today, summary, cur }),
    // #148: cover this month's over-budget categories from the least important ones with room.
    reallocation: ym === today.slice(0, 7) ? reallocate(summary.categories, budgetPriority(st)) : null,
  };
}

export function budgetPriority(settings) {
  const own = (Array.isArray(settings.budget_priority) ? settings.budget_priority : String(settings.budget_priority || '').split(','))
    .map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  return own.length ? own : DEFAULT_PRIORITY;
}

function debtsDue(today) {
  const m = plaidMoney();
  if (!m) return [];
  return m.debts.filter((x) => x.overdue || (x.due && daysBetween(today, x.due) <= 7))
    .map((x) => ({ key: `${x.name}|${x.mask || ''}|${x.due || 'overdue'}`, name: maskNumbers(x.name), mask: x.mask, due: x.due, days: x.due ? daysBetween(today, x.due) : null, overdue: x.overdue, minimum: x.minimum, statement_balance: x.statement_balance, balance: x.balance, currency: x.currency }));
}

// Income, the plan built from it, debts, and deposits waiting for Claude (#145–#147). Only for the
// current month's page; past months show what was.
export function moneyPicture(cfg, { today, summary, cur }) {
  const m = plaidMoney();
  if (!m) return { income: null, plan: null, debts: [], credits_to_review: 0 };
  const income = incomePicture(m.income, today);
  // The regular limits, without this month's moves (#148): a plan never makes a one-month move permanent.
  const limits = Object.fromEntries(summary.categories.map((c) => [c.category, c.regular_limit ?? c.limit]).filter(([, v]) => v));
  // Average monthly spend per category over the three months before this one.
  const history = {};
  let ym = today.slice(0, 7);
  for (let i = 0; i < 3; i++) {
    ym = prevMonth(ym);
    for (const c of expenseSummary(cfg, ym).categories) if (c.spent > 0) history[c.category] = r2((history[c.category] || 0) + c.spent / 3);
  }
  const goalsMonthly = r2(summary.goals.reduce((t, g) => t + (g.state !== 'reached' && Number(g.monthly_needed) > 0 ? Number(g.monthly_needed) : 0), 0));
  const loanPayments = r2(m.debts.filter((d) => d.kind === 'loan' && d.minimum).reduce((t, d) => t + d.minimum, 0));
  const plan = budgetPlan({ income, goalsMonthly, loanPayments, limits, history });
  const debts = m.debts.map((d) => ({ ...d, name: maskNumbers(d.name), days: d.due ? daysBetween(today, d.due) : null }))
    .sort((a, b) => String(a.due || '9999').localeCompare(String(b.due || '9999')) || (b.balance || 0) - (a.balance || 0));
  return { income: { ...income, sources: income.sources.map((x) => ({ ...x, source: maskNumbers(x.source) })) }, plan, debts, statements: m.statements, credits_to_review: m.review };
}

// Linked banks and when they last synced, from the machine-local Plaid store. Names and last-4
// only: no tokens, cursors or ids leave the server.
function bankSync() {
  let p = null;
  try { p = plaidSummary(); } catch { return null; }
  if (!p) return null;
  return {
    linked: p.linked, last_sync: p.last_sync,
    institutions: p.institutions.map((i) => ({ name: maskNumbers(i.institution), last_sync: i.last_sync, accounts: i.accounts.map((a) => ({ name: maskNumbers(a.name), mask: a.mask })) })),
  };
}

// ---------- inbox page ----------

const EMAIL_ACTIONS = new Set(['send_email', 'contact_people']);
const dateOf = (v) => (v ? String(v).slice(0, 10) : null);
const EMAIL_SOURCE = /^\s*e-?mail\s*(?:\(([^)]*)\))?\s*:?\s*/i;

// Rows of Log.md for outbound messages on or after `since`, newest first.
function outboundLog(cfg, since) {
  return logRows(cfg, '')
    .filter((r) => /^\d{4}-\d{2}-\d{2}/.test(r.when) && r.when.slice(0, 10) >= since && EMAIL_ACTIONS.has(r.action))
    .reverse();
}

// What the secretary knows about the inbox, all from the vault: the latest triage in full,
// earlier triage runs, drafts held for the user, follow-ups that came from email, and
// sent / blocked messages from the action log. Read-only, like homeData.
export function inboxData(cfg, { now = Date.now(), days = 14 } = {}) {
  const st = cfg.settings;
  const today = todayIn(st.timezone, now);
  const since = addDays(today, -days);

  const runs = datedNotes(cfg, 'triage', 'Triage', today);
  const [head, ...older] = runs;
  let triage = null;
  if (head) {
    const body = noteBody(cfg, head.n);
    triage = { title: head.n.title, date: head.d, created: s(head.n.created) ?? null, path: head.n.path, summary: body ? leadParagraph(body) : null, buckets: body ? triageBuckets(body, Infinity) : [], spoken: body ? triageSpeech(body, head.d).slice(0, MAX_SPOKEN) || null : null };
  }
  const history = older.slice(0, 10).map(({ n, d }) => {
    const body = noteBody(cfg, n);
    // The whole triage, so an earlier one reads on the page without Obsidian (#123).
    const buckets = body ? triageBuckets(body, Infinity) : [];
    return { title: n.title, date: d, created: s(n.created) ?? null, path: n.path, summary: body ? leadParagraph(body) : null, buckets, counts: buckets.map((b) => ({ name: b.name, count: b.count })) };
  });

  const drafts = findNotes(cfg, { type: 'draft', where: { status: 'draft|' } })
    .map((n) => ({ path: n.path, title: n.title, to: s(n.to), cc: s(n.cc), subject: s(n.subject), channel: s(n.channel) || 'email', in_reply_to: s(n.in_reply_to), inbox: s(n.inbox), created: s(n.created) }))
    .sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));

  // Follow-ups the inbox skill captured from threads (source "email: <subject>", or
  // "email (<inbox>): <subject>" with several inboxes).
  const owe = []; const waiting = [];
  for (const f of findNotes(cfg, { type: 'followup' })) {
    if (['done', 'dropped'].includes(String(f.status || 'open'))) continue;
    const src = String(f.source ?? '');
    if (!/^\s*e-?mail\b/i.test(src)) continue;
    const due = dateOf(f.due);
    const item = {
      path: f.path, title: f.title, kind: s(f.kind) || 'todo', status: s(f.status) || 'open', due,
      overdue: !!due && due < today, counterpart: f.counterpart ? plain(f.counterpart) : undefined,
      thread: plain(src.replace(EMAIL_SOURCE, '')) || undefined, last_nudged: dateOf(f.last_nudged) || undefined,
      inbox: s(f.inbox) || EMAIL_SOURCE.exec(src)?.[1]?.trim() || undefined,
    };
    (item.kind === 'waiting_on' ? waiting : owe).push(item);
  }
  const byDue = (a, b) => String(a.due || '9999').localeCompare(String(b.due || '9999')) || a.title.localeCompare(b.title);
  owe.sort(byDue); waiting.sort(byDue);

  const log = outboundLog(cfg, since);
  const dismissed = dismissedKeys(cfg);

  return {
    today, vault: path.basename(cfg.vault), root: cfg.root, days,
    permissions: { send_email: permission(st, 'send_email'), contact_people: permission(st, 'contact_people') },
    inboxes: inboxes(st).map((i) => ({ name: i.name, provider: i.provider, addresses: i.addresses, url: inboxLink(i) })),
    // Put away from Needs your input or here (#123): the same dismissals.
    triage, history, drafts: drafts.filter((d) => !dismissed.has(`draft:${d.path}`)),
    followups: { owe: owe.filter((f) => !dismissed.has(`followup:${f.path}`)), waiting: waiting.filter((f) => !dismissed.has(`followup:${f.path}`)) },
    blocked: log.filter((r) => r.status === 'blocked' && !dismissed.has(rowKey(r))),
    sent: log.filter((r) => r.status === 'done'),
  };
}
