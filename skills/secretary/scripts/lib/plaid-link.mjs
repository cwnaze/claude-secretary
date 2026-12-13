// `sec plaid link`: a short-lived page that runs Plaid Link in the user's own browser.
// Separate from `sec ui`. Binds 127.0.0.1 on a random port, serves one page at a random
// one-time path, and accepts exactly one POST of the public_token on that path (Host and
// Origin must be this server, body must be JSON). Then it stops. Nothing is opened or driven:
// the user opens the printed URL.

import crypto from 'node:crypto';
import http from 'node:http';
import { isLocalHost } from './server.mjs';
import { HOSTS, LINK_SCRIPT, validLinkToken } from './plaid.mjs';

const MAX_BODY = 16 * 1024;

export function linkPage({ linkToken, nonce, envName }) {
  // JSON inside a <script>: escape "<" so no value can close the tag.
  const tok = JSON.stringify(linkToken).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect a bank · Secretary</title>
<style>
:root{--bg:#f7f3ea;--ink:#1d2433;--muted:#5b6475;--accent:#1f3a68}
@media (prefers-color-scheme:dark){:root{--bg:#141821;--ink:#e8e6e0;--muted:#a0a7b4;--accent:#9db8e8}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,system-ui,sans-serif}
main{max-width:34rem;margin:12vh auto;padding:0 16px}
h1{font-size:1.4rem;margin:0 0 .5rem}p{color:var(--muted)}
button{font:inherit;padding:.55rem 1rem;border-radius:6px;border:1px solid var(--accent);background:var(--accent);color:var(--bg);cursor:pointer}
</style></head>
<body><main>
<h1>Connect a bank or card</h1>
<p>Plaid opens below. Your bank login goes to Plaid, never to Claude or this computer's secretary files.
Only merchant, amount, date and the last digits of the account are saved to your vault.${envName === 'sandbox' ? ' <strong>Sandbox:</strong> use user_good / pass_good.' : ''}</p>
<p id="msg" role="status">Opening Plaid…</p>
<p><button id="go" type="button">Open Plaid</button></p>
</main>
<script src="${LINK_SCRIPT}"></script>
<script nonce="${nonce}">
(function () {
  var base = location.pathname.replace(/\\/+$/, '');
  var msg = document.getElementById('msg');
  var go = document.getElementById('go');
  function say(t) { msg.textContent = t; }
  function post(kind, body) {
    return fetch(base + '/' + kind, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'omit' })
      .then(function (r) { return r.json().catch(function () { return { ok: false, message: 'HTTP ' + r.status }; }); });
  }
  if (!window.Plaid) { say('Could not load Plaid Link from cdn.plaid.com. Check your connection or content blocker, then reload.'); go.disabled = true; return; }
  var handler = window.Plaid.create({
    token: ${tok},
    onSuccess: function (publicToken, md) {
      go.disabled = true; say('Saving the connection…');
      var inst = md && md.institution ? { name: md.institution.name } : null;
      post('success', { public_token: publicToken, institution: inst }).then(function (r) {
        say(r.ok ? 'Connected ' + r.institution + '. You can close this tab: the dashboard and Claude both see it now.' : 'Something went wrong: ' + (r.message || 'unknown error'));
      }, function () { say('Lost contact with the secretary. Start the link again from the dashboard or with sec plaid link.'); });
    },
    onExit: function (err) {
      if (err) { say('Plaid closed: ' + (err.display_message || err.error_message || err.error_code || 'error') + '. Press Open Plaid to try again.'); post('exit', { error: String(err.error_code || 'error').slice(0, 80) }); }
      else say('Closed without connecting. Press Open Plaid to try again.');
    }
  });
  go.addEventListener('click', function () { handler.open(); });
  handler.open();
})();
</script>
</body></html>
`;
}

// Plaid's documented Link CSP (plaid.com/docs/link/web, "CSP nonce" variant): the script by its
// full URL plus this page's nonce, Link's iframe from cdn.plaid.com, and connect-src to the Plaid
// host of this environment. Styles stay inline: Link injects its own.
export function linkCsp(nonce, envName) {
  const api = HOSTS[envName] || HOSTS.sandbox;
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' ${LINK_SCRIPT}`,
    "style-src 'unsafe-inline'", "style-src-elem 'unsafe-inline'", "style-src-attr 'unsafe-inline'",
    'frame-src https://cdn.plaid.com/',
    `connect-src 'self' ${api}/`,
    "img-src 'self' data: https://cdn.plaid.com/",
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ].join('; ');
}

function headers(nonce, envName) {
  return {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    // The path is the credential for this page: never send it to Plaid's CDN as a Referer.
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': linkCsp(nonce, envName),
  };
}

// The POST must come from this very page: same host and port, a JSON body (which forces a CORS
// preflight elsewhere), and no cross-site fetch metadata.
export function sameOrigin(req) {
  const host = String(req.headers.host || '');
  if (!isLocalHost(host)) return false;
  let origin;
  try { origin = new URL(String(req.headers.origin || '')); } catch { return false; }
  if (origin.protocol !== 'http:' || origin.host.toLowerCase() !== host.toLowerCase()) return false;
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin') return false;
  return /^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] || ''));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('Body must be JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}

// onSuccess(publicToken, {institutionName}) → safe summary { linked, ... }. Resolves `done`
// with that summary once; every later request to the path gets 410.
export function createLinkServer({ linkToken, envName = 'sandbox', onSuccess, onExit = () => {}, pathToken = crypto.randomBytes(24).toString('base64url') }) {
  if (!validLinkToken(linkToken)) throw new Error('Plaid returned an unexpected link_token');
  const nonce = crypto.randomBytes(16).toString('base64');
  let used = false; let busy = false;
  let resolveDone; let rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
  const prefix = `/${pathToken}`;
  const json = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers(nonce, envName) }); res.end(JSON.stringify(obj)); };

  const server = http.createServer(async (req, res) => {
    try {
      if (!isLocalHost(req.headers.host)) { res.writeHead(403, headers(nonce, envName)); return res.end('Forbidden'); }
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname.replace(/\/+$/, '');
      if (p !== prefix && !p.startsWith(`${prefix}/`)) { res.writeHead(404, headers(nonce, envName)); return res.end('Not found'); }
      if (used) return json(res, 410, { ok: false, message: 'This link was already used. Run `sec plaid link` again to connect another bank.' });
      if (p === prefix) {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD', ...headers(nonce, envName) }); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...headers(nonce, envName) });
        return res.end(req.method === 'HEAD' ? undefined : linkPage({ linkToken, nonce, envName }));
      }
      const kind = p.slice(prefix.length + 1);
      if (!['success', 'exit'].includes(kind)) return json(res, 404, { ok: false, message: 'Not found' });
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST', ...headers(nonce, envName) }); return res.end(); }
      if (!sameOrigin(req)) return json(res, 403, { ok: false, message: 'Forbidden' });
      const body = await readJson(req);
      if (kind === 'exit') { onExit(String(body?.error || 'exit').slice(0, 80)); return json(res, 200, { ok: true }); }
      if (busy) return json(res, 409, { ok: false, message: 'Already saving a connection.' });
      busy = true;
      try {
        const r = await onSuccess(String(body?.public_token || ''), { institutionName: String(body?.institution?.name || '').slice(0, 80) });
        used = true;
        json(res, 200, { ok: true, institution: r.linked });
        resolveDone(r);
      } catch (e) {
        busy = false;
        json(res, 502, { ok: false, message: e.message });
      }
    } catch (e) {
      if (!res.headersSent) json(res, e.status || 500, { ok: false, message: e.status ? e.message : 'Internal error' });
      else res.end();
    }
  });
  return { server, done, pathToken, fail: (e) => rejectDone(e) };
}
