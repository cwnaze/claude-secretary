'use client';

import { useEffect, useState } from 'react';
import { Confirm, Outcome, RunButton, useAction } from './Action';
import { useApi } from '@/lib/useApi';
import s from './SettingsForm.module.css';

// GET /api/features (featuresView in lib/dashboard-actions.mjs).
export interface Schedule { scheduler: string; supported: boolean; wanted: { kind: string; time: string; times?: string[]; days: number }[]; installed: { kind: string }[]; in_sync: boolean; command: string; remove_command: string }
const JOB: Record<string, string> = { morning: 'morning brief', evening: 'evening recap', triage: 'inbox triage', bank: 'bank sync', study: 'study scan' };
// "morning brief at 07:30", "inbox triage at 12:00, 15:00".
const jobText = (j: Schedule['wanted'][number]) => `${JOB[j.kind] ?? j.kind} at ${(j.times?.length ? j.times : [j.time]).join(', ')}`;

// Automatic briefings on this computer: installed or not, and install / remove from here (the
// same launchd or cron writes as `sec schedule install`), always after a confirm step.
export function ScheduleRow({ dirty }: { dirty: boolean }) {
  const st = useApi<{ schedule: Schedule }>('/api/features');
  const [refresh, setRefresh] = useState<Schedule | null>(null);
  const [ask, setAsk] = useState<'install' | 'remove' | null>(null);
  const run = useAction<{ schedule: Schedule }>('schedule', (d) => { setRefresh(d.schedule); setAsk(null); });
  if (st.status !== 'ready') return null;
  const sc = refresh ?? st.data.schedule;
  const wanted = sc.wanted.map(jobText).join('; ');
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
        {run.result && (run.result.ok ? <Outcome tone="ok">Done. The scheduled jobs follow Settings now.</Outcome> : <Outcome tone="alert">{run.result.message} You can also run <code className={s.code}>{sc.command}</code> in a terminal.</Outcome>)}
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
