/* API-level tests for /api/map (staging only, never production).
   Rewritten 30 Nov 2026 to the ops protocol (SYNC_PROTOCOL.md §2):
   whole-document POSTs now fail closed with 409 stale_client, so
   every check goes through { baseRev, ops: [...] } instead. These
   are the server-side halves of the 28 Nov 2026 map bug fixes:
   - oversized POSTs must answer 413, never 500 (fix #7);
   - movedBy must survive a round-trip (fix #9);
   - a token's whole footprint must be clamped onto the map's real
     bounds (fix #5);
   - deletedTokens must survive a round-trip (fix #4);
   - ruler must never be published, and a whole-document POST must
     fail closed as stale_client.
   The reserved-slot sanitisation (templates / pings / fog, fix #8)
   and unknown-field dropping can no longer be exercised through the
   API — no op writes those slots — so they moved to the mocked unit
   test tests/map-sanitize-test.js, which seeds a dirty stored doc
   and asserts the GET sanitises it.
   The test adds one token to the live staging map, verifies it, then
   removes it and clears the tombstone, so staging is left as it was
   (the serverRev moves — one bump per accepted write batch — but the
   tokens, name, grid and image are restored exactly).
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

async function postRaw(path, body, contentType) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': contentType || 'application/json' },
    body: body,
  });
  let json = null;
  try { json = await res.json(); } catch (e) { /* non-JSON error body */ }
  return { status: res.status, json: json };
}
async function postJson(path, body) {
  return postRaw(path, JSON.stringify(body));
}
async function getJson(path) {
  const res = await fetch(BASE + path);
  let json = null;
  try { json = await res.json(); } catch (e) { /* non-JSON */ }
  return { status: res.status, json: json };
}
function tokenKey(t) { return (t.id || '') + '@' + t.x + ',' + t.y + ':' + (t.name || ''); }

(async function main() {
  // 0. Read the current staging map first, so it can be restored.
  const before = await getJson('/api/map');
  check('GET /api/map is 200', before.status === 200, 'got ' + before.status);
  const original = before.json || null;
  if (!original) { console.log('\nNO ORIGINAL MAP TO RESTORE — aborting'); process.exit(1); }
  let rev = original.serverRev || 0;

  // Defensive pre-clean: a previous interrupted run may have left
  // the test token behind. Remove it (and its tombstone) first.
  if ((original.tokens || []).some(function (t) { return t.id === 'tok-api-1'; })) {
    const clean1 = await postJson('/api/map', { baseRev: rev, ops: [{ op: 'deleteToken', tokenId: 'tok-api-1' }] });
    if (clean1.status === 200) rev = clean1.json.serverRev;
    const clean2 = await postJson('/api/map', { baseRev: rev, ops: [{ op: 'clearDeletedTokens' }] });
    if (clean2.status === 200) rev = clean2.json.serverRev;
    console.log('pre-cleaned a leftover test token, rev now ' + rev);
  }

  // 1. Invalid JSON is 400, never 500.
  const badJson = await postRaw('/api/map', '{not json');
  check('invalid JSON rejected as 400 invalid_json', badJson.status === 400 && badJson.json && badJson.json.error === 'invalid_json',
    'got ' + badJson.status + ' ' + JSON.stringify(badJson.json));

  // 2. Oversized POST (>256 KB) is 413 body_too_large, never 500.
  const big = await postJson('/api/map', {
    baseRev: rev, ops: [{ op: 'setName', name: 'x'.repeat(300 * 1024) }],
  });
  check('oversized POST rejected as 413 body_too_large', big.status === 413 && big.json && big.json.error === 'body_too_large',
    'got ' + big.status + ' ' + JSON.stringify(big.json));

  // 3. A whole-document POST fails closed with 409 stale_client.
  const wholeDoc = await postJson('/api/map', {
    version: 1, rev: 42, name: 'API test map',
    map: { image: null, grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true } },
    tokens: [], ruler: null,
  });
  check('whole-document POST rejected as 409 stale_client',
    wholeDoc.status === 409 && wholeDoc.json && wholeDoc.json.error === 'stale_client',
    'got ' + wholeDoc.status + ' ' + JSON.stringify(wholeDoc.json));

  // 4. addToken via ops: an out-of-bounds size-4 token is clamped to
  // the map's real bounds, and movedBy survives the round-trip.
  // Bounds from the live image/grid (currently 1200x900 at 40px, so
  // a size-4 token at (100,100) clamps to (26,18)).
  const img = (original.map && original.map.image) || {};
  const grid = (original.map && original.map.grid) || {};
  const sizePx = Math.max(5, Math.min(400, +grid.sizePx || 40));
  const cols = img.width ? Math.max(1, Math.floor(img.width / sizePx)) : 201;
  const rows = img.height ? Math.max(1, Math.floor(img.height / sizePx)) : 201;
  const expX = Math.max(0, Math.min(cols - 4, 100));
  const expY = Math.max(0, Math.min(rows - 4, 100));
  const add = await postJson('/api/map', {
    baseRev: rev,
    ops: [{ op: 'addToken', token: {
      id: 'tok-api-1', kind: 'character', charId: 'char-api-1', foeId: null,
      name: 'Api Fighter', x: 100, y: 100, size: 4, color: '#2e7d32', initials: 'AF',
      ownerVisitorId: 'v-api-test',
      movedBy: { visitorId: 'v-api-test', at: '2026-11-28T20:00:00.000Z' },
      hp: { current: 44, max: 44, temp: 0 }, ac: 16, conditions: [], visible: true
    } }],
  });
  check('addToken via ops is 200 ok', add.status === 200 && add.json && add.json.ok === true,
    'got ' + add.status + ' ' + JSON.stringify(add.json));
  if (add.status === 200) rev = add.json.serverRev;
  check('addToken applied list holds the op',
    add.json && Array.isArray(add.json.applied) && add.json.applied.indexOf('addToken') !== -1,
    'got ' + JSON.stringify(add.json && add.json.applied));

  const after = await getJson('/api/map');
  check('GET after addToken is 200', after.status === 200, 'got ' + after.status);
  const m = after.json || {};
  const tok = (m.tokens || []).find(function (t) { return t.id === 'tok-api-1'; }) || {};
  check('size-4 token at (100,100) clamped to the map bounds (' + expX + ',' + expY + ')',
    tok.x === expX && tok.y === expY, 'got ' + tok.x + ',' + tok.y);
  check('movedBy survives the round-trip',
    tok.movedBy && tok.movedBy.visitorId === 'v-api-test' && tok.movedBy.at === '2026-11-28T20:00:00.000Z',
    'got ' + JSON.stringify(tok.movedBy));
  check('ruler is never published (null in shared state)', m.ruler === null, 'got ' + JSON.stringify(m.ruler));

  // 5. deleteToken via ops: the token goes, its charId is tombstoned.
  const del = await postJson('/api/map', {
    baseRev: rev, ops: [{ op: 'deleteToken', tokenId: 'tok-api-1' }],
  });
  check('deleteToken via ops is 200 ok', del.status === 200 && del.json && del.json.ok === true,
    'got ' + del.status + ' ' + JSON.stringify(del.json));
  if (del.status === 200) rev = del.json.serverRev;
  const afterDel = await getJson('/api/map');
  const m2 = afterDel.json || {};
  check('token is gone after deleteToken',
    !(m2.tokens || []).some(function (t) { return t.id === 'tok-api-1'; }),
    'got ' + JSON.stringify((m2.tokens || []).map(function (t) { return t.id; })));
  check('deletedTokens holds the token\'s charId',
    Array.isArray(m2.deletedTokens) && m2.deletedTokens.indexOf('char-api-1') !== -1,
    'got ' + JSON.stringify(m2.deletedTokens));

  // 6. Restore: clear the tombstone, then verify the map is exactly
  // as it was found (tokens, deletedTokens, name, grid, image). The
  // serverRev has moved — one bump per accepted write batch — so the
  // restore asserts content, not the rev.
  const clear = await postJson('/api/map', {
    baseRev: rev, ops: [{ op: 'clearDeletedTokens' }],
  });
  check('clearDeletedTokens via ops is 200 ok', clear.status === 200 && clear.json && clear.json.ok === true,
    'got ' + clear.status + ' ' + JSON.stringify(clear.json));
  const verify = await getJson('/api/map');
  const mv = verify.json || {};
  const origKeys = (original.tokens || []).map(tokenKey).sort().join('|');
  const nowKeys = (mv.tokens || []).map(tokenKey).sort().join('|');
  check('staging map restored: same tokens in the same squares',
    verify.status === 200 && origKeys === nowKeys,
    'got ' + nowKeys + ', expected ' + origKeys);
  check('staging map restored: deletedTokens back to the original',
    JSON.stringify(mv.deletedTokens || []) === JSON.stringify(original.deletedTokens || []),
    'got ' + JSON.stringify(mv.deletedTokens));
  check('staging map restored: name, grid and image unchanged',
    mv.name === original.name &&
    JSON.stringify(mv.map && mv.map.grid) === JSON.stringify(original.map && original.map.grid) &&
    JSON.stringify(mv.map && mv.map.image) === JSON.stringify(original.map && original.map.image),
    'got name ' + JSON.stringify(mv.name) + ' grid ' + JSON.stringify(mv.map && mv.map.grid));

  console.log(failures.length ? ('\n' + failures.length + ' FAILURES') : '\nALL MAP API CHECKS PASSED');
  process.exit(failures.length ? 1 : 0);
})().catch(function (e) { console.error('API TEST ERROR', e); process.exit(1); });
