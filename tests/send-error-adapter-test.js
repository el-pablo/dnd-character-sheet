/* sendError must not report a Postgres error as blob_not_configured
   (PR #18, 10 Dec 2026). The client treats blob_not_configured as
   permanent — "no store, stay local" — so a Postgres/Neon failure
   whose message happens to match the blob pattern (a Neon endpoint
   answering "Invalid authentication token", a credential error)
   wedged watchers into local-only mode for the session, even though
   the store was fine and the error was transient. sendError now
   takes the active adapter's name: on the Postgres adapter such
   errors are 500 server_error (transient, the client retries); on
   the Blob adapter — or when no adapter is passed, as the Blob-only
   map-image route does — the old mapping stands.
   Run: node tests/send-error-adapter-test.js
   Exits non-zero on any failure. Fails on pristine main: sendError
   there takes no adapter argument, so the Postgres cases answer 503. */
'use strict';
const assert = require('node:assert');
const path = require('node:path');
const blobLib = require(path.join(__dirname, '..', 'lib', 'blob-store'));
const storeLib = require(path.join(__dirname, '..', 'lib', 'store'));

const info = { blobConfigured: true, diag: { hasStoreId: true, hasOidc: false, hasRwToken: false } };

function mockRes() {
  const res = { statusCode: 0, headers: {}, bodyText: '' };
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => { res.bodyText = JSON.stringify(o); return res; };
  res.end = () => res;
  return res;
}
function send(e, adapter) {
  const res = mockRes();
  blobLib.sendError(res, e, info, adapter);
  return { status: res.statusCode, json: res.bodyText ? JSON.parse(res.bodyText) : null };
}

// A Neon endpoint auth error mentions a token but is not a Blob error.
const neonTokenError = new Error('NeonDbError: Invalid authentication token');
// A Neon pooled-connection error mentions credentials.
const neonCredentialError = new Error('NeonDbError: connection failed — pooled connection credential check failed');

let r = send(neonTokenError, 'postgres');
assert.strictEqual(r.status, 500, 'Neon token error on postgres should be 500, got ' + r.status);
assert.strictEqual(r.json.error, 'server_error', 'Neon token error on postgres should be server_error');
r = send(neonCredentialError, 'postgres');
assert.strictEqual(r.status, 500, 'Neon credential error on postgres should be 500, got ' + r.status);
assert.strictEqual(r.json.error, 'server_error', 'Neon credential error on postgres should be server_error');

// The same messages on the Blob adapter are still blob_not_configured.
r = send(neonTokenError, 'blob');
assert.strictEqual(r.status, 503, 'Neon token error on blob should be 503, got ' + r.status);
assert.strictEqual(r.json.error, 'blob_not_configured', 'Neon token error on blob should be blob_not_configured');
r = send(neonCredentialError, 'blob');
assert.strictEqual(r.status, 503, 'Neon credential error on blob should be 503, got ' + r.status);
assert.strictEqual(r.json.error, 'blob_not_configured', 'Neon credential error on blob should be blob_not_configured');

// No adapter passed (the Blob-only map-image route): old behaviour.
r = send(neonTokenError);
assert.strictEqual(r.status, 503, 'Neon token error with no adapter should be 503, got ' + r.status);
assert.strictEqual(r.json.error, 'blob_not_configured', 'Neon token error with no adapter should be blob_not_configured');

// A genuine Blob auth error on the Blob adapter is still 503.
r = send(new Error('Blob store is not configured'), 'blob');
assert.strictEqual(r.status, 503, 'genuine Blob error on blob should be 503, got ' + r.status);
assert.strictEqual(r.json.error, 'blob_not_configured', 'genuine Blob error on blob should be blob_not_configured');

// A plain error on either adapter is server_error.
r = send(new Error('boom'), 'postgres');
assert.strictEqual(r.status, 500, 'plain error on postgres should be 500, got ' + r.status);
assert.strictEqual(r.json.error, 'server_error', 'plain error on postgres should be server_error');
r = send(new Error('boom'), 'blob');
assert.strictEqual(r.status, 500, 'plain error on blob should be 500, got ' + r.status);
assert.strictEqual(r.json.error, 'server_error', 'plain error on blob should be server_error');

// 4xx passthrough is untouched by the adapter argument.
const tooBig = new Error('body too large');
tooBig.statusCode = 413;
tooBig.code = 'body_too_large';
r = send(tooBig, 'postgres');
assert.strictEqual(r.status, 413, '413 should pass through on postgres, got ' + r.status);
assert.strictEqual(r.json.error, 'body_too_large', '413 should keep its code on postgres');
r = send(tooBig, 'blob');
assert.strictEqual(r.status, 413, '413 should pass through on blob, got ' + r.status);

// storeName() — the helper the routes pass — reports the selected
// backend without creating the adapter (so a catch path never throws).
delete process.env.DB_STORE;
assert.strictEqual(storeLib.storeName(), 'blob', 'storeName should be blob with DB_STORE unset');
process.env.DB_STORE = 'postgres';
assert.strictEqual(storeLib.storeName(), 'postgres', 'storeName should be postgres with DB_STORE=postgres');
process.env.DB_STORE = 'sqlite';
assert.strictEqual(storeLib.storeName(), 'blob', 'storeName should be blob for any non-postgres value');
delete process.env.DB_STORE;

console.log('send-error-adapter-test: all assertions passed');
