# Live two-browser proof scripts — sync fix (staging only)

Deployment under test: **dpl_F9Uyf8Yn79AAxahcm1rsNF3Qbiyg** (30 Nov 2026 ~07:50 UTC)
Staging URL: https://dnd-character-sheet-staging-paulgthomas01-6586.vercel.app/
**Never run these against production.** Production is untouched by this build.

## Setup (read first)

- **Two genuinely separate browsers.** Use e.g. Chrome + Firefox, or two Chrome profiles.
  The same browser/profile shares localStorage *and* the visitor id, so the two
  "browsers" would be one identity and the proofs are meaningless.
- **Poll timing:** 15s idle, 4s while a fight is running. After any action, wait
  at least **20s idle** (or 10s in a fight) before concluding something did not sync.
- **Starting state (verify before each proof):** party = Proof A, Proof B, Corvum;
  combat inactive, no entries; map tokens Proof A (6,6), Proof B (11,5),
  Corvum (4,0), all unclaimed; rolls log empty, hidden false.
  Cross-check any time with curl (read-only):
  `curl -s https://dnd-character-sheet-staging-paulgthomas01-6586.vercel.app/api/party | python3 -m json.tool`
  (same for `/api/combat`, `/api/map`, `/api/rolls`, `/api/versions`).
- **Cleanup after each proof** (steps given at the end of each) so staging returns
  to the starting state. The next proof assumes the starting state.

## Proof 1 — Party wipe regression (R1, the 29 Nov incident)

The 29 Nov bug: a browser that had loaded staging *before* a party change pushed its
old 2-character copy back up and wiped the party. The fix: clients send ops, the
server owns the version, a stale writer gets 409 and rebases.

1. Browser A: open staging. Wait for the roster (Proof A, Proof B, Corvum).
2. Browser B: open staging. Wait for the roster.
3. Browser A: click **+ New character**, name it `Proof Sync`, save it.
   Wait 20s. Browser B: reload — `Proof Sync` is now in the roster.
4. Browser B: open `Proof Sync`, change its HP (any edit), save.
   Wait 20s.
5. Browser A: reload.
   **PASS if:** the roster in both browsers shows Proof A, Proof B, Corvum,
   `Proof Sync` — four characters, nothing lost. (The old code would have let
   B's stale copy wipe A's character.)
6. Cleanup: in either browser, delete `Proof Sync` (character sheet → delete).
   Wait 20s, reload both: roster back to three.

## Proof 2 — Mover must not clobber a claim (R2)

1. Browser A: open staging, open the **Map** tab, click Proof A's token, claim it
   (click the token, then claim — the token shows as yours).
2. Browser B: open staging, open the **Map** tab. Wait 20s — B sees Proof A's
   token as claimed by someone else.
3. Browser B: drag **Proof B's** token one square (not Proof A's).
   Wait 20s.
4. Browser A: reload the map.
   **PASS if:** Proof A's token is still claimed by A, and Proof B's token is in
   its new square in both browsers. (The old code: B's whole-map POST could wipe
   A's claim.)
5. Cleanup: B drags Proof B's token back to (11,5). A releases Proof A's claim
   (map → token → release / Unclaim). Wait 20s, reload both.

## Proof 3 — Two legitimate combat writers (R5)

1. Browser A (the DM): Party Roster → **⚔ DM Combat** → **⚔ Start combat**.
   Wait 20s.
2. Browser B: reload. The combat banner prompts each player to roll initiative.
   B rolls initiative for **Proof B** (open Proof B's sheet, roll initiative from
   the banner/prompt).
3. Browser A: rolls initiative for **Proof A** the same way.
   Wait 20s (4s poll while a fight runs — 10s is enough).
4. Both browsers: open **⚔ DM Combat** (A) / the combat tracker (B).
   **PASS if:** both entries are present with the right initiatives, turn order
   formed, and neither roll wiped the other. (The old code: the second writer's
   whole-doc POST could wipe the first entry.)
5. Cleanup: A clicks **End combat** in the DM Combat view. Wait 10s, reload both:
   combat inactive, no entries.

## Proof 4 — Shared dice log (new feature)

1. Browser A: open Proof A's sheet, make any roll (e.g. a Strength check).
   The toast shows the breakdown, e.g. "d20 12 + 2 Str = 14".
2. Browser B: reload the Party Roster, wait 20s.
   **PASS if:** the **Shared dice log** panel at the bottom of the roster shows
   A's roll (character name, label, total, breakdown).
3. Browser A (DM): Party Roster → **⚔ DM Combat**. In the shared-log section
   there, toggle **Hide shared log** (the label says hiding is a toggle on this
   browser, not a login — that honesty is deliberate).
   Wait 20s. Browser B: reload the roster.
   **PASS if:** B's roster panel now says the log is hidden by the DM.
4. Cleanup: A toggles it back to shown. Wait 20s, reload B: log visible again.

## Proof 5 — Version-check polling (Paul's idea)

No DevTools needed — the cloud browser cannot open it. Observe the
**Sync status** readout instead: open the **More ▾** menu and find
"Sync status (this browser session only)". It shows versions checks,
document fetches per store (party / combat / map / rolls), the last
save time, and the save state. Counts are this-session only.

1. Browser A: open staging, open the More ▾ menu, note the numbers
   (e.g. "Versions checks: 3 · Document fetches — party 1 · combat 1 ·
   map 1 · rolls 1"). Leave the menu open or re-open it to re-read.
2. Leave the tab idle for 60s, doing nothing.
   **PASS if:** Versions checks has risen by about 4 (one per ~15s
   idle tick) and **none** of the four document-fetch counts has
   moved. (Opening the map counts as a map fetch; stay on the roster.)
3. Browser B: drag a map token one square (or roll a die).
   **PASS if:** within ~15s, A's readout shows **only** the changed
   store's fetch count risen by 1 (e.g. map 1 → 2 after a token move,
   rolls 1 → 2 after a roll) — the other three unchanged — and the
   Versions checks kept ticking.
4. Cleanup: move the token back (Proof A 6,6 / Proof B 11,5).

Note: the mechanism (one versions read per tick, fetch only moved
documents) is also proven in the independent suite with exact
counters (case `sync-version-poll`); this proof is the live-browser
observation of the same thing.

## Proof 6 — Offline, then online (R6)

1. Browser A: DevTools → Network → tick **Offline**.
2. Browser A: open Proof A's sheet, change HP by 1, save.
   **PASS if:** the sheet shows a visible "Not saved to cloud — retrying" state
   (not a silent success, not a silent local-only settle).
3. Browser A: untick **Offline**. Wait 30s.
4. Browser B: reload.
   **PASS if:** B shows the new HP. The retry happened automatically, with
   back-off, and the change was not lost.
5. Cleanup: set the HP back to its starting value, wait 20s.

## Proof 7 — Losing a claim shows Re-claim (identity)

1. Browser A: open the map, claim Proof A's token.
2. Browser B: open the map, take over Proof A's token (DM takeover / force claim).
   Wait 20s.
3. Browser A: reload the map (or wait for a poll).
   **PASS if:** A sees a banner saying Proof A's token is "now played on another
   browser" with a **Re-claim** button — not a silent refusal the next time A
   tries to drag it. (The banner was already seen live by browser B during
   Proof 2 of the 29 Nov round; this run checks it from A's side too.)
4. Cleanup: A clicks **Re-claim** (or B releases the claim). Wait 20s, reload both.
   The map's identity panel must agree with the server: after the release it
   says "You are playing Proof A on this browser" again, with no banner.
