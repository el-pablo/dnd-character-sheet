/* Store-adapter conformance test (PR 1 of the database move).
   Proves the Postgres adapter (lib/db-store.js, over pg-mem) behaves
   identically to the Blob adapter (lib/store.js, over an in-memory
   fake Blob) through the same code path the routes use — commitOps
   with a small counter document. Same ops, same 409/rebase/writeIds
   semantics, same versions behaviour, on both backends.
   The Blob fake models the @vercel/blob v2 conditional-write
   semantics the server relies on (SYNC_PROTOCOL.md §5): every stored
   blob carries an ETag, fresh per put; a put with a stale ifMatch
   throws BlobPreconditionFailedError; a put with allowOverwrite:false
   on an existing key throws BlobUnknownError — the real SDK's lossy
   mapping of the API's `already_exists` code. The get() ETag is
   served weak (W/...) like the live edge, pinning readJsonBlob's
   W/ strip. Copied from tests/party-api-test.js (same shape, no
   land-then-fail hooks — this test's races are driven by two
   concurrent commitOps calls, which the fake's ifMatch check
   decides, not by a parked put).
   The Postgres side runs over pg-mem (no real Postgres needed —
   the pg-mem spike, /tmp/spike-pgmem2.js, proved pg-mem runs the
   exact schema SQL and every adapter query). The schema is applied
   from scripts/schema.sql, the single source of truth.
   Scenarios (run against each adapter, in order, on a fresh store):
     1. first write — baseRev 0, one inc op: ok, rev 1.
     2. sequential writes — rev climbs 1, 2, 3; value accumulates.
     3. racing writers — two commitOps on the same baseRev, run
        concurrently: exactly one ok, one conflict; the winner's op
        is the only one applied (no double-apply, no lost apply).
     4. lost-response duplicate — the same writeId re-POSTed:
        ok + duplicate:true, no double-apply, rev unchanged.
     5. ring eviction — 11 sequential writes, then a retry of the
        first writeId: conflict, not duplicate (the id has fallen
        out of the 10-entry ring).
     6. bad op — a malformed op: status 'bad' with failedOpIndex,
        nothing written, rev unchanged.
     7. no-change — every op rejected: status 'nochange', no rev bump.
     8. versions — readVersions reflects the latest rev/writeId;
        Blob: writeVersions with a bogus rev must not move a rev
        backwards; Postgres: writeVersions is a no-op (calling it
        with a bogus rev must not change readVersions).
     9. racing first writes — two concurrent first writes on an
        empty store: exactly one ok, one conflict.
   10. ensureSchema — the real schema file applied through
       lib/db-store.js ensureSchema itself (not db.public.none):
       a semicolon inside a header comment must not break the
       split; the stores table must exist and take a write. This
       is the regression case for the comment-split bug (a ';' in
       the schema header used to leave comment text in front of
       CREATE TABLE, which real Postgres 18 rejects).
   Run: node tests/store-conformance-test.js
   Exits non-zero on any failure. */
'use strict';
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

/* --- In-memory fake Blob (same shape as tests/party-api-test.js) --- */
const blobStore = new Map();
let etagCounter = 0;
function nextEtag() { etagCounter++; return 'etag-' + etagCounter; }
function preconditionError() {
  var e = new Error('Vercel Blob: Precondition failed: ETag mismatch.');
  e.name = 'BlobPreconditionFailedError';
  return e;
}
function alreadyExistsError() {
  var e = new Error('Vercel Blob: Unknown error, please visit https://vercel.com/help.');
  e.name = 'BlobUnknownError';
  return e;
}
function webStreamOf(text) { return new Response(text).body; }

const blobPath = require.resolve('@vercel/blob');
const fakeBlob = {
  put: async (key, body, options) => {
    var opts = options || {};
    if (opts.ifMatch !== undefined) {
      var cur = blobStore.get(key);
      if (!cur || cur.etag !== opts.ifMatch) throw preconditionError();
    } else if (opts.allowOverwrite === false) {
      if (blobStore.has(key)) throw alreadyExistsError();
    }
    var etag = nextEtag();
    blobStore.set(key, { body: typeof body === 'string' ? body : String(body), etag: etag });
    return { url: 'https://example.blob/' + key, pathname: key, etag: etag };
  },
  get: async (key, options) => {
    assert.strictEqual(options && options.access, 'private', 'get must use private access');
    assert.strictEqual(options && options.useCache, false, 'get must bypass the cache');
    if (!blobStore.has(key)) return null;
    var rec = blobStore.get(key);
    return {
      statusCode: 200,
      stream: webStreamOf(rec.body),
      headers: new Headers({ 'content-type': 'application/json' }),
      blob: { url: 'https://example.blob/' + key, pathname: key, size: rec.body.length, contentType: 'application/json', etag: 'W/' + rec.etag }
    };
  }
};
require.cache[blobPath] = {
  id: blobPath, filename: blobPath, loaded: true, exports: fakeBlob
};

/* The Blob adapter must be required AFTER the fake is installed. */
const storeLib = require(path.join(__dirname, '..', 'lib', 'store.js'));
const ops = require(path.join(__dirname, '..', 'lib', 'ops-store.js'));
const { newDb } = require('pg-mem');
const dbStore = require(path.join(__dirname, '..', 'lib', 'db-store.js'));

/* --- The counter document both adapters run through commitOps --- */
/* Doc shape: { serverRev, writeId, writeIds, n }. Ops: inc (n += 1),
   set (n = op.value), reject (always rejected), bad (throws 400). */
function emptyCounter() {
  return { serverRev: 0, writeId: null, writeIds: [], n: 0 };
}
function counterApplyOp(doc, op) {
  if (op.op === 'inc') { doc.n = (doc.n || 0) + 1; return 'applied'; }
  if (op.op === 'set') {
    if (typeof op.value !== 'number') {
      var e = new Error('set needs a numeric value');
      e.status = 400; e.code = 'bad_op'; throw e;
    }
    doc.n = op.value; return 'applied';
  }
  if (op.op === 'reject') return 'rejected:test-reject';
  if (op.op === 'bad') {
    var e2 = new Error('bad op');
    e2.status = 400; e2.code = 'bad_op'; throw e2;
  }
  var e3 = new Error('unknown op: ' + String(op.op));
  e3.status = 400; e3.code = 'bad_op'; throw e3;
}
function makeReadDoc(adapter) {
  return async function () {
    var r = await adapter.readDoc('party');
    var doc = (r && r.doc) || emptyCounter();
    if (typeof doc.n !== 'number') doc.n = 0;
    return { doc: doc, etag: r ? r.etag : null };
  };
}
async function post(adapter, baseRev, opList, writeId) {
  return ops.commitOps(adapter, {
    store: 'party', baseRev: baseRev, ops: opList, writeId: writeId || null,
    readDoc: makeReadDoc(adapter), applyOp: counterApplyOp
  });
}

/* --- The scenario suite, run once per adapter --- */
async function runScenarios(label, adapter) {
  var passed = 0;
  function check(cond, msg) {
    assert.ok(cond, label + ': ' + msg);
    passed++;
  }

  /* 1. First write. */
  var r1 = await post(adapter, 0, [{ op: 'inc' }], 'w-first');
  check(r1.status === 'ok', 'first write must be ok, got ' + r1.status);
  check(r1.doc.serverRev === 1 && r1.doc.n === 1, 'first write rev 1, n 1');
  check(r1.doc.writeId === 'w-first', 'first write stamps the client writeId');

  /* 2. Sequential writes. */
  var r2 = await post(adapter, 1, [{ op: 'inc' }, { op: 'inc' }], 'w-seq2');
  check(r2.status === 'ok' && r2.doc.serverRev === 2 && r2.doc.n === 3, 'sequential write rev 2, n 3');
  var r3 = await post(adapter, 2, [{ op: 'set', value: 10 }], 'w-seq3');
  check(r3.status === 'ok' && r3.doc.serverRev === 3 && r3.doc.n === 10, 'set write rev 3, n 10');

  /* 3. Racing writers on the same baseRev: exactly one ok, one
     conflict; the winner's op is the only one applied. */
  var race = await Promise.all([
    post(adapter, 3, [{ op: 'inc' }], 'w-race-a'),
    post(adapter, 3, [{ op: 'inc' }], 'w-race-b')
  ]);
  var oks = race.filter(function (x) { return x.status === 'ok'; });
  var conflicts = race.filter(function (x) { return x.status === 'conflict'; });
  check(oks.length === 1 && conflicts.length === 1, 'race: one ok, one conflict (got ' + race.map(function (x) { return x.status; }).join(',') + ')');
  var afterRace = await adapter.readDoc('party');
  check(afterRace.doc.serverRev === 4 && afterRace.doc.n === 11, 'race: exactly one inc applied, rev 4, n 11');

  /* 4. Lost-response duplicate: the winner's writeId re-POSTed. */
  var winnerId = oks[0].doc.writeId;
  var dup = await post(adapter, 3, [{ op: 'inc' }], winnerId);
  check(dup.status === 'ok' && dup.duplicate === true, 'duplicate re-POST must be ok + duplicate:true');
  check(dup.doc.serverRev === 4 && dup.doc.n === 11, 'duplicate must not re-apply (rev 4, n 11)');

  /* 5. Ring eviction: 11 more sequential writes, then retry the
     first writeId — it has fallen out of the 10-entry ring, so the
     retry answers conflict, not duplicate. */
  var rev = 4;
  for (var i = 0; i < 11; i++) {
    var w = await post(adapter, rev, [{ op: 'inc' }], 'w-fill-' + i);
    check(w.status === 'ok', 'fill write ' + i + ' must be ok');
    rev = w.doc.serverRev;
  }
  check(rev === 15, 'ring fill ends at rev 15, got ' + rev);
  var evicted = await post(adapter, 3, [{ op: 'inc' }], 'w-first');
  check(evicted.status === 'conflict', 'evicted writeId retry must be conflict, got ' + evicted.status);

  /* 6. Bad op: 400 + failedOpIndex, nothing written. */
  var bad = await post(adapter, 15, [{ op: 'inc' }, { op: 'bad' }], 'w-bad');
  check(bad.status === 'bad' && bad.failedOpIndex === 1, 'bad op: status bad, failedOpIndex 1');
  var afterBad = await adapter.readDoc('party');
  check(afterBad.doc.serverRev === 15 && afterBad.doc.n === 22, 'bad op must write nothing (rev 15, n 22)');

  /* 7. No-change: every op rejected, no rev bump. */
  var nc = await post(adapter, 15, [{ op: 'reject' }], 'w-nochange');
  check(nc.status === 'nochange', 'all-rejected must be nochange, got ' + nc.status);
  var afterNc = await adapter.readDoc('party');
  check(afterNc.doc.serverRev === 15 && afterNc.doc.n === 22, 'nochange must not bump the rev');

  /* 8. Versions reflect the latest rev/writeId; a writeVersions
     with a bogus (backwards) rev must not move it backwards. */
  var v = await adapter.readVersions();
  check(v && v.party && v.party.rev === 15, 'readVersions party rev 15, got ' + JSON.stringify(v && v.party));
  check(v.party.writeId === 'w-fill-10', 'readVersions party writeId is the latest write');
  await adapter.writeVersions('party', 1, 'w-bogus');
  var v2 = await adapter.readVersions();
  check(v2.party.rev === 15, 'writeVersions with a backwards rev must not move the rev');

  console.log(label + ': ' + passed + ' checks passed');
  return passed;
}

/* --- Racing first writes, on a fresh store per adapter --- */
async function runFirstWriteRace(label, makeAdapter) {
  var adapter = await makeAdapter();
  var race = await Promise.all([
    post(adapter, 0, [{ op: 'inc' }], 'w-fw-a'),
    post(adapter, 0, [{ op: 'inc' }], 'w-fw-b')
  ]);
  var oks = race.filter(function (x) { return x.status === 'ok'; });
  var conflicts = race.filter(function (x) { return x.status === 'conflict'; });
  assert.ok(oks.length === 1 && conflicts.length === 1,
    label + ': racing first writes: one ok, one conflict (got ' + race.map(function (x) { return x.status; }).join(',') + ')');
  var after = await adapter.readDoc('party');
  assert.ok(after.doc.serverRev === 1 && after.doc.n === 1,
    label + ': racing first writes: exactly one inc applied, rev 1, n 1');
  console.log(label + ': racing first writes passed');
}

/* --- ensureSchema regression: the real schema file through the real
   splitting code (PR 1 follow-up). ensureSchema used to split on ';'
   BEFORE stripping -- comment lines, so the semicolon in the schema
   header ("-- everything); server_rev ...") cut a statement in two
   and left comment text in front of CREATE TABLE — real Postgres 18
   rejects it (syntax error at or near "server_rev"), and so does
   pg-mem. The conformance scenarios never caught it because they
   applied the schema with db.public.none, bypassing ensureSchema.
   This check runs ensureSchema itself on a fresh pg-mem database and
   proves the table exists and takes a write. */
async function runEnsureSchemaCheck() {
  var db = newDb();
  var pool = new (db.adapters.createPg().Pool)();
  var q = function (text, params) { return pool.query(text, params); };
  await dbStore.ensureSchema(q);
  var adapter = dbStore.createPgStore(q);
  var doc = { serverRev: 1, writeId: 'w-ensure', writeIds: ['w-ensure'], n: 1 };
  var w = await adapter.writeDoc('party', doc, null);
  assert.strictEqual(w.status, 'ok', 'first write after ensureSchema must be ok, got ' + w.status);
  var read = await adapter.readDoc('party');
  assert.ok(read.doc && read.doc.n === 1 && read.etag === 1,
    'read after ensureSchema write must round-trip, got ' + JSON.stringify(read));
  await pool.end();
  console.log('postgres: ensureSchema (comment-aware split) passed');
}

async function main() {
  /* Blob adapter, over the in-memory fake. The fake is shared by
     both Blob runs (scenarios + first-write race), so the race uses
     a different store key via a fresh adapter instance on a fresh
     fake — simpler: run the race first on an empty fake, then the
     scenarios. */
  var blobAdapter = storeLib.createBlobStore();
  await runFirstWriteRace('blob', async function () { return blobAdapter; });
  blobStore.clear();
  await runScenarios('blob', blobAdapter);

  /* Postgres adapter, over pg-mem with the real schema. */
  await runEnsureSchemaCheck();
  var db = newDb();
  var schemaSql = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'schema.sql'), 'utf8');
  db.public.none(schemaSql);
  var pool = new (db.adapters.createPg().Pool)();
  var pgQuery = function (text, params) { return pool.query(text, params); };
  var pgAdapter = dbStore.createPgStore(pgQuery);
  await runFirstWriteRace('postgres', async function () { return pgAdapter; });
  /* The race wrote rev 1; wipe the row so the scenarios start fresh. */
  await pgQuery('DELETE FROM stores WHERE store = $1', ['party']);
  await runScenarios('postgres', pgAdapter);
  await pool.end();

  console.log('store-conformance-test OK: Blob and Postgres adapters agree on every scenario');
}

main().catch(function (e) {
  console.error('store-conformance-test FAILED:', e && e.stack ? e.stack : e);
  process.exit(1);
});
