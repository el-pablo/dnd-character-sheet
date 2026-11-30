/* Shared dice log API for the D&D character sheet.
   GET  /api/rolls -> { serverRev, writeId, updatedAt, hidden, entries }
   POST /api/rolls -> { baseRev, ops: [...] } (ops protocol, see
   SYNC_PROTOCOL.md §2). A client never sends a whole log.
   Ops:
     append {entry} — entry {uid, visitorId, charName, label, total,
       detail, kind, at}; the server assigns seq (monotonic) and
       dedupes by uid, so a retried append after a dropped response
       cannot double-log the roll. Entries are capped at the last 50.
       `at` is coerced to an ISO timestamp on append: a numeric value
       or numeric string is read as an epoch (seconds if < 1e12,
       milliseconds otherwise), any other parseable date is normalised,
       and anything unparseable falls back to the server's now — a
       stored entry can never render as "Invalid Date".
     setHidden {hidden} — the DM hide flag (boolean). UI-level
       enforcement only: the DM is a local toggle, not a login — the
       UI says so honestly.
     removeEntry {uid} — deletes one entry by uid (operator cleanup of
       a bad/test entry); rejected:not-found when the uid is absent.
   The log lives in the team's private Vercel Blob store as rolls.json,
   a SEPARATE key from party/combat/map: a roll can never overwrite a
   character save, a combat update or a map move. */
'use strict';
const lib = require('../lib/blob-store');
const ops = require('../lib/ops-store');

const KEY = 'rolls.json';
const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 50;

function emptyRolls() {
  return { serverRev: 0, writeId: null, updatedAt: null, hidden: false, entries: [] };
}

function sanitizeEntry(e) {
  if (!e || typeof e !== 'object') return null;
  var uid = String(e.uid || '');
  if (!uid) return null;
  var total = +e.total;
  if (!isFinite(total)) return null;
  /* `at` coercion: the client sends an ISO string, but a numeric
     epoch (number, or a numeric string like "1764451200000" from a
     curl test) must not be stored verbatim — new Date("1764451200000")
     is Invalid Date. Numbers < 1e12 are seconds, the rest
     milliseconds; anything else parseable is normalised; unparseable
     falls back to now. */
  var atDate = null;
  if (typeof e.at === 'number' && isFinite(e.at)) {
    atDate = new Date(e.at < 1e12 ? e.at * 1000 : e.at);
  } else if (typeof e.at === 'string') {
    var s = e.at.trim();
    if (/^\d+$/.test(s)) {
      var n = +s;
      atDate = new Date(n < 1e12 ? n * 1000 : n);
    } else {
      var d = new Date(s);
      if (!isNaN(d.getTime())) atDate = d;
    }
  }
  if (!atDate || isNaN(atDate.getTime())) atDate = new Date();
  return {
    uid: uid.slice(0, 80),
    visitorId: e.visitorId ? String(e.visitorId).slice(0, 80) : null,
    charName: String(e.charName || '').slice(0, 120),
    label: String(e.label || '').slice(0, 200),
    total: total,
    detail: String(e.detail || '').slice(0, 500),
    kind: (e.kind === 'crit' || e.kind === 'fumble') ? e.kind : '',
    at: atDate.toISOString()
  };
}

/* Apply one op to the rolls doc. Returns 'applied', 'rejected:<reason>'
   or throws {status, error} for a malformed op. */
function applyOp(doc, op) {
  if (!op || typeof op !== 'object' || !op.op) {
    var err = new Error('malformed op');
    err.status = 400; err.code = 'bad_op';
    throw err;
  }
  if (op.op === 'append') {
    var entry = sanitizeEntry(op.entry);
    if (!entry) {
      var e2 = new Error('append needs a valid entry');
      e2.status = 400; e2.code = 'bad_op';
      throw e2;
    }
    var seen = false;
    doc.entries.forEach(function (x) { if (x.uid === entry.uid) seen = true; });
    if (seen) return 'rejected:duplicate';
    var maxSeq = 0;
    doc.entries.forEach(function (x) { if (+x.seq > maxSeq) maxSeq = +x.seq; });
    entry.seq = maxSeq + 1;
    doc.entries.push(entry);
    if (doc.entries.length > MAX_ENTRIES) doc.entries = doc.entries.slice(doc.entries.length - MAX_ENTRIES);
    return 'applied';
  }
  if (op.op === 'setHidden') {
    if (typeof op.hidden !== 'boolean') {
      var e3 = new Error('setHidden needs a boolean');
      e3.status = 400; e3.code = 'bad_op';
      throw e3;
    }
    doc.hidden = op.hidden;
    return 'applied';
  }
  if (op.op === 'removeEntry') {
    var rUid = String(op.uid || '');
    if (!rUid) {
      var e5 = new Error('removeEntry needs a uid');
      e5.status = 400; e5.code = 'bad_op';
      throw e5;
    }
    var before = doc.entries.length;
    doc.entries = doc.entries.filter(function (x) { return x.uid !== rUid; });
    if (doc.entries.length === before) return 'rejected:not-found';
    return 'applied';
  }
  var e4 = new Error('unknown op: ' + String(op.op));
  e4.status = 400; e4.code = 'bad_op';
  throw e4;
}

module.exports = async (req, res) => {
  lib.corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  const info = lib.blobInfo();

  try {
    if (req.method === 'GET') {
      const doc = await lib.readJsonBlob(KEY);
      if (!doc) {
        return res.status(200).json(Object.assign(emptyRolls(), { blobConfigured: info.blobConfigured, diag: info.diag }));
      }
      return res.status(200).json({
        serverRev: ops.serverRevOf(doc),
        writeId: doc.writeId || null,
        updatedAt: doc.updatedAt || null,
        hidden: !!doc.hidden,
        entries: Array.isArray(doc.entries) ? doc.entries.filter(function (e) { return e && e.uid; }).slice(-MAX_ENTRIES) : [],
        blobConfigured: info.blobConfigured, diag: info.diag
      });
    }

    if (req.method === 'POST') {
      const raw = await lib.readBody(req, MAX_BYTES);
      var parsed = ops.parseOpsBody(raw);
      if (parsed.error) {
        if (parsed.stale) {
          var cur0 = (await lib.readJsonBlob(KEY)) || emptyRolls();
          return ops.conflictDoc(res, cur0, 'stale_client');
        }
        return res.status(parsed.status || 400).json({ error: parsed.error });
      }
      var doc = (await lib.readJsonBlob(KEY)) || emptyRolls();
      if (!Array.isArray(doc.entries)) doc.entries = [];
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
          applied: applied, rejected: rejected, blobConfigured: info.blobConfigured
        }));
      }
      ops.stampDoc(doc);
      await lib.putJson(KEY, doc);
      await ops.writeVersions('rolls', doc.serverRev, doc.writeId);
      return res.status(200).json(Object.assign({}, doc, {
        ok: true, applied: applied, rejected: rejected, blobConfigured: info.blobConfigured
      }));
    }

    return res.status(405).json({ error: 'method_not_allowed' });
  } catch (e) {
    return lib.sendError(res, e, info);
  }
};
