// Optional engram integration (#29). engram is a separate local study app (narrated lessons,
// spaced repetition, practice exams). Most users don't have it, so everything here fails
// closed: not found, unreadable or unreachable → null / nothing, never an exception.
//
// Strictly read-only toward engram: this module never runs engram's CLI and never writes its
// files or database. It reads
//   - the discovery file ($ENGRAM_CONFIG or ~/.engram.json): {home, url, data}
//   - <data>/plans/<id>.json and <data>/exams/<id>.json (exam files hold answers: only the id,
//     title, course, minutes and plan_id are ever copied out)
//   - live numbers (reviews due, accuracy, practice-exam scores) from engram's local HTTP API
//     while the app runs, else from <data>/engram.db opened read-only with node:sqlite when this
//     Node has it (22+), else none.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findNotes } from './vault.mjs';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const DEFAULT_URL = 'http://127.0.0.1:8765';
export const API_TIMEOUT_MS = 1500;

const key = (code) => String(code || '').replace(/[\s-]/g, '').toUpperCase();
const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const squash = (t) => norm(t).replace(/ /g, '');
const unlink = (v) => String(v || '').replace(/^\[\[|\]\]$/g, '');
const expand = (p) => (String(p).startsWith('~') ? path.join(os.homedir(), String(p).slice(1)) : String(p));
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const OFF = new Set(['off', 'none', 'false', 'no', 'disabled']);

// Only a plain http URL on this machine: the deep links end up in calendar events and on the
// dashboard, and the API is only ever asked on loopback.
export function localUrl(u) {
  try {
    const x = new URL(String(u));
    if (x.protocol !== 'http:' || !LOCAL_HOSTS.has(x.hostname) || x.username || x.password) return null;
    return x.origin;
  } catch { return null; }
}

// A home is an engram install only if it's a directory with engram.sh in it.
const validHome = (h) => !!h && isDir(h) && isFile(path.join(h, 'engram.sh'));

// → { home, data, url } or null. `engram_home`: '' = auto, a path = that install, `off` = never.
export function detectEngram(settings = {}, { env = process.env } = {}) {
  try {
    const setting = String(settings.engram_home ?? '').trim();
    if (OFF.has(setting.toLowerCase())) return null;
    const cfgPath = env.ENGRAM_CONFIG ? expand(env.ENGRAM_CONFIG) : path.join(os.homedir(), '.engram.json');
    const disc = readJson(cfgPath);
    const d = disc && typeof disc === 'object' && !Array.isArray(disc) ? disc : {};
    let home;
    if (setting) home = path.resolve(expand(setting));
    else if (typeof d.home === 'string' && d.home) home = path.resolve(expand(d.home));
    else return null;
    if (!validHome(home)) return null;
    // The discovery file's data dir and URL apply when it describes this same install.
    const same = typeof d.home === 'string' && d.home && path.resolve(expand(d.home)) === home;
    const data = same && typeof d.data === 'string' && d.data ? path.resolve(expand(d.data)) : path.join(home, 'data');
    if (!isDir(data)) return null;
    const url = same && d.url !== undefined ? localUrl(d.url) : DEFAULT_URL;
    return { home, data, url };
  } catch { return null; }
}

// ---------- files ----------

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function readPlans(eg) {
  const dir = path.join(eg.data, 'plans');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const f of files.sort()) {
    const p = readJson(path.join(dir, f));
    if (!p || typeof p !== 'object' || !ID.test(str(p.id))) continue;
    const exam = p.exam && typeof p.exam === 'object' ? { title: str(p.exam.title), date: str(p.exam.date), format: str(p.exam.format), materials: str(p.exam.materials) } : null;
    const sessions = (Array.isArray(p.sessions) ? p.sessions : []).filter((x) => x && typeof x === 'object' && ID.test(str(x.id)))
      .map((x) => ({ id: str(x.id), phase: str(x.phase), title: str(x.title), start: str(x.start), minutes: num(x.minutes) ?? 0, exam_id: ID.test(str(x.exam_id)) ? str(x.exam_id) : '', calendar_uid: str(x.calendar_uid) }));
    out.push({ id: str(p.id), title: str(p.title), course: str(p.course), kind: str(p.kind) || 'exam', exam, sessions });
  }
  return out;
}

// Never the sections: they hold the answers.
export function readExam(eg, id) {
  if (!ID.test(str(id))) return null;
  const e = readJson(path.join(eg.data, 'exams', `${id}.json`));
  if (!e || typeof e !== 'object') return null;
  return { id: str(id), title: str(e.title), course: str(e.course), minutes: num(e.minutes), plan_id: str(e.plan_id) };
}

function examsOf(eg, plan) {
  const ids = new Set(plan.sessions.map((x) => x.exam_id).filter(Boolean));
  try {
    for (const f of fs.readdirSync(path.join(eg.data, 'exams'))) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -5);
      if (ids.has(id) || !ID.test(id)) continue;
      const e = readExam(eg, id);
      if (e && e.plan_id === plan.id) ids.add(id);
    }
  } catch { /* no exams folder */ }
  return [...ids].map((id) => readExam(eg, id) || { id, title: '', course: plan.course, minutes: null, plan_id: plan.id });
}

// ---------- live numbers ----------

async function getJson(base, p, timeoutMs) {
  const r = await fetch(base + p, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error', headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

const attemptRows = (rows) => (Array.isArray(rows) ? rows : [])
  .map((a) => ({ score: num(a && a.score), total: num(a && a.total), submitted: str(a && a.submitted) }))
  .filter((a) => a.score !== null && a.total);

// → { reviews_due, plans: Map(id → {due, accuracy, done}), attempts: Map(examId → rows) }
async function fromApi(url, examIds, timeoutMs) {
  const [lessons, plans] = await Promise.all([getJson(url, '/api/lessons', timeoutMs), getJson(url, '/api/plans', timeoutMs)]);
  if (!Array.isArray(lessons) || !Array.isArray(plans)) throw new Error('unexpected reply');
  const reviews_due = lessons.reduce((n, l) => n + (num(l && l.srs && l.srs.due) || 0), 0);
  const stats = new Map();
  for (const p of plans) {
    if (!p || !ID.test(str(p.id))) continue;
    const c = p.cards && typeof p.cards === 'object' ? p.cards : {};
    stats.set(str(p.id), { due: num(c.due) ?? 0, accuracy: num(c.accuracy), done: num(p.done) });
  }
  const attempts = new Map();
  await Promise.all(examIds.slice(0, 30).map(async (id) => {
    try { attempts.set(id, attemptRows(await getJson(url, `/api/exams/${encodeURIComponent(id)}/attempts`, timeoutMs))); } catch { /* skip */ }
  }));
  return { reviews_due, plans: stats, attempts };
}

let sqliteMod;
async function loadSqlite() {
  if (sqliteMod !== undefined) return sqliteMod;
  const orig = process.emitWarning;
  process.emitWarning = function (w, ...rest) { if (/sqlite/i.test(String(w && w.message ? w.message : w))) return; return orig.call(process, w, ...rest); };
  try { sqliteMod = await import('node:sqlite'); } catch { sqliteMod = null; } finally { process.emitWarning = orig; }
  return sqliteMod;
}

async function fromDb(eg, examIds, now) {
  const file = path.join(eg.data, 'engram.db');
  if (!isFile(file)) return null;
  const mod = await loadSqlite();
  if (!mod || !mod.DatabaseSync) return null;
  let db;
  try {
    db = new mod.DatabaseSync(file, { readOnly: true });
    const isDue = (d) => { const t = Date.parse(str(d)); return Number.isFinite(t) && t <= now; };
    const cards = db.prepare('SELECT plan_id, due FROM cards').all();
    const stats = new Map();
    const row = (id) => stats.get(id) || stats.set(id, { due: 0, accuracy: null, done: 0 }).get(id);
    let reviews_due = 0;
    for (const c of cards) {
      const due = isDue(c.due);
      if (due) reviews_due++;
      if (c.plan_id && due) row(str(c.plan_id)).due++;
    }
    for (const r of db.prepare('SELECT c.plan_id AS plan_id, AVG(r.grade >= 2) AS acc FROM reviews r JOIN cards c ON c.id = r.card_id WHERE c.plan_id IS NOT NULL GROUP BY c.plan_id').all()) {
      if (r.acc !== null && r.acc !== undefined) row(str(r.plan_id)).accuracy = Math.round(Number(r.acc) * 1000) / 1000;
    }
    for (const r of db.prepare('SELECT plan_id, COUNT(*) AS n FROM sessions_done GROUP BY plan_id').all()) row(str(r.plan_id)).done = Number(r.n);
    const attempts = new Map();
    const q = db.prepare('SELECT score, total, submitted FROM exam_attempts WHERE exam_id = ? ORDER BY submitted DESC');
    for (const id of examIds) attempts.set(id, attemptRows(q.all(id)));
    return { reviews_due, plans: stats, attempts };
  } catch { return null; } finally { try { db && db.close(); } catch { /* ignore */ } }
}

// API first, then the database, then nothing.
export async function liveStats(eg, examIds = [], { now = Date.now(), timeoutMs = API_TIMEOUT_MS } = {}) {
  if (eg.url) {
    try { return { live: 'api', ...(await fromApi(eg.url, examIds, timeoutMs)) }; } catch { /* app not running */ }
  }
  const db = await fromDb(eg, examIds, now);
  return db ? { live: 'db', ...db } : { live: null, reviews_due: undefined, plans: new Map(), attempts: new Map() };
}

// ---------- links and matching ----------

export const sessionLink = (eg, planId, sid) => (eg.url && ID.test(planId) && ID.test(sid) ? `${eg.url}/#/session/${planId}/${sid}` : undefined);
export const planLink = (eg, planId) => (eg.url && ID.test(planId) ? `${eg.url}/#/plan/${planId}` : undefined);
export const examLink = (eg, id, results = false) => (eg.url && ID.test(id) ? `${eg.url}/#/exam/${id}${results ? '/results' : ''}` : undefined);
// A link stored in the vault is used only if it points at this engram.
export const ownLink = (eg, u) => (eg.url && typeof u === 'string' && u.startsWith(`${eg.url}/#/`) && !/[\s"'<>]/.test(u) ? u : undefined);

// The engram plan for an assessment note: by the study-plan note's engram_plan, else by
// course (any case, spaces ignored) and the exam's title or date.
export function matchPlan(plans, assessment, engramPlanId = '') {
  if (engramPlanId) return plans.find((p) => p.id === engramPlanId) || null;
  if (!assessment) return null;
  const k = key(assessment.course);
  if (!k) return null;
  const bare = (t) => squash(t).replace(k.toLowerCase(), '');
  const titles = new Set([bare(assessment.name), bare(assessment.title)].filter(Boolean));
  const day = String(assessment.date || '').slice(0, 10);
  const hits = plans.filter((p) => key(p.course) === k && p.exam).filter((p) => {
    const t = [bare(p.exam.title), bare(p.title)].filter(Boolean);
    return t.some((x) => titles.has(x)) || (day && String(p.exam.date || '').slice(0, 10) === day);
  });
  // a title match beats a date-only match (two exams of one course on one day are rare, but)
  return hits.find((p) => titles.has(bare(p.exam.title)) || titles.has(bare(p.title))) || hits[0] || null;
}

// Secretary sessions ↔ engram sessions by phase and order within the phase.
export function mapSessions(ours, theirs) {
  const byPhase = new Map();
  for (const x of [...theirs].sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')))) {
    (byPhase.get(x.phase) || byPhase.set(x.phase, []).get(x.phase)).push(x);
  }
  const seen = new Map();
  return ours.map((x) => {
    const n = seen.get(x.phase) || 0; seen.set(x.phase, n + 1);
    return (byPhase.get(x.phase) || [])[n] || null;
  });
}

export const withLink = (description, link) => (link && !String(description || '').includes(link) ? `${String(description || '').trim()} Open in engram: ${link}`.trim() : String(description || ''));

// ---------- studyData / status ----------

const pct = (a) => Math.round((a.score / a.total) * 1000) / 1000;

function practiceOf(eg, plan, live) {
  return examsOf(eg, plan).map((e) => {
    const rows = live.attempts.get(e.id) || [];
    const sorted = [...rows].sort((a, b) => b.submitted.localeCompare(a.submitted));
    return {
      id: e.id, title: e.title || 'Practice exam', url: examLink(eg, e.id, sorted.length > 0),
      attempts: rows.length, last: sorted.length ? pct(sorted[0]) : undefined, best: rows.length ? Math.max(...rows.map(pct)) : undefined,
      last_at: sorted.length ? sorted[0].submitted || undefined : undefined,
    };
  });
}

// Everything engram knows, shaped for `sec study engram status` and the Study tab.
export async function engramOverview(eg, { now = Date.now(), timeoutMs } = {}) {
  const plans = readPlans(eg);
  const examIds = [...new Set(plans.flatMap((p) => examsOf(eg, p).map((e) => e.id)))];
  const live = await liveStats(eg, examIds, { now, timeoutMs });
  const view = plans.map((p) => {
    const st = live.plans.get(p.id);
    return {
      id: p.id, title: p.title, course: p.course, kind: p.kind,
      exam: p.exam ? { title: p.exam.title, date: p.exam.date || undefined } : undefined,
      url: planLink(eg, p.id), sessions: p.sessions.length,
      reviews_due: st ? st.due : undefined, accuracy: st ? st.accuracy ?? undefined : undefined, done: st ? st.done ?? undefined : undefined,
      practice: practiceOf(eg, p, live),
    };
  });
  return { plans, view, live };
}

// Adds the engram parts to a studyData() result in place. Not detected → nothing is added.
export async function attachEngram(cfg, d, { now = Date.now(), timeoutMs } = {}) {
  const eg = detectEngram(cfg.settings);
  if (!eg) return d;
  let ov;
  try { ov = await engramOverview(eg, { now, timeoutMs }); } catch { return d; }
  const { plans, view, live } = ov;
  const assessments = findNotes(cfg, { type: 'assessment' });
  const planNotes = findNotes(cfg, { type: 'study-plan' });
  const noteFor = (title) => planNotes.find((p) => unlink(p.assessment) === title);

  d.engram = {
    url: eg.url || undefined, review_url: eg.url ? `${eg.url}/#/review` : undefined, live: live.live,
    reviews_due: typeof live.reviews_due === 'number' ? live.reviews_due : undefined,
    plans: view.map((v) => ({ ...v, practice: v.practice.map(({ id, ...rest }) => rest), assessment: undefined })),
  };

  const examView = (p) => {
    const v = view.find((x) => x.id === p.id);
    return { plan: p.id, url: v.url, reviews_due: v.reviews_due, accuracy: v.accuracy, practice: v.practice.map(({ id, ...rest }) => rest) };
  };
  for (const e of d.exams || []) {
    const a = assessments.find((n) => n.path === e.path) || { course: e.course, name: e.name, title: e.title, date: e.date };
    const pn = noteFor(e.title);
    const p = matchPlan(plans, a, pn && pn.engram_plan ? String(pn.engram_plan) : '');
    if (!p) continue;
    e.engram = examView(p);
    const row = d.engram.plans.find((x) => x.id === p.id);
    if (row) row.assessment = e.title;
  }
  for (const c of d.courses || []) {
    const mine = view.filter((v) => key(v.course) === key(c.code));
    if (!mine.length) continue;
    const due = mine.map((v) => v.reviews_due).filter((n) => typeof n === 'number');
    c.engram = { reviews_due: due.length ? due.reduce((x, y) => x + y, 0) : undefined, practice: mine.flatMap((v) => v.practice.map(({ id, ...rest }) => rest)) };
  }

  // Session deep links: the one stored on the plan note, else mapped by phase and order.
  const urls = new Map(); // `${plan_path}|${id}` → url
  for (const pv of d.plans || []) {
    const note = planNotes.find((n) => n.path === pv.path);
    if (!note) continue;
    const a = assessments.find((n) => n.title === pv.assessment);
    const ep = matchPlan(plans, a, note.engram_plan ? String(note.engram_plan) : '');
    const raw = Array.isArray(note.sessions) ? note.sessions.filter((x) => x && typeof x === 'object') : [];
    const mapped = ep ? mapSessions(raw.map((x) => ({ phase: String(x.phase || '') })), ep.sessions) : [];
    raw.forEach((x, i) => {
      const u = ownLink(eg, x.url) || (ep && mapped[i] ? sessionLink(eg, ep.id, mapped[i].id) : undefined);
      if (u) urls.set(`${pv.path}|${String(x.id || '')}`, u);
    });
    for (const x of pv.sessions) { const u = urls.get(`${pv.path}|${x.id}`); if (u) x.url = u; }
  }
  const tag = (x) => { const u = x && urls.get(`${x.plan_path}|${x.id}`); if (u) x.url = u; };
  tag(d.next_session);
  (d.sessions_today || []).forEach(tag);
  return d;
}

// ---------- booking: which engram plan an assessment's sessions link to ----------

// → { eg, plan } or null. An explicit id (flag, or the plan note's engram_plan) that can't be
// found is an error; an automatic match that finds nothing is just no links.
export function resolveEngramPlan(cfg, assessment, { id = '', planNote = null } = {}) {
  const want = String(id || (planNote && planNote.engram_plan) || '').trim();
  const eg = detectEngram(cfg.settings);
  if (!eg) {
    if (id) throw new Error('engram isn\'t detected on this computer (see `sec study engram status`), so there is no plan to link.');
    return null;
  }
  if (want && !ID.test(want)) throw new Error(`"${want}" is not an engram plan id`);
  const plan = matchPlan(readPlans(eg), assessment, want);
  if (want && !plan) throw new Error(`No engram plan "${want}". See \`sec study engram status\` for the plan ids.`);
  return plan ? { eg, plan } : null;
}
