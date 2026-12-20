// Savings goals (#71), kept in the budget note (`type: budget`) next to the `limit_*` keys.
//
// The structured form is a `goals:` list in the note's frontmatter:
//
//   goals:
//     - name: Emergency fund
//       target: 1000
//       saved: 250
//       due: 2027-06-30
//       priority: 1
//       note: Three months of rent first
//     - name: Summer trip
//       target: 900
//       payments: ["Deposit 2027-03-01 300", "Balance 2027-05-15 600"]
//
// Each payment is one line, "<label> <YYYY-MM-DD> [amount]", because the note's frontmatter
// parser models one level of nesting (a list of maps whose values may be inline lists).
// Older notes keep goals as flat `goal_<slug>` keys with suffixes; legacyGoals() reads those
// without edits and `sec goals migrate` rewrites them into `goals:` once (backup first).

import fs from 'node:fs';
import { findNotes, setFields, appendToNote, resolveNotePath } from './vault.mjs';
import { parseEntries, splitNote } from './yaml.mjs';
import { backup } from './calendar.mjs';
import { todayIn, daysBetween, addDays } from './tz.mjs';

export const GOAL_FIELDS = ['name', 'target', 'saved', 'start', 'due', 'payments', 'priority', 'status', 'note'];
export const GOAL_STATUSES = ['active', 'planned', 'paused', 'done'];
const SUFFIXES = ['due', 'start', 'target', 'latest', 'note', 'spec', 'status', 'priority'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const r2 = (x) => Math.round(x * 100) / 100;
const dateOf = (v) => { const d = v === null || v === undefined ? '' : String(v).slice(0, 10); return DATE.test(d) ? d : null; };
// "1,000", "$1,400", 1000 → a number; anything else (text, no amount decided yet) → null.
export function amountOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v === null || v === undefined) return null;
  const m = String(v).trim().match(/^[^\d-]{0,3}(-?\d[\d,]*(?:\.\d+)?)\s*$/);
  return m ? Number(m[1].replace(/,/g, '')) : null;
}
const humanize = (slug) => { const t = slug.replace(/_/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
export const goalKey = (name) => String(name || '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');

// ---------- reading ----------

// "Deposit 2027-03-01 300" (or an object, should the parser ever give one) → {label, due, amount}.
export function parsePayment(p) {
  if (p && typeof p === 'object') return { label: String(p.label ?? '').trim(), due: dateOf(p.due), amount: amountOf(p.amount) };
  const m = String(p ?? '').trim().match(/^(.*?)\s*(\d{4}-\d{2}-\d{2})(?:\s+(.+))?$/);
  if (!m) return null;
  return { label: m[1].replace(/[:,-]\s*$/, '').trim(), due: m[2], amount: m[3] ? amountOf(m[3]) : null };
}
export const formatPayment = (p) => [p.label, p.due, p.amount ?? ''].filter((x) => x !== '' && x !== null && x !== undefined).join(' ');

function normalize(g, order) {
  const payments = (Array.isArray(g.payments) ? g.payments : g.payments ? [g.payments] : []).map(parsePayment).filter(Boolean)
    .sort((a, b) => String(a.due).localeCompare(String(b.due)));
  const status = GOAL_STATUSES.includes(String(g.status || '').toLowerCase()) ? String(g.status).toLowerCase() : 'active';
  return {
    name: String(g.name ?? '').trim(), target: amountOf(g.target), saved: amountOf(g.saved) ?? 0,
    start: dateOf(g.start), due: dateOf(g.due), payments, status,
    priority: Number.isInteger(Number(g.priority)) && g.priority !== null && g.priority !== '' ? Number(g.priority) : null,
    note: g.note === null || g.note === undefined ? '' : String(g.note),
    ...(g.spec ? { spec: String(g.spec) } : {}), ...(g.latest ? { latest: dateOf(g.latest) } : {}), order,
  };
}

// Legacy `goal_*` keys → goals. A key `goal_X` that holds a target anchors every `goal_X_<suffix>`
// and `goal_X_<term>_due` key, so slugs with underscores parse: `goal_new_bike_due` belongs to
// `goal_new_bike` when that key exists, the longest matching anchor winning.
export function legacyGoals(budget) {
  const keys = Object.keys(budget).filter((k) => k.startsWith('goal_') && k !== 'goal_priority_order');
  const subOf = (k, anchors) => {
    let best = null;
    for (const a of anchors) {
      if (a === k || !k.startsWith(`${a}_`)) continue;
      const rest = k.slice(a.length + 1);
      const last = rest.split('_').pop();
      if (SUFFIXES.includes(last) && (!best || a.length > best.length)) best = a;
    }
    return best;
  };
  // Anchors: keys that aren't a suffix key of another key. A suffix key with no anchor
  // (`goal_trip_due` alone) still makes a goal, named from what's left.
  let anchors = keys.filter((k) => !subOf(k, keys));
  const orphans = anchors.filter((k) => SUFFIXES.includes(k.split('_').pop()) && k.split('_').length > 2);
  anchors = anchors.filter((k) => !orphans.includes(k));
  for (const o of orphans) { const a = o.split('_').slice(0, -1).join('_'); if (!anchors.includes(a)) anchors.push(a); }
  const goals = new Map(anchors.map((a) => [a, { name: humanize(a.slice(5)), payments: [] }]));
  for (const a of anchors) {
    const g = goals.get(a);
    if (a in budget) {
      const v = budget[a];
      g.target = amountOf(v);
      if (g.target === null && v !== null && v !== '') g.note = String(v); // text, no amount decided yet
    }
  }
  for (const k of keys) {
    const a = anchors.includes(k) ? null : subOf(k, anchors) || k.split('_').slice(0, -1).join('_');
    if (!a || !goals.has(a)) continue;
    const g = goals.get(a); const rest = k.slice(a.length + 1); const parts = rest.split('_');
    const suffix = parts.pop(); const term = parts.join('_');
    const v = budget[k];
    if (term) { if (suffix === 'due') g.payments.push({ label: humanize(term), due: dateOf(v), amount: null }); continue; }
    if (suffix === 'due' || suffix === 'start' || suffix === 'latest') g[suffix] = dateOf(v);
    else if (suffix === 'target') { if (dateOf(v)) g.target_date = dateOf(v); else if (amountOf(v) !== null) g.target = amountOf(v); }
    else if (suffix === 'note') g.note = [g.note, v].filter(Boolean).join(' · ');
    else g[suffix] = v;
  }
  for (const g of goals.values()) if (!g.due) g.due = g.target_date || g.latest || null;
  // goal_priority_order: "emergency_fund, new_laptop" (slugs or names, in order).
  const order = (Array.isArray(budget.goal_priority_order) ? budget.goal_priority_order : String(budget.goal_priority_order || '').split(','))
    .map((x) => goalKey(String(x).replace(/^goal_/, ''))).filter(Boolean);
  const list = [...goals.values()];
  list.forEach((g) => { const i = order.indexOf(goalKey(g.name)); if (g.priority === undefined && i >= 0) g.priority = i + 1; });
  return { goals: list, keys };
}

// The budget note's goals: `goals:` when present (it wins; leftover legacy keys are a warning),
// else the legacy keys. A `goals:` the parser couldn't read is a warning too, never a crash.
export function readGoals(budget, budgetText = '') {
  const warnings = [];
  const legacy = legacyGoals(budget);
  let raw; let source;
  if (Array.isArray(budget.goals)) {
    raw = budget.goals.filter((g) => g && typeof g === 'object'); source = 'goals';
    if (legacy.keys.length) warnings.push(`The budget note has a goals list and old goal_* keys (${legacy.keys.join(', ')}); the list wins. Run \`sec goals migrate --dry-run\`, then remove the old keys.`);
  } else {
    if ('goals' in budget && budgetText && /^goals:\s*$/m.test(splitNote(budgetText).frontmatter)) {
      warnings.push('The goals list in the budget note could not be read. Each goal is "- name: …" with its fields under it, and payments go on one line each, like payments: ["Deposit 2027-03-01 300"].');
    }
    raw = legacy.goals; source = legacy.keys.length ? 'legacy' : 'none';
  }
  const goals = raw.map((g, i) => normalize(g, i)).filter((g) => g.name);
  goals.sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity) || a.order - b.order);
  return { goals, source, warnings, legacy_keys: legacy.keys };
}

// ---------- figures ----------

// Days of saving before a pace is worked out (about a month).
const MIN_PACE_DAYS = 28;

// Whole months to plan for: a part month counts as one, at least one.
const monthsUntil = (from, to) => Math.max(1, Math.ceil(daysBetween(from, to) / 30.44));

// One goal with its numbers and state, for `sec expenses summary`, the dashboard and briefings.
// `contributions`: savings expense notes for this goal ({date, amount}); `history`: dated
// contributions from the note body. The pace (saved per month) comes from the start date when
// there is one, else from the contributions of the last 90 days, over the months they span;
// with under about a month of either it's unknown and the goal counts as on track.
export function goalView(g, today, { contributions = [], history = [] } = {}) {
  const extra = r2(contributions.reduce((t, c) => t + (c.amount || 0), 0));
  const saved = r2((g.saved || 0) + extra);
  const nextPayment = g.payments.find((p) => p.due && p.due >= today) || null;
  const due = g.due || (g.payments.length ? g.payments[g.payments.length - 1].due : null);
  const base = { name: g.name, target: g.target, saved, priority: g.priority, status: g.status, due, start: g.start, note: g.note || undefined, payments: g.payments.length ? g.payments : undefined, next_payment: nextPayment };
  if (g.target === null) return { ...base, remaining: null, monthly_needed: null, pace: null, state: 'no_target' };
  const remaining = r2(Math.max(0, g.target - saved));
  if (remaining <= 0 || g.status === 'done') return { ...base, remaining, monthly_needed: 0, pace: null, state: 'reached' };
  if (due && due < today) return { ...base, remaining, monthly_needed: remaining, pace: null, state: 'past_due' };
  const monthly = due ? Math.ceil(remaining / monthsUntil(today, due)) : null;
  // Pace over the time it actually covers, and only once there's about a month of it: one
  // deposit on day one says nothing about a monthly rate yet.
  let pace = null;
  const monthsSince = (from) => daysBetween(from, today) / 30.44;
  if (g.start && g.start < today) {
    if (daysBetween(g.start, today) >= MIN_PACE_DAYS) pace = r2(saved / monthsSince(g.start));
  } else {
    const since = addDays(today, -90);
    const recent = [...history, ...contributions].filter((c) => c.date && c.date >= since && c.date <= today);
    const first = recent.map((c) => c.date).sort()[0];
    if (first && daysBetween(first, today) >= MIN_PACE_DAYS) pace = r2(recent.reduce((t, c) => t + (c.amount || 0), 0) / Math.max(1, monthsSince(first)));
  }
  const behind = monthly !== null && pace !== null && pace < monthly;
  return { ...base, remaining, monthly_needed: monthly, pace, state: behind ? 'behind' : 'on_track' };
}

// "- 2026-12-20: Emergency fund +50 (saved 300)" lines that `sec goals add` writes to the note body.
export function goalHistory(body, name) {
  const key = goalKey(name); const out = [];
  for (const m of String(body || '').matchAll(/^- (\d{4}-\d{2}-\d{2}): (.+?) ([+-]\d[\d,]*(?:\.\d+)?)(?: \(saved [^)]*\))?\s*$/gm)) {
    if (goalKey(m[2]) === key) out.push({ date: m[1], amount: amountOf(m[3]) });
  }
  return out;
}

// Everything the summary needs: goals with figures, totals, and warnings.
export function goalsSummary(cfg, expenses, today = todayIn(cfg.settings.timezone)) {
  const budget = findNotes(cfg, { type: 'budget' })[0];
  if (!budget) return { goals: [], goals_total_saved: 0, goal_warnings: [] };
  let text = '';
  try { text = fs.readFileSync(resolveNotePath(cfg, budget.path), 'utf8'); } catch { /* unreadable: no history */ }
  const { goals, warnings } = readGoals(budget, text);
  const body = splitNote(text).body;
  const savings = expenses.filter((e) => String(e.category || '').toLowerCase() === 'savings' && e.goal);
  const views = goals.map((g) => goalView(g, today, {
    contributions: savings.filter((e) => goalKey(e.goal) === goalKey(g.name)).map((e) => ({ date: String(e.date || '').slice(0, 10), amount: amountOf(e.amount) || 0 })),
    history: goalHistory(body, g.name),
  }));
  return { goals: views, goals_total_saved: r2(views.reduce((t, g) => t + g.saved, 0)), goal_warnings: warnings };
}

// ---------- writing (through the note write path) ----------

export class GoalError extends Error { constructor(code, message) { super(message); this.code = code; } }

function budgetNote(cfg) {
  const b = findNotes(cfg, { type: 'budget' })[0];
  if (!b) throw new GoalError('no_budget', 'No budget note yet. Run `sec init` (it creates one), then add goals.');
  return b;
}
function structured(cfg) {
  const b = budgetNote(cfg);
  if (!Array.isArray(b.goals) && legacyGoals(b).keys.length) throw new GoalError('legacy', 'The budget note still keeps goals as goal_* keys. Run `sec goals migrate --dry-run`, then `--confirmed`, first.');
  if ('goals' in b && b.goals !== null && !Array.isArray(b.goals)) throw new GoalError('unreadable', 'The goals list in the budget note could not be read; fix it in Obsidian first.');
  return { b, list: Array.isArray(b.goals) ? b.goals.map((g) => ({ ...g })) : [] };
}
const findGoal = (list, name) => {
  const i = list.findIndex((g) => goalKey(g.name) === goalKey(name));
  if (i < 0) throw new GoalError('no_goal', `No goal named "${name}". Goals: ${list.map((g) => g.name).join(', ') || 'none yet'}.`);
  return i;
};
// Stored form: only the fields that are set, payments as one line each.
const stored = (g) => Object.fromEntries(Object.entries({ ...g, payments: g.payments?.length ? g.payments.map((p) => (typeof p === 'string' ? p : formatPayment(p))) : undefined })
  .filter(([k, v]) => GOAL_FIELDS.includes(k) && v !== undefined && v !== ''));

// One field from `k=v`: checked and typed. `payments` takes "Label YYYY-MM-DD amount; …".
export function goalField(k, v) {
  const s = String(v ?? '').trim();
  switch (k) {
    case 'name': if (!s) throw new GoalError('bad_value', 'name cannot be empty'); return s;
    case 'target': if (s === '' || s === 'null' || s === 'none') return null; if (amountOf(s) === null || amountOf(s) < 0) throw new GoalError('bad_value', 'target must be an amount, or none'); return amountOf(s);
    case 'saved': if (amountOf(s) === null || amountOf(s) < 0) throw new GoalError('bad_value', 'saved must be an amount'); return amountOf(s);
    case 'start': case 'due': if (s === '' || s === 'none') return undefined; if (!DATE.test(s)) throw new GoalError('bad_value', `${k} must be YYYY-MM-DD`); return s;
    case 'priority': if (!/^\d{1,3}$/.test(s)) throw new GoalError('bad_value', 'priority must be a whole number'); return Number(s);
    case 'status': if (!GOAL_STATUSES.includes(s)) throw new GoalError('bad_value', `status must be ${GOAL_STATUSES.join(', ')}`); return s;
    case 'note': return s.replace(/[\r\n]+/g, ' ');
    case 'payments': {
      if (s === '' || s === 'none') return undefined;
      const ps = s.split(/\s*;\s*/).map(parsePayment);
      if (ps.some((p) => !p || !p.label)) throw new GoalError('bad_value', 'payments: "Label YYYY-MM-DD amount", separated by ";"');
      return ps.map(formatPayment);
    }
    default: throw new GoalError('bad_field', `Unknown goal field "${k}". Fields: ${GOAL_FIELDS.join(', ')}`);
  }
}

export function newGoal(cfg, name, fields = {}) {
  const { b, list } = structured(cfg);
  if (list.some((g) => goalKey(g.name) === goalKey(name))) throw new GoalError('exists', `There is already a goal named "${name}".`);
  const g = { name: goalField('name', name), saved: 0 };
  for (const [k, v] of Object.entries(fields)) if (k !== 'name') g[k] = goalField(k, v);
  if (!('target' in g)) g.target = null;
  list.push(stored(g));
  setFields(cfg, b.path, { goals: list });
  return { path: b.path, goal: stored(g) };
}

export function setGoal(cfg, name, fields) {
  const { b, list } = structured(cfg);
  const i = findGoal(list, name);
  const before = { ...list[i] };
  for (const [k, v] of Object.entries(fields)) { const val = goalField(k, v); if (val === undefined) delete list[i][k]; else list[i][k] = val; }
  list[i] = stored(list[i]);
  setFields(cfg, b.path, { goals: list });
  return { path: b.path, before, after: list[i] };
}

// A contribution: bumps `saved` and appends a dated line to the note body (the audit trail).
export function addToGoal(cfg, name, amount, date) {
  const amt = amountOf(amount);
  if (amt === null || amt === 0) throw new GoalError('bad_value', 'Give the amount saved, like 50 (or -50 to take some out).');
  if (!DATE.test(String(date))) throw new GoalError('bad_value', '--date must be YYYY-MM-DD');
  const { b, list } = structured(cfg);
  const i = findGoal(list, name);
  const saved = r2((amountOf(list[i].saved) || 0) + amt);
  if (saved < 0) throw new GoalError('bad_value', `That would take ${list[i].name} below zero.`);
  list[i] = stored({ ...list[i], saved });
  setFields(cfg, b.path, { goals: list });
  const text = fs.readFileSync(resolveNotePath(cfg, b.path), 'utf8');
  const head = /^## Savings history\s*$/m.test(splitNote(text).body) ? '' : '\n## Savings history\n';
  appendToNote(cfg, b.path, `${head}- ${date}: ${list[i].name} ${amt > 0 ? '+' : ''}${amt} (saved ${saved})`);
  return { path: b.path, goal: list[i].name, added: amt, saved, date };
}

// Legacy keys → `goals:` (dry run shows it; confirmed writes it after a backup). The old keys are
// removed in the same write, so nothing is read twice.
export function migrateGoals(cfg, { confirmed = false } = {}) {
  const b = budgetNote(cfg);
  const legacy = legacyGoals(b);
  if (!legacy.keys.length) return { migrated: 0, note: 'No goal_* keys to migrate.' };
  if (Array.isArray(b.goals) && b.goals.length) throw new GoalError('both', 'The budget note already has a goals list. Move what you need from the goal_* keys into it by hand, then remove them.');
  const list = legacy.goals.map((g) => stored({
    name: g.name, target: g.target ?? null, saved: amountOf(g.saved) ?? 0, start: g.start || undefined, due: g.due || undefined,
    payments: g.payments.length ? g.payments.map(formatPayment) : undefined, priority: g.priority === undefined ? undefined : Number(g.priority),
    status: GOAL_STATUSES.includes(String(g.status)) ? String(g.status) : undefined,
    note: [g.note, g.spec ? `spec: ${g.spec}` : ''].filter(Boolean).join(' · ') || undefined,
  }));
  const removes = Object.fromEntries([...legacy.keys, ...('goal_priority_order' in b ? ['goal_priority_order'] : [])].map((k) => [k, undefined]));
  const res = { path: b.path, goals: list, removes: Object.keys(removes) };
  if (!confirmed) return { dry_run: true, ...res };
  const file = resolveNotePath(cfg, b.path);
  const bak = backup(file);
  setFields(cfg, b.path, { ...removes, goals: list });
  return { migrated: list.length, ...res, backup: bak };
}

