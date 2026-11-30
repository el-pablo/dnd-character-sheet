# State-sync protocol (ops/diffs) — D&D character sheet

Built 29 Nov 2026. Supersedes the whole-document POST protocol.
Source of truth for the client (`js/cloud.js`, `js/map-sync.js`,
`js/rolls.js`, `js/sync-diff.js`) and the server (`api/party.js`,
`api/combat.js`, `api/map.js`, `api/rolls.js`, `api/versions.js`,
`lib/ops-store.js`). Staging only; production untouched.

## 1. Documents

Each shared document carries `serverRev` (integer, starts 0, +1 per
accepted write, assigned by the server only) and `writeId` (short
random hex, assigned by the server per accepted write). The client's
old per-browser `rev` is retired as an ordering signal: it is still
echoed back as `rev: serverRev` in GET responses for old cached
clients, but no decision reads it. A document with no `serverRev` is
treated as 0; the first accepted write stamps 1.

| store | key | shape |
|---|---|---|
| party | `party.json` | `{serverRev, writeId, updatedAt, characters:[], deletedCharacters:[], ruleset}` |
| combat | `combat.json` | `{serverRev, writeId, updatedAt, active, started, round, current, entries:[], fightMode, deletedEntries:[]}` |
| map | `map.json` | `{serverRev, writeId, updatedAt, version, name, map:{image,grid}, tokens:[], deletedTokens:[], ruler:null, dm, fog, combat, templates, pings}` |
| rolls | `rolls.json` | `{serverRev, writeId, updatedAt, hidden, entries:[{seq, uid, visitorId, charName, label, total, detail, kind, at}]}` |
| versions | `versions.json` | `{party:{rev,writeId}, combat:{rev,writeId}, map:{rev,writeId}, rolls:{rev,writeId}}` |

`deletedCharacters` / `deletedEntries` / `deletedTokens` are
tombstones: ids deleted by someone, kept so a stale client can never
resurrect them with an upsert. A merge never resurrects a tombstoned
id. Tombstones are server-side bookkeeping; the client's local state
does not need to keep them (the adopted doc holds them).

## 2. Writes: ops against a baseRev

Clients NEVER POST a whole document. A write is:

```
POST /api/<store>   { "baseRev": <serverRev the client based its edit on>,
                      "ops": [ <op>, ... ] }
```

The server:
1. Reads its own copy (or the empty default, serverRev 0).
2. If `baseRev !== serverRev` → **409** `{ok:false, error:"conflict",
   serverRev, writeId, ...current document}`. Nothing applied.
3. Validates each op. A malformed op (unknown type, missing/invalid
   fields) → **400**, nothing applied. A semantically rejected op
   (claim already held, upsert of a tombstoned id, duplicate roll uid)
   is skipped and listed in `rejected: [{op, reason}]`; the other ops
   still apply.
4. Applies the ops to its own copy, in order. If at least one op
   applied: `serverRev += 1`, new `writeId`, `updatedAt = now`,
   persist the document, update `versions.json` (CAS loop, §5).
   If nothing applied: no bump, return the current document.
5. Returns the NEW document: `{ok:true, serverRev, writeId,
   updatedAt, ...doc, applied:[...], rejected:[...]}`. The client
   adopts exactly what the server returns.

Legacy whole-document POSTs (a body with `characters` / `entries` /
`tokens` at top level and no `ops`) fail closed with **409**
`{ok:false, error:"stale_client", ...current document}` — an old
cached tab shows a save failure and a reload fixes it. The server
never merges a legacy post.

### Op shapes

**Party** — `upsertCharacter {character}` (full character object, id
required; rejected if id is tombstoned), `deleteCharacter {id}`
(removes the character, adds the id to `deletedCharacters`),
`setRuleset {ruleset}` (`5e2014` | `5e2024` | `essentials`).

**Combat** — `setScalar {key, value}` (key in `active`, `started`,
`fightMode`, `round`, `current`; type-checked), `addEntry {entry}`
(upsert by id: an existing id is updated, never duplicated; rejected
if the id is tombstoned in `deletedEntries`), `updateEntry {id,
fields}` (fields subset of `name, initiative, roll, dexMod,
initBonus, manual, ac, hp, charId`; `hp` only kept for manual/foe
entries), `removeEntry {id}` (removes the entry, tombstones the id).

**Map** — `moveToken {tokenId, x, y, movedBy}` (x/y clamped to the
map bounds, as in the old whole-doc sanitiser), `claimToken
{tokenId, ownerVisitorId, force}` (first claim wins: rejected
`claimed` unless the token is unclaimed, already owned by this
visitor, or `force` is set — the Take-over path), `releaseClaim
{tokenId, ownerVisitorId}` (only releases when the current owner
matches), `setGrid {grid}`, `setImage {image}` (null clears),
`setName {name}`, `setDm {dm}`, `addToken {token}` (full token,
sanitised as before; rejected if its charId is in `deletedTokens`;
an existing id is an update), `deleteToken {tokenId}` (removes the
token; a character token's charId joins `deletedTokens`),
`clearDeletedTokens {}` (the "Refresh tokens from party" path),
`updateToken {tokenId, fields}` (fields subset of `size, color,
initials, visible, name, kind, charId, foeId, hp, ac, conditions`;
x/y/ownerVisitorId are NOT accepted here — use moveToken /
claimToken / releaseClaim).

**Rolls** — `append {entry}` (entry `{uid, visitorId, charName,
label, total, detail, kind, at}`; the server assigns `seq`
(monotonic) and dedupes by `uid`; entries capped at the last 50),
`setHidden {hidden}` (boolean; the DM hide flag).

Merge granularity: per entity id for characters / entries / tokens;
per field-group where fields are independent (token x/y is one
group, `ownerVisitorId` another; combat scalars last-write-wins by
flush order — the later accepted write wins). Concurrent edits to
the SAME character from two browsers: the later flushed write wins
for that character; different characters merge cleanly.

## 3. Client: diff at commit time

The ~44 `save()` / `saveCombat()` / `mapMutate()` call sites are
unchanged: a mutation commits locally (localStorage) and marks the
store pending. At flush time (debounced 800 ms, same as before) the
client diffs its local state against the last-adopted server state
(`js/sync-diff.js`: `diffParty`, `diffCombat`, `diffMap`) and sends
only the resulting ops. On success it adopts the returned document,
then re-diffs against current local state and re-flushes if edits
landed during the POST flight.

Per store the client keeps: `adopted` (last server doc adopted),
`serverRev`, `writeId`, `initDone`, `pending`, `inFlight`,
`conflict`.

**Init gate.** A client that has not successfully read the server in
this session may not write at all. Writes before init just stay
pending and flush after init. This kills the 29 Nov 2026 party-wipe
vector (a stale browser pushing its old copy over the live party)
and the map init-race. Init adopts the server wholesale when this
session has made no mutations (the localStorage copy has no baseline
to diff against, so server is truth on load); if the server is empty
and the local copy has content, the diff flushes it up as ops.

**Conflicts / rebase.** On 409 the client adopts the 409 document,
recomputes the diff against it (the rebase — ops whose target
vanished are dropped; a locally-held character the server
tombstoned is dropped locally, never re-upserted), and retries with
the new baseRev, bounded at 3 attempts. After 3 failures it stops
auto-retrying and surfaces the conflict in the UI ("Sync conflict —
reload to see the latest changes"); the next successful poll
adoption clears the flag and retries once.

**Failed saves.** A failed save (network, 5xx) shows a visible "Not
saved to cloud — retrying" state and retries with back-off (2s, 5s,
15s, then each poll tick) — never silent local-only settling.

**Adoption must not orphan the open sheet.** The sheet's handlers
(`js/bindings.js: bindSheet`) close over the character object rendered
at open time. An adoption that replaced `state.characters` with fresh
clones used to detach those handlers: the next edit mutated the old
object, the flush diffed the new clones, found nothing, and the edit
was silently lost (the toast still showed, so the player thought it
counted). Two rules prevent it:
- `mergeParty` preserves object identity: a character this session
  edited, or whose server copy is content-identical to the local one,
  keeps the live local object; only a genuine remote change to that
  character produces a fresh object. (Combat and map do not need this:
  their adopts re-render the view, so bindings are rebuilt.)
- `adoptPartyDoc` re-binds when the open character's object really was
  replaced: it re-renders the sheet and shows a "Sheet refreshed —
  <name> was updated on another browser" toast. If the open character
  was deleted remotely, it returns to the roster instead. An ordinary
  flush (server == local) never re-renders, so the sheet never flickers.

**beforeunload.** Best-effort flush of pending ops via
`navigator.sendBeacon` (one beacon per store with pending ops). If
it fails there is no UI to say so on unload — the pending indicator
was already visible while the save was outstanding, so nothing
pretends durability it does not have.

**Identity.** "You are playing X" is re-derived from the SERVER on
every poll. Losing a claim shows "now played on another browser —
Re-claim", not a silent refusal on the next drag.

## 4. Version-check polling (Paul's idea)

One unified poll tick (4 s while a fight is running OR the map is
open, 15 s idle — the existing intervals, unchanged). Each tick:

1. If any store's init is still pending, run that init instead.
2. `GET /api/versions` — one small file, one read. (If it 404s or
   fails, fall back to fetching each store's document directly.)
3. A document is fetched ONLY when its `{rev, writeId}` differs
   from the adopted one. A fetch is then a plain GET; the returned
   doc is merged into local state with a 3-way merge (the local edit
   set is `diff(adopted, local)`; for each entity the server changed,
   a locally-touched entity keeps its local value — it will win on
   flush — everything else adopts the server value; server
   tombstones drop the entity locally).

Measured burn (idle tab, map closed): 1 versions read / 15 s =
240 Simple ops/hour. Idle with the map open: same 240/hour (was
480). In a fight: 1 versions read / 4 s = 900/hour when nothing
changes (was 2,700); a changed document adds one fetch per tick it
changed in. The version check cuts the burn; it does not fix
clobbering by itself — the 409/merge half does that. Both halves run
on the same version numbers.

Visits: NO change (upsert-by-id is already safe).

## 5. versions.json and the concurrent-write race

Two writers can both read `serverRev 5`, both pass the baseRev
check, and both write — the second overwrites the first, and both
got 200. Without a tiebreaker the loser would adopt its own rev-6
doc and never notice (same rev, different content). Hence `writeId`:
every accepted write gets a fresh one, stored in the document and in
`versions.json`. A poll fetches a document when the rev OR the
writeId differs from the adopted one, so the loser refetches, its
3-way merge sees its op missing from the server doc, recomputes the
diff, and re-flushes the lost op against the new baseRev. No op is
silently lost.

`versions.json` itself is a read-modify-write, so a cross-store race
could lose one store's entry: each store's writer runs a CAS loop
(read → set its own key → write → read back and verify its own key,
up to 3 attempts). If `versions.json` does not exist, GET
/api/versions derives the revs from the four documents directly and
best-effort writes the file for next time.

## 6. Shared dice log

`rolls.json` via `api/rolls.js`, ops shape from §2. The personal
per-character dice log is unchanged. A roll is appended at roll time
(one POST per roll, no debounce; a failed append stays in a pending
queue and retries). The DM hide flag is a scalar op in the same
store; it is UI-level enforcement only (the DM is a local toggle,
not a login) and the UI says so honestly: when hidden, the roster
panel reads "Hidden by the DM" and the DM Combat view still shows
the log with a "hidden from the party" note. Polling rides the
existing sync tick (no new poll loop).

`append` coerces `at` to an ISO timestamp on the server: a numeric
value or numeric string is read as an epoch (seconds if < 1e12,
milliseconds otherwise), any other parseable date is normalised, and
anything unparseable falls back to the server's now — a stored entry
can never render as "Invalid Date". The client also formats
defensively (an invalid date renders with no timestamp). `removeEntry
{uid}` deletes one entry by uid (operator cleanup of a bad/test
entry); it is rejected:not-found when the uid is absent. There is no
client UI for removal.

## 6a. Sync-status readout (observability, 30 Nov 2026)

The More menu shows a "Sync status" panel, fed by in-memory
this-session counters in js/cloud.js (`syncStats`, exposed as
`window.DND_SYNC.stats()`): `/api/versions` polls sent, document
fetches per store (init + poll), the last successful save time (any
store), and a worst-case save state derived from the stores' status
texts (conflict > retrying > saving > saved). Counts reset on reload
and the UI says so. This is how the version-check polling proof
(Proof 5) is observed in a real browser — the cloud browser cannot
open DevTools, so the Network tab is not available there.

## 7. Out of scope

Ably / live push. Map-image upload public-vs-private (B3 — needs
Paul's decision). Calibration click bug (B2 — separate UI fix). Any
production change. Any change to roll/dice/spell rules or sheet
features beyond what sync needs.
