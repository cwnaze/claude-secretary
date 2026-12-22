# The dashboard

`sec ui` serves a dashboard at `http://localhost:7410/` (`--port` to change it,
`--open` to open your browser). Outside Claude Code, run `npx claude-secretary ui`; it reads the
same vault and doesn't need Claude Code running. The home page is today's day dial and briefing: the current block with **Start** and **Finish**
(the times go in a Time log note, and Claude learns how long each kind of task takes; **Time**
shows it per kind against plan), drafts held for your OK, blocked send attempts, follow-ups due,
people to reach this week, and this month's spend. Every feature has a home you can find, set up
and use from the page:

- **Settings** opens with **Features**: calendar, email inboxes, bank sync, student support,
  engram, time tracking and scheduled briefings, each with its state and a link to where it's set
  up. It edits `Settings.md` (checked by the same validation as setup), takes a Resend API key per
  inbox with **Test connection**, and installs or removes the scheduled briefings on this computer.
- **Study** is always there. Off, it offers **Turn on student support** (school, term dates and the
  course-code pattern, with a preview of what it finds on your calendar). On: **Sync courses**,
  **Scan for exams**, **Plan study** for an exam (preview the blocks, then book them, after your
  yes when calendar changes are set to Ask), done/missed on sessions, score entry with
  "what do I need?" per course, and engram's reviews, practice scores and links when it's installed.
- **Expenses** has **Bank sync**: paste your Plaid keys (kept on this computer, never shown again),
  **Link a bank**, **Sync now**, and unlink (with a confirmation). Its **Savings goals** panel shows
  each goal from the budget note with how much is saved, what's left, the monthly amount needed
  by its date, the next payment, and whether you're on track or behind. Money moved to savings
  counts toward its goal, never as spending.
- **Inbox** and **Contacts** show triage and your address book; rows open the note in Obsidian.
- **Held for you** on Today closes what it lists: **Mark done** marks a follow-up done, **I sent it**
  marks a draft you sent yourself, **Discard** keeps the draft note but drops it from the list, and
  **Dismiss** hides a blocked action (it stays in `Log.md`). The row offers **Undo** for six seconds
  before anything is written; then the note is edited in place and a `Log.md` row added. Nothing is
  sent from there.
- **News** shows the stories behind the brief's *Last 24 hours*: each topic (folded, except the
  first with stories) with its stories widest coverage first, every outlet's headline tagged with
  its AllSides rating (left, lean left, center, lean right, right), the coverage label and links to the articles (opened in a new tab, without a referrer).
  It reads only what the morning brief or `sec news` already saved (the last 36 hours), so the tab
  never asks GDELT for more; a topic with nothing saved says so. News data: the GDELT Project;
  outlet ratings: AllSides Media Bias Ratings, CC BY-NC 4.0.

The server only listens on 127.0.0.1 and refuses requests for any other host name. Its writes are
narrow: each is one named action that only a page served by it can send (localhost Origin, JSON
body), running the same code and permission check as the matching `sec` command. `ask` means the
page shows what will happen and waits for your yes. Nothing on the dashboard sends email, sends
invites or messages anyone. The upload command and the tools a scheduled briefing may use can't be
changed from the page; edit those in Obsidian. Calendar feed links are shown shortened, because they
often contain private keys. Four palettes, light or dark, from the dots in the top bar.


The day dial gives each block its own hue, and meals and breaks (any title with a word from
`dial_break_words`) sit on an outer ring, so the work blocks read as one band. **Expenses** opens
with a donut of where the month's money went and a ring per budget category.

## Talk to your secretary

The round button in the bottom-right corner of every page opens a chat with your secretary. Type,
or turn on **Voice** in Settings and talk: hold the mic (or press Space) to speak, tap it to start
and stop, or switch on **Hands-free** to keep the conversation going after each reply. Speaking
over a reply stops it. Ask what's on today, tell it about a change of plans, have it note a
follow-up, or have it write an email ("draft a reply to Ana saying Thursday works"): it saves a
draft in your email's drafts (or a draft note in the vault), tells you who it's to and the gist,
and the chat shows **Draft saved, not sent**. It never sends. Replies are short and read aloud in
the voice and speed you pick.

How it works: the dashboard runs your own Claude Code on this computer (`claude -p` with the
Secretary plugin, one conversation per browser tab, **New session** to start over). No API key or
hosted service. That session can use `sec` (except keys, setup, the scheduler and the audit log),
your connectors' read and draft tools, and the notes in your vault: it reads and edits them in
place, following your vault's `CLAUDE.md`, but never touches `Settings.md`, `Log.md`, `.obsidian`
or `.git`. It can't send email, invites or messages. Calendar changes and study bookings follow your
**Change your calendar** permission. On *Ask* you get a card with **Confirm** and **Cancel** (or say
"yes" or "no"), and nothing changes until you confirm. *Auto* makes the change at once, *Off*
refuses. This works with the calendar file and with a connected calendar such as Google Calendar
(`calendar_connector`). Each change is logged to `Log.md` with "(via voice)". On the calendar-file
backend only events the secretary made can be changed from here. `chat_max_turns` (default 25) caps
the steps one message may take.

Privacy: speech is turned into text by your browser. Chrome sends the audio to Google's speech
service; Safari uses Apple's (partly on the device). The dashboard never records or saves audio, and
the conversation is kept only in that tab and in Claude Code's own session history on this computer.
Nothing goes into your vault except the log rows of actions.

Requirements: Claude Code installed and logged in on this computer (`claude` on your PATH, or
`SECRETARY_CLAUDE=/path/to/claude`), and for voice a browser with speech recognition (Chrome, Edge,
Safari). In other browsers you can still type.


## Reading aloud

Briefings, the inbox triage and each chat reply have a **Read aloud** button, and `sec speak`
reads a note or the latest briefing from the terminal. Pick the voice with `tts_provider`:

| Provider | Cost | Where the text goes |
|---|---|---|
| `browser` (default) | free | Nowhere: the browser's own voices, in the dashboard only |
| `kokoro` | free | Nowhere: engram's voices when engram runs, else a Kokoro server (such as [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI)), else the built-in Kokoro after its one-time download (Settings → Voice → **Set up**, about 240 MB) |
| `elevenlabs` | your ElevenLabs credits | ElevenLabs' cloud API, with your own key (`sec speak key set`, or the Settings page) |

Settings → Voice lists the voices of the chosen provider (Kokoro's from the source that reads,
ElevenLabs' from your account, read on this computer so the key never reaches the page), with a
field to type a voice ID or a mix, and **Hear it** plays a sample with the saved settings.
When ElevenLabs fails (no key, out of credits, rate limited, down), Kokoro reads instead if one of
its sources answers, then the browser voice (`tts_fallback`), and each fallback is noted in `Log.md`.
`tts_read_briefings: true` also plays a brief you asked for in Claude Code. Scheduled runs never
play audio. All the voice settings are in
[settings.md](../skills/secretary/references/settings.md#reading-aloud).

## After an update

The server keeps the version it started with. `sec update` restarts a dashboard that runs under a
launchd agent or systemd unit, and for one you started yourself it tells you to run `sec ui restart`
(stops it and starts the newest version in the background, same port and host). `sec ui status`
shows what runs where; `GET /api/home` reports `version` and `restart_needed`. Details in
[hosting.md](hosting.md#after-an-update).

## Hosting it in the cloud

The dashboard listens only on 127.0.0.1 unless you lock it. To reach it from your phone, put it
on a small server behind Cloudflare Access or a passphrase: see [hosting.md](hosting.md).
