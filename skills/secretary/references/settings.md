# Settings reference

Settings live in the frontmatter of `<vault>/<root>/Settings.md` (default root
`Secretary`). The pointer file `~/.claude-secretary.json` (or `$SECRETARY_CONFIG`)
stores `{ "vault": "...", "root": "Secretary" }` plus `calendar_feeds`, which is kept
out of the vault because feed links often contain private keys. The pointer is per
computer and never synced, so each computer that shares a vault sets its own feeds.

Set any key non-interactively with `sec init --non-interactive --set key=value`
(lists are comma-separated), or edit the note in Obsidian.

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
| `email_backend` | connector | `connector` or `none` |
| `messaging_backend` | none | `connector` or `none` |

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

Nothing runs until `sec schedule install` (re-run it after changes; `sec schedule remove` stops
them). macOS uses launchd agents, Linux crontab. Entries may not contain quotes, `$`, `%`, `\` or
other shell characters.

## Time tracking
| Key | Default | Meaning |
|---|---|---|
| `time_tracking` | true | Log start/finish times of calendar blocks (dashboard Start/Finish buttons, `sec time start` / `finish`) to a Time log note per day. `false` hides the buttons, refuses new records and leaves estimates at the planned length |
| `time_group_by` | summary | Which blocks count as the same kind of task for estimates. `summary`: the title without numbers, dates and punctuation ("Homework 4" = "Homework 5"). `prefix`: the part before the first `:`, ` - `, `\|` or `(` ("Lecture 12: Entropy" → "lecture"). `code`: the first course-style code (`PHY2048`, `EEL 3701`). `tag`: the first `#tag` or leading `[tag]`. Titles a mode can't read fall back to `summary` |
| `time_min_samples` | 3 | 1–20. Finished blocks of a kind needed before `sec time estimate` / `ics free --for` change a length; with fewer, the plan (or `default_meeting_min`) is used |

Estimates only suggest lengths for new blocks; nothing rewrites existing events.

## Other
| Key | Default | Meaning |
|---|---|---|
| `currency` | USD | Default currency for expenses |
| `keep_in_touch_days` | 90 | Suggested cadence when adding a person |
| `contacts_from_email` | auto | `auto`: people the user emails with become person notes and get `last_contact` refreshed, without asking. `suggest`: refresh existing people, ask before creating. `off`: never. Automated and shared-inbox addresses are always skipped. |
| `my_emails` | [] | The user's own addresses; never turned into contacts |
