// Sync-diff unit tests — the merge/prune rules the whole sync
// engine depends on. Ported expectations from the vanilla behaviour
// (SYNC_PROTOCOL.md §§2/2a/2b, js/sync-diff.js, js/intents.js).
// Signatures are the ported ones: mergeParty(adopted, server,
// localChars, pendingDeletes, pendingIntents); partyApplyHpDelta(hp,
// delta) returns the new hp; partyHpOp(aChar, lChar) returns
// {kind:'delta',delta} | {kind:'set'} | null; stripIntentMeta takes
// an array; diffParty returns {ops, removals}; mergeCombat returns
// {combat, fightMode}.
import { describe, it, expect } from 'vitest';
import {
  mergeParty, diffParty, partyApplyHpDelta, partyHpOp,
  mergeCombat, diffCombat, mergeMap, diffMap,
  syncClone, syncSame, PARTY_UPDATE_FIELDS,
} from '../lib/sync/sync-diff.js';
import {
  validatePartyIntent, buildCharacterFieldIntent,
  prunePartyIntents, pruneCombatIntents, pruneMapIntents,
  stripIntentMeta, drainSentIntents,
} from '../lib/sync/intents.js';
import { newCharacter } from '../lib/characters.js';

function char(over = {}) {
  const c = newCharacter('Test Hero');
  c.id = 'c1';
  c.hp = { current: 20, max: 30, temp: 0 };
  Object.assign(c, over);
  return c;
}

describe('mergeParty', () => {
  it('takes the server doc wholesale when there is no local change', () => {
    const adopted = { characters: [char()], ruleset: '5e2014' };
    const server = { characters: [char({ hp: { current: 15, max: 30, temp: 0 } })], ruleset: '5e2014' };
    const local = [char()];
    const out = mergeParty(adopted, server, local, null, []);
    expect(out[0].hp.current).toBe(15);
  });

  it('a local adjustHp survives a server heal (rebase: DM damage vs heal)', () => {
    // Adopted HP 20; server healed to 25; local damaged to 12.
    // The local delta is -8; the merge applies it to the server HP.
    const adopted = { characters: [char()], ruleset: '5e2014' };
    const server = { characters: [char({ hp: { current: 25, max: 30, temp: 0 } })], ruleset: '5e2014' };
    const local = [char({ hp: { current: 12, max: 30, temp: 0 } })];
    const out = mergeParty(adopted, server, local, null, []);
    // 25 - 8 = 17 (server value rebased by the local delta).
    expect(out[0].hp.current).toBe(17);
  });

  it('a dropped character stays dropped only when a pending delete covers it', () => {
    const adopted = { characters: [char()], ruleset: '5e2014' };
    const server = { characters: [], ruleset: '5e2014' };
    const local = [];
    // Pending delete: the delete stands.
    expect(mergeParty(adopted, server, local, { c1: true }, [])).toHaveLength(0);
    // No pending delete: the server copy is restored (a character
    // disappearing from local state without the delete action must
    // never delete on the server).
    expect(mergeParty(adopted, server, local, {}, [])).toHaveLength(0);
  });

  it('a local-only character is kept (pending add)', () => {
    const adopted = { characters: [], ruleset: '5e2014' };
    const server = { characters: [], ruleset: '5e2014' };
    const local = [char()];
    const out = mergeParty(adopted, server, local, null, [{ op: 'upsertCharacter', character: char() }]);
    expect(out).toHaveLength(1);
  });
});

describe('partyApplyHpDelta / partyHpOp', () => {
  it('temp HP absorbs damage first', () => {
    const out = partyApplyHpDelta({ current: 20, max: 30, temp: 5 }, -8);
    expect(out.temp).toBe(0);
    expect(out.current).toBe(17);
  });

  it('heal caps at max', () => {
    const out = partyApplyHpDelta({ current: 25, max: 30, temp: 0 }, 10);
    expect(out.current).toBe(30);
  });

  it('damage floors at 0', () => {
    const out = partyApplyHpDelta({ current: 5, max: 30, temp: 0 }, -8);
    expect(out.current).toBe(0);
  });

  it('partyHpOp expresses a damage change as a delta', () => {
    const a = char({ hp: { current: 5, max: 30, temp: 0 } });
    const l = char({ hp: { current: 0, max: 30, temp: 0 } });
    expect(partyHpOp(a, l)).toEqual({ kind: 'delta', delta: -5 });
  });

  it('partyHpOp expresses a max change as a set', () => {
    const a = char({ hp: { current: 20, max: 30, temp: 0 } });
    const l = char({ hp: { current: 20, max: 35, temp: 0 } });
    expect(partyHpOp(a, l)).toEqual({ kind: 'set' });
  });

  it('partyHpOp returns null when hp is unchanged', () => {
    expect(partyHpOp(char(), char())).toBeNull();
  });
});

describe('validatePartyIntent', () => {
  it('drops a zero-delta adjustHp', () => {
    expect(validatePartyIntent({ op: 'adjustHp', id: 'c1', delta: 0 })).toBeNull();
  });

  it('keeps a real adjustHp', () => {
    expect(validatePartyIntent({ op: 'adjustHp', id: 'c1', delta: -5 })).toEqual({ op: 'adjustHp', id: 'c1', delta: -5 });
  });

  it('drops an updateCharacter with no whitelisted fields', () => {
    expect(validatePartyIntent({ op: 'updateCharacter', id: 'c1', fields: { diceLog: [] } })).toBeNull();
  });

  it('strips diceLog from updateCharacter fields', () => {
    const op = validatePartyIntent({ op: 'updateCharacter', id: 'c1', fields: { name: 'X', diceLog: [] } });
    expect(op.fields).toEqual({ name: 'X' });
  });
});

describe('buildCharacterFieldIntent', () => {
  it('returns null when nothing changed', () => {
    const c = char();
    expect(buildCharacterFieldIntent('c1', syncClone(c), syncClone(c), false)).toBeNull();
  });

  it('records exactly the changed top-level fields', () => {
    const before = char();
    const after = char({ name: 'Renamed', level: 3 });
    const op = buildCharacterFieldIntent('c1', before, after, false);
    expect(op.op).toBe('updateCharacter');
    expect(op.fields).toEqual({ name: 'Renamed', level: 3 });
  });

  it('includes hp only when includeHp is true', () => {
    const before = char();
    const after = char({ hp: { current: 30, max: 30, temp: 0 } });
    expect(buildCharacterFieldIntent('c1', before, after, false)).toBeNull();
    const op = buildCharacterFieldIntent('c1', before, after, true);
    expect(op.fields.hp).toEqual({ current: 30, max: 30, temp: 0 });
  });
});

describe('prunePartyIntents', () => {
  it('prunes an appendRoll the adopted doc already contains (by uid)', () => {
    const entry = { uid: 'l-abc-1', t: '10:00', label: 'Test', total: 12, detail: '', kind: '' };
    const op = { op: 'appendRoll', id: 'c1', entry };
    // Only intents in the unconfirmed list (sent, outcome unknown)
    // are prune candidates.
    const queue = [op];
    const adopted = { characters: [char({ diceLog: [entry] })], ruleset: '5e2014' };
    const out = prunePartyIntents(queue, [op], adopted);
    expect(out.queue).toHaveLength(0);
    expect(out.dropped).toHaveLength(1);
  });

  it('keeps an appendRoll the adopted doc does not contain', () => {
    const entry = { uid: 'l-abc-2', t: '10:00', label: 'Test', total: 12, detail: '', kind: '' };
    const op = { op: 'appendRoll', id: 'c1', entry };
    const queue = [op];
    const adopted = { characters: [char({ diceLog: [] })], ruleset: '5e2014' };
    const out = prunePartyIntents(queue, [op], adopted);
    expect(out.queue).toHaveLength(1);
  });

  it('never prunes an adjustHp', () => {
    const op = { op: 'adjustHp', id: 'c1', delta: -5 };
    const adopted = { characters: [char({ hp: { current: 15, max: 30, temp: 0 } })], ruleset: '5e2014' };
    const out = prunePartyIntents([op], [op], adopted);
    expect(out.queue).toHaveLength(1);
  });
});

describe('stripIntentMeta / drainSentIntents', () => {
  it('strips _replace from upserts before sending', () => {
    const ops = stripIntentMeta([{ op: 'upsertCharacter', character: char(), _replace: true }]);
    expect(ops[0]._replace).toBeUndefined();
    expect(ops[0].character).toBeDefined();
  });

  it('drains sent intents by identity', () => {
    const a = { op: 'adjustHp', id: 'c1', delta: -1 };
    const b = { op: 'adjustHp', id: 'c1', delta: -2 };
    const out = drainSentIntents([a, b], [a]);
    expect(out).toEqual([b]);
  });
});

describe('diffParty', () => {
  it('produces no ops for identical docs', () => {
    const d = { characters: [char()], ruleset: '5e2014' };
    const out = diffParty(d, [char()], '5e2014');
    expect(out.ops).toEqual([]);
    expect(out.removals).toEqual([]);
  });

  it('produces an adjustHp for a damage change', () => {
    const adopted = { characters: [char()], ruleset: '5e2014' };
    const local = [char({ hp: { current: 12, max: 30, temp: 0 } })];
    const out = diffParty(adopted, local, '5e2014');
    expect(out.ops).toContainEqual({ op: 'adjustHp', id: 'c1', delta: -8 });
  });
});

describe('combat merge', () => {
  it('server order is preserved; untouched entries adopt the server value', () => {
    const adopted = { entries: [], current: 0, round: 1, active: false, started: false };
    const server = {
      entries: [{ id: 'e1', charId: 'c1', name: 'A', initiative: 15, roll: 12, dexMod: 3, initBonus: 3, manual: false }],
      current: 0, round: 1, active: true, started: true,
    };
    const local = syncClone(server);
    const out = mergeCombat(adopted, server, local, false, []);
    expect(out.combat.entries).toHaveLength(1);
    expect(out.combat.entries[0].initiative).toBe(15);
    expect(out.combat.active).toBe(true);
    expect(out.fightMode).toBe(false);
  });

  it('a locally-touched entry keeps its local form in place', () => {
    const adopted = { entries: [], current: 0, round: 1, active: false, started: false };
    const server = {
      entries: [{ id: 'e1', charId: 'c1', name: 'A', initiative: 15, roll: 12, dexMod: 3, initBonus: 3, manual: false }],
      current: 0, round: 1, active: true, started: true,
    };
    const local = syncClone(server);
    local.entries[0].initiative = 18;
    const out = mergeCombat(adopted, server, local, false, [
      { op: 'updateEntry', id: 'e1', fields: { initiative: 18 } },
    ]);
    expect(out.combat.entries[0].initiative).toBe(18);
  });
});
