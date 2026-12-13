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
   so pre-existing local state is not silently dropped — the party
   seed is inline in js/cloud.js adoptPartyDoc / partyInit, the map
   seed is seedMapTokenIntents in js/map-sync.js). Nothing else
   diffs at flush time.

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
   are pruned, and only for intents that were actually SENT in a
   batch whose outcome is unknown (see the unconfirmed lists
   below): an intent that was never sent is pending work, and
   dropping it because the adopted doc happens to match its value
   reorders writes — a mis-click corrected while a POST is in
   flight (conditions on, then off) would lose the final "off" and
   re-send the "on". Even a sent intent is kept when an EARLIER
   queued intent targets the same entity/field: the earlier intent
   will still be sent and will overwrite the adopted value, so
   this intent's value is the final one. (The review that asked
   for this guard said "later"; its own example proves "earlier":
   in [A: conditions ['Prone'], B: conditions []], B is the one
   dropped and A is the one later re-sent.) adjustHp is NEVER
   pruned — a relative delta cannot be recognised from an HP value
   alone, so a re-sent adjustHp after a lost response is the same
   residual double-apply hazard the diff protocol already had
   (see SYNC_PROTOCOL.md §3). The drain on a successful flush is
   what normally covers intents; pruning is the backstop, not the
   mechanism.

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

/* Intents whose batch was sent but whose outcome is unknown: the
   POST timed out, errored, or its response has not arrived yet.
   The flush marks the sent batch when it POSTs and clears it when
   the outcome is known (200: the drain covers them; 409: the
   ADOPT runs first and prunes the ones that already landed, and
   only then does the resolve clear the rest — resolving before the
   adopt would empty the set and the prune would have nothing to
   work with, so a lost 200 would re-send every landed intent).
   While a batch is in flight it is unconfirmed too, so a poll that
   adopts the landed write can prune it — that is the backstop
   working. An intent that was never sent is never in this list and
   is never a prune candidate. The lists hold the same op objects
   as the queues (identity, not copies). */
var partyUnconfirmed = [];
var combatUnconfirmed = [];
var mapUnconfirmed = [];
function markUnconfirmed(list, sent) {
  if (!sent || !sent.length) return;
  sent.forEach(function (op) { if (list.indexOf(op) === -1) list.push(op); });
}
function resolveUnconfirmed(list, sent) {
  if (!sent || !sent.length) return;
  sent.forEach(function (op) {
    var i = list.indexOf(op);
    if (i !== -1) list.splice(i, 1);
  });
}
function markPartyIntentsUnconfirmed(sent) { markUnconfirmed(partyUnconfirmed, sent); }
function resolvePartyIntentsUnconfirmed(sent) { resolveUnconfirmed(partyUnconfirmed, sent); }
function markCombatIntentsUnconfirmed(sent) { markUnconfirmed(combatUnconfirmed, sent); }
function resolveCombatIntentsUnconfirmed(sent) { resolveUnconfirmed(combatUnconfirmed, sent); }
function markMapIntentsUnconfirmed(sent) { markUnconfirmed(mapUnconfirmed, sent); }
function resolveMapIntentsUnconfirmed(sent) { resolveUnconfirmed(mapUnconfirmed, sent); }

/* Remove the sent intents from a queue BY IDENTITY — never by
   count. A concurrent prune can shorten the queue while a POST is
   in flight, so splice(0, sent.length) after the 200 would delete
   intents that were never sent (the damage and the notes edit in
   the review's example). Used by the flush 200 handlers and the
   beacon paths, and by the fuzzer's drain (tests/independent/
   convergence.js) so both run the same code. */
function drainSentIntents(queue, sent) {
  if (!sent || !sent.length) return queue;
  return queue.filter(function (op) { return sent.indexOf(op) === -1; });
}

/* What an intent targets, as "store:entity:field" keys. An
   entity-wide intent (upsert / add / delete / remove) targets
   "store:entity:*", which overlaps every field of that entity;
   a scalar (ruleset, grid, name, dm, image, deletedTokens) is
   "store:scalar:*". Two intents overlap when they share a store
   and an entity and either side is entity-wide or names the same
   field. The prune guard (see the header) never drops an intent
   when an EARLIER queued intent overlaps it. */
function intentTargetKeys(store, op) {
  if (!op || typeof op.op !== 'string') return [];
  if (store === 'party') {
    switch (op.op) {
      case 'adjustHp': return ['party:' + op.id + ':hp'];
      case 'appendRoll': case 'clearDiceLog': return ['party:' + op.id + ':diceLog'];
      case 'updateCharacter': return Object.keys(op.fields || {}).map(function (f) { return 'party:' + op.id + ':' + f; });
      case 'upsertCharacter': return ['party:' + (op.character && op.character.id) + ':*'];
      case 'deleteCharacter': return ['party:' + op.id + ':*'];
      case 'setRuleset': return ['party:ruleset:*'];
      default: return [];
    }
  }
  if (store === 'combat') {
    switch (op.op) {
      case 'setScalar': return ['combat:scalar:' + op.key];
      case 'addEntry': return ['combat:' + (op.entry && op.entry.id) + ':*'];
      case 'updateEntry': return Object.keys(op.fields || {}).map(function (f) { return 'combat:' + op.id + ':' + f; });
      case 'removeEntry': return ['combat:' + op.id + ':*'];
      default: return [];
    }
  }
  switch (op.op) {
    case 'moveToken': return ['map:' + op.tokenId + ':pos'];
    case 'claimToken': case 'releaseClaim': return ['map:' + op.tokenId + ':owner'];
    case 'setGrid': return ['map:grid:*'];
    case 'setImage': return ['map:image:*'];
    case 'setName': return ['map:name:*'];
    case 'setDm': return ['map:dm:*'];
    case 'addToken': return ['map:' + (op.token && op.token.id) + ':*'];
    case 'deleteToken': return ['map:' + op.tokenId + ':*'];
    case 'clearDeletedTokens': return ['map:deletedTokens:*'];
    case 'updateToken': return Object.keys(op.fields || {}).map(function (f) { return 'map:' + op.tokenId + ':' + f; });
    default: return [];
  }
}
function intentTargetsOverlap(keysA, keysB) {
  for (var i = 0; i < keysA.length; i++) {
    for (var j = 0; j < keysB.length; j++) {
      var a = keysA[i].split(':'), b = keysB[j].split(':');
      if (a[0] !== b[0] || a[1] !== b[1]) continue;
      if (a[2] === '*' || b[2] === '*' || a[2] === b[2]) return true;
    }
  }
  return false;
}

function intentWarn(msg) {
  try { if (typeof console !== 'undefined' && console.warn) console.warn('[intents] ' + msg); } catch (e) {}
}

/* Strip out-of-band bookkeeping from intents before they go on the
   wire (record-time tags like _replace, and the fuzzer's __fuzzSeq):
   the server validates op shape, and these fields are client-only.
   Returns shallow copies — the originals keep their identity for
   the drain / unconfirmed bookkeeping, which runs on the sent
   array, not on the wire copies. */
function stripIntentMeta(ops) {
  if (!ops || !ops.length) return ops;
  return ops.map(function (op) {
    if (!op || typeof op !== 'object') return op;
    var needsStrip = false;
    Object.keys(op).forEach(function (k) { if (k.charAt(0) === '_') needsStrip = true; });
    if (!needsStrip) return op;
    var clean = {};
    Object.keys(op).forEach(function (k) { if (k.charAt(0) !== '_') clean[k] = op[k]; });
    return clean;
  });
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
      /* Mirror the server (api/party.js applyOp): a non-numeric
         total 400s the whole batch. Cast announcements log totals
         like "Cast", "—", "Pact slots recovered" — those entries
         never land on the server anyway, so drop them here with a
         warning instead of letting one poison the queue and block
         every later intent until reload. The entry stays in the
         LOCAL dice log (logRoll unshifts it before recording), so
         the sheet still shows the cast; it just never syncs.
         Whether cast announcements should reach the party log is
         a separate product decision. */
      if (!isFinite(+op.entry.total)) { intentWarn('dropped appendRoll with non-numeric total ' + JSON.stringify(op.entry.total)); return false; }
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
      /* A whole-sheet replace reuses an id already in the roster
         (Foundry "Replace sheet", "Replace party" / "Add to party"
         with an id already in the roster), while a create carries
         a fresh id. The CALL SITE tags a replace with _replace:
         true — record time cannot tell them apart, because add /
         duplicate / example / seed all push the character into
         state.characters BEFORE recording, so the id is always
         present here. The tag is out-of-band (stripped before send
         — see stripIntentMeta) and lets the prune tell a replace
         from a create: existence in the adopted doc proves a create
         landed, but says nothing about a replace, which is pruned
         by value instead. */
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
   (the lost-200 backstop — see the header). Only intents that were
   actually sent in a batch whose outcome is unknown are
   candidates, and an intent is kept when an earlier queued intent
   targets the same entity/field. adjustHp is never pruned.
   Returns the dropped ops. */
function prunePartyIntents(adoptedDoc) {
  if (!adoptedDoc || !partyIntents.length) return [];
  var chars = syncById(adoptedDoc.characters);
  var tomb = adoptedDoc.deletedCharacters || [];
  var ruleset = adoptedDoc.ruleset || '5e2014';
  var queue = partyIntents;
  var targets = queue.map(function (op) { return intentTargetKeys('party', op); });
  /* Returns the dropped ops: the adopt refreshes a dropped ADD
     (upsertCharacter) from the adopted doc (see adoptPartyDoc) —
     the prune's existence check does not guarantee value equality,
     so a dropped add whose character was edited concurrently would
     otherwise leave a stale local copy with an empty queue. */
  var dropped = [];
  partyIntents = queue.filter(function (op, idx) {
    /* Never sent: pending work, never a prune candidate. */
    if (partyUnconfirmed.indexOf(op) === -1) return true;
    if (!partyIntentReflected(op, chars, tomb, ruleset)) return true;
    /* Reflected, but an earlier queued intent targets the same
       thing: it will still be sent and will overwrite the adopted
       value, so this intent's value is the final one — keep it. */
    for (var j = 0; j < idx; j++) {
      if (intentTargetsOverlap(targets[idx], targets[j])) return true;
    }
    resolveUnconfirmed(partyUnconfirmed, [op]);
    dropped.push(op);
    return false;
  });
  return dropped;
}
/* Is this intent's effect already in the adopted doc? (The value
   comparison only — the unconfirmed and earlier-intent guards live
   in prunePartyIntents.) */
function partyIntentReflected(op, chars, tomb, ruleset) {
  switch (op.op) {
    case 'appendRoll': {
      var ch = chars[op.id];
      if (!ch) return false; /* character unknown: keep (server may reject not-found, handled on adopt) */
      var log = Array.isArray(ch.diceLog) ? ch.diceLog : [];
      for (var i = 0; i < log.length; i++) if (log[i] && log[i].uid === op.entry.uid) return true;
      return false;
    }
    case 'updateCharacter': {
      var c2 = chars[op.id];
      if (!c2) return false;
      return Object.keys(op.fields).every(function (f) { return syncSame(c2[f], op.fields[f]); });
    }
    case 'upsertCharacter': {
      var c4 = chars[op.character.id];
      if (!c4) return false;
      /* A CREATE is satisfied by existence: the add landed (a
         re-upsert of a stale copy would clobber a newer one).
         Later field intents carry any subsequent edit. A REPLACE
         (tagged _replace by the call site, when the id already
         existed) is pruned by VALUE over PARTY_UPDATE_FIELDS
         minus hp: existence says nothing about a replace — the
         id was there before the op was recorded — so a replace
         whose values never landed must stay queued and be
         re-sent. hp is excluded (it moves through adjustHp /
         whole-hp sets, not through the replace's value); diceLog
         is not in PARTY_UPDATE_FIELDS at all. */
      if (op._replace) {
        return PARTY_UPDATE_FIELDS.every(function (f) {
          if (f === 'hp') return true;
          return syncSame(c4[f], op.character[f]);
        });
      }
      return true;
    }
    case 'deleteCharacter':
      /* Tombstoned, or absent from the adopted doc: the delete's
         effect is already there. */
      return tomb.indexOf(op.id) !== -1 || !chars[op.id];
    case 'setRuleset':
      return ruleset === op.ruleset;
    case 'clearDiceLog': {
      var c3 = chars[op.id];
      if (!c3) return false;
      return (Array.isArray(c3.diceLog) ? c3.diceLog.length : 0) === 0;
    }
    default:
      return false; /* adjustHp and anything unknown: never prune */
  }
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
   reflects. Same guards as the party prune (see the header):
   only sent-but-unconfirmed intents are candidates, and an
   intent is kept when an earlier queued intent targets the same
   entity/field. */
function pruneCombatIntents(adoptedDoc) {
  if (!adoptedDoc || !combatIntents.length) return [];
  var entries = syncById(adoptedDoc.entries);
  var tomb = adoptedDoc.deletedEntries || [];
  var queue = combatIntents;
  var targets = queue.map(function (op) { return intentTargetKeys('combat', op); });
  /* Returns the dropped ops (see prunePartyIntents): the adopt
     refreshes a dropped addEntry from the adopted doc. */
  var dropped = [];
  combatIntents = queue.filter(function (op, idx) {
    if (combatUnconfirmed.indexOf(op) === -1) return true;
    if (!combatIntentReflected(op, adoptedDoc, entries, tomb)) return true;
    for (var j = 0; j < idx; j++) {
      if (intentTargetsOverlap(targets[idx], targets[j])) return true;
    }
    resolveUnconfirmed(combatUnconfirmed, [op]);
    dropped.push(op);
    return false;
  });
  return dropped;
}
function combatIntentReflected(op, adoptedDoc, entries, tomb) {
  switch (op.op) {
    case 'setScalar': {
      var cur = op.key === 'fightMode' ? !!adoptedDoc.fightMode : adoptedDoc[op.key];
      if (op.key === 'round') cur = adoptedDoc.round || 1;
      if (op.key === 'current') cur = adoptedDoc.current || 0;
      if (op.key === 'active' || op.key === 'started') cur = !!adoptedDoc[op.key];
      return cur === op.value;
    }
    case 'addEntry':
      return !!entries[op.entry.id];
    case 'updateEntry': {
      var e = entries[op.id];
      if (!e) return false;
      return Object.keys(op.fields).every(function (f) { return syncSame(e[f], op.fields[f]); });
    }
    case 'removeEntry':
      return tomb.indexOf(op.id) !== -1 || !entries[op.id];
    default:
      return false;
  }
}

/* ---- Map ---------------------------------------------------------- */
var MAP_UPDATE_FIELDS = ['size', 'color', 'initials', 'visible', 'name', 'kind', 'charId', 'foeId', 'hp', 'ac', 'conditions', 'aura'];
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
      if (op.image) {
        /* Mirror the server's sanitizeImage (api/map.js): a map
           image is a Blob URL from this store, an https URL
           without whitespace, or a same-origin proxy URL from
           /api/map-image (PR #14: uploads are stored as private
           blobs and served back through the route, so the URL is
           relative, not a Blob URL). Anything else 400s on the
           server, so drop it here instead of queueing a batch that
           can never land (the 400 handler is the backstop for what
           record-time checks cannot catch, e.g. roster-full). */
        var imgUrl = String(op.image.url || '');
        var okImgUrl = /^https:\/\/[^/]+\.blob\.vercel-storage\.com\//.test(imgUrl) ||
          /^https:\/\/[^\s/$.?#].[^\s]*$/.test(imgUrl) ||
          /^\/api\/map-image\?key=maps%2F[a-z0-9]{16}\.(jpg|png|webp)$/.test(imgUrl);
        if (!okImgUrl) { intentWarn('dropped setImage with an invalid image URL'); return false; }
        op.image = syncClone(op.image);
      }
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

/* Drop pending map intents the adopted document already reflects.
   Same guards as the party prune (see the header): only
   sent-but-unconfirmed intents are candidates, and an intent is
   kept when an earlier queued intent targets the same
   entity/field. */
function pruneMapIntents(adoptedDoc) {
  if (!adoptedDoc || !mapIntents.length) return [];
  var tokens = syncById(adoptedDoc.tokens);
  var tomb = adoptedDoc.deletedTokens || [];
  var queue = mapIntents;
  var targets = queue.map(function (op) { return intentTargetKeys('map', op); });
  /* Returns the dropped ops (see prunePartyIntents): the adopt
     refreshes a dropped addToken from the adopted doc. */
  var dropped = [];
  mapIntents = queue.filter(function (op, idx) {
    if (mapUnconfirmed.indexOf(op) === -1) return true;
    if (!mapIntentReflected(op, adoptedDoc, tokens, tomb)) return true;
    for (var j = 0; j < idx; j++) {
      if (intentTargetsOverlap(targets[idx], targets[j])) return true;
    }
    resolveUnconfirmed(mapUnconfirmed, [op]);
    dropped.push(op);
    return false;
  });
  return dropped;
}
function mapIntentReflected(op, adoptedDoc, tokens, tomb) {
  switch (op.op) {
    case 'moveToken': {
      var t = tokens[op.tokenId];
      if (!t) return false;
      return t.x === op.x && t.y === op.y;
    }
    case 'claimToken': {
      var t2 = tokens[op.tokenId];
      if (!t2) return false;
      return (t2.ownerVisitorId || null) === op.ownerVisitorId;
    }
    case 'releaseClaim': {
      var t3 = tokens[op.tokenId];
      if (!t3) return false;
      return !(t3.ownerVisitorId || null);
    }
    case 'setGrid': {
      var g = (adoptedDoc.map && adoptedDoc.map.grid) || {};
      return syncSame(g, op.grid);
    }
    case 'setImage': {
      var im = (adoptedDoc.map && adoptedDoc.map.image) || null;
      return syncSame(im, op.image);
    }
    case 'setName':
      return (adoptedDoc.name || '') === op.name;
    case 'setDm': {
      var dm = adoptedDoc.dm || { visitorId: null, claimedAt: null };
      return syncSame(dm, op.dm);
    }
    case 'addToken':
      return !!tokens[op.token.id];
    case 'deleteToken': {
      /* Tombstoned by charId, or the token itself gone: the
         delete's effect is already there. */
      if (tomb.indexOf(op.tokenId) !== -1) return true;
      return !tokens[op.tokenId];
    }
    case 'clearDeletedTokens':
      return (adoptedDoc.deletedTokens || []).length === 0;
    case 'updateToken': {
      var t4 = tokens[op.tokenId];
      if (!t4) return false;
      return Object.keys(op.fields).every(function (f) { return syncSame(t4[f], op.fields[f]); });
    }
    default:
      return false;
  }
}
