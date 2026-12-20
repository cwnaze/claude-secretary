#!/usr/bin/env bash
# Install the secretary on an Ubuntu server (written for an Oracle Cloud Always Free Ampere A1 VM).
# Run it as the login user (ubuntu), not root:   bash setup.sh            (Cloudflare Tunnel in front)
#                                                 bash setup.sh --public   (no Cloudflare: Caddy + passphrase)
# It installs packages and opens ports on this machine only. It never signs in to anything: the
# Claude login, the Cloudflare tunnel token and your vault's git access are steps you do yourself
# (see docs/hosting.md). Safe to run again.
set -euo pipefail

PUBLIC=0
[ "${1:-}" = "--public" ] && PUBLIC=1
[ "$(id -u)" -eq 0 ] && { echo "Run this as your normal user (it uses sudo where needed), not as root." >&2; exit 1; }

echo "== Packages: git, tmux, Node.js"
sudo apt-get update -q
sudo apt-get install -y -q git tmux curl ca-certificates nodejs npm

node_ok=$(node -e 'const [a,b]=process.versions.node.split(".").map(Number);console.log(a>18||(a===18&&b>=17)?1:0)')
[ "$node_ok" = 1 ] || { echo "Node $(node -v) is older than 18.17. Use Ubuntu 24.04 or newer, or install a newer Node first." >&2; exit 1; }

echo "== claude-secretary (npm, installed under ~/.local)"
npm config set prefix "$HOME/.local"
npm install -g claude-secretary
grep -q 'HOME/.local/bin' "$HOME/.profile" 2>/dev/null || echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.profile"
export PATH="$HOME/.local/bin:$PATH"

echo "== Claude Code (native installer from claude.ai; it updates itself)"
command -v claude >/dev/null || curl -fsSL https://claude.ai/install.sh | bash

if [ "$PUBLIC" = 1 ]; then
  echo "== Caddy (HTTPS and the public address; packages from Caddy's official repository)"
  if ! command -v caddy >/dev/null; then
    sudo apt-get install -y -q debian-keyring debian-archive-keyring apt-transport-https gnupg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
    sudo apt-get update -q && sudo apt-get install -y -q caddy
  fi
  echo "== Host firewall: allow 80 and 443 (Oracle's Ubuntu images block them in /etc/iptables/rules.v4)"
  RULES=/etc/iptables/rules.v4
  if [ -f "$RULES" ]; then
    for port in 443 80; do
      if ! sudo grep -q -- "--dport $port -j ACCEPT" "$RULES"; then
        # insert right after the SSH rule, so it sits before the final REJECT
        sudo sed -i "/--dport 22 -j ACCEPT/a -A INPUT -p tcp -m state --state NEW -m tcp --dport $port -j ACCEPT" "$RULES"
      fi
    done
    sudo iptables-restore < "$RULES"
  else
    echo "   $RULES not found: open ports 80 and 443 in this machine's firewall yourself."
  fi
fi

cat <<NEXT

Done. Next steps (docs/hosting.md has the details):
  1. claude auth login              sign in with your claude.ai account (paste the code back here)
  2. git clone <your vault repo> ~/vault, then: sec init --vault ~/vault
NEXT
if [ "$PUBLIC" = 1 ]; then cat <<NEXT
  3. sec hosting set --auth password --public-url https://secretary.example.com
     sec hosting password
  4. sec hosting caddy | sudo tee /etc/caddy/Caddyfile && sudo systemctl reload caddy
     (also open ports 80 and 443 in the VCN's security list in the Oracle console)
NEXT
else cat <<NEXT
  3. Install cloudflared and your tunnel with the commands Cloudflare's dashboard shows
     (Networking > Tunnels > Create a tunnel, Debian, arm64), then add the route and Access app.
  4. sec hosting set --auth cloudflare-access --public-url https://secretary.example.com \\
       --access-team <team> --access-aud <AUD tag>   and   sec hosting check
NEXT
fi
cat <<NEXT
  5. sec hosting systemd --out ~/secretary-units   (read them), then run the command it prints to
     install and start secretary-ui, secretary-remote-control and the vault sync timer.
NEXT
