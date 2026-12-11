// Minimal YAML-frontmatter support for Obsidian notes.
// Handles the subset Obsidian Properties produce: flat keys whose values are
// scalars (string, number, boolean, null, date) or lists (block or inline),
// plus one level of nesting: a map of scalars (`grading:\n  exams: 50`) and a
// list of such maps (`sessions:\n  - id: s1\n    start: …`), whose values may
// be inline lists. Keys this module does not understand are preserved verbatim
// on rewrite.

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function splitNote(text) {
  const m = text.match(FM_RE);
  if (!m) return { frontmatter: '', body: text, hasFrontmatter: false };
  return { frontmatter: m[1], body: text.slice(m[0].length), hasFrontmatter: true };
}

function parseScalar(raw) {
  const s = raw.trim();
  if (s === '' || s === '~' || s === 'null') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if ((s.startsWith('"') && s.endsWith('"')) && s.length >= 2) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'");
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s.replace(/\s+#.*$/, '');
}

// Splits on commas outside quotes and outside [[wikilinks|with, commas]].
function splitInlineList(inner) {
  const out = []; let cur = ''; let q = null; let depth = 0;
  for (const ch of inner) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '[') depth++;
    else if (ch === ']') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim() !== '') out.push(cur);
  return out.map(parseScalar);
}

// Index of the "]" that closes the "[" at index 0 (quotes skipped), or -1.
function closingBracket(s) {
  let depth = 0, q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === '[') depth++;
    else if (ch === ']' && --depth === 0) return i;
  }
  return -1;
}

// A flow list written on the command line ("[a, b]", '["[[Jane]]", "[[Sam]]"]', "[[[Jane]], [[Sam]]]")
// as an array of scalars, or null when the value isn't one. A lone "[[Wikilink]]" is not a list.
export function parseInlineList(value) {
  const s = String(value).trim();
  if (!s.startsWith('[') || !s.endsWith(']') || /^\[\[[^\[\]]*\]\]$/.test(s)) return null;
  if (closingBracket(s) !== s.length - 1) return null; // "[[Jane]], [[Sam]]": the first "[" closes early
  return splitInlineList(s.slice(1, -1)).filter((x) => x !== null && x !== '');
}

const MAP_KEY = /^([A-Za-z_][A-Za-z0-9_\-]*):(?:\s+(.*)|\s*)$/;
// A value inside a nested map: an inline list, or a scalar ("[[Link]]" stays a scalar).
function parseNested(raw) {
  const r = String(raw ?? '').trim();
  if (r.startsWith('[') && r.endsWith(']') && !r.startsWith('[[')) return splitInlineList(r.slice(1, -1));
  return parseScalar(r);
}
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Returns ordered entries: [{ key, value, raw: [lines], known: bool }]
export function parseEntries(fm) {
  const lines = fm.split(/\r?\n/);
  const entries = [];
  let cur = null;
  for (const line of lines) {
    const top = line.match(/^([A-Za-z0-9_][A-Za-z0-9_\- ]*?):(?:\s(.*)|\s*)$/);
    if (top && !/^\s/.test(line)) {
      const key = top[1];
      const rest = top[2] ?? '';
      cur = { key, raw: [line], known: true };
      const r = rest.trim();
      if (r === '') cur.value = null; // may become a list
      else if (r.startsWith('[') && r.endsWith(']') && !r.startsWith('[[')) cur.value = splitInlineList(r.slice(1, -1));
      else if (r === '|' || r === '>' || r.startsWith('|') || r.startsWith('>')) { cur.value = ''; cur.block = true; }
      else cur.value = parseScalar(r);
      entries.push(cur);
      continue;
    }
    if (!cur) { entries.push({ key: null, raw: [line], known: false }); continue; }
    cur.raw.push(line);
    if (cur.block) { cur.value += (cur.value ? '\n' : '') + line.trim(); continue; }
    if (line.trim() === '' || !cur.known) continue;
    // Only one level is modelled, and each level must sit at exactly one indent: list items at
    // the list's indent, item keys at the item's key column, map keys at the map's indent.
    // Anything else (deeper maps, lists inside items) marks the entry unmodelled: its value
    // becomes null and its raw lines are kept verbatim on rewrite.
    const li = line.match(/^(\s*)-(?:\s+(.*)|\s*)$/);
    const indent = line.match(/^\s*/)[0].length;
    const km = line.trim().match(MAP_KEY);
    if (li && (cur.value === null || Array.isArray(cur.value)) && (cur.listIndent === undefined || li[1].length === cur.listIndent)) {
      if (!Array.isArray(cur.value)) cur.value = [];
      cur.listIndent = li[1].length;
      const item = li[2] ?? '';
      const ik = /^["'[]/.test(item) ? null : item.match(MAP_KEY);
      if (ik) {
        cur.item = { [ik[1]]: parseNested(ik[2]) };
        cur.itemIndent = line.length - item.length;
        cur.value.push(cur.item);
      } else { cur.item = null; cur.value.push(parseScalar(item)); }
    } else if (!li && km && cur.item && indent === cur.itemIndent) {
      cur.item[km[1]] = parseNested(km[2]);
    } else if (!li && km && indent > 0
      && (cur.value === null || (isMap(cur.value) && indent === cur.mapIndent))) {
      if (cur.value === null) { cur.value = {}; cur.mapIndent = indent; }
      cur.value[km[1]] = parseNested(km[2]);
    } else {
      cur.known = false;
    }
  }
  for (const e of entries) if (e.key && !e.known && (Array.isArray(e.value) || isMap(e.value))) e.value = null;
  return entries;
}

export function parseFrontmatter(fm) {
  const obj = {};
  for (const e of parseEntries(fm)) if (e.key) obj[e.key] = e.value;
  return obj;
}

const DATEISH = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/;
function needsQuote(s) {
  if (s === '') return true;
  if (DATEISH.test(s)) return false;
  if (/^(true|false|null|~|yes|no|on|off)$/i.test(s)) return true;
  if (/^-?\d+(\.\d+)?$/.test(s)) return true;
  if (/^\d+(:\d+)+$/.test(s)) return true; // "09:00" is a base-60 number in YAML 1.1
  if (/^[\[\]{}>|*&!%@`#,?:\-'"]/.test(s)) return true;
  if (/: |\s#|\n|^\s|\s$/.test(s)) return true;
  return false;
}

export function formatScalar(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  return needsQuote(s) ? JSON.stringify(s) : s;
}

// Inside a flow list, commas and brackets need quotes too.
function formatFlowItem(v) {
  const f = formatScalar(v);
  return typeof v === 'string' && !f.startsWith('"') && /[,[\]{}]/.test(f) ? JSON.stringify(v) : f;
}
const formatNested = (v) => (Array.isArray(v) ? `[${v.map(formatFlowItem).join(', ')}]` : formatScalar(v));
function mapLines(o, indent) {
  return Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => {
    const f = formatNested(v);
    return `${indent}${k}:${f === '' ? '' : ` ${f}`}`;
  });
}

export function formatEntry(key, value) {
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${key}: []`];
    return [`${key}:`, ...value.flatMap((v) => {
      if (!isMap(v)) return [`  - ${formatScalar(v)}`];
      const ls = mapLines(v, '    ');
      return ls.length ? [`  - ${ls[0].trimStart()}`, ...ls.slice(1)] : [];
    })];
  }
  if (isMap(value)) {
    const ls = mapLines(value, '  ');
    return ls.length ? [`${key}:`, ...ls] : [`${key}: []`];
  }
  const f = formatScalar(value);
  return [f === '' ? `${key}:` : `${key}: ${f}`];
}

export function stringifyFrontmatter(obj) {
  const lines = [];
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) lines.push(...formatEntry(k, v));
  return lines.join('\n');
}

// Update some keys in existing frontmatter text, preserving everything else.
export function updateFrontmatter(fm, updates) {
  const entries = parseEntries(fm);
  const seen = new Set();
  for (const e of entries) {
    if (e.key && Object.prototype.hasOwnProperty.call(updates, e.key)) {
      seen.add(e.key);
      const v = updates[e.key];
      e.raw = v === undefined ? [] : formatEntry(e.key, v);
    }
  }
  const out = entries.flatMap((e) => e.raw);
  for (const [k, v] of Object.entries(updates)) if (!seen.has(k) && v !== undefined) out.push(...formatEntry(k, v));
  return out.filter((l, i, a) => !(l === '' && i === a.length - 1)).join('\n');
}

export function buildNote(frontmatterObj, body = '') {
  return `---\n${stringifyFrontmatter(frontmatterObj)}\n---\n${body.startsWith('\n') ? body.slice(1) : body}`;
}

export function readNoteText(text) {
  const { frontmatter, body, hasFrontmatter } = splitNote(text);
  return { data: hasFrontmatter ? parseFrontmatter(frontmatter) : {}, frontmatter, body, hasFrontmatter };
}

export function setNoteFields(text, updates) {
  const { frontmatter, body, hasFrontmatter } = splitNote(text);
  const fm = hasFrontmatter ? updateFrontmatter(frontmatter, updates) : stringifyFrontmatter(updates);
  return `---\n${fm}\n---\n${body}`;
}
