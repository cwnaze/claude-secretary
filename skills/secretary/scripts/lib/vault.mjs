// Vault operations. Notes are only ever created or edited in place — never
// moved or renamed — so wikilinks the user has made keep working.

import fs from 'node:fs';
import path from 'node:path';
import { buildNote, readNoteText, setNoteFields } from './yaml.mjs';
import { todayIn, formatLocal } from './tz.mjs';
import { studyOn } from './config.mjs';

export const TYPE_FOLDERS = {
  briefing: 'Briefings',
  triage: 'Inbox',
  draft: 'Inbox/Drafts',
  meeting: 'Meetings',
  followup: 'Follow-ups',
  person: 'People',
  expense: 'Expenses', // + /YYYY-MM
  invoice: 'Expenses/Invoices',
  budget: 'Expenses',
  timelog: 'Time log',
  note: 'Notes',
  course: 'Study/Courses',
  assessment: 'Study/Assessments',
  'study-plan': 'Study/Plans',
};
export const TYPES = Object.keys(TYPE_FOLDERS);
export const STUDY_TYPES = ['course', 'assessment', 'study-plan'];

export function sanitizeTitle(title) {
  const t = String(title || '').replace(/[\\/:*?"<>|#^\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) throw new Error('A title is required');
  return t.slice(0, 120);
}

// `folder_<type>` settings (e.g. `folder_person: 04 People`) point a note type at a folder
// that already exists in the vault, so Secretary files into it instead of making a second
// People/ or Meetings/ beside the user's own. Paths are relative to the vault's top folder.
const FOLDER_KEY = /^folder_(.+)$/;
export const isFolderKey = (k) => FOLDER_KEY.test(k);

export function folderSettingError(key, value) {
  const type = FOLDER_KEY.exec(key)?.[1];
  if (!TYPES.includes(type)) return `${key}: "${type}" is not a note type (${TYPES.join(', ')})`;
  const v = String(value ?? '').trim();
  if (!v) return null; // blank = Secretary's own folder
  if (path.isAbsolute(v) || /^[A-Za-z]:/.test(v) || /^[\\/~]/.test(v)) return `${key} must be a folder inside the vault, relative to its top (e.g. "04 People")`;
  if (v.split(/[\\/]/).includes('..')) return `${key} may not contain ".."`;
  // "." or "./" would map the whole vault, so every untyped note anywhere would count as this type.
  if (v.split(/[\\/]/).every((p) => p === '' || p === '.')) return `${key} must name a folder inside the vault, not the vault itself`;
  return null;
}

export function folderOverrides(cfg) {
  const out = {};
  for (const [k, v] of Object.entries(cfg.settings)) {
    const type = FOLDER_KEY.exec(k)?.[1];
    if (!type || folderSettingError(k, v) || !String(v ?? '').trim()) continue;
    out[type] = path.join(cfg.vault, String(v).trim());
  }
  return out;
}

export function folderFor(cfg, type, data = {}) {
  const s = cfg.settings;
  const month = () => String(data.date || todayIn(s.timezone)).slice(0, 7);
  const over = folderOverrides(cfg)[type];
  if (over) return type === 'expense' ? path.join(over, month()) : over;
  if (s.organize_by === 'tags') return cfg.rootDir;
  let sub = TYPE_FOLDERS[type] || 'Notes';
  if (type === 'expense') sub = path.join(sub, month());
  return path.join(cfg.rootDir, sub);
}

export function attachmentsDir(cfg, type) {
  if (cfg.settings.organize_by === 'tags') return path.join(cfg.rootDir, 'Attachments');
  return path.join(cfg.rootDir, type === 'expense' || type === 'invoice' ? 'Expenses/Receipts' : 'Attachments');
}

function uniquePath(dir, base, ext = '.md') {
  let p = path.join(dir, base + ext); let i = 2;
  while (fs.existsSync(p)) p = path.join(dir, `${base} ${i++}${ext}`);
  return p;
}

export function tagFor(cfg, type) { return `${cfg.settings.tag_prefix || 'secretary'}/${type}`; }

// A note of the same type and exact title made within this many minutes is the same note (#142):
// two overlapping scheduled runs then can't leave "Triage … 2".
export const SAME_NOTE_MIN = 10;
// Only triage, which runs on a timer with a time in its title; a brief may be redone on purpose
// ("redo my brief") and two expenses or to-dos may share a title.
export const RUN_NOTE_TYPES = ['triage'];
export function recentSameNote(cfg, type, title, fields = {}, now = Date.now()) {
  const file = path.join(folderFor(cfg, type, fields), `${sanitizeTitle(title)}.md`);
  try {
    const st = fs.statSync(file);
    if (now - st.mtimeMs > SAME_NOTE_MIN * 60000) return null;
    const head = fs.readFileSync(file, 'utf8').slice(0, 2000);
    return new RegExp(`^type:\\s*["']?${type}["']?\\s*$`, 'm').test(head) ? file : null;
  } catch { return null; }
}

export function createNote(cfg, { type, title, fields = {}, body = '', tags = [], attach = null }) {
  if (!TYPES.includes(type)) throw new Error(`Unknown note type "${type}". Known: ${TYPES.join(', ')}`);
  const s = cfg.settings;
  const dir = folderFor(cfg, type, fields);
  fs.mkdirSync(dir, { recursive: true });
  const file = uniquePath(dir, sanitizeTitle(title));
  const data = {
    type,
    tags: [tagFor(cfg, type), ...tags.filter(Boolean)],
    created: formatLocal(Date.now(), s.timezone),
    ...fields,
  };
  if (attach) {
    const src = path.resolve(attach);
    if (!fs.existsSync(src)) throw new Error(`Attachment not found: ${src}`);
    const adir = attachmentsDir(cfg, type);
    fs.mkdirSync(adir, { recursive: true });
    const ext = path.extname(src);
    const dest = uniquePath(adir, sanitizeTitle(path.basename(file, '.md')), ext);
    fs.copyFileSync(src, dest);
    data.attachment = `[[${path.basename(dest)}]]`;
    body = `${body}\n\n![[${path.basename(dest)}]]\n`;
  }
  fs.writeFileSync(file, buildNote(data, body.endsWith('\n') ? body : body + '\n'), { flag: 'wx' });
  return file;
}

// Settings.md holds the permissions. Notes commands never write it (an agent allowed `sec *` could
// otherwise turn its own permissions up); settings change only through `sec init --set`, the
// wizard or the dashboard's Settings page, all of which validate.
export class SettingsNoteError extends Error {}
const fold = (f) => (process.platform === 'darwin' || process.platform === 'win32' ? f.toLowerCase() : f);
const realish = (f) => { try { return fs.realpathSync(f); } catch { return path.resolve(f); } };
export function isSettingsNote(cfg, file) {
  if (!cfg.settingsPath) return false;
  return fold(realish(file)) === fold(realish(cfg.settingsPath));
}
export function refuseSettingsNote(cfg, file) {
  if (isSettingsNote(cfg, file)) throw new SettingsNoteError('Settings.md is not edited with `sec note`. Change settings with `sec init --non-interactive --set key=value` (validated), the wizard, or the dashboard\'s Settings page.');
}

export function resolveNotePath(cfg, p) {
  const candidates = [p, path.join(cfg.vault, p), path.join(cfg.rootDir, p)];
  for (const c of candidates) {
    for (const f of [c, c.endsWith('.md') ? c : c + '.md']) {
      if (fs.existsSync(f) && fs.statSync(f).isFile()) {
        const real = path.resolve(f);
        if (!real.startsWith(path.resolve(cfg.vault) + path.sep)) throw new Error(`Refusing to edit a file outside the vault: ${real}`);
        refuseSettingsNote(cfg, real);
        return real;
      }
    }
  }
  throw new Error(`Note not found: ${p}`);
}

export function setFields(cfg, notePath, updates) {
  const f = resolveNotePath(cfg, notePath);
  const text = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, setNoteFields(text, { ...updates, updated: formatLocal(Date.now(), cfg.settings.timezone) }));
  return f;
}

export function appendToNote(cfg, notePath, text) {
  const f = resolveNotePath(cfg, notePath);
  const cur = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, cur + (cur.endsWith('\n') ? '' : '\n') + text + (text.endsWith('\n') ? '' : '\n'));
  return f;
}

function* walk(dir) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && e.name.endsWith('.md')) yield p;
  }
}

// Find notes by `type` property under the secretary root and any `folder_<type>` folders.
// A note in a mapped folder that has no Secretary type of its own (the user's notes from
// before Secretary) counts as that folder's type, flagged with `type_from_folder: true`.
export function findNotes(cfg, { type = null, where = {} } = {}) {
  const out = [];
  const seen = new Set();
  const roots = [[cfg.rootDir, null], ...Object.entries(folderOverrides(cfg)).map(([t, dir]) => [dir, t])];
  for (const [dir, folderType] of roots) for (const f of walk(dir)) {
    if (seen.has(f)) continue;
    seen.add(f);
    let data;
    try { ({ data } = readNoteText(fs.readFileSync(f, 'utf8'))); } catch { continue; }
    if (folderType && !TYPES.includes(data.type)) data = { ...data, type: folderType, type_from_folder: true };
    if (type && data.type !== type) continue;
    let ok = true;
    for (const [k, v] of Object.entries(where)) {
      const vals = String(v).split('|');
      const actual = data[k];
      // a missing property matches "false" or an empty alternative ("status=open|")
      const matches = actual === undefined || actual === null
        ? vals.includes('') || vals.includes('false')
        : vals.includes(String(actual));
      if (!matches) { ok = false; break; }
    }
    if (ok) out.push({ path: path.relative(cfg.vault, f), title: path.basename(f, '.md'), ...data });
  }
  return out;
}

// `source` (or $SECRETARY_SOURCE, set for the dashboard's voice/chat sessions) tags the summary,
// e.g. "added (via voice)", so the log shows what was asked for by voice. Lowercase words only.
export function logAction(cfg, { action, target = '', summary = '', status = 'done', source = process.env.SECRETARY_SOURCE }) {
  if (source && /^[a-z][a-z-]{0,19}$/.test(String(source))) summary = `${summary ? `${summary} ` : ''}(via ${source})`;
  const f = path.join(cfg.rootDir, 'Log.md');
  if (!fs.existsSync(f)) {
    fs.mkdirSync(cfg.rootDir, { recursive: true });
    fs.writeFileSync(f, buildNote({ type: 'log', tags: [tagFor(cfg, 'log')] },
      '# Secretary log\n\nEvery outbound or calendar action Claude takes is recorded here.\n\n| When | Action | Target | Summary | Status |\n|---|---|---|---|---|\n'));
  }
  const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
  fs.appendFileSync(f, `| ${formatLocal(Date.now(), cfg.settings.timezone)} | ${esc(action)} | ${esc(target)} | ${esc(summary)} | ${esc(status)} |\n`);
  return f;
}

// Creates the secretary folder, the folders for each note type and the Budget note, when missing.
// Returns what it created (vault-relative), or with dryRun what it would create, writing nothing.
export function ensureLayout(cfg, { dryRun = false } = {}) {
  const made = [];
  const rel = (p) => path.relative(cfg.vault, p).split(path.sep).join('/') || '.';
  const mkdir = (dir) => {
    if (fs.existsSync(dir)) return;
    made.push(`${rel(dir)}/`);
    if (!dryRun) fs.mkdirSync(dir, { recursive: true });
  };
  mkdir(cfg.rootDir);
  if (cfg.settings.organize_by !== 'tags') {
    const over = folderOverrides(cfg); // mapped types use the user's folder; don't make an empty twin
    // Study folders only for students: with study_support off nothing study-related appears.
    const types = TYPES.filter((t) => !over[t] && (studyOn(cfg.settings) || !STUDY_TYPES.includes(t)));
    for (const sub of new Set(types.map((t) => TYPE_FOLDERS[t]))) mkdir(path.join(cfg.rootDir, sub));
  }
  const budget = fs.existsSync(cfg.rootDir) ? findNotes(cfg, { type: 'budget' }) : [];
  if (budget.length === 0) {
    if (dryRun) made.push('Budget note');
    else {
      const file = createNote(cfg, {
        type: 'budget', title: 'Budget',
        fields: { currency: cfg.settings.currency || 'USD' },
        body: '# Monthly budget\n\nAdd one property per category, e.g. `limit_food: 300`.\nClaude compares each month\'s expenses against these limits.\n\n'
          + 'Savings goals go in a `goals:` property (or ask Claude: "save $1,000 for an emergency fund by June"):\n\n'
          + '```yaml\ngoals:\n  - name: Emergency fund\n    target: 1000\n    saved: 0\n    due: 2027-06-30\n    priority: 1\n'
          + '  - name: Summer trip\n    target: 900\n    payments: ["Deposit 2027-03-01 300", "Balance 2027-05-15 600"]\n```\n',
      });
      made.push(rel(file));
    }
  }
  return made;
}
