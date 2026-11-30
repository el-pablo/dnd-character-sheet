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
   500), everything else is 500 server_error. */
function sendError(res, e, info) {
  const msg = String((e && e.message) || e);
  if (e && e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
    return res.status(e.statusCode).json({
      error: e.code || 'bad_request',
      detail: msg.slice(0, 300),
      blobConfigured: info.blobConfigured,
      diag: info.diag
    });
  }
  const auth = isBlobAuthError(msg);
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

/* Read and parse a JSON blob. Returns null when the object does not exist
   yet (get() returns null on 404; a 404 throw is the same case on older
   shapes), when the status is not 200, or when the body is empty. */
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
  return JSON.parse(text);
}

/* Write a JSON payload to a Blob key, overwriting any previous copy. */
async function putJson(key, payload) {
  await put(key, JSON.stringify(payload), {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: 'application/json'
  });
}

module.exports = {
  corsHeaders, blobInfo, isBlobAuthError, sendError,
  readBody, streamToString, readJsonBlob, putJson
};
