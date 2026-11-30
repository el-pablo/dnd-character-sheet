// rules.js — INDEPENDENT D&D 5e (SRD 5.1) rules engine.
//
// Re-implemented from the rules themselves (Player's Handbook / SRD 5.1).
// It does NOT import, read, or copy any code from the character sheet
// (~/workspace/dnd-vercel/index.html, js/, data/). The only shared
// knowledge is the rules text: modifier table, proficiency table, class
// hit dice, 2014 racial ability increases, and the SRD weapon/armour
// tables as published. If this file and the sheet disagree, the sheet
// is wrong until proven otherwise — never weaken an expectation here
// to match the sheet.

'use strict';

// ---- Ability scores -------------------------------------------------------
function abilityMod(score) {
  // PHB: modifier = floor((score - 10) / 2). Negative scores work the
  // same way: 8 -> -1, 7 -> -2, 1 -> -5.
  return Math.floor((score - 10) / 2);
}

function fmtMod(m) { return (m >= 0 ? '+' : '') + m; }

// ---- Proficiency ----------------------------------------------------------
function profBonus(level) {
  // PHB proficiency bonus table.
  if (level <= 4) return 2;
  if (level <= 8) return 3;
  if (level <= 12) return 4;
  if (level <= 16) return 5;
  return 6;
}

// ---- Skills / saves -------------------------------------------------------
// prof: 0 = not proficient, 1 = proficient, 2 = expertise (double PB).
function skillBonus(abilityScore, prof, level) {
  return abilityMod(abilityScore) + prof * profBonus(level);
}
function saveBonus(abilityScore, proficient, level) {
  return abilityMod(abilityScore) + (proficient ? profBonus(level) : 0);
}

// ---- d20 rolls ------------------------------------------------------------
// faces: array of natural d20 results in the order rolled, e.g. [12] or
// [7, 18] for advantage/disadvantage. Returns the kept die, the total,
// and whether it is a critical hit (natural 20) or fumble (natural 1).
function d20Roll(faces, bonus, mode) {
  var kept;
  if (mode === 'adv') kept = Math.max(faces[0], faces[1]);
  else if (mode === 'dis') kept = Math.min(faces[0], faces[1]);
  else kept = faces[0];
  return {
    rolls: faces.slice(),
    kept: kept,
    total: kept + bonus,
    isCrit: kept === 20,
    isFumble: kept === 1,
  };
}

// ---- Attacks --------------------------------------------------------------
// Attack bonus = ability modifier + proficiency bonus (if proficient
// with the weapon; the sheet assumes proficiency for attacks it holds).
function attackBonus(abilityScore, level, proficient) {
  return abilityMod(abilityScore) + (proficient === false ? 0 : profBonus(level));
}

// Which ability drives a weapon attack (SRD 5.1): ranged -> Dex;
// finesse -> higher of Str/Dex; anything else melee -> Str.
function weaponAbility(kind, props, strScore, dexScore) {
  if (/ranged/i.test(kind || '')) return 'dex';
  if (/finesse/i.test(props || '')) return abilityMod(dexScore) >= abilityMod(strScore) ? 'dex' : 'str';
  return 'str';
}

// ---- Damage ---------------------------------------------------------------
// Parse "2d6+3", "1d8", "d6-1", or a flat number "1" / "1d10+4".
function parseDice(expr) {
  var s = String(expr || '').replace(/\s+/g, '');
  var m = s.match(/^(\d*)d(\d+)([+-]\d+)?$/i);
  if (m) return { count: parseInt(m[1] || '1', 10), sides: parseInt(m[2], 10), bonus: parseInt(m[3] || '0', 10) };
  var n = parseInt(s, 10);
  if (!isNaN(n)) return { count: 0, sides: 0, bonus: n };
  return null;
}

// Damage roll. On a critical hit the DAMAGE DICE are doubled; the
// ability modifier (the +bonus in the expression) is added exactly once.
// faces: the individual die results in order, already doubled in count
// for a crit (e.g. a 1d8 crit needs two faces).
function damageRoll(expr, faces, isCrit) {
  var p = parseDice(expr);
  if (!p) return null;
  var expectedCount = isCrit ? p.count * 2 : p.count;
  var total = p.bonus;
  for (var i = 0; i < faces.length; i++) total += faces[i];
  return { parsed: p, rolls: faces.slice(), total: total, diceRolled: faces.length, expectedDice: expectedCount };
}

// Full weapon damage expression as the rules require it: dice + the
// ability modifier that drives the attack, once.
function weaponDamageExpr(dice, abilityScore) {
  var m = abilityMod(abilityScore);
  return dice + (m >= 0 ? '+' + m : '' + m);
}

// ---- Spellcasting ---------------------------------------------------------
function spellDC(level, castingMod) { return 8 + profBonus(level) + castingMod; }
function spellAttack(level, castingMod) { return profBonus(level) + castingMod; }

// ---- Passives / initiative -----------------------------------------------
function passive(skillBonusValue) { return 10 + skillBonusValue; }
function initiative(dexScore, misc) { return abilityMod(dexScore) + (misc || 0); }

// ---- Hit points -----------------------------------------------------------
// Damage is absorbed by temporary HP first, then by current HP. HP
// never drops below 0.
function applyDamage(hp, amount) {
  var temp = hp.temp || 0;
  var absorbed = Math.min(temp, amount);
  temp -= absorbed;
  var current = Math.max(0, (hp.current || 0) - (amount - absorbed));
  return { current: current, temp: temp, absorbed: absorbed };
}
// Healing caps at max HP. Healing from 0 clears death saves.
function applyHeal(hp, amount) {
  var current = Math.min(hp.max, (hp.current || 0) + amount);
  return { current: current, temp: hp.temp || 0, deathSavesCleared: current > 0 };
}

// ---- Death saves ----------------------------------------------------------
// Flat d20, no modifier. 10+ = success, below = failure, natural 20 =
// back up with 1 HP and saves cleared, natural 1 = two failures.
function deathSave(face, saves) {
  var succ = saves.succ || 0, fail = saves.fail || 0, hp = null;
  if (face === 20) return { succ: 0, fail: 0, hp: 1, outcome: 'nat20' };
  if (face === 1) return { succ: succ, fail: Math.min(3, fail + 2), hp: null, outcome: 'nat1' };
  if (face >= 10) return { succ: Math.min(3, succ + 1), fail: fail, hp: null, outcome: 'success' };
  return { succ: succ, fail: Math.min(3, fail + 1), hp: null, outcome: 'failure' };
}

// ---- Rests ----------------------------------------------------------------
// Short rest: spend one hit die, heal die roll + CON modifier (min 0
// healed — a negative CON mod can reduce the heal, never below 0).
function shortRestHeal(dieFace, conScore, current, max) {
  var healed = Math.max(0, dieFace + abilityMod(conScore));
  return { healed: Math.min(max - current, healed), raw: healed };
}
// Long rest: full HP, temp HP gone, all spell slots recovered, death
// saves cleared, regain hit dice equal to half your total (min 1).
function longRest(char) {
  var regain = Math.max(1, Math.floor(char.hitDice.total / 2));
  return {
    hp: { current: char.hp.max, temp: 0 },
    hitDiceUsed: Math.max(0, (char.hitDice.used || 0) - regain),
    hitDiceRegained: regain,
    deathSaves: { succ: 0, fail: 0 },
    slotsUsed: 0,
  };
}

// ---- Inventory / encumbrance ----------------------------------------------
function totalWeight(inventory) {
  var t = 0;
  inventory.forEach(function (it) { t += (+it.qty || 0) * (+it.weight || 0); });
  return Math.round(t * 10) / 10;
}
function carryCapacity(strScore) { return strScore * 15; }

// ---- Armour (SRD 5.1, as published) ---------------------------------------
// Light: base + full Dex modifier. Medium: base + Dex modifier capped
// at +2. Heavy: flat base. Shield: +2 on top of the armour AC. The
// sheet now computes all of these when armour is added.
var ARMOUR_AC = {
  'Padded': '11 + Dex', 'Leather': '11 + Dex', 'Studded leather': '12 + Dex',
  'Hide': '12 + Dex (max 2)', 'Chain shirt': '13 + Dex (max 2)',
  'Scale mail': '14 + Dex (max 2)', 'Breastplate': '14 + Dex (max 2)',
  'Half plate': '15 + Dex (max 2)',
  'Ring mail': 14, 'Chain mail': 16, 'Splint': 17, 'Plate': 18,
  'Shield': '+2',
};
function armourAC(name) { return ARMOUR_AC[name]; }
// Numeric AC for a body armour given a Dex modifier, or null for a
// shield ("+2 on top") / an unknown name.
function armourACValue(name, dexMod) {
  var spec = ARMOUR_AC[name];
  if (spec === '+2') return null;
  if (typeof spec === 'number') return spec;
  var m = /^(\d+) \+ Dex(?: \(max (\d+)\))?$/.exec(spec || '');
  if (!m) return null;
  var add = m[2] ? Math.min(dexMod, +m[2]) : dexMod;
  return +m[1] + add;
}

// ---- Classes / races (SRD 5.1, as published) -------------------------------
var CLASS_HIT_DIE = {
  'Barbarian': 12, 'Fighter': 10, 'Paladin': 10, 'Ranger': 10,
  'Bard': 8, 'Cleric': 8, 'Druid': 8, 'Monk': 8, 'Rogue': 8, 'Warlock': 8,
  'Sorcerer': 6, 'Wizard': 6,
};
// 2014 racial ability score increases.
var RACE_ASI = {
  'Dwarf': { con: 2 }, 'Elf': { dex: 2 }, 'Halfling': { dex: 2 },
  'Human': { str: 1, dex: 1, con: 1, int: 1, wis: 1, cha: 1 },
  'Dragonborn': { str: 2, cha: 1 }, 'Gnome': { int: 2 },
  'Half-Elf': { cha: 2 }, 'Half-Orc': { str: 2, con: 1 },
  'Tiefling': { cha: 2, int: 1 },
};
var RACE_SPEED = { 'Dwarf': 25, 'Elf': 30, 'Halfling': 25, 'Human': 30, 'Dragonborn': 30, 'Gnome': 25, 'Half-Elf': 30, 'Half-Orc': 30, 'Tiefling': 30 };

module.exports = {
  abilityMod: abilityMod, fmtMod: fmtMod, profBonus: profBonus,
  skillBonus: skillBonus, saveBonus: saveBonus,
  d20Roll: d20Roll, attackBonus: attackBonus, weaponAbility: weaponAbility,
  parseDice: parseDice, damageRoll: damageRoll, weaponDamageExpr: weaponDamageExpr,
  spellDC: spellDC, spellAttack: spellAttack,
  passive: passive, initiative: initiative,
  applyDamage: applyDamage, applyHeal: applyHeal, deathSave: deathSave,
  shortRestHeal: shortRestHeal, longRest: longRest,
  totalWeight: totalWeight, carryCapacity: carryCapacity,
  armourAC: armourAC, armourACValue: armourACValue, CLASS_HIT_DIE: CLASS_HIT_DIE,
  RACE_ASI: RACE_ASI, RACE_SPEED: RACE_SPEED,
};
