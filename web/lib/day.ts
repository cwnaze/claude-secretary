// The day's geometry, shared by the dial and the agenda: placed events, the free stretch, and
// which block Start/Finish belongs to. Times are minutes since local midnight.
import type { CalEvent, HomeData, TimeSession } from './types';
import { minutesOf } from './time';
import { assignTones, isBreak, toneKey } from './tone';

// tone: the block's categorical hue (0-5, --tone-1 … --tone-6); meal: a meal or break, drawn on the
// dial's outer ring and quietly in the agenda. Lanes are counted separately for meals and work.
export interface Placed { e: CalEvent; key: string; start: number; end: number; lane: number; lanes: number; tone: number; meal: boolean }

export const eventKey = (e: CalEvent, i: number) => (e.uid ? `${e.uid}-${e.start}` : `${i}-${e.start}-${e.summary ?? ''}`);

// Side-by-side lanes for overlapping events: each cluster of overlaps splits evenly.
export function place(events: CalEvent[], breakWords?: readonly string[]): Placed[] {
  const all = events
    .map((e, i) => ({ e, key: eventKey(e, i), start: minutesOf(e.start), end: Math.max(minutesOf(e.start) + 15, e.end.slice(0, 10) > e.start.slice(0, 10) ? 1440 : minutesOf(e.end)), tone: 0, meal: isBreak(e.summary, breakWords) }))
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const work = all.filter((x) => !x.meal);
  const tones = assignTones(work.map((x) => ({ key: toneKey(x.e), start: x.start, end: x.end })));
  work.forEach((x, i) => (x.tone = tones[i]));
  return [...lanes(work), ...lanes(all.filter((x) => x.meal))].sort((a, b) => a.start - b.start || b.end - a.end);
}

function lanes(items: Omit<Placed, 'lane' | 'lanes'>[]): Placed[] {
  const out: Placed[] = [];
  let cluster: Placed[] = []; let clusterEnd = -1;
  const flush = () => { const n = Math.max(...cluster.map((p) => p.lane)) + 1; cluster.forEach((p) => (p.lanes = n)); out.push(...cluster); cluster = []; };
  for (const it of items) {
    if (cluster.length && it.start >= clusterEnd) flush();
    const used = new Set(cluster.filter((p) => p.end > it.start).map((p) => p.lane));
    let lane = 0; while (used.has(lane)) lane++;
    cluster.push({ ...it, lane, lanes: 1 });
    clusterEnd = Math.max(clusterEnd, it.end);
  }
  if (cluster.length) flush();
  return out;
}

// Longest stretch of at least 45 minutes inside work hours with nothing busy.
export function longestFree(placed: Placed[], from: number, to: number): { start: number; end: number } | null {
  const busy = placed.filter((p) => p.e.busy && p.e.status !== 'CANCELLED').map((p) => [p.start, p.end] as const).sort((a, b) => a[0] - b[0]);
  let best: { start: number; end: number } | null = null; let cur = from;
  for (const [a, b] of [...busy, [to, to] as const]) {
    const end = Math.min(a, to);
    if (end - cur >= 45 && (!best || end - cur > best.end - best.start)) best = { start: cur, end };
    cur = Math.max(cur, b);
    if (cur >= to) break;
  }
  return best;
}

export const duration = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} m` : ''}` : `${m} m`);
export const hhmm = (min: number) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

export type TrackAction = 'start' | 'finish';

// Meals and breaks aren't "the next task" (#73); same words as lib/reflow.mjs isBreak().
const REFLOW_BREAKS = ['lunch', 'breakfast', 'brunch', 'dinner', 'supper', 'meal', 'snack', 'coffee', 'break'];

// After an early Finish: the next work block today that starts later than now, if any.
export function nextWork(day: Day, done: Placed, nowMin: number): Placed | null {
  return day.placed
    .filter((x) => x !== done && x.e.uid !== done.e.uid && x.start > nowMin && x.e.busy && x.e.status !== 'CANCELLED' && !isBreak(x.e.summary, REFLOW_BREAKS))
    .sort((a, b) => a.start - b.start)[0] ?? null;
}
export type Track = { action?: TrackAction; open?: HomeData['timelog']['open'][number]; done?: HomeData['timelog']['done'][number] } | null;

// A time-log session belongs to this block: same event (UID, else title) and, when recorded, the same start.
export const sameBlock = (e: CalEvent, x: TimeSession) => (e.uid ? x.uid === e.uid : x.summary === (e.summary || 'Untitled')) && (!x.block || x.block === e.start);

// Start shows on a block from 15 minutes before it until it ends; Finish on any block started and not finished.
export function trackFor(data: HomeData, isToday: boolean, nowMin: number, p: Placed): Track {
  const { e, start, end } = p;
  const timelog = data.timelog;
  if (!isToday || !timelog?.enabled || e.status === 'CANCELLED') return null;
  const open = timelog.open.find((o) => sameBlock(e, o));
  if (open) return { action: 'finish', open };
  const done = [...timelog.done].reverse().find((d) => sameBlock(e, d));
  if (done) return { done };
  if (nowMin >= start - 15 && nowMin < end) return { action: 'start' };
  return null;
}

export interface Day {
  isToday: boolean; isPast: boolean; nowMin: number;
  placed: Placed[]; allDay: CalEvent[]; deadlines: CalEvent[];
  workStart: number; workEnd: number;
  free: { start: number; end: number } | null;
  current: Placed | null; // the block happening now (or still running in the time log)
  next: Placed | null; // the next block today
  gone: (end: number) => boolean;
}

export function readDay(data: HomeData, today: string): Day {
  const nowMin = minutesOf(data.now);
  const isToday = data.date === today;
  const isPast = data.date < today;
  const deadlines = data.events.filter((e) => e.deadline && e.due).sort((a, b) => a.due!.localeCompare(b.due!) || (a.summary || '').localeCompare(b.summary || ''));
  const allDay = data.events.filter((e) => e.allDay && !e.deadline);
  const placed = place(data.events.filter((e) => !e.allDay && !e.deadline), data.break_words);
  const workStart = minutesOf(`0000-00-00T${data.work_start || '09:00'}`);
  const workEnd = minutesOf(`0000-00-00T${data.work_end || '17:00'}`);
  const free = isPast ? null : longestFree(placed, isToday ? Math.max(workStart, Math.ceil(nowMin / 15) * 15) : workStart, workEnd);
  const live = placed.filter((p) => p.e.status !== 'CANCELLED');
  const running = isToday ? live.find((p) => data.timelog?.open.some((o) => sameBlock(p.e, o))) : undefined;
  const current = isToday ? running ?? live.find((p) => p.start <= nowMin && nowMin < p.end) ?? null : null;
  const next = isToday ? live.find((p) => p.start > nowMin && p !== current) ?? null : null;
  const gone = (end: number) => isPast || (isToday && end <= nowMin);
  return { isToday, isPast, nowMin, placed, allDay, deadlines, workStart, workEnd, free, current, next, gone };
}
