---
version: 1
slug: "web-app-page-tsx"
primary_target: "web/app/page.tsx"
related_targets: ["web/app/inbox/page.tsx","web/app/contacts/page.tsx","web/app/expenses/page.tsx","web/app/study/page.tsx","web/app/settings/page.tsx"]
---

# Dashboard (all pages; home is the primary target)

Mode: Operate. Local dashboard kept as a pinned tab all day. Dark-first with a real light mode (follows the system by default, user can force either). Four user-switchable palettes. Pages: Today (home), Inbox, Contacts, Expenses, Study (students only), Settings. Read-only except Settings writes and the timelog Start/Finish. Chat launcher bottom-right. Standard controls only (tabs, buttons, tables, inputs).

## Direction contract

THESIS: The day drawn as a dot-matrix sky: a 24-hour dial where events are constellations and now is a pulsing accent dot. Refuses the stat-tile card grid and the diary page.
OWN-WORLD: Warm-dark editorial studio. Ground, two panel tones (gradient top to base), hairline seam, muted, headline, body, one accent; rounded 24px panels with 1px seams, no drop shadows. Heavy grotesque (Archivo 900) headlines with an italic serif word (Instrument Serif), Archivo UI body, tracked mono labels prefixed ✦. Palettes (theme setting): bronze #110e0b/#1a1612/#241e18/#332a21/#8d806f/#d9c4a3/#f1e8d8/ember #e9a177; midnight #070a12/#0c1120/#121a2e/#1f2a44/#7a86a3/#c9d4ee/#eef2fb/aurora #5ee6c3; aubergine #0f0a10/#171019/#211725/#342638/#93809a/#ead8bf/#f7eee4/coral #ff8a6b; deep sea #06100f/#0a1817/#0f2220/#1b3532/#7b9a96/#d6e6df/#eef6f2/citrine #e6d55a. Each has a derived light variant.
STORY: The user sees where they are in the day and what needs them, presses Finish on the current block, then jumps to the owning page or asks Claude.
FIRST VIEWPORT: Top tab bar (wordmark, tabs, N° day · time). Left: day-dial panel (~620px) with the 24h dot dial, events lit, now pulsing; day title bottom-left. Right: Now panel at display size with Start/Finish, then the inbox triage line, held-for-you, one quiet line linking to the ledger, study and people tabs, then the briefing. Chat launcher bottom-right.
FORM: Observatory, my top grounded candidate (IMPECCABLE'S PICK), user-chosen with four switchable palettes. seed:cb32a7433122c4d5
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

Signature interaction: the dial. Hovering or focusing a lit constellation highlights its row; the now-dot pulses; new arrivals drift in as particles settling into place. Motion grammar: very slow star twinkle (ambient), one settle on arrival, everything off under prefers-reduced-motion.

Unresolved: chat streaming; server port.
