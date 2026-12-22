# Secretary plugin — developer guide

This repo is a **Claude Code plugin** (`secretary`, marketplace `cwnaze`) plus an
**npm package** (`claude-secretary`) whose CLI installs that plugin and runs a
setup wizard. The plugin turns Claude Code into a secretary that stores all
state as Markdown in the user's Obsidian vault.

This file lives at `.claude/CLAUDE.md` rather than the repo root on purpose: the
repo root is also the plugin root, and `claude plugin validate` warns about a
root `CLAUDE.md`. Keep it here.

## Commands

```bash
npm test                         # node --test test/*.test.mjs  (must pass before any commit)
claude plugin validate .         # must say "Validation passed" (the ICON_MISSING directory warning is known/ok)
claude --plugin-dir .            # run Claude Code with the working copy loaded, no install
node skills/secretary/scripts/sec.mjs help    # the helper CLI
npm pack --dry-run               # check what ships to npm
```

Try changes against a throwaway vault, never the maintainer's real one:
`HOME=$(mktemp -d) node skills/secretary/scripts/sec.mjs init --non-interactive --vault ~/V ...`
(`HOME` isolates `~/.claude-secretary.json` and `~/.cache/claude-secretary`; tests do the same.
On Windows `os.homedir()` reads `USERPROFILE`, not `HOME`, so set both there, or the run uses
the real pointer file. Tests use `homeEnv()`/`withHome()` for this.)

## Layout

```
.claude-plugin/plugin.json       plugin manifest (name MUST stay "secretary", see Invariants)
.claude-plugin/marketplace.json  marketplace "cwnaze", one plugin, source "./" (repo root)
bin/sec                          sh wrapper → skills/secretary/scripts/sec.mjs; on Claude's PATH while the plugin is enabled
hooks/hooks.json                 PreToolUse hooks on matchers "mcp__.*", "Read|Edit|Write|MultiEdit|NotebookEdit|Grep" and "Bash" → hooks/guard.mjs (exec form, ${CLAUDE_PLUGIN_ROOT})
hooks/guard.mjs                  hook entrypoint: stdin JSON → classify → decide → hookSpecificOutput JSON
cli/claude-secretary.mjs         npm bin: init | install | update | config | check | uninstall (shells out to `claude plugin ...`)
skills/<name>/SKILL.md           10 skills: setup, secretary (core), briefing, inbox, calendar, meetings, followups, contacts, expenses, study
skills/secretary/references/     settings.md (every setting), vault.md (note schemas), safety.md (permission model)
skills/secretary/scripts/sec.mjs the helper CLI (arg parsing, commands, views, ics subcommands)
skills/secretary/scripts/lib/
  args.mjs      parseArgs(): sec's argument parser, shared with the guard so it reads sec command lines exactly like sec
  config.mjs    pointer file + Settings.md loading, defaultSettings(), permission(), SETTINGS_BODY
  vault.mjs     createNote / setFields / appendToNote / findNotes / logAction / ensureLayout, TYPE_FOLDERS
  yaml.mjs      minimal frontmatter parser/serializer (flat keys, scalars, lists, one level of maps / lists of maps) that preserves unknown keys
  tz.mjs        Intl-based zone math: zonedToUtc, partsInTz, parseWhen ("today", "+3d", "2026-11-10T14:00")
  ics.mjs       RFC 5545 parse, RRULE expansion, freeSlots, byte-preserving add/rewrite/patch of VEVENTs
  calendar.mjs  remote-ics backend: read/write master file, backups, feed fetch+cache, publish, pull
  connector-cal.mjs  connector calendar (#64): read-only `claude -p` fetch of the connector's events into
                ~/.cache/claude-secretary/connector-events.json (600), `sec ics connector status|sync|store`, merged in collectEvents
                by mergeConnector() (fresher copy wins, by event id; #102). The run streams; diagnose() reads its init line
                (server status, tools, apiKeySource) for the error. Read tools: calendarReadTools() in unattended.mjs
  wizard.mjs    interactive (readline) or --set driven setup; discovers vaults from Obsidian's obsidian.json
  email.mjs     inboxes(): email_inboxes + inbox_<name>_<field> keys (or legacy email_backend → one "default" inbox),
                pickInbox/defaultInbox/ownAddresses, per-inbox key lookup, API_BACKENDS registry (resend today)
  resend.mjs    Resend client (global fetch): send / listReceived / getReceived / listSent / getSent, key lookup (env > pointer), redactKey/scrub
  mailbox.mjs   the Inbox page's mail client for API inboxes: conversations from received + sent mail (in memory only),
                mailbox state (read/star/archive/trash/snooze) in ~/.cache/claude-secretary/mailbox-state.json (600, never the vault),
                cleanHtml() for the page's sandboxed frame, sendEmail() / draftEmail() shared with `sec email send|draft`
  replied.mjs   which inbound threads the user already answered (#75): threadStates (sent mail by headers or recipient+subject,
                Log.md sends, copies from their own address), inboxThreads/sentMail for `sec email threads|sent` and briefing-data
  google-cal.mjs  Google Calendar through the API (#78): loopback+PKCE login, refresh in memory, full/incremental sync (syncToken, 410 → full, backoff), cache ~/.cache/claude-secretary/google-events.json, googleEvents() merged in collectEvents; config in the pointer (google_calendar, google_client_id, google_calendar_ids)
  secrets.mjs   OS secret store for tokens (Keychain via `security -i`, secret-tool, else <pointer>.secrets.json 600); SECRETARY_SECRET_STORE=file in tests
  plaid.mjs     bank sync (#7): Plaid client (global fetch, host fixed per plaid_env), creds (env > pointer), machine-local
                store of access tokens + cursors (<pointer>.plaid.json, 600), category mapping, transaction → expense note
                (idempotent by plaid_id; pending→posted updates in place; removed → status: removed), syncAll, completeLink
  plaid-link.mjs  `sec plaid link`'s one-shot 127.0.0.1 page (random port + path token, Host/Origin checks, one POST, then 410)
  guard.mjs     pure classify(toolName, toolInput) → gated action, decide(action, level) → hook decision
  people.mjs    upsertPeople(): email correspondents → person notes (match, fill-only, skip automated/self)
  views.mjs     read-only views (followupsDue, peopleDue, invoicesDue, expenseSummary, fmtEvents, logRows, dayRecap) for sec + dashboard
  goals.mjs     savings goals (#71): readGoals (`goals:` list, or legacy goal_* keys via legacyGoals), goalView (monthly needed, pace, state), goalsSummary for expenseSummary; new/set/add/migrate for `sec goals`
  dayplan.mjs   optional day plan (#70, day_planning): parseRoutine, planFromEvents (events → routines on the calendar → travel → meals moved → new routines → work blocks trimmed → free)
                returning a change set (#101: `changes` add/update, `conflicts` with a `suggestion`, `change_id`), planDay for `sec day plan`/briefing-data/GET /api/home,
                applyDayPlan for `sec day apply`/POST /api/day/apply (remote-ics; connector: the calendar skill uses the connector's tools), routineBusy for `ics free` and study busyFor
  timelog.mjs   time tracking (#15): recordTime (append start/finish rows to a `timelog` note per day), sessions, timeStats, timeEstimate, kindOf (time_group_by), dashboardTime for POST /api/timelog
  reflow.mjs    after an early Finish (#73): reflowPlan/reflow trim the block and pull the next work block in or leave the gap free (`sec time reflow`, POST /api/time/reflow); isBreak()
  settings-api.mjs  Settings page: settingsView (redacted feeds, read-only keys), saveSettings (patch changed keys, validateSettings, version check)
  unattended.mjs  scheduled runs (#66): sessionTools()/unattendedTools() (sec + connector read/draft tools, never gated ones),
                triageTimes(), bankTimes(), pluginState(), RETIRED_SETTINGS (old Duet keys: read and ignored)
  schedule.mjs  the local scheduler: launchd plists / crontab lines for morning, evening, triage, bank, study jobs
  study.mjs     study support (study_support: on): exam detection, scan, courses, plan placement, sync, reschedule, studyData() for `sec study status`, briefing-data and GET /api/study
  engram.mjs    optional engram app (#29), read-only: detectEngram (engram_home / $ENGRAM_CONFIG / ~/.engram.json, loopback URL only), plan/exam files (never answers), live stats via its API then node:sqlite read-only, matchPlan/mapSessions, attachEngram() for studyData. Tests set ENGRAM_CONFIG so a real install is never found
  news.mjs      news recap (1.2.0): GDELT DOC 2.0 fetch per topic (5 s spacing, retries, deadline, 60-min cache, stale fallback),
                story grouping, AllSides lean tags from news-ratings.json (CC BY-NC 4.0, not MIT), `sec news`; `cacheOnly`
                (`sec news --cached`, GET /api/news for the News tab, #105) reads the cache only, never GDELT. Tests mock GDELT
                ($SECRETARY_GDELT_API_URL, loopback only; SECRETARY_NEWS_FAST=1 drops the waits) in test/news.test.mjs
  dashboard.mjs homeData() for GET /api/home (events + typical_min, time log, briefing lead, drafts, blocked log rows, follow-ups, spend); contactsData() for GET /api/contacts; expensesData() for GET /api/expenses?month=YYYY-MM; inboxData() for GET /api/inbox
  chat.mjs      dashboard chat/voice: claude -p args, proposals, sessions (POST /api/chat/*)
  tts.mjs       reading aloud (1.2.0): providers kokoro (sources in order #108: engram on :8765 when its GET /v1/audio/voices
                has an `engram` key, the tts_kokoro_url server (blank: :8880 if it answers), the built-in Kokoro; probes cached
                ~1 min; POST /v1/audio/speech) and elevenlabs
                (POST /v1/text-to-speech/{voice}, xi-api-key), browser = the page's own speech; speakable() Markdown → words,
                chunks(), synthesize() with the fallback chain (elevenlabs → kokoro → browser, tts_fallback), ElevenLabs key
                (env ELEVENLABS_API_KEY > pointer elevenlabs_api_key), logFallback() → Log.md tts_fallback rows,
                ttsStatus() (source + built-in state for `sec speak status`/GET /api/tts), listVoices() for GET /api/tts/voices,
                warmVoice() for POST /api/tts/warm (#118: Kokoro only, never ElevenLabs; once per source per 5 min)
  kokoro-local.mjs  the built-in Kokoro (#108): kokoro-js + transformers installed lazily (pinned, `npm install --prefix
                <plugin data>/kokoro/runtime --no-save --ignore-scripts`), model downloaded or engram's reused, only by
                `setup()` (Settings' Set up = POST /api/voice/setup, or `sec speak setup --confirmed`); reads load it with
                downloads off; voice mixes as extra .bin files; MP3 via ffmpeg or lazily installed lamejs. Every outside
                step is in `deps` (tests fake them: never a real install or download)
  speech-script.mjs  what a brief sounds like (#109): spokenSection() (the note's `> [!quote]- Read aloud` callout), forTheEar()
                (times, dates, money, %, units, abbreviations, symbols in words; emoji/Markdown out), spokenBrief() (rule-based
                script for briefs with no callout: greeting by kind + `name`, sections as spoken transitions), briefingSpeech(),
                spokenTriage(). Used by `sec speak --briefing|--note` and dashboard.mjs `spoken`. Tests: test/speech-script.test.mjs
  audio.mjs     plays an MP3 for `sec speak` (afplay / mpg123 / ffplay / mpv / cvlc, argv only; $SECRETARY_AUDIO_PLAYER in tests)
  chat-files.mjs  dashboard chat only (SECRETARY_CHAT_SESSION): the guard's real-path, case-folded checks on file tools and the shell (protected files, sec-only shell)
  server.mjs    `sec ui`: http server (127.0.0.1 unless hosting auth is on), Host check, GET/HEAD except POST /api/settings and POST /api/timelog (allowed Origin + JSON + size cap), serves ui/ + /api/*
  hosting.mjs   cloud hosting: hostingConfig() (pointer/env: dashboard_auth, dashboard_public_url, access_team/aud, dashboard_hosts, password hash),
                checkServe() (refuses a public URL or non-loopback bind with auth off), Cloudflare Access JWT verifier, scrypt passphrase + sessions,
                systemd units and Caddyfile. Docs in docs/hosting.md, deploy files in deploy/ (not shipped to npm)
  held.mjs      Today's Held for you (#107): followupDone / markDraft (setFields in place, only an open follow-up or held draft
                that findNotes lists, by vault-relative path), dismissBlocked (Log.md row stays; dismissals in the cache,
                held-dismissed.json, 600, never the vault), for POST /api/held/* and `sec followups done`, `sec drafts`
  dashboard-actions.mjs  POST /api/<action> handlers (study, bank, email keys, schedule) + /api/features, /api/bank, /api/time
  study-book.mjs  study plan preview/booking and session marks, shared by sec and the dashboard
  running.mjs   the running dashboard (#100): `sec ui` writes ~/.cache/claude-secretary/dashboard-<port>.json (pid, port, host,
                version, root, started_by: launchd/systemd/hand; removed on clean exit; dead pid = stale), `sec ui status|restart`,
                createVersionCheck() for GET /api/home's version/restart_needed, stableSec() (a sec path that follows updates:
                this copy unless versioned, else the global sec, else the launcher ~/.local/share/claude-secretary/sec-launch.mjs)
  semver.mjs    parseVersion / compareVersions (re-exported by update.mjs)
  pointer.mjs   atomic read-modify-write of ~/.claude-secretary.json (mode 600)
  update.mjs    `claude-secretary update` / `sec update`: npm `latest` vs the installed plugin (installed_plugins.json),
                release notes from CHANGELOG.md at the tag, plan (claude plugin update, npm install -g when a global copy
                exists), MIGRATIONS (idempotent, check/apply, dry run without --confirmed), then hands the migrations to
                the newest copy on disk (`sec update --migrate-only`), then `after` steps: repoint a pinned secretary-ui unit it wrote,
                restart dashboards run by launchd/systemd and check their new version, rewrite pinned schedule jobs; a hand-started
                dashboard only gets the `sec ui restart` command. Tests: test/update.test.mjs (fake registry + fake claude/npm/
                sudo/systemctl/launchctl), test/running.test.mjs (state file, ui restart, launcher, hosting systemd)
web/                             Next.js (app router, TS) source of the dashboard; static export, dev deps only
ui/                              built dashboard (`npm run build:ui`), shipped in the package; commit it after UI changes
test/*.test.mjs                  tests (unit + CLI end-to-end in temp HOMEs; dashboard-actions.test.mjs for the POST endpoints); test/study.test.mjs for study support;
                                 test/plaid.test.mjs for bank sync (Plaid mocked on 127.0.0.1)
```

## How it fits together

- **State**: `~/.claude-secretary.json` (or `$SECRETARY_CONFIG`, mode 600) holds `{vault, root}`
  plus the machine-only settings in `MACHINE_ONLY` (`calendar_feeds`: feed links often carry a
  private token, and the vault syncs). Everything else is frontmatter in
  `<vault>/<root>/Settings.md` (default root `Secretary`). `loadConfig()` = `defaultSettings()`
  overlaid with Settings.md frontmatter, then with the pointer's machine-only keys. A Settings.md
  that still holds feeds is read but flagged by `sec check`; `sec init` moves them out.
  Secrets (`MACHINE_SECRETS`: `resend_api_key`, `plaid_client_id`, `plaid_secret`, `elevenlabs_api_key`, plus per-inbox
  `resend_api_key_<inbox>` matched by `isSecretKey()`; `isMachineSecret()` covers both) also live only
  in the pointer (env `RESEND_API_KEY[_<INBOX>]` / `PLAID_*` override) but are kept out of the settings
  object entirely, so `sec config`/the dashboard can't print them. `isPointerOnly()` adds `plaid_env`;
  it is the one test init, loadConfig and Settings.md rewrites use. `sec init` keeps every pointer key
  it isn't given, then applies `--set` values (`''` removes one).
  Plaid access tokens and sync cursors are in a separate 600 file beside the pointer
  (`storePath()` in plaid.mjs), never the vault. The dashboard only reads it (names, last 4, last sync).
- **Email inboxes**: `email_inboxes: [a, b]` + flat `inbox_<name>_{provider,from,addresses,server}`
  keys (validated by `validateInboxes()`; `--set` accepts them via `isInboxKey()`). Empty list →
  legacy `email_backend`/`resend_from` read as one inbox `default`. `sec email list|read` with no
  `--inbox` cover every API inbox and tag items with `inbox`; `send` uses `--inbox` or
  `email_default_inbox` and is gated by the one `permission_send_email` for every provider.
- **Skills** never touch the vault directly; they call `sec` (`sec note new|set|append`,
  `sec find`, views, `sec ics ...`). Skill bodies say: use `sec`, else
  `node "${CLAUDE_SKILL_DIR}/../secretary/scripts/sec.mjs"`. Each skill has
  `allowed-tools: Bash(sec *)` so helper calls don't prompt.
- **`sec` contract**: JSON on stdout for data commands; errors on stderr.
  Exit codes: `0` ok, `1` error, `3` permission is `off`, `4` needs the user's confirmation
  (`--confirmed`) or a `--force` for risky edits. Skills rely on these codes. Don't change them.
- **Notes**: every note gets `type`, `tags: [<tag_prefix>/<type>]`, `created`. Placement depends on
  `organize_by`: `folders` → `TYPE_FOLDERS[type]` (expenses under `Expenses/YYYY-MM`), `tags` →
  flat in the root. A `folder_<type>` setting (vault-relative, see `folderOverrides()`) overrides
  both. Queries always go by the `type` property (`findNotes`), never by folder, which is why
  switching modes is safe. The one exception: `findNotes` also walks mapped folders, and a note
  there with no Secretary type counts as the folder's type (`type_from_folder: true`), so notes
  from before Secretary are seen. Duplicate titles get ` 2`, ` 3`.
- **Permissions**: `permission_{send_email,send_invites,contact_people,manage_calendar}` ∈ `off|ask|auto`.
  Defaults off/off/off/ask. Unknown values → `off`. `email_mode: draft_only` (any value but `normal`)
  makes `permission()` return `off` for `send_email` whatever its level, `checkGate()` throw code
  `draft_only`, and the Resend client's `send()` refuse (`assertCanSendEmail`, email.mjs), so every
  send path below refuses. Only the user lifts it: `sec init` refuses to without a TTY (`refuseUnlock`), and
  the guard classifies `sec init` that sets `email_mode`/`--vault`/`--root` (deny while locked) or turns a
  `permission_*` up (ask) as `change_settings`. `sec email draft` writes a `draft` note and never sends. Enforced in three places:
  1. `sec ics add|update|delete|publish` and `sec email send` → `gate()` in sec.mjs (exit 3/4).
  2. `hooks/guard.mjs` on every MCP tool call: deny (off), Claude Code approval prompt (ask),
     no output (auto / unclassified / secretary not set up). Unreadable config → deny gated calls.
     It also runs on `Bash`: `classifyBash()` in `lib/guard.mjs` (using sec's own `parseArgs`, unwrapping
     sh -c, eval and env/sudo/timeout/xargs-style wrappers) finds gated `sec` commands
     (`email send`, `ics add|update|delete|merge|publish`, `time reflow`, `day apply`; never reads, `--dry-run` or `--help`) and
     applies the same decisions. Under `ask` it prompts only when sec would act (`--confirmed`,
     or `ics publish`), since sec exits 4 otherwise. This matters because skills pre-allow
     `Bash(sec *)`, so without it a model could add `--confirmed` by itself.
  3. Skill instructions (`sec can <action>` before acting) for anything the hook can't see.
- **Calendar**: `calendar_backend` is `remote-ics` (local master `.ics` → `calendar_publish_command`,
  default `npx --yes wrangler r2 object put "{bucket}/{key}" ... --remote`) or `connector`
  (MCP calendar tools; `sec ics` write commands refuse). `calendar_feeds` are read-only extra
  calendars counted as busy in `ics list/free` for both backends.

## Invariants: don't break these

1. **Plugin name** must not start with `claude-`/`anthropic-` (reserved; the plugin fails to load).
   It is `secretary`; skills are invoked as `/secretary:<skill>`. Renaming it renames every
   command and the install id `secretary@cwnaze`. Grep and update docs if you ever do.
2. **Versions** in `package.json` and `.claude-plugin/plugin.json` must match (a test checks).
   Claude Code pins users to `plugin.json`'s `version`, so bump it or users won't get updates.
3. **Zero runtime dependencies**, Node ≥ 18.17, ESM (`.mjs`). Don't add npm deps. `bin/` and the
   hook run straight from the plugin cache with no `npm install`. The one exception is optional and
   outside the plugin: the built-in Kokoro (`lib/kokoro-local.mjs`) installs its pinned packages into
   the plugin's data folder (`~/.claude/plugins/data/secretary-*`), only when the user starts its
   set-up, and nothing else may import them. The plugin itself still ships and runs with none.
4. **ICS edits are surgical**: `addEvent`/`rewriteEvent` only replace the targeted VEVENT lines.
   Every other byte (other events, VTIMEZONE, X- props, CRLF line endings) is preserved. Other
   tools (e.g. a study-scheduler) write to the same file. New events are written in UTC with
   `X-CLAUDE-SECRETARY:1`; that marker is how "ours" is detected. Foreign or recurring events need
   `--force`. Always `backup()` before `writeMain()`. `writeMain` writes tmp + rename.
5. **Never move, rename or delete vault notes** from code or skills. Edit in place, so the user's
   wikilinks keep working.
   The one exception is `claude-secretary uninstall --remove-vault`. It deletes only `<vault>/<root>`
   (never the vault itself), only when the user explicitly asks, and only after confirmation.
6. **The guard fails safe without blocking unrelated work**: no config → silent; classified +
   unreadable config → deny; unclassified → silent. Never let it throw (top-level catch). Draft,
   read and search tools must never be classified as gated.
7. **Shell safety**: `fillTemplate` refuses `"` `` ` `` `$` `\` and newlines in substituted values.
   The publish command template itself is user-owned config. `resolveNotePath` refuses paths
   outside the vault.
8. **Privacy**: no secrets, account/card numbers or tokens in the vault. Feed URLs are redacted
   (`redact()`) in all output because they often embed private tokens.
9. **SKILL.md rules** (tested): `name` == folder name, kebab-case, ≤64 chars; `description`
   ≤1024 chars and says *when* to use it; body <500 lines; every `references/...` link exists.

## Common changes, step by step

**Add a setting**
1. Default in `defaultSettings()` (config.mjs). The type of the default decides `--set` coercion.
2. Validation in `validateSettings()` (wizard.mjs) if it has a constrained value.
3. Prompt in `runWizard()` if users should be asked (optional), and in `skills/setup/SKILL.md`.
4. Document in `skills/secretary/references/settings.md` (and `SETTINGS_BODY` if user-facing).
5. Test it.

**Time estimates** never rewrite events. `sec time estimate` / `ics free --for` only suggest a length
for a new block; the calendar skill asks the user before using it. Grouping, on/off and the sample
threshold are settings (`time_group_by`, `time_tracking`, `time_min_samples`), not code constants
tied to one user's calendar.

**Add a note type**
1. `TYPE_FOLDERS` in vault.mjs (folder for `organize_by: folders`).
2. Schema in `skills/secretary/references/vault.md`.
3. A view in sec.mjs if skills need one (follow `followupsDue` / `peopleDue`), plus help text.

**Add a `sec` command**: add a case in `main()` (or `icsCommand`), add a `HELP` line, keep JSON output
and the exit codes, add a CLI test using `sandbox()`.

**Add a skill**
1. `skills/<name>/SKILL.md` with frontmatter `name`, `description`, `license: MIT`,
   `allowed-tools: Bash(sec *)`.
2. Start the body with the standard header (copy from `skills/briefing/SKILL.md`: follow the core
   skill's permission protocol, `sec` on PATH or the `${CLAUDE_SKILL_DIR}` fallback).
3. Add it to the routing table in `skills/secretary/SKILL.md` and the README skills table.
4. `npm test && claude plugin validate .` and check `claude plugin details secretary` after a
   local install for the token cost.

**Teach the guard a new tool**: extend the regexes in `lib/guard.mjs` and add rows to the
`guard: classifies MCP tool calls` test, both positives and the read/draft negatives. Prefer
false negatives over blocking read-only tools.

**Change a permission default**: don't loosen `off` defaults for send_email / send_invites /
contact_people. That is the product's core promise. Update README, safety.md, settings.md and tests together.

## Scheduled runs (unattended mode)

- `sec schedule install` writes launchd agents (macOS) or crontab lines (Linux) for the jobs
  Settings.md asks for: `morning`/`evening` (`briefing_*` on `briefing_days`), `triage` (every
  `triage_every_hours` in work hours on `work_days`, while an inbox is set up), `bank` (every 4 h
  while a bank is linked), `study` (`study_scan_time`). Jobs are generated, never hard-coded.
  Each runs `claude -p "/secretary:<skill> … scheduled" --permission-mode dontAsk --allowedTools …`
  (`unattendedTools()`), or a global `sec` for `bank`/`study`.
- Unattended mode (core skill): no questions, drafts only at every permission level, never
  `--confirmed`, no calendar/settings changes, connectors needing a new sign-in go under Heads-up,
  ≤5-line plain summary. A trailing `duet` is accepted as `scheduled`. Keep this when editing skills.
- The Claude Duet integration was removed in 1.2.0 (#66). `duet`, `duet_session_name`,
  `duet_triage_every_hours` in an old Settings.md are ignored (`RETIRED_SETTINGS`), `sec duet`
  says it's gone.

## Dashboard

- Design system: `DESIGN.md` (+ `.impeccable/design.json`); direction contract in
  `.impeccable/surfaces/web-app-page-tsx.md` (Observatory: the day as a dot-matrix sky). Four palettes
  (bronze, midnight, aubergine, deepsea) × dark/light, chosen by the `ui_theme` / `ui_mode` settings;
  tokens in `web/app/globals.css` keyed by `[data-theme][data-mode]`. Components use role variables,
  never palette hex. One raised press (the Now panel's Start/Finish); everything else is flat.
- Reads are open (`GET /api/draft` (#120: one held draft in full, path must be a listed draft), `GET /api/home|contacts|study|expenses|inbox|news|features|bank|time|settings|chat|tts|tts/voices`, all
  read-only); writes are narrow. Every write is a POST that passes `isSameSiteWrite()`
  (localhost Origin, `Sec-Fetch-Site`, `application/json`) behind the localhost Host check, with a
  capped body and a strict per-endpoint body (unknown fields → 400). The full list, and there must
  be no others:
  1. The Settings page (`POST /api/settings`, `lib/settings-api.mjs`): touches only `Settings.md`
     (plus `calendar_feeds` in the pointer file, which never go in the vault), and every write goes
     through `validateSettings()`. Study setup on the Study tab saves through this same endpoint.
  2. Start/Finish on the home page (`POST /api/timelog`, `dashboardTime()` in `lib/timelog.mjs`):
     only appends one row to that day's `timelog` note. Body `action`, `uid`, `summary`, `start`;
     must name a timed block on today's calendar; the time is the server's clock.
  3. Actions (`POST /api/<action>`, `lib/dashboard-actions.mjs`, 4 KB cap): `study/preview|sync-courses|
     scan|plan|session|grade|whatif`, `bank/keys|link|sync|unlink`, `email/key|test`, `voice/key`, `voice/setup` (#108: starts the built-in Kokoro's one-time
     install + model download in the background, only with `confirmed: true` from its Set up button), `schedule`, `time/reflow` (#73: trims a block finished early and pulls the next one in, behind `checkGate()`),
     `day/apply` (#101: writes the day plan's change set to a remote-ics calendar, behind `checkGate()`; the body's `expect`
     is the `change_id` the page showed, 409 `changed` when the plan moved on),
     `calendar/connector-sync` (read-only: refills the connector calendar cache, never writes the calendar or the vault),
     `held/followup-done|draft|dismiss` (#107, `lib/held.mjs`: `path` must be an open follow-up / held draft that
     findNotes lists, never an arbitrary file; edits frontmatter in place through setFields, so `resolveNotePath` and
     the vault check apply; `dismiss` must match a blocked Log.md row and only records it in the cache; each adds a
     Log.md row with status `marked`. They send nothing, so no permission gate and no chat proposal is needed).
     Each calls the same lib function the matching `sec` command calls (shared code lives in lib,
     e.g. `lib/study-book.mjs`, `unlinkItem()`, `storePlaidKeys()`, `storeInboxKey()`), with the same
     gate: `checkGate()` for calendar writes (`off` → 403, `ask` → 428 until `confirmed: true`),
     and `ConfirmError` (428) for unlink and schedule install/remove, which always need a yes.
     The page sends `confirmed: true` only from its explicit confirm step, never on its own.
  4. Chat and voice (`POST /api/chat/message`, `POST /api/chat/reset`, `lib/chat.mjs`, 8 KB cap;
     read view `GET /api/chat`): runs the user's own `claude -p` (stream-json in/out, one process
     per tab, resumed by session id) with `Bash(sec *)` + connector read/draft tools + vault file tools
     (`vaultRules()`: scoped to the vault, Settings.md/Log.md/.obsidian/.git/.claude/.mcp.json/CLAUDE.md
     write-denied, Settings.md and key files read-denied; the cwd is the vault and never falls back;
     the rules match by spelling, so the guard also checks those files by real, case-folded path in
     chat sessions and lets the shell run only `sec`, with its file options kept to plain vault paths:
     `lib/chat-files.mjs`; a new sec option that reads a file goes in `SEC_PATH_FLAGS`)
     allowed and `DENIED_SEC` denied, and streams NDJSON back. Calendar and study changes come
     back as a `<proposal>` that `checkProposal()` validates strictly; the server applies
     `permission_manage_calendar` (off refuses, ask holds it until the page sends
     `confirm: {id, answer: "yes"}` from its Confirm button or a spoken yes, auto runs it) and runs
     `sec ics|study … --confirmed --publish` itself, never `--force`. With a connector calendar,
     auto allows the connector's write tools; ask gives one resumed turn that one tool plus a
     one-time pass (`lib/chat-confirm.mjs`, `SECRETARY_CHAT_CONFIRM`) the guard spends on the
     matching call. Caps: reply time, messages, session
     age, sessions at once; the child dies on disconnect, timeout and reset. Tests in
     `test/chat.test.mjs` (fake stream-json `claude`).
     Email drafts: on request the session saves one with a connector create-draft tool or `sec email
     draft`; `draftCall()`/`draftSaved()` turn the tool result into an `action` event ("Draft saved,
     not sent"). `draftPrompt()` adds the lock when `email_mode` is `draft_only`.
  5. Mail (`lib/mailbox.mjs`; read views `GET /api/mail`, `/api/mail/message`, `/api/mail/attachment` (302 to Resend's
     signed link)): `POST /api/mail/state` (32 KB, `{ids, action, until?}`) only changes the local mailbox state;
     `POST /api/mail/draft` (256 KB) writes or updates a held `draft` note through `draftEmail()`; `POST /api/mail/send`
     (15 MB, attachments ≤ 10 MB) runs `sendEmail()`, the code `sec email send` runs: draft-only → 403, `checkGate()`
     (off → 403, ask → 428 until the page's own confirm step sends `confirmed: true`), a Log.md row per send. The page
     shows email HTML in a sandboxed iframe (no allow-scripts) with its own CSP blocking remote images until asked; the
     /inbox page alone is served with `img-src https:` so that toggle can work. Tests: `test/mailbox.test.mjs`.
  6. Reading aloud (`POST /api/tts`, `lib/tts.mjs` via server.mjs, 16 KB body, `{text}` only, 4000 characters,
     3 at once): returns an MP3 from Kokoro or ElevenLabs, 409 `browser` when only the page's own voice is left
     (the page then speaks it), and writes nothing but a `tts_fallback` Log.md row. `voice/key` (dashboard-actions)
     stores the ElevenLabs key like `email/key`. Read views `GET /api/tts` (key state, Kokoro source, built-in set-up
     progress) and `GET /api/tts/voices?provider=` (voice lists, read here; the ElevenLabs key never goes to the page). `POST /api/tts/warm` (same-site, body `{}`)
     warms Kokoro when a page that can speak opens: the built-in loads its model, engram or a Kokoro server reads one
     word; never ElevenLabs (credits), nothing written. npm/ffmpeg children have deadlines and run in their own process
     group, killed whole on timeout, Stop, server close and SIGINT/SIGTERM/SIGHUP (`stopChildrenOnSignals`). The page side is
     `web/lib/speech.ts` (`Reader`: fetches pieces ahead, plays with Web Audio, switches to `speechSynthesis` on 409);
     the chat's `Speaker` (`web/lib/voice.ts`) speaks replies through it, and `ReadAloud` buttons sit on the brief and triage. Tests: `test/tts.test.mjs`
     (Kokoro and ElevenLabs mocked on 127.0.0.1; never a real key).
  Never add an endpoint that sends email, sends invites or messages anyone, or edits the calendar
  without `checkGate()`. `POST /api/mail/send` is the one email send, behind it. Secrets (Plaid keys, Resend keys) go in through `bank/keys` / `email/key`
  to the pointer file and never come back out: responses say `set` or show the last four characters
  at most, and they never reach Settings.md, `Log.md` or an error message (scrub them). Settings
  keys a shell or an unattended run uses (`calendar_publish_command`, `briefing_allowed_tools`) stay
  in `READ_ONLY`; feed URLs only leave the server redacted. Plaid Link runs on its own one-time
  page (`lib/plaid-link.mjs`, strict CSP); the dashboard's CSP never loads Plaid's script.
  Tests for every endpoint go in `test/dashboard-actions.test.mjs` (CSRF, validation, gates, secrets).
- Vault text (email subjects, briefing prose, names) is untrusted: render it as React text, never
  `dangerouslySetInnerHTML`.
- After changing `web/`, run `npm run build:ui` and commit `ui/` so plugin users get it.

## Release

1. Bump `version` in **both** `package.json` and `.claude-plugin/plugin.json`; add a CHANGELOG entry.
2. `npm test && claude plugin validate . && npm pack --dry-run`
3. Open a PR and merge it to `main`. `.github/workflows/release.yml` runs the tests and, if
   that version isn't on npm yet, runs `npm publish --provenance` (trusted publishing, no
   token) and creates the `vX.Y.Z` tag and GitHub release. Merges without a bump only test.
4. Users update with `npx claude-secretary@latest update` (or `sec update` from Claude), which runs
   `claude plugin marketplace update cwnaze` + `claude plugin update secretary@cwnaze`, updates a global
   npm copy and runs the migrations. By hand: `/plugin marketplace update cwnaze`, then
   `/plugin update secretary@cwnaze`.

**Add a migration** (when a release changes how settings or notes are stored): add an entry to
`MIGRATIONS` in `lib/update.mjs` with `check(cfg)` → `{ needed, items }` and `apply(cfg)`. It must
detect for itself whether it's needed (no version bookkeeping), be safe to run twice, only add or
move values (never change or drop what the user set, never touch keys or move/rename notes), and
re-read files rather than trust `cfg`. Test the dry run, the apply and the second run.

## Testing locally end to end

```bash
H=$(mktemp -d); export HOME=$H
claude plugin marketplace add ./ && claude plugin install secretary@cwnaze
claude plugin details secretary          # 10 skills, 2 PreToolUse hooks (mcp__.*, Bash), token cost
node skills/secretary/scripts/sec.mjs init --non-interactive --vault "$H/V"
echo '{"tool_name":"mcp__claude_ai_Gmail__send_email","tool_input":{}}' | node hooks/guard.mjs   # → deny
```

## Known limits (good first issues)

- Editing a single occurrence of a recurring event (would need RECURRENCE-ID overrides).
- RRULE parts BYSETPOS / BYWEEKNO / BYYEARDAY are ignored (with a warning).
- The guard classifies tools by name; servers with unusual tool names may slip past it.
- No plugin icon yet (needed only for Anthropic's plugin directory: square PNG, 512–2048 px).

- `POST /api/input/resolve` (#120): `{date, id, option}`. The server re-plans the day, finds the conflict (or `plan:<change_id>` for the plan's own changes) and applies that option through `chats.applyChanges()` (remote-ics: `sec ics … --confirmed --force`; connector: one confirmed turn per change with a one-time pass). The page never sends changes; manage_calendar off refuses.
