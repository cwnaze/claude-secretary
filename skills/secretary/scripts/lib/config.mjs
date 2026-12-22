// Locating and loading secretary settings.
// Pointer file (~/.claude-secretary.json, or $SECRETARY_CONFIG) holds only the
// vault path and root folder. Everything else lives in <vault>/<root>/Settings.md
// so the user can read and edit it in Obsidian.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readNoteText, buildNote } from './yaml.mjs';
import { localTz } from './tz.mjs';
import { isSecretKey, emailDraftOnly, DRAFT_ONLY_MESSAGE } from './email.mjs';
import { updatePointer } from './pointer.mjs';

export const ACTIONS = ['send_email', 'send_invites', 'contact_people', 'manage_calendar'];
export const LEVELS = ['off', 'ask', 'auto'];

export const DEFAULT_PUBLISH_COMMAND =
  'npx --yes wrangler r2 object put "{bucket}/{key}" --file "{file}" --content-type "text/calendar; charset=utf-8" --remote';

export function defaultSettings() {
  return {
    type: 'settings',
    name: '',
    timezone: localTz(),
    work_days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    work_start: '09:00',
    work_end: '17:00',
    hard_stop: '21:30',
    meeting_buffer_min: 10,
    default_meeting_min: 30,
    tone: 'concise, warm, professional',
    signature: '',
    vips: [],
    organize_by: 'folders',
    tag_prefix: 'secretary',
    calendar_backend: 'remote-ics',
    calendar_connector: 'claude_ai_Google_Calendar',
    connector_cache_minutes: 15,
    calendar_file: '',
    calendar_bucket: '',
    calendar_key: '',
    calendar_public_url: '',
    calendar_publish_command: DEFAULT_PUBLISH_COMMAND,
    calendar_feeds: [],
    calendar_apple: 'off',
    calendar_apple_names: [],
    all_day_is_busy: false,
    email_backend: 'connector',
    // normal: sending follows permission_send_email. draft_only: nothing can send email, ever.
    email_mode: 'normal',
    resend_from: '',
    email_inboxes: [],
    email_default_inbox: '',
    messaging_backend: 'none',
    permission_send_email: 'off',
    permission_send_invites: 'off',
    permission_contact_people: 'off',
    permission_manage_calendar: 'ask',
    currency: 'USD',
    // Bank sync through Plaid (#7). Credentials and tokens are never here: see plaid.mjs.
    plaid_category_map: [],
    plaid_skip_categories: ['TRANSFER_IN', 'TRANSFER_OUT', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'],
    plaid_include_refunds: true,
    plaid_include_credits: false,
    // #147: statement balances and due dates from Plaid Liabilities. Off by default: asking for it can add
    // the product to a linked bank, and Plaid bills for it.
    plaid_statements: false,
    // #148: budget categories, most important first, for covering an overage; empty = the built-in order.
    budget_priority: [],
    plaid_sync_days: 30,
    plaid_country_codes: ['US'],
    plaid_sync_on_briefing: true,
    keep_in_touch_days: 90,
    contacts_from_email: 'auto',
    my_emails: [],
    briefing_morning: '07:30',
    briefing_evening: '18:00',
    briefing_days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    briefing_allowed_tools: ['Bash(sec *)'],
    // Scheduled inbox triage (#66): every N hours in work hours on work_days (0: only with the briefs).
    triage_every_hours: 3,
    // Minute-by-minute day plan (#70), off by default: routines (wake, meals, wind down) around
    // calendar events. A routine is "<name> <min>[-<max>] [after wake|before bed|HH:MM-HH:MM]".
    day_planning: 'off',
    day_wake: '07:00',
    day_bed: '23:00',
    day_wake_weekend: '08:30',
    day_bed_weekend: '23:30',
    day_routines: ['Get going 20 after wake', 'Shower 15 after wake', 'Breakfast 20 06:30-10:00', 'Lunch 30-45 11:30-13:30', 'Dinner 45 17:30-19:30', 'Wind down 30 before bed'],
    day_travel_min: 15,
    time_tracking: true,
    time_group_by: 'summary',
    time_min_samples: 3,
    // Finish early, then "Start the next task now" (#73): keep the next block's end time, or keep
    // its length and move the blocks right after it up too.
    time_pull_next: 'keep_end',
    // Dashboard look (#11): one of four palettes, and light/dark or follow the system.
    ui_theme: 'bronze',
    ui_mode: 'system',
    dial_break_words: ['breakfast', 'brunch', 'lunch', 'dinner', 'supper', 'break', 'meal', 'snack'],
    // Talking to the secretary from the dashboard (#52): browser speech in and out, off by default.
    voice: 'off',
    voice_name: '',
    voice_rate: 1,
    voice_handsfree: false,
    // Reading aloud (1.2.0): browser speech, a local Kokoro server, or ElevenLabs. See lib/tts.mjs.
    tts_provider: 'browser',
    tts_kokoro_url: '',
    tts_kokoro_voice: '',
    tts_elevenlabs_voice_id: '',
    tts_elevenlabs_model: 'eleven_multilingual_v2',
    tts_read_briefings: false,
    tts_fallback: true,
    chat_max_turns: 25,
    // 24-hour news recap in the briefs (1.2.0): GDELT stories, balanced with AllSides ratings. See news.mjs.
    news: 'on',
    news_topics: ['us', 'world'],
    news_custom_topics: [],
    news_stories_per_topic: 4,
    // Student support (off unless the user says they're a student). See references/settings.md.
    study_support: 'off',
    school: '',
    term_name: '',
    term_start: '',
    term_end: '',
    study_plan_lead_days: 10,
    study_session_min: 90,
    study_max_sessions_per_day: 2,
    study_preferred_times: [],
    study_days: [],
    study_debrief: true,
    study_office_hours: 'avoid',
    study_scan_time: '06:30',
    exam_patterns: ['exam', 'midterm', 'final', 'quiz', 'test'],
    course_pattern: DEFAULT_COURSE_PATTERN,
    engram_home: '',
    // Letter grades: "LETTER=MIN %", highest first. A course note's own grade_scale overrides it.
    grade_scale: ['A=93', 'A-=90', 'B+=87', 'B=83', 'B-=80', 'C+=77', 'C=73', 'C-=70', 'D+=67', 'D=63', 'D-=60', 'F=0'],
  };
}

// Letters then digits, with an optional space or hyphen and suffix letter:
// CS101, COP3530, MATH 2210, BIO-110L. Override with course_pattern.
export const DEFAULT_COURSE_PATTERN = '\\b[A-Z]{2,4}[ -]?\\d{3,4}[A-Z]?\\b';

export const studyOn = (settings) => ['on', 'true', 'yes'].includes(String(settings.study_support ?? 'off').toLowerCase());

// Settings kept in the pointer file (~/.claude-secretary.json, mode 600, never synced)
// instead of Settings.md, which lives in the vault and syncs with it. Feed URLs often
// carry a private token (a secret Gist's path is the credential), so they stay on this
// computer. Each computer that shares a vault sets its own.
export const MACHINE_ONLY = ['calendar_feeds'];
// Secrets kept only in the pointer file and never put in the settings object, so
// `sec config`, briefings and the dashboard can't print them. Read with inboxKeyFor() / plaidCreds().
// Per-inbox Resend keys are resend_api_key_<inbox> (isSecretKey matches them all).
// dashboard_password_hash is a scrypt hash, not the passphrase, but it is treated like a secret.
export const MACHINE_SECRETS = ['resend_api_key', 'plaid_client_id', 'plaid_secret', 'elevenlabs_api_key', 'dashboard_password_hash'];
export { isSecretKey };
export const isMachineSecret = (k) => MACHINE_SECRETS.includes(k) || isSecretKey(k);
// Every key that lives only in the pointer file: the secrets plus plaid_env (which Plaid
// environment this computer's keys and linked banks belong to). One test for init, loadConfig
// and Settings.md rewrites, so Resend inbox keys and Plaid keys are handled the same way.
// The cloud hosting keys (lib/hosting.mjs) are per machine and must never be editable from the
// dashboard (it must not be able to unlock itself), so they live here too.
export const HOSTING_POINTER_KEYS = ['dashboard_auth', 'dashboard_public_url', 'dashboard_hosts', 'access_team', 'access_aud'];
export const POINTER_ONLY = [...MACHINE_SECRETS, 'plaid_env', ...HOSTING_POINTER_KEYS];
export const isPointerOnly = (k) => POINTER_ONLY.includes(k) || isSecretKey(k);

export function pointerPath() {
  return process.env.SECRETARY_CONFIG || path.join(os.homedir(), '.claude-secretary.json');
}

export function readPointer() {
  const p = pointerPath();
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) {
    throw new Error(`Could not parse ${p}: ${e.message}`);
  }
}

// Replaces the whole pointer, atomically and under the pointer lock (mode 600, also for an older,
// wider file). `obj` may be a function of the current pointer, for a read-modify-write.
export function writePointer(obj) {
  const p = pointerPath();
  updatePointer(p, typeof obj === 'function' ? obj : () => obj);
  return p;
}

export function expandHome(p) {
  if (!p) return p;
  return p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

export function settingsPath(ptr) {
  return path.join(expandHome(ptr.vault), ptr.root || 'Secretary', 'Settings.md');
}

export function loadConfig({ required = true } = {}) {
  const ptr = readPointer();
  if (!ptr || !ptr.vault) {
    if (!required) return null;
    const err = new Error(
      `No secretary config found at ${pointerPath()}.\n` +
      'Run the setup wizard: `npx claude-secretary init` (or `node <secretary skill>/scripts/sec.mjs init`).');
    err.code = 'NO_CONFIG';
    throw err;
  }
  const vault = path.resolve(expandHome(ptr.vault));
  const root = ptr.root || 'Secretary';
  const sp = settingsPath(ptr);
  let settings = defaultSettings();
  let settingsFound = false;
  let vaultData = {};
  if (fs.existsSync(sp)) {
    settingsFound = true;
    vaultData = stripNulls(readNoteText(fs.readFileSync(sp, 'utf8')).data);
    settings = { ...settings, ...vaultData };
  }
  // Machine-only keys come from the pointer. A Settings.md written before they moved
  // still works, but `sec check` flags it until `sec init` moves them out of the vault.
  const inVault = MACHINE_ONLY.filter((k) => vaultData[k] !== undefined && listOf(vaultData[k]).length);
  // Both lists count, so a feed added to Settings.md by hand (or by an older version on
  // another computer) isn't silently dropped once the pointer has the key.
  for (const k of MACHINE_ONLY) if (ptr[k] !== undefined) settings[k] = mergeLists(ptr[k], vaultData[k]);
  // A secret pasted into Settings.md by hand is never used or echoed; `sec check` flags it.
  const pointerOnly = Object.keys(settings).filter(isPointerOnly);
  const secretsInVault = pointerOnly.filter((k) => isMachineSecret(k) && settings[k] !== null && String(settings[k]).trim());
  for (const k of pointerOnly) delete settings[k];
  return { vault, root, rootDir: path.join(vault, root), settingsPath: sp, settingsFound, settings, pointer: ptr, pointerPath: pointerPath(), machineOnlyInVault: inVault, secretsInVault };
}

// Union of two list-ish values (arrays or comma strings), order kept, duplicates dropped.
export const mergeLists = (...vs) => [...new Set(vs.flatMap(listOf))];

const listOf = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);

function stripNulls(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

export function permission(settings, action) {
  if (!ACTIONS.includes(action)) throw new Error(`Unknown action "${action}". Known: ${ACTIONS.join(', ')}`);
  // Draft-only mode locks sending off, whatever permission_send_email says. Everything that
  // asks permission() (sec, the guard hook, the dashboard) then refuses a send.
  if (action === 'send_email' && emailDraftOnly(settings)) return 'off';
  const v = String(settings[`permission_${action}`] ?? 'off').toLowerCase();
  return LEVELS.includes(v) ? v : 'off'; // anything unrecognised fails closed
}
export { emailDraftOnly };

// The permission gate every gated write passes, from `sec` and the dashboard alike: off refuses,
// ask needs an explicit confirmation (`--confirmed`, or confirmed: true from the dashboard after
// the user pressed its confirm button), auto goes ahead. exitCode is what `sec` exits with.
export class GateError extends Error {
  constructor(exitCode, code, action, level, message) { super(message); this.exitCode = exitCode; this.code = code; this.action = action; this.level = level; }
}
// An action that always needs the user's explicit yes, whatever the permissions say (unlinking a
// bank, installing scheduled jobs). `sec` exits 4; the dashboard shows its confirm step.
export class ConfirmError extends Error {
  constructor(message) { super(message); this.exitCode = 4; this.code = 'needs_confirmation'; }
}
export function checkGate(settings, action, confirmed) {
  if (action === 'send_email' && emailDraftOnly(settings)) throw new GateError(3, 'draft_only', action, 'off', DRAFT_ONLY_MESSAGE);
  const level = permission(settings, action);
  if (level === 'off') throw new GateError(3, 'permission_off', action, level, `permission_${action} is "off", so this is not allowed. Change it in Settings if you want the secretary to do this.`);
  if (level === 'ask' && confirmed !== true) throw new GateError(4, 'needs_confirmation', action, level, `permission_${action} is "ask": confirm first.`);
  return level;
}

export const SETTINGS_BODY = `
# Secretary settings

Edit the properties above to change how your secretary behaves. Claude reads this
note at the start of every secretary task.

## Permissions (\`permission_*\`)
Each outbound action is one of:
- **off** — Claude never does it. It drafts instead and tells you where the draft is.
- **ask** — Claude shows you exactly what it will do and waits for an explicit yes.
- **auto** — Claude may do it without asking. Every action is still written to [[Log]].

| Property | Controls |
|---|---|
| permission_send_email | Sending email (replies, recaps, nudges) |
| permission_send_invites | Sending calendar invitations to other people |
| permission_contact_people | Messaging people on other channels (Slack, SMS, …) |
| permission_manage_calendar | Creating, moving or deleting events on your own calendar |

**email_mode: draft_only** locks email to drafts: nothing can send email, whatever
permission_send_email says (sec, connector tools, scheduled runs and the dashboard chat all
refuse). **normal** (the default) leaves sending to permission_send_email. Change it here, on the
dashboard's Settings page, or with \`sec init --set email_mode=...\` in your own terminal (Claude
can't lift the lock through \`sec\`).

## Organisation
- **organize_by: folders** — notes go in sub-folders (Follow-ups/, People/, …).
- **organize_by: tags** — notes sit flat in this folder and are grouped by tags
  like \`#${'secretary'}/followup\`. Every note also has a \`type\` property, so you can switch
  modes at any time without breaking anything.

## Contacts
- **contacts_from_email** — when Claude reads your email, people you've actually corresponded
  with become contacts. **auto**: add new people and refresh \`last_contact\` without asking.
  **suggest**: refresh existing contacts, but list new people and ask first. **off**: never.
  Newsletters, no-reply and shared inboxes (support@, billing@…) are always skipped.
- **my_emails** — your own addresses, so you never become your own contact.

## Calendar
- **calendar_backend: remote-ics** — Claude edits \`calendar_file\` and runs
  \`calendar_publish_command\` to upload it (default: Cloudflare R2 via wrangler).
  Placeholders: \`{file}\`, \`{bucket}\`, \`{key}\`.
- **calendar_backend: connector** — Claude uses a connected calendar tool (Google, Outlook).
  **calendar_connector** names it (default \`claude_ai_Google_Calendar\`). The dashboard and
  \`sec ics list\` show its events from a local copy, read again when it's older than
  **connector_cache_minutes** (default 15; 0 = only on Refresh) by a short read-only Claude run.
- **calendar_feeds** — extra read-only ICS URLs (e.g. Canvas, iCloud public calendar
  links) counted as busy time. Works on any computer. Not stored in this note: feed
  links often contain private keys, so they're kept in \`~/.claude-secretary.json\` on
  each computer (set them with \`sec init --set calendar_feeds=...\`).
- **calendar_apple: macos** — also read Apple Calendar (Calendar.app) directly on a Mac,
  limited to \`calendar_apple_names\` if set. Ignored with a warning on other computers.

## Email
- **email_backend: connector** — Claude uses a connected email tool (Gmail, Outlook).
- **email_backend: resend** — Claude sends from \`resend_from\` (an address on a domain
  verified in Resend) with \`sec email send\`, and reads mail Resend received for that
  domain with \`sec email list\`. Sending still follows \`permission_send_email\`. The API key
  is never stored in this note: set \`RESEND_API_KEY\` or run \`sec email key set\` on each
  computer (it is kept in \`~/.claude-secretary.json\`).
- **email_inboxes** — several inboxes instead of one, e.g. \`[personal, work]\`, each
  with \`inbox_<name>_provider\` (connector or resend), \`inbox_<name>_addresses\`, and
  \`inbox_<name>_from\` (resend) or \`inbox_<name>_server\` (connector, optional).
  Triage and briefings cover them all; replies go out from the inbox the email came to;
  new emails from \`email_default_inbox\`. A per-inbox Resend key is set on each
  computer with \`sec email key set --inbox <name>\`, never here.

## Bank sync (Plaid)
\`sec plaid link\` connects a bank or card through Plaid; \`sec plaid sync\` turns new
transactions into expense notes (\`source: plaid\`), updates pending ones in place and marks
ones the bank drops \`status: removed\`. Your Plaid keys and bank tokens stay on this computer
(\`sec plaid key set\`), never in this note.
- **plaid_category_map** — \`PLAID_CATEGORY=category\` pairs (e.g. \`FOOD_AND_DRINK_COFFEE=coffee\`)
  matching your \`limit_*\` budget categories. Detailed categories win over primary ones.
- **plaid_skip_categories** — Plaid categories never imported (transfers and card payments by default).
- **plaid_include_refunds** — import refunds to a credit card as negative expenses (default true).
- **plaid_include_credits** — also import other money coming in, like pay and deposits (default false).
- **budget_priority** — budget categories, most important first; an over-budget category is covered from the least important ones with room (default: essentials like rent, utilities, health and groceries first, extras like shopping and entertainment last).
- **plaid_statements** — read card statements (balance, minimum, due date) and loans from Plaid Liabilities (default false; Plaid may bill for the product).
- **plaid_sync_days** — how far back the first sync of a bank goes.
- **plaid_sync_on_briefing** — sync before each briefing when a bank is linked.

## Automatic briefings
\`briefing_morning\` (what to do today) and \`briefing_evening\` (recap and what's left)
are HH:MM times on \`briefing_days\`; leave one blank to skip it. They take effect when
you run \`sec schedule install\` (again after changing them), which sets up this computer's
scheduler (launchd on macOS, crontab on Linux). The same install adds inbox triage every
**triage_every_hours** in work hours (0: only with the briefs), a bank sync every 4 hours while a
bank is linked, and the study scan. Scheduled runs never ask questions and never send, invite or
message anyone: anything outbound is left as a draft. \`briefing_allowed_tools\` lists the tools
they may use; left at its default, your email and calendar connectors' read and draft tools are
used. Every job also works when you ask in Claude Code.

## Day planning (optional, off by default)
With **day_planning: on**, \`sec day plan\`, the briefing and the dashboard lay out the whole day
from waking up to bed, minute by minute: your calendar, travel around events with a place, your
routines, and free time. The calendar is the plan: routines and travel go on it as events and
flexible blocks (work, focus, the secretary's own) are moved or trimmed to make room, following
permission_manage_calendar (auto makes the changes, ask asks first, off only shows them).
Appointments with a place and events with other people stay put. New blocks are never booked over a routine.
- **day_wake / day_bed** — on working days; **day_wake_weekend / day_bed_weekend** on the others.
- **day_routines** — one per line, like "Lunch 30-45 11:30-13:30", "Shower 15 after wake" or
  "Wind down 30 before bed" (minutes, an optional longest length, and when). Lengths grow from
  the time log when a routine keeps running long.
- **day_travel_min** — kept free before and after events that have a location.

## Time tracking
With **time_tracking: true**, the dashboard shows Start and Finish on the block you're in, and
\`sec time start|finish\` log the same. Each day's times go in a Time log note. Claude compares
them with what was planned to size new blocks (\`sec time estimate\`); it never moves existing events.
- **time_group_by** — which blocks count as the same kind of task: **summary** (the title without
  numbers, so "Homework 4" and "Homework 5" match), **prefix** (the part before ":" or " - "),
  **code** (a course-style code like PHY2048), or **tag** (a #tag in the title).
- **time_min_samples** — finished blocks of a kind needed before estimates change anything.
- **time_pull_next** — when you finish a block early and choose "Start the next task now":
  **keep_end** (the next block starts now and ends when it was going to) or **keep_length**
  (it keeps its length, and the blocks right after it move up too).

## Dashboard
- **ui_theme** — the dashboard's palette: **bronze**, **midnight**, **aubergine** or **deepsea**.
- **ui_mode** — **system** (follow the computer's light or dark setting), **dark** or **light**.
- **dial_break_words** — words in a block's title that mark a meal or break (any language). Those
  blocks sit on the day dial's outer ring and read quietly in the agenda, apart from work.
- **voice** — **on** lets you talk to the secretary from the dashboard's chat (the browser's
  speech recognition and speech; Chrome sends audio to Google, Safari to Apple). Typing works
  either way. **voice_name** (blank: the system voice), **voice_rate** (0.8 to 1.4) and
  **voice_handsfree** (keep listening after each reply) tune it.
- **chat_max_turns** — steps the dashboard chat may take for one message (5 to 60). The chat
  can read and edit your notes and run most \`sec\` commands; calendar and study changes follow
  **permission_manage_calendar**.

## Reading aloud
Briefings (and, in the dashboard, anything with a Read aloud button) can be read to you.
- **tts_provider** — **browser** (the dashboard uses your browser's voices; free, nothing leaves
  the page), **kokoro** (the open-weight Kokoro model on your own computer; free) or
  **elevenlabs** (ElevenLabs' cloud voices: the text goes to ElevenLabs and uses your account's credits).
- **kokoro** reads with engram's voices when engram is running, else a Kokoro server
  (\`tts_kokoro_url\`; blank: one on port 8880 if it answers), else the secretary's own built-in
  Kokoro after a one-time download you start in the dashboard (Settings → Voice) or with
  \`sec speak setup\`. **tts_kokoro_voice**: blank or \`engram\` is engram's voice (af_heart
  elsewhere), or a voice such as \`af_bella\`, or a mix like \`af_bella(2)+af_sky\`.
- **tts_elevenlabs_voice_id** and **tts_elevenlabs_model** (default \`eleven_multilingual_v2\`).
  The API key is never stored in this note: set \`ELEVENLABS_API_KEY\` or run
  \`sec speak key set\` on each computer (it is kept in \`~/.claude-secretary.json\`).
- **voice_rate** above is the speaking speed for every provider (ElevenLabs allows 0.7 to 1.2).
- **tts_fallback** (default true) — if ElevenLabs fails (no key, out of quota, rate limited, down),
  Kokoro reads instead when one of its sources answers, and otherwise the browser's voice in the dashboard;
  a failed Kokoro falls back to the browser too. The fallback is written to [[Log]].
- **tts_read_briefings** — when you ask for a brief in Claude Code, also play it aloud
  (\`sec speak\`). Never in scheduled runs.

## Study (students only)
Off unless \`study_support: on\`. Then the secretary reads exams and assignments from your
calendar and feeds (any school's LMS calendar link works: Canvas, Blackboard, Moodle,
Brightspace…), keeps a note per course, exam and study plan, and books study blocks
\`study_plan_lead_days\` before each exam:
- **learn**: one \`study_session_min\` block per one or two units, spread over the first days.
- **reps**: 30-minute reviews 1, 3 and 6 days after each learn block (dropped first when time is tight).
- **exam**: a practice exam at the real exam's length, two or three days before.
- **debrief** (\`study_debrief\`): 30 minutes the day before.

At most \`study_max_sessions_per_day\` blocks a day across all courses, inside
\`study_preferred_times\` (e.g. \`19:00-22:00\`; otherwise work_start to hard_stop) on
\`study_days\` (blank means work_days). \`exam_patterns\` are the words that mark an event as an
exam or quiz; \`course_pattern\` is the regular expression for course codes in event titles.
- **study_office_hours** — office hours in course notes: **avoid** (keep them free unless nothing
  else fits that day), **busy** (never book over them) or **off** (ignore them).
- **study_scan_time** — HH:MM each day to look for new or moved exams (\`sec schedule install\`
  sets it up; blank turns it off).
- With time tracking on, Start/Finish on a study block marks the session done; a block that
  passes with no Start counts as missed. Sessions you mark by hand are never changed.
\`engram_home\` (optional): the engram study app, auto-detected when blank, \`off\` to ignore it.
\`grade_scale\` maps letters to minimum percentages (\`A=93\`, \`B+=87\`…); a course note can set its
own. Category weights, scores and the what-if calculator live on the course and exam notes.

Never put passwords, API keys or account numbers in this note.
`;

export function writeSettings(cfgPathOrPtr, settings) {
  const sp = typeof cfgPathOrPtr === 'string' ? cfgPathOrPtr : settingsPath(cfgPathOrPtr);
  fs.mkdirSync(path.dirname(sp), { recursive: true });
  fs.writeFileSync(sp, buildNote(settings, SETTINGS_BODY));
  return sp;
}
