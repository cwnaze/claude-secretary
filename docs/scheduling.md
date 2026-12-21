# Running jobs on a schedule

`sec schedule install` sets up this computer's scheduler (launchd agents on macOS, crontab on
Linux) to run secretary jobs on their own, from your settings:

| Job | Runs | When |
|---|---|---|
| Morning brief + inbox triage | `claude -p "/secretary:briefing morning scheduled"` | `briefing_morning` on `briefing_days` |
| Evening recap + inbox triage | `claude -p "/secretary:briefing evening scheduled"` | `briefing_evening` on `briefing_days` |
| Inbox triage (an inbox set up) | `claude -p "/secretary:inbox triage scheduled"` | every `triage_every_hours` (default 3) in work hours on `work_days` |
| Bank sync (a bank linked) | `sec plaid sync` (or `claude -p "/secretary:expenses sync scheduled"`) | every 4 hours, `work_start` to `hard_stop` |
| Study scan (students) | `sec study scan` (or `claude -p "/secretary:study scan scheduled"`) | `study_scan_time` |

A scheduled run never asks questions and never sends, invites or messages anyone, whatever your
permissions: replies are left as drafts for you. It may use only `sec` and the tools in
`briefing_allowed_tools`; left at the default, your email and calendar connectors' read and draft
tools are added for you (Gmail, Google Calendar). If a claude.ai connector needs signing in again,
the brief says "Run /mcp to reconnect …" under Heads-up. Each run logs to
`~/.cache/claude-secretary/`, skips a brief that's already written, and uses Claude usage like a
normal chat; the computer has to be on (a Mac that was asleep runs a missed job when it wakes). Jobs
that need the internet (briefs, inbox triage, bank sync) first wait up to about four minutes for the
network to come back, so a brief that runs right after wake doesn't find Wi-Fi still connecting; the
job log notes how long it waited. Every job runs with `SECRETARY_SCHEDULED=1` set.

`sec schedule` shows what your settings ask for and what's installed (and any hand-made secretary
jobs it didn't write), `sec schedule install` again after changing times or linking a bank,
`sec schedule remove` (or `npx claude-secretary uninstall`) removes them. The dashboard's Settings
page has the same Install and Remove buttons. See
[safety.md](../skills/secretary/references/safety.md#scheduled-runs-unattended-mode).

