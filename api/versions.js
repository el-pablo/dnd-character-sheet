/* Version-check endpoint for the D&D sheet's ops sync (Paul's idea,
   29 Nov 2026): one tiny read per poll tick tells every browser which
   documents moved, so a document is fetched only when its serverRev
   (or writeId — the concurrent-write tiebreaker) has moved.
   See SYNC_PROTOCOL.md §4-§5.
   GET /api/versions -> { party: {rev, writeId}, combat: {...},
   map: {...}, rolls: {...} }
   When versions.json does not exist yet (no accepted write since the
   protocol landed), the revs are derived from the four documents
   directly and the file is written best-effort for next time. */
'use strict';
const lib = require('../lib/blob-store');
const ops = require('../lib/ops-store');

const DOC_KEYS = { party: 'party.json', combat: 'combat.json', map: 'map.json', rolls: 'rolls.json' };

module.exports = async (req, res) => {
  lib.corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });

  const info = lib.blobInfo();
  try {
    var v = await ops.readVersions();
    if (v) {
      var out = {};
      ops.STORE_KEYS.forEach(function (k) {
        var e = (v[k] && typeof v[k] === 'object') ? v[k] : {};
        out[k] = { rev: Math.max(0, +e.rev || 0), writeId: e.writeId || null };
      });
      return res.status(200).json(Object.assign(out, { blobConfigured: info.blobConfigured, diag: info.diag }));
    }
    /* No versions file yet: derive from the documents themselves. */
    var derived = {};
    for (var i = 0; i < ops.STORE_KEYS.length; i++) {
      var key = ops.STORE_KEYS[i];
      var doc = null;
      try { var rr = await lib.readJsonBlob(DOC_KEYS[key]); doc = rr ? rr.doc : null; } catch (e) { doc = null; }
      derived[key] = { rev: ops.serverRevOf(doc), writeId: (doc && doc.writeId) || null };
    }
    /* Best-effort: seed the file so the next tick takes the fast path.
       Create-only: if another writer seeded it first, the throw is
       swallowed like any other seed failure. */
    try { await lib.putJson(ops.VERSIONS_KEY, derived, { firstWrite: true }); } catch (e) {}
    return res.status(200).json(Object.assign(derived, { blobConfigured: info.blobConfigured, diag: info.diag }));
  } catch (e) {
    return lib.sendError(res, e, info);
  }
};
