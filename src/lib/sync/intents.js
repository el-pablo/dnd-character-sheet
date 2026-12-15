// ES module port of js/intents.js — intent validation, recording helpers
// and prune logic for the React rebuild.
//
// Shape change vs the original: the original keeps global queues
// (partyIntents / combatIntents / mapIntents) and global unconfirmed
// lists, and record*() pushes to them and calls notifyIntentRecorded
// (window.DND_SYNC). Here the ENGINE owns the queues, so this module
// is pure: validate*() returns a cleaned op (or null when the original
// would have dropped it), buildCharacterFieldIntent() returns an
// updateCharacter op (or null), and prune*() takes (queue,
// unconfirmed, adoptedDoc) and returns { queue, unconfirmed, dropped }.
// No window/document references, no queue globals.
//
// Behaviour (validation rules, prune rules, reflection rules) is
// identical to the original — see SYNC_PROTOCOL.md §2b and §3.

import { PARTY_UPDATE_FIELDS, syncClone, syncSame, syncById, mapTokenKey } from './sync-diff.js';

export const COMBAT_UPDATE_FIELDS = ['name', 'initiative', 'roll', 'dexMod', 'initBonus', 'manual', 'ac', 'hp', 'charId'];
export const MAP_UPDATE_FIELDS = ['size', 'color', 'initials', 'visible', 'name', 'kind', 'charId', 'foeId', 'hp', 'ac', 'conditions', 'aura'];

/* Remove the sent intents from a queue BY IDENTITY — never by
   count. A concurrent prune can shorten the queue while a POST is
   in flight, so splice(0, sent.length) after the 200 would delete
   intents that were never sent. Used by the flush 200 handlers and
   the beacon paths. */
export function drainSentIntents(queue, sent) {
  if (!sent || !sent.length) return queue;
  return queue.filter(function (op) { return sent.indexOf(op) === -1; });
}

/* What an intent targets, as "store:entity:field" keys. An
   entity-wide intent (upsert / add / delete / remove) targets
   "store:entity:*", which overlaps every field of that entity;
   a scalar (ruleset, grid, name, dm, image, deletedTokens) is
   "store:scalar:*". Two intents overlap when they share a store
   and an entity and either side is entity-wide or names the same
   field. The prune guard never drops an intent when an EARLIER
   queued intent overlaps it. */
export function intentTargetKeys(store, op) {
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
export function intentTargetsOverlap(keysA, keysB) {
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
export function stripIntentMeta(ops) {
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

/* ---- Party -------------------------------------------------------- */
/* Validate a party intent the way recordPartyIntent did, and return
   the cleaned op (with the same cloning the original did), or null
   (with a console warning, as the original dropped it) when it is
   malformed. Does NOT push to any queue and does NOT notify. The
   returned op is a fresh object; the input is left untouched. */
export function validatePartyIntent(op) {
  if (!op || typeof op.op !== 'string') { intentWarn('dropped malformed intent (no op type)'); return null; }
  var clean = Object.assign({}, op);
  switch (op.op) {
    case 'adjustHp':
      /* The delta is the ACTION amount (-damage, +heal), never the
         local HP change: a heal at full HP is still +n, and the
         server caps it. A zero delta is a malformed op server-side
         (400 for the whole batch), so it is never recorded. */
      if (!op.id || !Number.isInteger(op.delta) || op.delta === 0) {
        intentWarn('dropped adjustHp with id ' + op.id + ' delta ' + op.delta);
        return null;
      }
      break;
    case 'appendRoll':
      if (!op.id || !op.entry || !op.entry.uid) { intentWarn('dropped appendRoll without a uid'); return null; }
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
      if (!isFinite(+op.entry.total)) { intentWarn('dropped appendRoll with non-numeric total ' + JSON.stringify(op.entry.total)); return null; }
      clean.entry = syncClone(op.entry);
      break;
    case 'updateCharacter': {
      if (!op.id || !op.fields || typeof op.fields !== 'object') { intentWarn('dropped updateCharacter without fields'); return null; }
      var fields = {};
      Object.keys(op.fields).forEach(function (f) {
        if (PARTY_UPDATE_FIELDS.indexOf(f) !== -1) fields[f] = syncClone(op.fields[f]);
      });
      if (!Object.keys(fields).length) return null; /* nothing changed */
      clean.fields = fields;
      break;
    }
    case 'upsertCharacter':
      if (!op.character || !op.character.id) { intentWarn('dropped upsertCharacter without an id'); return null; }
      clean.character = syncClone(op.character);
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
         by value instead. The tag survives the shallow copy above
         (it is a top-level key on the op), so it still reaches the
         prune. */
      break;
    case 'deleteCharacter':
    case 'clearDiceLog':
      if (!op.id) { intentWarn('dropped ' + op.op + ' without an id'); return null; }
      break;
    case 'setRuleset':
      if (['5e2014', '5e2024', 'essentials'].indexOf(op.ruleset) === -1) {
        intentWarn('dropped setRuleset with unknown ruleset ' + op.ruleset);
        return null;
      }
      break;
    default:
      intentWarn('dropped unknown party op ' + op.op);
      return null;
  }
  return clean;
}

/* Pure version of recordCharacterFieldChanges: build an
   updateCharacter op for the whitelisted fields that changed
   between two snapshots of one character, taken synchronously
   around a single user action. hp and diceLog are excluded: pass
   includeHp true only for a whole-hp SET action (a long rest, a
   max change, a typed-in HP value) — never for damage or healing,
   which are adjustHp. Returns null when nothing changed. */
export function buildCharacterFieldIntent(charId, before, after, includeHp) {
  if (!charId || !before || !after) return null;
  var fields = {};
  PARTY_UPDATE_FIELDS.forEach(function (f) {
    if (f === 'diceLog') return;
    if (f === 'hp' && !includeHp) return;
    if (!syncSame(before[f], after[f])) fields[f] = syncClone(after[f]);
  });
  if (!Object.keys(fields).length) return null;
  return { op: 'updateCharacter', id: charId, fields: fields };
}

/* Drop pending party intents the adopted document already reflects
   (the lost-200 backstop). Only intents that were actually sent in
   a batch whose outcome is unknown (the unconfirmed list) are
   candidates, and an intent is kept when an earlier queued intent
   targets the same entity/field. adjustHp is never pruned.
   Returns { queue, unconfirmed, dropped }: the new queue, the new
   unconfirmed list (pruned ops removed from it), and the dropped
   ops. The input arrays are not mutated. */
export function prunePartyIntents(queue, unconfirmed, adoptedDoc) {
  if (!adoptedDoc || !queue || !queue.length) return { queue: queue, unconfirmed: unconfirmed, dropped: [] };
  var chars = syncById(adoptedDoc.characters);
  var tomb = adoptedDoc.deletedCharacters || [];
  var ruleset = adoptedDoc.ruleset || '5e2014';
  var targets = queue.map(function (op) { return intentTargetKeys('party', op); });
  var dropped = [];
  var newQueue = queue.filter(function (op, idx) {
    /* Never sent: pending work, never a prune candidate. */
    if (unconfirmed.indexOf(op) === -1) return true;
    if (!partyIntentReflected(op, chars, tomb, ruleset)) return true;
    /* Reflected, but an earlier queued intent targets the same
       thing: it will still be sent and will overwrite the adopted
       value, so this intent's value is the final one — keep it. */
    for (var j = 0; j < idx; j++) {
      if (intentTargetsOverlap(targets[idx], targets[j])) return true;
    }
    dropped.push(op);
    return false;
  });
  /* The originals resolved each pruned op out of the unconfirmed
     list as it was dropped (resolveUnconfirmed removes pruned ops). */
  var newUnconfirmed = unconfirmed.filter(function (op) { return dropped.indexOf(op) === -1; });
  return { queue: newQueue, unconfirmed: newUnconfirmed, dropped: dropped };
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
/* Validate a combat intent the way recordCombatIntent did, and
   return the cleaned op, or null (with a console warning) when
   malformed. Does NOT push to any queue and does NOT notify. */
export function validateCombatIntent(op) {
  if (!op || typeof op.op !== 'string') { intentWarn('dropped malformed combat intent (no op type)'); return null; }
  var clean = Object.assign({}, op);
  switch (op.op) {
    case 'setScalar':
      if (['active', 'started', 'fightMode', 'round', 'current'].indexOf(op.key) === -1) {
        intentWarn('dropped setScalar with unknown key ' + op.key);
        return null;
      }
      break;
    case 'addEntry':
      if (!op.entry || !op.entry.id || !op.entry.name) { intentWarn('dropped addEntry without an id/name'); return null; }
      clean.entry = syncClone(op.entry);
      break;
    case 'updateEntry': {
      if (!op.id || !op.fields || typeof op.fields !== 'object') { intentWarn('dropped updateEntry without fields'); return null; }
      var fields = {};
      Object.keys(op.fields).forEach(function (f) {
        if (COMBAT_UPDATE_FIELDS.indexOf(f) !== -1) fields[f] = syncClone(op.fields[f]);
      });
      if (!Object.keys(fields).length) return null;
      clean.fields = fields;
      break;
    }
    case 'removeEntry':
      if (!op.id) { intentWarn('dropped removeEntry without an id'); return null; }
      break;
    default:
      intentWarn('dropped unknown combat op ' + op.op);
      return null;
  }
  return clean;
}

/* Drop pending combat intents the adopted document already
   reflects. Same guards as the party prune: only sent-but-
   unconfirmed intents are candidates, and an intent is kept when
   an earlier queued intent targets the same entity/field.
   Returns { queue, unconfirmed, dropped }; inputs not mutated. */
export function pruneCombatIntents(queue, unconfirmed, adoptedDoc) {
  if (!adoptedDoc || !queue || !queue.length) return { queue: queue, unconfirmed: unconfirmed, dropped: [] };
  var entries = syncById(adoptedDoc.entries);
  var tomb = adoptedDoc.deletedEntries || [];
  var targets = queue.map(function (op) { return intentTargetKeys('combat', op); });
  var dropped = [];
  var newQueue = queue.filter(function (op, idx) {
    if (unconfirmed.indexOf(op) === -1) return true;
    if (!combatIntentReflected(op, adoptedDoc, entries, tomb)) return true;
    for (var j = 0; j < idx; j++) {
      if (intentTargetsOverlap(targets[idx], targets[j])) return true;
    }
    dropped.push(op);
    return false;
  });
  var newUnconfirmed = unconfirmed.filter(function (op) { return dropped.indexOf(op) === -1; });
  return { queue: newQueue, unconfirmed: newUnconfirmed, dropped: dropped };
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
/* Validate a map intent the way recordMapIntent did, and return
   the cleaned op, or null (with a console warning) when malformed.
   Does NOT push to any queue and does NOT notify. */
export function validateMapIntent(op) {
  if (!op || typeof op.op !== 'string') { intentWarn('dropped malformed map intent (no op type)'); return null; }
  var clean = Object.assign({}, op);
  switch (op.op) {
    case 'moveToken':
      if (!op.tokenId || typeof op.x !== 'number' || typeof op.y !== 'number') {
        intentWarn('dropped moveToken without a tokenId/position');
        return null;
      }
      break;
    case 'claimToken':
    case 'releaseClaim':
      if (!op.tokenId || !op.ownerVisitorId) { intentWarn('dropped ' + op.op + ' without a tokenId/owner'); return null; }
      break;
    case 'setGrid':
      if (!op.grid || typeof op.grid !== 'object') { intentWarn('dropped setGrid without a grid'); return null; }
      clean.grid = syncClone(op.grid);
      break;
    case 'setImage':
      if (op.image !== null && (typeof op.image !== 'object')) { intentWarn('dropped setImage with a bad image'); return null; }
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
        if (!okImgUrl) { intentWarn('dropped setImage with an invalid image URL'); return null; }
        clean.image = syncClone(op.image);
      }
      break;
    case 'setName':
      clean.name = String(op.name || '');
      break;
    case 'setDm':
      if (!op.dm || typeof op.dm !== 'object') { intentWarn('dropped setDm without a dm object'); return null; }
      clean.dm = syncClone(op.dm);
      break;
    case 'addToken':
      if (!op.token || !op.token.id || !op.token.name) { intentWarn('dropped addToken without an id/name'); return null; }
      clean.token = mapTokenKey(op.token);
      break;
    case 'deleteToken':
      if (!op.tokenId) { intentWarn('dropped deleteToken without a tokenId'); return null; }
      break;
    case 'clearDeletedTokens':
      break;
    case 'updateToken': {
      if (!op.tokenId || !op.fields || typeof op.fields !== 'object') { intentWarn('dropped updateToken without fields'); return null; }
      var fields = {};
      Object.keys(op.fields).forEach(function (f) {
        /* x/y/ownerVisitorId are NOT updatable here — they go
           through moveToken / claimToken / releaseClaim. */
        if (MAP_UPDATE_FIELDS.indexOf(f) !== -1) fields[f] = syncClone(op.fields[f]);
      });
      if (!Object.keys(fields).length) return null;
      clean.fields = fields;
      break;
    }
    default:
      intentWarn('dropped unknown map op ' + op.op);
      return null;
  }
  return clean;
}

/* Drop pending map intents the adopted document already reflects.
   Same guards as the party prune: only sent-but-unconfirmed
   intents are candidates, and an intent is kept when an earlier
   queued intent targets the same entity/field.
   Returns { queue, unconfirmed, dropped }; inputs not mutated. */
export function pruneMapIntents(queue, unconfirmed, adoptedDoc) {
  if (!adoptedDoc || !queue || !queue.length) return { queue: queue, unconfirmed: unconfirmed, dropped: [] };
  var tokens = syncById(adoptedDoc.tokens);
  var tomb = adoptedDoc.deletedTokens || [];
  var targets = queue.map(function (op) { return intentTargetKeys('map', op); });
  var dropped = [];
  var newQueue = queue.filter(function (op, idx) {
    if (unconfirmed.indexOf(op) === -1) return true;
    if (!mapIntentReflected(op, adoptedDoc, tokens, tomb)) return true;
    for (var j = 0; j < idx; j++) {
      if (intentTargetsOverlap(targets[idx], targets[j])) return true;
    }
    dropped.push(op);
    return false;
  });
  var newUnconfirmed = unconfirmed.filter(function (op) { return dropped.indexOf(op) === -1; });
  return { queue: newQueue, unconfirmed: newUnconfirmed, dropped: dropped };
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
