# Independent test suite — D&D character sheet

Validates whether the character sheet actually gets its calculations
right, independently of the sheet's own code.

## What it is

- **`rules.js`** — an independent re-implementation of the D&D 5e
  (SRD 5.1) rules: ability modifiers, proficiency bonus by level,
  skill/save bonuses, d20 rolls with advantage/disadvantage, crits and
  fumbles, weapon damage (dice doubled on a crit, modifier once),
  spell DC/attack, passives, initiative, HP (temp HP absorbs first),
  death saves, short/long rests, encumbrance, armour AC, class hit dice
  and 2014 racial ability increases. It does not import or copy any
  sheet code. If it disagrees with the sheet, the sheet is wrong until
  proven otherwise.
- **`cases.js`** — the test cases (91 at last count), grouped by area.
  Each case states a character fixture, the UI action, the seeded dice,
  and the expected roll/result, all written by hand.
- **`harness.js`** — loads the LIVE sheet (fetched from the target
  URL) into a sandboxed VM with a minimal DOM, and drives it through
  its own buttons and inputs, reading results back from the sheet's own
  dice log, toast, character state and rendered text. Dice are
  deterministic: `Math.random` inside the VM draws from a per-case
  queue, so a seeded d20 12 on a +7 attack always gives 19.
- **`run.js`** — the runner. Fresh VM per case, so cases cannot leak
  state into each other.

## How to run

```sh
node tests/independent/run.js                 # against production
node tests/independent/run.js --target staging # against staging
```

Prints a per-case PASS/FAIL table and a summary, and writes
`REPORT.md` and `results.json` in this folder. Exit code is non-zero
if any case fails (or the suite itself is inconsistent).

If the live site cannot be fetched (offline), the runner falls back
to the local copy in `~/workspace/dnd-vercel/` and says so in the
report — a fallback run is never silently presented as live.

## Convergence fuzz (`convergence.js`, case `sync-convergence-fuzz`)

Roadmap items 1 and 2 (30 Nov 2026): the test that would have caught the
original DM-damage-vs-roll lost update. Three simulated browsers make
random edits with random timings against the harness fake cloud
(party adjustHp/appendRoll/updateCharacter/upsertCharacter/
deleteCharacter; combat setScalar/addEntry/updateEntry/removeEntry;
map moveToken/claimToken/releaseClaim/setGrid/setImage/setName/setDm/
addToken/deleteToken), including 409s, rebases, retries and delayed
POST races. It drives the REAL `js/sync-diff.js` diff/merge/apply
functions, and the fake cloud applies ops with the REAL server code:
`api/party.js`, `api/combat.js`, `api/map.js` and `api/rolls.js` each
export `applyOp(doc, op)` and the fake cloud calls them directly
(deep-cloned op) — a sign flip in the real `api/party.js` `applyOp`
makes the fuzz fail. The commit protocol around the ops (write-id
ring check, baseRev check, ETag CAS, `nochange`, 400
`failedOpIndex`) is still a hand-written mirror of
`lib/ops-store.js` `commitOps`, and `convergence.js` re-implements
the client flush/409/adopt/reconcile loop from `js/cloud.js` — both
are known blind spots (see below). The fuzz asserts: (a) convergence
(every browser's local state equals the server doc after a settle
phase); (b) no lost edits — per-flush HP op vs covered intents, a
merge check against the documented merge contract, a field ledger
(last-write-wins per field), a dice-log ledger (every roll/drop uid
present exactly once), an accepted-op-log replay through a fresh fake
cloud, and op accounting (every issued op ends accepted, rejected
with a documented reason, or superseded by a 409). The field, HP and
log ledgers cover party only: combat and map are checked for
convergence only, not for correctness against a last-accepted-value
ledger — a server bug in a combat/map op can pass the fuzz while the
suite cases catch it. Whole-HP sets (long rest, max
change, temp rise) win wholesale by design (SYNC_PROTOCOL.md §2a),
so they are checked for carrying the local HP exactly, and counted
in `stats.setOverwrites` when they overwrite a concurrent change —
the documented exposure intent recording (roadmap item 2) could
remove.

Seeded RNG (mulberry32); deterministic by default (seeds 20261130,
7, 99 in the suite case), `--seed N` overrides, and the seed is
printed on failure. The suite case also runs the deterministic
DM-damage-vs-roll mini-scenario in both models: the new model must
end at HP 37 with the roll, and the OLD whole-character model must
lose the damage (HP 44) — if the old model stops losing it, the
demonstration is broken and the case fails.

Standalone (also the form CI will run — plain `node`, no browser):

```sh
node tests/independent/convergence.js [--seed N] [--steps N]
  [--browsers N] [--model current|old] [--target staging|local]
  [--demo] [--verbose]
```

`--demo` runs only the mini-scenario in both models. `--model old`
runs the full fuzz against the old whole-character model and exits 0
only when it fails with the HP signature (the demonstration working).
Op generation lives in `produceOps()`: it drains the browser's
recorded intents (roadmap item 2, landed with the #3 merge) — the
flush/retry/poll machinery and every assertion stay unchanged.

Two test-only bugs the fuzzer itself found while being built (both
fixed in the test code, not the product): the harness's
server-drop-uid counter was module-level, so a replay cloud minted
different uids from the live cloud — it is now per-cloud (seed 1);
the HP check applied the delta formula to whole-HP sets, which win
wholesale by design (seed 99).

Known blind spots (stated in one place, review 6153947611): (1) the
client flush/409/adopt/reconcile loop in `convergence.js` is a model
of `js/cloud.js`, not the shipped code — the two have diverged
before (seed 2028, ruleset reconcile); (2) the fake cloud's commit
protocol is a hand-written mirror of `lib/ops-store.js` `commitOps`
(ring check before baseRev, baseRev check, ETag CAS, `nochange`, 400
`failedOpIndex`) — only `writeVersions`, which uses the module-level
`lib`, stops the harness driving the real function with an in-memory
blob; (3) the fuzz has no lost-response mode; (4) the correctness
ledgers (field, HP, log) cover party only — combat and map are
checked for convergence only, so a last-accepted-value ledger (per
token for `moveToken` x/y, per key for `setScalar`, per entry id for
`updateEntry`) is an open follow-up; (5) the shared-log (rolls) path
is not fuzzed — the fake cloud applies rolls ops with the real
`api/rolls.js` `applyOp`, but no fuzz case drives them.

## How a case passes

A case passes only if the sheet's UI shows the expected roll and
result — the dice log entry, the toast, the character state, or the
rendered text. The runner also cross-checks each hand-written expected
total against `rules.js`; if the two disagree the case is reported as
a SUITE-ERROR (a bug in the test suite, not the sheet).

## FAIL vs GAP

- **FAIL** — the sheet gets a calculation wrong. Recorded with
  expected vs actual. Never hidden by weakening the expected value.
- **GAP** — the sheet does not support that calculation at all
  (e.g. Dex-based armour AC). Recorded as a gap, not a failure.

## Adding a case

Add an entry to the `CASES` array in `cases.js`:

```js
{ id: 'my-case', group: 'my-group', name: 'What it checks',
  fixture: fighter(),                 // or warlock(), freshL1(), or a literal
  action: { type: 'attack', index: 0 }, // see the action list in cases.js
  dice: [{ sides: 20, face: 12 }],      // exact die results, in order rolled
  bonus: 6,                            // rules-correct bonus (engine cross-check)
  expected: { total: 18, label: 'Longsword attack',
              detail: ['d20 12 +6 = 18'], kind: '' } },
```

Action types: `roll-ability`, `roll-save`, `roll-skill`,
`roll-initiative`, `attack`, `damage` (`crit: true` for the Crit
damage button), `cast`, `slot-toggle`, `hp-damage`, `hp-heal`,
`death-save`, `short-rest`, `long-rest`, `display` (with optional
`tab`), `skill-prof-cycle`, `reference-add-weapon`,
`reference-add-armour`, `reference-set-class`,
`reference-set-class-twice`, `reference-set-race`, `picker-add`,
`roll-initiative-btn`, `fight-toggle`, `combat-start`, `combat-end`,
`combat-roll-all`, `combat-next`, `combat-reroll`, `combat-add-manual`,
`fight-long-rest`, `fight-attack`, `fight-zero-hp`. A case may also
carry `party: [fixture, ...]` for multi-character (turn tracker) cases.

Expected fields: `total`, `label`, `detail` (substrings), `kind`
(`crit`/`fumble`/''), `toast` (substrings), `state` (dot-path map),
`display` / `displayAbsent` (substrings of the rendered sheet),
`logLengthDelta`, `gap: true`, plus `combat` (turn tracker state:
`active`, `round`, `current`, `entries`) and `bodyClass` /
`bodyClassAbsent` (classes on `<body>`, e.g. fight mode).
