// Unattended runs (#66): what a scheduled job (`sec schedule`, launchd/crontab) may use and when it
// runs. Scheduled runs follow the core skill's "Unattended mode": no questions, no permission
// prompts, drafts only, only `sec` and the connector read/draft tools below, a short summary.
// (This replaces the Claude Duet integration; the local scheduler is now the supported way.)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inboxes } from './email.mjs';
import { classify } from './guard.mjs';

export const BANK_EVERY_HOURS = 4;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

// Settings from the Claude Duet integration, removed in 1.2.0. Old Settings.md files may still
// carry them: they are read, ignored, and accepted by `--set` without an error.
export const RETIRED_SETTINGS = ['duet', 'duet_session_name', 'duet_triage_every_hours'];

export function validateUnattendedSettings(s) {
  const errs = [];
  const n = Number(s.triage_every_hours ?? 3);
  if (!Number.isInteger(n) || n < 0 || n > 12) errs.push('triage_every_hours must be a whole number from 0 to 12 (0 = triage only with the briefs)');
  return errs;
}

const mins = (t) => { const m = String(t ?? '').trim().match(TIME); return m ? +m[1] * 60 + +m[2] : null; };
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
export const dayList = (v) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(','))
  .map((d) => String(d).trim().toLowerCase().slice(0, 3)).filter((d) => DAYS.includes(d)))]
  .sort((a, b) => DAYS.indexOf(a) - DAYS.indexOf(b));

// Inbox triage times: every triage_every_hours hours from work_start to work_end, leaving out any
// slot within an hour of a brief (the morning and evening briefs triage too). 0: none.
export function triageTimes(s) {
  const every = Number(s.triage_every_hours ?? 3);
  const start = mins(s.work_start); const end = mins(s.work_end);
  if (!Number.isInteger(every) || every <= 0 || start === null || end === null || end <= start) return [];
  const briefs = ['briefing_morning', 'briefing_evening'].map((k) => mins(s[k])).filter((m) => m !== null);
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

// The calendar connector's MCP server name (calendar_connector), the one place it is read.
// Claude Code names claude.ai connectors "claude.ai <Name>" and their tools
// mcp__claude_ai_<Name>__<tool>; anything that isn't a plain name falls back to Google Calendar.
export function calendarServer(s) {
  const v = String(s?.calendar_connector ?? '').trim();
  return /^[A-Za-z0-9_.-]{1,80}$/.test(v) ? v : 'claude_ai_Google_Calendar';
}

// The calendar connector's read tools, by full name (an allow rule must name the tool in full or
// as mcp__<server>__<glob>). Google Calendar's are known; another calendar connector is assumed
// to use the same names, and `sec ics connector sync` says which tools it really has if not.
export function calendarReadTools(s) {
  const server = calendarServer(s);
  const names = KNOWN_CONNECTOR_TOOLS[server] || KNOWN_CONNECTOR_TOOLS.claude_ai_Google_Calendar;
  return names.map((t) => `mcp__${server}__${t}`).filter((t) => classify(t, {}) === null);
}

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
    else {
      // No server named (the default connector inbox): Claude's own Gmail connector, the same way
      // the calendar falls back to claude_ai_Google_Calendar. Another provider's tools go in
      // the inbox's server setting or briefing_allowed_tools.
      tools.push(...toolsOf('claude_ai_Gmail'));
      hints.push(`${label}: Gmail's read/draft tools are allowed; for another mail connector, name it in the inbox's server setting (its search/read and create-draft tools, never send, reply or forward)`);
    }
  }
  if (s.calendar_backend === 'connector') {
    // A scheduled brief reads the calendar through its connector; Google Calendar's read tools are
    // known by name. Other calendar connectors: add their read tools to briefing_allowed_tools.
    const server = calendarServer(s);
    if (KNOWN_CONNECTOR_TOOLS[server]) tools.push(...toolsOf(server));
    else hints.push(`your calendar connector (${server}): its read tools only, never create, update or delete`);
  }
  // Belt and braces: nothing the guard would gate ever goes on the allow list.
  const safe = [...new Set(tools)].filter((t) => !t.startsWith('mcp__') || classify(t, {}) === null);
  return { tools: safe, hints };
}

// The tools a scheduled brief or triage run gets: briefing_allowed_tools when the user set it,
// else the connector read/draft tools from the configured backends, so a scheduled run can read
// mail and the calendar without hand-editing Settings.md.
export function unattendedTools(s) {
  const own = (Array.isArray(s.briefing_allowed_tools) ? s.briefing_allowed_tools : []).map(String).filter(Boolean);
  const tools = own.length > 1 || (own.length === 1 && own[0] !== 'Bash(sec *)') ? own : sessionTools(s).tools;
  return [...new Set(['Bash(sec *)', ...tools])].filter((t) => !t.startsWith('mcp__') || classify(t, {}) === null);
}
