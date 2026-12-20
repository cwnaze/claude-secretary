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

// Never find a real engram install on the machine running the tests (the in-process
// /api/study test below uses the real HOME); test/engram.test.mjs covers engram.
process.env.ENGRAM_CONFIG = path.join(os.tmpdir(), `no-engram-${process.pid}.json`);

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
    ev('room', 'MATH 2210 Final Exam · Room 101', 30, '09:00', '11:00'),
    ev('lunch', 'Lunch · Sam', 2, '12:00', '13:00', ['X-CLAUDE-SECRETARY:1']),
    ev('proj', 'CS101 Final Project', 4, '13:00', '14:00'),
    allDay('utc', 'CS101 Unit Test Cases due', 5),
  ));
  seedFeed(home, cal(
    ev('lms-mid', 'Midterm [CS101-02]', 8, '14:00', '15:30'),
    ev('lms-quiz', 'Quiz 3 [BIO-110L]', 3, '10:00', '10:20'),
    ev('lms-proj', 'Final Project Submission [CS101-02]', 6, '23:59', '23:59'),
    ev('lms-test', 'Test 2 [CS101-02]', 7, '23:59', '23:59'),
    // blocks booked through a calendar connector come back with no marker and no known UID
    ev('conn-1', 'CS101 Midterm · Learn (1/3)', 1, '19:00', '20:30'),
    ev('conn-2', 'CS101 Midterm · Practice exam', 5, '14:00', '15:30'),
    ev('conn-3', 'HIST 210 Final Exam · Debrief', 19, '18:00', '18:30'),
    allDay('lms-hw4', 'Homework 4 [CS101-02]', 2),
  ));
  const r = run('study', 'scan');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.new.map((x) => x.title).sort(), ['BIO-110L Quiz 3', 'CS101 Midterm', 'HIST 210 Final Exam', 'MATH 2210 Final Exam · Room 101'], 'projects, due items and deadline-shaped events are not exams; a " · " title is not a study block');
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
  assert.equal(run('find', '--type', 'assessment').json.length, 4);

  fs.writeFileSync(ics, fs.readFileSync(ics, 'utf8').replace(`DTSTART;TZID=America/New_York:${stamp(8, '14:00')}`, `DTSTART;TZID=America/New_York:${stamp(9, '16:00')}`)
    .replace(`DTEND;TZID=America/New_York:${stamp(8, '15:30')}`, `DTEND;TZID=America/New_York:${stamp(9, '17:30')}`));
  const moved = run('study', 'scan').json;
  assert.deepEqual(moved.moved.map((m) => [m.title, m.to]), [['CS101 Midterm', `${day(9)}T16:00`]]);
  assert.equal(moved.new.length, 0);
  assert.equal(run('find', '--type', 'assessment', '--where', 'course=CS101').json[0].date, `${day(9)}T16:00`);

  const courses = run('study', 'courses', 'sync').json;
  assert.deepEqual(courses.created.map((c) => c.code).sort(), ['BIO-110L', 'CS101', 'HIST 210', 'MATH 2210']);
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
  // remote-ics: plan --book recorded the UIDs; `booked` refuses, even with --force
  for (const extra of [[], ['--force']]) {
    const b = run('study', 'booked', first.id, '--uid', 'other', ...extra);
    assert.equal(b.code, 1); assert.match(b.err, /calendar_backend: connector/);
  }
  assert.equal(run('find', '--type', 'study-plan').json[0].sessions.find((x) => x.id === first.id).calendar_uid, first.calendar_uid);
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

// A plan note written directly, with sessions in the frontmatter.
function writePlan(run, home, { title, course, assessment, sessions }) {
  const f = run('note', 'new', '--type', 'study-plan', '--title', title, '--field', `course=${course}`, '--field', `assessment=[[${assessment}]]`, '--field', 'status=active');
  assert.equal(f.code, 0, f.err);
  const file = f.json.absolute;
  fs.writeFileSync(file, setNoteFields(fs.readFileSync(file, 'utf8'), { sessions }));
  run('note', 'set', run('find', '--type', 'assessment').json.find((a) => a.title === assessment).path, `plan=[[${title}]]`);
}

test('study reschedule: missed sessions from two plans share one busy list and the daily cap', () => {
  const { home, run, ics } = student(['permission_manage_calendar=auto', 'study_max_sessions_per_day=1', 'study_preferred_times=08:00-22:00']);
  fs.writeFileSync(ics, cal(ev('e1', 'CS101 Midterm', 6, '14:00', '15:30'), ev('e2', 'HIST 210 Exam 1', 7, '14:00', '15:30')));
  run('study', 'scan');
  const past = (summary) => run('ics', 'add', '--summary', summary, '--start', `${day(-1)}T19:00`, '--duration', '90', '--confirmed').json.added;
  const u1 = past('CS101 Midterm · Learn'); const u2 = past('HIST 210 Exam 1 · Learn');
  writePlan(run, home, { title: 'CS101 Midterm study plan', course: 'CS101', assessment: 'CS101 Midterm', sessions: [{ id: 'a-s1', phase: 'learn', title: 'Learn · U1', calendar_uid: u1, start: `${day(-1)}T19:00`, minutes: 90, status: 'planned' }] });
  writePlan(run, home, { title: 'HIST 210 Exam 1 study plan', course: 'HIST 210', assessment: 'HIST 210 Exam 1', sessions: [{ id: 'b-s1', phase: 'learn', title: 'Learn · Ch 1', calendar_uid: u2, start: `${day(-1)}T19:00`, minutes: 90, status: 'planned' }] });
  const r = run('study', 'reschedule');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.moves.length, 2);
  const days = r.json.moves.map((m) => m.to.slice(0, 10));
  assert.notEqual(days[0], days[1], 'one session per day across both plans');
  for (const m of r.json.moves) assert.ok(m.to > `${day(0)}T00:00` && m.to < `${day(6)}T14:00`);
});

test('study plan: titles with " · " are not study blocks and do not count toward the cap', () => {
  const { run, ics } = student(['study_max_sessions_per_day=1']);
  fs.writeFileSync(ics, cal(ev('x', 'CS101 Quiz 9 exam', 3, '14:00', '15:00'),
    ...[0, 1, 2].map((n) => ev(`lunch-${n}`, 'Lunch · Sam', n, '12:00', '12:30', ['X-CLAUDE-SECRETARY:1']))));
  run('study', 'scan');
  const r = run('study', 'plan', 'CS101 Quiz 9 exam', '--units', 'U1');
  assert.equal(r.code, 0, r.err);
  assert.ok(r.json.sessions.length >= 2, 'lunch events left room under the cap');
});

test('frontmatter: deeper nesting is kept verbatim and never rewritten lossy', () => {
  const deep = 'obj:\n  nested:\n    deeper: 1\nlist:\n  - id: a\n    tags:\n      - x\nkeep: 1';
  const d = parseFrontmatter(deep);
  assert.equal(d.obj, null, 'unmodelled map is null, not flattened');
  assert.equal(d.list, null, 'block list inside an item is unmodelled');
  assert.equal(d.keep, 1);
  const next = setNoteFields(`---\n${deep}\n---\n`, { keep: 2 });
  assert.match(next, /obj:\n {2}nested:\n {4}deeper: 1\nlist:\n {2}- id: a\n {4}tags:\n {6}- x\nkeep: 2/);
  assert.deepEqual(parseFrontmatter('tags:\n- a\n- b\nm:\n  k: v\n  e:'), { tags: ['a', 'b'], m: { k: 'v', e: null } });
});

test('briefing data and GET /api/study: study block, assignments, empty states', async () => {
  const { home, run, ics } = student();
  const empty = run('study', 'status').json;
  assert.equal(empty.enabled, true); assert.deepEqual(empty.exams, []); assert.equal(empty.next_session, null); assert.equal('engram' in empty, false, 'no engram → no engram fields');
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

// ---------- scheduling: office hours, the daily scan job, the time log, connector booking ----------

test('office hours: slotInDay keeps them clear across every window before booking over them', async () => {
  const { slotInDay, OFFICE_MODES } = await import('../skills/secretary/scripts/lib/study.mjs');
  const { zonedToUtc, formatLocal } = await import('../skills/secretary/scripts/lib/tz.mjs');
  assert.deepEqual(OFFICE_MODES, ['busy', 'avoid', 'off']);
  const at = (h, m = 0) => zonedToUtc(2030, 1, 7, h, m, 0, NY);
  const base = { d: '2030-01-07', minutes: 60, busy: [], now: Date.parse('2030-01-01T00:00:00Z'), beforeMs: Date.parse('2030-02-01T00:00:00Z'), buffer: 0, tz: NY };
  const office = [{ start: at(13), end: at(15) }];
  const loc = (r) => formatLocal(r.start, NY).slice(11);
  // a later window that day wins over booking into office hours
  let r = slotInDay({ ...base, windows: [['13:00', '15:00'], ['19:00', '21:00']], soft: office });
  assert.equal(loc(r), '19:00'); assert.equal(r.soft, false);
  // the rest of the same window also wins
  r = slotInDay({ ...base, windows: [['13:00', '17:00']], soft: office });
  assert.ok(loc(r) >= '15:00'); assert.equal(r.soft, false);
  // nothing else that day: falls back to booking over them, flagged
  r = slotInDay({ ...base, windows: [['13:00', '15:00']], soft: office });
  assert.equal(loc(r), '13:00'); assert.equal(r.soft, true);
  // hard busy time is never booked over
  assert.equal(slotInDay({ ...base, windows: [['13:00', '15:00']], busy: office }), null);
});

function courseWithOfficeHours(run, home, oh) {
  const c = run('note', 'new', '--type', 'course', '--title', 'CS101', '--field', 'code=CS101');
  assert.equal(c.code, 0, c.err);
  fs.writeFileSync(c.json.absolute, setNoteFields(fs.readFileSync(c.json.absolute, 'utf8'), { office_hours: [{ days: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], ...oh, location: 'Room 4' }] }));
}

test('office hours: study_office_hours avoid | busy | off when planning', () => {
  for (const bad of ['study_office_hours=sometimes']) assert.equal(student().run('init', '--non-interactive', '--set', bad).code, 1, bad);
  const plan = (mode, oh) => {
    const { home, run, ics } = student([`study_office_hours=${mode}`]);
    fs.writeFileSync(ics, cal(ev('mid-1', 'CS101 Midterm', 8, '14:00', '15:30')));
    run('study', 'scan');
    courseWithOfficeHours(run, home, oh);
    const r = run('study', 'plan', 'CS101 Midterm', '--units', 'Unit 1, Unit 2');
    assert.equal(r.code, 0, r.err);
    return r.json;
  };
  // morning office hours, room in the afternoon: avoid keeps them clear
  const avoid = plan('avoid', { start: '08:00', end: '12:00' });
  assert.ok(avoid.sessions.length > 3);
  assert.ok(avoid.sessions.every((x) => x.start.slice(11) >= '12:00' && !x.over_office_hours), 'nothing in office hours');
  // office hours fill every study window: avoid falls back to booking over them, busy books nothing there
  const all = { start: '08:00', end: '22:00' };
  const fallback = plan('avoid', all);
  assert.ok(fallback.sessions.length > 0 && fallback.sessions.every((x) => x.over_office_hours));
  const busy = plan('busy', all);
  assert.equal(busy.sessions.length, 0); assert.ok(busy.dropped.length > 0);
  const off = plan('off', all);
  assert.ok(off.sessions.length > 0 && off.sessions.every((x) => !x.over_office_hours));
});

test('study scan job: study_scan_time is validated; schedule install adds a daily study job when study is on', () => {
  const { home, run } = student();
  assert.equal(run('config').json.settings.study_scan_time, '06:30');
  assert.equal(run('config').json.settings.study_office_hours, 'avoid');
  const bad = run('init', '--non-interactive', '--set', 'study_scan_time=6am');
  assert.equal(bad.code, 1); assert.match(bad.err, /study_scan_time must be HH:MM/);
  const env = (sched, ...extra) => {
    const r = spawnSync(process.execPath, [SEC, 'schedule', 'install', '--dry-run', '--claude', '/usr/local/bin/claude', ...extra],
      { env: { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', SECRETARY_SCHEDULER: sched }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(run('schedule').json.wanted.map((j) => j.kind), ['morning', 'evening', 'triage', 'study']);
  const ld = env('launchd', '--no-sec');
  const study = ld.files.find((f) => f.kind === 'study');
  assert.ok(study.file.endsWith('com.cwnaze.claude-secretary.briefing.study.plist'));
  assert.match(study.content, /<string>\/secretary:study scan scheduled<\/string>/);
  assert.match(study.content, /<string>--permission-mode<\/string>\n {4}<string>dontAsk<\/string>/);
  if (process.platform !== 'win32') {
    const cron = env('cron', '--sec', '/opt/node/bin/sec');
    const line = cron.lines.find((l) => l.endsWith('briefing study'));
    assert.match(line, /^30 6 \* \* 0,1,2,3,4,5,6 /);
    assert.match(line, /'\/opt\/node\/bin\/sec' 'study' 'scan'/, 'a global sec runs the scan without claude');
    assert.ok(cron.lines.find((l) => l.endsWith('briefing morning')).includes("'/usr/local/bin/claude'"));
  }
  assert.equal(run('init', '--non-interactive', '--set', 'study_scan_time=off').code, 0);
  assert.equal(run('config').json.settings.study_scan_time, '');
  assert.ok(!env('launchd', '--no-sec').jobs.some((j) => j.kind === 'study'), 'blank time: no study job');
  run('init', '--non-interactive', '--set', 'study_scan_time=07:00', '--set', 'study_support=off');
  assert.ok(!env('launchd', '--no-sec').jobs.some((j) => j.kind === 'study'), 'study off: no study job');
  assert.ok(!fs.existsSync(path.join(home, 'Library')), 'dry run writes nothing');
});

function planNote(run, sessions, { title = 'CS101 Midterm study plan' } = {}) {
  const f = run('note', 'new', '--type', 'study-plan', '--title', title, '--field', 'course=CS101', '--field', 'assessment=[[CS101 Midterm]]', '--field', 'status=active');
  assert.equal(f.code, 0, f.err);
  fs.writeFileSync(f.json.absolute, setNoteFields(fs.readFileSync(f.json.absolute, 'utf8'), { sessions }));
  return f.json.absolute;
}

test('study sync: sessions are marked done or missed from the time log; manual marks are never touched', () => {
  const { run } = student(['calendar_backend=connector', 'time_tracking=false']);
  const t = (n, hhmm) => `${day(n)}T${hhmm}`;
  const S = (id, extra) => ({ id, phase: 'learn', title: `Learn · ${id}`, minutes: 90, status: 'planned', calendar_uid: '', ...extra });
  planNote(run, [
    S('by-uid', { calendar_uid: 'evt-1@claude-secretary', summary: 'CS101 Midterm · Learn (1/4)', start: t(-1, '19:00') }),
    S('by-title', { summary: 'CS101 Midterm · Learn (2/4)', start: t(-2, '19:00') }),
    S('no-start', { summary: 'CS101 Midterm · Learn (3/4)', start: t(-3, '19:00') }),
    S('manual', { summary: 'CS101 Midterm · Learn (4/4)', start: t(-4, '19:00'), status: 'missed' }),
    S('open', { summary: 'CS101 Midterm · Review', start: t(-5, '19:00') }),
    S('future', { summary: 'CS101 Midterm · Practice exam', start: t(3, '19:00') }),
  ]);
  const row = (when, action, task, block, uid = '') => `| ${when} | ${action} | ${task} | | ${block} | 90 | ${uid} |`;
  const rows = [
    row(t(-1, '19:05'), 'start', 'CS101 Midterm · Learn (1/4)', t(-1, '19:00'), 'evt-1'), // UID without the host part
    row(t(-1, '20:20'), 'finish', 'CS101 Midterm · Learn (1/4)', t(-1, '19:00'), 'evt-1'),
    row(t(-2, '19:00'), 'start', 'CS101 Midterm · Learn (2/4)', t(-2, '19:00')),
    row(t(-2, '20:40'), 'finish', 'CS101 Midterm · Learn (2/4)', t(-2, '19:00')),
    row(t(-4, '19:00'), 'start', 'CS101 Midterm · Learn (4/4)', t(-4, '19:00')),
    row(t(-4, '20:00'), 'finish', 'CS101 Midterm · Learn (4/4)', t(-4, '19:00')),
    row(t(-5, '19:00'), 'start', 'CS101 Midterm · Review', t(-5, '19:00')),
  ];
  const log = run('note', 'new', '--type', 'timelog', '--title', `Time log ${day(-1)}`, '--field', `date=${day(-1)}`,
    '--body', `# Time log\n\n| When | Action | Task | Kind | Block | Planned min | Event |\n|---|---|---|---|---|---|---|\n${rows.join('\n')}\n`);
  assert.equal(log.code, 0, log.err);
  const get = () => Object.fromEntries(run('find', '--type', 'study-plan').json[0].sessions.map((x) => [x.id, x]));

  // time tracking off: finished rows still count as done, but nothing is called missed
  let r = run('study', 'sync');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.done.map((x) => [x.id, x.actual_min]).sort(), [['by-title', 100], ['by-uid', 75]]);
  assert.deepEqual(r.json.missed, []);
  let s = get();
  assert.equal(s['by-uid'].status, 'done'); assert.equal(s['by-uid'].actual_min, 75); assert.equal(s['by-uid'].status_from, 'timelog');
  assert.equal(s['by-title'].status, 'done');
  assert.equal(s.manual.status, 'missed'); assert.equal(s.manual.status_from, undefined, 'a manual mark wins over the log');
  assert.equal(s['no-start'].status, 'planned');

  run('init', '--non-interactive', '--set', 'time_tracking=true');
  r = run('study', 'sync').json;
  assert.deepEqual(r.missed.map((x) => x.id), ['no-start']);
  assert.deepEqual(r.done, [], 'idempotent');
  s = get();
  assert.equal(s['no-start'].status, 'missed'); assert.equal(s['no-start'].status_from, 'timelog');
  assert.equal(s.open.status, 'planned', 'started but not finished: left alone');
  assert.equal(s.future.status, 'planned');
  assert.equal(s.manual.status, 'missed');

  // marking by hand clears status_from, and the log never flips it back
  assert.equal(run('study', 'done', 'no-start').code, 0);
  assert.equal(get()['no-start'].status_from, undefined);
  run('study', 'sync');
  assert.equal(get()['no-start'].status, 'done');
});

test('connector backend: plan --book lists events to create; booked records IDs; reschedule returns calendar_updates', () => {
  const { home, run, ics } = student(['calendar_backend=connector', `calendar_feeds=${FEED}`]);
  seedFeed(home, cal(ev('mid-1', 'CS101 Midterm', 8, '14:00', '15:30')));
  assert.equal(run('study', 'scan').json.new.length, 1);
  const args = ['study', 'plan', 'CS101 Midterm', '--units', 'Unit 1, Unit 2', '--book'];
  assert.equal(run(...args).code, 4, 'ask: needs --confirmed');
  const r = run(...args, '--confirmed');
  assert.equal(r.code, 0, r.err);
  assert.ok(!fs.existsSync(ics), 'no calendar file written');
  assert.equal(r.json.events.length, r.json.sessions.length);
  const e0 = r.json.events[0];
  assert.deepEqual(Object.keys(e0).sort(), ['description', 'end', 'end_utc', 'session_id', 'start', 'start_utc', 'timezone', 'title']);
  assert.match(e0.title, /^CS101 Midterm · /); assert.equal(e0.timezone, NY);
  assert.equal(Date.parse(e0.end_utc) - Date.parse(e0.start_utc), r.json.sessions[0].minutes * 60000);
  const plan = run('find', '--type', 'study-plan').json[0];
  assert.ok(plan.sessions.every((x) => x.calendar_uid === '' && x.summary), 'no IDs yet; titles kept for the time log');
  assert.equal(run('find', '--type', 'assessment').json[0].plan, `[[${plan.title}]]`);

  assert.equal(run('study', 'booked', e0.session_id).code, 1, '--uid is required');
  assert.equal(run('study', 'booked', plan.title, e0.session_id, '--uid', 'gcal-123').code, 0);
  const e1 = r.json.events[1];
  assert.equal(run('study', 'booked', e1.session_id, '--uid', 'gcal-456').code, 0);
  assert.equal(run('study', 'booked', 'No such plan', e1.session_id, '--uid', 'x').code, 1);
  // an ID already recorded is never replaced by a stray call
  const again = run('study', 'booked', e0.session_id, '--uid', 'gcal-999');
  assert.equal(again.code, 1); assert.match(again.err, /already linked to event "gcal-123"/);
  assert.equal(run('study', 'booked', e0.session_id, '--uid', 'gcal-123').json.unchanged, true, 'same ID: no-op');
  assert.equal(run('study', 'booked', e0.session_id, '--uid', 'gcal-999', '--force').code, 0);
  assert.equal(run('find', '--type', 'study-plan').json[0].sessions.find((x) => x.id === e0.session_id).calendar_uid, 'gcal-999');
  assert.equal(run('study', 'booked', e0.session_id, '--uid', 'gcal-123', '--force').code, 0);
  const after = run('find', '--type', 'study-plan').json[0].sessions;
  assert.equal(after.find((x) => x.id === e0.session_id).calendar_uid, 'gcal-123');
  assert.equal(after.find((x) => x.id === e1.session_id).calendar_uid, 'gcal-456');

  // a missed session with a connector event: reschedule hands the move to Claude, gated
  const file = path.join(home, 'V', plan.path);
  const sessions = [...after, { id: 'old', phase: 'learn', title: 'Learn · Unit 0', summary: 'CS101 Midterm · Learn (0/2)', calendar_uid: 'gcal-old', start: `${day(-1)}T19:00`, minutes: 90, status: 'missed', status_from: 'timelog' }];
  fs.writeFileSync(file, setNoteFields(fs.readFileSync(file, 'utf8'), { sessions }));
  assert.equal(run('study', 'reschedule').code, 4);
  const rs = run('study', 'reschedule', '--confirmed');
  assert.equal(rs.code, 0, rs.err);
  assert.equal(rs.json.calendar_updates.length, 1);
  const u = rs.json.calendar_updates[0];
  assert.equal(u.calendar_uid, 'gcal-old'); assert.equal(u.title, 'CS101 Midterm · Learn (0/2)'); assert.equal(u.from, `${day(-1)}T19:00`);
  assert.ok(u.start > `${day(0)}T00:00` && u.start < `${day(8)}T14:00`);
  const moved = run('find', '--type', 'study-plan').json[0].sessions.find((x) => x.id === 'old');
  assert.equal(moved.start, u.start); assert.equal(moved.status, 'planned'); assert.equal(moved.status_from, undefined);
  assert.ok(!fs.existsSync(ics));

  // off: nothing to apply, nothing changed
  run('init', '--non-interactive', '--set', 'permission_manage_calendar=off');
  const cur = run('find', '--type', 'study-plan').json[0].sessions;
  fs.writeFileSync(file, setNoteFields(fs.readFileSync(file, 'utf8'), { sessions: [...cur, { ...sessions.at(-1), id: 'old2', calendar_uid: 'gcal-old2' }] }));
  assert.equal(run('study', 'reschedule', '--confirmed').code, 3);
  assert.equal(run('find', '--type', 'study-plan').json[0].sessions.find((x) => x.id === 'old2').start, `${day(-1)}T19:00`);
});

test('schedule: a global sec counts only when it is this package', async () => {
  const { isOurSec } = await import('../skills/secretary/scripts/lib/schedule.mjs');
  assert.equal(isOurSec(SEC), true, 'the package\'s own sec.mjs');
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-other-'));
  fs.mkdirSync(path.join(other, 'a', 'b', 'c'), { recursive: true });
  fs.writeFileSync(path.join(other, 'package.json'), JSON.stringify({ name: 'some-other-sec' }));
  fs.writeFileSync(path.join(other, 'a', 'b', 'c', 'sec.mjs'), '');
  assert.equal(isOurSec(path.join(other, 'a', 'b', 'c', 'sec.mjs')), false);
  assert.equal(isOurSec('/usr/local/bin/sec'), false, 'an unrelated `sec` binary');
});
