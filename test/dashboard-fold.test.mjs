// Less on each dashboard page (#103): folded Settings sections, their one-line states, Today's
// quiet line about the other tabs, and due dates said once. web/lib/*.ts through Node's type
// stripping; skipped on a Node without it (before 22.18). CI runs Node 24.
import test from 'node:test';
import assert from 'node:assert/strict';

const canTs = Boolean(process.features?.typescript);
const fold = canTs ? await import('../web/lib/fold.ts') : null;
const features = canTs ? await import('../web/lib/features.ts') : null;
const glance = canTs ? await import('../web/lib/glance.ts') : null;
const time = canTs ? await import('../web/lib/time.ts') : null;
const opts = { skip: canTs ? false : 'needs Node type stripping (22.18+)' };

const IDS = ['permissions', 'profile', 'calendar', 'voice', 'bank'];

test('fold: the hash opens its section, anything else opens the first', opts, () => {
  assert.deepEqual(fold.initialOpen('#voice', IDS), ['voice']);
  assert.deepEqual(fold.initialOpen('#bank', IDS), ['bank']);
  assert.deepEqual(fold.initialOpen('', IDS), ['permissions']);
  assert.deepEqual(fold.initialOpen('#features', IDS), ['permissions'], 'the old features table is gone');
  assert.deepEqual(fold.initialOpen('#%E0%A4%A', IDS), ['permissions'], 'a malformed hash is ignored');
  assert.deepEqual(fold.initialOpen('#voice', []), []);
  assert.equal(fold.sectionFromHash('#calendar', IDS), 'calendar');
  assert.equal(fold.sectionFromHash('calendar', IDS), 'calendar');
  assert.equal(fold.sectionFromHash('#Calendar', IDS), null);
});

test('fold: settings keys map to the sections that hold them, once each, in order', opts, () => {
  const owner = { name: 'profile', timezone: 'profile', calendar_feeds: 'calendar', tts_provider: 'voice' };
  assert.deepEqual(fold.sectionsOf(['tts_provider', 'name', 'timezone', 'unknown'], owner), ['voice', 'profile']);
  assert.deepEqual(fold.sectionsOf(new Set(['calendar_feeds']), owner), ['calendar']);
  assert.deepEqual(fold.sectionsOf([], owner), []);
});

const base = {
  calendar: { status: 'on', backend: 'remote-ics', feeds: 2, apple: false, file: true, permission: 'ask' },
  email: { status: 'on', inboxes: [{ name: 'main', provider: 'connector' }, { name: 'work', provider: 'resend', key: 'own' }], permission: 'off' },
  bank: { status: 'linked', env: 'sandbox', linked: 1, last_sync: null },
  study: { status: 'off', school: '', term_name: '' },
  engram: { status: 'not_detected' },
  time: { status: 'on', finished: 1 },
  day_plan: { status: 'off', routines: 0 },
  schedule: { scheduler: 'cron', supported: true, wanted: [{ kind: 'morning', time: '07:30', days: 5 }], installed: [], in_sync: false, command: '', remove_command: '' },
};

test('features: each section says its state in a word or two', opts, () => {
  const st = features.sectionStates(base);
  assert.deepEqual(st.calendar, { text: 'calendar file · 2 feeds', tone: 'ok' });
  assert.deepEqual(st.connections, { text: '2 inboxes', tone: 'ok' });
  assert.deepEqual(st.bank, { text: '1 bank linked', tone: 'ok' });
  assert.deepEqual(st.briefings, { text: 'not installed', tone: 'waiting' });
  assert.deepEqual(st.dayplan, { text: 'off', tone: undefined });
  assert.deepEqual(st.time, { text: 'on · 1 block logged', tone: 'ok' });
});

test('features: STATE_SECTIONS lists exactly the sections that get a state (Settings holds their slot)', opts, () => {
  assert.deepEqual([...features.STATE_SECTIONS].sort(), Object.keys(features.sectionStates(base)).sort());
});

test('features: missing pieces read as missing, with the tone that says so', opts, () => {
  const st = features.sectionStates({
    ...base,
    calendar: { ...base.calendar, status: 'not_set_up' },
    email: { status: 'on', inboxes: [{ name: 'work', provider: 'resend', key: 'missing' }], permission: 'off' },
    bank: { status: 'keys_set', env: 'sandbox', linked: 0, last_sync: null },
    day_plan: { status: 'on', routines: 3 },
    schedule: { ...base.schedule, installed: [{ kind: 'morning' }], in_sync: true },
  });
  assert.deepEqual(st.calendar, { text: 'file missing', tone: 'alert' });
  assert.deepEqual(st.connections, { text: 'key missing', tone: 'waiting' });
  assert.deepEqual(st.bank, { text: 'keys set, no bank', tone: 'waiting' });
  assert.deepEqual(st.dayplan, { text: 'on · 3 routines', tone: 'ok' });
  assert.deepEqual(st.briefings, { text: 'installed', tone: 'ok' });
  assert.deepEqual(features.sectionStates({ ...base, email: { status: 'off', inboxes: [], permission: 'off' } }).connections, { text: 'no inbox', tone: undefined });
  assert.equal(features.scheduleState({ ...base.schedule, wanted: [] }).text, 'nothing scheduled');
  assert.equal(features.scheduleState({ ...base.schedule, supported: false }).text, 'no scheduler here');
  assert.equal(features.jobText({ kind: 'triage', time: '12:00', times: ['12:00', '15:00'], days: 5 }), 'inbox triage at 12:00, 15:00');
});

const usd = (n, c) => new Intl.NumberFormat('en-US', { style: 'currency', currency: c }).format(n);
const home = (over = {}) => ({
  spend: { month: '2026-12', currency: 'USD', count: 0, totals_by_currency: {}, categories: [], reimbursable_outstanding: 0 },
  people: { birthdays: [], reconnect: [] },
  invoices: [],
  ...over,
});

test('glance: nothing to say says nothing', opts, () => {
  assert.deepEqual(glance.glance(home(), null, { money: usd }), []);
  assert.deepEqual(glance.glance(home(), { exams: [] }, { money: usd }), []);
});

test('glance: one short item per tab, each a link to it', opts, () => {
  const items = glance.glance(home({
    spend: { month: '2026-12', currency: 'USD', count: 4, totals_by_currency: { USD: 912.4 },
      categories: [{ category: 'food', spent: 260, limit: 300, remaining: 40 }, { category: 'fun', spent: 40, limit: 200, remaining: 160 }, { category: 'rent', spent: 600, limit: null, remaining: null }] },
    people: { birthdays: [], reconnect: [{ path: 'p', name: 'Sam', last_contact: null, due: '2026-12-20', overdue_days: 2 }, { path: 'q', name: 'Ana', last_contact: null, due: '2026-12-21', overdue_days: 0 }] },
  }), { exams: [{ title: 'CS101 midterm', days: 5 }] }, { money: usd });
  assert.deepEqual(items.map((i) => [i.key, i.href, i.text, i.alert]), [
    ['ledger', '/expenses', 'food near the limit', undefined],
    ['study', '/study', '5 days to CS101 midterm', undefined],
    ['people', '/contacts', '2 people to reach this week', undefined],
  ]);
});

test('glance: over budget, overdue invoices, a close exam and a birthday stand out', opts, () => {
  const items = glance.glance(home({
    spend: { month: '2026-12', currency: 'USD', count: 2, totals_by_currency: { USD: 350 }, categories: [{ category: 'food', spent: 350, limit: 300, remaining: -50 }] },
    invoices: [{ path: 'i', title: 'Rent', direction: 'payable', amount: 900, due: '2026-12-01', overdue: true, status: 'open' }],
    people: { birthdays: [{ path: 'p', name: 'Sam', date: '2026-12-20', in_days: 0 }], reconnect: [{ path: 'q', name: 'Ana', last_contact: null, due: '2026-12-21', overdue_days: 0 }] },
  }), { exams: [{ title: 'PHY2048 final', days: 1 }] }, { money: usd });
  assert.deepEqual(items.map((i) => [i.text, i.alert]), [
    ['over budget, mostly food, 1 invoice overdue', true],
    ['1 day to PHY2048 final', true],
    ['Sam’s birthday today, 1 more to reach this week', undefined],
  ]);
  const plain = glance.glance(home({ spend: { month: '2026-12', currency: 'EUR', count: 1, totals_by_currency: { EUR: 42 }, categories: [] } }), { exams: [{ title: 'Quiz', days: 0 }] }, { money: usd });
  assert.deepEqual(plain.map((i) => i.text), ['€42 spent this month', 'Quiz today']);
});

test('glance: a category over its limit is an alert even with the total under', opts, () => {
  const spend = (categories) => ({ month: '2026-12', currency: 'USD', count: 3, totals_by_currency: { USD: 400 }, categories });
  const one = glance.glance(home({ spend: spend([
    { category: 'food', spent: 350, limit: 300, remaining: -50 }, { category: 'rent', spent: 0, limit: 1000, remaining: 1000 },
  ]) }), null, { money: usd });
  assert.deepEqual(one.map((i) => [i.text, i.alert]), [['food over budget', true]]);
  const two = glance.glance(home({ spend: spend([
    { category: 'food', spent: 350, limit: 300, remaining: -50 }, { category: 'fun', spent: 120, limit: 100, remaining: -20 },
    { category: 'travel', spent: 90, limit: 100, remaining: 10 }, { category: 'rent', spent: 0, limit: 1000, remaining: 1000 },
  ]) }), null, { money: usd });
  assert.deepEqual(two.map((i) => [i.text, i.alert]), [['food and fun over budget, travel near the limit', true]]);
  // Exactly at the limit is near, not over.
  const at = glance.glance(home({ spend: spend([{ category: 'food', spent: 300, limit: 300, remaining: 0 }, { category: 'rent', spent: 0, limit: 1000, remaining: 1000 }]) }), null, { money: usd });
  assert.deepEqual(at.map((i) => [i.text, i.alert]), [['food near the limit', undefined]]);
});

test('glance (#122): the budget is a meter with its amount, and still there when nothing needs saying', opts, () => {
  const spend = (categories) => ({ month: '2026-12', currency: 'USD', count: 3, totals_by_currency: { USD: 400 }, categories });
  const calm = glance.glance(home({ spend: spend([{ category: 'food', spent: 100, limit: 400, remaining: 300 }]) }), null, { money: usd });
  assert.deepEqual(calm.map((i) => [i.key, i.text, i.bar]), [['ledger', '', { used: 0.25, amount: '$100 of $400', label: "$100 of this month's $400 budget used, 25%" }]]);
  const over = glance.glance(home({ spend: spend([{ category: 'food', spent: 500, limit: 400, remaining: -100 }]) }), null, { money: usd });
  assert.equal(over[0].bar.used, 1.25);
  assert.equal(over[0].alert, true);
  const none = glance.glance(home({ spend: { month: '2026-12', currency: 'USD', count: 1, totals_by_currency: { USD: 42 }, categories: [] } }), null, { money: usd });
  assert.equal(none[0].bar, undefined, 'no budget, no meter');
});

test('time: a due date is said once, with the day word only when it adds something', opts, () => {
  assert.equal(time.dayAndDate('2027-07-08', '2026-12-20'), 'Jul 8');
  assert.equal(time.dayAndDate('2026-12-21', '2026-12-20'), 'tomorrow (Dec 21)');
  assert.equal(time.dayAndDate('2026-12-20', '2026-12-20'), 'today (Dec 20)');
});
