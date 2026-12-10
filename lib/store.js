/* Store backend selection for the D&D sheet APIs (PR 1 of the
   database move: PLAN.md §3, design realtime-database-move-design §4).
   The store adapter interface — one interface to the routes, two
   backends behind it:
     readDoc(store)  -> Promise<{doc, etag}>
       doc is the parsed document, or null when nothing is stored
       yet. etag is the opaque concurrency token for the conditional
       write: the Blob ETag string on the Blob adapter, the row's
       server_rev (a number) on the Postgres adapter. Null when
       nothing is stored yet (first write).
     writeDoc(store, doc, etag) -> Promise<{status:'ok'} | {status:'conflict'}>
       Conditional write of a full document (already stamped by
       commitOps). etag null means create-only (first write).
       'conflict' means the stored version moved since the read;
       commitOps re-reads (via the route's readDoc, so the conflict
       document is normalised exactly as today — the map's sanitised
       shape, the party's array defaults) and answers 409, or
       ok-duplicate when the write-id ring shows the write already
       landed. Any other failure throws.
     readVersions()  -> Promise<object|null>
       Blob: versions.json, or null when it does not exist yet.
       Postgres: derived from the table (never null).
     writeVersions(store, rev, writeId) -> Promise<boolean>
       Blob: the conditional-put loop, best-effort (see below).
       Postgres: no-op — versions are derived, nothing to write.
     seedVersions(derived) -> Promise<boolean>
       Blob: create-only write of a derived versions object,
       best-effort (the fresh-store fast path for /api/versions).
       Postgres: no-op — derived is always fresh.
   Selection is the DB_STORE env var: 'postgres' opts in, anything
   else (including unset) is Blob — staging stays on Blob in PR 1,
   and production is untouched by this change. The Blob adapter wraps
   lib/blob-store.js 1:1, so the Blob path is byte-identical in
   behaviour to before this PR: the same functions are called with
   the same arguments, in the same order.
   No adapter is created at require time, and no connection is
   opened: getStore() builds the selected adapter lazily, and the
   Postgres one only reads DATABASE_URL when DB_STORE=postgres. */
'use strict';
const blobLib = require('./blob-store');
const dbStore = require('./db-store');

const VERSIONS_KEY = 'versions.json';
const STORE_KEYS = ['party', 'combat', 'map', 'rolls'];
const KEY_FOR_STORE = {
  party: 'party.json',
  combat: 'combat.json',
  map: 'map.json',
  rolls: 'rolls.json',
  /* 'visits' has a Blob key (api/visits.js reads/writes it through
     the adapter) but is NOT in STORE_KEYS: /api/versions answers
     only the four op stores, and visits must not appear there. */
  visits: 'visits.json'
};

/* The Blob adapter. readVersions/writeVersions are moved verbatim
   from lib/ops-store.js (where they lived before the adapter seam);
   only the `lib.` prefix changed to `blobLib.`. */
function createBlobStore() {
  var adapter = {
    name: 'blob',

    readDoc: async function (store) {
      var r = await blobLib.readJsonBlob(KEY_FOR_STORE[store]);
      return { doc: r ? r.doc : null, etag: r ? r.etag : null };
    },

    /* Conditional write, mirroring what commitOps used to do inline
       with putJson: ifMatch the read ETag, or a create-only put for
       a first write. A precondition failure means the stored blob
       moved since the read — return 'conflict' and let commitOps
       re-read and decide (409, or ok-duplicate when the ring shows
       the write already landed). A failed first-write put cannot
       tell a racing first write from a real failure by its error
       shape (the SDK maps the API's `already_exists` to
       BlobUnknownError with a fixed message), so re-read once: key
       now present means a racing first write (conflict); key still
       absent means a real failure, rethrown. */
    writeDoc: async function (store, doc, etag) {
      var key = KEY_FOR_STORE[store];
      try {
        if (etag) await blobLib.putJson(key, doc, { ifMatch: etag });
        else await blobLib.putJson(key, doc, { firstWrite: true });
        return { status: 'ok' };
      } catch (e) {
        if (blobLib.isPreconditionError(e)) return { status: 'conflict' };
        if (!etag) {
          var now = await adapter.readDoc(store);
          if (now.etag) return { status: 'conflict' };
        }
        throw e;
      }
    },

    /* Read versions.json. Returns null when it does not exist yet. */
    readVersions: async function () {
      try {
        var r = await blobLib.readJsonBlob(VERSIONS_KEY);
        var v = r ? r.doc : null;
        return (v && typeof v === 'object') ? v : null;
      } catch (e) {
        return null;
      }
    },

    /* Write this store's {rev, writeId} into versions.json, with
       the same conditional put commitOps uses: read the ETag, set
       our key, put with ifMatch (or a create-only put when the file
       does not exist yet), up to 3 attempts. A precondition failure
       just means another store's writer landed first — the next
       attempt re-reads its ETag and lands ours alongside.
       Best-effort: returns false after 3 attempts instead of
       throwing — the document write already succeeded and the
       versions file catches up on the next write. */
    writeVersions: async function (store, rev, writeId) {
      for (var attempt = 0; attempt < 3; attempt++) {
        try {
          var r = await blobLib.readJsonBlob(VERSIONS_KEY);
          var v = (r && r.doc && typeof r.doc === 'object') ? r.doc : {};
          STORE_KEYS.forEach(function (k) {
            if (!v[k] || typeof v[k] !== 'object') v[k] = { rev: 0, writeId: null };
          });
          /* Never move a store's rev backwards: rev N's versions
             write can land after rev N+1's, and a client that
             already has N would then miss N+1 until the next write
             to that store. */
          if (v[store] && v[store].rev >= rev) return true;
          v[store] = { rev: rev, writeId: writeId };
          if (r && r.etag) await blobLib.putJson(VERSIONS_KEY, v, { ifMatch: r.etag });
          else await blobLib.putJson(VERSIONS_KEY, v, { firstWrite: true });
          return true;
        } catch (e) {
          /* fall through to the next attempt */
        }
      }
      return false;
    },

    /* Best-effort seed for a fresh store: create versions.json
       from a derived object so the next /api/versions tick takes
       the fast path. Create-only: if another writer seeded it
       first, the throw is swallowed like any other seed failure. */
    seedVersions: async function (derived) {
      try {
        await blobLib.putJson(VERSIONS_KEY, derived, { firstWrite: true });
        return true;
      } catch (e) {
        return false;
      }
    }
  };
  return adapter;
}

var blobStore = null;
var pgStore = null;

/* The selected backend's name, without creating the adapter: an
   error handler reports it even when the adapter was never built —
   createNeonStore throws without DATABASE_URL, and a catch path
   must never throw (a sendError call that throws turns a 500 JSON
   into an unhandled rejection). */
function storeName() {
  return process.env.DB_STORE === 'postgres' ? 'postgres' : 'blob';
}

/* The selected backend. 'postgres' opts in (PR 2 flips it on
   staging); anything else — including unset — is Blob, so staging
   and production behave exactly as today unless the flag is set. */
function getStore() {
  if (process.env.DB_STORE === 'postgres') {
    if (!pgStore) pgStore = dbStore.createNeonStore();
    return pgStore;
  }
  if (!blobStore) blobStore = createBlobStore();
  return blobStore;
}

module.exports = {
  VERSIONS_KEY, STORE_KEYS, KEY_FOR_STORE,
  createBlobStore, getStore, storeName,
  /* Re-exported for the conformance tests (tests/store-conformance-test.js). */
  createPgStore: dbStore.createPgStore,
  ensureSchema: dbStore.ensureSchema
};
