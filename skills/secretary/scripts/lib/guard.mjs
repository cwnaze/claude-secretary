// Classifies MCP tool calls into the secretary's gated actions and decides
// what a PreToolUse hook should answer. Pure functions; no I/O.

const MAIL_SERVER = /gmail|outlook|e-?mail|mail|imap|smtp|resend|sendgrid|postmark|mailgun|m365|microsoft[-_ ]?365|office[-_ ]?365|fastmail|proton/;
const CAL_SERVER = /calendar|gcal|cal\.com|calendly|outlook|m365|microsoft[-_ ]?365|office[-_ ]?365|fastmail|ical|caldav/;
const MSG_SERVER = /slack|discord|teams|telegram|whatsapp|signal|sms|twilio|imessage|messages|messenger|chat|mattermost|zulip|matrix|linkedin/;

const READ_ONLY = /(^|_)(get|list|search|find|read|fetch|query|lookup|view|show|describe|count|download|export)(_|$)/;
const DRAFT = /draft/;
const SEND = /(^|_)(send|reply|forward|respond|post|publish|dm|message|chat_?post|write_?message|broadcast)(_|$)|sendmessage|postmessage/;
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

// level: 'off' | 'ask' | 'auto' | null (config unreadable)
export function decide(action, level) {
  if (!action) return null;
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
    permissionDecisionReason: `Secretary plugin blocked this: Claude is not allowed to ${LABEL[action]} on your behalf (${why}). Draft it instead and tell the user where the draft is; do not retry with another tool. To change this, edit permission_${action} in Secretary/Settings.md or run /secretary:setup.`,
  };
}

// ---------- Bash: the secretary's own `sec` commands ----------
// Skills pre-allow Bash(sec *), so without this the only gate on `sec email send` and
// `sec ics` writes is sec's own exit code, and a model can add --confirmed by itself.
// This finds those commands in a Bash command line (leading VAR=x assignments,
// `node …/sec.mjs`, && / || / ; / | chains, subshells, `sh -c "…"`), ignoring quoted text
// and heredoc bodies so a note that merely mentions a command isn't caught.
// Read commands and --dry-run / --help are never classified.

// Splits a command line into simple commands (arrays of words). Quotes are honoured;
// heredoc bodies are dropped. Best effort, never throws on odd input.
export function shellCommands(src) {
  const text = String(src ?? '');
  const cmds = []; cmds.nested = []; let words = []; let w = null; const heredocs = [];
  const endWord = () => { if (w !== null) { words.push(w); w = null; } };
  const endCmd = () => { endWord(); if (words.length) cmds.push(words); words = []; };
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
      let j = i + 1; let s = '';
      while (j < text.length && text[j] !== '"') { if (text[j] === '\\' && j + 1 < text.length) { s += text[j + 1]; j += 2; } else s += text[j++]; }
      // command substitution still runs inside double quotes
      for (const m of s.matchAll(/\$\(([^)]*)\)?|`([^`]*)`?/g)) cmds.nested.push(m[1] ?? m[2] ?? '');
      w = (w ?? '') + s; i = j; continue;
    }
    if (c === '\\' && i + 1 < text.length) { w = (w ?? '') + text[i + 1]; i++; continue; }
    if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      const m = text.slice(i).match(/^<<(-?)\s*(['"]?)([A-Za-z0-9_]+)\2/);
      if (m) { endWord(); heredocs.push({ tag: m[3], strip: m[1] === '-' }); i += m[0].length - 1; continue; }
    }
    if (/[;&|()`]/.test(c) || (c === '$' && text[i + 1] === '(')) { endCmd(); if (c === '$') i++; continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    w = (w ?? '') + c;
  }
  endCmd();
  return cmds;
}

const WRAPPERS = new Set(['env', 'command', 'exec', 'time', 'nohup', 'nice', 'builtin']);
const base = (p) => String(p).split(/[\\/]/).pop();

// sec's arguments if this simple command runs sec, else null.
function secArgs(words, depth) {
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || WRAPPERS.has(words[i]) || (words[i].startsWith('-') && i > 0 && WRAPPERS.has(words[i - 1])))) i++;
  const prog = words[i];
  if (prog === undefined) return null;
  const b = base(prog);
  if (['sh', 'bash', 'zsh', 'dash'].includes(b)) {
    const k = words.indexOf('-c', i + 1);
    return k !== -1 && words[k + 1] !== undefined && depth < 3 ? { nested: words[k + 1] } : null;
  }
  if (b === 'sec' || b === 'sec.mjs') return words.slice(i + 1);
  if (b === 'node' || b === 'node.exe') {
    let j = i + 1;
    while (j < words.length && words[j].startsWith('-')) j++;
    return words[j] !== undefined && base(words[j]) === 'sec.mjs' ? words.slice(j + 1) : null;
  }
  return null;
}

// A sec invocation → { action, confirmed } or null. `confirmed` says whether sec would act
// under "ask" (it refuses with exit 4 otherwise, so the hook needn't prompt for those).
export function classifySecArgs(args) {
  const pos = []; const flags = new Set();
  for (const a of args) if (a.startsWith('--')) flags.add(a.slice(2).split('=')[0]); else pos.push(a);
  if (flags.has('help') || flags.has('dry-run')) return null;
  const [cmd, sub] = pos;
  if (cmd === 'email' && sub === 'send') return { action: 'send_email', confirmed: flags.has('confirmed') };
  if (cmd === 'ics' && ['add', 'update', 'delete'].includes(sub)) return { action: 'manage_calendar', confirmed: flags.has('confirmed') };
  if (cmd === 'ics' && sub === 'publish') return { action: 'manage_calendar', confirmed: true }; // sec only refuses publish when off
  return null;
}

// Every gated sec command in a Bash command line.
export function classifyBash(command, depth = 0) {
  const found = [];
  const cmds = shellCommands(command);
  if (depth < 3) for (const inner of cmds.nested) found.push(...classifyBash(inner, depth + 1));
  for (const words of cmds) {
    const r = secArgs(words, depth);
    if (!r) continue;
    if (r.nested !== undefined) { found.push(...classifyBash(r.nested, depth + 1)); continue; }
    const c = classifySecArgs(r);
    if (c) found.push(c);
  }
  return found;
}
