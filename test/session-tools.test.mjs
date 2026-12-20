import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultSettings } from '../skills/secretary/scripts/lib/config.mjs';
import { validateSettings } from '../skills/secretary/scripts/lib/wizard.mjs';
import { sessionTools, pluginState, KNOWN_CONNECTOR_TOOLS } from '../skills/secretary/scripts/lib/session-tools.mjs';
import { classify } from '../skills/secretary/scripts/lib/guard.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');

test('session tools follow the backends; never a gated tool', () => {
  const base = defaultSettings();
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
});

test('pluginState reads Claude Code\'s installed and enabled plugins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-plugin-'));
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    assert.deepEqual(pluginState(), { installed: false });
    fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'secretary@cwnaze': [{ scope: 'user', version: '1.0.0' }] } }));
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'secretary@cwnaze': true } }));
    assert.deepEqual(pluginState(), { installed: true, id: 'secretary@cwnaze', scope: 'user', version: '1.0.0', enabled: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'secretary@cwnaze': false } }));
    assert.equal(pluginState().enabled, false);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});

test('Claude Duet is gone: no settings, no command, old duet keys in Settings.md are ignored', () => {
  for (const k of ['duet', 'duet_session_name', 'duet_triage_every_hours']) assert.ok(!(k in defaultSettings()), k);
  // Values that the old validation would have refused no longer matter.
  assert.deepEqual(validateSettings({ ...defaultSettings(), duet: 'maybe', duet_session_name: '$(x)', duet_triage_every_hours: 99 }), []);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-noduet-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  const run = (...args) => spawnSync(process.execPath, [SEC, ...args], { env, encoding: 'utf8' });
  let r = run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'timezone=UTC');
  assert.equal(r.status, 0, r.stderr);
  const sp = path.join(home, 'V', 'Secretary', 'Settings.md');
  assert.ok(!/^duet/m.test(fs.readFileSync(sp, 'utf8')), 'new Settings.md has no duet keys');
  // A Settings.md written by 1.1 still has them: everything keeps working.
  fs.writeFileSync(sp, fs.readFileSync(sp, 'utf8').replace(/^timezone:/m, 'duet: on\nduet_session_name: Secretary\nduet_triage_every_hours: 3\ntimezone:'));
  r = run('config');
  assert.equal(r.status, 0, r.stderr);
  r = run('init', '--non-interactive', '--set', 'briefing_morning=07:00');
  assert.equal(r.status, 0, r.stderr);
  r = run('schedule', 'show');
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /Duet/);
  const show = JSON.parse(r.stdout);
  assert.deepEqual(show.wanted.map((j) => j.kind), ['morning', 'evening']);
  assert.deepEqual(show.suggested_allowed_tools, ['Bash(sec *)']);
  // The command itself is gone.
  r = run('duet', 'setup');
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(run('help').stdout, /duet/i);
});
