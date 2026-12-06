/* Unit test for scripts/migrate-blob-to-pg.js --reverse retry guard
   (review 6211358683 on PR #12): after a Blob write conflict, the retry
   re-reads the target — if that fresh read shows a NEWER rev than the
   source, the script must refuse, not clobber it with the retry write.
   The old code retried unconditionally, so a racing newer write landing
   inside the retry window would be overwritten.
   Run: node tests/migrate-reverse-test.js --target staging --reverse --stores=party
   (the script reads its args from process.argv; the test file itself is
   argv[1]; --stores takes the equals form only). Exits non-zero on any failure. Nothing here touches the
   network: the Neon driver and both store adapters are stubbed via
   require.cache, and process.exit is intercepted. */
'use strict';
const assert = require('node:assert');
const path = require('node:path');

/* --- Fake adapters -------------------------------------------------- */
/* Postgres source: party at rev 5. */
const PG_DOC = { serverRev: 5, characters: [{ id: 'a', name: 'Proof A' }], writeId: 'w-pg-5' };
/* Blob target, first read: rev 4 (older, so the first newer-check passes). */
const BLOB_OLD = { serverRev: 4, characters: [{ id: 'a', name: 'Proof A' }], writeId: 'w-blob-4' };
/* Blob target, re-read after the conflict: rev 6 — a racing write landed
   a NEWER rev while the script was running. */
const BLOB_NEW = { serverRev: 6, characters: [{ id: 'a', name: 'Proof A' }, { id: 'b', name: 'Proof B' }], writeId: 'w-blob-6' };

const calls = { blobReads: 0, blobWrites: 0, writeVersions: 0, writeArgs: [] };
const fakeBlob = {
  readDoc: async function (name) {
    assert.strictEqual(name, 'party');
    calls.blobReads++;
    /* First read: the old rev. Every later read: the racing newer rev. */
    return calls.blobReads === 1
      ? { doc: BLOB_OLD, etag: 'etag-old' }
      : { doc: BLOB_NEW, etag: 'etag-new' };
  },
  writeDoc: async function (name, doc, etag) {
    calls.blobWrites++;
    calls.writeArgs.push({ name: name, etag: etag });
    /* First attempt conflicts (the racing write). A retry, if the code
       ever makes one, would land — that is exactly what must not happen. */
    return calls.blobWrites === 1 ? { status: 'conflict' } : { status: 'ok' };
  },
  writeVersions: async function () { calls.writeVersions++; return { status: 'ok' }; },
};
const fakePg = {
  readDoc: async function (name) {
    assert.strictEqual(name, 'party');
    return { doc: PG_DOC, etag: 5 };
  },
  writeDoc: async function () { throw new Error('pg.writeDoc must not be called by --reverse'); },
};

/* Stub the modules the script requires, before requiring the script. */
require.cache[require.resolve('@neondatabase/serverless')] = {
  exports: { neon: function () { return { query: async function () { throw new Error('neon should not be called'); } }; } },
};
require.cache[require.resolve(path.join(__dirname, '..', 'lib', 'store'))] = {
  exports: { createBlobStore: function () { return fakeBlob; } },
};
require.cache[require.resolve(path.join(__dirname, '..', 'lib', 'db-store'))] = {
  exports: { createPgStore: function () { return fakePg; } },
};

/* The script needs both env vars present (values are never used: the
   SDKs and adapters are stubbed). */
process.env.BLOB_READ_WRITE_TOKEN = process.env.BLOB_READ_WRITE_TOKEN || 'dummy-token';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://dummy:dummy@localhost/dummy';

/* Capture console output and intercept process.exit. */
const realLog = console.log;
const realError = console.error;
const output = [];
console.log = function () { output.push(Array.prototype.join.call(arguments, ' ')); };
console.error = function () { output.push(Array.prototype.join.call(arguments, ' ')); };
let exitCode = null;
let done = false;
process.exit = function (code) {
  /* Record the first exit and return: the script falls through to its
     success log afterwards, which the test ignores — the assertions
     run on the recorded exit code and call counts. (Throwing here
     would surface as an uncaught exception: the script's .catch
     handler calls process.exit a second time from a sync callback.) */
  if (!done) { exitCode = code; done = true; }
};

require(path.join(__dirname, '..', 'scripts', 'migrate-blob-to-pg.js'));

(async function () {
  const deadline = Date.now() + 5000;
  while (!done && Date.now() < deadline) await new Promise(function (r) { setTimeout(r, 25); });
  console.log = realLog;
  console.error = realError;
  try {
    assert.ok(done, 'script did not reach process.exit within 5s');
    assert.strictEqual(exitCode, 1, 'expected exit 1 (refusal), got ' + exitCode + '; output:\n' + output.join('\n'));
    assert.strictEqual(calls.blobWrites, 1, 'expected exactly one Blob write attempt (the conflicted one), got ' + calls.blobWrites);
    assert.strictEqual(calls.writeVersions, 0, 'versions.json must not be refreshed on a refused copy');
    assert.ok(output.some(function (l) { return l.indexOf('REFUSED, target newer') !== -1; }),
      'expected a "REFUSED, target newer" line in output:\n' + output.join('\n'));
    realLog('migrate-reverse-test: PASS (conflict + newer re-read refused, no retry write)');
  } catch (e) {
    realError('migrate-reverse-test: FAIL — ' + (e && e.message ? e.message : e));
    realError('captured output:\n' + output.join('\n'));
    process.exitCode = 1;
  }
})();
