// The local scheduler: the supported way to run secretary jobs unattended (#66). launchd agents
// (macOS) or crontab lines (Linux), made from Settings.md:
// - morning / evening: `claude -p "/secretary:briefing <kind> scheduled"` at briefing_* on briefing_days;
// - triage: `claude -p "/secretary:inbox triage scheduled"` every triage_every_hours in work hours
//   on work_days (skipping slots next to a brief), while an inbox is set up;
// - bank: `sec plaid sync` (or `claude -p "/secretary:expenses sync scheduled"`) every 4 hours
//   while a bank is linked;
// - study: the study scan at study_scan_time while study_support is on.
// Scheduled runs follow the core skill's Unattended mode and get unattendedTools() (sec plus the
// connector read/draft tools). Every job has SECRETARY_SCHEDULED=1 set, and the jobs that need the
// internet wait for it first (WAIT_FOR_NETWORK, #126). The job calls `claude` directly, never a path inside the plugin
// cache, so plugin updates don't break it; a global `sec` (the npm package's) runs the jobs that
// need no model call.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { studyOn } from './config.mjs';
import { inboxes } from './email.mjs';
import { triageTimes, bankTimes, unattendedTools, dayList } from './unattended.mjs';

export const BRIEF_KINDS = ['morning', 'evening'];
export const KINDS = [...BRIEF_KINDS, 'triage', 'bank', 'study'];
export const LABEL = 'com.cwnaze.claude-secretary.briefing';
const CRON_MARK = '# claude-secretary briefing';
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function scheduler() {
  const forced = process.env.SECRETARY_SCHEDULER;
  if (forced) return forced;
  if (process.platform === 'darwin') return 'launchd';
  if (process.platform === 'linux' || process.platform.endsWith('bsd')) return 'cron';
  return 'none';
}

// Values that end up in a crontab line or a plist; refuse anything that could break out of quoting.
export function unsafeValue(v) { return /['"`$\\%\n\r<>&]/.test(String(v)); }

// The jobs Settings.md asks for. A blank or "off" time disables that brief.
export function briefingJobs(settings) {
  const days = (settings.briefing_days || []).map((d) => DAYS.indexOf(String(d).toLowerCase().slice(0, 3))).filter((d) => d >= 0);
  const jobs = [];
  for (const kind of BRIEF_KINDS) {
    const t = String(settings[`briefing_${kind}`] ?? '').trim();
    const m = t.match(TIME);
    if (!m || !days.length) continue;
    jobs.push(job(kind, [t], [...new Set(days)].sort()));
  }
  return jobs;
}

// A job at one or more times on the given weekdays (0 = Sunday). `time/hour/minute` are the first.
function job(kind, times, weekdays) {
  const at = times.map((t) => { const m = t.match(TIME); return { time: t, hour: +m[1], minute: +m[2] }; });
  return { kind, ...at[0], times: at, weekdays };
}
const weekdaysOf = (v) => dayList(v).map((d) => DAYS.indexOf(d));

// Inbox triage while an inbox is set up: every triage_every_hours in work hours on work_days.
export function triageJob(settings) {
  if (!inboxes(settings).length) return null;
  const times = triageTimes(settings); const days = weekdaysOf(settings.work_days);
  return times.length && days.length ? job('triage', times, days) : null;
}

// Bank sync while at least one bank is linked (Plaid): every 4 hours from work_start, every day.
export function bankJob(settings, { plaidLinked = 0 } = {}) {
  if (!(plaidLinked > 0)) return null;
  const times = bankTimes(settings);
  return times.length ? job('bank', times, [0, 1, 2, 3, 4, 5, 6]) : null;
}

// The daily study scan, only while study_support is on. Blank or "off" study_scan_time disables it.
export function studyJob(settings) {
  if (!studyOn(settings)) return null;
  const t = String(settings.study_scan_time ?? '').trim();
  const m = t.match(TIME);
  if (!m) return null;
  return job('study', [t], [0, 1, 2, 3, 4, 5, 6]);
}

// Every job Settings.md asks for. `plaidLinked`: how many banks are linked (bank sync job).
export function scheduledJobs(settings, { plaidLinked = 0 } = {}) {
  return [...briefingJobs(settings), triageJob(settings), bankJob(settings, { plaidLinked }), studyJob(settings)].filter(Boolean);
}

const PROMPTS = {
  morning: '/secretary:briefing morning scheduled',
  evening: '/secretary:briefing evening scheduled',
  triage: '/secretary:inbox triage scheduled',
  bank: '/secretary:expenses sync scheduled',
  study: '/secretary:study scan scheduled',
};

export function claudeArgs(kind, settings) {
  if (!PROMPTS[kind]) throw new Error(`Unknown job ${kind}`);
  // The study scan and bank sync only need the helper; they never send, book or ask.
  const tools = kind === 'study' || kind === 'bank' ? ['Bash(sec *)'] : unattendedTools(settings);
  for (const t of tools) if (unsafeValue(t)) throw new Error(`briefing_allowed_tools entry "${t}" contains characters that aren't allowed`);
  return ['-p', PROMPTS[kind], '--permission-mode', 'dontAsk', '--allowedTools', ...tools];
}

export function findClaude() {
  const r = spawnSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' });
  const p = r.status === 0 ? r.stdout.trim() : '';
  return p && path.isAbsolute(p) ? p : null;
}

// A `sec` on PATH that is not the plugin's own bin/ (which lives in the plugin cache and moves
// on every update): the npm package's global install. Null when there is none.
export function findSec() {
  const r = spawnSync('sh', ['-c', 'command -v sec'], { encoding: 'utf8' });
  const p = r.status === 0 ? r.stdout.trim() : '';
  if (!p || !path.isAbsolute(p)) return null;
  let real = p;
  try { real = fs.realpathSync(p); } catch { return null; }
  if (/[\\/]\.claude[\\/]plugins[\\/]/.test(real) || /[\\/]plugins[\\/]cache[\\/]/.test(real)) return null;
  return isOurSec(real) ? p : null;
}

// True when `file` (a resolved path) is this package's sec.mjs: a claude-secretary
// package.json sits a few folders up (node_modules/claude-secretary/skills/secretary/scripts/).
export function isOurSec(file) {
  if (path.basename(file) !== 'sec.mjs') return false;
  let dir = path.dirname(file);
  for (let i = 0; i < 4; i++) {
    dir = path.dirname(dir);
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg && pkg.name === 'claude-secretary') return true;
    } catch { /* keep looking */ }
  }
  return false;
}

// What a job runs: the study scan and bank sync through a global `sec` when there is one (no model
// call), else claude -p.
export const SEC_JOBS = { study: ['study', 'scan'], bank: ['plaid', 'sync'] };
export function jobArgs(job, { claude, sec = null, settings }) {
  if (SEC_JOBS[job.kind] && sec) return [sec, ...SEC_JOBS[job.kind]];
  return [claude, ...claudeArgs(job.kind, settings)];
}

// Jobs that need the internet (#126). launchd runs a job missed while the Mac slept as soon as it
// wakes, often before Wi-Fi is back, so these first wait for the network: one HEAD request to
// claude.ai every few seconds (any answer counts) for up to about 4 minutes, then the job runs either
// way. Plain sh with no single quote or % (it goes inside a crontab line's quotes), and if curl is
// missing it runs at once.
export const NETWORK_JOBS = ['morning', 'evening', 'triage', 'bank'];
export const WAIT_FOR_NETWORK = 'n=0; while [ "$n" -lt 40 ]; do command -v curl >/dev/null 2>&1 || break; '
  + 'curl -s -o /dev/null --head --max-time 5 https://claude.ai/ && break; n=$((n+1)); sleep 3; done; '
  + '[ "$n" -gt 0 ] && echo "claude-secretary: waited for the network ($n tries)"; exec "$@"';

// Extra environment for a job (#128). A `claude -p` run starts its first turn after a short wait for
// MCP servers (5 s by default), and a claude.ai connector (Gmail, Google Calendar) still connecting
// then has no tools in that run: the brief said "the Gmail connector didn't respond". A job that
// reads connectors waits up to 20 s for them first (Claude Code's own variables, as the connector
// calendar sync does). Jobs that run `sec` alone, or claude with sec only, need nothing.
export const CONNECTOR_WAIT_MS = 20000;
export function jobEnv(job, { sec = null, settings }) {
  const env = { SECRETARY_SCHEDULED: '1' };
  if (SEC_JOBS[job.kind] && sec) return env;
  if (!claudeArgs(job.kind, settings).some((a) => String(a).startsWith('mcp__'))) return env;
  return { ...env, MCP_CONNECTION_NONBLOCKING: '0', MCP_CONNECT_TIMEOUT_MS: String(CONNECTOR_WAIT_MS), CLAUDE_CODE_MCP_STARTUP_WAIT_MS: String(CONNECTOR_WAIT_MS) };
}

// claude.ai connectors load only when Claude Code is signed in with a claude.ai account, not with an
// API key (#128). A key set for every session in Claude Code's own settings would also apply to the
// scheduled runs, which then read no mail and no calendar. Read-only look; [] when nothing's wrong or
// no job uses a connector.
export const API_KEY_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];
export function connectorLoginWarnings(jobs, settings, { configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude') } = {}) {
  if (!jobs.some((j) => Object.keys(jobEnv(j, { settings })).includes('MCP_CONNECTION_NONBLOCKING'))) return [];
  let st = null;
  try { st = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8')); } catch { return []; }
  const out = [];
  if (st?.apiKeyHelper) out.push('Claude Code\'s settings.json sets apiKeyHelper, so scheduled runs sign in with an API key and get no claude.ai connectors (Gmail, Google Calendar). Remove it, or use /login with your claude.ai account.');
  const vars = API_KEY_VARS.filter((k) => st?.env && typeof st.env === 'object' && st.env[k]);
  if (vars.length) out.push(`Claude Code's settings.json sets ${vars.join(', ')} in env, so scheduled runs don't use your claude.ai login and get no claude.ai connectors (Gmail, Google Calendar).`);
  return out;
}

// What the scheduler runs: the job's own command, behind the network wait for NETWORK_JOBS.
export function programArgs(job, ctx) {
  const args = jobArgs(job, ctx);
  return NETWORK_JOBS.includes(job.kind) ? ['/bin/sh', '-c', WAIT_FOR_NETWORK, 'claude-secretary-job', ...args] : args;
}

function logPath(kind) {
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const name = { study: 'study-scan.log', triage: 'inbox-triage.log', bank: 'bank-sync.log' }[kind] || `briefing-${kind}.log`;
  return path.join(base, 'claude-secretary', name);
}

// launchd and cron start jobs with a bare PATH; give them node's, claude's and sec's dirs.
function jobPath(claude, sec = null) {
  const dirs = [path.dirname(claude), ...(sec ? [path.dirname(sec)] : []), path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  return [...new Set(dirs)].join(':');
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function launchAgentsDir() { return path.join(os.homedir(), 'Library', 'LaunchAgents'); }
export function plistPath(kind) { return path.join(launchAgentsDir(), `${LABEL}.${kind}.plist`); }

export function plist(job, { claude, sec = null, cwd, settings }) {
  const args = programArgs(job, { claude, sec, settings });
  const intervals = job.weekdays.flatMap((d) => (job.times || [job]).map((t) => `    <dict><key>Weekday</key><integer>${d}</integer><key>Hour</key><integer>${t.hour}</integer><key>Minute</key><integer>${t.minute}</integer></dict>`));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}.${job.kind}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>WorkingDirectory</key><string>${xml(cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(jobPath(claude, SEC_JOBS[job.kind] ? sec : null))}</string>
    <key>HOME</key><string>${xml(os.homedir())}</string>
${Object.entries(jobEnv(job, { sec, settings })).map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join('\n')}
  </dict>
  <key>StartCalendarInterval</key>
  <array>
${intervals.join('\n')}
  </array>
  <key>StandardOutPath</key><string>${xml(logPath(job.kind))}</string>
  <key>StandardErrorPath</key><string>${xml(logPath(job.kind))}</string>
</dict>
</plist>
`;
}

// One line per time of day (a triage or bank job has several), all marked with the job's kind.
export function cronLines(job, ctx) {
  return (job.times || [job]).map((t) => cronLine({ ...job, hour: t.hour, minute: t.minute }, ctx));
}

export function cronLine(job, { claude, sec = null, cwd, settings }) {
  const q = (s) => `'${s}'`;
  const own = SEC_JOBS[job.kind] ? sec : null;
  const raw = jobArgs(job, { claude, sec: own, settings });
  for (const v of [raw[0], cwd, logPath(job.kind), jobPath(claude, own)]) {
    if (unsafeValue(v)) throw new Error(`Path "${v}" contains characters that can't go in a crontab line`);
  }
  const cmd = programArgs(job, { claude, sec: own, settings }).map(q).join(' ');
  const env = Object.entries(jobEnv(job, { sec: own, settings })).map(([k, v]) => `${k}=${v}`).join(' ');
  return `${job.minute} ${job.hour} * * ${job.weekdays.join(',')} cd ${q(cwd)} && ${env} PATH=${q(jobPath(claude, own))} ${cmd} >> ${q(logPath(job.kind))} 2>&1 ${CRON_MARK} ${job.kind}`;
}

function readCrontab() {
  const r = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout : '';
}

function writeCrontab(text) {
  const r = spawnSync('crontab', ['-'], { input: text, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`crontab failed: ${(r.stderr || '').trim()}`);
}

const stripOurs = (text) => text.split('\n').filter((l) => !l.includes(CRON_MARK)).join('\n').replace(/\n+$/, '');

function launchctl(...args) {
  return spawnSync('launchctl', args, { encoding: 'utf8' });
}

// What's installed right now, without changing anything.
export function installedJobs() {
  const kind = scheduler();
  if (kind === 'launchd') return KINDS.filter((k) => fs.existsSync(plistPath(k))).map((k) => ({ kind: k, file: plistPath(k) }));
  if (kind === 'cron') {
    return readCrontab().split('\n').filter((l) => l.includes(CRON_MARK)).map((l) => ({ kind: l.split(CRON_MARK).pop().trim(), line: l }));
  }
  return [];
}

// Hand-made launchd jobs for the secretary that `sec schedule` didn't write (e.g. a triage job
// made before 1.2.0), found by label or by running a /secretary: skill or `sec` (#142). Each says
// which kind of job it seems to run, so a second copy of a job `sec schedule` runs is flagged:
// two runs at once make every note twice.
export function jobKindOf(text) {
  const t = String(text);
  if (/secretary:briefing\s+morning/.test(t)) return 'morning';
  if (/secretary:briefing\s+evening/.test(t)) return 'evening';
  if (/secretary:inbox\s+triage/.test(t)) return 'triage';
  if (/secretary:expenses\s+sync|plaid\s+sync/.test(t)) return 'bank';
  if (/study\s+scan|secretary:study/.test(t)) return 'study';
  return null;
}
export function otherJobs({ dir = launchAgentsDir(), wanted = [] } = {}) {
  if (scheduler() !== 'launchd' && dir === launchAgentsDir()) return [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.plist') && !f.startsWith(`${LABEL}.`)); } catch { return []; }
  const kinds = new Set(wanted.map((j) => j.kind));
  const out = [];
  for (const f of files) {
    const file = path.join(dir, f);
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    // By label, or by running one of the jobs; a dashboard service (`sec.mjs ui`) or a path that
    // merely mentions claude-secretary is not a job.
    const kind = jobKindOf(text);
    if (!/^com\.cwnaze\.claude-secretary\./.test(f) && !kind) continue;
    const label = (text.match(/<key>Label<\/key>\s*<string>([^<]+)<\/string>/) || [])[1] || f.replace(/\.plist$/, '');
    out.push({ file, label, kind, duplicate: !!(kind && kinds.has(kind)) || undefined });
  }
  return out;
}
export function otherJobsWarning(other) {
  const dup = other.filter((o) => o.duplicate);
  if (!dup.length) return undefined;
  return `${dup.map((o) => `${o.label} (${o.kind})`).join(', ')} also run${dup.length === 1 ? 's' : ''} a job sec schedule runs, so it runs twice and makes every note twice. Remove the extra with \`sec schedule remove-other <label> --confirmed\` after the user says yes (the file is kept in ~/.cache/claude-secretary/launchagents-backup).`;
}

// Takes a hand-made job out of launchd and moves its file to a backup folder (#142).
export function removeOtherJob(label, { dir = launchAgentsDir(), backup = path.join(os.homedir(), '.cache', 'claude-secretary', 'launchagents-backup'), unload = true } = {}) {
  const hit = otherJobs({ dir }).find((o) => o.label === label || path.basename(o.file) === label);
  if (!hit) throw new Error(`No hand-made secretary job "${label}". \`sec schedule\` lists them under other_jobs.`);
  if (unload) launchctl('bootout', `gui/${process.getuid()}/${hit.label}`);
  fs.mkdirSync(backup, { recursive: true });
  const dest = path.join(backup, `${path.basename(hit.file, '.plist')}.${Date.now()}.plist`);
  fs.copyFileSync(hit.file, dest);
  fs.rmSync(hit.file, { force: true });
  return { removed: hit.label, kind: hit.kind, backup: dest };
}

// Replace any existing secretary jobs with the ones in Settings.md.
export function installSchedule({ settings, cwd, claude, sec = null, dryRun = false, plaidLinked = 0 }) {
  const kind = scheduler();
  const jobs = scheduledJobs(settings, { plaidLinked });
  if (kind === 'none') throw new Error(`Automatic briefings aren't supported on ${process.platform} yet. Use your system's task scheduler to run: claude ${claudeArgs('morning', settings).join(' ')}`);
  if (!claude) throw new Error('Could not find the `claude` command. Pass --claude /path/to/claude.');
  const ctx = { claude, sec, cwd, settings };

  if (kind === 'launchd') {
    const files = jobs.map((j) => ({ kind: j.kind, file: plistPath(j.kind), content: plist(j, ctx) }));
    // #129: launchd jobs can't read Calendar.app; the brief uses the copy the last interactive read saved.
    const apple = String(settings.calendar_apple || '').toLowerCase() === 'macos'
      ? 'Scheduled briefs can\'t read Apple Calendar directly (macOS gives calendar access to the app you granted it to). They use the copy saved the last time the dashboard or `sec` in your terminal read it, and say how old it is. For always-current events in scheduled runs, add your iCloud calendars as calendar_feeds.'
      : undefined;
    if (dryRun) return { scheduler: kind, dry_run: true, jobs, files, sec: sec || undefined, apple_calendar: apple };
    removeSchedule();
    fs.mkdirSync(launchAgentsDir(), { recursive: true });
    fs.mkdirSync(path.dirname(logPath('morning')), { recursive: true });
    const uid = process.getuid();
    for (const f of files) {
      fs.writeFileSync(f.file, f.content);
      const r = launchctl('bootstrap', `gui/${uid}`, f.file);
      if (r.status !== 0) throw new Error(`launchctl bootstrap ${f.file} failed: ${(r.stderr || '').trim()}`);
    }
    return { scheduler: kind, jobs, files: files.map((f) => f.file), apple_calendar: apple };
  }

  const lines = jobs.flatMap((j) => cronLines(j, ctx));
  if (dryRun) return { scheduler: kind, dry_run: true, jobs, lines, sec: sec || undefined };
  const rest = stripOurs(readCrontab());
  writeCrontab([rest, ...lines].filter(Boolean).join('\n') + '\n');
  return { scheduler: kind, jobs, lines };
}

// Remove every secretary briefing job. Needs no config, so uninstall can always run it.
export function removeSchedule({ dryRun = false } = {}) {
  const kind = scheduler();
  const found = installedJobs();
  if (dryRun || !found.length) return { scheduler: kind, dry_run: dryRun || undefined, removed: [], found };
  if (kind === 'launchd') {
    const uid = process.getuid();
    for (const j of found) { launchctl('bootout', `gui/${uid}/${LABEL}.${j.kind}`); fs.rmSync(j.file, { force: true }); }
  } else if (kind === 'cron') {
    const rest = stripOurs(readCrontab());
    if (rest.trim()) writeCrontab(`${rest}\n`);
    else spawnSync('crontab', ['-r']);
  }
  return { scheduler: kind, removed: found.map((j) => j.kind) };
}
