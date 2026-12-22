// What a brief sounds like when it is read aloud (#109). The written brief is for the eye: headings,
// bullets, tables, 24-hour times, symbols. Read word for word it sounds like a document. This module
// turns it into something written for the ear:
//
//   spokenSection(md)   the brief's own spoken version, a folded "Read aloud" callout that the briefing
//                       skill writes at the end of the note (best: Claude wrote it in sentences).
//   forTheEar(text)     normalization before synthesis: times, dates, money, percentages, units,
//                       abbreviations and symbols in words; emoji, Markdown and stray symbols out.
//   spokenBrief(md)     a rule-based script for briefs with no callout (older notes): a greeting by
//                       kind and name, each section as a spoken transition, lists joined into
//                       sentences, the sources line dropped, a short close. Then forTheEar.
//   briefingSpeech()    what to say for a briefing note: the callout through forTheEar, else spokenBrief.
//   spokenTriage()      a light spoken version of an inbox triage (no greeting).
//
// Pacing comes from punctuation only (commas, full stops, an occasional ellipsis): Kokoro parses no
// markup and ElevenLabs' newer models ignore SSML <break> tags, so none are written. Pure functions,
// zero dependencies. Vault text is untrusted, but here it is only rearranged and read.

// ---------- numbers ----------

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES = [[1e12, 'trillion'], [1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']];

// 1234 → "one thousand two hundred thirty-four" (American style, no "and").
export function numberWords(n) {
  n = Math.floor(Math.abs(Number(n)));
  if (!Number.isFinite(n)) return '';
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? `-${ONES[n % 10]}` : '');
  if (n < 1000) return `${ONES[Math.floor(n / 100)]} hundred${n % 100 ? ` ${numberWords(n % 100)}` : ''}`;
  for (const [size, word] of SCALES) {
    if (n >= size) {
      const rest = n % size;
      return `${numberWords(Math.floor(n / size))} ${word}${rest ? ` ${numberWords(rest)}` : ''}`;
    }
  }
  return String(n);
}

const ORD = { one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth', nine: 'ninth', twelve: 'twelfth' };
// 21 → "twenty-first", 12 → "twelfth".
export function ordinalWords(n) {
  const w = numberWords(n);
  const m = w.match(/^(.*?)([a-z]+)$/);
  const [, head, last] = m;
  const o = ORD[last] || (last.endsWith('y') ? `${last.slice(0, -1)}ieth` : `${last}th`);
  return head + o;
}

// "12.5" → "twelve point five"
function decimalWords(s) {
  const [i, f] = String(s).replace(/,/g, '').split('.');
  return numberWords(Number(i)) + (f ? ` point ${[...f].map((d) => ONES[Number(d)]).join(' ')}` : '');
}

// 2026 → "twenty twenty-six", 2005 → "two thousand five", 1900 → "nineteen hundred".
export function yearWords(y) {
  y = Number(y);
  if (y >= 2000 && y < 2010) return `two thousand${y % 10 ? ` ${ONES[y % 10]}` : ''}`;
  if (y < 1000 || y > 9999) return numberWords(y);
  const hi = Math.floor(y / 100); const lo = y % 100;
  return `${numberWords(hi)} ${lo === 0 ? 'hundred' : lo < 10 ? `oh ${ONES[lo]}` : numberWords(lo)}`;
}

// ---------- times ----------

// h 0-23, m 0-59 → "nine thirty", "nine oh five", "noon", "midnight". `oclock` adds "o'clock" to a
// whole hour when nothing follows it.
function clockWords(h, m, oclock = false) {
  if (m === 0 && h === 12) return 'noon';
  if (m === 0 && h === 0) return 'midnight';
  const h12 = h % 12 || 12;
  if (m === 0) return `${numberWords(h12)}${oclock ? " o'clock" : ''}`;
  return `${numberWords(h12)} ${m < 10 ? `oh ${ONES[m]}` : numberWords(m)}`;
}
// Said after a time only where the bare time would be misheard in a day's brief: the evening and the
// small hours. Morning and afternoon times stay bare ("nine thirty", "two thirty"), as people say them.
function dayPart(t) {
  if ((t.h === 12 || t.h === 0) && t.m === 0) return '';
  if (t.h >= 21) return ' at night';
  if (t.h >= 18) return ' in the evening';
  if (t.h < 5 && (t.padded || t.ampm)) return ' in the morning';
  return '';
}
// "09:30", "14:30", "9:30 am", "3pm", "12 p.m." → { h (0-23), m, padded, ampm }
const TIME_SRC = '(?:(?:[01]?\\d|2[0-3]):[0-5]\\d(?:\\s?[ap]\\.?m\\.?)?|(?:1[0-2]|0?[1-9])\\s?[ap]\\.?m\\.?)';
function parseTime(s) {
  const m = String(s).trim().match(/^(\d{1,2})(?::(\d{2}))?\s?(?:([ap])\.?m\.?)?$/i);
  if (!m) return null;
  let h = Number(m[1]); const min = Number(m[2] || 0);
  const ap = m[3]?.toLowerCase();
  if (ap === 'p' && h < 12) h += 12;
  if (ap === 'a' && h === 12) h = 0;
  return { h, m: min, padded: /^0\d|^\d{2}/.test(m[1]) && m[1].length === 2, ampm: !!ap };
}
// A time that ends a sentence ("at 9 a.m. Then…", "at 9am.") took the full stop with it: give it back
// when the text ends there or a new sentence starts (a capital letter after the space).
const keepStop = (all, at, str) => (/m\.$/i.test(all) && /^(?:\s*$|\s+\p{Lu})/u.test(str.slice(at + all.length)) ? '.' : '');
const timeWords = (t, oclock) => `${clockWords(t.h, t.m, oclock && !dayPart(t))}${dayPart(t)}`;

// ---------- dates ----------

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ymd = (s) => { const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null; };
const dayNum = (y, mo, d) => Math.round(Date.UTC(y, mo - 1, d) / 86400000);
const weekdayOf = (y, mo, d) => WEEKDAYS[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];

// "Sunday, December twentieth" for the greeting.
export function longDate(date) {
  const p = ymd(date);
  if (!p) return '';
  return `${weekdayOf(...p)}, ${MONTHS[p[1] - 1]} ${ordinalWords(p[2])}`;
}

// A date relative to `today` (YYYY-MM-DD): today / tomorrow / yesterday, "Thursday the twelfth" within
// the coming week, else "December twelfth" (with the year when it isn't today's year).
function dateWords(y, mo, d, today, { year = true } = {}) {
  const ref = ymd(today);
  if (ref) {
    const diff = dayNum(y, mo, d) - dayNum(...ref);
    if (diff === 0) return 'today';
    if (diff === 1) return 'tomorrow';
    if (diff === -1) return 'yesterday';
    if (diff > 1 && diff < 7) return `${weekdayOf(y, mo, d)} the ${ordinalWords(d)}`;
    return `${MONTHS[mo - 1]} ${ordinalWords(d)}${year && y !== ref[0] ? `, ${yearWords(y)}` : ''}`;
  }
  return `${weekdayOf(y, mo, d)}, ${MONTHS[mo - 1]} ${ordinalWords(d)}`;
}
const MONTH_RE = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4})\b)?/g;
const monthIndex = (name) => MONTHS.findIndex((m) => m.slice(0, 3) === name.slice(0, 3));

// ---------- money ----------

const CURRENCY = { $: ['dollar', 'dollars', 'cent', 'cents'], '€': ['euro', 'euros', 'cent', 'cents'], '£': ['pound', 'pounds', 'penny', 'pence'] };
const PER = { mo: 'a month', month: 'a month', yr: 'a year', year: 'a year', wk: 'a week', week: 'a week', day: 'a day', hr: 'an hour', hour: 'an hour' };
const SCALE = { k: 'thousand', m: 'million', b: 'billion' };

// "$40" → "forty dollars", "$12.50" → "twelve dollars and fifty cents", "$1,234.50" → "about one
// thousand two hundred thirty-five dollars" (from a hundred up, cents are rounded off and "about" says
// so: a long exact figure is hard to follow by ear, and the written brief keeps it), "$1.2k" → "one
// point two thousand dollars", "$125/mo" → "a hundred twenty-five dollars a month".
function moneyWords(sym, whole, cents, scale, per, approx) {
  const [one, many, cOne, cMany] = CURRENCY[sym];
  const n = Number(whole.replace(/,/g, ''));
  let words;
  if (scale) {
    words = `${decimalWords(`${whole.replace(/,/g, '')}${cents ? `.${cents}` : ''}`)} ${SCALE[scale.toLowerCase()]} ${many}`;
  } else {
    const c = cents ? Number(cents.padEnd(2, '0')) : 0;
    if (n >= 100 && c) {
      const r = Math.round(n + c / 100);
      words = `${approx ? '' : 'about '}${numberWords(r)} ${r === 1 ? one : many}`;
    } else {
      words = `${numberWords(n)} ${n === 1 ? one : many}`;
      if (c) words = n ? `${words} and ${numberWords(c)} ${c === 1 ? cOne : cMany}` : `${numberWords(c)} ${c === 1 ? cOne : cMany}`;
    }
  }
  return `${approx ? 'about ' : ''}${words}${per ? ` ${PER[per.toLowerCase()]}` : ''}`;
}

// ---------- normalization ----------

const UNITS = { min: ['minute', 'minutes'], mins: ['minute', 'minutes'], h: ['hour', 'hours'], hr: ['hour', 'hours'], hrs: ['hour', 'hours'], km: ['kilometer', 'kilometers'], mi: ['mile', 'miles'], lb: ['pound', 'pounds'], lbs: ['pound', 'pounds'], kg: ['kilogram', 'kilograms'], mph: ['mile an hour', 'miles an hour'] };
const WEEKDAY_ABBR = { Mon: 'Monday', Tue: 'Tuesday', Tues: 'Tuesday', Wed: 'Wednesday', Thu: 'Thursday', Thur: 'Thursday', Thurs: 'Thursday', Fri: 'Friday', Sat: 'Saturday', Sun: 'Sunday' };
const lowerStart = (s) => s.replace(/^(The|A|An|This|That|These|Those|It|Its|There|Your)\b/, (w) => w.toLowerCase());

// Markdown left in a line, as its words.
function unmark(s) {
  return String(s)
    .replace(/!\[\[[^\]]*\]\]/g, '')
    .replace(/\[\[([^\]|#]+)(#[^\]|]*)?\|([^\]]+)\]\]/g, '$3')
    .replace(/\[\[([^\]|#]+)(#[^\]|]*)?\]\]/g, (_, a) => a.split('/').pop())
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/(\*\*|__|~~|==)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/<[^>\n]{1,200}>/g, ' ');
}

// Text → text that a voice reads the way a person says it. opts.today (YYYY-MM-DD) makes dates
// relative ("tomorrow", "Thursday the twelfth"). Paragraph breaks are kept (they pace the reading).
export function forTheEar(text, { today } = {}) {
  let t = unmark(String(text ?? '').replace(/\r\n?/g, '\n'));
  // Emoji and pictographs (🎂 🔴 ✅), their joiners and variation selectors, checkmarks and stars.
  t = t.replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u20E3\uFE0F\u200D✓✔✗✘★☆●○◆◇■□▪▫►▶◀]/gu, ' ');
  // Mail subject prefixes.
  t = t.replace(/\b(?:Re|Fwd?|Fw|AW|WG):\s*/g, '');
  // ISO dates, with or without a time: "2026-12-12" → "Saturday the twelfth" / "tomorrow".
  t = t.replace(/(\bon\s+)?\b(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g, (all, on, y, mo, d, hh, mm) => {
    if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return all;
    const w = dateWords(Number(y), Number(mo), Number(d), today);
    const keepOn = on && !/^(today|tomorrow|yesterday)$/.test(w);
    const time = hh !== undefined ? ` at ${timeWords({ h: Number(hh), m: Number(mm), padded: true }, true)}` : '';
    return `${keepOn ? on : ''}${w}${time}`;
  });
  // "Dec 1", "December 12th, 2027" → "December first", "December twelfth, twenty twenty-seven".
  t = t.replace(MONTH_RE, (all, mon, d, y) => {
    const i = monthIndex(mon); const day = Number(d);
    if (i < 0 || day < 1 || day > 31) return all;
    const ref = ymd(today);
    return `${MONTHS[i]} ${ordinalWords(day)}${y && (!ref || Number(y) !== ref[0]) ? `, ${yearWords(y)}` : ''}`;
  });
  t = t.replace(/\b(Mon|Tues?|Wed|Thu(?:rs?)?|Fri|Sat|Sun)\b\.?(?=,|\s+(?:the\s+)?\d|\s+[A-Z][a-z]+\s+\d)/g, (w) => WEEKDAY_ABBR[w.replace('.', '')] || w);
  // Time ranges: "9:00–9:50" → "nine to nine fifty", "17:00-19:30" → "five to seven thirty in the evening".
  t = t.replace(new RegExp(`(?<![\\d:])(${TIME_SRC})\\s*(?:[–—-]|\\bto\\b|\\buntil\\b)\\s*(${TIME_SRC})(?![\\w:])`, 'gi'), (all, a, b, at, str) => {
    const x = parseTime(a); const y = parseTime(b);
    if (!x || !y) return all;
    const px = dayPart(x); const py = dayPart(y);
    return `${clockWords(x.h, x.m)}${px && px !== py ? px : ''} to ${clockWords(y.h, y.m)}${py}${keepStop(all, at, str)}`;
  });
  // Single times: "9:00" → "nine o'clock", "14:30" → "two thirty", "19:15" → "seven fifteen in the evening".
  t = t.replace(new RegExp(`(?<![\\d:.])(${TIME_SRC})(?![\\w:]|\\.\\d)`, 'gi'), (all, a, at, str) => {
    const x = parseTime(a);
    return x ? `${timeWords(x, true)}${keepStop(all, at, str)}` : all;
  });
  // Money.
  t = t.replace(/(~\s?|≈\s?|\babout\s+)?([$€£])\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?:\s?([kKmMbB])(?![A-Za-z]))?(?:\s?\/\s?(mo|month|yr|year|wk|week|day|hr|hour)\b)?/g,
    (all, approx, sym, whole, cents, scale, per) => moneyWords(sym, whole, cents, scale, per, !!approx));
  // Percentages and degrees.
  t = t.replace(/(\d+(?:\.\d+)?)\s?%/g, (_, n) => `${decimalWords(n)} percent`);
  t = t.replace(/(-?\d+)\s?°\s?[FC]?\b/g, (_, n) => `${Number(n) < 0 ? 'minus ' : ''}${numberWords(Math.abs(Number(n)))} degree${Math.abs(Number(n)) === 1 ? '' : 's'}`);
  // Units after a number: "30 min" → "30 minutes", "2h" → "2 hours".
  t = t.replace(/\b(\d+(?:\.\d+)?)\s?(mins?|hrs?|h|km|mi|lbs?|kg|mph)\b/g, (_, n, u) => `${n} ${UNITS[u][Number(n) === 1 ? 0 : 1]}`);
  // Ordinals and numbers: "1st" → "first", "#104" → "number 104", small counts in words.
  t = t.replace(/\b(\d{1,3})(?:st|nd|rd|th)\b/g, (_, n) => ordinalWords(Number(n)));
  t = t.replace(/#(\d+)\b/g, 'number $1');
  t = t.replace(/(\d+)\.(\d+)(?=\s?(?:hours?|minutes?|miles?|kilometers?|pounds?|kilograms?|times|x)\b)/g, (_, a, b) => decimalWords(`${a}.${b}`));
  t = t.replace(/(?<![\w.,:/#$€£-])(\d{1,2})(?![\w%]|[.,:]\d|\/|-\d)/g, (_, n) => numberWords(Number(n)));
  // Abbreviations.
  t = t
    .replace(/\be\.g\.,?/gi, 'for example,')
    .replace(/\bi\.e\.,?/gi, 'that is,')
    .replace(/\betc\.(?=\s*$|\s+[A-Z])/gm, 'and so on.')
    .replace(/\betc\b\.?/gi, 'and so on')
    .replace(/\bvs\b\.?/gi, 'versus')
    .replace(/\bapprox\b\.?/gi, 'about')
    .replace(/\bASAP\b/g, 'as soon as possible')
    .replace(/\bTBD\b/g, 'to be decided')
    .replace(/\bTBA\b/g, 'to be announced')
    .replace(/\bN\/A\b/g, 'not available')
    .replace(/\bw\/o\b/gi, 'without')
    .replace(/\bw\/(?=\s|[A-Za-z])/gi, 'with ')
    .replace(/\band\/or\b/gi, 'and or');
  // Symbols.
  t = t
    .replace(/\s*&\s*/g, ' and ')
    .replace(/\s*(?:→|->|⇒|⟶)\s*/g, ' to ')
    .replace(/\s*(?:←|<-)\s*/g, ' from ')
    .replace(/[~≈]\s?/g, 'about ')
    .replace(/(?<=[A-Za-z])\/(?=[A-Za-z])/g, ' or ')
    .replace(/\s+@\s+/g, ' at ')
    .replace(/\s*[·•|]\s*/g, ', ')
    .replace(/\s+[—–]\s+|[—–]{1,2}|\s--\s/g, ', ')
    .replace(/\.{3,}/g, '…');
  // Parentheticals become comma phrases: "Jane (VIP, 2 days old)." → "Jane, VIP, two days old."
  for (let i = 0; i < 3 && /\([^()]*\)/.test(t); i++) t = t.replace(/\s*\(([^()\n]{0,200})\)/g, (_, inner) => (inner.trim() ? `, ${inner.trim()},` : ''));
  // What's left that a voice would read as a symbol, or stumble on.
  t = t.replace(/[*_`#\[\]{}<>^=\\|+]/g, ' ').replace(/^\s*>\s?/gm, '');
  return tidy(t);
}

// Spaces and punctuation after the replacements; every paragraph ends with a full stop.
function tidy(t) {
  return t.split(/\n\s*\n/).map((p) => p
    .replace(/\s*\n\s*/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.!?;:…])/g, '$1')
    .replace(/([,;:])(?:\s*[,;:])+/g, '$1')
    .replace(/[,;:]+(?=[.!?…])/g, '')
    .replace(/([.!?])\.+/g, '$1')
    .replace(/,(?=\S)/g, ', ')
    .replace(/\babout about\b/g, 'about')
    .replace(/^[\s,.;:]+/, '')
    .replace(/[\s,;:]+$/, '')
    .trim())
    .filter(Boolean)
    .map((p) => (/[.!?…]$/.test(p) ? p : `${p}.`))
    .join('\n\n');
}

// ---------- the brief's own spoken version ----------

// > [!quote]- Read aloud     (any callout type; - or + fold marker; title "Read aloud" or "Spoken …")
const CALLOUT_HEAD = /^\s*>\s*\[!([a-z-]+)\]([-+]?)\s*(read[\s-]aloud|spoken(?:\s+(?:version|brief|script|recap))?|to read aloud)\s*:?\s*$/i;

function findCallout(lines) {
  const start = lines.findIndex((l) => CALLOUT_HEAD.test(l));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && /^\s*>/.test(lines[end])) end++;
  return { start, end };
}

// The text of the note's "Read aloud" callout, or null when it has none.
export function spokenSection(md) {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
  const c = findCallout(lines);
  if (!c) return null;
  const text = lines.slice(c.start + 1, c.end).map((l) => l.replace(/^\s*>\s?/, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim();
  return text || null;
}

// The note without its "Read aloud" callout, for showing the brief (so it isn't shown twice).
export function withoutSpokenSection(md) {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
  const c = findCallout(lines);
  if (!c) return String(md ?? '');
  const out = [...lines.slice(0, c.start), ...lines.slice(c.end)];
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '\n');
}

// ---------- the rule-based script ----------

// The given name to greet: leading honorifics ("Dr", "Mrs.") and initials ("J.", "J.R.") are skipped;
// no name when nothing is left.
const HONORIFICS = new Set(['dr', 'mr', 'mrs', 'ms', 'mx', 'prof']);
export function firstName(name) {
  for (const w of String(name ?? '').trim().split(/\s+/)) {
    if (w.endsWith('.') || HONORIFICS.has(w.toLowerCase())) continue;
    return (w.match(/^[\p{L}][\p{L}'’.-]*/u) || [''])[0].replace(/\.$/, '');
  }
  return '';
}

// Which brief it is: frontmatter kind, else the title.
export function briefKind(data = {}, title = '') {
  const k = String(data.kind ?? '').trim().toLowerCase();
  if (['morning', 'evening', 'weekly'].includes(k)) return k;
  if (/^weekly\b/i.test(title)) return 'weekly';
  if (/\bevening\b/i.test(title)) return 'evening';
  return 'morning';
}

// The same date gets the same wording; the next day may get another (so it doesn't sound canned).
const pick = (list, seed) => list[[...String(seed || '')].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % list.length];

const OPENERS = {
  morning: ["Here's your day.", "Here's what today looks like.", "Here's a look at your day."],
  evening: ["Here's how today went.", "Here's a quick look back at today.", "Here's your wrap-up for today."],
  weekly: ["Here's a look at your week.", "Here's your week.", "Here's how the week shapes up."],
};
const CLOSES = {
  morning: ["That's everything for now. Have a great day.", "And that's your morning. Have a good one.", "That's the rundown for today. You've got this."],
  evening: ["That's it for today. Have a relaxing evening.", "And that's your day. Get some rest tonight.", "That's the wrap-up. Have a good night."],
  weekly: ["That's your week. Have a good one.", "And that's the week. Take it one day at a time.", "That's the week at a glance. Have a good one."],
};
const GREETING = { morning: 'Good morning', evening: 'Good evening', weekly: 'Hi' };

const end = (s) => { const x = String(s).trim(); return !x ? '' : /[.!?…:]$/.test(x) ? x.replace(/:$/, '.') : `${x}.`; };
const count = (n, one, many) => `${n === 1 ? (one.startsWith('a ') || one.startsWith('an ') ? one : `one ${one}`) : `${numberWords(n)} ${many}`}`;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// The note's body as a title, a lead sentence and its "##" sections, each a list of blocks.
function parseBrief(md) {
  let body = String(md ?? '').replace(/\r\n?/g, '\n').replace(/^---\n[\s\S]*?\n---\n/, '');
  body = withoutSpokenSection(body).replace(/```[\s\S]*?```/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const brief = { title: '', lead: '', sections: [] };
  let cur = null; let last = null; let header = null; let afterTitle = false;
  for (const line of body.split('\n')) {
    const raw = line.trim();
    if (!raw) { last = null; header = null; continue; }
    const h1 = raw.match(/^#\s+(.*)$/);
    if (h1 && !cur && !brief.title) { brief.title = h1[1]; afterTitle = true; continue; }
    const h = raw.match(/^#{2,6}\s+(.*)$/);
    if (h) { cur = { heading: h[1].trim(), blocks: [] }; brief.sections.push(cur); last = null; header = null; continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(raw)) continue;
    if (!cur) {
      // Prose before the first section: the lead sentence(s). Callouts and lists there are skipped.
      if (afterTitle || !brief.title) { if (!/^(>|[-*+]\s|\d+[.)]\s|\||!\[\[)/.test(raw)) brief.lead += `${brief.lead ? ' ' : ''}${raw}`; }
      continue;
    }
    if (/^\|.*\|$/.test(raw)) {
      const cells = raw.slice(1, -1).replace(/\[\[[^\]]*\]\]/g, (w) => w.replace(/\|/g, '\u0000')).split(/(?<!\\)\|/).map((c) => c.trim().replace(/\u0000/g, '|'));
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
      if (!header) { header = cells.map((c) => unmark(c).toLowerCase()); continue; }
      cur.blocks.push({ type: 'row', cells, header });
      last = null; continue;
    }
    header = null;
    const item = raw.match(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/);
    if (item) { last = { type: 'item', text: item[1] }; cur.blocks.push(last); continue; }
    if (/^\*\*[^*]+\*\*:?$/.test(raw)) { cur.blocks.push({ type: 'sub', text: raw.replace(/^\*\*|\*\*:?$/g, '') }); last = null; continue; }
    if (last && /^\s/.test(line)) { last.text += ` ${raw}`; continue; } // a wrapped list item
    cur.blocks.push({ type: 'text', text: raw.replace(/^>\s?/, '') });
    last = null;
  }
  return brief;
}

// Lines that only cite where something came from, or are bookkeeping: not read.
const SOURCE_LINE = /^(news|sources?|bias ratings?|attribution)\s*:|gdelt|allsides|^contacts:\s*added\b/i;
// "(Left)", "[center]", "(lean right)": outlet lean tags read as labels.
const LEAN_TAG = /\s*[[(](?:lean\s+)?(?:left|centre|center|right)(?:[- ]leaning)?[\])]/gi;

const items = (sec) => sec.blocks
  .filter((b) => b.type === 'item' && !SOURCE_LINE.test(b.text))
  .flatMap((b) => b.text.replace(LEAN_TAG, '').split(/\s+·\s+/))
  .map((x) => x.replace(/^Reconnect:\s*/i, 'Reconnect with '))
  .filter((x) => /[\p{L}\d]/u.test(unmark(x)));
const texts = (sec) => sec.blocks.filter((b) => b.type === 'text' && !SOURCE_LINE.test(b.text)).map((b) => end(b.text));
const rows = (sec) => sec.blocks.filter((b) => b.type === 'row');

// "A, B, and C." for a few short items; otherwise one sentence each, the last starting with "And".
function joinItems(list) {
  const xs = list.map((x) => unmark(x).trim().replace(/[.;]+$/, '')).filter(Boolean);
  if (!xs.length) return '';
  if (xs.length === 1) return end(xs[0]);
  const plain = xs.every((x) => x.length <= 60 && !/[,.;:!?—–·]| - /.test(x));
  if (plain && xs.length <= 4) return end(`${xs.slice(0, -1).join(', ')}${xs.length > 2 ? ',' : ''} and ${xs.at(-1)}`);
  return xs.map((x, i) => end(i && i === xs.length - 1 ? `And ${x}` : x)).join(' ');
}

// "First, A. Then, B. And finally, C."
function sequence(list) {
  const xs = list.map((x) => unmark(x).trim().replace(/[.;]+$/, '')).filter(Boolean);
  if (xs.length === 1) return end(xs[0]);
  const steps = ['First', 'Then', 'After that', 'Next', 'Also'];
  return xs.map((x, i) => end(`${i === xs.length - 1 ? (xs.length === 2 ? 'And second' : 'And finally') : steps[Math.min(i, steps.length - 1)]}, ${x}`)).join(' ');
}

// Calendar rows: "First up, at 09:00, EEL 3701 Lecture. Then at 11:00, …. And at 16:00, …."
// isRoutine(event, notes): rows that are the day's frame (getting up, meals…) and not read (#132).
function scheduleSentences(all, when, isRoutine = null) {
  const col = (h, re, fb) => { const i = h.findIndex((c) => re.test(c)); return i >= 0 ? i : fb; };
  const rs = !isRoutine ? all : all.filter((r) => {
    const h = r.header || [];
    const iEv = col(h, /event|what|title|block|item/, 1); const iNote = col(h, /note|detail|where|location/, -1);
    return !isRoutine(unmark(r.cells[iEv] || '').trim(), iNote >= 0 ? unmark(r.cells[iNote] || '').trim() : '');
  });
  if (!rs.length) return '';
  const MAX = 8;
  const shown = rs.slice(0, MAX);
  const out = [];
  shown.forEach((r, i) => {
    const h = r.header || [];
    const iTime = col(h, /time|when|start/, 0); const iEv = col(h, /event|what|title|block|item/, 1); const iNote = col(h, /note|detail|where|location/, -1);
    const time = unmark(r.cells[iTime] || '').trim();
    const ev = unmark(r.cells[iEv] || '').trim();
    const note = iNote >= 0 ? unmark(r.cells[iNote] || '').trim() : '';
    if (!ev && !time) return;
    const start = time.match(/^(\d{1,2}:\d{2}(?:\s?[ap]\.?m\.?)?)/i)?.[1];
    const at = start ? `at ${start}` : time ? time.toLowerCase() : '';
    const what = `${ev}${note ? `, ${note}` : ''}`;
    const only = shown.length === 1;
    const lastOne = i === shown.length - 1 && rs.length <= MAX && !only;
    const lead = only ? cap(at) : i === 0 ? `First up, ${at}` : lastOne ? `And ${at}` : `Then ${at}`;
    out.push(end(at ? `${lead}, ${what}` : `${i === 0 ? 'First up, ' : ''}${what}`));
  });
  if (rs.length > MAX) out.push(`And ${count(rs.length - MAX, 'more thing', 'more things')} after that.`);
  const n = rs.length;
  const intro = n === 1 ? `There's one thing on the calendar ${when}.` : `You've got ${numberWords(n)} things on the calendar ${when}.`;
  return [intro, ...out].join(' ');
}

// One section, as spoken sentences. kind: morning | evening | weekly.
function sectionScript(sec, kind, isRoutine = null) {
  const h = unmark(sec.heading).replace(/[\p{Extended_Pictographic}\uFE0F]/gu, '').replace(/\s*\(\d+\)\s*$/, '').trim();
  const its = items(sec); const tx = texts(sec); const rs = rows(sec);
  const period = kind === 'weekly' ? 'this week' : 'today';
  const n = its.length;
  const rest = tx.join(' ');
  const withItems = (intro, list = its) => [intro, joinItems(list), rest].filter(Boolean).join(' ');
  if (!n && !rs.length && !tx.length) return '';

  if (/last 24|news|headlines/i.test(h)) {
    const parts = ["Over the last twenty-four hours, here's what happened in the news."];
    let topic = ''; let first = true; let any = false;
    for (const b of sec.blocks) {
      if (b.type === 'sub') { topic = unmark(b.text).trim(); first = true; continue; }
      if ((b.type !== 'item' && b.type !== 'text') || SOURCE_LINE.test(b.text)) continue;
      let s = unmark(b.text.replace(LEAN_TAG, '')).trim();
      if (!s) continue;
      if (topic && first) s = `In ${topic.replace(/^(the\s+)/i, '')}, ${lowerStart(s)}`;
      else if (!first && b.type === 'item') s = `Also, ${lowerStart(s)}`;
      parts.push(end(s)); first = false; any = true;
    }
    return any ? parts.join(' ') : '';
  }
  if (/priorit|big rocks|focus|matters? most/i.test(h)) {
    if (!n) return rest;
    const intro = n === 1 ? `The one thing that matters most ${period}:` : `${cap(numberWords(n))} things matter most ${period}.`;
    return n === 1 ? [`${intro.replace(/:$/, '')} is this.`, end(unmark(its[0])), rest].filter(Boolean).join(' ') : [intro, sequence(its), rest].filter(Boolean).join(' ');
  }
  if (/^(schedule|agenda|calendar|today|day plan)\b/i.test(h) || (/^tomorrow\b/i.test(h) && rs.length)) {
    const when = /^tomorrow/i.test(h) || kind === 'evening' ? 'tomorrow' : 'today';
    return [rs.length ? scheduleSentences(rs, when, isRoutine) : '', its.length ? joinItems(its) : '', rest].filter(Boolean).join(' ');
  }
  if (/^tomorrow\b/i.test(h)) return withItems('Looking ahead to tomorrow.');
  if (/needs? (your )?repl|to answer|reply/i.test(h)) {
    const list = its.map((x) => x.replace(/^\*\*([^*]+)\*\*\s*(?:[—–:]|\s-)\s*/, '$1, about '));
    return withItems(n ? `${cap(count(n, 'message is', 'messages are'))} waiting on a reply from you.` : '', list);
  }
  if (/draft/i.test(h)) return withItems(n ? `${cap(count(n, 'draft is', 'drafts are'))} waiting for your okay.` : '');
  if (/waiting/i.test(h)) return withItems(n ? `You're waiting on other people for ${count(n, 'thing', 'things')}.` : '');
  if (/due|overdue|deadline/i.test(h)) return withItems(n ? (kind === 'weekly' ? 'Here are the deadlines this week.' : "Here's what's due, or overdue.") : '');
  if (/open loops?/i.test(h)) return withItems(n ? `There ${n === 1 ? 'is one open loop' : `are ${numberWords(n)} open loops`} to keep an eye on.` : '');
  if (/^done|got done|completed/i.test(h)) return withItems(n ? "Here's what got done today." : '');
  if (/left over|leftover|slipped|carr(y|ies) over|still open/i.test(h)) return withItems(n ? `${cap(count(n, 'thing carries', 'things carry'))} over.` : '');
  if (/people|birthday|contacts|reconnect/i.test(h)) return withItems(n ? (n === 1 ? 'One person to keep in mind.' : 'A few people to keep in mind.') : '');
  if (/money|budget|spend|finance|expense/i.test(h)) return withItems(n ? 'On the money side.' : '');
  if (/stud(y|ies)|school|class|exam/i.test(h)) return withItems(n ? 'For school.' : '');
  if (/week at a glance|glance|the week/i.test(h)) {
    const days = rs.map((r) => end(r.cells.map((c) => unmark(c).trim()).filter(Boolean).join(', ')));
    return ["Here's the week at a glance.", ...days, joinItems(its), rest].filter(Boolean).join(' ');
  }
  if (/suggest|ideas/i.test(h)) return withItems(n ? (n === 1 ? 'And one suggestion.' : 'And a few suggestions.') : '');
  if (/heads.?up|warning|watch out|notes?$/i.test(h)) return withItems(n ? (n === 1 ? 'One last heads-up.' : 'And a few heads-ups.') : '');
  // Any other section: a spoken lead-in instead of a one-word heading.
  const table = rs.map((r) => end(r.cells.map((c) => unmark(c).trim()).filter(Boolean).join(', ')));
  return [`On ${lowerStart(h).replace(/^(on|about)\s+/i, '')}.`, ...table, joinItems(its), rest].filter(Boolean).join(' ');
}

// A spoken script for a brief note that has no "Read aloud" callout. opts: { name, kind, date }.
export function spokenBrief(md, { name = '', kind = 'morning', date = '', isRoutine = null } = {}) {
  const k = ['morning', 'evening', 'weekly'].includes(kind) ? kind : 'morning';
  const b = parseBrief(md);
  const who = firstName(name);
  const seed = `${date}${k}`;
  const day = longDate(date);
  const parts = [`${GREETING[k]}${who ? `, ${who}` : k === 'weekly' ? ' there' : ''}. ${day && k === 'morning' ? `It's ${day}. ` : ''}${pick(OPENERS[k], seed)}`];
  if (b.lead) parts.push(end(unmark(b.lead)));
  for (const sec of b.sections) {
    const s = sectionScript(sec, k, isRoutine);
    if (s) parts.push(s);
  }
  parts.push(pick(CLOSES[k], seed));
  return forTheEar(parts.join('\n\n'), { today: date || undefined });
}

// What to say for a briefing note: its own "Read aloud" callout, else the rule-based script.
// opts: { settings (name), data (frontmatter: kind, date), title, date }.
// isRoutine(event, notes): leave the day's frame (getting up, meals…) out of the Schedule (#132).
export function briefingSpeech(md, { settings = {}, data = {}, title = '', date = '', isRoutine = null } = {}) {
  const d = String(data.date ?? date ?? '').slice(0, 10) || String(title).match(/\d{4}-\d{2}-\d{2}/)?.[0] || '';
  const own = spokenSection(md);
  if (own) return forTheEar(own, { today: d || undefined });
  return spokenBrief(md, { name: settings.name, kind: briefKind(data, title), date: d, isRoutine });
}

// ---------- inbox triage ----------

const BUCKET_SAY = {
  Urgent: (n) => `${cap(count(n, 'urgent thread', 'urgent threads'))}.`,
  Reply: (n) => `${cap(count(n, 'thread needs', 'threads need'))} a reply.`,
  Delegate: (n) => `${cap(count(n, 'to hand off', 'to hand off'))}.`,
  Waiting: (n) => `${cap(count(n, 'is', 'are'))} waiting on someone else.`,
  FYI: (n) => `${cap(count(n, 'is', 'are'))} just for your information.`,
  Archive: (n) => `${cap(count(n, 'can', 'can'))} be archived.`,
  Suspicious: (n) => `${cap(count(n, 'looks', 'look'))} suspicious, so be careful with ${n === 1 ? 'it' : 'them'}.`,
};
// Buckets as triageBuckets() (dashboard.mjs) gives them. Threads are read for the buckets that need
// the user (Urgent, Reply, Delegate, Suspicious); the rest only as counts.
export function spokenTriage(buckets, { lead = '', today } = {}) {
  const parts = ["Here's your inbox."];
  if (lead) parts.push(end(unmark(lead)));
  for (const b of buckets || []) {
    if (!b.count || !BUCKET_SAY[b.name]) continue;
    const said = [BUCKET_SAY[b.name](b.count)];
    if (['Urgent', 'Reply', 'Delegate', 'Suspicious'].includes(b.name)) {
      for (const it of (b.items || []).slice(0, 5)) {
        const who = unmark(it.from || '').replace(/\s*<[^>]*>/, '').trim();
        const subj = unmark(it.subject || '').trim();
        const s = who && subj ? `From ${who}, about ${subj}` : subj || who;
        if (s) said.push(end(`${s}${it.summary ? `. ${unmark(it.summary)}` : ''}`));
      }
    }
    parts.push(said.join(' '));
  }
  if (parts.length === 1 || (parts.length === 2 && lead)) parts.push('Nothing needs you right now.');
  return forTheEar(parts.join('\n\n'), { today });
}
