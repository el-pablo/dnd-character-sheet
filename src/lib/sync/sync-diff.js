// ES module port of js/sync-diff.js — same pure functions, named exports.
/* ============ Sync diff + merge (ops protocol) ============
   Pure functions, no DOM, no network. See SYNC_PROTOCOL.md.
   The client never POSTs a whole document. Ops are RECORDED at the
   moment the user acts (js/intents.js) and the flush drains the
   recorded queue — the diff* functions below are NOT the flush path
   any more (roadmap item 2). They survive for two purposes: (a) the
   merges' fallback, when no pending-intent set is passed — the local
   edit set is diff(adopted, local); (b) the test fuzzer's old/diff
   models (tests/independent/convergence.js).
   On a poll the client merges a newer server document into local
   state with a 3-way merge: for each entity the server changed, a
   locally-touched entity keeps its local value (it will win on the
   next flush), everything else adopts the server value; server
   tombstones drop the entity locally, never resurrect it. Which
   entities are "locally touched" is read from the pending intents
   when the caller passes them (mergeParty's pendingDeletes,
   mergeCombat's / mergeMap's pendingIntents); otherwise it falls
   back to the diff. A local absence stands as a delete ONLY when a
   delete/remove intent is pending for that id — without it, the
   merge restores the server's copy.

   Merge granularity: per entity id for characters / entries / tokens;
   per field-group where fields are independent (token x/y is one
   group, ownerVisitorId another; combat scalars last-write-wins by
   flush order). For CHARACTERS the merge is per FIELD (30 Nov 2026):
   HP is a relative delta (adjustHp) rebased onto the server's HP, new
   dice-log entries are appended (appendRoll), and every other
   top-level field is last-write-wins per field (updateCharacter) —
   so a DM's damage and a player's roll on the same character, made
   from the same stale baseline, both survive a 409 rebase. A
   whole-character upsert is only ever sent for a genuinely new
   character (or a Foundry import). See SYNC_PROTOCOL.md §2. */

/* Canonical JSON: the same value stringifies the same way whatever
   order its object keys arrived in. Postgres jsonb reorders keys
   (by length, then bytewise — hp comes back {max,temp,current}),
   so a plain JSON.stringify comparison sees a "change" where the
   values are identical, and the sheet toasts on its own first
   write of a session (toast key-order fix, 6 Dec 2026). Same shape
   as the migrate script's canonical() in
   scripts/migrate-blob-to-pg.js, which is Node-only — the browser
   bundle needs its own. Any deterministic key order works here:
   both sides are sorted the same way before comparing. */
export function syncCanonical(value) {
  if (Array.isArray(value)) return value.map(syncCanonical);
  if (value && typeof value === 'object') {
    var out = {};
    Object.keys(value).sort().forEach(function (k) { out[k] = syncCanonical(value[k]); });
    return out;
  }
  return value;
}
export function syncCanonicalJson(value) {
  return JSON.stringify(syncCanonical(value));
}

/* JSON equality that treats key order as irrelevant (both sides come
   through JSON round-trips, but belt and braces). */
export function syncSame(a, b) {
  return syncCanonicalJson(a) === syncCanonicalJson(b);
}
export function syncClone(o) {
  return o === undefined ? undefined : JSON.parse(JSON.stringify(o));
}
export function syncById(list) {
  var m = {};
  (list || []).forEach(function (x) { if (x && x.id) m[x.id] = x; });
  return m;
}

/* ---- Party -------------------------------------------------------- */
/* The top-level fields updateCharacter may replace whole
   (SYNC_PROTOCOL.md §2). hp is a SET (a max change, a long rest); hp
   changes from damage/healing go through adjustHp instead. diceLog is
   never here: new entries go through appendRoll, a full clear through
   clearDiceLog. */
export const PARTY_UPDATE_FIELDS = ['name', 'level', 'race', 'className', 'background', 'alignment', 'player', 'xp', 'speed', 'ac', 'abilities', 'saveProf', 'skills', 'initMisc', 'hitDice', 'deathSaves', 'conditions', 'inspiration', 'attacks', 'spells', 'spellSlots', 'spellcastingAbility', 'inventory', 'coins', 'features', 'proficiencies', 'notes', 'story', 'limitedFeatures', 'autoFeatures', 'appliedRaceASI', 'autoAC', 'hp'];

/* hp as stored on a character, with safe defaults. */
export function partyHpOf(c) {
  var hp = (c && c.hp && typeof c.hp === 'object') ? c.hp : {};
  return {
    current: Math.max(0, +hp.current || 0),
    max: Math.max(1, +hp.max || 1),
    temp: Math.max(0, +hp.temp || 0)
  };
}
/* Apply a relative HP delta with the same rules as dmPartyHp
   (js/combat.js) and the server's adjustHp: temp absorbs first,
   current floors at 0, healing caps at max. Returns the new hp. */
export function partyApplyHpDelta(hp, delta) {
  var cur = partyHpOf({ hp: hp });
  if (delta > 0) {
    cur.current = Math.min(cur.max, cur.current + delta);
  } else {
    var amt = -delta;
    var absorbed = Math.min(cur.temp, amt);
    cur.temp -= absorbed;
    cur.current = Math.max(0, cur.current - (amt - absorbed));
  }
  return cur;
}
/* How an hp change (adopted -> local) is expressed as an op:
   - max changed, temp raised, or temp dropped while current rose
     (a long rest, a direct temp edit): a whole-hp SET via
     updateCharacter — the change is not a damage/heal delta.
   - anything else (damage with temp absorption, damage with no temp,
     healing, a typed-in current value): adjustHp with the TOTAL delta
     (current + temp), so concurrent damage and healing both count
     instead of last-write-wins. The one known imprecision: a typed-in
     current value while temp HP is present is applied as a total-HP
     change (temp absorbs first), so the temp/current split can move
     while the total stays exact — see SYNC_PROTOCOL.md §2. */
export function partyHpOp(aChar, lChar) {
  var a = partyHpOf(aChar), l = partyHpOf(lChar);
  if (syncSame(a, l)) return null;
  if (l.max !== a.max) return { kind: 'set' };
  var totalDelta = (l.current + l.temp) - (a.current + a.temp);
  if (l.temp !== a.temp) {
    if (l.temp < a.temp && totalDelta < 0) return { kind: 'delta', delta: totalDelta };
    return { kind: 'set' };
  }
  if (totalDelta === 0) return null;
  return { kind: 'delta', delta: totalDelta };
}
/* The fine-grained form of one character's change (adopted -> local):
   an hp op (adjustHp delta or whole-hp set), dice-log ops, and the
   changed whitelisted fields. Shared by diffParty (what to send) and
   mergeParty (what I touched, for the 3-way rebase). */
export function partyCharFieldDiff(aChar, lChar) {
  var out = { hpOp: null, logOps: [], fields: {} };
  if (!aChar || !lChar) return out;
  out.hpOp = partyHpOp(aChar, lChar);
  /* Dice log: new entries (uids in local but not in adopted) become
     appendRoll, oldest first — the server unshifts each one, so
     sending oldest-first restores the local newest-first order.
     Entries without a uid are legacy (pre-seeded, e.g. Corvum's
     example log): they can only have come from the server, so there
     is nothing new to send. A local log that is empty while the
     adopted one is not is a Clear — clearDiceLog, carrying the
     entries this client had seen (the adopted log): uids for uid'd
     entries, full entries for legacy ones (no uid to name them by).
     The server removes only those, so a clear can never delete an
     entry the client had not seen — a server-generated drop entry
     that landed during the client's own flush is in neither list. */
  var aLog = Array.isArray(aChar.diceLog) ? aChar.diceLog : [];
  var lLog = Array.isArray(lChar.diceLog) ? lChar.diceLog : [];
  if (!lLog.length && aLog.length) {
    var seenUids = [];
    var seenLegacy = [];
    aLog.forEach(function (e) {
      if (!e) return;
      if (e.uid) seenUids.push(e.uid);
      else seenLegacy.push(syncClone(e));
    });
    out.logOps.push({ op: 'clearDiceLog', id: lChar.id, uids: seenUids, legacy: seenLegacy });
  } else {
    var aUids = {};
    aLog.forEach(function (e) { if (e && e.uid) aUids[e.uid] = true; });
    var fresh = [];
    lLog.forEach(function (e) { if (e && e.uid && !aUids[e.uid]) fresh.push(e); });
    for (var i = fresh.length - 1; i >= 0; i--) {
      out.logOps.push({ op: 'appendRoll', id: lChar.id, entry: syncClone(fresh[i]) });
    }
  }
  PARTY_UPDATE_FIELDS.forEach(function (f) {
    if (f === 'hp') return; /* hp goes through hpOp above */
    if (!syncSame(aChar[f], lChar[f])) out.fields[f] = syncClone(lChar[f]);
  });
  return out;
}

export function diffParty(adopted, localChars, localRuleset) {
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
  /* Fine-grained ops per changed character (upsert only for genuinely
     new characters). Log ops come FIRST: when the change is lethal
     damage the dealing browser logged the drop locally, and the
     server's adjustHp must see that entry before it decides whether
     to add its own — otherwise the drop is logged twice. */
  Object.keys(lChars).forEach(function (id) {
    if (tomb.indexOf(id) !== -1) return;
    if (!aChars[id]) {
      ops.push({ op: 'upsertCharacter', character: syncClone(lChars[id]) });
      return;
    }
    if (syncSame(aChars[id], lChars[id])) return;
    var d = partyCharFieldDiff(aChars[id], lChars[id]);
    d.logOps.forEach(function (op) { ops.push(op); });
    if (d.hpOp) {
      if (d.hpOp.kind === 'delta') ops.push({ op: 'adjustHp', id: id, delta: d.hpOp.delta });
      else d.fields.hp = syncClone(partyHpOf(lChars[id]));
    }
    if (Object.keys(d.fields).length) ops.push({ op: 'updateCharacter', id: id, fields: d.fields });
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

/* Field-level 3-way merge for one character this session touched:
   `a` is the baseline it was touched against, `s` is the server's
   version, `l` is the live local object. The merged content is
   written INTO `l` (identity preserved, so the open sheet stays
   bound). Rules per field: an hp delta is rebased onto the server's
   HP; a whole-hp set wins; my new dice-log entries go on top of the
   server's log; every other field I changed wins, everything else is
   the server's. */
export function mergePartyChar(a, s, l, touchedFields) {
  var merged = syncClone(s);
  var d = partyCharFieldDiff(a, l);
  /* Set when the hpOp mirror below clears death saves: a net-zero
     death-save toggle in the same batch must not resurrect them
     (the touched-field preservation runs after the mirror). */
  var hpMirrorClearedDeathSaves = false;
  if (d.hpOp) {
    if (d.hpOp.kind === 'delta') {
      merged.hp = partyApplyHpDelta(s.hp, d.hpOp.delta);
      /* The server's adjustHp clears death saves when the rebased HP
         rises above 0 from 0 — mirror it here when I did not touch
         death saves myself (my own death-save change wins below). */
      if (!d.fields.deathSaves && partyHpOf(s).current === 0 && merged.hp.current > 0) {
        merged.deathSaves = { succ: 0, fail: 0 };
        hpMirrorClearedDeathSaves = true;
      }
    } else {
      merged.hp = syncClone(partyHpOf(l));
    }
  }
  /* Dice log: my new entries on top of the server's log (deduped by
     uid, newest first, capped at 60). A clear keeps only entries the
     server gained since my baseline (another browser's new rolls). */
  var aLog = Array.isArray(a.diceLog) ? a.diceLog : [];
  var sLog = Array.isArray(s.diceLog) ? s.diceLog : [];
  var lLog = Array.isArray(l.diceLog) ? l.diceLog : [];
  if (!lLog.length && aLog.length) {
    var aUids = {};
    aLog.forEach(function (e) { if (e && e.uid) aUids[e.uid] = true; });
    merged.diceLog = sLog.filter(function (e) { return e && e.uid && !aUids[e.uid]; });
  } else {
    var aUids2 = {};
    aLog.forEach(function (e) { if (e && e.uid) aUids2[e.uid] = true; });
    var seen = {};
    var myNew = [];
    lLog.forEach(function (e) {
      if (e && e.uid && !aUids2[e.uid] && !seen[e.uid]) { seen[e.uid] = true; myNew.push(syncClone(e)); }
    });
    var rest = [];
    sLog.forEach(function (e) {
      if (e && e.uid) {
        if (!seen[e.uid]) { seen[e.uid] = true; rest.push(syncClone(e)); }
      } else {
        rest.push(syncClone(e)); /* legacy entries: keep the server's copy */
      }
    });
    merged.diceLog = myNew.concat(rest).slice(0, 60);
  }
  /* Every other field I changed wins; everything else is the server's. */
  Object.keys(d.fields).forEach(function (f) {
    if (f === 'hp') return; /* handled above */
    merged[f] = syncClone(d.fields[f]);
  });
  /* Intent-aware (roadmap item 2): a field with a pending intent is
     touched even when the local value nets back to the baseline
     (A->B->A) — the diff above is empty for it, but the intent
     still stands and the local value is its net effect. Without
     this the merge takes the server's intermediate value and the
     flushed intent's effect is lost from the local copy: seed 4243
     (inspiration toggled on then off before a 409) ends with the
     local inspiration true while the server holds false, an empty
     queue, and no way back. mergeCombat / mergeMap already read
     the pending intents this way; mergeParty is the last one to
     catch up. hp / diceLog are excluded: hp has its own rebase
     above and post-flush reconcile, and diceLog has its own
     uid-based merge below. deathSaves is included (fifth review,
     6141811208): the same A->B->A hole left a toggled death save
     taking the server's intermediate value. The one exception is
     when the hpOp mirror above just cleared death saves (a heal
     from 0 HP clears them on the server) — a net-zero death-save
     toggle in the same batch must not resurrect them, so the
     preservation is skipped then. */
  if (touchedFields) {
    Object.keys(touchedFields).forEach(function (f) {
      if (f === 'hp' || f === 'diceLog') return;
      if (f === 'deathSaves' && hpMirrorClearedDeathSaves) return;
      if (PARTY_UPDATE_FIELDS.indexOf(f) === -1) return;
      if (f in d.fields) return; /* already kept above */
      if (l[f] !== undefined) merged[f] = syncClone(l[f]);
    });
  }
  /* Write the merged content into the live local object, preserving
     its identity (the open sheet is bound to it). */
  Object.keys(merged).forEach(function (k) { l[k] = merged[k]; });
  Object.keys(l).forEach(function (k) { if (!(k in merged)) delete l[k]; });
}

/* Merge a newer server party doc into local characters. Returns the
   new local character list (the caller assigns it to state.characters
   and saves locally). pendingIntents (optional, roadmap item 2) is
   the still-queued intent list: a field it touches is preserved
   from local even when the local value nets back to the baseline,
   the way mergeCombat / mergeMap already do — see mergePartyChar.
   Without it (the diff model) the merge keeps its diff-derived
   behaviour. */
export function mergeParty(adopted, server, localChars, pendingDeletes, pendingIntents) {
  var aChars = syncById(adopted && adopted.characters);
  var sChars = syncById(server && server.characters);
  var lChars = syncById(localChars);
  var tomb = (server && server.deletedCharacters) || [];
  var out = [];
  var seen = {};
  /* Which (character, field) pairs this session touched, read from
     the pending intents — not from a diff, which is empty for a
     net-zero A->B->A edit. updateCharacter touches its fields; an
     upsertCharacter touches the whole character it carries. */
  var touchedFieldsById = {};
  if (pendingIntents) {
    pendingIntents.forEach(function (op) {
      if (!op || typeof op !== 'object') return;
      if (op.op === 'updateCharacter' && op.id && op.fields && typeof op.fields === 'object') {
        Object.keys(op.fields).forEach(function (f) {
          (touchedFieldsById[op.id] = touchedFieldsById[op.id] || {})[f] = true;
        });
      } else if (op.op === 'upsertCharacter' && op.character && op.character.id) {
        Object.keys(op.character).forEach(function (f) {
          if (f === 'id') return;
          (touchedFieldsById[op.character.id] = touchedFieldsById[op.character.id] || {})[f] = true;
        });
      }
    });
  }
  /* Server characters first (server order is the shared order). */
  Object.keys(sChars).forEach(function (id) {
    seen[id] = true;
    if (tomb.indexOf(id) !== -1) return; /* cannot happen; defensive */
    var s = sChars[id], l = lChars[id], a = aChars[id];
    if (!l) {
      /* Local does not hold it: adopt it when local never had it
         (new from the server). When local HAD it and no longer
         does, the delete stands ONLY when a deleteCharacter intent
         is pending for it (pendingDeletes, roadmap item 2) —
         otherwise the server's copy is restored: a character
         disappearing from local state without the delete action
         must never delete on the server. Without pendingDeletes
         (the diff model) the old behaviour stands: the delete
         stands. */
      if (!a) { out.push(syncClone(s)); return; }
      if (pendingDeletes) {
        if (pendingDeletes[id]) return; /* the delete stands */
        out.push(syncClone(s)); /* restore */
        return;
      }
      return;
    }
    if (!a) {
      /* Both sides added it (same id, e.g. the same Foundry import
         on two browsers): keep the live local object — its flush
         will upsert it. */
      out.push(l);
      return;
    }
    if (syncSame(a, l) && !touchedFieldsById[id]) {
      /* Untouched locally: adopt the server's value. Content-identical
         to local: keep the live local object for the same reason as
         before (sheet bindings). Only a genuine remote change
         replaces the object — and then the caller re-binds the sheet.
         The touched check matters: a local value that nets back to
         the baseline (A->B->A) is identical to it, but a pending
         intent still stands for that field — so such a character
         must go through mergePartyChar below, which preserves the
         touched field from local instead of adopting the server's
         intermediate value (seed 4243). */
      if (syncSame(l, s)) { out.push(l); return; }
      out.push(syncClone(s));
      return;
    }
    /* Touched locally: field-level 3-way merge (see mergePartyChar).
       This is the rebase that used to keep the whole local copy and
       silently drop the other browser's change: a DM's damage to a
       character the player also rolled on now survives, because the
       merge keeps the server's HP and the player's new log entry. */
    mergePartyChar(a, s, l, touchedFieldsById[id]);
    out.push(l);
  });
  /* Local-only characters the server has never seen (pending adds).
     Unlike mergeCombat / mergeMap, this loop keeps them
     unconditionally (tombstoned ones aside) rather than only when
     a pending upsert covers them. That is safe ONLY while every
     local-only character has a pending upsert: a character added
     this session records one at the action, and a stale
     localStorage character gets one from the first-adopt seed in
     adoptPartyDoc / partyInit — but the invariant is not airtight.
     A character whose upsert already landed and whose tombstone
     was later trimmed past MAX_TOMBSTONES, or a server reset
     without tombstones, breaks it: such a character would be kept
     here with no pending upsert, and the unconditional keep would
     mask a missed action site. The divergence guard in
     adoptPartyDoc (flush-success adopt, empty queue) is the
     backstop that catches it instead. */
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
export function combatEntryKey(e) {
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
export function combatEntryFields(a, b) {
  /* The fields of an updateEntry op that turn a into b. */
  var ka = combatEntryKey(a), kb = combatEntryKey(b);
  var fields = {};
  Object.keys(kb).forEach(function (k) {
    if (k === 'id') return;
    if (!syncSame(ka[k], kb[k])) fields[k] = syncClone(kb[k]);
  });
  return fields;
}

export function diffCombat(adopted, localCombat, localFightMode) {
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

export function mergeCombat(adopted, server, localCombat, localFightMode, pendingIntents) {
  var touched = {};
  var touchedScalar = {};
  if (pendingIntents) {
    /* Intent model (roadmap item 2): which entries / scalars this
       session touched is read from the pending intents, not from a
       diff — a local change with no recorded intent never stands
       against the server. */
    pendingIntents.forEach(function (op) {
      if (!op || typeof op !== 'object') return;
      if (op.op === 'addEntry' && op.entry && op.entry.id) touched[op.entry.id] = true;
      else if ((op.op === 'updateEntry' || op.op === 'removeEntry') && op.id) touched[op.id] = true;
      else if (op.op === 'setScalar' && op.key) touchedScalar[op.key] = true;
    });
  } else {
    var localOps = diffCombat(adopted, localCombat, localFightMode).ops;
    localOps.forEach(function (op) {
      if (op.id) touched[op.id] = true;
      if (op.entry) touched[op.entry.id] = true;
    });
    localOps.forEach(function (op) { if (op.op === 'setScalar') touchedScalar[op.key] = true; });
  }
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
    /* No pending add for it (not touched): the server removed it, so
       drop it locally instead of resurrecting it. A pending addEntry
       intent is touched, so a genuinely pending add is kept. */
    if (!touched[id]) return;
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
export function mapTokenKey(t) {
  if (!t) return null;
  return {
    id: t.id, kind: t.kind || 'character', charId: t.charId || null,
    foeId: t.foeId || null, name: t.name || '',
    x: t.x, y: t.y, size: t.size || 1,
    color: t.color || '#6b5f52', initials: t.initials || '',
    ownerVisitorId: t.ownerVisitorId || null,
    movedBy: t.movedBy ? { visitorId: t.movedBy.visitorId || null, at: t.movedBy.at || null } : null,
    visible: t.visible !== false,
    aura: auraKey(t.aura)
  };
}
/* The comparable form of an aura: the same normalisation as the
   server's sanitizeAura (api/map.js) and the client's (js/map.js),
   so an adopted aura and a local aura compare equal. */
export function auraKey(a) {
  if (!a || typeof a !== 'object') return null;
  var r = +a.radius;
  if (!isFinite(r)) return null;
  return {
    name: String(a.name || '').slice(0, 80),
    radius: Math.max(5, Math.min(120, Math.round(r))),
    enabled: !!a.enabled
  };
}
export function mapTokenPosKey(t) { return [t.x, t.y, t.movedBy ? (t.movedBy.visitorId + '@' + t.movedBy.at) : '']; }

export function diffMap(adopted, local, forceClaims) {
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
    ['size', 'color', 'initials', 'visible', 'name', 'kind', 'charId', 'foeId', 'aura'].forEach(function (f) {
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

export function mergeMap(adopted, server, local, pendingIntents) {
  var touched = {};
  var touchedScalar = {};
  if (pendingIntents) {
    /* Intent model (roadmap item 2): which tokens / scalars this
       session touched is read from the pending intents, not from a
       diff — a local change with no recorded intent never stands
       against the server. */
    pendingIntents.forEach(function (op) {
      if (!op || typeof op !== 'object') return;
      if (op.op === 'addToken' && op.token && op.token.id) touched[op.token.id] = true;
      else if (op.tokenId) touched[op.tokenId] = true;
      if (op.op === 'setGrid') touchedScalar.grid = true;
      if (op.op === 'setImage') touchedScalar.image = true;
      if (op.op === 'setName') touchedScalar.name = true;
      if (op.op === 'setDm') touchedScalar.dm = true;
      if (op.op === 'clearDeletedTokens') touchedScalar.deletedTokens = true;
    });
  } else {
    var localOps = diffMap(adopted, local).ops;
    localOps.forEach(function (op) {
      if (op.tokenId) touched[op.tokenId] = true;
      if (op.token) touched[op.token.id] = true;
    });
    localOps.forEach(function (op) {
      if (op.op === 'setGrid') touchedScalar.grid = true;
      if (op.op === 'setImage') touchedScalar.image = true;
      if (op.op === 'setName') touchedScalar.name = true;
      if (op.op === 'setDm') touchedScalar.dm = true;
      if (op.op === 'clearDeletedTokens') touchedScalar.deletedTokens = true;
    });
  }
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
    /* No pending add for it (not touched): the server deleted it, so
       drop it locally instead of resurrecting it. A pending addToken
       intent is touched, so a genuinely pending add is kept. */
    if (!touched[id]) return;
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
