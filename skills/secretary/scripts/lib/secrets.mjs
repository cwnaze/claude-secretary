// The OS secret store, for credentials that must never reach the vault, logs or `sec config`
// (#78: the Google refresh token and the OAuth client secret).
//
//   macOS     Keychain, through `security -i` (the secret goes in on stdin, never in argv)
//   Linux     libsecret's `secret-tool` when installed (secret on stdin)
//   otherwise a 600 file beside the pointer (<pointer>.secrets.json), like the Plaid token store
//
// $SECRETARY_SECRET_STORE=file|keychain|secret-tool picks one (tests use file).

import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pointerPath } from './config.mjs';

const SERVICE = 'claude-secretary';
// Values are tokens: URL-safe text only, so they can't break out of the Keychain command line.
const SAFE = /^[A-Za-z0-9._~+/=][A-Za-z0-9._~+/=-]{0,4095}$/;
const NAME = /^[a-z][a-z0-9_]{0,40}$/;

const has = (cmd) => spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' }).status === 0;

export function storeKind(env = process.env) {
  const v = String(env.SECRETARY_SECRET_STORE || '').trim();
  if (['file', 'keychain', 'secret-tool'].includes(v)) return v;
  if (process.platform === 'darwin') return 'keychain';
  if (process.platform === 'linux' && has('secret-tool')) return 'secret-tool';
  return 'file';
}

export const filePath = () => `${pointerPath()}.secrets.json`;
function readFile() { try { return JSON.parse(fs.readFileSync(filePath(), 'utf8')); } catch { return {}; } }
function writeFile(obj) {
  const f = filePath(); const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, f);
  try { fs.chmodSync(f, 0o600); } catch { /* windows */ }
}

export function setSecret(name, value) {
  if (!NAME.test(name)) throw new Error('bad secret name');
  if (!SAFE.test(String(value))) throw new Error('That value has characters a token never has; nothing was stored.');
  const kind = storeKind();
  if (kind === 'keychain') {
    const r = spawnSync('security', ['-i'], { input: `add-generic-password -U -a ${name} -s ${SERVICE} -w ${value}\n`, encoding: 'utf8' });
    if (r.status !== 0) throw new Error('The macOS Keychain refused to store it (is the login keychain unlocked?).');
  } else if (kind === 'secret-tool') {
    const r = spawnSync('secret-tool', ['store', '--label', `${SERVICE} ${name}`, 'service', SERVICE, 'key', name], { input: value, encoding: 'utf8' });
    if (r.status !== 0) throw new Error('secret-tool could not store it (is a keyring running?).');
  } else {
    writeFile({ ...readFile(), [name]: value });
  }
  return kind;
}

export function getSecret(name) {
  if (!NAME.test(name)) return '';
  const kind = storeKind();
  if (kind === 'keychain') {
    const r = spawnSync('security', ['find-generic-password', '-a', name, '-s', SERVICE, '-w'], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : '';
  }
  if (kind === 'secret-tool') {
    const r = spawnSync('secret-tool', ['lookup', 'service', SERVICE, 'key', name], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : '';
  }
  return String(readFile()[name] || '');
}

export function deleteSecret(name) {
  const kind = storeKind();
  if (kind === 'keychain') spawnSync('security', ['delete-generic-password', '-a', name, '-s', SERVICE], { encoding: 'utf8' });
  else if (kind === 'secret-tool') spawnSync('secret-tool', ['clear', 'service', SERVICE, 'key', name], { encoding: 'utf8' });
  else { const o = readFile(); delete o[name]; writeFile(o); }
}

// Removes any value of these secrets from text before it's printed or logged.
export function scrubSecrets(text, values) {
  let t = String(text ?? '');
  for (const v of values) if (v && v.length >= 8) t = t.split(v).join(`${v.slice(0, 4)}…`);
  return t;
}
