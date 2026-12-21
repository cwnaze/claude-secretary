// #101: the calendar is the plan. The planner returns a change set (events to add, flexible
// blocks to move or trim) and only what it can't fix; `sec day apply` writes it to remote-ics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planFromEvents, isTravel } from '../skills/secretary/scripts/lib/dayplan.mjs';
import { zonedToUtc, formatLocal } from '../skills/secretary/scripts/lib/tz.mjs';
import { defaultSettings, loadConfig } from '../skills/secretary/scripts/lib/config.mjs';
import { parseCalendar, occurrences } from '../skills/secretary/scripts/lib/ics.mjs';
import { classifyBash } from '../skills/secretary/scripts/lib/guard.mjs';
import { DENIED_SEC } from '../skills/secretary/scripts/lib/chat.mjs';
import { createServer, listen } from '../skills/secretary/scripts/lib/server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const NY = 'America/New_York';
const T = (h, m = 0, d = 21) => zonedToUtc(2026, 12, d, h, m, 0, NY);
const hm = (ms) => formatLocal(ms, NY).slice(11);
const cfgOf = (over = {}) => ({ settings: { ...defaultSettings(), timezone: NY, time_tracking: false, day_planning: 'on', ...over } });
const said = (p) => p.changes.map((c) => (c.op === 'add' ? `add ${c.kind} ${c.title} ${hm(c.start)}-${hm(c.end)}` : `${c.what} ${c.title} ${hm(c.from.start)}-${hm(c.from.end)} -> ${hm(c.to.start)}-${hm(c.to.end)}`));
// Apply a change set to in-memory events, as the calendar would after the writes.
const applied = (events, p) => [
  ...events.map((e) => { const c = p.changes.find((x) => x.op === 'update' && x.uid === e.uid); return c ? { ...e, start: c.to.start, end: c.to.end } : e; }),
  ...p.changes.filter((c) => c.op === 'add').map((c, i) => ({ uid: `new-${i}`, summary: c.title, start: c.start, end: c.end, source: events[0].source, ours: true })),
];

// The issue's Dec 21 day: a connector (Google) calendar, Lunch and Dinner series, a haircut at an address.
// The work blocks are the secretary's (their description starts "Planned by the secretary").
const CON = 'connector:Google';
const dec21 = () => [
  { uid: 'w1', summary: 'Nori: ROS security analysis', start: T(10), end: T(12, 30), source: CON, ours: true },
  { uid: 'lunch', summary: 'Lunch', start: T(12, 30), end: T(13), source: CON },
  { uid: 'cut', summary: 'Mid-Length Cut', start: T(13), end: T(13, 44), location: "Floyd's 99 Barbershop, 1 Main St", source: CON },
  { uid: 'w2', summary: 'Nori: ROS security analysis', start: T(13), end: T(17, 30), source: CON, ours: true },
  { uid: 'dinner', summary: 'Dinner', start: T(17, 30), end: T(18, 30), source: CON },
  { uid: 'w3', summary: 'Nori: write-up', start: T(18, 30), end: T(19, 30), source: CON, ours: true },
];
const dec21Cfg = () => cfgOf({ calendar_backend: 'connector', day_routines: ['Lunch 30-45 12:00-12:30', 'Dinner 45 17:30-18:30'], day_travel_min: 15 });

test('day plan (#101): the Dec 21 day resolves on the calendar, nothing left to report', () => {
  const p = planFromEvents(dec21Cfg(), '2026-12-21', dec21());
  assert.deepEqual(p.conflicts, [], 'no conflicts: every one of them resolves on the calendar');
  assert.deepEqual(said(p), [
    'shortened Nori: ROS security analysis 10:00-12:30 -> 10:00-12:00',
    'moved Lunch 12:30-13:00 -> 12:00-12:30',
    'add travel Travel to Mid-Length Cut 12:45-13:00',
    'add travel Travel from Mid-Length Cut 13:44-13:59',
    'shortened Nori: ROS security analysis 13:00-17:30 -> 14:00-17:30',
  ]);
  // Lunch and Dinner are the calendar's own events, not new ones; the haircut keeps its time.
  assert.ok(!p.changes.some((c) => c.op === 'add' && c.kind === 'routine'), 'no second Lunch or Dinner');
  const lunch = p.items.find((x) => x.uid === 'lunch');
  assert.equal(lunch.routine, 'Lunch');
  assert.equal(p.items.find((x) => x.uid === 'dinner').routine, 'Dinner');
  assert.ok(!p.changes.some((c) => c.uid === 'cut'), 'an appointment with a location is fixed');
  assert.match(p.changes.find((c) => c.uid === 'w2').reason, /Mid-Length Cut/);
  // Once the calendar holds the plan, planning again changes nothing (no duplicate travel or meals).
  const again = planFromEvents(dec21Cfg(), '2026-12-21', applied(dec21(), p));
  assert.deepEqual(again.changes, []);
  assert.deepEqual(again.conflicts, []);
});

test('day plan (#101): a meal already on the calendar is its routine', () => {
  // Bug 2: Dinner 17:30-18:30 sits exactly in the Dinner window; it isn't "in the way" of Dinner.
  const cfg = cfgOf({ day_routines: ['Dinner 45 17:30-18:30'], day_travel_min: 0 });
  const feed = (summary, a, b) => ({ uid: summary, summary, start: a, end: b, source: 'https://feed#abc123', recurring: true });
  let p = planFromEvents(cfg, '2026-12-21', [feed('Dinner', T(17, 30), T(18, 30))]);
  assert.deepEqual(p.conflicts, []);
  assert.deepEqual(p.changes, []);
  // A meal by dial_break_words inside the window counts too, in any language.
  p = planFromEvents(cfgOf({ day_routines: ['Dinner 45 17:30-18:30'], day_travel_min: 0, dial_break_words: ['abendessen'] }), '2026-12-21', [feed('Abendessen mit Oma', T(17, 30), T(18, 30))]);
  assert.deepEqual([p.conflicts, p.changes], [[], []]);
  // Outside the window, a break word alone doesn't match: Dinner is planned as usual.
  p = planFromEvents(cfgOf({ day_routines: ['Dinner 45 17:30-18:30'], day_travel_min: 0 }), '2026-12-21', [feed('Snack', T(15), T(15, 15))]);
  assert.deepEqual(said(p), ['add routine Dinner 17:30-18:15']);
});

test('day plan (#101): no travel buffer for travel, and none twice', () => {
  // Bug 3: an event that is the trip gets no "Travel to Travel to …".
  assert.ok(isTravel("Travel to Floyd's 99 Barbershop") && isTravel('Commute') && isTravel('Drive home'));
  assert.ok(!isTravel('Driver training') && !isTravel('Walkthrough with Sam'));
  const cfg = cfgOf({ day_routines: [], day_travel_min: 15 });
  const p = planFromEvents(cfg, '2026-12-21', [
    { uid: 't', summary: "Travel to Floyd's 99 Barbershop", start: T(12, 45), end: T(13), location: '1 Main St', source: 'main', ours: true },
    { uid: 'c', summary: 'Haircut', start: T(13), end: T(13, 45), location: '1 Main St', source: 'main', ours: true },
  ]);
  assert.ok(!p.items.some((x) => /Travel to Travel/.test(x.title)));
  assert.deepEqual(said(p), ['add travel Travel from Haircut 13:45-14:00'], 'the trip there is on the calendar already');
  assert.equal(p.items.find((x) => x.uid === 't').kind, 'travel');
});

test('day plan (#101): flexible blocks give way, fixed ones are reported with one suggestion', () => {
  const cfg = cfgOf({ day_routines: [], day_travel_min: 15 });
  const mine = (uid, summary, a, b, more = {}) => ({ uid, summary, start: a, end: b, source: 'main', ours: true, ...more });
  // Bug 4: the secretary's own work block right after an appointment is trimmed, not a conflict.
  let p = planFromEvents(cfg, '2026-12-21', [mine('a', 'Dentist', T(9), T(10), { location: 'Clinic' }), mine('w', 'Focus: thesis', T(10), T(12))]);
  assert.deepEqual(p.conflicts, []);
  assert.deepEqual(said(p), ['add travel Travel to Dentist 08:45-09:00', 'add travel Travel from Dentist 10:00-10:15', 'shortened Focus: thesis 10:00-12:00 -> 10:15-12:00']);
  // A block with other people, a repeating one, or one made elsewhere (remote-ics) is fixed: a conflict with one fix.
  for (const fixed of [mine('w', 'Design review', T(10), T(12), { others: 3 }), mine('w', 'Standup', T(10), T(12), { recurring: true }), mine('w', 'Imported', T(10), T(12), { ours: false })]) {
    p = planFromEvents(cfg, '2026-12-21', [mine('a', 'Dentist', T(9), T(10), { location: 'Clinic' }), fixed]);
    assert.equal(p.conflicts.length, 1, fixed.summary);
    assert.equal(p.conflicts[0].item, 'Travel from Dentist');
    assert.match(p.conflicts[0].suggestion, new RegExp(`Start "${fixed.summary}" at 10:15 or later`));
    assert.ok(!p.changes.some((c) => c.op === 'update'));
  }
  // A block with less than 15 min left isn't deleted: it's reported with a place to move it.
  p = planFromEvents(cfg, '2026-12-21', [mine('a', 'Dentist', T(9), T(10), { location: 'Clinic' }), mine('w', 'Email', T(10), T(10, 20))]);
  assert.equal(p.conflicts[0].item, 'Email');
  assert.match(p.conflicts[0].suggestion, /^Move "Email" at \d\d:\d\d–\d\d:\d\d instead$/);
  // A routine with no free time in its window takes a work block's time, and the block is trimmed.
  p = planFromEvents(cfgOf({ day_routines: ['Lunch 30 12:00-13:00'], day_travel_min: 0 }), '2026-12-21', [mine('w', 'Deep work', T(9), T(13))]);
  // The block is split around it: its longest part stays, the rest is added, nothing is lost (review).
  assert.deepEqual(said(p), ['shortened Deep work 09:00-13:00 -> 09:00-12:00', 'add routine Lunch 12:00-12:30', 'add block Deep work 12:30-13:00']);
  assert.equal(p.changes.find((c) => c.kind === 'block').split_from, 'w');
  assert.match(p.changes.find((c) => c.op === 'update').reason, /the rest of the block is added at 12:30–13:00/);
  // A fixed appointment in the middle of a focus block splits it (review: "Focus: thesis" around a dentist visit).
  p = planFromEvents(cfg, '2026-12-21', [mine('f', 'Focus: thesis', T(9), T(17)), mine('d', 'Dentist', T(12), T(13), { location: 'Clinic' })]);
  assert.deepEqual(p.conflicts, []);
  assert.deepEqual(said(p).sort(), ['add block Focus: thesis 09:00-11:45', 'add travel Travel from Dentist 13:00-13:15', 'add travel Travel to Dentist 11:45-12:00', 'shortened Focus: thesis 09:00-17:00 -> 13:15-17:00']);
  // A routine blocked by fixed events says so, with the nearest free time as the fix.
  p = planFromEvents(cfgOf({ day_routines: ['Lunch 30 12:00-13:00'], day_travel_min: 0 }), '2026-12-21', [{ uid: 'm', summary: 'Offsite', start: T(11), end: T(13, 30), others: 4, source: 'main' }]);
  assert.deepEqual(p.conflicts.map((c) => [c.item, c.suggestion]), [['Lunch', 'Have Lunch at 13:30–14:00 instead']]);
});

function sandbox(t, sets = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-dayapply-'));
  const env = { HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: path.join(home, '.claude-secretary.json') };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const ics = path.join(home, 'cal.ics');
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, err: r.stderr, json };
  };
  const r = run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${ics}`, '--set', 'day_planning=on',
    '--set', 'day_routines=Lunch 30 12:00-13:00', '--set', 'day_travel_min=15', ...sets.flatMap((x) => ['--set', x]));
  assert.equal(r.code, 0, r.err);
  return { home, ics, run };
}

test('CLI day apply (#101): gated like ics add, writes the change set once, merges and logs', async (t) => {
  const { home, ics, run } = sandbox(t, ['permission_manage_calendar=ask']);
  const D = '2099-12-21';
  assert.equal(run('ics', 'add', '--summary', 'Haircut', '--start', `${D}T09:00`, '--end', `${D}T09:45`, '--location', '1 Main St', '--confirmed').code, 0);
  assert.equal(run('ics', 'add', '--summary', 'Deep work', '--start', `${D}T09:45`, '--end', `${D}T13:00`, '--confirmed').code, 0);
  const plan = run('day', 'plan', D).json;
  assert.equal(plan.apply.permission, 'ask');
  assert.equal(plan.apply.backend, 'remote-ics');
  assert.match(plan.apply.how, new RegExp(`sec day apply ${D} --expect ${plan.change_id}`));
  assert.equal(plan.in_calendar, false);
  assert.deepEqual(plan.changes.map((c) => c.op === 'add' ? `+${c.title} ${c.start.slice(11)}` : `~${c.title} ${c.to.start.slice(11)}-${c.to.end.slice(11)}`),
    ['+Travel to Haircut 08:45', '+Travel from Haircut 09:45', '~Deep work 10:00-12:00', '+Lunch 12:00', '+Deep work 12:30']);
  const before = fs.readFileSync(ics, 'utf8');
  const dry = run('day', 'apply', D, '--dry-run').json;
  assert.equal(dry.dry_run, true);
  assert.equal(dry.change_id, plan.change_id);
  assert.equal(run('day', 'apply', D).code, 4, 'ask: needs --confirmed');
  assert.equal(run('day', 'apply', D, '--expect', '000000000000', '--confirmed').code, 1, 'a plan that changed since is refused');
  assert.equal(fs.readFileSync(ics, 'utf8'), before, 'nothing written yet');
  const done = run('day', 'apply', D, '--expect', plan.change_id, '--confirmed');
  assert.equal(done.code, 0, done.err);
  assert.equal(done.json.applied, 5);
  assert.ok(done.json.backup && fs.existsSync(done.json.backup), 'backed up first');
  const { events } = occurrences(parseCalendar(fs.readFileSync(ics, 'utf8')), zonedToUtc(2099, 12, 21, 0, 0, 0, NY), zonedToUtc(2099, 12, 22, 0, 0, 0, NY), NY);
  const by = events.map((e) => `${e.summary} ${formatLocal(e.start, NY).slice(11)}-${formatLocal(e.end, NY).slice(11)}`).sort();
  assert.deepEqual(by, ['Deep work 10:00-12:00', 'Deep work 12:30-13:00', 'Haircut 09:00-09:45', 'Lunch 12:00-12:30', 'Travel from Haircut 09:45-10:00', 'Travel to Haircut 08:45-09:00']);
  assert.ok(events.every((e) => e.ours), 'everything added is marked X-CLAUDE-SECRETARY');
  assert.match(fs.readFileSync(path.join(home, 'V', 'Secretary', 'Log.md'), 'utf8'), /calendar_add.*Travel to Haircut.*day plan/);
  const after = run('day', 'plan', D).json;
  assert.deepEqual([after.changes, after.conflicts, after.in_calendar], [[], [], true], 'the calendar holds the plan now');
  assert.equal(run('day', 'apply', D, '--confirmed').json.applied, 0, 'nothing twice');
});

test('CLI day apply (#101): off refuses, connector is the skill\'s job, the guard and chat treat it as a calendar write', async (t) => {
  const { run } = sandbox(t, ['permission_manage_calendar=auto']);
  const D = '2099-12-22';
  assert.equal(run('ics', 'add', '--summary', 'Essay', '--start', `${D}T11:00`, '--end', `${D}T12:00`, '--confirmed').code, 0);
  assert.equal(run('ics', 'add', '--summary', 'Essay', '--start', `${D}T12:15`, '--end', `${D}T13:15`, '--confirmed').code, 0);
  assert.equal(run('ics', 'add', '--summary', 'Report', '--start', '2099-12-23T11:00', '--end', '2099-12-23T14:00', '--confirmed').code, 0);
  // Auto: no --confirmed needed. Only 15 min are free in the window, so Lunch takes the start of the second essay block.
  const a = run('day', 'apply', D);
  assert.equal(a.code, 0, a.err);
  assert.deepEqual(a.json.changes.map((c) => c.op === 'add' ? `+${c.title} ${c.start.slice(11)}` : `~${c.title} ${c.to.start.slice(11)}-${c.to.end.slice(11)}`), ['+Lunch 12:00', '~Essay 12:30-13:15']);
  assert.equal(a.json.applied, 2);
  assert.equal(run('init', '--non-interactive', '--set', 'permission_manage_calendar=off').code, 0);
  assert.equal(run('day', 'apply', '2099-12-23', '--confirmed').code, 3, 'off: refused even with --confirmed');
  assert.equal(run('day', 'apply', '2099-12-23', '--dry-run').code, 0, 'a dry run is a read');
  assert.equal(run('init', '--non-interactive', '--set', 'calendar_backend=connector').code, 0);
  const c = run('day', 'apply', D, '--confirmed');
  assert.equal(c.code, 1);
  assert.match(c.err, /connected calendar/);
  const plan = run('day', 'plan', D).json;
  assert.equal(plan.apply.backend, 'connector');
  assert.match(plan.apply.how, /off/, 'off: only shown');
  assert.deepEqual(classifyBash('sec day apply 2099-12-22 --confirmed').map((h) => [h.action, h.confirmed]), [['manage_calendar', true]]);
  assert.deepEqual(classifyBash('sec day apply').map((h) => [h.action, h.confirmed]), [['manage_calendar', false]]);
  assert.deepEqual(classifyBash('sec day apply --dry-run'), []);
  assert.deepEqual(classifyBash('sec day plan --busy-json /tmp/x.json'), []);
  assert.ok(DENIED_SEC.includes('Bash(sec day apply *)') && DENIED_SEC.includes('Bash(sec day apply)'));
});

test('CLI day plan (#101): no false banner once the connector calendar has been read', (t) => {
  const { run } = sandbox(t, ['calendar_backend=connector']);
  assert.equal(run('day', 'plan', '2099-12-23').json.incomplete, true, 'never read: say so');
  const ev = { events: [{ uid: 'g1', summary: 'Nori: work', description: 'Planned by the secretary (day plan).', start: '2099-12-23T10:00:00-05:00', end: '2099-12-23T12:30:00-05:00', calendar: 'Google', attendees: 0 },
    { uid: 'g3', summary: 'Call Mom', start: '2099-12-23T12:00:00-05:00', end: '2099-12-23T12:30:00-05:00', calendar: 'Google', attendees: 0 },
    { uid: 'g2', summary: 'Sync with Sam', start: '2099-12-23T12:15:00-05:00', end: '2099-12-23T13:00:00-05:00', calendar: 'Google', attendees: 1 }] };
  const st = spawnSync(process.execPath, [SEC, 'ics', 'connector', 'store', '--from', '2099-12-22', '--to', '2099-12-24'], { env: { ...process.env }, input: JSON.stringify(ev), encoding: 'utf8' });
  assert.equal(st.status, 0, st.stderr);
  const p = run('day', 'plan', '2099-12-23').json;
  assert.equal(p.incomplete, undefined, 'the connector\'s events are in the plan');
  assert.ok(p.items.some((x) => x.uid === 'g1'));
  // The connector's work block gives way to lunch; the meeting with Sam (another guest) doesn't move.
  assert.ok(p.changes.some((c) => c.op === 'update' && c.uid === 'g1'));
  assert.ok(!p.changes.some((c) => c.uid === 'g2'));
  // An event the user made that isn't a focus or work block or a routine's meal never moves (review).
  assert.ok(!p.changes.some((c) => c.uid === 'g3'));
});

test('dashboard (#101): POST /api/day/apply follows the calendar gate and the change_id', async (t) => {
  const { ics, run } = sandbox(t, ['permission_manage_calendar=off']);
  const D = '2099-12-21';
  assert.equal(run('init', '--non-interactive', '--set', 'permission_manage_calendar=auto').code, 0);
  assert.equal(run('ics', 'add', '--summary', 'Deep work', '--start', `${D}T09:00`, '--end', `${D}T13:00`, '--confirmed').code, 0);
  assert.equal(run('init', '--non-interactive', '--set', 'permission_manage_calendar=off').code, 0);
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig: () => loadConfig() });
  const port = await listen(server, 0);
  t.after(() => server.close());
  const post = async (body) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/day/apply`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  const dry = await post({ date: D, dry_run: true });
  assert.equal(dry.status, 200, 'a dry run is a read');
  const id = dry.json.change_id;
  assert.match(id, /^[0-9a-f]{12}$/);
  assert.equal((await post({ date: D, expect: id, extra: 1 })).status, 400);
  assert.equal((await post({ date: 'today', expect: id })).status, 400);
  assert.equal((await post({ date: D })).status, 400, 'a write names the changes it saw');
  assert.equal((await post({ date: D, expect: id, confirmed: true })).status, 403, 'off');
  assert.equal(run('init', '--non-interactive', '--set', 'permission_manage_calendar=ask').code, 0);
  const before = fs.readFileSync(ics, 'utf8');
  assert.equal((await post({ date: D, expect: id })).status, 428, 'ask: the confirm step first');
  const stale = await post({ date: D, expect: 'abcdefabcdef', confirmed: true });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'changed');
  assert.equal(fs.readFileSync(ics, 'utf8'), before);
  const ok = await post({ date: D, expect: id, confirmed: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.applied, 3, 'Lunch, the trimmed block and the rest of it');
  assert.equal(ok.json.file, undefined, 'no paths back to the page');
  assert.equal(ok.json.backup, undefined);
  assert.equal(run('init', '--non-interactive', '--set', 'calendar_backend=connector').code, 0);
  const con = await post({ date: D, expect: id, confirmed: true });
  assert.equal(con.status, 409);
  assert.equal(con.json.error, 'connector');
});

test('day plan (#101 review): on a connected calendar only the secretary\'s events, focus or work blocks and routine meals move', () => {
  const cfg = cfgOf({ calendar_backend: 'connector', day_routines: [], day_travel_min: 15 });
  const con = (uid, summary, a, b, more = {}) => ({ uid, summary, start: a, end: b, source: 'connector:Google', ...more });
  const p = planFromEvents(cfg, '2026-12-21', [
    con('lec', 'PHY2048 Lecture', T(9), T(10)), con('den', 'Dentist', T(10, 15), T(11), { location: 'Clinic' }),
    con('mom', 'Call Mom', T(11), T(11, 30)), con('fw', 'Focus time', T(11, 30), T(13)),
  ]);
  // The lecture and the call are the user's own: never trimmed or moved; what they block is a conflict.
  assert.ok(!p.changes.some((c) => c.op === 'update' && ['lec', 'mom'].includes(c.uid)), JSON.stringify(p.changes));
  assert.deepEqual(p.conflicts.map((c) => c.item), ['Travel from Dentist']);
  assert.match(p.conflicts[0].suggestion, /Call Mom/);
  // A focus block by title still gives way.
  const q = planFromEvents(cfg, '2026-12-21', [con('den', 'Dentist', T(11), T(12), { location: 'Clinic' }), con('fw', 'Focus time', T(12), T(14))]);
  assert.ok(q.changes.some((c) => c.op === 'update' && c.uid === 'fw'));
  // A meal the user made moves only as one of their routines.
  const meal = [con('den', 'Dentist', T(12), T(12, 45), { location: 'Clinic' }), con('l', 'Lunch with Sam', T(12, 45), T(13, 15))];
  assert.ok(!planFromEvents(cfg, '2026-12-21', meal).changes.some((c) => c.uid === 'l'), 'no routine: fixed');
  assert.ok(planFromEvents(cfgOf({ calendar_backend: 'connector', day_routines: ['Lunch 30 12:00-14:00'], day_travel_min: 15 }), '2026-12-21', meal).changes.some((c) => c.uid === 'l'), 'a routine meal moves');
});
