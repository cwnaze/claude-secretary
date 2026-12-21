// Bank and card transactions through Plaid (#7): `sec plaid link|sync|accounts|status|unlink`.
// Zero dependencies: global fetch (Node 18.17+).
//
// Everything Plaid-specific that could unlock someone's bank data stays on this computer:
// - client_id / secret / environment: $PLAID_CLIENT_ID / $PLAID_SECRET / $PLAID_ENV, or
//   plaid_client_id / plaid_secret / plaid_env in the pointer file (~/.claude-secretary.json, 600).
// - access tokens and sync cursors: a separate 600 file next to the pointer
//   (~/.claude-secretary.plaid.json), written atomically. Never Settings.md, never a note.
// Vault notes only get what a paper receipt would show: merchant, amount, date, category and
// "<institution> •••• <last 4>". Plaid's `mask` is the last 2-4 digits; full account, routing
// and card numbers are never requested (no Auth product) and any long digit run is masked.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pointerPath, ConfirmError } from './config.mjs';
import { updatePointer } from './pointer.mjs';
import { createNote, setFields, findNotes, logAction } from './vault.mjs';
import { todayIn, addDays, formatLocal } from './tz.mjs';

export const ENVS = ['sandbox', 'production'];
export const HOSTS = { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' };
export const CRED_FIELDS = { client_id: 'plaid_client_id', secret: 'plaid_secret', env: 'plaid_env' };
export const LINK_SCRIPT = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';

// ---------- credentials ----------

const clean = (v) => String(v ?? '').trim();
// Plaid client ids are 24 hex characters and secrets 30; accept a little more so a format
// change doesn't lock anyone out, but never quotes, spaces or newlines (they go in headers).
export const validClientId = (v) => /^[A-Za-z0-9_-]{16,64}$/.test(clean(v));
export const validSecret = (v) => /^[A-Za-z0-9_-]{16,128}$/.test(clean(v));
export const validEnv = (v) => ENVS.includes(clean(v));

// Env vars first (a shell profile or CI box can override), then the pointer file. Each value
// is looked up on its own, so PLAID_ENV=sandbox can flip a machine with stored production keys.
export function plaidCreds(pointer, env = process.env) {
  const pick = (envKey, field) => (clean(env[envKey]) ? [clean(env[envKey]), `env ${envKey}`] : clean(pointer?.[field]) ? [clean(pointer[field]), 'pointer file'] : ['', 'none']);
  const [clientId, idSrc] = pick('PLAID_CLIENT_ID', CRED_FIELDS.client_id);
  const [secret, secSrc] = pick('PLAID_SECRET', CRED_FIELDS.secret);
  const [envName, envSrc] = pick('PLAID_ENV', CRED_FIELDS.env);
  return { clientId, secret, env: envName || 'sandbox', source: { client_id: idSrc, secret: secSrc, env: envName ? envSrc : 'default' } };
}

// "…a1b2": shows which one is set, nothing usable.
export const redactId = (v) => (clean(v) ? `…${clean(v).slice(-4)}` : '');

const TOKEN_RE = /\b(access|public|link)-(sandbox|development|production)-[A-Za-z0-9-]{4,}/g;
// Removes credentials and tokens from any text before it is printed or logged.
export function scrub(text, secrets = []) {
  let t = String(text ?? '');
  for (const s of secrets) if (s && String(s).length >= 6) t = t.split(String(s)).join(redactId(s));
  return t.replace(TOKEN_RE, (_, kind, env) => `${kind}-${env}-…`);
}

export function plaidStatus(pointer, env = process.env) {
  const c = plaidCreds(pointer, env);
  return {
    env: c.env, configured: !!(c.clientId && c.secret),
    client_id: redactId(c.clientId) || 'MISSING', secret: c.secret ? `set (${redactId(c.secret)})` : 'MISSING', source: c.source,
  };
}

export function requireCreds(cfg, env = process.env) {
  const c = plaidCreds(cfg.pointer, env);
  if (!c.clientId || !c.secret) {
    throw new Error('Plaid is not set up on this computer. Get a client_id and secret at dashboard.plaid.com (Developers → Keys), then run '
      + '`sec plaid key set --env sandbox|production` and paste "<client_id> <secret>" on stdin (or set PLAID_CLIENT_ID and PLAID_SECRET). Never put them in Settings.md.');
  }
  if (!validEnv(c.env)) throw new Error(`plaid_env "${c.env}" must be one of ${ENVS.join(', ')}`);
  if (!validClientId(c.clientId) || !validSecret(c.secret)) throw new Error('The stored Plaid client_id or secret is malformed; store them again with `sec plaid key set`.');
  return c;
}

// Stores this computer's keys in the pointer file (mode 600), never the vault. Returns only
// what is safe to show: the client id's last four characters, and that a secret is set.
export function storePlaidKeys(cfg, { clientId, secret, env }) {
  const id = clean(clientId); const sec = clean(secret); const e = clean(env);
  if (!validClientId(id) || !validSecret(sec)) throw new Error('That does not look like a Plaid client_id and secret (dashboard.plaid.com → Developers → Keys). Nothing was saved.');
  if (!validEnv(e)) throw new Error(`env must be ${ENVS.join(' or ')}`);
  updatePointer(cfg.pointerPath, (p) => ({ ...p, [CRED_FIELDS.client_id]: id, [CRED_FIELDS.secret]: sec, [CRED_FIELDS.env]: e }));
  return { client_id: redactId(id), secret: 'set', env: e };
}

export function clearPlaidKeys(cfg) {
  updatePointer(cfg.pointerPath, (p) => { for (const k of Object.values(CRED_FIELDS)) delete p[k]; return p; });
  return { plaid_keys: 'removed' };
}

// ---------- API client ----------

export class PlaidError extends Error {
  constructor(status, code, message, type = '') { super(message); this.status = status; this.code = code; this.type = type; }
}

// Errors worth trying again (#127): no answer or a dropped connection, a rate limit, Plaid's own 5xx,
// and Plaid errors of type API_ERROR, INSTITUTION_ERROR or RATE_LIMIT_EXCEEDED. Item errors
// (ITEM_LOGIN_REQUIRED, ITEM_LOCKED…) and bad requests are not: they need the user or a code fix.
export const RETRY_TYPES = ['API_ERROR', 'INSTITUTION_ERROR', 'RATE_LIMIT_EXCEEDED'];
export function isTransient(e) {
  if (!(e instanceof PlaidError)) return false;
  if (e.code === 'NETWORK' || e.code === 'TIMEOUT') return true;
  if (e.status === 429 || e.status >= 500) return true;
  return RETRY_TYPES.includes(e.type);
}
// What the user can do about an error that isn't transient, if anything.
export function errorFix(e) {
  if (['ITEM_LOGIN_REQUIRED', 'ITEM_LOCKED', 'PENDING_DISCONNECT', 'ACCESS_NOT_GRANTED', 'INSUFFICIENT_CREDENTIALS'].includes(e?.code)) {
    return 'The bank needs you to sign in again: run `sec plaid link` (and unlink the old one).';
  }
  return undefined;
}

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

// $SECRETARY_PLAID_API_URL points the client at a local mock (tests). Requests carry the secret,
// so only http(s) on this machine is accepted; anything else is ignored with a warning.
export function apiBase(envName, env = process.env) {
  const v = clean(env.SECRETARY_PLAID_API_URL);
  if (v) {
    try {
      const u = new URL(v);
      if (/^https?:$/.test(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && !u.username && !u.password) return u.origin;
    } catch { /* not a URL */ }
    process.stderr.write('warning: SECRETARY_PLAID_API_URL ignored (only http://127.0.0.1, localhost or [::1] are allowed); using Plaid\n');
  }
  if (!HOSTS[envName]) throw new Error(`plaid_env "${envName}" must be one of ${ENVS.join(', ')}`);
  return HOSTS[envName];
}

// timeoutMs: one request's limit. retries / backoffMs: transient errors are tried again (#127).
// deadline (ms since epoch, settable later on the client): no request or retry starts after it, and a
// request never runs past it, so a whole sync can finish inside a caller's time budget.
export function createPlaid({ clientId, secret, env = 'sandbox', fetch: fetchImpl = globalThis.fetch, base = null, extraSecrets = [], timeoutMs = 30000, retries = 3, backoffMs = [2000, 5000, 10000], sleep = sleepReal, now = Date.now } = {}) {
  if (!clientId || !secret) throw new Error('No Plaid client_id/secret');
  if (typeof fetchImpl !== 'function') throw new Error('This Node has no fetch; Node 18.17 or newer is needed');
  const root = String(base || apiBase(env)).replace(/\/+$/, '');
  const hide = (t, more = []) => scrub(t, [clientId, secret, ...extraSecrets, ...more]);
  const client = { deadline: null };
  const left = () => (client.deadline ? client.deadline - now() : Infinity);

  async function once(pathname, body) {
    let res;
    const limit = Math.max(1000, Math.min(timeoutMs, left()));
    try {
      res = await fetchImpl(root + pathname, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'PLAID-CLIENT-ID': clientId, 'PLAID-SECRET': secret, 'User-Agent': 'claude-secretary' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(limit),
      });
    } catch (e) {
      if (e?.name === 'TimeoutError') throw new PlaidError(0, 'TIMEOUT', `Plaid didn't answer within ${Math.round(limit / 1000)} s`);
      throw new PlaidError(0, 'NETWORK', hide(`Could not reach Plaid: ${e.message}`, [body.access_token]));
    }
    let raw;
    try { raw = await res.text(); } catch (e) { throw new PlaidError(0, 'NETWORK', hide(`Plaid stopped mid-answer: ${e.message}`, [body.access_token])); }
    let data = null; try { data = raw ? JSON.parse(raw) : null; } catch { /* not json */ }
    if (!res.ok) {
      const code = data?.error_code || 'HTTP_ERROR';
      const msg = data?.display_message || data?.error_message || raw.slice(0, 300) || res.statusText;
      throw new PlaidError(res.status, code, hide(`Plaid ${res.status} ${code}: ${msg}`, [body.access_token, body.public_token]), String(data?.error_type || ''));
    }
    return data || {};
  }

  async function call(pathname, body = {}) {
    for (let attempt = 0; ; attempt++) {
      if (left() <= 0) throw new PlaidError(0, 'TIMEOUT', 'Ran out of time for the bank sync');
      try { return await once(pathname, body); } catch (e) {
        if (!isTransient(e) || attempt >= retries) throw e;
        const wait = backoffMs[Math.min(attempt, backoffMs.length - 1)] ?? 0;
        if (wait + 1000 > left()) throw e;
        await sleep(wait);
      }
    }
  }

  return Object.assign(client, {
    call,
    linkToken: ({ userId, countryCodes = ['US'], daysRequested = 90, accessToken } = {}) => call('/link/token/create', {
      client_name: 'Claude Secretary', language: 'en', country_codes: countryCodes, user: { client_user_id: userId },
      ...(accessToken ? { access_token: accessToken } : { products: ['transactions'], transactions: { days_requested: daysRequested } }),
    }),
    exchange: (publicToken) => call('/item/public_token/exchange', { public_token: publicToken }),
    accounts: (accessToken) => call('/accounts/get', { access_token: accessToken }),
    institution: (institutionId, countryCodes = ['US']) => call('/institutions/get_by_id', { institution_id: institutionId, country_codes: countryCodes }),
    sync: (accessToken, cursor, count = 500) => call('/transactions/sync', { access_token: accessToken, ...(cursor ? { cursor } : {}), count }),
    remove: (accessToken) => call('/item/remove', { access_token: accessToken }),
  });
}

export function clientFor(cfg, opts = {}) {
  const c = requireCreds(cfg);
  // Tests against the local mock (SECRETARY_PLAID_API_URL) skip the retry waits.
  const fast = process.env.SECRETARY_PLAID_FAST === '1' && !!clean(process.env.SECRETARY_PLAID_API_URL) ? { backoffMs: [0], timeoutMs: 3000 } : {};
  return createPlaid({ clientId: c.clientId, secret: c.secret, env: c.env, ...fast, ...opts });
}

// ---------- machine-local store (access tokens, cursors) ----------

export function storePath() {
  const p = pointerPath();
  return p.endsWith('.json') ? `${p.slice(0, -5)}.plaid.json` : `${p}.plaid.json`;
}

export function readStore() {
  const p = storePath();
  let s = null;
  if (fs.existsSync(p)) {
    try { s = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { throw new Error(`Could not parse ${p}: ${e.message}`); }
  }
  s = s && typeof s === 'object' ? s : {};
  if (!Array.isArray(s.items)) s.items = [];
  return s;
}

export function writeStore(store) {
  const p = storePath();
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, p);
  return p;
}

// A random, stable id per computer for Plaid's client_user_id. Not tied to any personal data.
export function userId(store) {
  if (!store.user_id) store.user_id = `csec-${crypto.randomBytes(12).toString('hex')}`;
  return store.user_id;
}

// Safe to print or show on the dashboard: no tokens, no item cursors.
export function publicItem(it) {
  return {
    institution: it.institution, env: it.env, linked_at: it.linked_at, last_sync: it.last_sync || null,
    accounts: (it.accounts || []).map((a) => ({ name: a.name, mask: a.mask || null, type: a.type, subtype: a.subtype || undefined })),
    last_result: it.last_result || undefined,
  };
}

export function plaidSummary() {
  let store;
  try { store = readStore(); } catch { return null; }
  if (!store.items.length) return null;
  const syncs = store.items.map((i) => i.last_sync).filter(Boolean).sort();
  return { linked: store.items.length, last_sync: syncs.at(-1) || null, institutions: store.items.map(publicItem) };
}

export function findItems(store, ref) {
  const r = clean(ref).toLowerCase();
  if (!r) return [];
  return store.items.filter((i) => [i.institution, i.institution_id, i.item_id].some((v) => v && String(v).toLowerCase() === r))
    .concat(store.items.filter((i) => String(i.institution || '').toLowerCase().includes(r)))
    .filter((v, i, a) => a.indexOf(v) === i);
}

// ---------- privacy ----------

// Any run of 7+ digits (spaces or dashes allowed between them) becomes "•••• 1234". Dates stay.
export const maskDigits = (v) => String(v ?? '').replace(/\d[\d -]{5,}\d/g, (m) => {
  const d = m.replace(/\D/g, '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(m)) return m;
  return d.length >= 7 ? `•••• ${d.slice(-4)}` : m;
});
const oneLine = (v, max = 80) => maskDigits(String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, max);
export const safeMask = (m) => (/^\d{2,4}$/.test(clean(m)) ? clean(m) : '');

export function paymentLabel(institution, account) {
  const inst = oneLine(institution || 'Bank', 40);
  const mask = safeMask(account?.mask);
  if (mask) return `${inst} •••• ${mask}`;
  return account?.name ? `${inst} ${oneLine(account.name, 30)}` : inst;
}

// ---------- categories ----------

// Plaid personal_finance_category → the lowercase budget categories the expenses skill uses.
// The user's plaid_category_map ("PLAID_CATEGORY=category") wins; detailed beats primary.
export const DEFAULT_CATEGORY_MAP = {
  FOOD_AND_DRINK: 'food', FOOD_AND_DRINK_GROCERIES: 'groceries',
  GENERAL_MERCHANDISE: 'shopping', HOME_IMPROVEMENT: 'home', RENT_AND_UTILITIES: 'utilities', RENT_AND_UTILITIES_RENT: 'rent',
  TRANSPORTATION: 'transport', TRAVEL: 'travel', ENTERTAINMENT: 'entertainment', PERSONAL_CARE: 'personal', MEDICAL: 'health',
  GENERAL_SERVICES: 'services', GENERAL_SERVICES_EDUCATION: 'school', GENERAL_SERVICES_INSURANCE: 'insurance',
  GOVERNMENT_AND_NON_PROFIT: 'government', GOVERNMENT_AND_NON_PROFIT_DONATIONS: 'gifts', BANK_FEES: 'fees', LOAN_PAYMENTS: 'loans',
  INCOME: 'income', TRANSFER_IN: 'transfer', TRANSFER_OUT: 'transfer',
};

const listOf = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
export const CATEGORY_ENTRY = /^([A-Z][A-Z0-9_]*)\s*=\s*([a-z0-9][a-z0-9_ -]{0,40})$/;

export function categoryMap(settings) {
  const m = {};
  for (const e of listOf(settings.plaid_category_map)) { const x = CATEGORY_ENTRY.exec(e); if (x) m[x[1]] = x[2].trim(); }
  return m;
}

export function mapCategory(primary, detailed, settings) {
  const user = categoryMap(settings);
  const p = clean(primary).toUpperCase(); const d = clean(detailed).toUpperCase();
  return user[d] || user[p] || DEFAULT_CATEGORY_MAP[d] || DEFAULT_CATEGORY_MAP[p] || (p ? p.toLowerCase() : 'uncategorized');
}

// ---------- transaction → expense note ----------

const r2 = (x) => Math.round(x * 100) / 100;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Money coming back to a credit card that isn't a refund: paying the card off, or moving money
// onto it. These stay out even when refunds are imported (#131).
export const CARD_NOT_REFUND = ['LOAN_PAYMENTS_CREDIT_CARD_PAYMENT', 'TRANSFER_IN_ACCOUNT_TRANSFER'];
const PAYMENT_NAME = /\b(payment|autopay|auto pay|thank you|online pmt|pymt|balance transfer)\b/i;

// Is this negative amount a refund to a credit card? Plaid amounts are negative when money comes in;
// on a card that is a refund or a payment. Payments are told apart by category, else by name.
export function isCardRefund(tx, account) {
  if (!(Number(tx.amount) < 0) || clean(account?.type).toLowerCase() !== 'credit') return false;
  const primary = clean(tx.personal_finance_category?.primary).toUpperCase();
  const detailed = clean(tx.personal_finance_category?.detailed).toUpperCase();
  if (CARD_NOT_REFUND.includes(detailed) || primary === 'LOAN_PAYMENTS') return false;
  return !PAYMENT_NAME.test(`${tx.merchant_name || ''} ${tx.name || ''}`);
}

export function mapTransaction(tx, { institution, account, settings }) {
  const amount = Number(tx.amount);
  if (!Number.isFinite(amount)) return { skip: 'no_amount' };
  const primary = clean(tx.personal_finance_category?.primary);
  const detailed = clean(tx.personal_finance_category?.detailed);
  const skips = listOf(settings.plaid_skip_categories).map((s) => s.toUpperCase());
  // A card refund (#131) is imported by default (plaid_include_refunds) whatever its primary category:
  // Plaid can file a merchant refund under TRANSFER_IN, which the default skip list holds to keep
  // transfers out. Only a detailed category the user listed in plaid_skip_categories still skips it.
  const refund = isCardRefund(tx, account) && settings.plaid_include_refunds !== false;
  if (refund) {
    if (detailed && skips.includes(detailed.toUpperCase())) return { skip: 'category' };
  } else {
    if ((primary && skips.includes(primary.toUpperCase())) || (detailed && skips.includes(detailed.toUpperCase()))) return { skip: 'category' };
    // Plaid amounts are positive for money out. Other money in (pay, deposits) is left out unless asked for.
    if (amount < 0 && settings.plaid_include_credits !== true) return { skip: 'credit' };
  }
  const date = [tx.authorized_date, tx.date].map(clean).find((d) => DATE.test(d));
  if (!date) return { skip: 'no_date' };
  const vendor = oneLine(tx.merchant_name || tx.name || 'Unknown merchant') || 'Unknown merchant';
  const fields = {
    date, vendor, amount: r2(amount),
    currency: clean(tx.iso_currency_code || tx.unofficial_currency_code || settings.currency || 'USD').toUpperCase().slice(0, 8),
    category: mapCategory(primary, detailed, settings),
    payment: paymentLabel(institution, account),
    reimbursable: false,
    source: 'plaid',
    plaid_id: clean(tx.transaction_id),
    pending: tx.pending === true,
    plaid_category: primary || undefined,
    plaid_category_detailed: detailed || undefined,
  };
  if (amount < 0) fields.refund = true;
  if (tx.pending_transaction_id) fields.plaid_pending_id = clean(tx.pending_transaction_id);
  return { fields, title: `${vendor} ${date}` };
}

const same = (a, b) => String(a ?? '') === String(b ?? '');

// What changed between a note and a fresh mapping. Category follows Plaid only while the note
// still has the category Plaid gave it, so a category the user picked by hand is never overwritten.
export function diffNote(note, fields, settings) {
  const d = {};
  for (const k of ['date', 'currency', 'plaid_id', 'plaid_pending_id']) if (fields[k] !== undefined && !same(note[k], fields[k])) d[k] = fields[k];
  if (Number(note.amount) !== fields.amount) d.amount = fields.amount;
  if (String(note.pending === true || note.pending === 'true') !== String(fields.pending)) d.pending = fields.pending;
  if (!same(note.plaid_category, fields.plaid_category) || !same(note.plaid_category_detailed, fields.plaid_category_detailed)) {
    if (same(note.category, mapCategory(note.plaid_category, note.plaid_category_detailed, settings)) && !same(note.category, fields.category)) d.category = fields.category;
    d.plaid_category = fields.plaid_category;
    d.plaid_category_detailed = fields.plaid_category_detailed;
  }
  if (String(note.status) === 'removed') d.status = undefined; // it came back
  return d;
}

// Applies one item's added/modified/removed lists to the vault. Never deletes: a transaction
// Plaid removes is marked `status: removed`, and summaries skip those notes.
// History Plaid is asked for when a bank is linked: plaid_sync_days, at least Plaid's 30, at most 730.
export const daysRequested = (settings) => Math.min(730, Math.max(30, Math.trunc(Number(settings.plaid_sync_days) || 30)));

// Oldest date a NEW note may have. Plaid keeps delivering history for a while after linking, and
// that late history arrives after the first cursor, so the window is anchored to when the bank was
// linked, not to the first sync: linked_at − plaid_sync_days. `--days N` replaces it for one run.
export function cutoffFor(item, settings, { days = null, now = Date.now() } = {}) {
  const today = todayIn(settings.timezone, now);
  if (days !== null && days !== undefined) return addDays(today, -Number(days));
  const linked = /^\d{4}-\d{2}-\d{2}/.test(String(item.linked_at || '')) ? String(item.linked_at).slice(0, 10) : today;
  return addDays(linked, -Number(settings.plaid_sync_days ?? 30));
}

export function applyTransactions(cfg, item, { added = [], modified = [], removed = [] }, { cutoff = null, dryRun = false } = {}) {
  const s = cfg.settings;
  const byId = new Map();
  for (const n of findNotes(cfg, { type: 'expense' })) {
    if (n.plaid_id) byId.set(String(n.plaid_id), n);
    if (n.plaid_pending_id && !byId.has(String(n.plaid_pending_id))) byId.set(String(n.plaid_pending_id), n);
  }
  const accounts = new Map((item.accounts || []).map((a) => [a.account_id, a]));
  const res = { created: [], updated: [], removed: [], unchanged: 0, skipped: {} };
  const skip = (why) => { res.skipped[why] = (res.skipped[why] || 0) + 1; };
  const superseded = new Set();

  for (const tx of [...added, ...modified]) {
    const id = clean(tx.transaction_id);
    if (!id) { skip('no_id'); continue; }
    if (tx.pending_transaction_id) superseded.add(clean(tx.pending_transaction_id));
    const m = mapTransaction(tx, { institution: item.institution, account: accounts.get(tx.account_id), settings: s });
    const existing = byId.get(id) || (tx.pending_transaction_id && byId.get(clean(tx.pending_transaction_id)));
    if (m.skip) { skip(m.skip); continue; }
    if (!existing) {
      if (cutoff && m.fields.date < cutoff) { skip('older_than_days'); continue; }
      if (m.fields.refund && /^TRANSFER_IN/i.test(m.fields.plaid_category || '')) {
        // A refund Plaid filed as money coming in: give it the category of the last purchase from the
        // same merchant, so it nets against that category's spending instead of sitting in "transfer".
        const buy = latestPurchase(byId, m.fields.vendor);
        if (buy) m.fields.category = String(buy.category);
      }
      let rel = `(dry run) ${m.title}`;
      if (!dryRun) {
        const f = createNote(cfg, { type: 'expense', title: m.title, fields: m.fields, body: noteBody(m.fields, item.institution) });
        rel = path.relative(cfg.vault, f);
        byId.set(id, { ...m.fields, path: rel });
      }
      res.created.push({ path: rel, vendor: m.fields.vendor, amount: m.fields.amount, currency: m.fields.currency, date: m.fields.date, category: m.fields.category, pending: m.fields.pending });
      continue;
    }
    const d = diffNote(existing, m.fields, s);
    if (!Object.keys(d).length) { res.unchanged++; continue; }
    if (!dryRun) setFields(cfg, existing.path, d);
    const after = { ...existing, ...d };
    byId.set(id, after);
    res.updated.push({ path: existing.path, changed: Object.keys(d) });
  }
  for (const r of removed) {
    const id = clean(r?.transaction_id ?? r);
    if (!id || superseded.has(id)) continue; // a pending transaction that posted: the note was updated above
    const n = byId.get(id);
    if (!n || !same(n.plaid_id, id) || String(n.status) === 'removed') continue;
    if (!dryRun) setFields(cfg, n.path, { status: 'removed' });
    res.removed.push({ path: n.path, vendor: n.vendor });
  }
  return res;
}

// The newest non-refund expense note from `vendor` (case-insensitive), from the notes already read.
function latestPurchase(byId, vendor) {
  const v = clean(vendor).toLowerCase();
  let best = null;
  for (const n of new Set(byId.values())) {
    if (String(n.refund) === 'true' || String(n.status) === 'removed' || !n.category) continue;
    if (clean(n.vendor).toLowerCase() !== v) continue;
    if (!best || String(n.date) > String(best.date)) best = n;
  }
  return best;
}

// The settings that decide which transactions become notes. A sync stores them per bank; when they
// change (or a bank was synced by a version without them), the next sync reads that bank's history
// again from the start, so transactions an earlier rule skipped are picked up (#131). Notes already
// made are matched by plaid_id, so nothing is made twice.
export function importRules(settings) {
  const cats = listOf(settings.plaid_skip_categories).map((s) => s.toUpperCase()).sort();
  return `v1|refunds:${settings.plaid_include_refunds !== false}|credits:${settings.plaid_include_credits === true}|skip:${cats.join(',')}`;
}

function noteBody(f, institution) {
  return `# ${f.vendor}\n\nImported from ${oneLine(institution || 'your bank', 40)} through Plaid (\`sec plaid sync\`). `
    + 'Sync keeps the amount, date and pending state current; change the category or add notes freely.\n';
}

// Pulls every page of /transactions/sync from the item's saved cursor. Plaid asks clients to
// restart from the original cursor if the data changes mid-pagination.
export async function fetchChanges(client, item, { fromStart = false } = {}) {
  const start = fromStart ? '' : item.cursor || '';
  for (let attempt = 0; attempt < 3; attempt++) {
    let cursor = start; const added = []; const modified = []; const removed = []; let status;
    try {
      for (let page = 0; page < 200; page++) {
        const r = await client.sync(item.access_token, cursor);
        added.push(...(r.added || [])); modified.push(...(r.modified || [])); removed.push(...(r.removed || []));
        status = r.transactions_update_status;
        if (!r.next_cursor && r.has_more) throw new Error('Plaid returned has_more without a cursor');
        cursor = r.next_cursor || cursor;
        if (!r.has_more) return { added, modified, removed, cursor, status };
      }
      throw new Error('Too many pages from /transactions/sync');
    } catch (e) {
      if (e.code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION') continue;
      throw e;
    }
  }
  throw new PlaidError(0, 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION', 'Plaid kept changing during sync; try again in a minute.');
}

// One sync at a time on this computer (#127): the bank job and a brief can both run `sec plaid sync`,
// and two runs from the same cursor would make the same notes twice. A lock left by a run that died
// (its pid gone, or older than 15 minutes) is taken over.
export const LOCK_STALE_MS = 15 * 60000;
export function lockPath() { return `${storePath()}.lock`; }
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
export function takeLock(now = Date.now()) {
  const p = lockPath();
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(p, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now }));
      fs.closeSync(fd);
      return () => { try { const h = JSON.parse(fs.readFileSync(p, 'utf8')); if (h.pid === process.pid) fs.rmSync(p, { force: true }); } catch { /* gone */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let held = null; try { held = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* half-written or gone */ }
      const stale = !held || !Number.isInteger(held.pid) || !alive(held.pid) || now - Number(held.at || 0) > LOCK_STALE_MS;
      if (!stale) throw new PlaidError(0, 'SYNC_RUNNING', 'Another bank sync is running on this computer; this one was skipped.');
      fs.rmSync(p, { force: true });
    }
  }
  throw new PlaidError(0, 'SYNC_RUNNING', 'Another bank sync is running on this computer; this one was skipped.');
}

// budgetMs (#127): the whole sync, every bank, finishes inside this (it runs inside a Bash tool call
// with a 2-minute limit). A bank that fails, or that the budget doesn't reach, is reported in its own
// row with `error`, `transient` and `fix`; the other banks still sync. Throws only for setup problems.
export const SYNC_BUDGET_MS = 90000;
export async function syncAll(cfg, { client, ref = null, days = null, dryRun = false, resync = false, now = Date.now(), budgetMs = SYNC_BUDGET_MS } = {}) {
  const env = plaidCreds(cfg.pointer).env;
  const store = readStore();
  let items = ref ? findItems(store, ref) : store.items;
  if (ref && !items.length) throw new Error(`No linked institution matches "${ref}". See \`sec plaid status\`.`);
  const other = items.filter((i) => (i.env || 'sandbox') !== env);
  items = items.filter((i) => (i.env || 'sandbox') === env);
  if (!items.length) {
    throw new Error(store.items.length
      ? `No linked institutions for plaid_env "${env}" (${other.length} linked in another environment). Switch plaid_env or run \`sec plaid link\`.`
      : 'No bank linked yet: run `sec plaid link` first.');
  }
  const results = [];
  const rules = importRules(cfg.settings);
  const release = dryRun ? () => {} : takeLock();
  if (client && budgetMs) client.deadline = Date.now() + budgetMs;
  try {
    for (const item of items) {
      // Read the whole history again when asked (`sec plaid resync`), or when the import rules changed
      // since this bank's last sync: a cursor never returns a transaction it already handed over.
      const replay = resync || (!!item.cursor && item.import_rules !== rules);
      let ch;
      try { ch = await fetchChanges(client, item, { fromStart: replay }); } catch (e) {
        const transient = isTransient(e);
        results.push({
          institution: item.institution, error: scrub(e.message, [item.access_token]), code: e.code || undefined, transient,
          fix: errorFix(e) ?? (transient ? `Plaid was slow or unreachable; nothing changed for this bank (last sync: ${item.last_sync || 'never'}). The next sync tries again.` : undefined),
        });
        continue;
      }
      const cutoff = cutoffFor(item, cfg.settings, { days, now });
      const r = applyTransactions(cfg, item, ch, { cutoff, dryRun });
      const counts = { created: r.created.length, updated: r.updated.length, removed: r.removed.length, unchanged: r.unchanged, skipped: r.skipped };
      if (!dryRun) {
        // Re-read: a link or another sync may have written the store meanwhile.
        const fresh = readStore();
        const it = fresh.items.find((i) => i.item_id === item.item_id);
        if (it) { it.cursor = ch.cursor; it.import_rules = rules; it.last_sync = formatLocal(now, cfg.settings.timezone); it.last_result = counts; writeStore(fresh); }
        if (r.created.length || r.updated.length || r.removed.length) {
          logAction(cfg, { action: 'plaid_sync', target: oneLine(item.institution, 40), summary: `${counts.created} new, ${counts.updated} updated, ${counts.removed} removed` });
        }
      }
      const credits = r.skipped.credit || 0;
      results.push({
        institution: item.institution, ...counts, oldest_new: cutoff, update_status: ch.status || undefined,
        replayed: replay || undefined,
        skipped_note: credits ? `${credits} incoming payment${credits === 1 ? '' : 's'} (pay, deposits or other money in) not added: plaid_include_credits is off.` : undefined,
        created_notes: r.created.slice(0, 50), updated_notes: r.updated.slice(0, 50), removed_notes: r.removed.slice(0, 50),
        note: ch.status === 'NOT_READY' ? 'Plaid is still pulling history for this bank; sync again in a few minutes.' : undefined,
      });
    }
  } finally { release(); }
  const failed = results.filter((r) => r.error).length;
  return { dry_run: dryRun || undefined, env, items: results, failed: failed || undefined, other_env: other.length ? other.map((i) => i.institution) : undefined };
}

// Revokes a linked bank at Plaid and forgets it here (expense notes stay). The access token is the
// only way to revoke, so it is kept unless revoking worked or `forget` says to drop it anyway.
// Always needs `confirmed`: ConfirmError otherwise.
export async function unlinkItem(cfg, ref, { confirmed = false, forget = false, client = null } = {}) {
  const creds = plaidCreds(cfg.pointer);
  const hits = findItems(readStore(), ref);
  if (!clean(ref)) throw new Error('Name the bank to unlink.');
  if (!hits.length) throw new Error(`No linked institution matches "${ref}". See \`sec plaid status\`.`);
  if (hits.length > 1) throw new Error(`"${ref}" matches ${hits.length} links (${hits.map((h) => h.institution).join(', ')}). Use the exact name.`);
  const it = hits[0];
  if (confirmed !== true) {
    throw new ConfirmError(forget
      ? `--forget deletes this computer's only access token for ${it.institution} even if Plaid can't revoke it (it then stays connected at Plaid until removed at dashboard.plaid.com). Get the user's yes, then re-run with --confirmed.`
      : `This revokes the secretary's access to ${it.institution} at Plaid and forgets it on this computer (expense notes stay). Get the user's yes, then re-run with --confirmed.`);
  }
  let revoked = false; let problem = null;
  if ((it.env || 'sandbox') !== creds.env) problem = `${it.institution} was linked in plaid_env "${it.env}", but this computer is set to "${creds.env}"; switch plaid_env (and its keys) to revoke it`;
  else if (!creds.clientId || !creds.secret) problem = 'no Plaid keys are set here (`sec plaid key set`)';
  else {
    try { await (client || clientFor(cfg)).remove(it.access_token); revoked = true; } catch (e) { problem = `Plaid did not confirm the removal (${scrub(e.message, [creds.clientId, creds.secret])})`; }
  }
  if (!revoked && !forget) throw new Error(`Not unlinked: ${problem}. The bank stays linked and its token is kept. Fix that and retry, or re-run with --forget --confirmed to drop it from this computer only (then remove it at dashboard.plaid.com).`);
  const warning = revoked ? undefined : `Forgotten on this computer only: ${problem}. Remove the connection at dashboard.plaid.com.`;
  const fresh = readStore();
  fresh.items = fresh.items.filter((i) => i.item_id !== it.item_id);
  writeStore(fresh);
  logAction(cfg, { action: 'plaid_unlink', target: it.institution, summary: revoked ? 'access revoked' : 'forgotten locally' });
  return { unlinked: it.institution, revoked_at_plaid: revoked, warning, note: 'Expense notes from this bank were kept.' };
}

// ---------- linking ----------

export const validPublicToken = (t) => /^public-(sandbox|development|production)-[A-Za-z0-9-]{8,128}$/.test(clean(t));
export const validLinkToken = (t) => /^link-(sandbox|development|production)-[A-Za-z0-9-]{8,128}$/.test(clean(t));

// Exchanges a public_token from Link, looks up the accounts and institution name, and saves the
// item to the machine-local store. Returns only what is safe to print.
export async function completeLink(cfg, client, publicToken, { countryCodes = ['US'], hintName = '', now = Date.now() } = {}) {
  if (!validPublicToken(publicToken)) throw new Error('Link returned an unexpected token');
  const ex = await client.exchange(publicToken);
  if (!ex.access_token || !ex.item_id) throw new Error('Plaid did not return an access token');
  const acc = await client.accounts(ex.access_token);
  let institution = '';
  const instId = acc.item?.institution_id || null;
  if (instId) { try { institution = (await client.institution(instId, countryCodes)).institution?.name || ''; } catch { /* name is cosmetic */ } }
  institution = oneLine(institution || hintName || 'Bank', 60);
  const accounts = (acc.accounts || []).map((a) => ({
    account_id: clean(a.account_id), name: oneLine(a.official_name || a.name || a.type, 60), mask: safeMask(a.mask),
    type: clean(a.type), subtype: clean(a.subtype) || undefined,
  }));
  const store = readStore();
  const env = plaidCreds(cfg.pointer).env;
  const item = { item_id: ex.item_id, env, access_token: ex.access_token, institution_id: instId, institution, accounts, cursor: '', linked_at: formatLocal(now, cfg.settings.timezone), last_sync: null };
  const prev = store.items.findIndex((i) => i.item_id === ex.item_id);
  const dupes = store.items.filter((i) => i.item_id !== ex.item_id && instId && i.institution_id === instId && i.env === env).map((i) => i.institution);
  if (prev >= 0) store.items[prev] = { ...store.items[prev], ...item, cursor: store.items[prev].cursor || '', linked_at: store.items[prev].linked_at || item.linked_at };
  else store.items.push(item);
  writeStore(store);
  logAction(cfg, { action: 'plaid_link', target: institution, summary: `${accounts.length} account(s): ${accounts.map((a) => paymentLabel(institution, a)).join(', ')}` });
  return {
    linked: institution, env, accounts: accounts.map((a) => ({ name: a.name, mask: a.mask || null, type: a.type, subtype: a.subtype })),
    warning: dupes.length ? `${institution} was already linked; Plaid bills each link. Unlink the old one with \`sec plaid unlink "${institution}"\` if it is a duplicate.` : undefined,
  };
}
