// Student support: courses, exams and study plans from the calendar.
// Detection is generic: any event whose title has a course code (course_pattern) and an
// exam word (exam_patterns) is an assessment, from the local calendar or any feed (an LMS
// calendar link from Canvas, Blackboard, Moodle, Brightspace…). Calendar writes happen in
// sec.mjs, behind the same permission gate as `sec ics add`; this module plans and reads.

import fs from 'node:fs';
import path from 'node:path';
import { findNotes, createNote, setFields } from './vault.mjs';
import { studyOn } from './config.mjs';
import { collectEvents, readMain, calendarFile } from './calendar.mjs';
import { routineBusy } from './dayplan.mjs';
import { parseCalendar, parseDateProp, freeSlots } from './ics.mjs';
import { parseWhen, todayIn, addDays, daysBetween, formatLocal, partsInTz, zonedToUtc } from './tz.mjs';
import { fmtEvents } from './views.mjs';
import { deadlineOf } from './dashboard.mjs';
import { sessions as timeSessions } from './timelog.mjs';
import { gradesSummary, gradeAlerts } from './grades.mjs';
import { attachEngram } from './engram.mjs';

export const PHASES = ['learn', 'reps', 'exam', 'debrief'];
export const PHASE_LABEL = { learn: 'Learn', reps: 'Review', exam: 'Practice exam', debrief: 'Debrief' };
const PHASE_HINT = {
  learn: 'Work through the material and its practice problems.',
  reps: 'Short spaced review: redo a few problems from memory.',
  exam: 'Timed practice exam under real conditions.',
  debrief: 'Go over the practice exam misses and redo weak topics.',
};
const PENDING = new Set(['planned', 'moved']);
// How course office hours count when placing study blocks (study_office_hours):
//   busy:  never book over them; avoid: keep them clear unless nothing else fits that day; off: ignore.
export const OFFICE_MODES = ['busy', 'avoid', 'off'];
export const officeMode = (s) => (OFFICE_MODES.includes(String(s.study_office_hours)) ? String(s.study_office_hours) : 'avoid');
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export function requireStudy(settings) {
  if (!studyOn(settings)) throw new Error('Study support is off. Turn it on with `sec init --non-interactive --set study_support=on` (or /secretary:setup) if the user is a student.');
}

// ---------- detection ----------

export const courseKey = (code) => String(code || '').replace(/[\s-]/g, '').toUpperCase();
const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const slug = (t) => norm(t).replace(/ /g, '-');
// Study blocks are recognised by UID: our own events (X-CLAUDE-SECRETARY) that a plan booked.
// Never by title, so "MATH 2210 Final Exam · Room 101" or "Lunch · Sam" are ordinary events.
export function studyUids(cfg) {
  const set = new Set();
  for (const p of findNotes(cfg, { type: 'study-plan' })) {
    for (const x of Array.isArray(p.sessions) ? p.sessions : []) if (x && x.calendar_uid) set.add(String(x.calendar_uid));
  }
  return set;
}
// Blocks booked through a calendar connector carry no marker and no UID we know, so when they
// come back through Apple Calendar or a feed they are recognised by the exact title label()
// writes: "<assessment> · <phase label>" with an optional " (n/m)", anchored at the end.
const LABELS = Object.values(PHASE_LABEL);
const STUDY_TITLE = new RegExp(`^.+ · (${LABELS.join('|')})( \\(\\d+/\\d+\\))?$`);
export const isStudyBlock = (e, uids) => !!e && ((!!e.ours && uids.has(String(e.uid))) || STUDY_TITLE.test(String(e.summary || '')));

function courseRe(settings) {
  try { return new RegExp(String(settings.course_pattern || ''), 'g'); } catch { return null; }
}
function examRe(settings) {
  const words = (settings.exam_patterns || []).map((w) => String(w).trim()).filter(Boolean)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return words.length ? new RegExp(`\\b(${words.join('|')})\\b`, 'i') : null;
}

// The course code in a title and the title without it ("Exam 2 [CS101-02]" → CS101, "Exam 2").
export function parseCourse(summary, settings) {
  const re = courseRe(settings);
  if (!re || !summary) return null;
  re.lastIndex = 0;
  const m = re.exec(summary);
  if (!m || !m[0].trim()) return null;
  const code = m[0].trim().replace(/\s+/g, ' ');
  let rest = summary;
  const bracket = [...summary.matchAll(/\[[^\]]*\]|\([^)]*\)/g)].find((b) => b.index <= m.index && b.index + b[0].length >= m.index + m[0].length);
  rest = bracket ? summary.slice(0, bracket.index) + summary.slice(bracket.index + bracket[0].length) : summary.slice(0, m.index) + summary.slice(m.index + m[0].length);
  rest = rest.replace(/\s+/g, ' ').replace(/^[\s:|·,–—-]+|[\s:|·,–—-]+$/g, '').trim();
  return { code, key: courseKey(code), rest };
}

// Words that make a title a piece of work to hand in rather than a sitting, unless a strong
// exam word is there too ("CS101 Final Project", "Unit Test Cases due" are not exams).
const WORK = /\b(project|assignment|homework|hw|submission|submit|due|lab|paper|essay|report|problem set|pset|worksheet|reading|discussion|presentation|case study)\b/i;
const WEAK = new Set(['final', 'test', 'finals', 'tests']);
function strongRe(settings) {
  const words = (settings.exam_patterns || []).map((w) => String(w).trim().toLowerCase()).filter((w) => w && !WEAK.has(w))
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`\\b(${[...new Set(['exam', 'midterm', 'quiz', ...words])].join('|')})\\b`, 'i');
}

// Deadline-shaped: all-day, or zero length (how LMS feeds export due dates).
export const deadlineShaped = (e) => !!e.allDay || e.end === e.start;

// An exam or quiz title → { code, key, kind, title }, else null.
export function classifyAssessment(summary, settings) {
  const ex = examRe(settings);
  const c = parseCourse(summary, settings);
  if (!ex || !c) return null;
  const hit = String(summary).match(ex);
  if (!hit) return null;
  if (WORK.test(summary) && !strongRe(settings).test(summary)) return null;
  const kind = /quiz/i.test(hit[1]) ? 'quiz' : 'exam';
  const title = c.rest || hit[1].replace(/^./, (x) => x.toUpperCase());
  return { code: c.code, key: c.key, kind, title };
}

function scanRange(settings, now, days) {
  const tz = settings.timezone;
  const from = parseWhen('today', tz, now);
  let to;
  if (days) to = from + Number(days) * 86400000;
  else if (/^\d{4}-\d{2}-\d{2}$/.test(String(settings.term_end || ''))) to = parseWhen(addDays(String(settings.term_end), 1), tz, now);
  else to = from + 120 * 86400000;
  return { from, to: Math.max(to, from + 86400000) };
}

const uidsOf = (n) => [n.calendar_uid, ...(Array.isArray(n.uids) ? n.uids : [])].filter(Boolean).map(String);
const linkTo = (title) => `[[${title}]]`;
const localDate = (v) => String(v || '').slice(0, 10);

// Assessments seen on the calendars, merged across sources: the same exam in the local
// calendar and in a school feed is one assessment (course + title), dated by the local copy.
export function detectAssessments(events, settings, uids = new Set()) {
  const tz = settings.timezone;
  const byKey = new Map();
  for (const e of events) {
    if (e.status === 'CANCELLED' || isStudyBlock(e, uids) || deadlineShaped(e)) continue;
    const a = classifyAssessment(e.summary, settings);
    if (!a) continue;
    const day = e.allDay ? formatLocal(e.start, tz).slice(0, 10) : formatLocal(e.start, tz).slice(0, 10);
    const title = e.recurring ? `${a.title} ${day}` : a.title;
    const uid = e.recurring ? `${e.uid}#${day}` : e.uid;
    const key = `${a.key}|${norm(title)}`;
    const item = {
      code: a.code, key: a.key, kind: a.kind, title,
      date: e.allDay ? day : formatLocal(e.start, tz),
      end: e.allDay ? '' : formatLocal(e.end, tz),
      location: e.location || '', uid, source: e.source === 'main' ? 'calendar' : 'feed',
    };
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, { ...item, uids: [uid] }); continue; }
    if (!prev.uids.includes(uid)) prev.uids.push(uid);
    if (prev.source !== 'calendar' && item.source === 'calendar') Object.assign(prev, { ...item, uids: prev.uids });
  }
  return [...byKey.values()];
}

// ---------- scan: upsert assessment notes ----------

export async function scan(cfg, { now = Date.now(), days = null, dryRun = false } = {}) {
  const s = cfg.settings; const tz = s.timezone;
  const { from, to } = scanRange(s, now, days);
  const cal = await collectEvents(s, from, to);
  const found = detectAssessments(cal.events, s, studyUids(cfg));
  const notes = findNotes(cfg, { type: 'assessment' });
  const res = { from: formatLocal(from, tz), to: formatLocal(to, tz), found: found.length, new: [], moved: [], updated: [], due_for_plan: [], needs_units: [], followups_created: [], warnings: cal.warnings, dry_run: dryRun || undefined };

  for (const d of found) {
    const name = `${d.code} ${d.title}`;
    const note = notes.find((n) => uidsOf(n).some((u) => d.uids.includes(u)))
      || notes.find((n) => courseKey(n.course) === d.key && (norm(n.name) === norm(d.title) || norm(n.title) === norm(name)) && (!d.title.match(/\d{4}-\d{2}-\d{2}$/) || localDate(n.date) === localDate(d.date)));
    if (!note) {
      const fields = { course: d.code, kind: d.kind, name: d.title, date: d.date, end: d.end, location: d.location, calendar_uid: d.uid, uids: d.uids.filter((u) => u !== d.uid), source: d.source, units: [], format: '', materials: '', plan: '', score: null, weight: null };
      let p = null;
      if (!dryRun) p = path.relative(cfg.vault, createNote(cfg, { type: 'assessment', title: name, fields }));
      res.new.push({ title: name, path: p, date: d.date, source: d.source });
      notes.push({ ...fields, title: name, path: p });
      continue;
    }
    const upd = {};
    if (String(note.date || '') !== d.date) {
      res.moved.push({ title: note.title, path: note.path, from: String(note.date || ''), to: d.date, plan: note.plan || undefined });
      upd.date = d.date; upd.end = d.end;
      if (d.location && d.location !== note.location) upd.location = d.location;
    }
    const merged = [...new Set([...uidsOf(note), ...d.uids])];
    if (merged.length !== uidsOf(note).length || !note.calendar_uid) { upd.uids = merged.filter((u) => u !== (note.calendar_uid || merged[0])); if (!note.calendar_uid) upd.calendar_uid = merged[0]; }
    if (Object.keys(upd).length) {
      if (!upd.date) res.updated.push({ title: note.title, path: note.path });
      if (!dryRun) setFields(cfg, note.path, upd);
      Object.assign(note, upd);
    }
  }

  // Exams inside the lead window with no plan yet; the ones without units get one follow-up each.
  const today = todayIn(tz, now);
  const lead = Number(s.study_plan_lead_days) || 10;
  const followups = findNotes(cfg, { type: 'followup' });
  for (const n of notes) {
    if (n.kind !== 'exam' || n.plan || !n.date) continue;
    const startMs = parseWhen(String(n.date), tz, now);
    if (!(startMs > now)) continue;
    const inDays = daysBetween(today, localDate(n.date));
    if (inDays > lead) continue;
    const units = Array.isArray(n.units) ? n.units.filter(Boolean) : [];
    res.due_for_plan.push({ title: n.title, path: n.path, date: String(n.date), days: inDays, units });
    if (units.length) continue;
    res.needs_units.push(n.title);
    const link = linkTo(n.title);
    if (n.units_followup || followups.some((f) => String(f.assessment || '') === link)) continue;
    const title = `Which units does ${n.title} cover`;
    if (!dryRun) {
      const f = createNote(cfg, { type: 'followup', title, fields: { kind: 'todo', status: 'open', due: today, assessment: link, source: link },
        body: `# ${title}?\n\nAsk the user which units or chapters ${n.title} covers (check for an exam guide or syllabus first), then:\n\n\`sec note set "${n.path}" 'units=[Unit 1, Unit 2]'\` and \`sec study plan "${n.title}"\`.\n` });
      const fl = path.basename(f, '.md');
      if (n.path) setFields(cfg, n.path, { units_followup: linkTo(fl) });
      res.followups_created.push(path.relative(cfg.vault, f));
    } else res.followups_created.push(title);
  }
  res.plans = syncPlans(cfg, { now, dryRun });
  return res;
}

// ---------- courses ----------

function meetingsFrom(events, tz) {
  const byUid = new Map();
  for (const e of events) {
    if (!e.recurring || e.allDay) continue;
    const m = byUid.get(e.uid) || { days: new Set(), start: formatLocal(e.start, tz).slice(11), end: formatLocal(e.end, tz).slice(11), location: e.location || '' };
    m.days.add(DAY_NAMES[partsInTz(e.start, tz).weekday]);
    byUid.set(e.uid, m);
  }
  const out = [];
  for (const m of byUid.values()) {
    const days = DAY_NAMES.filter((d) => m.days.has(d));
    const same = out.find((o) => o.start === m.start && o.end === m.end && o.location === m.location);
    if (same) same.days = DAY_NAMES.filter((d) => same.days.includes(d) || days.includes(d));
    else out.push({ days, start: m.start, end: m.end, location: m.location });
  }
  return out;
}

function termRange(s, now) {
  const tz = s.timezone;
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(s.term_start || '')) ? parseWhen(String(s.term_start), tz) : parseWhen('today', tz, now) - 30 * 86400000;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(s.term_end || '')) ? parseWhen(addDays(String(s.term_end), 1), tz) : parseWhen('today', tz, now) + 120 * 86400000;
  return { from, to: Math.max(to, from + 86400000) };
}

export function listCourses(cfg) {
  return findNotes(cfg, { type: 'course' }).map((c) => ({
    code: String(c.code || c.title), name: c.name ? String(c.name) : undefined, title: c.title,
    path: c.path, term: c.term || undefined, meetings: Array.isArray(c.meetings) ? c.meetings : [],
    office_hours: Array.isArray(c.office_hours) ? c.office_hours : [], grading: c.grading && typeof c.grading === 'object' ? c.grading : undefined,
    instructor: c.instructor || undefined, vault_hub: c.vault_hub || undefined, color: c.color || undefined,
  }));
}

export async function syncCourses(cfg, { now = Date.now(), dryRun = false } = {}) {
  const s = cfg.settings; const tz = s.timezone;
  const { from, to } = termRange(s, now);
  const cal = await collectEvents(s, from, to);
  const groups = new Map(); const uids = studyUids(cfg);
  for (const e of cal.events) {
    if (isStudyBlock(e, uids)) continue;
    const c = parseCourse(e.summary, s);
    if (!c) continue;
    const g = groups.get(c.key) || { code: c.code, events: [] };
    if (!classifyAssessment(e.summary, s) || deadlineShaped(e)) g.events.push(e);
    groups.set(c.key, g);
  }
  const existing = findNotes(cfg, { type: 'course' });
  const res = { found: groups.size, created: [], updated: [], courses: [], warnings: cal.warnings, dry_run: dryRun || undefined };
  for (const [key, g] of groups) {
    const meetings = meetingsFrom(g.events, tz);
    const note = existing.find((n) => courseKey(n.code || n.title) === key);
    if (!note) {
      const fields = { code: g.code, name: '', term: s.term_name || '', instructor: '', tas: [], meetings, office_hours: [], vault_hub: '' };
      let p = null;
      if (!dryRun) p = path.relative(cfg.vault, createNote(cfg, { type: 'course', title: g.code, fields }));
      res.created.push({ code: g.code, path: p, meetings: meetings.length });
    } else if ((!Array.isArray(note.meetings) || !note.meetings.length) && meetings.length) {
      if (!dryRun) setFields(cfg, note.path, { meetings });
      res.updated.push({ code: note.code || note.title, path: note.path, meetings: meetings.length });
    }
  }
  res.courses = dryRun ? [] : listCourses(cfg);
  return res;
}

// Class meetings from course notes as busy intervals (on top of whatever the calendar has).
export function meetingBusy(courses, fromMs, toMs, tz) {
  const out = [];
  const startDay = formatLocal(fromMs, tz).slice(0, 10);
  const n = Math.ceil((toMs - fromMs) / 86400000) + 1;
  for (let i = 0; i < n; i++) {
    const d = addDays(startDay, i);
    const [y, mo, dd] = d.split('-').map(Number);
    const wd = DAY_NAMES[new Date(Date.UTC(y, mo - 1, dd)).getUTCDay()];
    for (const c of courses) for (const m of c.meetings || []) {
      if (!m || !Array.isArray(m.days) || !m.days.map((x) => String(x).toLowerCase().slice(0, 3)).includes(wd)) continue;
      const [sh, sm] = String(m.start || '').split(':').map(Number); const [eh, em] = String(m.end || '').split(':').map(Number);
      if ([sh, sm, eh, em].some((x) => Number.isNaN(x))) continue;
      const st = zonedToUtc(y, mo, dd, sh, sm, 0, tz); const en = zonedToUtc(y, mo, dd, eh, em, 0, tz);
      if (en > fromMs && st < toMs) out.push({ start: st, end: en });
    }
  }
  return out;
}

// Office hours from course notes (`office_hours`, same shape as `meetings`) as intervals.
export function officeBusy(courses, fromMs, toMs, tz) {
  return meetingBusy(courses.map((c) => ({ meetings: Array.isArray(c.office_hours) ? c.office_hours : [] })), fromMs, toMs, tz);
}

// ---------- plans ----------

export function findAssessment(cfg, ref) {
  const r = norm(String(ref || '').replace(/^\[\[|\]\]$/g, '').replace(/\.md$/, '').split('/').pop());
  const all = findNotes(cfg, { type: 'assessment' });
  return all.find((n) => norm(n.title) === r) || all.find((n) => norm(n.path) === norm(ref)) || null;
}

const planNotes = (cfg) => findNotes(cfg, { type: 'study-plan' });
const sessionsOf = (p) => (Array.isArray(p.sessions) ? p.sessions.filter((x) => x && typeof x === 'object') : []);

// Study sessions already booked per local day (across every course), from the plan notes.
export function loadByDay(cfg, events, tz) {
  const day = new Map(); const course = new Map();
  const bump = (d, key) => { day.set(d, (day.get(d) || 0) + 1); if (key) { const set = course.get(d) || new Set(); set.add(key); course.set(d, set); } };
  for (const p of planNotes(cfg)) {
    if (p.status === 'canceled') continue;
    for (const x of sessionsOf(p)) {
      if (x.status === 'canceled' || !x.start) continue;
      bump(localDate(x.start), courseKey(p.course));
    }
  }
  return { day, course };
}

function windowsOf(s) {
  const w = (s.study_preferred_times || []).map((x) => String(x).split('-')).filter((x) => x.length === 2);
  if (w.length) return w;
  const end = s.hard_stop && s.hard_stop > s.work_end ? s.hard_stop : s.work_end;
  return [[s.work_start, end]];
}

const overlaps = (start, minutes, list) => list.some((b) => b.start < start + minutes * 60000 && b.end > start);

// The first free start of `minutes` on local day `d` inside the study windows, ending at least
// `buffer` before `beforeMs`. `soft` intervals (office hours under "avoid") are kept clear when
// any window that day allows it; only then is a block booked over them.
// Returns { start, soft } (soft: true when it overlaps a soft interval) or null.
export function slotInDay({ d, minutes, windows, busy, soft = [], now, beforeMs, buffer, tz }) {
  const [y, mo, dd] = d.split('-').map(Number);
  const ranges = [];
  for (const [ws, we] of windows) {
    const [sh, sm] = ws.split(':').map(Number); const [eh, em] = we.split(':').map(Number);
    const from = Math.max(zonedToUtc(y, mo, dd, sh, sm, 0, tz), now);
    const to = Math.min(eh >= 24 ? zonedToUtc(y, mo, dd, 23, 59, 0, tz) : zonedToUtc(y, mo, dd, eh, em, 0, tz), beforeMs - buffer * 60000);
    if (to - from >= minutes * 60000) ranges.push([from, to]);
  }
  const find = (list) => {
    for (const [from, to] of ranges) {
      const hit = freeSlots({ busy: list, fromMs: from, toMs: to, tz, workDays: DAY_NAMES, workStart: '00:00', workEnd: '23:59', durationMin: minutes, bufferMin: buffer, limit: 1 })[0];
      if (hit) return hit.start;
    }
    return null;
  };
  if (!ranges.length) return null;
  if (soft.length) { const st = find([...busy, ...soft]); if (st !== null) return { start: st, soft: false }; }
  const st = find(busy);
  return st === null ? null : { start: st, soft: soft.length ? overlaps(st, minutes, soft) : false };
}

// Place study blocks for one assessment. Pure: everything it needs is passed in.
//   busy: [{start, end}] ms; soft: the same, kept clear when possible (office hours under "avoid");
//   load: { day: Map(date → n), course: Map(date → Set(courseKey)) }.
// Order of placement is the order of importance: practice exam, debrief, learn, then reviews,
// so when time is short the reviews are what's dropped, then learn blocks get shorter.
export function planSessions({ assessment, units = [], settings, busy = [], soft = [], load = { day: new Map(), course: new Map() }, now = Date.now() }) {
  const s = settings; const tz = s.timezone;
  const startMs = assessment.startMs; const endMs = assessment.endMs || assessment.startMs;
  const key = courseKey(assessment.course);
  const examDay = formatLocal(startMs, tz).slice(0, 10);
  const today = todayIn(tz, now);
  const lead = Number(s.study_plan_lead_days) || 10;
  const firstDay = [today, addDays(examDay, -lead)].sort()[1];
  const max = Number(s.study_max_sessions_per_day) || 2;
  const sessionMin = Number(s.study_session_min) || 90;
  const allowed = new Set(((s.study_days && s.study_days.length) ? s.study_days : s.work_days).map((d) => String(d).toLowerCase().slice(0, 3)));
  const windows = windowsOf(s);
  const buffer = Number(s.meeting_buffer_min ?? 10);
  const intervals = busy.map((b) => ({ start: b.start, end: b.end }));
  const dayLoad = new Map(load.day); const courseLoad = new Map([...load.course].map(([d, v]) => [d, new Set(v)]));
  const inRange = (d) => d >= firstDay && d < examDay;
  const dayOk = (d) => {
    const [y, mo, dd] = d.split('-').map(Number);
    return inRange(d) && allowed.has(DAY_NAMES[new Date(Date.UTC(y, mo - 1, dd)).getUTCDay()]) && (dayLoad.get(d) || 0) < max;
  };
  const book = (phase, d, minutes) => {
    const hit = slotInDay({ d, minutes, windows, busy: intervals, soft, now, beforeMs: startMs, buffer, tz });
    if (!hit) return null;
    const st = hit.start;
    const x = { phase, startMs: st, endMs: st + minutes * 60000, minutes, day: d, office_hours: hit.soft || undefined };
    intervals.push({ start: x.startMs, end: x.endMs });
    dayLoad.set(d, (dayLoad.get(d) || 0) + 1);
    const set = courseLoad.get(d) || new Set(); set.add(key); courseLoad.set(d, set);
    return x;
  };
  const tryDays = (phase, days, minutesList, { spread = false } = {}) => {
    for (const minutes of minutesList) {
      for (const pass of spread ? [0, 1] : [1]) {
        for (const d of days) {
          if (!dayOk(d)) continue;
          if (pass === 0 && courseLoad.get(d)?.has(key)) continue; // first try a day this course isn't on yet
          const x = book(phase, d, minutes);
          if (x) return x;
        }
      }
    }
    return null;
  };
  const span = Math.max(0, daysBetween(firstDay, examDay));
  const allDays = Array.from({ length: span }, (_, i) => addDays(firstDay, i));
  const byDistance = (pref) => [...allDays].sort((a, b) => Math.abs(daysBetween(pref, a)) - Math.abs(daysBetween(pref, b)) || a.localeCompare(b));

  const placed = []; const dropped = []; let shortened = 0;
  const examLen = Math.round((endMs - startMs) / 60000);
  const practiceMin = examLen >= 30 && examLen <= 240 ? examLen : sessionMin;
  const pe = tryDays('exam', [-3, -2, -4, -1].map((n) => addDays(examDay, n)), [practiceMin, Math.min(practiceMin, 60)]);
  if (pe) placed.push(pe); else dropped.push('exam');
  if (s.study_debrief !== false && String(s.study_debrief) !== 'false') {
    const db = tryDays('debrief', [-1, -2].map((n) => addDays(examDay, n)), [30]);
    if (db) placed.push(db); else dropped.push('debrief');
  }
  const unitList = units.map(String).filter(Boolean);
  const nLearn = Math.max(1, Math.ceil(unitList.length / 2));
  const learnSpan = Math.max(1, span - 3);
  const learn = [];
  for (let i = 0; i < nLearn; i++) {
    const pref = addDays(firstDay, Math.floor((i * learnSpan) / nLearn));
    const minutesList = [...new Set([sessionMin, Math.min(sessionMin, 60), Math.min(sessionMin, 45)])];
    const x = tryDays('learn', byDistance(pref), minutesList, { spread: true });
    if (x) { if (x.minutes < sessionMin) shortened++; learn.push(x); } else dropped.push(`learn (${i + 1}/${nLearn})`);
  }
  learn.sort((a, b) => a.startMs - b.startMs);
  const chunks = [];
  for (let i = 0; i < nLearn; i++) chunks.push(unitList.slice(Math.floor((i * unitList.length) / nLearn), Math.floor(((i + 1) * unitList.length) / nLearn)));
  learn.forEach((x, i) => { x.units = chunks[i] || []; });
  placed.push(...learn);
  const reps = [];
  learn.forEach((l) => {
    for (const off of [1, 3, 6]) {
      const d = addDays(l.day, off);
      if (d >= examDay) continue;
      const x = tryDays('reps', [d, addDays(d, 1)].filter((z) => z < examDay), [30]);
      if (x) reps.push(x); else dropped.push(`reps (${l.units.join(', ') || 'learn'} +${off}d)`);
    }
  });
  placed.push(...reps);
  placed.sort((a, b) => a.startMs - b.startMs);
  return { sessions: label(placed, assessment), dropped, shortened, first_day: firstDay, exam_day: examDay };
}

function label(placed, assessment) {
  const totals = {}; const seen = {};
  for (const x of placed) totals[x.phase] = (totals[x.phase] || 0) + 1;
  const base = slug(assessment.title);
  return placed.map((x, i) => {
    seen[x.phase] = (seen[x.phase] || 0) + 1;
    const nm = totals[x.phase] > 1 ? ` (${seen[x.phase]}/${totals[x.phase]})` : '';
    const what = x.units && x.units.length ? ` · ${x.units.join(', ')}` : '';
    return {
      id: `${base}-s${i + 1}`, phase: x.phase, title: `${PHASE_LABEL[x.phase]}${what}`,
      summary: `${assessment.title} · ${PHASE_LABEL[x.phase]}${nm}`,
      description: `${PHASE_HINT[x.phase]}${x.units && x.units.length ? ` Covers: ${x.units.join(', ')}.` : ''} Study plan: ${assessment.title}.`,
      startMs: x.startMs, endMs: x.endMs, minutes: x.minutes, units: x.units && x.units.length ? x.units : undefined,
      over_office_hours: x.office_hours || undefined,
    };
  });
}

// Busy time between now and the exam: calendars and feeds (same rule as `ics free`), plus the
// class meetings written in course notes. Office hours are busy, soft (kept clear when
// possible) or ignored, per study_office_hours.
export async function busyFor(cfg, fromMs, toMs) {
  const s = cfg.settings;
  const cal = await collectEvents(s, fromMs, toMs);
  const busy = cal.events.filter((e) => !(e.transparent || e.status === 'CANCELLED') && (!e.allDay || s.all_day_is_busy) && e.end > e.start)
    .map((e) => ({ start: e.start, end: e.end }));
  const courses = listCourses(cfg);
  busy.push(...meetingBusy(courses, fromMs, toMs, s.timezone));
  // Day planning (#70): study blocks never land on meals, wake-up, wind down or sleep.
  busy.push(...routineBusy(cfg, cal.events, fromMs, toMs).map((b) => ({ start: b.start, end: b.end })));
  const mode = officeMode(s);
  const office = mode === 'off' ? [] : officeBusy(courses, fromMs, toMs, s.timezone);
  if (mode === 'busy') busy.push(...office);
  return { busy, soft: mode === 'avoid' ? office : [], office_hours: mode, events: cal.events, warnings: cal.warnings };
}

export async function proposePlan(cfg, ref, { units = null, now = Date.now() } = {}) {
  const s = cfg.settings; const tz = s.timezone;
  const a = findAssessment(cfg, ref);
  if (!a) throw new Error(`No assessment note matches "${ref}". Run \`sec study scan\` first, or check \`sec find --type assessment\`.`);
  if (!a.date) throw new Error(`${a.title} has no date`);
  const u = units && units.length ? units : (Array.isArray(a.units) ? a.units.filter(Boolean) : []);
  if (!u.length) {
    const err = new Error(`The units ${a.title} covers are unknown. Ask the user (don't guess), then pass --units "Unit 1, Unit 2".`);
    err.code = 'NEEDS_UNITS'; throw err;
  }
  const startMs = parseWhen(String(a.date), tz, now);
  const endMs = a.end ? parseWhen(String(a.end), tz, now) : startMs;
  if (!(startMs > now)) throw new Error(`${a.title} has already started (${a.date}).`);
  const { busy, soft, events, warnings } = await busyFor(cfg, now, startMs);
  const load = loadByDay(cfg, events, tz);
  const plan = planSessions({ assessment: { title: a.title, course: a.course, startMs, endMs }, units: u, settings: s, busy, soft, load, now });
  return { assessment: a, units: u, ...plan, warnings };
}

// ---------- keeping plans in step with the calendar ----------

function mainEventTimes(s) {
  if (s.calendar_backend !== 'remote-ics' || !s.calendar_file) return null;
  let text;
  try { if (!fs.existsSync(calendarFile(s))) return null; ({ text } = readMain(s)); } catch { return null; }
  const map = new Map();
  for (const ev of parseCalendar(text).events) {
    if (ev.recurrenceId || map.has(ev.uid)) continue;
    const st = parseDateProp(ev.dtstart, s.timezone); const en = parseDateProp(ev.dtend, s.timezone);
    if (st) map.set(ev.uid, { start: st.ms, end: en ? en.ms : st.ms, ours: ev.ours });
  }
  return map;
}

// Time-log rows (sec time / the dashboard's Start and Finish) for a study session: by calendar
// UID (exact, or the part before "@", since connectors may add or drop a host suffix), else by
// the event title booked for the session plus the block's start time.
const uidBase = (u) => String(u || '').split('@')[0];
const sameText = (a, b) => String(a || '').replace(/\s+/g, ' ').trim().toLowerCase() === String(b || '').replace(/\s+/g, ' ').trim().toLowerCase();
export function timelogMatch(x, row) {
  const cu = String(x.calendar_uid || '');
  if (cu && row.uid && (row.uid === cu || uidBase(row.uid) === uidBase(cu))) return !row.block || row.block === String(x.start);
  return !!x.summary && sameText(row.summary, x.summary) && row.block === String(x.start);
}

// A session's status from the time log: a finished row → done (with actual_min); a past session
// with no start at all → missed (only while time_tracking is on). Statuses set by hand (no
// status_from) and canceled sessions are left alone. Returns the updated session, or null.
export function statusFromTimelog(x, log, { now, tz, tracking }) {
  const st = String(x.status || 'planned');
  if (st === 'canceled' || !x.start) return null;
  if (!PENDING.has(st) && x.status_from !== 'timelog') return null;
  const fin = log.done.filter((r) => timelogMatch(x, r)).pop();
  if (fin) {
    if (st === 'done' && Number(x.actual_min) === fin.actual_min) return null;
    return { ...x, status: 'done', actual_min: fin.actual_min, status_from: 'timelog' };
  }
  if (!tracking || st === 'missed' || st === 'done') return null;
  const end = parseWhen(String(x.start), tz, now) + Number(x.minutes || 0) * 60000;
  if (!(end < now) || log.open.some((r) => timelogMatch(x, r))) return null;
  return { ...x, status: 'missed', status_from: 'timelog' };
}

// Sessions whose events were moved in the calendar take the new time (matched by UID); deleted
// events cancel their session; the time log marks sessions done or missed; plans whose exam has
// passed are done.
export function syncPlans(cfg, { now = Date.now(), dryRun = false } = {}) {
  const s = cfg.settings; const tz = s.timezone;
  const times = mainEventTimes(s);
  const out = { moved: [], canceled: [], done: [], missed: [], finished: [] };
  const assessments = findNotes(cfg, { type: 'assessment' });
  let log = null;
  const timelog = () => { if (!log) { try { log = timeSessions(cfg); } catch { log = { done: [], open: [] }; } } return log; };
  for (const p of planNotes(cfg)) {
    if (p.status !== 'active') continue;
    const sessions = sessionsOf(p).map((x) => ({ ...x }));
    let changed = false;
    if (times) {
      for (const x of sessions) {
        if (!x.calendar_uid || ['done', 'canceled'].includes(x.status)) continue;
        const t = times.get(String(x.calendar_uid));
        if (!t) { x.status = 'canceled'; delete x.status_from; changed = true; out.canceled.push({ plan: p.title, id: x.id }); continue; }
        const start = formatLocal(t.start, tz);
        if (start !== String(x.start)) {
          out.moved.push({ plan: p.title, id: x.id, from: String(x.start), to: start });
          x.start = start; x.minutes = Math.round((t.end - t.start) / 60000);
          if (x.status === 'planned' || x.status === 'missed') { x.status = 'moved'; delete x.status_from; }
          changed = true;
        }
      }
    }
    for (let i = 0; i < sessions.length; i++) {
      const next = statusFromTimelog(sessions[i], timelog(), { now, tz, tracking: !!s.time_tracking });
      if (!next) continue;
      (next.status === 'done' ? out.done : out.missed).push({ plan: p.title, id: next.id, actual_min: next.actual_min });
      sessions[i] = next; changed = true;
    }
    const a = assessments.find((n) => linkTo(n.title) === String(p.assessment || ''));
    const upd = {};
    if (changed) upd.sessions = sessions;
    if (a && a.date && parseWhen(String(a.date), tz, now) < now) { upd.status = 'done'; out.finished.push(p.title); }
    if (Object.keys(upd).length && !dryRun) setFields(cfg, p.path, upd);
  }
  return out;
}

// A session past its end that was never marked done counts as missed.
export function effectiveStatus(x, now, tz) {
  const st = String(x.status || 'planned');
  if (!PENDING.has(st) || !x.start) return st;
  const end = parseWhen(String(x.start), tz, now) + Number(x.minutes || 0) * 60000;
  return end < now ? 'missed' : st;
}

export function findSession(cfg, id) {
  for (const p of planNotes(cfg)) {
    const sessions = sessionsOf(p);
    const i = sessions.findIndex((x) => String(x.id) === String(id) || String(x.calendar_uid || '') === String(id));
    if (i >= 0) return { plan: p, sessions, index: i };
  }
  return null;
}

// Missed sessions moved into the next free time before the exam. Returns the moves; sec.mjs
// writes them (one gated calendar write) unless it's a dry run.
export async function planReschedule(cfg, { now = Date.now() } = {}) {
  const s = cfg.settings; const tz = s.timezone;
  const assessments = findNotes(cfg, { type: 'assessment' });
  const moves = []; const dropped = [];
  const plans = planNotes(cfg).filter((p) => p.status === 'active');
  const order = { learn: 0, exam: 1, debrief: 2, reps: 3 };
  const work = [];
  for (const p of plans) {
    const a = assessments.find((n) => linkTo(n.title) === String(p.assessment || ''));
    if (!a || !a.date) continue;
    const startMs = parseWhen(String(a.date), tz, now);
    const missed = sessionsOf(p).filter((x) => effectiveStatus(x, now, tz) === 'missed').sort((x, y) => order[x.phase] - order[y.phase]);
    if (!missed.length) continue;
    if (!(startMs > now)) { for (const x of missed) dropped.push({ plan: p.title, id: x.id, title: x.title, reason: 'the exam has passed' }); continue; }
    work.push({ p, a, startMs, missed });
  }
  if (!work.length) return { moves, dropped };
  // One busy list and one daily load for every plan, so moves from two plans can't double-book
  // a slot or together pass the daily cap.
  const horizon = Math.max(...work.map((w) => w.startMs));
  const { busy, soft, events } = await busyFor(cfg, now, horizon);
  const load = loadByDay(cfg, events, tz);
  // a missed session's own day no longer counts toward the cap
  for (const w of work) for (const x of w.missed) { const d = localDate(x.start); if (load.day.get(d)) load.day.set(d, load.day.get(d) - 1); }
  work.sort((x, y) => x.startMs - y.startMs); // the soonest exam picks first
  for (const { p, a, startMs, missed } of work) {
    for (const x of missed) {
      const minutesList = x.phase === 'learn' ? [...new Set([Number(x.minutes) || 90, 60, 45])] : [Number(x.minutes) || 30];
      let placed = null;
      for (const m of minutesList) {
        placed = nextSlot({ settings: s, busy, soft, load, now, beforeMs: startMs, minutes: m });
        if (placed) break;
      }
      if (!placed) { dropped.push({ plan: p.title, id: x.id, title: x.title, phase: x.phase, reason: 'no free time before the exam' }); continue; }
      busy.push({ start: placed.startMs, end: placed.endMs });
      load.day.set(placed.day, (load.day.get(placed.day) || 0) + 1);
      moves.push({ plan: p.title, plan_path: p.path, id: x.id, title: x.title, summary: x.summary ? String(x.summary) : undefined, phase: x.phase, calendar_uid: x.calendar_uid || null, over_office_hours: placed.soft || undefined, from: String(x.start), to: formatLocal(placed.startMs, tz), startMs: placed.startMs, endMs: placed.endMs, minutes: placed.minutes, shortened: placed.minutes < Number(x.minutes || placed.minutes) || undefined });
    }
  }
  return { moves, dropped };
}

// The first free block of `minutes` from now until `beforeMs`, under the study rules.
export function nextSlot({ settings: s, busy, soft = [], load, now, beforeMs, minutes }) {
  const tz = s.timezone;
  const max = Number(s.study_max_sessions_per_day) || 2;
  const allowed = new Set(((s.study_days && s.study_days.length) ? s.study_days : s.work_days).map((d) => String(d).toLowerCase().slice(0, 3)));
  const buffer = Number(s.meeting_buffer_min ?? 10);
  const today = todayIn(tz, now); const last = formatLocal(beforeMs, tz).slice(0, 10);
  for (let d = today; d <= last; d = addDays(d, 1)) {
    const [y, mo, dd] = d.split('-').map(Number);
    if (!allowed.has(DAY_NAMES[new Date(Date.UTC(y, mo - 1, dd)).getUTCDay()]) || (load.day.get(d) || 0) >= max) continue;
    const hit = slotInDay({ d, minutes, windows: windowsOf(s), busy, soft, now, beforeMs, buffer, tz });
    if (hit) return { startMs: hit.start, endMs: hit.start + minutes * 60000, minutes, day: d, soft: hit.soft || undefined };
  }
  return null;
}

// ---------- overview: `sec study status`, the briefing block and GET /api/study ----------

export async function studyData(cfg, { now = Date.now() } = {}) {
  const s = cfg.settings; const tz = s.timezone;
  const today = todayIn(tz, now);
  if (!studyOn(s)) return { enabled: false, today };
  const from = parseWhen(addDays(today, -14), tz, now); const to = parseWhen(addDays(today, 31), tz, now);
  let cal = { events: [], warnings: [] };
  try { cal = await collectEvents(s, from, to); } catch (e) { cal.warnings.push(e.message); }
  const courses = listCourses(cfg);
  const assessments = findNotes(cfg, { type: 'assessment' });
  const plans = planNotes(cfg);
  const lead = Number(s.study_plan_lead_days) || 10;
  const nowLocal = formatLocal(now, tz);

  const planView = (p) => {
    const sessions = sessionsOf(p).map((x) => ({
      id: String(x.id || ''), phase: String(x.phase || 'learn'), title: String(x.title || ''), start: String(x.start || ''),
      minutes: Number(x.minutes || 0), status: effectiveStatus(x, now, tz), calendar_uid: x.calendar_uid ? String(x.calendar_uid) : undefined,
    })).sort((a, b) => a.start.localeCompare(b.start));
    const count = (st) => sessions.filter((x) => x.status === st).length;
    const live = sessions.filter((x) => x.status !== 'canceled');
    return { path: p.path, title: p.title, course: String(p.course || ''), assessment: String(p.assessment || '').replace(/^\[\[|\]\]$/g, ''), status: String(p.status || 'active'), sessions, done: count('done'), missed: count('missed'), total: live.length, dropped: Array.isArray(p.dropped) ? p.dropped.map(String) : [] };
  };
  const planList = plans.map(planView);

  const exams = assessments.filter((a) => a.date && localDate(a.date) >= today && localDate(a.date) <= addDays(today, 30))
    .map((a) => {
      const pl = planList.find((p) => p.assessment === a.title);
      const units = Array.isArray(a.units) ? a.units.filter(Boolean).map(String) : [];
      const days = daysBetween(today, localDate(a.date));
      return {
        path: a.path, title: a.title, name: String(a.name || a.title), course: String(a.course || ''), kind: String(a.kind || 'exam'),
        date: String(a.date), end: a.end ? String(a.end) : undefined, days, location: a.location ? String(a.location) : undefined,
        units, format: a.format ? String(a.format) : undefined, materials: a.materials ? String(a.materials) : undefined,
        needs_units: a.kind === 'exam' && !units.length && days <= lead,
        followup: a.units_followup ? String(a.units_followup).replace(/^\[\[|\]\]$/g, '') : undefined,
        plan: pl ? { path: pl.path, title: pl.title, status: pl.status, done: pl.done, total: pl.total, missed: pl.missed } : undefined,
      };
    }).sort((a, b) => a.date.localeCompare(b.date));

  const allSessions = planList.filter((p) => p.status === 'active' || p.status === 'done')
    .flatMap((p) => p.sessions.map((x) => ({ ...x, course: p.course, plan: p.title, plan_path: p.path })))
    .filter((x) => x.status !== 'canceled').sort((a, b) => a.start.localeCompare(b.start));
  const endOf = (x) => formatLocal(parseWhen(x.start, tz, now) + x.minutes * 60000, tz);
  const next = allSessions.find((x) => ['planned', 'moved'].includes(x.status) && endOf(x) > nowLocal) || null;

  const fmt = fmtEvents(cal.events, tz, s.all_day_is_busy);
  const assignments = []; const week = [];
  const weekEnd = addDays(today, 7);
  const uids = studyUids(cfg);
  fmt.forEach((f, i) => {
    const c = parseCourse(f.summary, s);
    const study = isStudyBlock(cal.events[i], uids);
    const due = deadlineOf(f) || (f.allDay && c && !study ? `${f.start}T23:59` : null); // an all-day course item is due that day
    const exam = !deadlineShaped(f) && classifyAssessment(f.summary, s);
    if (c && due && !exam && !study && due.slice(0, 10) >= addDays(today, -7) && due.slice(0, 10) <= addDays(today, 14)) {
      assignments.push({ course: c.code, title: c.rest || f.summary, due, overdue: due < nowLocal, link: undefined });
    }
    const d = f.start.slice(0, 10);
    if (d >= today && d < weekEnd && (c || study)) {
      const kind = study ? 'study' : exam ? 'exam' : due ? 'deadline' : f.allDay ? 'other' : 'class';
      week.push({ date: d, start: f.start, end: f.end, all_day: f.allDay || undefined, summary: f.summary, course: c ? c.code : '', kind, due: due || undefined });
    }
  });
  assignments.sort((a, b) => a.due.localeCompare(b.due));

  // Study minutes booked per course this week and next (Monday-based weeks).
  const [ty, tm, td] = today.split('-').map(Number);
  const monday = addDays(today, -((new Date(Date.UTC(ty, tm - 1, td)).getUTCDay() + 6) % 7));
  const workload = new Map();
  for (const x of allSessions) {
    const d = x.start.slice(0, 10);
    const w = d >= monday && d < addDays(monday, 7) ? 'this_week' : d >= addDays(monday, 7) && d < addDays(monday, 14) ? 'next_week' : null;
    if (!w) continue;
    const row = workload.get(x.course) || { course: x.course, this_week: 0, next_week: 0 };
    row[w] += x.minutes; workload.set(x.course, row);
  }

  const courseRows = courses.map((c) => {
    const nextA = exams.find((e) => courseKey(e.course) === courseKey(c.code));
    return { ...c, next_assessment: nextA ? { title: nextA.title, date: nextA.date, days: nextA.days } : undefined };
  });

  const res = {
    enabled: true, today, now: nowLocal, timezone: tz, vault: path.basename(cfg.vault), root: cfg.root,
    school: s.school || '', term_name: s.term_name || '', term_start: s.term_start || '', term_end: s.term_end || '',
    lead_days: lead, max_per_day: Number(s.study_max_sessions_per_day) || 2,
    calendar_backend: s.calendar_backend,
    next_session: next ? { ...next, end: endOf(next), now: next.start <= nowLocal } : null,
    sessions_today: allSessions.filter((x) => x.start.slice(0, 10) === today),
    exams,
    needs_units: exams.filter((e) => e.needs_units).map((e) => e.title),
    plans: planList.filter((p) => p.status === 'active'),
    missed_sessions: allSessions.filter((x) => x.status === 'missed' && x.start.slice(0, 10) >= addDays(today, -14)).length,
    week: week.sort((a, b) => a.start.localeCompare(b.start)),
    assignments,
    courses: courseRows,
    workload: [...workload.values()].sort((a, b) => a.course.localeCompare(b.course)),
    grades: gradesSummary(cfg),
    warnings: cal.warnings,
  };
  // Optional engram links and numbers (lib/engram.mjs); absent when engram isn't installed.
  try { await attachEngram(cfg, res, { now }); } catch { /* never break the overview */ }
  return res;
}

// The compact `study` block for `sec briefing-data`.
export function briefingBlock(d) {
  if (!d.enabled) return undefined;
  return {
    sessions_today: d.sessions_today.map((x) => ({ title: `${x.plan.replace(/ study plan$/, '')} · ${x.title}`, start: x.start.slice(11), minutes: x.minutes, status: x.status, url: x.url })),
    reviews_due: d.engram && typeof d.engram.reviews_due === 'number' ? d.engram.reviews_due : undefined,
    exams_soon: d.exams.filter((e) => e.days <= 7).map((e) => ({ course: e.course, title: e.title, date: e.date, days: e.days, plan: e.plan ? e.plan.status : null })),
    needs_units: d.needs_units,
    assignments_due: d.assignments.filter((a) => a.due.slice(0, 10) <= addDays(d.today, 7)).map(({ course, title, due, overdue }) => ({ course, title, due, overdue })),
    missed_sessions: d.missed_sessions,
    grade_alerts: gradeAlerts(d.grades || []),
  };
}

