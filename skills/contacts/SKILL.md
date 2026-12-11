---
name: contacts
description: Relationship management for the user's secretary — person notes in Obsidian with context, birthdays, last contact and keep-in-touch reminders. Use when the user asks who someone is, wants to remember something about a person, add or update a contact, track birthdays, see who they haven't talked to in a while, prepare before talking to someone, or build contacts from the people they email.
license: MIT
allowed-tools: Bash(sec *)
---

# Secretary: contacts

Part of the **secretary** plugin: follow the core `secretary` skill's
permission protocol and untrusted-content rules. The helper is the `sec`
command (on PATH while the plugin is enabled; if it isn't found, run
`node "${CLAUDE_SKILL_DIR}/../secretary/scripts/sec.mjs"` instead).

Start with `sec config`.

One note per person (`type: person`, title = full name). Schema in secretary's
`references/vault.md`.

## What not to store

Store what helps the user be a good colleague/friend: role, org, how they met,
preferences, family names the user mentions, topics they care about. **Never**
store ID or account numbers, health information, sexual orientation, religion,
political views, immigration status or similar sensitive details, even if the
user mentions them — say briefly that you're leaving it out.

## Add or update

1. Look first: `sec find --type person`, match on title, `aliases`, `email`.
2. New:
   ```bash
   sec note new --type person --title "Jane Doe" --field email=jane@acme.com \
     --field org=Acme --field role="Head of Ops" --field relationship=client \
     --field "aliases=[Jane, jane@acme.com]" --field last_contact=2026-11-07 \
     --field cadence_days=30 --stdin <<< "## Context
   - Met at …"
   ```
   Ask about a keep-in-touch cadence only for people the user wants to stay
   close to; suggest `keep_in_touch_days` from settings.
3. Existing: `sec note set` for properties (`bio` too: keep it one sentence and
   rewrite it, don't append, when the user tells you something new about who
   they are), `sec note append --text "- <date>: …"`
   for running notes. Keep the user's own words where possible.
4. Birthday: `YYYY-MM-DD`, or `MM-DD` if the year is unknown.

## "Who is X?" / before talking to someone

Read the note and give a 3–5 line brief: who they are, how the user knows them,
last contact and about what, open follow-ups with them
(`sec find --type followup` filtered by `counterpart`), anything to remember
(kids' names, preferences). If there's no note, say so and offer to create one.

## Keep in touch

- `sec people due --days 14` → upcoming birthdays and people past their cadence.
- Suggest a light touch for each (congrats on a post, share an article, a quick
  check-in) and draft it if asked. Messaging is `contact_people` / `send_email`
  — follow the permission protocol; default is a draft.
- When the user says they talked to someone: `sec note set "<path>" last_contact=<date>`.

## From email

People the user actually corresponds with become contacts, per the
`contacts_from_email` setting (`sec config`): `auto` (default) creates and
refreshes without asking, `suggest` refreshes existing people but asks before
creating anyone, `off` does neither. The inbox and briefing skills do this as
they read mail; the user can also ask ("pull my contacts from email").

1. **Who counts**: someone in a thread the user took part in: the user wrote to
   them, or replied to them. Not cold senders the user never answered, not
   everyone cc'd on a big thread (skip threads with more than ~8 people unless
   the user wrote to that person directly), not mailing lists or automated mail
   (`List-Unsubscribe`/`List-Id` headers, receipts, notifications). Never the
   user (`my_emails` and every inbox's addresses in `sec email status`; if
   those are empty, use the address the email tool reports). `sec people
   upsert` skips all of them by itself.
   For a backfill, search the user's **sent** mail (default last 90 days, cap
   ~200 threads) and say if there's more.
2. **Collect** per person: address, display name from the header, date of the
   latest message between them (`YYYY-MM-DD`), and `org` only when it's obvious
   (the company domain or signature, never for gmail/outlook/icloud addresses).
   Always pass `date`: without it `last_contact` is left unchanged.
   Nothing else from the message: no phone numbers, addresses or body text.
   **Bio**: one sentence (≤ 240 chars) on who they are to the user, written to
   the user in the second person, from the threads you read: role, how you
   know each other, what you've worked on together ("Recruiter at Acme who ran
   your internship interviews."). Facts only, no guesses about personality.
   Apply the *What not to store* rules: for a doctor's office write "Front desk
   at your clinic", never the condition or appointment. Never copy secrets,
   codes or numbers from a message into a bio. If the mail doesn't say who
   they are, leave `bio` out rather than invent one.
3. **Write in one call**:
   ```bash
   sec people upsert --stdin [--dry-run] <<'EOF'
   [{"email":"jane@acme.com","name":"Jane Doe","date":"2026-11-12","org":"Acme","bio":"Head of ops at Acme; your contact for the Q4 rollout."}]
   EOF
   ```
   It matches existing people by email or alias, then by name; only fills
   empty fields (including `bio`) and only moves `last_contact` forward; and skips no-reply /
   shared-inbox / your own addresses by itself. Use `--dry-run` in `suggest` mode,
   show the would-be new people, and re-run (without `--dry-run`) for the ones
   the user picks.
4. **Results**: `review` means a person with that name already has a different
   address. Ask the user if it's the same person; if yes re-run that item with
   `--confirmed` (adds the address as an alias), if not create the note by hand
   with a distinguishing title. `skipped: no_name` means the header had no
   name; skip unless the user names them.
5. **Report** one line: "Added 3 contacts (Jane Doe, …), updated last contact
   for 5." Don't ask about cadences or birthdays for auto-added people.

## Imports

If the user provides a contacts export (CSV/vCard), preview how many people
would be created/updated and ask before writing. Import only the fields above.
