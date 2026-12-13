/* Unit test for api/map.js read sanitisation — the coverage the live
   API can no longer exercise. Since the ops protocol landed (30 Nov
   2026) no op writes the reserved slots (fog / combat / templates /
   pings) or arbitrary top-level fields, so a live client cannot put
   garbage there any more — but a stored doc written before the
   protocol (or by a bad client through an old tab) still passes
   through sanitizeMap on every read, and that sanitiser must keep
   dropping the garbage. This test seeds a dirty map.json directly
   into a mocked Blob store and asserts the GET sanitises it:
   - reserved templates / pings / fog slots strictly validated,
     never arbitrary JSON (28 Nov 2026 fix #8);
   - unknown top-level fields dropped;
   - ruler never published (null in shared state);
   - a token's whole footprint clamped onto the map's real bounds
     (fix #5) and movedBy / deletedTokens surviving the round-trip
     (fixes #9 / #4).
   Mocks @vercel/blob via require.cache so the real handler runs
   against the exact @vercel/blob v2 return shape (get() returns a
   web ReadableStream; see tests/blob-read-test.js), with the ETag
   modeling the server's conditional writes rely on
   (SYNC_PROTOCOL.md §5).
   Run: node tests/map-sanitize-test.js
   Exits non-zero on any failure. */
'use strict';
const assert = require('node:assert');
const path = require('node:path');

// In-memory fake Blob store, keyed by pathname: { body, etag }.
const store = new Map();
let etagCounter = 0;
function nextEtag() { etagCounter++; return 'etag-' + etagCounter; }

function webStreamOf(text) {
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
      /* get() serves the etag WEAK (W/...) — see party-api-test.js. */
      blob: { url: 'https://example.blob/' + key, pathname: key, size: rec.body.length, contentType: 'application/json', etag: 'W/' + rec.etag }
    };
  }
};
require.cache[blobPath] = {
  id: blobPath, filename: blobPath, loaded: true, exports: fakeBlob
};

const handler = require(path.join(__dirname, '..', 'api', 'map.js'));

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

const DIRTY_MAP = {
  version: 1, rev: 42, serverRev: 7, writeId: 'w-seed-1', updatedAt: '2026-11-28T20:00:00.000Z',
  name: 'Dirty map',
  map: {
    image: { url: 'https://example.com/maps/tavern.jpg', blobKey: null, width: 1200, height: 900, bytes: 0, format: 'jpg' },
    grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true }
  },
  tokens: [{
    id: 'tok-dirty-1', kind: 'character', charId: 'char-dirty-1', foeId: null,
    name: 'Dirty Fighter', x: 100, y: 100, size: 4, color: '#2e7d32', initials: 'DF',
    ownerVisitorId: 'v-dirty-test',
    movedBy: { visitorId: 'v-dirty-test', at: '2026-11-28T20:00:00.000Z' },
    hp: { current: 44, max: 44, temp: 0 }, ac: 16, conditions: [], visible: true,
    aura: { name: 'Aura of Protection', radius: 10, enabled: true }
  }, {
    id: 'tok-dirty-2', kind: 'character', charId: 'char-dirty-2', foeId: null,
    name: 'Dirty Warlock', x: 2, y: 2, size: 1, color: '#5e35b1', initials: 'DW',
    ownerVisitorId: null, movedBy: null,
    hp: { current: 38, max: 38, temp: 0 }, ac: 16, conditions: [], visible: true,
    aura: { name: 'Too Big', radius: 500, enabled: 'yes', color: '#fff', junk: 1 }
  }, {
    id: 'tok-dirty-3', kind: 'character', charId: 'char-dirty-3', foeId: null,
    name: 'Dirty Ranger', x: 3, y: 3, size: 1, color: '#00695c', initials: 'DR',
    ownerVisitorId: null, movedBy: null,
    hp: { current: 40, max: 40, temp: 0 }, ac: 15, conditions: [], visible: true,
    aura: { name: 'No Radius', radius: 'x', enabled: true }
  }],
  deletedTokens: ['char-deleted-1'],
  ruler: { from: { x: 0, y: 0 }, to: { x: 5, y: 5 } },
  dm: { visitorId: null, claimedAt: null },
  fog: { enabled: false, revealed: [
    { id: 'f1', shape: 'rect', points: [[0, 0], [5, 5]] },
    { id: 'bad-shape', shape: 'circle', points: [[0, 0], [1, 1]] },
    { id: 'bad-points', shape: 'polygon', points: [[0, 0], [1, 1]] },
    { shape: 'rect', points: [[0, 0], [1, 1]] },
    'not-an-object'
  ] },
  combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false },
  templates: [
    { id: 't1', kind: 'circle', origin: { x: 5, y: 5 }, size: 10, rotation: 0, color: '#f00', by: 'v-dirty-test' },
    { id: 'bad-kind', kind: 'triangle', origin: { x: 1, y: 1 }, size: 5 },
    { id: 'bad-origin', kind: 'circle', origin: { x: 'nope', y: 1 }, size: 5 },
    { id: 'bad-size', kind: 'circle', origin: { x: 1, y: 1 }, size: 999 },
    { kind: 'circle', origin: { x: 1, y: 1 }, size: 5 },
    'not-an-object'
  ],
  pings: [
    { id: 'p1', x: 3, y: 4, by: 'v-dirty-test', at: '2026-11-28T20:00:00.000Z', expiresAt: '2026-11-28T20:01:00.000Z' },
    { id: 'bad-ping', x: 'nope', y: 1 },
    { x: 1, y: 1 }
  ],
  evil: 'must-be-dropped'
};

async function main() {
  // Seed the dirty doc directly (the way a pre-protocol stored doc
  // would look) — the API never writes this shape any more.
  store.set('map.json', { body: JSON.stringify(DIRTY_MAP), etag: 'etag-seed-1' });

  const r = await call('GET');
  assert.strictEqual(r.status, 200, 'GET must be 200');
  const m = r.json;
  assert.strictEqual(m.serverRev, 7, 'GET keeps the stored serverRev');
  assert.strictEqual(m.writeId, 'w-seed-1', 'GET keeps the stored writeId');
  const tok = (m.tokens || [])[0] || {};
  assert.strictEqual(tok.x, 26, 'size-4 token at (100,100) clamped to x=26 on read');
  assert.strictEqual(tok.y, 18, 'size-4 token at (100,100) clamped to y=18 on read');
  assert.deepStrictEqual(tok.movedBy, { visitorId: 'v-dirty-test', at: '2026-11-28T20:00:00.000Z' }, 'movedBy survives the read');
  assert.deepStrictEqual(m.deletedTokens, ['char-deleted-1'], 'deletedTokens survives the read');
  assert.strictEqual(m.ruler, null, 'ruler is never published (null in shared state)');
  assert.strictEqual('evil' in m, false, 'unknown top-level fields are dropped');
  assert.strictEqual(Array.isArray(m.templates) && m.templates.length, 1, 'templates: only the well-formed circle survives');
  assert.strictEqual(m.templates[0].id, 't1', 'templates: the survivor is t1');
  assert.strictEqual(m.templates[0].kind, 'circle', 'templates: the survivor is a circle');
  assert.strictEqual(Array.isArray(m.pings) && m.pings.length, 1, 'pings: only the well-formed ping survives');
  assert.strictEqual(m.pings[0].id, 'p1', 'pings: the survivor is p1');
  assert.strictEqual(m.pings[0].x, 3, 'pings: the survivor keeps its coords');
  assert.strictEqual(m.fog && Array.isArray(m.fog.revealed) && m.fog.revealed.length, 1, 'fog.revealed: only the well-formed rect survives');
  assert.strictEqual(m.fog.revealed[0].id, 'f1', 'fog.revealed: the survivor is f1');
  assert.strictEqual(m.fog.revealed[0].shape, 'rect', 'fog.revealed: the survivor is a rect');
  /* Auras (issue #23): a well-formed aura survives; a radius over
     the 120 ft cap clamps to 120 and stray fields are dropped; a
     non-numeric radius means no aura at all; a token with no aura
     reads back null. */
  assert.deepStrictEqual(tok.aura, { name: 'Aura of Protection', radius: 10, enabled: true }, 'aura: a well-formed aura survives the read');
  var tok2 = (m.tokens || [])[1] || {};
  assert.deepStrictEqual(tok2.aura, { name: 'Too Big', radius: 120, enabled: true }, 'aura: radius clamps to 120, extra fields dropped, truthy enabled becomes true');
  var tok3 = (m.tokens || [])[2] || {};
  assert.strictEqual(tok3.aura, null, 'aura: a non-numeric radius means no aura');

  /* updateToken with an aura, through the real applyOp: the aura
     lands, and a later updateToken can clear it again. */
  var doc = JSON.parse(JSON.stringify(m));
  var res = handler.applyOp(doc, { op: 'updateToken', tokenId: 'tok-dirty-2', fields: { aura: { name: 'Darkness', radius: 15, enabled: false } } });
  assert.strictEqual(res, 'applied', 'updateToken with an aura applies');
  assert.deepStrictEqual(doc.tokens[1].aura, { name: 'Darkness', radius: 15, enabled: false }, 'updateToken: the aura lands on the token');
  assert.strictEqual(doc.tokens[1].x, 2, 'updateToken: x is untouched by an aura update');
  var res2 = handler.applyOp(doc, { op: 'updateToken', tokenId: 'tok-dirty-2', fields: { aura: null } });
  assert.strictEqual(res2, 'applied', 'updateToken can clear an aura');
  assert.strictEqual(doc.tokens[1].aura, null, 'updateToken: clearing leaves aura null');

  // The sanitiser runs on the read path only — the stored doc itself
  // is untouched until an op writes it. A no-op read must not bump
  // the rev: a second GET reads the same stored doc.
  const r2 = await call('GET');
  assert.strictEqual(r2.json.serverRev, 7, 'a read does not bump serverRev');

  console.log('map-sanitize-test: all assertions passed');
}

main().catch(function (e) {
  console.error('map-sanitize-test FAILED: ' + (e && e.stack || e));
  process.exit(1);
});
