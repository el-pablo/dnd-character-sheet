/* Unit test for api/party.js — the field-level party sync ops and the
   ifMatch CAS write (SYNC_PROTOCOL.md §2, §5).
   Mocks @vercel/blob via require.cache so the real handler runs against
   the exact @vercel/blob v2 return shape (get() returns a web
   ReadableStream; see tests/blob-read-test.js). Covers:
     adjustHp — temp absorbs first, current floors at 0, healing caps
       at max and clears death saves, the 0 HP drop log entry is
       produced server-side when current goes above 0 to 0;
     appendRoll — one entry appended to the character's own dice log,
       deduped by uid, capped at 60;
     updateCharacter — top-level fields only, whitelisted, last-write-
       wins per field (a second writer's value stands); diceLog is NOT
       whitelisted and an unknown field is a 400;
     clearDiceLog — the Clear log path;
     upsertCharacter — still the path for genuinely new characters
       (Foundry import);
     CAS — two writers against the same baseRev: the writer whose put
       carries the stale ETag gets BlobPreconditionFailedError from the
       store and answers 409, and only the winner's op lands (the
       conditional put, not a re-read check, decides the race).
     Racing first writes — two writers POST baseRev 0 against an empty
       store: the first create-only put wins, the second 409s as a
       conflict (the SDK surfaces the already-exists failure as
       BlobUnknownError, so the server re-reads to tell the race from
       a real failure).
   Run: node tests/party-api-test.js
   Exits non-zero on any failure. */
'use strict';
const assert = require('node:assert');
const path = require('node:path');

// In-memory fake Blob store, keyed by pathname: { body, etag }.
// Models the @vercel/blob v2 conditional-write semantics the server
// now relies on (SYNC_PROTOCOL.md §5): every stored blob carries an
// ETag, fresh per put; a put with a stale ifMatch throws
// BlobPreconditionFailedError; a put with allowOverwrite:false on an
// existing key throws BlobUnknownError — the real SDK's lossy mapping
// of the API's `already_exists` code (getBlobError has no case for
// it, so the code and the "already exists" message are discarded).
const store = new Map();
let etagCounter = 0;
function nextEtag() { etagCounter++; return 'etag-' + etagCounter; }
function preconditionError() {
  var e = new Error('Vercel Blob: Precondition failed: ETag mismatch.');
  e.name = 'BlobPreconditionFailedError';
  return e;
}
function alreadyExistsError() {
  var e = new Error('Vercel Blob: Unknown error, please visit https://vercel.com/help.');
  e.name = 'BlobUnknownError';
  return e;
}
let holdNextPut = null; // { tripped: false } — holds the next party.json PUT
let putHeldReached = false;
// 'precondition' | 'already-exists' — the next party.json PUT lands in
// the store, then throws as if its response was lost (the SDK retried
// and the retry failed). Pins the lost-response rule in commitOps:
// the re-read must show the write is ours (writeId match) and answer
// ok, not 409.
let landThenFailNextPut = null;
let landHook = null; // fn(landedBody) -> replacement body | null; runs inside landThenFail after landing, before the throw — models another writer landing between our put and our re-read.

function webStreamOf(text) {
  return new Response(text).body;
}

const blobPath = require.resolve('@vercel/blob');
const fakeBlob = {
  put: async (key, body, options) => {
    /* The hold parks BEFORE the conditional checks: the store
       evaluates ifMatch / allowOverwrite when the put executes, not
       when it was issued — a writer parked across another writer's
       landing put must fail its precondition on release. */
    if (key === 'party.json' && holdNextPut && !holdNextPut.tripped) {
      holdNextPut.tripped = true;
      putHeldReached = true;
      await new Promise(function (res) { holdNextPut.release = res; });
    }
    var opts = options || {};
    if (key === 'party.json' && landThenFailNextPut) {
      var kind = landThenFailNextPut; landThenFailNextPut = null;
      var landedEtag = nextEtag();
      store.set(key, { body: typeof body === 'string' ? body : String(body), etag: landedEtag });
      if (landHook) {
        var hook = landHook; landHook = null;
        var replacement = hook(typeof body === 'string' ? body : String(body));
        if (replacement) store.set(key, { body: replacement, etag: nextEtag() });
      }
      if (kind === 'precondition') throw preconditionError();
      throw alreadyExistsError();
    }
    if (opts.ifMatch !== undefined) {
      var cur = store.get(key);
      if (!cur || cur.etag !== opts.ifMatch) throw preconditionError();
    } else if (opts.allowOverwrite === false) {
      if (store.has(key)) throw alreadyExistsError();
    }
    var etag = nextEtag();
    store.set(key, { body: typeof body === 'string' ? body : String(body), etag: etag });
    return { url: 'https://example.blob/' + key, pathname: key, etag: etag };
  },
  get: async (key, options) => {
    assert.strictEqual(options && options.access, 'private', 'get must use private access');
    assert.strictEqual(options && options.useCache, false, 'get must bypass the cache');
    if (!store.has(key)) return null;
    var rec = store.get(key);
    return {
      statusCode: 200,
      stream: webStreamOf(rec.body),
      headers: new Headers({ 'content-type': 'application/json' }),
      /* The live edge serves get() etags WEAK (W/...) for some blobs
      (party/map/visits, diagnosed 30 Nov 2026) while the API stores
      the strong form — so get returns the weak form here and the
      put below compares strictly, pinning readJsonBlob's W/ strip. */
      blob: { url: 'https://example.blob/' + key, pathname: key, size: rec.body.length, contentType: 'application/json', etag: 'W/' + rec.etag }
    };
  }
};
require.cache[blobPath] = {
  id: blobPath, filename: blobPath, loaded: true, exports: fakeBlob
};

const handler = require(path.join(__dirname, '..', 'api', 'party.js'));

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
async function post(baseRev, ops) {
  return call('POST', JSON.stringify({ baseRev: baseRev, ops: ops }));
}
async function postWithId(baseRev, ops, writeId) {
  var body = { baseRev: baseRev, ops: ops };
  if (writeId !== undefined) body.writeId = writeId;
  return call('POST', JSON.stringify(body));
}
async function getParty() {
  var r = await call('GET');
  assert.strictEqual(r.status, 200, 'GET /api/party must be 200');
  return r.json;
}
function charByName(doc, name) {
  return (doc.characters || []).find(function (c) { return c.name === name; });
}
function sleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }

const FIGHTER = {
  id: 'ch-fighter', name: 'Test Fighter', level: 5, race: 'Human', className: 'Fighter',
  hp: { current: 44, max: 44, temp: 0 }, ac: 16,
  deathSaves: { succ: 0, fail: 0 }, conditions: [], inspiration: false,
  spellSlots: { 1: { max: 0, used: 0 }, 3: { max: 2, used: 1 } },
  hitDice: { die: 10, total: 5, used: 0 }, diceLog: []
};
const WARLOCK = {
  id: 'ch-warlock', name: 'Test Warlock', level: 5, race: 'Tiefling', className: 'Warlock',
  hp: { current: 32, max: 38, temp: 5 }, ac: 12,
  deathSaves: { succ: 0, fail: 0 }, conditions: [], inspiration: false,
  spellSlots: { 3: { max: 2, used: 1 } },
  hitDice: { die: 8, total: 5, used: 1 }, diceLog: []
};

async function main() {
  // Seed: two characters via upsert (the Foundry-import path).
  var r = await post(0, [{ op: 'upsertCharacter', character: FIGHTER }, { op: 'upsertCharacter', character: WARLOCK }]);
  assert.strictEqual(r.status, 200, 'seed upserts must be 200, got ' + r.status + ' ' + JSON.stringify(r.json));
  assert.strictEqual(r.json.serverRev, 1, 'seed write bumps rev to 1');
  var doc = await getParty();
  assert.strictEqual(doc.characters.length, 2, 'seed holds two characters');

  // adjustHp: damage with temp absorption (Warlock 32/38 temp 5, -7).
  r = await post(1, [{ op: 'adjustHp', id: 'ch-warlock', delta: -7 }]);
  assert.strictEqual(r.status, 200, 'adjustHp must be 200');
  assert.deepStrictEqual(r.json.applied, ['adjustHp']);
  doc = await getParty();
  var wl = charByName(doc, 'Test Warlock');
  assert.strictEqual(wl.hp.temp, 0, 'temp absorbs the first 5 of the 7 damage');
  assert.strictEqual(wl.hp.current, 30, 'current takes the remaining 2 (32 - 2)');
  assert.strictEqual(wl.hp.max, 38, 'max untouched');

  // adjustHp: healing caps at max and clears death saves.
  // Put the Warlock at 0 HP with a failed death save first (via a set).
  r = await post(2, [{ op: 'updateCharacter', id: 'ch-warlock', fields: { hp: { current: 0, max: 38, temp: 0 }, deathSaves: { succ: 0, fail: 1 } } }]);
  assert.strictEqual(r.status, 200, 'hp/death-save set must be 200');
  r = await post(3, [{ op: 'adjustHp', id: 'ch-warlock', delta: 99 }]);
  assert.strictEqual(r.status, 200, 'heal must be 200');
  doc = await getParty();
  wl = charByName(doc, 'Test Warlock');
  assert.strictEqual(wl.hp.current, 38, 'healing caps at max (0 + 99 -> 38)');
  assert.deepStrictEqual(wl.deathSaves, { succ: 0, fail: 0 }, 'healing above 0 clears death saves');

  // adjustHp: lethal damage produces the 0 HP drop entry SERVER-side.
  r = await post(4, [{ op: 'adjustHp', id: 'ch-fighter', delta: -44 }]);
  assert.strictEqual(r.status, 200, 'lethal adjustHp must be 200');
  doc = await getParty();
  var ft = charByName(doc, 'Test Fighter');
  assert.strictEqual(ft.hp.current, 0, 'lethal damage floors at 0');
  assert.strictEqual((ft.diceLog || []).length, 1, 'one log entry was produced');
  assert.strictEqual(ft.diceLog[0].label, 'Test Fighter drops to 0 HP', 'drop entry label');
  assert.strictEqual(ft.diceLog[0].total, 0, 'drop entry total');
  assert.ok(ft.diceLog[0].uid, 'drop entry has a uid');

  // adjustHp: damage at 0 HP adds no second drop entry.
  r = await post(5, [{ op: 'adjustHp', id: 'ch-fighter', delta: -5 }]);
  assert.strictEqual(r.status, 200, 'damage at 0 must be 200');
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.strictEqual(ft.hp.current, 0, 'still 0');
  assert.strictEqual((ft.diceLog || []).length, 1, 'no second drop entry when already at 0');

  // adjustHp: unknown character is rejected, nothing applied.
  r = await post(6, [{ op: 'adjustHp', id: 'ch-nope', delta: -7 }]);
  assert.strictEqual(r.status, 200, 'rejected op still answers 200');
  assert.strictEqual((r.json.rejected || []).length, 1, 'one rejection');
  assert.strictEqual(r.json.rejected[0].reason, 'not-found', 'rejection reason is not-found');
  assert.strictEqual(r.json.serverRev, 6, 'no rev bump when nothing applied');

  // appendRoll: one entry, then the same uid again is a duplicate.
  var entry = { uid: 'u-unit-1', t: '08:41', label: 'Strength check', total: 18, detail: 'd20 15 + 3', kind: '' };
  r = await post(6, [{ op: 'appendRoll', id: 'ch-fighter', entry: entry }]);
  assert.strictEqual(r.status, 200, 'appendRoll must be 200');
  assert.deepStrictEqual(r.json.applied, ['appendRoll']);
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.strictEqual((ft.diceLog || []).length, 2, 'drop entry + the roll');
  assert.strictEqual(ft.diceLog[0].label, 'Strength check', 'newest entry is first');
  assert.strictEqual(ft.diceLog[0].uid, 'u-unit-1', 'uid kept');
  r = await post(7, [{ op: 'appendRoll', id: 'ch-fighter', entry: entry }]);
  assert.strictEqual((r.json.rejected || []).length, 1, 'duplicate uid rejected');
  assert.strictEqual(r.json.rejected[0].reason, 'duplicate', 'rejection reason is duplicate');
  assert.strictEqual(r.json.serverRev, 7, 'no rev bump for a duplicate');
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.strictEqual((ft.diceLog || []).length, 2, 'log still holds two entries');

  // appendRoll: cap at 60 (newest kept).
  var ops = [];
  for (var i = 0; i < 61; i++) ops.push({ op: 'appendRoll', id: 'ch-warlock', entry: { uid: 'u-cap-' + i, t: '08:41', label: 'Roll ' + i, total: i, detail: '', kind: '' } });
  r = await post(7, ops);
  assert.strictEqual(r.status, 200, 'bulk appendRoll must be 200');
  doc = await getParty();
  wl = charByName(doc, 'Test Warlock');
  assert.strictEqual((wl.diceLog || []).length, 60, 'personal log caps at 60');
  assert.strictEqual(wl.diceLog[0].label, 'Roll 60', 'newest entry first after the cap');
  var revAfterCap = doc.serverRev;

  // updateCharacter: whitelisted fields, last-write-wins per field.
  r = await post(revAfterCap, [{ op: 'updateCharacter', id: 'ch-fighter', fields: { conditions: ['Poisoned'], inspiration: true } }]);
  assert.strictEqual(r.status, 200, 'updateCharacter must be 200');
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.deepStrictEqual(ft.conditions, ['Poisoned'], 'conditions set');
  assert.strictEqual(ft.inspiration, true, 'inspiration set');
  assert.strictEqual(ft.hp.current, 0, 'other fields untouched by the update');
  r = await post(doc.serverRev, [{ op: 'updateCharacter', id: 'ch-fighter', fields: { conditions: ['Prone'] } }]);
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.deepStrictEqual(ft.conditions, ['Prone'], 'second write to the same field wins');
  assert.strictEqual(ft.inspiration, true, 'the other field keeps its value');

  // updateCharacter: diceLog is NOT whitelisted; unknown fields are 400.
  r = await post(doc.serverRev, [{ op: 'updateCharacter', id: 'ch-fighter', fields: { diceLog: [] } }]);
  assert.strictEqual(r.status, 400, 'diceLog through updateCharacter must be 400');
  r = await post(doc.serverRev, [{ op: 'updateCharacter', id: 'ch-fighter', fields: { smuggled: 1 } }]);
  assert.strictEqual(r.status, 400, 'an unknown field must be 400');

  // clearDiceLog: the Clear log path.
  r = await post(doc.serverRev, [{ op: 'clearDiceLog', id: 'ch-fighter' }]);
  assert.strictEqual(r.status, 200, 'clearDiceLog must be 200');
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.deepStrictEqual(ft.diceLog, [], 'log cleared');

  // CAS: two writers against the same baseRev. A's put is held open;
  // B lands first. A's put then carries a stale ETag, the store
  // throws BlobPreconditionFailedError, and A must 409 — only B's op
  // lands. (On the old code A has no conditional put at all: it
  // writes straight through, so A gets 200 and the assertion below
  // fails — that is the hole this test pins down.)
  var baseRev = doc.serverRev;
  holdNextPut = { tripped: false };
  putHeldReached = false;
  var pA = post(baseRev, [{ op: 'adjustHp', id: 'ch-warlock', delta: -7 }]);
  // Wait until A's handler is parked on its put (or, on the old code,
  // until it has simply finished — the hold never trips there, so
  // the wait times out and we proceed anyway).
  var waited = 0;
  while (!putHeldReached && waited < 500) { await sleep(25); waited += 25; }
  var rB = await post(baseRev, [{ op: 'adjustHp', id: 'ch-warlock', delta: -7 }]);
  if (holdNextPut.release) holdNextPut.release();
  var rA = await pA;
  assert.strictEqual(rB.status, 200, 'B (first to land) must be 200, got ' + rB.status);
  assert.strictEqual(rA.status, 409, 'A (overtaken) must be 409, got ' + rA.status + ' ' + JSON.stringify(rA.json));
  assert.strictEqual(rA.json.error, 'conflict', 'A answers conflict');
  doc = await getParty();
  wl = charByName(doc, 'Test Warlock');
  // Warlock was healed to 38 above; only B's -7 landed.
  assert.strictEqual(wl.hp.current, 31, 'only the winner\'s -7 landed (38 - 7)');
  assert.strictEqual(doc.serverRev, baseRev + 1, 'exactly one rev bump for the race');

  // Racing first writes: two writers POST baseRev 0 against an empty
  // store. A's create-only put is held open; B's lands first. A's
  // put then finds the key already exists and must 409 as a conflict
  // (not 500) — the server re-reads after the throw to tell the race
  // from a real failure, since the SDK reports it as BlobUnknownError.
  // (Restored for review 6134129556 fix 2: this block was deleted in
  // the first fix round while STATUS.md still claimed it ran. On the
  // old code A writes straight through, so both answer 200 and the
  // statuses assertion below fails — that is the hole this pins down.
  // It also covers the new writeId check in that branch: neither
  // writer sends a writeId here, so no ring can match and the loser
  // must still 409.)
  store.clear();
  etagCounter = 0;
  holdNextPut = { tripped: false };
  putHeldReached = false;
  var pF1 = post(0, [{ op: 'upsertCharacter', character: FIGHTER }]);
  var waitedF = 0;
  while (!putHeldReached && waitedF < 500) { await sleep(25); waitedF += 25; }
  var rF2 = await post(0, [{ op: 'upsertCharacter', character: WARLOCK }]);
  if (holdNextPut.release) holdNextPut.release();
  var rF1 = await pF1;
  var firstStatuses = [rF1.status, rF2.status].sort().join(',');
  assert.strictEqual(firstStatuses, '200,409', 'racing first writes: exactly one 200 and one 409, got ' + firstStatuses);
  var loserF = rF1.status === 409 ? rF1 : rF2;
  assert.strictEqual(loserF.json.error, 'conflict', 'the first-write loser answers conflict');
  doc = await getParty();
  assert.strictEqual(doc.characters.length, 1, 'exactly one character landed from the first-write race');
  assert.strictEqual(doc.serverRev, 1, 'exactly one rev bump for the first-write race');

  // Review 6131907752 fix 2 — a put that lands but loses its response
  // must answer ok, not 409. The SDK retries a lost response; the
  // retry fails ifMatch against the ETag the first attempt just
  // created, so the old commitOps answered conflict and the client
  // rebased its ops onto a doc that already contained them and
  // applied its HP delta a second time. The re-read now shows the
  // landed doc carries this write's writeId, so the write is ours.
  // (On the old code both posts below answer 409.)
  store.clear();
  etagCounter = 0;
  r = await post(0, [{ op: 'upsertCharacter', character: FIGHTER }]);
  assert.strictEqual(r.status, 200, 'reseed must be 200');
  landThenFailNextPut = 'precondition';
  r = await post(1, [{ op: 'adjustHp', id: 'ch-fighter', delta: -7 }]);
  assert.strictEqual(r.status, 200, 'a landed-but-lost conditional put must answer 200, not 409, got ' + r.status + ' ' + JSON.stringify(r.json));
  assert.deepStrictEqual(r.json.applied, ['adjustHp'], 'the landed op is reported applied');
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.strictEqual(ft.hp.current, 37, 'the -7 applied exactly once (44 - 7)');
  assert.strictEqual(doc.serverRev, 2, 'exactly one rev bump for the landed write');

  // Same hole through the first-write path: the create-only put
  // lands, its response is lost, the retry fails already_exists.
  store.clear();
  etagCounter = 0;
  landThenFailNextPut = 'already-exists';
  r = await post(0, [{ op: 'upsertCharacter', character: FIGHTER }]);
  assert.strictEqual(r.status, 200, 'a landed-but-lost first write must answer 200, not 409, got ' + r.status + ' ' + JSON.stringify(r.json));
  doc = await getParty();
  assert.strictEqual(doc.characters.length, 1, 'the character landed');
  assert.strictEqual(doc.serverRev, 1, 'exactly one rev bump for the landed first write');

  // Review 6134129556 fix 1 — the write-id ring (SYNC_PROTOCOL.md
  // §5). The client sends one write id per flush; the server stamps
  // it and keeps the last 10 in the doc. A retry of a flush that
  // landed must be recognised by its id, not re-applied.
  // (a) A flush lands, its response is lost, the retry re-POSTs the
  // same write id with the stale baseRev: the server must ring-hit
  // and answer 200 with the current doc, applying nothing twice.
  // (On the old code the retry 409s and the client rebases the delta
  // a second time: 37 becomes 30.)
  store.clear();
  etagCounter = 0;
  r = await post(0, [{ op: 'upsertCharacter', character: FIGHTER }]);
  assert.strictEqual(r.status, 200, 'reseed must be 200');
  r = await postWithId(1, [{ op: 'adjustHp', id: 'ch-fighter', delta: -7 }], 'w-dup-1');
  assert.strictEqual(r.status, 200, 'first flush must be 200');
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.strictEqual(ft.hp.current, 37, 'first flush dealt 7 (44 - 7)');
  assert.strictEqual(doc.serverRev, 2, 'first flush bumped rev once');
  r = await postWithId(1, [{ op: 'adjustHp', id: 'ch-fighter', delta: -7 }], 'w-dup-1');
  assert.strictEqual(r.status, 200, 'duplicate-id retry must be 200, got ' + r.status + ' ' + JSON.stringify(r.json));
  assert.strictEqual(r.json.duplicate, true, 'retry is reported as a duplicate');
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.strictEqual(ft.hp.current, 37, 'the -7 applied exactly once (44 - 7), not twice');
  assert.strictEqual(doc.serverRev, 2, 'no second rev bump for the duplicate');

  // (a2) The duplicate branch calls writeVersions (review 6138270326
  // minor): a versions doc left one rev behind by a landed attempt
  // that died before its versions write is brought current by the
  // duplicate retry — not left stale until the next write. Rewind
  // versions.json to rev 1 by hand, then re-send the duplicate.
  var versionsRec = store.get('versions.json');
  assert.ok(versionsRec, 'the first flush must have written versions.json');
  var versionsDoc = JSON.parse(versionsRec.body);
  assert.strictEqual(versionsDoc.party.rev, 2, 'versions must say party rev 2 after the first flush');
  versionsDoc.party = { rev: 1, writeId: 'w-seed' };
  store.set('versions.json', { body: JSON.stringify(versionsDoc), etag: nextEtag() });
  r = await postWithId(1, [{ op: 'adjustHp', id: 'ch-fighter', delta: -7 }], 'w-dup-1');
  assert.strictEqual(r.status, 200, 'duplicate-id retry must be 200');
  assert.strictEqual(r.json.duplicate, true, 'retry is reported as a duplicate');
  versionsDoc = JSON.parse(store.get('versions.json').body);
  assert.strictEqual(versionsDoc.party.rev, 2, 'the duplicate branch must bring versions current (was rewound to 1)');
  assert.strictEqual(versionsDoc.party.writeId, 'w-dup-1', 'versions carries the landed write id');

  // (b) A genuine loser — a different write id against a doc another
  // writer has moved — still 409s. The ring must not over-match:
  // this guards the duplicate branch above. (It passes on the old
  // code too; its value is pinning the boundary, not the fix.)
  r = await postWithId(1, [{ op: 'adjustHp', id: 'ch-fighter', delta: -7 }], 'w-loser-1');
  assert.strictEqual(r.status, 409, 'genuine loser must be 409, got ' + r.status);
  assert.strictEqual(r.json.error, 'conflict', 'loser answers conflict');
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.strictEqual(ft.hp.current, 37, 'loser applied nothing');
  assert.strictEqual(doc.serverRev, 2, 'loser bumped nothing');

  // (c) Interleaved writer: our put lands, another writer lands on
  // top of it (carrying our write id forward in the ring), then our
  // put's lost response surfaces as a precondition failure. The
  // re-read must find our id in the ring and answer 200 with the
  // CURRENT doc — not 409, and not our stale working copy. (On the
  // old round-1 code the re-read compared cur.doc.writeId, which is
  // the other writer's, so it answered conflict and the client
  // rebased the delta again. The other writer deals 3, not 7, so a
  // re-applied -7 would be distinguishable: 34 is correct, 30 or 27
  // would mean the delta ran twice.)
  store.clear();
  etagCounter = 0;
  r = await post(0, [{ op: 'upsertCharacter', character: FIGHTER }]);
  assert.strictEqual(r.status, 200, 'reseed must be 200');
  landHook = function (landedBody) {
    var d = JSON.parse(landedBody);
    var f = d.characters.find(function (c) { return c.id === 'ch-fighter'; });
    f.hp.current = 34; // 37 - 3: the other writer's own delta
    d.serverRev = 3;
    d.writeId = 'w-other-1';
    d.writeIds = ['w-other-1', 'w-test-c'];
    return JSON.stringify(d);
  };
  landThenFailNextPut = 'precondition';
  r = await postWithId(1, [{ op: 'adjustHp', id: 'ch-fighter', delta: -7 }], 'w-test-c');
  assert.strictEqual(r.status, 200, 'interleaved landed write must be 200, not 409, got ' + r.status + ' ' + JSON.stringify(r.json));
  assert.strictEqual(r.json.serverRev, 3, 'response is the current doc, rev 3');
  var rft = charByName(r.json, 'Test Fighter');
  assert.strictEqual(rft.hp.current, 34, 'response carries the other writer\'s hp, not a re-applied delta');
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.strictEqual(ft.hp.current, 34, 'stored hp is the other writer\'s value');
  assert.strictEqual(doc.serverRev, 3, 'stored rev is 3');

  // (d) A present-but-invalid write id is a 400, not a silent
  // server-generated replacement: a client bug that mints bad ids
  // must fail loudly instead of losing dedupe silently.
  r = await postWithId(3, [{ op: 'adjustHp', id: 'ch-fighter', delta: -1 }], 'bad id with spaces!');
  assert.strictEqual(r.status, 400, 'invalid writeId must be 400, got ' + r.status);
  assert.strictEqual(r.json.error, 'bad_write_id', 'error is bad_write_id');
  doc = await getParty();
  assert.strictEqual(doc.serverRev, 3, 'invalid writeId applied nothing');

  // Review 6131907752 fix 1b — clearDiceLog removes only the entries
  // the client had seen. The Fighter's log holds two rolls the client
  // saw plus a server-generated drop entry it did not; a clear naming
  // only the two rolls must keep the drop entry. (On the old code the
  // clear emptied the whole log, so the drop entry is gone.)
  store.clear();
  etagCounter = 0;
  r = await post(0, [{ op: 'upsertCharacter', character: FIGHTER }]);
  assert.strictEqual(r.status, 200, 'reseed must be 200');
  r = await post(1, [
    { op: 'appendRoll', id: 'ch-fighter', entry: { uid: 'u-seen-1', t: '08:41', label: 'Strength check', total: 18, detail: 'd20 15 + 3', kind: '' } },
    { op: 'appendRoll', id: 'ch-fighter', entry: { uid: 'u-seen-2', t: '08:42', label: 'Dexterity check', total: 14, detail: 'd20 12 + 2', kind: '' } }
  ]);
  assert.strictEqual(r.status, 200, 'seed rolls must be 200');
  r = await post(2, [{ op: 'adjustHp', id: 'ch-fighter', delta: -44 }]);
  assert.strictEqual(r.status, 200, 'lethal adjustHp must be 200');
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.strictEqual((ft.diceLog || []).length, 3, 'two rolls plus the server drop entry');
  assert.strictEqual(ft.diceLog[0].label, 'Test Fighter drops to 0 HP', 'newest entry is the drop');
  var dropUid = ft.diceLog[0].uid;
  r = await post(3, [{ op: 'clearDiceLog', id: 'ch-fighter', uids: ['u-seen-1', 'u-seen-2'], legacy: [] }]);
  assert.strictEqual(r.status, 200, 'scoped clearDiceLog must be 200');
  doc = await getParty();
  ft = charByName(doc, 'Test Fighter');
  assert.strictEqual((ft.diceLog || []).length, 1, 'only the unseen drop entry survives the scoped clear');
  assert.strictEqual(ft.diceLog[0].uid, dropUid, 'the surviving entry is the drop entry');
  assert.strictEqual(ft.diceLog[0].label, 'Test Fighter drops to 0 HP', 'the surviving entry is the drop');

  // clearDiceLog with legacy entries: the client names the legacy
  // entries it saw (by content) and the uids it saw; a legacy entry
  // it did not see survives. (On the old code the clear emptied the
  // whole log.)
  var legacyChar = {
    id: 'ch-legacy', name: 'Legacy Char', level: 5, race: 'Human', className: 'Fighter',
    hp: { current: 10, max: 10, temp: 0 }, ac: 10,
    deathSaves: { succ: 0, fail: 0 }, conditions: [], inspiration: false,
    spellSlots: {}, hitDice: { die: 10, total: 1, used: 0 },
    diceLog: [
      { t: '08:41', label: 'Initiative', total: 7, detail: 'd20 5 + 2', kind: '' },
      { uid: 'u-seen-9', t: '08:42', label: 'Strength check', total: 18, detail: 'd20 15 + 3', kind: '' }
    ]
  };
  var revNow = doc.serverRev;
  r = await post(revNow, [{ op: 'upsertCharacter', character: legacyChar }]);
  assert.strictEqual(r.status, 200, 'legacy seed upsert must be 200');
  // Another browser's upsert adds a legacy entry the client has not
  // seen (and one more roll it has not seen either).
  var legacyChar2 = JSON.parse(JSON.stringify(legacyChar));
  legacyChar2.diceLog = [
    { t: '08:43', label: 'Perception check', total: 12, detail: 'd20 10 + 2', kind: '' },
    { t: '08:41', label: 'Initiative', total: 7, detail: 'd20 5 + 2', kind: '' },
    { uid: 'u-seen-9', t: '08:42', label: 'Strength check', total: 18, detail: 'd20 15 + 3', kind: '' },
    { uid: 'u-unseen-9', t: '08:44', label: 'Arcana check', total: 9, detail: 'd20 5 + 4', kind: '' }
  ];
  doc = await getParty();
  r = await post(doc.serverRev, [{ op: 'upsertCharacter', character: legacyChar2 }]);
  assert.strictEqual(r.status, 200, 'second legacy upsert must be 200');
  // The client clears what IT saw: the Initiative legacy entry and
  // the u-seen-9 roll. The unseen Perception legacy entry and the
  // unseen Arcana roll must survive.
  doc = await getParty();
  r = await post(doc.serverRev, [{ op: 'clearDiceLog', id: 'ch-legacy', uids: ['u-seen-9'], legacy: [{ t: '08:41', label: 'Initiative', total: 7, detail: 'd20 5 + 2', kind: '' }] }]);
  assert.strictEqual(r.status, 200, 'legacy scoped clear must be 200');
  doc = await getParty();
  var lg = charByName(doc, 'Legacy Char');
  assert.strictEqual((lg.diceLog || []).length, 2, 'only the two unseen entries survive');
  var lgLabels = (lg.diceLog || []).map(function (e) { return e.label; }).sort().join(',');
  assert.strictEqual(lgLabels, 'Arcana check,Perception check', 'the survivors are the unseen entries');

  // Review 6131907752 minor (c) — the updateCharacter whitelist
  // exists in api/party.js and js/sync-diff.js: the two production
  // copies must agree, so a field added in one place and missed in
  // the other cannot silently never sync.
  const vm = require('node:vm');
  const fs = require('node:fs');
  const syncDiffSrc = fs.readFileSync(path.join(__dirname, '..', 'js', 'sync-diff.js'), 'utf8');
  const syncDiffCtx = {};
  vm.createContext(syncDiffCtx);
  vm.runInContext(syncDiffSrc, syncDiffCtx);
  /* Compare as JSON: the vm context's array carries a different
     realm's prototype, so deepStrictEqual would fail on prototype
     alone even when the lists are identical. */
  assert.strictEqual(JSON.stringify(handler.PARTY_UPDATE_FIELDS), JSON.stringify(syncDiffCtx.PARTY_UPDATE_FIELDS), 'api and client whitelists must agree');

  console.log('party-api-test: all assertions passed');
}

main().catch(function (e) {
  console.error('party-api-test FAILED: ' + (e && e.stack || e));
  process.exit(1);
});
