// #78: Google Calendar through the API with incremental sync, loopback + PKCE sign-in,
// tokens in the OS secret store (file store in tests), mocked Google on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const REFRESH = '1//0refresh-token-value_ABCdef123';
const SECRET = 'GOCSPX-client-secret-value123';
const CLIENT = '123456789012-abcdefgh12345678.apps.googleusercontent.com';

function google() {
  const st = { challenge: null, calls: [], limited: 1, items: null };
  const iso = (d, h) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10) + `T${h}:00:00Z`;
  st.items = {
    a: { id: 'a', iCalUID: 'uid-a@google.com', summary: 'Standup', status: 'confirmed', organizer: { email: 'Me@Gmail.com', self: true }, start: { dateTime: iso(0, '14') }, end: { dateTime: iso(0, '15') } },
    b: { id: 'b', iCalUID: 'uid-b@google.com', summary: 'Dentist', status: 'confirmed', location: 'Main St', start: { dateTime: iso(1, '16') }, end: { dateTime: iso(1, '17') } },
  };
  // Only in a full sync whose window reaches back 60 days.
  st.old = { id: 'old', iCalUID: 'uid-old@google.com', summary: 'Old review', status: 'confirmed', start: { dateTime: iso(-60, '14') }, end: { dateTime: iso(-60, '15') } };
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x'); st.calls.push(`${req.method} ${u.pathname}${u.search}`);
      res.setHeader('content-type', 'application/json');
      if (u.pathname === '/token') {
        const p = new URLSearchParams(body);
        if (p.get('grant_type') === 'authorization_code') {
          const ok = p.get('code') === 'the-code' && crypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url') === st.challenge && p.get('client_secret') === SECRET;
          if (!ok) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'invalid_grant' })); }
          return res.end(JSON.stringify({ access_token: 'acc-1', expires_in: 3600, refresh_token: REFRESH, scope: 'https://www.googleapis.com/auth/calendar.events.readonly' }));
        }
        if (p.get('refresh_token') !== REFRESH) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' })); }
        return res.end(JSON.stringify({ access_token: 'acc-2', expires_in: 3600 }));
      }
      if (u.pathname === '/calendar/v3/calendars/primary/events') {
        if (!/^Bearer acc-/.test(req.headers.authorization || '')) { res.statusCode = 401; return res.end('{}'); }
        const sync = u.searchParams.get('syncToken');
        if (sync && (u.searchParams.get('timeMin') || u.searchParams.get('timeMax'))) { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: 'syncToken with timeMin' } })); }
        if (st.limited > 0 && sync) { st.limited--; res.statusCode = 429; return res.end(JSON.stringify({ error: { errors: [{ reason: 'rateLimitExceeded' }], message: 'slow down' } })); }
        if (sync === 'gone') { res.statusCode = 410; return res.end(JSON.stringify({ error: { message: 'Sync token is no longer valid' } })); }
        if (!sync) {
          // full sync in two pages
          if (!u.searchParams.get('pageToken')) return res.end(JSON.stringify({ items: [st.items.a], nextPageToken: 'p2' }));
          const reach = Date.parse(u.searchParams.get('timeMin')) <= Date.parse(st.old.start.dateTime);
          return res.end(JSON.stringify({ items: [st.items.b, ...(reach ? [st.old] : [])], nextSyncToken: st.nextSync || 's1' }));
        }
        return res.end(JSON.stringify({ items: st.delta || [], nextSyncToken: 's2' }));
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  return { srv, st };
}

async function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-gcal-'));
  const g = google();
  await new Promise((r) => g.srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${g.srv.address().port}`;
  const env = { HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: path.join(home, '.claude-secretary.json'), SECRETARY_SECRET_STORE: 'file', SECRETARY_GOOGLE_OAUTH_URL: base, SECRETARY_GOOGLE_API_URL: base };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { g.srv.close(); for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  // Async, so the mock Google in this process can answer while sec runs.
  const run = (args, input = '') => new Promise((resolve) => {
    const p = spawn(process.execPath, [SEC, ...args], { env: { ...process.env } });
    let o = ''; let e = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { e += d; });
    p.on('close', (code) => { let json = null; try { json = JSON.parse(o); } catch { /* not json */ } resolve({ code, out: o, err: e, json }); });
    p.stdin.end(input);
  });
  assert.equal((await run(['init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'timezone=UTC', '--set', 'calendar_backend=connector'])).code, 0);
  return { home, run, g, base };
}

test('google calendar: setup, loopback PKCE sign-in, tokens only in the secret store', async (t) => {
  const { home, run, g } = await setup(t);
  assert.equal((await run(['cal', 'google', 'setup', '--client-id', 'nope'])).code, 1);
  let r = await run(['cal', 'google', 'setup', '--client-id', CLIENT, '--secret-stdin'], `${SECRET}\n`);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.ready, true); assert.equal(r.json.client_secret, 'set');
  assert.equal((await run(['cal', 'google', 'on'])).code, 1, 'sign in first');

  const { login } = await import('../skills/secretary/scripts/lib/google-cal.mjs');
  const res = await login({
    onUrl: async (url) => {
      const u = new URL(url);
      assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
      assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/calendar.events.readonly');
      assert.match(u.searchParams.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      g.st.challenge = u.searchParams.get('code_challenge');
      const cb = new URL(u.searchParams.get('redirect_uri'));
      assert.equal((await fetch(`${cb}?code=the-code&state=wrong`)).status, 400, 'a foreign state is refused');
      await fetch(`${cb}?code=the-code&state=${u.searchParams.get('state')}`);
    },
  });
  assert.equal(res.signed_in, true);
  r = await run(['cal', 'google', 'on']);
  assert.equal(r.code, 0, r.err);

  // The token is never in the vault, the pointer, sec config or the cache.
  const vaultText = (d) => fs.readdirSync(d, { recursive: true }).map((f) => path.join(d, f)).filter((f) => fs.statSync(f).isFile()).map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  assert.ok(!vaultText(path.join(home, 'V')).includes(REFRESH));
  assert.ok(!fs.readFileSync(path.join(home, '.claude-secretary.json'), 'utf8').includes(REFRESH));
  assert.ok(!(await run(['config'])).out.includes(REFRESH));
  const secrets = path.join(home, '.claude-secretary.json.secrets.json');
  assert.ok(fs.readFileSync(secrets, 'utf8').includes(REFRESH));
  if (process.platform !== 'win32') assert.equal(fs.statSync(secrets).mode & 0o077, 0, 'secret file is 600');
  assert.equal((await run(['cal', 'google', 'status'])).json.signed_in, true);
  assert.ok(!(await run(['cal', 'google', 'status'])).out.includes(REFRESH));
});

test('google calendar: full then incremental sync, cancellations, 410, rate limits, re-auth', async (t) => {
  const { home, run, g } = await setup(t);
  const { setSecret } = await import('../skills/secretary/scripts/lib/secrets.mjs');
  await run(['cal', 'google', 'setup', '--client-id', CLIENT, '--secret-stdin'], SECRET);
  setSecret('google_refresh_token', REFRESH);
  assert.equal((await run(['cal', 'google', 'on'])).code, 0);

  // Full sync on the first read: both pages; events show in ics list with a google source.
  let r = await run(['ics', 'list', '--from', 'today', '--to', '+3d']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.events.map((e) => e.summary), ['Standup', 'Dentist'], JSON.stringify(r.json.warnings) + r.err);
  assert.ok(r.json.events.every((e) => e.source === 'google:primary'));
  assert.ok(g.st.calls.some((c) => /timeMin=/.test(c) && /singleEvents=true/.test(c)));
  const cache = path.join(home, '.cache', 'claude-secretary', 'google-events.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(cache).mode & 0o077, 0);

  // Incremental: a deleted event comes back cancelled and leaves; a 429 is retried.
  g.st.delta = [{ id: 'a', status: 'cancelled' }];
  g.st.calls.length = 0;
  r = await run(['ics', 'list', '--from', 'today', '--to', '+3d']);
  assert.deepEqual(r.json.events.map((e) => e.summary), ['Dentist']);
  assert.ok(g.st.calls.some((c) => /syncToken=s1/.test(c) && !/timeMin/.test(c)), 'sync token alone');
  assert.equal(g.st.calls.filter((c) => /syncToken=s1/.test(c)).length, 2, 'retried after 429');

  // 410 Gone: the store for that calendar is cleared and a full sync runs.
  const c = JSON.parse(fs.readFileSync(cache, 'utf8')); c.calendars.primary.sync_token = 'gone'; fs.writeFileSync(cache, JSON.stringify(c));
  g.st.calls.length = 0;
  r = await run(['cal', 'sync']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.synced[0].recovered, true);
  assert.ok(g.st.calls.some((x) => /timeMin=/.test(x)));

  // A revoked token: the day says so instead of going quietly empty.
  setSecret('google_refresh_token', '1//revoked');
  r = await run(['ics', 'list', '--from', 'today', '--to', '+3d']);
  assert.equal(r.code, 0);
  assert.ok(r.json.warnings.some((w) => /sign in again: run `sec cal google login`/.test(w)));
  const chk = await run(['check']);
  assert.equal(chk.json.google_calendar.token, 'needs sign-in again');
  assert.ok(!chk.out.includes('1//revoked'));
});

test('google calendar: an older day widens the full sync once; removed calendars stop showing (#78 review)', async (t) => {
  const { home, run, g } = await setup(t);
  const { setSecret } = await import('../skills/secretary/scripts/lib/secrets.mjs');
  await run(['cal', 'google', 'setup', '--client-id', CLIENT, '--secret-stdin'], SECRET);
  setSecret('google_refresh_token', REFRESH);
  assert.equal((await run(['cal', 'google', 'on'])).code, 0);
  g.st.limited = 0;
  assert.equal((await run(['ics', 'list', '--from', 'today', '--to', '+1d'])).code, 0);
  const cache = path.join(home, '.cache', 'claude-secretary', 'google-events.json');

  // A day 60 days back: one full sync whose window reaches it, then incremental reads.
  const day = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
  for (let i = 0; i < 2; i++) {
    g.st.calls.length = 0;
    const r = await run(['ics', 'list', '--from', day(-60), '--to', day(-59)]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.json.events.map((e) => e.summary), ['Old review'], `read ${i + 1}`);
    const fulls = g.st.calls.filter((c) => /events\?/.test(c) && /timeMin=/.test(c));
    assert.equal(fulls.length, i === 0 ? 2 : 0, i === 0 ? 'one full sync (two pages)' : 'no second full sync');
  }
  // The window still covers today, so today reads incrementally too.
  g.st.calls.length = 0;
  assert.deepEqual((await run(['ics', 'list', '--from', 'today', '--to', '+3d'])).json.events.map((e) => e.summary), ['Standup', 'Dentist']);
  assert.ok(!g.st.calls.some((c) => /timeMin=/.test(c)));

  // A calendar taken off the list: hidden at once, and pruned from the cache on the next sync.
  const c = JSON.parse(fs.readFileSync(cache, 'utf8'));
  c.calendars.work = { events: { w: { id: 'w', summary: 'Work offsite', status: 'confirmed', start: new Date(Date.now() + 3600000).toISOString(), end: new Date(Date.now() + 7200000).toISOString() } }, window: c.calendars.primary.window, sync_token: 'w1' };
  fs.writeFileSync(cache, JSON.stringify(c));
  const r = await run(['ics', 'list', '--from', 'today', '--to', '+3d']);
  assert.ok(!r.json.events.some((e) => e.summary === 'Work offsite'), 'work is not in google_calendar_ids');
  assert.ok(!('work' in JSON.parse(fs.readFileSync(cache, 'utf8')).calendars), 'pruned on sync');
});

test('google calendar: the main calendar\'s iCal feed is skipped with the default primary ID (#78 review)', async (t) => {
  const { home, run } = await setup(t);
  const { setSecret } = await import('../skills/secretary/scripts/lib/secrets.mjs');
  // Google's secret address for the main calendar carries the account's address, not "primary".
  const feed = 'https://calendar.google.com/calendar/ical/me%40gmail.com/private-abc123/basic.ics';
  assert.equal((await run(['init', '--non-interactive', '--set', `calendar_feeds=${feed}`])).code, 0);
  await run(['cal', 'google', 'setup', '--client-id', CLIENT, '--secret-stdin'], SECRET);
  setSecret('google_refresh_token', REFRESH);
  assert.equal((await run(['cal', 'google', 'on'])).code, 0);
  // calendar_ids is left at the default ["primary"]; the first sync learns its real ID.
  const r = await run(['ics', 'list', '--from', 'today', '--to', '+3d']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.events.map((e) => e.summary), ['Standup', 'Dentist']);
  assert.ok(!r.json.warnings.some((w) => /calendar\.google\.com/.test(w)), `the stale feed is never fetched: ${JSON.stringify(r.json.warnings)}`);
  const cache = JSON.parse(fs.readFileSync(path.join(home, '.cache', 'claude-secretary', 'google-events.json'), 'utf8'));
  assert.equal(cache.calendars.primary.resolved_id, 'me@gmail.com');
  // An incremental sync keeps it, and later reads still skip the feed.
  const again = await run(['ics', 'list', '--from', 'today', '--to', '+3d']);
  assert.ok(!again.json.warnings.some((w) => /calendar\.google\.com/.test(w)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.cache', 'claude-secretary', 'google-events.json'), 'utf8')).calendars.primary.resolved_id, 'me@gmail.com');
});

test('google calendar: a feed of the same calendar is skipped, and duplicates go by iCal UID', async (t) => {
  const { home, run, g } = await setup(t);
  const { setSecret } = await import('../skills/secretary/scripts/lib/secrets.mjs');
  const { feedIsGoogleApiCalendar } = await import('../skills/secretary/scripts/lib/google-cal.mjs');
  assert.equal(feedIsGoogleApiCalendar('https://calendar.google.com/calendar/ical/me%40gmail.com/private-abc/basic.ics', ['me@gmail.com']), true);
  assert.equal(feedIsGoogleApiCalendar('https://calendar.google.com/calendar/ical/other%40gmail.com/private-abc/basic.ics', ['me@gmail.com']), false);
  // A Canvas-style feed that also carries the Standup (same UID) and its own event.
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const feed = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:uid-a@google.com', `DTSTART:${day}T140000Z`, `DTEND:${day}T150000Z`, 'SUMMARY:Standup (old copy)', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:canvas-1', `DTSTART:${day}T180000Z`, `DTEND:${day}T190000Z`, 'SUMMARY:Homework due', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  const fsrv = http.createServer((req, res) => res.end(feed));
  await new Promise((r) => fsrv.listen(0, '127.0.0.1', r)); t.after(() => fsrv.close());
  assert.equal((await run(['init', '--non-interactive', '--set', `calendar_feeds=http://127.0.0.1:${fsrv.address().port}/canvas.ics`])).code, 0);
  await run(['cal', 'google', 'setup', '--client-id', CLIENT, '--secret-stdin'], SECRET);
  setSecret('google_refresh_token', REFRESH);
  await run(['cal', 'google', 'on']);
  const r = await run(['ics', 'list', '--from', 'today', '--to', 'tomorrow']);
  assert.deepEqual(r.json.events.map((e) => e.summary).sort(), ['Homework due', 'Standup']);
  void g; void home;
});
