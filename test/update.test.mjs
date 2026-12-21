// `sec update` / `claude-secretary update` (1.2.0): version compare, release notes, the plan,
// settings/vault migrations (dry run and real), the whole flow against a fake npm registry and a
// fake `claude`, the guard, and the chat's deny list. Every run uses a temp HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseVersion, compareVersions, parseChangelog, changelogBetween, planUpdate, installedVersion, installKind, formatReport, MIGRATIONS, planAfter, withMainPid,
} from '../skills/secretary/scripts/lib/update.mjs';
import { classifySecArgs, classifyBash, decide } from '../skills/secretary/scripts/lib/guard.mjs';
import { DENIED_SEC } from '../skills/secretary/scripts/lib/chat.mjs';
import { readNoteText } from '../skills/secretary/scripts/lib/yaml.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const SEC = path.join(ROOT, 'skills', 'secretary', 'scripts', 'sec.mjs');
const CLI = path.join(ROOT, 'cli', 'claude-secretary.mjs');
const GUARD = path.join(ROOT, 'hooks', 'guard.mjs');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const NOWIN = { skip: process.platform === 'win32' ? 'uses sh scripts as fake claude/npm' : false };

const homeEnv = (home) => ({ HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming') });

// A temp HOME with its own Claude config dir and no global npm package, unless the test adds one.
function sandbox(extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-update-'));
  const env = {
    ...process.env, ...homeEnv(home),
    XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '',
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    SECRETARY_NPM_GLOBAL_ROOT: '', SECRETARY_SCHEDULER: 'none',
    // Never look at this machine's services or ports: no probe, systemd dirs inside the temp HOME.
    SECRETARY_UI_PROBE_PORTS: '', SECRETARY_UI_STARTED_BY: '', SECRETARY_UI_RESTART_WAIT_MS: '5000',
    SECRETARY_SYSTEMD_SYSTEM_DIR: path.join(home, 'etc-systemd'), SECRETARY_SYSTEMD_USER_DIR: path.join(home, '.config', 'systemd', 'user'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    SECRETARY_NPM_REGISTRY: 'http://127.0.0.1:9/', SECRETARY_CHANGELOG_URL: 'http://127.0.0.1:9/{ref}',
    ...extra,
  };
  const run = (args, opts = {}) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...env, ...(opts.env || {}) }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
  };
  // Async, so an in-process fake registry can answer while it runs.
  const runAsync = (file, args, opts = {}) => new Promise((resolve) => {
    const c = spawn(process.execPath, [file, ...args], { env: { ...env, ...(opts.env || {}) } });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.stdin.end();
    c.on('close', (code) => { let json = null; try { json = JSON.parse(out); } catch { /* text */ } resolve({ code, out, err, json }); });
  });
  return { home, env, run, runAsync };
}

function writePlugins(home, entry) {
  const dir = path.join(home, '.claude', 'plugins');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'secretary@cwnaze': [entry] } }));
}

const CHANGELOG = `# Changelog

## Unreleased
- not out yet

## 1.2.0 — 2026-12-27
- New: \`sec update\`.
- A long line that wraps
  onto the next line.

## 1.1.1 — 2026-12-19
- Fix one.

## 1.1.0 — 2026-12-12
- Feature.
`;

// A fake registry and changelog host on 127.0.0.1.
async function fakeNet({ latest = '1.2.0', changelog = CHANGELOG } = {}) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/claude-secretary/latest') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ name: 'claude-secretary', version: latest })); return; }
    if (req.url === `/cl/v${latest}/CHANGELOG.md`) { res.end(changelog); return; }
    res.statusCode = 404; res.end('nope');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { env: { SECRETARY_NPM_REGISTRY: base, SECRETARY_CHANGELOG_URL: `${base}/cl/{ref}/CHANGELOG.md` }, hits, close: () => new Promise((r) => srv.close(r)) };
}

// Fake `claude` and `npm` on PATH that record their arguments. `claude plugin update` can also
// move installed_plugins.json to a new version, the way the real one does.
function fakeBin(home, { pluginAfter = null, failNpm = false } = {}) {
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin, { recursive: true });
  const log = path.join(home, 'calls.log');
  const after = pluginAfter ? `cat > "${path.join(home, '.claude', 'plugins', 'installed_plugins.json')}" <<'JSON'\n${JSON.stringify({ version: 2, plugins: { 'secretary@cwnaze': [pluginAfter] } })}\nJSON\n` : '';
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\necho "claude $*" >> "${log}"\nif [ "$1 $2" = "plugin update" ]; then\n:\n${after}fi\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\necho "npm $*" >> "${log}"\nexit ${failNpm ? 1 : 0}\n`, { mode: 0o755 });
  // sudo -n runs the rest (so `install` really copies into the test's own folder); systemctl only records.
  fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/sh\necho "sudo $*" >> "${log}"\n[ "$1" = "-n" ] && shift\nexec "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'systemctl'), `#!/bin/sh\necho "systemctl $*" >> "${log}"\nexit 0\n`, { mode: 0o755 });
  // launchctl kickstart -k: stops the old fake dashboard and starts a new one that reports pluginAfter's version.
  const cache = path.join(home, '.cache', 'claude-secretary');
  fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/sh
echo "launchctl $*" >> "${log}"
if [ "$1" = "kickstart" ]; then
  f="${cache}/dashboard-$SECRETARY_FAKE_PORT.json"
  old=$(sed -n 's/.*"pid": *\\([0-9]*\\).*/\\1/p' "$f")
  kill "$old" 2>/dev/null
  "${process.execPath}" -e "setInterval(()=>{},1e6)" sec.mjs ui >/dev/null 2>&1 &
  printf '{"pid": %s, "port": %s, "host": "127.0.0.1", "version": "${pluginAfter?.version || '0.0.0'}", "root": "/x", "started_by": {"kind": "launchd", "label": "com.example.ui"}}' "$!" "$SECRETARY_FAKE_PORT" > "$f"
fi
exit 0
`, { mode: 0o755 });
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}`, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}

test('update: semver compare, prereleases included', () => {
  assert.deepEqual(parseVersion('v1.2.3-beta.1+build'), { major: 1, minor: 2, patch: 3, pre: ['beta', '1'] });
  assert.equal(parseVersion('1.2'), null);
  assert.equal(parseVersion(''), null);
  const order = ['1.0.0', '1.1.0-alpha', '1.1.0-alpha.1', '1.1.0-alpha.beta', '1.1.0-beta.2', '1.1.0-beta.11', '1.1.0-rc.1', '1.1.0', '1.1.1', '1.10.0', '2.0.0'];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) assert.equal(compareVersions(order[i], order[j]), Math.sign(i - j), `${order[i]} vs ${order[j]}`);
  }
  assert.equal(compareVersions('1.2.0+a', '1.2.0+b'), 0);
  assert.throws(() => compareVersions('1.2', '1.2.0'), /Not a version/);
});

test('update: release notes between two versions, newest first', () => {
  const all = parseChangelog(CHANGELOG);
  assert.deepEqual(all.map((s) => s.version), ['1.2.0', '1.1.1', '1.1.0'], 'Unreleased is skipped');
  assert.equal(all[0].date, '2026-12-27');
  assert.deepEqual(all[0].lines, ['New: `sec update`.', 'A long line that wraps onto the next line.']);
  assert.deepEqual(changelogBetween(CHANGELOG, '1.1.0', '1.2.0').map((s) => s.version), ['1.2.0', '1.1.1']);
  assert.deepEqual(changelogBetween(CHANGELOG, '1.1.1', '1.1.1'), []);
  assert.deepEqual(changelogBetween(CHANGELOG, '1.2.0-beta.1', '1.2.0').map((s) => s.version), ['1.2.0']);
  // The real changelog parses too.
  const real = parseChangelog(fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'));
  assert.ok(real.length >= 2 && real.every((s) => parseVersion(s.version) && s.lines.length), 'every released section has lines');
});

test('update: the plan for each way Secretary can be installed', () => {
  const base = { running: '1.1.1', kind: 'plugin', claude: true, global: null, plugin: { installed: true, id: 'secretary@cwnaze', scope: 'user', version: '1.1.1' } };
  let p = planUpdate(base, '1.2.0');
  assert.deepEqual(p.steps.map((s) => s.id), ['plugin']);
  assert.deepEqual(p.steps[0].commands, [['claude', 'plugin', 'marketplace', 'update', 'cwnaze'], ['claude', 'plugin', 'update', 'secretary@cwnaze', '--scope', 'user']]);
  assert.deepEqual(planUpdate(base, '1.1.1').steps, [], 'up to date');
  assert.deepEqual(planUpdate({ ...base, plugin: { ...base.plugin, version: '1.3.0' } }, '1.2.0').steps, [], 'ahead of npm (merged, not yet approved there)');
  assert.deepEqual(planUpdate({ ...base, plugin: { ...base.plugin, scope: 'project' } }, '1.2.0').steps[0].commands[1].slice(-2), ['--scope', 'project']);
  p = planUpdate({ ...base, plugin: { ...base.plugin, scope: 'managed' } }, '1.2.0');
  assert.deepEqual(p.steps, []); assert.match(p.notes.join(), /admin/);
  p = planUpdate({ ...base, claude: false }, '1.2.0');
  assert.deepEqual(p.steps, []); assert.match(p.notes.join(), /\/plugin update secretary@cwnaze/);
  p = planUpdate({ ...base, plugin: { installed: false } }, '1.2.0');
  assert.deepEqual(p.steps, []); assert.match(p.notes.join(), /claude-secretary@latest install/);
  p = planUpdate({ ...base, global: { root: '/g/claude-secretary', version: '1.1.0' } }, '1.2.0');
  assert.deepEqual(p.steps.map((s) => s.id), ['plugin', 'package']);
  assert.deepEqual(p.steps[1].commands, [['npm', 'install', '--global', 'claude-secretary@1.2.0']]);
  assert.match(planUpdate({ ...base, kind: 'npx', running: '1.1.0' }, '1.2.0').notes.join(), /npx claude-secretary@latest/);
  assert.match(planUpdate({ ...base, kind: 'git' }, '1.2.0').notes.join(), /git pull/);
  // Which version counts as installed: the plugin's, then the global package's, then the running copy's.
  assert.equal(installedVersion(base), '1.1.1');
  assert.equal(installedVersion({ ...base, plugin: { installed: false }, global: { version: '1.0.0' } }), '1.0.0');
  assert.equal(installedVersion({ ...base, plugin: { installed: false } }), '1.1.1');
  assert.equal(installKind(ROOT, null), 'git');
  assert.equal(installKind('/home/u/.npm/_npx/abc/node_modules/claude-secretary', null), 'npx');
  assert.equal(installKind('/home/u/.claude/plugins/cache/cwnaze/secretary/1.1.1', null), 'plugin');
});

test('update: migrations are a dry run without --confirmed, keep what the user set, and run once', () => {
  const { home, run } = sandbox();
  const V = path.join(home, 'V');
  assert.equal(run(['init', '--non-interactive', '--vault', V, '--set', 'name=Casey', '--set', 'timezone=America/New_York', '--set', 'calendar_feeds=https://a.example/one.ics']).code, 0);
  assert.equal(run(['update', '--migrate-only']).json.pending.length, 0, 'a fresh setup needs nothing');

  // Make it look like an older version wrote it: settings missing, a feed in the vault, a folder gone.
  const sp = path.join(V, 'Secretary', 'Settings.md');
  const ptrFile = path.join(home, '.claude-secretary.json');
  fs.writeFileSync(ptrFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(ptrFile, 'utf8')), resend_api_key: 're_keepme123' }));
  let text = fs.readFileSync(sp, 'utf8')
    .replace(/^voice: .*\n/m, '').replace(/^ui_theme: .*\n/m, '').replace(/^grade_scale:.*\n(  - .*\n)*/m, '')
    .replace(/^name: .*$/m, 'name: Casey\ncalendar_feeds:\n  - https://b.example/two.ics\nmy_custom_key: keep');
  text += '\nMy own note under the settings.\n';
  fs.writeFileSync(sp, text);
  fs.rmSync(path.join(V, 'Secretary', 'Follow-ups'), { recursive: true, force: true });
  const before = { settings: fs.readFileSync(sp, 'utf8'), ptr: fs.readFileSync(ptrFile, 'utf8') };

  const dry = run(['update', '--migrate-only']);
  assert.equal(dry.code, 0, dry.err);
  assert.equal(dry.json.dry_run, true);
  const byId = Object.fromEntries(dry.json.pending.map((m) => [m.id, m.items]));
  assert.deepEqual(byId['feeds-to-pointer'], ['calendar_feeds']);
  assert.deepEqual(byId['settings-new-keys'].sort(), ['grade_scale', 'ui_theme', 'voice']);
  assert.ok(byId['vault-layout'].some((x) => /Follow-ups\/$/.test(x)), JSON.stringify(byId['vault-layout']));
  assert.equal(fs.readFileSync(sp, 'utf8'), before.settings, 'dry run writes nothing');
  assert.equal(fs.readFileSync(ptrFile, 'utf8'), before.ptr);
  assert.equal(fs.existsSync(path.join(V, 'Secretary', 'Follow-ups')), false);

  const r = run(['update', '--migrate-only', '--confirmed']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.applied.map((m) => m.id), ['feeds-to-pointer', 'settings-new-keys', 'vault-layout']);
  const after = fs.readFileSync(sp, 'utf8');
  const { data, body } = readNoteText(after);
  assert.equal(data.voice, 'off'); assert.equal(data.ui_theme, 'bronze'); assert.equal(data.grade_scale[0], 'A=93');
  assert.equal(data.calendar_feeds, undefined, 'feeds left the vault');
  assert.equal(data.name, 'Casey'); assert.equal(data.my_custom_key, 'keep'); assert.equal(data.timezone, 'America/New_York');
  assert.match(body, /My own note under the settings\./, 'the body is kept');
  const ptr = JSON.parse(fs.readFileSync(ptrFile, 'utf8'));
  assert.deepEqual(ptr.calendar_feeds, ['https://a.example/one.ics', 'https://b.example/two.ics'], 'merged, none lost');
  assert.equal(ptr.resend_api_key, 're_keepme123', 'keys are left alone');
  assert.ok(fs.existsSync(path.join(V, 'Secretary', 'Follow-ups')));
  assert.match(fs.readFileSync(path.join(V, 'Secretary', 'Log.md'), 'utf8'), /\| update \| settings → current \| feeds-to-pointer, settings-new-keys, vault-layout \| done \|/);
  // The settings still load and validate the same way.
  const cfg = run(['config']).json;
  assert.equal(cfg.settings.name, 'Casey'); assert.equal(cfg.settings.voice, 'off');
  assert.equal(cfg.settings.calendar_feeds.length, 2);

  const again = run(['update', '--migrate-only', '--confirmed']);
  assert.equal(again.code, 0);
  assert.deepEqual(again.json.applied, [], 'idempotent');
  assert.equal(fs.readFileSync(sp, 'utf8'), after);

  // Not set up: migrations are skipped, not an error.
  const blank = sandbox();
  const s = blank.run(['update', '--migrate-only', '--confirmed']);
  assert.equal(s.code, 0); assert.match(s.json.skipped, /not set up/);
  assert.ok(MIGRATIONS.every((m) => m.id && m.describe && m.check && m.apply));
});

test('update --check / --dry-run / no --confirmed: report only, against a fake registry', NOWIN, async () => {
  const net = await fakeNet();
  try {
    const sb = sandbox(net.env);
    writePlugins(sb.home, { scope: 'user', version: '1.1.1', installPath: path.join(sb.home, 'nowhere') });
    const bin = fakeBin(sb.home);
    const env = { ...net.env, PATH: bin.PATH };
    const chk = await sb.runAsync(SEC, ['update', '--check'], { env });
    assert.equal(chk.code, 0, chk.err);
    assert.equal(chk.json.installed, '1.1.1'); assert.equal(chk.json.latest, '1.2.0'); assert.equal(chk.json.update_available, true);
    assert.deepEqual(chk.json.changelog.map((s) => s.version), ['1.2.0']);
    assert.deepEqual(chk.json.steps.map((s) => s.id), ['plugin'], JSON.stringify(chk.json.notes));
    assert.equal(chk.json.release_notes, 'https://github.com/cwnaze/claude-secretary/releases/tag/v1.2.0');
    for (const args of [['update', '--dry-run'], ['update']]) {
      const r = await sb.runAsync(SEC, args, { env });
      assert.equal(r.code, args.length === 1 ? 4 : 0, r.err);
      if (args.length === 1) { assert.equal(r.json.needs_confirmation, true); assert.match(r.err, /--confirmed/); }
    }
    assert.ok(bin.calls().every((c) => c === 'claude --version'), `nothing was updated: ${bin.calls()}`);
    const txt = await sb.runAsync(SEC, ['update', '--check', '--text'], { env });
    assert.match(txt.out, /Installed: 1\.1\.1/); assert.match(txt.out, /What's new:\n {2}1\.2\.0 \(2026-12-27\)\n {3}- New: `sec update`\./);
    assert.match(txt.out, /\$ claude plugin update secretary@cwnaze --scope user/);
    // The CLI prints the same report, and won't update without a yes when nobody can answer.
    const cli = await sb.runAsync(CLI, ['update'], { env });
    assert.equal(cli.code, 1); assert.match(cli.out, /Latest on npm: 1\.2\.0/); assert.match(cli.err, /needs --yes/);
    const cliCheck = await sb.runAsync(CLI, ['update', '--check'], { env });
    assert.equal(cliCheck.code, 0);
    // Already on the latest: up to date.
    writePlugins(sb.home, { scope: 'user', version: '1.2.0' });
    const same = await sb.runAsync(SEC, ['update'], { env });
    assert.equal(same.code, 0); assert.equal(same.json.up_to_date, true); assert.deepEqual(same.json.changelog, []);
  } finally { await net.close(); }
  // The registry can't be reached: a plain error, nothing changed.
  const off = sandbox();
  const r = off.run(['update', '--check']);
  assert.equal(r.code, 1); assert.match(r.err, /Could not reach 127\.0\.0\.1/);
});

test('update --confirmed: updates the plugin and global package, then migrates with the new code', NOWIN, async () => {
  const net = await fakeNet();
  try {
    const sb = sandbox(net.env);
    const V = path.join(sb.home, 'V');
    assert.equal(sb.run(['init', '--non-interactive', '--vault', V]).code, 0);
    const sp = path.join(V, 'Secretary', 'Settings.md');
    fs.writeFileSync(sp, fs.readFileSync(sp, 'utf8').replace(/^voice: .*\n/m, ''));
    // "The new version": a copy of this package's code, as Claude Code would put it in its cache.
    const newCopy = path.join(sb.home, '.claude', 'plugins', 'cache', 'cwnaze', 'secretary', '1.2.0');
    fs.mkdirSync(newCopy, { recursive: true });
    fs.cpSync(path.join(ROOT, 'skills'), path.join(newCopy, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(newCopy, 'package.json'), JSON.stringify({ name: 'claude-secretary', version: '1.2.0', type: 'module' }));
    writePlugins(sb.home, { scope: 'user', version: '1.1.1', installPath: path.join(sb.home, 'old') });
    const groot = path.join(sb.home, 'npm-global');
    fs.mkdirSync(path.join(groot, 'claude-secretary'), { recursive: true });
    fs.writeFileSync(path.join(groot, 'claude-secretary', 'package.json'), JSON.stringify({ name: 'claude-secretary', version: '1.1.1' }));
    const bin = fakeBin(sb.home, { pluginAfter: { scope: 'user', version: '1.2.0', installPath: newCopy } });
    const env = { ...net.env, PATH: bin.PATH, SECRETARY_NPM_GLOBAL_ROOT: groot };

    const r = await sb.runAsync(SEC, ['update', '--confirmed'], { env });
    assert.equal(r.code, 0, `${r.err}\n${r.out}`);
    assert.deepEqual(bin.calls().filter((c) => c !== 'claude --version'), [
      'claude plugin marketplace update cwnaze',
      'claude plugin update secretary@cwnaze --scope user',
      'npm install --global claude-secretary@1.2.0',
    ]);
    assert.equal(r.json.ok, true); assert.equal(r.json.from, '1.1.1'); assert.equal(r.json.now, '1.2.0');
    assert.equal(r.json.migrations.by, newCopy, 'migrations ran from the new version');
    assert.deepEqual(r.json.migrations.applied.map((m) => m.id), ['settings-new-keys']);
    assert.equal(readNoteText(fs.readFileSync(sp, 'utf8')).data.voice, 'off');
    assert.match(r.json.notes.join(), /\/reload-plugins/);
    const log = fs.readFileSync(path.join(V, 'Secretary', 'Log.md'), 'utf8');
    assert.match(log, /\| update \| 1\.1\.1 → 1\.2\.0 \| plugin, package, settings-new-keys \| done \|/);
    assert.equal((log.match(/\| update \|/g) || []).length, 1, 'one row: the new code was told not to log its part');
  } finally { await net.close(); }
});

test('update --confirmed: a failed step is reported and the run exits 1', NOWIN, async () => {
  const net = await fakeNet();
  try {
    const sb = sandbox(net.env);
    writePlugins(sb.home, { scope: 'user', version: '1.2.0' });
    const groot = path.join(sb.home, 'g');
    fs.mkdirSync(path.join(groot, 'claude-secretary'), { recursive: true });
    fs.writeFileSync(path.join(groot, 'claude-secretary', 'package.json'), JSON.stringify({ name: 'claude-secretary', version: '1.0.0' }));
    const bin = fakeBin(sb.home, { failNpm: true });
    const r = await sb.runAsync(SEC, ['update', '--confirmed', '--text'], { env: { ...net.env, PATH: bin.PATH, SECRETARY_NPM_GLOBAL_ROOT: groot } });
    assert.equal(r.code, 1);
    assert.match(r.out, /FAILED: Update the global npm package/);
    assert.match(r.out, /run the update again/);
  } finally { await net.close(); }
});

test('update: the short report caps long release notes; --full shows them all', () => {
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i} ${'x'.repeat(200)}`);
  const r = { installed: '1.0.0', latest: '1.1.0', components: {}, changelog: [{ version: '1.1.0', date: 'd', lines }], steps: [], migrations: { pending: [] }, notes: [] };
  const short = formatReport(r);
  assert.match(short, /… and 4 more/);
  assert.ok(short.split('\n').every((l) => l.length < 175));
  assert.equal((formatReport(r, { full: true }).match(/line \d+ x+/g) || []).length, 12);
});

test('guard: sec update --confirmed always asks; reads and dry runs pass', () => {
  assert.deepEqual(classifySecArgs(['update', '--confirmed']), { action: 'update', confirmed: true, level: 'ask' });
  assert.equal(classifySecArgs(['update', '--check']), null);
  assert.equal(classifySecArgs(['update', '--dry-run', '--confirmed']), null);
  assert.equal(classifySecArgs(['update']).confirmed, false, 'sec itself exits 4 without --confirmed');
  assert.equal(classifySecArgs(['update', '--migrate-only', '--confirmed']).action, 'update');
  assert.equal(classifyBash('cd ~ && sec update --confirmed --text')[0]?.action, 'update');
  for (const level of ['off', 'ask', 'auto', null]) assert.equal(decide('update', level).permissionDecision, 'ask');

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-update-guard-'));
  const env = { ...process.env, ...homeEnv(home), SECRETARY_CONFIG: '' };
  spawnSync(process.execPath, [SEC, 'init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'permission_manage_calendar=auto'], { env });
  const hook = (command) => {
    const r = spawnSync(process.execPath, [GUARD], { env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8' });
    assert.equal(r.status, 0);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
  };
  const asked = hook('sec update --confirmed');
  assert.equal(asked.permissionDecision, 'ask'); assert.match(asked.permissionDecisionReason, /sec update/);
  assert.equal(hook('sec update --check'), null);
  assert.equal(hook('sec update'), null, 'sec refuses it without --confirmed');
});

test('update: the dashboard chat can never run it', () => {
  for (const d of ['Bash(sec update)', 'Bash(sec update *)', 'Bash(claude-secretary *)', 'Bash(npx claude-secretary *)']) assert.ok(DENIED_SEC.includes(d), d);
  assert.equal(PKG_VERSION, JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version);
});

// ---------- #100: dashboards and services after an update ----------

// A process whose command line reads like a dashboard (`… sec.mjs ui`), for state files to point at.
function fakeDashboardProcess() {
  return spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)', 'sec.mjs', 'ui'], { stdio: 'ignore' });
}
function writeState(home, st) {
  const dir = path.join(home, '.cache', 'claude-secretary');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `dashboard-${st.port}.json`), JSON.stringify({ host: '127.0.0.1', root: '/x', started_at: new Date().toISOString(), ...st }));
}
const readState = (home, port) => { try { return JSON.parse(fs.readFileSync(path.join(home, '.cache', 'claude-secretary', `dashboard-${port}.json`), 'utf8')); } catch { return null; } };
const killQuietly = (pid) => { try { process.kill(pid); } catch { /* gone */ } };

// The dashboard unit 1.2.0's `sec hosting systemd` wrote from the plugin's own bin/sec.
const PINNED_UNIT = (home) => [
  '[Unit]', 'Description=Secretary dashboard (sec ui, 127.0.0.1 only)', 'After=network-online.target', 'Wants=network-online.target', '',
  '[Service]', 'Type=simple', 'User=ubuntu', `Environment=HOME=${home}`, 'WorkingDirectory=/home/ubuntu/vault',
  `ExecStart=/usr/bin/node ${home}/.claude/plugins/cache/cwnaze/secretary/1.1.1/skills/secretary/scripts/sec.mjs ui --port 7410`,
  'Restart=on-failure', 'RestartSec=5', '', '[Install]', 'WantedBy=multi-user.target', '',
].join('\n');

test('update: what happens to running dashboards, pinned units and jobs (plan)', () => {
  const stable = { path: '/home/u/.local/share/claude-secretary/sec-launch.mjs', kind: 'launcher' };
  const dash = (port, version, started_by, root = '/home/u/.claude/plugins/cache/cwnaze/secretary/1.1.1') => ({ port, pid: 100 + port, version, root, started_by });
  const facts = {
    stable,
    dashboards: [
      dash(7410, '1.1.1', { kind: 'hand' }),
      dash(7411, '1.1.1', { kind: 'launchd', label: 'com.example.ui' }),
      dash(7412, '1.2.0', { kind: 'launchd', label: 'com.example.new' }),
      dash(7413, '1.1.1', { kind: 'hand' }, ROOT), // a git checkout: `git pull`, not this
      { ...dash(7414, '1.1.1', { kind: 'systemd', unit: 'secretary-ui.service', scope: 'system' }), unit_main_pid: 7514 },
      { ...dash(7415, '1.1.1', { kind: 'systemd', unit: 'other.service', scope: 'user' }), unit_main_pid: 7515 },
      // Started inside the Remote Control unit (its tmux), not that unit's main process: never restart the unit.
      { ...dash(7416, '1.1.1', { kind: 'systemd', unit: 'secretary-remote-control.service', scope: 'system' }), unit_main_pid: 4100 },
      // systemd couldn't say: no restart either, only a note.
      { ...dash(7417, '1.1.1', { kind: 'systemd', unit: 'mystery.service', scope: 'user' }), unit_main_pid: null },
    ],
    units: [{ name: 'secretary-ui.service', file: '/etc/systemd/system/secretary-ui.service', scope: 'system', sec: '/c/plugins/cache/cwnaze/secretary/1.1.1/skills/secretary/scripts/sec.mjs', version: '1.1.1' }],
    jobs: [{ kind: 'study', path: '/c/plugins/cache/cwnaze/secretary/1.1.1/bin/sec' }],
    probed: [7499],
  };
  const { after, notes } = planAfter(facts, '1.2.0');
  assert.deepEqual(after.map((s) => s.id), ['systemd-unit', 'dashboard', 'dashboard', 'schedule']);
  const unit = after[0];
  assert.equal(unit.repoint.to, stable.path); assert.equal(unit.repoint.launcher, true);
  assert.deepEqual(unit.commands.map((c) => c.filter((x) => x !== 'sudo' && x !== '-n').slice(0, 2)), [['install', '-m'], ['systemctl', 'daemon-reload'], ['systemctl', 'try-restart']]);
  assert.deepEqual(unit.verify, { port: 7414, pid: 7514 }, 'the unit\'s dashboard is checked after its own restart');
  assert.deepEqual(after[1].commands, [['launchctl', 'kickstart', '-k', `gui/${process.getuid()}/com.example.ui`]]);
  assert.deepEqual(after[1].verify, { port: 7411, pid: 7511 });
  assert.deepEqual(after[2].commands, [['systemctl', '--user', 'restart', 'other.service']]);
  assert.match(after[3].what, /scheduled jobs \(study\)/);
  const all = notes.join('\n');
  assert.match(all, /port 7410 \(1\.1\.1, started by hand\) keeps serving 1\.1\.1.*`sec ui restart --port 7410` \(outside Claude Code: `npx claude-secretary@latest ui restart --port 7410`\)/);
  assert.match(all, /port 7499 was started before Secretary recorded its version/);
  assert.match(all, /port 7416 \(1\.1\.1, started by hand\) keeps serving 1\.1\.1.*sec ui restart --port 7416/);
  assert.match(all, /port 7417 \(1\.1\.1\) was recorded as run by mystery\.service, but systemd could not confirm/);
  assert.doesNotMatch(JSON.stringify(after), /secretary-remote-control|mystery/, 'no step restarts a unit that is not the dashboard\'s own');
  // Facts: the unit's main pid is read for systemd dashboards only.
  assert.equal(withMainPid(dash(1, '1.1.1', { kind: 'systemd', unit: 'u.service', scope: 'user' }), () => 4100).unit_main_pid, 4100);
  assert.equal(withMainPid(dash(1, '1.1.1', { kind: 'systemd', unit: 'u.service', scope: 'user' }), () => { throw new Error('x'); }).unit_main_pid, null);
  assert.equal('unit_main_pid' in withMainPid(dash(1, '1.1.1', { kind: 'hand' }), () => 1), false);
  assert.doesNotMatch(all, /7412|7413/, 'up to date, or a git checkout: nothing to say');
  // Nothing running and nothing pinned: no steps.
  assert.deepEqual(planAfter({ stable }, '1.2.0'), { after: [], notes: [] });
  // The text report lists them after the update's own steps.
  const txt = formatReport({ installed: '1.1.1', latest: '1.2.0', components: {}, steps: [{ what: 'Update the plugin', commands: [['claude', 'plugin', 'update']] }], after, migrations: { pending: [] }, notes });
  assert.match(txt, /Then, once the new version is in:\n {2}Point \/etc\/systemd\/system\/secretary-ui\.service at /);
  assert.match(txt, /\$ launchctl kickstart -k gui\/\d+\/com\.example\.ui/);
});

test('update --confirmed: restarts a launchd dashboard, repoints a pinned unit, and tells how to restart one started by hand', NOWIN, async () => {
  const net = await fakeNet();
  const procs = [];
  try {
    const sb = sandbox(net.env);
    const V = path.join(sb.home, 'V');
    assert.equal(sb.run(['init', '--non-interactive', '--vault', V]).code, 0);
    writePlugins(sb.home, { scope: 'user', version: '1.1.1', installPath: path.join(sb.home, 'old') });
    const bin = fakeBin(sb.home, { pluginAfter: { scope: 'user', version: '1.2.0', installPath: path.join(sb.home, 'nowhere') } });
    const noSec = [bin.PATH.split(path.delimiter)[0], path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);
    // Two old dashboards: one under a launchd agent, one started by hand.
    const svc = fakeDashboardProcess(); const hand = fakeDashboardProcess(); procs.push(svc, hand);
    writeState(sb.home, { pid: svc.pid, port: 7601, version: '1.1.1', started_by: { kind: 'launchd', label: 'com.example.ui' } });
    writeState(sb.home, { pid: hand.pid, port: 7602, version: '1.1.1', started_by: { kind: 'hand' } });
    // A dead one is stale and ignored.
    writeState(sb.home, { pid: 999999, port: 7603, version: '1.0.0', started_by: { kind: 'hand' } });
    // The dashboard unit 1.2.0 wrote, pinned to the 1.1.1 folder, and a unit the user wrote that also names it.
    const sysDir = path.join(sb.home, 'etc-systemd'); fs.mkdirSync(sysDir, { recursive: true });
    const unitFile = path.join(sysDir, 'secretary-ui.service');
    fs.writeFileSync(unitFile, PINNED_UNIT(sb.home));
    const foreign = PINNED_UNIT(sb.home).replace('Description=Secretary dashboard (sec ui, 127.0.0.1 only)', 'Description=My own dashboard');
    fs.writeFileSync(path.join(sysDir, 'secretary-mine.service'), foreign);
    const env = { ...net.env, PATH: noSec, SECRETARY_FAKE_PORT: '7601' };

    const chk = await sb.runAsync(SEC, ['update', '--check'], { env });
    assert.equal(chk.code, 0, chk.err);
    assert.deepEqual(chk.json.after.map((s) => s.id), ['systemd-unit', 'dashboard']);
    assert.equal(fs.readFileSync(unitFile, 'utf8'), PINNED_UNIT(sb.home), '--check changes nothing');
    assert.ok(readState(sb.home, 7601).pid === svc.pid);

    const r = await sb.runAsync(SEC, ['update', '--confirmed'], { env });
    assert.equal(r.code, 0, `${r.err}\n${r.out}`);
    const calls = bin.calls().filter((c) => c !== 'claude --version').map((c) => c.replace(/^sudo -n /, ''));
    assert.ok(calls.includes('systemctl daemon-reload') && calls.includes('systemctl try-restart secretary-ui.service'), calls.join('\n'));
    assert.ok(calls.includes(`launchctl kickstart -k gui/${process.getuid()}/com.example.ui`), calls.join('\n'));
    assert.ok(calls.indexOf('claude plugin update secretary@cwnaze --scope user') < calls.findIndex((c) => c.startsWith('launchctl')), 'restarts come after the update');
    // The unit now starts code that follows updates; every other line is kept.
    const unit = fs.readFileSync(unitFile, 'utf8');
    assert.match(unit, /^# Written by sec hosting systemd \(claude-secretary\)\n/);
    // No global sec in this sandbox: the launcher, which starts whatever plugin copy is installed.
    const launcher = path.join(sb.home, '.local', 'share', 'claude-secretary', 'sec-launch.mjs');
    assert.match(unit, new RegExp(`ExecStart=/usr/bin/node ${launcher.replace(/[.]/g, '\\.')} ui --port 7410\\n`));
    assert.ok(fs.existsSync(launcher), 'the launcher was written');
    assert.equal(unit.split('\n').filter((l) => !l.startsWith('ExecStart=') && !l.startsWith('# Written')).join('\n'), PINNED_UNIT(sb.home).split('\n').filter((l) => !l.startsWith('ExecStart=')).join('\n'));
    assert.equal(fs.readFileSync(path.join(sysDir, 'secretary-mine.service'), 'utf8'), foreign, 'a unit it did not write is never touched');
    // The launchd dashboard came back on the new version; the hand-started one was left running, with the command to restart it.
    const after = Object.fromEntries(r.json.after.map((s) => [s.id, s]));
    assert.equal(after.dashboard.ok, true); assert.equal(after.dashboard.dashboard.version, '1.2.0');
    assert.notEqual(readState(sb.home, 7601).pid, svc.pid);
    procs.push({ kill: () => killQuietly(readState(sb.home, 7601).pid) });
    assert.ok(readState(sb.home, 7602).pid === hand.pid && hand.exitCode === null, 'never stopped by the update');
    const notes = r.json.notes.join('\n');
    assert.match(notes, /port 7602 \(1\.1\.1, started by hand\).*sec ui restart --port 7602/);
    assert.doesNotMatch(notes, /7603/, 'a stale state file is ignored');
    assert.match(fs.readFileSync(path.join(V, 'Secretary', 'Log.md'), 'utf8'), /\| update \| 1\.1\.1 → 1\.2\.0 \| plugin, systemd-unit, dashboard \| done \|/);

    // Already on the newest version, with a hand-started dashboard still on the old one: nothing to
    // run, but the report still says how to restart it.
    writePlugins(sb.home, { scope: 'user', version: '1.2.0' });
    const again = await sb.runAsync(SEC, ['update', '--check', '--text'], { env });
    assert.match(again.out, /Secretary is up to date\.\n\nNotes:\n[\s\S]* {2}- The dashboard on port 7602 .*sec ui restart --port 7602/);
  } finally {
    for (const p of procs) p.kill();
    await net.close();
  }
});

test('update: post-update notes always mention the dashboard; an old one answering /healthz is found too', NOWIN, async () => {
  const net = await fakeNet();
  const old = http.createServer((req, res) => res.end(req.url === '/healthz' ? 'ok' : 'nope'));
  await new Promise((r) => old.listen(0, '127.0.0.1', r));
  try {
    const sb = sandbox(net.env);
    writePlugins(sb.home, { scope: 'user', version: '1.1.1', installPath: path.join(sb.home, 'old') });
    const bin = fakeBin(sb.home, { pluginAfter: { scope: 'user', version: '1.2.0', installPath: path.join(sb.home, 'nowhere') } });
    const r = await sb.runAsync(SEC, ['update', '--confirmed'], { env: { ...net.env, PATH: bin.PATH } });
    assert.equal(r.code, 0, r.err);
    assert.match(r.json.notes.join('\n'), /No running dashboard was found.*sec ui restart/);
    const probed = await sb.runAsync(SEC, ['update', '--check'], { env: { ...net.env, PATH: bin.PATH, SECRETARY_UI_PROBE_PORTS: String(old.address().port) } });
    assert.match(probed.json.notes.join('\n'), new RegExp(`port ${old.address().port} was started before Secretary recorded its version`));
  } finally { await new Promise((r) => old.close(r)); await net.close(); }
});
