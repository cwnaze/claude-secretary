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
| `/secretary:briefing` | Morning brief, evening recap and weekly review/preview, saved to `Briefings/`; run on a schedule with [`sec schedule`](#running-jobs-on-a-schedule) |
| `/secretary:inbox` | Triage (urgent/reply/delegate/waiting/FYI/archive/suspicious), reply drafts, gatekeeping |
| `/secretary:calendar` | Free-time search, booking/moving/cancelling, conflicts, scheduling drafts |
| `/secretary:meetings` | Prep briefs and agendas, minutes, action items → follow-ups, recap drafts |
| `/secretary:followups` | To-dos, promises you made, things you're waiting on, nudges, weekly review |
| `/secretary:contacts` | Person notes, birthdays, last contact, keep-in-touch reminders; people you email with are added automatically (`contacts_from_email`) |
| `/secretary:expenses` | Receipts, reimbursements, invoices/bills, monthly budget; optional bank sync through Plaid |
| `/secretary:study` | For students (`study_support: on`): exams and assignments from the calendar and school feeds, study plans booked before each exam, rescheduling missed sessions, grades and a what-if calculator, Study tab |

You don't have to type the commands: "brief me", "when am I free Thursday?" or
"triage my inbox" load the right skill on their own.

## Running jobs on a schedule

`sec schedule install` sets up this computer's scheduler (launchd agents on macOS, crontab on
Linux) to run secretary jobs on their own, from your settings:

| Job | Runs | When |
|---|---|---|
| Morning brief + inbox triage | `claude -p "/secretary:briefing morning scheduled"` | `briefing_morning` on `briefing_days` |
| Evening recap + inbox triage | `claude -p "/secretary:briefing evening scheduled"` | `briefing_evening` on `briefing_days` |
| Inbox triage (an inbox set up) | `claude -p "/secretary:inbox triage scheduled"` | every `triage_every_hours` (default 3) in work hours on `work_days` |
| Bank sync (a bank linked) | `sec plaid sync` (or `claude -p "/secretary:expenses sync scheduled"`) | every 4 hours, `work_start` to `hard_stop` |
| Study scan (students) | `sec study scan` (or `claude -p "/secretary:study scan scheduled"`) | `study_scan_time` |

A scheduled run never asks questions and never sends, invites or messages anyone, whatever your
permissions: replies are left as drafts for you. It may use only `sec` and the tools in
`briefing_allowed_tools`; left at the default, your email and calendar connectors' read and draft
tools are added for you (Gmail, Google Calendar). If a claude.ai connector needs signing in again,
the brief says "Run /mcp to reconnect …" under Heads-up. Each run logs to
`~/.cache/claude-secretary/`, skips a brief that's already written, and uses Claude usage like a
normal chat; the computer has to be on (a Mac that was asleep runs a missed job when it wakes).

`sec schedule` shows what your settings ask for and what's installed (and any hand-made secretary
jobs it didn't write), `sec schedule install` again after changing times or linking a bank,
`sec schedule remove` (or `npx claude-secretary uninstall`) removes them. The dashboard's Settings
page has the same Install and Remove buttons. See
[safety.md](skills/secretary/references/safety.md#scheduled-runs-unattended-mode).

## Permissions

Each is `off` (draft only), `ask` (Claude Code's approval prompt) or `auto`
(your normal Claude Code permission settings apply).

| Setting | Default | Guarded MCP tools (by name) |
|---|---|---|
| `permission_send_email` | off | send / reply / forward on mail servers (Gmail, Outlook, …); `sec email send` (Resend) |
| `permission_send_invites` | off | calendar writes with attendees, RSVP / respond |
| `permission_contact_people` | off | send / post on Slack, Teams, Discord, SMS, … |
| `permission_manage_calendar` | ask | create / update / delete events; `sec ics` writes |

**Draft-only email.** Set `email_mode: draft_only` to lock email to drafts: nothing can
send email, whatever `permission_send_email` says. `sec email send` refuses (exit 3), the
Resend client refuses, the guard denies every send tool in every session (scheduled briefs
and the dashboard chat included), and drafts keep working (the email tool's
drafts, or `sec email draft`). Only you can lift it: in Settings.md, on the dashboard's Settings
page, or with `sec init --set email_mode=normal` in your own terminal. Claude can't: `sec init` refuses
to unlock (or switch to another vault) without a terminal, and the guard denies it in every session.
While unlocked, a `sec init` that turns a `permission_*` up asks you first.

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
  connectors or MCP servers. The dashboard, `sec ics list` and briefs show its
  events from a local copy (in `~/.cache/claude-secretary`, not the vault), read
  again by a short read-only Claude run when it's older than
  `connector_cache_minutes` (default 15) or when you press Refresh, and saved
  by briefs as they go. If the connector needs signing in again, the dashboard
  says so (run `/mcp` in Claude Code).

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
`people due`, `invoices due`, `expenses summary`, `briefing-data`), plus `schedule` for jobs that run on their own, `email` for API-backed inboxes (Resend) and `plaid` for bank sync. It also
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
  **Link a bank**, **Sync now**, and unlink (with a confirmation). Its **Savings goals** panel shows
  each goal from the budget note with how much is saved, what's left, the monthly amount needed
  by its date, the next payment, and whether you're on track or behind. Money moved to savings
  counts toward its goal, never as spending.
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
follow-up, or have it write an email ("draft a reply to Ana saying Thursday works"): it saves a
draft in your email's drafts (or a draft note in the vault), tells you who it's to and the gist,
and the chat shows **Draft saved, not sent**. It never sends. Replies are short and read aloud in
the voice and speed you pick.

How it works: the dashboard runs your own Claude Code on this computer (`claude -p` with the
Secretary plugin, one conversation per browser tab, **New session** to start over). No API key or
hosted service. That session can use `sec` (except keys, setup, the scheduler and the audit log),
your connectors' read and draft tools, and the notes in your vault: it reads and edits them in
place, following your vault's `CLAUDE.md`, but never touches `Settings.md`, `Log.md`, `.obsidian`
or `.git`. It can't send email, invites or messages. Calendar changes and study bookings follow your
**Change your calendar** permission. On *Ask* you get a card with **Confirm** and **Cancel** (or say
"yes" or "no"), and nothing changes until you confirm. *Auto* makes the change at once, *Off*
refuses. This works with the calendar file and with a connected calendar such as Google Calendar
(`calendar_connector`). Each change is logged to `Log.md` with "(via voice)". On the calendar-file
backend only events the secretary made can be changed from here. `chat_max_turns` (default 25) caps
the steps one message may take.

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

MIT, except `skills/secretary/scripts/lib/news-ratings.json`, which is AllSides' work under
CC BY-NC 4.0: AllSides Media Bias Ratings™ by AllSides.com are licensed under a
[Creative Commons Attribution-NonCommercial 4.0 International License](https://creativecommons.org/licenses/by-nc/4.0/)
([ratings](https://www.allsides.com/media-bias/ratings)). Commercial use of that file needs
AllSides' written consent.
