import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseCalendar, occurrences, addEvent, rewriteEvent, freeSlots } from '../skills/secretary/scripts/lib/ics.mjs';
import { zonedToUtc, formatLocal } from '../skills/secretary/scripts/lib/tz.mjs';
import { parseFrontmatter, setNoteFields, readNoteText } from '../skills/secretary/scripts/lib/yaml.mjs';
import { classify, decide } from '../skills/secretary/scripts/lib/guard.mjs';
import { createServer, listen, isLocalHost, resolveStatic } from '../skills/secretary/scripts/lib/server.mjs';
import { leadParagraph, briefingRest, triageBuckets, deadlineOf, eventLinks, cleanDescription } from '../skills/secretary/scripts/lib/dashboard.mjs';
import { mapAppleEvents, appleSupported } from '../skills/secretary/scripts/lib/apple.mjs';
import { loadConfig, defaultSettings } from '../skills/secretary/scripts/lib/config.mjs';
import { briefingJobs, claudeArgs, cronLine, plist } from '../skills/secretary/scripts/lib/schedule.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const NY = 'America/New_York';

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-test-'));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '' }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
  };
  return { home, run };
}

const FOREIGN = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Other//EN',
  'BEGIN:VTIMEZONE', 'TZID:America/New_York', 'END:VTIMEZONE',
  'BEGIN:VEVENT', 'UID:class-1', 'DTSTART;TZID=America/New_York:20261102T100000', 'DTEND;TZID=America/New_York:20261102T105000',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;UNTIL=20261211T235959Z', 'EXDATE;TZID=America/New_York:20261111T100000',
  'SUMMARY:EEL 3701 Lecture', 'X-APPLE-CUSTOM:keep-me', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:class-1', 'RECURRENCE-ID;TZID=America/New_York:20261113T100000',
  'DTSTART;TZID=America/New_York:20261113T130000', 'DTEND;TZID=America/New_York:20261113T135000', 'SUMMARY:EEL 3701 (moved)', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:allday-1', 'DTSTART;VALUE=DATE:20261126', 'DTEND;VALUE=DATE:20261128', 'SUMMARY:Thanksgiving break', 'TRANSP:TRANSPARENT', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:long-1', 'DTSTART:20261110T200000Z', 'DURATION:PT1H30M', 'SUMMARY:A very long summary line that definitely needs folding because it is longer than seventy five octets', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');

test('DST-correct wall-clock conversion', () => {
  // Nov 1 2026 is the US fall-back date
  assert.equal(new Date(zonedToUtc(2026, 10, 30, 10, 0, 0, NY)).toISOString(), '2026-10-30T14:00:00.000Z');
  assert.equal(new Date(zonedToUtc(2026, 11, 2, 10, 0, 0, NY)).toISOString(), '2026-11-02T15:00:00.000Z');
});

test('weekly RRULE with BYDAY, EXDATE and RECURRENCE-ID override', () => {
  const cal = parseCalendar(FOREIGN);
  const { events } = occurrences(cal, zonedToUtc(2026, 11, 9, 0, 0, 0, NY), zonedToUtc(2026, 11, 16, 0, 0, 0, NY), NY);
  const lect = events.filter((e) => e.uid === 'class-1').map((e) => `${formatLocal(e.start, NY)} ${e.summary}`);
  assert.deepEqual(lect, [
    '2026-11-09T10:00 EEL 3701 Lecture',
    // 11-11 excluded by EXDATE
    '2026-11-13T13:00 EEL 3701 (moved)',
  ]);
});

test('UNTIL stops the series; DURATION is honoured', () => {
  const cal = parseCalendar(FOREIGN);
  const { events } = occurrences(cal, zonedToUtc(2026, 12, 10, 0, 0, 0, NY), zonedToUtc(2026, 12, 20, 0, 0, 0, NY), NY);
  assert.deepEqual(events.filter((e) => e.uid === 'class-1').map((e) => formatLocal(e.start, NY)), ['2026-12-11T10:00']);
  const all = occurrences(cal, Date.UTC(2026, 10, 10), Date.UTC(2026, 10, 11), NY).events;
  const long = all.find((e) => e.uid === 'long-1');
  assert.equal(long.end - long.start, 90 * 60000);
  assert.match(long.summary, /seventy five octets$/);
});

test('editing preserves foreign events byte-for-byte', () => {
  const added = addEvent(FOREIGN, { uid: 'new-1', startMs: Date.UTC(2026, 10, 20, 15), endMs: Date.UTC(2026, 10, 20, 16), summary: 'New' });
  const before = parseCalendar(FOREIGN).events.map((e) => e.raw.join('\n'));
  const after = parseCalendar(added).events;
  assert.equal(after.length, before.length + 1);
  for (const raw of before) assert.ok(after.some((e) => e.raw.join('\n') === raw), 'foreign event changed');
  assert.ok(added.includes('X-APPLE-CUSTOM:keep-me'));
  assert.ok(added.includes('\r\n') && !/[^\r]\n/.test(added), 'line endings preserved');
  const removed = rewriteEvent(added, 'new-1', () => []);
  assert.equal(removed, FOREIGN);
});

test('free slots respect work hours, buffer and busy events', () => {
  const day = (h, m = 0) => zonedToUtc(2026, 11, 10, h, m, 0, NY);
  const slots = freeSlots({
    busy: [{ start: day(11), end: day(12) }], fromMs: day(0), toMs: day(23, 59), tz: NY,
    workDays: ['tue'], workStart: '09:00', workEnd: '17:00', durationMin: 60, bufferMin: 15,
  }).map((s) => `${formatLocal(s.start, NY)}-${formatLocal(s.end, NY).slice(11)}`);
  assert.deepEqual(slots, ['2026-11-10T09:00-10:45', '2026-11-10T12:15-17:00']);
});

test('frontmatter round-trip keeps unknown keys and formatting', () => {
  const text = '---\ntitle: Hello\ncustom:\n  nested: thing\ntags:\n  - a\n  - b\nstatus: open\n---\nBody\n';
  const next = setNoteFields(text, { status: 'done', due: '2026-11-12' });
  assert.match(next, /custom:\n {2}nested: thing/);
  const { data, body } = readNoteText(next);
  assert.equal(data.status, 'done');
  assert.equal(data.due, '2026-11-12');
  assert.deepEqual(data.tags, ['a', 'b']);
  assert.equal(body, 'Body\n');
  assert.deepEqual(parseFrontmatter('x: "a: b"\ny: [1, two]\nz: true'), { x: 'a: b', y: [1, 'two'], z: true });
});

test('CLI: permissions gate calendar writes', () => {
  const { run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', '~/V', '--set', 'timezone=America/New_York').code, 0);
  assert.equal(run('ics', 'add', '--summary', 'X', '--start', '2026-11-10T10:00', '--duration', '30').code, 4);
  assert.equal(run('ics', 'add', '--summary', 'X', '--start', '2026-11-10T10:00', '--duration', '30', '--confirmed').code, 0);
  assert.equal(run('init', '--non-interactive', '--set', 'permission_manage_calendar=off').code, 0);
  assert.equal(run('ics', 'add', '--summary', 'Y', '--start', '2026-11-10T11:00', '--duration', '30', '--confirmed').code, 3);
  assert.equal(run('can', 'send_email').code, 3);
  assert.equal(run('init', '--non-interactive', '--set', 'permission_send_email=banana').code, 1);
});

test('CLI: foreign and recurring events need --force', () => {
  const { home, run } = sandbox();
  const ics = path.join(home, 'cal.ics');
  fs.writeFileSync(ics, FOREIGN);
  run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `calendar_file=${ics}`, '--set', 'timezone=America/New_York', '--set', 'permission_manage_calendar=auto');
  assert.equal(run('ics', 'delete', 'long-1').code, 4);
  assert.equal(run('ics', 'update', 'class-1', '--summary', 'Renamed', '--force').code, 0, 'recurring + foreign with force');
  const r = run('ics', 'delete', 'long-1', '--force');
  assert.equal(r.code, 0, r.err);
  const now = fs.readFileSync(ics, 'utf8');
  assert.ok(!now.includes('UID:long-1'));
  assert.ok(now.includes('SUMMARY:Renamed') && now.includes('SEQUENCE:1'));
  assert.ok(now.includes('SUMMARY:EEL 3701 (moved)'), 'override untouched');
  assert.ok(now.includes('X-APPLE-CUSTOM:keep-me'), 'unknown props kept on patched event');
});

for (const mode of ['folders', 'tags']) {
  test(`CLI: notes + views work with organize_by=${mode}`, () => {
    const { home, run } = sandbox();
    run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `organize_by=${mode}`, '--set', 'timezone=America/New_York');
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date());
    const f1 = run('note', 'new', '--type', 'followup', '--title', 'Send slides to Jane', '--field', 'kind=promise', '--field', `due=${today}`, '--field', 'counterpart=[[Jane Doe]]');
    assert.equal(f1.code, 0, f1.err);
    run('note', 'new', '--type', 'followup', '--title', 'Send slides to Jane'); // duplicate title
    run('note', 'new', '--type', 'person', '--title', 'Jane Doe', '--field', `birthday=${today.slice(5)}`, '--field', 'cadence_days=30', '--field', 'last_contact=2026-01-01');
    run('note', 'new', '--type', 'expense', '--title', 'Lunch with Jane', '--field', 'amount=42.5', '--field', 'category=Food', '--field', `date=${today}`, '--field', 'reimbursable=true');
    const due = run('followups', 'due').json;
    assert.equal(due.due.length, 1);
    assert.equal(due.due[0].kind, 'promise');
    assert.equal(run('find', '--type', 'followup').json.length, 2);
    const people = run('people', 'due').json;
    assert.equal(people.birthdays.length, 1);
    assert.equal(people.reconnect.length, 1);
    const exp = run('expenses', 'summary').json;
    assert.equal(exp.categories[0].spent, 42.5);
    assert.equal(exp.reimbursable_outstanding, 42.5);
    run('note', 'set', due.due[0].path, 'status=done');
    assert.equal(run('followups', 'due').json.due.length, 0);
    const root = path.join(home, 'V', 'Secretary');
    const files = fs.readdirSync(root, { recursive: true }).map(String);
    if (mode === 'tags') {
      assert.ok(files.includes('Send slides to Jane.md') && files.includes('Send slides to Jane 2.md'));
      const fm = readNoteText(fs.readFileSync(path.join(root, 'Jane Doe.md'), 'utf8')).data;
      assert.deepEqual(fm.tags, ['secretary/person']);
    } else {
      assert.ok(files.includes(path.join('Follow-ups', 'Send slides to Jane.md')));
      assert.ok(files.includes(path.join('Expenses', today.slice(0, 7), 'Lunch with Jane.md')));
    }
    const brief = run('briefing-data').json;
    assert.equal(brief.people.birthdays.length, 1);
  });
}

test('CLI: refuses to edit files outside the vault', () => {
  const { home, run } = sandbox();
  run('init', '--non-interactive', '--vault', path.join(home, 'V'));
  fs.writeFileSync(path.join(home, 'outside.md'), '---\na: 1\n---\n');
  const r = run('note', 'set', path.join(home, 'outside.md'), 'a=2');
  assert.equal(r.code, 1);
  assert.match(r.err, /outside the vault/);
});

test('CLI: publish template refuses shell metacharacters', () => {
  const { home, run } = sandbox();
  const ics = path.join(home, 'cal.ics'); fs.writeFileSync(ics, FOREIGN);
  run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `calendar_file=${ics}`, '--set', 'calendar_bucket=b$(id)', '--set', 'calendar_key=k');
  const r = run('ics', 'publish', '--dry-run');
  assert.equal(r.code, 1);
  assert.match(r.err, /metacharacters/);
});

test('CLI: key+=value builds lists; missing property matches false', () => {
  const { home, run } = sandbox();
  run('init', '--non-interactive', '--vault', path.join(home, 'V'));
  const r = run('note', 'new', '--type', 'meeting', '--title', '2026-11-10 Sync', '--field', 'attendees+=[[Jane Doe]]', '--field', 'attendees+=[[Sam Lee]]');
  assert.equal(r.code, 0, r.err);
  const data = readNoteText(fs.readFileSync(r.json.absolute, 'utf8')).data;
  assert.deepEqual(data.attendees, ['[[Jane Doe]]', '[[Sam Lee]]']);
  run('note', 'new', '--type', 'expense', '--title', 'A', '--field', 'amount=5', '--field', 'reimbursable=true');
  assert.equal(run('find', '--type', 'expense', '--where', 'reimbursable=true', '--where', 'reimbursed=false').json.length, 1);
});

test('skills follow the Agent Skills spec', () => {
  const root = path.join(here, '..', 'skills');
  for (const dir of fs.readdirSync(root)) {
    const text = fs.readFileSync(path.join(root, dir, 'SKILL.md'), 'utf8');
    const { data, body } = readNoteText(text);
    assert.equal(data.name, dir, `${dir}: name must match folder`);
    assert.match(data.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(data.name.length <= 64);
    assert.ok(data.description && data.description.length <= 1024, `${dir}: description length ${data.description?.length}`);
    assert.ok(body.split('\n').length < 500, `${dir}: body too long`);
    for (const m of body.matchAll(/\]\((references\/[^)]+)\)/g)) assert.ok(fs.existsSync(path.join(root, dir, m[1])), `${dir}: missing ${m[1]}`);
  }
});

test('guard: classifies MCP tool calls into gated actions', () => {
  const cases = [
    ['mcp__claude_ai_Gmail__send_email', {}, 'send_email'],
    ['mcp__claude_ai_Gmail__create_draft', {}, null],
    ['mcp__claude_ai_Gmail__search_threads', {}, null],
    ['mcp__gmail__reply_to_thread', {}, 'send_email'],
    ['mcp__outlook__send_mail', {}, 'send_email'],
    ['mcp__claude_ai_Google_Calendar__create_event', { summary: 'x' }, 'manage_calendar'],
    ['mcp__claude_ai_Google_Calendar__create_event', { attendees: ['a@b.com'] }, 'send_invites'],
    ['mcp__claude_ai_Google_Calendar__list_events', {}, null],
    ['mcp__google-calendar__delete_event', {}, 'manage_calendar'],
    ['mcp__google-calendar__respond_to_event', {}, 'send_invites'],
    ['mcp__outlook__create_calendar_event', { attendees: [] }, 'manage_calendar'],
    ['mcp__claude_ai_Slack__slack_send_message', {}, 'contact_people'],
    ['mcp__slack__chat_post_message', {}, 'contact_people'],
    ['mcp__slack__search_messages', {}, null],
    ['mcp__twilio__send_sms', {}, 'contact_people'],
    ['mcp__github__create_issue', {}, null],
    ['mcp__memory__create_entities', {}, null],
    ['Bash', {}, null],
  ];
  for (const [name, input, want] of cases) assert.equal(classify(name, input), want, name);
  assert.equal(decide('send_email', 'auto'), null);
  assert.equal(decide('send_email', 'ask').permissionDecision, 'ask');
  assert.equal(decide('send_email', 'off').permissionDecision, 'deny');
  assert.equal(decide('send_email', null).permissionDecision, 'deny');
});

test('guard hook: end to end over stdin', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-guard-'));
  const env = { ...process.env, HOME: home, SECRETARY_CONFIG: '' };
  const GUARD = path.join(here, '..', 'hooks', 'guard.mjs');
  const hook = (payload) => {
    const r = spawnSync(process.execPath, [GUARD], { env, input: JSON.stringify(payload), encoding: 'utf8' });
    assert.equal(r.status, 0);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
  };
  const send = { hook_event_name: 'PreToolUse', tool_name: 'mcp__claude_ai_Gmail__send_email', tool_input: { to: 'x@y.com' } };
  assert.equal(hook(send), null, 'no config -> stays out of the way');
  spawnSync(process.execPath, [SEC, 'init', '--non-interactive', '--vault', path.join(home, 'V')], { env });
  assert.equal(hook(send).permissionDecision, 'deny');
  assert.match(fs.readFileSync(path.join(home, 'V', 'Secretary', 'Log.md'), 'utf8'), /blocked by guard/);
  assert.equal(hook({ ...send, tool_name: 'mcp__claude_ai_Gmail__create_draft' }), null);
  assert.equal(hook({ ...send, tool_name: 'mcp__claude_ai_Google_Calendar__create_event', tool_input: {} }).permissionDecision, 'ask');
  spawnSync(process.execPath, [SEC, 'init', '--non-interactive', '--set', 'permission_send_email=auto'], { env });
  assert.equal(hook(send), null, 'auto -> defer to normal permissions');
  fs.writeFileSync(path.join(home, '.claude-secretary.json'), '{broken');
  assert.equal(hook(send).permissionDecision, 'deny', 'unreadable config fails closed');
  assert.equal(hook({ tool_name: 'mcp__github__create_issue', tool_input: {} }), null);
});

test('dashboard: briefing lead paragraph skips headings and lists', () => {
  assert.equal(leadParagraph('# Briefing\n\n## Today\n- a\n- b\n\nTwo things need you:\nreply to [[Marcus Lee|Marcus]] **now**.\n\nMore.'), 'Two things need you: reply to Marcus now.');
  assert.equal(leadParagraph('## Only headings\n- list'), null);
});

test('dashboard: briefing body, triage buckets, deadlines and event links', () => {
  assert.equal(briefingRest('# Thursday\n\nTwo things today.\n\n## Top priorities\n1. a'), '## Top priorities\n1. a');
  assert.equal(briefingRest('# Thursday\n\n## Top priorities\n1. a'), '## Top priorities\n1. a', 'no lead: body kept whole');

  const buckets = triageBuckets([
    '# Triage', '', 'Three need you.', '',
    '## 🔴 Urgent (1)', '| Sender | Subject | Summary | Action |', '|---|---|---|---|', '| **[[Jane Doe|Jane]]** | Q3 plan | Sign-off by Fri | Drafted |', '',
    '## ✉️ Reply', '- Landlord: lease renewal', '- Sam: lunch?', '',
    '## 🗑️ Archive', '14 newsletters and promos.', '', '## Notes', '- not a bucket',
  ].join('\n'));
  assert.deepEqual(buckets.map((b) => [b.name, b.count]), [['Urgent', 1], ['Reply', 2], ['Archive', 14]]);
  assert.deepEqual(buckets[0].items[0], { from: 'Jane', subject: 'Q3 plan', summary: 'Sign-off by Fri', action: 'Drafted' });

  // Canvas: all-day assignment = due 11:59 pm; zero-length timed event = due at that time
  assert.equal(deadlineOf({ uid: 'event-assignment-1', allDay: true, start: '2026-11-12', end: '2026-11-13' }), '2026-11-12T23:59');
  assert.equal(deadlineOf({ uid: 'event-assignment-2', allDay: false, start: '2026-11-12T15:00', end: '2026-11-12T15:00' }), '2026-11-12T15:00');
  assert.equal(deadlineOf({ uid: 'x', allDay: false, start: '2026-11-12T09:00', end: '2026-11-12T09:00' }), '2026-11-12T09:00');
  assert.equal(deadlineOf({ uid: 'holiday', allDay: true, start: '2026-11-26', end: '2026-11-27' }), null);
  assert.equal(deadlineOf({ uid: 'x', allDay: false, start: '2026-11-12T09:00', end: '2026-11-12T10:00' }), null);

  assert.deepEqual(eventLinks({ url: 'https://canvas.example/cal#a1', description: 'Join: https://ufl.zoom.us/j/123 now' }), { link: 'https://canvas.example/cal#a1', join: 'https://ufl.zoom.us/j/123' });
  assert.deepEqual(eventLinks({ location: 'https://meet.google.com/abc-defg-hij' }), { link: undefined, join: 'https://meet.google.com/abc-defg-hij' });
  assert.deepEqual(eventLinks({ url: 'javascript:alert(1)', location: 'Room 101' }), { link: undefined, join: undefined });
  assert.equal(cleanDescription('------\nUnit 3\n------\n\n\n\nRead ch. 4'), 'Unit 3\n\nRead ch. 4');
  assert.equal(cleanDescription(''), undefined);
});

test('dashboard server: read-only API, localhost only, no path escapes', async () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${path.join(home, 'cal.ics')}`).code, 0);
  run('note', 'new', '--type', 'draft', '--title', 'Re lease', '--field', 'status=draft', '--field', 'subject=Re: lease');
  run('note', 'new', '--type', 'draft', '--title', 'Old one', '--field', 'status=sent');
  run('note', 'new', '--type', 'briefing', '--title', 'Briefing 2026-11-10', '--body', '## Today\n\nYour afternoon is open.');
  run('log', '--action', 'send_email', '--target', 'mcp__x__send_email', '--summary', 'blocked by guard', '--status', 'blocked');
  run('note', 'new', '--type', 'triage', '--title', 'Triage 2026-11-10T0815', '--body', '## 🔴 Urgent\n| From | Subject | Summary |\n|---|---|---|\n| Jane | Q3 | Sign-off |');
  run('note', 'new', '--type', 'meeting', '--title', '2026-11-10 Standup', '--field', 'event_uid=standup-1', '--field', 'status=prep');
  run('note', 'new', '--type', 'followup', '--title', 'Send notes to Sam', '--field', 'source=[[2026-11-10 Standup]]', '--field', 'due=2026-11-11');
  fs.writeFileSync(path.join(home, 'cal.ics'), ['BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:event-assignment-9', 'DTSTART;VALUE=DATE:20261110', 'SUMMARY:HW7 [PHY2048]', 'URL;VALUE=URI:https://canvas.example/cal', 'DESCRIPTION:------\\nDo problems 1-5', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:standup-1', 'DTSTART;TZID=America/New_York:20261110T093000', 'DTEND;TZID=America/New_York:20261110T094500', 'SUMMARY:Standup', 'LOCATION:https://acme.zoom.us/j/42', 'END:VEVENT',
    'END:VCALENDAR', ''].join('\r\n'));
  const ui = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-'));
  fs.writeFileSync(path.join(ui, 'index.html'), 'home'); fs.writeFileSync(path.join(ui, 'inbox.html'), 'inbox'); fs.writeFileSync(path.join(ui, '404.html'), 'missing');
  fs.writeFileSync(path.join(home, 'secret.txt'), 'nope');
  const getConfig = () => { const prev = process.env.HOME; process.env.HOME = home; try { return loadConfig(); } finally { process.env.HOME = prev; } };
  const server = createServer({ uiDir: ui, getConfig });
  const port = await listen(server, 0);
  const get = (p, headers = {}) => fetch(`http://127.0.0.1:${port}${p}`, { headers });
  try {
    assert.equal(await (await get('/')).text(), 'home');
    assert.equal(await (await get('/inbox')).text(), 'inbox');
    const miss = await get('/nope'); assert.equal(miss.status, 404); assert.equal(await miss.text(), 'missing');
    assert.equal(resolveStatic(ui, '/%2e%2e/secret.txt'), null);
    assert.equal(resolveStatic(ui, '/../secret.txt'), null);
    const rebind = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/api/home', headers: { host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject));
    assert.equal(rebind, 403);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/home`, { method: 'POST' })).status, 405);
    assert.equal((await get('/api/home?date=x')).status, 400);
    const res = await get('/api/home?date=2026-11-10');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    const d = await res.json();
    assert.equal(d.date, '2026-11-10');
    assert.deepEqual(d.drafts.map((x) => x.subject), ['Re: lease']);
    assert.equal(d.briefing.summary, 'Your afternoon is open.');
    assert.equal(d.permissions.send_email, 'off');
    assert.ok(Array.isArray(d.events));
    const hw = d.events.find((e) => e.uid === 'event-assignment-9');
    assert.equal(hw.deadline, true); assert.equal(hw.due, '2026-11-10T23:59'); assert.equal(hw.busy, false);
    assert.equal(hw.link, 'https://canvas.example/cal'); assert.equal(hw.description, 'Do problems 1-5');
    const standup = d.events.find((e) => e.uid === 'standup-1');
    assert.equal(standup.join, 'https://acme.zoom.us/j/42');
    assert.equal(standup.meeting.title, '2026-11-10 Standup');
    assert.deepEqual(standup.tasks.map((x) => x.title), ['Send notes to Sam']);
    assert.deepEqual(d.triage.buckets, [{ name: 'Urgent', count: 1, items: [{ from: 'Jane', subject: 'Q3', summary: 'Sign-off' }] }]);
    assert.ok(isLocalHost('localhost:7410') && isLocalHost('127.0.0.1') && !isLocalHost('localhost.evil.com'));
  } finally { server.close(); }
});

test('CLI note fields: inline lists keep wikilinks and drop quotes', () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V')).code, 0);
  const r = run('note', 'new', '--type', 'meeting', '--title', 'M',
    '--field', 'attendees=["[[Jane Doe]]", "[[Sam Lee|Sam]]"]', '--field', 'others=[[[A]], [[B|x, y]]]',
    '--field', 'aliases=[Jane, jane@acme.com]', '--field', 'counterpart=[[Jane Doe]]');
  assert.equal(r.code, 0, r.err);
  const { data } = readNoteText(fs.readFileSync(r.json.absolute, 'utf8'));
  assert.deepEqual(data.attendees, ['[[Jane Doe]]', '[[Sam Lee|Sam]]']);
  assert.deepEqual(data.others, ['[[A]]', '[[B|x, y]]']);
  assert.deepEqual(data.aliases, ['Jane', 'jane@acme.com']);
  assert.equal(data.counterpart, '[[Jane Doe]]');
});

test('people upsert: creates correspondents, refreshes known people, skips machines and self', () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'my_emails=[me@x.com]').code, 0);
  run('note', 'new', '--type', 'person', '--title', 'Jane Doe', '--field', 'email=jane@acme.com', '--field', 'org=Acme Corp', '--field', 'last_contact=2026-11-01');
  run('note', 'new', '--type', 'person', '--title', 'Ana Ruiz');
  const people = (...extra) => {
    const r = spawnSync(process.execPath, [SEC, 'people', 'upsert', '--stdin', ...extra], {
      env: { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '' }, encoding: 'utf8',
      input: JSON.stringify([
        { email: 'Sam@Globex.com', name: 'Lee, Sam', date: '2026-11-10', org: 'Globex', bio: 'Designer at Globex;\n works with the user on the launch.' },
        { email: 'sam@globex.com', name: 'Sam Lee', date: '2026-11-12' },
        { email: 'jane@acme.com', name: 'Jane', date: '2026-10-01', org: 'Other' },
        { email: 'jane.doe@gmail.com', name: 'Jane Doe', date: '2026-11-13' },
        { email: 'ana@ruiz.dev', name: 'Ana Ruiz', date: '2026-11-11' },
        { email: 'no-reply@github.com', name: 'GitHub' },
        { email: 'billing+eu@stripe.com', name: 'Stripe' },
        { email: 'ME@x.com', name: 'Me' },
        { email: 'who@x.com' },
        { email: 'not-an-email', name: 'X' },
      ]),
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const dry = people('--dry-run');
  assert.equal(dry.counts.created, 1);
  assert.equal(findIn(home, 'Sam Lee'), null, 'dry run writes nothing');

  const res = people();
  assert.deepEqual(res.results.map((x) => [x.email, x.status, x.reason]), [
    ['sam@globex.com', 'created', undefined], ['sam@globex.com', 'updated', undefined], ['jane@acme.com', 'unchanged', undefined],
    ['jane.doe@gmail.com', 'review', res.results[3].reason], ['ana@ruiz.dev', 'updated', undefined],
    ['no-reply@github.com', 'skipped', 'automated'], ['billing+eu@stripe.com', 'skipped', 'automated'], ['me@x.com', 'skipped', 'self'],
    ['who@x.com', 'skipped', 'no_name'], ['not-an-email', 'skipped', 'invalid_email'],
  ]);
  const sam = readNoteText(fs.readFileSync(findIn(home, 'Sam Lee'), 'utf8')).data;
  assert.deepEqual([sam.email, sam.org, sam.last_contact, sam.source], ['sam@globex.com', 'Globex', '2026-11-12', 'email']);
  assert.equal(sam.bio, 'Designer at Globex; works with the user on the launch.');
  const keep = run('people', 'upsert', '--email', 'sam@globex.com', '--date', '2026-11-01', '--bio', 'Something else');
  assert.equal(keep.json.results[0].status, 'unchanged', 'an existing bio is never overwritten');
  const bioOnly = run('people', 'upsert', '--email', 'ana@ruiz.dev', '--bio', 'Met at the conference.');
  assert.deepEqual(bioOnly.json.results[0].changes, ['bio'], 'no --date leaves last_contact alone');
  const fresh = run('people', 'upsert', '--email', 'new.person@corp.com', '--name', 'New Person');
  assert.equal(readNoteText(fs.readFileSync(findIn(home, 'New Person'), 'utf8')).data.last_contact, undefined);
  const jane = readNoteText(fs.readFileSync(findIn(home, 'Jane Doe'), 'utf8')).data;
  assert.deepEqual([jane.org, jane.last_contact], ['Acme Corp', '2026-11-01'], 'never overwrites or moves last_contact back');
  const ana = readNoteText(fs.readFileSync(findIn(home, 'Ana Ruiz'), 'utf8')).data;
  assert.deepEqual([ana.email, ana.aliases, ana.last_contact], ['ana@ruiz.dev', ['ana@ruiz.dev'], '2026-11-11']);

  const ok = run('people', 'upsert', '--email', 'jane.doe@gmail.com', '--name', 'Jane Doe', '--date', '2026-11-13', '--confirmed');
  assert.equal(ok.json.results[0].status, 'updated');
  const jane2 = readNoteText(fs.readFileSync(findIn(home, 'Jane Doe'), 'utf8')).data;
  assert.deepEqual([jane2.email, jane2.aliases, jane2.last_contact], ['jane@acme.com', ['jane.doe@gmail.com'], '2026-11-13']);
});

test('people: automated, shared and bulk-mail senders are not people', async () => {
  const { isAutomatedAddress, cleanName } = await import('../skills/secretary/scripts/lib/people.mjs');
  for (const [e, n] of [['fdmsupport@printer.com'], ['x9f2@email.helpdesk.io'], ['credentials@mail.school.com'], ['contactus@clinic.com'],
    ['stokeshiring@agency.gov'], ['app_scheduling@agency.gov'], ['applicant_pre_screen@agency.gov'], ['official@shop.com'],
    ['a.person@vendor.com', 'Support'], ['desk@clinic.com', '_CONTACTUS'], ['ops@acme.com', 'Acme Team']]) {
    assert.ok(isAutomatedAddress(e, n), e);
  }
  for (const e of ['jane.doe@acme.com', 'alec.schenning@civsail.com', 'romanmiller@ufl.edu', 'dylan.keller6205@gmail.com', 'teammate@x.com']) {
    assert.ok(!isAutomatedAddress(e, 'Jane Doe'), e);
  }
  assert.equal(cleanName('Dempsey, Brian'), 'Brian Dempsey');
  assert.equal(cleanName('jane@acme.com'), null);
});

function findIn(home, title) {
  const f = path.join(home, 'V', 'Secretary', 'People', `${title}.md`);
  return fs.existsSync(f) ? f : null;
}

test('dashboard server: contacts list links follow-ups and meetings to people', async () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`).code, 0);
  run('note', 'new', '--type', 'person', '--title', 'Jane Doe', '--field', 'aliases=[Jane, jane@acme.com]', '--field', 'org=Acme',
    '--field', 'last_contact=2020-01-01', '--field', 'cadence_days=30', '--field', 'birthday=05-04', '--body', 'Met at the offsite.\n\n- 2026-11-01 prefers mornings');
  run('note', 'new', '--type', 'person', '--title', 'adam Ng');
  run('note', 'new', '--type', 'followup', '--title', 'Send Jane the deck', '--field', 'kind=promise', '--field', 'counterpart=[[Jane Doe|Jane]]', '--field', 'due=2020-02-01');
  run('note', 'new', '--type', 'followup', '--title', 'Old', '--field', 'counterpart=[[Jane Doe]]', '--field', 'status=done');
  run('note', 'new', '--type', 'meeting', '--title', '2026-11-07 Standup', '--field', 'date=2026-11-07T09:00', '--field', 'attendees=["[[Jane]]", "[[Sam Lee]]"]');
  const getConfig = () => { const prev = process.env.HOME; process.env.HOME = home; try { return loadConfig(); } finally { process.env.HOME = prev; } };
  const server = createServer({ uiDir: home, getConfig });
  const port = await listen(server, 0);
  try {
    const d = await (await fetch(`http://127.0.0.1:${port}/api/contacts`)).json();
    assert.deepEqual(d.people.map((p) => p.name), ['adam Ng', 'Jane Doe']);
    const jane = d.people[1];
    assert.equal(jane.org, 'Acme');
    assert.equal(jane.reconnect_due, '2020-01-31');
    assert.ok(jane.overdue_days > 0);
    assert.match(jane.next_birthday, /-05-04$/);
    assert.deepEqual(jane.followups.map((f) => [f.title, f.overdue]), [['Send Jane the deck', true]]);
    assert.deepEqual(jane.meetings.map((m) => m.date), ['2026-11-07']);
    assert.match(jane.notes, /prefers mornings/);
    assert.equal(d.people[0].overdue_days, null);
  } finally { server.close(); }
});
test('dashboard server: inbox shows triage, drafts, email follow-ups and the outbound log', async () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`).code, 0);
  const getConfig = () => { const prev = process.env.HOME; process.env.HOME = home; try { return loadConfig(); } finally { process.env.HOME = prev; } };
  const server = createServer({ uiDir: home, getConfig });
  const port = await listen(server, 0);
  const inbox = async () => (await fetch(`http://127.0.0.1:${port}/api/inbox`)).json();
  try {
    const empty = await inbox();
    assert.equal(empty.triage, null);
    assert.deepEqual([empty.history, empty.drafts, empty.followups.owe, empty.followups.waiting, empty.blocked, empty.sent], [[], [], [], [], [], []]);
    assert.equal(empty.permissions.send_email, 'off');

    const rows = Array.from({ length: 7 }, (_, i) => `| Sam | Thread ${i} | Needs a yes | Drafted reply |`).join('\n');
    run('note', 'new', '--type', 'triage', '--title', 'Triage 2020-01-01T0800', '--body', '## 🗑️ Archive (3)\n\n3 newsletters.');
    run('note', 'new', '--type', 'triage', '--title', 'Triage 2020-01-02T0800',
      '--body', `Two things need you today.\n\n## 🔴 Urgent\n| From | Subject | Summary | Action taken |\n|---|---|---|---|\n| Jane | Q3 | Sign-off | Draft in Gmail |\n\n## ✉️ Reply\n| Sender | Subject | Summary | Action |\n|---|---|---|---|\n${rows}\n\n## 🗑️ Archive\nArchive: 14 newsletters`);
    run('note', 'new', '--type', 'draft', '--title', 'Re Q3', '--field', 'status=draft', '--field', 'to=jane@acme.com', '--field', 'subject=Re: Q3', '--field', 'in_reply_to=Q3');
    run('note', 'new', '--type', 'draft', '--title', 'Gone', '--field', 'status=discarded');
    run('note', 'new', '--type', 'followup', '--title', 'Send Jane the deck', '--field', 'kind=promise', '--field', 'counterpart=[[Jane Doe|Jane]]', '--field', 'due=2020-01-03', '--field', 'source=email: Q3 plan');
    run('note', 'new', '--type', 'followup', '--title', 'Contract from Sam', '--field', 'kind=waiting_on', '--field', 'counterpart=[[Sam Lee]]', '--field', 'source=email: Contract');
    run('note', 'new', '--type', 'followup', '--title', 'Not from mail', '--field', 'kind=promise', '--field', 'source=[[2026-11-10 Standup]]');
    run('note', 'new', '--type', 'followup', '--title', 'Done one', '--field', 'kind=waiting_on', '--field', 'status=done', '--field', 'source=email: old');
    run('log', '--action', 'send_email', '--target', 'mcp__claude_ai_Gmail__send_message', '--summary', 'blocked by guard', '--status', 'blocked');
    run('log', '--action', 'send_email', '--target', 'jane@acme.com', '--summary', 'Re: Q3');
    run('log', '--action', 'manage_calendar', '--target', 'cal', '--summary', 'moved standup');

    const d = await inbox();
    assert.equal(d.triage.title, 'Triage 2020-01-02T0800');
    assert.equal(d.triage.summary, 'Two things need you today.');
    assert.deepEqual(d.triage.buckets.map((b) => [b.name, b.count, b.items.length]), [['Urgent', 1, 1], ['Reply', 7, 7], ['Archive', 14, 0]]);
    assert.deepEqual(d.triage.buckets[0].items[0], { from: 'Jane', subject: 'Q3', summary: 'Sign-off', action: 'Draft in Gmail' });
    assert.deepEqual(d.history.map((h) => [h.title, h.counts]), [['Triage 2020-01-01T0800', [{ name: 'Archive', count: 3 }]]]);
    assert.deepEqual(d.drafts.map((x) => [x.subject, x.to, x.in_reply_to]), [['Re: Q3', 'jane@acme.com', 'Q3']]);
    assert.deepEqual(d.followups.owe.map((f) => [f.title, f.counterpart, f.thread, f.overdue]), [['Send Jane the deck', 'Jane', 'Q3 plan', true]]);
    assert.deepEqual(d.followups.waiting.map((f) => [f.title, f.counterpart, f.due]), [['Contract from Sam', 'Sam Lee', null]]);
    assert.deepEqual(d.blocked.map((r) => r.target), ['mcp__claude_ai_Gmail__send_message']);
    assert.deepEqual(d.sent.map((r) => r.summary), ['Re: Q3']);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/inbox`, { method: 'POST' })).status, 405);
  } finally { server.close(); }
});

test('schedule: jobs, claude args and job files come from settings', () => {
  const st = { ...defaultSettings(), briefing_evening: '', briefing_days: ['Mon', 'sun', 'mon'] };
  const jobs = briefingJobs(st);
  assert.deepEqual(jobs, [{ kind: 'morning', time: '07:30', hour: 7, minute: 30, weekdays: [0, 1] }]);
  assert.equal(briefingJobs({ ...st, briefing_days: [] }).length, 0);
  assert.deepEqual(claudeArgs('evening', st), ['-p', '/secretary:briefing evening scheduled', '--permission-mode', 'dontAsk', '--allowedTools', 'Bash(sec *)']);
  assert.throws(() => claudeArgs('morning', { ...st, briefing_allowed_tools: ["x'; rm -rf ~; '"] }), /aren't allowed/);
  const ctx = { claude: '/usr/local/bin/claude', cwd: '/v/Secretary', settings: st };
  const line = cronLine(jobs[0], ctx);
  assert.match(line, /^30 7 \* \* 0,1 cd '\/v\/Secretary' && /);
  assert.match(line, /'-p' '\/secretary:briefing morning scheduled'/);
  assert.match(line, /# claude-secretary briefing morning$/);
  assert.throws(() => cronLine(jobs[0], { ...ctx, cwd: "/v/it's" }), /crontab/);
  const xmlText = plist(jobs[0], { ...ctx, cwd: '/v/A&B' });
  assert.match(xmlText, /<string>com\.cwnaze\.claude-secretary\.briefing\.morning<\/string>/);
  assert.match(xmlText, /<string>\/v\/A&amp;B<\/string>/);
  assert.equal((xmlText.match(/<key>Weekday<\/key>/g) || []).length, 2);
});

test('CLI: briefing settings, schedule dry run and evening recap', () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', 'briefing_evening=off').code, 0);
  assert.equal(loadConfigIn(home).settings.briefing_evening, '');
  let r = run('init', '--non-interactive', '--set', 'briefing_morning=7am');
  assert.equal(r.code, 1); assert.match(r.err, /briefing_morning must be HH:MM/);
  r = run('init', '--non-interactive', '--set', 'briefing_days=mon,funday');
  assert.equal(r.code, 1); assert.match(r.err, /funday/);
  assert.equal(run('init', '--non-interactive', '--set', "briefing_allowed_tools=Bash(sec *),mcp__x'y").code, 1);

  const show = run('schedule').json;
  assert.deepEqual(show.wanted.map((j) => j.kind), ['morning']);
  const env = (sched) => spawnSync(process.execPath, [SEC, 'schedule', 'install', '--dry-run', '--claude', '/usr/local/bin/claude'], { env: { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', SECRETARY_SCHEDULER: sched }, encoding: 'utf8' });
  const cron = JSON.parse(env('cron').stdout);
  assert.equal(cron.dry_run, true); assert.equal(cron.lines.length, 1);
  const ld = JSON.parse(env('launchd').stdout);
  assert.ok(ld.files[0].file.startsWith(path.join(home, 'Library', 'LaunchAgents')));
  assert.equal(env('none').status, 1, 'unsupported platforms refuse');
  assert.ok(!fs.existsSync(path.join(home, 'Library')), 'dry run writes nothing');

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date());
  run('note', 'new', '--type', 'followup', '--title', 'Ship it', '--field', 'status=done', '--field', `completed=${today}`);
  run('note', 'new', '--type', 'followup', '--title', 'Old', '--field', 'status=done', '--field', 'completed=2020-01-01');
  run('note', 'new', '--type', 'briefing', '--title', `Briefing ${today}`, '--field', `date=${today}`, '--field', 'kind=morning');
  run('log', '--action', 'calendar_add', '--target', 'Lunch');
  const recap = run('briefing-data', '--recap').json.recap;
  assert.deepEqual(recap.completed.map((x) => x.title), ['Ship it']);
  assert.deepEqual(recap.created.map((x) => x.title).sort(), ['Old', 'Ship it'], 'briefings are not listed as new work');
  assert.ok(recap.log.some((x) => x.action === 'calendar_add'));
  assert.equal(run('briefing-data').json.recap, undefined);
  assert.equal(run('briefing-data', '--date', 'tomorrow').json.date > today, true);
  assert.equal(run('find', '--type', 'briefing', '--where', `date=${today}`, '--where', 'kind=morning').json.length, 1);
});

function loadConfigIn(home) { const prev = process.env.HOME; process.env.HOME = home; try { return loadConfig(); } finally { process.env.HOME = prev; } }

// A temp HOME with a fake `claude` on PATH that logs its arguments, for `claude-secretary uninstall`.
function uninstallSandbox(...initArgs) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-uninstall-'));
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  const calls = path.join(home, 'calls.log');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "$*" >> "${calls}"\necho 9.9.9\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const CLI = path.join(here, '..', 'cli', 'claude-secretary.mjs');
  const cli = (...args) => spawnSync(process.execPath, [CLI, 'uninstall', ...args], { env, encoding: 'utf8', input: '' });
  const sec = (...args) => spawnSync(process.execPath, [SEC, ...args], { env, encoding: 'utf8' });
  sec('init', '--non-interactive', '--vault', path.join(home, 'V'), ...initArgs);
  return { home, calls, cli, sec };
}

test('CLI uninstall: removes plugin and marketplace, purges only with consent, never the vault', () => {
  const { home, calls, cli } = uninstallSandbox();
  const pointer = path.join(home, '.claude-secretary.json');
  const cache = path.join(home, '.cache', 'claude-secretary');
  fs.mkdirSync(path.join(cache, 'backups'), { recursive: true });

  let r = cli();
  assert.equal(r.status, 0, r.stderr);
  const log = fs.readFileSync(calls, 'utf8');
  assert.match(log, /plugin uninstall secretary@cwnaze --scope user/);
  assert.match(log, /plugin marketplace remove cwnaze --scope user/);
  assert.ok(fs.existsSync(pointer) && fs.existsSync(cache), 'no purge without --purge');

  fs.rmSync(calls);
  r = cli('--keep-marketplace', '--scope', 'project');
  assert.equal(r.status, 0);
  assert.doesNotMatch(fs.readFileSync(calls, 'utf8'), /marketplace remove/);
  assert.match(fs.readFileSync(calls, 'utf8'), /--scope project/);

  fs.rmSync(calls);
  r = cli('--purge');
  assert.equal(r.status, 1, 'non-interactive --purge needs --yes');
  assert.match(r.stderr, /--yes/);
  assert.ok(!fs.existsSync(calls), 'refused before doing anything');
  assert.ok(fs.existsSync(pointer));

  r = cli('--purge', '--yes');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(pointer) && !fs.existsSync(cache));
  assert.ok(fs.existsSync(path.join(home, 'V', 'Secretary', 'Settings.md')), 'vault untouched');
});

test('CLI uninstall: --remove-vault deletes only the secretary folder, --remove-ics the calendar file', () => {
  for (const mode of ['folders', 'tags']) {
    const { home, cli, sec } = uninstallSandbox('--set', `organize_by=${mode}`);
    const vault = path.join(home, 'V'); const ics = path.join(home, 'cal.ics');
    sec('init', '--non-interactive', '--set', `calendar_file=${ics}`);
    fs.writeFileSync(ics, 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n');
    sec('note', 'new', '--type', 'expense', '--title', 'Coffee', '--field', 'date=2026-11-10', '--field', 'amount=4');
    sec('note', 'new', '--type', 'person', '--title', 'Ana');
    fs.writeFileSync(path.join(vault, 'My note.md'), 'mine');

    let r = cli('--remove-vault');
    assert.equal(r.status, 1, 'non-interactive delete needs --yes');
    assert.ok(fs.existsSync(path.join(vault, 'Secretary', 'Settings.md')));

    r = cli('--remove-ics', '--yes');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(ics));
    assert.ok(fs.existsSync(path.join(vault, 'Secretary', 'Settings.md')), `${mode}: --remove-ics leaves the vault`);

    r = cli('--remove-vault', '--purge', '--yes');
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(vault, 'Secretary')), `${mode}: secretary folder removed recursively`);
    assert.equal(fs.readFileSync(path.join(vault, 'My note.md'), 'utf8'), 'mine', 'notes outside the secretary folder survive');
    assert.ok(!fs.existsSync(path.join(home, '.claude-secretary.json')));
  }

  const { home, cli } = uninstallSandbox();
  fs.writeFileSync(path.join(home, '.claude-secretary.json'), JSON.stringify({ vault: path.join(home, 'V'), root: '.' }));
  const r = cli('--remove-vault', '--yes');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Refusing/);
  assert.ok(fs.existsSync(path.join(home, 'V')), 'never deletes the vault itself');
  assert.equal(cli('--remove-vault', '--purge', '--yes').status, 1);
  assert.equal(uninstallSandbox().cli('--remove-ics', '--yes').status, 0, 'no calendar_file: nothing to delete');
});

test('plugin manifests are consistent', () => {
  const root = path.join(here, '..');
  const plugin = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  const market = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'marketplace.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(market.plugins[0].name, plugin.name);
  assert.equal(plugin.version, pkg.version, 'plugin.json and package.json versions must match');
  assert.ok(!/^(claude|anthropic)/.test(plugin.name), 'reserved prefix');
  const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(hooks.hooks.PreToolUse[0].matcher, 'mcp__.*');
  const st = fs.statSync(path.join(root, 'bin', 'sec'));
  assert.ok(st.mode & 0o111, 'bin/sec must be executable');
  const r = spawnSync(path.join(root, 'bin', 'sec'), ['help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
});

test('CLI: vaults finds Obsidian vaults in iCloud Drive (macOS and Windows layouts)', () => {
  const { home, run } = sandbox();
  const mk = (...p) => fs.mkdirSync(path.join(home, ...p), { recursive: true });
  mk('Library', 'Mobile Documents', 'iCloud~md~obsidian', 'Documents', 'Notes', '.obsidian');
  mk('Library', 'Mobile Documents', 'com~apple~CloudDocs', 'School', 'Vault', '.obsidian');
  mk('Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Photos', 'NotAVault');
  mk('iCloudDrive', 'iCloud~md~obsidian', 'WinVault', '.obsidian');
  mk('iCloudDrive', 'Work', '.obsidian');
  const r = run('vaults');
  assert.equal(r.code, 0, r.err);
  const paths = r.json.map((v) => path.relative(home, v.path)).sort();
  assert.deepEqual(paths, [
    path.join('Library', 'Mobile Documents', 'com~apple~CloudDocs', 'School', 'Vault'),
    path.join('Library', 'Mobile Documents', 'iCloud~md~obsidian', 'Documents', 'Notes'),
    path.join('iCloudDrive', 'Work'),
    path.join('iCloudDrive', 'iCloud~md~obsidian', 'WinVault'),
  ].sort());
  assert.ok(r.json.every((v) => v.icloud));
  const empty = sandbox().run('vaults');
  assert.deepEqual(empty.json, [], 'no iCloud folders → nothing found, no error');
});

test('apple: EventKit rows map to the occurrences() event shape', () => {
  assert.equal(appleSupported('linux'), false);
  assert.equal(appleSupported('win32'), false);
  assert.equal(appleSupported('darwin'), true);
  const [busy, free, cancelled] = mapAppleEvents([
    { uid: 'a', summary: 'Lecture', location: 'CAR 0100', calendar: 'Class Times', start: 1794509700, end: 1794512700, allDay: false, availability: 0, status: 1, recurring: true },
    { uid: 'b', summary: 'Holiday', location: '', calendar: 'US Holidays', start: 1794460000, end: 1794546400, allDay: true, availability: 1, status: 0, recurring: false },
    { uid: 'c', summary: 'Gone', location: '', calendar: '', start: 1794509700, end: 1794512700, allDay: false, availability: 0, status: 3, recurring: false },
  ]);
  assert.deepEqual(busy, { uid: 'a', summary: 'Lecture', location: 'CAR 0100', allDay: false, description: undefined, url: undefined, status: undefined, transparent: false, ours: false, source: 'apple:Class Times', recurring: true, start: 1794509700000, end: 1794512700000 });
  assert.equal(free.transparent, true);
  assert.equal(free.location, undefined);
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.source, 'apple:calendar');
});

test('CLI: calendar_apple setting is validated, names are a list', () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'calendar_apple=yes').code, 1);
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'calendar_apple=off', '--set', 'calendar_apple_names=Work, Class Times').code, 0);
  const s = run('config').json.settings;
  assert.equal(s.calendar_apple, 'off');
  assert.deepEqual(s.calendar_apple_names, ['Work', 'Class Times']);
});
