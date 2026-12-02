// cases.js — test cases for the independent suite.
//
// Every case states, by hand: a character fixture, the UI action, the
// seeded dice, and the expected roll/result. The runner ALSO cross-checks
// each hand-written expected total against rules.js (the independent
// engine); if the two disagree the case is reported as a SUITE-ERROR,
// not a sheet failure — the expected values here are the authority and
// must never be weakened to match the sheet.
//
// Dice: [{sides, face}] — the exact die results, in the order rolled.
//   d20 faces for advantage/disadvantage are [first, second].
//   Damage faces are the individual dice in order (crits need double).
//
// Action types (implemented in run.js):
//   roll-ability {key, mode?} | roll-save {key, mode?} | roll-skill {key, mode?}
//   roll-initiative {mode?} | attack {index, mode?} | damage {index, crit?}
//   cast {index} | slot-toggle {level, index} | hp-damage {amount} | hp-heal {amount}
//   death-save | short-rest | long-rest | display (no action, read the sheet)
//   skill-prof-cycle {key, times} | reference-add-weapon {name}
//   reference-add-armour {name} | reference-set-class {name}
//   reference-set-class-twice {first, second} | reference-set-race {name}
//   picker-add {search, name} | foundry-import {actor}
//   foundry-file {file} (real export in tests/independent/fixtures/)
//   tab-switch {tabs} (with expected.panelOrder / expected.scrollCalls)
//   feature-use {index} | feature-restore {index}
//   feature-add-preset {preset} | feature-add-manual {name, max, recharge}
//   story-edit {fields} | longtext-toggle {field, times?}
//   longtext-edit {field, value} | longtext-autogrow {field, value}
//   homebrew-create {item}
//   homebrew-weapon-flow {item} | homebrew-gear-flow {item}
//   homebrew-spell-flow {item} (creates, adds, then casts it)
//   roll-initiative-btn {mode?} (the summary-bar button; records the
//     roll in the combat tracker) | fight-toggle {times?}
//   combat-start | combat-start-wait | combat-roll-own | combat-add-character
//   | combat-end | combat-roll-all | dm-roll-for-waiting {name}
//   combat-next {times?} | combat-reroll {name}
//   combat-add-manual {name, initiative, hpMax?, ac?} (foes are added
//     only in the DM Combat view now; the player sheet has no foe form)
//   fight-long-rest | fight-attack {index, mode?} | fight-zero-hp
//   party-hp-damage {amount} | party-hp-edit {value} | party-hp-switch {name}
//   dm-open | dm-add-foe {name, initiative?, hpMax?, ac?}
//   dm-foe-damage {name, initiative, hpMax, amount} | dm-foe-heal {...}
//   dm-party-damage {name, amount} | dm-next {times?} | dm-reroll-all {foe?}
//   dm-end {foe?} | dm-back {foe?} | dm-open-sheet {name}
//   dm-player-readonly {name, initiative, hpMax} (adds a foe, then
//   opens a player sheet to check the tracker is read-only for foes)
//   dm-jump-turn {name} | end-my-turn | not-my-turn {name}
//   down-end-turn | foe-turn-no-end {foe, character?}
//   (combat-next / combat-reroll / combat-add-manual / fight-attack /
//   dm-* start combat first if it is not already running, using c.dice
//   for the party initiative rolls in roster order.)
//   Map (group 'map', desktop + tablet only — phone out of scope):
//   map-ruler {from:[x,y], to:[x,y], viewport?, pointerType?}
//   map-ruler-zoom | map-drag-token {index, from, to, pointerType?,
//   viewport?, claim?, dm?} | map-drag-token-large | map-calibrate
//   {squares, drag:[x0,y0,x1,y1]} | map-ownership-other
//   map-ownership-dm | map-takeover | map-roundtrip (fakeCloud: true)
//   map-stale-check (fakeCloud + seed + cloudSeed) | map-two-browser
//   (twoBrowser: true) | map-image-check {file} | map-unlinked
//   map-live-hint (gap) | map-tablet-layout (viewport 820).
//   Bug-fix cases (28 Nov 2026): map-offset-render, map-offset-drop
//   (grid offset), map-drag-rerender (drag survives a re-render),
//   map-claim-second, map-claim-unclaim, map-claim-dm-two (one
//   character per browser), map-token-delete, map-edge-clamp,
//   map-pan-clamp, map-image-url (bad extension rejected).
//   Bug-fix cases (30 Nov 2026): map-claim-taken-over (identity panel
//   follows the live server token owner; Re-claim restores it),
//   rolls-bad-date (shared log never renders "Invalid Date"),
//   load-example (Corvum's pre-seeded log shows "No rolls yet").
//   Sync scenarios (runSyncCase in run.js): sync-status-readout (the
//   More-menu readout agrees with the fake cloud counters),
//   sync-roster-loading-local / sync-roster-loading-empty-cloud
//   (first paint "Loading your party…" clears to the real roster),
//   sync-last-roll-adopt (first adopt marks nothing; a later adopt
//   marks the roll). The local "Last roll" cases use the display /
//   roll-ability / load-example actions below.
//   A map case may carry fakeCloud: true (a shared in-memory /api/map
//   in the harness), seed: {localStorage key: value} (a browser
//   opening with stale local state), cloudSeed: a map object the fake
//   cloud already holds, cloudSeedRolls: a rolls object the fake cloud
//   already holds (stored verbatim — the fake cloud does NOT coerce
//   `at` or implement removeEntry), or twoBrowser: true (two sheets,
//   one cloud).
//   Expected fields dmDisplay / dmDisplayAbsent read the DM view text,
//   rosterDisplay / rosterDisplayAbsent read the roster text,
//   storedAbsent asserts the localStorage party file does NOT contain
//   a substring, rosterCount asserts the roster size, foeRerollAbsent
//   asserts no foe entry in the player tracker has a Re-roll button.
//   A case may also carry `party: [fixture, ...]` — extra characters
//   loaded after the main fixture, for the turn tracker.
//
// Expected fields:
//   total: diceLog[0].total (number, or '—' for cantrip casts)
//   label: substring of diceLog[0].label
//   detail: array of substrings of diceLog[0].detail
//   kind: diceLog[0].kind ('crit' | 'fumble' | '')
//   toast: array of substrings of the toast text
//   state: { 'dot.path': expectedValue } read from the character object
//   display: array of substrings that must appear in the rendered sheet
//   displayAbsent: array of substrings that must NOT appear
//   stored: substrings that must be in localStorage (party key) — what a
//     reload reads back; storedHomebrew: same for the homebrew key
//   logLengthDelta: expected change in diceLog length (0 = no new entry)
//   bonus: the rules-correct bonus for roll cases (engine cross-check)
//   expr: damage expression for damage cases (engine cross-check)
//   textareaHeight: {field, minPx} — the editing textarea's inline
//     height must be at least minPx (auto-grow check)
//   gap: true — the sheet does not support this at all; record as a GAP,
//        not a failure.
//   Map expected fields: mapState: { 'dot.path': value } read from the
//   live `map` object (or values the action stashed in
//   globalThis.__mapCase); mapDisplay / mapDisplayAbsent: substrings
//   of the Maps view text.

'use strict';

function fighter(over) {
  var base = {
    name: 'Test Fighter', level: 5, race: 'Human', className: 'Fighter',
    abilities: { str: 16, dex: 14, con: 14, int: 10, wis: 12, cha: 8 },
    saveProf: { str: true, con: true },
    skills: { ath: 1, prc: 1 },
    hp: { current: 44, max: 44, temp: 0 }, ac: 16, speed: 30, initMisc: 0,
    hitDice: { die: 10, total: 5, used: 0 }, deathSaves: { succ: 0, fail: 0 },
    attacks: [{ name: 'Longsword', bonus: 6, damage: '1d8+3', damageType: 'Slashing' }],
    spells: [], spellSlots: {}, spellcastingAbility: 'int',
    inventory: [], conditions: [],
  };
  return Object.assign(base, over || {});
}

function warlock(over) {
  var base = {
    name: 'Test Warlock', level: 5, race: 'Tiefling', className: 'Warlock',
    abilities: { str: 10, dex: 12, con: 14, int: 14, wis: 8, cha: 18 },
    saveProf: { cha: true, wis: true },
    skills: { arc: 1, dec: 1 },
    hp: { current: 32, max: 38, temp: 5 }, ac: 12, speed: 30, initMisc: 0,
    hitDice: { die: 8, total: 5, used: 1 }, deathSaves: { succ: 0, fail: 0 },
    attacks: [{ name: 'Eldritch Blast', ability: 'cha', bonus: 7, damage: '1d10+4', damageType: 'Force' }],
    spells: [
      { name: 'Eldritch Blast', level: 0, prepared: true },
      { name: 'Hex', level: 1, prepared: true },
      { name: 'Hunger of Hadar', level: 3, prepared: true },
    ],
    spellSlots: { 3: { max: 2, used: 1 } },
    spellcastingAbility: 'cha',
    inventory: [], conditions: [],
  };
  return Object.assign(base, over || {});
}

/* N filler characters for a full roster: the fixture counts as one,
   so fullRoster(49) + fighter() is a 50-character party at the
   server cap — one more upsert 400s with 'party is full'. */
function fullRoster(count) {
  var out = [];
  for (var i = 0; i < count; i++) {
    out.push(fighter({ name: 'Roster Hero ' + (i + 1) }));
  }
  return out;
}

function freshL1(over) {
  var base = {
    name: 'Test Hero', level: 1, race: 'Human', className: 'Fighter',
    abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
    saveProf: {}, skills: {},
    hp: { current: 10, max: 10, temp: 0 }, ac: 10, speed: 30, initMisc: 0,
    hitDice: { die: 10, total: 1, used: 0 }, deathSaves: { succ: 0, fail: 0 },
    attacks: [], spells: [], spellSlots: {}, spellcastingAbility: 'int',
    inventory: [], conditions: [], features: 'My custom note',
  };
  return Object.assign(base, over || {});
}

var D20 = function (face) { return { sides: 20, face: face }; };

function rogue(over) {
  var base = {
    name: 'Test Rogue', level: 5, race: 'Elf', className: 'Rogue',
    abilities: { str: 10, dex: 18, con: 12, int: 14, wis: 10, cha: 12 },
    saveProf: { dex: true, int: true },
    skills: { ste: 2, slt: 1 },
    hp: { current: 30, max: 30, temp: 0 }, ac: 15, speed: 30, initMisc: 0,
    hitDice: { die: 8, total: 5, used: 0 }, deathSaves: { succ: 0, fail: 0 },
    attacks: [{ name: 'Shortsword', bonus: 6, damage: '1d6+4', damageType: 'Piercing' }],
    spells: [], spellSlots: {}, spellcastingAbility: 'int',
    inventory: [], conditions: [],
  };
  return Object.assign(base, over || {});
}

// Long text shared by the longtext cases: 6 lines, 358 characters,
// 67 words. Collapsed, only the first 3 lines show; lines 4-6
// ("year tracking the dragon", "blue dragon") are hidden until
// Show more is tapped.
var LONG_NOTES = 'Line one of the backstory, setting the scene in the wilds.\n' +
  'Line two carries on, with the tribe and the long run.\n' +
  'Line three brings in the green dragon and the burning castle.\n' +
  'Line four follows the year tracking the dragon to the mountain.\n' +
  'Line five hides the four missing years and the blue dragon.\n' +
  'Line six ends with the bow, the flute and the single arrow.';
// Long Features text: 4 lines, 199 characters, 35 words. Collapsed,
// only the first 3 lines show; line 4 ("hidden verse") is hidden.
var LONG_FEATURES = 'Line one: Dark One\'s Blessing, temp HP on a kill.\n' +
  'Line two: Pact of the Tome, Book of Shadows.\n' +
  'Line three: Eldritch Adept, a borrowed invocation.\n' +
  'Line four: the hidden verse, only spoken at midnight.';

var CASES = [
  // ================= Ability modifiers =================
  { id: 'mod-str-8', group: 'ability-modifiers', name: 'STR 8 is -1: d20 12 -> 11',
    fixture: freshL1({ abilities: { str: 8, dex: 10, con: 10, int: 10, wis: 10, cha: 10 } }),
    action: { type: 'roll-ability', key: 'str' }, dice: [D20(12)], bonus: -1,
    expected: { total: 11, label: 'Strength check', detail: ['d20 12 - 1 Str = 11'], kind: '' } },
  { id: 'mod-str-20', group: 'ability-modifiers', name: 'STR 20 is +5: d20 10 -> 15',
    fixture: freshL1({ abilities: { str: 20, dex: 10, con: 10, int: 10, wis: 10, cha: 10 } }),
    action: { type: 'roll-ability', key: 'str' }, dice: [D20(10)], bonus: 5,
    expected: { total: 15, label: 'Strength check', detail: ['d20 10 + 5 Str = 15'], kind: '' } },
  { id: 'mod-str-1', group: 'ability-modifiers', name: 'STR 1 is -5: d20 10 -> 5',
    fixture: freshL1({ abilities: { str: 1, dex: 10, con: 10, int: 10, wis: 10, cha: 10 } }),
    action: { type: 'roll-ability', key: 'str' }, dice: [D20(10)], bonus: -5,
    expected: { total: 5, label: 'Strength check', detail: ['d20 10 - 5 Str = 5'], kind: '' } },
  { id: 'mod-dex-7', group: 'ability-modifiers', name: 'DEX 7 is -2: d20 14 -> 12',
    fixture: freshL1({ abilities: { str: 10, dex: 7, con: 10, int: 10, wis: 10, cha: 10 } }),
    action: { type: 'roll-ability', key: 'dex' }, dice: [D20(14)], bonus: -2,
    expected: { total: 12, label: 'Dexterity check', detail: ['d20 14 - 2 Dex = 12'], kind: '' } },
  { id: 'mod-int-15', group: 'ability-modifiers', name: 'INT 15 is +2: d20 9 -> 11',
    fixture: freshL1({ abilities: { str: 10, dex: 10, con: 10, int: 15, wis: 10, cha: 10 } }),
    action: { type: 'roll-ability', key: 'int' }, dice: [D20(9)], bonus: 2,
    expected: { total: 11, label: 'Intelligence check', detail: ['d20 9 + 2 Int = 11'], kind: '' } },
  { id: 'mod-wis-9-crit', group: 'ability-modifiers', name: 'WIS 9 is -1, natural 20 is a crit: d20 20 -> 19',
    fixture: freshL1({ abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 9, cha: 10 } }),
    action: { type: 'roll-ability', key: 'wis' }, dice: [D20(20)], bonus: -1,
    expected: { total: 19, label: 'Wisdom check', detail: ['d20 20 - 1 Wis = 19'], kind: 'crit' } },
  { id: 'mod-cha-13-fumble', group: 'ability-modifiers', name: 'CHA 13 is +1, natural 1 is a fumble: d20 1 -> 2',
    fixture: freshL1({ abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 13 } }),
    action: { type: 'roll-ability', key: 'cha' }, dice: [D20(1)], bonus: 1,
    expected: { total: 2, label: 'Charisma check', detail: ['d20 1 + 1 Cha = 2'], kind: 'fumble' } },
  { id: 'mod-con-30', group: 'ability-modifiers', name: 'CON 30 is +10: d20 5 -> 15',
    fixture: freshL1({ abilities: { str: 10, dex: 10, con: 30, int: 10, wis: 10, cha: 10 } }),
    action: { type: 'roll-ability', key: 'con' }, dice: [D20(5)], bonus: 10,
    expected: { total: 15, label: 'Constitution check', detail: ['d20 5 + 10 Con = 15'], kind: '' } },

  // ================= Proficiency by level =================
  // Athletics, STR 16 (+3), proficient. d20 10 every time.
  { id: 'pb-l1', group: 'proficiency', name: 'Level 1 proficiency is +2: 10 + 3 + 2 = 15',
    fixture: fighter({ level: 1 }), action: { type: 'roll-skill', key: 'ath' }, dice: [D20(10)], bonus: 5,
    expected: { total: 15, label: 'Athletics', detail: ['d20 10 + 3 Str + 2 Proficiency = 15'], kind: '' } },
  { id: 'pb-l4', group: 'proficiency', name: 'Level 4 proficiency is still +2: 15',
    fixture: fighter({ level: 4 }), action: { type: 'roll-skill', key: 'ath' }, dice: [D20(10)], bonus: 5,
    expected: { total: 15, label: 'Athletics', detail: ['d20 10 + 3 Str + 2 Proficiency = 15'], kind: '' } },
  { id: 'pb-l5', group: 'proficiency', name: 'Level 5 proficiency is +3: 10 + 3 + 3 = 16',
    fixture: fighter({ level: 5 }), action: { type: 'roll-skill', key: 'ath' }, dice: [D20(10)], bonus: 6,
    expected: { total: 16, label: 'Athletics', detail: ['d20 10 + 3 Str + 3 Proficiency = 16'], kind: '' } },
  { id: 'pb-l8', group: 'proficiency', name: 'Level 8 proficiency is still +3: 16',
    fixture: fighter({ level: 8 }), action: { type: 'roll-skill', key: 'ath' }, dice: [D20(10)], bonus: 6,
    expected: { total: 16, label: 'Athletics', detail: ['d20 10 + 3 Str + 3 Proficiency = 16'], kind: '' } },
  { id: 'pb-l9', group: 'proficiency', name: 'Level 9 proficiency is +4: 10 + 3 + 4 = 17',
    fixture: fighter({ level: 9 }), action: { type: 'roll-skill', key: 'ath' }, dice: [D20(10)], bonus: 7,
    expected: { total: 17, label: 'Athletics', detail: ['d20 10 + 3 Str + 4 Proficiency = 17'], kind: '' } },
  { id: 'pb-l13', group: 'proficiency', name: 'Level 13 proficiency is +5: 10 + 3 + 5 = 18',
    fixture: fighter({ level: 13 }), action: { type: 'roll-skill', key: 'ath' }, dice: [D20(10)], bonus: 8,
    expected: { total: 18, label: 'Athletics', detail: ['d20 10 + 3 Str + 5 Proficiency = 18'], kind: '' } },
  { id: 'pb-l17', group: 'proficiency', name: 'Level 17 proficiency is +6: 10 + 3 + 6 = 19',
    fixture: fighter({ level: 17 }), action: { type: 'roll-skill', key: 'ath' }, dice: [D20(10)], bonus: 9,
    expected: { total: 19, label: 'Athletics', detail: ['d20 10 + 3 Str + 6 Proficiency = 19'], kind: '' } },
  { id: 'pb-l20', group: 'proficiency', name: 'Level 20 proficiency is still +6: 19',
    fixture: fighter({ level: 20 }), action: { type: 'roll-skill', key: 'ath' }, dice: [D20(10)], bonus: 9,
    expected: { total: 19, label: 'Athletics', detail: ['d20 10 + 3 Str + 6 Proficiency = 19'], kind: '' } },

  // ================= Skills =================
  { id: 'skill-nonprof', group: 'skills', name: 'Perception, WIS 12, not proficient: d20 11 + 1 = 12',
    fixture: fighter({ skills: { ath: 1, prc: 0 } }),
    action: { type: 'roll-skill', key: 'prc' }, dice: [D20(11)], bonus: 1,
    expected: { total: 12, label: 'Perception', detail: ['d20 11 + 1 Wis = 12'], kind: '' } },
  { id: 'skill-prof', group: 'skills', name: 'Stealth, DEX 14, proficient, L5: d20 8 + 5 = 13',
    fixture: fighter({ skills: { ste: 1 } }),
    action: { type: 'roll-skill', key: 'ste' }, dice: [D20(8)], bonus: 5,
    expected: { total: 13, label: 'Stealth', detail: ['d20 8 + 2 Dex + 3 Proficiency = 13'], kind: '' } },
  { id: 'skill-expertise', group: 'skills', name: 'Arcana, INT 10, expertise, L5: d20 7 + 6 = 13',
    fixture: fighter({ skills: { arc: 2 } }),
    action: { type: 'roll-skill', key: 'arc' }, dice: [D20(7)], bonus: 6,
    expected: { total: 13, label: 'Arcana', detail: ['d20 7 + 6 Expertise = 13'], kind: '' } },
  { id: 'skill-neg', group: 'skills', name: 'Animal Handling, WIS 8, not proficient: d20 10 - 1 = 9',
    fixture: fighter({ abilities: { str: 16, dex: 14, con: 14, int: 10, wis: 8, cha: 8 }, skills: {} }),
    action: { type: 'roll-skill', key: 'ani' }, dice: [D20(10)], bonus: -1,
    expected: { total: 9, label: 'Animal Handling', detail: ['d20 10 - 1 Wis = 9'], kind: '' } },
  { id: 'skill-expertise-l1', group: 'skills', name: 'Sleight of Hand, DEX 14, expertise, L1: d20 12 + 6 = 18',
    fixture: fighter({ level: 1, skills: { slt: 2 } }),
    action: { type: 'roll-skill', key: 'slt' }, dice: [D20(12)], bonus: 6,
    expected: { total: 18, label: 'Sleight of Hand', detail: ['d20 12 + 2 Dex + 4 Expertise = 18'], kind: '' } },
  { id: 'skill-prof-cycle', group: 'skills', name: 'Proficiency dot cycles none -> proficient -> expertise -> none',
    fixture: fighter({ skills: { prc: 0 } }),
    action: { type: 'skill-prof-cycle', key: 'prc', times: 3 }, dice: [],
    expected: { state: { 'skills.prc': 0 } } },

  // ================= Saving throws =================
  { id: 'save-prof', group: 'saves', name: 'CON save, CON 14, proficient, L5: d20 13 + 5 = 18',
    fixture: fighter(), action: { type: 'roll-save', key: 'con' }, dice: [D20(13)], bonus: 5,
    expected: { total: 18, label: 'Constitution save', detail: ['d20 13 + 2 Con + 3 Proficiency = 18'], kind: '' } },
  { id: 'save-nonprof', group: 'saves', name: 'DEX save, DEX 14, not proficient: d20 9 + 2 = 11',
    fixture: fighter(), action: { type: 'roll-save', key: 'dex' }, dice: [D20(9)], bonus: 2,
    expected: { total: 11, label: 'Dexterity save', detail: ['d20 9 + 2 Dex = 11'], kind: '' } },
  { id: 'save-prof-l9', group: 'saves', name: 'WIS save, WIS 16, proficient, L9: d20 6 + 7 = 13',
    fixture: fighter({ level: 9, abilities: { str: 16, dex: 14, con: 14, int: 10, wis: 16, cha: 8 }, saveProf: { wis: true } }),
    action: { type: 'roll-save', key: 'wis' }, dice: [D20(6)], bonus: 7,
    expected: { total: 13, label: 'Wisdom save', detail: ['d20 6 + 3 Wis + 4 Proficiency = 13'], kind: '' } },
  { id: 'save-neg', group: 'saves', name: 'CHA save, CHA 8, not proficient: d20 15 - 1 = 14',
    fixture: fighter(), action: { type: 'roll-save', key: 'cha' }, dice: [D20(15)], bonus: -1,
    expected: { total: 14, label: 'Charisma save', detail: ['d20 15 - 1 Cha = 14'], kind: '' } },
  { id: 'rollmode-reset-save-dis', group: 'saves', name: 'Disadvantage Wisdom save [7, 18] keeps 7: 7 + 1 = 8 — and the toggle resets to Normal afterwards',
    fixture: fighter(), action: { type: 'roll-save', key: 'wis', mode: 'dis' }, dice: [D20(7), D20(18)], bonus: 1,
    expected: { total: 8, label: 'Wisdom save', detail: ['d20 7, 18', 'kept 7', '+ 1 Wis = 8'], kind: '', rollMode: 'normal' } },

  // ================= Weapon attacks =================
  { id: 'atk-normal', group: 'weapon-attacks', name: 'Longsword +6, d20 12 -> 18',
    fixture: fighter(), action: { type: 'attack', index: 0 }, dice: [D20(12)], bonus: 6,
    expected: { total: 18, label: 'Longsword attack', detail: ['d20 12 + 3 Str + 3 Proficiency = 18'], kind: '' } },
  { id: 'atk-adv', group: 'weapon-attacks', name: 'Advantage [7, 18] keeps 18: 18 + 6 = 24',
    fixture: fighter(), action: { type: 'attack', index: 0, mode: 'adv' }, dice: [D20(7), D20(18)], bonus: 6,
    expected: { total: 24, label: 'Longsword attack', detail: ['d20 7, 18', 'kept 18', '+ 3 Str + 3 Proficiency = 24'], kind: '' } },
  { id: 'rollmode-reset-attack-adv', group: 'weapon-attacks', name: 'Advantage attack [7, 18] keeps 18 (24) — and the toggle resets to Normal afterwards',
    fixture: fighter(), action: { type: 'attack', index: 0, mode: 'adv' }, dice: [D20(7), D20(18)], bonus: 6,
    expected: { total: 24, label: 'Longsword attack', detail: ['d20 7, 18', 'kept 18', '+ 3 Str + 3 Proficiency = 24'], kind: '', rollMode: 'normal' } },
  { id: 'rollmode-reset-normal', group: 'weapon-attacks', name: 'Normal attack stays Normal: d20 12 + 6 = 18, toggle still on Normal',
    fixture: fighter(), action: { type: 'attack', index: 0 }, dice: [D20(12)], bonus: 6,
    expected: { total: 18, label: 'Longsword attack', detail: ['d20 12 + 3 Str + 3 Proficiency = 18'], kind: '', rollMode: 'normal' } },
  { id: 'atk-dis', group: 'weapon-attacks', name: 'Disadvantage [7, 18] keeps 7: 7 + 6 = 13',
    fixture: fighter(), action: { type: 'attack', index: 0, mode: 'dis' }, dice: [D20(7), D20(18)], bonus: 6,
    expected: { total: 13, label: 'Longsword attack', detail: ['d20 7, 18', 'kept 7', '+ 3 Str + 3 Proficiency = 13'], kind: '' } },
  { id: 'atk-crit', group: 'weapon-attacks', name: 'Natural 20 is a crit: 20 + 6 = 26',
    fixture: fighter(), action: { type: 'attack', index: 0 }, dice: [D20(20)], bonus: 6,
    expected: { total: 26, label: 'Longsword attack', detail: ['d20 20 + 3 Str + 3 Proficiency = 26'], kind: 'crit' } },
  { id: 'atk-nat1', group: 'weapon-attacks', name: 'Natural 1 is a fumble: 1 + 6 = 7',
    fixture: fighter(), action: { type: 'attack', index: 0 }, dice: [D20(1)], bonus: 6,
    expected: { total: 7, label: 'Longsword attack', detail: ['d20 1 + 3 Str + 3 Proficiency = 7'], kind: 'fumble' } },
  { id: 'atk-adv-crit', group: 'weapon-attacks', name: 'Advantage [20, 3] keeps 20: still a crit, 26',
    fixture: fighter(), action: { type: 'attack', index: 0, mode: 'adv' }, dice: [D20(20), D20(3)], bonus: 6,
    expected: { total: 26, label: 'Longsword attack', detail: ['kept 20'], kind: 'crit' } },
  { id: 'atk-dis-nocrit', group: 'weapon-attacks', name: 'Disadvantage [20, 3] keeps 3: NOT a crit, 3 + 6 = 9',
    fixture: fighter(), action: { type: 'attack', index: 0, mode: 'dis' }, dice: [D20(20), D20(3)], bonus: 6,
    expected: { total: 9, label: 'Longsword attack', detail: ['kept 3'], kind: '' } },
  { id: 'atk-finesse', group: 'weapon-attacks', name: 'Rapier (finesse, DEX 16) +6, d20 11 -> 17',
    fixture: fighter({ attacks: [{ name: 'Rapier', bonus: 6, damage: '1d8+3', damageType: 'Piercing' }] }),
    action: { type: 'attack', index: 0 }, dice: [D20(11)], bonus: 6,
    expected: { total: 17, label: 'Rapier attack', detail: ['d20 11 + 3 Str + 3 Proficiency = 17'], kind: '' } },
  { id: 'atk-ranged', group: 'weapon-attacks', name: 'Longbow (ranged, DEX 14) +5, d20 14 -> 19',
    fixture: fighter({ attacks: [{ name: 'Longbow', bonus: 5, damage: '1d8+2', damageType: 'Piercing' }] }),
    action: { type: 'attack', index: 0 }, dice: [D20(14)], bonus: 5,
    expected: { total: 19, label: 'Longbow attack', detail: ['d20 14 + 2 Dex + 3 Proficiency = 19'], kind: '' } },
  { id: 'atk-spell', group: 'weapon-attacks', name: 'Eldritch Blast spell attack +7, d20 12 -> 19',
    fixture: warlock(), action: { type: 'attack', index: 0 }, dice: [D20(12)], bonus: 7,
    expected: { total: 19, label: 'Eldritch Blast attack', detail: ['d20 12 + 4 Cha + 3 Proficiency = 19'], kind: '' } },
  { id: 'atk-zero', group: 'weapon-attacks', name: 'Unarmed Strike +0, d20 10 -> 10',
    fixture: fighter({ attacks: [{ name: 'Unarmed Strike', bonus: 0, damage: '1', damageType: 'Bludgeoning' }] }),
    action: { type: 'attack', index: 0 }, dice: [D20(10)], bonus: 0,
    expected: { total: 10, label: 'Unarmed Strike attack', detail: ['d20 10 = 10'], kind: '' } },
  { id: 'atk-neg', group: 'weapon-attacks', name: 'Attack bonus -1 (STR 8), d20 10 -> 9',
    fixture: fighter({ attacks: [{ name: 'Club', bonus: -1, damage: '1d4-1', damageType: 'Bludgeoning' }] }),
    action: { type: 'attack', index: 0 }, dice: [D20(10)], bonus: -1,
    expected: { total: 9, label: 'Club attack', detail: ['d20 10 - 1 Attack bonus = 9'], kind: '' } },
  { id: 'atk-magic', group: 'weapon-attacks', name: 'Magic weapon, stored magic +1 and prof: d20 14 + 2 Dex + 3 Proficiency + 1 Magic weapon = 20',
    fixture: fighter({ attacks: [{ name: 'Shortsword, +1', ability: 'dex', bonus: 6, damage: '1d6+3', damageType: 'Piercing', magic: 1, prof: true }] }),
    action: { type: 'attack', index: 0 }, dice: [D20(14)], bonus: 6,
    expected: { total: 20, label: 'Shortsword, +1 attack', detail: ['d20 14 + 2 Dex + 3 Proficiency + 1 Magic weapon = 20'], kind: '' } },

  // ================= Damage =================
  { id: 'dmg-normal', group: 'damage', name: 'Longsword 1d8+3, rolled 5 -> 8',
    fixture: fighter(), action: { type: 'damage', index: 0 }, dice: [{ sides: 8, face: 5 }], expr: '1d8+3',
    expected: { total: 8, label: 'Longsword damage', detail: ['1d8: 5 + 3 Str = 8', 'Slashing'], kind: '' } },
  { id: 'dmg-crit', group: 'damage', name: 'Crit 1d8+3, rolled 5+3 -> 11 (mod once)',
    fixture: fighter(), action: { type: 'damage', index: 0, crit: true }, dice: [{ sides: 8, face: 5 }, { sides: 8, face: 3 }], expr: '1d8+3',
    expected: { total: 11, label: 'Longsword crit damage', detail: ['CRITICAL', '2d8: 5 + 3 + 3 Str = 11'], kind: 'crit' } },
  { id: 'dmg-2d6', group: 'damage', name: 'Greatsword 2d6+3, rolled 4+2 -> 9',
    fixture: fighter({ attacks: [{ name: 'Greatsword', bonus: 6, damage: '2d6+3', damageType: 'Slashing' }] }),
    action: { type: 'damage', index: 0 }, dice: [{ sides: 6, face: 4 }, { sides: 6, face: 2 }], expr: '2d6+3',
    expected: { total: 9, label: 'Greatsword damage', detail: ['2d6: 4 + 2 + 3 Str = 9'], kind: '' } },
  { id: 'dmg-2d6-crit', group: 'damage', name: 'Crit 2d6+3, rolled 4+2+6+1 -> 16 (mod once)',
    fixture: fighter({ attacks: [{ name: 'Greatsword', bonus: 6, damage: '2d6+3', damageType: 'Slashing' }] }),
    action: { type: 'damage', index: 0, crit: true }, dice: [{ sides: 6, face: 4 }, { sides: 6, face: 2 }, { sides: 6, face: 6 }, { sides: 6, face: 1 }], expr: '2d6+3',
    expected: { total: 16, label: 'Greatsword crit damage', detail: ['CRITICAL', '4d6: 4 + 2 + 6 + 1 + 3 Str = 16'], kind: 'crit' } },
  { id: 'dmg-flat', group: 'damage', name: 'Unarmed Strike damage "1" -> 1, no dice rolled',
    fixture: fighter({ attacks: [{ name: 'Unarmed Strike', bonus: 0, damage: '1', damageType: 'Bludgeoning' }] }),
    action: { type: 'damage', index: 0 }, dice: [], expr: '1',
    expected: { total: 1, label: 'Unarmed Strike damage', detail: ['1 Bludgeoning'], kind: '' } },
  { id: 'dmg-no-mod-string', group: 'damage', name: 'Damage string "1d8" with no mod: rules say 1d8+3 = 9 on a 6',
    fixture: fighter({ attacks: [{ name: 'Longsword', bonus: 6, damage: '1d8', damageType: 'Slashing' }] }),
    action: { type: 'damage', index: 0 }, dice: [{ sides: 8, face: 6 }], expr: '1d8+3',
    expected: { total: 9, label: 'Longsword damage', detail: ['1d8: 6 + 3 Str = 9'], kind: '' } },
  { id: 'dmg-max', group: 'damage', name: 'Longsword 1d8+3, rolled 8 -> 11',
    fixture: fighter(), action: { type: 'damage', index: 0 }, dice: [{ sides: 8, face: 8 }], expr: '1d8+3',
    expected: { total: 11, label: 'Longsword damage', detail: ['1d8: 8 + 3 Str = 11'], kind: '' } },
  { id: 'dmg-min', group: 'damage', name: 'Longsword 1d8+3, rolled 1 -> 4',
    fixture: fighter(), action: { type: 'damage', index: 0 }, dice: [{ sides: 8, face: 1 }], expr: '1d8+3',
    expected: { total: 4, label: 'Longsword damage', detail: ['1d8: 1 + 3 Str = 4'], kind: '' } },
  { id: 'dmg-crit-mod-once', group: 'damage', name: 'Crit 1d8+3, rolled 8+8 -> 19, NOT 22 (mod once, not doubled)',
    fixture: fighter(), action: { type: 'damage', index: 0, crit: true }, dice: [{ sides: 8, face: 8 }, { sides: 8, face: 8 }], expr: '1d8+3',
    expected: { total: 19, label: 'Longsword crit damage', detail: ['2d8: 8 + 8 + 3 Str = 19'], kind: 'crit' } },
  { id: 'dmg-magic', group: 'damage', name: 'Magic weapon damage names the magic bonus: 1d6+3, rolled 4 -> 7 (Dex +2, magic +1)',
    fixture: fighter({ attacks: [{ name: 'Shortsword, +1', ability: 'dex', bonus: 6, damage: '1d6+3', damageType: 'Piercing', magic: 1, prof: true }] }),
    action: { type: 'damage', index: 0 }, dice: [{ sides: 6, face: 4 }], expr: '1d6+3',
    expected: { total: 7, label: 'Shortsword, +1 damage', detail: ['1d6: 4 + 2 Dex + 1 Magic weapon = 7', 'Piercing'], kind: '' } },

  // ================= Spell casting =================
  { id: 'cast-cantrip', group: 'spell-casting', name: 'Casting a cantrip spends no slot',
    fixture: warlock(), action: { type: 'cast', index: 0 }, dice: [],
    expected: { total: '—', label: 'Eldritch Blast (cantrip)', detail: ['no slot needed'],
      state: { 'spellSlots.3.used': 1 } } },
  { id: 'cast-leveled', group: 'spell-casting', name: 'Casting Hunger of Hadar spends a level 3 slot (1 -> 2)',
    fixture: warlock(), action: { type: 'cast', index: 2 }, dice: [],
    expected: { total: 'Cast', label: 'Hunger of Hadar', detail: ['Spent a level 3 slot (0 left)'],
      state: { 'spellSlots.3.used': 2 } } },
  { id: 'cast-no-slot', group: 'spell-casting', name: 'No level 3 slots left: cast is refused, slot count unchanged, no log entry',
    fixture: warlock({ spellSlots: { 3: { max: 2, used: 2 } } }),
    action: { type: 'cast', index: 2 }, dice: [],
    expected: { toast: ['No slot', 'No level 3 spell slots available'], state: { 'spellSlots.3.used': 2 }, logLengthDelta: 0 } },
  { id: 'cast-slot-toggle-spend', group: 'spell-casting', name: 'Tapping a level 3 slot pip spends it (used 1 -> 2)',
    fixture: warlock(), action: { type: 'slot-toggle', level: 3, index: 1 }, dice: [],
    expected: { state: { 'spellSlots.3.used': 2 } } },
  { id: 'cast-slot-toggle-recover', group: 'spell-casting', name: 'Tapping a spent level 3 slot pip recovers it (used 2 -> 1)',
    fixture: warlock({ spellSlots: { 3: { max: 2, used: 2 } } }),
    action: { type: 'slot-toggle', level: 3, index: 1 }, dice: [],
    expected: { state: { 'spellSlots.3.used': 1 } } },
  { id: 'spell-dc-display', group: 'spell-casting', name: 'Spell DC 15 and attack +7 for CHA 18, level 5 (8+3+4, 3+4)',
    fixture: warlock(), action: { type: 'display' }, dice: [],
    expected: { display: ['DC 15', 'attack +7'] } },
  { id: 'spell-dc-display-l1', group: 'spell-casting', name: 'Spell DC 13 and attack +5 for INT 16, level 1 (8+2+3, 2+3)',
    fixture: freshL1({ className: 'Wizard', abilities: { str: 8, dex: 14, con: 12, int: 16, wis: 12, cha: 10 }, spellcastingAbility: 'int',
      spells: [{ name: 'Fireball', level: 3, prepared: true }] }),
    action: { type: 'display' }, dice: [],
    expected: { display: ['DC 13', 'attack +5'] } },
  { id: 'spells-grouped', group: 'spell-casting', name: 'Spells grouped by level: Cantrips, Level 1 (no slots), Level 3 (1 of 2 left)',
    fixture: warlock(), action: { type: 'display', tab: 'spells' }, dice: [],
    expected: { spellGroups: ['Cantrips', 'Level 1 — no slots', 'Level 3 — 1 of 2 slots left'],
      display: ['Eldritch Blast', 'Hex', 'Hunger of Hadar', 'Spellcasting'],
      panelOrder: { panel: 'spells', pairs: [['Cantrips', 'Level 1 — no slots'], ['Level 1 — no slots', 'Level 3 — 1 of 2 slots left']] } } },
  { id: 'spells-grouped-cast', group: 'spell-casting', name: 'Casting Hex from its Level 1 group spends a level 1 slot and the header count updates (2 -> 1 left)',
    fixture: warlock({ spellSlots: { 1: { max: 2, used: 0 }, 3: { max: 2, used: 1 } } }),
    action: { type: 'cast', index: 1 }, dice: [],
    expected: { total: 'Cast', label: 'Hex', detail: ['Spent a level 1 slot (1 left)'],
      state: { 'spellSlots.1.used': 1 }, logLengthDelta: 1,
      spellGroups: ['Cantrips', 'Level 1 — 1 of 2 slots left', 'Level 3 — 1 of 2 slots left'] } },

  // ================= Hit points =================
  { id: 'hp-damage', group: 'hit-points', name: 'Damage 10 from 32/38 -> 22',
    fixture: warlock({ hp: { current: 32, max: 38, temp: 0 } }),
    action: { type: 'hp-damage', amount: 10 }, dice: [],
    expected: { state: { 'hp.current': 22, 'hp.temp': 0 } } },
  { id: 'hp-damage-temp', group: 'hit-points', name: 'Damage 10 with 5 temp HP: temp absorbs 5, HP 32 -> 27',
    fixture: warlock(), action: { type: 'hp-damage', amount: 10 }, dice: [],
    expected: { state: { 'hp.current': 27, 'hp.temp': 0 } } },
  { id: 'hp-damage-temp-absorbs-all', group: 'hit-points', name: 'Damage 3 with 5 temp HP: temp 5 -> 2, HP untouched',
    fixture: warlock(), action: { type: 'hp-damage', amount: 3 }, dice: [],
    expected: { state: { 'hp.current': 32, 'hp.temp': 2 } } },
  { id: 'hp-damage-to-zero', group: 'hit-points', name: 'Damage 12 from 5 HP -> 0, never negative',
    fixture: warlock({ hp: { current: 5, max: 38, temp: 0 } }),
    action: { type: 'hp-damage', amount: 12 }, dice: [],
    expected: { state: { 'hp.current': 0, 'hp.temp': 0 } } },
  { id: 'hp-heal', group: 'hit-points', name: 'Heal 10 from 20/38 -> 30',
    fixture: warlock({ hp: { current: 20, max: 38, temp: 0 } }),
    action: { type: 'hp-heal', amount: 10 }, dice: [],
    expected: { state: { 'hp.current': 30 } } },
  { id: 'hp-overheal', group: 'hit-points', name: 'Heal 10 from 35/38 caps at 38',
    fixture: warlock({ hp: { current: 35, max: 38, temp: 0 } }),
    action: { type: 'hp-heal', amount: 10 }, dice: [],
    expected: { state: { 'hp.current': 38 } } },
  { id: 'hp-heal-from-zero', group: 'hit-points', name: 'Heal 5 from 0 HP -> 5 and death saves cleared',
    fixture: warlock({ hp: { current: 0, max: 38, temp: 0 }, deathSaves: { succ: 2, fail: 1 } }),
    action: { type: 'hp-heal', amount: 5 }, dice: [],
    expected: { state: { 'hp.current': 5, 'deathSaves.succ': 0, 'deathSaves.fail': 0 } } },
  { id: 'hp-damage-temp-exact', group: 'hit-points', name: 'Damage 5 with exactly 5 temp HP: temp 0, HP untouched',
    fixture: warlock(), action: { type: 'hp-damage', amount: 5 }, dice: [],
    expected: { state: { 'hp.current': 32, 'hp.temp': 0 } } },

  // ================= Death saves =================
  { id: 'ds-success', group: 'death-saves', name: 'Death save 15 -> one success',
    fixture: warlock({ hp: { current: 0, max: 38, temp: 0 } }),
    action: { type: 'death-save' }, dice: [D20(15)],
    expected: { total: 15, label: 'Death save', detail: ['Success (1/3)'], kind: '',
      state: { 'deathSaves.succ': 1, 'deathSaves.fail': 0 } } },
  { id: 'ds-failure', group: 'death-saves', name: 'Death save 5 -> one failure',
    fixture: warlock({ hp: { current: 0, max: 38, temp: 0 } }),
    action: { type: 'death-save' }, dice: [D20(5)],
    expected: { total: 5, label: 'Death save', detail: ['Failure (1/3)'], kind: '',
      state: { 'deathSaves.succ': 0, 'deathSaves.fail': 1 } } },
  { id: 'ds-nat20', group: 'death-saves', name: 'Death save natural 20 -> back up with 1 HP, saves cleared',
    fixture: warlock({ hp: { current: 0, max: 38, temp: 0 }, deathSaves: { succ: 1, fail: 2 } }),
    action: { type: 'death-save' }, dice: [D20(20)],
    expected: { total: 20, label: 'Death save', detail: ['Natural 20'], kind: 'crit',
      state: { 'hp.current': 1, 'deathSaves.succ': 0, 'deathSaves.fail': 0 } } },
  { id: 'ds-nat1', group: 'death-saves', name: 'Death save natural 1 -> two failures',
    fixture: warlock({ hp: { current: 0, max: 38, temp: 0 } }),
    action: { type: 'death-save' }, dice: [D20(1)],
    expected: { total: 1, label: 'Death save', detail: ['Natural 1'], kind: 'fumble',
      state: { 'deathSaves.succ': 0, 'deathSaves.fail': 2 } } },

  // ================= Rests =================
  { id: 'short-rest', group: 'rests', name: 'Short rest: spend a d8 hit die, rolled 6 + CON 2 = heal 8 (20 -> 28)',
    fixture: warlock({ hp: { current: 20, max: 38, temp: 0 } }),
    action: { type: 'short-rest' }, dice: [{ sides: 8, face: 6 }],
    expected: { total: 8, label: 'Short rest', detail: ['Rolled 6 + CON +2', 'healed 8 HP'], kind: '',
      state: { 'hp.current': 28, 'hitDice.used': 2 } } },
  { id: 'short-rest-cap', group: 'rests', name: 'Short rest heal caps at max HP: 36 + 10 -> 38, log total is 2 healed',
    fixture: warlock({ hp: { current: 36, max: 38, temp: 0 } }),
    action: { type: 'short-rest' }, dice: [{ sides: 8, face: 8 }],
    expected: { total: 2, label: 'Short rest', detail: ['healed 2 HP'], kind: '',
      state: { 'hp.current': 38, 'hitDice.used': 2 } } },
  { id: 'short-rest-no-dice', group: 'rests', name: 'Short rest with no hit dice left is refused',
    fixture: warlock({ hp: { current: 20, max: 38, temp: 0 }, hitDice: { die: 8, total: 5, used: 5 } }),
    action: { type: 'short-rest' }, dice: [],
    expected: { toast: ['Short rest', 'No hit dice left'], state: { 'hp.current': 20, 'hitDice.used': 5 } } },
  { id: 'long-rest', group: 'rests', name: 'Long rest: full HP, temp gone, slots recovered, 2 hit dice regained, death saves cleared',
    fixture: warlock({ hp: { current: 20, max: 38, temp: 5 }, deathSaves: { succ: 1, fail: 1 },
      hitDice: { die: 8, total: 5, used: 4 }, spellSlots: { 3: { max: 2, used: 2 } } }),
    action: { type: 'long-rest' }, dice: [],
    expected: { total: 'Full HP', label: 'Long rest', detail: ['HP restored', 'regained 2 hit dice'],
      state: { 'hp.current': 38, 'hp.temp': 0, 'spellSlots.3.used': 0, 'hitDice.used': 2,
        'deathSaves.succ': 0, 'deathSaves.fail': 0 } } },
  { id: 'long-rest-full', group: 'rests', name: 'Long rest at full HP still recovers slots and hit dice',
    fixture: warlock({ hp: { current: 38, max: 38, temp: 0 }, hitDice: { die: 8, total: 5, used: 3 },
      spellSlots: { 3: { max: 2, used: 2 } } }),
    action: { type: 'long-rest' }, dice: [],
    expected: { state: { 'hp.current': 38, 'spellSlots.3.used': 0, 'hitDice.used': 1 } } },

  // ================= Inventory / encumbrance =================
  { id: 'enc-total', group: 'inventory-encumbrance', name: 'Carrying total is the sum of qty x weight: 33 lb',
    fixture: warlock({ inventory: [
      { name: 'Dagger', qty: 1, weight: 1 }, { name: 'Leather armour', qty: 1, weight: 10 },
      { name: 'Component pouch', qty: 1, weight: 2 }, { name: "Explorer's Pack", qty: 1, weight: 0 },
      { name: 'Potion of Healing', qty: 2, weight: 1 }, { name: 'Rope, hempen (50 ft)', qty: 1, weight: 10 },
      { name: 'Torch', qty: 5, weight: 1 }, { name: 'Book of Shadows', qty: 1, weight: 3 } ] }),
    action: { type: 'display', tab: 'inventory' }, dice: [],
    expected: { display: ['Carrying 33 lb'] } },
  { id: 'enc-capacity', group: 'inventory-encumbrance', name: 'Carry capacity is STR x 15: STR 16 -> 240 lb',
    fixture: fighter({ inventory: [{ name: 'Stone', qty: 1, weight: 1 }] }),
    action: { type: 'display', tab: 'inventory' }, dice: [],
    expected: { display: ['240 lb capacity'] } },
  { id: 'enc-over', group: 'inventory-encumbrance', name: 'Over capacity (STR 8 = 120 lb, carrying 130 lb) shows encumbered',
    fixture: fighter({ abilities: { str: 8, dex: 14, con: 14, int: 10, wis: 12, cha: 8 },
      inventory: [{ name: 'Anvil', qty: 1, weight: 130 }] }),
    action: { type: 'display', tab: 'inventory' }, dice: [],
    expected: { display: ['Carrying 130 lb', 'encumbered'] } },
  { id: 'enc-qty', group: 'inventory-encumbrance', name: 'Quantity multiplies weight: 5 torches at 1 lb + rope 10 lb + longsword 3 lb = 18 lb',
    fixture: fighter({ inventory: [
      { name: 'Torch', qty: 5, weight: 1 }, { name: 'Rope, hempen (50 ft)', qty: 1, weight: 10 },
      { name: 'Longsword', qty: 1, weight: 3 } ] }),
    action: { type: 'display', tab: 'inventory' }, dice: [],
    expected: { display: ['Carrying 18 lb'] } },
  { id: 'picker-add', group: 'inventory-encumbrance', name: 'Inventory picker: search "rope", add Rope, hempen (50 ft) -> 1 x 10 lb',
    fixture: warlock({ inventory: [] }),
    action: { type: 'picker-add', search: 'rope', name: 'Rope, hempen (50 ft)' }, dice: [],
    expected: { toast: ['Added to inventory', 'Rope, hempen (50 ft)'],
      state: { 'inventory.0.name': 'Rope, hempen (50 ft)', 'inventory.0.qty': 1, 'inventory.0.weight': 10 } } },

  // ================= Initiative / passives =================
  { id: 'init-roll', group: 'initiative-passives', name: 'Initiative is DEX mod: DEX 14, d20 13 -> 15',
    fixture: fighter(), action: { type: 'roll-initiative' }, dice: [D20(13)], bonus: 2,
    expected: { total: 15, label: 'Initiative', detail: ['d20 13 + 2 Dex = 15'], kind: '' } },
  { id: 'init-misc', group: 'initiative-passives', name: 'Initiative adds the misc bonus: DEX 12 (+1) + 2, d20 10 -> 13',
    fixture: fighter({ abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 12, cha: 8 }, initMisc: 2 }),
    action: { type: 'roll-initiative' }, dice: [D20(10)], bonus: 3,
    expected: { total: 13, label: 'Initiative', detail: ['d20 10 + 1 Dex + 2 Misc = 13'], kind: '' } },
  { id: 'passive-perc', group: 'initiative-passives', name: 'Passive Perception is 10 + Perception: WIS 12, proficient, L5 -> 14',
    fixture: fighter(), action: { type: 'display' }, dice: [],
    expected: { display: ['Passive Perc. 14'] } },
  { id: 'passive-inv-ins', group: 'initiative-passives', name: 'Passive Investigation 13 (INT 10 + PB 3) and Insight 11 (WIS 12, not proficient)',
    fixture: fighter({ skills: { inv: 1, ins: 0 } }),
    action: { type: 'display' }, dice: [],
    expected: { display: ['Passive Investigation 13', 'Passive Insight 11'] } },

  // ================= Reference adds =================
  { id: 'ref-weapon-bonus', group: 'reference-adds', name: 'Reference Longsword: attack bonus is prof + STR (L5, STR 16) = +6',
    fixture: fighter({ attacks: [] }), action: { type: 'reference-add-weapon', name: 'Longsword' }, dice: [],
    expected: { state: { 'attacks.0.name': 'Longsword', 'attacks.0.bonus': 6, 'attacks.0.damageType': 'Slashing' } } },
  { id: 'ref-weapon-damage', group: 'reference-adds', name: 'Reference Longsword: damage string must carry the STR mod — "1d8+3"',
    fixture: fighter({ attacks: [] }), action: { type: 'reference-add-weapon', name: 'Longsword' }, dice: [],
    expected: { state: { 'attacks.0.damage': '1d8+3' } } },
  { id: 'ref-weapon-rapier', group: 'reference-adds', name: 'Reference Rapier (finesse, DEX 16 > STR 10): bonus +6 from DEX',
    fixture: fighter({ attacks: [] }), action: { type: 'reference-add-weapon', name: 'Rapier' }, dice: [],
    expected: { state: { 'attacks.0.name': 'Rapier', 'attacks.0.bonus': 6 } } },
  { id: 'ref-weapon-longbow', group: 'reference-adds', name: 'Reference Longbow (ranged, DEX 14): bonus +5 from DEX',
    fixture: fighter({ attacks: [] }), action: { type: 'reference-add-weapon', name: 'Longbow' }, dice: [],
    expected: { state: { 'attacks.0.name': 'Longbow', 'attacks.0.bonus': 5 } } },
  { id: 'ref-armour-chainmail', group: 'reference-adds', name: 'Reference Chain mail (flat AC 16) sets AC to 16',
    fixture: fighter({ ac: 10 }), action: { type: 'reference-add-armour', name: 'Chain mail' }, dice: [],
    expected: { state: { 'ac': 16 } } },
  { id: 'ref-armour-shield', group: 'reference-adds', name: 'Reference Shield adds +2 to AC (10 -> 12)',
    fixture: fighter({ ac: 10 }), action: { type: 'reference-add-armour', name: 'Shield' }, dice: [],
    expected: { state: { 'ac': 12 } } },
  { id: 'ref-armour-leather-gap', group: 'reference-adds', name: 'Reference Leather armour: AC is "11 + Dex" — Dex 14 (+2) gives AC 13',
    fixture: fighter({ ac: 10 }), action: { type: 'reference-add-armour', name: 'Leather' }, dice: [],
    expected: { state: { 'ac': 13 } } },
  { id: 'ref-armour-studded', group: 'reference-adds', name: 'Reference Studded leather (Light): Dex 16 (+3) gives AC 15',
    fixture: fighter({ ac: 10, abilities: { str: 16, dex: 16, con: 14, int: 10, wis: 12, cha: 8 } }), action: { type: 'reference-add-armour', name: 'Studded leather' }, dice: [],
    expected: { state: { 'ac': 15 } } },
  { id: 'ref-armour-halfplate', group: 'reference-adds', name: 'Reference Half plate (Medium): Dex 18 (+4) capped at +2 gives AC 17',
    fixture: fighter({ ac: 10, abilities: { str: 16, dex: 18, con: 14, int: 10, wis: 12, cha: 8 } }), action: { type: 'reference-add-armour', name: 'Half plate' }, dice: [],
    expected: { state: { 'ac': 17 } } },
  { id: 'ref-armour-chainmail-dex', group: 'reference-adds', name: 'Reference Chain mail (Heavy): Dex 16 adds nothing, AC 16',
    fixture: fighter({ ac: 10, abilities: { str: 16, dex: 16, con: 14, int: 10, wis: 12, cha: 8 } }), action: { type: 'reference-add-armour', name: 'Chain mail' }, dice: [],
    expected: { state: { 'ac': 16 } } },
  { id: 'ref-armour-leather-shield', group: 'reference-adds', name: 'Leather then Shield: AC 13 + 2 = 15',
    fixture: fighter({ ac: 10 }), action: { type: 'reference-add-armour-twice', first: 'Leather', second: 'Shield' }, dice: [],
    expected: { state: { 'ac': 15 } } },
  { id: 'ref-armour-shield-twice', group: 'reference-adds', name: 'Shield added twice does not stack: AC stays 12',
    fixture: fighter({ ac: 10 }), action: { type: 'reference-add-armour-twice', first: 'Shield', second: 'Shield' }, dice: [],
    expected: { state: { 'ac': 12 } } },
  { id: 'ref-armour-leather-dex12', group: 'reference-adds', name: 'Reference Leather armour: Dex 12 (+1) gives AC 12',
    fixture: fighter({ ac: 10, abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 12, cha: 8 } }), action: { type: 'reference-add-armour', name: 'Leather' }, dice: [],
    expected: { state: { 'ac': 12 } } },
  { id: 'ref-armour-manual-ac', group: 'reference-adds', name: 'Hand-edited AC is never overwritten: Leather sets 13, manual AC 99, Dex 14 -> 18 leaves AC 99',
    fixture: fighter({ ac: 10 }), action: { type: 'manual-ac-dex' }, dice: [],
    expected: { state: { 'ac': 99 } } },

  // ================= Class / race =================
  { id: 'ref-class-barbarian', group: 'class-race', name: 'Set class Barbarian: hit die becomes d12, subclass line added',
    fixture: freshL1(), action: { type: 'reference-set-class', name: 'Barbarian' }, dice: [],
    expected: { state: { 'className': 'Barbarian', 'hitDice.die': 12 },
      display: ['Subclass (Barbarian)'] } },
  { id: 'ref-class-switch', group: 'class-race', name: 'Switching Barbarian -> Fighter replaces the subclass line, keeps hand-written notes',
    fixture: freshL1({ className: 'Barbarian', hitDice: { die: 12, total: 1, used: 0 },
      features: 'Subclass (Barbarian): Path of the Berserker\nMy custom note',
      autoFeatures: { classLine: 'Subclass (Barbarian): Path of the Berserker', raceLine: '' } }),
    action: { type: 'reference-set-class-twice', first: 'Barbarian', second: 'Fighter' }, dice: [],
    expected: { state: { 'className': 'Fighter', 'hitDice.die': 10 },
      display: ['Subclass (Fighter)', 'My custom note'], displayAbsent: ['Berserker'] } },
  { id: 'ref-race-dwarf', group: 'class-race', name: 'Set race Dwarf: CON +2 (10 -> 12), speed 25',
    fixture: freshL1(), action: { type: 'reference-set-race', name: 'Dwarf' }, dice: [],
    expected: { state: { 'race': 'Dwarf', 'abilities.con': 12, 'speed': 25 } } },
  { id: 'ref-race-human', group: 'class-race', name: 'Set race Human after Dwarf: Dwarf ASI reverted, +1 to all (all 11), speed 30',
    fixture: freshL1({ race: 'Dwarf', abilities: { str: 10, dex: 10, con: 12, int: 10, wis: 10, cha: 10 },
      speed: 25, appliedRaceASI: { con: 2 } }),
    action: { type: 'reference-set-race', name: 'Human' }, dice: [],
    expected: { state: { 'race': 'Human', 'abilities.str': 11, 'abilities.dex': 11, 'abilities.con': 11,
      'abilities.int': 11, 'abilities.wis': 11, 'abilities.cha': 11, 'speed': 30 } } },

  // ================= Warlock pact slots on a short rest =================
  // PHB, Pact Magic: "You regain all expended Pact Magic spell slots when
  // you finish a short or long rest." Corvum's level-3 slots ARE his pact
  // slots, so a short rest must recover them. The sheet currently restores
  // no slots at all on a short rest.
  { id: 'short-rest-pact', group: 'rests', name: 'Short rest restores Warlock pact slots: level 3 used 1 -> 0',
    fixture: warlock({ hp: { current: 30, max: 38, temp: 0 } }),
    action: { type: 'short-rest' }, dice: [{ sides: 8, face: 6 }],
    expected: { total: 8, label: 'Short rest', detail: ['Rolled 6 + CON +2', 'healed 8 HP'],
      state: { 'hp.current': 38, 'hitDice.used': 2, 'spellSlots.3.used': 0 } } },

  // ================= Foundry VTT import =================
  // Modern `system`-shape Foundry export (Fighter 3). The import path
  // exercised here is the same one the file picker calls: foundryParse()
  // then importCharacters() with "Add to party", then opening the card.
  // (The FileReader/file-picker step itself is covered by the Playwright
  // browser smoke test in tests/browser-smoke.js.)
  { id: 'foundry-import', group: 'foundry-import', name: 'Foundry import (modern system shape): abilities, HP, class, weapon, spell, slots',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Mira', type: 'character',
      system: {
        abilities: {
          str: { value: 16, proficient: 1 }, dex: { value: 12 }, con: { value: 14 },
          int: { value: 10 }, wis: { value: 13 }, cha: { value: 8 },
        },
        skills: { ath: { value: 1 }, prc: { value: 0 } },
        attributes: {
          hp: { value: 24, max: 28, temp: 0 }, ac: { value: 16 },
          movement: { walk: 30 }, init: { bonus: 1 },
        },
        details: { alignment: 'Lawful Good', background: 'Soldier', xp: { value: 2700 } },
        spells: { spell1: { max: 4, value: 3 }, spell2: { max: 3, value: 3 } },
        currency: { gp: 50, sp: 5 },
      },
      // NOTE: in a real Foundry export, items live on the actor itself,
      // not inside system — foundryParse reads actor.items.
      items: [
        { name: 'Fighter', type: 'class', system: { levels: 3, hitDice: 'd10' } },
        { name: 'Longsword', type: 'weapon', system: { quantity: 1, weight: 3, actionType: 'mwak',
          damage: { parts: [['1d8 + @mod', 'slashing']] } } },
        { name: 'Chain mail', type: 'armor', system: { quantity: 1, weight: 55 } },
        { name: 'Cure Wounds', type: 'spell', system: { level: 1, preparation: { prepared: true } } },
      ],
    } }, dice: [],
    expected: { state: {
      'name': 'Mira', 'abilities.str': 16, 'abilities.wis': 13,
      'hp.current': 24, 'hp.max': 28, 'ac': 16, 'level': 3, 'className': 'Fighter 3',
      'saveProf.str': true, 'hitDice.total': 3, 'hitDice.die': 10,
      'spellSlots.1.max': 4, 'spellSlots.1.used': 1,
      'attacks.0.name': 'Longsword', 'attacks.0.bonus': 5, 'attacks.0.damage': '1d8+3',
      'spells.0.name': 'Cure Wounds', 'coins.gp': 50 } } },

  // ---- Foundry import: level-5 proficiency (the level-ordering bug) ----
  // A level 5 Fighter's Longsword must use PB +3 (not the level-1 +2 the
  // old parser used, because it parsed weapons before applying levels).
  { id: 'foundry-import-l5-prof', group: 'foundry-import', name: 'Foundry import: level 5 weapon uses PB +3, not +2',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Bram', type: 'character',
      system: {
        abilities: { str: { value: 16 }, dex: { value: 12 }, con: { value: 14 }, int: { value: 10 }, wis: { value: 12 }, cha: { value: 8 } },
        attributes: { hp: { value: 44, max: 44 }, ac: { value: 16 }, movement: { walk: 30 } },
        details: { xp: { value: 6500 } },
      },
      items: [
        { name: 'Fighter', type: 'class', system: { levels: 5, hitDice: 'd10' } },
        { name: 'Longsword', type: 'weapon', system: { quantity: 1, weight: 3, actionType: 'mwak',
          damage: { parts: [['1d8 + @mod', 'slashing']] } } },
      ],
    } }, dice: [],
    expected: { state: { 'level': 5, 'className': 'Fighter 5', 'hitDice.total': 5, 'hitDice.die': 10,
      'attacks.0.name': 'Longsword', 'attacks.0.bonus': 6, 'attacks.0.damage': '1d8+3' } } },

  // ---- Foundry import: +1 magic Longsword (magicalBonus) ----
  // system.magicalBonus is added to BOTH attack (+1) and damage (+1).
  { id: 'foundry-import-magic-plus1', group: 'foundry-import', name: 'Foundry import: +1 magic Longsword gets +1 attack and +1 damage',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Bram', type: 'character',
      system: {
        abilities: { str: { value: 16 }, dex: { value: 12 }, con: { value: 14 }, int: { value: 10 }, wis: { value: 12 }, cha: { value: 8 } },
        attributes: { hp: { value: 44, max: 44 }, ac: { value: 16 }, movement: { walk: 30 } },
      },
      items: [
        { name: 'Fighter', type: 'class', system: { levels: 5, hitDice: 'd10' } },
        { name: 'Longsword +1', type: 'weapon', system: { quantity: 1, weight: 3, actionType: 'mwak',
          magicalBonus: 1, properties: { mgc: true },
          damage: { parts: [['1d8 + @mod', 'slashing']] } } },
      ],
    } }, dice: [],
    expected: { state: { 'attacks.0.name': 'Longsword +1', 'attacks.0.bonus': 7, 'attacks.0.damage': '1d8+4' } } },

  // ---- Foundry import: attackBonus is attack-only, never damage ----
  // A weapon with system.attackBonus "+1" (and no magicalBonus) gets the
  // +1 on the attack roll only; its damage stays 1d8+3.
  { id: 'foundry-import-attackbonus-only', group: 'foundry-import', name: 'Foundry import: attackBonus +1 is attack-only, damage stays 1d8+3',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Bram', type: 'character',
      system: {
        abilities: { str: { value: 16 }, dex: { value: 12 }, con: { value: 14 }, int: { value: 10 }, wis: { value: 12 }, cha: { value: 8 } },
        attributes: { hp: { value: 44, max: 44 }, ac: { value: 16 }, movement: { walk: 30 } },
      },
      items: [
        { name: 'Fighter', type: 'class', system: { levels: 5, hitDice: 'd10' } },
        { name: 'Longsword', type: 'weapon', system: { quantity: 1, weight: 3, actionType: 'mwak',
          attackBonus: '+1', damage: { parts: [['1d8 + @mod', 'slashing']] } } },
      ],
    } }, dice: [],
    expected: { state: { 'attacks.0.bonus': 7, 'attacks.0.damage': '1d8+3' } } },

  // ---- Foundry import: weapon with two damage parts ----
  // First part becomes the stored damage; the rider is preserved in notes.
  { id: 'foundry-import-two-damage', group: 'foundry-import', name: 'Foundry import: two damage parts — first stored, rider kept in notes',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Bram', type: 'character',
      system: {
        abilities: { str: { value: 16 }, dex: { value: 12 }, con: { value: 14 }, int: { value: 10 }, wis: { value: 12 }, cha: { value: 8 } },
        attributes: { hp: { value: 44, max: 44 }, ac: { value: 16 }, movement: { walk: 30 } },
      },
      items: [
        { name: 'Fighter', type: 'class', system: { levels: 5, hitDice: 'd10' } },
        { name: 'Flame Tongue Longsword', type: 'weapon', system: { quantity: 1, weight: 3, actionType: 'mwak',
          magicalBonus: 1, properties: { mgc: true },
          damage: { parts: [['1d8 + @mod', 'slashing'], ['1d6', 'fire']] } } },
      ],
    } }, dice: [],
    expected: { state: { 'attacks.0.bonus': 7, 'attacks.0.damage': '1d8+4', 'attacks.0.notes': '+ 1d6 fire' } } },

  // ---- Foundry import: Warlock pact slots + spellcasting ability ----
  { id: 'foundry-import-warlock-pact', group: 'foundry-import', name: 'Foundry import: Warlock pact slots used/max and spellcasting ability cha',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Corvum', type: 'character',
      system: {
        abilities: { str: { value: 10 }, dex: { value: 12 }, con: { value: 14 }, int: { value: 14 }, wis: { value: 8 }, cha: { value: 18 } },
        attributes: { hp: { value: 32, max: 38, temp: 5 }, ac: { value: 12 }, movement: { walk: 30 }, spellcasting: 'cha' },
        spells: { pact: { level: 3, max: 2, value: 1 } },
      },
      items: [
        { name: 'Warlock', type: 'class', system: { levels: 5, hitDice: 'd8', spellcasting: { ability: 'cha', progression: 'pact' } } },
        { name: 'Hex', type: 'spell', system: { level: 1, preparation: { prepared: true } } },
      ],
    } }, dice: [],
    expected: { state: { 'level': 5, 'className': 'Warlock 5', 'spellcastingAbility': 'cha',
      'spellSlots.3.max': 2, 'spellSlots.3.used': 1, 'spells.0.name': 'Hex' } } },

  // ---- Foundry import: caster slots with .override, ability from class ----
  // spell1 override 5 beats max 4 (used = 5 - 2 = 3); spell2 has no
  // override (max 2, value 0, used 2). No attributes.spellcasting, so the
  // ability must come from the class item's spellcasting.ability.
  { id: 'foundry-import-caster-slots', group: 'foundry-import', name: 'Foundry import: slot override is the max, ability from class item',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Mira', type: 'character',
      system: {
        abilities: { str: { value: 8 }, dex: { value: 14 }, con: { value: 14 }, int: { value: 16 }, wis: { value: 12 }, cha: { value: 10 } },
        attributes: { hp: { value: 24, max: 24 }, ac: { value: 12 }, movement: { walk: 30 } },
        spells: { spell1: { max: 4, value: 2, override: 5 }, spell2: { max: 2, value: 0 } },
      },
      items: [
        { name: 'Wizard', type: 'class', system: { levels: 3, hitDice: 'd6', spellcasting: { ability: 'int', progression: 'full' } } },
        { name: 'Magic Missile', type: 'spell', system: { level: 1, preparation: { prepared: true } } },
      ],
    } }, dice: [],
    expected: { state: { 'level': 3, 'className': 'Wizard 3', 'spellcastingAbility': 'int',
      'spellSlots.1.max': 5, 'spellSlots.1.used': 3, 'spellSlots.2.max': 2, 'spellSlots.2.used': 2,
      'spells.0.name': 'Magic Missile' } } },

  // ---- Foundry import: dnd5e 4.x activities shape ----
  // Damage lives on the attack activity, not system.damage.parts.
  { id: 'foundry-import-activities', group: 'foundry-import', name: 'Foundry import: 4.x activities shape weapon',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Bram', type: 'character',
      system: {
        abilities: { str: { value: 16 }, dex: { value: 12 }, con: { value: 14 }, int: { value: 10 }, wis: { value: 12 }, cha: { value: 8 } },
        attributes: { hp: { value: 44, max: 44 }, ac: { value: 16 }, movement: { walk: 30 } },
      },
      items: [
        { name: 'Fighter', type: 'class', system: { levels: 5, hitDice: 'd10' } },
        { name: 'Longsword', type: 'weapon', system: { quantity: 1, weight: 3,
          activities: { attack1: { type: 'attack',
            attack: { ability: 'str', bonus: '', flat: false, type: { value: 'melee', classification: 'weapon' } },
            damage: { parts: [{ formula: '1d8 + @mod', types: ['slashing'] }] } } } } },
      ],
    } }, dice: [],
    expected: { state: { 'attacks.0.name': 'Longsword', 'attacks.0.bonus': 6, 'attacks.0.damage': '1d8+3' } } },

  // ---- Foundry import: non-proficient weapon gets no proficiency bonus ----
  { id: 'foundry-import-nonprof', group: 'foundry-import', name: 'Foundry import: non-proficient weapon has no PB in its attack bonus',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Bram', type: 'character',
      system: {
        abilities: { str: { value: 16 }, dex: { value: 12 }, con: { value: 14 }, int: { value: 10 }, wis: { value: 12 }, cha: { value: 8 } },
        attributes: { hp: { value: 44, max: 44 }, ac: { value: 16 }, movement: { walk: 30 } },
      },
      items: [
        { name: 'Fighter', type: 'class', system: { levels: 5, hitDice: 'd10' } },
        { name: 'Longbow', type: 'weapon', system: { quantity: 1, weight: 2, actionType: 'rwak', proficient: 0,
          damage: { parts: [['1d8 + @mod', 'piercing']] } } },
      ],
    } }, dice: [],
    expected: { state: { 'attacks.0.bonus': 1, 'attacks.0.damage': '1d8+1' } } },


  // ================= Limited-use features =================
  // Rage (long rest): Use spends one; a short rest does NOT restore it.
  { id: 'feature-rage-use', group: 'feature-uses', name: 'Limited-use features: Use spends one Rage use (3 max -> 2 left)',
    fixture: fighter({ level: 3, limitedFeatures: [{ name: 'Rage', max: 3, used: 0, recharge: 'long' }] }),
    action: { type: 'feature-use', index: 0 }, dice: [],
    expected: { toast: ['Rage used', '2 / 3 left'], state: { 'limitedFeatures.0.used': 1, 'limitedFeatures.0.max': 3 } } },
  { id: 'feature-rage-short-rest', group: 'feature-uses', name: 'Limited-use features: short rest does NOT restore Rage (long rest recharge)',
    fixture: fighter({ level: 3, hp: { current: 44, max: 44, temp: 0 }, limitedFeatures: [{ name: 'Rage', max: 3, used: 1, recharge: 'long' }] }),
    action: { type: 'short-rest' }, dice: [],
    expected: { state: { 'limitedFeatures.0.used': 1 } } },
  { id: 'feature-rage-long-rest', group: 'feature-uses', name: 'Limited-use features: long rest restores Rage uses',
    fixture: fighter({ level: 3, hp: { current: 20, max: 44, temp: 0 }, hitDice: { die: 10, total: 3, used: 1 },
      limitedFeatures: [{ name: 'Rage', max: 3, used: 2, recharge: 'long' }] }),
    action: { type: 'long-rest' }, dice: [],
    expected: { state: { 'limitedFeatures.0.used': 0, 'hp.current': 44, 'hitDice.used': 0 } } },
  { id: 'feature-bladesong-long-rest', group: 'feature-uses', name: 'Limited-use features: Bladesong (PB uses) restored on long rest',
    fixture: fighter({ level: 10, className: 'Wizard', abilities: { str: 10, dex: 16, con: 14, int: 18, wis: 8, cha: 11 },
      hp: { current: 40, max: 62, temp: 0 },
      limitedFeatures: [{ name: 'Bladesong', max: 4, used: 4, recharge: 'long' }] }),
    action: { type: 'long-rest' }, dice: [],
    expected: { state: { 'limitedFeatures.0.used': 0, 'hp.current': 62 } } },
  { id: 'feature-add-preset-rage', group: 'feature-uses', name: 'Limited-use features: preset add gives Rage 2 uses at level 1',
    fixture: fighter({ level: 1 }),
    action: { type: 'feature-add-preset', preset: 'Rage' }, dice: [],
    expected: { state: { 'limitedFeatures.0.name': 'Rage', 'limitedFeatures.0.max': 2, 'limitedFeatures.0.recharge': 'long' } } },
  { id: 'feature-add-manual', group: 'feature-uses', name: 'Limited-use features: manual add (name + max + recharge only)',
    fixture: freshL1(),
    action: { type: 'feature-add-manual', name: 'Lucky', max: 3, recharge: 'long' }, dice: [],
    expected: { state: { 'limitedFeatures.0.name': 'Lucky', 'limitedFeatures.0.max': 3, 'limitedFeatures.0.recharge': 'long' } } },
  { id: 'feature-restore-one', group: 'feature-uses', name: 'Limited-use features: +1 back restores one spent use',
    fixture: fighter({ level: 3, limitedFeatures: [{ name: 'Rage', max: 3, used: 2, recharge: 'long' }] }),
    action: { type: 'feature-restore', index: 0 }, dice: [],
    expected: { state: { 'limitedFeatures.0.used': 1 } } },

  // ================= Character story fields =================
  { id: 'story-edit-persist', group: 'story-fields', name: 'Story fields: appearance/traits/bonds/flaws typed on the Features tab persist to localStorage',
    fixture: freshL1(),
    action: { type: 'story-edit', fields: {
      appearance: 'Tall, scarred half-orc with a grey braid.',
      traits: 'Laughs at danger. Keeps a lucky tooth.',
      bonds: 'Owes a debt to the crew of the Wavestrider.',
      flaws: 'Cannot resist a dare.' } }, dice: [],
    expected: { display: ['Tall, scarred half-orc with a grey braid.'],
      state: { 'story.appearance': 'Tall, scarred half-orc with a grey braid.',
        'story.traits': 'Laughs at danger. Keeps a lucky tooth.',
        'story.bonds': 'Owes a debt to the crew of the Wavestrider.',
        'story.flaws': 'Cannot resist a dare.' },
      stored: ['Tall, scarred half-orc with a grey braid.', 'Wavestrider'] } },
  { id: 'foundry-story-import', group: 'story-fields', name: 'Foundry import: details.appearance/trait/ideal/bond/flaw land in the story fields, biography in Notes',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Bram', type: 'character',
      system: {
        abilities: { str: { value: 16 }, dex: { value: 12 }, con: { value: 14 }, int: { value: 10 }, wis: { value: 12 }, cha: { value: 8 } },
        attributes: { hp: { value: 30, max: 30 }, ac: { value: 15 }, movement: { walk: 30 } },
        details: { appearance: 'Scarred, grey braid', trait: 'Laughs at danger', ideal: 'Freedom',
          bond: 'Owes a debt', flaw: 'Cannot resist a dare', biography: 'Born in the north.' },
      },
      items: [
        { name: 'Fighter', type: 'class', system: { levels: 3, hitDice: 'd10' } },
      ],
    } }, dice: [],
    expected: { state: { 'story.appearance': 'Scarred, grey braid', 'story.traits': 'Laughs at danger',
        'story.ideals': 'Freedom', 'story.bonds': 'Owes a debt', 'story.flaws': 'Cannot resist a dare',
        'notes': 'Born in the north.' },
      stored: ['Scarred, grey braid'] } },
  { id: 'foundry-story-multiline', group: 'story-fields', name: 'Foundry import: multi-line appearance/trait/flaw keep their line breaks (not collapsed to one run-on line); empty fields stay empty',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Runa', type: 'character',
      system: {
        abilities: { str: { value: 12 }, dex: { value: 16 }, con: { value: 14 }, int: { value: 18 }, wis: { value: 8 }, cha: { value: 11 } },
        attributes: { hp: { value: 30, max: 30 }, ac: { value: 15 }, movement: { walk: 30 } },
        details: { appearance: 'Gender: Female\nEyes: Blue\nHeight: 5\u20199"\n\nShe is lanky with light brown skin.',
          trait: 'Autumn: You stock up on fine food and drink.\nWinter: Life is full of dangers.',
          ideal: 'Freedom. Chains are meant to be broken. (Chaotic)',
          bond: '', flaw: 'Autumn: You spend excessively.\nWinter: Your needs come first.' },
      },
      items: [
        { name: 'Wizard', type: 'class', system: { levels: 3, hitDice: 'd6' } },
      ],
    } }, dice: [],
    expected: { state: { 'story.appearance': 'Gender: Female\nEyes: Blue\nHeight: 5\u20199"\n\nShe is lanky with light brown skin.',
        'story.traits': 'Autumn: You stock up on fine food and drink.\nWinter: Life is full of dangers.',
        'story.ideals': 'Freedom. Chains are meant to be broken. (Chaotic)',
        'story.bonds': '',
        'story.flaws': 'Autumn: You spend excessively.\nWinter: Your needs come first.' } } },

  // ================= Long text fields (collapsed preview) =================
  { id: 'longtext-notes-collapsed', group: 'longtext', name: 'Long text: a 6-line Notes value renders collapsed — first 3 lines, a count, and a Show more toggle; later lines hidden',
    fixture: freshL1({ notes: LONG_NOTES }),
    action: { type: 'display', tab: 'features' }, dice: [],
    expected: { display: ['Notes', 'setting the scene in the wilds', 'Show more', '358 characters · 67 words'],
      displayAbsent: ['year tracking the dragon', 'blue dragon', 'Show less'] } },
  { id: 'longtext-notes-expand', group: 'longtext', name: 'Long text: tapping Show more expands Notes to the full text, toggle becomes Show less',
    fixture: freshL1({ notes: LONG_NOTES }),
    action: { type: 'longtext-toggle', field: 'notes' }, dice: [],
    expected: { display: ['year tracking the dragon', 'blue dragon', 'Show less', '358 characters · 67 words'],
      displayAbsent: ['Show more'] } },
  { id: 'longtext-notes-collapse-again', group: 'longtext', name: 'Long text: tapping Show more twice collapses Notes again — later lines hidden, Show more back',
    fixture: freshL1({ notes: LONG_NOTES }),
    action: { type: 'longtext-toggle', field: 'notes', times: 2 }, dice: [],
    expected: { display: ['setting the scene in the wilds', 'Show more'],
      displayAbsent: ['year tracking the dragon', 'blue dragon', 'Show less'] } },
  { id: 'longtext-empty-placeholder', group: 'longtext', name: 'Long text: empty fields in a locked section render as a one-line placeholder each, with no Show more toggle (e.g. Mwg: appearance empty in the export)',
    fixture: freshL1({ story: { appearance: '', traits: 'Laughs at danger.', ideals: '', bonds: '', flaws: '' } }),
    action: { type: 'display', tab: 'features' }, dice: [],
    expected: { display: ['No appearance written yet', 'No ideals written yet', 'No bonds written yet', 'No flaws written yet', 'Laughs at danger.'],
      displayAbsent: ['Show more'] } },
  { id: 'longtext-edit-persist', group: 'longtext', name: 'Long text: typing a long Notes value and tapping Done persists the full text and the collapsed preview updates',
    fixture: freshL1(),
    action: { type: 'longtext-edit', field: 'notes', value: LONG_NOTES }, dice: [],
    expected: { display: ['setting the scene in the wilds', 'Show more', '358 characters · 67 words'],
      displayAbsent: ['year tracking the dragon'],
      state: { notes: LONG_NOTES },
      stored: ['blue dragon', 'year tracking the dragon'] } },
  { id: 'longtext-short-no-toggle', group: 'longtext', name: 'Long text: a short Notes value shows in full with a count and no Show more toggle',
    fixture: freshL1({ notes: 'Met a friendly dwarf.' }),
    action: { type: 'display', tab: 'features' }, dice: [],
    expected: { display: ['Met a friendly dwarf.', '21 characters · 4 words'],
      displayAbsent: ['Show more'] } },
  { id: 'longtext-autogrow', group: 'longtext', name: 'Long text: typing a 6-line Notes value grows the editing textarea well past its 90px minimum',
    fixture: freshL1(),
    action: { type: 'longtext-autogrow', field: 'notes', value: LONG_NOTES }, dice: [],
    expected: { textareaHeight: { field: 'notes', minPx: 140 } } },
  { id: 'longtext-features-collapsed', group: 'longtext', name: 'Long text: the same collapsed preview applies to the Features free-text list, not just Notes',
    fixture: freshL1({ features: LONG_FEATURES }),
    action: { type: 'display', tab: 'features' }, dice: [],
    expected: { display: ['Dark One\'s Blessing', 'Show more', '199 characters · 35 words'],
      displayAbsent: ['hidden verse'] } },

  // ================= Homebrew Reference items =================
  { id: 'homebrew-weapon-flow', group: 'homebrew', name: 'Homebrew: finesse Longsword-equivalent added to Reference, then to a Str 16 Fighter with correct bonus/damage',
    fixture: fighter(),
    action: { type: 'homebrew-weapon-flow', item: { name: 'Moonsteel Blade', type: 'weapon', damage: '1d8',
      damageType: 'Slashing', kind: 'Martial melee', props: 'Finesse', weight: 3, cost: '100 gp' } }, dice: [],
    expected: { state: { 'attacks.1.name': 'Moonsteel Blade', 'attacks.1.bonus': 6, 'attacks.1.damage': '1d8+3',
        'attacks.1.damageType': 'Slashing', 'inventory.0.name': 'Moonsteel Blade' },
      storedHomebrew: ['Moonsteel Blade'] } },
  { id: 'homebrew-spell-flow', group: 'homebrew', name: 'Homebrew: 2nd-level spell added to Reference, added to the character, then cast (spends a slot)',
    fixture: fighter({ spellcastingAbility: 'int', spellSlots: { 2: { max: 1, used: 0 } } }),
    action: { type: 'homebrew-spell-flow', item: { name: 'Ember Burst', type: 'spell', level: 2,
      school: 'Evocation', description: 'A burst of embers. 2d6 fire damage.' } }, dice: [],
    expected: { state: { 'spells.0.name': 'Ember Burst', 'spells.0.level': 2, 'spellSlots.2.used': 1 },
      storedHomebrew: ['Ember Burst'] } },
  { id: 'homebrew-gear-flow', group: 'homebrew', name: 'Homebrew: gear added to Reference, then to inventory',
    fixture: freshL1(),
    action: { type: 'homebrew-gear-flow', item: { name: 'Rope of Climbing', type: 'gear', weight: 3, cost: '25 gp' } }, dice: [],
    expected: { state: { 'inventory.0.name': 'Rope of Climbing', 'inventory.0.weight': 3 },
      storedHomebrew: ['Rope of Climbing'] } },

  // ================= Foundry 4.x real exports (DM's party) =================
  // The full field-by-field diff for these six lives in
  // tests/independent/diff-foundry.js; these cases pin the headline
  // fields (HP max, AC, slots, weapon bonus/damage) in the suite.
  { id: 'foundry-file-bavid', group: 'foundry-import', name: 'Foundry 4.x real export: Bavid Dowie, Bard 10 (custom damage, formula AC, derived slots/HP)',
    fixture: freshL1(),
    action: { type: 'foundry-file', file: 'fvtt-Actor-bavid-dowie-tvZBqF0e5tGCuaY8.json' }, dice: [],
    expected: { state: { 'name': 'Bavid Dowie', 'className': 'Bard 10', 'level': 10, 'race': 'Fierna Tiefling',
      'hp.current': 65, 'hp.max': 65, 'hp.temp': 14, 'ac': 14, 'speed': 30, 'spellcastingAbility': 'cha',
      'hitDice.die': 8, 'hitDice.total': 10, 'hitDice.used': 0,
      'spellSlots.1.max': 4, 'spellSlots.1.used': 0, 'spellSlots.2.max': 3, 'spellSlots.3.max': 3,
      'spellSlots.4.max': 3, 'spellSlots.5.max': 2, 'spellSlots.5.used': 0,
      'attacks.0.name': 'Dagger', 'attacks.0.bonus': 6, 'attacks.0.damage': '1d4+2',
      'attacks.1.name': 'Rapier', 'attacks.1.bonus': 6, 'attacks.1.damage': '1d8+2',
      'attacks.2.name': 'David Cross-Bowie', 'attacks.2.bonus': 6, 'attacks.2.damage': '1d8+2',
      'attacks.3.name': 'Quarterstaff', 'attacks.3.damage': '1d6-1' } } },
  { id: 'foundry-file-godnose', group: 'foundry-import', name: 'Foundry 4.x real export: God Nose, Druid 10 (HP max derived, 69/75, +1 already in formula not doubled)',
    fixture: freshL1(),
    action: { type: 'foundry-file', file: 'fvtt-Actor-god-nose-DBXELGiT9kShVxne.json' }, dice: [],
    expected: { state: { 'name': 'God Nose', 'className': 'Druid 10', 'level': 10, 'race': 'Wood Elf',
      'hp.current': 69, 'hp.max': 75, 'hp.temp': 0, 'ac': 16, 'speed': 35, 'spellcastingAbility': 'wis',
      'hitDice.die': 8, 'hitDice.total': 10, 'hitDice.used': 0,
      'spellSlots.1.max': 4, 'spellSlots.2.max': 3, 'spellSlots.5.max': 2,
      'attacks.0.name': 'Why Am I Bothering Sword', 'attacks.0.bonus': 4, 'attacks.0.damage': '1d8+1',
      'attacks.1.name': '+1 Moon Sickle', 'attacks.1.bonus': 4, 'attacks.1.damage': '1d4+1',
      'attacks.8.name': 'Longbow', 'attacks.8.bonus': 4, 'attacks.8.damage': '1d8' } } },
  { id: 'foundry-file-maladak', group: 'foundry-import', name: 'Foundry 4.x real export: Maladak the Red, Paladin 10 (half-caster slots with used, AC 20 from formula)',
    fixture: freshL1(),
    action: { type: 'foundry-file', file: 'fvtt-Actor-maladak-the-red-HnZFrWYxSdkwbN3g.json' }, dice: [],
    expected: { state: { 'name': 'Maladak the Red', 'className': 'Paladin 10', 'level': 10, 'race': 'Half-Orc',
      'hp.current': 84, 'hp.max': 84, 'hp.temp': 8, 'ac': 20, 'speed': 30, 'spellcastingAbility': 'cha',
      'hitDice.die': 10, 'hitDice.total': 10, 'hitDice.used': 0,
      'spellSlots.1.max': 4, 'spellSlots.1.used': 2, 'spellSlots.2.max': 3, 'spellSlots.2.used': 0,
      'spellSlots.3.max': 2, 'spellSlots.3.used': 1,
      'attacks.0.name': 'Lightbringer', 'attacks.0.bonus': 8, 'attacks.0.damage': '1d6+5',
      'attacks.3.name': 'Darth Maul', 'attacks.3.bonus': 8, 'attacks.3.damage': '2d6+4',
      'attacks.4.name': 'Really Cross Bow', 'attacks.4.bonus': 4, 'attacks.4.damage': '1d10' } } },
  { id: 'foundry-file-mwg', group: 'foundry-import', name: 'Foundry 4.x real export: Mwg Drwg, Ranger 10 (HP +10 overall bonus, Archery +2 on ranged attacks, "+-4" damage)',
    fixture: freshL1(),
    action: { type: 'foundry-file', file: 'fvtt-Actor-mwg-drwg-SgzLix6ZqcXlKEET.json' }, dice: [],
    expected: { state: { 'name': 'Mwg Drwg', 'className': 'Ranger 10', 'level': 10, 'race': 'Wood Elf',
      'hp.current': 74, 'hp.max': 74, 'hp.temp': 14, 'ac': 16, 'speed': 35, 'spellcastingAbility': 'wis',
      'hitDice.die': 10, 'hitDice.total': 10, 'hitDice.used': 0,
      'spellSlots.1.max': 4, 'spellSlots.1.used': 0, 'spellSlots.2.max': 3, 'spellSlots.2.used': 1,
      'spellSlots.3.max': 2, 'spellSlots.3.used': 0,
      'attacks.0.name': 'Stabby Stick', 'attacks.0.bonus': 7, 'attacks.0.damage': '1d6-1',
      'attacks.1.name': 'Shooty Stick', 'attacks.1.bonus': 9, 'attacks.1.damage': '1d8+5',
      'attacks.2.name': 'POINTED STICK', 'attacks.2.bonus': 7, 'attacks.2.damage': '1d8+3' } } },
  { id: 'foundry-file-pam', group: 'foundry-import', name: 'Foundry 4.x real export: Pam Phlet, Barbarian 10 (AC "15+2" = 17, bare "1d6" gets the Str mod, no spell slots)',
    fixture: freshL1(),
    action: { type: 'foundry-file', file: 'fvtt-Actor-pam-phlet-ftMllEs4RkNYKDE5.json' }, dice: [],
    expected: { state: { 'name': 'Pam Phlet', 'className': 'Barbarian 10', 'level': 10, 'race': 'Human',
      'hp.current': 98, 'hp.max': 98, 'hp.temp': 8, 'ac': 17, 'speed': 40,
      'hitDice.die': 12, 'hitDice.total': 10, 'hitDice.used': 0,
      'spellSlots.1.max': 0, 'spellSlots.1.used': 0,
      'attacks.0.name': 'Javelin of Lightning', 'attacks.0.bonus': 9, 'attacks.0.damage': '1d6+5',
      'attacks.4.name': 'Handaxe', 'attacks.4.bonus': 9, 'attacks.4.damage': '1d6+5',
      'attacks.6.name': 'A Twainclefter', 'attacks.6.bonus': 9, 'attacks.6.damage': '2d6+5' } } },
  { id: 'foundry-file-rune', group: 'foundry-import', name: 'Foundry 4.x real export: Runlethuan Rune Draerinor, Wizard 10 (Mage Armour AC 13+Dex, +1 sword from magicalBonus, 5th-level slots used)',
    fixture: freshL1(),
    action: { type: 'foundry-file', file: 'fvtt-Actor-runlethuan-_rune_-draerinor-67UhTnBnQcUa0XlX.json' }, dice: [],
    expected: { state: { 'name': 'Runlethuan \u201cRune\u201d Draerinor', 'className': 'Wizard 10', 'level': 10, 'race': 'Eladrin',
      'hp.current': 62, 'hp.max': 62, 'hp.temp': 0, 'ac': 16, 'speed': 30, 'spellcastingAbility': 'int',
      'hitDice.die': 6, 'hitDice.total': 10, 'hitDice.used': 0,
      'spellSlots.1.max': 4, 'spellSlots.5.max': 2, 'spellSlots.5.used': 2,
      'attacks.0.name': 'Shortsword, +1', 'attacks.0.bonus': 8, 'attacks.0.damage': '1d6+4',
      'attacks.1.name': 'Dagger', 'attacks.1.bonus': 7, 'attacks.1.damage': '1d4+3',
      'attacks.3.name': 'Shortsword', 'attacks.3.bonus': 7, 'attacks.3.damage': '1d6+3' } } },
  // ================= Foundry import: story fields on the real exports =====
  // Exact per-field values from the DM's files; the multi-line ones must
  // keep their line breaks (see foundry-story-multiline above).
  { id: 'foundry-file-rune-story', group: 'story-fields', name: 'Foundry 4.x real export: Rune story fields — multi-paragraph appearance, seasonal trait/flaw lines',
    fixture: freshL1(),
    action: { type: 'foundry-file', file: 'fvtt-Actor-runlethuan-_rune_-draerinor-67UhTnBnQcUa0XlX.json' }, dice: [],
    expected: { state: { 'story.appearance': 'Gender: Female\nEyes: Blue\nHeight: 5\u20199\u201d\nFaith: Worships the Feywild\nHair: Red/pale blonde/blonde/red-blonde\nSkin: Light brown\nAge: 229\nWeight: 120\n\nShe is lanky with light brown skin, blue eyes and a scar across her lips.\n\nBoth ears have several piercings, metal studs of elven design. One is a leaf whose tip curls back into itself, representing the nursery tree where her uncle would tell her stories. One is a drop of liquid, representing the first blood she drew against her mother when she was taught to use a blade. One is a seven pointed star and between each point is another dot, the symbol of Gothriene, her home. A couple are stolen from Sun Elves.\n\nShe has a bedraggled mound of hair swept back behind her ears.\n\nShe wears a dark green shirt with pointed collar, a dark purple leather tunic buttoned down one side, with a pattern of elven design around the edges, a black hooded cloak, short dark leather trousers down just past the knees, and boots.\n\nShe has a soft leather bag of magical supplies hanging down from one shoulder and resting on the opposite hip and a blade in a scabbard on the other hip.\n\nShe has tattooed forearms. The tattoos are simplified line images.\nBoth her hair and tattoos change based on the season of her mood.\n\nAutumn: she has a fuller face and red hair. Her tattoos are of corn, field mice, foxes.\n\nWinter: she has sunken cheeks and very pale blonde hair, almost greeny-blue at the roots. Her tattoos are of snowflakes.\n\nSpring: her hair is blonde and her tattoos are images of bluebells and butterflies.\n\nSummer: her hair is coppery and her tattoos are images of suns on the back of her hands, with rays extending up her arms.\n\nWhen entering bladesong her eyes and tattoos softly glow green and animate.\nShe wears long gloves to cover her tattoos when not adventuring.\nThe tattoos are used by her people to help channel magic.',
      'story.traits': 'The first thing I do in a new place is note the locations of everything valuable\u2014or where such things could be hidden.\nAutumn: You stock up on fine food and drink. You hate going without such comforts.\nWinter: Life is full of dangers, but you are ready for them.\nSpring: Every day is the greatest day of your life.\nSummer: You stand tall and strong so that others can lean on you.',
      'story.ideals': 'Freedom. Chains are meant to be broken, as are those who would forge them. (Chaotic)',
      'story.bonds': 'My ill-gotten gains go to support my family.',
      'story.flaws': 'Autumn: You spend excessively on creature comforts.\nWinter: Your needs come first. In winter, all must watch out for themselves.\nSpring: Toil is for drudges. Yours should be a life of leisure.\nSummer: The best option is one that is swift, unexpected, and overwhelming.' } } },
  { id: 'foundry-file-maladak-story', group: 'story-fields', name: 'Foundry 4.x real export: Maladak story fields — all five filled, multi-line appearance',
    fixture: freshL1(),
    action: { type: 'foundry-file', file: 'fvtt-Actor-maladak-the-red-HnZFrWYxSdkwbN3g.json' }, dice: [],
    expected: { state: { 'story.appearance': 'Gender: Male\nEyes: Blue\nHeight: 6\'6"\nFaith: Tempus the War God\nHair: Black-Grey\nSkin: Grey-Green\nAge: 34\nWeight: 238\n\nRakishly handsome in a fierce grey green manner',
      'story.traits': 'You feel far more comfortable around animals than people.',
      'story.ideals': 'You are driven to earn glory in battle.',
      'story.bonds': 'You have sworn to bring terrible wrath down on evildoers.',
      'story.flaws': 'Violence is your answer to almost any challenge.' } } },
  { id: 'foundry-file-mwg-story', group: 'story-fields', name: 'Foundry 4.x real export: Mwg story fields — appearance empty in the export (export, not a bug), trait/ideal/bond/flaw filled',
    fixture: freshL1(),
    action: { type: 'foundry-file', file: 'fvtt-Actor-mwg-drwg-SgzLix6ZqcXlKEET.json' }, dice: [],
    expected: { state: { 'story.appearance': '',
      'story.traits': 'I once ran twenty five miles without stopping to warn my clan of an approaching orc horde. I\u2019d do it again if I had to.',
      'story.ideals': 'Life is like the seasons, in constant change, and we must change with it.',
      'story.bonds': 'I am the last of my tribe, and it is up to me to ensure their names enter legend.',
      'story.flaws': 'There\u2019s no room for caution in a life lived to the fullest.' } } },

  // ================= Foundry import: limited-use features =================
  // A feat whose system.uses.max resolves to a number becomes a tracked
  // limited-use entry; a feat with no uses.max (e.g. "Lucky") stays free
  // text only; consumables/spells/equipment with uses.max are not features.
  { id: 'foundry-import-luck-points', group: 'foundry-import', name: 'Foundry import: Mwg Luck points 3/3 long rest; "Lucky" feat (no uses) is not tracked',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Mwg', type: 'character',
      system: {
        abilities: { str: { value: 14 }, dex: { value: 17 }, con: { value: 11 }, int: { value: 15 }, wis: { value: 17 }, cha: { value: 12 } },
        attributes: { hp: { value: 74, max: 74 }, ac: { value: 16 }, movement: { walk: 35 } },
      },
      items: [
        { name: 'Ranger', type: 'class', system: { levels: 10, hitDice: 'd10' } },
        { name: 'Lucky', type: 'feat', system: { description: { value: '<p>You have 3 luck points.</p>' },
          uses: { max: '', spent: 0, recovery: [] } } },
        { name: 'Luck points', type: 'feat', system: { description: { value: '' },
          uses: { max: '3', spent: 0, recovery: [{ period: 'lr', type: 'recoverAll' }] } } },
        { name: 'Potion of Healing', type: 'consumable', system: { quantity: 1,
          uses: { max: '1', spent: 0, recovery: [] } } },
        { name: 'Shield', type: 'spell', system: { level: 1,
          uses: { max: '1', spent: 0, recovery: [{ period: 'lr', type: 'recoverAll' }] } } },
      ],
    } }, dice: [],
    expected: { state: { 'limitedFeatures.length': 1,
      'limitedFeatures.0.name': 'Luck points', 'limitedFeatures.0.max': 3, 'limitedFeatures.0.used': 0, 'limitedFeatures.0.recharge': 'long' } } },
  { id: 'foundry-import-rage', group: 'foundry-import', name: 'Foundry import: Pam Rage 4/4 long rest',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Pam', type: 'character',
      system: {
        abilities: { str: { value: 20 }, dex: { value: 14 }, con: { value: 15 }, int: { value: 9 }, wis: { value: 13 }, cha: { value: 11 } },
        attributes: { hp: { value: 98, max: 98 }, ac: { value: 17 }, movement: { walk: 40 } },
      },
      items: [
        { name: 'Barbarian', type: 'class', system: { levels: 10, hitDice: 'd12' } },
        { name: 'Rage', type: 'feat', system: { description: { value: '' },
          uses: { max: '4', spent: 0, recovery: [{ period: 'lr', type: 'recoverAll' }] } } },
      ],
    } }, dice: [],
    expected: { state: { 'limitedFeatures.length': 1,
      'limitedFeatures.0.name': 'Rage', 'limitedFeatures.0.max': 4, 'limitedFeatures.0.used': 0, 'limitedFeatures.0.recharge': 'long' } } },
  { id: 'foundry-import-bladesong', group: 'foundry-import', name: 'Foundry import: Rune Bladesong @prof = 4/4 long rest, Fey Step 1/1 short rest, Arcane Recovery 1/1 long rest',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Rune', type: 'character',
      system: {
        abilities: { str: { value: 12 }, dex: { value: 16 }, con: { value: 14 }, int: { value: 18 }, wis: { value: 8 }, cha: { value: 11 } },
        attributes: { hp: { value: 62, max: 62 }, ac: { value: 16 }, movement: { walk: 30 } },
      },
      items: [
        { name: 'Wizard', type: 'class', system: { levels: 10, hitDice: 'd6' } },
        { name: 'Fey Step', type: 'feat', system: { description: { value: '' },
          uses: { max: '1', spent: 0, recovery: [{ period: 'sr', type: 'recoverAll' }] } } },
        { name: 'Bladesong', type: 'feat', system: { description: { value: '' },
          uses: { max: '@prof', spent: 0, recovery: [{ period: 'lr', type: 'recoverAll' }] } } },
        { name: 'Arcane Recovery', type: 'feat', system: { description: { value: '' },
          uses: { max: '1', spent: 0, recovery: [{ period: 'lr', type: 'recoverAll' }] } } },
      ],
    } }, dice: [],
    expected: { state: { 'limitedFeatures.length': 3,
      'limitedFeatures.0.name': 'Fey Step', 'limitedFeatures.0.max': 1, 'limitedFeatures.0.used': 0, 'limitedFeatures.0.recharge': 'short',
      'limitedFeatures.1.name': 'Bladesong', 'limitedFeatures.1.max': 4, 'limitedFeatures.1.used': 0, 'limitedFeatures.1.recharge': 'long',
      'limitedFeatures.2.name': 'Arcane Recovery', 'limitedFeatures.2.max': 1, 'limitedFeatures.2.used': 0, 'limitedFeatures.2.recharge': 'long' } } },
  { id: 'foundry-import-lay-on-hands', group: 'foundry-import', name: 'Foundry import: Maladak Lay on Hands Pool 50 max / 5 spent / 45 left, Divine Sense 1 + Cha mod = 3, Channel Divinity 2 short rest',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Maladak', type: 'character',
      system: {
        abilities: { str: { value: 18 }, dex: { value: 10 }, con: { value: 14 }, int: { value: 8 }, wis: { value: 12 }, cha: { value: 15 } },
        attributes: { hp: { value: 84, max: 84 }, ac: { value: 20 }, movement: { walk: 30 } },
      },
      items: [
        { name: 'Paladin', type: 'class', system: { levels: 10, hitDice: 'd10' } },
        { name: 'Relentless Endurance', type: 'feat', system: { description: { value: '' },
          uses: { max: '1', spent: 0, recovery: [{ period: 'lr', type: 'recoverAll' }] } } },
        { name: 'Channel Divinity', type: 'feat', system: { description: { value: '' },
          uses: { max: '2', spent: 0, recovery: [{ period: 'sr', type: 'recoverAll' }] } } },
        { name: 'Lay on Hands Pool', type: 'feat', system: { description: { value: '' },
          uses: { max: '50', spent: 5, recovery: [{ period: 'lr', type: 'recoverAll' }] } } },
        { name: 'Divine Sense', type: 'feat', system: { description: { value: '' },
          uses: { max: '1 + @abilities.cha.mod', spent: 0, recovery: [{ period: 'lr', type: 'recoverAll' }] } } },
      ],
    } }, dice: [],
    expected: { state: { 'limitedFeatures.length': 4,
      'limitedFeatures.0.name': 'Relentless Endurance', 'limitedFeatures.0.max': 1, 'limitedFeatures.0.used': 0, 'limitedFeatures.0.recharge': 'long',
      'limitedFeatures.1.name': 'Channel Divinity', 'limitedFeatures.1.max': 2, 'limitedFeatures.1.used': 0, 'limitedFeatures.1.recharge': 'short',
      'limitedFeatures.2.name': 'Lay on Hands Pool', 'limitedFeatures.2.max': 50, 'limitedFeatures.2.used': 5, 'limitedFeatures.2.recharge': 'long',
      'limitedFeatures.3.name': 'Divine Sense', 'limitedFeatures.3.max': 3, 'limitedFeatures.3.used': 0, 'limitedFeatures.3.recharge': 'long' } } },
  { id: 'foundry-import-bardic-inspiration', group: 'foundry-import', name: 'Foundry import: Bavid Bardic Inspiration @abilities.cha.mod = 5/5 short rest; no-recovery feats get recharge none',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Bavid', type: 'character',
      system: {
        abilities: { str: { value: 8 }, dex: { value: 15 }, con: { value: 13 }, int: { value: 12 }, wis: { value: 11 }, cha: { value: 20 } },
        attributes: { hp: { value: 65, max: 65 }, ac: { value: 14 }, movement: { walk: 30 } },
      },
      items: [
        { name: 'Bard', type: 'class', system: { levels: 10, hitDice: 'd8' } },
        { name: 'Bardic Inspiration', type: 'feat', system: { description: { value: '' },
          uses: { max: '@abilities.cha.mod', spent: 0, recovery: [{ period: 'sr', type: 'recoverAll' }] } } },
        { name: 'Enthralling Performance', type: 'feat', system: { description: { value: '' },
          uses: { max: '1', spent: 0, recovery: [] } } },
        { name: 'Mantle of Majesty', type: 'feat', system: { description: { value: '' },
          uses: { max: '1', spent: 0, recovery: [] } } },
        { name: 'Beguiling Magic', type: 'feat', system: { description: { value: '' },
          uses: { max: '1', spent: 0, recovery: [{ period: 'lr', type: 'recoverAll' }] } } },
      ],
    } }, dice: [],
    expected: { state: { 'limitedFeatures.length': 4,
      'limitedFeatures.0.name': 'Bardic Inspiration', 'limitedFeatures.0.max': 5, 'limitedFeatures.0.used': 0, 'limitedFeatures.0.recharge': 'short',
      'limitedFeatures.1.name': 'Enthralling Performance', 'limitedFeatures.1.max': 1, 'limitedFeatures.1.used': 0, 'limitedFeatures.1.recharge': 'none',
      'limitedFeatures.2.name': 'Mantle of Majesty', 'limitedFeatures.2.max': 1, 'limitedFeatures.2.used': 0, 'limitedFeatures.2.recharge': 'none',
      'limitedFeatures.3.name': 'Beguiling Magic', 'limitedFeatures.3.max': 1, 'limitedFeatures.3.used': 0, 'limitedFeatures.3.recharge': 'long' } } },
  { id: 'foundry-import-limited-dedupe', group: 'foundry-import', name: 'Foundry import: the same feat listed twice creates only one limited-use entry (re-import cannot double it)',
    fixture: freshL1(),
    action: { type: 'foundry-import', actor: {
      name: 'Pam', type: 'character',
      system: {
        abilities: { str: { value: 20 }, dex: { value: 14 }, con: { value: 15 }, int: { value: 9 }, wis: { value: 13 }, cha: { value: 11 } },
        attributes: { hp: { value: 98, max: 98 }, ac: { value: 17 }, movement: { walk: 40 } },
      },
      items: [
        { name: 'Barbarian', type: 'class', system: { levels: 10, hitDice: 'd12' } },
        { name: 'Rage', type: 'feat', system: { description: { value: '' },
          uses: { max: '4', spent: 1, recovery: [{ period: 'lr', type: 'recoverAll' }] } } },
        { name: 'Rage', type: 'feat', system: { description: { value: '' },
          uses: { max: '4', spent: 1, recovery: [{ period: 'lr', type: 'recoverAll' }] } } },
      ],
    } }, dice: [],
    expected: { state: { 'limitedFeatures.length': 1,
      'limitedFeatures.0.name': 'Rage', 'limitedFeatures.0.max': 4, 'limitedFeatures.0.used': 1, 'limitedFeatures.0.recharge': 'long' } } },

  // ================= Tabs: order and no scroll jump =================
  { id: 'tabs-attacks-first', group: 'tabs-layout', name: 'Combat tab: Attacks & weapons panel comes before the Combat numbers panel',
    fixture: warlock(), action: { type: 'tab-switch', tabs: ['combat'] }, dice: [],
    expected: { panelOrder: { panel: 'combat', pairs: [['Attacks & weapons', 'Combat']] }, scrollCalls: 0 } },
  { id: 'tabs-spells-first', group: 'tabs-layout', name: 'Spells tab: spell list and Cast buttons come before the Spellcasting block',
    fixture: warlock(), action: { type: 'tab-switch', tabs: ['spells'] }, dice: [],
    expected: { panelOrder: { panel: 'spells', pairs: [['Cast', 'Spellcasting']] }, scrollCalls: 0 } },
  { id: 'tabs-no-scroll', group: 'tabs-layout', name: 'Switching through all six tabs never scrolls the page',
    fixture: warlock(), action: { type: 'tab-switch', tabs: ['stats', 'combat', 'spells', 'inventory', 'features', 'log', 'stats'] }, dice: [],
    expected: { scrollCalls: 0, display: ['Ability scores'] } },

  // ================= Fight mode + initiative tracker =================
  // Tiebreaks: highest initiative first; ties go to the higher Dex
  // modifier, then the higher d20 roll.
  { id: 'fight-init-btn', group: 'fight-mode', name: 'Roll initiative button: d20 13 + Dex +2 = 15, logged, recorded in the tracker, fight mode NOT entered',
    fixture: fighter(), action: { type: 'roll-initiative-btn' }, dice: [D20(13)], bonus: 2,
    expected: { total: 15, label: 'Initiative', detail: ['d20 13 + 2 Dex = 15'], kind: '',
      combat: { active: false, entries: [{ name: 'Test Fighter', initiative: 15, roll: 13 }] },
      displayAbsent: ['Turn order', 'FIGHT MODE'] } },
  { id: 'fight-init-adv', group: 'fight-mode', name: 'Roll initiative with advantage [7, 18] keeps 18: 18 + 2 = 20',
    fixture: fighter(), action: { type: 'roll-initiative-btn', mode: 'adv' }, dice: [D20(7), D20(18)], bonus: 2,
    expected: { total: 20, label: 'Initiative', detail: ['d20 7, 18', 'kept 18', '+ 2 Dex = 20'], kind: '',
      combat: { entries: [{ name: 'Test Fighter', initiative: 20, roll: 18 }] } } },
  { id: 'fight-toggle-on', group: 'fight-mode', name: 'Fight mode toggle: body gets the fight-mode theme, Combat tab opens on the turn tracker, no combatants yet',
    fixture: fighter(), action: { type: 'fight-toggle' }, dice: [],
    expected: { bodyClass: 'fight-mode', display: ['FIGHT MODE', 'Turn order', 'Round 1', 'No combatants yet'] } },
  { id: 'fight-toggle-off', group: 'fight-mode', name: 'Fight mode toggle twice: theme and tracker both go away again',
    fixture: fighter(), action: { type: 'fight-toggle', times: 2 }, dice: [],
    expected: { bodyClassAbsent: 'fight-mode', displayAbsent: ['Turn order', 'FIGHT MODE'] } },
  { id: 'fight-start-party', group: 'fight-mode', name: 'Start combat, everyone rolls their own initiative, order sorts: Fighter 20, Warlock 13, Rogue 11; Fighter up, Warlock up next',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'combat-start' }, dice: [D20(18), D20(12), D20(7)],
    expected: { bodyClass: 'fight-mode', display: ['FIGHT MODE', 'Turn order', 'Round 1', 'Your turn', "You're up next"],
      panelOrder: { panel: 'combat', pairs: [['Turn order', 'Attacks & weapons']] },
      combat: { active: true, started: true, round: 1, current: 0,
        entries: [{ name: 'Test Fighter', initiative: 20, roll: 18 }, { name: 'Test Warlock', initiative: 13, roll: 12 }, { name: 'Test Rogue', initiative: 11, roll: 7 }] } } },
  { id: 'fight-start-waits', group: 'fight-mode', name: 'Start combat waits: nobody has rolled, no turn order yet, every sheet prompts for its own initiative',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'combat-start-wait' }, dice: [],
    expected: { bodyClass: 'fight-mode', display: ['FIGHT MODE', 'waiting for initiative', 'Combat has started', 'roll initiative', 'Waiting on: Test Fighter, Test Warlock, Test Rogue'],
      displayAbsent: ['Your turn', "You're up next"],
      combat: { active: true, started: false, entries: [], waiting: ['Test Fighter', 'Test Warlock', 'Test Rogue'] } } },
  { id: 'fight-roll-own', group: 'fight-mode', name: 'One player rolls their own initiative: Fighter 13 + 2 = 15, Warlock still waiting, no turn order yet',
    fixture: fighter(), party: [warlock()], action: { type: 'combat-roll-own' }, dice: [D20(13)], bonus: 2,
    expected: { total: 15, label: 'Initiative', detail: ['d20 13 + 2 Dex = 15'], kind: '',
      display: ['You rolled 15', 'Waiting on: Test Warlock'], displayAbsent: ['Waiting on: Test Fighter'],
      combat: { active: true, started: false, entries: [{ name: 'Test Fighter', initiative: 15, roll: 13 }], waiting: ['Test Warlock'] } } },
  { id: 'fight-mid-combat-add', group: 'fight-mode', name: 'A character added mid-combat gets the initiative prompt and joins the waiting list while the order stays live',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'combat-add-character' }, dice: [D20(18), D20(12), D20(7)],
    expected: { display: ['Combat has started', 'roll initiative', 'Waiting on: New Hero'],
      combat: { active: true, started: true, round: 1, current: 0,
        entries: [{ name: 'Test Fighter', initiative: 20 }, { name: 'Test Warlock', initiative: 13 }, { name: 'Test Rogue', initiative: 11 }],
        waiting: ['New Hero'] } } },
  { id: 'fight-next-wrap', group: 'fight-mode', name: 'Next turn advances and wraps: after 3 Nexts the round is 2 and it is the Fighter again',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'combat-next', times: 3 }, dice: [D20(18), D20(12), D20(7)],
    expected: { display: ['Round 2'], combat: { active: true, round: 2, current: 0,
      entries: [{ name: 'Test Fighter', initiative: 20 }, { name: 'Test Warlock', initiative: 13 }, { name: 'Test Rogue', initiative: 11 }] } } },
  { id: 'fight-tiebreak-dex', group: 'fight-mode', name: 'Initiative tie 17 = 17 goes to the higher Dex modifier: Rogue (Dex +4) before Fighter (Dex +2)',
    fixture: fighter(), party: [rogue()], action: { type: 'combat-start' }, dice: [D20(15), D20(13)],
    expected: { combat: { active: true, round: 1, current: 0,
      entries: [{ name: 'Test Rogue', initiative: 17, roll: 13 }, { name: 'Test Fighter', initiative: 17, roll: 15 }] } } },
  { id: 'fight-reroll', group: 'fight-mode', name: 'Re-rolling the Warlock to 19 + 1 = 20 ties the Fighter on 20; Dex tiebreak keeps the Fighter first, turn stays on the Fighter',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'combat-reroll', name: 'Test Warlock' }, dice: [D20(18), D20(12), D20(7), D20(19)],
    expected: { combat: { active: true, round: 1, current: 0,
      entries: [{ name: 'Test Fighter', initiative: 20, roll: 18 }, { name: 'Test Warlock', initiative: 20, roll: 19 }, { name: 'Test Rogue', initiative: 11, roll: 7 }] } } },
  { id: 'fight-manual-foe', group: 'fight-mode', name: 'A manual foe (Goblin, initiative 15, HP 7, AC 15) added in the DM view slots into the order between the Fighter on 20 and the Warlock on 13',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'combat-add-manual', name: 'Goblin', initiative: 15, hpMax: 7, ac: 15 }, dice: [D20(18), D20(12), D20(7)],
    expected: { dmDisplay: ['Goblin', '(foe)', '7 / 7', 'AC 15'],
      combat: { active: true, round: 1, current: 0,
        entries: [{ name: 'Test Fighter', initiative: 20 }, { name: 'Goblin', initiative: 15, manual: true, hp: { current: 7, max: 7 }, ac: 15 }, { name: 'Test Warlock', initiative: 13 }, { name: 'Test Rogue', initiative: 11 }] } } },
  { id: 'fight-bloodied', group: 'fight-mode', name: 'Bloodied shows under half HP: 44 - 23 = 21, half is 22',
    fixture: fighter(), action: { type: 'hp-damage', amount: 23 }, dice: [],
    expected: { state: { 'hp.current': 21 }, display: ['Bloodied'] } },
  { id: 'fight-not-bloodied-at-half', group: 'fight-mode', name: 'Exactly half HP is NOT bloodied: 44 - 22 = 22',
    fixture: fighter(), action: { type: 'hp-damage', amount: 22 }, dice: [],
    expected: { state: { 'hp.current': 22 }, displayAbsent: ['Bloodied'] } },
  { id: 'fight-zero-hp', group: 'fight-mode', name: 'Dropping to 0 HP logs the drop and shows the Down state',
    fixture: fighter(), action: { type: 'hp-damage', amount: 44 }, dice: [],
    expected: { total: 0, label: 'drops to 0 HP', detail: ['Unconscious'], state: { 'hp.current': 0 },
      display: ['Down', 'Death save'] } },
  { id: 'fight-zero-hp-in-fight', group: 'fight-mode', name: 'Dropping to 0 HP in fight mode brings the death-save box to the top of the Combat tab, before Attacks',
    fixture: fighter(), action: { type: 'fight-zero-hp' }, dice: [],
    expected: { total: 0, label: 'drops to 0 HP', detail: ['Unconscious'], state: { 'hp.current': 0 },
      display: ['is down', 'Death save'],
      panelOrder: { panel: 'combat', pairs: [['is down', 'Attacks & weapons']] } } },
  { id: 'fight-long-rest-in-fight', group: 'fight-mode', name: 'Long rest still works in fight mode (20/44 -> full HP) and fight mode survives it',
    fixture: fighter({ hp: { current: 20, max: 44, temp: 0 } }), action: { type: 'fight-long-rest' }, dice: [],
    expected: { state: { 'hp.current': 44 }, bodyClass: 'fight-mode', display: ['FIGHT MODE'] } },
  { id: 'fight-attack-in-fight', group: 'fight-mode', name: 'Attacks still work in fight mode: Longsword +6, d20 12 -> 18',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'fight-attack', index: 0 }, dice: [D20(18), D20(12), D20(7), D20(12)], bonus: 6,
    expected: { total: 18, label: 'Longsword attack', detail: ['d20 12 + 3 Str + 3 Proficiency = 18'], kind: '',
      combat: { active: true, entries: [{ name: 'Test Fighter', initiative: 20 }, { name: 'Test Warlock', initiative: 13 }, { name: 'Test Rogue', initiative: 11 }] } } },

  // ================= Party HP strip (fight mode only) =================
  // The strip lives in the sticky nav: one line per roster character,
  // in roster order, the active character in place and marked "You".
  { id: 'party-hp-strip', group: 'fight-mode', name: 'Fight mode shows a Party HP line for every roster character: Fighter 44/44 (active), Warlock 32/38 +5 temp, Rogue 30/30',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'fight-toggle' }, dice: [],
    expected: { bodyClass: 'fight-mode', display: ['Party HP'],
      partyHp: [{ name: 'Test Fighter', hp: '44 / 44', temp: 0, active: true }, { name: 'Test Warlock', hp: '32 / 38', temp: 5, active: false }, { name: 'Test Rogue', hp: '30 / 30', temp: 0, active: false }] } },
  { id: 'party-hp-bloodied-down', group: 'fight-mode', name: 'Strip lines show combat states: Warlock 10/38 is Bloodied, Rogue 0/30 is Down, Fighter 44/44 is neither',
    fixture: fighter(), party: [warlock({ hp: { current: 10, max: 38, temp: 0 } }), rogue({ hp: { current: 0, max: 30, temp: 0 } })], action: { type: 'fight-toggle' }, dice: [],
    expected: { display: ['Party HP', 'Bloodied', 'Down'],
      partyHp: [{ name: 'Test Fighter', hp: '44 / 44', bloodied: false, down: false }, { name: 'Test Warlock', hp: '10 / 38', bloodied: true, down: false }, { name: 'Test Rogue', hp: '0 / 30', bloodied: false, down: true }] } },
  { id: 'party-hp-live-damage', group: 'fight-mode', name: 'Damaging the Fighter 23 in fight mode updates his strip line live (44 -> 21, now Bloodied) with no reload',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'party-hp-damage', amount: 23 }, dice: [],
    expected: { state: { 'hp.current': 21 }, display: ['Party HP', 'Bloodied'],
      partyHp: [{ name: 'Test Fighter', hp: '21 / 44', bloodied: true, active: true }, { name: 'Test Warlock', hp: '32 / 38', temp: 5 }, { name: 'Test Rogue', hp: '30 / 30' }] } },
  { id: 'party-hp-live-edit', group: 'fight-mode', name: 'Typing 15 straight into the Current HP field in fight mode updates the strip line live (44 -> 15, Bloodied)',
    fixture: fighter(), party: [warlock()], action: { type: 'party-hp-edit', value: 15 }, dice: [],
    expected: { state: { 'hp.current': 15 },
      partyHp: [{ name: 'Test Fighter', hp: '15 / 44', bloodied: true, active: true }, { name: 'Test Warlock', hp: '32 / 38', temp: 5 }] } },
  { id: 'party-hp-switch', group: 'fight-mode', name: 'Tapping the Warlock line in the strip switches to the Warlock (Combat tab) and marks him active',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'party-hp-switch', name: 'Test Warlock' }, dice: [],
    expected: { state: { name: 'Test Warlock' }, display: ['Party HP'],
      partyHp: [{ name: 'Test Fighter', hp: '44 / 44', active: false }, { name: 'Test Warlock', hp: '32 / 38', temp: 5, active: true }, { name: 'Test Rogue', hp: '30 / 30', active: false }] } },
  { id: 'party-hp-end-combat', group: 'fight-mode', name: 'Ending combat removes the Party HP strip and the fight-mode theme',
    fixture: fighter(), party: [warlock()], action: { type: 'fight-toggle', times: 2 }, dice: [],
    expected: { bodyClassAbsent: 'fight-mode', displayAbsent: ['Party HP', 'FIGHT MODE'] } },
  { id: 'party-hp-no-strip-outside', group: 'fight-mode', name: 'Outside fight mode there is no Party HP strip, even with a full party',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'display' }, dice: [],
    expected: { displayAbsent: ['Party HP'] } },

  // ================= DM combat view =================
  // Foes live in the encounter only: added in the DM view, never in
  // the roster, never in the party file, gone on End combat. The
  // player sheet has no foe form and no foe Re-roll. Turn control:
  // "End my turn" only on the current character's own sheet; the DM
  // can advance (Next turn) and jump to any combatant.
  { id: 'dm-open', group: 'dm-combat', name: 'DM Combat view is reachable from the roster without opening a character',
    fixture: fighter(), party: [warlock()], action: { type: 'dm-open' }, dice: [],
    expected: { dmDisplay: ['DM Combat', 'Back to roster', 'Start combat', 'Foes live in this encounter only'], rosterDisplay: ['DM Combat'] } },
  { id: 'dm-add-foe', group: 'dm-combat', name: 'A foe added in the DM view (Goblin, init 15, HP 7, AC 15) appears in the turn order with HP and AC',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-add-foe', name: 'Goblin', initiative: 15, hpMax: 7, ac: 15 }, dice: [D20(18), D20(12), D20(7)],
    expected: { dmDisplay: ['Goblin', '(foe)', '7 / 7', 'AC 15'], rosterCount: 3,
      combat: { active: true, round: 1, current: 0,
        entries: [{ name: 'Test Fighter', initiative: 20 }, { name: 'Goblin', initiative: 15, manual: true, hp: { current: 7, max: 7 }, ac: 15 }, { name: 'Test Warlock', initiative: 13 }, { name: 'Test Rogue', initiative: 11 }] } } },
  { id: 'fight-dm-rolls-for-waiting', group: 'dm-combat', name: 'DM rolls initiative for a waiting player: Fighter 15 + 2 = 17 from the DM view, Warlock and Rogue still waiting',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-roll-for-waiting', name: 'Test Fighter' }, dice: [D20(15)],
    expected: { dmDisplay: ['Waiting on: Test Warlock, Test Rogue', 'Test Fighter'],
      combat: { active: true, started: false,
        entries: [{ name: 'Test Fighter', initiative: 17, roll: 15 }],
        waiting: ['Test Warlock', 'Test Rogue'] } } },
  { id: 'dm-foe-not-in-roster', group: 'dm-combat', name: 'A foe never leaks into the roster or the party file: after adding Goblin and going back, the roster has 3 characters and no Goblin',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-back', foe: { name: 'Goblin', initiative: 15, hpMax: 7 } }, dice: [D20(18), D20(12), D20(7)],
    expected: { rosterDisplayAbsent: ['Goblin'], storedAbsent: ['Goblin'], rosterCount: 3,
      combat: { active: true, entries: [{ name: 'Test Fighter', initiative: 20 }, { name: 'Goblin', initiative: 15, manual: true }, { name: 'Test Warlock', initiative: 13 }, { name: 'Test Rogue', initiative: 11 }] } } },
  { id: 'dm-foe-end-disappears', group: 'dm-combat', name: 'Ending combat removes the foe: Goblin is gone from the tracker and the DM view',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-end', foe: { name: 'Goblin', initiative: 15, hpMax: 7 } }, dice: [D20(18), D20(12), D20(7)],
    expected: { dmDisplay: ['No combatants yet'], dmDisplayAbsent: ['Goblin'],
      combat: { active: false, round: 1, current: 0, entries: [] } } },
  { id: 'dm-no-foe-form-on-sheet', group: 'dm-combat', name: 'No foe form on a player sheet: the Combat tab in fight mode has no "Add a foe" anywhere',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'combat-start' }, dice: [D20(18), D20(12), D20(7)],
    expected: { display: ['Turn order'], displayAbsent: ['Add a foe', '+ Add foe'] } },
  { id: 'dm-foe-bloodied', group: 'dm-combat', name: 'Damaging a foe in the DM view: Goblin 7 - 4 = 3, Bloodied (under half of 7)',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-foe-damage', name: 'Goblin', initiative: 15, hpMax: 7, amount: 4 }, dice: [D20(18), D20(12), D20(7)],
    expected: { dmDisplay: ['Goblin', '3 / 7', 'Bloodied'],
      combat: { entries: [{ name: 'Test Fighter', initiative: 20 }, { name: 'Goblin', initiative: 15, manual: true, hp: { current: 3, max: 7 } }, { name: 'Test Warlock', initiative: 13 }, { name: 'Test Rogue', initiative: 11 }] } } },
  { id: 'dm-foe-down', group: 'dm-combat', name: 'Damaging a foe to 0 in the DM view: Goblin 7 - 7 = 0, Down',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-foe-damage', name: 'Goblin', initiative: 15, hpMax: 7, amount: 7 }, dice: [D20(18), D20(12), D20(7)],
    expected: { dmDisplay: ['Goblin', '0 / 7', 'Down'],
      combat: { entries: [{ name: 'Test Fighter', initiative: 20 }, { name: 'Goblin', initiative: 15, manual: true, hp: { current: 0, max: 7 } }, { name: 'Test Warlock', initiative: 13 }, { name: 'Test Rogue', initiative: 11 }] } } },
  { id: 'dm-foe-roll-init', group: 'dm-combat', name: 'A foe added with a blank initiative rolls a d20: Goblin rolls 14, slots between the Fighter on 20 and the Warlock on 13',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-add-foe', name: 'Goblin', initiative: null, hpMax: 7 }, dice: [D20(18), D20(12), D20(7), D20(14)],
    expected: { dmDisplay: ['Goblin', '(foe)'],
      combat: { active: true, entries: [{ name: 'Test Fighter', initiative: 20 }, { name: 'Goblin', initiative: 14, roll: 14, manual: true }, { name: 'Test Warlock', initiative: 13 }, { name: 'Test Rogue', initiative: 11 }] } } },
  { id: 'dm-foe-default-hp', group: 'dm-combat', name: 'A foe added with HP max blank defaults to 10 HP',
    fixture: fighter(), party: [warlock()], action: { type: 'dm-add-foe', name: 'Goblin', initiative: 15 }, dice: [D20(18), D20(12)],
    expected: { dmDisplay: ['Goblin', '10 / 10'],
      combat: { entries: [{ name: 'Test Fighter', initiative: 20 }, { name: 'Goblin', initiative: 15, manual: true, hp: { current: 10, max: 10 } }, { name: 'Test Warlock', initiative: 13 }] } } },
  { id: 'dm-party-hp-live', group: 'dm-combat', name: 'Damaging a party member in the DM view updates the Party HP panel live: Fighter 44 - 23 = 21, Bloodied',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-party-damage', name: 'Test Fighter', amount: 23 }, dice: [D20(18), D20(12), D20(7)],
    expected: { state: { 'hp.current': 21 }, dmDisplay: ['Test Fighter', '21 / 44', 'Bloodied'] } },
  { id: 'dm-open-sheet', group: 'dm-combat', name: 'Tapping a party member in the DM view opens their sheet',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-open-sheet', name: 'Test Warlock' }, dice: [],
    expected: { state: { name: 'Test Warlock' }, display: ['Test Warlock', 'Eldritch Blast'] } },
  { id: 'dm-reroll-all', group: 'dm-combat', name: 'Re-roll all in the DM view re-rolls the party AND the foe: Warlock 16, Rogue 13, Fighter 12, Goblin 6',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-reroll-all', foe: { name: 'Goblin', initiative: 15, hpMax: 7 } }, dice: [D20(18), D20(12), D20(7), D20(10), D20(15), D20(9), D20(6)],
    expected: { dmDisplay: ['Turn order'],
      combat: { active: true, round: 1, current: 0,
        entries: [{ name: 'Test Warlock', initiative: 16 }, { name: 'Test Rogue', initiative: 13 }, { name: 'Test Fighter', initiative: 12 }, { name: 'Goblin', initiative: 6, roll: 6, manual: true }] } } },
  { id: 'dm-player-tracker-readonly', group: 'dm-combat', name: 'The player-side tracker is read-only for foes: Goblin has no Re-roll button on a player sheet',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-player-readonly', name: 'Goblin', initiative: 15, hpMax: 7 }, dice: [D20(18), D20(12), D20(7)],
    expected: { foeRerollAbsent: true,
      combat: { entries: [{ name: 'Test Fighter', initiative: 20 }, { name: 'Goblin', initiative: 15, manual: true }, { name: 'Test Warlock', initiative: 13 }, { name: 'Test Rogue', initiative: 11 }] } } },

  // ================= Turn control =================
  // "End my turn" only on the current character's own sheet; the DM
  // can advance (Next turn) and jump to any combatant. One advance
  // path (combatNext) for both.
  { id: 'dm-turn-end-my-turn', group: 'dm-combat', name: 'End my turn on the current character advances the tracker: Fighter ends, Warlock is up, no End my turn button left on the Fighter sheet',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'end-my-turn' }, dice: [D20(18), D20(12), D20(7)],
    expected: { displayAbsent: ['End my turn'], display: ["It's Test Warlock's turn"],
      combat: { active: true, round: 1, current: 1 } } },
  { id: 'dm-turn-not-my-turn', group: 'dm-combat', name: 'Another character sheet shows no End turn control: on the Warlock sheet it is the Fighter turn',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'not-my-turn', name: 'Test Warlock' }, dice: [D20(18), D20(12), D20(7)],
    expected: { displayAbsent: ['End my turn'], display: ["It's Test Fighter's turn"],
      combat: { active: true, round: 1, current: 0 } } },
  { id: 'dm-turn-dm-advance', group: 'dm-combat', name: 'The DM can advance from any turn: DM Next turn moves Fighter -> Warlock',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-next' }, dice: [D20(18), D20(12), D20(7)],
    expected: { dmDisplay: ['Turn order', 'Round 1'],
      combat: { active: true, round: 1, current: 1 } } },
  { id: 'dm-turn-dm-jump', group: 'dm-combat', name: 'The DM can jump straight to any combatant: jump to the Rogue makes it the Rogue turn, round still 1',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'dm-jump-turn', name: 'Test Rogue' }, dice: [D20(18), D20(12), D20(7)],
    expected: { dmDisplay: ['Your turn'],
      combat: { active: true, round: 1, current: 2 } } },
  { id: 'dm-turn-foe-no-end', group: 'dm-combat', name: 'A foe turn has no player End turn button: on the Goblin turn, the Fighter sheet shows no End my turn',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'foe-turn-no-end', foe: { name: 'Goblin', initiative: 15, hpMax: 7 } }, dice: [D20(18), D20(12), D20(7)],
    expected: { displayAbsent: ['End my turn'], display: ["It's Goblin's turn"],
      combat: { active: true, round: 1, current: 1 } } },
  { id: 'dm-turn-down-ends', group: 'dm-combat', name: 'Ending a turn while Down still works: Fighter at 0 HP ends his turn, Warlock is up, HP stays 0',
    fixture: fighter(), party: [warlock(), rogue()], action: { type: 'down-end-turn' }, dice: [D20(18), D20(12), D20(7)],
    expected: { state: { 'hp.current': 0 }, display: ['Down', "It's Test Warlock's turn"],
      combat: { active: true, round: 1, current: 1 } } },

  // ---- Battle map (design §8.1) -------------------------------------------
  // Desktop + tablet only, phone explicitly out of scope (Paul, 28 Nov
  // 2026). Touch drag is in scope (tablets are touch devices): the map
  // drags on pointer events, so a touch drag exercises the same path.
  // Map cases open the Maps view from the roster with two characters
  // (Fighter + Warlock); the DM pastes an image URL so the canvas and
  // tokens render. expected.mapState reads the live `map` object (or
  // values the action stashed in globalThis.__mapCase);
  // expected.mapDisplay reads the Maps view text. The three cloud
  // cases run against the harness fake cloud (tests/independent/
  // harness.js), never a live API.
  { id: 'map-grid-feet', group: 'map', name: 'Grid maths: 10 squares at 40px reads 50 ft on the ruler',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-ruler', from: [10, 10], to: [410, 10] },
    expected: { mapDisplay: ['50 ft'] } },
  { id: 'map-calibration-keeps-tokens', group: 'map', name: 'Calibration moves the grid, not the tokens: 200px for 10 squares is 20px/square, token stays on (2,0)',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-calibrate', squares: 10, drag: [40, 40, 240, 40] },
    expected: { mapState: { 'tokens.0.x': 2, 'tokens.0.y': 0, 'map.grid.sizePx': 20, 'map.grid.offsetX': 40, 'map.grid.offsetY': 40 } } },
  { id: 'map-token-snap', group: 'map', name: 'A token dragged to a fractional square snaps to the nearest whole square on release',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-drag-token', index: 0, from: [20, 20], to: [110, 25] },
    expected: { mapState: { 'tokens.0.x': 2, 'tokens.0.y': 0 } } },
  { id: 'map-token-snap-large', group: 'map', name: 'A size-2 token snaps to whole squares and renders 2x2 (80px at the 40px grid)',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-drag-token-large' },
    expected: { mapState: { 'tokens.0.x': 2, 'tokens.0.y': 0, 'tokens.0.size': 2, tokenIs80: true } } },
  { id: 'map-ruler-distance', group: 'map', name: 'Ruler: 3 squares right + 4 up reads 25 ft (3-4-5 triangle), and the ruler is not in shared state',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-ruler', from: [10, 10], to: [130, 170] },
    expected: { mapDisplay: ['25 ft'], mapState: { ruler: null } } },
  { id: 'map-ruler-zoom-invariant', group: 'map', name: 'Ruler reads the same feet at zoom 1 and zoom 2: the ruler measures squares, not screen pixels',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-ruler-zoom' },
    expected: { mapState: { feetZoom1: 25, feetZoom2: 25 } } },
  { id: 'map-ownership-own', group: 'map', name: 'Ownership: the browser that claimed a token can drag it',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-drag-token', index: 0, from: [20, 20], to: [100, 20] },
    expected: { mapState: { 'tokens.0.x': 2, 'tokens.0.y': 0 } } },
  { id: 'map-ownership-other', group: 'map', name: 'Ownership: another browser (different visitor id, not DM) cannot drag the token — refused, token does not move',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-ownership-other' },
    expected: { mapState: { 'tokens.0.x': 0, 'tokens.0.y': 0 }, toast: ["Can't move that token"] } },
  { id: 'map-ownership-dm', group: 'map', name: 'Ownership: the DM toggle can drag any token, claimed or not',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-ownership-dm' },
    expected: { mapState: { 'tokens.1.x': 4, 'tokens.1.y': 2 } } },
  { id: 'map-ownership-takeover', group: 'map', name: 'Takeover: B takes over the Fighter through the confirm modal, then A cannot drag it any more',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-takeover' },
    expected: { mapState: { 'tokens.0.ownerVisitorId': 'v-browser-b-00000002', 'tokens.0.x': 0, 'tokens.0.y': 0 }, toast: ["Can't move that token"] } },
  { id: 'map-roundtrip', group: 'map', name: 'Map round-trip: a dragged token reaches the fake cloud with rev incremented, and a poll leaves the sheet agreeing',
    fixture: fighter(), party: [warlock()], fakeCloud: true,
    action: { type: 'map-roundtrip' },
    expected: { mapState: { cloudRev: 1, cloudX: 2, cloudY: 0, sheetX: 2, sheetY: 0 } } },
  { id: 'map-stale-no-overwrite', group: 'map', name: 'Stale browser: a browser with a stale higher-rev local map adopts the live map and does not overwrite it (dirty-flag rule)',
    fixture: fighter(), party: [warlock()], fakeCloud: true,
    seed: { 'dnd-map-v1': JSON.stringify({ version: 1, rev: 99, updatedAt: '2026-11-28T11:00:00.000Z', name: 'Stale Map', map: { image: null, grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true } }, tokens: [{ id: 'tok-stale-fighter', kind: 'character', charId: 'x', foeId: null, name: 'Test Fighter', x: 1, y: 1, size: 1, color: '#2e7d32', initials: 'TF', ownerVisitorId: null, hp: { current: 44, max: 44, temp: 0 }, ac: 16, conditions: [], visible: true }], ruler: null, dm: { visitorId: null, claimedAt: null }, fog: { enabled: false, revealed: [] }, combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false }, templates: [], pings: [] }) },
    cloudSeed: { version: 1, rev: 5, updatedAt: '2026-11-28T12:00:00.000Z', name: 'Live Map', map: { image: null, grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true } }, tokens: [{ id: 'tok-live-fighter', kind: 'character', charId: 'x', foeId: null, name: 'Test Fighter', x: 7, y: 3, size: 1, color: '#2e7d32', initials: 'TF', ownerVisitorId: null, hp: { current: 44, max: 44, temp: 0 }, ac: 16, conditions: [], visible: true }], ruler: null, dm: { visitorId: null, claimedAt: null }, fog: { enabled: false, revealed: [] }, combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false }, templates: [], pings: [] },
    action: { type: 'map-stale-check' },
    expected: { mapState: { sheetX: 7, sheetY: 3, sheetRev: 5, cloudRev: 5, cloudX: 7, cloudY: 3, mapDirty: false } } },
  { id: 'map-two-browser', group: 'map', name: 'Two browsers: A moves a token, B sees it after a poll; B cannot drag A\'s token',
    fixture: fighter(), party: [warlock()], twoBrowser: true,
    action: { type: 'map-two-browser' },
    /* cloudRev 2, not 3: under intent recording B's fixture loads
       record no intent, so B's first adopt is wholesale from the
       server and B's party IS A's party — B creates no duplicate
       tokens and pushes nothing (the old rev 3 counted B's duplicate
       addToken batch, sent because the old save() marked the party
       pending and forced a merge that kept B's different-id fixture
       characters). Batch 1 is A's open + first drag, batch 2 is the
       second drag. */
    expected: { mapState: { 'tokens.0.x': 4, 'tokens.0.y': 2, cloudX: 4, cloudY: 2, cloudRev: 2 } } },
  { id: 'map-image-too-big', group: 'map', name: 'Image upload: a 20 MB file is refused by the client pre-check before anything uploads',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-image-check', file: { name: 'big.jpg', type: 'image/jpeg', size: 20 * 1024 * 1024 } },
    expected: { toast: ['over 8 MB'] } },
  { id: 'map-image-bad-type', group: 'map', name: 'Image upload: a .exe file is refused by the client pre-check',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-image-check', file: { name: 'x.exe', type: 'application/octet-stream', size: 100 } },
    expected: { toast: ['not a JPG, PNG or WebP'] } },
  { id: 'map-token-unlinked', group: 'map', name: 'Unlinked token: a token whose character left the party shows "unlinked" and only the DM can drag it',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-unlinked' },
    expected: { mapDisplay: ['unlinked'], mapState: { 'tokens.1.x': 2, 'tokens.1.y': 0 }, toast: ["Can't move that token", 'only the DM can move it'] } },
  { id: 'map-live-event-is-hint', group: 'map', name: 'Live events are hints: a token-move event moves the rendered token but does not change map.json or rev',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-live-hint' },
    gap: true,
    gapNote: 'no live channel in this build — the poll transport carries no live events, so no token-move hint can arrive; the hint path arrives with the Ably transport (later)' },
  { id: 'map-tablet-touch-drag', group: 'map', name: 'Tablet: a touch drag (pointerType touch) at an 820px viewport moves the token with grid snap',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-drag-token', index: 0, from: [20, 20], to: [100, 20], pointerType: 'touch', viewport: 820 },
    expected: { mapState: { 'tokens.0.x': 2, 'tokens.0.y': 0 } } },
  { id: 'map-tablet-layout', group: 'map', name: 'Tablet: at an 820px viewport the map view renders whole (canvas, both tokens, toolbar) and the ruler works there',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-tablet-layout' },
    expected: { mapDisplay: ['25 ft', 'Battle Map', 'Live dragging off'], mapState: { tokenCount: 2, rulerFeet: 25 } } },
  { id: 'map-offset-render', group: 'map', name: 'Grid offset: a token on (2,1) with a (40,40) grid offset renders at left 120px / top 80px, on its square',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-offset-render' },
    expected: { mapState: { 'tokens.0.x': 2, 'tokens.0.y': 1, tokenAt120x80: true } } },
  { id: 'map-offset-drop', group: 'map', name: 'Grid offset: dragging a token to the centre of (5,5) with a (40,40) offset stores (5,5), not (6,6)',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-offset-drop' },
    expected: { mapState: { 'tokens.0.x': 5, 'tokens.0.y': 5 } } },
  { id: 'map-drag-survives-rerender', group: 'map', name: 'A re-render mid-drag does not kill the drag: the release still snaps and saves (2,0)',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-drag-rerender' },
    expected: { mapState: { 'tokens.0.x': 2, 'tokens.0.y': 0 } } },
  { id: 'map-claim-second-releases-first', group: 'map', name: 'One character per browser: claiming a second character releases the first claim',
    fixture: fighter(), party: [warlock()],
    seed: { 'dnd-visitor-id-v1': 'v-browser-a-00000001' },
    action: { type: 'map-claim-second' },
    expected: { mapState: { 'tokens.0.ownerVisitorId': null, 'tokens.1.ownerVisitorId': 'v-browser-a-00000001' } } },
  { id: 'map-claim-switch-releases', group: 'map', name: '"Play a different character" releases the old claim',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-claim-unclaim' },
    expected: { mapState: { 'tokens.0.ownerVisitorId': null }, mapDisplayAbsent: ['You are playing'] } },
  { id: 'map-claim-dm-keeps-two', group: 'map', name: 'DM exception: with the DM toggle on, claiming a second character keeps both claims',
    fixture: fighter(), party: [warlock()],
    seed: { 'dnd-visitor-id-v1': 'v-browser-a-00000001' },
    action: { type: 'map-claim-dm-two' },
    expected: { mapState: { 'tokens.0.ownerVisitorId': 'v-browser-a-00000001', 'tokens.1.ownerVisitorId': 'v-browser-a-00000001' } } },
  { id: 'map-token-delete', group: 'map', name: 'Per-token delete: the DM deletes one token, it stays deleted across a reopen, and Refresh tokens from party brings it back',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-token-delete' },
    expected: { mapState: { afterDelete: 1, afterReopen: 1, afterRefresh: 2 } } },
  { id: 'map-token-edge-clamp', group: 'map', name: 'A size-4 token dragged to the far edge is clamped onto the map at (26,18), not lost off it',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-edge-clamp' },
    expected: { mapState: { 'tokens.0.x': 26, 'tokens.0.y': 18 } } },
  { id: 'map-pan-clamp', group: 'map', name: 'Pan is clamped: at zoom 2 a -5000 pan is clamped to (-1200,-900)',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-pan-clamp' },
    expected: { mapState: { panX: -1200, panY: -900 } } },
  { id: 'map-moved-by', group: 'map', name: 'A dragged token records who moved it (movedBy visitor id)',
    fixture: fighter(), party: [warlock()],
    seed: { 'dnd-visitor-id-v1': 'v-browser-a-00000001' },
    action: { type: 'map-drag-token', index: 0, from: [20, 20], to: [100, 20] },
    expected: { mapState: { 'tokens.0.x': 2, 'tokens.0.y': 0, 'tokens.0.movedBy.visitorId': 'v-browser-a-00000001' } } },
  { id: 'map-image-url-bad-ext', group: 'map', name: 'A pasted image URL ending in .html is rejected with a clear error and the existing map image is left untouched',
    fixture: fighter(), party: [warlock()],
    action: { type: 'map-image-url' },
    expected: { mapState: { 'map.image.url': 'https://example.com/maps/tavern.jpg' }, toast: ["doesn't look like a direct image link"] } },
  { id: 'map-image-url-space', group: 'map', name: 'Map image URL with a space (PR #3 fifth review, 6141811208): the paste is rejected at record time in mapSetImageUrl — the toast is shown, the local image (url and blobKey) is unchanged, the old blob is kept, and the queue is unchanged. A spy on mapDeleteImageBlob pins "the old blob is kept" (sixth review, 6143187294): the delete is never called. The record-time check was added in round 4, so this pins the behaviour rather than fixing a new bug',
    fixture: fighter(), party: [warlock()], fakeCloud: true,
    action: { type: 'map-image-url-space' },
    expected: { mapState: { 'map.image.url': 'https://example.com/maps/tavern.jpg', 'map.image.blobKey': 'bk-old-123', queueBefore: 0, queueAfter: 0, deleteBlobCalls: 0 }, toast: ["isn't a usable image URL"] } },
  { id: 'map-image-url-space-flush', group: 'map', name: 'Map 400 drop (PR #3 fifth review, 6141811208): a setImage op that slips past record-time validation (a URL with a space, injected straight into the queue) 400s with failedOpIndex 0; the client drops it and re-flushes the valid setName behind it, so the server image is unchanged, the new name lands, and the queue drains',
    fixture: fighter(), party: [warlock()], fakeCloud: true,
    action: { type: 'map-image-url-space-flush' },
    expected: { mapState: { 'map.image.url': 'https://example.com/maps/tavern.jpg', serverImageUrl: 'https://example.com/maps/tavern.jpg', serverName: 'Tavern Map', queueAfter: 0 } } },
  { id: 'map-claim-taken-over', group: 'map', name: 'Footer claim vs map claim: the identity panel follows the LIVE server token owner — after B takes the Fighter over, A sees the taken-over panel and Re-claim (never "You are playing X"); Re-claim hands it back; a release puts the panel back to "You are playing X"',
    fixture: fighter(), party: [warlock()], fakeCloud: true,
    seed: { 'dnd-visitor-id-v1': 'v-browser-a-00000001' },
    action: { type: 'map-claim-taken-over' },
    expected: { mapState: { phaseA_banner: true, phaseA_playing: false, phaseB_banner: false, phaseB_playing: true, phaseC_banner: true, phaseC_playing: false, phaseD_banner: false, phaseD_playing: true } } },

  // Sync-protocol cases (SYNC_PROTOCOL.md, SYNC_DESIGN.md §10). Two
  // browsers sharing one harness fake cloud; the scenarios live in
  // run.js (runSyncCase). expected.syncState reads the scenario's
  // ctx.actual — server store + each browser's adopted state.
  { id: 'sync-r1-party-wipe', group: 'sync', name: 'R1 party wipe: a stale browser edits after another browser added a character — all three survive',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-r1' },
    expected: { syncState: { serverCharCount: 3, serverRev: 3, serverNames: 'New Hero,Test Fighter,Test Warlock', fighterRolls: 1, bCharCount: 3 } } },
  { id: 'sync-r2-map-claim-survives-move', group: 'sync', name: 'R2 mover clobbers claim: A claims a token, B moves a different token — B\'s flush must not drop A\'s claim',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-r2' },
    expected: { syncState: { serverRev: 2, fighterOwner: 'v-browser-a-00000001', warlockX: 4, warlockY: 2, bFighterOwner: 'v-browser-a-00000001' } } },
  { id: 'sync-r2b-inflight-overtaken', group: 'sync', name: 'R2b in-flight POST overtaken: A\'s move POST is held in flight while B\'s move lands first — the overtaken write must 409 and rebase, not silently win',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-r2b' },
    expected: { syncState: { serverRev: 3, fighterX: 2, fighterY: 0, warlockX: 4, warlockY: 2, fighterOwner: 'v-browser-a-00000001' } } },
  { id: 'sync-r3-debounce-window', group: 'sync', name: 'R3 debounce-window loss: two moves inside one 800ms debounce, then a remote state is polled in — the second move must survive',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-r3' },
    expected: { syncState: { serverRev: 3, fighterX: 3, fighterY: 0, warlockX: 5, warlockY: 5 } } },
  { id: 'sync-r4-map-init-race', group: 'sync', name: 'R4 map init-race: the map is opened before init completes against a server with a deleted token — no resurrection, no duplicate token',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-r4' },
    expected: { syncState: { sheetTokenCount: 1, sheetTokenIsFighter: true, sheetFighterX: 2, sheetFighterY: 2, sheetFighterOwner: 'v-browser-other-00000009', sheetHasWarlock: false, serverTokenCount: 1, serverDeletedHasWarlock: true, mapPosts: 0 } } },
  { id: 'sync-r5-two-combat-writers', group: 'sync', name: 'R5 two legitimate writers: A adds a foe entry, B adds an initiative entry — both survive in the server combat doc',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-r5' },
    expected: { syncState: { serverRev: 3, serverEntries: 'Goblin,Test Fighter', aEntries: 'Goblin,Test Fighter', bEntries: 'Goblin,Test Fighter' } } },
  { id: 'sync-r6-offline-then-online', group: 'sync', name: 'R6 offline-then-online: mutations made while the server 500s queue, show "Not saved to cloud — retrying", and land once the server is back',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-r6' },
    expected: { syncState: { rollsBeforeRecovery: 0, serverRolls: 2, statusSaved: true } } },
  { id: 'sync-r7-beacon-flush', group: 'sync', name: 'R7 tab-closed-mid-write: a pending op flushed via window.DND_SYNC.flushBeacon() before the debounce fires must reach the server',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-r7' },
    expected: { syncState: { beaconPosts: 1, serverRolls: 1, serverRev: 2 } } },
  { id: 'sync-version-poll', group: 'sync', name: 'Version-check polling: with revs unchanged a tick reads /api/versions and fetches no document; when one doc\'s rev moves, only that doc is fetched',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-version-poll' },
    expected: { syncState: { tick1Versions: 1, tick1Party: 0, tick1Combat: 0, tick1Map: 0, tick1Rolls: 0, tick2Versions: 1, tick2Party: 0, tick2Combat: 0, tick2Map: 1, tick2Rolls: 0, adoptedTokens: 1 } } },
  { id: 'sync-diff-roundtrip', group: 'sync', name: 'Diff round-trips: a map write and a roll append are adopted exactly as the server returns them (serverRev + writeId match)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-diff-roundtrip' },
    expected: { syncState: { serverMapRev: 1, mapRevMatch: true, mapWriteIdMatch: true, serverRollsRev: 1, rollsRevMatch: true, rollsWriteIdMatch: true, rollsEntries: 1, rollsChar: 'Test Fighter', rollsTotal: 17 } } },
  { id: 'sync-delete-tombstone', group: 'sync', name: 'Delete vs edit: B deletes a character while A edits it — the character stays deleted, and a later re-upsert of the same id is rejected (tombstoned)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-delete-tombstone' },
    expected: { syncState: { serverCharCount: 1, serverHasWarlock: false, aCharCount: 1, reupsertOk: true, reupsertRejected: true, reupsertServerRev: 2 } } },
  { id: 'sync-claim-rejected', group: 'sync', name: 'Map claim, first-claim-wins: a claim by B on a token A holds is rejected (claimed) unless force is set',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-claim-rejected' },
    expected: { syncState: { plainRejected: true, plainOwner: 'v-browser-a-00000001', plainRev: 1, forceApplied: true, forceOwner: 'v-browser-b-00000002', forceRev: 2 } } },
  { id: 'sync-rolls-shared', group: 'sync', name: 'Rolls: a dice roll appears in the server log and in the other browser\'s roster panel after a poll; the DM hide toggle hides it there but not in the DM view',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-rolls-shared' },
    expected: { syncState: { serverRolls: 1, serverRollChar: 'Test Fighter', serverRollTotal: 17, bSawRoll: true, bHiddenNote: true, bHiddenHidesRoll: true, dmStillSeesRoll: true, dmToggleShows: true } } },
  { id: 'sync-rolls-dedupe', group: 'sync', name: 'Rolls: the same roll uid appended twice lands once (uid dedupe)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-rolls-dedupe' },
    expected: { syncState: { firstApplied: true, firstRev: 1, entriesAfterFirst: 1, secondRejected: true, entriesAfterSecond: 1, secondRev: 1 } } },
  { id: 'sync-orphan-after-adopt', group: 'sync', name: 'Orphaned bindings after adoption: a roll, its flush, and the flush\'s own adopt must not orphan the open sheet — the next roll without re-opening must land',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-orphan-after-adopt' },
    expected: { syncState: { serverRolls: 2, localRolls: 2, serverRev: 3 } } },
  { id: 'sync-rebind-remote-edit', group: 'sync', name: 'Re-bind on a genuine remote edit: B rolls on the Fighter A is viewing — A\'s poll must re-render the sheet with a "Sheet refreshed" note, and A\'s next roll must land',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-rebind-remote-edit' },
    expected: { syncState: { serverRolls: 2, aLocalRolls: 2, serverRev: 3, refreshedToast: true } } },
  { id: 'sync-status-readout', group: 'sync', name: 'Sync-status readout: window.DND_SYNC.stats() agrees with the fake cloud counters across a versions-only tick and a map-fetch tick, and the More-menu panel renders the same numbers',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-status-readout' },
    expected: { syncState: { tick1VersionsStats: 1, tick1VersionsCalls: 1, tick1PartyStats: 0, tick1PartyCalls: 0, tick1CombatStats: 0, tick1CombatCalls: 0, tick1MapStats: 0, tick1MapCalls: 0, tick1RollsStats: 0, tick1RollsCalls: 0, tick2VersionsStats: 1, tick2VersionsCalls: 1, tick2MapStats: 1, tick2MapCalls: 1, tick2PartyStats: 0, tick2PartyCalls: 0, lastSavedAtSet: true, panelShowsVersions: true, panelShowsParty: true, panelShowsMap: true, panelShowsSaveState: true, panelShowsSessionOnly: true, adoptedTokens: 1 } } },
  { id: 'sync-roster-loading-local', group: 'sync', name: 'First-load empty roster (local-only): the first paint says "Loading your party…", never "No heroes yet", and once the blob_not_configured read settles the real empty roster shows',
    sync: true,
    action: { type: 'sync-roster-loading-local' },
    expected: { syncState: { immediateLoading: true, immediateNoHeroes: true, immediatePending: true, afterNoHeroes: true, afterLoading: true, afterReady: true } } },
  { id: 'sync-roster-loading-empty-cloud', group: 'sync', name: 'First-load empty roster (empty cloud party): the first paint says "Loading your party…", and once the successful empty read settles the real empty roster shows',
    sync: true,
    action: { type: 'sync-roster-loading-empty-cloud' },
    expected: { syncState: { immediateLoading: true, immediateNoHeroes: true, immediatePending: true, afterNoHeroes: true, afterLoading: true, afterReady: true } } },
  { id: 'sync-last-roll-adopt', group: 'sync', name: '"Last roll" is this-session only, sync half: B joins after A rolled (first adopt = baseline, "No rolls yet"), then A rolls again mid-fight and B\'s poll marks it — B\'s sheet shows "Last roll: 14 · Dexterity check"',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-last-roll-adopt' },
    expected: { syncState: { bJoinNoRolls: true, bJoinShowsLast: false, bAfterShowsLast: true, bAfterShowsDex: true, bLocalRolls: 2, serverRolls: 2 } } },

  // Field-level party sync (30 Nov 2026): the DM-damage-vs-roll
  // lost-update regression and the three new party ops. The two
  // UI-driven cases FAIL on the old whole-character upsert code (the
  // 409 rebase keeps the whole local copy and silently drops the
  // other browser's change); the op-level cases exercise the op
  // contract directly through the fake cloud, the way
  // sync-rolls-dedupe and sync-claim-rejected do.
  { id: 'sync-field-dm-damage-vs-roll', group: 'sync', name: 'REGRESSION (live lost-update bug): DM deals 7 damage and saves; the player rolls before seeing it, 409s, rebases and retries — the DM damage AND the player roll must both survive',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-field-dm-damage-vs-roll' },
    expected: { syncState: { serverHp: 37, serverTemp: 0, serverRolls: 1, serverRollTotal: 18, bHp: 37, bRolls: 1, serverRev: 3 } } },
  { id: 'sync-field-concurrent-adjusthp', group: 'sync', name: 'Two concurrent adjustHp (-7 and -7) both count: the second writer 409s, rebases its delta onto the first writer\'s HP, and retries — server ends at 30, not 37',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-field-concurrent-adjusthp' },
    expected: { syncState: { serverHp: 30, serverTemp: 0, bHp: 30, serverRev: 3 } } },
  { id: 'sync-field-appendroll-dedupe', group: 'sync', name: 'appendRoll dedupe: the same personal-log entry uid appended twice lands once (second rejected duplicate, no rev bump)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-field-appendroll-dedupe' },
    expected: { syncState: { firstApplied: true, firstRev: 2, entriesAfterFirst: 1, secondRejected: true, entriesAfterSecond: 1, secondRev: 2 } } },
  { id: 'sync-field-updatecharacter-clash', group: 'sync', name: 'updateCharacter same-field clash: A sets Poisoned, B sets Prone on the same conditions field — last-write-wins per field, B\'s value stands and both browsers agree with the server',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-field-updatecharacter-clash' },
    expected: { syncState: { serverConditions: 'Prone', bConditions: 'Prone', serverRev: 3 } } },
  { id: 'sync-field-ifmatch-cas', group: 'sync', name: 'ifMatch CAS: two writers POST against the same baseRev — exactly one gets 200 and one gets 409, and only the winner\'s op lands',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-field-ifmatch-cas' },
    expected: { syncState: { statuses: '200,409', serverRev: 2, serverHp: 37 } } },
  { id: 'sync-field-first-write-race', group: 'sync', name: 'First-write race: two writers POST baseRev 0 against an empty party store — exactly one gets 200 and one gets 409, and only the winner\'s character lands',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-field-first-write-race' },
    expected: { syncState: { statuses: '200,409', serverRev: 1, characters: 1 } } },
  { id: 'sync-intent-heal-full-hp-vs-damage', group: 'sync', name: 'INTENT (roadmap item 2): heal at full HP vs concurrent DM damage — A heals +5 at full HP (44/44) while B deals 7 damage first; the heal is a recorded adjustHp(+5), not a diffed zero, so both survive (server 42). FAILS on the old inference code (server stays 37)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-heal-full-hp-vs-damage' },
    expected: { syncState: { serverHp: 42, serverTemp: 0, aHp: 42, bHp: 37, serverRev: 3 } } },
  { id: 'sync-intent-delete-explicit', group: 'sync', name: 'INTENT (roadmap item 2): delete is explicit — A removes the Warlock from local state with NO delete action; the flush must not delete it on the server, and the merge restores it locally on the next 409. FAILS on the old inference code (the diff deletes the Warlock)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-delete-explicit' },
    expected: { syncState: { serverCharCount: 2, serverHasWarlock: true, aCharCount: 2, aHasWarlock: true, serverRev: 3, serverRolls: 2 } } },
  { id: 'sync-intent-slot-spend-vs-damage', group: 'sync', name: 'INTENT (roadmap item 2): slot spend vs concurrent damage — A spends the Warlock level-3 slot (used 1 -> 2) while B deals 7 damage (temp absorbs, 32 -> 30); both the field intent and the hp intent survive. Regression guard: passes on the old inference too',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-slot-spend-vs-damage' },
    expected: { syncState: { serverSlots3Used: 2, serverHp: 30, serverTemp: 0, aHp: 30, aSlots3Used: 2, bHp: 30, serverRev: 3 } } },
  { id: 'sync-intent-prune-unsent-aba', group: 'sync', name: 'PRUNE (review fix 1): A toggles Prone on then off inside one debounce window, so the queue holds [on, off] and the adopted doc still has conditions []; B\'s roll moves the rev, so A\'s flush 409s and the adopt prunes. The prune must not drop the never-sent "off" — the server ends with conditions [] (not [\'Prone\']). FAILS on the old prune (server conditions [\'Prone\'])',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-prune-unsent-aba' },
    expected: { syncState: { serverConditions: '', aConditions: '', serverRev: 3, serverRolls: 1 } } },
  { id: 'sync-intent-prune-unsent-map', group: 'sync', name: 'PRUNE (review fix 1, map): A drags the Fighter token to (5,5) then back to (0,0) inside one debounce window, so the queue holds [move (5,5), move (0,0)] and the adopted doc still has the token at (0,0). A remote write lands and A polls it in before its own flush. The prune must not drop the never-sent "back" move — the server ends (0,0). FAILS on the old prune (server Fighter (5,5))',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-prune-unsent-map' },
    expected: { syncState: { serverRev: 3, fighterX: 0, fighterY: 0, warlockX: 5, warlockY: 5 } } },
  { id: 'sync-intent-splice-after-prune', group: 'sync', name: 'DRAIN (review fix 2): A\'s roll + slot spend POST lands on the server but its 200 is delayed; while it is in flight A deals 7 damage and toggles Prone, then polls. The poll must be skipped while in flight and the 200 must drain by identity — the damage and the toggle land (server Warlock 30 HP, temp 0, [\'Prone\']). FAILS on the old code (count splice deletes the damage and the toggle: server HP 32, conditions [])',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-splice-after-prune' },
    expected: { syncState: { serverHp: 30, serverTemp: 0, serverConditions: 'Prone', serverRolls: 1, serverSlots3Used: 2, aHp: 30, serverRev: 3 } } },
  { id: 'sync-intent-409-lost-200', group: 'sync', name: '409 ORDER (PR #3 second review): A toggles Prone on the Fighter and adds a new character in one flush batch; the POST lands but its response is lost (apply-then-fail), so A\'s retry ~2s later gets a 409. Meanwhile B adopts the batch and deals 7 damage to the new character. The 409 handler must adopt (and prune) FIRST — the server ends with New Hero at 3 HP and the Fighter Prone at rev 3, and A\'s local New Hero is refreshed to 3 HP too. FAILS on the old code (resolve-before-adopt re-sends the upsert: New Hero back to 10 HP at rev 4)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-409-lost-200' },
    expected: { syncState: { serverHeroHp: 3, serverHeroTemp: 0, serverConditions: 'Prone', serverRev: 3, aHeroHp: 3 } } },
  { id: 'sync-intent-409-replace-sheet', group: 'sync', name: '409 REPLACE (PR #3 third review): B rolls (rev 2), then A replaces the Fighter in place with a Foundry import — same id, name "Imported Fighter", level 9 — and flushes with a stale baseRev, so the POST 409s. The prune must NOT drop the replace as "already reflected" (the id existed before the op was recorded) and the pruned-add refresh must not overwrite the local copy with the server\'s. The server ends with "Imported Fighter" level 9 at rev 3, and A\'s local copy matches. FAILS on the old code (the import vanishes from both sides: server "Test Fighter" level 5, local "Test Fighter", queue 0)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-409-replace-sheet' },
    expected: { syncState: { serverName: 'Imported Fighter', serverLevel: 9, serverRev: 3, aName: 'Imported Fighter', aLevel: 9, aQueue: 0 } } },
  { id: 'sync-intent-spell-cast-blocks-queue', group: 'sync', name: 'CAST BLOCKS QUEUE (PR #3 third review): A casts a cantrip (total "—") then a levelled spell (total "Cast") on the Warlock. The server rejects non-numeric totals with a 400 for the whole batch, and the old flush retried a 400 forever — so on the old code the slot spend never lands (slots stay 1, rev stays 1, queue stays blocked). The fix drops the non-numeric appendRoll at record time, so the slot spend lands (slots used 2, rev 2, queue empty); both cast announcements stay in the LOCAL log only (2 entries) and never reach the server log (0)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-spell-cast-blocks-queue' },
    expected: { syncState: { serverSlots3Used: 2, serverRev: 2, aQueue: 0, aLocalLog: 2, serverLog: 0 } } },
  { id: 'sync-intent-409-refresh-keeps-later-edit', group: 'sync', name: '409 REFRESH KEEPS LATER EDIT (PR #3 third review): after the lost 200, A edits New Hero\'s notes to "A typed this", then B writes (damage to 3 HP) and A\'s flush 409s. The pruned-add refresh must NOT wipe the still-queued notes edit from A\'s local copy — the fix folds queued intents onto the refreshed clone. The server ends with notes "A typed this", New Hero 3 HP at rev 4, and A\'s local notes match. FAILS on the old code (A\'s local notes stay "" while the server holds "A typed this")',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-409-refresh-keeps-later-edit' },
    expected: { syncState: { serverNotes: 'A typed this', aNotes: 'A typed this', serverHeroHp: 3, serverRev: 4, aQueue: 0 } } },
  { id: 'sync-intent-400-drop-and-reflush', group: 'sync', name: '400 DROP AND REFLUSH (PR #3 fourth review): the roster is full at 50, so A\'s batch [notes edit (valid), add 51st character (upsert, invalid)] 400s with failedOpIndex 1. The fix drops only the upsert and re-flushes the notes edit, a later edit still flows, and the refused character is removed locally on the drop (fifth review, 6141811208): the server ends with the notes, 50 characters, rev 3, an empty queue, and 50 characters locally. The removal is persisted and re-rendered (sixth review, 6143187294): the sheet no longer shows the removed character and localStorage holds 50. FAILS on the old code (the queue stays blocked: the notes never land, rev stays 1, queue stays 2)',
    fixture: fighter(), party: fullRoster(49), sync: true,
    action: { type: 'sync-intent-400-drop-and-reflush' },
    expected: { syncState: { serverNotes: 'After the drop', serverRoster: 50, serverRev: 3, aQueue: 0, aRoster: 50, aSheetHidden: true, aRosterVisible: true, aStoredRoster: 50 } } },
  { id: 'sync-intent-400-drop-party-add-only', group: 'sync', name: '400 DROP PARTY ADD-ONLY (PR #3 seventh review, 6144077110): the roster is full at 50, so A adds a 51st character and nothing else — the batch [upsert] 400s with failedOpIndex 0. The fix drops the upsert and removes the refused character locally, persists it and re-renders: the server stays at 50 characters, rev 1, the queue drains, 50 characters locally and in localStorage, and the sheet no longer shows New Hero. FAILS on the 4a4b1b0 client (the removal is state-only: localStorage still holds 51 characters and the sheet still shows New Hero); passes on the 4f2945d client, where round 6 already fixed the sheet-open path — it pins the round-6 persist+re-render, not the round-7 condition. The existing add+notes case does NOT cover this: the notes edit makes the re-flush adopt and origSave(), so its aStoredRoster assertion passes on the old client too',
    fixture: fighter(), party: fullRoster(49), sync: true,
    action: { type: 'sync-intent-400-drop-party-add-only' },
    expected: { syncState: { serverRoster: 50, serverRev: 1, aQueue: 0, aRoster: 50, aStoredRoster: 50, aSheetHidden: true, aRosterVisible: true } } },
  { id: 'sync-intent-400-drop-party-add-only-roster', group: 'sync', name: '400 DROP PARTY ADD-ONLY, BACK TO ROSTER (PR #3 seventh review, 6144077110): the same add-only drop, but the player taps back to the roster before the 400 returns — activeId is then null, so the removed character was NOT the open one and the old code never re-renders: the roster keeps showing the removed card until the next render. The fix re-renders when the roster view is showing too (renderRoster() only switches to the roster view, so it never pulls anyone off an open sheet). FAILS on the 4f2945d client as well as 4a4b1b0 (the ghost card stays on the roster; on 4a4b1b0 localStorage still holds 51 too, but on 4f2945d the round-6 unconditional origSave() already persists 50, so only the ghost-card assertion fails there) — this is the case that pins the round-7 condition itself',
    fixture: fighter(), party: fullRoster(49), sync: true,
    action: { type: 'sync-intent-400-drop-party-add-only-roster' },
    expected: { syncState: { serverRoster: 50, serverRev: 1, aQueue: 0, aRoster: 50, aStoredRoster: 50, aRosterShowsNewHero: false } } },
  { id: 'sync-intent-400-drop-combat', group: 'sync', name: '400 DROP COMBAT (PR #3 fifth review, 6141811208): the combat tracker is full at 50 entries, so A\'s batch [add 51st foe (invalid), damage an existing foe (valid)] 400s with failedOpIndex 0. The fix drops only the addEntry and re-flushes the valid edit: the server ends with 50 entries, the damaged foe at 7 HP, rev 2, and an empty queue with 50 entries locally. This pins the round-4 drop behaviour rather than the round-5 local removal (sixth review, 6143187294): with a valid edit behind it the re-flushed damage gets a 200 and the combat adopt merges the local-only foe away, so the removal block is covered by sync-intent-400-drop-combat-add-only instead. PASSES on the old client with the new harness',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-400-drop-combat' },
    expected: { syncState: { serverEntries: 50, serverFoeHp: 7, serverRev: 2, aQueue: 0, aEntries: 50 } } },
  { id: 'sync-intent-400-drop-combat-add-only', group: 'sync', name: '400 DROP COMBAT ADD-ONLY (PR #3 sixth review, 6143187294): the combat tracker is full at 50 entries, so A adds a 51st foe and nothing else — the batch [addEntry] 400s with failedOpIndex 0. The fix drops the addEntry and removes the refused foe locally, persists it and re-renders the DM view: the server stays at 50 entries, rev 1, the queue drains, 50 entries locally and in localStorage, and the DM view no longer shows Foe 51. FAILS on the old code (the removal is state-only: localStorage still holds 51 entries and the DM view still shows Foe 51)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-400-drop-combat-add-only' },
    expected: { syncState: { serverEntries: 50, serverRev: 1, aQueue: 0, aEntries: 50, aStoredEntries: 50, aDmShowsFoe51: false } } },
  { id: 'sync-intent-400-drop-rolls', group: 'sync', name: '400 DROP ROLLS (PR #3 fifth review, 6141811208): a rolls batch [cantrip-style entry with a non-numeric total (invalid), a valid Strength check (total 17)] 400s with failedOpIndex 0. The fix drops only the bad entry and re-flushes the valid one, so the server holds 1 entry (the valid roll) and the queue drains. This pins the round-4 drop behaviour rather than fixing a new bug (sixth review, 6143187294): it passes on the old client too — the "fails on pristine" result comes only from the new harness mirror. PASSES on the old client with the new harness',
    fixture: fighter(), sync: true,
    action: { type: 'sync-intent-400-drop-rolls' },
    expected: { syncState: { serverRolls: 1, serverRollTotal: 17, aQueue: 0 } } },
  { id: 'sync-intent-409-aba-field', group: 'sync', name: '409 A->B->A FIELD (PR #3 fourth review, fuzzer seed 4243): A sets the Warlock inspiration on and flushes (server true, rev 2). B, still on the old baseline, toggles inspiration on then off inside one debounce window, so the queue holds [on, off] and B\'s local value nets back to false. B\'s flush 409s and the merge must preserve the touched field from local — the server and B both end with inspiration false at rev 3, queue empty. FAILS on the old code (the merge takes the server\'s intermediate true, the retry lands false on the server, and B\'s local stays true with an empty queue)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-409-aba-field' },
    expected: { syncState: { serverInspiration: false, bInspiration: false, aInspiration: false, serverRev: 3, bQueue: 0 } } },
  { id: 'sync-intent-409-aba-deathsaves', group: 'sync', name: '409 A->B->A DEATH SAVES (PR #3 fifth review, 6141811208): A sets the Warlock death-save successes to 1 and flushes (server succ 1, rev 2). B, still on the old baseline, toggles the success pip on then off inside one debounce window, so the queue holds [succ 1, succ 0] and B\'s local value nets back to 0. B\'s flush 409s and the merge must preserve the touched deathSaves from local — the server and B both end with succ 0 at rev 3, queue empty. FAILS on the old code (deathSaves is excluded from the touched-field preservation, so the merge takes the server\'s intermediate 1 and B\'s local stays 1 with an empty queue)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-409-aba-deathsaves' },
    expected: { syncState: { serverSucc: 0, bSucc: 0, aSucc: 0, serverRev: 3, bQueue: 0 } } },
  { id: 'sync-intent-409-aba-ruleset', group: 'sync', name: '409 A->B->A RULESET (PR #3 sixth review, 6143187294; fuzzer seed 2028): A sets the ruleset to 5e2024 and flushes (server 5e2024, rev 2). B, still on the old baseline, flips the picker to 5e2024 and back to 5e2014 inside one debounce window, so the queue holds [setRuleset 5e2024, setRuleset 5e2014] and B\'s local value nets back to 5e2014. B\'s flush 409s and the adopt must NOT take the server\'s intermediate 5e2024 while a setRuleset intent is pending — the server and B both end with ruleset 5e2014 at rev 3, queue empty. This pins the guard rather than catching a live-client regression: on the real client the flush-success adopt re-runs the ruleset line against the pre-flush baseline, so the sequence converges even without the guard — the case PASSES on the old client too. The failing evidence is fuzzer seed 2028 (the fuzzer\'s flush-success reconcile passes the adopted doc as both old and new, so it cannot self-heal the same way)',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-intent-409-aba-ruleset' },
    expected: { syncState: { serverRuleset: '5e2014', bRuleset: '5e2014', aRuleset: '5e2014', serverRev: 3, bQueue: 0 } } },
  { id: 'sync-convergence-fuzz', group: 'sync', name: 'Convergence fuzz (roadmap item 1): three simulated browsers make random edits with random timings (150 steps each, seeds 20261130/7/99) — all must converge with no edit lost; the DM-damage-vs-roll mini-scenario must pass in the new model and lose the damage in the old whole-character model',
    fixture: fighter(), party: [warlock()], sync: true,
    action: { type: 'sync-convergence-fuzz' },
    expected: { syncState: { runs: 3, failures: 0, oldModelLostDamage: true } } },

  // Session-only "Last roll" and shared-log rendering (30 Nov 2026
  // fixes). The local cases run against the stub fetch; the shared-log
  // case runs against the fake cloud seeded with entries whose `at`
  // the fake cloud stores verbatim (no server coercion there).
  { id: 'sync-last-roll-preseeded', group: 'sync', name: '"Last roll" is this-session only, local half: a character whose dice log was seeded in a previous session (no uid) shows "No rolls yet", never the old roll',
    fixture: fighter({ diceLog: [{ t: '08:41', label: 'Initiative', total: 7, detail: 'd20 5 + 2', kind: '' }] }),
    action: { type: 'display' },
    expected: { display: ['No rolls yet'], displayAbsent: ['Last roll:'] } },
  { id: 'sync-last-roll-in-session', group: 'sync', name: '"Last roll" is this-session only, positive path: a roll made in this session shows in the quick bar (Strength check 14 + 3 = 17)',
    fixture: fighter(),
    action: { type: 'roll-ability', key: 'str' }, dice: [D20(14)], bonus: 3,
    expected: { total: 17, display: ['Last roll: 17 · Strength check'] } },
  { id: 'sync-last-roll-corvum', group: 'sync', name: '"Last roll" is this-session only, example character: Corvum ships with pre-seeded dice log entries, and his sheet correctly shows "No rolls yet" until someone rolls',
    fixture: fighter(),
    action: { type: 'load-example' },
    expected: { display: ['No rolls yet'], displayAbsent: ['Last roll:'] } },
  { id: 'sync-rolls-bad-date', group: 'sync', name: '"Invalid Date" in the shared dice log: entries whose `at` is a numeric string or unparseable still render (with no timestamp), never as "Invalid Date"',
    fixture: fighter(), fakeCloud: true,
    cloudSeedRolls: { serverRev: 1, writeId: 'w-seed-1', updatedAt: '2026-11-30T00:00:00.000Z', hidden: false, entries: [{ seq: 1, uid: 'u-numstr', visitorId: 'v-x', charName: 'Test Fighter', label: 'Strength check', total: 17, detail: 'd20 14 + 3', kind: '', at: '1764451200000' }, { seq: 2, uid: 'u-bad', visitorId: 'v-x', charName: 'Test Warlock', label: 'Arcana check', total: 9, detail: 'd20 5 + 4', kind: '', at: 'not-a-date' }], blobConfigured: true },
    action: { type: 'rolls-bad-date' },
    expected: { rosterDisplay: ['Strength check', 'Arcana check'], rosterDisplayAbsent: ['Invalid Date'] } },
];

module.exports = { CASES: CASES };
