/* Shared ops-store machinery for the D&D sheet APIs (api/party.js,
   api/combat.js, api/map.js, api/rolls.js, api/versions.js).
   See SYNC_PROTOCOL.md for the contract.

   Every shared document carries serverRev (integer, server-assigned,
   +1 per accepted write) and writeId (fresh random hex per accepted
   write). writeId is the tiebreaker for the concurrent-write race:
   two writers can both read serverRev 5, both pass the baseRev check
   and both write rev 6 — the second overwrites the first and both got
   200. A poll compares rev AND writeId against what the client
   adopted, so the loser refetches, its 3-way merge sees its op missing
   from the server doc, and it re-flushes the lost op. Without writeId
   the same rev would hide the loss.

   versions.json holds one {rev, writeId} entry per store. It is a
   read-modify-write, so a cross-store race could lose one store's
   entry: writeVersions runs a CAS loop (read -> set own key -> write
   -> read back and verify, up to 3 attempts). A versions write that
   still fails is swallowed, not fatal: the document is the truth and
   versions catches up on the next write to that store; GET
   /api/versions derives from the documents directly when versions.json
   does not exist. */
'use strict';
const lib = require('./blob-store');

const VERSIONS_KEY = 'versions.json';
const STORE_KEYS = ['party', 'combat', 'map', 'rolls'];

function serverRevOf(doc) {
  return Math.max(0, (doc && +doc.serverRev) || 0);
}

function newWriteId() {
  var s = '';
  var chars = '0123456789abcdef';
  for (var i = 0; i < 12; i++) s += chars[Math.floor(Math.random() * 16)];
  return 'w-' + Date.now().toString(36) + s;
}

/* Stamp a document after ops were applied: bump serverRev, fresh
   writeId, server timestamp. Returns the doc. */
function stampDoc(doc) {
  doc.serverRev = serverRevOf(doc) + 1;
  doc.writeId = newWriteId();
  doc.updatedAt = new Date().toISOString();
  return doc;
}

/* Read versions.json. Returns null when it does not exist yet. */
async function readVersions() {
  try {
    var v = await lib.readJsonBlob(VERSIONS_KEY);
    return (v && typeof v === 'object') ? v : null;
  } catch (e) {
    return null;
  }
}

/* Write this store's {rev, writeId} into versions.json, with a CAS
   loop so a concurrent write to another store cannot clobber our
   entry (or us theirs). Best-effort: returns false after 3 attempts
   instead of throwing — the document write already succeeded and the
   versions file catches up on the next write. */
async function writeVersions(store, rev, writeId) {
  for (var attempt = 0; attempt < 3; attempt++) {
    try {
      var v = (await readVersions()) || {};
      STORE_KEYS.forEach(function (k) {
        if (!v[k] || typeof v[k] !== 'object') v[k] = { rev: 0, writeId: null };
      });
      v[store] = { rev: rev, writeId: writeId };
      await lib.putJson(VERSIONS_KEY, v);
      var back = await readVersions();
      if (back && back[store] && back[store].rev === rev && back[store].writeId === writeId) return true;
    } catch (e) {
      /* fall through to the next attempt */
    }
  }
  return false;
}

/* Parse an ops POST body. Returns {body} or {error, status}.
   - {ops:[...], baseRev:N} -> the ops path.
   - A whole-document body (characters / entries / tokens at top
     level, no ops) -> stale_client: an old cached tab that must reload.
   - Anything else -> bad_request. */
function parseOpsBody(raw) {
  var body;
  try { body = JSON.parse(raw || '{}'); } catch (e) {
    return { error: 'invalid_json', status: 400 };
  }
  if (!body || typeof body !== 'object') return { error: 'expected an object', status: 400 };
  if (Array.isArray(body.ops)) {
    var baseRev = +body.baseRev;
    if (!isFinite(baseRev) || baseRev < 0) return { error: 'expected baseRev', status: 400 };
    return { body: body, baseRev: baseRev, ops: body.ops };
  }
  if (Array.isArray(body.characters) || Array.isArray(body.entries) || Array.isArray(body.tokens)) {
    return { error: 'stale_client', status: 409, stale: true };
  }
  return { error: 'expected { baseRev, ops: [...] }', status: 400 };
}

/* The 409 answer for a baseRev mismatch (and for stale_client): the
   current document, so the client can adopt it and rebase. */
function conflictDoc(res, doc, error) {
  return res.status(409).json(Object.assign({}, doc, {
    ok: false, error: error || 'conflict',
    serverRev: serverRevOf(doc), writeId: doc.writeId || null
  }));
}

/* A rejected op, for the response's `rejected` list: the op name, the
   reason, and the target id when the op has one, so the client can
   revert that entity locally instead of re-sending the op forever. */
function rejectedOp(op, reason) {
  var out = { op: op.op, reason: reason };
  var id = op.id || op.tokenId ||
    (op.character && op.character.id) ||
    (op.entry && (op.entry.id || op.entry.uid)) ||
    (op.token && op.token.id);
  if (id) out.id = id;
  return out;
}

module.exports = {
  VERSIONS_KEY, STORE_KEYS,
  serverRevOf, newWriteId, stampDoc,
  readVersions, writeVersions,
  parseOpsBody, conflictDoc, rejectedOp
};
