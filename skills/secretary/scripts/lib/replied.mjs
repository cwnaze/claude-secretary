// Which inbound threads the user already answered (#75). Resend's inbound API only lists received
// mail, so a reply sent from a mail client never reached triage. This module matches inbound
// mail against sent mail (Resend's GET /emails), the secretary's own sends from Log.md, and mail
// from the user's own addresses that arrives in the inbox (BCC-to-self or forwarding), and says
// for each thread whether its latest message is the user's reply.
//
// Matching, in order: a sent email whose In-Reply-To / References names an inbound Message-ID
// (when the provider returns those headers); otherwise one sent to the inbound sender with the
// same subject once Re:/Fwd: prefixes are stripped. Either way the reply must be newer than the
// thread's latest inbound message, so a newer message from the other person reopens it.

import { bareAddress, addressedTo, ownAddresses, API_BACKENDS } from './email.mjs';
import { logRows } from './views.mjs';
import { parseWhen, formatLocal, addDays, todayIn } from './tz.mjs';

const PREFIX = /^\s*((re|fwd?|aw|wg|sv|vs|tr|rif|antw)(\[\d+\])?\s*:\s*)+/i;
export const normSubject = (s) => String(s ?? '').replace(PREFIX, '').replace(/\s+/g, ' ').trim().toLowerCase();
const msgId = (v) => String(v ?? '').trim().replace(/^<|>$/g, '').toLowerCase();
const listOf = (v) => (Array.isArray(v) ? v : v ? String(v).split(',') : []).map((x) => String(x).trim()).filter(Boolean);
const ms = (v) => { const t = Date.parse(String(v ?? '').replace(' ', 'T').replace(/\+00$/, 'Z')); return Number.isNaN(t) ? null : t; };
const headerIds = (m) => {
  const h = m?.headers || {};
  const get = (k) => (Array.isArray(h) ? h.find((x) => String(x?.name || '').toLowerCase() === k)?.value : Object.entries(h).find(([n]) => n.toLowerCase() === k)?.[1]);
  const raw = [m?.in_reply_to, m?.references, get('in-reply-to'), get('references')].flat().filter(Boolean).join(' ');
  return raw.split(/[\s,]+/).map(msgId).filter(Boolean);
};

// Did the reply ask something? Its own lines only: quoted text (">" lines, and everything after
// "On … wrote:") is the other person's.
export function asksSomething(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const own = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*>/.test(line)) continue;
    if (/^\s*(on .{3,200} wrote:|-{2,}\s*original message|from:\s.+@)/i.test(line)) break;
    own.push(line);
  }
  return /\?/.test(own.join('\n'));
}

// Sends the secretary logged itself (Log.md `send_email` rows that didn't fail).
export function loggedSends(rows, tz) {
  return rows.filter((r) => r.action === 'send_email' && !/^failed/.test(String(r.status)))
    .map((r) => {
      let subject = String(r.summary || '');
      for (let i = 0; i < 2; i++) subject = subject.replace(/\s\((via [a-z-]+|[a-z]+(, inbox [^)]*)? [^)]*)\)$/, '');
      return { id: null, created_at: r.when, at: parseWhen(r.when, tz), to: listOf(r.target), subject, via: 'log' };
    });
}

// inbound: received mail ({id, created_at, from, to, cc, subject, message_id, headers?}).
// sent: sent mail ({id, created_at, to, cc, bcc, subject, message_id, headers?, via}).
// own: the user's own addresses; inbound mail from them counts as sent (via "copy").
// Returns one entry per thread (subject + other person), newest first.
export function threadStates(inbound, sent, { own = [] } = {}) {
  const mine = new Set(own.map(bareAddress));
  const copies = []; const theirs = [];
  for (const m of inbound) (mine.has(bareAddress(m.from)) ? copies : theirs).push(m);
  const sends = [
    ...sent.map((x) => ({ ...x, at: x.at ?? ms(x.created_at) })),
    ...copies.map((m) => ({ id: m.id, created_at: m.created_at, at: ms(m.created_at), to: [...listOf(m.to), ...listOf(m.cc)], subject: m.subject, headers: m.headers, in_reply_to: m.in_reply_to, references: m.references, via: 'copy' })),
  ].filter((x) => x.at !== null);

  const threads = new Map();
  for (const m of theirs) {
    const key = `${normSubject(m.subject)}\u0000${bareAddress(m.from)}`;
    if (!threads.has(key)) threads.set(key, { subject: m.subject, from: m.from, inbox: m.inbox, messages: [] });
    threads.get(key).messages.push({ ...m, at: ms(m.created_at) });
  }
  const out = [];
  for (const t of threads.values()) {
    t.messages.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
    const last = t.messages[0];
    const ids = new Set(t.messages.map((m) => msgId(m.message_id)).filter(Boolean));
    const who = bareAddress(t.from); const subj = normSubject(t.subject);
    const replies = sends.filter((x) => {
      // Headers, when the provider gives them, decide; a reply pointing at another thread is not this one.
      const refs = headerIds(x);
      if (refs.length) return refs.some((r) => ids.has(r));
      const rcpt = [...listOf(x.to), ...listOf(x.cc), ...listOf(x.bcc)].map(bareAddress);
      return subj !== '' && rcpt.includes(who) && normSubject(x.subject) === subj;
    }).sort((a, b) => b.at - a.at);
    const reply = replies[0];
    const firstAt = t.messages[t.messages.length - 1].at ?? 0;
    const answered = reply && last.at !== null && reply.at > last.at;
    out.push({
      inbox: t.inbox, subject: t.subject, from: t.from,
      ids: t.messages.map((m) => m.id), last_inbound_id: last.id, last_inbound_at: last.created_at,
      state: answered ? 'replied' : 'needs_reply',
      // Answered before, then the other person wrote again: back in the queue.
      reopened: !answered && !!reply && reply.at > firstAt ? true : undefined,
      replied_at: answered ? reply.created_at : undefined,
      replied_via: answered ? reply.via : undefined,
      reply_id: answered && reply.id ? reply.id : undefined,
    });
  }
  return out.sort((a, b) => String(b.last_inbound_at).localeCompare(String(a.last_inbound_at)));
}

// ---------- reading one API inbox ----------

const PAGE = 100; const MAX_PAGES = 5;

// Pages a newest-first list back to `sinceMs` (at most MAX_PAGES pages of 100).
async function pageBack(fetchPage, sinceMs) {
  const all = []; let after;
  for (let i = 0; i < MAX_PAGES; i++) {
    const r = await fetchPage({ limit: PAGE, after });
    const data = r?.data || [];
    all.push(...data);
    const oldest = data.length ? ms(data[data.length - 1].created_at) : null;
    if (!r?.has_more || !data.length || (oldest !== null && oldest < sinceMs)) return { items: all, complete: true };
    after = data[data.length - 1].id;
  }
  return { items: all, complete: false };
}

const fromInbox = (inbox) => {
  const mine = new Set([...inbox.addresses, inbox.from].filter(Boolean).map(bareAddress));
  return (e) => mine.has(bareAddress(e.from));
};

// Sent mail of one API inbox since `sinceMs`: sent from one of its addresses (inboxes that share
// a key see each other's mail).
export async function sentMail(cfg, inbox, { sinceMs, client = API_BACKENDS[inbox.provider].client(cfg, inbox) } = {}) {
  const r = await pageBack((q) => client.listSent(q), sinceMs);
  const mine = fromInbox(inbox);
  return { items: r.items.filter((e) => mine(e) && (ms(e.created_at) ?? 0) >= sinceMs), complete: r.complete };
}

// Thread states for one API inbox since `sinceMs`. Sent mail that can't be read (a sending-only
// key) is a warning, not an error: the Log and copies from the user's own address still count.
export async function inboxThreads(cfg, inbox, { sinceMs, now = Date.now(), details = 20 } = {}) {
  const s = cfg.settings; const tz = s.timezone;
  const client = API_BACKENDS[inbox.provider].client(cfg, inbox);
  const warnings = [];
  const own = ownAddresses(s);
  const mineSet = new Set(own.map(bareAddress));
  const got = await pageBack((q) => client.listReceived(q), sinceMs);
  if (!got.complete) warnings.push(`Only the newest ${PAGE * MAX_PAGES} received emails were read.`);
  const inbound = got.items
    .filter((e) => (ms(e.created_at) ?? 0) >= sinceMs && (addressedTo(inbox, e) || mineSet.has(bareAddress(e.from))))
    .map((e) => ({ ...e, inbox: inbox.name }));
  let sent = [];
  try {
    const r = await sentMail(cfg, inbox, { sinceMs, client });
    sent = r.items.map((e) => ({ ...e, via: inbox.provider }));
    if (!r.complete) warnings.push(`Only the newest ${PAGE * MAX_PAGES} sent emails were read.`);
  } catch (e) {
    warnings.push(`Sent mail couldn't be read (${e.status === 401 || e.status === 403 ? 'the API key may be sending-only; a full-access key can read it' : e.message}). Replies from your mail client may still show as needing a reply.`);
  }
  const rows = [];
  for (let d = formatLocal(sinceMs, tz).slice(0, 10), end = todayIn(tz, now); d <= end; d = addDays(d, 1)) rows.push(...logRows(cfg, d));
  sent.push(...loggedSends(rows, tz));
  const threads = threadStates(inbound, sent, { own });
  // Did the user's reply ask something? (Waiting vs done.) Reads the newest replies' own text.
  let n = 0;
  for (const t of threads) {
    if (t.state !== 'replied' || t.replied_via !== inbox.provider || !t.reply_id || n >= details) continue;
    n++;
    try { t.reply_asks = asksSomething((await client.getSent(t.reply_id))?.text ?? null); } catch { /* unknown */ }
  }
  return { threads, warnings };
}
