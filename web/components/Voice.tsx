'use client';

// The chat launcher (bottom right) and its panel: talk or type to the secretary (#52).
// The reply comes from the user's own Claude Code through POST /api/chat/message. Calendar
// changes come back as a confirm card; only an explicit Confirm (or a spoken yes) sends the yes.

import { useCallback, useEffect, useRef, useState } from 'react';
import { VoiceOrb, type OrbState } from './VoiceOrb';
import { Speaker, canSpeak, openMicLevel, recognitionCtor, resetChat, sendChat, yesNo, type ChatEvent, type ChatView, type Recognition } from '@/lib/voice';
import { loadTts, warmVoice, LOADING_VOICE, PROVIDER_LABEL, type TtsView } from '@/lib/speech';
import { Busy } from './Action';
import s from './Voice.module.css';

type Line =
  | { id: number; role: 'user' | 'assistant' | 'notice'; text: string; error?: boolean }
  | { id: number; role: 'action'; text: string; ok: boolean }
  | { id: number; role: 'proposal'; pid: string; title: string; detail: string; answer?: 'yes' | 'no' };

type DistOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type NewLine = DistOmit<Line, 'id'>;

const CAPTION: Record<OrbState, string> = { idle: 'Ready', listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking' };

export function Voice() {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<ChatView | null>(null);
  const [viewError, setViewError] = useState<string | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [state, setState] = useState<OrbState>('idle');
  const [status, setStatus] = useState('');
  const [interim, setInterim] = useState('');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [handsfree, setHandsfree] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [supported, setSupported] = useState(true);
  const [tts, setTts] = useState<TtsView | null>(null);
  const [reading, setReading] = useState<number | null>(null);
  // From the press (or a spoken reply's first words) until its first sound plays (#118).
  const [voiceWait, setVoiceWait] = useState(false);

  const session = useRef<string | null>(null);
  const nextId = useRef(1);
  const level = useRef(0);
  const pulse = useRef(0);
  const rec = useRef<Recognition | null>(null);
  const mic = useRef<{ level: () => number; close: () => void } | null>(null);
  const micTimer = useRef<number | null>(null);
  const speaker = useRef<Speaker | null>(null);
  const abort = useRef<AbortController | null>(null);
  const heard = useRef('');
  // The mic opens on its own (hands-free) only after the user has pressed talk once in this tab.
  const userStarted = useRef(false);
  const holdStart = useRef(0);
  const endTimer = useRef<number | null>(null);
  const live = useRef({ handsfree: false, busy: false, pending: null as string | null, state: 'idle' as OrbState, open: false });
  live.current = { handsfree, busy, pending, state, open };
  const scroller = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);

  const voiceOn = view?.voice === 'on';
  const available = !!view?.available;
  const add = useCallback((l: NewLine) => { const id = nextId.current++; setLines((ls) => [...ls, { ...l, id } as Line]); return id; }, []);

  useEffect(() => { setSupported(!!recognitionCtor()); }, []);
  // "Other…" on a conflict in Needs your input (#120): open the chat with it written out, for the
  // user to finish and send.
  useEffect(() => {
    const onAsk = (e: Event) => {
      const text = (e as CustomEvent<{ text?: string }>).detail?.text;
      if (typeof text !== 'string') return;
      setOpen(true);
      setDraft(text.slice(0, 1500));
      requestAnimationFrame(() => { const el = document.querySelector<HTMLInputElement>('[data-chat-input]'); el?.focus(); el?.setSelectionRange(el.value.length, el.value.length); });
    };
    window.addEventListener('secretary:ask', onAsk);
    return () => window.removeEventListener('secretary:ask', onAsk);
  }, []);
  // The voice replies are read with (tts_provider): read when the panel opens.
  // Kokoro is warmed up when the panel opens (#118), so the first spoken reply starts sooner.
  useEffect(() => { if (open) loadTts().then((v) => { setTts(v); warmVoice(v); }); }, [open]);
  // Replies can be heard when the browser can speak, or a server voice (Kokoro, ElevenLabs) is set.
  const canHear = canSpeak() || (!!tts && tts.provider !== 'browser');
  useEffect(() => {
    if (!open || view) return;
    fetch('/api/chat', { cache: 'no-store' }).then(async (r) => {
      const j = await r.json().catch(() => null);
      if (r.ok && j) { setView(j); setHandsfree(!!j.voice_handsfree); } else setViewError(j?.message ?? 'The dashboard could not reach the chat.');
    }).catch(() => setViewError('The dashboard server stopped answering. Start it again with sec ui.'));
  }, [open, view]);
  useEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [lines, interim, status]);

  // ---------- mic ----------
  const stopMicLevel = useCallback(() => {
    if (micTimer.current) cancelAnimationFrame(micTimer.current);
    micTimer.current = null;
    mic.current?.close(); mic.current = null; level.current = 0;
  }, []);
  const startMicLevel = useCallback(async () => {
    if (mic.current) return;
    const m = await openMicLevel();
    if (!m) return;
    mic.current = m;
    const tick = () => { if (!mic.current) return; level.current = mic.current.level(); micTimer.current = requestAnimationFrame(tick); };
    tick();
  }, []);

  const stopListening = useCallback((send: boolean) => {
    const r = rec.current;
    rec.current = null;
    if (endTimer.current) { clearTimeout(endTimer.current); endTimer.current = null; }
    if (r) { r.onend = null; r.onresult = null; r.onerror = null; try { send ? r.stop() : r.abort(); } catch { /* already stopped */ } }
    stopMicLevel();
    const text = heard.current.trim();
    heard.current = '';
    setInterim('');
    if (live.current.state === 'listening') setState('idle');
    if (send && text) fns.current.utterance(text);
  }, [stopMicLevel]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------- talking to the server ----------
  const run = useCallback(async (body: Parameters<typeof sendChat>[0], spoken: boolean) => {
    setBusy(true); setState('thinking'); setStatus('');
    const ctrl = new AbortController(); abort.current = ctrl;
    if (reading !== null) { speaker.current?.cancel(); setReading(null); }
    let sounded = false;
    const say = spoken && voiceOn && canHear
      ? new Speaker({
        voiceName: view?.voice_name ?? '', rate: view?.voice_rate ?? 1, tts,
        onNote: (text, error) => add({ role: 'notice', text, error }),
        onStart: () => {
          sounded = true;
          setVoiceWait(false);
          setState('speaking');
          // Hands-free: keep listening while it talks, so speaking over it stops the reply.
          if (live.current.handsfree && userStarted.current && !rec.current) fns.current.listen(true, true);
        },
        onBoundary: () => { pulse.current = 1; },
        onEnd: () => { speaker.current = null; setVoiceWait(false); setState((st) => (st === 'speaking' ? 'idle' : st)); fns.current.rearm(); },
      })
      : null;
    speaker.current = say;
    let replyId: number | null = null;
    let reply = '';
    const onEvent = (e: ChatEvent) => {
      if (e.type === 'session') session.current = e.session;
      else if (e.type === 'status') setStatus(e.text);
      else if (e.type === 'delta') {
        reply += e.text; setStatus('');
        if (replyId === null) replyId = add({ role: 'assistant', text: reply.trimStart() });
        else { const id = replyId; const text = reply.trimStart(); setLines((ls) => ls.map((l) => (l.id === id ? { ...l, text } : l))); }
        if (say && !sounded) setVoiceWait(true);
        say?.push(e.text);
      } else if (e.type === 'proposal') { setPending(e.id); add({ role: 'proposal', pid: e.id, title: e.title, detail: e.detail }); replyId = null; reply = ''; }
      else if (e.type === 'action') { add({ role: 'action', text: e.text, ok: e.ok }); replyId = null; reply = ''; }
      else if (e.type === 'notice') add({ role: 'notice', text: e.text });
      else if (e.type === 'error') {
        add({ role: 'notice', text: e.message, error: true });
        if (e.error === 'session_gone') session.current = null;
        if (['not_installed', 'not_logged_in', 'outdated'].includes(e.error)) setView((v) => (v ? { ...v, available: false, reason: e.error, message: e.message } : v));
      } else if (e.type === 'done') setPending(e.pending);
    };
    await sendChat(body, onEvent, ctrl.signal);
    abort.current = null;
    setBusy(false); setStatus('');
    if (say) say.finish();
    else { setState((st) => (st === 'thinking' ? 'idle' : st)); fns.current.rearm(); }
  }, [add, view, voiceOn, tts, canHear, reading]); // eslint-disable-line react-hooks/exhaustive-deps

  // Read one reply aloud again (or for the first time, when it was typed). Pressing it again stops.
  const readLine = (id: number, text: string) => {
    speaker.current?.cancel(); speaker.current = null;
    if (reading === id) { setReading(null); setVoiceWait(false); setState('idle'); return; }
    const sp = new Speaker({
      voiceName: view?.voice_name ?? '', rate: view?.voice_rate ?? 1, tts,
      onNote: (t, error) => add({ role: 'notice', text: t, error }),
      onStart: () => { setVoiceWait(false); setState('speaking'); },
      onBoundary: () => { pulse.current = 1; },
      onEnd: () => { if (speaker.current === sp) { speaker.current = null; setVoiceWait(false); } setReading((r) => (r === id ? null : r)); setState((st) => (st === 'speaking' ? 'idle' : st)); },
    });
    speaker.current = sp;
    setReading(id);
    setVoiceWait(true);
    sp.push(text); sp.finish();
  };

  const send = useCallback((text: string, spoken = false) => {
    const t = text.trim();
    if (!t || live.current.busy) return;
    add({ role: 'user', text: t });
    if (live.current.pending) setLines((ls) => ls.map((l) => (l.role === 'proposal' && l.pid === live.current.pending && !l.answer ? { ...l, answer: 'no' } : l)));
    void run({ text: t, ...(session.current ? { session: session.current } : {}) }, spoken);
  }, [add, run]);

  const answer = useCallback((a: 'yes' | 'no', spoken = false) => {
    const pid = live.current.pending;
    if (!pid || !session.current || live.current.busy) return;
    setPending(null);
    setLines((ls) => ls.map((l) => (l.role === 'proposal' && l.pid === pid ? { ...l, answer: a } : l)));
    void run({ session: session.current, confirm: { id: pid, answer: a } }, spoken);
  }, [run]);

  // A finished utterance: a yes/no to a waiting change, or a new message.
  function utterance(text: string) {
    const yn = live.current.pending ? yesNo(text) : null;
    if (yn) { add({ role: 'user', text }); answer(yn, true); } else send(text, true);
  }

  // ---------- listening ----------
  const listen = useCallback((continuous: boolean, duringReply = false) => {
    const Ctor = recognitionCtor();
    if (!Ctor || rec.current || !live.current.open) return;
    // Barge-in: talking over the reply stops it.
    if (!duringReply && speaker.current) { speaker.current.cancel(); speaker.current = null; }
    let skip = 0; // results that were the reply's own voice coming back through the mic
    const r = new Ctor();
    r.lang = navigator.language || 'en-US';
    r.continuous = continuous;
    r.interimResults = true;
    heard.current = '';
    r.onresult = (e) => {
      let fin = ''; let mid = '';
      for (let i = skip; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) fin += res[0].transcript; else mid += res[0].transcript;
      }
      if (speaker.current) {
        // Only words the reply didn't just say count as the user talking over it.
        const said = speaker.current.spoken.toLowerCase();
        const novel = `${fin} ${mid}`.toLowerCase().split(/\s+/).filter((w) => w.length > 1 && !said.includes(w.replace(/[^\p{L}\p{N}']/gu, '')));
        if (novel.length < 2) { if (fin) skip = e.results.length; return; }
        speaker.current.cancel(); speaker.current = null;
        setState('listening');
      }
      heard.current = fin;
      setInterim(`${fin}${mid}`.trim());
      // End of utterance: a short pause after a final result.
      if (endTimer.current) clearTimeout(endTimer.current);
      if (fin.trim() && !mid.trim()) endTimer.current = window.setTimeout(() => stopListening(true), continuous ? 900 : 1400);
    };
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') add({ role: 'notice', text: 'The browser blocked the microphone. Allow it for this page, or type instead.', error: true });
      else if (e.error === 'network') add({ role: 'notice', text: 'Speech recognition could not reach its service. Type instead, or try again.', error: true });
    };
    r.onend = () => { if (rec.current === r) stopListening(true); };
    rec.current = r;
    try { r.start(); } catch { rec.current = null; return; }
    if (!duringReply) setState('listening');
    void startMicLevel();
  }, [add, startMicLevel, stopListening]);

  // Hands-free: listen again once the reply has been said.
  function rearm() {
    if (rec.current) { setState('listening'); return; }
    if (live.current.handsfree && userStarted.current && live.current.open && voiceOn) window.setTimeout(() => { if (!live.current.busy && !rec.current) listen(true); }, 350);
  }

  // Callbacks made in one render call the latest versions of these.
  const fns = useRef({ utterance, rearm, listen });
  fns.current = { utterance, rearm, listen };

  useEffect(() => { if (!open) { stopListening(false); speaker.current?.cancel(); } }, [open, stopListening]);
  useEffect(() => () => { stopListening(false); speaker.current?.cancel(); abort.current?.abort(); }, [stopListening]);

  // Push to talk: hold to talk, or tap to start and tap again to stop.
  const micDown = () => {
    if (rec.current) { holdStart.current = 0; stopListening(true); return; }
    holdStart.current = Date.now();
    userStarted.current = true;
    listen(handsfree);
  };
  const micUp = () => {
    if (holdStart.current && Date.now() - holdStart.current > 450 && !handsfree) stopListening(true);
    holdStart.current = 0;
  };

  // Space talks while the panel has focus (not while typing).
  useEffect(() => {
    if (!open || !voiceOn || !supported) return;
    const el = panel.current;
    if (!el) return;
    const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'BUTTON' || t.isContentEditable);
    const down = (e: KeyboardEvent) => { if (e.code === 'Space' && !e.repeat && !typing(e.target)) { e.preventDefault(); if (!rec.current) { holdStart.current = Date.now(); userStarted.current = true; listen(false); } } };
    const up = (e: KeyboardEvent) => { if (e.code === 'Space' && !typing(e.target)) { e.preventDefault(); if (rec.current) stopListening(true); } };
    el.addEventListener('keydown', down); el.addEventListener('keyup', up);
    return () => { el.removeEventListener('keydown', down); el.removeEventListener('keyup', up); };
  }, [open, voiceOn, supported, listen, stopListening]);

  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); launcher.current?.focus(); } };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [open]);

  const newSession = async () => {
    stopListening(false); speaker.current?.cancel(); abort.current?.abort();
    const old = session.current; session.current = null;
    setLines([]); setPending(null); setState('idle'); setStatus('');
    await resetChat(old);
  };

  const stop = () => { abort.current?.abort(); speaker.current?.cancel(); speaker.current = null; setReading(null); setVoiceWait(false); setState('idle'); };

  const canTalk = voiceOn && supported && available;
  const listening = state === 'listening';
  const notAvailable = view && !view.available;

  return (
    <>
      <button ref={launcher} type="button" className={s.launcher} aria-expanded={open} aria-controls="voice-panel"
        aria-label={open ? 'Close the chat with your secretary' : 'Chat with your secretary'} onClick={() => setOpen((o) => !o)} data-state={state}>
        <VoiceOrb state={state} level={level} pulse={pulse} size={44} count={120} label="" />
      </button>
      {open && (
        <div ref={panel} id="voice-panel" className={s.panel} role="dialog" aria-label="Chat with your secretary" tabIndex={-1}>
          <div className={s.head}>
            <span className={`spark ${s.label}`}>Secretary</span>
            <div className={s.headActions}>
              <button type="button" className="btn" data-small onClick={newSession} disabled={!lines.length && !session.current}>New session</button>
              <button type="button" className={s.close} aria-label="Close" onClick={() => { setOpen(false); launcher.current?.focus(); }}>
                <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M2 2l10 10M12 2L2 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
              </button>
            </div>
          </div>

          <div className={s.stage}>
            <VoiceOrb state={state} level={level} pulse={pulse} size={156} />
            <p className={s.caption} aria-live="polite">
              {status || (voiceWait && state !== 'speaking' ? <>{LOADING_VOICE}<Busy /></> : busy && state === 'thinking' ? 'Thinking' : CAPTION[state])}
            </p>
          </div>

          <div ref={scroller} className={s.transcript} aria-live="polite">
            {!lines.length && !interim && (
              <p className={s.empty}>
                {notAvailable ? null : canTalk ? 'Hold the mic or press Space to talk. Ask what is on today, or tell it about a change of plans.' : 'Ask what is on today, or tell it about a change of plans.'}
              </p>
            )}
            {lines.map((l) => {
              if (l.role === 'proposal') {
                return (
                  <div key={l.id} className={s.confirm} data-answer={l.answer ?? 'open'}>
                    <p className={s.confirmTitle}>{l.title}</p>
                    <p className={s.confirmDetail}>{l.detail}</p>
                    {l.answer ? (
                      <p className={s.confirmDone}>{l.answer === 'yes' ? 'Confirmed' : 'Not made'}</p>
                    ) : (
                      <div className={s.confirmActions}>
                        <button type="button" className="btn" data-small onClick={() => answer('no')} disabled={busy}>Cancel</button>
                        <button type="button" className="btn" data-small data-primary onClick={() => answer('yes')} disabled={busy}>Confirm</button>
                      </div>
                    )}
                    {!l.answer && canTalk && <p className={s.confirmHint}>Or say yes or no.</p>}
                  </div>
                );
              }
              if (l.role === 'action') return <p key={l.id} className={s.outcome} data-ok={l.ok}>{l.text}</p>;
              if (l.role === 'notice') return <p key={l.id} className={s.notice} data-error={l.error ? 'true' : undefined}>{l.text}</p>;
              if (l.role === 'assistant' && canHear && !busy) {
                return (
                  <div key={l.id} className={s.replyRow}>
                    <p className={s.line} data-role={l.role}>{l.text}</p>
                    <button type="button" className={s.readBtn} aria-pressed={reading === l.id} onClick={() => readLine(l.id, l.text)}
                      aria-busy={(reading === l.id && voiceWait) || undefined}
                      aria-label={reading === l.id ? (voiceWait ? `${LOADING_VOICE} Press to stop.` : 'Stop reading') : `Read aloud${tts ? ` with ${PROVIDER_LABEL[tts.provider]}` : ''}`}>
                      {reading === l.id && voiceWait ? <Busy /> : <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                        {reading === l.id
                          ? <rect x="3" y="3" width="8" height="8" rx="1" fill="currentColor" />
                          : <path d="M2 5h2.5L8 2v10L4.5 9H2zM10 4.5a3.5 3.5 0 0 1 0 5" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinecap="round" strokeLinejoin="round" />}
                      </svg>}
                    </button>
                  </div>
                );
              }
              return <p key={l.id} className={s.line} data-role={l.role}>{l.text}</p>;
            })}
            {interim && <p className={s.line} data-role="user" data-interim="true">{interim}</p>}
          </div>

          {notAvailable && <p className={s.unavailable}>{view?.message}</p>}
          {viewError && <p className={s.unavailable}>{viewError}</p>}

          <form className={s.compose} onSubmit={(e) => { e.preventDefault(); if (!busy) { send(draft); setDraft(''); } }}>
            <input data-chat-input className={s.input} value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={view?.limits.max_text ?? 2000}
              placeholder={canTalk ? 'Type, or hold the mic' : 'Type a message'} aria-label="Message" disabled={!available} />
            {canTalk && (
              <button type="button" className={s.mic} data-on={listening} aria-pressed={listening}
                aria-label={listening ? 'Stop listening' : 'Talk (hold, or tap to start and stop)'}
                onPointerDown={(e) => { e.preventDefault(); micDown(); }} onPointerUp={micUp} onPointerLeave={() => { if (holdStart.current) micUp(); }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); micDown(); } }}>
                <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><rect x="6" y="1.5" width="6" height="10" rx="3" fill="currentColor" /><path d="M3.5 8.5a5.5 5.5 0 0 0 11 0M9 14v2.5" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" /></svg>
              </button>
            )}
            {busy
              ? <button type="button" className="btn" data-small onClick={stop}>Stop</button>
              : <button type="submit" className="btn" data-small data-primary disabled={!draft.trim() || !available}>Send</button>}
          </form>

          <div className={s.foot}>
            {canTalk && (
              <label className={s.toggle}>
                <input type="checkbox" checked={handsfree} onChange={(e) => { setHandsfree(e.target.checked); if (!e.target.checked) stopListening(false); }} />
                <span>Hands-free</span>
              </label>
            )}
            <p className={s.privacy}>
              {!voiceOn
                ? <>Voice is off. Turn it on in <a href="/settings#voice">Settings</a> to talk.</>
                : !supported
                  ? 'This browser has no speech recognition, so typing only. Chrome, Edge and Safari have it.'
                  : `Speech is turned into text by your browser: Chrome sends audio to Google’s speech service; Safari uses Apple’s. Nothing is recorded or saved.${tts?.provider === 'elevenlabs' ? ' Replies are read by ElevenLabs, so their text goes to ElevenLabs.' : tts?.provider === 'kokoro' ? ' Replies are read by Kokoro on this computer.' : ''}`}
            </p>
          </div>
        </div>
      )}
    </>
  );
}
