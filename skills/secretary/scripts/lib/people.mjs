// Person notes from email correspondents: match by address, then name; create or refresh.
// Only fills empty fields and moves last_contact forward, so nothing the user wrote is overwritten.

import path from 'node:path';
import { findNotes, createNote, setFields } from './vault.mjs';
import { todayIn } from './tz.mjs';
import { ownAddresses } from './email.mjs';

const EMAIL = /^[^\s@<>()"',;]+@[^\s@<>()"',;]+\.[^\s@<>()"',;]+$/;

// Local parts (before any +tag) that belong to systems, lists and shared inboxes, not people.
const ROLE_LOCAL = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|notify|alerts?|news(letters?)?|updates|marketing|promo(tions)?|info|support|help(desk)?|billing|invoices?|receipts?|orders?|team|hello|contact|sales|admin|accounts?|security|feedback|digest|calendar|automated|system|service|careers|jobs|privacy|legal|press|webmaster|unsubscribe|official|office|reception|enquiries|inquiries)$/i;
// Words that mark a shared or machine inbox wherever they appear in the local part: fdmsupport@, stokeshiring@, app_scheduling@.
const ROLE_WORD = /no-?reply|do-?not-?reply|bounce|mailer-daemon|notification|support|hiring|recruit|scheduling|credentials|contactus|contact-us|applicant|customer-?service|helpdesk/i;
// Bulk-mail sending subdomains (x@email.vendor.com, x@mail.vendor.com, x@mg.vendor.com) are never a person's inbox.
const BULK_DOMAIN = /^(e?mail|em|mg|mailer|bounce|send|sendgrid|news|notify|notifications|info|marketing|reply)\d*\./i;
// Display names that are a function, not a person: "Support", "_CONTACTUS", "Acme Team".
const ROLE_NAME = /^_|\b(support|team|no-?reply|customer service|help ?desk|notifications?|contact ?us|admissions|recruiting|hiring)\b/i;

export function isEmail(s) { return EMAIL.test(String(s || '').trim()); }

export function isAutomatedAddress(email, name = null) {
  const e = String(email).trim().toLowerCase();
  const [local, domain = ''] = e.split('@');
  const base = local.split('+')[0];
  return ROLE_LOCAL.test(base) || ROLE_WORD.test(base) || BULK_DOMAIN.test(domain) || ROLE_NAME.test(String(name ?? '').trim());
}

// Display name from a From header → a note title, or null when there's no usable name.
// "Doe, Jane" → "Jane Doe"; quotes, "(via Docs)" and "[Acme]" are dropped.
export function cleanName(raw) {
  let n = String(raw ?? '').replace(/["“”]/g, '').replace(/\s*\((via [^)]*|[^)]*@[^)]*)\)\s*/gi, ' ').replace(/\s*\[[^\]]*\]\s*/g, ' ').replace(/\s+/g, ' ').trim();
  const m = n.match(/^([^,]+),\s*([^,]+)$/);
  if (m) n = `${m[2]} ${m[1]}`;
  if (!n || isEmail(n) || n.includes('@') || !/\p{L}/u.test(n)) return null;
  return n.slice(0, 120);
}

// One plain sentence: no newlines, no wikilink/markup noise, capped so it stays a bio.
export function cleanBio(raw) {
  const b = String(raw ?? '').replace(/\s+/g, ' ').trim();
  return b ? b.slice(0, 240) : null;
}

const lc = (s) => String(s ?? '').trim().toLowerCase();
const list = (v) => (Array.isArray(v) ? v : v === null || v === undefined || v === '' ? [] : [v]).map(String);

function index(cfg) {
  const byEmail = new Map(); const byName = new Map();
  for (const p of findNotes(cfg, { type: 'person' })) {
    for (const v of [p.email, ...list(p.aliases)]) {
      if (isEmail(v) && !byEmail.has(lc(v))) byEmail.set(lc(v), p);
      else if (v && !isEmail(v) && !byName.has(lc(v))) byName.set(lc(v), p);
    }
    if (!byName.has(lc(p.title))) byName.set(lc(p.title), p);
  }
  return { byEmail, byName };
}

// items: [{ email, name?, date?, org?, role?, bio? }]. Returns one result per item:
// created | updated | unchanged | review (same name, different address: needs `confirmed`) | skipped (with reason).
export function upsertPeople(cfg, items, { dryRun = false, confirmed = false } = {}) {
  const today = todayIn(cfg.settings.timezone);
  // my_emails plus every configured inbox's addresses and sender (#38)
  const mine = new Set([...list(cfg.settings.my_emails).map(lc), ...ownAddresses(cfg.settings)]);
  const { byEmail, byName } = index(cfg);
  const results = [];
  const rel = (f) => path.relative(cfg.vault, f);

  for (const it of items) {
    const email = lc(it?.email);
    const name = cleanName(it?.name);
    // No date = we don't know when they last talked, so last_contact is left alone (never "today").
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(it?.date || '')) ? String(it.date) : null;
    const r = { email, name };
    if (!isEmail(email)) { results.push({ ...r, status: 'skipped', reason: 'invalid_email' }); continue; }
    if (mine.has(email)) { results.push({ ...r, status: 'skipped', reason: 'self' }); continue; }
    if (isAutomatedAddress(email, it?.name)) { results.push({ ...r, status: 'skipped', reason: 'automated' }); continue; }
    if (date && date > today) { results.push({ ...r, status: 'skipped', reason: 'future_date' }); continue; }

    let p = byEmail.get(email);
    const updates = {};
    if (!p && name && byName.has(lc(name))) {
      p = byName.get(lc(name));
      if (isEmail(p.email) && lc(p.email) !== email && !confirmed) {
        results.push({ ...r, status: 'review', path: p.path, reason: `"${p.title}" already has ${p.email}; confirm it's the same person to add this address` });
        continue;
      }
      if (!isEmail(p.email)) updates.email = email;
      updates.aliases = [...list(p.aliases), email];
    }

    if (p) {
      const last = p.last_contact ? String(p.last_contact).slice(0, 10) : '';
      if (date && date > last) updates.last_contact = date;
      if (it.org && !p.org) updates.org = String(it.org);
      if (it.role && !p.role) updates.role = String(it.role);
      if (cleanBio(it.bio) && !p.bio) updates.bio = cleanBio(it.bio);
      if (!Object.keys(updates).length) { results.push({ ...r, status: 'unchanged', path: p.path }); continue; }
      if (!dryRun) {
        setFields(cfg, p.path, updates);
        Object.assign(p, updates);
      }
      byEmail.set(email, p);
      results.push({ ...r, status: 'updated', path: p.path, changes: Object.keys(updates) });
      continue;
    }

    if (!name) { results.push({ ...r, status: 'skipped', reason: 'no_name' }); continue; }
    const fields = { email, aliases: [email], ...(it.org ? { org: String(it.org) } : {}), ...(it.role ? { role: String(it.role) } : {}), ...(cleanBio(it.bio) ? { bio: cleanBio(it.bio) } : {}), ...(date ? { last_contact: date } : {}), source: 'email' };
    let notePath = null;
    if (!dryRun) {
      notePath = rel(createNote(cfg, { type: 'person', title: name, fields, body: `Added from email on ${today}.\n` }));
    }
    const added = { path: notePath, title: name, ...fields };
    byEmail.set(email, added); byName.set(lc(name), added);
    results.push({ ...r, status: 'created', path: notePath, fields: Object.keys(fields) });
  }

  const counts = {};
  for (const x of results) counts[x.status] = (counts[x.status] || 0) + 1;
  return { dry_run: dryRun, counts, results };
}
