// Needs your input (#120): the day plan's conflicts carry two fixes, a pick is applied by the
// server (never with changes sent from the page), any item can be put away with ×, and a held
// draft can be read in full for Review draft.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { planFromEvents } from '../skills/secretary/scripts/lib/dayplan.mjs';
import { zonedToUtc } from '../skills/secretary/scripts/lib/tz.mjs';
import { defaultSettings, loadConfig } from '../skills/secretary/scripts/lib/config.mjs';
import { checkProposal } from '../skills/secretary/scripts/lib/chat.mjs';
import { createServer, listen } from '../skills/secretary/scripts/lib/server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const NY = 'America/New_York';
const T = (h, m = 0, d = 21) => zonedToUtc(2026, 12, d, h, m, 0, NY);
const cfgOf = (over = {}) => ({ settings: { ...defaultSettings(), timezone: NY, time_tracking: false, day_planning: 'on', ...over } });

test('needs input (#120): a travel conflict offers two concrete fixes, each a valid calendar change', () => {
  const cfg = cfgOf({ calendar_backend: 'connector', day_routines: [], day_travel_min: 15 });
  const con = (uid, summary, a, b, more = {}) => ({ uid, summary, start: a, end: b, source: 'connector:Google', ...more });
  const p = planFromEvents(cfg, '2026-12-21', [con('den', 'Dentist', T(10, 15), T(11), { location: 'Clinic' }), con('mom', 'Call Mom', T(11), T(11, 30))]);
  const c = p.conflicts.find((x) => x.item === 'Travel from Dentist');
  assert.match(c.id, /^[0-9a-f]{12}$/);
  assert.deepEqual(c.options.map((o) => o.label), ['Start "Call Mom" at 11:15', 'Move "Call Mom" to 11:15–11:45']);
  assert.deepEqual(c.options[0].changes, [
    { action: 'update', uid: 'mom', start: '2026-12-21T11:15', end: '2026-12-21T11:30' },
    { action: 'add', summary: 'Travel from Dentist', start: '2026-12-21T11:00', end: '2026-12-21T11:15', description: 'Planned by the secretary' },
  ]);
  for (const o of c.options) for (const ch of o.changes) assert.doesNotThrow(() => checkProposal(ch), JSON.stringify(ch));
  // The same conflict keeps its id when the day is planned again.
  assert.equal(planFromEvents(cfg, '2026-12-21', [con('den', 'Dentist', T(10, 15), T(11), { location: 'Clinic' }), con('mom', 'Call Mom', T(11), T(11, 30))]).conflicts[0].id, c.id);
});

test('needs input (#120): a read-only event or a routine gets one fix and a way to leave it', () => {
  const feed = planFromEvents(cfgOf({ day_routines: [], day_travel_min: 15 }), '2026-12-21', [
    { uid: 'a', summary: 'Dentist', start: T(9), end: T(10), location: 'Clinic', source: 'main', ours: true },
    { uid: 'c', summary: 'Class', start: T(10), end: T(11), source: 'feed:canvas' },
  ]);
  assert.deepEqual(feed.conflicts[0].options.map((o) => [o.label, o.changes.length]), [['Add the 15 min trip anyway', 1], ['No travel block', 0]]);
  const lunch = planFromEvents(cfgOf({ day_routines: ['Lunch 30 12:00-13:00'], day_travel_min: 0 }), '2026-12-21', [{ uid: 'm', summary: 'Offsite', start: T(11), end: T(13, 30), others: 4, source: 'main' }]);
  assert.deepEqual(lunch.conflicts[0].options.map((o) => o.label), ['Have Lunch at 13:30–14:00', 'Skip Lunch today']);
  assert.deepEqual(lunch.conflicts[0].options[0].changes, [{ action: 'add', summary: 'Lunch', start: '2026-12-21T13:30', end: '2026-12-21T14:00', description: 'Planned by the secretary' }]);
  assert.deepEqual(lunch.conflicts[0].options[1].changes, []);
});

function sandbox(t, sets = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-input-'));
  const env = { HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: path.join(home, '.claude-secretary.json') };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, err: r.stderr, json };
  };
  const r = run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${path.join(home, 'cal.ics')}`,
    '--set', 'day_planning=on', '--set', 'day_routines=', '--set', 'day_travel_min=15', '--set', 'permission_manage_calendar=auto', ...sets.flatMap((x) => ['--set', x]));
  assert.equal(r.code, 0, r.err);
  return { home, run };
}

async function serve(t, chat) {
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig: () => loadConfig(), chat });
  const port = await listen(server, 0);
  t.after(() => server.close());
  const origin = `http://localhost:${port}`;
  const post = async (url, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  const get = async (url) => { const res = await fetch(`http://127.0.0.1:${port}${url}`); return { status: res.status, json: await res.json() }; };
  return { post, get };
}

const fakeChat = () => {
  const calls = [];
  return { calls, applyChanges: async (changes) => { calls.push(changes); return { ok: true, results: changes.map(() => ({ ok: true, message: 'Changed.' })) }; }, closeAll() {}, reset() { return {}; }, status: async () => ({ available: false }), sessions: new Map(), limits: {} };
};

test('needs input (#120): POST /api/input/resolve applies the option the server planned, nothing from the page', async (t) => {
  const { run } = sandbox(t);
  const D = '2099-12-21';
  assert.equal(run('ics', 'add', '--summary', 'Dentist', '--start', `${D}T10:00`, '--end', `${D}T11:00`, '--location', 'Clinic', '--confirmed').code, 0);
  assert.equal(run('ics', 'add', '--summary', 'Review', '--start', `${D}T11:00`, '--end', `${D}T11:30`, '--location', 'Office', '--confirmed').code, 0);
  const chat = fakeChat();
  const { post } = await serve(t, chat);
  const plan = run('day', 'plan', D).json;
  const c = plan.conflicts.find((x) => x.item === 'Travel from Dentist');
  assert.ok(c, JSON.stringify(plan.conflicts));
  assert.equal((await post('/api/input/resolve', { date: D, id: c.id, option: 0 }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/api/input/resolve', { date: D, id: c.id, option: 0, changes: [] })).status, 400, 'changes never come from the page');
  assert.equal((await post('/api/input/resolve', { date: D, id: c.id, option: 2 })).status, 400);
  assert.equal((await post('/api/input/resolve', { date: D, id: 'abcdefabcdef', option: 0 })).status, 409);
  assert.equal(chat.calls.length, 0);
  const ok = await post('/api/input/resolve', { date: D, id: c.id, option: 0 });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.deepEqual(chat.calls, [c.options[0].changes]);
  assert.equal(ok.json.label, c.options[0].label);
  // Off: nothing is made from the page (the real manager refuses; the plan row isn't offered).
  assert.equal(run('init', '--non-interactive', '--set', 'permission_manage_calendar=off').code, 0);
});

test('needs input (#120): × puts a draft, a follow-up or a conflict away; Review draft reads the draft in full', async (t) => {
  const { run } = sandbox(t);
  const d = run('email', 'draft', '--to', 'jo@example.com', '--subject', 'Re: lunch', '--text', 'Hi Jo,\n\nThursday works.', '--external', 'gmail:r-123');
  assert.equal(d.code, 0, d.err);
  assert.equal(run('email', 'draft', '--to', 'jo@example.com', '--subject', 'x', '--text', 'y', '--external', 'not a ref').code, 1);
  const { post, get } = await serve(t, fakeChat());
  const full = await get(`/api/draft?path=${encodeURIComponent(d.json.note)}`);
  assert.equal(full.status, 200);
  assert.equal(full.json.subject, 'Re: lunch');
  assert.equal(full.json.to, 'jo@example.com');
  assert.equal(full.json.external, 'gmail:r-123');
  assert.equal(full.json.body, 'Hi Jo,\n\nThursday works.');
  assert.equal((await get('/api/draft?path=..%2F..%2Fetc%2Fpasswd')).status, 400);
  assert.equal((await get('/api/draft?path=Secretary%2FSettings.md')).status, 404, 'only a held draft');

  const home = async () => (await get('/api/home')).json;
  assert.equal((await home()).drafts.length, 1);
  assert.equal((await post('/api/input/dismiss', { key: 'nonsense' })).status, 400);
  assert.equal((await post('/api/input/dismiss', { key: `draft:${d.json.note}` }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/api/input/dismiss', { key: `draft:${d.json.note}` })).status, 200);
  assert.equal((await home()).drafts.length, 0, 'put away from Needs your input');
  assert.equal(run('drafts').json.length, 1, 'the draft itself is untouched');
});

test('auto plan (#122): on auto a timer puts today\'s plan on the calendar, never twice; a page load changes nothing', async (t) => {
  const { home, run } = sandbox(t, ['day_routines=Lunch 30 12:00-13:00', 'day_wake=00:05', 'day_bed=23:55', 'day_wake_weekend=00:05', 'day_bed_weekend=23:55', 'work_days=mon,tue,wed,thu,fri,sat,sun']);
  const ics = path.join(home, 'cal.ics');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date());
  const at = zonedToUtc(...today.split('-').map(Number), 0, 10, 0, NY);
  assert.equal(run('ics', 'add', '--summary', 'Class', '--start', `${today}T09:00`, '--end', `${today}T10:00`, '--confirmed').code, 0);
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig: () => loadConfig(), chat: fakeChat(), clock: () => at });
  const port = await listen(server, 0);
  t.after(() => server.close());
  const homeJson = async () => (await (await fetch(`http://127.0.0.1:${port}/api/home`)).json());
  const lunches = () => (fs.readFileSync(ics, 'utf8').match(/SUMMARY:Lunch/g) || []).length;
  assert.equal((await homeJson()).day_plan.auto, undefined, 'a GET reads only');
  assert.equal(lunches(), 0, 'a GET writes nothing');
  await server.autoPlan.tick();
  assert.equal(lunches(), 1, 'added without a click');
  assert.equal((await homeJson()).day_plan.auto, 'done');
  await server.autoPlan.tick();
  assert.equal(lunches(), 1, 'never twice');
  // ask: the timer leaves it to the user.
  assert.equal(run('init', '--non-interactive', '--set', 'permission_manage_calendar=ask', '--set', 'day_routines=Lunch 30 12:00-13:00, Dinner 30 18:00-19:00').code, 0);
  await server.autoPlan.tick();
  assert.ok(!/SUMMARY:Dinner/.test(fs.readFileSync(ics, 'utf8')));
  assert.equal((await homeJson()).day_plan.auto, undefined);
});

test('auto plan (#122): on a connector an event already added is not added again when the plan shifts', async (t) => {
  const { home, run } = sandbox(t, ['day_routines=Lunch 30 12:00-14:00', 'day_wake=00:05', 'day_bed=23:55', 'day_wake_weekend=00:05', 'day_bed_weekend=23:55', 'work_days=mon,tue,wed,thu,fri,sat,sun']);
  assert.equal(run('init', '--non-interactive', '--set', 'calendar_backend=connector').code, 0);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date());
  let now = zonedToUtc(...today.split('-').map(Number), 0, 10, 0, NY);
  const chat = fakeChat();
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig: () => loadConfig(), chat, clock: () => now });
  await listen(server, 0);
  t.after(() => server.close());
  await server.autoPlan.tick();
  assert.equal(chat.calls.length, 1);
  assert.deepEqual(chat.calls[0].map((c) => c.summary), ['Lunch']);
  // The calendar copy hasn't caught up and the clock moved: the plan comes out different, Lunch is not added again.
  now += 12 * 60 * 60 * 1000 + 15 * 60 * 1000;
  await server.autoPlan.tick();
  assert.equal(chat.calls.length, 1, JSON.stringify(chat.calls));
});

test('needs input (#122 review): a travel conflict never moves an event onto another one', () => {
  const cfg = cfgOf({ calendar_backend: 'connector', day_routines: [], day_travel_min: 15 });
  const con = (uid, summary, a, b, more = {}) => ({ uid, summary, start: a, end: b, source: 'connector:Google', ...more });
  const p = planFromEvents(cfg, '2026-12-21', [con('den', 'Dentist', T(10, 15), T(11), { location: 'Clinic' }), con('mom', 'Call Mom', T(11), T(11, 30)), con('su', 'Standup', T(11, 30), T(12), { others: 4 })]);
  const c = p.conflicts.find((x) => x.item === 'Travel from Dentist');
  assert.ok(!c.options.some((o) => /^Move/.test(o.label)), JSON.stringify(c.options.map((o) => o.label)));
  assert.equal(c.options[0].label, 'Start "Call Mom" at 11:15');
});

test('a blocked send followed by a draft to the same person shows as the draft only (#122)', async (t) => {
  const { run } = sandbox(t);
  const block = (action, to = '') => run('log', '--action', action, '--target', 'sec (Bash)', '--summary', `blocked by guard${to ? ` (to ${to})` : ''}`, '--status', 'blocked');
  assert.equal(run('email', 'draft', '--to', 'jo@example.com', '--subject', 'Earlier', '--text', 'x').code, 0);
  assert.equal(block('send_email', 'jo@example.com').code, 0, 'a draft before the block doesn\'t count');
  assert.equal(block('send_email').code, 0, 'no recipients: never folded');
  assert.equal(block('manage_calendar').code, 0);
  const { get } = await serve(t, fakeChat());
  const actions = async () => (await get('/api/home')).json.blocked.map((r) => `${r.action}${/\(to/.test(r.summary) ? '+to' : ''}`).sort();
  assert.deepEqual(await actions(), ['manage_calendar', 'send_email', 'send_email+to']);
  assert.equal(run('email', 'draft', '--to', 'sam@example.com', '--subject', 'Other', '--text', 'y').code, 0);
  assert.deepEqual(await actions(), ['manage_calendar', 'send_email', 'send_email+to'], 'a draft to someone else doesn\'t count');
  assert.equal(run('email', 'draft', '--to', 'Jo@Example.com', '--subject', 'Re: lunch', '--text', 'Hi').code, 0);
  assert.deepEqual(await actions(), ['manage_calendar', 'send_email'], 'the send to Jo became the draft; the rest stay');
});

test('inbox (#123): earlier triages carry their whole content; dismissed items leave the Inbox too', async (t) => {
  const { home, run } = sandbox(t);
  const dir = path.join(home, 'V', 'Secretary', 'Inbox');
  fs.mkdirSync(dir, { recursive: true });
  const tri = (d) => `---\ntype: triage\ndate: ${d}\ncreated: ${d}T08:00\n---\n\nTwo threads need you.\n\n## Urgent\n\n- **Priya** — Contract redlines: sign by Friday\n\n## To reply\n\n- **Jo** — Lunch? — reply yes\n`;
  fs.writeFileSync(path.join(dir, 'Triage 2026-12-18.md'), tri('2026-12-18'));
  fs.writeFileSync(path.join(dir, 'Triage 2026-12-19.md'), tri('2026-12-19'));
  fs.mkdirSync(path.join(home, 'V', 'Secretary', 'Follow-ups'), { recursive: true });
  fs.writeFileSync(path.join(home, 'V', 'Secretary', 'Follow-ups', 'Send the slides.md'), '---\ntype: followup\ntitle: Send the slides\nkind: promise\nstatus: open\nsource: "email: Slides"\ndue: 2099-01-01\n---\n');
  const { post, get } = await serve(t, fakeChat());
  const inbox = (await get('/api/inbox')).json;
  assert.equal(inbox.history.length, 1);
  assert.equal(inbox.history[0].summary, 'Two threads need you.');
  assert.deepEqual(inbox.history[0].buckets.map((b) => [b.name, b.count]), [['Urgent', 1], ['Reply', 1]]);
  assert.equal(inbox.followups.owe.length, 1);
  assert.equal((await post('/api/input/dismiss', { key: `followup:${inbox.followups.owe[0].path}` })).status, 200);
  assert.equal((await get('/api/inbox')).json.followups.owe.length, 0);
});
