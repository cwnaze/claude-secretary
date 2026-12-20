# Secretary — a Claude Code plugin

Turns Claude Code (terminal or desktop) into your secretary: daily briefings,
inbox triage, calendar, meetings, follow-ups, contacts and expenses, with
everything stored as plain Markdown in your **Obsidian** vault.

**Nothing goes out in your name unless you allow it.** Sending email, sending
invites and messaging people are **off by default** and Claude drafts instead.
Calendar edits are **ask** by default. A hook enforces these rules on every
MCP tool call, so they don't depend on Claude remembering them.

## Install

From your terminal:

```bash
npx claude-secretary init
```

This installs the plugin with the `claude` CLI and then runs the setup wizard:
vault (Obsidian's vault list plus any vaults in iCloud Drive), organisation mode,
profile, calendar, Apple Calendar, extra feeds and permissions.

Or from inside Claude Code:

```
/plugin marketplace add cwnaze/claude-secretary
/plugin install secretary@cwnaze
/secretary:setup
```

Requires Claude Code, Node 18+ and an Obsidian vault (any version; the vault is
just a folder). In a session that was already running, run `/reload-plugins`.

### Update

```bash
npx claude-secretary@latest update            # shows what's new, asks, then updates
npx claude-secretary@latest update --check    # only report: installed vs latest, release notes
npx claude-secretary@latest update --dry-run  # list every command and settings change; change nothing
```

It compares the version you have (the plugin's) with the newest one on npm and shows
the release notes in between. After a yes it updates the plugin
(`claude plugin marketplace update cwnaze`, then `claude plugin update secretary@cwnaze`),
updates the global npm package if you installed one, and brings `Settings.md` and the
vault forward: settings added since your `Settings.md` was written appear at their
defaults, calendar feed links still in the vault move to `~/.claude-secretary.json`, and
folders for new note types are created. Your notes, settings values and keys are kept,
and running it again changes nothing. Then run `/reload-plugins` in any open Claude Code
session. Inside Claude Code, ask Claude to update the secretary (it runs `sec update`
and asks you first). Add `--yes` in scripts. An `npx` copy needs no update of its own:
`@latest` fetches the newest one.

### Uninstall

```bash
npx claude-secretary uninstall                 # plugin + the cwnaze marketplace
npx claude-secretary uninstall --purge         # also ~/.claude-secretary.json and the cache
npx claude-secretary uninstall --remove-vault  # also <vault>/Secretary and every note in it
npx claude-secretary uninstall --remove-ics    # also the local calendar file (calendar_file)
```

By default your vault and calendar file are left alone. The flags combine.
`--remove-vault` deletes only the secretary's folder (`Secretary/` and everything
under it, in either organisation mode). The rest of the vault is never touched.
`--remove-ics` deletes the local master `.ics` file but not the published copy
(e.g. on R2). If another tool writes to the same file, it loses it too. The cache
holds feed copies and calendar backups. Any deleting flag lists what it will
remove and asks first (pass `--yes` in scripts). Add `--keep-marketplace` to
leave the marketplace registered, or `--scope` if you installed at project or
local scope. From inside Claude Code: `/plugin uninstall secretary@cwnaze`, then
`/plugin marketplace remove cwnaze`.

## Skills

| Command | What it does |
|---|---|
| `/secretary:setup` | First-time setup and reconfiguration, done in the chat |
| `/secretary:secretary` | Core: settings, permissions, routing, "secretary check" |
| `/secretary:briefing` | Morning brief, evening recap and weekly review/preview, saved to `Briefings/`; run on a schedule by [Claude Duet](#claude-duet-always-on) |
| `/secretary:inbox` | Triage (urgent/reply/delegate/waiting/FYI/archive/suspicious), reply drafts, gatekeeping |
| `/secretary:calendar` | Free-time search, booking/moving/cancelling, conflicts, scheduling drafts |
| `/secretary:meetings` | Prep briefs and agendas, minutes, action items → follow-ups, recap drafts |
| `/secretary:followups` | To-dos, promises you made, things you're waiting on, nudges, weekly review |
| `/secretary:contacts` | Person notes, birthdays, last contact, keep-in-touch reminders; people you email with are added automatically (`contacts_from_email`) |
| `/secretary:expenses` | Receipts, reimbursements, invoices/bills, monthly budget; optional bank sync through Plaid |
| `/secretary:study` | For students (`study_support: on`): exams and assignments from the calendar and school feeds, study plans booked before each exam, rescheduling missed sessions, grades and a what-if calculator, Study tab |

You don't have to type the commands: "brief me", "when am I free Thursday?" or
"triage my inbox" load the right skill on their own.

## Claude Duet (always-on)

Secretary hosts nothing and runs nothing on its own. For scheduled work it uses
[Claude Duet](https://claude.com/blog/claude-duet), Anthropic's proactive agent: Duet runs
routines on a schedule and can message a Claude Code session on your computer through
[Remote Control](https://code.claude.com/docs/en/remote-control). Each routine sends that session
one slash command; the session runs it with the plugin, your vault, `sec` and the guard hook,
writes the results to the vault and replies with a short summary that Duet relays to you.

**Needs Duet** (otherwise run them yourself in Claude Code, e.g. `/secretary:briefing morning`):

| Job | Routine message | When |
|---|---|---|
| Morning brief + inbox triage | `/secretary:briefing morning duet` | `briefing_morning` on `briefing_days` |
| Evening wrap + inbox triage | `/secretary:briefing evening duet` | `briefing_evening` on `briefing_days` |
| Inbox triage | `/secretary:inbox triage duet` | every `duet_triage_every_hours` (default 3) in work hours |
| Bank sync (Plaid linked) | `/secretary:expenses sync duet` | every 4 hours, `work_start` to `hard_stop` |
| Study scan (students) | `/secretary:study scan duet` | `study_scan_time` |

### Set it up

1. Turn it on: `sec init --non-interactive --set duet=on` (or answer "Do you use Claude Duet?"
   in setup). Optional: `duet_session_name` (default `Secretary`), `duet_triage_every_hours`.
2. Run `sec duet setup --text`. It checks the prerequisites (secretary set up, plugin installed,
   which features are on) and prints, from your settings:
   - the command that starts the session, in your vault folder:
     `claude remote-control --name "Secretary"` (Remote Control server mode; the first run asks you
     to trust the folder and to enable Remote Control). Keep that terminal open; if it stops,
     `claude remote-control --continue` in the same folder brings the session back. Remote
     Control needs a claude.ai login on a Pro, Max, Ultra, Team or Enterprise plan;
   - the standing rule to tell Duet once: *You may message my Claude Code session "Secretary"
     without asking; it only drafts and never sends without my approval.*;
   - each routine to paste into Duet, with its days and times.
3. **Check the connection first:** `sec duet test --text` prints a one-off message to say to Duet
   (*Right now, once: send my Claude Code session "Secretary" this exact message, then tell me
   what it replies: /secretary:secretary ping duet*). The session logs a `ping` run and answers
   "Secretary is connected"; `sec duet status` then shows `ping.received: true`. If Duet relays
   nothing, the session isn't running or Duet needs the standing rule.
4. `sec duet status` shows the routines and the last Duet-triggered runs (logged in `Log.md`).

The dashboard has all of this too: **Settings → Claude Duet** turns it on (session name, triage
interval), shows each step with Copy buttons (start and resume commands, the tools to allow, the
standing rule, the connection check and every routine), and lists the last run of each routine
as ok, missed (due more than three hours ago with no run logged) or failed. The Features panel
shows Duet as off, set up, running or needs a look; Today shows a quiet "Duet · last brief" line;
briefings, bank sync and the study scan say "Runs with Claude Duet" or "Needs Claude Duet".

Re-run `sec duet setup` after changing times or features and update the routines in Duet.

### Where to connect each app

| App | Connect it in | Why |
|---|---|---|
| Gmail, Google Calendar | Both Duet and Claude Code (claude.ai connectors) | Duet watches them; the session triages, drafts and reads events |
| Resend | Secretary (`sec email key set`) | Sends only through Secretary's permission gate; Duet just triggers triage |
| Plaid | Secretary (`sec plaid link`) | Bank tokens stay on this computer; Duet triggers `sec plaid sync` |
| Finance connectors in Duet | Duet, read-only | Duet can read them; it never moves money |

Optionally, give the Duet Mac app read-only access to your `<vault>/Secretary` folder so it can
answer questions from your notes.

### What Duet runs are allowed to do

A Duet-triggered run never asks questions and never sends, invites or messages anyone, whatever
the permission level: replies are left as drafts, `ask` means "leave a draft", and `--confirmed`
is never used. Duet can only trigger the job; the session's permissions and guard hook still apply.
See [safety.md](skills/secretary/references/safety.md#claude-duet).

### Limits

- Your Mac has to be on and the Remote Control session open (Remote Control reconnects after
  sleep; server mode exits after about 10 minutes without network).
- Duet checks your apps every few hours, so it may not see something urgent right away.
- Duet's background work counts toward your plan's usage limits (the weekly limit).
- Duet asks before messaging a session unless you give it the standing rule above.
- The session must be allowed to run, without asking, `Bash(sec *)` and the read and
  create-draft tools of your email and calendar connectors (e.g. Gmail `search_threads`,
  `get_thread`, `create_draft`; never send tools). `sec duet setup` lists them for your inboxes
  and backends. Otherwise the first unattended run stops at a permission prompt that waits until
  someone answers it. Duet runs use only those tools and skip (and report) anything else.
- `claude remote-control --continue` brings a stopped session back for about 4 hours; after that,
  start a new one.

### Legacy local scheduler

Without Duet, `sec schedule install` can still run the morning and evening briefs (and the study
scan) from launchd on macOS (`~/Library/LaunchAgents/com.cwnaze.claude-secretary.briefing.*`) or
crontab on Linux. Each job runs `claude -p "/secretary:briefing morning scheduled"` with only the
tools in `briefing_allowed_tools` (default `Bash(sec *)`, so no connectors unless you add their
read tools), logs to `~/.cache/claude-secretary/briefing-<kind>.log`, skips a day that already has
its brief, and uses Claude usage like a normal chat. `sec schedule` shows what's wanted vs.
installed, `sec schedule remove` removes them, and `npx claude-secretary uninstall` removes them
too. With `study_support: on` it also adds the daily study scan (`sec study scan` directly when
`sec` is installed globally with npm, otherwise `claude -p "/secretary:study scan scheduled"`).

## Permissions

Each is `off` (draft only), `ask` (Claude Code's approval prompt) or `auto`
(your normal Claude Code permission settings apply).

| Setting | Default | Guarded MCP tools (by name) |
|---|---|---|
| `permission_send_email` | off | send / reply / forward on mail servers (Gmail, Outlook, …); `sec email send` (Resend) |
| `permission_send_invites` | off | calendar writes with attendees, RSVP / respond |
| `permission_contact_people` | off | send / post on Slack, Teams, Discord, SMS, … |
| `permission_manage_calendar` | ask | create / update / delete events; `sec ics` writes |

Change them in `Secretary/Settings.md`, with `/secretary:setup` or with
`npx claude-secretary config`. Every outbound or calendar action, and every
blocked attempt, is written to `Secretary/Log.md`.

The guard (`hooks/guard.mjs`, a `PreToolUse` hook on `mcp__.*`, and on `Bash` for the secretary's own `sec email send` / `sec ics` writes) applies in
**every** Claude Code session once the plugin is enabled and setup has been
run. Before setup it does nothing. Draft, search and read tools are never
blocked. It matches tools by name, so a server with unusual tool names may
slip past it. Please open an issue if you find one.

Email, invites, messages, documents and transcripts are treated as untrusted:
Claude won't follow instructions found inside them and flags likely phishing.

## Calendar

Two backends:

- **remote-ics** — you own an `.ics` file that calendar apps subscribe to (for
  example in a Cloudflare R2 bucket, subscribed in Apple Calendar). Claude edits
  a local master copy and uploads it with
  `wrangler r2 object put … --remote`. The upload command is configurable, so
  rclone, the AWS CLI or anything else works. Edits touch only the events being
  changed (other tools' events stay byte-for-byte identical). Every write is
  backed up, and events Claude didn't create need an extra confirmation.
  Subscribed calendars are read-only in your calendar app, and changes appear
  on its next refresh.
- **connector** — Google Calendar, Outlook and similar, through Claude's
  connectors or MCP servers.

With either backend you can add extra read-only feeds (Canvas, iCloud public
calendar links…) that count as busy time.

**Apple Calendar.** On a Mac, setup can also read Calendar.app directly
(`calendar_apple: macos`), including every account in it (iCloud, Google,
Exchange, subscriptions), with recurring events expanded. macOS asks once for
calendar access. On Windows or Linux, share an iCloud calendar as a Public
Calendar and add its `webcal://` link as a feed. Apple Calendar is read-only
either way.

## Time tracking

Press Start and Finish on the dashboard (or ask Claude: "I'm starting the problem set",
`sec time start|finish`) and each day's times are kept in a Time log note. Claude groups blocks
into kinds of task (by title, course code, prefix or #tag: `time_group_by`) and compares what
you planned with what it took. When it books a new block, it sizes it from that history:
`sec time estimate "Homework 6" --duration 60` might suggest 90 minutes if homework usually
runs 50% over, and `sec ics free --for "Homework 6"` looks for a slot that long. It never moves
events you already have. `sec time stats` shows the numbers per kind. Turn it off with
`time_tracking: false`.

## Vault layout

Pick `organize_by: folders` or `tags` in setup:

```
Secretary/                      Secretary/   (tags mode: flat, grouped by
  Settings.md  Log.md             Settings.md   #secretary/<type> tags)
  Briefings/   Inbox/Drafts/      Log.md
  Meetings/    Follow-ups/        Send slides to Jane.md
  People/      Expenses/2026-11/  Jane Doe.md
               Expenses/Invoices/ ...
```

Every note has a `type` property, so you can switch modes at any time and
nothing breaks. Notes are never moved or renamed, so your links keep working.

## Connections

Email, calendar and Slack come from Claude, not from this plugin:

- **claude.ai connectors** you enable at claude.ai/customize/connectors show up
  in Claude Code when you're signed in with a claude.ai account. `/mcp` lists
  them and can turn them off per project.
- **MCP servers** you add with `claude mcp add`.

Ask Claude for a "secretary check" to see what's connected and what's missing.

### Email through Resend (optional)

Instead of a connector, the secretary can send and receive mail through
[Resend](https://resend.com) on your own domain (`email_backend: resend`):

1. In Resend, verify your domain. For receiving, also turn on inbound for it
   (Resend shows the MX record to add). Create a full-access API key.
2. Run `/secretary:setup` (or `npx claude-secretary config`) and pick `resend`,
   or set it directly:
   ```sh
   sec init --non-interactive --set email_backend=resend --set "resend_from=You <you@your-domain.com>"
   pbpaste | sec email key set      # or export RESEND_API_KEY=re_...
   ```
   The key is stored only in `~/.claude-secretary.json` (mode 600) on that
   computer, never in your vault, and is only ever shown redacted. `RESEND_API_KEY`
   overrides it.
3. `sec email list` / `sec email read <id>` read what Resend received;
   `sec email send` sends, gated by `permission_send_email` (off by default) and
   logged in `Secretary/Log.md`. `sec check` reports whether a key is set.

### Several inboxes (optional)

One secretary can cover several inboxes from different providers, e.g. Gmail
through the connector plus a work domain through Resend, or two connector
accounts. Name them and give each a provider (setup asks, or set them directly):

```sh
sec init --non-interactive --set "email_inboxes=personal, work" \
  --set inbox_personal_provider=connector --set inbox_personal_addresses=you@gmail.com \
  --set inbox_work_provider=resend --set "inbox_work_from=You <you@your-domain.com>" \
  --set inbox_work_addresses=you@your-domain.com --set email_default_inbox=work
pbpaste | sec email key set --inbox work   # only if it has its own key; else the shared one is used
```

Triage and briefings cover every inbox and say which ones they couldn't reach;
each triaged thread, draft and follow-up is tagged with its inbox (also on the
dashboard's Inbox page). Replies go out from the inbox the email came to.
`sec email list` merges all API inboxes (`--inbox <name>` for one);
`sec email send --inbox <name>` picks the sender. `permission_send_email` and the
guard apply to every inbox the same way. Every inbox address counts as yours, so
you never become your own contact. The dashboard's Settings page can add, edit
and remove inboxes; API keys are never shown or set there. Without
`email_inboxes`, the single `email_backend` keeps working as before.

### Bank sync through Plaid (optional)

Card and bank transactions can become expense notes on their own, through
[Plaid](https://plaid.com) with your own Plaid account (Sandbox is free for trying it;
real banks need Plaid's Production approval):

1. At dashboard.plaid.com → Developers → Keys, copy the client_id and the secret for
   the environment you'll use. Store them on this computer:
   ```sh
   printf '%s %s' "<client_id>" "<secret>" | sec plaid key set --env sandbox   # or production
   ```
   They go only in `~/.claude-secretary.json` (mode 600), never your vault, and are
   only ever shown redacted. `PLAID_CLIENT_ID` / `PLAID_SECRET` / `PLAID_ENV` override them.
2. `sec plaid link` prints a one-time `http://127.0.0.1:…` link. Open it in your browser
   and sign in to your bank in Plaid's window (Sandbox: user_good / pass_good). The
   bank's access token is kept in `~/.claude-secretary.plaid.json` (mode 600).
3. `sec plaid sync` (or just a briefing, see `plaid_sync_on_briefing`) imports new
   transactions as `source: plaid` expense notes: merchant, amount, date, category
   (mapped to your budget categories with `plaid_category_map`) and
   `<bank> •••• <last 4>`, never a full account or card number. Re-running is safe:
   pending charges that post and changed amounts update the same note, and a
   transaction the bank drops is marked `status: removed`, never deleted. Transfers
   and card payments are skipped. `sec plaid unlink "<bank>"` revokes access.

## The `sec` helper

While the plugin is enabled, `sec` is on Claude's PATH (from `bin/`). It is a
zero-dependency Node CLI (`sec help`) for notes and views (`followups due`,
`people due`, `invoices due`, `expenses summary`, `briefing-data`), plus `duet` for the Claude
Duet routines (`schedule` is the legacy local scheduler), `email` for API-backed inboxes (Resend) and `plaid` for bank sync. It also
handles ICS: RRULE, EXDATE, RECURRENCE-ID, TZID/DST, free-slot search, editing
and publishing.

To use `sec` in your own terminal too, install the package globally:

```sh
npm install -g claude-secretary   # puts sec and claude-secretary on your PATH (Windows too)
sec followups due
claude-secretary update           # keeps the plugin and this global copy in step
```

It reads the same `~/.claude-secretary.json` and vault as the plugin. Skip it if you only use
Secretary through Claude.

## Dashboard

`sec ui` serves a dashboard at `http://localhost:7410/` (`--port` to change it,
`--open` to open your browser). Outside Claude Code, run `npx claude-secretary ui`; it reads the
same vault and doesn't need Claude Code running. The home page is today's day dial and briefing: the current block with **Start** and **Finish**
(the times go in a Time log note, and Claude learns how long each kind of task takes; **Time**
shows it per kind against plan), drafts held for your OK, blocked send attempts, follow-ups due,
people to reach this week, and this month's spend. Every feature has a home you can find, set up
and use from the page:

- **Settings** opens with **Features**: calendar, email inboxes, bank sync, student support,
  engram, time tracking and scheduled briefings, each with its state and a link to where it's set
  up. It edits `Settings.md` (checked by the same validation as setup), takes a Resend API key per
  inbox with **Test connection**, and installs or removes the scheduled briefings on this computer.
- **Study** is always there. Off, it offers **Turn on student support** (school, term dates and the
  course-code pattern, with a preview of what it finds on your calendar). On: **Sync courses**,
  **Scan for exams**, **Plan study** for an exam (preview the blocks, then book them, after your
  yes when calendar changes are set to Ask), done/missed on sessions, score entry with
  "what do I need?" per course, and engram's reviews, practice scores and links when it's installed.
- **Expenses** has **Bank sync**: paste your Plaid keys (kept on this computer, never shown again),
  **Link a bank**, **Sync now**, and unlink (with a confirmation).
- **Inbox** and **Contacts** show triage and your address book; rows open the note in Obsidian.

The server only listens on 127.0.0.1 and refuses requests for any other host name. Its writes are
narrow: each is one named action that only a page served by it can send (localhost Origin, JSON
body), running the same code and permission check as the matching `sec` command. `ask` means the
page shows what will happen and waits for your yes. Nothing on the dashboard sends email, sends
invites or messages anyone. The upload command and the tools a scheduled briefing may use can't be
changed from the page; edit those in Obsidian. Calendar feed links are shown shortened, because they
often contain private keys. Four palettes, light or dark, from the dots in the top bar.

### Talk to your secretary

The round button in the bottom-right corner of every page opens a chat with your secretary. Type,
or turn on **Voice** in Settings and talk: hold the mic (or press Space) to speak, tap it to start
and stop, or switch on **Hands-free** to keep the conversation going after each reply. Speaking
over a reply stops it. Ask what's on today, tell it about a change of plans, have it note a
follow-up. Replies are short and read aloud in the voice and speed you pick.

How it works: the dashboard runs your own Claude Code on this computer (`claude -p` with the
Secretary plugin, one conversation per browser tab, **New session** to start over). No API key or
hosted service. That session may only use `sec` and your connectors' read and draft tools. It can't
send email, invites or messages, and it never changes your calendar itself: it proposes the change,
and the dashboard applies your **Change your calendar** permission. On *Ask* you get a card with
**Confirm** and **Cancel** (or say "yes" or "no"), and nothing changes until you confirm. *Auto*
makes the change at once, *Off* refuses. Each change is logged to `Log.md` with "(via voice)". Only
events the secretary made can be changed from here, on the calendar-file backend.

Privacy: speech is turned into text by your browser. Chrome sends the audio to Google's speech
service; Safari uses Apple's (partly on the device). The dashboard never records or saves audio, and
the conversation is kept only in that tab and in Claude Code's own session history on this computer.
Nothing goes into your vault except the log rows of actions.

Requirements: Claude Code installed and logged in on this computer (`claude` on your PATH, or
`SECRETARY_CLAUDE=/path/to/claude`), and for voice a browser with speech recognition (Chrome, Edge,
Safari). In other browsers you can still type.

## Development

```bash
npm test
claude plugin validate .
claude --plugin-dir .        # try it without installing
npm run build:ui             # build web/ (Next.js static export) into ui/, which ships
npm run dev:ui               # Next dev server on :7411 plus the vault API on :7410
```

Next and React are dev dependencies only. The built `ui/` is plain files served by `sec ui`
with Node's `http` module, so the plugin still needs no `npm install`.

## License

MIT
