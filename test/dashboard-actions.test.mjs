// Dashboard actions (#47): POST /api/<action> endpoints behind the same protections as
// /api/settings, with the CLI's permission gates. Plaid and Resend are mocked on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer, listen } from '../skills/secretary/scripts/lib/server.mjs';
import { loadConfig } from '../skills/secretary/scripts/lib/config.mjs';
import { resetSyncState } from '../skills/secretary/scripts/lib/connector-cal.mjs';

process.env.ENGRAM_CONFIG = path.join(os.tmpdir(), `no-engram-${process.pid}.json`);

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const NY = 'America/New_York';

const CLIENT_ID = 'a1b2c3d4e5f6a7b8c9d0e1f2';
const SECRET = 'abcdef0123456789abcdef01234567';
const ACCESS = 'access-sandbox-11111111-2222-3333-4444-555555555555';
const PUBLIC = 'public-sandbox-66666666-7777-8888-9999-000000000000';
const LINK = 'link-sandbox-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const RKEY = 're_TestKey_abcdefghijklmnop';

const todayNY = () => new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date());
const day = (n) => { const [y, m, d] = todayNY().split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const stamp = (n, hhmm) => `${day(n).replace(/-/g, '')}T${hhmm.replace(':', '')}00`;
const ev = (uid, summary, n, start, end) => ['BEGIN:VEVENT', `UID:${uid}`, `DTSTART;TZID=America/New_York:${stamp(n, start)}`, `DTEND;TZID=America/New_York:${stamp(n, end)}`, `SUMMARY:${summary}`, 'END:VEVENT'];
const cal = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Fixture//EN', ...events.flat(), 'END:VCALENDAR', ''].join('\r\n');

function mocks() {
  const got = [];
  const plaid = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const body = b ? JSON.parse(b) : {};
      got.push(req.url);
      res.setHeader('content-type', 'application/json');
      const fail = (s, code) => { res.statusCode = s; res.end(JSON.stringify({ error_code: code, error_message: `bad ${SECRET}` })); };
      if (req.headers['plaid-client-id'] !== CLIENT_ID || req.headers['plaid-secret'] !== SECRET) return fail(400, 'INVALID_API_KEYS');
      switch (req.url) {
        case '/link/token/create': return res.end(JSON.stringify({ link_token: LINK }));
        case '/item/public_token/exchange': return body.public_token === PUBLIC ? res.end(JSON.stringify({ access_token: ACCESS, item_id: 'item-1' })) : fail(400, 'INVALID_PUBLIC_TOKEN');
        case '/accounts/get': return res.end(JSON.stringify({ item: { institution_id: 'ins_1' }, accounts: [{ account_id: 'acc1', name: 'Plaid Checking', mask: '0000', type: 'depository', subtype: 'checking' }] }));
        case '/institutions/get_by_id': return res.end(JSON.stringify({ institution: { name: 'First Platypus Bank' } }));
        case '/transactions/sync': return res.end(JSON.stringify({ added: [{ transaction_id: 'T1', account_id: 'acc1', merchant_name: 'Coffee', amount: 4.5, iso_currency_code: 'USD', date: day(-1), personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' } }], modified: [], removed: [], next_cursor: 'c1', has_more: false }));
        case '/item/remove': return res.end('{}');
        default: return fail(404, 'NOT_FOUND');
      }
    });
  });
  const resend = http.createServer((req, res) => {
    got.push(`resend ${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    if (req.headers.authorization !== `Bearer ${RKEY}`) { res.statusCode = 401; return res.end(JSON.stringify({ name: 'invalid', message: `key ${req.headers.authorization} rejected` })); }
    if (req.method !== 'GET') { res.statusCode = 405; return res.end('{}'); } // the test must never send
    res.end(JSON.stringify({ data: [], has_more: false }));
  });
  return { plaid, resend, got };
}

async function setup(t, extra = [], { connectorClaude } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-actions-'));
  const m = mocks();
  const pp = await listen(m.plaid, 0); const rp = await listen(m.resend, 0);
  const env = {
    HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: path.join(home, '.claude-secretary.json'),
    SECRETARY_PLAID_API_URL: `http://127.0.0.1:${pp}`, SECRETARY_RESEND_API_URL: `http://127.0.0.1:${rp}`,
    PLAID_CLIENT_ID: '', PLAID_SECRET: '', PLAID_ENV: '', RESEND_API_KEY: '', RESEND_API_KEY_WORK: '', SECRETARY_SCHEDULER: 'none',
  };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
  };
  const ics = path.join(home, 'cal.ics');
  const r = run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${ics}`,
    '--set', `term_end=${day(60)}`, '--set', 'study_preferred_times=08:00-22:00', '--set', 'study_days=sun,mon,tue,wed,thu,fri,sat', ...extra.flatMap((x) => ['--set', x]));
  assert.equal(r.code, 0, r.err);
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig: () => loadConfig(), ...(connectorClaude ? { connectorClaude } : {}) });
  const port = await listen(server, 0);
  const origin = `http://localhost:${port}`;
  const post = async (name, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, text };
  };
  const get = async (p) => { const res = await fetch(`http://127.0.0.1:${port}${p}`); const text = await res.text(); return { status: res.status, json: JSON.parse(text), text }; };
  t.after(() => {
    server.close(); m.plaid.close(); m.resend.close();
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const vaultText = () => { let s = ''; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else s += fs.readFileSync(p, 'utf8'); } }; walk(path.join(home, 'V')); return s; };
  return { home, run, ics, port, post, get, got: m.got, vaultText, pointer: () => JSON.parse(fs.readFileSync(env.SECRETARY_CONFIG, 'utf8')) };
}

test('dashboard actions: same-site JSON only, strict bodies, POST only', async (t) => {
  const { post, port } = await setup(t);
  const url = `http://127.0.0.1:${port}/api/study/scan`;
  assert.equal((await post('study/scan', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('study/scan', {}, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post('study/scan', 'x=1', { 'content-type': 'application/x-www-form-urlencoded' })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403, 'no Origin');
  assert.equal((await post('study/scan', '{nope')).status, 400);
  assert.equal((await post('bank/keys', { client_id: 'x'.repeat(5000) })).status, 413);
  const g = await fetch(url);
  assert.equal(g.status, 405);
  assert.equal(g.headers.get('allow'), 'POST');
  assert.equal((await post('nope', {})).status, 405, 'no such action');
  for (const [name, body] of [['study/scan', { days: 3 }], ['study/scan', []], ['bank/keys', { client_id: 1, secret: 'x', env: 'sandbox' }], ['email/key', { inbox: 'Bad Name', key: RKEY }], ['schedule', { action: 'install', confirmed: 'yes' }]]) {
    assert.equal((await post(name, body)).status, 400, `${name} ${JSON.stringify(body)}`);
  }
  assert.equal((await post('study/scan', {})).status, 409, 'study actions need study support on');
});

test('dashboard actions: study setup preview, scan, plan with the manage_calendar gate, sessions, grades, what-if', async (t) => {
  const { post, get, run, ics } = await setup(t);
  fs.writeFileSync(ics, cal(ev('mid-1', 'CS101 Midterm', 8, '14:00', '15:30'), ev('lec', 'CS101 Lecture', 1, '10:00', '11:00'), ev('x', 'Dentist', 2, '09:00', '10:00')));
  // Setup preview works before study support is on, and runs the user's own pattern.
  const pv = await post('study/preview', { pattern: '' });
  assert.equal(pv.status, 200);
  assert.deepEqual(pv.json.courses.map((c) => c.code), ['CS101']);
  assert.equal(pv.json.exams, 1);
  assert.equal((await post('study/preview', { pattern: '([' })).status, 422);

  const off = await get('/api/features');
  assert.equal(off.json.study.status, 'off');
  assert.equal(off.json.engram.status, 'not_detected');
  assert.equal(run('init', '--non-interactive', '--set', 'study_support=on').code, 0);

  const sc = await post('study/scan', {});
  assert.equal(sc.status, 200, sc.text);
  assert.deepEqual(sc.json.new.map((n) => n.title), ['CS101 Midterm']);
  assert.equal((await post('study/sync-courses', {})).json.created[0].code, 'CS101');

  assert.equal((await post('study/plan', { assessment: 'CS101 Midterm' })).json.error, 'needs_units');
  const prev = await post('study/plan', { assessment: 'CS101 Midterm', units: ['Unit 1', 'Unit 2'] });
  assert.equal(prev.status, 200, prev.text);
  assert.equal(prev.json.preview, true);
  assert.equal(prev.json.permission, 'ask');
  assert.ok(prev.json.sessions.length > 2);
  assert.ok(!fs.readFileSync(ics, 'utf8').includes('X-CLAUDE-SECRETARY'), 'a preview writes nothing');

  // ask: refused until the page sends confirmed: true (after its confirm step)
  const ask = await post('study/plan', { assessment: 'CS101 Midterm', units: ['Unit 1', 'Unit 2'], book: true });
  assert.equal(ask.status, 428);
  assert.equal(ask.json.error, 'needs_confirmation');
  assert.equal((await post('study/plan', { assessment: 'CS101 Midterm', units: ['Unit 1', 'Unit 2'], book: true, confirmed: 'true' })).status, 400, 'confirmed must be the boolean true');
  assert.ok(!fs.readFileSync(ics, 'utf8').includes('X-CLAUDE-SECRETARY'));
  // off: refused even when confirmed
  assert.equal(run('init', '--non-interactive', '--set', 'permission_manage_calendar=off').code, 0);
  const no = await post('study/plan', { assessment: 'CS101 Midterm', units: ['Unit 1', 'Unit 2'], book: true, confirmed: true });
  assert.equal(no.status, 403);
  assert.equal(no.json.error, 'permission_off');
  assert.equal(run('init', '--non-interactive', '--set', 'permission_manage_calendar=ask').code, 0);
  const ok = await post('study/plan', { assessment: 'CS101 Midterm', units: ['Unit 1', 'Unit 2'], book: true, confirmed: true });
  assert.equal(ok.status, 200, ok.text);
  assert.equal((fs.readFileSync(ics, 'utf8').match(/X-CLAUDE-SECRETARY:1/g) || []).length, ok.json.booked);
  assert.match(fs.readFileSync(path.join(path.dirname(ics), 'V', 'Secretary', 'Log.md'), 'utf8'), /calendar_add/);

  const plan = run('find', '--type', 'study-plan').json[0];
  const sid = plan.sessions[0].id;
  assert.equal((await post('study/session', { plan: plan.path, id: sid, status: 'skipped' })).status, 400);
  const done = await post('study/session', { plan: plan.path, id: sid, status: 'done' });
  assert.equal(done.status, 200, done.text);
  assert.equal(run('find', '--type', 'study-plan').json[0].sessions[0].status, 'done');

  for (const bad of [{ assessment: 'CS101 Midterm', score: '41/50; rm' }, { score: '41/50' }, { assessment: 'CS101 Midterm', score: '41/50', weight: '200' }]) {
    assert.equal((await post('study/grade', bad)).status, 400, JSON.stringify(bad));
  }
  const gr = await post('study/grade', { assessment: 'CS101 Midterm', score: '41/50', weight: '30' });
  assert.equal(gr.status, 200, gr.text);
  assert.equal(gr.json.pct, 82);
  const hw = await post('study/grade', { course: 'CS101', item: 'Homework 1', score: '9/10' });
  assert.equal(hw.json.created, true);
  const wi = await post('study/whatif', { course: 'CS101', target: 'B' });
  assert.equal(wi.status, 200, wi.text);
  assert.equal(wi.json.target, 'B');
  assert.equal((await post('study/whatif', { course: 'CS101', target: 'B; x' })).status, 400);
});

test('dashboard actions: Plaid keys machine-local and never echoed; link, sync, unlink with confirmation', async (t) => {
  const { post, get, home, vaultText, pointer, got } = await setup(t);
  assert.equal((await post('bank/link', {})).status, 422, 'no keys yet');
  assert.equal((await post('bank/keys', { client_id: 'short', secret: SECRET, env: 'sandbox' })).status, 422);
  assert.equal((await post('bank/keys', { client_id: CLIENT_ID, secret: SECRET, env: 'development' })).status, 422);
  const k = await post('bank/keys', { client_id: CLIENT_ID, secret: SECRET, env: 'sandbox' });
  assert.equal(k.status, 200, k.text);
  assert.ok(!k.text.includes(SECRET) && !k.text.includes(CLIENT_ID));
  assert.equal(pointer().plaid_secret, SECRET);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, '.claude-secretary.json')).mode & 0o777, 0o600);
  const view = await get('/api/bank');
  assert.equal(view.json.configured, true);
  assert.equal(view.json.secret, 'set');
  assert.ok(!view.text.includes(SECRET) && !view.text.includes(CLIENT_ID));
  assert.ok(!(await get('/api/features')).text.includes(SECRET));
  assert.ok(!(await get('/api/settings')).text.includes(SECRET));

  const link = await post('bank/link', {});
  assert.equal(link.status, 200, link.text);
  assert.match(link.json.url, /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{20,}$/);
  const lu = new URL(link.json.url);
  const page = await fetch(link.json.url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'nonce-/);
  assert.equal((await get('/api/bank')).json.link.status, 'waiting');
  const done = await fetch(`${link.json.url}/success`, { method: 'POST', headers: { 'content-type': 'application/json', origin: lu.origin }, body: JSON.stringify({ public_token: PUBLIC, institution: { name: 'Platypus' } }) });
  assert.equal(done.status, 200);
  const after = await get('/api/bank');
  assert.equal(after.json.link.status, 'linked');
  assert.equal(after.json.link.url, undefined, 'the one-time URL is gone');
  assert.deepEqual(after.json.items.map((i) => i.institution), ['First Platypus Bank']);
  assert.ok(!after.text.includes(ACCESS));
  assert.equal((await fetch(link.json.url).catch(() => ({ status: 0 }))).status !== 200, true, 'the link page stops after one bank');

  const sync = await post('bank/sync', {});
  assert.equal(sync.status, 200, sync.text);
  assert.equal(sync.json.items[0].created, 1);

  const un = await post('bank/unlink', { institution: 'First Platypus Bank' });
  assert.equal(un.status, 428);
  assert.ok(got.every((u) => u !== '/item/remove'), 'nothing revoked before the yes');
  const yes = await post('bank/unlink', { institution: 'First Platypus Bank', confirmed: true });
  assert.equal(yes.status, 200, yes.text);
  assert.equal(yes.json.revoked_at_plaid, true);
  assert.equal((await get('/api/bank')).json.items.length, 0);

  const all = vaultText();
  for (const s of [SECRET, CLIENT_ID, ACCESS]) assert.ok(!all.includes(s), 'no secret in the vault, Settings.md or Log.md');
  assert.equal((await post('bank/keys', { clear: true })).status, 200);
  assert.equal(pointer().plaid_secret, undefined);
});

test('dashboard actions: Resend keys per inbox, stored here and never echoed; Test connection only reads', async (t) => {
  const { post, get, run, vaultText, pointer, got } = await setup(t, ['email_inboxes=[work, personal]', 'inbox_work_provider=resend', 'inbox_work_from=Me <me@work.example>', 'inbox_personal_provider=connector']);
  assert.equal((await post('email/key', { inbox: 'personal', key: RKEY })).status, 422, 'connector inboxes have no key');
  assert.equal((await post('email/key', { inbox: 'work', key: 'not-a-key' })).status, 422);
  const nokey = await post('email/test', { inbox: 'work' });
  assert.equal(nokey.json.ok, false);
  const k = await post('email/key', { inbox: 'work', key: RKEY });
  assert.equal(k.status, 200, k.text);
  assert.deepEqual(k.json, { inbox: 'work', key: 'set' });
  assert.equal(pointer().resend_api_key_work, RKEY);
  const st = await get('/api/settings');
  assert.equal(st.json.inboxes.find((i) => i.name === 'work').key, 'own');
  assert.ok(!st.text.includes(RKEY));
  const ok = await post('email/test', { inbox: 'work' });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.ok, true);
  assert.ok(!ok.text.includes(RKEY));
  assert.ok(got.filter((u) => u.startsWith('resend')).every((u) => u.startsWith('resend GET')), 'never sends');
  assert.equal((await post('email/test', { inbox: 'personal' })).status, 409);
  assert.ok(!vaultText().includes(RKEY));
  assert.equal(run('config').out.includes(RKEY), false);
  assert.equal((await post('email/key', { inbox: 'work', clear: true })).status, 200);
  assert.equal(pointer().resend_api_key_work, undefined);
});

test('dashboard actions: schedule install needs the confirm step; features and time views', async (t) => {
  const { post, get } = await setup(t);
  const ask = await post('schedule', { action: 'install' });
  assert.equal(ask.status, 428);
  const unsupported = await post('schedule', { action: 'install', confirmed: true });
  assert.equal(unsupported.status, 409, 'SECRETARY_SCHEDULER=none in tests: nothing is installed');
  const f = await get('/api/features');
  assert.equal(f.status, 200);
  for (const k of ['calendar', 'email', 'bank', 'study', 'engram', 'time', 'schedule']) assert.ok(f.json[k], k);
  assert.equal(f.json.bank.status, 'not_connected');
  assert.equal(f.json.schedule.supported, false);
  const tv = await get('/api/time?days=30');
  assert.equal(tv.status, 200);
  assert.equal(tv.json.enabled, true);
  assert.deepEqual(tv.json.kinds, []);
  assert.equal((await get('/api/time?days=12')).status, 400);
});

test('Claude Duet is gone (#66): no /api/duet, no `sec duet`, old settings ignored', async (t) => {
  const { get, post, run, home } = await setup(t, ['email_backend=resend', 'resend_from=a@b.co']);
  assert.equal((await get('/api/duet')).status, 404);
  const r = run('duet', 'setup');
  assert.equal(r.code, 1);
  assert.match(r.err, /removed in 1\.2\.0.*sec schedule install/);
  // An old Settings.md that still carries the Duet keys loads, saves and validates.
  const sp = path.join(home, 'V', 'Secretary', 'Settings.md');
  fs.writeFileSync(sp, fs.readFileSync(sp, 'utf8').replace(/^---\n/, '---\nduet: on\nduet_session_name: Desk Mac\nduet_triage_every_hours: 2\n'));
  assert.equal(run('check').code, 0);
  assert.equal(run('init', '--non-interactive', '--set', 'duet=on', '--set', 'duet_triage_every_hours=2').code, 0, 'accepted and ignored');
  const v = (await get('/api/settings')).json;
  assert.equal(v.values.duet, undefined, 'not on the Settings page');
  assert.equal(v.values.triage_every_hours, 3);
  const ok = await post('settings', { version: v.version, changes: { triage_every_hours: 2 } });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.schedule_changed, true);
  assert.equal((await post('settings', { version: ok.json.settings.version, changes: { triage_every_hours: 20 } })).status, 422);
  const home2 = await get('/api/home');
  assert.equal(home2.json.duet, undefined);
  // The schedule now carries inbox triage (an inbox is set up).
  const f = (await get('/api/features')).json;
  assert.ok(f.schedule.wanted.some((j) => j.kind === 'triage'), JSON.stringify(f.schedule.wanted));
});

// A fake `claude -p --output-format json` for the connector calendar (#64): one event today.
const FAKE_CONNECTOR = `#!/usr/bin/env node
const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
require('fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify({ events: [{ uid: 'g1', summary: 'Supabase sync', start: day + 'T09:00:00-05:00', end: day + 'T11:00:00-05:00' }] }) }));
`;

test('dashboard actions: calendar/connector-sync reads the connector calendar again, same-site only, nothing written', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-conn-fake-'));
  const fake = path.join(dir, 'claude'); fs.writeFileSync(fake, FAKE_CONNECTOR, { mode: 0o755 });
  const log = path.join(dir, 'fake.log'); fs.writeFileSync(log, '');
  const prevLog = process.env.FAKE_LOG; process.env.FAKE_LOG = log;
  resetSyncState();
  t.after(() => { if (prevLog === undefined) delete process.env.FAKE_LOG; else process.env.FAKE_LOG = prevLog; resetSyncState(); });
  const { post, get, port, vaultText, home } = await setup(t, ['calendar_backend=connector'], { connectorClaude: fake });
  const runs = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
  const url = `http://127.0.0.1:${port}/api/calendar/connector-sync`;
  // CSRF and strict body: none of these start a claude run.
  assert.equal((await post('calendar/connector-sync', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('calendar/connector-sync', {}, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post('calendar/connector-sync', 'x=1', { 'content-type': 'application/x-www-form-urlencoded' })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403, 'no Origin');
  assert.equal((await post('calendar/connector-sync', { run: 'x' })).status, 400, 'unknown fields');
  assert.equal((await post('calendar/connector-sync', '{nope')).status, 400);
  assert.equal((await fetch(url)).status, 405);
  assert.equal(runs(), 0);
  let h = (await get('/api/home')).json;
  assert.equal(h.connector.stale, true, 'never read: stale');
  assert.equal(h.connector.as_of, null);
  const before = vaultText();
  const r = await post('calendar/connector-sync', {});
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ok, true, r.text);
  assert.equal(r.json.status.stale, false);
  assert.equal(runs(), 1);
  const argv = JSON.parse(fs.readFileSync(log, 'utf8').split('\n')[0]);
  assert.ok(!argv.some((a) => /create_event|update_event|delete_event/.test(a)), 'read tools only');
  h = (await get('/api/home')).json;
  assert.ok(h.events.some((e) => e.summary === 'Supabase sync'));
  assert.ok(h.connector.as_of);
  assert.equal(vaultText(), before, 'nothing written to the vault');
  assert.ok(fs.existsSync(path.join(home, '.cache', 'claude-secretary', 'connector-events.json')));
  // A second press right away doesn't start another run.
  assert.equal((await post('calendar/connector-sync', {})).json.error, 'too_soon');
  assert.equal(runs(), 1);
});

test('dashboard actions: calendar/connector-sync refuses a remote-ics calendar', async (t) => {
  resetSyncState();
  const { post } = await setup(t, [], { connectorClaude: '/nonexistent/claude' });
  assert.equal((await post('calendar/connector-sync', {})).status, 409);
});

test('dashboard actions: Held for you closes follow-ups and drafts in place and dismisses blocked rows (#107)', async (t) => {
  const { home, run, post, get, port } = await setup(t);
  const V = path.join(home, 'V');
  const fu = run('note', 'new', '--type', 'followup', '--title', 'Send slides', '--field', 'status=open', '--field', `due=${day(-1)}`, '--field', 'kind=promise');
  assert.equal(fu.code, 0, fu.err);
  const fuPath = fu.json.created;
  const dr = run('email', 'draft', '--to', 'a@x.com', '--subject', 'Lunch?', '--text', 'Free Friday?');
  assert.equal(dr.code, 0, dr.err);
  const drPath = dr.json.note;
  const dr2 = run('email', 'draft', '--to', 'b@x.com', '--subject', 'Old idea', '--text', 'never mind');
  const dr2Path = dr2.json.note;
  const other = run('note', 'new', '--type', 'meeting', '--title', '2026-12-01 Standup');
  run('log', '--action', 'send_email', '--target', 'mcp__claude_ai_Gmail__send_email', '--summary', 'to boss', '--status', 'blocked');
  const outside = path.join(home, 'outside.md');
  fs.writeFileSync(outside, '---\ntype: followup\nstatus: open\n---\nnot in the vault\n');

  let h = (await get('/api/home')).json;
  assert.ok(h.followups.due.some((f) => f.path === fuPath));
  assert.equal(h.drafts.length, 2);
  assert.equal(h.blocked.length, 1);
  const blocked = h.blocked[0];

  // Same-site JSON only, strict bodies.
  assert.equal((await post('held/followup-done', { path: fuPath }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('held/followup-done', { path: fuPath }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/held/followup-done`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: fuPath }) })).status, 403, 'no Origin');
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/held/dismiss`)).status, 405, 'POST only');
  assert.equal((await post('held/followup-done', { path: fuPath, status: 'done' })).status, 400, 'unknown field');
  assert.equal((await post('held/followup-done', {})).status, 400, 'path required');
  assert.equal((await post('held/followup-done', { path: 3 })).status, 400);
  assert.equal((await post('held/draft', { path: drPath, status: 'deleted' })).status, 400);
  assert.equal((await post('held/draft', { path: drPath })).status, 400);
  assert.equal((await post('held/dismiss', { when: 'yesterday', action: blocked.action, target: blocked.target })).status, 400);

  // Only the panel's own items: never outside the vault, never another type, never Settings.md.
  for (const p of [outside, '../outside.md', `${path.dirname(fuPath)}/../../../outside.md`, 'Secretary/Settings.md', other.json.created]) {
    const r = await post('held/followup-done', { path: p });
    assert.ok([400, 404].includes(r.status), `${p} → ${r.status}`);
  }
  assert.equal((await post('held/followup-done', { path: drPath })).status, 404, 'a draft is not a follow-up');
  assert.equal((await post('held/draft', { path: fuPath, status: 'sent' })).status, 404, 'a follow-up is not a draft');
  assert.match(fs.readFileSync(outside, 'utf8'), /status: open/);

  // Follow-up done: status and completed set in place; the file stays where it is.
  const before = fs.readFileSync(path.join(V, fuPath), 'utf8');
  const done = await post('held/followup-done', { path: fuPath });
  assert.equal(done.status, 200, done.text);
  assert.equal(done.json.status, 'done');
  assert.equal(done.json.completed, todayNY());
  const after = fs.readFileSync(path.join(V, fuPath), 'utf8');
  assert.match(after, /status: done/);
  assert.match(after, new RegExp(`completed: ${todayNY()}`));
  assert.match(after, /kind: promise/);
  assert.equal(after.split('---')[2], before.split('---')[2], 'body unchanged');
  assert.equal((await post('held/followup-done', { path: fuPath })).status, 404, 'no longer open');

  // Drafts: sent by the user, or discarded; both kept as notes.
  const sent = await post('held/draft', { path: drPath, status: 'sent' });
  assert.equal(sent.status, 200, sent.text);
  assert.match(fs.readFileSync(path.join(V, drPath), 'utf8'), /status: sent[\s\S]*sent_by: user/);
  const gone = await post('held/draft', { path: dr2Path, status: 'discarded' });
  assert.equal(gone.status, 200, gone.text);
  assert.ok(fs.existsSync(path.join(V, dr2Path)), 'a discarded draft is not deleted');
  assert.match(fs.readFileSync(path.join(V, dr2Path), 'utf8'), new RegExp(`status: discarded[\\s\\S]*discarded: ${todayNY()}`));
  assert.equal((await post('held/draft', { path: drPath, status: 'discarded' })).status, 404, 'no longer held');

  // Blocked: dismissed from the panel; Log.md keeps the row; the state is outside the vault.
  assert.equal((await post('held/dismiss', { when: blocked.when, action: blocked.action, target: 'someone else' })).status, 404);
  const dis = await post('held/dismiss', { when: blocked.when, action: blocked.action, target: blocked.target });
  assert.equal(dis.status, 200, dis.text);
  assert.equal((await post('held/dismiss', { when: blocked.when, action: blocked.action, target: blocked.target })).json.already, true);
  const state = path.join(home, '.cache', 'claude-secretary', 'held-dismissed.json');
  assert.ok(fs.existsSync(state));
  if (process.platform !== 'win32') assert.equal(fs.statSync(state).mode & 0o777, 0o600);

  h = (await get('/api/home')).json;
  assert.equal(h.followups.due.some((f) => f.path === fuPath), false);
  assert.equal(h.drafts.length, 0);
  assert.equal(h.blocked.length, 0);
  const log = fs.readFileSync(path.join(V, 'Secretary', 'Log.md'), 'utf8');
  assert.match(log, /\| send_email \| mcp__claude_ai_Gmail__send_email \| to boss \| blocked \|/, 'the blocked row stays');
  for (const a of ['followup_done', 'draft_marked_sent', 'draft_discarded', 'blocked_dismissed']) assert.match(log, new RegExp(`\\| ${a} \\|[^\\n]*\\| marked \\|`), a);
  // #123: the Inbox page honors the same dismissals (Waiting on you has × too); Log.md keeps the row.
  assert.equal((await get('/api/inbox')).json.blocked.length, 0, 'put away on the Inbox page too');

  // The matching sec commands use the same code.
  const fu2 = run('note', 'new', '--type', 'followup', '--title', 'Call Sam', '--field', 'status=open');
  const c = run('followups', 'done', fu2.json.created);
  assert.equal(c.code, 0, c.err);
  assert.equal(c.json.status, 'done');
  assert.equal(run('followups', 'done', fu2.json.created).code, 1);
  assert.equal(run('followups', 'done', outside).code, 1);
  const dr3 = run('email', 'draft', '--to', 'c@x.com', '--subject', 'Thanks', '--text', 'Thank you');
  assert.deepEqual(run('drafts').json.map((d) => d.path), [dr3.json.note]);
  assert.equal(run('drafts', 'discard', dr3.json.note).json.status, 'discarded');
  assert.deepEqual(run('drafts').json, []);
});
