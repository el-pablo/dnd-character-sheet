"use strict";
/* ============ Sync diff + merge (ops protocol) ============
   Pure functions, no DOM, no network. See SYNC_PROTOCOL.md.
   The client never POSTs a whole document: at flush time it diffs its
   local state against the last-adopted server state and sends only the
   resulting ops. On a poll it merges a newer server document into
   local state with a 3-way merge: the local edit set is
   diff(adopted, local); for each entity the server changed, a
   locally-touched entity keeps its local value (it will win on the
   next flush), everything else adopts the server value; server
   tombstones drop the entity locally, never resurrect it.

   Merge granularity: per entity id for characters / entries / tokens;
   per field-group where fields are independent (token x/y is one
   group, ownerVisitorId another; combat scalars last-write-wins by
   flush order). Concurrent edits to the SAME character from two
   browsers: the later flushed write wins for that character. */

/* JSON equality that treats key order as irrelevant (both sides come
   through JSON round-trips, but belt and braces). */
function syncSame(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function syncClone(o) {
  return o === undefined ? undefined : JSON.parse(JSON.stringify(o));
}
function syncById(list) {
  var m = {};
  (list || []).forEach(function (x) { if (x && x.id) m[x.id] = x; });
  return m;
}

/* ---- Party -------------------------------------------------------- */
function diffParty(adopted, localChars, localRuleset) {
  var ops = [];
  var removals = []; /* ids to drop locally: server tombstoned them */
  var aChars = syncById(adopted && adopted.characters);
  var lChars = syncById(localChars);
  var tomb = (adopted && adopted.deletedCharacters) || [];
  /* Local characters the server tombstoned: drop them locally, never
     re-upsert. (A delete elsewhere wins over a stale local copy.) */
  Object.keys(lChars).forEach(function (id) {
    if (tomb.indexOf(id) !== -1) removals.push(id);
  });
  /* Upserts: new or changed characters (excluding tombstoned ones). */
  Object.keys(lChars).forEach(function (id) {
    if (tomb.indexOf(id) !== -1) return;
    if (!aChars[id] || !syncSame(aChars[id], lChars[id])) {
      ops.push({ op: 'upsertCharacter', character: syncClone(lChars[id]) });
    }
  });
  /* Deletes: in the adopted doc but gone locally. */
  Object.keys(aChars).forEach(function (id) {
    if (!lChars[id]) ops.push({ op: 'deleteCharacter', id: id });
  });
  /* Ruleset. */
  var aRuleset = (adopted && adopted.ruleset) || '5e2014';
  if ((localRuleset || '5e2014') !== aRuleset) {
    ops.push({ op: 'setRuleset', ruleset: localRuleset || '5e2014' });
  }
  return { ops: ops, removals: removals };
}

/* Merge a newer server party doc into local characters. Returns the
   new local character list (the caller assigns it to state.characters
   and saves locally). */
function mergeParty(adopted, server, localChars) {
  var localOps = diffParty(adopted, localChars).ops;
  var touched = {};
  localOps.forEach(function (op) {
    if (op.character) touched[op.character.id] = true;
    if (op.id) touched[op.id] = true;
  });
  var aChars = syncById(adopted && adopted.characters);
  var sChars = syncById(server && server.characters);
  var lChars = syncById(localChars);
  var tomb = (server && server.deletedCharacters) || [];
  var out = [];
  var seen = {};
  /* Server characters first (server order is the shared order). */
  Object.keys(sChars).forEach(function (id) {
    seen[id] = true;
    if (tomb.indexOf(id) !== -1) return; /* cannot happen; defensive */
    if (touched[id]) {
      /* This session edited this character: the local object is the
         live one the open sheet is bound to — keep its identity, so
         edits made after this adoption still reach state.characters
         instead of a detached copy. (Cloning here used to orphan the
         open sheet: the next roll edited the old object, the flush
         diffed the new clones and found nothing, and the roll was
         silently lost.) */
      if (lChars[id]) { out.push(lChars[id]); return; }
      return; /* local deleted it: the delete stands, do not resurrect */
    }
    /* Unchanged remotely (same content as the local copy): keep the
       local object for the same reason. Only a genuine remote change
       replaces the object — and then the caller re-binds the sheet. */
    if (lChars[id] && syncSame(lChars[id], sChars[id])) { out.push(lChars[id]); return; }
    out.push(syncClone(sChars[id]));
  });
  /* Local-only characters the server has never seen (pending adds). */
  Object.keys(lChars).forEach(function (id) {
    if (seen[id]) return;
    if (tomb.indexOf(id) !== -1) return; /* tombstoned: drop */
    out.push(lChars[id]);
  });
  /* A local character the server deleted (and local did not touch):
     it is absent from sChars and from the loop above, so it is gone.
     A local character the server deleted that local DID touch: the
     delete wins — the tombstone check above drops it. (A delete is
     the one edit that always wins: re-creating a deleted character
     is a new import with a new id.) */
  return out;
}

/* ---- Combat ------------------------------------------------------- */
/* The canonical comparable form of a tracker entry: only the fields
   the server keeps (api/combat.js sanitizeEntries). Comparing raw
   entries would show a permanent diff for fields the server strips
   (e.g. hp on a character entry), and the client would re-send the
   same update forever. */
function combatEntryKey(e) {
  if (!e) return null;
  var out = {
    id: e.id, charId: e.charId || null, name: e.name || '',
    initiative: Math.max(0, +e.initiative || 0),
    roll: Math.max(0, +e.roll || 0),
    dexMod: +e.dexMod || 0, initBonus: +e.initBonus || 0,
    manual: !!e.manual,
    ac: (e.ac === null || e.ac === undefined || e.ac === '') ? null : +e.ac
  };
  if (e.manual && e.hp && typeof e.hp === 'object') {
    out.hp = {
      current: Math.max(0, +e.hp.current || 0),
      max: Math.max(1, +e.hp.max || 10)
    };
  }
  return out;
}
function combatEntryFields(a, b) {
  /* The fields of an updateEntry op that turn a into b. */
  var ka = combatEntryKey(a), kb = combatEntryKey(b);
  var fields = {};
  Object.keys(kb).forEach(function (k) {
    if (k === 'id') return;
    if (!syncSame(ka[k], kb[k])) fields[k] = syncClone(kb[k]);
  });
  return fields;
}

function diffCombat(adopted, localCombat, localFightMode) {
  var ops = [];
  var removals = []; /* entry ids to drop locally (server tombstoned) */
  var a = adopted || {};
  var aEntries = syncById(a.entries);
  var lEntries = syncById(localCombat.entries);
  var tomb = a.deletedEntries || [];
  Object.keys(lEntries).forEach(function (id) {
    if (tomb.indexOf(id) !== -1) removals.push(id);
  });
  Object.keys(lEntries).forEach(function (id) {
    if (tomb.indexOf(id) !== -1) return;
    if (!aEntries[id]) {
      ops.push({ op: 'addEntry', entry: syncClone(combatEntryKey(lEntries[id])) });
    } else if (!syncSame(combatEntryKey(aEntries[id]), combatEntryKey(lEntries[id]))) {
      var fields = combatEntryFields(aEntries[id], lEntries[id]);
      if (Object.keys(fields).length) ops.push({ op: 'updateEntry', id: id, fields: fields });
    }
  });
  Object.keys(aEntries).forEach(function (id) {
    if (!lEntries[id]) ops.push({ op: 'removeEntry', id: id });
  });
  /* Scalars: local fightMode is a separate variable from combat. */
  var scalars = [
    ['active', !!localCombat.active], ['started', !!localCombat.started],
    ['round', localCombat.round || 1], ['current', localCombat.current || 0],
    ['fightMode', !!localFightMode]
  ];
  scalars.forEach(function (kv) {
    var key = kv[0], val = kv[1];
    var aVal = (key === 'fightMode') ? !!a.fightMode : (key === 'round' ? (a.round || 1) : key === 'current' ? (a.current || 0) : !!a[key]);
    if (val !== aVal) ops.push({ op: 'setScalar', key: key, value: val });
  });
  return { ops: ops, removals: removals };
}

function mergeCombat(adopted, server, localCombat, localFightMode) {
  var localOps = diffCombat(adopted, localCombat, localFightMode).ops;
  var touched = {};
  localOps.forEach(function (op) {
    if (op.id) touched[op.id] = true;
    if (op.entry) touched[op.entry.id] = true;
  });
  var touchedScalar = {};
  localOps.forEach(function (op) { if (op.op === 'setScalar') touchedScalar[op.key] = true; });
  var aEntries = syncById((adopted || {}).entries);
  var sEntries = syncById(server.entries);
  var lEntries = syncById(localCombat.entries);
  var tomb = server.deletedEntries || [];
  var entries = [];
  Object.keys(sEntries).forEach(function (id) {
    if (tomb.indexOf(id) !== -1) return;
    if (touched[id]) {
      if (lEntries[id]) { entries.push(syncClone(lEntries[id])); return; }
      return; /* local removed it: the removal stands */
    }
    entries.push(syncClone(sEntries[id]));
  });
  Object.keys(lEntries).forEach(function (id) {
    if (sEntries[id]) return;
    if (tomb.indexOf(id) !== -1) return;
    entries.push(syncClone(lEntries[id]));
  });
  /* Preserve the server's entry order for entries the server knows
     (the turn order), with locally-touched ones in place; local-only
     entries go at the end. */
  var out = {
    active: touchedScalar.active ? !!localCombat.active : !!server.active,
    started: touchedScalar.started ? !!localCombat.started : !!server.started,
    round: touchedScalar.round ? (localCombat.round || 1) : (server.round || 1),
    current: touchedScalar.current ? (localCombat.current || 0) : (server.current || 0),
    entries: entries
  };
  var outFightMode = touchedScalar.fightMode ? !!localFightMode : !!server.fightMode;
  return { combat: out, fightMode: outFightMode };
}

/* ---- Map ---------------------------------------------------------- */
/* The comparable form of a token for diffing: only the fields the map
   sync owns. The display-only HP / AC / condition / name copies are
   refreshed from the party on render (refreshTokenCopies) and are NOT
   map mutations — comparing them would mark the map dirty on every
   render. */
function mapTokenKey(t) {
  if (!t) return null;
  return {
    id: t.id, kind: t.kind || 'character', charId: t.charId || null,
    foeId: t.foeId || null, name: t.name || '',
    x: t.x, y: t.y, size: t.size || 1,
    color: t.color || '#6b5f52', initials: t.initials || '',
    ownerVisitorId: t.ownerVisitorId || null,
    movedBy: t.movedBy ? { visitorId: t.movedBy.visitorId || null, at: t.movedBy.at || null } : null,
    visible: t.visible !== false
  };
}
function mapTokenPosKey(t) { return [t.x, t.y, t.movedBy ? (t.movedBy.visitorId + '@' + t.movedBy.at) : '']; }

function diffMap(adopted, local, forceClaims) {
  var ops = [];
  var removals = []; /* token ids to drop locally (charId tombstoned) */
  var a = adopted || {};
  var aTokens = syncById(a.tokens);
  var lTokens = syncById(local.tokens);
  var tomb = a.deletedTokens || [];
  Object.keys(lTokens).forEach(function (id) {
    var t = lTokens[id];
    if (t.kind === 'character' && t.charId && tomb.indexOf(t.charId) !== -1) removals.push(id);
  });
  Object.keys(lTokens).forEach(function (id) {
    var t = lTokens[id];
    if (t.kind === 'character' && t.charId && tomb.indexOf(t.charId) !== -1) return;
    if (!aTokens[id]) {
      ops.push({ op: 'addToken', token: syncClone(mapTokenKey(t)) });
      return;
    }
    var ak = mapTokenKey(aTokens[id]), lk = mapTokenKey(t);
    if (syncSame(ak, lk)) return;
    /* Position (and who moved it) is one field-group; ownership
       another; everything else goes through updateToken. */
    if (!syncSame(mapTokenPosKey(ak), mapTokenPosKey(lk))) {
      ops.push({ op: 'moveToken', tokenId: id, x: lk.x, y: lk.y, movedBy: lk.movedBy });
    }
    if ((ak.ownerVisitorId || null) !== (lk.ownerVisitorId || null)) {
      if (lk.ownerVisitorId) {
        /* A deliberate Take-over (the picker confirmed it) carries
           force:true; an ordinary first claim does not, so two
           browsers claiming at once cannot steal each other's claim
           on rebase — first claim wins, a takeover is explicit. */
        var claimOp = { op: 'claimToken', tokenId: id, ownerVisitorId: lk.ownerVisitorId };
        if (forceClaims && forceClaims[id]) claimOp.force = true;
        ops.push(claimOp);
      }
      else ops.push({ op: 'releaseClaim', tokenId: id, ownerVisitorId: ak.ownerVisitorId });
    }
    var fields = {};
    ['size', 'color', 'initials', 'visible', 'name', 'kind', 'charId', 'foeId'].forEach(function (f) {
      if (!syncSame(ak[f], lk[f])) fields[f] = syncClone(lk[f]);
    });
    if (Object.keys(fields).length) ops.push({ op: 'updateToken', tokenId: id, fields: fields });
  });
  Object.keys(aTokens).forEach(function (id) {
    if (!lTokens[id]) ops.push({ op: 'deleteToken', tokenId: id });
  });
  /* Scalars / sub-objects. */
  var aGrid = (a.map && a.map.grid) || {};
  var lGrid = (local.map && local.map.grid) || {};
  if (!syncSame(aGrid, lGrid)) ops.push({ op: 'setGrid', grid: syncClone(lGrid) });
  var aImg = (a.map && a.map.image) || null;
  var lImg = (local.map && local.map.image) || null;
  if (!syncSame(aImg, lImg)) ops.push({ op: 'setImage', image: syncClone(lImg) });
  if ((a.name || '') !== (local.name || '')) ops.push({ op: 'setName', name: local.name || '' });
  var aDm = a.dm || { visitorId: null, claimedAt: null };
  var lDm = local.dm || { visitorId: null, claimedAt: null };
  if (!syncSame(aDm, lDm)) ops.push({ op: 'setDm', dm: syncClone(lDm) });
  /* deletedTokens: the client clears the list with "Refresh tokens
     from party"; a deletion is already covered by deleteToken ops
     above. Only the clear needs an op. */
  if ((a.deletedTokens || []).length && !(local.deletedTokens || []).length) {
    ops.push({ op: 'clearDeletedTokens' });
  }
  return { ops: ops, removals: removals };
}

function mergeMap(adopted, server, local) {
  var localOps = diffMap(adopted, local).ops;
  var touched = {};
  localOps.forEach(function (op) {
    if (op.tokenId) touched[op.tokenId] = true;
    if (op.token) touched[op.token.id] = true;
  });
  var touchedScalar = {};
  localOps.forEach(function (op) {
    if (op.op === 'setGrid') touchedScalar.grid = true;
    if (op.op === 'setImage') touchedScalar.image = true;
    if (op.op === 'setName') touchedScalar.name = true;
    if (op.op === 'setDm') touchedScalar.dm = true;
    if (op.op === 'clearDeletedTokens') touchedScalar.deletedTokens = true;
  });
  var sTokens = syncById(server.tokens);
  var lTokens = syncById(local.tokens);
  var tomb = server.deletedTokens || [];
  var tokens = [];
  Object.keys(sTokens).forEach(function (id) {
    var st = sTokens[id];
    if (st.kind === 'character' && st.charId && tomb.indexOf(st.charId) !== -1) return;
    if (touched[id]) {
      if (lTokens[id]) { tokens.push(syncClone(lTokens[id])); return; }
      return; /* local deleted it: the delete stands */
    }
    tokens.push(syncClone(st));
  });
  Object.keys(lTokens).forEach(function (id) {
    if (sTokens[id]) return;
    var lt = lTokens[id];
    if (lt.kind === 'character' && lt.charId && tomb.indexOf(lt.charId) !== -1) return;
    tokens.push(syncClone(lt));
  });
  var out = syncClone(server);
  out.tokens = tokens;
  if (touchedScalar.grid) out.map.grid = syncClone(local.map.grid);
  if (touchedScalar.image) out.map.image = syncClone(local.map.image);
  if (touchedScalar.name) out.name = local.name;
  if (touchedScalar.dm) out.dm = syncClone(local.dm);
  if (touchedScalar.deletedTokens) out.deletedTokens = syncClone(local.deletedTokens);
  /* Reserved slots are never mutated by this client build: the server
     is always the truth for fog / combat / templates / pings. */
  return out;
}
