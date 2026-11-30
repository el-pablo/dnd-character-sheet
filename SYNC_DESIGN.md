# D&D Character Sheet — State-Sync Design Review

**Status:** Review only. No code was written, nothing was deployed, no live store was written to.
**Date:** 29 Nov 2026. **Reviewer:** systems review (subagent). **Scope:** `~/workspace/dnd-vercel/`
**Live state at review time (read-only GETs, 29 Nov ~14:52 UTC):** production party = 6 characters
(`updatedAt` 14:27:12Z); production combat = **ended** — `rev 46`, inactive, no entries,
`updatedAt` 2026-11-29T14:23:29Z (it was a live encounter, rev 45, Pam initiative 20, until 27 Nov
18:46Z — see §9); staging party = 2 characters (Proof A, Proof B — the 29 Nov wipe is still in
effect); staging map = rev 16 (Proof A moved to (6,6), Proof B to (11,5) by Paul while testing).

## 0. Verdict

**Yes, the sync is broken — systematically, not incidentally — and yes, a systematic review
was needed.** The three incidents (27 Nov combat self-disabling, 28 Nov map claim-clobber,
29 Nov staging party wipe) are one root-cause class, and the review proves it from the code
and from local reproductions:

> **The client POSTs its entire local copy of a shared document, and the server stores
> whatever arrives, with no version check, no merge, and no read-before-write. The only
> ordering is arrival time. Any writer holding a copy that predates another writer's change
> silently destroys that change.**

The 27 Nov combat dirty-flag fix is real and it holds (regression R0 below), but it is a
**point fix**: it stops a browser that never mutated anything in this session from pushing a
stale copy. It does nothing for the case that actually bit twice since — two browsers that
*both* legitimately mutated something, where the second writer's POST destroys the first
writer's change because the payload is the whole document.

Nothing in this review requires a new backend, a new database, or a rewrite of the sheet.
The recommended fix (§7) is: **server-owned revisions + 409-on-stale-base, server-side
merge by entity id (per-field for token position vs. owner), tombstones for deletes,
generalised client dirty flags, and an init gate that forbids pushing before the first
successful read.** That is a bounded change to `lib/blob-store.js`, the four API routes, and
the three client sync modules. Ably push (§6f) then cuts the polling burn that caused the
28 Nov outage; it is a cost/latency fix, not a correctness fix, and must not be mistaken
for one.

Evidence: `/tmp/sync-repro.js` (local-disk code, fake cloud modelling the real server as
blind PUTs). Scenarios R0–R7, §3. In that script R2/R5 are written as *invariant*
assertions, so their `FAIL` lines are the bug reproducing, not the script failing.

---

## 1. Inventory — every shared state

All shared state is a single JSON document per store in one private Vercel Blob store,
read/written through `lib/blob-store.js` (`readJsonBlob` / `putJson`, `useCache: false` on
reads, 10 s client fetch timeouts). There is **no authentication beyond Vercel's OIDC
token and no per-user identity** — anyone with the link can read and write everything
(CORS `*`). That is the product's design (a shared link, no logins), not a sync bug, but
it means the server cannot trust *who* wrote something, only *what* arrived and *when*.

### 1.1 party.json — `api/party.js` (58 lines)

| | |
|---|---|
| **Schema** | `{ characters: [...], ruleset, updatedAt }`. No `rev`. `updatedAt` is stamped by the server at POST time and is the only ordering signal. |
| **Who writes** | Every browser. Trigger: **every `save()`** — the sheet's own `save()` is wrapped (`js/cloud.js:74`) so any edit queues a cloud save, debounced 800 ms (`queueCloudSave`, `js/cloud.js:69`). There are ~44 `save()` call sites (`js/bindings.js` 36, `js/combat.js` 7, `js/map-render.js` 1 — including `openMap()` and `openDM()`, which save even when the user changed nothing). A dice roll logs to the character and calls `save()`. |
| **Who reads** | Every browser at load (`DND_CLOUD.init`), and `partyPollTick` — **only while a fight is running** (`js/cloud.js:291`), and skipped while a save is pending or in flight. Outside a fight a browser never re-reads the party. |
| **Versioning** | None. No rev, no dirty flag, no base version, no read-before-write. `lastServerUpdatedAt` is kept client-side and used only to skip no-op poll applies. |
| **Server validates** | Body is JSON, `characters` is an array, 1 MB cap. Nothing else. The POST is stored verbatim. |
| **Local fallback** | `localStorage["dnd-standalone-party-v1"]`, written synchronously by the unwrapped `save()` on every edit. |

### 1.2 combat.json — `api/combat.js` (106 lines)

| | |
|---|---|
| **Schema** | `{ active, started, round, current, entries[], fightMode, rev, updatedAt }`. Entries: `{ id, charId, name, initiative, roll, dexMod, initBonus, manual, ac, hp? }` (HP only on foe/manual entries; character HP lives in the party). Max 50 entries, 256 KB cap. |
| **Who writes** | Every browser. Trigger: every `saveCombat()` (Start/End combat, Next turn, End my turn, initiative rolls, Re-roll, foe add/damage/heal, jump-to-turn), wrapped to bump `combat.rev`, set `combatDirty`, and queue a debounced (800 ms) POST (`js/cloud.js:427`). |
| **Who reads** | Every browser: load-time `combatInit`, then a poller — 4 s while a fight runs, 15 s idle — plus an immediate poll on tab focus / visibility change. |
| **Versioning** | **Client-side `rev`, per browser, persisted in localStorage.** A rev is only ordered within one browser's lineage. The server stores the client's rev verbatim and never checks it. Guard: session-local `combatDirty` (`js/cloud.js:125`) — only a mutation made *in this session* justifies pushing over a lower server rev; otherwise the server wins. Plus `combatInitDone`, a load-time gate: no remote state is applied until the init fetch reconciles, and local mutations made during the fetch win (`js/cloud.js:342`). |
| **Server validates** | Shape only: entries sanitised to the tracker's fields, numbers clamped, max 50. No rev check, no merge. |
| **Local fallback** | `localStorage["dnd-combat-tracker-v1"]` + `["dnd-fight-mode-v1"]`. |

### 1.3 map.json — `api/map.js` (278 lines)

| | |
|---|---|
| **Schema** | `{ version, rev, updatedAt, name, map: { image, grid }, tokens[], deletedTokens[], ruler: null, dm, fog, combat, templates, pings }`. Tokens: `{ id, kind, charId, foeId, name, x, y, size, color, initials, ownerVisitorId, movedBy, hp, ac, conditions, visible }`. Max 50 tokens, 256 KB cap. Reserved slots (fog/templates/pings) are strictly shape-validated. |
| **Who writes** | Every browser. Trigger: every `mapMutate()` (`js/map-sync.js:168`) — token drop, claim/release, grid change, image change, DM toggle, map rename, token delete — debounced 800 ms POST. Plus `openMap()` (`js/map-render.js:93`): calls `save()` (party POST) and then `syncTokensWithParty(map, state.characters)` → `mapMutate()` if any token is missing. |
| **Who reads** | Every browser: load-time `mapInit`, then a poller — 4 s while the Maps view is open, 15 s idle — plus focus/visibility polls. Remote applies are deferred while dragging/panning/calibrating (`mapPendingRemote`) and while typing. |
| **Versioning** | Client-side `rev` (same discipline as combat) + session-local `mapDirty` (`js/map-sync.js:57`) + `mapInitDone` gate. Same limits as combat: the flag distinguishes "mutated this session" from "stale copy", nothing finer. |
| **Server validates** | Thorough shape sanitising (coordinates clamped to image bounds, sizes 1–4, reserved slots strictly shaped, ruler always dropped). No rev check, no merge. |
| **Local fallback** | `localStorage["dnd-map-v1"]`; identity in `["dnd-map-identity-v1"]`, DM toggle in `["dnd-map-dm-v1"]`, pan/zoom in `["dnd-map-view-v1"]` (never synced). |

### 1.4 visits.json — `api/visits.js` (100 lines)

| | |
|---|---|
| **Schema** | `{ visitors: [{ id, firstSeen, lastSeen }], updatedAt }`, capped at 500 (oldest `firstSeen` dropped first). IDs are random per browser, truncated to 8 chars on read. |
| **Who writes** | Every browser, at most once per day per browser (fire-and-forget POST; all failures swallowed). |
| **Who reads** | Every browser on load + a count refresh throttled to once a minute. |
| **Versioning** | None. **This is the only route that reads before writing** — but as a non-atomic read-modify-write: two concurrent POSTs can both read the same list and the second overwrites the first's entry (F11, negligible: count-only, self-heals). |
| **Server validates** | Visitor-id regex, 64 KB cap. |

### 1.5 map-image blobs — `api/map-image.js` (108 lines)

Upload/delete only, not shared state. Images are stored as **public** blobs under
`maps/<random>.ext` while the store itself is private — that mismatch is breaker finding
B3 (upload returns 503 `blob_not_configured` on a private store) and is a config/code
defect, not a sync defect. It is listed here because any sync redesign that touches the
map must decide public-vs-private once (see §8.3). Deletes are idempotent.

### 1.6 rolls.json — PLANNED, not built

Shared dice log (everyone's rolls, DM hide flag). A feature build for it is on hold pending
this review; `/api/rolls.js` does not exist and the route 404s on staging. See §9.

### 1.7 What the client sends, per write (the shape that matters)

Every write on every store is a **whole-document PUT**: the client's entire local copy,
serialised. The client never sends a delta, an operation, or the version it based its
edit on. The server never reads the current document before writing (except visits).
That single sentence is the whole of the failure catalogue in §3.

## 2. How sync works today (the three guards, and what they actually guard)

The codebase already contains three hard-won guards. Each is real, each is tested, and
each is narrower than it looks.

1. **Dirty flags** (`combatDirty`, `mapDirty`; party has none). Set only by the wrapped
   mutation functions in the current session; cleared on a successful push and when server
   state is applied. They answer one question — *"did this browser change this document
   in this session?"* — and the reconcile logic treats "no" as "adopt the server". They
   do **not** answer *"did this browser's change overlap another browser's change?"* A
   browser that is dirty is allowed to push its whole document, including every field it
   did not touch and has not re-read.
2. **Init gates** (`combatInitDone`, `mapInitDone`). No remote state is applied until the
   load-time fetch reconciles, and local mutations made *during* the fetch are treated as
   newer than the fetched snapshot (`localChanged` → push local, with rev raised to
   `max(local, server)`). This fixes the late-init race for the *reader*. But the same
   branch is the init-race *writer* (F5): a mutation made during the fetch is pushed
   wholesale, even when the mutation was computed from an empty local document
   (`openMap` creating tokens before the GET returns).
3. **Fetch timeouts** (10 s, `Promise.race`). A stalled request cannot wedge the `syncing`
   / `combatSaving` / `mapSaving` flags forever. The late response is ignored; a retried
   POST carries the same state. This fixed the 27 Nov hung-request sync death. It does not
   order requests: a slow POST that lands after a newer one still wins (F3).

**Party has none of the three guards in any form.** No dirty flag, no init gate beyond
"server wins if non-empty", no read-before-write, no rev. It is the least protected store
and the one holding the irreplaceable data (the six characters). That ordering — party
last to be guarded — is an accident of history (party sync predates combat/map sync), and
§8 fixes it first for exactly that reason.

---

## 3. Failure-mode catalogue

Each entry: mechanism (with code refs), stores affected, severity, and evidence. "Local
repro" means `/tmp/sync-repro.js` against the current local tree with a fake cloud that
models the server as blind PUTs. "Breaker" means the 28 Nov round-2 breaker report
(live staging). "Incident" means it happened to real state.

### F1 — Stale whole-party push on any edit (the 29 Nov wipe). CRITICAL — party.

**Mechanism.** `save()` is wrapped so every edit queues a whole-party POST
(`js/cloud.js:41,69`). The party is **never re-read outside a fight**
(`partyPollTick`, `js/cloud.js:291`, returns early unless `combat.active || fightMode`).
So: browser A loads the party (2 characters), the server later gains 6 more (import),
A clicks anything that calls `save()` — a roll, a field edit, opening the map
(`openMap` calls `save()` unconditionally, `js/map-render.js:97`), opening the DM view —
and the debounced POST writes A's stale 2-character copy over the server's 8. There is
no rev, no dirty flag, no comparison, nothing that could stop it.
**Evidence.** Incident, 29 Nov 14:28:13Z (staging party 8 → 2, verified by GET before and
after). Local repro R1: identical sequence, server back to 2 characters.
**Blast radius.** Production party is the same code path. The six real characters have
survived so far only because no stale browser has edited since an import.

### F2 — Legitimate-writer clobber, map (the B1 mover vector). CRITICAL — map.

**Mechanism.** A claims Proof A; B claims Proof B (server holds both). A drags Proof A
without polling since B's claim. A's `mapMutate()` is a genuine this-session mutation, so
the dirty flag authorises the push — and the push is the *whole* map, including B's token
with `ownerVisitorId: null` from A's pre-claim copy. The server stores it. B's claim is
gone; B is never told.
**Evidence.** Breaker B1(a), live. Local repro R2: after A's move the server holds
PA (5,5) and PB owner `null` — the invariant "a move must not disturb another token's
owner" fails.
**Note.** This is the failure the dirty flag cannot fix, by construction: both writers
are dirty. Any design whose unit of write is the whole document has this failure.

### F3 — In-flight POST overtaken (no server ordering). MAJOR — map, combat, party.

**Mechanism.** A starts a slow POST (in flight). B writes and its POST lands first. A's
POST lands after and overwrites B's change. The server has no sequence number, no
`baseRev`, no timestamp comparison — arrival order is the only order, and arrival order
is network weather.
**Evidence.** Breaker B1(c), live, proven twice with instrumentation. Local repro R2b
(1500 ms delayed POST): B's claim is on the server, then A's slow POST lands and wipes it.

### F4 — Debounce-window loss: a poll adopts the server, the pending save posts the adopted state. MAJOR — map, combat, party.

**Mechanism.** A mutation is made; its POST is queued for 800 ms. Inside that window a
poll returns a newer server rev. `applyMapState` / `applyCombatState` adopt the server
wholesale and clear the dirty flag — discarding the unpushed local mutation. The queued
save timer is **not cancelled** (`mapSaveNow`/`combatSaveNow`/`serverSave` check only
their `*Saving` flags), so it fires anyway and POSTs the adopted state. Net effect: the
user's action is silently undone everywhere, with a success status. For the map this is
exactly the claim-loss vector (B1b); for combat it drops an initiative roll or turn
advance; for the party it drops a character edit (the poll that does it is
`partyPollTick`, which also calls `origSave()` with the server's characters, so the edit
is gone from localStorage too).
**Evidence.** Breaker B1(b), live. Local repro R3: claim made, poll lands, pending save
fires, server PB owner `null`.

### F5 — Init-race: mutating before the first GET finishes. MAJOR — map (same shape in combat).

**Mechanism.** `openMap()` runs `syncTokensWithParty(map, state.characters)` against the
*local* map — which, before the init GET resolves, is the empty localStorage copy — and
calls `mapMutate()` for the tokens it creates. `mapInit`'s `localChanged` branch then
treats that in-session mutation as newer than the fetched snapshot and pushes the local
map wholesale: fresh token ids, all owners `null`, live claims wiped. The guard that was
added to protect fresh local work is the same code path that authorises the clobber;
it cannot tell "I created tokens because the server has none" from "I created tokens
because I haven't seen the server yet".
**Evidence.** Breaker B1(d), live. Local repro R4 (800 ms delayed GET, `openMap`'s exact
mutation path during the fetch): server tokens replaced, owners gone. The combat
equivalent exists in `combatInit`'s `localChanged` branch (`js/cloud.js:342`): starting
combat during the init fetch pushes the fresh local combat over the fetched one.

### F6 — Two legitimate writers, combat (the dirty flag is not a merge). CRITICAL — combat.

**Mechanism.** B rolls initiative for Bryn (genuine mutation, pushes, server rev 46).
A, without polling since, adds a foe (genuine mutation, pushes its whole combat). B's
entry is gone. Both writers did everything right; the design still loses one of them.
**Evidence.** Local repro R5: server entries after both pushes are `[Pam Phlet, Goblin]` —
Bryn is gone. The 27 Nov combat fix (R0, still passing) only covers a writer that never
mutated; it is silent on this case. Same class as F2, in the store the dirty flag was
built for — which is the clearest proof the flag generalises poorly.

### F7 — Empty-server resurrect / transient-read hazard. MAJOR — party.

**Mechanism.** `DND_CLOUD.init`: if the server returns zero characters and this browser
has characters, it pushes the local party up. That is the correct first-run behaviour —
and it is indistinguishable from a transient failed read. `api/party.js` returns
`{characters: [], updatedAt: null}` whenever `readJsonBlob` returns null, which happens
on a Blob 404 as well as on a genuinely empty store. A transient 404 during load makes
a browser "resurrect" its local copy over the real server party. Combat and map have the
same "no shared X yet" branch, but theirs is gated on the dirty flag, so a stale
non-dirty copy cannot resurrect; the party's is not gated at all.
**Evidence.** Code inspection (`js/cloud.js` init, `api/party.js` GET, `lib/blob-store.js`
`readJsonBlob` returning null on 404). Not reproduced live (it needs a transient read
failure); the hazard is structural.

### F8 — Failed or dropped saves are never retried; a fight-time poll can discard the edit. MEDIUM — party (minor in combat/map).

**Mechanism.** Three sub-cases, all inspection-verified: (i) `serverSave` returns early
while `syncing` is true and does **not** reschedule — if a second edit's timer fires
during a slow (>800 ms) POST, that edit is never pushed and nothing says so;
`combatSaveNow`/`mapSaveNow` have the identical early return on their `*Saving` flags.
(ii) A failed POST (catch → "Offline — saved in this browser only") is never retried;
the edit sits in localStorage only. (iii) While a fight runs, `partyPollTick` adopts
the server party when its `updatedAt` differs — including over a local edit whose push
failed — and `origSave()` overwrites localStorage with the server copy, so the edit is
gone from the only place it still existed. `partyPollTick` does skip when a save is
pending or in flight (`syncTimer`/`syncing` checks), so the window is narrow, but it is
real and silent. Combat/map are partly rescued by their pollers (a dirty flag survives
and the next reconcile re-pushes); the party has no such rescue.
**Evidence.** Code inspection. No user-visible error exists for any of these paths.

### F9 — Tab closed mid-write: the debounce window is a silent loss window. MINOR — all stores.

**Mechanism.** Every save is debounced 800 ms and there is no `beforeunload` flush, no
outbox, no retry queue. Close the tab within 800 ms of an edit and the cloud never
learns about it; the edit survives only in that browser's localStorage, and the next
browser to load adopts the server copy. Bounded (one edit batch) and self-healing (the
edit is still on the original browser), but silent.
**Evidence.** Local repro R7: 100 ms after an edit the server still holds the old state;
the same edit reaches the server if the tab stays open.

### F10 — Identity never reconciles with the server (B5). MEDIUM — map.

**Mechanism.** "You are playing X" is rendered from `localStorage["dnd-map-identity-v1"]`,
which no poll ever re-derives from the server. After a claim is lost (F2/F3/F4) or taken
over, the card keeps saying the player owns the character while the server and the
token both say otherwise; the player's drags are then refused with no explanation.
**Evidence.** Breaker B5, live. Local repro R3b: after the claim is lost, B's identity
still reads `{charId: "c-pb"}` while the server owner is `null`.

### F11 — Visits read-modify-write race. NEGLIGIBLE — visits.

**Mechanism.** `api/visits.js` reads the list, appends/updates one entry, writes it back
— non-atomically. Two concurrent POSTs can both read the same list; the second
overwrites the first's entry. A visitor is lost from the count until their next daily
report.
**Evidence.** Code inspection. Acceptable: count-only, self-healing, no user data at stake.

### F12 — Client-supplied `rev` is trusted verbatim. STRUCTURAL — combat, map.

**Mechanism.** The server stores `body.rev` as sent. A rev is per-browser and
meaningless across browsers, yet the client treats a higher server rev as "newer" and a
lower one as "older". The dirty flag papers over the worst case (stale high rev), but
every reconcile decision still reasons about a number that was never a global order.
This is the axiom the other failures rest on; §7 removes it by making the server the
only author of revisions.

## 4. Invariants the design must uphold

Stated plainly, in priority order. A design that cannot meet I1–I3 is not a fix, however
much code it changes.

- **I1 — No writer destroys what it did not touch.** A client must never delete or
  overwrite an entity (character, combat entry, token, claim) it did not itself change.
  Whole-document PUTs violate this by construction; any replacement must merge.
- **I2 — A claim must survive another browser's move.** Claiming a token and moving a
  (different, or the same) token are independent operations and must compose. More
  generally: concurrent edits to different fields of the same entity must both survive.
- **I3 — Fight mode must not flip off from a stale reader.** No browser that has not
  mutated combat in this session may push combat state, and no stale copy may ever be
  treated as newer than the live encounter. (The current dirty flag meets this one;
  the replacement must keep meeting it.)
- **I4 — A late joiner must see current state.** A browser opening the link, at any
  time, converges on the server's current state — including state written while its
  first fetch was in flight — without first destroying it (F5).
- **I5 — A failed save must be visible and retried, not silent.** If a mutation has not
  reached the server, the UI must say so, and the client must keep trying until it does
  or the user is told. Silent loss (F4/F8/F9) is a bug, not a trade-off.
- **I6 — Genuine offline work must still push.** A browser that creates or edits state
  while offline and then comes online must get its work onto the server (R6 control).
  Any guard that blocks stale pushes must not block this.
- **I7 — The sync must stay far under the ops budget with several browsers open.**
  The 28 Nov outage was a sync-design failure as much as a quota failure: the burn is
  proportional to wall-clock time times browsers, not to activity (§5).

---

## 5. Burn quantification — why polling is the outage mechanism

Vercel Blob metering (Vercel usage-and-pricing docs, Sep 2026; the team's own billing
email is consistent with this): **Simple operations** = a blob accessed by its URL on a
cache miss, or a `head()` call. **Advanced operations** = `put()`, `copy()`, `list()`.
The SDK `get()` inside a serverless function is a Simple operation ("a get is a single
simple op", Vercel community answer), and `put()` is an Advanced operation. The sheet
reads with `useCache: false` (`lib/blob-store.js`), which forces a cache miss on every
read — every poll tick is billable. (One third-party guide inverts the two definitions;
the Vercel docs and the outage email agree on the version above, and the email is the
ground truth for what ran out: "Simple Requests (10,000 Operations)".)

Hobby included (verified on the pricing page): Simple 10,000/month, Advanced 2,000/month,
1 GB storage, 10 GB transfer. Pro included (per third-party price guides, June 2025 —
**verify on the pricing page before budgeting**): Simple 100,000/month, Advanced
1,000,000/month, $20/month seat with $20 usage credit, overage $0.005/1,000 Simple,
$0.004/10,000 Advanced. Function invocations: 1M/month included on both plans.
Per-minute rate limits (Hobby 1,200 Simple / 900 Advanced; Pro 7,200 / 4,500) are not
binding at this scale.

### 5.1 Current burn, per browser tab (Simple operations = poll GETs)

| Tab state | GETs/tick | Interval | Simple/hour | Simple/day |
|---|---|---|---|---|
| Idle, no fight, map closed (combat poll only) | 1 (`/api/combat`) | 15 s | 240 | 5,760 |
| Idle, map view closed but map poller running | +1 (`/api/map`) | 15 s | 480 | 11,520 |
| In a fight, map open | 3 (combat + party + map) | 4 s | 2,700 | 64,800 |
| In a fight, map closed | 2 (combat + party) | 4 s | 1,800 | 43,200 |

Plus: visits GET on load + ≤1/min refresh; focus/visibility polls (one extra tick per
tab switch); every mutation POST = 1 Advanced operation (PUT) + the function's invocation.

**The outage, in one line:** a single always-open idle tab burns 11,520 Simple
operations a day against a 10,000/month quota — the monthly allowance is exhausted in
~21 hours by one tab doing nothing. During 27–28 Nov several browsers (Paul, the live
proofs, the breaker, the fix agents) polled around the clock plus test traffic, and both
stores were suspended. Storage was never the problem: production holds ~110 KB against a
1 GB limit.

### 5.2 Current burn, per session (6 browsers, 4-hour fight)

6 tabs × 2,700 Simple/hour × 4 h = **64,800 Simple operations in one session** — 6.5×
the entire Hobby monthly allowance, and **~65% of Pro's 100,000/month** if that figure
is right. Function invocations for the same session: 64,800 (not binding against 1M).
Advanced (PUTs): a few hundred per session at most (one per debounced mutation) —
against Hobby's 2,000/month that is also tight over a month of play, against Pro's
1M it is noise. The binding meter is, and remains, Simple operations from polling.

### 5.3 Burn under each candidate (§6)

| Candidate | Idle tab (Simple/hour) | 6-browser 4h fight session | Notes |
|---|---|---|---|
| Today | 480 | 64,800 | Wall-clock × browsers |
| (a)+(b)+(d) (recommended, poll unchanged) | 480 | 64,800 | Correctness only; burn unchanged — must be paired with (f) |
| (f) Ably push + 60 s safety-net poll | ~60 (safety net only) + 0 while idle | ~1,200 GETs + 200 PUTs + ~200 Ably messages | Burn becomes proportional to activity, not time |
| (c) Ops log (with (f)) | ~60 | ~1,200 GETs + ~200 small POSTs + ~200 messages | Same as (f); payloads smaller |
| (e) Single-writer lease | ~480 (readers still poll) | 64,800 | No burn benefit; rejected on UX grounds anyway |

Money is not the emergency on Pro (overage at $0.005/1,000 Simple is ~$0.32 per extra
session); the emergency is that the design treats a free-tier-shaped quota as if it
were infinite. Any fix that leaves 4 s polling in place will re-create the outage
shape the next time the team is on a metered plan — or the next time six browsers sit
open for a weekend.

---

## 6. Candidate architectures

### (a) Server-side rev check with 409 + client refresh-and-retry

The server owns a monotonic `serverRev` per document, stamped at write time. The client
sends the `baseRev` it last read. If `baseRev != serverRev`, the server answers 409 with
the current document; the client re-applies its mutation onto the fresh copy and retries
(bounded, e.g. 3 attempts, then surfaces the conflict). A client that has never
successfully read the server in this session may not write at all (this kills F7).

- *Meets:* I3 (stale readers can never push), F3 (ordering is enforced), F5 (a push
  based on a pre-fetch snapshot 409s), F7 (no read, no write). *Partly meets* I1/I2:
  the 409 prevents the overwrite, but the retry is only safe if the client can re-apply
  *just its change* onto the fresh document — which requires the client to know what it
  changed (see (d) + a local diff) or the server to merge (see (b)). Without one of
  those, the retry degenerates to "adopt the server and drop my edit" or "push mine and
  lose theirs", i.e. F4/F2 with a 409 in the middle.
- *Costs:* one extra read per conflict (rare); retry logic per store; contention causes
  retry churn if many browsers write at once (bounded by the retry cap + jitter).
- *Ops:* no change to the steady-state burn. **Necessary, not sufficient.**

### (b) Server-side merge by entity id

The server reads the current document, merges the incoming document entity-by-entity,
and writes the result with a new server rev. Characters merge by character id, combat
entries by entry id, tokens by token id; scalar fields (round, current, started,
`fightMode`, grid, image) merge last-write-wins by `updatedAt`. Tokens merge
**per-field**: position `(x, y)` as one field-group, `ownerVisitorId` as another, so a
move and a claim on the same token both survive (I2). Deletes need **tombstones**:
`deletedTokens` (map) and a new `deletedCharacters` list (party) holding ids + a
timestamp, expired after e.g. 7 days; a merge never resurrects an id present in the
tombstone list, and a tombstone older than the merge's base is dropped.

- *Meets:* I1 (different entities both survive), I2 (different fields both survive),
  F2/F5/F6 for all cross-entity and cross-field cases. Same-entity concurrent edits
  still resolve last-write-wins per entity/field — the correct answer when two browsers
  genuinely edit the same thing at the same time.
- *Costs:* merge logic per store on the server (testable in isolation, no client
  change beyond sending `baseRev`); tombstone lifecycle; whole-document payloads
  remain (bandwidth unchanged).
- *Ops:* no change to the steady-state burn. **The pragmatic core of the fix.**

### (c) Per-entity / operation endpoints (append-only ops log)

Clients send operations, not documents: `{op: "moveToken", tokenId, x, y, baseRev}`,
`{op: "claimToken", tokenId, visitorId}`, `{op: "updateCharacter", charId, character}`,
`{op: "deleteCharacter", charId}`, `{op: "advanceTurn"}`, `{op: "appendRoll", entry}`.
The server validates each op against the current document, applies it, bumps the server
rev, and stores the document (plus, optionally, the op log itself). A claim op fails
cleanly if the token is already claimed by someone else, returning the current owner.
Offline clients queue ops and replay them on reconnect, in order.

- *Meets:* I1/I2 by construction (there is no whole-document write to go wrong); I5
  (a failed op is a visible, retryable unit); I6 (the queue is the offline story);
  I4 (a late joiner reads the document, never a log replay).
- *Costs:* the largest rewrite — every mutation site must emit an op (~44 party `save()`
  sites, all `mapMutate` sites, all combat mutations), the client must keep a local model
  that applies ops, and the server gains an op validator per type. More moving parts
  while the game is live.
- *Ops:* payloads shrink (one op vs. one document); poll cost unchanged unless paired
  with (f). **The right long-term architecture; too big to do in one pass. Adopt it for
  new state (rolls, §9) and migrate the map's claim/move ops to it second.**

### (d) Client dirty flags, generalised from the combat fix

Give the party the combat treatment: a session-local `partyDirty`, set only by
in-session mutations, cleared on push/adopt; never push a copy the session did not
mutate; cancel a pending debounced save when a remote state is adopted (fixes F4);
re-push if still dirty after an in-flight save completes (fixes F8(i)); refuse to push
before the first successful read in the session (fixes F7).

- *Meets:* I3 for the party; F1's exact mechanism; F4 (with the cancel); F7 (with the
  read gate). *Does not meet* I1/I2 or F2/F6: two dirty writers still clobber each other.
- *Costs:* small, localised, well understood — it is the same 30 lines, three times.
- *Ops:* no change. **Do it, but do not call it the fix. It is hygiene that must ride
  with (a)+(b).**

### (e) Single-writer / lease

One browser holds a lease per store (e.g. the DM's browser, or a 30 s lease); only it
writes, others read (or request the lease).

- *Meets:* I1–I3 trivially (no concurrent writers, no conflicts).
- *Costs:* it outlaws the product's core behaviour — every player edits their own
  character sheet, the DM edits combat, anyone moves a token. A lease serialises the
  table, and lease expiry/partition handling (holder goes offline mid-fight) is a
  distributed-systems problem of its own, strictly harder than (a)+(b). **Reject.**

### (f) Push via Ably, replacing polling

Ably free tier (verified 28 Nov: 6M messages/month, 200 concurrent connections, no
card; needs a free Ably account + key via secure entry, stored as `ABLY_API_KEY`). The
transport interface already exists (`js/realtime.js`, typed events, `AblyTransport`
stubbed; `api/realtime-token.js` mints short-lived tokens so the root key never reaches
a browser). A mutation POSTs to Blob (1 Advanced op) and publishes one typed event (1
Ably message); other browsers refresh on the event. Polling drops to a slow safety net
(60 s) plus focus/visibility polls. Live events are hints, never truth: the document in
Blob is authoritative.

- *Meets:* I7 decisively (§5.3: ~50× fewer Simple operations in a fight session);
  latency (moves appear instantly instead of within 4 s). *Does not meet* any
  correctness invariant on its own: Ably does not order writes, merge documents, or
  reject stale ones. A system that is incorrect over polling is exactly as incorrect
  over Ably, only faster.
- *Costs:* a new dependency + key management; the token route; graceful degradation to
  poll when Ably is down (the transport already degrades).
- *Ops:* see §5.3. **Adopt, but after (a)+(b) — or in parallel as a separate
  workstream. Never as a substitute for them.**

## 7. Recommendation

**Adopt (a) + (b) + (d) now, (f) next, (c) for new state and as the later direction.**

Concretely, one design across all four stores:

1. **The server is the only author of revisions.** Each document carries `serverRev`
   (integer, starts at 0, +1 per accepted write, assigned by the server). The client's
   `rev` is retired as an ordering signal. Clients send `baseRev` (the `serverRev` of
   the document they based their edit on). `baseRev != serverRev` → **409** with the
   current document. A client that has not successfully read the server in this session
   may not write (init gate, generalised to the party).
2. **The server merges, by entity id and per-field where fields are independent.**
   Party: per character id, whole-character replacement, plus a `deletedCharacters`
   tombstone list. Combat: per entry id; scalars (`round`, `current`, `started`,
   `fightMode`, `active`) last-write-wins by server timestamp. Map: per token id;
   `(x, y)` one field-group, `ownerVisitorId` another, `dm` one field, grid/image
   whole-value LWW; `deletedTokens` is already the tombstone list — keep it, and give
   it the same expiry rule as the party's. A merge never resurrects a tombstoned id.
3. **The client keeps its dirty flags — on all three stores — and gains three
   behaviours:** cancel a pending debounced save when a remote state is adopted (F4);
   re-push if still dirty when an in-flight save completes (F8(i)); and a visible,
   retried failure state (I5): a failed save shows "Not saved to cloud — retrying"
   and retries with back-off instead of silently settling for local-only.
4. **Identity is derived from the server, not from localStorage** (F10): on every poll
   the "You are playing X" card is recomputed from the server's token owners; losing a
   claim is shown as "Proof B is now played on another browser — Re-claim" rather than
   a silent refusal on the next drag.
5. **A `beforeunload` best-effort flush** (`navigator.sendBeacon` where available) for
   any pending debounced save (F9). Best-effort only — say so in the UI if it fails;
   do not pretend it is durable.
6. **Then Ably (f):** keep Blob as truth, replace the 4 s/15 s poll with event-driven
   refresh + a 60 s safety net. This is a separate, later change; it must not be
   bundled with the correctness fix, because a faster incorrect system is still
   incorrect.

Why this combination and not the alternatives: (a) alone cannot retry safely without a
merge; (b) alone cannot stop a stale writer from being *accepted* (it can only limit
the damage); (d) alone cannot protect two legitimate writers. Together, (a) is the
safety net (stale writes are refused, not merged), (b) is what makes concurrent
legitimate edits both survive, and (d) is what keeps the client from even attempting
the writes (a) would refuse. (c) is the better architecture but requires rewriting
every mutation site while the game is live; (b) achieves the same survival guarantees
for the current whole-document payloads with a server-only change plus the client
hygiene in (d). (e) is rejected (§6e).

---

## 8. Migration plan (order matters)

**Rule for every step: staging first, full suite + the §10 scenarios green, then
production only with Paul's explicit OK (the established rule). No step migrates data:
existing documents have no `serverRev`; the server treats a missing rev as 0 and stamps
1 on the first accepted write. Before any production step, take a read-only snapshot of
the live party and combat (plain GETs, saved to disk) — the export is the rollback.**

### 8.1 Step 1 — Party (first: least guarded, most valuable)

- Server (`api/party.js` + `lib/blob-store.js`): accept `baseRev`, enforce 409;
  assign `serverRev`; merge by character id; add `deletedCharacters` tombstones
  (7-day expiry); return `{ok, serverRev, updatedAt}`.
- Client (`js/cloud.js`): `partyDirty` + init gate (no push before first successful
  read); cancel the pending debounced save when `partyPollTick`/init adopts server
  state; re-push if dirty after an in-flight save; visible retrying failure state.
  Keep the offline path: a browser with local characters and an *empty* server
  (rev 0, never written) still pushes — that is R6, and the 409 gate must not break it.
- Data safety: the live production party (6 characters) is untouched by the change —
  the first write after deploy stamps `serverRev: 1` on the document as it stands.
  Snapshot it first anyway.

### 8.2 Step 2 — Combat (second: the fix exists, generalise it)

- Server (`api/combat.js`): same 409 + `serverRev`; merge by entry id; scalars LWW.
  The client stops sending its own `rev` as an ordering claim — it sends `baseRev`
  and the server assigns. `combat.rev` on the client becomes a display/compat field
  (or is dropped in a follow-up; do not break the existing tests that assert on it
  without updating them).
- Client: keep `combatDirty` and `combatInitDone` (they already work); add the
  cancel-pending-save and re-push-if-dirty behaviours from §7.3.
- Data safety: production combat is currently **ended** (rev 46, inactive, no entries,
  `updatedAt` 2026-11-29T14:23:29Z — see §9). It migrates trivially as `serverRev: 46`.
  Confirm with Paul whether ending it was intentional (see §9) before treating the
  ended state as the migration baseline.

### 8.3 Step 3 — Map (third: staging-only, so lowest blast radius)

- Server (`api/map.js`): same 409 + `serverRev`; per-token merge with the
  position/owner field split; keep `deletedTokens` as the tombstone list.
- Client (`js/map-sync.js`): same hygiene as §8.1/8.2; identity re-derived from the
  server on every poll (F10); `openMap` must not mutate before init completes — gate
  `syncTokensWithParty` on `mapInitDone` (F5), or create tokens optimistically but
  hold the push until the first successful read.
- Decide public-vs-private for map images once (B3): either make the store's image
  path public (the design decision was "public unlisted links are fine") or change
  `api/map-image.js` to private puts and serve through the function. Do not leave the
  code asking for `public` on a private store.
- Data safety: the map is staging-only; production has no map code. Staging map (rev
  16) is test data and can be reset.

### 8.4 Step 4 — Visits (no change)

Accept the read-modify-write race (F11): count-only, self-healing. If the count ever
matters enough to be exact, move it to the ops-log shape in §9. No work now.

### 8.5 Step 5 — Ably push (after correctness, separate workstream)

Wire `AblyTransport` (`js/realtime.js`, `api/realtime-token.js`) behind the
`ABLY_API_KEY` secure entry; publish one typed event per accepted mutation; refresh on
event; polling becomes a 60 s safety net + focus/visibility. Measure the Simple-ops
rate before and after on staging (a 6-browser soak, §10) and report it.

### 8.6 What is deliberately NOT in this plan

- No new database, no new backend, no move off Blob. The storage layer is fine; the
  *protocol* on top of it was the problem.
- No client-side operational transform / CRDT. The merge in (b) is last-write-wins per
  entity/field, which is the correct resolution for a tabletop game where two browsers
  editing the same character at the same second is a social problem, not a technical one.
- No auth / logins. Ownership stays a UI-level social contract, as designed.

---

## 9. The planned shared dice log (rolls) under the recommended design

Build it on the ops-log shape (§6c) from the start — it is the one store where that
shape is cheap, because its workload is append-only by nature:

- **Storage:** `rolls.json` via a new `api/rolls.js`, shaped as
  `{ serverRev, updatedAt, hidden: false, entries: [...] }` with entries
  `{ seq, visitorId, charName, label, total, detail, at }`, capped at the last 50
  (drop oldest first, exactly like the visits cap). Each POST is one op:
  `{ op: "append", entry }` or `{ op: "setHidden", hidden: true|false }`. The server
  assigns `seq` and `serverRev`; a client never sends a whole log.
- **Why this fits:** an append can never clobber another append (no whole-document
  write exists to go wrong); the DM hide flag is a scalar op with LWW; a late joiner
  GETs the current log; a failed append is a visible, retryable unit (I5). The
  per-character personal dice log stays exactly as it is (local record).
- **Polling:** the log is read on the existing sync tick (no new poll interval — the
  outage rule). With Ably (§8.5) a new roll publishes a `roll-appended` hint and
  browsers refresh the log on the event.
- **DM hide semantics (Paul's words: "the option of the DM hiding them"):** `hidden`
  is a shared scalar, set only from a browser with the DM toggle on (UI-level, as with
  all DM powers). When `hidden` is true, non-DM browsers see "The DM has hidden the
  dice log" and their own rolls still land in their personal log; the DM still sees
  everything. Unhiding restores the shared view. Do not claim server-side enforcement.
- **Migration:** none — it is a new store. Build it after §8.1–8.2, so it lands on the
  corrected protocol rather than inheriting the old one.

## 9b. Live-state note (for Paul, not for the build)

Read-only GETs during this review found production combat **ended**: `rev 46`, inactive,
no entries, `updatedAt` 2026-11-29T14:23:29Z. At the last verified check before that
(28 Nov 22:31) it was a live encounter (rev 45, Pam initiative 20, `updatedAt`
2026-11-27T18:46:27Z). The single rev bump (45 → 46) is consistent with one
`combatEnd()` from a browser in session — most plausibly Paul himself testing the sheet
after the production link was sent at 14:17 on 29 Nov — but the API cannot say who. The
party is intact (6 characters, `updatedAt` 14:27:12Z). Worth confirming with Paul
whether ending the encounter was intentional; either way, §8.2 migrates the combat as
it stands, and no data was lost by the review (all checks were GETs).

---

## 10. Test plan — scenarios that must pass before the fix ships

Promote `/tmp/sync-repro.js` into `tests/sync-repro-test.js` (same fake-cloud
modelling, same local-disk code loading), rewriting the R2/R5 checks as invariant
assertions that must **pass** (in the repro script they are written as the invariant,
so their `FAIL` lines are the bug reproducing). The suite must stay green alongside
it (currently 229 cases on staging, 228 passed / 1 expected gap; diff-foundry 0).

**Must-pass scenarios (each a separate case, two or three simulated browsers + fake cloud):**

1. **R0** — stale rev-99 browser loads; live encounter survives; browser adopts it.
   (Regression for the 27 Nov fix.)
2. **R1** — load early (2 chars), server gains 6 (import), stale browser edits; all 8
   survive. (The 29 Nov wipe, fixed.)
3. **R2** — A moves a token, B's claim survives; B claims, A's move survives. Both
   directions, same token and different tokens.
4. **R2b** — slow in-flight POST (1500 ms) lands after a newer write; the newer
   write survives (409 + retry, not silent overwrite).
5. **R3** — claim inside the debounce window + poll lands: the claim survives (pending
   save cancelled or rebased, never posted wholesale over the fresh state).
6. **R4** — open the map before the init GET finishes (800 ms delay): live claims
   and token ids survive; tokens are created only after the first successful read.
7. **R5** — two legitimate combat writers (initiative roll vs. foe add): both entries
   survive.
8. **R6** — offline-created party/combat pushes once online (must keep working).
9. **R7** — tab closed within the debounce window: the edit is either flushed
   (beacon) or visibly marked unsaved on the next load — never silently gone.
10. **409 retry** — a write with a stale `baseRev` gets 409, refreshes, re-applies,
    and succeeds within the retry cap.
11. **Delete vs. edit** — A deletes a character while B edits it; the character stays
    deleted (tombstone wins) and B is told.
12. **Same-entity concurrent edit** — two browsers edit the same character at once;
    exactly one version survives (LWW per entity) and both browsers converge on it.
13. **Three-browser claim/takeover** — A claims, B takes over, C claims a third
    character; every browser converges on the same owners; the identity card on each
    browser matches the server (F10 fixed).
14. **Failed save + fight poll** — a push fails, a fight-time poll runs: the local edit
    is not discarded (it is retried, F8 fixed).
15. **Six-browser soak (staging, live)** — six browsers open for one hour, one fight,
    map open: count Simple/Advanced operations and function invocations from the
    Vercel usage dashboard; assert the burn is within the §5.3 projections for
    whichever phase is under test, and that no browser's state diverges at the end
    (compare each browser's party/combat/map against the server).
16. **Live two-browser proof (staging URL, real browsers)** — the round-2 proof's
    checklist, re-run against the fixed build: image renders, own-token drag works,
    ownership refusal works, sync of a move is visible within one poll, claims survive
    a remote move.

**Also:** the independent suite (`tests/independent/run.js`) must stay green on staging
and production after each migration step, and `diff-foundry` must stay at 0 diffs.
No step ships to production without Paul's explicit OK, per the standing rule.

---

## Appendix A — Evidence index

| Claim | Evidence |
|---|---|
| Party POST is a blind whole-document write, no rev | `api/party.js` POST (no `rev` in schema or response beyond `updatedAt`); `js/cloud.js:41` `serverSave()` |
| Party never re-read outside a fight | `js/cloud.js:291` `partyPollTick` early return |
| ~44 `save()` call sites queue a party POST | `grep -c "save();"` — bindings.js 36, combat.js 7, map-render.js 1 |
| Combat/map dirty flags exist; party has none | `js/cloud.js:125` `combatDirty`; `js/map-sync.js:57` `mapDirty`; no equivalent in party sync |
| Server trusts client `rev` verbatim | `api/combat.js` POST (`rev: Math.max(0, +body.rev \|\| 0)`), `api/map.js` POST (same) |
| `openMap` mutates before init completes | `js/map-render.js:93-101` (`save()` + `syncTokensWithParty` + `mapMutate()`) |
| Pending debounced save is not cancelled on adopt | `js/map-sync.js:175` `applyMapState` (clears `mapDirty`, touches no timer); `js/cloud.js:248` same shape |
| Dropped save when busy, no reschedule | `js/cloud.js:41` (`if (syncing) return`), `:209` `combatSaveNow`, `js/map-sync.js:127` `mapSaveNow` |
| Empty-server resurrect (party) | `js/cloud.js` init: server empty + local chars → `serverSave()`; `api/party.js` GET returns empty on null read |
| Visits read-modify-write | `api/visits.js` POST (read, mutate, `putJson`) |
| Poll intervals | `js/cloud.js` `combatPollInterval()` 4 s/15 s; `js/map-sync.js` `mapPollInterval()` 4 s/15 s |
| Ably free tier + transport shape | `js/realtime.js` (`PollTransport`, `AblyTransport` stub), `api/realtime-token.js`; verified 28 Nov: 6M msgs/month, 200 concurrent, no card |
| Blob metering (Simple = cache-miss GET/head; Advanced = put/copy/list) | Vercel usage-and-pricing docs (Sep 2026); team billing email 28 Nov ("Simple Requests (10,000 Operations)") |
| Repro results | `/tmp/sync-repro.js` — R0 pass; R1/R2/R2b/R3/R3b/R4/R5 reproduced; R6/R7 as documented |
| Live state at review time | Read-only GETs, 29 Nov ~14:52 UTC (see header) |

## Appendix B — Open questions for Paul

1. **Ably account:** the free tier needs a free Ably account + API key via secure entry
   when §8.5 is scheduled. No key exists yet; nothing to decide now.
2. **Pro limits:** the Pro Blob figures in §5 (100K Simple / 1M Advanced per month)
   come from third-party price guides — worth one look at the Vercel pricing page
   before the §10 soak asserts a budget against them.
3. **Production combat ended?** §9b — was ending the live encounter on 29 Nov at
   14:23 intentional? It changes nothing in the plan, but the answer settles whether
   the ended state is the migration baseline or something to restore.
4. **Map images public vs. private (B3):** the design decision (28 Nov) was "public
   unlisted links are fine"; the store is private, so uploads 503. §8.3 needs the
   one-line decision confirmed, not re-litigated.
