// The tools an unattended or dashboard Claude Code session may use without a permission prompt:
// `sec` plus the read and draft tools of the user's email and calendar connectors, never a tool
// the guard would gate. The dashboard chat (lib/chat.mjs) allows exactly this list.
// Also pluginState(): whether the secretary plugin is installed and enabled for Claude Code.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inboxes } from './email.mjs';
import { classify } from './guard.mjs';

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

// Tools a session needs to run without stopping for a permission prompt (in a non-interactive
// run a prompt would stall it), from the configured backends. `hints` covers connectors whose tool names Secretary can't know.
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
