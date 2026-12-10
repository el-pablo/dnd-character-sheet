/* Shared combat state API for the D&D character sheet.
   GET  /api/combat -> { serverRev, writeId, active, started, round,
   current, entries, fightMode, deletedEntries, updatedAt }
   POST /api/combat -> { baseRev, ops: [...] } (ops protocol, see
   SYNC_PROTOCOL.md §2). A client never sends a whole combat state.
   Ops:
     setScalar {key, value} — key in active, started, fightMode,
       round, current; type-checked.
     addEntry {entry} — upsert by id (an existing id is updated, never
       duplicated); rejected when the id is tombstoned in
       deletedEntries (a remove elsewhere wins over a stale add).
     updateEntry {id, fields} — fields subset of name, initiative,
       roll, dexMod, initBonus, manual, ac, hp, charId; hp only kept
       for manual (foe) entries.
     removeEntry {id} — removes the entry and tombstones the id.
   Combat state lives in the team's private Vercel Blob store (dnd-party),
   in a SEPARATE key from party.json: character saves and combat updates
   must never overwrite each other, so the two are never folded into one
   file. Foes are encounter-only tracker entries (never characters), so
   their HP lives here; character HP lives in the party, and the tracker
   reads it from there — there is no second copy of a character's HP.
   Blob plumbing (CORS, credential check, the web-stream reader, body
   parsing, error mapping) lives in lib/blob-store.js and is shared with
   api/party.js. */
'use strict';
const lib = require('../lib/blob-store');
const ops = require('../lib/ops-store');
const store = require('../lib/store');

const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 50;
const MAX_TOMBSTONES = 200;

function emptyCombat() {
  return { serverRev: 0, writeId: null, active: false, round: 1, current: 0, entries: [], fightMode: false, started: false, deletedEntries: [], updatedAt: null };
}

/* Keep only the fields the tracker owns, so a bad client cannot smuggle
   anything else into the shared file. Foe HP lives on the entry; a
   character entry carries no HP (the tracker reads it from the party). */
function sanitizeEntries(entries) {
  return entries.slice(0, MAX_ENTRIES).map(function (e) {
    var out = {
      id: String(e.id || ''),
      charId: e.charId ? String(e.charId) : null,
      name: String(e.name || ''),
      initiative: Math.max(0, +e.initiative || 0),
      roll: Math.max(0, +e.roll || 0),
      dexMod: +e.dexMod || 0,
      initBonus: +e.initBonus || 0,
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
  }).filter(function (e) { return e.id && e.name; });
}

function sanitizeEntry(e) {
  var list = sanitizeEntries([e]);
  return list.length ? list[0] : null;
}

function badOp(msg) {
  var e = new Error(msg);
  e.status = 400; e.code = 'bad_op';
  return e;
}

var SCALARS = {
  active: 'boolean', started: 'boolean', fightMode: 'boolean',
  round: 'round', current: 'current'
};
var ENTRY_FIELDS = ['name', 'initiative', 'roll', 'dexMod', 'initBonus', 'manual', 'ac', 'hp', 'charId'];

function applyOp(doc, op) {
  if (!op || typeof op !== 'object' || !op.op) throw badOp('malformed op');
  if (op.op === 'setScalar') {
    var kind = SCALARS[op.key];
    if (!kind) throw badOp('unknown scalar: ' + String(op.key));
    if (kind === 'boolean') {
      if (typeof op.value !== 'boolean') throw badOp('setScalar ' + op.key + ' needs a boolean');
      doc[op.key] = op.value;
    } else if (kind === 'round') {
      var round = Math.floor(+op.value);
      if (!isFinite(round) || round < 1) throw badOp('setScalar round needs an integer >= 1');
      doc.round = round;
    } else {
      var cur = Math.floor(+op.value);
      if (!isFinite(cur) || cur < 0) throw badOp('setScalar current needs an integer >= 0');
      doc.current = cur;
    }
    return 'applied';
  }
  if (op.op === 'addEntry') {
    var entry = sanitizeEntry(op.entry);
    if (!entry) throw badOp('addEntry needs a valid entry');
    if ((doc.deletedEntries || []).indexOf(entry.id) !== -1) return 'rejected:tombstoned';
    var found = -1;
    doc.entries.forEach(function (x, i) { if (x.id === entry.id) found = i; });
    if (found === -1) {
      if (doc.entries.length >= MAX_ENTRIES) throw badOp('combat tracker is full');
      doc.entries.push(entry);
    } else {
      doc.entries[found] = entry;
    }
    return 'applied';
  }
  if (op.op === 'updateEntry') {
    var id = String(op.id || '');
    if (!id) throw badOp('updateEntry needs an id');
    var idx = -1;
    doc.entries.forEach(function (x, i) { if (x.id === id) idx = i; });
    if (idx === -1) return 'rejected:not-found';
    if (!op.fields || typeof op.fields !== 'object') throw badOp('updateEntry needs fields');
    var next = {};
    ENTRY_FIELDS.forEach(function (f) { if (op.fields[f] !== undefined) next[f] = op.fields[f]; });
    var clean = sanitizeEntry(Object.assign({}, doc.entries[idx], next));
    if (!clean) throw badOp('updateEntry produced an invalid entry');
    doc.entries[idx] = clean;
    return 'applied';
  }
  if (op.op === 'removeEntry') {
    var rid = String(op.id || '');
    if (!rid) throw badOp('removeEntry needs an id');
    doc.entries = doc.entries.filter(function (x) { return x.id !== rid; });
    if ((doc.deletedEntries || []).indexOf(rid) === -1) {
      doc.deletedEntries.push(rid);
      if (doc.deletedEntries.length > MAX_TOMBSTONES) doc.deletedEntries = doc.deletedEntries.slice(-MAX_TOMBSTONES);
    }
    return 'applied';
  }
  throw badOp('unknown op: ' + String(op.op));
}

async function readCombatDoc() {
  var r = await store.getStore().readDoc('combat');
  var doc = (r && r.doc) || emptyCombat();
  if (!Array.isArray(doc.entries)) doc.entries = [];
  if (!Array.isArray(doc.deletedEntries)) doc.deletedEntries = [];
  return { doc: doc, etag: r ? r.etag : null };
}

module.exports = async (req, res) => {
  lib.corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  const info = lib.blobInfo();

  try {
    if (req.method === 'GET') {
      const r = await store.getStore().readDoc('combat');
      const combat = r ? r.doc : null;
      if (!combat) {
        return res.status(200).json(Object.assign(emptyCombat(), { rev: 0, blobConfigured: info.blobConfigured, diag: info.diag }));
      }
      return res.status(200).json({
        serverRev: ops.serverRevOf(combat),
        writeId: combat.writeId || null,
        rev: ops.serverRevOf(combat),
        active: !!combat.active,
        round: Math.max(1, +combat.round || 1),
        current: Math.max(0, +combat.current || 0),
        entries: Array.isArray(combat.entries) ? sanitizeEntries(combat.entries) : [],
        fightMode: !!combat.fightMode,
        started: !!combat.started,
        deletedEntries: Array.isArray(combat.deletedEntries) ? combat.deletedEntries : [],
        updatedAt: combat.updatedAt || null,
        blobConfigured: info.blobConfigured, diag: info.diag
      });
    }

    if (req.method === 'POST') {
      const raw = await lib.readBody(req, MAX_BYTES);
      var parsed = ops.parseOpsBody(raw);
      if (parsed.error) {
        if (parsed.stale) {
          var r0 = await store.getStore().readDoc('combat');
          var cur0 = (r0 && r0.doc) || emptyCombat();
          return ops.conflictDoc(res, cur0, 'stale_client');
        }
        return res.status(parsed.status || 400).json({ error: parsed.error });
      }
      /* Conditional write (ops.commitOps): 409 when the rev moved
         between the client's read and this write. */
      var result = await ops.commitOps(store.getStore(), {
        store: 'combat', baseRev: parsed.baseRev, ops: parsed.ops, writeId: parsed.writeId,
        readDoc: readCombatDoc, applyOp: applyOp
      });
      if (result.status === 'conflict') {
        return ops.conflictDoc(res, result.doc, 'conflict');
      }
      if (result.status === 'bad') {
        return res.status(400).json({ error: result.error, detail: result.detail, failedOpIndex: result.failedOpIndex });
      }
      var doc = result.doc;
      return res.status(200).json(Object.assign({}, doc, {
        ok: true, rev: ops.serverRevOf(doc),
        applied: result.applied, rejected: result.rejected, duplicate: result.duplicate, blobConfigured: info.blobConfigured
      }));
    }

    return res.status(405).json({ error: 'method_not_allowed' });
  } catch (e) {
    return lib.sendError(res, e, info, store.storeName());
  }
};

/* Exposed for the test harness (tests/independent/harness.js): the
   fake cloud applies ops with the real server code, so the fuzz
   tests what ships (review 6149655849 item 2). */
module.exports.applyOp = applyOp;
