/* ============ Constants ============ */
import { lsGetJSON, lsSetJSON, HOMEBREW_KEY } from "./storage.js";
import { uid } from "./util.js";

export const ABILITIES = [["str", "STR"], ["dex", "DEX"], ["con", "CON"], ["int", "INT"], ["wis", "WIS"], ["cha", "CHA"]];
export const ABILITY_FULL = { str: "Strength", dex: "Dexterity", con: "Constitution", int: "Intelligence", wis: "Wisdom", cha: "Charisma" };
export const SKILLS = [
  ["acr", "Acrobatics", "dex"], ["ani", "Animal Handling", "wis"], ["arc", "Arcana", "int"], ["ath", "Athletics", "str"],
  ["dec", "Deception", "cha"], ["his", "History", "int"], ["ins", "Insight", "wis"], ["itm", "Intimidation", "cha"],
  ["inv", "Investigation", "int"], ["med", "Medicine", "wis"], ["nat", "Nature", "int"], ["prc", "Perception", "wis"],
  ["prf", "Performance", "cha"], ["per", "Persuasion", "cha"], ["rel", "Religion", "int"], ["slt", "Sleight of Hand", "dex"],
  ["ste", "Stealth", "dex"], ["sur", "Survival", "wis"]];
export const CONDITIONS = ["Blinded", "Charmed", "Deafened", "Frightened", "Grappled", "Incapacitated", "Invisible", "Paralyzed", "Petrified", "Poisoned", "Prone", "Restrained", "Stunned", "Unconscious", "Exhaustion"];
/* ============ Homebrew Reference items ============
   Custom items the player adds to Reference. Stored in their own
   localStorage key (dnd-homebrew-v1), separate from the party, and
   merged into party JSON exports so a group can share them. SRD data
   is never modified — homebrew lives only here. */
export const homebrew = { weapons: [], armour: [], gear: [], spells: [], feats: [] };
export function loadHomebrew() {
  var _hb = lsGetJSON(HOMEBREW_KEY); if (_hb && typeof _hb === "object") { ["weapons", "armour", "gear", "spells", "feats"].forEach(function (k) { if (Array.isArray(_hb[k])) homebrew[k] = _hb[k]; }); /* Fold in any items saved under a singular key before the hbKey fix. */[["weapon", "weapons"], ["spell", "spells"], ["feat", "feats"]].forEach(function (pair) { if (Array.isArray(_hb[pair[0]])) _hb[pair[0]].forEach(function (it) { if (it && it.name && !findHomebrew(pair[1], it.name)) homebrew[pair[1]].push(it); }); }); }
}
export function saveHomebrew() { lsSetJSON(HOMEBREW_KEY, homebrew); }
/* The form's type values are singular (weapon/spell/feat) but the store
   keys are plural (weapons/spells/feats); "armour" and "gear" are the same
   either way. Normalise here so every caller can pass either form —
   without this, a homebrew weapon saved under "weapon" never shows up in
   Reference, which reads "weapons". */
var HOMEBREW_PLURAL = { weapon: "weapons", spell: "spells", feat: "feats", armour: "armour", gear: "gear", weapons: "weapons", spells: "spells", feats: "feats" };
export function hbKey(type) { return HOMEBREW_PLURAL[String(type || "").toLowerCase()] || type; }
export function getHomebrewList(type) { return homebrew[hbKey(type)] || []; }
export function findHomebrew(type, name) { var l = getHomebrewList(type); for (var i = 0; i < l.length; i++) if (l[i].name === name) return l[i]; return null; }
export function addHomebrewItem(type, item) {
  type = hbKey(type);
  if (!homebrew[type]) homebrew[type] = [];
  var ex = findHomebrew(type, item.name);
  if (ex) { Object.keys(item).forEach(function (k) { ex[k] = item[k]; }); }
  else { item.id = item.id || ("hb-" + uid()); homebrew[type].push(item); }
  saveHomebrew(); return item;
}
export function deleteHomebrewItem(type, id) { type = hbKey(type); homebrew[type] = (homebrew[type] || []).filter(function (x) { return x.id !== id; }); saveHomebrew(); }
export function mergeHomebrew(incoming) {
  if (!incoming || typeof incoming !== "object") return;
  ["weapons", "armour", "gear", "spells", "feats"].forEach(function (k) {
    (incoming[k] || []).forEach(function (it) { if (it && it.name) addHomebrewItem(k, it); });
  });
}
loadHomebrew();
