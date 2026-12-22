# Vault conventions and note schemas

Every note the secretary creates has:

```yaml
type: <type>                 # what the scripts query on
tags: [<prefix>/<type>, ...] # e.g. secretary/followup
created: 2026-11-07T16:50
```

`sec note new --type <type> --title "<title>" --field k=v ...` adds these for you.
Field values: numbers and `true`/`false` are typed automatically; `[a, b]` makes
a list; `key+=value` (repeatable) builds a list item by item, which is the way
to make a list of wikilinks: `--field 'attendees+=[[Jane Doe]]' --field 'attendees+=[[Sam Lee]]'`.
Quote wikilinks in the shell: `--field 'counterpart=[[Jane Doe]]'`.

`sec find --where k=v` matches exact values; `a|b` means either; a property
that is missing matches `false` or an empty alternative (`status=open|`).

## Where notes go

| type | organize_by: folders | organize_by: tags |
|---|---|---|
| briefing | `Briefings/` | root |
| triage | `Inbox/` | root |
| draft | `Inbox/Drafts/` | root |
| meeting | `Meetings/` | root |
| followup | `Follow-ups/` | root |
| person | `People/` | root |
| expense | `Expenses/YYYY-MM/` | root |
| invoice | `Expenses/Invoices/` | root |
| budget | `Expenses/` | root |
| timelog | `Time log/` | root |
| note | `Notes/` | root |
| course | `Study/Courses/` | root |
| assessment | `Study/Assessments/` | root |
| study-plan | `Study/Plans/` | root |

The `Study/` folders are only created when `study_support: on`.

Attachments (receipts): `Expenses/Receipts/` (folders) or `Attachments/` (tags).
`Settings.md` and `Log.md` are always at the root.

Titles become file names; duplicates get ` 2`, ` 3`…

## Schemas

**timelog** (one per day, title `Time log YYYY-MM-DD`; written by `sec time` and the dashboard)
```yaml
date: 2026-11-10
```
The body is a table with one row per start or finish, appended in place:
```
| When | Action | Task | Kind | Block | Planned min | Event |
|---|---|---|---|---|---|---|
| 2026-11-10T14:03 | start | Focus: thesis |  | 2026-11-10T14:00 | 90 | abc123@claude-secretary |
| 2026-11-10T15:41 | finish | Focus: thesis |  | 2026-11-10T14:00 | 90 | abc123@claude-secretary |
```
`When` is the local time it was logged; `Block` the event's start and `Planned min` its length;
`Event` its UID (blank for tasks not on the calendar). In cells, `\|` is a literal pipe and `\\` a
backslash. A start and the next finish with the same UID (title only when there's no UID) and
block make one session, so renaming an event mid-block is fine. `Kind` is blank unless set with `--kind`; otherwise
it comes from `time_group_by` when read, so changing that setting regroups old rows. Log new
rows with `sec time`; don't rewrite old ones.

**followup**
```yaml
kind: todo | promise | waiting_on   # promise = user owes someone; waiting_on = someone owes the user
status: open | waiting | done | dropped
due: 2026-11-12
counterpart: "[[Jane Doe]]"         # who it's for / from
source: "[[2026-11-07 Standup]]"    # or "email: Re: Q3 plan"; with several inboxes "email (work): Re: Q3 plan"
last_nudged: 2026-11-10             # waiting_on only
completed: 2026-11-12               # set with status: done (`sec followups done <path>`, or Done on the dashboard)
```

**person** (title = full name)
```yaml
aliases: [Jane, jane@acme.com]
email: jane@acme.com
org: Acme
role: Head of Ops
relationship: client | colleague | friend | family | vendor | ...
bio: Runs east-coast ops at Acme; your main contact for the Q4 rollout.   # one sentence, to the user
birthday: 1990-05-04        # or 05-04 if year unknown
last_contact: 2026-10-30
cadence_days: 30            # omit for no keep-in-touch reminders
source: email               # set when added from email (`sec people upsert`)
```
Body: how you know them, preferences, running notes (append dated bullets).
Never store ID numbers, account numbers, health or other sensitive personal details.

**meeting** (title = `YYYY-MM-DD <name>`)
```yaml
date: 2026-11-10T14:00
attendees: ["[[Jane Doe]]", "[[Sam Lee]]"]
event_uid: abc@claude-secretary   # if from the calendar
status: prep | held
```
Body sections: Agenda, Brief, Notes, Decisions, Action items.

**expense**
```yaml
date: 2026-11-05
vendor: Blue Bottle
amount: 12.50
currency: USD
category: food
payment: personal card | company card | cash   # never the card number
reimbursable: true
reimbursed: false
attachment: "[[Blue Bottle 2026-11-05.jpg]]"
```
Imported by `sec plaid sync` (bank sync) they also have:
```yaml
payment: Chase •••• 4417            # institution + last 4 from Plaid, never the full number
source: plaid
plaid_id: <transaction id>          # how re-syncs find the note (idempotent)
plaid_pending_id: <id>              # when a pending charge posted under a new id
pending: true | false
plaid_category: FOOD_AND_DRINK      # Plaid's category; `category` is yours to change
plaid_category_detailed: FOOD_AND_DRINK_COFFEE
refund: true                        # a card refund (plaid_include_refunds), or other money in with plaid_include_credits (negative amount)
status: removed                     # the bank dropped it; excluded from every total
```
Money moved to savings is an expense with `category: savings` and `goal: <goal name>` (matched
to the budget note's goal by name, case and spacing ignored). It adds to that goal's `saved` and
is never counted as spending in `sec expenses summary`.
Sync updates `amount`, `date`, `currency`, `pending` (and `category` only while it is
still the one Plaid's category maps to) in place. It never moves or deletes a note.

**invoice**
```yaml
direction: payable | receivable
counterparty: "[[Acme]]"
number: INV-104
amount: 1200
currency: USD
issued: 2026-11-01
due: 2026-12-01
status: draft | sent | open | paid | overdue | void
```

**budget** — one note; properties `limit_<category>: <monthly amount>` (spending limits), and
savings goals in a `goals:` list:
```yaml
goals:
  - name: Emergency fund        # required; how `sec goals` and expenses' `goal:` find it
    target: 1000                # leave out while no amount is decided (state no_target)
    saved: 300                  # set aside so far, not counting savings expense notes
    due: 2027-06-30             # optional; else the last payment's date
    start: 2026-10-01           # optional; when saving began (used for the pace)
    priority: 1                 # optional; 1 first
    status: active              # active | planned | paused | done
    note: Three months of rent  # optional
  - name: Trip
    target: 1400
    payments: ["Deposit 2027-03-01 300", "Balance 2027-05-15 1100"]   # one line each: label, date, amount
```
`sec goals add` also writes dated lines under a "Savings history" heading in the note body
(`- 2026-12-20: Emergency fund +50 (saved 350)`). Older notes may keep goals as flat
`goal_<slug>` keys; they are read as they are, and `sec goals migrate` moves them into `goals:`.

**briefing** (title = `Briefing YYYY-MM-DD`, evening recap `Briefing YYYY-MM-DD evening`; fields `date`, `kind: morning|evening|weekly`), **triage** (title = `Triage YYYY-MM-DDTHHMM`; with several inboxes each bucket table has an `Inbox` column),
**draft** (fields: `to`, `cc`, `subject`, `channel: email|slack|sms`, `status: draft|sent|discarded`, `in_reply_to`, `inbox` (the inbox it goes out from, with several)). Marked from Held for you or `sec drafts sent|discard`: `sent: <date>` and `sent_by: user` (the user sent it themselves), or `discarded: <date>`; the note is kept.

### Study notes (only with `study_support: on`)

**course**: one per course per term (title = the course code). `sec study courses sync` creates
them from event titles that match `course_pattern`; class meetings are read from recurring events.
```yaml
code: CS101
name: Intro to Programming      # blank until someone fills it in
term: Fall 2026                 # from term_name
instructor: "[[Jane Doe]]"
tas: []
meetings:                       # class times, counted as busy when booking study blocks
  - days: [mon, wed]
    start: "10:40"
    end: "11:30"
    location: Hall 101
office_hours: []                # same shape as meetings, plus `who`; see study_office_hours
grading:                        # category → % of the final grade (optional; snake_case keys)
  exams: 50
  homework: 50
grading_counts:                 # optional: how many items each category will have in all,
  homework: 10                  #   so unrecorded future work counts as remaining
drop_lowest:                    # optional: lowest N scores dropped per category
  homework: 1
grade_scale: [A=90, B=80, C=70, D=60, F=0]   # optional; overrides the grade_scale setting
grade_goal: A-                  # optional letter or %; the briefing warns when it slips
total_points: 1000              # optional, for courses graded by points (no `grading`)
vault_hub: "[[CS101]]"          # the course's own hub note, if any
```

**assessment**: one per exam or quiz (title = `<CODE> <title>`, e.g. `CS101 Midterm`).
`sec study scan` creates and updates them, matching by UID first, then course + title.
```yaml
course: CS101
kind: exam | quiz
name: Midterm                   # the title without the course code
date: 2026-11-18T14:00          # moves when the calendar event moves
end: 2026-11-18T15:30
location: ""
calendar_uid: "…"               # first UID seen; `uids` lists every source (calendar + feeds)
uids: []
source: calendar | feed
units: []                       # what it covers; asked for, never guessed
format: ""
materials: ""
plan: "[[CS101 Midterm study plan]]"
units_followup: "[[Which units does CS101 Midterm cover]]"
score:                          # filled in afterwards (`sec study grade`)
max: 100                        # points possible (default 100); score > max is extra credit
category: ""                    # optional grading key; otherwise matched from name, then kind
weight:                         # optional % of the course grade, carved out of its category
extra_credit: false             # true: a bonus on top (needs `weight`)
excused: false                  # true: left out of the grade
```
`sec study grade "<course> <item>" 18/20` also creates an assessment note for work that has
none yet (homework, labs), with `source: grade`. Grade math (`sec study grades`, `whatif`):
- **Weighted** when the course has `grading`: a category's average is the mean of its items'
  percentages (items count equally; `drop_lowest` drops the lowest), times its weight. An item's
  own `weight` is taken out of its category. A category counts `grading_counts.<key>` items
  if set, else the items on record; a fully graded category without a count is assumed complete,
  and a category with nothing on record is all remaining work. Weights under 100% leave the
  rest as remaining work; over 100% are scaled down (with a warning).
- **Missing weights**: an item matching no category and having no `weight` is excluded and listed
  in `unknown_weight`, never guessed. An `excused` item still takes one of its category's
  `grading_counts` slots. Items with their own `weight` that use up a category's whole weight
  leave nothing remaining there. Category matching: `category`, then an exact match of the
  name, a word pair, a word or `kind`; then a word naming a key's qualifier ("Final" →
  `final_exam`); then synonyms (midterm/final/test → exams, hw/assignment → homework), where a key
  named for another sitting never matches ("Final" is never a midterm). "Final Project",
  "Midterm Paper" and other project/paper/essay/report/presentation items are not exams. When
  two keys fit equally, the item is listed in `unknown_weight` (set its `category`).
- **Points** when nothing has weights: sum of scores over sum of max; remaining = `total_points`
  minus what's graded, or the ungraded items on record.
- **What-if**: every remaining item is assumed to get the same score; `needed` is that score
  (rounded up to 0.1). Over 100 means only extra credit could reach it (`reachable: false`).

**study-plan**: one per assessment (title = `<assessment> study plan`). The calendar stays the
source of truth for *when*; `sec study sync` copies moved times back here by `calendar_uid`.
```yaml
course: CS101
assessment: "[[CS101 Midterm]]"
status: active | done | canceled
engram_plan: cs101-midterm      # only with the optional engram app: its plan id
sessions:
  - id: cs101-midterm-s1
    phase: learn | reps | exam | debrief
    title: Learn · Unit 1, Unit 2
    summary: CS101 Midterm · Learn (1/2)   # the event title; matches time-log rows without a UID
    calendar_uid: "…@claude-secretary"     # connector backend: "" until `sec study booked` records the event ID
    start: 2026-11-09T19:00
    minutes: 90
    status: planned | moved | done | missed | canceled
    status_from: timelog          # set when the time log decided done/missed; absent when set by hand
    actual_min: 75                # from the time log, when done there
    url: "http://127.0.0.1:8765/#/session/cs101-midterm/s1"   # engram deep link, only with engram
dropped: []                     # sessions that didn't fit, e.g. "reps (3/6)"
```
