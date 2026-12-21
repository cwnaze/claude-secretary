# Calendar, time tracking and day planning

Every calendar setting is in [settings.md](../skills/secretary/references/settings.md#calendar).

## Backends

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
  says so (run `/mcp` in Claude Code). claude.ai connectors load only when
  Claude Code is signed in with your claude.ai account, so a dashboard started
  with `ANTHROPIC_API_KEY` in its environment can't read them; `sec ics
  connector sync` says when that, or anything else, is the reason. When a feed
  or the Google API also shows the same calendar, an edited event appears once,
  from whichever copy is newer.

With either backend you can add extra read-only feeds (Canvas, iCloud public
calendar links…) that count as busy time.

**Apple Calendar.** On a Mac, setup can also read Calendar.app directly
(`calendar_apple: macos`), including every account in it (iCloud, Google,
Exchange, subscriptions), with recurring events expanded. macOS asks once for
calendar access. On Windows or Linux, share an iCloud calendar as a Public
Calendar and add its `webcal://` link as a feed. Apple Calendar is read-only
either way.


## Google Calendar through the API (optional)

A Google Calendar shared by its secret iCal address can lag by hours. Reading it through Google's
API instead shows hand edits (and edits made through the claude.ai connector) on the next read.
It is opt-in, read-only (scope `calendar.events.readonly`) and uses your own OAuth client:

```sh
sec cal google setup          # steps for your own Desktop-app OAuth client, then stores it
sec cal google login          # signs in through your browser (loopback redirect with PKCE)
sec cal google on             # read it in ics list/free, briefings and the dashboard
sec cal google calendars primary,team@example.com   # which calendars (default: primary)
sec cal google status         # last sync and token health; `sec check` reports it too
```

The refresh token and client secret go to the OS secret store (macOS Keychain, `secret-tool` on
Linux, otherwise a mode-600 file beside `~/.claude-secretary.json`), never the vault, logs or
`sec config`. After one full sync (30 days back to a year ahead), only changes are fetched.
Events are merged with your other calendars, and a feed of the same calendar is dropped so nothing
shows twice. If Google needs you to sign in again, Today says so instead of showing an empty day:
run `sec cal google login`.

## Time tracking

Press Start and Finish on the dashboard (or ask Claude: "I'm starting the problem set",
`sec time start|finish`) and each day's times are kept in a Time log note. Claude groups blocks
into kinds of task (by title, course code, prefix or #tag: `time_group_by`) and compares what
you planned with what it took. When it books a new block, it sizes it from that history:
`sec time estimate "Homework 6" --duration 60` might suggest 90 minutes if homework usually
runs 50% over, and `sec ics free --for "Homework 6"` looks for a slot that long. It never moves
events you already have. `sec time stats` shows the numbers per kind. Turn it off with
`time_tracking: false`.


### Finishing early

Press **Finish** before a block's end, with more work planned later that day, and Today offers
three choices: **Start the next task now** (the next work block moves up; `time_pull_next` decides
whether it keeps its end time or its length), **Take free time until the next task**, or dismiss.
Meals and breaks are never picked as "next". It follows your calendar permission (`off` shows the
choices disabled, `ask` confirms, `auto` applies), and the same is available as
`sec time reflow <uid> pull|free`.

### Back-to-back blocks merge

When an edit leaves two secretary-made blocks with exactly the same title touching each other on
the same day, they become one block (the descriptions are combined, and blocks in different places
stay apart). Gaps are kept, and recurring, all-day and cancelled events never merge. `sec ics merge`
tidies a whole day; `--no-merge` on `sec ics add|update` skips it.

## Day planning (optional)

With `day_planning: on` (off by default) the secretary lays out the whole day from wake to bed, to
the minute: calendar events first, a travel buffer around events that have a location, then your
routines in their windows, and the rest as free time.

```yaml
day_wake: "07:00"
day_bed: "23:00"
day_routines:
  - Shower 15 after wake
  - Lunch 30-45 11:30-13:30
  - Wind down 30 before bed
day_travel_min: 15
```

Weekends have their own wake and bed times (`day_wake_weekend`, `day_bed_weekend`). Routine lengths
grow from your time log, up to each routine's maximum. What can't be solved, such as a meeting over
lunch, is listed as a conflict rather than squeezed. `sec day plan` prints it, the morning brief
uses it, Today shows it, and free-time search and study planning leave routines and sleep alone.
The plan is read-only and worked out again on every read, so it follows calendar changes.
