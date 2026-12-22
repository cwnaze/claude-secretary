// Money in, the income-based budget and debts (#145, #146, #147). No network: Plaid answers are
// built here, and the bank store lives in a temporary home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyTransactions, classifyCredit, decideCredit, listCredits, readStore, rememberMoney, refreshLiabilities, sameVendor, writeStore, plaidMoney } from '../skills/secretary/scripts/lib/plaid.mjs';
import { budgetPlan, incomePicture, reallocate } from '../skills/secretary/scripts/lib/budgetplan.mjs';
import { loadConfig } from '../skills/secretary/scripts/lib/config.mjs';
import { expensesData } from '../skills/secretary/scripts/lib/dashboard.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const card = { account_id: 'cc', type: 'credit', subtype: 'credit card', mask: '3333', name: 'Card' };
const checking = { account_id: 'ck', type: 'depository', subtype: 'checking', mask: '0000', name: 'Checking' };
const pfc = (primary, detailed) => ({ personal_finance_category: { primary, detailed } });
const tx = (id, o) => ({ transaction_id: id, account_id: 'ck', iso_currency_code: 'USD', pending: false, date: daysAgo(2), ...o });

test('money in (#145): pay, transfers, people and card payments are not refunds; a charge from them in 35 days makes one', () => {
  const buys = [{ vendor: 'Skyway Air', date: daysAgo(9), amount: 180.4, category: 'travel', path: 'E/skyway.md' }];
  const c = (o, acct = checking, p = buys) => classifyCredit(tx('x', { amount: -50, ...o }), acct, p);
  assert.equal(c({ name: 'Deposit Acme Widgets Payroll', ...pfc('INCOME', 'INCOME_SALARY') }).kind, 'income');
  assert.equal(c({ name: 'Venmo', ...pfc('TRANSFER_IN', 'TRANSFER_IN_TRANSFER_IN_FROM_APPS') }).kind, 'transfer');
  assert.equal(c({ name: 'ZELLE CR SAM', ...pfc('TRANSFER_IN', 'TRANSFER_IN_OTHER_TRANSFER_IN') }).kind, 'transfer', 'Zelle by name');
  assert.equal(c({ name: 'Transfer From Checking -0000', ...pfc('TRANSFER_IN', 'TRANSFER_IN_ACCOUNT_TRANSFER') }).kind, 'transfer');
  assert.equal(c({ name: 'NFO PAYMENT RECEIVED', ...pfc('LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT') }, card).kind, 'payment');
  // The refund: into checking, filed by Plaid as travel, with the flight charged 9 days before.
  const r = c({ merchant_name: 'Skyway Air', amount: -180.4, ...pfc('TRAVEL', 'TRAVEL_FLIGHTS') });
  assert.equal(r.kind, 'refund');
  assert.equal(r.match.path, 'E/skyway.md');
  // The same company with no charge in 35 days: not sure, Claude decides.
  assert.equal(c({ merchant_name: 'Skyway Air', ...pfc('TRAVEL', 'TRAVEL_FLIGHTS') }, checking, [{ ...buys[0], date: daysAgo(60) }]).kind, 'unsure');
  assert.equal(c({ merchant_name: 'Some Store', ...pfc('GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_OTHER') }).kind, 'unsure');
  // Money back on a card that isn't a payment stays a refund (#131).
  assert.equal(c({ merchant_name: 'Some Store', ...pfc('GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_OTHER') }, card).kind, 'refund');
  assert.ok(sameVendor('AMAZON.COM', 'Amazon')); assert.ok(sameVendor('Delta Air Lines', 'DELTA AIR LINES INC'));
  assert.ok(!sameVendor('Uber', 'Uber Eats Gift')); assert.ok(!sameVendor('CVS', 'CVSX'));
});

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-money-'));
  const env = { HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: path.join(home, '.claude-secretary.json') };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const run = (...args) => { const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env }, encoding: 'utf8' }); let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ } return { code: r.status, err: r.stderr, json }; };
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'timezone=America/New_York').code, 0);
  return { home, run };
}

test('bank sync (#145, #146): the refund lands in the charge\'s category, pay is kept as income, the rest waits for Claude', (t) => {
  const { run } = sandbox(t);
  const cfg = loadConfig();
  const item = { institution: 'First Platypus Bank', item_id: 'i1', access_token: 'x', accounts: [card, checking] };
  const r = applyTransactions(cfg, item, { added: [
    tx('R1', { merchant_name: 'Skyway Air', amount: -180.4, date: daysAgo(3), ...pfc('TRAVEL', 'TRAVEL_FLIGHTS') }),
    tx('B1', { merchant_name: 'Skyway Air', amount: 180.4, account_id: 'cc', date: daysAgo(10), ...pfc('TRAVEL', 'TRAVEL_FLIGHTS') }),
    tx('P1', { name: 'Deposit Acme Widgets Payroll', amount: -1200, date: daysAgo(5), ...pfc('INCOME', 'INCOME_SALARY') }),
    tx('V1', { name: 'Venmo', amount: -20, ...pfc('TRANSFER_IN', 'TRANSFER_IN_TRANSFER_IN_FROM_APPS') }),
    tx('U1', { merchant_name: 'Mystery Co', amount: -15, ...pfc('GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_OTHER') }),
  ] });
  assert.deepEqual(r.created.map((n) => [n.vendor, n.amount, n.category, !!n.refund]).sort(), [['Skyway Air', -180.4, 'travel', true], ['Skyway Air', 180.4, 'travel', false]]);
  assert.equal(r.income.length, 1);
  assert.equal(r.review.length, 1);
  assert.deepEqual(r.skipped, { income: 1, transfer: 1, review: 1 });
  // Kept on the bank's store entry, with the accounts' balances.
  const store = { items: [{ ...item }] };
  rememberMoney(store.items[0], r, { accounts: [{ ...card, balances: { current: 412.5, limit: 2000, iso_currency_code: 'USD' } }] }, cfg.settings);
  writeStore(store);
  assert.equal(listCredits(cfg).length, 1);
  assert.equal(listCredits(cfg)[0].from, 'Mystery Co');
  // Claude's call through the CLI makes the note and is remembered.
  const d = run('plaid', 'credit', 'U1', 'refund', '--category', 'shopping', '--reason', 'returned item');
  assert.equal(d.code, 0, d.err);
  assert.equal(d.json.category, 'shopping');
  assert.equal(readStore().items[0].credit_decisions.U1, 'refund');
  assert.equal(run('plaid', 'credits').json.length, 0);
  assert.equal(run('plaid', 'credit', 'U1', 'refund').code, 1, 'already decided');
  const m = plaidMoney();
  assert.equal(m.income[0].amount, 1200);
  assert.deepEqual(m.debts.map((x) => [x.kind, x.balance, x.limit]), [['card', 412.5, 2000]]);
  assert.ok(!JSON.stringify(m).includes('"x"'), 'no access token');
});

test('budget (#146): learning first, then income − savings goals − loans − a cushion, split like the user\'s limits', () => {
  const today = '2026-12-21';
  assert.equal(incomePicture([], today).state, 'learning');
  assert.equal(incomePicture([{ date: '2026-12-10', amount: 500, source: 'Acme' }], today).state, 'learning');
  const est = incomePicture([{ date: '2026-11-15', amount: 1500, source: 'Acme' }, { date: '2026-12-01', amount: 1500, source: 'Acme' }], today);
  assert.equal(est.state, 'estimate');
  const rows = [];
  for (const d of ['2026-09-20', '2026-10-05', '2026-10-20', '2026-11-05', '2026-11-20', '2026-12-05', '2026-12-20']) rows.push({ date: d, amount: 1000, source: 'Acme Payroll' });
  const inc = incomePicture(rows, today);
  assert.equal(inc.state, 'ready');
  assert.ok(inc.monthly > 1900 && inc.monthly < 2100, String(inc.monthly));
  const learning = budgetPlan({ income: incomePicture([], today), limits: { food: 200 } });
  assert.equal(learning.state, 'learning'); assert.equal(learning.spending, 200, 'the user\'s own budget stands');
  const plan = budgetPlan({ income: { ...inc, monthly: 2000 }, goalsMonthly: 400, loanPayments: 100, limits: { food: 200, travel: 100, fun: 100 } });
  assert.equal(plan.cushion, 200);
  assert.equal(plan.spending, 1300);
  assert.deepEqual(plan.categories.map((c) => [c.category, c.suggested]), [['food', 650], ['fun', 325], ['travel', 325]]);
  assert.match(plan.key, /^[0-9a-f]{12}$/);
  const short = budgetPlan({ income: { ...inc, monthly: 500 }, goalsMonthly: 600, limits: { food: 100 } });
  assert.equal(short.spending, 0); assert.equal(short.short, true);
});

test('debts (#147): statements come from Plaid liabilities when the bank allows it, the error is kept when not', async () => {
  const it = { access_token: 'x' };
  await refreshLiabilities({ liabilities: async () => ({ liabilities: { credit: [{ account_id: 'cc', last_statement_balance: 380.12, minimum_payment_amount: 35, next_payment_due_date: '2027-01-10', is_overdue: false, aprs: [{ apr_type: 'purchase_apr', apr_percentage: 24.99 }] }], student: [] } }) }, it);
  assert.deepEqual(it.liabilities.credit[0], { account_id: 'cc', statement_balance: 380.12, statement_date: null, minimum: 35, due: '2027-01-10', overdue: false, last_payment: null, last_payment_date: null, apr: 24.99 });
  const before = it.liabilities_at;
  await refreshLiabilities({ liabilities: async () => { throw new Error('should not be called within 12 h'); } }, it);
  assert.equal(it.liabilities_at, before);
  const no = { access_token: 'x' };
  await refreshLiabilities({ liabilities: async () => { const e = new Error('no'); e.code = 'PRODUCTS_NOT_SUPPORTED'; throw e; } }, no);
  assert.equal(no.liabilities_error, 'PRODUCTS_NOT_SUPPORTED');
});

test('expenses page (#146, #147): income, the plan and debts come with the month; Apply writes the limits', async (t) => {
  sandbox(t);
  const cfg = loadConfig();
  const rows = {};
  for (const [i, d] of [daysAgo(80), daysAgo(65), daysAgo(50), daysAgo(35), daysAgo(20), daysAgo(5)].entries()) rows[`I${i}`] = { id: `I${i}`, date: d, amount: 1000, source: 'Acme Payroll' };
  writeStore({ items: [{ institution: 'First Platypus Bank', item_id: 'i1', access_token: 'secret-token', income: rows, balances: [{ account_id: 'cc', name: 'Platypus Card', mask: '3333', type: 'credit', current: 250, limit: 1000, currency: 'USD' }], liabilities: { credit: [{ account_id: 'cc', statement_balance: 200, minimum: 25, due: daysAgo(-5), overdue: false }], loans: [] } }] });
  fs.mkdirSync(path.join(cfg.vault, cfg.root), { recursive: true });
  const spawnRun = (...a) => spawnSync(process.execPath, [SEC, ...a], { env: { ...process.env }, encoding: 'utf8' });
  assert.equal(spawnRun('note', 'new', '--type', 'budget', '--title', 'Budget', '--field', 'limit_food=200', '--field', 'limit_travel=100').status, 0);
  const d = expensesData(cfg);
  assert.equal(d.income.state, 'ready');
  assert.equal(d.debts[0].statement_balance, 200);
  const { daysBetween } = await import('../skills/secretary/scripts/lib/tz.mjs');
  assert.equal(d.debts[0].days, daysBetween(d.today, d.debts[0].due));
  assert.ok(d.plan.spending > 0);
  assert.ok(!JSON.stringify(d).includes('secret-token'));
  await import('../skills/secretary/scripts/lib/server.mjs'); // the server first, as the dashboard loads them
  const { runAction } = await import('../skills/secretary/scripts/lib/dashboard-actions.mjs');
  await assert.rejects(runAction(cfg, 'budget/apply', { key: 'abcdefabcdef' }), /changed/);
  const ok = await runAction(cfg, 'budget/apply', { key: d.plan.key });
  assert.equal(ok.spending, d.plan.spending);
  const after = expensesData(cfg);
  assert.equal(after.categories.find((c) => c.category === 'food').limit, d.plan.categories.find((c) => c.category === 'food').suggested);
});

test('reallocate (#148): an overage is covered from the least important categories with room, never from essentials', () => {
  const cats = [
    { category: 'food', spent: 230, limit: 200 },
    { category: 'entertainment', spent: 10, limit: 30 },
    { category: 'shopping', spent: 40, limit: 75 },
    { category: 'rent', spent: 500, limit: 900 },
  ];
  const r = reallocate(cats);
  assert.deepEqual(r.moves, [{ from: 'entertainment', to: 'food', amount: 20 }, { from: 'shopping', to: 'food', amount: 10 }]);
  assert.equal(r.uncovered, 0);
  assert.match(r.key, /^[0-9a-f]{12}$/);
  // Shopping over takes from unspent travel before food; essentials (rent, health) never give.
  const r2 = reallocate([{ category: 'shopping', spent: 142.85, limit: 75 }, { category: 'travel', spent: 0, limit: 100 }, { category: 'food', spent: 68, limit: 200 }, { category: 'health', spent: 0, limit: 30 }]);
  assert.deepEqual(r2.moves, [{ from: 'travel', to: 'shopping', amount: 67.85 }]);
  const r3 = reallocate([{ category: 'fun', spent: 50, limit: 20 }, { category: 'rent', spent: 0, limit: 900 }]);
  assert.deepEqual(r3.moves, []); assert.equal(r3.uncovered, 30); assert.equal(r3.key, null);
  // The user's own order wins: here food gives before travel.
  assert.deepEqual(reallocate([{ category: 'shopping', spent: 100, limit: 75 }, { category: 'travel', spent: 0, limit: 100 }, { category: 'food', spent: 0, limit: 200 }], ['travel', 'shopping', 'food']).moves, [{ from: 'food', to: 'shopping', amount: 25 }]);
});

test('reallocate (#148): Move the money writes this month\'s moves; the regular limits stay', async (t) => {
  sandbox(t);
  const cfg = loadConfig();
  const sp = (...a) => spawnSync(process.execPath, [SEC, ...a], { env: { ...process.env }, encoding: 'utf8' });
  assert.equal(sp('note', 'new', '--type', 'budget', '--title', 'Budget', '--field', 'limit_food=200', '--field', 'limit_entertainment=30').status, 0);
  const today = expensesData(cfg).today;
  assert.equal(sp('note', 'new', '--type', 'expense', '--title', 'Groceries', '--field', 'vendor=Giant', '--field', 'amount=215', '--field', 'category=food', '--field', `date=${today}`).status, 0);
  const d = expensesData(cfg);
  assert.deepEqual(d.reallocation.moves, [{ from: 'entertainment', to: 'food', amount: 15 }]);
  await import('../skills/secretary/scripts/lib/server.mjs');
  const { runAction } = await import('../skills/secretary/scripts/lib/dashboard-actions.mjs');
  await runAction(cfg, 'budget/reallocate', { key: d.reallocation.key });
  const after = expensesData(cfg);
  assert.equal(after.categories.find((c) => c.category === 'food').limit, 215);
  assert.equal(after.categories.find((c) => c.category === 'entertainment').limit, 15);
  assert.equal(after.categories.find((c) => c.category === 'food').moved, 15);
  assert.equal(after.reallocation.key, null, 'nothing left to cover');
  const next = `${Number(today.slice(0, 4)) + 1}-01`;
  assert.equal(expensesData(cfg, { month: next }).categories.find((c) => c.category === 'food').limit, 200, 'another month keeps the regular limit');
});

test('triage (#149): an archive line keeps what it says; Open in inbox goes to Gmail or the link set per inbox', async () => {
  const { triageBuckets } = await import('../skills/secretary/scripts/lib/dashboard.mjs');
  const { inboxLink, validateInboxes } = await import('../skills/secretary/scripts/lib/email.mjs');
  const b = triageBuckets("## 📄 FYI\n\n| Inbox | Sender | Subject | Summary | Action |\n|---|---|---|---|---|\n| personal | Example Co | Your receipt | A receipt | None |\n\n## 🗑️ Archive\n5 threads (personal): promos from Shop A, Shop B, Shop C.\n\n## 🔴 Urgent\nNone.\n");
  assert.deepEqual(b.find((x) => x.name === 'Archive'), { name: 'Archive', count: 5, items: [], note: "promos from Shop A, Shop B, Shop C." });
  assert.equal(b.find((x) => x.name === 'Urgent').note, undefined, 'None says nothing');
  assert.equal(b.find((x) => x.name === 'FYI').items[0].from, 'Example Co');
  assert.equal(inboxLink({ provider: 'connector', server: 'claude_ai_Gmail', addresses: ['me@gmail.com'] }), 'https://mail.google.com/mail/u/me%40gmail.com/#inbox');
  assert.equal(inboxLink({ provider: 'connector', server: 'claude_ai_Gmail', addresses: [] }), 'https://mail.google.com/mail/u/0/#inbox');
  assert.equal(inboxLink({ provider: 'resend', addresses: [] }), null, 'no link set: none shown');
  assert.equal(inboxLink({ provider: 'resend', url: 'https://mail.example.com/inbox' }), 'https://mail.example.com/inbox');
  assert.equal(inboxLink({ provider: 'resend', url: 'javascript:alert(1)' }), null);
  if (typeof validateInboxes === 'function') assert.ok(validateInboxes({ email_inboxes: ['biz'], inbox_biz_provider: 'resend', inbox_biz_url: 'http://x' }).some((e) => /url/.test(e)));
});

test('review fixes (#150): a posted deposit replaces its pending one; a fully given limit stays; legacy connectors get no Gmail link', async () => {
  const { rememberMoney } = await import('../skills/secretary/scripts/lib/plaid.mjs');
  const { inboxLink } = await import('../skills/secretary/scripts/lib/email.mjs');
  const it = { income: { A: { id: 'A', date: '2026-12-18', amount: 2000 } }, review: { X: { id: 'X', seen: '2026-12-18' } } };
  rememberMoney(it, { income: [{ id: 'B', date: '2026-12-19', amount: 2000 }], review: [], gone: ['A', 'X'] }, {}, { timezone: 'America/New_York' }, Date.parse('2026-12-20T12:00:00Z'));
  assert.deepEqual(Object.keys(it.income), ['B']);
  assert.deepEqual(Object.keys(it.review), []);
  assert.equal(inboxLink({ provider: 'connector', server: '', addresses: [], legacy: true }), null);
});

test('reallocate (#153): Accept moves one suggestion and leaves the others', async (t) => {
  sandbox(t);
  const cfg = loadConfig();
  const sp = (...a) => spawnSync(process.execPath, [SEC, ...a], { env: { ...process.env }, encoding: 'utf8' });
  assert.equal(sp('note', 'new', '--type', 'budget', '--title', 'Budget', '--field', 'limit_food=200', '--field', 'limit_entertainment=10', '--field', 'limit_shopping=50').status, 0);
  const today = expensesData(cfg).today;
  assert.equal(sp('note', 'new', '--type', 'expense', '--title', 'Groceries', '--field', 'vendor=Giant', '--field', 'amount=230', '--field', 'category=food', '--field', `date=${today}`).status, 0);
  const d = expensesData(cfg);
  assert.deepEqual(d.reallocation.moves, [{ from: 'entertainment', to: 'food', amount: 10 }, { from: 'shopping', to: 'food', amount: 20 }]);
  assert.equal(d.reallocation.move_keys.length, 2);
  await import('../skills/secretary/scripts/lib/server.mjs');
  const { runAction } = await import('../skills/secretary/scripts/lib/dashboard-actions.mjs');
  const r = await runAction(cfg, 'budget/reallocate', { move_key: d.reallocation.move_keys[0] });
  assert.deepEqual(r.moves, [{ from: 'entertainment', to: 'food', amount: 10 }]);
  const after = expensesData(cfg);
  assert.equal(after.categories.find((c) => c.category === 'food').limit, 210);
  assert.equal(after.categories.find((c) => c.category === 'entertainment').limit, 0);
  assert.deepEqual(after.reallocation.moves, [{ from: 'shopping', to: 'food', amount: 20 }], 'the other move is still offered');
  await assert.rejects(runAction(cfg, 'budget/reallocate', { move_key: d.reallocation.move_keys[0] }), /changed/);
  await assert.rejects(runAction(cfg, 'budget/reallocate', {}), /key/);
});
