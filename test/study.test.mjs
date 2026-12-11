// Student support (#29): settings, nested frontmatter, study notes, scan, plans, reschedule, dashboard.
// Fixtures use neutral course codes and a generic LMS feed, not any one school's data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { parseFrontmatter, stringifyFrontmatter, setNoteFields, readNoteText } from '../skills/secretary/scripts/lib/yaml.mjs';
import { createServer, listen } from '../skills/secretary/scripts/lib/server.mjs';
import { loadConfig } from '../skills/secretary/scripts/lib/config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const NY = 'America/New_York';

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-study-'));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '' }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
  };
  return { home, run };
}

test('frontmatter: nested maps and lists of maps round-trip', () => {
  const o = {
    type: 'course',
    meetings: [{ days: ['mon', 'wed'], start: '10:40', end: '11:30', location: 'Hall, 2' }],
    grading: { exams: 50, homework: 50 },
    instructor: '[[Jane, Doe]]',
    sessions: [{ id: 's1', title: 'Learn · Unit 1, Unit 2', start: '2026-11-10T19:00', minutes: 90, status: 'planned' }, { id: 's2', minutes: 30 }],
  };
  const fm = stringifyFrontmatter(o);
  assert.deepEqual(parseFrontmatter(fm), o);
  const next = setNoteFields(`---\n${fm}\n---\nBody\n`, { status: 'done' });
  assert.deepEqual(readNoteText(next).data.sessions, o.sessions);
  assert.match(next, /grading:\n {2}exams: 50/);
});

test('study settings: off by default with no study folders; validated when set', () => {
  const { home, run } = sandbox();
  const V = path.join(home, 'V');
  assert.equal(run('init', '--non-interactive', '--vault', V, '--set', `timezone=${NY}`).code, 0);
  const s = run('config').json.settings;
  assert.equal(s.study_support, 'off');
  assert.equal(s.study_plan_lead_days, 10);
  assert.ok(!fs.existsSync(path.join(V, 'Secretary', 'Study')), 'no Study folder when off');
  assert.equal(run('study', 'status').code, 1, 'study commands refuse while off');
  assert.equal(run('briefing-data').json.study, undefined, 'no study block while off');

  for (const bad of ['course_pattern=([', 'study_preferred_times=22:00-19:00', 'term_end=next week', 'study_max_sessions_per_day=0', 'study_support=maybe', 'study_days=funday']) {
    assert.equal(run('init', '--non-interactive', '--set', bad).code, 1, bad);
  }
  const ok = run('init', '--non-interactive', '--set', 'study_support=on', '--set', 'term_start=2026-08-24', '--set', 'term_end=2026-12-11',
    '--set', 'study_preferred_times=[18:00-21:00, 08:00-10:00]', '--set', 'course_pattern=[A-Z]{4}\\d{4}');
  assert.equal(ok.code, 0, ok.err);
  const s2 = run('config').json.settings;
  assert.equal(s2.study_support, 'on');
  assert.deepEqual(s2.study_preferred_times, ['18:00-21:00', '08:00-10:00']);
  assert.equal(s2.course_pattern, '[A-Z]{4}\\d{4}');
  assert.ok(fs.existsSync(path.join(V, 'Secretary', 'Study', 'Assessments')));
});

// ---------- fixtures relative to today, so the tests don't age ----------

const todayNY = () => new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date());
const day = (n) => { const [y, m, d] = todayNY().split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const stamp = (n, hhmm) => `${day(n).replace(/-/g, '')}T${hhmm.replace(':', '')}00`;
const ev = (uid, summary, n, start, end, extra = []) => ['BEGIN:VEVENT', `UID:${uid}`, `DTSTART;TZID=America/New_York:${stamp(n, start)}`, `DTEND;TZID=America/New_York:${stamp(n, end)}`, `SUMMARY:${summary}`, ...extra, 'END:VEVENT'];
const allDay = (uid, summary, n) => ['BEGIN:VEVENT', `UID:${uid}`, `DTSTART;VALUE=DATE:${day(n).replace(/-/g, '')}`, `DTEND;VALUE=DATE:${day(n + 1).replace(/-/g, '')}`, `SUMMARY:${summary}`, 'END:VEVENT'];
const cal = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Fixture//EN', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n');
const weekday = (d) => new Date(`${d}T00:00:00Z`).getUTCDay();

const FEED = 'https://lms.example.edu/feeds/calendars/user_abc123.ics';
// A school feed (any LMS that exports .ics), pre-seeded in the feed cache so tests stay offline.
function seedFeed(home, text) {
  const dir = path.join(home, '.cache', 'claude-secretary');
  fs.mkdirSync(dir, { recursive: true });
  const key = crypto.createHash('sha256').update(FEED).digest('hex').slice(0, 16);
  fs.writeFileSync(path.join(dir, `feed-${key}.ics`), text);
}

function student(extra = []) {
  const s = sandbox();
  const ics = path.join(s.home, 'cal.ics');
  const r = s.run('init', '--non-interactive', '--vault', path.join(s.home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${ics}`,
    '--set', 'study_support=on', '--set', `term_end=${day(60)}`, '--set', 'study_preferred_times=08:00-22:00',
    '--set', 'study_days=sun,mon,tue,wed,thu,fri,sat', ...extra.flatMap((x) => ['--set', x]));
  assert.equal(r.code, 0, r.err);
  return { ...s, ics };
}

const CLASS = ['BEGIN:VEVENT', 'UID:class-cs101', `DTSTART;TZID=America/New_York:${stamp(-14, '10:00')}`, `DTEND;TZID=America/New_York:${stamp(-14, '11:30')}`,
  'RRULE:FREQ=DAILY', 'SUMMARY:CS101 Lecture', 'LOCATION:Hall 101', 'END:VEVENT'];

test('study scan: exams from calendar and feed, deduped, idempotent; a moved exam updates its note', () => {
  const { home, run, ics } = student([`calendar_feeds=${FEED}`]);
  fs.writeFileSync(ics, cal(
    ev('mid-1', 'CS101 Midterm', 8, '14:00', '15:30'),
    ev('hist-final', 'HIST 210 Final Exam', 20, '09:00', '11:00'),
    CLASS,
    ev('dentist', 'Dentist', 3, '09:00', '10:00'),
    ev('blk', 'CS101 Midterm · Learn (1/2)', 2, '19:00', '20:30', ['X-CLAUDE-SECRETARY:1']),
  ));
  seedFeed(home, cal(
    ev('lms-mid', 'Midterm [CS101-02]', 8, '14:00', '15:30'),
    ev('lms-quiz', 'Quiz 3 [BIO-110L]', 3, '10:00', '10:20'),
    allDay('lms-hw4', 'Homework 4 [CS101-02]', 2),
  ));
  const r = run('study', 'scan');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.new.map((x) => x.title).sort(), ['BIO-110L Quiz 3', 'CS101 Midterm', 'HIST 210 Final Exam']);
  assert.ok(!JSON.stringify(r.json).includes('abc123'), 'feed URL never printed');
  const mid = run('find', '--type', 'assessment', '--where', 'course=CS101').json[0];
  assert.deepEqual([mid.calendar_uid, ...mid.uids].sort(), ['lms-mid', 'mid-1'], 'calendar and feed copies are one assessment');
  assert.equal(mid.kind, 'exam'); assert.equal(mid.name, 'Midterm'); assert.equal(mid.source, 'calendar');
  assert.equal(run('find', '--type', 'assessment', '--where', 'course=BIO-110L').json[0].kind, 'quiz');
  assert.deepEqual(r.json.due_for_plan.map((x) => x.title), ['CS101 Midterm'], 'only exams inside the lead window');
  assert.deepEqual(r.json.needs_units, ['CS101 Midterm']);
  assert.equal(r.json.followups_created.length, 1);

  const again = run('study', 'scan').json;
  assert.equal(again.new.length, 0); assert.equal(again.moved.length, 0); assert.equal(again.followups_created.length, 0);
  assert.equal(run('find', '--type', 'followup').json.length, 1, 'exactly one units follow-up');
  assert.equal(run('find', '--type', 'assessment').json.length, 3);

  fs.writeFileSync(ics, fs.readFileSync(ics, 'utf8').replace(`DTSTART;TZID=America/New_York:${stamp(8, '14:00')}`, `DTSTART;TZID=America/New_York:${stamp(9, '16:00')}`)
    .replace(`DTEND;TZID=America/New_York:${stamp(8, '15:30')}`, `DTEND;TZID=America/New_York:${stamp(9, '17:30')}`));
  const moved = run('study', 'scan').json;
  assert.deepEqual(moved.moved.map((m) => [m.title, m.to]), [['CS101 Midterm', `${day(9)}T16:00`]]);
  assert.equal(moved.new.length, 0);
  assert.equal(run('find', '--type', 'assessment', '--where', 'course=CS101').json[0].date, `${day(9)}T16:00`);

  const courses = run('study', 'courses', 'sync').json;
  assert.deepEqual(courses.created.map((c) => c.code).sort(), ['BIO-110L', 'CS101', 'HIST 210']);
  const cs = run('study', 'courses').json.find((c) => c.code === 'CS101');
  assert.equal(cs.meetings.length, 1); assert.equal(cs.meetings[0].start, '10:00'); assert.equal(cs.meetings[0].days.length, 7);
  assert.equal(run('study', 'courses', 'sync').json.created.length, 0, 'courses sync is idempotent');
});

function planChecks(sessions, { examStart, max, busy = [] }) {
  const perDay = {};
  for (const x of sessions) {
    assert.ok(x.start < examStart, `${x.start} is before the exam`);
    const t = x.start.slice(11);
    assert.ok(t >= '08:00' && t <= '22:00', `${x.start} inside preferred times`);
    perDay[x.start.slice(0, 10)] = (perDay[x.start.slice(0, 10)] || 0) + 1;
    for (const [bs, be] of busy) if (x.start.slice(0, 10) === bs.slice(0, 10)) {
      const end = new Date(Date.parse(`${x.start}:00Z`) + x.minutes * 60000).toISOString().slice(0, 16);
      assert.ok(end <= bs || x.start >= be, `${x.start} overlaps ${bs}`);
    }
  }
  for (const [d, n] of Object.entries(perDay)) assert.ok(n <= max, `${n} sessions on ${d}`);
  return perDay;
}

test('study plan: blocks before the exam, in free time, under the daily cap; booking is gated', () => {
  const { run, ics } = student();
  fs.writeFileSync(ics, cal(ev('mid-1', 'CS101 Midterm', 8, '14:00', '15:30'), ev('ma-1', 'MATH 2210 Exam 2', 9, '09:00', '10:00'), CLASS));
  run('study', 'scan');
  assert.equal(run('study', 'plan', 'CS101 Midterm').code, 1, 'unknown units: refuses to guess');
  const dry = run('study', 'plan', 'CS101 Midterm', '--units', 'Unit 1, Unit 2, Unit 3');
  assert.equal(dry.code, 0, dry.err);
  assert.equal(dry.json.dry_run, true);
  const classes = Array.from({ length: 10 }, (_, i) => [`${day(i)}T10:00`, `${day(i)}T11:30`]);
  planChecks(dry.json.sessions, { examStart: `${day(8)}T14:00`, max: 2, busy: classes });
  const phases = dry.json.sessions.map((x) => x.phase);
  assert.equal(phases.filter((p) => p === 'learn').length, 2, 'one learn block per one or two units');
  assert.ok(phases.includes('exam') && phases.includes('debrief') && phases.includes('reps'));
  assert.ok(dry.json.sessions.every((x) => / · /.test(x.summary)), 'events read "<exam> · <phase>"');
  assert.equal(fs.readFileSync(ics, 'utf8').includes('X-CLAUDE-SECRETARY'), false, 'dry run writes nothing');

  assert.equal(run('study', 'plan', 'CS101 Midterm', '--units', 'Unit 1, Unit 2, Unit 3', '--book').code, 4, 'ask → needs --confirmed');
  const booked = run('study', 'plan', 'CS101 Midterm', '--units', 'Unit 1, Unit 2, Unit 3', '--book', '--confirmed');
  assert.equal(booked.code, 0, booked.err);
  const text = fs.readFileSync(ics, 'utf8');
  assert.equal((text.match(/X-CLAUDE-SECRETARY:1/g) || []).length, booked.json.booked);
  assert.ok(text.includes('UID:class-cs101') && text.includes('RRULE:FREQ=DAILY'), 'other events untouched');
  const a = run('find', '--type', 'assessment', '--where', 'course=CS101').json[0];
  assert.equal(a.plan, '[[CS101 Midterm study plan]]');
  assert.deepEqual(a.units, ['Unit 1', 'Unit 2', 'Unit 3']);
  assert.equal(run('study', 'plan', 'CS101 Midterm', '--units', 'Unit 1').code, 1, 'one plan per exam');

  // A second exam in the same days shares the daily cap with the first.
  const ma = run('study', 'plan', 'MATH 2210 Exam 2', '--units', 'Ch 1, Ch 2, Ch 3, Ch 4', '--book', '--confirmed');
  assert.equal(ma.code, 0, ma.err);
  const all = run('study', 'sessions', '--from', 'today', '--to', '+12d').json;
  const perDay = planChecks(all.map((x) => ({ ...x, start: String(x.start) })), { examStart: `${day(9)}T09:00`, max: 2 });
  assert.ok(Object.keys(perDay).length >= 4, 'spread over several days');
  const status = run('study', 'status').json;
  assert.equal(status.plans.length, 2);
  assert.equal(status.exams.find((e) => e.title === 'CS101 Midterm').plan.total, booked.json.booked);
  assert.ok(status.workload.some((w) => w.course === 'CS101'));
});

test('study plan: a tight window compresses (reviews dropped first); weekends follow study_days', () => {
  const { run, ics } = student(['study_days=mon,tue,wed,thu,fri', 'study_max_sessions_per_day=1']);
  fs.writeFileSync(ics, cal(ev('q', 'CHEM 101 Final', 3, '09:00', '11:00')));
  run('study', 'scan');
  const r = run('study', 'plan', 'CHEM 101 Final', '--units', 'A, B, C, D, E, F');
  assert.equal(r.code, 0, r.err);
  planChecks(r.json.sessions, { examStart: `${day(3)}T09:00`, max: 1 });
  assert.ok(r.json.sessions.every((x) => ![0, 6].includes(weekday(x.start.slice(0, 10)))), 'no weekend sessions');
  assert.ok(r.json.dropped.length > 0, 'reports what did not fit');
  assert.ok(r.json.dropped.some((d) => d.startsWith('reps')) || !r.json.sessions.some((x) => x.phase === 'reps'));
});

test('study sync and reschedule: moved blocks are picked up by UID; missed ones move before the exam', () => {
  const { home, run, ics } = student(['permission_manage_calendar=auto']);
  fs.writeFileSync(ics, cal(ev('mid-1', 'CS101 Midterm', 6, '14:00', '15:30')));
  run('study', 'scan');
  const booked = run('study', 'plan', 'CS101 Midterm', '--units', 'Unit 1, Unit 2', '--book');
  assert.equal(booked.code, 0, booked.err);
  const first = booked.json.sessions[booked.json.sessions.length - 1];
  const upd = run('ics', 'update', first.calendar_uid, '--start', `${day(5)}T07:00`, '--duration', String(first.minutes));
  assert.equal(upd.code, 0, upd.err);
  const sync = run('study', 'sync').json;
  assert.deepEqual(sync.moved.map((m) => [m.id, m.to]), [[first.id, `${day(5)}T07:00`]]);
  const plan = run('find', '--type', 'study-plan').json[0];
  const s1 = plan.sessions.find((x) => x.id === first.id);
  assert.equal(s1.start, `${day(5)}T07:00`); assert.equal(s1.status, 'moved');

  // A session yesterday that never got done is missed; reschedule moves it to free time before the exam.
  const past = run('ics', 'add', '--summary', 'CS101 Midterm · Learn (0/0)', '--start', `${day(-1)}T19:00`, '--duration', '90');
  const planFile = path.join(home, 'V', plan.path);
  const sessions = [...plan.sessions, { id: 'cs101-midterm-old', phase: 'learn', title: 'Learn · Unit 0', calendar_uid: past.json.added, start: `${day(-1)}T19:00`, minutes: 90, status: 'planned' }];
  fs.writeFileSync(planFile, setNoteFields(fs.readFileSync(planFile, 'utf8'), { sessions }));
  assert.equal(run('study', 'status').json.missed_sessions, 1);
  const dry = run('study', 'reschedule', '--dry-run').json;
  assert.equal(dry.moves.length, 1);
  assert.ok(dry.moves[0].to > `${day(0)}T00:00` && dry.moves[0].to < `${day(6)}T14:00`);
  const r = run('study', 'reschedule');
  assert.equal(r.code, 0, r.err);
  assert.equal(run('ics', 'list', '--from', 'today', '--to', '+7d').json.events.filter((e) => e.uid === past.json.added).length, 1, 'event moved forward');
  const after = run('find', '--type', 'study-plan').json[0].sessions.find((x) => x.id === 'cs101-midterm-old');
  assert.equal(after.status, 'planned'); assert.equal(after.rescheduled_from, `${day(-1)}T19:00`);
  assert.equal(run('study', 'done', 'cs101-midterm-old').code, 0);
  assert.equal(run('find', '--type', 'study-plan').json[0].sessions.find((x) => x.id === 'cs101-midterm-old').status, 'done');
});

test('briefing data and GET /api/study: study block, assignments, empty states', async () => {
  const { home, run, ics } = student();
  const empty = run('study', 'status').json;
  assert.equal(empty.enabled, true); assert.deepEqual(empty.exams, []); assert.equal(empty.next_session, null); assert.equal(empty.engram, null);
  fs.writeFileSync(ics, cal(ev('mid-1', 'CS101 Midterm', 5, '14:00', '15:30'), allDay('hw', 'Homework 4 [CS101]', 2), CLASS));
  run('study', 'scan');
  const b = run('briefing-data').json.study;
  assert.deepEqual(b.exams_soon.map((e) => e.title), ['CS101 Midterm']);
  assert.deepEqual(b.needs_units, ['CS101 Midterm']);
  assert.deepEqual(b.assignments_due.map((a) => [a.course, a.title, a.due]), [['CS101', 'Homework 4', `${day(2)}T23:59`]]);
  const ui = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-'));
  const getConfig = () => { const prev = process.env.HOME; process.env.HOME = home; try { return loadConfig(); } finally { process.env.HOME = prev; } };
  const server = createServer({ uiDir: ui, getConfig });
  const port = await listen(server, 0);
  try {
    const d = await (await fetch(`http://127.0.0.1:${port}/api/study`)).json();
    assert.equal(d.enabled, true);
    assert.equal(d.exams[0].needs_units, true);
    assert.ok(d.week.some((w) => w.kind === 'class') && d.week.some((w) => w.kind === 'exam') && d.week.some((w) => w.kind === 'deadline'));
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/study?probe=1`)).json(), { enabled: true });
    run('init', '--non-interactive', '--set', 'study_support=off');
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/study?probe=1`)).json(), { enabled: false });
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/study`)).json()).enabled, false);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/study`, { method: 'POST' })).status, 405, 'read-only');
  } finally { server.close(); }
});
