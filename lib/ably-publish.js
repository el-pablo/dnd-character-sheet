/* Server-side Ably hint publish for the D&D sheet (PR 3 of the
   database move: PLAN.md §2.4, §3 PR 3).
   After an accepted write, commitOps calls publishHint(store,
   serverRev, writeId): a hint-only event on the store's channel
   (event name 'updated', payload {store, serverRev, writeId} — no
   document, no ops, no character data). Browsers re-fetch through
   the existing API routes; the hint only tells them something
   moved. A publish failure never fails the write: every error is
   caught and logged, and the caller carries on — the 60 s poll
   safety net (and the fast poll when the socket is down) covers a
   dead Ably.
   Publish decision, recorded in PR 3 per the plan
   (recommendation: waitUntil, timeout race as fallback):
   publishHint hands the publish to Vercel's waitUntil (from
   @vercel/functions) when the package is available, so the write
   response is not delayed when Ably is slow; when the package is
   not available it awaits the publish raced against a ~1 s
   timeout instead. Fire-and-forget without awaiting is not
   allowed: Vercel freezes the function after it responds and the
   publish may never happen — waitUntil is the sanctioned way to
   keep the function alive for it, and the timeout race is the
   awaited fallback.
   No key configured (ABLY_API_KEY unset) -> no-op, returns false.
   No secret is ever logged. */
'use strict';

var ABLY_REST_HOST = 'https://rest.ably.io';
var PUBLISH_TIMEOUT_MS = 1000;

var waitUntilFn = null;
try { waitUntilFn = require('@vercel/functions').waitUntil; } catch (e) { waitUntilFn = null; }

function ablyKey() {
  var k = (typeof process !== 'undefined' && process.env) ? process.env.ABLY_API_KEY : null;
  return (typeof k === 'string' && k) ? k : null;
}

function basicAuth(key) {
  return 'Basic ' + Buffer.from(key + ':', 'utf8').toString('base64');
}

/* One publish attempt, raced against the timeout: a stalled Ably
   must not hold the write response (or the function) open. The
   losing timer is cleared on settle, like fetchTimeout in
   js/cloud.js — a race that never clears its timer keeps the
   process alive after the work is done. Resolves true only on an
   Ably 2xx; anything else (non-2xx, network error, timeout) is
   false, never a throw. */
function publishOnce(key, store, serverRev, writeId) {
  var channel = 'store:' + store;
  var url = ABLY_REST_HOST + '/channels/' + encodeURIComponent(channel) + '/messages';
  var body = JSON.stringify({ name: 'updated', data: { store: store, serverRev: serverRev, writeId: writeId } });
  var timer = null;
  var raced = Promise.race([
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': basicAuth(key) },
      body: body
    }).then(function (r) { return !!(r && r.ok); }, function () { return false; }),
    new Promise(function (resolve) {
      timer = setTimeout(function () { resolve(false); }, PUBLISH_TIMEOUT_MS);
    })
  ]);
  return raced.then(function (ok) { if (timer) clearTimeout(timer); return !!ok; },
    function () { if (timer) clearTimeout(timer); return false; });
}

/* Publish the hint for one accepted write. Returns a promise that
   resolves true when the hint was handed off (waitUntil) or
   delivered (timeout race), false when there is no key, no fetch,
   or the publish failed. Never throws. */
async function publishHint(store, serverRev, writeId) {
  var key = ablyKey();
  if (!key) return false;
  if (typeof fetch !== 'function') return false;
  try {
    var p = publishOnce(key, store, serverRev, writeId).then(function (ok) {
      if (!ok) {
        try { console.error('[ably] hint publish failed for ' + store); } catch (e) {}
      }
      return ok;
    }, function () { return false; });
    if (waitUntilFn) {
      try { waitUntilFn(p); } catch (e) { return await p; }
      return true;
    }
    return await p;
  } catch (e) {
    try { console.error('[ably] hint publish error for ' + store + ': ' + String((e && e.message) || e).slice(0, 120)); } catch (e2) {}
    return false;
  }
}

module.exports = { publishHint: publishHint, _publishOnce: publishOnce, _ablyKey: ablyKey };
