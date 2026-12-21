// Connector calendar on the dashboard (#64): lib/connector-cal.mjs, `sec ics connector`, the merge
// in collectEvents (POST /api/calendar/connector-sync is tested in dashboard-actions.test.mjs). A fake `claude` answers like
// `claude -p --output-format json`; no network but a local feed server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  toMs, normalizeEvents, parseFetchOutput, fetchArgs, connectorServer, connectorLabel, resetSyncState,
  fetchEnv, readStream, diagnose, errorText, mergeConnector, baseUid, streamKeeper,
} from '../skills/secretary/scripts/lib/connector-cal.mjs';
import { sessionTools, calendarReadTools } from '../skills/secretary/scripts/lib/unattended.mjs';
import { defaultSettings } from '../skills/secretary/scripts/lib/config.mjs';
import { validateSettings } from '../skills/secretary/scripts/lib/wizard.mjs';
import { parseCalendar, occurrences } from '../skills/secretary/scripts/lib/ics.mjs';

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
  // For tests with a local feed server: spawnSync would block this process, and the server with it.
  const runAsync = (args) => new Promise((resolve) => {
    const c = spawn(process.execPath, [SEC, ...args], { env }); let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => { let json = null; try { json = JSON.parse(out); } catch { /* not json */ } resolve({ code, out, err, json }); });
  });
  return { home, run, runAsync, env, fake, calls };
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
  const { run, runAsync } = setup(t, [`calendar_feeds=http://127.0.0.1:${srv.address().port}/cal.ics`]);
  assert.equal(run(['ics', 'connector', 'sync']).code, 0);
  const list = await runAsync(['ics', 'list', '--from', 'today', '--to', '+1d']);
  assert.deepEqual(list.json.warnings, [], 'the feed was read');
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

// #102: a fake `claude -p --output-format stream-json --verbose`. FAKE_STREAM picks what its init
// line says about the connector; "pending-once" is still connecting on the first run only.
const FAKE_STREAM = `#!/usr/bin/env node
const fs = require('fs');
const env = process.env;
fs.appendFileSync(env.FAKE_LOG, JSON.stringify({ argv: process.argv.slice(2), wait: env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, connect: env.MCP_CONNECT_TIMEOUT_MS, nonblocking: env.MCP_CONNECTION_NONBLOCKING }) + '\\n');
const day = env.FAKE_DAY;
let mode = env.FAKE_STREAM;
if (mode === 'pending-once') {
  const f = env.FAKE_LOG + '.n'; const n = fs.existsSync(f) ? +fs.readFileSync(f, 'utf8') : 0; fs.writeFileSync(f, String(n + 1));
  mode = n === 0 ? 'pending' : 'ok';
}
const P = 'mcp__claude_ai_Google_Calendar__';
const all = ['list_calendars', 'list_events', 'get_event', 'create_event'].map((t) => P + t);
const init = { type: 'system', subtype: 'init', apiKeySource: 'none', tools: [], mcp_servers: [{ name: 'claude.ai Google Calendar', status: 'connected' }] };
if (mode === 'ok') init.tools = all;
if (mode === 'pending') init.mcp_servers[0].status = 'pending';
if (mode === 'needs-auth') init.mcp_servers[0].status = 'needs-auth';
if (mode === 'absent') init.mcp_servers = [];
if (mode === 'apikey') { init.mcp_servers = []; init.apiKeySource = 'ANTHROPIC_API_KEY'; }
if (mode === 'missing') init.tools = [P + 'list_calendars', P + 'find_free_time'];
const line = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
line(init);
// FAKE_BIG: that many MB of raw list_events results (stream-json --verbose prints them all).
for (let i = 0; i < 2 * (+env.FAKE_BIG || 0); i++) {
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't' + i, name: P + 'list_events', input: {} }] } });
  line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + i, content: [{ type: 'text', text: 'x'.repeat(512 * 1024) }] }] } });
}
const result = mode === 'ok'
  ? JSON.stringify({ events: [{ uid: 'abc', summary: 'Lunch', start: day + 'T12:00:00-05:00', end: day + 'T13:00:00-05:00' }] })
  : '{"error":"no_tools"}';
line({ type: 'result', subtype: 'success', is_error: false, result, permission_denials: [] });
`;

function streamSetup(t, extra = []) {
  const s = setup(t, extra);
  fs.writeFileSync(s.fake, FAKE_STREAM, { mode: 0o755 });
  return s;
}

test('connector-cal (#102): the sync run uses the same read tools as scheduled runs, streams, and waits for the connector', () => {
  const s = { ...defaultSettings(), timezone: NY, calendar_backend: 'connector' };
  const a = fetchArgs(s, '2026-12-19', '2027-01-03');
  assert.equal(a[a.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(a.includes('--verbose'), 'stream-json needs --verbose with -p');
  assert.ok(!a.includes('--strict-mcp-config') && !a.includes('--mcp-config'), 'claude.ai connectors come from the login, not a config file');
  const allowed = a.slice(a.indexOf('--allowedTools') + 1, a.indexOf('--max-turns'));
  assert.deepEqual(allowed, calendarReadTools(s));
  for (const tool of allowed) assert.ok(sessionTools(s).tools.includes(tool), `${tool} is what scheduled runs allow too`);
  const other = { ...s, calendar_connector: 'my_cal' };
  assert.deepEqual(fetchArgs(other, '2026-12-19', '2027-01-03').filter((x) => x.startsWith('mcp__')), ['list_calendars', 'list_events', 'get_event'].map((t) => `mcp__my_cal__${t}`));
  const e1 = fetchEnv({ PATH: '/bin' });
  assert.equal(e1.MCP_CONNECTION_NONBLOCKING, '0'); assert.equal(e1.MCP_CONNECT_TIMEOUT_MS, '15000'); assert.equal(e1.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, '15000');
  assert.equal(fetchEnv({ MCP_CONNECT_TIMEOUT_MS: '60000' }).MCP_CONNECT_TIMEOUT_MS, '60000', 'a wait the user set wins');
  assert.equal(fetchEnv({ MCP_CONNECTION_NONBLOCKING: 'true' }).MCP_CONNECTION_NONBLOCKING, '0', 'startup always waits for the connector');
  assert.equal(fetchEnv({ MCP_CONNECT_TIMEOUT_MS: '1' }, { attempt: 2 }).MCP_CONNECT_TIMEOUT_MS, '30000', 'the retry waits longer');
});

test('connector-cal (#102): the init line says what is wrong instead of a bare no_tools', () => {
  const s = { ...defaultSettings(), timezone: NY, calendar_backend: 'connector' };
  const P = 'mcp__claude_ai_Google_Calendar__';
  const run = (init, result = '{"error":"no_tools"}', extra = {}) => [JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'none', tools: [], mcp_servers: [], ...init }), ...(extra.lines || []), JSON.stringify({ type: 'result', is_error: false, result, permission_denials: extra.denials || [] })].join('\n');
  const d = (out) => diagnose(s, readStream(out))?.code ?? null;
  const srv = (status, more = {}) => ({ mcp_servers: [{ name: 'claude.ai Google Calendar', status, ...more }] });
  assert.equal(d(run({})), 'not_connected');
  assert.equal(d(run({ apiKeySource: 'ANTHROPIC_API_KEY' })), 'api_key_login');
  assert.equal(d(run(srv('needs-auth'))), 'reauth');
  assert.equal(d(run(srv('disabled'))), 'disabled');
  assert.equal(diagnose(s, readStream(run(srv('failed', { error: 'HTTP 503' })))).detail, 'HTTP 503');
  assert.equal(d(run(srv('pending'))), 'not_ready');
  const missing = diagnose(s, readStream(run({ ...srv('connected'), tools: [`${P}list_calendars`, `${P}search_events`] })));
  assert.deepEqual(missing, { code: 'tool_missing', detail: 'list_calendars, search_events' });
  const ok = { ...srv('connected'), tools: ['list_calendars', 'list_events', 'get_event'].map((t) => P + t) };
  assert.equal(d(run(ok)), null, 'everything was there');
  assert.equal(d(run(ok, '{"error":"no_tools"}', { denials: [{ tool_name: `${P}list_events`, tool_use_id: 'x', tool_input: {} }] })), 'denied');
  const toolErr = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'Authorization required: reconnect Google Calendar' }] }] } });
  assert.equal(d(run(ok, '{"error":"connector_error"}', { lines: [toolErr] })), 'reauth');
  assert.equal(diagnose(s, readStream('{"type":"result","result":"x"}')), null, 'no init line: an older Claude Code, trust the answer');
  // The model's own error detail is kept, cleaned, and every code has its own words.
  assert.deepEqual(parseFetchOutput(run(ok, '{"error":"connector_error","detail":"rate\\u0007 limited"}')), { error: 'connector_error', detail: 'rate  limited' }, 'control characters become spaces');
  assert.equal(parseFetchOutput(JSON.stringify({ type: 'system', subtype: 'init' })).error, 'no_json', 'a run that never answered');
  for (const code of ['not_connected', 'api_key_login', 'disabled', 'connector_failed', 'not_ready', 'tool_missing', 'denied', 'no_tools', 'reauth']) {
    assert.doesNotMatch(errorText(s, code, 'x'), /\(no_tools\)|\(not_/, code);
  }
  assert.match(errorText(s, 'api_key_login', 'ANTHROPIC_API_KEY'), /claude\.ai login/);
  assert.match(errorText(s, 'not_connected'), /claude\.ai\/customize\/connectors/);
});

test('sec ics connector sync (#102): a connector still connecting gets one longer retry', (t) => {
  const { run, calls } = streamSetup(t);
  const r = run(['ics', 'connector', 'sync'], { FAKE_STREAM: 'pending-once' });
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(r.json.ok, true); assert.equal(r.json.attempts, 2); assert.equal(r.json.stored, 1);
  const c = calls();
  assert.equal(c.length, 2);
  assert.deepEqual([c[0].connect, c[0].wait, c[0].nonblocking], ['15000', '15000', '0']);
  assert.deepEqual([c[1].connect, c[1].wait], ['30000', '30000']);
  assert.ok(c[0].argv.includes('stream-json'));
});

test('sec ics connector sync (#102): the error names the real cause and the status keeps it', (t) => {
  const { run, calls } = streamSetup(t);
  const cases = [
    ['apikey', 'api_key_login', /API key/, 1],
    ['absent', 'not_connected', /customize\/connectors/, 2],
    ['needs-auth', 'reauth', /run \/mcp/, 1],
    ['missing', 'tool_missing', /no list_events tool \(it has list_calendars, find_free_time\)/, 1],
  ];
  let seen = 0;
  for (const [mode, code, text, runs] of cases) {
    const r = run(['ics', 'connector', 'sync'], { FAKE_STREAM: mode });
    assert.equal(r.code, 1, mode);
    assert.equal(r.json.error, code, mode);
    assert.match(r.json.message, text, mode);
    assert.equal(calls().length - seen, runs, `${mode}: runs`); seen = calls().length;
    const st = run(['ics', 'connector']).json;
    assert.equal(st.error, code); assert.match(st.error_text, text, `${mode}: status text`);
  }
});

test('connector-cal (#102): mergeConnector keeps one copy of an edited event, the fresher one', () => {
  const day = '2026-12-21';
  const at = (h, m = 0) => toMs(`${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`, NY);
  const ev = (summary, h, m, more = {}) => ({ summary, start: at(h, m), end: at(h, m) + 3600000, ...more });
  const FEED = 'https://calendar.google.com/…/basic.ics';
  const T1 = 1000; const T2 = 2000; const T3 = 3000;
  const feed = [
    ev('Lunch', 12, 0, { uid: 'abc@google.com', source: FEED }),
    ev('Work block', 14, 0, { uid: 'def@google.com', source: FEED }),
    ev('Standup', 9, 0, { uid: 'std@google.com', source: FEED }),
  ];
  const conn = (list, when) => list.map((e) => ({ ...e, source: 'connector:Work', at: when, recurring: false }));
  const stale = conn([
    ev('Lunch', 12, 30, { uid: 'abc' }), ev('Work block', 13, 0, { uid: 'def' }), ev('Standup', 9, 0, { uid: 'std' }),
    ev('Dentist', 16, 0, { uid: 'zzz' }),
  ], T1);
  const fresh = (src) => (src === FEED ? T2 : null);
  const names = (list) => list.map((e) => `${e.summary}@${new Date(e.start).toISOString().slice(11, 16)}`).sort();
  // The case in #102: Lunch moved 12:30 → 12:00 and the work block 13:00 → 14:00; the feed is newer.
  let m = mergeConnector(feed, stale, { tz: NY, sourceAt: fresh });
  assert.deepEqual(names(m), ['Dentist@21:00', 'Lunch@17:00', 'Standup@14:00', 'Work block@19:00']);
  assert.ok(m.every((e) => !('at' in e)), 'helper fields are dropped');
  // A connector copy read after the feed wins instead.
  m = mergeConnector(feed, conn([ev('Lunch', 12, 15, { uid: 'abc' })], T3), { tz: NY, sourceAt: fresh });
  assert.deepEqual(names(m).filter((n) => n.startsWith('Lunch')), ['Lunch@17:15']);
  // No ids from the connector: same title on the same day at another time, from a feed of the
  // same calendar (Standup is in both) that is newer: the stale copy goes.
  const noIds = conn([ev('Lunch', 12, 30), ev('Standup', 9, 0)], T1);
  assert.deepEqual(names(mergeConnector(feed, noIds, { tz: NY, sourceAt: fresh })).filter((n) => n.startsWith('Lunch')), ['Lunch@17:00']);
  // ...but not from a connector calendar that shares nothing with the feed, ...
  const personal = [ev('Lunch', 12, 30)].map((e) => ({ ...e, source: 'connector:Personal', at: T1 }));
  assert.equal(names(mergeConnector(feed, personal, { tz: NY, sourceAt: fresh })).filter((n) => n.startsWith('Lunch')).length, 2);
  // ...not when the cache is the newer one, ...
  assert.equal(names(mergeConnector(feed, conn([ev('Lunch', 12, 30), ev('Standup', 9, 0)], T3), { tz: NY, sourceAt: fresh })).filter((n) => n.startsWith('Lunch')).length, 2);
  // ...and not when the cache knows the feed's event by id (two different lunches).
  const two = conn([ev('Lunch', 12, 30, { uid: 'other' }), ev('Lunch', 12, 0, { uid: 'abc' }), ev('Standup', 9, 0, { uid: 'std' })], T1);
  assert.equal(names(mergeConnector(feed, two, { tz: NY, sourceAt: fresh })).filter((n) => n.startsWith('Lunch')).length, 2);
  // Unknown times keep the old behavior: the feed's copy is shown, the cache adds only new events.
  m = mergeConnector(feed, stale, { tz: NY });
  assert.deepEqual(names(m), ['Dentist@21:00', 'Lunch@17:00', 'Standup@14:00', 'Work block@19:00']);
  // A series: an occurrence matches only on its own day.
  const next = '2026-12-22';
  const at2 = (h, mm = 0) => toMs(`${next}T${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`, NY);
  const series = [
    { summary: 'Sync', uid: 'rec@google.com', start: at(10), end: at(10) + 1800000, recurring: true, source: FEED },
    { summary: 'Sync', uid: 'rec@google.com', start: at2(10), end: at2(10) + 1800000, recurring: true, source: FEED },
  ];
  const cached = conn([
    { summary: 'Sync', uid: 'rec_20261221T150000Z', start: at(10, 30), end: at(10, 30) + 1800000 },
    { summary: 'Sync', uid: 'rec_20261222T150000Z', start: at2(10), end: at2(10) + 1800000 },
    { summary: 'Sync', uid: 'rec_20261223T150000Z', start: at2(10) + 86400000, end: at2(10) + 86400000 + 1800000 },
  ], T1);
  assert.equal(mergeConnector(series, cached, { tz: NY, sourceAt: fresh }).length, 3, 'two from the feed, plus the 23rd the feed window lacks');
  assert.equal(baseUid('ABC@google.com'), 'abc'); assert.equal(baseUid('abc_20261221T170000Z'), 'abc'); assert.equal(baseUid(''), '');
});

test('connector-cal (#102): a series occurrence moved to another day shows once', () => {
  // A weekly Thursday 12:00 series; the 24 Dec occurrence moved to Friday 25 Dec (RECURRENCE-ID).
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:abc@google.com', 'DTSTART;TZID=America/New_York:20261217T120000', 'DTEND;TZID=America/New_York:20261217T130000', 'RRULE:FREQ=WEEKLY;COUNT=4', 'SUMMARY:Weekly', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:abc@google.com', 'RECURRENCE-ID;TZID=America/New_York:20261224T120000', 'DTSTART;TZID=America/New_York:20261225T120000', 'DTEND;TZID=America/New_York:20261225T130000', 'SUMMARY:Weekly', 'END:VEVENT',
    'END:VCALENDAR', ''].join('\r\n');
  const FEED = 'https://calendar.google.com/…/basic.ics';
  const from = toMs('2026-12-20', NY); const to = toMs('2027-01-05', NY);
  const feed = occurrences(parseCalendar(ics), from, to, NY, { source: FEED }).events;
  const days = (list) => list.filter((e) => e.summary === 'Weekly').map((e) => new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(e.start)).sort();
  assert.deepEqual(days(feed), ['2026-12-25', '2026-12-31']);
  const inst = (d, startDay, at) => ({ uid: `abc_${d}T170000Z`, summary: 'Weekly', start: toMs(`${startDay}T12:00`, NY), end: toMs(`${startDay}T13:00`, NY), source: 'connector:Work', at, recurring: false });
  // The cache from before the move: Thursday 24 Dec; the feed is newer and has it on Friday.
  const stale = [inst('20261224', '2026-12-24', 1000), inst('20261231', '2026-12-31', 1000)];
  const fresh = (src) => (src === FEED ? 2000 : null);
  assert.deepEqual(days(mergeConnector(feed, stale, { tz: NY, sourceAt: fresh })), ['2026-12-25', '2026-12-31'], 'the stale Thursday copy goes');
  assert.deepEqual(days(mergeConnector(feed, stale, { tz: NY })), ['2026-12-25', '2026-12-31'], 'unknown times: the feed copy, once');
  // The other way round: the cache saw the move first (Friday), the feed still has Thursday.
  const oldIcs = ics.replace(/BEGIN:VEVENT\r\nUID:abc@google.com\r\nRECURRENCE-ID[\s\S]*?END:VEVENT\r\n/, '');
  const oldFeed = occurrences(parseCalendar(oldIcs), from, to, NY, { source: FEED }).events;
  assert.deepEqual(days(oldFeed), ['2026-12-24', '2026-12-31']);
  const moved = [inst('20261224', '2026-12-25', 3000), inst('20261231', '2026-12-31', 3000)];
  assert.deepEqual(days(mergeConnector(oldFeed, moved, { tz: NY, sourceAt: fresh })), ['2026-12-25', '2026-12-31'], 'the newer cache copy wins, on Friday');
  // Two occurrences of a series on one day stay two: the original start tells them apart.
  const twice = [
    { uid: 'tw@google.com', summary: 'Pills', start: toMs('2026-12-21T08:00', NY), end: toMs('2026-12-21T08:05', NY), recurring: true, originalStart: toMs('2026-12-21T08:00', NY), source: FEED },
    { uid: 'tw@google.com', summary: 'Pills', start: toMs('2026-12-21T20:00', NY), end: toMs('2026-12-21T20:05', NY), recurring: true, originalStart: toMs('2026-12-21T20:00', NY), source: FEED },
  ];
  const pills = [{ uid: 'tw_20261221T130000Z', summary: 'Pills', start: toMs('2026-12-21T08:00', NY), end: toMs('2026-12-21T08:05', NY), source: 'connector:Work', at: 3000 }];
  const merged = mergeConnector(twice, pills, { tz: NY, sourceAt: fresh }).filter((e) => e.summary === 'Pills');
  assert.equal(merged.length, 2, 'the evening one is not replaced by the morning copy');
});

test('sec ics connector sync (#102): more than 4 MB of tool output before the result does not lose the answer', (t) => {
  const { run } = streamSetup(t);
  const r = run(['ics', 'connector', 'sync'], { FAKE_STREAM: 'ok', FAKE_BIG: '6' });
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(r.json.ok, true); assert.equal(r.json.stored, 1);
  // The keeper itself, fed in odd-sized pieces: init, result and an error tool result stay; a
  // raw tool result and an over-long line go.
  const lines = [
    { type: 'system', subtype: 'init', tools: [] },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'y'.repeat(1000) }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'Authorization required' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'z'.repeat(9 * 1024 * 1024) }] } },
    { type: 'result', is_error: false, result: '{"events":[]}' },
  ].map((o) => JSON.stringify(o)).join('\n');
  const k = streamKeeper();
  for (let i = 0; i < lines.length; i += 65521) k.push(lines.slice(i, i + 65521));
  const st = readStream(k.end());
  assert.ok(st.init && st.result, 'init and result kept');
  assert.deepEqual(st.toolErrors, ['Authorization required']);
  assert.deepEqual(parseFetchOutput(k.end()), { events: [] });
  const plain = streamKeeper(); plain.push('{"type":"result","result":"{\\"events\\":[]}"}');
  assert.deepEqual(parseFetchOutput(plain.end()), { events: [] }, 'one json object with no newline');
});

test('collectEvents (#102): a moved event shows once, at its new time from the newer feed', async (t) => {
  const d = todayNY(); const day = d.replace(/-/g, '');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:lunch1@google.com', `DTSTART;TZID=America/New_York:${day}T120000`, `DTEND;TZID=America/New_York:${day}T130000`, 'SUMMARY:Lunch', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:work1@google.com', `DTSTART;TZID=America/New_York:${day}T140000`, `DTEND;TZID=America/New_York:${day}T150000`, 'SUMMARY:Work block', 'END:VEVENT',
    'END:VCALENDAR', ''].join('\r\n');
  const srv = http.createServer((q, s) => { s.setHeader('content-type', 'text/calendar'); s.end(ics); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const { run, runAsync } = setup(t, [`calendar_feeds=http://127.0.0.1:${srv.address().port}/cal.ics`]);
  // The connector cache from before the edit: Lunch at 12:30, the work block at 13:00, plus an
  // event only the connector has.
  const stale = { events: [
    { uid: 'lunch1', summary: 'Lunch', start: `${d}T12:30`, end: `${d}T13:30` },
    { uid: 'work1', summary: 'Work block', start: `${d}T13:00`, end: `${d}T14:00` },
    { uid: 'only1', summary: 'Call with Sam', start: `${d}T16:00`, end: `${d}T16:30` },
  ] };
  assert.equal(run(['ics', 'connector', 'store', '--json', JSON.stringify(stale)]).code, 0);
  await new Promise((r) => setTimeout(r, 20)); // the feed is fetched after the cache was filled
  const list = await runAsync(['ics', 'list', '--from', 'today', '--to', '+1d']);
  assert.equal(list.code, 0, list.err);
  assert.deepEqual(list.json.warnings, [], 'the feed was read');
  const all = JSON.stringify(list.json);
  assert.equal((all.match(/"Lunch"/g) || []).length, 1, all);
  assert.ok(all.includes(`"start":"${d}T12:00"`) && all.includes(`"start":"${d}T14:00"`), 'the new times');
  assert.equal((all.match(/"Work block"/g) || []).length, 1, all);
  assert.ok(all.includes('Call with Sam'), 'unrelated events stay');
});
