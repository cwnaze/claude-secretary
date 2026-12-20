'use client';

import { useEffect, useState } from 'react';
import { Confirm, Outcome, RunButton, useAction } from './Action';
import { useApi } from '@/lib/useApi';
import { shortDate } from '@/lib/time';
import { HEALTH, jobLabel, useDuet, when, type DuetView } from './Duet';
import s from './SettingsForm.module.css';

// GET /api/features (featuresView in lib/dashboard-actions.mjs).
export interface Schedule { scheduler: string; supported: boolean; wanted: { kind: string; time: string; days: number }[]; installed: { kind: string }[]; in_sync: boolean; command: string; remove_command: string }
interface Features {
  calendar: { status: string; backend: string; feeds: number; apple: boolean; file?: boolean; permission: string };
  email: { status: string; inboxes: { name: string; provider: string; key?: string }[]; permission: string };
  bank: { status: string; env: string; linked: number; last_sync: string | null };
  study: { status: string; school: string; term_name: string };
  engram: { status: string; url?: string };
  time: { status: string; finished: number };
  schedule: Schedule;
}

type Tone = 'ok' | 'muted' | 'waiting' | 'alert';
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const JOB: Record<string, string> = { morning: 'morning brief', evening: 'evening recap', study: 'study scan' };

function rows(f: Features, d: DuetView | null): { name: string; state: string; tone: Tone; what: string; href: string; go: string }[] {
  const keyless = f.email.inboxes.filter((i) => i.key === 'missing').map((i) => i.name);
  const wanted = f.schedule.wanted.length; const inst = f.schedule.installed.length;
  return [
    {
      name: 'Calendar', href: '#calendar', go: 'Calendar settings',
      state: f.calendar.status === 'connected' ? 'connected' : f.calendar.status === 'not_set_up' ? 'file missing' : 'on', tone: f.calendar.status === 'not_set_up' ? 'alert' : 'ok',
      what: [f.calendar.backend === 'connector' ? 'Through a calendar connected in Claude' : 'A calendar file on this computer', f.calendar.feeds ? plural(f.calendar.feeds, 'extra feed') : '', f.calendar.apple ? 'Apple Calendar' : '', `changes: ${f.calendar.permission}`].filter(Boolean).join(' · '),
    },
    {
      name: 'Email inboxes', href: '#connections', go: 'Inboxes',
      state: f.email.status === 'off' ? 'off' : keyless.length ? 'key missing' : plural(f.email.inboxes.length, 'inbox', 'inboxes'), tone: f.email.status === 'off' ? 'muted' : keyless.length ? 'waiting' : 'ok',
      what: f.email.inboxes.length ? `${f.email.inboxes.map((i) => `${i.name} (${i.provider === 'resend' ? 'Resend' : 'connector'})`).join(', ')} · sending: ${f.email.permission}` : 'Triage and drafts need a connected inbox or Resend',
    },
    {
      name: 'Bank sync', href: '#bank', go: 'Bank sync',
      state: f.bank.status === 'linked' ? plural(f.bank.linked, 'bank') + ' linked' : f.bank.status === 'keys_set' ? 'keys set' : 'not connected', tone: f.bank.status === 'linked' ? 'ok' : f.bank.status === 'keys_set' ? 'waiting' : 'muted',
      what: f.bank.status === 'linked' ? `Plaid ${f.bank.env} · last synced ${f.bank.last_sync ? shortDate(f.bank.last_sync.slice(0, 10)) : 'never'}` : 'Expenses straight from your bank or card, through Plaid',
    },
    {
      name: 'Student support', href: '/study', go: 'Study',
      state: f.study.status, tone: f.study.status === 'on' ? 'ok' : 'muted',
      what: f.study.status === 'on' ? [f.study.school, f.study.term_name].filter(Boolean).join(' · ') || 'Exams, study plans and grades' : 'Exams from your calendar, study blocks before each one, grades',
    },
    {
      name: 'engram', href: '/study#engram', go: 'Study',
      state: f.engram.status === 'detected' ? 'detected' : f.engram.status === 'off' ? 'off' : 'not detected', tone: f.engram.status === 'detected' ? 'ok' : 'muted',
      what: f.engram.status === 'detected' ? 'Reviews, practice scores and session links on the Study tab' : 'An optional study app; found through ~/.engram.json or engram_home',
    },
    {
      name: 'Time tracking', href: '/time', go: 'How long things take',
      state: f.time.status, tone: f.time.status === 'on' ? 'ok' : 'muted',
      what: f.time.status === 'on' ? `${plural(f.time.finished, 'finished block')} logged · Start and Finish on Today` : 'Start and Finish on the block you are in, to size future blocks',
    },
    ...(d ? [{
      name: 'Claude Duet', href: '#duet', go: 'Claude Duet',
      state: HEALTH[d.health].word, tone: (d.health === 'running' ? 'ok' : d.health === 'stale' ? 'alert' : d.health === 'set_up' ? 'waiting' : 'muted') as Tone,
      what: d.duet !== 'on'
        ? 'Runs briefs, inbox triage, bank sync and the study scan on a schedule. Without it, run them yourself.'
        : d.health === 'stale'
          ? `${d.routines.filter((r) => r.state === 'missed' || r.state === 'failed').map((r) => `${r.name} ${r.state}`).filter((x, i, a) => a.indexOf(x) === i).join(', ')}`
          : d.recent_runs[0] ? `Last run: ${jobLabel(d.recent_runs[0].job)}, ${when(d.recent_runs[0].when, d.now)} · ${plural(d.routines.length, 'routine')}` : `Session "${d.session_name}" · ${plural(d.routines.length, 'routine')} to create in Duet`,
    }] : []),
    {
      name: 'Scheduled briefings', href: '#briefings', go: 'Automatic briefings',
      state: !wanted ? 'none set' : d?.duet === 'on' ? 'with Duet' : !f.schedule.supported ? 'not here' : f.schedule.in_sync ? 'installed' : inst ? 'out of date' : 'not installed',
      tone: !wanted ? 'muted' : d?.duet === 'on' || f.schedule.in_sync ? 'ok' : !f.schedule.supported ? 'muted' : 'waiting',
      what: (wanted ? f.schedule.wanted.map((j) => `${JOB[j.kind] ?? j.kind} ${j.time}`).join(', ') : 'Morning and evening briefings that run on their own')
        + (d?.duet === 'on' ? ' · runs with Claude Duet' : d && !f.schedule.in_sync ? ' · needs Claude Duet or the local scheduler' : ''),
    },
  ];
}

// The first panel on Settings: every capability, whether it's on, and where it is set up.
export function FeaturesPanel() {
  const st = useApi<Features>('/api/features');
  const duet = useDuet();
  if (st.status !== 'ready') return null;
  return (
    <section className={s.section} aria-labelledby="features-h" id="features">
      <h2 id="features-h" className={s.h2}>Features<small>What the secretary can do here</small></h2>
      <ul className={s.features}>
        {rows(st.data, duet.status === 'ready' ? duet.data : null).map((r) => (
          <li key={r.name}>
            <div>
              <b>{r.name}</b>
              <span className={s.sub}>{r.what}</span>
            </div>
            <span className="tag" data-tone={r.tone === 'muted' ? undefined : r.tone}>{r.state}</span>
            <a className={s.go} href={r.href}>{r.go}</a>
          </li>
        ))}
      </ul>
    </section>
  );
}

// Automatic briefings on this computer: installed or not, and install / remove from here (the
// same launchd or cron writes as `sec schedule install`), always after a confirm step.
export function ScheduleRow({ dirty }: { dirty: boolean }) {
  const st = useApi<Features>('/api/features');
  const [refresh, setRefresh] = useState<Schedule | null>(null);
  const [ask, setAsk] = useState<'install' | 'remove' | null>(null);
  const run = useAction<{ schedule: Schedule }>('schedule', (d) => { setRefresh(d.schedule); setAsk(null); });
  if (st.status !== 'ready') return null;
  const sc = refresh ?? st.data.schedule;
  const wanted = sc.wanted.map((j) => `${JOB[j.kind] ?? j.kind} at ${j.time}`).join(', ');
  return (
    <div className={s.row}>
      <div className={s.label}>
        <span>On this computer</span>
        <small>{sc.supported ? `Runs through ${sc.scheduler === 'launchd' ? 'launchd (a login agent)' : 'cron'} with the tools listed below.` : 'This system has no scheduler the secretary can use yet.'}</small>
      </div>
      <div className={s.control}>
        <p>
          <span className="tag" data-tone={sc.in_sync && sc.wanted.length ? 'ok' : sc.wanted.length ? 'waiting' : undefined}>
            {!sc.wanted.length ? (sc.installed.length ? 'jobs installed, none wanted' : 'nothing scheduled') : sc.in_sync ? 'installed' : sc.installed.length ? 'out of date' : 'not installed'}
          </span>
          {wanted && <span className={s.sub}> {wanted}</span>}
        </p>
        {!sc.supported ? (
          <p className={s.sub}>Use your system&rsquo;s task scheduler to run <code className={s.code}>claude -p &quot;/secretary:briefing morning scheduled&quot;</code>.</p>
        ) : ask ? (
          <Confirm tone={ask === 'remove' ? 'alert' : undefined} busy={run.busy}
            text={ask === 'install' ? `Install ${sc.wanted.length ? wanted : 'no jobs'} on this computer? It replaces any secretary jobs already there.` : 'Remove every scheduled secretary job from this computer?'}
            yes={ask === 'install' ? 'Install' : 'Remove'} onYes={() => run.run({ action: ask, confirmed: true })} onNo={() => setAsk(null)} />
        ) : (
          <div className={s.inline}>
            {sc.wanted.length > 0 && <RunButton small disabled={dirty} onClick={() => setAsk('install')}>{sc.installed.length ? 'Update jobs' : 'Install jobs'}</RunButton>}
            {sc.installed.length > 0 && <button type="button" className="btn" data-small onClick={() => setAsk('remove')}>Remove</button>}
            {dirty && <span className={s.sub}>Save your changes first.</span>}
          </div>
        )}
        {run.result && (run.result.ok ? <Outcome tone="ok">Done. Briefings follow Settings now.</Outcome> : <Outcome tone="alert">{run.result.message} You can also run <code className={s.code}>{sc.command}</code> in a terminal.</Outcome>)}
      </div>
    </div>
  );
}

// A Resend key for one inbox (or the shared key): typed here, stored on this computer, never shown.
// The ElevenLabs key for reading aloud: typed once, kept in the pointer file, never shown again.
export function VoiceKey() {
  const [key, setKey] = useState('');
  const [state, setState] = useState<'set' | 'missing' | 'environment' | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    fetch('/api/tts', { cache: 'no-store' }).then((r) => r.json()).then((v) => { setState(v.elevenlabs_key); setOpen(v.elevenlabs_key === 'missing'); }).catch(() => setState('missing'));
  }, []);
  const save = useAction('voice/key', () => { setKey(''); setOpen(false); setState('set'); });
  const clear = useAction<{ key: 'missing' | 'environment' }>('voice/key', (d) => { setState(d.key); setOpen(d.key === 'missing'); });
  const valid = /^[A-Za-z0-9_-]{16,200}$/.test(key.trim());
  const submit = () => { if (valid && !save.busy) save.run({ key: key.trim() }); };
  const label = state === 'set' ? 'A key is set on this computer.' : state === 'environment' ? 'Using ELEVENLABS_API_KEY from the environment.' : state === 'missing' ? 'No API key on this computer yet.' : '';
  return (
    <div className={s.keyBox}>
      <p className={s.sub}>{label}</p>
      {open ? (
        <div className={s.inline}>
          <label className="visually-hidden" htmlFor="key-elevenlabs">ElevenLabs API key</label>
          <input id="key-elevenlabs" className={s.input} type="password" autoComplete="new-password" spellCheck={false} placeholder="sk_…" value={key} maxLength={220}
            onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }} />
          <RunButton small busy={save.busy} disabled={!valid} onClick={submit}>Save key</RunButton>
          {state !== 'missing' && <button type="button" className={s.link} onClick={() => setOpen(false)}>Cancel</button>}
        </div>
      ) : (
        <div className={s.inline}>
          <button type="button" className="btn" data-small onClick={() => setOpen(true)}>{state === 'set' ? 'Replace key' : 'Set a key'}</button>
          {state === 'set' && <RunButton small busy={clear.busy} onClick={() => clear.run({ clear: true })}>Remove key</RunButton>}
        </div>
      )}
      <p className={s.sub}>Kept in <code className={s.code}>~/.claude-secretary.json</code> on this computer only, never in your vault, and never shown again.</p>
      {save.result && !save.result.ok && <Outcome tone="alert">{save.result.message}</Outcome>}
      {clear.result && !clear.result.ok && <Outcome tone="alert">{clear.result.message}</Outcome>}
    </div>
  );
}

export function InboxKey({ inbox, state: initial }: { inbox: string; state?: 'own' | 'shared' | 'missing' }) {
  const [key, setKey] = useState('');
  const [state, setState] = useState(initial);
  const [open, setOpen] = useState(initial === 'missing');
  const save = useAction('email/key', () => { setKey(''); setOpen(false); setState(inbox ? 'own' : 'shared'); });
  const test = useAction<{ ok: boolean; message: string }>('email/test');
  const valid = /^re_[A-Za-z0-9_]{8,200}$/.test(key.trim());
  const submit = () => { if (valid && !save.busy) save.run({ ...(inbox ? { inbox } : {}), key: key.trim() }); };
  const label = state === 'own' ? 'Its own key is set on this computer.' : state === 'shared' ? 'Uses the shared Resend key on this computer.' : state === 'missing' ? 'No API key on this computer yet.' : '';
  return (
    <div className={s.keyBox}>
      <p className={s.sub}>{label}</p>
      {open ? (
        <div className={s.inline}>
          <label className="visually-hidden" htmlFor={`key-${inbox || 'shared'}`}>Resend API key{inbox ? ` for ${inbox}` : ''}</label>
          <input id={`key-${inbox || 'shared'}`} className={s.input} type="password" autoComplete="new-password" spellCheck={false} placeholder="re_…" value={key} maxLength={220}
            onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }} />
          <RunButton small busy={save.busy} disabled={!valid} onClick={submit}>Save key</RunButton>
          {state !== 'missing' && <button type="button" className={s.link} onClick={() => setOpen(false)}>Cancel</button>}
        </div>
      ) : (
        <div className={s.inline}>
          <button type="button" className="btn" data-small onClick={() => setOpen(true)}>{state === 'own' ? 'Replace key' : 'Set a key'}</button>
          {state !== 'missing' && <RunButton small busy={test.busy} onClick={() => test.run(inbox ? { inbox } : {})}>Test connection</RunButton>}
        </div>
      )}
      <p className={s.sub}>Kept in <code className={s.code}>~/.claude-secretary.json</code> on this computer only, never in your vault, and never shown again.</p>
      {save.result && !save.result.ok && <Outcome tone="alert">{save.result.message}</Outcome>}
      {test.result && (test.result.ok
        ? <Outcome tone={test.result.data.ok ? 'ok' : 'alert'}>{test.result.data.message}</Outcome>
        : <Outcome tone="alert">{test.result.message}</Outcome>)}
    </div>
  );
}
