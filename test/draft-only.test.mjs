// Email drafts from the dashboard chat, and the locked draft-only mode (email_mode: draft_only).
// Every send path is checked: `sec email send`, the Resend backend, the permission levels, the
// guard hook (MCP tools and Bash), unattended runs and the chat agent. No network, no real Claude.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, defaultSettings, permission, checkGate, GateError, emailDraftOnly } from '../skills/secretary/scripts/lib/config.mjs';
import { API_BACKENDS, DraftOnlyError, EMAIL_MODES } from '../skills/secretary/scripts/lib/email.mjs';
import { validateSettings } from '../skills/secretary/scripts/lib/wizard.mjs';
import { decide, classify, classifyBash, decideSettings, isUnlock } from '../skills/secretary/scripts/lib/guard.mjs';
import { claudeArgs } from '../skills/secretary/scripts/lib/schedule.mjs';
import { saveSettings, settingsView } from '../skills/secretary/scripts/lib/settings-api.mjs';
import { createServer, listen } from '../skills/secretary/scripts/lib/server.mjs';
import { chatArgs, chatTools, voicePrompt, draftCall, draftSaved, createChatManager, DENIED_SEC } from '../skills/secretary/scripts/lib/chat.mjs';

process.env.ENGRAM_CONFIG = path.join(os.tmpdir(), `no-engram-${process.pid}.json`);
const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const GUARD = path.join(here, '..', 'hooks', 'guard.mjs');
const homeEnv = (home) => ({ HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming') });
const RKEY = 're_TestKey_0123456789abcdef';
const GMAIL = { email_inboxes: ['me'], inbox_me_provider: 'connector', inbox_me_server: 'claude_ai_Gmail' };
const LOCKED = { ...defaultSettings(), email_mode: 'draft_only', permission_send_email: 'auto' };
// What only the user does: edit Settings.md (or use the Settings page, or `sec init` in a terminal).
const userSets = (vault, key, value) => {
  const f = path.join(vault, 'Secretary', 'Settings.md');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(new RegExp(`^${key}: .*$`, 'm'), `${key}: ${value}`));
};

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-draft-'));
  const env = { ...process.env, ...homeEnv(h), XDG_CACHE_HOME: path.join(h, '.cache'), SECRETARY_CONFIG: '', RESEND_API_KEY: '', SECRETARY_SCHEDULER: 'none' };
  const run = (args, { stdin = '', extra = {} } = {}) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...env, ...extra }, input: stdin, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
  };
  const hook = (payload) => {
    const r = spawnSync(process.execPath, [GUARD], { env, input: JSON.stringify({ hook_event_name: 'PreToolUse', ...payload }), encoding: 'utf8' });
    assert.equal(r.status, 0);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
  };
  return { h, env, run, hook, vault: path.join(h, 'V') };
}

test('draft-only: the setting defaults to normal, validates, and fails closed on an unknown value', () => {
  const d = defaultSettings();
  assert.equal(d.email_mode, 'normal');
  assert.deepEqual(EMAIL_MODES, ['normal', 'draft_only']);
  assert.equal(emailDraftOnly(d), false);
  assert.equal(emailDraftOnly({}), false, 'older settings without the key keep working');
  assert.equal(emailDraftOnly({ email_mode: 'draft_only' }), true);
  assert.equal(emailDraftOnly({ email_mode: 'draftonly' }), true, 'a typo locks, never unlocks');
  assert.deepEqual(validateSettings({ ...d, email_mode: 'draft_only' }).filter((e) => e.includes('email_mode')), []);
  assert.equal(validateSettings({ ...d, email_mode: 'draftonly' }).filter((e) => e.includes('email_mode')).length, 1);
});

test('draft-only: permission levels that would allow sending are locked off', () => {
  for (const level of ['off', 'ask', 'auto']) {
    const s = { ...LOCKED, permission_send_email: level };
    assert.equal(permission(s, 'send_email'), 'off', level);
    assert.throws(() => checkGate(s, 'send_email', true), (e) => e instanceof GateError && e.code === 'draft_only' && e.exitCode === 3 && /draft_only/.test(e.message));
  }
  // Only email is locked: the other actions keep their levels.
  for (const a of ['send_invites', 'contact_people', 'manage_calendar']) assert.equal(permission({ ...LOCKED, [`permission_${a}`]: 'auto' }, a), 'auto', a);
  assert.equal(permission({ ...LOCKED, email_mode: 'normal' }, 'send_email'), 'auto');
  assert.equal(checkGate({ ...LOCKED, email_mode: 'normal' }, 'send_email', false), 'auto');
});

test('draft-only: the Resend backend refuses to send before any request', async () => {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init }); return new Response('{"id":"x"}', { status: 200 }); };
  const inbox = { name: 'default', provider: 'resend', from: 'Me <me@example.com>', addresses: [], legacy: true };
  const cfg = (s) => ({ settings: s, pointer: { resend_api_key: RKEY } });
  const payload = { from: 'Me <me@example.com>', to: ['a@b.co'], subject: 's', text: 't' };
  const locked = API_BACKENDS.resend.client(cfg(LOCKED), inbox, { fetch, base: 'https://api.test' });
  assert.throws(() => locked.send(payload), DraftOnlyError);
  assert.equal(calls.length, 0, 'nothing reached the API');
  await locked.listReceived({ limit: 1 }); // reading still works
  assert.equal(calls.length, 1);
  const open = API_BACKENDS.resend.client(cfg({ ...LOCKED, email_mode: 'normal' }), inbox, { fetch, base: 'https://api.test' });
  await open.send(payload);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.method, 'POST');
});

test('draft-only: sec email send is refused end to end, whatever permission_send_email says', async () => {
  const { h, vault } = home();
  const got = [];
  const srv = http.createServer((req, res) => { got.push(req.url); res.setHeader('content-type', 'application/json'); res.end(req.url.startsWith('/emails/receiving') ? '{"object":"list","has_more":false,"data":[]}' : '{"id":"sent-1"}'); });
  const port = await listen(srv, 0);
  const run = (args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [SEC, ...args], { env: { ...process.env, ...homeEnv(h), XDG_CACHE_HOME: path.join(h, '.cache'), SECRETARY_CONFIG: '', RESEND_API_KEY: RKEY, SECRETARY_RESEND_API_URL: `http://127.0.0.1:${port}` } });
    let o = ''; let e = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { e += d; });
    p.on('close', (code) => { let json = null; try { json = JSON.parse(o); } catch { /* not json */ } resolve({ code, out: o, err: e, json }); });
    p.stdin.end();
  });
  try {
    const send = ['email', 'send', '--to', 'ana@x.co', '--subject', 'Hello', '--text', 'Hi Ana'];
    assert.equal((await run(['init', '--non-interactive', '--vault', vault, '--set', 'email_backend=resend', '--set', 'resend_from=Me <me@example.com>', '--set', 'permission_send_email=auto', '--set', 'email_mode=draft_only'])).code, 0);
    assert.match(fs.readFileSync(path.join(vault, 'Secretary', 'Settings.md'), 'utf8'), /^email_mode: draft_only$/m);
    for (const args of [send, [...send, '--confirmed'], [...send, '--dry-run'], ['email', 'send', '--confirmed']]) {
      const r = await run(args);
      assert.equal(r.code, 3, `${args.join(' ')}: ${r.out}${r.err}`);
      assert.match(r.err, /draft_only/);
    }
    assert.equal(got.length, 0, 'no request reached the API');
    const can = await run(['can', 'send_email']);
    assert.equal(can.code, 3);
    assert.equal(can.out.trim(), 'off');
    const st = await run(['email', 'status']);
    assert.equal(st.json.email_mode, 'draft_only');
    assert.equal(st.json.permission_send_email, 'off');
    // Reading mail is untouched.
    assert.equal((await run(['email', 'list'])).code, 0);
    // `sec init` without a terminal (an agent's Bash tool) can't lift the lock, or move to an unlocked vault.
    const settingsText = fs.readFileSync(path.join(vault, 'Secretary', 'Settings.md'), 'utf8');
    for (const args of [['init', '--non-interactive', '--set', 'email_mode=normal'], ['init', '--non-interactive', '--set', 'EMAIL_MODE=normal'], ['init', '--non-interactive', '--vault', path.join(h, 'Other')], ['init', '--non-interactive', '--root', 'Elsewhere']]) {
      const r = await run(args);
      assert.equal(r.code, 3, `${args.join(' ')}: ${r.err}`);
      assert.match(r.err, /only be lifted by you/);
    }
    assert.equal(fs.readFileSync(path.join(vault, 'Secretary', 'Settings.md'), 'utf8'), settingsText);
    assert.ok(!fs.existsSync(path.join(h, 'Other')));
    assert.equal((await run(['init', '--non-interactive', '--set', 'timezone=America/Chicago'])).code, 0, 'other settings still change');
    assert.equal((await run(['init', '--non-interactive', '--vault', vault, '--set', 'email_mode=draft_only'])).code, 0, 'the same vault, still locked');
    // The user turns it back off; permission_send_email applies again.
    userSets(vault, 'email_mode', 'normal');
    const ok = await run(send);
    assert.equal(ok.code, 0, ok.err);
    assert.equal(ok.json.id, 'sent-1');
    assert.match(fs.readFileSync(path.join(vault, 'Secretary', 'Log.md'), 'utf8'), /send_email/);
  } finally { srv.close(); }
});

test('draft-only: sec email draft saves a draft note and never sends, in either mode', () => {
  const { run, vault } = home();
  assert.equal(run(['init', '--non-interactive', '--vault', vault, '--set', 'email_mode=draft_only']).code, 0);
  const r = run(['email', 'draft', '--to', 'Ana <ana@x.co>, bo@x.co', '--cc', 'cy@x.co', '--subject', 'Re: Lunch?', '--in-reply-to', 'thread-17', '--stdin'], { stdin: 'Hi Ana,\n\nThursday works.\n' });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.drafted, true);
  assert.equal(r.json.sent, false);
  assert.equal(r.json.email_mode, 'draft_only');
  assert.deepEqual(r.json.to, ['Ana <ana@x.co>', 'bo@x.co']);
  const note = fs.readFileSync(path.join(vault, r.json.note), 'utf8');
  assert.match(r.json.note, /Inbox[\\/]Drafts[\\/]/);
  for (const re of [/^type: draft$/m, /^status: draft$/m, /^channel: email$/m, /^in_reply_to: thread-17$/m, /^cc: cy@x\.co$/m, /Thursday works\./]) assert.match(note, re);
  assert.match(fs.readFileSync(path.join(vault, 'Secretary', 'Log.md'), 'utf8'), /draft_email/);
  for (const [args, why] of [
    [['email', 'draft', '--subject', 'x', '--text', 'y'], /--to/],
    [['email', 'draft', '--to', 'nope', '--subject', 'x', '--text', 'y'], /not an email address/],
    [['email', 'draft', '--to', 'a@b.co', '--text', 'y'], /--subject/],
    [['email', 'draft', '--to', 'a@b.co', '--subject', 'x'], /body/],
    [['email', 'draft', '--to', 'a@b.co', '--subject', 'x', '--text', 'y', '--inbox', 'nope'], /No inbox/],
  ]) {
    const bad = run(args);
    assert.equal(bad.code, 1, args.join(' '));
    assert.match(bad.err, why);
  }
  // The guard never treats a draft as a send.
  const { hook } = home();
  assert.equal(hook({ tool_name: 'Bash', tool_input: { command: 'sec email draft --to a@b.co --subject x --text y' } }), null);
});

test('draft-only: the guard hook denies every send, MCP or Bash, and still allows drafts', () => {
  const { run, hook, vault } = home();
  const mcpSend = { tool_name: 'mcp__claude_ai_Gmail__send_email', tool_input: { to: 'x@y.com' } };
  const bashSend = (c) => ({ tool_name: 'Bash', tool_input: { command: `sec email send --to a@b.co --subject Hi --text yo${c}` } });
  run(['init', '--non-interactive', '--vault', vault, '--set', 'permission_send_email=auto', '--set', 'email_mode=draft_only']);
  for (const p of [mcpSend, { ...mcpSend, tool_name: 'mcp__claude_ai_Gmail__send_draft' }, { tool_name: 'mcp__resend__send_email', tool_input: {} }, bashSend(''), bashSend(' --confirmed'), { tool_name: 'Bash', tool_input: { command: 'bash -lc "sec email send --confirmed"' } }]) {
    const d = hook(p);
    assert.equal(d?.permissionDecision, 'deny', JSON.stringify(p));
    assert.match(d.permissionDecisionReason, /draft_only/);
  }
  assert.equal(hook({ ...mcpSend, tool_name: 'mcp__claude_ai_Gmail__create_draft' }), null, 'drafting is allowed');
  assert.equal(hook({ ...mcpSend, tool_name: 'mcp__claude_ai_Gmail__search_threads' }), null);
  // Other actions keep their own levels.
  assert.equal(hook({ tool_name: 'mcp__claude_ai_Google_Calendar__create_event', tool_input: {} }).permissionDecision, 'ask');
  assert.match(fs.readFileSync(path.join(vault, 'Secretary', 'Log.md'), 'utf8'), /blocked by guard/);
  // An agent can't lift the lock through sec init in Bash, or move the secretary to another vault.
  const bash = (command) => hook({ tool_name: 'Bash', tool_input: { command } });
  for (const c of ['sec init --non-interactive --set email_mode=normal', 'sec init --set EMAIL_MODE=normal --non-interactive', 'sec init --non-interactive --vault /tmp/other', 'sec init --non-interactive --root Elsewhere',
    'bash -lc "sec init --set email_mode=normal" && sec email send --to a@b.co --confirmed', 'node /x/sec.mjs init --set=email_mode=normal']) {
    const d = bash(c);
    assert.equal(d?.permissionDecision, 'deny', c);
    assert.match(d.permissionDecisionReason, /only the user can lift/);
  }
  assert.equal(bash('sec init --non-interactive --set email_mode=draft_only'), null, 'tightening is fine');
  // The setup skill's own write (the same vault and root) still goes through while locked.
  assert.equal(bash(`sec init --non-interactive --vault ${vault} --root Secretary --set briefing_morning=08:00`), null);
  assert.equal(hook({ tool_name: 'Bash', tool_input: { command: 'sec init --non-interactive --vault V --set timezone=UTC' }, cwd: path.dirname(vault) }), null, 'a relative vault from the session\'s folder');
  assert.equal(bash(`sec init --non-interactive --vault ${vault} --root Other`).permissionDecision, 'deny', 'another root');
  assert.equal(bash('sec init --non-interactive --set timezone=UTC'), null);
  assert.equal(bash('sec init --non-interactive --set permission_contact_people=auto').permissionDecision, 'ask', 'turning a permission up asks');
  // Back to normal (the user edits Settings.md): auto defers to Claude Code's own permissions again.
  userSets(vault, 'email_mode', 'normal');
  assert.equal(hook(mcpSend), null);
  assert.equal(bash('sec init --non-interactive --vault /tmp/other'), null, 'unlocked: a vault change is not gated');
  assert.equal(bash('sec init --non-interactive --set permission_send_email=auto').permissionDecision, 'ask');
  assert.equal(bash('sec init --non-interactive --set permission_send_email=off'), null);
  assert.equal(decide('send_email', 'off', { draftOnly: true }).permissionDecision, 'deny');
  assert.equal(decide('manage_calendar', 'auto', { draftOnly: true }), null, 'the lock is about email only');
});

test('draft-only: sec init settings changes are classified for the guard', () => {
  const g = (c) => classifyBash(c).map((h) => `${h.action}${h.unlock ? ':unlock' : ''}${h.loosen ? ':loosen' : ''}`);
  assert.deepEqual(g('sec init --non-interactive --set email_mode=normal'), ['change_settings:unlock']);
  assert.deepEqual(g('sec init --set email_mode=draft_only'), []);
  assert.deepEqual(g('sec init --set permission_send_email=ask --set email_mode=normal'), ['change_settings:unlock:loosen']);
  assert.deepEqual(g('sec init --vault ~/V'), ['change_settings'], 'a vault is only an unlock when it differs');
  const [hv] = classifyBash('sec init --vault ~/V --root Secretary');
  assert.equal(isUnlock(hv, { vault: path.join(os.homedir(), 'V'), root: 'Secretary' }), false, 'same vault and root');
  assert.equal(isUnlock(hv, { vault: '/elsewhere', root: 'Secretary' }), true);
  assert.equal(isUnlock(classifyBash('sec init --vault V')[0], { vault: '/home/x/V', root: 'Secretary' }, { cwd: '/home/x' }), false, 'relative to the command\'s cwd');
  assert.equal(isUnlock(classifyBash('sec init --root Other')[0], { vault: '/v', root: 'Secretary' }), true);
  assert.equal(isUnlock(hv, null), true, 'settings unreadable: any vault counts');
  assert.equal(decideSettings(hv, true, { vault: path.join(os.homedir(), 'V'), root: 'Secretary' }), null);
  assert.equal(decideSettings(hv, true, { vault: '/elsewhere', root: 'Secretary' }).permissionDecision, 'deny');
  assert.deepEqual(g('sec init --non-interactive'), []);
  assert.deepEqual(g('sec note new --type draft --title X --stdin <<\'EOF\'\nsec init --set email_mode=normal\nEOF'), [], 'a note mentioning it is not');
  const unlock = { action: 'change_settings', unlock: true, loosen: false };
  assert.equal(decideSettings(unlock, true).permissionDecision, 'deny');
  assert.equal(decideSettings(unlock, false), null);
  assert.equal(decideSettings(unlock, null).permissionDecision, 'ask', 'unreadable settings: ask');
  assert.equal(decideSettings({ ...unlock, unlock: false, loosen: true }, true).permissionDecision, 'ask');
});

test('draft-only: unattended runs and the chat never get a send tool', () => {
  const tools = ['Bash(sec *)', 'mcp__claude_ai_Gmail__search_threads', 'mcp__claude_ai_Gmail__create_draft', 'mcp__claude_ai_Gmail__send_email', 'mcp__claude_ai_Gmail__send_draft'];
  const allowed = (s) => { const a = claudeArgs('morning', s); const i = a.indexOf('--allowedTools'); return i < 0 ? [] : a.slice(i + 1); };
  const locked = allowed({ ...LOCKED, briefing_allowed_tools: tools });
  assert.ok(locked.includes('mcp__claude_ai_Gmail__create_draft') && locked.includes('mcp__claude_ai_Gmail__search_threads'));
  assert.ok(!locked.some((t) => /send/.test(t)), locked.join(' '));
  // Since #66 an unattended run never gets a send tool in normal mode either; it keeps read and draft tools.
  const normal = allowed({ ...LOCKED, email_mode: 'normal', briefing_allowed_tools: tools });
  assert.ok(normal.includes('mcp__claude_ai_Gmail__create_draft') && !normal.some((t) => /send/.test(t)), normal.join(' '));
  // The chat agent's allow list never holds a gated tool.
  const st = chatTools({ ...LOCKED, ...GMAIL, briefing_allowed_tools: tools }).allowed;
  assert.ok(st.includes('mcp__claude_ai_Gmail__create_draft'));
  assert.ok(!st.some((t) => t.startsWith('mcp__') && classify(t, {}) !== null), st.join(' '));
});

test('draft-only: settings change only through the settings paths, never the chat agent', async () => {
  const { h, run, vault } = home();
  assert.equal(run(['init', '--non-interactive', '--vault', vault, '--set', 'email_mode=draft_only']).code, 0);
  const settings = path.join(vault, 'Secretary', 'Settings.md');
  const before = fs.readFileSync(settings, 'utf8');
  // What the chat agent can run (Bash(sec *) minus DENIED_SEC) can't touch Settings.md.
  for (const args of [['note', 'set', 'Secretary/Settings.md', 'email_mode=normal'], ['note', 'append', 'Secretary/Settings.md', '--text', 'email_mode: normal'], ['note', 'new', '--type', 'note', '--title', 'Settings', '--field', 'email_mode=normal']]) {
    assert.equal(run(args).code, 1, args.join(' '));
  }
  assert.equal(fs.readFileSync(settings, 'utf8'), before);
  // `sec config` only prints settings (allowed in the chat since #68); `sec init` is what writes them.
  for (const rule of ['Bash(sec init *)', 'Bash(sec email send *)', 'Bash(claude-secretary *)']) assert.ok(DENIED_SEC.includes(rule), rule);
  const { allowed } = chatTools({ ...LOCKED, ...GMAIL });
  assert.ok(!allowed.some((t) => /Edit|Write|Settings/.test(t)), allowed.join(' '));
  // The dashboard's Settings page is a settings path: it shows the mode and can change it.
  const prev = process.env.HOME; const prevU = process.env.USERPROFILE; const prevC = process.env.SECRETARY_CONFIG;
  Object.assign(process.env, homeEnv(h)); process.env.SECRETARY_CONFIG = '';
  try {
    const cfg = loadConfig();
    const view = settingsView(cfg);
    assert.equal(view.values.email_mode, 'draft_only');
    assert.throws(() => saveSettings(cfg, { version: view.version, changes: { email_mode: 'sometimes' } }), (e) => e.status === 422);
    saveSettings(cfg, { version: view.version, changes: { email_mode: 'normal' } });
    assert.equal(loadConfig().settings.email_mode, 'normal');
  } finally {
    process.env.HOME = prev; if (prevU === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevU;
    if (prevC === undefined) delete process.env.SECRETARY_CONFIG; else process.env.SECRETARY_CONFIG = prevC;
  }
});

test('chat drafts: the prompt says how to save a draft, and the lock when it is on', () => {
  const s = { ...defaultSettings(), ...GMAIL, timezone: 'UTC', tone: 'warm', signature: 'Casey' };
  const p = voicePrompt(s);
  assert.match(p, /Email drafts:/);
  assert.match(p, /mcp__claude_ai_Gmail__create_draft/);
  assert.match(p, /sec email draft --to/);
  assert.match(p, /has not been sent/);
  assert.doesNotMatch(p, /draft_only/);
  assert.match(voicePrompt({ ...s, email_mode: 'draft_only' }), /locked to drafts \(email_mode: draft_only\)/);
  // No email connector (the default connector inbox gets Gmail's tools since #66): drafts go to the vault.
  const vaultOnly = voicePrompt({ ...defaultSettings(), email_backend: 'none', timezone: 'UTC' });
  assert.match(vaultOnly, /Save it with `sec email draft`/);
  // The session still can't send.
  const args = chatArgs({ ...s, email_mode: 'draft_only' }, { sessionId: '550e8400-e29b-41d4-a716-446655440000' });
  const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'));
  assert.ok(allowed.includes('mcp__claude_ai_Gmail__create_draft'));
  assert.ok(!allowed.some((t) => /send/.test(t)));
  assert.ok(args.includes('Bash(sec email send *)'));
});

test('chat drafts: tool calls that save a draft are recognised and reported as not sent', () => {
  assert.deepEqual(draftCall({ name: 'Bash', input: { command: "sec email draft --to a@b.co --subject 'Re: x' --stdin <<'EOF'\nhi\nEOF" } }), { kind: 'sec' });
  assert.equal(draftCall({ name: 'Bash', input: { command: 'sec email send --to a@b.co' } }), null);
  assert.equal(draftCall({ name: 'mcp__claude_ai_Gmail__send_draft', input: {} }), null, 'a send is never a draft');
  assert.equal(draftCall({ name: 'mcp__claude_ai_Gmail__list_drafts', input: {} }), null);
  const c = draftCall({ name: 'mcp__claude_ai_Gmail__create_draft', input: { to: ['ana@x.co'], subject: 'Lunch' } });
  assert.deepEqual(c, { kind: 'connector', to: 'ana@x.co', subject: 'Lunch' });
  assert.equal(draftSaved(c, { content: 'ok' }), 'Draft saved in your email drafts, not sent: “Lunch” to ana@x.co.');
  assert.equal(draftSaved(c, { is_error: true, content: 'denied' }), null);
  const out = JSON.stringify({ drafted: true, sent: false, note: 'Secretary/Inbox/Drafts/Re Lunch.md', to: ['ana@x.co'], subject: 'Re: Lunch' });
  assert.equal(draftSaved({ kind: 'sec' }, { content: [{ type: 'text', text: out }] }), 'Draft saved, not sent: “Re: Lunch” to ana@x.co (Secretary/Inbox/Drafts/Re Lunch.md).');
  assert.equal(draftSaved({ kind: 'sec' }, { content: 'Error: --to is required' }), null);
  assert.equal(draftSaved({ kind: 'sec' }, { content: JSON.stringify({ drafted: true, sent: true }) }), null);
});

// A fake Claude Code that, asked for a draft, runs `sec email draft` like the real session would
// (tool_use → tool_result → spoken read-back), and asked to send, says it can't.
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ spawn: args }) + '\\n');
const sid = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let buf = '';
process.stdin.on('data', (c) => {
  buf += c; let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    const text = JSON.parse(line).message.content;
    let reply = 'Okay.';
    if (text.includes('draft')) {
      const command = "sec email draft --to ana@x.co --subject 'Re: Lunch' --stdin";
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command } }] }, parent_tool_use_id: null, session_id: sid });
      const r = spawnSync(process.execPath, [process.env.FAKE_SEC, 'email', 'draft', '--to', 'ana@x.co', '--subject', 'Re: Lunch', '--stdin'], { input: 'Thursday works.', encoding: 'utf8' });
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: r.stdout || r.stderr, is_error: r.status !== 0 }] }, parent_tool_use_id: null, session_id: sid });
      reply = 'I saved a reply to Ana saying Thursday works. It has not been sent.';
    } else if (text.includes('send')) reply = 'Email is locked to drafts, so I can not send it.';
    out({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] }, parent_tool_use_id: null, session_id: sid });
    out({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: sid });
  }
});
process.stdin.on('end', () => process.exit(0));
`;

test('chat drafts: asking the voice chat for a draft saves it, shows it as not sent, and sends nothing', async (t) => {
  const { h, run, vault } = home();
  const fake = path.join(h, 'claude'); fs.writeFileSync(fake, FAKE, { mode: 0o755 });
  const logFile = path.join(h, 'fake.log'); fs.writeFileSync(logFile, '');
  assert.equal(run(['init', '--non-interactive', '--vault', vault, '--set', 'email_mode=draft_only', '--set', 'permission_send_email=auto']).code, 0);
  const env = { ...homeEnv(h), SECRETARY_CONFIG: '', FAKE_LOG: logFile, FAKE_SEC: SEC, XDG_CACHE_HOME: path.join(h, '.cache') };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const chat = createChatManager({ getConfig: () => loadConfig(), claude: fake, plugin: { installed: true, enabled: true } });
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig: () => loadConfig(), chat });
  const port = await listen(server, 0);
  t.after(() => { chat.closeAll(); server.close(); for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const say = async (text, session) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/chat/message`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` }, body: JSON.stringify({ text, ...(session ? { session } : {}) }) });
    return (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const lines = await say('draft a reply to Ana saying Thursday works');
  const status = lines.find((l) => l.type === 'status');
  assert.equal(status?.text, 'Writing a draft');
  const action = lines.find((l) => l.type === 'action');
  assert.ok(action, JSON.stringify(lines));
  assert.equal(action.ok, true);
  assert.equal(action.draft, true);
  assert.match(action.text, /^Draft saved, not sent: “Re: Lunch” to ana@x\.co/);
  assert.match(lines.filter((l) => l.type === 'delta').map((l) => l.text).join(''), /has not been sent/);
  const drafts = fs.readdirSync(path.join(vault, 'Secretary', 'Inbox', 'Drafts'));
  assert.deepEqual(drafts, ['Re Lunch.md']);
  assert.match(fs.readFileSync(path.join(vault, 'Secretary', 'Inbox', 'Drafts', drafts[0]), 'utf8'), /Thursday works\./);
  // The session it ran in could not send, and the lock shows in GET /api/chat.
  const spawnArgs = JSON.parse(fs.readFileSync(logFile, 'utf8').split('\n')[0]).spawn;
  assert.ok(spawnArgs.includes('Bash(sec email send *)'));
  assert.match(spawnArgs[spawnArgs.indexOf('--append-system-prompt') + 1], /locked to drafts/);
  const view = await (await fetch(`http://127.0.0.1:${port}/api/chat`)).json();
  assert.deepEqual(view.email, { mode: 'draft_only', drafts: true, send: false });
  assert.doesNotMatch(fs.readFileSync(path.join(vault, 'Secretary', 'Log.md'), 'utf8'), /\| send_email \|[^\n]*\| done/);
});
