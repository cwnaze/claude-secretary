// One-time passes for a calendar change the user confirmed on the dashboard (#68).
//
// With a connector calendar (calendar_backend: connector) and permission_manage_calendar: ask,
// the dashboard chat proposes a change and the page shows Confirm. Only after the user's yes does
// the server start one resumed `claude -p` turn that is allowed the one connector write tool, with
// SECRETARY_CHAT_CONFIRM=<nonce> in its environment. The guard hook (hooks/guard.mjs) sees the ask
// level and would normally ask for approval, which a headless session can't give; instead it
// calls consumePass(): if a pass with that nonce exists, is fresh, names this tool and the call
// matches the confirmed change, the pass is deleted and the call goes ahead. One pass, one call.
//
// Passes live in the secretary's cache folder (mode 600), which the chat session can neither read
// (secretReads() in chat.mjs) nor write (its Write/Edit rules cover the vault only), and the
// nonce is only in the child's environment, never in a prompt.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NONCE = /^[A-Za-z0-9_-]{20,64}$/;
export const PASS_MS = 5 * 60000;

export function passDir() {
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'claude-secretary', 'chat-confirm');
}

// `match`: strings that must all appear in the tool call's input (the event id for an update or
// a delete, the title for an add), so the pass can't be spent on some other change.
export function createPass({ tool, match = [], now = Date.now() }) {
  const nonce = crypto.randomBytes(24).toString('base64url');
  const dir = passDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, `${nonce}.json`), JSON.stringify({ tool, match: match.map(String).filter(Boolean), expires: now + PASS_MS }), { mode: 0o600 });
  return nonce;
}

// True when the pass was there and is now spent. Missing, stale, wrong tool or no match: false.
export function consumePass(nonce, toolName, toolInput, now = Date.now()) {
  if (!NONCE.test(String(nonce || ''))) return false;
  const f = path.join(passDir(), `${nonce}.json`);
  let pass;
  try { pass = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return false; }
  if (!pass || pass.tool !== toolName || !(Number(pass.expires) > now)) { dropPass(nonce); return false; }
  const text = JSON.stringify(toolInput ?? {});
  if (!(pass.match || []).every((m) => text.includes(m))) return false; // keep it: the right call may still come
  // Spent: renamed, so it can't be used again and the server can tell the call went through.
  try { fs.renameSync(f, path.join(passDir(), `${nonce}.spent`)); } catch { return false; } // someone else spent it first
  return true;
}

export function passExists(nonce) {
  if (!NONCE.test(String(nonce || ''))) return false;
  return fs.existsSync(path.join(passDir(), `${nonce}.json`));
}

// The pass was used for its one call.
export function passSpent(nonce) {
  if (!NONCE.test(String(nonce || ''))) return false;
  return fs.existsSync(path.join(passDir(), `${nonce}.spent`));
}

export function dropPass(nonce) {
  if (!NONCE.test(String(nonce || ''))) return;
  for (const ext of ['json', 'spent']) { try { fs.unlinkSync(path.join(passDir(), `${nonce}.${ext}`)); } catch { /* gone */ } }
}
