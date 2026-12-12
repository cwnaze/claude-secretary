import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultSettings } from '../skills/secretary/scripts/lib/config.mjs';
import { validateSettings } from '../skills/secretary/scripts/lib/wizard.mjs';
import { duetRoutines, triageTimes, bankTimes, describeDays, standingRule, validateDuetSettings, allLogRows, sessionName, sessionTools, remoteControl, KNOWN_CONNECTOR_TOOLS, routineHealth, lastExpected, duetHealth, PING_MESSAGE } from '../skills/secretary/scripts/lib/duet.mjs';
import { classify } from '../skills/secretary/scripts/lib/guard.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-duet-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
  };
  const init = (...sets) => {
    const r = run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'timezone=UTC', ...sets.flatMap((s) => ['--set', s]));
    assert.equal(r.code, 0, r.err);
  };
  const linkBank = () => fs.writeFileSync(path.join(home, '.claude-secretary.plaid.json'),
    JSON.stringify({ items: [{ institution: 'First Platypus Bank', item_id: 'item-1', env: 'sandbox', last_sync: '2026-12-11T08:00:00Z' }] }));
  const installPlugin = (enabled = true) => {
    fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'secretary@cwnaze': [{ scope: 'user', version: '1.0.0' }] } }));
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'secretary@cwnaze': enabled } }));
  };
  return { home, run, init, linkBank, installPlugin };
}

test('duet settings: defaults, validation and wizard --set coercion', () => {
  const d = defaultSettings();
  assert.equal(d.duet, 'off');
  assert.equal(d.duet_session_name, 'Secretary');
  assert.equal(d.duet_triage_every_hours, 3);
  assert.deepEqual(validateSettings(d), []);
  assert.deepEqual(validateDuetSettings({ ...d, duet: 'on', duet_session_name: 'My Secretary 2', duet_triage_every_hours: 0 }), []);
  for (const bad of [{ duet: 'maybe' }, { duet_session_name: 'Sec"; rm -rf ~' }, { duet_session_name: '$(x)' }, { duet_session_name: 'x'.repeat(61) },
    { duet_triage_every_hours: -1 }, { duet_triage_every_hours: 13 }, { duet_triage_every_hours: 1.5 }, { duet_triage_every_hours: 'often' }]) {
    assert.ok(validateSettings({ ...d, ...bad }).some((e) => /duet/.test(e)), JSON.stringify(bad));
  }
  const { run, init } = sandbox();
  init('duet=on', 'duet_triage_every_hours=2', 'duet_session_name=Office');
  const s = run('config').json.settings;
  assert.equal(s.duet, 'on');
  assert.equal(s.duet_triage_every_hours, 2);
  assert.equal(s.duet_session_name, 'Office');
  const bad = run('init', '--non-interactive', '--set', 'duet_session_name=a`b`');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /duet_session_name/);
});

test('duet routines: only enabled features, times and days from settings', () => {
  const base = { ...defaultSettings(), duet: 'on', work_start: '09:00', work_end: '17:00', hard_stop: '21:30' };
  // Defaults: one connector inbox, briefs at 07:30 and 18:00 on weekdays, triage every 3 h.
  let r = duetRoutines(base);
  assert.deepEqual(r.map((x) => x.id), ['morning', 'evening', 'triage']);
  assert.deepEqual(r[0].times, ['07:30']);
  assert.equal(r[0].message, '/secretary:briefing morning duet');
  assert.equal(r[1].message, '/secretary:briefing evening duet');
  assert.deepEqual(r[2].times, ['09:00', '12:00', '15:00']);
  assert.equal(r[2].message, '/secretary:inbox triage duet');
  assert.match(r[0].duet_text, /^Every weekday at 07:30, send my Claude Code session "Secretary" this exact message.*: \/secretary:briefing morning duet$/);

  // No inbox: no triage routine, and the briefs don't claim to triage.
  r = duetRoutines({ ...base, email_backend: 'none' });
  assert.deepEqual(r.map((x) => x.id), ['morning', 'evening']);
  assert.doesNotMatch(r[0].does, /triage/);

  // Triage only with the briefs (0), evening off, custom days and time.
  r = duetRoutines({ ...base, duet_triage_every_hours: 0, briefing_evening: '', briefing_morning: '06:45', briefing_days: ['sat', 'Mon', 'wed'] });
  assert.deepEqual(r.map((x) => x.id), ['morning']);
  assert.deepEqual(r[0].days, ['mon', 'wed', 'sat']);
  assert.match(r[0].duet_text, /^Every Mon, Wed and Sat at 06:45/);

  // Bank sync only when a bank is linked; study only for students with a scan time.
  r = duetRoutines({ ...base, study_support: 'on', study_scan_time: '05:15' }, { plaidLinked: 2 });
  assert.deepEqual(r.map((x) => x.id), ['morning', 'evening', 'triage', 'bank', 'study']);
  const bank = r.find((x) => x.id === 'bank');
  assert.equal(bank.message, '/secretary:expenses sync duet');
  assert.deepEqual(bank.times, ['09:00', '13:00', '17:00', '21:00']);
  assert.equal(bank.days.length, 7);
  const study = r.find((x) => x.id === 'study');
  assert.deepEqual(study.times, ['05:15']);
  assert.equal(study.message, '/secretary:study scan duet');
  assert.match(study.duet_text, /^Every day at 05:15/);
  assert.equal(duetRoutines({ ...base, study_support: 'on', study_scan_time: '' }).some((x) => x.id === 'study'), false);

  // Session name flows into every routine and the standing rule.
  const named = { ...base, duet_session_name: 'Desk' };
  assert.ok(duetRoutines(named).every((x) => x.duet_text.includes('session "Desk"')));
  assert.equal(standingRule(named), 'You may message my Claude Code session "Desk" without asking; it only drafts and never sends without my approval.');
});

test('duet triage and bank times', () => {
  const s = { ...defaultSettings(), work_start: '08:00', work_end: '18:00', briefing_morning: '08:30', briefing_evening: '18:00', duet_triage_every_hours: 2 };
  // 08:00 is within an hour of the 08:30 brief and 18:00 is the evening brief.
  assert.deepEqual(triageTimes(s), ['10:00', '12:00', '14:00', '16:00']);
  assert.deepEqual(triageTimes({ ...s, duet_triage_every_hours: 0 }), []);
  assert.deepEqual(triageTimes({ ...s, briefing_morning: '', briefing_evening: '', duet_triage_every_hours: 5 }), ['08:00', '13:00', '18:00']);
  assert.deepEqual(bankTimes({ ...s, hard_stop: '16:00' }), ['08:00', '12:00', '16:00']);
  assert.equal(describeDays(['sun', 'sat']), 'every weekend day');
  assert.equal(describeDays(['tue']), 'every Tue');
});

test('CLI duet setup: checks, Remote Control steps, standing rule, routines per feature', () => {
  const sb = sandbox();
  // Before setup: a clear problem, exit 0, no crash.
  const pre = sb.run('duet', 'setup');
  assert.equal(pre.code, 0, pre.err);
  assert.equal(pre.json.ready, false);
  assert.match(pre.json.problems[0], /not set up/);

  sb.init();
  let r = sb.run('duet', 'setup').json;
  assert.equal(r.duet, 'off');
  assert.equal(r.ready, false);
  assert.ok(r.problems.some((p) => /duet is off/.test(p)));
  assert.ok(r.problems.some((p) => /plugin is not installed/.test(p)));
  assert.equal(r.plugin.installed, false);

  sb.init('duet=on', 'duet_session_name=Front Desk', 'briefing_morning=07:00', 'briefing_evening=off', 'duet_triage_every_hours=4', 'work_start=09:00', 'work_end=17:00');
  sb.installPlugin();
  r = sb.run('duet', 'setup').json;
  assert.equal(r.ready, true, JSON.stringify(r.problems));
  assert.deepEqual(r.plugin, { installed: true, id: 'secretary@cwnaze', scope: 'user', version: '1.0.0', enabled: true });
  assert.equal(r.session_name, 'Front Desk');
  assert.equal(r.remote_control.command, "claude remote-control --name 'Front Desk'");
  assert.equal(r.remote_control.dir, path.join(sb.home, 'V'));
  assert.ok(r.remote_control.start.startsWith(`cd '${path.join(sb.home, 'V')}' && claude remote-control`));
  assert.match(r.remote_control.resume, /claude remote-control --continue$/);
  assert.match(r.standing_rule, /session "Front Desk" without asking; it only drafts and never sends/);
  assert.deepEqual(r.routines.map((x) => [x.id, x.times]), [['morning', ['07:00']], ['triage', ['09:00', '13:00', '17:00']]]);
  assert.equal(r.features.bank_sync, 'off (no bank linked)');
  assert.equal(r.features.study_support, 'off');
  assert.ok(r.session_tools.includes('Bash(sec *)'));
  assert.ok(r.text.includes("claude remote-control --name 'Front Desk'"));
  assert.match(r.text, /about 4 hours after the server stops/);
  assert.ok(r.text.includes('/secretary:briefing morning duet'));
  assert.ok(!r.text.includes('/secretary:briefing evening duet'));

  // Bank linked + student: bank and study routines appear, in the text too.
  sb.linkBank();
  sb.init('study_support=on', 'study_scan_time=06:15');
  r = sb.run('duet', 'setup').json;
  assert.deepEqual(r.routines.map((x) => x.id), ['morning', 'triage', 'bank', 'study']);
  assert.equal(r.features.bank_sync.linked, 1);
  assert.deepEqual(r.routines.find((x) => x.id === 'study').times, ['06:15']);
  const txt = sb.run('duet', 'setup', '--text');
  assert.equal(txt.code, 0);
  assert.equal(txt.json, null); // plain text, not JSON
  assert.match(txt.out, /\/secretary:expenses sync duet/);
  assert.match(txt.out, /\/secretary:study scan duet/);
  assert.match(txt.out, /Every day at 06:15/);
  assert.match(txt.out, /read-only access to your Secretary folder/);

  // A disabled plugin is reported.
  sb.installPlugin(false);
  r = sb.run('duet', 'setup').json;
  assert.ok(r.problems.some((p) => /disabled/.test(p)));
});

test('CLI duet status and duet-mode logging', () => {
  const sb = sandbox();
  sb.init('duet=on');
  let st = sb.run('duet', 'status').json;
  assert.equal(st.duet, 'on');
  assert.deepEqual(st.routines.map((x) => x.id), ['morning', 'evening', 'triage']);
  assert.ok(st.routines.every((x) => x.last_run === null));
  assert.deepEqual(st.recent_runs, []);

  assert.equal(sb.run('duet', 'log', 'morning', '--summary', 'Brief written | 2 urgent').code, 0);
  assert.equal(sb.run('duet', 'log', 'triage', '--summary', '14 threads, 1 draft').code, 0);
  assert.equal(sb.run('duet', 'log', 'bank', '--status', 'failed: ITEM_LOGIN_REQUIRED').code, 0);
  assert.equal(sb.run('log', '--action', 'send_email', '--target', 'a@b.co').code, 0); // not a Duet run
  const bad = sb.run('duet', 'log', 'sendall');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /Usage: duet log/);

  st = sb.run('duet', 'status').json;
  assert.deepEqual(st.recent_runs.map((x) => [x.job, x.status]), [['bank', 'failed: ITEM_LOGIN_REQUIRED'], ['triage', 'done'], ['morning', 'done']]);
  assert.equal(st.recent_runs[2].summary, 'Brief written | 2 urgent');
  assert.ok(st.routines.find((x) => x.id === 'morning').last_run);
  assert.equal(st.routines.find((x) => x.id === 'evening').last_run, null);
  const log = fs.readFileSync(path.join(sb.home, 'V', 'Secretary', 'Log.md'), 'utf8');
  assert.match(log, /\| duet_run \| morning \| Brief written \\\| 2 urgent \| done \|/);
  const rows = allLogRows({ rootDir: path.join(sb.home, 'V', 'Secretary') });
  assert.equal(rows.length, 4);

  // Off: status says how to turn it on.
  sb.init('duet=off');
  st = sb.run('duet', 'status').json;
  assert.equal(st.duet, 'off');
  assert.match(st.note, /duet=on/);
});

test('skills: duet mode in the core, briefing, inbox, expenses and study skills', () => {
  const skill = (n) => fs.readFileSync(path.join(here, '..', 'skills', n, 'SKILL.md'), 'utf8');
  assert.match(skill('secretary'), /## Duet mode/);
  assert.match(skill('secretary'), /Never pass `--confirmed`/);
  for (const [n, job] of [['briefing', 'morning'], ['inbox', 'triage'], ['expenses', 'bank'], ['study', 'study']]) {
    assert.match(skill(n), new RegExp(`sec duet log ${job === 'morning' ? '<kind>' : job}`), n);
  }
  assert.match(skill('setup'), /Do you use Claude Duet\?/);
  const help = spawnSync(process.execPath, [SEC, 'help'], { encoding: 'utf8' }).stdout;
  assert.match(help, /duet setup/);
  assert.match(help, /Legacy local scheduler/);
});

test('duet review: a hand-edited session name never reaches a printed command', () => {
  const evil = { ...defaultSettings(), duet: 'on', duet_session_name: '"$(touch /tmp/pwned)"' };
  assert.equal(sessionName(evil), 'Secretary');
  const rc = remoteControl(evil, { dir: "/tmp/it's here" });
  assert.equal(rc.command, "claude remote-control --name 'Secretary'");
  assert.equal(rc.start, "cd '/tmp/it'\\''s here' && claude remote-control --name 'Secretary'");
  assert.ok(duetRoutines(evil).every((x) => !x.duet_text.includes('$(')));

  const sb = sandbox();
  sb.init('duet=on');
  const sp = path.join(sb.home, 'V', 'Secretary', 'Settings.md');
  fs.writeFileSync(sp, fs.readFileSync(sp, 'utf8').replace(/^duet_session_name:.*$/m, 'duet_session_name: "$(touch /tmp/pwned)"'));
  const r = sb.run('duet', 'setup');
  assert.equal(r.code, 0, r.err);
  assert.ok(!r.out.includes('$(touch'), 'the bad name is never printed');
  assert.ok(r.json.problems.some((p) => /duet_session_name in Settings.md is not a valid name/.test(p)));
  assert.equal(r.json.session_name, 'Secretary');
  const txt = sb.run('duet', 'setup', '--text').out;
  assert.ok(!txt.includes('$(touch'));
});

test('duet review: session tools follow the backends; never a gated tool', () => {
  const base = { ...defaultSettings(), duet: 'on' };
  // Single connector inbox with no server: a hint with Gmail names, nothing guessed into the list.
  let t = sessionTools(base);
  assert.deepEqual(t.tools, ['Bash(sec *)']);
  assert.equal(t.hints.length, 1);
  assert.match(t.hints[0], /create-draft tools, never send/);
  // Resend only, remote-ics: just sec.
  t = sessionTools({ ...base, email_backend: 'resend', resend_from: 'a@b.co' });
  assert.deepEqual(t, { tools: ['Bash(sec *)'], hints: [] });
  // Named Gmail inbox: its read + draft tools; unknown server: a hint; connector calendar: a hint.
  t = sessionTools({ ...base, calendar_backend: 'connector', email_inboxes: ['p', 'w', 'x'],
    inbox_p_provider: 'connector', inbox_p_server: 'claude_ai_Gmail', inbox_w_provider: 'connector', inbox_w_server: 'outlook', inbox_x_provider: 'resend' });
  assert.ok(t.tools.includes('mcp__claude_ai_Gmail__search_threads'));
  assert.ok(t.tools.includes('mcp__claude_ai_Gmail__create_draft'));
  assert.ok(!t.tools.some((x) => /send|reply|forward/.test(x)));
  assert.ok(t.hints.some((h) => /mcp__outlook__/.test(h)));
  assert.ok(t.hints.some((h) => /calendar connector: its read tools only/.test(h)));
  // A gated tool in briefing_allowed_tools is not passed on.
  t = sessionTools({ ...base, briefing_allowed_tools: ['Bash(sec *)', 'mcp__claude_ai_Gmail__send_message'] });
  assert.deepEqual(t.tools, ['Bash(sec *)']);
  for (const [server, names] of Object.entries(KNOWN_CONNECTOR_TOOLS)) {
    for (const n of names) assert.equal(classify(`mcp__${server}__${n}`, {}), null, n);
  }
  // Shown in setup.
  const sb = sandbox();
  sb.init('duet=on', 'email_inboxes=p', 'inbox_p_provider=connector', 'inbox_p_server=claude_ai_Gmail');
  const r = sb.run('duet', 'setup').json;
  assert.ok(r.session_tools.includes('mcp__claude_ai_Gmail__get_thread'));
  assert.match(r.text, /mcp__claude_ai_Gmail__create_draft/);
  assert.match(r.text, /permission prompt nobody answers/);
});

test('duet review: triage skips slots near a brief only on days that have it', () => {
  const s = { ...defaultSettings(), work_days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'], briefing_days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    work_start: '09:00', work_end: '18:00', briefing_morning: '09:30', briefing_evening: '18:00', duet_triage_every_hours: 3 };
  const tri = duetRoutines(s).filter((x) => x.id === 'triage');
  assert.deepEqual(tri.map((x) => [x.days, x.times]), [
    [['mon', 'tue', 'wed', 'thu', 'fri'], ['12:00', '15:00']],
    [['sat'], ['09:00', '12:00', '15:00', '18:00']],
  ]);
  assert.deepEqual(triageTimes(s, { withBriefs: false }), ['09:00', '12:00', '15:00', '18:00']);
});

test('duet review: duet mode allows only sec and connector read/draft tools', () => {
  const skill = (n) => fs.readFileSync(path.join(here, '..', 'skills', n, 'SKILL.md'), 'utf8');
  assert.match(skill('secretary'), /No permission prompts either/);
  assert.match(skill('secretary'), /never the Write tool/);
  for (const n of ['briefing', 'inbox', 'expenses', 'study']) {
    assert.match(skill(n), /Only `sec` \(note bodies as a heredoc on the `sec` command\) and the allowed connector read\/draft tools/, n);
  }
});

test('CLI duet test: the one-off ping, and duet log ping marks it received', () => {
  const sb = sandbox();
  sb.init('duet=on', 'duet_session_name=Desk Mac');
  let r = sb.run('duet', 'test');
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.message, PING_MESSAGE);
  assert.equal(r.json.message, '/secretary:secretary ping duet');
  assert.match(r.json.duet_text, /send my Claude Code session "Desk Mac" this exact message.*\/secretary:secretary ping duet$/);
  assert.equal(r.json.expect, 'Secretary is connected');
  assert.equal(r.json.received, false);
  const txt = sb.run('duet', 'test', '--text');
  assert.match(txt.out, /Say this to Duet/);
  assert.match(txt.out, /No ping received yet/);
  assert.equal(sb.run('duet', 'status').json.ping.received, false);

  assert.equal(sb.run('duet', 'log', 'ping', '--summary', 'Secretary is connected').code, 0);
  const st = sb.run('duet', 'status').json;
  assert.equal(st.ping.received, true);
  assert.ok(st.ping.last);
  assert.equal(st.recent_runs[0].job, 'ping');
  r = sb.run('duet', 'test');
  assert.equal(r.json.received, true);
  assert.match(sb.run('duet', 'test', '--text').out, /Last ping received: \d{4}-/);
  assert.match(sb.run('help').out, /duet test/);
  const core = fs.readFileSync(path.join(here, '..', 'skills', 'secretary', 'SKILL.md'), 'utf8');
  assert.match(core, /sec duet log ping --summary "Secretary is connected"/);
});

test('duet health: ok, missed past the grace period, failed, never', () => {
  const wk = { id: 'morning', times: ['07:30'], days: ['mon', 'tue', 'wed', 'thu', 'fri'] };
  // 2026-12-11 is a Friday, 2026-12-12 a Saturday.
  assert.equal(lastExpected(wk, '2026-12-12T12:00'), '2026-12-11T07:30');
  assert.equal(lastExpected(wk, '2026-12-11T07:29'), '2026-12-10T07:30');
  const at = (iso) => Date.parse(`${iso}:00Z`);
  const run = (when, status = 'done') => ({ when, job: 'morning', summary: '', status });
  assert.equal(routineHealth(wk, [], { now: at('2026-12-11T12:00') }).state, 'never');
  assert.equal(routineHealth(wk, [run('2026-12-11T07:31')], { now: at('2026-12-11T12:00') }).state, 'ok');
  // Friday's brief is not missed until three hours after it was due.
  assert.equal(routineHealth(wk, [run('2026-12-10T07:31')], { now: at('2026-12-11T10:00') }).state, 'ok');
  assert.equal(routineHealth(wk, [run('2026-12-10T07:31')], { now: at('2026-12-11T10:31') }).state, 'missed');
  assert.equal(routineHealth(wk, [run('2026-12-11T07:31', 'failed: no inbox')], { now: at('2026-12-11T12:00') }).state, 'failed');
  // Over the weekend Friday's run still counts.
  assert.equal(routineHealth(wk, [run('2026-12-11T07:31')], { now: at('2026-12-13T20:00') }).state, 'ok');
  const s = { duet: 'on' };
  assert.equal(duetHealth({ duet: 'off' }, []), 'off');
  assert.equal(duetHealth(s, [{ state: 'never', last_run: null }]), 'set_up');
  assert.equal(duetHealth(s, [{ state: 'ok', last_run: 'x' }, { state: 'never', last_run: null }]), 'running');
  assert.equal(duetHealth(s, [{ state: 'ok', last_run: 'x' }, { state: 'missed', last_run: 'y' }]), 'stale');
});
