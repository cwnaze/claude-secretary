'use client';

import { DuetNote } from './Duet';
import { useEffect, useMemo, useState } from 'react';
import { Confirm, Outcome, RunButton, useAction } from './Action';
import { act, saveSettings } from '@/lib/act';
import { clockAmPm, minutesOf, relativeDay, shortDate } from '@/lib/time';
import type { CoursePreview, Engram, PlanPreview, WhatIfResult } from '@/lib/study';
import s from './Study.module.css';

const PHASE: Record<string, string> = { learn: 'Learn', reps: 'Review', exam: 'Practice exam', debrief: 'Debrief' };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const DEFAULT_PATTERN = '\\b[A-Z]{2,4}[ -]?\\d{3,4}[A-Z]?\\b';
const safeLocal = (u?: string) => (u && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(u) ? u : undefined);
const pct = (f: number) => `${Math.round(f * 100)}%`;

/* ---------- Turning student support on ---------- */

// Off: the Study tab invites rather than hides. School, term and the course pattern (with a live
// preview of what it finds on the calendar), saved to Settings.md through /api/settings.
export function StudySetup({ onOn }: { onOn: () => void }) {
  const [school, setSchool] = useState('');
  const [term, setTerm] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [pattern, setPattern] = useState(DEFAULT_PATTERN);
  const [preview, setPreview] = useState<CoursePreview | null>(null);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const [looking, setLooking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Prefill from Settings.md (a term set earlier, or by the setup wizard).
  useEffect(() => {
    fetch('/api/settings', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((v) => {
      if (!v) return;
      setSchool(String(v.values.school ?? '')); setTerm(String(v.values.term_name ?? ''));
      setStart(String(v.values.term_start ?? '')); setEnd(String(v.values.term_end ?? ''));
      if (v.values.course_pattern) setPattern(String(v.values.course_pattern));
    }).catch(() => {});
  }, []);

  // What the pattern finds, a moment after typing stops.
  useEffect(() => {
    let live = true;
    setLooking(true);
    const t = setTimeout(async () => {
      const r = await act<CoursePreview>('study/preview', { pattern: pattern === DEFAULT_PATTERN ? '' : pattern });
      if (!live) return;
      setLooking(false);
      if (r.ok) { setPreview(r.data); setPreviewErr(null); } else { setPreviewErr(r.message); }
    }, 450);
    return () => { live = false; clearTimeout(t); };
  }, [pattern]);

  async function turnOn() {
    setSaving(true); setErr(null);
    const changes: Record<string, unknown> = { study_support: 'on', school: school.trim(), term_name: term.trim(), term_start: start, term_end: end };
    if (pattern.trim() && pattern !== DEFAULT_PATTERN) changes.course_pattern = pattern.trim();
    const r = await saveSettings(changes);
    setSaving(false);
    if (r.ok) onOn(); else setErr(r.message);
  }

  return (
    <main className={`frame ${s.main}`}>
      <header className={`page-head ${s.pagehead}`}>
        <h1 className="page-title">Your <em>studies</em></h1>
        <span className="meta">student support · off</span>
      </header>
      <section className={s.setup} aria-labelledby="setup-h">
        <h2 id="setup-h" className={s.h2}>Student support <small>off</small></h2>
        <p className={s.setupLead}>Exams and assignments read from your calendar and school feeds, study blocks booked before each exam, grades and what you need on the rest, and this page.</p>
        <div className="fields">
          <label className="field"><span>School</span><input className="input" value={school} onChange={(e) => setSchool(e.target.value)} placeholder="State University" maxLength={120} /></label>
          <label className="field"><span>Term</span><input className="input" value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Fall 2026" maxLength={60} /></label>
          <label className="field"><span>Term starts</span><input className="input" type="date" value={start} onChange={(e) => setStart(e.target.value)} /></label>
          <label className="field"><span>Term ends</span><input className="input" type="date" value={end} onChange={(e) => setEnd(e.target.value)} /></label>
        </div>
        <label className={`field ${s.patternField}`}>
          <span>Course codes look like</span>
          <input className="input" value={pattern} onChange={(e) => setPattern(e.target.value)} spellCheck={false} aria-invalid={previewErr ? true : undefined} aria-describedby="pattern-h" maxLength={160} />
        </label>
        <p id="pattern-h" className={s.sub}>A regular expression. The default finds codes like CS101, COP3530, MATH 2210 and BIO-110L in event titles.{pattern !== DEFAULT_PATTERN && <> <button type="button" className="textlink" onClick={() => setPattern(DEFAULT_PATTERN)}>Use the default</button></>}</p>
        <div className={s.preview} aria-live="polite" aria-busy={looking || undefined}>
          {previewErr ? <Outcome tone="alert">{previewErr}</Outcome> : preview ? (
            preview.courses.length ? (
              <>
                <p className={s.sub}>On your calendar now: {plural(preview.courses.length, 'course')}{preview.exams ? `, ${plural(preview.exams, 'exam')}` : ''}.</p>
                <ul className={s.codes} data-rows>{preview.courses.map((c) => <li key={c.code} title={c.examples.join(' · ')}><b>{c.code}</b> <span>{plural(c.events, 'event')}</span></li>)}</ul>
              </>
            ) : <p className={s.sub}>No course codes found in the next four months of your calendar{preview.events ? ` (${plural(preview.events, 'event')} looked at)` : ''}. You can still turn it on and add a school feed in Settings.</p>
          ) : <p className={s.sub}>Looking at your calendar…</p>}
        </div>
        <div className={s.actions}>
          <RunButton primary busy={saving} onClick={turnOn}>Turn on student support</RunButton>
        </div>
        {err && <Outcome tone="alert">{err}</Outcome>}
        <p className={s.sub}>Saved to Settings.md. Turn it off again in Settings, or by setting <code>study_support: off</code>.</p>
      </section>
      <WhatTurnsOn />
    </main>
  );
}

// Beside the setup form: what this page will hold, and whether engram is already on this computer.
function WhatTurnsOn() {
  const [engram, setEngram] = useState<string | null>(null);
  useEffect(() => {
    fetch('/api/features', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((f) => setEngram(f?.engram?.status ?? null)).catch(() => {});
  }, []);
  const items: [string, string][] = [
    ['Exams and quizzes', 'Found on your calendar and school feeds by course code and words like exam, midterm or quiz. A daily scan keeps them current.'],
    ['Study plans', 'Learn, review, practice-exam and debrief blocks in your free time before each exam, booked after you confirm.'],
    ['Grades', 'Scores per course, your standing so far, and what you need on the rest for the grade you want.'],
    ['engram', engram === 'detected' ? 'Detected on this computer: reviews due, practice scores and links into each session.' : 'An optional study app. When installed, its reviews and practice scores show here.'],
  ];
  return (
    <aside className={s.turnsOn} aria-labelledby="turns-h">
      <h2 id="turns-h" className={s.h2}>What turns on</h2>
      <ul data-rows>
        {items.map(([t, d]) => (
          <li key={t} className={s.row}>
            <div><b className={s.title}>{t}</b><span className={s.sub}>{d}</span></div>
            {t === 'engram' && engram && <span className="tag" data-tone={engram === 'detected' ? 'ok' : undefined}>{engram === 'detected' ? 'detected' : 'not found'}</span>}
          </li>
        ))}
      </ul>
    </aside>
  );
}

/* ---------- Sync courses and scan for exams ---------- */

export function StudyTools({ onChange }: { onChange: () => void }) {
  const courses = useAction<{ created: { code: string }[]; updated: unknown[]; found: number; warnings: string[] }>('study/sync-courses', onChange);
  const scan = useAction<{ found: number; new: { title: string }[]; moved: unknown[]; needs_units: string[]; followups_created: string[]; warnings: string[] }>('study/scan', onChange);
  const c = courses.result; const sc = scan.result;
  return (
    <div className={s.tools}>
      <div className="toolbar">
        <RunButton small busy={courses.busy} onClick={() => courses.run()} title="Reads course codes from your calendar and makes a note per course">{courses.busy ? 'Syncing courses' : 'Sync courses'}</RunButton>
        <RunButton small busy={scan.busy} onClick={() => scan.run()} title="Finds exams and quizzes on your calendar and feeds">{scan.busy ? 'Scanning' : 'Scan for exams'}</RunButton>
      </div>
      <DuetNote job="study">The daily scan runs only on a schedule with it; Scan for exams works any time.</DuetNote>
      {c && (c.ok ? <Outcome tone="ok">{c.data.created.length ? `Added ${c.data.created.map((x) => x.code).join(', ')}.` : `${plural(c.data.found, 'course')} found, none new.`}</Outcome> : <Outcome tone="alert">{c.message}</Outcome>)}
      {sc && (sc.ok ? (
        <Outcome tone="ok">
          {plural(sc.data.found, 'exam')} on the calendar{sc.data.new.length ? `, ${sc.data.new.length} new` : ''}{sc.data.moved.length ? `, ${sc.data.moved.length} moved` : ''}.
          {sc.data.needs_units.length > 0 && ` ${sc.data.needs_units.join(', ')} ${sc.data.needs_units.length === 1 ? 'needs' : 'need'} units before a plan.`}
        </Outcome>
      ) : <Outcome tone="alert">{sc.message}</Outcome>)}
    </div>
  );
}

/* ---------- Plan and book an exam's study blocks ---------- */

export function PlanBox({ exam, units: initial, today, onBooked }: { exam: string; units: string[]; today: string; onBooked: () => void }) {
  const [open, setOpen] = useState(false);
  const [units, setUnits] = useState(initial.join(', '));
  const [preview, setPreview] = useState<PlanPreview | null>(null);
  const prev = useAction<PlanPreview>('study/plan', (d) => setPreview(d));
  const book = useAction<{ booked: number; published: boolean; publish_error?: string }>('study/plan', onBooked);
  const list = units.split(',').map((x) => x.trim()).filter(Boolean);
  if (!open) return <div className={s.actions}><button type="button" className="btn" data-small onClick={() => setOpen(true)}>Plan study</button></div>;
  const body = { assessment: exam, units: list };
  const off = preview?.permission === 'off';
  const connector = preview && preview.backend !== 'remote-ics';
  return (
    <div className={s.planBox}>
      <label className="field">
        <span>Units it covers</span>
        <input className="input" value={units} onChange={(e) => { setUnits(e.target.value); setPreview(null); }} placeholder="Unit 1, Unit 2, Unit 3" maxLength={600} />
      </label>
      <div className={s.actions}>
        <RunButton small busy={prev.busy} disabled={!list.length} onClick={() => prev.run(body)}>{preview ? 'Preview again' : 'Preview sessions'}</RunButton>
        <button type="button" className="textlink" onClick={() => { setOpen(false); setPreview(null); }}>Close</button>
      </div>
      {prev.result && !prev.result.ok && <Outcome tone="alert">{prev.result.message}</Outcome>}
      {preview && (
        <>
          <ol className={s.previewList} data-rows>
            {preview.sessions.map((x) => (
              <li key={x.id}><span className={s.tlWhen}>{relativeDay(x.start.slice(0, 10), today)} {clockAmPm(minutesOf(x.start))}</span><span>{PHASE[x.phase] ?? x.phase}{x.title.includes(' · ') ? ` · ${x.title.split(' · ').slice(1).join(' · ')}` : ''}</span><span className={s.tlStatus}>{x.minutes} min</span></li>
            ))}
          </ol>
          {preview.dropped.length > 0 && <p className={s.amber}>Didn&rsquo;t fit: {preview.dropped.join('; ')}</p>}
          {book.result?.ok ? (
            <Outcome tone="ok">Booked {plural(book.result.data.booked, 'session')}.{book.result.data.published ? ' Published to your calendar.' : book.result.data.publish_error ? ` Not uploaded: ${book.result.data.publish_error}` : ''}</Outcome>
          ) : connector ? (
            <Outcome tone="muted">Your calendar is connected through Claude, so the dashboard can&rsquo;t add events. Ask Claude to &ldquo;book my {exam} study plan&rdquo;.</Outcome>
          ) : off ? (
            <Outcome tone="muted">Changing your calendar is off. Set it to Ask in <a href="/settings#permissions">Settings</a> to book from here.</Outcome>
          ) : book.pending ? (
            <Confirm text={<>Add {plural(preview.sessions.length, 'study block')} for {exam} to your calendar, from {shortDate(preview.sessions[0]?.start.slice(0, 10) ?? today)}{preview.publishes ? ', then upload the calendar' : ''}?</>}
              yes={`Yes, book ${preview.sessions.length}`} busy={book.busy} onYes={book.yes} onNo={book.no} />
          ) : (
            <div className={s.actions}>
              <RunButton small primary busy={book.busy} disabled={!preview.sessions.length} onClick={() => book.run({ ...body, book: true })}>Book {plural(preview.sessions.length, 'session')}</RunButton>
              {preview.permission === 'ask' && <span className={s.sub}>You&rsquo;ll confirm first.</span>}
            </div>
          )}
          {book.result && !book.result.ok && <Outcome tone="alert">{book.result.message}</Outcome>}
        </>
      )}
    </div>
  );
}

/* ---------- Done / missed on a session ---------- */

export function SessionMarks({ plan, id, onChange, compact }: { plan: string; id: string; onChange: () => void; compact?: boolean }) {
  const mark = useAction<{ status: string }>('study/session', onChange);
  if (mark.result?.ok) return <span className={s.tlStatus} data-tone="ok">{mark.result.data.status}</span>;
  return (
    <span className={s.marks}>
      <button type="button" className={compact ? 'textlink' : 'btn'} data-small={compact ? undefined : true} disabled={mark.busy} onClick={() => mark.run({ plan, id, status: 'done' })}>{compact ? 'done' : 'Mark done'}</button>
      {compact && <button type="button" className="textlink" disabled={mark.busy} onClick={() => mark.run({ plan, id, status: 'missed' })}>missed</button>}
      {mark.result && !mark.result.ok && <span className={s.amber} role="alert">{mark.result.message}</span>}
    </span>
  );
}

/* ---------- Grades: record a score, check a target ---------- */

export function GradeEntry({ courses, items, onSaved }: { courses: string[]; items: Record<string, string[]>; onSaved: () => void }) {
  const [course, setCourse] = useState(courses[0] ?? '');
  const [item, setItem] = useState('');
  const [score, setScore] = useState('');
  const [weight, setWeight] = useState('');
  const save = useAction<{ title: string; pct: number; standing: { letter: string | null; current: number | null } | null }>('study/grade', () => { setItem(''); setScore(''); setWeight(''); onSaved(); });
  const ok = /^-?\d+(\.\d+)?\s*(%|\/\s*\d+(\.\d+)?)?$/.test(score.trim());
  const r = save.result;
  if (!courses.length) return null;
  return (
    <div className={s.gradeForm}>
      <h3 className={s.h3}>Record a score</h3>
      <div className={s.gradeFields}>
        <label className="field"><span>Course</span>
          <select className="select" value={course} onChange={(e) => setCourse(e.target.value)}>{courses.map((c) => <option key={c} value={c}>{c}</option>)}</select>
        </label>
        <label className="field"><span>Item</span>
          <input className="input" list="grade-items" value={item} onChange={(e) => setItem(e.target.value)} placeholder="Midterm" maxLength={120} />
          <datalist id="grade-items">{(items[course] ?? []).map((x) => <option key={x} value={x} />)}</datalist>
        </label>
        <label className="field"><span>Score</span><input className="input" value={score} onChange={(e) => setScore(e.target.value)} placeholder="41/50 or 88%" inputMode="decimal" maxLength={24} aria-invalid={score && !ok ? true : undefined} /></label>
        <label className="field"><span>Weight (optional)</span><input className="input" value={weight} onChange={(e) => setWeight(e.target.value)} placeholder="20%" inputMode="decimal" maxLength={8} /></label>
      </div>
      <div className={s.actions}>
        <RunButton small busy={save.busy} disabled={!course || !item.trim() || !ok} onClick={() => save.run({ course, item: item.trim(), score: score.trim(), ...(weight.trim() ? { weight: weight.trim() } : {}) })}>Save score</RunButton>
      </div>
      {r && (r.ok ? <Outcome tone="ok">Saved {r.data.title}: {r.data.pct}%.{r.data.standing?.letter ? ` ${course} is at ${r.data.standing.letter} now.` : ''}</Outcome> : <Outcome tone="alert">{r.message}</Outcome>)}
    </div>
  );
}

const LETTERS = ['A', 'A-', 'B+', 'B', 'B-', 'C+', 'C', 'C-', 'D'];
const p1 = (n: number) => `${Math.round(n * 10) / 10}%`;

export function WhatIf({ course }: { course: string }) {
  const [target, setTarget] = useState('B');
  const q = useAction<WhatIfResult>('study/whatif');
  const r = q.result;
  const line = useMemo(() => {
    if (!r || !r.ok) return null;
    const d = r.data;
    if (d.secured) return `${d.target} is secured.`;
    if (d.needed === null || d.needed === undefined) return `${d.target} is out of reach${d.note ? `. ${d.note}` : '.'}`;
    return `${d.target} needs ${p1(d.needed)} on the rest${d.reachable === false ? ' (more than full marks)' : ''}.`;
  }, [r]);
  return (
    <div className={s.whatif}>
      <label className="visually-hidden" htmlFor={`wi-${course}`}>Target grade for {course}</label>
      <select id={`wi-${course}`} className="select" value={target} onChange={(e) => { setTarget(e.target.value); q.clear(); }}>{LETTERS.map((l) => <option key={l} value={l}>{l}</option>)}</select>
      <button type="button" className="textlink" disabled={q.busy} onClick={() => q.run({ course, target })}>What do I need?</button>
      {line && <span className={s.sub} role="status">{line}</span>}
      {r && !r.ok && <span className={s.amber} role="alert">{r.message}</span>}
    </div>
  );
}

/* ---------- engram ---------- */

// The optional engram app: detected or not, its reviews, practice scores and deep links. Links
// render only for http on this machine (the server already passes only those).
export function EngramPanel({ engram }: { engram?: Engram }) {
  if (!engram) {
    return (
      <section aria-labelledby="engram-h" id="engram">
        <h2 id="engram-h" className={s.h2}>engram <small>not detected</small></h2>
        <p className={s.empty}>engram is an optional study app (narrated lessons, spaced repetition, practice exams). When it&rsquo;s installed, its reviews, practice scores and session links show here. The secretary looks for <code>~/.engram.json</code>, or the folder in the <code>engram_home</code> setting.</p>
      </section>
    );
  }
  const live = engram.live === 'api' ? 'running' : engram.live === 'db' ? 'closed' : 'no live numbers';
  return (
    <section aria-labelledby="engram-h" id="engram">
      <h2 id="engram-h" className={s.h2}>engram <small>detected · {live}</small></h2>
      {typeof engram.reviews_due === 'number' && (
        <p className={s.engramFig}>{engram.reviews_due} <em>{engram.reviews_due === 1 ? 'review due' : 'reviews due'}</em></p>
      )}
      {engram.live === 'db' && <p className={s.sub}>engram is closed; numbers are from its last save. Open it to review.</p>}
      <div className={s.actions}>
        {safeLocal(engram.review_url) && (engram.reviews_due ?? 0) > 0 && <a className="btn" data-small href={safeLocal(engram.review_url)} target="_blank" rel="noreferrer">Review now</a>}
        {safeLocal(engram.url) && <a className="btn" data-small href={safeLocal(engram.url)} target="_blank" rel="noreferrer">Open engram</a>}
      </div>
      {engram.plans.length > 0 ? (
        <ul data-rows>
          {engram.plans.slice(0, 6).map((p) => {
            const tried = (p.practice ?? []).filter((x) => x.attempts > 0);
            const best = tried.length ? Math.max(...tried.map((x) => x.best ?? 0)) : null;
            const bits = [
              typeof p.reviews_due === 'number' ? plural(p.reviews_due, 'review') + ' due' : null,
              typeof p.accuracy === 'number' ? `accuracy ${pct(p.accuracy)}` : null,
              best !== null ? `practice best ${pct(best)}` : (p.practice ?? []).length ? 'practice exam not taken' : null,
            ].filter(Boolean);
            const link = safeLocal(p.url);
            return (
              <li key={p.id} className={s.row}>
                <div>
                  {link ? <a className={s.title} href={link} target="_blank" rel="noreferrer">{p.title}</a> : <b className={s.title}>{p.title}</b>}
                  {bits.length > 0 && <span className={s.sub}>{bits.join(' · ')}</span>}
                </div>
                <span className={s.sub}>{p.exam?.date ? shortDate(p.exam.date.slice(0, 10)) : p.sessions ? plural(p.sessions, 'session') : ''}</span>
              </li>
            );
          })}
        </ul>
      ) : <p className={s.empty}>No engram plans yet.</p>}
      {engram.plans.length > 6 && <p className={s.sub}>And {engram.plans.length - 6} more plans in engram.</p>}
    </section>
  );
}
