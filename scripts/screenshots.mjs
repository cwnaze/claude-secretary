#!/usr/bin/env node
// Builds a throwaway demo vault (made-up people, events and money; nothing of yours) and takes the
// README's dashboard screenshots from it into docs/images/.
//
//   node scripts/screenshots.mjs                 # seed, serve, screenshot, clean up
//   node scripts/screenshots.mjs --seed-only     # seed and serve only; prints the URL, Ctrl-C to stop
//   node scripts/screenshots.mjs --port 7499 --theme bronze --mode dark [--out DIR] [--only today,expenses]
//
// Screenshots need Playwright with Chromium on this computer (dev only, not a dependency):
//   npm i --no-save playwright && npx playwright install chromium
//
// It runs in a temporary HOME, so your real ~/.claude-secretary.json, cache and vault are never read
// or written. Run `npm run build:ui` first if web/ changed.

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEC = join(ROOT, 'skills/secretary/scripts/sec.mjs');

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const SEED_ONLY = argv.includes('--seed-only');
const PORT = Number(opt('port', 7499));
const THEME = opt('theme', 'bronze');
const MODE = opt('mode', 'dark');
const OUT = resolve(opt('out', join(ROOT, 'docs/images')));
const ONLY = opt('only', '').split(',').filter(Boolean);

const HOME = mkdtempSync(join(tmpdir(), 'secretary-demo-'));
const VAULT = join(HOME, 'Demo Vault');
mkdirSync(VAULT, { recursive: true });
const env = {
  ...process.env, HOME, USERPROFILE: HOME,
  SECRETARY_CONFIG: join(HOME, '.claude-secretary.json'),
  ENGRAM_CONFIG: join(HOME, 'no-engram.json'),
  SECRETARY_GDELT_API_URL: 'http://127.0.0.1:9/none', // never call GDELT from a demo
  SECRETARY_CLAUDE: join(HOME, 'no-claude'),           // the chat never reaches a real Claude Code
};

function sec(args, input) {
  const r = spawnSync(process.execPath, [SEC, ...args], { env, input, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`sec ${args.join(' ')} → ${r.status}\n${r.stderr}`);
  return r.stdout;
}

// ---- dates relative to today, in the demo's timezone ----
const TZ = 'America/New_York';
const dayStr = (offset = 0) => {
  const d = new Date(Date.now() + offset * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
};
const T = dayStr(0);
const month = T.slice(0, 7);
const at = (hhmm, offset = 0) => `${dayStr(offset)}T${hhmm}`;

// ---- settings ----
sec(['init', '--non-interactive', '--vault', VAULT,
  '--set', 'name=Alex Rivera', '--set', `timezone=${TZ}`,
  '--set', `ui_theme=${THEME}`, '--set', `ui_mode=${MODE}`,
  '--set', 'calendar_backend=remote-ics',
  '--set', `calendar_file=${join(HOME, 'calendar.ics')}`,
  '--set', 'calendar_publish_command=true',
  '--set', 'work_start=08:30', '--set', 'work_end=18:00', '--set', 'hard_stop=22:00',
  '--set', 'news=off', '--set', 'voice=on', '--set', 'time_group_by=prefix',
  '--set', 'study_support=on', '--set', 'school=Demo University', '--set', 'term_name=Spring 2027',
]);

// ---- calendar: a full, believable day ----
const events = [
  ['Breakfast', '07:30', '08:00'],
  ['Deep work: launch plan', '08:30', '10:30'],
  ['Standup', '10:30', '10:45', 'Zoom'],
  ['1:1 with Jordan', '11:00', '11:30', 'Room 4B'],
  ['Lunch', '12:00', '12:45'],
  ['CS 3101 Lecture', '13:00', '14:15', 'Engineering Hall 120'],
  ['Problem set 6', '14:30', '16:00'],
  ['Design review: onboarding', '16:15', '17:00', 'Zoom'],
  ['Gym', '17:30', '18:30'],
  ['Dinner with Sam', '19:00', '20:30', 'Nona’s'],
];
for (const [summary, s, e, loc] of events) {
  sec(['ics', 'add', '--summary', summary, '--start', at(s), '--end', at(e), ...(loc ? ['--location', loc] : []), '--confirmed', '--no-merge']);
}
for (const [summary, s, e, off] of [['CS 3101 Midterm', '10:00', '11:15', 6], ['Dentist', '15:00', '15:45', 2], ['Team offsite planning', '13:00', '14:00', 1]]) {
  sec(['ics', 'add', '--summary', summary, '--start', at(s, off), '--end', at(e, off), '--confirmed', '--no-merge']);
}

// ---- time log: two weeks of blocks, so Time has kinds to compare, then this morning's ----
const history = [
  // [title, planned min, actual min, days ago, start]
  ['Problem set 3', 90, 125, 13, '14:30'], ['Problem set 4', 90, 118, 6, '14:30'], ['Problem set 5', 90, 131, 2, '15:00'],
  ['Deep work: pricing page', 120, 104, 12, '08:30'], ['Deep work: Q1 roadmap', 120, 112, 5, '08:30'], ['Deep work: hiring plan', 120, 98, 1, '08:30'],
  ['Standup', 15, 22, 9, '10:30'], ['Standup', 15, 19, 8, '10:30'], ['Standup', 15, 24, 7, '10:30'],
  ['Inbox zero', 30, 45, 11, '17:00'], ['Inbox zero', 30, 38, 4, '17:00'], ['Inbox zero', 30, 52, 3, '17:00'],
  ['Reading: CS 3101', 60, 55, 10, '20:00'], ['Reading: CS 3101', 60, 49, 6, '20:00'], ['Reading: CS 3101', 60, 63, 2, '20:00'],
];
const addMin = (hhmm, min) => { const [h, m] = hhmm.split(':').map(Number); const t = h * 60 + m + min; return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
for (const [title, planned, actual, ago, start] of history) {
  sec(['time', 'start', title, '--planned', String(planned), '--at', at(start, -ago)]);
  sec(['time', 'finish', title, '--at', at(addMin(start, actual), -ago)]);
}
// This morning's block, 08:34–10:22, moved earlier when the demo runs before then (#125): `--at`
// can't be in the future, so the block ends a few minutes ago at the latest. Before 02:00 there is
// no room for it today and it is left out.
{
  const nowMin = Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date())) * 60
    + Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, minute: '2-digit' }).format(new Date()));
  const end = Math.min(10 * 60 + 22, nowMin - 5);
  const start = end - 108;
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  if (start >= 0) {
    sec(['time', 'start', 'Deep work: launch plan', '--at', at(hhmm(start))]);
    sec(['time', 'finish', 'Deep work: launch plan', '--at', at(hhmm(end))]);
  }
}

// ---- people ----
const people = [
  ['Jordan Lee', 'jordan@example.com', 'Northwind', 'Engineering manager', 'colleague', 14, -3],
  ['Sam Patel', 'sam@example.com', '', '', 'friend', 21, -25],
  ['Priya Shah', 'priya@example.org', 'Contoso', 'Head of Design', 'client', 30, -41],
  ['Maya Chen', 'maya@example.net', 'Demo University', 'TA, CS 3101', 'colleague', 0, -6],
  ['Diego Alvarez', 'diego@example.com', 'Fabrikam', 'Recruiter', 'vendor', 45, -12],
];
for (const [name, email, org, role, rel, cadence, last] of people) {
  sec(['note', 'new', '--type', 'person', '--title', name, '--field', `email=${email}`,
    ...(org ? ['--field', `org=${org}`] : []), ...(role ? ['--field', `role=${role}`] : []),
    '--field', `relationship=${rel}`, '--field', `last_contact=${dayStr(last)}`,
    ...(cadence ? ['--field', `cadence_days=${cadence}`] : [])]);
}

// ---- follow-ups ----
const followups = [
  ['Send launch plan draft to Jordan', 'promise', 'open', 0, 'Jordan Lee'],
  ['Book venue for the offsite', 'todo', 'open', 1, ''],
  ['Contract redlines back from Contoso', 'waiting_on', 'waiting', -2, 'Priya Shah'],
  ['Return library books', 'todo', 'open', -1, ''],
  ['Reply to Diego about the interview loop', 'promise', 'open', 3, 'Diego Alvarez'],
];
for (const [title, kind, status, due, who] of followups) {
  sec(['note', 'new', '--type', 'followup', '--title', title, '--field', `kind=${kind}`, '--field', `status=${status}`,
    '--field', `due=${dayStr(due)}`, ...(who ? ['--field', `counterpart=[[${who}]]`] : [])]);
}

// ---- money: budget with limits and savings goals, this month's expenses ----
// Setup already made a budget note; fill it in rather than make a second one.
const budgetHit = JSON.parse(sec(['find', '--type', 'budget']));
const budgetPath = (Array.isArray(budgetHit) ? budgetHit : budgetHit.notes || [])[0]?.path;
if (budgetPath) {
  sec(['note', 'set', budgetPath, 'limit_food=450', 'limit_groceries=350', 'limit_transport=160',
    'limit_subscriptions=60', 'limit_fun=200', 'limit_shopping=150']);
} else {
  sec(['note', 'new', '--type', 'budget', '--title', 'Budget',
    '--field', 'limit_food=450', '--field', 'limit_groceries=350', '--field', 'limit_transport=160',
    '--field', 'limit_subscriptions=60', '--field', 'limit_fun=200', '--field', 'limit_shopping=150']);
}
sec(['goals', 'new', 'Emergency fund', 'target=3000', 'saved=1450', `start=${dayStr(-150)}`, `due=${dayStr(200)}`, 'priority=1', 'note=Three months of rent']);
sec(['goals', 'new', 'Summer trip', 'target=1400', 'saved=420', `start=${dayStr(-60)}`, 'priority=2',
  `payments=Deposit ${dayStr(40)} 300; Balance ${dayStr(150)} 1100`]);
sec(['goals', 'new', 'New laptop', 'target=1800', 'saved=250', `start=${dayStr(-40)}`, `due=${dayStr(260)}`, 'priority=3']);

const day = (n) => `${month}-${String(n).padStart(2, '0')}`;
const today = Number(T.slice(8, 10));
const expenses = [
  ['Blue Bottle', 6.5, 'food'], ['Trader Joe’s', 64.21, 'groceries'], ['Chipotle', 13.4, 'food'],
  ['Metro card', 40, 'transport'], ['Spotify', 11.99, 'subscriptions'], ['Whole Foods', 88.9, 'groceries'],
  ['Movie night', 32, 'fun'], ['Sweetgreen', 15.25, 'food'], ['Uber', 23.6, 'transport'],
  ['Bookstore', 41.3, 'shopping'], ['Thai Basil', 46.8, 'food'], ['iCloud+', 2.99, 'subscriptions'],
  ['Farmers market', 27.5, 'groceries'], ['Concert tickets', 85, 'fun'], ['Coffee beans', 18, 'groceries'],
];
expenses.forEach(([vendor, amount, category], i) => {
  const d = Math.max(1, Math.min(today, 1 + Math.round(i * (today - 1) / expenses.length)));
  sec(['note', 'new', '--type', 'expense', '--title', `${vendor} ${day(d)}`, '--field', `date=${day(d)}`,
    '--field', `vendor=${vendor}`, '--field', `amount=${amount}`, '--field', 'currency=USD',
    '--field', `category=${category}`, '--field', 'payment=personal card']);
});
sec(['note', 'new', '--type', 'expense', '--title', `Savings transfer ${day(Math.min(today, 2))}`, '--field', `date=${day(Math.min(today, 2))}`,
  '--field', 'vendor=Savings', '--field', 'amount=150', '--field', 'currency=USD', '--field', 'category=savings', '--field', 'goal=Summer trip']);

// ---- inbox: a triage note and a draft held for OK ----
writeFileSync(join(HOME, 'triage.md'), [
  '# Inbox triage', '',
  '## Urgent', '| From | Subject | Why |', '|---|---|---|',
  '| Priya Shah | Contract redlines | Needs your sign-off before Friday |', '',
  '## Reply', '| From | Subject | Draft |', '|---|---|---|',
  '| Jordan Lee | Launch plan timing | [[Re: Launch plan timing]] |',
  '| Diego Alvarez | Interview loop | Suggests Tue or Thu |', '',
  '## Waiting', '| From | Subject | Since |', '|---|---|---|',
  `| Contoso legal | Redlines | ${dayStr(-2)} |`, '',
  '## FYI', '| From | Subject | |', '|---|---|---|',
  '| Demo University | Spring registration opens | |',
  '| GitHub | 3 new reviews | |', '',
  '## Suspicious', '| From | Subject | Why |', '|---|---|---|',
  '| “IT Support” | Password expires today | Look-alike domain, link to a login page |',
].join('\n'));
sec(['note', 'new', '--type', 'triage', '--title', `Triage ${T}T0800`, '--body-file', join(HOME, 'triage.md')]);
sec(['email', 'draft', '--to', 'jordan@example.com', '--subject', 'Re: Launch plan timing', '--stdin'],
  'Hi Jordan,\n\nThursday works. I will send the draft plan tonight so you can read it before we meet.\n\nAlex\n');

// ---- this morning's briefing ----
writeFileSync(join(HOME, 'brief.md'), [
  `# Briefing ${T}`, '',
  'A full day: deep work this morning, the onboarding design review at 4:15, and dinner with Sam at 7.', '',
  '## Today', '- 10:30 Standup, then your 1:1 with Jordan at 11', '- 13:00 CS 3101 lecture, problem set 6 after',
  '- 16:15 Design review: onboarding (Zoom)', '',
  '## Needs you', '- Priya wants the contract redlines signed off before Friday',
  '- Your reply to Jordan about launch timing is drafted, waiting for your OK', '',
  '## Coming up', '- CS 3101 midterm in 6 days: three study blocks booked', '- Dentist in 2 days at 3 PM', '',
  '## Money', '- 52% of this month\'s budget used, groceries close to the limit',
  '- Summer trip deposit due in 40 days: on track',
].join('\n'));
sec(['note', 'new', '--type', 'briefing', '--title', `Briefing ${T}`, '--field', `date=${T}`, '--field', 'kind=morning', '--body-file', join(HOME, 'brief.md')]);

// ---- study: course and an upcoming exam with a plan ----
try { sec(['study', 'courses', 'sync']); } catch { /* fine without */ }
try { sec(['study', 'scan']); } catch { /* fine without */ }
try { sec(['study', 'plan', 'CS 3101 Midterm', '--units', 'Recursion, Linked lists, Trees, Big-O', '--book', '--confirmed']); } catch { /* fine without */ }
try { sec(['study', 'grade', 'CS 3101', 'Quiz 1', '18/20', '--weight', '10']); } catch { /* fine without */ }
try { sec(['study', 'grade', 'CS 3101', 'Homework 1', '47/50', '--weight', '15']); } catch { /* fine without */ }

// ---- serve ----
const server = spawn(process.execPath, [SEC, 'ui', '--port', String(PORT)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
const base = `http://127.0.0.1:${PORT}`;
const cleanup = () => { try { server.kill(); } catch {} rmSync(HOME, { recursive: true, force: true }); };
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(130); });

for (let i = 0; i < 50; i++) {
  try { const r = await fetch(`${base}/api/home`); if (r.ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 200));
}
if (SEED_ONLY) {
  console.log(`Demo dashboard: ${base}/  (demo HOME ${HOME}; Ctrl-C stops it and deletes it)`);
  await new Promise(() => {});
}

// Playwright from this project, or from a folder on NODE_PATH (how the Screenshots workflow passes it).
async function loadPlaywright() {
  try { return await import('playwright'); } catch {}
  for (const dir of (process.env.NODE_PATH || '').split(':').filter(Boolean)) {
    try { return createRequire(join(dir, 'noop.js'))('playwright'); } catch {}
  }
  return null;
}
const pw = await loadPlaywright();
const chromium = pw?.chromium;
if (!chromium) {
  cleanup();
  console.error('Playwright is not installed. Run: npm i --no-save playwright && npx playwright install chromium');
  process.exit(1);
}
mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: MODE === 'light' ? 'light' : 'dark', timezoneId: TZ });
const shots = [
  ['today', '/'], ['expenses', '/expenses'], ['inbox', '/inbox'], ['contacts', '/contacts'],
  ['study', '/study'], ['time', '/time'], ['settings', '/settings'],
];
// Per page: show the part the README talks about.
const prepare = {
  // The spending donut, budget rings and savings goals, below the bank sync panel.
  expenses: async (p) => {
    await p.evaluate(() => {
      const el = [...document.querySelectorAll('h2')].find((h) => /where it went/i.test(h.textContent || ''));
      if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 150);
    });
    await p.waitForTimeout(500);
  },
  // Open one person so the detail side isn't empty.
  contacts: async (p) => {
    const link = p.getByRole('link', { name: /Priya Shah/ }).first();
    if (await link.count()) { await link.click(); await p.waitForTimeout(600); }
  },
};
for (const [name, path] of shots.filter(([n]) => !ONLY.length || ONLY.includes(n))) {
  await page.goto(base + path, { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  await prepare[name]?.(page);
  await page.screenshot({ path: join(OUT, `${name}.png`) });
  console.log(join(OUT, `${name}.png`));
}
await browser.close();
cleanup();
