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
   Data lives in the team's private Vercel Blob store (dnd-party).
   Blob plumbing (CORS, credential check, the web-stream reader, body
   parsing, error mapping) lives in lib/blob-store.js and is shared with
   api/combat.js — see there for why the reader uses getReader() and why
   blobConfigured does not require VERCEL_OIDC_TOKEN.
   No token value is ever returned or logged. */
'use strict';
const lib = require('../lib/blob-store');
const ops = require('../lib/ops-store');

const KEY = 'party.json';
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
  throw badOp('unknown op: ' + String(op.op));
}

module.exports = async (req, res) => {
  lib.corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  const info = lib.blobInfo();

  try {
    if (req.method === 'GET') {
      const party = await lib.readJsonBlob(KEY);
      if (!party) {
        return res.status(200).json(Object.assign(emptyParty(), { blobConfigured: info.blobConfigured, diag: info.diag }));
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
          var cur0 = (await lib.readJsonBlob(KEY)) || emptyParty();
          return ops.conflictDoc(res, cur0, 'stale_client');
        }
        return res.status(parsed.status || 400).json({ error: parsed.error });
      }
      var doc = (await lib.readJsonBlob(KEY)) || emptyParty();
      if (!Array.isArray(doc.characters)) doc.characters = [];
      if (!Array.isArray(doc.deletedCharacters)) doc.deletedCharacters = [];
      if (parsed.baseRev !== ops.serverRevOf(doc)) {
        return ops.conflictDoc(res, doc, 'conflict');
      }
      var applied = [], rejected = [];
      for (var i = 0; i < parsed.ops.length; i++) {
        var r;
        try { r = applyOp(doc, parsed.ops[i]); } catch (e) {
          if (e && e.status) return res.status(e.status).json({ error: e.code || 'bad_op', detail: String(e.message || '').slice(0, 200) });
          throw e;
        }
        if (r === 'applied') applied.push(parsed.ops[i].op);
        else rejected.push(ops.rejectedOp(parsed.ops[i], String(r).replace('rejected:', '')));
      }
      if (!applied.length) {
        return res.status(200).json(Object.assign({}, doc, {
          ok: true, serverRev: ops.serverRevOf(doc), writeId: doc.writeId || null,
          rev: ops.serverRevOf(doc),
          applied: applied, rejected: rejected, blobConfigured: info.blobConfigured
        }));
      }
      ops.stampDoc(doc);
      await lib.putJson(KEY, doc);
      await ops.writeVersions('party', doc.serverRev, doc.writeId);
      return res.status(200).json(Object.assign({}, doc, {
        ok: true, rev: doc.serverRev,
        applied: applied, rejected: rejected, blobConfigured: info.blobConfigured
      }));
    }

    return res.status(405).json({ error: 'method_not_allowed' });
  } catch (e) {
    return lib.sendError(res, e, info);
  }
};
