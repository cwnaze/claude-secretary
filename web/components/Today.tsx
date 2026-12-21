'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { burst, pressed } from '@/lib/sky';
import type { CalEvent, Followup, HomeData, Level } from '@/lib/types';
import type { StudyData } from '@/lib/study';
import { type Day, type Placed, type TrackAction, duration, hhmm, trackFor } from '@/lib/day';
import { addDays, fromCreated, isoWeek, minutesOf, money, relativeDay, shortDate, unlink } from '@/lib/time';
import { glance } from '@/lib/glance';
import { obsidian } from '@/lib/obsidian';
import { act } from '@/lib/act';
import { Markdown, sections } from './Markdown';
import { Ticker } from './Ticker';
import { ReadAloud } from './ReadAloud';
import { Confirm, Outcome, RunButton, useAction } from './Action';
import s from './Today.module.css';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ORD = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth',
  'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth', 'twenty-first', 'twenty-second', 'twenty-third', 'twenty-fourth', 'twenty-fifth', 'twenty-sixth',
  'twenty-seventh', 'twenty-eighth', 'twenty-ninth', 'thirtieth', 'thirty-first'];
const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
const word = (n: number) => WORDS[n] ?? String(n);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

// "Thursday" + "the eleventh"
export function dayName(date: string) {
  const d = new Date(`${date}T00:00:00Z`);
  return { weekday: DAYS[d.getUTCDay()], nth: `the ${ORD[d.getUTCDate()]}` };
}

// A title as a display line: the title in the grotesque, then the state in the italic serif
// ("in progress."). The italic never lands on a number, fraction or parenthetical.
export function Titled({ text, tail }: { text: string; tail: string }) {
  const t = text.trim() || 'Untitled';
  return <>{t}, <em>{tail}</em></>;
}

/* ---------- Now ---------- */

export function NowPanel({ data, day, today, pending, onTrack, onOpen, onToday }: {
  data: HomeData; day: Day; today: string; pending: string | null;
  onTrack: (p: Placed, a: TrackAction) => void; onOpen: (e: CalEvent) => void; onToday: () => void;
}) {
  const p = day.current ?? day.next;
  if (!day.isToday) {
    const timed = day.placed.filter((x) => x.e.status !== 'CANCELLED');
    const count = timed.length + day.allDay.length;
    return (
      <section className={`panel ${s.now}`} aria-labelledby="now-h">
        <h2 id="now-h" className={s.nowH}>
          {count === 0 ? <>Nothing <em>scheduled.</em></> : <>{plural(count, 'event')} <em>{day.isPast ? 'behind,' : 'ahead,'}</em> {timed[0] ? `first at ${hhmm(timed[0].start)}.` : 'all day.'}</>}
        </h2>
        <p className={s.nowSub}>{cap(relativeDay(data.date, today))}, {shortDate(data.date)} · {day.isPast ? 'a day that has gone by' : 'looking ahead'}{day.deadlines.length ? ` · ${plural(day.deadlines.length, 'deadline')}` : ''}{day.free ? ` · open ${hhmm(day.free.start)}–${hhmm(day.free.end)}` : ''}</p>
        <div className={s.actions}><button type="button" className="btn" data-primary onClick={onToday}>Back to today</button></div>
      </section>
    );
  }
  if (!p) {
    const any = day.placed.length > 0;
    return (
      <section className={`panel ${s.now}`} aria-labelledby="now-h">
        <h2 id="now-h" className={s.nowH}>{any ? <>Nothing <em>left,</em> today.</> : <>A clear <em>day.</em></>}</h2>
        <p className={s.nowSub}>
          {`Now ${hhmm(day.nowMin)} · `}
          {day.free ? `Open ${hhmm(day.free.start)}–${hhmm(day.free.end)}, your longest free stretch.` : any ? 'Everything on the calendar is behind you.' : 'Nothing on the calendar. Ask Claude to block time for what matters.'}
        </p>
      </section>
    );
  }
  const isNow = p === day.current;
  const t = trackFor(data, true, day.nowMin, p);
  const e = p.e;
  const after = isNow ? day.next : day.placed.find((x) => x.start > p.start && x !== p && x.e.status !== 'CANCELLED');
  const bits = [
    `${hhmm(p.start)}–${hhmm(p.end)}`,
    t?.open ? `Started ${t.open.start.slice(11, 16)}` : isNow ? `Since ${hhmm(p.start)}` : day.nowMin < p.start ? `In ${duration(p.start - day.nowMin)}` : null,
    t?.open ? `${duration(Math.max(0, t.open.elapsed_min))} so far` : null,
    t?.done ? `done in ${duration(t.done.actual_min)}` : null,
    e.typical_min ? `usually takes ${duration(e.typical_min)}` : null,
    e.location || null,
    after ? `next: ${after.e.summary || 'Untitled'} at ${hhmm(after.start)}` : null,
  ].filter(Boolean);
  const tail = t?.open ? 'in progress.' : isNow ? (t?.done ? 'done.' : 'underway.') : 'up next.';
  return (
    <section className={`panel ${s.now}`} aria-labelledby="now-h" data-live={isNow || undefined}>
      <h2 id="now-h" className={s.nowH}><Titled text={e.summary || 'Untitled'} tail={tail} /></h2>
      <p className={s.nowSub}>{bits.join(' · ')}</p>
      <div className={s.actions}>
        {t?.action && (
          <button type="button" className="btn" data-primary data-press disabled={pending === p.key} aria-busy={pending === p.key || undefined} onClick={() => onTrack(p, t.action!)}>
            {pending === p.key ? 'Saving…' : t.action === 'start' ? 'Start' : 'Finish'}
          </button>
        )}
        {e.meeting ? <a className="btn" href={obsidian(data.vault, e.meeting.path)}>Open note</a> : null}
        <button type="button" className="btn" onClick={() => onOpen(e)} aria-haspopup="dialog">Details</button>
      </div>
    </section>
  );
}

/* ---------- Day plan (#70, #101) ---------- */

// The calendar is the plan: this panel is a short list of what the calendar still needs (events to
// add, blocks to move or shorten) and what the planner can't fix, each with one suggestion, then
// one action. When the calendar already holds the day it is one quiet line. Applying goes through
// POST /api/day/apply with permission_manage_calendar: off only shows, ask answers 428 and the
// confirm step sends the yes, auto applies on the press. The press carries the plan's change_id, so
// the server refuses (409 "changed") if the plan changed since it was shown.
type PlanChange = NonNullable<NonNullable<HomeData['day_plan']>['changes']>[number];
const PLAN_SHOWN = 4;
const hm = (local: string) => local.slice(11, 16);
function planChange(c: PlanChange): { sub: string; tag: string } {
  if (c.op === 'add') return { sub: `${hm(c.start)}–${hm(c.end)}`, tag: 'add' };
  return { sub: `${hm(c.to.start)}–${hm(c.to.end)}, was ${hm(c.from.start)}–${hm(c.from.end)}`, tag: c.what === 'moved' ? 'move' : 'shorten' };
}
// "Add 2 events, move 1 and shorten 1 on your calendar?"
function planAsk(changes: PlanChange[]) {
  const adds = changes.filter((c) => c.op === 'add').length;
  const moves = changes.filter((c) => c.op === 'update' && c.what === 'moved').length;
  const trims = changes.length - adds - moves;
  const parts = [adds && `add ${plural(adds, 'event')}`, moves && `move ${plural(moves, 'block')}`, trims && `shorten ${plural(trims, 'block')}`].filter(Boolean) as string[];
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] ?? '';
  return `${cap(list)} on your calendar?`;
}

export function DayPlanPanel({ data, onChanged }: { data: HomeData; onChanged?: () => void }) {
  const [all, setAll] = useState(false);
  const day = useAction<{ applied?: number }>('day/apply', () => { burst(pressed(), 'ok'); onChanged?.(); });
  const plan = data.day_plan;
  if (!plan?.enabled) return null;
  const changes = plan.changes ?? [];
  const conflicts = plan.conflicts ?? [];
  const failed = day.result && !day.result.ok ? day.result : null;
  const made = day.result?.ok ? day.result.data.applied ?? 0 : 0;
  const level = plan.apply?.permission ?? data.permissions.manage_calendar;
  const connector = (plan.apply?.backend ?? data.calendar_backend) === 'connector';
  if (plan.in_calendar && !plan.error && !plan.incomplete) {
    return (
      <section className="panel" aria-labelledby="plan-h">
        <h2 id="plan-h" className="plabel"><span>day plan</span><b>in your calendar{plan.free_min ? ` · ${duration(plan.free_min)} free` : ''}</b></h2>
        {made > 0 && <p className="visually-hidden" role="status">Done: {plural(made, 'change')} made. The day plan is in your calendar.</p>}
      </section>
    );
  }
  // A refused "changed" reloads the plan; a confirm step shown for an older plan is dropped.
  const after = (r: { ok: boolean; error?: string } | undefined) => { if (r && !r.ok && r.error === 'changed') onChanged?.(); };
  const press = () => { void day.run({ date: plan.date ?? data.date, expect: plan.change_id ?? '' }).then(after); };
  const asking = !!day.pending && day.pending.body.expect === (plan.change_id ?? '');
  const locked = connector ? 'Ask Claude to make these changes: this page can’t change a connected calendar.'
    : level === 'off' ? 'Calendar changes are off in Settings, so these are only shown.' : null;
  const shown = all ? changes : changes.slice(0, PLAN_SHOWN);
  const figure = [changes.length && plural(changes.length, 'change'), conflicts.length && plural(conflicts.length, 'conflict')].filter(Boolean).join(' · ') || 'nothing to change';
  return (
    <section className="panel" aria-labelledby="plan-h">
      <h2 id="plan-h" className="plabel"><span>day plan</span><b>{figure}</b></h2>
      {plan.error && <p className={s.notice} role="alert">{plan.error}</p>}
      {plan.incomplete && <p className={s.more}>Your connected calendar hasn&apos;t been read yet, so its events aren&apos;t in this plan.</p>}
      {conflicts.length + shown.length > 0 && (
        <ul id="plan-rows" className={`rows ${s.gapTop}`} data-rows>
          {conflicts.map((c) => (
            <li key={`conflict-${c.item}-${c.reason}`} className={s.planRow}>
              <span><b>{c.item}</b><span className="sub">{cap(c.reason)}</span>{c.suggestion ? <span className="sub">{cap(c.suggestion)}</span> : null}</span>
              <span className="tag" data-tone="alert">conflict</span>
            </li>
          ))}
          {shown.map((c) => {
            const l = planChange(c);
            return (
              <li key={`${c.op}-${c.title}-${c.op === 'add' ? c.start : c.to.start}`} className={s.planRow}>
                <span><b>{c.title}</b><span className="sub">{l.sub}</span></span>
                <span className="tag">{l.tag}</span>
              </li>
            );
          })}
        </ul>
      )}
      {changes.length > PLAN_SHOWN && (
        <button type="button" className={`btn ${s.gapTop}`} data-small aria-expanded={all} aria-controls="plan-rows" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${changes.length} changes`}
        </button>
      )}
      {changes.length > 0 && (locked ? <p className={s.more}>{locked}</p> : asking ? (
        <Confirm text={planAsk(changes)} yes={`Make ${plural(changes.length, 'change')}`} busy={day.busy} onYes={() => { void day.yes()?.then(after); }} onNo={day.no} />
      ) : (
        <div className={s.actions}>
          <RunButton primary busy={day.busy} onClick={press}>Put {changes.length === 1 ? 'this' : 'these'} on your calendar</RunButton>
        </div>
      ))}
      {failed ? <Outcome tone="alert">{failed.message}</Outcome> : made > 0 && <Outcome tone="ok">Done: {plural(made, 'change')} made.</Outcome>}
    </section>
  );
}

/* ---------- Finished early (#73) ---------- */

export interface Early { done: Placed; next: Placed; at: number }
// POST /api/time/reflow's plan (lib/reflow.mjs): local "YYYY-MM-DDTHH:MM" times.
interface Span { start: string; end: string }
interface ReflowPlan {
  choice: Choice; at: string; free_until?: string;
  next: { uid?: string; summary?: string } & Span;
  changes: { uid: string; summary: string; from: Span; to: Span }[];
}
type Choice = 'pull' | 'free';

// After Finish on a block that had time left: start the next work block now, take the time off
// until it, or leave the calendar as it is. Follows permission_manage_calendar: off shows the
// choices disabled with the reason, ask confirms first, auto applies at once.
export function EarlyPanel({ data, early, onDone }: { data: HomeData; early: Early; onDone: (changed: boolean) => void }) {
  // The confirm step shows the server's own plan (a dry run), and the yes carries that plan's minute:
  // if the server's clock has moved on by then it refuses, and the new times are shown instead.
  const [confirm, setConfirm] = useState<{ choice: Choice; plan: ReflowPlan; moved?: boolean } | null>(null);
  const [busy, setBusy] = useState<Choice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { done, next, at } = early;
  const level = data.permissions.manage_calendar;
  const name = (p: Placed) => p.e.summary || 'Untitled';
  const locked = data.calendar_backend === 'connector' ? 'Your calendar is a connected calendar, so ask Claude to move these blocks.'
    : level === 'off' ? 'Changing your calendar is off in Settings, so the calendar stays as it is.'
      : !done.e.ours || done.e.source !== 'main' || done.e.recurring ? `${name(done)} wasn't made by the secretary, so it isn't changed from here.` : null;
  const pullLocked = locked ?? (next.e.source !== 'main' || !next.e.ours || next.e.recurring ? `${name(next)} can't be moved from here, so only the free time is offered.` : null);
  const t = (local: string) => local.slice(11, 16);
  const describe = (choice: Choice, plan: ReflowPlan) => {
    const [fin, pulled] = plan.changes;
    return choice === 'pull' && pulled
      ? `${fin.summary || 'Untitled'} ends at ${t(fin.to.end)}, and ${pulled.summary || 'Untitled'} moves to ${t(pulled.to.start)}–${t(pulled.to.end)} (was ${t(pulled.from.start)}–${t(pulled.from.end)}).${plan.changes.length > 2 ? ` ${plan.changes.length - 2} more ${plan.changes.length === 3 ? 'block moves' : 'blocks move'} up with it.` : ''}`
      : `${fin.summary || 'Untitled'} ends at ${t(fin.to.end)}, and you're free until ${t(plan.free_until ?? plan.next.start)}.`;
  };
  const post = async (choice: Choice, extra: Record<string, unknown>) => {
    const res = await fetch('/api/time/reflow', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
      body: JSON.stringify({ uid: done.e.uid ?? '', choice, ...(choice === 'pull' ? { next_uid: next.e.uid ?? '' } : {}), ...extra }),
    });
    return { res, body: await res.json().catch(() => null) };
  };
  const preview = async (choice: Choice, moved = false) => {
    const { res, body } = await post(choice, { dry_run: true });
    if (!res.ok) throw new Error(body?.message || 'The calendar was not changed.');
    setConfirm({ choice, plan: body as ReflowPlan, moved });
  };
  const run = async (choice: Choice, fn: () => Promise<void>) => {
    setBusy(choice); setError(null);
    try { await fn(); } catch (err) {
      setError(err instanceof Error ? err.message : 'The calendar was not changed.');
    } finally { setBusy(null); }
  };
  const apply = (choice: Choice, plan: ReflowPlan | null) => run(choice, async () => {
    const { res, body } = await post(choice, plan ? { at: plan.at, confirmed: true } : {});
    if (res.status === 409 && body?.error === 'stale') { await preview(choice, true); return; }
    if (res.status === 428) { await preview(choice); return; }
    if (!res.ok) throw new Error(body?.message || 'The calendar was not changed.');
    burst(pressed(), 'ok');
    onDone(true);
  });
  const choose = (c: Choice) => (level === 'auto' ? apply(c, null) : run(c, () => preview(c)));
  return (
    <section className={`panel ${s.early}`} aria-labelledby="early-h" role="region">
      <div className="plabel"><span>finished early</span><b>{hhmm(at)}</b></div>
      <h2 id="early-h" className={s.earlyH}><Titled text={name(next)} tail={`is next, at ${hhmm(next.start)}.`} /></h2>
      {confirm ? (
        <>
          <p className={s.nowSub}>{confirm.moved ? 'The time moved on, so here are the new times. ' : ''}{describe(confirm.choice, confirm.plan)}</p>
          <div className={s.actions}>
            <button type="button" className="btn" data-primary disabled={!!busy} aria-busy={!!busy || undefined} onClick={() => apply(confirm.choice, confirm.plan)}>{busy ? 'Saving…' : 'Confirm'}</button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => setConfirm(null)}>Back</button>
          </div>
        </>
      ) : (
        <>
          <p className={s.nowSub}>{locked ?? `You have ${duration(next.start - at)} before it. The time log has your finish either way.`}</p>
          <div className={s.actions}>
            <button type="button" className="btn" data-primary disabled={!!pullLocked || !!busy} title={pullLocked ?? undefined} onClick={() => choose('pull')}>
              {busy === 'pull' ? 'Saving…' : 'Start the next task now'}
            </button>
            <button type="button" className="btn" disabled={!!locked || !!busy} title={locked ?? undefined} onClick={() => choose('free')}>
              {busy === 'free' ? 'Saving…' : `Take free time until ${hhmm(next.start)}`}
            </button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => onDone(false)}>Dismiss</button>
          </div>
          {!locked && pullLocked && <p className={s.more}>{pullLocked}</p>}
        </>
      )}
      {error && <p className={s.notice} role="alert">{error}</p>}
    </section>
  );
}

/* ---------- Held for you ---------- */

const SEND: Record<Level, { tag: string; tone: string }> = {
  off: { tag: 'you send', tone: 'accent' }, ask: { tag: 'ask', tone: 'accent' }, auto: { tag: 'ready', tone: 'ok' },
};
const ACTION_LABEL: Record<string, string> = {
  send_email: 'send an email', send_invites: 'send an invite', contact_people: 'message someone', manage_calendar: 'change your calendar',
};
// "mcp__claude_ai_Gmail__send_email" → "Gmail · send email"
export function toolName(raw: string): string {
  const parts = raw.split('__');
  if (parts[0] !== 'mcp' || parts.length < 3) return raw.replace(/_/g, ' ');
  return `${parts[1].replace(/^claude_ai_/, '').replace(/_/g, ' ')} · ${parts.slice(2).join(' ').replace(/_/g, ' ')}`;
}
function followupLine(f: Followup): string {
  const who = unlink(f.counterpart);
  if (f.kind === 'promise') return who ? `promised ${who}` : 'promised';
  if (f.kind === 'waiting_on') return who ? `waiting on ${who}` : 'waiting on someone';
  return who ? `for ${who}` : 'to do';
}

type HeldAct = { label: string; name: string; action: string; body: Record<string, unknown>; done: string; quiet?: boolean };
type HeldRow = { key: string; title: string; state: string; tone: string; sub: string; href?: string; acts: HeldAct[] };
type Closing = { act: HeldAct; title: string; phase: 'undo' | 'saving' | 'done' };

// How long a closed row offers Undo before the note is changed. Nothing on the page can reverse
// a change once it is written, so the write waits; a page that closes first still writes it.
const UNDO_MS = 6000;

// Quiet rows (#103): the state as the first words under the title, small text actions, no buttons.
// Mark done / I sent it / Discard edit the note in place; Dismiss hides a blocked action here
// (Log.md keeps it). Nothing here sends anything (#107).
export function HeldPanel({ data, today, onChanged }: { data: HomeData; today: string; onChanged?: () => void }) {
  const send = SEND[data.permissions.send_email] ?? SEND.off;
  const [closing, setClosing] = useState<Record<string, Closing>>({});
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const timers = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; r: HeldRow; a: HeldAct }>());
  const listRef = useRef<HTMLUListElement>(null);
  const headRef = useRef<HTMLHeadingElement>(null);
  const changed = useRef(onChanged); changed.current = onChanged;

  const rows: HeldRow[] = [
    ...data.blocked.map((r) => {
      const title = `Claude tried to ${ACTION_LABEL[r.action] ?? r.action.replace(/_/g, ' ')}`;
      return {
        key: `b-${r.when}-${r.action}-${r.target}`, title,
        state: 'blocked', tone: 'alert', sub: `${toolName(r.target)} · ${r.when.slice(11, 16)} · in Log.md`,
        acts: [{ label: 'Dismiss', name: `Dismiss “${title}” at ${r.when.slice(11, 16)}`, action: 'held/dismiss', body: { when: r.when, action: r.action, target: r.target }, done: 'Dismissed' }],
      };
    }),
    ...data.followups.due.map((f) => ({
      key: f.path, title: f.title, href: obsidian(data.vault, f.path),
      state: f.overdue_days ? `${plural(f.overdue_days, 'day')} late` : 'due today', tone: f.overdue_days ? 'alert' : 'due', sub: followupLine(f),
      acts: [{ label: 'Mark done', name: `Mark “${f.title}” done`, action: 'held/followup-done', body: { path: f.path }, done: 'Marked done' }],
    })),
    ...data.drafts.map((d) => {
      const title = d.subject || d.title;
      return {
        key: d.path, title, href: obsidian(data.vault, d.path),
        state: send.tag, tone: send.tone,
        sub: [d.to ? `draft to ${unlink(d.to)}` : 'draft', d.channel !== 'email' && d.channel, fromCreated(d.created, today)].filter(Boolean).join(' · '),
        acts: [
          { label: 'I sent it', name: `I sent “${title}” myself`, action: 'held/draft', body: { path: d.path, status: 'sent' }, done: 'Marked sent' },
          { label: 'Discard', name: `Discard the draft “${title}” (the note stays)`, action: 'held/draft', body: { path: d.path, status: 'discarded' }, done: 'Discarded', quiet: true },
        ],
      };
    }),
  ];
  const waiting = data.followups.waiting_on_others;
  const open = rows.filter((r) => !closing[r.key]);
  const first = new Set(open.slice(0, waiting > 0 ? 4 : 5).map((r) => r.key));
  // A closed row stays, with what happened (and Undo for a few seconds), until the data reloads.
  const shown = rows.filter((r) => closing[r.key] || first.has(r.key));
  const hidden = open.length - first.size;

  const rowEl = (key: string) => [...(listRef.current?.querySelectorAll<HTMLLIElement>('li[data-key]') ?? [])].find((li) => li.dataset.key === key);
  const focusIn = (key: string, sel: string) => requestAnimationFrame(() => rowEl(key)?.querySelector<HTMLElement>(sel)?.focus());
  // Focus leaves a row before its controls go: the next row with a control, else the one before, else the heading.
  const moveFocusFrom = (key: string) => {
    const li = rowEl(key);
    if (!li || !li.contains(document.activeElement)) return;
    const ctl = (el: Element | null) => el?.querySelector<HTMLElement>('button:not([disabled]), a[href]') ?? null;
    let next: Element | null = li.nextElementSibling;
    while (next && !ctl(next)) next = next.nextElementSibling;
    let prev: Element | null = li.previousElementSibling;
    while (!next && prev && !ctl(prev)) prev = prev.previousElementSibling;
    (ctl(next) ?? ctl(prev) ?? headRef.current)?.focus();
  };

  const commit = async (r: HeldRow, a: HeldAct, keepalive = false) => {
    timers.current.delete(r.key);
    if (keepalive) { void act(a.action, a.body, { keepalive: true }); return; }
    moveFocusFrom(r.key);
    setClosing((c) => ({ ...c, [r.key]: { act: a, title: r.title, phase: 'saving' } }));
    const res = await act(a.action, a.body);
    if (!res.ok) {
      setClosing(({ [r.key]: _, ...rest }) => rest);
      setError(`“${r.title}” wasn’t changed. ${res.message}`);
      return;
    }
    setClosing((c) => ({ ...c, [r.key]: { act: a, title: r.title, phase: 'done' } }));
    setSaid(`${a.done}: ${r.title}.`);
    setTimeout(() => changed.current?.(), 900);
  };
  const choose = (r: HeldRow, a: HeldAct) => {
    setError(null);
    setClosing((c) => ({ ...c, [r.key]: { act: a, title: r.title, phase: 'undo' } }));
    timers.current.set(r.key, { timer: setTimeout(() => void commit(r, a), UNDO_MS), r, a });
    setSaid(`${a.done}: ${r.title}. Undo is there for a few seconds.`);
    focusIn(r.key, 'button[data-undo]');
  };
  const undo = (r: HeldRow) => {
    const t = timers.current.get(r.key);
    if (t) clearTimeout(t.timer);
    timers.current.delete(r.key);
    setClosing(({ [r.key]: _, ...rest }) => rest);
    setSaid(`Kept: ${r.title}.`);
    focusIn(r.key, 'button');
  };
  // Forget closed rows once the reloaded data no longer lists them (so one that comes back reads as open).
  useEffect(() => {
    const keys = new Set(rows.map((r) => r.key));
    setClosing((c) => {
      const stale = Object.keys(c).filter((k) => c[k].phase === 'done' && !keys.has(k));
      if (!stale.length) return c;
      const next = { ...c }; for (const k of stale) delete next[k]; return next;
    });
    // rows is rebuilt from data on every render; data is what changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);
  // A choice still in its undo window is written when the page closes or the panel goes away.
  useEffect(() => {
    const all = timers.current;
    const flush = () => { for (const t of [...all.values()]) { clearTimeout(t.timer); void commit(t.r, t.a, true); } };
    window.addEventListener('pagehide', flush);
    return () => { window.removeEventListener('pagehide', flush); flush(); };
    // commit only reads its arguments and refs; one listener for the panel's life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <section className={`panel ${s.held}`} aria-labelledby="held-h">
      <h2 id="held-h" className="plabel" tabIndex={-1} ref={headRef}><span>held for you</span><b><Ticker value={open.length} format={String} /></b></h2>
      {shown.length === 0 && !waiting ? (
        <p className={`empty ${s.gapTop}`}>Nothing held: no drafts, nothing due{data.date === today ? ' today' : ''}, nothing blocked.</p>
      ) : (
        <ul className={`rows ${s.gapTop}`} data-rows ref={listRef}>
          {shown.map((r) => {
            const c = closing[r.key];
            return (
              <li key={r.key} data-key={r.key} data-closing={c ? c.phase : undefined} className={s.heldRow}>
                <span>
                  {r.href ? <a href={r.href}><b>{r.title}</b></a> : <b>{r.title}</b>}
                  <span className="sub"><span className={s.heldState} data-tone={r.tone}>{r.state}</span>{r.sub ? ` · ${r.sub}` : ''}</span>
                </span>
                <span className={s.heldActs}>
                  {c ? (
                    <>
                      <span className={s.heldDone} data-tone={c.phase === 'done' ? 'ok' : undefined}>{c.act.done}</span>
                      {c.phase === 'undo' && <button type="button" className="textlink" data-undo aria-label={`Undo: ${c.act.done.toLowerCase()}, ${r.title}`} onClick={() => undo(r)}>Undo</button>}
                    </>
                  ) : r.acts.map((a) => (
                    <button key={a.label} type="button" className="textlink" data-quiet={a.quiet || undefined} aria-label={a.name} onClick={() => choose(r, a)}>{a.label}</button>
                  ))}
                </span>
              </li>
            );
          })}
          {waiting > 0 && (
            <li>
              <span><b>{waiting === 1 ? 'One reply' : `${waiting} replies`} you&rsquo;re waiting on</b><span className="sub">tracked as follow-ups</span></span>
            </li>
          )}
        </ul>
      )}
      <p className="visually-hidden" role="status" aria-live="polite">{said}</p>
      {error && <Outcome tone="alert">{error}</Outcome>}
      <p className={s.more}>{hidden > 0 && `${hidden} more · `}<Link href="/inbox">Open the inbox</Link></p>
    </section>
  );
}

/* ---------- The other tabs, in one quiet line (#103) ---------- */

// "$300 of $500 budget · 5 days to CS101 midterm · 2 people to reach this week", each part a link
// to its tab, and nothing at all when none of them has anything. Replaces the Ledger, Study and
// People panels, which repeated their own tabs.
export function GlanceLine({ data, study }: { data: HomeData; study: Extract<StudyData, { enabled: true }> | null }) {
  const items = glance(data, study, { money });
  if (!items.length) return null;
  return (
    <p className={`quiet ${s.glance}`}>
      {items.map((it, i) => (
        <span key={it.key}>{i > 0 && ' · '}<Link href={it.href} data-tone={it.alert ? 'alert' : undefined}>{it.text}</Link></span>
      ))}
    </p>
  );
}

/* ---------- Inbox triage line ---------- */

export function InboxLine({ data, today }: { data: HomeData; today: string }) {
  const tri = data.triage;
  // Not triaged yet: one quiet line, not a panel (#103).
  if (!tri) return <p className="empty quiet"><Link href="/inbox">Your inbox</Link> isn&rsquo;t triaged yet. Ask Claude to &ldquo;go through my inbox&rdquo; and the triage lands here.</p>;
  const by = Object.fromEntries(tri.buckets.map((b) => [b.name, b.count]));
  const total = tri.buckets.reduce((t, b) => t + b.count, 0);
  const urgent = (by.Urgent ?? 0) + (by.Suspicious ?? 0);
  const reply = by.Reply ?? 0;
  const rest = total - urgent - reply;
  const parts = [urgent && `${word(urgent)} urgent`, reply && `${word(reply)} to answer`, rest && `${word(rest)} to skim`].filter(Boolean);
  const listed = tri.buckets.filter((b) => ['Urgent', 'Suspicious'].includes(b.name)).flatMap((b) => b.items.map((it) => ({ ...it, bucket: b.name }))).slice(0, 2);
  return (
    <section className={`panel ${s.inbox}`} aria-labelledby="inbox-h">
      <h2 id="inbox-h" className="plabel">
        <span>inbox · triaged {tri.date === today && tri.created && tri.created.length > 10 ? tri.created.slice(11, 16) : relativeDay(tri.date, today)}</span>
        <Link href="/inbox">{plural(total, 'thread')}</Link>
      </h2>
      <p className={s.line}>{parts.length ? `${parts.join(', ')}.` : 'nothing waiting.'}</p>
      {listed.length > 0 && (
        <ul className={`rows ${s.gapTop}`} data-rows>
          {listed.map((it, i) => (
            <li key={i}>
              <span><b>{it.subject || it.summary || 'Untitled'}</b><span className="sub">{[it.from, it.subject && it.summary].filter(Boolean).join(' · ')}</span></span>
              <span className="tag" data-tone="alert">{it.bucket.toLowerCase()}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* ---------- Agenda: the dial's accessible twin ---------- */

// "Google Calendar · updated 3 min ago", or why it can't be read (#64).
function ConnectorLine({ c, now, onRefresh, refreshing }: { c: NonNullable<HomeData['connector']>; now: string; onRefresh?: () => void; refreshing?: boolean }) {
  const ago = c.as_of ? Math.max(0, Math.round((Date.parse(`${now}:00Z`) - Date.parse(`${c.as_of}:00Z`)) / 60000)) : null;
  const when = ago === null ? 'not read yet' : ago < 1 ? 'updated just now' : ago < 60 ? `updated ${ago} min ago` : ago < 1440 ? `updated ${Math.round(ago / 60)} h ago` : `updated ${shortDate(c.as_of!.slice(0, 10))}`;
  return (
    <>
      {c.error_text && <p className={s.notice} role="alert">{c.error_text}</p>}
      <p className={s.asOf}>
        <span>{c.label} · {refreshing ? 'reading…' : when}</span>
        {onRefresh && <button type="button" className="btn" data-small disabled={refreshing} aria-busy={refreshing || undefined} onClick={onRefresh}>Refresh</button>}
      </p>
    </>
  );
}

export function Agenda({ data, day, hover, onHover, onOpen, onTrack, pending, trackError, onRefresh, refreshing }: {
  data: HomeData; day: Day; hover: string | null; onHover: (k: string | null) => void;
  onOpen: (e: CalEvent) => void; onTrack: (p: Placed, a: TrackAction) => void; pending: string | null; trackError: string | null;
  onRefresh?: () => void; refreshing?: boolean;
}) {
  const count = day.placed.length + day.allDay.length;
  const dueGone = (e: CalEvent) => day.isPast || (day.isToday && e.due!.slice(0, 10) === data.date && minutesOf(e.due!) <= day.nowMin);
  type Item = { at: number; node: React.ReactNode };
  const items: Item[] = [];
  day.placed.forEach((p) => {
    const t = trackFor(data, day.isToday, day.nowMin, p);
    const e = p.e;
    const state = e.status === 'CANCELLED' ? 'cancelled' : day.current?.key === p.key ? 'now' : day.gone(p.end) ? 'past' : 'later';
    const usually = !day.gone(p.end) && !t?.done && e.typical_min && Math.abs(e.typical_min - (p.end - p.start)) >= 10 ? e.typical_min : null;
    const sub = [
      t?.open ? `started ${t.open.start.slice(11, 16)} · ${duration(Math.max(0, t.open.elapsed_min))} so far` : t?.done ? `done in ${duration(t.done.actual_min)}` : null,
      usually && `usually ${duration(usually)}`,
      e.location, e.source && e.source !== 'main' && !e.source.startsWith('connector:') && 'feed', !e.busy && 'free', e.status === 'CANCELLED' && 'cancelled',
    ].filter(Boolean).join(' · ');
    items.push({
      at: p.start,
      node: (
        <li key={p.key} className={s.ev} data-state={state} data-hover={hover === p.key || undefined}
          data-break={p.meal || undefined} style={p.meal ? undefined : ({ '--tone': `var(--tone-${p.tone + 1})` } as React.CSSProperties)}
          onMouseEnter={() => onHover(p.key)} onMouseLeave={() => onHover(null)}>
          <button type="button" className={s.evBtn} onClick={() => onOpen(e)} onFocus={() => onHover(p.key)} onBlur={() => onHover(null)} aria-haspopup="dialog">
            <span className={s.time}>{hhmm(p.start)}–{hhmm(p.end)}</span>
            <span className={s.what}><b>{e.summary || 'Untitled'}</b>{sub && <span className="sub">{sub}</span>}</span>
          </button>
          {state === 'now' && !t?.action && <span className="tag" data-tone="accent">now</span>}
          {t?.action && (
            <button type="button" className="btn" data-small
              disabled={pending === p.key} aria-busy={pending === p.key || undefined}
              aria-label={`${t.action === 'start' ? 'Start' : 'Finish'} ${e.summary || 'Untitled'}`} onClick={() => onTrack(p, t.action!)}>
              {t.action === 'start' ? 'Start' : 'Finish'}
            </button>
          )}
        </li>
      ),
    });
  });
  day.deadlines.forEach((e, i) => {
    const onDay = e.due!.slice(0, 10) === data.date;
    items.push({
      at: onDay ? minutesOf(e.due!) : 1441,
      node: (
        <li key={`d-${e.uid ?? i}-${e.due}`} className={s.ev} data-state={dueGone(e) ? 'past' : 'due'}>
          <button type="button" className={s.evBtn} onClick={() => onOpen(e)} aria-haspopup="dialog">
            <span className={s.time}>due {onDay ? e.due!.slice(11, 16) : relativeDay(e.due!.slice(0, 10), data.date)}</span>
            <span className={s.what}><b>{e.summary || 'Untitled'}</b></span>
          </button>
          <span className="tag" data-tone={dueGone(e) ? undefined : 'alert'}>{dueGone(e) ? 'past' : 'due'}</span>
        </li>
      ),
    });
  });
  if (day.free) {
    items.push({
      at: day.free.start + 0.5,
      node: (
        <li key="free" className={s.ev} data-state="free">
          <span className={s.evBtn}>
            <span className={s.time}>{hhmm(day.free.start)}–{hhmm(day.free.end)}</span>
            <span className={s.what}><b>Open</b><span className="sub">longest free stretch in your work hours · {duration(day.free.end - day.free.start)}</span></span>
          </span>
        </li>
      ),
    });
  }
  items.sort((a, b) => a.at - b.at);
  return (
    <section className={`panel ${s.agenda}`} aria-labelledby="agenda-h">
      <h2 id="agenda-h" className="plabel">
        <span>agenda</span>
        <b>week {isoWeek(data.date)} · {count === 0 ? 'nothing scheduled' : plural(count, 'event')}{day.free ? ` · ${duration(day.free.end - day.free.start)} open` : ''}</b>
      </h2>
      {data.google_calendar && (data.google_calendar.reauth
        ? <p className={s.notice} role="alert">Google Calendar needs you to sign in again: run <code>sec cal google login</code>. This day may be missing events.</p>
        : <p className={s.asOf}><span>Google Calendar · synced {data.google_calendar.synced_at ? hhmm(minutesOf(data.google_calendar.synced_at)) : 'not yet'}</span></p>)}
      {data.connector && <ConnectorLine c={data.connector} now={data.now} onRefresh={onRefresh} refreshing={refreshing} />}
      {trackError && <p className={s.notice} role="alert">{trackError}</p>}
      {data.calendar_as_of && (
        <p className={s.asOf}>
          <span>Calendar feeds as of {data.calendar_as_of.slice(0, 10) === data.now.slice(0, 10) ? '' : `${shortDate(data.calendar_as_of.slice(0, 10))}, `}{hhmm(minutesOf(data.calendar_as_of))}</span>
          {onRefresh && !data.connector && <button type="button" className="btn" data-small disabled={refreshing} aria-busy={refreshing || undefined} onClick={onRefresh}>Refresh</button>}
        </p>
      )}
      {data.calendar_warnings.length > 0 && <ul className={s.notice}>{data.calendar_warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
      {day.allDay.length > 0 && (
        <ul className={s.list} aria-label="All day">
          {day.allDay.map((e, i) => (
            <li key={e.uid ?? i} className={s.ev} data-state="allday">
              <button type="button" className={s.evBtn} onClick={() => onOpen(e)} aria-haspopup="dialog">
                <span className={s.time}>all day</span><span className={s.what}><b>{e.summary || 'Untitled'}</b></span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {items.length === 0 && day.allDay.length === 0 ? (
        <p className={`empty ${s.gapTop}`}>Nothing on the calendar{day.isToday ? ' today' : ''}.</p>
      ) : (
        <ol className={s.list} aria-label="Events, deadlines and free time">{items.map((x) => x.node)}</ol>
      )}
      {data.timelog?.enabled && <p className={s.timeLink}><a href="/time">How long things take</a></p>}
    </section>
  );
}

/* ---------- Briefing and people ---------- */

export function BriefingPanel({ data, today }: { data: HomeData; today: string }) {
  const b = data.briefing;
  const mine = b && b.date === data.date && (b.summary || b.body);
  const secs = mine && b.body ? sections(b.body) : [];
  const [first, ...rest] = secs;
  return (
    <section className={`panel ${s.brief}`} aria-labelledby="brief-h">
      <h2 id="brief-h" className="plabel">
        <span>briefing</span>
        {b && mine && b.created ? <b>written {fromCreated(b.created, today)}</b> : null}
      </h2>
      {mine ? (
        <>
          {b.summary && <p className={s.lead}>{b.summary}</p>}
          {b.spoken && <ReadAloud text={b.spoken} label="Read the briefing aloud" />}
          {first && (
            <div className={s.section}>
              {first.heading && <h3 className={s.h3}>{first.heading}</h3>}
              <Markdown text={first.body} vault={data.vault} />
            </div>
          )}
          {rest.length > 0 && (
            <details className={s.fold}>
              <summary>Rest of the briefing <span className="sub">{rest.map((x) => x.heading).filter(Boolean).join(' · ')}</span></summary>
              {rest.map((x, i) => (
                <div key={i} className={s.section}>
                  {x.heading && <h3 className={s.h3}>{x.heading}</h3>}
                  <Markdown text={x.body} vault={data.vault} />
                </div>
              ))}
            </details>
          )}
          <p className={s.more}><a href={obsidian(data.vault, b.path)}>Open {b.title} in Obsidian</a></p>
        </>
      ) : (
        <p className={`empty ${s.gapTop}`}>
          No briefing for this day{data.date === today ? ' yet. Ask Claude “brief me” and it will appear here.' : '.'}
          {b && <> The latest is from {shortDate(b.date)}: <a href={obsidian(data.vault, b.path)}>open it in Obsidian</a>.</>}
        </p>
      )}
    </section>
  );
}


/* ---------- The dial panel's frame: label, stepper, day title ---------- */

export function useStepper(data: HomeData, today: string, go: (d: string | null) => void) {
  return { prev: () => go(addDays(data.date, -1) === today ? null : addDays(data.date, -1)), next: () => go(addDays(data.date, 1) === today ? null : addDays(data.date, 1)), today: () => go(null) };
}

export function Stepper({ isToday, onPrev, onNext, onToday }: { isToday: boolean; onPrev: () => void; onNext: () => void; onToday: () => void }) {
  return (
    <div className={s.step} role="group" aria-label="Change day">
      <button type="button" className="btn" data-small onClick={onPrev} aria-label="Previous day"><Chevron dir="left" /></button>
      <button type="button" className="btn" data-small onClick={onToday} disabled={isToday}>Today</button>
      <button type="button" className="btn" data-small onClick={onNext} aria-label="Next day"><Chevron dir="right" /></button>
    </div>
  );
}

function Chevron({ dir }: { dir: 'left' | 'right' }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={dir === 'left' ? 'M10 3.5 5.5 8l4.5 4.5' : 'M6 3.5 10.5 8 6 12.5'} />
    </svg>
  );
}
