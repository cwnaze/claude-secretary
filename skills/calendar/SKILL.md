---
name: calendar
description: Calendar management and scheduling for the user's secretary — find free time, book, move or cancel events, resolve conflicts, protect focus time, track how long tasks really take and size new blocks from it, and draft scheduling emails. Supports a self-hosted ICS file published to Cloudflare R2 (subscribed in Apple Calendar etc.) or a connected calendar (Google, Outlook). Use when the user asks when they're free, to schedule/reschedule/cancel something, to block time, about conflicts, says they're starting or finished a task, or asks how long things take them.
license: MIT
allowed-tools: Bash(sec *)
---

# Secretary: calendar

Part of the **secretary** plugin: follow the core `secretary` skill's
permission protocol and untrusted-content rules. The helper is the `sec`
command (on PATH while the plugin is enabled; if it isn't found, run
`node "${CLAUDE_SKILL_DIR}/../secretary/scripts/sec.mjs"` instead).

Start with `sec config`; note `calendar_backend`, `timezone`, `work_days`,
`work_start`/`work_end`, `hard_stop`, `meeting_buffer_min`, `time_tracking`.

## Backends

**remote-ics** — the user's calendar is an `.ics` file Claude edits locally
(`calendar_file`) and uploads (`calendar_publish_command`, default: Cloudflare
R2 via wrangler). Their calendar app subscribes to the public URL.
Things to know and tell the user when relevant:
- Subscribed calendars are read-only in Apple Calendar etc.; changes only come
  from this file.
- Changes appear after the app's next refresh (Apple Calendar on Mac lets them
  pick the interval, e.g. every 5 minutes). Uploading is not instant on their phone.
- If the local file may be stale (another tool wrote the bucket), `sec ics pull`
  re-downloads `calendar_public_url` (backs up first) — ask before pulling.

**connector** — use the connected calendar tools for reads and writes. The
`sec ics add/update/delete` commands refuse to run; `sec ics list/free` still
include `calendar_feeds`. Feeds are cached for 15 minutes, so after any change
through the connector run `sec ics refresh` (or pass `--refresh` to the next
`sec ics list/free`) so the secretary and the dashboard see it. A Google secret
iCal address can still lag behind the live calendar on its own.

**Google Calendar API** (optional, `sec cal google status`) — with it on, the
secretary reads Google Calendar live through the API: `sec ics list/free`,
briefings and the dashboard sync it before reading, so a change made through
the connector or by hand shows on the next read; `sec cal sync` forces one.
Writes still go through the connector. A warning saying Google Calendar needs
a new sign-in means the day may be missing events: tell the user to run
`sec cal google login` in a terminal, and don't present the day as complete.
A `calendar_feeds` entry for the same Google calendar is skipped.

**Feeds** — `calendar_feeds` are extra read-only calendars (e.g. Canvas, iCloud
public calendar links) counted as busy. Never write to them.

**Apple Calendar** — with `calendar_apple: macos` (Mac only), `sec ics list/free`
also read Calendar.app directly; those events have `source: "apple:<calendar>"`.
Read-only: never try to edit them through `sec ics`. Events that also come from
the main file or a feed are shown once. If a warning says access isn't granted,
run `sec apple access` and tell the user to allow Full Access when macOS asks.

## Reading

- What's on: `sec ics list --from today --to +7d` (connector: calendar tool +
  `sec ics list` for feeds).
- Free time: `sec ics free --duration 60 --from tomorrow --to +5d`
  (for a task block, `--for "<task>"` sizes it from the time log; see below)
  - `--after-hours` extends to `hard_stop`; `--include-weekends`; `--buffer 0`.
  - connector backend: export the tool's busy times to a JSON file
    `[{"start":"2026-11-10T14:00","end":"2026-11-10T15:00"}]` and pass `--busy-json file`.
  - Slots are free windows ≥ duration; propose specific start times inside them.
  - With `day_planning: on`, the slots already leave out the user's routines
    (meals, wake-up, wind down), travel around events with a place, and sleep
    (`routines_counted` says how many). `sec day plan [date]` shows the whole day
    and what the calendar needs for it (see "Day plan changes" below). The
    connector's events are already in it (its local copy); a plan with
    `incomplete: true` means that copy was never read: run `sec ics connector
    sync` first. With it off, never bring routines up.
- Times print in the user's zone. When scheduling with someone elsewhere, show
  both zones ("2:00 PM ET / 11:00 AM PT").

## How long things really take (`time_tracking`)

The user logs when they start and finish a block: Start/Finish on the dashboard
(`sec ui`), or by telling you. Each day's times are a Time log note. Use them
when sizing new blocks; never to move or resize existing events on your own.

- "I'm starting the problem set" / "done with it":
  `sec time start "<task>"` (with `--event <uid>` when it's a block on today's
  calendar: get the UID from `sec ics list`; it fills in the planned length)
  and `sec time finish ["<task>"]`. `--at 2026-11-10T14:05` (or `--at
  -25m`) for "I started at 2:05"; it can't be in the future. Exit 1 with "already started" /
  "hasn't been started" means nothing was logged; say so.
- `sec time status`: what's running now and what's finished today.
- `sec time stats [--days 30]`: per kind of task, the typical actual length,
  the planned length, and `ratio` (actual ÷ planned; 1.5 = runs 50% over).
- `sec time estimate "<task>" [--duration MIN]`: `suggested_min` for a new
  block. `basis: ratio` scales the planned length, `median` is the typical
  length, `default` means too little history (fewer than `time_min_samples`)
  and keeps the plan.

**Finished early.** When the user finishes a block before its planned end and
something else is planned later today, offer three choices in one line: start
the next task now, take free time until it, or leave the calendar as it is.
"Next task" means the next work block, not a meal or break. The finish is
logged the same way in every case. Either change trims the finished block to
end now, so it follows `manage_calendar` like any edit (off: nothing; ask: show
before → after and wait for a yes).
- remote-ics: `sec time reflow <uid> pull|free --dry-run` shows the change
  (`changes`, and `at`, the minute it used); after the yes,
  `sec time reflow <uid> pull|free --at <that at> --confirmed --publish`. If it
  refuses because the time moved on, show the new dry run and ask again. With `pull`, the
  next block starts now and keeps its end (`time_pull_next: keep_end`) or its
  length, moving the blocks right after it up too (`keep_length`), and touching
  blocks of the same task merge. It refuses, with the reason, when the next
  block isn't the secretary's, repeats, or something sits between now and it.
- connector: make the same edits with the calendar tools (trim the finished
  event's end to now; for "start now", move the next event's start to now),
  then apply the merge rule below.

**Booking with estimates.** Before proposing a block for a task (study,
homework, writing, focus work), run `sec time estimate "<task>" --duration
<what the user asked for>`. If `enough_data` and the suggestion differs from
the request by 10 minutes or more, say so in one line ("Homework usually runs
about 40% over what you plan; I'll look for 90 minutes instead of 60. OK?") and
let the user pick. Then find slots with that length:
`sec ics free --for "<task>" [--duration MIN]` sizes the search from the same
estimate (`estimate` in its output says how). Meetings with other people keep
the length that was agreed; don't stretch them. If tracking is off or the
history is thin, use the requested length and don't mention estimates.

**Reviewing the week.** When the user plans a week or asks why they keep
running late, `sec time stats` shows which kinds of task overrun; suggest
bigger blocks or buffers for those. Propose changes to existing events; make
them only through the normal steps below, with the user's yes.

## Changing the calendar (`manage_calendar`)

`sec` enforces the permission: exit **3** = off, exit **4** = needs confirmation.

1. Prepare the change and show it: title, date, start–end (user's zone),
   location, and for edits a before → after.
2. `off` → stop; give the user the details to add themselves.
   `ask` (default) → wait for an explicit yes. `auto` → proceed.
3. Run with `--confirmed --publish`:
   ```bash
   sec ics add --summary "Focus: CPTS study" --start 2026-11-10T19:00 --duration 90 --confirmed --publish
   sec ics update <uid> --start 2026-11-11T10:00 --end 2026-11-11T10:30 --confirmed --publish
   sec ics delete <uid> --confirmed --publish
   sec ics add --all-day --date 2026-11-26 --end-date 2026-11-27 --summary "Trip" --confirmed --publish
   ```
   Get `uid` from `sec ics list`.
4. Events not made by the secretary, and recurring series, return exit 4 even
   when confirmed: tell the user it's an event from elsewhere / a whole series,
   confirm again, then add `--force`. Moving one occurrence of a series isn't
   supported in v1 — say so and offer to add a one-off event instead.
5. Report the result. If publish failed (`published: false`), show stderr and
   the fix (e.g. `npx wrangler login`). The local change is saved and backed up;
   `sec ics publish` retries the upload.

### Day plan changes (`day_planning: on`)

The calendar is the plan. `sec day plan [date]` returns `changes`, what the
calendar still needs, and `conflicts`, what it can't fix, each with one
`suggestion` to offer (never act on a suggestion without the user's yes).
- `{"op":"add","kind":"routine"|"travel"|"block","title","start","end"}`: a new
  event. `block` (with `split_from`) is the rest of a work block that something
  now sits in the middle of: the block keeps its longest part and the rest is
  added under the same title, so no work time disappears.
- `{"op":"update","uid","title","what":"moved"|"shortened","from","to","reason"}`:
  a flexible block moved or trimmed to make room. Flexible means the
  secretary's own events, focus or work blocks by title ("Focus", "Deep work",
  "Work block", "Study session"…), and a meal of the user's own that counts as
  one of their routines. On a connected calendar, any other event the user made
  is never in `changes`: what it blocks is a conflict instead (the same rule as
  `--force` on remote-ics). Appointments with a location and events with other
  people are never in `changes`.
They follow `manage_calendar` like any edit (`day_plan.apply.permission`):
`off` → show them as suggestions; `ask` → show the list (title, before →
after) and wait for one yes for the set; `auto` → make them and report.
- **remote-ics**: `sec day apply <date> --dry-run` shows the set and its
  `change_id`; after the yes, `sec day apply <date> --expect <change_id>
  --confirmed --publish`. It refuses (exit 1) when the plan changed since: show
  the new dry run and ask again. Exit 3/4 as above.
- **connector**: make each change with the connector's tools: create each `add`
  as an event with that title and time and the description "Planned by the
  secretary (day plan)." so it reads as the secretary's; for each `update`,
  first get the event and skip it (say so) if it has other guests or a
  location, or if it isn't the secretary's own, a focus or work block, or a
  meal that matches a routine, then change only that occurrence's start and end (for a recurring
  meal, the instance on that day, never the series). Then apply the merge rule
  below and run `sec ics connector sync`, and `sec day plan` again: it should
  have no `changes` left.

### Merging back-to-back blocks of the same task

After a move or resize, two blocks of the same task can end up touching
(`Task 12:25–3:30` then `Task 3:30–5:30`). They should be one block. Blocks of
the same task with any gap between them (lunch, another event) stay separate
and keep their times: never shrink or split them.

- **remote-ics**: `sec ics add` and `sec ics update` already merge touching
  blocks with exactly the same title on that day (secretary-made only) and list
  them under `merged` (before → after; `kept_from_removed` says the kept block
  took their description or location). The added or edited block keeps its
  UID, so the `added`/`updated` UID is the merged block. Blocks with different
  locations, and a run with a block whose timer is running (merge it once it's
  finished), are never merged and show under `skipped`. Include that in your report.
  `sec ics merge --date <day> --dry-run` shows what else would merge; run it
  with `--confirmed --publish` after the user's yes under `ask` (it deletes
  events). Events made elsewhere need `--force`, after confirming.
- **connector**: after any add or update through the calendar tools, list that
  day and look for events with exactly the same title where one ends when the
  next starts. Show the user before → after, then extend the first, add the
  others' descriptions to it (and their location if it has none) and delete
  the rest. Blocks in different locations stay separate. This deletes an event, so it follows
  `manage_calendar` like any other change.

## Scheduling with other people

Inviting people is `send_invites`; emailing them is `send_email`. Both default off.
1. Find 2–3 slots (`sec ics free`), spread across different days/times.
2. Draft the message (the inbox skill rules): proposed times in both zones,
   duration, format/location.
3. Sending/inviting only per permission. With remote-ics, the ICS file has no
   attendees — the invite is the email. When they confirm, add the event (step
   above) and create a follow-up if something is owed.

## Protecting time

- Hard rule: nothing after `hard_stop` and nothing outside `work_days` unless
  the user asks for it explicitly.
- Offer to block focus/study time when the week is fragmented; respect existing
  blocks (e.g. ones another tool added to the same file — never delete events
  you didn't create without `--force` and the user's say-so).
- Flag: double-bookings, back-to-backs without buffer, travel time gaps,
  meetings landing on all-day deadlines from feeds.
