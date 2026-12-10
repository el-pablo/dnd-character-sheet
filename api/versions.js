/* Version-check endpoint for the D&D sheet's ops sync (Paul's idea,
   29 Nov 2026): one tiny read per poll tick tells every browser which
   documents moved, so a document is fetched only when its serverRev
   (or writeId — the concurrent-write tiebreaker) has moved.
   See SYNC_PROTOCOL.md §4-§5.
   GET /api/versions -> { party: {rev, writeId}, combat: {...},
   map: {...}, rolls: {...} }
   The versions come from the store adapter (lib/store.js): on Blob
   they are versions.json (seeded best-effort from a derivation when
   the file does not exist yet); on Postgres they are derived from
   the table, so there is never a file to seed. */
'use strict';
const lib = require('../lib/blob-store');
const ops = require('../lib/ops-store');
const store = require('../lib/store');

module.exports = async (req, res) => {
  lib.corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });

  const info = lib.blobInfo();
  try {
    var adapter = store.getStore();
    var v = await adapter.readVersions();
    if (v) {
      var out = {};
      store.STORE_KEYS.forEach(function (k) {
        var e = (v[k] && typeof v[k] === 'object') ? v[k] : {};
        out[k] = { rev: Math.max(0, +e.rev || 0), writeId: e.writeId || null };
      });
      return res.status(200).json(Object.assign(out, { blobConfigured: info.blobConfigured, diag: info.diag }));
    }
    /* No versions file yet: derive from the documents themselves. */
    var derived = {};
    for (var i = 0; i < store.STORE_KEYS.length; i++) {
      var key = store.STORE_KEYS[i];
      var doc = null;
      try { var rr = await adapter.readDoc(key); doc = rr ? rr.doc : null; } catch (e) { doc = null; }
      derived[key] = { rev: ops.serverRevOf(doc), writeId: (doc && doc.writeId) || null };
    }
    /* Best-effort: seed the file so the next tick takes the fast path.
       On Blob this is a create-only put (a racing seed is swallowed
       like any other seed failure); on Postgres it is a no-op. */
    try { await adapter.seedVersions(derived); } catch (e) {}
    return res.status(200).json(Object.assign(derived, { blobConfigured: info.blobConfigured, diag: info.diag }));
  } catch (e) {
    return lib.sendError(res, e, info, store.storeName());
  }
};
