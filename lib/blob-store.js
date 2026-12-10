/* Shared Blob plumbing for the D&D sheet APIs (api/party.js, api/combat.js).
   Everything the two routes used to duplicate lives here: CORS headers,
   the credential check, the request-body reader, the JSON-blob reader and
   writer, and the error mapping. The routes themselves only own their
   key, their payload shape, and their validation/sanitising.

   Read path, read this before touching it: @vercel/blob v2's get() returns
   { statusCode, stream, headers, blob } where stream is the body of an
   undici fetch response — a web ReadableStream (getReader()), NOT a Node
   stream. Calling stream.on('data') on it throws "stream.on is not a
   function", which is exactly the bug that broke cloud reads on
   27 Nov 2026 while writes kept working. result.blob is metadata
   (url/pathname/size/etag), not a Blob object, so blob.text() is not
   available either — only call .text() when it is actually a function.

   Auth: the SDK fetches its own OIDC token (via @vercel/oidc) when
   BLOB_STORE_ID is set, or uses BLOB_READ_WRITE_TOKEN when set. Vercel
   does NOT inject a VERCEL_OIDC_TOKEN env var into the function runtime,
   so a blobConfigured check that required it always reported false even
   though writes worked. blobConfigured now means "a store id or a
   read-write token is present". No token value is ever returned or logged. */
'use strict';
const { put, get } = require('@vercel/blob');

/* CORS headers every API route sends. */
function corsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

/* Booleans only, never values: tells us which credential the runtime has.
   hasOidc is the env var only (normally false); the SDK's own OIDC token
   is obtained at call time and is not visible here. */
function blobInfo() {
  return {
    blobConfigured: Boolean(
      process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID
    ),
    diag: {
      hasStoreId: Boolean(process.env.BLOB_STORE_ID),
      hasOidc: Boolean(process.env.VERCEL_OIDC_TOKEN),
      hasRwToken: Boolean(process.env.BLOB_READ_WRITE_TOKEN),
      nodeVersion: process.version
    }
  };
}

function isBlobAuthError(msg) {
  return /token|oidc|unauthor|forbidden|blob|credential/i.test(msg);
}

/* Error mapping, shared by both routes: auth/blob problems are 503
   blob_not_configured, a client error that carries its own status is
   passed through (e.g. a body over the route's cap is 413, never a
   500), everything else is 500 server_error.
   adapterName is the active store adapter's name ('blob' |
   'postgres', from lib/store.js getStore()): blob_not_configured is
   a verdict about the BLOB adapter only, so it is returned only
   when the adapter really is Blob. A Postgres error whose message
   happens to match the blob pattern (a Neon endpoint answering
   "Invalid authentication token", a credential error) used to be
   misreported as "no store", which the client treats as permanent
   (10 Dec 2026: a cold Neon error wedged watchers into local-only
   mode for the session). On the Postgres adapter such errors are
   500 server_error — transient, and the client retries. Callers
   that do not pass an adapter (the Blob-only map-image route) keep
   the old behaviour. */
function sendError(res, e, info, adapterName) {
  const msg = String((e && e.message) || e);
  if (e && e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
    return res.status(e.statusCode).json({
      error: e.code || 'bad_request',
      detail: msg.slice(0, 300),
      blobConfigured: info.blobConfigured,
      diag: info.diag
    });
  }
  const auth = adapterName !== 'postgres' && isBlobAuthError(msg);
  return res.status(auth ? 503 : 500).json({
    error: auth ? 'blob_not_configured' : 'server_error',
    detail: msg.slice(0, 300),
    blobConfigured: info.blobConfigured,
    diag: info.diag
  });
}

/* Read a request body, rejecting when it passes maxBytes. The rejection
   carries statusCode 413 so the route answers 413 body_too_large —
   an oversized POST is a client error, never a 500. */
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let data = '';
    let tooBig = false;
    req.on('data', (c) => {
      if (tooBig) return;
      data += c;
      if (data.length > maxBytes) {
        tooBig = true;
        var err = new Error('body too large');
        err.statusCode = 413;
        err.code = 'body_too_large';
        reject(err);
      }
    });
    req.on('end', () => { if (!tooBig) resolve(data); });
    req.on('error', reject);
  });
}

/* Read a stream to a string, handling the web-ReadableStream shape the
   SDK returns, a .text() shape, and (fallback only) a legacy Node stream. */
async function streamToString(stream) {
  if (!stream) return '';
  if (typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let data = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      data += decoder.decode(chunk.value, { stream: true });
    }
    data += decoder.decode();
    return data;
  }
  if (typeof stream.text === 'function') return stream.text();
  if (typeof stream.on === 'function') {
    // Legacy Node stream shape, kept as a fallback only.
    return new Promise((resolve, reject) => {
      let data = '';
      stream.on('data', (c) => { data += c; });
      stream.on('end', () => resolve(data));
      stream.on('error', reject);
    });
  }
  throw new Error('unsupported stream type from @vercel/blob get()');
}

/* Read a stream to a Buffer, handling the same shapes as
   streamToString — the web ReadableStream the SDK returns, a
   .arrayBuffer() shape, and (fallback only) a legacy Node stream.
   Binary-safe: unlike streamToString this never decodes to text, so
   image bytes survive the round-trip. Used by the map-image proxy
   (api/map-image.js GET), which streams stored blobs back to the
   browser. */
async function streamToBuffer(stream) {
  if (!stream) return Buffer.alloc(0);
  if (typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    const chunks = [];
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      chunks.push(Buffer.from(chunk.value));
    }
    return Buffer.concat(chunks);
  }
  if (typeof stream.arrayBuffer === 'function') return Buffer.from(await stream.arrayBuffer());
  if (typeof stream.text === 'function') return Buffer.from(await stream.text());
  if (typeof stream.on === 'function') {
    // Legacy Node stream shape, kept as a fallback only.
    return new Promise((resolve, reject) => {
      const chunks = [];
      stream.on('data', (c) => { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  }
  throw new Error('unsupported stream type from @vercel/blob get()');
}

/* Read and parse a JSON blob. Returns null when the object does not
   exist yet (get() returns null on 404; a 404 throw is the same case
   on older shapes), when the status is not 200, or when the body is
   empty. Otherwise returns {doc, etag}: the parsed document and the
   blob's ETag, from the SAME get() call (GetBlobResult.blob.etag —
   no extra read is needed to obtain it). A leading `W/` (weak
   validator) is stripped — see below. The ETag is the optimistic-
   concurrency token for the conditional put in putJson: a caller
   that read etag E must pass it back as ifMatch, and the put fails
   with BlobPreconditionFailedError when the stored blob has moved
   on. etag is null when the SDK shape carries none (older fakes). */
async function readJsonBlob(key) {
  let result = null;
  try {
    // useCache: false adds ?cache=0 for private blobs, so a GET right
    // after a POST does not serve a stale cached empty response.
    result = await get(key, { access: 'private', useCache: false });
  } catch (e) {
    if (e && (e.status === 404 || /not found/i.test(String(e.message || '')))) return null;
    throw e;
  }
  if (!result) return null;
  if (result.statusCode && result.statusCode !== 200) return null;
  let text = '';
  if (typeof result.text === 'function') {
    text = await result.text();
  } else if (result.stream) {
    text = await streamToString(result.stream);
  } else if (result.body) {
    text = await streamToString(result.body);
  } else if (typeof result === 'string') {
    text = result;
  } else if (result.blob && typeof result.blob.text === 'function') {
    text = await result.blob.text();
  } else {
    return null;
  }
  if (!text) return null;
  /* The ETag comes from the get() response header — but the edge
     sometimes serves it WEAK (`W/"..."`) while the Blob API stores
     the strong form (`"..."`): diagnosed live 30 Nov 2026, the diag
     endpoint showed get() returning `W/"..."` for party.json,
     map.json and visits.json while head() and list() returned the
     strong `"..."` for the same blobs (combat.json, rolls.json and
     versions.json were strong everywhere). ifMatch compares strictly,
     so a weak ETag 412s every conditional put. Strip a leading `W/`
     here: the opaque tag is identical, and the stripped value is
     exactly what head()/list() return, so the put then matches.
     Keep the quotes — the API's stored form is quoted. */
  var etag = (result.blob && typeof result.blob.etag === 'string') ? result.blob.etag : null;
  if (etag && etag.slice(0, 2) === 'W/') etag = etag.slice(2);
  return { doc: JSON.parse(text), etag: etag };
}

/* Is this error a failed conditional write? The SDK throws
   BlobPreconditionFailedError when a put's ifMatch ETag does not
   match the stored blob ("Precondition failed: ETag mismatch.").
   Match on the class name (the SDK's error classes carry no code
   property) and on the message, so a wrapped or older-shape error
   still maps. */
function isPreconditionError(e) {
  if (!e) return false;
  if (e.name === 'BlobPreconditionFailedError') return true;
  if (e.code === 'precondition_failed') return true;
  return /precondition failed/i.test(String((e && e.message) || e));
}

/* Write a JSON payload to a Blob key.
   opts.ifMatch — conditional write: only perform the put when the
     stored blob's current ETag matches this value (the ETag from the
     readJsonBlob that produced the base document). Implies
     allowOverwrite; the explicit flag is kept alongside, as the
     review asked. Throws BlobPreconditionFailedError on mismatch.
   opts.firstWrite — create-only: allowOverwrite:false, so the put
     throws when the key already exists (a racing first write).
     NOTE on the error shape: the Blob API answers that case with
     code `already_exists`, but the installed SDK's getBlobError has
     no case for it, so it surfaces as BlobUnknownError with the
     fixed message "Unknown error, please visit
     https://vercel.com/help." — the code and the "already exists"
     message are lost. No error-shape check can identify it; callers
     that need to tell a racing first write from a real failure must
     re-read the key after the throw (see lib/ops-store.js
     commitOps). Do NOT add a message match for it here.
   No opts — the old unconditional put (allowOverwrite:true), kept
   for call sites with no ETag to condition on. */
async function putJson(key, payload, opts) {
  var o = opts || {};
  var putOpts = {
    access: 'private',
    addRandomSuffix: false,
    contentType: 'application/json'
  };
  if (o.ifMatch) {
    putOpts.allowOverwrite = true;
    putOpts.ifMatch = o.ifMatch;
  } else if (o.firstWrite) {
    putOpts.allowOverwrite = false;
  } else {
    putOpts.allowOverwrite = true;
  }
  await put(key, JSON.stringify(payload), putOpts);
}

module.exports = {
  corsHeaders, blobInfo, isBlobAuthError, sendError,
  readBody, streamToString, streamToBuffer, readJsonBlob, putJson, isPreconditionError
};
