// Grades for student support (#29): scores on assessment notes, weights on course notes,
// current standing per course, and the what-if calculator ("what do I need on the rest?").
//
// Model, generic to any school:
// - A course's `grading` map gives category weights in % (exams: 50, homework: 30, quizzes: 20).
//   Without it the course is graded by points (sum of scores / sum of max).
// - Each assessment note is an item: `score`, `max` (default 100), optional `category`
//   (otherwise matched from its kind and title), optional `weight` (its own % of the course
//   grade, carved out of its category), `extra_credit: true` (a bonus on top), `excused: true`.
// - Inside a category, items count equally. `grading_counts` says how many items a category
//   will have in all (so future homework counts as remaining work), and `drop_lowest` how many
//   of the lowest scores are dropped.
// - What-if: every remaining item is assumed to get the same score x; the projected final grade
//   is monotone in x, so the score needed for a target is found by bisection. That handles
//   drops, extra credit and scores over 100% without special cases.
// Dependency-light on purpose (vault.mjs only), so wizard.mjs can validate grade scales.

import path from 'node:path';
import { findNotes, createNote, setFields } from './vault.mjs';

export const DEFAULT_GRADE_SCALE = ['A=93', 'A-=90', 'B+=87', 'B=83', 'B-=80', 'C+=77', 'C=73', 'C-=70', 'D+=67', 'D=63', 'D-=60', 'F=0'];

const courseKey = (code) => String(code || '').replace(/[\s-]/g, '').toUpperCase();
const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const round = (n, d = 2) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);
const num = (v) => {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(String(v).trim().replace(/%$/, ''));
  return Number.isFinite(n) ? n : null;
};
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const truthy = (v) => v === true || /^(true|yes|1)$/i.test(String(v ?? ''));

// ---------- letter scales ----------

// A scale is a list of "LETTER=MIN" (or "LETTER: MIN") entries, or a map { A: 90, B: 80 }.
// Returns [{ letter, min }] highest first, or throws with a readable message.
export function parseScale(raw) {
  let pairs = [];
  if (isMap(raw)) pairs = Object.entries(raw);
  else {
    const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
    for (const e of list) {
      const s = String(e ?? '').trim();
      if (!s) continue;
      const m = s.match(/^(.+?)\s*(?:=|:)\s*(-?\d+(?:\.\d+)?)%?$/);
      if (!m) throw new Error(`grade scale entry "${s}" must look like "A=93"`);
      pairs.push([m[1], m[2]]);
    }
  }
  const out = [];
  for (const [l, v] of pairs) {
    const letter = String(l).trim(); const min = num(v);
    if (!letter || letter.length > 8) throw new Error(`grade scale letter "${letter}" must be 1 to 8 characters`);
    if (min === null || min < 0 || min > 200) throw new Error(`grade scale: ${letter} needs a minimum from 0 to 200`);
    if (out.some((o) => o.letter === letter)) throw new Error(`grade scale lists ${letter} twice`);
    out.push({ letter, min });
  }
  if (!out.length) throw new Error('grade scale is empty');
  return out.sort((a, b) => b.min - a.min);
}

export function validateGradeScale(raw) {
  try { parseScale(raw); return []; } catch (e) { return [`grade_scale: ${e.message}`]; }
}

// The letter for a percentage, or null below the scale's lowest minimum (a scale with no
// "F=0" entry has nothing to say about 40%; that's shown as "below scale", never as its D).
export function letterFor(pct, scale) {
  if (pct === null || pct === undefined) return null;
  for (const s of scale) if (pct + 1e-9 >= s.min) return s.letter;
  return null;
}

// "B+" → its minimum on the scale; "85" or "85%" → 85.
export function parseTarget(t, scale) {
  const s = String(t ?? '').trim();
  const hit = scale.find((x) => x.letter.toLowerCase() === s.toLowerCase());
  if (hit) return { label: hit.letter, pct: hit.min };
  const n = num(s);
  if (n === null || n < 0 || n > 200) throw new Error(`Target "${s}" is not a letter on this course's scale (${scale.map((x) => x.letter).join(', ')}) or a percentage`);
  return { label: `${n}%`, pct: n };
}

// ---------- scores ----------

// "18/20" → {score 18, max 20}; "88%" or "88" → {score 88, max 100}; "105/100" is extra credit.
export function parseScore(spec, max = null) {
  const s = String(spec ?? '').trim();
  let m = s.match(/^(-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (m) {
    const out = { score: Number(m[1]), max: Number(m[2]) };
    if (!(out.max > 0) || out.score < 0) throw new Error(`Score "${s}" needs a positive maximum and a score of 0 or more`);
    return out;
  }
  m = s.match(/^(\d+(?:\.\d+)?)\s*(%?)$/);
  if (!m) throw new Error(`Score "${s}" must look like 18/20, 88% or 88`);
  const mx = num(max);
  if (m[2] || mx === null) return { score: Number(m[1]), max: 100 };
  if (!(mx > 0)) throw new Error('--max must be a positive number');
  return { score: Number(m[1]), max: mx };
}

// ---------- categories ----------

const sing = (w) => norm(w).replace(/ /g, '').replace(/zes$/, '').replace(/ies$/, 'y').replace(/s$/, '');
const GROUPS = [
  ['exam', 'midterm', 'test', 'final', 'finalexam'],
  ['quiz'],
  ['homework', 'hw', 'assignment', 'problemset', 'pset', 'worksheet'],
  ['project'],
  ['lab', 'laboratory'],
  ['participation', 'attendance'],
  ['paper', 'essay', 'writing'],
  ['presentation'],
  ['discussion', 'forum'],
].map((g) => g.map(sing));

// Words that make an item a piece of work, not a sitting: "Final Project" is not the final exam.
const WORK_RE = /\b(project|paper|presentation|essay|report)s?\b/i;
const EXAMISH = new Set(['final', 'midterm', 'exam', 'test', 'finalexam']);
// Exam words that name one particular sitting; a key built on another one is not a match.
const SPECIFIC = new Set(['midterm', 'final']);
const comps = (k) => norm(k).split(' ').map(sing).filter(Boolean);

// Which grading key an item belongs to, as { key, ambiguous }. Its own `category` if set (and
// only that); otherwise, in order: an exact (singular/plural) match of the whole name, a word
// pair, a word or the kind; a word naming a key's qualifier ("Final" → final_exam); then
// synonyms ("Midterm 2" → exams). When two keys are equally plausible it returns no key and
// lists them, so the item is reported as of unknown weight instead of guessed.
export function categoryOf(item, keys) {
  const ks = keys.map((k) => ({ k, s: sing(k), c: comps(k) }));
  const pick = (hits) => (hits.length === 1 ? { key: hits[0].k, ambiguous: [] } : hits.length > 1 ? { key: null, ambiguous: hits.map((h) => h.k) } : null);
  const name = String(item.name || item.title || '');
  const work = WORK_RE.test(name);
  let words = norm(name).split(' ').filter(Boolean);
  if (work) words = words.filter((w) => !EXAMISH.has(sing(w)));
  const kind = sing(item.kind || '');
  const kinds = kind && !(work && EXAMISH.has(kind)) ? [kind] : [];
  if (item.category) {
    const c = sing(item.category);
    const exact = ks.filter((x) => x.s === c);
    if (exact.length) return { key: exact[0].k, ambiguous: [] };
    const g = GROUPS.find((gr) => gr.includes(c));
    return (g && pick(ks.filter((x) => g.includes(x.s)))) || { key: null, ambiguous: [] };
  }
  const ws = words.map(sing).filter(Boolean);
  const pairs = ws.slice(1).map((w, i) => `${ws[i]}${w}`);
  for (const c of [ws.join(''), ...pairs, ...ws, ...kinds]) {
    const hit = ks.find((x) => x.s === c);
    if (hit) return { key: hit.k, ambiguous: [] };
  }
  for (const c of ws) {
    const r = pick(ks.filter((x) => x.c.length > 1 && x.c.slice(0, -1).includes(c)));
    if (r) return r;
  }
  // A name that says which sitting it is ("Final") outranks its generic kind ("exam").
  for (const c of [...ws, ...(ws.some((w) => SPECIFIC.has(w)) ? [] : kinds)]) {
    const g = GROUPS.find((gr) => gr.includes(c));
    if (!g) continue;
    const related = ks.filter((x) => g.includes(x.s) || x.c.some((p) => g.includes(p)));
    const fits = related.filter((x) => !x.c.some((p) => SPECIFIC.has(p) && p !== c));
    // A generic word ("Exam 2") with only keys named for particular sittings (midterms,
    // final_exam): one such key is taken, several are ambiguous. A "Final" never goes to midterms.
    const r = pick(fits.length || SPECIFIC.has(c) ? fits : related);
    if (r) return r;
  }
  return { key: null, ambiguous: [] };
}
export const matchCategory = (item, keys) => categoryOf(item, keys).key;

// ---------- reading the vault ----------

export function courseNotes(cfg) {
  return findNotes(cfg, { type: 'course' });
}

function scaleFor(course, settings) {
  if (course && course.grade_scale !== undefined && course.grade_scale !== null && course.grade_scale !== '') {
    try { return { scale: parseScale(course.grade_scale), source: 'course' }; } catch { /* fall through, warned below */ }
  }
  let scale;
  try { scale = parseScale(settings.grade_scale ?? DEFAULT_GRADE_SCALE); } catch { scale = parseScale(DEFAULT_GRADE_SCALE); }
  return { scale, source: 'settings' };
}

function itemOf(n) {
  let score = num(n.score); let max = num(n.max);
  if (score === null && typeof n.score === 'string' && n.score.includes('/')) { try { ({ score, max } = parseScore(n.score)); } catch { /* not a score */ } }
  if (max === null || !(max > 0)) max = 100;
  return {
    title: n.title, path: n.path, name: String(n.name || n.title), kind: n.kind ? String(n.kind) : '', category: n.category ? String(n.category) : '',
    score, max, pct: score === null ? null : (score / max) * 100, weight: num(n.weight),
    extra_credit: truthy(n.extra_credit), excused: truthy(n.excused), date: n.date ? String(n.date) : undefined,
  };
}

// ---------- the calculation ----------

// Mean of the best (n - drop) values, after dropping `drop` of the lowest.
function keepBest(vals, drop) {
  const sorted = [...vals].sort((a, b) => b - a);
  const keep = sorted.slice(0, Math.max(1, sorted.length - drop));
  return keep.reduce((a, b) => a + b, 0) / keep.length;
}

// One course's standing. `course` is the course note (or a bare { code }), `notes` its assessments.
export function computeStanding(course, notes, settings = {}) {
  const code = String(course.code || course.title || '');
  const { scale, source } = scaleFor(course, settings);
  const warnings = []; const assumptions = []; const unknown = [];
  if (source === 'settings' && course.grade_scale) warnings.push('The course grade_scale is not valid, so the default scale is used.');
  const parsed = notes.map(itemOf);
  const all = parsed.filter((i) => !i.excused);
  const excused = parsed.filter((i) => i.excused);
  const grading = isMap(course.grading) ? Object.entries(course.grading).map(([k, v]) => [k, num(v)]).filter(([, v]) => v !== null && v >= 0) : [];
  const counts = isMap(course.grading_counts) ? course.grading_counts : {};
  const drops = isMap(course.drop_lowest) ? course.drop_lowest : {};
  const hasWeights = grading.length > 0 || all.some((i) => i.weight !== null && !i.extra_credit);
  const base = { course: code, path: course.path, scale, scale_source: source, warnings, assumptions, unknown_weight: unknown };

  // ---- points mode: no weights anywhere ----
  if (!hasWeights) {
    const graded = all.filter((i) => i.score !== null);
    const S = graded.reduce((a, i) => a + i.score, 0);
    const M = graded.filter((i) => !i.extra_credit).reduce((a, i) => a + i.max, 0);
    const total = num(course.total_points);
    let R = null;
    if (total !== null) R = Math.max(0, total - M);
    else {
      const pending = all.filter((i) => i.score === null && !i.extra_credit);
      R = pending.reduce((a, i) => a + i.max, 0);
      if (graded.length || pending.length) assumptions.push(pending.length ? `No total_points on the course: the remaining work is the ${pending.length} ungraded item(s) on record.` : 'No total_points on the course and no ungraded items on record, so nothing is counted as remaining.');
    }
    const project = (x) => (M + R > 0 ? ((S + (x / 100) * R) / (M + R)) * 100 : null);
    const items = all.map((i) => ({ ...rowOf(i), category: undefined }));
    const current = M > 0 ? (S / M) * 100 : null;
    return finish({
      ...base, mode: graded.length || R ? 'points' : 'none', current, counted_weight: M + R > 0 ? (M / (M + R)) * 100 : 0,
      remaining_weight: M + R > 0 ? (R / (M + R)) * 100 : 0, weights_total: null,
      points: { earned: round(S), possible: round(M), remaining: round(R), total: total ?? undefined },
      categories: [], items, project, hasRemaining: R > 0,
    }, course, scale);
  }

  // ---- weighted mode ----
  const keys = grading.map(([k]) => k);
  const buckets = new Map(grading.map(([k, w]) => [k, { name: k, weight: w, items: [], explicit: 0, excused: 0 }]));
  // An excused item still takes one of its category's declared slots, so it isn't remaining work.
  for (const i of excused) { const c = keys.length ? matchCategory(i, keys) : null; if (c) buckets.get(c).excused += 1; }
  const own = []; let bonus = 0; const items = [];
  for (const i of all) {
    const found = keys.length ? categoryOf(i, keys) : { key: null, ambiguous: [] };
    const cat = found.key;
    if (i.extra_credit) {
      if (i.weight === null) { unknown.push({ title: i.title, reason: 'extra credit without a weight (% of the course grade)' }); items.push({ ...rowOf(i), category: cat }); continue; }
      if (i.pct !== null) bonus += (i.weight * i.pct) / 100;
      items.push({ ...rowOf(i), category: cat });
      continue;
    }
    if (i.weight !== null) {
      own.push({ name: i.title, weight: i.weight, items: [i], own: true, count: 1, drop: 0 });
      if (cat) buckets.get(cat).explicit += 1, buckets.get(cat).weight = Math.max(0, buckets.get(cat).weight - i.weight);
      items.push({ ...rowOf(i), category: cat });
      continue;
    }
    if (!cat) {
      unknown.push({ title: i.title, reason: found.ambiguous.length ? `could be ${found.ambiguous.join(' or ')}; set \`category\` on the note` : keys.length ? (i.category ? `category "${i.category}" is not in the course's grading` : 'no matching category in the course\'s grading') : 'no weight and the course has no grading' });
      items.push({ ...rowOf(i), category: null });
      continue;
    }
    buckets.get(cat).items.push(i);
    items.push({ ...rowOf(i), category: cat });
  }

  const list = [];
  for (const b of buckets.values()) {
    const graded = b.items.filter((i) => i.score !== null).length;
    const pendingKnown = b.items.length - graded;
    const declared = num(counts[b.name]);
    let count;
    // 4. Items with their own weight used up the whole category: nothing else is expected there.
    const allocated = b.explicit > 0 && b.weight <= 1e-9;
    if (allocated) count = b.items.length;
    else if (declared !== null && declared > 0) count = Math.max(Math.round(declared) - b.explicit - b.excused, b.items.length);
    else if (b.items.length) {
      count = b.items.length;
      if (!pendingKnown) assumptions.push(`${b.name}: ${graded} graded and no count, so no more are expected. Set grading_counts.${b.name} on the course if more are coming.`);
    } else count = 1; // nothing on record yet: the whole category is remaining work
    if (!b.items.length && declared === null && b.weight > 0) assumptions.push(`${b.name}: nothing graded yet; its ${round(b.weight)}% counts as remaining work.`);
    const drop = Math.max(0, Math.min(Math.round(num(drops[b.name]) || 0), count - 1));
    list.push({ ...b, count, drop: Math.max(0, drop), allocated: allocated || undefined });
  }
  list.push(...own);
  let total = list.reduce((a, b) => a + b.weight, 0);
  if (total < 100 - 1e-6) {
    assumptions.push(`Weights add up to ${round(total)}%; the other ${round(100 - total)}% is treated as remaining work.`);
    list.push({ name: '(unlisted)', weight: 100 - total, items: [], count: 1, drop: 0, unlisted: true });
    total = 100;
  } else if (total > 100 + 1e-6) warnings.push(`Weights add up to ${round(total)}%, so the grade is scaled to 100%.`);

  const scoresOf = (b) => b.items.filter((i) => i.score !== null).map((i) => i.pct);
  const currentAvg = (b) => { const v = scoresOf(b); return v.length ? keepBest(v, Math.min(b.drop, v.length - 1)) : null; };
  const project = (x) => {
    let sum = 0;
    for (const b of list) {
      const v = scoresOf(b);
      if (!b.count || b.weight <= 1e-9) continue;
      const fill = Array(Math.max(0, b.count - v.length)).fill(x);
      sum += b.weight * keepBest([...v, ...fill], b.drop);
    }
    return sum / total + bonus;
  };
  let wSum = 0; let aSum = 0; let counted = 0;
  for (const b of list) {
    const avg = currentAvg(b); const g = scoresOf(b).length;
    if (avg !== null) { wSum += b.weight; aSum += b.weight * avg; }
    counted += b.count ? b.weight * Math.min(1, g / b.count) : 0;
  }
  // Which graded items the current average drops (lowest first, ties by order).
  for (const b of list) {
    const v = b.items.filter((i) => i.score !== null);
    const d = Math.min(b.drop, Math.max(0, v.length - 1));
    for (const i of [...v].sort((a, c) => a.pct - c.pct).slice(0, d)) { const row = items[all.indexOf(i)]; if (row) row.dropped = true; }
  }
  const categories = list.filter((b) => !b.own).map((b) => ({
    name: b.name, weight: round(b.weight), average: round(currentAvg(b)), graded: scoresOf(b).length,
    count: b.count, remaining: Math.max(0, b.count - scoresOf(b).length), drop_lowest: b.drop || undefined, unlisted: b.unlisted || undefined, allocated: b.allocated,
  }));
  const hasRemaining = list.some((b) => b.weight > 1e-9 && b.count > scoresOf(b).length);
  return finish({
    ...base, mode: 'weighted', current: wSum > 0 ? aSum / wSum + bonus : (bonus ? bonus : null),
    counted_weight: (counted / total) * 100, remaining_weight: 100 - (counted / total) * 100, weights_total: round(list.filter((b) => !b.unlisted).reduce((a, b) => a + b.weight, 0)),
    bonus: bonus ? round(bonus) : undefined, categories, items, project, hasRemaining,
  }, course, scale);
}

const rowOf = (i) => ({ title: i.title, path: i.path, score: i.score, max: i.max, pct: round(i.pct), weight: i.weight ?? undefined, extra_credit: i.extra_credit || undefined });

// Score needed on every remaining item (same x on all) for a final of at least `pct`.
export function neededFor(st, pct) {
  if (!st.hasRemaining) {
    const final = st.project(0);
    return { needed: null, reachable: final !== null && final + 1e-9 >= pct, secured: final !== null && final + 1e-9 >= pct, final: round(final) };
  }
  const f0 = st.project(0);
  if (f0 + 1e-9 >= pct) return { needed: 0, reachable: true, secured: true };
  const HI = 1000;
  if (st.project(HI) + 1e-9 < pct) return { needed: null, reachable: false, secured: false };
  let lo = 0; let hi = HI;
  for (let k = 0; k < 60; k++) { const mid = (lo + hi) / 2; if (st.project(mid) + 1e-9 >= pct) hi = mid; else lo = mid; }
  const needed = Math.ceil(hi * 10 - 1e-6) / 10;
  return { needed, reachable: needed <= 100, secured: false };
}

function finish(st, course, scale) {
  const current = round(st.current);
  const letter = letterFor(current, scale);
  const out = {
    course: st.course, path: st.path, mode: st.mode, current, letter,
    counted_weight: round(st.counted_weight, 1), remaining_weight: round(Math.max(0, st.remaining_weight), 1), weights_total: st.weights_total,
    range: st.hasRemaining ? { min: round(st.project(0)), max: round(st.project(100)), min_letter: letterFor(round(st.project(0)), scale), max_letter: letterFor(round(st.project(100)), scale) } : undefined,
    points: st.points, bonus: st.bonus,
    categories: st.categories, items: st.items, unknown_weight: st.unknown_weight, assumptions: st.assumptions, warnings: st.warnings,
    scale: st.scale.map((s) => `${s.letter}=${s.min}`), scale_source: st.scale_source,
  };
  Object.defineProperty(out, 'project', { value: st.project, enumerable: false });
  Object.defineProperty(out, 'hasRemaining', { value: st.hasRemaining, enumerable: false });
  Object.defineProperty(out, 'scaleList', { value: scale, enumerable: false });
  if (current !== null && letter === null) out.below_scale = true;
  if (current !== null && st.hasRemaining) {
    const idx = letter === null ? scale.length : scale.findIndex((s) => s.letter === letter);
    const up = idx > 0 ? scale[idx - 1] : null;
    if (up) out.next_letter = { letter: up.letter, min: up.min, ...neededFor(out, up.min) };
    const cur = scale[idx];
    if (cur && cur.min > 0) out.keep_letter = { letter: cur.letter, min: cur.min, ...neededFor(out, cur.min) };
  }
  const goal = course.grade_goal ?? course.goal;
  if (goal !== undefined && goal !== null && goal !== '') {
    try {
      const t = parseTarget(goal, scale);
      out.goal = { target: t.label, pct: t.pct, ...neededFor(out, t.pct) };
    } catch { st.warnings.push(`grade_goal "${goal}" is not a letter on the scale or a percentage.`); }
  }
  return out;
}

// What-if: the needed score for one target, or for every letter on the scale.
export function whatIf(st, target = null) {
  const base = { course: st.course, current: st.current, letter: st.letter, remaining_weight: st.remaining_weight, range: st.range };
  if (!st.hasRemaining) base.note = 'No remaining work on record: the grade is final unless more items are added.';
  if (st.mode === 'points' && st.points && !st.points.total && !st.points.remaining) base.note = 'Remaining work is unknown: set total_points on the course note, or record the upcoming items.';
  if (target !== null && target !== undefined && target !== true) {
    const t = parseTarget(target, st.scaleList);
    return { ...base, target: t.label, target_pct: t.pct, ...neededFor(st, t.pct), assumptions: st.assumptions, unknown_weight: st.unknown_weight };
  }
  return { ...base, targets: st.scaleList.filter((s) => s.min > 0).map((s) => ({ letter: s.letter, min: s.min, ...neededFor(st, s.min) })), assumptions: st.assumptions, unknown_weight: st.unknown_weight };
}

// ---------- vault-level helpers for `sec study grade|grades|whatif` and the Study tab ----------

function assessmentsFor(cfg, key) {
  return findNotes(cfg, { type: 'assessment' }).filter((n) => courseKey(n.course) === key);
}

// Every course with a course note, plus any course that only has graded assessments.
export function allStandings(cfg) {
  const s = cfg.settings || {};
  const courses = courseNotes(cfg);
  const assessments = findNotes(cfg, { type: 'assessment' });
  const keys = new Map(courses.map((c) => [courseKey(c.code || c.title), c]));
  for (const a of assessments) {
    const k = courseKey(a.course);
    if (k && !keys.has(k) && num(a.score) !== null) keys.set(k, { code: String(a.course) });
  }
  return [...keys.entries()].map(([k, c]) => computeStanding(c, assessments.filter((a) => courseKey(a.course) === k), s));
}

export function standingFor(cfg, ref) {
  const k = courseKey(ref);
  const c = courseNotes(cfg).find((n) => courseKey(n.code || n.title) === k);
  const notes = assessmentsFor(cfg, k);
  if (!c && !notes.length) throw new Error(`No course "${ref}". See \`sec study courses\`.`);
  return computeStanding(c || { code: notes[0].course }, notes, cfg.settings || {});
}

// Finds the assessment a grade is for: by title ("CS101 Midterm"), path, or name within a course.
export function findGradeTarget(cfg, ref, courseCode = null) {
  const clean = String(ref || '').replace(/^\[\[|\]\]$/g, '').replace(/\.md$/, '');
  const r = norm(clean.split('/').pop());
  const all = findNotes(cfg, { type: 'assessment' });
  const k = courseCode ? courseKey(courseCode) : null;
  const pool = k ? all.filter((n) => courseKey(n.course) === k) : all;
  return pool.find((n) => norm(n.title) === r)
    || pool.find((n) => norm(n.path) === norm(clean))
    || (k ? pool.find((n) => norm(`${n.course} ${n.name || ''}`) === r || norm(n.name) === norm(r.replace(norm(courseCode), ''))) : null)
    || (() => { const hits = pool.filter((n) => norm(n.name) === r); return hits.length === 1 ? hits[0] : null; })();
}

// Work words first: "Final Project" and "Midterm Paper" are not exams.
const KINDS = [[/\bquiz/i, 'quiz'], [/\bproject/i, 'project'], [/\b(paper|essay|report|presentation)s?\b/i, 'assignment'], [/\b(exam|midterm|final|test)s?\b/i, 'exam'], [/\blab\b/i, 'lab']];
export const kindFromName = (name) => (KINDS.find(([re]) => re.test(name)) || [null, 'assignment'])[1];

// Records a grade on an assessment note (edited in place), creating the note when the item
// isn't on record yet (homework, labs…) and a course is known.
// `spec` is "18/20", "88%" or "88"; a bare number keeps the note's own `max` (or --max).
export function recordGrade(cfg, { ref, course = null, name = null, spec, max = null, category, weight, extraCredit, kind, dryRun = false }) {
  let note = findGradeTarget(cfg, ref, course);
  let created = false;
  const { score, max: mx } = parseScore(spec, max ?? (note && num(note.max) > 0 ? note.max : null));
  const fields = { score, max: mx };
  if (category !== undefined) fields.category = category;
  if (weight !== undefined) fields.weight = weight;
  if (extraCredit !== undefined) fields.extra_credit = extraCredit;
  if (!note) {
    if (!course) throw new Error(`No assessment "${ref}". Give the course too: \`sec study grade <course> "<item>" 18/20\` (or --course CODE).`);
    const title = `${course} ${name}`.trim();
    const newFields = { course, kind: kind || kindFromName(name), name, date: '', source: 'grade', ...fields };
    if (!dryRun) {
      const f = createNote(cfg, { type: 'assessment', title, fields: newFields, body: `# ${title}\n\nRecorded with \`sec study grade\`.\n` });
      note = { path: path.relative(cfg.vault, f), title: path.basename(f, '.md'), ...newFields };
    } else note = { path: null, title, ...newFields };
    created = true;
  } else {
    if (kind) fields.kind = kind;
    if (!dryRun) setFields(cfg, note.path, fields);
  }
  const k = courseKey(note.course || course);
  let standing = null;
  if (!dryRun && k) {
    try {
      const st = standingFor(cfg, note.course || course);
      standing = { current: st.current, letter: st.letter, counted_weight: st.counted_weight, remaining_weight: st.remaining_weight };
    } catch { /* course unknown: fine */ }
  }
  return { path: note.path, title: note.title, course: note.course || course, created, pct: round((score / mx) * 100), ...fields, standing, dry_run: dryRun || undefined };
}

// The compact per-course view for GET /api/study (Study tab) and the briefing.
export function gradesSummary(cfg) {
  let rows = [];
  try { rows = allStandings(cfg); } catch { return []; }
  return rows.filter((r) => r.mode !== 'none' || r.categories.length).map((r) => ({
    course: r.course, path: r.path, mode: r.mode, current: r.current, letter: r.letter, below_scale: r.below_scale,
    counted_weight: r.counted_weight, remaining_weight: r.remaining_weight, range: r.range,
    next_letter: r.next_letter, keep_letter: r.keep_letter, goal: r.goal,
    categories: r.categories.map(({ name, weight, average, graded, remaining }) => ({ name, weight, average, graded, remaining })),
    unknown_weight: r.unknown_weight.length, assumptions: r.assumptions.length,
  }));
}

// Grade alerts for the briefing: a goal now out of reach, or one that needs better than the
// current average on what's left.
export function gradeAlerts(summary) {
  return summary.filter((g) => g.goal && !g.goal.secured && (!g.goal.reachable || (g.goal.needed !== null && g.current !== null && g.goal.needed > g.current)))
    .map((g) => ({ course: g.course, current: g.current, letter: g.letter, goal: g.goal.target, needed: g.goal.needed, reachable: g.goal.reachable }));
}
