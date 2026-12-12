// Claude Duet as the always-on scheduler (#48).
// Duet runs routines on a schedule and can message a Claude Code session on the user's
// computer through Remote Control. Secretary hosts nothing: `sec duet setup` prints the
// routines to paste into Duet, generated from Settings.md, and each routine's message is
// one slash command that the user's own "Secretary" session runs in duet mode
// (non-interactive, drafts only, short summary back). Runs log themselves with
// `sec duet log`, and `sec duet status` reads them back from Log.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { studyOn } from './config.mjs';
import { inboxes } from './email.mjs';
import { classify } from './guard.mjs';
import { formatLocal, addDays } from './tz.mjs';

export const DUET_ACTION = 'duet_run';
export const DEFAULT_SESSION = 'Secretary';
export const BANK_EVERY_HOURS = 4;
// Letters, digits, spaces and . _ - only: the name goes into a shell command and Duet's chat.
export const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
export const JOBS = ['morning', 'evening', 'triage', 'bank', 'study', 'ping'];
// The one-off check after setup (`sec duet test`): Duet sends this once, the session logs a
// `ping` run and answers "Secretary is connected".
export const PING_MESSAGE = '/secretary:secretary ping duet';
export const PING_REPLY = 'Secretary is connected';
// How late a routine's run may be logged before it counts as missed: Duet only checks every
// few hours, and a brief takes a while.
export const GRACE_MIN = 180;

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_NAMES = { sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat' };
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const duetOn = (s) => ['on', 'true', 'yes'].includes(String(s.duet ?? 'off').toLowerCase());
// Validated at use too: Settings.md can be edited by hand, and the name is printed inside shell
// commands and Duet routines. Anything outside SESSION_NAME falls back to the default.
const rawName = (s) => String(s.duet_session_name ?? '').trim();
export const sessionNameValid = (s) => !rawName(s) || SESSION_NAME.test(rawName(s));
export const sessionName = (s) => (rawName(s) && SESSION_NAME.test(rawName(s)) ? rawName(s) : DEFAULT_SESSION);

export function validateDuetSettings(s) {
  const errs = [];
  if (!['on', 'off', 'true', 'false', 'yes', 'no'].includes(String(s.duet ?? 'off').toLowerCase())) errs.push('duet must be on or off');
  const name = String(s.duet_session_name ?? '').trim();
  if (name && !SESSION_NAME.test(name)) errs.push('duet_session_name may only contain letters, numbers, spaces and . _ - (up to 60 characters)');
  const n = Number(s.duet_triage_every_hours ?? 3);
  if (!Number.isInteger(n) || n < 0 || n > 12) errs.push('duet_triage_every_hours must be a whole number from 0 to 12 (0 = triage only with the briefs)');
  return errs;
}

const mins = (t) => { const m = String(t ?? '').trim().match(TIME); return m ? +m[1] * 60 + +m[2] : null; };
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const dayList = (v) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(','))
  .map((d) => String(d).trim().toLowerCase().slice(0, 3)).filter((d) => DAYS.includes(d)))]
  .sort((a, b) => DAYS.indexOf(a) - DAYS.indexOf(b));

// "every day", "every weekday", "every Mon, Wed and Fri".
export function describeDays(days) {
  const d = dayList(days);
  if (d.length === 7) return 'every day';
  if (d.join() === 'mon,tue,wed,thu,fri') return 'every weekday';
  if (d.join() === 'sun,sat') return 'every weekend day';
  const names = d.map((x) => DAY_NAMES[x]);
  return `every ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]}`;
}

const joinTimes = (ts) => (ts.length > 1 ? `${ts.slice(0, -1).join(', ')} and ${ts.at(-1)}` : ts[0]);

// Inbox triage times: every N hours from work_start to work_end, leaving out any slot within an
// hour of a brief (the morning and evening briefs triage too). `withBriefs` = false for a day
// without briefs (not in briefing_days), where no slot is skipped. N = 0: none.
export function triageTimes(s, { withBriefs = true } = {}) {
  const every = Number(s.duet_triage_every_hours ?? 3);
  const start = mins(s.work_start); const end = mins(s.work_end);
  if (!Number.isInteger(every) || every <= 0 || start === null || end === null || end <= start) return [];
  const briefs = withBriefs ? ['briefing_morning', 'briefing_evening'].map((k) => mins(s[k])).filter((m) => m !== null) : [];
  const out = [];
  for (let t = start; t <= end; t += every * 60) if (!briefs.some((b) => Math.abs(b - t) < 60)) out.push(hhmm(t));
  return out;
}

// Bank sync times: every BANK_EVERY_HOURS hours from work_start to hard_stop, every day.
export function bankTimes(s) {
  const start = mins(s.work_start); const end = mins(s.hard_stop) ?? mins(s.work_end);
  if (start === null || end === null || end <= start) return start === null ? [] : [hhmm(start)];
  const out = [];
  for (let t = start; t <= end; t += BANK_EVERY_HOURS * 60) out.push(hhmm(t));
  return out;
}

// The routines this user's settings call for. `plaidLinked` = number of linked banks.
export function duetRoutines(s, { plaidLinked = 0 } = {}) {
  const name = sessionName(s);
  const briefDays = dayList(s.briefing_days);
  const workDays = dayList(s.work_days);
  const hasInbox = inboxes(s).length > 0;
  const routines = [];
  const add = (r) => routines.push({
    ...r,
    duet_text: `${cap(describeDays(r.days))} at ${joinTimes(r.times)}, send my Claude Code session "${name}" this exact message, then tell me the summary it replies with: ${r.message}`,
  });
  const brief = (kind, label, does) => {
    const t = String(s[`briefing_${kind}`] ?? '').trim();
    if (!TIME.test(t) || !briefDays.length) return;
    add({ id: kind, name: label, message: `/secretary:briefing ${kind} duet`, times: [t], days: briefDays, does });
  };
  brief('morning', 'Morning brief', `What to do today${hasInbox ? ', with inbox triage' : ''}; written to Briefings/`);
  brief('evening', 'Evening wrap', `Done today, left over, tomorrow${hasInbox ? ', with inbox triage' : ''}; written to Briefings/`);
  if (hasInbox) {
    // Work days with briefs skip slots next to a brief; work days without briefs don't.
    const groups = [[workDays.filter((d) => briefDays.includes(d)), true], [workDays.filter((d) => !briefDays.includes(d)), false]];
    for (const [days, withBriefs] of groups) {
      const tt = triageTimes(s, { withBriefs });
      if (!tt.length || !days.length) continue;
      add({ id: 'triage', name: 'Inbox triage', message: '/secretary:inbox triage duet', times: tt, days,
        does: `Sorts new mail into buckets, drafts replies (never sends), refreshes follow-ups; every ${Number(s.duet_triage_every_hours)} h in work hours` });
    }
  }
  if (plaidLinked > 0) {
    add({ id: 'bank', name: 'Bank sync', message: '/secretary:expenses sync duet', times: bankTimes(s), days: [...DAYS],
      does: `Imports new card and bank transactions through Plaid as expense notes (${plaidLinked} bank${plaidLinked === 1 ? '' : 's'} linked)` });
  }
  if (studyOn(s)) {
    const t = String(s.study_scan_time ?? '').trim();
    if (TIME.test(t)) add({ id: 'study', name: 'Study scan', message: '/secretary:study scan duet', times: [t], days: [...DAYS], does: 'Finds new or moved exams and syncs study blocks' });
  }
  return routines;
}

const cap = (x) => x.charAt(0).toUpperCase() + x.slice(1);

export function standingRule(s) {
  return `You may message my Claude Code session "${sessionName(s)}" without asking; it only drafts and never sends without my approval.`;
}

// Single-quote a path for sh/zsh.
export const shQuote = (p) => `'${String(p).replace(/'/g, `'\\''`)}'`;

export function remoteControl(s, { dir }) {
  const name = sessionName(s); // validated, and quoted anyway
  const command = `claude remote-control --name ${shQuote(name)}`;
  return {
    dir,
    command,
    start: `cd ${shQuote(dir)} && ${command}`,
    resume: `cd ${shQuote(dir)} && claude remote-control --continue`,
    resume_note: 'works for about 4 hours after the server stops; after that, start it again with the first command',
    alternatives: [
      `claude --remote-control ${shQuote(name)}   (an interactive session you can also type in)`,
      `/remote-control ${name}   (inside a Claude Code session that is already open)`,
    ],
  };
}

// Is the plugin installed for Claude Code on this computer? Read-only look at Claude Code's
// own files; `unknown` when they can't be read (never fails setup).
export function pluginState() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  let installed = null;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, 'plugins', 'installed_plugins.json'), 'utf8'));
    const plugins = data && typeof data.plugins === 'object' ? data.plugins : {};
    const id = Object.keys(plugins).find((k) => k.split('@')[0] === 'secretary');
    if (!id) return { installed: false };
    const first = Array.isArray(plugins[id]) ? plugins[id][0] : plugins[id];
    installed = { installed: true, id, scope: first?.scope, version: first?.version };
  } catch (e) { return { installed: e.code === 'ENOENT' ? false : 'unknown' }; }
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    const v = st?.enabledPlugins?.[installed.id];
    installed.enabled = v === undefined ? 'unknown' : v !== false;
  } catch { installed.enabled = 'unknown'; }
  return installed;
}

// Read and draft tools of the connectors Secretary knows by name. Never send/reply/forward or
// calendar writes: every entry is also checked against the guard (classify() must not gate it).
export const KNOWN_CONNECTOR_TOOLS = {
  claude_ai_Gmail: ['search_threads', 'get_thread', 'get_message', 'list_labels', 'list_drafts', 'get_draft', 'create_draft', 'update_draft'],
  claude_ai_Google_Calendar: ['list_calendars', 'list_events', 'get_event'],
};
const toolsOf = (server) => (KNOWN_CONNECTOR_TOOLS[server] || []).map((t) => `mcp__${server}__${t}`);

// Tools the session needs to run without stopping for a permission prompt (a forwarded
// prompt waits until someone answers it, so an unattended run would stall), from the
// configured backends. `hints` covers connectors whose tool names Secretary can't know.
export function sessionTools(s) {
  const tools = ['Bash(sec *)', ...(Array.isArray(s.briefing_allowed_tools) ? s.briefing_allowed_tools : []).map(String).filter(Boolean)];
  const hints = [];
  const conn = inboxes(s).filter((i) => i.provider === 'connector');
  for (const i of conn) {
    const label = i.legacy ? 'your email connector' : `inbox ${i.name}'s connector`;
    if (i.server && KNOWN_CONNECTOR_TOOLS[i.server]) tools.push(...toolsOf(i.server));
    else if (i.server) hints.push(`${label} (${i.server}): its search/read and create-draft tools (mcp__${i.server}__…), never send, reply or forward`);
    else hints.push(`${label}: its search/read and create-draft tools, never send, reply or forward (Gmail: ${toolsOf('claude_ai_Gmail').join(', ')})`);
  }
  if (s.calendar_backend === 'connector') {
    hints.push(`your calendar connector: its read tools only, never create, update or delete (Google Calendar: ${toolsOf('claude_ai_Google_Calendar').join(', ')})`);
  }
  // Belt and braces: nothing the guard would gate ever goes on the allow list.
  const safe = [...new Set(tools)].filter((t) => !t.startsWith('mcp__') || classify(t, {}) === null);
  return { tools: safe, hints };
}

export function duetSetup(cfg, { plugin = pluginState(), plaid = null, timeTracking = true } = {}) {
  const s = cfg.settings;
  const plaidLinked = plaid?.linked || 0;
  const routines = duetRoutines(s, { plaidLinked });
  const rc = remoteControl(s, { dir: cfg.vault });
  const problems = [];
  if (!cfg.settingsFound) problems.push('Secretary is not set up yet: run /secretary:setup (or `npx claude-secretary init`) first.');
  if (!duetOn(s)) problems.push('duet is off. Turn it on with `sec init --non-interactive --set duet=on` (routines below are what you would get).');
  if (plugin.installed === false) problems.push('The secretary plugin is not installed for Claude Code: run `npx claude-secretary install` (or /plugin install secretary@cwnaze).');
  else if (plugin.enabled === false) problems.push(`The plugin ${plugin.id} is installed but disabled: enable it with /plugin.`);
  if (!routines.length) problems.push('Nothing to schedule: set briefing_morning / briefing_evening, link a bank or turn on study_support.');
  const ibx = inboxes(s);
  const features = {
    briefings: { morning: String(s.briefing_morning || '') || 'off', evening: String(s.briefing_evening || '') || 'off', days: dayList(s.briefing_days) },
    triage: ibx.length ? { inboxes: ibx.map((i) => `${i.name} (${i.provider})`), every_hours: Number(s.duet_triage_every_hours ?? 3), times: triageTimes(s) } : 'off (no inbox)',
    bank_sync: plaidLinked ? { linked: plaidLinked, last_sync: plaid.last_sync || null } : 'off (no bank linked)',
    study_support: studyOn(s) ? { scan_time: String(s.study_scan_time || '') || 'off' } : 'off',
    time_tracking: timeTracking ? 'on (Start/Finish in the dashboard; nothing for Duet to run)' : 'off',
  };
  const tools = sessionTools(s);
  if (!sessionNameValid(s)) problems.push(`duet_session_name in Settings.md is not a valid name (letters, numbers, spaces and . _ - only), so "${DEFAULT_SESSION}" is used. Fix it with \`sec init --non-interactive --set duet_session_name=<name>\`.`);
  const res = {
    duet: duetOn(s) ? 'on' : 'off',
    session_name: sessionName(s),
    ready: problems.length === 0,
    problems,
    plugin,
    features,
    remote_control: rc,
    session_tools: tools.tools,
    session_tool_hints: tools.hints,
    standing_rule: standingRule(s),
    routines,
    vault_folder: cfg.rootDir,
  };
  res.text = setupText(res);
  return res;
}

export function setupText(r) {
  const L = [];
  L.push(`Claude Duet setup for Secretary (session "${r.session_name}")`, '');
  if (r.problems.length) { L.push('First:'); for (const p of r.problems) L.push(`  - ${p}`); L.push(''); }
  L.push('1. Start the Secretary session on this computer (Claude Code Remote Control).',
    '   In a terminal, run:',
    '',
    `     ${r.remote_control.start}`,
    '',
    '   The first time it asks to trust the folder and "Enable Remote Control? (y/n)": answer y.',
    '   Leave that terminal open and the computer awake. If it stops, bring the session back with:',
    `     ${r.remote_control.resume}`,
    `   (${r.remote_control.resume_note}.)`,
    `   (Or: ${r.remote_control.alternatives[0]}, or ${r.remote_control.alternatives[1]}.)`,
    '   Needs a claude.ai login on a Pro, Max, Ultra, Team or Enterprise plan (not an API key).',
    '   Let the session use these tools without asking (choose "don\'t ask again" the first time,',
    '   or add them to permissions.allow in ~/.claude/settings.json):',
    ...r.session_tools.map((x) => `     ${x}`),
    ...(r.session_tool_hints.length ? ['   and allow:', ...r.session_tool_hints.map((x) => `     - ${x}`)] : []),
    '   Otherwise the first unattended run stops at a permission prompt nobody answers.',
    '');
  L.push('2. In Duet, add this standing rule (say it to Duet once):', '', `     ${r.standing_rule}`, '');
  if (r.routines.length) {
    L.push('3. In Duet, create these routines (paste each one):', '');
    r.routines.forEach((x, i) => { L.push(`   ${String.fromCharCode(97 + i)}) ${x.name}: ${x.does}`, `      ${x.duet_text}`, ''); });
  } else L.push('3. No routines yet: nothing in your settings needs a schedule.', '');
  L.push('4. Optional: in the Duet Mac app, allow read-only access to your Secretary folder so Duet can',
    `   answer from your notes: ${r.vault_folder}`,
    '',
    'Where to connect each app: Gmail and Google Calendar in both Duet and Claude Code (claude.ai',
    'connectors); Resend and Plaid stay in Secretary on this computer, and Duet only triggers them;',
    'finance connectors in Duet are read-only. Duet checks every few hours, needs this computer on',
    'with the session open, and its runs count toward your plan\'s usage limits.',
    'Without Duet, run the same commands yourself in Claude Code (e.g. /secretary:briefing morning).',
    'Check runs later with: sec duet status');
  return L.join('\n');
}

// Every Log.md row (newest last). Rows are | When | Action | Target | Summary | Status |.
export function allLogRows(cfg) {
  let text;
  try { text = fs.readFileSync(path.join(cfg.rootDir, 'Log.md'), 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!/^\| \d{4}-\d{2}-\d{2}/.test(line)) continue;
    const cells = line.replace(/\|\s*$/, '').slice(1).split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
    if (cells.length < 5) continue;
    const [when, action, target, summary, status] = cells;
    rows.push({ when, action, target, summary, status });
  }
  return rows;
}

export function duetRuns(cfg, limit = 20) {
  return allLogRows(cfg).filter((r) => r.action === DUET_ACTION).slice(-limit).reverse()
    .map((r) => ({ when: r.when, job: r.target, summary: r.summary, status: r.status }));
}

export function duetStatus(cfg, { plaid = null } = {}) {
  const s = cfg.settings;
  const routines = duetRoutines(s, { plaidLinked: plaid?.linked || 0 });
  const all = duetRuns(cfg, 1000);
  return {
    duet: duetOn(s) ? 'on' : 'off',
    session_name: sessionName(s),
    routines: routines.map((r) => ({ id: r.id, name: r.name, message: r.message, days: r.days, times: r.times,
      last_run: all.find((x) => x.job === r.id)?.when || null })),
    recent_runs: all.slice(0, 20),
    ping: { received: all.some((x) => x.job === 'ping'), last: all.find((x) => x.job === 'ping')?.when || null, check: '`sec duet test` prints the one-off check' },
    note: duetOn(s) ? 'Runs are logged by the session when Duet triggers them. `sec duet setup` prints the routines to paste into Duet.'
      : 'duet is off. Turn it on with `sec init --non-interactive --set duet=on`, then `sec duet setup`.',
  };
}

// ---------- the one-off connection check (`sec duet test`) ----------

export function duetTest(cfg) {
  const s = cfg.settings;
  const name = sessionName(s);
  const pings = duetRuns(cfg, 1000).filter((r) => r.job === 'ping');
  const last = pings[0] || null;
  const res = {
    duet: duetOn(s) ? 'on' : 'off',
    session_name: name,
    message: PING_MESSAGE,
    duet_text: `Right now, once: send my Claude Code session "${name}" this exact message, then tell me what it replies: ${PING_MESSAGE}`,
    expect: PING_REPLY,
    received: !!last,
    last_ping: last ? last.when : null,
  };
  const L = [`Check the Duet connection to session "${name}" (do this once, right after setup)`, ''];
  if (res.duet === 'off') L.push('Note: duet is off. Turn it on with `sec init --non-interactive --set duet=on` first.', '');
  L.push('1. Start the session (see `sec duet setup --text`, step 1) and leave it running.',
    '2. Say this to Duet:', '', `     ${res.duet_text}`, '',
    `3. Duet should relay: "${PING_REPLY}".`,
    '4. Check that the session logged it:  sec duet status   (ping.received: true)', '',
    last ? `Last ping received: ${last.when}.` : 'No ping received yet.');
  res.text = L.join('\n');
  return res;
}

// ---------- run health (status, the dashboard) ----------

const DOW = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

// The latest local "YYYY-MM-DDTHH:MM" on or before `cutoff` when the routine should have run.
export function lastExpected(routine, cutoff) {
  const date0 = cutoff.slice(0, 10);
  const times = [...routine.times].sort().reverse();
  for (let d = 0; d <= 8; d++) {
    const date = addDays(date0, -d);
    if (!routine.days.includes(DAYS[DOW(date)])) continue;
    for (const t of times) { const at = `${date}T${t}`; if (at <= cutoff) return at; }
  }
  return null;
}

// ok: ran since it was last due · failed: its last run reported a failure · missed: due (past
// the grace period) and no run logged since · never: no run logged at all yet.
export function routineHealth(routine, runs, { now = Date.now(), tz = 'UTC' } = {}) {
  const mine = runs.filter((r) => r.job === routine.id);
  const last = mine[0] || null;
  const expected = lastExpected(routine, formatLocal(now - GRACE_MIN * 60000, tz));
  let state = 'ok';
  if (!last) state = 'never';
  else if (/^failed/i.test(last.status)) state = 'failed';
  else if (expected && last.when < expected) state = 'missed';
  return { last_run: last?.when || null, last_status: last?.status || null, last_summary: last?.summary || null, expected, state };
}

// off · set_up (on, nothing has run yet) · running (runs logged, none missed) · stale (a routine
// is past its time with no run, or its last run failed).
export function duetHealth(s, routines) {
  if (!duetOn(s)) return 'off';
  if (routines.some((r) => r.state === 'missed' || r.state === 'failed')) return 'stale';
  return routines.some((r) => r.last_run) ? 'running' : 'set_up';
}

// GET /api/duet: `sec duet setup` + `sec duet status` + `sec duet test`, for the dashboard.
// Nothing secret is in any of it (no keys, tokens or feed URLs; setup never reads them).
export function duetView(cfg, { plugin = pluginState(), plaid = null, timeTracking = true, now = Date.now() } = {}) {
  const setup = duetSetup(cfg, { plugin, plaid, timeTracking });
  const runs = duetRuns(cfg, 1000);
  const tz = cfg.settings.timezone || 'UTC';
  const routines = setup.routines.map((r) => ({ ...r, ...routineHealth(r, runs, { now, tz }) }));
  const test = duetTest(cfg);
  delete test.text;
  const { text, ...rest } = setup; // eslint-disable-line no-unused-vars
  return {
    ...rest,
    health: duetHealth(cfg.settings, routines),
    routines,
    triage_every_hours: Number(cfg.settings.duet_triage_every_hours ?? 3),
    recent_runs: runs.slice(0, 20),
    test,
    now: formatLocal(now, tz),
  };
}

// The quiet line on Today: on/off, health, and the latest brief run.
export function duetIndicator(cfg, { now = Date.now(), plaid = null } = {}) {
  const s = cfg.settings;
  if (!duetOn(s)) return { on: false };
  const runs = duetRuns(cfg, 1000);
  const brief = runs.find((r) => r.job === 'morning' || r.job === 'evening') || null;
  const tz = s.timezone || 'UTC';
  const routines = duetRoutines(s, { plaidLinked: plaid?.linked || 0 }).map((r) => ({ ...r, ...routineHealth(r, runs, { now, tz }) }));
  return { on: true, health: duetHealth(s, routines), last_brief: brief ? { job: brief.job, when: brief.when } : null, last_run: runs[0] ? { job: runs[0].job, when: runs[0].when } : null };
}
