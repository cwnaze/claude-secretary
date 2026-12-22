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
grow from your time log, up to each routine's maximum.

The calendar is the plan. Instead of keeping a second schedule, the planner works out what the
calendar needs and offers it as a set of changes:

- **Adds** routines and travel as events marked as the secretary's ("Travel to Dentist",
  "Lunch"). An event already named like a routine counts as that routine (a "Dinner" series inside
  the Dinner window is your dinner), and so does a meal (`dial_break_words`) inside a meal routine's
  window. Events that are themselves travel ("Travel to …", "Commute") get no travel of their own.
- **Moves or trims flexible blocks** to make room: the secretary's own events, focus and work
  blocks by title ("Focus", "Deep work", "Work block", "Study session"…), and the day's instance of
  your own meal when it counts as one of your routines. A meal stays where it is unless something
  fixed is in its way; then it moves, inside its window when it has one. Work blocks are trimmed
  around travel, meals and routines (to the 5-minute grid), never below 15 minutes and never
  deleted. When something lands in the middle of a block, the block is split: its longest part
  stays and the rest is added as a new block of the same title.
- **Keeps fixed** appointments with a location, events with other people, travel already on the
  calendar, and anything it may not edit: feeds, Apple Calendar, and any other event you made (with
  remote-ics, anything the secretary didn't make or that repeats; on a connected calendar, anything
  that isn't the secretary's, a focus or work block, or a routine's meal). The secretary's own
  events on a connected calendar are the ones whose description starts "Planned by the secretary".
- **Reports only what it can't fix**, each with one suggested change ("End "Standup" by 08:45 to
  leave 15 min to get to "Dentist"").

The changes follow `permission_manage_calendar`: `auto` makes them, `ask` shows them and waits for
your yes, `off` only shows them. With remote-ics, `sec day apply [date] [--dry-run]` makes them in
the calendar file (backed up first, `--expect <change_id>` refuses if the plan changed since you saw
it, `--publish` uploads), and Today's day plan has **Put these on your calendar**. With a connector
calendar the secretary makes them with the connector's tools when you ask in Claude Code or during
the morning brief (never in a scheduled run). `sec day plan` prints the plan and its changes, Today
shows only the changes and conflicts (one quiet line when the calendar already holds the day), and
free-time search and study planning leave routines and sleep alone.
