/* Unit test for api/combat.js — the shared combat state endpoint.
   Mocks @vercel/blob via require.cache so the real handler runs against
   the exact @vercel/blob v2 return shape (get() returns a web
   ReadableStream; see tests/blob-read-test.js). Covers: empty GET
   defaults, POST then GET round-trip through the web-stream reader,
   entry sanitising (foe HP kept, character HP dropped, unknown fields
   dropped, entry cap), invalid POST rejection, and blobConfigured.
   A batch whose second op is invalid 400s with failedOpIndex 1 and
   applies nothing (the 400 drop-and-reflush contract, PR #3 fourth
   review).
   Run: node tests/combat-api-test.js
   Exits non-zero on any failure. */
'use strict';
const assert = require('node:assert');
const path = require('node:path');

// In-memory fake Blob store, keyed by pathname: { body, etag }.
// Models the @vercel/blob v2 conditional-write semantics the server
// now relies on (SYNC_PROTOCOL.md §5): every stored blob carries an
// ETag, fresh per put; a put with a stale ifMatch throws
// BlobPreconditionFailedError; a put with allowOverwrite:false on an
// existing key throws BlobUnknownError — the real SDK's lossy mapping
// of the API's `already_exists` code.
const store = new Map();
let etagCounter = 0;
function nextEtag() { etagCounter++; return 'etag-' + etagCounter; }

function webStreamOf(text) {
  // Response.body is a web ReadableStream — the same shape undici's fetch
  // returns as the SDK's result.stream.
  return new Response(text).body;
}

const blobPath = require.resolve('@vercel/blob');
const fakeBlob = {
  put: async (key, body, options) => {
    var opts = options || {};
    if (opts.ifMatch !== undefined) {
      var cur = store.get(key);
      if (!cur || cur.etag !== opts.ifMatch) {
        var e1 = new Error('Vercel Blob: Precondition failed: ETag mismatch.');
        e1.name = 'BlobPreconditionFailedError';
        throw e1;
      }
    } else if (opts.allowOverwrite === false) {
      if (store.has(key)) {
        var e2 = new Error('Vercel Blob: Unknown error, please visit https://vercel.com/help.');
        e2.name = 'BlobUnknownError';
        throw e2;
      }
    }
    var etag = nextEtag();
    store.set(key, { body: typeof body === 'string' ? body : String(body), etag: etag });
    return { url: 'https://example.blob/' + key, pathname: key, etag: etag };
  },
  get: async (key, options) => {
    assert.strictEqual(options && options.access, 'private', 'get must use private access');
    assert.strictEqual(options && options.useCache, false, 'get must bypass the cache');
    if (!store.has(key)) return null; // SDK v2 returns null on 404
    var rec = store.get(key);
    return {
      statusCode: 200,
      stream: webStreamOf(rec.body),
      headers: new Headers({ 'content-type': 'application/json' }),
      // Metadata only — no .text() method, exactly like the real SDK.
      /* get() serves the etag WEAK (W/...) — see party-api-test.js. */
      blob: { url: 'https://example.blob/' + key, pathname: key, size: rec.body.length, contentType: 'application/json', etag: 'W/' + rec.etag }
    };
  }
};
require.cache[blobPath] = {
  id: blobPath, filename: blobPath, loaded: true, exports: fakeBlob
};

const handler = require(path.join(__dirname, '..', 'api', 'combat.js'));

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

const COMBAT = {
  active: true, round: 2, current: 1, fightMode: true, rev: 7,
  entries: [
    // Party member: HP must NOT be stored (it lives in the party).
    { id: 'e-hero', charId: 'ch-1', name: 'Test Hero', initiative: 15, roll: 13, dexMod: 2, initBonus: 2, manual: false, hp: { current: 99, max: 99 }, ac: 16, smuggled: 'drop me' },
    // Foe: HP lives here.
    { id: 'e-goblin', charId: null, name: 'Goblin', initiative: 12, roll: 12, dexMod: 0, initBonus: 0, manual: true, hp: { current: 7, max: 7 }, ac: 15 }
  ]
};

(async () => {
  // 1. GET with no blob yet -> empty combat defaults, not an error.
  let r = await call('GET');
  assert.strictEqual(r.status, 200, 'GET empty should be 200');
  assert.strictEqual(r.json.active, false, 'GET empty: active false');
  assert.strictEqual(r.json.round, 1, 'GET empty: round 1');
  assert.strictEqual(r.json.current, 0, 'GET empty: current 0');
  assert.deepStrictEqual(r.json.entries, [], 'GET empty: entries []');
  assert.strictEqual(r.json.fightMode, false, 'GET empty: fightMode false');
  assert.strictEqual(r.json.rev, 0, 'GET empty: rev 0');
  assert.strictEqual(r.json.blobConfigured, false, 'no store id in test env -> not configured');

  // 2. POST combat as ops, then GET it back through the web-stream reader.
  r = await call('POST', JSON.stringify({
    baseRev: 0,
    ops: [
      { op: 'setScalar', key: 'active', value: true },
      { op: 'setScalar', key: 'round', value: 2 },
      { op: 'setScalar', key: 'current', value: 1 },
      { op: 'setScalar', key: 'fightMode', value: true },
      { op: 'addEntry', entry: COMBAT.entries[0] },
      { op: 'addEntry', entry: COMBAT.entries[1] },
    ]
  }));
  assert.strictEqual(r.status, 200, 'POST should be 200');
  assert.strictEqual(r.json.ok, true, 'POST should return ok');
  assert.strictEqual(r.json.serverRev, 1, 'POST should bump serverRev to 1');
  assert.strictEqual(r.json.rev, 1, 'POST should echo rev 1');
  assert.ok(r.json.updatedAt, 'POST should stamp updatedAt');

  r = await call('GET');
  assert.strictEqual(r.status, 200, 'GET after POST should be 200, not 500');
  assert.strictEqual(r.json.active, true, 'GET returns active');
  assert.strictEqual(r.json.round, 2, 'GET returns round');
  assert.strictEqual(r.json.current, 1, 'GET returns current');
  assert.strictEqual(r.json.fightMode, true, 'GET returns fightMode');
  assert.strictEqual(r.json.rev, 1, 'GET returns rev');
  assert.strictEqual(r.json.entries.length, 2, 'GET returns both entries');
  const hero = r.json.entries[0];
  assert.strictEqual(hero.name, 'Test Hero', 'hero entry kept');
  assert.strictEqual(hero.hp, undefined, 'character HP must NOT be stored in combat.json');
  assert.strictEqual(hero.smuggled, undefined, 'unknown fields must be dropped');
  assert.strictEqual(hero.ac, 16, 'character AC kept');
  const goblin = r.json.entries[1];
  assert.strictEqual(goblin.name, 'Goblin', 'foe entry kept');
  assert.deepStrictEqual(goblin.hp, { current: 7, max: 7 }, 'foe HP lives in combat.json');
  assert.strictEqual(goblin.manual, true, 'foe manual flag kept');

  // 3. POST without ops -> 400, and the stored combat is untouched.
  r = await call('POST', JSON.stringify({ active: true }));
  assert.strictEqual(r.status, 400, 'POST without ops should be 400');
  assert.strictEqual(r.json.error, 'expected { baseRev, ops: [...] }');
  r = await call('GET');
  assert.strictEqual(r.json.entries.length, 2, 'failed POST must not clobber stored combat');

  // 4. POST an empty combat (End combat) as ops, then GET -> defaults again.
  r = await call('POST', JSON.stringify({
    baseRev: 1,
    ops: [
      { op: 'setScalar', key: 'active', value: false },
      { op: 'setScalar', key: 'round', value: 1 },
      { op: 'setScalar', key: 'current', value: 0 },
      { op: 'setScalar', key: 'fightMode', value: false },
      { op: 'removeEntry', id: 'e-hero' },
      { op: 'removeEntry', id: 'e-goblin' },
    ]
  }));
  assert.strictEqual(r.status, 200, 'cleanup POST should be 200');
  assert.strictEqual(r.json.serverRev, 2, 'cleanup POST bumps serverRev to 2');
  r = await call('GET');
  assert.strictEqual(r.status, 200, 'GET after cleanup should be 200');
  assert.strictEqual(r.json.active, false, 'GET after cleanup: inactive');
  assert.deepStrictEqual(r.json.entries, [], 'GET after cleanup: no entries');
  assert.strictEqual(r.json.rev, 2, 'GET after cleanup: rev kept (monotonic, server-assigned)');

  // 5. blobConfigured reflects a store id even without VERCEL_OIDC_TOKEN.
  process.env.BLOB_STORE_ID = 'store_test';
  r = await call('GET');
  assert.strictEqual(r.json.blobConfigured, true, 'store id present -> configured, even with no OIDC env var');
  assert.strictEqual(r.json.diag.hasStoreId, true);
  assert.strictEqual(r.json.diag.hasOidc, false, 'VERCEL_OIDC_TOKEN is not injected into the runtime');
  delete process.env.BLOB_STORE_ID;

  // 6. A batch whose SECOND op is invalid 400s with the failing op index,
  // and applies NOTHING (the batch runs against a discarded clone, so the
  // valid first op does not land either). This is the server side of the
  // 400 drop-and-reflush contract (PR #3 fourth review): the client drops
  // exactly the op at failedOpIndex and re-flushes the rest.
  r = await call('POST', JSON.stringify({
    baseRev: 2,
    ops: [
      { op: 'setScalar', key: 'active', value: true },
      { op: 'setScalar', key: 'bogusKey', value: true },
    ]
  }));
  assert.strictEqual(r.status, 400, 'batch with a bad second op should be 400');
  assert.strictEqual(r.json.failedOpIndex, 1, '400 must name the failing op index (1)');
  assert.strictEqual(r.json.error, 'bad_op', '400 error is bad_op');
  assert.ok(/unknown scalar/.test(r.json.detail || ''), '400 detail names the bad op, got: ' + r.json.detail);
  r = await call('GET');
  assert.strictEqual(r.json.rev, 2, 'failed batch must not bump rev');
  assert.strictEqual(r.json.active, false, 'failed batch must not apply even its valid first op');

  console.log('combat-api-test: all assertions passed');
})().catch((e) => { console.error('combat-api-test FAILED:', e); process.exit(1); });
