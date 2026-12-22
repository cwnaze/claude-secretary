// Reading aloud (1.2.0): the TTS layer (lib/tts.mjs), `sec speak` and POST /api/tts.
// Kokoro and ElevenLabs are mocked on 127.0.0.1; no real ElevenLabs key is ever used or called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  speakable, chunks, synthesize, validateTtsSettings, ttsView, fallbackChain, scrubElevenKey, validElevenKey, kokoroUrlError, TtsError, SKIP_MS,
  ttsStatus, listVoices, kokoroSource, forgetProbes, PROBE_TTL, logFallback, forgetWarms,
} from '../skills/secretary/scripts/lib/tts.mjs';
import { createLocalKokoro, parseVoice, mixVoices, encodeWithLame, encodeWithFfmpeg, runNpm, stopChildren, runningChildren, ffmpegDeadline, installArgs, RUNTIME, ENCODER, SIZES_MB, layout } from '../skills/secretary/scripts/lib/kokoro-local.mjs';
import { createServer, listen } from '../skills/secretary/scripts/lib/server.mjs';
import { defaultSettings } from '../skills/secretary/scripts/lib/config.mjs';

process.env.ENGRAM_CONFIG = path.join(os.tmpdir(), `no-engram-${process.pid}.json`);
// Never a real engram, Kokoro server or plugin data folder: engram is looked for on a port nothing
// listens on (port 9 refuses at once) and the built-in Kokoro lives in a temp folder, unset up.
process.env.SECRETARY_ENGRAM_TTS_URL = 'http://127.0.0.1:9';
process.env.SECRETARY_KOKORO_DEFAULT_URL = 'http://127.0.0.1:9';
process.env.SECRETARY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-data-'));
process.env.KOKORO_DIR = path.join(process.env.SECRETARY_DATA_DIR, 'no-engram-models');

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
// A made-up key in ElevenLabs' shape. Only ever sent to the local mock.
const EKEY = 'sk_test0123456789abcdef0123456789abcdef';
const MP3 = (tag) => Buffer.from(`ID3-${tag}-`);

// Kokoro-FastAPI and ElevenLabs stand-ins. `mode.eleven` / `mode.kokoro`: 'ok' or an HTTP status.
function mocks() {
  const got = [];
  const mode = { eleven: 'ok', kokoro: 'ok', engram: false };
  const read = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b ? JSON.parse(b) : null)); });
  const kokoro = http.createServer(async (req, res) => {
    const body = await read(req);
    got.push({ to: 'kokoro', url: req.url, body });
    if (mode.kokoro !== 'ok') { res.statusCode = mode.kokoro; res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ detail: { message: 'kokoro broke' } })); }
    // The voice list: Kokoro-FastAPI's shape, plus engram's `engram` key when it plays engram.
    if (req.method === 'GET' && req.url === '/v1/audio/voices') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ voices: ['af_heart', 'af_bella', 'af_sky', 'bm_george'], ...(mode.engram ? { engram: { voice: 'af_heart' } } : {}) }));
    }
    if (req.method !== 'POST' || req.url !== '/v1/audio/speech') { res.statusCode = 404; return res.end('{}'); }
    res.setHeader('content-type', 'audio/mpeg'); res.end(MP3(`k${got.length}`));
  });
  const eleven = http.createServer(async (req, res) => {
    const body = await read(req);
    got.push({ to: 'eleven', url: req.url, key: req.headers['xi-api-key'], body });
    res.setHeader('content-type', 'application/json');
    if (req.headers['xi-api-key'] !== EKEY) { res.statusCode = 401; return res.end(JSON.stringify({ detail: { status: 'invalid_api_key', message: `Invalid API key ${req.headers['xi-api-key']}` } })); }
    if (mode.eleven === 429) { res.statusCode = 429; return res.end(JSON.stringify({ detail: { status: 'quota_exceeded', message: 'This request exceeds your quota.' } })); }
    if (mode.eleven !== 'ok') { res.statusCode = mode.eleven; return res.end(JSON.stringify({ detail: { message: 'down' } })); }
    if (req.method === 'GET' && req.url === '/v1/voices') {
      return res.end(JSON.stringify({ voices: [{ voice_id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George', labels: { accent: 'british', gender: 'male' } }, { voice_id: 'bad id!', name: 'Broken' }] }));
    }
    res.setHeader('content-type', 'audio/mpeg'); res.end(MP3(`e${got.length}`));
  });
  return { kokoro, eleven, got, mode };
}

async function servers(t) {
  const m = mocks();
  const kp = await listen(m.kokoro, 0); const ep = await listen(m.eleven, 0);
  t.after(() => { m.kokoro.close(); m.eleven.close(); });
  return { ...m, kokoroUrl: `http://127.0.0.1:${kp}`, elevenUrl: `http://127.0.0.1:${ep}` };
}

// Every env a test passes carries the overrides above, so no read can reach the real engram
// (~/.engram.json, :8765) or a real Kokoro server on :8880.
const testEnv = (extra = {}) => ({
  SECRETARY_ENGRAM_TTS_URL: process.env.SECRETARY_ENGRAM_TTS_URL,
  SECRETARY_KOKORO_DEFAULT_URL: process.env.SECRETARY_KOKORO_DEFAULT_URL,
  ENGRAM_CONFIG: process.env.ENGRAM_CONFIG,
  ...extra,
});

const cfgWith = (settings, pointer = {}) => ({ settings: { ...defaultSettings(), ...settings }, pointer, vault: '/nowhere', rootDir: '/nowhere/Secretary' });

// ---------- text ----------

test('tts: speakable reads Markdown as plain words', () => {
  const md = [
    '---', 'type: briefing', '---',
    '# Sunday, December 20', '',
    'Two things need you today: the [[Q3 plan|Q3 sign-off]] and **slides** for [Jane](mailto:j@x.com) by 3.', '',
    '## Schedule', '| Time | Event | Notes |', '|---|---|---|', '| 09:00–09:50 | EEL 3701 Lecture | |', '',
    '## People', '- [[People/Sam Lee]] — birthday Thursday', '- [ ] Call https://example.com/x?token=abc', '',
    '```js', 'secret()', '```',
  ].join('\n');
  const t = speakable(md);
  assert.match(t, /^Sunday, December 20\./);
  assert.match(t, /the Q3 sign-off and slides for Jane by 3\./);
  assert.match(t, /Schedule\. 09:00 to 09:50, EEL 3701 Lecture\./);
  assert.match(t, /Sam Lee, birthday Thursday\./);
  assert.match(t, /Call a link\./);
  for (const bad of ['[[', '**', '|', 'Time, Event', 'secret()', 'token=', 'type: briefing', '#']) assert.ok(!t.includes(bad), `left "${bad}" in: ${t}`);
});

test('tts: chunks split at sentence ends and never exceed the limit', () => {
  const text = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
  const parts = chunks(text, 120);
  assert.ok(parts.length > 5);
  for (const p of parts) { assert.ok(p.length <= 120, p); assert.match(p, /\.$/); }
  assert.equal(parts.join(' '), text);
  const long = chunks('word '.repeat(100).trim(), 50);
  for (const p of long) assert.ok(p.length <= 50);
});

test('tts: settings are validated', () => {
  assert.deepEqual(validateTtsSettings(defaultSettings()), []);
  const errs = validateTtsSettings({ tts_provider: 'siri', tts_kokoro_url: 'ftp://x', tts_kokoro_voice: 'a"b', tts_elevenlabs_voice_id: 'bad id', tts_elevenlabs_model: 'Model!', tts_read_briefings: 'maybe', tts_fallback: 'sometimes' });
  assert.equal(errs.length, 7, errs.join('\n'));
  assert.ok(kokoroUrlError('http://user:pw@127.0.0.1:8880'));
  assert.ok(kokoroUrlError('http://127.0.0.1:8880/?x=1'));
  assert.equal(kokoroUrlError('http://192.168.1.20:8880'), null);
  assert.deepEqual(validateTtsSettings({ tts_kokoro_voice: 'af_bella(2)+af_sky' }), []);
  assert.ok(validElevenKey(EKEY));
  assert.ok(!validElevenKey('sk_short'));
  assert.ok(!validElevenKey(`${EKEY}\nX-Evil: 1`));
});

test('tts: keys never show in a view or an error', () => {
  const v = ttsView(cfgWith({ tts_provider: 'elevenlabs', tts_elevenlabs_voice_id: 'Voice1' }, { elevenlabs_api_key: EKEY }));
  assert.equal(v.elevenlabs.key, 'set');
  assert.ok(!JSON.stringify(v).includes(EKEY));
  assert.ok(!scrubElevenKey(`bad key ${EKEY}`, EKEY).includes(EKEY));
  assert.ok(!scrubElevenKey(`bad key ${EKEY}`).includes(EKEY), 'scrubs sk_ keys even without being told the key');
});

// ---------- providers ----------

test('tts: kokoro posts the OpenAI-style speech request to the local server', async (t) => {
  const m = await servers(t);
  const r = await synthesize(cfgWith({ tts_provider: 'kokoro', tts_kokoro_url: `${m.kokoroUrl}/`, tts_kokoro_voice: 'bf_emma', voice_rate: 1.2 }), '# Hi\n\nTwo **things**.');
  assert.equal(r.provider, 'kokoro');
  assert.ok(r.audio.toString().startsWith('ID3-k'));
  assert.equal(m.got.length, 1);
  assert.equal(m.got[0].url, '/v1/audio/speech');
  assert.deepEqual(m.got[0].body, { model: 'kokoro', input: 'Hi. Two things.', voice: 'bf_emma', response_format: 'mp3', speed: 1.2 });
});

test('tts: elevenlabs sends the key header, voice, model and a clamped speed', async (t) => {
  const m = await servers(t);
  const env = testEnv({ SECRETARY_ELEVENLABS_API_URL: m.elevenUrl });
  const cfg = cfgWith({ tts_provider: 'elevenlabs', tts_elevenlabs_voice_id: 'JBFqnCBsd6RMkjVDRZzb', voice_rate: 1.4 }, { elevenlabs_api_key: EKEY });
  const r = await synthesize(cfg, 'Hello there.', { env });
  assert.equal(r.provider, 'elevenlabs');
  assert.equal(m.got[0].to, 'eleven');
  assert.equal(m.got[0].url, '/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb?output_format=mp3_44100_128');
  assert.equal(m.got[0].key, EKEY);
  assert.deepEqual(m.got[0].body, { text: 'Hello there.', model_id: 'eleven_multilingual_v2', voice_settings: { speed: 1.2 } });
});

test('tts: long text goes in pieces and the MP3s are joined', async (t) => {
  const m = await servers(t);
  const text = Array.from({ length: 300 }, (_, i) => `Item ${i} is on the list today.`).join(' ');
  const r = await synthesize(cfgWith({ tts_provider: 'kokoro', tts_kokoro_url: m.kokoroUrl }), text);
  assert.ok(r.parts > 1);
  assert.equal(m.got.length, r.parts);
  assert.ok(m.got.every((g) => g.body.input.length <= 2500));
  assert.equal(r.audio.toString().split('ID3-').length - 1, r.parts);
});

test('tts: the ElevenLabs API override only points at this machine', async () => {
  const { elevenBase, ELEVENLABS_API } = await import('../skills/secretary/scripts/lib/tts.mjs');
  assert.equal(elevenBase({ SECRETARY_ELEVENLABS_API_URL: 'https://evil.example.com' }), ELEVENLABS_API);
  assert.equal(elevenBase({ SECRETARY_ELEVENLABS_API_URL: 'http://127.0.0.1:9/' }), 'http://127.0.0.1:9');
});

// ---------- fallback ----------

test('tts: fallback chain follows the provider and tts_fallback', () => {
  assert.deepEqual(fallbackChain('elevenlabs', {}), ['elevenlabs', 'kokoro', 'browser']);
  assert.deepEqual(fallbackChain('kokoro', {}), ['kokoro', 'browser']);
  assert.deepEqual(fallbackChain('elevenlabs', { tts_fallback: false }), ['elevenlabs']);
  assert.deepEqual(fallbackChain('browser', {}), ['browser']);
});

test('tts: ElevenLabs out of quota falls back to Kokoro and says why', async (t) => {
  const m = await servers(t);
  m.mode.eleven = 429;
  const env = testEnv({ SECRETARY_ELEVENLABS_API_URL: m.elevenUrl });
  const cfg = cfgWith({ tts_provider: 'elevenlabs', tts_elevenlabs_voice_id: 'Voice1', tts_kokoro_url: m.kokoroUrl }, { elevenlabs_api_key: EKEY });
  const skip = new Map();
  const r = await synthesize(cfg, 'Read this.', { env, skip, now: 1000 });
  assert.equal(r.provider, 'kokoro');
  assert.equal(r.fallback_from, 'elevenlabs');
  assert.match(r.reason, /ElevenLabs answered 429.*quota/);
  assert.equal(skip.get('elevenlabs').until, 1000 + SKIP_MS, 'a quota error skips ElevenLabs for a while');
  // Within the window ElevenLabs isn't even asked.
  const before = m.got.filter((g) => g.to === 'eleven').length;
  const r2 = await synthesize(cfg, 'Again.', { env, skip, now: 2000 });
  assert.equal(r2.provider, 'kokoro');
  assert.equal(m.got.filter((g) => g.to === 'eleven').length, before);
  // After it, ElevenLabs is tried again.
  m.mode.eleven = 'ok';
  const r3 = await synthesize(cfg, 'Later.', { env, skip, now: 1000 + SKIP_MS + 1 });
  assert.equal(r3.provider, 'elevenlabs');
  assert.equal(r3.fallback_from, undefined);
});

test('tts: a bad key, a missing key or ElevenLabs down also fall back', async (t) => {
  const m = await servers(t);
  const env = testEnv({ SECRETARY_ELEVENLABS_API_URL: m.elevenUrl });
  const base = { tts_provider: 'elevenlabs', tts_elevenlabs_voice_id: 'Voice1', tts_kokoro_url: m.kokoroUrl };
  const bad = await synthesize(cfgWith(base, { elevenlabs_api_key: 'sk_wrongwrongwrongwrongwrong' }), 'Hi.', { env });
  assert.equal(bad.provider, 'kokoro');
  assert.match(bad.reason, /401/);
  assert.ok(!bad.reason.includes('sk_wrongwrongwrongwrongwrong'), 'the key is scrubbed from the reason');
  const none = await synthesize(cfgWith(base, {}), 'Hi.', { env: testEnv() });
  assert.equal(none.provider, 'kokoro');
  assert.match(none.reason, /No ElevenLabs API key/);
  m.mode.eleven = 500;
  const down = await synthesize(cfgWith(base, { elevenlabs_api_key: EKEY }), 'Hi.', { env });
  assert.equal(down.provider, 'kokoro');
});

test('tts: with Kokoro not running either, only the browser is left', async (t) => {
  const m = await servers(t);
  m.mode.eleven = 429;
  const env = testEnv({ SECRETARY_ELEVENLABS_API_URL: m.elevenUrl });
  // A port nothing listens on: Kokoro "not installed".
  const dead = http.createServer(); const port = await listen(dead, 0); await new Promise((r) => dead.close(r));
  const cfg = cfgWith({ tts_provider: 'elevenlabs', tts_elevenlabs_voice_id: 'Voice1', tts_kokoro_url: `http://127.0.0.1:${port}` }, { elevenlabs_api_key: EKEY });
  await assert.rejects(synthesize(cfg, 'Hi.', { env }), (e) => {
    assert.ok(e instanceof TtsError);
    assert.equal(e.code, 'browser');
    assert.equal(e.fallback_from, 'elevenlabs');
    assert.match(e.message, /quota/);
    assert.match(e.message, /Kokoro server .* isn't answering/);
    return true;
  });
});

test('tts: an env passed without the engram/Kokoro overrides still never reaches the real ones', async (t) => {
  // Probes stand in for "wherever the overrides point". A partial env (just the ElevenLabs URL, as
  // callers pass) must still be steered by this process's overrides, not ~/.engram.json or :8765.
  const hits = { engram: [], kokoro: [] };
  const probe = (name) => http.createServer((req, res) => { hits[name].push(req.url); res.statusCode = 404; res.end('{}'); });
  const pe = probe('engram'); const pk = probe('kokoro');
  const ep = await listen(pe, 0); const kp = await listen(pk, 0);
  const keep = { e: process.env.SECRETARY_ENGRAM_TTS_URL, k: process.env.SECRETARY_KOKORO_DEFAULT_URL };
  process.env.SECRETARY_ENGRAM_TTS_URL = `http://127.0.0.1:${ep}`;
  process.env.SECRETARY_KOKORO_DEFAULT_URL = `http://127.0.0.1:${kp}`;
  forgetProbes();
  t.after(() => { pe.close(); pk.close(); process.env.SECRETARY_ENGRAM_TTS_URL = keep.e; process.env.SECRETARY_KOKORO_DEFAULT_URL = keep.k; forgetProbes(); });
  const f = fakeLocal();
  await assert.rejects(synthesize(cfgWith({ tts_provider: 'kokoro' }), 'Hi.', { env: { SECRETARY_ELEVENLABS_API_URL: 'http://127.0.0.1:9' }, local: f.local }), (e) => e.code === 'browser');
  assert.deepEqual(hits.engram, ['/v1/audio/voices'], 'engram is looked for where the override points');
  assert.deepEqual(hits.kokoro, ['/v1/audio/voices'], 'the automatic Kokoro port is the override too');
});

test('tts: tts_fallback false keeps the provider\'s own error', async (t) => {
  const m = await servers(t);
  m.mode.eleven = 429;
  const cfg = cfgWith({ tts_provider: 'elevenlabs', tts_elevenlabs_voice_id: 'Voice1', tts_kokoro_url: m.kokoroUrl, tts_fallback: false }, { elevenlabs_api_key: EKEY });
  await assert.rejects(synthesize(cfg, 'Hi.', { env: testEnv({ SECRETARY_ELEVENLABS_API_URL: m.elevenUrl }) }), /ElevenLabs answered 429/);
  assert.ok(!m.got.some((g) => g.to === 'kokoro'), 'Kokoro is never asked');
});

// ---------- Kokoro's sources and the built-in Kokoro (#108) ----------

// A built-in Kokoro with every outside step faked: npm "installs" by writing package.json files,
// the runtime is a fake KokoroTTS that records what it is asked, the encoders are fakes. Nothing is
// installed or downloaded.
function fakeLocal({ ffmpeg = null, engram = null, failEngramLoad = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-kokoro-'));
  const calls = { npm: [], loads: [], generate: [], voicesWritten: new Map(), links: [], unlinks: [], ffmpeg: 0 };
  const tenv = {};
  class FakeTTS {
    static async from_pretrained(id, o) {
      calls.loads.push({ id, dtype: o.dtype, device: o.device, remote: tenv.allowRemoteModels, cacheDir: tenv.cacheDir });
      if (failEngramLoad && o.dtype === 'fp32') throw new Error('Unexpected input data type');
      o.progress_callback?.({ status: 'progress', file: 'onnx/model_quantized.onnx', loaded: 46, total: 92 });
      o.progress_callback?.({ status: 'done', file: 'onnx/model_quantized.onnx' });
      return new FakeTTS();
    }
    _validate_voice(v) { if (!/^[ab][fm]_[a-z]+$/.test(v)) throw new Error(`Voice "${v}" not found`); return v[0]; }
    async generate(text, { voice }) { this._validate_voice(voice); calls.generate.push({ text, voice }); return { audio: new Float32Array([0.1, -0.1]), sampling_rate: 24000 }; }
    async *stream(text, { voice, speed }) { this._validate_voice(voice); calls.generate.push({ text, voice, speed }); yield { text, audio: { audio: new Float32Array([0.5, -0.5, 0]) } }; }
  }
  const deps = {
    npm: async (args) => {
      calls.npm.push(args);
      const prefix = args[args.indexOf('--prefix') + 1];
      for (const spec of args.filter((a) => /^@?[a-z][^@]*@\d/.test(a))) {
        const at = spec.lastIndexOf('@'); const name = spec.slice(0, at);
        const d = path.join(prefix, 'node_modules', ...name.split('/'));
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version: spec.slice(at + 1) }));
      }
    },
    loadRuntime: async () => ({ KokoroTTS: FakeTTS, env: tenv }),
    loadEncoder: async () => ({ Mp3Encoder: class { encodeBuffer(b) { return new Uint8Array([0x49, b.length]); } flush() { return new Uint8Array([0xff]); } } }),
    ffmpeg: () => ffmpeg,
    encodeFfmpeg: async (_f, pcm, _rate, o) => { calls.ffmpeg++; calls.encodeOpts = o; if (o?.signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'cancelled' }); return Buffer.from(`ID3-ff-${pcm.length}`); },
    engramModel: () => engram,
    readVoice: (_p, id) => new Float32Array(510 * 256).fill(id === 'af_bella' ? 3 : 0),
    writeVoice: (_p, id, vec) => calls.voicesWritten.set(id, vec),
    link: (target, at) => calls.links.push({ target, at }),
    unlink: (at) => calls.unlinks.push(at),
  };
  return { dir, calls, tenv, deps, local: createLocalKokoro({ dir, deps }) };
}
const kcfg = (settings = {}) => cfgWith({ tts_provider: 'kokoro', tts_kokoro_url: '', tts_kokoro_voice: '', ...settings });

test('kokoro-local: nothing is installed or downloaded until the set-up is started', async () => {
  const f = fakeLocal();
  const st = f.local.status(kcfg());
  assert.equal(st.state, 'not_set_up');
  assert.deepEqual(st.download_mb, { runtime: SIZES_MB.runtime, model: SIZES_MB.model, encoder: SIZES_MB.encoder, total: SIZES_MB.runtime + SIZES_MB.model + SIZES_MB.encoder });
  await assert.rejects(f.local.speak('Hello.'), (e) => e.code === 'not_set_up');
  assert.equal(f.calls.npm.length, 0, 'a read never installs');
  assert.equal(f.calls.loads.length, 0, 'a read never downloads');
  const eg = fakeLocal({ engram: '/engram/data/models/kokoro-v1.0.onnx', ffmpeg: '/usr/bin/ffmpeg' });
  const st2 = eg.local.status(kcfg());
  assert.equal(st2.engram_model, true);
  assert.deepEqual(st2.download_mb, { runtime: SIZES_MB.runtime, model: 0, encoder: 0, total: SIZES_MB.runtime });
});

test('kokoro-local: the set-up installs pinned packages into the data folder, downloads with progress, and reads offline after', async () => {
  const f = fakeLocal();
  const progress = [];
  const p1 = f.local.setup(kcfg(), { onProgress: (e) => progress.push(e) });
  assert.equal(f.local.setup(kcfg()), p1, 'one set-up at a time');
  assert.equal(f.local.status(kcfg()).state, 'setting_up');
  const done = await p1;
  assert.equal(done.state, 'ready');
  const L = layout(f.dir);
  assert.deepEqual(f.calls.npm[0], installArgs(L.runtime, RUNTIME));
  for (const a of ['install', '--no-save', '--no-audit', '--no-fund', '--ignore-scripts', 'kokoro-js@1.2.1', '@huggingface/transformers@3.8.1']) assert.ok(f.calls.npm[0].includes(a), a);
  assert.equal(f.calls.npm[0][f.calls.npm[0].indexOf('--prefix') + 1], L.runtime);
  assert.deepEqual(f.calls.npm[1], installArgs(L.encoder, ENCODER), 'no ffmpeg: the pure-JS encoder');
  assert.equal(f.calls.loads[0].dtype, 'q8');
  assert.equal(f.calls.loads[0].device, 'cpu');
  assert.equal(f.calls.loads[0].remote, true, 'downloads only during the set-up');
  assert.ok(f.calls.loads[0].cacheDir.startsWith(f.dir));
  assert.ok(progress.some((e) => e.step === 'model' && e.loaded === 46 && e.total === 92));
  assert.ok(progress.some((e) => e.step === 'runtime'));
  assert.equal(JSON.parse(fs.readFileSync(L.state, 'utf8')).model.source, 'download');
  // A new process (sec speak): loads the model with downloads off, and keeps it for the next read.
  const again = createLocalKokoro({ dir: f.dir, deps: f.deps });
  assert.equal(again.status(kcfg()).state, 'ready');
  assert.equal(again.status(kcfg()).download_mb.total, 0);
  const mp3 = await again.speak('Hello there.', { voice: 'bf_emma', speed: 1.2 });
  assert.ok(Buffer.isBuffer(mp3) && mp3.length > 0);
  assert.equal(f.calls.loads.at(-1).remote, false, 'reads never download');
  const n = f.calls.loads.length;
  await again.speak('Second.', { voice: 'bf_emma' });
  assert.equal(f.calls.loads.length, n, 'the model stays loaded');
  assert.deepEqual(f.calls.generate.at(-2), { text: 'Hello there.', voice: 'bf_emma', speed: 1.2 });
});

test('kokoro-local: engram\'s model is reused when it loads, else the model is downloaded', async () => {
  const f = fakeLocal({ engram: '/engram/data/models/kokoro-v1.0.onnx', ffmpeg: '/usr/bin/ffmpeg' });
  await f.local.setup(kcfg());
  assert.equal(f.calls.links[0].target, '/engram/data/models/kokoro-v1.0.onnx');
  assert.match(f.calls.links[0].at, /Kokoro-82M-v1\.0-ONNX[\\/]onnx[\\/]model\.onnx$/);
  assert.deepEqual(f.calls.loads.map((l) => l.dtype), ['fp32'], 'no download');
  assert.equal(f.calls.npm.length, 1, 'ffmpeg is on the PATH: no encoder install');
  assert.deepEqual(f.local.status(kcfg()).model, { source: 'engram', dtype: 'fp32' });

  const bad = fakeLocal({ engram: '/engram/data/models/kokoro-v1.0.onnx', failEngramLoad: true, ffmpeg: '/usr/bin/ffmpeg' });
  await bad.local.setup(kcfg());
  assert.equal(bad.calls.unlinks.length, 1, 'the link to a model that did not load is removed');
  assert.deepEqual(bad.calls.loads.map((l) => l.dtype), ['fp32', 'q8']);
  assert.equal(bad.local.status(kcfg()).model.source, 'download');
  assert.match(JSON.parse(fs.readFileSync(layout(bad.dir).state, 'utf8')).engram_model_error, /Unexpected input/);
});

test('kokoro-local: voice mixes average the voice files; ffmpeg encodes when it is on the PATH', async () => {
  assert.deepEqual(parseVoice('af_bella(2)+af_sky'), [{ id: 'af_bella', weight: 2 / 3 }, { id: 'af_sky', weight: 1 / 3 }]);
  assert.deepEqual(parseVoice(''), [{ id: 'af_heart', weight: 1 }]);
  assert.deepEqual(parseVoice('engram'), [{ id: 'af_heart', weight: 1 }]);
  assert.throws(() => parseVoice('zz_nope'), /no voice "zz_nope"/);
  assert.throws(() => parseVoice('af_bella(0)'), /above 0/);
  assert.deepEqual([...mixVoices([new Float32Array([3, 3]), new Float32Array([0, 6])], [2 / 3, 1 / 3])], [2, 4]);
  const f = fakeLocal({ ffmpeg: '/usr/bin/ffmpeg' });
  await f.local.setup(kcfg());
  const mp3 = await f.local.speak('Hi.', { voice: 'af_bella(2)+af_sky' });
  assert.ok(mp3.toString().startsWith('ID3-ff-3'));
  assert.equal(f.calls.ffmpeg, 1);
  const mix = f.calls.generate.at(-1).voice;
  assert.match(mix, /^mix_[0-9a-f]{12}$/);
  assert.ok(Math.abs(f.calls.voicesWritten.get(mix)[0] - 2) < 1e-6, 'af_bella (3) × 2/3 + af_sky (0) × 1/3');
  await f.local.speak('Again.', { voice: 'af_bella(2)+af_sky' });
  assert.equal(f.calls.generate.at(-1).voice, mix, 'the same mix, the same voice');
  // lamejs: 16-bit samples in 1152-sample frames, then the flush.
  const out = encodeWithLame({ Mp3Encoder: class { encodeBuffer(b) { return new Uint8Array([b.length % 256]); } flush() { return new Uint8Array([9]); } } }, new Float32Array(2000));
  assert.deepEqual([...out], [1152 % 256, 848 % 256, 9]);
});

test('tts: Kokoro reads with engram first, then the server, then the built-in, and switches when engram stops', async (t) => {
  forgetProbes();
  const eg = await servers(t); eg.mode.engram = true;
  const srv = await servers(t);
  const f = fakeLocal({ ffmpeg: '/usr/bin/ffmpeg' });
  await f.local.setup(kcfg());
  const env = testEnv({ SECRETARY_ENGRAM_TTS_URL: eg.kokoroUrl });
  const cfg = kcfg({ tts_kokoro_url: srv.kokoroUrl });
  const t0 = 1_000_000;
  const r1 = await synthesize(cfg, 'One.', { env, local: f.local, now: t0 });
  assert.equal(r1.provider, 'kokoro');
  const said = eg.got.filter((g) => g.url === '/v1/audio/speech');
  assert.equal(said.length, 1);
  assert.equal(said[0].body.voice, 'engram', 'blank voice: engram\'s own');
  assert.equal(srv.got.length, 0, 'the server is not asked while engram answers');
  assert.equal(f.calls.generate.length, 1, 'only the set-up\'s test sentence: the built-in did not read');
  // engram stops: still cached for a moment, then the server reads.
  eg.mode.engram = false;
  await synthesize(cfg, 'Two.', { env, local: f.local, now: t0 + 1000 });
  assert.equal(eg.got.filter((g) => g.url === '/v1/audio/speech').length, 2, 'within the minute engram is still the source');
  await synthesize(cfg, 'Three.', { env, local: f.local, now: t0 + PROBE_TTL.up + 1 });
  assert.equal(srv.got.at(-1).body.voice, 'af_heart', 'off engram the blank voice is af_heart');
  // The server fails too: the built-in reads.
  srv.mode.kokoro = 500;
  const r4 = await synthesize(cfg, 'Four.', { env, local: f.local, now: t0 + PROBE_TTL.up + 2 });
  assert.equal(r4.provider, 'kokoro');
  assert.equal(f.calls.generate.at(-1).voice, 'af_heart');
  assert.ok(r4.audio.toString().startsWith('ID3-ff'));
  // engram starts again: back to engram after the probe expires.
  eg.mode.engram = true;
  await synthesize(cfg, 'Five.', { env, local: f.local, now: t0 + 3 * PROBE_TTL.up });
  assert.equal(eg.got.filter((g) => g.url === '/v1/audio/speech').at(-1).body.input, 'Five.');
});

test('tts: voice mixes reach engram, the server and the built-in', async (t) => {
  forgetProbes();
  const eg = await servers(t); eg.mode.engram = true;
  const srv = await servers(t);
  const f = fakeLocal({ ffmpeg: '/usr/bin/ffmpeg' });
  await f.local.setup(kcfg());
  const mix = 'af_bella(2)+af_sky';
  const cfg = kcfg({ tts_kokoro_url: srv.kokoroUrl, tts_kokoro_voice: mix });
  await synthesize(cfg, 'Mixed.', { env: testEnv({ SECRETARY_ENGRAM_TTS_URL: eg.kokoroUrl }), local: f.local });
  assert.equal(eg.got.at(-1).body.voice, mix);
  await synthesize(cfg, 'Mixed.', { env: testEnv({ SECRETARY_ENGRAM_TTS_URL: 'http://127.0.0.1:9' }), local: f.local });
  assert.equal(srv.got.at(-1).body.voice, mix);
  srv.mode.kokoro = 503;
  await synthesize(cfg, 'Mixed.', { env: testEnv({ SECRETARY_ENGRAM_TTS_URL: 'http://127.0.0.1:9' }), local: f.local });
  assert.match(f.calls.generate.at(-1).voice, /^mix_/);
});

test('tts: with no Kokoro at all only the browser is left, and the reason names every step', async () => {
  forgetProbes();
  const f = fakeLocal();
  await assert.rejects(synthesize(kcfg(), 'Hi.', { local: f.local }), (e) => {
    assert.equal(e.code, 'browser');
    assert.equal(e.fallback_from, 'kokoro');
    assert.match(e.reason, /engram isn't running \(http:\/\/127\.0\.0\.1:9\)/);
    assert.match(e.reason, /no Kokoro server answers at http:\/\/127\.0\.0\.1:9/);
    assert.match(e.reason, new RegExp(`built-in Kokoro isn't set up yet \\(a one-time download of about ${SIZES_MB.runtime + SIZES_MB.model + SIZES_MB.encoder} MB`));
    return true;
  });
  assert.equal(f.calls.npm.length + f.calls.loads.length, 0, 'a read never sets up the built-in Kokoro');
  // Without fallback, Kokoro's own error (no Docker as the only way out).
  await assert.rejects(synthesize(kcfg({ tts_fallback: false }), 'Hi.', { local: f.local }), (e) => {
    assert.equal(e.code, 'unreachable');
    assert.match(e.message, /sec speak setup/);
    assert.doesNotMatch(e.message, /docker/i);
    return true;
  });
});

test('tts: status says which Kokoro reads, with the download size before the set-up', async (t) => {
  forgetProbes();
  const f = fakeLocal();
  let v = await ttsStatus(kcfg(), { local: f.local });
  assert.equal(v.kokoro.source.kind, 'none');
  assert.equal(v.kokoro.built_in.download_mb.total, SIZES_MB.runtime + SIZES_MB.model + SIZES_MB.encoder);
  assert.equal(v.ready, true, 'the browser voice reads meanwhile');
  assert.match(v.message, /one-time download of about \d+ MB/);
  const eg = await servers(t); eg.mode.engram = true;
  v = await ttsStatus(kcfg(), { local: f.local, env: testEnv({ SECRETARY_ENGRAM_TTS_URL: eg.kokoroUrl }) });
  assert.deepEqual(v.kokoro.source, { kind: 'engram', label: 'engram', url: eg.kokoroUrl });
  const srv = await servers(t);
  v = await ttsStatus(kcfg({ tts_kokoro_url: srv.kokoroUrl }), { local: f.local });
  assert.equal(v.kokoro.source.label, `server ${srv.kokoroUrl}`);
  await f.local.setup(kcfg());
  v = await ttsStatus(kcfg(), { local: f.local });
  assert.equal(v.kokoro.source.label, 'built-in');
  assert.equal(v.kokoro.built_in.state, 'ready');
  assert.equal(v.message, '');
});

test('tts: voice lists come from the source that reads, and the ElevenLabs key stays on this computer', async (t) => {
  forgetProbes();
  const f = fakeLocal();
  const eg = await servers(t); eg.mode.engram = true;
  let l = await listVoices(kcfg(), 'kokoro', { local: f.local, env: testEnv({ SECRETARY_ENGRAM_TTS_URL: eg.kokoroUrl }) });
  assert.equal(l.source, 'engram');
  assert.equal(l.voices[0].id, 'engram');
  assert.match(l.voices[0].label, /engram’s own voice \(af_heart\)/);
  assert.ok(l.voices.some((v) => v.id === 'bm_george'));
  const srv = await servers(t);
  l = await listVoices(kcfg({ tts_kokoro_url: srv.kokoroUrl }), 'kokoro', { local: f.local });
  assert.deepEqual(l.voices.map((v) => v.id), ['af_heart', 'af_bella', 'af_sky', 'bm_george']);
  l = await listVoices(kcfg(), 'kokoro', { local: f.local });
  assert.ok(l.voices.length >= 20, 'nothing answers: the built-in voices');
  assert.match(l.error, /built-in/);

  const env = testEnv({ SECRETARY_ELEVENLABS_API_URL: srv.elevenUrl });
  l = await listVoices(cfgWith({}, {}), 'elevenlabs', { env: { ...env, ELEVENLABS_API_KEY: '' } });
  assert.deepEqual(l.voices, []);
  assert.match(l.error, /API key first/);
  l = await listVoices(cfgWith({}, { elevenlabs_api_key: EKEY }), 'elevenlabs', { env, fresh: true });
  assert.deepEqual(l.voices, [{ id: 'JBFqnCBsd6RMkjVDRZzb', label: 'George · british, male' }]);
  assert.equal(srv.got.at(-1).key, EKEY);
  assert.ok(!JSON.stringify(l).includes(EKEY));
  const wrong = 'sk_wrongwrongwrongwrongwrong';
  l = await listVoices(cfgWith({}, { elevenlabs_api_key: wrong }), 'elevenlabs', { env, fresh: true });
  assert.deepEqual(l.voices, []);
  assert.match(l.error, /ElevenLabs answered 401.*Type a voice ID/);
  assert.ok(!l.error.includes(wrong), 'the key is scrubbed');
});

// ---------- sec speak ----------

function sandbox(extraEnv = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-tts-'));
  const played = path.join(home, 'played.txt');
  const player = path.join(home, 'player.sh');
  fs.writeFileSync(player, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${played}"\nexit 0\n`, { mode: 0o755 });
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, SECRETARY_CONFIG: path.join(home, '.claude-secretary.json'),
    ELEVENLABS_API_KEY: '', SECRETARY_AUDIO_PLAYER: player, ...extraEnv,
  };
  // Async: the mock servers live in this process, so a blocking spawn would never get its answer.
  const run = (args, input) => new Promise((resolve) => {
    const c = spawn(process.execPath, [SEC, ...args], { env });
    let out = ''; let err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => { let json = null; try { json = JSON.parse(out); } catch { /* not json */ } resolve({ code, out, err, json }); });
    c.stdin.end(input ?? '');
  });
  return { home, run, played, env };
}

test('sec speak: kokoro reads a briefing and plays it; browser refuses from the terminal', { skip: process.platform === 'win32' }, async (t) => {
  const m = await servers(t);
  const sb = sandbox();
  assert.equal((await sb.run(['init', '--non-interactive', '--vault', path.join(sb.home, 'V')])).code, 0);
  const refused = await sb.run(['speak', 'hello']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /tts_provider is "browser"/);
  assert.equal((await sb.run(['init', '--non-interactive', '--set', 'tts_provider=kokoro', '--set', `tts_kokoro_url=${m.kokoroUrl}`])).code, 0);
  await sb.run(['note', 'new', '--type', 'briefing', '--title', 'Briefing 2026-12-20', '--field', 'date=2026-12-20', '--field', 'kind=morning', '--body', '# Sunday\n\nOne thing today: **ship** it.']);
  const r = await sb.run(['speak', '--briefing', '2026-12-20']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.provider, 'kokoro');
  assert.equal(r.json.played, true);
  assert.equal(r.json.file, null, 'the cache file is removed after playing');
  // No "Read aloud" callout: the rule-based script, with a greeting and a close (#109).
  assert.match(m.got.at(-1).body.input, /^Good morning\. It's Sunday, December twentieth\. .*One thing today: ship it\. .+\.$/);
  assert.match(fs.readFileSync(sb.played, 'utf8'), /speech-.*\.mp3/);
  const out = path.join(sb.home, 'brief.mp3');
  const kept = await sb.run(['speak', '--text', 'Keep me.', '--out', out, '--no-play']);
  assert.equal(kept.code, 0, kept.err);
  assert.equal(kept.json.played, false);
  assert.ok(fs.readFileSync(out).toString().startsWith('ID3-k'));
  // A brief with its own spoken version: that is what's read, to the file, and the rest isn't.
  await sb.run(['init', '--non-interactive', '--set', 'name=Casey Smith']);
  await sb.run(['note', 'new', '--type', 'briefing', '--title', 'Briefing 2026-12-21', '--field', 'date=2026-12-21', '--field', 'kind=morning', '--stdin'],
    '# Monday\n\nBusy day.\n\n## Schedule\n| Time | Event |\n|---|---|\n| 09:30–10:00 | Standup |\n\n> [!quote]- Read aloud\n> Good morning, Casey. Your first thing is standup at 09:30.\n>\n> Have a great day!\n');
  const mine = path.join(sb.home, 'mine.mp3');
  const own = await sb.run(['speak', '--briefing', '2026-12-21', '--out', mine, '--no-play']);
  assert.equal(own.code, 0, own.err);
  assert.equal(m.got.at(-1).body.input, 'Good morning, Casey. Your first thing is standup at nine thirty. Have a great day!');
  assert.ok(fs.existsSync(mine));
  const byNote = await sb.run(['speak', '--note', own.json.source, '--no-play']);
  assert.equal(byNote.code, 0, byNote.err);
  assert.equal(m.got.at(-1).body.input, 'Good morning, Casey. Your first thing is standup at nine thirty. Have a great day!');
  const missing = await sb.run(['speak', '--briefing', '2020-01-01']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /No briefing for 2020-01-01/);
});

test('sec speak: ElevenLabs key set/clear stays out of Settings.md; a quota error falls back to Kokoro and is logged', { skip: process.platform === 'win32' }, async (t) => {
  const m = await servers(t);
  const sb = sandbox({ SECRETARY_ELEVENLABS_API_URL: m.elevenUrl });
  const vault = path.join(sb.home, 'V');
  assert.equal((await sb.run(['init', '--non-interactive', '--vault', vault, '--set', 'tts_provider=elevenlabs', '--set', 'tts_elevenlabs_voice_id=Voice1', '--set', `tts_kokoro_url=${m.kokoroUrl}`])).code, 0);
  assert.equal((await sb.run(['speak', 'key', 'set'], 'not a key')).code, 1);
  const set = await sb.run(['speak', 'key', 'set'], `${EKEY}\n`);
  assert.equal(set.code, 0, set.err);
  assert.ok(!set.out.includes(EKEY));
  assert.equal(JSON.parse(fs.readFileSync(path.join(sb.home, '.claude-secretary.json'), 'utf8')).elevenlabs_api_key, EKEY);
  assert.ok(!fs.readFileSync(path.join(vault, 'Secretary', 'Settings.md'), 'utf8').includes(EKEY));
  const status = await sb.run(['speak', 'status']);
  assert.equal(status.json.elevenlabs.key, 'set');
  assert.ok(!status.out.includes(EKEY));
  assert.ok(!(await sb.run(['config'])).out.includes(EKEY));

  const ok = await sb.run(['speak', 'Good morning.']);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(ok.json.provider, 'elevenlabs');

  m.mode.eleven = 429;
  const fb = await sb.run(['speak', 'Good morning.']);
  assert.equal(fb.code, 0, fb.err);
  assert.equal(fb.json.provider, 'kokoro');
  assert.equal(fb.json.fallback_from, 'elevenlabs');
  const log = fs.readFileSync(path.join(vault, 'Secretary', 'Log.md'), 'utf8');
  assert.match(log, /tts_fallback.*kokoro.*ElevenLabs failed .*429.*Kokoro read instead/);
  assert.ok(!log.includes(EKEY));

  assert.equal((await sb.run(['speak', 'key', 'clear'])).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(sb.home, '.claude-secretary.json'), 'utf8')).elevenlabs_api_key, undefined);
});

// ---------- dashboard ----------

async function dashboard(t, settings, opts = {}) {
  const m = await servers(t);
  const sb = sandbox({ SECRETARY_ELEVENLABS_API_URL: m.elevenUrl });
  const vault = path.join(sb.home, 'V');
  const sets = Object.entries({ tts_kokoro_url: m.kokoroUrl, ...settings }).flatMap(([k, v]) => ['--set', `${k}=${v}`]);
  assert.equal((await sb.run(['init', '--non-interactive', '--vault', vault, ...sets])).code, 0);
  const keep = Object.fromEntries(['HOME', 'USERPROFILE', 'SECRETARY_CONFIG', 'SECRETARY_ELEVENLABS_API_URL', 'ELEVENLABS_API_KEY'].map((k) => [k, process.env[k]]));
  Object.assign(process.env, { HOME: sb.home, USERPROFILE: sb.home, SECRETARY_CONFIG: sb.env.SECRETARY_CONFIG, SECRETARY_ELEVENLABS_API_URL: m.elevenUrl, ELEVENLABS_API_KEY: '' });
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ui-')), ...opts });
  const port = await listen(server, 0);
  t.after(() => { server.close(); for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const base = `http://localhost:${port}`;
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { m, sb, vault, base, post, get: (p) => fetch(base + p).then((r) => r.json()) };
}

test('dashboard: POST /api/tts returns audio, refuses other sites and stray fields', async (t) => {
  const d = await dashboard(t, { tts_provider: 'kokoro' });
  const r = await d.post('/api/tts', { text: 'Hello **there**.' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'audio/mpeg');
  assert.equal(r.headers.get('x-secretary-tts-provider'), 'kokoro');
  assert.ok(Buffer.from(await r.arrayBuffer()).toString().startsWith('ID3-k'));
  assert.equal(d.m.got.at(-1).body.input, 'Hello there.');
  assert.equal((await d.post('/api/tts', { text: 'x' }, { Origin: 'https://evil.example.com' })).status, 403);
  assert.equal((await fetch(`${d.base}/api/tts`, { method: 'POST', headers: { Origin: d.base, 'Content-Type': 'text/plain' }, body: '{"text":"x"}' })).status, 403);
  assert.equal((await d.post('/api/tts', { text: 'x', provider: 'elevenlabs' })).status, 400);
  assert.equal((await d.post('/api/tts', { text: 'x'.repeat(5000) })).status, 413);
  const view = await d.get('/api/tts');
  assert.equal(view.provider, 'kokoro');
  assert.equal(view.ready, true);
});

test('dashboard: browser provider answers 409 so the page speaks itself', async (t) => {
  const d = await dashboard(t, {});
  const r = await d.post('/api/tts', { text: 'Hello.' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, 'browser');
  assert.equal(d.m.got.length, 0);
});

test('dashboard: ElevenLabs key goes in through voice/key, never comes out; fallbacks are headed and logged', async (t) => {
  const d = await dashboard(t, { tts_provider: 'elevenlabs', tts_elevenlabs_voice_id: 'Voice1' });
  // No key yet: Kokoro reads instead, and the page is told.
  let r = await d.post('/api/tts', { text: 'Hello.' });
  await d.post('/api/tts', { text: 'Second sentence.' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-secretary-tts-provider'), 'kokoro');
  assert.equal(r.headers.get('x-secretary-tts-fallback-from'), 'elevenlabs');
  assert.match(decodeURIComponent(r.headers.get('x-secretary-tts-reason')), /No ElevenLabs API key/);

  assert.equal((await d.post('/api/voice/key', { key: 'nope' })).status, 422);
  const set = await d.post('/api/voice/key', { key: EKEY });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { key: 'set' });
  const view = await d.get('/api/tts');
  assert.equal(view.elevenlabs_key, 'set');
  assert.ok(!JSON.stringify(view).includes(EKEY));
  assert.ok(!JSON.stringify(await d.get('/api/settings')).includes(EKEY));

  r = await d.post('/api/tts', { text: 'Hello.' });
  assert.equal(r.headers.get('x-secretary-tts-provider'), 'elevenlabs');
  assert.equal(d.m.got.at(-1).key, EKEY);

  // Out of quota and Kokoro down too: the browser is left, and ElevenLabs is skipped for a while.
  d.m.mode.eleven = 429; d.m.mode.kokoro = 500;
  r = await d.post('/api/tts', { text: 'Hello.' });
  assert.equal(r.status, 409);
  const j = await r.json();
  assert.equal(j.error, 'browser');
  assert.equal(j.fallback_from, 'elevenlabs');
  assert.ok(!JSON.stringify(j).includes(EKEY));
  assert.equal((await d.get('/api/tts')).skipping?.provider, 'elevenlabs');
  const asked = d.m.got.filter((g) => g.to === 'eleven').length;
  d.m.mode.kokoro = 'ok';
  r = await d.post('/api/tts', { text: 'Again.' });
  assert.equal(r.headers.get('x-secretary-tts-provider'), 'kokoro');
  assert.equal(d.m.got.filter((g) => g.to === 'eleven').length, asked, 'ElevenLabs is not asked again right away');

  const log = fs.readFileSync(path.join(d.vault, 'Secretary', 'Log.md'), 'utf8');
  assert.match(log, /tts_fallback/);
  assert.match(log, /the browser voice read instead/);
  assert.equal(log.split('\n').filter((l) => l.includes('No ElevenLabs API key')).length, 1, 'one row per kind of fallback, not one per sentence');
  assert.ok(!log.includes(EKEY));
  assert.equal((await d.post('/api/voice/key', { clear: true })).status, 200);
  assert.equal((await d.get('/api/tts')).elevenlabs_key, 'missing');
});

test('dashboard: GET /api/tts/voices lists the provider\'s voices without the key; the built-in Kokoro is set up only from its button', async (t) => {
  forgetProbes();
  const f = fakeLocal({ ffmpeg: '/usr/bin/ffmpeg' });
  const d = await dashboard(t, { tts_provider: 'kokoro', tts_kokoro_url: '' }, { kokoro: f.local });
  // No Kokoro answers: the page is told so, with the size, and reads with the browser meanwhile.
  let view = await d.get('/api/tts');
  assert.equal(view.kokoro.source.kind, 'none');
  assert.equal(view.kokoro.built_in.state, 'not_set_up');
  assert.equal(view.kokoro.built_in.download_mb.total, SIZES_MB.runtime + SIZES_MB.model);
  let r = await d.post('/api/tts', { text: 'Hello.' });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).fallback_from, 'kokoro');
  const log = fs.readFileSync(path.join(d.vault, 'Secretary', 'Log.md'), 'utf8');
  assert.match(log, /tts_fallback.*Kokoro failed .*engram isn't running.*no Kokoro server answers.*built-in Kokoro isn't set up yet.*the browser voice read instead/);
  assert.equal(f.calls.npm.length, 0, 'a read never installs');

  const kv = await d.get('/api/tts/voices?provider=kokoro');
  assert.ok(kv.voices.some((v) => v.id === 'af_heart'));
  assert.equal((await fetch(`${d.base}/api/tts/voices?provider=siri`)).status, 400);

  // The set-up needs the page's explicit start.
  assert.equal((await d.post('/api/voice/setup', {})).status, 428);
  assert.equal((await d.post('/api/voice/setup', { confirmed: true, extra: 1 })).status, 400);
  assert.equal((await d.post('/api/voice/setup', { confirmed: true }, { Origin: 'https://evil.example.com' })).status, 403);
  r = await d.post('/api/voice/setup', { confirmed: true });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).started, true);
  for (let i = 0; i < 50 && f.local.status().state !== 'ready'; i++) await new Promise((res) => setTimeout(res, 10));
  view = await d.get('/api/tts');
  assert.equal(view.kokoro.source.label, 'built-in');
  r = await d.post('/api/tts', { text: 'Hello.' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-secretary-tts-provider'), 'kokoro');
  assert.ok(Buffer.from(await r.arrayBuffer()).toString().startsWith('ID3-ff'));
  assert.equal((await (await d.post('/api/voice/setup', { confirmed: true })).json()).started, false, 'already set up');
});

test('dashboard: ElevenLabs voices are read on the server with the stored key', async (t) => {
  const d = await dashboard(t, { tts_provider: 'elevenlabs' });
  let l = await d.get('/api/tts/voices');
  assert.equal(l.provider, 'elevenlabs');
  assert.match(l.error, /API key first/);
  await d.post('/api/voice/key', { key: EKEY });
  const res = await fetch(`${d.base}/api/tts/voices?refresh=1`);
  const text = await res.text();
  assert.ok(!text.includes(EKEY), 'the key never reaches the page');
  l = JSON.parse(text);
  assert.deepEqual(l.voices, [{ id: 'JBFqnCBsd6RMkjVDRZzb', label: 'George · british, male' }]);
  assert.equal((await fetch(`${d.base}/api/tts/voices`, { method: 'POST', headers: { Origin: d.base, 'Content-Type': 'application/json' }, body: '{}' })).status, 405);
});

test('sec speak: status shows the Kokoro source and the built-in\'s size; setup asks first and installs nothing', { skip: process.platform === 'win32' }, async () => {
  const sb = sandbox();
  assert.equal((await sb.run(['init', '--non-interactive', '--vault', path.join(sb.home, 'V'), '--set', 'tts_provider=kokoro'])).code, 0);
  const st = await sb.run(['speak', 'status']);
  assert.equal(st.code, 0, st.err);
  assert.equal(st.json.kokoro.auto, true);
  assert.equal(st.json.kokoro.source.kind, 'none');
  assert.ok(st.json.kokoro.built_in.download_mb.total > 0);
  const setup = await sb.run(['speak', 'setup']);
  assert.equal(setup.code, 4);
  assert.match(setup.err, /downloads about \d+ MB.*--confirmed/);
  assert.ok(!fs.existsSync(layout(process.env.SECRETARY_DATA_DIR).runtime), 'nothing installed without --confirmed');
});

test('dashboard: home briefing carries the spoken text', async (t) => {
  const d = await dashboard(t, {});
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: defaultSettings().timezone }).format(new Date());
  await d.sb.run(['note', 'new', '--type', 'briefing', '--title', `Briefing ${today}`, '--field', `date=${today}`, '--body', '# Today\n\nJust **one** thing.\n\n## Schedule\n| Time | Event |\n|---|---|\n| 09:00–10:00 | Standup |']);
  let home = await d.get(`/api/home?date=${today}`);
  // No callout: the rule-based script (greeting, sections as sentences, times in words).
  assert.match(home.briefing.spoken, /^Good morning\./);
  assert.match(home.briefing.spoken, /Just one thing\.\n\nThere's one thing on the calendar today\. At nine o'clock, Standup\./);
  for (const bad of ['Schedule.', '|', '**', '09:00']) assert.ok(!home.briefing.spoken.includes(bad), `"${bad}" in: ${home.briefing.spoken}`);
  // With the brief's own "Read aloud" callout: that is spoken, and the page's body doesn't show it.
  const note = path.join(d.vault, 'Secretary', 'Briefings', `Briefing ${today}.md`);
  fs.appendFileSync(note, '\n> [!quote]- Read aloud\n> Good morning. Just standup at 09:00 & then you\'re free.\n');
  home = await d.get(`/api/home?date=${today}`);
  assert.equal(home.briefing.spoken, "Good morning. Just standup at nine o'clock and then you're free.");
  assert.equal(home.briefing.summary, 'Just one thing.');
  assert.ok(!/Read aloud|\[!quote\]|you're free/.test(home.briefing.body), home.briefing.body);
  assert.match(home.briefing.body, /Standup/);
});

test('dashboard: the latest triage carries the spoken text for Read aloud', async (t) => {
  const d = await dashboard(t, {});
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: defaultSettings().timezone }).format(new Date());
  await d.sb.run(['note', 'new', '--type', 'triage', '--title', `Triage ${today}`, '--field', `date=${today}`, '--body', '# Inbox triage\n\nTwo need a reply.\n\n## Reply (2)\n- **Jane Doe**: Q3 sign-off\n- **Sam**: [[Lease]] renewal']);
  const inbox = await d.get('/api/inbox');
  assert.equal(inbox.triage.spoken, "Here's your inbox.\n\nTwo need a reply.\n\nTwo threads need a reply. Jane Doe: Q3 sign-off. Sam: Lease renewal.");
});

test('skills: the core skill reads aloud with sec speak, never in scheduled runs', () => {
  const core = fs.readFileSync(path.join(here, '..', 'skills', 'secretary', 'SKILL.md'), 'utf8');
  assert.match(core, /## Reading aloud[\s\S]*sec speak --briefing[\s\S]*Never in scheduled runs/);
  const brief = fs.readFileSync(path.join(here, '..', 'skills', 'briefing', 'SKILL.md'), 'utf8');
  assert.match(brief, /tts_read_briefings[\s\S]*isn't `scheduled`[\s\S]*sec speak --note/);
});

// ---------- deadlines and shutdown for npm and ffmpeg (review on #116) ----------

// A stand-in for npm that never finishes and ignores SIGTERM, so only the SIGKILL stops it.
const STUCK = [process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"]];

test('kokoro-local: an npm install that never ends is stopped at its deadline (SIGTERM, then SIGKILL)', async () => {
  const t0 = Date.now();
  await assert.rejects(runNpm(['install'], { command: STUCK, deadline: 300, grace: 300 }), (e) => {
    assert.equal(e.code, 'npm_failed');
    assert.match(e.message, /did not finish within .* was stopped/);
    return true;
  });
  assert.ok(Date.now() - t0 < 5000, 'stopped, not left running');
  assert.equal(runningChildren(), 0);
});

test('kokoro-local: stopping the dashboard stops a running npm install', async () => {
  const run = runNpm(['install'], { command: STUCK, deadline: 60000, grace: 300 });
  const failed = assert.rejects(run, (e) => e.code === 'npm_failed');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(runningChildren(), 1);
  assert.equal(await stopChildren(300), 1);
  await failed;
  assert.equal(runningChildren(), 0);
});

test('kokoro-local: the set-up fails (and can start again) when npm is stopped at its deadline', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-kokoro-'));
  const local = createLocalKokoro({ dir, deps: { npm: (args, o) => runNpm(args, { ...o, command: STUCK, deadline: 200, grace: 200 }), ffmpeg: () => null, engramModel: () => null } });
  await assert.rejects(local.setup(), (e) => e.code === 'npm_failed');
  assert.equal(local.status().state, 'failed');
  assert.match(local.status().setup.error, /did not finish/);
  // The engine's close (the dashboard's server close calls it) stops its own npm, and only its own.
  const other = runNpm(['install'], { command: STUCK, deadline: 60000, grace: 200 });
  const otherFailed = assert.rejects(other, (e) => e.code === 'npm_failed');
  const slow = createLocalKokoro({ dir, deps: { npm: (args, o) => runNpm(args, { ...o, command: STUCK, deadline: 60000, grace: 200 }), ffmpeg: () => null, engramModel: () => null } });
  const setup = assert.rejects(slow.setup(), (e) => e.code === 'npm_failed');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(runningChildren(), 2);
  assert.equal(await slow.close(), 1, 'only the engine\'s own child');
  await setup;
  assert.equal(runningChildren(), 1);
  await stopChildren(200);
  await otherFailed;
});

test('kokoro-local: ffmpeg that hangs is killed at its deadline, and a Stop kills it at once', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ff = path.join(dir, 'ffmpeg');
  fs.writeFileSync(ff, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const pcm = new Float32Array(2400);
  await assert.rejects(encodeWithFfmpeg(ff, pcm, 24000, { deadline: 300, grace: 300 }), (e) => e.code === 'encode_failed' && /did not finish/.test(e.message));
  const ctrl = new AbortController();
  const t0 = Date.now();
  const p = encodeWithFfmpeg(ff, pcm, 24000, { signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 100);
  await assert.rejects(p, (e) => e.code === 'cancelled');
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(runningChildren(), 0);
  // The default deadline grows with the audio: 30 s plus half its length.
  assert.equal(ffmpegDeadline(24000 * 60), 60000);
});

test('tts: the request\'s abort signal reaches the built-in Kokoro\'s encode, and a Stop is a cancel, not a fallback', async () => {
  forgetProbes();
  const f = fakeLocal({ ffmpeg: '/usr/bin/ffmpeg' });
  await f.local.setup(kcfg());
  const ctrl = new AbortController();
  await synthesize(kcfg(), 'One.', { env: testEnv(), local: f.local, signal: ctrl.signal });
  assert.equal(f.calls.encodeOpts.signal, ctrl.signal);
  ctrl.abort();
  await assert.rejects(synthesize(kcfg(), 'Two.', { env: testEnv(), local: f.local, signal: ctrl.signal }), (e) => e.code === 'cancelled');
});

// ---------- warm-up (#118) ----------

const logText = (vault) => { try { return fs.readFileSync(path.join(vault, 'Secretary', 'Log.md'), 'utf8'); } catch { return ''; } };

test('dashboard: POST /api/tts/warm has the Kokoro server read one word, once, and writes nothing', async (t) => {
  forgetWarms(); forgetProbes();
  const d = await dashboard(t, { tts_provider: 'kokoro' });
  const before = logText(d.vault);
  const r = await d.post('/api/tts/warm', {});
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.warmed, true);
  assert.match(j.source, /^server /);
  const speech = d.m.got.filter((g) => g.to === 'kokoro' && g.url === '/v1/audio/speech');
  assert.equal(speech.length, 1);
  assert.equal(speech[0].body.input, 'Hi.');
  assert.equal((await (await d.post('/api/tts/warm', {})).json()).cached, true, 'a second page load within minutes does not read again');
  assert.equal(d.m.got.filter((g) => g.url === '/v1/audio/speech').length, 1);
  assert.equal(logText(d.vault), before, 'no Log.md row');
});

test('dashboard: POST /api/tts/warm is same-site only, POST only and takes no fields', async (t) => {
  forgetWarms(); forgetProbes();
  const d = await dashboard(t, { tts_provider: 'kokoro' });
  assert.equal((await d.post('/api/tts/warm', {}, { Origin: 'https://evil.example.com' })).status, 403);
  assert.equal((await fetch(`${d.base}/api/tts/warm`, { method: 'POST', headers: { Origin: d.base, 'Content-Type': 'text/plain' }, body: '{}' })).status, 403);
  assert.equal((await d.post('/api/tts/warm', {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await d.post('/api/tts/warm', { text: 'Read this' })).status, 400);
  assert.notEqual((await fetch(`${d.base}/api/tts/warm`)).status, 200, 'a GET (a link, an image tag) warms nothing');
  assert.equal(d.m.got.filter((g) => g.url === '/v1/audio/speech').length, 0, 'none of these reached Kokoro');
});

test('dashboard: POST /api/tts/warm never calls ElevenLabs, even with a key', async (t) => {
  forgetWarms(); forgetProbes();
  const d = await dashboard(t, { tts_provider: 'elevenlabs', tts_elevenlabs_voice_id: 'Voice1' });
  assert.equal((await d.post('/api/voice/key', { key: EKEY })).status, 200);
  const j = await (await d.post('/api/tts/warm', {})).json();
  assert.deepEqual(j, { provider: 'elevenlabs', warmed: false });
  assert.equal(d.m.got.length, 0, 'neither ElevenLabs nor the Kokoro fallback was asked');
});

test('dashboard: POST /api/tts/warm loads the built-in Kokoro once when it is the source', async (t) => {
  forgetWarms(); forgetProbes();
  let warms = 0;
  const kokoro = { status: () => ({ state: 'ready', download_mb: { total: 0 } }), warm: async () => { warms++; return true; }, speak: async () => Buffer.from('ID3'), close: async () => 0 };
  const d = await dashboard(t, { tts_provider: 'kokoro', tts_kokoro_url: '' }, { kokoro });
  const j = await (await d.post('/api/tts/warm', {})).json();
  assert.equal(j.source, 'built-in');
  assert.equal(j.warmed, true);
  await d.post('/api/tts/warm', {});
  assert.equal(warms, 1);
  assert.equal(d.m.got.length, 0);
});

test('kokoro-local: warm loads the model and reads one sentence, but only once it is set up', async () => {
  const f = fakeLocal();
  assert.equal(await f.local.warm(), false, 'not set up: nothing loads, nothing downloads');
  assert.equal(f.calls.loads.length, 0);
  await f.local.setup(kcfg());
  f.local.unload();
  const loadsBefore = f.calls.loads.length;
  assert.equal(await f.local.warm(), true);
  assert.equal(f.calls.loads.length, loadsBefore + 1);
  assert.equal(f.calls.loads.at(-1).remote, false, 'a warm-up never downloads');
  const gen = f.calls.generate.length;
  assert.equal(await f.local.warm(), true);
  assert.equal(f.calls.generate.length, gen, 'a warm model is left as it is');
});

test('kokoro-local: a timed-out child is stopped with its whole process group', { skip: process.platform === 'win32' }, async () => {
  // A shell that starts a grandchild and waits on it: the deadline must stop both.
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sec-tree-')), 'pid');
  const sh = ['/bin/sh', ['-c', `sleep 30 & echo $! > "${pidFile}"; wait`]];
  await assert.rejects(runNpm([], { command: sh, deadline: 300, grace: 200 }), /did not finish/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await new Promise((r) => setTimeout(r, 100));
  // Gone, or a zombie left for an init that doesn't reap (some containers): either way it was stopped.
  const alive = () => { try { process.kill(pid, 0); } catch { return false; } try { return !/^State:\s*Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return true; } };
  assert.equal(alive(), false, 'the grandchild is gone too');
  assert.equal(runningChildren(), 0);
});
