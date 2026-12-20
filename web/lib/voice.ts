'use client';

import { Reader, type TtsView } from './speech';

// Chat and voice with the secretary (#52). The reply streams from POST /api/chat/message as one
// JSON object per line; speech in is the browser's own (SpeechRecognition), speech out is the
// tts_provider voice (lib/speech.ts: the browser's, or Kokoro / ElevenLabs through /api/tts).
// Nothing here records or stores audio, and the transcript lives only in the page's memory.

export type ChatEvent =
  | { type: 'session'; session: string }
  | { type: 'delta'; text: string }
  | { type: 'status'; text: string }
  | { type: 'notice'; text: string }
  | { type: 'proposal'; id: string; title: string; detail: string; action: string }
  | { type: 'action'; ok: boolean; text: string; cancelled?: boolean; draft?: boolean }
  | { type: 'done'; text: string; pending: string | null }
  | { type: 'error'; error: string; message: string };

export type ChatView = {
  available: boolean;
  reason?: string;
  message?: string;
  voice: 'on' | 'off';
  voice_name: string;
  voice_rate: number;
  voice_handsfree: boolean;
  calendar: { backend: string; permission: 'off' | 'ask' | 'auto' };
  limits: { max_text: number };
};

export type ChatBody = { text: string; session?: string } | { confirm: { id: string; answer: 'yes' | 'no' }; session: string };

export async function sendChat(body: ChatBody, onEvent: (e: ChatEvent) => void, signal?: AbortSignal): Promise<void> {
  let res: Response;
  try {
    res = await fetch('/api/chat/message', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  } catch (e) {
    if ((e as Error).name !== 'AbortError') onEvent({ type: 'error', error: 'offline', message: 'The dashboard server stopped answering. Start it again with sec ui.' });
    return;
  }
  if (!res.ok || !res.body) {
    const j = await res.json().catch(() => null);
    onEvent({ type: 'error', error: j?.error ?? 'failed', message: j?.message ?? `The dashboard server answered ${res.status}.` });
    return;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        try { onEvent(JSON.parse(line) as ChatEvent); } catch { /* skip a broken line */ }
      }
    }
  } catch (e) {
    if ((e as Error).name !== 'AbortError') onEvent({ type: 'error', error: 'offline', message: 'The reply was cut off.' });
  }
}

export async function resetChat(session: string | null): Promise<void> {
  try {
    await fetch('/api/chat/reset', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(session ? { session } : {}) });
  } catch { /* the server forgets it on idle anyway */ }
}

// ---------- speech recognition ----------

export interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onspeechstart: (() => void) | null;
}
type RecognitionCtor = new () => Recognition;

export function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export const canSpeak = () => typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';

// A spoken answer to a waiting proposal. Short phrases only, so "no, make it four" is a new message.
const YES = /^(yes|yeah|yep|yup|sure|confirm|confirmed|do it|go ahead|ok|okay|please do|correct|that's right|yes please)$/;
const NO = /^(no|nope|cancel|don't|do not|stop|never mind|nevermind|nah|no thanks|cancel it|don't do it)$/;
export function yesNo(text: string): 'yes' | 'no' | null {
  const s = text.trim().toLowerCase().replace(/[.!?,]/g, '').replace(/\s+/g, ' ');
  if (YES.test(s)) return 'yes';
  if (NO.test(s)) return 'no';
  return null;
}

// ---------- speech out ----------

export function voices(): SpeechSynthesisVoice[] {
  if (!canSpeak()) return [];
  return window.speechSynthesis.getVoices();
}

// Speaks a streaming reply sentence by sentence, so it starts talking before the reply is done.
// The voice is tts_provider's (lib/speech.ts): the browser's own, or Kokoro / ElevenLabs through
// /api/tts with the same fallback as everywhere else. Without a TtsView it uses the browser voice.
export class Speaker {
  private buf = '';
  private cancelled = false;
  private reader: Reader;
  constructor(opts: { voiceName: string; rate: number; tts?: TtsView | null; onStart: () => void; onEnd: () => void; onBoundary: () => void; onNote?: (text: string, error?: boolean) => void }) {
    const view: TtsView = opts.tts
      ? { ...opts.tts, voice_name: opts.voiceName, rate: opts.rate }
      : { provider: 'browser', rate: opts.rate, voice_name: opts.voiceName, read_briefings: false, fallback: ['browser'], ready: true, message: '', elevenlabs_key: 'missing', limits: { max_text: 4000 } };
    this.reader = new Reader({ view, onStart: opts.onStart, onEnd: opts.onEnd, onPiece: opts.onBoundary, onNote: opts.onNote });
  }

  // What has been handed to the voice so far (the hands-free echo check compares the mic with it).
  get spoken() { return this.reader.spoken; }

  push(text: string) {
    if (this.cancelled) return;
    this.buf += text;
    // Speak each complete sentence; keep the rest for the next chunk.
    const m = this.buf.match(/^([\s\S]*?[.!?…])(\s+)([\s\S]*)$/);
    if (m && m[1].trim().length > 1) { this.reader.push(m[1]); this.buf = m[3]; this.push(''); }
  }

  finish() {
    if (this.cancelled) return;
    if (this.buf.trim()) this.reader.push(this.buf);
    this.buf = '';
    this.reader.finish();
  }

  cancel() {
    this.cancelled = true;
    this.buf = '';
    this.reader.cancel();
  }
}

// ---------- mic level, for the orb ----------

// The mic's loudness (0..1), read from an AnalyserNode. Audio is never recorded or sent anywhere
// by this; the stream stops as soon as listening stops.
export async function openMicLevel(): Promise<{ level: () => number; close: () => void } | null> {
  try {
    if (!navigator.mediaDevices?.getUserMedia) return null;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    const data = new Uint8Array(an.fftSize);
    let smooth = 0;
    return {
      level() {
        an.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
        const rms = Math.min(1, Math.sqrt(sum / data.length) * 4);
        smooth = smooth * 0.7 + rms * 0.3;
        return smooth;
      },
      close() { stream.getTracks().forEach((t) => t.stop()); ctx.close().catch(() => {}); },
    };
  } catch {
    return null;
  }
}
