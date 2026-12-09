/* Route-level tests for /api/map-image — the private-store proxy fix
   (9 Dec 2026). Runs the real api/map-image.js handler against an
   in-memory fake @vercel/blob store. No network, no credentials.
   Run: node tests/map-image-proxy-test.js
   Exits non-zero on any failure.

   What it proves:
   (a) upload stores with a PRIVATE put and returns the same-origin
       proxy URL (/api/map-image?key=...) instead of a Blob URL;
   (b) a proxy GET serves the stored bytes with the stored content
       type (and a public cache header);
   (c) a proxy GET rejects anything that is not a maps/ image key —
       a party-document key, a traversal, a wrong extension — and a
       missing blob is a 404;
   (d) delete still works on the private store (unchanged behaviour).
   All four fail on pristine main: (a) the old code puts with
   access 'public' and returns stored.url; (b)–(d) the old route
   answers GET with 405. */
'use strict';
const assert = require('node:assert');
const path = require('node:path');

process.env.BLOB_STORE_ID = 'store_test';

// 1x1 transparent PNG (real magic bytes: 89 50 4E 47).
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG = Buffer.from(PNG_B64, 'base64');

// In-memory fake Blob store, keyed by pathname: { body: Buffer, contentType }.
const store = new Map();
// Keys whose get() throws a not-found error instead of returning null
// (older SDK shapes) — for the thrown-404 case (e).
const throwKeys = new Set();
const putCalls = [];
const getCalls = [];

function webStreamOf(buf) {
  // Response.body is a web ReadableStream — the same shape undici's
  // fetch returns as the SDK's result.stream.
  return new Response(buf).body;
}

const blobPath = require.resolve('@vercel/blob');
const fakeBlob = {
  put: async (key, body, options) => {
    var opts = options || {};
    putCalls.push({ key: key, access: opts.access });
    assert.strictEqual(opts.access, 'private', 'put must use private access — the store is private, a public put 503s');
    var buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    store.set(key, { body: buf, contentType: opts.contentType || 'application/octet-stream' });
    return { url: 'https://example.blob/' + key, pathname: key };
  },
  get: async (key, options) => {
    var opts = options || {};
    getCalls.push({ key: key, access: opts.access });
    assert.strictEqual(opts.access, 'private', 'proxy get must use private access');
    if (throwKeys.has(key)) throw new Error('Blob not found');
    if (!store.has(key)) return null; // SDK v2 returns null on 404
    var rec = store.get(key);
    return {
      statusCode: 200,
      stream: webStreamOf(rec.body),
      headers: new Headers({ 'content-type': rec.contentType }),
      blob: {
        url: 'https://example.blob/' + key, pathname: key,
        contentType: rec.contentType, size: rec.body.length
      }
    };
  },
  del: async (key) => { store.delete(key); }
};
require.cache[blobPath] = {
  id: blobPath, filename: blobPath, loaded: true, exports: fakeBlob
};

const handler = require(path.join(__dirname, '..', 'api', 'map-image.js'));

function mockReq(method, body, query, url) {
  const { Readable } = require('node:stream');
  const req = new Readable({ read() {} });
  req.method = method;
  req.headers = {};
  req.query = query;
  req.url = url || '/api/map-image';
  if (body !== undefined) {
    req.push(body);
    req.push(null);
  }
  return req;
}
function mockRes() {
  const res = { statusCode: 0, headers: {}, body: null, bodyText: '' };
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => { res.bodyText = JSON.stringify(o); res.ended = true; return res; };
  res.end = (b) => { res.body = b; res.ended = true; return res; };
  return res;
}
async function callPost(body) {
  const req = mockReq('POST', JSON.stringify(body), undefined, '/api/map-image');
  const res = mockRes();
  await handler(req, res);
  return { status: res.statusCode, json: res.bodyText ? JSON.parse(res.bodyText) : null, headers: res.headers };
}
async function callGet(key, viaUrl) {
  // viaUrl: exercise the req.url query-string fallback instead of req.query.
  const req = viaUrl
    ? mockReq('GET', undefined, undefined, '/api/map-image?key=' + encodeURIComponent(key))
    : mockReq('GET', undefined, { key: key }, '/api/map-image');
  const res = mockRes();
  await handler(req, res);
  return { status: res.statusCode, body: res.body, json: res.bodyText ? JSON.parse(res.bodyText) : null, headers: res.headers };
}

(async () => {
  // (a) Upload: private put, proxy URL returned.
  let r = await callPost({ action: 'upload', dataUrl: 'data:image/png;base64,' + PNG_B64, width: 1, height: 1 });
  assert.strictEqual(r.status, 200, 'upload should be 200, got ' + r.status + ' ' + JSON.stringify(r.json));
  assert.strictEqual(r.json.ok, true, 'upload should return ok');
  assert.strictEqual(putCalls.length, 1, 'upload should put exactly once');
  assert.strictEqual(putCalls[0].access, 'private', 'upload put must be private');
  assert.match(r.json.blobKey, /^maps\/[a-z0-9]{16}\.png$/, 'blobKey should be maps/<16 random>.png');
  assert.strictEqual(r.json.url, '/api/map-image?key=' + encodeURIComponent(r.json.blobKey),
    'upload should return the proxy URL, not a Blob URL');
  assert.strictEqual(r.json.width, 1, 'upload should echo width');
  assert.strictEqual(r.json.height, 1, 'upload should echo height');
  assert.strictEqual(r.json.bytes, PNG.length, 'upload should echo byte count');
  assert.strictEqual(r.json.format, 'png', 'upload should echo format');
  const blobKey = r.json.blobKey;

  // (b) Proxy GET serves the stored bytes with the stored content type.
  // Once via req.query, once via the req.url fallback.
  let g = await callGet(blobKey, false);
  assert.strictEqual(g.status, 200, 'proxy GET should be 200, got ' + g.status);
  assert.strictEqual(g.headers['content-type'], 'image/png', 'proxy GET should serve image/png');
  assert.ok(Buffer.isBuffer(g.body), 'proxy GET body should be a Buffer');
  assert.ok(g.body.equals(PNG), 'proxy GET should serve the exact uploaded bytes');
  assert.match(g.headers['cache-control'] || '', /public/, 'proxy GET should be publicly cacheable');
  assert.match(g.headers['cache-control'] || '', /immutable/, 'proxy GET should be immutable (keys are never overwritten)');

  g = await callGet(blobKey, true);
  assert.strictEqual(g.status, 200, 'proxy GET via req.url should be 200');
  assert.ok(g.body.equals(PNG), 'proxy GET via req.url should serve the exact bytes');

  // (c) Proxy GET rejects anything that is not a maps/ image key.
  for (const [label, key, status] of [
    ['party document key', 'party.json', 400],
    ['map document key', 'map.json', 400],
    ['traversal', 'maps/../../party.json', 400],
    ['wrong extension', 'maps/aaaaaaaaaaaaaaaa.json', 400],
    ['short id', 'maps/abc.png', 400],
  ]) {
    g = await callGet(key, false);
    assert.strictEqual(g.status, status, label + ' should be ' + status + ', got ' + g.status);
    assert.strictEqual(g.json && g.json.error, 'bad_blob_key', label + ' should be bad_blob_key');
  }
  // Missing blob, well-formed key: 404.
  g = await callGet('maps/aaaaaaaaaaaaaaaa.png', false);
  assert.strictEqual(g.status, 404, 'missing blob should be 404, got ' + g.status);
  assert.strictEqual(g.json && g.json.error, 'not_found', 'missing blob should be not_found');
  // Bare GET, no key at all: 400.
  const bareReq = mockReq('GET', undefined, {}, '/api/map-image');
  const bareRes = mockRes();
  await handler(bareReq, bareRes);
  assert.strictEqual(bareRes.statusCode, 400, 'bare GET should be 400, got ' + bareRes.statusCode);

  // (d) Delete still works on the private store (unchanged behaviour).
  r = await callPost({ action: 'delete', blobKey: blobKey });
  assert.strictEqual(r.status, 200, 'delete should be 200');
  assert.strictEqual(r.json.ok, true, 'delete should return ok');
  g = await callGet(blobKey, false);
  assert.strictEqual(g.status, 404, 'GET after delete should be 404');

  // (e) A 404 that get() throws (instead of returning null) is still a
  // 404, not a 503 (PR #14 review): the message contains "Blob", which
  // sendError would otherwise map to blob_not_configured.
  throwKeys.add('maps/bbbbbbbbbbbbbbbb.png');
  g = await callGet('maps/bbbbbbbbbbbbbbbb.png', false);
  assert.strictEqual(g.status, 404, 'thrown 404 should be 404, got ' + g.status);
  assert.strictEqual(g.json && g.json.error, 'not_found', 'thrown 404 should be not_found');

  console.log('map-image-proxy-test: all assertions passed');
})().catch((e) => { console.error('map-image-proxy-test FAILED:', e); process.exit(1); });
