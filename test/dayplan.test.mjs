// #70: optional minute-by-minute day plan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseRoutine, planFromEvents, validateDayPlan, DAY_PLAN_DEFAULTS } from '../skills/secretary/scripts/lib/dayplan.mjs';
import { zonedToUtc, formatLocal } from '../skills/secretary/scripts/lib/tz.mjs';
import { defaultSettings } from '../skills/secretary/scripts/lib/config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const NY = 'America/New_York';
const T = (d, h, m = 0) => zonedToUtc(2026, 12, d, h, m, 0, NY);
const cfgOf = (over = {}) => ({ settings: { ...defaultSettings(), timezone: NY, time_tracking: false, day_planning: 'on', ...over } });
const lines = (p) => p.items.map((x) => `${formatLocal(x.start, NY).slice(11)}-${formatLocal(x.end, NY).slice(11)} ${x.kind} ${x.title}`);

test('day plan: routines parse and validate', () => {
  assert.deepEqual(parseRoutine('Lunch 30-45 11:30-13:30'), { name: 'Lunch', min: 30, max: 45, anchor: null, window: ['11:30', '13:30'] });
  assert.deepEqual(parseRoutine('Shower 15 after wake'), { name: 'Shower', min: 15, max: null, anchor: 'wake', window: null });
  assert.equal(parseRoutine('Wind down 30 min before bed').anchor, 'bed');
  assert.deepEqual(parseRoutine('Walk 20 9:00-9:45').window, ['09:00', '09:45']);
  for (const bad of ['Lunch', 'Lunch 45-30', 'Lunch 30 13:00-12:00', 'Lunch 0']) assert.equal(parseRoutine(bad), null, bad);
  assert.deepEqual(validateDayPlan({ ...DAY_PLAN_DEFAULTS }), []);
  assert.equal(validateDayPlan({ ...DAY_PLAN_DEFAULTS, day_planning: 'maybe', day_wake: '7am', day_bed: '06:00', day_routines: ['Nap'] }).length, 3);
  assert.deepEqual(DAY_PLAN_DEFAULTS.day_routines, defaultSettings().day_routines, 'one set of defaults');
});

test('day plan: every minute from wake to bed, routines around events, conflicts reported', () => {
  // Monday Dec 21 (a working day).
  const events = [
    { uid: 'w', summary: 'Deep work', start: T(21, 9), end: T(21, 10, 30), ours: true },
    { uid: 'm', summary: 'Team sync', start: T(21, 11), end: T(21, 13, 20), location: 'Room 4' },
    { uid: 'x', summary: 'Free-time hold', start: T(21, 14), end: T(21, 15), transparent: true },
  ];
  const p = planFromEvents(cfgOf(), '2026-12-21', events);
  assert.deepEqual(lines(p), [
    '00:00-07:00 sleep Sleep', '07:00-07:20 routine Get going', '07:20-07:35 routine Shower', '07:35-07:55 routine Breakfast',
    '07:55-09:00 free Free', '09:00-10:30 event Deep work', '10:30-10:45 free Free', '10:45-11:00 travel Travel to Team sync',
    '11:00-13:20 event Team sync', '13:20-13:35 travel Travel from Team sync', '13:35-17:30 free Free', '17:30-18:15 routine Dinner',
    '18:15-22:30 free Free', '22:30-23:00 routine Wind down', '23:00-00:00 sleep Sleep',
  ]);
  assert.deepEqual(p.conflicts.map((c) => c.item), ['Lunch'], 'a meeting over lunch is reported, not squeezed');
  // No gaps: waking time is all accounted for.
  const awake = p.items.filter((x) => x.kind !== 'sleep');
  for (let i = 1; i < awake.length; i++) assert.equal(awake[i].start, awake[i - 1].end);
  // Weekend times; learned lengths grow a routine up to its max; a travel clash is a conflict.
  const w = planFromEvents(cfgOf(), '2026-12-19', [
    { uid: 'a', summary: 'Brunch', start: T(19, 10), end: T(19, 11), location: 'Cafe' },
    { uid: 'b', summary: 'Haircut', start: T(19, 11, 5), end: T(19, 11, 30), location: 'Salon' },
  ], { lengths: { Lunch: 60, Shower: 25 } });
  assert.equal(formatLocal(w.wake, NY).slice(11), '08:30');
  assert.ok(lines(w).includes('11:45-12:30 routine Lunch') || lines(w).some((l) => / routine Lunch$/.test(l)));
  assert.ok(lines(w).includes('08:50-09:15 routine Shower'), 'shower took its learned 25 min');
  assert.ok(w.conflicts.some((c) => /Travel from Brunch/.test(c.item)));
  // Back to back in the same room: no travel between them, only before the first and after the last.
  const room = planFromEvents(cfgOf(), '2026-12-21', [
    { uid: 'ca', summary: 'Class A', start: T(21, 14), end: T(21, 15), location: 'Room 4' },
    { uid: 'cb', summary: 'Class B', start: T(21, 15), end: T(21, 16), location: 'Room 4' },
  ]);
  const near = lines(room).filter((l) => l >= '13:00' && l < '17:00');
  assert.deepEqual(near.filter((l) => / travel /.test(l)), ['13:45-14:00 travel Travel to Class A', '16:00-16:15 travel Travel from Class B']);
  assert.ok(!room.conflicts.some((c) => /Travel/.test(c.item)));
  const awakeRoom = room.items.filter((x) => x.kind !== 'sleep');
  for (let i = 1; i < awakeRoom.length; i++) assert.equal(awakeRoom[i].start, awakeRoom[i - 1].end, 'nothing on top of the classes');
});

test('CLI day plan: off changes nothing; on, sec ics free skips routines and briefings carry the plan', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-day-'));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '' }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, err: r.stderr, json };
  };
  const ics = path.join(home, 'cal.ics');
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${ics}`, '--set', 'permission_manage_calendar=auto', '--set', 'work_start=08:00', '--set', 'work_end=18:00').code, 0);
  assert.equal(run('ics', 'add', '--summary', 'Deep work', '--start', '2099-12-21T08:00', '--end', '2099-12-21T11:30', '--confirmed').code, 0);
  const free = (...a) => run('ics', 'free', '--from', '2099-12-21T08:00', '--to', '2099-12-21T18:00', '--duration', '60', '--buffer', '0', ...a).json;
  const off = free();
  assert.equal(off.slots[0].start, '2099-12-21T11:30', 'off: lunch time is still offered');
  assert.equal(off.routines_counted, undefined);
  assert.equal(run('day', 'plan', '2099-12-21').json.enabled, false);
  assert.equal(run('briefing-data', '--date', '2099-12-21').json.day_plan, undefined);
  assert.equal(run('init', '--non-interactive', '--set', 'day_planning=on').code, 0);
  const on = free();
  assert.equal(on.slots[0].start, '2099-12-21T12:00', 'on: lunch (11:30-12:00) is taken');
  assert.ok(on.routines_counted > 0);
  const plan = run('day', 'plan', '2099-12-21').json;
  assert.equal(plan.enabled, true);
  assert.ok(plan.items.some((x) => x.kind === 'routine' && x.title === 'Lunch' && x.start === '2099-12-21T11:30'));
  assert.equal(run('briefing-data', '--date', '2099-12-21').json.day_plan.items.length, plan.items.length);
  assert.equal(run('init', '--non-interactive', '--set', 'day_routines=Nap').code, 1);
});

test('CLI day plan: routines see the whole day; connector events come in with --busy-json (#70 review)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-day-'));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '' }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, err: r.stderr, json };
  };
  const ics = path.join(home, 'cal.ics');
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${ics}`, '--set', 'permission_manage_calendar=auto', '--set', 'work_start=08:00', '--set', 'work_end=18:00', '--set', 'day_planning=on').code, 0);
  // An early class moves the morning routines; ics free from 09:00 must agree with the plan.
  assert.equal(run('ics', 'add', '--summary', 'Class', '--start', '2099-12-21T07:00', '--end', '2099-12-21T09:00', '--confirmed').code, 0);
  const plan = run('day', 'plan', '2099-12-21').json;
  const morning = plan.items.filter((x) => x.kind === 'routine' && x.start >= '2099-12-21T09:00' && x.start < '2099-12-21T11:00');
  assert.ok(morning.length, `a morning routine lands after the class: ${JSON.stringify(plan.items.map((x) => [x.title, x.start]))}`);
  const free = run('ics', 'free', '--from', '2099-12-21T09:00', '--to', '2099-12-21T18:00', '--duration', '15', '--buffer', '0').json;
  const routines = plan.items.filter((x) => x.kind === 'routine');
  assert.ok(free.slots[0].start >= morning[morning.length - 1].end, `no slot before the moved routines end: ${free.slots[0].start}`);
  assert.ok(!free.slots.some((sl) => routines.some((m) => sl.start < m.end && m.start < sl.end)), 'slots never overlap the plan\'s routines');

  // Connector backend: no plan from feeds alone; with the connector's events it plans around them.
  assert.equal(run('init', '--non-interactive', '--set', 'calendar_backend=connector').code, 0);
  const bare = run('day', 'plan', '2099-12-22').json;
  assert.equal(bare.incomplete, true);
  assert.equal(run('briefing-data', '--date', '2099-12-22').json.day_plan.incomplete, true);
  const file = path.join(home, 'busy.json');
  fs.writeFileSync(file, JSON.stringify([{ start: '2099-12-22T11:30', end: '2099-12-22T13:00', summary: 'Team lunch meeting', location: 'HQ' }]));
  const full = run('day', 'plan', '2099-12-22', '--busy-json', file).json;
  assert.equal(full.incomplete, undefined);
  const mtg = full.items.find((x) => x.title === 'Team lunch meeting');
  assert.equal(mtg.kind, 'event');
  assert.ok(!full.items.some((x) => x.kind === 'routine' && x.start < mtg.end && mtg.start < x.end), 'no routine over the meeting');
  assert.ok(!full.items.some((x) => x.kind === 'free' && x.start < mtg.end && mtg.start < x.end), 'the meeting is not free time');
  const slots = run('ics', 'free', '--from', '2099-12-22T08:00', '--to', '2099-12-22T18:00', '--duration', '30', '--buffer', '0', '--busy-json', file).json.slots;
  const lunch = full.items.find((x) => x.title === 'Lunch');
  if (lunch) assert.ok(!slots.some((x) => x.start < lunch.end && lunch.start < x.end), 'ics free leaves the moved lunch alone');
  fs.writeFileSync(file, '[{"start":"2099-12-22T10:00"}]');
  assert.equal(run('day', 'plan', '2099-12-22', '--busy-json', file).code, 1);
});
