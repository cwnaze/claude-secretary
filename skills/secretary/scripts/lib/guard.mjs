// Classifies MCP tool calls into the secretary's gated actions and decides
// what a PreToolUse hook should answer. Pure functions; no I/O.

import os from 'node:os';
import path from 'node:path';
import { parseArgs } from './args.mjs';

const MAIL_SERVER = /gmail|outlook|e-?mail|mail|imap|smtp|resend|sendgrid|postmark|mailgun|m365|microsoft[-_ ]?365|office[-_ ]?365|fastmail|proton/;
const CAL_SERVER = /calendar|gcal|cal\.com|calendly|outlook|m365|microsoft[-_ ]?365|office[-_ ]?365|fastmail|ical|caldav/;
const MSG_SERVER = /slack|discord|teams|telegram|whatsapp|signal|sms|twilio|imessage|messages|messenger|chat|mattermost|zulip|matrix|linkedin/;

const READ_ONLY = /(^|_)(get|list|search|find|read|fetch|query|lookup|view|show|describe|count|download|export)(_|$)/;
const DRAFT = /draft/;
// "message" / "dm" count as a send only in the verb position ("message_user", "dm", "slack_message",
// "write_message"); after another verb they are the object ("get_message", "trash_message",
// "label_message", "update_message_labels"), which reads or files mail and contacts nobody.
// "create_message" / "update_message" stay sends: on chat servers they post or edit a message.
const SEND_VERB = /(^|_)(send|reply|forward|respond|post|publish|chat_?post|write_?message|broadcast)(_|$)|sendmessage|postmessage/;
const OBJ_VERB = /(^|_)(get|list|search|find|read|fetch|query|lookup|view|show|describe|count|download|export|label|unlabel|trash|untrash|archive|unarchive|mark|unmark|star|unstar|move|delete|import|insert)_(\w+_)?(message|messages|dm|dms)(_|$)|(^|_)labels?(_|$)/;
const SEND = { test: (t) => SEND_VERB.test(t) || (/(^|_)(message|dm)(_|$)/.test(t) && !OBJ_VERB.test(t)) };
const CAL_WRITE = /(^|_)(create|update|delete|remove|move|patch|insert|modify|cancel|reschedule|respond|accept|decline|quick_?add|add|edit|set)(_|$)/;
const CAL_NOUN = /event|calendar|meeting|invite|invitation|appointment|booking|schedule/;

export function splitToolName(name) {
  const m = String(name || '').match(/^mcp__(.+?)__(.+)$/);
  if (!m) return null;
  return { server: m[1].toLowerCase(), tool: m[2].toLowerCase().replace(/[-\s]/g, '_') };
}

function hasAttendees(input) {
  if (!input || typeof input !== 'object') return false;
  for (const k of ['attendees', 'attendee_emails', 'guests', 'invitees', 'participants', 'requiredAttendees', 'optionalAttendees']) {
    const v = input[k];
    if (Array.isArray(v) ? v.length > 0 : typeof v === 'string' ? v.trim() !== '' : false) return true;
  }
  if (input.event && typeof input.event === 'object') return hasAttendees(input.event);
  return false;
}

// Returns one of 'send_email' | 'send_invites' | 'manage_calendar' | 'contact_people' | null
export function classify(toolName, toolInput = {}) {
  const p = splitToolName(toolName);
  if (!p) return null;
  const { server, tool } = p;
  if (READ_ONLY.test(tool) && !SEND.test(tool)) return null;
  if (DRAFT.test(tool) && !/send_?draft|draft_?send/.test(tool)) return null; // drafting is always allowed

  // Calendar actions (checked first: Outlook/M365 servers carry both mail and calendar tools)
  if (CAL_SERVER.test(server) || CAL_NOUN.test(tool)) {
    if (CAL_NOUN.test(tool) || CAL_SERVER.test(server) && !MAIL_SERVER.test(server)) {
      if (/respond|accept|decline|rsvp|invite/.test(tool)) return 'send_invites';
      if (CAL_WRITE.test(tool) || SEND.test(tool)) return hasAttendees(toolInput) ? 'send_invites' : 'manage_calendar';
      return null;
    }
  }
  if (MAIL_SERVER.test(server) && SEND.test(tool)) return 'send_email';
  if (MSG_SERVER.test(server) && SEND.test(tool)) return 'contact_people';
  // A generic send on an unknown server whose tool name says email/message
  if (SEND.test(tool) && /mail/.test(tool)) return 'send_email';
  if (SEND.test(tool) && /(^|_)(message|sms|text|dm)(_|$)/.test(tool)) return 'contact_people';
  return null;
}

const LABEL = {
  send_email: 'send an email',
  send_invites: 'send calendar invitations',
  manage_calendar: 'change your calendar',
  contact_people: 'message someone',
};

// `sec update` isn't one of the permissions: it always asks, at any level.
export const UPDATE_ACTION = 'update';

// level: 'off' | 'ask' | 'auto' | null (config unreadable). draftOnly: email_mode is draft_only
// (permission() already reports send_email as off then; this only picks the wording).
// A blocked or draft-only send becomes a draft the user reviews on the dashboard (#122).
const RECORD_DRAFT = ' Then record it with `sec email draft --to … --subject … [--external gmail:<draft id>] --stdin` (the body as a heredoc) so it shows on the dashboard\'s Needs your input for the user to review.';

export function decide(action, level, { draftOnly = false } = {}) {
  if (!action) return null;
  if (action === UPDATE_ACTION) {
    return {
      permissionDecision: 'ask',
      permissionDecisionReason: 'Secretary plugin: `sec update` installs a new version of the plugin (and of the global npm package, if there is one) and updates Settings.md and the vault. Approve only if you asked to update.',
    };
  }
  if (action === 'send_email' && draftOnly) {
    return {
      permissionDecision: 'deny',
      permissionDecisionReason: 'Secretary plugin blocked this: email is locked to drafts (email_mode is "draft_only"), so nothing may send email, whatever permission_send_email says. Save it as a draft instead (the email tool\'s create-draft tool, or `sec email draft`) and tell the user where it is; do not retry with another tool. Then record it with `sec email draft --to … --subject … [--external gmail:<draft id>] --stdin` (the body as a heredoc) so it shows on the dashboard\'s Needs your input for the user to review. Only the user can change email_mode, in Settings.',
    };
  }
  if (level === 'auto') return null; // defer to the user's normal permission settings
  if (level === 'ask') {
    return {
      permissionDecision: 'ask',
      permissionDecisionReason: `Secretary plugin: permission_${action} is "ask" — approve only if you have reviewed exactly what will be sent or changed.`,
    };
  }
  const why = level === 'off'
    ? `permission_${action} is "off"`
    : 'the secretary settings could not be read, so this is blocked to be safe';
  return {
    permissionDecision: 'deny',
    permissionDecisionReason: `Secretary plugin blocked this: Claude is not allowed to ${LABEL[action]} on your behalf (${why}). Draft it instead and tell the user where the draft is; do not retry with another tool.${action === 'send_email' ? RECORD_DRAFT : ''} To change this, edit permission_${action} in Secretary/Settings.md or run /secretary:setup.`,
  };
}

// ---------- Bash: the secretary's own `sec` commands ----------
// Skills pre-allow Bash(sec *), so without this the only gate on `sec email send` and
// `sec ics` writes is sec's own exit code, and a model can add --confirmed by itself.
// This finds those commands in a Bash command line (leading VAR=x assignments,
// `node …/sec.mjs`, && / || / ; / | chains, subshells, $(…), `sh -c` / `bash -lc "…"`,
// eval, and wrappers such as env, sudo, timeout, xargs, nice, nohup, command, exec, time),
// ignoring quoted text and heredoc bodies so a note that merely mentions a command isn't
// caught. Read commands and --dry-run / --help are never classified.
// Out of reach (sec's own exit codes still gate these): a command name built from variables
// or produced by $(…), commands in script files, and text piped into a shell.

const HEREDOC = /^<<(-?)\s*(['"]?)([A-Za-z0-9_][A-Za-z0-9_.-]*)\2/;

// Index just past the `)` that closes a `$(` whose body starts at `start`, or -1 when that
// can't be told for sure. Skips quoted strings, escapes and heredoc bodies, so a `1)` or `:)`
// in a commit message written with `$(cat <<'EOF' … EOF)` doesn't end it early.
export function substitutionEnd(text, start) {
  let depth = 1; let k = start; const pending = [];
  while (k < text.length) {
    const c = text[k];
    if (c === '\\') { k += 2; continue; }
    if (c === "'") { const e = text.indexOf("'", k + 1); if (e === -1) return -1; k = e + 1; continue; }
    if (c === '"') {
      let e = k + 1;
      while (e < text.length && text[e] !== '"') e += text[e] === '\\' ? 2 : 1;
      if (e >= text.length) return -1;
      k = e + 1; continue;
    }
    if (c === '<' && text[k + 1] === '<' && text[k + 2] !== '<') {
      const m = text.slice(k).match(HEREDOC);
      if (m) { pending.push({ tag: m[3], strip: m[1] === '-' }); k += m[0].length; continue; }
    }
    if (c === '\n' && pending.length) {
      let p = k + 1;
      for (const { tag, strip } of pending.splice(0)) {
        for (;;) {
          if (p > text.length) return -1; // body never closed
          const nl = text.indexOf('\n', p); const end = nl === -1 ? text.length : nl;
          const line = text.slice(p, end);
          p = end + 1;
          if ((strip ? line.replace(/^\t+/, '') : line) === tag) break;
        }
      }
      k = p - 1; // continue at the newline ending the tag line
      if (k >= text.length) return -1;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return k + 1;
    k++;
  }
  return -1;
}

// Splits a command line into simple commands (arrays of words). Quotes are honoured;
// heredoc bodies are dropped. `.nested` holds command substitutions, `.redirects` the redirect targets. Best effort, never throws on odd input.
export function shellCommands(src) {
  const text = String(src ?? '');
  const cmds = []; cmds.nested = []; cmds.redirects = []; let words = []; let w = null; const heredocs = []; let dropNext = false;
  const endWord = () => { if (w !== null) { if (dropNext) { dropNext = false; cmds.redirects.push(w); } else words.push(w); w = null; } };
  const endCmd = () => { endWord(); dropNext = false; if (words.length) cmds.push(words); words = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') {
      endCmd();
      // skip heredoc bodies that start after this line
      while (heredocs.length) {
        const { tag, strip } = heredocs.shift();
        let j = i + 1;
        while (j <= text.length) {
          const nl = text.indexOf('\n', j); const end = nl === -1 ? text.length : nl;
          const line = text.slice(j, end);
          j = end + 1;
          if ((strip ? line.replace(/^\t+/, '') : line) === tag) break;
        }
        i = j - 1;
      }
      continue;
    }
    if (c === "'") { const e = text.indexOf("'", i + 1); w = (w ?? '') + text.slice(i + 1, e === -1 ? text.length : e); i = e === -1 ? text.length : e; continue; }
    if (c === '"') {
      // Command substitution still runs inside double quotes, so unescaped $(…) and `…` are
      // classified too. An escaped \` or \$ is plain text (a commit message quoting a command).
      let j = i + 1; let s = '';
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '\\' && j + 1 < text.length) { s += text[j + 1]; j += 2; continue; }
        if (text[j] === '$' && text[j + 1] === '(') {
          const k = substitutionEnd(text, j + 2);
          // Unsure where it ends: treat the rest as plain text (a missed command beats
          // blocking unrelated work; sec's exit codes still gate it).
          if (k === -1) { s += text.slice(j); j = text.length; break; }
          cmds.nested.push(text.slice(j + 2, k - 1)); s += text.slice(j, k); j = k; continue;
        }
        if (text[j] === '`') {
          let k = j + 1;
          while (k < text.length && text[k] !== '`') k += text[k] === '\\' ? 2 : 1;
          cmds.nested.push(text.slice(j + 1, k)); s += text.slice(j, k + 1); j = k + 1; continue;
        }
        s += text[j++];
      }
      w = (w ?? '') + s; i = j; continue;
    }
    if (c === '\\' && i + 1 < text.length) { w = (w ?? '') + text[i + 1]; i++; continue; }
    if ((c === '>' || c === '<') && !(c === '<' && text[i + 1] === '<' && text[i + 2] !== '<')) { // not a heredoc; <<< is a here-string
      // A redirect ends the word (`send>out.txt`); an fd number before it (2>) and the
      // target after it are not arguments.
      if (w !== null && /^\d+$/.test(w)) w = null;
      endWord();
      while (/[<>&|]/.test(text[i + 1] ?? '')) i++;
      if (text[i] === '&' && /[\d-]/.test(text[i + 1] ?? '')) { // >&2, <&-: fd duplication, no target word
        while (/[\d-]/.test(text[i + 1] ?? '')) i++;
        continue;
      }
      dropNext = true;
      continue;
    }
    if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const m = text.slice(i).match(/^<<(-?)\s*(['"]?)([A-Za-z0-9_][A-Za-z0-9_.-]*)\2/);
      if (m) { endWord(); heredocs.push({ tag: m[3], strip: m[1] === '-' }); i += m[0].length - 1; continue; }
    }
    if (/[;&|()`]/.test(c) || (c === '$' && text[i + 1] === '(')) { endCmd(); if (c === '$') i++; continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    w = (w ?? '') + c;
  }
  endCmd();
  return cmds;
}

const base = (p) => String(p).split(/[\\/]/).pop().replace(/\.exe$/i, '');
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

// Programs that run another command given as their remaining words. `arg` lists the short
// options that take a value (glued "-I{}" or separate "-u root"); `long` the long options that
// take a value when written without "="; `lead` counts leading operands before the command
// (timeout's DURATION). `query` options make the wrapper only look a command up, not run it.
const WRAPPERS = {
  env: { arg: 'uCS', long: ['unset', 'chdir', 'split-string'], assigns: true, split: 'S' },
  sudo: { arg: 'ugCDhprtUTR', long: ['user', 'group', 'close-from', 'chdir', 'host', 'prompt', 'role', 'type', 'other-user', 'command-timeout', 'chroot'], assigns: true },
  doas: { arg: 'uC' },
  command: { arg: '', query: 'vV' },
  builtin: { arg: '' },
  exec: { arg: 'a' },
  time: { arg: 'fo', long: ['format', 'output'] },
  nohup: { arg: '' },
  nice: { arg: 'n', long: ['adjustment'] },
  ionice: { arg: 'cnp', long: ['class', 'classdata', 'pid'] },
  timeout: { arg: 'sk', long: ['signal', 'kill-after'], lead: 1 },
  stdbuf: { arg: 'ioe', long: ['input', 'output', 'error'] },
  xargs: { arg: 'ILnPsdEa', long: ['replace', 'max-lines', 'max-args', 'max-procs', 'max-chars', 'delimiter', 'eof', 'arg-file'], appends: true },
};
const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh'];
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{', '}', 'fi', 'done', 'esac', 'function', 'coproc']);

// Index of the first word after `spec`'s options starting at i, or -1 for a query option.
function skipOptions(words, i, spec) {
  while (i < words.length) {
    const w = words[i];
    if (w === '--') return i + 1;
    if (w.startsWith('--')) {
      const name = w.slice(2).split('=')[0];
      i += !w.includes('=') && (spec.long || []).includes(name) ? 2 : 1;
      continue;
    }
    if (!/^-./.test(w)) return i;
    let skipNext = false;
    for (let k = 1; k < w.length; k++) {
      if (spec.query && spec.query.includes(w[k])) return -1;
      if (spec.arg.includes(w[k])) { skipNext = k === w.length - 1; break; } // value glued or next word
    }
    i += skipNext ? 2 : 1;
  }
  return i;
}

// What a simple command runs: { args } for sec (args after the program), { nested } for a
// command string to classify again (sh -c, eval, env -S), or null.
export function secCommandOf(words) {
  let i = 0; let appends = false;
  for (let guard = 0; guard < 20 && i < words.length; guard++) {
    // Reserved words and grouping in front of a command: `if sec …`, `then sec …`, `do …`,
    // `! sec …`, `{ sec …; }`, and `fi`/`done`/`}` closing an earlier one.
    while (i < words.length && (ASSIGN.test(words[i]) || KEYWORDS.has(words[i]))) i += words[i] === 'function' ? 2 : 1;
    const prog = words[i];
    if (prog === undefined) return null;
    const b = base(prog);
    if (b === 'eval') return { nested: words.slice(i + 1).join(' ') };
    if (SHELLS.includes(b)) {
      // `-c` alone or in a cluster (-lc, -ec); -o/+o take a value. Without -c the shell runs
      // a script file or stdin, which is out of reach.
      let j = i + 1; let c = false;
      while (j < words.length && /^[-+]./.test(words[j]) && words[j] !== '--') {
        if (/^[-+]o$/.test(words[j])) { j += 2; continue; }
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(words[j])) c = true;
        j++;
      }
      if (words[j] === '--') j++;
      return c && words[j] !== undefined ? { nested: words[j] } : null;
    }
    const spec = WRAPPERS[b];
    if (spec) {
      if (spec.split) { // env -S "cmd args": the string is split into the command
        const k = words.findIndex((w, n) => n > i && (w === `-${spec.split}` || w.startsWith('--split-string')));
        if (k !== -1) {
          const eq = words[k].includes('=');
          const v = eq ? words[k].split(/=(.*)/s)[1] : words[k + 1];
          return { nested: [v ?? '', ...words.slice(k + (eq ? 1 : 2))].join(' ') };
        }
        const glued = words.slice(i + 1).find((w) => /^-S./.test(w));
        if (glued) return { nested: glued.slice(2) };
      }
      let j = skipOptions(words, i + 1, spec);
      if (j === -1) return null;
      if (spec.assigns) while (j < words.length && ASSIGN.test(words[j])) j++;
      j += spec.lead || 0;
      if (spec.appends) appends = true;
      i = j;
      continue;
    }
    if (b === 'sec' || b === 'sec.mjs') return { args: words.slice(i + 1), appends };
    if (b === 'node') {
      let j = i + 1;
      while (j < words.length && words[j].startsWith('-')) j += ['-r', '--require', '--import', '--loader', '-C', '--conditions'].includes(words[j]) ? 2 : 1;
      return words[j] !== undefined && base(words[j]) === 'sec.mjs' ? { args: words.slice(j + 1), appends } : null;
    }
    return null;
  }
  return null;
}

// sec's arguments → { action, confirmed } or null, read with sec's own parser so options
// that swallow the next word (`--to x email send`) are seen exactly as sec sees them.
// `confirmed` says whether sec would act under "ask" (it exits 4 otherwise, so the hook
// needn't prompt). `appended` (xargs) means more arguments arrive at run time, so the
// command is treated as confirmed.
export function classifySecArgs(args, { appended = false } = {}) {
  const { pos, flags, multi } = parseArgs(args);
  if (flags.help) return null; // sec prints help and exits
  const [cmd, sub] = pos;
  const confirmed = appended || !!flags.confirmed;
  if (cmd === 'email' && sub === 'send') return flags['dry-run'] ? null : { action: 'send_email', confirmed };
  if (cmd === 'init') return settingsChange(flags, multi.set);
  if (cmd === 'ics' && ['add', 'update', 'delete'].includes(sub)) return { action: 'manage_calendar', confirmed }; // no dry run for these
  if (cmd === 'time' && sub === 'reflow') return flags['dry-run'] ? null : { action: 'manage_calendar', confirmed }; // moves blocks (#73)
  if (cmd === 'day' && sub === 'apply') return flags['dry-run'] ? null : { action: 'manage_calendar', confirmed }; // adds, moves and trims events (#101)
  if (cmd === 'ics' && sub === 'merge') return flags['dry-run'] ? null : { action: 'manage_calendar', confirmed }; // deletes events (#72)
  if (cmd === 'ics' && sub === 'publish') return flags['dry-run'] ? null : { action: 'manage_calendar', confirmed: true }; // sec only refuses publish when off
  // Study plans write calendar events: `plan` only with --book (without it, a dry-run proposal),
  // `reschedule` and `engram link` (adds session links to booked events) unless --dry-run.
  // `plan --book` ignores --dry-run, so it still counts.
  if (cmd === 'study' && sub === 'plan') return flags.book ? { action: 'manage_calendar', confirmed } : null;
  // Installs software and changes Settings.md: always the user's call (sec exits 4 without --confirmed).
  if (cmd === 'update') return flags.check || flags['dry-run'] ? null : { action: UPDATE_ACTION, confirmed, level: 'ask' };
  if (cmd === 'study' && (sub === 'reschedule' || (sub === 'engram' && pos[2] === 'link'))) return flags['dry-run'] ? null : { action: 'manage_calendar', confirmed };
  return null;
}

// `sec init` that could loosen what the secretary may do. Skills and unattended runs pre-allow
// `Bash(sec *)`, so without this a model could turn its own permissions up, or lift the draft-only
// lock, and then act. `unlock`: sets email_mode to anything but draft_only. `vault` / `root`: the
// --vault / --root given, which unlock only when they differ from the current ones (another vault's
// Settings.md may not be locked); `isUnlock()` compares them, as sec's own refuseUnlock() does.
// `loosen`: sets a permission_* to ask or auto. The hook denies an unlock while email_mode is
// draft_only and asks for a loosen.
export const SETTINGS_CHANGE = 'change_settings';
export function settingsChange(flags, sets = []) {
  const pairs = (sets || []).map((s) => { const t = String(s); const i = t.indexOf('='); return i < 1 ? null : [t.slice(0, i).trim().toLowerCase(), t.slice(i + 1).trim().toLowerCase()]; }).filter(Boolean);
  const unlock = pairs.some(([k, v]) => k === 'email_mode' && v !== 'draft_only');
  const str = (v) => (v === undefined || v === true ? undefined : String(v));
  const vault = str(flags.vault); const root = str(flags.root);
  const loosen = pairs.some(([k, v]) => k.startsWith('permission_') && v !== 'off');
  return unlock || loosen || vault !== undefined || root !== undefined ? { action: SETTINGS_CHANGE, confirmed: true, unlock, loosen, vault, root } : null;
}

// Whether a settings change lifts the lock, given the current vault and root (null when the
// settings can't be read: then any --vault / --root counts). `cwd` resolves a relative --vault.
export function isUnlock(hit, current, { cwd = process.cwd(), home = os.homedir() } = {}) {
  if (hit.unlock) return true;
  if (!current) return hit.vault !== undefined || hit.root !== undefined;
  if (hit.vault !== undefined) {
    const v = hit.vault === '~' ? home : hit.vault.startsWith('~/') ? path.join(home, hit.vault.slice(2)) : hit.vault;
    if (path.resolve(cwd, v) !== path.resolve(current.vault)) return true;
  }
  return hit.root !== undefined && hit.root !== (current.root || 'Secretary');
}

// The hook's answer for a settings change. draftOnly: email_mode is draft_only now; null when
// the config can't be read.
export function decideSettings(hit, draftOnly, current = null, opts = {}) {
  const unlock = isUnlock(hit, draftOnly === null ? null : current, opts);
  if (unlock && draftOnly === true) {
    return {
      permissionDecision: 'deny',
      permissionDecisionReason: 'Secretary plugin blocked this: email is locked to drafts (email_mode is "draft_only"), and only the user can lift that lock. Claude may not change email_mode, the vault or the root folder while it is on. Leave it as it is; the user can change it on the dashboard\'s Settings page, in Secretary/Settings.md, or by running `sec init` in their own terminal.',
    };
  }
  // Settings unreadable: an unlock may be lifting a lock that can't be seen, so it asks too.
  if (hit.loosen || (unlock && draftOnly === null)) {
    return { permissionDecision: 'ask', permissionDecisionReason: 'Secretary plugin: this turns up what the secretary may do on your behalf (a permission_* or email_mode setting, or another vault). Approve only if you asked for exactly this change.' };
  }
  return null;
}

// Every gated sec command in a Bash command line.
export function classifyBash(command, depth = 0) {
  const found = [];
  if (depth > 4) return found;
  const cmds = shellCommands(command);
  for (const inner of cmds.nested) found.push(...classifyBash(inner, depth + 1));
  for (const words of cmds) {
    const r = secCommandOf(words);
    if (!r) continue;
    if (r.nested !== undefined) { found.push(...classifyBash(r.nested, depth + 1)); continue; }
    const c = classifySecArgs(r.args, { appended: r.appends });
    if (c) found.push(c);
  }
  return found;
}
