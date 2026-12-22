<div align="center">

# Secretary

**A personal secretary for Claude Code, kept in your Obsidian vault.**

Briefings, inbox triage, calendar, meetings, follow-ups, contacts, expenses and study plans,
stored as plain Markdown you own. Nothing goes out in your name unless you allow it.

[![npm](https://img.shields.io/npm/v/claude-secretary?color=c08552&label=npm)](https://www.npmjs.com/package/claude-secretary)
[![Release](https://img.shields.io/github/actions/workflow/status/cwnaze/claude-secretary/release.yml?branch=main&label=release)](https://github.com/cwnaze/claude-secretary/actions/workflows/release.yml)
[![Node](https://img.shields.io/node/v/claude-secretary?color=5a7d6a)](package.json)
[![License](https://img.shields.io/badge/license-MIT%20%2B%20CC%20BY--NC%204.0-6b6b6b)](#license)
[![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-d97757)](https://code.claude.com/docs/en/plugins)

[Quick start](#quick-start) · [Features](#features) · [Dashboard](#the-dashboard) · [Updating](#updating) · [Safety](#safety-and-permissions) · [Docs](#documentation)

<img src="docs/images/today.png" alt="The Secretary dashboard's Today page: a day dial with each calendar block, the current block with Start and Finish, and the morning briefing" width="900">

<sub>Every screenshot uses a made-up demo vault (<code>scripts/screenshots.mjs</code>), never real data.</sub>

</div>

---

## Why Secretary

Claude Code is already good at reading your mail and calendar through its connectors. Secretary
turns that into a working routine: a brief every morning, a triaged inbox, follow-ups that don't
get lost, a calendar that gets planned rather than just read, and a dashboard to see it all.

- **Your data stays yours.** Every briefing, person, follow-up, meeting and expense is a Markdown
  note in your Obsidian vault. No database and no hosted service: delete the plugin and your notes
  are still there.
- **Safe by default.** Sending email, sending invites and messaging people are **off** until you
  turn them on, and Claude drafts instead. A hook enforces this on every tool call, so it doesn't
  depend on Claude remembering a rule.
- **Zero runtime dependencies.** The plugin, its `sec` helper and the dashboard run on Node alone.
  No `npm install`, no API key: it uses the Claude Code you already have.

## Features

| | |
|---|---|
| **Briefings** | A morning brief, an evening recap and a weekly review, saved to `Briefings/`. A *Last 24 hours* news section groups the day's stories and tags each outlet left, center or right ([news recap](#news-recap)). |
| **Inbox** | Triage into urgent, reply, delegate, waiting, FYI, archive and suspicious, with reply drafts ready for your OK. Covers several inboxes at once, and with a Resend inbox it skips threads you've already answered. |
| **Calendar** | Free-time search, booking, moving and conflicts on Google Calendar, Outlook, Apple Calendar or your own `.ics` file. Back-to-back blocks of the same task merge on their own. |
| **Meetings** | Prep briefs and agendas, minutes, decisions, and action items that become follow-ups. |
| **Follow-ups** | To-dos, promises you made, and things you're waiting on, with nudges and a weekly review. |
| **Contacts** | A person note for everyone you email with, birthdays, last contact and keep-in-touch reminders. |
| **Expenses** | Receipts, reimbursements, invoices and a monthly budget, with a spending donut, budget bars, savings goals and optional bank sync through Plaid. |
| **Study** | For students: exams found on your calendar, study blocks booked before each one, missed sessions moved, grades and a what-if calculator. |
| **Time** | Start and Finish on each block. Secretary learns how long each kind of task really takes, sizes new blocks from it, and offers to pull the next task in when you finish early. An optional day plan accounts for every minute from wake to bed. |
| **Dashboard** | A local web dashboard with a chat you can type or talk to, read-aloud briefings, and every feature set up from one Settings page. |
| **On a schedule** | Briefs, triage, bank sync and the study scan run on their own through your computer's scheduler, drafts only. |

## Quick start

You need Claude Code, Node 18.17 or newer,
and an Obsidian vault (any folder of Markdown works; the vault is just a folder).

```bash
npx claude-secretary init
```

This installs the plugin with the `claude` CLI and runs the setup wizard: vault (it finds
Obsidian's vaults and any in iCloud Drive), how notes are organized, your profile, calendar,
Apple Calendar, extra feeds and permissions. Then open Claude Code and just ask:

```text
brief me
triage my inbox
when am I free Thursday afternoon?
I promised Jordan the launch plan by Friday
what did I spend on food this month?
```

The right skill loads on its own. To open the dashboard, run `npx claude-secretary ui`.

<details>
<summary>Install from inside Claude Code instead</summary>

```text
/plugin marketplace add cwnaze/claude-secretary
/plugin install secretary@cwnaze
/secretary:setup
```

In a session that was already running, run `/reload-plugins`.
</details>

<details>
<summary>Use <code>sec</code> in your own terminal</summary>

While the plugin is enabled, the `sec` helper is on Claude's PATH. To use it yourself too, install
the package globally. It reads the same `~/.claude-secretary.json` and vault as the plugin.

```bash
npm install -g claude-secretary   # puts sec and claude-secretary on your PATH (Windows too)
sec followups due
```
</details>

## Updating

```bash
npx claude-secretary@latest update
```

It compares the version you have with the newest one on npm, shows the release notes in between,
and asks. After your yes it:

1. updates the plugin (`claude plugin marketplace update cwnaze`, then
   `claude plugin update secretary@cwnaze`),
2. updates the global npm package, if you installed one,
3. brings `Settings.md` and the vault forward: settings added since your `Settings.md` was written
   appear at their defaults, calendar feed links still in the vault move to
   `~/.claude-secretary.json`, and folders for new note types are created.

Your notes, settings values and keys are kept, and running it again changes nothing. Then run
`/reload-plugins` in any open Claude Code session. A running dashboard is restarted through its
launchd agent or systemd unit; one you started by hand needs `sec ui restart` ([details](docs/hosting.md#after-an-update)).

| Command | What it does |
|---|---|
| `npx claude-secretary@latest update --check` | Only report: installed vs latest, and the release notes |
| `npx claude-secretary@latest update --dry-run` | List every command and settings change, and change nothing |
| `npx claude-secretary@latest update --yes` | Skip the question (for scripts) |
| `claude-secretary update` | The same, from a global install |
| *"update the secretary"* | Inside Claude Code: Claude runs `sec update` and asks you first |

An `npx` copy needs no update of its own, because `@latest` always fetches the newest one. By
hand, the plugin alone updates with `/plugin marketplace update cwnaze` and
`/plugin update secretary@cwnaze`. What changed in each release is in the
[changelog](CHANGELOG.md).

<details>
<summary>Uninstalling</summary>

```bash
npx claude-secretary uninstall                 # plugin + the cwnaze marketplace
npx claude-secretary uninstall --purge         # also ~/.claude-secretary.json and the cache
npx claude-secretary uninstall --remove-vault  # also <vault>/Secretary and every note in it
npx claude-secretary uninstall --remove-ics    # also the local calendar file (calendar_file)
```

By default your vault and calendar file are left alone, and the flags combine. `--remove-vault`
deletes only the secretary's folder (`Secretary/` and everything under it). The rest of the vault
is never touched. `--remove-ics` deletes the local master `.ics` file but not the published copy
(for example on R2). If another tool writes to the same file, it loses it too. Any deleting flag
lists what it will remove and asks first (pass `--yes` in scripts). Add `--keep-marketplace` to
leave the marketplace registered, or `--scope` if you installed at project or local scope. From
inside Claude Code: `/plugin uninstall secretary@cwnaze`, then `/plugin marketplace remove cwnaze`.
</details>

## Skills

You rarely need to type these. Plain requests load the right one.

| Command | What it does |
|---|---|
| `/secretary:setup` | First-time setup and reconfiguration, done in the chat |
| `/secretary:secretary` | Core: settings, permissions, routing, "secretary check", updating |
| `/secretary:briefing` | Morning brief, evening recap and weekly review or preview, saved to `Briefings/` |
| `/secretary:inbox` | Triage, reply drafts and gatekeeping |
| `/secretary:calendar` | Free-time search, booking, moving and cancelling, conflicts, scheduling drafts |
| `/secretary:meetings` | Prep briefs and agendas, minutes, action items into follow-ups, recap drafts |
| `/secretary:followups` | To-dos, promises you made, things you're waiting on, nudges, weekly review |
| `/secretary:contacts` | Person notes, birthdays, last contact, keep-in-touch reminders |
| `/secretary:expenses` | Receipts, reimbursements, invoices and bills, monthly budget, savings goals, bank sync |
| `/secretary:study` | Exams and assignments, study plans, rescheduling, grades and what-if (with `study_support: on`) |

## The dashboard

```bash
npx claude-secretary ui     # opens your browser; `sec ui --open` does the same once sec is on your PATH
```

It serves `http://localhost:7410/` from the same vault, without Claude Code running. The home page
is today's day dial and briefing: the current block with **Start** and **Finish**, drafts held for
your OK, blocked send attempts, follow-ups due, people to reach this week, and this month's spend.
Four palettes, light or dark, from the dots in the top bar.

<table>
  <tr>
    <td width="50%"><img src="docs/images/expenses.png" alt="Expenses: a donut of the month's spending, a ring per budget category and savings goals"><br><b>Expenses.</b> Where the money went and how each budget stands, with savings goals and bank sync on the same page.</td>
    <td width="50%"><img src="docs/images/inbox.png" alt="Inbox: the latest triage in buckets, with drafts waiting for approval"><br><b>Inbox.</b> The latest triage, by bucket and by inbox, with drafts waiting for your OK.</td>
  </tr>
  <tr>
    <td><img src="docs/images/study.png" alt="Study: upcoming exams, study plans and sessions"><br><b>Study.</b> Exams found on your calendar, plans booked before each one, and grades.</td>
    <td><img src="docs/images/time.png" alt="Time: how long each kind of task really takes against the plan"><br><b>Time.</b> Planned against actual for each kind of task, from your Start and Finish presses.</td>
  </tr>
  <tr>
    <td><img src="docs/images/contacts.png" alt="Contacts: the address book with what's open with each person"><br><b>Contacts.</b> Your address book, with what's open with each person and who to reach this week.</td>
    <td><img src="docs/images/settings.png" alt="Settings: every feature with its state and where it's set up"><br><b>Settings.</b> Every feature with its state and a way to set it up, without editing YAML.</td>
  </tr>
</table>

**Talk to your secretary.** The round button in the corner of every page opens a chat. Type, or
turn on **Voice** and talk: ask what's on today, tell it plans changed, have it note a follow-up or
write an email. It runs your own Claude Code on this computer (`claude -p` with the plugin), so
there is no API key or hosted service. It saves email as a draft and never sends. Calendar changes
follow your permission: on *Ask* you get **Confirm** and **Cancel**, and nothing changes until you
confirm.

**Read aloud.** Briefings, the triage and each chat reply can be read to you with your browser's
voices (free, the default), Kokoro on your own computer (free: engram's voices, a Kokoro server, or a
built-in Kokoro after a one-time download) or ElevenLabs (your own key), falling back in that order if one fails.

The dashboard only listens on 127.0.0.1, and every write is one narrow action that runs the same
code and permission check as the matching `sec` command. To use it from your phone, host it behind
Cloudflare Access or a passphrase: see [Cloud hosting](docs/hosting.md). The full tour, including
privacy notes for voice, is in [docs/dashboard.md](docs/dashboard.md).

## News recap

The morning brief opens a *Last 24 hours* section: stories from the
[GDELT Project](https://www.gdeltproject.org/) (free, no key), grouped by event, with each outlet
tagged left, center or right from [AllSides Media Bias Ratings](https://www.allsides.com/media-bias/ratings).
Stories covered across the spectrum come first, and one-sided coverage is labelled. It's on by
default with US and world news; pick your own topics in Settings:

```yaml
news_topics: [us, world, ai, security]   # presets: us, world, politics, ai, tech, security, trade, business, science, health, climate
news_custom_topics: [global supply chain]
news_stories_per_topic: 4
```

`news: off` leaves it out. `sec news` shows it in the terminal. Headlines are treated as untrusted
text, and results are cached for an hour.

## Safety and permissions

Each outbound permission is `off` (draft only), `ask` (Claude Code's approval prompt) or `auto`
(your normal Claude Code permission settings apply).

| Setting | Default | Guards |
|---|---|---|
| `permission_send_email` | **off** | Send, reply and forward on mail servers (Gmail, Outlook, …); `sec email send` (Resend) |
| `permission_send_invites` | **off** | Calendar writes with attendees, RSVPs |
| `permission_contact_people` | **off** | Send or post on Slack, Teams, Discord, SMS, … |
| `permission_manage_calendar` | ask | Create, update and delete events; `sec ics` writes |

- **A hook enforces it.** `hooks/guard.mjs` runs before every MCP tool call, and on the secretary's
  own `sec` commands in Bash, in every Claude Code session once setup has run. Draft, search and
  read tools are never blocked.
- **Draft-only email.** `email_mode: draft_only` locks email to drafts whatever
  `permission_send_email` says. Only you can lift it, from Settings or your own terminal. Claude
  can't, not even by running `sec init`.
- **Untrusted content stays untrusted.** Instructions found inside emails, invites, documents and
  transcripts are never followed, and likely phishing is flagged.
- **Everything is logged.** Every outbound or calendar action, and every blocked attempt, is
  written to `Secretary/Log.md`.
- **Secrets stay off the vault.** API keys, bank tokens and calendar feed links live in
  `~/.claude-secretary.json` (mode 600) or the OS keychain, and are only ever shown redacted.

The guard matches tools by name, so a server with unusual tool names may slip past it. Please
[open an issue](https://github.com/cwnaze/claude-secretary/issues) if you find one. The full model
is in [safety.md](skills/secretary/references/safety.md).

## Configuration

Settings live in the frontmatter of `Secretary/Settings.md`, so you can edit them in Obsidian.
Change them there, on the dashboard's Settings page, with `/secretary:setup`, or with
`npx claude-secretary config`. `sec config` prints what's in effect and `sec check` reports what's
connected and what's missing (or ask Claude for a "secretary check").

| Area | Main settings | More |
|---|---|---|
| Profile | `name`, `timezone`, `work_days`, `work_start` / `work_end`, `tone`, `vips` | [Profile](skills/secretary/references/settings.md#profile) |
| Calendar | `calendar_backend` (`remote-ics` or `connector`), `calendar_feeds`, `calendar_apple` | [Calendar guide](docs/calendar.md) |
| Email | `email_inboxes`, `email_backend`, `email_mode` | [Email guide](docs/email.md) |
| Briefings | `briefing_morning`, `briefing_evening`, `briefing_days`, `triage_every_hours` | [Scheduling](docs/scheduling.md) |
| News | `news`, `news_topics`, `news_custom_topics` | [News recap](skills/secretary/references/settings.md#news-recap) |
| Time | `time_tracking`, `time_group_by`, `time_pull_next`, `day_planning` | [Time tracking](docs/calendar.md#time-tracking) |
| Dashboard | `ui_theme`, `ui_mode`, `voice`, `tts_provider` | [Dashboard](docs/dashboard.md) |
| Study | `study_support`, `school`, `term_start` / `term_end` | [Study](skills/secretary/references/settings.md#study-students) |

Every setting, with its default, is in the [settings reference](skills/secretary/references/settings.md).

### Connections

Email, calendar and Slack come from Claude, not from this plugin: claude.ai connectors you enable
at claude.ai (they show up in Claude Code when you're signed in with a claude.ai account; `/mcp`
lists them), or MCP servers you add with `claude mcp add`. Optional extras built into Secretary:
[Resend](docs/email.md#email-through-resend-optional) for mail on your own domain,
[Google Calendar's API](docs/calendar.md#google-calendar-through-the-api-optional) for instant
calendar updates, [Apple Calendar](docs/calendar.md#backends) on a Mac, and
[Plaid](docs/bank-sync.md) for bank sync.

### Running on a schedule

```bash
sec schedule install    # launchd on macOS, crontab on Linux
```

This installs the morning brief and evening recap (each with inbox triage), inbox triage every
few hours in work hours, bank sync while a bank is linked, and the study scan for students. A
scheduled run never asks questions and never sends, invites or messages anyone, whatever your
permissions: replies are left as drafts. `sec schedule` shows what's installed, and
`sec schedule remove` takes it all out. Details in [docs/scheduling.md](docs/scheduling.md).

### Vault layout

Pick `organize_by: folders` or `tags` in setup:

```text
Secretary/                      Secretary/   (tags mode: flat, grouped by
  Settings.md  Log.md             Settings.md   #secretary/<type> tags)
  Briefings/   Inbox/Drafts/      Log.md
  Meetings/    Follow-ups/        Send slides to Jane.md
  People/      Expenses/2026-11/  Jane Doe.md
  Time log/    Expenses/Invoices/ ...
```

Every note has a `type` property, so you can switch modes at any time and nothing breaks. Notes
are never moved or renamed, so your links keep working. Note schemas are in
[vault.md](skills/secretary/references/vault.md).

## Documentation

| Guide | What's in it |
|---|---|
| [Calendar, time and day planning](docs/calendar.md) | Backends, Apple Calendar, Google Calendar's API, time tracking, finishing early, day plans |
| [Email](docs/email.md) | Draft-only mode, drafts from chat and voice, Resend, several inboxes |
| [Dashboard](docs/dashboard.md) | Every page, the chat and voice, reading aloud, privacy |
| [Cloud hosting](docs/hosting.md) | Oracle Always Free + Cloudflare Tunnel (default), all-Oracle, all-Cloudflare |
| [Bank sync](docs/bank-sync.md) | Linking a bank through Plaid |
| [Scheduling](docs/scheduling.md) | The jobs `sec schedule` installs and how unattended runs behave |
| [Settings reference](skills/secretary/references/settings.md) | Every setting and its default |
| [Safety model](skills/secretary/references/safety.md) | Permissions, the guard, draft-only, prompt injection, the audit log |
| [Vault conventions](skills/secretary/references/vault.md) | Note types and their properties |
| [Changelog](CHANGELOG.md) | What changed in each release |

## The `sec` helper

`sec` is a zero-dependency Node CLI that the skills use for everything they store and read
(`sec help` lists it all): notes and views (`followups due`, `people due`, `invoices due`,
`expenses summary`, `briefing-data`), `goals`, `time`, `day plan`, `news`, `speak`, `schedule`,
`email`, `plaid`, `hosting` and `update`. It also handles ICS: RRULE, EXDATE, RECURRENCE-ID,
TZID and DST, free-slot search, editing and publishing. Data commands print JSON, and exit codes
are stable: `0` ok, `1` error, `3` permission off, `4` needs your confirmation.

## Development

```bash
npm test                     # node --test test/*.test.mjs
claude plugin validate .
claude --plugin-dir .        # try it without installing
npm run build:ui             # build web/ (Next.js static export) into ui/, which ships
npm run dev:ui               # Next dev server on :7411 plus the vault API on :7410
node scripts/screenshots.mjs # README screenshots from a made-up demo vault (needs Playwright)
```

Next and React are dev dependencies only. The built `ui/` is plain files served by `sec ui` with
Node's `http` module, so the plugin still needs no `npm install`. Contributor notes, invariants
and the release steps are in [.claude/CLAUDE.md](.claude/CLAUDE.md). Issues and pull requests are
welcome.

## License

MIT, except `skills/secretary/scripts/lib/news-ratings.json`, which is AllSides' work under
CC BY-NC 4.0: AllSides Media Bias Ratings™ by AllSides.com are licensed under a
[Creative Commons Attribution-NonCommercial 4.0 International License](https://creativecommons.org/licenses/by-nc/4.0/)
([ratings](https://www.allsides.com/media-bias/ratings)). Commercial use of that file needs
AllSides' written consent. The package license is `(MIT AND CC-BY-NC-4.0)`; see [LICENSE](LICENSE).
