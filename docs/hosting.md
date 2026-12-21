# Hosting the secretary in the cloud

Run the secretary on a server so you can use it from your phone or any device while your computer is
off: the dashboard, with its voice and typed chat, at an address like `https://secretary.example.com`,
and Claude Code's Remote Control session on the server from the Claude app.

Four setups. The first is the default: it is free and keeps every feature.

| Setup | Monthly cost | Dashboard + chat | Remote Control (Claude app) | claude.ai connectors | Disk |
|---|---|---|---|---|---|
| **A. Oracle VM + Cloudflare Tunnel + Access** (default) | $0 | Yes | Yes | Yes | Persistent |
| B. All Oracle: VM + Caddy + passphrase | $0 | Yes | Yes | Yes | Persistent |
| C. All Cloudflare: Container + Access | $5 Workers Paid plan + usage (about $32 if never asleep) | Yes | **No** | **No** | Wiped on every sleep |
| D. All Vercel | Not possible (see below) | | | | |

Why C loses features: a container can't do the browser sign-in, so it uses a `claude setup-token`
token, and Claude Code's docs say that token "can't establish Remote Control sessions or fetch
claude.ai connectors".

## How the dashboard is locked

`sec ui` listens on 127.0.0.1 and only answers requests addressed to localhost. That stays the
default. For a public address it needs a lock, chosen with `dashboard_auth`:

| `dashboard_auth` | Who gets in | Used by |
|---|---|---|
| `off` (default) | This computer only. `sec ui` refuses to start with a public address or a non-loopback `--host`. | Your Mac |
| `cloudflare-access` | Requests carrying a valid Cloudflare Access token: RS256 signature from your team's keys, your app's AUD, your team's issuer, not expired. Checked on every request, static files included, even though cloudflared can check it too. | A, C |
| `password` | A passphrase login (scrypt hash) that sets an HttpOnly, SameSite=Strict, Secure session cookie. Five wrong tries lock the login for 15 minutes. | B |

These settings live only in this machine's pointer file (`~/.claude-secretary.json`, mode 600) or in
environment variables, never in `Settings.md`, and the dashboard's Settings page can't change them,
so the dashboard can't unlock itself.

| Setting | Env var | Example |
|---|---|---|
| `dashboard_auth` | `SECRETARY_DASHBOARD_AUTH` | `cloudflare-access` |
| `dashboard_public_url` | `SECRETARY_PUBLIC_URL` | `https://secretary.example.com` |
| `access_team` | `SECRETARY_ACCESS_TEAM` | your team name (Zero Trust > Settings) |
| `access_aud` | `SECRETARY_ACCESS_AUD` | the Access application's AUD tag |
| `dashboard_hosts` | `SECRETARY_DASHBOARD_HOSTS` | extra Host names (the container setup sets `container`) |
| `dashboard_password_hash` | `SECRETARY_DASHBOARD_PASSWORD_HASH` | written by `sec hosting password` |

Commands: `sec hosting status`, `sec hosting set ...`, `sec hosting password`, `sec hosting check`
(fetches your team's signing keys to test the team name), `sec hosting systemd`, `sec hosting caddy`.
`sec check` also reports hosting problems. `GET /healthz` answers `ok` without a sign-in and says
nothing else; it is there for the container's readiness probe.

## A. Oracle Always Free VM + Cloudflare Tunnel + Access (default, $0)

The VM dials out to Cloudflare, so it opens no inbound ports. Cloudflare Access puts a sign-in page in
front of the subdomain, allowed for your email only.

Assumes your domain's DNS is on Cloudflare.

1. **VM.** In your Oracle home region, create a `VM.Standard.A1.Flex` instance with Ubuntu 24.04
   (aarch64). Always Free covers up to 2 OCPUs and 12 GB of memory in total, and Claude Code needs
   4 GB or more. Keep SSH (port 22, key only) as the only inbound rule.
   - "Out of host capacity" means no free Arm capacity right now: Oracle says to try another
     availability domain or try again later.
   - Oracle may reclaim an Always Free VM that is idle for 7 days (95th-percentile CPU under 20%,
     network under 20%, and memory under 20% on A1). My guess, not Oracle's advice: a smaller VM
     (1 OCPU, 6 GB) keeps normal memory use nearer that line than a 12 GB one.
2. **Install.** Copy `deploy/oracle/setup.sh` to the VM and run `bash setup.sh` as the `ubuntu` user.
   It installs git, tmux, Node.js (Ubuntu 24.04 ships one new enough), `claude-secretary` under
   `~/.local`, and Claude Code with its native installer. It signs in to nothing.
3. **Claude login.** `claude auth login`, choose your claude.ai account, and paste the code back.
   A full login (not `setup-token`) is what Remote Control and claude.ai connectors need.
4. **Vault.** Clone your vault's git repo to `~/vault` (a deploy key or token that can push, limited to
   that repo), then `sec init --vault ~/vault`. Apple Calendar can't be read on Linux: add your iCloud
   calendars as calendar feeds instead.
5. **Tunnel.** In the Cloudflare dashboard, **Networking > Tunnels > Create a tunnel**, name it, choose
   Debian and arm64, and run the install commands it shows on the VM. Then open the tunnel's
   **Routes** tab, **Add route > Published application**: subdomain `secretary`, your domain, service
   URL `http://localhost:7410`. Leave HTTP Host Header empty, so the secretary sees the real host name.
6. **Access.** **Zero Trust > Access controls > Applications > Create new application > Self-hosted
   and private > Add public hostname**, same hostname, with one Allow policy for your email address.
   Access apps deny everyone who matches no Allow policy. Copy the application's Application Audience
   (AUD) tag. Optionally, back in the tunnel route, turn on **Protect with Access** under
   **Additional application settings** so cloudflared checks the token as well.
7. **Point the secretary at it.**
   ```bash
   sec hosting set --auth cloudflare-access --public-url https://secretary.example.com \
     --access-team <team name> --access-aud <AUD tag>
   sec hosting check
   ```
8. **Services.** `sec hosting systemd --out ~/secretary-units`, read the units, then run the command it
   prints. That starts `secretary-ui` (the dashboard, still on 127.0.0.1), `secretary-remote-control`
   (`claude remote-control` in tmux, as the Claude Code docs advise on a remote machine; systemd
   restarts it if it exits after a long network outage) and a timer that commits, pulls and pushes the
   vault every 5 minutes. `secretary-ui` starts a `sec` that follows updates (see
   [After an update](#after-an-update)), never one version's plugin folder.
9. **Phone.** Open `https://secretary.example.com` and sign in through Access: the dashboard's chat
   takes voice and typing. Or open the server's Remote Control session (named `Secretary`; change it
   with `sec hosting systemd --name`) in the Claude app.

Upkeep: `claude auth status --text` shows when the Claude login ends; sign in again before then or
Remote Control disconnects. Editing the same note on your Mac and the server between syncs can conflict
in git.

## B. All Oracle: VM + Caddy + passphrase ($0, no Cloudflare)

Caddy gets a Let's Encrypt certificate and forwards to the secretary; the secretary's passphrase login
is the lock.

1. Steps 1, 3 and 4 of setup A, then `bash setup.sh --public`. That also installs Caddy from its
   official repository and allows ports 80 and 443 in `/etc/iptables/rules.v4` (Oracle's Ubuntu images
   reject other ports there), inserted after the SSH rule so they come before the final REJECT.
2. In the Oracle console, add ingress rules for TCP 80 and 443 to the VCN's security list.
3. Point an A record for `secretary.example.com` at the VM's public IP (with Cloudflare DNS, DNS only,
   not proxied). Caddy needs the name to resolve to the VM and ports 80 and 443 reachable.
4. ```bash
   sec hosting set --auth password --public-url https://secretary.example.com
   sec hosting password
   sec hosting caddy | sudo tee /etc/caddy/Caddyfile && sudo systemctl reload caddy
   ```
   Caddy passes the Host header through unchanged, which the secretary checks.
5. Step 8 (and 9) of setup A.

Trade-off: the sign-in page is on the open internet. It allows 5 wrong tries per 15 minutes, so use a
long passphrase.

## C. All Cloudflare: Container + Access (paid)

`deploy/cloudflare-containers/` holds a Worker, a Dockerfile and an entrypoint. The Worker passes
requests to one container (`standard-1`: 1/2 vCPU, 4 GiB, 8 GB disk), started on demand and stopped
after `SLEEP_AFTER_MINUTES` of no requests.

Costs (Workers Paid plan): $5 a month, then memory at $0.0000025 per GiB-second after 25 GiB-hours,
disk at $0.00000007 per GB-second after 200 GB-hours, CPU only while busy. Never asleep, that's about
$26 of memory plus $1.42 of disk plus the $5 plan, about $32; asleep most of the day, much less.

Limits, from Cloudflare's docs: "All disk is ephemeral by default", host restarts happen "on an
irregular cadence", and "Cloudflare does not guarantee that any container instance will run for a set
period". So the entrypoint clones the vault on every start (a cold start takes as long as the clone),
pushes changes every 5 minutes and on SIGTERM, and anything not yet pushed when a container is killed
is lost. Containers are a beta API: check the code against the docs before deploying.

1. Put your vault in a git repo the container can push to (a token limited to that repo).
2. Edit `vars` in `wrangler.jsonc` (public URL, team name), then from that folder, with Docker running:
   ```bash
   npx wrangler secret put CLAUDE_CODE_OAUTH_TOKEN   # from `claude setup-token` on your computer
   npx wrangler secret put VAULT_GIT_URL
   npx wrangler secret put SECRETARY_ACCESS_AUD
   npx wrangler deploy
   ```
3. Give the Worker your subdomain as a custom domain and put that hostname behind Cloudflare Access
   (Zero Trust > Access controls > Applications, self-hosted, your email only). The Worker refuses any
   request without an Access token, and the secretary verifies the token again.

There is no Remote Control session in this setup, so use the dashboard and its chat from your phone.

## After an update

A running dashboard keeps serving the version it started with until it restarts. `sec update` (or
`npx claude-secretary@latest update`) finds it, because `sec ui` records itself in
`~/.cache/claude-secretary/dashboard-<port>.json` (pid, port, host, version, the folder it runs from
and how it was started), and after your yes:

- **The `secretary-ui` unit from `sec hosting systemd`**: its `ExecStart` runs the global `sec` (the npm
  package's, which `npm install -g` updates in place) or, when there is none,
  `~/.local/share/claude-secretary/sec-launch.mjs`, a small launcher that starts the plugin copy Claude
  Code has installed. A unit written before 1.2.1 named one version's folder
  (`~/.claude/plugins/cache/cwnaze/secretary/<version>/`), so every restart brought that version back
  and the service broke once the folder was cleaned up. The update repoints such a unit (only
  `ExecStart` changes, and only in a unit that `sec hosting systemd` wrote), then runs
  `systemctl daemon-reload` and `systemctl try-restart`. A system unit needs root: it uses `sudo -n`,
  which never asks for a password, and when that can't run the update prints the commands to type.
- **A launchd agent or another systemd unit**: restarted through its service
  (`launchctl kickstart -k gui/<uid>/<label>`, `systemctl restart <unit>`), then checked: the update
  waits for the new process and says which version it serves. If the agent or unit starts sec from a
  versioned folder itself, the update says so and leaves it alone, since it didn't write it: change
  its command to `node ~/.local/share/claude-secretary/sec-launch.mjs ui …` (or the global `sec`).
  A dashboard counts as the unit's only while it is the unit's main process (`systemctl show -p
  MainPID`). One you start inside another unit, say in the tmux of `secretary-remote-control`, counts
  as started by hand, so that unit is never restarted; when systemd can't tell, nothing is restarted
  and the update prints the command instead.
- **A dashboard started by hand** is never stopped by the update. It tells you to run
  `sec ui restart` (`npx claude-secretary@latest ui restart` outside Claude Code), which stops it and
  starts the newest version in the background with the same port and host, logging to
  `~/.cache/claude-secretary/dashboard-<port>.log`. Or press Ctrl-C and start `sec ui` again.

`sec ui status` lists the dashboards running on this computer. `GET /api/home` includes the server's
`version`, the `installed_version` on disk and `restart_needed: true` once a newer version is installed
than the one it runs. A dashboard started before 1.2.1 left no record, so the update only notices it
when it answers on port 7410; restart that one yourself once.

## D. All Vercel: not possible

Vercel can't run the secretary as built:

- **Vercel Functions** run per request and stop after 300 seconds on Hobby (800 on Pro), with at most
  2 GB of memory on Hobby (4 GB on Pro). The secretary is a server that runs all the time, starts
  Claude Code (which needs 4 GB of RAM or more) and reads and writes the vault on disk.
- **Vercel Sandbox** can run a long process with open ports, but a session lasts at most 45 minutes on
  Hobby and 24 hours on Pro ($20 a month), and Hobby includes 5 hours of active CPU a month. Something
  would have to start it again every day, and it would go offline each time.

Serving only the dashboard's static files from Vercel would show no data, so this PR adds no Vercel
setup. Use A, or B if you'd rather not use Cloudflare.

## Sources

- Cloudflare: [Validate Access JWTs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/),
  [Tunnel origin parameters](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/),
  [Create a tunnel (dashboard)](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/),
  [Self-hosted public application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/),
  [Team name FAQ](https://developers.cloudflare.com/cloudflare-one/faq/getting-started-faq/),
  [Containers: get started](https://developers.cloudflare.com/containers/get-started/),
  [pricing](https://developers.cloudflare.com/containers/platform/pricing/),
  [FAQ](https://developers.cloudflare.com/containers/faq/),
  [architecture](https://developers.cloudflare.com/containers/platform-details/architecture/),
  [Workers and Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
- Oracle: [Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm),
  [Enabling network traffic to Ubuntu images](https://blogs.oracle.com/developers/post/enabling-network-traffic-to-ubuntu-images-in-oracle-cloud-infrastructure)
- Claude Code: [setup](https://code.claude.com/docs/en/setup.md), [authentication](https://code.claude.com/docs/en/authentication.md),
  [Remote Control](https://code.claude.com/docs/en/remote-control.md)
- Caddy: [install](https://caddyserver.com/docs/install), [reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy),
  [automatic HTTPS](https://caddyserver.com/docs/automatic-https)
- Vercel: [Functions limits](https://vercel.com/docs/functions/limitations), [Sandbox pricing and limits](https://vercel.com/docs/sandbox/pricing)
