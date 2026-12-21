// What dashboard is running on this computer, and how to move it to a new version (#100).
//
// `sec ui` writes a small state file per port, ~/.cache/claude-secretary/dashboard-<port>.json
// (mode 600): pid, port, host, version, the folder its code runs from (root), started_at, and how
// it was started (started_by: launchd label, systemd unit, by hand, or by `sec ui restart`). It is
// removed when the server exits cleanly; a file whose pid is gone, or whose pid now belongs to
// another program, is stale and ignored. The updater reads these files to find a dashboard still
// serving an older version, and `sec ui restart` uses one to stop the old process and start the
// newest installed code with the same port and host.
//
// A service (launchd agent or systemd unit) can also pin itself to one version: its command names a
// versioned folder of the plugin cache (~/.claude/plugins/cache/cwnaze/secretary/<version>/) or an
// npx cache. stableSec() gives a path that follows updates instead: the code running now when it
// isn't in such a folder, else the global `sec` (the npm package's, updated in place), else a small
// launcher in ~/.local/share/claude-secretary that starts the newest installed plugin copy.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseVersion, compareVersions } from './semver.mjs';
import { pluginState } from './unattended.mjs';
import { findSec, isOurSec } from './schedule.mjs';

export const DEFAULT_PORT = 7410;
// lib → scripts → secretary → skills → package root
export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
export const SEC_REL = path.join('skills', 'secretary', 'scripts', 'sec.mjs');
const NAME_OK = /^[A-Za-z0-9@_.:-]{1,200}$/;

const realish = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

export function stateDir() {
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'claude-secretary');
}
export const statePath = (port) => path.join(stateDir(), `dashboard-${Number(port)}.json`);
export const logPath = (port) => path.join(stateDir(), `dashboard-${Number(port)}.log`);

// The version of the code in `root`: its package.json, else its plugin manifest. Null if neither.
export function versionAt(root) {
  const p = readJson(path.join(root, 'package.json'));
  if (p?.name === 'claude-secretary' && parseVersion(p.version)) return p.version;
  const m = readJson(path.join(root, '.claude-plugin', 'plugin.json'));
  return m?.name === 'secretary' && parseVersion(m.version) ? m.version : null;
}

// A folder that holds one version and is replaced, not updated, by the next one.
export const isPluginCachePath = (p) => /[\\/]plugins[\\/]cache[\\/]/.test(String(p));
export const isVersionedPath = (p) => isPluginCachePath(p) || /[\\/]_npx[\\/]/.test(String(p));
// "…/cache/cwnaze/secretary/1.2.0/skills/…" → "1.2.0"
export function versionInPath(p) {
  const m = String(p).match(/[\\/]secretary[\\/]([^\\/]+)[\\/]/);
  return m && parseVersion(m[1]) ? m[1] : null;
}

// ---------- how this process was started ----------

function readCgroup(pid = 'self') {
  try { return fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8'); } catch { return ''; }
}
// The cgroup v2 path ("0::/…"), else the first line's.
const cgroupPath = (text) => {
  const lines = String(text || '').trim().split('\n');
  return (lines.find((l) => l.startsWith('0::')) || lines[0] || '').split(':').slice(2).join(':').trim();
};
// The user's own systemd manager (`systemd --user`) runs in user@<uid>.service/init.scope.
export const isUserManagerCgroup = (text) => /\/user@\d+\.service\/init\.scope$/.test(cgroupPath(text));

// "launchd:LABEL", "systemd:UNIT", "systemd-user:UNIT", "restart" or "hand" → started_by.
export function parseStartedBy(v) {
  const [kind, name] = String(v).split(/:(.*)/s);
  if (kind === 'launchd' && NAME_OK.test(name || '')) return { kind, label: name };
  if ((kind === 'systemd' || kind === 'systemd-user') && NAME_OK.test(name || '')) return { kind: 'systemd', unit: name, scope: kind === 'systemd' ? 'system' : 'user' };
  if (kind === 'restart') return { kind: 'restart' };
  return { kind: 'hand' };
}

// The main pid systemd has for `unit` (0 when it isn't running), or null when systemctl can't tell.
export function unitMainPid(unit, scope = 'system', { run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 3000 }) } = {}) {
  if (!NAME_OK.test(String(unit || ''))) return null;
  const r = run('systemctl', [...(scope === 'user' ? ['--user'] : []), 'show', '-p', 'MainPID', '--value', String(unit)]);
  if (!r || r.error || r.status !== 0) return null;
  const v = String(r.stdout || '').trim();
  return /^\d+$/.test(v) ? Number(v) : null;
}

// Whether `pid` is the unit's own main process: true, false, or null when this system can't tell.
export function isUnitMain(sb, pid, { mainPid = unitMainPid } = {}) {
  if (sb?.kind !== 'systemd') return false;
  const main = mainPid(sb.unit, sb.scope);
  return main === null || main === undefined ? null : main === pid;
}

// launchd sets XPC_SERVICE_NAME to the job's label (terminal apps set "0" or "application.…")
// and is the parent of its jobs. systemd sets INVOCATION_ID and puts the process in the unit's
// cgroup, but every descendant inherits both (a `sec ui` typed in the tmux of a Remote Control
// unit has them too), so it counts as the unit's only when it is the unit's main process: what
// `systemctl show -p MainPID` says, or, when systemctl can't tell, when its parent is the manager
// (pid 1, or the user's `systemd --user`). Anything else counts as started by hand.
// SECRETARY_UI_STARTED_BY overrides (tests, and `sec ui restart` marking the copy it starts).
export function startedBy({ env = process.env, pid = process.pid, ppid = process.ppid, cgroup = null, mainPid = unitMainPid, parentCgroup = () => readCgroup(ppid) } = {}) {
  if (env.SECRETARY_UI_STARTED_BY) return parseStartedBy(env.SECRETARY_UI_STARTED_BY);
  const label = env.XPC_SERVICE_NAME;
  if (label && label !== '0' && !/^application\./.test(label) && ppid === 1 && NAME_OK.test(label)) return { kind: 'launchd', label };
  if (env.INVOCATION_ID) {
    const p = cgroupPath(cgroup ?? readCgroup());
    const m = p.match(/\/([^/]+\.service)$/);
    if (m && NAME_OK.test(m[1]) && !/^user@\d+\.service$/.test(m[1])) {
      const sb = { kind: 'systemd', unit: m[1], scope: /\/user@\d+\.service\//.test(p) ? 'user' : 'system' };
      let own = null;
      try { own = isUnitMain(sb, pid, { mainPid }); } catch { own = null; }
      if (own === null) {
        try { own = sb.scope === 'system' ? ppid === 1 : isUserManagerCgroup(parentCgroup()); } catch { own = false; }
      }
      if (own) return sb;
    }
  }
  return { kind: 'hand' };
}

export function describeStartedBy(sb) {
  if (sb?.kind === 'launchd') return `launchd agent ${sb.label}`;
  if (sb?.kind === 'systemd') return `systemd ${sb.scope === 'user' ? 'user ' : ''}unit ${sb.unit}`;
  if (sb?.kind === 'restart') return 'started in the background by `sec ui restart`';
  return 'started by hand';
}

const isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0;
export const sudo = () => (isRoot() ? [] : ['sudo', '-n']);

// The command that restarts the service a dashboard runs under, or null when it runs by hand.
// System units need root: `sudo -n` never asks for a password; when it can't run, `manual` is the
// command for the user to type.
export function serviceRestart(sb, { uid = typeof process.getuid === 'function' ? process.getuid() : 0 } = {}) {
  if (sb?.kind === 'launchd' && NAME_OK.test(sb.label || '')) {
    const cmd = ['launchctl', 'kickstart', '-k', `gui/${uid}/${sb.label}`];
    return { commands: [cmd], manual: cmd.join(' ') };
  }
  if (sb?.kind === 'systemd' && NAME_OK.test(sb.unit || '')) {
    if (sb.scope === 'user') { const cmd = ['systemctl', '--user', 'restart', sb.unit]; return { commands: [cmd], manual: cmd.join(' ') }; }
    return { commands: [[...sudo(), 'systemctl', 'restart', sb.unit]], manual: `sudo systemctl restart ${sb.unit}` };
  }
  return null;
}

// ---------- the state file ----------

export function recordDashboard({ port, host, version, root = PKG_ROOT, pid = process.pid, started_by = startedBy(), now = Date.now() }) {
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = statePath(port);
  const st = { pid, port: Number(port), host: String(host), version: version || null, root: realish(root), started_at: new Date(now).toISOString(), started_by };
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(st, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

// Removes the file, but only while it is still this process's (a new server may have taken the port).
export function clearDashboard(port, pid = process.pid) {
  const file = statePath(port);
  const st = readJson(file);
  if (st && st.pid !== pid) return false;
  try { fs.rmSync(file, { force: true }); } catch { /* already gone */ }
  return true;
}

// A zombie (exited, not yet reaped by its parent) serves nothing, so it counts as gone.
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  try { return !/^\d+ \(.*\) Z /s.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
}

// Whether `pid` still runs `… sec … ui …`: true, false, or null when this system can't tell.
// A pid is reused once its process is gone, so nothing is ever stopped on the pid alone.
export function looksLikeDashboard(pid) {
  let cmd = null;
  try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' '); } catch {
    if (process.platform === 'win32') return null;
    const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    if (r.error) return null;
    if (r.status !== 0) return false;
    cmd = r.stdout;
  }
  return /sec[\w.-]*\.mjs\b|\bsec\b/.test(cmd) && /(^|\s)ui(\s|$)/.test(cmd);
}

// Every state file, each with `alive` (its process still runs and still looks like the dashboard).
export function readDashboards() {
  let names = [];
  try { names = fs.readdirSync(stateDir()).filter((n) => /^dashboard-\d+\.json$/.test(n)); } catch { return []; }
  const out = [];
  for (const n of names) {
    const st = readJson(path.join(stateDir(), n));
    if (!st || !Number.isInteger(st.pid) || !Number.isInteger(st.port)) continue;
    const alive = pidAlive(st.pid) && looksLikeDashboard(st.pid) !== false;
    out.push({ ...st, file: path.join(stateDir(), n), alive });
  }
  return out.sort((a, b) => a.port - b.port);
}

export const runningDashboards = () => readDashboards().filter((d) => d.alive);

// Something answers /healthz like the dashboard (a server from before 1.2.1 writes no state file).
export async function probeDashboard(port, { timeoutMs = 800 } = {}) {
  try {
    const r = await fetch(`http://127.0.0.1:${Number(port)}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok && (await r.text()).trim() === 'ok';
  } catch { return false; }
}

// ---------- the version a dashboard would serve after a restart ----------

export function pluginInstallPath() {
  const st = pluginState();
  if (st.installed !== true) return null;
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const entry = readJson(path.join(dir, 'plugins', 'installed_plugins.json'))?.plugins?.[st.id];
  const first = Array.isArray(entry) ? entry[0] : entry;
  const p = typeof first?.installPath === 'string' ? first.installPath : null;
  return p && fs.existsSync(path.join(p, SEC_REL)) ? p : null;
}

const newest = (vs) => vs.filter((v) => parseVersion(v)).sort((a, b) => compareVersions(b, a))[0] || null;

// The newest version on disk that a restart of code from `root` would pick up: for a plugin
// copy, the plugin Claude Code has installed now; for any other copy, its own folder now
// (npm install -g and git pull change files in place).
export function installedOnDisk(root = PKG_ROOT) {
  const vs = [versionAt(root)];
  if (isPluginCachePath(realish(root))) vs.push(pluginState().version);
  return newest(vs);
}

// For GET /api/home: { version, installed_version, restart_needed }, re-checked every ttlMs.
export function createVersionCheck({ root = PKG_ROOT, version = versionAt(root), ttlMs = 30000, now = () => Date.now(), installed = () => installedOnDisk(root) } = {}) {
  let cached = null; let at = 0;
  return () => {
    if (!cached || now() - at > ttlMs) {
      let disk = null;
      try { disk = installed(); } catch { /* unreadable: no claim */ }
      const restart = !!(disk && parseVersion(version) && compareVersions(disk, version) > 0);
      cached = { version: version || null, installed_version: disk || version || null, restart_needed: restart };
      at = now();
    }
    return cached;
  };
}

// The code a restarted dashboard should run: a plugin copy moves to the plugin installed now; a
// global, git or local copy stays where it is (it was updated in place); else the code running now.
export function restartRoot(st) {
  const r = realish(st.root || '');
  if (isVersionedPath(r)) return pluginInstallPath() || (fs.existsSync(path.join(r, SEC_REL)) ? r : PKG_ROOT);
  return st.root && fs.existsSync(path.join(st.root, SEC_REL)) ? st.root : PKG_ROOT;
}

// ---------- a path that follows updates ----------

export function launcherPath() {
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'claude-secretary', 'sec-launch.mjs');
}

// Runs the installed plugin's sec.mjs (installed_plugins.json, else the newest version folder in the
// plugin cache) with the same arguments. Zero dependencies; it imports nothing from the plugin.
export const LAUNCHER = `#!/usr/bin/env node
// Written by claude-secretary (sec hosting systemd / sec update). Starts the installed copy of the
// secretary plugin with these arguments, so a service that runs this file follows plugin updates.
// Safe to delete once no service uses it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const rel = path.join('skills', 'secretary', 'scripts', 'sec.mjs');
const num = (v) => (String(v).match(/^(\\d+)\\.(\\d+)\\.(\\d+)$/) || []).slice(1).map(Number);
const newer = (a, b) => { const x = num(a); const y = num(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
let root = null;
try {
  const data = JSON.parse(fs.readFileSync(path.join(cfg, 'plugins', 'installed_plugins.json'), 'utf8'));
  const id = Object.keys(data.plugins || {}).find((k) => k.split('@')[0] === 'secretary');
  const e = id && (Array.isArray(data.plugins[id]) ? data.plugins[id][0] : data.plugins[id]);
  if (e && typeof e.installPath === 'string' && fs.existsSync(path.join(e.installPath, rel))) root = e.installPath;
} catch { /* look in the cache below */ }
if (!root) {
  const base = path.join(cfg, 'plugins', 'cache');
  let best = null;
  let markets = [];
  try { markets = fs.readdirSync(base); } catch { /* none */ }
  for (const m of markets) {
    let vs = [];
    try { vs = fs.readdirSync(path.join(base, m, 'secretary')); } catch { continue; }
    for (const v of vs) {
      const dir = path.join(base, m, 'secretary', v);
      if (num(v).length === 3 && fs.existsSync(path.join(dir, rel)) && (!best || newer(v, best.v))) best = { v, dir };
    }
  }
  root = best ? best.dir : null;
}
if (!root) { console.error('secretary: no installed copy of the plugin was found under ' + path.join(cfg, 'plugins')); process.exit(1); }
process.argv[1] = path.join(root, rel);
await import(pathToFileURL(process.argv[1]).href);
`;

export function writeLauncher(file = launcherPath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === LAUNCHER) return file;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, LAUNCHER, { mode: 0o755 });
  fs.renameSync(tmp, file);
  return file;
}

// The global `sec` (from findSec()) as the sec.mjs it runs: npm updates that folder in place.
export function globalSecMjs(sec = findSec()) {
  if (!sec) return null;
  let real;
  try { real = fs.realpathSync(sec); } catch { return null; }
  const mjs = path.basename(real) === 'sec.mjs' ? real : path.resolve(path.dirname(real), '..', SEC_REL);
  if (!fs.existsSync(mjs) || !isOurSec(mjs) || isVersionedPath(mjs) || /[\\/]v?\d+\.\d+\.\d+[^\\/]*[\\/]/.test(mjs)) return null;
  return mjs;
}

// A sec.mjs (or the launcher) for a service to run, one that follows updates:
// { path, kind: running | global | launcher, write? }. The launcher is written only by write().
// `installed`: skip the running copy (the updater repoints units at an installed copy, never at a
// git checkout it happens to run from).
export function stableSec({ root = PKG_ROOT, global = undefined, installed = false } = {}) {
  const here = realish(path.join(root, SEC_REL));
  if (!installed && !isVersionedPath(here)) return { path: here, kind: 'running' };
  const g = global === undefined ? globalSecMjs() : global;
  if (g) return { path: g, kind: 'global' };
  const file = launcherPath();
  return { path: file, kind: 'launcher', write: () => writeLauncher(file) };
}

// ---------- sec ui restart ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms, step = 100) {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(step);
  }
}

// A new state file for `port` from a process other than `oldPid` (the restarted server's).
export const waitForNewDashboard = (port, oldPid, ms) => waitFor(() => {
  const st = readJson(statePath(port));
  return st && st.pid !== oldPid && pidAlive(st.pid) ? st : null;
}, ms, 200);

// Stops a dashboard started by hand and starts the newest code in the background with the same
// port and host, logging to ~/.cache/claude-secretary/dashboard-<port>.log. A dashboard run by a
// service is restarted through its service instead (launchd agents here; system units need sudo,
// so the command is returned for the user). A systemd unit is restarted only while this dashboard
// is still its main process: one that merely runs inside a unit (say in the tmux of a Remote
// Control unit) is restarted like one started by hand, and the unit is left alone.
export async function restartDashboard(st, { waitMs = Number(process.env.SECRETARY_UI_RESTART_WAIT_MS) || 15000, run = (cmd) => spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8', timeout: 30000 }), mainPid = unitMainPid } = {}) {
  let sb = st.started_by || { kind: 'hand' };
  if (sb.kind === 'systemd') {
    const own = isUnitMain(sb, st.pid, { mainPid });
    if (own === false) sb = { kind: 'hand' };
    else if (own === null) {
      const svc = serviceRestart(sb);
      return { restarted: false, port: st.port, pid: st.pid, started_by: sb, manual: svc?.manual, note: `systemd could not confirm that pid ${st.pid} is the main process of ${sb.unit}, so nothing was restarted. If it is, restart it with: ${svc?.manual}; otherwise stop it with Ctrl-C and run \`sec ui --port ${st.port}\` again.` };
    }
  }
  const svc = serviceRestart(sb);
  if (svc) {
    if (sb.kind === 'systemd' && sb.scope !== 'user' && !isRoot()) {
      return { restarted: false, port: st.port, pid: st.pid, started_by: sb, manual: svc.manual, note: `This dashboard runs as the ${describeStartedBy(sb)}. Restart it with: ${svc.manual}` };
    }
    const r = run(svc.commands[0]);
    if (r.status !== 0) throw new Error(`${svc.manual} failed: ${String(r.stderr || r.error?.message || '').trim() || `exit ${r.status}`}`);
    const now = await waitForNewDashboard(st.port, st.pid, waitMs);
    return { restarted: true, port: st.port, stopped: st.pid, pid: now?.pid ?? null, version: now?.version ?? null, started_by: sb, via: svc.manual, ...(now ? {} : { note: 'The service was restarted, but no new dashboard reported in yet. Check `sec ui status` in a moment.' }) };
  }
  const ours = looksLikeDashboard(st.pid);
  if (ours !== true) throw new Error(`pid ${st.pid} ${ours === false ? 'is no longer the dashboard' : 'could not be checked'}, so nothing was stopped. Stop the dashboard yourself (Ctrl-C where it runs) and start \`sec ui --port ${st.port}\` again.`);
  const root = restartRoot(st);
  const sec = path.join(root, SEC_REL);
  process.kill(st.pid, 'SIGTERM');
  if (!(await waitFor(() => !pidAlive(st.pid), 5000))) throw new Error(`pid ${st.pid} did not stop within 5 s; nothing new was started.`);
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const log = logPath(st.port);
  const fd = fs.openSync(log, 'a', 0o600);
  const args = [sec, 'ui', '--port', String(st.port), '--host', String(st.host || '127.0.0.1')];
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, SECRETARY_UI_STARTED_BY: 'restart' } });
  let exited = null;
  child.on('exit', (code) => { exited = code ?? 1; });
  child.unref();
  fs.closeSync(fd);
  const now = await waitFor(() => exited !== null || (readJson(statePath(st.port))?.pid === child.pid), waitMs);
  if (exited !== null || !now) {
    const tail = (() => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').slice(-3).join(' '); } catch { return ''; } })();
    throw new Error(`The new dashboard did not start${tail ? `: ${tail}` : ''} (log: ${log}). Start it with \`sec ui --port ${st.port}\`.`);
  }
  return { restarted: true, port: st.port, stopped: st.pid, pid: child.pid, version: versionAt(root), root, log, url: `http://localhost:${st.port}/` };
}
