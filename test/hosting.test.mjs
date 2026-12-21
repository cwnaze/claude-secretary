// Cloud hosting: hosting settings, the refusal to serve publicly without a lock, Cloudflare Access
// token checks (keys served by a mock fetch, never the network), the passphrase login, and the
// CLI commands. Every CLI run uses a temp HOME, so the real ~/.claude-secretary.json is never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  hostingConfig, checkServe, isAllowedHost, isAllowedOrigin, createAccessVerifier, hashPassword, verifyPassword,
  createPasswordAuth, validateHostingValues, systemdUnits, caddyfile, normalizeTeam, parseCookies, LOCAL_ONLY,
} from '../skills/secretary/scripts/lib/hosting.mjs';
import { createServer, listen, isSameSiteWrite } from '../skills/secretary/scripts/lib/server.mjs';
import { settingsView, EDITABLE } from '../skills/secretary/scripts/lib/settings-api.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const homeEnv = (home) => ({ HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming') });
const NO_HOSTING_ENV = { SECRETARY_DASHBOARD_AUTH: '', SECRETARY_PUBLIC_URL: '', SECRETARY_DASHBOARD_HOSTS: '', SECRETARY_ACCESS_TEAM: '', SECRETARY_ACCESS_AUD: '', SECRETARY_DASHBOARD_PASSWORD_HASH: '', SECRETARY_HOST: '', SECRETARY_CONFIG: '' };
function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-host-'));
  const env = { ...process.env, ...homeEnv(home), ...NO_HOSTING_ENV, XDG_CACHE_HOME: path.join(home, '.cache') };
  const run = (args, { input } = {}) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env, input, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
  };
  return { home, env, run, pointer: () => JSON.parse(fs.readFileSync(path.join(home, '.claude-secretary.json'), 'utf8')) };
}

const AUD = 'a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0a1b2';
const ACCESS = { dashboard_auth: 'cloudflare-access', dashboard_public_url: 'https://secretary.example.com', access_team: 'acme', access_aud: AUD };

// A fake Cloudflare Access: an RSA key, its JWKS, and a token signer.
function fakeAccess() {
  const keys = [crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }), crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })];
  const jwk = (i, kid) => ({ ...keys[i].publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' });
  let served = [jwk(0, 'k1')];
  let fetches = 0; let fail = false;
  const fetchImpl = async (url) => {
    fetches++;
    assert.equal(url, 'https://acme.cloudflareaccess.com/cdn-cgi/access/certs');
    if (fail) return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ keys: served, public_cert: { kid: 'x', cert: 'ignored' } }) };
  };
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sign = (claims = {}, { kid = 'k1', key = 0, alg = 'RS256' } = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const head = enc({ alg, kid, typ: 'JWT' });
    const body = enc({ iss: 'https://acme.cloudflareaccess.com', aud: [AUD], email: 'owner@example.com', sub: 'u1', iat: now, nbf: now, exp: now + 3600, ...claims });
    const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), keys[key].privateKey).toString('base64url');
    return `${head}.${body}.${sig}`;
  };
  return { fetchImpl, sign, rotate: () => { served = [jwk(0, 'k1'), jwk(1, 'k2')]; }, setFail: (v) => { fail = v; }, fetches: () => fetches };
}

function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

function uiDir() {
  const ui = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-host-ui-'));
  fs.writeFileSync(path.join(ui, 'index.html'), 'home'); fs.writeFileSync(path.join(ui, '404.html'), 'missing');
  return ui;
}
const notSetUp = () => { throw new Error('not set up in this test'); };

test('hosting settings: defaults are local only; values are validated; env wins over the pointer', () => {
  assert.equal(LOCAL_ONLY.auth, 'off');
  assert.deepEqual(LOCAL_ONLY.errors, []);
  const h = hostingConfig({ pointer: ACCESS });
  assert.deepEqual(h.errors, []);
  assert.equal(h.publicOrigin, 'https://secretary.example.com');
  assert.equal(h.access.issuer, 'https://acme.cloudflareaccess.com');
  assert.equal(normalizeTeam('https://Acme.cloudflareaccess.com/'), 'acme');
  for (const [bad, re] of [
    [{ dashboard_public_url: 'http://secretary.example.com' }, /https/],
    [{ dashboard_public_url: 'https://user:pw@x.example.com' }, /user name/],
    [{ dashboard_public_url: 'https://x.example.com/sub' }, /no path/],
    [{ dashboard_auth: 'basic' }, /one of/],
    [{ access_team: 'not a team!' }, /team name/],
    [{ access_aud: 'short' }, /AUD/],
    [{ dashboard_hosts: 'ok.example, bad host' }, /not a host/],
    [{ dashboard_password_hash: 'plaintext-password' }, /hash/],
  ]) assert.match(validateHostingValues(bad).join('\n'), re, JSON.stringify(bad));
  assert.match(hostingConfig({ pointer: { dashboard_auth: 'cloudflare-access' } }).errors.join('\n'), /access_team is not set[\s\S]*access_aud is not set/);
  assert.match(hostingConfig({ pointer: { dashboard_auth: 'password' } }).errors.join('\n'), /no password is set/);
  const env = hostingConfig({ pointer: ACCESS, env: { SECRETARY_DASHBOARD_AUTH: 'off', SECRETARY_PUBLIC_URL: '' } });
  assert.equal(env.auth, 'off');
  assert.equal(env.publicUrl, 'https://secretary.example.com', 'an empty env var does not clear the pointer value');
});

test('hosting: refuses to serve publicly or on a non-loopback address without a lock', () => {
  assert.doesNotThrow(() => checkServe(LOCAL_ONLY, '127.0.0.1'));
  assert.doesNotThrow(() => checkServe(LOCAL_ONLY, '::1'));
  assert.throws(() => checkServe(LOCAL_ONLY, '0.0.0.0'), /Refusing to listen on 0\.0\.0\.0 with dashboard_auth off/);
  assert.throws(() => checkServe(hostingConfig({ pointer: { dashboard_public_url: 'https://s.example.com' } })), /dashboard_auth is off/);
  assert.throws(() => checkServe(hostingConfig({ pointer: { dashboard_hosts: 'container' } })), /dashboard_auth is off/);
  assert.throws(() => checkServe(hostingConfig({ pointer: { dashboard_auth: 'cloudflare-access' } }), '0.0.0.0'), /access_team/);
  assert.doesNotThrow(() => checkServe(hostingConfig({ pointer: ACCESS }), '0.0.0.0'));
  assert.doesNotThrow(() => checkServe(hostingConfig({ pointer: { dashboard_auth: 'password', dashboard_password_hash: hashPassword('correct horse battery') } }), '127.0.0.1'));
});

test('hosting: Host and Origin checks accept the public address only when auth is on', () => {
  const h = hostingConfig({ pointer: { ...ACCESS, dashboard_hosts: 'container' } });
  for (const ok of ['localhost:7410', '127.0.0.1', '[::1]:7410', 'secretary.example.com', 'SECRETARY.example.com:443', 'container']) assert.ok(isAllowedHost(ok, h), ok);
  for (const no of ['', 'evil.example', 'secretary.example.com.evil.example', 'localhost.evil.example']) assert.ok(!isAllowedHost(no, h), no);
  assert.ok(!isAllowedHost('secretary.example.com', LOCAL_ONLY));
  assert.ok(!isAllowedHost('secretary.example.com', hostingConfig({ pointer: { dashboard_public_url: 'https://secretary.example.com' } })), 'no auth, no public host');
  assert.ok(isAllowedOrigin('https://secretary.example.com', h));
  assert.ok(isAllowedOrigin('http://localhost:7410', h));
  for (const no of ['http://secretary.example.com', 'https://secretary.example.com:8443', 'https://evil.example', 'null', '']) assert.ok(!isAllowedOrigin(no, h), no);
  assert.ok(!isAllowedOrigin('https://secretary.example.com', LOCAL_ONLY));
  const json = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  assert.ok(isSameSiteWrite({ ...json, origin: 'https://secretary.example.com' }, h));
  assert.ok(!isSameSiteWrite({ ...json, origin: 'https://secretary.example.com' }), 'the default stays localhost only');
  assert.ok(!isSameSiteWrite({ ...json, origin: 'https://secretary.example.com', 'sec-fetch-site': 'cross-site' }, h));
  assert.deepEqual(parseCookies('a=1; CF_Authorization=tok; a=2'), { a: '1', CF_Authorization: 'tok' });
});

test('Cloudflare Access: tokens are checked for signature, issuer, audience and time; keys rotate', async () => {
  const fa = fakeAccess();
  const v = createAccessVerifier({ team: 'acme', aud: [AUD], fetchImpl: fa.fetchImpl, minRefreshMs: 0 });
  const good = await v.verify(fa.sign());
  assert.deepEqual(good, { ok: true, email: 'owner@example.com', sub: 'u1' });
  assert.equal((await v.verify(fa.sign({ aud: AUD }))).ok, true, 'aud as a string');
  const now = Math.floor(Date.now() / 1000);
  for (const [token, reason] of [
    [fa.sign({ aud: ['someone-elses-app-aud-0000000000'] }), 'bad_audience'],
    [fa.sign({ iss: 'https://evil.cloudflareaccess.com' }), 'bad_issuer'],
    [fa.sign({ exp: now - 3600 }), 'expired'],
    [fa.sign({ exp: undefined }), 'expired'],
    [fa.sign({ nbf: now + 3600 }), 'not_yet_valid'],
    [fa.sign({}, { key: 1 }), 'bad_signature'],
    [fa.sign({}, { alg: 'HS256' }), 'bad_alg'],
    ['not.a.jwt!', 'malformed'],
    ['', 'malformed'],
  ]) assert.equal((await v.verify(token)).reason, reason, reason);
  const forged = fa.sign().split('.'); forged[1] = Buffer.from(JSON.stringify({ iss: 'https://acme.cloudflareaccess.com', aud: [AUD], exp: now + 99 })).toString('base64url');
  assert.equal((await v.verify(forged.join('.'))).reason, 'bad_signature', 'a changed payload fails');
  assert.equal((await v.verify(fa.sign({}, { kid: 'k2', key: 1 }))).reason, 'unknown_key');
  fa.rotate();
  assert.equal((await v.verify(fa.sign({}, { kid: 'k2', key: 1 }))).ok, true, 'an unknown kid fetches the keys again');
  const before = fa.fetches();
  await v.verify(fa.sign()); await v.verify(fa.sign());
  assert.equal(fa.fetches(), before, 'known keys are cached');

  const fb = fakeAccess(); fb.setFail(true);
  const down = createAccessVerifier({ team: 'acme', aud: [AUD], fetchImpl: fb.fetchImpl });
  assert.equal((await down.verify(fb.sign())).reason, 'certs_unavailable');
});

test('dashboard behind Cloudflare Access: every request needs a valid token, localhost included', async () => {
  const fa = fakeAccess();
  const hosting = hostingConfig({ pointer: ACCESS });
  const server = createServer({ uiDir: uiDir(), getConfig: notSetUp, hosting, fetchImpl: fa.fetchImpl });
  const port = await listen(server, 0);
  const pub = { host: 'secretary.example.com' };
  try {
    assert.equal((await request(port, { path: '/healthz', headers: { host: 'anything' } })).text, 'ok');
    assert.equal((await request(port, { headers: { host: 'evil.example' } })).status, 403);
    assert.equal((await request(port, { headers: pub })).status, 401);
    assert.equal((await request(port)).status, 401, 'localhost needs a token too');
    assert.equal((await request(port, { path: '/api/home', headers: pub })).status, 401);
    const ok = await request(port, { headers: { ...pub, 'cf-access-jwt-assertion': fa.sign() } });
    assert.equal(ok.status, 200); assert.equal(ok.text, 'home');
    assert.equal((await request(port, { headers: { ...pub, cookie: `CF_Authorization=${fa.sign()}` } })).status, 200, 'the cookie works too');
    assert.equal((await request(port, { headers: { ...pub, 'cf-access-jwt-assertion': fa.sign({ aud: ['other-app-aud-000000000000000000'] }) } })).status, 401);
    const auth = { ...pub, 'cf-access-jwt-assertion': fa.sign(), 'content-type': 'application/json' };
    assert.equal((await request(port, { method: 'POST', path: '/api/settings', headers: { ...auth, origin: 'https://evil.example' }, body: {} })).status, 403);
    const write = await request(port, { method: 'POST', path: '/api/settings', headers: { ...auth, origin: 'https://secretary.example.com', 'sec-fetch-site': 'same-origin' }, body: {} });
    assert.equal(write.status, 503, 'passes the origin and auth checks, then finds no config');
    assert.equal((await request(port, { method: 'POST', path: '/api/settings', headers: { ...pub, origin: 'https://secretary.example.com', 'content-type': 'application/json' }, body: {} })).status, 401, 'no token, no write');
  } finally { server.close(); }
});

test('dashboard with a passphrase: login page, limited tries, session cookie, logout', async () => {
  const hash = hashPassword('correct horse battery');
  assert.ok(verifyPassword('correct horse battery', hash));
  assert.ok(!verifyPassword('correct horse batterY', hash));
  assert.throws(() => hashPassword('short'), /at least 12/);
  const hosting = hostingConfig({ pointer: { dashboard_auth: 'password', dashboard_password_hash: hash, dashboard_public_url: 'https://secretary.example.com' } });
  const server = createServer({ uiDir: uiDir(), getConfig: notSetUp, hosting });
  const port = await listen(server, 0);
  const base = { host: 'secretary.example.com', origin: 'https://secretary.example.com', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
  const login = (password, headers = base) => request(port, { method: 'POST', path: '/auth/login', headers, body: { password } });
  try {
    const page = await request(port, { headers: { host: 'secretary.example.com' } });
    assert.equal(page.status, 401); assert.match(page.text, /Secretary passphrase/);
    assert.equal((await request(port, { path: '/api/home', headers: { host: 'secretary.example.com' } })).status, 401);
    assert.equal((await login('correct horse battery', { ...base, origin: 'https://evil.example' })).status, 403, 'login needs the dashboard origin');
    const good = await login('correct horse battery');
    assert.equal(good.status, 200);
    const cookie = good.headers['set-cookie'][0];
    assert.match(cookie, /^secretary_session=[A-Za-z0-9_-]{40,}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    const session = cookie.split(';')[0];
    assert.equal((await request(port, { headers: { host: 'secretary.example.com', cookie: session } })).text, 'home');
    assert.equal((await request(port, { headers: { host: 'secretary.example.com', cookie: 'secretary_session=guess' } })).status, 401);
    for (let i = 0; i < 5; i++) assert.equal((await login('wrong passphrase!')).status, 401);
    const locked = await login('correct horse battery');
    assert.equal(locked.status, 429, 'five wrong tries lock the login, even for the right passphrase');
    assert.ok(Number(locked.headers['retry-after']) > 0);
    // Reading aloud from the hosted page passes the same-site check (#106: it used to answer 403).
    const tts = await request(port, { method: 'POST', path: '/api/tts', headers: { ...base, cookie: session }, body: { text: 'Hi.' } });
    assert.notEqual(tts.status, 403, tts.text);
    assert.equal((await request(port, { method: 'POST', path: '/api/tts', headers: { ...base, origin: 'https://evil.example', cookie: session }, body: { text: 'Hi.' } })).status, 403);
    assert.equal((await request(port, { method: 'POST', path: '/auth/logout', headers: { ...base, cookie: session }, body: {} })).status, 200);
    assert.equal((await request(port, { headers: { host: 'secretary.example.com', cookie: session } })).status, 401, 'logged out');
  } finally { server.close(); }

  let t = 0;
  const pw = createPasswordAuth({ hash, now: () => t, ttlMs: 1000, windowMs: 100, maxFailures: 2 });
  const { token } = pw.login('correct horse battery');
  assert.ok(pw.check(token)); t = 1001; assert.ok(!pw.check(token), 'sessions expire');
  pw.login('x'); pw.login('y'); assert.equal(pw.login('correct horse battery').status, 429);
  t += 101; assert.ok(pw.login('correct horse battery').ok, 'the lock lifts after the window');
});

test('hosting: systemd units and Caddyfile', () => {
  const paths = { node: '/usr/bin/node', sec: '/usr/lib/node_modules/claude-secretary/skills/secretary/scripts/sec.mjs', claude: '/home/ubuntu/.local/bin/claude', tmux: '/usr/bin/tmux', git: '/usr/bin/git', sh: '/bin/sh' };
  const u = systemdUnits({ user: 'ubuntu', home: '/home/ubuntu', vault: '/home/ubuntu/vault', sessionName: 'Secretary "x"; rm', paths });
  assert.deepEqual(Object.keys(u), ['secretary-ui.service', 'secretary-remote-control.service', 'secretary-vault-sync.service', 'secretary-vault-sync.timer']);
  assert.match(u['secretary-ui.service'], /ExecStart=\/usr\/bin\/node \S+sec\.mjs ui --port 7410\n/);
  assert.doesNotMatch(u['secretary-ui.service'], /--host/, 'the service listens on 127.0.0.1');
  assert.match(u['secretary-remote-control.service'], /remote-control --name 'Secretary x rm' --spawn same-dir/);
  assert.match(u['secretary-vault-sync.timer'], /OnUnitActiveSec=5min/);
  assert.doesNotMatch(Object.values(u).join('\n'), /\$|%/, 'nothing systemd would expand');
  assert.throws(() => systemdUnits({ user: 'ubuntu', home: '/home/ubuntu', vault: '/home/ubuntu/my vault', paths }), /without spaces/);
  assert.equal(caddyfile('https://secretary.example.com'), 'secretary.example.com {\n\treverse_proxy 127.0.0.1:7410\n}\n');
});

test('CLI: hosting settings live in the pointer only, never in Settings.md or the Settings page', () => {
  const { home, run, pointer } = sandbox();
  assert.equal(run(['init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'dashboard_auth=cloudflare-access', '--set', 'access_team=acme', '--set', `access_aud=${AUD}`]).code, 0);
  const bad = run(['init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'dashboard_auth=everyone']);
  assert.equal(bad.code, 1); assert.match(bad.err, /dashboard_auth must be one of/);
  assert.equal(pointer().dashboard_auth, 'cloudflare-access');
  const settingsMd = fs.readFileSync(path.join(home, 'V', 'Secretary', 'Settings.md'), 'utf8');
  assert.doesNotMatch(settingsMd, /dashboard_auth|access_team|access_aud/);
  const set = run(['hosting', 'set', '--public-url', 'https://secretary.example.com']);
  assert.equal(set.code, 0, set.err);
  assert.equal(set.json.public_url, 'https://secretary.example.com');
  assert.equal(set.json.access.aud, 'set (1)');
  assert.doesNotMatch(set.out, new RegExp(AUD), 'status never prints the AUD');
  assert.equal(run(['hosting', 'set', '--public-url', 'http://insecure.example.com']).code, 1);
  const pw = run(['hosting', 'password'], { input: 'correct horse battery\n' });
  assert.equal(pw.code, 0, pw.err);
  assert.ok(verifyPassword('correct horse battery', pointer().dashboard_password_hash));
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'V', 'Secretary', 'Settings.md'), 'utf8'), /dashboard_password_hash|scrypt/);
  assert.equal(run(['hosting', 'password'], { input: 'short\n' }).code, 1);
  const cfg = run(['config']);
  assert.doesNotMatch(cfg.out, /dashboard_password_hash|dashboard_auth|scrypt/);
  for (const k of ['dashboard_auth', 'dashboard_public_url', 'access_team', 'access_aud', 'dashboard_hosts', 'dashboard_password_hash']) assert.ok(!EDITABLE.includes(k), `${k} is not editable from the dashboard`);
  assert.equal(typeof settingsView, 'function');
  const caddy = run(['hosting', 'caddy']);
  assert.equal(caddy.out, 'secretary.example.com {\n\treverse_proxy 127.0.0.1:7410\n}\n');
  assert.equal(run(['hosting', 'set', '--public-url', '']).code, 0);
  assert.equal(pointer().dashboard_public_url, undefined, "'' clears a setting");
});

test('CLI: sec ui refuses a public bind with no auth, and serves behind auth when set', async () => {
  const { home, env, run } = sandbox();
  assert.equal(run(['init', '--non-interactive', '--vault', path.join(home, 'V')]).code, 0);
  const r = run(['ui', '--host', '0.0.0.0', '--port', '0']);
  assert.equal(r.code, 1);
  assert.match(r.err, /Refusing to listen on 0\.0\.0\.0 with dashboard_auth off/);
  assert.equal(run(['hosting', 'set', '--public-url', 'https://secretary.example.com']).code, 0);
  const r2 = run(['ui', '--port', '0']);
  assert.equal(r2.code, 1);
  assert.match(r2.err, /dashboard_auth is off/);
  const check = run(['check']);
  assert.match(check.out, /hosting/i, 'sec check reports the hosting problem');

  run(['hosting', 'password'], { input: 'correct horse battery\n' });
  assert.equal(run(['hosting', 'set', '--auth', 'password']).code, 0);
  const port = await new Promise((resolve, reject) => {
    const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on('error', reject);
  });
  const child = spawn(process.execPath, [SEC, 'ui', '--port', String(port)], { env });
  try {
    await new Promise((resolve, reject) => {
      let buf = ''; child.stdout.on('data', (d) => { buf += d; if (/Listening on/.test(buf)) resolve(); });
      child.on('exit', (c) => reject(new Error(`ui exited ${c}`))); setTimeout(() => reject(new Error('timeout')), 10000);
    });
    const page = await request(port, { headers: { host: 'secretary.example.com' } });
    assert.equal(page.status, 401);
    assert.match(page.text, /Secretary passphrase/);
  } finally { child.kill(); }
});
