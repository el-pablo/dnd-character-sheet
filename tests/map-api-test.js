/* API-level tests for /api/map (staging only, never production).
   These are the server-side halves of the 28 Nov 2026 map bug fixes:
   - oversized POSTs must answer 413, never 500 (fix #7);
   - the reserved templates / pings / fog slots must be strictly
     validated, never store arbitrary JSON (fix #8);
   - movedBy must survive a round-trip (fix #9);
   - a token's whole footprint must be clamped onto the map's real
     bounds (fix #5);
   - deletedTokens must survive a round-trip (fix #4);
   - ruler must never be published, and unknown fields must be
     dropped.
   The test POSTs one valid map state to live staging (approved by
   Paul 28 Nov 2026 for this re-test), verifies it by GET, then
   restores the map exactly as it found it, so staging is left as it
   was. Target is staging only:
   https://dnd-character-sheet-staging-paulgthomas01-6586.vercel.app/
   Exits non-zero on any failure. */
'use strict';

const BASE = 'https://dnd-character-sheet-staging-paulgthomas01-6586.vercel.app';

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

(async function main() {
  // 0. Read the current staging map first, so it can be restored.
  const before = await getJson('/api/map');
  check('GET /api/map is 200', before.status === 200, 'got ' + before.status);
  const original = before.json || null;

  // 1. Invalid JSON is 400, never 500.
  const badJson = await postRaw('/api/map', '{not json');
  check('invalid JSON rejected as 400 invalid_json', badJson.status === 400 && badJson.json && badJson.json.error === 'invalid_json',
    'got ' + badJson.status + ' ' + JSON.stringify(badJson.json));

  // 2. Oversized POST (>256 KB) is 413 body_too_large, never 500.
  const big = await postJson('/api/map', {
    version: 1, rev: 1, name: 'x'.repeat(300 * 1024),
    map: { image: null, grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true } },
    tokens: [], ruler: null,
  });
  check('oversized POST rejected as 413 body_too_large', big.status === 413 && big.json && big.json.error === 'body_too_large',
    'got ' + big.status + ' ' + JSON.stringify(big.json));

  // 3. A map with garbage in the reserved slots, an out-of-bounds
  // token, a movedBy, deletedTokens and a ruler: accepted, then the
  // GET must show every sanitisation applied.
  const testMap = {
    version: 1, rev: 42, name: 'API test map',
    map: {
      image: { url: 'https://example.com/maps/tavern.jpg', blobKey: null, width: 1200, height: 900, bytes: 0, format: 'jpg' },
      grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true }
    },
    tokens: [{
      id: 'tok-api-1', kind: 'character', charId: 'char-api-1', foeId: null,
      name: 'Api Fighter', x: 100, y: 100, size: 4, color: '#2e7d32', initials: 'AF',
      ownerVisitorId: 'v-api-test',
      movedBy: { visitorId: 'v-api-test', at: '2026-11-28T20:00:00.000Z' },
      hp: { current: 44, max: 44, temp: 0 }, ac: 16, conditions: [], visible: true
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
      { id: 't1', kind: 'circle', origin: { x: 5, y: 5 }, size: 10, rotation: 0, color: '#f00', by: 'v-api-test' },
      { id: 'bad-kind', kind: 'triangle', origin: { x: 1, y: 1 }, size: 5 },
      { id: 'bad-origin', kind: 'circle', origin: { x: 'nope', y: 1 }, size: 5 },
      { id: 'bad-size', kind: 'circle', origin: { x: 1, y: 1 }, size: 999 },
      { kind: 'circle', origin: { x: 1, y: 1 }, size: 5 },
      'not-an-object'
    ],
    pings: [
      { id: 'p1', x: 3, y: 4, by: 'v-api-test', at: '2026-11-28T20:00:00.000Z', expiresAt: '2026-11-28T20:01:00.000Z' },
      { id: 'bad-ping', x: 'nope', y: 1 },
      { x: 1, y: 1 }
    ],
    evil: 'must-be-dropped'
  };
  const put = await postJson('/api/map', testMap);
  check('valid test map POST is 200 ok', put.status === 200 && put.json && put.json.ok === true,
    'got ' + put.status + ' ' + JSON.stringify(put.json));

  const after = await getJson('/api/map');
  check('GET after POST is 200', after.status === 200, 'got ' + after.status);
  const m = after.json || {};
  const tok = (m.tokens || [])[0] || {};
  check('size-4 token at (100,100) clamped to the map bounds (26,18)',
    tok.x === 26 && tok.y === 18, 'got ' + tok.x + ',' + tok.y);
  check('movedBy survives the round-trip',
    tok.movedBy && tok.movedBy.visitorId === 'v-api-test' && tok.movedBy.at === '2026-11-28T20:00:00.000Z',
    'got ' + JSON.stringify(tok.movedBy));
  check('deletedTokens survives the round-trip',
    Array.isArray(m.deletedTokens) && m.deletedTokens.length === 1 && m.deletedTokens[0] === 'char-deleted-1',
    'got ' + JSON.stringify(m.deletedTokens));
  check('ruler is never published (null in shared state)', m.ruler === null, 'got ' + JSON.stringify(m.ruler));
  check('unknown top-level fields are dropped', !('evil' in m), 'evil field survived');
  check('templates: only the well-formed circle survives',
    Array.isArray(m.templates) && m.templates.length === 1 && m.templates[0].id === 't1' && m.templates[0].kind === 'circle',
    'got ' + JSON.stringify(m.templates));
  check('pings: only the well-formed ping survives',
    Array.isArray(m.pings) && m.pings.length === 1 && m.pings[0].id === 'p1' && m.pings[0].x === 3 && m.pings[0].y === 4,
    'got ' + JSON.stringify(m.pings));
  check('fog.revealed: only the well-formed rect survives',
    m.fog && Array.isArray(m.fog.revealed) && m.fog.revealed.length === 1 && m.fog.revealed[0].id === 'f1' && m.fog.revealed[0].shape === 'rect',
    'got ' + JSON.stringify(m.fog && m.fog.revealed));

  // 4. Restore the map exactly as it was found.
  if (original) {
    const restore = await postJson('/api/map', {
      version: original.version || 1, rev: original.rev || 0, name: original.name || '',
      map: original.map || { image: null, grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true } },
      tokens: original.tokens || [], deletedTokens: original.deletedTokens || [], ruler: null,
      dm: original.dm || { visitorId: null, claimedAt: null },
      fog: original.fog || { enabled: false, revealed: [] },
      combat: original.combat || { linked: false, encounterId: null, turnTokenId: null, showHpBars: false },
      templates: original.templates || [], pings: original.pings || []
    });
    check('staging map restored to its pre-test state', restore.status === 200 && restore.json && restore.json.ok === true,
      'got ' + restore.status + ' ' + JSON.stringify(restore.json));
    const verify = await getJson('/api/map');
    check('restored map reads back with the original rev',
      verify.status === 200 && verify.json && verify.json.rev === (original.rev || 0),
      'got rev ' + (verify.json && verify.json.rev) + ', expected ' + (original.rev || 0));
  }

  console.log(failures.length ? ('\n' + failures.length + ' FAILURES') : '\nALL MAP API CHECKS PASSED');
  process.exit(failures.length ? 1 : 0);
})().catch(function (e) { console.error('API TEST ERROR', e); process.exit(1); });
