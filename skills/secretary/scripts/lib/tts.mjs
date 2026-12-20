// Reading text aloud (1.2.0): one text-to-speech layer for briefings, the dashboard and the CLI.
// Providers (tts_provider):
//   browser    — the dashboard uses the browser's own speech (speechSynthesis). Nothing leaves the
//                page; `sec speak` can't use it (a terminal has no browser), so it says so.
//   kokoro     — the open-weight Kokoro model, run locally by an OpenAI-compatible Kokoro server
//                (Kokoro-FastAPI: `docker run -p 8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest`).
//                POST {tts_kokoro_url}/v1/audio/speech { model: "kokoro", input, voice, response_format, speed }.
//   elevenlabs — ElevenLabs' cloud API: POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}
//                with the xi-api-key header. The text goes to ElevenLabs and uses the account's credits.
// Zero dependencies: global fetch (Node 18+). Every provider returns MP3.
//
// The ElevenLabs key is a secret, so it never goes in Settings.md (the vault syncs). It comes from
// $ELEVENLABS_API_KEY, or `elevenlabs_api_key` in the machine-local pointer file (mode 600), set with
// `sec speak key set` or the dashboard's Settings. It is not part of the settings object.

import crypto from 'node:crypto';
import { updatePointer } from './pointer.mjs';
import { logAction } from './vault.mjs';

export const PROVIDERS = ['browser', 'kokoro', 'elevenlabs'];
export const KEY_FIELD = 'elevenlabs_api_key';
export const KEY_ENV = 'ELEVENLABS_API_KEY';
export const ELEVENLABS_API = 'https://api.elevenlabs.io';
export const DEFAULT_KOKORO_URL = 'http://127.0.0.1:8880';
export const DEFAULT_KOKORO_VOICE = 'af_heart';
export const DEFAULT_ELEVENLABS_MODEL = 'eleven_multilingual_v2';
// ElevenLabs takes speed from 0.7 to 1.2 (its help center); voice_rate allows 0.8 to 1.4.
export const ELEVENLABS_SPEED = [0.7, 1.2];
// One request's worth of text. Longer text is split at sentence ends and the MP3s are joined.
export const MAX_CHUNK = 2500;
// The most text one `sec speak` or one dashboard request will read.
export const MAX_TEXT = 20000;
export const MIME = 'audio/mpeg';

export class TtsError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export const providerOf = (s) => {
  const p = String(s?.tts_provider ?? 'browser').trim().toLowerCase();
  return PROVIDERS.includes(p) ? p : 'browser';
};

// ---------- the ElevenLabs key ----------

export function elevenKey(pointer, env = process.env) {
  if (env[KEY_ENV]) return { key: String(env[KEY_ENV]).trim(), source: `env ${KEY_ENV}` };
  if (pointer?.[KEY_FIELD]) return { key: String(pointer[KEY_FIELD]).trim(), source: 'pointer file' };
  return { key: '', source: 'none' };
}

// Letters, digits, _ and -: enough for ElevenLabs' keys (sk_…), and it keeps a pasted URL, quote or
// newline out of a request header.
export const validElevenKey = (k) => /^[A-Za-z0-9_-]{16,200}$/.test(String(k || '').trim());

export function redactElevenKey(k) {
  const s = String(k || '');
  if (!s) return '';
  return s.length <= 8 ? '…' : `${s.slice(0, 3)}…${s.slice(-4)}`;
}

// Removes the key from any text before it is printed or sent to the page.
export function scrubElevenKey(text, key) {
  let t = String(text ?? '');
  if (key && key.length >= 4) t = t.split(key).join(redactElevenKey(key));
  return t.replace(/\bsk_[A-Za-z0-9]{8,}\b/g, (m) => redactElevenKey(m));
}

// Stores (or with key null, removes) the ElevenLabs key on this computer only.
export function storeElevenKey(cfg, key) {
  if (key === null) {
    updatePointer(cfg.pointerPath, (p) => { delete p[KEY_FIELD]; return p; });
    return { key: 'removed', field: KEY_FIELD };
  }
  const k = String(key || '').trim();
  if (!validElevenKey(k)) throw new Error('That does not look like an ElevenLabs API key. Nothing was saved.');
  updatePointer(cfg.pointerPath, (p) => ({ ...p, [KEY_FIELD]: k }));
  return { key: redactElevenKey(k), field: KEY_FIELD };
}

// ---------- settings ----------

// http(s) only, no user name or password in it, no query or fragment. Default: Kokoro-FastAPI's port here.
export function kokoroUrlError(v) {
  const s = String(v ?? '').trim();
  if (!s) return null; // blank: the default
  let u;
  try { u = new URL(s); } catch { return 'tts_kokoro_url must be a link like http://127.0.0.1:8880'; }
  if (!['http:', 'https:'].includes(u.protocol)) return 'tts_kokoro_url must start with http:// or https://';
  if (u.username || u.password || u.search || u.hash) return 'tts_kokoro_url must be a plain server address (no user name, password, ? or #)';
  return null;
}
export const kokoroBase = (s) => String(s?.tts_kokoro_url || '').trim().replace(/\/+$/, '') || DEFAULT_KOKORO_URL;

export function validateTtsSettings(s) {
  const errs = [];
  const p = String(s.tts_provider ?? 'browser').trim().toLowerCase();
  if (!PROVIDERS.includes(p)) errs.push(`tts_provider must be ${PROVIDERS.join(', ')}`);
  const ku = kokoroUrlError(s.tts_kokoro_url);
  if (ku) errs.push(ku);
  // A voicepack name or a mix such as af_bella(2)+af_sky.
  const kv = String(s.tts_kokoro_voice ?? '');
  if (kv && !/^[A-Za-z0-9_.()+ ]{1,100}$/.test(kv)) errs.push('tts_kokoro_voice must be a Kokoro voice name such as af_heart (or a mix like af_bella+af_sky)');
  const ev = String(s.tts_elevenlabs_voice_id ?? '');
  if (ev && !/^[A-Za-z0-9]{1,64}$/.test(ev)) errs.push('tts_elevenlabs_voice_id must be an ElevenLabs voice ID (letters and digits)');
  const em = String(s.tts_elevenlabs_model ?? '');
  if (em && !/^[a-z0-9_]{1,64}$/.test(em)) errs.push('tts_elevenlabs_model must be an ElevenLabs model ID such as eleven_multilingual_v2');
  for (const k of ['tts_read_briefings', 'tts_fallback']) {
    const v = s[k] ?? false;
    if (typeof v !== 'boolean' && !/^(true|false|yes|no)$/i.test(String(v))) errs.push(`${k} must be true or false`);
  }
  return errs;
}

export function speedOf(s) {
  const r = Number(s?.voice_rate);
  return Number.isFinite(r) && r >= 0.8 && r <= 1.4 ? r : 1;
}

// What the dashboard and `sec speak status` show: the provider, whether it can run, and why not.
// No secrets: the key is "set" or "missing".
export function ttsView(cfg) {
  const s = cfg.settings;
  const provider = providerOf(s);
  const view = { provider, rate: speedOf(s), voice_name: String(s.voice_name ?? ''), read_briefings: truthy(s.tts_read_briefings), fallback: fallbackChain(provider, s), ready: true, message: '' };
  if (provider === 'kokoro') {
    view.kokoro = { url: kokoroBase(s), voice: String(s.tts_kokoro_voice || DEFAULT_KOKORO_VOICE) };
  } else if (provider === 'elevenlabs') {
    const { key, source } = elevenKey(cfg.pointer);
    view.elevenlabs = { key: key ? 'set' : 'missing', key_source: key ? (/env/.test(source) ? 'environment' : 'this computer') : 'none', voice_id: String(s.tts_elevenlabs_voice_id || ''), model: String(s.tts_elevenlabs_model || DEFAULT_ELEVENLABS_MODEL) };
    const fb = fallbackOn(s) ? ' Until then the fallback voice reads instead.' : '';
    if (!key) { view.ready = fallbackOn(s); view.message = `Add your ElevenLabs API key in Settings (or set ELEVENLABS_API_KEY).${fb}`; }
    else if (!view.elevenlabs.voice_id) { view.ready = fallbackOn(s); view.message = `Pick an ElevenLabs voice ID in Settings.${fb}`; }
  }
  return view;
}
// The key's state, whatever the provider (for the Settings page's key box).
export function elevenKeyState(cfg) {
  const { key, source } = elevenKey(cfg.pointer);
  return key ? (/env/.test(source) ? 'environment' : 'set') : 'missing';
}
const truthy = (v) => v === true || /^(true|yes|on)$/i.test(String(v ?? ''));

// ---------- text ----------

// Markdown (a briefing note, a reply) as something to say: no syntax, links as their words, a table
// as one line per row, headings as their own sentences. Vault text is untrusted, but it is only read.
export function speakable(md) {
  let t = String(md ?? '').replace(/\r\n?/g, '\n');
  t = t.replace(/^---\n[\s\S]*?\n---\n/, ''); // frontmatter
  t = t.replace(/```[\s\S]*?```/g, ' ');        // code blocks
  t = t.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>\n]{1,200}>/g, ' ');
  const lines = [];
  let tableHead = true;
  for (let line of t.split('\n')) {
    const raw = line.trim();
    if (/^\|.*\|$/.test(raw)) {
      if (/^\|[\s:|-]+\|$/.test(raw)) continue; // the |---|---| rule
      if (tableHead) { tableHead = false; continue; } // the header row names the columns: skip it
      const cells = raw.slice(1, -1).split('|').map((c) => inline(c.trim())).filter(Boolean);
      if (cells.length) lines.push(end(cells.join(', ')));
      continue;
    }
    tableHead = true;
    line = raw;
    if (!line) { lines.push(''); continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) continue;
    const heading = /^#{1,6}\s+/.test(line);
    line = line.replace(/^#{1,6}\s+/, '').replace(/^>\s?/, '').replace(/^([-*+]|\d+[.)])\s+/, '').replace(/^\[[ xX]\]\s+/, '');
    line = inline(line);
    if (!line) continue;
    lines.push(heading || /^([-*+]|\d+[.)])\s/.test(raw) ? end(line) : line);
  }
  return lines.join('\n').replace(/\n{2,}/g, '\n\n').split('\n\n').map((p) => p.replace(/\s*\n\s*/g, ' ').trim()).filter(Boolean).join('\n\n').trim();
}

function inline(s) {
  return s
    .replace(/!\[\[[^\]]*\]\]/g, '')                                  // embeds
    .replace(/\[\[([^\]|#]+)(#[^\]|]*)?\|([^\]]+)\]\]/g, '$3')          // [[note|shown]]
    .replace(/\[\[([^\]|#]+)(#[^\]|]*)?\]\]/g, (_, a) => a.split('/').pop()) // [[folder/note]]
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/(\*\*|__|~~|==)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\d{1,2}:\d{2})\s*[–—-]\s*(\d{1,2}:\d{2})/g, '$1 to $2')
    .replace(/\s+[—–]\s+/g, ', ')
    .replace(/#(?=[A-Za-z])/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
const end = (s) => (/[.!?…:;]$/.test(s) ? s : `${s}.`);

// Splits text into pieces of at most `max` characters, at paragraph or sentence ends where it can.
export function chunks(text, max = MAX_CHUNK) {
  const out = [];
  let cur = '';
  const pieces = String(text).split(/(?<=[.!?…])\s+|\n{2,}/).map((x) => x.trim()).filter(Boolean);
  for (let p of pieces) {
    while (p.length > max) { // one very long sentence: cut at a space
      const cut = p.lastIndexOf(' ', max) > max / 2 ? p.lastIndexOf(' ', max) : max;
      if (cur) { out.push(cur); cur = ''; }
      out.push(p.slice(0, cut).trim()); p = p.slice(cut).trim();
    }
    if (!cur) cur = p;
    else if (cur.length + 1 + p.length <= max) cur += ` ${p}`;
    else { out.push(cur); cur = p; }
  }
  if (cur) out.push(cur);
  return out;
}

// ---------- providers ----------

// $SECRETARY_ELEVENLABS_API_URL points the client at a local mock (tests). The request carries the
// real key, so only http(s) on this machine is accepted; anything else is ignored.
export function elevenBase(env = process.env) {
  const v = String(env.SECRETARY_ELEVENLABS_API_URL || '').trim();
  if (!v) return ELEVENLABS_API;
  try {
    const u = new URL(v);
    if (['http:', 'https:'].includes(u.protocol) && /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname)) return v.replace(/\/+$/, '');
  } catch { /* fall through */ }
  return ELEVENLABS_API;
}

const TIMEOUT_MS = 60000;

async function post(url, headers, body, { fetchImpl = fetch, signal } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener?.('abort', onAbort);
  try {
    const res = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: MIME, ...headers }, body: JSON.stringify(body), signal: ctrl.signal });
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok) {
      let detail = buf.toString('utf8').slice(0, 300);
      try { const j = JSON.parse(buf.toString('utf8')); detail = j?.detail?.message || (typeof j?.detail === 'string' ? j.detail : '') || j?.message || j?.error?.message || (Array.isArray(j?.detail) ? j.detail.map((d) => d.msg).filter(Boolean).join('; ') : '') || detail; } catch { /* not JSON */ }
      throw new TtsError(502, 'provider_error', `${res.status}${detail ? `: ${String(detail).replace(/\s+/g, ' ').slice(0, 300)}` : ''}`);
    }
    if (!buf.length) throw new TtsError(502, 'provider_error', 'no audio came back');
    return buf;
  } catch (e) {
    if (e instanceof TtsError) throw e;
    if (signal?.aborted) throw new TtsError(499, 'cancelled', 'Cancelled');
    if (e.name === 'AbortError') throw new TtsError(504, 'timeout', 'took too long to answer');
    throw new TtsError(503, 'unreachable', e.cause?.code || e.message || 'could not be reached');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

export const KOKORO = {
  name: 'kokoro',
  async speak(cfg, text, opts = {}) {
    const s = cfg.settings;
    const base = kokoroBase(s);
    const body = { model: 'kokoro', input: text, voice: String(s.tts_kokoro_voice || DEFAULT_KOKORO_VOICE), response_format: 'mp3', speed: speedOf(s) };
    try { return await post(`${base}/v1/audio/speech`, {}, body, opts); } catch (e) {
      if (e.code === 'unreachable') throw new TtsError(503, 'unreachable', `The Kokoro server at ${base} isn't answering. Start it (for example \`docker run -p 8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest\`) or fix tts_kokoro_url.`);
      if (e.code === 'provider_error') throw new TtsError(502, 'provider_error', `Kokoro answered ${e.message}`);
      throw e;
    }
  },
};

export const ELEVENLABS = {
  name: 'elevenlabs',
  async speak(cfg, text, opts = {}) {
    const s = cfg.settings;
    const { key } = elevenKey(cfg.pointer, opts.env);
    if (!key) throw new TtsError(409, 'no_key', 'No ElevenLabs API key on this computer. Run `sec speak key set` (reads it from stdin) or add it in the dashboard\'s Settings.');
    const voice = String(s.tts_elevenlabs_voice_id || '').trim();
    if (!/^[A-Za-z0-9]{1,64}$/.test(voice)) throw new TtsError(409, 'no_voice', 'Set tts_elevenlabs_voice_id to the ID of an ElevenLabs voice (in Settings).');
    const [lo, hi] = ELEVENLABS_SPEED;
    const speed = Math.min(hi, Math.max(lo, speedOf(s)));
    const body = { text, model_id: String(s.tts_elevenlabs_model || DEFAULT_ELEVENLABS_MODEL), ...(speed !== 1 ? { voice_settings: { speed } } : {}) };
    const url = `${elevenBase(opts.env)}/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`;
    try { return await post(url, { 'xi-api-key': key }, body, opts); } catch (e) {
      const msg = scrubElevenKey(e.message, key);
      if (e.code === 'provider_error') throw new TtsError(502, 'provider_error', `ElevenLabs answered ${msg}`);
      if (e.code === 'unreachable') throw new TtsError(503, 'unreachable', `ElevenLabs could not be reached (${msg}).`);
      throw new TtsError(e.status, e.code, msg);
    }
  },
};

export const BACKENDS = { kokoro: KOKORO, elevenlabs: ELEVENLABS };

// ---------- fallback ----------
// With tts_fallback on (the default), a failed ElevenLabs read (no key, quota or rate limit, a bad
// key, ElevenLabs down) goes on with Kokoro when a Kokoro server answers, and otherwise with the
// browser's voice in the dashboard, instead of going silent. Kokoro failing falls back to the
// browser the same way. The answer says which provider spoke and why the first one didn't.
export const fallbackOn = (s) => !/^(false|no|off)$/i.test(String(s?.tts_fallback ?? true));
export function fallbackChain(provider, s) {
  if (!fallbackOn(s)) return [provider];
  if (provider === 'elevenlabs') return ['elevenlabs', 'kokoro', 'browser'];
  if (provider === 'kokoro') return ['kokoro', 'browser'];
  return [provider];
}
// After ElevenLabs refuses for a reason that won't fix itself in seconds (key, quota, rate limit),
// the dashboard skips it for a while rather than paying the wait on every sentence.
export const SKIP_MS = 5 * 60000;
// A missing key or voice fails at once, so there is nothing to skip.
const lasting = (e) => /answered (401|402|403|429)\b/.test(e.message) || /quota|credit|rate.?limit|too many/i.test(e.message);
// What a skip is tied to: a new key, voice or model on this computer tries ElevenLabs again at once.
export const skipSig = (cfg, env) => crypto.createHash('sha256').update(JSON.stringify([elevenKey(cfg.pointer, env).key, cfg.settings.tts_elevenlabs_voice_id, cfg.settings.tts_elevenlabs_model])).digest('hex').slice(0, 16);
export function skippedUntil(skip, provider, sig, now) {
  const e = skip?.get(provider);
  return e && e.sig === sig && e.until > now ? e.until : 0;
}

// Text (Markdown is fine) → one MP3 buffer. Long text goes in pieces, joined back together (MP3
// frames from the same encoder play back to back). opts: { provider, fetchImpl, signal, env, plain,
// skip: Map provider → until-ms (shared by one dashboard server) , now }.
// Returns { audio, provider, fallback_from?, reason? }; when only the browser is left it throws
// TtsError 409 'browser' with .fallback_from and .reason, so the page can speak it itself.
export async function synthesize(cfg, text, opts = {}) {
  const first = opts.provider || providerOf(cfg.settings);
  if (first !== 'browser' && !BACKENDS[first]) throw new TtsError(400, 'bad_provider', `Unknown tts_provider "${first}"`);
  const said = opts.plain ? String(text ?? '').trim() : speakable(text);
  if (!said) throw new TtsError(400, 'empty', 'Nothing to read aloud.');
  if (said.length > MAX_TEXT) throw new TtsError(413, 'too_long', `That is ${said.length} characters to read; the limit is ${MAX_TEXT}.`);
  const parts = chunks(said);
  const now = opts.now ?? Date.now();
  const failures = [];
  for (const provider of fallbackChain(first, cfg.settings)) {
    if (provider === 'browser') {
      const err = new TtsError(409, 'browser', first === 'browser'
        ? 'tts_provider is "browser": only the dashboard can read aloud with it. Set tts_provider to kokoro or elevenlabs to read aloud from here.'
        : `${failures.map((f) => f.message).join(' ')} Only the browser's voice is left, and only the dashboard can use it.`);
      if (failures.length) { err.fallback_from = first; err.reason = failures[0].message; err.failures = failures; }
      throw err;
    }
    if (opts.skip && skippedUntil(opts.skip, provider, skipSig(cfg, opts.env), now)) { failures.push({ provider, code: 'skipped', message: `${label(provider)} was skipped: it failed a few minutes ago.` }); continue; }
    try {
      const audio = [];
      for (const p of parts) audio.push(await BACKENDS[provider].speak(cfg, p, opts));
      const r = { audio: Buffer.concat(audio), mime: MIME, provider, chars: said.length, parts: parts.length, text: said };
      if (failures.length) Object.assign(r, { fallback_from: first, reason: failures[0].message, failures });
      return r;
    } catch (e) {
      if (!(e instanceof TtsError) || e.code === 'cancelled' || e.code === 'too_long') throw e;
      // The only provider there is: its own error, as it is.
      if (fallbackChain(first, cfg.settings).length === 1) throw e;
      failures.push({ provider, code: e.code, message: e.message });
      if (opts.skip && provider === 'elevenlabs' && lasting(e)) opts.skip.set(provider, { until: now + SKIP_MS, sig: skipSig(cfg, opts.env) });
    }
  }
  throw new TtsError(502, 'failed', failures.map((f) => f.message).join(' '));
}
const label = (p) => ({ kokoro: 'Kokoro', elevenlabs: 'ElevenLabs', browser: 'The browser voice' }[p] || p);

// One Log.md row when a fallback happened (not for a provider skipped because it failed just before),
// naming who spoke and why the first choice didn't. Keys are scrubbed; best effort.
export function logFallback(cfg, r, key = '') {
  const fresh = (r?.failures || []).filter((f) => f.code !== 'skipped');
  if (!fresh.length) return false;
  const spoke = r.provider || 'browser';
  try {
    logAction(cfg, { action: 'tts_fallback', target: spoke, summary: scrubElevenKey(`${label(r.fallback_from)} failed (${fresh[0].message.replace(/\s+/g, ' ').slice(0, 140)}), ${spoke === 'browser' ? 'the browser voice' : label(spoke)} read instead`, key) });
    return true;
  } catch { return false; }
}
