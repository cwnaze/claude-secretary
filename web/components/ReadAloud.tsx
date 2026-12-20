'use client';

// A Read aloud button for text the secretary wrote (the briefing, and a sample on Settings).
// The voice is tts_provider's (lib/speech.ts); a fallback or an error shows as one quiet line.

import { useEffect, useRef, useState } from 'react';
import { loadTts, readAloud, PROVIDER_LABEL, type Reader, type TtsView } from '@/lib/speech';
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
  const [playing, setPlaying] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const reader = useRef<Reader | null>(null);

  useEffect(() => { let on = true; ttsView(fresh).then((v) => { if (on) setView(v); }); return () => { on = false; }; }, [fresh]);
  useEffect(() => () => reader.current?.cancel(), []);

  if (!text.trim()) return null;
  // Runs inside the click, so the Reader can start the sound (lib/speech.ts).
  const start = () => {
    if (!view) return;
    setNote(null);
    setPlaying(true);
    reader.current = readAloud(text, {
      view: override ? { ...view, ...override } : view,
      onEnd: () => { reader.current = null; setPlaying(false); },
      onNote: (t, error) => setNote({ text: t, error }),
    });
  };
  const stop = () => { reader.current?.cancel(); reader.current = null; setPlaying(false); };
  const who = view ? PROVIDER_LABEL[view.provider] : '';

  return (
    <div className={s.wrap}>
      <button type="button" className="btn" data-small aria-pressed={playing} disabled={!view}
        title={view ? `Reads with ${who}` : 'Loading the voice settings'} onClick={playing ? stop : start}>
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          {playing
            ? <rect x="3" y="3" width="8" height="8" rx="1" fill="currentColor" />
            : <path d="M2 5h2.5L8 2v10L4.5 9H2zM10 4.5a3.5 3.5 0 0 1 0 5M11.5 3a5.5 5.5 0 0 1 0 8" stroke="currentColor" strokeWidth="1.3" fill="none" strokeLinecap="round" strokeLinejoin="round" />}
        </svg>
        <span>{playing ? 'Stop' : label}</span>
      </button>
      {view && !view.ready && view.message && !note && <span className={s.note}>{view.message}</span>}
      {note && <span className={s.note} data-error={note.error ? 'true' : undefined} role="status">{note.text}</span>}
    </div>
  );
}
