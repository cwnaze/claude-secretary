# Settings reference

Settings live in the frontmatter of `<vault>/<root>/Settings.md` (default root
`Secretary`). The pointer file `~/.claude-secretary.json` (or `$SECRETARY_CONFIG`)
stores `{ "vault": "...", "root": "Secretary" }` plus `calendar_feeds`, which is kept
out of the vault because feed links often contain private keys. The pointer is per
computer and never synced, so each computer that shares a vault sets its own feeds.

Set any key non-interactively with `sec init --non-interactive --set key=value`
(lists are comma-separated), or edit the note in Obsidian.

Secrets are never settings: Resend API keys (`resend_api_key`, and per inbox
`resend_api_key_<inbox>`) and the Plaid keys (`plaid_client_id`, `plaid_secret`, plus
`plaid_env`) are accepted by `sec init --set` and the wizard but written only to the
pointer file (mode 600), never to Settings.md, and never printed in full. See "Email
backends", "Several inboxes" and "Bank sync" below.

## Profile
| Key | Default | Meaning |
|---|---|---|
| `name` | — | How drafts are signed / how to refer to the user |
| `timezone` | system zone | IANA zone used for all dates |
| `work_days` | mon–fri | Days meetings may be scheduled |
| `work_start` / `work_end` | 09:00 / 17:00 | Default scheduling window |
| `hard_stop` | 21:30 | Never schedule after this, even with `--after-hours` |
| `meeting_buffer_min` | 10 | Gap kept around existing events when finding slots |
| `default_meeting_min` | 30 | Default meeting length |
| `tone` | concise, warm, professional | Voice for drafts |
| `signature` | — | Appended to email drafts if set |
| `vips` | [] | Names/emails always surfaced first |

## Vault
| Key | Default | Meaning |
|---|---|---|
| `organize_by` | folders | `folders` (sub-folders per type) or `tags` (flat, grouped by tag) |
| `tag_prefix` | secretary | Notes get tags `<prefix>/<type>` |
| `folder_<type>` | (unset) | Optional, e.g. `folder_person: 04 People`. A folder the vault already has, relative to its top, used for that note type instead of Secretary's own (in both `organize_by` modes). Notes already there count as that type even without a `type` property (`sec find` marks them `type_from_folder: true`), so Secretary sees them and doesn't make duplicates. Types: briefing, triage, draft, meeting, followup, person, expense, invoice, budget, note |

## Calendar
| Key | Default | Meaning |
|---|---|---|
| `calendar_backend` | remote-ics | `remote-ics` or `connector` |
| `calendar_file` | `<root>/calendar.ics` | Local master ICS (remote-ics) |
| `calendar_public_url` | — | URL clients subscribe to; used by `sec ics pull` |
| `calendar_bucket` / `calendar_key` | — | Filled into `{bucket}` / `{key}` |
| `calendar_publish_command` | wrangler R2 put | Upload command; `{file}`, `{bucket}`, `{key}` placeholders |
| `calendar_feeds` | [] | Extra read-only ICS URLs counted as busy (any OS; includes iCloud public calendar `webcal://` links). Stored in the pointer file on this computer, not in Settings.md |
| `calendar_apple` | off | `macos` = also read Apple Calendar (Calendar.app) directly via EventKit. macOS only; other systems skip it with a warning, so a synced Settings.md is safe on a PC |
| `calendar_apple_names` | [] | Calendar titles to read with `calendar_apple` (case-insensitive); empty = all |
| `all_day_is_busy` | false | Whether all-day events block scheduling |

Default publish command:
```
npx --yes wrangler r2 object put "{bucket}/{key}" --file "{file}" --content-type "text/calendar; charset=utf-8" --remote
```
Any command that uploads one file works. Examples (check the flags against
your tool's docs): `rclone copyto "{file}" r2:{bucket}/{key}`, or
`aws s3 cp "{file}" s3://{bucket}/{key} --endpoint-url https://<account-id>.r2.cloudflarestorage.com --content-type text/calendar`.
Values substituted into `{bucket}`/`{key}`/`{file}` may not contain `"`, `` ` ``, `$`, `\` or newlines.

## Backends
| Key | Default | Meaning |
|---|---|---|
| `email_backend` | connector | `connector`, `resend` or `none`: the single inbox, used when `email_inboxes` is empty |
| `email_inboxes` | [] | Names of several inboxes (see "Several inboxes"); replaces `email_backend` when set |
| `email_default_inbox` | — | The inbox new emails go out from (blank = the first) |
| `messaging_backend` | none | `connector` or `none` |

## Email backends
- **connector** — a connected email tool (Gmail, Outlook…) via MCP. Sends are gated by
  the guard hook.
- **resend** — [Resend](https://resend.com) with the user's own domain. `sec email send`
  sends (gated by `permission_send_email` exactly like `sec ics` writes: exit 3 when off,
  4 without `--confirmed` when ask); `sec email list` / `sec email read <id>` read mail
  Resend received (`GET /emails/receiving`). Each send is logged in `Log.md`.
- **none** — no email; triage only what the user pastes.

| Key | Default | Where | Meaning |
|---|---|---|---|
| `resend_from` | — | Settings.md | Sender, e.g. `Your Name <you@your-domain.com>`. Must be on a domain verified in Resend. Required when `email_backend` is `resend` |
| `resend_api_key` | — | pointer file only | Resend API key (`re_...`). `$RESEND_API_KEY` overrides it. Set with `sec init --set resend_api_key=...`, the wizard, or `pbpaste \| sec email key set` (stdin, keeps it out of shell history); remove with `sec email key clear` |

Receiving needs inbound (receiving) turned on for a domain in the Resend dashboard,
with its MX record pointing at Resend; mail sent to that domain is then listed by
`sec email list`. Without it, `email list` is empty and only sending works. The key
needs full access (a sending-only key can't list received mail). A key pasted into
Settings.md by hand is ignored and flagged by `sec check`; `sec init` removes it.

## Several inboxes
One secretary can triage and brief on several inboxes from different providers, e.g. a
Gmail account through the connector plus a custom-domain inbox through Resend. Frontmatter is
flat, so each inbox is a name in `email_inboxes` plus `inbox_<name>_<field>` keys:

```yaml
email_inboxes: [personal, work]
email_default_inbox: work
inbox_personal_provider: connector
inbox_personal_addresses: [you@gmail.com]
inbox_personal_server: claude_ai_Gmail
inbox_work_provider: resend
inbox_work_from: Your Name <you@your-domain.com>
inbox_work_addresses: [you@your-domain.com]
```

| Key | Meaning |
|---|---|
| `inbox_<name>_provider` | `connector` (an email MCP tool) or `resend` |
| `inbox_<name>_addresses` | The inbox's own addresses. They count as the user's own (like `my_emails`), and for an API inbox `sec email list` keeps only mail sent to them (blank = everything its key can see) |
| `inbox_<name>_server` | Connector only, optional: the MCP server name (`claude_ai_Gmail` for `mcp__claude_ai_Gmail__*`) |
| `inbox_<name>_from` | Resend only, required: the sender for this inbox |
| `resend_api_key_<name>` | Pointer file only: this inbox's own Resend key. `$RESEND_API_KEY_<NAME>` overrides it; without either the shared `RESEND_API_KEY` / `resend_api_key` is used. Set with `pbpaste \| sec email key set --inbox <name>` |

Names are lowercase letters, digits and `_`, starting with a letter (at most 32). `default` is reserved
(it is the single `email_backend` inbox, whose key is the shared one). With `email_default_inbox` set to a
connector inbox, `sec email send` without `--inbox` refuses rather than sending from another inbox; `sec email read`
only tags an email with an inbox it was sent to (by `inbox_<name>_addresses`).
`sec email list` with no `--inbox` reads every API inbox and tags each email with its
`inbox`; `sec email send --inbox <name>` sends from that inbox (default
`email_default_inbox`). Connector inboxes are read and answered with the MCP tool, where
the guard hook gates sends. With `email_inboxes` empty, `email_backend` (+ `resend_from`,
`resend_api_key`) is read as one inbox named `default`, so older settings keep working.
Setting `email_inboxes` doesn't delete those keys; they are just ignored.

## Permissions
| Key | Default |
|---|---|
| `permission_send_email` | off |
| `permission_send_invites` | off |
| `permission_contact_people` | off |
| `permission_manage_calendar` | ask |

Values: `off`, `ask`, `auto`. Anything else is treated as `off`.

## Automatic briefings
| Key | Default | Meaning |
|---|---|---|
| `briefing_morning` | 07:30 | Time of the morning brief (what to do today); blank = off |
| `briefing_evening` | 18:00 | Time of the evening recap (done today, left over, tomorrow); blank = off |
| `briefing_days` | mon–fri | Days both run |
| `briefing_allowed_tools` | [`Bash(sec *)`] | Tools a scheduled run may use (`--allowedTools`); add connector read tools to include mail/calendar |

These times drive the Claude Duet routines (below). With the **legacy local scheduler**, nothing
runs until `sec schedule install` (re-run it after changes; `sec schedule remove` stops them).
macOS uses launchd agents, Linux crontab. `briefing_allowed_tools` entries may not contain quotes,
`$`, `%`, `\` or other shell characters; with Duet they are the tools the session should be
allowed to use without asking.

## Claude Duet (always-on)
| Key | Default | Meaning |
|---|---|---|
| `duet` | off | `on` if you use Claude Duet to run secretary jobs on a schedule. `sec duet setup` then prints the Remote Control session to start, Duet's standing rule and the routines to paste into Duet; `sec duet test` prints the one-off connection check. Also on the dashboard (Settings → Claude Duet) |
| `duet_session_name` | Secretary | Name of the Claude Code Remote Control session Duet messages (`claude remote-control --name "<name>"`). Letters, numbers, spaces and `. _ -`, up to 60 characters |
| `duet_triage_every_hours` | 3 | Inbox triage every N hours from `work_start` to `work_end` on `work_days`, skipping slots within an hour of a brief on days that have that brief. `0`: triage only with the morning and evening briefs (0–12) |

Routines are generated only for what is on: the morning brief at `briefing_morning` and the
evening wrap at `briefing_evening` on `briefing_days` (both include inbox triage when there is an
inbox), triage every `duet_triage_every_hours`, bank sync every 4 hours from `work_start` to
`hard_stop` while a bank is linked through Plaid, and the study scan at `study_scan_time` when
`study_support` is on. Re-run `sec duet setup` after changing any of these and update the routines
in Duet. Without Duet, none of these run on their own; each still works when asked in Claude Code.

## Time tracking
| Key | Default | Meaning |
|---|---|---|
| `time_tracking` | true | Log start/finish times of calendar blocks (dashboard Start/Finish buttons, `sec time start` / `finish`) to a Time log note per day. `false` hides the buttons, refuses new records and leaves estimates at the planned length |
| `time_group_by` | summary | Which blocks count as the same kind of task for estimates. `summary`: the title without numbers, dates and punctuation ("Homework 4" = "Homework 5"). `prefix`: the part before the first `:`, ` - `, `\|` or `(` ("Lecture 12: Entropy" → "lecture"). `code`: the first course-style code (`PHY2048`, `EEL 3701`). `tag`: the first `#tag` or leading `[tag]`. Titles a mode can't read fall back to `summary` |
| `time_min_samples` | 3 | 1–20. Finished blocks of a kind needed before `sec time estimate` / `ics free --for` change a length; with fewer, the plan (or `default_meeting_min`) is used |

Estimates only suggest lengths for new blocks; nothing rewrites existing events.

## Dashboard
| Key | Default | Meaning |
|---|---|---|
| `ui_theme` | bronze | The `sec ui` dashboard's palette: `bronze`, `midnight`, `aubergine` or `deepsea`. Also set from the palette dots in the dashboard's top bar or its Settings page |
| `ui_mode` | system | `system` follows the computer's light/dark setting; `dark` or `light` forces one |
| `voice` | off | `on` lets you talk to the secretary from the dashboard chat (browser speech recognition and speech; Chrome sends audio to Google, Safari to Apple). Typing works either way |
| `voice_name` | (blank) | Browser voice name for spoken replies; blank = the system voice. Up to 100 characters |
| `voice_rate` | 1 | Speaking speed, 0.8 to 1.4 |
| `voice_handsfree` | false | Keep listening after each reply (continuous conversation) |

## Reading aloud
Briefings, and in the dashboard anything with a Read aloud button, can be read to you. `sec speak` reads from the terminal.
| Key | Default | Meaning |
|---|---|---|
| `tts_provider` | browser | `browser` (the dashboard's own browser voices; free, nothing leaves the page; `sec speak` can't use it), `kokoro` (the open-weight Kokoro model on this computer, through a Kokoro server such as Kokoro-FastAPI; free) or `elevenlabs` (ElevenLabs' cloud API: the text goes to ElevenLabs and uses the account's credits) |
| `tts_kokoro_url` | http://127.0.0.1:8880 | The Kokoro server (OpenAI-compatible `POST /v1/audio/speech`). Start one with `docker run -p 8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest`. http(s), no user name, password, `?` or `#` |
| `tts_kokoro_voice` | af_heart | A Kokoro voice (`af_bella`, `am_michael`, `bf_emma`…) or a mix such as `af_bella(2)+af_sky` |
| `tts_elevenlabs_voice_id` | (blank) | The ElevenLabs voice ID (from the voice's page in ElevenLabs). Needed for `elevenlabs` |
| `tts_elevenlabs_model` | eleven_multilingual_v2 | The ElevenLabs model ID |
| `tts_fallback` | true | When ElevenLabs fails (no key, out of quota, rate limited, a bad key, down), Kokoro reads instead if its server answers, then the browser voice in the dashboard; a failing Kokoro falls back to the browser too. Each fallback writes a `tts_fallback` row to Log.md naming who read and why (the dashboard writes one per kind of fallback every few minutes, and skips ElevenLabs for 5 minutes after a quota, rate-limit or key error) |
| `tts_read_briefings` | false | After writing a brief you asked for in Claude Code, also play it (`sec speak --note <path>`). Never in Duet or scheduled runs |

`voice_rate` is the speaking speed for every provider (ElevenLabs takes 0.7 to 1.2, so it is clamped there). The ElevenLabs API key is a secret: `ELEVENLABS_API_KEY`, or `elevenlabs_api_key` in `~/.claude-secretary.json` set with `sec speak key set` (reads stdin) or the dashboard's Settings. Never in Settings.md; `sec` and the dashboard only say whether it is set.

## Other
| Key | Default | Meaning |
|---|---|---|
| `currency` | USD | Default currency for expenses |
| `keep_in_touch_days` | 90 | Suggested cadence when adding a person |
| `contacts_from_email` | auto | `auto`: people the user emails with become person notes and get `last_contact` refreshed, without asking. `suggest`: refresh existing people, ask before creating. `off`: never. Automated and shared-inbox addresses are always skipped. |
| `my_emails` | [] | The user's own addresses; never turned into contacts. Every inbox's addresses and sender count too |

## Bank sync (Plaid)
Optional. Imports card and bank transactions as `expense` notes through [Plaid](https://plaid.com)
with the user's own Plaid account (free Sandbox for testing; Production needs Plaid's approval).

Machine-local (pointer file `~/.claude-secretary.json`, never Settings.md, never printed in full):

| Key | Default | Meaning |
|---|---|---|
| `plaid_client_id` | — | From dashboard.plaid.com → Developers → Keys. `$PLAID_CLIENT_ID` overrides it |
| `plaid_secret` | — | The secret for `plaid_env`. `$PLAID_SECRET` overrides it |
| `plaid_env` | sandbox | `sandbox` or `production`. Requests go only to `sandbox.plaid.com` / `production.plaid.com`. `$PLAID_ENV` overrides it |

Set them with `sec init --set plaid_client_id=... --set plaid_secret=... --set plaid_env=...`,
the wizard, or `printf '%s %s' "$ID" "$SECRET" \| sec plaid key set --env sandbox` (stdin, keeps
them out of shell history); remove with `sec plaid key clear`. Bank access tokens and sync cursors
are in a separate mode-600 file next to the pointer (`~/.claude-secretary.plaid.json`), written only
by `sec plaid link|sync|unlink`.

In Settings.md:

| Key | Default | Meaning |
|---|---|---|
| `plaid_category_map` | [] | `PLAID_CATEGORY=category` pairs mapping Plaid's [personal finance categories](https://plaid.com/documents/transactions-personal-finance-category-taxonomy.csv) to your budget categories (the `limit_*` names), e.g. `FOOD_AND_DRINK_COFFEE=coffee, TRAVEL=trips`. A detailed category beats its primary one. Unmapped ones use built-in defaults (food, groceries, shopping, transport, travel, utilities, rent, health, entertainment, …) |
| `plaid_skip_categories` | TRANSFER_IN, TRANSFER_OUT, LOAN_PAYMENTS_CREDIT_CARD_PAYMENT | Plaid categories (primary or detailed) never imported, so moving money between your own accounts and paying the card aren't counted as spending |
| `plaid_include_credits` | false | Also import money coming in (refunds) as negative expenses with `refund: true` |
| `plaid_sync_days` | 30 | History window (1–730). `sec plaid link` asks Plaid for this many days (at least 30, Plaid's minimum), and sync never makes notes for transactions dated before the day the bank was linked minus this many days, even when Plaid delivers older history later. `sec plaid sync --days N` uses "the last N days" instead for one run |
| `plaid_country_codes` | US | Countries offered in Plaid Link (two-letter codes) |
| `plaid_sync_on_briefing` | true | When a bank is linked, briefings run `sec plaid sync` first |

## Study (students)
| Key | Default | Meaning |
|---|---|---|
| `study_support` | off | `on` turns on everything below (`sec study …`, the briefing's `study` block, the dashboard's Study tab). Off: none of it runs and no study notes or folders are made. |
| `school`, `term_name` | "" | Shown on the Study tab; `term_name` becomes the course notes' `term` |
| `term_start`, `term_end` | "" | YYYY-MM-DD. Bound the exam scan (blank end: 120 days ahead) |
| `study_plan_lead_days` | 10 | Days before an exam its plan starts (and when it is flagged as needing one) |
| `study_session_min` | 90 | Length of a learn block |
| `study_max_sessions_per_day` | 2 | Cap across all courses |
| `study_preferred_times` | [] | Windows like `19:00-22:00`; blank = work_start to hard_stop |
| `study_days` | [] | Days study may be booked; blank = work_days |
| `study_debrief` | true | Book a 30-minute debrief the day before each exam |
| `study_office_hours` | avoid | Office hours in course notes (`office_hours`) when booking study blocks: `avoid` keeps them free unless no study window that day has room (the session then shows `over_office_hours`), `busy` never books over them, `off` ignores them |
| `study_scan_time` | 06:30 | HH:MM each day the study scan runs (a Claude Duet routine, or the legacy `sec schedule install`); blank or `off` disables it. Only while `study_support` is on |
| `exam_patterns` | exam, midterm, final, quiz, test | Whole words (any case) that mark an event as an assessment |
| `course_pattern` | `\b[A-Z]{2,4}[ -]?\d{3,4}[A-Z]?\b` | Regular expression for course codes in event titles (CS101, COP3530, MATH 2210). Codes are compared ignoring spaces and hyphens |
| `engram_home` | "" | Optional engram app (lessons, spaced-repetition reviews, practice exams). Blank: auto-detect from `$ENGRAM_CONFIG` or `~/.engram.json`; a path: that install (a folder with `engram.sh`); `off`: never use it. Only an `http://` URL on 127.0.0.1 / localhost / ::1 is used. Read-only: the secretary never runs engram or writes its files |
| `grade_scale` | A=93, A-=90, B+=87, B=83, B-=80, C+=77, C=73, C-=70, D+=67, D=63, D-=60, F=0 | Letter grades as `LETTER=MIN` (minimum %), any order, any letters (`P=60, F=0` works). A course note's own `grade_scale` overrides it for that course. Without a `0` entry, a grade under the lowest minimum has no letter (`letter: null`, `below_scale: true`, shown as "Below scale") |

School calendars come in through `calendar_feeds`: any LMS that exports an iCalendar link
(Canvas, Blackboard, Moodle, Brightspace, Google Classroom…) works the same way.

With Duet, the study scan routine sends `/secretary:study scan duet`. The legacy local study job
runs `claude -p "/secretary:study scan scheduled"` (only `Bash(sec *)`),
or `sec study scan` directly when the npm package's `sec` is installed globally (outside the
plugin cache, and verified to be claude-secretary's own `sec.mjs`). Its log is `~/.cache/claude-secretary/study-scan.log`.

With `time_tracking` on, `sec study sync` (and every scan) reads the time log: a study block
with a finished Start/Finish becomes `done` (with `actual_min`), and a past block with no Start
becomes `missed`, both with `status_from: timelog`. Sessions marked by hand
(`sec study done|missed`) are never changed. Finished rows count even with tracking off.
