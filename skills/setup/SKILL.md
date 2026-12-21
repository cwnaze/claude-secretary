---
name: setup
description: First-time setup or reconfiguration of the Secretary plugin — Obsidian vault (found locally or in iCloud Drive), organisation mode, profile, calendar backend, Apple Calendar and feeds, and outbound permissions. Use when the user runs /secretary:setup, asks to set up or reconfigure their secretary, or when `sec config` reports no secretary config.
license: MIT
allowed-tools: Bash(sec *)
---

# Secretary setup

The helper is `sec` (or `node "${CLAUDE_SKILL_DIR}/../secretary/scripts/sec.mjs"`
if `sec` isn't on PATH). Setup writes `~/.claude-secretary.json` (vault
pointer) and `<vault>/<folder>/Settings.md` (everything else), then creates the
folder layout.

If the user prefers a terminal wizard, they can instead run
`npx claude-secretary init` in their own terminal. Otherwise do it here:

## 1. Load what exists

- `sec config` — if it succeeds, this is a reconfigure: use current values as
  defaults and only ask about what the user wants to change.
- `sec vaults` — Obsidian vaults found on this machine: Obsidian's own vault
  list plus vaults in iCloud Drive (macOS, and iCloud for Windows), each
  marked `icloud: true|false`.
- `sec apple status` — whether Apple Calendar can be read directly here
  (`supported: false` on anything but macOS).

## 2. Ask

Use the AskUserQuestion tool where it fits (multiple choice), plain questions
otherwise. Keep it to as few rounds as possible:

1. **Vault** — which of the found vaults (or a path), and the folder for
   secretary notes (default `Secretary`). Say which ones are in iCloud.
2. **Organise by** — `folders` (sub-folders per type) or `tags` (flat folder,
   grouped by `#secretary/<type>` tags). Switching later is safe.
   If the vault already keeps people or meeting notes in its own folders (look
   at its top-level folders), offer to use those instead of new ones:
   `folder_person` / `folder_meeting` (or any `folder_<type>`), relative to the
   vault's top, e.g. `--set "folder_person=04 People"`. Otherwise Secretary
   makes a second note for people and meetings that already have one.
3. **About you** — name, timezone (default: system zone), working days and
   hours, hard stop time, writing tone, VIPs.
4. **Calendar** — `remote-ics` (Claude edits a local `.ics` and uploads it,
   default via Cloudflare R2 + wrangler, for subscriptions like Apple Calendar)
   or `connector` (Google Calendar / Outlook through Claude's connectors).
   For remote-ics: local master file path, public subscription URL, R2 bucket
   and object key, and whether to use the default wrangler upload command.
   For Google Calendar with `connector`: offer the optional Google Calendar API
   read (live, instead of the secret iCal link, which can lag by hours):
   `sec cal google setup` prints the steps for their own OAuth client; then
   they run `sec cal google login` in a terminal (it opens a browser) and
   `sec cal google on`. Never ask them to paste the client secret into chat:
   they pipe it into `sec cal google setup --secret-stdin` themselves.
5. **Apple Calendar** — ask whether they use it. Don't assume a Mac: go by
   `sec apple status`.
   - `supported: true` (macOS): offer `calendar_apple=macos` to read
     Calendar.app directly (every account in it). Run `sec apple access`
     (macOS may show a permission dialog; tell them to allow Full Access), then
     `sec apple calendars` and ask which to include (`calendar_apple_names`,
     blank = all).
   - `supported: false`: they can share each iCloud calendar as a Public
     Calendar on icloud.com/calendar (or the Calendar app on iPhone) and give
     you the `webcal://` link, which goes in `calendar_feeds`. Mention that
     anyone with that link can read the calendar.
6. **Extra feeds** — read-only ICS URLs that count as busy (Canvas, shared
   calendars). Optional. They're saved in `~/.claude-secretary.json` on this
   computer only, never in the vault, since the links often contain private
   keys; tell the user each computer sharing the vault needs its own.
7. **Email / messaging** — for email: `connector` (a connected tool such as
   Gmail/Outlook), `resend` (send and receive through Resend with their own
   domain) or `none`; for messaging: connector or none. With an email connector,
   ask for the user's own addresses (`my_emails`; offer the one the connector
   reports) and whether to add people they email as contacts automatically
   (`contacts_from_email`: `auto` default, `suggest`, `off`). If they also want
   automatic briefings, add the connector's read tools to
   `briefing_allowed_tools` so unattended runs can read mail and keep contacts
   current (Gmail: `mcp__claude_ai_Gmail__search_threads`,
   `mcp__claude_ai_Gmail__get_thread`). For `resend` ask for:
   - the **from address** (`resend_from`, e.g. `Name <you@their-domain.com>`) on a
     domain they verified in Resend;
   - the **API key**. Best: they paste it into the dashboard (`sec ui` → Settings →
     the inbox's API key), or run `pbpaste | sec email key set` (or set
     `RESEND_API_KEY`) themselves so the key never enters the chat. If they paste
     it to you, pass it as `--set resend_api_key=...`: it is written only to
     `~/.claude-secretary.json`, never the vault. Never repeat the key back.
   - whether they want **receiving**: it needs inbound turned on for the domain
     in Resend (MX record) and a full-access key. `sec check` confirms the key.

   **Several inboxes** (e.g. a Gmail account through the connector plus a work
   domain through Resend, or two connector accounts): ask for a short lowercase
   name for each (`email_inboxes`, e.g. `personal, work`), then per inbox:
   - `inbox_<name>_provider`: `connector` or `resend`;
   - `inbox_<name>_addresses`: its address(es), which also count as the user's own;
   - connector: optionally `inbox_<name>_server`, the MCP server name
     (`claude_ai_Gmail` for `mcp__claude_ai_Gmail__*`);
   - resend: `inbox_<name>_from` (the sender) and, if the inbox has its own API
     key, `pbpaste | sec email key set --inbox <name>` (or
     `--set resend_api_key_<name>=...`, or env `RESEND_API_KEY_<NAME>`). Without
     one it uses the shared Resend key.
   - `email_default_inbox`: where new emails (not replies) go out from.
   Listing inboxes replaces `email_backend`, which is then ignored but kept.
8. **Bank sync (optional)** — ask whether they want card/bank transactions
   imported as expenses automatically. It needs their own Plaid account
   (dashboard.plaid.com; Sandbox is free for trying it, Production needs Plaid's
   approval). Ask for the environment (`plaid_env`: `sandbox` or `production`).
   Best: they paste them into the dashboard (`sec ui` → Settings → Bank sync, which can also
   link the bank), or run `printf '%s %s' "<client_id>" "<secret>" | sec plaid key set --env <env>`
   themselves so the secret never enters the chat; if they paste them to you, pass
   `--set plaid_client_id=... --set plaid_secret=... --set plaid_env=...`: written only to
   `~/.claude-secretary.json`, never the vault. Never repeat the secret back. After
   `sec init`, linking a bank is `sec plaid link` (expenses skill, *Bank sync*).
   Optionally ask how Plaid categories should map to their budget categories
   (`plaid_category_map`); the defaults are fine to start.
9. **Permissions** — present the safe defaults and ask only if they want to
   change any: `send_email: off`, `send_invites: off`, `contact_people: off`,
   `manage_calendar: ask`. Explain off / ask / auto in one line each. Never
   suggest `auto` yourself. Then ask whether email should be **draft only**
   (`--set email_mode=draft_only`): nothing can ever send email, whatever
   `send_email` says; drafts still work. Default `normal`.
10. **Briefing times** — a morning brief and an evening recap. Ask at what
   times / on which days (defaults 07:30 and 18:00, Mon–Fri).
   `--set briefing_morning=` (blank) turns one off.
   Ask how often to triage the inbox in work hours (`triage_every_hours`,
   default 3, 0 = only with the briefs). Then ask whether these should run on
   their own: if yes, `sec schedule install` after `sec init` sets up this
   computer's scheduler (launchd on macOS, crontab on Linux) for the briefs,
   inbox triage, bank sync (once a bank is linked) and the study scan. If no,
   they ask in Claude Code ("brief me", "triage my inbox").
   **News:** the morning brief ends with the last 24 hours of news, balanced
   across left, center and right outlets (default topics: US news and breaking
   world news). Ask which topics they want: presets `us`, `world`, `politics`,
   `ai`, `tech`, `security`, `trade`, `business`, `science`, `health`,
   `climate` (`news_topics`), plus their own phrases (`news_custom_topics`,
   e.g. `global supply chain`); 8 at most. `news=off` if they don't want it.
11. **Time tracking** — on by default: the dashboard shows Start and Finish on
   the block they're in, and Claude learns how long each kind of task really
   takes to size new blocks. Mention it in one line; ask only if they want it
   off (`time_tracking=false`) or want tasks grouped by course code or #tag
   instead of title (`time_group_by=code|tag|prefix`).
12. **Are you a student?** If no, leave `study_support` off and skip this. If yes:
    `study_support=on`, the school and term name (optional), term dates
    (`term_start`, `term_end`, YYYY-MM-DD), and their school's calendar link: any
    LMS (Canvas, Blackboard, Moodle, Brightspace, Google Classroom…) can export an
    .ics link; add it to `calendar_feeds`. Ask how many days before an exam study
    should start (`study_plan_lead_days`, default 10), preferred study times
    (`study_preferred_times`, e.g. `19:00-22:00`) and days (`study_days`, blank =
    work days). Mention the daily exam scan at `study_scan_time` (default 06:30,
    `off` to skip; runs on its own after `sec schedule install`) and that office hours
    in course notes are kept free when possible (`study_office_hours`:
    avoid | busy | off). After `sec init`, run `sec study courses sync` and `sec study scan`
    and show the courses and exams found; if the course codes look wrong, set
    `course_pattern` (a regular expression; the default matches CS101, COP3530,
    MATH 2210). Details: the study skill.

## 3. Write

```bash
sec init --non-interactive --vault "/path/to/vault" --root Secretary \
  --set organize_by=folders --set name="Casey" --set timezone=America/New_York \
  --set work_days=mon,tue,wed,thu,fri --set work_start=09:00 --set work_end=17:00 \
  --set hard_stop=21:30 --set "vips=Jane Doe, boss@example.com" \
  --set calendar_backend=remote-ics --set calendar_file="/path/to/calendar.ics" \
  --set calendar_public_url="https://..." --set calendar_bucket=my-bucket \
  --set calendar_key=calendar.ics --set calendar_feeds="https://...,https://..." \
  --set "my_emails=casey@example.com" --set contacts_from_email=auto \
  --set calendar_apple=macos --set "calendar_apple_names=Work, Personal" \
  --set email_backend=resend --set "resend_from=Casey <casey@example.com>"
```

Several inboxes instead of `email_backend`:

```bash
sec init --non-interactive --set "email_inboxes=personal, work" \
  --set inbox_personal_provider=connector --set inbox_personal_addresses=casey@gmail.com \
  --set inbox_personal_server=claude_ai_Gmail \
  --set inbox_work_provider=resend --set "inbox_work_from=Casey <casey@example.com>" \
  --set inbox_work_addresses=casey@example.com --set email_default_inbox=work
```

Only pass `--set` for values the user gave; omitted keys keep their defaults or
previous values. Feed URLs often contain private tokens: don't echo them back
in full. Every key: `${CLAUDE_SKILL_DIR}/../secretary/references/settings.md`.

If they want jobs to run on their own, run `sec schedule install` after
`sec init` and report what it installed (details in the briefing skill).

## 4. Verify

1. For remote-ics with a public URL but no local file yet, offer `sec ics pull`
   to download the current calendar (it backs up anything it replaces).
2. Run the **Secretary check** from the core `secretary` skill and report what
   works and what's missing (connectors, `npx wrangler login`, etc.).
3. Finish with two or three things to try, e.g. "brief me", "what's free
   Thursday afternoon?", "triage my inbox".
