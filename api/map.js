/* Shared battle-map state API for the D&D character sheet.
   GET  /api/map -> the shared map.json (or an empty map when none exists)
   POST /api/map -> { baseRev, ops: [...] } (ops protocol, see
   SYNC_PROTOCOL.md §2). A client never sends a whole map.
   Ops:
     moveToken {tokenId, x, y, movedBy} — x/y clamped to the map bounds.
     claimToken {tokenId, ownerVisitorId, force} — first claim wins;
       rejected "claimed" unless the token is unclaimed, already owned
       by this visitor, or force is set (the Take-over path).
     releaseClaim {tokenId, ownerVisitorId} — only releases when the
       current owner matches.
     setGrid {grid} | setImage {image} (null clears) | setName {name}
     | setDm {dm}
     addToken {token} — rejected when its charId is in deletedTokens
       (a delete elsewhere wins over a stale add); an existing id is
       an update, never a duplicate.
     deleteToken {tokenId} — a character token's charId joins
       deletedTokens, so syncTokensWithParty does not recreate it.
     clearDeletedTokens {} — the "Refresh tokens from party" path.
     updateToken {tokenId, fields} — fields subset of size, color,
       initials, visible, name, kind, charId, foeId, hp, ac,
       conditions, aura. x/y/ownerVisitorId are NOT accepted here (use
       moveToken / claimToken / releaseClaim).
   The map lives in the team's private Vercel Blob store in a SEPARATE
   key from party.json and combat.json: a map save can never overwrite
   a character save or a combat update. map.json is the truth for the
   map: the image reference, grid calibration, and token positions.
   Ruler measurements are LOCAL ONLY (Paul's decision, 28 Nov 2026):
   they are never published to map.json, so `ruler` is always null here.
   The fog / combat / templates / pings slots are reserved for future
   features: they are strictly validated to the shapes those features
   will use (sanitizeReserved), never stored as arbitrary JSON.
   Blob plumbing (CORS, credential check, the web-stream reader, body
   parsing, error mapping) lives in lib/blob-store.js and is shared with
   api/party.js and api/combat.js. */
'use strict';
const lib = require('../lib/blob-store');
const ops = require('../lib/ops-store');
const store = require('../lib/store');

const MAX_BYTES = 256 * 1024;
const MAX_TOKENS = 50;
const MAX_COORD = 200;

function emptyMap() {
  return {
    version: 1, rev: 0, serverRev: 0, writeId: null, updatedAt: null, name: '',
    map: {
      image: null,
      grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true }
    },
    tokens: [],
    /* charIds whose tokens a player deliberately deleted (per-token
       delete): the client will not recreate them until "Refresh tokens
       from party" clears this list. */
    deletedTokens: [],
    ruler: null,
    dm: { visitorId: null, claimedAt: null },
    fog: { enabled: false, revealed: [] },
    combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false },
    templates: [],
    pings: []
  };
}

function num(v, fallback) {
  var n = +v;
  return isFinite(n) ? n : fallback;
}

/* An aura is a named radius ring around a token (issue #23, e.g. a
   paladin's Aura of Protection, 10 ft): { name, radius (feet),
   enabled }. The ring's colour is the token's own colour — no
   separate colour field. Radius is clamped to 5..120 ft; a missing
   or non-numeric radius means "no aura" (null), never a zero ring.
   The client sanitises the same way before recording (js/map.js
   sanitizeAura), so the local token and the adopted server doc
   agree and the updateToken intent prunes cleanly. */
function sanitizeAura(a) {
  if (!a || typeof a !== 'object') return null;
  var radius = num(a.radius, NaN);
  if (!isFinite(radius)) return null;
  return {
    name: String(a.name || '').slice(0, 80),
    radius: Math.max(5, Math.min(120, Math.round(radius))),
    enabled: !!a.enabled
  };
}

/* Keep only the fields the map owns, so a bad client cannot smuggle
   anything else into the shared file. Coordinates are grid squares,
   clamped to the map bounds; size is a footprint in squares (1-4). */
function sanitizeImage(img) {
  if (!img || typeof img !== 'object') return null;
  var url = String(img.url || '');
  /* A map image is a Blob URL from this store (uploads before the
     PR #14 proxy), an external https URL the DM pasted (the staging
     path, and any image hosted elsewhere), or a same-origin proxy
     URL from /api/map-image (PR #14: uploads are stored as private
     blobs and served back through the route, so the URL is
     relative, not a Blob URL). Anything else is not a map image. */
  var okUrl = url === '' ? false :
    /^https:\/\/[^/]+\.blob\.vercel-storage\.com\//.test(url) ||
    /^https:\/\/[^\s/$.?#].[^\s]*$/.test(url) ||
    /^\/api\/map-image\?key=maps%2F[a-z0-9]{16}\.(jpg|png|webp)$/.test(url);
  if (!okUrl) return null;
  return {
    url: url,
    blobKey: img.blobKey ? String(img.blobKey) : null,
    width: Math.max(0, Math.floor(num(img.width, 0))),
    height: Math.max(0, Math.floor(num(img.height, 0))),
    bytes: Math.max(0, Math.floor(num(img.bytes, 0))),
    format: String(img.format || '')
  };
}

function sanitizeTokens(tokens, grid, image) {
  if (!Array.isArray(tokens)) return [];
  /* World bounds in squares, from the image size and the grid size:
     a token's whole footprint must fit on the map, so a size-4 token
     dragged to the far edge is clamped back into reach instead of
     vanishing. Without known image dimensions the outer bound is all
     there is. */
  var sizePx = Math.max(5, Math.min(400, num(grid && grid.sizePx, 40)));
  var cols = (image && image.width) ? Math.max(1, Math.floor(image.width / sizePx)) : MAX_COORD + 1;
  var rows = (image && image.height) ? Math.max(1, Math.floor(image.height / sizePx)) : MAX_COORD + 1;
  return tokens.slice(0, MAX_TOKENS).map(function (t) {
    if (!t || typeof t !== 'object') return null;
    var hp = (t.hp && typeof t.hp === 'object') ? {
      current: Math.max(0, num(t.hp.current, 0)),
      max: Math.max(0, num(t.hp.max, 0)),
      temp: Math.max(0, num(t.hp.temp, 0))
    } : { current: 0, max: 0, temp: 0 };
    var size = Math.max(1, Math.min(4, Math.floor(num(t.size, 1)) || 1));
    var mb = (t.movedBy && typeof t.movedBy === 'object') ? t.movedBy : null;
    return {
      id: String(t.id || ''),
      kind: t.kind === 'foe' ? 'foe' : 'character',
      charId: t.charId ? String(t.charId) : null,
      foeId: t.foeId ? String(t.foeId) : null,
      name: String(t.name || ''),
      x: Math.max(0, Math.min(Math.max(0, cols - size), Math.round(num(t.x, 0)))),
      y: Math.max(0, Math.min(Math.max(0, rows - size), Math.round(num(t.y, 0)))),
      size: size,
      color: String(t.color || '#6b5f52'),
      initials: String(t.initials || '').slice(0, 3),
      ownerVisitorId: t.ownerVisitorId ? String(t.ownerVisitorId) : null,
      /* Who last moved this token (visitor id + timestamp), for the
         DM's view and for debugging ownership disputes. */
      movedBy: mb ? {
        visitorId: mb.visitorId ? String(mb.visitorId).slice(0, 80) : null,
        at: mb.at ? String(mb.at).slice(0, 64) : null
      } : null,
      hp: hp,
      ac: (t.ac === null || t.ac === undefined || t.ac === '') ? null : Math.max(0, num(t.ac, 0)),
      conditions: Array.isArray(t.conditions) ? t.conditions.slice(0, 20).map(String) : [],
      visible: t.visible !== false,
      aura: sanitizeAura(t.aura)
    };
  }).filter(function (t) { return t && t.id && t.name; });
}

/* Reserved slots: strictly shaped, never arbitrary JSON. Fog reveals
   are rects or polygons of grid points; AoE templates are circles,
   cones or lines with an origin, size and rotation; pings are points
   with an expiry. Anything that does not match the shape a future
   feature will use is dropped here, so a bad client cannot smuggle
   arbitrary data into the shared file through these slots. */
function sanitizeFogRevealed(list) {
  if (!Array.isArray(list)) return [];
  var out = [];
  list.slice(0, 100).forEach(function (r) {
    if (!r || typeof r !== 'object' || !r.id) return;
    if (r.shape !== 'rect' && r.shape !== 'polygon') return;
    if (!Array.isArray(r.points)) return;
    var pts = r.points.slice(0, 64).map(function (p) {
      if (!Array.isArray(p) || p.length < 2) return null;
      var x = num(p[0], NaN), y = num(p[1], NaN);
      if (!isFinite(x) || !isFinite(y)) return null;
      return [Math.max(0, Math.min(MAX_COORD, x)), Math.max(0, Math.min(MAX_COORD, y))];
    }).filter(function (p) { return p !== null; });
    if (r.shape === 'polygon' && pts.length < 3) return;
    if (r.shape === 'rect' && pts.length < 2) return;
    out.push({ id: String(r.id).slice(0, 80), shape: r.shape, points: pts });
  });
  return out;
}
function sanitizeTemplates(list) {
  if (!Array.isArray(list)) return [];
  var out = [];
  list.slice(0, 50).forEach(function (t) {
    if (!t || typeof t !== 'object' || !t.id) return;
    if (t.kind !== 'circle' && t.kind !== 'cone' && t.kind !== 'line') return;
    if (!t.origin || typeof t.origin !== 'object') return;
    var ox = num(t.origin.x, NaN), oy = num(t.origin.y, NaN);
    if (!isFinite(ox) || !isFinite(oy)) return;
    var size = num(t.size, NaN);
    if (!isFinite(size) || size < 1 || size > 60) return;
    var rot = num(t.rotation, 0);
    if (!isFinite(rot)) rot = 0;
    out.push({
      id: String(t.id).slice(0, 80), kind: t.kind,
      origin: { x: Math.max(0, Math.min(MAX_COORD, ox)), y: Math.max(0, Math.min(MAX_COORD, oy)) },
      size: size, rotation: Math.max(0, Math.min(360, rot)),
      color: String(t.color || '').slice(0, 32),
      by: t.by ? String(t.by).slice(0, 80) : null
    });
  });
  return out;
}
function sanitizePings(list) {
  if (!Array.isArray(list)) return [];
  var out = [];
  list.slice(0, 50).forEach(function (p) {
    if (!p || typeof p !== 'object' || !p.id) return;
    var x = num(p.x, NaN), y = num(p.y, NaN);
    if (!isFinite(x) || !isFinite(y)) return;
    out.push({
      id: String(p.id).slice(0, 80),
      x: Math.max(0, Math.min(MAX_COORD, x)), y: Math.max(0, Math.min(MAX_COORD, y)),
      by: p.by ? String(p.by).slice(0, 80) : null,
      at: p.at ? String(p.at).slice(0, 64) : null,
      expiresAt: p.expiresAt ? String(p.expiresAt).slice(0, 64) : null
    });
  });
  return out;
}
function sanitizeReserved(body) {
  var fog = (body.fog && typeof body.fog === 'object') ? body.fog : {};
  var cb = (body.combat && typeof body.combat === 'object') ? body.combat : {};
  return {
    fog: {
      enabled: !!fog.enabled,
      revealed: sanitizeFogRevealed(fog.revealed)
    },
    combat: {
      linked: !!cb.linked,
      encounterId: cb.encounterId ? String(cb.encounterId) : null,
      turnTokenId: cb.turnTokenId ? String(cb.turnTokenId) : null,
      showHpBars: !!cb.showHpBars
    },
    templates: sanitizeTemplates(body.templates),
    pings: sanitizePings(body.pings)
  };
}

function sanitizeMap(body) {
  var reserved = sanitizeReserved(body);
  var grid = (body.map && body.map.grid && typeof body.map.grid === 'object') ? body.map.grid : {};
  var dm = (body.dm && typeof body.dm === 'object') ? body.dm : {};
  var image = sanitizeImage(body.map && body.map.image);
  return {
    version: 1,
    rev: Math.max(0, num(body.rev, 0)),
    updatedAt: new Date().toISOString(),
    name: String(body.name || '').slice(0, 120),
    map: {
      image: image,
      grid: {
        sizePx: Math.max(5, Math.min(400, num(grid.sizePx, 40))),
        offsetX: Math.max(-2000, Math.min(2000, num(grid.offsetX, 0))),
        offsetY: Math.max(-2000, Math.min(2000, num(grid.offsetY, 0))),
        feetPerSquare: Math.max(1, Math.min(100, num(grid.feetPerSquare, 5))),
        visible: grid.visible !== false
      }
    },
    tokens: sanitizeTokens(body.tokens, grid, image),
    deletedTokens: Array.isArray(body.deletedTokens) ? body.deletedTokens.filter(function (c) { return c; }).slice(0, 50).map(String) : [],
    /* Ruler is local only — never published. A client that sends one
       has it dropped here, so no measurement can leak into shared state. */
    ruler: null,
    dm: {
      visitorId: dm.visitorId ? String(dm.visitorId) : null,
      claimedAt: dm.claimedAt ? String(dm.claimedAt) : null
    },
    fog: reserved.fog,
    combat: reserved.combat,
    templates: reserved.templates,
    pings: reserved.pings
  };
}

/* Clamp a token position to the map bounds (same maths as
   sanitizeTokens, for a single token whose size is already known). */
function clampXY(doc, x, y, size) {
  var grid = (doc.map && doc.map.grid) || {};
  var image = doc.map && doc.map.image;
  var sizePx = Math.max(5, Math.min(400, num(grid.sizePx, 40)));
  var cols = (image && image.width) ? Math.max(1, Math.floor(image.width / sizePx)) : MAX_COORD + 1;
  var rows = (image && image.height) ? Math.max(1, Math.floor(image.height / sizePx)) : MAX_COORD + 1;
  var s = Math.max(1, Math.min(4, Math.floor(num(size, 1)) || 1));
  return {
    x: Math.max(0, Math.min(Math.max(0, cols - s), Math.round(num(x, 0)))),
    y: Math.max(0, Math.min(Math.max(0, rows - s), Math.round(num(y, 0))))
  };
}

function badOp(msg) {
  var e = new Error(msg);
  e.status = 400; e.code = 'bad_op';
  return e;
}

var TOKEN_FIELDS = ['size', 'color', 'initials', 'visible', 'name', 'kind', 'charId', 'foeId', 'hp', 'ac', 'conditions', 'aura'];

function applyOp(doc, op) {
  if (!op || typeof op !== 'object' || !op.op) throw badOp('malformed op');
  if (op.op === 'moveToken') {
    var tokenId = String(op.tokenId || '');
    if (!tokenId) throw badOp('moveToken needs a tokenId');
    var t = null;
    doc.tokens.forEach(function (x) { if (x.id === tokenId) t = x; });
    if (!t) return 'rejected:not-found';
    var pos = clampXY(doc, op.x, op.y, t.size);
    t.x = pos.x; t.y = pos.y;
    if (op.movedBy && typeof op.movedBy === 'object') {
      t.movedBy = {
        visitorId: op.movedBy.visitorId ? String(op.movedBy.visitorId).slice(0, 80) : null,
        at: op.movedBy.at ? String(op.movedBy.at).slice(0, 64) : null
      };
    }
    return 'applied';
  }
  if (op.op === 'claimToken') {
    var cId = String(op.tokenId || '');
    var visitor = String(op.ownerVisitorId || '');
    if (!cId || !visitor) throw badOp('claimToken needs a tokenId and ownerVisitorId');
    var ct = null;
    doc.tokens.forEach(function (x) { if (x.id === cId) ct = x; });
    if (!ct) return 'rejected:not-found';
    if (ct.ownerVisitorId && ct.ownerVisitorId !== visitor && !op.force) return 'rejected:claimed';
    ct.ownerVisitorId = visitor;
    return 'applied';
  }
  if (op.op === 'releaseClaim') {
    var rId = String(op.tokenId || '');
    var rVisitor = String(op.ownerVisitorId || '');
    if (!rId || !rVisitor) throw badOp('releaseClaim needs a tokenId and ownerVisitorId');
    var rt = null;
    doc.tokens.forEach(function (x) { if (x.id === rId) rt = x; });
    if (!rt) return 'rejected:not-found';
    if (rt.ownerVisitorId && rt.ownerVisitorId !== rVisitor) return 'rejected:not-owner';
    rt.ownerVisitorId = null;
    return 'applied';
  }
  if (op.op === 'setGrid') {
    if (!op.grid || typeof op.grid !== 'object') throw badOp('setGrid needs a grid');
    var g = op.grid;
    doc.map.grid = {
      sizePx: Math.max(5, Math.min(400, num(g.sizePx, 40))),
      offsetX: Math.max(-2000, Math.min(2000, num(g.offsetX, 0))),
      offsetY: Math.max(-2000, Math.min(2000, num(g.offsetY, 0))),
      feetPerSquare: Math.max(1, Math.min(100, num(g.feetPerSquare, 5))),
      visible: g.visible !== false
    };
    return 'applied';
  }
  if (op.op === 'setImage') {
    if (op.image === null || op.image === undefined) { doc.map.image = null; return 'applied'; }
    var img = sanitizeImage(op.image);
    if (!img) throw badOp('setImage needs a valid image or null');
    doc.map.image = img;
    return 'applied';
  }
  if (op.op === 'setName') {
    doc.name = String(op.name || '').slice(0, 120);
    return 'applied';
  }
  if (op.op === 'setDm') {
    var dm = op.dm;
    if (!dm || typeof dm !== 'object') throw badOp('setDm needs a dm object');
    doc.dm = {
      visitorId: dm.visitorId ? String(dm.visitorId) : null,
      claimedAt: dm.claimedAt ? String(dm.claimedAt) : null
    };
    return 'applied';
  }
  if (op.op === 'addToken') {
    var clean = sanitizeTokens([op.token], doc.map.grid, doc.map.image);
    if (!clean.length) throw badOp('addToken needs a valid token');
    var nt = clean[0];
    if (nt.charId && (doc.deletedTokens || []).indexOf(nt.charId) !== -1) return 'rejected:tombstoned';
    var found = -1;
    doc.tokens.forEach(function (x, i) { if (x.id === nt.id) found = i; });
    if (found === -1) {
      if (doc.tokens.length >= MAX_TOKENS) throw badOp('map is full');
      doc.tokens.push(nt);
    } else {
      doc.tokens[found] = nt;
    }
    return 'applied';
  }
  if (op.op === 'deleteToken') {
    var dId = String(op.tokenId || '');
    if (!dId) throw badOp('deleteToken needs a tokenId');
    var dt = null;
    doc.tokens.forEach(function (x) { if (x.id === dId) dt = x; });
    if (!dt) return 'rejected:not-found';
    doc.tokens = doc.tokens.filter(function (x) { return x.id !== dId; });
    if (dt.kind === 'character' && dt.charId) {
      if (!Array.isArray(doc.deletedTokens)) doc.deletedTokens = [];
      if (doc.deletedTokens.indexOf(dt.charId) === -1) doc.deletedTokens.push(dt.charId);
    }
    return 'applied';
  }
  if (op.op === 'clearDeletedTokens') {
    doc.deletedTokens = [];
    return 'applied';
  }
  if (op.op === 'updateToken') {
    var uId = String(op.tokenId || '');
    if (!uId) throw badOp('updateToken needs a tokenId');
    var ut = null;
    doc.tokens.forEach(function (x) { if (x.id === uId) ut = x; });
    if (!ut) return 'rejected:not-found';
    if (!op.fields || typeof op.fields !== 'object') throw badOp('updateToken needs fields');
    var next = Object.assign({}, ut);
    TOKEN_FIELDS.forEach(function (f) { if (op.fields[f] !== undefined) next[f] = op.fields[f]; });
    var cleaned = sanitizeTokens([next], doc.map.grid, doc.map.image);
    if (!cleaned.length) throw badOp('updateToken produced an invalid token');
    /* x/y/ownerVisitorId are NOT updatable through this op (use
       moveToken / claimToken / releaseClaim) — keep the server's
       values for them even if the client sent others. */
    cleaned[0].x = ut.x; cleaned[0].y = ut.y; cleaned[0].ownerVisitorId = ut.ownerVisitorId;
    var ui = -1;
    doc.tokens.forEach(function (x, i) { if (x.id === uId) ui = i; });
    doc.tokens[ui] = cleaned[0];
    return 'applied';
  }
  throw badOp('unknown op: ' + String(op.op));
}

/* Read the stored map, normalised the way the GET path normalises it:
   sanitised shape, but the server's own version fields kept (sanitizeMap
   must never clobber them). The write-id ring is a version field too:
   sanitizeMap builds a fresh whitelisted object, so the ring is
   copied back from the stored doc here — without it commitOps would
   start a fresh one-entry ring on every map write and the duplicate
   detection would only ever see the latest write. */
async function readMapDoc() {
  var r = await store.getStore().readDoc('map');
  var storedDoc = (r && r.doc) || null;
  var doc = sanitizeMap(storedDoc || emptyMap());
  doc.serverRev = ops.serverRevOf(storedDoc);
  doc.writeId = (storedDoc && storedDoc.writeId) || null;
  doc.writeIds = ops.ringOf(storedDoc);
  doc.updatedAt = (storedDoc && storedDoc.updatedAt) || null;
  return { doc: doc, etag: r ? r.etag : null };
}

module.exports = async (req, res) => {
  lib.corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  const info = lib.blobInfo();

  try {
    if (req.method === 'GET') {
      const r = await store.getStore().readDoc('map');
      const stored = r ? r.doc : null;
      if (!stored) {
        return res.status(200).json(Object.assign(emptyMap(), { blobConfigured: info.blobConfigured, diag: info.diag }));
      }
      var clean = sanitizeMap(stored);
      clean.serverRev = ops.serverRevOf(stored);
      clean.writeId = stored.writeId || null;
      clean.rev = clean.serverRev;
      clean.updatedAt = stored.updatedAt || null;
      return res.status(200).json(Object.assign(clean, { blobConfigured: info.blobConfigured, diag: info.diag }));
    }

    if (req.method === 'POST') {
      const raw = await lib.readBody(req, MAX_BYTES);
      var parsed = ops.parseOpsBody(raw);
      if (parsed.error) {
        if (parsed.stale) {
          var r0 = await store.getStore().readDoc('map');
          var cur0 = (r0 && r0.doc) || emptyMap();
          var clean0 = sanitizeMap(cur0);
          clean0.serverRev = ops.serverRevOf(cur0);
          clean0.writeId = cur0.writeId || null;
          clean0.rev = clean0.serverRev;
          clean0.updatedAt = cur0.updatedAt || null;
          return ops.conflictDoc(res, clean0, 'stale_client');
        }
        return res.status(parsed.status || 400).json({ error: parsed.error });
      }
      /* Conditional write (ops.commitOps): 409 when the rev moved
         between the client's read and this write. */
      var result = await ops.commitOps(store.getStore(), {
        store: 'map', baseRev: parsed.baseRev, ops: parsed.ops, writeId: parsed.writeId,
        readDoc: readMapDoc, applyOp: applyOp,
        finalize: function (doc) { doc.rev = doc.serverRev; }
      });
      if (result.status === 'conflict') {
        result.doc.rev = result.doc.serverRev;
        return ops.conflictDoc(res, result.doc, 'conflict');
      }
      if (result.status === 'bad') {
        return res.status(400).json({ error: result.error, detail: result.detail, failedOpIndex: result.failedOpIndex });
      }
      var doc = result.doc;
      doc.rev = doc.serverRev;
      return res.status(200).json(Object.assign({}, doc, {
        ok: true,
        applied: result.applied, rejected: result.rejected, duplicate: result.duplicate, blobConfigured: info.blobConfigured
      }));
    }

    return res.status(405).json({ error: 'method_not_allowed' });
  } catch (e) {
    return lib.sendError(res, e, info, store.storeName());
  }
};

/* Exposed for the test harness (tests/independent/harness.js): the
   fake cloud applies ops with the real server code, so the fuzz
   tests what ships (review 6149655849 item 2). */
module.exports.applyOp = applyOp;
