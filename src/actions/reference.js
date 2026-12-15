// Reference actions — the React equivalent of the Add/Set handlers
// in js/reference.js. Reference handlers do not re-render, so the
// three recomputes that renderSheet() normally runs are applied here
// first — cheap and idempotent — so a derived change (auto attacks
// from a race ASI, auto AC from armour, inventory weights) is
// captured with the action that caused it.
import { syncClone } from '../lib/sync/sync-diff.js';
import { uid, mod, fmtMod } from '../lib/util.js';
import { SRD_DATA } from '../lib/srd.js';
import { parseDice } from '../lib/dice.js';
import {
  fixInventoryWeights, recalcAutoAttacks, recomputeAutoAC,
  applyArmourAC, attackBonusFor, weaponAbilityKey,
} from '../lib/characters.js';
import { getHomebrewList, addHomebrewItem, deleteHomebrewItem } from '../lib/constants.js';

export function recordRefChange(engine, c, before) {
  if (!before) return;
  fixInventoryWeights(c);
  recalcAutoAttacks(c);
  recomputeAutoAC(c);
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

// Append one line to the character's Features & traits, without duplicates.
export function addFeatureLine(c, line) {
  const lines = (c.features || '').split('\n').map((s) => s.trim()).filter(Boolean);
  if (lines.indexOf(line) >= 0) return false;
  lines.push(line);
  c.features = lines.join('\n');
  return true;
}

// Replace the auto-added class/race line in Features, instead of
// appending a new one every time the class/race changes.
export function setAutoFeatureLine(c, which, line) {
  if (!c.autoFeatures) c.autoFeatures = { classLine: '', raceLine: '' };
  const af = c.autoFeatures;
  let lines = (c.features || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const old = af[which];
  if (old) {
    const kept = [];
    lines.forEach((s) => {
      if (s === old) return;
      if (s.indexOf(old) === 0) {
        const rest = s.slice(old.length).trim();
        if (rest) kept.push(rest);
        return;
      }
      kept.push(s);
    });
    lines = kept;
  }
  if (line && lines.indexOf(line) < 0) lines.push(line);
  af[which] = line || '';
  c.features = lines.join('\n');
}

// Parse a 2014 race ASI string ("+2 Str, +1 Cha", "+1 to all scores").
const ASI_ABBR = { Str: 'str', Dex: 'dex', Con: 'con', Int: 'int', Wis: 'wis', Cha: 'cha' };

export function parseASI(asi) {
  const out = {};
  if (!asi) return out;
  if (/to all scores/i.test(asi)) {
    ['str', 'dex', 'con', 'int', 'wis', 'cha'].forEach((k) => { out[k] = 1; });
    return out;
  }
  const re = /\+(\d+)\s*(Str|Dex|Con|Int|Wis|Cha)/g;
  let m;
  while ((m = re.exec(asi))) out[ASI_ABBR[m[2]]] = (out[ASI_ABBR[m[2]]] || 0) + (+m[1]);
  return out;
}

export function applyRaceASI(c, asiMap) {
  if (!c.abilities) c.abilities = { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 };
  const old = c.appliedRaceASI || {};
  Object.keys(old).forEach((k) => {
    c.abilities[k] = Math.max(1, Math.min(30, (+c.abilities[k] || 10) - old[k]));
  });
  const applied = {};
  Object.keys(asiMap).forEach((k) => {
    c.abilities[k] = Math.max(1, Math.min(30, (+c.abilities[k] || 10) + asiMap[k]));
    applied[k] = asiMap[k];
  });
  c.appliedRaceASI = applied;
  return applied;
}

export function describeASI(map) {
  const names = { str: 'Str', dex: 'dex', con: 'Con', int: 'Int', wis: 'Wis', cha: 'Cha' };
  const abbr = { str: 'Str', dex: 'Dex', con: 'Con', int: 'Int', wis: 'Wis', cha: 'Cha' };
  return Object.keys(map).map((k) => '+' + map[k] + ' ' + abbr[k]).join(', ') || 'no fixed ASI';
}

const SAVE_MAP = { Strength: 'str', Dexterity: 'dex', Constitution: 'con', Intelligence: 'int', Wisdom: 'wis', Charisma: 'cha' };

function rulesetOf(engine) { return (engine.party && engine.party.ruleset) || '5e2014'; }
function rsOf(engine) { return SRD_DATA.RULESETS[rulesetOf(engine)]; }
export function apiBase(engine) {
  return rulesetOf(engine) === '5e2024' ? 'https://www.dnd5eapi.co/api/2024' : 'https://www.dnd5eapi.co/api/2014';
}

export function addSpellToChar(engine, charId, name, level) {
  const c = engine.activeChar(charId);
  if (!c) {
    engine.showToast('No character open', '—', 'Open a character sheet first, then add the spell to it', '');
    return false;
  }
  const before = syncClone(c);
  c.spells.push({ id: 'sp' + Date.now().toString(36), name, level: +level || 0, prepared: false, notes: '' });
  recordRefChange(engine, c, before);
  engine.showToast('Spell added', name, 'Added to ' + c.name + "'s spell list", '');
  return true;
}

export function setClass(engine, charId, className) {
  const c = engine.activeChar(charId);
  if (!c) return false;
  const cls = SRD_DATA.CLASSES.filter((x) => x.name === className)[0];
  if (!cls) return false;
  const before = syncClone(c);
  c.className = cls.name;
  c.hitDice.die = cls.hitDie;
  Object.keys(c.saveProf).forEach((k) => { c.saveProf[k] = false; });
  cls.saves.forEach((s) => { if (SAVE_MAP[s]) c.saveProf[SAVE_MAP[s]] = true; });
  const subs = (rulesetOf(engine) === 'essentials' && SRD_DATA.ESSENTIALS_SUBCLASSES[cls.name])
    ? SRD_DATA.ESSENTIALS_SUBCLASSES[cls.name].join(', ')
    : cls.subclass2014;
  setAutoFeatureLine(c, 'classLine', 'Subclass (' + cls.name + '): ' + subs);
  recordRefChange(engine, c, before);
  engine.showToast('Class set: ' + cls.name, '', 'Hit die d' + cls.hitDie + ', saves: ' + cls.saves.join(', ') + ' — set on ' + c.name, '');
  return true;
}

export function setRace(engine, charId, name) {
  const c = engine.activeChar(charId);
  if (!c) return false;
  const before = syncClone(c);
  const rc = rulesetOf(engine) === '5e2024'
    ? SRD_DATA.SPECIES_2024.filter((x) => x.name === name)[0]
    : SRD_DATA.RACES_2014.filter((x) => x.name === name)[0];
  if (!rc) return false;
  c.race = rc.name;
  c.speed = rc.speed;
  setAutoFeatureLine(c, 'raceLine', rc.name + ': ' + rc.trait);
  let detail;
  if (rulesetOf(engine) === '5e2024') {
    applyRaceASI(c, {});
    detail = 'Speed ' + rc.speed + ' ft — no ability score increases from species in 2024; those come from your background';
  } else {
    const applied = applyRaceASI(c, parseASI(rc.asi));
    detail = 'Speed ' + rc.speed + ' ft, ASI ' + describeASI(applied) + ' applied — set on ' + c.name;
    if (rc.name === 'Half-Elf') detail += ' (pick your other two +1s on the sheet)';
    if (rc.subraces && rc.subraces.length) detail += ' — base race ASI only, subrace not chosen';
  }
  recordRefChange(engine, c, before);
  engine.showToast('Race set: ' + rc.name, '', detail, '');
  return true;
}

export function addFeat(engine, charId, name) {
  const c = engine.activeChar(charId);
  if (!c) return false;
  const hbF = getHomebrewList('feats').filter((x) => x.name === name)[0] || null;
  const line = 'Feat: ' + name + (hbF && hbF.description ? ' — ' + hbF.description : '');
  const before = syncClone(c);
  if (!addFeatureLine(c, line)) {
    engine.showToast('Feat already added: ' + name, '', name + ' is already on ' + c.name + "'s sheet", '');
    return false;
  }
  recordRefChange(engine, c, before);
  engine.showToast('Feat added: ' + name, '', 'Added to ' + c.name + "'s features", '');
  return true;
}

export function addGear(engine, charId, name) {
  const c = engine.activeChar(charId);
  if (!c) return false;
  const g = getHomebrewList('gear').filter((x) => x.name === name)[0];
  if (!g) return false;
  const before = syncClone(c);
  c.inventory.push({ id: uid(), name: g.name, qty: 1, weight: (g.weight == null ? 0 : +g.weight) });
  recordRefChange(engine, c, before);
  engine.showToast('Gear added: ' + g.name, '', 'Added to ' + c.name + "'s inventory", '');
  return true;
}

export function addWeapon(engine, charId, name) {
  const c = engine.activeChar(charId);
  if (!c) return false;
  const w = SRD_DATA.WEAPONS.filter((x) => x.name === name)[0]
    || getHomebrewList('weapons').filter((x) => x.name === name)[0];
  if (!w) return false;
  const before = syncClone(c);
  const atkBonus = attackBonusFor(c, w);
  const atkAbility = weaponAbilityKey(c, w);
  // Damage carries the weapon's ability modifier — the SRD damage is
  // bare dice ("1d8"), so a Str 16 fighter's Longsword stores "1d8+3".
  // Flat damage ("1" — Blowgun) and no damage ("—" — Net) are left
  // alone; a 0 modifier stays bare ("1d8", not "1d8+0").
  let dmgStr = w.damage;
  const dp = parseDice(w.damage);
  if (dp && dp.count > 0 && dp.bonus === 0) {
    const dmgMod = mod(c.abilities[atkAbility]);
    if (dmgMod) dmgStr = w.damage + fmtMod(dmgMod);
  }
  let existing = null;
  c.attacks.forEach((a) => { if (a.name === w.name) existing = a; });
  if (existing) {
    existing.bonus = atkBonus;
    existing.ability = atkAbility;
    existing.autoBonus = true;
    existing.damage = dmgStr;
    existing.damageType = w.type;
  } else {
    c.attacks.push({ id: uid(), name: w.name, bonus: atkBonus, ability: atkAbility, autoBonus: true, damage: dmgStr, damageType: w.type, notes: '' });
  }
  if (!c.inventory.some((i) => i.name === w.name)) {
    c.inventory.push({ id: uid(), name: w.name, qty: 1, weight: (w.weight !== undefined ? w.weight : 0) });
  }
  recordRefChange(engine, c, before);
  engine.showToast('Weapon added: ' + w.name, '', dmgStr + ' ' + w.type + ', attack ' + (atkBonus >= 0 ? '+' : '') + atkBonus + ' — added to ' + c.name + "'s attacks and inventory", '');
  return true;
}

export function addArmour(engine, charId, name) {
  const c = engine.activeChar(charId);
  if (!c) return false;
  const a = SRD_DATA.ARMOUR.filter((x) => x.name === name)[0]
    || getHomebrewList('armour').filter((x) => x.name === name)[0];
  if (!a) return false;
  const before = syncClone(c);
  if (!c.inventory.some((i) => i.name === a.name)) {
    c.inventory.push({ id: uid(), name: a.name, qty: 1, weight: (a.weight !== undefined ? a.weight : 0) });
  }
  // AC from the armour (Light: base + full Dex; Medium: base + Dex
  // capped at +2; Heavy: flat; Shield: +2 on top). The AC is tracked
  // as auto-set, so a later Dex change recomputes it — unless the
  // player edits AC by hand, which clears the tracking.
  let detail;
  const applied = applyArmourAC(c, a);
  if (applied) detail = applied;
  else if (/^\d+$/.test(a.ac)) { c.ac = parseInt(a.ac, 10); detail = 'AC set to ' + a.ac + ' on ' + c.name; }
  else if (a.ac === '+2') { c.ac = (+c.ac || 10) + 2; detail = 'AC increased by 2 to ' + c.ac + ' on ' + c.name; }
  else { detail = 'AC is "' + a.ac + '" — set your AC manually on ' + c.name; }
  recordRefChange(engine, c, before);
  engine.showToast('Armour added: ' + a.name, '', detail, '');
  return true;
}

export function applyCondition(engine, charId, name) {
  const c = engine.activeChar(charId);
  if (!c) return false;
  const before = syncClone(c);
  const i = c.conditions.indexOf(name);
  let applied;
  if (i >= 0) { c.conditions.splice(i, 1); applied = false; }
  else { c.conditions.push(name); applied = true; }
  recordRefChange(engine, c, before);
  engine.showToast(applied ? 'Condition applied: ' + name : 'Condition removed: ' + name, '', applied ? name + ' added to ' + c.name : name + ' removed from ' + c.name, '');
  return true;
}

export function deleteHomebrew(engine, type, id) {
  const item = getHomebrewList(type).filter((x) => x.id === id)[0];
  if (!item) return;
  deleteHomebrewItem(type, id);
  engine.notify();
  engine.showToast('Homebrew deleted', item.name, 'Removed from Reference', '');
}

export function saveHomebrewItem(engine, type, item) {
  addHomebrewItem(type, item);
  engine.notify();
  engine.showToast('Homebrew added', item.name, 'Saved to Reference (' + type + ')', '');
}

// Fetch a spell/feat SRD description from dnd5eapi.co (2014 or 2024
// endpoint by ruleset), with a module-level cache.
const detailCache = {};

export async function fetchSpellDetail(engine, index) {
  if (detailCache['spell:' + index]) return detailCache['spell:' + index];
  const r = await fetch(apiBase(engine) + '/spells/' + index);
  const sp = await r.json();
  const out = {
    name: sp.name,
    level: sp.level,
    school: sp.school ? sp.school.name : '',
    castingTime: sp.casting_time || '',
    range: sp.range || '',
    duration: sp.duration || '',
    desc: sp.desc || [],
    higherLevel: sp.higher_level || [],
    source: 'SRD via dnd5eapi.co (' + (rulesetOf(engine) === '5e2024' ? '2024' : '2014') + ')',
  };
  detailCache['spell:' + index] = out;
  return out;
}

export async function fetchFeatDetail(engine, index) {
  if (detailCache['feat:' + index]) return detailCache['feat:' + index];
  const r = await fetch(apiBase(engine) + '/feats/' + index);
  const f = await r.json();
  const out = { name: f.name, desc: f.desc || [], source: 'SRD via dnd5eapi.co' };
  detailCache['feat:' + index] = out;
  return out;
}

export { getHomebrewList };
