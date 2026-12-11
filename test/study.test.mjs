// Student support (#29): settings, nested frontmatter, study notes, scan, plans, reschedule, dashboard.
// Fixtures use neutral course codes and a generic LMS feed, not any one school's data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter, stringifyFrontmatter, setNoteFields, readNoteText } from '../skills/secretary/scripts/lib/yaml.mjs';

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
