'use client';

// Settings → Voice: which voice reads aloud, and talking with the secretary. Self-contained so the
// rest of the Settings page can change around it: SettingsForm passes its draft, the changed keys
// and its own `rows()` for the plain fields; the voice pickers, the Kokoro source line and the
// built-in Kokoro's set-up live here.
//
// Voices (#106) are dropdowns of what the provider has, from GET /api/tts/voices (read on the
// server: Kokoro from the source that reads, ElevenLabs with the stored key, which never comes to
// the page). When the list can't be read, a quiet line says why and a text field keeps the ID typed.

import { useCallback, useEffect, useRef, useState } from 'react';
import { VoiceKey } from './Features';
import { ReadAloud } from './ReadAloud';
import { Busy, Confirm, Outcome, RunButton, useAction } from './Action';
import { loadTts, voiceChoices, type BuiltIn, type TtsView } from '@/lib/speech';
import type { SettingValue } from '@/lib/types';
import type { Field } from './SettingsForm';
import s from './SettingsForm.module.css';
import v from './VoiceSettings.module.css';

const VOICE: Field = {
  key: 'voice', label: 'Talk to your secretary', kind: 'choice', options: [
    { value: 'off', label: 'Off', hint: 'The chat button still works by typing.' },
    { value: 'on', label: 'On', hint: 'Talk and hear replies in the chat. Your browser turns speech into text: Chrome sends audio to Google, Safari to Apple. Nothing is recorded.' },
  ],
};
const VOICE_MORE: Field[] = [
  { key: 'voice_handsfree', label: 'Hands-free', hint: 'Keeps listening after each reply, so you can just keep talking.', kind: 'bool' },
];
const TTS: Field = {
  key: 'tts_provider', label: 'Read aloud with', kind: 'choice', options: [
    { value: 'browser', label: 'Browser', hint: 'The voices this browser has. Free, and nothing leaves the page. Only the dashboard can use it.' },
    { value: 'kokoro', label: 'Kokoro', hint: 'The open-weight Kokoro model on your own computer. Free and private: engram’s voices when engram runs, a Kokoro server, or the secretary’s own after a one-time download.' },
    { value: 'elevenlabs', label: 'ElevenLabs', hint: 'ElevenLabs’ cloud voices. The text goes to ElevenLabs and uses your account’s credits.' },
  ],
};
const TTS_BROWSER: Field[] = [
  { key: 'voice_name', label: 'Voice', hint: 'The voices this browser has. Other browsers use their default.', kind: 'voice' },
];
const KOKORO_URL: Field = { key: 'tts_kokoro_url', label: 'Kokoro server', hint: 'Optional. Left blank, engram reads when it runs, then a Kokoro server on port 8880 if one answers, then the built-in Kokoro. A server typed here comes after engram.', kind: 'text', placeholder: 'Automatic' };
const KOKORO_VOICE: Field = { key: 'tts_kokoro_voice', label: 'Kokoro voice', kind: 'text' };
const ELEVEN_VOICE: Field = { key: 'tts_elevenlabs_voice_id', label: 'ElevenLabs voice', kind: 'text' };
const TTS_ELEVEN: Field[] = [
  { key: 'tts_elevenlabs_model', label: 'ElevenLabs model', kind: 'text', placeholder: 'eleven_multilingual_v2' },
];
const TTS_MORE: Field[] = [
  { key: 'voice_rate', label: 'Speaking speed', kind: 'rate' },
  { key: 'tts_fallback', label: 'Fall back when a voice fails', hint: 'If ElevenLabs fails or runs out of credits, Kokoro reads instead, then the browser voice. Each fallback is written to the log.', kind: 'bool' },
  { key: 'tts_read_briefings', label: 'Read briefings aloud in Claude Code', hint: 'Plays a brief you ask for in Claude Code (needs Kokoro or ElevenLabs). Never in scheduled runs.', kind: 'bool' },
];
// Saved on the server's side: the sample can't play them until they are saved.
const SERVER_KEYS = ['tts_provider', 'tts_fallback', 'tts_kokoro_url', 'tts_kokoro_voice', 'tts_elevenlabs_voice_id', 'tts_elevenlabs_model'];

// Every field here, for the page's labels ("Saved: Kokoro voice").
export const VOICE_FIELDS: Field[] = [VOICE, ...VOICE_MORE, TTS, ...TTS_BROWSER, KOKORO_URL, KOKORO_VOICE, ELEVEN_VOICE, ...TTS_ELEVEN, ...TTS_MORE];

type VoiceList = { provider: string; source?: string; voices: { id: string; label: string }[]; error?: string };

export function VoiceSettings({ draft, changes, version, set, rows }: {
  draft: Record<string, SettingValue>;
  changes: Record<string, unknown>;
  version: string;
  set: (k: string, v: SettingValue) => void;
  rows: (fields: Field[]) => React.ReactNode;
}) {
  const provider = String(draft.tts_provider);
  // The speed is read on the server too, except by the browser voice.
  const serverDirty = SERVER_KEYS.some((k) => k in changes) || (provider !== 'browser' && 'voice_rate' in changes);
  // The saved view, for the Kokoro source line and the set-up; read again after a save.
  const [tts, setTts] = useState<TtsView | null>(null);
  const reload = useCallback(() => loadTts().then(setTts), []);
  useEffect(() => { void reload(); }, [reload, version]);
  const savedProvider = tts?.provider;

  return (
    <>
      {rows([TTS])}
      {provider === 'browser' && rows(TTS_BROWSER)}
      {provider === 'kokoro' && (
        <>
          <KokoroSource tts={savedProvider === 'kokoro' ? tts : null} unsaved={!!tts && savedProvider !== 'kokoro'} onChange={reload} />
          {rows([KOKORO_URL])}
          <VoiceRow f={KOKORO_VOICE} provider="kokoro" value={String(draft.tts_kokoro_voice ?? '')} changed={'tts_kokoro_voice' in changes} onValue={set}
            listStale={'tts_kokoro_url' in changes} version={version}
            hint="The voices the reading source has. A mix such as af_bella(2)+af_sky works too: type it under Other." blank="Automatic: engram’s own voice, else af_heart" />
        </>
      )}
      {provider === 'elevenlabs' && (
        <>
          <div className={s.row}>
            <div className={s.label}><span>ElevenLabs API key</span><small>Typed here once and kept on this computer, outside the vault. Never shown again.</small></div>
            <div className={s.control}><VoiceKey /></div>
          </div>
          <VoiceRow f={ELEVEN_VOICE} provider="elevenlabs" value={String(draft.tts_elevenlabs_voice_id ?? '')} changed={'tts_elevenlabs_voice_id' in changes} onValue={set}
            version={version} hint="The voices on your ElevenLabs account, read on this computer with your key." blank="Pick a voice" />
          {rows(TTS_ELEVEN)}
        </>
      )}
      {rows(TTS_MORE)}
      <div className={s.row}>
        <div className={s.label}><span>Hear it</span><small>A short sample. Kokoro and ElevenLabs read with the saved settings; the browser voice plays as chosen here.</small></div>
        <div className={s.control}>
          {serverDirty
            ? <p className={s.sub}>Save to hear a sample with these settings.</p>
            : <ReadAloud key={version} fresh text="Good morning. Here is how your briefings will sound." label="Play a sample" what="the voice sample"
                override={{ voice_name: String(draft.voice_name ?? ''), rate: Number(draft.voice_rate) || 1 }} />}
        </div>
      </div>
      {rows([VOICE])}
      {String(draft.voice) === 'on' && rows(VOICE_MORE)}
    </>
  );
}

// Which Kokoro reads now, and the built-in Kokoro's one-time set-up: its size before it starts,
// progress while it runs, and why it stopped if it failed.
function KokoroSource({ tts, unsaved, onChange }: { tts: TtsView | null; unsaved: boolean; onChange: () => void }) {
  const src = tts?.kokoro?.source;
  const built = tts?.kokoro?.built_in;
  const setup = useAction<{ started: boolean; built_in: BuiltIn }>('voice/setup', () => onChange());
  // While it sets up, read the progress every second.
  useEffect(() => {
    if (built?.state !== 'setting_up') return;
    const t = setInterval(onChange, 1000);
    return () => clearInterval(t);
  }, [built?.state, onChange]);
  // A set-up that finishes while the page is open says so once.
  const was = useRef(built?.state);
  const [justReady, setJustReady] = useState(false);
  useEffect(() => {
    if (was.current === 'setting_up' && built?.state === 'ready') setJustReady(true);
    was.current = built?.state;
  }, [built?.state]);

  let what: React.ReactNode;
  if (unsaved) what = <p className={s.sub}>Save to see which Kokoro reads.</p>;
  else if (!src) what = <p className={s.sub}>Checking…</p>;
  else if (src.kind === 'engram') what = <p className={s.sub}>Reading with <b>engram</b>’s voices{src.url ? ` (${src.url})` : ''}. The secretary loads no model of its own.</p>;
  else if (src.kind === 'server') what = <p className={s.sub}>Reading with the Kokoro <b>server</b> at {src.url}.</p>;
  else if (src.kind === 'built-in') what = <p className={s.sub}>Reading with the <b>built-in</b> Kokoro{built?.model?.source === 'engram' ? ', using engram’s model files' : ''}. It works offline.</p>;
  else what = <p className={s.sub}>No Kokoro is answering: engram isn’t running and no Kokoro server answers. Until one does, the browser voice reads.</p>;

  const showSetup = !unsaved && built && built.state !== 'ready' && src?.kind !== 'built-in';
  const p = built?.setup;
  const mb = built?.download_mb;
  // What the download holds, so the size is known before anything starts.
  const parts = mb ? [
    `runtime ${mb.runtime} MB`,
    mb.model ? `model ${mb.model} MB` : 'engram’s model files reused',
    ...(mb.encoder ? [`MP3 encoder ${mb.encoder} MB`] : []),
  ].join(', ') : '';
  return (
    <div className={s.row}>
      <div className={s.label}><span>Kokoro source</span><small>Checked about once a minute, so starting or stopping engram switches it.</small></div>
      <div className={s.control}>
        {what}
        {justReady && src?.kind === 'built-in' && <Outcome tone="ok">The built-in Kokoro is set up.</Outcome>}
        {showSetup && built.state === 'setting_up' && <SetupProgress label={p?.label ?? 'Setting up'} loaded={p?.loaded ?? 0} total={p?.total ?? 0} />}
        {showSetup && built.state !== 'setting_up' && mb && (
          <>
            <p className={s.sub}>
              Or run Kokoro here, with no server. It’s a one-time download of about <b>{mb.total} MB</b> ({parts}) into the plugin’s data folder.
              {src?.kind === 'engram' || src?.kind === 'server' ? ' Optional while engram or a server answers.' : ''}
            </p>
            {built.state === 'failed' && <Outcome tone="alert">{built.setup?.error ? `The set-up stopped: ${built.setup.error}` : 'The set-up stopped before it finished.'} Nothing reads with it until it’s set up.</Outcome>}
            {setup.pending
              ? <Confirm text={setup.pending.message} yes={`Download ${mb.total} MB and set up`} onYes={setup.yes} onNo={setup.no} busy={setup.busy} />
              : <RunButton small busy={setup.busy} onClick={() => setup.run({})}>{built.state === 'failed' ? 'Try the set-up again' : 'Set up the built-in Kokoro'}</RunButton>}
            {setup.result && !setup.result.ok && <Outcome tone="alert">{setup.result.message}</Outcome>}
          </>
        )}
      </div>
    </div>
  );
}

const MB = 1024 * 1024;
// The set-up's step and, once the model download reports its size, how far it is. Installing the
// runtime has no byte count, so that step shows the slow dots instead of an invented bar.
function SetupProgress({ label, loaded, total }: { label: string; loaded: number; total: number }) {
  // Before the model's big file reports its size, the total is only a few small files: no bar yet.
  const known = total >= MB;
  const pct = known ? Math.min(1, loaded / total) : 0;
  const amount = known ? `${Math.round(loaded / MB)} of ${Math.round(total / MB)} MB` : '';
  return (
    <div className={v.progress}>
      {/* Only the step is announced; the percentage changes every second. */}
      <p className={v.step}><span role="status">{label}</span>{known ? <span className={v.amount} aria-hidden="true">{Math.round(pct * 100)}% · {amount}</span> : <Busy />}</p>
      {known && (
        <div className={v.track} role="progressbar" aria-label="Set-up progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct * 100)} aria-valuetext={amount}>
          <div className={v.fill} style={{ transform: `scaleX(${Math.max(0.01, pct)})` }} />
        </div>
      )}
    </div>
  );
}

// A voice picked from the provider's list, or typed (Other…) when it isn't listed or the list fails.
function VoiceRow({ f, provider, value, changed, onValue, hint, blank, listStale = false, version }: {
  f: Field; provider: 'kokoro' | 'elevenlabs'; value: string; changed: boolean; onValue: (k: string, v: SettingValue) => void;
  hint: string; blank: string; listStale?: boolean; version: string;
}) {
  const [list, setList] = useState<VoiceList | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState('');
  const [typing, setTyping] = useState(false);
  const typedRef = useRef<HTMLInputElement>(null);
  const wantFocus = useRef(false);
  const load = useCallback(async (refresh = false) => {
    setFailed('');
    setLoading(true);
    try {
      const r = await fetch(`/api/tts/voices?provider=${provider}${refresh ? '&refresh=1' : ''}`, { cache: 'no-store' });
      if (!r.ok) { setList(null); setFailed(`The voice list didn’t load (the dashboard answered ${r.status}). Type a voice ID instead.`); return; }
      setList((await r.json()) as VoiceList);
    } catch { setList(null); setFailed('The voice list didn’t load: the dashboard server stopped answering. Type a voice ID instead.'); }
    finally { setLoading(false); }
  }, [provider]);
  useEffect(() => { void load(); }, [load, version]);

  // The saved value: what `value` is while the row is unchanged (it is the draft once edited).
  const [saved, setSaved] = useState(changed ? '' : value);
  if (!changed && saved !== value) setSaved(value);
  const voices = list?.voices ?? [];
  const { current, listed } = voiceChoices(voices, value, saved);
  // The text field: picked "Other…", a typed ID the list doesn't have, or no list to pick from.
  const typed = !loading && (typing || !listed || voices.length === 0);
  // Picking "Other…" moves focus to the field it opens.
  useEffect(() => { if (typed && wantFocus.current) { wantFocus.current = false; typedRef.current?.focus(); } }, [typed]);
  const id = `f-${f.key}`;
  const picker = voices.length > 0 || loading;
  const note = failed || list?.error || (!loading && !voices.length ? 'No voices are listed. Type a voice ID.' : '');
  return (
    <div className={s.row} data-changed={changed || undefined}>
      <div className={s.label}>
        <label id={`${id}-l`} htmlFor={picker ? `${id}-pick` : id}>{f.label}</label>
        <small id={`${id}-h`}>{hint}{list?.source ? ` Listed from: ${list.source}.` : ''}</small>
      </div>
      <div className={s.control}>
        {picker && (
          <select id={`${id}-pick`} className={s.input} aria-describedby={`${id}-h`} aria-busy={loading || undefined} disabled={loading}
            value={loading ? '' : typed ? '__other' : value}
            onChange={(e) => {
              if (e.target.value === '__other') { wantFocus.current = true; setTyping(true); return; }
              setTyping(false); onValue(f.key, e.target.value);
            }}>
            {loading
              ? <option value="">Loading voices…</option>
              : <>
                  <option value="">{blank}</option>
                  {current && <option value={current}>{current} (not listed right now)</option>}
                  {voices.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
                  <option value="__other">Other (type an ID{provider === 'kokoro' ? ' or a mix' : ''})…</option>
                </>}
          </select>
        )}
        {typed && (
          <input id={id} ref={typedRef} className={s.input} type="text" spellCheck={false} autoComplete="off" aria-describedby={`${id}-h`}
            aria-label={picker ? `${f.label} ID` : undefined} value={value}
            placeholder={provider === 'kokoro' ? 'af_heart, or af_bella(2)+af_sky' : 'A voice ID such as JBFqnCBsd6RMkjVDRZzb'}
            onChange={(e) => onValue(f.key, e.target.value.trim())} />
        )}
        {listStale && <p className={s.sub}>Save to list the new server’s voices.</p>}
        {!listStale && !loading && note && (
          <p className={s.sub}>
            <span role="status">{note}</span>
            {' '}<button type="button" className={s.link} onClick={() => void load(true)}>Try again</button>
          </p>
        )}
      </div>
    </div>
  );
}
