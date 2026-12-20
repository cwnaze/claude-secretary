// `claude-secretary update` / `sec update`: moves this computer to the newest release.
//
// What an install is made of, and so what an update has to touch:
//   - the Claude Code plugin `secretary@cwnaze` (skills, hooks, bin/sec), installed from the
//     GitHub marketplace into Claude's plugin cache; its version is in installed_plugins.json
//   - the npm package, when it is installed globally (`npm install -g claude-secretary`), which
//     puts `sec` and `claude-secretary` on the user's own PATH. An npx copy needs nothing: the
//     next `npx claude-secretary@latest ...` fetches the new version
//   - the user's state, which is never replaced: ~/.claude-secretary.json (vault path, keys,
//     feeds) and <vault>/<root>/Settings.md plus the notes. Migrations bring these forward in
//     place. Each one detects for itself whether it is needed, so running them twice is harmless
//   - scheduled jobs (legacy launchd/cron) and Claude Duet routines: these call `claude` or the
//     global `sec`, never a path inside the plugin cache, so an update doesn't break them; when
//     they would now be written differently, the report says how to refresh them
//
// The version check reads the npm registry; the release notes come from CHANGELOG.md at the
// release's tag on GitHub. Nothing here sends anything about the user anywhere.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, defaultSettings, MACHINE_ONLY, isPointerOnly, mergeLists } from './config.mjs';
import { updatePointer } from './pointer.mjs';
import { readNoteText, setNoteFields } from './yaml.mjs';
import { ensureLayout, logAction } from './vault.mjs';
import { installedJobs, installSchedule, findClaude, findSec } from './schedule.mjs';
import { pluginState } from './duet.mjs';

export const PACKAGE = 'claude-secretary';
export const MARKETPLACE = 'cwnaze';
export const PLUGIN_ID = `secretary@${MARKETPLACE}`;
export const REPO_URL = 'https://github.com/cwnaze/claude-secretary';
export const CHANGELOG_URL = 'https://raw.githubusercontent.com/cwnaze/claude-secretary/{ref}/CHANGELOG.md';
// lib → scripts → secretary → skills → package root
export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
export const UPDATE_ACTION = 'update';

const WIN = process.platform === 'win32';

// ---------- versions ----------

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(v) {
  const m = String(v ?? '').trim().match(SEMVER);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] };
}

// -1, 0 or 1, by semver precedence: 1.2.0-beta.2 < 1.2.0-rc.1 < 1.2.0 < 1.2.1. Build metadata is ignored.
export function compareVersions(a, b) {
  const x = parseVersion(a); const y = parseVersion(b);
  if (!x || !y) throw new Error(`Not a version: "${!x ? a : b}"`);
  for (const k of ['major', 'minor', 'patch']) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : (x.pre.length ? -1 : 1);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]; const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p); const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1; // numeric identifiers sort before alphanumeric ones
    return p < q ? -1 : 1;
  }
  return 0;
}

const isBehind = (v, latest) => !!parseVersion(v) && compareVersions(v, latest) < 0;

// ---------- the registry and the release notes ----------

export function registryUrl(env = process.env) {
  return String(env.SECRETARY_NPM_REGISTRY || env.npm_config_registry || 'https://registry.npmjs.org').replace(/\/+$/, '');
}

async function getText(url, { accept = '*/*', timeoutMs = 10000 } = {}) {
  let r;
  try {
    r = await fetch(url, { headers: { accept, 'user-agent': `${PACKAGE}-update` }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`Could not reach ${new URL(url).host} (${e.cause?.code || e.name || e.message}). Check your connection and try again.`);
  }
  if (!r.ok) throw Object.assign(new Error(`${new URL(url).host} answered ${r.status} for ${new URL(url).pathname}`), { status: r.status });
  return r.text();
}

// The version npm's `latest` tag points at.
export async function latestVersion({ registry = registryUrl(), timeoutMs } = {}) {
  const text = await getText(`${registry}/${PACKAGE}/latest`, { accept: 'application/json', timeoutMs });
  let v;
  try { v = JSON.parse(text)?.version; } catch { /* below */ }
  if (!parseVersion(v)) throw new Error(`The npm registry gave no usable version for ${PACKAGE}.`);
  return v;
}

// CHANGELOG.md as released with `version` (its tag), else main's. Null when neither is reachable.
export async function fetchChangelog(version, { url = process.env.SECRETARY_CHANGELOG_URL || CHANGELOG_URL, timeoutMs } = {}) {
  for (const ref of [`v${version}`, 'main']) {
    try { return await getText(url.replaceAll('{ref}', ref), { accept: 'text/plain', timeoutMs }); } catch { /* next */ }
  }
  return null;
}

// "## 1.1.1 — 2026-12-19" sections → [{ version, date, lines }]. Bullets keep their wrapped lines
// joined; "## Unreleased" and anything that isn't a version heading is skipped.
export function parseChangelog(text) {
  const out = []; let cur = null;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const h = raw.match(/^##\s+v?(\S+)(?:\s+[—–-]+\s+(.*\S))?\s*$/);
    if (h) {
      cur = parseVersion(h[1]) ? { version: h[1], date: h[2] || '', lines: [] } : null;
      if (cur) out.push(cur);
      continue;
    }
    if (!cur || /^#\s/.test(raw)) continue;
    const b = raw.match(/^[-*]\s+(.*)$/);
    if (b) cur.lines.push(b[1].trim());
    else if (raw.trim() && cur.lines.length && /^\s/.test(raw)) cur.lines[cur.lines.length - 1] += ` ${raw.trim()}`;
    else if (raw.trim()) cur.lines.push(raw.trim());
  }
  return out;
}

// The sections after `from` up to and including `to`, newest first.
export function changelogBetween(text, from, to) {
  return parseChangelog(text)
    .filter((s) => (!from || !parseVersion(from) || compareVersions(s.version, from) > 0) && (!to || compareVersions(s.version, to) <= 0))
    .sort((a, b) => compareVersions(b.version, a.version));
}

// ---------- what is installed on this computer ----------

const realish = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const versionAt = (root) => { const p = readJson(path.join(root, 'package.json')); return p?.name === PACKAGE ? p.version : null; };

// pluginState() plus where Claude Code keeps the installed copy (installPath).
export function pluginInstall() {
  const st = pluginState();
  if (st.installed !== true) return st;
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const data = readJson(path.join(dir, 'plugins', 'installed_plugins.json'));
  const entry = data?.plugins?.[st.id];
  const first = Array.isArray(entry) ? entry[0] : entry;
  return { ...st, installPath: typeof first?.installPath === 'string' ? first.installPath : null };
}

// The npm global install, when there is one: { root, version }.
export function globalPackage() {
  const forced = process.env.SECRETARY_NPM_GLOBAL_ROOT; // tests
  let groot = forced;
  if (groot === undefined) {
    const r = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', shell: WIN, timeout: 15000 });
    groot = r.status === 0 ? r.stdout.trim() : '';
  }
  if (!groot) return null;
  const root = path.join(groot, PACKAGE);
  const version = versionAt(root);
  return version ? { root, version } : null;
}

// How the code that is running now was installed.
export function installKind(root = PKG_ROOT, global = undefined) {
  const r = realish(root).split(path.sep).join('/');
  if (/\/_npx\//.test(r)) return 'npx';
  if (/\/\.claude\/plugins\//.test(r) || /\/plugins\/cache\//.test(r)) return 'plugin';
  if (fs.existsSync(path.join(root, '.git'))) return 'git';
  const g = global === undefined ? globalPackage() : global;
  if (g && realish(g.root) === realish(root)) return 'global';
  return 'local';
}

export function claudeOnPath() {
  const r = spawnSync('claude', ['--version'], { encoding: 'utf8', shell: WIN, timeout: 15000 });
  return r.status === 0;
}

export function readFacts({ root = PKG_ROOT } = {}) {
  const global = globalPackage();
  return {
    running: versionAt(root) || '0.0.0',
    root,
    kind: installKind(root, global),
    plugin: pluginInstall(),
    global,
    claude: claudeOnPath(),
  };
}

// The version this computer is on: the plugin's (what Claude runs), else the global package's,
// else the running copy's.
export function installedVersion(facts) {
  if (facts.plugin?.installed === true && parseVersion(facts.plugin.version)) return facts.plugin.version;
  if (facts.global?.version) return facts.global.version;
  return facts.running;
}

// ---------- the plan ----------

// Steps that bring the plugin and the global package to `latest`, and notes for what this command
// can't do itself. Pure: everything it needs is in `facts`.
export function planUpdate(facts, latest) {
  const steps = []; const notes = [];
  const p = facts.plugin || {};
  if (p.installed === true) {
    if (!parseVersion(p.version) || isBehind(p.version, latest)) {
      const scope = ['user', 'project', 'local'].includes(p.scope) ? p.scope : null;
      if (p.scope === 'managed') notes.push(`The plugin is installed by your organisation (managed scope); ask your admin to update it to ${latest}.`);
      else if (!facts.claude) notes.push(`Claude Code's \`claude\` command was not found, so the plugin wasn't updated. Inside Claude Code run: /plugin marketplace update ${MARKETPLACE}, then /plugin update ${PLUGIN_ID}.`);
      else {
        steps.push({
          id: 'plugin',
          what: `Update the Claude Code plugin ${PLUGIN_ID} from ${p.version || 'an unknown version'} to ${latest}`,
          commands: [
            ['claude', 'plugin', 'marketplace', 'update', MARKETPLACE],
            ['claude', 'plugin', 'update', PLUGIN_ID, ...(scope ? ['--scope', scope] : [])],
          ],
        });
      }
    }
  } else if (p.installed === false) {
    notes.push(`The plugin isn't installed in Claude Code. Install it with \`npx claude-secretary@latest install\`.`);
  } else {
    notes.push('Could not read which plugins Claude Code has installed, so the plugin was left alone.');
  }
  if (facts.global && isBehind(facts.global.version, latest)) {
    steps.push({
      id: 'package',
      what: `Update the global npm package (sec and claude-secretary on your PATH) from ${facts.global.version} to ${latest}`,
      commands: [['npm', 'install', '--global', `${PACKAGE}@${latest}`]],
    });
  }
  if (facts.kind === 'npx' && isBehind(facts.running, latest)) notes.push(`This ran from an older npx copy (${facts.running}). Next time run \`npx claude-secretary@latest\`.`);
  if (facts.kind === 'git') notes.push('This ran from a git checkout; update the checkout itself with `git pull`.');
  return { steps, notes };
}

// ---------- migrations of settings and vault ----------

const SKIP_NEW_KEYS = new Set(['type', 'tags', 'timezone', ...MACHINE_ONLY]);

function readSettingsText(cfg) {
  try { return fs.readFileSync(cfg.settingsPath, 'utf8'); } catch { return null; }
}
function writeSettingsText(cfg, text) {
  const tmp = `${cfg.settingsPath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, cfg.settingsPath);
}
const listOf = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);

// Each migration: check(cfg) → { needed, items } and apply(cfg) → items changed. Both re-read the
// files, so a migration never works from a copy another one already changed. They only add or
// move values; nothing the user set is changed or dropped.
export const MIGRATIONS = [
  {
    id: 'feeds-to-pointer',
    describe: 'Move calendar feed links out of Settings.md (which syncs with the vault) into this computer\'s ~/.claude-secretary.json',
    check(cfg) {
      const text = readSettingsText(cfg);
      if (text === null) return { needed: false, items: [] };
      const { data } = readNoteText(text);
      const items = MACHINE_ONLY.filter((k) => listOf(data[k]).length);
      return { needed: items.length > 0, items };
    },
    apply(cfg) {
      const text = readSettingsText(cfg);
      const { data } = readNoteText(text);
      const keys = MACHINE_ONLY.filter((k) => listOf(data[k]).length);
      if (!keys.length) return [];
      // The pointer first: if anything stops between the two writes, the links are in both places, never in neither.
      updatePointer(cfg.pointerPath, (p) => {
        for (const k of keys) p[k] = mergeLists(p[k], data[k]);
        return p;
      });
      writeSettingsText(cfg, setNoteFields(text, Object.fromEntries(keys.map((k) => [k, undefined]))));
      return keys;
    },
  },
  {
    id: 'settings-new-keys',
    describe: 'Add settings this version has that your Settings.md doesn\'t list yet, at their defaults (the secretary already uses these defaults, so nothing behaves differently; they become visible to edit in Obsidian)',
    check(cfg) {
      const text = readSettingsText(cfg);
      if (text === null) return { needed: false, items: [] };
      const { data } = readNoteText(text);
      const items = Object.keys(defaultSettings()).filter((k) => !SKIP_NEW_KEYS.has(k) && !isPointerOnly(k) && !(k in data));
      return { needed: items.length > 0, items };
    },
    apply(cfg) {
      const { items } = this.check(cfg);
      if (!items.length) return [];
      const defaults = defaultSettings();
      writeSettingsText(cfg, setNoteFields(readSettingsText(cfg), Object.fromEntries(items.map((k) => [k, defaults[k]]))));
      return items;
    },
  },
  {
    id: 'vault-layout',
    describe: 'Create folders and notes that this version\'s note types need',
    check(cfg) {
      const items = ensureLayout(cfg, { dryRun: true });
      return { needed: items.length > 0, items };
    },
    apply(cfg) { return ensureLayout(cfg); },
  },
];

// Runs (or with dryRun, only checks) every migration in order. Needs a set-up secretary.
export function runMigrations({ dryRun = true, load = () => loadConfig({ required: false }) } = {}) {
  let cfg;
  try { cfg = load(); } catch (e) { return { skipped: `the secretary settings could not be read (${e.message})`, applied: [], pending: [] }; }
  if (!cfg) return { skipped: 'the secretary is not set up on this computer yet (run `npx claude-secretary init`)', applied: [], pending: [] };
  if (!cfg.settingsFound) return { skipped: `no Settings.md at ${cfg.settingsPath} (run /secretary:setup)`, applied: [], pending: [] };
  const pending = []; const applied = []; const failed = [];
  for (const m of MIGRATIONS) {
    const c = load(); // fresh each time: an earlier migration may have changed Settings.md
    const r = m.check(c);
    if (!r.needed) continue;
    if (dryRun) { pending.push({ id: m.id, describe: m.describe, items: r.items }); continue; }
    try { applied.push({ id: m.id, describe: m.describe, items: m.apply(c) }); } catch (e) {
      failed.push({ id: m.id, describe: m.describe, error: e.message });
      break; // later migrations may build on this one
    }
  }
  return { dry_run: dryRun || undefined, pending, applied, failed: failed.length ? failed : undefined };
}

// Things an update can't fix by itself but the user may want to know about. Read-only.
export function advisories({ versionChanged = false, load = () => loadConfig({ required: false }) } = {}) {
  const notes = [];
  let cfg = null;
  try { cfg = load(); } catch { return notes; }
  if (!cfg) return notes;
  if (cfg.secretsInVault?.length) notes.push(`Settings.md holds ${cfg.secretsInVault.join(', ')}. Keys belong on this computer only: remove them from Settings.md and set them again with \`sec email key set\` / \`sec plaid key set\`.`);
  try {
    const installed = installedJobs();
    if (installed.length) {
      const want = installSchedule({ settings: cfg.settings, cwd: cfg.rootDir, claude: findClaude(), sec: findSec(), dryRun: true });
      const have = installed.map((j) => (j.line ?? (fs.existsSync(j.file) ? fs.readFileSync(j.file, 'utf8') : ''))).sort();
      const next = (want.lines ?? (want.files || []).map((f) => f.content)).sort();
      if (JSON.stringify(have) !== JSON.stringify(next)) notes.push('Your legacy scheduled jobs differ from what this version would write. Refresh them with `sec schedule install` (or move to Claude Duet: `sec duet setup`).');
    }
  } catch { /* no scheduler here, or claude not found: nothing to compare */ }
  if (versionChanged && ['on', 'true', 'yes'].includes(String(cfg.settings.duet ?? '').toLowerCase())) {
    notes.push('Claude Duet routines are generated from your settings and this version. Compare them with `sec duet setup --text` and paste any that changed into Duet.');
  }
  return notes;
}

// ---------- the whole check ----------

// Everything `update --check` reports. Writes nothing.
export async function checkUpdate({ root = PKG_ROOT, facts = null, latest = null, changelog = undefined, load } = {}) {
  facts ||= readFacts({ root });
  latest ||= await latestVersion();
  const installed = installedVersion(facts);
  const available = isBehind(installed, latest);
  let notesText = changelog;
  if (available && notesText === undefined) notesText = await fetchChangelog(latest);
  const sections = available && notesText ? changelogBetween(notesText, installed, latest) : [];
  const plan = planUpdate(facts, latest);
  const migrations = runMigrations({ dryRun: true, ...(load ? { load } : {}) });
  const notes = [...plan.notes, ...advisories({ versionChanged: available, ...(load ? { load } : {}) })];
  if (available && notesText === null) notes.push(`Couldn't fetch the release notes; read them at ${REPO_URL}/releases`);
  return {
    installed,
    latest,
    update_available: available,
    up_to_date: !available && !plan.steps.length && !migrations.pending.length,
    components: {
      plugin: facts.plugin?.installed === true ? facts.plugin.version || 'unknown' : null,
      global_package: facts.global?.version || null,
      running: facts.running,
    },
    how: facts.kind,
    changelog: sections,
    release_notes: available ? `${REPO_URL}/releases/tag/v${latest}` : undefined,
    steps: plan.steps,
    migrations,
    notes,
  };
}

// ---------- applying it ----------

export function runCommand(cmd, { stdio = 'pipe' } = {}) {
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: 'utf8', stdio: stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'], shell: WIN, timeout: 10 * 60000 });
  const tail = (s) => String(s || '').trim().split('\n').slice(-5).join('\n');
  return { command: cmd.join(' '), status: r.status ?? 1, output: stdio === 'inherit' ? undefined : tail(`${r.stdout || ''}\n${r.stderr || ''}`) || undefined, error: r.error?.message };
}

// The newest copy of the code on this computer after the steps ran: the plugin's or the global
// package's, if one is at `latest`; else the running copy.
export function newestRoot(latest, { root = PKG_ROOT, facts = null } = {}) {
  const f = facts || { plugin: pluginInstall(), global: globalPackage() };
  const candidates = [];
  if (f.plugin?.installed === true && f.plugin.installPath && fs.existsSync(path.join(f.plugin.installPath, 'skills', 'secretary', 'scripts', 'sec.mjs'))) candidates.push(f.plugin.installPath);
  if (f.global?.root) candidates.push(f.global.root);
  for (const c of candidates) {
    const v = versionAt(c) || readJson(path.join(c, '.claude-plugin', 'plugin.json'))?.version;
    if (parseVersion(v) && compareVersions(v, latest) >= 0) return c;
  }
  return root;
}

// Runs the steps of a checkUpdate() report, then the migrations with the newest code (a migration
// added in the new version only exists there), and records the update in the vault's Log.md.
export function applyUpdate(report, { root = PKG_ROOT, stdio = 'pipe', run = runCommand, migrate = null, load } = {}) {
  const ran = []; let ok = true;
  for (const step of report.steps) {
    const results = [];
    for (const cmd of step.commands) {
      const r = run(cmd, { stdio });
      results.push(r);
      if (r.status !== 0) { ok = false; break; }
    }
    ran.push({ id: step.id, what: step.what, ok: results.every((r) => r.status === 0), results });
  }

  let migrations;
  if (migrate) migrations = migrate();
  else {
    const newest = newestRoot(report.latest, { root });
    if (realish(newest) !== realish(root)) {
      const sec = path.join(newest, 'skills', 'secretary', 'scripts', 'sec.mjs');
      const r = spawnSync(process.execPath, [sec, 'update', '--migrate-only', '--confirmed', '--no-log'], { encoding: 'utf8', timeout: 120000 });
      try { migrations = { ...JSON.parse(r.stdout), by: newest }; } catch {
        migrations = { applied: [], pending: [], failed: [{ id: 'handoff', error: (r.stderr || r.stdout || 'no output').trim().split('\n').slice(-3).join(' ') }] };
      }
    } else migrations = runMigrations({ dryRun: false, ...(load ? { load } : {}) });
  }
  if (migrations.failed?.length) ok = false;

  const after = installedVersionNow(report);
  const result = {
    ok,
    from: report.installed,
    to: report.latest,
    now: after,
    steps: ran,
    migrations,
    notes: [...report.notes],
  };
  if (ran.some((s) => s.id === 'plugin' && s.ok)) result.notes.push('Run /reload-plugins in any Claude Code session that is open (restart a Remote Control session used by Claude Duet) to load the new version.');
  if (!ok) result.notes.push('Something didn\'t finish. Fix what the output above says and run the update again: finished steps are skipped.');
  return result;
}

function installedVersionNow(report) {
  try {
    const p = pluginInstall();
    if (p.installed === true && p.version) return p.version;
  } catch { /* below */ }
  return report.components?.global_package || report.installed;
}

// One row in Log.md for the update (best effort: the vault may not be set up).
export function logUpdate(result, { load = () => loadConfig({ required: false }) } = {}) {
  try {
    const cfg = load();
    if (!cfg) return;
    const migs = (result.migrations?.applied || []).map((m) => m.id);
    logAction(cfg, {
      action: UPDATE_ACTION,
      target: `${result.from} → ${result.now || result.to}`,
      summary: [...result.steps.filter((s) => s.ok).map((s) => s.id), ...migs].join(', ') || 'nothing to change',
      status: result.ok ? 'done' : 'failed',
    });
  } catch { /* best effort */ }
}

// ---------- text for people ----------

const MAX_LINES = 8; // per release in the short report; --full prints them all
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export function formatReport(r, { full = false } = {}) {
  const out = [];
  const c = r.components || {};
  out.push(`Installed: ${r.installed}${c.plugin && c.plugin !== r.installed ? ` (plugin ${c.plugin})` : ''}${c.global_package ? ` · global package ${c.global_package}` : ''}`);
  out.push(`Latest on npm: ${r.latest}`);
  if (r.up_to_date) { out.push('\nSecretary is up to date.'); return out.join('\n'); }
  if (r.changelog?.length) {
    out.push('\nWhat\'s new:');
    for (const s of r.changelog) {
      out.push(`  ${s.version}${s.date ? ` (${s.date})` : ''}`);
      const lines = full ? s.lines : s.lines.slice(0, MAX_LINES);
      for (const l of lines) out.push(`   - ${full ? l : clip(l, 160)}`);
      if (lines.length < s.lines.length) out.push(`   … and ${s.lines.length - lines.length} more`);
    }
    if (r.release_notes) out.push(`  Full notes: ${r.release_notes}`);
  }
  if (r.steps?.length) {
    out.push('\nWill run:');
    for (const s of r.steps) { out.push(`  ${s.what}`); for (const cmd of s.commands) out.push(`    $ ${cmd.join(' ')}`); }
  }
  const m = r.migrations || {};
  if (m.skipped) out.push(`\nSettings and vault: skipped, ${m.skipped}`);
  else if (m.pending?.length) {
    out.push('\nSettings and vault (your notes and keys are kept):');
    for (const x of m.pending) out.push(`  - ${x.describe}: ${x.items.join(', ')}`);
  }
  if (r.notes?.length) { out.push('\nNotes:'); for (const n of r.notes) out.push(`  - ${n}`); }
  return out.join('\n');
}

export function formatResult(res) {
  const out = [];
  out.push(res.ok ? `\nUpdated ${res.from} → ${res.now || res.to}.` : `\nThe update didn't fully finish (${res.from} → ${res.now || res.to}).`);
  for (const s of res.steps) out.push(`  ${s.ok ? 'done' : 'FAILED'}: ${s.what}${s.ok ? '' : `\n    ${s.results.map((x) => `${x.command}: exit ${x.status}${x.output ? `\n    ${x.output.split('\n').join('\n    ')}` : ''}`).join('\n    ')}`}`);
  const m = res.migrations || {};
  for (const a of m.applied || []) out.push(`  done: ${a.describe}${a.items?.length ? ` (${a.items.join(', ')})` : ''}`);
  for (const f of m.failed || []) out.push(`  FAILED: ${f.describe || f.id}: ${f.error}`);
  if (m.skipped) out.push(`  skipped settings and vault: ${m.skipped}`);
  if (!res.steps.length && !(m.applied || []).length && !m.skipped && !(m.failed || []).length) out.push('  Nothing needed changing.');
  if (res.notes.length) { out.push('\nNotes:'); for (const n of res.notes) out.push(`  - ${n}`); }
  return out.join('\n');
}
