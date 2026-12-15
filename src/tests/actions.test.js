// Dice + combat-action unit tests. Combat actions run against a real
// SyncEngine with fetch stubbed to fail (so flushes retry locally and
// never touch the network); the engine is never init()ed, so no
// pollers or listeners start.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SyncEngine } from '../lib/sync/engine.js';
import { partsSum, fmtParts, parseDice, rollDiceExpr, d20Detail } from '../lib/dice.js';
import {
  combatSortEntries, combatPendingFor, foeHpState, hpState, hpPct,
  combatStart, combatEnd, combatNext, rollInitiative, combatRollAll,
  combatAddManual, combatFoeHp, combatReroll, combatRemoveEntry,
  combatSetCurrent,
} from '../actions/combat.js';
import { newCharacter } from '../lib/characters.js';

describe('dice helpers', () => {
  it('partsSum adds named parts', () => {
    expect(partsSum([{ label: 'Str', value: 3 }, { label: 'Proficiency', value: 2 }])).toBe(5);
  });

  it('fmtParts skips zero parts and formats negatives', () => {
    expect(fmtParts([{ label: 'Str', value: 3 }, { label: 'Wis', value: 0 }, { label: 'Dex', value: -1 }])).toBe(' + 3 Str - 1 Dex');
  });

  it('parseDice handles 2d6+3, d6-1 and plain numbers', () => {
    expect(parseDice('2d6+3')).toEqual({ count: 2, sides: 6, bonus: 3 });
    expect(parseDice('d6-1')).toEqual({ count: 1, sides: 6, bonus: -1 });
    expect(parseDice('6')).toEqual({ count: 0, sides: 0, bonus: 6 });
    expect(parseDice('bogus')).toBeNull();
  });

  it('rollDiceExpr totals dice + bonus', () => {
    const r = rollDiceExpr('1d1+2');
    expect(r.total).toBe(3);
    expect(r.rolls).toEqual([1]);
  });

  it('d20Detail shows kept roll for advantage', () => {
    expect(d20Detail({ rolls: [7, 18], kept: 18 }, [{ label: 'Dex', value: 3 }])).toBe('d20 7, 18 → kept 18 + 3 Dex = 21');
  });
});

describe('combat pure helpers', () => {
  it('sorts by initiative desc, then dexMod, then roll', () => {
    const entries = [
      { id: 'a', initiative: 10, dexMod: 2, roll: 8 },
      { id: 'b', initiative: 15, dexMod: 1, roll: 14 },
      { id: 'c', initiative: 15, dexMod: 3, roll: 12 },
    ];
    combatSortEntries(entries);
    expect(entries.map((e) => e.id)).toEqual(['c', 'b', 'a']);
  });

  it('pending is derived from the live roster', () => {
    const chars = [{ id: 'c1' }, { id: 'c2' }];
    const entries = [{ charId: 'c1' }];
    expect(combatPendingFor(entries, chars).map((c) => c.id)).toEqual(['c2']);
  });

  it('foeHpState: Down at 0, Bloodied strictly under half, blank at half', () => {
    expect(foeHpState({ hp: { current: 0, max: 10 } })).toBe('Down');
    expect(foeHpState({ hp: { current: 4, max: 10 } })).toBe('⚠ Bloodied');
    expect(foeHpState({ hp: { current: 5, max: 10 } })).toBe('');
    expect(foeHpState({ hp: { current: 9, max: 10 } })).toBe('');
    expect(foeHpState(null)).toBe('');
  });

  it('hpState / hpPct share the same thresholds', () => {
    expect(hpState({ hp: { current: 0, max: 30 } })).toBe('Down');
    expect(hpState({ hp: { current: 14, max: 30 } })).toBe('⚠ Bloodied');
    expect(hpState({ hp: { current: 15, max: 30 } })).toBe('');
    expect(hpPct({ hp: { current: 15, max: 30 } })).toBe(50);
    expect(hpPct({ hp: { current: 0, max: 0 } })).toBe(0);
  });
});

describe('combat actions (real engine, stubbed fetch)', () => {
  let eng;
  beforeEach(() => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    localStorage.clear();
    eng = new SyncEngine();
    const a = newCharacter('Alice');
    a.id = 'c-alice';
    a.abilities.dex = 14;
    const b = newCharacter('Bob');
    b.id = 'c-bob';
    b.abilities.dex = 10;
    eng.party.characters = [a, b];
  });

  afterEach(() => {
    eng.destroy();
    vi.unstubAllGlobals();
  });

  it('combatStart opens the encounter and rolls for nobody', () => {
    combatStart(eng);
    expect(eng.combat.active).toBe(true);
    expect(eng.combat.started).toBe(false);
    expect(eng.combat.entries).toHaveLength(0);
    expect(eng.fightMode).toBe(true);
    // removeEntry intents: none (no party entries to drop).
    expect(eng.combatIntents.filter((o) => o.op === 'removeEntry')).toHaveLength(0);
  });

  it('the order forms when the last pending player rolls', () => {
    combatStart(eng);
    expect(rollInitiative(eng, 'c-alice')).toBe(true);
    expect(eng.combat.started).toBe(false);
    expect(rollInitiative(eng, 'c-bob')).toBe(true);
    expect(eng.combat.started).toBe(true);
    expect(eng.combat.current).toBe(0);
    expect(eng.combat.entries).toHaveLength(2);
    // Already rolled: blocked with a toast, returns false.
    expect(rollInitiative(eng, 'c-alice')).toBe(false);
  });

  it('combatNext advances and wraps with a round increment', () => {
    combatStart(eng);
    rollInitiative(eng, 'c-alice');
    rollInitiative(eng, 'c-bob');
    const first = eng.combat.entries[0].id;
    combatNext(eng);
    expect(eng.combat.current).toBe(1);
    expect(eng.combat.round).toBe(1);
    combatNext(eng);
    expect(eng.combat.current).toBe(0);
    expect(eng.combat.round).toBe(2);
    expect(eng.combat.entries[0].id).toBe(first);
  });

  it('combatSetCurrent jumps without changing the round', () => {
    combatStart(eng);
    rollInitiative(eng, 'c-alice');
    rollInitiative(eng, 'c-bob');
    const second = eng.combat.entries[1].id;
    combatSetCurrent(eng, second);
    expect(eng.combat.current).toBe(1);
    expect(eng.combat.round).toBe(1);
  });

  it('combatAddManual defaults HP max to 10 and rolls initiative when blank', () => {
    const foe = combatAddManual(eng, 'Goblin', '', {});
    expect(foe.hp.max).toBe(10);
    expect(foe.hp.current).toBe(10);
    expect(foe.manual).toBe(true);
    expect(foe.initiative).toBeGreaterThanOrEqual(1);
    expect(foe.initiative).toBeLessThanOrEqual(20);
    expect(combatAddManual(eng, '', '', {})).toBeNull();
  });

  it('combatFoeHp is a SET recorded only when HP actually changed', () => {
    const foe = combatAddManual(eng, 'Goblin', 10, { hpMax: 10 });
    const before = eng.combatIntents.length;
    combatFoeHp(eng, foe.id, 5, true); // heal at full HP: no intent
    expect(eng.combatIntents.length).toBe(before);
    combatFoeHp(eng, foe.id, 4, false);
    expect(eng.combat.entries.find((e) => e.id === foe.id).hp.current).toBe(6);
    const last = eng.combatIntents[eng.combatIntents.length - 1];
    expect(last.op).toBe('updateEntry');
    expect(last.fields.hp).toEqual({ current: 6, max: 10 });
  });

  it('combatReroll never moves the turn', () => {
    combatStart(eng);
    rollInitiative(eng, 'c-alice');
    rollInitiative(eng, 'c-bob');
    const currentId = eng.combat.entries[eng.combat.current].id;
    // Re-roll the OTHER entry many times; the turn stays put.
    const otherId = eng.combat.entries[1 - eng.combat.current].id;
    for (let i = 0; i < 5; i++) combatReroll(eng, otherId);
    expect(eng.combat.entries[eng.combat.current].id).toBe(currentId);
  });

  it('combatRollAll rolls the party and (re)starts the encounter', () => {
    combatRollAll(eng);
    expect(eng.combat.active).toBe(true);
    expect(eng.combat.started).toBe(true);
    expect(eng.combat.current).toBe(0);
    expect(eng.combat.round).toBe(1);
    expect(eng.combat.entries).toHaveLength(2);
    // Each character has an initiative roll in their dice log.
    eng.party.characters.forEach((c) => {
      expect(c.diceLog[0].label).toBe('Initiative');
    });
  });

  it('combatRemoveEntry clamps current into range', () => {
    combatStart(eng);
    rollInitiative(eng, 'c-alice');
    rollInitiative(eng, 'c-bob');
    const last = eng.combat.entries[eng.combat.entries.length - 1];
    combatSetCurrent(eng, last.id);
    expect(eng.combat.current).toBe(1);
    combatRemoveEntry(eng, last.id);
    expect(eng.combat.current).toBe(0);
    expect(eng.combat.entries).toHaveLength(1);
  });

  it('combatEnd removes everything and turns fight mode off', () => {
    combatStart(eng);
    combatAddManual(eng, 'Goblin', 10, {});
    rollInitiative(eng, 'c-alice');
    rollInitiative(eng, 'c-bob');
    combatEnd(eng);
    expect(eng.combat.entries).toHaveLength(0);
    expect(eng.combat.active).toBe(false);
    expect(eng.combat.started).toBe(false);
    expect(eng.fightMode).toBe(false);
  });
});
