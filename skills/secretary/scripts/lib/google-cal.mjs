// Google Calendar read through the Calendar REST API with incremental sync (#78), instead of the
// secret iCal address, which Google regenerates on its own schedule and can lag by hours.
// The secretary only reads: Claude's writes still go through the claude.ai calendar connector,
// and they show up here on the next sync.
//
// Auth: the user's own OAuth client (type Desktop app; Google's "Personal" audience avoids the
// unverified-app screen and the 7-day test-user token expiry). `sec cal google login` runs a
// loopback redirect on 127.0.0.1 with PKCE (S256). Scope: calendar.events.readonly.
// Where things live:
//   pointer file (machine-only, not secret)  google_calendar (off|api), google_client_id, google_calendar_ids
//   OS secret store (lib/secrets.mjs)        the refresh token and the client secret
//   ~/.cache/claude-secretary/google-events.json (600)  events and sync tokens, never the vault
// Sync: a full sync of today −30 days to +1 year, widened to an older or later asked range (singleEvents, every page, nextSyncToken), then
// events.list?syncToken=… with nothing else (Google returns 400 if time filters are added).
// Cancelled events are removed; 410 Gone clears that calendar and syncs it again in full.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { readPointer, writePointer } from './config.mjs';
import { getSecret, setSecret, deleteSecret, storeKind, scrubSecrets } from './secrets.mjs';
import { zonedToUtc } from './tz.mjs';

export const SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';
export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API_URL = 'https://www.googleapis.com/calendar/v3';
const REFRESH = 'google_refresh_token'; const SECRET = 'google_client_secret';
const DAY = 86400000;

// $SECRETARY_GOOGLE_OAUTH_URL / $SECRETARY_GOOGLE_API_URL point at a local mock (tests). They carry
// the user's tokens, so only http(s) on this machine is accepted, as for Resend and Plaid.
function localBase(v, fallback) {
  const s = String(v || '').trim();
  if (!s) return fallback;
  try {
    const u = new URL(s);
    if (/^https?:$/.test(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && !u.username && !u.password) return u.origin;
  } catch { /* not a URL */ }
  return fallback;
}
const tokenUrl = () => { const b = localBase(process.env.SECRETARY_GOOGLE_OAUTH_URL, null); return b ? `${b}/token` : TOKEN_URL; };
const apiUrl = () => { const b = localBase(process.env.SECRETARY_GOOGLE_API_URL, null); return b ? `${b}/calendar/v3` : API_URL; };

export class GoogleError extends Error { constructor(code, message, status = 0) { super(message); this.code = code; this.status = status; } }

// ---------- config ----------

const CLIENT_ID = /^[0-9]{3,30}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/;
export const validClientId = (v) => CLIENT_ID.test(String(v || '').trim());
const CAL_ID = /^[A-Za-z0-9._%+@#-]{1,200}$/;

export function googleConfig(ptr = readPointer() || {}) {
  const ids = (Array.isArray(ptr.google_calendar_ids) ? ptr.google_calendar_ids : String(ptr.google_calendar_ids || 'primary').split(','))
    .map((x) => String(x).trim()).filter((x) => CAL_ID.test(x));
  return { mode: ptr.google_calendar === 'api' ? 'api' : 'off', client_id: String(ptr.google_client_id || ''), calendar_ids: ids.length ? ids : ['primary'] };
}
export const googleOn = (ptr) => googleConfig(ptr).mode === 'api';

export function setGoogleConfig({ mode, clientId, calendarIds } = {}) {
  if (mode !== undefined && !['off', 'api'].includes(mode)) throw new GoogleError('bad_value', 'google_calendar must be off or api');
  if (clientId !== undefined && clientId !== '' && !validClientId(clientId)) throw new GoogleError('bad_value', 'That is not an OAuth client ID (it ends in .apps.googleusercontent.com).');
  if (calendarIds !== undefined && !calendarIds.every((x) => CAL_ID.test(x))) throw new GoogleError('bad_value', 'Calendar IDs look like primary or name@group.calendar.google.com.');
  writePointer((p) => ({
    ...p,
    ...(mode !== undefined ? { google_calendar: mode } : {}),
    ...(clientId !== undefined ? { google_client_id: clientId } : {}),
    ...(calendarIds !== undefined ? { google_calendar_ids: calendarIds } : {}),
  }));
  return googleConfig();
}

export function storeClientSecret(v) { return setSecret(SECRET, String(v).trim()); }
export const secretValues = () => [getSecret(REFRESH), getSecret(SECRET)].filter(Boolean);

// ---------- OAuth: loopback + PKCE ----------

export function pkce() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

export function authUrl({ clientId, redirectUri, challenge, state }) {
  const u = new URL(AUTH_URL);
  for (const [k, v] of Object.entries({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE, code_challenge: challenge, code_challenge_method: 'S256', state, access_type: 'offline', prompt: 'consent' })) u.searchParams.set(k, v);
  return u.toString();
}

async function tokenCall(params, fetchImpl = globalThis.fetch) {
  let res;
  try {
    res = await fetchImpl(tokenUrl(), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(params).toString(), signal: AbortSignal.timeout(20000) });
  } catch (e) { throw new GoogleError('network', `Could not reach Google: ${e.message}`); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.error === 'invalid_grant') throw new GoogleError('reauth', 'Google Calendar needs you to sign in again: run `sec cal google login`.', res.status);
    throw new GoogleError('oauth', `Google sign-in failed (${res.status} ${data.error || ''}${data.error_description ? `: ${data.error_description}` : ''}).`, res.status);
  }
  return data;
}

// Runs the loopback sign-in: serves one redirect on 127.0.0.1, checks state, swaps the code (with
// the PKCE verifier) for tokens and stores the refresh token. `onUrl` gets the URL to open.
export async function login({ onUrl, timeoutMs = 5 * 60000, fetchImpl } = {}) {
  const cfg = googleConfig();
  if (!cfg.client_id) throw new GoogleError('not_set_up', 'No OAuth client yet: run `sec cal google setup` first.');
  const clientSecret = getSecret(SECRET);
  const { verifier, challenge } = pkce();
  const state = crypto.randomBytes(16).toString('base64url');
  let finish;
  const done = new Promise((resolve, reject) => { finish = { resolve, reject }; });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname !== '/callback') { res.statusCode = 404; return res.end(); }
    const page = (msg) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('Content-Security-Policy', "default-src 'none'"); res.end(`<!doctype html><title>Secretary</title><p>${msg}</p>`); };
    if (u.searchParams.get('state') !== state) { res.statusCode = 400; page('This sign-in link is not the one Secretary started. Close this tab.'); return; }
    if (u.searchParams.get('error')) { page('Sign-in was cancelled. You can close this tab.'); finish.reject(new GoogleError('denied', `Google sign-in did not finish (${u.searchParams.get('error')}).`)); return; }
    const code = u.searchParams.get('code');
    if (!code) { res.statusCode = 400; page('No code came back. Close this tab and try again.'); return; }
    page('Signed in. You can close this tab and go back to Secretary.');
    finish.resolve(code);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
  const timer = setTimeout(() => finish.reject(new GoogleError('timeout', 'Sign-in timed out; run `sec cal google login` again.')), timeoutMs);
  try {
    await onUrl(authUrl({ clientId: cfg.client_id, redirectUri, challenge, state }));
    const code = await done;
    const tok = await tokenCall({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: cfg.client_id, ...(clientSecret ? { client_secret: clientSecret } : {}), redirect_uri: redirectUri }, fetchImpl);
    if (!tok.refresh_token) throw new GoogleError('no_refresh', 'Google sent no refresh token. Remove Secretary\'s access at myaccount.google.com/permissions, then sign in again.');
    const where = setSecret(REFRESH, tok.refresh_token);
    if (!String(tok.scope || SCOPE).split(' ').includes(SCOPE)) throw new GoogleError('scope', 'Calendar access was not granted; sign in again and allow it.');
    clearCache();
    return { signed_in: true, stored_in: where === 'file' ? 'a 600 file beside the pointer' : where === 'keychain' ? 'the macOS Keychain' : 'the system keyring' };
  } finally { clearTimeout(timer); server.close(); }
}

export function logout() { deleteSecret(REFRESH); clearCache(); return { signed_out: true }; }

// Access tokens live in memory only (an hour each); the dashboard server keeps one between polls.
let access = null;
async function accessToken(fetchImpl) {
  if (access && access.expires > Date.now() + 60000) return access.token;
  const cfg = googleConfig();
  const refresh = getSecret(REFRESH);
  if (!refresh) throw new GoogleError('reauth', 'Google Calendar isn\'t signed in yet: run `sec cal google login`.');
  const clientSecret = getSecret(SECRET);
  const tok = await tokenCall({ grant_type: 'refresh_token', refresh_token: refresh, client_id: cfg.client_id, ...(clientSecret ? { client_secret: clientSecret } : {}) }, fetchImpl);
  access = { token: tok.access_token, expires: Date.now() + (Number(tok.expires_in) || 3600) * 1000 };
  return access.token;
}
export const _resetAccess = () => { access = null; };

// ---------- the events cache ----------

export function cachePath() {
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'claude-secretary', 'google-events.json');
}
function readCache() { try { return JSON.parse(fs.readFileSync(cachePath(), 'utf8')); } catch { return { calendars: {} }; } }
function writeCache(c) {
  const f = cachePath(); fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(c), { mode: 0o600 }); fs.renameSync(tmp, f);
}
export function clearCache() { try { fs.rmSync(cachePath()); } catch { /* none */ } }

// ---------- sync ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One API GET with truncated exponential backoff on rate limits (403 rateLimitExceeded, 429).
async function apiGet(pathname, query, { fetchImpl = globalThis.fetch, tries = 4, baseDelay = 500 } = {}) {
  const u = new URL(apiUrl() + pathname);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  for (let i = 0; ; i++) {
    const token = await accessToken(fetchImpl);
    let res;
    try { res = await fetchImpl(u.toString(), { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) }); } catch (e) {
      throw new GoogleError('network', `Could not reach Google Calendar: ${e.message}`);
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    const reason = data?.error?.errors?.[0]?.reason || data?.error?.status || '';
    if (res.status === 410) throw new GoogleError('gone', 'sync token expired', 410);
    if (res.status === 401) { access = null; if (i === 0) continue; throw new GoogleError('reauth', 'Google Calendar needs you to sign in again: run `sec cal google login`.', 401); }
    const limited = res.status === 429 || (res.status === 403 && /rate|quota/i.test(reason));
    if (limited && i < tries - 1) { await sleep(Math.min(8000, baseDelay * 2 ** i) * (0.75 + Math.random() * 0.5)); continue; }
    throw new GoogleError(limited ? 'rate_limited' : 'api', `Google Calendar ${res.status}${reason ? ` (${reason})` : ''}: ${data?.error?.message || 'request failed'}`, res.status);
  }
}

// Full or incremental sync of one calendar into the cache entry `c`.
// A full sync covers today −30 days to +1 year, widened to the asked range plus 30 days of slack
// (so paging back day by day doesn't start over every day) and to the window it replaces.
async function syncOne(id, c, { now, fetchImpl, baseDelay, fromMs = now, toMs = now, prev = null, resolved = null }) {
  const full = !c?.sync_token;
  const window = {
    min: Math.min(now - 30 * DAY, fromMs - 30 * DAY, prev?.min ?? Infinity),
    max: Math.max(now + 365 * DAY, toMs + 30 * DAY, prev?.max ?? -Infinity),
  };
  const entry = full ? { events: {}, window, ...(resolved ? { resolved_id: resolved } : {}) } : c;
  let pageToken; let next = null;
  do {
    const q = full
      ? { singleEvents: true, timeMin: new Date(entry.window.min).toISOString(), timeMax: new Date(entry.window.max).toISOString(), maxResults: 2500, pageToken }
      : { singleEvents: true, syncToken: entry.sync_token, maxResults: 2500, pageToken };
    const data = await apiGet(`/calendars/${encodeURIComponent(id)}/events`, q, { fetchImpl, baseDelay });
    for (const ev of data.items || []) {
      if (ev.status === 'cancelled') delete entry.events[ev.id];
      else entry.events[ev.id] = slim(ev);
    }
    // "primary" is an alias: learn the real calendar ID (the account's address), so Google's iCal
    // export of the same calendar, whose address carries that ID, can be recognised and skipped.
    if (id === 'primary' && !entry.resolved_id) entry.resolved_id = primaryIdFrom(data);
    pageToken = data.nextPageToken;
    if (data.nextSyncToken) next = data.nextSyncToken;
  } while (pageToken);
  return { ...entry, sync_token: next || entry.sync_token, fetched_at: Date.now(), full };
}

// The primary calendar's real ID from an events.list page: an event the user organises (or is
// invited to) carries their address with self: true; otherwise the list's own summary, which for
// the primary calendar is the address unless the user renamed it. Only the address is kept.
function primaryIdFrom(data) {
  const isAddr = (v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
  for (const ev of data.items || []) {
    if (ev.organizer?.self && isAddr(ev.organizer.email)) return ev.organizer.email.toLowerCase();
    if (ev.creator?.self && isAddr(ev.creator.email)) return ev.creator.email.toLowerCase();
    const me = (ev.attendees || []).find((a) => a?.self && isAddr(a.email));
    if (me) return me.email.toLowerCase();
  }
  return isAddr(data.summary) ? data.summary.toLowerCase() : undefined;
}

// Every ID the API reads, with "primary" resolved once a sync has learned it.
export function googleCalendarIds(ids = googleConfig().calendar_ids) {
  const cache = readCache();
  const out = new Set(ids);
  for (const id of ids) if (cache.calendars?.[id]?.resolved_id) out.add(cache.calendars[id].resolved_id);
  return [...out];
}

// What the secretary needs from an event: no attendees' details, no conference data.
function slim(ev) {
  return {
    id: ev.id, ical_uid: ev.iCalUID, summary: ev.summary || '', location: ev.location || '', description: ev.description || '',
    status: ev.status || 'confirmed', transparent: ev.transparency === 'transparent',
    start: ev.start?.dateTime || ev.start?.date, end: ev.end?.dateTime || ev.end?.date, all_day: !ev.start?.dateTime,
    recurring: !!ev.recurringEventId, link: ev.htmlLink || '',
    // A count of the other guests (not who): the day plan keeps events with other people fixed (#101).
    others: (ev.attendees || []).filter((a) => a && !a.self && !a.resource).length,
    original_start: ev.originalStartTime?.dateTime || ev.originalStartTime?.date || undefined,
  };
}

// Incremental sync of every chosen calendar. 410 Gone: start that calendar over. A window that no
// longer covers [fromMs, toMs) (days passed, or a far date asked for) also starts over.
export async function syncGoogle({ fromMs = Date.now(), toMs = Date.now(), now = Date.now(), fetchImpl, baseDelay } = {}) {
  const cfg = googleConfig();
  const cache = readCache();
  const out = { synced: [], errors: [] };
  cache.calendars ||= {};
  // Calendars taken off the list leave the cache, so their last-synced events don't linger.
  for (const id of Object.keys(cache.calendars)) if (!cfg.calendar_ids.includes(id)) delete cache.calendars[id];
  for (const id of cfg.calendar_ids) {
    let c = cache.calendars[id];
    const prev = c?.window || null; const resolved = c?.resolved_id || null;
    if (c && (fromMs < c.window.min || toMs > c.window.max)) c = null;
    try {
      try { c = await syncOne(id, c, { now, fetchImpl, baseDelay, fromMs, toMs, prev, resolved }); } catch (e) {
        if (!(e instanceof GoogleError && e.code === 'gone')) throw e;
        c = await syncOne(id, null, { now, fetchImpl, baseDelay, fromMs, toMs, prev, resolved });
        c.recovered = true;
      }
      cache.calendars[id] = c;
      out.synced.push({ id, full: c.full, recovered: c.recovered || undefined, events: Object.keys(c.events).length });
    } catch (e) {
      out.errors.push({ id, code: e.code || 'error', message: scrubSecrets(e.message, secretValues()) });
      if (e.code === 'reauth') break;
    }
  }
  cache.synced_at = out.synced.length ? Date.now() : cache.synced_at || null;
  writeCache(cache);
  return { ...out, synced_at: cache.synced_at };
}

// Cached events overlapping [fromMs, toMs) as the occurrences collectEvents() merges.
export function cachedOccurrences(fromMs, toMs, tz) {
  const cache = readCache(); const out = []; const ids = googleConfig().calendar_ids;
  for (const [id, c] of Object.entries(cache.calendars || {})) {
    if (!ids.includes(id)) continue; // taken off the list: never shown, even before the next sync
    for (const ev of Object.values(c.events || {})) {
      const start = ev.all_day ? dateMs(ev.start, tz) : Date.parse(ev.start);
      const end = ev.all_day ? dateMs(ev.end, tz) : Date.parse(ev.end);
      if (!(end > fromMs && start < toMs)) continue;
      const orig = ev.original_start ? (ev.all_day ? dateMs(ev.original_start, tz) : Date.parse(ev.original_start)) : NaN;
      out.push({ uid: ev.ical_uid || ev.id, summary: ev.summary, location: ev.location, description: ev.description, url: ev.link, allDay: ev.all_day, start, end, status: ev.status === 'tentative' ? 'TENTATIVE' : 'CONFIRMED', transparent: ev.transparent, ours: /^\s*planned by the secretary\b/i.test(String(ev.description ?? '')), recurring: ev.recurring, others: ev.others || 0, event_id: ev.id, ...(Number.isFinite(orig) ? { originalStart: orig } : {}), source: `google:${id}` });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}
// All-day dates are walls in the user's zone, like the iCal path.
function dateMs(d, tz) { const [y, m, dd] = String(d).split('-').map(Number); return zonedToUtc(y, m, dd, 0, 0, 0, tz); }

// A calendar_feeds entry that is Google's iCal export of a calendar the API already reads.
export function feedIsGoogleApiCalendar(url, ids) {
  const m = String(url).match(/calendar\.google\.com\/calendar\/ical\/([^/]+)\//);
  if (!m) return false;
  const id = decodeURIComponent(m[1]).toLowerCase();
  return ids.some((x) => String(x).toLowerCase() === id);
}

// For collectEvents, `sec check` and the dashboard: sync now, then read the cache. Never throws:
// problems come back as warnings, with the re-auth one spelled out (never a silent empty day).
export async function googleEvents(fromMs, toMs, tz, { fetchImpl, baseDelay } = {}) {
  const warnings = [];
  let r;
  try { r = await syncGoogle({ fromMs, toMs, fetchImpl, baseDelay }); } catch (e) { r = { errors: [{ code: e.code || 'error', message: scrubSecrets(e.message, secretValues()) }], synced: [], synced_at: readCache().synced_at || null }; }
  for (const e of r.errors) warnings.push(e.code === 'reauth' ? e.message : `Google Calendar${e.id ? ` (${e.id})` : ''}: ${e.message}`);
  if (r.errors.length && r.synced_at) warnings.push(`Showing Google Calendar as of the last sync (${new Date(r.synced_at).toISOString().slice(0, 16).replace('T', ' ')} UTC).`);
  return { events: cachedOccurrences(fromMs, toMs, tz), warnings, synced_at: r.synced_at, reauth: r.errors.some((e) => e.code === 'reauth') };
}

export function googleStatus() {
  const cfg = googleConfig();
  const cache = readCache();
  return {
    google_calendar: cfg.mode, client_id: cfg.client_id ? `${cfg.client_id.slice(0, 6)}…` : '', calendar_ids: cfg.calendar_ids,
    client_secret: getSecret(SECRET) ? 'set' : 'not set', signed_in: !!getSecret(REFRESH), secret_store: storeKind(),
    synced_at: cache.synced_at ? new Date(cache.synced_at).toISOString() : null,
    calendars: Object.fromEntries(Object.entries(cache.calendars || {}).map(([id, c]) => [id, { events: Object.keys(c.events || {}).length, fetched_at: c.fetched_at ? new Date(c.fetched_at).toISOString() : null }])),
  };
}

