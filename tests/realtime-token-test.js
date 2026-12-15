/* Unit test for api/realtime-token.js — the Ably token route
   (PR 3 of the database move: PLAN.md §2.4, §3 PR 3).
   Covers:
     no ABLY_API_KEY -> {live:false, error:'not_configured'} (the
       sheet polls exactly as before);
     key set -> {live:true, tokenRequest} minted through the ably
       package, with the narrow capability (subscribe store:*,
       publish store:map only) and a one-hour TTL, and the root key
       never in the response;
     mint failure -> {live:false, error:'token_failed'} (no throw,
       no secret in the response);
     non-GET -> 405.
   The ably package is stubbed through require.cache so no network
   and no real key are involved. The route requires 'ably/promises'
   lazily (only when a key is set), so the stub must be installed
   before the handler runs.
   Run: node tests/realtime-token-test.js
   Exits non-zero on any failure. */
'use strict';
const assert = require('node:assert');
const path = require('node:path');

const routePath = path.join(__dirname, '..', 'api', 'realtime-token.js');
const ablyPromisesPath = require.resolve('ably/promises');

function mockRes() {
  var res = {
    headers: {},
    _code: null,
    _json: null,
    setHeader: function (k, v) { this.headers[k] = v; },
    status: function (code) { this._code = code; return this; },
    json: function (obj) { this._json = obj; return this; },
    end: function () { return this; }
  };
  return res;
}

async function callHandler(method) {
  delete require.cache[routePath];
  var handler = require(routePath);
  var res = mockRes();
  await handler({ method: method || 'GET' }, res);
  return res;
}

function installAblyStub(behaviour) {
  // behaviour: { tokenRequest } to return, or { fail: Error } to throw.
  var seen = { key: null, tokenParams: null };
  function FakeRest(key) { seen.key = key; }
  FakeRest.prototype.auth = null;
  FakeRest.prototype = {
    auth: {
      createTokenRequest: async function (tokenParams) {
        seen.tokenParams = tokenParams;
        if (behaviour.fail) throw behaviour.fail;
        return behaviour.tokenRequest;
      }
    }
  };
  require.cache[ablyPromisesPath] = {
    id: ablyPromisesPath,
    filename: ablyPromisesPath,
    loaded: true,
    exports: { Rest: FakeRest }
  };
  return seen;
}

function removeAblyStub() {
  delete require.cache[ablyPromisesPath];
}

async function main() {
  var savedKey = process.env.ABLY_API_KEY;
  try {
    // 1. No key -> not_configured, no ably touched.
    delete process.env.ABLY_API_KEY;
    var res = await callHandler('GET');
    assert.strictEqual(res._code, 200);
    assert.strictEqual(res._json.live, false);
    assert.strictEqual(res._json.error, 'not_configured');
    assert.ok(!('tokenRequest' in res._json), 'no tokenRequest without a key');

    // 2. Key set -> live:true with a token request minted with the
    // narrow capability; the key itself never appears in the response.
    process.env.ABLY_API_KEY = 'test-app.test-key:sekrit-test-value-0123456789';
    var canned = {
      keyName: 'test-app.test-key', nonce: 'n-1', timestamp: 1790000000000,
      ttl: 3600000, capability: '{"store:*":["subscribe"],"store:map":["subscribe","publish"]}',
      mac: 'canned-mac'
    };
    var seen = installAblyStub({ tokenRequest: canned });
    res = await callHandler('GET');
    assert.strictEqual(res._code, 200);
    assert.strictEqual(res._json.live, true);
    assert.deepStrictEqual(res._json.tokenRequest, canned);
    assert.strictEqual(seen.key, process.env.ABLY_API_KEY, 'mint uses the env key');
    assert.strictEqual(seen.tokenParams.ttl, 3600000, 'one-hour TTL');
    assert.deepStrictEqual(seen.tokenParams.capability, {
      'store:*': ['subscribe'],
      'store:map': ['subscribe', 'publish']
    }, 'narrow capability: subscribe everywhere, publish on store:map only');
    assert.ok(JSON.stringify(res._json).indexOf('sekrit-test-value') === -1, 'root key never in the response');
    removeAblyStub();

    // 3. Mint failure -> token_failed, still 200, still no secret.
    installAblyStub({ fail: new Error('ably exploded') });
    res = await callHandler('GET');
    assert.strictEqual(res._code, 200);
    assert.strictEqual(res._json.live, false);
    assert.strictEqual(res._json.error, 'token_failed');
    assert.ok(!('tokenRequest' in res._json), 'no tokenRequest on failure');
    removeAblyStub();

    // 4. Non-GET -> 405.
    res = await callHandler('POST');
    assert.strictEqual(res._code, 405);
    assert.strictEqual(res._json.error, 'method_not_allowed');

    console.log('realtime-token-test: all assertions passed');
  } finally {
    if (savedKey === undefined) delete process.env.ABLY_API_KEY;
    else process.env.ABLY_API_KEY = savedKey;
    removeAblyStub();
  }
}

main().catch(function (e) {
  console.error('realtime-token-test FAILED:', e);
  process.exit(1);
});
