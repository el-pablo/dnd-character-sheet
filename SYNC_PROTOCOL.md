# State-sync protocol (ops/diffs) — D&D character sheet

Built 29 Nov 2026. Supersedes the whole-document POST protocol.
Amended 30 Nov 2026: field-level party sync (adjustHp /
appendRoll / updateCharacter / clearDiceLog, §2) and the conditional
write / CAS fix (§5). Amended 30 Nov 2026 (2nd): Blob-native
ETag/ifMatch conditional writes — the §5 residual window is CLOSED,
the pre-write re-read and read-back verify are removed, first writes
are create-only (allowOverwrite:false), and writeVersions uses the
same conditional put. Source of truth for the client
(`js/cloud.js`, `js/map-sync.js`, `js/rolls.js`, `js/sync-diff.js`)
and the server (`api/party.js`, `api/combat.js`, `api/map.js`,
`api/rolls.js`, `api/versions.js`, `lib/ops-store.js`). Staging only;
production untouched.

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
                      "writeId": "<id for this flush — optional, see §5>",
                      "ops": [ <op>, ... ] }
```

The server:
1. Reads its own copy (or the empty default, serverRev 0).
2. If `writeId` is present and already in the document's write-id
   ring → **200** with the current document and `duplicate: true`,
   nothing applied. This is a retry of a flush that already landed
   (its response was lost); it is checked BEFORE the baseRev check,
   because the retry's baseRev is stale by design — our own write
   moved the rev. A genuine loser is unaffected: its id was never
   stamped, so it is not in the ring.
   If `baseRev !== serverRev` → **409** `{ok:false, error:"conflict",
   serverRev, writeId, writeIds, ...current document}`. Nothing applied.
3. Validates each op. A malformed op (unknown type, missing/invalid
   fields) → **400**, nothing applied. A semantically rejected op
   (claim already held, upsert of a tombstoned id, duplicate roll uid)
   is skipped and listed in `rejected: [{op, reason}]`; the other ops
   still apply.
4. Applies the ops to its own copy, in order. If at least one op
   applied: `serverRev += 1`, new `writeId`, `updatedAt = now`,
   persist the document with a CONDITIONAL put — the ETag from the
   read in step 1 as `ifMatch` (or a create-only put,
   `allowOverwrite:false`, when the document did not exist at read
   time) — then update `versions.json` (conditional put, §5). The
   store itself refuses the put when the blob moved since the read
   (`BlobPreconditionFailedError` → 409 `conflict` with the current
   document), so a writer held open across another writer's whole
   transaction cannot silently overwrite. If nothing applied: no
   bump, return the current document.
5. Returns the NEW document: `{ok:true, serverRev, writeId,
   updatedAt, ...doc, applied:[...], rejected:[...]}`. The client
   adopts exactly what the server returns. A duplicate answer (step
   2) adds `duplicate: true` and `applied: []`.

Legacy whole-document POSTs (a body with `characters` / `entries` /
`tokens` at top level and no `ops`) fail closed with **409**
`{ok:false, error:"stale_client", ...current document}` — an old
cached tab shows a save failure and a reload fixes it. The server
never merges a legacy post.

### Op shapes

**Party** — `upsertCharacter {character}` (full character object, id
required; rejected if id is tombstoned; used ONLY for genuinely new
characters and Foundry imports — never for an edit to an existing
character), `deleteCharacter {id}` (removes the character, adds the
id to `deletedCharacters`), `setRuleset {ruleset}` (`5e2014` |
`5e2024` | `essentials`), plus the field-level ops (30 Nov 2026):
- `adjustHp {id, delta}` — a RELATIVE hit-point change, not "HP is
  now N". Server rules mirror `dmPartyHp` (`js/combat.js`): temp HP
  absorbs first, current floors at 0, healing caps at max and clears
  death saves when current rises above 0. When adjustHp takes current
  from above 0 to 0 the server appends the "<name> drops to 0 HP"
  entry to that character's dice log as part of the same op — unless
  the newest log entry already is that drop (the dealing browser
  logged it locally and its appendRoll lands first in the same batch;
  see §2a). Concurrent damage and healing both count instead of
  last-write-wins.
- `appendRoll {id, entry}` — append ONE entry to that character's
  personal dice log, server-side, deduped by `uid` (same discipline
  as `rolls.json`: a repeat uid is rejected `duplicate`, no rev
  bump), newest first, capped at 60 like the client. The personal
  log stays on the character; it is NOT moved to `rolls.json` (the
  shared log is a different surface with DM-hide semantics).
- `updateCharacter {id, fields}` — top-level fields only, each field
  replaced whole. Whitelist: `name, level, race, className,
  background, alignment, player, xp, speed, ac, abilities, saveProf,
  skills, initMisc, hitDice, deathSaves, conditions, inspiration,
  attacks, spells, spellSlots, spellcastingAbility, inventory, coins,
  features, proficiencies, notes, story, limitedFeatures,
  autoFeatures, appliedRaceASI, autoAC, hp`. `diceLog` is never
  whitelisted (appendRoll / clearDiceLog own it); an unknown field is
  a 400. A clash on the SAME field from two browsers is
  last-write-wins per field — the later accepted write wins that
  field, and other fields are unaffected. Same-field clashes are
  rare (two browsers rarely toggle the same condition in the same
  poll window); that rarity is why last-write-wins is acceptable.
- `clearDiceLog {id, uids, legacy}` — clears ONLY the dice-log
  entries the client had seen (the adopted log at diff time): the
  entries whose uid is in `uids`, plus uid-less (legacy) entries
  matching one in `legacy` by label/total/time/detail/kind. A
  server-generated entry the client had not seen — the "drops to 0
  HP" entry `adjustHp` adds during the client's own flush — is in
  neither list and survives, so a clear can never delete an entry
  the client did not know about (review 6131907752 fix 1b, 1 Dec
  2026; suite case `sync-field-drop-entry-survives-flushed-adopt`
  plus the API-level scoped-clear tests). An op with neither `uids`
  nor `legacy` is an old client and clears the whole log, as
  before. "Seen" means: in the adopted doc at diff time — after a
  409 rebase, entries another browser added are in the new adopted
  doc, so a subsequent clear names them (the protocol's existing
  stance: a clear empties the log as last seen).

### 2a. Field-level party diff and merge (30 Nov 2026)

`diffParty` (`js/sync-diff.js`) emits fine-grained ops instead of
whole-character upserts wherever possible: an HP change becomes
adjustHp with the delta against the adopted doc, or a whole-hp SET
via updateCharacter when the change is not a damage/heal delta (max
changed, temp raised, or temp dropped while current rose — a long
rest, a direct temp edit); new dice-log entries become appendRoll,
oldest first (the server unshifts each one, so oldest-first restores
the local newest-first order), matched by uid — entries without a uid
are legacy (pre-seeded, e.g. Corvum's example log) and are never
sent; other top-level field changes become updateCharacter with only
the changed fields. Log ops are emitted BEFORE the hp op in the same
batch, so the server's drop-entry guard (above) sees the dealing
browser's own drop entry first.

One known imprecision, documented not hidden — CLOSED 1 Dec 2026
(roadmap item 2): a typed-in current-HP value while temp HP is
present used to be sent as a total-HP delta (current + temp),
applied temp-first, so the temp/current split could move while the
total stayed exact. It is now a whole-hp SET via `updateCharacter`,
recorded at the action (§2b), so the split is exact. Damage and
healing (the paths that matter in combat) were already exact.

`mergeParty` is a field-level 3-way merge per character: an hp delta
is rebased onto the server's HP (server HP + my delta), a whole-hp
set wins, my new dice-log entries go on top of the server's log
(deduped by uid, capped at 60; a clear keeps only entries the server
gained since my baseline), every other field I changed wins, and
everything else is the server's. "I changed" is read from the
pending intents, not just from the local-vs-baseline diff: a field
a pending intent touches is preserved from local even when its
value nets back to the baseline (A→B→A — toggling inspiration on
then off before a flush), because the diff alone would hand the
field to the server's intermediate value and the flushed intent's
effect would be lost from the local copy (fuzzer seed 4243).
`mergeCombat` / `mergeMap` already read the pending intents this
way. hp, deathSaves and diceLog are excluded from the touched
rule: hp has its own rebase, deathSaves is entangled with the
hp death-save-clear mirror, and diceLog has its own uid merge. A DM's damage and a player's roll
on the same character, made from the same stale baseline, now both
survive a 409 rebase — the regression the whole-character merge
used to lose silently (30 Nov 2026, suite case
`sync-field-dm-damage-vs-roll`).

Flushed adopt (1 Dec 2026, review 6131907752 fix 1a): a flush's
response is adopted with `{flushed: true}`, which keeps local state
as-is on the assumption the server result equals the local
prediction — and that fails when `adjustHp` adds its own drop
entry, which the client cannot know the outcome of from stale HP.
So a flushed adopt pulls in server dice entries whose uid is in
NEITHER the adopted doc (the pre-flush baseline) NOR the local log:
that is exactly the server-generated set. Entries in the adopted
doc but missing locally are a clear this session made (possibly
during the POST flight) and are NOT pulled back, so a genuine clear
still lands on the next flush; uid-less (legacy) entries are never
pulled in, for the same reason. Without this, the next diff saw
"local empty, adopted non-empty" and emitted a `clearDiceLog`
that deleted the very entry the server just wrote (suite case
`sync-field-drop-entry-survives-flushed-adopt`).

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

Merge granularity: per entity id for entries / tokens; per
field-group where fields are independent (token x/y is one group,
`ownerVisitorId` another; combat scalars last-write-wins by flush
order — the later accepted write wins). For CHARACTERS the merge is
per FIELD (§2a): HP deltas rebase, dice-log entries append, and
every other top-level field is last-write-wins per field. Concurrent
edits to DIFFERENT characters merge cleanly; concurrent edits to the
same character merge field by field, so only a same-field clash
loses — and then only that field.

### 2b. Recorded intents are the primary source of ops (roadmap item 2, 1 Dec 2026)

The diff path above is no longer the flush path. Every user action
records its op at the moment it happens (`js/intents.js`:
`recordPartyIntent` / `recordCombatIntent` / `recordMapIntent`,
queues `partyIntents` / `combatIntents` / `mapIntents`, in record
order, never coalesced), and the flush drains the queue. The diff
survives ONLY as the merges' fallback (when no pending-intent set is
passed to `mergeParty` / `mergeCombat` / `mergeMap`) and as the
fuzzer's old/diff models — the flush paths in `js/cloud.js` and
`js/map-sync.js` no longer call `diffParty` / `diffCombat` /
`diffMap` at all. `partyCharFieldDiff` is still used inside
`mergePartyChar` for the 3-way field merge (a state comparison
inside the merge, not a flush inference).

**What each action records.** Damage/healing send `adjustHp` with
the ACTION amount (-damage, +heal), never the local HP change — a
heal at full HP still records `adjustHp(+n)`, so a concurrent DM
damage no longer loses the heal (the bug §2a's diff inference had).
A short-rest heal records the ROLLED amount (the server caps it).
Every roll appends `appendRoll` at roll time (`logRoll` in
`js/dice.js` is the funnel, and the drop entry is recorded BEFORE
the hp op in the same action, so the server's drop-entry guard sees
it first). Spell-slot spend/restore, limited-use features, and every
other field edit go through `recordCharacterFieldChanges(charId,
before, after, includeHp)`: two snapshots of ONE character taken
synchronously around the action, recording `updateCharacter` with
exactly the changed whitelisted fields. `hp` and `diceLog` are
excluded from that diff — `includeHp` is true only for a whole-hp
SET action (long rest, max change, typed-in HP), never for
damage/healing. A long rest is one `updateCharacter` with all
changed fields (hp as a set, slots, hit dice, death saves,
features); a short rest is `adjustHp(+rolled)` +
`updateCharacter {hitDice, spellSlots, limitedFeatures}` +
`appendRoll`. Character add is `upsertCharacter` (new / Foundry
import); character delete is `deleteCharacter`, explicit only.
Combat entry add/update/remove and scalar changes (start/end,
round advance, current) record their ops at the action site; a foe
HP change records `updateEntry {hp}` only when HP actually changed
(a heal at full HP records nothing, so it cannot clobber a
concurrent damage — foe HP is a SET, no delta op exists). Map:
drag end records `moveToken` with the final snapped position and
`movedBy` carried in the intent; claim / release / grid / image /
name / DM toggle / token delete / refresh-tokens each record their
op at the action site.

**Validation at record time.** A malformed intent is dropped with a
console warning and never poisons a batch: `adjustHp` needs a
non-zero integer delta (the server 400s a whole batch on a zero
delta); `updateCharacter` needs non-empty whitelisted fields;
`appendRoll` needs `entry.uid` AND a finite numeric total — a cast
announcement logs total "—" (cantrip), "Cast" (levelled spell),
"Pact slots recovered" or "Short-rest features recovered", and the
server rejects any non-numeric total with a 400 for the whole batch,
so the record-time check drops it (the entry stays in the LOCAL
dice log and never syncs, by design; whether cast announcements
should reach the party log is a separate product decision, not
taken here). `upsertCharacter` needs `character.id`;
`updateToken` strips x/y/ownerVisitorId from fields. A heal
recorded at full HP is a real intent and must NOT be dropped
locally — after a rebase it can be a real heal on the server.

**Ordering.** Intents flush in action order, interleaved — never
regrouped by type, never collapsed. Damage then heal is two ops,
not zero; a heal that exactly cancels a damage is two ops.

**Flush.** The flush drains the queue (slice, POST, drain the sent
intents BY IDENTITY on 200 — `drainSentIntents(queue, sent)` keeps
every op not in the sent batch, so a concurrent prune that already
removed some sent intents cannot shift the count and delete unsent
ones; the old `splice(0, sent.length)` had exactly that bug). On
409 the ops this POST marked unconfirmed for the FIRST time are
resolved BEFORE the adopt — a 409 proves those did not land, so
they are never prune candidates — then the 409 doc is ADOPTED (and
pruned) and only then are the remaining sent intents resolved.
Resolving everything before the adopt would empty the unconfirmed
set and the prune would have nothing to work with, so a lost 200
would re-send every landed intent (a re-sent upsert overwrites a
concurrent edit another browser made in between; the same for a
re-sent `updateCharacter` on the same field and a combat `addEntry`).
The queue is kept for whatever the prune did not drop, and the
retry is bounded at 3 attempts. A 400 is NOT retried as a batch:
the server names the failing op (`failedOpIndex`, an index into
the sent batch — `lib/ops-store.js` commitOps returns it, and the
api routes carry it in the 400 JSON), and the flush drops exactly
that op from the queue BY IDENTITY and re-flushes the rest, so
one bad op (a roster-full upsert, a bad map image URL) cannot
block the store for that tab. The drop is by identity on the sent
batch — the queue may have grown while the POST was in flight, so
a queue position would be stale. Without a valid index the old
behaviour stands: the flush resolves the unconfirmed set,
surfaces the failure (status line + toast) and leaves the queue
alone. `pending` is
"queue non-empty", derived — `save()` no longer sets it by itself.
Beacons drain the queue by identity too, after a successful
`sendBeacon` (assumed to land, matching the old best-effort
semantics; a beacon 409 losing the intents is a rare edge in the
exact beforeunload window and was accepted rather than risking a
double-apply by re-sending), and the drained ops leave the
unconfirmed set too (`resolve*` in the beacon drain) — an op from
an earlier lost batch drained by a beacon would otherwise sit in
the set forever. A beacon batch that contains an op that slipped
past record-time validation still loses the whole batch, because a
beacon can't read `failedOpIndex` (there is no response to inspect
on unload) — the 400 drop-and-reflush only runs on a live POST.
A poll (`partyFetchIfMoved` / `combatFetchIfMoved` /
`mapFetchIfMoved`) is skipped while that store has a flush in
flight, so the versions check cannot fire in the gap between our
own write landing and its 200 arriving and adopt a half-applied
queue.

**Prune on adopt.** After adopting, the lost-200 safety net drops
only intents that were actually SENT in a batch whose outcome is
unknown (the timeout/catch path — tracked per store in
`partyUnconfirmed` / `combatUnconfirmed` / `mapUnconfirmed`, marked
at POST start, cleared on 200, 409 or `blob_not_configured`). An
intent that was never sent is NEVER pruned, and an intent is never
pruned when an EARLIER queued intent targets the same entity/field
(the A→B→A guard: in `[conditions ['Prone'], conditions []]` the
later `[]` matches the adopted doc, but the earlier `['Prone']`
must still be sent first, so the `[]` is kept). Per-intent
reflection is unchanged: `appendRoll` by uid, `updateCharacter` by
field equality, `upsertCharacter` by id presence for a CREATE and
by value comparison over PARTY_UPDATE_FIELDS minus hp/diceLog for a
REPLACE (the call site tags a replace with `_replace: true` —
record time cannot tell them apart, because add / duplicate /
example / seed push the character into `state.characters` before
recording, so the id is always present there). Residual: a replace
pruned by value has a narrow hole — if the replace landed in a lost
batch and another browser then edited the same character, the
comparison fails (the adopted doc no longer matches the replace),
so the replace is re-sent on the retry and overwrites that edit.
It needs a lost 200 AND a concurrent edit to the same character in
the gap, so it is recorded, not fixed, here. The rest of the
reflection rules: `deleteCharacter` by tombstone/absence, `setRuleset` by value,
`clearDiceLog` by empty log, combat `setScalar`/`updateEntry` by
value, map `moveToken`/`claimToken`/`releaseClaim`/`setGrid`/`setImage`/`setName`/`setDm`/`addToken`/`updateToken`
by value. **`adjustHp` is NEVER pruned** — a relative delta is
unrecognisable from an HP value, so a re-send after a lost response
is the same residual double-apply hazard the diff protocol already
had. The prune returns the dropped ops, so the adopt can refresh
them (below).

**Pruned-add refresh.** The prune's add checks (`upsertCharacter`,
combat `addEntry`, map `addToken`) are existence-only, and the merge
kept the live local object for an entity absent from the baseline —
so when another browser edited that entity after our add landed
(the lost-200 / 409 interleaving), the local copy is stale: the
server holds a newer version and the queue is empty, which the
divergence guard rightly flags. After the prune, the adopt refreshes
each dropped CREATE from the adopted doc (the adopted copy is at
least as new as the add; a dropped REPLACE is NOT refreshed — it
was pruned by value, so the local copy already matches on the
compared fields, and refreshing would wipe local-only state such
as a cast announcement in the dice log). Before the refreshed clone
is swapped in, the still-queued intents for that entity are folded
onto it (updateCharacter fields, adjustHp via the HP delta, appendRoll
by uid; combat updateEntry fields, map updateToken/moveToken/claim/
release) — otherwise the refresh discards a later queued local
edit from the UI and the client never converges back, because the
flush-success adopt keeps the live local state. Only dropped adds
are refreshed: every other dropped intent was pruned by value
comparison, so the local value already matches the adopted one.

**Delete is explicit.** A local absence stands as a delete ONLY
when a `deleteCharacter` / `removeEntry` / `deleteToken` intent is
pending for that id; otherwise the merge restores the server's copy
locally, and the flush never sends a delete for it. This closes the
"deletes inferred from absence" follow-up in §7.

**Ruleset adopt.** The party ruleset is a last-write-wins scalar:
an adopt takes the server's value unless this session changed it —
and a pending `setRuleset` intent counts as a change even when the
local value nets back to the baseline (A→B→A, fuzzer seed 2028):
the diff alone would take the server's intermediate value, the
retry would land the baseline, and the flush-success adopt would
keep the stale intermediate locally with an empty queue.

**Bootstrap seeding (the documented fallback).** At first adopt,
local-only entities get upsert/add intents so pre-existing local
state is not silently dropped: party `upsertCharacter` per local
character absent from the adopted doc (merge branch and the
empty-server init branch), map `addToken` per local token absent
from the adopted doc (skipping tombstoned charIds). Combat is NEVER
seeded — stale localStorage combat must never resurrect. The map
seed on an EMPTY server runs only when this session already
mutated the map before the seed (`mapDirty` was true — the same
gate combat uses): a stale localStorage map must not resurrect
its tokens onto an empty server from the poll path or init. After
init, only recorded intents write. Accepted gap: the seed covers
entities only — a stale localStorage map name/image/grid/dm, or a
party ruleset, with no recorded intent is not seeded on an empty
server. Residual: when the session genuinely mutated the map, the
seed also uploads the stale tokens alongside the mutation — the
gate keeps the resurrection from happening on its own, it does not
separate the mutation from the stale tokens.

**Divergence guard.** After a flush-success adopt with an empty
queue, the adopted doc diffed against local state must be empty —
a local field change with no recorded intent would otherwise
survive every merge and never be sent (the old diff would have
sent it). The client `console.warn`s (party/combat/map, in the
adopt functions on the `{flushed:true}` path); the harness
(`assertNoUncoveredChanges` in `tests/independent/run.js`) asserts
it after every sync case and every two-browser case, counting an
uncovered op as a divergence only when its effect is NOT on the
server doc (a beaconed op is on the server but not yet adopted,
because a beacon never adopts its response — a stale adopted doc,
not a divergence). Read-only accessors for the guard:
`window.DND_CLOUD.debugAdopted()`,
`window.DND_COMBAT_SYNC.debugAdopted()`,
`window.DND_MAP_SYNC.debugAdopted()` (cloned).

The harness runs the same check in `runCase`
(`runCaseGuardCheck` in `tests/independent/run.js`) for the ~230 UI
cases, where the action sites actually are: it snapshots the state
after the fixture loads, clears the queues, wraps the record
functions so every intent the action records is captured even if a
flush drains the queue mid-action, then folds the recorded intents
onto the snapshot with the fake cloud's `applyOp` (the server's
semantics: temp absorption, death-save clear on heal, uid dedupe)
and compares with the live state over the update fields (party
`PARTY_UPDATE_FIELDS` minus `diceLog`, combat scalars +
`COMBAT_UPDATE_FIELDS`, map tokens + grid/image/name/dm/
deletedTokens). A local change the fold does not reproduce is an
action site that never recorded its intent — fix the site, never
weaken the guard. Known differs, all accounted for: a deathSaves
difference is ignored only when the fold cleared them and the action
healed that character (the server's `applyHpDelta` clears death
saves on a heal from 0 — `hp-heal-from-zero`, `ds-nat20`); a
character token's hp/ac/conditions are display copies refreshed
from the party on render, never map mutations, so they are not
compared (the party guard covers the underlying character); a local
value that matches the adopted doc is adopted state, not a local
change (e.g. `map-stale-no-overwrite` adopts the live map
wholesale).

**Post-flush HP reconciliation.** The merge's HP rebase still uses
the local-vs-adopted delta, which understates a pending intent's
effect when the intent was a local no-op (heal at full HP). After a
flush succeeds, `reconcilePartyHpAfterFlush` (in `adoptPartyDoc`'s
alreadyMine branch, the flush-success path that keeps local state
as-is) sets each local HP to the adopted HP folded with the
still-uncovered HP intents. Combat and map need no equivalent —
their adopts always merge, which reconciles them. The fuzzer
(`tests/independent/convergence.js`) has the same reconciliation
for all three stores. In the current model the fuzzer drives the
REAL intent code — each simulated browser loads `js/intents.js`
into its own VM context (`loadIntents`), records through
`recordPartyIntent` / `recordCombatIntent` / `recordMapIntent`,
prunes through `prunePartyIntents` / `pruneCombatIntents` /
`pruneMapIntents` after a poll adopt, and drains through
`drainSentIntents` on a 200 — so the prune and drain bugs are
exercised, not re-modelled. Its race branch also covers the
delayed-RESPONSE interleaving (the POST lands, a poll adopts and
prunes, then the 200 arrives and drains) and the edit mix includes
A→B→A repeated sets on the same field within one flush window
(party field set and map move). The fuzzer deliberately does NOT
model the client's inFlight poll guard, so the prune + identity
drain are exercised under the race; the guard itself is covered by
the sync scenario `sync-intent-splice-after-prune`. The fake cloud
also gained `delayNextPostResponse(store, ms)` (POST applies at
once, the 200 resolves after ms) for that interleaving.

**Party is polled whenever its rev moves, in or out of a fight.**
`partyFetchIfMoved` has no fight gate: if another browser saved the
party, the next tick picks it up (the `{rev, writeId}` check means a
fetch happens only on ticks where the party actually moved, so an
idle tab reads nothing extra). Before 1 Dec 2026 the party was only
polled during a fight, which left out-of-combat DM damage invisible
on other browsers until a reload — the 60–90 s lag seen in the
1 Dec live proof. Suite case `sync-party-polled-out-of-fight`
asserts the out-of-combat pickup; `sync-intent-heal-full-hp-vs-damage`
asserts B stays at 37 only because both pollers are stopped for
that case, not because of a gate. **Post-flush catch-up (review
6153571900, 2 Dec 2026):** after a successful flush the client runs
one sync tick (`syncTickNow()` in `js/cloud.js`) so a doc another
browser landed during the flush is adopted at once instead of at the
next poll. The tick is one versions read plus a conditional GET per
moved store — the party GET is skipped when the versions say the
party has not moved since the flush's adopt, so the catch-up costs
one small read per save and no extra party fetch. (The catch-up used
to call `partyFetchIfMoved(null)`, which fetched unconditionally —
one extra party GET per out-of-combat save. Suite case
`sync-flush-catchup-no-extra-party-fetch` pins the per-flush
party-fetch count at zero.)

**Polling pauses while the tab is hidden.** The `document.hidden`
guard lives in `scheduleSyncTick` (and in `startSyncPoller` too):
the timer callback and the show/`focus` handlers call
`scheduleSyncTick` directly after an async tick, so a guard only
in `startSyncPoller` would re-arm the timer when the tab is hidden
mid-tick and the hidden tab would poll indefinitely. The
`visibilitychange` handler stops the poller (and beacon-flushes)
on hide and ticks immediately + reschedules on show, and the
`focus` handler does the same. A hidden tab therefore makes no
version-check reads at all — it catches up with one immediate
tick when it comes back. Suite case
`sync-poller-pauses-when-hidden` hides through the real
`visibilitychange` wiring (no `stopPoller()` by hand) and asserts
`versionsPolls` stays flat for 5 s, then resumes; case
`sync-poller-show-then-hide` hides again while the show tick is
still in flight and asserts no poll follows. The idle tick (15 s
out of combat) costs one versions read per tick per tab; on
Vercel Pro that is pennies, and it is the price of a second
browser seeing a party change without a reload.

**A remote adopt never re-renders under someone typing.** When
an adopt replaces the open sheet's character object, the re-render
is deferred while `isTyping()` is true (a text-like input or a
textarea is focused — a focused checkbox, radio or select does
NOT count, so ticking "Prep" never defers a render) and runs when
the deferred input commits: every bound change handler in
`bindSheet` calls `DND_SYNC.flushSheetRender()` after committing
its edit, and the next poll tick flushes it too. The toast ("Sheet
refreshed") fires with the render, never before it. The flush
restores focus to the field that was focused when it ran
(`flushSheetRender` remembers its `data-f` / `data-id` across the
re-render), so tabbing from one field to the next keeps working
instead of dropping focus. `renderSheet()`
itself clears the pending flag, so a render by any other path
(typing a number straight into an HP field, changing level) does
not re-toast; the pending character id is stored alongside the
name, so a flush after the player opened a different character
drops the pending render instead of toasting the previous
character's name. Suite case `sync-typing-survives-remote-edit`
asserts the deferral, the commit to the live object, and the
flush.

**Sheet handlers resolve the character — and each row — by id.**
Every handler in `bindSheet` resolves its character with
`liveChar(c)` at event time (the adopted clone, by `c.id`), and
every array row carries `data-id` (rendered by js/combat.js from
the row's `uid()` — except spells added from Reference, which get
`'sp' + Date.now().toString(36)` in js/reference.js — kept
alongside the render-time `data-i`).
`[data-arr]` / `[data-arrbool]` change handlers and the row
click handlers (`[data-atk]`, `[data-dmg]`, `[data-critdmg]`,
`[data-cast]`, `[data-delatk]`, `[data-delspell]`,
`[data-delitem]`, `[data-featureuse]`, `[data-featurerestore]`,
`[data-featuredel]`) look the row up by id in the live array; a
row with no id falls back to its index, and a row whose id is
gone was deleted on another browser — the edit is dropped, with
a toast for `[data-arr]` / `[data-arrbool]` ("Row removed") and
`[data-atk]` ("Attack removed"), and silently for `[data-dmg]`,
`[data-critdmg]`, `[data-cast]` and the delete / feature
handlers. This closes the stale-index hole: a remote delete between
render and commit can no longer send typed text (or a click) to
the wrong row. Suite case `sync-stale-index-row-by-id` asserts
it (A renames row 1 while B deletes row 0).

**Map-two-browser rev.** The case now expects `cloudRev` 2, not 3:
under intent recording B's fixture loads record no intent, so B's
first adopt is wholesale from the server, B's party IS A's party,
B creates no duplicate tokens and pushes nothing (the test's own
comment). The old rev 3 counted B's duplicate `addToken` batch,
sent because the old `save()` marked the party pending and forced a
merge that kept B's different-id fixture characters.

## 3. Client: recorded intents at commit time

The ~44 `save()` / `saveCombat()` / `mapMutate()` call sites are
unchanged in shape: a mutation commits locally (localStorage) and
records its intent (js/intents.js, §2b), which marks the store
pending. At flush time (debounced 800 ms, same as before) the
client drains the recorded-intent queue and sends those ops, in
record order — it no longer diffs local state against the
last-adopted server state to infer what changed. On success it
adopts the returned document, prunes the intents the adoption
already reflects (§2b), and re-flushes if intents landed during the
POST flight.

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
and the local copy has content, the bootstrap seed (§2b) records
upsert/add intents for the local entities and the flush sends them
as ops. A first adopt that merges (this session already recorded
intents) seeds the same way for local-only entities.

**Conflicts / rebase.** On 409 the client adopts the 409 document,
merges its pending intents against it (the rebase — intents whose
target vanished are dropped; a locally-held character the server
tombstoned is dropped locally, never re-upserted; a pending HP delta
is rebased onto the server's HP, §2a), and retries the QUEUE with
the new baseRev, bounded at 3 attempts. After 3 failures it stops
auto-retrying and surfaces the conflict in the UI ("Sync conflict —
reload to see the latest changes"); the next successful poll
adoption clears the flag and retries once.

**An adopt must never double-apply my own flushed ops.** The
document a successful flush returns already contains the ops just
sent, so adopting it through the field-level merge would rebase my
own HP delta onto a server HP that already includes it (-7 becomes
-14). `adoptPartyDoc` therefore takes `{ flushed: true }` on the
flush-success path and keeps the live local state as-is — the
returned document only becomes the new baseline, and the
post-flush HP reconciliation (§2b) plus the prune of already-landed
intents hold only edits made during the POST flight. The same
skip applies to a redundant re-adopt of a document this browser
already holds (serverRev + writeId already adopted — reachable when
a stale versions poll fetches my own last write). Server tombstones
still drop the character locally in both cases: a delete always
wins.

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
   fails, fall back to fetching each store's document directly —
   a failing `/api/versions` now means a full GET of every
   document on every 15 s idle tick, party included: the fight
   gate is gone, so the fallback covers party too. That is the
   cost of the fallback path, not the normal path.)
3. A document is fetched ONLY when its `{rev, writeId}` differs
   from the adopted one. A fetch is then a plain GET; the returned
   doc is merged into local state with a 3-way merge (the local edit
   set is `diff(adopted, local)`; for characters the merge is
   field-level, §2a — for combat/map the per-entity rule in §2
   applies; server tombstones drop the entity locally).
4. The store round itself is raced against a 12 s timeout:
   `fetchTimeout` races only `fetch()`, not the body read, so a
   stalled body would otherwise leave the in-flight tick pending
   forever and stop all polling. On a timeout the tick resolves and
   the next tick can run; the hung read is abandoned (a late adopt,
   if it ever lands, is guarded the same as any delayed response).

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

That detection used to be the ONLY defence. Since 30 Nov 2026 the
write itself is conditional (`lib/ops-store.js` `commitOps`, shared
by all four stores): read (document + ETag, from the same `get()` —
`GetBlobResult.blob.etag`, no extra read) → check the stored
serverRev still equals baseRev → apply the ops → put with the read
ETag as `ifMatch` (`allowOverwrite: true` alongside, as the SDK's
types note ifMatch implies it) → write `versions.json`. On a
precondition failure the writer gets **409** `conflict` with the
current document and nothing is applied, so the concurrent
same-baseRev case now produces exactly one 409 for the loser
instead of two 200s (suite case `sync-field-ifmatch-cas`).

First-write rule: when the key did not exist at read time there is
no ETag to match, so the put uses `allowOverwrite: false`
(create-only). A racing first write — two writers POSTing baseRev 0
against an empty store — then fails the second put instead of
overwriting the first (suite case `sync-field-first-write-race`).
The failure's error shape cannot be identified: the Blob API
answers with code `already_exists`, but the installed SDK
(`@vercel/blob` 2.9.0) has no case for it in `getBlobError`, so it
surfaces as `BlobUnknownError` with the fixed message "Unknown
error, please visit https://vercel.com/help." — the code and the
"already exists" message are discarded. The server therefore
re-reads once after a failed first-write put: key now present means
a racing first write (409 `conflict` with the current document);
key still absent means a real failure, rethrown. No message match
is used for this — there is nothing to match on.

Write id per flush and the ring (1 Dec 2026, review 6134129556
fix 1) — this REPLACES the 6131907752 lost-response rule (a
single-writeId comparison in the two conflict branches), which
still left the hole open on the browser→API hop: a commit that
lands but whose response never reaches the browser ends in the
client's `.catch`, the retry re-POSTs with the old baseRev, the
server answers 409 with a doc that already contains the op, and
the client — never having learned the new rev or writeId — merges
its delta a second time (reviewer's repro: adopted 44, local 37
after dealing 7, server 37 → merge gives local 30, re-diff
adjustHp -7). The fix: the client generates one write id per
flush and sends it in the POST; a retry of that flush re-sends
the SAME id, never a fresh one. The server stamps it — validated:
a string of 1–64 chars from `[A-Za-z0-9_-]`; a present-but-invalid
id is a 400 `bad_write_id`; absent means an old client and the
server generates one — and keeps the last 10 in the document as
`writeIds`, newest first, carried forward on every write (a doc's
ring always contains the ids of the writes it descends from).
Then:
- a POST whose id is already in the ring answers 200 with the
  current doc and `duplicate: true`, applying nothing — checked
  before the baseRev check (§2 step 2);
- on a 409, a doc whose ring contains the pending flush's id is
  treated by the client as a flushed adopt (adopt as flushed, no
  merge, no re-send) — the fallback for a 409 produced without
  the ring check;
- the same ring check runs in both conflict branches of the
  conditional put (precondition failure and first-write re-read):
  when the re-read's ring contains this write's id, the write is
  ours — answer ok with the CURRENT doc (not the working copy
  computed before the other writer moved on), and still update
  `versions.json`. The ring (not just the latest writeId) matters
  here: another writer may have landed between our put and the
  re-read, so the current writeId is theirs while ours is still in
  the ring. Answering conflict there made the client rebase its
  delta onto a doc that already contained it. A genuine loser is
  unaffected: its id was never stamped, so it is not in the ring
  and it still 409s.
Ring size 10 covers any realistic retry window: a flush is
retried within seconds, and ten accepted writes on the same store
inside that window would need ten other writers landing at once.
Eviction re-opens the hole for a flush whose id fell out of the
ring before its retry arrived — accepted as a residual (see
STATUS.md). The mechanism is general: all four stores share
`commitOps`, so party, combat, map and rolls all stamp and
ring-check; `api/visits.js` is out (a fire-and-forget beacon with
no baseRev / retry / conflict path). The two `writeId ===
working.writeId` checks from the first fix round are gone,
replaced by the ring checks. Pinned by the API-level tests in
`tests/party-api-test.js` (duplicate-id retry, genuine loser,
interleaved writer, invalid writeId) and suite cases
`sync-field-writeid-lost-response-retry`,
`sync-field-writeid-409-ring-is-flushed`,
`sync-field-writeid-genuine-loser-409s`.

Ring check on every adopt, and the POST-time snapshot (1 Dec
2026, review 6136246335 fixes 1+2) — the ring was only consulted
in the flush response handler, which left two holes. First, a poll
that lands in the lost-response retry window still double-applied:
in combat the poller runs every 4s with no pending-id gate, so it
fetches the doc that already contains the flushed op, `alreadyMine`
is false because the rev moved, and the merge rebases the delta a
second time (adopted 44, server 37, local 37 → 30; the retry then
ring-hits, keeps 30, and the re-diff sends adjustHp -7 again).
Second, a ring hit could silently revert another writer: a
duplicate 200, the client-side 409 ring hit, or the server's
ring-hit conflict branches return the CURRENT doc, which can hold
writes that landed after mine, and the flushed adopt keeps local
state that lacks them, so the next diff emits ops that undo them
(A at 37 keeps 37 and re-sends +5; B's -5 is gone with no
warning). The fix: the client checks the ring on EVERY party
adopt, not just the POST response — if `partyFlushWriteId` is set
and the doc's `writeIds` contains it, the flush landed, whatever
the response path was (a 200, a 409, or a poll that arrived while
the response was in flight, including a beacon that landed while
the page stayed alive). The adopt then merges against the
POST-time snapshot (`state.characters` + ruleset as sent, kept
with the id and FROZEN when the id is minted — see below) instead
of the old baseline: `mergeParty(snapshot, serverDoc, local)` keeps
edits made since the POST and adopts the other writers' changes.
When the response document IS this flush's result
(`j.writeId === partyFlushWriteId`) the merge reduces to the
flushed adopt, server-generated drop entries included
(`mergePartyChar` folds server-only dice entries in). The landed
id is spent even when edits made since the POST are still pending:
those are new ops and must go under a FRESH id — reusing the
landed one would ring-hit and answer 200 without applying them.
The adopt also confirms the save in the status when nothing is
left pending (before this, a poll-confirmed flush left the status
stuck on "Not saved to cloud — retrying"). Combat, map and rolls
are NOT changed here: their ops are absolute or uid-deduped, so a
poll cannot double-apply them — and on this branch their flushes
are still diff-based, so the ring-hit revert shape exists for them
in principle; PR #3's recorded intents remove the re-diff there, so
it is recorded as a residual rather than fixed twice. Pinned by
suite cases `sync-field-writeid-poll-double-apply` (fails on the
old code as server 30, rev 3, 3 POSTs) and
`sync-field-writeid-ring-hit-keeps-other-writer` (fails on the old
code as server 37, rev 4, 5 POSTs).

Client-side 409 ring-hit branch, unreachable in practice
(review 6136246335 minor): the 409 ring-hit branch in each of the
four stores is effectively unreachable against this server — an id
in the ring always gets the 200 duplicate first, because the ring
check runs before the baseRev check. It stays as a fallback for a
409 produced without the ring check, and
`sync-field-writeid-409-ring-is-flushed` pins the fallback, not a
real server path.

Duplicate branch updates `versions.json` (review 6136246335
minor): the `commitOps` duplicate branch used to return `ok`
without calling `writeVersions`, so a landed attempt that died
before its versions write left `versions.json` one rev behind
until the next write and other browsers did not see the change.
Now that the rev guard exists the call is idempotent, so the
duplicate branch calls
`writeVersions(store, serverRevOf(doc), doc.writeId)` too.
`tests/cloud-harness-test.js` is deleted in the same change: it
hardcoded the production URL and POSTed an empty party in its
`finally`, so it still wrote to production on every run.

Weak ETags (live finding, 30 Nov 2026): `get()` returns the ETag
from the edge response header, and the edge serves it WEAK
(`W/"..."`) for some blobs while the API stores the strong form
(`"..."`) — diagnosed live with a temporary endpoint (since
removed): party.json, map.json and visits.json came back weak via
`get()` but strong via `head()` and `list()`; combat.json,
rolls.json and versions.json were strong everywhere. `ifMatch`
compares strictly, so a weak ETag 412s every conditional put on
those keys (the first live deploy of this change 409d every
party/map write while combat/rolls worked). `readJsonBlob`
therefore strips a leading `W/` from the ETag: the opaque tag is
identical, and the stripped value is exactly what `head()` /
`list()` return. The quotes are kept — the stored form is quoted.
The API-level test fakes model this (their `get` returns the weak
form, their `put` compares strictly), so the strip is pinned by
tests, not just by the live diagnosis. No extra `head()` call is
made — the ETag still comes from the same `get()`.

**The §5 residual window is CLOSED.** The previous build's honest
limit — "Blob offers no conditional put, so the window between the
final re-read and the put cannot be closed" — no longer applies:
Blob's `put()` does offer a conditional write (`ifMatch`), and this
build uses it, so the re-read → put step that could not be closed
no longer exists. The pre-write re-read and the read-back verify
are removed with it (two fewer Blob reads per write). `writeId`
stays as the poll-side detector — defence in depth, and the signal
that catches a writer whose put was never attempted — but the
write itself can no longer be silently overwritten.

`versions.json` itself is a read-modify-write, so a cross-store race
could lose one store's entry: each store's writer runs the same
conditional put (read the ETag → set its own key → put with
ifMatch, or a create-only put when the file does not exist yet, up
to 3 attempts). Two guards added 1 Dec 2026: a write whose rev is
not newer than the stored one is skipped (a rev-N versions write
landing after rev N+1's must not move the rev backwards), and the
unconditional-put fallback for a read that returned no ETag is
gone — with the real SDK a 200 always has an ETag, so that branch
could never run; a missing file now takes the create-only put.
If `versions.json` does not exist, GET /api/versions derives the
revs from the four documents directly and best-effort writes the
file for next time (create-only put).

Frozen attempt, and monotonic adopt (1 Dec 2026, review 6138270326
fixes 1+2) — two holes the ring check itself left open. First,
refreshing the POST-time snapshot on every attempt was a
single-browser lost update: a flush lands, its response is lost,
the player edits (local 34), and the debounced flush or the 2s
retry re-POSTs the same id with a recomputed op list (adjustHp -10)
and a refreshed snapshot (34); the server ring-hits the id (the -7
already landed) and answers duplicate 200 with the doc at 37, and
the ring-landed merge against the refreshed snapshot sees no local
diff — the -3 is gone with "Saved to cloud". The fix freezes the
attempt under the id: the op list and snapshot are stored when the
id is minted, and retries and the beacon re-send that exact body.
Edits made in the meantime wait until the id resolves, then go
under a fresh id. The snapshot moves only by REBASE, never by
refresh (1 Dec 2026, review 6140222628 fix 1): on a plain-merge
adopt that keeps the flush id alive, `adoptPartyDoc` rebases it —
`mergeParty(baseline, serverDoc, snapshot)` — so it keeps
describing exactly the state the frozen ops produce against the
newly adopted doc. The previous rule (review 6138270326
refinement) refreshed it to the post-adopt local state, on the
premise that the adopt had already folded the pending ops into
local — but that premise holds only when nothing was edited after
the mint. An edit made during the POST flight was folded INTO the
snapshot, so the ring-landed merge saw no local diff and it
vanished with "Saved to cloud": B lands -5 (39), A deals 7 (mint
[-7], snapshot 37), the POST 409s, A deals 3 during the flight
(local 34), the 409 adopt merges local to 29 and refreshes the
snapshot to 29, the frozen retry lands at 32, and the ring-landed
merge against 29 gives 32 with nothing pending — server 32, A 32,
where 29 is expected. The same loss happens through a poll adopt
(A's POST application delayed, B lands -5, A deals 3, a fight-mode
tick adopts B's doc before A's POST applies). With the rebase the
snapshot becomes 32 on either adopt, the ring-landed merge keeps
the -3 as a local diff, and the chained flush lands it under a
fresh id. On `alreadyMine` the snapshot is left alone: the doc
already contains my edits, so nothing moved underneath it — a
poll whose GET predates the landing comes back at equal rev and
takes `alreadyMine`, which the old refresh also moved. A
ring-landed adopt spends the id, so the snapshot never moves
there either. The genuine-409 double-count the refresh was added
for is still covered: the rebase keeps the snapshot's delta
exactly the frozen ops, so the retry's 200 merges against the
rebased snapshot instead of the mint-time one (the suite's
monotonic-adopt case first caught the un-refreshed form as server
25, rev 4, 4 POSTs). The ruleset is rebased by the same rule
(1 Dec 2026, review 6141964384 fix 1): if the snapshot's ruleset
equals the baseline's, the frozen ops didn't change it, so it takes
the server's; otherwise it keeps the snapshot's. Keeping the
mint-time ruleset unconditionally reintroduced a lost update for
ruleset — on a plain-merge adopt local takes the server's ruleset,
so at the next ring-landed adopt local != snapshot reads as "this
session changed the ruleset" and the other writer's later change is
overwritten. (The server rejects an upsert for a
tombstoned id, so a frozen op can never resurrect a character
another browser deleted while the attempt was uncertain.) Pinned
by suite cases `sync-field-writeid-frozen-attempt` (fails on the
old code as server 37, A 37, where 34 is expected),
`sync-field-writeid-rebase-mint-snapshot-409` and
`sync-field-writeid-rebase-mint-snapshot-poll` (both fail on the
old code as server 32, A 32, where 29 is expected) and
`sync-field-writeid-rebase-mint-snapshot-ruleset` (fails on the
old code as server `5e2024`, rev 5, where `5e2014`, rev 4 is
expected). Second, a poll
that adopts a newer doc before the delayed 200 arrives
double-applies the other writer's delta: A's POST lands at rev 2
but its response is slow, B lands at rev 3 (32), A's poll adopts
rev 3 correctly, then A's own 200 arrives carrying the rev 2 doc
(37) — with the id already spent it takes the flushed/alreadyMine
path, partyAdopted regresses to rev 2, local 32 diffed against 37
gives adjustHp -5, that 409s, rebases and lands at 27. The fix
makes the adopt monotonic: a doc whose serverRev is below the
adopted one is ignored (its `rejected` handling still runs), on
POST responses and polls alike — a slow poll GET overtaking a newer
adopt is covered the same way. Pinned by suite case
`sync-field-writeid-monotonic-adopt` (fails on the old code as
server 27, rev 4, 5 POSTs). The monotonic guard exists only for
party: combat, map and rolls adopts can still regress on a delayed
response. Their ops are absolute or uid-deduped, so the damage is
a transient revert plus a re-send rather than a double-apply, and
it is recorded as a residual in PR #3's list, next to the ring-hit
revert shape for those stores. The duplicate branch's `writeVersions`
call is pinned by an API-level assertion in
`tests/party-api-test.js` (versions rewound one rev behind, brought
current by the duplicate retry).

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

Open follow-ups (PR #1 review, 30 Nov 2026 — explicitly not
blockers, not built here):
- No auth on the API: anyone with the staging/production URL can
  POST ops. A shared secret or per-browser token has not been
  designed or approved.

Closed by roadmap item 2 (1 Dec 2026):
- Recording HP-delta intent at the action: DONE — see §2b. A heal
  at full HP is now a recorded `adjustHp(+n)`, and a typed-in HP is
  a recorded whole-hp SET.
- Deletes inferred from a character's absence in local state:
  DONE — see §2b. A delete is explicit only; a character that
  merely vanishes from a browser's local copy is restored by the
  merge, never deleted on the server.
