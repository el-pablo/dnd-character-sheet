'use strict';
/* ============ Convergence (fuzz) test — D&D sheet sync ============
   Fuzzes the ops protocol, not the sheet UI: two or three simulated
   browsers make random edits with random timings against the harness
   fake cloud (the faithful in-memory stand-in for the real server:
   per-store op application, serverRev, writeId, 409 on baseRev
   mismatch, ETag/ifMatch conditional commit, tombstones,
   first-claim-wins, uid dedupe — see tests/independent/harness.js),
   then the test checks they all converge with no edit lost.

   What drives it — the REAL functions, never a reimplementation:
   - client diff/merge: js/sync-diff.js, loaded from the LIVE sheet
     code when run through the suite (tests/independent/run.js), or
     from the local tree when run standalone. diffParty / mergeParty /
     diffCombat / mergeCombat / diffMap / mergeMap (plus
     partyApplyHpDelta for the expected-HP fold).
   - server apply: the fake cloud's applyOp (which mirrors api/*.js +
     lib/ops-store.js commitOps), reached only through fc.fetch —
     the browsers never touch the store directly.

   What it asserts (SYNC_PROTOCOL.md §2/§2a/§3/§5):
   (a) CONVERGENCE — after a settle phase (poll + flush until
       quiescent), every browser's local state deep-equals the server
       document, in canonical form, for party, combat and map.
   (b) NO LOST EDITS — every issued intent's effect is present in the
       final state, except where the protocol documents otherwise:
       - HP: the per-flush op delta must equal the net delta of the
         intents that flush covered (the merge's rebase contract —
         see checkHpPerFlush). A stale whole-character upsert carrying
         an old HP fails this, which is exactly how the original
         DM-damage-vs-roll bug is caught.
       - Party fields: last-write-wins per field (updateCharacter) —
         the final value of each whitelisted field is the value from
         the last accepted intent for that (character, field).
       - Dice log: every roll/drop uid is present exactly once in the
         final server log (no clears are generated in the fuzz).
       - Combat/map: the accepted-op log replayed from the initial
         state through a fresh fake cloud must equal the final server
         state (catches server double-applies / drops); adds present
         unless later removed, deletes absent. Combat/map merges are
         per-ENTITY by design (§2), so concurrent edits to the same
         entry/token are last-write-wins per entity — the replay is
         the check there, not per-field survival. (Same-entity
         races are counted in stats; intent recording, roadmap
         item 2, is what removes the revert those races can cause.)
       - Op accounting: every issued op instance ends accepted,
         rejected with a documented reason, or superseded by a 409
         (re-derived on retry). No 400s, no unknown outcomes.
   (c) OLD-MODEL DEMONSTRATION — the same run, and the deterministic
       DM-damage-vs-roll mini-scenario, against the OLD whole-
       character upsert model (model: 'old') must FAIL with the
       damage lost (expected HP 37, actual HP 44). The mini-scenario
       is asserted in the suite case itself: the old model must lose
       the damage, or the demonstration is broken.

   THE SEAM (roadmap item 2 — record intent at the action):
   produceOps() is the ONE place that turns a browser's pending local
   changes into ops. Today it diffs adopted -> local (the real
   diffParty / diffCombat / diffMap). When intent recording lands,
   produceOps() will instead drain the browser's recorded intents
   (browser.intents[store]) and return them as ops directly — the
   flush / retry / poll machinery and every assertion below stay
   exactly as they are, because they only ever see ops, never how
   the ops were produced. The intent ledger (browser.intents) is
   already kept for the assertions, so the switch is a small,
   localised change to produceOps().

   Determinism: a seeded RNG (mulberry32) drives every choice —
   which browser acts, which store, which intent, every parameter,
   every delay. The seed is printed in the summary and on failure,
   and re-running with the same seed reproduces the run. Default
   seed 20261130 (deterministic suite runs); --seed N overrides.

   Usage:
     node tests/independent/convergence.js [--seed N] [--steps N]
       [--browsers N] [--model current|old] [--target staging|local]
       [--demo] [--verbose]
     --demo runs only the deterministic DM-damage-vs-roll
     mini-scenario, in both models (new must pass, old must lose
     the damage).
   Exit code 0 on pass, 1 on fail. No browser dependency. */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const harness = require('./harness.js');

const LOCAL_DIR = path.resolve(__dirname, '..', '..');
const DEFAULT_SEED = 20261130;
const STORES = ['party', 'combat', 'map'];

/* ---- Seeded RNG (mulberry32) ---- */
function mulberry32(seed) {
  var a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function rngInt(rng, lo, hi) { return lo + Math.floor(rng() * (hi - lo + 1)); }
function rngPick(rng, arr) { return arr[Math.floor(rng() * arr.length)]; }
function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* ---- Load the REAL sync-diff functions ---- */
/* From the live-loaded sheet scripts (suite mode — tests the deployed
   code, like every other case) or from the local tree (standalone
   --target local). sync-diff.js is pure functions with no DOM or
   module dependencies, so it evaluates cleanly in a bare vm context. */
function loadSyncDiff(code) {
  var src = null;
  if (code) {
    var found = (code.scripts || []).find(function (s) { return s.name === 'js/sync-diff.js'; });
    if (!found) throw new Error('js/sync-diff.js not found in loaded sheet scripts');
    src = found.code;
  } else {
    src = fs.readFileSync(path.join(LOCAL_DIR, 'js', 'sync-diff.js'), 'utf8');
  }
  var ctx = { console: console };
  vm.createContext(ctx);
  vm.runInContext(src +
    '\n;globalThis.__syncDiff = { diffParty: diffParty, mergeParty: mergeParty, ' +
    'diffCombat: diffCombat, mergeCombat: mergeCombat, diffMap: diffMap, mergeMap: mergeMap, ' +
    'partyApplyHpDelta: partyApplyHpDelta, partyHpOf: partyHpOf, partyHpOp: partyHpOp, ' +
    'partyCharFieldDiff: partyCharFieldDiff, ' +
    'combatEntryKey: combatEntryKey, mapTokenKey: mapTokenKey, ' +
    'PARTY_UPDATE_FIELDS: PARTY_UPDATE_FIELDS };', ctx);
  return ctx.__syncDiff;
}

/* ---- Canonical forms for convergence comparison ---- */
/* Server metadata (serverRev/writeId/updatedAt/rev/blobConfigured)
   is excluded: it is bookkeeping, not state. Party characters compare
   as ordered arrays (server order is the shared order); combat
   entries and map tokens compare through the same key functions the
   diff uses, so fields the server strips never count as divergence. */
function canonParty(doc) {
  return {
    characters: (doc.characters || []).map(function (c) { return clone(c); }),
    deletedCharacters: ((doc.deletedCharacters || []).slice()).sort(),
    ruleset: doc.ruleset || '5e2014',
  };
}
function canonCombat(doc, F) {
  return {
    active: !!doc.active, started: !!doc.started,
    round: doc.round || 1, current: doc.current || 0,
    fightMode: !!doc.fightMode,
    entries: (doc.entries || []).map(function (e) { return F.combatEntryKey(e); }),
    deletedEntries: ((doc.deletedEntries || []).slice()).sort(),
  };
}
function canonMap(doc, F) {
  return {
    name: doc.name || '',
    grid: clone((doc.map && doc.map.grid) || {}),
    image: clone((doc.map && doc.map.image) || null),
    tokens: (doc.tokens || []).map(function (t) { return F.mapTokenKey(t); }),
    deletedTokens: ((doc.deletedTokens || []).slice()).sort(),
    dm: clone(doc.dm || { visitorId: null, claimedAt: null }),
    fog: clone(doc.fog || {}), combat: clone(doc.combat || {}),
    templates: clone(doc.templates || []), pings: clone(doc.pings || []),
    ruler: clone(doc.ruler || null),
  };
}
function canonDoc(store, doc, F) {
  if (store === 'party') return canonParty(doc);
  if (store === 'combat') return canonCombat(doc, F);
  return canonMap(doc, F);
}
/* Canonical form of a browser's LOCAL doc. Tombstone lists
   (deletedCharacters / deletedEntries / deletedTokens) are server
   knowledge, not local edits: the local doc keeps a stale copy from
   init (mergeParty returns only the character list), so the local
   comparison takes them from the browser's adopted doc. The local
   EDITS — characters, entries, tokens, scalars — are what is
   compared. */
function localCanonDoc(store, b, F) {
  var doc = clone(b.local[store]);
  if (store === 'party') doc.deletedCharacters = clone(b.adopted.party.deletedCharacters || []);
  else if (store === 'combat') doc.deletedEntries = clone(b.adopted.combat.deletedEntries || []);
  else doc.deletedTokens = clone(b.adopted.map.deletedTokens || []);
  return canonDoc(store, doc, F);
}

/* ---- Initial state (seeded into the fake cloud before the run) ---- */
/* Minimal but shape-faithful characters: every PARTY_UPDATE_FIELDS
   field is present, so diffs compare defined values. Two characters
   (a Fighter at full HP and a Warlock at 32/38 with 5 temp) give the
   fuzz damage, healing, temp-absorption and log paths to work on.
   The map starts with one token per character in the starting
   squares; combat starts inactive with no entries. */
function makeChar(id, name, opts) {
  opts = opts || {};
  var hp = opts.hp || { current: 44, max: 44, temp: 0 };
  return {
    id: id, name: name, level: opts.level || 10,
    race: opts.race || 'Human', className: opts.className || 'Fighter',
    background: '', alignment: '', player: '', xp: 0, speed: 30,
    ac: opts.ac || 16,
    abilities: { str: 16, dex: 14, con: 15, int: 10, wis: 12, cha: 8 },
    saveProf: { str: true, con: true }, skills: {},
    initMisc: 0, hitDice: { type: 'd10', total: 10, used: 0 },
    deathSaves: { succ: 0, fail: 0 }, conditions: [],
    inspiration: false, attacks: [], spells: [],
    spellSlots: { 1: { total: 4, used: 0 }, 2: { total: 3, used: 0 }, 3: { total: 2, used: 0 } },
    spellcastingAbility: '', inventory: [],
    coins: { cp: 0, sp: 0, gp: 0, pp: 0 },
    features: '', proficiencies: '', notes: '', story: {},
    limitedFeatures: [], autoFeatures: {}, appliedRaceASI: {},
    autoAC: false, hp: clone(hp), diceLog: [],
  };
}
function initialParty() {
  return {
    serverRev: 0, writeId: null, ruleset: '5e2014',
    characters: [
      makeChar('ch-fighter', 'Fuzz Fighter', { hp: { current: 44, max: 44, temp: 0 }, ac: 16 }),
      makeChar('ch-warlock', 'Fuzz Warlock', { race: 'Tiefling', className: 'Warlock', hp: { current: 32, max: 38, temp: 5 }, ac: 12 }),
    ],
    deletedCharacters: [],
  };
}
function initialCombat() {
  return {
    serverRev: 0, writeId: null,
    active: false, started: false, round: 1, current: 0,
    entries: [], deletedEntries: [],
  };
}
function initialMap() {
  return {
    serverRev: 0, writeId: null,
    name: 'Fuzz Map',
    map: {
      version: 1, name: 'Fuzz Map',
      grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true },
      image: null,
    },
    tokens: [
      { id: 'tok-fighter', kind: 'character', charId: 'ch-fighter', foeId: null, name: 'Fuzz Fighter', x: 2, y: 2, size: 1, color: '#2e7d32', initials: 'FF', ownerVisitorId: null, movedBy: null, visible: true },
      { id: 'tok-warlock', kind: 'character', charId: 'ch-warlock', foeId: null, name: 'Fuzz Warlock', x: 4, y: 2, size: 1, color: '#7b1fa2', initials: 'FW', ownerVisitorId: null, movedBy: null, visible: true },
    ],
    deletedTokens: [],
    dm: { visitorId: null, claimedAt: null },
    fog: {}, combat: {}, templates: [], pings: [], ruler: null,
  };
}

/* ---- Intent application: edits mutate ONLY the browser's local ---- */
/* Every edit records an intent in the browser's ledger (used by the
   assertions) and returns true when it actually changed local state.
   Zero-effect edits (heal at full HP, damage a 0 HP character) are
   skipped without recording: under today's diff mechanism they are
   invisible to the server, so counting them as "lost" would be
   wrong. (A heal at full HP producing no op is a documented
   follow-up for roadmap item 2, not a fuzzer failure.) */
function recordIntent(b, store, intent) {
  intent.seq = b.run.editSeq++;
  intent.browser = b.id;
  intent.acceptSeq = null; // filled when a successful flush covers it
  b.intents[store].push(intent);
  return intent;
}
function hpTotal(hp) { return (hp.current || 0) + (hp.temp || 0); }
/* Deterministic display time for log entries (the sheet uses a
   locale time string; the server stores it verbatim). */
function logTime(b) {
  var n = b.run.clock = (b.run.clock || 0) + 1;
  var hh = 12 + Math.floor(n / 60) % 12;
  var mm = n % 60;
  return hh + ':' + (mm < 10 ? '0' : '') + mm;
}
function applyDamageLocal(hp, amount) {
  var remaining = amount;
  var absorbed = Math.min(hp.temp || 0, remaining);
  hp.temp = (hp.temp || 0) - absorbed; remaining -= absorbed;
  hp.current = Math.max(0, (hp.current || 0) - remaining);
}
function applyHealLocal(hp, amount) {
  hp.current = Math.min(hp.max || 0, (hp.current || 0) + amount);
}
function findChar(b, charId) {
  return (b.local.party.characters || []).find(function (c) { return c.id === charId; });
}
function findEntry(b, entryId) {
  return (b.local.combat.entries || []).find(function (e) { return e.id === entryId; });
}
function findToken(b, tokenId) {
  return (b.local.map.tokens || []).find(function (t) { return t.id === tokenId; });
}

/* Party intents. Damage/heal follow the sheet's dmPartyHp rules
   (temp absorbs first, floor 0, heal caps at max and clears death
   saves); a drop to 0 from above 0 logs a drop entry locally, the
   same way the sheet does, so the server must not add its own. */
function editParty(b, rng) {
  var chars = b.local.party.characters || [];
  var r = rng();
  if (r < 0.30 && chars.length) { // damage
    var c = rngPick(rng, chars);
    var amount = rngInt(rng, 1, 10);
    var before = hpTotal(c.hp), oldCurrent = c.hp.current;
    applyDamageLocal(c.hp, amount);
    var delta = hpTotal(c.hp) - before;
    if (delta === 0) return false;
    var dropUid = null;
    if (oldCurrent > 0 && c.hp.current === 0) {
      dropUid = 'u-fuzz-' + (b.run.uidSeq++);
      /* Real entry shape (js/dice.js logRoll / js/combat.js): total is
         a NUMBER (0 for a drop), detail 'Unconscious — death saves
         begin', kind '' — the server normalises and stores exactly
         this shape, so local and server agree after the flush. */
      c.diceLog.unshift({ uid: dropUid, t: logTime(b), label: c.name + ' drops to 0 HP', total: 0, detail: 'Unconscious — death saves begin', kind: '' });
      recordIntent(b, 'party', { kind: 'log', charId: c.id, uid: dropUid });
    }
    recordIntent(b, 'party', { kind: 'hp', charId: c.id, delta: delta, dropUid: dropUid });
    return true;
  }
  if (r < 0.45 && chars.length) { // heal
    var c2 = rngPick(rng, chars);
    var amount2 = rngInt(rng, 1, 8);
    var before2 = hpTotal(c2.hp);
    applyHealLocal(c2.hp, amount2);
    if (c2.hp.current > 0) c2.deathSaves = { succ: 0, fail: 0 };
    var delta2 = hpTotal(c2.hp) - before2;
    if (delta2 === 0) return false;
    recordIntent(b, 'party', { kind: 'hp', charId: c2.id, delta: delta2, dropUid: null });
    return true;
  }
  if (r < 0.70 && chars.length) { // roll (append to the character dice log)
    var c3 = rngPick(rng, chars);
    var uid = 'u-fuzz-' + (b.run.uidSeq++);
    var labels = ['Strength check', 'Dexterity check', 'Arcana check', 'Longsword attack', 'Perception check'];
    c3.diceLog.unshift({ uid: uid, t: logTime(b), label: rngPick(rng, labels), total: rngInt(rng, 1, 20) + rngInt(rng, 0, 7), detail: 'd20', kind: rngPick(rng, ['', '', '', 'crit', 'fumble']) });
    recordIntent(b, 'party', { kind: 'log', charId: c3.id, uid: uid });
    return true;
  }
  if (r < 0.85 && chars.length) { // whitelisted field set (last-write-wins)
    var c4 = rngPick(rng, chars);
    var field = rngPick(rng, ['conditions', 'xp', 'inspiration', 'spellSlots', 'notes', 'ac']);
    var value;
    if (field === 'conditions') value = rngPick(rng, [[], ['Poisoned'], ['Prone'], ['Stunned'], ['Poisoned', 'Prone']]);
    else if (field === 'xp') value = (c4.xp || 0) + rngInt(rng, 10, 100);
    else if (field === 'inspiration') value = !c4.inspiration;
    else if (field === 'spellSlots') {
      value = clone(c4.spellSlots || {});
      var lvl = String(rngPick(rng, [1, 2, 3]));
      value[lvl] = value[lvl] || { total: 2, used: 0 };
      value[lvl].used = Math.min(value[lvl].total, (value[lvl].used || 0) + 1);
    }
    else if (field === 'notes') value = rngPick(rng, ['Met the duke', 'Owes the innkeeper', 'Found a map', '']);
    else value = rngInt(rng, 10, 18);
    c4[field] = clone(value);
    recordIntent(b, 'party', { kind: 'field', charId: c4.id, field: field, value: clone(value) });
    return true;
  }
  if (r < 0.90 && chars.length) { // whole-HP set: long rest or max change
    var c5 = rngPick(rng, chars);
    var hp;
    if (rng() < 0.5) hp = { current: c5.hp.max, max: c5.hp.max, temp: 0 };
    else {
      var newMax = c5.hp.max + rngInt(rng, 2, 6);
      hp = { current: Math.min(newMax, c5.hp.current), max: newMax, temp: c5.hp.temp || 0 };
    }
    if (same(hp, c5.hp)) return false;
    var delta5 = hpTotal(hp) - hpTotal(c5.hp);
    c5.hp = clone(hp);
    recordIntent(b, 'party', { kind: 'hpSet', charId: c5.id, hp: clone(hp), delta: delta5 });
    return true;
  }
  if (r < 0.95) { // add a character
    var id = 'ch-fuzz-' + (b.run.uidSeq++);
    var names = ['Fuzz Rogue', 'Fuzz Cleric', 'Fuzz Bard', 'Fuzz Paladin'];
    var ch = makeChar(id, rngPick(rng, names), {
      race: rngPick(rng, ['Elf', 'Dwarf', 'Halfling', 'Human']),
      className: rngPick(rng, ['Rogue', 'Cleric', 'Bard', 'Paladin']),
      hp: { current: 30, max: 30, temp: 0 }, ac: rngInt(rng, 12, 17),
    });
    b.local.party.characters.push(clone(ch));
    recordIntent(b, 'party', { kind: 'add', charId: id, character: clone(ch) });
    return true;
  }
  if (r < 0.98 && chars.length > 1) { // delete a character (keeps at least one)
    var victim = rngPick(rng, chars);
    b.local.party.characters = b.local.party.characters.filter(function (c) { return c.id !== victim.id; });
    recordIntent(b, 'party', { kind: 'delete', charId: victim.id });
    return true;
  }
  // ruleset (last-write-wins scalar)
  var rs = rngPick(rng, ['5e2014', '5e2024', 'essentials']);
  if (rs === b.local.party.ruleset) return false;
  b.local.party.ruleset = rs;
  recordIntent(b, 'party', { kind: 'ruleset', value: rs });
  return true;
}

/* Combat intents. */
function editCombat(b, rng) {
  var entries = b.local.combat.entries || [];
  var r = rng();
  if (r < 0.25) { // scalar (last-write-wins by flush order)
    var key = rngPick(rng, ['active', 'started', 'fightMode', 'round', 'current']);
    var value;
    if (key === 'round') value = rngInt(rng, 1, 5);
    else if (key === 'current') value = entries.length ? rngInt(rng, 0, entries.length - 1) : 0;
    else value = !(key === 'fightMode' ? b.fightMode : b.local.combat[key]);
    if (key === 'fightMode') { if (value === b.fightMode) return false; b.fightMode = value; b.local.combat.fightMode = value; }
    else { if (value === b.local.combat[key]) return false; b.local.combat[key] = value; }
    recordIntent(b, 'combat', { kind: 'scalar', key: key, value: value });
    return true;
  }
  if (r < 0.50) { // add an entry (character or foe)
    var id = 'ent-fuzz-' + (b.run.uidSeq++);
    var entry;
    var chars = b.local.party.characters || [];
    if (chars.length && rng() < 0.6) {
      var ch = rngPick(rng, chars);
      entry = { id: id, charId: ch.id, name: ch.name, initiative: rngInt(rng, 1, 20), roll: 0, dexMod: 2, initBonus: 0, manual: false, ac: ch.ac || 14 };
    } else {
      entry = { id: id, charId: null, name: rngPick(rng, ['Goblin', 'Orc', 'Skeleton', 'Wolf']), initiative: rngInt(rng, 1, 20), roll: 0, dexMod: 1, initBonus: 0, manual: true, ac: rngInt(rng, 11, 15), hp: { current: rngInt(rng, 5, 20), max: 20 } };
    }
    b.local.combat.entries.push(clone(entry));
    recordIntent(b, 'combat', { kind: 'addEntry', id: id, entry: clone(entry) });
    return true;
  }
  if (r < 0.80 && entries.length) { // update an entry's fields
    var e = rngPick(rng, entries);
    var fields = {};
    var f = rngPick(rng, ['initiative', 'roll', 'hp']);
    if (f === 'initiative') fields.initiative = rngInt(rng, 1, 20);
    else if (f === 'roll') fields.roll = rngInt(rng, 1, 20);
    else fields.hp = e.hp ? { current: Math.max(0, (e.hp.current || 0) - rngInt(rng, 1, 5)), max: e.hp.max } : { current: rngInt(rng, 5, 20), max: 20 };
    Object.assign(e, clone(fields));
    recordIntent(b, 'combat', { kind: 'updateEntry', id: e.id, fields: clone(fields) });
    return true;
  }
  if (entries.length) { // remove an entry
    var victim2 = rngPick(rng, entries);
    b.local.combat.entries = b.local.combat.entries.filter(function (x) { return x.id !== victim2.id; });
    recordIntent(b, 'combat', { kind: 'removeEntry', id: victim2.id });
    return true;
  }
  return false;
}

/* Map intents. Claims use the browser's own visitorId; a competing
   claim is rejected 'claimed' by the server (first-claim-wins) and
   the loser reverts locally — that is the documented rule, not a
   loss, and the replay is the check for it. */
function editMap(b, rng) {
  var tokens = b.local.map.tokens || [];
  var r = rng();
  if (r < 0.35 && tokens.length) { // move a token
    var t = rngPick(rng, tokens);
    var x = rngInt(rng, 0, 20), y = rngInt(rng, 0, 20);
    if (x === t.x && y === t.y) return false;
    t.x = x; t.y = y;
    recordIntent(b, 'map', { kind: 'move', tokenId: t.id, x: x, y: y });
    return true;
  }
  if (r < 0.50 && tokens.length) { // claim a token I do not own locally
    var free = tokens.filter(function (x) { return x.ownerVisitorId !== b.visitorId; });
    if (!free.length) return false;
    var t2 = rngPick(rng, free);
    t2.ownerVisitorId = b.visitorId;
    recordIntent(b, 'map', { kind: 'claim', tokenId: t2.id, owner: b.visitorId });
    return true;
  }
  if (r < 0.60 && tokens.length) { // release a token I own locally
    var mine = tokens.filter(function (x) { return x.ownerVisitorId === b.visitorId; });
    if (!mine.length) return false;
    var t3 = rngPick(rng, mine);
    t3.ownerVisitorId = null;
    recordIntent(b, 'map', { kind: 'release', tokenId: t3.id });
    return true;
  }
  if (r < 0.63 && tokens.length) { // deliberate takeover (force claim)
    var t4 = rngPick(rng, tokens);
    if (t4.ownerVisitorId === b.visitorId) return false;
    t4.ownerVisitorId = b.visitorId;
    b.forceClaims[t4.id] = true;
    recordIntent(b, 'map', { kind: 'forceClaim', tokenId: t4.id, owner: b.visitorId });
    return true;
  }
  if (r < 0.68) { // grid
    var grid = { sizePx: rngPick(rng, [40, 50]), offsetX: rngPick(rng, [0, 40]), offsetY: rngPick(rng, [0, 40]), feetPerSquare: 5, visible: true };
    if (same(grid, b.local.map.map.grid)) return false;
    b.local.map.map.grid = clone(grid);
    recordIntent(b, 'map', { kind: 'grid', grid: clone(grid) });
    return true;
  }
  if (r < 0.73) { // name
    var name = rngPick(rng, ['Fuzz Map', 'The Cavern', 'Tavern Brawl', 'Forest Road']);
    if (name === b.local.map.name || name === b.local.map.map.name) return false;
    b.local.map.name = name; b.local.map.map.name = name;
    recordIntent(b, 'map', { kind: 'name', name: name });
    return true;
  }
  if (r < 0.78) { // DM
    var dm = rng() < 0.5 ? { visitorId: b.visitorId, claimedAt: b.run.uidSeq } : { visitorId: null, claimedAt: null };
    if (same(dm, b.local.map.dm)) return false;
    b.local.map.dm = clone(dm);
    recordIntent(b, 'map', { kind: 'dm', dm: clone(dm) });
    return true;
  }
  if (r < 0.81) { // image
    var image = rng() < 0.5 ? { type: 'url', url: 'https://example.com/map-' + rngInt(rng, 1, 3) + '.png', width: 800, height: 600 } : null;
    if (same(image, b.local.map.map.image)) return false;
    b.local.map.map.image = clone(image);
    recordIntent(b, 'map', { kind: 'image', image: clone(image) });
    return true;
  }
  if (r < 0.91) { // add a foe token
    var id = 'tok-fuzz-' + (b.run.uidSeq++);
    var tok = { id: id, kind: 'foe', charId: null, foeId: id, name: rngPick(rng, ['Goblin', 'Orc', 'Wolf']), x: rngInt(rng, 0, 20), y: rngInt(rng, 0, 20), size: 1, color: '#b71c1c', initials: 'F', ownerVisitorId: null, movedBy: null, visible: true };
    b.local.map.tokens.push(clone(tok));
    recordIntent(b, 'map', { kind: 'addToken', tokenId: id, token: clone(tok) });
    return true;
  }
  if (r < 0.96 && tokens.length > 1) { // delete a token (keeps at least one)
    var victim3 = rngPick(rng, tokens);
    b.local.map.tokens = b.local.map.tokens.filter(function (x) { return x.id !== victim3.id; });
    recordIntent(b, 'map', { kind: 'deleteToken', tokenId: victim3.id });
    return true;
  }
  if (tokens.length) { // update a token's fields
    var t5 = rngPick(rng, tokens);
    var fields = rng() < 0.5 ? { size: rngInt(rng, 1, 4) } : { color: rngPick(rng, ['#b71c1c', '#2e7d32', '#1565c0', '#6a1b9a']) };
    if (same(fields, { size: t5.size }) && fields.size !== undefined) return false;
    Object.assign(t5, clone(fields));
    recordIntent(b, 'map', { kind: 'updateToken', tokenId: t5.id, fields: clone(fields) });
    return true;
  }
  return false;
}
function editBrowser(b, rng) {
  var store = rngPick(rng, ['party', 'party', 'party', 'combat', 'combat', 'map', 'map']);
  if (store === 'party') return editParty(b, rng);
  if (store === 'combat') return editCombat(b, rng);
  return editMap(b, rng);
}

/* ---- OLD MODEL (pre-30-Nov-2026 whole-character party sync) ---- */
/* Simulation of the pre-field-level protocol, for the regression
   demonstration ONLY. It is not the system under test: the client
   diffs a whole character (upsertCharacter) whenever anything about
   it changed, and the merge keeps the whole local copy for any
   touched character — so a stale browser's retry silently overwrites
   another browser's accepted edit. Combat and map were already
   op-based in the old build, so only the party diff/merge are
   swapped. Local deletes are preserved (the demonstration is about
   the upsert overwrite, not delete resurrection). */
function oldDiffParty(adopted, localChars, localRuleset) {
  var ops = [], removals = [];
  var aById = {}, lById = {};
  (adopted.characters || []).forEach(function (c) { aById[c.id] = c; });
  (localChars || []).forEach(function (c) { lById[c.id] = c; });
  var deleted = adopted.deletedCharacters || [];
  (adopted.characters || []).forEach(function (c) {
    if (!lById[c.id] && deleted.indexOf(c.id) === -1) ops.push({ op: 'deleteCharacter', id: c.id });
  });
  (localChars || []).forEach(function (c) {
    if (deleted.indexOf(c.id) !== -1) { removals.push(c.id); return; }
    if (!aById[c.id] || !same(aById[c.id], c)) ops.push({ op: 'upsertCharacter', character: clone(c) });
  });
  if ((adopted.ruleset || '5e2014') !== localRuleset) ops.push({ op: 'setRuleset', ruleset: localRuleset });
  return { ops: ops, removals: removals };
}
function oldMergeParty(adopted, server, localChars) {
  var out = [];
  var lById = {}, aById = {};
  (localChars || []).forEach(function (c) { lById[c.id] = c; });
  (adopted.characters || []).forEach(function (c) { aById[c.id] = c; });
  var deleted = server.deletedCharacters || [];
  (server.characters || []).forEach(function (sc) {
    if (deleted.indexOf(sc.id) !== -1) return; // tombstoned: drop
    if (aById[sc.id] && !lById[sc.id]) return; // I deleted it locally: keep it deleted
    // Touched locally: keep my WHOLE local copy (the old bug).
    // Untouched: take the server's.
    if (lById[sc.id] && aById[sc.id] && !same(aById[sc.id], lById[sc.id])) out.push(clone(lById[sc.id]));
    else out.push(clone(sc));
  });
  (localChars || []).forEach(function (lc) {
    if (!aById[lc.id] && !(server.characters || []).some(function (s) { return s.id === lc.id; })) out.push(clone(lc));
  });
  return out;
}

/* ---- Op bookkeeping ---- */
function opEntityId(op) {
  if (op.id) return op.id;
  if (op.charId) return op.charId;
  if (op.tokenId) return op.tokenId;
  if (op.entryId) return op.entryId;
  if (op.character && op.character.id) return op.character.id;
  if (op.token && op.token.id) return op.token.id;
  if (op.entry && op.entry.id) return op.entry.id;
  return undefined;
}
function stripResponse(doc) {
  var d = clone(doc);
  delete d.ok; delete d.applied; delete d.rejected; delete d.error;
  return d;
}
/* Match a 200's applied (op names, in order) and rejected
   ([{op, reason, id}], in order) against the sent ops, in order.
   The server processes ops sequentially, so every sent op is either
   applied or rejected; the two lists together must account for all
   of them. Returns {accepted, rejected} or {error}. */
function matchOps(sent, j) {
  var applied = (j.applied || []).slice();
  var rejected = (j.rejected || []).slice();
  var accepted = [], rej = [];
  var ai = 0, ri = 0;
  for (var i = 0; i < sent.length; i++) {
    var op = sent[i];
    if (ri < rejected.length && rejected[ri].op === op.op &&
        (rejected[ri].id === undefined || rejected[ri].id === opEntityId(op))) {
      rej.push({ op: op, reason: rejected[ri].reason }); ri++;
    } else if (ai < applied.length && applied[ai] === op.op) {
      accepted.push(op); ai++;
    } else if (ri < rejected.length && rejected[ri].op === op.op) {
      rej.push({ op: op, reason: rejected[ri].reason }); ri++;
    } else {
      return { error: 'op accounting: sent op ' + op.op + ' (index ' + i + ') matches neither applied nor rejected; applied=' + JSON.stringify(j.applied) + ' rejected=' + JSON.stringify(j.rejected) };
    }
  }
  if (ai !== applied.length || ri !== rejected.length) {
    return { error: 'op accounting: applied/rejected do not balance sent ops (applied ' + ai + '/' + applied.length + ', rejected ' + ri + '/' + rejected.length + ')' };
  }
  return { accepted: accepted, rejected: rej };
}
/* Revert local state for rejected ops, the way the real client
   does (SYNC_PROTOCOL.md §2/§3): a rejected op's effect must not be
   re-sent forever. A 'bad_op' is a fuzzer or product bug — fail. */
function handleRejections(b, store, outcome, run) {
  outcome.rejected.forEach(function (r) {
    var op = r.op, reason = r.reason;
    run.stats.rejections[reason] = (run.stats.rejections[reason] || 0) + 1;
    if (reason === 'bad_op') {
      run.failures.push({ type: 'bad-op', store: store, browser: b.id, op: op });
      return;
    }
    if (store === 'party') {
      if (reason === 'not-found') {
        var cid = opEntityId(op);
        b.local.party.characters = b.local.party.characters.filter(function (c) { return c.id !== cid; });
        run.stats.droppedByDelete = (run.stats.droppedByDelete || 0) + 1;
      } else if (reason === 'tombstoned') {
        var cid2 = opEntityId(op);
        b.local.party.characters = b.local.party.characters.filter(function (c) { return c.id !== cid2; });
      }
      // 'duplicate' (appendRoll) is self-healing: the entry is in
      // the adopted doc now, so the diff will not re-send it.
    } else if (store === 'combat') {
      if (reason === 'not-found' || reason === 'tombstoned') {
        var eid = opEntityId(op);
        b.local.combat.entries = b.local.combat.entries.filter(function (e) { return e.id !== eid; });
      }
    } else {
      if (reason === 'claimed' || reason === 'not-owner') {
        run.stats.claimContests = (run.stats.claimContests || 0) + 1;
        var tok = findToken(b, op.tokenId);
        var adoptedTok = (b.adopted.map.tokens || []).find(function (t) { return t.id === op.tokenId; });
        if (tok && adoptedTok) tok.ownerVisitorId = adoptedTok.ownerVisitorId;
      } else if (reason === 'not-found' || reason === 'tombstoned') {
        var tid = opEntityId(op);
        b.local.map.tokens = b.local.map.tokens.filter(function (t) { return t.id !== tid; });
      }
    }
  });
}
function applyRemovalsToLocal(b, store, removals) {
  if (!removals || !removals.length) return;
  if (store === 'party') b.local.party.characters = b.local.party.characters.filter(function (c) { return removals.indexOf(c.id) === -1; });
  else if (store === 'combat') b.local.combat.entries = b.local.combat.entries.filter(function (e) { return removals.indexOf(e.id) === -1; });
  else b.local.map.tokens = b.local.map.tokens.filter(function (t) { return removals.indexOf(t.id) === -1; });
}

/* ---- Per-flush HP check (the check that catches the original bug) ---- */
/* For every successful flush, for every character, the HP effect of
   the ACCEPTED ops must match the intents that flush covered — where
   "match" depends on the kind of change (partyHpOp, adopted -> local
   at diff time):
   - a DELTA (damage/heal): the op must carry the rebased delta —
     partyApplyHpDelta(server HP, my net intent delta) — never my
     stale absolute HP. A stale whole-character upsert carrying an
     old HP fails this, which is exactly how the original
     DM-damage-vs-roll bug is caught.
   - a SET (max changed, temp raised, or temp dropped while current
     rose — a long rest): the set wins wholesale by design
     (SYNC_PROTOCOL.md §2a), so its implied delta is NOT the intents'
     net delta — the set overwrites the server's concurrent HP. The
     check is only that the set carries the local HP exactly, and the
     overwrite is counted (stats.setOverwrites) as the documented
     exposure intent recording could remove. The same applies when
     any covered intent is itself a set (long rest / max change).
   Rejected HP ops are skipped (the delete-wins rule dropped them). */
function runHpCheck(b, store, attempt, outcome, run) {
  if (store !== 'party') return;
  var F = b.F;
  var prevCovered = attempt.prevCovered;
  var covered = b.intents.party.slice(prevCovered, attempt.coveredCount);
  var adoptedHp = attempt.adoptedAtDiff.hp;
  var localHp = attempt.adoptedAtDiff.localHp;
  // Net intent delta per character, and whether a set intent is covered.
  var byChar = {};
  covered.forEach(function (it) {
    if (it.kind !== 'hp' && it.kind !== 'hpSet') return;
    var e = byChar[it.charId] = byChar[it.charId] || { delta: 0, hasSetIntent: false };
    e.delta += it.delta;
    if (it.kind === 'hpSet') e.hasSetIntent = true;
  });
  // Accepted HP op per character (at most one per flush per character).
  var opByChar = {};
  outcome.accepted.forEach(function (op) {
    if (op.op === 'adjustHp') opByChar[op.id] = { kind: 'delta', delta: op.delta };
    else if (op.op === 'updateCharacter' && op.fields && op.fields.hp) opByChar[op.id] = { kind: 'set', hp: clone(op.fields.hp) };
    else if (op.op === 'upsertCharacter' && op.character) opByChar[op.character.id] = { kind: 'upsert', hp: clone(op.character.hp) };
  });
  var rejectedChars = {};
  outcome.rejected.forEach(function (r) {
    if (r.op.op === 'adjustHp' || r.op.op === 'updateCharacter' || r.op.op === 'upsertCharacter') rejectedChars[opEntityId(r.op)] = true;
  });
  var charIds = {};
  Object.keys(byChar).forEach(function (id) { charIds[id] = true; });
  Object.keys(opByChar).forEach(function (id) { charIds[id] = true; });
  Object.keys(charIds).forEach(function (charId) {
    if (rejectedChars[charId]) return; // delete-wins: the intent was legitimately dropped
    var e = byChar[charId] || { delta: 0, hasSetIntent: false };
    var op = opByChar[charId];
    var S = adoptedHp[charId];
    var L = localHp[charId];
    if (!S) {
      // New character: the upsert must carry exactly the local HP.
      if (op && op.kind === 'upsert' && !same(op.hp, L)) {
        run.failures.push({ type: 'hp-check', browser: b.id, charId: charId, detail: 'new-character upsert HP does not match local HP', opHp: op.hp, localHp: L });
      }
      return;
    }
    if (!L) {
      // Character not in local at diff time (deleted locally): no HP op.
      if (op) run.failures.push({ type: 'hp-check', browser: b.id, charId: charId, detail: 'HP op for a locally-deleted character', op: op });
      return;
    }
    // The authoritative HP change kind (adopted -> local at diff time).
    var hpOp = F.partyHpOp({ hp: S }, { hp: L });
    if (!hpOp) {
      // No HP change: the flush must send no HP op.
      if (op) run.failures.push({ type: 'hp-check', browser: b.id, charId: charId, detail: 'phantom HP op with no local HP change', op: op });
      return;
    }
    if (!op) {
      run.failures.push({ type: 'hp-check', browser: b.id, charId: charId, detail: 'HP changed locally (hpOp ' + hpOp.kind + ') but the flush sent no HP op' });
      return;
    }
    var isSet = e.hasSetIntent || hpOp.kind === 'set';
    if (isSet) {
      // A whole-HP set wins wholesale: check only that the op carries
      // the local HP exactly. Count it when the set overwrote a
      // concurrent change (implied delta != rebased intent delta).
      if (op.kind === 'set' || op.kind === 'upsert') {
        if (!same(op.hp, L)) {
          run.failures.push({ type: 'hp-check', browser: b.id, charId: charId, detail: 'HP set/upsert does not match local HP', opHp: op.hp, localHp: L });
        }
      } else if (op.delta !== hpTotal(L) - hpTotal(S)) {
        run.failures.push({ type: 'hp-check', browser: b.id, charId: charId, detail: 'HP delta does not match the local HP change for a set-origin change', opDelta: op.delta, localDelta: hpTotal(L) - hpTotal(S) });
      }
      var implied = hpTotal(L) - hpTotal(S);
      var expectedSet = hpTotal(F.partyApplyHpDelta(clone(S), e.delta)) - hpTotal(S);
      if (implied !== expectedSet) run.stats.setOverwrites = (run.stats.setOverwrites || 0) + 1;
      return;
    }
    // Pure delta: the op must carry the rebased intent delta.
    var expectedDelta = hpTotal(F.partyApplyHpDelta(clone(S), e.delta)) - hpTotal(S);
    var actualDelta = op.kind === 'delta' ? op.delta : hpTotal(op.hp) - hpTotal(S);
    if (actualDelta !== expectedDelta) {
      run.failures.push({
        type: 'hp-check', browser: b.id, charId: charId,
        detail: 'HP op delta ' + actualDelta + ' does not equal the covered intents\' net delta ' + e.delta + ' (expected ' + expectedDelta + ' against adopted total ' + hpTotal(S) + ')',
        opKind: op.kind, intentDelta: e.delta, expectedDelta: expectedDelta, actualDelta: actualDelta,
      });
    }
    if ((op.kind === 'set' || op.kind === 'upsert') && !same(op.hp, L)) {
      run.failures.push({ type: 'hp-check', browser: b.id, charId: charId, detail: 'HP set/upsert does not match local HP', opHp: op.hp, localHp: L });
    }
  });
}

/* ---- produceOps — THE SEAM (roadmap item 2) ---- */
/* Today the ops are DIFF-INFERRED: the client compares its adopted
   baseline with its local state and sends only the difference
   (diffParty / diffCombat / diffMap — the real functions from
   js/sync-diff.js, or the old whole-character model in old mode).
   When intent recording lands, this function will instead drain the
   browser's recorded intents (browser.intents[store]) and return
   them as ops directly — the flush / retry / poll machinery and
   every assertion below stay exactly as they are, because they only
   ever see ops, never how the ops were produced. */
function produceOps(b, store) {
  var F = b.F;
  var adopted = b.adopted[store], local = b.local[store];
  var coveredCount = b.intents[store].length;
  var adoptedAtDiff = { hp: {}, localHp: {} };
  if (store === 'party') {
    (adopted.characters || []).forEach(function (c) { adoptedAtDiff.hp[c.id] = clone(c.hp); });
    (local.characters || []).forEach(function (c) { adoptedAtDiff.localHp[c.id] = clone(c.hp); });
  }
  var out;
  if (store === 'party') {
    out = b.model === 'old'
      ? oldDiffParty(adopted, local.characters, local.ruleset)
      : F.diffParty(adopted, local.characters, local.ruleset);
  } else if (store === 'combat') {
    out = F.diffCombat(adopted, local, b.fightMode);
  } else {
    out = F.diffMap(adopted, local, clone(b.forceClaims));
  }
  applyRemovalsToLocal(b, store, out.removals);
  return { ops: out.ops || [], adoptedAtDiff: adoptedAtDiff, coveredCount: coveredCount };
}

/* Merge HP check — verifies the merge itself against its documented
   contract (SYNC_PROTOCOL.md §2a / mergePartyChar), using the real
   partyCharFieldDiff and partyApplyHpDelta as the building blocks:
   an hp delta is rebased onto the server's HP (server HP + my
   delta), a whole-hp set wins (my local HP wholesale), untouched
   characters take the server's HP, and death saves are cleared when
   the server HP was 0 and the merged HP rises above 0 (unless I
   touched death saves myself). This is the sharpest check for the
   merge, which is where the original bug lived: the old
   whole-character merge keeps the stale local HP instead of
   rebasing, and fails this check. Current model only. */
function checkPartyMerge(b, adopted, server, localBefore, merged, run) {
  var F = b.F;
  var aById = {}, sById = {}, lById = {}, mById = {};
  (adopted.characters || []).forEach(function (c) { aById[c.id] = c; });
  (server.characters || []).forEach(function (c) { sById[c.id] = c; });
  (localBefore || []).forEach(function (c) { lById[c.id] = c; });
  (merged || []).forEach(function (c) { mById[c.id] = c; });
  var tomb = server.deletedCharacters || [];
  Object.keys(sById).forEach(function (id) {
    if (tomb.indexOf(id) !== -1) return;
    var s = sById[id], a = aById[id], l = lById[id], m = mById[id];
    if (!m) {
      // The one case where the merge may drop a live server character:
      // I deleted it locally (in the baseline, gone from local) — the
      // local delete stands, do not resurrect. Anything else is a drop.
      if (!l && a) return;
      run.failures.push({ type: 'merge-hp-check', browser: b.id, charId: id, detail: 'merge dropped a live server character' });
      return;
    }
    var expectedHp, expectedDs;
    if (!a) {
      // Not in the baseline: new from the server, or both-sides-added (keep local).
      expectedHp = l ? clone(l.hp) : clone(s.hp);
      expectedDs = l ? clone(l.deathSaves) : clone(s.deathSaves);
    } else if (!l) {
      run.failures.push({ type: 'merge-hp-check', browser: b.id, charId: id, detail: 'merge resurrected a locally-deleted character' });
      return;
    } else {
      var d = F.partyCharFieldDiff(a, l);
      if (!d.hpOp) expectedHp = clone(s.hp);
      else if (d.hpOp.kind === 'delta') expectedHp = F.partyApplyHpDelta(clone(s.hp), d.hpOp.delta);
      else expectedHp = clone(l.hp);
      if (d.hpOp && d.hpOp.kind === 'delta' && F.partyHpOf(s).current === 0 && expectedHp.current > 0 && !d.fields.deathSaves) expectedDs = { succ: 0, fail: 0 };
      else if (d.fields.deathSaves) expectedDs = clone(l.deathSaves);
      else expectedDs = clone(s.deathSaves);
    }
    if (!same(m.hp, expectedHp)) {
      run.failures.push({ type: 'merge-hp-check', browser: b.id, charId: id, detail: 'merged HP does not match the documented merge', mergedHp: m.hp, expectedHp: expectedHp });
    }
    if (!same(m.deathSaves || { succ: 0, fail: 0 }, expectedDs || { succ: 0, fail: 0 })) {
      run.failures.push({ type: 'merge-hp-check', browser: b.id, charId: id, detail: 'merged deathSaves do not match the documented merge', mergedDs: m.deathSaves, expectedDs: expectedDs });
    }
  });
  // Pending adds (in local, not in the baseline, not in the server): keep them.
  Object.keys(lById).forEach(function (id) {
    if (aById[id] || sById[id]) return;
    if (!mById[id]) run.failures.push({ type: 'merge-hp-check', browser: b.id, charId: id, detail: 'merge dropped a pending local add' });
    else if (!same(mById[id].hp, lById[id].hp)) run.failures.push({ type: 'merge-hp-check', browser: b.id, charId: id, detail: 'merge changed a pending local add\'s HP' });
  });
}

/* Adopt a new server document after a 409 or a poll: the REAL merge
   functions rebase local state onto it (party field-level, combat /
   map per-entity; old model: whole-character). */
function adoptMerge(b, store, oldAdopted, newAdopted) {
  var F = b.F;
  if (store === 'party') {
    var localBefore = clone(b.local.party.characters);
    var merged = b.model === 'old'
      ? oldMergeParty(oldAdopted, newAdopted, b.local.party.characters)
      : F.mergeParty(oldAdopted, newAdopted, b.local.party.characters);
    if (b.model === 'current') checkPartyMerge(b, oldAdopted, newAdopted, localBefore, merged, b.run);
    b.local.party.characters = merged;
    // Ruleset: adopt the server's unless this session changed it.
    if (b.local.party.ruleset === oldAdopted.ruleset) b.local.party.ruleset = newAdopted.ruleset;
  } else if (store === 'combat') {
    var m = F.mergeCombat(oldAdopted, newAdopted, b.local.combat, b.fightMode);
    b.local.combat = m.combat;
    b.fightMode = m.fightMode;
    b.local.combat.fightMode = m.fightMode;
  } else {
    b.local.map = F.mergeMap(oldAdopted, newAdopted, b.local.map);
  }
}

/* ---- Simulated browser ---- */
function makeBrowser(id, visitorId, F, fc, run, model) {
  return {
    id: id, visitorId: visitorId, F: F, fc: fc, run: run, model: model,
    adopted: { party: null, combat: null, map: null },
    local: { party: null, combat: null, map: null },
    fightMode: false,
    intents: { party: [], combat: [], map: [] },
    coveredUpTo: { party: 0, combat: 0, map: 0 },
    forceClaims: {},
    inFlight: { party: null, combat: null, map: null },
  };
}
async function initBrowser(b) {
  for (var i = 0; i < STORES.length; i++) {
    var store = STORES[i];
    var res = await b.fc.fetch('/api/' + store);
    var doc = stripResponse(await res.json());
    b.adopted[store] = clone(doc);
    b.local[store] = clone(doc);
    if (store === 'combat') b.fightMode = !!doc.fightMode;
  }
}
/* Flush one store: diff -> POST -> on 200 adopt + handle rejections
   + HP check, then chained flush if edits landed during flight;
   on 409 adopt + merge + retry (bounded at 3 conflicts). One flush
   at a time per store per browser, like the real client's inFlight
   guard. Returns a promise resolving to {status}. */
function flushBrowser(b, store) {
  if (b.inFlight[store]) return b.inFlight[store];
  var run = b.run, F = b.F, fc = b.fc;
  var p = (async function () {
    var conflicts = 0;
    for (var iter = 1; iter <= 10; iter++) {
      var produced = produceOps(b, store);
      if (!produced.ops.length) return { status: 'clean' };
      var prevCovered = b.coveredUpTo[store];
      var attempt = { ops: produced.ops, adoptedAtDiff: produced.adoptedAtDiff, coveredCount: produced.coveredCount, prevCovered: prevCovered };
      var res, j;
      try {
        res = await fc.fetch('/api/' + store, { method: 'POST', body: JSON.stringify({ baseRev: b.adopted[store].serverRev, ops: produced.ops }) });
        j = await res.json();
      } catch (e) {
        return { status: 'error', error: String((e && e.message) || e) };
      }
      if (res.status === 200) {
        var outcome = matchOps(produced.ops, j);
        if (outcome.error) {
          run.failures.push({ type: 'op-accounting', store: store, browser: b.id, error: outcome.error });
          return { status: 'error', error: outcome.error };
        }
        run.acceptSeq++;
        run.flushLog.push({ store: store, browser: b.id, acceptSeq: run.acceptSeq, accepted: outcome.accepted, coveredIntents: b.intents[store].slice(prevCovered, produced.coveredCount) });
        handleRejections(b, store, outcome, run);
        runHpCheck(b, store, attempt, outcome, run);
        b.adopted[store] = stripResponse(clone(j));
        if (store === 'combat') b.fightMode = !!b.adopted[store].fightMode;
        if (store === 'map') b.forceClaims = {};
        b.coveredUpTo[store] = produced.coveredCount;
        run.stats.flushes++;
        continue; // chained flush: pick up edits made during flight
      }
      if (res.status === 409) {
        conflicts++;
        run.stats.conflicts409++;
        if (conflicts > 3) return { status: 'conflict' };
        var oldAdopted = b.adopted[store];
        b.adopted[store] = stripResponse(clone(j));
        if (store === 'combat') b.fightMode = !!b.adopted[store].fightMode;
        adoptMerge(b, store, oldAdopted, b.adopted[store]);
        continue;
      }
      return { status: 'error', statusCode: res.status };
    }
    return { status: 'stuck' };
  })();
  b.inFlight[store] = p;
  var clear = function () { if (b.inFlight[store] === p) b.inFlight[store] = null; };
  p.then(clear, clear);
  return p;
}
/* Poll: one GET /api/versions, then GET each store whose
   {rev, writeId} moved, and merge it in. */
async function pollBrowser(b) {
  var res = await b.fc.fetch('/api/versions');
  var v = await res.json();
  for (var i = 0; i < STORES.length; i++) {
    var store = STORES[i];
    var vv = v[store];
    if (!vv) continue;
    var ad = b.adopted[store];
    if (ad && vv.rev === ad.serverRev && vv.writeId === ad.writeId) continue;
    var res2 = await b.fc.fetch('/api/' + store);
    var doc = stripResponse(await res2.json());
    var oldAdopted = b.adopted[store];
    b.adopted[store] = clone(doc);
    if (store === 'combat') b.fightMode = !!doc.fightMode;
    adoptMerge(b, store, oldAdopted, b.adopted[store]);
    b.run.stats.polls++;
  }
}
/* Settle: poll + flush every browser until quiescent (no pending
   ops anywhere and every adopted doc equals the server doc) or the
   round cap is hit. */
async function settle(browsers, fc, F, run) {
  for (var round = 1; round <= 30; round++) {
    for (var i = 0; i < browsers.length; i++) {
      await pollBrowser(browsers[i]);
      for (var s = 0; s < STORES.length; s++) await flushBrowser(browsers[i], STORES[s]);
    }
    var quiet = true;
    for (var j = 0; j < browsers.length; j++) {
      var b = browsers[j];
      for (var k = 0; k < STORES.length; k++) {
        var store = STORES[k];
        var serverDoc = fc.store[store];
        if (!same(canonDoc(store, b.adopted[store], F), canonDoc(store, serverDoc, F))) quiet = false;
        if (!same(localCanonDoc(store, b, F), canonDoc(store, serverDoc, F))) quiet = false;
        if (produceOps(b, store).ops.length) quiet = false;
      }
    }
    if (quiet) return { settled: true, rounds: round };
  }
  return { settled: false, rounds: 30 };
}

/* ---- Final-state assertions ---- */
function checkConvergence(browsers, fc, F, run) {
  browsers.forEach(function (b) {
    STORES.forEach(function (store) {
      var serverDoc = fc.store[store];
      if (!same(localCanonDoc(store, b, F), canonDoc(store, serverDoc, F))) {
        run.failures.push({ type: 'convergence', browser: b.id, store: store, detail: 'local state differs from server after settle', local: localCanonDoc(store, b, F), server: canonDoc(store, serverDoc, F) });
      }
      if (!same(canonDoc(store, b.adopted[store], F), canonDoc(store, serverDoc, F))) {
        run.failures.push({ type: 'convergence', browser: b.id, store: store, detail: 'adopted state differs from server after settle' });
      }
    });
  });
}
/* Field ledger (party, last-write-wins per field). Two checks:
   (1) translation: where both exist, the value in the last ACCEPTED
       op for (character, field) must equal the value of the last
       covered intent for that (character, field) — a stale
       whole-character upsert carrying an old field value fails this;
   (2) final: the server's value must equal the last accepted op's
       value. hp and diceLog are excluded (covered by the HP check
       and the log ledger). Deleted characters are skipped. */
function checkFieldLedger(fc, F, run) {
  var FIELDS = F.PARTY_UPDATE_FIELDS.filter(function (f) { return f !== 'hp' && f !== 'diceLog'; });
  var intentValue = {}, opValue = {};
  run.flushLog.forEach(function (fl) {
    if (fl.store !== 'party') return;
    fl.coveredIntents.forEach(function (it) {
      if (it.kind === 'field') {
        intentValue[it.charId] = intentValue[it.charId] || {};
        intentValue[it.charId][it.field] = clone(it.value);
      } else if (it.kind === 'add') {
        intentValue[it.charId] = intentValue[it.charId] || {};
        FIELDS.forEach(function (f) { if (it.character[f] !== undefined) intentValue[it.charId][f] = clone(it.character[f]); });
      }
    });
    fl.accepted.forEach(function (op) {
      if (op.op === 'updateCharacter' && op.fields) {
        opValue[op.id] = opValue[op.id] || {};
        Object.keys(op.fields).forEach(function (f) {
          if (FIELDS.indexOf(f) !== -1) opValue[op.id][f] = clone(op.fields[f]);
        });
      } else if (op.op === 'upsertCharacter' && op.character) {
        opValue[op.character.id] = opValue[op.character.id] || {};
        FIELDS.forEach(function (f) { if (op.character[f] !== undefined) opValue[op.character.id][f] = clone(op.character[f]); });
      }
    });
  });
  // Ruleset: last accepted setRuleset vs final, and vs last intent.
  var lastSetRuleset = null, lastRulesetIntent = null;
  run.flushLog.forEach(function (fl) {
    if (fl.store !== 'party') return;
    fl.coveredIntents.forEach(function (it) { if (it.kind === 'ruleset') lastRulesetIntent = it.value; });
    fl.accepted.forEach(function (op) { if (op.op === 'setRuleset') lastSetRuleset = op.ruleset; });
  });
  if (lastSetRuleset !== null && lastSetRuleset !== fc.store.party.ruleset) {
    run.failures.push({ type: 'field-ledger', detail: 'final ruleset ' + fc.store.party.ruleset + ' does not equal last accepted setRuleset ' + lastSetRuleset });
  }
  if (lastSetRuleset !== null && lastRulesetIntent !== null && lastSetRuleset !== lastRulesetIntent) {
    run.failures.push({ type: 'field-ledger', detail: 'last accepted setRuleset ' + lastSetRuleset + ' does not equal last ruleset intent ' + lastRulesetIntent });
  }
  (fc.store.party.characters || []).forEach(function (ch) {
    var iv = intentValue[ch.id] || {}, ov = opValue[ch.id] || {};
    Object.keys(ov).forEach(function (field) {
      if (!same(ch[field], ov[field])) {
        run.failures.push({ type: 'field-ledger', charId: ch.id, field: field, detail: 'final value does not equal last accepted op value', finalValue: ch[field], opValue: ov[field] });
      }
      if (iv[field] !== undefined && !same(ov[field], iv[field])) {
        run.failures.push({ type: 'field-ledger', charId: ch.id, field: field, detail: 'last accepted op value does not equal last covered intent value (stale upsert / mistranslation)', opValue: ov[field], intentValue: iv[field] });
      }
    });
  });
}
/* Log ledger: every covered roll/drop uid is present exactly once in
   the final server log, in acceptance order (newest first). Server /
   merge-generated 'drop-*' uids are legitimate and excluded from the
   strict order check (they are counted, not asserted). */
function checkLogLedger(fc, run) {
  var coveredByChar = {};
  run.flushLog.forEach(function (fl) {
    if (fl.store !== 'party') return;
    fl.coveredIntents.forEach(function (it) {
      if (it.kind !== 'log') return;
      coveredByChar[it.charId] = coveredByChar[it.charId] || [];
      coveredByChar[it.charId].push(it.uid);
    });
  });
  (fc.store.party.characters || []).forEach(function (ch) {
    var log = ch.diceLog || [];
    if (log.length > 60) run.failures.push({ type: 'log-ledger', charId: ch.id, detail: 'dice log exceeds the 60-entry cap (' + log.length + ')' });
    var fuzzUids = log.filter(function (e) { return e.uid && e.uid.indexOf('u-fuzz-') === 0; }).map(function (e) { return e.uid; });
    var seen = {};
    fuzzUids.forEach(function (uid) { if (seen[uid]) run.failures.push({ type: 'log-ledger', charId: ch.id, detail: 'duplicate log uid ' + uid }); seen[uid] = true; });
    var expected = (coveredByChar[ch.id] || []).slice().reverse();
    if (!same(fuzzUids, expected)) {
      run.failures.push({ type: 'log-ledger', charId: ch.id, detail: 'final log uids do not match the covered roll intents (acceptance order, newest first)', finalUids: fuzzUids, expectedUids: expected });
    }
    var dropCount = log.filter(function (e) { return e.uid && e.uid.indexOf('drop-') === 0; }).length;
    if (dropCount) run.stats.serverDropEntries = (run.stats.serverDropEntries || 0) + dropCount;
  });
}
function checkDeathSaves(fc, run) {
  (fc.store.party.characters || []).forEach(function (ch) {
    if (!same(ch.deathSaves || { succ: 0, fail: 0 }, { succ: 0, fail: 0 })) {
      run.failures.push({ type: 'death-saves', charId: ch.id, detail: 'deathSaves not {0,0} in the final state', deathSaves: ch.deathSaves });
    }
  });
}
/* Replay: the accepted-op log, replayed from the initial state
   through a FRESH fake cloud (one op per POST, in acceptance
   order), must equal the final server state. This catches server
   double-applies, drops and ordering bugs, and is the check for
   combat/map values (last-write-wins per entity/field by flush
   order — the replay IS the order). */
async function checkReplay(fc, run) {
  var fc2 = harness.createFakeCloud();
  fc2.store.party = initialParty();
  fc2.store.combat = initialCombat();
  fc2.store.map = initialMap();
  for (var i = 0; i < run.flushLog.length; i++) {
    var fl = run.flushLog[i];
    for (var j = 0; j < fl.accepted.length; j++) {
      var op = fl.accepted[j];
      var baseRev = fc2.store[fl.store].serverRev || 0;
      var res = await fc2.fetch('/api/' + fl.store, { method: 'POST', body: JSON.stringify({ baseRev: baseRev, ops: [op] }) });
      if (res.status !== 200) {
        run.failures.push({ type: 'replay', store: fl.store, detail: 'replay POST of an accepted op returned ' + res.status, op: op });
        return;
      }
    }
  }
  var F = run.F;
  STORES.forEach(function (store) {
    if (!same(canonDoc(store, fc2.store[store], F), canonDoc(store, fc.store[store], F))) {
      run.failures.push({ type: 'replay', store: store, detail: 'replaying the accepted-op log does not reproduce the final server state', replay: canonDoc(store, fc2.store[store], F), server: canonDoc(store, fc.store[store], F) });
    }
  });
}

/* ---- One seeded fuzz run ---- */
async function runFuzzRun(opts) {
  var F = opts.F;
  var rng = mulberry32(opts.seed);
  var fc = harness.createFakeCloud();
  fc.store.party = initialParty();
  fc.store.combat = initialCombat();
  fc.store.map = initialMap();
  var run = {
    seed: opts.seed, model: opts.model, browsers: opts.browsers, steps: opts.steps,
    F: F, editSeq: 0, uidSeq: 1, acceptSeq: 0, clock: 0,
    flushLog: [], failures: [],
    stats: { edits: 0, flushes: 0, conflicts409: 0, polls: 0, races: 0, claimContests: 0, droppedByDelete: 0, rejections: {} },
  };
  var browsers = [];
  var letters = ['A', 'B', 'C', 'D'];
  for (var i = 0; i < opts.browsers; i++) browsers.push(makeBrowser(letters[i], 'v-fuzz-' + letters[i].toLowerCase(), F, fc, run, opts.model));
  for (var k = 0; k < browsers.length; k++) await initBrowser(browsers[k]);
  for (var step = 0; step < opts.steps; step++) {
    var b = rngPick(rng, browsers);
    var r = rng();
    if (r < 0.65) {
      if (editBrowser(b, rng)) run.stats.edits++;
    } else if (r < 0.85) {
      var store = rngPick(rng, STORES);
      if (rng() < 0.25) {
        // Race: fire a delayed POST, let other browsers act while it
        // is in flight (their writes land first; the delayed one
        // then 409s on the ETag and retries), then await it.
        fc.delayNextPost(store, rngInt(rng, 10, 60));
        run.stats.races++;
        var p = flushBrowser(b, store);
        var others = browsers.filter(function (x) { return x !== b; });
        var n = rngInt(rng, 1, 2);
        for (var m = 0; m < n; m++) {
          var ob = rngPick(rng, others);
          if (rng() < 0.6) { if (editBrowser(ob, rng)) run.stats.edits++; }
          else await flushBrowser(ob, rngPick(rng, STORES));
        }
        await p;
      } else {
        await flushBrowser(b, store);
      }
    } else {
      await pollBrowser(b);
    }
    await sleep(rngInt(rng, 0, 3));
  }
  for (var i2 = 0; i2 < browsers.length; i2++) {
    for (var s = 0; s < STORES.length; s++) await flushBrowser(browsers[i2], STORES[s]);
  }
  var settleRes = await settle(browsers, fc, F, run);
  if (!settleRes.settled) run.failures.push({ type: 'settle', detail: 'did not converge after ' + settleRes.rounds + ' settle rounds' });
  checkConvergence(browsers, fc, F, run);
  checkFieldLedger(fc, F, run);
  checkLogLedger(fc, run);
  await checkReplay(fc, run);
  checkDeathSaves(fc, run);
  return { run: run, browsers: browsers, fc: fc, settle: settleRes, pass: run.failures.length === 0 };
}

/* ---- Deterministic mini-scenario: the original bug, exactly ---- */
/* Two browsers, Fighter 44/44. A (the DM) deals 7 damage and
   flushes (server 37). B, still on the old baseline, rolls on
   Fighter and flushes — it 409s, merges and retries. New model:
   server 37 with the roll. Old model: server 44 (damage lost)
   with the roll. Convergence alone passes in both models (everyone
   agrees on the wrong state) — the HP check and the final HP are
   what catch it. */
async function runMiniScenario(F, model) {
  var fc = harness.createFakeCloud();
  fc.store.party = initialParty();
  fc.store.combat = initialCombat();
  fc.store.map = initialMap();
  var run = {
    seed: 'mini', model: model, browsers: 2, steps: 0,
    F: F, editSeq: 0, uidSeq: 1, acceptSeq: 0, clock: 0,
    flushLog: [], failures: [],
    stats: { edits: 0, flushes: 0, conflicts409: 0, polls: 0, races: 0, claimContests: 0, droppedByDelete: 0, rejections: {} },
  };
  var A = makeBrowser('A', 'v-mini-a', F, fc, run, model);
  var B = makeBrowser('B', 'v-mini-b', F, fc, run, model);
  await initBrowser(A); await initBrowser(B);
  var fighterA = findChar(A, 'ch-fighter');
  var before = hpTotal(fighterA.hp);
  applyDamageLocal(fighterA.hp, 7);
  recordIntent(A, 'party', { kind: 'hp', charId: 'ch-fighter', delta: hpTotal(fighterA.hp) - before, dropUid: null });
  await flushBrowser(A, 'party');
  var fighterB = findChar(B, 'ch-fighter');
  var uid = 'u-fuzz-mini-roll';
  fighterB.diceLog.unshift({ uid: uid, t: '12:00', label: 'Strength check', total: 12, detail: 'd20', kind: '' });
  recordIntent(B, 'party', { kind: 'log', charId: 'ch-fighter', uid: uid });
  fc.delayNextPost('party', 25);
  await flushBrowser(B, 'party');
  var browsers = [A, B];
  var settleRes = await settle(browsers, fc, F, run);
  if (!settleRes.settled) run.failures.push({ type: 'settle', detail: 'mini-scenario did not settle' });
  checkConvergence(browsers, fc, F, run);
  checkLogLedger(fc, run);
  var serverFighter = (fc.store.party.characters || []).find(function (c) { return c.id === 'ch-fighter'; });
  var finalHp = serverFighter ? hpTotal(serverFighter.hp) : null;
  var rollPresent = !!(serverFighter && (serverFighter.diceLog || []).some(function (e) { return e.uid === uid; }));
  return { model: model, pass: run.failures.length === 0, failures: run.failures, finalHp: finalHp, expectedHp: 37, rollPresent: rollPresent };
}

/* ---- The suite entry point ---- */
/* Runs the fuzz for each seed in the current model, plus the
   mini-scenario in both models. The old model MUST lose the damage
   (that is the demonstration); if it does not, the demonstration
   itself is broken and this fails. */
async function runConvergence(opts) {
  opts = opts || {};
  var F = opts.F || loadSyncDiff(opts.code || null);
  var seeds = opts.seeds || [DEFAULT_SEED, 7, 99];
  var browsers = opts.browsers || 3;
  var steps = opts.steps || 150;
  var results = [];
  for (var i = 0; i < seeds.length; i++) {
    results.push(await runFuzzRun({ F: F, seed: seeds[i], browsers: browsers, steps: steps, model: 'current' }));
  }
  var miniNew = await runMiniScenario(F, 'current');
  var miniOld = await runMiniScenario(F, 'old');
  var failures = [];
  results.forEach(function (res, idx) {
    if (!res.pass) failures.push({ run: idx, seed: res.run.seed, failures: res.run.failures });
  });
  if (!miniNew.pass || miniNew.finalHp !== 37 || !miniNew.rollPresent) {
    failures.push({ run: 'mini-new', detail: 'new model mini-scenario failed', failures: miniNew.failures, finalHp: miniNew.finalHp, rollPresent: miniNew.rollPresent });
  }
  var oldLostDamage = miniOld.finalHp === 44 && !miniOld.pass &&
    miniOld.failures.some(function (f) { return f.type === 'hp-check'; });
  if (!oldLostDamage) {
    failures.push({ run: 'mini-old', detail: 'old model did not lose the damage as expected (finalHp ' + miniOld.finalHp + ', pass ' + miniOld.pass + ')' });
  }
  var stats = { runs: results.length, stepsPerRun: steps, browsers: browsers, seeds: seeds };
  ['flushes', 'conflicts409', 'polls', 'races', 'claimContests', 'droppedByDelete', 'setOverwrites'].forEach(function (k) {
    stats[k] = results.reduce(function (sum, res) { return sum + (res.run.stats[k] || 0); }, 0);
  });
  stats.rejections = {};
  results.forEach(function (res) {
    Object.keys(res.run.stats.rejections || {}).forEach(function (reason) {
      stats.rejections[reason] = (stats.rejections[reason] || 0) + res.run.stats.rejections[reason];
    });
  });
  return {
    pass: failures.length === 0, failures: failures, stats: stats,
    miniNew: { pass: miniNew.pass, finalHp: miniNew.finalHp, rollPresent: miniNew.rollPresent },
    miniOld: { pass: miniOld.pass, finalHp: miniOld.finalHp, rollPresent: miniOld.rollPresent },
    oldModelLostDamage: oldLostDamage, seed: seeds[0],
  };
}

/* ---- CLI ---- */
function parseArgs(argv) {
  var opts = { seed: DEFAULT_SEED, steps: 150, browsers: 3, model: 'current', target: 'staging', demo: false, verbose: false };
  for (var i = 0; i < argv.length; i++) {
    var a = argv[i];
    if (a === '--seed') opts.seed = parseInt(argv[++i], 10);
    else if (a === '--steps') opts.steps = parseInt(argv[++i], 10);
    else if (a === '--browsers') opts.browsers = parseInt(argv[++i], 10);
    else if (a === '--model') opts.model = argv[++i];
    else if (a === '--target') opts.target = argv[++i];
    else if (a === '--demo') opts.demo = true;
    else if (a === '--verbose') opts.verbose = true;
    else if (a === '--seed-random') opts.seed = Math.floor(Math.random() * 1000000000);
  }
  return opts;
}
function printFailures(failures) {
  failures.slice(0, 10).forEach(function (f, i) {
    console.log('  failure ' + (i + 1) + ': ' + JSON.stringify(f));
  });
  if (failures.length > 10) console.log('  ... and ' + (failures.length - 10) + ' more');
}
async function main() {
  var opts = parseArgs(process.argv.slice(2));
  var F;
  if (opts.target === 'local') F = loadSyncDiff(null);
  else F = loadSyncDiff(await harness.loadSheetCode(opts.target));
  if (opts.demo) {
    var miniNew = await runMiniScenario(F, 'current');
    var miniOld = await runMiniScenario(F, 'old');
    console.log('DM-damage-vs-roll mini-scenario (deterministic):');
    console.log('  new model: ' + (miniNew.pass ? 'PASS' : 'FAIL') + ' — final HP ' + miniNew.finalHp + ' (expected 37), roll present: ' + miniNew.rollPresent);
    if (!miniNew.pass) printFailures(miniNew.failures);
    console.log('  old model: ' + (miniOld.pass ? 'PASS (BAD — the demo is broken)' : 'FAIL (expected — damage lost)') + ' — final HP ' + miniOld.finalHp + ' (expected 44, damage lost), roll present: ' + miniOld.rollPresent);
    if (!miniOld.pass) printFailures(miniOld.failures);
    var demoOk = miniNew.pass && miniNew.finalHp === 37 && miniNew.rollPresent &&
      miniOld.finalHp === 44 && !miniOld.pass;
    console.log(demoOk ? 'DEMO OK: the new model preserves the damage, the old model loses it.' : 'DEMO BROKEN');
    process.exitCode = demoOk ? 0 : 1;
    return;
  }
  if (opts.model === 'old') {
    // Full fuzz against the old model: EXPECTED to fail. Exit 0 when
    // it fails with the HP signature (the demonstration works);
    // exit 1 if it unexpectedly passes (the demo is broken).
    var oldRes = await runFuzzRun({ F: F, seed: opts.seed, browsers: opts.browsers, steps: opts.steps, model: 'old' });
    console.log('Old-model fuzz run (seed ' + opts.seed + ', ' + opts.browsers + ' browsers, ' + opts.steps + ' steps): ' + (oldRes.pass ? 'PASS (BAD — the old model should fail)' : 'FAIL (expected)'));
    if (!oldRes.pass) printFailures(oldRes.run.failures);
    console.log('  stats: ' + JSON.stringify(oldRes.run.stats));
    process.exitCode = oldRes.pass ? 1 : 0;
    return;
  }
  var result = await runConvergence({ F: F, seeds: [opts.seed], browsers: opts.browsers, steps: opts.steps });
  console.log('Convergence fuzz: ' + (result.pass ? 'PASS' : 'FAIL') + ' — seed ' + opts.seed + ', ' + opts.browsers + ' browsers, ' + opts.steps + ' steps/run, ' + result.stats.runs + ' run(s)');
  console.log('  stats: ' + JSON.stringify(result.stats));
  console.log('  mini-scenario new model: final HP ' + result.miniNew.finalHp + ' (expected 37), roll present: ' + result.miniNew.rollPresent);
  console.log('  mini-scenario old model: final HP ' + result.miniOld.finalHp + ' (expected 44, damage lost), lost-damage demo: ' + result.oldModelLostDamage);
  if (!result.pass) { printFailures(result.failures); console.log('Reproduce with: node tests/independent/convergence.js --seed ' + opts.seed + ' --steps ' + opts.steps + ' --browsers ' + opts.browsers); }
  process.exitCode = result.pass ? 0 : 1;
}
if (require.main === module) {
  main().catch(function (e) { console.error(e && e.stack || e); process.exitCode = 1; });
}
module.exports = { runConvergence: runConvergence, runFuzzRun: runFuzzRun, runMiniScenario: runMiniScenario, loadSyncDiff: loadSyncDiff };
