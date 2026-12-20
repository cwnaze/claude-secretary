// After an early Finish (#73): pull the next work block in to start now, or take the rest of the
// slot as free time. Both trim the finished block to end now. Remote-ics only (the connector
// backend does the same through the calendar tools, as the calendar skill says). Shared by
// `sec time reflow` and the dashboard's POST /api/time/reflow, behind the same calendar gate.

import { parseCalendar, parseDateProp, patchEventLines, rewriteEvent, mergeableRuns, applyMerges } from './ics.mjs';
import { readMain, writeMain, backup, collectEvents } from './calendar.mjs';
import { checkGate } from './config.mjs';
import { logAction } from './vault.mjs';
import { formatLocal, parseWhen, addDays } from './tz.mjs';

export const REFLOW_CHOICES = ['pull', 'free'];
export const PULL_MODES = ['keep_end', 'keep_length'];

// Meals and breaks are not "the next task": the choice skips them (#69 draws them on their own ring).
// Matched by whole word in the title.
export function isBreak(summary, extra = []) {
  const words = ['lunch', 'breakfast', 'brunch', 'dinner', 'supper', 'meal', 'snack', 'coffee', 'break', ...extra.map((w) => String(w).toLowerCase().trim()).filter(Boolean)];
  const t = String(summary || '').toLowerCase();
  return words.some((w) => new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(t));
}

export class ReflowError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const MIN = 60000;
const span = (a, b, tz) => ({ start: formatLocal(a, tz), end: formatLocal(b, tz) });

function eventSpan(ev, tz) {
  const st = parseDateProp(ev.dtstart, tz);
  if (!st || st.allDay) return null;
  const en = parseDateProp(ev.dtend, tz);
  return { start: st.ms, end: en ? en.ms : st.ms };
}

// What a choice would change, without writing. `next` is the next work block today after now
// (breaks, all-day, free and cancelled events skipped), from every calendar the user has.
export async function reflowPlan(cfg, { uid, choice, now = Date.now(), text = null }) {
  const s = cfg.settings; const tz = s.timezone;
  if (s.calendar_backend !== 'remote-ics') throw new ReflowError('connector', 'Your calendar is a connected calendar, so ask Claude to move these blocks.');
  if (!REFLOW_CHOICES.includes(choice)) throw new ReflowError('bad_choice', 'choice must be pull or free');
  const at = Math.floor(now / MIN) * MIN;
  const src = text ?? readMain(s).text;
  const cal = parseCalendar(src);
  const same = cal.events.filter((e) => e.uid === uid);
  if (!same.length) throw new ReflowError('no_event', 'That block is not in your calendar file.');
  const fin = same[0];
  if (same.length > 1 || fin.rrule || fin.recurrenceId) throw new ReflowError('recurring', `"${fin.summary}" repeats, so only Claude can change it (one occurrence at a time isn't supported).`);
  if (!fin.ours) throw new ReflowError('not_ours', `"${fin.summary}" wasn't made by the secretary, so it isn't changed from here.`);
  const fs = eventSpan(fin, tz);
  if (!fs) throw new ReflowError('all_day', 'That is an all-day event.');
  if (!(fs.start < at && at < fs.end)) throw new ReflowError('not_early', `"${fin.summary}" isn't running now, so there is nothing to trim.`);

  const dayEnd = parseWhen(addDays(formatLocal(at, tz).slice(0, 10), 1), tz);
  const all = (await collectEvents(s, at, dayEnd)).events.filter((e) => !e.allDay && e.uid !== uid);
  const work = all.filter((e) => e.start >= at && e.status !== 'CANCELLED' && !e.transparent && !isBreak(e.summary)).sort((a, b) => a.start - b.start);
  const next = work[0] || null;
  if (!next) throw new ReflowError('no_next', 'Nothing else is planned today.');
  if (!(next.start > at)) throw new ReflowError('no_gap', `"${next.summary}" already starts now.`);

  const changes = [{ uid, summary: fin.summary, from: span(fs.start, fs.end, tz), to: span(fs.start, at, tz) }];
  const nextOut = { uid: next.uid, summary: next.summary, ...span(next.start, next.end, tz) };
  // Free until whatever is next on the calendar, a break included.
  const firstBusy = all.filter((e) => e.start >= at && e.status !== 'CANCELLED' && !e.transparent).reduce((m, e) => Math.min(m, e.start), next.start);
  if (choice === 'free') return { choice, at: formatLocal(at, tz), finished: changes[0], next: nextOut, changes, free_until: formatLocal(firstBusy, tz) };

  if (next.source !== 'main' || !next.ours || next.recurring) {
    throw new ReflowError('next_locked', `"${next.summary}" ${next.source !== 'main' ? 'is on a read-only calendar' : next.recurring ? 'repeats' : "wasn't made by the secretary"}, so it can't be moved from here. Take the free time instead, or ask Claude.`);
  }
  // Anything busy between now and the next block (a class on a read-only feed, say) stays where it is.
  const between = all.find((e) => e.uid !== next.uid && e.start < next.start && e.end > at && e.status !== 'CANCELLED' && !e.transparent);
  if (between) throw new ReflowError('in_the_way', `"${between.summary}" is between now and "${next.summary}", so it can't start now.`);

  const mode = PULL_MODES.includes(s.time_pull_next) ? s.time_pull_next : 'keep_end';
  const delta = next.start - at;
  changes.push({ uid: next.uid, summary: next.summary, from: span(next.start, next.end, tz), to: span(at, mode === 'keep_length' ? next.end - delta : next.end, tz) });
  if (mode === 'keep_length') {
    // Blocks that follow it back to back move up with it, as long as they're the secretary's own.
    let end = next.end;
    const spans = cal.events.filter((e) => e.ours && !e.rrule && !e.recurrenceId && e.uid !== uid && e.uid !== next.uid)
      .map((e) => ({ e, ...eventSpan(e, tz) })).filter((x) => x.start !== undefined);
    for (;;) {
      const nx = spans.find((x) => x.start === end && !changes.some((c) => c.uid === x.e.uid));
      if (!nx) break;
      changes.push({ uid: nx.e.uid, summary: nx.e.summary, from: span(nx.start, nx.end, tz), to: span(nx.start - delta, nx.end - delta, tz) });
      end = nx.end;
    }
  }
  return { choice, mode, at: formatLocal(at, tz), finished: changes[0], next: nextOut, changes };
}

// Apply a plan (after the gate). Returns the new file text and any blocks merged after the move.
export function applyReflow(text, plan, tz) {
  let next = text;
  for (const c of plan.changes) {
    next = rewriteEvent(next, c.uid, (ev) => patchEventLines(ev, { startMs: parseWhen(c.to.start, tz), endMs: parseWhen(c.to.end, tz) }));
  }
  // The merge rule from #72: a pulled-in block of the same task now touches the trimmed one.
  // The pulled-in block survives (stretched back to the finished block's start): the finished
  // block's Finish row matches by UID, so keeping its UID would show the merged block as done.
  let merged = [];
  if (plan.choice === 'pull') {
    const day = formatLocal(parseWhen(plan.at, tz), tz).slice(0, 10);
    const { runs } = mergeableRuns(parseCalendar(next), { fromMs: parseWhen(day, tz), toMs: parseWhen(addDays(day, 1), tz), tz, only: plan.next.uid, keepUid: plan.next.uid });
    if (runs.length) { next = applyMerges(next, runs); merged = runs; }
  }
  return { text: next, merged };
}

// Plan, gate, back up, write, log. `confirmed` is the user's yes under "ask".
// `at` (local YYYY-MM-DDTHH:MM) is the time the user saw in a preview: when the server's own minute
// has moved on since, nothing is written (code "stale"), so a yes is never applied to other times.
export async function reflow(cfg, { uid, choice, nextUid = null, at = null, confirmed = false, dryRun = false, now = Date.now() }) {
  const s = cfg.settings; const tz = s.timezone;
  const { file, text } = readMain(s);
  const plan = await reflowPlan(cfg, { uid, choice, now, text });
  if (nextUid && plan.next.uid !== nextUid) throw new ReflowError('changed', `The calendar changed: the next block is now "${plan.next.summary}" at ${plan.next.start.slice(11)}. Reload and choose again.`);
  if (at && !dryRun && plan.at !== at) throw new ReflowError('stale', `It's ${plan.at.slice(11)} now, not ${String(at).slice(11)}, so the times have moved. Check the new times and confirm again.`);
  if (dryRun) return { ...plan, dry_run: true };
  checkGate(s, 'manage_calendar', confirmed);
  const { text: out, merged } = applyReflow(text, plan, tz);
  const bak = backup(file);
  writeMain(file, out);
  const what = plan.choice === 'pull' ? `started "${plan.next.summary}" at ${plan.at.slice(11)}` : `free until ${plan.free_until.slice(11)}`;
  logAction(cfg, { action: 'calendar_reflow', target: plan.finished.summary, summary: `finished early at ${plan.at.slice(11)}, ${what}` });
  for (const r of merged) logAction(cfg, { action: 'calendar_merge', target: r.summary, summary: `${formatLocal(r.start, tz)} → ${formatLocal(r.end, tz).slice(11)}` });
  return { ...plan, merged: merged.map((r) => ({ summary: r.summary, kept: r.keep, removed: r.drop, after: span(r.start, r.end, tz) })), file, backup: bak };
}
