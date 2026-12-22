// A budget built the way an advisor builds one (#146): from what comes in, minus what goes to
// savings goals and loan payments, minus a cushion; what is left is the spending budget, split
// across categories. Pure: the inputs come from the bank store (income, loans) and the vault
// (goals, the budget note, past spending), so tests call it straight.
//
// While there is too little income history, the user's own budget stands and the plan says how
// much it has seen so far; from 4 weeks it is an estimate, from 8 weeks it is the plan.

import crypto from 'node:crypto';
import { daysBetween } from './tz.mjs';

const r2 = (x) => Math.round(x * 100) / 100;
const round5 = (x) => Math.max(0, Math.round(x / 5) * 5);
export const ESTIMATE_DAYS = 28;
export const READY_DAYS = 60;
export const CUSHION = 0.1;

// Income rows ({date, amount, source}) → what the user earns in a typical month.
export function incomePicture(rows, today) {
  const valid = (rows || []).filter((r) => r && r.date && Number(r.amount) > 0 && r.date <= today);
  if (!valid.length) return { state: 'learning', days: 0, monthly: null, seen: 0, sources: [] };
  const first = valid.map((r) => r.date).sort()[0];
  const span = daysBetween(first, today);
  const window = Math.min(90, Math.max(span, 1));
  const recent = valid.filter((r) => daysBetween(r.date, today) <= window);
  const seen = r2(recent.reduce((t, r) => t + Number(r.amount), 0));
  const by = new Map();
  for (const r of recent) by.set(r.source, r2((by.get(r.source) || 0) + Number(r.amount)));
  const sources = [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([source, amount]) => ({ source, amount }));
  const state = span >= READY_DAYS ? 'ready' : span >= ESTIMATE_DAYS ? 'estimate' : 'learning';
  return { state, days: span, monthly: state === 'learning' ? null : r2((seen / window) * 30.44), seen, sources };
}

// limits: { category: limit } from the budget note; history: { category: average monthly spend }.
export function budgetPlan({ income, goalsMonthly = 0, loanPayments = 0, limits = {}, history = {}, cushion = CUSHION }) {
  const current = r2(Object.values(limits).reduce((t, v) => t + (Number(v) || 0), 0));
  const base = { income, savings: r2(goalsMonthly), debt_payments: r2(loanPayments), current };
  if (!income || income.state === 'learning' || !income.monthly) {
    return { ...base, state: 'learning', cushion: null, spending: current || null, categories: [], key: null };
  }
  const pad = r2(income.monthly * cushion);
  const spending = round5(income.monthly - goalsMonthly - loanPayments - pad);
  // Split: the user's own limits scaled to the new total; without limits, the shares of past spending.
  const weights = Object.keys(limits).length ? limits : history;
  const total = Object.values(weights).reduce((t, v) => t + Math.max(0, Number(v) || 0), 0);
  const categories = total > 0
    ? Object.entries(weights).filter(([, v]) => Number(v) > 0).map(([category, v]) => ({ category, current: limits[category] ?? null, suggested: round5((Number(v) / total) * spending) }))
      .sort((a, b) => b.suggested - a.suggested || a.category.localeCompare(b.category))
    : [];
  const key = crypto.createHash('sha256').update(JSON.stringify([spending, categories.map((c) => [c.category, c.suggested])])).digest('hex').slice(0, 12);
  return { ...base, state: income.state, cushion: pad, spending, change: r2(spending - current), short: spending <= 0, categories, key };
}

// ---------- reallocation (#148) ----------
// Most important first. A category not listed sits between the essentials and the extras; the
// user's own order (budget_priority) replaces this.
export const DEFAULT_PRIORITY = [
  'rent', 'housing', 'mortgage', 'utilities', 'bills', 'insurance', 'health', 'medical', 'groceries', 'food',
  'transportation', 'transport', 'gas', 'car', 'school', 'education', 'childcare', 'debt', 'loans', 'fees',
  'personal', 'services', 'subscriptions', 'gifts', 'clothing', 'travel', 'dining', 'restaurants', 'coffee',
  'hobbies', 'shopping', 'fun', 'entertainment',
];
export function importance(category, priority = DEFAULT_PRIORITY) {
  const i = priority.indexOf(String(category).toLowerCase());
  return i < 0 ? priority.length * 0.6 : i; // unknown: after the essentials, before the extras
}

// Never given away to cover something else: what keeps a roof up and the lights on.
export const ESSENTIAL = ['rent', 'housing', 'mortgage', 'utilities', 'bills', 'insurance', 'health', 'medical', 'groceries'];

// categories: [{category, spent, limit}] for the month. Covers each over-budget category, most
// important first, from the room left in others, least important first. A category never gives
// more than it has left, and essentials never give.
export function reallocate(categories, priority = DEFAULT_PRIORITY) {
  const room = new Map(categories.filter((c) => c.limit && c.limit - c.spent > 0).map((c) => [c.category, r2(c.limit - c.spent)]));
  const over = categories.filter((c) => c.limit && c.spent > c.limit).sort((a, b) => importance(a.category, priority) - importance(b.category, priority));
  const moves = []; let uncovered = 0;
  for (const o of over) {
    let need = r2(o.spent - o.limit);
    const givers = [...room.keys()].filter((g) => room.get(g) > 0 && g !== o.category && !ESSENTIAL.includes(g))
      .sort((a, b) => importance(b, priority) - importance(a, priority));
    for (const g of givers) {
      if (need <= 0) break;
      const take = r2(Math.min(need, room.get(g)));
      if (take <= 0) continue;
      moves.push({ from: g, to: o.category, amount: take });
      room.set(g, r2(room.get(g) - take)); need = r2(need - take);
    }
    uncovered = r2(uncovered + Math.max(0, need));
  }
  const hash = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
  const key = moves.length ? hash(moves) : null;
  // One key per move (#153), so each can be accepted on its own.
  return { moves, uncovered, key, move_keys: moves.map((m) => hash(['move', m.from, m.to, m.amount])) };
}
