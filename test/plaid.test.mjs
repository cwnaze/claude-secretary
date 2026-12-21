// Bank sync through Plaid (#7). Plaid is mocked by a local 127.0.0.1 server: no internet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listen } from '../skills/secretary/scripts/lib/server.mjs';
import { apiBase, applyTransactions, createPlaid, importRules, isTransient, PlaidError, mapCategory, mapTransaction, maskDigits, paymentLabel, plaidCreds, scrub, HOSTS } from '../skills/secretary/scripts/lib/plaid.mjs';
import { createLinkServer, linkCsp, sameOrigin } from '../skills/secretary/scripts/lib/plaid-link.mjs';
import { validateSettings } from '../skills/secretary/scripts/lib/wizard.mjs';
import { defaultSettings, loadConfig } from '../skills/secretary/scripts/lib/config.mjs';
import { expensesData } from '../skills/secretary/scripts/lib/dashboard.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const homeEnv = (home) => ({ HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming') });

const CLIENT_ID = 'a1b2c3d4e5f6a7b8c9d0e1f2';
const SECRET = 'abcdef0123456789abcdef01234567';
const ACCESS = 'access-sandbox-11111111-2222-3333-4444-555555555555';
const PUBLIC = 'public-sandbox-66666666-7777-8888-9999-000000000000';
const LINK = 'link-sandbox-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const CARD = '4111111111111111';

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

function mockPlaid() {
  const got = [];
  const st = { mutated: false, accountsFail: false, removeFail: false };
  const d2 = daysAgo(2); const d3 = daysAgo(3);
  const tx = (id, o) => ({ transaction_id: id, account_id: 'acc2', iso_currency_code: 'USD', pending: false, date: d2, ...o });
  const pages = {
    '': { added: [
      tx('T1', { merchant_name: 'Starbucks', amount: 4.33, pending: true, personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' } }),
      tx('T2', { name: 'Transfer to savings', amount: 100, account_id: 'acc1', personal_finance_category: { primary: 'TRANSFER_OUT', detailed: 'TRANSFER_OUT_SAVINGS' } }),
    ], modified: [], removed: [], next_cursor: 'c1', has_more: true },
    c1: { added: [
      tx('T3', { merchant_name: 'Uber', amount: 6.33, date: d3, personal_finance_category: { primary: 'TRANSPORTATION', detailed: 'TRANSPORTATION_TAXIS_AND_RIDE_SHARES' } }),
      tx('T4', { merchant_name: 'Refund Co', amount: -20, personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_OTHER' } }),
      tx('T5', { merchant_name: 'Old Shop', amount: 9, date: daysAgo(60), personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_OTHER' } }),
      tx('T6', { merchant_name: null, name: `CARD PAYMENT ${CARD} STORE`, amount: 50, personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_OTHER' } }),
    ], modified: [], removed: [], next_cursor: 'c2', has_more: false, transactions_update_status: 'HISTORICAL_UPDATE_COMPLETE' },
    c2: {
      added: [
        tx('T1b', { merchant_name: 'Starbucks', amount: 4.5, pending: false, pending_transaction_id: 'T1', personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' } }),
        // Late history after the first cursor: 60 days back is before linked_at − 45 days, 40 is inside it.
        tx('T7', { merchant_name: 'Way Back', amount: 11, date: daysAgo(60), personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_OTHER' } }),
        tx('T8', { merchant_name: 'Recent Enough', amount: 12, date: daysAgo(40), personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_OTHER' } }),
      ],
      modified: [tx('T3', { merchant_name: 'Uber', amount: 7, date: d3, personal_finance_category: { primary: 'TRANSPORTATION', detailed: 'TRANSPORTATION_TAXIS_AND_RIDE_SHARES' } })],
      removed: [{ transaction_id: 'T1' }, { transaction_id: 'T6' }], next_cursor: 'c3', has_more: false,
    },
    c3: { added: [], modified: [], removed: [], next_cursor: 'c3', has_more: false },
  };
  // What Plaid hands over for an empty cursor once all of the above happened: every live
  // transaction as it is now (T1 posted as T1b, T3 at its new amount, T6 gone).
  const replay = { added: [...pages[''].added.filter((x) => x.transaction_id !== 'T1'), ...pages.c1.added.filter((x) => x.transaction_id !== 'T6' && x.transaction_id !== 'T3'), ...pages.c2.added, ...pages.c2.modified],
    modified: [], removed: [], next_cursor: 'c3', has_more: false };
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const body = b ? JSON.parse(b) : {};
      got.push({ url: req.url, id: req.headers['plaid-client-id'], secret: req.headers['plaid-secret'], body });
      res.setHeader('content-type', 'application/json');
      const fail = (status, code, msg, type = 'X') => { res.statusCode = status; res.end(JSON.stringify({ error_type: type, error_code: code, error_message: msg })); };
      if (req.headers['plaid-client-id'] !== CLIENT_ID || req.headers['plaid-secret'] !== SECRET) return fail(400, 'INVALID_API_KEYS', 'bad keys');
      switch (req.url) {
        case '/link/token/create': return res.end(JSON.stringify({ link_token: LINK, expiration: 'x' }));
        case '/item/public_token/exchange':
          if (body.public_token !== PUBLIC) return fail(400, 'INVALID_PUBLIC_TOKEN', 'bad');
          return res.end(JSON.stringify({ access_token: ACCESS, item_id: 'item-1' }));
        case '/accounts/get':
          if (st.accountsFail) return fail(400, 'ITEM_LOGIN_REQUIRED', `login required for ${body.access_token} with ${SECRET}`);
          return res.end(JSON.stringify({ item: { institution_id: 'ins_1' }, accounts: [
            { account_id: 'acc1', name: 'Plaid Checking', mask: '0000', type: 'depository', subtype: 'checking', balances: { current: 110, iso_currency_code: 'USD' } },
            { account_id: 'acc2', name: 'Plaid Credit Card', mask: '3333', type: 'credit', subtype: 'credit card', balances: { current: 410, iso_currency_code: 'USD' } },
          ] }));
        case '/institutions/get_by_id': return res.end(JSON.stringify({ institution: { name: 'First Platypus Bank' } }));
        case '/transactions/sync': {
          if (body.access_token !== ACCESS) return fail(400, 'INVALID_ACCESS_TOKEN', 'bad');
          const c = body.cursor || '';
          if (st.syncFail > 0) { st.syncFail -= 1; return fail(500, 'INTERNAL_SERVER_ERROR', 'try again', 'API_ERROR'); }
          if (c === '' && st.replay) return res.end(JSON.stringify(replay));
          if (c === 'c1' && !st.mutated) { st.mutated = true; return fail(400, 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION', 'changed'); }
          return res.end(JSON.stringify(pages[c] || pages.c3));
        }
        case '/item/remove': return st.removeFail ? fail(500, 'INTERNAL_SERVER_ERROR', 'try later') : res.end(JSON.stringify({ request_id: 'r' }));
        default: return fail(404, 'NOT_FOUND', 'no');
      }
    });
  });
  return { srv, got, st };
}

function cli(home, port) {
  return (args, { stdin = '', env = {} } = {}) => new Promise((resolve) => {
    const p = spawn(process.execPath, [SEC, ...args], { env: { ...process.env, ...homeEnv(home), XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', PLAID_CLIENT_ID: '', PLAID_SECRET: '', PLAID_ENV: '', SECRETARY_PLAID_API_URL: `http://127.0.0.1:${port}`, SECRETARY_PLAID_FAST: '1', ...env } });
    let o = ''; let e = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { e += d; });
    p.on('close', (code) => { let json = null; try { json = JSON.parse(o); } catch { /* not json */ } resolve({ code, out: o, err: e, json }); });
    p.stdin.end(stdin);
  });
}

function allText(dir) {
  let t = '';
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    t += e.isDirectory() ? allText(p) : fs.readFileSync(p, 'utf8');
  }
  return t;
}

// ---------- units ----------

test('plaid: host is fixed per environment; the test override only accepts this machine', () => {
  assert.equal(apiBase('sandbox', {}), 'https://sandbox.plaid.com');
  assert.equal(apiBase('production', {}), 'https://production.plaid.com');
  assert.throws(() => apiBase('development', {}), /sandbox, production/);
  assert.equal(apiBase('sandbox', { SECRETARY_PLAID_API_URL: 'http://127.0.0.1:4010/x' }), 'http://127.0.0.1:4010');
  const warn = process.stderr.write; process.stderr.write = () => true;
  try {
    for (const bad of ['https://evil.example', 'http://127.0.0.1.evil.example', 'http://user:pw@127.0.0.1:1', 'file:///etc/passwd', 'nonsense']) {
      assert.equal(apiBase('sandbox', { SECRETARY_PLAID_API_URL: bad }), HOSTS.sandbox, bad);
    }
  } finally { process.stderr.write = warn; }
});

test('plaid: credentials from env over pointer; secrets and tokens are scrubbed; digits masked', async () => {
  const ptr = { plaid_client_id: 'ptrid000000000000000', plaid_secret: 'ptrsecret00000000000', plaid_env: 'production' };
  assert.deepEqual(plaidCreds(ptr, {}).source, { client_id: 'pointer file', secret: 'pointer file', env: 'pointer file' });
  const c = plaidCreds(ptr, { PLAID_CLIENT_ID: CLIENT_ID, PLAID_ENV: 'sandbox' });
  assert.equal(c.clientId, CLIENT_ID); assert.equal(c.secret, 'ptrsecret00000000000'); assert.equal(c.env, 'sandbox');
  assert.equal(plaidCreds({}, {}).env, 'sandbox');
  const t = scrub(`id ${CLIENT_ID} secret ${SECRET} tok ${ACCESS} ${PUBLIC}`, [CLIENT_ID, SECRET]);
  for (const s of [CLIENT_ID, SECRET, ACCESS, PUBLIC]) assert.ok(!t.includes(s), t);
  assert.match(t, /access-sandbox-…/);
  assert.equal(maskDigits(`pay ${CARD} ok 2026-12-01 #12345`), 'pay •••• 1111 ok 2026-12-01 #12345');
  assert.equal(paymentLabel('Chase', { mask: '4417', name: 'Sapphire' }), 'Chase •••• 4417');
  assert.equal(paymentLabel('Chase', { mask: '123456789', name: 'Checking' }), 'Chase Checking', 'a mask that is not 2-4 digits is never written');
  // Network errors never echo the secret or token.
  const boom = createPlaid({ clientId: CLIENT_ID, secret: SECRET, base: 'http://127.0.0.1:1', fetch: async () => { throw new Error(`socket ${SECRET}`); } });
  await assert.rejects(boom.sync(ACCESS, ''), (e) => !e.message.includes(SECRET) && !e.message.includes(ACCESS));
});

test('plaid: category mapping (user map > detailed default > primary default) and skips', () => {
  const s = { ...defaultSettings(), plaid_category_map: ['FOOD_AND_DRINK_COFFEE=coffee', 'TRAVEL=trips'] };
  assert.equal(mapCategory('FOOD_AND_DRINK', 'FOOD_AND_DRINK_COFFEE', s), 'coffee');
  assert.equal(mapCategory('FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES', s), 'groceries');
  assert.equal(mapCategory('FOOD_AND_DRINK', 'FOOD_AND_DRINK_RESTAURANT', s), 'food');
  assert.equal(mapCategory('TRAVEL', 'TRAVEL_FLIGHTS', s), 'trips');
  assert.equal(mapCategory('SOMETHING_NEW', '', s), 'something_new');
  assert.equal(mapCategory('', '', s), 'uncategorized');
  const base = { transaction_id: 'x', amount: 5, date: '2026-12-01', merchant_name: 'M', personal_finance_category: { primary: 'TRANSFER_OUT', detailed: 'TRANSFER_OUT_ACCOUNT_TRANSFER' } };
  assert.equal(mapTransaction(base, { institution: 'B', settings: s }).skip, 'category');
  assert.equal(mapTransaction({ ...base, personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' } }, { institution: 'B', settings: s }).skip, 'category');
  assert.equal(mapTransaction({ ...base, personal_finance_category: null, amount: -5 }, { institution: 'B', settings: s }).skip, 'credit');
  const refund = mapTransaction({ ...base, personal_finance_category: null, amount: -5 }, { institution: 'B', settings: { ...s, plaid_include_credits: true } });
  assert.equal(refund.fields.amount, -5); assert.equal(refund.fields.refund, true);
  // Card refunds (#131): imported by default on a credit account, whatever the primary category;
  // payments onto the card and money into a bank account are not.
  const card = { account_id: 'c', type: 'credit' }; const bank = { account_id: 'b', type: 'depository' };
  const ref = (o = {}) => ({ ...base, amount: -25, merchant_name: 'Shop', personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_OTHER' }, ...o });
  const d = defaultSettings();
  assert.equal(d.plaid_include_refunds, true);
  assert.equal(mapTransaction(ref(), { institution: 'B', account: card, settings: d }).fields.refund, true);
  assert.equal(mapTransaction(ref({ personal_finance_category: { primary: 'TRANSFER_IN', detailed: 'TRANSFER_IN_OTHER_TRANSFER_IN' } }), { institution: 'B', account: card, settings: d }).fields.amount, -25, 'a refund filed as TRANSFER_IN is still a refund');
  assert.equal(mapTransaction(ref({ personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' } }), { institution: 'B', account: card, settings: d }).skip, 'category');
  assert.equal(mapTransaction(ref({ personal_finance_category: { primary: 'TRANSFER_IN', detailed: 'TRANSFER_IN_ACCOUNT_TRANSFER' } }), { institution: 'B', account: card, settings: d }).skip, 'category');
  assert.equal(mapTransaction(ref({ personal_finance_category: null, merchant_name: null, name: 'AUTOPAY PAYMENT - THANK YOU' }), { institution: 'B', account: card, settings: d }).skip, 'credit', 'a card payment by name is not a refund');
  assert.equal(mapTransaction(ref(), { institution: 'B', account: bank, settings: d }).skip, 'credit', 'money into a bank account needs plaid_include_credits');
  assert.equal(mapTransaction(ref(), { institution: 'B', account: card, settings: { ...d, plaid_include_refunds: false } }).skip, 'credit');
  assert.equal(mapTransaction(ref(), { institution: 'B', account: card, settings: { ...d, plaid_skip_categories: ['GENERAL_MERCHANDISE_OTHER'] } }).skip, 'category', 'a detailed category the user lists still wins');
  assert.notEqual(importRules(d), importRules({ ...d, plaid_include_refunds: false }));
  assert.equal(importRules(d), importRules({ ...d, plaid_skip_categories: [...d.plaid_skip_categories].reverse() }));
  assert.deepEqual(validateSettings({ ...defaultSettings(), plaid_category_map: ['FOOD_AND_DRINK=food'] }), []);
  for (const bad of [{ plaid_category_map: ['food=FOOD'] }, { plaid_skip_categories: ['transfer out'] }, { plaid_sync_days: 0 }, { plaid_country_codes: ['USA'] }]) {
    assert.ok(validateSettings({ ...defaultSettings(), ...bad }).some((e) => /plaid_/.test(e)), JSON.stringify(bad));
  }
});

test('plaid (#127): transient errors are retried with backoff, others are not, and the deadline holds', async () => {
  const res = (status, body) => ({ ok: status < 400, status, statusText: '', text: async () => JSON.stringify(body) });
  const plan = (answers) => { let i = 0; const calls = []; return { calls, fetch: async (url) => { calls.push(url); const a = answers[Math.min(i++, answers.length - 1)]; if (a instanceof Error) throw a; return a; } }; };
  const waits = [];
  const mk = (f, o = {}) => createPlaid({ clientId: CLIENT_ID, secret: SECRET, base: 'http://127.0.0.1:1', fetch: f.fetch, sleep: async (ms) => { waits.push(ms); }, ...o });
  // 500, then a network error, then success.
  const net = new Error('socket hang up');
  let p = plan([res(500, { error_type: 'API_ERROR', error_code: 'INTERNAL_SERVER_ERROR' }), net, res(200, { ok: 1 })]);
  assert.deepEqual(await mk(p).call('/x', {}), { ok: 1 });
  assert.equal(p.calls.length, 3); assert.deepEqual(waits.splice(0), [2000, 5000]);
  // An item error is not retried.
  p = plan([res(400, { error_type: 'ITEM_ERROR', error_code: 'ITEM_LOGIN_REQUIRED' })]);
  await assert.rejects(mk(p).call('/x', {}), (e) => e.code === 'ITEM_LOGIN_REQUIRED' && !isTransient(e));
  assert.equal(p.calls.length, 1);
  // A timeout is a TIMEOUT error, transient; after `retries` it gives up.
  const to = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  p = plan([to]);
  await assert.rejects(mk(p, { retries: 2, backoffMs: [0] }).call('/x', {}), (e) => e.code === 'TIMEOUT' && isTransient(e) && /didn't answer within/.test(e.message));
  assert.equal(p.calls.length, 3);
  // No retry that the deadline can't fit, and nothing starts past it.
  p = plan([res(503, {})]);
  const c = mk(p, { backoffMs: [5000] }); c.deadline = Date.now() + 3000;
  await assert.rejects(c.call('/x', {}), (e) => e.status === 503);
  assert.equal(p.calls.length, 1);
  c.deadline = Date.now() - 1;
  await assert.rejects(c.call('/x', {}), (e) => e.code === 'TIMEOUT');
  assert.ok(isTransient(new PlaidError(429, 'RATE_LIMIT', 'x')) && !isTransient(new Error('x')));
});

// ---------- link server ----------

function req(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: t }));
    });
    r.on('error', reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

test('plaid link server: one-time random path, Host and Origin checks, then 410', async () => {
  const seen = [];
  const link = createLinkServer({ linkToken: LINK, onSuccess: async (pt) => { seen.push(pt); if (pt === 'bad') throw new Error('nope'); return { linked: 'First Platypus Bank' }; } });
  const port = await listen(link.server, 0);
  const base = `/${link.pathToken}`;
  const origin = `http://127.0.0.1:${port}`;
  const post = (kind, body, headers = {}) => req(port, { method: 'POST', path: `${base}/${kind}`, headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    assert.ok(link.pathToken.length >= 32);
    assert.equal((await req(port, { path: '/' })).status, 404);
    assert.equal((await req(port, { path: '/wrong-token' })).status, 404);
    assert.equal((await req(port, { path: base, headers: { Host: 'evil.example' } })).status, 403);
    const page = await req(port, { path: base });
    assert.equal(page.status, 200);
    assert.match(page.body, /<script src="https:\/\/cdn\.plaid\.com\/link\/v2\/stable\/link-initialize\.js"><\/script>/);
    assert.ok(page.body.includes(JSON.stringify(LINK)));
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    const csp = page.headers['content-security-policy'];
    assert.match(csp, /script-src 'nonce-[^']+' https:\/\/cdn\.plaid\.com\/link\/v2\/stable\/link-initialize\.js/);
    assert.match(csp, /connect-src 'self' https:\/\/sandbox\.plaid\.com\//, 'Link may call the Plaid host of its environment');
    assert.match(csp, /frame-src https:\/\/cdn\.plaid\.com\//);
    assert.match(linkCsp('n', 'production'), /connect-src 'self' https:\/\/production\.plaid\.com\//);
    assert.ok(!/production/.test(csp));
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);

    assert.equal((await req(port, { method: 'POST', path: base })).status, 405);
    assert.equal((await post('success', { public_token: PUBLIC }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post('success', { public_token: PUBLIC }, { Origin: 'http://127.0.0.1:1' })).status, 403, 'another local port is another origin');
    assert.equal((await post('success', { public_token: PUBLIC }, { Origin: '' })).status, 403);
    assert.equal((await post('success', { public_token: PUBLIC }, { 'Content-Type': 'text/plain' })).status, 403);
    assert.equal((await post('success', { public_token: PUBLIC }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await post('success', { public_token: PUBLIC }, { Host: 'evil.example' })).status, 403);
    assert.equal((await req(port, { method: 'POST', path: `${base}/success`, headers: { Origin: origin, 'Content-Type': 'application/json' }, body: 'x'.repeat(20000) }).catch(() => ({ status: 413 }))).status, 413);
    assert.equal(seen.length, 0, 'nothing reached the exchange yet');

    const bad = await post('success', { public_token: 'bad' });
    assert.equal(bad.status, 502, 'a failed exchange can be retried');
    const ok = await post('success', { public_token: PUBLIC, institution: { name: 'X' } });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { ok: true, institution: 'First Platypus Bank' });
    assert.deepEqual(await link.done, { linked: 'First Platypus Bank' });
    assert.equal((await req(port, { path: base })).status, 410);
    assert.equal((await post('success', { public_token: PUBLIC })).status, 410);
    assert.deepEqual(seen, ['bad', PUBLIC]);
  } finally { link.server.close(); }
  assert.throws(() => createLinkServer({ linkToken: 'link-sandbox-"</script>', onSuccess: async () => ({}) }), /link_token/);
  assert.equal(sameOrigin({ headers: { host: 'localhost:5', origin: 'http://localhost:5', 'content-type': 'application/json' } }), true);
});

// ---------- end to end through sec ----------

test('sec plaid: keys, link, sync idempotency, pending → posted, removed, masking, unlink', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-plaid-'));
  const { srv, got, st } = mockPlaid();
  const port = await listen(srv, 0);
  const run = cli(home, port);
  const vault = path.join(home, 'V');
  const pointer = path.join(home, '.claude-secretary.json');
  const store = path.join(home, '.claude-secretary.plaid.json');
  const settingsFile = path.join(vault, 'Secretary', 'Settings.md');
  try {
    assert.equal((await run(['init', '--non-interactive', '--vault', vault, '--set', 'plaid_category_map=FOOD_AND_DRINK_COFFEE=coffee', '--set', 'plaid_sync_days=45', '--set', 'plaid_include_refunds=false'])).code, 0);

    // Not configured: every command that needs Plaid refuses, without a network call.
    for (const args of [['plaid', 'sync'], ['plaid', 'link'], ['plaid', 'accounts']]) {
      const r = await run(args);
      assert.equal(r.code, 1, args.join(' '));
      assert.match(r.err, /Plaid is not set up/);
    }
    assert.equal(got.length, 0);
    assert.equal((await run(['plaid', 'status'])).json.configured, false);

    // Keys: init --set validates and keeps them machine-local; stdin set; never in the vault or output.
    assert.equal((await run(['init', '--non-interactive', '--set', 'plaid_env=staging'])).code, 1);
    assert.equal((await run(['init', '--non-interactive', '--set', 'plaid_secret=has space'])).code, 1);
    assert.equal((await run(['init', '--non-interactive', '--set', `plaid_client_id=${CLIENT_ID}`, '--set', `plaid_secret=${SECRET}`, '--set', 'plaid_env=sandbox'])).code, 0);
    let ptr = JSON.parse(fs.readFileSync(pointer, 'utf8'));
    assert.equal(ptr.plaid_client_id, CLIENT_ID); assert.equal(ptr.plaid_secret, SECRET); assert.equal(ptr.plaid_env, 'sandbox');
    assert.equal((await run(['init', '--non-interactive', '--set', 'currency=USD'])).code, 0);
    ptr = JSON.parse(fs.readFileSync(pointer, 'utf8'));
    assert.equal(ptr.plaid_secret, SECRET, 're-running init keeps the keys');
    assert.equal((await run(['plaid', 'key', 'set'], { stdin: 'garbage' })).code, 1);
    const ks = await run(['plaid', 'key', 'set', '--env', 'sandbox'], { stdin: `${CLIENT_ID} ${SECRET}\n` });
    assert.equal(ks.code, 0, ks.err);
    for (const args of [['config'], ['check'], ['plaid', 'status']]) {
      const r = await run(args);
      assert.ok(!r.out.includes(SECRET) && !r.out.includes(CLIENT_ID), args.join(' '));
    }
    assert.equal((await run(['plaid', 'status'])).json.client_id, '…e1f2');

    // Link: run the real command, read the printed URL from stderr, post the public token like the page does.
    const child = await new Promise((resolve) => {
      const p = spawn(process.execPath, [SEC, 'plaid', 'link', '--timeout', '1'], { env: { ...process.env, ...homeEnv(home), XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', PLAID_CLIENT_ID: '', PLAID_SECRET: '', PLAID_ENV: '', SECRETARY_PLAID_API_URL: `http://127.0.0.1:${port}` } });
      let e = ''; let o = '';
      p.stdout.on('data', (d) => { o += d; });
      p.stderr.on('data', (d) => { e += d; const m = e.match(/http:\/\/127\.0\.0\.1:(\d+)(\/[A-Za-z0-9_-]+)/); if (m) resolve({ p, port: Number(m[1]), path: m[2], out: () => o, err: () => e }); });
    });
    const exited = new Promise((r) => child.p.on('close', r));
    const page = await req(child.port, { path: child.path });
    assert.equal(page.status, 200);
    const posted = await req(child.port, { method: 'POST', path: `${child.path}/success`, headers: { Origin: `http://127.0.0.1:${child.port}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ public_token: PUBLIC, institution: { name: 'Platypus' } }) });
    assert.equal(posted.status, 200, posted.body);
    assert.equal(await exited, 0, child.err());
    const linked = JSON.parse(child.out());
    assert.equal(linked.linked, 'First Platypus Bank');
    assert.deepEqual(linked.accounts.map((a) => a.mask), ['0000', '3333']);
    assert.ok(!child.out().includes(ACCESS) && !child.err().includes(ACCESS));
    assert.equal((await req(child.port, { path: child.path }).catch(() => ({ status: 0 }))).status, 0, 'the link server is gone');
    const lt = got.find((x) => x.url === '/link/token/create').body;
    assert.deepEqual(lt.products, ['transactions']);
    assert.deepEqual(lt.country_codes, ['US']);
    assert.equal(lt.transactions.days_requested, 45, 'plaid_sync_days is the history asked for at link time');
    assert.match(lt.user.client_user_id, /^csec-[0-9a-f]{24}$/);

    const saved = JSON.parse(fs.readFileSync(store, 'utf8'));
    assert.equal(saved.items.length, 1);
    assert.equal(saved.items[0].access_token, ACCESS);
    if (process.platform !== 'win32') assert.equal(fs.statSync(store).mode & 0o777, 0o600);

    // Dry run: shows what would happen, writes nothing, keeps the cursor. Also survives a mid-pagination change.
    const dry = await run(['plaid', 'sync', '--dry-run']);
    assert.equal(dry.code, 0, dry.err);
    assert.equal(dry.json.items[0].created, 3);
    assert.equal(st.mutated, true, 'the mutation error was retried from the original cursor');
    assert.equal(JSON.parse(fs.readFileSync(store, 'utf8')).items[0].cursor, '');
    assert.ok(!fs.existsSync(path.join(vault, 'Secretary', 'Expenses', daysAgo(2).slice(0, 7))) || !fs.readdirSync(path.join(vault, 'Secretary', 'Expenses', daysAgo(2).slice(0, 7))).length);

    // First sync: T1 (pending), T3, T6 become notes. T2 transfer, T4 refund (refunds off here), T5 older than 30 days are skipped.
    const s1 = await run(['plaid', 'sync']);
    assert.equal(s1.code, 0, s1.err);
    const r1 = s1.json.items[0];
    assert.equal(r1.created, 3);
    assert.deepEqual(r1.skipped, { category: 1, credit: 1, older_than_days: 1 });
    assert.equal(JSON.parse(fs.readFileSync(store, 'utf8')).items[0].cursor, 'c2', 'cursor persisted');
    const find = async () => (await run(['find', '--type', 'expense'])).json;
    let notes = await find();
    assert.equal(notes.length, 3);
    const byId = (id) => notes.find((n) => n.plaid_id === id);
    assert.equal(byId('T1').category, 'coffee', 'user map wins');
    assert.equal(byId('T1').pending, true);
    assert.equal(byId('T1').payment, 'First Platypus Bank •••• 3333');
    assert.equal(byId('T1').source, 'plaid');
    assert.equal(byId('T3').category, 'transport');
    assert.ok(byId('T6').vendor.includes('•••• 1111'));
    const vaultText = allText(vault);
    for (const s of [CARD, ACCESS, SECRET, CLIENT_ID, 'access-sandbox', 'item-1', 'cursor']) assert.ok(!vaultText.includes(s), s);

    // The user re-categorises T3 by hand; sync must not overwrite it.
    assert.equal((await run(['note', 'set', byId('T3').path, 'category=rides'])).code, 0);

    // Second sync: T1 posts as T1b (same note, new id, new amount); T3's amount changes; T6 is removed.
    // Late history: T7 (before linked_at − plaid_sync_days) is skipped even though the cursor is set; T8 is new.
    const s2 = await run(['plaid', 'sync']);
    assert.equal(s2.code, 0, s2.err);
    assert.equal(s2.json.items[0].created, 1);
    assert.deepEqual(s2.json.items[0].skipped, { older_than_days: 1 });
    assert.equal(s2.json.items[0].created_notes[0].vendor, 'Recent Enough');
    assert.equal(s2.json.items[0].updated, 2);
    assert.equal(s2.json.items[0].removed, 1);
    notes = await find();
    assert.equal(notes.length, 4, 'only T8 is new, nothing deleted');
    const t1 = notes.find((n) => n.plaid_pending_id === 'T1');
    assert.equal(t1.plaid_id, 'T1b'); assert.equal(t1.amount, 4.5); assert.equal(t1.pending, false); assert.equal(t1.category, 'coffee');
    assert.equal(byId('T3').amount, 7); assert.equal(byId('T3').category, 'rides');
    assert.equal(byId('T6').status, 'removed');
    assert.equal(notes.find((n) => n.plaid_id === 'T1b').path, t1.path);

    // Third and fourth syncs: nothing changes, nothing is rewritten.
    const before = allText(vault);
    for (let i = 0; i < 2; i++) {
      const s3 = await run(['plaid', 'sync']);
      assert.equal(s3.code, 0, s3.err);
      assert.deepEqual([s3.json.items[0].created, s3.json.items[0].updated, s3.json.items[0].removed], [0, 0, 0]);
    }
    assert.equal(allText(vault).replace(/\| plaid_sync .*\n/g, ''), before.replace(/\| plaid_sync .*\n/g, ''));

    // #127: Plaid's 5xx is tried again; one that keeps failing is a row with error/transient, exit 1
    // when no bank synced, and the store is left as it was. A sync already running is not doubled.
    st.syncFail = 2;
    const retried = await run(['plaid', 'sync']);
    assert.equal(retried.code, 0, retried.err);
    assert.equal(retried.json.items[0].created, 0);
    assert.equal(st.syncFail, 0);
    const storeNow = fs.readFileSync(store, 'utf8');
    st.syncFail = 99;
    const down = await run(['plaid', 'sync']);
    st.syncFail = 0;
    assert.equal(down.code, 1);
    assert.equal(down.json.failed, 1);
    assert.equal(down.json.items[0].transient, true);
    assert.match(down.json.items[0].error, /INTERNAL_SERVER_ERROR/);
    assert.match(down.json.items[0].fix, /next sync tries again/);
    assert.match(down.err, /Bank sync failed: First Platypus Bank/);
    assert.ok(!down.out.includes(ACCESS) && !down.out.includes(SECRET));
    assert.equal(fs.readFileSync(store, 'utf8'), storeNow, 'a failed bank keeps its cursor and last sync');
    fs.writeFileSync(`${store}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const busy = await run(['plaid', 'sync']);
    assert.equal(busy.code, 1);
    assert.match(busy.err, /Another bank sync is running/);
    fs.writeFileSync(`${store}.lock`, JSON.stringify({ pid: 999999999, at: Date.now() }));
    assert.equal((await run(['plaid', 'sync'])).code, 0, 'a lock left by a run that died is taken over');
    assert.ok(!fs.existsSync(`${store}.lock`), 'the lock is released');

    // Turning card refunds on (#131): the next sync reads the history again and picks up the refund
    // the earlier rule skipped (T4, on the card), once. Nothing else is made twice.
    assert.equal((await run(['init', '--non-interactive', '--set', 'plaid_include_refunds=true'])).code, 0);
    st.replay = true;
    const s5 = await run(['plaid', 'sync']);
    assert.equal(s5.code, 0, s5.err);
    assert.equal(s5.json.items[0].replayed, true);
    assert.equal(s5.json.items[0].created, 1);
    assert.equal(s5.json.items[0].created_notes[0].vendor, 'Refund Co');
    assert.equal(s5.json.items[0].created_notes[0].amount, -20);
    notes = await find();
    assert.equal(notes.length, 5);
    assert.equal(byId('T4').refund, true); assert.equal(byId('T4').category, 'shopping');
    assert.equal(byId('T6').status, 'removed', 'a removed note stays removed after the replay');
    assert.equal(JSON.parse(fs.readFileSync(store, 'utf8')).items[0].cursor, 'c3');
    const s6 = await run(['plaid', 'sync']);
    assert.equal(s6.json.items[0].replayed, undefined, 'same rules: no replay');
    assert.equal(s6.json.items[0].created, 0);
    const s7 = await run(['plaid', 'resync']);
    assert.equal(s7.code, 0, s7.err);
    assert.equal(s7.json.items[0].replayed, true);
    assert.equal(s7.json.items[0].created, 0, 'resync makes nothing twice');

    // Removed notes count nowhere; the summary and the dashboard see the posted amounts.
    const sum = await run(['expenses', 'summary', '--month', daysAgo(2).slice(0, 7)]);
    if (daysAgo(2).slice(0, 7) === daysAgo(3).slice(0, 7)) assert.equal(sum.json.totals_by_currency.USD, -8.5, 'the refund nets against the spending');
    // The Expenses page (read-only) shows when banks last synced, never a token; removed notes are hidden.
    {
      const keep = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SECRETARY_CONFIG: process.env.SECRETARY_CONFIG };
      Object.assign(process.env, { HOME: home, USERPROFILE: home }); delete process.env.SECRETARY_CONFIG;
      try {
        const ed = expensesData(loadConfig(), { month: daysAgo(2).slice(0, 7) });
        assert.equal(ed.bank_sync.linked, 1);
        assert.ok(ed.bank_sync.last_sync);
        assert.deepEqual(ed.bank_sync.institutions[0].accounts.map((a) => a.mask), ['0000', '3333']);
        assert.ok(!JSON.stringify(ed).includes(ACCESS) && !JSON.stringify(ed).includes('item-1'));
        assert.ok(ed.expenses.every((e) => e.vendor !== byId('T6').vendor), 'removed transactions are not listed');
        assert.ok(ed.expenses.some((e) => e.bank));
      } finally { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
    }
    const bd = await run(['briefing-data']);
    assert.equal(bd.json.bank_sync.linked, 1);
    assert.ok(bd.json.bank_sync.last_sync);
    assert.ok(!bd.out.includes(ACCESS));

    // Accounts: live, masked; a Plaid error that echoes the token and secret is scrubbed.
    const acc = await run(['plaid', 'accounts']);
    assert.equal(acc.code, 0, acc.err);
    assert.deepEqual(acc.json.items[0].accounts.map((a) => a.mask), ['0000', '3333']);
    st.accountsFail = true;
    const accFail = await run(['plaid', 'accounts']);
    assert.match(accFail.json.items[0].error, /ITEM_LOGIN_REQUIRED/);
    assert.ok(!accFail.out.includes(ACCESS) && !accFail.out.includes(SECRET));

    // Keys in Settings.md are ignored and flagged.
    const txt = fs.readFileSync(settingsFile, 'utf8').replace(/^---\n/, `---\nplaid_secret: ${SECRET}\n`);
    fs.writeFileSync(settingsFile, txt);
    const chk = await run(['check']);
    assert.ok(chk.json.problems.some((p) => /plaid_secret is in Settings\.md/.test(p)));
    assert.ok(!chk.out.includes(SECRET));
    assert.equal((await run(['init', '--non-interactive'])).code, 0);
    assert.ok(!fs.readFileSync(settingsFile, 'utf8').includes(SECRET), 'init drops it from the vault');

    // Unlink needs a yes, revokes at Plaid, forgets the token, keeps the notes.
    assert.equal((await run(['plaid', 'unlink', 'Nope Bank', '--confirmed'])).code, 1);
    assert.equal((await run(['plaid', 'unlink', 'first platypus'])).code, 4);
    // If Plaid can't revoke it (error, or the item belongs to the other environment), the only token is kept.
    st.removeFail = true;
    const nope = await run(['plaid', 'unlink', 'First Platypus Bank', '--confirmed']);
    assert.equal(nope.code, 1);
    assert.match(nope.err, /Not unlinked: Plaid did not confirm/);
    assert.ok(!nope.err.includes(ACCESS) && !nope.err.includes(SECRET));
    assert.equal(JSON.parse(fs.readFileSync(store, 'utf8')).items.length, 1);
    const otherEnv = await run(['plaid', 'unlink', 'First Platypus Bank', '--confirmed'], { env: { PLAID_ENV: 'production' } });
    assert.equal(otherEnv.code, 1);
    assert.match(otherEnv.err, /plaid_env "sandbox"/);
    assert.equal(JSON.parse(fs.readFileSync(store, 'utf8')).items.length, 1);
    // --forget drops it locally only with an explicit yes.
    assert.equal((await run(['plaid', 'unlink', 'First Platypus Bank', '--forget'])).code, 4);
    const storeBefore = fs.readFileSync(store, 'utf8');
    const forgot = await run(['plaid', 'unlink', 'First Platypus Bank', '--forget', '--confirmed']);
    assert.equal(forgot.code, 0, forgot.err);
    assert.equal(forgot.json.revoked_at_plaid, false);
    assert.match(forgot.json.warning, /dashboard\.plaid\.com/);
    assert.equal(JSON.parse(fs.readFileSync(store, 'utf8')).items.length, 0);
    fs.writeFileSync(store, storeBefore, { mode: 0o600 }); // put it back to test a normal unlink
    st.removeFail = false;
    const un = await run(['plaid', 'unlink', 'First Platypus Bank', '--confirmed']);
    assert.equal(un.code, 0, un.err);
    assert.equal(un.json.revoked_at_plaid, true);
    assert.equal(got.at(-1).url, '/item/remove');
    assert.equal(JSON.parse(fs.readFileSync(store, 'utf8')).items.length, 0);
    assert.equal((await find()).length, 5);
    assert.match((await run(['plaid', 'sync'])).err, /No bank linked/);

    // Every request went to the mock with the keys in headers, never in a URL.
    assert.ok(got.every((g) => !g.url.includes(SECRET) && !g.url.includes(ACCESS)));
    assert.ok(!fs.readFileSync(path.join(vault, 'Secretary', 'Log.md'), 'utf8').includes(ACCESS));
  } finally { srv.close(); }
});

test('plaid sync: notes follow organize_by and folder_expense; the month folder never changes', () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-plaid-org-'));
  const mk = (extra) => ({ vault, root: 'Secretary', rootDir: path.join(vault, 'Secretary'), settings: { ...defaultSettings(), timezone: 'UTC', ...extra } });
  const item = { institution: 'Bank', accounts: [{ account_id: 'a', mask: '9876', name: 'Card' }] };
  const tx = (id, date, amount = 3) => ({ transaction_id: id, account_id: 'a', amount, date, merchant_name: 'Cafe', personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' } });
  const tags = mk({ organize_by: 'tags' });
  assert.equal(applyTransactions(tags, item, { added: [tx('t1', '2026-11-30')] }).created[0].path, path.join('Secretary', 'Cafe 2026-11-30.md'));
  const mapped = mk({ folder_expense: 'Money' });
  const r = applyTransactions(mapped, item, { added: [tx('t2', '2026-12-01')] });
  assert.equal(r.created[0].path, path.join('Money', '2026-12', 'Cafe 2026-12-01.md'));
  // A date change updates the property in place; the note is never moved.
  const r2 = applyTransactions(mapped, item, { modified: [tx('t2', '2026-11-29', 3.5)] });
  assert.deepEqual(r2.updated[0].changed.sort(), ['amount', 'date']);
  const file = path.join(vault, 'Money', '2026-12', 'Cafe 2026-12-01.md');
  assert.ok(fs.existsSync(file));
  assert.match(fs.readFileSync(file, 'utf8'), /payment: .*Bank •••• 9876/);
});

test('init: per-inbox Resend keys and Plaid keys share one pointer-only path', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-plaid-init-'));
  const run = cli(home, 9);
  const vault = path.join(home, 'V');
  const pointer = path.join(home, '.claude-secretary.json');
  const settingsFile = path.join(vault, 'Secretary', 'Settings.md');
  const WORK = 're_WorkInbox_1234567890';
  const ptr = () => JSON.parse(fs.readFileSync(pointer, 'utf8'));
  const r = await run(['init', '--non-interactive', '--vault', vault,
    '--set', 'email_inboxes=personal, work', '--set', 'inbox_personal_provider=connector', '--set', 'inbox_personal_addresses=me@gmail.com',
    '--set', 'inbox_work_provider=resend', '--set', 'inbox_work_from=Me <me@example.com>', '--set', 'inbox_work_addresses=me@example.com',
    '--set', `resend_api_key_work=${WORK}`,
    '--set', `plaid_client_id=${CLIENT_ID}`, '--set', `plaid_secret=${SECRET}`, '--set', 'plaid_env=production']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([ptr().resend_api_key_work, ptr().plaid_client_id, ptr().plaid_secret, ptr().plaid_env], [WORK, CLIENT_ID, SECRET, 'production']);
  const vaultSettings = fs.readFileSync(settingsFile, 'utf8');
  for (const v of [WORK, CLIENT_ID, SECRET, 'plaid_env']) assert.ok(!vaultSettings.includes(v), v);

  // A later init keeps both kinds, plus other keys in the pointer it doesn't manage.
  fs.writeFileSync(pointer, JSON.stringify({ ...ptr(), some_future_key: 'kept' }));
  assert.equal((await run(['init', '--non-interactive', '--set', 'currency=EUR'])).code, 0);
  assert.deepEqual([ptr().resend_api_key_work, ptr().plaid_secret, ptr().plaid_env, ptr().some_future_key], [WORK, SECRET, 'production', 'kept']);

  // '' removes one secret and leaves the others.
  assert.equal((await run(['init', '--non-interactive', '--set', 'resend_api_key_work='])).code, 0);
  assert.ok(!('resend_api_key_work' in ptr()));
  assert.equal(ptr().plaid_secret, SECRET);
  assert.equal((await run(['init', '--non-interactive', '--set', 'plaid_secret='])).code, 0);
  assert.ok(!('plaid_secret' in ptr()));
  assert.equal(ptr().plaid_client_id, CLIENT_ID);

  // Pasted into Settings.md by hand: ignored, flagged, and never printed.
  fs.writeFileSync(settingsFile, fs.readFileSync(settingsFile, 'utf8').replace(/^---\n/, `---\nplaid_client_id: ${CLIENT_ID}\nresend_api_key_work: ${WORK}\nplaid_env: sandbox\n`));
  const chk = await run(['check']);
  for (const k of ['plaid_client_id', 'resend_api_key_work']) assert.ok(chk.json.problems.some((p) => p.startsWith(`${k} is in Settings.md`)), k);
  const cfgOut = (await run(['config'])).out;
  assert.ok(!cfgOut.includes(WORK) && !cfgOut.includes(CLIENT_ID) && !cfgOut.includes('plaid_env'));
  assert.equal((await run(['plaid', 'status'])).json.env, 'production', 'plaid_env in the vault never overrides this computer');
});
