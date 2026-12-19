// Read-modify-write of the pointer file (~/.claude-secretary.json, mode 600): where this
// computer's secrets (Resend and Plaid keys) and machine-only settings live. Used by the CLI and
// the dashboard alike. Always re-reads the file, so a change made meanwhile (another `sec`
// command, another tab) is kept, and writes atomically (tmp + rename) at mode 600. The whole
// read-modify-write runs under a lock file beside the pointer, so a `sec` command and the
// dashboard saving at the same moment can't drop each other's change; within one process it is
// synchronous, so requests can't interleave either. The temp name is unique per write.

import fs from 'node:fs';

const LOCK_WAIT_MS = 5000; // give up after this long; a write normally holds the lock for a few ms
const LOCK_STALE_MS = 10000; // a lock this old, or whose process is gone, was left by a crash

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function lockIsStale(lock) {
  let pid = 0;
  try { pid = Number(fs.readFileSync(lock, 'utf8').trim()); } catch { /* just released, or half written */ }
  if (pid > 0 && pid !== process.pid) {
    try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') return true; }
  }
  try { return Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS; } catch { return false; }
}

function acquire(file) {
  const lock = `${file}.lock`;
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      return lock;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (lockIsStale(lock)) { fs.rmSync(lock, { force: true }); continue; }
      if (Date.now() > until) throw new Error(`${file} is being changed by another secretary command (lock ${lock}). Try again.`);
      pause(20);
    }
  }
}

export function updatePointer(file, change) {
  const lock = acquire(file);
  try {
    let cur = {};
    if (fs.existsSync(file)) {
      try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`Could not parse ${file}: ${e.message}`); }
    }
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) cur = {};
    const next = change({ ...cur });
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    return next;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}
