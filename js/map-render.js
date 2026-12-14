"use strict";
/* ============ Battle map — the Maps view ============
   Renders the map image, grid overlay, tokens and ruler; handles
   pan/zoom, token dragging, grid calibration, image upload / paste
   URL, identity claiming and the DM toggle. One map, two render paths
   (DM view / player view) from the same shared state — today, with
   fog of war off, both paths render the same full map; the split
   exists so fog later is a change inside the player path, not a fork
   of the renderer.
   Token ownership is enforced IN THE UI ONLY (no logins — see the
   design §4.3). The sheet says so on screen, so nobody mistakes it
   for security.
   Ruler measurements are LOCAL ONLY (Paul, 28 Nov 2026): they live
   in this browser's memory, are never written to map.json, and no
   other browser ever sees them.
   Pan/zoom are per-browser (localStorage dnd-map-view-v1) and never
   synced — each player views the map at their own zoom. Pan is
   clamped so the map can never be lost off-screen, and Reset view
   always brings it back.
   Live dragging is OFF in this build (poll transport): a token drag
   moves the token on your screen immediately, and other browsers see
   the snapped position on their next poll, within ~4 seconds. The
   status line says so honestly.
   A drag survives a re-render (28 Nov 2026 fix): drag state lives
   outside the re-rendered DOM, pointer handlers are bound on window
   as well as on the token, and poll renders / remote-state applies
   are deferred until the drag ends (see js/map-sync.js).
   One character per browser (DM excepted): claiming a character
   releases any token this browser already held, and "Play a
   different character" releases the old claim.
   A pasted image URL is probed in this browser before the party is
   told it is set — a link that cannot be loaded as an image gets a
   clear error, never a false success toast (28 Nov 2026 live proof). */
var mapView = false;
var mapRulerOn = false;
var mapRulerFrom = null;
var mapRulerTo = null;
/* Move-distance rings (issue #26): like the ruler, a per-browser
   view toggle — local only, never written to map.json, no other
   browser ever sees them. When on, each of your character tokens
   shows a ring for how far its character can move, from the linked
   character's speed — only your own tokens, never another player's
   (DM feedback, 14 Dec 2026). */
var mapMoveRingOn = false;
var mapCalibrating = false;
var mapCalDrag = null;
var mapDrag = null;
var mapPan = null;
var mapWorldSize = { w: 1200, h: 900 };
/* The last image URL that failed to display, so the "couldn't be
   displayed" toast fires once per broken link instead of on every
   re-render (the img element is rebuilt on each render). */
var mapImageFailedUrl = null;
/* True while the user is dragging a token, panning, or calibrating:
   the sync layer (js/map-sync.js) defers re-renders and remote-state
   applies while this is true, so a poll can never yank the map
   out from under a drag. */
function mapInteractionActive() { return !!(mapDrag || mapPan || mapCalDrag); }
function mapVisitorId() {
  try { if (window.DND_VISITS && window.DND_VISITS.id) return window.DND_VISITS.id(); } catch (e) {}
  return lsGet(STORAGE_KEYS.visitor);
}
function mapIdentity() { return lsGetJSON(STORAGE_KEYS.mapIdentity); }
function mapSetIdentity(charId, name) {
  if (charId) lsSetJSON(STORAGE_KEYS.mapIdentity, { charId: charId, name: name, chosenAt: new Date().toISOString() });
  else { try { localStorage.removeItem(STORAGE_KEYS.mapIdentity); } catch (e) {} }
}
function mapIsDm() { return lsGet(STORAGE_KEYS.mapDm) === "1"; }
function mapSetDm(on) {
  lsSet(STORAGE_KEYS.mapDm, on ? "1" : "0");
  if (on) {
    var v = mapVisitorId();
    if (v && (!map.dm || map.dm.visitorId !== v)) {
      map.dm = { visitorId: v, claimedAt: new Date().toISOString() };
      /* Intent: becoming the DM is an explicit setDm. Turning the
         DM flag off changes only this browser's localStorage. */
      if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'setDm', dm: map.dm });
      mapMutate();
    }
  }
  renderMap();
}
/* Clamp a view so the map can never be lost off-screen: while the
   world is bigger than the canvas, the pan may range from (canvas -
   world) to 0; while it is smaller, the world is centred. Applied
   both on save and on read, so a stale stored view is corrected. */
function mapClampView(v) {
  var z = v.zoom || 1;
  var w = mapWorldSize.w * z, h = mapWorldSize.h * z;
  var r = mapCanvasRect();
  var cw = (r && r.width) || mapWorldSize.w, ch = (r && r.height) || mapWorldSize.h;
  if (w >= cw) v.panX = Math.max(cw - w, Math.min(0, v.panX));
  else v.panX = (cw - w) / 2;
  if (h >= ch) v.panY = Math.max(ch - h, Math.min(0, v.panY));
  else v.panY = (ch - h) / 2;
  return v;
}
function mapViewState() {
  var v = lsGetJSON(STORAGE_KEYS.mapView);
  var out = (v && typeof v === "object")
    ? { zoom: Math.max(0.4, Math.min(3, +v.zoom || 1)), panX: +v.panX || 0, panY: +v.panY || 0 }
    : { zoom: 1, panX: 0, panY: 0 };
  return mapClampView(out);
}
function mapSaveViewState(v) { lsSetJSON(STORAGE_KEYS.mapView, mapClampView(v)); }
function openMap() {
  mapView = true;
  dmView = false;
  state.activeId = null;
  save();
  /* Make sure every party character has a token. The first browser to
     open the map creates the missing ones (unclaimed); everyone else
     sees them on the next poll. Gated on mapInitDone (sync review F5):
     before the first successful server read, this browser does not
     know which tokens already exist, and creating them from a stale
     local copy would resurrect deleted tokens. If the map is opened
     while init is still in flight, mapInit creates the tokens once it
     lands (mapSyncTokensIfOpen). */
  if (typeof mapInitDone !== "undefined" && mapInitDone) {
    if (syncTokensWithParty(map, state.characters)) mapMutate();
  }
  refreshTokenCopies(map, state.characters);
  renderMap();
  startMapPoller();
}
function exitMap() { mapView = false; renderRoster(); }
/* Hide the map view when a sheet or the roster renders (opening a
   sheet, the Roster button, cloud init) — the same wrapping pattern
   js/cloud.js uses for save/saveCombat, so js/render.js stays
   untouched. While the map is open, a combat refresh must NOT yank
   the player out of the map: refreshCombat re-renders the map
   (token HP copies refresh) instead. */
var origRenderRoster = renderRoster;
renderRoster = function () {
  mapView = false;
  var el = $("viewMap"); if (el) el.style.display = "none";
  origRenderRoster();
};
var origRenderSheet = renderSheet;
renderSheet = function () {
  mapView = false;
  var el = $("viewMap"); if (el) el.style.display = "none";
  origRenderSheet();
};
var origRefreshCombat = refreshCombat;
refreshCombat = function () {
  /* Deferred through requestMapRender, so a combat change arriving
     mid-drag does not rebuild the map under the pointer. */
  if (mapView) { refreshTokenCopies(map, state.characters); requestMapRender(); return; }
  origRefreshCombat();
};
/* ---- Coordinate conversion ---- */
/* Screen (client) point -> image pixel point, through the current
   pan/zoom. Guarded for the test harness, whose minimal DOM has no
   getBoundingClientRect: fall back to a 0,0 origin. */
function mapCanvasRect() {
  var c = $("mapCanvas");
  if (c && typeof c.getBoundingClientRect === "function") {
    try { var r = c.getBoundingClientRect(); if (r && typeof r.left === "number") return r; } catch (e) {}
  }
  return { left: 0, top: 0, width: mapWorldSize.w, height: mapWorldSize.h };
}
function mapEventToImagePx(e) {
  var r = mapCanvasRect();
  var v = mapViewState();
  return {
    x: (e.clientX - r.left - v.panX) / v.zoom,
    y: (e.clientY - r.top - v.panY) / v.zoom
  };
}
function mapEventToSquares(e) {
  var p = mapEventToImagePx(e);
  return pxToSquares(p.x, p.y, map.map.grid);
}
function mapApplyWorldTransform() {
  var w = $("mapWorld"); if (!w) return;
  var v = mapViewState();
  w.style.transform = "translate(" + v.panX + "px," + v.panY + "px) scale(" + v.zoom + ")";
  var z = $("mapZoomLabel"); if (z) z.textContent = Math.round(v.zoom * 100) + "%";
}
function mapSetZoom(z) {
  var v = mapViewState();
  v.zoom = Math.max(0.4, Math.min(3, z));
  mapSaveViewState(v);
  mapApplyWorldTransform();
}
/* ---- Image upload (DM) ---- */
/* Client pre-check lives in js/map.js (mapImageCheck: type + 8 MB).
   The server re-validates from the magic bytes and enforces its own
   ~3 MB decoded cap (Vercel's ~4.5 MB function body limit). */
function mapDeleteImageBlob(blobKey) {
  if (!blobKey) return Promise.resolve();
  return fetch("/api/map-image", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "delete", blobKey: blobKey })
  }).catch(function () {});
}
function mapUploadDataUrl(dataUrl, width, height) {
  return fetch("/api/map-image", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "upload", dataUrl: dataUrl, width: width, height: height })
  }).then(function (r) { return r.json(); });
}
/* Downscale in the browser when the image is bigger than the
   recommended size (3000 px long edge) or the data URL is large:
   a 12 MB phone photo becomes a ~2 MB map instead of an error. */
function mapMaybeDownscale(dataUrl, width, height, done) {
  var big = width > 3000 || height > 3000 || dataUrl.length > 2600000;
  if (!big || typeof document === "undefined" || typeof Image === "undefined") { done(dataUrl, width, height); return; }
  var img = new Image();
  img.onload = function () {
    var scale = Math.min(1, 3000 / Math.max(img.naturalWidth, img.naturalHeight));
    var canvas = document.createElement("canvas");
    if (!canvas || typeof canvas.getContext !== "function") { done(dataUrl, width, height); return; }
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    var ctx = canvas.getContext("2d");
    if (!ctx) { done(dataUrl, width, height); return; }
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    var out = canvas.toDataURL("image/jpeg", 0.85);
    done(out, canvas.width, canvas.height);
  };
  img.onerror = function () { done(dataUrl, width, height); };
  img.src = dataUrl;
}
function handleMapImageFile(file) {
  var check = mapImageCheck(file);
  if (!check.ok) { showToast("Map image", "—", check.error, ""); return; }
  if (typeof FileReader === "undefined") { showToast("Map image", "—", "This browser cannot read the file — paste an image URL instead", ""); return; }
  var reader = new FileReader();
  reader.onload = function () {
    var dataUrl = reader.result;
    if (typeof Image === "undefined") { mapFinishUpload(dataUrl, 0, 0); return; }
    var probe = new Image();
    probe.onload = function () { mapMaybeDownscale(dataUrl, probe.naturalWidth, probe.naturalHeight, mapFinishUpload); };
    probe.onerror = function () { mapFinishUpload(dataUrl, 0, 0); };
    probe.src = dataUrl;
  };
  reader.onerror = function () { showToast("Map image", "—", "Couldn't read that file", ""); };
  reader.readAsDataURL(file);
}
function mapFinishUpload(dataUrl, width, height) {
  var oldKey = map.map.image && map.map.image.blobKey;
  mapUploadDataUrl(dataUrl, width, height).then(function (j) {
    if (!j || !j.ok) {
      showToast("Map image", "—", (j && (j.detail || j.error)) || "Upload failed", "");
      renderMap();
      return;
    }
    var img = { url: j.url, blobKey: j.blobKey, width: j.width || width, height: j.height || height, bytes: j.bytes || 0, format: j.format || "" };
    /* Intent: the new image is an explicit setImage. Record FIRST: a
       URL the validator drops is not set locally either, or the sheet
       would show an image the cloud never holds behind a "whole
       party can see it now" toast — that is exactly what happened
       on 9 Dec 2026, when the PR #14 proxy URL was dropped at
       record time and the upload only ever showed in the
       uploader's browser. */
    if (typeof recordMapIntent === 'function' && !recordMapIntent({ op: 'setImage', image: img })) {
      /* The blob was just uploaded but the image will never be
         used: delete it so a dropped intent does not leave an
         orphan in the store (review 6260740106, optional point). */
      if (j.blobKey) mapDeleteImageBlob(j.blobKey);
      showToast("Map image", "—", "Upload saved but the map couldn't be updated — try again", "");
      renderMap();
      return;
    }
    if (oldKey) mapDeleteImageBlob(oldKey);
    map.map.image = img;
    if (j.width) mapWorldSize = { w: j.width, h: j.height };
    mapMutate();
    renderMap();
    showToast("Map image uploaded", "—", "The whole party can see it now", "");
  }).catch(function () {
    showToast("Map image", "—", "Upload failed — check your connection and try again", "");
  });
}
/* Paste an image URL (DM). Two guards that the 28 Nov 2026 live
   proof showed were missing: (1) a link that plainly is not an image
   (ends in .html, .pdf, …) is rejected with a clear error instead of
   being accepted; (2) the link is PROBED in this browser before the
   party is told it is set — if it cannot be loaded and decoded, the
   error says so instead of a false "Map image set" toast. A bare
   path with no recognisable extension is still allowed: the probe
   is the judge for those. Browsers without Image (the test harness)
   take the old path — the probe is exercised in a real browser. */
function mapUseImageUrl(url) {
  url = String(url || "").trim();
  if (!/^https:\/\//.test(url)) { showToast("Image URL", "—", "Paste a full https:// image link", ""); return; }
  var path = url.split(/[?#]/)[0];
  var ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  var knownExts = ["jpg", "jpeg", "png", "webp", "gif"];
  if (path.lastIndexOf(".") > path.lastIndexOf("/") && knownExts.indexOf(ext) === -1) {
    showToast("Image URL", "—", "That link doesn't look like a direct image link — it ends in ." + ext + ". Paste a JPG, PNG or WebP link.", "");
    return;
  }
  if (typeof Image !== "undefined") {
    var probe = new Image();
    probe.onload = function () { mapSetImageUrl(url, probe.naturalWidth, probe.naturalHeight); };
    probe.onerror = function () { showToast("Image URL", "—", "That link couldn't be loaded as an image — check it is a direct image link (JPG, PNG or WebP) and the site allows it to be embedded", ""); };
    probe.src = url;
    return;
  }
  mapSetImageUrl(url, 0, 0);
}
function mapSetImageUrl(url, width, height) {
  var oldKey = map.map.image && map.map.image.blobKey;
  var img = { url: url, blobKey: null, width: width || 0, height: height || 0, bytes: 0, format: "" };
  /* Intent: the new image is an explicit setImage. Record FIRST: a
     URL the server would reject (e.g. one with a space) is dropped
     at record time — do not set it locally either, or the sheet
     would show an image the cloud never holds behind a "whole
     party can see it now" toast. */
  if (typeof recordMapIntent === 'function' && !recordMapIntent({ op: 'setImage', image: img })) {
    showToast("Image URL", "—", "That link isn't a usable image URL — check for spaces, and use a full https:// link.", "");
    return;
  }
  if (oldKey) mapDeleteImageBlob(oldKey);
  map.map.image = img;
  mapWorldSize = { w: width || 1200, h: height || 900 };
  mapMutate();
  renderMap();
  showToast("Map image set", "—", "The whole party can see it now", "");
}
/* ---- Render ---- */
function renderMap() {
  var el = $("viewMap"); if (!el) return;
  applyFightMode();
  $("viewRoster").style.display = "none"; $("viewSheet").style.display = "none"; $("viewDM").style.display = "none";
  var refEl = $("viewRef"); if (refEl) refEl.style.display = "none";
  el.style.display = "";
  refreshTokenCopies(map, state.characters);
  var isDm = mapIsDm();
  var ident = mapIdentity();
  var myCharId = ident ? ident.charId : null;
  var vid = mapVisitorId();
  var transport = createRealtime();
  var liveLabel = transport.status().label;
  var img = map.map.image;
  if (img && img.width && img.height) mapWorldSize = { w: img.width, h: img.height };
  var grid = map.map.grid;
  var h = "<h1 class='display' style='font-size:26px;margin:0 0 4px'>🗺 Battle Map" + (map.name ? " — " + esc(map.name) : "") + "</h1>" +
  "<p class='muted' style='margin:0 0 6px'>" + (isDm ? "DM view — you can move any token, upload the map and calibrate the grid." : "Player view — you can move your own token and measure with the ruler.") + "</p>" +
  "<p class='muted small-txt map-sync-status' style='margin:0 0 4px'>" + esc(window.__mapSyncText || "") + "</p>" +
  "<p class='muted small-txt' style='margin:0 0 4px'>" + esc(liveLabel) + "</p>" +
  "<p class='muted small-txt' style='margin:0 0 14px'>Token ownership is enforced in this browser only — there are no accounts. Anyone with this link could move any token from their browser's developer tools, so this is a table agreement, not security.</p>" +
  "<div style='display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:12px'>" +
  "<button class='small' id='mapBack'>← Back to roster</button>" +
  "<button class='small' id='mapRulerToggle'>" + (mapRulerOn ? "📏 Ruler: on — tap two points" : "📏 Ruler") + "</button>" +
  "<button class='small' id='mapMoveToggle'>" + (mapMoveRingOn ? "🚶 Move: on" : "🚶 Move distance") + "</button>" +
  "<button class='small' id='mapZoomOut' aria-label='Zoom out'>−</button><span class='small-txt' id='mapZoomLabel'>" + Math.round(mapViewState().zoom * 100) + "%</span><button class='small' id='mapZoomIn' aria-label='Zoom in'>+</button>" +
  "<button class='small' id='mapZoomReset'>Reset view</button>" +
  "<button class='small' id='mapGridToggle'>" + (grid.visible ? "Grid: on" : "Grid: off") + "</button>" +
  "<button class='small' id='mapDmToggle'>" + (isDm ? "★ I am the DM (on)" : "I am the DM") + "</button>" +
  (isDm ? "<button class='small' id='mapCalibrate'>Calibrate grid</button>" +
    "<button class='small' id='mapRefreshTokens'>Refresh tokens from party</button>" +
    "<button class='small danger' id='mapDelete'>Delete map</button>" : "") +
  "</div>";
  /* The claim this browser holds, derived from the SERVER token owner
     on every render. Two states exist and they used to disagree on
     screen: the picker choice ("I am X", localStorage, this browser
     only) and the token owner (map.json, the shared truth). If the
     token for the character I picked is owned by another browser, the
     panel says so and offers the Re-claim — it never says "You are
     playing X" while the server says someone else holds X, and a
     released claim stops showing as lost on the next render (29 Nov
     2026 live proof: the claim line kept disagreeing with the map
     after a release). mapClaimLost (js/map-sync.js) is now only the
     one-time toast trigger; what renders here is the live state. */
  var myToken = myCharId ? tokenByCharId(map, myCharId) : null;
  var lostClaim = (myToken && myToken.ownerVisitorId && myToken.ownerVisitorId !== vid)
    ? { charId: myCharId, name: ident.name || myToken.name || "", owner: myToken.ownerVisitorId }
    : null;
  /* Identity: which character are you? */
  h += "<div class='panel' style='margin-bottom:12px'><h2 style='margin:0 0 6px'>Which character are you?</h2>" +
  "<p class='small-txt muted' style='margin:0 0 8px'>Pick your character and you can drag their token. First claim wins — if someone else already claimed them on another browser, you can take over, or ask the DM to release the claim.</p>" +
  "<div style='display:flex;gap:8px;flex-wrap:wrap;align-items:center'>" +
  "<select id='mapIdentityPick' style='flex:2;min-width:160px'>" +
  "<option value=''>— Choose a character —</option>" +
  state.characters.map(function (c) {
    var t = tokenByCharId(map, c.id);
    var claimed = t && t.ownerVisitorId && t.ownerVisitorId !== vid;
    return "<option value='" + c.id + "'" + (myCharId === c.id ? " selected" : "") + ">" + esc(c.name) + (claimed ? " (played on another browser)" : "") + "</option>";
  }).join("") + "</select>" +
  "<button class='small primary' id='mapClaimBtn'>I am this character</button>" +
  (myCharId ? "<button class='small' id='mapUnclaimBtn'>Play a different character</button>" : "") +
  "</div>" +
  (myCharId ? (lostClaim
    ? "<p class='small-txt' style='margin:8px 0 0'>You picked <strong>" + esc(ident.name || "") + "</strong>, but they are now played on another browser — Re-claim them below.</p>"
    : "<p class='small-txt' style='margin:8px 0 0'>You are playing <strong>" + esc(ident.name || "") + "</strong> on this browser.</p>") : "") +
  "</div>";
  /* A claim this browser lost to another browser (live server state,
     see above): say so and offer the Re-claim, instead of a silent
     refusal on the next drag. */
  if (lostClaim) {
    h += "<div class='panel' style='margin-bottom:12px'><p class='small-txt' style='margin:0 0 8px'><strong>" + esc(lostClaim.name) + "</strong> is now played on another browser — your claim was taken over there.</p>" +
      "<button class='small primary' id='mapReclaimBtn'>Re-claim " + esc(lostClaim.name) + "</button></div>";
  }
  /* DM: map name + grid numbers + image URL + claims panel. */
  if (isDm) {
    h += "<div class='panel' style='margin-bottom:12px'><h2 style='margin:0 0 6px'>Map setup</h2>" +
    "<div style='display:flex;gap:8px;flex-wrap:wrap;align-items:center'>" +
    "<label class='small-txt'>Map name <input id='mapNameInput' value='" + esc(map.name || "") + "' placeholder='e.g. Tavern Brawl' style='min-width:160px'></label>" +
    "<label class='small-txt'>Grid size (px) <input id='mapGridSize' type='number' value='" + grid.sizePx + "' min='5' max='400' style='max-width:90px'></label>" +
    "<label class='small-txt'>Offset X <input id='mapGridOffX' type='number' value='" + grid.offsetX + "' style='max-width:90px'></label>" +
    "<label class='small-txt'>Offset Y <input id='mapGridOffY' type='number' value='" + grid.offsetY + "' style='max-width:90px'></label>" +
    "<label class='small-txt'>Feet / square <input id='mapGridFeet' type='number' value='" + grid.feetPerSquare + "' min='1' max='100' style='max-width:80px'></label>" +
    "</div>" +
    "<div style='display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px'>" +
    "<button class='small' id='mapUpload'>⬆ Upload map image</button>" +
    "<input id='mapImageUrlInput' placeholder='Or paste an image URL — https://…' style='flex:2;min-width:200px'>" +
    "<button class='small' id='mapImageUrlBtn'>Use image URL</button></div>" +
    "<p class='small-txt muted' style='margin:8px 0 0'>Uploaded images are stored privately and served through this site (anyone with the link can view the image; nobody can list them). Max 8 MB, JPG / PNG / WebP — bigger images are shrunk in your browser first. A Foundry scene image works: export it from Foundry and upload it here.</p>";
    if (mapCalibrating) {
      h += "<div class='map-calibrate-box'><p class='small-txt' style='margin:0 0 8px'><strong>Calibrating:</strong> drag across a known run of squares on the map (e.g. from one grid intersection across 10 squares), then tell me how many squares that was.</p>" +
      "<div style='display:flex;gap:8px;flex-wrap:wrap;align-items:center'>" +
      "<label class='small-txt'>Squares crossed <input id='mapCalSquares' type='number' value='10' min='1' max='100' style='max-width:80px'></label>" +
      "<button class='small primary' id='mapCalApply'>Apply calibration</button>" +
      "<button class='small' id='mapCalCancel'>Cancel</button></div></div>";
    }
    h += "<h3 class='mt'>Token claims</h3>";
    if (!map.tokens.length) h += "<p class='small-txt muted'>No tokens yet — open the map with a party and tokens are created automatically.</p>";
    else {
      h += "<div class='map-claims'>" + map.tokens.map(function (t) {
        var owner = t.ownerVisitorId ? (t.ownerVisitorId === vid ? "you (this browser)" : "another browser (" + esc(String(t.ownerVisitorId).slice(0, 12)) + "…)") : "unclaimed";
        var moved = t.movedBy && t.movedBy.visitorId ? " <span class='small-txt muted'>last moved by " + (t.movedBy.visitorId === vid ? "you" : "another browser") + "</span>" : "";
        return "<div class='map-claim-row'><span><strong>" + esc(t.name) + "</strong> <span class='small-txt muted'>" + owner + "</span>" + moved + "</span>" +
          (t.ownerVisitorId ? "<button class='small' data-map-release='" + t.id + "'>Release claim</button>" : "") +
          "<button class='small' data-map-del-token='" + t.id + "'>Delete token</button></div>" +
          mapAuraRowHtml(t);
      }).join("") + "</div>";
    }
    h += "</div>";
  }
  /* The map itself. */
  if (!img) {
    h += "<div class='empty'><h2 class='display'>No map yet</h2><p class='muted'>" +
      (isDm ? "Upload a map image, or paste an image URL, to get started. A Foundry scene image works well." : "The DM hasn't put a map up yet — ask them to upload one.") +
      "</p></div>";
  } else {
    var gw = mapWorldSize.w, gh = mapWorldSize.h;
    h += "<div class='map-canvas' id='mapCanvas' style='height:min(68vh,640px)'><div class='map-world' id='mapWorld' style='width:" + gw + "px;height:" + gh + "px'>" +
      "<img class='map-img' id='mapImg' src='" + esc(img.url) + "' alt='Battle map' draggable='false'>" +
      (grid.visible ? "<div class='map-grid' style='width:" + gw + "px;height:" + gh + "px;background-size:" + grid.sizePx + "px " + grid.sizePx + "px;background-position:" + grid.offsetX + "px " + grid.offsetY + "px'></div>" : "") +
      "<svg class='map-ruler-svg' id='mapRulerSvg' width='" + gw + "' height='" + gh + "'></svg>" +
      map.tokens.map(function (t) { return mapTokenHtml(t, isDm, vid); }).join("") +
      "</div></div>" +
      "<p class='small-txt muted' style='margin:8px 0 0'>Drag your token to move it (it snaps to a square when you let go). Drag empty map to pan. " +
      (mapRulerOn ? "Ruler is on: tap two points to measure. The ruler is local only — only you see it. " : "") +
      (mapMoveRingOn ? "Move distance is on: each of your tokens shows how far its character can move. Local only — only you see the rings." : "") + "</p>";
  }
  el.innerHTML = h;
  mapApplyWorldTransform();
  mapDrawRuler();
  /* Wire up. */
  var b = $("mapBack"); if (b) b.onclick = function () { exitMap(); };
  var rt = $("mapRulerToggle"); if (rt) rt.onclick = function () { mapRulerOn = !mapRulerOn; mapRulerFrom = null; mapRulerTo = null; renderMap(); };
  /* Move-distance toggle (issue #26): local view state only, like
     the ruler — no intent is recorded, nothing is written to the
     shared map, and the ring is re-derived from the party doc on
     every render. */
  var mt = $("mapMoveToggle"); if (mt) mt.onclick = function () { mapMoveRingOn = !mapMoveRingOn; renderMap(); };
  var zo = $("mapZoomOut"); if (zo) zo.onclick = function () { mapSetZoom(mapViewState().zoom / 1.25); };
  var zi = $("mapZoomIn"); if (zi) zi.onclick = function () { mapSetZoom(mapViewState().zoom * 1.25); };
  var zr = $("mapZoomReset"); if (zr) zr.onclick = function () { mapSaveViewState({ zoom: 1, panX: 0, panY: 0 }); mapApplyWorldTransform(); };
  var gt = $("mapGridToggle"); if (gt) gt.onclick = function () { map.map.grid.visible = !map.map.grid.visible; /* Intent: the grid toggle is an explicit setGrid with the whole grid. */ if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'setGrid', grid: map.map.grid }); mapMutate(); renderMap(); };
  var dt = $("mapDmToggle"); if (dt) dt.onclick = function () { mapSetDm(!mapIsDm()); };
  var cb = $("mapClaimBtn"); if (cb) cb.onclick = function () { mapClaimFromPicker(false); };
  var rb = $("mapReclaimBtn"); if (rb) rb.onclick = function () {
    var pick = $("mapIdentityPick");
    if (pick && lostClaim) pick.value = lostClaim.charId;
    mapClaimFromPicker(true);
  };
  var ub = $("mapUnclaimBtn"); if (ub) ub.onclick = function () {
    /* Switching characters releases the old claim, so this browser
       never holds a token it no longer plays. */
    var prev = mapIdentity();
    if (prev && prev.charId) {
      var t = tokenByCharId(map, prev.charId);
      if (t && t.ownerVisitorId === mapVisitorId()) {
        /* Intent: releasing my own claim is an explicit releaseClaim. */
        if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'releaseClaim', tokenId: t.id, ownerVisitorId: mapVisitorId() });
        t.ownerVisitorId = null; mapMutate();
      }
    }
    mapSetIdentity(null); renderMap();
  };
  var imgEl = $("mapImg");
  if (imgEl) {
    imgEl.addEventListener("load", function () {
      mapImageFailedUrl = null;
      if (imgEl.naturalWidth && imgEl.naturalHeight) {
        /* Only re-render when the world size actually changed. Without
           the guard this loops forever: every render creates a new
           img, its (cached) load fires, and the handler renders
           again — detaching the token, the inputs, everything under
           the user's pointer. With the guard the first load settles
           the size and the view goes quiet. */
        if (mapWorldSize.w !== imgEl.naturalWidth || mapWorldSize.h !== imgEl.naturalHeight) {
          mapWorldSize = { w: imgEl.naturalWidth, h: imgEl.naturalHeight };
          var w = $("mapWorld"); if (w) { w.style.width = mapWorldSize.w + "px"; w.style.height = mapWorldSize.h + "px"; }
          renderMap();
        }
      }
    });
    /* A map image that cannot be displayed (broken link, wrong file)
       must say so — the 28 Nov 2026 proof showed a dark grid with a
       broken-image icon and no explanation. Once per URL: the img
       element is rebuilt on every render, so without the guard the
       toast would repeat forever. */
    imgEl.addEventListener("error", function () {
      var u = (map.map.image && map.map.image.url) || "";
      if (u && u !== mapImageFailedUrl) {
        mapImageFailedUrl = u;
        showToast("Map image", "—", "That map image couldn't be displayed — the link may be broken or the file isn't an image. Ask the DM to upload a new one.", "");
      }
    });
  }
  if (isDm) {
    var cal = $("mapCalibrate"); if (cal) cal.onclick = function () { mapCalibrating = !mapCalibrating; mapCalDrag = null; renderMap(); };
    var up = $("mapUpload"); if (up) up.onclick = function () { var f = $("fileMapImage"); if (f) f.click(); };
    var rft = $("mapRefreshTokens"); if (rft) rft.onclick = function () {
      /* Clearing deletedTokens brings back any token a player
         deliberately deleted — that is the way to undo a delete. */
      var hadDeleted = (map.deletedTokens || []).length;
      /* Intent: clearing the deleted-token list is an explicit
         clearDeletedTokens, recorded BEFORE the token creations
         below — the server rejects an addToken for a tombstoned
         charId, so the clear must precede the adds in the batch. */
      if (hadDeleted && typeof recordMapIntent === 'function') recordMapIntent({ op: 'clearDeletedTokens' });
      map.deletedTokens = [];
      var changed = syncTokensWithParty(map, state.characters);
      refreshTokenCopies(map, state.characters);
      if (changed || hadDeleted) mapMutate();
      renderMap();
      showToast("Tokens refreshed", "—", "Every party character has a token now", "");
    };
    var del = $("mapDelete"); if (del) del.onclick = function () {
      confirmModal("Delete this map?", "The map image, grid and all token positions will be cleared for the whole party. This cannot be undone.", [
        { label: "Cancel" },
        { label: "Delete map", primary: true, fn: function () {
          var oldKey = map.map.image && map.map.image.blobKey;
          if (oldKey) mapDeleteImageBlob(oldKey);
          var oldMap = map;
          var fresh = emptyMapState();
          /* Intent: deleting the map is recorded from the OLD map,
             before it is replaced — a deleteToken per token, then
             the image / grid / name / DM clears, in the same
             order the diff would have produced them. */
          if (typeof recordMapIntent === 'function') {
            (oldMap.tokens || []).forEach(function (tok) { recordMapIntent({ op: 'deleteToken', tokenId: tok.id }); });
            recordMapIntent({ op: 'setImage', image: null });
            recordMapIntent({ op: 'setGrid', grid: fresh.map.grid });
            recordMapIntent({ op: 'setName', name: '' });
            recordMapIntent({ op: 'setDm', dm: fresh.dm });
            if ((oldMap.deletedTokens || []).length) recordMapIntent({ op: 'clearDeletedTokens' });
          }
          map = fresh;
          mapMutate();
          renderMap();
        } }
      ]);
    };
    var nm = $("mapNameInput");
    if (nm) nm.addEventListener("change", function () { map.name = String(nm.value || "").slice(0, 120); if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'setName', name: map.name }); mapMutate(); renderMap(); });
    [["mapGridSize", "sizePx", 5, 400, 40], ["mapGridOffX", "offsetX", -2000, 2000, 0], ["mapGridOffY", "offsetY", -2000, 2000, 0], ["mapGridFeet", "feetPerSquare", 1, 100, 5]].forEach(function (spec) {
      var inp = $(spec[0]);
      if (inp) inp.addEventListener("change", function () {
        var v = Math.max(spec[2], Math.min(spec[3], +inp.value || spec[4]));
        map.map.grid[spec[1]] = v;
        if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'setGrid', grid: map.map.grid });
        mapMutate();
        renderMap();
      });
    });
    var urlBtn = $("mapImageUrlBtn");
    if (urlBtn) urlBtn.onclick = function () { var u = $("mapImageUrlInput"); mapUseImageUrl(u ? u.value : ""); };
    var calA = $("mapCalApply");
    if (calA) calA.onclick = function () {
      var sq = $("mapCalSquares");
      var n = Math.max(1, +((sq && sq.value) || 10));
      if (!mapCalDrag) { showToast("Calibrate grid", "—", "Drag across the map first, then apply", ""); return; }
      var cal = calibrateFromDrag(mapCalDrag.x0, mapCalDrag.y0, mapCalDrag.x1, mapCalDrag.y1, n);
      if (!cal) { showToast("Calibrate grid", "—", "That drag was too short to measure — drag across several squares", ""); return; }
      map.map.grid.sizePx = cal.sizePx;
      map.map.grid.offsetX = cal.offsetX;
      map.map.grid.offsetY = cal.offsetY;
      mapCalibrating = false; mapCalDrag = null;
      if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'setGrid', grid: map.map.grid });
      mapMutate(); renderMap();
      showToast("Grid calibrated", cal.sizePx + " px per square", "Tokens stay on their squares — the grid moved under them", "");
    };
    var calC = $("mapCalCancel");
    if (calC) calC.onclick = function () { mapCalibrating = false; mapCalDrag = null; renderMap(); };
    el.querySelectorAll("[data-map-release]").forEach(function (n) {
      n.addEventListener("click", function () {
        if (releaseToken(map, n.getAttribute("data-map-release"))) { mapMutate(); renderMap(); }
      });
    });
    /* Aura editor (issue #23): name, radius and the Show toggle
       each record an updateToken; clearing the radius input leaves
       the stored radius alone (the input re-renders with it). */
    el.querySelectorAll("[data-map-aura-name]").forEach(function (n) {
      n.addEventListener("change", function () {
        mapSetTokenAura(n.getAttribute("data-map-aura-name"), { name: String(n.value || "") });
      });
    });
    el.querySelectorAll("[data-map-aura-radius]").forEach(function (n) {
      n.addEventListener("change", function () {
        /* An emptied radius input leaves the stored radius alone
           (the input re-renders with it); a non-number does the
           same via mapSetTokenAura's isFinite guard. */
        if (String(n.value || "").trim() === "") { renderMap(); return; }
        mapSetTokenAura(n.getAttribute("data-map-aura-radius"), { radius: +n.value });
      });
    });
    el.querySelectorAll("[data-map-aura-on]").forEach(function (n) {
      n.addEventListener("change", function () {
        mapSetTokenAura(n.getAttribute("data-map-aura-on"), { enabled: !!n.checked });
      });
    });
    el.querySelectorAll("[data-map-aura-clear]").forEach(function (n) {
      n.addEventListener("click", function () {
        var id = n.getAttribute("data-map-aura-clear");
        var t = tokenById(map, id);
        if (!t || !t.aura) return;
        if (typeof recordMapIntent === 'function' && !recordMapIntent({ op: 'updateToken', tokenId: id, fields: { aura: null } })) return;
        t.aura = null; mapMutate(); renderMap();
      });
    });
    /* Per-token delete (DM): removes one token — the fix for two
       browsers' parties diverging into duplicate same-name tokens
       with no way to remove one. The charId is remembered in
       deletedTokens so the token does not come back on the next open;
       "Refresh tokens from party" is the undo. */
    el.querySelectorAll("[data-map-del-token]").forEach(function (n) {
      n.addEventListener("click", function () {
        var t = tokenById(map, n.getAttribute("data-map-del-token"));
        if (!t) return;
        confirmModal("Delete " + t.name + "'s token?", "The token is removed from the map for the whole party. It will not come back when the map reopens — use Refresh tokens from party to bring it back.", [
          { label: "Cancel" },
          { label: "Delete token", primary: true, fn: function () {
            if (deleteToken(map, t.id)) { mapMutate(); renderMap(); }
          } }
        ]);
      });
    });
  }
  bindMapCanvas();
}
/* ---- Token auras (issue #23) ---- */
/* One aura per token: a name, a radius in feet, and a toggle. The
   editor lives in the DM's Token claims panel — the DM manages the
   map, and the ring is visible to the whole party. The ring's
   colour is the token's own colour. */
function mapAuraRowHtml(t) {
  var a = t.aura || null;
  return "<div class='map-aura-row'><span class='small-txt'>Aura</span>" +
    "<input data-map-aura-name='" + t.id + "' value='" + esc(a ? a.name : "") + "' placeholder='e.g. Aura of Protection' style='flex:2;min-width:140px'>" +
    "<label class='small-txt'><input data-map-aura-radius='" + t.id + "' type='number' min='5' max='120' step='5' value='" + (a ? a.radius : 10) + "' style='max-width:64px'> ft</label>" +
    "<label class='small-txt'><input data-map-aura-on='" + t.id + "' type='checkbox'" + (a && a.enabled ? " checked" : "") + "> Show</label>" +
    (a ? "<button class='small' data-map-aura-clear='" + t.id + "'>✕ Remove</button>" : "") +
    "</div>";
}
/* Set (or create) a token's aura. The value is sanitised here
   exactly the way the server sanitises it (api/map.js sanitizeAura),
   so the local token and the adopted server doc agree and the
   updateToken intent prunes cleanly — a radius the server would
   clamp, recorded unclamped, would never read as reflected. Record
   FIRST: a dropped intent leaves the local token untouched, like
   setImage. A radius that is not a number keeps the current radius
   (the input re-renders with the stored value). */
function mapSetTokenAura(tokenId, partial) {
  var t = tokenById(map, tokenId);
  if (!t) return;
  var cur = t.aura || { name: "", radius: 10, enabled: true };
  var r = (partial && partial.radius !== undefined) ? +partial.radius : cur.radius;
  if (!isFinite(r)) r = cur.radius;
  var next = {
    name: String((partial && partial.name !== undefined) ? partial.name : cur.name || "").slice(0, 80),
    radius: Math.max(5, Math.min(120, Math.round(r))),
    enabled: (partial && partial.enabled !== undefined) ? !!partial.enabled : !!cur.enabled
  };
  if (typeof recordMapIntent === 'function' && !recordMapIntent({ op: 'updateToken', tokenId: tokenId, fields: { aura: next } })) return;
  t.aura = next;
  mapMutate();
  renderMap();
}
function mapTokenHtml(t, isDm, vid) {
  var g = map.map.grid;
  var px = g.sizePx || 40;
  /* THE offset bug (28 Nov 2026): tokens rendered at x * sizePx
     with no grid offset, while the grid itself is drawn offset — so
     a token sat a full square off its square after calibration.
     squaresToPx is the one conversion used everywhere else (ruler,
     drops); tokens use it too, so render and drop agree. */
  var p = squaresToPx(t.x, t.y, g);
  var left = p.x, top = p.y, sizePx = Math.max(1, t.size || 1) * px;
  var unlinked = isTokenUnlinked(map, t, state.characters);
  var mine = !unlinked && vid && t.ownerVisitorId === vid;
  var locked = !canDragToken(map, t, vid, isDm, state.characters);
  var title = t.name + (unlinked ? " — unlinked (character not in the party)" : "") +
    (t.hp && t.hp.max ? " · HP " + t.hp.current + "/" + t.hp.max : "") +
    (t.ac !== null && t.ac !== undefined ? " · AC " + t.ac : "") +
    (t.aura && t.aura.enabled ? " · Aura" + (t.aura.name ? ": " + t.aura.name : "") + " (" + t.aura.radius + " ft)" : "") +
    (t.movedBy && t.movedBy.visitorId ? " · last moved by " + (t.movedBy.visitorId === vid ? "you" : "another browser") : "") +
    (locked ? " · locked — " + (unlinked ? "only the DM can move it" : "played on another browser") : mine ? " · your token" : "");
  /* An enabled aura renders as a ring around the token, centred on
     the token's centre and scaled by the grid calibration: radius
     feet / feet-per-square squares, each sizePx wide. The ring is
     the token's own colour (no separate colour field, issue #23).
     It is a child of the token element so it follows a drag, and
     pointer-events:none so the ring never swallows a pan or a
     ruler tap. */
  var auraHtml = "";
  if (t.aura && t.aura.enabled && t.aura.radius > 0) {
    var rPx = (t.aura.radius / (g.feetPerSquare || 5)) * px;
    var d = Math.round(rPx * 2);
    auraHtml = "<div class='map-aura-ring' style='width:" + d + "px;height:" + d + "px;border-color:" + esc(t.color) + "'></div>";
  }
  /* A move-distance ring (issue #26) works the same way as the aura
     ring — a circle around the token, centred on its centre and
     scaled by the grid calibration — but the radius is the linked
     character's speed, not a stored aura. It is local only: the
     toggle lives in this browser (like the ruler), the ring is
     rendered from the party doc at render time, and nothing is
     recorded or synced. Dashed blue, so it never reads as an aura
     (solid, token colour). Unlinked tokens and foes have no
     character speed, so they get no ring. Only your own tokens get
     a ring (DM feedback, 14 Dec 2026): a ring on every token is
     clutter and shows other players' move distances — the ring is
     a planning aid for your own character, so it follows `mine`,
     the same ownership the drag and claim rules use. */
  var moveHtml = "";
  if (mapMoveRingOn && mine) {
    var ch = null;
    (state.characters || []).forEach(function (c) { if (c.id === t.charId) ch = c; });
    var sp = ch ? +ch.speed : 0;
    if (isFinite(sp) && sp > 0) {
      var mPx = (sp / (g.feetPerSquare || 5)) * px;
      var md = Math.round(mPx * 2);
      moveHtml = "<div class='map-move-ring' style='width:" + md + "px;height:" + md + "px;border-color:#1976d2'></div>";
    }
  }
  return "<div class='map-token" + (locked ? " locked" : "") + (mine ? " mine" : "") + (unlinked ? " unlinked" : "") + "'" +
    " data-maptoken='" + t.id + "' style='left:" + left + "px;top:" + top + "px;width:" + sizePx + "px;height:" + sizePx + "px;background:" + esc(t.color) + "' title='" + esc(title) + "'>" +
    auraHtml +
    moveHtml +
    "<span class='map-token-initials'>" + esc(t.initials || "?") + "</span>" +
    (unlinked ? "<span class='map-token-tag'>unlinked</span>" : locked ? "<span class='map-token-tag'>🔒</span>" : "") +
    "</div>";
}
function mapDrawRuler() {
  var svg = $("mapRulerSvg"); if (!svg) return;
  if (!mapRulerOn || !mapRulerFrom || !mapRulerTo) { svg.innerHTML = ""; return; }
  var g = map.map.grid;
  var a = squaresToPx(mapRulerFrom.x, mapRulerFrom.y, g);
  var b = squaresToPx(mapRulerTo.x, mapRulerTo.y, g);
  var feet = rulerFeet(mapRulerFrom, mapRulerTo, g);
  var midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
  svg.innerHTML = "<line x1='" + a.x + "' y1='" + a.y + "' x2='" + b.x + "' y2='" + b.y + "' class='map-ruler-line'/>" +
    "<circle cx='" + a.x + "' cy='" + a.y + "' r='5' class='map-ruler-dot'/>" +
    "<circle cx='" + b.x + "' cy='" + b.y + "' r='5' class='map-ruler-dot'/>" +
    "<text x='" + midX + "' y='" + (midY - 8) + "' class='map-ruler-label'>" + feet + " ft</text>";
}
/* Claim the character chosen in the picker. First claim wins; if
   another browser holds it, offer an explicit Take over. One
   character per browser (DM excepted): claiming a new character
   releases the token this browser already held, so switching
   characters never accumulates claims and locks others out. */
/* Take a character over from another browser, deliberately: the
   claim op carries force:true (see js/sync-diff.js), so an ordinary
   first claim can never steal a claim on rebase. */
function mapTakeover(charId, ch, vid) {
  var t = tokenByCharId(map, charId);
  if (!t) return;
  /* Intent: a deliberate Take-over is a forced claim — the claim op
     carries force:true, so an ordinary first claim can never steal
     a claim on rebase. This replaces mapMarkForceClaim. */
  if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'claimToken', tokenId: t.id, ownerVisitorId: vid, force: true });
  t.ownerVisitorId = vid;
  if (!mapIsDm()) releaseTokensOwnedBy(map, vid, charId);
  mapSetIdentity(charId, ch.name); mapMutate(); renderMap(); showToast("You are " + ch.name, "—", "Drag their token to move it", "");
}
function mapClaimFromPicker(force) {
  var pick = $("mapIdentityPick");
  var charId = pick ? pick.value : "";
  if (!charId) { showToast("Which character are you?", "—", "Pick a character first", ""); return; }
  var ch = null;
  state.characters.forEach(function (c) { if (c.id === charId) ch = c; });
  if (!ch) return;
  var vid = mapVisitorId();
  if (!vid) { showToast("Which character are you?", "—", "This browser has no visitor id yet — reload and try again", ""); return; }
  var res = claimToken(map, charId, vid);
  if (res.ok) {
    if (!mapIsDm()) releaseTokensOwnedBy(map, vid, charId);
    mapSetIdentity(charId, ch.name);
    mapMutate();
    renderMap();
    showToast("You are " + ch.name, "—", "Drag their token to move it", "");
    return;
  }
  if (res.reason === "claimed" && !force) {
    confirmModal("Take over " + ch.name + "?", "This character is played on another browser. The other browser may just have cleared its storage. Take it over on this browser?", [
      { label: "Cancel" },
      { label: "Take over", primary: true, fn: function () { mapTakeover(charId, ch, vid); } }
    ]);
    return;
  }
  if (res.reason === "claimed" && force) { mapTakeover(charId, ch, vid); return; }
  if (res.reason === "no-token") showToast("No token yet", "—", "Ask the DM to refresh the tokens from the party", "");
}
/* ---- Pointer handling on the map canvas ----
   Drag state (mapDrag / mapPan / mapCalDrag) lives in module scope,
   NOT in the DOM: a re-render mid-drag destroys the token element,
   but the drag itself survives — the release is found by token id in
   the (possibly rebuilt) map and always snaps and saves.
   Handlers are bound on the token/canvas AND on window. The element
   handlers are the fast path; the window handlers are the safety net
   for the moment a re-render detaches the element under the pointer
   (or the pointer leaves the canvas mid-drag): pointer events bubble
   to window, so a drag started on a token keeps tracking even after
   its element is gone. Both paths call the same functions, so
   double-handling is idempotent — the move recomputes the same
   position, and the release clears mapDrag before the second handler
   sees it. */
function mapTokenEl(id) {
  var c = $("mapCanvas");
  if (!c || typeof c.querySelectorAll !== "function") return null;
  var nodes = c.querySelectorAll("[data-maptoken='" + id + "']");
  return (nodes && nodes.length) ? nodes[0] : null;
}
/* Move the dragged token under the pointer (fractional, this screen
   only — nothing syncs until release). */
function mapDragMove(e) {
  if (!mapDrag) return;
  var t = tokenById(map, mapDrag.tokenId);
  if (!t) return;
  var sq = mapEventToSquares(e);
  var nx = sq.x - mapDrag.grabDX, ny = sq.y - mapDrag.grabDY;
  if (Math.abs(nx - t.x) > 0.05 || Math.abs(ny - t.y) > 0.05) mapDrag.moved = true;
  t.x = nx; t.y = ny;
  var el = mapTokenEl(t.id);
  if (el) {
    var p = squaresToPx(nx, ny, map.map.grid);
    el.style.left = p.x + "px";
    el.style.top = p.y + "px";
  }
}
/* End a drag: snap to a whole square, clamp the token's footprint
   onto the map, record who moved it, and save. A remote state that
   arrived mid-drag is applied first (mapFlushPendingRemote), so the
   drag ends on top of the newest shared state — then this token's
   snapped position is applied on top of that, and nothing is lost. */
function mapDragEnd() {
  if (!mapDrag) return;
  var tokenId = mapDrag.tokenId;
  var wasMoved = mapDrag.moved;
  var t = tokenById(map, tokenId);
  var finalPos = t ? snapSquare(t.x, t.y) : null;
  mapDrag = null;
  if (typeof mapFlushPendingRemote === "function") mapFlushPendingRemote();
  if (t && wasMoved && finalPos) {
    var t2 = tokenById(map, tokenId);
    if (t2) {
      var clamped = clampTokenPos(finalPos.x, finalPos.y, t2.size, map, mapWorldSize.w, mapWorldSize.h);
      t2.x = clamped.x; t2.y = clamped.y;
      t2.movedBy = { visitorId: mapVisitorId(), at: new Date().toISOString() };
      /* Intent: a drag ends in an explicit moveToken with the final
         snapped position and who moved it — the movedBy is carried
         in the intent, never re-read from the token at flush time. */
      if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'moveToken', tokenId: t2.id, x: t2.x, y: t2.y, movedBy: t2.movedBy });
      mapMutate();
    }
  }
  renderMap();
}
/* A cancelled drag (the browser took the pointer away) is abandoned:
   the token is snapped in place locally but NOT saved — the next
   poll adopts the shared state. Any remote state stashed mid-drag is
   still applied. */
function mapDragCancel() {
  if (!mapDrag) return;
  var t = tokenById(map, mapDrag.tokenId);
  mapDrag = null;
  if (t) { var s = snapSquare(t.x, t.y); t.x = s.x; t.y = s.y; }
  if (typeof mapFlushPendingRemote === "function") mapFlushPendingRemote();
  renderMap();
}
/* Pan the map under the pointer. The view is clamped on save, so
   the map can never be dragged off-screen. */
function mapPanMove(e) {
  if (!mapPan) return;
  var dx = e.clientX - mapPan.startX, dy = e.clientY - mapPan.startY;
  if (Math.abs(dx) > 2 || Math.abs(dy) > 2) mapPan.moved = true;
  var v = mapViewState();
  v.panX = mapPan.panX + dx; v.panY = mapPan.panY + dy;
  mapSaveViewState(v);
  mapApplyWorldTransform();
}
var mapWindowBound = false;
function bindMapWindow() {
  if (mapWindowBound) return;
  mapWindowBound = true;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  window.addEventListener("pointermove", function (e) {
    if (mapDrag) { mapDragMove(e); return; }
    if (mapCalDrag) { var p = mapEventToImagePx(e); mapCalDrag.x1 = p.x; mapCalDrag.y1 = p.y; return; }
    if (mapPan) mapPanMove(e);
  });
  window.addEventListener("pointerup", function () {
    if (mapDrag) { mapDragEnd(); return; }
    if (mapCalDrag) { renderMap(); return; }
    mapPan = null;
  });
  window.addEventListener("pointercancel", function () {
    if (mapDrag) { mapDragCancel(); return; }
    mapCalDrag = null; mapPan = null;
  });
}
function bindMapCanvas() {
  var canvas = $("mapCanvas");
  if (!canvas) return;
  bindMapWindow();
  function on(el, type, fn) { if (el) el.addEventListener(type, fn); }
  /* Token drags: pointerdown on a token starts a drag only when this
     browser may move it; otherwise it says why not and does nothing. */
  canvas.querySelectorAll("[data-maptoken]").forEach(function (tokEl) {
    on(tokEl, "pointerdown", function (e) {
      if (e && e.preventDefault) e.preventDefault();
      var t = tokenById(map, tokEl.getAttribute("data-maptoken"));
      if (!t) return;
      var isDm = mapIsDm();
      var vid = mapVisitorId();
      if (!canDragToken(map, t, vid, isDm, state.characters)) {
        var why = isTokenUnlinked(map, t, state.characters)
          ? t.name + " is unlinked — only the DM can move it"
          : t.name + "'s token is played on another browser — only they (or the DM) can move it";
        showToast("Can't move that token", "—", why, "");
        return;
      }
      var sq = mapEventToSquares(e);
      mapDrag = { tokenId: t.id, startX: t.x, startY: t.y, grabDX: sq.x - t.x, grabDY: sq.y - t.y, moved: false };
      if (tokEl.setPointerCapture && e.pointerId !== undefined) { try { tokEl.setPointerCapture(e.pointerId); } catch (err) {} }
    });
    on(tokEl, "pointermove", function (e) {
      if (!mapDrag || mapDrag.tokenId !== tokEl.getAttribute("data-maptoken")) return;
      mapDragMove(e);
    });
    on(tokEl, "pointerup", function () {
      if (!mapDrag || mapDrag.tokenId !== tokEl.getAttribute("data-maptoken")) return;
      mapDragEnd();
    });
    on(tokEl, "pointercancel", function () {
      if (!mapDrag || mapDrag.tokenId !== tokEl.getAttribute("data-maptoken")) return;
      mapDragCancel();
    });
  });
  /* Canvas background: ruler taps, calibration drags, and panning. */
  on(canvas, "pointerdown", function (e) {
    if (e.target && e.target.closest && e.target.closest("[data-maptoken]")) return;
    if (mapRulerOn) {
      var sq = mapEventToSquares(e);
      var snapped = snapSquare(sq.x, sq.y);
      if (!mapRulerFrom || (mapRulerFrom && mapRulerTo)) { mapRulerFrom = snapped; mapRulerTo = null; }
      else mapRulerTo = snapped;
      mapDrawRuler();
      return;
    }
    if (mapCalibrating) {
      var p = mapEventToImagePx(e);
      mapCalDrag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
      return;
    }
    var v = mapViewState();
    mapPan = { startX: e.clientX, startY: e.clientY, panX: v.panX, panY: v.panY, moved: false };
  });
  on(canvas, "pointermove", function (e) {
    if (mapCalDrag) {
      var p = mapEventToImagePx(e);
      mapCalDrag.x1 = p.x; mapCalDrag.y1 = p.y;
      return;
    }
    if (mapPan) mapPanMove(e);
  });
  on(canvas, "pointerup", function () {
    if (mapCalDrag) {
      /* Keep the drag: the DM reads the squares and taps Apply. */
      renderMap();
      return;
    }
    mapPan = null;
  });
}
