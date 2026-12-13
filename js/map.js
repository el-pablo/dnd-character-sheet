"use strict";
/* ============ Battle map — pure logic (no DOM, no network) ============
   The map.json shape, grid maths (pixels <-> feet), the token model,
   ownership rules and ruler maths. Everything here is testable on its
   own; js/map-render.js draws it and js/map-sync.js saves it.
   Positions are stored in GRID SQUARES, not pixels, so changing the
   grid calibration moves the grid under the tokens instead of moving
   the tokens (§6 of the design). A token's x/y may be fractional
   mid-drag and is snapped to whole squares on release.
   Reserved slots (fog / combat / templates / pings) exist in the shape
   from day one for the features Paul will want later — they are
   carried through untouched, never used by this build. */
var MAP_MAX_COORD = 200;
var MAP_TOKEN_COLORS = ["#2e7d32", "#1565c0", "#8a2323", "#7b5e00", "#5e35b1", "#00695c", "#ad1457", "#37474f"];
function emptyMapState() {
  return {
    version: 1, rev: 0, updatedAt: null, name: "",
    map: {
      image: null,
      grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true }
    },
    tokens: [],
    /* Tokens a player deliberately deleted (per-token delete): their
       charIds stay here so syncTokensWithParty does not recreate the
       token the next time the map opens. "Refresh tokens from party"
       clears the list and brings them all back. */
    deletedTokens: [],
    /* Ruler is LOCAL ONLY (Paul, 28 Nov 2026): measurements are never
       published to map.json. The field stays null in shared state. */
    ruler: null,
    dm: { visitorId: null, claimedAt: null },
    fog: { enabled: false, revealed: [] },
    combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false },
    templates: [],
    pings: []
  };
}
/* The map's token bounds in squares: the image size divided by the
   grid size, minus the token's footprint, so a token can never be
   placed where it hangs off the map or vanishes beyond it. Without
   an image (or known dimensions) the outer MAP_MAX_COORD bound is
   all there is. */
function tokenBounds(mapState, worldW, worldH) {
  var g = (mapState.map && mapState.map.grid) || {};
  var sizePx = g.sizePx || 40;
  var img = mapState.map && mapState.map.image;
  var w = worldW || (img && img.width) || 0;
  var h = worldH || (img && img.height) || 0;
  if (!w || !h) return { cols: MAP_MAX_COORD + 1, rows: MAP_MAX_COORD + 1 };
  return { cols: Math.max(1, Math.floor(w / sizePx)), rows: Math.max(1, Math.floor(h / sizePx)) };
}
/* Snap a fractional square position to whole squares, then clamp it
   so the token's whole footprint stays on the map. */
function clampTokenPos(x, y, size, mapState, worldW, worldH) {
  var b = tokenBounds(mapState, worldW, worldH);
  var s = Math.max(1, Math.min(4, Math.floor(+size || 1) || 1));
  return {
    x: Math.max(0, Math.min(Math.max(0, b.cols - s), Math.round(x))),
    y: Math.max(0, Math.min(Math.max(0, b.rows - s), Math.round(y)))
  };
}
/* ---- Reserved slots: strict shapes --------------------------------
   Fog / templates / pings are reserved for features that are not
   built yet, but the slots already exist in map.json — so anything a
   client puts in them must already match the shape those features
   will use. Anything else is dropped, never stored: a bad client
   cannot smuggle arbitrary JSON into the shared file through them. */
function sanitizeFogRevealed(list) {
  if (!Array.isArray(list)) return [];
  var out = [];
  list.slice(0, 100).forEach(function (r) {
    if (!r || typeof r !== "object" || !r.id) return;
    if (r.shape !== "rect" && r.shape !== "polygon") return;
    if (!Array.isArray(r.points)) return;
    var pts = r.points.slice(0, 64).map(function (p) {
      if (!Array.isArray(p) || p.length < 2) return null;
      var x = +p[0], y = +p[1];
      if (!isFinite(x) || !isFinite(y)) return null;
      return [Math.max(0, Math.min(MAP_MAX_COORD, x)), Math.max(0, Math.min(MAP_MAX_COORD, y))];
    }).filter(function (p) { return p !== null; });
    if (r.shape === "polygon" && pts.length < 3) return;
    if (r.shape === "rect" && pts.length < 2) return;
    out.push({ id: String(r.id).slice(0, 80), shape: r.shape, points: pts });
  });
  return out;
}
function sanitizeTemplates(list) {
  if (!Array.isArray(list)) return [];
  var out = [];
  list.slice(0, 50).forEach(function (t) {
    if (!t || typeof t !== "object" || !t.id) return;
    if (t.kind !== "circle" && t.kind !== "cone" && t.kind !== "line") return;
    if (!t.origin || typeof t.origin !== "object") return;
    var ox = +t.origin.x, oy = +t.origin.y;
    if (!isFinite(ox) || !isFinite(oy)) return;
    var size = +t.size;
    if (!isFinite(size) || size < 1 || size > 60) return;
    var rot = +t.rotation || 0;
    if (!isFinite(rot)) rot = 0;
    out.push({
      id: String(t.id).slice(0, 80), kind: t.kind,
      origin: { x: Math.max(0, Math.min(MAP_MAX_COORD, ox)), y: Math.max(0, Math.min(MAP_MAX_COORD, oy)) },
      size: size, rotation: Math.max(0, Math.min(360, rot)),
      color: String(t.color || "").slice(0, 32),
      by: t.by ? String(t.by).slice(0, 80) : null
    });
  });
  return out;
}
function sanitizePings(list) {
  if (!Array.isArray(list)) return [];
  var out = [];
  list.slice(0, 50).forEach(function (p) {
    if (!p || typeof p !== "object" || !p.id) return;
    var x = +p.x, y = +p.y;
    if (!isFinite(x) || !isFinite(y)) return;
    out.push({
      id: String(p.id).slice(0, 80),
      x: Math.max(0, Math.min(MAP_MAX_COORD, x)), y: Math.max(0, Math.min(MAP_MAX_COORD, y)),
      by: p.by ? String(p.by).slice(0, 80) : null,
      at: p.at ? String(p.at).slice(0, 64) : null,
      expiresAt: p.expiresAt ? String(p.expiresAt).slice(0, 64) : null
    });
  });
  return out;
}
function sanitizeMovedBy(m) {
  if (!m || typeof m !== "object") return null;
  if (!m.visitorId && !m.at) return null;
  return {
    visitorId: m.visitorId ? String(m.visitorId).slice(0, 80) : null,
    at: m.at ? String(m.at).slice(0, 64) : null
  };
}
/* An aura is a named radius ring around a token (issue #23): { name,
   radius (feet), enabled }. The ring's colour is the token's own
   colour — no separate colour field. This mirrors the server's
   sanitizeAura (api/map.js) exactly, so a token shaped here and a
   token read back from the server compare equal: a radius the
   server would clamp, kept unclamped locally, would read as a
   local change on every merge (the PR #33 lesson). */
function sanitizeAura(a) {
  if (!a || typeof a !== "object") return null;
  var radius = +a.radius;
  if (!isFinite(radius)) return null;
  return {
    name: String(a.name || "").slice(0, 80),
    radius: Math.max(5, Math.min(120, Math.round(radius))),
    enabled: !!a.enabled
  };
}
/* Fill in anything an older or hand-made map.json is missing, so the
   renderer never has to guess. Unknown fields are dropped — the shape
   above is the whole of it. */
function ensureMapShape(m) {
  var d = emptyMapState();
  if (!m || typeof m !== "object") return d;
  var out = d;
  out.rev = Math.max(0, +m.rev || 0);
  out.updatedAt = m.updatedAt || null;
  out.name = String(m.name || "").slice(0, 120);
  if (m.map && typeof m.map === "object") {
    if (m.map.image && typeof m.map.image === "object" && m.map.image.url) {
      out.map.image = {
        url: String(m.map.image.url),
        blobKey: m.map.image.blobKey ? String(m.map.image.blobKey) : null,
        width: Math.max(0, +m.map.image.width || 0),
        height: Math.max(0, +m.map.image.height || 0),
        bytes: Math.max(0, +m.map.image.bytes || 0),
        format: String(m.map.image.format || "")
      };
    }
    if (m.map.grid && typeof m.map.grid === "object") {
      var g = m.map.grid;
      out.map.grid = {
        sizePx: Math.max(5, Math.min(400, +g.sizePx || 40)),
        offsetX: Math.max(-2000, Math.min(2000, +g.offsetX || 0)),
        offsetY: Math.max(-2000, Math.min(2000, +g.offsetY || 0)),
        feetPerSquare: Math.max(1, Math.min(100, +g.feetPerSquare || 5)),
        visible: g.visible !== false
      };
    }
  }
  if (Array.isArray(m.tokens)) {
    out.tokens = m.tokens.filter(function (t) { return t && t.id && t.name; }).slice(0, 50).map(function (t) {
      var size = Math.max(1, Math.min(4, Math.floor(+t.size || 1) || 1));
      /* Clamp to the map's real bounds when the image size is known,
         so a token placed beyond the map (e.g. a size-4 token dragged
         to the far edge) comes back into reach instead of vanishing. */
      var clamped = clampTokenPos(t.x, t.y, size, out, 0, 0);
      return {
        id: String(t.id), kind: t.kind === "foe" ? "foe" : "character",
        charId: t.charId ? String(t.charId) : null, foeId: t.foeId ? String(t.foeId) : null,
        name: String(t.name),
        x: clamped.x,
        y: clamped.y,
        size: size,
        color: String(t.color || "#6b5f52"),
        initials: String(t.initials || "").slice(0, 3),
        ownerVisitorId: t.ownerVisitorId ? String(t.ownerVisitorId) : null,
        movedBy: sanitizeMovedBy(t.movedBy),
        hp: (t.hp && typeof t.hp === "object") ? {
          current: Math.max(0, +t.hp.current || 0), max: Math.max(0, +t.hp.max || 0), temp: Math.max(0, +t.hp.temp || 0)
        } : { current: 0, max: 0, temp: 0 },
        ac: (t.ac === null || t.ac === undefined || t.ac === "") ? null : Math.max(0, +t.ac || 0),
        conditions: Array.isArray(t.conditions) ? t.conditions.slice(0, 20).map(String) : [],
        visible: t.visible !== false,
        aura: sanitizeAura(t.aura)
      };
    });
  }
  if (Array.isArray(m.deletedTokens)) {
    out.deletedTokens = m.deletedTokens.filter(function (c) { return c; }).slice(0, 50).map(String);
  }
  /* Reserved slots: strictly shaped (see sanitize* above) — a future
     feature fills them in, but nothing arbitrary can be stored there. */
  if (m.fog && typeof m.fog === "object") out.fog = { enabled: !!m.fog.enabled, revealed: sanitizeFogRevealed(m.fog.revealed) };
  if (m.combat && typeof m.combat === "object") out.combat = {
    linked: !!m.combat.linked, encounterId: m.combat.encounterId ? String(m.combat.encounterId) : null,
    turnTokenId: m.combat.turnTokenId ? String(m.combat.turnTokenId) : null, showHpBars: !!m.combat.showHpBars
  };
  if (Array.isArray(m.templates)) out.templates = sanitizeTemplates(m.templates);
  if (Array.isArray(m.pings)) out.pings = sanitizePings(m.pings);
  if (m.dm && typeof m.dm === "object") out.dm = { visitorId: m.dm.visitorId ? String(m.dm.visitorId) : null, claimedAt: m.dm.claimedAt ? String(m.dm.claimedAt) : null };
  return out;
}
/* ---- Grid maths ---- */
/* Image pixels -> grid squares (fractional). The grid starts at
   (offsetX, offsetY) on the image and each square is sizePx wide. */
function pxToSquares(px, py, grid) {
  return { x: (px - (grid.offsetX || 0)) / (grid.sizePx || 40), y: (py - (grid.offsetY || 0)) / (grid.sizePx || 40) };
}
function squaresToPx(sx, sy, grid) {
  return { x: sx * (grid.sizePx || 40) + (grid.offsetX || 0), y: sy * (grid.sizePx || 40) + (grid.offsetY || 0) };
}
/* Snap a fractional square position to the nearest whole square,
   clamped to the map bounds. */
function snapSquare(x, y) {
  return {
    x: Math.max(0, Math.min(MAP_MAX_COORD, Math.round(x))),
    y: Math.max(0, Math.min(MAP_MAX_COORD, Math.round(y)))
  };
}
/* Calibrate by dragging across a known run of squares: the drag starts
   at image pixel (x0,y0) and ends at (x1,y1), and the player says that
   run was `squares` squares long. sizePx is distance / squares; the
   offset snaps to the drag start so the grid lines up on it. */
function calibrateFromDrag(x0, y0, x1, y1, squares) {
  var n = Math.max(1, +squares || 1);
  var dx = x1 - x0, dy = y1 - y0;
  var dist = Math.sqrt(dx * dx + dy * dy);
  if (dist < 5) return null;
  /* The drag is along one axis in practice (the DM drags across a row
     of squares); use the longer axis so a slightly diagonal drag still
     calibrates cleanly. */
  var sizePx = Math.abs(dx) >= Math.abs(dy) ? Math.abs(dx) / n : Math.abs(dy) / n;
  if (sizePx < 5 || sizePx > 400) return null;
  return { sizePx: Math.round(sizePx * 10) / 10, offsetX: Math.round(x0), offsetY: Math.round(y0) };
}
/* ---- Map image validation (client pre-check) ---- */
/* Type and the 8 MB design limit, checked before any upload. The
   server re-validates from the magic bytes and enforces its own
   ~3 MB decoded cap (Vercel's ~4.5 MB function body limit). */
function mapImageCheck(file) {
  if (!file) return { ok: false, error: "No file chosen" };
  var type = String(file.type || "");
  var name = String(file.name || "");
  var okType = type === "image/jpeg" || type === "image/png" || type === "image/webp" ||
    /\.(jpe?g|png|webp)$/i.test(name);
  if (!okType) return { ok: false, error: "That is not a JPG, PNG or WebP image" };
  if ((+file.size || 0) > 8 * 1024 * 1024) return { ok: false, error: "That image is over 8 MB — shrink it first, or paste an image URL instead" };
  return { ok: true };
}
/* ---- Ruler (local only — never synced) ---- */
/* Straight-line distance between two points in grid squares, in feet,
   rounded to the nearest 5 ft. 5e default: every square costs 5 ft,
   diagonals included — the DM adjudicates the variant rule. */
function rulerFeet(from, to, grid) {
  var dx = (to.x - from.x), dy = (to.y - from.y);
  var squares = Math.sqrt(dx * dx + dy * dy);
  var feet = squares * (grid.feetPerSquare || 5);
  return Math.round(feet / 5) * 5;
}
/* ---- Tokens ---- */
function tokenInitials(name) {
  var parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}
function tokenForCharacter(c, index) {
  return {
    id: "tok-" + uid(), kind: "character", charId: c.id, foeId: null,
    name: c.name, x: (index % 8) * 2, y: Math.floor(index / 8) * 2, size: 1,
    color: MAP_TOKEN_COLORS[index % MAP_TOKEN_COLORS.length],
    initials: tokenInitials(c.name),
    ownerVisitorId: null,
    movedBy: null,
    hp: { current: c.hp.current, max: c.hp.max, temp: c.hp.temp || 0 },
    ac: c.ac, conditions: (c.conditions || []).slice(), visible: true,
    aura: null
  };
}
function tokenByCharId(map, charId) {
  var found = null;
  (map.tokens || []).forEach(function (t) { if (t.charId === charId) found = t; });
  return found;
}
function tokenById(map, id) {
  var found = null;
  (map.tokens || []).forEach(function (t) { if (t.id === id) found = t; });
  return found;
}
/* Make sure every party character has exactly one token. New
   characters get a fresh token (unclaimed, top row); a token whose
   character is gone from the party is kept but unlinked — only the DM
   can drag or delete it. Never touches a token's position or owner.
   A character whose token was deliberately deleted (deletedTokens)
   gets no new token until "Refresh tokens from party" clears the
   list — otherwise a delete would undo itself the next time any
   browser opens the map. */
function syncTokensWithParty(map, characters) {
  var changed = false;
  var ids = {};
  (characters || []).forEach(function (c) { ids[c.id] = true; });
  /* Prune deleted-token records for characters no longer in the
     party — they can never come back, so the record is dead weight. */
  if (Array.isArray(map.deletedTokens) && map.deletedTokens.length) {
    var kept = map.deletedTokens.filter(function (id) { return ids[id]; });
    if (kept.length !== map.deletedTokens.length) { map.deletedTokens = kept; changed = true; }
  }
  (characters || []).forEach(function (c, i) {
    if ((map.deletedTokens || []).indexOf(c.id) !== -1) return;
    if (!tokenByCharId(map, c.id)) {
      var nt = tokenForCharacter(c, i);
      map.tokens.push(nt);
      /* Intent (roadmap item 2): a token created for a party
         character is an explicit addToken, in the canonical
         mapTokenKey form. The creation check (absent locally)
         makes the record exactly-once. */
      if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'addToken', token: (typeof mapTokenKey === 'function') ? mapTokenKey(nt) : nt });
      changed = true;
    }
  });
  return changed;
}
/* Delete one token. A character token's charId is remembered in
   deletedTokens so syncTokensWithParty does not recreate it; an
   unlinked token (character already gone) simply goes away. Returns
   true when a token was removed. */
function deleteToken(map, tokenId) {
  var t = tokenById(map, tokenId);
  if (!t) return false;
  map.tokens = (map.tokens || []).filter(function (x) { return x.id !== tokenId; });
  if (t.kind === "character" && t.charId) {
    if (!Array.isArray(map.deletedTokens)) map.deletedTokens = [];
    if (map.deletedTokens.indexOf(t.charId) === -1) map.deletedTokens.push(t.charId);
  }
  /* Intent: one deleteToken covers both the removal and the
     tombstone — the server's deleteToken tombstones the charId
     too. */
  if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'deleteToken', tokenId: tokenId });
  return true;
}
function isTokenUnlinked(map, token, characters) {
  if (token.kind !== "character" || !token.charId) return false;
  var found = false;
  (characters || []).forEach(function (c) { if (c.id === token.charId) found = true; });
  return !found;
}
/* Refresh the display-only HP / AC / condition copies on each token
   from the party. The party is the only place these are edited; the
   map never writes them back. */
function refreshTokenCopies(map, characters) {
  var byId = {};
  (characters || []).forEach(function (c) { byId[c.id] = c; });
  (map.tokens || []).forEach(function (t) {
    var c = t.charId ? byId[t.charId] : null;
    if (!c) return;
    t.hp = { current: c.hp.current, max: c.hp.max, temp: c.hp.temp || 0 };
    t.ac = c.ac;
    t.conditions = (c.conditions || []).slice();
    /* Intent: the token's hp / ac / conditions are local display
       copies only (never synced — the diff never sent them either).
       Only a NAME change is a server write, recorded once per
       rename (including a rename adopted from another browser on
       the next render — the first render sets the name, so later
       renders record nothing). */
    if (t.name !== c.name) {
      t.name = c.name;
      if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'updateToken', tokenId: t.id, fields: { name: c.name } });
    }
  });
}
/* ---- Ownership (no logins — a social contract, enforced in the UI) ---- */
function canDragToken(map, token, visitorId, isDm, characters) {
  if (!token) return false;
  if (isDm) return true;
  if (isTokenUnlinked(map, token, characters)) return false;
  if (!visitorId) return false;
  return token.ownerVisitorId === visitorId;
}
/* First claim wins. Returns {ok} or {ok:false, reason:"claimed",
   owner: <visitor id>} when another browser already holds the token. */
function claimToken(map, charId, visitorId) {
  var t = tokenByCharId(map, charId);
  if (!t) return { ok: false, reason: "no-token" };
  if (t.ownerVisitorId && t.ownerVisitorId !== visitorId) return { ok: false, reason: "claimed", owner: t.ownerVisitorId };
  t.ownerVisitorId = visitorId;
  /* Intent: a successful claim is an explicit claimToken. A refused
     claim (already owned by someone else) records nothing — the
     Take-over path records a forced claim instead. */
  if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'claimToken', tokenId: t.id, ownerVisitorId: visitorId });
  return { ok: true };
}
function releaseToken(map, tokenId) {
  var t = tokenById(map, tokenId);
  if (!t) return false;
  var wasOwner = t.ownerVisitorId;
  t.ownerVisitorId = null;
  /* Intent: a release is an explicit releaseClaim, carrying the
     owner it is releasing. Releasing an unowned token records
     nothing (the server requires a non-empty owner). */
  if (typeof recordMapIntent === 'function' && wasOwner) recordMapIntent({ op: 'releaseClaim', tokenId: tokenId, ownerVisitorId: wasOwner });
  return true;
}
/* One character per browser: the tokens this visitor already owns,
   and releasing all of them except one character's. Claiming a new
   character is switching characters — the old claim goes with it,
   so a browser can never accumulate claims and lock others out. */
function tokensOwnedBy(map, visitorId) {
  if (!visitorId) return [];
  return (map.tokens || []).filter(function (t) { return t.ownerVisitorId === visitorId; });
}
function releaseTokensOwnedBy(map, visitorId, exceptCharId) {
  var released = 0;
  (map.tokens || []).forEach(function (t) {
    if (t.ownerVisitorId === visitorId && t.charId !== exceptCharId) {
      t.ownerVisitorId = null; released++;
      if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'releaseClaim', tokenId: t.id, ownerVisitorId: visitorId });
    }
  });
  return released;
}
/* Signature of the shared state, for change detection on poll: the
   same idea as combatSig — if the signature is unchanged, a poll
   result is the state we already have. */
function mapSig(m) {
  var toks = (m.tokens || []).map(function (t) {
    return [t.id, t.charId, t.name, t.x, t.y, t.size, t.ownerVisitorId, t.hp ? (t.hp.current + "/" + t.hp.max) : "", t.ac];
  });
  var img = m.map && m.map.image ? m.map.image.url : null;
  var g = (m.map && m.map.grid) || {};
  return JSON.stringify([m.name, img, g.sizePx, g.offsetX, g.offsetY, g.feetPerSquare, !!g.visible, toks, m.rev]);
}
