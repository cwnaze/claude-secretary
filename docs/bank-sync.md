# Bank sync through Plaid


Card and bank transactions can become expense notes on their own, through
[Plaid](https://plaid.com) with your own Plaid account (Sandbox is free for trying it;
real banks need Plaid's Production approval):

1. At dashboard.plaid.com → Developers → Keys, copy the client_id and the secret for
   the environment you'll use. Store them on this computer:
   ```sh
   printf '%s %s' "<client_id>" "<secret>" | sec plaid key set --env sandbox   # or production
   ```
   They go only in `~/.claude-secretary.json` (mode 600), never your vault, and are
   only ever shown redacted. `PLAID_CLIENT_ID` / `PLAID_SECRET` / `PLAID_ENV` override them.
2. `sec plaid link` prints a one-time `http://127.0.0.1:…` link. Open it in your browser
   and sign in to your bank in Plaid's window (Sandbox: user_good / pass_good). The
   bank's access token is kept in `~/.claude-secretary.plaid.json` (mode 600).
3. `sec plaid sync` (or just a briefing, see `plaid_sync_on_briefing`) imports new
   transactions as `source: plaid` expense notes: merchant, amount, date, category
   (mapped to your budget categories with `plaid_category_map`) and
   `<bank> •••• <last 4>`, never a full account or card number. Re-running is safe:
   pending charges that post and changed amounts update the same note, and a
   transaction the bank drops is marked `status: removed`, never deleted. Transfers
   and card payments are skipped. `sec plaid unlink "<bank>"` revokes access.

