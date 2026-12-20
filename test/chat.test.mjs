// Dashboard chat and voice (#52): lib/chat.mjs and /api/chat/*. No network and no real Claude:
// a fake `claude` speaks stream-json, records what it was started with and what it was sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer, listen } from '../skills/secretary/scripts/lib/server.mjs';
import { loadConfig, defaultSettings } from '../skills/secretary/scripts/lib/config.mjs';
import { validateSettings } from '../skills/secretary/scripts/lib/wizard.mjs';
import {
  chatArgs, chatTools, voicePrompt, parseProposal, proposalArgs, ProposalFilter, checkBody, createChatManager, findChatClaude, userLine, DENIED_SEC,
  vaultRules, maxTurnsOf, calendarServer,
} from '../skills/secretary/scripts/lib/chat.mjs';
import { createPass, consumePass, passExists, passSpent, dropPass } from '../skills/secretary/scripts/lib/chat-confirm.mjs';
import { shellRefusal } from '../skills/secretary/scripts/lib/chat-files.mjs';

process.env.ENGRAM_CONFIG = path.join(os.tmpdir(), `no-engram-${process.pid}.json`);
const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const NY = 'America/New_York';
const todayNY = () => new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date());
const day = (n) => { const [y, m, d] = todayNY().split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const UUID = '550e8400-e29b-41d4-a716-446655440000';

// The fake Claude Code. Reads stream-json user messages; "book" proposes an event, "HANG" never
// answers, "AUTHFAIL" answers like a logged-out Claude Code, "[Dashboard]" acknowledges.
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\\n');
const args = process.argv.slice(2);
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: process.env.FAKE_LOGGED_IN !== '0' })); process.exit(0); }
log({ spawn: args, pid: process.pid, source: process.env.SECRETARY_SOURCE, pass: process.env.SECRETARY_CHAT_CONFIRM || null, chatSession: process.env.SECRETARY_CHAT_SESSION || null });
const sid = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: sid, tools: ['Bash'] });
let buf = '';
process.stdin.on('data', (c) => {
  buf += c; let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    const text = JSON.parse(line).message.content;
    log({ got: text });
    if (text.includes('HANG')) continue;
    if (text.includes('AUTHFAIL')) { out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', session_id: sid }); continue; }
    let reply;
    if (text.startsWith('[Dashboard] The user confirmed this calendar change')) {
      // Act like Claude Code calling the connector tool: the guard hook decides first.
      const tool = text.match(/(mcp__\\S+?__\\w+) tool/)[1];
      const p = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      const input = { summary: p.summary, eventId: p.uid, start: { dateTime: p.start } };
      const g = require('child_process').spawnSync(process.execPath, [process.env.FAKE_GUARD], { input: JSON.stringify({ tool_name: process.env.FAKE_TOOL || tool, tool_input: input }), encoding: 'utf8', env: process.env });
      log({ guard: g.stdout || 'allow', tool });
      reply = 'Done.';
    } else if (text.startsWith('[Dashboard]')) reply = 'Done.';
    else if (text.includes('book')) reply = 'I will add Dentist tomorrow at three. <proposal>{"action":"add","summary":"Dentist","start":"' + process.env.FAKE_DAY + 'T15:00","end":"' + process.env.FAKE_DAY + 'T16:00"}</proposal>';
    else reply = 'You said: ' + text;
    out({ type: 'stream_event', event: { type: 'message_start' }, session_id: sid });
    for (let i = 0; i < reply.length; i += 7) out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: reply.slice(i, i + 7) } }, session_id: sid });
    out({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] }, parent_tool_use_id: null, session_id: sid });
    out({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: sid });
  }
});
process.stdin.on('end', () => process.exit(0));
`;

async function setup(t, { set = [], limits = {}, claude = 'fake' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-chat-'));
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  const fake = path.join(bin, 'claude');
  fs.writeFileSync(fake, FAKE, { mode: 0o755 });
  const logFile = path.join(home, 'fake.log'); fs.writeFileSync(logFile, '');
  const env = {
    HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: path.join(home, '.claude-secretary.json'),
    SECRETARY_SCHEDULER: 'none', FAKE_LOG: logFile, FAKE_DAY: day(1), FAKE_LOGGED_IN: '1',
    FAKE_GUARD: path.join(here, '..', 'hooks', 'guard.mjs'),
  };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const run = (...args) => {
    const r = spawnSync(process.execPath, [SEC, ...args], { env: { ...process.env }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const ics = path.join(home, 'cal.ics');
  const r = run('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', `timezone=${NY}`, '--set', `calendar_file=${ics}`,
    '--set', 'calendar_publish_command=echo {file}', ...set.flatMap((x) => ['--set', x]));
  assert.equal(r.code, 0, r.err);
  const chat = createChatManager({ getConfig: () => loadConfig(), claude: claude === 'fake' ? fake : claude, plugin: { installed: true, enabled: true }, limits });
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig: () => loadConfig(), chat });
  const port = await listen(server, 0);
  const origin = `http://localhost:${port}`;
  const post = async (name, body, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* ndjson */ }
    const lines = text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
    return { status: res.status, json, lines, type: res.headers.get('content-type') };
  };
  const say = (text, session) => post('chat/message', { text, ...(session ? { session } : {}) });
  const fakeLog = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const logMd = () => { try { return fs.readFileSync(path.join(home, 'V', 'Secretary', 'Log.md'), 'utf8'); } catch { return ''; } };
  const icsText = () => { try { return fs.readFileSync(ics, 'utf8'); } catch { return ''; } };
  t.after(() => {
    server.close();
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  return { home, run, port, post, say, fakeLog, logMd, icsText, chat, fake };
}

const reply = (lines) => lines.filter((l) => l.type === 'delta').map((l) => l.text).join('');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll instead of fixed sleeps: under a loaded full-suite run, spawns and kills can land late.
async function until(fn, ms = 3000) { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) return v; await wait(25); } }
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('chat: claude command line keeps the session to sec and read/draft tools', () => {
  const s = { ...defaultSettings(), email_inboxes: ['gmail'], inbox_gmail_provider: 'connector', inbox_gmail_server: 'claude_ai_Gmail', briefing_allowed_tools: ['Bash(sec *)', 'mcp__claude_ai_Gmail__send_message'] };
  const args = chatArgs(s, { sessionId: UUID });
  const flag = (f) => args[args.indexOf(f) + 1];
  assert.equal(args[0], '-p');
  assert.equal(flag('--input-format'), 'stream-json');
  assert.equal(flag('--output-format'), 'stream-json');
  assert.ok(args.includes('--verbose') && args.includes('--include-partial-messages'));
  assert.equal(flag('--permission-mode'), 'dontAsk');
  assert.equal(flag('--permission-prompts'), 'none');
  assert.deepEqual(flag('--tools').split(',').sort(), ['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Skill', 'Write']);
  assert.ok(!flag('--tools').split(',').some((t) => /Web/.test(t)), 'no web');
  assert.equal(flag('--session-id'), UUID);
  assert.ok(!args.includes('--resume'));
  assert.equal(flag('--max-turns'), '25');
  assert.equal(chatArgs({ ...s, chat_max_turns: 40 }, { sessionId: UUID })[chatArgs({ ...s, chat_max_turns: 40 }, { sessionId: UUID }).indexOf('--max-turns') + 1], '40');
  const resumed = chatArgs(s, { sessionId: UUID, resume: true, pluginDir: '/x/plugin' });
  assert.equal(resumed[resumed.indexOf('--resume') + 1], UUID);
  assert.equal(resumed[resumed.indexOf('--plugin-dir') + 1], '/x/plugin');
  assert.throws(() => chatArgs(s, { sessionId: 'nope; rm -rf ~' }));

  const { allowed, denied } = chatTools(s);
  assert.ok(allowed.includes('Bash(sec *)'));
  assert.ok(allowed.includes('mcp__claude_ai_Gmail__search_threads') && allowed.includes('mcp__claude_ai_Gmail__create_draft'));
  assert.ok(!allowed.some((t) => /send|reply|forward|create_event|update_event|delete_event/.test(t)), allowed.join());
  for (const d of ['Bash(sec ics add *)', 'Bash(sec ics update *)', 'Bash(sec ics delete *)', 'Bash(sec ics publish *)', 'Bash(sec email send *)',
    'Bash(sec plaid key *)', 'Bash(sec plaid link *)', 'Bash(sec plaid unlink *)', 'Bash(sec email key *)', 'Bash(sec speak key *)', 'Bash(sec log *)', 'Bash(sec init *)',
    'Bash(sec schedule install *)', 'Bash(sec schedule remove *)', 'Bash(sec uninstall *)', 'Bash(sec ui *)', 'Bash(sec study plan * --book *)', 'Bash(sec study reschedule *)', 'Bash(sec hosting *)', 'Bash(sec cal google *)', 'Bash(sec update *)']) assert.ok(denied.includes(d), d);
  // Reading settings and everyday sec commands are allowed now (#68): sec's own gates still apply.
  for (const ok of ['config', 'followups', 'note', 'time', 'study status', 'plaid sync', 'schedule show']) assert.ok(!denied.some((d) => d === `Bash(sec ${ok} *)` || d === `Bash(sec ${ok.split(' ')[0]} *)`), ok);
  assert.deepEqual(denied.slice(0, DENIED_SEC.length), DENIED_SEC);
  assert.ok(denied.some((d) => d.startsWith('Read(/') && d.endsWith('.claude-secretary.json)')), 'pointer file unreadable');
  assert.ok(denied.some((d) => d.endsWith('.claude-secretary.plaid.json)')));
  // allowed and denied lists are each followed directly by their entries
  const a = args.indexOf('--allowedTools'); const d = args.indexOf('--disallowedTools');
  assert.deepEqual(args.slice(a + 1, d), allowed);

  const prompt = flag('--append-system-prompt');
  assert.match(prompt, /voice conversation/);
  assert.match(prompt, /Never send email/);
  assert.match(prompt, /<proposal>/);
  assert.match(prompt, /need the user's yes/);
  assert.match(voicePrompt({ ...s, permission_manage_calendar: 'off' }), /turned off/);
  assert.match(voicePrompt({ ...s, permission_manage_calendar: 'auto' }), /without asking/);
  assert.match(voicePrompt({ ...s, calendar_backend: 'connector' }), /need the user's yes.*claude_ai_Google_Calendar connector/s);
  assert.match(voicePrompt({ ...s, calendar_backend: 'connector', permission_manage_calendar: 'auto' }), /Make them yourself with its create_event/);
  assert.doesNotMatch(voicePrompt({ ...s, calendar_backend: 'connector', permission_manage_calendar: 'auto' }), /<proposal>/);
  assert.match(prompt, /read and edit the notes in the Obsidian vault directly/);
  assert.match(prompt, /study_book/);
  assert.doesNotMatch(prompt, /not possible from voice/);
  assert.equal(JSON.parse(userLine('hi "there"')).message.content, 'hi "there"');
});

test('chat: proposals are parsed strictly and turned into sec arguments', () => {
  const ok = parseProposal('Sure. <proposal>{"action":"add","summary":"Dentist","start":"2026-12-14T15:00","duration":30,"location":"Main St"}</proposal>');
  assert.deepEqual(proposalArgs(ok.proposal), ['ics', 'add', '--summary', 'Dentist', '--start', '2026-12-14T15:00', '--duration', '30', '--location', 'Main St', '--confirmed', '--publish']);
  assert.deepEqual(proposalArgs(parseProposal('<proposal>{"action":"delete","uid":"abc@claude-secretary"}</proposal>').proposal), ['ics', 'delete', 'abc@claude-secretary', '--confirmed', '--publish']);
  assert.deepEqual(proposalArgs(parseProposal('<proposal>{"action":"add","summary":"Trip","all_day":true,"date":"2026-12-20","end_date":"2026-12-22"}</proposal>').proposal),
    ['ics', 'add', '--summary', 'Trip', '--all-day', '--date', '2026-12-20', '--end-date', '2026-12-22', '--confirmed', '--publish']);
  const up = parseProposal('<proposal>{"action":"update","uid":"u1","start":"2026-12-14T10:00","end":"2026-12-14T11:00"}</proposal>').proposal;
  assert.deepEqual(proposalArgs(up), ['ics', 'update', 'u1', '--start', '2026-12-14T10:00', '--end', '2026-12-14T11:00', '--confirmed', '--publish']);
  assert.deepEqual(parseProposal('no proposal here'), {});
  for (const bad of [
    '{"action":"add","summary":"--force","start":"2026-12-14T15:00","duration":30}', // flag injection
    '{"action":"add","summary":"X","start":"2026-12-14T15:00","duration":30,"force":true}', // unknown field
    '{"action":"add","summary":"X","start":"$(rm -rf ~)","duration":30}',
    '{"action":"add","summary":"X","start":"2026-12-14T15:00"}', // no end
    '{"action":"delete","uid":"-x"}',
    '{"action":"send","to":"a@b.c"}',
    '{"action":"update","uid":"u1"}', // nothing to change
    '{"action":"update","uid":"u1","start":"2026-12-14T10:00"}', // start without end
    'not json',
  ]) assert.ok(parseProposal(`<proposal>${bad}</proposal>`).error, bad);
  const f = new ProposalFilter();
  const parts = ['I will add it. <pro', 'posal>{"action":"add"', '}</proposal>'].map((p) => f.push(p));
  assert.equal(parts.join('') + f.flush(), 'I will add it. ');
  const g = new ProposalFilter();
  assert.equal(g.push('a < b <p') + g.flush(), 'a < b <p');
  assert.throws(() => checkBody({ text: 'hi', extra: 1 }), /Unknown field/);
  assert.throws(() => checkBody({ text: 'hi', confirm: { id: 'a', answer: 'yes' } }), /either/);
  assert.throws(() => checkBody({ confirm: { id: 'a', answer: 'maybe' }, session: 's' }), /yes or no/);
  assert.throws(() => checkBody({ text: 'x'.repeat(2001) }), /at most/);
});

test('chat: only same-site JSON POSTs reach it, with strict bodies and a size cap', async (t) => {
  const { post, port, fakeLog } = await setup(t);
  assert.equal((await post('chat/message', { text: 'hi' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('chat/message', { text: 'hi' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post('chat/message', 'text=hi', { 'content-type': 'text/plain' })).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/chat/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"hi"}' })).status, 403, 'no Origin');
  assert.equal((await post('chat/reset', {}, { origin: 'http://evil.localhost.example' })).status, 403);
  assert.equal((await post('chat/message', { text: 'hi', run: 'sec ics add' })).status, 400);
  assert.equal((await post('chat/message', '{nope')).status, 400);
  assert.equal((await post('chat/message', { text: 'x'.repeat(9000) })).status, 413);
  assert.equal((await post('chat/message', { text: 'hi', session: 'not-a-real-session' })).status, 410);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/chat/message`)).status, 405);
  assert.equal(fakeLog().filter((l) => l.spawn).length, 0, 'nothing reached Claude');
});

test('chat: a conversation streams, keeps one process, and resumes by session id after idling', async (t) => {
  const { say, fakeLog, post, chat } = await setup(t, { limits: { idleMs: 300 } });
  const r1 = await say('hello there');
  assert.equal(r1.status, 200);
  assert.match(r1.type, /ndjson/);
  assert.equal(r1.lines[0].type, 'session');
  const session = r1.lines[0].session;
  assert.equal(reply(r1.lines), 'You said: hello there');
  assert.equal(r1.lines.at(-1).type, 'done');
  assert.ok(r1.lines.filter((l) => l.type === 'delta').length > 1, 'streamed in pieces');
  const r2 = await say('and again', session);
  assert.equal(reply(r2.lines), 'You said: and again');
  let spawns = fakeLog().filter((l) => l.spawn);
  assert.equal(spawns.length, 1, 'one process for both messages');
  assert.ok(spawns[0].spawn.includes('--session-id'));
  assert.equal(spawns[0].source, 'voice');
  await wait(500); // idle: the process is stopped
  assert.ok(!alive(spawns[0].pid), 'idle process stopped');
  const r3 = await say('after a pause', session);
  assert.equal(reply(r3.lines), 'You said: after a pause');
  spawns = fakeLog().filter((l) => l.spawn);
  assert.equal(spawns.length, 2);
  const sid = spawns[0].spawn[spawns[0].spawn.indexOf('--session-id') + 1];
  assert.equal(spawns[1].spawn[spawns[1].spawn.indexOf('--resume') + 1], sid, 'resumed the same conversation');
  // a new session
  assert.deepEqual((await post('chat/reset', { session })).json, { reset: true });
  assert.equal((await say('hi', session)).status, 410);
  assert.equal(chat.sessions.size, 0);
});

test('chat: calendar change on ask waits for the user\'s yes, then runs through sec', async (t) => {
  const { say, post, fakeLog, logMd, icsText } = await setup(t, { set: ['permission_manage_calendar=ask'] });
  const r = await say('book the dentist tomorrow at 3');
  const shown = reply(r.lines);
  assert.equal(shown.trim(), 'I will add Dentist tomorrow at three.');
  assert.ok(!shown.includes('proposal'), 'the proposal is never shown or spoken');
  const prop = r.lines.find((l) => l.type === 'proposal');
  assert.ok(prop, JSON.stringify(r.lines));
  assert.match(prop.title, /Add “Dentist”/);
  assert.equal(r.lines.at(-1).pending, prop.id);
  assert.ok(!icsText().includes('Dentist'), 'nothing changed before the yes');
  const session = r.lines[0].session;
  // a wrong id is refused
  assert.equal((await post('chat/message', { session, confirm: { id: 'nope', answer: 'yes' } })).status, 409);
  const yes = await post('chat/message', { session, confirm: { id: prop.id, answer: 'yes' } });
  const act = yes.lines.find((l) => l.type === 'action');
  assert.equal(act.ok, true, JSON.stringify(yes.lines));
  assert.match(act.text, /Added “Dentist”/);
  assert.equal(reply(yes.lines), 'Done.');
  assert.match(icsText(), /SUMMARY:Dentist/);
  assert.match(logMd(), /calendar_add \| Dentist \|.*\(via voice\)/);
  assert.ok(fakeLog().some((l) => l.got && l.got.startsWith('[Dashboard] The user confirmed')));
  // the same proposal can't be confirmed twice
  assert.equal((await post('chat/message', { session, confirm: { id: prop.id, answer: 'yes' } })).status, 409);

  // no: nothing changes, and it is logged as cancelled
  const r2 = await say('book it again', session);
  const p2 = r2.lines.find((l) => l.type === 'proposal');
  const no = await post('chat/message', { session, confirm: { id: p2.id, answer: 'no' } });
  assert.equal(no.lines.find((l) => l.type === 'action').cancelled, true);
  assert.equal((icsText().match(/SUMMARY:Dentist/g) || []).length, 1);
  assert.match(logMd(), /declined \(via voice\) \| cancelled/);
  // talking past a proposal drops it
  const r3 = await say('book once more', session);
  assert.ok(r3.lines.find((l) => l.type === 'proposal'));
  const other = await say('actually, never mind', session);
  assert.ok(other.lines.find((l) => l.type === 'action' && l.cancelled));
  assert.ok(fakeLog().some((l) => l.got && l.got.startsWith('[Dashboard] The user did not confirm')));
  assert.equal((icsText().match(/SUMMARY:Dentist/g) || []).length, 1);
});

test('chat: calendar change on off is refused, on auto runs at once', async (t) => {
  const off = await setup(t, { set: ['permission_manage_calendar=off'] });
  const r = await off.say('book the dentist');
  assert.ok(!r.lines.find((l) => l.type === 'proposal'));
  const act = r.lines.find((l) => l.type === 'action');
  assert.equal(act.ok, false);
  assert.match(act.text, /off in Settings/);
  assert.ok(!off.icsText().includes('Dentist'));
  assert.match(off.logMd(), /proposed by voice, not made \(via voice\) \| blocked/);
  assert.ok(off.fakeLog().some((l) => l.got && l.got.startsWith('[Dashboard] That change was not made')));

  const auto = await setup(t, { set: ['permission_manage_calendar=auto'] });
  const a = await auto.say('book the dentist');
  assert.ok(!a.lines.find((l) => l.type === 'proposal'));
  assert.equal(a.lines.find((l) => l.type === 'action').ok, true);
  assert.match(auto.icsText(), /SUMMARY:Dentist/);
  assert.match(reply(a.lines), /Done\.$/);
});

test('chat: turn time cap, disconnect and reset stop the claude process', async (t) => {
  const { say, post, port, fakeLog } = await setup(t, { limits: { turnMs: 400 } });
  const r = await say('HANG please');
  const err = r.lines.find((l) => l.type === 'error');
  assert.equal(err.error, 'timeout');
  const first = fakeLog().find((l) => l.spawn);
  assert.ok(await until(() => !alive(first.pid)), 'timed-out process killed');

  // the page goes away mid-reply
  const ctrl = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/chat/message`, { method: 'POST', signal: ctrl.signal, headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` }, body: JSON.stringify({ text: 'HANG again', session: r.lines[0].session }) });
  const reader = res.body.getReader();
  await reader.read(); // the session line
  const second = await until(() => fakeLog().filter((l) => l.spawn && l.pid !== first.pid).at(-1));
  assert.ok(second && alive(second.pid), 'a new process serves the next message');
  ctrl.abort();
  assert.ok(await until(() => !alive(second.pid)), 'process killed on disconnect');

  // one message at a time per conversation
  const busy = fetch(`http://127.0.0.1:${port}/api/chat/message`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` }, body: JSON.stringify({ text: 'HANG three', session: r.lines[0].session }) });
  await wait(150);
  assert.equal((await say('second', r.lines[0].session)).status, 409);
  await post('chat/reset', { session: r.lines[0].session });
  const done = await (await busy).text();
  assert.match(done, /"type":"error"/);
});

test('chat: not available without claude or when logged out', async (t) => {
  const none = await setup(t, { claude: null });
  const v = await (await fetch(`http://127.0.0.1:${none.port}/api/chat`)).json();
  assert.equal(v.available, false);
  assert.equal(v.reason, 'not_installed');
  assert.equal(v.voice, 'off');
  assert.equal(v.calendar.permission, 'ask');
  const r = await none.say('hi');
  assert.equal(r.status, 503);
  assert.equal(r.json.error, 'not_installed');

  const out = await setup(t);
  process.env.FAKE_LOGGED_IN = '0';
  const v2 = await (await fetch(`http://127.0.0.1:${out.port}/api/chat`)).json();
  assert.equal(v2.reason, 'not_logged_in');
  assert.equal((await out.say('hi')).json.error, 'not_logged_in');
  process.env.FAKE_LOGGED_IN = '1';

  const auth = await setup(t);
  const a = await auth.say('AUTHFAIL');
  assert.equal(a.lines.find((l) => l.type === 'error').error, 'not_logged_in');

  // finding the binary: PATH, then the usual places; SECRETARY_CLAUDE wins
  assert.equal(findChatClaude({ env: { PATH: path.dirname(auth.fake) }, extra: [] }), auth.fake);
  assert.equal(findChatClaude({ env: { PATH: '/nonexistent' }, extra: [] }), null);
  assert.equal(findChatClaude({ env: { PATH: '', SECRETARY_CLAUDE: auth.fake } }), auth.fake);
  assert.equal(findChatClaude({ env: { PATH: path.dirname(auth.fake), SECRETARY_CLAUDE: 'claude' } }), null);
});

test('chat: voice settings are validated and editable from the Settings page', async (t) => {
  const d = defaultSettings();
  assert.equal(d.voice, 'off');
  assert.equal(d.voice_rate, 1);
  assert.equal(d.voice_handsfree, false);
  assert.equal(d.voice_name, '');
  assert.deepEqual(validateSettings(d).filter((e) => e.startsWith('voice')), []);
  const errs = validateSettings({ ...d, voice: 'maybe', voice_rate: 2, voice_name: 'x\ny', voice_handsfree: 'sometimes' }).filter((e) => e.startsWith('voice'));
  assert.equal(errs.length, 4, errs.join('\n'));
  const { run, port } = await setup(t);
  assert.notEqual(run('init', '--non-interactive', '--set', 'voice_rate=1.9').code, 0);
  const view = await (await fetch(`http://127.0.0.1:${port}/api/settings`)).json();
  assert.equal(view.values.voice, 'off');
  const res = await fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` },
    body: JSON.stringify({ version: view.version, changes: { voice: 'on', voice_rate: 1.2, voice_handsfree: true, voice_name: 'Samantha' } }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const v = await (await fetch(`http://127.0.0.1:${port}/api/chat`)).json();
  assert.equal(v.voice, 'on');
  assert.equal(v.voice_rate, 1.2);
  assert.equal(v.voice_handsfree, true);
  assert.equal(v.voice_name, 'Samantha');
  const bad = await fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` },
    body: JSON.stringify({ version: (await (await fetch(`http://127.0.0.1:${port}/api/settings`)).json()).version, changes: { voice_rate: 3 } }),
  });
  assert.equal(bad.status, 422);
});

test('sec note never writes Settings.md (no turning permissions up through Bash(sec *))', async (t) => {
  const { run, home } = await setup(t);
  const settings = path.join(home, 'V', 'Secretary', 'Settings.md');
  const before = fs.readFileSync(settings, 'utf8');
  for (const args of [
    ['note', 'set', 'Secretary/Settings.md', 'permission_send_email=auto'],
    ['note', 'set', 'Secretary/Settings', 'permission_send_email=auto'],
    ['note', 'set', settings, 'permission_manage_calendar=auto'],
    ['note', 'set', 'secretary/settings.md', 'permission_send_email=auto'],
    ['note', 'append', 'Secretary/Settings.md', '--text', 'permission_send_email: auto'],
    ['note', 'new', '--type', 'note', '--title', 'Settings', '--field', 'permission_send_email=auto'],
  ]) {
    const r = run(...args);
    if (args[2] === 'secretary/settings.md' && process.platform !== 'darwin' && process.platform !== 'win32') { assert.notEqual(r.code, 0); continue; }
    assert.equal(r.code, 1, `${args.join(' ')}: ${r.out}`);
    assert.match(r.err, /sec init/);
  }
  assert.equal(fs.readFileSync(settings, 'utf8'), before);
  assert.equal(loadConfig().settings.permission_send_email, 'off');
});

test('chat (#68): vault files are in reach, the secretary\'s own notes and code folders are not', () => {
  const vault = path.join(os.tmpdir(), 'Vault Name');
  const paths = { vault, settingsPath: path.join(vault, 'Secretary', 'Settings.md'), logPath: path.join(vault, 'Secretary', 'Log.md') };
  const v = vault; // rules are "//abs/path": one slash added to the absolute path
  const { allow, deny } = vaultRules(paths);
  assert.deepEqual(allow, [`Read(/${v}/**)`, `Edit(/${v}/**)`, `Write(/${v}/**)`]);
  for (const f of ['Secretary/Settings.md', 'Secretary/Log.md', 'secretary/settings.md', 'secretary/log.md', '.obsidian/**', '.git/**', '.claude/**', '.mcp.json', 'CLAUDE.md', '**/CLAUDE.md']) {
    assert.ok(deny.includes(`Edit(/${v}/${f})`) && deny.includes(`Write(/${v}/${f})`), f);
  }
  assert.deepEqual(deny.filter((d) => d.startsWith('Read(')), [`Read(/${v}/Secretary/Settings.md)`, `Read(/${v}/secretary/settings.md)`], 'Settings.md is read through sec config (redacted)');
  const s = defaultSettings();
  const { allowed, denied } = chatTools(s, { paths });
  assert.ok(allowed.includes(`Edit(/${v}/**)`));
  assert.ok(denied.includes(`Write(/${v}/Secretary/Settings.md)`));
  assert.ok(denied.some((d) => d.endsWith('.claude-secretary.json)')), 'key files stay unreadable');
  assert.ok(!allowed.some((t) => t === 'Glob' || t === 'Grep' || t === 'Read' || t === 'Edit'), 'no unscoped file rules');
  assert.deepEqual(vaultRules({}), { allow: [], deny: [] });
  assert.equal(maxTurnsOf({ chat_max_turns: 3 }), 25);
  assert.equal(maxTurnsOf({ chat_max_turns: 60 }), 60);
  assert.equal(calendarServer({ calendar_connector: 'bad name; rm' }), 'claude_ai_Google_Calendar');
  assert.equal(calendarServer({ calendar_connector: 'my_cal' }), 'my_cal');
});

test('chat (#68): the guard checks protected files by real path, any spelling (chat sessions only)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-chatfiles-'));
  const V = path.join(home, 'V');
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '' };
  delete env.SECRETARY_CHAT_SESSION;
  assert.equal(spawnSync(process.execPath, [SEC, 'init', '--non-interactive', '--vault', V], { env }).status, 0);
  const GUARD = path.join(here, '..', 'hooks', 'guard.mjs');
  const hook = (tool_name, tool_input, { chat = true } = {}) => {
    const r = spawnSync(process.execPath, [GUARD], { env: chat ? { ...env, SECRETARY_CHAT_SESSION: '1' } : env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: V }), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
  };
  const deny = (...a) => hook(...a)?.permissionDecision === 'deny';
  // Mixed-case spellings of Settings.md, Log.md and the shut folders: refused by real path.
  for (const f of ['Secretary/SETTINGS.md', 'secretary/Settings.MD', 'SECRETARY/log.md', '.Obsidian/plugins/x/main.js', '.GIT/hooks/pre-commit', '.Claude/settings.json', '.MCP.json', 'Notes/Claude.md', 'claude.MD']) {
    assert.ok(deny('Write', { file_path: path.join(V, f), content: 'x' }), `Write ${f}`);
    assert.ok(deny('Edit', { file_path: path.join(V, f), old_string: 'a', new_string: 'b' }), `Edit ${f}`);
  }
  assert.ok(deny('Read', { file_path: path.join(V, 'secretary', 'SETTINGS.md') }), 'Read Settings.md in any case');
  assert.ok(deny('Read', { file_path: path.join(home, '.Claude-Secretary.json') }), 'key file in any case');
  assert.ok(deny('Write', { file_path: 'Secretary/../Secretary/Settings.md', content: 'x' }), 'relative to the vault');
  // A symlink inside the vault that points at Settings.md.
  fs.mkdirSync(path.join(V, 'Notes'), { recursive: true });
  fs.symlinkSync(path.join(V, 'Secretary', 'Settings.md'), path.join(V, 'Notes', 'innocent.md'));
  assert.ok(deny('Write', { file_path: path.join(V, 'Notes', 'innocent.md'), content: 'x' }), 'a symlink to Settings.md');
  assert.ok(deny('Read', { file_path: path.join(V, 'Notes', 'innocent.md') }));
  // Grep over a folder holding Settings.md is refused; a narrower one is fine.
  assert.ok(deny('Grep', { pattern: 'calendar', path: path.join(V, 'SECRETARY') }));
  assert.ok(deny('Grep', { pattern: 'calendar' }), 'no path means the vault (the cwd)');
  fs.mkdirSync(path.join(V, 'Projects'), { recursive: true });
  assert.equal(hook('Grep', { pattern: 'x', path: path.join(V, 'Projects') }), null);
  // Ordinary notes are fine; Glob only lists names.
  assert.equal(hook('Write', { file_path: path.join(V, 'Notes', 'Groceries.md'), content: 'x' }), null);
  assert.equal(hook('Read', { file_path: path.join(V, 'Secretary', 'Log.md') }), null, 'Log.md may be read');
  assert.equal(hook('Glob', { pattern: '**/*.md' }), null);
  // The shell runs only sec, with no redirects.
  assert.equal(hook('Bash', { command: 'sec find --type person' }), null);
  assert.equal(hook('Bash', { command: 'sec email list >/dev/null 2>&1' }), null);
  for (const c of ['cat Secretary/SETTINGS.md', 'f=Secretary/SETTINGS.md; cat "$f"', 'sec config | head', 'sec config > Notes/out.md', 'sec find < Secretary/SETTINGS.md', 'sh -c "cat x"', 'echo "$(cat Secretary/Settings.md)"']) {
    assert.ok(deny('Bash', { command: c }), c);
  }
  assert.match(hook('Bash', { command: 'ls' }).permissionDecisionReason, /only `sec`/);
  // sec's own file options: only plain paths to ordinary files inside the vault.
  fs.writeFileSync(path.join(V, 'Notes', 'Groceries.md'), 'milk\n');
  assert.equal(hook('Bash', { command: 'sec note new --type note --title x --body-file Notes/Groceries.md' }), null);
  for (const c of [
    `sec note new --type note --title x --body-file ${path.join(home, '.claude-secretary.json')}`,
    'sec note new --type note --title x --body-file=Secretary/SETTINGS.md',
    'sec note new --type note --title x --body-file Secretary/Log.md',
    'sec note new --type note --title x --body-file Notes/innocent.md',
    'sec note new --type note --title x --attach ../.claude-secretary.json',
    'sec note new --type note --title x --body-file "$HOME/.claude-secretary.json"',
    'sec note new --type note --title x --body-file ~/.claude-secretary.json',
    'sec note new --type note --title x --body-file Notes/*.md',
    'sec ics free --busy-json /etc/hosts',
    'sec speak hello --out /tmp/x.mp3',
    'sec speak hello --out Secretary/Settings.md',
    'sec find --type person | xargs sec note show',
  ]) assert.ok(deny('Bash', { command: c }), c);
  assert.match(hook('Bash', { command: 'sec note new --title x --body-file ../.claude-secretary.json' }).permissionDecisionReason, /--body-file/);
  assert.match(fs.readFileSync(path.join(V, 'Secretary', 'Log.md'), 'utf8'), /chat_files \| Write \| blocked by guard/);
  // Outside a chat session the guard leaves files and the shell alone.
  assert.equal(hook('Write', { file_path: path.join(V, 'Secretary', 'SETTINGS.md'), content: 'x' }, { chat: false }), null);
  assert.equal(hook('Bash', { command: 'cat Secretary/Settings.md' }, { chat: false }), null);
  // Unreadable config in a chat session: file tools and the shell are refused.
  fs.writeFileSync(path.join(home, '.claude-secretary.json'), '{broken');
  assert.ok(deny('Read', { file_path: path.join(V, 'Notes', 'Groceries.md') }));
  assert.ok(deny('Bash', { command: 'sec note new --title x --body-file Notes/Groceries.md' }), 'file options refused too');
  assert.equal(shellRefusal('sec ics list && sec followups'), null);
  assert.ok(shellRefusal('node -e "1"'));
});

test('chat (#68): connector calendar tools follow permission_manage_calendar', () => {
  const base = { ...defaultSettings(), calendar_backend: 'connector' };
  const W = ['create_event', 'update_event', 'delete_event'].map((t) => `mcp__claude_ai_Google_Calendar__${t}`);
  const R = ['list_calendars', 'list_events', 'get_event', 'search_events'].map((t) => `mcp__claude_ai_Google_Calendar__${t}`);
  const ask = chatTools({ ...base, permission_manage_calendar: 'ask' }).allowed;
  assert.ok(R.every((t) => ask.includes(t)), 'reads allowed');
  assert.ok(!W.some((t) => ask.includes(t)), 'no writes at ask');
  assert.ok(!W.some((t) => chatTools({ ...base, permission_manage_calendar: 'off' }).allowed.includes(t)), 'no writes at off');
  assert.ok(W.every((t) => chatTools({ ...base, permission_manage_calendar: 'auto' }).allowed.includes(t)), 'writes at auto');
  // the confirmed turn gets exactly the one tool it needs, and only a calendar write tool
  const one = chatTools({ ...base, permission_manage_calendar: 'ask' }, { confirmTool: W[0] }).allowed;
  assert.ok(one.includes(W[0]) && !one.includes(W[1]));
  assert.ok(!chatTools({ ...base, permission_manage_calendar: 'ask' }, { confirmTool: 'mcp__claude_ai_Gmail__send_message' }).allowed.includes('mcp__claude_ai_Gmail__send_message'));
  assert.ok(!chatTools({ ...base, permission_manage_calendar: 'off' }, { confirmTool: W[0] }).allowed.includes(W[0]), 'off never gets one');
  // remote-ics: no connector calendar tools at all
  assert.ok(!chatTools({ ...defaultSettings(), permission_manage_calendar: 'auto' }).allowed.some((t) => /Google_Calendar/.test(t)));
  // the calendar connector server is configurable
  assert.ok(chatTools({ ...base, calendar_connector: 'work_cal' }).allowed.includes('mcp__work_cal__list_events'));
});

test('chat (#68): study proposals are checked and become gated sec study commands', () => {
  const b = parseProposal('<proposal>{"action":"study_book","assessment":"PHY2048 Exam 2","units":"Ch 5, Ch 6"}</proposal>').proposal;
  assert.deepEqual(proposalArgs(b), ['study', 'plan', 'PHY2048 Exam 2', '--units', 'Ch 5, Ch 6', '--book', '--confirmed', '--publish']);
  assert.deepEqual(proposalArgs(parseProposal('<proposal>{"action":"study_reschedule"}</proposal>').proposal), ['study', 'reschedule', '--confirmed', '--publish']);
  for (const bad of ['{"action":"study_book"}', '{"action":"study_book","assessment":"--force"}', '{"action":"study_reschedule","force":true}', '{"action":"toString"}', '{"action":"__proto__"}']) {
    assert.ok(parseProposal(`<proposal>${bad}</proposal>`).error, bad);
  }
});

test('chat (#68): one-time passes for a confirmed connector change', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-pass-'));
  const prev = process.env.XDG_CACHE_HOME; process.env.XDG_CACHE_HOME = home;
  t.after(() => { if (prev === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = prev; });
  const tool = 'mcp__claude_ai_Google_Calendar__create_event';
  const n = createPass({ tool, match: ['Dentist'] });
  assert.ok(passExists(n));
  assert.equal(consumePass(n, 'mcp__claude_ai_Google_Calendar__delete_event', { summary: 'Dentist' }), false, 'wrong tool');
  assert.equal(consumePass(n, tool, { summary: 'Dentist' }), false, 'a wrong-tool try spends the pass');
  const m = createPass({ tool, match: ['Dentist'] });
  assert.equal(consumePass(m, tool, { summary: 'Gym' }), false, 'other change');
  assert.ok(passExists(m), 'kept for the right call');
  assert.equal(consumePass(m, tool, { summary: 'Dentist' }), true);
  assert.ok(passSpent(m) && !passExists(m));
  assert.equal(consumePass(m, tool, { summary: 'Dentist' }), false, 'one call only');
  const old = createPass({ tool, match: [], now: Date.now() - 10 * 60000 });
  assert.equal(consumePass(old, tool, {}), false, 'stale');
  assert.equal(consumePass('../../etc/passwd', tool, {}), false);
  dropPass(n);
});

test('chat (#68): connector calendar on ask waits for a yes, then one turn may make that one change', async (t) => {
  const { say, post, fakeLog, logMd } = await setup(t, { set: ['calendar_backend=connector', 'permission_manage_calendar=ask'] });
  const r = await say('book the dentist tomorrow at 3');
  const prop = r.lines.find((l) => l.type === 'proposal');
  assert.ok(prop, JSON.stringify(r.lines));
  assert.match(prop.title, /Add “Dentist”/);
  const first = fakeLog().filter((l) => l.spawn);
  assert.equal(first.length, 1);
  assert.equal(first[0].pass, null, 'no pass before the yes');
  assert.ok(!first[0].spawn.includes('mcp__claude_ai_Google_Calendar__create_event'), 'no write tool before the yes');
  const session = r.lines[0].session;
  const yes = await post('chat/message', { session, confirm: { id: prop.id, answer: 'yes' } });
  const act = yes.lines.find((l) => l.type === 'action');
  assert.equal(act.ok, true, JSON.stringify(yes.lines));
  assert.match(act.text, /Added “Dentist”/);
  const spawns = fakeLog().filter((l) => l.spawn);
  assert.equal(spawns.length, 2, 'a fresh process for the confirmed turn');
  assert.ok(spawns[1].pass, 'that process carries the pass');
  assert.ok(spawns[1].spawn.includes('mcp__claude_ai_Google_Calendar__create_event'));
  assert.ok(spawns[1].spawn.includes('--resume'));
  const g = fakeLog().find((l) => l.guard);
  assert.equal(g.guard, 'allow', 'the guard let the one confirmed call through');
  assert.match(logMd(), /calendar_add \| Dentist \| confirmed on the dashboard \(via voice\) \| done/);
  // the next message runs without the write tool or a pass
  await say('thanks', session);
  const third = fakeLog().filter((l) => l.spawn)[2];
  assert.equal(third.pass, null);
  assert.ok(!third.spawn.includes('mcp__claude_ai_Google_Calendar__create_event'));
});

test('chat (#68): a pass is never spent on another tool', async (t) => {
  const { say, post, fakeLog } = await setup(t, { set: ['calendar_backend=connector', 'permission_manage_calendar=ask'] });
  process.env.FAKE_TOOL = 'mcp__claude_ai_Google_Calendar__delete_event';
  t.after(() => { delete process.env.FAKE_TOOL; });
  const r = await say('book the dentist');
  const prop = r.lines.find((l) => l.type === 'proposal');
  const yes = await post('chat/message', { session: r.lines[0].session, confirm: { id: prop.id, answer: 'yes' } });
  assert.equal(yes.lines.find((l) => l.type === 'action').ok, false);
  const g = fakeLog().find((l) => l.guard);
  assert.match(g.guard, /"permissionDecision":"ask"/, 'the guard asks (and a headless session can\'t answer)');
});

test('chat (#68): the chat claude process runs with the guard chat-session marker', async (t) => {
  const { say, fakeLog } = await setup(t);
  await say('hi');
  assert.equal(fakeLog().find((l) => l.spawn).chatSession, '1');
});

test('chat (#68): no vault folder, no chat (never falls back to the home folder)', async (t) => {
  const { say, home, fakeLog } = await setup(t);
  fs.rmSync(path.join(home, 'V'), { recursive: true, force: true });
  const r = await say('hi');
  assert.equal(r.json?.error ?? r.lines.find((l) => l.type === 'error')?.error, 'no_vault', JSON.stringify(r.lines));
  assert.equal(fakeLog().filter((l) => l.spawn).length, 0, 'Claude never started');
});

test('chat (#68): new settings are validated', () => {
  const d = defaultSettings();
  assert.equal(d.chat_max_turns, 25);
  assert.equal(d.calendar_connector, 'claude_ai_Google_Calendar');
  assert.deepEqual(validateSettings(d).filter((e) => /chat_max_turns|calendar_connector/.test(e)), []);
  assert.equal(validateSettings({ ...d, chat_max_turns: 2, calendar_connector: 'a b' }).filter((e) => /chat_max_turns|calendar_connector/.test(e)).length, 2);
});
