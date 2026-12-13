// Optional engram integration (#29): detection, read-only stats (API, then sqlite), matching,
// deep links in booked events, `sec study engram status|link`, and "not installed → absent".
// Everything runs against a fake engram home and a fake 127.0.0.1 API; the real ~/.engram.json
// is never read (ENGRAM_CONFIG and HOME point into temp dirs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectEngram, localUrl, matchPlan, mapSessions, readExam, liveStats, withLink } from '../skills/secretary/scripts/lib/engram.mjs';

process.env.ENGRAM_CONFIG = path.join(os.tmpdir(), `no-engram-${process.pid}.json`);

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const NY = 'America/New_York';
const SECRET = 'THE-ANSWER-IS-42';

let hasSqlite = false;
try { await import('node:sqlite'); hasSqlite = true; } catch { /* Node < 22 */ }

// Async, so the fake API in this process can answer while sec runs.
function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-engram-'));
  const run = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [SEC, ...args], { env: { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', ENGRAM_CONFIG: path.join(home, '.engram.json') } }, (err, stdout, stderr) => {
      let json = null; try { json = JSON.parse(stdout); } catch { /* not json */ }
      resolve({ code: err ? err.code : 0, out: stdout, err: stderr, json });
    });
  });
  return { home, run };
}

const todayNY = () => new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date());
const day = (n) => { const [y, m, d] = todayNY().split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const stamp = (n, hhmm) => `${day(n).replace(/-/g, '')}T${hhmm.replace(':', '')}00`;
const ev = (uid, summary, n, start, end) => ['BEGIN:VEVENT', `UID:${uid}`, `DTSTART;TZID=America/New_York:${stamp(n, start)}`, `DTEND;TZID=America/New_York:${stamp(n, end)}`, `SUMMARY:${summary}`, 'END:VEVENT'];
const cal = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Fixture//EN', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n');

// A fake engram install: engram.sh, one exam plan (course in lower case, as engram may write
// it), and a practice exam whose sections hold answers that must never be copied out.
function fakeEngram(root, { url, planCourse = 'cs101' } = {}) {
  const home = path.join(root, 'engram');
  const data = path.join(home, 'data');
  fs.mkdirSync(path.join(data, 'plans'), { recursive: true });
  fs.mkdirSync(path.join(data, 'exams'), { recursive: true });
  fs.writeFileSync(path.join(home, 'engram.sh'), '#!/bin/sh\necho "must never run" >&2\nexit 9\n');
  const s = (id, phase, n) => ({ id, phase, title: `${phase} ${id}`, start: `${day(n)}T19:00:00`, minutes: 60, lessons: [], exam_id: phase === 'exam' ? 'cs101-pe1' : '', calendar_uid: '' });
  fs.writeFileSync(path.join(data, 'plans', 'cs101-midterm.json'), JSON.stringify({
    id: 'cs101-midterm', title: 'CS101 Midterm', course: planCourse, kind: 'exam',
    exam: { title: 'Midterm', date: `${day(8)}T14:00:00`, format: '', materials: '' }, lessons: [{ key: 'l1' }],
    sessions: [s('s1', 'learn', 1), s('s2', 'learn', 3), s('s3', 'reps', 2), s('s4', 'reps', 4), s('s5', 'reps', 5), s('s6', 'reps', 6), s('s7', 'reps', 7), s('s8', 'reps', 7), s('s9', 'exam', 5), s('s10', 'debrief', 7)],
  }));
  fs.writeFileSync(path.join(data, 'plans', 'other.json'), JSON.stringify({ id: 'other', title: 'Graph theory', course: 'MATH 2210', kind: 'topic', exam: null, sessions: [] }));
  fs.writeFileSync(path.join(data, 'plans', 'bad id.json'), JSON.stringify({ id: '../escape', title: 'x', sessions: [] }));
  fs.writeFileSync(path.join(data, 'exams', 'cs101-pe1.json'), JSON.stringify({ id: 'cs101-pe1', title: 'Practice midterm', course: 'cs101', minutes: 90, plan_id: 'cs101-midterm',
    sections: [{ title: 'A', questions: [{ type: 'short', prompt: 'Q', answer: SECRET, rubric: SECRET, explanation: SECRET }] }] }));
  const disc = { home, data, ...(url !== undefined ? { url } : {}) };
  fs.writeFileSync(path.join(root, '.engram.json'), JSON.stringify(disc));
  return { home, data };
}

// The fake engram API (GET only, like the parts we read).
async function fakeApi() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    const send = (x) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(x)); };
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    if (req.url === '/api/lessons') return send([{ id: 'a', srs: { cards: 10, due: 3 } }, { id: 'b', srs: { cards: 5, due: 4 } }, { id: 'c' }]);
    if (req.url === '/api/plans') return send([{ id: 'cs101-midterm', done: 1, cards: { cards: 20, due: 5, seen: 12, accuracy: 0.8 } }, { id: 'other', cards: { due: 2, accuracy: null } }]);
    if (req.url === '/api/exams/cs101-pe1/attempts') {
      return send([
        { id: 'x2', exam_id: 'cs101-pe1', submitted: `${day(-1)}T20:00:00`, score: 30, total: 40, answers: { q: SECRET }, results: { q: SECRET } },
        { id: 'x1', exam_id: 'cs101-pe1', submitted: `${day(-2)}T20:00:00`, score: 34, total: 40, answers: {}, results: null },
        { id: 'x0', exam_id: 'cs101-pe1', submitted: null, score: null, total: null },
      ]);
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((r) => server.close(r)) };
}

const deadUrl = async () => { const s = http.createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const u = `http://127.0.0.1:${s.address().port}`; await new Promise((r) => s.close(r)); return u; };

async function student(s, extra = []) {
  const ics = path.join(s.home, 'cal.ics');
  const r = await s.run('init', '--non-interactive', '--vault', path.join(s.home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${ics}`,
    '--set', 'study_support=on', '--set', `term_end=${day(60)}`, '--set', 'study_preferred_times=08:00-22:00',
    '--set', 'study_days=sun,mon,tue,wed,thu,fri,sat', ...extra.flatMap((x) => ['--set', x]));
  assert.equal(r.code, 0, r.err);
  fs.writeFileSync(ics, cal(ev('mid-1', 'CS101 Midterm', 8, '14:00', '15:30')));
  assert.equal((await s.run('study', 'scan')).code, 0);
  return ics;
}

test('engram detection: auto, override, off; only a real install and a loopback URL count', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-detect-'));
  const env = { ENGRAM_CONFIG: path.join(root, '.engram.json') };
  assert.equal(detectEngram({}, { env }), null, 'no discovery file');
  const { home, data } = fakeEngram(root, { url: 'http://127.0.0.1:8765/' });
  assert.deepEqual(detectEngram({ engram_home: '' }, { env }), { home, data, url: 'http://127.0.0.1:8765' });
  assert.equal(detectEngram({ engram_home: 'off' }, { env }), null);
  assert.deepEqual(detectEngram({ engram_home: home }, { env: { ENGRAM_CONFIG: path.join(root, 'missing.json') } }), { home, data, url: 'http://127.0.0.1:8765' }, 'a path override works without the discovery file');
  fs.writeFileSync(env.ENGRAM_CONFIG, JSON.stringify({ home, data, url: 'https://evil.example.com' }));
  assert.equal(detectEngram({}, { env }).url, null, 'a non-local URL is never used');
  fs.writeFileSync(env.ENGRAM_CONFIG, '{not json');
  assert.equal(detectEngram({}, { env }), null);
  fs.writeFileSync(env.ENGRAM_CONFIG, JSON.stringify({ home: path.join(root, 'nope') }));
  assert.equal(detectEngram({}, { env }), null, 'a home without engram.sh is not an install');
  for (const [u, ok] of [['http://localhost:9/', 'http://localhost:9'], ['http://[::1]:8765', 'http://[::1]:8765'], ['http://10.0.0.2:8765', null], ['file:///etc', null], ['http://u:p@127.0.0.1:1', null], ['javascript:alert(1)', null]]) assert.equal(localUrl(u), ok, u);
});

test('engram matching: course any case, exam title or date; sessions by phase and order; exams never copy answers', () => {
  const plans = [
    { id: 'p1', course: 'mas3114', exam: { title: 'Exam 3', date: '2026-11-30T09:00' }, title: 'MAS3114 Exam 3', sessions: [] },
    { id: 'p2', course: 'MAS 3114', exam: { title: 'Final', date: '2026-12-10' }, title: 'x', sessions: [] },
  ];
  assert.equal(matchPlan(plans, { course: 'MAS3114', name: 'Exam 3', title: 'MAS3114 Exam 3', date: '2026-11-29T09:00' }).id, 'p1', 'title match');
  assert.equal(matchPlan(plans, { course: 'MAS3114', name: 'Final Exam', title: 'MAS3114 Final Exam', date: '2026-12-10T08:00' }).id, 'p2', 'date match');
  assert.equal(matchPlan(plans, { course: 'COP3530', name: 'Exam 3', date: '2026-11-30' }), null, 'other course');
  assert.equal(matchPlan(plans, null, 'p2').id, 'p2', 'explicit id');
  const m = mapSessions([{ phase: 'exam' }, { phase: 'learn' }, { phase: 'learn' }, { phase: 'learn' }],
    [{ id: 'b', phase: 'learn', start: '2026-11-02' }, { id: 'a', phase: 'learn', start: '2026-11-01' }, { id: 'e', phase: 'exam', start: '2026-11-05' }]);
  assert.deepEqual(m.map((x) => x && x.id), ['e', 'a', 'b', null]);
  assert.equal(withLink('Hint.', 'http://127.0.0.1:1/#/x'), 'Hint. Open in engram: http://127.0.0.1:1/#/x');
  assert.equal(withLink('Hint. Open in engram: http://127.0.0.1:1/#/x', 'http://127.0.0.1:1/#/x'), 'Hint. Open in engram: http://127.0.0.1:1/#/x', 'idempotent');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-exam-'));
  const eg = { ...fakeEngram(root), url: null };
  const e = readExam(eg, 'cs101-pe1');
  assert.equal(e.title, 'Practice midterm');
  assert.ok(!JSON.stringify(e).includes(SECRET));
  assert.equal(readExam(eg, '../plans/cs101-midterm'), null, 'ids are checked');
});

test('engram not installed: study status, briefing and booking have no engram parts', async () => {
  const s = sandbox();
  const ics = await student(s);
  const st = (await s.run('study', 'status')).json;
  assert.equal('engram' in st, false);
  assert.ok(st.exams.length && st.exams.every((e) => !('engram' in e)));
  const b = (await s.run('briefing-data')).json.study;
  assert.equal('reviews_due' in b, false);
  const es = (await s.run('study', 'engram', 'status')).json;
  assert.equal(es.detected, false);
  assert.equal((await s.run('study', 'plan', 'CS101 Midterm', '--units', 'U1, U2', '--engram-plan', 'cs101-midterm')).code, 1, 'an explicit plan without engram is an error');
  const booked = await s.run('study', 'plan', 'CS101 Midterm', '--units', 'U1, U2', '--book', '--confirmed');
  assert.equal(booked.code, 0, booked.err);
  assert.ok(!fs.readFileSync(ics, 'utf8').includes('engram'));
  const plan = (await s.run('find', '--type', 'study-plan')).json[0];
  assert.equal(plan.engram_plan, undefined);
  assert.ok(plan.sessions.every((x) => !('url' in x)));
});

test('engram with the app running: deep links booked, Study data has reviews and practice scores', async () => {
  const api = await fakeApi();
  try {
    const s = sandbox();
    fakeEngram(s.home, { url: api.url });
    const ics = await student(s);
    const status = (await s.run('study', 'engram', 'status')).json;
    assert.equal(status.detected, true);
    assert.equal(status.live, 'api');
    assert.equal(status.reviews_due, 7);
    assert.deepEqual(status.plans.map((p) => p.id), ['cs101-midterm', 'other'], 'files with bad ids are skipped');

    const dry = (await s.run('study', 'plan', 'CS101 Midterm', '--units', 'U1, U2, U3')).json;
    assert.equal(dry.engram_plan, 'cs101-midterm', 'matched by course (any case) and exam title');
    const booked = await s.run('study', 'plan', 'CS101 Midterm', '--units', 'U1, U2, U3', '--book', '--confirmed');
    assert.equal(booked.code, 0, booked.err);
    const text = fs.readFileSync(ics, 'utf8').replace(/\r\n[ \t]/g, '');
    const learn = booked.json.sessions.filter((x) => x.phase === 'learn');
    assert.equal(learn[0].url, `${api.url}/#/session/cs101-midterm/s1`);
    assert.equal(learn[1].url, `${api.url}/#/session/cs101-midterm/s2`);
    assert.equal(booked.json.sessions.find((x) => x.phase === 'exam').url, `${api.url}/#/session/cs101-midterm/s9`);
    assert.ok(text.includes(`Open in engram: ${api.url}/#/session/cs101-midterm/s1`), 'the deep link is in the event description');
    const plan = (await s.run('find', '--type', 'study-plan')).json[0];
    assert.equal(plan.engram_plan, 'cs101-midterm');

    const r = await s.run('study', 'status');
    assert.ok(!r.out.includes(SECRET), 'answers never leave engram');
    const d = r.json;
    assert.equal(d.engram.live, 'api');
    assert.equal(d.engram.reviews_due, 7);
    assert.equal(d.engram.review_url, `${api.url}/#/review`);
    const ex = d.exams.find((e) => e.title === 'CS101 Midterm').engram;
    assert.equal(ex.plan, 'cs101-midterm');
    assert.equal(ex.url, `${api.url}/#/plan/cs101-midterm`);
    assert.equal(ex.reviews_due, 5);
    assert.equal(ex.accuracy, 0.8);
    assert.deepEqual(ex.practice, [{ title: 'Practice midterm', url: `${api.url}/#/exam/cs101-pe1/results`, attempts: 2, last: 0.75, best: 0.85, last_at: `${day(-1)}T20:00:00` }]);
    assert.ok(d.plans[0].sessions.filter((x) => x.phase === 'learn').every((x) => x.url && x.url.startsWith(`${api.url}/#/session/cs101-midterm/`)));
    assert.equal(d.next_session.url.startsWith(`${api.url}/#/session/`), true);
    const course = d.courses.find((c) => c.code === 'CS101');
    if (course) assert.equal(course.engram.reviews_due, 5);
    const b = (await s.run('briefing-data')).json.study;
    assert.equal(b.reviews_due, 7);
    assert.ok(api.hits.every((h) => h.startsWith('GET ')), 'only reads');
  } finally { await api.close(); }
});

test('engram link: adds links to an existing plan (gated, idempotent); connector backend writes the note only', async () => {
  const api = await fakeApi();
  try {
    const s = sandbox();
    const ics = await student(s, ['engram_home=off']);
    assert.equal((await s.run('study', 'plan', 'CS101 Midterm', '--units', 'U1, U2', '--book', '--confirmed')).code, 0);
    const before = fs.readFileSync(ics, 'utf8');
    assert.ok(!before.includes('engram'));
    fakeEngram(s.home, { url: api.url });
    assert.equal((await s.run('init', '--non-interactive', '--set', 'engram_home=')).code, 0);

    const dry = await s.run('study', 'engram', 'link', 'CS101 Midterm', '--dry-run');
    assert.equal(dry.code, 0, dry.err);
    assert.equal(dry.json.engram_plan, 'cs101-midterm');
    assert.ok(dry.json.calendar_updates.length > 0);
    assert.equal(fs.readFileSync(ics, 'utf8'), before, 'dry run writes nothing');
    assert.equal((await s.run('study', 'engram', 'link', 'CS101 Midterm')).code, 4, 'ask → needs --confirmed');
    const ok = await s.run('study', 'engram', 'link', 'CS101 Midterm', '--confirmed');
    assert.equal(ok.code, 0, ok.err);
    const after = fs.readFileSync(ics, 'utf8').replace(/\r\n[ \t]/g, '');
    assert.ok(after.includes(`Open in engram: ${api.url}/#/session/cs101-midterm/s1`));
    const plan = (await s.run('find', '--type', 'study-plan')).json[0];
    assert.equal(plan.engram_plan, 'cs101-midterm');
    assert.ok(plan.sessions.find((x) => x.phase === 'learn').url.endsWith('/#/session/cs101-midterm/s1'));
    const again = (await s.run('study', 'engram', 'link', 'CS101 Midterm')).json;
    assert.equal(again.calendar_updates.length, 0, 'idempotent: no second write, no prompt');

    assert.equal((await s.run('init', '--non-interactive', '--set', 'permission_manage_calendar=off')).code, 0);
    assert.equal((await s.run('init', '--non-interactive', '--set', 'calendar_backend=connector')).code, 0);
    const conn = await s.run('study', 'engram', 'link', 'CS101 Midterm');
    assert.equal(conn.code, 0, conn.err);
    assert.match(conn.json.calendar, /connector/);
    assert.equal((await s.run('study', 'engram', 'link', 'CS101 Midterm', '--engram-plan', 'nope')).code, 1);
  } finally { await api.close(); }
});

test('engram without the app: plan files still give links; numbers come from the database when node:sqlite exists', async () => {
  const s = sandbox();
  const { data } = fakeEngram(s.home, { url: await deadUrl() });
  await student(s);
  const d0 = (await s.run('study', 'status')).json;
  assert.equal(d0.engram.live, null);
  assert.equal('reviews_due' in d0.engram, false);
  assert.equal(d0.exams[0].engram.plan, 'cs101-midterm');
  assert.equal(d0.exams[0].engram.practice[0].attempts, 0);
  if (!hasSqlite) return;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(data, 'engram.db'));
  db.exec(`CREATE TABLE cards (id TEXT PRIMARY KEY, lesson_id TEXT, data TEXT, ease REAL, interval REAL, reps INTEGER, lapses INTEGER, due TEXT, deadline TEXT, plan_id TEXT);
    CREATE TABLE reviews (card_id TEXT, grade INTEGER, at TEXT);
    CREATE TABLE sessions_done (plan_id TEXT, session_id TEXT, at TEXT);
    CREATE TABLE exam_attempts (id TEXT PRIMARY KEY, exam_id TEXT, started TEXT, submitted TEXT, answers TEXT, results TEXT, score REAL, total REAL);`);
  const past = new Date(Date.now() - 3600e3).toISOString(); const future = new Date(Date.now() + 86400e3).toISOString();
  const card = db.prepare('INSERT INTO cards (id, lesson_id, data, reps, due, plan_id) VALUES (?, ?, ?, ?, ?, ?)');
  card.run('c1', 'l', '{}', 1, past, 'cs101-midterm'); card.run('c2', 'l', '{}', 0, past, 'cs101-midterm'); card.run('c3', 'l', '{}', 2, future, 'cs101-midterm'); card.run('c4', 'l', '{}', 0, past, null);
  const rv = db.prepare('INSERT INTO reviews VALUES (?, ?, ?)');
  rv.run('c1', 3, past); rv.run('c1', 0, past); rv.run('c3', 2, past); rv.run('c3', 2, past);
  db.prepare('INSERT INTO sessions_done VALUES (?, ?, ?)').run('cs101-midterm', 's1', past);
  db.prepare('INSERT INTO exam_attempts VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('a1', 'cs101-pe1', past, past, JSON.stringify({ q: SECRET }), '{}', 18, 20);
  db.close();
  const r = await s.run('study', 'status');
  assert.ok(!r.out.includes(SECRET));
  const d = r.json;
  assert.equal(d.engram.live, 'db');
  assert.equal(d.engram.reviews_due, 3);
  assert.equal(d.exams[0].engram.reviews_due, 2);
  assert.equal(d.exams[0].engram.accuracy, 0.75);
  assert.equal(d.exams[0].engram.practice[0].best, 0.9);
  // read-only: the database file is unchanged by our reads (no WAL/journal left behind)
  assert.deepEqual(fs.readdirSync(data).sort(), ['engram.db', 'exams', 'plans']);
});

test('engram stats: an unreachable API falls back within the timeout', async () => {
  const t0 = Date.now();
  const r = await liveStats({ url: 'http://127.0.0.1:9', data: fs.mkdtempSync(path.join(os.tmpdir(), 'engram-none-')) }, [], { timeoutMs: 300 });
  assert.equal(r.live, null);
  assert.ok(Date.now() - t0 < 3000);
});
