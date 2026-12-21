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

// What every speech control says from the press until the first sound plays (#118).
export const LOADING_VOICE = 'Loading voice…';

// Warm-up (#118): when a page that can read aloud opens, the server loads Kokoro's model (the
// built-in one, or engram's or a Kokoro server's, by reading one word there), so the first press
// starts sooner. Only for Kokoro (ElevenLabs is never called without a press: it costs credits),
// at most once every five minutes per page, and nothing waits for it.
export const WARM_EVERY_MS = 5 * 60000;
let lastWarm = 0;
export function warmVoice(view: TtsView | null | undefined, now = Date.now()): boolean {
  if (!view || view.provider !== 'kokoro') return false;
  if (lastWarm && now - lastWarm < WARM_EVERY_MS) return false;
  lastWarm = now;
  if (typeof fetch === 'function') {
    void fetch('/api/tts/warm', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => { lastWarm = 0; });
  }
  return true;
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

// The voice picker in Settings (review on #116): the saved voice stays a choice ("<id> (not listed right now)")
// when the source doesn't list it (engram's voice while engram is down, an ElevenLabs id not on the
// account), so picking another voice doesn't lose it. `listed`: the picker can show `value` itself.
export function voiceChoices(voices: { id: string }[], value: string, saved: string): { current: string; listed: boolean } {
  const has = (x: string) => voices.some((v) => v.id === x);
  const current = saved && !has(saved) ? saved : '';
  return { current, listed: !value || has(value) || (!!current && value === current) };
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
  // Pause (#133): the Web Audio context is suspended (or speechSynthesis paused) and the queue waits.
  private paused = false;
  private resumers: (() => void)[] = [];
  private pieceHold: { pause: () => void; resume: () => void } | null = null;
  spoken = '';
  // Build a Reader inside the click (or key press) that starts it: browsers only let sound start
  // from a user gesture, and the audio arrives after a fetch, when the gesture is over (#106).
  private opts: ReaderOpts; // a plain field (not a parameter property), so Node's type stripping can load this file in tests
  constructor(opts: ReaderOpts) {
    this.opts = opts;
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
  get isPaused(): boolean { return this.paused; }
  get isOver(): boolean { return this.ended; }

  // Holds the sound where it is; resume() carries on from there. Nothing is lost or skipped.
  pause() {
    if (this.paused || this.cancelled || this.ended) return;
    this.paused = true;
    this.pieceHold?.pause();
    if (canBrowserSpeak()) { try { window.speechSynthesis.pause(); } catch { /* fine */ } }
    void this.ctx?.suspend().catch(() => {});
  }

  resume() {
    if (!this.paused || this.cancelled) return;
    this.paused = false;
    if (canBrowserSpeak()) { try { window.speechSynthesis.resume(); } catch { /* fine */ } }
    void this.ctx?.resume().catch(() => {});
    this.pieceHold?.resume();
    const go = this.resumers; this.resumers = [];
    for (const r of go) r();
  }

  // Waits while paused, so the next piece doesn't start (or wake the context) during a pause.
  private untilResumed(): Promise<void> {
    if (!this.paused || this.cancelled) return Promise.resolve();
    return new Promise((r) => { this.resumers.push(r); });
  }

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
    this.paused = false;
    const go = this.resumers; this.resumers = [];
    for (const r of go) r();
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
    await this.untilResumed();
    if (this.cancelled) return;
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
    await this.untilResumed();
    if (this.cancelled) return;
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
      // onended never fires if the browser suspends or interrupts the context mid-piece (WebKit's
      // "interrupted", an output device change), which left the button stuck on Stop (#106). So the
      // piece also ends when the context leaves "running", or half a second after its own length.
      let timer: ReturnType<typeof setTimeout> | null = null;
      let over = false;
      // How much of the piece is left, by the context's own clock (it stops while suspended).
      let startedAt = 0;
      const remainingMs = () => Math.max(0, (buf.duration - (ctx.currentTime - startedAt)) * 1000);
      const done = (stop: boolean) => {
        if (over) return;
        over = true;
        if (timer) clearTimeout(timer);
        if (ctx.onstatechange === leave) ctx.onstatechange = null;
        if (this.pieceHold === hold) this.pieceHold = null;
        if (stop) { try { src.stop(); } catch { /* not started */ } } // so it can't play over the next piece if the context comes back
        if (this.source === src) this.source = null;
        resolve();
      };
      // A context that leaves "running" ends the piece (#106), except a suspend we asked for (pause).
      const leave = () => { if ((ctx.state as string) !== 'running' && !this.paused) done(true); };
      const hold = {
        pause: () => { if (timer) { clearTimeout(timer); timer = null; } },
        resume: () => { if (!over && !timer) timer = setTimeout(() => done(true), remainingMs() + 500); },
      };
      src.onended = () => done(false);
      ctx.onstatechange = leave;
      this.source = src;
      this.pieceHold = hold;
      try { src.start(); startedAt = ctx.currentTime; } catch { done(false); return; }
      timer = setTimeout(() => done(true), buf.duration * 1000 + 500);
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
