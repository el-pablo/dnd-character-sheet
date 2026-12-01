"use strict";
/* ============ Recorded intents — roadmap item 2 ============
   See SYNC_PROTOCOL.md §3. The flush no longer infers ops by
   diffing adopted -> local state at flush time: every user action
   records its op HERE, at the moment it acts, and the flush drains
   the recorded intents in order. That kills the inference bug class:
   a heal at full HP (local delta 0) still records adjustHp(+n), so
   a concurrent DM damage cannot lose it; a delete is only ever a
   recorded deleteCharacter, never an absence inferred from local
   state; and two actions before one flush (damage then heal) stay
   two ops, never netted to zero.

   The queue is the single source of ops for a flush. The diff
   functions (js/sync-diff.js) are NOT used at flush time any more.
   They still exist for the 3-way merge (what did I touch since the
   baseline — the merge needs that to rebase), and for the
   first-adopt bootstrap (local-only entities get upsert/add intents
   so pre-existing local state is not silently dropped — see
   js/cloud.js seedPartyBootstrapIntents / js/map-sync.js
   seedMapBootstrapIntents). Nothing else diffs at flush time.

   Ordering: intents are appended in action order and flushed in
   queue order, never regrouped or coalesced. That order matters:
   a roll's appendRoll must precede the adjustHp of the same lethal
   damage (the server's drop-entry guard only looks at diceLog[0]),
   and a clearDiceLog must keep its place relative to appendRolls.

   Validation: record*() validates the op before queueing and drops
   it (with a console warning) when it is malformed — one malformed
   op would 400 the whole batch server-side and nothing would land.
   In particular an adjustHp with delta 0 and an updateCharacter
   with no fields are never recorded.

   Pruning: on adopt, intents the adopted document already reflects
   are dropped (the lost-200 safety net — a flush whose response
   never arrived: the server applied the ops, the next poll adopts
   them, and the intents must not be sent again). Only sound cases
   are pruned: appendRoll by uid, updateCharacter by field equality,
   upsertCharacter by id presence, deleteCharacter by tombstone or
   absence, setRuleset by value, clearDiceLog by an empty log.
   adjustHp is NEVER pruned — a relative delta cannot be recognised
   from an HP value alone, so a re-sent adjustHp after a lost
   response is the same residual double-apply hazard the diff
   protocol already had (see SYNC_PROTOCOL.md §3). The drain on a
   successful flush is what normally covers intents; pruning is the
   backstop, not the mechanism.

   Field intents: most field edits go through
   recordCharacterFieldChanges(charId, before, after), which diffs
   two snapshots of ONE character taken synchronously around a
   single user action. That is still "recorded at the action": the
   comparison is against the action's own before-snapshot, never a
   stale server baseline, so a remote change adopted later can never
   be re-sent — and derived recomputes that run synchronously
   inside the action (recalcAutoAttacks, recomputeAutoAC,
   fixInventoryWeights) are captured, because they happen between
   the snapshot and the record. hp and diceLog are EXCLUDED from
   that helper: HP is always an explicit adjustHp (damage/heal
   amount) or an explicit whole-hp set (long rest, max change,
   typed-in HP), and the log is always an explicit appendRoll /
   clearDiceLog. A field that did not change at action time is
   never recorded. */
var partyIntents = [];
var combatIntents = [];
var mapIntents = [];

function intentWarn(msg) {
  try { if (typeof console !== 'undefined' && console.warn) console.warn('[intents] ' + msg); } catch (e) {}
}

/* Tell the store's sync module that an intent was recorded: it marks
   the store dirty (so the beacon guard and the retry logic see the
   pending work) and queues the debounced flush. The hook is looked
   up at record time — this file loads before js/cloud.js and
   js/map-sync.js, but no intent is ever recorded before every
   script has loaded. If the sync module is absent (a bare harness),
   the record still lands in the queue and the next save() queues a
   flush that drains it. */
function notifyIntentRecorded(store) {
  try {
    if (typeof window === 'undefined') return;
    if (store === 'party' && window.DND_SYNC && window.DND_SYNC.markPartyDirty) window.DND_SYNC.markPartyDirty();
    else if (store === 'combat' && window.DND_COMBAT_SYNC && window.DND_COMBAT_SYNC.markDirty) window.DND_COMBAT_SYNC.markDirty();
    else if (store === 'map' && window.DND_MAP_SYNC && window.DND_MAP_SYNC.markDirty) window.DND_MAP_SYNC.markDirty();
  } catch (e) {}
}

/* ---- Party -------------------------------------------------------- */
function recordPartyIntent(op) {
  if (!op || typeof op.op !== 'string') { intentWarn('dropped malformed intent (no op type)'); return false; }
  switch (op.op) {
    case 'adjustHp':
      /* The delta is the ACTION amount (-damage, +heal), never the
         local HP change: a heal at full HP is still +n, and the
         server caps it. A zero delta is a malformed op server-side
         (400 for the whole batch), so it is never recorded. */
      if (!op.id || !Number.isInteger(op.delta) || op.delta === 0) {
        intentWarn('dropped adjustHp with id ' + op.id + ' delta ' + op.delta);
        return false;
      }
      break;
    case 'appendRoll':
      if (!op.id || !op.entry || !op.entry.uid) { intentWarn('dropped appendRoll without a uid'); return false; }
      op.entry = syncClone(op.entry);
      break;
    case 'updateCharacter': {
      if (!op.id || !op.fields || typeof op.fields !== 'object') { intentWarn('dropped updateCharacter without fields'); return false; }
      var clean = {};
      Object.keys(op.fields).forEach(function (f) {
        if (PARTY_UPDATE_FIELDS.indexOf(f) !== -1) clean[f] = syncClone(op.fields[f]);
      });
      if (!Object.keys(clean).length) return false; /* nothing changed */
      op.fields = clean;
      break;
    }
    case 'upsertCharacter':
      if (!op.character || !op.character.id) { intentWarn('dropped upsertCharacter without an id'); return false; }
      op.character = syncClone(op.character);
      break;
    case 'deleteCharacter':
    case 'clearDiceLog':
      if (!op.id) { intentWarn('dropped ' + op.op + ' without an id'); return false; }
      break;
    case 'setRuleset':
      if (['5e2014', '5e2024', 'essentials'].indexOf(op.ruleset) === -1) {
        intentWarn('dropped setRuleset with unknown ruleset ' + op.ruleset);
        return false;
      }
      break;
    default:
      intentWarn('dropped unknown party op ' + op.op);
      return false;
  }
  partyIntents.push(op);
  notifyIntentRecorded('party');
  return true;
}

/* Record an updateCharacter for the whitelisted fields that changed
   between two snapshots of one character, taken synchronously
   around a single user action. hp and diceLog are excluded (see the
   header): pass includeHp true only for a whole-hp SET action (a
   long rest, a max change, a typed-in HP value) — never for damage
   or healing, which are adjustHp. Returns false when nothing
   changed (no intent is recorded for a no-change edit). */
function recordCharacterFieldChanges(charId, before, after, includeHp) {
  if (!charId || !before || !after) return false;
  var fields = {};
  PARTY_UPDATE_FIELDS.forEach(function (f) {
    if (f === 'diceLog') return;
    if (f === 'hp' && !includeHp) return;
    if (!syncSame(before[f], after[f])) fields[f] = syncClone(after[f]);
  });
  if (!Object.keys(fields).length) return false;
  return recordPartyIntent({ op: 'updateCharacter', id: charId, fields: fields });
}

/* Drop pending party intents the adopted document already reflects
   (the lost-200 backstop — see the header). adjustHp is never
   pruned. Returns the number pruned. */
function prunePartyIntents(adoptedDoc) {
  if (!adoptedDoc || !partyIntents.length) return 0;
  var chars = syncById(adoptedDoc.characters);
  var tomb = adoptedDoc.deletedCharacters || [];
  var ruleset = adoptedDoc.ruleset || '5e2014';
  var before = partyIntents.length;
  partyIntents = partyIntents.filter(function (op) {
    switch (op.op) {
      case 'appendRoll': {
        var ch = chars[op.id];
        if (!ch) return true; /* character unknown: keep (server may reject not-found, handled on adopt) */
        var log = Array.isArray(ch.diceLog) ? ch.diceLog : [];
        for (var i = 0; i < log.length; i++) if (log[i] && log[i].uid === op.entry.uid) return false;
        return true;
      }
      case 'updateCharacter': {
        var c2 = chars[op.id];
        if (!c2) return true;
        return !Object.keys(op.fields).every(function (f) { return syncSame(c2[f], op.fields[f]); });
      }
      case 'upsertCharacter':
        /* The character exists on the server in some version: the
           add is satisfied (a re-upsert of a stale copy would
           clobber a newer one). Later field intents carry any
           subsequent edit. */
        return !chars[op.character.id];
      case 'deleteCharacter':
        /* Tombstoned, or absent from the adopted doc: the delete's
           effect is already there. */
        return tomb.indexOf(op.id) === -1 && !!chars[op.id];
      case 'setRuleset':
        return ruleset !== op.ruleset;
      case 'clearDiceLog': {
        var c3 = chars[op.id];
        if (!c3) return true;
        return (Array.isArray(c3.diceLog) ? c3.diceLog.length : 0) > 0;
      }
      default:
        return true; /* adjustHp and anything unknown: never prune */
    }
  });
  return before - partyIntents.length;
}

/* ---- Combat ------------------------------------------------------- */
var COMBAT_UPDATE_FIELDS = ['name', 'initiative', 'roll', 'dexMod', 'initBonus', 'manual', 'ac', 'hp', 'charId'];
function recordCombatIntent(op) {
  if (!op || typeof op.op !== 'string') { intentWarn('dropped malformed combat intent (no op type)'); return false; }
  switch (op.op) {
    case 'setScalar':
      if (['active', 'started', 'fightMode', 'round', 'current'].indexOf(op.key) === -1) {
        intentWarn('dropped setScalar with unknown key ' + op.key);
        return false;
      }
      break;
    case 'addEntry':
      if (!op.entry || !op.entry.id || !op.entry.name) { intentWarn('dropped addEntry without an id/name'); return false; }
      op.entry = syncClone(op.entry);
      break;
    case 'updateEntry': {
      if (!op.id || !op.fields || typeof op.fields !== 'object') { intentWarn('dropped updateEntry without fields'); return false; }
      var clean = {};
      Object.keys(op.fields).forEach(function (f) {
        if (COMBAT_UPDATE_FIELDS.indexOf(f) !== -1) clean[f] = syncClone(op.fields[f]);
      });
      if (!Object.keys(clean).length) return false;
      op.fields = clean;
      break;
    }
    case 'removeEntry':
      if (!op.id) { intentWarn('dropped removeEntry without an id'); return false; }
      break;
    default:
      intentWarn('dropped unknown combat op ' + op.op);
      return false;
  }
  combatIntents.push(op);
  notifyIntentRecorded('combat');
  return true;
}

/* Drop pending combat intents the adopted document already
   reflects. setScalar and updateEntry are pruned by value equality;
   addEntry by id presence; removeEntry by tombstone or absence. */
function pruneCombatIntents(adoptedDoc) {
  if (!adoptedDoc || !combatIntents.length) return 0;
  var entries = syncById(adoptedDoc.entries);
  var tomb = adoptedDoc.deletedEntries || [];
  var before = combatIntents.length;
  combatIntents = combatIntents.filter(function (op) {
    switch (op.op) {
      case 'setScalar': {
        var cur = op.key === 'fightMode' ? !!adoptedDoc.fightMode : adoptedDoc[op.key];
        if (op.key === 'round') cur = adoptedDoc.round || 1;
        if (op.key === 'current') cur = adoptedDoc.current || 0;
        if (op.key === 'active' || op.key === 'started') cur = !!adoptedDoc[op.key];
        return cur !== op.value;
      }
      case 'addEntry':
        return !entries[op.entry.id];
      case 'updateEntry': {
        var e = entries[op.id];
        if (!e) return true;
        return !Object.keys(op.fields).every(function (f) { return syncSame(e[f], op.fields[f]); });
      }
      case 'removeEntry':
        return tomb.indexOf(op.id) === -1 && !!entries[op.id];
      default:
        return true;
    }
  });
  return before - combatIntents.length;
}

/* ---- Map ---------------------------------------------------------- */
var MAP_UPDATE_FIELDS = ['size', 'color', 'initials', 'visible', 'name', 'kind', 'charId', 'foeId', 'hp', 'ac', 'conditions'];
function recordMapIntent(op) {
  if (!op || typeof op.op !== 'string') { intentWarn('dropped malformed map intent (no op type)'); return false; }
  switch (op.op) {
    case 'moveToken':
      if (!op.tokenId || typeof op.x !== 'number' || typeof op.y !== 'number') {
        intentWarn('dropped moveToken without a tokenId/position');
        return false;
      }
      break;
    case 'claimToken':
    case 'releaseClaim':
      if (!op.tokenId || !op.ownerVisitorId) { intentWarn('dropped ' + op.op + ' without a tokenId/owner'); return false; }
      break;
    case 'setGrid':
      if (!op.grid || typeof op.grid !== 'object') { intentWarn('dropped setGrid without a grid'); return false; }
      op.grid = syncClone(op.grid);
      break;
    case 'setImage':
      if (op.image !== null && (typeof op.image !== 'object')) { intentWarn('dropped setImage with a bad image'); return false; }
      if (op.image) op.image = syncClone(op.image);
      break;
    case 'setName':
      op.name = String(op.name || '');
      break;
    case 'setDm':
      if (!op.dm || typeof op.dm !== 'object') { intentWarn('dropped setDm without a dm object'); return false; }
      op.dm = syncClone(op.dm);
      break;
    case 'addToken':
      if (!op.token || !op.token.id || !op.token.name) { intentWarn('dropped addToken without an id/name'); return false; }
      op.token = syncClone(op.token);
      break;
    case 'deleteToken':
      if (!op.tokenId) { intentWarn('dropped deleteToken without a tokenId'); return false; }
      break;
    case 'clearDeletedTokens':
      break;
    case 'updateToken': {
      if (!op.tokenId || !op.fields || typeof op.fields !== 'object') { intentWarn('dropped updateToken without fields'); return false; }
      var clean = {};
      Object.keys(op.fields).forEach(function (f) {
        /* x/y/ownerVisitorId are NOT updatable here — they go
           through moveToken / claimToken / releaseClaim. */
        if (MAP_UPDATE_FIELDS.indexOf(f) !== -1) clean[f] = syncClone(op.fields[f]);
      });
      if (!Object.keys(clean).length) return false;
      op.fields = clean;
      break;
    }
    default:
      intentWarn('dropped unknown map op ' + op.op);
      return false;
  }
  mapIntents.push(op);
  notifyIntentRecorded('map');
  return true;
}

/* Drop pending map intents the adopted document already reflects. */
function pruneMapIntents(adoptedDoc) {
  if (!adoptedDoc || !mapIntents.length) return 0;
  var tokens = syncById(adoptedDoc.tokens);
  var tomb = adoptedDoc.deletedTokens || [];
  var before = mapIntents.length;
  mapIntents = mapIntents.filter(function (op) {
    switch (op.op) {
      case 'moveToken': {
        var t = tokens[op.tokenId];
        if (!t) return true;
        return t.x !== op.x || t.y !== op.y;
      }
      case 'claimToken': {
        var t2 = tokens[op.tokenId];
        if (!t2) return true;
        return (t2.ownerVisitorId || null) !== op.ownerVisitorId;
      }
      case 'releaseClaim': {
        var t3 = tokens[op.tokenId];
        if (!t3) return true;
        return !!(t3.ownerVisitorId || null);
      }
      case 'setGrid': {
        var g = (adoptedDoc.map && adoptedDoc.map.grid) || {};
        return !syncSame(g, op.grid);
      }
      case 'setImage': {
        var im = (adoptedDoc.map && adoptedDoc.map.image) || null;
        return !syncSame(im, op.image);
      }
      case 'setName':
        return (adoptedDoc.name || '') !== op.name;
      case 'setDm': {
        var dm = adoptedDoc.dm || { visitorId: null, claimedAt: null };
        return !syncSame(dm, op.dm);
      }
      case 'addToken':
        return !tokens[op.token.id];
      case 'deleteToken': {
        /* Tombstoned by charId, or the token itself gone: the
           delete's effect is already there. */
        if (tomb.indexOf(op.tokenId) !== -1) return false;
        return !!tokens[op.tokenId];
      }
      case 'clearDeletedTokens':
        return (adoptedDoc.deletedTokens || []).length > 0;
      case 'updateToken': {
        var t4 = tokens[op.tokenId];
        if (!t4) return true;
        return !Object.keys(op.fields).every(function (f) { return syncSame(t4[f], op.fields[f]); });
      }
      default:
        return true;
    }
  });
  return before - mapIntents.length;
}
