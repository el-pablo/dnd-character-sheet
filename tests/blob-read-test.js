/* Unit test for api/party.js readParty() — the Blob read bug.
   Mocks @vercel/blob via require.cache so the real handler runs against
   the exact @vercel/blob v2 return shape: get() returns
   { statusCode: 200, stream: <web ReadableStream>, headers, blob: <metadata> }
   where stream is an undici fetch body (getReader(), no .on) and blob is
   metadata with no .text(). The old code threw "stream.on is not a
   function" on this shape; the fixed code must return the party.
   Run: node tests/blob-read-test.js
   Exits non-zero on any failure. */
'use strict';
const assert = require('node:assert');
const path = require('node:path');

const PARTY = {
  characters: [{ id: 'test-1', name: 'Gubbo Test — delete me', level: 1 }],
  ruleset: '5e2014',
  updatedAt: '2026-11-27T12:00:00.000Z'
};

// In-memory fake Blob store, keyed by pathname.
const store = new Map();

function webStreamOf(text) {
  // Response.body is a web ReadableStream — the same shape undici's fetch
  // returns as the SDK's result.stream.
  return new Response(text).body;
}

const blobPath = require.resolve('@vercel/blob');
const fakeBlob = {
  put: async (key, body) => {
    store.set(key, typeof body === 'string' ? body : String(body));
    return { url: 'https://example.blob/party.json', pathname: key };
  },
  get: async (key, options) => {
    assert.strictEqual(options && options.access, 'private', 'get must use private access');
    if (!store.has(key)) return null; // SDK v2 returns null on 404
    return {
      statusCode: 200,
      stream: webStreamOf(store.get(key)),
      headers: new Headers({ 'content-type': 'application/json' }),
      // Metadata only — no .text() method, exactly like the real SDK.
      blob: { url: 'https://example.blob/party.json', pathname: key, size: store.get(key).length, contentType: 'application/json' }
    };
  }
};
require.cache[blobPath] = {
  id: blobPath, filename: blobPath, loaded: true, exports: fakeBlob
};

const handler = require(path.join(__dirname, '..', 'api', 'party.js'));

function mockReq(method, body) {
  const { Readable } = require('node:stream');
  const req = new Readable({ read() {} });
  req.method = method;
  req.headers = {};
  if (body !== undefined) {
    req.push(body);
    req.push(null);
  }
  return req;
}
function mockRes() {
  const res = { statusCode: 0, headers: {}, body: '' };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => { res.body = JSON.stringify(o); res.ended = true; return res; };
  res.end = () => { res.ended = true; return res; };
  return res;
}
async function call(method, body) {
  const req = mockReq(method, body);
  const res = mockRes();
  await handler(req, res);
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
}

(async () => {
  // 1. GET with no blob yet -> empty party, not an error.
  let r = await call('GET');
  assert.strictEqual(r.status, 200, 'GET empty should be 200');
  assert.deepStrictEqual(r.json.characters, [], 'GET empty should return []');
  assert.strictEqual(r.json.blobConfigured, false, 'no store id in test env -> not configured');

  // 2. POST a party as ops (upsertCharacter), then GET it back through
  // the web-stream reader.
  r = await call('POST', JSON.stringify({ baseRev: 0, ops: [{ op: 'upsertCharacter', character: PARTY.characters[0] }] }));
  assert.strictEqual(r.status, 200, 'POST should be 200');
  assert.strictEqual(r.json.ok, true, 'POST should return ok');
  assert.strictEqual(r.json.characters.length, 1, 'POST should return 1 character');

  r = await call('GET');
  assert.strictEqual(r.status, 200, 'GET after POST should be 200, not 500');
  assert.strictEqual(r.json.characters.length, 1, 'GET should return the saved character');
  assert.strictEqual(r.json.characters[0].name, 'Gubbo Test — delete me', 'GET should return the exact character');

  // 3. POST an empty party (cleanup via deleteCharacter), then GET -> [] again.
  r = await call('POST', JSON.stringify({ baseRev: 1, ops: [{ op: 'deleteCharacter', id: 'test-1' }] }));
  assert.strictEqual(r.status, 200, 'cleanup POST should be 200');
  r = await call('GET');
  assert.strictEqual(r.status, 200, 'GET after cleanup should be 200');
  assert.deepStrictEqual(r.json.characters, [], 'GET after cleanup should return []');

  // 4. blobConfigured reflects a store id even without VERCEL_OIDC_TOKEN.
  process.env.BLOB_STORE_ID = 'store_test';
  r = await call('GET');
  assert.strictEqual(r.json.blobConfigured, true, 'store id present -> configured, even with no OIDC env var');
  assert.strictEqual(r.json.diag.hasStoreId, true);
  assert.strictEqual(r.json.diag.hasOidc, false, 'VERCEL_OIDC_TOKEN is not injected into the runtime');
  delete process.env.BLOB_STORE_ID;

  console.log('blob-read-test: all assertions passed');
})().catch((e) => { console.error('blob-read-test FAILED:', e); process.exit(1); });
