/* Party persistence API for the D&D character sheet.
   GET  /api/party  -> { serverRev, writeId, characters: [...],
   deletedCharacters: [...], ruleset: "5e2014", updatedAt: ... }
   POST /api/party  -> { baseRev, ops: [...] } (ops protocol, see
   SYNC_PROTOCOL.md §2). A client never sends a whole party.
   Ops:
     upsertCharacter {character} — full character object, id required;
       rejected when the id is tombstoned in deletedCharacters (a
       delete elsewhere wins over a stale upsert).
     deleteCharacter {id} — removes the character and tombstones the id.
     setRuleset {ruleset} — "5e2014" | "5e2024" | "essentials".
     adjustHp {id, delta} — RELATIVE hp change (SYNC_PROTOCOL.md §2):
       damage is a negative delta, healing positive. Temp HP absorbs
       first, current floors at 0, healing caps at max and clears
       death saves when current goes above 0 — the same rules as
       dmPartyHp (js/combat.js). When the op takes current from above
       0 to 0 the server appends the "drops to 0 HP" entry to that
       character's dice log itself (the client cannot know the outcome
       from stale HP), unless the newest entry already is one (the
       dealing browser logged it locally in the same batch — the
       client emits its log ops before its hp op, so the server sees
       it first). Rejected when the character is not found.
     appendRoll {id, entry} — append ONE entry to that character's own
       dice log (newest first, capped at 60), deduped by uid. A roll
       never rewrites the whole character. Rejected duplicate / not-found.
     updateCharacter {id, fields} — top-level fields only, each
       replaced whole, from the whitelist below. Same-field clashes
       are last-write-wins per field (SYNC_PROTOCOL.md §2). hp may be
       set whole here (a max change, a long rest); damage/healing go
       through adjustHp. diceLog is NOT whitelisted — use appendRoll /
       clearDiceLog.
     clearDiceLog {id, uids, legacy} — clears ONLY the dice-log
       entries the client had seen (the adopted log at diff time):
       entries whose uid is in `uids`, plus uid-less (legacy)
       entries matching one in `legacy` by label/total/time/detail/
       kind. A server-generated entry the client had not seen (the
       "drops to 0 HP" entry adjustHp adds during the client's own
       flush) is never in either list, so a clear can never delete
       it. An op with neither `uids` nor `legacy` is an old client:
       it clears the whole log, as before.
   Writes are conditional (ops.commitOps): read → baseRev check →
   apply → put with the read ETag as ifMatch (or a create-only put
   for the first write) → 409 when the ETag moved.
   Data lives in the team's private Vercel Blob store (dnd-party).
   Blob plumbing (CORS, credential check, the web-stream reader, body
   parsing, error mapping) lives in lib/blob-store.js and is shared with
   api/combat.js — see there for why the reader uses getReader() and why
   blobConfigured does not require VERCEL_OIDC_TOKEN.
   No token value is ever returned or logged. */
'use strict';
const lib = require('../lib/blob-store');
const ops = require('../lib/ops-store');
const store = require('../lib/store');

const MAX_BYTES = 1024 * 1024;
const MAX_CHARACTERS = 50;
const MAX_TOMBSTONES = 200;
const RULESETS = ['5e2014', '5e2024', 'essentials'];

function emptyParty() {
  return { serverRev: 0, writeId: null, updatedAt: null, characters: [], deletedCharacters: [], ruleset: '5e2014' };
}

function badOp(msg) {
  var e = new Error(msg);
  e.status = 400; e.code = 'bad_op';
  return e;
}

/* The updateCharacter field whitelist: the top-level fields the sheet
   mutates independently (SYNC_PROTOCOL.md §2). hp is a set (a max
   change, a long rest); damage/healing go through adjustHp. diceLog
   is never here — new entries go through appendRoll, a full clear
   through clearDiceLog. */
var PARTY_UPDATE_FIELDS = ['name', 'level', 'race', 'className', 'background', 'alignment', 'player', 'xp', 'speed', 'ac', 'abilities', 'saveProf', 'skills', 'initMisc', 'hitDice', 'deathSaves', 'conditions', 'inspiration', 'attacks', 'spells', 'spellSlots', 'spellcastingAbility', 'inventory', 'coins', 'features', 'proficiencies', 'notes', 'story', 'limitedFeatures', 'autoFeatures', 'appliedRaceASI', 'autoAC', 'hp'];

var srvUidCounter = 0;
function serverLogUid() {
  srvUidCounter++;
  return 'l-srv-' + Date.now().toString(36) + '-' + srvUidCounter;
}

/* Relative HP change, mirroring dmPartyHp (js/combat.js) and the
   sheet's hpChange (js/bindings.js): temp HP absorbs first, current
   floors at 0, healing caps at max and clears death saves when
   current goes above 0. Returns true when current went from above 0
   to 0 (the caller logs the drop). */
function applyHpDelta(c, delta) {
  if (!c.hp || typeof c.hp !== 'object') c.hp = { current: 0, max: 1, temp: 0 };
  var before = Math.max(0, +c.hp.current || 0);
  var max = Math.max(1, +c.hp.max || 1);
  var temp = Math.max(0, +c.hp.temp || 0);
  if (delta > 0) {
    c.hp.current = Math.min(max, before + delta);
    c.hp.max = max;
    c.hp.temp = temp;
    if (c.hp.current > 0) c.deathSaves = { succ: 0, fail: 0 };
    return false;
  }
  var amt = -delta;
  var absorbed = Math.min(temp, amt);
  c.hp.temp = temp - absorbed;
  c.hp.current = Math.max(0, before - (amt - absorbed));
  c.hp.max = max;
  return before > 0 && c.hp.current === 0;
}

function findChar(doc, id) {
  var found = null;
  (doc.characters || []).forEach(function (x) { if (x && x.id === id) found = x; });
  return found;
}

/* Canonical identity for a uid-less (legacy) log entry: the fields
   appendRoll sanitises. Two entries with the same key are
   indistinguishable, so clearing one clears both — the same
   discipline as uid dedup. */
function legacyKey(e) {
  if (!e || typeof e !== 'object') return '';
  return [(e.label || ''), (e.total || 0), (e.t || ''), (e.detail || ''), (e.kind || '')].join('|');
}

/* Apply one op to the party doc. Returns 'applied' or
   'rejected:<reason>'; throws a 400 error for a malformed op. */
function applyOp(doc, op) {
  if (!op || typeof op !== 'object' || !op.op) throw badOp('malformed op');
  if (op.op === 'upsertCharacter') {
    var c = op.character;
    if (!c || typeof c !== 'object' || !c.id || typeof c.id !== 'string') throw badOp('upsertCharacter needs a character with an id');
    if ((doc.deletedCharacters || []).indexOf(c.id) !== -1) return 'rejected:tombstoned';
    var found = -1;
    doc.characters.forEach(function (x, i) { if (x && x.id === c.id) found = i; });
    if (found === -1) {
      if (doc.characters.length >= MAX_CHARACTERS) throw badOp('party is full');
      doc.characters.push(c);
    } else {
      doc.characters[found] = c;
    }
    return 'applied';
  }
  if (op.op === 'deleteCharacter') {
    var id = String(op.id || '');
    if (!id) throw badOp('deleteCharacter needs an id');
    doc.characters = doc.characters.filter(function (x) { return x && x.id !== id; });
    if ((doc.deletedCharacters || []).indexOf(id) === -1) {
      doc.deletedCharacters.push(id);
      if (doc.deletedCharacters.length > MAX_TOMBSTONES) doc.deletedCharacters = doc.deletedCharacters.slice(-MAX_TOMBSTONES);
    }
    return 'applied';
  }
  if (op.op === 'setRuleset') {
    if (RULESETS.indexOf(op.ruleset) === -1) throw badOp('unknown ruleset');
    doc.ruleset = op.ruleset;
    return 'applied';
  }
  if (op.op === 'adjustHp') {
    var hid = String(op.id || '');
    if (!hid) throw badOp('adjustHp needs an id');
    if (typeof op.delta !== 'number' || !isFinite(op.delta) || Math.floor(op.delta) !== op.delta || op.delta === 0) {
      throw badOp('adjustHp needs a non-zero integer delta');
    }
    var hch = findChar(doc, hid);
    if (!hch) return 'rejected:not-found';
    var dropped = applyHpDelta(hch, op.delta);
    if (dropped) {
      /* The dealing browser logged the drop locally when it knew
         (dmPartyHp / hpChange) and its appendRoll lands before this
         op in the same batch — so a newest entry that already is the
         drop means the entry exists; do not add a second one. */
      if (!Array.isArray(hch.diceLog)) hch.diceLog = [];
      var newest = hch.diceLog[0];
      if (!newest || newest.label !== (hch.name || '') + ' drops to 0 HP' || +newest.total !== 0) {
        hch.diceLog.unshift({
          uid: serverLogUid(),
          t: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
          label: (hch.name || 'Character') + ' drops to 0 HP',
          total: 0, detail: 'Unconscious — death saves begin', kind: ''
        });
        if (hch.diceLog.length > 60) hch.diceLog.length = 60;
      }
    }
    return 'applied';
  }
  if (op.op === 'appendRoll') {
    var rid = String(op.id || '');
    if (!rid) throw badOp('appendRoll needs an id');
    var rch = findChar(doc, rid);
    if (!rch) return 'rejected:not-found';
    var rent = op.entry;
    if (!rent || typeof rent !== 'object' || !rent.uid || typeof rent.uid !== 'string' || !isFinite(+rent.total)) {
      throw badOp('appendRoll needs a valid entry with a uid');
    }
    if (!Array.isArray(rch.diceLog)) rch.diceLog = [];
    var rseen = false;
    rch.diceLog.forEach(function (x) { if (x && x.uid === rent.uid) rseen = true; });
    if (rseen) return 'rejected:duplicate';
    rch.diceLog.unshift({
      uid: String(rent.uid).slice(0, 80),
      t: typeof rent.t === 'string' ? rent.t : '',
      label: String(rent.label || '').slice(0, 200),
      total: +rent.total,
      detail: String(rent.detail || '').slice(0, 500),
      kind: (rent.kind === 'crit' || rent.kind === 'fumble') ? rent.kind : ''
    });
    if (rch.diceLog.length > 60) rch.diceLog.length = 60;
    return 'applied';
  }
  if (op.op === 'updateCharacter') {
    var uid3 = String(op.id || '');
    if (!uid3) throw badOp('updateCharacter needs an id');
    var uch = findChar(doc, uid3);
    if (!uch) return 'rejected:not-found';
    if (!op.fields || typeof op.fields !== 'object' || !Object.keys(op.fields).length) {
      throw badOp('updateCharacter needs non-empty fields');
    }
    var badField = null;
    Object.keys(op.fields).forEach(function (f) { if (PARTY_UPDATE_FIELDS.indexOf(f) === -1) badField = f; });
    if (badField) throw badOp('updateCharacter field not whitelisted: ' + badField);
    Object.keys(op.fields).forEach(function (f) {
      if (f === 'hp' && op.fields.hp && typeof op.fields.hp === 'object') {
        var nhp = {
          current: Math.max(0, +op.fields.hp.current || 0),
          max: Math.max(1, +op.fields.hp.max || 1),
          temp: Math.max(0, +op.fields.hp.temp || 0)
        };
        nhp.current = Math.min(nhp.max, nhp.current);
        uch.hp = nhp;
      } else if (f === 'deathSaves' && op.fields.deathSaves && typeof op.fields.deathSaves === 'object') {
        uch.deathSaves = {
          succ: Math.max(0, Math.min(3, Math.floor(+op.fields.deathSaves.succ || 0))),
          fail: Math.max(0, Math.min(3, Math.floor(+op.fields.deathSaves.fail || 0)))
        };
      } else {
        uch[f] = JSON.parse(JSON.stringify(op.fields[f]));
      }
    });
    return 'applied';
  }
  if (op.op === 'clearDiceLog') {
    var cid = String(op.id || '');
    if (!cid) throw badOp('clearDiceLog needs an id');
    var cch = findChar(doc, cid);
    if (!cch) return 'rejected:not-found';
    if (!Array.isArray(cch.diceLog)) cch.diceLog = [];
    if (!op.uids && !op.legacy) {
      /* Old client (no seen-set on the op): the previous whole-log
         clear. New clients always send uids + legacy. */
      cch.diceLog = [];
      return 'applied';
    }
    /* Scoped clear: only entries this client had seen. An entry the
       client had not seen — a server-generated drop entry that
       landed during the client's own flush — is in neither list and
       survives. */
    var uids = {};
    (Array.isArray(op.uids) ? op.uids : []).forEach(function (u) { if (typeof u === 'string') uids[u] = true; });
    var legacyKeys = {};
    (Array.isArray(op.legacy) ? op.legacy : []).forEach(function (e) { legacyKeys[legacyKey(e)] = true; });
    cch.diceLog = cch.diceLog.filter(function (e) {
      if (!e) return false;
      if (e.uid) return !uids[e.uid];
      return !legacyKeys[legacyKey(e)];
    });
    return 'applied';
  }
  throw badOp('unknown op: ' + String(op.op));
}

async function readPartyDoc() {
  var r = await store.getStore().readDoc('party');
  var doc = (r && r.doc) || emptyParty();
  if (!Array.isArray(doc.characters)) doc.characters = [];
  if (!Array.isArray(doc.deletedCharacters)) doc.deletedCharacters = [];
  return { doc: doc, etag: r ? r.etag : null };
}

module.exports = async (req, res) => {
  lib.corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  const info = lib.blobInfo();

  try {
    if (req.method === 'GET') {
      const r = await store.getStore().readDoc('party');
      const party = r ? r.doc : null;
      if (!party) {
        return res.status(200).json(Object.assign(emptyParty(), { rev: 0, blobConfigured: info.blobConfigured, diag: info.diag }));
      }
      return res.status(200).json({
        serverRev: ops.serverRevOf(party),
        writeId: party.writeId || null,
        /* rev echoes serverRev for old cached clients; no decision
           reads it any more. */
        rev: ops.serverRevOf(party),
        characters: Array.isArray(party.characters) ? party.characters : [],
        deletedCharacters: Array.isArray(party.deletedCharacters) ? party.deletedCharacters : [],
        ruleset: party.ruleset || '5e2014',
        updatedAt: party.updatedAt || null,
        blobConfigured: info.blobConfigured, diag: info.diag
      });
    }

    if (req.method === 'POST') {
      const raw = await lib.readBody(req, MAX_BYTES);
      var parsed = ops.parseOpsBody(raw);
      if (parsed.error) {
        if (parsed.stale) {
          var r0 = await store.getStore().readDoc('party');
          var cur0 = (r0 && r0.doc) || emptyParty();
          return ops.conflictDoc(res, cur0, 'stale_client');
        }
        return res.status(parsed.status || 400).json({ error: parsed.error });
      }
      /* Conditional write (ops.commitOps): 409 when the rev moved
         between the client's read and this write. */
      var result = await ops.commitOps(store.getStore(), {
        store: 'party', baseRev: parsed.baseRev, ops: parsed.ops, writeId: parsed.writeId,
        readDoc: readPartyDoc, applyOp: applyOp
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

/* Exposed for the whitelist test (tests/party-api-test.js): the
   updateCharacter whitelist must agree with js/sync-diff.js's copy. */
module.exports.PARTY_UPDATE_FIELDS = PARTY_UPDATE_FIELDS;
/* Exposed for the test harness (tests/independent/harness.js): the
   fake cloud applies ops with the real server code, so the fuzz
   tests what ships (review 6149655849 item 2). */
module.exports.applyOp = applyOp;
