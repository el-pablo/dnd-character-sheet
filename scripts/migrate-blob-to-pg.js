/* One-off Blob <-> Postgres copy for the D&D sheet (PR 2 of the database
   move). Run locally, never deployed. It copies the five store
   documents (party, combat, map, rolls, visits) between the Vercel
   Blob store and the Neon `stores` table, preserving serverRev and
   writeIds exactly, and verifies the copy by comparing the documents
   it reads back against the source documents.
   Usage:
     BLOB_READ_WRITE_TOKEN='...' DATABASE_URL='...' \
       node scripts/migrate-blob-to-pg.js --target staging [--reverse] [--dry-run] [--stores party,combat]
   --target staging is required: the script refuses to run without
     it. The connection strings come from the environment at run time
     only — never from command-line arguments, never printed, never
     written to a file. DATABASE_URL is the DIRECT (unpooled) Neon
     string for the migration run; BLOB_READ_WRITE_TOKEN is the
     staging project's token.
   --reverse copies Postgres -> Blob (the rollback tool). After a
     reverse copy it refreshes versions.json on Blob (via the Blob
     adapter's writeVersions) so /api/versions does not serve stale
     revs from the pre-copy file.
   Compare rule (PLAN.md, Paul's review): CANONICAL compare — the
   documents are parsed and their keys recursively sorted before
   comparing. Never byte-compare: Postgres jsonb normalises key
   order and whitespace, so a byte comparison would always fail.
   Safety: the script refuses to overwrite a target row whose
   serverRev is HIGHER than the source document's (that would clobber
   newer data) unless --force is given. A --dry-run reads both sides
   and reports what would change, writing nothing.
   Exits 0 when every copied store verifies clean, 1 otherwise. */
'use strict';
const { neon } = require('@neondatabase/serverless');
const blobLib = require('../lib/blob-store');
const storeLib = require('../lib/store');
const dbStore = require('../lib/db-store');

const STORES = ['party', 'combat', 'map', 'rolls', 'visits'];

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    var out = {};
    Object.keys(value).sort().forEach(function (k) { out[k] = canonical(value[k]); });
    return out;
  }
  return value;
}

function canonicalJson(doc) {
  return JSON.stringify(canonical(doc));
}

function serverRevOf(doc) {
  return Math.max(0, (doc && +doc.serverRev) || 0);
}

function parseArgs(argv) {
  var args = { reverse: false, dryRun: false, force: false, target: null, stores: STORES.slice() };
  argv.forEach(function (a) {
    if (a === '--reverse') args.reverse = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--force') args.force = true;
    else if (a === '--target' || a.startsWith('--target=')) args.target = a.indexOf('=') !== -1 ? a.split('=')[1] : null;
    else if (a.startsWith('--stores=')) {
      args.stores = a.split('=')[1].split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    }
  });
  /* --target staging (space-separated form): pick up the next arg. */
  var ti = argv.indexOf('--target');
  if (ti !== -1 && argv[ti + 1]) args.target = argv[ti + 1];
  return args;
}

async function main() {
  var args = parseArgs(process.argv.slice(2));
  if (args.target !== 'staging') {
    console.error('refusing to run: --target staging is required (got ' + JSON.stringify(args.target) + ')');
    process.exit(2);
  }
  var token = process.env.BLOB_READ_WRITE_TOKEN;
  var url = process.env.DATABASE_URL;
  if (!token) { console.error('BLOB_READ_WRITE_TOKEN is not set'); process.exit(2); }
  if (!url) { console.error('DATABASE_URL is not set'); process.exit(2); }
  args.stores.forEach(function (s) {
    if (STORES.indexOf(s) === -1) { console.error('unknown store: ' + s); process.exit(2); }
  });

  var sql = neon(url);
  var query = function (text, params) { return sql.query(text, params); };
  var pg = dbStore.createPgStore(query);
  var blob = storeLib.createBlobStore();

  if (!args.reverse) {
    /* Forward: create the table if needed (this is also the
       live-Neon run of the exact scripts/schema.sql). */
    await dbStore.ensureSchema(query);
    console.log('schema: stores table present (ensureSchema ran against real Postgres)');
  }

  var failures = [];
  for (var i = 0; i < args.stores.length; i++) {
    var name = args.stores[i];
    var label = args.reverse ? ('postgres -> blob [' + name + ']') : ('blob -> postgres [' + name + ']');
    var source, sourceRev, sourceWriteId;
    if (!args.reverse) {
      var br = await blob.readDoc(name);
      if (!br || !br.doc) { console.log(label + ': no Blob doc, skipped (nothing to copy)'); continue; }
      source = br.doc; sourceRev = serverRevOf(source); sourceWriteId = source.writeId || null;
      var existing = await pg.readDoc(name);
      if (existing.doc && existing.etag !== null && existing.etag > sourceRev && !args.force) {
        failures.push(name + ': target row rev ' + existing.etag + ' is NEWER than source rev ' + sourceRev + ' — refusing (use --force to override)');
        console.log(label + ': REFUSED, target newer (rev ' + existing.etag + ' > source ' + sourceRev + ')');
        continue;
      }
      if (args.dryRun) { console.log(label + ': would copy rev ' + sourceRev + ' (target now ' + (existing.doc ? 'rev ' + existing.etag : 'absent') + ')'); continue; }
      var idsJson = JSON.stringify(Array.isArray(source.writeIds) ? source.writeIds : []);
      await query(
        'INSERT INTO stores (store, doc, server_rev, write_ids, updated_at) ' +
        'VALUES ($1, $2::jsonb, $3, $4::jsonb, now()) ' +
        'ON CONFLICT (store) DO UPDATE SET doc = EXCLUDED.doc, server_rev = EXCLUDED.server_rev, ' +
        'write_ids = EXCLUDED.write_ids, updated_at = now()',
        [name, JSON.stringify(source), sourceRev, idsJson]);
      var back = await pg.readDoc(name);
      if (!back.doc || canonicalJson(back.doc) !== canonicalJson(source)) {
        failures.push(name + ': canonical compare FAILED after copy');
        console.log(label + ': canonical compare FAILED');
        continue;
      }
      if (back.etag !== sourceRev) {
        failures.push(name + ': row server_rev ' + back.etag + ' != source rev ' + sourceRev);
        console.log(label + ': server_rev mismatch (' + back.etag + ' vs ' + sourceRev + ')');
        continue;
      }
      console.log(label + ': copied rev ' + sourceRev + ', canonical compare OK');
    } else {
      var pr = await pg.readDoc(name);
      if (!pr || !pr.doc) { console.log(label + ': no Postgres row, skipped (nothing to copy)'); continue; }
      source = pr.doc; sourceRev = serverRevOf(source); sourceWriteId = source.writeId || null;
      var brow = await blob.readDoc(name);
      if (brow && brow.doc && serverRevOf(brow.doc) > sourceRev && !args.force) {
        failures.push(name + ': target Blob rev ' + serverRevOf(brow.doc) + ' is NEWER than source rev ' + sourceRev + ' — refusing (use --force to override)');
        console.log(label + ': REFUSED, target newer');
        continue;
      }
      if (args.dryRun) { console.log(label + ': would copy rev ' + sourceRev + ' (target now ' + (brow && brow.doc ? 'rev ' + serverRevOf(brow.doc) : 'absent') + ')'); continue; }
      var w = await blob.writeDoc(name, source, brow ? brow.etag : null);
      if (w.status !== 'ok') {
        /* One retry against a fresh read: a racing Blob write can
           land between the read and the put. Re-check the newer
           guard on the fresh read first — a racing write may have
           landed a NEWER rev, which must not be clobbered (review
           6211358683 on PR #12). */
        var brow2 = await blob.readDoc(name);
        if (brow2 && brow2.doc && serverRevOf(brow2.doc) > sourceRev && !args.force) {
          failures.push(name + ': target Blob rev ' + serverRevOf(brow2.doc) + ' is NEWER than source rev ' + sourceRev + ' — refusing (use --force to override)');
          console.log(label + ': REFUSED, target newer');
          continue;
        }
        w = await blob.writeDoc(name, source, brow2 ? brow2.etag : null);
        if (w.status !== 'ok') {
          failures.push(name + ': Blob write returned ' + w.status + ' twice');
          console.log(label + ': Blob write FAILED (' + w.status + ')');
          continue;
        }
      }
      var backB = await blob.readDoc(name);
      if (!backB.doc || canonicalJson(backB.doc) !== canonicalJson(source)) {
        failures.push(name + ': canonical compare FAILED after reverse copy');
        console.log(label + ': canonical compare FAILED');
        continue;
      }
      /* Refresh versions.json so the Blob path does not serve the
         pre-copy revs (the four op stores only; visits is not a
         versions entry). */
      if (name !== 'visits') await blob.writeVersions(name, sourceRev, sourceWriteId);
      console.log(label + ': copied rev ' + sourceRev + ', canonical compare OK');
    }
  }

  if (failures.length) {
    console.error('migrate FAILED:');
    failures.forEach(function (f) { console.error('  - ' + f); });
    process.exit(1);
  }
  console.log(args.reverse ? 'migrate --reverse OK' : 'migrate OK');
}

main().catch(function (e) {
  console.error('migrate FAILED:', e && e.message ? e.message : e);
  process.exit(1);
});
