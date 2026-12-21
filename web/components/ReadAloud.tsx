'use client';

// A Read aloud button for text the secretary wrote (the briefing, and a sample on Settings).
// The voice is tts_provider's (lib/speech.ts); a fallback or an error shows as one quiet line.

import { useEffect, useRef, useState } from 'react';
import { loadTts, readAloud, warmVoice, LOADING_VOICE, PROVIDER_LABEL, type Reader, type TtsProvider, type TtsView } from '@/lib/speech';
import { Busy } from './Action';
import s from './ReadAloud.module.css';

let cached: Promise<TtsView | null> | null = null;
// The settings are read once per page; Settings reads them fresh (it remounts this after a save).
export function ttsView(fresh = false) {
  if (fresh || !cached) cached = loadTts();
  return cached;
}

// `override`: page-side choices to hear before saving (the browser voice and the speed; the server
// reads Kokoro and ElevenLabs with the saved settings).
export function ReadAloud({ text, label = 'Read aloud', fresh = false, override }: { text: string; label?: string; fresh?: boolean; override?: Partial<Pick<TtsView, 'voice_name' | 'rate'>> }) {
  const [view, setView] = useState<TtsView | null>(null);
  // idle → loading (pressed, the first sound not yet started) → playing.
  const [phase, setPhase] = useState<'idle' | 'loading' | 'playing'>('idle');
  const [heard, setHeard] = useState<TtsProvider | null>(null);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const reader = useRef<Reader | null>(null);

  // Kokoro is warmed up as soon as the page with this button opens (#118), so the press starts sooner.
  useEffect(() => { let on = true; ttsView(fresh).then((v) => { warmVoice(v); if (on) setView(v); }); return () => { on = false; }; }, [fresh]);
  useEffect(() => () => reader.current?.cancel(), []);

  if (!text.trim()) return null;
  // Runs inside the click, so the Reader can start the sound (lib/speech.ts).
  const start = () => {
    if (!view) return;
    setNote(null);
    setHeard(null);
    setPhase('loading');
    let started = false;
    let noted = false;
    // `r` is set once readAloud returns; the browser voice can start before that, inside it.
    let r: Reader | null = null;
    r = readAloud(text, {
      view: override ? { ...view, ...override } : view,
      onStart: () => { started = true; setHeard(r?.provider ?? 'browser'); setPhase('playing'); },
      onEnd: () => {
        // A Stop press clears reader.current first: that end needs no line.
        const mine = !r || reader.current === r;
        if (mine) reader.current = null;
        setPhase('idle');
        if (mine && !started && !noted) setNote({ text: 'Nothing played. Check the voice in Settings → Voice.', error: true });
      },
      onNote: (t, error) => { noted = true; setNote({ text: t, error }); },
    });
    reader.current = r;
  };
  const stop = () => { const r = reader.current; reader.current = null; r?.cancel(); setPhase('idle'); };
  const who = view ? PROVIDER_LABEL[view.provider] : '';
  const busy = phase !== 'idle';
  // One quiet line: a fallback or error first, else what is happening now.
  const line = note
    ?? (phase === 'loading' ? { text: LOADING_VOICE } : phase === 'playing' && heard ? { text: `Playing with ${PROVIDER_LABEL[heard]}.` } : null);

  return (
    <div className={s.wrap}>
      <button type="button" className="btn" data-small disabled={!view} aria-busy={phase === 'loading' || undefined}
        title={view ? `Reads with ${who}` : 'Loading the voice settings'} onClick={busy ? stop : start}>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          {busy
            ? <rect x="3" y="3" width="8" height="8" rx="1" fill="currentColor" />
            : <path d="M2 5h2.5L8 2v10L4.5 9H2zM10 4.5a3.5 3.5 0 0 1 0 5M11.5 3a5.5 5.5 0 0 1 0 8" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinecap="round" strokeLinejoin="round" />}
        </svg>
        <span>{busy ? 'Stop' : label}</span>
        {phase === 'loading' && <Busy />}
      </button>
      {view && !view.ready && view.message && !line && <span className={s.note}>{view.message}</span>}
      <span className={s.note} data-error={line?.error ? 'true' : undefined} role="status">{line?.text}</span>
    </div>
  );
}
