// #142 hand-made duplicate jobs and same-title notes; #143 no shell quote tricks in skills; #125 demo seeding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { otherJobs, otherJobsWarning, removeOtherJob, jobKindOf } from '../skills/secretary/scripts/lib/schedule.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEC = path.join(ROOT, 'skills/secretary/scripts/sec.mjs');
const plist = (label, prompt) => `<?xml version="1.0"?><plist><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>claude</string><string>-p</string><string>${prompt}</string></array></dict></plist>`;

test('#142: a hand-made job that runs a scheduled job is flagged as a duplicate and removed to a backup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-'));
  const backup = path.join(dir, 'backup');
  fs.writeFileSync(path.join(dir, 'com.cwnaze.claude-secretary.triage.plist'), plist('com.cwnaze.claude-secretary.triage', '/secretary:inbox triage duet'));
  fs.writeFileSync(path.join(dir, 'com.example.mine.plist'), plist('com.example.mine', '/secretary:briefing morning scheduled'));
  fs.writeFileSync(path.join(dir, 'com.other.app.plist'), plist('com.other.app', 'something else'));
  fs.writeFileSync(path.join(dir, 'com.me.secretary-ui.plist'), plist('com.me.secretary-ui', 'node /x/claude-secretary/sec.mjs ui --port 4000'));
  fs.writeFileSync(path.join(dir, 'com.cwnaze.claude-secretary.briefing.triage.plist'), plist('com.cwnaze.claude-secretary.briefing.triage', '/secretary:inbox triage scheduled'));
  const other = otherJobs({ dir, wanted: [{ kind: 'triage' }] });
  assert.deepEqual(other.map((o) => [o.label, o.kind, !!o.duplicate]).sort(), [['com.cwnaze.claude-secretary.triage', 'triage', true], ['com.example.mine', 'morning', false]]);
  assert.match(otherJobsWarning(other), /com\.cwnaze\.claude-secretary\.triage \(triage\) also runs/);
  const r = removeOtherJob('com.cwnaze.claude-secretary.triage', { dir, backup, unload: false });
  assert.ok(fs.existsSync(r.backup));
  assert.ok(!fs.existsSync(path.join(dir, 'com.cwnaze.claude-secretary.triage.plist')));
  assert.throws(() => removeOtherJob('com.me.secretary-ui', { dir, backup, unload: false }), /No hand-made secretary job/);
  assert.throws(() => removeOtherJob('com.other.app', { dir, backup, unload: false }), /No hand-made secretary job/);
  assert.equal(jobKindOf('/secretary:expenses sync scheduled'), 'bank');
});

test('#142: sec note new returns the note a moment-ago run made with the same title', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: path.join(home, '.cache'), SECRETARY_CONFIG: path.join(home, '.claude-secretary.json') };
  const sp = (...a) => spawnSync(process.execPath, [SEC, ...a], { env, encoding: 'utf8' });
  assert.equal(sp('init', '--non-interactive', '--vault', path.join(home, 'V'), '--set', 'timezone=America/New_York').status, 0);
  const a = JSON.parse(sp('note', 'new', '--type', 'triage', '--title', 'Triage 2026-12-21T1200', '--body', 'one').stdout);
  const b = JSON.parse(sp('note', 'new', '--type', 'triage', '--title', 'Triage 2026-12-21T1200', '--body', 'two').stdout);
  assert.ok(a.created);
  assert.equal(b.created, null); assert.equal(b.existing, a.created);
  const c = JSON.parse(sp('note', 'new', '--type', 'triage', '--title', 'Triage 2026-12-21T1200', '--body', 'three', '--again').stdout);
  assert.notEqual(c.created, a.created);
});

test('#143: skills never tell Claude to use shell quote tricks scheduled runs cannot approve', () => {
  for (const dir of fs.readdirSync(path.join(ROOT, 'skills'))) {
    const f = path.join(ROOT, 'skills', dir, 'SKILL.md');
    if (!fs.existsSync(f)) continue;
    const text = fs.readFileSync(f, 'utf8').replace(/never `'\\''`[^\n]*|like\s*\n?\s*`'\\''`/g, '');
    assert.ok(!text.includes("'\\''"), `${dir}/SKILL.md suggests '\\''`);
  }
});

test('#125: the demo seeds this morning\'s block relative to now, never in the future', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/screenshots.mjs'), 'utf8');
  assert.ok(!/'--at', at\('08:34'\)/.test(src));
  assert.match(src, /nowMin - 5/);
});
