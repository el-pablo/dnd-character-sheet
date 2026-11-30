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
