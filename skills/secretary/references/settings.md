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
| `name` | — | How drafts are signed / how to refer to the user; its first word greets them in spoken briefs ("Good morning, Casey") |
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
| `calendar_connector` | claude_ai_Google_Calendar | The MCP server name of the calendar connector (`mcp__<name>__list_events`), used with `calendar_backend: connector` |
| `connector_cache_minutes` | 15 | With `calendar_backend: connector`, the dashboard reads the connector's events again (a short `claude -p` on your plan) when its copy is older than this. `0`: only on Refresh or `sec ics connector sync` |
| `calendar_file` | `<root>/calendar.ics` | Local master ICS (remote-ics) |
| `calendar_public_url` | — | URL clients subscribe to; used by `sec ics pull` |
| `calendar_bucket` / `calendar_key` | — | Filled into `{bucket}` / `{key}` |
| `calendar_publish_command` | wrangler R2 put | Upload command; `{file}`, `{bucket}`, `{key}` placeholders |
| `calendar_feeds` | [] | Extra read-only ICS URLs counted as busy (any OS; includes iCloud public calendar `webcal://` links). Stored in the pointer file on this computer, not in Settings.md |
| `google_calendar` | off | Pointer file only, set with `sec cal google on\|off`. `api` reads Google Calendar through its API with incremental sync (live, unlike the secret iCal link) in `ics list/free`, briefings and the dashboard. Writes still go through the connector |
| `google_calendar_ids` | [primary] | Pointer file only (`sec cal google calendars a,b`). Which Google calendars the API reads |
| `google_client_id` | — | Pointer file only (`sec cal google setup --client-id`). Your own OAuth client, type Desktop app. Its secret and the refresh token are in the OS secret store, never here |
| `calendar_apple` | off | `macos` = also read Apple Calendar (Calendar.app) directly via EventKit. macOS only; other systems skip it with a warning, so a synced Settings.md is safe on a PC. Scheduled runs can't read Calendar.app themselves (macOS gives calendar access to the app you granted it to, and launchd jobs start without one), so each read that has access saves the next 14 days to `~/.cache/claude-secretary/apple-events.json` (mode 600) and a scheduled brief uses that copy, saying how old it is |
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
  `sec email draft` saves a draft note for any inbox (Resend has no drafts folder) and never sends.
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
| `inbox_<name>_server` | Connector only, optional: the MCP server name (`claude_ai_Gmail` for `mcp__claude_ai_Gmail__*`). Left out, scheduled runs and the chat get `claude_ai_Gmail`'s read/draft tools |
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

## Draft-only email
| Key | Default | Meaning |
|---|---|---|
| `email_mode` | normal | `normal`: sending follows `permission_send_email`. `draft_only`: email is locked to drafts and nothing can send, whatever `permission_send_email` says |

With `draft_only`, `permission()` reports `send_email` as `off` everywhere, so every send path
refuses: `sec email send` (exit 3, even with `--confirmed` or `--dry-run`, before any request), the
Resend client itself, the guard hook on MCP send tools and on `sec email send` in Bash (in every
session: interactive and scheduled), unattended runs (`sec schedule` drops send tools from
`--allowedTools`) and the dashboard chat. Drafts still work: the email tool's create-draft tool,
or `sec email draft` (a `draft` note). Any value other than `normal` counts as `draft_only`, so a
typo locks rather than unlocks; `validateSettings()` rejects it. Only the user lifts it: in
Settings.md, on the dashboard's Settings page, or with `sec init` in their own terminal. While it is
on, `sec init` without a terminal refuses (exit 3) to set `email_mode` to anything else or to switch
`--vault` / `--root`, and the guard denies those `sec init` calls in Bash (`change_settings` in
`lib/guard.mjs`). A `sec init` that sets a `permission_*` to `ask` or `auto` always asks first.
`sec note` refuses Settings.md, and the dashboard chat can't run `sec init` or `sec config`.

## Automatic briefings
| Key | Default | Meaning |
|---|---|---|
| `briefing_morning` | 07:30 | Time of the morning brief (what to do today); blank = off |
| `briefing_evening` | 18:00 | Time of the evening recap (done today, left over, tomorrow); blank = off |
| `briefing_days` | mon–fri | Days both run |
| `briefing_allowed_tools` | [`Bash(sec *)`] | Tools a scheduled brief or triage run may use (`--allowedTools`). Left at the default, the configured connectors' read and draft tools are added (Gmail, Google Calendar); set your own list to replace them |
| `triage_every_hours` | 3 | Scheduled inbox triage every N hours from `work_start` to `work_end` on `work_days`, skipping slots within an hour of a brief. `0`: triage only with the morning and evening briefs (0–12) |

Nothing runs on its own until `sec schedule install` (re-run it after changes; `sec schedule remove`
stops them). macOS uses launchd agents, Linux crontab. It installs the morning brief and the
evening recap (both with inbox triage when there is an inbox), inbox triage every
`triage_every_hours`, a bank sync every 4 hours from `work_start` to `hard_stop` while a bank is
linked through Plaid, and the study scan at `study_scan_time` when `study_support` is on. Each still
works when asked in Claude Code. `briefing_allowed_tools` entries may not contain quotes, `$`, `%`,
`\` or other shell characters. The old Claude Duet settings (`duet`, `duet_session_name`,
`duet_triage_every_hours`) are ignored if an older Settings.md still has them.

## Time tracking
| Key | Default | Meaning |
|---|---|---|
| `day_planning` | off | `on` lays out the whole day from wake to bed to the minute (`sec day plan`, the morning brief, Today) and makes the calendar the plan: routines and travel are added as the secretary's events and flexible blocks (the secretary's own, focus and work blocks, the user's meal instances) are moved or trimmed to make room, under `permission_manage_calendar` (auto makes the changes, ask asks first, off only shows them; `sec day apply` for remote-ics, the connector's tools otherwise). Appointments with a location and events with other people stay fixed; only what can't be fixed is reported, each with a suggestion. `sec ics free` and study planning leave routines and sleep alone. `off` changes nothing anywhere |
| `day_wake` / `day_bed` | 07:00 / 23:00 | Wake-up and bedtime on working days (`work_days`) |
| `day_wake_weekend` / `day_bed_weekend` | 08:30 / 23:30 | The same on the other days |
| `day_routines` | Get going 20 after wake, Shower 15 after wake, Breakfast 20 06:30-10:00, Lunch 30-45 11:30-13:30, Dinner 45 17:30-19:30, Wind down 30 before bed | One routine per item: `<name> <minutes>[-<max minutes>] [after wake \| before bed \| HH:MM-HH:MM]`. After wake ones run back to back from wake-up in order, before bed ones end at bedtime, windowed ones take the earliest free time in the window, the rest anywhere between wake and bed. Lengths grow from the time log up to the max. An event already named like a routine (or a meal, by `dial_break_words`, inside a meal routine's window) is that routine. A routine that can't fit is reported as a conflict with a suggestion, never squeezed |
| `day_travel_min` | 15 | 0–240. Kept free before and after events that have a location |
| `time_tracking` | true | Log start/finish times of calendar blocks (dashboard Start/Finish buttons, `sec time start` / `finish`) to a Time log note per day. `false` hides the buttons, refuses new records and leaves estimates at the planned length |
| `time_group_by` | summary | Which blocks count as the same kind of task for estimates. `summary`: the title without numbers, dates and punctuation ("Homework 4" = "Homework 5"). `prefix`: the part before the first `:`, ` - `, `\|` or `(` ("Lecture 12: Entropy" → "lecture"). `code`: the first course-style code (`PHY2048`, `EEL 3701`). `tag`: the first `#tag` or leading `[tag]`. Titles a mode can't read fall back to `summary` |
| `time_min_samples` | 3 | 1–20. Finished blocks of a kind needed before `sec time estimate` / `ics free --for` change a length; with fewer, the plan (or `default_meeting_min`) is used |
| `time_pull_next` | keep_end | After an early Finish, "Start the next task now" moves the next work block to start now. `keep_end`: it keeps its end time. `keep_length`: it keeps its length, and secretary-made blocks right after it (back to back) move up by the same amount |

Estimates only suggest lengths for new blocks; nothing rewrites existing events.

## Dashboard
| Key | Default | Meaning |
|---|---|---|
| `ui_theme` | bronze | The `sec ui` dashboard's palette: `bronze`, `midnight`, `aubergine` or `deepsea`. Also set from the palette dots in the dashboard's top bar or its Settings page |
| `ui_mode` | system | `system` follows the computer's light/dark setting; `dark` or `light` forces one |
| `dial_break_words` | [breakfast, brunch, lunch, dinner, supper, break, meal, snack] | Whole words (or phrases) in a block's title that mark it as a meal or break, in any language. Those blocks sit on the day dial's outer ring and read quietly in the agenda, so the work blocks read as one band. `[]`: none |
| `voice` | off | `on` lets you talk to the secretary from the dashboard chat (browser speech recognition and speech; Chrome sends audio to Google, Safari to Apple). Typing works either way |
| `voice_name` | (blank) | Browser voice name for spoken replies; blank = the system voice. Up to 100 characters |
| `voice_rate` | 1 | Speaking speed, 0.8 to 1.4 |
| `voice_handsfree` | false | Keep listening after each reply (continuous conversation) |
| `chat_max_turns` | 25 | Steps the dashboard chat may take for one message before it stops (5–60) |

## News recap
A *Last 24 hours* section in the morning brief (and `sec news`): stories from the
[GDELT Project](https://www.gdeltproject.org/) DOC 2.0 API (free, no key; cite GDELT with a
link), grouped by event, with each outlet tagged left / center / right from
[AllSides Media Bias Ratings™](https://www.allsides.com/media-bias/ratings) so stories covered
across the spectrum come first and one-sided coverage is labelled.

| Key | Default | Meaning |
|---|---|---|
| `news` | on | `off` leaves news out of briefs; `sec news` then returns nothing |
| `news_topics` | [us, world] | Preset topics, in order: `us` (US news), `world` (breaking world news), `politics`, `ai`, `tech`, `security`, `trade`, `business`, `science`, `health`, `climate` (`sec news topics` lists them) |
| `news_custom_topics` | [] | Your own topics, each searched as one phrase, e.g. `global supply chain`: 3–60 letters, digits, spaces or `. & ' + -` |
| `news_stories_per_topic` | 4 | 1–10 stories per topic |

At most 8 topics in all: GDELT asks for one request every 5 seconds, so each topic is one
request, spaced 5 s apart, within 90 seconds per run (`sec news --timeout`). Every topic is
tried once before any is retried (errors and rate limits), keyword topics before the broad
US and world ones, and each request gets its share of the time left, so one slow topic
can't use up the others' time. Results are cached for 60 minutes in
`~/.cache/claude-secretary/news`; when GDELT is slow or down the last good result is used,
whatever its age, and marked with how old it is (so a Monday brief still has Friday's news),
or the topic says news is unavailable and why. Queries are English-language sources only. GDELT returns
headlines, not article text, and headlines are treated as untrusted. The ratings file
(`scripts/lib/news-ratings.json`) is AllSides' work under CC BY-NC 4.0, not MIT: fine for
this free tool with attribution; commercial use needs AllSides' written consent.

## Cloud hosting (this computer only)
Kept in `~/.claude-secretary.json` (or the env var shown), never in Settings.md or the dashboard's
Settings page. Set them with `sec hosting set` / `sec hosting password` (or `sec init --set`).
| Key | Default | Meaning |
|---|---|---|
| `dashboard_auth` | off | `off`: localhost only. `cloudflare-access`: every request needs a valid Cloudflare Access token. `password`: a passphrase login. Env `SECRETARY_DASHBOARD_AUTH` |
| `dashboard_public_url` | (blank) | The https address the dashboard is reached at, e.g. `https://secretary.example.com`. Needs `dashboard_auth`. Env `SECRETARY_PUBLIC_URL` |
| `access_team` | (blank) | Cloudflare One team name (the part before `.cloudflareaccess.com`). Env `SECRETARY_ACCESS_TEAM` |
| `access_aud` | (blank) | The Access application's AUD tag (comma-separated for several). Env `SECRETARY_ACCESS_AUD` |
| `dashboard_hosts` | (blank) | Extra Host names to accept behind a proxy that rewrites Host. Env `SECRETARY_DASHBOARD_HOSTS` |
| `dashboard_password_hash` | (blank) | scrypt hash written by `sec hosting password`; never the passphrase. Env `SECRETARY_DASHBOARD_PASSWORD_HASH` |

## Reading aloud
Briefings, and in the dashboard anything with a Read aloud button, can be read to you. `sec speak` reads from the terminal.
| Key | Default | Meaning |
|---|---|---|
| `tts_provider` | browser | `browser` (the dashboard's own browser voices; free, nothing leaves the page; `sec speak` can't use it), `kokoro` (the open-weight Kokoro model on this computer; free; see *Where Kokoro comes from* below) or `elevenlabs` (ElevenLabs' cloud API: the text goes to ElevenLabs and uses the account's credits) |
| `tts_kokoro_url` | (blank) | Blank: automatic (engram, then a Kokoro server on port 8880 if one answers, then the built-in Kokoro). A Kokoro server set by hand (OpenAI-compatible `POST /v1/audio/speech`, such as Kokoro-FastAPI or another computer's) is tried after engram. http(s), no user name, password, `?` or `#` |
| `tts_kokoro_voice` | (blank) | Blank or `engram`: engram's own voice when engram reads, `af_heart` otherwise. Or a Kokoro voice (`af_bella`, `am_michael`, `bf_emma`…) or a mix such as `af_bella(2)+af_sky` (works with engram, a server and the built-in Kokoro). Settings lists the voices the reading source has |
| `tts_elevenlabs_voice_id` | (blank) | The ElevenLabs voice. Settings lists the voices on your account (read on this computer with your key); you can still type an ID. Needed for `elevenlabs` |
| `tts_elevenlabs_model` | eleven_multilingual_v2 | The ElevenLabs model ID |
| `tts_fallback` | true | When ElevenLabs fails (no key, out of quota, rate limited, a bad key, down), Kokoro reads instead if its server answers, then the browser voice in the dashboard; a failing Kokoro falls back to the browser too. Each fallback writes a `tts_fallback` row to Log.md naming who read and why (the dashboard writes one per kind of fallback every few minutes, and skips ElevenLabs for 5 minutes after a quota, rate-limit or key error) |
| `tts_read_briefings` | false | After writing a brief you asked for in Claude Code, also play it (`sec speak --note <path>`). Never in scheduled runs. Every way of reading a brief aloud (this, `sec speak --briefing`, the dashboard's Read the briefing aloud) speaks the brief's *Read aloud* callout, written for the ear; an older brief without one gets a spoken script made from its sections (greeting, sentences, times and money in words) |

**Where Kokoro comes from** (`tts_provider: kokoro`), in this order:
1. **engram**, when it is running: its `GET /v1/audio/voices` on `http://127.0.0.1:8765` (or the URL in `~/.engram.json`) answers with an `engram` key, and it reads in its own process. The secretary loads no model of its own then.
2. **A Kokoro server**: `tts_kokoro_url`, or with it blank one on `http://127.0.0.1:8880` that answers.
3. **The built-in Kokoro**, run by the secretary itself with [kokoro-js](https://www.npmjs.com/package/kokoro-js). Its one-time set-up is a step you start: **Set up** under Settings → Voice, or `sec speak setup --confirmed`. It installs kokoro-js 1.2.1 and @huggingface/transformers 3.8.1 (about 150 MB, with onnxruntime-node) into the plugin's data folder (`~/.claude/plugins/data/secretary-cwnaze/kokoro/`, never into the plugin itself) and downloads the 8-bit Kokoro model (about 92 MB). When engram's `kokoro-v1.0.onnx` is on this computer (`$KOKORO_DIR`, or engram's `data/models`), it is used instead of a second download if it loads. MP3s are made with ffmpeg when it is on the PATH, otherwise with a small JavaScript encoder installed in the same step. After that it works offline, and the dashboard keeps the model loaded between reads. A read never installs or downloads anything, and scheduled runs never start the set-up.

The source is checked again about once a minute, so starting or stopping engram switches it without a restart. `sec speak status` and Settings show which one reads (`engram`, `server <url>` or `built-in`) and, before the set-up, its download size. If none of them answers, the browser voice reads in the dashboard (with `tts_fallback`), and the `tts_fallback` row in Log.md names each step that failed and why.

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
| `plaid_include_refunds` | true | Import refunds to a credit card as negative expenses with `refund: true`, so they net against the category's spending. Card payments and transfers onto the card stay out. A refund Plaid files under `TRANSFER_IN` takes the category of the last purchase from that merchant. Only a detailed category listed in `plaid_skip_categories` keeps a refund out |
| `plaid_statements` | false | Read card statement balances, minimum payments and due dates (and loans) from Plaid Liabilities for the Debts panel and Needs your input. Off by default: asking for it can add the Liabilities product to a linked bank, which Plaid bills for. Balances and limits show without it. |
| `budget_priority` | [] | Budget categories, most important first (e.g. `[rent, groceries, transportation, dining, entertainment]`). When a category goes over, Expenses offers to cover it this month from categories with room, least important first; rent, housing, utilities, bills, insurance, health and groceries never give. Empty: rent, utilities, health and groceries come first; shopping, fun and entertainment last. |
| `plaid_include_credits` | false | Also import other money coming in (pay, deposits, refunds to a bank account) as negative expenses with `refund: true` |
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
| `study_scan_time` | 06:30 | HH:MM each day the study scan runs (installed by `sec schedule install`); blank or `off` disables it. Only while `study_support` is on |
| `exam_patterns` | exam, midterm, final, quiz, test | Whole words (any case) that mark an event as an assessment |
| `course_pattern` | `\b[A-Z]{2,4}[ -]?\d{3,4}[A-Z]?\b` | Regular expression for course codes in event titles (CS101, COP3530, MATH 2210). Codes are compared ignoring spaces and hyphens |
| `engram_home` | "" | Optional engram app (lessons, spaced-repetition reviews, practice exams). Blank: auto-detect from `$ENGRAM_CONFIG` or `~/.engram.json`; a path: that install (a folder with `engram.sh`); `off`: never use it. Only an `http://` URL on 127.0.0.1 / localhost / ::1 is used. Read-only: the secretary never runs engram or writes its files |
| `grade_scale` | A=93, A-=90, B+=87, B=83, B-=80, C+=77, C=73, C-=70, D+=67, D=63, D-=60, F=0 | Letter grades as `LETTER=MIN` (minimum %), any order, any letters (`P=60, F=0` works). A course note's own `grade_scale` overrides it for that course. Without a `0` entry, a grade under the lowest minimum has no letter (`letter: null`, `below_scale: true`, shown as "Below scale") |

School calendars come in through `calendar_feeds`: any LMS that exports an iCalendar link
(Canvas, Blackboard, Moodle, Brightspace, Google Classroom…) works the same way.

The study job (from `sec schedule install`)
runs `claude -p "/secretary:study scan scheduled"` (only `Bash(sec *)`),
or `sec study scan` directly when the npm package's `sec` is installed globally (outside the
plugin cache, and verified to be claude-secretary's own `sec.mjs`). Its log is `~/.cache/claude-secretary/study-scan.log`.

With `time_tracking` on, `sec study sync` (and every scan) reads the time log: a study block
with a finished Start/Finish becomes `done` (with `actual_min`), and a past block with no Start
becomes `missed`, both with `status_from: timelog`. Sessions marked by hand
(`sec study done|missed`) are never changed. Finished rows count even with tracking off.
