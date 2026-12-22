// What the dashboard may do, beyond reading: narrow POST actions behind the same protections as
// POST /api/settings (server.mjs: localhost Host and Origin, Sec-Fetch-Site, a JSON body, a size
// cap) and a strict body per action. Each one calls the very lib function the matching `sec`
// command calls, with the same permission gate: `off` refuses (403), `ask` refuses (428) until
// the page sends confirmed: true, which it only does after the user pressed its confirm button.
// Nothing here sends email, sends invites or messages anyone. Secrets go in, never come out:
// responses say "set" or show the last four characters at most.

import { permission, GateError, ConfirmError, studyOn, DEFAULT_COURSE_PATTERN } from './config.mjs';
import { requireStudy, syncCourses, scan, parseCourse, classifyAssessment, deadlineShaped } from './study.mjs';
import { planPreview, bookPlan, markSession, publishLogged } from './study-book.mjs';
import { recordGrade, standingFor, whatIf, parseScore } from './grades.mjs';
import { detectEngram } from './engram.mjs';
import { collectEvents, calendarFile } from './calendar.mjs';
import { syncOnce } from './connector-cal.mjs';
import { timeStats, timeRecords } from './timelog.mjs';
import { reflow, ReflowError } from './reflow.mjs';
import { applyDayPlan, DayPlanError } from './dayplan.mjs';
import { scheduler, scheduledJobs, installedJobs, installSchedule, removeSchedule, findClaude, findSec } from './schedule.mjs';
import { inboxes, isApiInbox, inboxKeyFor, API_BACKENDS, storeInboxKey, allKeys, usesInboxList } from './email.mjs';
import { scrub as scrubResend } from './resend.mjs';
import { storeElevenKey, scrubElevenKey, elevenKey, elevenKeyState } from './tts.mjs';
import { localKokoro } from './kokoro-local.mjs';
import {
  plaidCreds, plaidStatus, readStore, writeStore, userId, publicItem, clientFor, syncAll, completeLink,
  storePlaidKeys, clearPlaidKeys, unlinkItem, daysRequested, scrub as scrubPlaid, ENVS as PLAID_ENVS, plaidSummary,
} from './plaid.mjs';
import { createLinkServer } from './plaid-link.mjs';
import { logAction, findNotes, setFields, createNote } from './vault.mjs';
import { decideCredit } from './plaid.mjs';
import { followupDone, markDraft, dismissBlocked, HeldError, dismissItem } from './held.mjs';
import { formatLocal } from './tz.mjs';
import fs from 'node:fs';
import path from 'node:path';

export class ActionError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

export const MAX_ACTION_BODY = 4 * 1024;

// ---------- strict bodies ----------

function fields(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ActionError(400, 'bad_request', 'Expected a JSON object');
  for (const k of Object.keys(body)) if (!allowed.includes(k)) throw new ActionError(400, 'unknown', `Unknown field "${k}"`);
  return body;
}
function text(body, k, { max = 200, required = false, re = null } = {}) {
  const v = body[k];
  if (v === undefined || v === null || v === '') {
    if (required) throw new ActionError(400, 'missing', `${k} is required`);
    return '';
  }
  if (typeof v !== 'string' || v.length > max || /[\r\n\0]/.test(v)) throw new ActionError(400, 'bad_value', `${k} must be one line of text, at most ${max} characters`);
  if (re && !re.test(v.trim())) throw new ActionError(400, 'bad_value', `${k} is not valid`);
  return v.trim();
}
function flag(body, k) {
  const v = body[k];
  if (v === undefined) return false;
  if (typeof v !== 'boolean') throw new ActionError(400, 'bad_type', `${k} must be true or false`);
  return v;
}
function list(body, k, { max = 20, itemMax = 120 } = {}) {
  const v = body[k];
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string' && x.length <= itemMax && !/[\r\n\0]/.test(x))) {
    throw new ActionError(400, 'bad_type', `${k} must be a list of at most ${max} short lines`);
  }
  const out = v.map((x) => x.trim()).filter(Boolean);
  return out.length ? out : null;
}

const studyRequired = (cfg) => {
  try { requireStudy(cfg.settings); } catch { throw new ActionError(409, 'study_off', 'Student support is off. Turn it on from the Study tab first.'); }
};
// Publish after booking only when the upload command can run: set, and its {bucket}/{key} filled.
const hasPublish = (s) => {
  const cmd = String(s.calendar_publish_command || '').trim();
  return s.calendar_backend === 'remote-ics' && !!cmd && (!cmd.includes('{bucket}') || !!String(s.calendar_bucket || '').trim()) && (!cmd.includes('{key}') || !!String(s.calendar_key || '').trim());
};

// ---------- study ----------

// Which course codes and exams the course pattern finds in the calendar, for the setup form.
// The pattern is the user's own; it only ever runs here, behind the same-site write checks.
export async function coursePreview(cfg, pattern, { now = Date.now() } = {}) {
  const pat = pattern || DEFAULT_COURSE_PATTERN;
  try { new RegExp(pat, 'g'); } catch (e) { throw new ActionError(422, 'bad_pattern', `That pattern is not a valid regular expression: ${e.message}`); }
  const s = { ...cfg.settings, course_pattern: pat };
  let cal = { events: [], warnings: [] };
  try { cal = await collectEvents(s, now - 30 * 86400000, now + 120 * 86400000); } catch (e) { cal.warnings.push(e.message); }
  const courses = new Map(); let exams = 0;
  for (const e of cal.events.slice(0, 5000)) {
    const title = String(e.summary || '').slice(0, 200);
    const c = parseCourse(title, s);
    if (!c) continue;
    const row = courses.get(c.key) || { code: c.code, events: 0, examples: [] };
    row.events++;
    if (row.examples.length < 2 && !row.examples.includes(title)) row.examples.push(title);
    courses.set(c.key, row);
    if (!deadlineShaped(e) && classifyAssessment(title, s)) exams++;
  }
  return {
    pattern: pat, default: pat === DEFAULT_COURSE_PATTERN, events: cal.events.length, exams,
    courses: [...courses.values()].sort((a, b) => b.events - a.events).slice(0, 24), warnings: cal.warnings.slice(0, 5),
  };
}

function gateFor(cfg) { return permission(cfg.settings, 'manage_calendar'); }

async function studyPlan(cfg, body, { now }) {
  fields(body, ['assessment', 'units', 'book', 'confirmed']);
  studyRequired(cfg);
  const ref = text(body, 'assessment', { required: true, max: 200 });
  const units = list(body, 'units');
  const opts = { units, ...(now ? { now } : {}) };
  if (!flag(body, 'book')) {
    const { view } = await planPreview(cfg, ref, opts);
    return { preview: true, ...view, permission: gateFor(cfg), backend: cfg.settings.calendar_backend, publishes: hasPublish(cfg.settings) };
  }
  if (cfg.settings.calendar_backend !== 'remote-ics') {
    throw new ActionError(409, 'connector', 'Your calendar is connected through Claude, so the dashboard can’t add these events. Ask Claude to book this study plan.');
  }
  return bookPlan(cfg, ref, { ...opts, confirmed: flag(body, 'confirmed'), publish: hasPublish(cfg.settings) });
}

function studySession(cfg, body) {
  fields(body, ['plan', 'id', 'status']);
  studyRequired(cfg);
  const plan = text(body, 'plan', { required: true, max: 500 });
  const id = text(body, 'id', { required: true, max: 100 });
  const status = text(body, 'status', { required: true, re: /^(done|missed)$/ });
  return markSession(cfg, id, status, { plan });
}

function studyGrade(cfg, body) {
  fields(body, ['assessment', 'course', 'item', 'score', 'max', 'weight', 'category']);
  studyRequired(cfg);
  const assessment = text(body, 'assessment', { max: 200 });
  const course = text(body, 'course', { max: 40 });
  const item = text(body, 'item', { max: 120 });
  const spec = text(body, 'score', { required: true, max: 24, re: /^-?\d+(\.\d+)?\s*(%|\/\s*\d+(\.\d+)?)?$/ });
  const max = text(body, 'max', { max: 12, re: /^\d+(\.\d+)?$/ });
  const weightRaw = text(body, 'weight', { max: 8, re: /^\d+(\.\d+)?%?$/ });
  const category = text(body, 'category', { max: 60 });
  if (!assessment && !(course && item)) throw new ActionError(400, 'missing', 'Pick an assessment, or give a course and an item');
  const weight = weightRaw ? Number(weightRaw.replace(/%$/, '')) : undefined;
  if (weight !== undefined && !(weight >= 0 && weight <= 100)) throw new ActionError(400, 'bad_value', 'weight must be a percentage from 0 to 100');
  try { parseScore(spec, max ? Number(max) : null); } catch (e) { throw new ActionError(400, 'bad_value', e.message); }
  return recordGrade(cfg, {
    ref: assessment || `${course} ${item}`, course: assessment ? null : course, name: assessment ? null : item,
    spec, max: max ? Number(max) : null, category: category || undefined, weight,
  });
}

function studyWhatIf(cfg, body) {
  fields(body, ['course', 'target']);
  studyRequired(cfg);
  const course = text(body, 'course', { required: true, max: 40 });
  const target = text(body, 'target', { max: 8, re: /^([A-Za-z][+-]?|\d{1,3}(\.\d+)?%?)$/ });
  return whatIf(standingFor(cfg, course), target ? target.replace(/%$/, '') : null);
}

// ---------- bank (Plaid) ----------

// One Plaid Link page at a time, per dashboard server: started by POST /api/bank/link, it serves a
// one-time random path on its own random port with Plaid's strict CSP (lib/plaid-link.mjs) and
// stops after one bank is linked, on failure, or after 15 minutes.
export function createLinkManager({ timeoutMs = 15 * 60000, listen } = {}) {
  let cur = null;
  const close = () => {
    if (!cur) return;
    clearTimeout(cur.timer);
    try { cur.link.server.close(); cur.link.server.closeAllConnections?.(); } catch { /* already closed */ }
  };
  return {
    state() {
      if (!cur) return { status: 'idle' };
      return { status: cur.status, url: cur.status === 'waiting' ? cur.url : undefined, expires_at: cur.status === 'waiting' ? cur.expires : undefined, linked: cur.linked, message: cur.message };
    },
    async start(cfg) {
      const client = clientFor(cfg);
      const creds = plaidCreds(cfg.pointer);
      const s = cfg.settings;
      const countries = (Array.isArray(s.plaid_country_codes) ? s.plaid_country_codes : String(s.plaid_country_codes || 'US').split(','))
        .map((c) => String(c).trim().toUpperCase()).filter(Boolean);
      const store = readStore(); const uid = userId(store); writeStore(store);
      const lt = await client.linkToken({ userId: uid, countryCodes: countries, daysRequested: daysRequested(s) });
      close();
      const link = createLinkServer({
        linkToken: lt.link_token, envName: creds.env,
        onSuccess: (publicToken, { institutionName }) => completeLink(cfg, client, publicToken, { countryCodes: countries, hintName: institutionName }),
      });
      const port = await listen(link.server, 0);
      const me = { link, status: 'waiting', url: `http://127.0.0.1:${port}/${link.pathToken}`, expires: new Date(Date.now() + timeoutMs).toISOString() };
      me.timer = setTimeout(() => link.fail(new Error('No bank was connected within 15 minutes. Press Link a bank again.')), timeoutMs);
      me.timer.unref?.();
      cur = me;
      link.done.then((r) => { me.status = 'linked'; me.linked = { institution: r.linked, accounts: r.accounts, warning: r.warning }; },
        (e) => { me.status = 'failed'; me.message = scrubPlaid(e.message, [creds.clientId, creds.secret]); })
        .finally(() => { if (cur === me) close(); else { clearTimeout(me.timer); try { link.server.close(); } catch { /* closed */ } } });
      return { url: me.url, expires_at: me.expires, env: creds.env };
    },
    close,
  };
}

export function bankView(cfg, links) {
  const st = plaidStatus(cfg.pointer);
  let items = [];
  try { items = readStore().items.map(publicItem); } catch { /* unreadable store: show none */ }
  return {
    configured: st.configured, env: st.env,
    // Never the keys: the client id's last four, and whether the secret is set.
    client_id: st.configured ? st.client_id : '', secret: plaidCreds(cfg.pointer).secret ? 'set' : '',
    from_env: Object.values(st.source).some((v) => String(v).startsWith('env')),
    envs: PLAID_ENVS, items, link: links.state(),
    sync_on_briefing: cfg.settings.plaid_sync_on_briefing !== false,
  };
}

function bankKeys(cfg, body) {
  fields(body, ['client_id', 'secret', 'env', 'clear']);
  if (flag(body, 'clear')) { clearPlaidKeys(cfg); return { plaid_keys: 'removed' }; }
  const id = text(body, 'client_id', { required: true, max: 64 });
  const secret = text(body, 'secret', { required: true, max: 128 });
  const env = text(body, 'env', { required: true, max: 16 });
  try { return storePlaidKeys(cfg, { clientId: id, secret, env }); } catch (e) { throw new ActionError(422, 'invalid', e.message); }
}

async function bankSync(cfg, body) {
  fields(body, ['institution']);
  const ref = text(body, 'institution', { max: 80 });
  const creds = plaidCreds(cfg.pointer);
  let res;
  try { res = await syncAll(cfg, { client: clientFor(cfg), ref: ref || null }); } catch (e) { throw new ActionError(422, 'failed', scrubPlaid(e.message, [creds.clientId, creds.secret])); }
  // A bank that didn't sync is its own row with `error` (#127). None synced: an error for the page.
  // Some did: the failed ones read as "0 new" with a note, in the shape the page already shows.
  const hide = (t) => scrubPlaid(t, [creds.clientId, creds.secret]);
  if (res.failed && res.failed === res.items.length) throw new ActionError(422, 'failed', hide(res.items.map((i) => `${i.institution}: ${i.fix || i.error}`).join(' ')));
  res.items = res.items.map((i) => (i.error ? { institution: i.institution, created: 0, updated: 0, removed: 0, error: hide(i.error), note: `didn't sync: ${hide(i.fix || i.error)}` } : i));
  return res;
}

async function bankUnlink(cfg, body) {
  fields(body, ['institution', 'forget', 'confirmed']);
  const ref = text(body, 'institution', { required: true, max: 80 });
  return unlinkItem(cfg, ref, { confirmed: flag(body, 'confirmed'), forget: flag(body, 'forget') });
}

// ---------- email (Resend keys; never sends) ----------

function emailKey(cfg, body) {
  fields(body, ['inbox', 'key', 'clear']);
  const name = text(body, 'inbox', { max: 32, re: /^[a-z][a-z0-9_]{0,31}$/ });
  if (flag(body, 'clear')) { const r = storeInboxKey(cfg, name, null); return { inbox: name || null, key: r.key }; }
  const key = text(body, 'key', { required: true, max: 220 });
  try { storeInboxKey(cfg, name, key); } catch (e) { throw new ActionError(422, 'invalid', scrubResend(e.message, key)); }
  return { inbox: name || null, key: 'set' };
}

// Lists one received email (a read) to prove the key works. Never sends anything.
async function emailTest(cfg, body) {
  fields(body, ['inbox']);
  const name = text(body, 'inbox', { max: 32, re: /^[a-z][a-z0-9_]{0,31}$/ });
  const all = inboxes(cfg.settings);
  const inbox = name ? all.find((i) => i.name === name) : all.find(isApiInbox);
  if (!inbox) throw new ActionError(404, 'no_inbox', name ? `No inbox "${name}"` : 'No Resend inbox to test');
  if (!isApiInbox(inbox)) throw new ActionError(409, 'connector', `${inbox.name} uses a connector set up inside Claude; there is nothing to test from here.`);
  const { key, source } = inboxKeyFor(cfg.pointer, inbox);
  if (!key) return { inbox: inbox.name, ok: false, message: 'No API key on this computer yet.' };
  const hide = (t) => allKeys(cfg.pointer).reduce((x, k) => scrubResend(x, k), scrubResend(t, key));
  try {
    await API_BACKENDS[inbox.provider].client(cfg, inbox).listReceived({ limit: 1 });
    return { inbox: inbox.name, ok: true, key_source: /env/.test(source) ? 'environment' : 'this computer', message: 'Resend accepted the key.' };
  } catch (e) {
    return { inbox: inbox.name, ok: false, message: hide(e.message) };
  }
}

// ---------- reading aloud (the ElevenLabs key; never speaks) ----------

function voiceKey(cfg, body) {
  fields(body, ['key', 'clear']);
  if (flag(body, 'clear')) { storeElevenKey(cfg, null); return { key: elevenKeyState(cfg) === 'environment' ? 'environment' : 'missing' }; }
  const key = text(body, 'key', { required: true, max: 220 });
  try { storeElevenKey(cfg, key); } catch (e) { throw new ActionError(422, 'invalid', scrubElevenKey(e.message, key)); }
  return { key: 'set' };
}

// The built-in Kokoro's one-time set-up (#108): installs its runtime into the plugin's data folder
// and downloads the model. Only from the page's own Set up button (confirmed: true), and it runs in
// the background: GET /api/tts shows its progress. Never from a scheduled run.
function voiceSetup(cfg, body, kokoro) {
  fields(body, ['confirmed']);
  const local = kokoro || localKokoro();
  const st = local.status(cfg);
  if (st.state === 'ready') return { started: false, built_in: st };
  if (!flag(body, 'confirmed')) throw new ConfirmError(`This downloads about ${st.download_mb.total} MB into ${st.folder} and runs Kokoro on this computer.`);
  local.setup(cfg).catch(() => { /* shown through status() */ });
  return { started: true, built_in: local.status(cfg) };
}

// ---------- scheduled jobs ----------

export function scheduleView(cfg) {
  const kind = scheduler();
  const wanted = scheduledJobs(cfg.settings, { plaidLinked: linkedBanks() }).map((j) => ({ kind: j.kind, time: j.time, times: j.times.map((t) => t.time), days: j.weekdays.length }));
  let installed = [];
  // A job with several times is several crontab lines: one entry per kind.
  try { installed = [...new Set(installedJobs().map((j) => j.kind))].map((kind) => ({ kind })); } catch { /* can't read: none */ }
  const same = wanted.length === installed.length && wanted.every((w) => installed.some((i) => i.kind === w.kind));
  return { scheduler: kind, supported: kind === 'launchd' || kind === 'cron', wanted, installed, in_sync: same, command: 'sec schedule install', remove_command: 'claude-secretary uninstall' };
}

// The same install/remove as `sec schedule install`: launchd agents or crontab lines that run
// `claude -p` with the tools in briefing_allowed_tools (which the dashboard can't change).
// Always behind the confirm step.
// How many banks are linked (the bank sync job runs only while one is).
function linkedBanks() { try { return plaidSummary()?.linked || 0; } catch { return 0; } }

function scheduleAction(cfg, body) {
  fields(body, ['action', 'confirmed']);
  const action = text(body, 'action', { required: true, re: /^(install|remove)$/ });
  if (!flag(body, 'confirmed')) throw new ConfirmError(action === 'install' ? 'This replaces your scheduled jobs (briefs, inbox triage, bank sync, study scan) with the ones in Settings.' : 'This removes every scheduled secretary job.');
  const view = scheduleView(cfg);
  if (!view.supported) throw new ActionError(409, 'unsupported', `Scheduled jobs aren't supported on ${process.platform} yet. Use your system's task scheduler.`);
  if (action === 'remove') { const r = removeSchedule(); logAction(cfg, { action: 'schedule_briefings', target: r.scheduler, summary: 'removed from the dashboard' }); return { ...r, schedule: scheduleView(cfg) }; }
  if (!cfg.settingsFound) throw new ActionError(409, 'not_set_up', 'Save your settings first: no Settings.md yet.');
  const claude = findClaude();
  if (!claude) throw new ActionError(422, 'no_claude', 'Could not find the claude command. Run `sec schedule install --claude /path/to/claude` in a terminal.');
  const r = installSchedule({ settings: cfg.settings, cwd: cfg.rootDir, claude, sec: findSec(), plaidLinked: linkedBanks() });
  logAction(cfg, { action: 'schedule_briefings', target: r.scheduler, summary: r.jobs.map((j) => `${j.kind} ${j.time}`).join(', ') || 'none' });
  return { scheduler: r.scheduler, jobs: r.jobs.map((j) => ({ kind: j.kind, time: j.time })), schedule: scheduleView(cfg) };
}

// ---------- features: every capability, its state and where it is set up ----------

export function featuresView(cfg, links) {
  const s = cfg.settings;
  const cal = { backend: s.calendar_backend, feeds: (s.calendar_feeds || []).length, apple: String(s.calendar_apple) === 'macos', permission: permission(s, 'manage_calendar') };
  if (s.calendar_backend === 'remote-ics') { try { cal.file = !!s.calendar_file && fs.existsSync(calendarFile(s)); } catch { cal.file = false; } }
  const ib = inboxes(s).map((i) => {
    const row = { name: i.name, provider: i.provider };
    if (isApiInbox(i)) { const src = inboxKeyFor(cfg.pointer, i).source; row.key = src === 'none' ? 'missing' : /RESEND_API_KEY_|resend_api_key_/.test(src) ? 'own' : 'shared'; }
    return row;
  });
  const bank = bankView(cfg, links);
  const eg = detectEngram(s);
  let finished = 0;
  try { finished = timeRecords(cfg).filter((r) => r.action === 'finish').length; } catch { /* none */ }
  return {
    calendar: { status: s.calendar_backend === 'connector' ? 'connected' : cal.file === false ? 'not_set_up' : 'on', ...cal },
    email: { status: ib.length ? 'on' : 'off', inboxes: ib, list: usesInboxList(s), permission: permission(s, 'send_email') },
    bank: { status: bank.items.length ? 'linked' : bank.configured ? 'keys_set' : 'not_connected', env: bank.env, linked: bank.items.length, last_sync: bank.items.map((i) => i.last_sync).filter(Boolean).sort().at(-1) || null },
    study: { status: studyOn(s) ? 'on' : 'off', school: s.school || '', term_name: s.term_name || '' },
    engram: { status: String(s.engram_home || '').trim().toLowerCase() === 'off' ? 'off' : eg ? 'detected' : 'not_detected', url: eg?.url || undefined },
    time: { status: s.time_tracking ? 'on' : 'off', finished },
    day_plan: { status: String(s.day_planning || 'off') === 'on' ? 'on' : 'off', routines: Array.isArray(s.day_routines) ? s.day_routines.length : 0 },
    schedule: scheduleView(cfg),
  };
}

export function timeView(cfg, { days = 0, now = Date.now() } = {}) {
  const st = timeStats(cfg, { days, now });
  return { enabled: !!cfg.settings.time_tracking, ...st, now: formatLocal(now, cfg.settings.timezone) };
}

// After an early Finish on Today (#73): start the next block now, or take free time until it.
// Same lib function and gate as `sec time reflow`; publishes when the upload command can run.
async function timeReflow(cfg, body, { now }) {
  fields(body, ['uid', 'choice', 'next_uid', 'at', 'dry_run', 'confirmed']);
  const uid = text(body, 'uid', { max: 300, required: true });
  const choice = text(body, 'choice', { required: true, re: /^(pull|free)$/ });
  const nextUid = text(body, 'next_uid', { max: 300 }) || null;
  const at = text(body, 'at', { re: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/ }) || null;
  const dryRun = flag(body, 'dry_run');
  let r;
  try {
    // dry_run: the server's own plan for the confirm step to show; `at` from it then pins the yes.
    r = await reflow(cfg, { uid, choice, nextUid, at, dryRun, confirmed: flag(body, 'confirmed'), ...(now ? { now } : {}) });
  } catch (e) {
    if (e instanceof ReflowError) throw new ActionError(e.code === 'no_event' ? 404 : 409, e.code, e.message);
    throw e;
  }
  if (dryRun) return r;
  const pub = hasPublish(cfg.settings) ? publishLogged(cfg, `reflow ${r.finished.summary}`) : null;
  const { file, backup, ...rest } = r;
  return { ...rest, published: pub ? pub.status === 0 : false };
}

// The day plan's changes on Today (#101): same lib function and gate as `sec day apply`. The
// confirm step shows the server's own dry run; the yes carries its change_id, and a plan that has
// changed since is refused (409 "changed") so a yes never applies other changes.
async function dayApply(cfg, body, { now }) {
  fields(body, ['date', 'expect', 'dry_run', 'confirmed']);
  const date = text(body, 'date', { required: true, re: /^\d{4}-\d{2}-\d{2}$/ });
  const expect = text(body, 'expect', { max: 40, re: /^[0-9a-f]{12}$/ }) || null;
  const dryRun = flag(body, 'dry_run');
  if (!dryRun && !expect) throw new ActionError(400, 'missing', 'expect is required: confirm the changes that were shown');
  let r;
  try {
    r = await applyDayPlan(cfg, date, { dryRun, expect, confirmed: flag(body, 'confirmed'), ...(now ? { now } : {}) });
  } catch (e) {
    if (e instanceof DayPlanError) throw new ActionError(409, e.code, e.message);
    throw e;
  }
  if (dryRun || !r.applied) return r;
  const pub = hasPublish(cfg.settings) ? publishLogged(cfg, `day plan ${date}`) : null;
  const { file, backup, ...rest } = r;
  return { ...rest, published: pub ? pub.status === 0 : false };
}

// ---------- the income-based budget (#146) ----------
// Writes the plan the page showed into the budget note's limit_* fields (making the note if there is
// none). The server works the plan out again: only if its key still matches is anything written.
async function budgetApply(cfg, body, { now }) {
  fields(body, ['key']);
  const { expensesData } = await import('./dashboard.mjs'); // lazily: dashboard.mjs leads back here
  const key = text(body, 'key', { required: true, re: /^[0-9a-f]{12}$/ });
  const d = expensesData(cfg, { now: now ?? Date.now() });
  const plan = d.plan;
  if (!plan?.key) throw new ActionError(409, 'not_ready', 'There is not enough income history for a plan yet.');
  if (plan.key !== key) throw new ActionError(409, 'changed', 'The plan changed since the page showed it. The page has the latest.');
  if (!plan.categories.length) throw new ActionError(409, 'no_categories', 'There is no spending to split the budget across yet.');
  const limits = Object.fromEntries(plan.categories.map((c) => [`limit_${c.category.replace(/[^a-z0-9_-]/gi, '_').toLowerCase()}`, c.suggested]));
  const note = findNotes(cfg, { type: 'budget' })[0];
  let rel;
  if (note) { setFields(cfg, note.path, { ...limits, based_on: 'income', planned: formatLocal(now ?? Date.now(), cfg.settings.timezone).slice(0, 10) }); rel = note.path; }
  else rel = path.relative(cfg.vault, createNote(cfg, { type: 'budget', title: 'Budget', fields: { ...limits, based_on: 'income' }, body: '# Budget\n\nMonthly limits per category, planned from income on the dashboard.\n' }));
  logAction(cfg, { action: 'budget_planned', target: rel, summary: `spending ${plan.spending} a month from income ${plan.income.monthly}, savings ${plan.savings}, loans ${plan.debt_payments}`, status: 'done' });
  return { ok: true, spending: plan.spending, categories: plan.categories.length };
}

// Covers this month's overages from other categories (#148): move_<YYYY>_<MM>_<category> fields on
// the budget note, added to any moves already made this month. The regular limits stay.
// { key } moves all of them; { move_key } just that one (#153).
async function budgetReallocate(cfg, body, { now }) {
  fields(body, ['key', 'move_key']);
  const key = text(body, 'key', { re: /^[0-9a-f]{12}$/ });
  const moveKey = text(body, 'move_key', { re: /^[0-9a-f]{12}$/ });
  if (!key === !moveKey) throw new ActionError(400, 'bad_request', 'Give key (every move) or move_key (one move).');
  const { expensesData } = await import('./dashboard.mjs');
  const d = expensesData(cfg, { now: now ?? Date.now() });
  const all = d.reallocation;
  if (!all?.key) throw new ActionError(409, 'nothing', 'Nothing is over budget with room elsewhere to cover it.');
  let r = all;
  if (key && all.key !== key) throw new ActionError(409, 'changed', 'Spending changed since the page showed it. The page has the latest.');
  if (moveKey) {
    const i = (all.move_keys || []).indexOf(moveKey);
    if (i < 0) throw new ActionError(409, 'changed', 'That move changed since the page showed it. The page has the latest.');
    r = { moves: [all.moves[i]], uncovered: all.uncovered };
  }
  const note = findNotes(cfg, { type: 'budget' })[0];
  if (!note) throw new ActionError(409, 'no_budget', 'There is no budget note.');
  const prefix = `move_${d.month.replace('-', '_')}_`;
  const sum = {};
  for (const m of r.moves) { sum[m.from] = (sum[m.from] || 0) - m.amount; sum[m.to] = (sum[m.to] || 0) + m.amount; }
  const set = {};
  for (const [c, v] of Object.entries(sum)) { const k = `${prefix}${c.replace(/[^a-z0-9_-]/gi, '_').toLowerCase()}`; set[k] = Math.round(((Number(note[k]) || 0) + v) * 100) / 100; }
  setFields(cfg, note.path, set);
  logAction(cfg, { action: 'budget_reallocated', target: note.path, summary: r.moves.map((m) => `${m.amount} ${m.from} → ${m.to}`).join('; ').slice(0, 300), status: 'done' });
  return { ok: true, moves: r.moves, uncovered: r.uncovered };
}

// The user's own call on a deposit the bank sync wasn't sure about (#145); Claude makes the same call in the bank job.
function creditDecide(cfg, body) {
  fields(body, ['id', 'decision']);
  const id = text(body, 'id', { required: true, max: 80, re: /^[A-Za-z0-9_-]+$/ });
  const decision = text(body, 'decision', { required: true, re: /^(refund|income|not)$/ });
  try { return decideCredit(cfg, id, decision, { reason: 'decided on the dashboard' }); } catch (e) { throw new ActionError(404, 'not_found', e.message); }
}

// ---------- Held for you (#107): close a follow-up or a draft, dismiss a blocked action ----------
// These edit one note's frontmatter in place (or, for a dismissal, a file in the cache) and add a
// Log.md row. Nothing is sent, so there is no permission gate: "sent" means the user sent the draft
// themselves. The note must be one of the panel's own items (lib/held.mjs).

const NOTE_PATH = { max: 400, required: true };

function heldFollowupDone(cfg, body, { now }) {
  fields(body, ['path']);
  return followupDone(cfg, text(body, 'path', NOTE_PATH), { via: 'dashboard', ...(now ? { now } : {}) });
}

function heldDraft(cfg, body, { now }) {
  fields(body, ['path', 'status']);
  const p = text(body, 'path', NOTE_PATH);
  const status = text(body, 'status', { required: true, re: /^(sent|discarded)$/ });
  return markDraft(cfg, p, status, { via: 'dashboard', ...(now ? { now } : {}) });
}

function heldDismiss(cfg, body, { now }) {
  fields(body, ['when', 'action', 'target']);
  const when = text(body, 'when', { required: true, max: 25, re: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/ });
  const action = text(body, 'action', { required: true, max: 60, re: /^[a-z][a-z0-9_]*$/ });
  const target = text(body, 'target', { max: 400 }); // can be empty, as in Log.md
  return dismissBlocked(cfg, { when, action, target }, { ...(now ? { now } : {}) });
}

// Needs your input (#120): hide one item (a conflict, a draft, a follow-up) from Today's panel.
function inputDismiss(cfg, body, { now }) {
  fields(body, ['key']);
  return dismissItem(cfg, text(body, 'key', { required: true, max: 420 }), { ...(now ? { now } : {}) });
}

// ---------- dispatch ----------

export const ACTION_NAMES = [
  'study/preview', 'study/sync-courses', 'study/scan', 'study/plan', 'study/session', 'study/grade', 'study/whatif',
  'bank/keys', 'bank/link', 'bank/sync', 'bank/unlink', 'email/key', 'email/test', 'voice/key', 'voice/setup', 'schedule', 'time/reflow', 'day/apply', 'budget/apply', 'budget/reallocate', 'credit/decide', 'calendar/connector-sync',
  'held/followup-done', 'held/draft', 'held/dismiss', 'input/dismiss',
];

export async function runAction(cfg, name, body, { links, now, connectorClaude, kokoro } = {}) {
  try {
    switch (name) {
      case 'study/preview': fields(body, ['pattern']); return await coursePreview(cfg, text(body, 'pattern', { max: 160 }));
      case 'study/sync-courses': fields(body, []); studyRequired(cfg); return await syncCourses(cfg);
      case 'study/scan': fields(body, []); studyRequired(cfg); return await scan(cfg);
      case 'study/plan': return await studyPlan(cfg, body, { now });
      case 'study/session': return studySession(cfg, body);
      case 'study/grade': return studyGrade(cfg, body);
      case 'study/whatif': return studyWhatIf(cfg, body);
      case 'bank/keys': return bankKeys(cfg, body);
      case 'bank/link': fields(body, []); return await links.start(cfg);
      case 'bank/sync': return await bankSync(cfg, body);
      case 'bank/unlink': return await bankUnlink(cfg, body);
      case 'email/key': return emailKey(cfg, body);
      case 'email/test': return await emailTest(cfg, body);
      case 'voice/key': return voiceKey(cfg, body);
      case 'voice/setup': return voiceSetup(cfg, body, kokoro);
      case 'schedule': return scheduleAction(cfg, body);
      case 'time/reflow': return await timeReflow(cfg, body, { now });
      case 'day/apply': return await dayApply(cfg, body, { now });
      case 'budget/apply': return await budgetApply(cfg, body, { now });
      case 'budget/reallocate': return await budgetReallocate(cfg, body, { now });
      case 'credit/decide': return creditDecide(cfg, body);
      case 'held/followup-done': return heldFollowupDone(cfg, body, { now });
      case 'held/draft': return heldDraft(cfg, body, { now });
      case 'held/dismiss': return heldDismiss(cfg, body, { now });
      case 'input/dismiss': return inputDismiss(cfg, body, { now });
      // Reads the connector calendar into the local cache (#64): a read-only `claude -p`, nothing
      // written to the calendar or the vault. One at a time, at most every 30 seconds.
      case 'calendar/connector-sync': {
        fields(body, []);
        if (cfg.settings.calendar_backend !== 'connector') throw new ActionError(409, 'not_connector', 'Your calendar is not a connector.');
        return await syncOnce(cfg, { ...(connectorClaude !== undefined ? { claude: connectorClaude } : {}), ...(now ? { now } : {}) });
      }
      default: throw new ActionError(404, 'not_found', 'No such action');
    }
  } catch (e) {
    if (e instanceof ActionError) throw e;
    if (e instanceof HeldError) throw new ActionError(e.status, e.code, e.message);
    if (e instanceof GateError) {
      throw e.code === 'permission_off'
        ? new ActionError(403, 'permission_off', `Changing your calendar is off (permission_manage_calendar). Set it to Ask or Auto in Settings to book from here.`)
        : new ActionError(428, 'needs_confirmation', 'Confirm first: changing your calendar is set to Ask.');
    }
    if (e instanceof ConfirmError) throw new ActionError(428, 'needs_confirmation', e.message.replace(/ Get the user's yes, then re-run with --confirmed\.$/, ''));
    // Errors from the lib functions are the user's to fix ("no assessment matches…"). Scrub any
    // key this computer knows before the text leaves.
    const c = plaidCreds(cfg.pointer);
    const msg = scrubElevenKey(allKeys(cfg.pointer).reduce((t, k) => scrubResend(t, k), scrubPlaid(String(e.message || 'Failed'), [c.clientId, c.secret])), elevenKey(cfg.pointer).key);
    throw new ActionError(422, e.code === 'NEEDS_UNITS' ? 'needs_units' : 'failed', msg);
  }
}

