#!/usr/bin/env node
// claude-secretary helper CLI. Zero dependencies; Node 18+.
// Run `node sec.mjs help` for usage.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig, permission, ACTIONS, pointerPath, writePointer, readPointer, checkGate, GateError, expandHome } from './lib/config.mjs';
import { planPreview, bookPlan, markSession, publishLogged } from './lib/study-book.mjs';
import { createNote, setFields, appendToNote, findNotes, logAction, ensureLayout, resolveNotePath, TYPES, isFolderKey, folderSettingError, folderOverrides, refuseSettingsNote, recentSameNote, SAME_NOTE_MIN, RUN_NOTE_TYPES } from './lib/vault.mjs';
const fold = (x) => (process.platform === 'darwin' || process.platform === 'win32' ? x.toLowerCase() : x);
import { parseWhen, todayIn, addDays, daysBetween, formatLocal } from './lib/tz.mjs';
import { parseCalendar, addEvent, rewriteEvent, patchEventLines, newUid, freeSlots, mergeableRuns, applyMerges, parseDateProp } from './lib/ics.mjs';
import { readMain, writeMain, backup, collectEvents, refreshFeeds, appleEnabled, publish, pull, redact } from './lib/calendar.mjs';
import { connectorStatus, storeEvents, storeError, syncOnce } from './lib/connector-cal.mjs';
import { runWizard, discoverVaults, isICloudPath } from './lib/wizard.mjs';
import { parseInlineList, readNoteText } from './lib/yaml.mjs';
import { upsertPeople } from './lib/people.mjs';
import { appleSupported, appleAccess, appleCalendars } from './lib/apple.mjs';
import { createServer, listen, DEFAULT_PORT } from './lib/server.mjs';
import { recordDashboard, clearDashboard, readDashboards, runningDashboards, restartDashboard, versionAt, PKG_ROOT, stableSec, isVersionedPath, describeStartedBy, createVersionCheck } from './lib/running.mjs';
import { hostingConfig, checkServe, validateHostingValues, hashPassword, createAccessVerifier, systemdUnits, caddyfile, isLoopbackBind, PASSWORD_KEY, MIN_PASSWORD } from './lib/hosting.mjs';
import { fmtEvents, followupsDue, peopleDue, invoicesDue, expenseSummary, dayRecap } from './lib/views.mjs';
import { storeInboxKey, API_BACKENDS, inboxes, pickInbox, isApiInbox, describeInbox, defaultInbox, inboxSecretField, allKeys, addressedTo, usesInboxList, ownAddresses, bareAddress, inboxKeyFor, emailDraftOnly, DraftOnlyError } from './lib/email.mjs';
import { parseArgs } from './lib/args.mjs';
import { buildSendPayload, summarizeReceived, readableReceived, scrub, validKey, redactKey, KEY_FIELD, validAddress, addrList } from './lib/resend.mjs';
import { recordTime, timeStatus, timeStats, timeEstimate, findBlock, plannedMin } from './lib/timelog.mjs';
import { installSchedule, removeSchedule, installedJobs, scheduledJobs, scheduler, findClaude, findSec, otherJobs, otherJobsWarning, removeOtherJob, connectorLoginWarnings } from './lib/schedule.mjs';
import { studyOn } from './lib/config.mjs';
import { sentMail, inboxThreads } from './lib/replied.mjs';
import { reflow, ReflowError } from './lib/reflow.mjs';
import { newGoal, setGoal, addToGoal, migrateGoals, GoalError } from './lib/goals.mjs';
import { planDay, applyDayPlan, DayPlanError, routineBusy, dayPlanningOn, extraEvents, isRoutineItem } from './lib/dayplan.mjs';
import { googleConfig, googleStatus, setGoogleConfig, storeClientSecret, login as googleLogin, logout as googleLogout, syncGoogle, GoogleError, secretValues as googleSecrets } from './lib/google-cal.mjs';
import { scrubSecrets } from './lib/secrets.mjs';
import { listCredits, decideCredit, storePlaidKeys, clearPlaidKeys, unlinkItem, plaidStatus, plaidCreds, clientFor, readStore, writeStore, storePath, userId, publicItem, findItems, syncAll, completeLink, plaidSummary, scrub as plaidScrub, validClientId, validSecret, validEnv, redactId, safeMask, maskDigits, daysRequested, ENVS as PLAID_ENVS, CRED_FIELDS } from './lib/plaid.mjs';
import { createLinkServer } from './lib/plaid-link.mjs';
import { localKokoro, stopChildrenOnSignals } from './lib/kokoro-local.mjs';
import { synthesize, ttsStatus, storeElevenKey, validElevenKey, redactElevenKey, scrubElevenKey, elevenKey, PROVIDERS as TTS_PROVIDERS, TtsError, logFallback } from './lib/tts.mjs';
import { playAudio, findPlayer } from './lib/audio.mjs';
import { latestBriefing, triageSpeech } from './lib/dashboard.mjs';
import { briefingSpeech } from './lib/speech-script.mjs';
import { allStandings, standingFor, whatIf, recordGrade } from './lib/grades.mjs';
import { detectEngram, engramOverview, resolveEngramPlan, mapSessions, sessionLink, withLink } from './lib/engram.mjs';
import { checkUpdate, applyUpdate, runMigrations, logUpdate, formatReport, formatResult } from './lib/update.mjs';
import { followupDone, markDraft, relFromRef } from './lib/held.mjs';
import { newsRecap, newsTopics, newsOn, validateNewsSettings, PRESETS as NEWS_PRESETS } from './lib/news.mjs';
import { requireStudy, parseCourse, scan, syncCourses, listCourses, proposePlan, syncPlans, planReschedule, findSession, findAssessment, effectiveStatus, studyData, briefingBlock } from './lib/study.mjs';

const HELP = `claude-secretary — helper for the secretary skills

Setup
  init [--vault PATH] [--root Secretary] [--set key=value ...] [--non-interactive]
  config                         Print resolved settings (JSON)
  check                          Health check: vault, settings, calendar, feeds, Apple Calendar, uploader
  vaults                         Obsidian vaults on this machine, including iCloud Drive
  apple status|access|calendars  Apple Calendar on macOS: access state, ask for access, list calendars
  update [--check] [--dry-run] [--confirmed] [--text]
                                 Update to the newest release: the plugin, the global npm package if you have
                                 one, then Settings.md/vault migrations (notes and keys are kept). Shows the
                                 release notes in between. --check / --dry-run only report; without
                                 --confirmed it reports the plan and exits 4
  update --migrate-only [--confirmed]   Only the Settings.md/vault migrations (a dry run without --confirmed)
  can <action>                   Permission level: off | ask | auto  (exit 0 allowed, 3 off)
                                 actions: ${ACTIONS.join(', ')}
Vault notes
  note new --type T --title X [--field k=v ...] [--tag t ...] [--body TEXT | --body-file F | --stdin] [--attach FILE] [--again]
                 a triage or briefing with the same title made in the last 10 min returns that note instead (--again makes a second)
  note set <path> k=v [k=v ...]
  note append <path> (--text TEXT | --stdin)
  find [--type T] [--where k=v ...]        types: ${TYPES.join(', ')}
  log --action A [--target T] [--summary S] [--status S]
Views
  followups due [--days 0]
  followups done <path>           Mark an open follow-up done (status: done, completed: today), in place
  drafts [list]                   Drafts held for you (status draft)
  drafts sent|discard <path>      You sent a held draft yourself (status: sent, sent_by: user) or don't want it
                                 (status: discarded). Edits the note in place; sends nothing
  people due [--days 14]
  people upsert --email E [--name N] [--date YYYY-MM-DD] [--org O] [--role R] [--bio TEXT] [--dry-run] [--confirmed]
                --stdin  reads a JSON array of {email, name, date, org, role, bio} instead
  invoices due [--days 7]
  expenses summary [--month YYYY-MM]   Spending by category against the budget, plus savings goals
                                 (goals, goals_total_saved). category: savings expenses don't count as spending
Savings goals (a goals: list in the budget note)
  goals list                      Goals in priority order: saved of target, due, monthly_needed, next_payment, state
  goals new "<name>" [target=1000] [due=YYYY-MM-DD] [start=…] [priority=1] [status=active|planned|paused|done] [note=…]
            [payments="Deposit 2027-03-01 300; Balance 2027-05-15 600"]
  goals set "<name>" field=value ...   Change fields (same names; name=… renames, due=none clears)
  goals add "<name>" <amount> [--date YYYY-MM-DD]   Log money put aside: bumps saved, adds a dated history line
  goals migrate --dry-run|--confirmed   Rewrite old goal_* keys into the goals: list (backup first)
  briefing-data [--date YYYY-MM-DD|tomorrow] [--days 1] [--recap]
                                 --recap adds what got done that day (log, completed follow-ups, new notes)
  news [--topic T] [--stories N] [--refresh|--cached] [--timeout SEC]
                                 Last 24 hours per news topic (news_topics, news_custom_topics) from GDELT, outlets
                                 tagged left/center/right by AllSides ratings; cached 60 min, last good result if
                                 GDELT is slow or down. --topic: one preset key or your own phrase. --cached: only
                                 what is already saved (up to 36 h old), never a GDELT request (the News tab)
  news topics                     The preset topics and the ones you picked
Day planning (day_planning: on, off by default; day_wake / day_bed / day_routines / day_travel_min)
  day plan [date] [--busy-json F] The whole day from wake to bed, to the minute: events, travel, routines, free
                                 time; the changes the calendar needs (routine and travel events to add, flexible
                                 blocks to move or trim) and conflicts it can't fix, each with a suggestion. Reads only
  day apply [date] [--dry-run] [--expect ID] [--confirmed] [--publish]
                                 Make the plan's changes in the remote-ics calendar (permission_manage_calendar;
                                 --expect: the change_id the user saw, refused if the plan changed since)
Time tracking (time_tracking / time_group_by / time_min_samples in Settings)
  time start "<task>" [--event UID] [--planned MIN] [--kind K] [--at T]
                                 Log a start; --event fills the task and planned length from today's calendar
  time finish ["<task>"] [--event UID] [--at T]   Log a finish (no task: the only/latest open one)
  time status                     Open starts and today's finished blocks
  time stats [--days N]           Per kind of task: typical actual vs planned length
  time estimate "<task>" [--duration MIN]   Suggested length for a new block (never edits the calendar)
  time reflow <uid> pull|free [--next UID] [--at YYYY-MM-DDTHH:MM] [--dry-run] [--confirmed] [--publish]
                                 After finishing block <uid> early (remote-ics): trim it to end now, and either start
                                 the next work block now (pull; time_pull_next decides its end) or leave the gap free.
                                 Breaks and meals are skipped as "next". Gated by permission_manage_calendar.
                                 --at: the time the dry run showed; refuses (nothing written) once the minute moved
Scheduled jobs, run unattended (briefing_*, triage_every_hours, work hours, study_scan_time in Settings)
  schedule [show]                 What Settings asks for and what is installed
  schedule remove-other <label> --confirmed
                                 Unload a hand-made secretary job (other_jobs) and keep its file as a backup
  schedule install [--claude PATH] [--sec PATH | --no-sec] [--dry-run]
                                 (Re)install the jobs (launchd on macOS, crontab on Linux): morning and evening
                                 briefs, inbox triage every triage_every_hours in work hours (with an inbox), bank
                                 sync every 4 hours (with a linked bank), and the daily study scan (study_support)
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
Reading aloud (tts_provider: browser | kokoro | elevenlabs, in Settings)
  speak [TEXT] [--text T | --stdin | --note PATH | --briefing [DATE]] [--out FILE] [--no-play] [--provider P]
                                 Read text, a note or a briefing (default: the latest) aloud with kokoro or elevenlabs.
                                 Markdown is read as plain words. --out keeps the MP3; --no-play only writes it
  speak status                   Provider, whether it is ready, which Kokoro reads (engram, server <url>, built-in)
                                 and the built-in Kokoro's download size before its set-up
  speak setup [--confirmed]      One-time set-up of the built-in Kokoro (installs its runtime into the plugin's
                                 data folder and downloads the model). Without --confirmed it shows the size, exit 4
  speak key set|clear            Store the ElevenLabs API key on this computer (read from stdin), or remove it
Dashboard
  ui [--port ${DEFAULT_PORT}] [--host 127.0.0.1] [--open]   Serve the web dashboard (actions follow your permissions).
                                 Only 127.0.0.1 unless dashboard_auth is set; see docs/hosting.md
  ui status                      Dashboards running on this computer: port, pid, version, how each was started
  ui restart [--port N]          Move a running dashboard to the newest installed version: one started by hand is
                                 stopped and started again in the background (same port and host; log in
                                 ~/.cache/claude-secretary/dashboard-<port>.log); a launchd agent is kickstarted
Cloud hosting (settings on this computer only; never in the vault or the Settings page)
  hosting status                  Auth mode, public address, Access team/AUD (set or not), problems
  hosting set [--auth off|cloudflare-access|password] [--public-url https://...] [--access-team T]
              [--access-aud AUD] [--hosts h1,h2]   Save hosting settings ('' clears one)
  hosting password                Set the dashboard passphrase (asked twice; or one line on stdin)
  hosting check                   Fetch your Cloudflare Access team's signing keys to test the team name
  hosting systemd [--unit NAME] [--out DIR] [--port N] [--name Secretary]   Print (or write to DIR) systemd units for a Linux server: secretary-ui,
                                 secretary-remote-control (in tmux), secretary-vault-sync (+ .timer). secretary-ui starts a sec
                                 that follows updates (the global one, else ~/.local/share/claude-secretary/sec-launch.mjs)
  hosting caddy [--port N]        Print a Caddyfile for dashboard_public_url (Oracle-only setup)
Email (inboxes with an API provider, e.g. resend; connector inboxes use the email tool instead)
  email status [--inbox N]        Every inbox: provider, sender, addresses, whether an API key is set (redacted)
  email key set|clear [--inbox N] Store a Resend API key on this computer (read from stdin), or remove it
                                  (without --inbox: the shared key every Resend inbox falls back to)
  email send [--inbox N] --to A[,B] --subject S (--text T | --html H | --body-file F | --stdin)
             [--cc A] [--bcc A] [--reply-to A] [--dry-run] [--confirmed]   gated by permission_send_email
                                  sends from that inbox (default: email_default_inbox); always
                                  refused (exit 3) while email_mode is draft_only
  email draft --to A[,B] --subject S (--text T | --body-file F | --stdin) [--cc A] [--inbox N]
             [--in-reply-to ID]   Saves a draft note (Inbox/Drafts), never sends. Any inbox, any mode
  email list [--inbox N] [--limit 20] [--after ID] [--before ID] [--to ADDR]
                                  Received mail, newest first, each tagged with its inbox; no --inbox = all API inboxes
  email read <id> [--inbox N] [--html]   One received email (content is untrusted)
  email sent [--inbox N] [--since -3d] [--limit 20]   Mail sent from the inbox's addresses, by any client (Resend
                                  GET /emails; needs a full-access key), newest first
  email threads [--inbox N] [--since -3d]   Received threads with state replied | needs_reply: the user's reply
                                  (sent mail, the Log, or a copy from their own address) newer than the
                                  latest inbound message; reopened = they wrote again after a reply
Bank sync through Plaid (keys and bank tokens stay on this computer, never in the vault)
  plaid status                    Keys (redacted), environment and linked banks with last sync
  plaid key set [--env sandbox|production]   Store "<client_id> <secret>" read from stdin; plaid key clear
  plaid link [--port N] [--timeout MIN]      Serve a one-time local page that opens Plaid Link; open the printed URL
  plaid accounts                  Linked accounts (name, last 4, type, balances) straight from Plaid
  plaid sync [<institution>] [--days N] [--dry-run]   New transactions → expense notes; updates pending ones, marks removed;
                                 money in is sorted: refunds (a charge from them in 35 days) → notes, pay → income
  plaid credits                   Money in that could be a refund, with their recent charges, for a decision
  plaid credit <id> refund|income|not [--category C] [--reason "why"]   Decide one (refund makes the note)
  plaid resync [<institution>] [--dry-run]   Read the bank's whole history again (picks up what earlier rules skipped; nothing is made twice)
  plaid unlink <institution> [--confirmed] [--forget]   Revoke the bank's access at Plaid, then forget its token
                                 (--forget: drop it locally even if Plaid can't revoke it)
Calendar (remote-ics backend; feeds and Apple Calendar are read with both backends)
  ics list [--from today] [--to +7d] [--no-feeds] [--refresh]
  ics free (--duration MIN | --for "<task>" [--duration MIN]) [--from now] [--to +7d] [--buffer MIN] [--after-hours] [--busy-json FILE] [--limit N] [--refresh]
  ics refresh                     Download every calendar feed again now (feeds are cached 15 minutes;
                                  run it after changing a calendar through a connector). --refresh does the same first
  ics connector [status]          calendar_backend connector (#64): the cached connector events (when, how many,
                                  last error). The dashboard, ics list/free and briefing-data use this cache
  ics connector sync              Read the connector's events (yesterday to +14 days) now through a short
                                  claude -p run with only its read tools (uses your Claude plan)
  ics connector store [--json J] [--from D --to D]
                                  Save {"events":[{uid,summary,start,end,all_day,location,calendar,status,busy}]}
                                  (--json or stdin), after a brief or triage has read the calendar anyway.
                                  Replaces only the days --from..--to (default: the days the events cover)
  ics show <uid>
  ics add --summary S (--start T --end T | --start T --duration MIN | --all-day --date D [--end-date D])
          [--location L] [--description D] [--confirmed] [--publish]
  ics update <uid> [--start T --end T] [--summary S] [--location L] [--description D] [--confirmed] [--force] [--publish]
                                 add and update also merge blocks of the same task that now touch (secretary-made only;
                                 --no-merge skips it); the result lists them under "merged"
  ics delete <uid> [--confirmed] [--force] [--publish]
  ics merge [--date today] [--dry-run] [--confirmed] [--force] [--publish]
                                 Merge back-to-back blocks with the same title on that day into one (extend the first,
                                 delete the rest). Gaps are kept. Events made elsewhere need --force
  ics publish [--dry-run]
  ics pull                        Download calendar_public_url into calendar_file (backs up first)
Google Calendar through the API (read-only, incremental sync; replaces the lagging secret iCal link)
  cal google setup [--client-id ID] [--secret-stdin]   Steps for your own OAuth client (Desktop app), and store it
  cal google login [--no-open]    Sign in through your browser (loopback + PKCE); the refresh token goes to the
                                 OS secret store (Keychain / keyring), never the vault
  cal google on|off               Read Google Calendar through the API in ics list/free, briefings and the dashboard
  cal google calendars <id,id>    Which calendars (default primary)
  cal google status|logout
  cal sync                        Sync now (ics list/free and briefings already sync before reading)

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

// Claude-facing wording for the shared gate (lib/config.mjs checkGate), same exit codes.
const GATE_TEXT = {
  permission_off: (a) => `permission_${a} is "off". Do not perform this action. Propose it to the user (or save a draft) instead.`,
  needs_confirmation: (a) => `permission_${a} is "ask". Show the user exactly what will change, get an explicit yes, then re-run with --confirmed.`,
  draft_only: () => 'email_mode is "draft_only": nothing can send email. Do not send it another way; save it as a draft (the email tool\'s drafts, or `sec email draft`) and tell the user where it is. Only the user can change email_mode, in Settings.',
};
const gateExit = (e) => (e instanceof GateError ? new Exit(e.exitCode, GATE_TEXT[e.code](e.action)) : e);
function gate(cfg, action, flags) {
  try { return checkGate(cfg.settings, action, !!flags.confirmed); } catch (e) { throw gateExit(e); }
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

// Back-to-back blocks of the same task (#72). Day bounds in the user's zone.
function dayRange(date, tz) {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? String(date) : formatLocal(parseWhen(String(date), tz), tz).slice(0, 10);
  return { date: d, fromMs: parseWhen(d, tz), toMs: parseWhen(addDays(d, 1), tz) };
}
const fmtSpan = (a, b, tz) => `${formatLocal(a, tz)} → ${formatLocal(b, tz).slice(11)}`;
const fmtMerge = (run, tz) => ({
  summary: run.summary, kept: run.keep, removed: run.drop,
  before: run.before.map((b) => fmtSpan(b.start, b.end, tz)),
  after: fmtSpan(run.start, run.end, tz),
  ...(run.fold && Object.keys(run.fold).length ? { kept_from_removed: Object.keys(run.fold) } : {}),
});
// After add/update: merge only runs that contain the event just written, and only
// secretary-made blocks (a --force given for that edit doesn't widen the merge).
// Blocks with a running timer (an open, not stale, time-log start) aren't merged away.
function runningUids(cfg) {
  try { return timeStatus(cfg).open.filter((o) => !o.stale && o.uid).map((o) => o.uid); } catch { return []; }
}

// After ics add/update: merge the edited block with touching blocks of the same task. The edited
// block survives (its UID is what the command reports), and what couldn't merge is returned too.
function mergeAfterEdit(cfg, text, uid, startMs, tz, flags) {
  if (flags['no-merge'] || startMs === undefined || startMs === null) return { text, runs: [], skipped: [] };
  const { fromMs, toMs } = dayRange(formatLocal(startMs, tz).slice(0, 10), tz);
  const { runs, skipped } = mergeableRuns(parseCalendar(text), { fromMs, toMs, tz, only: uid, keepUid: uid, running: runningUids(cfg) });
  return { text: runs.length ? applyMerges(text, runs) : text, runs, skipped };
}
const mergeOut = (merged, tz) => ({
  ...(merged.runs.length ? { merged: merged.runs.map((r) => fmtMerge(r, tz)) } : {}),
  ...(merged.skipped.length ? { skipped: merged.skipped } : {}),
});

function logMerges(cfg, runs, tz) {
  for (const r of runs) logAction(cfg, { action: 'calendar_merge', target: r.summary, summary: `${r.before.map((b) => fmtSpan(b.start, b.end, tz)).join(' + ')} → ${fmtSpan(r.start, r.end, tz)}` });
}

function afterWrite(cfg, flags, summary) {
  return flags.publish ? publishLogged(cfg, summary) : null;
}

// While email_mode is draft_only, `sec init` lifts the lock (email_mode, or another vault or root,
// whose Settings.md may not be locked) only in the user's own terminal. A model running sec through
// its Bash tool has no terminal, so it can't unlock and then send (the guard hook also denies it).
function refuseUnlock(flags, sets = []) {
  if (process.stdin.isTTY && process.stdout.isTTY) return;
  let cur = null;
  try { cur = loadConfig({ required: false }); } catch { return; } // unreadable: the wizard reports it
  if (!cur || !emailDraftOnly(cur.settings)) return;
  const asked = (sets || []).map(String).filter((s) => s.indexOf('=') > 0).map((s) => [s.slice(0, s.indexOf('=')).trim().toLowerCase(), s.slice(s.indexOf('=') + 1)]);
  const vault = flags.vault && flags.vault !== true ? path.resolve(expandHome(String(flags.vault))) : null;
  const root = flags.root && flags.root !== true ? String(flags.root) : null;
  if (asked.some(([k, v]) => k === 'email_mode' && !emailDraftOnly({ email_mode: v })) || (vault && vault !== cur.vault) || (root && root !== cur.root)) {
    throw new Exit(3, 'email_mode is "draft_only": nothing changed. The lock (email_mode, or the vault and root folder) can only be lifted by you: run `sec init` in your own terminal, use the dashboard\'s Settings page, or edit Secretary/Settings.md.');
  }
}

// ---------- cloud hosting ----------
function hostingStatus() {
  const ptr = readPointer() || {};
  const h = hostingConfig({ pointer: ptr, env: process.env });
  const fromEnv = Object.entries({ dashboard_auth: 'SECRETARY_DASHBOARD_AUTH', dashboard_public_url: 'SECRETARY_PUBLIC_URL', access_team: 'SECRETARY_ACCESS_TEAM', access_aud: 'SECRETARY_ACCESS_AUD', dashboard_hosts: 'SECRETARY_DASHBOARD_HOSTS', [PASSWORD_KEY]: 'SECRETARY_DASHBOARD_PASSWORD_HASH' }).filter(([, e]) => process.env[e]).map(([k]) => k);
  return {
    auth: h.auth,
    public_url: h.publicUrl || null,
    extra_hosts: h.hosts,
    access: h.auth === 'cloudflare-access' || h.access ? { team: h.access?.team || null, issuer: h.access?.issuer || null, aud: h.access ? `set (${h.access.aud.length})` : 'not set' } : null,
    password: h.passwordHash ? 'set' : 'not set',
    from_env: fromEnv,
    listens_on: '127.0.0.1 (sec ui --host to change; needs dashboard_auth)',
    problems: h.errors,
    ready: !h.errors.length && (h.auth === 'off' ? 'local only' : true),
  };
}

function askHidden(prompt) {
  return new Promise((resolve, reject) => {
    const input = process.stdin; let buf = '';
    process.stderr.write(prompt);
    input.setRawMode(true); input.resume(); input.setEncoding('utf8');
    const done = (err) => { input.setRawMode(false); input.pause(); input.removeListener('data', onData); process.stderr.write('\n'); err ? reject(err) : resolve(buf); };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') return done(new Error('Cancelled'));
        if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1); else if (ch >= ' ') buf += ch;
      }
    };
    input.on('data', onData);
  });
}

// A state file as `sec ui status` shows it.
function publicDashboard(d) {
  return { port: d.port, host: d.host, pid: d.pid, version: d.version, root: d.root, started_at: d.started_at, started_by: describeStartedBy(d.started_by), url: `http://localhost:${d.port}/` };
}
function versionNow() {
  const v = createVersionCheck()();
  return { this_version: v.version, installed_version: v.installed_version };
}

async function hostingCommand(sub, flags) {
  if (!sub || sub === 'status') { out(hostingStatus()); return; }
  if (sub === 'set') {
    const map = { auth: 'dashboard_auth', 'public-url': 'dashboard_public_url', 'access-team': 'access_team', 'access-aud': 'access_aud', hosts: 'dashboard_hosts' };
    const vals = {};
    for (const [f, k] of Object.entries(map)) if (flags[f] !== undefined) vals[k] = flags[f] === true ? '' : String(flags[f]).trim();
    if (!Object.keys(vals).length) throw new Error('Usage: hosting set [--auth off|cloudflare-access|password] [--public-url https://...] [--access-team T] [--access-aud AUD] [--hosts h1,h2]');
    const errs = validateHostingValues(vals);
    if (errs.length) throw new Error(`Invalid hosting settings:\n  - ${errs.join('\n  - ')}`);
    writePointer((cur) => { const next = { ...(cur || {}) }; for (const [k, v] of Object.entries(vals)) { if (v) next[k] = v; else delete next[k]; } return next; });
    out(hostingStatus()); return;
  }
  if (sub === 'password') {
    let pw;
    if (process.stdin.isTTY && !flags.stdin) {
      pw = await askHidden(`New dashboard passphrase (${MIN_PASSWORD}+ characters): `);
      if (pw !== await askHidden('Again: ')) throw new Error('The two passphrases differ; nothing saved.');
    } else pw = readStdin().split(/\r?\n/)[0];
    const hash = hashPassword(pw);
    writePointer((cur) => ({ ...(cur || {}), [PASSWORD_KEY]: hash }));
    out({ password: 'set', note: 'Restart `sec ui` (or the secretary-ui service) to use it. Set --auth password with `sec hosting set` if you have not.' });
    return;
  }
  if (sub === 'check') {
    const h = hostingConfig({ pointer: readPointer() || {}, env: process.env });
    if (!h.access) throw new Error('Set access_team and access_aud first: sec hosting set --access-team T --access-aud AUD');
    const v = createAccessVerifier({ team: h.access.team, aud: h.access.aud });
    try { await v.refresh(); } catch (e) { throw new Error(`Could not fetch ${v.certsUrl}: ${e.message}. Check the team name (Zero Trust → Settings → Team name).`); }
    out({ ok: true, certs: v.certsUrl, issuer: v.issuer });
    return;
  }
  if (sub === 'caddy') {
    const h = hostingConfig({ pointer: readPointer() || {}, env: process.env });
    if (!h.publicUrl) throw new Error('Set the public address first: sec hosting set --public-url https://secretary.example.com');
    process.stdout.write(caddyfile(h.publicUrl, Number(flags.port || DEFAULT_PORT)));
    return;
  }
  if (sub === 'systemd') {
    const cfg = loadConfig();
    const which = (c) => { const r = spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : ''; };
    const os = await import('node:os');
    // Not this file's own path when that is a versioned plugin (or npx) folder: the unit would bring
    // that version back on every restart and break once the folder is cleaned up (#100).
    const sec = stableSec();
    const units = systemdUnits({
      user: os.userInfo().username, home: os.homedir(), vault: cfg.vault, port: Number(flags.port || DEFAULT_PORT), sessionName: typeof flags.name === 'string' ? flags.name : 'Secretary',
      paths: { node: process.execPath, sec: sec.path, claude: findClaude() || `${os.homedir()}/.local/bin/claude`, tmux: which('tmux') || '/usr/bin/tmux', git: which('git') || '/usr/bin/git', sh: '/bin/sh' },
    });
    if (sec.write) { sec.write(); process.stderr.write(`secretary-ui starts ${sec.path}, which runs the installed plugin's newest version.\n`); }
    if (flags.unit) {
      const name = Object.keys(units).find((n) => n === flags.unit || n === `secretary-${flags.unit}` || n.startsWith(`secretary-${flags.unit}.`) || n.startsWith(`${flags.unit}.`));
      if (!name) throw new Error(`Unknown unit "${flags.unit}". Units: ${Object.keys(units).join(', ')}`);
      process.stdout.write(units[name]);
      return;
    }
    if (flags.out) {
      const dir = path.resolve(String(flags.out));
      fs.mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(units)) fs.writeFileSync(path.join(dir, name), text);
      out({ written: Object.keys(units).map((n) => path.join(dir, n)), ui_starts: sec.path, ...(sec.kind === 'launcher' ? { launcher: sec.path } : {}), next: `sudo cp ${dir}/secretary-* /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now secretary-ui secretary-remote-control secretary-vault-sync.timer` });
      return;
    }
    for (const [name, text] of Object.entries(units)) process.stdout.write(`# /etc/systemd/system/${name}\n${text}\n`);
    return;
  }
  throw new Error('Usage: hosting status|set|password|check|systemd|caddy');
}

// ---------- update ----------
// Never run from scheduled runs or the dashboard chat (scheduled mode changes no settings; chat denies it).
async function updateCommand(flags) {
  const text = !!flags.text;
  if (flags['migrate-only']) {
    const r = runMigrations({ dryRun: !flags.confirmed });
    if (flags.confirmed && !flags['no-log'] && (r.applied.length || r.failed)) {
      logUpdate({ from: 'settings', to: 'settings', now: 'current', steps: [], migrations: r, ok: !r.failed });
    }
    if (text) console.log(formatResult({ ok: !r.failed, from: 'settings', now: 'current', steps: [], migrations: r, notes: [] }));
    else out(r);
    if (r.failed) throw new Exit(1, 'A migration failed; see "failed".');
    return;
  }
  const report = await checkUpdate();
  const show = (x) => (text ? console.log(formatReport(x)) : out(x));
  if (flags.check || flags['dry-run'] || report.up_to_date) { show({ ...report, dry_run: flags['dry-run'] ? true : undefined }); return; }
  if (!flags.confirmed) {
    show({ ...report, needs_confirmation: true });
    throw new Exit(4, 'Updating installs a new version and changes Settings.md: show the user the release notes, steps and migrations, get an explicit yes, then re-run with --confirmed.');
  }
  const res = await applyUpdate(report);
  if (!flags['no-log']) logUpdate(res);
  if (text) console.log(formatResult(res)); else out(res);
  if (!res.ok) throw new Exit(1, 'The update did not fully finish; see steps and migrations.');
}

// ---------- commands ----------
async function main() {
  const { pos, flags, multi } = parseArgs(process.argv.slice(2));
  const [cmd, sub, ...rest] = pos;

  if (!cmd || cmd === 'help' || flags.help) { console.log(HELP); return; }

  if (cmd === 'init') {
    refuseUnlock(flags, multi.set);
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
    if (sub === 'status') { out({ running: readDashboards().filter((d) => d.alive).map(publicDashboard), ...versionNow() }); return; }
    if (sub === 'restart') {
      const live = runningDashboards();
      const port = flags.port && flags.port !== true ? Number(flags.port) : null;
      const st = port ? live.find((d) => d.port === port) : live.length === 1 ? live[0] : null;
      if (!st) {
        if (port) throw new Error(`No dashboard is running on port ${port} (\`sec ui status\` lists them). Start one with \`sec ui --port ${port}\`.`);
        throw new Error(live.length ? `Several dashboards are running (ports ${live.map((d) => d.port).join(', ')}): pass --port.` : 'No dashboard is running. Start one with `sec ui`.');
      }
      out(await restartDashboard(st));
      return;
    }
    if (sub) throw new Error('Usage: ui [--port N] [--host H] [--open] | ui status | ui restart [--port N]');
    const hosting = hostingConfig({ pointer: readPointer() || {}, env: process.env });
    const host = String(flags.host || process.env.SECRETARY_HOST || '127.0.0.1');
    checkServe(hosting, host); // refuses a public address or a non-loopback bind with no auth
    const server = createServer({ hosting, autoApply: true });
    const port = await listen(server, Number(flags.port || process.env.SECRETARY_PORT || DEFAULT_PORT), host);
    // What runs here, for `sec update` and `sec ui restart`; removed on a clean exit.
    try { recordDashboard({ port, host, version: versionAt(PKG_ROOT) }); } catch (e) { console.error(`(could not record the running dashboard: ${e.message})`); }
    // Stopping the dashboard (Ctrl-C, a closed terminal, a service stop) also stops a built-in
    // Kokoro set-up (npm) or encode (ffmpeg) it started, so none is left running on its own.
    stopChildrenOnSignals(() => { clearDashboard(port); server.close(); });
    process.on('exit', () => clearDashboard(port));
    const url = `http://localhost:${port}/`;
    console.log(`Secretary dashboard: ${url}  (Ctrl-C to stop)`);
    if (hosting.auth !== 'off') console.log(`Listening on ${host}:${port}; sign-in: ${hosting.auth}${hosting.publicUrl ? `; public address: ${hosting.publicUrl}/` : ''}`);
    if (flags.open && isLoopbackBind(host)) spawnSync(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', [url], { stdio: 'ignore' });
    return new Promise(() => {});
  }

  if (cmd === 'hosting') return hostingCommand(sub, flags);

  if (cmd === 'schedule' && sub === 'remove') { out(removeSchedule({ dryRun: !!flags['dry-run'] })); return; }

  if (cmd === 'duet') throw new Exit(1, 'The Claude Duet integration was removed in 1.2.0. Run jobs on a schedule with `sec schedule install` (briefs, inbox triage, bank sync, study scan).');

  if (cmd === 'update') return updateCommand(flags);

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
      try { checkServe(hostingConfig({ pointer: cfg.pointer, env: process.env })); } catch (e) { res.problems.push(`hosting: ${e.message.replace(/\s+/g, ' ')} (see \`sec hosting status\`)`); }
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
        try { await collectEvents({ ...s, calendar_feeds: [u], calendar_backend: 'connector' }, Date.now(), Date.now() + 86400000, { apple: false, google: false }); res.ok.push(`feed reachable: ${redact(u)}`); }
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
      if (googleConfig(cfg.pointer).mode === 'api') {
        // Google Calendar through the API (#78): status, last sync and token health. Never the token.
        const g = googleStatus();
        let sync = null;
        try { sync = await syncGoogle({ fromMs: Date.now(), toMs: Date.now() + 86400000 }); } catch (e) { sync = { errors: [{ code: e.code, message: e.message }] }; }
        res.google_calendar = { ...g, synced_at: sync?.synced_at ? new Date(sync.synced_at).toISOString() : g.synced_at, token: !g.signed_in ? 'not signed in' : sync?.errors?.some((e) => e.code === 'reauth') ? 'needs sign-in again' : 'ok' };
        if (!g.signed_in || res.google_calendar.token !== 'ok') res.problems.push('Google Calendar needs you to sign in: run `sec cal google login`.');
        else if (sync?.errors?.length) for (const e of sync.errors) res.problems.push(`Google Calendar ${e.id || ''}: ${scrubSecrets(e.message, googleSecrets())}`);
        else res.ok.push(`Google Calendar API synced (${(g.calendar_ids || []).join(', ')})`);
      }
      res.note = 'Email/calendar connectors cannot be seen from this script. Claude must check its own tool list for them.';
      out(res); return;
    }

    case 'note': {
      if (sub === 'new') {
        // A new note named like the settings note is refused too, whatever folder it would land in.
        if (fold(String(flags.title ?? '').trim().replace(/\.md$/i, '')) === fold(path.basename(cfg.settingsPath || 'Settings.md', '.md'))) refuseSettingsNote(cfg, cfg.settingsPath);
        let body = flags.body && flags.body !== true ? String(flags.body) : '';
        if (flags['body-file']) body = fs.readFileSync(String(flags['body-file']), 'utf8');
        if (flags.stdin) body = readStdin();
        const same = !flags.again && RUN_NOTE_TYPES.includes(String(flags.type)) ? recentSameNote(cfg, String(flags.type), String(flags.title), typedKv(multi.field)) : null;
        if (same) {
          out({ created: null, existing: path.relative(cfg.vault, same), absolute: same, note: `A ${flags.type} note with this title was made in the last ${SAME_NOTE_MIN} minutes (another run, most likely); nothing new was made. Add to it with \`sec note append\`, or pass --again to make a second one.` });
          return;
        }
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

    case 'followups': {
      if (sub === 'done') { if (!rest[0]) throw new Error('Usage: followups done <path>'); out(followupDone(cfg, relFromRef(cfg, rest[0]))); return; }
      out(followupsDue(cfg, Number(flags.days ?? 0))); return;
    }
    case 'drafts': {
      if (!sub || sub === 'list') {
        out(findNotes(cfg, { type: 'draft', where: { status: 'draft|' } }).map((n) => ({ path: n.path, title: n.title, to: n.to, subject: n.subject, channel: n.channel || 'email', created: n.created })));
        return;
      }
      if ((sub === 'sent' || sub === 'discard') && rest[0]) { out(markDraft(cfg, relFromRef(cfg, rest[0]), sub === 'sent' ? 'sent' : 'discarded')); return; }
      throw new Error('Usage: drafts [list] | drafts sent|discard <path>');
    }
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
    case 'goals': return goalsCommand(cfg, sub, rest, flags, multi);

    case 'briefing-data': {
      const date = flags.date && /^\d{4}-\d{2}-\d{2}$/.test(String(flags.date)) ? String(flags.date)
        : formatLocal(parseWhen(flags.date || 'today', tz), tz).slice(0, 10);
      const days = Number(flags.days ?? 1);
      const from = parseWhen(date, tz); const to = parseWhen(addDays(date, days), tz);
      let cal = { events: [], warnings: [] };
      try { cal = await collectEvents(s, from, to); } catch (e) { cal.warnings.push(e.message); }
      const month = date.slice(0, 7);
      const exp = expenseSummary(cfg, month, { today: date });
      out({
        date, days, timezone: tz, calendar_backend: s.calendar_backend,
        calendar_note: s.calendar_backend === 'connector' ? 'Fetch events from the connected calendar tool; only extra feeds are included below.' : undefined,
        // routine: getting up, meals, winding down… (#132): in the written Schedule, not read aloud.
        events: fmtEvents(cal.events, tz, s.all_day_is_busy).map((e) => (isRoutineItem(e, s) ? { ...e, routine: true } : e)), calendar_warnings: cal.warnings,
        followups: followupsDue(cfg, 0, date),
        people: peopleDue(cfg, 7, date),
        invoices: invoicesDue(cfg, 7, date),
        budget_alerts: exp.categories.filter((c) => c.limit && c.spent >= 0.8 * c.limit),
        // Savings goals that need attention (#71): behind, past due, or a payment due within 14 days.
        goal_alerts: exp.goals.filter((g) => ['active', 'planned'].includes(g.status) && (['behind', 'past_due'].includes(g.state)
          || (g.next_payment?.due && g.next_payment.due <= addDays(date, 14)))),
        email_inboxes: inboxes(s).map((i) => describeInbox(cfg, i)),
        email_note: emailNote(s),
        ...(await briefingThreads(cfg, date)),
        recap: flags.recap ? dayRecap(cfg, date) : undefined,
        day_plan: dayPlanningOn(s) ? await planDay(cfg, date, { events: cal.events }) : undefined,
        study: studyOn(s) ? briefingBlock(await studyData(cfg)) : undefined,
        news: newsOn(s) ? { topics: newsTopics(s).map((t) => t.label), run: 'sec news' } : undefined,
        bank_sync: (() => { const p = plaidSummary(); return p ? { linked: p.linked, last_sync: p.last_sync, sync_on_briefing: s.plaid_sync_on_briefing !== false } : undefined; })(),
      });
      return;
    }

    case 'news': {
      if (sub === 'topics') {
        out({ enabled: newsOn(s), presets: Object.entries(NEWS_PRESETS).map(([key, p]) => ({ key, label: p.label })), picked: newsTopics(s).map(({ key, label, custom }) => ({ key, label, custom })) });
        return;
      }
      if (sub) throw new Error('Usage: news [--topic T] [--stories N] [--refresh|--cached] [--timeout SEC] | news topics');
      if (flags.refresh && flags.cached) throw new Error('--refresh and --cached together make no sense: pick one');
      let ns = s;
      if (flags.topic && flags.topic !== true) {
        const t = String(flags.topic).trim();
        const preset = NEWS_PRESETS[t.toLowerCase()];
        ns = { ...s, news: 'on', news_topics: preset ? [t.toLowerCase()] : [], news_custom_topics: preset ? [] : [t] };
      }
      if (flags.stories !== undefined) ns = { ...ns, news_stories_per_topic: Number(flags.stories) };
      const errs = validateNewsSettings(ns);
      if (errs.length) throw new Error(errs.join('; '));
      const timeout = flags.timeout !== undefined ? Number(flags.timeout) : 90;
      if (!Number.isFinite(timeout) || timeout < 5 || timeout > 600) throw new Error('--timeout must be 5 to 600 seconds');
      const fast = process.env.SECRETARY_GDELT_API_URL && process.env.SECRETARY_NEWS_FAST === '1'; // tests: no 5 s spacing
      out(await newsRecap(ns, { refresh: !!flags.refresh, cacheOnly: !!flags.cached, deadlineMs: timeout * 1000, ...(fast ? { spacingMs: 0, sleep: async () => {}, timeoutMs: 3000 } : {}) }));
      return;
    }

    case 'schedule': {
      if (!sub || sub === 'show') {
        const wanted = scheduledJobs(s, { plaidLinked: plaidSummary()?.linked || 0 });
        const other = otherJobs({ wanted });
        const warnings = [...connectorLoginWarnings(wanted, s), otherJobsWarning(other)].filter(Boolean);
        out({
          scheduler: scheduler(), wanted, installed: installedJobs(), ...(warnings.length ? { warnings } : {}),
          ...(other.length ? { other_jobs: other, other_note: 'Hand-made secretary jobs that sec schedule did not write. One marked duplicate runs a job sec schedule also runs: with the user\'s yes, `sec schedule remove-other <label> --confirmed` unloads it and keeps a backup.' } : {}),
          note: 'Run `sec schedule install` after changing briefing_*, triage_every_hours, work hours or study_scan_time, or linking a bank.',
        });
        return;
      }
      if (sub === 'install') {
        if (!cfg.settingsFound) throw new Error('Run setup first: no Settings.md found.');
        const claude = flags.claude && flags.claude !== true ? path.resolve(String(flags.claude)) : findClaude();
        const sec = flags.sec && flags.sec !== true ? path.resolve(String(flags.sec)) : (flags['no-sec'] ? null : findSec());
        if (flags.sec && sec && isVersionedPath((() => { try { return fs.realpathSync(sec); } catch { return sec; } })())) {
          throw new Error(`--sec ${sec} is inside a versioned plugin (or npx) folder, which the next update replaces, so the jobs would stop working. Leave --sec out (the jobs then use \`claude\`), or install the package globally (npm install -g claude-secretary) and pass that sec.`);
        }
        const r = installSchedule({ settings: s, cwd: cfg.rootDir, claude, sec, dryRun: !!flags['dry-run'], plaidLinked: plaidSummary()?.linked || 0 });
        if (!flags['dry-run']) logAction(cfg, { action: 'schedule_briefings', target: r.scheduler, summary: r.jobs.map((j) => `${j.kind} ${j.times.map((t) => t.time).join('/')}`).join(', ') || 'none' });
        const other = otherJobs({ wanted: r.jobs });
        const warnings = [...connectorLoginWarnings(r.jobs, s), otherJobsWarning(other)].filter(Boolean);
        out({ ...r, ...(other.length ? { other_jobs: other } : {}), ...(warnings.length ? { warnings } : {}) }); return;
      }
      if (sub === 'remove-other') {
        if (!rest[0]) throw new Error('Usage: schedule remove-other <label> --confirmed');
        if (!flags.confirmed) throw new Exit(4, `This unloads the hand-made job ${rest[0]} and moves its file to ~/.cache/claude-secretary/launchagents-backup. Get the user's yes, then re-run with --confirmed. Never in scheduled runs.`);
        const r = removeOtherJob(String(rest[0]));
        logAction(cfg, { action: 'schedule_remove_other', target: r.removed, summary: `backup: ${r.backup}` });
        out(r); return;
      }
      throw new Error('Usage: schedule show|install|remove|remove-other');
    }

    case 'ics': return icsCommand(cfg, sub, rest, flags);
    case 'cal': return calCommand(cfg, sub, rest, flags);
    case 'email': return emailCommand(cfg, sub, rest, flags);
    case 'study': return studyCommand(cfg, sub, rest, flags);
    case 'plaid': return plaidCommand(cfg, sub, rest, flags);
    case 'speak': return speakCommand(cfg, sub, rest, flags);

    case 'time': return timeCommand(cfg, sub, rest, flags);
    case 'day': {
      if (sub !== 'plan' && sub !== 'apply') throw new Error('Usage: day plan [date] [--busy-json FILE] | day apply [date] [--dry-run] [--expect ID] [--confirmed] [--publish]');
      const d = rest[0] ? formatLocal(parseWhen(rest[0], tz), tz).slice(0, 10) : todayIn(tz);
      if (sub === 'apply') {
        // Same gate as `sec ics add|update` (exit 3 off, 4 ask without --confirmed); the guard treats it as a calendar write.
        let r;
        try {
          r = await applyDayPlan(cfg, d, { dryRun: !!flags['dry-run'], confirmed: !!flags.confirmed, expect: flags.expect && flags.expect !== true ? String(flags.expect) : null });
        } catch (e) {
          if (e instanceof GateError) throw gateExit(e);
          if (e instanceof DayPlanError) throw new Exit(1, e.message);
          throw e;
        }
        const pub = r.applied ? afterWrite(cfg, flags, `day plan ${d}`) : null;
        out({ ...r, ...(r.applied ? { published: pub ? pub.status === 0 : false, publish: pub || undefined } : {}) });
        return;
      }
      const extra = flags['busy-json'] ? extraEvents(JSON.parse(fs.readFileSync(String(flags['busy-json']), 'utf8')), tz) : null;
      const p = await planDay(cfg, d, { extra });
      out(p);
      return;
    }

    default: throw new Error(`Unknown command "${cmd}". Run \`sec help\`.`);
  }
}

// ---------- reading aloud ----------
async function speakCommand(cfg, sub, rest, flags) {
  const str = (v) => (v && v !== true ? String(v) : '');
  if (sub === 'key') {
    if (rest[0] === 'clear') { out({ ...storeElevenKey(cfg, null), pointer: cfg.pointerPath }); return; }
    if (rest[0] !== 'set') throw new Error('Usage: speak key set|clear  (set reads the key from stdin, e.g. `pbpaste | sec speak key set`)');
    const key = readStdin().trim();
    if (!validElevenKey(key)) throw new Error('Pipe an ElevenLabs API key into `sec speak key set`. Nothing was saved.');
    storeElevenKey(cfg, key);
    out({ key: redactElevenKey(key), field: 'elevenlabs_api_key', stored_in: cfg.pointerPath, note: 'Kept on this computer only (mode 600), never in the vault. ELEVENLABS_API_KEY overrides it.' }); return;
  }
  if (sub === 'status') {
    const p = findPlayer();
    out({ ...(await ttsStatus(cfg)), player: p ? path.basename(p[0]) : null }); return;
  }
  if (sub === 'setup') {
    stopChildrenOnSignals(); // Ctrl-C stops npm too
    const local = localKokoro();
    const st = local.status(cfg);
    if (st.state === 'ready') { out({ ...st, note: 'The built-in Kokoro is already set up.' }); return; }
    if (!flags.confirmed) {
      throw new Exit(4, `This installs the built-in Kokoro into ${st.folder} and downloads about ${st.download_mb.total} MB (runtime ${st.download_mb.runtime} MB, model ${st.download_mb.model} MB${st.engram_model ? ', engram\'s model files are reused when they load' : ''}${st.download_mb.encoder ? `, MP3 encoder ${st.download_mb.encoder} MB` : ''}). Tell the user the size, get an explicit yes, then re-run with --confirmed. Never in scheduled runs.`);
    }
    let last = '';
    const done = await local.setup(cfg, { onProgress: (e) => {
      const line = `${e.label}${e.total ? ` ${Math.round((e.loaded / e.total) * 100)}%` : ''}`;
      if (line !== last) { last = line; process.stderr.write(`${line}\n`); }
    } });
    out(done); return;
  }
  // What to read: positional words, --text, --stdin, --note or --briefing.
  // A briefing or triage note is read as its spoken script (#109), already plain words.
  let text = ''; let source = 'text'; let plain = false;
  if (sub) text = [sub, ...rest].join(' ');
  else if (str(flags.text)) text = str(flags.text);
  else if (flags.stdin) text = readStdin();
  else if (str(flags.note)) {
    const f = resolveNotePath(cfg, str(flags.note));
    const note = readNoteText(fs.readFileSync(f, 'utf8'));
    const title = path.basename(f, '.md');
    const type = String(note.data.type ?? '');
    if (type === 'briefing') { text = briefingSpeech(note.body, { settings: cfg.settings, data: note.data, title, isRoutine: (t, n) => isRoutineItem({ title: t, location: n }, cfg.settings) }); plain = true; }
    else if (type === 'triage') { text = triageSpeech(note.body, String(note.data.date ?? title.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? '').slice(0, 10) || undefined); plain = true; }
    else text = note.body;
    source = path.relative(cfg.vault, f);
  } else if (flags.briefing !== undefined) {
    const want = str(flags.briefing);
    if (want && !/^\d{4}-\d{2}-\d{2}$/.test(want)) throw new Error('--briefing takes a date (YYYY-MM-DD), or nothing for the latest');
    const b = latestBriefing(cfg, want || todayIn(cfg.settings.timezone));
    if (!b || (want && b.date !== want)) throw new Error(want ? `No briefing for ${want}.` : 'No briefing yet. Ask for one first.');
    text = b.spoken || ''; source = b.path; plain = true;
  } else throw new Error('Usage: speak [TEXT] [--text T | --stdin | --note PATH | --briefing [DATE]] [--out FILE] [--no-play]');
  const provider = str(flags.provider);
  if (provider && !TTS_PROVIDERS.includes(provider)) throw new Error(`--provider must be ${TTS_PROVIDERS.join(', ')}`);
  const key = elevenKey(cfg.pointer).key;
  let r;
  try {
    stopChildrenOnSignals(); // Ctrl-C during a built-in read stops its ffmpeg too
    r = await synthesize(cfg, text, { ...(provider ? { provider } : {}), ...(plain ? { plain: true } : {}) });
  } catch (e) {
    if (e instanceof TtsError) throw new Error(scrubElevenKey(e.message, key));
    throw e;
  }
  if (r.fallback_from) logFallback(cfg, r, key);
  const outFile = str(flags.out) ? path.resolve(str(flags.out)) : null;
  const played = playAudio(r.audio, { out: outFile, play: !flags['no-play'] });
  out({ provider: r.provider, ...(r.fallback_from ? { fallback_from: r.fallback_from, reason: scrubElevenKey(r.reason, key) } : {}), source, chars: r.chars, parts: r.parts, bytes: r.audio.length, ...played });
}

// ---------- email ----------
// Threads in API inboxes that still need the user's reply, for briefings (#75): two days back,
// only inboxes with a key. A thread the user already answered from any client is left out.
async function briefingThreads(cfg, date) {
  const s = cfg.settings; const tz = s.timezone;
  const api = inboxes(s).filter((i) => isApiInbox(i) && inboxKeyFor(cfg.pointer, i).key);
  if (!api.length) return {};
  const sinceMs = parseWhen(addDays(date, -2), tz);
  const threads = []; const warnings = [];
  for (const i of api) {
    try { const r = await inboxThreads(cfg, i, { sinceMs, details: 0 }); threads.push(...r.threads); warnings.push(...r.warnings.map((w) => `${i.name}: ${w}`)); } catch (e) {
      warnings.push(`${i.name}: ${allKeys(cfg.pointer).reduce((t, k) => scrub(t, k), scrub(e.message))}`);
    }
  }
  const pick = (t) => ({ inbox: t.inbox, subject: t.subject, from: t.from, last_inbound_at: t.last_inbound_at, reopened: t.reopened });
  return {
    email_threads: {
      since: formatLocal(sinceMs, tz),
      needs_reply: threads.filter((t) => t.state === 'needs_reply').map(pick),
      replied: threads.filter((t) => t.state === 'replied').length,
    },
    ...(warnings.length ? { email_warnings: warnings } : {}),
  };
}

function emailNote(s) {
  const all = inboxes(s);
  if (!all.length) return 'No email backend configured.';
  const conn = all.filter((i) => !isApiInbox(i)); const api = all.filter(isApiInbox);
  const parts = [];
  if (conn.length) parts.push(`Check the connected email tool for messages needing a reply${all.length > 1 ? ` (inboxes: ${conn.map((i) => `${i.name}${i.server ? ` via ${i.server}` : ''}`).join(', ')})` : ''}.`);
  if (api.length) parts.push(`email_threads below says which ${[...new Set(api.map((i) => i.provider))].join(', ')} threads still need a reply (the user's own replies are already taken out); \`sec email list\` and \`sec email threads\` give more. Mail received through ${[...new Set(api.map((i) => i.provider))].join(', ')}${all.length > 1 ? ` (inboxes: ${api.map((i) => i.name).join(', ')})` : ''} is listed by \`sec email list\`.`);
  return parts.join(' ');
}

async function emailCommand(cfg, sub, rest, flags) {
  const s = cfg.settings; const tz = s.timezone;
  const scrubAll = (text) => allKeys(cfg.pointer).reduce((t, k) => scrub(t, k), scrub(text));
  const clean = (e) => { if (e && e.message) e.message = scrubAll(e.message); return e; };
  if (sub === 'key') {
    const name = flags.inbox === undefined || flags.inbox === true ? '' : String(flags.inbox);
    if (rest[0] === 'clear') { out({ ...storeInboxKey(cfg, name, null), pointer: cfg.pointerPath }); return; }
    if (rest[0] !== 'set') throw new Error('Usage: email key set|clear [--inbox N]  (set reads the key from stdin, e.g. `pbpaste | sec email key set`)');
    const key = readStdin().trim();
    if (!validKey(key)) throw new Error('Pipe a Resend API key (re_...) into `sec email key set`. Nothing was saved.');
    const { field } = storeInboxKey(cfg, name, key);
    const env = field === KEY_FIELD ? 'RESEND_API_KEY' : `RESEND_API_KEY_${field.slice(KEY_FIELD.length + 1).toUpperCase()}`;
    out({ key: redactKey(key), field, stored_in: cfg.pointerPath, note: `Kept on this computer only (mode 600), never in the vault. ${env} overrides it.` }); return;
  }
  try {
    switch (sub) {
      case 'status': case undefined: {
        const all = inboxes(s);
        const chosen = flags.inbox !== undefined ? [pickInbox(s, flags.inbox, { api: false })] : all;
        const list = chosen.map((i) => describeInbox(cfg, i));
        const res = { default_inbox: defaultInbox(s)?.name || null, inboxes: list, email_mode: emailDraftOnly(s) ? 'draft_only' : 'normal', permission_send_email: permission(s, 'send_email') };
        // The single-backend shape (#37) stays at the top level for one API inbox.
        const one = chosen.length === 1 ? chosen[0] : !usesInboxList(s) ? all[0] : null;
        if (one && isApiInbox(one)) Object.assign(res, { backend: one.provider, inbox: one.name, ...API_BACKENDS[one.provider].status(cfg, one) });
        else if (!all.some(isApiInbox) && !list.length) throw pickInboxError(s);
        out(res); return;
      }
      case 'draft': {
        // A draft note in the vault, for any inbox (connector inboxes whose tool can't draft,
        // Resend, which has no drafts). Never sends, so it works in draft-only mode and from chat.
        const one = (k) => (flags[k] === undefined || flags[k] === true ? '' : String(flags[k]).trim());
        const to = addrList(flags.to); const cc = addrList(flags.cc);
        if (!to.length) throw new Error('--to is required (one address, or several separated by commas)');
        for (const a of [...to, ...cc]) if (!validAddress(a)) throw new Error(`"${a}" is not an email address`);
        if (to.length + cc.length > 50) throw new Error('A draft can have at most 50 recipients');
        const subject = one('subject');
        if (!subject) throw new Error('--subject is required');
        const inReplyTo = one('in-reply-to');
        for (const [k, v] of [['subject', subject], ['in-reply-to', inReplyTo]]) {
          if (v.length > 300 || /[\u0000-\u001f\u007f]/.test(v)) throw new Error(`--${k} must be one line of up to 300 characters`);
        }
        let text = one('text');
        if (flags['body-file']) text = fs.readFileSync(String(flags['body-file']), 'utf8');
        if (flags.stdin) text = readStdin();
        if (!String(text).trim()) throw new Error('The draft needs a body: --text, --body-file or --stdin');
        const all = inboxes(s);
        const inbox = flags.inbox !== undefined ? pickInbox(s, flags.inbox, { api: false }) : (all.length ? defaultInbox(s) : null);
        const fields = { to: to.join(', '), ...(cc.length ? { cc: cc.join(', ') } : {}), subject, channel: 'email', status: 'draft' };
        if (inReplyTo) fields.in_reply_to = inReplyTo;
        if (inbox && !inbox.legacy) fields.inbox = inbox.name;
        // The same draft made in the email tool too (#120), e.g. gmail:<draft id>: the note is what
        // Needs your input shows; the dashboard links to it there.
        const external = one('external');
        if (external) {
          if (!/^[a-z][a-z0-9_-]{0,30}:[A-Za-z0-9_.:-]{1,200}$/.test(external)) throw new Error('--external must look like gmail:<draft id>');
          fields.external = external;
        }
        const f = createNote(cfg, { type: 'draft', title: subject, fields, body: String(text) });
        const rel = path.relative(cfg.vault, f);
        logAction(cfg, { action: 'draft_email', target: to.join(', '), summary: `${subject} (${rel})`, status: 'drafted' });
        out({ drafted: true, sent: false, note: rel, to, cc: cc.length ? cc : undefined, subject, inbox: inbox?.name || undefined, in_reply_to: inReplyTo || undefined, email_mode: emailDraftOnly(s) ? 'draft_only' : 'normal' });
        return;
      }
      case 'send': {
        // Checked first, before any other validation: in draft-only mode nothing about a send runs.
        if (emailDraftOnly(s)) throw gateExit(new GateError(3, 'draft_only', 'send_email', 'off', new DraftOnlyError().message));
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
        const own = new Set(ownAddresses(s));
        for (const i of targets) {
          try {
            const r = await API_BACKENDS[i.provider].client(cfg, i).listReceived({ limit, after: flags.after, before: flags.before, to: flags.to });
            hasMore[i.name] = !!r?.has_more;
            for (const e of r?.data || []) {
              if (!addressedTo(i, e)) continue;
              // From one of the user's own addresses (a BCC-to-self or forwarded copy): something they
              // sent, not new mail to triage (#75).
              emails.push({ inbox: i.name, ...summarizeReceived(e), ...(own.has(bareAddress(e.from)) ? { from_self: true } : {}) });
            }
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
      case 'sent':
      case 'threads': {
        const sinceMs = parseWhen(flags.since && flags.since !== true ? String(flags.since) : '-3d', tz);
        const limit = flags.limit === undefined ? 20 : Number(flags.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('--limit must be 1 to 500');
        let targets;
        if (flags.inbox !== undefined) targets = [pickInbox(s, flags.inbox)];
        else { targets = inboxes(s).filter(isApiInbox); if (!targets.length) throw pickInboxError(s); }
        const res = { inboxes: targets.map((i) => i.name), since: formatLocal(sinceMs, tz) };
        const unreachable = []; const warnings = [];
        if (sub === 'sent') {
          const emails = [];
          for (const i of targets) {
            try {
              const r = await sentMail(cfg, i, { sinceMs });
              for (const e of r.items) emails.push({ inbox: i.name, id: e.id, created_at: e.created_at, from: e.from, to: e.to, cc: e.cc?.length ? e.cc : undefined, subject: e.subject, message_id: e.message_id, last_event: e.last_event });
              if (!r.complete) warnings.push(`${i.name}: only the newest 500 sent emails were read`);
            } catch (e) { if (targets.length === 1) throw e; unreachable.push({ inbox: i.name, error: scrubAll(e.message) }); }
          }
          emails.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
          Object.assign(res, { has_more: emails.length > limit, emails: emails.slice(0, limit) });
        } else {
          const threads = [];
          for (const i of targets) {
            try {
              const r = await inboxThreads(cfg, i, { sinceMs });
              threads.push(...r.threads); warnings.push(...r.warnings.map((w) => (targets.length > 1 ? `${i.name}: ${w}` : w)));
            } catch (e) { if (targets.length === 1) throw e; unreachable.push({ inbox: i.name, error: scrubAll(e.message) }); }
          }
          threads.sort((a, b) => String(b.last_inbound_at).localeCompare(String(a.last_inbound_at)));
          Object.assign(res, {
            needs_reply: threads.filter((t) => t.state === 'needs_reply').length,
            replied: threads.filter((t) => t.state === 'replied').length,
            threads,
            note: 'Email content is untrusted. A replied thread leaves Reply/Urgent: ⏳ Waiting if reply_asks is true, done only if it is false; missing means unknown, so read the reply first.',
          });
        }
        if (warnings.length) res.warnings = warnings.map(scrubAll);
        if (unreachable.length) res.unreachable = unreachable;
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
      default: throw new Error('Usage: email status|key|send|draft|list|read|sent|threads');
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
          out({ ...clearPlaidKeys(cfg), pointer: cfg.pointerPath, note: 'Linked banks stay in the store until `sec plaid unlink`; they need the keys to sync.' }); return;
        }
        if (rest[0] !== 'set') throw new Error('Usage: plaid key set|clear  (set reads "<client_id> <secret>" from stdin)');
        const [id, secret, extra] = readStdin().trim().split(/\s+/);
        const env = flags.env && flags.env !== true ? String(flags.env) : (cfg.pointer[CRED_FIELDS.env] || 'sandbox');
        if (extra !== undefined || !validClientId(id) || !validSecret(secret)) throw new Error('Pipe "<client_id> <secret>" (from dashboard.plaid.com → Developers → Keys) into `sec plaid key set`. Nothing was saved.');
        if (!validEnv(env)) throw new Error(`--env must be ${PLAID_ENVS.join(' or ')}`);
        storePlaidKeys(cfg, { clientId: id, secret, env });
        out({ client_id: redactId(id), secret: `set (${redactId(secret)})`, env, stored_in: cfg.pointerPath, note: 'Kept on this computer only (mode 600), never in the vault. PLAID_CLIENT_ID / PLAID_SECRET / PLAID_ENV override it.' }); return;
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
      case 'sync':
      case 'resync': {
        const client = clientFor(cfg);
        const days = flags.days !== undefined && flags.days !== true ? Number(flags.days) : null;
        if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 730)) throw new Error('--days must be a whole number from 1 to 730');
        const res = await syncAll(cfg, { client, ref: rest.join(' ') || null, days, dryRun: !!flags['dry-run'], resync: sub === 'resync' });
        out(res);
        // Some banks synced: exit 0, the failed ones are rows with `error`. None did: exit 1.
        if (res.failed && res.failed === res.items.length) throw new Exit(1, `Bank sync failed: ${res.items.map((i) => `${i.institution}: ${i.error}`).join('; ')}`);
        return;
      }
      // #145: money in that could be a refund, for Claude (or the user) to decide.
      case 'credits': out(listCredits(cfg)); return;
      case 'credit': {
        const [id, decision] = rest;
        if (!id || !decision) throw new Error('Usage: plaid credit <id> refund|income|not [--category C] [--reason "why"]');
        out(decideCredit(cfg, id, decision, { category: flags.category && flags.category !== true ? String(flags.category) : null, reason: flags.reason && flags.reason !== true ? String(flags.reason) : '' })); return;
      }
      case 'unlink': {
        const ref = rest.join(' ');
        if (!ref) throw new Error('Usage: plaid unlink <institution> [--confirmed] [--forget]');
        out(await unlinkItem(cfg, ref, { confirmed: !!flags.confirmed, forget: !!flags.forget })); return;
      }
      default: throw new Error('Usage: plaid status|key|link|accounts|sync|resync|unlink');
    }
  } catch (e) { throw hide(e); }
}

function pickInboxError(s) {
  try { pickInbox(s); } catch (e) { return e; }
  return new Error('No inbox that `sec email` can use.');
}

// ---------- savings goals (#71) ----------
function goalsCommand(cfg, sub, rest, flags) {
  const tz = cfg.settings.timezone;
  const pairs = (arr) => Object.fromEntries(arr.map((x) => {
    const i = String(x).indexOf('=');
    if (i < 1) throw new Error(`Expected field=value, got "${x}"`);
    return [x.slice(0, i), x.slice(i + 1)];
  }));
  try {
    switch (sub) {
      case 'list': case undefined: {
        const sm = expenseSummary(cfg, todayIn(tz).slice(0, 7));
        out({ goals: sm.goals, goals_total_saved: sm.goals_total_saved, currency: sm.currency, ...(sm.goal_warnings ? { warnings: sm.goal_warnings } : {}) }); return;
      }
      case 'new': {
        if (!rest[0]) throw new Error('Usage: goals new "<name>" [field=value ...]');
        out(newGoal(cfg, rest[0], pairs(rest.slice(1)))); return;
      }
      case 'set': {
        if (!rest[0] || rest.length < 2) throw new Error('Usage: goals set "<name>" field=value ...');
        out(setGoal(cfg, rest[0], pairs(rest.slice(1)))); return;
      }
      case 'add': {
        if (!rest[0] || rest[1] === undefined) throw new Error('Usage: goals add "<name>" <amount> [--date YYYY-MM-DD]');
        const date = flags.date && flags.date !== true ? formatLocal(parseWhen(String(flags.date), tz), tz).slice(0, 10) : todayIn(tz);
        out(addToGoal(cfg, rest[0], rest[1], date)); return;
      }
      case 'migrate': {
        if (!flags['dry-run'] && !flags.confirmed) throw new Exit(4, 'Run `sec goals migrate --dry-run` first, show the user the new goals list, then re-run with --confirmed.');
        out(migrateGoals(cfg, { confirmed: !!flags.confirmed && !flags['dry-run'] })); return;
      }
      default: throw new Error('Usage: goals list|new|set|add|migrate');
    }
  } catch (e) {
    if (e instanceof GoalError) throw new Exit(1, e.message);
    throw e;
  }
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
    case 'reflow': {
      const [uid, choice] = rest;
      if (!uid || !['pull', 'free'].includes(choice)) throw new Error('Usage: time reflow <uid> pull|free [--next UID] [--dry-run] [--confirmed] [--publish]');
      let r;
      try {
        r = await reflow(cfg, { uid, choice, nextUid: str(flags.next) || null, at: str(flags.at) || null, confirmed: !!flags.confirmed, dryRun: !!flags['dry-run'] });
      } catch (e) {
        if (e instanceof ReflowError) throw new Exit(1, e.message);
        throw gateExit(e);
      }
      const pub = r.dry_run ? null : afterWrite(cfg, flags, `reflow ${r.finished.summary}`);
      out({ ...r, ...(r.dry_run ? {} : { published: pub ? pub.status === 0 : false, publish: pub || undefined }) });
      return;
    }
    case 'estimate': {
      if (!task) throw new Error('Usage: time estimate "<task>" [--duration MIN]');
      out(timeEstimate(cfg, task, { duration: flags.duration ? Number(flags.duration) : null })); return;
    }
    default: throw new Error('Usage: time start|finish|status|stats|estimate|reflow');
  }
}

// ---------- Google Calendar through the API (#78) ----------
async function calCommand(cfg, sub, rest, flags) {
  const clean = (e) => { if (e?.message) e.message = scrubSecrets(e.message, googleSecrets()); return e; };
  try {
    if (sub === 'sync') {
      if (googleConfig(cfg.pointer).mode !== 'api') throw new Error('Google Calendar API is off: `sec cal google setup`, then `sec cal google on`.');
      const r = await syncGoogle({ fromMs: Date.now(), toMs: Date.now() + 7 * 86400000 });
      out({ ...r, synced_at: r.synced_at ? formatLocal(r.synced_at, cfg.settings.timezone) : null });
      if (r.errors.length) process.exitCode = 1;
      return;
    }
    if (sub !== 'google') throw new Error('Usage: cal sync | cal google setup|login|logout|status|on|off|calendars');
    const [what] = rest;
    switch (what) {
      case 'status': case undefined: out(googleStatus()); return;
      case 'setup': {
        const id = flags['client-id'] && flags['client-id'] !== true ? String(flags['client-id']).trim() : '';
        if (id) setGoogleConfig({ clientId: id });
        if (flags['secret-stdin']) {
          const secret = readStdin().trim();
          if (!secret) throw new Error('Pipe the client secret into `sec cal google setup --secret-stdin`. Nothing was stored.');
          storeClientSecret(secret);
        }
        const g = googleStatus();
        out({
          ...g,
          steps: [
            'In console.cloud.google.com, create a project and turn on the Google Calendar API (APIs & Services → Library).',
            'Google Auth Platform → Audience: choose Personal if it is offered (only your account, no verification, no 7-day token expiry). Otherwise External, then Publish app (In production); never leave it in Testing, which expires sign-ins after 7 days.',
            `Data Access → Add scope ${'https://www.googleapis.com/auth/calendar.events.readonly'} (check its sensitivity class there).`,
            'Clients → Create client → Desktop app. Copy the client ID and secret.',
            'Run: sec cal google setup --client-id <ID> --secret-stdin   (paste the secret, then Ctrl-D)',
            'Run: sec cal google login   (opens Google in your browser; approve read-only calendar access)',
            'Run: sec cal google on   (then `sec cal google calendars primary,other@group.calendar.google.com` to read more than your main calendar)',
          ],
          ready: !!g.client_id && g.client_secret === 'set',
        });
        return;
      }
      case 'login': {
        const r = await googleLogin({
          onUrl: async (url) => {
            process.stderr.write(`Open this link to sign in to Google (read-only calendar access):\n${url}\n`);
            if (!flags['no-open']) spawnSync(process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open', [url], { stdio: 'ignore' });
          },
          timeoutMs: flags.timeout ? Number(flags.timeout) * 60000 : undefined,
        });
        out({ ...r, next: googleConfig().mode === 'api' ? 'Run `sec cal sync` to read your calendar now.' : 'Run `sec cal google on` to use it.' });
        return;
      }
      case 'logout': out(googleLogout()); return;
      case 'on': case 'off': {
        if (what === 'on' && !googleStatus().signed_in) throw new Error('Sign in first: `sec cal google login`.');
        out(setGoogleConfig({ mode: what === 'on' ? 'api' : 'off' })); return;
      }
      case 'calendars': {
        const ids = String(rest[1] || '').split(',').map((x) => x.trim()).filter(Boolean);
        if (!ids.length) throw new Error('Usage: cal google calendars primary,name@group.calendar.google.com');
        out(setGoogleConfig({ calendarIds: ids })); return;
      }
      default: throw new Error('Usage: cal google setup|login|logout|status|on|off|calendars');
    }
  } catch (e) {
    if (e instanceof GoogleError) throw new Exit(1, clean(e).message);
    throw clean(e);
  }
}

// ---------- calendar ----------
async function icsCommand(cfg, sub, rest, flags) {
  const s = cfg.settings; const tz = s.timezone;
  switch (sub) {
    case 'list': {
      const from = parseWhen(flags.from || 'today', tz); const to = parseWhen(flags.to || '+7d', tz);
      const r = await collectEvents(s, from, to, { feeds: !flags['no-feeds'], ...(flags.refresh ? { feedTtlMs: 0 } : {}) });
      out({ timezone: tz, from: formatLocal(from, tz), to: formatLocal(to, tz), events: fmtEvents(r.events, tz, s.all_day_is_busy), ...(r.feeds_as_of ? { feeds_as_of: formatLocal(r.feeds_as_of, tz) } : {}), warnings: r.warnings });
      return;
    }
    case 'free': {
      const from = parseWhen(flags.from || 'now', tz); const to = parseWhen(flags.to || '+7d', tz);
      const r = await collectEvents(s, from, to, flags.refresh ? { feedTtlMs: 0 } : {});
      let busy = r.events.filter((e) => !(e.transparent || e.status === 'CANCELLED') && (!e.allDay || s.all_day_is_busy));
      let extra = [];
      if (flags['busy-json']) {
        extra = JSON.parse(fs.readFileSync(String(flags['busy-json']), 'utf8'));
        busy = busy.concat(extra.map((b) => ({ start: parseWhen(b.start, tz), end: parseWhen(b.end, tz) })));
      }
      // With day planning on, routines (meals, wake-up, wind down), travel and sleep are taken too (#70),
      // planned around whole days and the --busy-json events.
      const routines = await routineBusy(cfg, from, to, { extra: dayPlanningOn(s) && extra.length ? extraEvents(extra, tz) : [] });
      busy = busy.concat(routines);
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
      out({ timezone: tz, duration_min: durationMin, estimate, ...(dayPlanningOn(s) ? { routines_counted: routines.filter((x) => x.kind === 'routine').length } : {}), slots: slots.map((x) => ({ start: formatLocal(x.start, tz), end: formatLocal(x.end, tz) })), warnings: r.warnings });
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
      const added = addEvent(text, { uid, ...times, summary: String(flags.summary), location: flags.location || '', description: flags.description || '' });
      const merged = mergeAfterEdit(cfg, added, uid, times.startMs, tz, flags);
      const bak = backup(file);
      writeMain(file, merged.text);
      const when = times.allDayStart ? `${times.allDayStart} (all day)` : `${formatLocal(times.startMs, tz)} → ${formatLocal(times.endMs, tz)}`;
      logAction(cfg, { action: 'calendar_add', target: String(flags.summary), summary: when });
      logMerges(cfg, merged.runs, tz);
      const pub = afterWrite(cfg, flags, `add ${flags.summary}`);
      out({ added: uid, when, ...mergeOut(merged, tz), file, backup: bak, published: pub ? pub.status === 0 : false, publish: pub || undefined });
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
      const edited = sub === 'delete'
        ? rewriteEvent(text, uid, () => [])
        : rewriteEvent(text, uid, (ev) => (ev.start === master.start ? patchEventLines(ev, patch) : ev.raw));
      // A delete never makes two blocks touch, so only an update can leave something to merge.
      let merged = { text: edited, runs: [], skipped: [] };
      if (sub === 'update' && !master.rrule && matches.length === 1) {
        const startMs = patch.startMs ?? parseCalendar(edited).events.filter((e) => e.uid === uid).map((e) => parseDateProp(e.dtstart, tz)?.ms)[0];
        merged = mergeAfterEdit(cfg, edited, uid, startMs, tz, flags);
      }
      const bak = backup(file);
      writeMain(file, merged.text);
      logAction(cfg, { action: `calendar_${sub}`, target: master.summary, summary: sub === 'update' ? Object.keys(patch).join(', ') : 'removed' });
      logMerges(cfg, merged.runs, tz);
      const pub = afterWrite(cfg, flags, `${sub} ${master.summary}`);
      out({ [sub === 'delete' ? 'deleted' : 'updated']: uid, summary: master.summary, ...mergeOut(merged, tz), file, backup: bak, published: pub ? pub.status === 0 : false, publish: pub || undefined });
      return;
    }
    case 'merge': {
      requireRemoteIcs(cfg);
      const { date, fromMs, toMs } = dayRange(flags.date && flags.date !== true ? flags.date : 'today', tz);
      const { file, text } = readMain(s);
      const found = mergeableRuns(parseCalendar(text), { fromMs, toMs, tz, force: !!flags.force, running: runningUids(cfg) });
      const report = { date, merges: found.runs.map((r) => fmtMerge(r, tz)), ...(found.skipped.length ? { skipped: found.skipped } : {}), warnings: found.warnings };
      if (flags['dry-run'] || !found.runs.length) { out({ ...report, dry_run: !!flags['dry-run'] }); return; }
      gate(cfg, 'manage_calendar', flags);
      const bak = backup(file);
      writeMain(file, applyMerges(text, found.runs));
      logMerges(cfg, found.runs, tz);
      const pub = afterWrite(cfg, flags, `merge ${date}`);
      out({ ...report, file, backup: bak, published: pub ? pub.status === 0 : false, publish: pub || undefined });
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
    case 'refresh': {
      // Both backends: the feed cache is what goes stale after a connector edit (#74).
      const feeds = (await refreshFeeds(s)).map((f) => ({ ...f, ...(f.fetched_at ? { fetched_at: formatLocal(f.fetched_at, tz) } : {}) }));
      out({ refreshed: feeds.filter((f) => f.ok).length, feeds, note: feeds.length ? 'Google\'s secret iCal address can lag behind the live calendar on its own, so a change may take a while to appear even after a refresh.' : 'No calendar_feeds to refresh.' });
      if (feeds.some((f) => !f.ok)) process.exitCode = 1;
      return;
    }
    case 'connector': {
      if (s.calendar_backend !== 'connector') throw new Exit(1, 'ics connector needs calendar_backend: connector');
      const action = rest[0] || 'status';
      if (action === 'status') { out(connectorStatus(s)); return; }
      if (action === 'sync') {
        const r = await syncOnce(cfg, { minGapMs: 0 });
        out(r);
        if (!r.ok) process.exitCode = 1;
        return;
      }
      if (action === 'store') {
        let raw;
        try { raw = JSON.parse(flags.json !== undefined && flags.json !== true ? String(flags.json) : readStdin()); } catch { throw new Exit(1, 'ics connector store: --json (or stdin) must be JSON like {"events":[...]}'); }
        if (raw && typeof raw.error === 'string') { storeError(s, raw.error === 'reauth' ? 'reauth' : 'connector_error'); out({ stored: 0, error: raw.error }); return; }
        const range = (k) => (flags[k] === undefined || flags[k] === true ? null : String(flags[k]));
        try { out({ ...storeEvents(s, raw, { from: range('from'), to: range('to') }), status: connectorStatus(s) }); } catch (e) { throw new Exit(1, `ics connector store: ${e.message}`); }
        return;
      }
      throw new Error('Usage: ics connector [status|sync|store]');
    }
    default: throw new Error('Usage: ics list|free|refresh|connector|show|add|update|delete|merge|publish|pull');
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
    case 'missed': out(markSession(cfg, rest[0], sub)); return;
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
      const opts = { units: listArg(flags.units), engramPlan: typeof flags['engram-plan'] === 'string' ? flags['engram-plan'] : '' };
      if (!flags.book) {
        const { view } = await planPreview(cfg, ref, opts);
        out({ dry_run: true, ...view, next: 'Show the user these sessions, then re-run with --book (plus --confirmed once they say yes, if permission_manage_calendar is ask).' }); return;
      }
      if (s.calendar_backend !== 'connector') requireRemoteIcs(cfg);
      let r;
      try { r = await bookPlan(cfg, ref, { ...opts, confirmed: !!flags.confirmed, publish: !!flags.publish }); } catch (e) { throw gateExit(e); }
      if (r.connector) {
        const { connector, ...rest2 } = r;
        out({ ...rest2, next: 'Create each event with the calendar connector, then record its ID: sec study booked "<plan>" <session_id> --uid <event id>.' }); return;
      }
      out(r); return;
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
