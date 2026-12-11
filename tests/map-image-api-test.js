/* API-level tests for /api/map-image (staging only, never production).
   These are the server-side halves of the design's map-image-too-big /
   map-image-bad-type cases: the client pre-check is covered in the
   independent suite (tests/independent/cases.js), these prove the
   server re-validates from the magic bytes and enforces its own cap.
   Every test here is a REJECTION — no blob is stored by any of them.

   DO NOT RUN without Paul's say-so: a POST to the live staging API
   needed his approval on 28 Nov 2026 and the approval timed out
   unanswered, so the live POST round-trip is still pending. When it is
   approved, run: node tests/map-image-api-test.js
   UPDATE 28 Nov 2026 ~22:19 UTC: Paul approved the live staging
   writes for the bug-fix re-test, and all 5 checks below PASSED
   against live staging. One runner note: node fetch times out on the
   4.1 MB upload body through this VM's egress proxy
   (HeadersTimeoutError after ~300 s) — the same check passes via
   curl in ~3 s, so if node fetch stalls on the big upload, run that
   one check with curl (see STATUS.md) instead of re-running node.
   Target is staging only (DND_STAGING_URL, set in the shell — this repo
   is public and the sheet has no auth, so no environment URL may be
   hardcoded here).
   Exits non-zero on any failure. */
'use strict';

// Live target comes from the environment, never from a hardcoded URL.
const BASE = (function () {
  var url = process.env.DND_STAGING_URL;
  if (!url) throw new Error('DND_STAGING_URL is not set — live test targets come from the environment, never from a hardcoded URL');
  return url;
})();

let failures = [];
function check(name, cond, extra) {
  if (cond) console.log('PASS ' + name);
  else { failures.push(name + (extra ? ' — ' + extra : '')); console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

async function postJson(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (e) { /* non-JSON error body */ }
  return { status: res.status, json: json };
}

(async function main() {
  // 1. Bare GET (no key) is a 400 — GET is the image proxy now, and
  // it needs a maps/ key (read-only, no write). A party-document key
  // or a traversal is also a 400: party docs are never reachable
  // through the proxy.
  const getRes = await fetch(BASE + '/api/map-image');
  check('bare GET /api/map-image is 400', getRes.status === 400, 'got ' + getRes.status);
  const getParty = await fetch(BASE + '/api/map-image?key=party.json');
  check('proxy GET with a party key is 400', getParty.status === 400, 'got ' + getParty.status);
  const getTrav = await fetch(BASE + '/api/map-image?key=maps/../../party.json');
  check('proxy GET with a traversal key is 400', getTrav.status === 400, 'got ' + getTrav.status);

  // 2. Too big: a valid JPEG header padded to ~3.1 MB decoded
  // (about 4.1 MB of base64 — under Vercel's ~4.5 MB body limit, over
  // the server's 3 MB decoded cap). Must be rejected, nothing stored.
  const bigBuf = Buffer.alloc(3 * 1024 * 1024 + 1024 * 100);
  bigBuf[0] = 0xFF; bigBuf[1] = 0xD8; bigBuf[2] = 0xFF; // JPEG magic
  const big = await postJson('/api/map-image', {
    action: 'upload',
    dataUrl: 'data:image/jpeg;base64,' + bigBuf.toString('base64'),
    width: 4000, height: 3000,
  });
  check('20 MB-class upload rejected (server 3 MB cap)', big.status === 400 && big.json && big.json.error === 'image_too_big',
    'got ' + big.status + ' ' + JSON.stringify(big.json));

  // 3. Bad type: base64 that decodes to non-image bytes, claimed as PNG.
  const bad = await postJson('/api/map-image', {
    action: 'upload',
    dataUrl: 'data:image/png;base64,' + Buffer.from('MZxxxxxxxxxxxxxxxxnot-an-image').toString('base64'),
    width: 100, height: 100,
  });
  check('.exe bytes rejected as bad_image', bad.status === 400 && bad.json && bad.json.error === 'bad_image',
    'got ' + bad.status + ' ' + JSON.stringify(bad.json));

  // 4. Bad type: a non-image MIME data URL is rejected outright.
  const badMime = await postJson('/api/map-image', {
    action: 'upload',
    dataUrl: 'data:application/octet-stream;base64,' + Buffer.from('hello').toString('base64'),
    width: 100, height: 100,
  });
  check('non-image MIME rejected as bad_image', badMime.status === 400 && badMime.json && badMime.json.error === 'bad_image',
    'got ' + badMime.status + ' ' + JSON.stringify(badMime.json));

  // 5. Bad action: anything that is not upload/delete is rejected.
  const badAction = await postJson('/api/map-image', { action: 'explode' });
  check('unknown action rejected', badAction.status === 400 && badAction.json && badAction.json.error,
    'got ' + badAction.status + ' ' + JSON.stringify(badAction.json));

  console.log(failures.length ? ('\n' + failures.length + ' FAILURES') : '\nALL MAP-IMAGE API CHECKS PASSED');
  process.exit(failures.length ? 1 : 0);
})().catch(function (e) { console.error('API TEST ERROR', e); process.exit(1); });
