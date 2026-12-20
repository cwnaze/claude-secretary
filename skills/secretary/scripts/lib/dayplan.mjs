// Minute-by-minute day planning (#70), opt-in with `day_planning: on`. With it off nothing here
// runs: `sec ics free`, study planning, briefings and the dashboard behave as before.
//
// A day plan lays out wake to bed: fixed calendar events first, travel buffers around events with
// a location, then the user's routines (from `day_routines`) in their windows, then whatever is
// left as free time (slack). Work and study blocks are calendar events, so they are fixed here;
// new ones are booked into what the plan leaves free, because `sec ics free` and study planning
// subtract routine time. Nothing here writes the calendar.
//
// A routine is one line: "<name> <minutes>[-<max minutes>] [<where>]", where <where> is
//   after wake      back to back from wake-up, in the order listed
//   before bed      back to back up to bedtime, the last listed nearest bed
//   HH:MM-HH:MM     anywhere inside that window
//   (nothing)       anywhere between wake and bed
// e.g. "Shower 15 after wake", "Lunch 30-45 11:30-13:30", "Wind down 30 before bed".
// The length grows from the time log (same estimate as task blocks), up to the max when given.
// Conflicts it can't solve (a meeting over lunch, no time to travel) are reported, never squeezed.

import { collectEvents } from './calendar.mjs';
import { timeEstimate } from './timelog.mjs';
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

// Pure planner: events are the day's occurrences (ms), already collected.
export function planFromEvents(cfg, date, events, { lengths = null } = {}) {
  const s = { ...DAY_PLAN_DEFAULTS, ...cfg.settings }; const tz = s.timezone;
  const work = isWorkDay(s, date, tz);
  const wakeHm = work ? s.day_wake : s.day_wake_weekend; const bedHm = work ? s.day_bed : s.day_bed_weekend;
  const wake = at(date, wakeHm, tz); const bed = at(date, bedHm, tz);
  const dayStart = parseWhen(date, tz); const dayEnd = parseWhen(addDays(date, 1), tz);
  const conflicts = [];
  const items = [];
  // 1. Fixed: timed, busy events of the day.
  const fixed = events.filter((e) => !e.allDay && !e.transparent && e.status !== 'CANCELLED' && e.end > dayStart && e.start < dayEnd)
    .map((e) => ({ kind: 'event', title: e.summary || 'Untitled', start: Math.max(e.start, dayStart), end: Math.min(e.end, dayEnd), uid: e.uid, location: e.location || undefined, ours: e.ours || undefined, source: e.source }))
    .sort((a, b) => a.start - b.start);
  items.push(...fixed);
  // 2. Travel buffers around events with a location (a fixed buffer for now).
  const travel = Number(s.day_travel_min) || 0;
  if (travel > 0) {
    for (const e of fixed.filter((x) => x.location)) {
      for (const [a, b, label] of [[e.start - travel * MIN, e.start, `Travel to ${e.title}`], [e.end, e.end + travel * MIN, `Travel from ${e.title}`]]) {
        const t = { kind: 'travel', title: label, start: a, end: b, for: e.uid };
        // The neighbouring event is in the same place: no travel between them.
        if (fixed.some((x) => x !== e && overlap(x, t) && x.location && x.location === e.location)) continue;
        const clash = fixed.find((x) => x !== e && overlap(x, t));
        if (clash) conflicts.push({ item: label, reason: `no time to travel: "${clash.title}" runs ${hm(clash.start, tz)}–${hm(clash.end, tz)}` });
        else items.push(t);
      }
    }
  }
  const busy = () => items.filter((x) => x.kind !== 'free');
  const fits = (start, len) => { const t = { start, end: start + len * MIN }; return !busy().some((x) => overlap(x, t)); };
  // Earliest free start of `len` minutes inside [from, to), on whole minutes.
  const firstFit = (from, to, len) => {
    let t = from;
    while (t + len * MIN <= to) {
      const block = busy().filter((x) => overlap(x, { start: t, end: t + len * MIN })).sort((a, b) => b.end - a.end)[0];
      if (!block) return t;
      t = block.end;
    }
    return null;
  };
  const routines = routineList(s);
  const len = (r) => (lengths?.[r.name] ?? lengthOf(cfg, r));
  const place = (r, start, l) => items.push({ kind: 'routine', title: r.name, start, end: start + l * MIN, planned_min: l });
  // 3a. After wake: back to back from wake-up. A clash is a conflict; the chain carries on after it.
  let cur = wake;
  for (const r of routines.filter((x) => x.anchor === 'wake')) {
    const l = len(r);
    if (fits(cur, l)) { place(r, cur, l); cur += l * MIN; continue; }
    const clash = busy().find((x) => overlap(x, { start: cur, end: cur + l * MIN }));
    conflicts.push({ item: r.name, reason: `"${clash?.title}" at ${clash ? hm(clash.start, tz) : '?'} leaves no ${l} min after waking` });
  }
  // 3b. Before bed: back to back up to bedtime, the last listed nearest bed.
  cur = bed;
  for (const r of routines.filter((x) => x.anchor === 'bed').reverse()) {
    const l = len(r);
    if (fits(cur - l * MIN, l)) { place(r, cur - l * MIN, l); cur -= l * MIN; continue; }
    const clash = busy().find((x) => overlap(x, { start: cur - l * MIN, end: cur }));
    conflicts.push({ item: r.name, reason: `"${clash?.title}" at ${clash ? hm(clash.start, tz) : '?'} leaves no ${l} min before bed` });
  }
  // 3c. Windows, then anywhere: the earliest free stretch, at the learned length or, if that
  // doesn't fit, the minimum. Otherwise a conflict.
  for (const r of [...routines.filter((x) => !x.anchor && x.window), ...routines.filter((x) => !x.anchor && !x.window)]) {
    const from = r.window ? Math.max(wake, at(date, r.window[0], tz)) : wake;
    const to = r.window ? Math.min(bed, at(date, r.window[1], tz)) : bed;
    const l = len(r);
    let st = firstFit(from, to, l); let used = l;
    if (st === null && r.min < l) { st = firstFit(from, to, r.min); used = r.min; }
    if (st !== null) { place(r, st, used); continue; }
    const inside = fixed.filter((x) => overlap(x, { start: from, end: to }));
    conflicts.push({ item: r.name, reason: `no ${r.min} min free ${r.window ? `between ${r.window[0]} and ${r.window[1]}` : 'between waking and bed'}${inside.length ? ` (${inside.map((x) => `"${x.title}" ${hm(x.start, tz)}–${hm(x.end, tz)}`).join(', ')})` : ''}` });
  }
  // 4. Sleep, and the rest of waking time as free (slack).
  if (wake > dayStart) items.push({ kind: 'sleep', title: 'Sleep', start: dayStart, end: wake });
  if (bed < dayEnd) items.push({ kind: 'sleep', title: 'Sleep', start: bed, end: dayEnd });
  const taken = busy().filter((x) => x.kind !== 'sleep').sort((a, b) => a.start - b.start);
  let t = wake;
  for (const x of taken) {
    if (x.start > t && t < bed) items.push({ kind: 'free', title: 'Free', start: t, end: Math.min(x.start, bed) });
    t = Math.max(t, x.end);
  }
  if (t < bed) items.push({ kind: 'free', title: 'Free', start: t, end: bed });
  items.sort((a, b) => a.start - b.start || a.end - b.end);
  return { date, wake, bed, work_day: work, items, conflicts };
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

// With calendar_backend: connector, sec can't read the user's own calendar: a plan without the
// connector's events would call meetings free time.
const connectorOnly = (s) => s.calendar_backend === 'connector';

// The plan for one local day, formatted for sec, briefings and the dashboard. `extra`: events
// read elsewhere (the connector's), added to the ones sec collects.
export async function planDay(cfg, date, { events = null, extra = null } = {}) {
  const s = cfg.settings; const tz = s.timezone;
  if (!dayPlanningOn(s)) return { enabled: false, note: 'Day planning is off (day_planning: off in Settings).' };
  let warnings = [];
  if (!events) {
    const r = await collectEvents(s, parseWhen(date, tz), parseWhen(addDays(date, 1), tz));
    events = r.events; warnings = r.warnings;
  }
  const incomplete = connectorOnly(s) && !extra;
  const p = planFromEvents(cfg, date, [...events, ...(extra || [])]);
  const fmt = (x) => ({ ...x, start: formatLocal(x.start, tz), end: formatLocal(x.end, tz), minutes: Math.round((x.end - x.start) / MIN) });
  return {
    enabled: true, date, timezone: tz, work_day: p.work_day, wake: formatLocal(p.wake, tz), bed: formatLocal(p.bed, tz),
    items: p.items.map(fmt), conflicts: p.conflicts,
    free_min: p.items.filter((x) => x.kind === 'free').reduce((t, x) => t + Math.round((x.end - x.start) / MIN), 0),
    ...(incomplete ? { incomplete: true, note: 'Your calendar is read through a connector, so its events are not in this plan: time shown as free may have meetings. Pass them with `sec day plan --busy-json FILE`.' } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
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
    out.push(...items.filter((x) => ['routine', 'travel', 'sleep'].includes(x.kind)).map((x) => ({ start: x.start, end: x.end, summary: x.title, kind: x.kind })));
  }
  return out.filter((x) => x.end > fromMs && x.start < toMs);
}

