// The built-in Kokoro (#108): Kokoro run by the secretary itself, for when neither engram nor a
// Kokoro server answers. It is optional and never part of the plugin: the runtime (kokoro-js, which
// runs the ONNX model through @huggingface/transformers / onnxruntime-node) is installed with npm
// into the plugin's data folder, and the model is downloaded into the same folder, both only when
// the user starts the set-up (Settings → Voice → Set up, or `sec speak setup --confirmed`). Nothing
// here installs or downloads during a read, so a scheduled run never does it silently: reads load
// the model with remote downloads switched off.
//
// Data folder: $SECRETARY_DATA_DIR (tests), else $CLAUDE_PLUGIN_DATA (set for the plugin's own
// processes), else ~/.claude/plugins/data/secretary-cwnaze (an existing secretary-* folder there is
// used if that one isn't). Everything goes under <data>/kokoro/:
//   runtime/   npm prefix for kokoro-js + transformers (pinned, --ignore-scripts)
//   encoder/   npm prefix for the pure-JS MP3 encoder, only when ffmpeg isn't on the PATH
//   models/    local model folder (engram's kokoro-v1.0.onnx is linked here when it can be read)
//   cache/     transformers' download cache (the quantized model)
//   state.json what the set-up finished with
// The voices come with kokoro-js (one .bin per voice); a mix such as af_bella(2)+af_sky is written
// next to them as one more .bin, the weighted average of its voices.
//
// Every step that touches npm, the network, the model or ffmpeg goes through `deps`, so tests run
// the whole flow with fakes and nothing is installed or downloaded.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { detectEngram } from './engram.mjs';

// Exact versions, installed together so npm puts this transformers at the top for kokoro-js.
export const RUNTIME = [['kokoro-js', '1.2.1'], ['@huggingface/transformers', '3.8.1']];
export const ENCODER = [['@breezystack/lamejs', '1.2.7']];
export const MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
export const DTYPE = 'q8'; // onnx/model_quantized.onnx
// Download sizes in MB, for the page and `sec speak status` before anything is fetched: the npm
// tarballs of kokoro-js 1.2.1 (27, it carries the voices), onnxruntime-node 1.21.0 (80),
// onnxruntime-web (20), transformers 3.8.1 (10.5), phonemizer (1.4) and sharp's prebuilt (~8); the
// 8-bit model from the model card (92.4); lamejs (0.5).
export const SIZES_MB = { runtime: 150, model: 92, encoder: 1 };
export const SAMPLE_RATE = 24000;
export const DEFAULT_VOICE = 'af_heart';
// The voices kokoro-js 1.2.1 ships (English: a = American, b = British).
export const VOICES = [
  'af_heart', 'af_alloy', 'af_aoede', 'af_bella', 'af_jessica', 'af_kore', 'af_nicole', 'af_nova', 'af_river', 'af_sarah', 'af_sky',
  'am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam', 'am_michael', 'am_onyx', 'am_puck', 'am_santa',
  'bf_emma', 'bf_isabella', 'bf_alice', 'bf_lily', 'bm_george', 'bm_lewis', 'bm_daniel', 'bm_fable',
];
const VOICE_FLOATS = 510 * 256;

export class LocalKokoroError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ---------- where ----------

export function dataDir(env = process.env) {
  if (env.SECRETARY_DATA_DIR) return path.resolve(env.SECRETARY_DATA_DIR);
  if (env.CLAUDE_PLUGIN_DATA) return path.resolve(env.CLAUDE_PLUGIN_DATA);
  const base = path.join(os.homedir(), '.claude', 'plugins', 'data');
  try {
    const found = fs.readdirSync(base).filter((n) => /^secretary-/.test(n)).sort();
    if (found.length && !found.includes('secretary-cwnaze')) return path.join(base, found[0]);
  } catch { /* no plugin data yet */ }
  return path.join(base, 'secretary-cwnaze');
}

export function layout(dir) {
  const root = path.join(dir, 'kokoro');
  return { root, runtime: path.join(root, 'runtime'), encoder: path.join(root, 'encoder'), models: path.join(root, 'models'), cache: path.join(root, 'cache'), state: path.join(root, 'state.json') };
}

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const installedVersion = (prefix, name) => readJson(path.join(prefix, 'node_modules', ...name.split('/'), 'package.json'))?.version || null;
const hasAll = (prefix, pkgs) => pkgs.every(([n, v]) => installedVersion(prefix, n) === v);

export function onPath(cmd, env = process.env) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = path.join(dir, cmd + ext);
      try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* next */ }
    }
  }
  return null;
}

// engram's Kokoro files (kokoro-onnx's kokoro-v1.0.onnx): $KOKORO_DIR, the engram install the
// secretary already knows (engram_home / ~/.engram.json), or ~/Desktop/engram. Only the model is
// reused; the voices come with kokoro-js.
export function engramModel(settings = {}, env = process.env) {
  // A partial env (tests) keeps this process's overrides, so it never finds the real engram's files.
  if (env !== process.env) {
    env = { ...env };
    for (const k of ['ENGRAM_CONFIG', 'KOKORO_DIR', 'SECRETARY_DATA_DIR']) if (!Object.hasOwn(env, k) && process.env[k] !== undefined) env[k] = process.env[k];
  }
  const dirs = [];
  if (env.KOKORO_DIR) dirs.push(path.resolve(env.KOKORO_DIR));
  const eg = detectEngram(settings, { env });
  if (eg?.data) dirs.push(path.join(eg.data, 'models'));
  if (!env.SECRETARY_DATA_DIR) dirs.push(path.join(os.homedir(), 'Desktop', 'engram', 'data', 'models'));
  for (const d of dirs) {
    const f = path.join(d, 'kokoro-v1.0.onnx');
    try { if (fs.statSync(f).size > 50e6) return f; } catch { /* next */ }
  }
  return null;
}

// ---------- voices ----------

// "af_bella(2)+af_sky" → [{ id: 'af_bella', weight: 2/3 }, { id: 'af_sky', weight: 1/3 }]. One plain
// voice is a mix of one. Unknown names throw.
export function parseVoice(voice, known = VOICES) {
  const v = String(voice || '').trim();
  const parts = (!v || v === 'engram' ? DEFAULT_VOICE : v).split('+').map((p) => p.trim()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    const m = /^([a-z]{2}_[a-z]+)(?:\s*\(\s*(\d+(?:\.\d+)?)\s*\))?$/.exec(p);
    if (!m) throw new LocalKokoroError('bad_voice', `"${p}" isn't a Kokoro voice name.`);
    if (!known.includes(m[1])) throw new LocalKokoroError('bad_voice', `The built-in Kokoro has no voice "${m[1]}". It has ${known.slice(0, 6).join(', ')} and more (see Settings → Voice).`);
    const w = m[2] === undefined ? 1 : Number(m[2]);
    if (!(w > 0)) throw new LocalKokoroError('bad_voice', `The weight of ${m[1]} must be above 0.`);
    out.push({ id: m[1], weight: w });
  }
  const total = out.reduce((a, x) => a + x.weight, 0);
  return out.map((x) => ({ id: x.id, weight: x.weight / total }));
}

export function mixVoices(vectors, weights) {
  const out = new Float32Array(vectors[0].length);
  vectors.forEach((vec, i) => { for (let j = 0; j < out.length; j++) out[j] += vec[j] * weights[i]; });
  return out;
}

// ---------- MP3 ----------

export function floatToInt16(pcm) {
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) { const s = Math.max(-1, Math.min(1, pcm[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
  return out;
}

export function encodeWithLame(lame, pcm, rate = SAMPLE_RATE) {
  const Enc = lame.Mp3Encoder || lame.default?.Mp3Encoder;
  if (!Enc) throw new LocalKokoroError('no_encoder', 'The MP3 encoder did not load.');
  const enc = new Enc(1, rate, 64);
  const samples = floatToInt16(pcm);
  const parts = [];
  for (let i = 0; i < samples.length; i += 1152) { const b = enc.encodeBuffer(samples.subarray(i, i + 1152)); if (b.length) parts.push(Buffer.from(b)); }
  const end = enc.flush(); if (end.length) parts.push(Buffer.from(end));
  return Buffer.concat(parts);
}

// ---------- child processes ----------
// npm and ffmpeg run with a hard deadline (SIGTERM, then SIGKILL after KILL_GRACE_MS), and every
// one still running is tracked so the dashboard can stop them when it shuts down.
export const NPM_DEADLINE_MS = 10 * 60000;
export const KILL_GRACE_MS = 5000;
// ffmpeg encodes 64 kbit/s mono far faster than real time: 30 s, plus half the audio's own length.
export const ffmpegDeadline = (samples, rate = SAMPLE_RATE) => 30000 + Math.ceil((samples / rate) * 500);
const children = new Set();

// Each child leads its own process group (POSIX), so a stop reaches npm's or ffmpeg's own children
// too; on Windows `taskkill /T` stops the tree.
const WIN = process.platform === 'win32';
function killTree(c, sig) {
  if (c.exitCode !== null || c.signalCode !== null || !c.pid) return;
  if (WIN) {
    try { spawnSync('taskkill', ['/pid', String(c.pid), '/T', ...(sig === 'SIGKILL' ? ['/F'] : [])], { stdio: 'ignore', windowsHide: true, timeout: 5000 }); } catch { /* gone */ }
    if (sig === 'SIGKILL') { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    return;
  }
  try { process.kill(-c.pid, sig); } catch { try { c.kill(sig); } catch { /* gone */ } }
}

function stopChild(c, grace = KILL_GRACE_MS) {
  if (c.exitCode !== null || c.signalCode !== null) return;
  killTree(c, 'SIGTERM');
  const t = setTimeout(() => killTree(c, 'SIGKILL'), grace);
  t.unref?.();
  c.once('close', () => clearTimeout(t));
}

// If this process exits while a child still runs (process.exit, an uncaught error), its whole
// group is killed on the way out, so nothing is left running on its own.
let exitHooked = false;
function hookExit() {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', () => { for (const c of children) killTree(c, 'SIGKILL'); });
}

// Ctrl-C, a closed terminal or a service stop: stop the children (SIGTERM, then SIGKILL), run
// `before` (the dashboard closes its server), then exit with the signal's usual code. Detached
// children don't get the terminal's Ctrl-C themselves, so every command that may start one calls this.
let signalsHooked = false;
export function stopChildrenOnSignals(before = () => {}) {
  if (signalsHooked) return;
  signalsHooked = true;
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(sig, () => {
      const code = 128 + (os.constants.signals[sig] || 1);
      try { before(); } catch { /* closing anyway */ }
      setTimeout(() => process.exit(code), KILL_GRACE_MS + 500);
      stopChildren().finally(() => process.exit(code));
    });
  }
}

// Spawns a tracked child; `onDeadline` runs (and the child is stopped) if it outlives `deadline` ms,
// `signal` stops it at once.
// `group`: the engine's own set, so one engine's close stops only what it started.
function tracked(cmd, args, opts, { deadline, grace = KILL_GRACE_MS, signal, onDeadline, onAbort, group }) {
  hookExit();
  const c = spawn(cmd, args, { ...opts, detached: !WIN, windowsHide: true });
  children.add(c); group?.add(c);
  const timer = setTimeout(() => { onDeadline(); stopChild(c, grace); }, deadline);
  timer.unref?.();
  const abort = () => { onAbort?.(); stopChild(c, grace); };
  signal?.addEventListener?.('abort', abort, { once: true });
  const done = () => { children.delete(c); group?.delete(c); clearTimeout(timer); signal?.removeEventListener?.('abort', abort); };
  c.once('close', done); c.once('error', done);
  return c;
}

// Stops every npm/ffmpeg this process (or, given `group`, one engine) started that is still
// running; resolves with how many once they are gone.
export function stopChildren(grace = KILL_GRACE_MS, group = children) {
  const all = [...group];
  return Promise.all(all.map((c) => new Promise((r) => {
    if (c.exitCode !== null || c.signalCode !== null) return r();
    c.once('close', r); stopChild(c, grace);
  }))).then(() => all.length);
}
export const runningChildren = () => children.size;

// No ID3 tag or Xing frame, so pieces join back to back like the servers' MP3s.
export function encodeWithFfmpeg(ffmpeg, pcm, rate = SAMPLE_RATE, { signal, deadline = ffmpegDeadline(pcm.length, rate), grace, group } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new LocalKokoroError('cancelled', 'Cancelled'));
    let why = '';
    const c = tracked(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'f32le', '-ar', String(rate), '-ac', '1', '-i', 'pipe:0', '-f', 'mp3', '-b:a', '64k', '-id3v2_version', '0', '-write_xing', '0', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] },
      { deadline, grace, signal, group, onDeadline: () => { why = 'timeout'; }, onAbort: () => { why = 'cancelled'; } });
    const out = []; let err = '';
    c.stdout.on('data', (d) => out.push(d)); c.stderr.on('data', (d) => { err += d; });
    c.stdin.on('error', () => { /* ffmpeg closed its input early: its exit says why */ });
    c.on('error', reject);
    c.on('close', (code) => {
      if (why === 'cancelled') return reject(new LocalKokoroError('cancelled', 'Cancelled'));
      if (why === 'timeout') return reject(new LocalKokoroError('encode_failed', `ffmpeg did not finish the MP3 within ${Math.round(deadline / 1000)} s and was stopped`));
      return code === 0 ? resolve(Buffer.concat(out)) : reject(new LocalKokoroError('encode_failed', `ffmpeg could not make the MP3 (${err.trim().slice(0, 200) || `exit ${code}`})`));
    });
    c.stdin.end(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  });
}

// ---------- the real steps (replaced by fakes in tests) ----------

// npm from the Node that runs us when we can find its CLI, so no shell is involved.
function npmCommand() {
  const bin = path.dirname(process.execPath);
  for (const cli of [path.join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')]) {
    if (isFile(cli)) return [process.execPath, [cli]];
  }
  return ['npm', []];
}

// `npm install --prefix <dir> --no-save --no-audit --no-fund --ignore-scripts <pkg>@<exact>…`.
// --ignore-scripts: onnxruntime-node's postinstall only fetches CUDA libraries (its CPU build is in
// the package), and sharp's prebuilt binaries come as optional packages; none is needed here.
export function installArgs(prefix, pkgs) {
  return ['install', '--prefix', prefix, '--no-save', '--no-audit', '--no-fund', '--ignore-scripts', '--loglevel', 'error', ...pkgs.map(([n, v]) => `${n}@${v}`)];
}

// `command` replaces npm (tests). The install is stopped after `deadline` (10 min): a stalled
// network would otherwise leave the set-up "setting up" until the dashboard restarts.
export function runNpm(args, { command = npmCommand(), deadline = NPM_DEADLINE_MS, grace, group } = {}) {
  const [cmd, pre] = command;
  return new Promise((resolve, reject) => {
    let late = false;
    const c = tracked(cmd, [...pre, ...args], { stdio: ['ignore', 'ignore', 'pipe'], env: process.env }, { deadline, grace, group, onDeadline: () => { late = true; } });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', (e) => reject(new LocalKokoroError('npm_failed', `npm could not run (${e.code || e.message}). Node's npm is needed for the built-in Kokoro.`)));
    c.on('close', (code) => {
      if (late) return reject(new LocalKokoroError('npm_failed', `npm install did not finish within ${Math.round(deadline / 60000) || 1} min and was stopped (check the network, then try Set up again)`));
      return code === 0 ? resolve() : reject(new LocalKokoroError('npm_failed', `npm install failed (exit ${code}): ${err.trim().split('\n').slice(-3).join(' ').slice(0, 300)}`));
    });
  });
}

// A tiny module inside the prefix, so `kokoro-js` and `@huggingface/transformers` resolve from
// there (and to the same transformers instance kokoro-js uses).
async function importFrom(prefix, file, code) {
  const f = path.join(prefix, file);
  if (!isFile(f) || fs.readFileSync(f, 'utf8') !== code) fs.writeFileSync(f, code);
  return import(pathToFileURL(f).href);
}
const loadRuntime = (prefix) => importFrom(prefix, 'secretary-load.mjs', "export { KokoroTTS } from 'kokoro-js';\nexport { env } from '@huggingface/transformers';\n");
const loadEncoder = (prefix) => importFrom(prefix, 'secretary-load.mjs', "export * from '@breezystack/lamejs';\n");

function voiceFile(prefix, id) { return path.join(prefix, 'node_modules', 'kokoro-js', 'voices', `${id}.bin`); }

const REAL = {
  npm: runNpm,
  loadRuntime,
  loadEncoder,
  ffmpeg: (env) => onPath('ffmpeg', env),
  encodeFfmpeg: encodeWithFfmpeg,
  engramModel,
  readVoice: (prefix, id) => { const b = fs.readFileSync(voiceFile(prefix, id)); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); },
  writeVoice: (prefix, id, vec) => { const f = voiceFile(prefix, id); if (!isFile(f)) fs.writeFileSync(f, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)); },
  link: (target, at) => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    try { fs.unlinkSync(at); } catch { /* none */ }
    try { fs.symlinkSync(target, at); } catch { fs.linkSync(target, at); } // Windows without symlink rights: a hard link
  },
  unlink: (at) => { try { fs.unlinkSync(at); } catch { /* none */ } },
};

// ---------- the engine ----------

// One per process: the dashboard server keeps the model loaded between reads; `sec speak` loads it
// for its one call. deps: see REAL.
export function createLocalKokoro({ dir, env = process.env, deps = {} } = {}) {
  const d = { ...REAL, ...deps };
  const where = () => layout(dir || dataDir(env));
  let model = null; let loading = null; let job = null; let queue = Promise.resolve();
  const own = new Set(); // the npm/ffmpeg children this engine started

  const state = () => readJson(where().state);
  const runtimeOk = () => hasAll(where().runtime, RUNTIME);
  const encoderOk = () => hasAll(where().encoder, ENCODER);
  const ready = () => { const s = state(); return !!(s?.ready && runtimeOk() && s.model?.dtype); };
  const encoderKind = () => (d.ffmpeg(env) ? 'ffmpeg' : encoderOk() ? 'lamejs' : 'none');

  // What the page and `sec speak status` show. No download happens here.
  function status(cfg = { settings: {} }) {
    const s = state();
    const isReady = ready();
    const reuse = isReady ? s.model.source === 'engram' : !!d.engramModel(cfg.settings, env);
    const need = isReady ? { runtime: 0, model: 0, encoder: 0 } : {
      runtime: runtimeOk() ? 0 : SIZES_MB.runtime,
      model: reuse ? 0 : SIZES_MB.model,
      encoder: encoderKind() === 'none' ? SIZES_MB.encoder : 0,
    };
    return {
      state: job?.running ? 'setting_up' : isReady ? 'ready' : job?.error ? 'failed' : 'not_set_up',
      folder: where().root,
      model: isReady ? { source: s.model.source, dtype: s.model.dtype } : null,
      engram_model: reuse,
      encoder: encoderKind(),
      download_mb: { ...need, total: need.runtime + need.model + need.encoder },
      ...(job ? { setup: { step: job.step, label: job.label, loaded: job.loaded, total: job.total, ...(job.error ? { error: job.error } : {}) } } : {}),
    };
  }

  async function load({ dtype, remote, progress } = {}) {
    const p = where();
    const { KokoroTTS, env: tenv } = await d.loadRuntime(p.runtime);
    if (tenv) Object.assign(tenv, { cacheDir: p.cache, localModelPath: p.models + path.sep, allowLocalModels: true, allowRemoteModels: !!remote });
    return KokoroTTS.from_pretrained(MODEL_ID, { dtype, device: 'cpu', ...(progress ? { progress_callback: progress } : {}) });
  }

  // The one-time set-up: runtime, encoder (without ffmpeg), model (engram's when it reads, else
  // downloaded), then one short test read. Safe to run again; one at a time.
  function setup(cfg = { settings: {} }, { onProgress } = {}) {
    if (job?.running) return job.promise;
    const p = where();
    job = { running: true, step: 'start', label: 'Starting', loaded: 0, total: 0 };
    const tell = (step, label, loaded = 0, total = 0) => { Object.assign(job, { step, label, loaded, total }); onProgress?.({ step, label, loaded, total }); };
    job.promise = (async () => {
      fs.mkdirSync(p.root, { recursive: true });
      if (!runtimeOk()) { fs.mkdirSync(p.runtime, { recursive: true }); tell('runtime', `Installing the Kokoro runtime (about ${SIZES_MB.runtime} MB)`); await d.npm(installArgs(p.runtime, RUNTIME), { group: own }); }
      if (!runtimeOk()) throw new LocalKokoroError('npm_failed', 'npm finished but the Kokoro runtime is not there.');
      if (!d.ffmpeg(env) && !encoderOk()) { fs.mkdirSync(p.encoder, { recursive: true }); tell('encoder', 'Installing the MP3 encoder (under 1 MB)'); await d.npm(installArgs(p.encoder, ENCODER), { group: own }); }
      model = null;
      let source = 'download'; let dtype = DTYPE; let reuseError = '';
      const eg = d.engramModel(cfg.settings, env);
      const linked = path.join(p.models, ...MODEL_ID.split('/'), 'onnx', 'model.onnx');
      if (eg) {
        tell('model', 'Reading engram’s Kokoro model');
        try {
          d.link(eg, linked);
          const m = await load({ dtype: 'fp32', remote: true, progress: fileProgress(tell) });
          await m.generate('Hello.', { voice: DEFAULT_VOICE });
          model = m; source = 'engram'; dtype = 'fp32';
        } catch (e) { d.unlink(linked); reuseError = e.message || String(e); }
      }
      if (!model) {
        tell('model', `Downloading the Kokoro model (about ${SIZES_MB.model} MB)`);
        const m = await load({ dtype: DTYPE, remote: true, progress: fileProgress(tell) });
        tell('test', 'Trying a first sentence');
        await m.generate('Hello.', { voice: DEFAULT_VOICE });
        model = m;
      }
      const s = { ready: true, model: { source, dtype }, runtime: Object.fromEntries(RUNTIME), ...(reuseError ? { engram_model_error: reuseError.slice(0, 300) } : {}), ready_at: new Date().toISOString() };
      fs.writeFileSync(p.state, `${JSON.stringify(s, null, 2)}\n`);
      tell('done', 'Ready');
      job.running = false;
      return status(cfg);
    })().catch((e) => { job.running = false; job.error = e.message || String(e); job.label = 'Set-up stopped'; throw e; });
    return job.promise;
  }

  async function getModel() {
    if (model) return model;
    if (!loading) {
      const s = state();
      loading = load({ dtype: s.model.dtype, remote: false }).then((m) => { model = m; return m; }).finally(() => { loading = null; });
    }
    return loading;
  }

  // A mix becomes one more voice file; the instance then accepts its name.
  function voiceFor(tts, voice) {
    const parts = parseVoice(voice);
    if (parts.length === 1) return parts[0].id;
    const p = where();
    const id = `mix_${crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 12)}`;
    const vecs = parts.map((x) => d.readVoice(p.runtime, x.id));
    if (vecs.some((v) => v.length !== VOICE_FLOATS)) throw new LocalKokoroError('bad_voice', 'A Kokoro voice file has an unexpected size.');
    d.writeVoice(p.runtime, id, mixVoices(vecs, parts.map((x) => x.weight)));
    if (!tts._secretaryMixes) {
      const orig = tts._validate_voice.bind(tts);
      tts._secretaryMixes = new Map();
      tts._validate_voice = (v) => (tts._secretaryMixes.has(v) ? tts._secretaryMixes.get(v) : orig(v));
    }
    tts._secretaryMixes.set(id, parts[0].id.charAt(0));
    return id;
  }

  // Text → MP3. Reads one at a time (one model); sentence by sentence through kokoro-js's own
  // splitter, since the model takes about 500 phonemes at once.
  // `signal` (the request's): a read waiting its turn is dropped, the sentences stop, ffmpeg is killed.
  function speak(text, { voice = '', speed = 1, signal } = {}) {
    const cancelled = () => new LocalKokoroError('cancelled', 'Cancelled');
    const run = async () => {
      if (signal?.aborted) throw cancelled();
      if (!ready()) throw new LocalKokoroError('not_set_up', 'not set up');
      const tts = await getModel();
      const v = voiceFor(tts, voice);
      const pcm = [];
      if (typeof tts.stream === 'function') {
        for await (const piece of tts.stream(String(text), { voice: v, speed })) { if (signal?.aborted) throw cancelled(); pcm.push(piece.audio.audio); }
      } else pcm.push((await tts.generate(String(text), { voice: v, speed })).audio);
      if (signal?.aborted) throw cancelled();
      const all = new Float32Array(pcm.reduce((a, x) => a + x.length, 0));
      let at = 0; for (const x of pcm) { all.set(x, at); at += x.length; }
      const ff = d.ffmpeg(env);
      if (ff) return d.encodeFfmpeg(ff, all, SAMPLE_RATE, { signal, group: own });
      if (!encoderOk()) throw new LocalKokoroError('no_encoder', 'No MP3 encoder: install ffmpeg, or run the set-up again (`sec speak setup --confirmed`).');
      return encodeWithLame(await d.loadEncoder(where().encoder), all, SAMPLE_RATE);
    };
    const r = queue.then(run, run);
    queue = r.catch(() => {});
    return r;
  }

  // Loads the model (and runs one short sentence, so the first real read doesn't pay for the
  // runtime's first pass) when the page that can read opens (#118). Nothing is installed or
  // downloaded, no process is started, and a model already loaded is left as it is.
  let warmed = false;
  function warm() {
    if (!ready()) return Promise.resolve(false);
    if (warmed && model) return Promise.resolve(true);
    const run = async () => {
      const tts = await getModel();
      if (!warmed) { await tts.generate('Hi.', { voice: DEFAULT_VOICE }); warmed = true; }
      return true;
    };
    const r = queue.then(run, run);
    queue = r.catch(() => {});
    return r;
  }

  return { status, setup, speak, ready, warm, unload: () => { model = null; warmed = false; }, close: () => stopChildren(KILL_GRACE_MS, own), get dir() { return where().root; } };
}

// transformers' progress events (per file) → one loaded/total for the model step.
function fileProgress(tell) {
  const files = new Map();
  return (e) => {
    if (!e || !e.file) return;
    if (e.status === 'progress' || e.status === 'done') {
      const f = files.get(e.file) || { loaded: 0, total: 0 };
      if (typeof e.total === 'number') f.total = e.total;
      f.loaded = e.status === 'done' ? f.total || f.loaded : Number(e.loaded) || f.loaded;
      files.set(e.file, f);
      let loaded = 0; let total = 0;
      for (const x of files.values()) { loaded += x.loaded; total += x.total; }
      tell('model', `Downloading the Kokoro model (about ${SIZES_MB.model} MB)`, loaded, total);
    }
  };
}

let shared = null;
export function localKokoro() { return (shared ??= createLocalKokoro()); }
