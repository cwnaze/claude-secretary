// Grades (#29): weighted standing, missing weights, drops, extra credit, letter scales, what-if, CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeStanding, whatIf, neededFor, parseScale, parseScore, parseTarget, letterFor, matchCategory, kindFromName, gradeAlerts, DEFAULT_GRADE_SCALE } from '../skills/secretary/scripts/lib/grades.mjs';
import { defaultSettings } from '../skills/secretary/scripts/lib/config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const item = (name, extra = {}) => ({ title: `CS101 ${name}`, path: `A/CS101 ${name}.md`, name, course: 'CS101', ...extra });
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.011, `${msg ?? ''} ${a} ≈ ${b}`);

test('grades: scales, targets and scores parse; the default scale is the setting default', () => {
  assert.deepEqual(defaultSettings().grade_scale, DEFAULT_GRADE_SCALE);
  const sc = parseScale(['F=0', 'A=90', 'B+: 87', 'B=80']);
  assert.deepEqual(sc.map((x) => x.letter), ['A', 'B+', 'B', 'F']);
  assert.deepEqual(parseScale({ A: 90, F: 0 }).map((x) => x.min), [90, 0]);
  assert.throws(() => parseScale(['A90']), /must look like/);
  assert.throws(() => parseScale(['A=90', 'A=80']), /twice/);
  assert.throws(() => parseScale([]), /empty/);
  assert.equal(letterFor(89.99, sc), 'B+');
  assert.equal(letterFor(90, sc), 'A');
  assert.equal(letterFor(12, sc), 'F');
  assert.deepEqual(parseTarget('b+', sc), { label: 'B+', pct: 87 });
  assert.deepEqual(parseTarget('85%', sc), { label: '85%', pct: 85 });
  assert.throws(() => parseTarget('Z', sc), /not a letter/);
  assert.deepEqual(parseScore('18/20'), { score: 18, max: 20 });
  assert.deepEqual(parseScore('88%', 20), { score: 88, max: 100 });
  assert.deepEqual(parseScore('17', 20), { score: 17, max: 20 });
  assert.deepEqual(parseScore('105/100'), { score: 105, max: 100 }, 'extra credit over 100% is kept');
  assert.throws(() => parseScore('abc'));
  assert.throws(() => parseScore('5/0'));
});

test('grades: categories match by explicit category, then name, then kind; synonyms last', () => {
  const keys = ['exams', 'final_exam', 'homework', 'quizzes'];
  assert.equal(matchCategory({ name: 'Final Exam', kind: 'exam' }, keys), 'final_exam');
  assert.equal(matchCategory({ name: 'Midterm', kind: 'exam' }, keys), 'exams');
  assert.equal(matchCategory({ name: 'Quiz 3', kind: '' }, keys), 'quizzes');
  assert.equal(matchCategory({ name: 'HW 2', kind: 'assignment' }, keys), 'homework');
  assert.equal(matchCategory({ name: 'Quiz 3', category: 'homework' }, keys), 'homework', 'explicit wins');
  assert.equal(matchCategory({ name: 'Quiz 3', category: 'labs' }, keys), null, 'an explicit unknown category is not guessed');
  assert.equal(matchCategory({ name: 'Poster', kind: 'other' }, keys), null);
});

test('grades: weighted standing with counts, drops and extra credit; what-if is exact', () => {
  const course = { code: 'CS101', grading: { exams: 50, homework: 30, quizzes: 20 }, grading_counts: { homework: 4, quizzes: 3 }, drop_lowest: { quizzes: 1 } };
  const notes = [
    item('Midterm', { kind: 'exam', score: 80 }), item('Final', { kind: 'exam' }),
    item('HW 1', { kind: 'assignment', score: 18, max: 20 }), item('HW 2', { kind: 'assignment', score: 20, max: 20 }),
    item('Quiz 1', { kind: 'quiz', score: 5, max: 10 }), item('Quiz 2', { kind: 'quiz', score: 9, max: 10 }),
    item('Bonus', { extra_credit: true, weight: 2, score: 10, max: 10 }),
  ];
  const st = computeStanding(course, notes);
  assert.equal(st.mode, 'weighted');
  // exams 80 (50%), homework 95 (30%), quizzes best of [50, 90] = 90 (20%), plus 2 points extra credit.
  close(st.current, 88.5);
  assert.equal(st.letter, 'B+');
  close(st.counted_weight, 53.3, 'counted');
  close(st.remaining_weight, 46.7, 'remaining');
  assert.equal(st.items.find((i) => i.title === 'CS101 Quiz 1').dropped, true);
  assert.ok(!st.items.find((i) => i.title === 'CS101 Midterm').dropped);
  const w = whatIf(st, 'A');
  close(w.needed, 95.5, 'needed for A');
  assert.equal(w.reachable, true);
  // Plug the answer back in: every remaining item at the needed score lands on the target.
  const filled = computeStanding(course, [...notes.map((n) => (n.score === undefined ? { ...n, score: w.needed } : n)),
    item('HW 3', { kind: 'assignment', score: w.needed }), item('HW 4', { kind: 'assignment', score: w.needed }), item('Quiz 3', { kind: 'quiz', score: w.needed })]);
  close(filled.current, 93, 'what-if answer reproduces the target');
  assert.equal(filled.remaining_weight, 0);
  assert.equal(st.next_letter.letter, 'A-');
  assert.equal(st.keep_letter.letter, 'B+');
  const table = whatIf(st);
  assert.deepEqual(table.targets.map((t) => t.letter), ['A', 'A-', 'B+', 'B', 'B-', 'C+', 'C', 'C-', 'D+', 'D', 'D-']);
  assert.ok(table.targets.every((t, i, a) => i === 0 || t.needed <= a[i - 1].needed), 'lower letters need less');
  assert.equal(whatIf(st, 50).secured, true, '50% is secured even with zeros on the rest');
});

test('grades: missing weights — equal split inside a category, unknown items reported, whole empty categories remaining', () => {
  const course = { code: 'CS101', grading: { exams: 60, projects: 40 } };
  const st = computeStanding(course, [
    item('Exam 1', { kind: 'exam', score: 70 }), item('Exam 2', { kind: 'exam', score: 90 }), item('Exam 3', { kind: 'exam' }),
    item('Lab 1', { kind: 'lab', score: 100 }), // no "labs" category and no weight: excluded, reported
  ]);
  close(st.current, 80, 'exams only: (70 + 90) / 2');
  close(st.counted_weight, 40, 'two of three exams: 2/3 of 60%');
  assert.deepEqual(st.unknown_weight.map((u) => u.title), ['CS101 Lab 1']);
  assert.match(st.assumptions.join(' '), /projects: nothing graded yet/);
  const w = whatIf(st, 90);
  // Exam 3 is the third exam: 0.6 * (160 + x) / 3 + 0.4 x = 90  →  x = 96.67, rounded up to 96.7
  close(w.needed, 96.7);
  assert.deepEqual(w.unknown_weight.map((u) => u.title), ['CS101 Lab 1'], 'what-if says which scores it could not weigh');

  // An item with its own weight is carved out of its category; the rest split equally.
  const own = computeStanding({ code: 'X', grading: { exams: 60, homework: 40 } }, [
    item('Final', { kind: 'exam', weight: 30, score: 90 }), item('Midterm', { kind: 'exam', score: 70 }),
    item('HW 1', { kind: 'assignment', score: 100 }),
  ]);
  close(own.current, (30 * 90 + 30 * 70 + 40 * 100) / 100);

  // Weights under 100%: the rest is unlisted remaining work. Over 100%: scaled, with a warning.
  const under = computeStanding({ code: 'X', grading: { exams: 80 } }, [item('Exam 1', { kind: 'exam', score: 90 })]);
  close(under.remaining_weight, 20);
  assert.ok(under.categories.some((c) => c.unlisted));
  const over = computeStanding({ code: 'X', grading: { exams: 80, homework: 40 } }, [item('Exam 1', { kind: 'exam', score: 90 }), item('HW', { kind: 'assignment', score: 60 })]);
  close(over.current, (80 * 90 + 40 * 60) / 120);
  assert.match(over.warnings.join(' '), /scaled to 100%/);

  // Fully graded with no count: assumed complete, and said so.
  const done = computeStanding({ code: 'X', grading: { exams: 100 } }, [item('Exam 1', { kind: 'exam', score: 88 })]);
  assert.equal(done.remaining_weight, 0);
  assert.match(done.assumptions.join(' '), /no more are expected/);
  assert.match(whatIf(done, 'A').note, /grade is final/);
  assert.equal(whatIf(done, 'A').reachable, false);
  assert.equal(whatIf(done, 'B+').secured, true);
});

test('grades: points mode, unreachable targets, course scale override, goal alerts', () => {
  const pts = computeStanding({ code: 'X', total_points: 500 }, [item('HW 1', { score: 45, max: 50 }), item('Exam', { score: 80, max: 100 })]);
  assert.equal(pts.mode, 'points');
  close(pts.current, (125 / 150) * 100);
  close(pts.remaining_weight, 70);
  close(whatIf(pts, 90).needed, ((0.9 * 500 - 125) / 350) * 100 + 0.04, 'rounded up to 0.1');
  const none = computeStanding({ code: 'Y' }, []);
  assert.equal(none.mode, 'none'); assert.equal(none.current, null); assert.equal(none.letter, null);

  const low = computeStanding({ code: 'Z', grading: { exams: 100 }, grading_counts: { exams: 2 }, grade_scale: ['P=60', 'F=0'], grade_goal: 'P' }, [item('Exam 1', { kind: 'exam', score: 10 })]);
  assert.equal(low.scale_source, 'course');
  assert.equal(low.letter, 'F');
  assert.deepEqual([low.goal.needed, low.goal.reachable], [110, false], 'P needs 110% on the second exam: only with extra credit');
  const low2 = computeStanding({ code: 'Z', grading: { exams: 100 }, grading_counts: { exams: 2 }, grade_goal: 'C' }, [item('Exam 1', { kind: 'exam', score: 40 })]);
  close(low2.goal.needed, 106, 'C (73) needs 106 on the other half');
  assert.equal(low2.goal.reachable, false);
  const alerts = gradeAlerts([{ course: 'Z', current: low2.current, letter: low2.letter, goal: low2.goal }]);
  assert.equal(alerts.length, 1); assert.equal(alerts[0].reachable, false);
  assert.equal(neededFor(low2, 30).secured, false);
  close(neededFor(low2, 30).needed, 20);
});

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-grades-'));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '' }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
  };
  return { home, run };
}

test('grades CLI: grade edits in place or creates; grades, whatif, settings, study status and briefing', () => {
  const { home, run } = sandbox();
  const V = path.join(home, 'V');
  assert.equal(run('init', '--non-interactive', '--vault', V, '--set', 'timezone=America/New_York', '--set', 'study_support=on').code, 0);
  run('note', 'new', '--type', 'course', '--title', 'CS101', '--field', 'code=CS101');
  const cf = path.join(V, 'Secretary', 'Study', 'Courses', 'CS101.md');
  fs.writeFileSync(cf, fs.readFileSync(cf, 'utf8').replace('code: CS101', 'code: CS101\ngrading:\n  exams: 50\n  homework: 50\ngrading_counts:\n  exams: 2\n  homework: 2\ngrade_goal: A'));
  run('note', 'new', '--type', 'assessment', '--title', 'CS101 Midterm', '--field', 'course=CS101', '--field', 'kind=exam', '--field', 'name=Midterm', '--field', 'max=50');
  const mid = path.join(V, 'Secretary', 'Study', 'Assessments', 'CS101 Midterm.md');
  const before = fs.readdirSync(path.dirname(mid));

  const g = run('study', 'grade', 'CS101 Midterm', '40');
  assert.equal(g.code, 0, g.err);
  assert.deepEqual([g.json.score, g.json.max, g.json.pct, g.json.created], [40, 50, 80, false], 'a bare score keeps the note max');
  assert.match(fs.readFileSync(mid, 'utf8'), /^score: 40$/m);
  assert.match(fs.readFileSync(mid, 'utf8'), /^max: 50$/m);
  assert.deepEqual(fs.readdirSync(path.dirname(mid)), before, 'edited in place, nothing moved or added');

  const hw = run('study', 'grade', 'CS101', 'Homework 1', '18/20');
  assert.equal(hw.code, 0, hw.err);
  assert.equal(hw.json.created, true);
  assert.equal(hw.json.title, 'CS101 Homework 1');
  assert.ok(fs.existsSync(path.join(V, 'Secretary', 'Study', 'Assessments', 'CS101 Homework 1.md')));
  assert.equal(run('study', 'grade', 'CS101 Homework 1', '19/20').json.created, false, 'second time updates the same note');
  assert.equal(run('study', 'grade', 'Unknown thing', '5').code, 1);
  assert.equal(run('study', 'grade', 'CS101 Midterm', 'abc').code, 1);
  const dry = run('study', 'grade', 'CS101', 'Homework 2', '10/20', '--dry-run');
  assert.equal(dry.json.dry_run, true);
  assert.ok(!fs.existsSync(path.join(V, 'Secretary', 'Study', 'Assessments', 'CS101 Homework 2.md')));

  const st = run('study', 'grades', 'cs101').json;
  close(st.current, (80 + 95) / 2);
  close(st.remaining_weight, 50);
  assert.equal(run('study', 'grades').json.length, 1);
  assert.equal(run('study', 'grades', 'NOPE999').code, 1);
  const w = run('study', 'whatif', 'CS101', '--target', 'A');
  assert.equal(w.code, 0, w.err);
  // 25*(80+x)/100 + 25*(95+x)/100 = 93 → x = 98.5
  close(w.json.needed, 98.5);
  assert.equal(run('study', 'whatif', 'CS101', '--target', 'Q').code, 1);
  assert.ok(run('study', 'whatif', 'CS101').json.targets.length > 5);

  const status = run('study', 'status').json;
  assert.equal(status.grades[0].course, 'CS101');
  assert.equal(status.grades[0].goal.target, 'A');
  const b = run('briefing-data').json.study;
  assert.deepEqual(b.grade_alerts.map((a) => [a.course, a.goal]), [['CS101', 'A']], 'goal needs more than the current average');

  assert.equal(run('init', '--non-interactive', '--set', 'grade_scale=[A=90, B=80, C=70, D=60, F=0]').code, 0);
  assert.deepEqual(run('config').json.settings.grade_scale, ['A=90', 'B=80', 'C=70', 'D=60', 'F=0']);
  assert.equal(run('study', 'grades', 'CS101').json.letter, 'B');
  assert.equal(run('init', '--non-interactive', '--set', 'grade_scale=[A90]').code, 1);

  assert.equal(run('init', '--non-interactive', '--set', 'study_support=off').code, 0);
  assert.equal(run('study', 'grades').code, 1, 'refused while study support is off');
});

test('grades review: excused items take their declared slot', () => {
  const st = computeStanding({ code: 'X', grading: { homework: 100 }, grading_counts: { homework: 4 }, drop_lowest: { homework: 1 } }, [
    item('HW 1', { kind: 'assignment', score: 50 }), item('HW 2', { kind: 'assignment', score: 90 }),
    item('HW 3', { kind: 'assignment', score: 80 }), item('HW 4', { kind: 'assignment', excused: true }),
  ]);
  close(st.current, 85, 'best two of 50/90/80');
  assert.equal(st.remaining_weight, 0);
  assert.equal(st.categories[0].remaining, 0);
  assert.match(whatIf(st, 'A').note, /grade is final/);
});

test('grades review: Final and Final Project find the right key, ties are not guessed', () => {
  const keys = ['midterms', 'final_exam', 'homework'];
  assert.equal(matchCategory({ name: 'Final', kind: 'exam' }, keys), 'final_exam');
  assert.equal(matchCategory({ name: 'Midterm 2', kind: 'exam' }, keys), 'midterms');
  assert.equal(matchCategory({ name: 'Midterm 2', kind: 'exam' }, ['exams', 'final_exam']), 'exams', 'a final_exam key is not a midterm');
  assert.equal(matchCategory({ name: 'Final', kind: 'exam' }, ['midterms', 'exams']), 'exams');
  assert.equal(matchCategory({ name: 'Final', kind: 'exam' }, ['midterms', 'homework']), null, 'a final is never filed as a midterm');
  assert.equal(matchCategory({ name: 'Exam 2', kind: 'exam' }, ['midterms', 'homework']), 'midterms', 'the only exam-like key');
  assert.equal(matchCategory({ name: 'Final Project', kind: 'exam' }, ['exams', 'projects']), 'projects');
  assert.equal(matchCategory({ name: 'Final Project' }, ['exams', 'homework']), null, 'a project is not an exam');
  assert.equal(matchCategory({ name: 'Exam 2', kind: 'exam' }, keys), null, 'midterm or final: ambiguous');
  const st = computeStanding({ code: 'X', grading: { midterms: 40, final_exam: 30, homework: 30 } }, [item('Exam 2', { kind: 'exam', score: 70 })]);
  assert.match(st.unknown_weight[0].reason, /could be midterms or final_exam/);
  assert.equal(kindFromName('Final Project'), 'project');
  assert.equal(kindFromName('Midterm Paper'), 'assignment');
  assert.equal(kindFromName('Final'), 'exam');
  assert.equal(kindFromName('Quiz 2'), 'quiz');
});

test('grades review: below the lowest letter is "below scale", not the lowest letter', () => {
  const sc = parseScale(['A=90', 'B=80', 'C=70', 'D=60']);
  assert.equal(letterFor(40, sc), null);
  assert.equal(letterFor(60, sc), 'D');
  const st = computeStanding({ code: 'X', grading: { exams: 100 }, grading_counts: { exams: 2 }, grade_scale: ['A=90', 'B=80', 'C=70', 'D=60'] }, [item('Exam 1', { kind: 'exam', score: 40 })]);
  assert.equal(st.letter, null);
  assert.equal(st.below_scale, true);
  assert.equal(st.next_letter.letter, 'D', 'the next letter up is the lowest one');
  close(st.next_letter.needed, 80);
  assert.equal(st.keep_letter, undefined);
});

test('grades review: per-item weights that use up a category leave no phantom remaining work', () => {
  const st = computeStanding({ code: 'X', grading: { exams: 50, homework: 50 } }, [
    item('Midterm', { kind: 'exam', weight: 20, score: 80 }), item('Final', { kind: 'exam', weight: 30, score: 90 }),
    item('HW 1', { kind: 'assignment', score: 100 }),
  ]);
  assert.equal(st.remaining_weight, 0);
  close(st.current, (20 * 80 + 30 * 90 + 50 * 100) / 100);
  assert.equal(st.categories.find((c) => c.name === 'exams').allocated, true);
  assert.equal(st.categories.find((c) => c.name === 'exams').remaining, 0);
});
