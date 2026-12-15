// Party / character actions — the React equivalent of js/bindings.js
// (sheet handlers) + the roster actions in js/render.js.
// Every action mutates the LIVE character object in the engine (resolve
// by id at event time, never trust a render-time object), records the
// exact intent the action implies, then calls engine.saveParty() which
// persists locally, queues the flush and re-renders.
//
// Vanilla patterns preserved:
// - Field edits: snapshot before, mutate, recompute (auto attacks /
//   auto AC / inventory weights) on the same trigger paths as
//   renderSheet(), then recordCharacterFieldChanges AFTER the recompute
//   so the diff captures it. A typed-in HP number is a whole-hp SET
//   (includeHp=true), never an adjustHp.
// - HP damage/heal: temp absorbs first; the delta recorded is the
//   ACTION amount, not the local HP change; dropping to 0 logs the
//   drop entry BEFORE the adjustHp intent.
// - castSpell: slot spend recorded BEFORE the cast is logged, so the
//   flush sends [updateCharacter, appendRoll] in action order.
// - Rows resolved by id; a row deleted on another browser drops the
//   edit (toast for text/checkbox/array edits, silent for clicks).
// - Short rest with a hit die needs confirmation: the action takes a
//   `confirm` function (from the Modal context) and the snapshot is
//   taken inside the confirm callback, at the moment the action happens.

import { syncClone } from '../lib/sync/sync-diff.js';
import { uid, mod, fmtMod, profBonus, download, slugName, EXAMPLE_CHARACTER } from '../lib/util.js';
import { STORAGE_KEYS, lsGetJSON, lsSetJSON } from '../lib/storage.js';
import { newCharacter, ensureShape, recalcAutoAttacks, recomputeAutoAC, fixInventoryWeights, weaponAbilityKey } from '../lib/characters.js';
import { ABILITIES, ABILITY_FULL, SKILLS } from '../lib/constants.js';
import { SRD_DATA } from '../lib/srd.js';
import { rollDie, parseDice, damageDetail, damageParts, attackParts, partsSum, d20Detail, ABIL_SHORT } from '../lib/dice.js';
import { consumeRollMode } from '../state/rollMode.js';
import { homebrew } from '../lib/constants.js';

export function liveChar(engine, cOrId) {
  const id = typeof cOrId === 'string' ? cOrId : cOrId && cOrId.id;
  if (!id) return null;
  return engine.activeChar(id) || null;
}

export function rowById(arr, id, idx) {
  if (!arr) return null;
  if (id) {
    for (let i = 0; i < arr.length; i++) if (arr[i] && arr[i].id === id) return arr[i];
    return null;
  }
  return arr[idx] || null;
}

export function getPath(o, p) {
  const parts = p.split('.');
  let cur = o;
  for (let i = 0; i < parts.length; i++) cur = cur[parts[i]];
  return cur;
}

export function setPath(o, p, v) {
  const parts = p.split('.');
  let cur = o;
  for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]];
  cur[parts[parts.length - 1]] = v;
}

// Recompute derived sheet values, exactly as renderSheet() did for
// the trigger paths in bindings.js.
export function recompute(c) {
  recalcAutoAttacks(c);
  recomputeAutoAC(c);
  fixInventoryWeights(c);
}

function isRecomputeTrigger(path) {
  return ['level', 'name', 'className', 'race'].indexOf(path) >= 0
    || path.indexOf('abilities.') === 0
    || path === 'hitDice.die'
    || path.indexOf('hp.') === 0;
}

// --- Field edits (data-f / data-arr / data-arrbool) ---

export function setField(engine, charId, path, val) {
  const c = liveChar(engine, charId);
  if (!c) return;
  if (path === 'level') val = Math.max(1, Math.min(20, +val || 1));
  const before = syncClone(c);
  setPath(c, path, val);
  // A hand-edited AC is the player's own number: stop recomputing it
  // from armour when Dex changes.
  if (path === 'ac') c.autoAC = { armour: '', shield: false };
  if (isRecomputeTrigger(path)) recompute(c);
  engine.recordCharacterFieldChanges(c.id, before, c, path.indexOf('hp.') === 0);
  engine.saveParty();
}

export function setRowField(engine, charId, arr, rowId, idx, key, val) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  const item = rowById(c[arr], rowId, idx);
  if (!item) {
    engine.showToast('Row removed', '—', 'That row was removed on another browser, so this edit was dropped.', '');
    engine.saveParty();
    return;
  }
  item[key] = val;
  // A hand-edited attack bonus is the player's own number: stop
  // auto-recalculating it from proficiency + ability.
  if (arr === 'attacks' && key === 'bonus') item.autoBonus = false;
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function setRowBool(engine, charId, arr, rowId, idx, key, val) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  const item = rowById(c[arr], rowId, idx);
  if (!item) {
    engine.showToast('Row removed', '—', 'That row was removed on another browser, so this edit was dropped.', '');
    engine.saveParty();
    return;
  }
  item[key] = val;
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

// --- Toggles ---

export function toggleSaveProf(engine, charId, key) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  c.saveProf[key] = !c.saveProf[key];
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function cycleSkillProf(engine, charId, key) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  c.skills[key] = ((c.skills[key] || 0) + 1) % 3;
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function toggleCondition(engine, charId, cond) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  const i = c.conditions.indexOf(cond);
  if (i >= 0) c.conditions.splice(i, 1);
  else c.conditions.push(cond);
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function setDeathSave(engine, charId, kind, idx) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  c.deathSaves[kind] = (c.deathSaves[kind] === idx + 1) ? idx : idx + 1;
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

// --- Spell slots ---

export function toggleSlot(engine, charId, lvl, idx) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  // One tap toggles exactly one slot (D&D Beyond semantics: each pip
  // is one slot). A used pip recovers one; an available pip spends one.
  const used = +c.spellSlots[lvl].used || 0, max = +c.spellSlots[lvl].max || 0;
  c.spellSlots[lvl].used = (idx < used) ? Math.max(0, used - 1) : Math.min(max, used + 1);
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function adjustSlotMax(engine, charId, lvl, delta) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  c.spellSlots[lvl].max = Math.max(0, Math.min(12, c.spellSlots[lvl].max + delta));
  if (c.spellSlots[lvl].used > c.spellSlots[lvl].max) c.spellSlots[lvl].used = c.spellSlots[lvl].max;
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

// --- Limited-use features (issue #21, #22) ---

export const FEATURE_PRESETS = [
  { name: 'Rage', recharge: 'long', maxFor: (c) => { const l = +c.level || 1; return l >= 17 ? 6 : l >= 12 ? 5 : l >= 6 ? 4 : l >= 3 ? 3 : 2; } },
  { name: 'Bladesong', recharge: 'long', maxFor: (c) => Math.max(1, profBonus(c.level)) },
  { name: 'Bardic Inspiration', recharge: 'long', maxFor: (c) => Math.max(1, mod(c.abilities.cha)) },
  { name: 'Channel Divinity', recharge: 'short', maxFor: (c) => { const l = +c.level || 1; return l >= 18 ? 3 : l >= 6 ? 2 : 1; } },
  { name: 'Wild Shape', recharge: 'short', maxFor: () => 2 },
  { name: 'Action Surge', recharge: 'short', maxFor: (c) => (+c.level || 1) >= 17 ? 2 : 1 },
  { name: 'Second Wind', recharge: 'short', maxFor: () => 1 },
  { name: 'Ki points', recharge: 'short', maxFor: (c) => Math.max(1, +c.level || 1) },
  { name: 'Sorcery points', recharge: 'long', maxFor: (c) => Math.max(1, +c.level || 1) },
  { name: 'Lay on Hands', recharge: 'long', maxFor: (c) => Math.max(0, (+c.level || 1) * 5) },
];

export function presetMaxFor(preset, c) { return preset.maxFor ? +preset.maxFor(c) || 0 : 0; }

export function addLimitedFeature(c, name, max, recharge, description) {
  if (!c.limitedFeatures) c.limitedFeatures = [];
  let ex = null;
  c.limitedFeatures.forEach((f) => { if (f.name === name) ex = f; });
  // A re-import fills an empty description from the feat, but never
  // overwrites one the player wrote (issue #22).
  if (ex) {
    ex.max = Math.max(0, +max || 0);
    ex.recharge = recharge || 'long';
    if (!ex.description && description) ex.description = description;
    return ex;
  }
  const f = { id: uid(), name, max: Math.max(0, +max || 0), used: 0, recharge: recharge || 'long', description: description || '' };
  c.limitedFeatures.push(f);
  return f;
}

export function useFeature(engine, charId, featureId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const f = rowById(c.limitedFeatures, featureId, 0);
  if (!f) return;
  const left = Math.max(0, (+f.max || 0) - (+f.used || 0));
  if (left <= 0) {
    engine.showToast(f.name, 'No uses left', 'All ' + (+f.max || 0) + ' uses spent — rest to recover', '');
    return;
  }
  const before = syncClone(c);
  f.used = (+f.used || 0) + 1;
  engine.showToast(f.name + ' used', (Math.max(0, (+f.max || 0) - f.used)) + ' / ' + (+f.max || 0) + ' left', 'Used 1 of ' + (+f.max || 0) + ' (' + (f.recharge === 'short' ? 'short rest' : f.recharge === 'long' ? 'long rest' : 'no recharge') + ')', '');
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function restoreFeature(engine, charId, featureId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const f = rowById(c.limitedFeatures, featureId, 0);
  if (!f) return;
  if ((+f.used || 0) <= 0) return;
  const before = syncClone(c);
  f.used = (+f.used || 0) - 1;
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

// Edit remaining uses (issue #21): empty/non-numeric input changes
// nothing; out-of-range clamps to 0..max.
export function setFeatureUsesLeft(engine, charId, featureId, raw) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const f = rowById(c.limitedFeatures, featureId, 0);
  if (!f) return;
  const trimmed = String(raw == null ? '' : raw).trim();
  if (trimmed === '') return;
  const typed = Math.floor(+trimmed);
  if (isNaN(typed)) return;
  const max = +f.max || 0;
  const left = Math.max(0, Math.min(max, typed));
  const before = syncClone(c);
  f.used = max - left;
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function deleteFeature(engine, charId, featureId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  const f = rowById(c.limitedFeatures, featureId, 0);
  if (!f) return;
  c.limitedFeatures.splice(c.limitedFeatures.indexOf(f), 1);
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function addFeaturePreset(engine, charId, presetName) {
  const c = liveChar(engine, charId);
  if (!c) return null;
  let pr = null;
  FEATURE_PRESETS.forEach((p) => { if (p.name === presetName) pr = p; });
  if (!pr) return null;
  const before = syncClone(c);
  const f = addLimitedFeature(c, pr.name, presetMaxFor(pr, c), pr.recharge);
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
  engine.showToast('Feature added', f.name, f.max + ' uses, ' + (f.recharge === 'short' ? 'short rest' : 'long rest') + ' recharge', '');
  return f;
}

export function addFeatureManual(engine, charId, name, max, recharge) {
  const c = liveChar(engine, charId);
  if (!c || !name) return null;
  const before = syncClone(c);
  const f = addLimitedFeature(c, name, Math.max(1, +max || 1), recharge || 'long');
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
  engine.showToast('Feature added', name, f.max + ' uses, ' + (f.recharge === 'short' ? 'short rest' : f.recharge === 'long' ? 'long rest' : 'no recharge') + '', '');
  return f;
}

// --- Attacks / spells / items ---

export function addAttack(engine, charId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  c.attacks.push({ id: uid(), name: 'New weapon', bonus: 0, damage: '1d6', damageType: '', notes: '' });
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function deleteAttack(engine, charId, attackId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  const a = rowById(c.attacks, attackId, 0);
  if (!a) return;
  c.attacks.splice(c.attacks.indexOf(a), 1);
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function addSpell(engine, charId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  c.spells.push({ id: uid(), name: 'New spell', level: 1, prepared: false, notes: '' });
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function deleteSpell(engine, charId, spellId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  const sp = rowById(c.spells, spellId, 0);
  if (!sp) return;
  c.spells.splice(c.spells.indexOf(sp), 1);
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function deleteItem(engine, charId, itemId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  const it = rowById(c.inventory, itemId, 0);
  if (!it) return;
  c.inventory.splice(c.inventory.indexOf(it), 1);
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

export function addItem(engine, charId, item) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  c.inventory.push({ id: uid(), name: item.name, qty: item.qty || 1, weight: item.weight || 0 });
  engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

// --- Dice ---

export function rollCheck(engine, charId, label, parts) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const mode = consumeRollMode();
  let r;
  if (mode === 'normal') r = { rolls: [rollDie(20)], kept: null };
  else { const a = rollDie(20), b = rollDie(20); r = { rolls: [a, b], kept: mode === 'adv' ? Math.max(a, b) : Math.min(a, b) }; }
  const kept = r.kept !== null ? r.kept : r.rolls[0];
  const total = kept + partsSum(parts);
  const kind = kept === 20 ? 'crit' : kept === 1 ? 'fumble' : '';
  engine.logRoll(c, label, total, d20Detail(r, parts), kind);
  engine.saveParty();
}

export function rollAbility(engine, charId, key) {
  const c = liveChar(engine, charId);
  if (!c) return;
  rollCheck(engine, charId, ABILITY_FULL[key] + ' check', [{ label: ABIL_SHORT[key], value: mod(c.abilities[key]) }]);
}

export function rollSave(engine, charId, key) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const parts = [{ label: ABIL_SHORT[key], value: mod(c.abilities[key]) }];
  if (c.saveProf[key]) parts.push({ label: 'Proficiency', value: profBonus(c.level) });
  rollCheck(engine, charId, ABILITY_FULL[key] + ' save', parts);
}

export function rollSkill(engine, charId, key) {
  const c = liveChar(engine, charId);
  if (!c) return;
  let nm = key, ab = 'str';
  SKILLS.forEach((s) => { if (s[0] === key) { nm = s[1]; ab = s[2]; } });
  const parts = [{ label: ABIL_SHORT[ab], value: mod(c.abilities[ab]) }];
  const prof = c.skills[key] || 0;
  if (prof === 1) parts.push({ label: 'Proficiency', value: profBonus(c.level) });
  else if (prof === 2) parts.push({ label: 'Expertise', value: 2 * profBonus(c.level) });
  rollCheck(engine, charId, nm, parts);
}

export function rollDieButton(engine, charId, d) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const r = rollDie(d);
  const kind = d === 20 && r === 20 ? 'crit' : d === 20 && r === 1 ? 'fumble' : '';
  engine.logRoll(c, 'd' + d + ' roll', r, 'Rolled ' + r + ' on a d' + d, kind);
  engine.saveParty();
}

export function rollAttack(engine, charId, attackId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const a = rowById(c.attacks, attackId, 0);
  if (!a) {
    engine.showToast('Attack removed', '—', 'That attack was removed on another browser.', '');
    return;
  }
  rollCheck(engine, charId, a.name + ' attack', attackParts(c, a));
}

export function rollDamage(engine, charId, attackId, crit) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const a = rowById(c.attacks, attackId, 0);
  if (!a) return;
  const p = parseDice(a.damage);
  if (!p) {
    engine.showToast(a.name + ' damage', '—', 'Couldn\'t parse damage "' + a.damage + '" — use e.g. 1d8+3', '');
    return;
  }
  // Safety net: a bare damage string ("1d8") carries no ability
  // modifier. Weapon damage in 5e is dice + the ability modifier used
  // for the attack, so a legacy / hand-entered weapon attack rolls
  // 1d8+mod, not just 1d8. Never double-add: only when the string has
  // no explicit modifier, and only for attacks with dice. Spell
  // attacks are not weapons: their damage does not add an ability
  // modifier, so the net only applies to attacks that are SRD weapons
  // by name.
  if (p.bonus === 0 && p.count > 0) {
    const ws = (SRD_DATA && SRD_DATA.WEAPONS) || [];
    for (let wi = 0; wi < ws.length; wi++) {
      if (ws[wi].name === a.name) {
        const dmgAbility = a.ability || weaponAbilityKey(c, ws[wi]);
        if (dmgAbility && c.abilities && c.abilities[dmgAbility] !== undefined) p.bonus = mod(c.abilities[dmgAbility]);
        break;
      }
    }
  }
  const count = crit ? p.count * 2 : p.count;
  const rolls = [];
  let total = p.bonus;
  for (let i = 0; i < count; i++) { const r = rollDie(p.sides); rolls.push(r); total += r; }
  const detail = damageDetail(p, rolls, damageParts(c, a, p.bonus), total, crit, a.damageType);
  engine.logRoll(c, a.name + (crit ? ' crit damage' : ' damage'), total, detail, crit ? 'crit' : '');
  engine.saveParty();
}

// --- Spells ---

export function castSpell(engine, charId, spellId, castLevel) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const sp = rowById(c.spells, spellId, 0);
  if (!sp) return;
  if (+sp.level === 0) {
    engine.logRoll(c, sp.name + ' (cantrip)', '—', 'Cast — no slot needed', '');
    engine.saveParty();
    return;
  }
  // Upcasting: cast at the chosen level, spending a slot of that level.
  let lvl = +castLevel || +sp.level;
  if (lvl < +sp.level) lvl = +sp.level;
  if (lvl > 9) lvl = 9;
  const slot = c.spellSlots[lvl];
  if (!slot || slot.max === 0 || slot.used >= slot.max) {
    engine.showToast(sp.name, 'No slot', 'No level ' + lvl + ' spell slots available — long rest to recover', '');
    return;
  }
  const beforeCast = syncClone(c);
  slot.used++;
  // The slot spend is recorded before the cast is logged, so the flush
  // sends [updateCharacter {spellSlots}, appendRoll] in action order.
  engine.recordCharacterFieldChanges(c.id, beforeCast, c, false);
  engine.logRoll(c, sp.name, 'Cast', (lvl > +sp.level ? 'Cast at level ' + lvl + ' — ' : '') + 'Spent a level ' + lvl + ' slot (' + (slot.max - slot.used) + ' left)', '');
  engine.saveParty();
}

// --- HP ---

export function hpChange(engine, charId, amt, heal) {
  const c = liveChar(engine, charId);
  if (!c) return;
  amt = Math.max(0, +amt || 0);
  if (!amt) return;
  const before = c.hp.current;
  if (heal) {
    c.hp.current = Math.min(c.hp.max, c.hp.current + amt);
    if (c.hp.current > 0) c.deathSaves = { succ: 0, fail: 0 };
  } else {
    const temp = c.hp.temp || 0;
    const absorbed = Math.min(temp, amt);
    c.hp.temp = temp - absorbed;
    c.hp.current = Math.max(0, c.hp.current - (amt - absorbed));
  }
  // Dropping to 0 HP is a moment: log it, so the dice log (and the
  // death-save box in fight mode) tell the story.
  if (!heal && before > 0 && c.hp.current === 0) {
    engine.logRoll(c, c.name + ' drops to 0 HP', 0, 'Unconscious — death saves begin', '');
  }
  // The delta is the ACTION amount, not the local HP change — a heal
  // at full HP still records +amt, so a concurrent damage on another
  // browser does not lose it. The drop entry (logged above) precedes
  // the hp op, which is what the server's drop-entry guard expects.
  engine.recordPartyIntent({ op: 'adjustHp', id: c.id, delta: heal ? amt : -amt });
  engine.saveParty();
}

export function rollDeathSave(engine, charId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  const r = rollDie(20);
  if (r === 20) {
    c.hp.current = 1;
    c.deathSaves = { succ: 0, fail: 0 };
    engine.logRoll(c, 'Death save', r, 'Natural 20 — back up with 1 HP!', 'crit');
  } else if (r === 1) {
    c.deathSaves.fail = Math.min(3, c.deathSaves.fail + 2);
    engine.logRoll(c, 'Death save', r, 'Natural 1 — two failures', 'fumble');
  } else if (r >= 10) {
    c.deathSaves.succ = Math.min(3, c.deathSaves.succ + 1);
    engine.logRoll(c, 'Death save', r, 'Success (' + c.deathSaves.succ + '/3)', '');
  } else {
    c.deathSaves.fail = Math.min(3, c.deathSaves.fail + 1);
    engine.logRoll(c, 'Death save', r, 'Failure (' + c.deathSaves.fail + '/3)', '');
  }
  // A natural 20 is a heal back to 1 HP — an adjustHp(+1); the server
  // clears the death saves. Any other result only moves the
  // death-save pips, recorded as exactly the changed fields.
  if (r === 20) engine.recordPartyIntent({ op: 'adjustHp', id: c.id, delta: 1 });
  else engine.recordCharacterFieldChanges(c.id, before, c, false);
  engine.saveParty();
}

// --- Rests ---

function isWarlock(c) { return /warlock/i.test(String(c.className || '')); }

function restorePactSlots(c) {
  for (let i = 1; i <= 9; i++) if (c.spellSlots[i]) c.spellSlots[i].used = 0;
}

function pactSlotsUsed(c) {
  let n = 0;
  for (let i = 1; i <= 9; i++) if (c.spellSlots[i]) n += +c.spellSlots[i].used || 0;
  return n;
}

// A short rest restores short-rest features; a long rest restores both
// short- and long-rest features. "none" never auto-restores.
export function restoreFeatureUses(c, kind) {
  if (!c.limitedFeatures) return;
  c.limitedFeatures.forEach((f) => {
    if (f.recharge === kind || kind === 'long') f.used = 0;
  });
}

export function shortRest(engine, charId, confirm) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const avail = c.hitDice.total - c.hitDice.used;
  const before = syncClone(c);
  if (c.hp.current >= c.hp.max) {
    let hadShort = false;
    if (c.limitedFeatures) c.limitedFeatures.forEach((f) => { if (f.recharge === 'short' && f.used > 0) hadShort = true; });
    restoreFeatureUses(c, 'short');
    if (isWarlock(c) && pactSlotsUsed(c) > 0) {
      restorePactSlots(c);
      engine.logRoll(c, 'Short rest', 'Pact slots recovered', 'Already at full HP — Pact Magic slots recovered on a short rest' + (hadShort ? ' — short-rest features recovered' : ''), '');
      engine.recordCharacterFieldChanges(c.id, before, c, false);
      engine.saveParty();
      return;
    }
    if (hadShort) {
      engine.logRoll(c, 'Short rest', 'Short-rest features recovered', 'Already at full HP — short-rest features recovered', '');
      engine.recordCharacterFieldChanges(c.id, before, c, false);
      engine.saveParty();
      return;
    }
    engine.showToast('Short rest', '—', 'Already at full HP', '');
    return;
  }
  if (avail <= 0) {
    engine.showToast('Short rest', '—', 'No hit dice left to spend', '');
    return;
  }
  confirm('Short rest', 'Spend one hit die (d' + c.hitDice.die + ' + CON ' + fmtMod(mod(c.abilities.con)) + ') to recover HP? You have ' + avail + ' hit dice left.', [
    { label: 'Not now' },
    {
      label: 'Spend a hit die', primary: true, fn: () => {
        // The callback runs later, after the user confirms: take its
        // own snapshot here, at the moment the action happens.
        const cc = liveChar(engine, charId);
        if (!cc) return;
        const beforeRest = syncClone(cc);
        const r = rollDie(+cc.hitDice.die);
        const heal = Math.max(0, r + mod(cc.abilities.con));
        cc.hitDice.used++;
        const beforeHp = cc.hp.current;
        cc.hp.current = Math.min(cc.hp.max, cc.hp.current + heal);
        let pactNote = '';
        const hadShortUsed = cc.limitedFeatures && cc.limitedFeatures.some((f) => f.recharge === 'short' && (+f.used || 0) > 0);
        restoreFeatureUses(cc, 'short');
        if (isWarlock(cc) && pactSlotsUsed(cc) > 0) { restorePactSlots(cc); pactNote = ' — pact slots recovered'; }
        if (hadShortUsed) pactNote += ' — short-rest features recovered';
        engine.logRoll(cc, 'Short rest — hit die', cc.hp.current - beforeHp, 'Rolled ' + r + ' + CON ' + fmtMod(mod(cc.abilities.con)) + ' → healed ' + (cc.hp.current - beforeHp) + ' HP' + pactNote, '');
        // The heal is the ROLLED amount (the server caps it at max —
        // a rebase between record and flush must not lose the heal).
        // The hit-die / slot / feature changes are exactly the changed
        // fields; hp is not in the field set.
        engine.recordPartyIntent({ op: 'adjustHp', id: cc.id, delta: heal });
        engine.recordCharacterFieldChanges(cc.id, beforeRest, cc, false);
        engine.saveParty();
      },
    },
  ]);
}

export function longRest(engine, charId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  const before = syncClone(c);
  c.hp.current = c.hp.max;
  c.hp.temp = 0;
  c.deathSaves = { succ: 0, fail: 0 };
  for (let i = 1; i <= 9; i++) c.spellSlots[i].used = 0;
  restoreFeatureUses(c, 'long');
  const regain = Math.max(1, Math.floor(c.hitDice.total / 2));
  c.hitDice.used = Math.max(0, c.hitDice.used - regain);
  engine.logRoll(c, 'Long rest', 'Full HP', 'HP restored, spell slots recovered, regained ' + regain + ' hit dice', '');
  // A long rest is a whole-hp SET (hp back to max) plus the slot /
  // hit-die / feature / death-save changes — one updateCharacter with
  // exactly the changed fields, hp included.
  engine.recordCharacterFieldChanges(c.id, before, c, true);
  engine.saveParty();
}

// --- Log ---

export function clearLog(engine, charId) {
  const c = liveChar(engine, charId);
  if (!c) return;
  c.diceLog = [];
  engine.recordPartyIntent({ op: 'clearDiceLog', id: c.id });
  engine.saveParty();
}

// --- Roster ---

// Section locks for a brand-new character: every section starts
// unlocked (vanilla render.js addCharacter seeded all false). The
// list must match SECTIONS in components/tabs/sheetHelpers.jsx.
const NEW_CHAR_SECTIONS = ['identity', 'abilities', 'saves', 'skills', 'spellAbility', 'attacks', 'combat', 'features', 'proficiencies', 'notes', 'spells', 'limitedFeatures', 'story'];

export function seedSectionLocks(charId) {
  const all = lsGetJSON(STORAGE_KEYS.sectionLocks) || {};
  const m = {};
  NEW_CHAR_SECTIONS.forEach((s) => { m[s] = false; });
  all[charId] = m;
  lsSetJSON(STORAGE_KEYS.sectionLocks, all);
}

export function addCharacter(engine) {
  const c = newCharacter();
  seedSectionLocks(c.id);
  engine.party.characters.push(c);
  // A new character is an explicit upsert.
  engine.recordPartyIntent({ op: 'upsertCharacter', character: c });
  engine.saveParty();
  return c;
}

export function duplicateCharacter(engine, id) {
  const src = engine.activeChar(id);
  if (!src) return null;
  const copy = JSON.parse(JSON.stringify(src));
  copy.id = uid();
  copy.name = copy.name + ' (copy)';
  copy.diceLog = [];
  engine.party.characters.push(copy);
  // A duplicate is a new character — an explicit upsert.
  engine.recordPartyIntent({ op: 'upsertCharacter', character: copy });
  engine.saveParty();
  return copy;
}

export function deleteCharacter(engine, id, confirm) {
  const c = engine.activeChar(id);
  if (!c) return;
  confirm('Delete ' + c.name + '?', 'This removes the character from this browser. Export the JSON first if you want to keep a copy.', [
    { label: 'Cancel' },
    {
      label: 'Delete character', primary: true, fn: () => {
        // A delete is EXPLICIT — only this action sends
        // deleteCharacter. A character disappearing from local state
        // any other way must never delete on the server.
        engine.recordPartyIntent({ op: 'deleteCharacter', id });
        engine.party.characters = engine.party.characters.filter((x) => x.id !== id);
        engine.saveParty();
      },
    },
  ]);
}

export function exportCharacter(engine, id) {
  const c = engine.activeChar(id);
  if (!c) return;
  download(slugName(c.name) + '.character.json', JSON.stringify({ type: 'dnd-standalone-character', version: 1, character: c, homebrew }, null, 2));
}

export function exportParty(engine) {
  if (!engine.party.characters.length) {
    engine.showToast('Nothing to export', '—', 'Add a character first', '');
    return;
  }
  download('dnd-party.json', JSON.stringify({ type: 'dnd-standalone-party', version: 1, exported: new Date().toISOString(), characters: engine.party.characters, homebrew }, null, 2));
}

export function loadExampleCharacter(engine) {
  const existing = engine.party.characters.find((x) => x.name === 'Corvum');
  if (existing) {
    engine.showToast('Corvum is already in your party', '--', 'Opening his sheet', '');
    return existing;
  }
  const c = ensureShape(JSON.parse(JSON.stringify(EXAMPLE_CHARACTER)));
  c.id = uid();
  engine.party.characters.push(c);
  // Loading the example character is an explicit upsert.
  engine.recordPartyIntent({ op: 'upsertCharacter', character: c });
  engine.saveParty();
  engine.showToast('Example character loaded', 'Corvum', 'Tiefling Warlock 5 -- HP 32/38, AC 12', '');
  return c;
}

export function setRuleset(engine, ruleset) {
  engine.recordPartyIntent({ op: 'setRuleset', ruleset });
  engine.saveParty();
}

// --- Import ---

export function importCharacters(engine, list, sourceLabel, confirm) {
  if (!list.length) {
    engine.showToast('Import', '—', 'No characters found in that file', '');
    return;
  }
  confirm('Import ' + list.length + ' character' + (list.length === 1 ? '' : 's') + '?', 'From ' + sourceLabel + '. Add them to this party, or replace the whole roster?', [
    { label: 'Cancel' },
    {
      label: 'Replace party', fn: () => {
        // A replace is explicit — a deleteCharacter for each old
        // character NOT in the new list (an id in both gets only the
        // upsert, never a delete-then-upsert, which the server would
        // reject as tombstoned), and an upsertCharacter for each new
        // character.
        const newIds = {};
        list.forEach((nc) => { newIds[nc.id] = true; });
        const oldIds = {};
        engine.party.characters.forEach((oc) => { oldIds[oc.id] = true; });
        engine.party.characters.forEach((oc) => { if (!newIds[oc.id]) engine.recordPartyIntent({ op: 'deleteCharacter', id: oc.id }); });
        // An upsert whose id was already in the roster is a whole-
        // sheet REPLACE (pruned by value, not by existence); a new
        // id is a create. The call site tags it — record time cannot
        // tell them apart.
        list.forEach((nc) => engine.recordPartyIntent({ op: 'upsertCharacter', character: nc, _replace: !!oldIds[nc.id] }));
        engine.party.characters = list;
        engine.saveParty();
        engine.showToast('Party replaced', list.length + ' character(s)', 'Imported from ' + sourceLabel, '');
      },
    },
    {
      label: 'Add to party', primary: true, fn: () => {
        // Tag a replace when the imported id is already in the
        // roster (the push below runs after the record loop, so the
        // check sees the pre-import roster); a new id is a create.
        list.forEach((nc) => {
          const exists = engine.party.characters.some((oc) => oc.id === nc.id);
          engine.recordPartyIntent({ op: 'upsertCharacter', character: nc, _replace: exists });
        });
        list.forEach((ch) => engine.party.characters.push(ch));
        engine.saveParty();
        engine.showToast('Imported', list.length + ' character(s) added', 'From ' + sourceLabel, '');
      },
    },
  ]);
}
