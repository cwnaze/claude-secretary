// #73: after an early Finish, start the next block now or take free time until it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addEvent, parseCalendar, occurrences } from '../skills/secretary/scripts/lib/ics.mjs';
import { zonedToUtc, formatLocal } from '../skills/secretary/scripts/lib/tz.mjs';
import { loadConfig, GateError } from '../skills/secretary/scripts/lib/config.mjs';
import { reflow, isBreak, ReflowError } from '../skills/secretary/scripts/lib/reflow.mjs';
import { classifyBash } from '../skills/secretary/scripts/lib/guard.mjs';
import { createServer, listen } from '../skills/secretary/scripts/lib/server.mjs';
import { recordTime } from '../skills/secretary/scripts/lib/timelog.mjs';
import { homeData } from '../skills/secretary/scripts/lib/dashboard.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const NY = 'America/New_York';
const T = (h, m = 0) => zonedToUtc(2026, 11, 10, h, m, 0, NY);
const NOW = T(13, 40);

function calendar(blocks, foreign = []) {
  let text = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nEND:VCALENDAR\r\n';
  for (const [uid, summary, a, b] of blocks) text = addEvent(text, { uid, summary, startMs: a, endMs: b });
  const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, '');
  for (const [uid, summary, a, b] of foreign) text = text.replace('END:VCALENDAR', ['BEGIN:VEVENT', `UID:${uid}`, `DTSTART:${stamp(a)}`, `DTEND:${stamp(b)}`, `SUMMARY:${summary}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'));
  return text;
}

function setup(t, sets = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-reflow-'));
  const env = { HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: path.join(home, '.claude-secretary.json') };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const ics = path.join(home, 'cal.ics');
  const run = (...args) => spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env }, encoding: 'utf8' });
  const r = run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${ics}`, ...sets.flatMap((x) => ['--set', x]));
  assert.equal(r.status, 0, r.stderr);
  const spans = () => {
    const { events } = occurrences(parseCalendar(fs.readFileSync(ics, 'utf8')), T(0), T(23, 59), NY);
    return Object.fromEntries(events.map((e) => [e.uid, `${formatLocal(e.start, NY).slice(11)}-${formatLocal(e.end, NY).slice(11)}`]));
  };
  return { home, ics, run, spans, log: () => fs.readFileSync(path.join(home, 'V', 'Secretary', 'Log.md'), 'utf8') };
}

test('reflow: breaks and meals are not the next task', () => {
  for (const t of ['Lunch', 'Lunch with Sam', 'Coffee break', 'Dinner', 'Breakfast', 'BREAK']) assert.ok(isBreak(t), t);
  for (const t of ['Breakpoint debugging', 'Project', 'Lunchbox redesign', '']) assert.ok(!isBreak(t), t);
});

test('reflow: pull keeps the next block\'s end, trims the finished one, gate and log (#73)', async (t) => {
  const { ics, spans, log } = setup(t);
  fs.writeFileSync(ics, calendar([['f1', 'Essay', T(13), T(15)], ['lunch', 'Lunch', T(12), T(13)], ['n1', 'Project', T(15, 30), T(17)]]));
  const cfg = loadConfig();
  const dry = await reflow(cfg, { uid: 'f1', choice: 'pull', dryRun: true, now: NOW });
  assert.equal(dry.next.uid, 'n1');
  assert.deepEqual(dry.changes.map((c) => [c.uid, c.to.start.slice(11), c.to.end.slice(11)]), [['f1', '13:00', '13:40'], ['n1', '13:40', '17:00']]);
  assert.equal(spans().n1, '15:30-17:00', 'dry run writes nothing');
  await assert.rejects(reflow(cfg, { uid: 'f1', choice: 'pull', now: NOW }), (e) => e instanceof GateError && e.code === 'needs_confirmation');
  await assert.rejects(reflow(cfg, { uid: 'f1', choice: 'pull', nextUid: 'other', confirmed: true, now: NOW }), (e) => e instanceof ReflowError && e.code === 'changed');
  const r = await reflow(cfg, { uid: 'f1', choice: 'pull', nextUid: 'n1', confirmed: true, now: NOW + 25000 });
  assert.ok(r.backup);
  assert.deepEqual(spans(), { lunch: '12:00-13:00', f1: '13:00-13:40', n1: '13:40-17:00' });
  assert.match(log(), /calendar_reflow \| Essay \| finished early at 13:40, started "Project" at 13:40/);
});

test('reflow: free time trims only the finished block; keep_length moves the chain; same task merges (#73)', async (t) => {
  const { ics, spans, run } = setup(t, ['permission_manage_calendar=auto', 'time_pull_next=keep_length']);
  fs.writeFileSync(ics, calendar([['f1', 'Essay', T(13), T(15)], ['n1', 'Project', T(15, 30), T(17)], ['r1', 'Review', T(17), T(17, 30)], ['g1', 'Gym', T(18), T(19)]]));
  const free = await reflow(loadConfig(), { uid: 'f1', choice: 'free', now: NOW });
  assert.equal(free.free_until, '2026-11-10T15:30');
  assert.deepEqual(spans(), { f1: '13:00-13:40', n1: '15:30-17:00', r1: '17:00-17:30', g1: '18:00-19:00' });

  fs.writeFileSync(ics, calendar([['f1', 'Essay', T(13), T(15)], ['n1', 'Project', T(15, 30), T(17)], ['r1', 'Review', T(17), T(17, 30)], ['g1', 'Gym', T(18), T(19)]]));
  await reflow(loadConfig(), { uid: 'f1', choice: 'pull', now: NOW });
  assert.deepEqual(spans(), { f1: '13:00-13:40', n1: '13:40-15:10', r1: '15:10-15:40', g1: '18:00-19:00' });

  assert.equal(run('init', '--non-interactive', '--set', 'time_pull_next=keep_end').status, 0);
  fs.writeFileSync(ics, calendar([['f1', 'Essay', T(13), T(15)], ['n1', 'Essay', T(15, 30), T(16, 30)]]));
  // Started and finished on the dashboard first, as Finish → Pull next does.
  recordTime(loadConfig(), { action: 'start', summary: 'Essay', uid: 'f1', block: '2026-11-10T13:00', at: T(13) });
  recordTime(loadConfig(), { action: 'finish', uid: 'f1', summary: 'Essay', block: '2026-11-10T13:00', at: NOW });
  const m = await reflow(loadConfig(), { uid: 'f1', choice: 'pull', now: NOW });
  assert.deepEqual(m.merged.map((x) => [x.kept, x.removed]), [['n1', ['f1']]], 'the pulled-in block survives');
  assert.deepEqual(spans(), { n1: '13:00-16:30' });
  // Today matches time-log rows to a block by UID and start (sameBlock in web/lib/day.ts): the
  // finished block's Finish row must not match the merged block, so Start is still offered on it.
  const home = await homeData(loadConfig(), { now: NOW + 60000 });
  const merged = home.events.find((e) => e.summary === 'Essay');
  assert.equal(merged.uid, 'n1'); assert.equal(merged.start, '2026-11-10T13:00');
  const sameBlock = (e, x) => (e.uid ? x.uid === e.uid : x.summary === e.summary) && (!x.block || x.block === e.start);
  assert.ok(home.timelog.done.some((d) => d.uid === 'f1'), 'the finished session is still logged');
  assert.ok(![...home.timelog.done, ...home.timelog.open].some((x) => sameBlock(merged, x)), 'merged block is not shown as done');
  assert.equal(run('init', '--non-interactive', '--set', 'time_pull_next=banana').status, 1);
});

test('reflow: what can\'t be moved from here says why (#73)', async (t) => {
  const { ics, run } = setup(t, ['permission_manage_calendar=auto']);
  const cfg = () => loadConfig();
  const code = async (args) => { try { await reflow(cfg(), { now: NOW, ...args }); return 'ok'; } catch (e) { return e.code; } };
  fs.writeFileSync(ics, calendar([['f1', 'Essay', T(13), T(15)], ['b', 'Coffee break', T(15), T(15, 15)], ['n1', 'Project', T(15, 30), T(17)]], [['x1', 'Class', T(18), T(19)]]));
  assert.equal(await code({ uid: 'f1', choice: 'pull' }), 'in_the_way', 'a break sits between now and the next task');
  assert.equal((await reflow(cfg(), { uid: 'f1', choice: 'free', dryRun: true, now: NOW })).free_until, '2026-11-10T15:00');
  assert.equal(await code({ uid: 'x1', choice: 'free' }), 'not_ours');
  assert.equal(await code({ uid: 'f1', choice: 'free', now: T(15, 30) }), 'not_early');
  fs.writeFileSync(ics, calendar([['f1', 'Essay', T(13), T(15)]], [['x1', 'Class', T(15, 30), T(16)]]));
  assert.equal(await code({ uid: 'f1', choice: 'pull' }), 'next_locked');
  assert.equal(await code({ uid: 'f1', choice: 'free' }), 'ok');
  fs.writeFileSync(ics, calendar([['f1', 'Essay', T(13), T(15)]]));
  assert.equal(await code({ uid: 'f1', choice: 'pull' }), 'no_next');
  assert.equal(run('init', '--non-interactive', '--set', 'calendar_backend=connector').status, 0);
  assert.equal(await code({ uid: 'f1', choice: 'pull' }), 'connector');
});

test('reflow: CLI usage, guard and the dashboard endpoint (#73)', async (t) => {
  const { ics, run } = setup(t, ['permission_manage_calendar=off']);
  fs.writeFileSync(ics, calendar([['f1', 'Essay', T(13), T(15)], ['n1', 'Project', T(15, 30), T(17)]]));
  assert.equal(run('time', 'reflow', 'f1').status, 1, 'needs pull or free');
  assert.deepEqual(classifyBash('sec time reflow f1 pull --confirmed').map((h) => [h.action, h.confirmed]), [['manage_calendar', true]]);
  assert.deepEqual(classifyBash('sec time reflow f1 pull --dry-run'), []);
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig: () => loadConfig(), clock: () => NOW });
  const port = await listen(server, 0);
  t.after(() => server.close());
  const post = async (body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/time/reflow`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  assert.equal((await post({ uid: 'f1', choice: 'later' })).status, 400);
  assert.equal((await post({ uid: 'f1', choice: 'free', extra: 1 })).status, 400);
  assert.equal((await post({ uid: 'f1', choice: 'free' })).status, 403, 'off');
  assert.equal(run('init', '--non-interactive', '--set', 'permission_manage_calendar=ask').status, 0);
  assert.equal((await post({ uid: 'nope', choice: 'free', confirmed: true })).status, 404);
  assert.equal((await post({ uid: 'f1', choice: 'free' })).status, 428, 'ask needs the confirm step');
  // The confirm step shows the server's plan, and the yes is pinned to its minute (#73 review).
  const pv = await post({ uid: 'f1', choice: 'pull', next_uid: 'n1', dry_run: true });
  assert.equal(pv.status, 200);
  assert.equal(pv.json.at, '2026-11-10T13:40');
  assert.deepEqual(pv.json.changes.map((c) => c.to.start.slice(11)), ['13:00', '13:40']);
  assert.equal(fs.readFileSync(ics, 'utf8').includes('DTEND:20261110T200000Z'), true, 'dry run writes nothing');
  const stale = await post({ uid: 'f1', choice: 'pull', next_uid: 'n1', at: '2026-11-10T13:30', confirmed: true });
  assert.deepEqual([stale.status, stale.json.error], [409, 'stale']);
  assert.equal((await post({ uid: 'f1', choice: 'pull', at: '13:40', confirmed: true })).status, 400);
  const ok = await post({ uid: 'f1', choice: 'pull', next_uid: 'n1', at: pv.json.at, confirmed: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.backup, undefined, 'no file paths go back to the page');
  assert.equal(ok.json.next.summary, 'Project');
});
