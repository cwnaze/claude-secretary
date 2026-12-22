// Local web dashboard: serves the prebuilt static UI and a JSON API. Reads are open; writes are narrow:
// POST /api/settings patches Settings.md (and the feeds in ~/.claude-secretary.json) and nothing else;
// POST /api/timelog appends one start/finish row for a block on today's calendar to that day's Time log note;
// POST /api/<action> (lib/dashboard-actions.mjs) runs one `sec` action through the same lib function and
// the same permission gate as the CLI. None of them sends email, invites or messages.
// Binds to 127.0.0.1 and rejects requests whose Host is not localhost, so other machines (and
// DNS-rebinding pages) can't read the vault through it. Every write also needs a localhost Origin
// and a JSON body, so other sites can't post to them.
// Cloud hosting (lib/hosting.mjs): with dashboard_auth set, the configured public host and origin
// are accepted too, and every request (static files included) must prove the owner's sign-in:
// a valid Cloudflare Access token, or a session from the passphrase login. GET /healthz is the
// one exception (it says "ok" and nothing else), for a container's readiness probe.
// POST /api/chat/message talks to the user's own Claude Code (lib/chat.mjs) and streams the reply
// back as NDJSON; POST /api/chat/reset ends that conversation. Calendar changes it proposes run
// only through the same gate as `sec ics` (ask: after the user's yes on the page).
// POST /api/tts turns text into speech with tts_provider (Kokoro on this computer, or ElevenLabs) and
// returns the MP3; it writes nothing but a Log.md row when a fallback voice had to read instead.
// GET /api/tts/voices lists the provider's voices for Settings (read here; the ElevenLabs key stays
// here). The built-in Kokoro (lib/kokoro-local.mjs) stays loaded in this process between reads.
// GET /api/home also says which version this server runs and, when a newer one is installed on
// disk (an update ran while it was up), restart_needed: true (lib/running.mjs).

import { todayIn } from './tz.mjs';
import { cacheDir } from './calendar.mjs';
import { planDay } from './dayplan.mjs';
import { logAction } from './vault.mjs';
import { dismissItem, draftView, HeldError } from './held.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, studyOn, permission, GateError } from './config.mjs';
import { homeData, contactsData, inboxData, expensesData } from './dashboard.mjs';
import { settingsView, saveSettings, SettingsError } from './settings-api.mjs';
import { dashboardTime, TimeError } from './timelog.mjs';
import { studyData } from './study.mjs';
import { plaidSummary } from './plaid.mjs';
import { createChatManager, chatView, ChatError, LIMITS as CHAT_LIMITS } from './chat.mjs';
import { newsRecap } from './news.mjs';
import { ACTION_NAMES, ActionError, MAX_ACTION_BODY, runAction, createLinkManager, bankView, featuresView, timeView } from './dashboard-actions.mjs';
import { synthesize, ttsStatus, listVoices, warmVoice, elevenKey, elevenKeyState, scrubElevenKey, logFallback, skipSig, skippedUntil, SKIP_MS, TtsError } from './tts.mjs';
import { localKokoro } from './kokoro-local.mjs';
import { createMailbox, draftFromDashboard, MailError } from './mailbox.mjs';
import { DEFAULT_PORT, createVersionCheck } from './running.mjs';
import { LOCAL_ONLY, isAllowedHost, isAllowedOrigin, createAccessVerifier, accessToken, createPasswordAuth, parseCookies, SESSION_COOKIE, LOGIN_HTML } from './hosting.mjs';

export { DEFAULT_PORT };
export const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../ui');

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webp': 'image/webp',
};

// The Inbox page shows mail in a sandboxed frame that inherits this page's policy: it may load
// remote images, which the frame's own stricter policy blocks until the user asks for them.
const INBOX_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; font-src 'self' data:; connect-src 'self'; frame-src 'self' about:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra });
  res.end(body);
}
const json = (res, status, obj, extra = {}) => send(res, status, JSON.stringify(obj), TYPES['.json'], extra);

export function isLocalHost(host) {
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(host || ''));
}

// A cross-site form or fetch can't pass all three: browsers always send Origin on POST,
// and a JSON content type forces a CORS preflight this server never answers.
// `hosting` adds the configured public origin (https://secretary.example.com) when auth is on.
export function isSameSiteWrite(headers, hosting = LOCAL_ONLY) {
  if (!isAllowedOrigin(headers.origin, hosting)) return false;
  const site = headers['sec-fetch-site'];
  if (site && site !== 'same-origin') return false;
  return /^application\/json\s*(;|$)/i.test(String(headers['content-type'] || ''));
}

const MAX_BODY = 64 * 1024;
const MAX_TIMELOG_BODY = 2 * 1024;
function readJson(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0; let over = false; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      // Too big: stop keeping it, but let a modest excess drain so the client still reads the 413
      // (sent with Connection: close). Far too big: drop the connection.
      if (over) { if (size > 16 * max) req.destroy(); return; }
      if (size > max) { over = true; chunks.length = 0; reject(new SettingsError(413, 'too_large', 'Request body too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new SettingsError(400, 'bad_json', 'Body must be JSON')); }
    });
    req.on('error', reject);
  });
}

// Next's static export writes /inbox as inbox.html (or inbox/index.html).
export function resolveStatic(uiDir, urlPath) {
  let p;
  try { p = decodeURIComponent(urlPath.split('?')[0]); } catch { return null; }
  const base = path.resolve(uiDir);
  const candidates = p.endsWith('/') ? [p + 'index.html'] : [p, p + '.html', p + '/index.html'];
  for (const c of candidates) {
    const f = path.resolve(base, '.' + c);
    if (f !== base && !f.startsWith(base + path.sep)) return null;
    try { if (fs.statSync(f).isFile()) return f; } catch { /* next candidate */ }
  }
  return null;
}

const ACTION_ROUTES = new Map(ACTION_NAMES.map((n) => [`/api/${n}`, n]));
const CHAT_ROUTES = ['/api/chat/message', '/api/chat/reset'];
// The mail client (lib/mailbox.mjs): state changes are local, send is gated, draft writes a note.
const MAIL_POSTS = { '/api/mail/state': 32 * 1024, '/api/mail/send': 15 * 1024 * 1024, '/api/mail/draft': 256 * 1024 };
const INPUT_ROUTE = '/api/input/resolve';
const WRITES = ['/api/settings', '/api/timelog', '/api/tts', '/api/tts/warm', ...ACTION_ROUTES.keys(), ...CHAT_ROUTES, ...Object.keys(MAIL_POSTS)];
const POST_ONLY = ['/api/timelog', '/api/tts/warm', INPUT_ROUTE, ...ACTION_ROUTES.keys(), ...CHAT_ROUTES, ...Object.keys(MAIL_POSTS)];

// Read aloud: at most this much text per request (the page sends a briefing a few sentences at a
// time) and this many requests at once, so a stuck page can't run up an ElevenLabs bill.
export const TTS_LIMITS = { maxBody: 16 * 1024, maxText: 4000, inFlight: 3 };

// The page reads a sentence at a time, so one Log.md row per kind of fallback every few minutes.
function logOnce(state, cfg, r, key) {
  const k = `${r.fallback_from}>${r.provider}:${(r.failures || [])[0]?.code}`;
  if ((state.logged.get(k) || 0) > state.clock()) return;
  if (logFallback(cfg, r, key)) state.logged.set(k, state.clock() + SKIP_MS);
}

async function ttsSpeak(req, res, cfg, state) {
  let body;
  try { body = await readJson(req, TTS_LIMITS.maxBody); } catch (e) {
    if (e.status === 413) res.setHeader('Connection', 'close');
    return json(res, e.status || 400, { error: e.code || 'bad_json', message: e.message });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'bad_request', message: 'Expected a JSON object' });
  for (const k of Object.keys(body)) if (k !== 'text') return json(res, 400, { error: 'unknown', message: `Unknown field "${k}"` });
  if (typeof body.text !== 'string' || !body.text.trim()) return json(res, 400, { error: 'missing', message: 'text is required' });
  if (body.text.length > TTS_LIMITS.maxText) return json(res, 413, { error: 'too_long', message: `At most ${TTS_LIMITS.maxText} characters at a time` });
  if (state.busy >= TTS_LIMITS.inFlight) return json(res, 429, { error: 'busy', message: 'Already reading aloud. Try again in a moment.' });
  const key = elevenKey(cfg.pointer).key;
  const ctrl = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ctrl.abort(); });
  state.busy++;
  try {
    const r = await synthesize(cfg, body.text, { signal: ctrl.signal, skip: state.skip, now: state.clock(), local: state.local });
    if (r.fallback_from) logOnce(state, cfg, r, key);
    return send(res, 200, r.audio, r.mime, {
      'X-Secretary-TTS-Provider': r.provider,
      ...(r.fallback_from ? { 'X-Secretary-TTS-Fallback-From': r.fallback_from, 'X-Secretary-TTS-Reason': encodeURIComponent(scrubElevenKey(r.reason, key).slice(0, 300)) } : {}),
    });
  } catch (e) {
    if (!(e instanceof TtsError)) throw e;
    // Only the browser's voice is left: the page speaks it, and says why.
    if (e.code === 'browser' && e.fallback_from) logOnce(state, cfg, { provider: 'browser', fallback_from: e.fallback_from, failures: e.failures }, key);
    return json(res, e.status, { error: e.code, message: scrubElevenKey(e.message, key), ...(e.fallback_from ? { fallback_from: e.fallback_from, reason: scrubElevenKey(e.reason, key) } : {}) });
  } finally { state.busy--; }
}

// The chat reply as it is made: one JSON object per line (session, status, delta, proposal,
// action, notice, done, error). Errors found before the first line go out as plain JSON.
async function chatMessage(req, res, chat) {
  let body;
  try { body = await readJson(req, CHAT_LIMITS.maxBody); } catch (e) {
    if (e.status === 413) res.setHeader('Connection', 'close');
    return json(res, e.status || 400, { error: e.code || 'bad_json', message: e.message });
  }
  const ctrl = new AbortController();
  let started = false;
  const emit = (obj) => {
    if (!started) {
      started = true;
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', ...SECURITY_HEADERS });
    }
    if (!res.writableEnded) res.write(`${JSON.stringify(obj)}\n`);
  };
  // The page went away (tab closed, Stop pressed): stop Claude too.
  res.on('close', () => { if (!res.writableFinished) ctrl.abort(); });
  try {
    await chat.message(body, emit, { signal: ctrl.signal });
  } catch (e) {
    const known = e instanceof ChatError;
    if (!started) return json(res, known ? e.status : 500, { error: known ? e.code : 'internal', message: e.message });
    emit({ type: 'error', error: known ? e.code : 'internal', message: e.message });
  }
  if (!res.writableEnded) res.end();
}

// The sign-in check for one request under `hosting`: { ok } or { ok: false, status, ... }.
function createAuth(hosting, { fetchImpl, clock }) {
  if (hosting.auth === 'cloudflare-access') {
    const v = createAccessVerifier({ team: hosting.access.team, aud: hosting.access.aud, ...(fetchImpl ? { fetchImpl } : {}), now: clock });
    return { mode: 'cloudflare-access', async check(req) { return v.verify(accessToken(req.headers)); } };
  }
  if (hosting.auth === 'password') {
    const pw = createPasswordAuth({ hash: hosting.passwordHash, now: clock });
    return { mode: 'password', pw, async check(req) { return { ok: pw.check(parseCookies(req.headers.cookie)[SESSION_COOKIE]) }; } };
  }
  return { mode: 'off', async check() { return { ok: true }; } };
}

function sessionCookie(hosting, token, maxAgeS) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${hosting.publicOrigin.startsWith('https:') ? '; Secure' : ''}`;
}

// POST /auth/login and /auth/logout (password mode only).
async function passwordRoute(req, res, url, hosting, auth) {
  if (req.method !== 'POST') return send(res, 405, 'Method not allowed', undefined, { Allow: 'POST' });
  if (!isSameSiteWrite(req.headers, hosting)) return json(res, 403, { error: 'forbidden', message: 'Sign in from the dashboard page.' });
  if (url.pathname === '/auth/logout') {
    auth.pw.logout(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
    return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(hosting, '', 0) });
  }
  let body;
  try { body = await readJson(req, 2 * 1024); } catch (e) { return json(res, e.status || 400, { error: e.code || 'bad_json', message: e.message }); }
  const r = auth.pw.login(typeof body?.password === 'string' ? body.password : '');
  if (r.status === 429) return json(res, 429, { error: 'too_many_attempts', message: `Too many wrong tries. Try again in ${Math.ceil(r.retryAfter / 60)} min.` }, { 'Retry-After': String(r.retryAfter) });
  if (!r.ok) return json(res, 401, { error: 'wrong_password', message: 'Wrong passphrase.' });
  return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(hosting, r.token, Math.floor(auth.pw.ttlMs / 1000)) });
}

// versionInfo: () => { version, installed_version, restart_needed } for GET /api/home.
// The day plan's change set as calendar changes in the chat's proposal format.
const planProposals = (plan) => plan.changes.map((c) => (c.op === 'add'
  ? { action: 'add', summary: c.title, start: c.start.slice(0, 16), end: c.end.slice(0, 16), description: 'Planned by the secretary' }
  : { action: 'update', uid: c.event_id || c.uid, start: c.to.start.slice(0, 16), end: c.to.end.slice(0, 16) }));

// The calendar is the plan (#101, #122): with permission_manage_calendar: auto, the dashboard puts
// today's plan on the calendar by itself. It runs on a timer, never from a page request (reads stay
// reads). Every change it makes is remembered for the day (cache, mode 600): an event it added is
// never added again under that title, and an event it moved is not moved again, even when the
// calendar copy hasn't caught up yet and the plan comes out a little different.
const AUTO_EVERY_MS = 5 * 60 * 1000;
const sig = (c) => (c.op === 'add' ? `add:${c.title}` : `move:${c.event_id || c.uid}`);
function createAutoPlan({ chats, clock, getConfig }) {
  const file = () => path.join(cacheDir(), 'day-plan-applied.json');
  const read = () => { try { const d = JSON.parse(fs.readFileSync(file(), 'utf8')); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; } catch { return {}; } };
  const write = (d) => { try { fs.mkdirSync(path.dirname(file()), { recursive: true }); fs.writeFileSync(file(), JSON.stringify(d), { mode: 0o600 }); } catch { /* best effort */ } };
  let running = null;
  const tick = async () => {
    if (running) return running;
    running = (async () => {
      let cfg; try { cfg = getConfig(); } catch { return; }
      const s = cfg.settings;
      if (permission(s, 'manage_calendar') !== 'auto') return;
      const date = todayIn(s.timezone, clock());
      let plan; try { plan = await planDay(cfg, date, { now: clock() }); } catch { return; }
      const all = read();
      for (const k of Object.keys(all)) if (k < date) delete all[k]; // only today's
      const day = all[date] || (all[date] = { done: [], status: null });
      const todo = (plan.changes || []).filter((c) => !day.done.includes(sig(c)));
      if (!plan.change_id || !todo.length) return;
      // Claimed before the write: a crash mid-way can leave one out, never add one twice.
      day.done.push(...todo.map(sig)); day.status = 'applying'; write(all);
      let ok = false; let message = '';
      try {
        if (s.calendar_backend === 'remote-ics') {
          if (todo.length !== plan.changes.length) { ok = true; return; } // the file is the source: a partial set waits for the next plan
          const r = await runAction(cfg, 'day/apply', { date, expect: plan.change_id, confirmed: true }, { now: clock() });
          ok = r.applied >= 0;
        } else {
          const r = await chats.applyChanges(planProposals({ changes: todo }));
          ok = r.ok; message = r.results.find((x) => !x.ok)?.message || '';
          try { await runAction(cfg, 'calendar/connector-sync', {}, { now: clock() }); } catch { /* the next sync catches up */ }
        }
      } catch (e) { message = e.message; }
      finally {
        const d = read(); const t = d[date] || (d[date] = { done: [] });
        t.status = ok ? 'done' : 'failed'; if (!ok) t.message = String(message || 'Not every change was made.').slice(0, 300); else delete t.message;
        write(d);
        try { logAction(cfg, { action: 'day_plan_applied', target: date, summary: ok ? `${todo.length} changes put on the calendar (permission auto)` : `not all made: ${message}`.slice(0, 300), status: ok ? 'done' : 'failed' }); } catch { /* best effort */ }
      }
    })().catch(() => {}).finally(() => { running = null; });
    return running;
  };
  let timer = null;
  return {
    tick,
    start() { if (timer) return; const t0 = setTimeout(tick, 15000); t0.unref?.(); timer = setInterval(tick, AUTO_EVERY_MS); timer.unref?.(); this.t0 = t0; },
    stop() { clearInterval(timer); clearTimeout(this.t0); timer = null; },
    // For the page (read only): today's state, 'applying' | 'done' | 'failed' | null.
    state(cfg, home) {
      if (permission(cfg.settings, 'manage_calendar') !== 'auto' || home.date !== todayIn(cfg.settings.timezone, clock())) return null;
      return read()[home.date]?.status || null;
    },
  };
}

export function createServer({ uiDir = UI_DIR, getConfig = () => loadConfig(), clock = () => Date.now(), linkTimeoutMs, chat = null, hosting = LOCAL_ONLY, fetchImpl, connectorClaude = undefined, kokoro = null, versionInfo = createVersionCheck(), autoApply = false } = {}) {
  const links = createLinkManager({ listen, ...(linkTimeoutMs ? { timeoutMs: linkTimeoutMs } : {}) });
  const chats = chat || createChatManager({ getConfig });
  const autoPlan = createAutoPlan({ chats, clock, getConfig });
  if (autoApply) autoPlan.start();
  const tts = { busy: 0, skip: new Map(), logged: new Map(), clock, local: kokoro || localKokoro() };
  const auth = createAuth(hosting, { fetchImpl, clock });
  const mailbox = createMailbox({ clock });
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) return send(res, 200, req.method === 'HEAD' ? '' : 'ok');
      if (!isAllowedHost(req.headers.host, hosting)) return send(res, 403, 'Forbidden');
      const url = new URL(req.url, 'http://localhost');
      if (auth.mode === 'password' && (url.pathname === '/auth/login' || url.pathname === '/auth/logout')) return await passwordRoute(req, res, url, hosting, auth);
      const who = await auth.check(req);
      if (!who.ok) {
        if (who.reason === 'certs_unavailable') return json(res, 503, { error: 'auth_unavailable', message: 'Could not check your Cloudflare Access sign-in right now. Try again shortly.' });
        if (url.pathname.startsWith('/api/') || req.method !== 'GET') return json(res, 401, { error: 'unauthenticated', message: auth.mode === 'password' ? 'Sign in first.' : 'Open the dashboard through its Cloudflare Access address and sign in.' });
        if (auth.mode === 'password') return send(res, 401, LOGIN_HTML, TYPES['.html']);
        return send(res, 401, 'Sign-in required: open this dashboard through its Cloudflare Access address.');
      }
      const writable = WRITES.includes(url.pathname);
      if (req.method === 'POST' && url.pathname === '/api/timelog') {
        if (!isSameSiteWrite(req.headers, hosting)) return json(res, 403, { error: 'forbidden', message: 'Times can only be logged from the dashboard page.' });
        let cfg;
        try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
        try {
          return json(res, 200, await dashboardTime(cfg, await readJson(req, MAX_TIMELOG_BODY), clock()));
        } catch (e) {
          if (e.status === 413) res.setHeader('Connection', 'close');
          if (e instanceof TimeError || e instanceof SettingsError) return json(res, e.status, { error: e.code, message: e.message });
          throw e;
        }
      }
      if (req.method === 'POST' && MAIL_POSTS[url.pathname]) {
        if (!isSameSiteWrite(req.headers, hosting)) return json(res, 403, { error: 'forbidden', message: 'Mail can only be changed from the dashboard page.' });
        let cfg;
        try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
        try {
          const body = await readJson(req, MAIL_POSTS[url.pathname]);
          if (url.pathname === '/api/mail/state') return json(res, 200, mailbox.setState(cfg, body));
          if (url.pathname === '/api/mail/draft') return json(res, 200, draftFromDashboard(cfg, body));
          return json(res, 200, await mailbox.send(cfg, body));
        } catch (e) {
          if (e.status === 413) res.setHeader('Connection', 'close');
          if (e instanceof MailError || e instanceof SettingsError) return json(res, e.status, { error: e.code, message: e.message });
          throw e;
        }
      }
      if (req.method === 'POST' && ACTION_ROUTES.has(url.pathname)) {
        if (!isSameSiteWrite(req.headers, hosting)) return json(res, 403, { error: 'forbidden', message: 'This can only be done from the dashboard page.' });
        let cfg;
        try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
        try {
          const body = await readJson(req, MAX_ACTION_BODY);
          return json(res, 200, await runAction(cfg, ACTION_ROUTES.get(url.pathname), body, { links, now: clock(), connectorClaude, kokoro: tts.local }));
        } catch (e) {
          if (e.status === 413) res.setHeader('Connection', 'close');
          if (e instanceof ActionError || e instanceof SettingsError) return json(res, e.status, { error: e.code, message: e.message });
          throw e;
        }
      }
      // Needs your input (#120): the user picked one of a day-plan conflict's fixes. The server
      // plans the day again, finds that conflict by id and makes that option's changes (none: the
      // conflict is just put away). The page never sends the changes themselves.
      if (req.method === 'POST' && url.pathname === INPUT_ROUTE) {
        if (!isSameSiteWrite(req.headers, hosting)) return json(res, 403, { error: 'forbidden', message: 'Only the dashboard page can do this.' });
        let body;
        try { body = await readJson(req, 2 * 1024); } catch (e) { return json(res, e.status || 400, { error: e.code || 'bad_json', message: e.message }); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'bad_request', message: 'Expected a JSON object' });
        for (const k of Object.keys(body)) if (!['date', 'id', 'option'].includes(k)) return json(res, 400, { error: 'unknown', message: `Unknown field "${k}"` });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(body.date)) || !/^([0-9a-f]{12}|plan:[0-9a-f]{12})$/.test(String(body.id)) || ![0, 1].includes(body.option)) return json(res, 400, { error: 'bad_request', message: 'date, id and option (0 or 1) are required' });
        let cfg;
        try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
        const plan = await planDay(cfg, body.date, { now: clock() });
        // "plan:<change_id>": put the day plan's own changes (travel, routines, moved blocks) on the
        // calendar, exactly the set the page showed.
        if (String(body.id).startsWith('plan:')) {
          if (`plan:${plan.change_id}` !== body.id || !plan.changes?.length) return json(res, 409, { error: 'changed', message: 'The plan changed since the page showed it. The page has the latest.' });
          if (body.option !== 0) return json(res, 400, { error: 'bad_option', message: 'There is no such option.' });
          const proposals = planProposals(plan);
          if (cfg.settings.calendar_backend === 'remote-ics') {
            // The day/apply action: the same checks and the upload to the subscribed calendar.
            try {
              const r = await runAction(cfg, 'day/apply', { date: body.date, expect: plan.change_id, confirmed: true }, { now: clock() });
              return json(res, 200, { ok: true, results: [{ ok: true, message: `Made ${r.applied ?? proposals.length} changes.` }], label: 'Put on your calendar' });
            } catch (e) {
              if (e instanceof ActionError) return json(res, e.status, { error: e.code, message: e.message });
              if (e instanceof GateError) return json(res, 409, { error: 'calendar_off', message: 'Calendar changes are off in Settings.' });
              throw e;
            }
          }
          try {
            const r = await chats.applyChanges(proposals);
            return json(res, r.ok ? 200 : 502, { ...r, label: 'Put on your calendar', ...(r.ok ? {} : { error: 'not_made', message: r.results.at(-1)?.message || 'Not every change was made.' }) });
          } catch (e) { if (e instanceof ChatError) return json(res, e.status, { error: e.code, message: e.message }); throw e; }
        }
        const c = (plan.conflicts || []).find((x) => x.id === body.id);
        if (!c) return json(res, 409, { error: 'changed', message: 'That conflict isn’t there anymore: the calendar changed. The page has the latest.' });
        const opt = (c.options || [])[body.option];
        if (!opt) return json(res, 400, { error: 'bad_option', message: 'There is no such option.' });
        if (!opt.changes.length) { dismissItem(cfg, `conflict:${c.id}`, { now: clock() }); return json(res, 200, { ok: true, results: [], label: opt.label }); }
        const ctrl = new AbortController();
        res.on('close', () => { if (!res.writableFinished) ctrl.abort(); });
        try {
          const r = await chats.applyChanges(opt.changes, { signal: ctrl.signal });
          try { logAction(cfg, { action: 'conflict_resolved', target: c.item, summary: `${opt.label} (picked on the dashboard)`, status: r.ok ? 'done' : 'failed' }); } catch { /* best effort */ }
          return json(res, r.ok ? 200 : 502, { ...r, label: opt.label, ...(r.ok ? {} : { error: 'not_made', message: r.results.at(-1)?.message || 'The change was not made.' }) });
        } catch (e) {
          if (e instanceof ChatError) return json(res, e.status, { error: e.code, message: e.message });
          throw e;
        }
      }
      if (req.method === 'POST' && CHAT_ROUTES.includes(url.pathname)) {
        if (!isSameSiteWrite(req.headers, hosting)) return json(res, 403, { error: 'forbidden', message: 'The chat only works from the dashboard page.' });
        if (url.pathname === '/api/chat/message') return await chatMessage(req, res, chats);
        try {
          return json(res, 200, chats.reset(await readJson(req, CHAT_LIMITS.maxBody)));
        } catch (e) {
          if (e.status === 413) res.setHeader('Connection', 'close');
          if (e instanceof ChatError || e instanceof SettingsError) return json(res, e.status, { error: e.code, message: e.message });
          throw e;
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/tts') {
        // The hosting config too: a hosted dashboard's own origin may read aloud (#106).
        if (!isSameSiteWrite(req.headers, hosting)) return json(res, 403, { error: 'forbidden', message: 'Reading aloud only works from the dashboard page.' });
        let cfg;
        try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
        return await ttsSpeak(req, res, cfg, tts);
      }
      if (req.method === 'POST' && url.pathname === '/api/tts/warm') {
        // Warm-up when a page that can read opens (#118): the built-in Kokoro loads its model, engram
        // or a Kokoro server reads one word. Never ElevenLabs, nothing written. Body: {}.
        if (!isSameSiteWrite(req.headers, hosting)) return json(res, 403, { error: 'forbidden', message: 'Only the dashboard page can warm up the voice.' });
        let cfg;
        try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
        let body;
        try { body = await readJson(req, 256); } catch (e) {
          if (e.status === 413) res.setHeader('Connection', 'close');
          return json(res, e.status || 400, { error: e.code || 'bad_json', message: e.message });
        }
        if (body && (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)) return json(res, 400, { error: 'bad_request', message: 'Expected an empty JSON object' });
        const ctrl = new AbortController();
        res.on('close', () => { if (!res.writableFinished) ctrl.abort(); });
        return json(res, 200, await warmVoice(cfg, { local: tts.local, now: clock(), signal: ctrl.signal }));
      }
      if (req.method === 'POST' && url.pathname === '/api/settings') {
        if (!isSameSiteWrite(req.headers, hosting)) return json(res, 403, { error: 'forbidden', message: 'Settings can only be changed from the dashboard page.' });
        let cfg;
        try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
        try {
          const result = saveSettings(cfg, await readJson(req));
          return json(res, 200, { ...result, settings: settingsView(getConfig()) });
        } catch (e) {
          if (e.status === 413) res.setHeader('Connection', 'close');
          if (e instanceof SettingsError) return json(res, e.status, { error: e.code, message: e.message, errors: e.errors });
          throw e;
        }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', undefined, { Allow: POST_ONLY.includes(url.pathname) ? 'POST' : writable ? 'GET, HEAD, POST' : 'GET, HEAD' });

      if (url.pathname.startsWith('/api/')) {
        if (url.pathname === '/api/home') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          const date = url.searchParams.get('date');
          if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: 'bad_date', message: 'date must be YYYY-MM-DD' });
          const home = await homeData(cfg, { date, now: clock(), refresh: url.searchParams.get('refresh') === '1' });
          const auto = autoPlan.state(cfg, home);
          if (auto && home.day_plan) home.day_plan.auto = auto;
          return json(res, 200, { ...home, ...versionInfo() });
        }
        // One held draft in full, for the Inbox's Review draft (#120). Read only; the path must be a
        // draft the dashboard lists.
        if (url.pathname === '/api/draft') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          try { return json(res, 200, draftView(cfg, url.searchParams.get('path') || '')); } catch (e) {
            if (e instanceof HeldError) return json(res, e.status, { error: e.code, message: e.message });
            throw e;
          }
        }
        if (url.pathname === '/api/contacts') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          return json(res, 200, contactsData(cfg));
        }
        if (url.pathname === '/api/study') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          // ?probe=1: just whether study support is on (the nav asks on every page)
          if (url.searchParams.get('probe')) return json(res, 200, { enabled: studyOn(cfg.settings) });
          return json(res, 200, await studyData(cfg));
        }
        if (url.pathname === '/api/expenses') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          const month = url.searchParams.get('month');
          if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return json(res, 400, { error: 'bad_month', message: 'month must be YYYY-MM' });
          return json(res, 200, expensesData(cfg, { month }));
        }
        if (url.pathname === '/api/inbox') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          return json(res, 200, inboxData(cfg));
        }
        if (url.pathname === '/api/mail' || url.pathname === '/api/mail/message' || url.pathname === '/api/mail/attachment') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          const q = (k) => url.searchParams.get(k) || '';
          try {
            if (url.pathname === '/api/mail') return json(res, 200, await mailbox.list(cfg, { inbox: q('inbox'), refresh: q('refresh') === '1', more: q('more') === '1' }));
            if (url.pathname === '/api/mail/message') return json(res, 200, await mailbox.message(cfg, { inbox: q('inbox'), kind: q('kind') || 'received', id: q('id') }));
            const a = await mailbox.attachment(cfg, { inbox: q('inbox'), id: q('id'), att: q('att') });
            res.writeHead(302, { Location: a.url, 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
            return res.end();
          } catch (e) {
            if (e instanceof MailError) return json(res, e.status, { error: e.code, message: e.message });
            throw e;
          }
        }
        if (url.pathname === '/api/news') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          // The News tab (#105): what `sec news --cached` returns. Only the cache the morning brief or
          // `sec news` filled; a page load never makes a GDELT request.
          return json(res, 200, await newsRecap(cfg.settings, { cacheOnly: true, now: clock }));
        }
        if (url.pathname === '/api/chat') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          return json(res, 200, await chatView(cfg, chats));
        }
        if (ACTION_ROUTES.has(url.pathname) || CHAT_ROUTES.includes(url.pathname)) return send(res, 405, 'Method not allowed', undefined, { Allow: 'POST' });
        if (url.pathname === '/api/features' || url.pathname === '/api/bank' || url.pathname === '/api/time') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          if (url.pathname === '/api/features') return json(res, 200, featuresView(cfg, links));
          if (url.pathname === '/api/bank') return json(res, 200, bankView(cfg, links));
          const days = url.searchParams.get('days');
          if (days && !/^(7|30|90|365)$/.test(days)) return json(res, 400, { error: 'bad_days', message: 'days must be 7, 30, 90 or 365' });
          return json(res, 200, timeView(cfg, { days: Number(days || 0), now: clock() }));
        }
        if (url.pathname === '/api/tts') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          const v = await ttsStatus(cfg, { local: tts.local, now: clock() });
          const until = skippedUntil(tts.skip, v.provider, skipSig(cfg), clock());
          return json(res, 200, { ...v, elevenlabs_key: elevenKeyState(cfg), ...(until ? { skipping: { provider: v.provider, until: new Date(until).toISOString() } } : {}), limits: { max_text: TTS_LIMITS.maxText } });
        }
        if (url.pathname === '/api/tts/voices') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          const want = url.searchParams.get('provider') || cfg.settings.tts_provider;
          if (!['kokoro', 'elevenlabs', 'browser'].includes(want)) return json(res, 400, { error: 'bad_provider', message: 'provider must be kokoro, elevenlabs or browser' });
          return json(res, 200, await listVoices(cfg, want, { local: tts.local, now: clock(), fresh: url.searchParams.get('refresh') === '1' }));
        }
        if (url.pathname === '/api/settings') {
          let cfg;
          try { cfg = getConfig(); } catch (e) { return json(res, 503, { error: 'not_set_up', message: e.message }); }
          return json(res, 200, settingsView(cfg));
        }
        return json(res, 404, { error: 'not_found' });
      }

      const file = resolveStatic(uiDir, url.pathname) || resolveStatic(uiDir, '/404');
      if (!file) return send(res, 404, 'Not found. The dashboard has not been built: run `npm run build:ui`.');
      const status = file.endsWith(`${path.sep}404.html`) && url.pathname !== '/404' ? 404 : 200;
      const type = TYPES[path.extname(file)] || 'application/octet-stream';
      const immutable = url.pathname.startsWith('/_next/static/');
      const inboxPage = /^\/inbox(\.html|\/|\/index\.html)?$/.test(url.pathname);
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache', ...SECURITY_HEADERS, ...(inboxPage ? { 'Content-Security-Policy': INBOX_CSP } : {}) });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      if (!res.headersSent) json(res, 500, { error: 'internal', message: e.message });
      else res.end();
    }
  });
  server.autoPlan = autoPlan; // tests drive its tick
  server.on('close', () => { autoPlan.stop(); links.close(); chats.closeAll(); tts.local.close?.(); }); // close: stops a running npm/ffmpeg of the built-in Kokoro
  return server;
}

// Callers that pass a host other than 127.0.0.1 must have run checkServe() (lib/hosting.mjs) first.
export function listen(server, port = DEFAULT_PORT, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server.address().port));
  });
}
