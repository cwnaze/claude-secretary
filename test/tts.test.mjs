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
} from '../skills/secretary/scripts/lib/tts.mjs';
import { createServer, listen } from '../skills/secretary/scripts/lib/server.mjs';
import { defaultSettings } from '../skills/secretary/scripts/lib/config.mjs';

process.env.ENGRAM_CONFIG = path.join(os.tmpdir(), `no-engram-${process.pid}.json`);

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
// A made-up key in ElevenLabs' shape. Only ever sent to the local mock.
const EKEY = 'sk_test0123456789abcdef0123456789abcdef';
const MP3 = (tag) => Buffer.from(`ID3-${tag}-`);

// Kokoro-FastAPI and ElevenLabs stand-ins. `mode.eleven` / `mode.kokoro`: 'ok' or an HTTP status.
function mocks() {
  const got = [];
  const mode = { eleven: 'ok', kokoro: 'ok' };
  const read = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b ? JSON.parse(b) : null)); });
  const kokoro = http.createServer(async (req, res) => {
    const body = await read(req);
    got.push({ to: 'kokoro', url: req.url, body });
    if (mode.kokoro !== 'ok') { res.statusCode = mode.kokoro; res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ detail: { message: 'kokoro broke' } })); }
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
  const env = { SECRETARY_ELEVENLABS_API_URL: m.elevenUrl };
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
  const env = { SECRETARY_ELEVENLABS_API_URL: m.elevenUrl };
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
  const env = { SECRETARY_ELEVENLABS_API_URL: m.elevenUrl };
  const base = { tts_provider: 'elevenlabs', tts_elevenlabs_voice_id: 'Voice1', tts_kokoro_url: m.kokoroUrl };
  const bad = await synthesize(cfgWith(base, { elevenlabs_api_key: 'sk_wrongwrongwrongwrongwrong' }), 'Hi.', { env });
  assert.equal(bad.provider, 'kokoro');
  assert.match(bad.reason, /401/);
  assert.ok(!bad.reason.includes('sk_wrongwrongwrongwrongwrong'), 'the key is scrubbed from the reason');
  const none = await synthesize(cfgWith(base, {}), 'Hi.', { env: {} });
  assert.equal(none.provider, 'kokoro');
  assert.match(none.reason, /No ElevenLabs API key/);
  m.mode.eleven = 500;
  const down = await synthesize(cfgWith(base, { elevenlabs_api_key: EKEY }), 'Hi.', { env });
  assert.equal(down.provider, 'kokoro');
});

test('tts: with Kokoro not running either, only the browser is left', async (t) => {
  const m = await servers(t);
  m.mode.eleven = 429;
  const env = { SECRETARY_ELEVENLABS_API_URL: m.elevenUrl };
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

test('tts: tts_fallback false keeps the provider\'s own error', async (t) => {
  const m = await servers(t);
  m.mode.eleven = 429;
  const cfg = cfgWith({ tts_provider: 'elevenlabs', tts_elevenlabs_voice_id: 'Voice1', tts_kokoro_url: m.kokoroUrl, tts_fallback: false }, { elevenlabs_api_key: EKEY });
  await assert.rejects(synthesize(cfg, 'Hi.', { env: { SECRETARY_ELEVENLABS_API_URL: m.elevenUrl } }), /ElevenLabs answered 429/);
  assert.ok(!m.got.some((g) => g.to === 'kokoro'), 'Kokoro is never asked');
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

async function dashboard(t, settings) {
  const m = await servers(t);
  const sb = sandbox({ SECRETARY_ELEVENLABS_API_URL: m.elevenUrl });
  const vault = path.join(sb.home, 'V');
  const sets = Object.entries({ tts_kokoro_url: m.kokoroUrl, ...settings }).flatMap(([k, v]) => ['--set', `${k}=${v}`]);
  assert.equal((await sb.run(['init', '--non-interactive', '--vault', vault, ...sets])).code, 0);
  const keep = Object.fromEntries(['HOME', 'USERPROFILE', 'SECRETARY_CONFIG', 'SECRETARY_ELEVENLABS_API_URL', 'ELEVENLABS_API_KEY'].map((k) => [k, process.env[k]]));
  Object.assign(process.env, { HOME: sb.home, USERPROFILE: sb.home, SECRETARY_CONFIG: sb.env.SECRETARY_CONFIG, SECRETARY_ELEVENLABS_API_URL: m.elevenUrl, ELEVENLABS_API_KEY: '' });
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ui-')) });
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
