// Combat actions — the React equivalent of the combat half of
// js/combat.js. Pure logic (sort, pending, states) lives here too,
// operating on engine.combat / engine.party.characters; React
// components read the same engine state and re-render from it.
//
// Vanilla semantics preserved:
// - Start combat rolls for NOBODY; the order forms when the last
//   pending player rolls (combatCheckStart).
// - Pending is derived from the live party roster every time, so a
//   character added mid-combat gets the prompt too.
// - Re-roll / re-sort never moves the turn: preserve by entry id.
// - Foe HP is a SET op only-when-changed; party HP is a DELTA op
//   with the action amount (dmPartyHp records a party adjustHp).
// - Scalar intents use the last-recorded-value baseline
//   (engine.lastRecordedCombatScalar), not a plain before/after diff.
// - Roll all dice BEFORE creating entries (uid() eats randomness).
// - rollInitiative uses rollD20 (consumes the adv/dis toggle);
//   party-wide re-rolls use a plain rollDie(20).
// - setFightMode records setScalar fightMode through the engine;
//   adopts apply it through the unwrapped setter and never record.

import { syncClone } from '../lib/sync/sync-diff.js';
import { combatEntryKey } from '../lib/sync/sync-diff.js';
import { uid, mod, fmtMod } from '../lib/util.js';
import { rollDie, partsSum, d20Detail } from '../lib/dice.js';
import { consumeRollMode } from '../state/rollMode.js';

export function initBonusOf(c) { return mod(c.abilities.dex) + (+c.initMisc || 0); }

// Initiative breakdown parts: Dex modifier, plus any misc bonus the
// player entered (shown as "Misc" only when nonzero).
export function initParts(c) {
  const parts = [{ label: 'Dex', value: mod(c.abilities.dex) }];
  if (+c.initMisc) parts.push({ label: 'Misc', value: +c.initMisc });
  return parts;
}

export function combatSortEntries(entries) {
  // Highest initiative first. Ties: higher Dex modifier wins, then
  // the higher d20 roll. Still tied: roster order (stable sort).
  entries.sort((a, b) => {
    if (b.initiative !== a.initiative) return b.initiative - a.initiative;
    if (b.dexMod !== a.dexMod) return b.dexMod - a.dexMod;
    if (b.roll !== a.roll) return b.roll - a.roll;
    return 0;
  });
}

// Who still has to roll initiative? Every party character without a
// tracker entry. Derived from the party, so a character added
// mid-combat (or a player opening the sheet after combat started)
// gets the prompt too.
export function combatPendingFor(entries, characters) {
  const pending = [];
  (characters || []).forEach((ch) => {
    let has = false;
    (entries || []).forEach((e) => { if (e.charId === ch.id) has = true; });
    if (!has) pending.push(ch);
  });
  return pending;
}

export function combatPending(engine) {
  return combatPendingFor(engine.combat.entries, engine.party.characters);
}

export function combatWaiting(engine) {
  return engine.combat.active && !engine.combat.started;
}

// The turn order forms the moment the last pending character rolls:
// round 1, first turn is the highest initiative.
export function combatCheckStart(engine) {
  const combat = engine.combat;
  if (combat.active && !combat.started && !combatPending(engine).length) {
    combat.started = true;
    combat.current = 0;
    return true;
  }
  return false;
}

// Effective "order formed" for a shared combat state: the stored
// flag, or — for a combat.json written before the flag existed —
// every party character already having an entry.
export function combatEffectiveStarted(engine, s) {
  if (!s || !s.active) return false;
  if (s.started) return true;
  return combatPendingFor(s.entries, engine.party.characters).length === 0;
}

export function combatScalarSnapshot(engine) {
  const c = engine.combat;
  return { active: c.active, started: c.started, round: c.round, current: c.current };
}

// Record a setScalar intent for each combat scalar that changed
// between the snapshot (taken before the action) and now, comparing
// against the last RECORDED value for each scalar, not just `before`.
export function recordCombatScalarChanges(engine, before) {
  const combat = engine.combat;
  ['active', 'started', 'round', 'current'].forEach((k) => {
    const last = engine.lastRecordedCombatScalar(k);
    const baseline = last !== undefined ? last : before[k];
    if (combat[k] !== baseline) engine.recordCombatIntent({ op: 'setScalar', key: k, value: combat[k] });
  });
}

function combatEntryForServer(e) {
  return combatEntryKey(e);
}

export function combatSetEntry(engine, c, total, roll) {
  const combat = engine.combat;
  // If the order is already live (a character joining mid-combat),
  // keep the turn on whoever had it — the new entry slots in around
  // them instead of jumping the turn to the top of the order. While
  // the order is still forming, the turn is nobody's yet (current 0).
  let currentId = null;
  if (combat.started && combat.entries.length && combat.current < combat.entries.length) {
    currentId = combat.entries[combat.current].id;
  }
  const scalarsBefore = combatScalarSnapshot(engine);
  const startedBefore = combat.started;
  let ex = null;
  combat.entries.forEach((e) => { if (e.charId === c.id) ex = e; });
  const wasNew = !ex;
  const beforeEntry = ex ? syncClone(ex) : null;
  if (!ex) {
    ex = { id: uid(), charId: c.id, name: c.name, initiative: 0, roll: 0, dexMod: 0, initBonus: 0, manual: false };
    combat.entries.push(ex);
  }
  ex.name = c.name;
  ex.initiative = total;
  ex.roll = roll;
  ex.dexMod = mod(c.abilities.dex);
  ex.initBonus = initBonusOf(c);
  combatSortEntries(combat.entries);
  if (currentId) {
    combat.entries.forEach((e, i) => { if (e.id === currentId) combat.current = i; });
  }
  combatCheckStart(engine);
  // A new entry is an addEntry; a re-roll is an updateEntry with
  // exactly the fields that changed. The started flip (the order
  // forming) and a current shift from the re-sort are scalar intents,
  // recorded after the entry intent.
  if (wasNew) engine.recordCombatIntent({ op: 'addEntry', entry: combatEntryForServer(ex) });
  else if (beforeEntry) {
    const fields = {};
    ['name', 'initiative', 'roll', 'dexMod', 'initBonus'].forEach((k) => { if (beforeEntry[k] !== ex[k]) fields[k] = ex[k]; });
    if (Object.keys(fields).length) engine.recordCombatIntent({ op: 'updateEntry', id: ex.id, fields });
  }
  if (!startedBefore && combat.started) engine.recordCombatIntent({ op: 'setScalar', key: 'started', value: true });
  if (combat.current !== scalarsBefore.current) engine.recordCombatIntent({ op: 'setScalar', key: 'current', value: combat.current });
  engine.saveCombat();
}

// Roll one character's own initiative. A character who has already
// rolled cannot roll again this way: the sanctioned re-roll is the
// tracker's Re-roll (or the DM's Re-roll all). Outside combat the
// roll just records the result in the tracker, as before, and fight
// mode is not entered.
export function rollInitiative(engine, charId, byDM) {
  const c = engine.activeChar(charId);
  if (!c) return false;
  const combat = engine.combat;
  if (combat.active) {
    let has = false;
    combat.entries.forEach((e) => { if (e.charId === c.id) has = true; });
    if (has) {
      engine.showToast('Initiative', '—', c.name + ' has already rolled — use Re-roll to roll again', '');
      return false;
    }
  }
  const mode = consumeRollMode();
  let r;
  if (mode === 'normal') r = { rolls: [rollDie(20)], kept: null };
  else { const a = rollDie(20), b = rollDie(20); r = { rolls: [a, b], kept: mode === 'adv' ? Math.max(a, b) : Math.min(a, b) }; }
  const kept = r.kept !== null ? r.kept : r.rolls[0];
  const parts = initParts(c);
  const total = kept + partsSum(parts);
  const kind = kept === 20 ? 'crit' : kept === 1 ? 'fumble' : '';
  const detail = d20Detail(r, parts) + (byDM ? ' (rolled by the DM)' : '');
  combatSetEntry(engine, c, total, kept);
  engine.logRoll(c, 'Initiative', total, detail, kind);
  engine.saveParty();
  engine.notify();
  return true;
}

// DM override: roll initiative for a character who is away or not
// rolling, from the DM view. A waiting character only — the guard in
// rollInitiative blocks re-rolling someone who already rolled.
export function combatDmRollInit(engine, charId) {
  const ch = engine.activeChar(charId);
  if (!ch) return;
  rollInitiative(engine, charId, true);
}

// Re-roll initiative for the whole party, in roster order, one plain
// d20 each. Each character's roll is logged in their own dice log.
// This is the "Re-roll all" path — Start combat no longer rolls for
// anyone. Player-sheet path: foes untouched.
export function combatRollAll(engine) {
  // Roll every die first, then create the entries: combatSetEntry
  // calls uid(), which draws on Math.random, and a uid() between two
  // rolls would eat the next roll's randomness.
  const scalarsBefore = combatScalarSnapshot(engine);
  const rolls = [];
  engine.party.characters.forEach((ch) => { rolls.push({ ch, roll: rollDie(20) }); });
  rolls.forEach((r) => {
    const parts = initParts(r.ch);
    const total = r.roll + partsSum(parts);
    combatSetEntry(engine, r.ch, total, r.roll);
    engine.logRoll(r.ch, 'Initiative', total, d20Detail({ rolls: [r.roll], kept: null }, parts), r.roll === 20 ? 'crit' : r.roll === 1 ? 'fumble' : '');
  });
  engine.combat.current = 0;
  engine.combat.round = 1;
  engine.combat.active = true;
  engine.combat.started = true;
  // The entry intents were recorded by combatSetEntry; the scalars
  // are recorded here, once, with their final values. (A started:true
  // recorded by the last combatSetEntry and one here is the same value
  // in the same batch — harmless.)
  recordCombatScalarChanges(engine, scalarsBefore);
  engine.saveCombat();
  engine.saveParty();
}

// Start combat: the DM opens the encounter — round 1, waiting for
// initiative. Nobody's initiative is rolled here: every player rolls
// their own, on their own sheet, prompted by the banner; the turn
// order forms (first turn = highest initiative) the moment the last
// player has rolled. Foes added before the start keep their entries.
export function combatStart(engine) {
  const scalarsBefore = combatScalarSnapshot(engine);
  const removed = engine.combat.entries.filter((e) => !e.manual);
  engine.combat.entries = engine.combat.entries.filter((e) => e.manual);
  engine.combat.current = 0;
  engine.combat.round = 1;
  engine.combat.active = true;
  engine.combat.started = false;
  combatCheckStart(engine);
  // Each removed party entry is an explicit removeEntry; the scalars
  // are recorded with their final values (after combatCheckStart,
  // which may form the order immediately when nobody is left to roll).
  // setFightMode records the fightMode scalar itself.
  removed.forEach((e) => engine.recordCombatIntent({ op: 'removeEntry', id: e.id }));
  recordCombatScalarChanges(engine, scalarsBefore);
  engine.saveCombat();
  engine.setFightMode(true);
}

export function combatEnd(engine) {
  const scalarsBefore = combatScalarSnapshot(engine);
  const removed = engine.combat.entries.slice();
  engine.setFightMode(false);
  engine.combat.entries = [];
  engine.combat.current = 0;
  engine.combat.round = 1;
  engine.combat.active = false;
  engine.combat.started = false;
  // Each entry is an explicit removeEntry; the scalars are recorded
  // with their final values. The fightMode scalar was recorded by
  // setFightMode above.
  removed.forEach((e) => engine.recordCombatIntent({ op: 'removeEntry', id: e.id }));
  recordCombatScalarChanges(engine, scalarsBefore);
  engine.saveCombat();
}

export function combatNext(engine) {
  const combat = engine.combat;
  if (!combat.entries.length || !combat.started) return;
  const scalarsBefore = combatScalarSnapshot(engine);
  combat.current++;
  if (combat.current >= combat.entries.length) { combat.current = 0; combat.round++; }
  recordCombatScalarChanges(engine, scalarsBefore);
  engine.saveCombat();
}

// DM only: jump straight to any combatant in the order. This is a
// jump, not an advance — it does not change the round.
export function combatSetCurrent(engine, entryId) {
  let idx = -1;
  engine.combat.entries.forEach((e, i) => { if (e.id === entryId) idx = i; });
  if (idx < 0) return;
  const scalarsBefore = combatScalarSnapshot(engine);
  engine.combat.current = idx;
  recordCombatScalarChanges(engine, scalarsBefore);
  engine.saveCombat();
}

export function combatReroll(engine, entryId) {
  const combat = engine.combat;
  let ex = null;
  combat.entries.forEach((e) => { if (e.id === entryId) ex = e; });
  if (!ex) return;
  const scalarsBefore = combatScalarSnapshot(engine);
  const beforeEntry = syncClone(ex);
  const roll = rollDie(20);
  if (ex.manual) {
    ex.roll = roll;
    ex.initiative = roll;
  } else {
    const ch = engine.activeChar(ex.charId);
    if (!ch) return;
    const parts = initParts(ch);
    const total = roll + partsSum(parts);
    ex.roll = roll;
    ex.initiative = total;
    ex.dexMod = mod(ch.abilities.dex);
    ex.initBonus = initBonusOf(ch);
    engine.logRoll(ch, 'Initiative', total, d20Detail({ rolls: [roll], kept: null }, parts) + ' (re-roll)', roll === 20 ? 'crit' : roll === 1 ? 'fumble' : '');
  }
  // Re-rolling one combatant's initiative must not move the turn:
  // keep the turn on whoever had it before the re-sort.
  const currentId = combat.entries.length && combat.current < combat.entries.length ? combat.entries[combat.current].id : null;
  combatSortEntries(combat.entries);
  combat.current = 0;
  combat.entries.forEach((e, i) => { if (e.id === currentId) combat.current = i; });
  // The re-roll is an updateEntry with exactly the fields that
  // changed; a current shift from the re-sort is a scalar intent.
  // The roll itself was logged by logRoll (appendRoll, party store).
  if (beforeEntry) {
    const fields = {};
    ['roll', 'initiative', 'dexMod', 'initBonus'].forEach((k) => { if (beforeEntry[k] !== ex[k]) fields[k] = ex[k]; });
    if (Object.keys(fields).length) engine.recordCombatIntent({ op: 'updateEntry', id: ex.id, fields });
  }
  recordCombatScalarChanges(engine, scalarsBefore);
  engine.saveCombat();
  engine.saveParty();
}

// A foe is an encounter-only tracker entry, not a character: it has
// HP and (optionally) AC, but no sheet, no dice log, no roster card
// and no place in the party JSON. Initiative left blank rolls a d20;
// HP max left blank defaults to 10 (current = max).
export function combatAddManual(engine, name, init, opts) {
  if (!name) return null;
  opts = opts || {};
  const roll = (init === null || init === undefined || init === '') ? rollDie(20) : Math.max(0, +init || 0);
  const hpMax = (opts.hpMax === null || opts.hpMax === undefined || opts.hpMax === '') ? 10 : Math.max(1, +opts.hpMax || 10);
  const hpCur = (opts.hpCur === null || opts.hpCur === undefined || opts.hpCur === '') ? hpMax : Math.max(0, Math.min(hpMax, +opts.hpCur || 0));
  const scalarsBefore = combatScalarSnapshot(engine);
  const entry = {
    id: uid(), charId: null, name, initiative: roll, roll, dexMod: 0, initBonus: 0, manual: true,
    hp: { current: hpCur, max: hpMax },
    ac: (opts.ac === null || opts.ac === undefined || opts.ac === '') ? null : +opts.ac,
  };
  engine.combat.entries.push(entry);
  combatSortEntries(engine.combat.entries);
  combatCheckStart(engine);
  // A foe is an explicit addEntry; the started flip (the order
  // forming) and any current shift from the sort are scalar intents.
  engine.recordCombatIntent({ op: 'addEntry', entry: combatEntryForServer(entry) });
  recordCombatScalarChanges(engine, scalarsBefore);
  engine.saveCombat();
  return entry;
}

// Re-roll initiative for everyone in the encounter — the party AND
// the foes (a foe just rolls a plain d20). DM-view path.
export function combatRerollAll(engine) {
  const scalarsBefore = combatScalarSnapshot(engine);
  const rolls = [];
  engine.party.characters.forEach((ch) => { rolls.push({ ch, roll: rollDie(20) }); });
  const foeRolls = [];
  engine.combat.entries.forEach((e) => {
    if (e.manual) foeRolls.push({ e, roll: rollDie(20), before: syncClone(e) });
  });
  rolls.forEach((r) => {
    const parts = initParts(r.ch);
    const total = r.roll + partsSum(parts);
    combatSetEntry(engine, r.ch, total, r.roll);
    engine.logRoll(r.ch, 'Initiative', total, d20Detail({ rolls: [r.roll], kept: null }, parts), r.roll === 20 ? 'crit' : r.roll === 1 ? 'fumble' : '');
  });
  foeRolls.forEach((fr) => {
    fr.e.roll = fr.roll;
    fr.e.initiative = fr.roll;
    // A foe's re-roll is an updateEntry with exactly the fields that
    // changed — only when the roll actually changed.
    if (fr.before) {
      const fields = {};
      ['roll', 'initiative'].forEach((k) => { if (fr.before[k] !== fr.e[k]) fields[k] = fr.e[k]; });
      if (Object.keys(fields).length) engine.recordCombatIntent({ op: 'updateEntry', id: fr.e.id, fields });
    }
  });
  combatSortEntries(engine.combat.entries);
  engine.combat.current = 0;
  engine.combat.round = 1;
  engine.combat.active = true;
  engine.combat.started = true;
  // The party entry intents were recorded by combatSetEntry and the
  // foe intents above; the scalars are recorded here, once, with
  // their final values.
  recordCombatScalarChanges(engine, scalarsBefore);
  engine.saveCombat();
  engine.saveParty();
}

export function combatRemoveEntry(engine, entryId) {
  const scalarsBefore = combatScalarSnapshot(engine);
  let had = false;
  engine.combat.entries = engine.combat.entries.filter((e) => {
    if (e.id === entryId) { had = true; return false; }
    return true;
  });
  if (!had) return;
  if (engine.combat.current >= engine.combat.entries.length) {
    engine.combat.current = Math.max(0, engine.combat.entries.length - 1);
  }
  // Removing an entry is explicit; a current shift from the removal
  // is a scalar intent.
  engine.recordCombatIntent({ op: 'removeEntry', id: entryId });
  recordCombatScalarChanges(engine, scalarsBefore);
  engine.saveCombat();
}

// Damage / heal a foe, from the DM view. Foes have no dice log, so
// dropping one to 0 HP just shows Down — nothing is logged.
export function combatFoeHp(engine, entryId, amt, heal) {
  let ex = null;
  engine.combat.entries.forEach((e) => { if (e.id === entryId) ex = e; });
  if (!ex || !ex.manual || !ex.hp) return;
  amt = Math.max(0, +amt || 0);
  if (!amt) return;
  const beforeHp = ex.hp.current;
  if (heal) ex.hp.current = Math.min(ex.hp.max, ex.hp.current + amt);
  else ex.hp.current = Math.max(0, ex.hp.current - amt);
  // A foe's HP is a SET (there is no adjustHp for foes), so record it
  // only when it actually changed — a heal at full HP records
  // nothing, and so cannot clobber a concurrent damage.
  if (ex.hp.current !== beforeHp) {
    engine.recordCombatIntent({ op: 'updateEntry', id: ex.id, fields: { hp: { current: ex.hp.current, max: ex.hp.max } } });
  }
  engine.saveCombat();
}

// Damage / heal a party member, from the DM view. Same rules as the
// sheet's Take damage / Heal: temp HP absorbs first, and dropping to
// 0 HP is logged in that character's own dice log. This is a PARTY
// mutation — no combat op is recorded.
export function dmPartyHp(engine, charId, amt, heal) {
  const c = engine.activeChar(charId);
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

// Foe combat state: strictly under half HP is Bloodied, 0 HP is Down.
export function foeHpState(e) {
  if (!e || !e.hp) return '';
  if (e.hp.current <= 0) return 'Down';
  if (e.hp.max > 0 && e.hp.current < e.hp.max / 2) return '⚠ Bloodied';
  return '';
}

export function combatEntryName(engine, e) {
  if (e.charId) {
    const ch = engine.activeChar(e.charId);
    if (ch) return ch.name;
  }
  return e.name;
}

// Shared HP thresholds: strictly under half is Bloodied; 0 is Down.
export function hpState(c) {
  if (!c) return '';
  if (c.hp.current <= 0) return 'Down';
  if (c.hp.max > 0 && c.hp.current < c.hp.max / 2) return '⚠ Bloodied';
  return '';
}

export function isDown(c) { return !!c && c.hp.current <= 0; }

export function isBloodied(c) {
  return !!c && c.hp.current > 0 && c.hp.max > 0 && c.hp.current < c.hp.max / 2;
}

export function hpPct(c) {
  if (!c || !c.hp.max) return 0;
  return Math.max(0, Math.min(100, Math.round((c.hp.current / c.hp.max) * 100)));
}

// Sheet "Fight mode" toggle: if fight mode is on, the same button
// ends combat; else it flips fight mode on (and the sheet opens the
// Combat tab — the component does that).
export function toggleFight(engine) {
  if (engine.fightMode) {
    combatEnd(engine);
    return false;
  }
  engine.setFightMode(true);
  return true;
}
