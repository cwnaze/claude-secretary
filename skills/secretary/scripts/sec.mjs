#!/usr/bin/env node
// claude-secretary helper CLI. Zero dependencies; Node 18+.
// Run `node sec.mjs help` for usage.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig, permission, ACTIONS, pointerPath, writePointer } from './lib/config.mjs';
import { createNote, setFields, appendToNote, findNotes, logAction, ensureLayout, TYPES, isFolderKey, folderSettingError, folderOverrides } from './lib/vault.mjs';
import { parseWhen, todayIn, addDays, daysBetween, formatLocal } from './lib/tz.mjs';
import { parseCalendar, addEvent, rewriteEvent, patchEventLines, newUid, freeSlots } from './lib/ics.mjs';
import { readMain, writeMain, backup, collectEvents, appleEnabled, publish, pull, redact } from './lib/calendar.mjs';
import { runWizard, discoverVaults, isICloudPath } from './lib/wizard.mjs';
import { parseInlineList } from './lib/yaml.mjs';
import { upsertPeople } from './lib/people.mjs';
import { appleSupported, appleAccess, appleCalendars } from './lib/apple.mjs';
import { createServer, listen, DEFAULT_PORT } from './lib/server.mjs';
import { fmtEvents, followupsDue, peopleDue, invoicesDue, expenseSummary, dayRecap } from './lib/views.mjs';
import { API_BACKENDS, inboxes, pickInbox, isApiInbox, describeInbox, defaultInbox, inboxSecretField, allKeys, addressedTo, usesInboxList } from './lib/email.mjs';
import { parseArgs } from './lib/args.mjs';
import { buildSendPayload, summarizeReceived, readableReceived, scrub, validKey, redactKey, KEY_FIELD } from './lib/resend.mjs';
import { recordTime, timeStatus, timeStats, timeEstimate, findBlock, plannedMin } from './lib/timelog.mjs';
import { installSchedule, removeSchedule, installedJobs, scheduledJobs, scheduler, findClaude, findSec } from './lib/schedule.mjs';
import { studyOn } from './lib/config.mjs';
import { duetSetup, duetStatus, pluginState, DUET_ACTION, JOBS as DUET_JOBS } from './lib/duet.mjs';
import { plaidStatus, plaidCreds, clientFor, readStore, writeStore, storePath, userId, publicItem, findItems, syncAll, completeLink, plaidSummary, scrub as plaidScrub, validClientId, validSecret, validEnv, redactId, safeMask, maskDigits, daysRequested, ENVS as PLAID_ENVS, CRED_FIELDS } from './lib/plaid.mjs';
import { createLinkServer } from './lib/plaid-link.mjs';
import { allStandings, standingFor, whatIf, recordGrade } from './lib/grades.mjs';
import { detectEngram, engramOverview, resolveEngramPlan, mapSessions, sessionLink, withLink } from './lib/engram.mjs';
import { requireStudy, parseCourse, scan, syncCourses, listCourses, proposePlan, syncPlans, planReschedule, findSession, findAssessment, effectiveStatus, studyData, briefingBlock } from './lib/study.mjs';

const HELP = `claude-secretary — helper for the secretary skills

Setup
  init [--vault PATH] [--root Secretary] [--set key=value ...] [--non-interactive]
  config                         Print resolved settings (JSON)
  check                          Health check: vault, settings, calendar, feeds, Apple Calendar, uploader
  vaults                         Obsidian vaults on this machine, including iCloud Drive
  apple status|access|calendars  Apple Calendar on macOS: access state, ask for access, list calendars
  can <action>                   Permission level: off | ask | auto  (exit 0 allowed, 3 off)
                                 actions: ${ACTIONS.join(', ')}
Vault notes
  note new --type T --title X [--field k=v ...] [--tag t ...] [--body TEXT | --body-file F | --stdin] [--attach FILE]
  note set <path> k=v [k=v ...]
  note append <path> (--text TEXT | --stdin)
  find [--type T] [--where k=v ...]        types: ${TYPES.join(', ')}
  log --action A [--target T] [--summary S] [--status S]
Views
  followups due [--days 0]
  people due [--days 14]
  people upsert --email E [--name N] [--date YYYY-MM-DD] [--org O] [--role R] [--bio TEXT] [--dry-run] [--confirmed]
                --stdin  reads a JSON array of {email, name, date, org, role, bio} instead
  invoices due [--days 7]
  expenses summary [--month YYYY-MM]
  briefing-data [--date YYYY-MM-DD|tomorrow] [--days 1] [--recap]
                                 --recap adds what got done that day (log, completed follow-ups, new notes)
Time tracking (time_tracking / time_group_by / time_min_samples in Settings)
  time start "<task>" [--event UID] [--planned MIN] [--kind K] [--at T]
                                 Log a start; --event fills the task and planned length from today's calendar
  time finish ["<task>"] [--event UID] [--at T]   Log a finish (no task: the only/latest open one)
  time status                     Open starts and today's finished blocks
  time stats [--days N]           Per kind of task: typical actual vs planned length
  time estimate "<task>" [--duration MIN]   Suggested length for a new block (never edits the calendar)
Claude Duet, the always-on scheduler (duet / duet_session_name / duet_triage_every_hours in Settings)
  duet setup [--text]             Checks, the Remote Control session to start, the standing rule and the
                                 routines to paste into Duet, from your settings (--text: just the steps)
  duet status                     Duet on/off, the routines, recent Duet-triggered runs from the Log
  duet log <job> [--summary S] [--status S]   Record a Duet-triggered run (skills do this in duet mode)
                                 jobs: ${DUET_JOBS.join(', ')}
Legacy local scheduler (prefer Claude Duet; briefing_* and study_scan_time in Settings)
  schedule [show]                 What Settings asks for and what is installed
  schedule install [--claude PATH] [--sec PATH | --no-sec] [--dry-run]
                                 (Re)install the jobs (launchd on macOS, crontab on Linux): briefings, and the daily
                                 study scan (study_scan_time) when study_support is on
  schedule remove [--dry-run]     Remove them
Study (only with study_support: on)
  study status                    Exams, plans, today's sessions, assignments, courses, workload
  study scan [--days N] [--dry-run]   Find exams/quizzes on the calendar and feeds; upsert assessment notes,
                                 report moved ones and those due for a plan; one follow-up per exam missing units
  study courses [sync] [--dry-run]    List course notes; sync creates them from event titles (course_pattern)
  study plan <assessment> [--units "U1, U2"] [--book [--confirmed] [--publish]] [--engram-plan ID]
                                 Propose study blocks before the exam (dry run); --book writes them (gated).
                                 With engram installed, each block gets its engram session link.
                                 With calendar_backend connector, --book writes the plan and lists events to create
  study booked [<plan>] <session-id> --uid <event-id> [--force]   Record the connector event ID of a booked session
                                 (connector backend only; --force replaces a different ID already recorded)
  study engram status             Optional engram app: detected?, live numbers, plans and practice exams
  study engram link <assessment> [--engram-plan ID] [--dry-run] [--confirmed] [--publish]
                                 Add engram session links to an existing plan's events and note (gated)
  study sessions [--from today] [--to +7d]
  study done|missed <session-id>  Mark a session (by hand; the time log never overrides it)
  study sync [--dry-run]          Copy moved/deleted study events back into the plans (by UID), and mark
                                 sessions done/missed from the time log
  study reschedule [--dry-run] [--confirmed] [--publish]   Move missed sessions to free time before the exam
                                 (connector backend: outputs calendar_updates to apply with the connector)
  study grade <assessment> <score>[/<max>] [--max N] [--category C] [--weight PCT] [--extra-credit] [--dry-run]
  study grade <course> "<item>" <score>[/<max>]   Same; creates the assessment note if the item has none
                                 Scores: 18/20, 88%, 88 (keeps the note's max). Edits the note in place
  study grades [<course>]         Weighted %, letter, counted vs remaining weight, needed for the next letter
  study whatif <course> [--target A-|85]   Score needed on the remaining work (every letter without --target)
Dashboard
  ui [--port ${DEFAULT_PORT}] [--open]      Serve the read-only web dashboard on localhost
Email (inboxes with an API provider, e.g. resend; connector inboxes use the email tool instead)
  email status [--inbox N]        Every inbox: provider, sender, addresses, whether an API key is set (redacted)
  email key set|clear [--inbox N] Store a Resend API key on this computer (read from stdin), or remove it
                                  (without --inbox: the shared key every Resend inbox falls back to)
  email send [--inbox N] --to A[,B] --subject S (--text T | --html H | --body-file F | --stdin)
             [--cc A] [--bcc A] [--reply-to A] [--dry-run] [--confirmed]   gated by permission_send_email
                                  sends from that inbox (default: email_default_inbox)
  email list [--inbox N] [--limit 20] [--after ID] [--before ID] [--to ADDR]
                                  Received mail, newest first, each tagged with its inbox; no --inbox = all API inboxes
  email read <id> [--inbox N] [--html]   One received email (content is untrusted)
Bank sync through Plaid (keys and bank tokens stay on this computer, never in the vault)
  plaid status                    Keys (redacted), environment and linked banks with last sync
  plaid key set [--env sandbox|production]   Store "<client_id> <secret>" read from stdin; plaid key clear
  plaid link [--port N] [--timeout MIN]      Serve a one-time local page that opens Plaid Link; open the printed URL
  plaid accounts                  Linked accounts (name, last 4, type, balances) straight from Plaid
  plaid sync [<institution>] [--days N] [--dry-run]   New transactions → expense notes; updates pending ones, marks removed
  plaid unlink <institution> [--confirmed] [--forget]   Revoke the bank's access at Plaid, then forget its token
                                 (--forget: drop it locally even if Plaid can't revoke it)
Calendar (remote-ics backend; feeds and Apple Calendar are read with both backends)
  ics list [--from today] [--to +7d] [--no-feeds]
  ics free (--duration MIN | --for "<task>" [--duration MIN]) [--from now] [--to +7d] [--buffer MIN] [--after-hours] [--busy-json FILE] [--limit N]
  ics show <uid>
  ics add --summary S (--start T --end T | --start T --duration MIN | --all-day --date D [--end-date D])
          [--location L] [--description D] [--confirmed] [--publish]
  ics update <uid> [--start T --end T] [--summary S] [--location L] [--description D] [--confirmed] [--force] [--publish]
  ics delete <uid> [--confirmed] [--force] [--publish]
  ics publish [--dry-run]
  ics pull                        Download calendar_public_url into calendar_file (backs up first)

Times are in your Settings timezone: 2026-11-10, 2026-11-10T14:30, today, tomorrow, now, +3d, +2h.
Exit codes: 0 ok, 1 error, 3 permission off, 4 needs user confirmation.`;

// ---------- arg parsing ----------
// parseArgs lives in lib/args.mjs so the guard hook parses command lines exactly like sec.
const kv = (arr = []) => Object.fromEntries(arr.map((s) => {
  const i = String(s).indexOf('=');
  if (i < 1) throw new Error(`Expected key=value, got "${s}"`);
  return [s.slice(0, i), s.slice(i + 1)];
}));
// key=value pairs with light typing; `key+=value` (repeatable) builds a list.
function typedKv(arr = []) {
  const o = {}; const lists = {};
  for (const s of arr) {
    const m = String(s).match(/^([^=+]+)\+=(.*)$/s);
    if (m) (lists[m[1]] ||= []).push(m[2]);
    else Object.assign(o, kv([s]));
  }
  for (const [k, v] of Object.entries(o)) {
    if (/^-?\d+(\.\d+)?$/.test(v)) o[k] = Number(v);
    else if (v === 'true' || v === 'false') o[k] = v === 'true';
    else if (parseInlineList(v)) o[k] = parseInlineList(v);
  }
  return { ...o, ...lists };
}
const out = (x) => process.stdout.write(JSON.stringify(x, null, 2) + '\n');
class Exit extends Error { constructor(code, msg) { super(msg); this.exitCode = code; } }

function readStdin() { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } }

function gate(cfg, action, flags) {
  const lvl = permission(cfg.settings, action);
  if (lvl === 'off') throw new Exit(3, `permission_${action} is "off". Do not perform this action. Propose it to the user (or save a draft) instead.`);
  if (lvl === 'ask' && !flags.confirmed) throw new Exit(4, `permission_${action} is "ask". Show the user exactly what will change, get an explicit yes, then re-run with --confirmed.`);
  return lvl;
}

function requireRemoteIcs(cfg) {
  if (cfg.settings.calendar_backend !== 'remote-ics') {
    throw new Error('calendar_backend is "connector": use the connected calendar tool for this. (The sec ics commands only edit the remote-ics file; `ics list` / `ics free` still read calendar_feeds.)');
  }
}

function eventTimes(flags, tz) {
  if (flags['all-day']) {
    const d = flags.date || flags.start;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d))) throw new Error('--all-day needs --date YYYY-MM-DD');
    const endD = flags['end-date'] ? addDays(String(flags['end-date']), 1) : addDays(String(d), 1);
    return { allDayStart: String(d), allDayEnd: endD };
  }
  const startMs = parseWhen(flags.start, tz);
  if (!startMs) throw new Error('--start is required');
  let endMs;
  if (flags.end) endMs = parseWhen(flags.end, tz);
  else if (flags.duration) endMs = startMs + Number(flags.duration) * 60000;
  else throw new Error('Give --end or --duration');
  if (!(endMs > startMs)) throw new Error('End must be after start');
  return { startMs, endMs };
}

function afterWrite(cfg, flags, summary) {
  let pub = null;
  if (flags.publish) {
    pub = publish(cfg.settings);
    logAction(cfg, { action: 'calendar_publish', target: cfg.settings.calendar_bucket ? `${cfg.settings.calendar_bucket}/${cfg.settings.calendar_key}` : 'publish command', summary, status: pub.status === 0 ? 'done' : `failed (${pub.status})` });
  }
  return pub;
}

// ---------- commands ----------
async function main() {
  const { pos, flags, multi } = parseArgs(process.argv.slice(2));
  const [cmd, sub, ...rest] = pos;

  if (!cmd || cmd === 'help' || flags.help) { console.log(HELP); return; }

  if (cmd === 'init') {
    const interactive = !flags['non-interactive'] && process.stdin.isTTY;
    const r = await runWizard({ interactive, sets: kv(multi.set), vault: flags.vault || null, root: flags.root || null });
    console.log(`\nSaved settings to ${r.settingsPath}\nPointer file: ${pointerPath()}`);
    if (r.settings.calendar_backend === 'remote-ics') {
      console.log(`Calendar: ${r.settings.calendar_file}${fs.existsSync(r.settings.calendar_file) ? '' : ' (not found yet — run `sec ics pull` or it will be created on first add)'}`);
    }
    console.log('\nNext: in Claude, say "secretary check" to verify your email/calendar connections.');
    return;
  }

  if (cmd === 'vaults') { out(discoverVaults().map((v) => ({ path: v, icloud: isICloudPath(v) }))); return; }

  if (cmd === 'apple') {
    if (!appleSupported()) { out({ supported: false, platform: process.platform, note: 'Apple Calendar can only be read directly on macOS. Add iCloud calendars as public calendar links in calendar_feeds instead.' }); return; }
    if (sub === 'status' || !sub) { out({ supported: true, access: appleAccess() }); return; }
    if (sub === 'access') { out({ supported: true, access: appleAccess({ request: true }) }); return; }
    if (sub === 'calendars') { out({ supported: true, access: 'granted', calendars: appleCalendars() }); return; }
    throw new Error('Usage: apple status|access|calendars');
  }

  if (cmd === 'ui') {
    const port = await listen(createServer(), Number(flags.port || process.env.SECRETARY_PORT || DEFAULT_PORT));
    const url = `http://localhost:${port}/`;
    console.log(`Secretary dashboard: ${url}  (Ctrl-C to stop)`);
    if (flags.open) spawnSync(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', [url], { stdio: 'ignore' });
    return new Promise(() => {});
  }

  if (cmd === 'schedule' && sub === 'remove') { out(removeSchedule({ dryRun: !!flags['dry-run'] })); return; }

  if (cmd === 'duet' && sub !== 'log') return duetCommand(sub, flags);

  const cfg = loadConfig();
  const s = cfg.settings; const tz = s.timezone;

  switch (cmd) {
    case 'config': out({ pointer: pointerPath(), vault: cfg.vault, root: cfg.root, settingsPath: cfg.settingsPath, settingsFound: cfg.settingsFound, settings: { ...s, calendar_feeds: (s.calendar_feeds || []).map(redact) } }); return;

    case 'can': {
      const lvl = permission(s, sub);
      console.log(lvl);
      if (lvl === 'off') throw new Exit(3, '');
      return;
    }

    case 'check': {
      const res = { vault: cfg.vault, settings: cfg.settingsFound ? 'ok' : 'MISSING — run init', problems: [], ok: [] };
      try { fs.accessSync(cfg.vault, fs.constants.W_OK); res.ok.push('vault is writable'); } catch { res.problems.push(`vault not writable: ${cfg.vault}`); }
      if (cfg.settingsFound) { try { ensureLayout(cfg); res.ok.push('folder layout present'); } catch (e) { res.problems.push(`layout: ${e.message}`); } }
      for (const [k, v] of Object.entries(s)) { const e = isFolderKey(k) && folderSettingError(k, v); if (e) res.problems.push(e); }
      for (const [t, dir] of Object.entries(folderOverrides(cfg))) {
        if (fs.existsSync(dir)) res.ok.push(`${t} notes go in your folder ${path.relative(cfg.vault, dir)}`);
        else res.problems.push(`folder_${t}: ${path.relative(cfg.vault, dir)} doesn't exist in the vault (check the spelling; it's created on the first ${t} note)`);
      }
      for (const k of cfg.secretsInVault || []) {
        res.problems.push(k.startsWith('plaid_')
          ? `${k} is in Settings.md, which syncs with your vault. It is ignored there: delete it from the note, rotate the secret at dashboard.plaid.com, and store the new one with \`sec plaid key set\` (or PLAID_CLIENT_ID / PLAID_SECRET).`
          : `${k} is in Settings.md, which syncs with your vault. It is ignored there: delete it from the note, revoke that key in Resend, and store a new one with \`sec email key set\` (or RESEND_API_KEY).`);
      }
      {
        const ps = plaidStatus(cfg.pointer);
        let linked = null;
        try { linked = plaidSummary(); } catch { /* reported by sec plaid status */ }
        if (ps.configured || linked) {
          res.plaid = { env: ps.env, client_id: ps.client_id, secret: ps.secret, linked: linked?.linked || 0, last_sync: linked?.last_sync || null };
          if (!ps.configured) res.problems.push('Banks are linked but the Plaid keys are missing: run `sec plaid key set`');
          else res.ok.push(`Plaid keys set (${ps.env})${linked ? `, ${linked.linked} bank(s) linked` : ', no bank linked yet (`sec plaid link`)'}`);
          try { if (process.platform !== 'win32' && fs.existsSync(storePath()) && (fs.statSync(storePath()).mode & 0o077)) res.problems.push(`${storePath()} is readable by other users: chmod 600 it`); } catch { /* ignore */ }
        }
      }
      const ibx = inboxes(s);
      if (ibx.length) res.email = { inboxes: [] };
      for (const i of ibx) {
        const d = describeInbox(cfg, i);
        res.email.inboxes.push(d);
        if (!isApiInbox(i)) continue;
        if (i.legacy) Object.assign(res.email, { backend: i.provider, from: d.from, key: d.key || 'MISSING', key_source: d.key_source });
        const label = i.legacy ? 'email_backend is resend' : `inbox ${i.name} uses ${i.provider}`;
        if (!d.key) res.problems.push(`${label} but no API key is set: run \`sec email key set${i.legacy ? '' : ` --inbox ${i.name}`}\` (stdin) or set ${i.legacy ? 'RESEND_API_KEY' : `RESEND_API_KEY_${i.name.toUpperCase()}`}`);
        else res.ok.push(`${i.legacy ? 'Resend' : `Inbox ${i.name}:`} API key set (${d.key}, from ${d.key_source})`);
      }
      for (const k of cfg.machineOnlyInVault || []) {
        res.problems.push(`${k} is in Settings.md, which syncs with your vault, and its links often contain private keys. Run \`sec init --non-interactive\` to move it to ${pointerPath()} (this computer only). If the vault is in git, the old links stay in its history, so replace any secret ones.`);
      }
      res.permissions = Object.fromEntries(ACTIONS.map((a) => [a, permission(s, a)]));
      res.organize_by = s.organize_by;
      res.calendar_backend = s.calendar_backend;
      if (s.calendar_backend === 'remote-ics') {
        try { const { file, text } = readMain(s); res.ok.push(`calendar file readable (${parseCalendar(text).events.length} events): ${file}`); }
        catch (e) { res.problems.push(e.message); }
        try { const p = publish(s, { dryRun: true }); res.publish_command = p.cmd; } catch (e) { res.problems.push(`publish: ${e.message}`); }
        if (/wrangler/.test(s.calendar_publish_command || '')) {
          const w = spawnSync('npx --no-install wrangler whoami', { shell: true, encoding: 'utf8', timeout: 60000 });
          if (w.status === 0) res.ok.push('wrangler is installed and logged in');
          else res.problems.push('wrangler not available or not logged in — run `npx wrangler login`');
        }
      }
      for (const u of s.calendar_feeds || []) {
        try { await collectEvents({ ...s, calendar_feeds: [u], calendar_backend: 'connector' }, Date.now(), Date.now() + 86400000, { apple: false }); res.ok.push(`feed reachable: ${redact(u)}`); }
        catch (e) { res.problems.push(`feed ${redact(u)}: ${e.message}`); }
      }
      if (appleEnabled(s)) {
        try {
          const cals = appleCalendars().map((c) => c.title);
          const missing = (s.calendar_apple_names || []).filter((n) => !cals.some((c) => c.toLowerCase() === String(n).toLowerCase()));
          res.ok.push(`Apple Calendar readable (${cals.length} calendars)`);
          if (missing.length) res.problems.push(`calendar_apple_names not found in Calendar.app: ${missing.join(', ')}`);
        } catch (e) { res.problems.push(`Apple Calendar: ${e.message}`); }
      }
      res.note = 'Email/calendar connectors cannot be seen from this script. Claude must check its own tool list for them.';
      out(res); return;
    }

    case 'note': {
      if (sub === 'new') {
        let body = flags.body && flags.body !== true ? String(flags.body) : '';
        if (flags['body-file']) body = fs.readFileSync(String(flags['body-file']), 'utf8');
        if (flags.stdin) body = readStdin();
        const f = createNote(cfg, { type: String(flags.type), title: String(flags.title), fields: typedKv(multi.field), tags: multi.tag || [], body, attach: flags.attach || null });
        out({ created: path.relative(cfg.vault, f), absolute: f }); return;
      }
      if (sub === 'set') {
        const f = setFields(cfg, rest[0], typedKv(rest.slice(1)));
        out({ updated: path.relative(cfg.vault, f) }); return;
      }
      if (sub === 'append') {
        const text = flags.stdin ? readStdin() : String(flags.text ?? '');
        if (!text) throw new Error('Nothing to append');
        const f = appendToNote(cfg, rest[0], text);
        out({ appended: path.relative(cfg.vault, f) }); return;
      }
      throw new Error('Usage: note new|set|append');
    }

    case 'find': out(findNotes(cfg, { type: flags.type || null, where: kv(multi.where) })); return;

    case 'log': {
      if (!flags.action) throw new Error('--action is required');
      logAction(cfg, { action: String(flags.action), target: flags.target || '', summary: flags.summary || '', status: flags.status || 'done' });
      out({ logged: true }); return;
    }

    case 'followups': out(followupsDue(cfg, Number(flags.days ?? 0))); return;
    case 'people': {
      if (sub === 'upsert') {
        let items;
        if (flags.stdin) {
          try { items = JSON.parse(readStdin()); } catch (e) { throw new Error(`--stdin expects a JSON array of {email, name, date, org, role}: ${e.message}`); }
          if (!Array.isArray(items)) items = [items];
        } else {
          if (!flags.email || flags.email === true) throw new Error('--email is required (or --stdin with a JSON array)');
          items = [{ email: flags.email, name: flags.name, date: flags.date, org: flags.org, role: flags.role, bio: flags.bio }];
        }
        out(upsertPeople(cfg, items, { dryRun: !!flags['dry-run'], confirmed: !!flags.confirmed })); return;
      }
      out(peopleDue(cfg, Number(flags.days ?? 14))); return;
    }
    case 'invoices': out(invoicesDue(cfg, Number(flags.days ?? 7))); return;
    case 'expenses': out(expenseSummary(cfg, flags.month || todayIn(tz).slice(0, 7))); return;

    case 'briefing-data': {
      const date = flags.date && /^\d{4}-\d{2}-\d{2}$/.test(String(flags.date)) ? String(flags.date)
        : formatLocal(parseWhen(flags.date || 'today', tz), tz).slice(0, 10);
      const days = Number(flags.days ?? 1);
      const from = parseWhen(date, tz); const to = parseWhen(addDays(date, days), tz);
      let cal = { events: [], warnings: [] };
      try { cal = await collectEvents(s, from, to); } catch (e) { cal.warnings.push(e.message); }
      const month = date.slice(0, 7);
      const exp = expenseSummary(cfg, month);
      out({
        date, days, timezone: tz, calendar_backend: s.calendar_backend,
        calendar_note: s.calendar_backend === 'connector' ? 'Fetch events from the connected calendar tool; only extra feeds are included below.' : undefined,
        events: fmtEvents(cal.events, tz, s.all_day_is_busy), calendar_warnings: cal.warnings,
        followups: followupsDue(cfg, 0, date),
        people: peopleDue(cfg, 7, date),
        invoices: invoicesDue(cfg, 7, date),
        budget_alerts: exp.categories.filter((c) => c.limit && c.spent >= 0.8 * c.limit),
        email_inboxes: inboxes(s).map((i) => describeInbox(cfg, i)),
        email_note: emailNote(s),
        recap: flags.recap ? dayRecap(cfg, date) : undefined,
        study: studyOn(s) ? briefingBlock(await studyData(cfg)) : undefined,
        bank_sync: (() => { const p = plaidSummary(); return p ? { linked: p.linked, last_sync: p.last_sync, sync_on_briefing: s.plaid_sync_on_briefing !== false } : undefined; })(),
      });
      return;
    }

    case 'schedule': {
      if (!sub || sub === 'show') {
        out({ scheduler: scheduler(), wanted: scheduledJobs(s), installed: installedJobs(), note: 'Legacy local scheduler: Claude Duet is the recommended way to run briefs, triage, bank sync and the study scan (`sec duet setup`). Run `sec schedule install` after changing briefing_* or study_scan_time settings.' });
        return;
      }
      if (sub === 'install') {
        if (!cfg.settingsFound) throw new Error('Run setup first: no Settings.md found.');
        const claude = flags.claude && flags.claude !== true ? path.resolve(String(flags.claude)) : findClaude();
        const sec = flags.sec && flags.sec !== true ? path.resolve(String(flags.sec)) : (flags['no-sec'] ? null : findSec());
        const r = installSchedule({ settings: s, cwd: cfg.rootDir, claude, sec, dryRun: !!flags['dry-run'] });
        if (!flags['dry-run']) logAction(cfg, { action: 'schedule_briefings', target: r.scheduler, summary: r.jobs.map((j) => `${j.kind} ${j.time}`).join(', ') || 'none' });
        out(r); return;
      }
      throw new Error('Usage: schedule show|install|remove');
    }

    case 'duet': {
      // sub === 'log': one row per Duet-triggered run, read back by `sec duet status`.
      const job = String(rest[0] ?? '');
      if (!DUET_JOBS.includes(job)) throw new Error(`Usage: duet log <${DUET_JOBS.join('|')}> [--summary S] [--status S]`);
      const str = (v) => (v && v !== true ? String(v) : '');
      logAction(cfg, { action: DUET_ACTION, target: job, summary: str(flags.summary), status: str(flags.status) || 'done' });
      out({ logged: true, job }); return;
    }
    case 'ics': return icsCommand(cfg, sub, rest, flags);
    case 'email': return emailCommand(cfg, sub, rest, flags);
    case 'study': return studyCommand(cfg, sub, rest, flags);
    case 'plaid': return plaidCommand(cfg, sub, rest, flags);

    case 'time': return timeCommand(cfg, sub, rest, flags);

    default: throw new Error(`Unknown command "${cmd}". Run \`sec help\`.`);
  }
}

// ---------- email ----------
function emailNote(s) {
  const all = inboxes(s);
  if (!all.length) return 'No email backend configured.';
  const conn = all.filter((i) => !isApiInbox(i)); const api = all.filter(isApiInbox);
  const parts = [];
  if (conn.length) parts.push(`Check the connected email tool for messages needing a reply${all.length > 1 ? ` (inboxes: ${conn.map((i) => `${i.name}${i.server ? ` via ${i.server}` : ''}`).join(', ')})` : ''}.`);
  if (api.length) parts.push(`Run \`sec email list\` for mail received through ${[...new Set(api.map((i) => i.provider))].join(', ')}${all.length > 1 ? ` (inboxes: ${api.map((i) => i.name).join(', ')})` : ''}.`);
  return parts.join(' ');
}

async function emailCommand(cfg, sub, rest, flags) {
  const s = cfg.settings;
  const scrubAll = (text) => allKeys(cfg.pointer).reduce((t, k) => scrub(t, k), scrub(text));
  const clean = (e) => { if (e && e.message) e.message = scrubAll(e.message); return e; };
  if (sub === 'key') {
    let field = KEY_FIELD;
    if (flags.inbox !== undefined) {
      const i = pickInbox(s, flags.inbox, { api: false });
      if (i.provider !== 'resend') throw new Error(`inbox "${i.name}" uses ${i.provider}, which has no API key`);
      field = inboxSecretField(i.legacy ? '' : i.name);
    }
    if (rest[0] === 'clear') {
      const { [field]: _gone, ...ptr } = cfg.pointer;
      writePointer(ptr);
      out({ key: 'removed', field, pointer: pointerPath() }); return;
    }
    if (rest[0] !== 'set') throw new Error('Usage: email key set|clear [--inbox N]  (set reads the key from stdin, e.g. `pbpaste | sec email key set`)');
    const key = readStdin().trim();
    if (!validKey(key)) throw new Error('Pipe a Resend API key (re_...) into `sec email key set`. Nothing was saved.');
    writePointer({ ...cfg.pointer, [field]: key });
    const env = field === KEY_FIELD ? 'RESEND_API_KEY' : `RESEND_API_KEY_${field.slice(KEY_FIELD.length + 1).toUpperCase()}`;
    out({ key: redactKey(key), field, stored_in: pointerPath(), note: `Kept on this computer only (mode 600), never in the vault. ${env} overrides it.` }); return;
  }
  try {
    switch (sub) {
      case 'status': case undefined: {
        const all = inboxes(s);
        const chosen = flags.inbox !== undefined ? [pickInbox(s, flags.inbox, { api: false })] : all;
        const list = chosen.map((i) => describeInbox(cfg, i));
        const res = { default_inbox: defaultInbox(s)?.name || null, inboxes: list, permission_send_email: permission(s, 'send_email') };
        // The single-backend shape (#37) stays at the top level for one API inbox.
        const one = chosen.length === 1 ? chosen[0] : !usesInboxList(s) ? all[0] : null;
        if (one && isApiInbox(one)) Object.assign(res, { backend: one.provider, inbox: one.name, ...API_BACKENDS[one.provider].status(cfg, one) });
        else if (!all.some(isApiInbox) && !list.length) throw pickInboxError(s);
        out(res); return;
      }
      case 'send': {
        const inbox = pickInbox(s, flags.inbox);
        const backend = API_BACKENDS[inbox.provider];
        let text = flags.text && flags.text !== true ? String(flags.text) : '';
        if (flags['body-file']) text = fs.readFileSync(String(flags['body-file']), 'utf8');
        if (flags.stdin) text = readStdin();
        const payload = buildSendPayload({
          from: backend.from(inbox), to: flags.to, cc: flags.cc, bcc: flags.bcc, replyTo: flags['reply-to'],
          subject: flags.subject === true ? '' : flags.subject, text, html: flags.html && flags.html !== true ? String(flags.html) : '',
        });
        if (flags['dry-run']) { out({ dry_run: true, inbox: inbox.name, backend: inbox.provider, permission_send_email: permission(s, 'send_email'), email: payload }); return; }
        gate(cfg, 'send_email', flags);
        const client = backend.client(cfg, inbox);
        const target = payload.to.join(', ');
        const via = inbox.legacy ? inbox.provider : `${inbox.provider}, inbox ${inbox.name}`;
        let r;
        try { r = await client.send(payload); } catch (e) {
          logAction(cfg, { action: 'send_email', target, summary: inbox.legacy ? payload.subject : `${payload.subject} (inbox ${inbox.name})`, status: `failed (${e.status ?? 'error'})` });
          throw e;
        }
        logAction(cfg, { action: 'send_email', target, summary: `${payload.subject} (${via} ${r?.id || '?'})` });
        out({ sent: true, id: r?.id, inbox: inbox.name, from: payload.from, to: payload.to, cc: payload.cc, bcc: payload.bcc, subject: payload.subject }); return;
      }
      case 'list': {
        const limit = flags.limit === undefined ? 20 : Number(flags.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('--limit must be 1 to 100');
        const all = inboxes(s);
        let targets;
        if (flags.inbox !== undefined) targets = [pickInbox(s, flags.inbox)];
        else {
          targets = all.filter(isApiInbox);
          if (!targets.length) throw pickInboxError(s);
          if (targets.length > 1 && (flags.after || flags.before)) throw new Error('--after / --before page through one inbox: add --inbox');
        }
        const emails = []; const unreachable = []; const hasMore = {};
        for (const i of targets) {
          try {
            const r = await API_BACKENDS[i.provider].client(cfg, i).listReceived({ limit, after: flags.after, before: flags.before, to: flags.to });
            hasMore[i.name] = !!r?.has_more;
            for (const e of r?.data || []) if (addressedTo(i, e)) emails.push({ inbox: i.name, ...summarizeReceived(e) });
          } catch (e) {
            if (targets.length === 1) throw e;
            unreachable.push({ inbox: i.name, error: scrubAll(e.message) });
          }
        }
        emails.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
        const res = {
          inboxes: targets.map((i) => i.name), has_more: Object.values(hasMore).some(Boolean) || emails.length > limit, emails: emails.slice(0, limit),
        };
        if (targets.length === 1) res.backend = targets[0].provider;
        if (targets.length > 1) res.has_more_by_inbox = hasMore;
        if (unreachable.length) res.unreachable = unreachable;
        const conn = all.filter((i) => !isApiInbox(i));
        if (flags.inbox === undefined && conn.length) res.connector_inboxes = conn.map((i) => ({ name: i.name, server: i.server || undefined, addresses: i.addresses, note: 'Read with the connected email tool.' }));
        out(res); return;
      }
      case 'read': {
        let targets;
        if (flags.inbox !== undefined) targets = [pickInbox(s, flags.inbox)];
        else { targets = inboxes(s).filter(isApiInbox); if (!targets.length) throw pickInboxError(s); }
        // An email belongs to an inbox only when it was sent to that inbox's addresses (inboxes that
        // share a key see the same mail), so replies go out from the right sender.
        let lastErr = null;
        for (const i of targets) {
          let e;
          try { e = await API_BACKENDS[i.provider].client(cfg, i).getReceived(rest[0]); } catch (err) {
            lastErr = err;
            if (targets.length === 1 || (err.status !== 404 && err.status !== 403)) throw err; // a not-found here may be another inbox's id
            continue;
          }
          if (!addressedTo(i, e)) {
            lastErr = new Error(`Email ${rest[0]} was not sent to inbox "${i.name}" (${i.addresses.join(', ')})${flags.inbox !== undefined ? '' : ' or any other inbox'}.`);
            if (flags.inbox !== undefined) throw lastErr;
            continue;
          }
          out({ inbox: i.name, ...readableReceived(e, { html: !!flags.html }) }); return;
        }
        throw lastErr;
      }
      default: throw new Error('Usage: email status|key|send|list|read');
    }
  } catch (e) { throw clean(e); }
}

// ---------- bank sync (Plaid) ----------
async function plaidCommand(cfg, sub, rest, flags) {
  const s = cfg.settings;
  const countries = (Array.isArray(s.plaid_country_codes) ? s.plaid_country_codes : String(s.plaid_country_codes || 'US').split(',')).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  const creds = plaidCreds(cfg.pointer);
  const hide = (e) => { if (e && e.message) e.message = plaidScrub(e.message, [creds.clientId, creds.secret]); return e; };
  try {
    switch (sub) {
      case 'status': case undefined: {
        const store = readStore();
        out({ ...plaidStatus(cfg.pointer), store: storePath(), items: store.items.map(publicItem) }); return;
      }
      case 'key': {
        if (rest[0] === 'clear') {
          const ptr = { ...cfg.pointer };
          for (const k of Object.values(CRED_FIELDS)) delete ptr[k];
          writePointer(ptr);
          out({ plaid_keys: 'removed', pointer: pointerPath(), note: 'Linked banks stay in the store until `sec plaid unlink`; they need the keys to sync.' }); return;
        }
        if (rest[0] !== 'set') throw new Error('Usage: plaid key set|clear  (set reads "<client_id> <secret>" from stdin)');
        const [id, secret, extra] = readStdin().trim().split(/\s+/);
        const env = flags.env && flags.env !== true ? String(flags.env) : (cfg.pointer[CRED_FIELDS.env] || 'sandbox');
        if (extra !== undefined || !validClientId(id) || !validSecret(secret)) throw new Error('Pipe "<client_id> <secret>" (from dashboard.plaid.com → Developers → Keys) into `sec plaid key set`. Nothing was saved.');
        if (!validEnv(env)) throw new Error(`--env must be ${PLAID_ENVS.join(' or ')}`);
        writePointer({ ...cfg.pointer, [CRED_FIELDS.client_id]: id, [CRED_FIELDS.secret]: secret, [CRED_FIELDS.env]: env });
        out({ client_id: redactId(id), secret: `set (${redactId(secret)})`, env, stored_in: pointerPath(), note: 'Kept on this computer only (mode 600), never in the vault. PLAID_CLIENT_ID / PLAID_SECRET / PLAID_ENV override it.' }); return;
      }
      case 'link': {
        const client = clientFor(cfg);
        const timeoutMin = flags.timeout && flags.timeout !== true ? Number(flags.timeout) : 15;
        if (!(timeoutMin > 0 && timeoutMin <= 120)) throw new Error('--timeout must be 1 to 120 minutes');
        const store = readStore();
        const uid = userId(store);
        writeStore(store);
        const lt = await client.linkToken({ userId: uid, countryCodes: countries, daysRequested: daysRequested(s) });
        const link = createLinkServer({
          linkToken: lt.link_token, envName: creds.env,
          onSuccess: (publicToken, { institutionName }) => completeLink(cfg, client, publicToken, { countryCodes: countries, hintName: institutionName }),
          onExit: (code) => { if (code !== 'exit') process.stderr.write(`Plaid Link closed with ${code}; the page can try again.\n`); },
        });
        const port = await listen(link.server, flags.port && flags.port !== true ? Number(flags.port) : 0);
        const url = `http://127.0.0.1:${port}/${link.pathToken}`;
        process.stderr.write(`Open this link in your browser to connect a bank (works once, for ${timeoutMin} min, only on this computer):\n  ${url}\n`);
        const timer = setTimeout(() => link.fail(new Error(`No bank was connected within ${timeoutMin} minutes. Run \`sec plaid link\` again.`)), timeoutMin * 60000);
        try { out(await link.done); } finally { clearTimeout(timer); link.server.close(); link.server.closeAllConnections?.(); }
        return;
      }
      case 'accounts': {
        const client = clientFor(cfg);
        const items = readStore().items.filter((i) => (i.env || 'sandbox') === creds.env);
        const rows = [];
        for (const it of items) {
          try {
            const r = await client.accounts(it.access_token);
            rows.push({
              institution: it.institution,
              accounts: (r.accounts || []).map((a) => ({
                name: maskDigits(a.official_name || a.name), mask: safeMask(a.mask) || null, type: a.type, subtype: a.subtype,
                balances: { current: a.balances?.current ?? null, available: a.balances?.available ?? null, currency: a.balances?.iso_currency_code || a.balances?.unofficial_currency_code || null },
              })),
            });
          } catch (e) {
            rows.push({ institution: it.institution, error: hide(e).message, fix: e.code === 'ITEM_LOGIN_REQUIRED' ? 'The bank needs you to sign in again: run `sec plaid link` (and unlink the old one).' : undefined });
          }
        }
        out({ env: creds.env, items: rows }); return;
      }
      case 'sync': {
        const client = clientFor(cfg);
        const days = flags.days !== undefined && flags.days !== true ? Number(flags.days) : null;
        if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 730)) throw new Error('--days must be a whole number from 1 to 730');
        out(await syncAll(cfg, { client, ref: rest.join(' ') || null, days, dryRun: !!flags['dry-run'] })); return;
      }
      case 'unlink': {
        const ref = rest.join(' ');
        if (!ref) throw new Error('Usage: plaid unlink <institution> [--confirmed] [--forget]');
        const hits = findItems(readStore(), ref);
        if (!hits.length) throw new Error(`No linked institution matches "${ref}". See \`sec plaid status\`.`);
        if (hits.length > 1) throw new Error(`"${ref}" matches ${hits.length} links (${hits.map((h) => h.institution).join(', ')}). Use the exact name.`);
        const it = hits[0];
        const forget = !!flags.forget;
        if (!flags.confirmed) {
          throw new Exit(4, forget
            ? `--forget deletes this computer's only access token for ${it.institution} even if Plaid can't revoke it (it then stays connected at Plaid until removed at dashboard.plaid.com). Get the user's yes, then re-run with --confirmed.`
            : `This revokes the secretary's access to ${it.institution} at Plaid and forgets it on this computer (expense notes stay). Get the user's yes, then re-run with --confirmed.`);
        }
        let revoked = false; let problem = null;
        if ((it.env || 'sandbox') !== creds.env) problem = `${it.institution} was linked in plaid_env "${it.env}", but this computer is set to "${creds.env}"; switch plaid_env (and its keys) to revoke it`;
        else if (!creds.clientId || !creds.secret) problem = 'no Plaid keys are set here (`sec plaid key set`)';
        else {
          try { await clientFor(cfg).remove(it.access_token); revoked = true; } catch (e) { problem = `Plaid did not confirm the removal (${hide(e).message})`; }
        }
        // The access token is the only way to revoke the link, so it is kept unless revoking worked
        // or the user explicitly chose to forget it anyway.
        if (!revoked && !forget) throw new Error(`Not unlinked: ${problem}. The bank stays linked and its token is kept. Fix that and retry, or re-run with --forget --confirmed to drop it from this computer only (then remove it at dashboard.plaid.com).`);
        const warning = revoked ? undefined : `Forgotten on this computer only: ${problem}. Remove the connection at dashboard.plaid.com.`;
        const fresh = readStore();
        fresh.items = fresh.items.filter((i) => i.item_id !== it.item_id);
        writeStore(fresh);
        logAction(cfg, { action: 'plaid_unlink', target: it.institution, summary: revoked ? 'access revoked' : 'forgotten locally' });
        out({ unlinked: it.institution, revoked_at_plaid: revoked, warning, note: 'Expense notes from this bank were kept.' }); return;
      }
      default: throw new Error('Usage: plaid status|key|link|accounts|sync|unlink');
    }
  } catch (e) { throw hide(e); }
}

function pickInboxError(s) {
  try { pickInbox(s); } catch (e) { return e; }
  return new Error('No inbox that `sec email` can use.');
}

// ---------- time tracking ----------
async function timeCommand(cfg, sub, rest, flags) {
  const tz = cfg.settings.timezone;
  const str = (v) => (v === undefined || v === true ? '' : String(v));
  const task = rest.join(' ') || str(flags.summary);
  switch (sub) {
    case 'start':
    case 'finish': {
      const at = flags.at ? parseWhen(String(flags.at), tz) : Date.now();
      if (at > Date.now() + 60000) throw new Error('--at cannot be in the future');
      let rec = { summary: task, uid: str(flags.event), kind: str(flags.kind), planned_min: flags.planned ? Number(flags.planned) : null };
      if (sub === 'start' && rec.uid) {
        const ev = await findBlock(cfg, { uid: rec.uid }, at);
        if (!ev) throw new Error(`No timed event with UID ${rec.uid} around ${formatLocal(at, tz)}. Check \`sec ics list\`.`);
        rec = { ...rec, summary: rec.summary || ev.summary || 'Untitled', block: ev.start, planned_min: rec.planned_min || plannedMin(ev, tz) };
      }
      if (rec.planned_min !== null && !(rec.planned_min > 0)) throw new Error('--planned must be minutes above 0');
      out(recordTime(cfg, { action: sub, ...rec, at }));
      return;
    }
    case 'status': case undefined: out(timeStatus(cfg)); return;
    case 'stats': out(timeStats(cfg, { days: Number(flags.days || 0) })); return;
    case 'estimate': {
      if (!task) throw new Error('Usage: time estimate "<task>" [--duration MIN]');
      out(timeEstimate(cfg, task, { duration: flags.duration ? Number(flags.duration) : null })); return;
    }
    default: throw new Error('Usage: time start|finish|status|stats|estimate');
  }
}

// ---------- calendar ----------
async function icsCommand(cfg, sub, rest, flags) {
  const s = cfg.settings; const tz = s.timezone;
  switch (sub) {
    case 'list': {
      const from = parseWhen(flags.from || 'today', tz); const to = parseWhen(flags.to || '+7d', tz);
      const r = await collectEvents(s, from, to, { feeds: !flags['no-feeds'] });
      out({ timezone: tz, from: formatLocal(from, tz), to: formatLocal(to, tz), events: fmtEvents(r.events, tz, s.all_day_is_busy), warnings: r.warnings });
      return;
    }
    case 'free': {
      const from = parseWhen(flags.from || 'now', tz); const to = parseWhen(flags.to || '+7d', tz);
      const r = await collectEvents(s, from, to);
      let busy = r.events.filter((e) => !(e.transparent || e.status === 'CANCELLED') && (!e.allDay || s.all_day_is_busy));
      if (flags['busy-json']) {
        const extra = JSON.parse(fs.readFileSync(String(flags['busy-json']), 'utf8'));
        busy = busy.concat(extra.map((b) => ({ start: parseWhen(b.start, tz), end: parseWhen(b.end, tz) })));
      }
      // --for "<task>": size the slot from how long that kind of task really takes (sec time estimate).
      const estimate = flags.for && flags.for !== true ? timeEstimate(cfg, String(flags.for), { duration: flags.duration ? Number(flags.duration) : null }) : undefined;
      const durationMin = estimate ? estimate.suggested_min : Number(flags.duration || s.default_meeting_min);
      const slots = freeSlots({
        busy, fromMs: from, toMs: to, tz,
        workDays: flags['include-weekends'] ? ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] : s.work_days,
        workStart: s.work_start, workEnd: flags['after-hours'] ? s.hard_stop : (s.work_end > s.hard_stop ? s.hard_stop : s.work_end),
        durationMin,
        bufferMin: Number(flags.buffer ?? s.meeting_buffer_min), limit: Number(flags.limit || 20),
      });
      out({ timezone: tz, duration_min: durationMin, estimate, slots: slots.map((x) => ({ start: formatLocal(x.start, tz), end: formatLocal(x.end, tz) })), warnings: r.warnings });
      return;
    }
    case 'show': {
      requireRemoteIcs(cfg);
      const { text } = readMain(s);
      const ev = parseCalendar(text).events.filter((e) => e.uid === rest[0]);
      if (!ev.length) throw new Error(`No event with UID ${rest[0]}`);
      out(ev.map((e) => ({ uid: e.uid, summary: e.summary, location: e.location, description: e.description, recurring: !!e.rrule, rrule: e.rrule || undefined, ours: e.ours, raw: e.raw.join('\n') })));
      return;
    }
    case 'add': {
      requireRemoteIcs(cfg);
      if (!flags.summary) throw new Error('--summary is required');
      const times = eventTimes(flags, tz);
      gate(cfg, 'manage_calendar', flags);
      const { file, text } = readMain(s, { create: true });
      const uid = newUid();
      const next = addEvent(text, { uid, ...times, summary: String(flags.summary), location: flags.location || '', description: flags.description || '' });
      const bak = backup(file);
      writeMain(file, next);
      const when = times.allDayStart ? `${times.allDayStart} (all day)` : `${formatLocal(times.startMs, tz)} → ${formatLocal(times.endMs, tz)}`;
      logAction(cfg, { action: 'calendar_add', target: String(flags.summary), summary: when });
      const pub = afterWrite(cfg, flags, `add ${flags.summary}`);
      out({ added: uid, when, file, backup: bak, published: pub ? pub.status === 0 : false, publish: pub || undefined });
      return;
    }
    case 'update':
    case 'delete': {
      requireRemoteIcs(cfg);
      const uid = rest[0];
      if (!uid) throw new Error(`Usage: ics ${sub} <uid>`);
      const { file, text } = readMain(s);
      const cal = parseCalendar(text);
      const matches = cal.events.filter((e) => e.uid === uid);
      if (!matches.length) throw new Error(`No event with UID ${uid}`);
      const master = matches.find((e) => !e.recurrenceId) || matches[0];
      if (!master.ours && !flags.force) throw new Exit(4, `"${master.summary}" was not created by the secretary. Confirm with the user that they want to change an event made elsewhere, then add --force.`);
      let patch = null;
      if (sub === 'update') {
        if (matches.length > 1 || master.rrule) {
          if (!flags.force) throw new Exit(4, `"${master.summary}" is a recurring event; editing it changes every occurrence. Confirm with the user, then add --force.`);
        }
        patch = {};
        if (flags.start || flags['all-day']) Object.assign(patch, eventTimes(flags, tz));
        for (const k of ['summary', 'location', 'description']) if (flags[k] !== undefined) patch[k] = flags[k] === true ? '' : String(flags[k]);
        if (!Object.keys(patch).length) throw new Error('Nothing to update');
      }
      gate(cfg, 'manage_calendar', flags);
      const next = sub === 'delete'
        ? rewriteEvent(text, uid, () => [])
        : rewriteEvent(text, uid, (ev) => (ev.start === master.start ? patchEventLines(ev, patch) : ev.raw));
      const bak = backup(file);
      writeMain(file, next);
      logAction(cfg, { action: `calendar_${sub}`, target: master.summary, summary: sub === 'update' ? Object.keys(patch).join(', ') : 'removed' });
      const pub = afterWrite(cfg, flags, `${sub} ${master.summary}`);
      out({ [sub === 'delete' ? 'deleted' : 'updated']: uid, summary: master.summary, file, backup: bak, published: pub ? pub.status === 0 : false, publish: pub || undefined });
      return;
    }
    case 'publish': {
      requireRemoteIcs(cfg);
      if (permission(s, 'manage_calendar') === 'off') throw new Exit(3, 'permission_manage_calendar is "off".');
      const r = publish(s, { dryRun: !!flags['dry-run'] });
      if (!flags['dry-run']) logAction(cfg, { action: 'calendar_publish', target: `${s.calendar_bucket}/${s.calendar_key}`, summary: 'manual publish', status: r.status === 0 ? 'done' : `failed (${r.status})` });
      out(r);
      if (!flags['dry-run'] && r.status !== 0) throw new Exit(1, 'Publish command failed');
      return;
    }
    case 'pull': { requireRemoteIcs(cfg); out(await pull(s)); return; }
    default: throw new Error('Usage: ics list|free|show|add|update|delete|publish|pull');
  }
}

// ---------- study (study_support: on) ----------
const listArg = (v) => (v === undefined || v === true ? null : (parseInlineList(v) ?? String(v).split(',')).map((x) => String(x).trim()).filter(Boolean));

async function studyCommand(cfg, sub, rest, flags) {
  const s = cfg.settings; const tz = s.timezone;
  requireStudy(s);
  const dryRun = !!flags['dry-run'];
  switch (sub) {
    case 'status': out(await studyData(cfg)); return;
    case 'scan': out(await scan(cfg, { days: flags.days && flags.days !== true ? Number(flags.days) : null, dryRun })); return;
    case 'sync': out(syncPlans(cfg, { dryRun })); return;
    case 'courses': {
      if (rest[0] === 'sync') { out(await syncCourses(cfg, { dryRun })); return; }
      out(listCourses(cfg)); return;
    }
    case 'sessions': {
      const from = formatLocal(parseWhen(flags.from || 'today', tz), tz); const to = formatLocal(parseWhen(flags.to || '+7d', tz), tz);
      const now = Date.now();
      const rows = findNotes(cfg, { type: 'study-plan' }).flatMap((p) => (Array.isArray(p.sessions) ? p.sessions : [])
        .filter((x) => x && x.start && String(x.start) >= from && String(x.start) < to)
        .map((x) => ({ ...x, status: effectiveStatus(x, now, tz), plan: p.title, plan_path: p.path, course: p.course })));
      out(rows.sort((a, b) => String(a.start).localeCompare(String(b.start)))); return;
    }
    case 'done':
    case 'missed': {
      const hit = findSession(cfg, rest[0]);
      if (!hit) throw new Error(`No study session with id or calendar UID "${rest[0]}". See \`sec study sessions\`.`);
      // set by hand: drop status_from so the time log never overrides it
      const sessions = hit.sessions.map((x, i) => { if (i !== hit.index) return x; const { status_from, ...rest } = x; return { ...rest, status: sub }; });
      setFields(cfg, hit.plan.path, { sessions });
      out({ updated: hit.plan.path, id: sessions[hit.index].id, status: sub }); return;
    }
    case 'booked': {
      // The event a calendar connector created for a session (plan --book on the connector backend).
      const id = rest[rest.length - 1]; const planRef = rest.slice(0, -1).join(' ');
      const uid = flags.uid && flags.uid !== true ? String(flags.uid).trim() : '';
      if (!id || !uid) throw new Error('Usage: study booked [<plan>] <session-id> --uid <event-id>');
      if (/[\r\n]/.test(uid) || uid.length > 512) throw new Error('--uid must be one line of text');
      // Only the connector backend books without a UID; on remote-ics the plan's UIDs are the
      // secretary's own events, and replacing one would detach the session (sync then cancels it).
      if (s.calendar_backend !== 'connector') throw new Error('study booked is for calendar_backend: connector. With remote-ics, `sec study plan --book` already records each event UID.');
      let hit = null;
      if (planRef) {
        const key = (v) => String(v || '').replace(/^\[\[|\]\]$/g, '').replace(/\.md$/, '').split('/').pop().toLowerCase();
        const plan = findNotes(cfg, { type: 'study-plan' }).find((p) => key(p.title) === key(planRef) || p.path === planRef);
        if (!plan) throw new Error(`No study plan matches "${planRef}". See \`sec find --type study-plan\`.`);
        const sessions = (Array.isArray(plan.sessions) ? plan.sessions : []).filter((x) => x && typeof x === 'object');
        const index = sessions.findIndex((x) => String(x.id) === id);
        if (index >= 0) hit = { plan, sessions, index };
      } else hit = findSession(cfg, id);
      if (!hit) throw new Error(`No study session with id "${id}". See \`sec study sessions\`.`);
      const prev = String(hit.sessions[hit.index].calendar_uid || '');
      if (prev && prev !== uid && !flags.force) throw new Error(`Session "${id}" is already linked to event "${prev}". Re-run with --force only if the user confirms it should point at "${uid}" instead.`);
      if (prev === uid) { out({ updated: null, id, calendar_uid: uid, unchanged: true }); return; }
      const sessions = hit.sessions.map((x, i) => (i === hit.index ? { ...x, calendar_uid: uid } : x));
      setFields(cfg, hit.plan.path, { sessions });
      logAction(cfg, { action: 'calendar_add', target: `${hit.plan.title} · ${sessions[hit.index].title}`, summary: `${sessions[hit.index].start} (study plan, connector)` });
      out({ updated: hit.plan.path, id: sessions[hit.index].id, calendar_uid: uid }); return;
    }
    case 'plan': {
      const ref = rest.join(' ');
      if (!ref) throw new Error('Usage: study plan <assessment> [--units "Unit 1, Unit 2"] [--book [--confirmed] [--publish]]');
      const a = findAssessment(cfg, ref);
      if (a && a.plan) throw new Error(`${a.title} already has a plan (${a.plan}). Use \`sec study reschedule\` to move missed sessions.`);
      const p = await proposePlan(cfg, ref, { units: listArg(flags.units) });
      // Optional engram: each block links to its engram session (matched by phase and order).
      const en = resolveEngramPlan(cfg, p.assessment, { id: typeof flags['engram-plan'] === 'string' ? flags['engram-plan'] : '' });
      const links = en ? mapSessions(p.sessions, en.plan.sessions).map((m) => (m ? sessionLink(en.eg, en.plan.id, m.id) : undefined)) : [];
      p.sessions.forEach((x, i) => { if (links[i]) x.description = withLink(x.description, links[i]); });
      const sessions = p.sessions.map((x, i) => ({ ...x, start: formatLocal(x.startMs, tz), end: formatLocal(x.endMs, tz), startMs: undefined, endMs: undefined, url: links[i] }));
      const base = { assessment: p.assessment.title, date: String(p.assessment.date), units: p.units, first_day: p.first_day, sessions, dropped: p.dropped, shortened: p.shortened, engram_plan: en ? en.plan.id : undefined, warnings: p.warnings };
      if (!flags.book) { out({ dry_run: true, ...base, next: 'Show the user these sessions, then re-run with --book (plus --confirmed once they say yes, if permission_manage_calendar is ask).' }); return; }
      const connector = s.calendar_backend === 'connector';
      if (!connector) requireRemoteIcs(cfg);
      if (!p.sessions.length) throw new Error('No free time before the exam for any session; nothing booked.');
      gate(cfg, 'manage_calendar', flags);
      const booked = p.sessions.map((x, i) => ({ id: x.id, phase: x.phase, title: x.title, summary: x.summary, calendar_uid: '', start: formatLocal(x.startMs, tz), minutes: x.minutes, status: 'planned', ...(links[i] ? { url: links[i] } : {}) }));
      let file = null; let bak = null;
      if (!connector) {
        const main = readMain(s, { create: true }); file = main.file;
        let next = main.text;
        p.sessions.forEach((x, i) => {
          booked[i].calendar_uid = newUid();
          next = addEvent(next, { uid: booked[i].calendar_uid, startMs: x.startMs, endMs: x.endMs, summary: x.summary, description: x.description });
        });
        bak = backup(file);
        writeMain(file, next);
        for (const b of booked) logAction(cfg, { action: 'calendar_add', target: `${p.assessment.title} · ${b.title}`, summary: `${b.start} (${b.minutes} min, study plan)` });
      } else logAction(cfg, { action: 'study_plan', target: p.assessment.title, summary: `${booked.length} sessions to create through the calendar connector` });
      const title = `${p.assessment.title} study plan`;
      const how = connector ? 'created through the calendar connector; `sec study booked` records each event ID' : 'booked by the secretary. The calendar holds the times; `sec study sync` copies moves back here';
      const body = `# ${title}\n\nStudy blocks for [[${p.assessment.title}]] (${String(p.assessment.date).replace('T', ' ')}), ${how}.\n\n${booked.map((b) => `- ${b.start.replace('T', ' ')} · ${b.title} (${b.minutes} min)`).join('\n')}\n${p.dropped.length ? `\nDidn't fit: ${p.dropped.join('; ')}.\n` : ''}`;
      const planFile = createNote(cfg, { type: 'study-plan', title, fields: { course: p.assessment.course, assessment: `[[${p.assessment.title}]]`, status: 'active', ...(en ? { engram_plan: en.plan.id } : {}), sessions: booked, dropped: p.dropped }, body });
      const planName = path.basename(planFile, '.md');
      setFields(cfg, p.assessment.path, { plan: `[[${planName}]]`, units: p.units });
      if (connector) {
        const events = p.sessions.map((x) => ({ session_id: x.id, title: x.summary, start: formatLocal(x.startMs, tz), end: formatLocal(x.endMs, tz), start_utc: new Date(x.startMs).toISOString(), end_utc: new Date(x.endMs).toISOString(), timezone: tz, description: x.description }));
        out({ booked: 0, plan: path.relative(cfg.vault, planFile), ...base, sessions: booked, events, next: 'Create each event with the calendar connector, then record its ID: sec study booked "<plan>" <session_id> --uid <event id>.' }); return;
      }
      const pub = afterWrite(cfg, flags, `study plan ${p.assessment.title}`);
      out({ booked: booked.length, plan: path.relative(cfg.vault, planFile), ...base, sessions: booked, file, backup: bak, published: pub ? pub.status === 0 : false }); return;
    }
    case 'reschedule': {
      const r = await planReschedule(cfg);
      const view = { moves: r.moves.map(({ startMs, endMs, plan_path, ...m }) => m), dropped: r.dropped };
      if (dryRun || (!r.moves.length && !r.dropped.length)) { out({ dry_run: dryRun || undefined, ...view }); return; }
      const calMoves = r.moves.filter((m) => m.calendar_uid);
      let file = null; let bak = null; const skipped = [];
      const connector = s.calendar_backend === 'connector';
      let calendarUpdates;
      if (calMoves.length && connector) {
        // Claude applies these with the calendar connector; the plan notes are updated here.
        gate(cfg, 'manage_calendar', flags);
        calendarUpdates = calMoves.map((m) => ({ session_id: m.id, calendar_uid: m.calendar_uid, title: m.summary || `${m.plan.replace(/ study plan$/, '')} · ${m.title}`, from: m.from, start: m.to, end: formatLocal(m.endMs, tz), start_utc: new Date(m.startMs).toISOString(), end_utc: new Date(m.endMs).toISOString(), timezone: tz }));
      } else if (calMoves.length) {
        requireRemoteIcs(cfg);
        gate(cfg, 'manage_calendar', flags);
        const main = readMain(s); file = main.file;
        let text = main.text;
        const events = parseCalendar(text).events;
        for (const m of calMoves) {
          const ev = events.find((e) => e.uid === m.calendar_uid && !e.recurrenceId);
          if (!ev || !ev.ours) { skipped.push({ ...m, startMs: undefined, endMs: undefined, plan_path: undefined, reason: ev ? 'not a secretary event' : 'event not in the calendar' }); continue; }
          text = rewriteEvent(text, m.calendar_uid, (e) => (e.recurrenceId ? e.raw : patchEventLines(e, { startMs: m.startMs, endMs: m.endMs })));
        }
        bak = backup(file);
        writeMain(file, text);
      }
      const byPlan = new Map();
      for (const m of r.moves) if (!skipped.some((x) => x.id === m.id)) (byPlan.get(m.plan_path) || byPlan.set(m.plan_path, []).get(m.plan_path)).push(m);
      for (const d of r.dropped) { const p = findSession(cfg, d.id); if (p) (byPlan.get(p.plan.path) || byPlan.set(p.plan.path, []).get(p.plan.path)); }
      for (const [planPath] of byPlan) {
        const note = findNotes(cfg, { type: 'study-plan' }).find((p) => p.path === planPath);
        const sessions = note.sessions.map((x) => {
          const m = r.moves.find((y) => y.id === x.id && !skipped.some((z) => z.id === y.id));
          const { status_from, ...rest } = x;
          if (m) { logAction(cfg, { action: 'calendar_update', target: `${note.title} · ${x.title}`, summary: `${m.from} → ${m.to} (rescheduled${connector && m.calendar_uid ? ', via connector' : ''})` }); return { ...rest, start: m.to, minutes: m.minutes, status: 'planned', rescheduled_from: m.from }; }
          if (r.dropped.some((d) => d.id === x.id)) return { ...rest, status: 'missed' };
          return x;
        });
        setFields(cfg, planPath, { sessions });
      }
      const pub = calMoves.length && !connector ? afterWrite(cfg, flags, 'reschedule study sessions') : null;
      out({ ...view, skipped, calendar_updates: calendarUpdates, next: calendarUpdates ? 'Move each event with the calendar connector (calendar_uid is its event ID) to start/end; the plan notes already have the new times.' : undefined, file: file || undefined, backup: bak || undefined, published: pub ? pub.status === 0 : false }); return;
    }
    case 'grade': {
      if (rest.length < 2) throw new Error('Usage: study grade <assessment> <score>[/<max>]  or  study grade <course> "<item>" <score>[/<max>]');
      const spec = rest[rest.length - 1]; const words = rest.slice(0, -1);
      const ref = words.join(' ');
      // "<course> <item>" as separate words, or one title like "CS101 Homework 3": the course part
      // is only needed to create a note for an item that has none yet.
      const pc = parseCourse(flags.course && flags.course !== true ? `${flags.course} ${ref}` : ref, s);
      const course = flags.course && flags.course !== true ? String(flags.course) : pc ? pc.code : null;
      const name = pc ? pc.rest : ref;
      const opt = (k) => (flags[k] === undefined || flags[k] === true ? undefined : flags[k]);
      const weight = opt('weight') === undefined ? undefined : Number(String(opt('weight')).replace(/%$/, ''));
      if (weight !== undefined && !(weight >= 0 && weight <= 100)) throw new Error('--weight must be a percentage from 0 to 100');
      const r = recordGrade(cfg, {
        ref, course, name, spec, max: opt('max') ?? null, category: opt('category'), weight,
        extraCredit: flags['extra-credit'] === undefined ? undefined : flags['extra-credit'] !== 'false', kind: opt('kind'), dryRun,
      });
      out(r); return;
    }
    case 'grades': {
      if (rest.length) { out(standingFor(cfg, rest.join(' '))); return; }
      out(allStandings(cfg)); return;
    }
    case 'whatif': {
      if (!rest.length) throw new Error('Usage: study whatif <course> [--target A-|85]');
      out(whatIf(standingFor(cfg, rest.join(' ')), flags.target === undefined || flags.target === true ? null : String(flags.target))); return;
    }
    case 'engram': return studyEngram(cfg, rest, flags);
    default: throw new Error('Usage: study status|scan|sync|courses [sync]|sessions|plan|booked|done|missed|reschedule|engram|grade|grades|whatif');
  }
}

// Claude Duet (lib/duet.mjs). Read-only: prints what to set up; never changes Duet, the
// session or the vault. Works before setup so it can say that setup comes first.
function duetCommand(sub, flags) {
  const cfg = loadConfig({ required: false });
  if (!cfg) {
    const msg = 'Secretary is not set up yet: run /secretary:setup (or `npx claude-secretary init`) first, then `sec duet setup`.';
    if (sub === 'setup' && flags.text) { console.log(msg); return; }
    out({ duet: 'off', ready: false, problems: [msg] }); return;
  }
  let plaid = null;
  try { plaid = plaidSummary(); } catch { /* reported by sec plaid status */ }
  if (sub === 'setup') {
    const r = duetSetup(cfg, { plugin: pluginState(), plaid, timeTracking: cfg.settings.time_tracking !== false });
    if (flags.text) console.log(r.text); else out(r);
    return;
  }
  if (!sub || sub === 'status') { out(duetStatus(cfg, { plaid })); return; }
  throw new Error('Usage: duet setup [--text] | duet status | duet log <job> [--summary S] [--status S]');
}

// Optional engram app (lib/engram.mjs). Read-only toward engram; the only writes are our own
// calendar events (gated like any calendar write) and the plan note.
async function studyEngram(cfg, rest, flags) {
  const s = cfg.settings;
  const [what, ...words] = rest;
  if (what === 'status' || !what) {
    const eg = detectEngram(s);
    if (!eg) { out({ detected: false, engram_home: s.engram_home || 'auto', note: 'engram is optional. Not found (engram_home, $ENGRAM_CONFIG or ~/.engram.json), so sessions have no engram links and the Study tab hides reviews and practice scores.' }); return; }
    const ov = await engramOverview(eg);
    out({ detected: true, home: eg.home, data: eg.data, url: eg.url, live: ov.live.live, reviews_due: ov.live.reviews_due, plans: ov.view }); return;
  }
  if (what !== 'link') throw new Error('Usage: study engram status | study engram link <assessment> [--engram-plan ID] [--dry-run] [--confirmed] [--publish]');
  const ref = words.join(' ');
  const a = ref ? findAssessment(cfg, ref) : null;
  if (!a) throw new Error(`No assessment note matches "${ref}". See \`sec find --type assessment\`.`);
  const note = a.plan ? findNotes(cfg, { type: 'study-plan' }).find((n) => n.title === String(a.plan).replace(/^\[\[|\]\]$/g, '')) : null;
  if (!note) throw new Error(`${a.title} has no study plan yet. Book one with \`sec study plan "${a.title}" --book\` (links are added then).`);
  const en = resolveEngramPlan(cfg, a, { id: typeof flags['engram-plan'] === 'string' ? flags['engram-plan'] : '', planNote: note });
  if (!en) throw new Error(`No engram plan matches ${a.title} (same course and exam title or date). Pass --engram-plan <id>; \`sec study engram status\` lists them.`);
  const sessions = (Array.isArray(note.sessions) ? note.sessions : []).filter((x) => x && typeof x === 'object');
  const mapped = mapSessions(sessions.map((x) => ({ phase: String(x.phase || '') })), en.plan.sessions);
  const next = sessions.map((x, i) => (mapped[i] ? { ...x, url: sessionLink(en.eg, en.plan.id, mapped[i].id) } : x));
  const linked = next.filter((x) => x.url).map((x) => ({ id: x.id, title: x.title, start: x.start, url: x.url }));
  const patches = []; const skipped = [];
  let text = null; let file = null;
  if (s.calendar_backend === 'remote-ics') {
    const main = readMain(s, { create: true }); file = main.file; text = main.text;
    const events = parseCalendar(text).events;
    for (const x of next) {
      if (!x.url || !x.calendar_uid) continue;
      const ev = events.find((e) => e.uid === String(x.calendar_uid) && !e.recurrenceId);
      if (!ev) { skipped.push({ id: x.id, reason: 'event not in the calendar' }); continue; }
      if (!ev.ours) { skipped.push({ id: x.id, reason: 'not a secretary event' }); continue; }
      if (String(ev.description || '').includes(x.url)) continue;
      patches.push({ id: x.id, uid: ev.uid, title: x.title, description: withLink(ev.description, x.url) });
    }
  }
  const view = { assessment: a.title, plan: note.path, engram_plan: en.plan.id, linked, calendar_updates: patches.map(({ id, title }) => ({ id, title })), skipped,
    calendar: s.calendar_backend === 'remote-ics' ? undefined : 'connector: the plan note gets the links; add them to the events\' descriptions with the calendar connector (gated by the hook) if the user wants them there.' };
  if (flags['dry-run']) { out({ dry_run: true, ...view }); return; }
  let bak = null; let pub = null;
  if (patches.length) {
    gate(cfg, 'manage_calendar', flags);
    for (const pch of patches) text = rewriteEvent(text, pch.uid, (e) => (e.recurrenceId ? e.raw : patchEventLines(e, { description: pch.description })));
    bak = backup(file);
    writeMain(file, text);
    for (const pch of patches) logAction(cfg, { action: 'calendar_update', target: `${note.title} · ${pch.title}`, summary: 'added the engram session link' });
    pub = afterWrite(cfg, flags, `engram links ${a.title}`);
  }
  setFields(cfg, note.path, { engram_plan: en.plan.id, sessions: next });
  out({ ...view, file: patches.length ? file : undefined, backup: bak || undefined, published: pub ? pub.status === 0 : false });
}

main().catch((e) => {
  if (e.message) process.stderr.write(`${e.exitCode ? '' : 'error: '}${e.message}\n`);
  process.exit(e.exitCode || 1);
});
