// The dashboard's Settings page: what it may show and change in Settings.md.
// Writes patch only the changed frontmatter keys (the body, unknown keys and comments
// stay as the user left them) and always pass validateSettings() first. Feeds are the
// exception: they live in the pointer file (~/.claude-secretary.json), never the vault (#28).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defaultSettings, DEFAULT_PUBLISH_COMMAND, SETTINGS_BODY, MACHINE_ONLY } from './config.mjs';
import { buildNote, setNoteFields } from './yaml.mjs';
import { validateSettings } from './wizard.mjs';
import { redact } from './calendar.mjs';
import { updatePointer } from './pointer.mjs';
import { inboxes, inboxKey, isInboxKey, parseInboxKey, usesInboxList, inboxKeyFor, isApiInbox, INBOX_FIELDS } from './email.mjs';

// The upload command is run by a shell and the tool list decides what an unattended run may do,
// so a page must never be able to change them: a write bug would become code execution.
export const READ_ONLY = ['calendar_publish_command', 'briefing_allowed_tools'];
const INTERNAL = ['type', 'tags'];
// Feeds often embed private tokens, so the page only ever sees them redacted and edits them by index.
const FEEDS = 'calendar_feeds';
// Inboxes are edited as a whole list of { name, provider, from, addresses, server } and saved as
// email_inboxes plus flat inbox_<name>_<field> keys. API keys never reach the page.
const INBOXES = 'email_inboxes';
export const EDITABLE = Object.keys(defaultSettings()).filter((k) => !READ_ONLY.includes(k) && !INTERNAL.includes(k) && k !== FEEDS && k !== INBOXES);

const MAX_LEN = 500;
const MAX_ITEMS = 100;

export class SettingsError extends Error {
  constructor(status, code, message, errors = []) { super(message); this.status = status; this.code = code; this.errors = errors; }
}

const toList = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);

function normalize(key, v) {
  const d = defaultSettings()[key];
  if (Array.isArray(d)) return toList(v);
  if (typeof d === 'number') return Number(v);
  if (typeof d === 'boolean') return v === true || /^(true|yes|1)$/i.test(String(v));
  return v === null || v === undefined ? '' : String(v);
}

function readText(cfg) {
  try { return fs.readFileSync(cfg.settingsPath, 'utf8'); } catch { return null; }
}

// Changes whenever Settings.md or this computer's feeds do, so a save made over an edit from
// Obsidian (or `sec init`) is refused, not merged blind.
export function settingsVersion(text, feeds = []) {
  if (text === null && !feeds.length) return 'none';
  return crypto.createHash('sha256').update(JSON.stringify([text, feeds])).digest('hex').slice(0, 16);
}

const pointerFeeds = (cfg) => toList(cfg.pointer?.[FEEDS]);

// To the pointer this config was loaded from. Re-read under the pointer lock, so a key saved
// meanwhile (`sec email key set`, Bank) isn't dropped by a copy read when the page loaded.
function writeFeeds(cfg, feeds) {
  updatePointer(cfg.pointerPath, (p) => ({ ...p, [FEEDS]: feeds }));
}

export function settingsView(cfg) {
  const s = cfg.settings;
  const values = Object.fromEntries(EDITABLE.map((k) => [k, normalize(k, s[k])]));
  for (const k of ['briefing_morning', 'briefing_evening', 'study_scan_time']) if (values[k].trim() === 'off') values[k] = '';
  return {
    vault: path.basename(cfg.vault),
    root: cfg.root,
    settings_path: path.relative(cfg.vault, cfg.settingsPath),
    settings_found: cfg.settingsFound,
    version: settingsVersion(readText(cfg), pointerFeeds(cfg)),
    platform: process.platform,
    values,
    calendar_feeds: toList(s[FEEDS]).map(redact),
    // Only the multi-inbox list; the legacy single email_backend stays in `values`.
    inboxes: usesInboxList(s) ? inboxes(s).map((i) => {
      const view = { name: i.name, provider: i.provider, from: i.from, addresses: i.addresses, server: i.server, url: i.url || '' };
      if (isApiInbox(i)) {
        const src = inboxKeyFor(cfg.pointer, i).source;
        view.key = src === 'none' ? 'missing' : /RESEND_API_KEY_|resend_api_key_/.test(src) ? 'own' : 'shared'; // never the key itself
      }
      return view;
    }) : [],
    read_only: {
      calendar_publish_command: String(s.calendar_publish_command ?? ''),
      publish_command_is_default: s.calendar_publish_command === DEFAULT_PUBLISH_COMMAND,
      briefing_allowed_tools: toList(s.briefing_allowed_tools),
    },
  };
}

function checkString(key, v) {
  if (typeof v !== 'string') throw new SettingsError(400, 'bad_type', `${key} must be text`);
  if (/[\r\n]/.test(v)) throw new SettingsError(400, 'bad_value', `${key} must be a single line`);
  if (v.length > MAX_LEN) throw new SettingsError(400, 'bad_value', `${key} is too long`);
  return v.trim();
}

function coerceChange(key, v) {
  const d = defaultSettings()[key];
  if (Array.isArray(d)) {
    if (!Array.isArray(v) || v.length > MAX_ITEMS) throw new SettingsError(400, 'bad_type', `${key} must be a list`);
    return v.map((x) => checkString(key, x)).filter(Boolean);
  }
  if (typeof d === 'number') {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new SettingsError(400, 'bad_type', `${key} must be a number`);
    return v;
  }
  if (typeof d === 'boolean') {
    if (typeof v !== 'boolean') throw new SettingsError(400, 'bad_type', `${key} must be true or false`);
    return v;
  }
  return checkString(key, v);
}

function feedUrlOk(u) {
  try { return ['http:', 'https:', 'webcal:', 'webcals:'].includes(new URL(u).protocol); } catch { return false; }
}

// { keep: [indexes of current feeds], add: [new urls] } → the new list. Kept feeds never leave the server.
function feedsChange(current, v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new SettingsError(400, 'bad_type', 'calendar_feeds must be { keep, add }');
  const keep = v.keep ?? current.map((_, i) => i);
  const add = v.add ?? [];
  if (!Array.isArray(keep) || !keep.every((i) => Number.isInteger(i) && i >= 0 && i < current.length)) throw new SettingsError(400, 'bad_value', 'calendar_feeds.keep must list existing feeds');
  if (!Array.isArray(add) || add.length > MAX_ITEMS) throw new SettingsError(400, 'bad_type', 'calendar_feeds.add must be a list');
  const added = add.map((u) => checkString('calendar_feeds', u)).filter(Boolean);
  const bad = added.filter((u) => !feedUrlOk(u));
  if (bad.length) throw new SettingsError(422, 'invalid', 'Invalid settings', bad.map(() => 'calendar_feeds: each feed must be an http(s) or webcal:// URL'));
  return [...new Set(keep)].sort((a, b) => a - b).map((i) => current[i]).concat(added);
}

// [{ name, provider, from, addresses, server }] → flat updates: email_inboxes, each inbox's keys, and
// removal (undefined) of the keys of inboxes no longer listed.
function inboxesChange(current, v) {
  if (!Array.isArray(v) || v.length > 20) throw new SettingsError(400, 'bad_type', 'email_inboxes must be a list of inboxes');
  const updates = {}; const names = [];
  for (const i of v) {
    if (!i || typeof i !== 'object' || Array.isArray(i)) throw new SettingsError(400, 'bad_type', 'each inbox must be { name, provider, from, addresses, server }');
    for (const k of Object.keys(i)) if (k !== 'name' && !INBOX_FIELDS.includes(k)) throw new SettingsError(400, 'unknown', `Unknown inbox field "${k}"`);
    const name = checkString(INBOXES, i.name ?? '').toLowerCase();
    names.push(name);
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(name)) continue; // validateInboxes reports it
    const provider = checkString(inboxKey(name, 'provider'), i.provider ?? 'connector');
    updates[inboxKey(name, 'provider')] = provider;
    const from = checkString(inboxKey(name, 'from'), i.from ?? '');
    updates[inboxKey(name, 'from')] = from && provider !== 'connector' ? from : undefined;
    if (i.addresses !== undefined && (!Array.isArray(i.addresses) || i.addresses.length > MAX_ITEMS)) throw new SettingsError(400, 'bad_type', `${inboxKey(name, 'addresses')} must be a list`);
    const addrs = (i.addresses ?? []).map((a) => checkString(inboxKey(name, 'addresses'), a)).filter(Boolean);
    updates[inboxKey(name, 'addresses')] = addrs.length ? addrs : undefined;
    const server = checkString(inboxKey(name, 'server'), i.server ?? '');
    updates[inboxKey(name, 'server')] = server && provider === 'connector' ? server : undefined;
    const url = checkString(inboxKey(name, 'url'), i.url ?? '');
    updates[inboxKey(name, 'url')] = url || undefined;
  }
  updates[INBOXES] = names;
  for (const k of Object.keys(current)) if (isInboxKey(k) && !names.includes(parseInboxKey(k).name)) updates[k] = undefined;
  // A default that no longer exists is cleared (unless this save sets it).
  if (current.email_default_inbox && !names.includes(current.email_default_inbox)) updates.email_default_inbox = '';
  return updates;
}

// body: { version, changes: { key: value } }. Returns { changed, schedule_changed }.
export function saveSettings(cfg, body) {
  if (!body || typeof body !== 'object' || !body.changes || typeof body.changes !== 'object' || Array.isArray(body.changes)) {
    throw new SettingsError(400, 'bad_request', 'Expected { version, changes }');
  }
  const text = readText(cfg);
  if (body.version !== settingsVersion(text, pointerFeeds(cfg))) {
    throw new SettingsError(409, 'changed', 'Your settings changed since this page loaded. Reload to see the current values.');
  }
  const current = cfg.settings;
  const updates = {};
  let inboxUpdates = null;
  for (const [key, v] of Object.entries(body.changes)) {
    if (READ_ONLY.includes(key) || INTERNAL.includes(key)) throw new SettingsError(400, 'read_only', `${key} can only be changed in Settings.md`);
    if (key === FEEDS) { updates[key] = feedsChange(toList(current[FEEDS]), v); continue; }
    if (key === INBOXES) { inboxUpdates = inboxesChange(current, v); continue; }
    if (isInboxKey(key)) throw new SettingsError(400, 'unknown', `Change inboxes through ${INBOXES}`);
    if (!EDITABLE.includes(key)) throw new SettingsError(400, 'unknown', `Unknown setting "${key}"`);
    let nv = coerceChange(key, v);
    if (['briefing_morning', 'briefing_evening', 'study_scan_time'].includes(key) && nv === 'off') nv = '';
    if (key === 'work_days' || key === 'briefing_days') nv = nv.map((d) => d.toLowerCase());
    updates[key] = nv;
  }
  for (const k of Object.keys(updates)) {
    if (JSON.stringify(updates[k]) === JSON.stringify(normalize(k, current[k]))) delete updates[k];
  }
  if (inboxUpdates) {
    const cmp = (k, val) => JSON.stringify(Array.isArray(val) ? val : val ?? '');
    for (const [k, val] of Object.entries(inboxUpdates)) {
      if (k in updates) continue; // an explicit email_default_inbox in this save wins
      const cur = isInboxKey(k) && parseInboxKey(k).field === 'addresses' || k === INBOXES ? toList(current[k]) : current[k];
      const nv = val === undefined && Array.isArray(cur) ? [] : val;
      if (cmp(k, nv) !== cmp(k, cur)) updates[k] = val;
    }
  }
  const changed = [...new Set(Object.keys(updates).map((k) => (isInboxKey(k) ? INBOXES : k)))];
  if (!changed.length) return { changed, schedule_changed: false };

  const merged = { ...current, ...updates };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  const errors = validateSettings(merged);
  if (errors.length) throw new SettingsError(422, 'invalid', 'Invalid settings', errors);
  if (updates.tag_prefix) updates.tags = [`${updates.tag_prefix}/settings`];

  // Feeds go to the pointer; a copy left in Settings.md by an older version is dropped from it.
  const feeds = updates[FEEDS];
  delete updates[FEEDS];
  if (feeds) {
    writeFeeds(cfg, feeds);
    if (text !== null && /^calendar_feeds:/m.test(text)) updates[FEEDS] = undefined;
  }
  if (!Object.keys(updates).length) return { changed, schedule_changed: false };

  let next;
  if (text === null) {
    const { type, tags, ...rest } = merged;
    for (const k of MACHINE_ONLY) delete rest[k];
    for (const k of Object.keys(rest)) if (rest[k] === undefined) delete rest[k];
    next = buildNote({ type: 'settings', tags: [`${merged.tag_prefix}/settings`], ...rest }, SETTINGS_BODY);
  } else {
    next = setNoteFields(text, updates);
  }
  fs.mkdirSync(path.dirname(cfg.settingsPath), { recursive: true });
  const tmp = `${cfg.settingsPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, next, { mode: 0o600 });
  fs.renameSync(tmp, cfg.settingsPath);
  return { changed, schedule_changed: changed.some((k) => k.startsWith('briefing_') || ['study_scan_time', 'study_support', 'triage_every_hours', 'work_start', 'work_end', 'work_days', 'hard_stop'].includes(k)) };
}
