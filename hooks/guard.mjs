#!/usr/bin/env node
// PreToolUse hook: enforces the secretary's outbound permissions on MCP tools, and on
// Bash commands that run the secretary's own gated `sec` commands (email send, ics writes),
// and asks before `sec update --confirmed`.
// Silent (no decision) for anything it doesn't classify, or when the user has
// no secretary config, so it never gets in the way of unrelated work.

import { classify, classifyBash, decide, decideSettings, SETTINGS_CHANGE } from '../skills/secretary/scripts/lib/guard.mjs';
import { loadConfig, permission, emailDraftOnly } from '../skills/secretary/scripts/lib/config.mjs';
import { logAction } from '../skills/secretary/scripts/lib/vault.mjs';

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

// Each hit: { action, confirmed }. An MCP tool acts as soon as it is called, so it counts as
// confirmed; a sec command without --confirmed is refused by sec itself under "ask" (exit 4).
function hitsFor(input) {
  if (input.tool_name === 'Bash') return classifyBash(input.tool_input?.command);
  const action = classify(input.tool_name, input.tool_input);
  return action ? [{ action, confirmed: true }] : [];
}

async function main() {
  let input;
  try { input = JSON.parse(await readStdin()); } catch { return; }
  let hits = [];
  try { hits = hitsFor(input); } catch { return; } // unclassifiable: stay out of the way
  if (!hits.length) return;

  let cfg = null; let readable = true;
  try {
    cfg = loadConfig({ required: false });
    if (!cfg) return; // secretary not set up: stay out of the way
  } catch {
    readable = false; // config exists but is unreadable: fail closed for gated actions
  }
  // The strictest answer wins when one command line runs several gated commands.
  let decision = null; let action = null;
  for (const h of hits) {
    if (h.action === SETTINGS_CHANGE) {
      const d = decideSettings(h, readable ? emailDraftOnly(cfg.settings) : null, readable ? { vault: cfg.vault, root: cfg.root } : null, { cwd: typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd() });
      if (d && (!decision || d.permissionDecision === 'deny')) { decision = d; action = SETTINGS_CHANGE; }
      if (decision?.permissionDecision === 'deny') break;
      continue;
    }
    const level = h.level ?? (readable ? permission(cfg.settings, h.action) : null); // h.level: `sec update` always asks
    const draftOnly = readable && h.action === 'send_email' && emailDraftOnly(cfg.settings);
    const d = level === 'ask' && !h.confirmed ? null : decide(h.action, level, { draftOnly });
    if (d && (!decision || d.permissionDecision === 'deny')) { decision = d; action = h.action; }
    if (decision?.permissionDecision === 'deny') break;
  }
  if (!decision) return;
  if (cfg && decision.permissionDecision === 'deny') {
    const target = input.tool_name === 'Bash' ? 'sec (Bash)' : input.tool_name;
    try { logAction(cfg, { action, target, summary: 'blocked by guard', status: 'blocked' }); } catch { /* best effort */ }
  }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...decision } }));
}

main().catch(() => { /* never crash the session */ });
