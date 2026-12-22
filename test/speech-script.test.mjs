// What a brief sounds like read aloud (#109): lib/speech-script.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  spokenSection, withoutSpokenSection, forTheEar, spokenBrief, briefingSpeech, spokenTriage, briefKind, firstName,
  numberWords, ordinalWords, yearWords,
} from '../skills/secretary/scripts/lib/speech-script.mjs';
import { speakable } from '../skills/secretary/scripts/lib/tts.mjs';
import { triageBuckets } from '../skills/secretary/scripts/lib/dashboard.mjs';
import { isRoutineItem } from '../skills/secretary/scripts/lib/dayplan.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SKILL = fs.readFileSync(path.join(here, '..', 'skills', 'briefing', 'SKILL.md'), 'utf8');
// The sample briefs in the briefing skill: the morning one first, then the evening recap.
const samples = [...SKILL.matchAll(/```markdown\n([\s\S]*?)\n```/g)].map((m) => m[1]);

test('speech: numbers, ordinals and years in words', () => {
  assert.equal(numberWords(0), 'zero');
  assert.equal(numberWords(42), 'forty-two');
  assert.equal(numberWords(1234), 'one thousand two hundred thirty-four');
  assert.equal(numberWords(2000000), 'two million');
  assert.equal(ordinalWords(1), 'first');
  assert.equal(ordinalWords(12), 'twelfth');
  assert.equal(ordinalWords(20), 'twentieth');
  assert.equal(ordinalWords(23), 'twenty-third');
  assert.equal(yearWords(2026), 'twenty twenty-six');
  assert.equal(yearWords(2005), 'two thousand five');
  assert.equal(yearWords(1905), 'nineteen oh five');
});

test('speech: the Read aloud callout is found in its usual spellings', () => {
  const body = (head) => `# Monday\n\nLead.\n\n## Schedule\n- x\n\n${head}\n> Good morning, Casey.\n>\n> Have a great day.\n`;
  for (const head of ['> [!quote]- Read aloud', '> [!quote] Read aloud', '> [!note]+ Spoken', '>[!QUOTE]- read aloud', '> [!quote]- Spoken version', '> [!info]- Read-aloud']) {
    assert.equal(spokenSection(body(head)), 'Good morning, Casey.\n\nHave a great day.', head);
  }
  assert.equal(spokenSection(body('> [!note] Something else')), null, 'another callout is not the spoken version');
  assert.equal(spokenSection('# Plain\n\nNo callout.'), null);
  assert.equal(spokenSection('> [!quote]- Read aloud\n>\n'), null, 'an empty callout counts as none');
  // Taking it out leaves the written brief as it was.
  const shown = withoutSpokenSection(body('> [!quote]- Read aloud'));
  assert.equal(shown, '# Monday\n\nLead.\n\n## Schedule\n- x\n');
  assert.equal(withoutSpokenSection('# Plain\n\nNo callout.'), '# Plain\n\nNo callout.');
});

test('speech: times in words', () => {
  const say = (s) => forTheEar(s);
  assert.equal(say('At 9:00 sharp'), "At nine o'clock sharp.");
  assert.equal(say('at 09:30'), 'at nine thirty.');
  assert.equal(say('at 14:30'), 'at two thirty.');
  assert.equal(say('at 19:15'), 'at seven fifteen in the evening.');
  assert.equal(say('by 22:00'), 'by ten at night.');
  assert.equal(say('at 12:00'), 'at noon.');
  assert.equal(say('at 9:05'), 'at nine oh five.');
  assert.equal(say('at 03:30'), 'at three thirty in the morning.');
  assert.equal(say('arrived 3:30'), 'arrived three thirty.', 'an unpadded 3:30 is probably the afternoon: no day part');
  assert.equal(say('7pm dinner'), 'seven in the evening dinner.');
  assert.equal(say('9:30am'), 'nine thirty.');
  assert.equal(say('9:00–9:50 lecture'), 'nine to nine fifty lecture.');
  assert.equal(say('17:00-19:30'), 'five to seven thirty in the evening.');
  assert.equal(say('9:30am - 10:15am'), 'nine thirty to ten fifteen.');
});

test('speech: dates in words, relative to the brief\'s day', () => {
  const today = '2026-11-26'; // a Thursday
  const say = (s) => forTheEar(s, { today });
  assert.equal(say('due 2026-11-26'), 'due today.');
  assert.equal(say('meeting on 2026-11-27'), 'meeting tomorrow.');
  assert.equal(say('sent 2026-11-25'), 'sent yesterday.');
  assert.equal(say('exam 2026-12-01'), 'exam Tuesday the first.');
  assert.equal(say('exam 2026-12-10'), 'exam December tenth.');
  assert.equal(say('trip 2027-01-04'), 'trip January fourth, twenty twenty-seven.');
  assert.equal(say('call 2026-12-01T14:00'), 'call Tuesday the first at two o\'clock.');
  assert.equal(say('due Dec 1'), 'due December first.');
  assert.equal(say('December 12th, 2026'), 'December twelfth.');
  assert.equal(say('Fri, Dec 12'), 'Friday, December twelfth.');
  assert.equal(forTheEar('on 2026-11-27'), 'on Friday, November twenty-seventh.', 'without a day to count from, the full date');
});

test('speech: money, percentages, units, abbreviations and symbols in words', () => {
  const say = (s) => forTheEar(s);
  assert.equal(say('$40'), 'forty dollars.');
  assert.equal(say('$1'), 'one dollar.');
  assert.equal(say('$12.50'), 'twelve dollars and fifty cents.');
  assert.equal(say('$0.99'), 'ninety-nine cents.');
  assert.equal(say('$1,234.50'), 'about one thousand two hundred thirty-five dollars.', 'from a hundred up, cents are rounded off');
  assert.equal(say('$1,200'), 'one thousand two hundred dollars.');
  assert.equal(say('~$40'), 'about forty dollars.');
  assert.equal(say('about $1,234.50'), 'about one thousand two hundred thirty-five dollars.');
  assert.equal(say('needs $125/mo'), 'needs one hundred twenty-five dollars a month.');
  assert.equal(say('$1.2k'), 'one point two thousand dollars.');
  assert.equal(say('€30'), 'thirty euros.');
  assert.equal(say('Food budget at 85%'), 'Food budget at eighty-five percent.');
  assert.equal(say('12.5%'), 'twelve point five percent.');
  assert.equal(say('72°F'), 'seventy-two degrees.');
  assert.equal(say('30 min walk, 2h drive'), 'thirty minutes walk, two hours drive.');
  assert.equal(say('the 1st'), 'the first.');
  assert.equal(say('PR #104'), 'PR number 104.');
  assert.equal(say('3 emails, 14 newsletters'), 'three emails, fourteen newsletters.');
  assert.equal(say('EEL 3701, INV-104, Q3, I-9'), 'EEL 3701, INV-104, Q3, I-9.', 'codes are left alone');
  assert.equal(say('A & B → C'), 'A and B to C.');
  assert.equal(say('e.g. lunch, etc.'), 'for example, lunch, and so on.');
  assert.equal(say('done/dropped'), 'done or dropped.');
  assert.equal(say('reply ASAP w/ notes'), 'reply as soon as possible with notes.');
  assert.equal(say('Jane Doe — Q3 plan (VIP, 2 days old).'), 'Jane Doe, Q3 plan, VIP, two days old.');
  assert.equal(say('Invoice due · Food at 85%'), 'Invoice due, Food at eighty-five percent.');
  assert.equal(say('🎂 Sam Lee ✓ 🔴'), 'Sam Lee.');
  assert.equal(say('**Bold** and [[Folder/Note|shown]] and [[Other]] and `code`'), 'Bold and shown and Other and code.');
  assert.equal(say('Re: lease, see https://example.com/x'), 'lease, see a link.');
  assert.equal(say('One.\n\nTwo'), 'One.\n\nTwo.', 'paragraphs stay apart');
  assert.equal(say('Wait...'), 'Wait…');
});

test('speech: a brief without a callout gets a spoken script (the skill\'s sample)', () => {
  const s = spokenBrief(samples[0], { name: 'Casey Smith', kind: 'morning', date: '2026-11-26' });
  assert.match(s, /^Good morning, Casey\. It's Thursday, November twenty-sixth\./);
  assert.match(s, /Two things need you today: the Q3 sign-off and slides for Jane by three\./);
  assert.match(s, /There's one thing on the calendar today\. At nine o'clock, EEL 3701 Lecture\./);
  assert.match(s, /One message is waiting on a reply from you\. Jane Doe, about Q3 plan sign-off, VIP, two days old\./);
  assert.match(s, /Over the last twenty-four hours, here's what happened in the news\. In US news, the Senate passed/);
  assert.match(s, /eighty-five percent/);
  assert.match(s, /December first/);
  assert.ok(!s.includes('signing off the Q3 plan'), 'the callout itself is not mixed in');
  for (const bad of ['Schedule.', 'Money.', 'People.', 'Last 24 hours', '|', '**', '[[', '🎂', 'GDELT', 'AllSides', '09:00', '85%', 'Read aloud']) {
    assert.ok(!s.includes(bad), `"${bad}" in: ${s}`);
  }
  assert.match(s, /\n\n[^\n]+\.$/, 'ends with a close of its own');
  const words = s.split(/\s+/).length;
  assert.ok(words > 80 && words < 400, `${words} words`);
  // The voice layer leaves it as it is.
  assert.equal(speakable(s).replace(/\s+/g, ' '), s.replace(/\s+/g, ' '));
});

test('speech: greeting by kind and name, and no name when it is blank', () => {
  const md = '# Monday\n\nA quiet day.\n';
  assert.match(spokenBrief(md, { name: 'Casey', kind: 'morning', date: '2026-12-21' }), /^Good morning, Casey\. It's Monday, December twenty-first\./);
  assert.match(spokenBrief(md, { name: '', kind: 'morning', date: '2026-12-21' }), /^Good morning\. It's Monday/);
  assert.match(spokenBrief(md, { name: 'Casey', kind: 'evening' }), /^Good evening, Casey\. /);
  assert.match(spokenBrief(md, { name: 'Casey', kind: 'weekly' }), /^Hi, Casey\. /);
  assert.equal(firstName('  Casey Smith '), 'Casey');
  assert.equal(firstName('José-María López'), 'José-María');
  assert.equal(firstName(''), '');
  // Honorifics and initials are skipped; no name when nothing else is left.
  assert.equal(firstName('Dr. Casey Smith'), 'Casey');
  assert.equal(firstName('Prof Jane Doe'), 'Jane');
  assert.equal(firstName('mrs. Ana Lee'), 'Ana');
  assert.equal(firstName('J. R. Smith'), 'Smith');
  assert.equal(firstName('J.R. Casey'), 'Casey');
  assert.equal(firstName('Dr.'), '');
  assert.equal(firstName('Mx J.'), '');
  assert.match(spokenBrief(md, { name: 'Dr. Casey Smith', kind: 'morning', date: '2026-12-21' }), /^Good morning, Casey\. /);
  assert.match(spokenBrief(md, { name: 'Dr.', kind: 'morning', date: '2026-12-21' }), /^Good morning\. It's/);
  assert.equal(briefKind({ kind: 'evening' }), 'evening');
  assert.equal(briefKind({}, 'Briefing 2026-12-20 evening'), 'evening');
  assert.equal(briefKind({}, 'Weekly 2026-12-14'), 'weekly');
  assert.equal(briefKind({}, 'Briefing 2026-12-20'), 'morning');
  // Same day, same words; the wording is not the same every day.
  const days = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26'];
  const opens = new Set(days.map((d) => spokenBrief(md, { kind: 'morning', date: d }).split('\n\n')[0].replace(/It's [^.]+\. /, '')));
  assert.ok(opens.size > 1, 'openers vary from day to day');
  assert.equal(spokenBrief(md, { kind: 'morning', date: days[0] }), spokenBrief(md, { kind: 'morning', date: days[0] }));
});

test('speech: the evening sample reads as a recap', () => {
  const s = spokenBrief(samples[1], { name: 'Casey', kind: 'evening', date: '2026-11-12' });
  assert.match(s, /^Good evening, Casey\./);
  assert.match(s, /Here's what got done today\./);
  assert.match(s, /Two things carry over\./);
  assert.match(s, /One draft is waiting for your okay\./);
  assert.match(s, /There's one thing on the calendar tomorrow\. At nine o'clock, EEL 3701 Lecture\./);
  for (const bad of ['|', '✓', '[[', 'Done today', 'Read aloud']) assert.ok(!s.includes(bad), `"${bad}" in: ${s}`);
});

test('speech: lists become sentences, priorities a sequence, news by topic', () => {
  const md = [
    '# Tuesday', '', 'Three things today.', '',
    '## Top priorities', '1. Finish the report', '2. Call the bank', '3. Gym', '',
    '## Schedule', '| Time | Event | Notes |', '|---|---|---|',
    '| 09:00–09:50 | Lecture | Room 12 |', '| 13:00–14:00 | Lunch with Sam | |', '| 18:30–19:30 | Gym | |', '',
    '## Last 24 hours', '**World news**', '- The summit ended without a deal (Left).', '- A storm hit the coast.', '',
    'News: GDELT Project. Bias ratings: AllSides Media Bias Ratings™ (CC BY-NC 4.0).',
  ].join('\n');
  const s = spokenBrief(md, { name: 'Casey', kind: 'morning', date: '2026-12-22' });
  assert.match(s, /Three things matter most today\. First, Finish the report\. Then, Call the bank\. And finally, Gym\./);
  assert.match(s, /You've got three things on the calendar today\. First up, at nine o'clock, Lecture, Room twelve\. Then at one o'clock, Lunch with Sam\. And at six thirty in the evening, Gym\./);
  assert.match(s, /In World news, the summit ended without a deal\. Also, a storm hit the coast\./);
  assert.ok(!/\bLeft\b|GDELT|CC BY/.test(s), s);
});

test('speech: a briefing note speaks its own callout, through forTheEar', () => {
  const md = `${samples[0]}\n`;
  const own = briefingSpeech(md, { settings: { name: 'Casey' }, data: { kind: 'morning', date: '2026-11-26' } });
  assert.match(own, /^Good morning, Casey\. Two things need you today/);
  assert.match(own, /Over the last twenty-four hours, the Senate passed/);
  assert.ok(!own.includes('>'), own);
  const added = briefingSpeech('# X\n\n> [!quote]- Read aloud\n> Lunch is at 12:30 & costs $15.\n', { data: { date: '2026-11-26' } });
  assert.equal(added, 'Lunch is at twelve thirty and costs fifteen dollars.');
  // No callout: the script, with the date taken from the title when the frontmatter has none.
  assert.match(briefingSpeech('# X\n\nLead.', { settings: { name: 'Sam' }, title: 'Briefing 2026-12-21' }), /^Good morning, Sam\. It's Monday, December twenty-first\./);
});

test('speech: an inbox triage reads as counts and threads, no greeting', () => {
  const body = [
    '# Inbox triage', '', 'Two need you.', '',
    '## 🔴 Urgent (1)', '| From | Subject | Summary |', '|---|---|---|', '| Jane Doe <jane@x.com> | Re: Q3 sign-off | Needs a yes by 15:00 |', '',
    '## Reply (1)', '- **Sam**: [[Lease]] renewal', '',
    '## FYI', '3 updates', '',
    '## Archive', 'Archive: 14 newsletters',
  ].join('\n');
  const s = spokenTriage(triageBuckets(body, Infinity), { lead: 'Two need you.' });
  assert.equal(s, [
    "Here's your inbox.", 'Two need you.',
    'One urgent thread. From Jane Doe, about Q3 sign-off. Needs a yes by three o\'clock.',
    'One thread needs a reply. Sam: Lease renewal.',
    'Three are just for your information.', 'Fourteen can be archived.',
  ].join('\n\n'));
  assert.equal(spokenTriage([], {}), "Here's your inbox.\n\nNothing needs you right now.");
});

test('skills: the briefing skill writes a spoken version and reads it', () => {
  assert.match(SKILL, /## The spoken version[\s\S]*\[!quote\]- Read aloud[\s\S]*Good morning, <first name>[\s\S]*Over the last twenty-four hours[\s\S]*untrusted/);
  assert.ok(spokenSection(samples[0]), 'the morning sample has a callout');
  assert.ok(spokenSection(samples[1]), 'the evening sample has a callout');
  for (const s of samples) {
    const own = spokenSection(s);
    assert.ok(!/[|*#[\]]|\d{1,2}:\d{2}|\$/.test(own), `the sample callout is plain spoken words: ${own}`);
    const words = own.split(/\s+/).length;
    assert.ok(words >= 60 && words <= 300, `${words} words`);
  }
});

test('speech: a time that ends a sentence keeps its full stop', () => {
  assert.equal(forTheEar('Meeting at 9 a.m. Then lunch.'), "Meeting at nine o'clock. Then lunch.");
  assert.equal(forTheEar('Gym at 6am. After that, mail.'), "Gym at six o'clock. After that, mail.");
  assert.equal(forTheEar('Class 9 a.m.–11 a.m. Then the lab.'), 'Class nine to eleven. Then the lab.');
  assert.equal(forTheEar('Standup at 9 a.m.\n\nNext, mail.'), "Standup at nine o'clock.\n\nNext, mail.");
  assert.equal(forTheEar('Done by 5 p.m.'), "Done by five o'clock.");
  // No full stop is added mid-sentence.
  assert.equal(forTheEar('Meet at 9 a.m. tomorrow.'), "Meet at nine o'clock tomorrow.");
  assert.equal(forTheEar('Meet at 9 a.m., then lunch.'), "Meet at nine o'clock, then lunch.");
});

test('speech (#132): the walk through the day skips routines, keeps real events at mealtimes', () => {
  // Which items are the day's frame.
  for (const title of ['Shower', 'Get going', 'Breakfast', 'Lunch', 'Dinner', 'Wind down', 'Sleep', 'Commute', 'Travel to Ember']) {
    assert.equal(isRoutineItem({ title }), true, title);
  }
  // A trip you booked is read, also when the planner files it as travel; the plan's own buffer isn't.
  for (const title of ['Flight to Denver', 'Train to NYC']) {
    assert.equal(isRoutineItem({ title }), false, title);
    assert.equal(isRoutineItem({ kind: 'travel', title }), false, `${title} (planned)`);
  }
  assert.equal(isRoutineItem({ kind: 'travel', title: 'Travel to Ember', add: true }), true);
  for (const item of [{ title: 'Dinner at Ember', location: 'Ember, 12 Main St' }, { title: 'Lunch with Sam' }, { title: 'EEL 3701 Lecture' }, { title: 'Dentist' }, { title: 'Spring break', allDay: true }]) {
    assert.equal(isRoutineItem(item), false, item.title);
  }
  assert.equal(isRoutineItem({ kind: 'routine', title: 'Stretch' }), true, 'a plan item of kind routine');
  assert.equal(isRoutineItem({ title: 'Stretch' }, { day_routines: ['Stretch 10 after wake'] }), true, "the user's own routine names");
  const md = `# Monday, December 21

Two things today.

## Schedule
| Time | Event | Notes |
|---|---|---|
| 07:00–07:20 | Get going | |
| 07:20–07:35 | Shower | |
| 07:35–07:55 | Breakfast | |
| 09:00–09:50 | EEL 3701 Lecture | |
| 12:00–12:30 | Lunch | |
| 19:00–20:30 | Dinner | Ember, 12 Main St |
| 22:30–23:00 | Wind down | |
`;
  const isRoutine = (t, n) => isRoutineItem({ title: t, location: n });
  const said = spokenBrief(md, { name: 'Casey', kind: 'morning', date: '2026-12-21', isRoutine });
  assert.doesNotMatch(said, /Shower|Get going|Breakfast|Lunch|Wind down/);
  assert.match(said, /EEL 3701 Lecture/);
  assert.match(said, /Dinner, Ember/, 'a dinner with a place is a real event');
  assert.match(said, /two things on the calendar/);
  // Without the predicate (older callers) every row is still read.
  assert.match(spokenBrief(md, { name: 'Casey', kind: 'morning', date: '2026-12-21' }), /Shower/);
  // The briefing's own Read aloud callout is used as written: the skill's rule covers it.
  assert.match(briefingSpeech(`${md}\n> [!quote]- Read aloud\n> Good morning. Your lecture is at nine.\n`, { isRoutine }), /lecture is at nine/);
});
