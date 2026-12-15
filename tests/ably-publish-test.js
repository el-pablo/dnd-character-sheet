/* Unit test for lib/ably-publish.js and its commitOps hook
   (PR 3 of the database move: PLAN.md §2.4, §3 PR 3).
   Covers:
     publishHint with no ABLY_API_KEY -> false, and fetch is never
       called (the no-key path costs nothing);
     publishHint with a key -> POSTs one message to the Ably REST
       API: https://rest.ably.io/channels/store:<store>/messages,
       Basic auth from the key, body {name:'updated',
       data:{store, serverRev, writeId}} — no document, no ops;
     a failing fetch -> false, never a throw (a publish failure
       never fails the write);
     commitOps calls publishHint on an accepted write, and NOT on a
       conflict or a nochange (all ops rejected).
   fetch is stubbed globally; the key is a fake test value, never a
   real one. Note publishHint hands the publish to Vercel's
   waitUntil when @vercel/functions is available (installed here),
   so the fetch lands in the background — the tests wait a tick
   before asserting on it.
   Run: node tests/ably-publish-test.js
   Exits non-zero on any failure. */
'use strict';
const assert = require('node:assert');

const publishLib = require('../lib/ably-publish');
const ops = require('../lib/ops-store');

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function main() {
  var savedKey = process.env.ABLY_API_KEY;
  var savedFetch = global.fetch;
  var savedError = console.error;
  var errors = [];
  console.error = function () { errors.push(Array.prototype.join.call(arguments, ' ')); };
  try {
    // 1. No key -> false, fetch never called.
    delete process.env.ABLY_API_KEY;
    var calls = [];
    global.fetch = function () { calls.push(Array.prototype.slice.call(arguments)); return Promise.resolve({ ok: true }); };
    assert.strictEqual(await publishLib.publishHint('party', 42, 'w-abc'), false);
    assert.strictEqual(calls.length, 0, 'no fetch without a key');

    // 2. Key set -> one REST publish, right URL/method/auth/body.
    process.env.ABLY_API_KEY = 'test-app.test-key:sekrit-test-value-0123456789';
    calls = [];
    global.fetch = function (url, opts) {
      calls.push({ url: url, opts: opts });
      return Promise.resolve({ ok: true });
    };
    assert.strictEqual(await publishLib.publishHint('party', 42, 'w-abc'), true, 'handed off (waitUntil)');
    await sleep(50);
    assert.strictEqual(calls.length, 1, 'exactly one publish');
    assert.strictEqual(calls[0].url, 'https://rest.ably.io/channels/store%3Aparty/messages');
    assert.strictEqual(calls[0].opts.method, 'POST');
    assert.strictEqual(calls[0].opts.headers['Content-Type'], 'application/json');
    var auth = calls[0].opts.headers.Authorization || '';
    assert.ok(auth.indexOf('Basic ') === 0, 'Basic auth');
    assert.strictEqual(
      Buffer.from(auth.slice('Basic '.length), 'base64').toString('utf8'),
      process.env.ABLY_API_KEY + ':',
      'auth is the key');
    var body = JSON.parse(calls[0].opts.body);
    assert.deepStrictEqual(body, { name: 'updated', data: { store: 'party', serverRev: 42, writeId: 'w-abc' } });
    assert.ok(calls[0].opts.body.indexOf('sekrit') === -1, 'body carries no secret (only ids)');

    // 3. Failing fetch -> publishHint still resolves (handed off),
    // the failure is logged, and nothing throws.
    errors = [];
    global.fetch = function () { return Promise.reject(new Error('network down')); };
    assert.strictEqual(await publishLib.publishHint('map', 7, 'w-def'), true, 'handed off even when the publish will fail');
    await sleep(50);
    assert.ok(errors.some(function (e) { return e.indexOf('[ably] hint publish failed for map') !== -1; }),
      'publish failure is logged, got: ' + JSON.stringify(errors));

    // 4. The timeout race (_publishOnce): a fetch that never settles
    // resolves false after ~1 s instead of hanging.
    global.fetch = function () { return new Promise(function () {}); };
    var t0 = Date.now();
    assert.strictEqual(await publishLib._publishOnce('test-app.test-key:sekrit-test-value-0123456789', 'rolls', 3, 'w-ghi'), false);
    var took = Date.now() - t0;
    assert.ok(took >= 900 && took < 5000, 'timeout race resolves in ~1 s, took ' + took + 'ms');

    // 5. commitOps hook: a fake adapter (in-memory doc) + the real
    // commitOps. Accepted write -> one publish with the new rev and
    // the stamped writeId. Conflict -> none. Nochange -> none.
    var doc = { serverRev: 5, writeId: 'w-old', writeIds: ['w-old'], characters: [] };
    var adapter = {
      writeDoc: async function () { return { status: 'ok' }; },
      writeVersions: async function () { return true; }
    };
    var readDoc = async function () { return { doc: JSON.parse(JSON.stringify(doc)), etag: 'etag-1' }; };
    function applyOp(d, op) {
      if (op.op === 'setRuleset') { d.ruleset = op.ruleset; return 'applied'; }
      return 'rejected:not-found';
    }
    calls = [];
    global.fetch = function (url, opts) {
      calls.push({ url: url, opts: opts });
      return Promise.resolve({ ok: true });
    };
    var r = await ops.commitOps(adapter, {
      store: 'party', baseRev: 5, ops: [{ op: 'setRuleset', ruleset: '5e2024' }],
      writeId: 'w-new-1', readDoc: readDoc, applyOp: applyOp
    });
    assert.strictEqual(r.status, 'ok');
    assert.strictEqual(r.doc.serverRev, 6);
    await sleep(50);
    assert.strictEqual(calls.length, 1, 'one publish for the accepted write');
    var published = JSON.parse(calls[0].opts.body);
    assert.deepStrictEqual(published.data, { store: 'party', serverRev: 6, writeId: 'w-new-1' });

    // Conflict: baseRev stale -> no publish.
    calls = [];
    r = await ops.commitOps(adapter, {
      store: 'party', baseRev: 4, ops: [{ op: 'setRuleset', ruleset: '5e2024' }],
      writeId: 'w-new-2', readDoc: readDoc, applyOp: applyOp
    });
    assert.strictEqual(r.status, 'conflict');
    await sleep(50);
    assert.strictEqual(calls.length, 0, 'no publish on conflict');

    // Nochange: every op rejected -> no publish.
    calls = [];
    r = await ops.commitOps(adapter, {
      store: 'party', baseRev: 5, ops: [{ op: 'bogus', id: 'x' }],
      writeId: 'w-new-3', readDoc: readDoc, applyOp: applyOp
    });
    assert.strictEqual(r.status, 'nochange');
    await sleep(50);
    assert.strictEqual(calls.length, 0, 'no publish when nothing applied');

    // Duplicate flush (writeId already in the ring): the write
    // landed on an earlier attempt, so the hint is re-published.
    calls = [];
    r = await ops.commitOps(adapter, {
      store: 'party', baseRev: 5, ops: [{ op: 'setRuleset', ruleset: '5e2024' }],
      writeId: 'w-old', readDoc: readDoc, applyOp: applyOp
    });
    assert.strictEqual(r.status, 'ok');
    assert.strictEqual(r.duplicate, true);
    await sleep(50);
    assert.strictEqual(calls.length, 1, 'one re-publish for the duplicate flush');
    assert.deepStrictEqual(JSON.parse(calls[0].opts.body).data, { store: 'party', serverRev: 5, writeId: 'w-old' });

    console.log('ably-publish-test: all assertions passed');
  } finally {
    if (savedKey === undefined) delete process.env.ABLY_API_KEY;
    else process.env.ABLY_API_KEY = savedKey;
    global.fetch = savedFetch;
    console.error = savedError;
  }
}

main().catch(function (e) {
  console.error('ably-publish-test FAILED:', e);
  process.exit(1);
});
