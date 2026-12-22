// The Inbox mail client (lib/mailbox.mjs): conversations, local mailbox state, gated sends and
// drafts through GET/POST /api/mail*. Resend is mocked on 127.0.0.1; nothing real is ever sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServer, listen } from '../skills/secretary/scripts/lib/server.mjs';
import { loadConfig } from '../skills/secretary/scripts/lib/config.mjs';
import { buildThreads, cleanHtml, snippetOf } from '../skills/secretary/scripts/lib/mailbox.mjs';

process.env.ENGRAM_CONFIG = path.join(os.tmpdir(), `no-engram-${process.pid}.json`);
const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const RKEY = 're_TestKey_abcdefghijklmnop';
const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();

function resendMock() {
  const sent = [];
  const received = [
    { id: 'r1', from: 'Ana <ana@x.co>', to: ['me@my.co'], cc: [], subject: 'Lunch?', created_at: ago(1), message_id: '<m1@x.co>', attachments: [{ id: 'a1', filename: 'menu.pdf', size: 1200, content_type: 'application/pdf', content_disposition: 'attachment' }] },
    { id: 'r0', from: 'Bo <bo@y.co>', to: ['me@my.co'], cc: [], subject: 'Old news', created_at: ago(24 * 30), message_id: '<m0@y.co>', attachments: [] },
  ];
  const outbox = [{ id: 's1', from: 'Me <me@my.co>', to: ['ana@x.co'], subject: 'Re: Lunch?', created_at: ago(0.5), last_event: 'delivered' }];
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.headers.authorization !== `Bearer ${RKEY}`) { res.statusCode = 401; return res.end('{}'); }
      const u = new URL(req.url, 'http://x');
      if (req.method === 'POST' && u.pathname === '/emails') { const p = JSON.parse(b); sent.push(p); return res.end(JSON.stringify({ id: `new${sent.length}` })); }
      if (u.pathname === '/emails/receiving') return res.end(JSON.stringify({ data: received, has_more: false }));
      if (u.pathname === '/emails') return res.end(JSON.stringify({ data: outbox, has_more: false }));
      if (u.pathname === '/emails/receiving/r1/attachments') return res.end(JSON.stringify({ data: [{ id: 'a1', filename: 'menu.pdf', download_url: 'https://cdn.resend.app/a1?sig=1', content_disposition: 'attachment' }] }));
      if (u.pathname === '/emails/receiving/r1') return res.end(JSON.stringify({ ...received[0], text: 'Want to grab lunch?\n\nOn Mon, Bo wrote:\n> hi', html: '<p onclick="x()">Want lunch?</p><script>alert(1)</script><a href="javascript:alert(1)">x</a><img src="https://track.example/p.gif">', headers: { references: '<m-1@x.co>' }, authentication: { spf: 'pass', dkim: 'fail', dmarc: 'pass' } }));
      res.statusCode = 404; res.end(JSON.stringify({ message: 'not found' }));
    });
  });
  return { server, sent };
}

async function setup(t, extra = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-mail-'));
  const m = resendMock();
  const rp = await listen(m.server, 0);
  const env = { HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: path.join(home, '.claude-secretary.json'), SECRETARY_RESEND_API_URL: `http://127.0.0.1:${rp}`, RESEND_API_KEY: RKEY, SECRETARY_SCHEDULER: 'none' };
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const r = spawnSync(process.execPath, [SEC, 'init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'timezone=UTC', '--set', 'email_backend=resend', '--set', 'resend_from=Me <me@my.co>', ...extra.flatMap((x) => ['--set', x])], { env: { ...process.env }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const server = createServer({ uiDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sec-ui-')), getConfig: () => loadConfig() });
  const port = await listen(server, 0);
  const origin = `http://localhost:${port}`;
  const post = async (p, body, headers = {}) => { const res = await fetch(`http://127.0.0.1:${port}/api/mail/${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) }); return { status: res.status, json: await res.json().catch(() => null) }; };
  const get = async (p) => { const res = await fetch(`http://127.0.0.1:${port}${p}`, { redirect: 'manual' }); return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) }; };
  t.after(() => { server.close(); m.server.close(); for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const log = () => fs.readFileSync(path.join(home, 'V', 'Secretary', 'Log.md'), 'utf8');
  return { home, post, get, sent: m.sent, log };
}

test('mailbox: threads group by subject and people; snippets skip quotes; HTML is cleaned', () => {
  const own = ['me@my.co'];
  const g = buildThreads([
    { inbox: 'd', kind: 'received', id: 'a', from: 'ana@x.co', to: ['me@my.co'], subject: 'Lunch', created_at: ago(3) },
    { inbox: 'd', kind: 'sent', id: 'b', from: 'me@my.co', to: ['ana@x.co'], subject: 'Re: Lunch', created_at: ago(2) },
    { inbox: 'd', kind: 'received', id: 'c', from: 'zed@z.co', to: ['me@my.co'], subject: 'Lunch', created_at: ago(1) },
  ], own);
  assert.equal(g.length, 2);
  assert.deepEqual(g.find((x) => x.length === 2).map((m) => m.id), ['a', 'b']);
  assert.equal(snippetOf('Yes!\n\nOn Mon, Ana wrote:\n> lunch?'), 'Yes!');
  const c = cleanHtml('<p onclick="x()">Hi</p><script>bad()</script><a href="javascript:x">l</a><img src="https://t.example/p.gif">');
  assert.ok(!/script|onclick|javascript:/i.test(c.html), c.html);
  assert.match(c.html, /target="_blank"/);
  assert.equal(c.remote_images, 1);
});

test('mailbox: GET /api/mail lists conversations with local state; state changes persist and never send', async (t) => {
  const { get, post, sent } = await setup(t);
  const l = await get('/api/mail');
  assert.equal(l.status, 200);
  assert.equal(l.json.threads.length, 2);
  const lunch = l.json.threads.find((x) => x.subject === 'Lunch?');
  assert.equal(lunch.count, 2, 'the reply joins the conversation');
  assert.equal(lunch.unread, 1, 'new mail starts unread');
  assert.equal(l.json.threads.find((x) => x.subject === 'Old news').unread, 0, 'mail from before the first visit counts as read');
  assert.equal(lunch.attachments, true);

  assert.equal((await post('state', { ids: ['r1'], action: 'nope' })).status, 400);
  assert.equal((await post('state', { ids: ['r1'], action: 'read', extra: 1 })).status, 400);
  assert.equal((await post('state', { ids: ['../x'], action: 'read' })).status, 400);
  assert.equal((await post('state', { ids: ['r1'], action: 'snooze', until: ago(1) })).status, 400, 'snooze must be in the future');
  assert.equal((await post('state', { ids: ['r1'], action: 'read' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('state', { ids: ['r1', 's1'], action: 'star' })).status, 200);
  assert.equal((await post('state', { ids: ['r1', 's1'], action: 'archive' })).status, 200);
  const l2 = await get('/api/mail');
  const t2 = l2.json.threads.find((x) => x.subject === 'Lunch?');
  assert.equal(t2.starred, true);
  assert.equal(t2.in_inbox, false);
  assert.equal(t2.unread, 0, 'archiving reads it');
  assert.equal(l2.json.counts.inbox, 1);
  assert.equal(sent.length, 0);
});

test('mailbox: one message is cleaned for the page; an attachment redirects to its signed link', async (t) => {
  const { get } = await setup(t);
  const m = await get('/api/mail/message?inbox=default&kind=received&id=r1');
  assert.equal(m.status, 200);
  assert.ok(!/<script|onclick|javascript:/i.test(m.json.html));
  assert.equal(m.json.remote_images, 1);
  assert.equal(m.json.authentication.dkim, 'fail');
  assert.equal((await get('/api/mail/message?inbox=default&kind=received&id=../../x')).status, 400);
  assert.equal((await get('/api/mail/message?inbox=nope&kind=received&id=r1')).status, 404);
  const a = await get('/api/mail/attachment?inbox=default&id=r1&att=a1');
  assert.equal(a.status, 302);
  assert.equal(a.headers.get('location'), 'https://cdn.resend.app/a1?sig=1');
});

test('mailbox: sending follows permission_send_email (off 403, ask 428 until confirmed) and logs', async (t) => {
  const off = await setup(t);
  const body = { inbox: 'default', to: ['ana@x.co'], subject: 'Re: Lunch?', text: 'Sure!', reply_to_id: 'r1' };
  assert.equal((await off.post('send', body)).json.error, 'permission_off');
  assert.equal(off.sent.length, 0);

  const ask = await setup(t, ['permission_send_email=ask']);
  const r = await ask.post('send', body);
  assert.equal(r.status, 428);
  assert.equal(ask.sent.length, 0);
  assert.equal((await ask.post('send', { ...body, confirmed: 'yes' })).status, 400);
  assert.equal((await ask.post('send', { ...body, to: ['not an address'], confirmed: true })).status, 400);
  const ok = await ask.post('send', { ...body, confirmed: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ask.sent.length, 1);
  assert.equal(ask.sent[0].from, 'Me <me@my.co>');
  assert.equal(ask.sent[0].headers['In-Reply-To'], '<m1@x.co>', 'replies thread by Message-ID');
  assert.match(ask.sent[0].headers.References, /<m-1@x\.co> <m1@x\.co>/);
  assert.match(ask.log(), /send_email.*ana@x\.co.*from the dashboard inbox/);

  const fwd = await ask.post('send', { inbox: 'default', to: ['bo@y.co'], subject: 'Fwd: Lunch?', text: 'fyi', forward_of: 'r1', include_attachments: true, confirmed: true });
  assert.equal(fwd.status, 200);
  assert.deepEqual(ask.sent[1].attachments, [{ filename: 'menu.pdf', path: 'https://cdn.resend.app/a1?sig=1' }]);
});

test('mailbox: draft-only refuses every send; drafts are vault notes and update in place', async (t) => {
  const { post, sent, home } = await setup(t, ['permission_send_email=auto', 'email_mode=draft_only']);
  const r = await post('send', { inbox: 'default', to: ['ana@x.co'], subject: 'Hi', text: 'x', confirmed: true });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'draft_only');
  assert.equal(sent.length, 0);
  const d = await post('draft', { inbox: 'default', to: ['ana@x.co'], subject: 'Hi there', text: 'First take' });
  assert.equal(d.status, 200, JSON.stringify(d.json));
  const file = path.join(home, 'V', d.json.note);
  assert.match(fs.readFileSync(file, 'utf8'), /First take/);
  const u = await post('draft', { inbox: 'default', to: ['ana@x.co'], subject: 'Hi there', text: 'Second take', path: d.json.note });
  assert.equal(u.status, 200, JSON.stringify(u.json));
  assert.equal(u.json.note, d.json.note);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /Second take/);
  assert.doesNotMatch(text, /First take/);
  assert.match(text, /status: draft/);
  assert.equal((await post('draft', { to: ['ana@x.co'], subject: 'x', text: 'y', nope: 1 })).status, 400);
});
