#!/bin/sh
# Starts the secretary in a Cloudflare Container. The disk is empty on every start, so the vault is
# cloned from git and pushed back every few minutes and when the container is told to stop.
set -eu

: "${VAULT_GIT_URL:?set the VAULT_GIT_URL secret (npx wrangler secret put VAULT_GIT_URL)}"
: "${CLAUDE_CODE_OAUTH_TOKEN:?set the CLAUDE_CODE_OAUTH_TOKEN secret from claude setup-token}"
: "${SECRETARY_ACCESS_TEAM:?set SECRETARY_ACCESS_TEAM in wrangler.jsonc}"
: "${SECRETARY_ACCESS_AUD:?set the SECRETARY_ACCESS_AUD secret}"
: "${SECRETARY_PUBLIC_URL:?set SECRETARY_PUBLIC_URL in wrangler.jsonc}"

VAULT="$HOME/vault"
export SECRETARY_DASHBOARD_AUTH=cloudflare-access
# The Worker forwards requests to the container addressed to the host "container".
export SECRETARY_DASHBOARD_HOSTS=container

git clone --quiet "$VAULT_GIT_URL" "$VAULT"
git -C "$VAULT" config user.name "${GIT_AUTHOR_NAME:-Secretary}"
git -C "$VAULT" config user.email "${GIT_AUTHOR_EMAIL:-secretary@localhost}"
# Point sec at the vault without rewriting its Settings.md (that file syncs to your other machines).
umask 077
printf '{"vault":"%s","root":"%s"}\n' "$VAULT" "${SECRETARY_ROOT:-Secretary}" > "$HOME/.claude-secretary.json"
[ -f "$VAULT/${SECRETARY_ROOT:-Secretary}/Settings.md" ] || { echo "No ${SECRETARY_ROOT:-Secretary}/Settings.md in the vault repo: run sec init on your own computer first and push the vault." >&2; exit 1; }

sync_vault() {
  ( cd "$VAULT" \
    && git add -A \
    && { git diff --cached --quiet || git commit -q -m "secretary: sync from Cloudflare container"; } \
    && git pull --rebase --autostash -q \
    && git push -q ) || echo "vault sync failed; will retry" >&2
}

( while sleep "${SYNC_EVERY_SECONDS:-300}"; do sync_vault; done ) &
SYNC_PID=$!

sec ui --host 0.0.0.0 --port 8080 &
UI_PID=$!

stop() { kill "$UI_PID" 2>/dev/null || true; sync_vault; kill "$SYNC_PID" 2>/dev/null || true; exit 0; }
trap stop TERM INT
wait "$UI_PID"
