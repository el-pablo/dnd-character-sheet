/* Postgres store adapter for the D&D sheet APIs (PR 1 of the database
   move: PLAN.md §3, design realtime-database-move-design §4).
   Implements the store-adapter interface lib/store.js defines (see
   there for the full contract):
     readDoc(store)  -> {doc, etag}   (etag is the row's server_rev)
     writeDoc(store, doc, etag) -> {status:'ok'} | {status:'conflict'}
     readVersions()  -> {party, combat, map, rolls} (derived SELECT)
     writeVersions() -> no-op (versions are derived, nothing to write)
     seedVersions()  -> no-op (derived is always fresh)
   The adapter is backend-agnostic about how it is called: it takes a
   `query` function, `async (text, params) => rows`, so the same code
   runs against Neon (`neon(DATABASE_URL).query`, HTTP, no TCP
   handshake per query — the right shape for serverless functions)
   and against pg-mem in the conformance tests (`pool.query`). The
   Neon driver's `.query(text, params)` returns rows directly; node-
   postgres returns `{rows}` — runQuery normalises both to a rows
   array, so the adapter never has to know which driver it is on.
   The SQL is the plan's §2.2, with two semantics-preserving changes
   found by the pg-mem spike (PR 1; see the PR body):
   (1) the first-write INSERT uses `ON CONFLICT DO NOTHING` with no
       target list — pg-mem's `ON CONFLICT (store) ... RETURNING`
       returns a phantom row on conflict, while the target-less form
       is correct there; on real Postgres the two are identical for
       this table (the only unique constraint is the PK on store).
   (2) write_ids are passed as a JSON-stringified array with a
       `$n::jsonb` cast instead of `jsonb_build_array(...)` — pg-mem
       does not implement that function; the value is identical.
   No account or connection string is needed to require this file:
   the Neon client is created lazily in createNeonStore(), only when
   DB_STORE=postgres. Browsers never talk to Postgres directly; the
   API routes use the connection string server-side only. */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { neon } = require('@neondatabase/serverless');

/* The stores this table holds. The four op stores are the read/write
   path; 'visits' joins them in PR 2 (its route still uses Blob in
   PR 1), but the row shape is identical so it is listed here. */
const STORES = ['party', 'combat', 'map', 'rolls', 'visits'];

/* Normalise a query result to a rows array: the Neon HTTP driver
   returns rows directly, node-postgres (and pg-mem) return {rows}. */
async function runQuery(query, text, params) {
  var res = await query(text, params || []);
  if (Array.isArray(res)) return res;
  return (res && Array.isArray(res.rows)) ? res.rows : [];
}

/* Create the stores table if it does not exist yet, from
   scripts/schema.sql (the single source of truth for the schema).
   The file is split into individual statements so it runs on the
   Neon HTTP driver as well as on pg-mem (neither is guaranteed to
   accept a multi-statement string). Manual use only: db-check.js
   calls this; the API routes never create the table. */
async function ensureSchema(query) {
  var sql = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'schema.sql'), 'utf8');
  /* Strip full-line -- comments BEFORE splitting on ';': a semicolon
     inside a comment (the schema header has one — "everything);
     server_rev ...") would otherwise cut a statement in two and leave
     comment text in front of the next statement, which real Postgres
     rejects with a syntax error (and pg-mem too). Splitting first and
     filtering comment lines after, as this did before, cannot work:
     the cut happens before the filter ever sees the line. */
  var withoutComments = sql.split('\n').filter(function (line) {
    return line.trim().slice(0, 2) !== '--';
  }).join('\n');
  var statements = withoutComments.split(';').map(function (s) {
    return s.trim();
  }).filter(function (s) { return s.length > 0; });
  for (var i = 0; i < statements.length; i++) {
    await runQuery(query, statements[i]);
  }
}

function createPgStore(query) {
  var adapter = {
    name: 'postgres',

    /* Read the stored document. Returns {doc, etag}: doc is the
       parsed document or null when no row exists yet; etag is the
       opaque concurrency token for writeDoc — here the row's
       server_rev, the number the conditional UPDATE compares
       against. (The doc column itself also carries serverRev /
       writeIds inside the document; the columns mirror them so the
       CAS and the versions derivation never have to parse JSON.) */
    readDoc: async function (store) {
      var rows = await runQuery(query,
        'SELECT doc, server_rev, write_ids FROM stores WHERE store = $1',
        [store]);
      if (!rows.length) return { doc: null, etag: null };
      return { doc: rows[0].doc, etag: rows[0].server_rev };
    },

    /* Conditional write of a full document (already stamped by
       commitOps: doc.serverRev is baseRev + 1, doc.writeIds is the
       new ring). etag null means create-only (first write).
       Returns {status:'ok'} when the write landed, {status:
       'conflict'} when the stored version moved since the read —
       commitOps re-reads for the current document and answers 409
       (or ok-duplicate when the ring shows the write already
       landed), exactly as it does for the Blob adapter. Any other
       failure throws: the caller maps it. */
    writeDoc: async function (store, doc, etag) {
      var docJson = JSON.stringify(doc);
      var idsJson = JSON.stringify(Array.isArray(doc.writeIds) ? doc.writeIds : []);
      var rows;
      if (etag === null || etag === undefined) {
        /* First write: create-only. A racing first write wins the
           row; this one returns 0 rows (ON CONFLICT DO NOTHING) and
           commitOps answers conflict with the current document. */
        rows = await runQuery(query,
          'INSERT INTO stores (store, doc, server_rev, write_ids, updated_at) ' +
          'VALUES ($1, $2::jsonb, $3, $4::jsonb, now()) ' +
          'ON CONFLICT DO NOTHING RETURNING server_rev',
          [store, docJson, doc.serverRev, idsJson]);
      } else {
        /* The CAS, atomic, no window at all: the UPDATE re-evaluates
           its WHERE after taking the row lock, so two writers racing
           on the same rev cannot both land. 0 rows means the stored
           rev moved since the read. */
        rows = await runQuery(query,
          'UPDATE stores SET doc = $2::jsonb, server_rev = server_rev + 1, ' +
          'write_ids = $3::jsonb, updated_at = now() ' +
          'WHERE store = $1 AND server_rev = $4 RETURNING server_rev',
          [store, docJson, idsJson, etag]);
      }
      return { status: rows.length ? 'ok' : 'conflict' };
    },

    /* Versions, derived from the table — no versions.json write,
       no cross-store race in updating it. The shape is exactly
       what GET /api/versions returns today. */
    readVersions: async function () {
      var rows = await runQuery(query,
        'SELECT store, server_rev, write_ids->>0 AS write_id FROM stores');
      var out = {};
      ['party', 'combat', 'map', 'rolls'].forEach(function (k) {
        out[k] = { rev: 0, writeId: null };
      });
      rows.forEach(function (r) {
        if (out[r.store]) {
          out[r.store] = {
            rev: Math.max(0, +r.server_rev || 0),
            writeId: r.write_id || null
          };
        }
      });
      return out;
    },

    /* Under Postgres there is nothing to write: versions are
       derived (see readVersions). commitOps calls this in the same
       three places it calls the Blob adapter's writeVersions; the
       calls are no-ops here, so the Blob path is untouched. */
    writeVersions: async function () { return true; },

    /* Derived is always fresh, so there is nothing to seed. */
    seedVersions: async function () { return false; }
  };
  return adapter;
}

/* Production wiring: the Neon HTTP driver over the pooled connection
   string (Vercel env var DATABASE_URL, set in PR 2 at cutover).
   Throws a clear error when the variable is absent — a postgres
   backend with nowhere to connect to must fail loudly at the first
   query, never silently fall back to Blob. */
function createNeonStore() {
  var url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL is not set (DB_STORE=postgres needs a Neon pooled connection string)');
  }
  var sql = neon(url);
  return createPgStore(function (text, params) { return sql.query(text, params); });
}

module.exports = { STORES, createPgStore, createNeonStore, ensureSchema };
