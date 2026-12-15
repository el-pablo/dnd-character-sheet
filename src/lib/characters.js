/* ============ Character factory ============ */
import { SKILLS } from "./constants.js";
import { SRD_DATA } from "./srd.js";
import { uid, profBonus, mod, fmtMod } from "./util.js";

export function newCharacter(name) {
  var skills = {}; SKILLS.forEach(function (s) { skills[s[0]] = 0; });
  var slots = {}; for (var i = 1; i <= 9; i++) slots[i] = { max: 0, used: 0 };
  return {
    id: uid(), name: name || "New Hero", player: "", className: "Fighter", level: 1, race: "Human",
    background: "", alignment: "", xp: 0,
    abilities: { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 },
    saveProf: { str: false, dex: false, con: false, int: false, wis: false, cha: false },
    skills: skills,
    hp: { current: 10, max: 10, temp: 0 }, ac: 10, speed: 30, initMisc: 0,
    hitDice: { die: 10, total: 1, used: 0 },
    deathSaves: { succ: 0, fail: 0 }, conditions: [], inspiration: false,
    attacks: [], spells: [], spellSlots: slots, spellcastingAbility: "int",
    inventory: [], coins: { pp: 0, gp: 0, ep: 0, sp: 0, cp: 0 },
    features: "", proficiencies: "", notes: "", diceLog: [],
    /* Limited-use class features (Rage, Bladesong, ...): each entry is
       {id, name, max, used, recharge:"short"|"long"|"none",
       description:""}. The description is the full text shown in the
       feature-details popup (issue #22); Foundry import fills it from
       the feat's description, and the popup itself lets the player
       write one when the section is unlocked. Rests restore uses
       automatically (see restoreFeatureUses). */
    limitedFeatures: [],
    /* Character story details, shown on the Features tab. */
    story: { appearance: "", traits: "", ideals: "", bonds: "", flaws: "" },
    /* Auto-added feature lines, tracked separately so changing class/race
       replaces the old line instead of appending forever. Manual edits to
       the Features text are preserved: only autoFeatures.classLine /
       autoFeatures.raceLine are ever replaced by Reference. */
    autoFeatures: { classLine: "", raceLine: "" },
    /* ASI currently applied by the race/species set via Reference, as
       {str:1, dex:0, ...}. Stored so a race change can revert the old
       race's ASI before applying the new one, instead of stacking. */
    appliedRaceASI: {},
    /* Armour the AC was last set from, as {armour: name|"", shield: bool}.
       Only set by Reference / inventory-picker armour adds; a hand-edited
       AC clears it (see bindSheet), so Dex changes recompute AC only
       while it was last set by armour. */
    autoAC: { armour: "", shield: false }
  };
}
/* Which ability drives a weapon's attack roll (SRD 5.1): ranged weapons use
   Dexterity; finesse weapons use the higher of Strength / Dexterity;
   everything else melee uses Strength. Thrown weapons follow the same
   rule as their melee/ranged kind. */
export function weaponAbilityKey(c, w) {
  var kind = String((w && w.kind) || "");
  var props = String((w && w.props) || "");
  if (kind.indexOf("ranged") >= 0) return "dex";
  if (props.indexOf("Finesse") >= 0) return mod(c.abilities.dex) >= mod(c.abilities.str) ? "dex" : "str";
  return "str";
}
/* Total attack bonus for a weapon added from Reference: proficiency bonus
   (by level) + the weapon's ability modifier. */
export function attackBonusFor(c, w) { return profBonus(c.level) + mod(c.abilities[weaponAbilityKey(c, w)]); }
/* Recompute bonuses for attacks that were auto-added from Reference
   (autoBonus true), so they track level / ability changes. Attacks the
   user edited by hand have autoBonus false and are never touched here.
   Attacks added before this flag existed (bonus 0, no autoBonus field)
   are treated as auto if their name matches a known SRD weapon — that
   was the QA case (Longsword +0) — and get the flag set. */
export function recalcAutoAttacks(c) {
  if (!SRD_DATA) return;
  var weapons = SRD_DATA.WEAPONS || [];
  c.attacks.forEach(function (a) {
    var w = null;
    for (var i = 0; i < weapons.length; i++) if (weapons[i].name === a.name) { w = weapons[i]; break; }
    if (a.autoBonus === undefined && w && (+a.bonus || 0) === 0) a.autoBonus = true;
    if (a.autoBonus && w) {
      a.ability = weaponAbilityKey(c, w);
      a.bonus = attackBonusFor(c, w);
      /* Heal legacy Reference-added weapons whose stored damage is still
         the bare SRD string ("1d8"): give it the ability modifier
         ("1d8+3"). Only the bare string is touched — a stored modifier
         or a hand-edited damage is left alone, so nothing is double-added. */
      if (a.damage === w.damage) {
        var dm = mod(c.abilities[a.ability]);
        if (dm) a.damage = w.damage + fmtMod(dm);
      }
    }
  });
}
/* Armour Class from SRD 5.1 armour. Light: base + full Dex modifier;
   Medium: base + Dex modifier capped at +2; Heavy: flat base; Shield:
   +2 on top of the armour AC. The SRD "ac" string is parsed
   ("11 + Dex", "14 + Dex (max 2)", "16", "+2"). */
export function parseArmourAC(acStr) {
  if (String(acStr || "").trim() === "+2") return { kind: "shield" };
  var m = /^(\d+)(?:\s*\+\s*Dex(?:\s*\(max\s*(\d+)\))?)?$/.exec(String(acStr || "").trim());
  if (!m) return null;
  return { base: +m[1], dex: /Dex/.test(acStr), dexCap: (m[2] !== undefined ? +m[2] : null) };
}
/* Computed AC for one body armour (no shield), or null for a shield /
   an unparseable AC string. */
export function armourACFor(c, a) {
  var p = parseArmourAC(a && a.ac); if (!p || p.kind === "shield") return null;
  var dexMod = mod(c.abilities.dex);
  var add = p.dex ? (p.dexCap === null ? dexMod : Math.min(dexMod, p.dexCap)) : 0;
  return p.base + add;
}
export function findArmour(name) {
  if (!SRD_DATA) return null;
  var list = SRD_DATA.ARMOUR || [];
  for (var i = 0; i < list.length; i++) if (list[i].name === name) return list[i];
  return null;
}
/* Whether the character's AC was last set by armour (via Reference or
   the inventory picker). c.autoAC is {armour: name|"", shield: bool}.
   A hand-edited AC clears this (see bindSheet), so a Dex change never
   silently overwrites a number the player typed. */
export function ensureAutoAC(c) { if (!c.autoAC) c.autoAC = { armour: "", shield: false }; return c.autoAC; }
export function recomputeAutoAC(c) {
  if (!c || !c.autoAC || !c.autoAC.armour) return;
  var a = findArmour(c.autoAC.armour); if (!a) return;
  var v = armourACFor(c, a); if (v === null) return;
  c.ac = v + (c.autoAC.shield ? 2 : 0);
}
/* Set the character's AC for an armour added from Reference or the
   inventory picker. Adding a body armour replaces the previous one
   (you only wear one); adding a Shield adds +2 on top of whatever
   armour AC applies, and is idempotent — adding it twice does not
   stack. Returns a detail string for the toast. Does not touch
   inventory; callers add the item themselves. */
export function applyArmourAC(c, a) {
  var auto = ensureAutoAC(c);
  if (!a) return "Armour not found";
  if (parseArmourAC(a.ac) && parseArmourAC(a.ac).kind === "shield") {
    if (auto.shield) return "Shield already worn — AC unchanged at " + c.ac + " on " + c.name;
    auto.shield = true;
    if (auto.armour) { recomputeAutoAC(c); return "AC set to " + c.ac + " on " + c.name + " (" + auto.armour + " + Shield +2)"; }
    c.ac = (+c.ac || 10) + 2;
    return "AC increased by 2 to " + c.ac + " on " + c.name;
  }
  var v = armourACFor(c, a); if (v === null) return "AC is \"" + a.ac + "\" — set your AC manually on " + c.name;
  auto.armour = a.name;
  recomputeAutoAC(c);
  var dexMod = mod(c.abilities.dex);
  var p = parseArmourAC(a.ac);
  var dexPart = p.dex ? (" + Dex " + fmtMod(p.dexCap === null ? dexMod : Math.min(dexMod, p.dexCap)) + (p.dexCap !== null ? " (max +2)" : "")) : "";
  return "AC set to " + c.ac + " on " + c.name + " (" + a.name + ": " + p.base + dexPart + (auto.shield ? " + Shield +2" : "") + ")";
}
/* Fill in SRD weights for inventory items that have weight 0 and match a
   known weapon/armour name (they were added before weights existed).
   Sling is genuinely 0 lb in the SRD, so it stays 0. */
export function fixInventoryWeights(c) {
  if (!SRD_DATA) return;
  var all = (SRD_DATA.WEAPONS || []).concat(SRD_DATA.ARMOUR || []);
  c.inventory.forEach(function (it) {
    if ((+it.weight || 0) !== 0) return;
    for (var i = 0; i < all.length; i++) {
      if (all[i].name === it.name && all[i].weight !== undefined) { it.weight = all[i].weight; break; }
    }
  });
}
export function ensureShape(c) {
  var d = newCharacter(c && c.name);
  function merge(dst, src) { for (var k in dst) { if (src && src[k] !== undefined) { if (typeof dst[k] === "object" && dst[k] !== null && !Array.isArray(dst[k])) merge(dst[k], src[k]); else dst[k] = src[k]; } } return dst; }
  var out = merge(d, c || {});
  if (!out.autoFeatures) out.autoFeatures = { classLine: "", raceLine: "" };
  if (!out.appliedRaceASI) out.appliedRaceASI = {};
  if (!out.autoAC) out.autoAC = { armour: "", shield: false };
  if (!Array.isArray(out.limitedFeatures)) out.limitedFeatures = [];
  /* No backfill of the description field here (issue #22 review):
     pre-existing entries have no description, and the popup and the
     save path already handle undefined via String(f.description||"").
     Backfilling description:"" would make every existing character
     differ from the raw server doc, so mergePartyChar would treat
     limitedFeatures as locally changed and another browser's Use
     would never arrive. */
  if (!out.story || typeof out.story !== "object") out.story = { appearance: "", traits: "", ideals: "", bonds: "", flaws: "" };
  ["appearance", "traits", "ideals", "bonds", "flaws"].forEach(function (k) { if (out.story[k] === undefined) out.story[k] = ""; });
  out.id = (c && c.id) || out.id;
  fixInventoryWeights(out);
  recalcAutoAttacks(out);
  recomputeAutoAC(out);
  return out;
}
