// #100: the running dashboard's state file (~/.cache/claude-secretary/dashboard-<port>.json), how it
// was started, `sec ui status|restart`, the version it reports on GET /api/home, the launcher that
// follows plugin updates, and `sec hosting systemd` never pinning a versioned folder. Every run
// uses a temp HOME and its own ports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  startedBy, parseStartedBy, serviceRestart, restartDashboard, isUnitMain, isUserManagerCgroup, recordDashboard, clearDashboard, readDashboards, createVersionCheck, statePath, LAUNCHER, writeLauncher,
} from '../skills/secretary/scripts/lib/running.mjs';
import { ourUiUnit, repointUiUnit, systemdUnits, UNIT_MARKER } from '../skills/secretary/scripts/lib/hosting.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const SEC = path.join(ROOT, 'skills', 'secretary', 'scripts', 'sec.mjs');
const NOWIN = { skip: process.platform === 'win32' ? 'POSIX signals and paths' : false };
const homeEnv = (home) => ({ HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming') });

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-run-'));
  const env = {
    ...process.env, ...homeEnv(home), SECRETARY_CONFIG: '', XDG_CACHE_HOME: path.join(home, '.cache'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), SECRETARY_UI_STARTED_BY: '', SECRETARY_DASHBOARD_AUTH: '', SECRETARY_PUBLIC_URL: '', SECRETARY_HOST: '',
    // No global `sec` from this machine: only node and the system tools.
    PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
  };
  const run = (args, { file = SEC, extra = {} } = {}) => {
    const r = spawnSync(process.execPath, [file, ...args], { env: { ...env, ...extra }, encoding: 'utf8' });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* not json */ }
    return { code: r.status, out: r.stdout, err: r.stderr, json };
  };
  const runAsync = (args) => new Promise((resolve) => {
    const c = spawn(process.execPath, [SEC, ...args], { env });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => { let json = null; try { json = JSON.parse(out); } catch { /* text */ } resolve({ code, out, err, json }); });
  });
  return { home, env, run, runAsync, state: (port) => { try { return JSON.parse(fs.readFileSync(path.join(home, '.cache', 'claude-secretary', `dashboard-${port}.json`), 'utf8')); } catch { return null; } } };
}

const freePort = () => new Promise((resolve, reject) => {
  const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on('error', reject);
});
const until = async (fn, ms = 10000) => { const t = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > t) return null; await new Promise((r) => setTimeout(r, 100)); } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const getJson = (port, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { host: `localhost:${port}` } }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) })); }).on('error', reject);
});

// A copy of this package as Claude Code keeps it in its cache, at `version`.
function pluginCopy(home, version) {
  const dir = path.join(home, '.claude', 'plugins', 'cache', 'cwnaze', 'secretary', version);
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(path.join(ROOT, 'skills'), path.join(dir, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'claude-secretary', version, type: 'module' }));
  return dir;
}
function writePlugins(home, entry) {
  const dir = path.join(home, '.claude', 'plugins');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'secretary@cwnaze': [entry] } }));
}

test('running: how a dashboard was started (launchd, systemd, by hand)', () => {
  assert.deepEqual(startedBy({ env: { XPC_SERVICE_NAME: 'com.example.secretary-ui' }, ppid: 1 }), { kind: 'launchd', label: 'com.example.secretary-ui' });
  assert.deepEqual(startedBy({ env: { XPC_SERVICE_NAME: '0' }, ppid: 1 }), { kind: 'hand' }, 'Terminal sets 0');
  assert.deepEqual(startedBy({ env: { XPC_SERVICE_NAME: 'application.com.googlecode.iterm2.123' }, ppid: 1 }), { kind: 'hand' });
  assert.deepEqual(startedBy({ env: { XPC_SERVICE_NAME: 'com.example.ui' }, ppid: 4242 }), { kind: 'hand' }, 'launchd is the parent of its jobs');
  // systemd: the unit's own only when this process is its main process (systemctl), or, when
  // systemctl can't tell, when the parent is the manager.
  const main = (n) => () => n;
  assert.deepEqual(startedBy({ env: { INVOCATION_ID: 'x' }, pid: 500, ppid: 1, mainPid: main(500), cgroup: '0::/system.slice/secretary-ui.service\n' }), { kind: 'systemd', unit: 'secretary-ui.service', scope: 'system' });
  assert.deepEqual(startedBy({ env: { INVOCATION_ID: 'x' }, pid: 500, ppid: 1, mainPid: main(null), cgroup: '0::/system.slice/secretary-ui.service\n' }), { kind: 'systemd', unit: 'secretary-ui.service', scope: 'system' }, 'no systemctl: parent is pid 1');
  assert.deepEqual(startedBy({ env: { INVOCATION_ID: 'x' }, pid: 500, ppid: 4242, mainPid: main(500), cgroup: '0::/user.slice/user-1000.slice/user@1000.service/app.slice/dash.service' }), { kind: 'systemd', unit: 'dash.service', scope: 'user' });
  const userMgr = () => '0::/user.slice/user-1000.slice/user@1000.service/init.scope\n';
  assert.deepEqual(startedBy({ env: { INVOCATION_ID: 'x' }, pid: 500, ppid: 900, mainPid: main(null), parentCgroup: userMgr, cgroup: '0::/user.slice/user-1000.slice/user@1000.service/app.slice/dash.service' }), { kind: 'systemd', unit: 'dash.service', scope: 'user' }, 'no systemctl: parent is systemd --user');
  // The review's case: a `sec ui` started inside the tmux of the Remote Control unit inherits
  // INVOCATION_ID and the unit's cgroup, but it is not the unit's main process.
  const rc = '0::/system.slice/secretary-remote-control.service';
  assert.deepEqual(startedBy({ env: { INVOCATION_ID: 'x' }, pid: 5000, ppid: 4242, mainPid: main(4100), cgroup: rc }), { kind: 'hand' });
  assert.deepEqual(startedBy({ env: { INVOCATION_ID: 'x' }, pid: 5000, ppid: 4242, mainPid: main(null), parentCgroup: () => rc, cgroup: rc }), { kind: 'hand' }, 'no systemctl, parent not the manager');
  assert.deepEqual(startedBy({ env: { INVOCATION_ID: 'x' }, pid: 5000, ppid: 1, mainPid: main(4100), cgroup: rc }), { kind: 'hand' }, 'systemctl wins over a reparented child');
  assert.deepEqual(startedBy({ env: { INVOCATION_ID: 'x' }, pid: 5000, ppid: 1, mainPid: () => { throw new Error('x'); }, cgroup: rc }), { kind: 'systemd', unit: 'secretary-remote-control.service', scope: 'system' }, 'a throwing check falls back to the parent');
  assert.deepEqual(startedBy({ env: { INVOCATION_ID: 'x' }, pid: 5000, ppid: 900, mainPid: main(null), parentCgroup: () => '0::/user.slice/user-1000.slice/user@1000.service/app.slice/tmux.service', cgroup: '0::/user.slice/user-1000.slice/user@1000.service/app.slice/tmux.service' }), { kind: 'hand' });
  assert.equal(isUserManagerCgroup('0::/user.slice/user-1000.slice/user@1000.service/init.scope'), true);
  assert.equal(isUserManagerCgroup('0::/user.slice/user-1000.slice/session-3.scope'), false);
  assert.equal(isUnitMain({ kind: 'systemd', unit: 'a.service' }, 7, { mainPid: () => 0 }), false, 'unit not running');
  assert.deepEqual(startedBy({ env: { INVOCATION_ID: 'x' }, ppid: 1, cgroup: '0::/user.slice/user-1000.slice/session-3.scope' }), { kind: 'hand' });
  assert.deepEqual(startedBy({ env: {}, ppid: 1, cgroup: '0::/system.slice/secretary-ui.service' }), { kind: 'hand' }, 'no INVOCATION_ID: not run by systemd');
  assert.deepEqual(startedBy({ env: { SECRETARY_UI_STARTED_BY: 'restart' } }), { kind: 'restart' });
  assert.deepEqual(parseStartedBy('launchd:bad label; rm'), { kind: 'hand' }, 'names that could break a command are refused');
  assert.deepEqual(serviceRestart({ kind: 'launchd', label: 'com.x' }, { uid: 501 }).commands, [['launchctl', 'kickstart', '-k', 'gui/501/com.x']]);
  assert.equal(serviceRestart({ kind: 'systemd', unit: 'secretary-ui.service', scope: 'system' }).manual, 'sudo systemctl restart secretary-ui.service');
  assert.ok(serviceRestart({ kind: 'systemd', unit: 'secretary-ui.service', scope: 'system' }).commands[0].join(' ').endsWith('systemctl restart secretary-ui.service'));
  assert.equal(serviceRestart({ kind: 'hand' }), null);
});

test('sec ui restart: never restarts a unit the dashboard is not the main process of', NOWIN, async () => {
  const calls = [];
  const run = (cmd) => { calls.push(cmd.join(' ')); return { status: 0 }; };
  const sb = { kind: 'systemd', unit: 'secretary-remote-control.service', scope: 'user' };
  const before = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-cache-')); // never this machine's state files
  try {
  // systemd can't tell: nothing is restarted, and the note gives both ways.
  const r = await restartDashboard({ pid: 999999, port: 7499, started_by: sb }, { run, mainPid: () => null, waitMs: 100 });
  assert.equal(r.restarted, false); assert.match(r.note, /could not confirm.*secretary-remote-control\.service.*sec ui --port 7499/s);
  // Another process is the unit's main one: treated as started by hand (here the pid is gone, so nothing is stopped).
  await assert.rejects(restartDashboard({ pid: 999999, port: 7499, started_by: sb }, { run, mainPid: () => 4100, waitMs: 100 }), /no longer the dashboard/);
  assert.deepEqual(calls, [], 'systemctl restart never ran');
  // Its own main process: restarted through the unit.
  const own = await restartDashboard({ pid: 999999, port: 7499, started_by: { ...sb, unit: 'dash.service' } }, { run, mainPid: () => 999999, waitMs: 100 });
  assert.equal(own.restarted, true); assert.deepEqual(calls, ['systemctl --user restart dash.service']);
  } finally { if (before === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = before; }
});

test('running: the state file is written at 600, only its own process removes it, and a dead pid is stale', NOWIN, () => {
  const { home } = sandbox();
  const before = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = path.join(home, '.cache');
  try {
    const file = recordDashboard({ port: 7701, host: '127.0.0.1', version: '1.2.0', started_by: { kind: 'hand' }, now: Date.parse('2026-12-20T10:00:00Z') });
    assert.equal(file, statePath(7701));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(st), ['pid', 'port', 'host', 'version', 'root', 'started_at', 'started_by']);
    assert.equal(st.pid, process.pid); assert.equal(st.started_at, '2026-12-20T10:00:00.000Z');
    // This test runner is alive but isn't a dashboard (its command line isn't `sec … ui`): not counted.
    assert.equal(readDashboards()[0].alive, false);
    recordDashboard({ port: 7702, host: '127.0.0.1', version: '1.0.0', pid: 999999 });
    assert.equal(readDashboards().find((d) => d.port === 7702).alive, false, 'dead pid');
    assert.equal(clearDashboard(7702), false, 'another process\'s file is kept');
    assert.ok(fs.existsSync(statePath(7702)));
    assert.equal(clearDashboard(7701), true);
    assert.ok(!fs.existsSync(statePath(7701)));
  } finally { if (before === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = before; }
});

test('running: the version check says restart_needed once a newer version is on disk, re-read every ttl', () => {
  let disk = '1.1.0'; let t = 0;
  const check = createVersionCheck({ version: '1.1.0', ttlMs: 1000, now: () => t, installed: () => disk });
  assert.deepEqual(check(), { version: '1.1.0', installed_version: '1.1.0', restart_needed: false });
  disk = '1.2.0';
  assert.equal(check().restart_needed, false, 'cached');
  t = 1001;
  assert.deepEqual(check(), { version: '1.1.0', installed_version: '1.2.0', restart_needed: true });
  disk = '1.0.0'; t = 3000;
  assert.equal(check().restart_needed, false, 'an older copy on disk is no reason to restart');
  assert.equal(createVersionCheck({ version: '1.1.0', installed: () => { throw new Error('boom'); } })().restart_needed, false);
});

test('CLI: sec ui records itself, sec ui status lists it, sec ui restart moves it, and a clean exit removes the file', NOWIN, async () => {
  const sb = sandbox();
  assert.equal(sb.run(['init', '--non-interactive', '--vault', path.join(sb.home, 'V')]).code, 0);
  // The dashboard runs from the 1.1.0 plugin folder; the plugin installed now is 1.2.0.
  const old = pluginCopy(sb.home, '1.1.0');
  const now = pluginCopy(sb.home, '1.2.0');
  writePlugins(sb.home, { scope: 'user', version: '1.2.0', installPath: now });
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(old, 'skills', 'secretary', 'scripts', 'sec.mjs'), 'ui', '--port', String(port)], { env: sb.env, stdio: 'ignore' });
  let next = null;
  try {
    const st = await until(() => sb.state(port));
    assert.ok(st, 'state file written');
    assert.equal(st.pid, child.pid); assert.equal(st.port, port); assert.equal(st.host, '127.0.0.1'); assert.equal(st.version, '1.1.0');
    assert.equal(st.root, fs.realpathSync(old)); assert.deepEqual(st.started_by, { kind: 'hand' });
    const home = await getJson(port, '/api/home');
    assert.equal(home.status, 200);
    assert.equal(home.json.version, '1.1.0'); assert.equal(home.json.installed_version, '1.2.0'); assert.equal(home.json.restart_needed, true);
    const status = sb.run(['ui', 'status']);
    assert.equal(status.code, 0, status.err);
    assert.deepEqual(status.json.running.map((d) => [d.port, d.version, d.started_by]), [[port, '1.1.0', 'started by hand']]);
    assert.equal(sb.run(['ui', 'restart', '--port', String(port + 1)]).code, 1, 'no dashboard on that port');

    const r = await sb.runAsync(['ui', 'restart']); // async, so this test reaps the old child as it exits
    assert.equal(r.code, 0, r.err);
    assert.equal(r.json.stopped, child.pid); assert.equal(r.json.version, '1.2.0'); assert.equal(r.json.root, now);
    next = r.json.pid;
    assert.ok(await until(() => child.exitCode !== null || child.signalCode), 'the old one stopped');
    const st2 = sb.state(port);
    assert.equal(st2.pid, next); assert.equal(st2.version, '1.2.0'); assert.deepEqual(st2.started_by, { kind: 'restart' });
    const home2 = await getJson(port, '/api/home');
    assert.equal(home2.json.version, '1.2.0'); assert.equal(home2.json.restart_needed, false);
    assert.match(fs.readFileSync(r.json.log, 'utf8'), new RegExp(`Secretary dashboard: http://localhost:${port}/`));

    process.kill(next, 'SIGTERM');
    assert.ok(await until(() => !alive(next)), 'stops on SIGTERM');
    assert.equal(sb.state(port), null, 'a clean exit removes the state file');
    next = null;
    assert.match(sb.run(['ui', 'restart']).err, /No dashboard is running/);
  } finally {
    child.kill();
    if (next) { try { process.kill(next); } catch { /* gone */ } }
  }
});

test('launcher: starts the installed plugin copy, else the newest version folder in the cache', NOWIN, () => {
  const sb = sandbox();
  const fake = (v) => {
    const dir = path.join(sb.home, '.claude', 'plugins', 'cache', 'cwnaze', 'secretary', v, 'skills', 'secretary', 'scripts');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sec.mjs'), `console.log(JSON.stringify({ v: ${JSON.stringify(v)}, args: process.argv.slice(2), self: process.argv[1] }));\n`);
    return path.dirname(path.dirname(path.dirname(dir)));
  };
  fake('1.9.0'); fake('1.10.0'); const pinned = fake('1.2.0'); fake('not-a-version');
  const file = writeLauncher(path.join(sb.home, '.local', 'share', 'claude-secretary', 'sec-launch.mjs'));
  assert.equal(fs.readFileSync(file, 'utf8'), LAUNCHER);
  assert.equal(fs.statSync(file).mode & 0o111, 0o111, 'executable');
  let r = sb.run(['ui', '--port', '7410'], { file });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.v, '1.10.0', 'newest by semver, not by name'); assert.deepEqual(r.json.args, ['ui', '--port', '7410']);
  assert.match(r.json.self, /1\.10\.0[\\/]skills[\\/]secretary[\\/]scripts[\\/]sec\.mjs$/);
  writePlugins(sb.home, { scope: 'user', version: '1.2.0', installPath: pinned });
  r = sb.run(['help'], { file });
  assert.equal(r.json.v, '1.2.0', 'installed_plugins.json wins: that is the version Claude Code runs');
  fs.rmSync(path.join(sb.home, '.claude'), { recursive: true, force: true });
  r = sb.run([], { file });
  assert.equal(r.code, 1); assert.match(r.err, /no installed copy of the plugin/);
});

test('hosting systemd: secretary-ui never starts a versioned plugin folder; units carry the marker', NOWIN, () => {
  const sb = sandbox();
  assert.equal(sb.run(['init', '--non-interactive', '--vault', path.join(sb.home, 'V')]).code, 0);
  const copy = pluginCopy(sb.home, '1.1.0');
  const fromCopy = path.join(copy, 'skills', 'secretary', 'scripts', 'sec.mjs');
  // From the plugin's own copy with no global sec: the launcher, written to ~/.local/share.
  let r = sb.run(['hosting', 'systemd', '--unit', 'ui'], { file: fromCopy });
  assert.equal(r.code, 0, r.err);
  const launcher = path.join(sb.home, '.local', 'share', 'claude-secretary', 'sec-launch.mjs');
  assert.match(r.out, new RegExp(`^${UNIT_MARKER.replace(/[()]/g, '\\$&')}\\n`));
  assert.match(r.out, new RegExp(`ExecStart=\\S+node\\S* ${launcher.replace(/[.]/g, '\\.')} ui --port 7410\\n`));
  assert.doesNotMatch(r.out, /plugins\/cache/);
  assert.equal(fs.readFileSync(launcher, 'utf8'), LAUNCHER);
  // With a global sec (the npm package) on PATH: that package's sec.mjs, which npm updates in place.
  const g = path.join(sb.home, 'npm-global', 'lib', 'node_modules', 'claude-secretary');
  fs.mkdirSync(g, { recursive: true });
  fs.cpSync(path.join(ROOT, 'skills'), path.join(g, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(g, 'package.json'), JSON.stringify({ name: 'claude-secretary', version: '1.2.0', type: 'module' }));
  const gbin = path.join(sb.home, 'npm-global', 'bin'); fs.mkdirSync(gbin, { recursive: true });
  fs.symlinkSync(path.join(g, 'skills', 'secretary', 'scripts', 'sec.mjs'), path.join(gbin, 'sec')); // npm links bin "sec" to sec.mjs
  const out = path.join(sb.home, 'units');
  r = sb.run(['hosting', 'systemd', '--out', out], { file: fromCopy, extra: { PATH: `${gbin}${path.delimiter}${sb.env.PATH}` } });
  assert.equal(r.code, 0, r.err);
  const gsec = path.join(fs.realpathSync(g), 'skills', 'secretary', 'scripts', 'sec.mjs');
  assert.equal(r.json.ui_starts, gsec); assert.equal(r.json.launcher, undefined);
  assert.match(fs.readFileSync(path.join(out, 'secretary-ui.service'), 'utf8'), new RegExp(`ExecStart=\\S+ ${gsec.replace(/[.]/g, '\\.')} ui --port 7410\\n`));
  for (const n of fs.readdirSync(out)) assert.ok(fs.readFileSync(path.join(out, n), 'utf8').startsWith(UNIT_MARKER), n);
  // From a copy that isn't versioned (this checkout), its own path, as before.
  r = sb.run(['hosting', 'systemd', '--unit', 'ui']);
  assert.match(r.out, new RegExp(`ExecStart=\\S+ ${SEC.replace(/[.]/g, '\\.')} ui --port 7410\\n`));
});

test('hosting: only units sec wrote are repointed, and only their ExecStart changes', () => {
  const paths = { node: '/usr/bin/node', sec: '/home/u/.claude/plugins/cache/cwnaze/secretary/1.1.0/skills/secretary/scripts/sec.mjs', claude: '/c', tmux: '/t', git: '/g', sh: '/bin/sh' };
  const units = systemdUnits({ user: 'u', home: '/home/u', vault: '/home/u/v', paths });
  const ui = units['secretary-ui.service'];
  assert.deepEqual(ourUiUnit(ui), { node: '/usr/bin/node', sec: paths.sec, args: 'ui --port 7410' });
  assert.equal(ourUiUnit(units['secretary-remote-control.service']), null, 'not the dashboard');
  const legacy = ui.replace(`${UNIT_MARKER}\n`, '');
  assert.ok(ourUiUnit(legacy), '1.2.0 wrote no marker; its exact dashboard unit still counts');
  assert.equal(ourUiUnit(legacy.replace('Description=Secretary dashboard (sec ui, 127.0.0.1 only)', 'Description=Mine')), null, 'a unit the user wrote');
  const next = repointUiUnit(legacy.replace('ui --port 7410', 'ui --port 7410 --host 127.0.0.1'), '/home/u/.local/share/claude-secretary/sec-launch.mjs');
  assert.ok(next.startsWith(`${UNIT_MARKER}\n`));
  assert.match(next, /^ExecStart=\/usr\/bin\/node \/home\/u\/\.local\/share\/claude-secretary\/sec-launch\.mjs ui --port 7410 --host 127\.0\.0\.1$/m, 'options kept');
  assert.deepEqual(next.split('\n').filter((l) => !/^ExecStart=|^# Written/.test(l)), legacy.split('\n').filter((l) => !/^ExecStart=/.test(l)));
  assert.throws(() => repointUiUnit(ui, '/home/u/my dir/sec.mjs'), /without spaces/);
  assert.throws(() => repointUiUnit('[Unit]\nDescription=Mine\n', '/x/sec.mjs'), /Not a secretary-ui unit/);
});

test('schedule install refuses a --sec inside a versioned plugin folder', NOWIN, () => {
  const sb = sandbox();
  assert.equal(sb.run(['init', '--non-interactive', '--vault', path.join(sb.home, 'V')]).code, 0);
  const copy = pluginCopy(sb.home, '1.1.0');
  const r = sb.run(['schedule', 'install', '--dry-run', '--claude', '/usr/bin/true', '--sec', path.join(copy, 'skills', 'secretary', 'scripts', 'sec.mjs')], { extra: { SECRETARY_SCHEDULER: 'cron' } });
  assert.equal(r.code, 1);
  assert.match(r.err, /versioned plugin \(or npx\) folder/);
  const ok = sb.run(['schedule', 'install', '--dry-run', '--claude', '/usr/bin/true'], { extra: { SECRETARY_SCHEDULER: 'cron' } });
  assert.equal(ok.code, 0, ok.err);
});
