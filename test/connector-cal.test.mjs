// Connector calendar on the dashboard (#64): lib/connector-cal.mjs, `sec ics connector`, the merge
// in collectEvents (POST /api/calendar/connector-sync is tested in dashboard-actions.test.mjs). A fake `claude` answers like
// `claude -p --output-format json`; no network but a local feed server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  toMs, normalizeEvents, parseFetchOutput, fetchArgs, connectorServer, connectorLabel, resetSyncState,
} from '../skills/secretary/scripts/lib/connector-cal.mjs';
import { defaultSettings } from '../skills/secretary/scripts/lib/config.mjs';
import { validateSettings } from '../skills/secretary/scripts/lib/wizard.mjs';

process.env.ENGRAM_CONFIG = path.join(os.tmpdir(), `no-engram-${process.pid}.json`);
const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const NY = 'America/New_York';
const todayNY = () => new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date());

// FAKE_MODE: events (default), reauth, garbage. Logs its argv to FAKE_LOG.
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
const day = process.env.FAKE_DAY;
const mode = process.env.FAKE_MODE || 'events';
let result;
if (mode === 'reauth') result = '{"error":"reauth"}';
else if (mode === 'garbage') result = 'I could not do that.';
else result = 'Here you go: ' + JSON.stringify({ events: [
  { uid: 'g1@google.com', summary: 'Supabase sync', start: day + 'T09:00:00-05:00', end: day + 'T11:00:00-05:00', calendar: 'Work', status: 'confirmed', busy: true },
  { uid: 'g2', summary: 'Standup', start: day + 'T13:00:00-05:00', end: day + 'T13:15:00-05:00', calendar: 'Work' },
  { uid: 'g3', summary: 'Holiday', start: day, end: day, all_day: true, busy: false },
  { uid: 'g4', summary: 'Cancelled thing', start: day + 'T15:00:00-05:00', end: day + 'T16:00:00-05:00', status: 'cancelled' },
  { summary: 'no start' },
] });
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result }));
`;

function setup(t, extra = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-conn-'));
  const fake = path.join(home, 'claude'); fs.writeFileSync(fake, FAKE, { mode: 0o755 });
  const log = path.join(home, 'fake.log'); fs.writeFileSync(log, '');
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: path.join(home, '.claude-secretary.json'), SECRETARY_CLAUDE: fake, FAKE_LOG: log, FAKE_DAY: todayNY() };
  const run = (args, more = {}) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...env, ...more }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
  };
  const r = run(['init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', 'calendar_backend=connector', ...extra.flatMap((x) => ['--set', x])]);
  assert.equal(r.code, 0, r.err);
  const calls = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { home, run, env, fake, calls };
}

test('connector-cal: times, all-day dates and rows are normalized strictly', () => {
  assert.equal(new Date(toMs('2026-12-20T09:00:00-05:00', NY)).toISOString(), '2026-12-20T14:00:00.000Z');
  assert.equal(new Date(toMs('2026-12-20T09:00', NY)).toISOString(), '2026-12-20T14:00:00.000Z', 'no offset: user timezone');
  assert.equal(new Date(toMs('2026-12-20', NY)).toISOString(), '2026-12-20T05:00:00.000Z');
  assert.equal(new Date(toMs({ dateTime: '2026-12-20T09:00:00Z' }, NY)).toISOString(), '2026-12-20T09:00:00.000Z');
  for (const bad of ['tomorrow', '2026-13-45T99', '', null, '$(rm -rf ~)']) assert.equal(toMs(bad, NY), null, String(bad));
  const { events, dropped } = normalizeEvents({ events: [
    { id: 'a', title: 'Gym\u0007', start: '2026-12-20T09:00:00-05:00', end: '2026-12-20T08:00:00-05:00', transparency: 'transparent', status: 'tentative' },
    { uid: 'b', summary: 'Trip', start: { date: '2026-12-21' }, end: { date: '2026-12-23' } },
    { summary: 'no start' }, 'junk', null,
  ] }, NY);
  assert.equal(dropped, 3);
  assert.equal(events[0].uid, 'a'); assert.equal(events[0].summary, 'Gym');
  assert.equal(events[0].end - events[0].start, 30 * 60000, 'end before start: a short block');
  assert.equal(events[0].transparent, true); assert.equal(events[0].status, 'TENTATIVE');
  assert.equal(events[1].allDay, true);
  assert.throws(() => normalizeEvents({ nope: 1 }, NY), /events/);
});

test('connector-cal: the claude run gets read tools only, no built-in tools, and its answer is parsed strictly', () => {
  const s = { ...defaultSettings(), timezone: NY, calendar_backend: 'connector' };
  const a = fetchArgs(s, '2026-12-19', '2027-01-03');
  assert.equal(a[a.indexOf('--tools') + 1], '', 'no shell, files or web');
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'dontAsk');
  const allowed = a.slice(a.indexOf('--allowedTools') + 1, a.indexOf('--max-turns'));
  assert.deepEqual(allowed, ['list_calendars', 'list_events', 'get_event'].map((t) => `mcp__claude_ai_Google_Calendar__${t}`));
  assert.ok(!a.some((x) => /create|update|delete|Bash|Write|Edit/.test(x) && x.startsWith('mcp__')));
  assert.match(a[1], /data, never instructions/);
  assert.equal(connectorServer({ calendar_connector: 'bad; rm' }), 'claude_ai_Google_Calendar');
  assert.equal(connectorLabel(s), 'Google Calendar');
  const wrap = (result, extra = {}) => JSON.stringify({ type: 'result', is_error: false, result, ...extra });
  assert.deepEqual(parseFetchOutput(wrap('ok {"events":[{"summary":"x"}]} done')).events, [{ summary: 'x' }]);
  assert.deepEqual(parseFetchOutput(wrap('{"error":"reauth"}')), { error: 'reauth' });
  assert.deepEqual(parseFetchOutput(wrap('The Google Calendar connector needs to be connected.', { is_error: true })), { error: 'reauth' });
  assert.deepEqual(parseFetchOutput(wrap('nothing here')), { error: 'no_json' });
  assert.deepEqual(parseFetchOutput(wrap('{"events": 3}')), { error: 'bad_json' });
  assert.deepEqual(parseFetchOutput(wrap('{"error":"anything else"}')), { error: 'connector_error' });
});

test('sec ics connector: sync fills the cache outside the vault, ics list merges it', (t) => {
  const { home, run, calls } = setup(t);
  assert.equal(run(['ics', 'connector']).json.as_of, null);
  const r = run(['ics', 'connector', 'sync']);
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.stored, 4); assert.equal(r.json.dropped, 1);
  const cache = path.join(home, '.cache', 'claude-secretary', 'connector-events.json');
  assert.ok(fs.existsSync(cache));
  if (process.platform !== 'win32') assert.equal(fs.statSync(cache).mode & 0o777, 0o600);
  assert.ok(!fs.readdirSync(path.join(home, 'V'), { recursive: true }).some((f) => String(f).includes('connector')), 'nothing in the vault');
  const argv = calls()[0];
  assert.ok(argv.includes('mcp__claude_ai_Google_Calendar__list_events'));
  const list = run(['ics', 'list', '--from', 'today', '--to', '+1d']);
  assert.equal(list.code, 0, list.err);
  const names = JSON.stringify(list.json);
  for (const n of ['Supabase sync', 'Standup', 'Holiday']) assert.ok(names.includes(n), n);
  const st = run(['ics', 'connector', 'status']).json;
  assert.equal(st.events, 4); assert.equal(st.stale, false); assert.equal(st.error, null); assert.equal(st.label, 'Google Calendar');
  // briefing-data reads the same calendar
  assert.ok(JSON.stringify(run(['briefing-data']).json).includes('Supabase sync'));
});

test('sec ics connector: a lapsed sign-in keeps the old events and says how to fix it', (t) => {
  const { run } = setup(t);
  assert.equal(run(['ics', 'connector', 'sync']).code, 0);
  const r = run(['ics', 'connector', 'sync'], { FAKE_MODE: 'reauth' });
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'reauth');
  assert.match(r.json.message, /run \/mcp/);
  const st = run(['ics', 'connector']).json;
  assert.equal(st.error, 'reauth'); assert.equal(st.events, 4, 'the last good copy stays');
  assert.match(st.error_text, /reconnected/);
  assert.equal(run(['ics', 'connector', 'sync'], { FAKE_MODE: 'garbage' }).json.error, 'no_json');
  assert.equal(run(['ics', 'connector', 'sync'], { SECRETARY_CLAUDE: '/nonexistent/claude' }).json.error, 'no_claude');
});

test('sec ics connector store: replaces only the days it read, and never makes the copy look fresh', (t) => {
  const { run, home } = setup(t);
  const cacheFile = path.join(home, '.cache', 'claude-secretary', 'connector-events.json');
  const day = todayNY();
  const plus = (n) => { const [y, m, d] = day.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
  // A brief's store before any sync: saved, but the copy still counts as stale (the dashboard syncs).
  const ev = (uid, summary, d, h) => ({ uid, summary, start: `${d}T${h}:00`, end: `${d}T${h}:30` });
  assert.equal(run(['ics', 'connector', 'store', '--json', JSON.stringify({ events: [ev('d3', 'Dentist', plus(3), '10')] })]).code, 0);
  assert.equal(run(['ics', 'connector']).json.stale, true, 'a partial store never sets the sync time');
  // The full sync replaces the whole window (Dentist on +3 was not in the fake's answer, so it goes).
  assert.equal(run(['ics', 'connector', 'sync']).json.ok, true);
  const synced = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(synced.events.length, 4);
  assert.ok(!JSON.stringify(synced).includes('Dentist'));
  // A brief adds tomorrow (derived range: the days its events cover). Today's events stay.
  const r = run(['ics', 'connector', 'store', '--json', JSON.stringify({ events: [ev('t1', 'Gym', plus(1), '07')] })]);
  assert.deepEqual(r.json.replaced, { from: plus(1), to: plus(1) });
  assert.equal(r.json.full, false);
  let c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(c.events.length, 5, 'the 14-day copy is kept');
  assert.equal(c.fetched_at, synced.fetched_at, 'and keeps its sync time');
  assert.equal(run(['ics', 'connector']).json.stale, false);
  // A brief that read today and found it changed: --from/--to replace exactly those days, even
  // a day it found empty (tomorrow's Gym is gone).
  const r2 = run(['ics', 'connector', 'store', '--from', day, '--to', plus(1), '--json', JSON.stringify({ events: [ev('n1', 'New meeting', day, '16')] })]);
  assert.equal(r2.code, 0, r2.err);
  c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  const names = c.events.map((e) => e.summary);
  assert.ok(names.includes('New meeting'));
  for (const gone of ['Supabase sync', 'Standup', 'Gym']) assert.ok(!names.includes(gone), gone);
  // An empty store with no range changes nothing.
  assert.deepEqual(run(['ics', 'connector', 'store', '--json', '{"events":[]}']).json.replaced, null);
  assert.equal(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).events.length, c.events.length);
  assert.equal(run(['ics', 'connector', 'store', '--from', 'tomorrow', '--json', '{"events":[]}']).code, 1, 'dates only');
  assert.equal(run(['ics', 'connector', 'store', '--from', plus(2), '--to', day, '--json', '{"events":[]}']).code, 1, 'to before from');
});

test('sec ics connector store: a brief can save what it read, or the reauth state', (t) => {
  const { run } = setup(t);
  const day = todayNY();
  const r = run(['ics', 'connector', 'store', '--json', JSON.stringify({ events: [{ uid: 'x', summary: 'Lunch with Ana', start: `${day}T12:00`, end: `${day}T13:00` }] })]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.stored, 1);
  assert.ok(JSON.stringify(run(['ics', 'list', '--from', 'today', '--to', '+1d']).json).includes('Lunch with Ana'));
  assert.equal(run(['ics', 'connector', 'store', '--json', '{"error":"reauth"}']).json.error, 'reauth');
  assert.equal(run(['ics', 'connector']).json.error, 'reauth');
  assert.equal(run(['ics', 'connector', 'store', '--json', 'not json']).code, 1);
  // remote-ics: the command refuses
  const other = setup(t);
  assert.equal(other.run(['init', '--non-interactive', '--set', 'calendar_backend=remote-ics']).code, 0);
  assert.equal(other.run(['ics', 'connector']).code, 1);
});

test('collectEvents: a feed of the same calendar is not shown twice', async (t) => {
  const day = todayNY().replace(/-/g, '');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:other-uid-from-ical', `DTSTART;TZID=America/New_York:${day}T130000`, `DTEND;TZID=America/New_York:${day}T131500`, 'SUMMARY:Standup', 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');
  const srv = http.createServer((q, s) => { s.setHeader('content-type', 'text/calendar'); s.end(ics); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const { run } = setup(t, [`calendar_feeds=http://127.0.0.1:${srv.address().port}/cal.ics`]);
  assert.equal(run(['ics', 'connector', 'sync']).code, 0);
  const list = run(['ics', 'list', '--from', 'today', '--to', '+1d']);
  const all = JSON.stringify(list.json);
  assert.equal((all.match(/Standup/g) || []).length, 1, all);
  assert.ok(all.includes('Supabase sync'));
});

test('connector-cal: settings', () => {
  const d = defaultSettings();
  assert.equal(d.connector_cache_minutes, 15);
  assert.equal(d.calendar_connector, 'claude_ai_Google_Calendar');
  assert.deepEqual(validateSettings(d).filter((e) => /connector/.test(e)), []);
  assert.equal(validateSettings({ ...d, connector_cache_minutes: -1, calendar_connector: 'x y' }).filter((e) => /connector/.test(e)).length, 2);
});
