// The dashboard chat's file limits, enforced by real path in the guard hook (#68).
//
// The chat's permission rules (vaultRules() in chat.mjs) match paths by spelling. On a
// case-insensitive disk (macOS, Windows) "SETTINGS.md" or ".Obsidian/" is the same file as the one a
// deny rule names, so a rule alone would let the session reach it. The guard runs on the chat's
// file tools and its shell, resolves each path (symlinks too), folds its case and checks it here.
// It only applies inside a dashboard chat session (SECRETARY_CHAT_SESSION, set by chat.mjs), so
// the user's own Claude Code sessions in the vault are not affected.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pointerPath } from './config.mjs';
import { shellCommands, secCommandOf } from './guard.mjs';

export const CHAT_SESSION_ENV = 'SECRETARY_CHAT_SESSION';
export const inChatSession = (env = process.env) => env[CHAT_SESSION_ENV] === '1';

const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
export const FILE_TOOLS = new Set([...WRITE_TOOLS, 'Read', 'Grep', 'Glob']);
// Folders under the vault that hold code or settings another program trusts, and files that
// carry instructions or MCP servers (matched by name, case folded).
const SHUT_DIRS = new Set(['.obsidian', '.git', '.claude']);

// Folded for comparison: case-insensitive and Unicode-normalized, on every platform (on a
// case-sensitive disk this only refuses a few odd spellings of the same names).
const fold = (p) => p.normalize('NFC').toLowerCase();

// The real path: symlinks resolved for the part that exists, the rest appended as written.
export function realPath(p, cwd = process.cwd()) {
  let cur = path.resolve(cwd, String(p));
  const rest = [];
  for (let i = 0; i < 100; i++) {
    try { return path.join(fs.realpathSync.native(cur), ...rest); } catch { /* not there yet */ }
    const up = path.dirname(cur);
    if (up === cur) break;
    rest.unshift(path.basename(cur));
    cur = up;
  }
  return path.resolve(cwd, String(p));
}

const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

// Files with keys and tokens (the pointer, the Plaid store, the cache). chat.mjs denies these by
// spelling too (secretReads()).
export function keyFiles() {
  const home = os.homedir();
  const ptr = path.resolve(pointerPath());
  return {
    files: [...new Set([ptr, path.join(home, '.claude-secretary.json'), path.join(home, '.claude-secretary.plaid.json'), `${ptr.replace(/\.json$/, '')}.plaid.json`])],
    dirs: [path.join(process.env.XDG_CACHE_HOME || path.join(home, '.cache'), 'claude-secretary')],
  };
}

// Protected targets for one config, as folded real paths.
export function protectedPaths(cfg) {
  const r = (p) => fold(realPath(p));
  const keys = keyFiles();
  return {
    vault: r(cfg.vault),
    settings: r(cfg.settingsPath),
    log: r(path.join(cfg.rootDir || path.join(cfg.vault, cfg.root || 'Secretary'), 'Log.md')),
    keyFiles: keys.files.map(r),
    keyDirs: keys.dirs.map(r),
  };
}

const secretRead = (f, pp) => f === pp.settings || pp.keyFiles.includes(f) || pp.keyDirs.some((d) => inside(f, d));

// Why a write to the folded real path f is refused, or null.
function writeRefusal(f, pp) {
  if (f === pp.settings) return 'Settings.md changes only through `sec init --set`, the wizard or the Settings page, which validate.';
  if (f === pp.log) return 'Log.md is written only by `sec` itself.';
  if (pp.keyFiles.includes(f) || pp.keyDirs.some((d) => inside(f, d))) return 'That file holds keys.';
  if (!inside(f, pp.vault) || f === pp.vault) return null; // outside the vault: the permission rules refuse it
  const parts = path.relative(pp.vault, f).split(path.sep);
  if (parts.some((s) => SHUT_DIRS.has(s))) return 'Files under .obsidian, .git and .claude are code or settings other programs trust.';
  if (parts.length === 1 && parts[0] === '.mcp.json') return '.mcp.json lists MCP servers.';
  if (parts[parts.length - 1] === 'claude.md') return 'CLAUDE.md files are instructions Claude Code trusts.';
  return null;
}

// The chat shell runs only `sec` (directly, or through env/timeout-style wrappers and sh -c).
// Anything else, or a redirect to or from a file, is refused: the shell's read-only commands
// would otherwise reach files by any spelling, a variable or a glob.
export function shellRefusal(command) {
  const bad = [];
  const walk = (src, depth) => {
    if (depth > 4) { bad.push('nested too deep'); return; }
    const cmds = shellCommands(src);
    for (const r of cmds.redirects) if (r !== '/dev/null') bad.push(`redirect ${r}`);
    for (const inner of cmds.nested) walk(inner, depth + 1);
    for (const words of cmds) {
      const r = secCommandOf(words);
      if (!r) { bad.push(words[0]); continue; }
      if (r.nested !== undefined) walk(r.nested, depth + 1);
    }
  };
  walk(String(command ?? ''), 0);
  return bad.length ? `In the dashboard chat the shell runs only \`sec\` commands, with no redirects (refused: ${bad.slice(0, 3).join(', ')}). Use the Read, Edit, Write, Glob and Grep tools for files.` : null;
}

// Decision for one tool call in a chat session: { reason } to deny, or null.
// `cfg` null means the config could not be read: file writes and shell commands are refused.
export function chatFileRefusal(toolName, toolInput = {}, { cfg, cwd = process.cwd() } = {}) {
  if (toolName === 'Bash') return shellRefusal(toolInput.command);
  if (!FILE_TOOLS.has(toolName) || toolName === 'Glob') return null; // Glob lists names only
  if (!cfg) return WRITE_TOOLS.has(toolName) || toolName === 'Read' || toolName === 'Grep' ? 'The secretary\'s config could not be read, so file tools are off in the dashboard chat.' : null;
  const pp = protectedPaths(cfg);
  if (toolName === 'Grep') {
    // Grep searches a folder: refuse one that holds Settings.md or a key file (search a
    // narrower folder, or use `sec find`).
    const f = fold(realPath(toolInput.path || cwd, cwd));
    if ([pp.settings, ...pp.keyFiles].some((s) => inside(s, f)) || pp.keyDirs.some((d) => inside(f, d) || inside(d, f))) {
      return 'That search would read Settings.md or a key file. Search a narrower folder, or use `sec find`.';
    }
    return null;
  }
  const target = toolInput.file_path ?? toolInput.notebook_path;
  if (typeof target !== 'string' || !target) return null;
  const f = fold(realPath(target, cwd));
  if (toolName === 'Read') return secretRead(f, pp) ? 'Settings.md and key files are read through `sec config`, which leaves secrets out.' : null;
  return writeRefusal(f, pp);
}
