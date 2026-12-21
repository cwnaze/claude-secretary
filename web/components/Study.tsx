'use client';

import { useMemo, useState } from 'react';
import { EngramPanel, GradeEntry, PlanBox, SessionMarks, StudySetup, StudyTools, WhatIf } from './StudyActions';
import { TopBar } from './TopBar';
import { Loading, Message } from './Message';
import { Quiet, andList } from './Fold';
import { useApi } from '@/lib/useApi';
import { obsidian } from '@/lib/obsidian';
import { addDays, clockAmPm, minutesOf, relativeDay, shortDate } from '@/lib/time';
import type { Assignment, Course, EngramExam, Exam, Grade, Meeting, Needed, Plan, Practice, Session, StudyData, WeekItem, Workload } from '@/lib/study';
import s from './Study.module.css';

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

type On = Extract<StudyData, { enabled: true }>;

const PHASE: Record<string, string> = { learn: 'Learn', reps: 'Review', exam: 'Practice exam', debrief: 'Debrief' };
const STATUS: Record<string, string> = { planned: 'Planned', moved: 'Moved', done: 'Done', missed: 'Missed', canceled: 'Canceled' };
const DAY_ABBR = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const unlink = (v: string) => v.replace(/^\[\[|\]\]$/g, '');
const hours = (min: number) => (min >= 60 ? `${Math.round((min / 60) * 10) / 10} h` : `${min} min`);
const when = (local: string, today: string) => (local.length > 10 ? `${relativeDay(local.slice(0, 10), today)} ${clockAmPm(minutesOf(local))}` : relativeDay(local, today));
// "CS101 Midterm" → "Midterm". Plain string ops: course codes come from the vault and may hold regex characters.
const stripCode = (title: string, code: string) => (title.startsWith(code) ? title.slice(code.length).trimStart() || title : title);
// engram links come from the local engram app (the server only passes loopback http URLs); check anyway.
const safe = (u?: string) => (u && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(u) ? u : undefined);
const percent = (f: number) => `${Math.round(f * 100)}%`;
// "Practice exam best 85% (last 75%) · review accuracy 80%"
function engramLine(e: EngramExam) {
  const tried = e.practice.filter((p: Practice) => p.attempts > 0);
  const parts: string[] = [];
  if (tried.length) {
    const best = Math.max(...tried.map((p) => p.best ?? 0));
    const last = tried.find((p) => typeof p.last === 'number')?.last;
    parts.push(`Practice exam best ${percent(best)}${typeof last === 'number' && last !== best ? ` (last ${percent(last)})` : ''}`);
  } else if (e.practice.length) parts.push('Practice exam not taken yet');
  if (typeof e.accuracy === 'number') parts.push(`review accuracy ${percent(e.accuracy)}`);
  if (typeof e.reviews_due === 'number' && e.reviews_due > 0) parts.push(`${e.reviews_due} reviews due`);
  return parts.join(' · ');
}
const inDays =(n: number) => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`);

// Each course keeps one of six palette slots, by the order the courses first appear.
function useCourseColors(d: On) {
  return useMemo(() => {
    const m = new Map<string, number>();
    const add = (c: string) => { const k = c.replace(/[\s-]/g, '').toUpperCase(); if (k && !m.has(k)) m.set(k, m.size % 6); };
    d.courses.forEach((c) => add(c.code)); d.exams.forEach((e) => add(e.course)); d.week.forEach((w) => add(w.course));
    return (c: string) => m.get(c.replace(/[\s-]/g, '').toUpperCase()) ?? 0;
  }, [d]);
}

function Cmd({ cmd, label }: { cmd: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className={`btn ${s.cmd}`} data-small title={`Copy: ${cmd}`} onClick={() => {
      navigator.clipboard?.writeText(cmd).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {});
    }}>
      {copied ? 'Copied' : label}<code>{cmd}</code>
    </button>
  );
}

// "Practice exam" → "Practice" + italic "exam": the italic is always the task noun, never a number.
function PhaseTitle({ label }: { label: string }) {
  const i = label.lastIndexOf(' ');
  return i < 0 ? <em>{label}</em> : <>{label.slice(0, i)} <em>{label.slice(i + 1)}</em></>;
}

function NextUp({ d, reload }: { d: On; reload: () => void }) {
  const n = d.next_session;
  if (!n) {
    return (
      <section className={s.next} aria-labelledby="next-h">
        <h2 id="next-h" className={s.h2}>Next up</h2>
        <p className={`empty ${s.empty}`}>No study blocks booked. Ask Claude for a study plan for your next exam (&ldquo;plan my studying for the CS101 midterm&rdquo;).</p>
      </section>
    );
  }
  return (
    <section className={s.next} aria-labelledby="next-h">
      <h2 id="next-h" className={s.nextTitle}><PhaseTitle label={PHASE[n.phase] ?? n.phase} /></h2>
      <p className={s.sub}>
        {[n.now ? `Now, until ${clockAmPm(minutesOf(n.end))}` : `Next up ${when(n.start, d.today)}`, hours(n.minutes),
          n.title.includes(' · ') ? n.title.split(' · ').slice(1).join(' · ') : null, n.plan.replace(/ study plan$/, '')].filter(Boolean).join(' · ')}
      </p>
      <div className={s.actions}>
        {safe(n.url) && <a className="btn" data-small href={safe(n.url)} target="_blank" rel="noreferrer">Start in engram</a>}
        <a className="btn" data-small href={obsidian(d.vault, n.plan_path)}>Open plan</a>
        <SessionMarks plan={n.plan_path} id={n.id} onChange={reload} />
      </div>
    </section>
  );
}

function ExamCard({ e, d, color, reload }: { e: Exam; d: On; color: number; reload: () => void }) {
  const p = e.plan;
  const pct = p && p.total ? Math.round((p.done / p.total) * 100) : 0;
  return (
    <li className={s.exam} data-c={color}>
      <div className={s.examHead}>
        <a href={obsidian(d.vault, e.path)} className={s.title}>{e.title}</a>
        <span className={s.count} data-soon={e.days <= 7 || undefined}>{inDays(e.days)}</span>
      </div>
      <p className={s.sub}>{shortDate(e.date)}{e.date.length > 10 ? `, ${clockAmPm(minutesOf(e.date))}` : ''}{e.location ? ` · ${e.location}` : ''}</p>
      {p ? (
        <div className={s.meter} role="meter" aria-valuemin={0} aria-valuemax={p.total} aria-valuenow={p.done} aria-label={`${p.done} of ${p.total} sessions done`}>
          <span data-meter style={{ width: '100%', transform: `scaleX(${Math.max(0.01, pct / 100)})` }} />
          <small>{p.done} of {p.total} sessions done{p.missed ? ` · ${p.missed} missed` : ''}</small>
        </div>
      ) : e.needs_units ? (
        <p className={s.amber}>Needs units. {e.followup ? <a href={obsidian(d.vault, e.followup)}>Which units does it cover?</a> : 'Add them below to plan.'}</p>
      ) : (
        <p className={s.sub}>{e.kind === 'quiz' ? 'Quiz' : e.days > d.lead_days ? `Plan starts ${d.lead_days} days before` : 'No plan yet'}</p>
      )}
      {!p && e.kind !== 'quiz' && <PlanBox exam={e.title} units={e.units} today={d.today} onBooked={reload} />}
      {e.engram && engramLine(e.engram) && (
        <p className={s.sub}>
          {engramLine(e.engram)}
          {safe(e.engram.practice.find((x) => x.url)?.url) && <> · <a href={safe(e.engram.practice.find((x) => x.url)?.url)} target="_blank" rel="noreferrer">{e.engram.practice.some((x) => x.attempts) ? 'Results' : 'Take it'}</a></>}
        </p>
      )}
      {e.engram && safe(e.engram.url) && !engramLine(e.engram) && <p className={s.sub}><a href={safe(e.engram.url)} target="_blank" rel="noreferrer">Lessons in engram</a></p>}
      {e.units.length > 0 && <p className={s.sub}>Units: {e.units.join(', ')}</p>}
      {(e.format || e.materials) && <p className={s.sub}>{[e.format, e.materials].filter(Boolean).join(' · ')}</p>}
    </li>
  );
}

function Week({ d, colorOf }: { d: On; colorOf: (c: string) => number }) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(d.today, i));
  const byDay = (day: string) => d.week.filter((w) => w.date === day);
  const label = (w: WeekItem) => (w.kind === 'deadline' ? `Due ${w.due && w.due.length > 10 ? clockAmPm(minutesOf(w.due)) : ''}` : w.all_day ? 'All day' : clockAmPm(minutesOf(w.start)));
  return (
    <div className={s.weekWrap}><ol className={s.week}>
      {days.map((day) => {
        const items = byDay(day);
        const dt = new Date(`${day}T00:00:00Z`);
        return (
          <li key={day} className={s.day} data-today={day === d.today || undefined}>
            <span className={s.dayName}>{DAY_ABBR[dt.getUTCDay()]} <b>{dt.getUTCDate()}</b></span>
            {items.length === 0 ? <span className={s.dayEmpty}>Free</span> : (
              <ul data-rows>
                {items.map((w, i) => (
                  <li key={i} className={s.chip} data-kind={w.kind} data-c={colorOf(w.course)}>
                    <small>{label(w)}</small>{w.summary.replace(/\s*\[[^\]]*\]\s*$/, '') || w.summary}
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ol></div>
  );
}

function PlanRow({ p, d, reload }: { p: Plan; d: On; reload: () => void }) {
  return (
    <li className={s.plan}>
      <div className={s.examHead}>
        <a href={obsidian(d.vault, p.path)} className={s.title}>{p.assessment || p.title}</a>
        <span className={s.sub}>{p.done}/{p.total} done</span>
      </div>
      <ol className={s.timeline} data-rows>
        {p.sessions.map((x: Session) => (
          <li key={x.id} data-status={x.status} title={`${STATUS[x.status] ?? x.status}: ${x.title}`}>
            <span className={s.dot} aria-hidden="true" />
            <span className={s.tlWhen}>{x.start ? when(x.start, d.today) : ''}</span>
            <span className={s.tlWhat}>{safe(x.url) ? <a href={safe(x.url)} target="_blank" rel="noreferrer">{x.title || PHASE[x.phase]}</a> : (x.title || PHASE[x.phase])}</span>
            <span className={s.tlStatus}>
              {['planned', 'moved', 'missed'].includes(x.status) && x.start && x.start.slice(0, 10) <= d.today
                ? <SessionMarks plan={p.path} id={x.id} onChange={reload} compact />
                : (STATUS[x.status] ?? x.status)}
            </span>
          </li>
        ))}
      </ol>
      {p.dropped.length > 0 && <p className={s.sub}>Didn&rsquo;t fit: {p.dropped.join('; ')}</p>}
    </li>
  );
}

const meet = (m: Meeting) => [m.days?.map((x) => x.slice(0, 1).toUpperCase() + x.slice(1, 3)).join(' '), m.start && m.end ? `${m.start}–${m.end}` : '', m.location, m.who].filter(Boolean).join(' · ');

function Courses({ d, colorOf }: { d: On; colorOf: (c: string) => number }) {
  if (!d.courses.length) return <p className={`empty ${s.empty}`}>No course notes yet. Press Sync courses above: it reads course codes from your calendar and makes a note for each.</p>;
  return (
    <ul data-rows>
      {d.courses.map((c: Course) => (
        <li key={c.path} className={s.row} data-c={colorOf(c.code)}>
          <div>
            <a href={obsidian(d.vault, c.path)} className={s.title}>{c.code}{c.name ? ` · ${c.name}` : ''}</a>
            {c.meetings.length > 0 && <span className={s.sub}>Class: {c.meetings.map(meet).join('; ')}</span>}
            {c.office_hours.length > 0 && <span className={s.sub}>Office hours: {c.office_hours.map(meet).join('; ')}</span>}
            {c.vault_hub && <span className={s.sub}><a href={obsidian(d.vault, unlink(c.vault_hub))}>Course notes</a></span>}
            {c.engram && typeof c.engram.reviews_due === 'number' && c.engram.reviews_due > 0 && <span className={s.sub}>{c.engram.reviews_due} reviews due in engram</span>}
          </div>
          <span className={s.sub}>{c.next_assessment ? `${stripCode(c.next_assessment.title, c.code)} ${inDays(c.next_assessment.days)}` : ''}</span>
        </li>
      ))}
    </ul>
  );
}

const pct = (n: number) => `${Math.round(n * 10) / 10}%`;
// "Needs 89.5% on the rest for A-", "A- is secured", "A- is out of reach".
function need(n: Needed, label: string) {
  if (n.secured) return `${label} is secured`;
  if (!n.reachable || n.needed === null) return n.needed === null ? `${label} is out of reach` : `${label} needs ${pct(n.needed)} on the rest (extra credit only)`;
  return `${label} needs ${pct(n.needed)} on the rest`;
}

function Grades({ d, colorOf, reload }: { d: On; colorOf: (c: string) => number; reload: () => void }) {
  const rows = (d.grades ?? []).filter((g) => g.current !== null);
  const courses = [...new Set([...d.courses.map((c) => c.code), ...(d.grades ?? []).map((g) => g.course)])];
  const items: Record<string, string[]> = {};
  for (const e of d.exams) (items[e.course] ??= []).push(e.name);
  const entry = <GradeEntry courses={courses} items={items} onSaved={reload} />;
  if (!rows.length) return <><p className={`empty ${s.empty}`}>No grades recorded yet. {courses.length ? 'Record a score below, or tell Claude one (“I got 41/50 on the CS101 midterm”).' : 'Sync your courses first, then record scores here.'}</p>{entry}</>;
  return (
    <>
    <ul data-rows>
      {rows.map((g: Grade) => (
        <li key={g.course} className={s.row} data-c={colorOf(g.course)}>
          <div>
            {g.path ? <a href={obsidian(d.vault, g.path)} className={s.title}>{g.course}</a> : <b className={s.title}>{g.course}</b>}
            <span className={s.sub}>{pct(g.counted_weight)} of the grade counted{g.remaining_weight > 0 ? `, ${pct(g.remaining_weight)} to go` : ''}</span>
            {g.next_letter && <span className={s.sub}>{need(g.next_letter, g.next_letter.letter)}</span>}
            {g.goal && !(g.next_letter && g.next_letter.letter === g.goal.target) && <span className={g.goal.reachable ? s.sub : s.amber}>Goal: {need(g.goal, g.goal.target)}</span>}
            {g.unknown_weight > 0 && <span className={s.amber}>{g.unknown_weight} {g.unknown_weight === 1 ? 'score has' : 'scores have'} no known weight (<code>sec study grades {g.course}</code>)</span>}
          </div>
          <span className={s.grade}><b>{g.letter ?? 'Below scale'}</b> {pct(g.current as number)}</span>
          {g.remaining_weight > 0 && <WhatIf course={g.course} />}
        </li>
      ))}
    </ul>
    {entry}
    </>
  );
}

function Workloads({ rows, max }: { rows: Workload[]; max: number }) {
  if (!rows.length) return <p className={`empty ${s.empty}`}>No study time booked this week or next.</p>;
  return (
    <table className={s.load}>
      <thead><tr><th scope="col">Course</th><th scope="col">This week</th><th scope="col">Next week</th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.course}>
            <th scope="row">{r.course}</th>
            {[r.this_week, r.next_week].map((m, i) => (
              <td key={i}><span className={s.bar} data-meter style={{ width: `${Math.max(2, (m / max) * 100)}%` }} aria-hidden="true" />{hours(m)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Study() {
  const [tick, setTick] = useState(0);
  const reload = () => setTick((t) => t + 1);
  const state = useApi<StudyData>('/api/study', tick);
  const bar = <TopBar current="/study" />;
  if (state.status === 'not_set_up') {
    return <>{bar}<Message title="Secretary isn't set up yet"><p>Run <code>/secretary:setup</code> in Claude Code, or <code>npx claude-secretary init</code> in a terminal, then reload this page.</p></Message></>;
  }
  if (state.status === 'offline') {
    return <>{bar}<Message title="Can't reach your vault"><p>The dashboard server stopped answering. Start it again with <code>sec ui</code>, then reload.</p></Message></>;
  }
  if (state.status === 'loading') return <>{bar}<Loading label="Loading your studies" columns="7fr 5fr" /></>;
  const d = state.data;
  if (!d.enabled) return <>{bar}<StudySetup onOn={reload} /></>;
  return <StudyPage d={d} reload={reload} />;
}

function StudyPage({ d, reload }: { d: On; reload: () => void }) {
  const colorOf = useCourseColors(d);
  const due = d.assignments.filter((a) => a.due.slice(0, 10) <= addDays(d.today, 7));
  const maxLoad = Math.max(60, ...d.workload.flatMap((w) => [w.this_week, w.next_week]));
  const term = [d.school, d.term_name].filter(Boolean).join(' · ');
  const counts = { '/study': { n: d.needs_units.length + d.missed_sessions, label: `${d.needs_units.length} exams need units, ${d.missed_sessions} missed sessions` } };
  // Empty sections share one quiet line per column instead of a panel each (#103).
  const noneLeft = [d.exams.length === 0 && 'no exams or quizzes on your calendar in the next 30 days', d.plans.length === 0 && 'no active study plans'].filter(Boolean) as string[];
  const noneRight = [due.length === 0 && 'nothing due in the next 7 days', d.workload.length === 0 && 'no study time booked this week or next'].filter(Boolean) as string[];
  return (
    <>
      <TopBar current="/study" counts={counts} vault={`${d.vault} / ${d.root}`} />
      <main className={`frame ${s.main}`}>
        <header className={`page-head ${s.pagehead}`}>
          <h1 className="page-title">The <em>term</em></h1>
          {term && <span className="meta">{term}{d.term_end ? ` · ends ${shortDate(d.term_end)}` : ''}</span>}
          <StudyTools onChange={reload} />
        </header>
        <div className={`${s.left} stagger`}>
          <NextUp d={d} reload={reload} />
          {d.missed_sessions > 0 && <p className={s.amber}>{d.missed_sessions} missed {d.missed_sessions === 1 ? 'session' : 'sessions'}. <Cmd label="Reschedule" cmd="sec study reschedule --dry-run" /></p>}

          {noneLeft.length > 0 && (
            <Quiet>
              {cap(andList(noneLeft))}.{d.exams.length === 0 && ' An exam is an event whose title has a course code and a word like “exam” or “quiz”.'}
            </Quiet>
          )}

          {d.exams.length > 0 && (
            <section aria-labelledby="exams-h">
              <h2 id="exams-h" className={s.h2}>Upcoming exams <small>next 30 days</small></h2>
              <ul className={s.exams} data-rows>{d.exams.map((e) => <ExamCard key={e.path} e={e} d={d} color={colorOf(e.course)} reload={reload} />)}</ul>
            </section>
          )}

          <section aria-labelledby="week-h">
            <h2 id="week-h" className={s.h2}>This week</h2>
            <Week d={d} colorOf={colorOf} />
          </section>

          {d.plans.length > 0 && (
            <section aria-labelledby="plans-h">
              <h2 id="plans-h" className={s.h2}>Plans</h2>
              <ul data-rows>{d.plans.map((p) => <PlanRow key={p.path} p={p} d={d} reload={reload} />)}</ul>
            </section>
          )}
        </div>

        <div className={`${s.right} stagger`}>
          {noneRight.length > 0 && <Quiet>{cap(andList(noneRight))}.</Quiet>}
          {due.length > 0 && (
            <section aria-labelledby="due-h">
              <h2 id="due-h" className={s.h2}>Assignments <small>due this week</small></h2>
              <ul data-rows>
                {due.map((a: Assignment, i) => (
                  <li key={i} className={s.row} data-c={colorOf(a.course)}>
                    <div><b className={s.title}>{a.title}</b><span className={s.sub}>{a.course}</span></div>
                    <span className={a.overdue ? s.overdue : s.sub}>{a.overdue ? 'Overdue · ' : ''}{when(a.due, d.today)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section aria-labelledby="courses-h">
            <h2 id="courses-h" className={s.h2}>Courses</h2>
            <Courses d={d} colorOf={colorOf} />
          </section>

          <section aria-labelledby="grades-h">
            <h2 id="grades-h" className={s.h2}>Grades <small>standing so far</small></h2>
            <Grades d={d} colorOf={colorOf} reload={reload} />
          </section>

          {d.workload.length > 0 && (
            <section aria-labelledby="load-h">
              <h2 id="load-h" className={s.h2}>Workload <small>study time booked</small></h2>
              <Workloads rows={d.workload} max={maxLoad} />
            </section>
          )}

          <EngramPanel engram={d.engram} />
          {d.warnings.length > 0 && <p className={s.sub}>Calendar: {d.warnings.join(' · ')}</p>}
        </div>
      </main>
    </>
  );
}
