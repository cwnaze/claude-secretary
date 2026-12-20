// Setup wizard: interactive in a terminal, or non-interactive with --set flags
// (used when Claude runs setup inside a chat, where stdin prompts are impossible).

import { validateHostingValues } from './hosting.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import {
  defaultSettings, readPointer, writePointer, pointerPath, settingsPath, writeSettings, loadConfig, MACHINE_ONLY, mergeLists,
  expandHome, ACTIONS, LEVELS, DEFAULT_PUBLISH_COMMAND, studyOn, isPointerOnly,
} from './config.mjs';
import { readNoteText, parseInlineList } from './yaml.mjs';
import { validateNewsSettings } from './news.mjs';
import { isValidTz } from './tz.mjs';
import { OFFICE_MODES } from './study.mjs';
import { ensureLayout, isFolderKey, folderSettingError } from './vault.mjs';
import { validateGradeScale } from './grades.mjs';
import { appleSupported, appleAccess, appleCalendars } from './apple.mjs';
import { unsafeValue } from './schedule.mjs';
import { validateUnattendedSettings, RETIRED_SETTINGS } from './unattended.mjs';
import { KEY_FIELD, resendKey, redactKey, validAddress, validKey } from './resend.mjs';
import { validateDayPlan } from './dayplan.mjs';
import { CRED_FIELDS, ENVS as PLAID_ENVS, plaidCreds, redactId, validClientId, validSecret, CATEGORY_ENTRY } from './plaid.mjs';
import { validateTtsSettings, validElevenKey, KEY_FIELD as ELEVEN_KEY_FIELD } from './tts.mjs';
import {
  isInboxKey, parseInboxKey, inboxKey, isSecretKey, inboxSecretField, inboxKeyFor, validateInboxes, usesInboxList, inboxes,
  INBOX_NAME, PROVIDERS, EMAIL_MODES,
} from './email.mjs';

export function obsidianConfigPaths() {
  const h = os.homedir();
  const xdg = process.env.XDG_CONFIG_HOME || path.join(h, '.config');
  return [
    path.join(h, 'Library', 'Application Support', 'obsidian', 'obsidian.json'),
    path.join(xdg, 'obsidian', 'obsidian.json'),
    path.join(h, '.var', 'app', 'md.obsidian.Obsidian', 'config', 'obsidian', 'obsidian.json'), // Flatpak
    process.env.APPDATA ? path.join(process.env.APPDATA, 'Obsidian', 'obsidian.json') : null,
    process.env.APPDATA ? path.join(process.env.APPDATA, 'obsidian', 'obsidian.json') : null,
  ].filter(Boolean);
}

// iCloud Drive locations. Obsidian's own iCloud container holds one vault per
// sub-folder; vaults kept elsewhere in iCloud Drive are found by their .obsidian folder.
// macOS: ~/Library/Mobile Documents. Windows (iCloud for Windows): ~/iCloudDrive.
export function icloudRoots() {
  const h = os.homedir();
  const mac = path.join(h, 'Library', 'Mobile Documents');
  const win = path.join(process.env.USERPROFILE || h, 'iCloudDrive');
  return {
    obsidian: [path.join(mac, 'iCloud~md~obsidian', 'Documents'), path.join(win, 'iCloud~md~obsidian')],
    drive: [path.join(mac, 'com~apple~CloudDocs'), win],
  };
}

function subdirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !d.name.includes('~'))
      .map((d) => path.join(dir, d.name));
  } catch { return []; }
}

const isVault = (dir) => fs.existsSync(path.join(dir, '.obsidian'));

export function discoverICloudVaults({ depth = 3, maxDirs = 2000 } = {}) {
  const { obsidian, drive } = icloudRoots();
  const out = [];
  for (const root of obsidian) out.push(...subdirs(root));
  let budget = maxDirs; // iCloud folders can be huge; never stall setup on a big tree
  const walk = (dir, d) => {
    for (const sub of subdirs(dir)) {
      if (--budget < 0) return;
      if (isVault(sub)) out.push(sub);
      else if (d > 1) walk(sub, d - 1);
    }
  };
  for (const root of drive) walk(root, depth);
  return [...new Set(out)];
}

export function isICloudPath(p) {
  const { obsidian, drive } = icloudRoots();
  return [...obsidian, ...drive].some((r) => p === r || p.startsWith(r + path.sep));
}

export function discoverVaults() {
  const out = [];
  for (const p of obsidianConfigPaths()) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      for (const v of Object.values(j.vaults || {})) if (v.path && fs.existsSync(v.path)) out.push(path.resolve(v.path));
    } catch { /* not present */ }
  }
  out.push(...discoverICloudVaults());
  return [...new Set(out)];
}

const pointerPathHint = () => pointerPath().replace(os.homedir(), '~');
// "a, b" or "[a, b]" (the --field style) → [a, b]
const list = (s) => (Array.isArray(s) ? s : parseInlineList(s ?? '') ?? String(s || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export function validateSettings(s) {
  const errs = [];
  if (!isValidTz(s.timezone)) errs.push(`timezone "${s.timezone}" is not a valid IANA zone`);
  for (const k of ['work_start', 'work_end', 'hard_stop']) if (!TIME.test(String(s[k]))) errs.push(`${k} must be HH:MM`);
  for (const d of list(s.work_days)) if (!DAYS.includes(d.toLowerCase())) errs.push(`work_days: "${d}" is not one of ${DAYS.join(', ')}`);
  for (const k of ['meeting_buffer_min', 'default_meeting_min', 'keep_in_touch_days']) {
    const n = Number(s[k]);
    if (!Number.isInteger(n) || n < 0 || (k === 'default_meeting_min' && n === 0)) errs.push(`${k} must be a whole number${k === 'default_meeting_min' ? ' above 0' : ', 0 or more'}`);
  }
  if (!['connector', 'resend', 'none'].includes(s.email_backend)) errs.push('email_backend must be connector, resend or none');
  if (!['connector', 'none'].includes(s.messaging_backend)) errs.push('messaging_backend must be connector or none');
  if (String(s.resend_from ?? '').trim() && !validAddress(s.resend_from)) errs.push('resend_from must be an email address, e.g. "Your Name <you@your-domain.com>"');
  if (s.email_backend === 'resend' && !usesInboxList(s) && !String(s.resend_from ?? '').trim()) errs.push('email_backend resend needs resend_from (the address to send from, on a domain verified in Resend)');
  errs.push(...validateInboxes(s));
  if (!['folders', 'tags'].includes(s.organize_by)) errs.push('organize_by must be folders or tags');
  if (!/^[A-Za-z0-9_\-/]+$/.test(String(s.tag_prefix))) errs.push('tag_prefix may only contain letters, numbers, _ - /');
  if (!['remote-ics', 'connector'].includes(s.calendar_backend)) errs.push('calendar_backend must be remote-ics or connector');
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(String(s.calendar_connector ?? 'claude_ai_Google_Calendar'))) errs.push('calendar_connector must be an MCP server name (letters, numbers, _ . -), e.g. claude_ai_Google_Calendar');
  const mt = Number(s.chat_max_turns ?? 25);
  if (!Number.isInteger(mt) || mt < 5 || mt > 60) errs.push('chat_max_turns must be a whole number from 5 to 60');
  const cm = Number(s.connector_cache_minutes ?? 15);
  if (!Number.isInteger(cm) || cm < 0 || cm > 1440) errs.push('connector_cache_minutes must be a whole number from 0 to 1440');
  if (!['off', 'suggest', 'auto'].includes(String(s.contacts_from_email))) errs.push('contacts_from_email must be off, suggest or auto');
  // not tied to this machine's OS: Settings.md may sync to a Mac and a PC; non-Macs warn at read time
  if (!['off', 'macos'].includes(s.calendar_apple)) errs.push('calendar_apple must be off or macos');
  for (const a of ACTIONS) if (!LEVELS.includes(String(s[`permission_${a}`]))) errs.push(`permission_${a} must be off, ask or auto`);
  if (!EMAIL_MODES.includes(String(s.email_mode ?? 'normal'))) errs.push(`email_mode must be ${EMAIL_MODES.join(' or ')}`);
  for (const k of ['briefing_morning', 'briefing_evening']) {
    const v = String(s[k] ?? '').trim();
    if (v && v !== 'off' && !TIME.test(v)) errs.push(`${k} must be HH:MM, or blank to turn it off`);
  }
  for (const d of list(s.briefing_days)) if (!DAYS.includes(d.toLowerCase())) errs.push(`briefing_days: "${d}" is not one of ${DAYS.join(', ')}`);
  for (const t of list(s.briefing_allowed_tools)) if (unsafeValue(t)) errs.push(`briefing_allowed_tools: "${t}" contains quotes or shell characters`);
  errs.push(...validateDayPlan({ ...s, day_routines: list(s.day_routines ?? []) }));
  if (!['summary', 'prefix', 'code', 'tag'].includes(String(s.time_group_by))) errs.push('time_group_by must be summary, prefix, code or tag');
  if (!['keep_end', 'keep_length'].includes(String(s.time_pull_next ?? 'keep_end'))) errs.push('time_pull_next must be keep_end or keep_length');
  { const n = Number(s.time_min_samples); if (!Number.isInteger(n) || n < 1 || n > 20) errs.push('time_min_samples must be a whole number from 1 to 20 (estimates use the last 20 sessions of a kind)'); }
  if (!UI_THEMES.includes(String(s.ui_theme ?? 'bronze'))) errs.push(`ui_theme must be ${UI_THEMES.join(', ')}`);
  if (!UI_MODES.includes(String(s.ui_mode ?? 'system'))) errs.push(`ui_mode must be ${UI_MODES.join(', ')}`);
  for (const [k, v] of Object.entries(s)) { const e = isFolderKey(k) && folderSettingError(k, v); if (e) errs.push(e); }
  errs.push(...validateStudySettings(s));
  errs.push(...validatePlaidSettings(s));
  errs.push(...validateUnattendedSettings(s));
  errs.push(...validateVoiceSettings(s));
  errs.push(...validateTtsSettings(s));
  errs.push(...validateNewsSettings(s));
  return errs;
}

// Dashboard voice chat (#52): read by the page, never by a shell.
export function validateVoiceSettings(s) {
  const errs = [];
  if (!['on', 'off'].includes(String(s.voice ?? 'off'))) errs.push('voice must be on or off');
  const name = String(s.voice_name ?? '');
  if (name.length > 100 || /[\u0000-\u001f\u007f]/.test(name)) errs.push('voice_name must be a voice name up to 100 characters (blank for the system voice)');
  const r = Number(s.voice_rate ?? 1);
  if (!Number.isFinite(r) || r < 0.8 || r > 1.4) errs.push('voice_rate must be a number from 0.8 to 1.4');
  const h = s.voice_handsfree ?? false;
  if (typeof h !== 'boolean' && !/^(true|false|yes|no)$/i.test(String(h))) errs.push('voice_handsfree must be true or false');
  return errs;
}


export function validatePlaidSettings(s) {
  const errs = [];
  for (const e of list(s.plaid_category_map)) if (!CATEGORY_ENTRY.test(e)) errs.push(`plaid_category_map: "${e}" must be PLAID_CATEGORY=category (e.g. FOOD_AND_DRINK_COFFEE=coffee; category lowercase)`);
  for (const c of list(s.plaid_skip_categories)) if (!/^[A-Z][A-Z0-9_]*$/.test(c)) errs.push(`plaid_skip_categories: "${c}" must be a Plaid category like TRANSFER_OUT`);
  for (const c of list(s.plaid_country_codes)) if (!/^[A-Z]{2}$/.test(c)) errs.push(`plaid_country_codes: "${c}" must be a two-letter country code like US`);
  if (!list(s.plaid_country_codes).length) errs.push('plaid_country_codes needs at least one country (e.g. US)');
  { const n = Number(s.plaid_sync_days); if (!Number.isInteger(n) || n < 1 || n > 730) errs.push('plaid_sync_days must be a whole number from 1 to 730'); }
  return errs;
}

// Machine-local Plaid values given to init (--set or prompts): checked here, never put in Settings.md.
export function validatePlaidCreds(sec) {
  const errs = [];
  if (sec[CRED_FIELDS.client_id] && !validClientId(sec[CRED_FIELDS.client_id])) errs.push('plaid_client_id must be the client_id from dashboard.plaid.com (letters and digits)');
  if (sec[CRED_FIELDS.secret] && !validSecret(sec[CRED_FIELDS.secret])) errs.push('plaid_secret must be a Plaid secret (letters and digits)');
  if (sec[CRED_FIELDS.env] && !PLAID_ENVS.includes(sec[CRED_FIELDS.env])) errs.push(`plaid_env must be ${PLAID_ENVS.join(' or ')}`);
  return errs;
}

export const UI_THEMES = ['bronze', 'midnight', 'aubergine', 'deepsea'];
export const UI_MODES = ['system', 'dark', 'light'];

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const WINDOW = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-4]):[0-5]\d$/;

export function validateStudySettings(s) {
  const errs = [];
  if (!['on', 'off', 'true', 'false', 'yes', 'no'].includes(String(s.study_support ?? 'off').toLowerCase())) errs.push('study_support must be on or off');
  for (const k of ['term_start', 'term_end']) {
    const v = String(s[k] ?? '').trim();
    if (v && !DATE.test(v)) errs.push(`${k} must be YYYY-MM-DD, or blank`);
  }
  if (DATE.test(String(s.term_start ?? '')) && DATE.test(String(s.term_end ?? '')) && String(s.term_end) < String(s.term_start)) errs.push('term_end is before term_start');
  const int = (k, lo, hi) => { const n = Number(s[k]); if (!Number.isInteger(n) || n < lo || n > hi) errs.push(`${k} must be a whole number from ${lo} to ${hi}`); };
  int('study_plan_lead_days', 1, 60);
  int('study_session_min', 15, 240);
  int('study_max_sessions_per_day', 1, 8);
  if (!OFFICE_MODES.includes(String(s.study_office_hours ?? 'avoid'))) errs.push(`study_office_hours must be one of ${OFFICE_MODES.join(', ')}`);
  { const v = String(s.study_scan_time ?? '').trim(); if (v && v !== 'off' && !TIME.test(v)) errs.push('study_scan_time must be HH:MM, or blank to turn it off'); }
  for (const w of list(s.study_preferred_times)) {
    const m = w.match(WINDOW);
    if (!m || w.slice(6) <= w.slice(0, 5)) errs.push(`study_preferred_times: "${w}" must be HH:MM-HH:MM with the end after the start`);
  }
  for (const d of list(s.study_days)) if (!DAYS.includes(d.toLowerCase())) errs.push(`study_days: "${d}" is not one of ${DAYS.join(', ')}`);
  if (!list(s.exam_patterns).length) errs.push('exam_patterns needs at least one word');
  try { new RegExp(String(s.course_pattern || '')); if (!String(s.course_pattern || '').trim()) errs.push('course_pattern is empty'); }
  catch (e) { errs.push(`course_pattern is not a valid regular expression: ${e.message}`); }
  if (s.grade_scale !== undefined) errs.push(...validateGradeScale(s.grade_scale));
  return errs;
}

function coerce(key, value, defaults) {
  if (isInboxKey(key)) return parseInboxKey(key).field === 'addresses' ? list(value) : String(value).trim();
  const d = defaults[key];
  if (Array.isArray(d)) return list(value);
  if (typeof d === 'number') { const n = Number(value); if (Number.isNaN(n)) throw new Error(`${key} must be a number`); return n; }
  if (typeof d === 'boolean') return /^(true|yes|1)$/i.test(String(value));
  return String(value);
}

export async function runWizard({ interactive = true, sets = {}, vault = null, root = null, log = console.log } = {}) {
  const defaults = defaultSettings();
  const prevPtr = readPointer();
  const readSettingsAt = (ptr) => (
    ptr?.vault && fs.existsSync(settingsPath(ptr))
      ? readNoteText(fs.readFileSync(settingsPath(ptr), 'utf8')).data
      : null
  );
  // Starts as bare defaults; the target's existing settings are merged in at
  // the end of step 1, once the vault/root are actually known. Nothing reads
  // `s` before then (step 2 is the first use).
  const s = { ...defaults };
  const secrets = {}; // machine-local values (Resend key, Plaid keys and env): pointer file only, never Settings.md
  let rl = null;
  const ask = async (q, def = '') => {
    if (!interactive) return def;
    const a = (await rl.question(`${q}${def !== '' ? ` [${def}]` : ''}: `)).trim();
    return a === '' ? def : a;
  };
  const choose = async (q, options, def) => {
    if (!interactive) return def;
    while (true) {
      const a = await ask(`${q} (${options.join('/')})`, def);
      if (options.includes(a)) return a;
      log(`  Please answer one of: ${options.join(', ')}`);
    }
  };

  if (interactive) {
    rl = readline.createInterface({ input: stdin, output: stdout });
    log('\nClaude Secretary setup\n======================\nPress Enter to accept the value in [brackets].\n');
  }
  try {
    // 1. Vault
    let vaultPath = vault || prevPtr?.vault || '';
    if (interactive && !vault) {
      const found = discoverVaults();
      if (found.length) {
        log('Obsidian vaults found:');
        found.forEach((v, i) => log(`  ${i + 1}. ${v}${isICloudPath(v) ? '  (iCloud)' : ''}`));
        const a = await ask('Pick a number or type a path', vaultPath || '1');
        vaultPath = /^\d+$/.test(a) && found[+a - 1] ? found[+a - 1] : a;
      } else {
        vaultPath = await ask('Path to your Obsidian vault', vaultPath || path.join(os.homedir(), 'Obsidian'));
      }
    }
    if (!vaultPath) throw new Error('A vault path is required. Pass --vault PATH, run `npx claude-secretary config` in an interactive terminal, or run /secretary:setup inside Claude Code.');
    vaultPath = path.resolve(expandHome(vaultPath));
    if (!fs.existsSync(vaultPath)) {
      const mk = interactive ? await choose(`${vaultPath} does not exist. Create it?`, ['y', 'n'], 'y') : 'y';
      if (mk !== 'y') throw new Error('Vault folder does not exist');
      fs.mkdirSync(vaultPath, { recursive: true });
    }
    const rootFolder = root || (interactive ? await ask('Folder inside the vault for secretary notes', prevPtr?.root || 'Secretary') : (prevPtr?.root || 'Secretary'));

    // Load any settings already at the target. This has to happen HERE, not at
    // function entry: interactively the vault and root come from the prompts
    // above, so at entry they are still null and `target` would be the old
    // pointer. Reading the old pointer meant repointing at a location that
    // already had its own Settings.md never loaded it — the wizard prefilled
    // every prompt with the old values and wrote them over the real config.
    // Fall back to the old pointer when the target has none, so moving a vault
    // still carries settings across.
    const prev = readSettingsAt({ vault: vaultPath, root: rootFolder })
      ?? readSettingsAt(prevPtr) ?? {};
    Object.assign(s, Object.fromEntries(Object.entries(prev).filter(([, v]) => v !== null)));
    // Machine-only settings (feed URLs) live in this computer's pointer file, not the vault.
    // Merge in any copy still in Settings.md so moving it out never loses a URL.
    for (const k of MACHINE_ONLY) if (prevPtr?.[k] !== undefined) s[k] = mergeLists(prevPtr[k], prev[k]);

    // 2. Organisation
    s.organize_by = await choose('Organise notes by', ['folders', 'tags'], s.organize_by);
    s.tag_prefix = await ask('Tag prefix (notes get tags like <prefix>/followup)', s.tag_prefix);

    // 3. Profile
    if (interactive) log('\n-- About you --');
    s.name = await ask('Your name', s.name);
    s.timezone = await ask('Time zone (IANA, e.g. America/New_York)', s.timezone);
    s.work_days = list(await ask('Working days', s.work_days.join(',')));
    s.work_start = await ask('Work day starts (HH:MM)', s.work_start);
    s.work_end = await ask('Work day ends (HH:MM)', s.work_end);
    s.hard_stop = await ask('Hard stop — never schedule after (HH:MM)', s.hard_stop);
    s.tone = await ask('Writing tone for drafts', s.tone);
    s.vips = list(await ask('VIPs whose messages always come first (names/emails, comma-separated)', s.vips.join(', ')));

    // 4. Calendar
    if (interactive) log('\n-- Calendar --\n  remote-ics: Claude edits a local .ics and uploads it (e.g. to Cloudflare R2) for subscriptions like Apple Calendar\n  connector:  Claude uses a connected calendar tool (Google Calendar, Outlook)');
    s.calendar_backend = await choose('Calendar backend', ['remote-ics', 'connector'], s.calendar_backend);
    if (s.calendar_backend === 'remote-ics') {
      s.calendar_file = await ask('Local master .ics file', s.calendar_file || path.join(vaultPath, rootFolder, 'calendar.ics'));
      s.calendar_public_url = await ask('Public URL you subscribe to (optional, used to download/verify)', s.calendar_public_url);
      s.calendar_bucket = await ask('R2 bucket name', s.calendar_bucket);
      s.calendar_key = await ask('Object key in the bucket (e.g. calendar.ics)', s.calendar_key || path.basename(s.calendar_file));
      const custom = await choose('Upload with the default wrangler command?', ['y', 'n'], s.calendar_publish_command === DEFAULT_PUBLISH_COMMAND ? 'y' : 'n');
      if (custom === 'n') s.calendar_publish_command = await ask('Upload command ({file}, {bucket}, {key} are filled in)', s.calendar_publish_command);
      else s.calendar_publish_command = DEFAULT_PUBLISH_COMMAND;
    }
    if (appleSupported()) {
      if (interactive) log('\n  Apple Calendar: on this Mac the secretary can read Calendar.app directly (every account in it) as busy time.');
      s.calendar_apple = await choose('Read Apple Calendar?', ['macos', 'off'], s.calendar_apple);
      if (s.calendar_apple === 'macos' && interactive) {
        let cals = [];
        try { if (appleAccess({ request: true }) === 'granted') cals = appleCalendars(); } catch (e) { log(`  ${e.message}`); }
        if (cals.length) log(`  Calendars: ${cals.map((c) => c.title).join(', ')}`);
        s.calendar_apple_names = list(await ask('Only these calendars (comma-separated, blank = all)', s.calendar_apple_names.join(', ')));
      }
    } else if (interactive) {
      log('\n  Apple / iCloud calendars: on icloud.com/calendar, share a calendar as "Public Calendar" and paste\n  its webcal:// link below. Anyone with the link can read that calendar.');
    }
    s.calendar_feeds = list(await ask('Extra read-only calendar feeds counted as busy (URLs, comma-separated, optional)', s.calendar_feeds.join(', ')));

    // 5. Email / messaging
    if (interactive) log('\n-- Email & messaging --\n  connector: a connected email tool inside Claude (Gmail, Outlook; see the README)\n  resend:    send and receive through Resend (resend.com) with your own domain');
    if (interactive) log('  Several inboxes (e.g. a Gmail account through the connector plus a work domain through Resend)?\n  Name them, comma-separated (lowercase, e.g. personal, work). Blank keeps what you have.');
    // Non-interactive runs (--set) leave the inboxes as they are; the --set values apply below.
    let names = interactive ? list(await ask('Inbox names ("none" for a single inbox)', list(s.email_inboxes).join(', '))) : [];
    if (names.length === 1 && names[0].toLowerCase() === 'none') names = [];
    if (names.length) {
      // Moving from the single email_backend: the first inbox starts from its values, nothing is lost
      // (email_backend and resend_from stay in Settings.md until removed by hand).
      const legacy = !usesInboxList(s) ? inboxes(s)[0] : null;
      s.email_inboxes = names;
      for (const [n, name] of names.entries()) {
        if (!INBOX_NAME.test(name)) { log(`  "${name}" is not a valid inbox name; fix it with --set email_inboxes=...`); continue; }
        const k = (f) => inboxKey(name, f);
        if (n === 0 && legacy && s[k('provider')] === undefined) {
          s[k('provider')] = legacy.provider === 'none' ? 'connector' : legacy.provider;
          if (legacy.from) s[k('from')] = legacy.from;
        }
        log(`\n  Inbox "${name}"`);
        s[k('provider')] = await choose('    Provider', PROVIDERS, s[k('provider')] || 'connector');
        s[k('addresses')] = list(await ask('    Its address(es), comma-separated', list(s[k('addresses')]).join(', ')));
        if (s[k('provider')] === 'connector') {
          s[k('server')] = await ask('    Connector (MCP server name, optional, e.g. claude_ai_Gmail)', s[k('server')] || '');
        } else {
          s[k('from')] = await ask('    Send from (an address on a domain verified in Resend)', s[k('from')] || '');
          const cur = inboxKeyFor(prevPtr, { name }, {});
          log(`    API key: kept in ${pointerPathHint()} on this computer only. RESEND_API_KEY_${name.toUpperCase()} overrides it;\n    without one the shared RESEND_API_KEY / resend_api_key is used.${cur.key ? ` Current: ${redactKey(cur.key)} (${cur.source})` : ''}`);
          const key = await ask('    Resend API key for this inbox (Enter keeps the current / shared one)', '');
          if (key) secrets[inboxSecretField(name)] = key;
        }
      }
      s.email_default_inbox = await choose('  Default inbox for new emails', names, names.includes(s.email_default_inbox) ? s.email_default_inbox : names[0]);
    } else if (interactive || !usesInboxList(s)) {
      s.email_backend = await choose('Email', ['connector', 'resend', 'none'], s.email_backend);
      if (interactive) s.email_inboxes = [];
    }
    if (!usesInboxList(s) && s.email_backend === 'resend') {
      s.resend_from = await ask('Send from (an address on a domain verified in Resend, e.g. Your Name <you@your-domain.com>)', s.resend_from);
      const cur = resendKey(prevPtr, {});
      if (interactive) log(`  API key: kept in ${pointerPathHint()} on this computer only, never in the vault.\n  RESEND_API_KEY in the environment overrides it.${cur.key ? ` Current: ${redactKey(cur.key)}` : ''}`);
      const k = await ask(cur.key ? 'Resend API key (Enter keeps the current one)' : 'Resend API key (re_..., Enter to set it later)', '');
      if (k) secrets[KEY_FIELD] = k;
    }
    s.messaging_backend = await choose('Messaging (Slack etc.)', ['connector', 'none'], s.messaging_backend);

    // 6. Permissions
    if (interactive) log('\n-- Permissions --\n  off = never, only drafts   ask = show it and wait for your yes   auto = just do it (logged)');
    for (const a of ACTIONS) s[`permission_${a}`] = await choose(`  ${a}`, LEVELS, s[`permission_${a}`]);
    if (interactive) log('  Email mode: normal = sending follows send_email above   draft_only = never send email, drafts only (locks send_email off)');
    s.email_mode = await choose('  email_mode', EMAIL_MODES, String(s.email_mode ?? 'normal'));

    s.currency = await ask('Currency for expenses', s.currency);

    // Bank sync (optional). Keys go in the pointer file on this computer only.
    if (interactive) {
      const cur = plaidCreds(prevPtr, {});
      log(`\n-- Bank sync (optional) --\n  Import card and bank transactions as expenses through Plaid (plaid.com). You need your own\n  Plaid keys from dashboard.plaid.com → Developers → Keys. Kept in ${pointerPathHint()} on this computer only.${cur.clientId ? ` Current: ${redactId(cur.clientId)} (${cur.env})` : ''}`);
      const want = await choose('Set up bank sync now?', ['y', 'n'], 'n');
      if (want === 'y') {
        secrets[CRED_FIELDS.env] = await choose('Plaid environment', PLAID_ENVS, cur.env || 'sandbox');
        const id = await ask(cur.clientId ? 'Plaid client_id (Enter keeps the current one)' : 'Plaid client_id', '');
        if (id) secrets[CRED_FIELDS.client_id] = id;
        const sec = await ask(cur.secret ? 'Plaid secret for that environment (Enter keeps the current one)' : 'Plaid secret for that environment', '');
        if (sec) secrets[CRED_FIELDS.secret] = sec;
        log('  Then connect a bank with: sec plaid link');
      }
    }

    // 7. Automatic briefings (installed separately with `sec schedule install`)
    if (interactive) log('\n-- Automatic briefings --\n  A morning brief (what to do today) and an evening recap (what got done, what is left).\n  Type "off" to skip one.');
    s.briefing_morning = await ask('Morning brief at (HH:MM)', s.briefing_morning || 'off');
    s.briefing_evening = await ask('Evening recap at (HH:MM)', s.briefing_evening || 'off');
    s.briefing_days = list(await ask('On which days', s.briefing_days.join(',')));

    if (interactive) s.triage_every_hours = Number(await ask('Triage the inbox every how many hours in work hours (0 = only with the briefs)', String(s.triage_every_hours ?? 3)));
    if (interactive) log('  Run `sec schedule install` after setup to have these run on their own.');

    // 8. Student support (off unless they are a student)
    if (interactive) log('\n-- Study --\n  For students: exams and assignments from your calendar and school feeds, study plans booked\n  before each exam, and a Study tab on the dashboard.');
    const student = await choose('Are you a student?', ['y', 'n'], studyOn(s) ? 'y' : 'n');
    s.study_support = student === 'y' ? 'on' : (interactive ? 'off' : s.study_support);
    if (interactive && student === 'y') {
      s.school = await ask('School (optional)', s.school);
      s.term_name = await ask('Term name (e.g. Fall 2026, optional)', s.term_name);
      s.term_start = await ask('Term starts (YYYY-MM-DD)', s.term_start);
      s.term_end = await ask('Term ends (YYYY-MM-DD)', s.term_end);
      log('  Your school calendar (Canvas, Blackboard, Moodle, Brightspace…) can export a calendar link (.ics).\n  Add it to the calendar feeds above so exams and due dates are found.');
      s.study_plan_lead_days = Number(await ask('Start a study plan how many days before each exam', String(s.study_plan_lead_days)));
      s.study_preferred_times = list(await ask('Preferred study times (e.g. 19:00-22:00, blank = your work hours)', s.study_preferred_times.join(', ')));
      s.course_pattern = await ask('Course code pattern (regular expression)', s.course_pattern);
    }

    // apply --set overrides last
    for (const [k, v] of Object.entries(sets)) {
      if (isPointerOnly(k)) { secrets[k] = String(v).trim(); continue; } // machine-local (API keys, Plaid keys), never Settings.md
      if (RETIRED_SETTINGS.includes(k)) continue; // the Claude Duet settings, removed in 1.2.0: ignored
      if (!(k in defaults) && !isFolderKey(k) && !isInboxKey(k)) throw new Error(`Unknown setting "${k}"`);
      s[k] = coerce(k, v, defaults);
    }
    for (const k of ['work_days', 'vips', 'calendar_feeds', 'calendar_apple_names']) s[k] = list(s[k]);
    for (const k of ['work_days', 'vips', 'calendar_feeds', 'briefing_days', 'briefing_allowed_tools', 'study_preferred_times', 'study_days', 'exam_patterns', 'day_routines', 'grade_scale', 'email_inboxes', 'plaid_category_map', 'plaid_skip_categories', 'plaid_country_codes', 'dial_break_words']) s[k] = list(s[k]);
    s.plaid_country_codes = s.plaid_country_codes.map((c) => c.toUpperCase());
    for (const k of Object.keys(s)) if (isInboxKey(k) && parseInboxKey(k).field === 'addresses') s[k] = list(s[k]);
    for (const k of ['briefing_morning', 'briefing_evening', 'study_scan_time']) if (String(s[k]).trim() === 'off') s[k] = '';
    s.tags = [`${s.tag_prefix}/settings`];
    const errs = validateSettings(s);
    for (const [k, v] of Object.entries(secrets)) {
      if (!isSecretKey(k)) continue; // Resend keys here; Plaid values are checked by validatePlaidCreds
      if (v && !validKey(v)) errs.push(`${k} must look like a Resend API key (re_...)`);
      const name = k.slice(KEY_FIELD.length + 1);
      if (k !== KEY_FIELD && !list(s.email_inboxes).includes(name)) errs.push(`${k}: there is no inbox "${name}" in email_inboxes`);
    }
    errs.push(...validatePlaidCreds(secrets));
    if (secrets[ELEVEN_KEY_FIELD] && !validElevenKey(secrets[ELEVEN_KEY_FIELD])) errs.push(`${ELEVEN_KEY_FIELD} does not look like an ElevenLabs API key`);
    errs.push(...validateHostingValues(secrets));
    if (errs.length) throw new Error(`Invalid settings:\n  - ${errs.join('\n  - ')}`);

    // Everything else already in the pointer (API keys, Plaid keys, keys written by other commands) is
    // kept first; then the values given this run apply on top ('' removes one). Merged with the
    // pointer as it is when written, not as it was when the wizard started.
    let ptr;
    writePointer((cur) => {
      ptr = { vault: vaultPath, root: rootFolder, ...Object.fromEntries(MACHINE_ONLY.map((k) => [k, s[k]])) };
      for (const [k, v] of Object.entries(cur)) if (!(k in ptr) && v !== undefined && v !== null && v !== '') ptr[k] = v;
      for (const [k, v] of Object.entries(secrets)) { if (v) ptr[k] = v; else delete ptr[k]; }
      return ptr;
    });
    const { type, tags, ...rest } = s;
    for (const k of MACHINE_ONLY) delete rest[k]; // rewriting Settings.md also drops any copy left there
    for (const k of Object.keys(rest)) if (isPointerOnly(k)) delete rest[k]; // and any API key or Plaid secret pasted into it by hand
    const sp = writeSettings(ptr, { type: 'settings', tags, ...rest });
    const cfg = loadConfig();
    ensureLayout(cfg);
    return { pointer: ptr, settingsPath: sp, settings: cfg.settings };
  } finally {
    rl?.close();
  }
}
