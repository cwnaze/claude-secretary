// Email inboxes and the providers behind them.
//
// An inbox is { name, provider, from, addresses, server }. Settings.md holds them as flat
// keys (frontmatter is flat), e.g.
//   email_inboxes: [personal, work]
//   inbox_personal_provider: connector        # Claude reads/sends with an email MCP tool
//   inbox_personal_addresses: [me@gmail.com]
//   inbox_personal_server: claude_ai_Gmail    # optional: which MCP server is this account
//   inbox_work_provider: resend               # `sec email` talks to the API directly
//   inbox_work_from: Me <me@my-domain.com>
//   email_default_inbox: work
// With no `email_inboxes`, the legacy single `email_backend` (+ `resend_from`) is read as one
// inbox named "default", so older Settings.md files keep working unchanged.
//
// API providers (API_BACKENDS) give a client with send / listReceived / getReceived and a
// status that never includes a secret. Connector inboxes are handled by Claude through MCP
// tools, where the guard hook gates sends. To add a provider, add an entry here and its name
// to PROVIDERS.

import { createResend, resendKey, redactKey, validKey, KEY_FIELD } from './resend.mjs';
import { updatePointer } from './pointer.mjs';

export const PROVIDERS = ['connector', 'resend'];
export const INBOX_FIELDS = ['provider', 'from', 'addresses', 'server', 'url'];
export const INBOX_NAME = /^[a-z][a-z0-9_]{0,31}$/;
export const LEGACY_INBOX = 'default';
// inbox_<name>_<field>; the name may contain "_", the field is matched from the end.
const INBOX_KEY = new RegExp(`^inbox_([a-z][a-z0-9_]{0,31})_(${INBOX_FIELDS.join('|')})$`);

export const isInboxKey = (k) => INBOX_KEY.test(k);
export const parseInboxKey = (k) => { const m = INBOX_KEY.exec(k); return m ? { name: m[1], field: m[2] } : null; };
export const inboxKey = (name, field) => `inbox_${name}_${field}`;

const listOf = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
const str = (v) => (v === undefined || v === null ? '' : String(v).trim());

// Bare address from "Name <a@b.c>" or "a@b.c", lowercased.
export function bareAddress(a) {
  const s = str(a); const m = s.match(/<([^<>]+)>\s*$/);
  return (m ? m[1] : s).trim().toLowerCase();
}

// Whether settings use the multi-inbox keys (otherwise the legacy single backend applies).
export const usesInboxList = (s) => listOf(s.email_inboxes).length > 0;

export function inboxes(s) {
  if (usesInboxList(s)) {
    return [...new Set(listOf(s.email_inboxes))].map((name) => ({
      name,
      provider: str(s[inboxKey(name, 'provider')]) || 'connector',
      from: str(s[inboxKey(name, 'from')]),
      addresses: listOf(s[inboxKey(name, 'addresses')]),
      server: str(s[inboxKey(name, 'server')]),
      url: str(s[inboxKey(name, 'url')]),
    }));
  }
  const b = str(s.email_backend) || 'connector';
  if (b === 'none') return [];
  return [{ name: LEGACY_INBOX, provider: b, from: b === 'resend' ? str(s.resend_from) : '', addresses: [], server: '', legacy: true }];
}

// Where "Open in inbox" goes (#149): the inbox's own url (https only), else Gmail for a Gmail
// connector inbox (signed in as its first address when it has one), else nothing.
export const safeInboxUrl = (u) => { try { const x = new URL(String(u)); return x.protocol === 'https:' && !x.username && !x.password ? x.href : null; } catch { return null; } };
export function inboxLink(i) {
  if (i.url) return safeInboxUrl(i.url);
  const gmail = i.provider === 'gmail' || (i.provider === 'connector' && /gmail/i.test(i.server || (i.legacy ? 'gmail' : '')));
  if (!gmail) return null;
  const who = i.addresses?.[0] ? encodeURIComponent(String(i.addresses[0]).replace(/^.*<|>.*$/g, '').trim()) : '0';
  return `https://mail.google.com/mail/u/${who}/#inbox`;
}

export function defaultInbox(s) {
  const all = inboxes(s);
  const want = str(s.email_default_inbox);
  return all.find((i) => i.name === want) || all[0] || null;
}

// Every address that is the user's own: my_emails plus each inbox's addresses and sender.
export function ownAddresses(s) {
  const out = listOf(s.my_emails).map(bareAddress);
  for (const i of inboxes(s)) {
    for (const a of i.addresses) out.push(bareAddress(a));
    if (i.from) out.push(bareAddress(i.from));
  }
  return [...new Set(out.filter((a) => a.includes('@')))];
}

export function validateInboxes(s) {
  const errs = [];
  if (!usesInboxList(s)) return errs;
  const names = listOf(s.email_inboxes);
  const seen = new Set();
  for (const n of names) {
    if (!INBOX_NAME.test(n)) errs.push(`email_inboxes: "${n}" must be lowercase letters, digits or _ (starting with a letter, at most 32)`);
    // "default" is the legacy single inbox, whose key is the shared resend_api_key every inbox falls back to.
    else if (n === LEGACY_INBOX) errs.push(`email_inboxes: "${LEGACY_INBOX}" is reserved for the single email_backend inbox; pick another name`);
    if (seen.has(n)) errs.push(`email_inboxes: "${n}" is listed twice`);
    seen.add(n);
  }
  for (const i of inboxes(s)) {
    if (!INBOX_NAME.test(i.name)) continue;
    if (!PROVIDERS.includes(i.provider)) errs.push(`${inboxKey(i.name, 'provider')} must be ${PROVIDERS.join(' or ')}`);
    if (i.from && !validAddr(i.from)) errs.push(`${inboxKey(i.name, 'from')} must be an email address, e.g. "Your Name <you@your-domain.com>"`);
    if (i.provider === 'resend' && !i.from) errs.push(`inbox ${i.name} uses resend and needs ${inboxKey(i.name, 'from')} (the address to send from, on a domain verified in Resend)`);
    for (const a of i.addresses) if (!validAddr(a)) errs.push(`${inboxKey(i.name, 'addresses')}: "${a}" is not an email address`);
    if (i.server && !/^[A-Za-z0-9_.-]{1,64}$/.test(i.server)) errs.push(`${inboxKey(i.name, 'server')} must be an MCP server name (letters, digits, _ . -)`);
    if (i.url && !safeInboxUrl(i.url)) errs.push(`${inboxKey(i.name, 'url')} must be an https:// link to your mail app`);
  }
  const d = str(s.email_default_inbox);
  if (d && !names.includes(d)) errs.push(`email_default_inbox "${d}" is not one of email_inboxes (${names.join(', ')})`);
  return errs;
}

const validAddr = (a) => {
  const s = str(a); const m = s.match(/^[^<>]*<([^<>]+)>$/);
  return /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(m ? m[1].trim() : s);
};

// ---------- secrets ----------
// Per-inbox API keys live in the pointer file as resend_api_key_<inbox> (or env
// RESEND_API_KEY_<INBOX>), never in Settings.md. An inbox without its own key uses the shared
// RESEND_API_KEY / resend_api_key (one Resend account can serve several domains).
export const SECRET_KEY = /^resend_api_key(_[a-z][a-z0-9_]{0,31})?$/;
export const isSecretKey = (k) => SECRET_KEY.test(k);
export const inboxSecretField = (name) => (name && name !== LEGACY_INBOX ? `resend_api_key_${name}` : 'resend_api_key');

export function inboxKeyFor(pointer, inbox, env = process.env) {
  if (inbox && !inbox.legacy && inbox.name !== LEGACY_INBOX) {
    const envName = `RESEND_API_KEY_${inbox.name.toUpperCase()}`;
    if (env[envName]) return { key: String(env[envName]).trim(), source: `env ${envName}` };
    const f = inboxSecretField(inbox.name);
    if (pointer?.[f]) return { key: String(pointer[f]).trim(), source: `pointer file (${f})` };
  }
  return resendKey(pointer, env);
}

// Every Resend key this machine knows (to scrub them all from output).
export function allKeys(pointer, env = process.env) {
  const out = [];
  for (const [k, v] of Object.entries(pointer || {})) if (isSecretKey(k) && v) out.push(String(v).trim());
  for (const [k, v] of Object.entries(env)) if (/^RESEND_API_KEY(_[A-Z0-9_]+)?$/.test(k) && v) out.push(String(v).trim());
  return out;
}

// The pointer-file field an inbox's key goes in. No name: the shared key. A named inbox must use
// Resend (connector inboxes have no key).
export function keyFieldFor(s, name) {
  if (name === undefined || name === null || name === '') return KEY_FIELD;
  const i = pickInbox(s, name, { api: false });
  if (i.provider !== 'resend') throw new Error(`inbox "${i.name}" uses ${i.provider}, which has no API key`);
  return inboxSecretField(i.legacy ? '' : i.name);
}

// Stores (or with key null, removes) a Resend key on this computer only. Returns the redacted key.
export function storeInboxKey(cfg, name, key) {
  const field = keyFieldFor(cfg.settings, name);
  if (key === null) {
    updatePointer(cfg.pointerPath, (p) => { delete p[field]; return p; });
    return { key: 'removed', field };
  }
  const k = String(key || '').trim();
  if (!validKey(k)) throw new Error('That does not look like a Resend API key (re_…). Nothing was saved.');
  updatePointer(cfg.pointerPath, (p) => ({ ...p, [field]: k }));
  return { key: redactKey(k), field };
}

// ---------- draft-only mode ----------
// email_mode: draft_only locks email to drafts: nothing in the secretary can send, whatever
// permission_send_email says. Any value other than "normal" counts as draft_only, so a typo fails
// closed. It changes only through the paths every setting uses (Settings.md, `sec init --set`,
// the wizard, the dashboard's Settings page), never through `sec note` or the dashboard chat.
export const EMAIL_MODES = ['normal', 'draft_only'];
export const emailDraftOnly = (s) => String(s?.email_mode ?? 'normal').trim().toLowerCase() !== 'normal';
export const DRAFT_ONLY_MESSAGE = 'email_mode is "draft_only": the secretary never sends email, so nothing was sent. Save a draft instead (the email tool\'s drafts, or `sec email draft`). To allow sending again, change email_mode in Settings (the dashboard\'s Settings page, Settings.md, or `sec init` in your own terminal), then permission_send_email still applies.';
export class DraftOnlyError extends Error {
  constructor(message = DRAFT_ONLY_MESSAGE) { super(message); this.exitCode = 3; this.code = 'draft_only'; }
}
export function assertCanSendEmail(s) { if (emailDraftOnly(s)) throw new DraftOnlyError(); }

export const API_BACKENDS = {
  resend: {
    from: (inbox) => inbox.from,
    status: (cfg, inbox) => {
      const { key, source } = inboxKeyFor(cfg.pointer, inbox);
      return { from: inbox.from || '', key: key ? redactKey(key) : '', key_source: source };
    },
    // send() checks draft-only itself, so no caller can reach the API with the lock on.
    client: (cfg, inbox, opts = {}) => {
      const c = createResend({ key: inboxKeyFor(cfg.pointer, inbox).key, ...opts });
      return { ...c, send: (...args) => { assertCanSendEmail(cfg.settings); return c.send(...args); } };
    },
    key: (cfg, inbox) => inboxKeyFor(cfg.pointer, inbox).key,
  },
};

export const isApiInbox = (i) => !!API_BACKENDS[i.provider];

function noApiError(s, inbox) {
  if (inbox) {
    return new Error(inbox.provider === 'connector'
      ? `${inbox.legacy ? 'email_backend is "connector"' : `inbox "${inbox.name}" uses the connector`}: use the connected email tool (Gmail, Outlook…)${inbox.server ? ` (${inbox.server})` : ''} instead of \`sec email\`.`
      : `inbox "${inbox.name}" uses "${inbox.provider}", which \`sec email\` can't use. Options: ${Object.keys(API_BACKENDS).join(', ')} (set with /secretary:setup).`);
  }
  return new Error(inboxes(s).length
    ? 'No inbox that `sec email` can use: every inbox uses the connector, so use the connected email tool (Gmail, Outlook…) instead.'
    : `email_backend is "${s.email_backend}": no email backend that \`sec email\` can use. Options: ${Object.keys(API_BACKENDS).join(', ')} (set with /secretary:setup).`);
}

// The inbox a command acts on. `name` from --inbox; otherwise email_default_inbox, which must be
// API-backed (a connector default is never swapped for another inbox). With no default set: the
// first inbox if API-backed, else the only API inbox; with several, asks for --inbox.
export function pickInbox(s, name, { api = true } = {}) {
  const all = inboxes(s);
  if (name !== undefined && name !== true && str(name)) {
    const i = all.find((x) => x.name === str(name));
    if (!i) throw new Error(`No inbox "${name}". Inboxes: ${all.map((x) => x.name).join(', ') || 'none'}`);
    if (api && !isApiInbox(i)) throw noApiError(s, i);
    return i;
  }
  if (!api) return defaultInbox(s);
  const want = str(s.email_default_inbox);
  const chosen = want && all.find((x) => x.name === want);
  if (chosen) {
    if (isApiInbox(chosen)) return chosen;
    throw new Error(`The default inbox "${chosen.name}" uses the connector: send through the connected email tool${chosen.server ? ` (${chosen.server})` : ''}, or pass --inbox <name> to send from another inbox.`);
  }
  const d = defaultInbox(s);
  if (d && isApiInbox(d)) return d;
  const apis = all.filter(isApiInbox);
  if (apis.length === 1) return apis[0];
  if (!apis.length) throw noApiError(s, all.length === 1 ? all[0] : null);
  throw new Error(`Several inboxes can send (${apis.map((x) => x.name).join(', ')}): pick one with --inbox, or set email_default_inbox.`);
}

// Kept for callers of the single-backend API (PR #37): the backend of the default API inbox.
export function apiBackend(s) { return API_BACKENDS[pickInbox(s).provider]; }

// Public description of an inbox (no secrets).
export function describeInbox(cfg, i) {
  const d = { name: i.name, provider: i.provider, addresses: i.addresses };
  if (i.from) d.from = i.from;
  if (i.server) d.server = i.server;
  if (i.legacy) d.legacy = true;
  if (isApiInbox(i)) Object.assign(d, API_BACKENDS[i.provider].status(cfg, i));
  return d;
}

// A received email belongs to an inbox with addresses only when one of them is a recipient.
// Inboxes without addresses take everything their key can see.
export function addressedTo(inbox, email) {
  if (!inbox.addresses.length) return true;
  const mine = new Set(inbox.addresses.map(bareAddress));
  return [...listOf(email.to), ...listOf(email.cc)].some((a) => mine.has(bareAddress(a)));
}
