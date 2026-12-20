# Email

Email normally comes from Claude's own connectors (Gmail, Outlook and the like) or an MCP server
you add with `claude mcp add`. This page covers the optional extras: sending and receiving
through [Resend](https://resend.com) on your own domain, covering several inboxes with one
secretary, and locking email to drafts. The permission model is in
[safety.md](../skills/secretary/references/safety.md) and every setting is in
[settings.md](../skills/secretary/references/settings.md#email-backends).

## Draft-only email

Set `email_mode: draft_only` to lock email to drafts: nothing can
send email, whatever `permission_send_email` says. `sec email send` refuses (exit 3), the
Resend client refuses, the guard denies every send tool in every session (scheduled briefs
and the dashboard chat included), and drafts keep working (the email tool's
drafts, or `sec email draft`). Only you can lift it: in Settings.md, on the dashboard's Settings
page, or with `sec init --set email_mode=normal` in your own terminal. Claude can't: `sec init` refuses
to unlock (or switch to another vault) without a terminal, and the guard denies it in every session.
While unlocked, a `sec init` that turns a `permission_*` up asks you first.

## Drafts from the chat and voice

Ask the dashboard chat (typed or spoken) to write or answer an email and it saves a draft, never
a send: with your email connector's create-draft tool when the session has one (in the thread for
a reply), otherwise as a draft note in `Inbox/Drafts` through `sec email draft`. It tells you who
the draft is to and the gist, and the chat shows **Draft saved, not sent**. You can write one
yourself from the terminal too:

```sh
sec email draft --to ana@example.com --subject "Re: Thursday" --stdin <<< "Thursday works for me."
```

## Email through Resend (optional)

Instead of a connector, the secretary can send and receive mail through
[Resend](https://resend.com) on your own domain (`email_backend: resend`):

1. In Resend, verify your domain. For receiving, also turn on inbound for it
   (Resend shows the MX record to add). Create a full-access API key.
2. Run `/secretary:setup` (or `npx claude-secretary config`) and pick `resend`,
   or set it directly:
   ```sh
   sec init --non-interactive --set email_backend=resend --set "resend_from=You <you@your-domain.com>"
   pbpaste | sec email key set      # or export RESEND_API_KEY=re_...
   ```
   The key is stored only in `~/.claude-secretary.json` (mode 600) on that
   computer, never in your vault, and is only ever shown redacted. `RESEND_API_KEY`
   overrides it.
3. `sec email list` / `sec email read <id>` read what Resend received;
   `sec email send` sends, gated by `permission_send_email` (off by default) and
   logged in `Secretary/Log.md`. `sec check` reports whether a key is set.

## Several inboxes (optional)

One secretary can cover several inboxes from different providers, e.g. Gmail
through the connector plus a work domain through Resend, or two connector
accounts. Name them and give each a provider (setup asks, or set them directly):

```sh
sec init --non-interactive --set "email_inboxes=personal, work" \
  --set inbox_personal_provider=connector --set inbox_personal_addresses=you@gmail.com \
  --set inbox_work_provider=resend --set "inbox_work_from=You <you@your-domain.com>" \
  --set inbox_work_addresses=you@your-domain.com --set email_default_inbox=work
pbpaste | sec email key set --inbox work   # only if it has its own key; else the shared one is used
```

Triage and briefings cover every inbox and say which ones they couldn't reach;
each triaged thread, draft and follow-up is tagged with its inbox (also on the
dashboard's Inbox page). Replies go out from the inbox the email came to.
`sec email list` merges all API inboxes (`--inbox <name>` for one);
`sec email send --inbox <name>` picks the sender. `permission_send_email` and the
guard apply to every inbox the same way. Every inbox address counts as yours, so
you never become your own contact. The dashboard's Settings page can add, edit
and remove inboxes; API keys are never shown or set there. Without
`email_inboxes`, the single `email_backend` keeps working as before.

### Threads you already answered

With a Resend inbox, triage and briefings skip threads you've already replied to. `sec email sent`
reads the inbox's sent mail (it needs a full-access key), and `sec email threads` marks each
received thread `replied` or `needs_reply`, and `reopened` when the other person wrote again after
your reply. Your reply counts whether you sent it from Resend, another mail client, the secretary
itself (from `Log.md`), or as a BCC or forwarded copy to your own address. A reply that asked a
question files the thread under Waiting rather than done.
