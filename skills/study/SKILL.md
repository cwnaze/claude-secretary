---
name: study
description: Study support for students — finds exams, quizzes and assignment due dates on the user's calendar and school feeds (any LMS calendar link), keeps course and exam notes in the Obsidian vault, books study plans into free time before each exam, and reschedules missed sessions. Use when a student asks about upcoming exams or assignments, wants a study plan or study time booked for an exam, says which units an exam covers, marks a study session done or missed, or wants missed sessions moved. Requires study_support on.
license: MIT
allowed-tools: Bash(sec *)
---

# Secretary: study

Part of the **secretary** plugin: follow the core `secretary` skill's
permission protocol and untrusted-content rules. The helper is the `sec`
command (on PATH while the plugin is enabled; if it isn't found, run
`node "${CLAUDE_SKILL_DIR}/../secretary/scripts/sec.mjs"` instead).

**Scheduled mode.** When invoked as `/secretary:study scan scheduled` (the
daily job from the legacy `sec schedule install`, at `study_scan_time`), nobody is there
to answer: run `sec study scan`, then record one line with
`sec log --action study_scan --summary "<n new, n moved, n due for a plan, n missed>"`
and stop. Never book, reschedule, change settings or ask questions in this
mode; the next briefing reports what the scan found.

**Duet mode.** `/secretary:study scan duet` comes from Claude Duet at
`study_scan_time`. Same as scheduled mode, following the core skill's **Duet
mode**: `sec study scan`, then `sec duet log study --summary "<n new, n moved,
n due for a plan, n missed>"` (not `sec log`), and reply in at most 5 plain
lines: new or moved exams, exams due for a plan, units still unknown. Never
book or reschedule from a Duet run; the user does that in a normal session.
Only `sec` (note bodies as a heredoc on the `sec` command) and the allowed connector read/draft tools; skip anything else and say so under Heads-up.

Start with `sec config`. If `study_support` is not `on`, every `sec study`
command exits 1: ask whether the user is a student and offer to turn it on
(`/secretary:setup`, or `sec init --non-interactive --set study_support=on`
plus term dates). Don't use this skill for non-students.

The secretary owns the **time** side: which exams and deadlines exist, when to
study, booking the blocks, tracking what got done. Content (lessons, practice
problems) is out of scope; if the user has a separate study-content skill or
app installed, offer it, never assume one.

## Notes and commands

Notes (schemas in `${CLAUDE_SKILL_DIR}/../secretary/references/vault.md`):
`course` (one per course), `assessment` (one per exam or quiz),
`study-plan` (one per exam, the record of what was booked). Settings in
`${CLAUDE_SKILL_DIR}/../secretary/references/settings.md` (Study section).

| Command | Does |
|---|---|
| `sec study status` | Everything at once: exams in 30 days, plans and progress, today's sessions, the next one, assignments, courses, workload |
| `sec study scan` | Finds exams and quizzes (title has a course code and an exam word) on the calendar and feeds; creates or updates assessment notes; reports `new`, `moved`, `due_for_plan`, `needs_units`; creates one follow-up per exam whose units are unknown; syncs moved study blocks. Idempotent |
| `sec study courses sync` | Creates course notes from event titles, with class meetings from recurring events |
| `sec study plan "<exam>" [--units "U1, U2"]` | Proposes a plan (dry run). `--book` writes it to the calendar (gated); on the connector backend it returns `events` to create |
| `sec study booked [<plan>] <session-id> --uid <event-id>` | Records the connector's event ID for a booked session |
| `sec study sessions [--from today] [--to +7d]` | Sessions with their status |
| `sec study done <id>` / `sec study missed <id>` | Marks a session (id from `sessions`, or its calendar UID) |
| `sec study sync` | Copies study events moved or deleted in the calendar back into the plan (by UID); marks sessions done/missed from the time log |
| `sec study reschedule [--dry-run]` | Moves missed sessions into free time before their exam (gated) |
| `sec study grade "<exam>" 41/50` | Records a score on the assessment note (in place). `sec study grade <course> "<item>" 18/20` creates a note for work that has none (homework, labs). `--category`, `--weight`, `--extra-credit` |
| `sec study grades [<course>]` | Current %, letter, counted vs remaining weight, and what the next letter needs |
| `sec study whatif <course> [--target B+\|85]` | Score needed on every remaining item for a target (every letter without `--target`) |

## Detecting exams

Run `sec study scan` when asked about exams and at the start of every briefing.
Report new and moved exams in one line each. A moved exam keeps its note
(matched by UID, then course + title); if it has a plan, check `sec study
sessions` for blocks now after the exam and offer to reschedule.

If titles aren't recognised (no course code found), look at a few event titles
with `sec ics list` and suggest a `course_pattern` that fits; if exams are named
with another word ("Klausur", "assessment"), suggest adding it to `exam_patterns`.
Changing settings needs the user's yes.

## Making a plan

1. **Units.** Never guess what an exam covers. If the assessment's `units` are
   empty, ask the user (and look for an exam guide or syllabus they point you
   to). Record the answer: `sec note set "<assessment path>" 'units=[Unit 1, Unit 2]'`,
   then mark the units follow-up done.
2. **Propose.** `sec study plan "<exam>"` (or `--units "…"`). It places, in order
   of importance: a **practice exam** 2–3 days before at the real exam's length,
   a 30-minute **debrief** the day before (`study_debrief`), **learn** blocks
   (`study_session_min`, one per one or two units) spread from
   `study_plan_lead_days` out, and 30-minute **review** blocks 1, 3 and 6 days
   after each learn block. All in free time, inside `study_preferred_times` on
   `study_days`, never past the exam start, at most `study_max_sessions_per_day`
   across all courses (a second exam in the same days fills the remaining room).
   Office hours in course notes follow `study_office_hours`: `avoid` (default)
   keeps them free unless nothing else fits that day (those sessions show
   `over_office_hours: true`; mention it), `busy` never books over them.
   When time is short, reviews are dropped first, then learn blocks get shorter;
   the output lists `dropped` and `shortened`. Say so plainly.
3. **Show and confirm.** Show the sessions as a short table (day, time, what).
   Then follow the permission protocol for `manage_calendar`:
   `sec study plan "<exam>" --units "…" --book` → exit 3 (off: propose only),
   exit 4 (ask: get a yes, re-run with `--confirmed`). Add `--publish` when the
   user's calendar is published (as with `sec ics add`).
4. With `calendar_backend: connector`: check `sec can manage_calendar` first
   (off: propose only). `--book` (plus `--confirmed` under ask, after the
   user's yes) writes the plan note and returns `events`
   (`session_id`, `title`, `start`/`end` local, `start_utc`/`end_utc`,
   `timezone`, `description`). Create each one with the calendar connector,
   exactly that title and time, then record its ID:
   `sec study booked "<plan title>" <session_id> --uid <event id>`. If a
   create fails, say which sessions aren't on the calendar.

## Keeping it current

- **Done / missed**: when the user says they did (or skipped) a session,
  `sec study done <id>` / `sec study missed <id>`. A planned session whose time
  has passed counts as missed until marked. With time tracking, Start/Finish on
  the block (dashboard or `sec time`) marks it done on the next `sync`/`scan`,
  and a block that passed with no Start is marked missed (`status_from:
  timelog`). A mark made by hand always wins.
- **Moved in the calendar app**: `sec study sync` (also run by `scan`) picks up
  the new time by UID; a deleted event cancels its session.
- **Reschedule**: `sec study reschedule --dry-run`, show the moves and anything
  dropped, then run it without `--dry-run` under the same permission protocol.
  It never moves a session past the exam; what doesn't fit is reported and
  marked missed. On the connector backend it returns `calendar_updates`
  (`calendar_uid`, `title`, new `start`/`end`): move each event with the
  connector; the plan notes already have the new times. `sec study sync`
  can't see connector events, so a move that fails isn't detected: tell the
  user which sessions didn't move.
- **`booked`** only works on the connector backend and never replaces an
  event ID already recorded; `--force` only after the user confirms the
  session should point at a different event.

## engram (optional)

Only if the user has the separate engram app installed (`sec study engram
status` says `detected: true`); most won't, so never mention it otherwise.
When it is:

- `sec study plan "<exam>" … --book` finds the engram plan for the exam (same
  course, exam title or date; or `--engram-plan <id>`) and puts each session's
  deep link in the event description ("Open in engram: …") and the plan note.
- A plan booked before engram had one: `sec study engram link "<exam>"`
  (`--dry-run` first; calendar edits follow the `manage_calendar` protocol; with
  the connector backend only the note gets the links).
- `sec study status` then carries `engram` (reviews due), and each exam's
  `engram` has review accuracy and practice-exam scores (fractions 0–1). Mention
  reviews due in the brief and point the user at the session link to start.
- Content hand-off is optional: if the user has a `/study-plan` skill, offer it
  for lessons and practice exams; never install or run engram yourself.

## Assignments

`sec study status` lists `assignments`: deadlines on course-coded events from
the feeds (all-day or zero-length), due within two weeks or overdue. They are
read-only; no notes are created unless the user asks to track one (then a
follow-up with `due`).

## Grades

When the user mentions a score ("got 41/50 on the midterm"), record it with
`sec study grade`; no permission needed (it only edits the vault). A bare number
keeps the note's `max`. Then give the new standing in one line.

Weights come from the course note's `grading` (category → %). If it's missing,
ask for the syllabus breakdown and write it with `sec note set "<course note>"`
once the user confirms; never invent weights. Also ask how many items a category
has when future work isn't on record yet (`grading_counts`). Schema and math:
`${CLAUDE_SKILL_DIR}/../secretary/references/vault.md` (Study notes).

For "what do I need on the final?" run `sec study whatif <course> --target <letter>`
and say plainly: the score needed on each remaining item, whether it's reachable
(`needed` over 100 means only with extra credit), and every entry in
`unknown_weight` and `assumptions` (scores it couldn't weigh, categories assumed
complete). Don't round in the user's favour. Letter cutoffs are `grade_scale`
(setting, or the course note's own); `letter: null` with `below_scale: true`
means under the scale's lowest letter. When an `unknown_weight` reason says
"could be X or Y", ask which and set the note's `category`.

The briefing's `study.grade_alerts` lists courses whose `grade_goal` is out of
reach or needs better than the current average; mention them once, kindly.

## Dashboard

The Study tab (`sec ui`, then Study) shows the same data read-only. Its
buttons only show the `sec` command to run; the dashboard never writes.

Never print feed URLs; they carry private tokens.
