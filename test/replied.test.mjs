// #75: read sent mail from Resend so triage and briefings stop flagging threads already replied to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { threadStates, normSubject, asksSomething, loggedSends, forwardedTo, forwardedBody } from '../skills/secretary/scripts/lib/replied.mjs';
import { createResend } from '../skills/secretary/scripts/lib/resend.mjs';
import { listen } from '../skills/secretary/scripts/lib/server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEC = path.join(here, '..', 'skills', 'secretary', 'scripts', 'sec.mjs');
const KEY = 're_SentTest_1234567890';

test('replied: subjects, quoted text and logged sends', () => {
  assert.equal(normSubject('RE: Fwd:  Re: Budget  plan'), 'budget plan');
  assert.equal(normSubject('AW: Budget'), 'budget');
  assert.equal(asksSomething('Sounds good, see you then.\n\nOn Tue, Ana wrote:\n> Can you come at 3?'), false);
  assert.equal(asksSomething('Works for me. Should I bring the slides?\n> quoted?'), true);
  assert.equal(asksSomething(''), null);
  const rows = [
    { when: '2026-12-09T11:00', action: 'send_email', target: 'ana@x.co', summary: 'Re: Budget (resend, inbox work re_1)', status: 'done' },
    { when: '2026-12-09T11:05', action: 'send_email', target: 'bo@y.co', summary: 'Hi (resend 2)', status: 'failed (500)' },
  ];
  assert.deepEqual(loggedSends(rows, 'UTC').map((x) => [x.subject, x.to]), [['Re: Budget', ['ana@x.co']]]);
});

test('replied: thread states from sent mail, headers, copies and newer inbound (#75)', () => {
  const inbound = [
    { id: 'a1', inbox: 'work', from: 'Ana <ana@x.co>', to: ['me@work.co'], subject: 'Budget', created_at: '2026-12-09T10:00:00Z', message_id: '<m-a1@x.co>' },
    { id: 'b1', inbox: 'work', from: 'bo@y.co', to: ['me@work.co'], subject: 'Trip', created_at: '2026-12-09T09:00:00Z' },
    { id: 'b2', inbox: 'work', from: 'bo@y.co', to: ['me@work.co'], subject: 'Re: Trip', created_at: '2026-12-09T15:00:00Z' },
    { id: 'c1', inbox: 'work', from: 'cy@z.co', to: ['me@work.co'], subject: 'Lunch', created_at: '2026-12-09T08:00:00Z' },
    { id: 'self', inbox: 'work', from: 'Me <me@work.co>', to: ['cy@z.co'], subject: 'Re: Lunch', created_at: '2026-12-09T08:30:00Z' }, // BCC-to-self copy
    { id: 'd1', inbox: 'work', from: 'dee@q.co', to: ['me@work.co'], subject: 'Contract', created_at: '2026-12-09T08:00:00Z', message_id: '<d1@q.co>' },
    { id: 'e1', inbox: 'work', from: 'eve@q.co', to: ['me@work.co'], subject: 'Hello', created_at: '2026-12-09T08:00:00Z' },
  ];
  const sent = [
    { id: 's-a', from: 'me@work.co', to: ['ana@x.co'], subject: 'RE: budget', created_at: '2026-12-09 11:00:00.000000+00', via: 'resend' },
    { id: 's-b', from: 'me@work.co', to: ['bo@y.co'], subject: 'Re: Trip', created_at: '2026-12-09T12:00:00Z', via: 'resend' }, // before bo wrote again
    { id: 's-d', from: 'me@work.co', to: ['legal@q.co'], subject: 'Fwd: Contract', created_at: '2026-12-09T09:00:00Z', headers: { 'In-Reply-To': '<d1@q.co>' }, via: 'resend' },
    { id: 's-e', from: 'me@work.co', to: ['eve@q.co'], subject: 'Re: Hello', created_at: '2026-12-09T09:00:00Z', in_reply_to: '<other@q.co>', via: 'resend' },
  ];
  const st = Object.fromEntries(threadStates(inbound, sent, { own: ['me@work.co'] }).map((t) => [t.last_inbound_id, t]));
  assert.equal(st.a1.state, 'replied'); assert.equal(st.a1.replied_via, 'resend'); assert.equal(st.a1.reply_id, 's-a');
  assert.equal(st.b2.state, 'needs_reply', 'a newer message brings it back'); assert.equal(st.b2.reopened, true);
  assert.deepEqual(st.b2.ids, ['b2', 'b1']);
  assert.equal(st.c1.state, 'replied'); assert.equal(st.c1.replied_via, 'copy');
  assert.equal(st.d1.state, 'replied', 'matched by In-Reply-To even with another recipient');
  assert.equal(st.e1.state, 'needs_reply', 'headers pointing at another message decide');
  assert.ok(!('self' in st), 'a copy from the user is not a thread to triage');
});

test('replied: forwarded copies of sent replies count (#75 review)', () => {
  const inbound = [
    { id: 'a1', inbox: 'work', from: 'ana@x.co', to: ['me@work.co'], subject: 'Budget', created_at: '2026-12-09T10:00:00Z' },
    // Forwarded with no readable text: only one thread has this subject, so it counts.
    { id: 'fa', inbox: 'work', from: 'me@work.co', to: ['me@work.co'], subject: 'Fwd: Re: Budget', created_at: '2026-12-09T11:00:00Z' },
    { id: 'g1', inbox: 'work', from: 'gus@x.co', to: ['me@work.co'], subject: 'Plans', created_at: '2026-12-09T10:00:00Z' },
    { id: 'h1', inbox: 'work', from: 'hal@y.co', to: ['me@work.co'], subject: 'Plans', created_at: '2026-12-09T10:00:00Z' },
    // Same subject in two threads: the forwarded header block says it went to hal.
    { id: 'fh', inbox: 'work', from: 'me@work.co', to: ['me@work.co'], subject: 'Fwd: Re: Plans', created_at: '2026-12-09T11:00:00Z',
      text: 'FYI\n\n---------- Forwarded message ---------\nFrom: Me <me@work.co>\nDate: Wed, Dec 9, 2026\nSubject: Re: Plans\nTo: Hal <hal@y.co>\n\nSounds good.\n\n> On Wed gus wrote:\n> To: gus@x.co' },
    { id: 'k1', inbox: 'work', from: 'kim@x.co', to: ['me@work.co'], subject: 'Notes', created_at: '2026-12-09T10:00:00Z' },
    { id: 'l1', inbox: 'work', from: 'lou@y.co', to: ['me@work.co'], subject: 'Notes', created_at: '2026-12-09T10:00:00Z' },
    // Same subject in two threads and no text: can't tell which, so neither.
    { id: 'fk', inbox: 'work', from: 'me@work.co', to: ['me@work.co'], subject: 'Fwd: Re: Notes', created_at: '2026-12-09T11:00:00Z' },
  ];
  const st = Object.fromEntries(threadStates(inbound, [], { own: ['me@work.co'] }).map((t) => [t.last_inbound_id, t]));
  assert.equal(st.a1.state, 'replied'); assert.equal(st.a1.replied_via, 'copy');
  assert.equal(st.h1.state, 'replied', 'forwarded To: line names hal');
  assert.equal(st.g1.state, 'needs_reply', 'quoted older To: lines are ignored');
  assert.equal(st.k1.state, 'needs_reply'); assert.equal(st.l1.state, 'needs_reply');
  assert.ok(!('fa' in st) && !('fh' in st), 'copies are not threads');
  assert.deepEqual(forwardedTo('Begin forwarded message:\n\nFrom: Me <me@work.co>\nSubject: Re: X\nDate: today\nTo: "Ana B" <ana@x.co>, bo@y.co\nCc: cy@z.co\n\nhi'), ['ana@x.co', 'bo@y.co', 'cy@z.co']);
  assert.deepEqual(forwardedTo('From: Me <me@work.co>\nSent: Wednesday\nTo: Dee <dee@q.co>\nSubject: Re: X'), ['dee@q.co']);
  assert.deepEqual(forwardedTo('no header here'), []);
  // A forwarded reply's question is in the forwarded part, not the note above it (#75 review).
  assert.equal(forwardedBody('FYI\n\n---------- Forwarded message ---------\nFrom: Me <me@work.co>\nTo: Ana <ana@x.co>\n\nCan you send the numbers by Friday?\n\nOn Mon Ana wrote:\n> ok?').includes('Can you send the numbers by Friday?'), true);
  const asks = Object.fromEntries(threadStates([
    { id: 'q1', inbox: 'work', from: 'ana@x.co', to: ['me@work.co'], subject: 'Numbers', created_at: '2026-12-09T10:00:00Z' },
    { id: 'qb', inbox: 'work', from: 'me@work.co', to: ['ana@x.co'], cc: ['me@work.co'], subject: 'Re: Numbers', created_at: '2026-12-09T11:00:00Z', text: 'Can you send the numbers by Friday?\n\nOn Mon Ana wrote:\n> ok?' },
    { id: 'r1', inbox: 'work', from: 'rae@x.co', to: ['me@work.co'], subject: 'Lunch', created_at: '2026-12-09T10:00:00Z' },
    { id: 'rf', inbox: 'work', from: 'me@work.co', to: ['me@work.co'], subject: 'Fwd: Re: Lunch', created_at: '2026-12-09T11:00:00Z', text: 'Any questions?\n\n---------- Forwarded message ---------\nFrom: Me <me@work.co>\nTo: Rae <rae@x.co>\n\nSounds good, see you then.\n\nOn Mon Rae wrote:\n> lunch?' },
    { id: 's1', inbox: 'work', from: 'sam@x.co', to: ['me@work.co'], subject: 'Plan', created_at: '2026-12-09T10:00:00Z' },
    { id: 'sb', inbox: 'work', from: 'me@work.co', to: ['sam@x.co'], cc: ['me@work.co'], subject: 'Re: Plan', created_at: '2026-12-09T11:00:00Z' },
  ], [], { own: ['me@work.co'] }).map((t) => [t.last_inbound_id, t.reply_asks]));
  assert.equal(asks.q1, true, 'BCC copy that asks: waiting, not done');
  assert.equal(asks.r1, false, 'forwarded copy: the note above it is not the reply');
  assert.equal(asks.s1, undefined, 'no text yet: unknown, never false');
});

test('replied: Resend client reads sent mail from GET /emails', async () => {
  const calls = [];
  const fetch = async (url) => { calls.push(url); return new Response(JSON.stringify({ object: 'list', has_more: false, data: [] }), { status: 200 }); };
  const c = createResend({ key: KEY, fetch, base: 'https://api.test' });
  await c.listSent({ limit: 100, after: 'x1' });
  await c.getSent('s1');
  assert.deepEqual(calls, ['https://api.test/emails?limit=100&after=x1', 'https://api.test/emails/s1']);
  assert.throws(() => c.getSent('../x'));
});

test('CLI email sent/threads and briefing-data use the replied state (#75)', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-replied-'));
  const now = Date.now(); const iso = (minAgo) => new Date(now - minAgo * 60000).toISOString();
  let fullAccess = true;
  const srv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    const u = new URL(req.url, 'http://x');
    if (req.method !== 'GET') { res.statusCode = 405; return res.end('{}'); } // never sends
    if (u.pathname === '/emails/receiving') {
      return res.end(JSON.stringify({ object: 'list', has_more: false, data: [
        { id: 'r1', from: 'Ana <ana@x.co>', to: ['me@work.co'], subject: 'Budget', created_at: iso(120) },
        { id: 'r2', from: 'bo@y.co', to: ['me@work.co'], subject: 'Trip', created_at: iso(90) },
        { id: 'r3', from: 'me@work.co', to: ['cy@z.co'], cc: ['me@work.co'], subject: 'Re: Lunch', created_at: iso(30) },
        { id: 'r4', from: 'cy@z.co', to: ['me@work.co'], subject: 'Lunch', created_at: iso(60) },
        { id: 'r5', from: 'dee@q.co', to: ['me@work.co'], subject: 'Plans', created_at: iso(70) },
        { id: 'r6', from: 'eve@q.co', to: ['me@work.co'], subject: 'Plans', created_at: iso(65) },
        { id: 'r7', from: 'me@work.co', to: ['me@work.co'], subject: 'Fwd: Re: Plans', created_at: iso(20) }, // forwarded sent reply
      ] }));
    }
    if (u.pathname === '/emails') {
      if (!fullAccess) { res.statusCode = 401; return res.end(JSON.stringify({ name: 'restricted_api_key', message: `This API key ${KEY} is restricted to only send emails` })); }
      return res.end(JSON.stringify({ object: 'list', has_more: false, data: [
        { id: 's1', from: 'Me <me@work.co>', to: ['ana@x.co'], subject: 'Re: Budget', created_at: iso(100), message_id: '<s1@work.co>' },
        { id: 's9', from: 'other@work.co', to: ['bo@y.co'], subject: 'Re: Trip', created_at: iso(80) }, // another sender on the same key
      ] }));
    }
    if (u.pathname === '/emails/receiving/r3') return res.end(JSON.stringify({ id: 'r3', text: 'Is noon ok for you?\n\nOn Mon cy wrote:\n> lunch?' }));
    if (u.pathname === '/emails/receiving/r7') return res.end(JSON.stringify({ id: 'r7', text: '---------- Forwarded message ---------\nFrom: Me <me@work.co>\nSubject: Re: Plans\nTo: Dee <dee@q.co>\n\nYes.' }));
    if (u.pathname === '/emails/s1') return res.end(JSON.stringify({ id: 's1', text: 'Sure, does Friday work?\n\nOn Mon Ana wrote:\n> ok' }));
    res.statusCode = 404; res.end('{}');
  });
  const port = await listen(srv, 0);
  t.after(() => srv.close());
  const run = (args) => new Promise((resolve) => {
    const p = spawn(process.execPath, [SEC, ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: '', RESEND_API_KEY: KEY, SECRETARY_RESEND_API_URL: `http://127.0.0.1:${port}` } });
    let o = ''; let e = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { e += d; });
    p.on('close', (code) => { let json = null; try { json = JSON.parse(o); } catch { /* not json */ } resolve({ code, out: o, err: e, json }); });
    p.stdin.end();
  });
  const init = await run(['init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'email_backend=resend', '--set', 'resend_from=Me <me@work.co>', '--set', 'timezone=UTC']);
  assert.equal(init.code, 0, init.err);

  const sent = await run(['email', 'sent']);
  assert.equal(sent.code, 0, sent.err);
  assert.deepEqual(sent.json.emails.map((e) => e.id), ['s1'], 'only mail from this inbox\'s own sender');

  const th = await run(['email', 'threads']);
  assert.equal(th.code, 0, th.err);
  const by = Object.fromEntries(th.json.threads.map((x) => [x.subject, x]));
  assert.equal(by.Budget.state, 'replied'); assert.equal(by.Budget.reply_asks, true);
  assert.equal(by.Trip.state, 'needs_reply');
  assert.equal(by.Lunch.state, 'replied'); assert.equal(by.Lunch.replied_via, 'copy');
  assert.equal(by.Lunch.reply_asks, true, 'a BCC copy is read for a question too');
  const plans = Object.fromEntries(th.json.threads.filter((x) => x.subject === 'Plans').map((x) => [x.from, x.state]));
  assert.deepEqual(plans, { 'dee@q.co': 'replied', 'eve@q.co': 'needs_reply' }, 'the forwarded copy\'s text says it went to dee');
  assert.equal(th.json.needs_reply, 2);

  const ls = await run(['email', 'list']);
  assert.equal(ls.json.emails.find((e) => e.id === 'r3').from_self, true);

  const bd = await run(['briefing-data']);
  assert.equal(bd.code, 0, bd.err);
  assert.deepEqual(bd.json.email_threads.needs_reply.map((x) => x.subject), ['Plans', 'Trip']);
  assert.equal(bd.json.email_threads.replied, 3);

  // A sending-only key: sent mail can't be read, which is a warning (key redacted); copies still count.
  fullAccess = false;
  const lim = await run(['email', 'threads']);
  assert.equal(lim.code, 0, lim.err);
  assert.match(lim.json.warnings[0], /sending-only/);
  assert.ok(!lim.out.includes(KEY));
  assert.equal(Object.fromEntries(lim.json.threads.map((x) => [x.subject, x.state])).Budget, 'needs_reply');
  assert.equal((await run(['email', 'sent'])).code, 1);
});
