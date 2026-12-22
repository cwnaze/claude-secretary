// web/lib/speech.ts, loaded through Node's type stripping: the dashboard's Reader with a fake Web
// Audio context and fetch (a piece whose `onended` never fires must not leave reading stuck), and
// the voice picker's choices (review on #116, #106). Skipped on a Node without type stripping (before 22.18); CI runs Node 24.
import test from 'node:test';
import assert from 'node:assert/strict';

const canTs = Boolean(process.features?.typescript);
const speech = canTs ? await import('../web/lib/speech.ts') : null;
const opts = { skip: canTs ? false : 'needs Node type stripping (22.18+)' };

// A context that plays nothing and never calls onended: the hang the backstop guards against.
function fakeAudio() {
  const made = { ctx: null, sources: [] };
  class Ctx {
    constructor() { this.state = 'running'; this.onstatechange = null; this.destination = {}; made.ctx = this; }
    resume() { return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
    decodeAudioData() { return Promise.resolve({ duration: 0.2 }); }
    createBufferSource() {
      const src = { started: 0, stopped: 0, onended: null, connect() {}, start() { this.started++; }, stop() { this.stopped++; } };
      made.sources.push(src);
      return src;
    }
  }
  return { Ctx, made };
}

function install(t, Ctx) {
  const keep = { window: globalThis.window, fetch: globalThis.fetch };
  globalThis.window = { AudioContext: Ctx };
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  t.after(() => { globalThis.window = keep.window; globalThis.fetch = keep.fetch; });
}

const view = { provider: 'kokoro', rate: 1, voice_name: '', read_briefings: true, fallback: [], ready: true, message: '', elevenlabs_key: 'missing', limits: { max_text: 20000 } };
const within = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`still reading after ${ms} ms`)), ms))]);

test('reader: a piece whose onended never fires still ends, half a second after its length', opts, async (t) => {
  const { Ctx, made } = fakeAudio();
  install(t, Ctx);
  const t0 = Date.now();
  const ended = new Promise((r) => speech.readAloud('Hello there.', { view, onEnd: r }));
  await within(ended, 3000);
  assert.ok(Date.now() - t0 >= 650, 'not before the piece could have played');
  assert.equal(made.sources.length, 1);
  assert.equal(made.sources[0].started, 1);
  assert.equal(made.sources[0].stopped, 1, 'the stuck piece is stopped so it cannot play over the next');
});

test('reader: the context leaving "running" mid-piece ends the piece at once', opts, async (t) => {
  const { Ctx, made } = fakeAudio();
  install(t, Ctx);
  const t0 = Date.now();
  const notes = [];
  const ended = new Promise((r) => speech.readAloud('One.', { view, onEnd: r, onNote: (n) => notes.push(n) }));
  while (!made.sources[0]?.started) await new Promise((r) => setTimeout(r, 5));
  made.ctx.state = 'interrupted';
  made.ctx.onstatechange?.();
  await within(ended, 3000);
  assert.ok(Date.now() - t0 < 600, 'no wait for the backstop');
  assert.equal(made.sources[0].stopped, 1);
});

test('reader: onended clears the backstop, so a piece that ends is not stopped', opts, async (t) => {
  const { Ctx, made } = fakeAudio();
  install(t, Ctx);
  const ended = new Promise((r) => speech.readAloud('Short.', { view, onEnd: r }));
  while (!made.sources[0]?.started) await new Promise((r) => setTimeout(r, 5));
  made.sources[0].onended();
  await within(ended, 3000);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(made.sources[0].stopped, 0);
  assert.equal(made.ctx.onstatechange, null, 'the state listener is taken off');
});

test('reader (#133): pause holds the piece and the queue; resume carries on to the end', opts, async (t) => {
  const { Ctx, made } = fakeAudio();
  Ctx.prototype.suspend = function () { this.state = 'suspended'; this.onstatechange?.(); return Promise.resolve(); };
  Ctx.prototype.resume = function () { if (this.state === 'suspended') { this.state = 'running'; this.onstatechange?.(); } return Promise.resolve(); };
  install(t, Ctx);
  const until = async (f, ms = 3000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((res) => setTimeout(res, 5)); } };
  let ended = false;
  const r = new speech.Reader({ view, onEnd: () => { ended = true; } });
  r.push('First piece.'); r.push('Second piece.'); r.finish();
  await until(() => made.sources[0]?.started);
  made.ctx.currentTime = 0.05;
  r.pause();
  assert.equal(r.isPaused, true);
  assert.equal(made.ctx.state, 'suspended');
  made.sources[0].onended(); // the first piece had finished playing as the pause came
  await new Promise((res) => setTimeout(res, 900)); // well past a piece's 0.2 s + 0.5 s backstop
  assert.equal(made.sources.length, 1, 'the next piece waits while paused');
  assert.equal(ended, false);
  r.resume();
  assert.equal(made.ctx.state, 'running');
  await until(() => made.sources[1]?.started);
  made.sources[1].onended();
  await until(() => ended);
  assert.equal(r.isOver, true);
  assert.equal(made.sources[1].stopped, 0);
});

test('reader (#133): a pause mid-piece does not end the piece; cancel while paused ends at once', opts, async (t) => {
  const { Ctx, made } = fakeAudio();
  Ctx.prototype.suspend = function () { this.state = 'suspended'; this.onstatechange?.(); return Promise.resolve(); };
  Ctx.prototype.resume = function () { if (this.state === 'suspended') { this.state = 'running'; this.onstatechange?.(); } return Promise.resolve(); };
  install(t, Ctx);
  const until = async (f, ms = 3000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((res) => setTimeout(res, 5)); } };
  let ended = false;
  const r = speech.readAloud('Only piece.', { view, onEnd: () => { ended = true; } });
  await until(() => made.sources[0]?.started);
  r.pause();
  await new Promise((res) => setTimeout(res, 900));
  assert.equal(made.sources[0].stopped, 0, 'the suspend we asked for does not end it, nor does the backstop');
  assert.equal(ended, false);
  r.cancel();
  assert.equal(ended, true);
  assert.equal(r.isOver, true);
});

test('voice picker: a saved voice the source does not list stays a choice, marked current', opts, () => {
  const { voiceChoices } = speech;
  const kokoro = [{ id: 'af_heart' }, { id: 'af_bella' }];
  // engram's own voice while the built-in list is shown: kept as "(not listed right now)" and selected.
  assert.deepEqual(voiceChoices(kokoro, 'engram', 'engram'), { current: 'engram', listed: true });
  // Another voice picked: the saved one is still offered, so it can be picked again.
  assert.deepEqual(voiceChoices(kokoro, 'af_bella', 'engram'), { current: 'engram', listed: true });
  // A new ID typed (Other…) is not listed: the text field shows it.
  assert.deepEqual(voiceChoices(kokoro, 'bf_new', 'engram'), { current: 'engram', listed: false });
  // A saved voice the list has needs no extra choice; blank is the "Automatic" choice.
  assert.deepEqual(voiceChoices(kokoro, 'af_heart', 'af_heart'), { current: '', listed: true });
  assert.deepEqual(voiceChoices(kokoro, '', ''), { current: '', listed: true });
});

test('warm-up: only Kokoro asks the server to warm up, once every few minutes; never ElevenLabs', opts, async (t) => {
  const keep = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url, method: init?.method, body: init?.body }); return new Response('{}', { status: 200 }); };
  t.after(() => { globalThis.fetch = keep; });
  const now = 1_000_000_000;
  assert.equal(speech.warmVoice({ ...view, provider: 'elevenlabs' }, now), false);
  assert.equal(speech.warmVoice({ ...view, provider: 'browser' }, now), false);
  assert.equal(speech.warmVoice(null, now), false);
  assert.equal(calls.length, 0, 'ElevenLabs and the browser voice are never warmed');
  assert.equal(speech.warmVoice(view, now), true);
  assert.equal(speech.warmVoice(view, now + 1000), false, 'a second button on the page does not warm again');
  assert.deepEqual(calls, [{ url: '/api/tts/warm', method: 'POST', body: '{}' }]);
  assert.equal(speech.warmVoice(view, now + speech.WARM_EVERY_MS + 1), true, 'warmed again after a while');
  assert.equal(calls.length, 2);
});
