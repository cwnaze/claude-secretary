'use client';

// A Read aloud button for text the secretary wrote (the briefing, and a sample on Settings).
// The voice is tts_provider's (lib/speech.ts); a fallback or an error shows as one quiet line.
// The reading belongs to the page session, not the button (#133): it goes on when you move to
// another page, and NowReading (next to the chat launcher) pauses or stops it from anywhere.

import { useEffect, useRef, useState } from 'react';
import { loadTts, readAloud, warmVoice, LOADING_VOICE, PROVIDER_LABEL, type Reader, type TtsProvider, type TtsView } from '@/lib/speech';
import { isCurrentReading, readingEnded, readingStarted, startReading, stopReading, textKey, useNowReading } from '@/lib/now-reading';
import { Busy } from './Action';
import s from './ReadAloud.module.css';

let cached: Promise<TtsView | null> | null = null;
// The settings are read once per page; Settings reads them fresh (it remounts this after a save).
export function ttsView(fresh = false) {
  if (fresh || !cached) cached = loadTts();
  return cached;
}

// Can this page make sound before the user has touched it? A just-made AudioContext that runs
// says yes (an app window that allows it); a suspended one says the first click must start it.
function soundAllowed(): boolean {
  const nav = navigator as Navigator & { userActivation?: { hasBeenActive: boolean } };
  if (nav.userActivation?.hasBeenActive) return true;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return false;
  try { const c = new Ctx(); const ok = c.state === 'running'; void c.close().catch(() => {}); return ok; } catch { return false; }
}

// `override`: page-side choices to hear before saving (the browser voice and the speed; the server
// reads Kokoro and ElevenLabs with the saved settings).
// `auto` (#122): start by itself once the voice is ready, or on the first click or key on the page
// when the browser holds sound back until then; `onAuto` runs once it has started or been skipped.
// `what`: how the control next to the chat launcher names this reading ("the briefing").
export function ReadAloud({ text, label = 'Read aloud', what = 'this', fresh = false, override, auto = false, onAuto }: { text: string; label?: string; what?: string; fresh?: boolean; override?: Partial<Pick<TtsView, 'voice_name' | 'rate'>>; auto?: boolean; onAuto?: () => void }) {
  const [view, setView] = useState<TtsView | null>(null);
  const [heard, setHeard] = useState<TtsProvider | null>(null);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const reader = useRef<Reader | null>(null);
  // This button's reading, if it is the one going on: also after leaving the page and coming back.
  const key = textKey(text);
  const now = useNowReading();
  const mine = now?.key === key ? now : null;
  // idle → loading (pressed, the first sound not yet started) → playing.
  const phase: 'idle' | 'loading' | 'playing' = !mine ? 'idle' : mine.started ? 'playing' : 'loading';

  // Kokoro is warmed up as soon as the page with this button opens (#118), so the press starts sooner.
  useEffect(() => { let on = true; ttsView(fresh).then((v) => { warmVoice(v); if (on) setView(v); }); return () => { on = false; }; }, [fresh]);
  // Leaving the page doesn't stop the reading (#133); only Stop, here or next to the launcher, does.

  if (!text.trim()) return null;
  // Runs inside the click, so the Reader can start the sound (lib/speech.ts).
  const start = () => {
    if (!view) return;
    setNote(null);
    setHeard(null);
    let started = false;
    let noted = false;
    // `r` is set once readAloud returns; the browser voice can start before that, inside it.
    let r: Reader | null = null;
    const early: (() => void)[] = [];
    r = readAloud(text, {
      view: override ? { ...view, ...override } : view,
      onStart: () => { started = true; setHeard(r?.provider ?? 'browser'); if (r) readingStarted(r); else early.push(() => r && readingStarted(r)); },
      onEnd: () => {
        // A Stop press (here or next to the launcher), or another reading, ends it on purpose: no line.
        const stopped = !!r && !isCurrentReading(r);
        if (r) readingEnded(r);
        if (reader.current === r) reader.current = null;
        if (!stopped && !started && !noted) setNote({ text: 'Nothing played. Check the voice in Settings → Voice.', error: true });
      },
      onNote: (t, error) => { noted = true; setNote({ text: t, error }); },
    });
    reader.current = r;
    startReading(r, key, what);
    for (const f of early) f();
    // It can end inside readAloud (nothing to play), before it was registered: don't leave the pill up.
    if (r.isOver) readingEnded(r);
  };
  const stop = () => { reader.current = null; stopReading(); };
  // Latest start/onAuto for the auto effect below, without re-running it on every render.
  const startRef = useRef(start); startRef.current = start;
  const autoDone = useRef(onAuto); autoDone.current = onAuto;
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!auto || !view || !view.ready || !text.trim()) return;
    let off = false;
    const go = () => { if (off) return; off = true; cleanup(); setWaiting(false); startRef.current(); autoDone.current?.(); };
    const onFirst = (e: Event) => {
      const t = e.target as Element | null;
      if (t?.closest?.('[data-skip-auto]')) return;
      // Keys: only Enter or Space, and not while typing (Tab to "Not now", the chat box).
      if (e.type === 'keydown') {
        const k = (e as KeyboardEvent).key;
        if ((k !== 'Enter' && k !== ' ') || t?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      } else if (t?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
      // A press on the Read aloud button itself: the button starts it, once.
      if (t?.closest?.('[data-read-aloud]')) { off = true; cleanup(); setWaiting(false); autoDone.current?.(); return; }
      go();
    };
    const cleanup = () => { window.removeEventListener('pointerdown', onFirst, true); window.removeEventListener('keydown', onFirst, true); };
    if (soundAllowed()) { go(); return () => { off = true; }; }
    setWaiting(true);
    window.addEventListener('pointerdown', onFirst, true);
    window.addEventListener('keydown', onFirst, true);
    return () => { off = true; cleanup(); };
  }, [auto, view, text]);
  const skip = () => { setWaiting(false); autoDone.current?.(); };
  const who = view ? PROVIDER_LABEL[view.provider] : '';
  const busy = phase !== 'idle';
  const paused = !!mine?.paused;
  // One quiet line: a fallback or error first, else what is happening now.
  const line = note
    ?? (phase === 'loading' ? { text: LOADING_VOICE } : phase === 'playing' && paused ? { text: 'Paused.' } : phase === 'playing' && heard ? { text: `Playing with ${PROVIDER_LABEL[heard]}.` } : phase === 'playing' ? { text: 'Playing.' } : null);

  return (
    <div className={s.wrap} data-read-aloud>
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
      {waiting && phase === 'idle' && auto && (
        <span className={s.note}>A new briefing: it plays when you click anywhere on the page. <button type="button" className="textlink" data-quiet data-skip-auto onClick={skip}>Not now</button></span>
      )}
      <span className={s.note} data-error={line?.error ? 'true' : undefined} role="status">{line?.text}</span>
    </div>
  );
}
