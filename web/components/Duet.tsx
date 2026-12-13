'use client';

import { useState } from 'react';
import { useApi, type ApiState } from '@/lib/useApi';
import { shortDate } from '@/lib/time';
import s from './Duet.module.css';
import f from './SettingsForm.module.css';

// GET /api/duet (duetView in lib/duet.mjs): `sec duet setup` + `status` + `test`, read-only.
export type RoutineState = 'ok' | 'missed' | 'failed' | 'never';
export interface DuetRoutine {
  id: string; name: string; message: string; times: string[]; days: string[]; does: string; duet_text: string;
  state: RoutineState; last_run: string | null; last_status: string | null; last_summary: string | null; expected: string | null;
}
export interface DuetRun { when: string; job: string; summary: string; status: string }
export interface DuetView {
  duet: 'on' | 'off';
  health: 'off' | 'set_up' | 'running' | 'stale';
  ready: boolean;
  problems: string[];
  session_name: string;
  triage_every_hours: number;
  remote_control: { dir: string; command: string; start: string; resume: string; resume_note: string; alternatives: string[] };
  session_tools: string[];
  session_tool_hints: string[];
  standing_rule: string;
  routines: DuetRoutine[];
  recent_runs: DuetRun[];
  vault_folder: string;
  test: { message: string; duet_text: string; expect: string; received: boolean; last_ping: string | null };
  now: string;
}

export const useDuet = (refresh = 0): ApiState<DuetView> => useApi<DuetView>('/api/duet', refresh);

const JOB_LABEL: Record<string, string> = { morning: 'Morning brief', evening: 'Evening wrap', triage: 'Inbox triage', bank: 'Bank sync', study: 'Study scan', ping: 'Connection check' };
export const jobLabel = (j: string) => JOB_LABEL[j] ?? j;

// "today 07:31", "yesterday 18:02", "Dec 9 07:30" against the server's local now.
export function when(local: string | null, now: string): string {
  if (!local) return 'never';
  const d = local.slice(0, 10); const t = local.slice(11, 16);
  const today = now.slice(0, 10);
  if (d === today) return `today ${t}`;
  const y = new Date(`${today}T00:00:00Z`); y.setUTCDate(y.getUTCDate() - 1);
  if (d === y.toISOString().slice(0, 10)) return `yesterday ${t}`;
  return `${shortDate(d)} ${t}`;
}

export const HEALTH: Record<DuetView['health'], { word: string; tone?: 'ok' | 'waiting' | 'alert' }> = {
  off: { word: 'off' },
  set_up: { word: 'set up, no runs yet', tone: 'waiting' },
  running: { word: 'running', tone: 'ok' },
  stale: { word: 'needs a look', tone: 'alert' },
};

const STATE: Record<RoutineState, { word: string; tone?: 'ok' | 'alert' }> = {
  ok: { word: 'ok', tone: 'ok' },
  missed: { word: 'missed', tone: 'alert' },
  failed: { word: 'failed', tone: 'alert' },
  never: { word: 'no run yet' },
};

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY = { sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat' } as Record<string, string>;
function days(d: string[]): string {
  if (d.length === 7) return 'Every day';
  if (d.join() === 'mon,tue,wed,thu,fri') return 'Weekdays';
  if (d.join() === 'sun,sat') return 'Weekends';
  return [...d].sort((a, b) => DAYS.indexOf(a) - DAYS.indexOf(b)).map((x) => DAY[x]).join(', ');
}

const hash = (v: string) => { let h = 0; for (const c of v) h = (h * 31 + c.charCodeAt(0)) | 0; return h; };

// Copies text to the clipboard. No write endpoint: it never leaves the browser.
export function CopyButton({ text, label = 'Copy', what }: { text: string; label?: string; what: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setState('done'); } catch { setState('failed'); }
    window.setTimeout(() => setState('idle'), 2200);
  };
  return (
    <button type="button" className="btn" data-small onClick={copy} aria-label={`${label} ${what}`}>
      <span aria-live="polite">{state === 'done' ? 'Copied' : state === 'failed' ? 'Select and copy' : label}</span>
    </button>
  );
}

// A block of exact text to paste somewhere else, with its Copy button.
function Snippet({ text, what, mono = true }: { text: string; what: string; mono?: boolean }) {
  return (
    <div className={s.snippet}>
      <p className={mono ? s.mono : s.prose}>{text}</p>
      <CopyButton text={text} what={what} />
    </div>
  );
}

// The quiet "Runs with / Needs Claude Duet" line next to a feature Duet schedules.
export function DuetNote({ job, children }: { job?: string; children?: React.ReactNode }) {
  const st = useDuet();
  if (st.status !== 'ready') return null;
  const d = st.data;
  const r = job ? d.routines.find((x) => x.id === job) : undefined;
  if (d.duet !== 'on') {
    return (
      <p className={s.note}>
        <span className="spark" aria-hidden="true" />Needs <a href="/settings#duet">Claude Duet</a> to run on a schedule.{children ? <> {children}</> : ' You can still run it yourself.'}
      </p>
    );
  }
  return (
    <p className={s.note}>
      <span className="spark" aria-hidden="true" />Runs with <a href="/settings#duet">Claude Duet</a>
      {r ? <> · {r.times.join(', ')} · last run {when(r.last_run, d.now)}{r.state === 'missed' || r.state === 'failed' ? <> · <span className="tag" data-tone="alert">{STATE[r.state].word}</span></> : null}</> : '.'}
    </p>
  );
}

// The read-only half of the Duet section on Settings: steps, exact text to paste, run history.
export function DuetSetup({ on, version }: { on: boolean; version: string }) {
  const st = useDuet(hash(version));
  if (st.status !== 'ready') return null;
  const d = st.data;
  if (!on) return <DuetPitch d={d} />;
  return (
    <>
      <div className={f.row}>
        <div className={f.label}><span>Status</span><small>From the runs the session writes to Log.md.</small></div>
        <div className={f.control}>
          <p><span className="tag" data-tone={HEALTH[d.health].tone}>{HEALTH[d.health].word}</span>
            {d.recent_runs[0] && <span className={f.sub}> Last run: {jobLabel(d.recent_runs[0].job)}, {when(d.recent_runs[0].when, d.now)}.</span>}</p>
          {d.problems.length > 0 && <ul className={s.problems}>{d.problems.map((p) => <li key={p}>{p}</li>)}</ul>}
        </div>
      </div>

      <ol className={s.steps}>
        <li>
          <h3>Start the session on this computer</h3>
          <p className={f.sub}>Run this in a terminal and leave it open with the computer awake. The first time, trust the folder and answer y to &ldquo;Enable Remote Control?&rdquo;. It needs a claude.ai login on a Pro, Max, Ultra, Team or Enterprise plan.</p>
          <Snippet text={d.remote_control.start} what="the start command" />
          <p className={f.sub}>If it stops, bring it back ({d.remote_control.resume_note}):</p>
          <Snippet text={d.remote_control.resume} what="the resume command" />
        </li>
        <li>
          <h3>Let the session use these tools without asking</h3>
          <p className={f.sub}>Choose &ldquo;don&rsquo;t ask again&rdquo; the first time, or add them to permissions.allow in ~/.claude/settings.json. Otherwise the first unattended run waits at a prompt nobody answers.</p>
          <ul className={f.tools}>{d.session_tools.map((t) => <li key={t}><code className={f.code}>{t}</code></li>)}</ul>
          {d.session_tool_hints.length > 0 && <ul className={s.hints}>{d.session_tool_hints.map((h) => <li key={h}>{h}</li>)}</ul>}
          <CopyButton text={d.session_tools.join('\n')} label="Copy the list" what="tool list" />
        </li>
        <li>
          <h3>Tell Duet the standing rule, once</h3>
          <Snippet text={d.standing_rule} what="the standing rule" mono={false} />
        </li>
        <li>
          <h3>Check the connection</h3>
          <p className={f.sub}>Say this to Duet once. It should relay &ldquo;{d.test.expect}&rdquo;, and the check below turns ok.</p>
          <Snippet text={d.test.duet_text} what="the connection check" mono={false} />
          <p><span className="tag" data-tone={d.test.received ? 'ok' : undefined}>{d.test.received ? 'connected' : 'not checked yet'}</span>
            {d.test.last_ping && <span className={f.sub}> {when(d.test.last_ping, d.now)}</span>}</p>
        </li>
        <li>
          <h3>Create {d.routines.length === 1 ? 'this routine' : `these ${d.routines.length} routines`} in Duet</h3>
          {d.routines.length === 0 ? <p className={f.sub}>Nothing to schedule yet: set a briefing time, link a bank or turn on student support.</p> : (
            <ul className={s.routines}>
              {d.routines.map((r, i) => (
                <li key={`${r.id}-${i}`}>
                  <div className={s.rhead}>
                    <b>{r.name}</b>
                    <span className="tag">{days(r.days)} · {r.times.join(', ')}</span>
                  </div>
                  <p className={f.sub}>{r.does}</p>
                  <Snippet text={r.duet_text} what={`the ${r.name} routine`} mono={false} />
                </li>
              ))}
            </ul>
          )}
        </li>
      </ol>

      <div className={f.row}>
        <div className={f.label}><span>Runs</span><small>Last run of each routine. Missed means it was due more than three hours ago and nothing was logged.</small></div>
        <div className={f.control}>
          <ul className={s.history}>
            {d.routines.filter((r, i, all) => all.findIndex((x) => x.id === r.id) === i).map((r) => (
              <li key={r.id}>
                <span>{r.name}</span>
                <span className={f.sub}>{when(r.last_run, d.now)}{r.last_summary ? ` · ${r.last_summary}` : ''}</span>
                <span className="tag" data-tone={STATE[r.state].tone}>{STATE[r.state].word}</span>
              </li>
            ))}
          </ul>
          {d.recent_runs.length > 0 && (
            <details className={s.recent}>
              <summary>Recent Duet runs ({d.recent_runs.length})</summary>
              <ul className={s.history}>
                {d.recent_runs.map((r, i) => (
                  <li key={i}>
                    <span>{jobLabel(r.job)}</span>
                    <span className={f.sub}>{when(r.when, d.now)}{r.summary ? ` · ${r.summary}` : ''}</span>
                    <span className="tag" data-tone={/^failed/i.test(r.status) ? 'alert' : 'ok'}>{/^failed/i.test(r.status) ? 'failed' : 'done'}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      </div>
    </>
  );
}

// Duet off: what it would add, and what still works without it.
function DuetPitch({ d }: { d: DuetView }) {
  return (
    <div className={f.row}>
      <div className={f.label}><span>What Duet adds</span><small>Claude Duet runs these on a schedule by messaging a Claude Code session on this computer. Without it, run them yourself in Claude Code.</small></div>
      <div className={f.control}>
        <ul className={s.history}>
          {d.routines.length ? d.routines.filter((r, i, all) => all.findIndex((x) => x.id === r.id) === i).map((r) => (
            <li key={r.id}><span>{r.name}</span><span className={f.sub}>{r.does}</span><span className="tag">needs Duet</span></li>
          )) : <li><span className={f.sub}>Scheduled briefings, inbox triage, bank sync and the study scan, once they are set up.</span></li>}
        </ul>
        <p className={f.sub}>Manual runs still work, for example <code className={f.code}>/secretary:briefing morning</code>. Turn Duet on above and save to see the steps.</p>
      </div>
    </div>
  );
}
