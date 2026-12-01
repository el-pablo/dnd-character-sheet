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

   The baseRev check alone does not fix that race: it runs at READ
   time, and a writer that read rev 5 before another writer's put
   still passes it. commitOps (below) closes it with Blob's real
   conditional write: the read returns the blob's ETag alongside the
   document, the ops are applied to a clone, and the put carries
   that ETag as ifMatch — the store itself refuses the write when
   the blob has moved since the read, throwing
   BlobPreconditionFailedError, which maps to the 409 conflict the
   client already rebases from. A first write (no ETag — the key
   did not exist at read time) uses allowOverwrite:false instead, so
   a racing first write fails rather than overwriting. There is no
   re-read before the put and no read-back verify any more: the
   conditional put IS the check, and it removes two Blob reads per
   write. The §5 residual window from the previous build (a single
   re-read → put step Blob could not close) is CLOSED — see
   SYNC_PROTOCOL.md §5. writeId stays as the poll-side detector:
   defence in depth, and the only signal that catches a writer whose
   put was never attempted.

   versions.json holds one {rev, writeId} entry per store. It is a
   read-modify-write, so a cross-store race could lose one store's
   entry: writeVersions runs the same conditional-put loop (read the
   ETag -> set own key -> put with ifMatch, up to 3 attempts). A
   versions write that still fails is swallowed, not fatal: the
   document is the truth and versions catches up on the next write
   to that store; GET /api/versions derives from the documents
   directly when versions.json does not exist. */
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
    var r = await lib.readJsonBlob(VERSIONS_KEY);
    var v = r ? r.doc : null;
    return (v && typeof v === 'object') ? v : null;
  } catch (e) {
    return null;
  }
}

/* Write this store's {rev, writeId} into versions.json, with the
   same conditional put commitOps uses: read the ETag, set our key,
   put with ifMatch (or a create-only put when the file does not
   exist yet), up to 3 attempts. A precondition failure just means
   another store's writer landed first — the next attempt re-reads
   its ETag and lands ours alongside. Best-effort: returns false
   after 3 attempts instead of throwing — the document write already
   succeeded and the versions file catches up on the next write. */
async function writeVersions(store, rev, writeId) {
  for (var attempt = 0; attempt < 3; attempt++) {
    try {
      var r = await lib.readJsonBlob(VERSIONS_KEY);
      var v = (r && r.doc && typeof r.doc === 'object') ? r.doc : {};
      STORE_KEYS.forEach(function (k) {
        if (!v[k] || typeof v[k] !== 'object') v[k] = { rev: 0, writeId: null };
      });
      /* Never move a store's rev backwards: rev N's versions write
         can land after rev N+1's, and a client that already has N
         would then miss N+1 until the next write to that store. */
      if (v[store] && v[store].rev >= rev) return true;
      v[store] = { rev: rev, writeId: writeId };
      if (r && r.etag) await lib.putJson(VERSIONS_KEY, v, { ifMatch: r.etag });
      else await lib.putJson(VERSIONS_KEY, v, { firstWrite: true });
      return true;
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

/* Conditional (CAS) ops write — the shared write path for all four
   stores (api/party.js, api/combat.js, api/map.js, api/rolls.js).
   opts:
     store    — 'party' | 'combat' | 'map' | 'rolls' (versions.json key)
     baseRev  — the serverRev the client based its ops on
     ops      — the ops to apply, in order
     readDoc  — async () => {doc, etag}: the current stored document,
                normalised (or the empty default when nothing is stored
                yet), plus the blob's ETag from the same get() — null
                when the key did not exist at read time (the SDK
                guarantees an ETag on every 200, so a null ETag means
                "no blob yet", never "blob without ETag")
     applyOp  — (doc, op) => 'applied' | 'rejected:<reason>'; mutates
                a working copy. Throws {status:400} for a malformed op.
     finalize — optional (doc) => void, after stamping, before writing
                (the map sets doc.rev = doc.serverRev).
   Returns {status, doc, applied, rejected, error?, detail?}:
     'ok'       — the conditional put landed; versions.json updated.
                  Also the answer when the put landed but its
                  response was lost (the SDK retried and the retry
                  failed ifMatch): the re-read shows the current doc
                  carries this write's writeId, so the write is ours.
     'conflict' — baseRev no longer matches, the ETag moved between
                  read and put (BlobPreconditionFailedError), or a
                  racing first write created the key first: doc is
                  the current document. A lost response is NOT a
                  conflict when the re-read carries our writeId (see
                  above) — answering conflict there made the client
                  apply its HP delta a second time.
     'nochange' — every op was rejected: nothing written, no rev bump.
     'bad'      — a malformed op (400): nothing written.
   One attempt, no loop: read → baseRev check → apply to a clone →
   conditional put (ifMatch the read ETag; allowOverwrite:false for
   a first write) → versions. The conditional put is atomic at the
   store: a writer held open across another writer's whole
   transaction gets a precondition failure, not a silent overwrite.
   The first-write error cannot be identified by shape — the SDK
   maps the API's `already_exists` to BlobUnknownError with a fixed
   message — so a failed first-write put re-reads once: key now
   present means a racing first write (conflict with the current
   doc); key still absent means a real failure, rethrown. Blob/IO
   errors otherwise throw (the caller maps them with sendError). */
async function commitOps(blobLib, key, opts) {
  var read = await opts.readDoc();
  var doc = read.doc;
  var etag = read.etag;
  if (opts.baseRev !== serverRevOf(doc)) {
    return { status: 'conflict', doc: doc, applied: [], rejected: [] };
  }
  var working = JSON.parse(JSON.stringify(doc));
  var applied = [], rejected = [];
  for (var i = 0; i < opts.ops.length; i++) {
    var r;
    try {
      r = opts.applyOp(working, opts.ops[i]);
    } catch (e) {
      if (e && e.status) {
        return {
          status: 'bad', doc: doc, applied: applied, rejected: rejected,
          error: e.code || 'bad_op',
          detail: String(e.message || '').slice(0, 200)
        };
      }
      throw e;
    }
    if (r === 'applied') applied.push(opts.ops[i].op);
    else rejected.push(rejectedOp(opts.ops[i], String(r).replace('rejected:', '')));
  }
  if (!applied.length) {
    return { status: 'nochange', doc: doc, applied: applied, rejected: rejected };
  }
  stampDoc(working);
  if (opts.finalize) opts.finalize(working);
  try {
    if (etag) await blobLib.putJson(key, working, { ifMatch: etag });
    else await blobLib.putJson(key, working, { firstWrite: true });
  } catch (e) {
    if (blobLib.isPreconditionError && blobLib.isPreconditionError(e)) {
      var cur = await opts.readDoc();
      /* The put may have LANDED and only its response been lost: the
         SDK retries on network errors, and the retry fails ifMatch
         against the ETag the first attempt just created. The re-read
         tells us: when the current doc carries the writeId this put
         stamped, the write is ours — answer ok (and still update
         versions.json), not conflict. Answering conflict here made
         the client rebase its ops onto a doc that already contains
         them and apply its HP delta a second time. */
      if (cur.doc && cur.doc.writeId === working.writeId) {
        await writeVersions(opts.store, working.serverRev, working.writeId);
        return { status: 'ok', doc: cur.doc, applied: applied, rejected: rejected };
      }
      return { status: 'conflict', doc: cur.doc, applied: [], rejected: [] };
    }
    if (!etag) {
      /* First-write put failed, and the error shape cannot say
         whether the key appeared (see lib/blob-store.js putJson):
         re-read once. Key present = a racing first write, answer
         conflict with the current doc; key still absent = a real
         failure, rethrow it. The same lost-response case applies
         here: when the re-read shows the key with OUR writeId, the
         create-only put landed and its response was lost — the
         write is ours. */
      var now = await opts.readDoc();
      if (now.etag) {
        if (now.doc && now.doc.writeId === working.writeId) {
          await writeVersions(opts.store, working.serverRev, working.writeId);
          return { status: 'ok', doc: now.doc, applied: applied, rejected: rejected };
        }
        return { status: 'conflict', doc: now.doc, applied: [], rejected: [] };
      }
    }
    throw e;
  }
  await writeVersions(opts.store, working.serverRev, working.writeId);
  return { status: 'ok', doc: working, applied: applied, rejected: rejected };
}

module.exports = {
  VERSIONS_KEY, STORE_KEYS,
  serverRevOf, newWriteId, stampDoc,
  readVersions, writeVersions,
  parseOpsBody, conflictDoc, rejectedOp,
  commitOps
};
