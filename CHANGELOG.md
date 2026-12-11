# Changelog

## Unreleased
- Setup finds Obsidian vaults in iCloud Drive automatically: Obsidian's iCloud folder and any vault elsewhere in iCloud Drive, on macOS and with iCloud for Windows. `sec vaults` now returns `[{path, icloud}]`.
- Apple Calendar: on macOS, `calendar_apple: macos` reads Calendar.app through EventKit (via `osascript`, no dependencies) as busy time in `ics list`, `ics free`, briefings and the dashboard; `calendar_apple_names` limits which calendars. New `sec apple status|access|calendars`; `sec check` reports access. On other systems, iCloud calendars are added as public `webcal://` feeds.
- `ics list` / `ics free` no longer fail when the local calendar file is missing but feeds or Apple Calendar are configured; they warn and show the other calendars.
- Automatic briefings (#16): a morning brief (what to do today) and an evening recap (done today, left over, tomorrow) on a schedule. New settings `briefing_morning`, `briefing_evening`, `briefing_days`, `briefing_allowed_tools`; `sec schedule [show|install|remove]` manages launchd agents (macOS) or crontab lines (Linux) that run `claude -p "/secretary:briefing <kind> scheduled"`. Scheduled runs skip a day that already has its brief. `uninstall` removes the jobs.
- `sec briefing-data --recap` adds the day's log, completed follow-ups and new notes; `--date` accepts `tomorrow`/`+1d`.
- `npx claude-secretary uninstall` now also removes the `cwnaze` marketplace (`--keep-marketplace` to skip). Opt-in deletes, each listed and confirmed first (`--yes` to skip the prompt): `--purge` (`~/.claude-secretary.json` and the cache), `--remove-vault` (the `Secretary/` folder in the vault, recursively) and `--remove-ics` (the local calendar file).
- Web dashboard (`sec ui`): read-only briefing page on localhost with today's hours, drafts held for your OK, blocked attempts, follow-ups due, people this week and month-to-date spend. Light and dark follow the system. Other sections are placeholders.
- Dashboard Contacts page: an address book of person notes grouped by letter with search, a "Keep in touch" list (lapsed reconnects, birthdays within two weeks), and each person's details, open follow-ups, meetings and notes. Backed by a new read-only `GET /api/contacts`.
- Contacts from email: when Claude reads your mail (inbox triage, briefings, or "pull my contacts from email"), people you've written to or replied to become person notes and existing contacts get `last_contact` refreshed. New `sec people upsert` matches by email/alias then name, only fills empty fields, only moves `last_contact` forward, and skips no-reply, shared inboxes (support@, billing@…) and your own addresses. Settings `contacts_from_email: auto | suggest | off` (default auto) and `my_emails`.
- `--set` list settings accept `[a, b]` as well as `a, b`.
- Contacts get a one-sentence `bio` (who they are to you), written from email context when Claude adds them and shown under the name on the dashboard's Contacts page and in the list. `sec people upsert` fills `bio` only when it's empty, and no longer sets `last_contact` to today when no date is given.
- Dashboard Expenses page (#13): a month's spend against the budget by category (meters flag 80% used and over), the ledger of that month's expenses by day, reimbursements still pending, and unpaid invoices split into owed to you / you owe with overdue marks. Switch months with ‹ › or the month list (kept in `?month=`). Anything that looks like a card or account number in a note is masked. Backed by a new read-only `GET /api/expenses`.
- Briefings (scheduled ones too) check sent mail since the last brief and keep contacts current, when the email connector's read tools are in `briefing_allowed_tools`. The automated-sender filter also catches role words anywhere in the address (`fdmsupport@`, `stokeshiring@`), bulk-mail subdomains (`@email.vendor.com`) and role display names ("Support").
- Fix: `sec note new|set --field 'k=[...]'` kept quote marks around quoted list items and read `[[[A]], [[B]]]` as one string. Inline lists now parse like YAML flow lists, and commas inside `[[wikilinks]]` don't split items.
- Dashboard home page (#8): the full briefing (first section shown, the rest folded), the latest inbox triage (counts per bucket, urgent and reply threads), and assignment due times. Canvas assignments show in a "Due" list with their times (all-day ones are due 11:59 pm) and as markers on the hour grid, and no longer count as busy. Clicking any event opens its details: location, join-call and event links, description, the meeting note and its open follow-ups. The Schedule and Follow-ups placeholder pages are gone.
- `lib/views.mjs` holds the read-only views shared by `sec` and the dashboard; `lib/dashboard.mjs` and `lib/server.mjs` are new.

## 1.0.0 — 2026-11-07
First release.
- Claude Code plugin `secretary` (marketplace `cwnaze`): skills setup, secretary, briefing, inbox, calendar, meetings, followups, contacts, expenses; `sec` helper on PATH via `bin/`.
- PreToolUse guard hook enforcing the outbound permissions on MCP tools (deny for off, Claude Code approval prompt for ask).
- `npx claude-secretary init` installs the plugin through the `claude` CLI and runs the setup wizard (interactive, or `--set` flags; `/secretary:setup` does it in chat).
- Obsidian storage with `organize_by: folders | tags`; every note carries a `type` property.
- Permissions `off | ask | auto` for send_email, send_invites, contact_people (default off) and manage_calendar (default ask).
- Calendar backends: remote-ics (local master file + configurable upload, default Cloudflare R2 via wrangler) and connector; extra read-only feeds.
- ICS engine: RRULE (DAILY/WEEKLY/MONTHLY/YEARLY, BYDAY, BYMONTHDAY, BYMONTH, COUNT, UNTIL), EXDATE, RECURRENCE-ID, TZID with DST; byte-preserving edits; backups.

Known limits: the guard matches MCP tools by name; editing a single occurrence of a recurring event isn't supported; BYSETPOS/BYWEEKNO/BYYEARDAY are ignored.
