// The dashboard's mail client for API inboxes (Resend today): conversations built from received
// and sent mail, a reading view, and the mailbox state Resend doesn't keep (read, starred,
// archived, trashed, snoozed).
//
// - Mail is read from the provider on demand and kept in memory only (lists ~30 s, bodies until
//   evicted). Nothing from a message is written to the vault or to disk.
// - The mailbox state is this computer's, in ~/.cache/claude-secretary/mailbox-state.json (600),
//   keyed by the vault root and the provider's message id. It never touches the vault, and
//   changing it sends nothing, so no permission gate applies.
// - Sending goes through sendEmail(), the code `sec email send` runs: draft-only refuses,
//   permission_send_email gates it (checkGate: off refuses, ask needs the page's confirm step),
//   each send is a Log.md row. Drafts go through draftEmail(), the code `sec email draft` runs.
// - Inbound mail is written by strangers. Its HTML is cleaned here and the page shows it in a
//   sandboxed frame with no scripts; remote images stay off until the user asks for them.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cacheDir } from './calendar.mjs';
import { inboxes, isApiInbox, API_BACKENDS, addressedTo, ownAddresses, bareAddress, pickInbox, emailDraftOnly, allKeys, defaultInbox } from './email.mjs';
import { buildSendPayload, scrub, validAddress, addrList, ResendError } from './resend.mjs';
import { normSubject } from './replied.mjs';
import { checkGate, permission } from './config.mjs';
import { createNote, logAction, setFields } from './vault.mjs';
import { heldNote, markDraft, HeldError } from './held.mjs';

export class MailError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const str = (v) => (v === undefined || v === null ? '' : String(v));
const listOf = (v) => (Array.isArray(v) ? v : v ? String(v).split(',') : []).map((x) => String(x).trim()).filter(Boolean);
export const toMs = (v) => { const t = Date.parse(str(v).replace(' ', 'T').replace(/\+00$/, 'Z')); return Number.isNaN(t) ? 0 : t; };
const iso = (v) => { const t = toMs(v); return t ? new Date(t).toISOString() : null; };

// "Ana Ruiz <ana@x.co>" → { name: 'Ana Ruiz', address: 'ana@x.co' }
export function parseAddress(a) {
  const s = str(a).trim();
  const m = s.match(/^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/);
  if (m) return { name: m[1].trim(), address: m[2].trim().toLowerCase() };
  return { name: '', address: s.toLowerCase() };
}

// ---------- mailbox state ----------
// { [rootDir]: { seeded: ms, m: { [id]: { r: readAt, s: 1, a: 1, t: 1, z: snoozeUntil } } } }
// Mail older than two days before the first visit counts as read, so a new inbox page doesn't
// open with years of "unread" mail.
const MAX_STATE = 20000;
const stateFile = () => path.join(cacheDir(), 'mailbox-state.json');
function readStateFile() {
  try { const d = JSON.parse(fs.readFileSync(stateFile(), 'utf8')); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; } catch { return {}; }
}
function writeStateFile(all) {
  const f = stateFile(); const tmp = `${f}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
  fs.renameSync(tmp, f);
  try { fs.chmodSync(f, 0o600); } catch { /* best effort */ }
}
export function mailState(cfg, now = Date.now()) {
  const all = readStateFile();
  let mine = all[cfg.rootDir];
  if (!mine || typeof mine !== 'object' || typeof mine.seeded !== 'number') {
    mine = { seeded: now, m: {} };
    all[cfg.rootDir] = mine;
    try { writeStateFile(all); } catch { /* read-only cache: state just isn't kept */ }
  }
  if (!mine.m || typeof mine.m !== 'object') mine.m = {};
  return mine;
}

const READ_BEFORE_MS = 2 * 86400000;
// The effective flags of one message.
export function flagsOf(st, msg, now = Date.now()) {
  const x = st.m[msg.id] || {};
  const snoozed = typeof x.z === 'number' && x.z > now;
  const woke = typeof x.z === 'number' && x.z <= now;
  let read;
  if (msg.kind === 'sent' || msg.from_self) read = true;
  else if (typeof x.r === 'number') read = x.r > 0 && !(woke && x.r < x.z);
  else read = toMs(msg.created_at) < st.seeded - READ_BEFORE_MS && !woke;
  return { read, starred: !!x.s, archived: !!x.a && !woke, trashed: !!x.t, snoozed_until: snoozed ? new Date(x.z).toISOString() : null };
}

export const STATE_ACTIONS = ['read', 'unread', 'star', 'unstar', 'archive', 'unarchive', 'trash', 'untrash', 'snooze', 'unsnooze'];

// Changes the flags of up to 500 messages at once. `until` (ISO, in the future, at most a year
// out) is for snooze only. Sends nothing.
export function setMailState(cfg, body, now = Date.now()) {
  const keys = Object.keys(body || {});
  const allowed = ['ids', 'action', 'until'];
  const extra = keys.filter((k) => !allowed.includes(k));
  if (extra.length) throw new MailError(400, 'bad_field', `Unknown field: ${extra.join(', ')}`);
  const { ids, action, until } = body;
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every((i) => typeof i === 'string' && ID.test(i))) throw new MailError(400, 'bad_ids', 'ids must be 1 to 500 message ids');
  if (!STATE_ACTIONS.includes(action)) throw new MailError(400, 'bad_action', `action must be one of ${STATE_ACTIONS.join(', ')}`);
  let z = null;
  if (action === 'snooze') {
    z = Date.parse(str(until));
    if (Number.isNaN(z) || z <= now || z > now + 366 * 86400000) throw new MailError(400, 'bad_until', 'until must be a time in the next year');
  } else if (until !== undefined) throw new MailError(400, 'bad_field', 'until is only for snooze');
  const all = readStateFile();
  const mine = all[cfg.rootDir] && typeof all[cfg.rootDir] === 'object' ? all[cfg.rootDir] : { seeded: now, m: {} };
  if (typeof mine.seeded !== 'number') mine.seeded = now;
  if (!mine.m || typeof mine.m !== 'object') mine.m = {};
  for (const id of ids) {
    const x = { ...(mine.m[id] || {}) };
    switch (action) {
      case 'read': x.r = now; break;
      case 'unread': x.r = 0; break;
      case 'star': x.s = 1; break;
      case 'unstar': delete x.s; break;
      case 'archive': x.a = 1; x.r = x.r || now; delete x.z; break;
      case 'unarchive': delete x.a; break;
      case 'trash': x.t = 1; delete x.z; break;
      case 'untrash': delete x.t; break;
      case 'snooze': x.z = z; delete x.a; break;
      case 'unsnooze': delete x.z; break;
    }
    if (Object.keys(x).length) mine.m[id] = x; else delete mine.m[id];
  }
  const entries = Object.entries(mine.m);
  if (entries.length > MAX_STATE) mine.m = Object.fromEntries(entries.slice(-MAX_STATE));
  all[cfg.rootDir] = mine;
  writeStateFile(all);
  return { ok: true, action, count: ids.length };
}

// ---------- conversations ----------

// Messages into conversations: same subject (without Re:/Fwd:) and at least one person in common
// besides the user. Newest conversation first; messages oldest first inside one.
export function buildThreads(messages, own) {
  const mine = new Set(own);
  const people = (m) => {
    const set = new Set();
    for (const a of [m.from, ...listOf(m.to), ...listOf(m.cc)]) { const b = bareAddress(a); if (b && !mine.has(b)) set.add(b); }
    return set;
  };
  const groups = new Map(); // inbox|subject → [{ people:Set, msgs:[] }]
  const sorted = [...messages].sort((a, b) => toMs(a.created_at) - toMs(b.created_at));
  for (const m of sorted) {
    const k = `${m.inbox}\u0000${normSubject(m.subject) || `(no subject)${m.id}`}`;
    const p = people(m);
    let list = groups.get(k);
    if (!list) { list = []; groups.set(k, list); }
    let g = list.find((x) => !p.size || !x.people.size || [...p].some((a) => x.people.has(a)));
    if (!g) { g = { people: new Set(), msgs: [] }; list.push(g); }
    for (const a of p) g.people.add(a);
    g.msgs.push(m);
  }
  const out = [];
  for (const list of groups.values()) for (const g of list) out.push(g.msgs);
  return out;
}

const SNIPPET = 180;
export function snippetOf(text) {
  if (!text) return '';
  const own = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*>/.test(line)) continue;
    if (/^\s*(on .{3,200} wrote:|-{2,}\s*(original|forwarded) message)/i.test(line)) break;
    own.push(line.trim());
  }
  return own.join(' ').replace(/\s+/g, ' ').trim().slice(0, SNIPPET);
}

function threadView(msgs, st, now, bodies) {
  const flags = msgs.map((m) => ({ m, f: flagsOf(st, m, now) }));
  const live = flags.filter((x) => !x.f.trashed);
  const shown = live.length ? live : flags;
  const last = shown[shown.length - 1].m;
  const first = msgs[0];
  const recv = live.filter((x) => x.m.kind === 'received' && !x.m.from_self);
  const snoozed = live.map((x) => x.f.snoozed_until).filter(Boolean).sort().pop() || null;
  const people = [];
  const seen = new Set();
  for (const { m } of shown) {
    const p = parseAddress(m.kind === 'sent' || m.from_self ? 'me' : m.from);
    const key = m.kind === 'sent' || m.from_self ? 'me' : p.address;
    if (seen.has(key)) continue;
    seen.add(key);
    people.push(key === 'me' ? { name: 'me', address: '', me: true } : p);
  }
  const lastBody = bodies(last);
  return {
    key: `${first.inbox}:${first.id}`,
    inbox: first.inbox,
    subject: str(first.subject) || str(last.subject),
    people,
    last_at: iso(last.created_at),
    snippet: lastBody ? snippetOf(lastBody.text) : '',
    count: shown.length,
    unread: live.filter((x) => !x.f.read).length,
    starred: live.some((x) => x.f.starred),
    attachments: shown.some((x) => (x.m.attachments || []).length > 0),
    in_inbox: recv.some((x) => !x.f.archived && !x.f.snoozed_until),
    sent: live.some((x) => x.m.kind === 'sent' || x.m.from_self),
    trashed: !live.length,
    snoozed_until: snoozed && !recv.some((x) => !x.f.archived && !x.f.snoozed_until) ? snoozed : null,
    last_event: [...shown].reverse().find((x) => x.m.kind === 'sent')?.m.last_event || null,
    messages: shown.map(({ m, f }) => ({
      id: m.id, kind: m.kind, from: str(m.from), to: listOf(m.to), cc: listOf(m.cc), at: iso(m.created_at),
      subject: str(m.subject), read: f.read, starred: f.starred, from_self: !!m.from_self || undefined,
      attachments: (m.attachments || []).map((a) => ({ id: a.id, filename: a.filename, size: a.size, content_type: a.content_type, inline: a.content_disposition === 'inline' || undefined })),
      last_event: m.last_event || undefined,
    })),
    all_ids: msgs.map((m) => m.id),
  };
}

// ---------- HTML ----------

// Defence in depth for the page's sandboxed frame (which runs no scripts anyway): drop active
// content and event handlers, make every link open outside the frame, count remote images.
export function cleanHtml(html) {
  let h = str(html);
  h = h.replace(/<!--[\s\S]*?-->/g, '');
  h = h.replace(/<(script|style\b[^>]*\bsrc|iframe|frame|frameset|object|embed|applet|form|noscript|template|portal)\b[\s\S]*?<\/\1\s*>/gi, '');
  h = h.replace(/<\/?(script|iframe|frame|frameset|object|embed|applet|form|input|button|select|textarea|base|link|meta|portal)\b[^>]*>/gi, '');
  h = h.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  h = h.replace(/\s(href|src|action|formaction|background|xlink:href)\s*=\s*("\s*(javascript|vbscript|data:text\/html)[^"]*"|'\s*(javascript|vbscript|data:text\/html)[^']*'|(javascript|vbscript):[^\s>]*)/gi, ' $1="#"');
  h = h.replace(/<a\b([^>]*)>/gi, (m, attrs) => `<a${attrs.replace(/\s(target|rel)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')} target="_blank" rel="noopener noreferrer">`);
  const remote = (h.match(/<img\b[^>]*\ssrc\s*=\s*["']?\s*https?:/gi) || []).length + (h.match(/url\(\s*["']?\s*https?:/gi) || []).length;
  return { html: h, remote_images: remote };
}

const stripHtml = (h) => str(h)
  .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
  .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d|blockquote)>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

function header(h, name) {
  if (!h) return '';
  if (Array.isArray(h)) return str(h.find((x) => str(x?.name).toLowerCase() === name)?.value);
  const hit = Object.entries(h).find(([k]) => k.toLowerCase() === name);
  return hit ? (Array.isArray(hit[1]) ? hit[1].join(' ') : str(hit[1])) : '';
}

// ---------- the mailbox ----------

const LIST_TTL_MS = 30000;
const PAGE = 100;
const MAX_BODIES = 400;
const PREFETCH = 40;

export function createMailbox({ clock = () => Date.now() } = {}) {
  const lists = new Map(); // inbox name → { received, sent, rMore, sMore, at, error, sentError }
  const bodies = new Map(); // `${inbox}:${kind}:${id}` → readable message
  const inflight = new Map();
  let prefetching = false;

  const scrubAll = (cfg, t) => allKeys(cfg.pointer).reduce((x, k) => scrub(x, k), scrub(t));
  const apiInboxes = (cfg) => inboxes(cfg.settings).filter(isApiInbox);
  const clientFor = (cfg, i) => API_BACKENDS[i.provider].client(cfg, i);
  const findInbox = (cfg, name) => {
    const i = apiInboxes(cfg).find((x) => x.name === name);
    if (!i) throw new MailError(404, 'no_inbox', `No inbox "${name}" that the dashboard can read`);
    return i;
  };
  const bodyKey = (m) => `${m.inbox}:${m.kind}:${m.id}`;
  const remember = (k, v) => { bodies.delete(k); bodies.set(k, v); while (bodies.size > MAX_BODIES) bodies.delete(bodies.keys().next().value); };

  async function loadInbox(cfg, i, { refresh = false, more = false } = {}) {
    let L = lists.get(i.name);
    const fresh = L && clock() - L.at < LIST_TTL_MS;
    if (L && fresh && !refresh && !more) return L;
    const key = `${i.name}:${more ? 'more' : 'top'}`;
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      const c = clientFor(cfg, i);
      const own = new Set(ownAddresses(cfg.settings));
      const from = bareAddress(i.from);
      const cur = L || { received: [], sent: [], rMore: false, sMore: false, at: 0, error: null, sentError: null };
      const byId = (arr) => new Map(arr.map((m) => [m.id, m]));
      try {
        const after = more && cur.rMore && cur.received.length ? cur.received[cur.received.length - 1].id : undefined;
        if (!more || after) {
          const r = await c.listReceived({ limit: PAGE, after });
          const got = (r?.data || []).filter((e) => addressedTo(i, e)).map((e) => ({
            inbox: i.name, kind: 'received', id: e.id, created_at: e.created_at, from: e.from, to: e.to, cc: e.cc, reply_to: e.reply_to,
            subject: e.subject, message_id: e.message_id, attachments: e.attachments || [], ...(own.has(bareAddress(e.from)) ? { from_self: true } : {}),
          }));
          const m = byId(cur.received); for (const e of got) m.set(e.id, e);
          cur.received = [...m.values()].sort((a, b) => toMs(b.created_at) - toMs(a.created_at));
          if (!more || after) cur.rMore = more ? !!r?.has_more : (cur.rMore && cur.received.length > got.length) || !!r?.has_more;
        }
        cur.error = null;
      } catch (e) { cur.error = scrubAll(cfg, e.message); }
      try {
        const after = more && cur.sMore && cur.sent.length ? cur.sent[cur.sent.length - 1].id : undefined;
        if (!more || after) {
          const r = await c.listSent({ limit: PAGE, after });
          const got = (r?.data || []).filter((e) => !from || bareAddress(e.from) === from).map((e) => ({
            inbox: i.name, kind: 'sent', id: e.id, created_at: e.created_at, from: e.from, to: e.to, cc: e.cc || [], bcc: e.bcc || [],
            subject: e.subject, message_id: e.message_id, last_event: e.last_event, attachments: [],
          }));
          const m = byId(cur.sent.filter((x) => !x.pending)); for (const e of got) m.set(e.id, e);
          // A message sent from here a moment ago may not be listed yet: keep it until it is.
          for (const x of cur.sent.filter((y) => y.pending && !m.has(y.id) && clock() - toMs(y.created_at) < 10 * 60000)) m.set(x.id, x);
          cur.sent = [...m.values()].sort((a, b) => toMs(b.created_at) - toMs(a.created_at));
          cur.sMore = !!r?.has_more || (more ? false : cur.sMore);
        }
        cur.sentError = null;
      } catch (e) {
        // A sending-only key can't list sent mail: the inbox still works, without the Sent side.
        cur.sentError = e.status === 401 || e.status === 403 ? 'This inbox’s Resend key can’t list sent mail (it needs full access), so Sent shows only what was sent from here.' : scrubAll(cfg, e.message);
      }
      cur.at = clock();
      lists.set(i.name, cur);
      L = cur;
      return cur;
    })().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  async function readMessage(cfg, i, kind, id) {
    if (!ID.test(str(id))) throw new MailError(400, 'bad_id', 'Not a message id');
    const k = `${i.name}:${kind}:${id}`;
    if (bodies.has(k)) { const v = bodies.get(k); remember(k, v); return v; }
    const c = clientFor(cfg, i);
    let e;
    try { e = kind === 'sent' ? await c.getSent(id) : await c.getReceived(id); } catch (err) {
      throw new MailError(err.status === 404 ? 404 : 502, err.status === 404 ? 'not_found' : 'provider', scrubAll(cfg, err.message));
    }
    const cleaned = e?.html ? cleanHtml(e.html) : null;
    const text = str(e?.text) || stripHtml(e?.html);
    const v = {
      id, kind, inbox: i.name, from: str(e?.from), to: listOf(e?.to), cc: listOf(e?.cc), bcc: listOf(e?.bcc), reply_to: listOf(e?.reply_to),
      subject: str(e?.subject), at: iso(e?.created_at), message_id: str(e?.message_id) || header(e?.headers, 'message-id'),
      references: header(e?.headers, 'references'), in_reply_to: header(e?.headers, 'in-reply-to'),
      text: text.slice(0, 500000), html: cleaned ? cleaned.html.slice(0, 2000000) : null, remote_images: cleaned?.remote_images || 0,
      authentication: e?.authentication && typeof e.authentication === 'object'
        ? { spf: str(e.authentication.spf) || undefined, dkim: str(e.authentication.dkim) || undefined, dmarc: str(e.authentication.dmarc) || undefined } : null,
      attachments: (e?.attachments || []).map((a) => ({ id: a.id, filename: a.filename, size: a.size, content_type: a.content_type, inline: a.content_disposition === 'inline' || undefined })),
      last_event: e?.last_event || undefined,
      untrusted: kind === 'received',
    };
    remember(k, v);
    return v;
  }

  // Fills in the newest messages' bodies in the background (for snippets), two at a time.
  function prefetch(cfg, msgs) {
    if (prefetching) return;
    const todo = msgs.filter((m) => !bodies.has(bodyKey(m))).slice(0, PREFETCH);
    if (!todo.length) return;
    prefetching = true;
    (async () => {
      const queue = [...todo];
      const worker = async () => {
        while (queue.length) {
          const m = queue.shift();
          try { await readMessage(cfg, findInbox(cfg, m.inbox), m.kind, m.id); } catch { /* skip it */ }
          await new Promise((r) => setTimeout(r, 120));
        }
      };
      await Promise.all([worker(), worker()]);
    })().finally(() => { prefetching = false; });
  }

  async function list(cfg, { inbox = '', refresh = false, more = false } = {}) {
    const s = cfg.settings;
    const all = apiInboxes(cfg);
    const targets = inbox ? [findInbox(cfg, inbox)] : all;
    const loaded = await Promise.all(targets.map((i) => loadInbox(cfg, i, { refresh, more }).then((L) => ({ i, L }))));
    const msgs = []; const unreachable = []; const warnings = [];
    for (const { i, L } of loaded) {
      if (L.error) unreachable.push({ inbox: i.name, error: L.error });
      if (L.sentError) warnings.push({ inbox: i.name, message: L.sentError });
      msgs.push(...L.received, ...L.sent);
    }
    const now = clock();
    const st = mailState(cfg, now);
    const own = ownAddresses(s);
    const got = (m) => bodies.get(bodyKey(m));
    const threads = buildThreads(msgs, own).map((g) => threadView(g, st, now, got)).sort((a, b) => String(b.last_at).localeCompare(String(a.last_at)));
    prefetch(cfg, [...msgs].sort((a, b) => toMs(b.created_at) - toMs(a.created_at)));
    const counts = {
      inbox: threads.filter((t) => t.in_inbox).length,
      unread: threads.filter((t) => t.in_inbox && t.unread > 0).length,
      starred: threads.filter((t) => t.starred && !t.trashed).length,
      snoozed: threads.filter((t) => t.snoozed_until && !t.trashed).length,
      sent: threads.filter((t) => t.sent && !t.trashed).length,
      all: threads.filter((t) => !t.trashed).length,
      trash: threads.filter((t) => t.trashed).length,
    };
    return {
      inboxes: all.map((i) => ({ name: i.name, from: i.from, addresses: i.addresses, provider: i.provider })),
      default_inbox: (() => { try { return pickInbox(s).name; } catch { return all[0]?.name || null; } })(),
      connector_inboxes: inboxes(s).filter((i) => !isApiInbox(i)).map((i) => i.name),
      permission_send_email: permission(s, 'send_email'),
      email_mode: emailDraftOnly(s) ? 'draft_only' : 'normal',
      own: own,
      counts, threads,
      has_more: loaded.some(({ L }) => L.rMore || L.sMore),
      fetched_at: new Date(now).toISOString(),
      unreachable, warnings,
    };
  }

  async function message(cfg, { inbox, kind, id }) {
    if (!['received', 'sent'].includes(kind)) throw new MailError(400, 'bad_kind', 'kind must be received or sent');
    return readMessage(cfg, findInbox(cfg, inbox), kind, id);
  }

  // A received attachment's signed download link (Resend signs and expires it).
  async function attachment(cfg, { inbox, id, att }) {
    if (!ID.test(str(id)) || !/^[A-Za-z0-9_.-]{1,128}$/.test(str(att))) throw new MailError(400, 'bad_id', 'Not an attachment');
    const i = findInbox(cfg, inbox);
    let r;
    try { r = await clientFor(cfg, i).listReceivedAttachments(id); } catch (e) { throw new MailError(502, 'provider', scrubAll(cfg, e.message)); }
    const a = (r?.data || []).find((x) => x.id === att);
    if (!a) throw new MailError(404, 'not_found', 'No such attachment');
    let u;
    try { u = new URL(str(a.download_url)); } catch { throw new MailError(502, 'provider', 'Resend gave no download link'); }
    if (u.protocol !== 'https:') throw new MailError(502, 'provider', 'Resend gave a download link that is not https');
    return { url: u.href, filename: a.filename, size: a.size, content_type: a.content_type };
  }

  async function send(cfg, body, { now = clock() } = {}) {
    const r = await sendFromDashboard(cfg, body, { readMessage: (i, kind, id) => readMessage(cfg, i, kind, id), listAttachments: async (i, id) => (await clientFor(cfg, i).listReceivedAttachments(id))?.data || [], now });
    const L = lists.get(r.inbox);
    if (L && r.id) {
      L.sent.unshift({ inbox: r.inbox, kind: 'sent', id: r.id, created_at: new Date(now).toISOString(), from: r.from, to: r.to, cc: r.cc || [], bcc: r.bcc || [], subject: r.subject, last_event: 'sent', attachments: [], pending: true });
    }
    return r;
  }

  return { list, message, attachment, send, setState: (cfg, body) => setMailState(cfg, body, clock()), forget: () => { lists.clear(); bodies.clear(); } };
}

// ---------- sending (shared with `sec email send`) ----------

// The one send path: draft-only first, then the payload is checked, then the permission gate
// (GateError: off → refuse, ask → needs confirmed), then the provider, then a Log.md row.
export async function sendEmail(cfg, { inbox: name, to, cc, bcc, replyTo, subject, text, html, headers, attachments, confirmed = false, dryRun = false, via = '' }) {
  const s = cfg.settings;
  if (emailDraftOnly(s)) checkGate(s, 'send_email', confirmed); // throws draft_only
  const inbox = pickInbox(s, name);
  const backend = API_BACKENDS[inbox.provider];
  const payload = buildSendPayload({ from: backend.from(inbox), to, cc, bcc, replyTo, subject, text, html, headers, attachments });
  if (dryRun) return { dry_run: true, inbox, payload };
  checkGate(s, 'send_email', confirmed);
  const client = backend.client(cfg, inbox);
  const target = payload.to.join(', ');
  const where = inbox.legacy ? inbox.provider : `${inbox.provider}, inbox ${inbox.name}`;
  const how = via ? `, ${via}` : '';
  let r;
  try { r = await client.send(payload); } catch (e) {
    logAction(cfg, { action: 'send_email', target, summary: `${inbox.legacy ? payload.subject : `${payload.subject} (inbox ${inbox.name})`}${how}`, status: `failed (${e.status ?? 'error'})` });
    throw e;
  }
  logAction(cfg, { action: 'send_email', target, summary: `${payload.subject} (${where} ${r?.id || '?'}${how})` });
  return { sent: true, id: r?.id, inbox, payload };
}

const SEND_FIELDS = ['inbox', 'to', 'cc', 'bcc', 'subject', 'text', 'reply_to_id', 'forward_of', 'include_attachments', 'attachments', 'draft_path', 'confirmed'];
const MAX_TEXT = 200000;

function strictAddresses(v, k) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 50 || !v.every((a) => typeof a === 'string' && a.length <= 320)) throw new MailError(400, 'bad_field', `${k} must be a list of up to 50 addresses`);
  const bad = v.filter((a) => !validAddress(a));
  if (bad.length) throw new MailError(400, 'bad_address', `${k}: not an email address: ${bad.join(', ')}`);
  return v.map((a) => a.trim());
}

// POST /api/mail/send. The page sends confirmed: true only from its own confirm step (ask).
export async function sendFromDashboard(cfg, body, { readMessage, listAttachments, now = Date.now() }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new MailError(400, 'bad_body', 'Body must be an object');
  const extra = Object.keys(body).filter((k) => !SEND_FIELDS.includes(k));
  if (extra.length) throw new MailError(400, 'bad_field', `Unknown field: ${extra.join(', ')}`);
  const s = cfg.settings;
  if (typeof body.inbox !== 'string' || !body.inbox) throw new MailError(400, 'bad_field', 'inbox is required');
  const to = strictAddresses(body.to, 'to'); const cc = strictAddresses(body.cc, 'cc'); const bcc = strictAddresses(body.bcc, 'bcc');
  if (!to.length && !cc.length && !bcc.length) throw new MailError(400, 'no_recipients', 'Add at least one recipient');
  if (typeof body.subject !== 'string' || body.subject.length > 300 || /[\u0000-\u001f\u007f]/.test(body.subject)) throw new MailError(400, 'bad_field', 'subject must be one line of up to 300 characters');
  if (typeof body.text !== 'string' || body.text.length > MAX_TEXT) throw new MailError(400, 'bad_field', `text must be up to ${MAX_TEXT} characters`);
  if (body.confirmed !== undefined && typeof body.confirmed !== 'boolean') throw new MailError(400, 'bad_field', 'confirmed must be true or false');
  if (body.include_attachments !== undefined && typeof body.include_attachments !== 'boolean') throw new MailError(400, 'bad_field', 'include_attachments must be true or false');
  const inbox = (() => { try { return pickInbox(s, body.inbox); } catch (e) { throw new MailError(404, 'no_inbox', e.message); } })();
  if (emailDraftOnly(s)) throw new MailError(403, 'draft_only', 'Email is locked to drafts (email_mode: draft_only), so nothing can be sent. Save it as a draft, or change email_mode in Settings.');

  const headers = {};
  if (body.reply_to_id !== undefined) {
    if (typeof body.reply_to_id !== 'string' || !ID.test(body.reply_to_id)) throw new MailError(400, 'bad_field', 'reply_to_id must be a message id');
    let orig = null;
    try { orig = await readMessage(inbox, 'received', body.reply_to_id); } catch { try { orig = await readMessage(inbox, 'sent', body.reply_to_id); } catch { orig = null; } }
    const mid = orig?.message_id ? `<${orig.message_id.replace(/^<|>$/g, '')}>` : '';
    if (mid && /^<[^\s<>]{1,300}>$/.test(mid)) {
      headers['In-Reply-To'] = mid;
      const refs = String(orig.references || orig.in_reply_to || '').match(/<[^\s<>]{1,300}>/g) || [];
      headers.References = [...new Set([...refs.slice(-20), mid])].join(' ');
    }
  }
  const attachments = [];
  if (body.attachments !== undefined) {
    if (!Array.isArray(body.attachments) || body.attachments.length > 10) throw new MailError(400, 'bad_field', 'attachments must be a list of up to 10 files');
    for (const a of body.attachments) {
      if (!a || typeof a !== 'object' || Object.keys(a).some((k) => !['filename', 'content', 'content_type'].includes(k))) throw new MailError(400, 'bad_field', 'Each attachment is { filename, content, content_type }');
      if (typeof a.filename !== 'string' || typeof a.content !== 'string') throw new MailError(400, 'bad_field', 'Each attachment needs a filename and base64 content');
      attachments.push({ filename: a.filename, content: a.content, ...(typeof a.content_type === 'string' && a.content_type ? { content_type: a.content_type } : {}) });
    }
  }
  if (body.forward_of !== undefined) {
    if (typeof body.forward_of !== 'string' || !ID.test(body.forward_of)) throw new MailError(400, 'bad_field', 'forward_of must be a received message id');
    if (body.include_attachments) {
      let list = [];
      try { list = await listAttachments(inbox, body.forward_of); } catch (e) { throw new MailError(502, 'provider', `Could not read the original attachments: ${scrub(e.message)}`); }
      for (const a of list.filter((x) => x.content_disposition !== 'inline').slice(0, 10 - attachments.length)) {
        if (a.download_url) attachments.push({ filename: a.filename, path: a.download_url, ...(a.content_type ? { content_type: a.content_type } : {}) });
      }
    }
  }
  let draft = null;
  if (body.draft_path !== undefined) {
    if (typeof body.draft_path !== 'string') throw new MailError(400, 'bad_field', 'draft_path must be a draft note path');
    try { draft = heldNote(cfg, body.draft_path, 'draft'); } catch (e) { if (e instanceof HeldError) throw new MailError(e.status, e.code, e.message); throw e; }
  }

  let r;
  try {
    r = await sendEmail(cfg, {
      inbox: inbox.name, to: to.length ? to : undefined, cc, bcc, subject: body.subject || '(no subject)', text: body.text || ' ',
      headers: Object.keys(headers).length ? headers : undefined, attachments: attachments.length ? attachments : undefined,
      confirmed: body.confirmed === true, via: 'from the dashboard inbox',
    });
  } catch (e) {
    if (e.code === 'permission_off') throw new MailError(403, 'permission_off', 'Sending is off (permission_send_email). Turn it on in Settings to send from here, or save this as a draft.');
    if (e.code === 'needs_confirmation') throw new MailError(428, 'needs_confirmation', 'Sending asks first: confirm to send.');
    if (e.code === 'draft_only') throw new MailError(403, 'draft_only', e.message);
    if (e instanceof ResendError) throw new MailError(502, 'provider', scrub(e.message));
    if (e instanceof MailError) throw e;
    throw new MailError(400, 'bad_email', scrub(e.message));
  }
  if (draft) { try { markDraft(cfg, draft.rel, 'sent', { now, via: 'dashboard' }); } catch { /* sent anyway; the draft stays held */ } }
  return { sent: true, id: r.id, inbox: r.inbox.name, from: r.payload.from, to: r.payload.to, cc: r.payload.cc, bcc: r.payload.bcc, subject: r.payload.subject, attachments: (r.payload.attachments || []).length };
}

// ---------- drafts (shared with `sec email draft`) ----------

const oneLine = (v, k) => {
  const x = str(v).trim();
  if (x.length > 300 || /[\u0000-\u001f\u007f]/.test(x)) throw new MailError(400, 'bad_field', `${k} must be one line of up to 300 characters`);
  return x;
};

// A draft note in the vault. Never sends, so it works in draft-only mode. `path` updates a held
// draft in place (frontmatter through setFields, the body after it) instead of making a new one.
export function draftEmail(cfg, { inbox: name, to, cc, subject, text, inReplyTo = '', external = '', path: rel = '' }) {
  const s = cfg.settings;
  const toL = addrList(to); const ccL = addrList(cc);
  if (!toL.length) throw new MailError(400, 'no_recipients', '--to is required (one address, or several separated by commas)');
  for (const a of [...toL, ...ccL]) if (!validAddress(a)) throw new MailError(400, 'bad_address', `"${a}" is not an email address`);
  if (toL.length + ccL.length > 50) throw new MailError(400, 'bad_field', 'A draft can have at most 50 recipients');
  const subj = oneLine(subject, 'subject');
  if (!subj) throw new MailError(400, 'bad_field', '--subject is required');
  const irt = oneLine(inReplyTo, 'in-reply-to');
  if (!str(text).trim()) throw new MailError(400, 'bad_field', 'The draft needs a body: --text, --body-file or --stdin');
  if (str(text).length > MAX_TEXT) throw new MailError(400, 'bad_field', `The body can be up to ${MAX_TEXT} characters`);
  const all = inboxes(s);
  let inbox = null;
  try { inbox = name !== undefined && name !== '' ? pickInbox(s, name, { api: false }) : (all.length ? defaultInbox(s) : null); } catch (e) { throw new MailError(404, 'no_inbox', e.message); }
  const fields = { to: toL.join(', '), ...(ccL.length ? { cc: ccL.join(', ') } : {}), subject: subj, channel: 'email', status: 'draft' };
  if (irt) fields.in_reply_to = irt;
  if (inbox && !inbox.legacy) fields.inbox = inbox.name;
  if (external) {
    if (!/^[a-z][a-z0-9_-]{0,30}:[A-Za-z0-9_.:-]{1,200}$/.test(external)) throw new MailError(400, 'bad_field', '--external must look like gmail:<draft id>');
    fields.external = external;
  }
  let file; let updated = false;
  if (rel) {
    let n;
    try { n = heldNote(cfg, rel, 'draft'); } catch (e) { if (e instanceof HeldError) throw new MailError(e.status, e.code, e.message); throw e; }
    if (!ccL.length) fields.cc = '';
    setFields(cfg, n.abs, fields);
    const raw = fs.readFileSync(n.abs, 'utf8');
    const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(raw);
    const b = str(text);
    fs.writeFileSync(n.abs, (m ? m[0] : '') + (b.endsWith('\n') ? b : `${b}\n`));
    file = n.abs; updated = true;
  } else {
    file = createNote(cfg, { type: 'draft', title: subj, fields, body: str(text) });
  }
  const relPath = path.relative(cfg.vault, file);
  logAction(cfg, { action: 'draft_email', target: toL.join(', '), summary: `${subj} (${relPath})${updated ? ' updated' : ''}`, status: 'drafted' });
  return { drafted: true, sent: false, note: relPath, updated: updated || undefined, to: toL, cc: ccL.length ? ccL : undefined, subject: subj, inbox: inbox?.name || undefined, in_reply_to: irt || undefined, email_mode: emailDraftOnly(s) ? 'draft_only' : 'normal' };
}

const DRAFT_FIELDS = ['inbox', 'to', 'cc', 'subject', 'text', 'reply_to_id', 'path'];
// POST /api/mail/draft
export function draftFromDashboard(cfg, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new MailError(400, 'bad_body', 'Body must be an object');
  const extra = Object.keys(body).filter((k) => !DRAFT_FIELDS.includes(k));
  if (extra.length) throw new MailError(400, 'bad_field', `Unknown field: ${extra.join(', ')}`);
  for (const k of ['inbox', 'subject', 'text', 'reply_to_id', 'path']) if (body[k] !== undefined && typeof body[k] !== 'string') throw new MailError(400, 'bad_field', `${k} must be text`);
  const to = strictAddresses(body.to, 'to'); const cc = strictAddresses(body.cc, 'cc');
  if (body.reply_to_id && !ID.test(body.reply_to_id)) throw new MailError(400, 'bad_field', 'reply_to_id must be a message id');
  return draftEmail(cfg, { inbox: body.inbox || '', to, cc, subject: body.subject || '', text: body.text || '', inReplyTo: body.reply_to_id || '', path: body.path || '' });
}
