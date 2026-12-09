"use strict";
/* ============ Client-side routing (hash URLs per view) ============
   Paul, 9 Dec 2026: reloading the page always dumped him back at
   the Party Roster, because the URL never changed as he navigated.
   Every view now has a hash URL, so a reload (or a shared link)
   lands back where he was:
     #/roster            Party Roster
     #/character/<id>    that character's sheet
     #/dm                DM combat view
     #/map               Battle Map
     #/ref               Reference
   Hashes need no server config (the app is static on Vercel; paths
   would need rewrites). The URL is kept in step by wrapping the
   render functions — the same wrapping pattern map-render.js uses
   for renderRoster — so every navigation path (buttons, imports,
   cloud adopts) updates the hash. routeSetHash only assigns when
   the value changes, so poll-driven re-renders never add history
   entries, and a hashchange-driven apply can never loop: applying
   a route renders the view, whose wrapper sets the same hash.
   Unknown hashes and unknown character ids fall back to the roster,
   never a blank page. */

/* Parse a hash into a route. Pure function (see the route-parse
   cases): every input returns a route, never null. */
function routeParse(hash) {
  var h = String(hash || "").replace(/^#/, "");
  if (!h || h === "/" || h === "/roster") return { view: "roster" };
  var m = h.match(/^\/character\/([^\/]+)$/);
  if (m) {
    var id = "";
    try { id = decodeURIComponent(m[1]); } catch (e) { id = m[1]; }
    if (id) return { view: "character", id: id };
    return { view: "roster" };
  }
  if (h === "/dm") return { view: "dm" };
  if (h === "/map") return { view: "map" };
  if (h === "/ref") return { view: "ref" };
  return { view: "roster" };
}
function routeHash(view, id) {
  if (view === "character") return "#/character/" + encodeURIComponent(id || "");
  return "#/" + view;
}
/* Which view the sheet is on, as the router sees it. The single
   source of truth for "is the Reference view showing?" — the ref
   view lives in an IIFE with no global view flag, and reading
   viewRef.style.display is not reliable: the harness fake DOM never
   parses the inline style="display:none", so an untouched viewRef
   reads as visible there (and a real browser is only saved by the
   inline attribute). routeSetHash is the one funnel every navigation
   passes through, so it keeps this in step; the initial value comes
   from routeDetectView below, which only reads views the renders
   manage explicitly (roster/sheet/map/DM). */
var routeCurrentView = "roster";
function routeDetectView() {
  try {
    var doc = (typeof document !== "undefined") ? document : null;
    if (!doc) return "roster";
    var mapEl = doc.getElementById("viewMap");
    if (mapEl && mapEl.style.display !== "none") return "map";
    var dmEl = doc.getElementById("viewDM");
    if (dmEl && dmEl.style.display !== "none") return "dm";
    var sheetEl = doc.getElementById("viewSheet");
    if (sheetEl && sheetEl.style.display !== "none") return "character";
  } catch (e) {}
  return "roster";
}
function routeCurrentHash() {
  try {
    if (typeof location !== "undefined" && location && typeof location.hash === "string") return location.hash;
  } catch (e) {}
  return "";
}
/* Set the hash only when it changes: assigning the same value would
   still fire hashchange in some browsers, and re-renders must never
   add history entries. Guarded — the test harness has no location.
   The current-view tracker is updated on every call, changed or not:
   the hash is only ever set for the view just rendered, so this is
   what keeps routeCurrentView in step — including the Reference
   button, which sets the hash from inside openReference. */
function routeSetHash(hash) {
  try {
    if (typeof location === "undefined" || !location) return;
    if (location.hash !== hash) location.hash = hash;
  } catch (e) {}
  try { routeCurrentView = routeParse(hash).view; } catch (e) {}
}

/* Open the view a parsed route names. Used for the initial load and
   for back/forward (hashchange). Never touches the hash itself. */
function routeApply(route) {
  if (!route) route = { view: "roster" };
  /* The Reference view is outside the renders' show/hide set:
     renderRoster, renderSheet and renderDM never hide viewRef, so
     Browser Back from #/ref to #/roster, #/character/<id> or #/dm
     left it visible under the new view (the header Roster button
     does the same on main). Hide it here for every route other
     than ref, before dispatching — including the character route's
     still-loading early return, where the roster loading state is
     already showing behind it. */
  if (route.view !== "ref") {
    try {
      var refEl = (typeof document !== "undefined") ? document.getElementById("viewRef") : null;
      if (refEl) refEl.style.display = "none";
    } catch (e) {}
  }
  if (route.view === "character") { routeApplyCharacter(route.id); return; }
  if (route.view === "dm") { try { openDM(); } catch (e) { try { renderRoster(); } catch (e2) {} } return; }
  if (route.view === "map") { try { openMap(); } catch (e) { try { renderRoster(); } catch (e2) {} } return; }
  if (route.view === "ref") { routeApplyRef(); return; }
  try { renderRoster(); } catch (e) {}
}
/* Reference lives in an IIFE (js/reference.js) with no global view
   flag, so hide the map/DM views explicitly before opening it —
   showView only toggles roster/sheet/ref. If the Reference view is
   already showing, do nothing: re-opening it would reset the tab to
   the default, which is exactly what the hashchange fired by
   openReference's own routeSetHash would otherwise do (open the
   Equipment tab, watch it flip back to Spells). The tab is preserved
   by calling DND_REF.open() with no argument — openReference only
   changes the tab when one is passed. */
function routeApplyRef() {
  try { if (routeCurrentView === "ref") return; } catch (e) {}
  try {
    var m = (typeof document !== "undefined") ? document.getElementById("viewMap") : null;
    if (m) m.style.display = "none";
    var d = (typeof document !== "undefined") ? document.getElementById("viewDM") : null;
    if (d) d.style.display = "none";
    if (typeof mapView !== "undefined") mapView = false;
    if (typeof dmView !== "undefined") dmView = false;
  } catch (e) {}
  try {
    if (window.DND_REF && typeof window.DND_REF.open === "function") window.DND_REF.open();
    else renderRoster();
  } catch (e) { try { renderRoster(); } catch (e2) {} }
}
function routeApplyCharacter(id) {
  try { state.activeId = id; save(); } catch (e) {}
  var c = null;
  try { c = activeChar(); } catch (e) {}
  if (c) { try { renderSheet(); } catch (e) {} return; }
  /* Not in local state yet: if the party is still loading from the
     cloud, the init adopt re-renders from state.activeId once it
     lands (see js/cloud.js partyInit), and the roster's loading
     state is already showing — so do nothing and leave the hash
     alone. If the load has settled and the character is still not
     here, the id is bogus: roster, and reset the hash so the URL
     stops claiming a character. */
  var loading = false;
  try { loading = (typeof partyStillLoading === "function") ? partyStillLoading() : false; } catch (e) {}
  if (loading) return;
  try { state.activeId = null; save(); } catch (e) {}
  try { renderRoster(); } catch (e) {}
  routeSetHash("#/roster");
}

/* Re-render whichever view is showing, for callers that used to
   assume roster-or-sheet (js/cloud.js partyInit): the map and DM
   views must survive the first cloud read landing, or a #/map cold
   load would be yanked back to the roster a moment after it opened.
   The Reference view is left alone — it shows no party data, so
   there is nothing to refresh. */
function routeRerenderCurrent() {
  try {
    if (typeof mapView !== "undefined" && mapView) { if (typeof renderMap === "function") renderMap(); return; }
  } catch (e) {}
  try {
    if (typeof dmView !== "undefined" && dmView) { if (typeof renderDM === "function") renderDM(); return; }
  } catch (e) {}
  /* The Reference view shows no party data, so there is nothing to
     refresh — leave it alone. Detected via the router's own
     current-view tracker, not viewRef.style.display: the harness
     fake DOM never parses the inline display:none, so an untouched
     viewRef reads as visible there and the init re-render would
     silently never run (the roster loading states never resolve). */
  try { if (routeCurrentView === "ref") return; } catch (e) {}
  try {
    if (state.activeId && activeChar()) { renderSheet(); return; }
  } catch (e) {}
  try { renderRoster(); } catch (e) {}
}

/* Keep the URL in step with the view. Each wrapper runs the original
   render, then sets the hash for the view it just showed. The
   renderSheet wrapper checks the sheet really opened: renderSheet
   falls back to renderRoster when there is no active character, and
   that fallback's own wrapper has already set #/roster by then. */
function routeWrapRenders() {
  try {
    if (typeof renderRoster === "function") {
      var origRoster = renderRoster;
      renderRoster = function () { origRoster(); routeSetHash("#/roster"); };
    }
  } catch (e) {}
  try {
    if (typeof renderSheet === "function") {
      var origSheet = renderSheet;
      renderSheet = function () {
        origSheet();
        try {
          var c = (typeof activeChar === "function") ? activeChar() : null;
          var el = (typeof document !== "undefined") ? document.getElementById("viewSheet") : null;
          if (c && el && el.style.display !== "none") routeSetHash(routeHash("character", state.activeId));
        } catch (e2) {}
      };
    }
  } catch (e) {}
  try {
    if (typeof renderDM === "function") {
      var origDM = renderDM;
      renderDM = function () {
        origDM();
        try {
          var el = (typeof document !== "undefined") ? document.getElementById("viewDM") : null;
          if (el && el.style.display !== "none") routeSetHash("#/dm");
        } catch (e2) {}
      };
    }
  } catch (e) {}
  try {
    if (typeof renderMap === "function") {
      var origMap = renderMap;
      renderMap = function () {
        origMap();
        try {
          var el = (typeof document !== "undefined") ? document.getElementById("viewMap") : null;
          if (el && el.style.display !== "none") routeSetHash("#/map");
        } catch (e2) {}
      };
    }
  } catch (e) {}
}

function routeBindHashChange() {
  /* Same guard bindMapWindow uses: the test harness has no
     window.addEventListener, and routing must not crash there. */
  try {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    window.addEventListener("hashchange", function () { routeApply(routeParse(routeCurrentHash())); });
  } catch (e) {}
}

/* On load, a hash wins over the restored view from bindings.js
   init. No hash means keep the init result (a persisted activeId
   still re-opens its sheet, as before) — but seed the current-view
   tracker from the view the init actually opened, so the party
   cloud-init re-render knows where it is. */
function routeApplyInitial() {
  try { routeCurrentView = routeDetectView(); } catch (e) {}
  var h = routeCurrentHash();
  if (!h || h === "#") return;
  routeApply(routeParse(h));
}

routeWrapRenders();
routeBindHashChange();
routeApplyInitial();
