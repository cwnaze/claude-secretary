'use client';

// Reading text aloud in the dashboard (1.2.0). tts_provider picks the voice: the browser's own
// (speechSynthesis), or Kokoro / ElevenLabs through POST /api/tts, which answers with an MP3 that is
// decoded and played with Web Audio (no <audio> element or blob: URL, so the page's CSP stays as is).
// When the server says only the browser voice is left (409 "browser": the provider is browser, or
// ElevenLabs and Kokoro both failed), the rest is read with the browser voice instead of going silent.

export type TtsProvider = 'browser' | 'kokoro' | 'elevenlabs';
export type TtsView = {
  provider: TtsProvider;
  rate: number;
  voice_name: string;
  read_briefings: boolean;
  fallback: TtsProvider[];
  ready: boolean;
  message: string;
  elevenlabs_key: 'set' | 'missing' | 'environment';
  kokoro?: {
    url: string; auto?: boolean; voice: string;
    // Which source reads now (#108), and the built-in Kokoro's state with its download size.
    source?: { kind: 'engram' | 'server' | 'built-in' | 'none'; label: string; url?: string };
    built_in?: BuiltIn;
  };
  elevenlabs?: { key: 'set' | 'missing'; key_source: string; voice_id: string; model: string };
  skipping?: { provider: TtsProvider; until: string };
  limits: { max_text: number };
};

export type BuiltIn = {
  state: 'ready' | 'not_set_up' | 'setting_up' | 'failed';
  folder: string;
  model: { source: 'engram' | 'download'; dtype: string } | null;
  engram_model: boolean;
  encoder: 'ffmpeg' | 'lamejs' | 'none';
  download_mb: { runtime: number; model: number; encoder: number; total: number };
  setup?: { step: string; label: string; loaded: number; total: number; error?: string };
};

export const PROVIDER_LABEL: Record<TtsProvider, string> = { browser: 'the browser voice', kokoro: 'Kokoro', elevenlabs: 'ElevenLabs' };

export async function loadTts(): Promise<TtsView | null> {
  try {
    const r = await fetch('/api/tts', { cache: 'no-store' });
    return r.ok ? ((await r.json()) as TtsView) : null;
  } catch { return null; }
}

const canBrowserSpeak = () => typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
const audioCtor = () => (typeof window === 'undefined' ? null : (window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext || null));

// Splits text into pieces to fetch one at a time: whole sentences, at most `max` characters.
export function pieces(text: string, max = 600): string[] {
  const out: string[] = [];
  let cur = '';
  for (const s of text.split(/(?<=[.!?…])\s+|\n{2,}/).map((x) => x.trim()).filter(Boolean)) {
    for (let p = s; p; ) {
      const part = p.length > max ? p.slice(0, Math.max(p.lastIndexOf(' ', max), max / 2)) : p;
      p = p.slice(part.length).trim();
      if (!cur) cur = part;
      else if (cur.length + 1 + part.length <= max) cur += ` ${part}`;
      else { out.push(cur); cur = part; }
    }
  }
  if (cur) out.push(cur);
  return out;
}

type Item = { text: string; audio: Promise<AudioBuffer | 'browser' | null> | null };
export type ReaderOpts = {
  view: TtsView;
  onStart?: () => void;   // the first sound
  onEnd?: () => void;     // everything pushed has been said (after finish()), or cancel()
  onPiece?: () => void;   // each piece starts (the orb pulses)
  onNote?: (text: string, error?: boolean) => void; // a fallback, or why it stopped
};

// A queue of text to say, in order. push() a piece as soon as it is complete (a sentence of a
// streaming reply, a paragraph of a briefing), finish() when there is no more. The next pieces are
// fetched while one plays, so there is no gap between them.
export class Reader {
  private items: Item[] = [];
  private at = 0;
  private playing = false;
  private finished = false;
  private cancelled = false;
  private started = false;
  private ended = false;
  private browser: boolean;
  private noted = new Set<string>();
  private ctx: AudioContext | null = null;
  private source: AudioBufferSourceNode | null = null;
  private aborts = new Set<AbortController>();
  spoken = '';
  // Build a Reader inside the click (or key press) that starts it: browsers only let sound start
  // from a user gesture, and the audio arrives after a fetch, when the gesture is over (#106).
  constructor(private opts: ReaderOpts) {
    this.browser = opts.view.provider === 'browser';
    const Ctx = audioCtor();
    if (!this.browser && Ctx) {
      try { this.ctx = new Ctx(); void this.ctx.resume().catch(() => {}); } catch { this.ctx = null; }
    }
    if (!this.browser && !this.ctx) this.browser = true;
    // The server may answer "browser voice" after the fetch; Safari only speaks later if the page
    // spoke inside the gesture, so say nothing now (an empty utterance) to allow it.
    if (!this.browser && opts.view.fallback.includes('browser') && canBrowserSpeak()) {
      try { window.speechSynthesis.speak(new SpeechSynthesisUtterance('')); } catch { /* fine */ }
    }
  }

  get provider(): TtsProvider { return this.browser ? 'browser' : this.opts.view.provider; }

  push(text: string) {
    const t = text.trim();
    if (this.cancelled || !t) return;
    this.items.push({ text: t, audio: null });
    this.prefetch();
    void this.next();
  }

  finish() {
    if (this.cancelled) return;
    this.finished = true;
    this.maybeEnd();
  }

  cancel() {
    if (this.cancelled) return;
    this.cancelled = true;
    for (const a of this.aborts) a.abort();
    try { this.source?.stop(); } catch { /* not started */ }
    if (canBrowserSpeak()) window.speechSynthesis.cancel();
    void this.ctx?.close().catch(() => {});
    if (!this.ended) { this.ended = true; this.opts.onEnd?.(); }
  }

  private note(text: string, error = false) {
    if (this.noted.has(text)) return;
    this.noted.add(text);
    this.opts.onNote?.(text, error);
  }

  // Fetches up to two pieces ahead of the one playing.
  private prefetch() {
    if (this.browser) return;
    for (let i = this.at; i < Math.min(this.items.length, this.at + 3); i++) {
      if (!this.items[i].audio) this.items[i].audio = this.fetchAudio(this.items[i].text);
    }
  }

  private async fetchAudio(text: string): Promise<AudioBuffer | 'browser' | null> {
    const ctrl = new AbortController();
    this.aborts.add(ctrl);
    try {
      const res = await fetch('/api/tts', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: ctrl.signal });
      if (res.status === 409) {
        const j = await res.json().catch(() => null);
        if (j?.error === 'browser') {
          if (j.fallback_from) this.note(`${cap(PROVIDER_LABEL[j.fallback_from as TtsProvider] ?? j.fallback_from)} didn’t answer, so the browser voice is reading instead. ${j.reason ?? ''}`.trim());
          return 'browser';
        }
        this.note(j?.message ?? 'Reading aloud stopped.', true);
        return null;
      }
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        this.note(j?.message ?? `Reading aloud stopped: the dashboard answered ${res.status}.`, true);
        return null;
      }
      const from = res.headers.get('X-Secretary-TTS-Fallback-From') as TtsProvider | null;
      const spoke = res.headers.get('X-Secretary-TTS-Provider') as TtsProvider | null;
      if (from && spoke) {
        let reason = '';
        try { reason = decodeURIComponent(res.headers.get('X-Secretary-TTS-Reason') ?? ''); } catch { /* none */ }
        this.note(`${cap(PROVIDER_LABEL[from])} didn’t answer, so ${PROVIDER_LABEL[spoke]} is reading instead.${reason ? ` ${reason}` : ''}`);
      }
      const buf = await res.arrayBuffer();
      if (!this.ctx) return 'browser';
      return await this.ctx.decodeAudioData(buf);
    } catch (e) {
      if ((e as Error).name === 'AbortError' || this.cancelled) return null;
      this.note('Reading aloud stopped: the dashboard server stopped answering.', true);
      return null;
    } finally { this.aborts.delete(ctrl); }
  }

  private async next() {
    if (this.playing || this.cancelled) return;
    const item = this.items[this.at];
    if (!item) { this.maybeEnd(); return; }
    this.playing = true;
    let got: AudioBuffer | 'browser' | null = 'browser';
    if (!this.browser) got = await (item.audio ?? (item.audio = this.fetchAudio(item.text)));
    if (this.cancelled) return;
    if (got === null) { this.items.length = this.at; this.finished = true; this.playing = false; this.maybeEnd(); return; }
    if (got === 'browser') this.browser = true; // and every piece after this one
    if (!this.started) { this.started = true; this.opts.onStart?.(); }
    this.opts.onPiece?.();
    this.spoken += ` ${item.text}`;
    await (got === 'browser' ? this.sayBrowser(item.text) : this.play(got));
    this.at += 1;
    this.playing = false;
    this.prefetch();
    void this.next();
  }

  private async play(buf: AudioBuffer): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || this.cancelled) return;
    // A context the browser keeps suspended never plays and never ends: say so instead of hanging.
    if (ctx.state !== 'running') {
      await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
      if ((ctx.state as string) !== 'running' && !this.cancelled) {
        this.note('The browser blocked the sound. Press the button again to hear it.', true);
        this.items.length = this.at + 1;
        this.finished = true;
        return;
      }
    }
    return new Promise((resolve) => {
      if (this.cancelled) return resolve();
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.onended = () => { if (this.source === src) this.source = null; resolve(); };
      this.source = src;
      try { src.start(); } catch { resolve(); }
    });
  }

  private utterance: SpeechSynthesisUtterance | null = null;

  private sayBrowser(text: string): Promise<void> {
    return new Promise((resolve) => {
      if (!canBrowserSpeak() || this.cancelled) return resolve();
      // Chrome can sit paused after an earlier page's speech: wake it before queueing.
      if (window.speechSynthesis.paused) window.speechSynthesis.resume();
      const u = new SpeechSynthesisUtterance(text);
      this.utterance = u; // kept, or Chrome may drop it before onend
      const v = window.speechSynthesis.getVoices().find((x) => x.name === this.opts.view.voice_name || x.voiceURI === this.opts.view.voice_name);
      if (v) u.voice = v;
      u.rate = this.opts.view.rate;
      u.onboundary = () => this.opts.onPiece?.();
      u.onend = () => resolve();
      u.onerror = () => resolve();
      window.speechSynthesis.speak(u);
    });
  }

  private maybeEnd() {
    if (this.ended || !this.finished || this.playing || this.at < this.items.length) return;
    this.ended = true;
    void this.ctx?.close().catch(() => {});
    this.opts.onEnd?.();
  }
}

const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

// Reads a whole text (a briefing): every piece pushed at once, then finish().
export function readAloud(text: string, opts: ReaderOpts): Reader {
  const r = new Reader(opts);
  for (const p of pieces(text)) r.push(p);
  r.finish();
  return r;
}
