// Read-modify-write of the pointer file (~/.claude-secretary.json, mode 600): where this
// computer's secrets (Resend and Plaid keys) and machine-only settings live. Used by the CLI and
// the dashboard alike. Always re-reads the file, so a change made meanwhile (another `sec`
// command, another tab) is kept, and writes atomically (tmp + rename) at mode 600.

import fs from 'node:fs';

export function updatePointer(file, change) {
  let cur = {};
  if (fs.existsSync(file)) {
    try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`Could not parse ${file}: ${e.message}`); }
  }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) cur = {};
  const next = change({ ...cur });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return next;
}
