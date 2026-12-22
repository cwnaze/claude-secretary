// Running the dashboard somewhere other than your own computer (#cloud hosting).
//
// By default `sec ui` listens on 127.0.0.1 and only answers requests addressed to localhost, so
// nothing but this computer can reach it. To reach it at an address like
// https://secretary.example.com from a phone, a reverse proxy (cloudflared, Caddy, a Cloudflare
// Container's Worker) forwards requests to it, and the server then needs three things:
//   1. to accept that public host name in Host, and that origin in Origin on writes;
//   2. to know who is asking: every request must carry proof of the owner's sign-in;
//   3. to refuse to start when (1) is configured, or it listens on a non-loopback address, without (2).
//
// Auth modes (dashboard_auth):
//   off                no auth; allowed only on loopback with no public URL (the default)
//   cloudflare-access  every request needs a valid Cloudflare Access token (Cf-Access-Jwt-Assertion
//                      header, or the CF_Authorization cookie), RS256-signed by the team's keys, with
//                      the app's AUD, the team's issuer, and a live exp/nbf. Verified here even when
//                      cloudflared also checks it, so a proxy misconfiguration doesn't open the vault.
//   password           a passphrase login (scrypt hash in the pointer file) that sets a session cookie;
//                      for setups with no Cloudflare in front (Oracle + Caddy).
//
// Settings are machine-only (pointer file ~/.claude-secretary.json, or env vars for containers) and
// never in Settings.md or editable from the dashboard: the dashboard must not be able to turn off
// its own lock. Zero dependencies: node:crypto only.

import crypto from 'node:crypto';
import path from 'node:path';

export const AUTH_MODES = ['off', 'cloudflare-access', 'password'];
export const HOSTING_KEYS = ['dashboard_auth', 'dashboard_public_url', 'dashboard_hosts', 'access_team', 'access_aud'];
export const PASSWORD_KEY = 'dashboard_password_hash';
export const ENV_KEYS = {
  dashboard_auth: 'SECRETARY_DASHBOARD_AUTH',
  dashboard_public_url: 'SECRETARY_PUBLIC_URL',
  dashboard_hosts: 'SECRETARY_DASHBOARD_HOSTS',
  access_team: 'SECRETARY_ACCESS_TEAM',
  access_aud: 'SECRETARY_ACCESS_AUD',
  [PASSWORD_KEY]: 'SECRETARY_DASHBOARD_PASSWORD_HASH',
};
export const MIN_PASSWORD = 12;
export const SESSION_COOKIE = 'secretary_session';
export const ACCESS_HEADER = 'cf-access-jwt-assertion';
export const ACCESS_COOKIE = 'CF_Authorization';

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const list = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
const hostnameOf = (host) => {
  const h = String(host || '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.replace(/:\d+$/, '');
};
export const isLoopbackBind = (addr) => LOCAL_HOSTNAMES.has(String(addr || '').toLowerCase());

// "acme", "acme.cloudflareaccess.com" or "https://acme.cloudflareaccess.com/" → "acme"
export function normalizeTeam(v) {
  let t = String(v || '').trim().toLowerCase();
  t = t.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.cloudflareaccess\.com$/, '');
  return t;
}

function checkPublicUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return { error: `dashboard_public_url "${raw}" is not a URL (example: https://secretary.example.com)` }; }
  if (u.protocol !== 'https:') return { error: 'dashboard_public_url must start with https:// (the browser needs HTTPS for the sign-in cookie and for voice)' };
  if (u.username || u.password) return { error: 'dashboard_public_url must not contain a user name or password' };
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) return { error: 'dashboard_public_url must be just the address, with no path (the dashboard is served at the root)' };
  return { url: u };
}

// Errors for hosting values as given to `sec init --set` / `sec hosting set` (only the keys present).
export function validateHostingValues(values) {
  const errs = [];
  const has = (k) => values[k] !== undefined && String(values[k]).trim() !== '';
  if (has('dashboard_auth') && !AUTH_MODES.includes(String(values.dashboard_auth).trim())) errs.push(`dashboard_auth must be one of ${AUTH_MODES.join(', ')}`);
  if (has('dashboard_public_url')) { const r = checkPublicUrl(values.dashboard_public_url); if (r.error) errs.push(r.error); }
  if (has('dashboard_hosts')) for (const h of list(values.dashboard_hosts)) if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(h)) errs.push(`dashboard_hosts: "${h}" is not a host name`);
  if (has('access_team') && !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(normalizeTeam(values.access_team))) errs.push('access_team must be your Cloudflare One team name (the part before .cloudflareaccess.com)');
  if (has('access_aud')) for (const a of list(values.access_aud)) if (!/^[A-Za-z0-9]{16,128}$/.test(a)) errs.push('access_aud must be the Access application\'s Application Audience (AUD) tag');
  if (has(PASSWORD_KEY) && !parseHash(String(values[PASSWORD_KEY]))) errs.push(`${PASSWORD_KEY} is not a hash made by \`sec hosting password\``);
  return errs;
}

// The resolved hosting config for this process: env vars win over the pointer file.
export function hostingConfig({ pointer = {}, env = {} } = {}) {
  const pick = (k) => {
    const e = env[ENV_KEYS[k]];
    return e !== undefined && String(e).trim() !== '' ? String(e).trim() : pointer?.[k];
  };
  const raw = Object.fromEntries([...HOSTING_KEYS, PASSWORD_KEY].map((k) => [k, pick(k)]));
  const errors = validateHostingValues(raw);
  const auth = String(raw.dashboard_auth || 'off').trim();
  const pub = raw.dashboard_public_url ? checkPublicUrl(raw.dashboard_public_url).url : null;
  const team = raw.access_team ? normalizeTeam(raw.access_team) : '';
  const aud = list(raw.access_aud);
  const passwordHash = raw[PASSWORD_KEY] ? String(raw[PASSWORD_KEY]) : '';
  if (auth === 'cloudflare-access') {
    if (!team) errors.push('dashboard_auth is cloudflare-access but access_team is not set');
    if (!aud.length) errors.push('dashboard_auth is cloudflare-access but access_aud is not set');
  }
  if (auth === 'password' && !passwordHash) errors.push('dashboard_auth is password but no password is set: run `sec hosting password`');
  return {
    auth: AUTH_MODES.includes(auth) ? auth : 'off',
    publicUrl: pub ? pub.origin : '',
    publicOrigin: pub ? pub.origin : '',
    publicHost: pub ? pub.hostname.toLowerCase() : '',
    hosts: list(raw.dashboard_hosts).map((h) => h.toLowerCase()),
    access: team && aud.length ? { team, aud, issuer: `https://${team}.cloudflareaccess.com`, certsUrl: `https://${team}.cloudflareaccess.com/cdn-cgi/access/certs` } : null,
    passwordHash,
    errors: [...new Set(errors)],
  };
}

export const LOCAL_ONLY = hostingConfig();

// Throws when serving with this config on this address would expose the dashboard without a lock.
export function checkServe(h, bindHost = '127.0.0.1') {
  if (h.errors.length) throw new Error(`Hosting settings have problems:\n  - ${h.errors.join('\n  - ')}`);
  if (h.auth === 'off') {
    if (!isLoopbackBind(bindHost)) throw new Error(`Refusing to listen on ${bindHost} with dashboard_auth off: anyone who can reach this machine could read your vault. Set dashboard_auth (cloudflare-access or password) first, or listen on 127.0.0.1.`);
    if (h.publicUrl || h.hosts.length) throw new Error('dashboard_public_url or dashboard_hosts is set but dashboard_auth is off. Set dashboard_auth to cloudflare-access (Cloudflare Tunnel) or password (your own proxy), or remove the public URL.');
  }
}

export function isAllowedHost(host, h = LOCAL_ONLY) {
  const name = hostnameOf(host);
  if (!name) return false;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(host).trim())) return true;
  if (h.auth === 'off') return false;
  return name === h.publicHost || h.hosts.includes(name);
}

export function isAllowedOrigin(origin, h = LOCAL_ONLY) {
  let u;
  try { u = new URL(String(origin || '')); } catch { return false; }
  if (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(u.host)) return true;
  return h.auth !== 'off' && !!h.publicOrigin && u.origin === h.publicOrigin;
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    if (!(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

// --- Cloudflare Access -------------------------------------------------------------------------

const b64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const SKEW_S = 60;

export function createAccessVerifier({ team, aud, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), ttlMs = 10 * 60 * 1000, minRefreshMs = 30 * 1000 } = {}) {
  const issuer = `https://${team}.cloudflareaccess.com`;
  const certsUrl = `${issuer}/cdn-cgi/access/certs`;
  const auds = list(aud);
  let keys = new Map(); let fetchedAt = 0; let tried = 0; let inflight = null;

  async function refresh() {
    tried = now();
    const res = await fetchImpl(certsUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
    const body = await res.json();
    const next = new Map();
    for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
      if (!jwk || jwk.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
      try { next.set(jwk.kid, crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' })); } catch { /* skip a bad key */ }
    }
    if (!next.size) throw new Error('Access certs: no usable keys');
    keys = next; fetchedAt = now();
  }
  async function keyFor(kid) {
    const stale = now() - fetchedAt > ttlMs;
    if ((stale || !keys.has(kid)) && (stale || now() - tried >= minRefreshMs)) {
      inflight ||= refresh().finally(() => { inflight = null; });
      try { await inflight; } catch (e) { if (!keys.size) throw e; }
    }
    return keys.get(kid);
  }

  async function verify(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return { ok: false, reason: 'malformed' };
    let header; let payload;
    try { header = JSON.parse(b64url(parts[0]).toString('utf8')); payload = JSON.parse(b64url(parts[1]).toString('utf8')); } catch { return { ok: false, reason: 'malformed' }; }
    if (header?.alg !== 'RS256' || typeof header.kid !== 'string') return { ok: false, reason: 'bad_alg' };
    let key;
    try { key = await keyFor(header.kid); } catch (e) { return { ok: false, reason: 'certs_unavailable', message: e.message }; }
    if (!key) return { ok: false, reason: 'unknown_key' };
    const good = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, b64url(parts[2]));
    if (!good) return { ok: false, reason: 'bad_signature' };
    const t = now() / 1000;
    if (payload.iss !== issuer) return { ok: false, reason: 'bad_issuer' };
    const tokenAud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!tokenAud.some((a) => auds.includes(a))) return { ok: false, reason: 'bad_audience' };
    if (typeof payload.exp !== 'number' || payload.exp + SKEW_S < t) return { ok: false, reason: 'expired' };
    if (typeof payload.nbf === 'number' && payload.nbf - SKEW_S > t) return { ok: false, reason: 'not_yet_valid' };
    return { ok: true, email: typeof payload.email === 'string' ? payload.email : '', sub: payload.sub };
  }
  return { verify, issuer, certsUrl, refresh };
}

export function accessToken(headers) {
  const h = headers[ACCESS_HEADER];
  if (typeof h === 'string' && h) return h;
  return parseCookies(headers.cookie)[ACCESS_COOKIE] || '';
}

// --- Password ----------------------------------------------------------------------------------

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

export function hashPassword(pw, { salt = crypto.randomBytes(16) } = {}) {
  const s = String(pw ?? '');
  if (s.length < MIN_PASSWORD) throw new Error(`Use a passphrase of at least ${MIN_PASSWORD} characters`);
  const hash = crypto.scryptSync(s, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

function parseHash(stored) {
  const m = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9_-]{16,})\$([A-Za-z0-9_-]{32,})$/.exec(String(stored || ''));
  if (!m) return null;
  const [N, r, p] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (N < 1024 || N > 2 ** 20 || (N & (N - 1)) !== 0 || r < 1 || r > 32 || p < 1 || p > 16) return null;
  return { N, r, p, salt: Buffer.from(m[4], 'base64url'), hash: Buffer.from(m[5], 'base64url') };
}

export function verifyPassword(pw, stored) {
  const h = parseHash(stored);
  if (!h || typeof pw !== 'string' || !pw || pw.length > 1024) return false;
  const got = crypto.scryptSync(pw, h.salt, h.hash.length, { N: h.N, r: h.r, p: h.p, maxmem: 256 * h.N * h.r + 1024 * 1024 });
  return got.length === h.hash.length && crypto.timingSafeEqual(got, h.hash);
}

// In-memory sessions (a restart signs you out) and a global login limiter: one owner, so a
// failure budget shared by all clients is simplest and can't be dodged by changing IP.
export function createPasswordAuth({ hash, now = () => Date.now(), ttlMs = 7 * 24 * 3600 * 1000, maxSessions = 20, maxFailures = 5, windowMs = 15 * 60 * 1000 } = {}) {
  const sessions = new Map();
  let failures = [];
  const prune = () => {
    const t = now();
    for (const [k, exp] of sessions) if (exp <= t) sessions.delete(k);
    failures = failures.filter((f) => t - f < windowMs);
  };
  return {
    ttlMs,
    check(token) { prune(); return typeof token === 'string' && sessions.has(token); },
    // { ok, token } | { ok: false, status, retryAfter }
    login(pw) {
      prune();
      if (failures.length >= maxFailures) return { ok: false, status: 429, retryAfter: Math.ceil((windowMs - (now() - failures[0])) / 1000) };
      if (!verifyPassword(pw, hash)) { failures.push(now()); return { ok: false, status: 401 }; }
      failures = [];
      const token = crypto.randomBytes(32).toString('base64url');
      sessions.set(token, now() + ttlMs);
      while (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value);
      return { ok: true, token };
    },
    logout(token) { sessions.delete(token); },
  };
}

export const LOGIN_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Secretary · sign in</title>
<style>body{font:16px system-ui,sans-serif;background:#14110f;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}
form{display:grid;gap:12px;width:min(320px,90vw)}input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #555;background:#1e1a17;color:inherit}
button{background:#b0814f;border:0;color:#14110f;font-weight:600}p{min-height:1.2em;color:#e88;margin:0}</style></head>
<body><form id="f"><label for="p">Secretary passphrase</label><input id="p" type="password" autocomplete="current-password" autofocus required>
<button>Sign in</button><p id="m" role="alert"></p></form>
<script>document.getElementById('f').addEventListener('submit',async(e)=>{e.preventDefault();const m=document.getElementById('m');m.textContent='';
try{const r=await fetch('/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:document.getElementById('p').value})});
if(r.ok){location.reload();return}const j=await r.json().catch(()=>({}));m.textContent=j.message||'Sign-in failed';}catch{m.textContent='Could not reach the server';}});</script>
</body></html>`;

// --- systemd units for a Linux server (Oracle VM) -----------------------------------------------

const unitSafe = (s) => /^[^\s'"`$\\%;&|<>]+$/.test(String(s));
const cleanName = (s) => String(s || 'Secretary').replace(/[^A-Za-z0-9 _.-]/g, '').trim() || 'Secretary';

// The first line of every unit written here: `sec update` repoints only units that carry it (or the
// exact dashboard unit 1.2.0 wrote, which had no marker), never one the user wrote.
export const UNIT_MARKER = '# Written by sec hosting systemd (claude-secretary)';
const LEGACY_UI_DESCRIPTION = 'Description=Secretary dashboard (sec ui, 127.0.0.1 only)';
const UI_EXEC = /^ExecStart=(\S+) (\S+) (ui(?: [^\n]*)?)$/m;

// A secretary-ui unit this command wrote: { node, sec, args } from its ExecStart, else null.
export function ourUiUnit(text) {
  const t = String(text ?? '');
  const ours = t.startsWith(UNIT_MARKER) || t.split('\n').some((l) => l.trim() === LEGACY_UI_DESCRIPTION);
  const m = t.match(UI_EXEC);
  if (!ours || !m || !/sec[\w.-]*\.mjs$/.test(m[2])) return null;
  return { node: m[1], sec: m[2], args: m[3] };
}

// The same unit text with ExecStart's sec path replaced (every other line kept) and the marker added.
export function repointUiUnit(text, sec) {
  if (!ourUiUnit(text)) throw new Error('Not a secretary-ui unit written by sec hosting systemd');
  if (!unitSafe(sec) || !path.isAbsolute(sec)) throw new Error(`Can't put "${sec}" in a unit: use an absolute path without spaces or shell characters`);
  const next = String(text).replace(UI_EXEC, (_, node, _old, args) => `ExecStart=${node} ${sec} ${args}`);
  return next.startsWith(UNIT_MARKER) ? next : `${UNIT_MARKER}\n${next}`;
}

// paths: { node, sec, claude, tmux, git, sh }, all absolute. Returns { name: text }. paths.sec should
// follow updates (stableSec() in running.mjs), never a versioned plugin cache folder.
export function systemdUnits({ user, home, vault, port = 7410, sessionName = 'Secretary', paths }) {
  for (const [k, v] of Object.entries({ user, home, vault, ...paths })) {
    if (!v || !unitSafe(v)) throw new Error(`Can't write a unit for ${k} "${v}": use a path or name without spaces or shell characters`);
  }
  if (!path.isAbsolute(home) || !path.isAbsolute(vault)) throw new Error('home and vault must be absolute paths');
  const env = [`Environment=HOME=${home}`, `Environment=PATH=${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`];
  const name = cleanName(sessionName);
  return {
    'secretary-ui.service': [
      UNIT_MARKER, '[Unit]', 'Description=Secretary dashboard (sec ui, 127.0.0.1 only)', 'After=network-online.target', 'Wants=network-online.target', '',
      '[Service]', 'Type=simple', `User=${user}`, ...env, `WorkingDirectory=${vault}`,
      `ExecStart=${paths.node} ${paths.sec} ui --port ${Number(port)}`,
      'Restart=on-failure', 'RestartSec=5', 'NoNewPrivileges=true', 'PrivateTmp=true', '',
      '[Install]', 'WantedBy=multi-user.target', '',
    ].join('\n'),
    // Remote Control's server mode expects a terminal and exits after a long network outage; the
    // Claude Code docs say to run it inside tmux on a remote machine. Restart=always brings it back.
    'secretary-remote-control.service': [
      UNIT_MARKER, '[Unit]', 'Description=Claude Code Remote Control for the secretary (in tmux)', 'After=network-online.target', 'Wants=network-online.target', '',
      '[Service]', 'Type=forking', `User=${user}`, ...env, `WorkingDirectory=${vault}`,
      `ExecStart=${paths.tmux} new-session -d -s secretary-rc "${paths.claude} remote-control --name '${name}' --spawn same-dir"`,
      `ExecStop=${paths.tmux} kill-session -t secretary-rc`,
      'Restart=always', 'RestartSec=30', '',
      '[Install]', 'WantedBy=multi-user.target', '',
    ].join('\n'),
    'secretary-vault-sync.service': [
      UNIT_MARKER, '[Unit]', 'Description=Sync the vault with its git remote', 'After=network-online.target', 'Wants=network-online.target', '',
      '[Service]', 'Type=oneshot', `User=${user}`, ...env, `WorkingDirectory=${vault}`,
      `ExecStart=${paths.git} add -A`,
      `ExecStart=${paths.sh} -c "${paths.git} diff --cached --quiet || ${paths.git} commit -q -m 'secretary: sync from server'"`,
      `ExecStart=${paths.git} pull --rebase --autostash -q`,
      `ExecStart=${paths.git} push -q`, '',
    ].join('\n'),
    'secretary-vault-sync.timer': [
      UNIT_MARKER, '[Unit]', 'Description=Sync the vault every 5 minutes', '',
      '[Timer]', 'OnBootSec=2min', 'OnUnitActiveSec=5min', '',
      '[Install]', 'WantedBy=timers.target', '',
    ].join('\n'),
  };
}

export function caddyfile(publicUrl, port = 7410) {
  const u = checkPublicUrl(publicUrl);
  if (u.error) throw new Error(u.error);
  return `${u.url.hostname} {\n\treverse_proxy 127.0.0.1:${Number(port)}\n}\n`;
}
