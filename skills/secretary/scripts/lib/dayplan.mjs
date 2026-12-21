// Minute-by-minute day planning (#70), opt-in with `day_planning: on`. With it off nothing here
// runs: `sec ics free`, study planning, briefings and the dashboard behave as before.
//
// The calendar is the plan (#101). A day plan lays out wake to bed: the calendar's events, travel
// around events with a location, the user's routines (from `day_routines`) in their windows, and
// whatever is left as free time (slack). What the calendar is missing comes back as a change set:
// routine and travel events to add (marked as the secretary's), and flexible blocks to move or
// trim. Appointments with a location and events with other people are fixed. Only what can't be
// fixed is a conflict, each with one suggested change. `applyDayPlan` writes the change set to a
// remote-ics calendar behind permission_manage_calendar (`sec day apply`, POST /api/day/apply);
// with a connector calendar the calendar skill makes the same changes with the connector's tools.
//
// A routine is one line: "<name> <minutes>[-<max minutes>] [<where>]", where <where> is
//   after wake      back to back from wake-up, in the order listed
//   before bed      back to back up to bedtime, the last listed nearest bed
//   HH:MM-HH:MM     anywhere inside that window
//   (nothing)       anywhere between wake and bed
// e.g. "Shower 15 after wake", "Lunch 30-45 11:30-13:30", "Wind down 30 before bed".
// The length grows from the time log (same estimate as task blocks), up to the max when given.
// An event already on the calendar named like a routine (or a meal inside a meal routine's
// window, by dial_break_words) is that routine: nothing new is added for it.

import crypto from 'node:crypto';
import { collectEvents, readMain, writeMain, backup } from './calendar.mjs';
import { parseCalendar, addEvent, rewriteEvent, patchEventLines, newUid, mergeableRuns, applyMerges } from './ics.mjs';
import { checkGate, permission, readPointer } from './config.mjs';
import { connectorStatus } from './connector-cal.mjs';
import { googleConfig } from './google-cal.mjs';
import { logAction } from './vault.mjs';
import { timeEstimate, timeStatus } from './timelog.mjs';
import { formatLocal, parseWhen, addDays, zonedToUtc } from './tz.mjs';

// Same values as defaultSettings() in config.mjs, for settings objects built without it.
export const DAY_PLAN_DEFAULTS = {
  day_planning: 'off', day_wake: '07:00', day_bed: '23:00', day_wake_weekend: '08:30', day_bed_weekend: '23:30',
  day_routines: ['Get going 20 after wake', 'Shower 15 after wake', 'Breakfast 20 06:30-10:00', 'Lunch 30-45 11:30-13:30', 'Dinner 45 17:30-19:30', 'Wind down 30 before bed'],
  day_travel_min: 15,
};

const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const MIN = 60000;
export const dayPlanningOn = (s) => String(s?.day_planning || 'off') === 'on';

export function parseRoutine(line) {
  const m = String(line ?? '').trim().match(/^(.+?)\s+(\d{1,3})(?:\s*-\s*(\d{1,3}))?(?:\s*min)?(?:\s+(after wake|before bed|(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})))?$/i);
  if (!m) return null;
  const pad = (t) => (t && t.length === 4 ? `0${t}` : t);
  const min = Number(m[2]); const max = m[3] ? Number(m[3]) : null;
  if (!(min > 0) || (max !== null && max < min)) return null;
  const where = m[4] ? m[4].toLowerCase() : '';
  const r = { name: m[1].trim(), min, max, anchor: where === 'after wake' ? 'wake' : where === 'before bed' ? 'bed' : null, window: null };
  if (m[5]) {
    const ws = pad(m[5]); const we = pad(m[6]);
    if (!HM.test(ws) || !HM.test(we) || ws >= we) return null;
    r.window = [ws, we];
  }
  return r;
}

export function validateDayPlan(s) {
  const errs = [];
  if (!['off', 'on'].includes(String(s.day_planning ?? 'off'))) errs.push('day_planning must be off or on');
  for (const k of ['day_wake', 'day_bed', 'day_wake_weekend', 'day_bed_weekend']) if (s[k] !== undefined && !HM.test(String(s[k]))) errs.push(`${k} must be HH:MM`);
  for (const [w, b] of [['day_wake', 'day_bed'], ['day_wake_weekend', 'day_bed_weekend']]) if (HM.test(String(s[w])) && HM.test(String(s[b])) && String(s[w]) >= String(s[b])) errs.push(`${w} must be before ${b}`);
  const n = Number(s.day_travel_min ?? 15); if (!Number.isInteger(n) || n < 0 || n > 240) errs.push('day_travel_min must be a whole number from 0 to 240');
  for (const r of (Array.isArray(s.day_routines) ? s.day_routines : [])) if (!parseRoutine(r)) errs.push(`day_routines: "${r}" should look like "Lunch 30-45 11:30-13:30", "Shower 15 after wake" or "Wind down 30 before bed"`);
  return errs;
}

const at = (date, hm, tz) => { const [y, mo, d] = date.split('-').map(Number); const [h, mi] = hm.split(':').map(Number); return zonedToUtc(y, mo, d, h, mi, 0, tz); };
const isWorkDay = (s, date, tz) => {
  const wd = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(`${date}T12:00:00Z`).getUTCDay()];
  return (s.work_days || []).map((d) => String(d).toLowerCase().slice(0, 3)).includes(wd);
};
const overlap = (a, b) => a.start < b.end && b.start < a.end;
const hm = (ms, tz) => formatLocal(ms, tz).slice(11);

// How long a routine runs: its minimum, grown by the time log when there's enough history.
function lengthOf(cfg, r) {
  let len = r.min;
  try {
    const est = timeEstimate(cfg, r.name, { duration: r.min });
    if (est.enough_data && est.suggested_min > len) len = est.suggested_min;
  } catch { /* no time log */ }
  return r.max ? Math.min(len, r.max) : len;
}

const routineList = (s) => (Array.isArray(s.day_routines) ? s.day_routines : []).map(parseRoutine).filter(Boolean);
export const routineLengths = (cfg) => Object.fromEntries(routineList({ ...DAY_PLAN_DEFAULTS, ...cfg.settings }).map((r) => [r.name, lengthOf(cfg, r)]));

// ---------- what the planner may change (#101) ----------

const ROUND_MIN = 5; // a trimmed edge lands on the 5-minute grid (13:59 → 14:00)
const MIN_BLOCK_MIN = 15; // a block is never trimmed below this: that's reported instead
export const DEFAULT_BREAK_WORDS = ['breakfast', 'brunch', 'lunch', 'dinner', 'supper', 'break', 'meal', 'snack'];

const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Whole words (or a phrase) in a title, any language, case-insensitive.
export const hasWords = (title, phrase) => {
  const w = String(phrase ?? '').toLowerCase().trim();
  return !!w && new RegExp(`(^|[^\\p{L}\\p{N}])${esc(w)}($|[^\\p{L}\\p{N}])`, 'u').test(String(title ?? '').toLowerCase());
};
const breakWords = (s) => (Array.isArray(s.dial_break_words) ? s.dial_break_words : DEFAULT_BREAK_WORDS).map(String).filter(Boolean);
const isMeal = (title, words) => words.some((w) => hasWords(title, w));

// The day's own frame (#132): getting up, showering, meals, winding down, sleep, free time and plan
// travel. The written plan lists them; read aloud they sound stiff and bury the real events. A
// routine-looking event with a place ("Dinner at Ember", a reservation) or with someone ("Lunch with
// Sam") is a real event, and so is a trip you booked ("Flight to Denver"). All-day events never are.
const ROUTINE_WORDS = ['wake', 'wake up', 'get up', 'get going', 'get ready', 'morning routine', 'shower', 'wind down', 'bedtime', 'sleep', 'free time'];
// A trip you booked ("Flight to Denver", "Train to NYC") is a real event even though the planner
// files it as travel; a commute or the plan's own travel buffer is part of the frame.
const TRIP_RE = /^\s*(fly|flight|train|bus)\s+(to|from)\b/iu;
export function isRoutineItem(item, settings = {}) {
  if (!item || item.allDay) return false;
  const title = String(item.title ?? item.summary ?? '');
  if (!item.add && TRIP_RE.test(title)) return false;
  if (['routine', 'sleep', 'free', 'travel'].includes(item.kind)) return true;
  if (!title.trim() || String(item.location ?? '').trim()) return false;
  if (/\bwith\b|@/iu.test(title)) return false;
  const s = { ...DAY_PLAN_DEFAULTS, ...settings };
  if (isTravel(title)) return true;
  if (routineList(s).some((r) => hasWords(title, r.name))) return true;
  return isMeal(title, breakWords(s)) || ROUTINE_WORDS.some((w) => hasWords(title, w));
}

// An event that is itself the trip ("Travel to Floyd's", "Commute", "Drive home") gets no buffer.
const TRAVEL_RE = /^\s*(travel|commute|commuting)\b|^\s*(drive|walk|ride|bike|cycle|fly|flight|train|bus|transit)\s+(to|from|home|back)\b/iu;
export const isTravel = (title) => TRAVEL_RE.test(String(title ?? ''));

// Titles that name a focus or work block: the only events the user made that the planner may
// trim on a connected calendar (#101 review). Whole words, case-insensitive.
export const WORK_BLOCK_WORDS = ['focus', 'focus time', 'deep work', 'work block', 'work session', 'heads down', 'study block', 'study session'];
export const isWorkBlock = (title) => WORK_BLOCK_WORDS.some((w) => hasWords(title, w));

// Whether the planner may move or trim an event, by where it lives. remote-ics: the secretary's own
// one-off events in the calendar file (what `sec ics update` edits without --force). connector:
// the connected calendar's events the calendar skill can edit one occurrence at a time, but only
// these (as remote-ics needs --force for the rest): events the secretary made (their description
// starts "Planned by the secretary"), focus or work blocks by title, and a meal matched to one of
// the user's routines (decided once routines are matched, in planFromEvents). Everything else the
// user made, feeds, Apple Calendar and anything read-only stay where they are.
export function editable(e, s, { meal = false } = {}) {
  const src = String(e.source || '');
  if (s.calendar_backend === 'connector') {
    if (!(src.startsWith('connector:') || src.startsWith('google:'))) return false;
    return !!e.ours || isWorkBlock(e.summary) || meal;
  }
  return src === 'main' && !!e.ours && !e.recurring;
}

// Pure planner: events are the day's occurrences (ms), already collected.
//
// Appointments with a location, events with other people, travel and anything the planner may not
// edit are fixed. Flexible blocks (the secretary's own, focus and work blocks, the user's own meal
// instances) give way: travel goes around fixed events, a meal already on the calendar counts as
// its routine and moves inside its window only when something fixed is in the way, new routines
// take free time first and a work block's time only when there is none, and work blocks are then
// trimmed around all of that. The result is a change set (`changes`) and the few things it can't
// fix (`conflicts`, each with one suggested change). Nothing here writes the calendar.
export function planFromEvents(cfg, date, events, { lengths = null } = {}) {
  const s = { ...DAY_PLAN_DEFAULTS, ...cfg.settings }; const tz = s.timezone;
  const work = isWorkDay(s, date, tz);
  const wakeHm = work ? s.day_wake : s.day_wake_weekend; const bedHm = work ? s.day_bed : s.day_bed_weekend;
  const wake = at(date, wakeHm, tz); const bed = at(date, bedHm, tz);
  const dayStart = parseWhen(date, tz); const dayEnd = parseWhen(addDays(date, 1), tz);
  const words = breakWords(s);
  const span = (a, b) => `${hm(a, tz)}–${hm(b, tz)}`;
  const conflicts = [];

  // 1. The day's timed, busy events.
  const evs = events.filter((e) => !e.allDay && !e.transparent && e.status !== 'CANCELLED' && e.end > dayStart && e.start < dayEnd)
    .map((e) => {
      const title = e.summary || 'Untitled';
      const start = Math.max(e.start, dayStart); const end = Math.min(e.end, dayEnd);
      const travel = isTravel(title);
      const meal = isMeal(title, words);
      const flexible = !travel && !e.location && !(Number(e.others) > 0) && start === e.start && end === e.end && editable(e, s, { meal });
      return { kind: travel ? 'travel' : 'event', title, start, end, uid: e.uid, event_id: e.event_id || undefined, location: e.location || undefined, ours: e.ours || undefined, source: e.source, recurring: e.recurring || undefined, flexible, meal, mealOnly: flexible && meal && s.calendar_backend === 'connector' && !e.ours && !isWorkBlock(title) };
    })
    .sort((a, b) => a.start - b.start);
  const placed = []; // what the plan adds: travel and routines
  const busyAll = (skip = null) => [...evs, ...placed].filter((x) => x !== skip);
  // What a work block gives way to: everything but other flexible work blocks.
  const solid = (x) => !x.flexible || !!x.routine || placed.includes(x);
  const busyHard = (skip = null) => busyAll(skip).filter(solid);
  const fitsAt = (start, ms, busy) => !busy.some((x) => overlap(x, { start, end: start + ms }));
  // Earliest free start of `ms` inside [from, to), against `busy`.
  const firstFit = (from, to, ms, busy) => {
    let t = from;
    while (t + ms <= to) {
      const block = busy.filter((x) => overlap(x, { start: t, end: t + ms })).sort((a, b) => b.end - a.end)[0];
      if (!block) return t;
      t = block.end;
    }
    return null;
  };
  // One change that would solve it: the nearest free time for `minutes`, after `after` if it fits.
  const suggest = (name, minutes, { after = null, skip = null, verb = `Have ${name}` } = {}) => {
    const ms = minutes * MIN; const busy = busyAll(skip);
    const st = (after !== null ? firstFit(after, bed, ms, busy) : null) ?? firstFit(wake, bed, ms, busy);
    return st !== null ? `${verb} at ${span(st, st + ms)} instead` : `Move something off ${date} to make ${minutes} min for ${name}`;
  };
  // Needs your input (#120): each conflict offers two fixes the user can pick, each a list of
  // calendar changes in the dashboard chat's proposal format (lib/chat.mjs checkProposal), or none
  // for "leave it". The user's pick is their yes; manage_calendar still applies (off: refused).
  const when = (ms) => formatLocal(ms, tz);
  const eid = (x) => x.event_id || x.uid;
  const canEdit = (x) => !!x && !!eid(x) && (s.calendar_backend === 'connector'
    ? /^(connector:|google:)/.test(String(x.source || ''))
    : String(x.source || '') === 'main' && !x.recurring);
  const moveTo = (x, start, end, label) => ({ label, changes: [{ action: 'update', uid: eid(x), start: when(start), end: when(end) }] });
  const addAt = (title, start, end) => ({ action: 'add', summary: title, start: when(start), end: when(end), description: 'Planned by the secretary' });
  const leave = (label) => ({ label, changes: [] });
  const slot = (minutes, { after = null, skip = null, from = wake, until = bed } = {}) => {
    const ms = minutes * MIN; const busy = busyAll(skip);
    const st = (after !== null ? firstFit(Math.max(after, from), until, ms, busy) : null) ?? firstFit(from, until, ms, busy);
    return st === null ? null : { start: st, end: st + ms };
  };
  // A wake-up routine only makes sense near waking, a bedtime one near bed: no shower at 9 PM.
  const NEAR = 3 * 60 * MIN;
  // A routine with no room: have it at the nearest free time (moving the calendar's copy, or adding
  // one), or skip it today.
  // `clash` (wake and bed routines): what's in the way, which can give the time instead.
  const routineOptions = (name, minutes, { after = null, existing = null, anchor = null, clash = null } = {}) => {
    const near = anchor === 'wake' ? { from: wake, until: wake + NEAR } : anchor === 'bed' ? { from: bed - NEAR, until: bed } : {};
    const sl = slot(minutes, { after, skip: existing, ...near });
    const first = !sl ? null : existing
      ? (canEdit(existing) ? moveTo(existing, sl.start, sl.end, `Move "${existing.title}" to ${span(sl.start, sl.end)}`) : null)
      : { label: `Have ${name} at ${span(sl.start, sl.end)}`, changes: [addAt(name, sl.start, sl.end)] };
    const ms = minutes * MIN;
    let give = null;
    if (clash && canEdit(clash) && clash.end - clash.start > ms + 15 * MIN) {
      if (anchor === 'wake') {
        const st = Math.max(wake, clash.start);
        give = { label: `Start "${clash.title}" at ${hm(st + ms, tz)}`, changes: [...moveTo(clash, st + ms, clash.end).changes, addAt(name, st, st + ms)] };
      } else if (anchor === 'bed') {
        const en = Math.min(bed, clash.end);
        give = { label: `End "${clash.title}" at ${hm(en - ms, tz)}`, changes: [...moveTo(clash, clash.start, en - ms).changes, addAt(name, en - ms, en)] };
      }
    }
    return [first, give, leave(`Skip ${name} today`)].filter(Boolean).slice(0, 2);
  };

  // 2. Routines already on the calendar: an event named like the routine, or a meal (dial_break_words)
  // inside a meal routine's window, is that routine.
  const routines = routineList(s);
  const len = (r) => (lengths?.[r.name] ?? lengthOf(cfg, r));
  const winOf = (r) => (r.window ? { start: Math.max(wake, at(date, r.window[0], tz)), end: Math.min(bed, at(date, r.window[1], tz)) } : null);
  const inside = (x, w) => !w || (x.start >= w.start && x.end <= w.end);
  const away = (x, w) => (inside(x, w) ? 0 : Math.min(Math.abs(x.start - w.start), Math.abs(x.end - w.end)));
  for (const r of routines) {
    const w = winOf(r);
    const cands = evs.filter((x) => !x.routine && x.kind === 'event' && (hasWords(x.title, r.name) || (x.meal && isMeal(r.name, [...words, ...DEFAULT_BREAK_WORDS]) && w && inside(x, w))));
    cands.sort((a, b) => away(a, w) - away(b, w) || a.start - b.start);
    if (cands[0]) cands[0].routine = r.name;
  }
  // On a connected calendar a meal the user made is flexible only as one of their routines.
  for (const x of evs) if (x.mealOnly && !x.routine) x.flexible = false;
  const onCalendar = (r) => evs.find((x) => x.routine === r.name) || null;

  // 3. Travel before and after events with a location (a fixed buffer for now). Not for travel
  // events themselves, not between two events in the same place, not where a trip is already on
  // the calendar. Only something fixed in the way is a conflict; flexible blocks give way below.
  const travel = Number(s.day_travel_min) || 0;
  if (travel > 0) {
    for (const e of evs.filter((x) => x.location && x.kind === 'event')) {
      for (const side of ['to', 'from']) {
        const t = side === 'to' ? { start: e.start - travel * MIN, end: e.start } : { start: e.end, end: e.end + travel * MIN };
        const label = `Travel ${side} ${e.title}`;
        if (evs.some((x) => x !== e && overlap(x, t) && (x.kind === 'travel' || (x.location && x.location === e.location)))) continue;
        if (placed.some((x) => overlap(x, t))) continue; // one trip between two places
        const clash = evs.find((x) => x !== e && !x.flexible && overlap(x, t));
        if (clash) {
          const trip = addAt(label, t.start, t.end);
          const dur = clash.end - clash.start;
          const options = [];
          // A move only to time that is free (other than the event itself): never onto another event.
          const freeFor = (a, b) => a >= wake && b <= bed && !busyAll(clash).some((x) => overlap(x, { start: a, end: b }));
          if (canEdit(clash)) {
            if (side === 'to') {
              if (t.start - clash.start >= 5 * MIN) options.push({ ...moveTo(clash, clash.start, t.start, `End "${clash.title}" at ${hm(t.start, tz)}`), changes: [...moveTo(clash, clash.start, t.start).changes, trip] });
              if (freeFor(t.start - dur, t.start)) options.push({ ...moveTo(clash, t.start - dur, t.start, `Move "${clash.title}" to ${span(t.start - dur, t.start)}`), changes: [...moveTo(clash, t.start - dur, t.start).changes, trip] });
            } else {
              if (clash.end - t.end >= 5 * MIN) options.push({ ...moveTo(clash, t.end, clash.end, `Start "${clash.title}" at ${hm(t.end, tz)}`), changes: [...moveTo(clash, t.end, clash.end).changes, trip] });
              if (freeFor(t.end, t.end + dur)) options.push({ ...moveTo(clash, t.end, t.end + dur, `Move "${clash.title}" to ${span(t.end, t.end + dur)}`), changes: [...moveTo(clash, t.end, t.end + dur).changes, trip] });
            }
          } else options.push({ label: `Add the ${travel} min trip anyway`, changes: [trip] });
          if (options.length < 2) options.push(leave('No travel block'));
          conflicts.push({
            item: label, reason: `no time to travel: "${clash.title}" runs ${span(clash.start, clash.end)}`,
            suggestion: side === 'to' ? `End "${clash.title}" by ${hm(t.start, tz)} to leave ${travel} min to get to "${e.title}"` : `Start "${clash.title}" at ${hm(t.end, tz)} or later, after ${travel} min to get back`,
            options: options.slice(0, 2),
          });
        } else placed.push({ kind: 'travel', title: label, start: t.start, end: t.end, for: e.uid, add: true });
      }
    }
  }

  // 4. Meals already on the calendar stay where they are, unless something fixed (an appointment,
  // travel) is in the way: then a flexible one moves, inside its window when it has one.
  for (const r of routines) {
    const x = onCalendar(r);
    if (!x || !x.flexible) continue;
    const clash = busyHard(x).find((y) => overlap(y, x));
    if (!clash) continue;
    const w = winOf(r) || { start: wake, end: bed };
    const L = x.end - x.start; const Lmin = Math.min(L, r.min * MIN);
    let st = null; let l = L;
    for (const [busy, ms] of [[busyAll(x), L], [busyHard(x), L], [busyAll(x), Lmin], [busyHard(x), Lmin]]) {
      st = firstFit(w.start, w.end, ms, busy);
      if (st !== null) { l = ms; break; }
    }
    if (st === null) {
      conflicts.push({ item: r.name, reason: `"${x.title}" ${span(x.start, x.end)} overlaps "${clash.title}" ${span(clash.start, clash.end)}, and no ${r.min} min is free ${r.window ? `between ${r.window[0]} and ${r.window[1]}` : 'today'}`, suggestion: suggest(r.name, r.min, { after: w.end, skip: x, verb: `Move "${x.title}"` }), options: routineOptions(r.name, r.min, { after: w.end, existing: x }) });
      continue;
    }
    x.was = { start: x.start, end: x.end }; x.start = st; x.end = st + l;
    x.change = st === x.was.start ? 'shortened' : 'moved';
    x.reason = `makes room for "${clash.title}"`;
  }

  // 5. Routines not on the calendar: free time first; a windowed one takes a work block's time only
  // when its window has none. Wake-up and bedtime routines never trim a block (an early class moves them).
  const place = (r, start, l) => { placed.push({ kind: 'routine', title: r.name, start, end: start + l * MIN, planned_min: l, add: true }); };
  // 5a. After wake: back to back from wake-up. A clash is a conflict; the chain carries on after it.
  let cur = wake;
  for (const r of routines.filter((x) => x.anchor === 'wake')) {
    const have = onCalendar(r);
    if (have) { if (have.start <= cur + 30 * MIN) cur = Math.max(cur, have.end); continue; }
    const l = len(r);
    if (fitsAt(cur, l * MIN, busyAll())) { place(r, cur, l); cur += l * MIN; continue; }
    const clash = busyAll().find((x) => overlap(x, { start: cur, end: cur + l * MIN }));
    conflicts.push({ item: r.name, reason: `"${clash?.title}" at ${clash ? hm(clash.start, tz) : '?'} leaves no ${l} min after waking`, suggestion: suggest(r.name, l, { after: clash?.end ?? cur }), options: routineOptions(r.name, l, { after: clash?.end ?? cur, anchor: 'wake', clash }) });
  }
  // 5b. Before bed: back to back up to bedtime, the last listed nearest bed.
  cur = bed;
  for (const r of routines.filter((x) => x.anchor === 'bed').reverse()) {
    const have = onCalendar(r);
    if (have) { if (have.end >= cur - 30 * MIN) cur = Math.min(cur, have.start); continue; }
    const l = len(r);
    if (fitsAt(cur - l * MIN, l * MIN, busyAll())) { place(r, cur - l * MIN, l); cur -= l * MIN; continue; }
    const clash = busyAll().find((x) => overlap(x, { start: cur - l * MIN, end: cur }));
    conflicts.push({ item: r.name, reason: `"${clash?.title}" at ${clash ? hm(clash.start, tz) : '?'} leaves no ${l} min before bed`, suggestion: suggest(r.name, l), options: routineOptions(r.name, l, { anchor: 'bed', clash }) });
  }
  // 5c. Windows, then anywhere: the earliest free stretch at the learned length, else the minimum;
  // then the same over work blocks (they're trimmed below). Otherwise a conflict.
  for (const r of [...routines.filter((x) => !x.anchor && x.window), ...routines.filter((x) => !x.anchor && !x.window)]) {
    if (onCalendar(r)) continue;
    const w = winOf(r) || { start: wake, end: bed };
    const l = len(r);
    let st = null; let used = l;
    for (const [busy, m] of [[busyAll(), l], [busyAll(), r.min], [busyHard(), l], [busyHard(), r.min]]) {
      st = firstFit(w.start, w.end, m * MIN, busy);
      if (st !== null) { used = m; break; }
    }
    if (st !== null) { place(r, st, used); continue; }
    const inWay = busyHard().filter((x) => overlap(x, w));
    conflicts.push({
      item: r.name,
      reason: `no ${r.min} min free ${r.window ? `between ${r.window[0]} and ${r.window[1]}` : 'between waking and bed'}${inWay.length ? ` (${inWay.map((x) => `"${x.title}" ${span(x.start, x.end)}`).join(', ')})` : ''}`,
      suggestion: suggest(r.name, r.min, { after: w.end }),
      options: routineOptions(r.name, r.min, { after: w.end }),
    });
  }

  // 6. Work blocks give way around what's fixed, travel, meals and new routines. When something
  // sits in the middle, the block is split: the longest part stays on the event, every other part
  // of 15 min or more is added as a new block of the same title, and shorter leftovers are named
  // in the change's reason. One with no part of 15 min left is reported, never deleted.
  const grid = ROUND_MIN * MIN;
  for (const x of evs.filter((e) => e.flexible && !e.routine)) {
    const blockers = busyHard(x).filter((y) => overlap(y, x)).sort((a, b) => a.start - b.start);
    if (!blockers.length) continue;
    const segs = []; let t = x.start;
    for (const b of blockers) { if (b.start > t) segs.push([t, b.start]); t = Math.max(t, b.end); }
    if (t < x.end) segs.push([t, x.end]);
    const rounded = segs.map(([a, b]) => [a === x.start ? a : Math.ceil(a / grid) * grid, b === x.end ? b : Math.floor(b / grid) * grid]);
    const kept = rounded.filter(([a, b]) => b - a >= MIN_BLOCK_MIN * MIN);
    const lostMin = Math.round(rounded.filter(([a, b]) => b > a && b - a < MIN_BLOCK_MIN * MIN).reduce((n, [a, b]) => n + (b - a), 0) / MIN);
    const best = [...kept].sort((p, q) => (q[1] - q[0]) - (p[1] - p[0]) || p[0] - q[0])[0];
    const names = [...new Set(blockers.map((b) => `"${b.title}"`))].join(', ');
    if (!best) {
      conflicts.push({ item: x.title, reason: `${names} leave${blockers.length === 1 ? 's' : ''} less than ${MIN_BLOCK_MIN} min of ${span(x.start, x.end)}`, suggestion: suggest(x.title, Math.round((x.end - x.start) / MIN), { after: x.end, skip: x, verb: `Move "${x.title}"` }), options: (() => {
        const sl = slot(Math.round((x.end - x.start) / MIN), { after: x.end, skip: x });
        return [sl && canEdit(x) ? moveTo(x, sl.start, sl.end, `Move "${x.title}" to ${span(sl.start, sl.end)}`) : null, leave(`Leave "${x.title}" as it is`)].filter(Boolean);
      })() });
      continue;
    }
    const rest = kept.filter((p) => p !== best);
    x.was = { start: x.start, end: x.end }; x.start = best[0]; x.end = best[1];
    x.change = 'shortened';
    x.reason = `makes room for ${names}${rest.length ? `; the rest of the block is added at ${rest.map(([a, b]) => span(a, b)).join(', ')}` : ''}${lostMin ? `; ${lostMin} min too short to keep` : ''}`;
    for (const [a, b] of rest) placed.push({ kind: 'block', title: x.title, start: a, end: b, split_from: x.uid, add: true });
  }

  // 7. Sleep, and the rest of waking time as free (slack).
  const items = [
    ...evs.map(({ flexible, meal, mealOnly, was, change, reason, ...e }) => ({ ...e, ...(change ? { change, was } : {}) })),
    ...placed,
  ];
  if (wake > dayStart) items.push({ kind: 'sleep', title: 'Sleep', start: dayStart, end: wake });
  if (bed < dayEnd) items.push({ kind: 'sleep', title: 'Sleep', start: bed, end: dayEnd });
  const taken = items.filter((x) => x.kind !== 'sleep').sort((a, b) => a.start - b.start);
  let f = wake;
  for (const x of taken) {
    if (x.start > f && f < bed) items.push({ kind: 'free', title: 'Free', start: f, end: Math.min(x.start, bed) });
    f = Math.max(f, x.end);
  }
  if (f < bed) items.push({ kind: 'free', title: 'Free', start: f, end: bed });
  items.sort((a, b) => a.start - b.start || a.end - b.end);
  const changes = [
    ...placed.map((p) => ({ op: 'add', kind: p.kind, title: p.title, start: p.start, end: p.end, ...(p.for ? { for: p.for } : {}), ...(p.split_from ? { split_from: p.split_from } : {}) })),
    ...evs.filter((x) => x.change).map((x) => ({ op: 'update', uid: x.uid, ...(x.event_id ? { event_id: x.event_id } : {}), title: x.title, source: x.source, ...(x.recurring ? { recurring: true } : {}), what: x.change, from: x.was, to: { start: x.start, end: x.end }, reason: x.reason })),
  ].sort((a, b) => (a.start ?? a.to.start) - (b.start ?? b.to.start));
  for (const c of conflicts) c.id = crypto.createHash('sha256').update(`${date}\n${c.item}\n${c.reason}`).digest('hex').slice(0, 12);
  return { date, wake, bed, work_day: work, items, conflicts, changes };
}

// Events from outside sec (a calendar connector's, as `--busy-json`): [{start, end, summary?,
// location?, all_day?}] with local or ISO times. Busy unless marked free.
export function extraEvents(list, tz) {
  if (!Array.isArray(list)) throw new Error('--busy-json must be a JSON array of {start, end, summary?}');
  return list.map((b, i) => {
    const start = parseWhen(String(b?.start ?? ''), tz); const end = parseWhen(String(b?.end ?? ''), tz);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error(`--busy-json item ${i + 1}: needs a start before its end`);
    return { uid: b.uid ? String(b.uid) : `extra-${i}`, summary: String(b.summary || 'Busy'), location: b.location ? String(b.location) : '', start, end, allDay: !!b.all_day, transparent: !!b.free, status: 'CONFIRMED', ours: false, source: 'connector' };
  });
}

// With calendar_backend: connector the connector's events come from its cache (#64), so a plan is
// only missing meetings when that cache was never filled (and Google isn't read through the API).
function connectorUnread(s) {
  if (s.calendar_backend !== 'connector') return false;
  try { if (googleConfig(readPointer() || {}).mode === 'api') return false; } catch { /* no pointer */ }
  try { const st = connectorStatus(s); return !(st?.as_of || st?.events > 0); } catch { return true; }
}

const fmtSpan = (x, tz) => ({ start: formatLocal(x.start, tz), end: formatLocal(x.end, tz) });
const fmtChange = (c, tz) => (c.op === 'add' ? { ...c, ...fmtSpan(c, tz) } : { ...c, from: fmtSpan(c.from, tz), to: fmtSpan(c.to, tz) });
// A change that starts (or moves an edge) before `now` is left out: today's breakfast isn't
// booked at 3 PM, and a block isn't trimmed in the past.
const touchesPast = (c, now) => (c.op === 'add' ? c.start < now
  : (c.from.start !== c.to.start && Math.min(c.from.start, c.to.start) < now) || (c.from.end !== c.to.end && Math.min(c.from.end, c.to.end) < now));
// Names one exact change set: a yes given to a preview applies only if the plan is still the same.
export const changeId = (changes) => crypto.createHash('sha256').update(JSON.stringify(changes)).digest('hex').slice(0, 12);

function applyInfo(s, date, id) {
  const level = permission(s, 'manage_calendar');
  const backend = s.calendar_backend === 'connector' ? 'connector' : 'remote-ics';
  const cmd = `sec day apply ${date} --expect ${id} --confirmed --publish`;
  const how = level === 'off'
    ? 'Changing the calendar is off (permission_manage_calendar): show these changes; the user makes them.'
    : backend === 'connector'
      ? `Make these changes with the calendar connector's tools (calendar skill, "Day plan changes")${level === 'ask' ? ', after the user\'s yes' : ''}.`
      : level === 'ask' ? `Show these changes, get the user's yes, then run \`${cmd}\`.` : `Run \`${cmd}\`.`;
  return { permission: level, backend, how };
}

// The plan for one local day, formatted for sec, briefings and the dashboard. `extra`: events
// read elsewhere (the connector's, as --busy-json), added to the ones sec collects.
export async function planDay(cfg, date, { events = null, extra = null, now = Date.now() } = {}) {
  const s = cfg.settings; const tz = s.timezone;
  if (!dayPlanningOn(s)) return { enabled: false, note: 'Day planning is off (day_planning: off in Settings).' };
  let warnings = [];
  if (!events) {
    const r = await collectEvents(s, parseWhen(date, tz), parseWhen(addDays(date, 1), tz));
    events = r.events; warnings = r.warnings;
  }
  const incomplete = !extra && connectorUnread(s);
  const p = planFromEvents(cfg, date, [...events, ...(extra || [])]);
  const fmt = (x) => ({ ...x, start: formatLocal(x.start, tz), end: formatLocal(x.end, tz), minutes: Math.round((x.end - x.start) / MIN), ...(x.was ? { was: fmtSpan(x.was, tz) } : {}), ...(isRoutineItem(x, s) ? { routine: true } : {}) });
  const future = p.changes.filter((c) => !touchesPast(c, now));
  const changes = future.map((c) => fmtChange(c, tz));
  const id = changeId(changes);
  return {
    enabled: true, date, timezone: tz, work_day: p.work_day, wake: formatLocal(p.wake, tz), bed: formatLocal(p.bed, tz),
    items: p.items.map(fmt), conflicts: p.conflicts, changes, change_id: id,
    ...(p.changes.length > future.length ? { past_changes: p.changes.length - future.length } : {}),
    // Nothing to add, move or report: the calendar already holds the day.
    in_calendar: !changes.length && !p.conflicts.length,
    apply: applyInfo(s, date, id),
    free_min: p.items.filter((x) => x.kind === 'free').reduce((t, x) => t + Math.round((x.end - x.start) / MIN), 0),
    ...(incomplete ? { incomplete: true, note: 'The connector calendar hasn\'t been read yet, so its events are not in this plan: run `sec ics connector sync`, or pass them with `sec day plan --busy-json FILE`.' } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

export class DayPlanError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Write a day's change set to the remote-ics calendar file (`sec day apply`, POST /api/day/apply):
// the same steps as `sec ics add|update`: gate, backup, surgical edits, X-CLAUDE-SECRETARY on what
// it adds, then the #72 merge rule for each block it touched. `expect`: the change_id the user saw;
// when the plan has changed since, nothing is written (code "changed"). Publishing is the caller's.
export async function applyDayPlan(cfg, date, { confirmed = false, dryRun = false, expect = null, now = Date.now() } = {}) {
  const s = cfg.settings; const tz = s.timezone;
  if (!dayPlanningOn(s)) throw new DayPlanError('off', 'Day planning is off (day_planning: off in Settings).');
  if (s.calendar_backend !== 'remote-ics') throw new DayPlanError('connector', 'Your calendar is a connected calendar, so its day plan changes are made with the connector\'s tools (ask Claude: the calendar skill applies `sec day plan`\'s changes).');
  const plan = await planDay(cfg, date, { now });
  const summary = { date, changes: plan.changes, conflicts: plan.conflicts, change_id: plan.change_id };
  if (expect && expect !== plan.change_id) throw new DayPlanError('changed', 'The calendar changed since those changes were shown. Look at the new ones and confirm again.');
  if (dryRun) return { ...summary, dry_run: true };
  if (!plan.changes.length) return { ...summary, applied: 0 };
  checkGate(s, 'manage_calendar', confirmed);
  const { file, text } = readMain(s, { create: true });
  let out = text; const touched = [];
  for (const c of plan.changes) {
    const startMs = parseWhen(c.op === 'add' ? c.start : c.to.start, tz); const endMs = parseWhen(c.op === 'add' ? c.end : c.to.end, tz);
    if (c.op === 'add') {
      const uid = newUid();
      out = addEvent(out, { uid, startMs, endMs, summary: c.title, description: c.kind === 'travel' ? 'Planned by the secretary (day plan): travel time.' : c.kind === 'block' ? 'Planned by the secretary (day plan): the rest of a block split around another event.' : 'Planned by the secretary (day plan).' });
      touched.push(uid);
    } else {
      out = rewriteEvent(out, c.uid, (ev) => patchEventLines(ev, { startMs, endMs }));
      touched.push(c.uid);
    }
  }
  // The merge rule from #72: touching blocks of the same task become one (secretary-made only).
  let running = [];
  try { running = timeStatus(cfg).open.filter((o) => !o.stale && o.uid).map((o) => o.uid); } catch { /* no time log */ }
  const merged = [];
  for (const uid of touched) {
    const cal = parseCalendar(out);
    if (!cal.events.some((e) => e.uid === uid)) continue; // merged away already
    const { runs } = mergeableRuns(cal, { fromMs: parseWhen(date, tz), toMs: parseWhen(addDays(date, 1), tz), tz, only: uid, keepUid: uid, running });
    if (runs.length) { out = applyMerges(out, runs); merged.push(...runs); }
  }
  const bak = backup(file);
  writeMain(file, out);
  for (const c of plan.changes) {
    logAction(cfg, c.op === 'add'
      ? { action: 'calendar_add', target: c.title, summary: `${c.start} → ${c.end.slice(11)} (day plan)` }
      : { action: 'calendar_update', target: c.title, summary: `${c.from.start.slice(11)}–${c.from.end.slice(11)} → ${c.to.start.slice(11)}–${c.to.end.slice(11)} (day plan)` });
  }
  for (const r of merged) logAction(cfg, { action: 'calendar_merge', target: r.summary, summary: `${formatLocal(r.start, tz)} → ${formatLocal(r.end, tz).slice(11)}` });
  return { ...summary, applied: plan.changes.length, merged: merged.map((r) => ({ summary: r.summary, kept: r.keep, removed: r.drop, after: fmtSpan(r, tz) })), file, backup: bak };
}

// Routine, travel and sleep time as busy intervals over [fromMs, toMs), so new blocks never land
// on meals or sleep. Each day is planned from all of its events, wake to bed, not only those
// inside the range: an 07:00 class moves breakfast even when the range starts at 09:00, so this
// matches `sec day plan`. `extra`: events read elsewhere (the connector's).
export async function routineBusy(cfg, fromMs, toMs, { extra = [] } = {}) {
  if (!dayPlanningOn(cfg.settings)) return [];
  const s = cfg.settings; const tz = s.timezone;
  const first = formatLocal(fromMs, tz).slice(0, 10); const last = formatLocal(toMs, tz).slice(0, 10);
  const { events: own } = await collectEvents(s, parseWhen(first, tz), parseWhen(addDays(last, 1), tz));
  const events = [...own, ...extra];
  const out = []; const lengths = routineLengths(cfg);
  for (let d = first; d <= last; d = addDays(d, 1)) {
    const { items } = planFromEvents(cfg, d, events, { lengths });
    // Routines and travel the plan adds (the ones already on the calendar are events), and sleep.
    out.push(...items.filter((x) => x.kind === 'sleep' || x.add).map((x) => ({ start: x.start, end: x.end, summary: x.title, kind: x.kind })));
  }
  return out.filter((x) => x.end > fromMs && x.start < toMs);
}

