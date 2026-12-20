// #71: savings goals in the budget note, on the Expenses tab, in briefings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { legacyGoals, readGoals, goalView, parsePayment, amountOf, goalHistory } from '../skills/secretary/scripts/lib/goals.mjs';
import { parseFrontmatter } from '../skills/secretary/scripts/lib/yaml.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');

test('goals: legacy goal_* keys, slugs with underscores and several deadlines', () => {
  const budget = {
    type: 'budget', limit_food: 300,
    goal_emergency_fund: 1000, goal_emergency_fund_due: '2027-06-30', goal_emergency_fund_priority: 1,
    goal_new_bike: 'not sure yet', goal_new_bike_note: 'Pick a model first', goal_new_bike_status: 'planned',
    goal_new: 50, // a goal named "new" must not swallow goal_new_bike_*
    goal_trip: 900, goal_trip_deposit_due: '2027-03-01', goal_trip_balance_due: '2027-05-15', goal_trip_start: '2026-10-01',
    goal_laptop_due: '2027-09-01', // no anchor key: still a goal
    goal_priority_order: 'trip, emergency_fund',
  };
  const { goals, keys } = legacyGoals(budget);
  const by = Object.fromEntries(goals.map((g) => [g.name, g]));
  assert.deepEqual(Object.keys(by).sort(), ['Emergency fund', 'Laptop', 'New', 'New bike', 'Trip']);
  assert.equal(by['Emergency fund'].target, 1000); assert.equal(by['Emergency fund'].due, '2027-06-30');
  assert.equal(by['New bike'].target, null); assert.match(by['New bike'].note, /not sure yet · Pick a model first/); assert.equal(by['New bike'].status, 'planned');
  assert.equal(by.New.target, 50);
  assert.deepEqual(by.Trip.payments.map((p) => [p.label, p.due]), [['Deposit', '2027-03-01'], ['Balance', '2027-05-15']]);
  assert.equal(by.Trip.priority, 1, 'goal_priority_order');
  assert.equal(by.Laptop.due, '2027-09-01');
  assert.ok(!keys.includes('goal_priority_order'));
  const r = readGoals(budget);
  assert.equal(r.source, 'legacy');
  assert.deepEqual(r.goals.slice(0, 2).map((g) => g.name), ['Emergency fund', 'Trip'], 'explicit priority 1 ties broken by order');
});

test('goals: a goals: list wins over legacy keys, with a warning; unreadable list warns', () => {
  const fm = 'type: budget\ngoal_old: 10\ngoals:\n  - name: Fund\n    target: 100\n    saved: 20\n    payments: ["Deposit 2027-03-01 30"]';
  const r = readGoals(parseFrontmatter(fm));
  assert.deepEqual(r.goals.map((g) => g.name), ['Fund']);
  assert.deepEqual(r.goals[0].payments, [{ label: 'Deposit', due: '2027-03-01', amount: 30 }]);
  assert.match(r.warnings[0], /goal_old/);
  const bad = 'type: budget\ngoals:\n  - name: Trip\n    payments:\n      - { label: Deposit, due: 2027-03-01 }';
  const rb = readGoals(parseFrontmatter(bad), `---\n${bad}\n---\n`);
  assert.equal(rb.goals.length, 0);
  assert.match(rb.warnings[0], /could not be read/);
  assert.deepEqual(parsePayment('Final balance: 2027-05-15 $600'), { label: 'Final balance', due: '2027-05-15', amount: 600 });
  assert.equal(amountOf('$1,400'), 1400); assert.equal(amountOf('soon'), null);
  assert.deepEqual(goalHistory('- 2026-12-01: Fund +50 (saved 70)\n- 2026-12-02: Other +5', 'fund'), [{ date: '2026-12-01', amount: 50 }]);
});

test('goals: monthly amount, states, next payment', () => {
  const g = (o) => ({ name: 'G', target: 1200, saved: 0, start: null, due: null, payments: [], status: 'active', priority: null, note: '', ...o });
  const today = '2026-12-20';
  assert.equal(goalView(g({ due: '2027-06-20' }), today).monthly_needed, 200);
  assert.equal(goalView(g({ due: '2027-06-20' }), today).state, 'on_track', 'no pace known');
  const behind = goalView(g({ due: '2027-06-20', start: '2026-09-20', saved: 300 }), today);
  assert.deepEqual([behind.state, Math.round(behind.pace), behind.monthly_needed], ['behind', 100, 150]);
  // A first deposit on day one is no monthly rate yet (#71 review): pace unknown, still on track.
  const fresh = goalView(g({ target: 1000, due: '2027-06-30' }), today, { history: [{ date: today, amount: 100 }] });
  assert.deepEqual([fresh.pace, fresh.state], [null, 'on_track']);
  assert.equal(goalView(g({ due: '2027-06-20', start: '2026-12-15', saved: 10 }), today).pace, null, 'started 5 days ago');
  // Six weeks of history: the pace is over those six weeks, not a fixed 3 months.
  const six = goalView(g({ due: '2027-06-20' }), today, { history: [{ date: '2026-11-08', amount: 100 }, { date: '2026-12-08', amount: 100 }] });
  assert.equal(Math.round(six.pace), Math.round(200 / (42 / 30.44)));
  assert.equal(six.state, 'behind', '~145 a month against 200 needed');
  assert.equal(goalView(g({ due: '2027-06-20' }), today, { history: [{ date: '2026-12-01', amount: 900 }] }).state, 'on_track');
  assert.equal(goalView(g({ due: '2026-12-01' }), today).state, 'past_due');
  assert.equal(goalView(g({ saved: 1200 }), today).state, 'reached');
  assert.equal(goalView(g({ target: null }), today).state, 'no_target');
  const p = goalView(g({ payments: [{ label: 'A', due: '2026-12-01', amount: 1 }, { label: 'B', due: '2027-01-05', amount: 2 }] }), today);
  assert.equal(p.next_payment.label, 'B'); assert.equal(p.due, '2027-01-05');
  assert.equal(goalView(g({ saved: 100 }), today, { contributions: [{ date: '2026-12-02', amount: 50 }] }).saved, 150, 'savings expense notes add to saved');
});

test('CLI goals: new, add, set, migrate, and savings never count as spending', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-goals-'));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '' }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, err: r.stderr, json };
  };
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'timezone=UTC').code, 0);
  const budget = path.join(home, 'V', 'Secretary', 'Expenses', 'Budget.md');
  // Legacy keys: shown without edits; writes ask for the migration first.
  fs.writeFileSync(budget, fs.readFileSync(budget, 'utf8').replace('currency: USD', 'currency: USD\nlimit_food: 300\ngoal_emergency_fund: 1000\ngoal_emergency_fund_due: 2099-06-30\ngoal_trip: 900\ngoal_trip_deposit_due: 2099-03-01'));
  let r = run('goals', 'list');
  assert.deepEqual(r.json.goals.map((g) => g.name), ['Emergency fund', 'Trip']);
  assert.equal(run('goals', 'add', 'Emergency fund', '50').code, 1);
  assert.equal(run('goals', 'migrate').code, 4, 'needs --dry-run or --confirmed');
  r = run('goals', 'migrate', '--dry-run');
  assert.equal(r.json.dry_run, true); assert.deepEqual(r.json.removes.sort(), ['goal_emergency_fund', 'goal_emergency_fund_due', 'goal_trip', 'goal_trip_deposit_due']);
  assert.match(fs.readFileSync(budget, 'utf8'), /goal_emergency_fund: 1000/, 'dry run writes nothing');
  r = run('goals', 'migrate', '--confirmed');
  assert.equal(r.code, 0, r.err); assert.ok(fs.existsSync(r.json.backup));
  const text = fs.readFileSync(budget, 'utf8');
  assert.ok(!/goal_emergency_fund/.test(text)); assert.match(text, /limit_food: 300/);
  assert.match(text, /payments: \[Deposit 2099-03-01\]/);

  assert.equal(run('goals', 'add', 'emergency fund', '250', '--date', '2026-12-01').code, 0);
  assert.equal(run('goals', 'set', 'Emergency fund', 'priority=2', 'note=Rent first').code, 0);
  assert.equal(run('goals', 'set', 'Emergency fund', 'colour=red').code, 1);
  assert.equal(run('goals', 'new', 'Emergency Fund').code, 1, 'duplicate');
  assert.equal(run('goals', 'new', 'Laptop', 'target=1400', 'due=2099-09-01', 'priority=1').code, 0);
  assert.match(fs.readFileSync(budget, 'utf8'), /## Savings history\n- 2026-12-01: Emergency fund \+250 \(saved 250\)/);

  // A savings expense adds to its goal and is not spending.
  assert.equal(run('note', 'new', '--type', 'expense', '--title', 'To savings', '--field', 'amount=40', '--field', 'category=savings', '--field', 'goal=Laptop', '--field', `date=${new Date().toISOString().slice(0, 10)}`).code, 0);
  assert.equal(run('note', 'new', '--type', 'expense', '--title', 'Groceries', '--field', 'amount=25', '--field', 'category=food', '--field', `date=${new Date().toISOString().slice(0, 10)}`).code, 0);
  r = run('expenses', 'summary');
  assert.deepEqual(r.json.categories.map((c) => c.category), ['food']);
  assert.equal(r.json.totals_by_currency.USD, 25);
  assert.deepEqual(r.json.goals.map((g) => [g.name, g.saved]), [['Laptop', 40], ['Emergency fund', 250], ['Trip', 0]]);
  assert.equal(r.json.goals_total_saved, 290);
  // Briefings: a goal that's behind or has a payment due within 14 days.
  assert.equal(run('goals', 'set', 'Trip', 'payments=Deposit 2027-03-01 300').code, 0);
  const bd = run('briefing-data', '--date', '2027-02-20').json;
  assert.deepEqual(bd.goal_alerts.map((g) => g.name), ['Trip']);
});
