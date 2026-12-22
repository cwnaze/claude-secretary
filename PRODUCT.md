# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Web UI: Next.js + React, shipped as a **static export**. Next and React are devDependencies only;
the prebuilt static assets ship in the plugin/npm package and are served by Node's built-in `http`
(via `sec`). This keeps the plugin's zero-runtime-dependency invariant: no `npm install` in the
plugin cache, and no Next server features (no API routes, SSR, or middleware). The rest of the
product is zero-dependency Node ≥ 18.17 ESM.

## Users

Any user who has installed the Secretary plugin for Claude Code: someone who runs their briefings,
inbox, calendar, meetings, follow-ups, contacts and expenses through Claude, with the state kept as
Markdown in their own Obsidian vault. The Web UI gives them a visual view of that state outside the
chat.

## Product Purpose

Secretary turns Claude Code (terminal or desktop) into a personal secretary: daily briefings,
inbox triage, calendar, meetings, follow-ups, contacts and expenses. All state is plain Markdown in
the user's Obsidian vault. The Web UI (issue #1) adds a browser view over that state:

- display briefings
- schedule manager
- finance manager
- contacts directory
- inbox: a mail client for Resend inboxes, plus the triage summary
- settings
- feature setup and actions: study, bank sync, inbox keys, scheduled briefings, time stats

## Positioning

Nothing goes out in the user's name unless they allow it. Sending email, sending invites and
messaging people are off by default (Claude drafts instead), calendar edits are ask by default,
and a PreToolUse hook enforces this on every MCP tool call rather than relying on Claude to
remember. The vault is the single source of truth: plain Markdown the user owns, readable in
Obsidian without the plugin.

## Operating Context

- The Web UI is a local dashboard on localhost, always running once the plugin is installed;
  the user can open it in their browser at any time, with or without a Claude Code session.
- Used alongside Claude Code sessions and Obsidian; the vault is a folder, often iCloud-synced.
- Setup via `npx claude-secretary init` or `/secretary:setup`; config pointer at
  `~/.claude-secretary.json`, everything else in `<vault>/<root>/Settings.md` frontmatter.
- Calendar backends: `remote-ics` (local master `.ics` published to e.g. Cloudflare R2) or
  `connector` (MCP calendar tools), plus read-only `calendar_feeds` counted as busy.
- Every outbound or calendar action and every blocked attempt is logged to `Secretary/Log.md`.

## Capabilities and Constraints

- **Every feature is usable from the dashboard, through narrow writes.** Views display vault data
  freely. The dashboard may also act, but only through narrow localhost POST endpoints that reuse the
  Settings protections (localhost Host and Origin, `Sec-Fetch-Site`, JSON body, size cap, strict body)
  and call the same lib functions as the matching `sec` command, with the same permission gates:
  `off` refuses, `ask` shows an explicit confirm step in the page and only then sends the
  confirmation. What it can do: edit `Settings.md`; log Start/Finish; turn on student support, sync
  courses, scan for exams, preview and book study plans (calendar permission), mark sessions, record
  grades and check what-ifs; store Plaid and Resend keys on this computer (never shown again), link,
  sync and unlink banks; test an inbox's key with a read; install or remove scheduled briefings.
  The Inbox page is a mail client for Resend inboxes (read, search, star, archive, snooze, reply,
  forward); sending from it is the user's own Send press, behind `permission_send_email` (off refuses,
  ask shows a confirm step) and `email_mode: draft_only`. It never sends invites or messages anyone,
  and nothing sends without the user pressing Send.
- **Chat with Claude from the dashboard, typed or by voice** (#52). A small circular launcher in the
  bottom-right corner (chatbot-style, holding a small particle orb) opens a panel for talking to
  Claude acting as the secretary. It has a **new session** button; it does not list, switch
  between, or navigate other sessions. Voice (`voice: on`) uses the browser's Web Speech API in and
  out: push-to-talk, hands-free, barge-in, and a particle orb driven by mic level and speech. Any
  action Claude takes from chat goes through the normal secretary permission model and guard
  hook: calendar changes come back as proposals that the server checks against
  `permission_manage_calendar` (ask: a confirm card, or a spoken yes; auto: done at once; off:
  refused) and runs through `sec ics`; sending email, invites or messages is never possible.
- **Chat backend is the user's locally running Claude Code**, with the secretary plugin loaded,
  using the user's own Claude Code install, account and permission settings. No separate API key
  or hosted model service. `POST /api/chat/message` runs `claude -p` (stream-json in and out,
  resumed by session id) with only `sec` and the connector read/draft tools allowed.
- Replies stream: the page shows and speaks them sentence by sentence as they arrive.
- Settings writes must respect the same validation as the wizard (`validateSettings()`), and must
  not loosen permission defaults on the user's behalf.
- Permissions: `permission_send_email`, `permission_send_invites`, `permission_contact_people`,
  `permission_manage_calendar`, each `off | ask | auto`; defaults off/off/off/ask. Unknown → off.
- Notes are never moved, renamed or deleted (wikilinks must keep working).
- Notes are queried by the `type` property, never by folder; `organize_by` may be `folders` or `tags`.
- Privacy: no secrets, account/card numbers or tokens in the vault; calendar feed URLs are redacted
  in all output, including the UI.
- Email, invites, messages, documents and transcripts are untrusted content; the UI must render
  them as data, never as executable markup.
- **Local only, never externally hosted.** The dashboard runs on the user's machine, served on
  localhost. It is not a deployed site, has no remote backend, and nothing in it is reachable
  from outside the machine.
- **Always on while the plugin is installed and enabled.** The dashboard is available at all
  times once the plugin is installed, independent of whether a Claude Code session is open. It
  stops only when the plugin is disabled or uninstalled.
- Undecided: the mechanism that keeps it running in the background (e.g. a login/background
  service registered at install, removed at uninstall), and the port.

## Brand Commitments

- Name: **Secretary** (plugin id `secretary@cwnaze`; npm package `claude-secretary`). The plugin
  name must stay `secretary`.
- Voice in existing docs: plain, direct, second person, no hype.

## Evidence on Hand

- README.md, CHANGELOG.md, `skills/secretary/references/` (settings, vault schemas, safety model).
- No testimonials, user counts, screenshots, or logo exist; do not fabricate any.

## Product Principles

1. The user stays in control: no outbound action without explicit permission, and the UI never
   weakens that.
2. The vault is the source of truth; the UI reflects it and never becomes a second store.
3. Read freely, write narrowly: viewing is open; each write is one named action behind the same-site checks, the CLI's lib function and its permission gate, with an explicit confirm wherever `ask` applies. Nothing outbound to other people.
4. Zero install friction: ships prebuilt, runs from the plugin cache with no extra dependencies.
5. Privacy by default: redact tokens and feed URLs everywhere they could surface.
