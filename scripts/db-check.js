/* Smoke check for the Postgres store adapter (PR 1 of the database
   move). Manual use only — it is not part of the test suite and CI
   never runs it: it needs a real Neon connection string.
   Usage: DATABASE_URL='postgres://...' node scripts/db-check.js
   It creates the schema if needed, round-trips a throwaway
   `__db_check__` row through the adapter (first write, read,
   conditional write, versions derivation), then deletes the row, so
   nothing is left behind. Exits non-zero on any failure. */
'use strict';
const { neon } = require('@neondatabase/serverless');
const dbStore = require('../lib/db-store');

async function main() {
  var url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(2);
  }
  var sql = neon(url);
  var query = function (text, params) { return sql.query(text, params); };
  await dbStore.ensureSchema(query);
  var adapter = dbStore.createPgStore(query);

  var before = await adapter.readDoc('__db_check__');
  if (before.doc !== null || before.etag !== null) {
    throw new Error('__db_check__ row already exists — refusing to run');
  }
  var doc = { serverRev: 1, writeId: 'w-check1', writeIds: ['w-check1'], n: 1 };
  var w1 = await adapter.writeDoc('__db_check__', doc, null);
  if (w1.status !== 'ok') throw new Error('first write returned ' + w1.status);
  var read1 = await adapter.readDoc('__db_check__');
  if (!read1.doc || read1.doc.n !== 1 || read1.etag !== 1) {
    throw new Error('read after first write mismatch: ' + JSON.stringify(read1));
  }
  var doc2 = { serverRev: 2, writeId: 'w-check2', writeIds: ['w-check2', 'w-check1'], n: 2 };
  var w2 = await adapter.writeDoc('__db_check__', doc2, 1);
  if (w2.status !== 'ok') throw new Error('conditional write returned ' + w2.status);
  var stale = await adapter.writeDoc('__db_check__', doc2, 1);
  if (stale.status !== 'conflict') throw new Error('stale write should conflict, got ' + stale.status);
  var versions = await adapter.readVersions();
  if (!versions || !versions.party || typeof versions.party.rev !== 'number') {
    throw new Error('readVersions shape wrong: ' + JSON.stringify(versions));
  }
  await query('DELETE FROM stores WHERE store = $1', ['__db_check__']);
  var after = await adapter.readDoc('__db_check__');
  if (after.doc !== null) throw new Error('__db_check__ row was not deleted');
  console.log('db-check OK: first write, read, conditional write, stale conflict, versions derivation, cleanup');
}

main().catch(function (e) {
  console.error('db-check FAILED:', e && e.message ? e.message : e);
  process.exit(1);
});
