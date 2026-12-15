"use strict";
/* ============ Battle-map sync — ops protocol ============
   See SYNC_PROTOCOL.md. The shared map lives in Blob as map.json — a
   SEPARATE key from party.json and combat.json, so a map save can
   never overwrite a character save or a combat update.
   Clients never POST a whole map: ops are RECORDED at the moment the
   user acts (js/intents.js — a drag records moveToken, a claim
   records claimToken, a grid change records setGrid) and the flush
   drains the recorded queue, in action order. The diff
   (js/sync-diff.js) survives only as the merge's fallback (see
   adoptMapDoc); the bootstrap seed records intents
   (seedMapTokenIntents), it does not diff.
   The server applies the ops to its authoritative copy, bumps
   serverRev, and returns the new document, which the client adopts.
   Polling rides the unified version-check tick in js/cloud.js: each
   tick reads /api/versions once and fetches map.json only when its
   {rev, writeId} moved. There is no separate map poller any more
   (startMapPoller / stopMapPoller are shims onto the unified poller).
   Guards carried over from the whole-document build:
   - INIT GATE: a browser may not write until it has successfully read
     the server in this session. A stale localStorage copy of the map
     (from an earlier session) must never overwrite the live shared
     map on load or on poll.
   - Late-init guard: no remote state is applied until the load-time
     reconciliation finishes.
   - Hung-request guard: all map fetches go through a 10-second
     timeout, so a stalled request cannot wedge sync.
   - Re-render is deferred while the user is typing, so a poll never
     yanks the view mid-typing.
   - Re-render AND remote-state application are deferred while a
     drag, pan or calibration is in progress: a shared-state change
     arriving mid-drag used to re-render the map, detach the dragged
     token and silently lose the release (28 Nov 2026 breaker
     finding). The incoming state is stashed (mapPendingRemote) and
     applied when the drag ends, with the dragged token's final
     position applied on top of it.
   - Identity ("You are playing X") is re-derived from the SERVER on
     every adopt: losing a claim shows "now played on another browser
     — Re-claim", not a silent refusal on the next drag.
   Local storage (dnd-map-v1) is the fallback when the cloud is
   unreachable (staging before its store was connected, offline) — the
   UI says which it is. Poll-only in this build: moves reach other
   browsers on their next poll, within ~4 seconds. */
var map = emptyMapState();
var _msaved = lsGetJSON(STORAGE_KEYS.map);
if (_msaved && typeof _msaved === "object") map = ensureMapShape(_msaved);
function saveMapLocal() { lsSetJSON(STORAGE_KEYS.map, map); }
var mapSyncTimer = null;
var mapSaving = false;
var mapCloudConfigured = false;
var mapCloudKnownAbsent = false;
var mapRenderPending = false;
var mapInitDone = false;
var mapInitInFlight = false;
/* "No store" is a verdict, not a fact: a single blob_not_configured
   can be a cold backend misreporting (a Postgres error whose message
   matches the blob pattern — see lib/blob-store.js sendError) or a
   transient 503. Local-only mode latches only after N CONSECUTIVE
   confirmations, so one bad response can never wedge a tab into
   local-only for the session (10 Dec 2026: a watcher loaded during
   the cold window, latched on the first GET, and never saw a move
   for 3 minutes — warm-up itself is seconds). Any successful server
   answer — a doc adopt, or a readable /api/versions — clears the
   streak, so only failures in a row count. */
var mapNoStoreStrikes = 0;
var MAP_NO_STORE_STRIKES = 3;
/* Consecutive transient flush failures. The first failure of a save
   is usually a cold backend that lands on retry seconds later, so
   it must not read as a failure: it keeps the neutral "Saving
   map…" status. Only when a retry ALSO fails does the retrying text
   appear. Reset on any definitive flush outcome. */
var mapFlushFailures = 0;
/* A remote map state that arrived while the user was dragging,
   panning or calibrating (see mapInteractionActive): held here until
   the interaction ends, then applied by mapFlushPendingRemote. */
var mapPendingRemote = null;
/* Session-local: true only once this browser has mutated the map in
   this session. A rev carried in from localStorage is never, by
   itself, evidence that this browser's copy is newer. */
var mapDirty = false;
/* Per-store ops state (see js/cloud.js for the same shape on
   party/combat): adopted is the last server doc adopted; pending is
   set by mapMutate and cleared by a successful flush. */
var mapAdopted = null;
var mapServerRev = 0;
var mapWriteId = null;
var mapConflict = false;
var mapConflictAttempts = 0;
var mapRetryTimer = null;
var mapRetryDelay = 2000;
var mapFlushStreak = 0;
/* This flush's write id (SYNC_PROTOCOL.md §5): one per flush, kept
   across retries so a lost response re-POSTs the same id. Cleared
   when the flush resolves, when the op list empties, or when an
   adopt leaves nothing dirty. */
var mapFlushWriteId = null;
/* The op list the flush behind mapFlushWriteId carries: FROZEN when
   the id is minted, re-sent verbatim by retries and the beacon (see
   partyFlushOps in js/cloud.js). Cleared with the id. */
var mapFlushOps = null;
/* The map as loaded from localStorage, before any edit this session:
   the baseline a first adopt merges against when this session already
   made edits. */
var mapLoadBaseline = null;
try { mapLoadBaseline = syncClone(map); } catch (e) {}
/* A claim this browser lost to another browser (re-derived from the
   server on every adopt): {charId, name, owner}. Cleared when the
   claim comes back. renderMap shows the Re-claim banner for it. */
var mapClaimLost = null;
/* Bootstrap helper (roadmap item 2): seed an addToken intent for
   each local token the server document does not have — the tokens
   this browser holds from a stale local copy, which otherwise have
   no recorded intent and would never reach the server. Skips tokens
   already queued and tokens whose character the server tombstoned
   (the server rejects those). A deliberate Take-over's force:true
   lives in the claimToken intent itself (js/map-render.js
   mapTakeover) — there is no separate force-claim flag any more. */
function seedMapTokenIntents(serverDoc) {
  if (typeof recordMapIntent !== 'function') return;
  var serverIds = {};
  (serverDoc.tokens || []).forEach(function (st) { serverIds[st.id] = true; });
  var tomb = serverDoc.deletedTokens || [];
  (map.tokens || []).forEach(function (t) {
    if (serverIds[t.id]) return;
    if (t.kind === 'character' && t.charId && tomb.indexOf(t.charId) !== -1) return;
    var queued = false;
    if (typeof mapIntents !== 'undefined') {
      mapIntents.forEach(function (op) { if (op.op === 'addToken' && op.token && op.token.id === t.id) queued = true; });
    }
    if (!queued) recordMapIntent({ op: 'addToken', token: (typeof mapTokenKey === 'function') ? mapTokenKey(t) : t });
  });
}
var MAP_SHARED = "Shared map — every browser in the party sees the same map.";
var MAP_LOCAL = "Map is saved in this browser only — the cloud store is not set up for this link.";
var MAP_FAILED = "Map cloud sync failed — using this browser’s copy. The map may be out of sync with the group.";
var MAP_RETRYING = "Map not saved to cloud — retrying. Your changes are safe in this browser.";
var MAP_CONFLICT = "Map sync conflict — reload to see the latest map.";
window.__mapSyncText = MAP_LOCAL;
function setMapStatus(t) {
  window.__mapSyncText = t;
  try {
    document.querySelectorAll(".map-sync-status").forEach(function (el) { el.textContent = t; });
  } catch (e) {}
  try { if (window.DND_SYNC && window.DND_SYNC.renderSyncStatus) window.DND_SYNC.renderSyncStatus(); } catch (e) {}
}
/* Count one blob_not_configured verdict towards the local-only
   latch. Returns true when the streak reached the threshold and the
   tab is now local-only (MAP_LOCAL set); false while the verdict is
   still unconfirmed and the client must keep retrying. */
function mapNoteNoStore() {
  mapNoStoreStrikes++;
  if (mapNoStoreStrikes < MAP_NO_STORE_STRIKES) return false;
  mapCloudKnownAbsent = true;
  mapCloudConfigured = false;
  setMapStatus(MAP_LOCAL);
  return true;
}
function mapClearNoStoreStrikes() { mapNoStoreStrikes = 0; }
/* Count one transient flush failure. The first keeps the neutral
   "Saving map…" status (the retry usually lands seconds later);
   the second — a retry that also failed — shows the retrying text.
   Schedules the retry in both cases. */
function mapNoteFlushFailure() {
  mapFlushFailures++;
  scheduleMapRetry();
  setMapStatus(mapFlushFailures < 2 ? "Saving map…" : MAP_RETRYING);
}
function mapClearFlushFailures() { mapFlushFailures = 0; }
/* Sync-stats hooks (js/cloud.js owns the counters): count this
   store's document fetches and successful saves for the More-menu
   readout. Guarded — map-sync.js also loads in harnesses where the
   sync module may be absent. */
function mapNoteDocFetch() { try { if (window.DND_SYNC && window.DND_SYNC.noteDocFetch) window.DND_SYNC.noteDocFetch("map"); } catch (e) {} }
function mapNoteSaved() { try { if (window.DND_SYNC && window.DND_SYNC.noteSaved) window.DND_SYNC.noteSaved(); } catch (e) {} }
function mapNoteVersionsPoll() { try { if (window.DND_SYNC && window.DND_SYNC.noteVersionsPoll) window.DND_SYNC.noteVersionsPoll(); } catch (e) {} }
function mapFetchTimeout(url, opts, ms) {
  var timer = null;
  var raced = Promise.race([
    fetch(url, opts),
    new Promise(function (_, reject) {
      timer = setTimeout(function () { reject(new Error("fetch timeout")); }, ms || 10000);
    })
  ]);
  /* Clear the losing timer once the race settles: Promise.race never
     clears it, so every call left a 10s timer behind (see the same
     note on fetchTimeout in js/cloud.js). */
  raced.then(function () { if (timer) clearTimeout(timer); }, function () { if (timer) clearTimeout(timer); });
  return raced;
}
/* fetch + body read raced against one timeout: mapFetchTimeout
   races only fetch(), so a response whose headers arrive but whose
   body never does leaves the caller's .json() hanging — and an init
   hanging there keeps mapInitInFlight true forever, so the init
   never retries (PR #19). The timeout matches mapFetchTimeout's
   10 s default; on timeout the caller's .catch resets its in-flight
   flag and the next tick retries. The losing timer is cleared on
   settle, like mapFetchTimeout's own. */
function mapFetchJsonTimeout(url, ms) {
  var timer = null;
  var raced = Promise.race([
    mapFetchTimeout(url, null, ms || 10000).then(function (r) { return r.json(); }),
    new Promise(function (_, reject) {
      timer = setTimeout(function () { reject(new Error("fetch timeout")); }, ms || 10000);
    })
  ]);
  raced.then(function () { if (timer) clearTimeout(timer); }, function () { if (timer) clearTimeout(timer); });
  return raced;
}
function mapPostJson(url, obj) {
  return mapFetchTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(obj)
  }).then(function (r) { return r.json().then(function (j) { return { status: r.status, j: j }; }); });
}
function mapSendBeaconJson(url, obj) {
  try {
    if (typeof navigator !== "undefined" && navigator.sendBeacon) {
      var blob = new Blob([JSON.stringify(obj)], { type: "application/json" });
      return navigator.sendBeacon(url, blob);
    }
  } catch (e) {}
  return false;
}
function mapIsTyping() {
  try {
    var ae = document.activeElement;
    if (!ae || !ae.tagName) return false;
    var tag = String(ae.tagName).toLowerCase();
    return tag === "input" || tag === "textarea" || tag === "select";
  } catch (e) { return false; }
}
function requestMapRender() {
  /* Never re-render mid-typing or mid-drag: a poll that rebuilds the
     map DOM while a pointer is down detaches the dragged token and
     loses the release. The render is marked pending and runs when
     the interaction ends (the drag-end handler calls
     requestMapRender, and the next poll flushes it). */
  if (mapIsTyping() || (typeof mapInteractionActive === "function" && mapInteractionActive())) { mapRenderPending = true; return; }
  mapRenderPending = false;
  try { if (typeof mapView !== "undefined" && mapView && typeof renderMap === "function") renderMap(); } catch (e) {}
}
/* The poller is the unified version-check tick in js/cloud.js (4 s
   while the Maps view is open or a fight is running, 15 s idle).
   These are shims so existing callers (openMap, mapMutate, the test
   harness) keep working. */
function startMapPoller() {
  if (typeof window !== "undefined" && window.DND_SYNC && window.DND_SYNC.startPoller) window.DND_SYNC.startPoller();
}
function stopMapPoller() {
  if (typeof window !== "undefined" && window.DND_SYNC && window.DND_SYNC.stopPoller) window.DND_SYNC.stopPoller();
}
function mapDocFrom(j) {
  var clean = ensureMapShape(j);
  clean.serverRev = Math.max(0, +j.serverRev || 0);
  clean.writeId = j.writeId || null;
  clean.rev = clean.serverRev;
  clean.updatedAt = j.updatedAt || null;
  return clean;
}
/* Re-derive this browser's map identity from the adopted server
   state: if the character I play is now owned by another browser,
   flag the lost claim (toast once per loss; renderMap shows the
   Re-claim banner). If the claim comes back, clear the flag. */
function mapCheckIdentity() {
  var ident = null;
  try { ident = mapIdentity(); } catch (e) { ident = null; }
  if (!ident || !ident.charId) { mapClaimLost = null; return; }
  var t = tokenByCharId(map, ident.charId);
  if (!t) { mapClaimLost = null; return; }
  var mine = null;
  try { mine = mapVisitorId(); } catch (e) { mine = null; }
  if (t.ownerVisitorId && mine && t.ownerVisitorId !== mine) {
    if (!mapClaimLost || mapClaimLost.charId !== ident.charId || mapClaimLost.owner !== t.ownerVisitorId) {
      mapClaimLost = { charId: ident.charId, name: ident.name || t.name, owner: t.ownerVisitorId };
      try { showToast(ident.name || t.name, "—", "is now played on another browser — Re-claim it from the character picker", ""); } catch (e) {}
    }
    return;
  }
  mapClaimLost = null;
}
/* Adopt a server map document with the 3-way merge (see
   js/sync-diff.js). When this session made no map edits, the server
   is the truth for a fresh load. */
function adoptMapDoc(j, rejected, opts) {
  /* A doc adopted from the server proves the store is reachable:
     any streak of "no store" verdicts is broken. */
  mapClearNoStoreStrikes();
  var serverDoc = mapDocFrom(j);
  var firstAdopt = !mapAdopted;
  if (rejected && rejected.length) {
    /* A rejected op's effect is reverted locally to the server's
       value, so the diff never re-sends it forever: a refused claim
       takes the server's owner (with a plain toast), a token the
       server no longer has is dropped locally, a release the server
       refused (someone else holds it now) takes the server's owner. */
    rejected.forEach(function (r) {
      var tid = r.id;
      if (!tid) return;
      var st = null;
      (serverDoc.tokens || []).forEach(function (x) { if (x.id === tid) st = x; });
      if (st) {
        var lt = tokenById(map, tid);
        if (lt) lt.ownerVisitorId = st.ownerVisitorId;
        if (r.op === "claimToken") {
          try { showToast("Already claimed", "—", "Another browser holds that character — your claim did not stick.", ""); } catch (e) {}
        }
      } else {
        map.tokens = (map.tokens || []).filter(function (t) { return t.id !== tid; });
      }
    });
  }
  /* Monotonic adopt (PR 3 review 6351589109 fix 1): a doc older than
     the one already adopted must not move mapAdopted backwards. Two
     hints in quick succession start two overlapping GETs, and the
     first answer can arrive last — adopting it would roll the map
     back to the older doc (a token added by the second write vanishes
     from the screen, and with polling now at 60 s the wrong state can
     sit there for up to a minute). The rejected handling above still
     runs: a stale response's rejected ops are still reverted locally.
     Equal revs are not stale, and the first adopt has no adopted rev
     to regress from. */
  if (mapAdopted && j.serverRev !== undefined && +j.serverRev < mapServerRev) return;
  if (!mapAdopted && !mapDirty) {
    /* Fresh load, no edits this session: server wins wholesale. */
    map = serverDoc;
  } else {
    var baseline = mapAdopted || mapLoadBaseline || emptyMapState();
    /* Which tokens / scalars this session touched is read from the
       pending intents (roadmap item 2), not from a diff. */
    var pendingMapIntents = (typeof mapIntents !== 'undefined') ? mapIntents.slice(0) : [];
    map = mergeMap(baseline, serverDoc, map, pendingMapIntents);
    /* Bootstrap: the first adopt of a session that already made
       edits merges instead of adopting wholesale, so a local-only
       token (e.g. from a stale cache) would otherwise never reach
       the server — it has no recorded intent. */
    if (firstAdopt) seedMapTokenIntents(serverDoc);
  }
  map.rev = serverDoc.serverRev;
  map.serverRev = serverDoc.serverRev;
  map.writeId = serverDoc.writeId;
  mapAdopted = syncClone(serverDoc);
  mapServerRev = serverDoc.serverRev;
  mapWriteId = serverDoc.writeId;
  /* Prune intents the adopted document already reflects — the
     lost-200 safety net — then dirty is simply "the queue is
     non-empty". */
  var prunedMap = (typeof pruneMapIntents === 'function') ? pruneMapIntents(mapAdopted) : [];
  /* Refresh a dropped ADD from the adopted doc — the same staleness
     as the party upsert (see adoptPartyDoc in js/cloud.js): the
     merge kept the live local token for a pending addToken, and the
     prune's addToken check is existence-only, so a concurrent edit
     to that token after our add landed would otherwise leave a
     stale local copy with an empty queue. After refreshing, the
     still-queued intents for that token are folded onto the clone
     (see adoptPartyDoc): a later local edit is still queued and
     would otherwise be wiped from the UI by the refresh and never
     converge back. */
  if (prunedMap.length) {
    var adoptedMapTokens = syncById(mapAdopted.tokens);
    var remainingMap = (typeof mapIntents !== 'undefined') ? mapIntents : [];
    map.tokens = (map.tokens || []).map(function (lt) {
      var wasAdd = false;
      prunedMap.forEach(function (op) { if (op.op === 'addToken' && op.token && op.token.id === lt.id) wasAdd = true; });
      if (!wasAdd) return lt;
      var st = adoptedMapTokens[lt.id];
      if (!st) return lt;
      var clone = syncClone(st);
      remainingMap.forEach(function (op) {
        if (!op || typeof op !== 'object') return;
        if (op.op === 'updateToken' && op.tokenId === lt.id && op.fields) {
          Object.keys(op.fields).forEach(function (f) { clone[f] = syncClone(op.fields[f]); });
        } else if (op.op === 'moveToken' && op.tokenId === lt.id) {
          clone.x = op.x; clone.y = op.y;
        } else if (op.op === 'claimToken' && op.tokenId === lt.id) {
          clone.ownerVisitorId = op.ownerVisitorId;
        } else if (op.op === 'releaseClaim' && op.tokenId === lt.id) {
          clone.ownerVisitorId = null;
        }
      });
      return clone;
    });
  }
  mapDirty = (typeof mapIntents !== 'undefined') ? mapIntents.length > 0 : false;
  /* Divergence guard (see adoptPartyDoc in js/cloud.js): after a
     flush-success adopt with an empty queue, the local map must
     match the adopted doc exactly — a local change with no
     recorded intent would otherwise survive every merge and never
     be sent. */
  if (opts && opts.flushed && mapIntents.length === 0 && typeof diffMap === 'function') {
    try {
      var mapDivergence = diffMap(mapAdopted, map);
      if (mapDivergence && mapDivergence.ops && mapDivergence.ops.length) {
        try { console.warn('[sync] divergence after flush: local map differs from the adopted doc with an empty intent queue — a local change has no recorded intent: ' + JSON.stringify(mapDivergence.ops.map(function (o) { return o.op; }))); } catch (e) {}
      }
    } catch (e) {}
  }
  /* See partyFlushWriteId in js/cloud.js: the pending flush id
     dies with the pending ops, so a later flush mints a fresh one.
     The frozen op list goes with the id. */
  if (!mapDirty) { mapFlushWriteId = null; mapFlushOps = null; }
  saveMapLocal();
  setMapStatus(MAP_SHARED);
  startMapPoller();
  mapCheckIdentity();
  requestMapRender();
}
function scheduleMapRetry() {
  if (mapRetryTimer) return;
  var delay = mapRetryDelay;
  mapRetryDelay = Math.min(15000, mapRetryDelay * 2 + 1000);
  mapRetryTimer = setTimeout(function () {
    mapRetryTimer = null;
    if (mapDirty) flushMapOps(false);
  }, delay);
}
function flushMapOps(chained) {
  if (mapCloudKnownAbsent) return Promise.resolve(false);
  if (!mapInitDone) return Promise.resolve(false);
  /* The init gate rests on a successful read, not the flag: without
     an adopted baseline the diff would treat the whole local map as
     new and could duplicate the server's tokens. */
  if (!mapAdopted) return Promise.resolve(false);
  if (mapSaving) return Promise.resolve(false);
  if (!chained) mapFlushStreak = 0;
  /* Drain the recorded intents (roadmap item 2): slice the queue
     (intents recorded during the flush survive, appended after the
     slice) and POST them in action order. */
  var sent = (typeof mapIntents !== 'undefined') ? mapIntents.slice(0) : [];
  if (!sent.length) {
    mapDirty = false;
    mapFlushWriteId = null;
    mapClearFlushFailures();
    setMapStatus(MAP_SHARED);
    return Promise.resolve(true);
  }
  mapDirty = true;
  mapSaving = true;
  setMapStatus("Saving map…");
  /* One id per flush, kept across retries (see js/cloud.js
     flushPartyOps): a lost response re-POSTs the same id. The op
     list is FROZEN when the id is minted: a retry re-sends that
     exact body — a fresh slice could include intents recorded
     during the flight, which the 200 identity-drain would then
     treat as landed without them ever being posted. */
  if (!mapFlushWriteId) {
    mapFlushWriteId = newWriteId();
    mapFlushOps = sent;
  } else if (mapFlushOps) {
    sent = mapFlushOps;
  } else {
    mapFlushOps = sent;
  }
  /* Mark the sent batch unconfirmed (see js/cloud.js
     flushPartyOps): a poll that adopts the landed write can prune
     it, and the prune never drops an intent that was never sent.
     Capture first which ops THIS post marks unconfirmed for the
     first time: a 409 proves this post did not land, so those ops
     are never prune candidates. */
  var newlyUnconfirmedMap = (typeof mapUnconfirmed !== 'undefined') ? sent.filter(function (op) { return mapUnconfirmed.indexOf(op) === -1; }) : [];
  if (typeof markMapIntentsUnconfirmed === 'function') markMapIntentsUnconfirmed(sent);
  return mapPostJson("/api/map", { baseRev: mapServerRev, ops: (typeof stripIntentMeta === 'function') ? stripIntentMeta(sent) : sent, writeId: mapFlushWriteId }).then(function (res) {
    mapSaving = false;
    var j = res.j;
    /* A 409 whose document ring contains this flush's write id
       means the flush already landed and its response was lost:
       treat it like a 200 — adopt, do NOT merge and re-send. */
    var ringHit = res.status === 409 && j && j.error === "conflict" &&
      mapFlushWriteId && Array.isArray(j.writeIds) && j.writeIds.indexOf(mapFlushWriteId) !== -1;
    if ((j && j.ok) || ringHit) {
      mapCloudConfigured = true;
      mapConflict = false;
      mapConflictAttempts = 0;
      mapRetryDelay = 2000;
      /* The batch landed: a force-claim in it either stuck or was
         reverted by the adopt below, so the flags are spent. */
      mapForceClaims = {};
      /* Drain BY IDENTITY (see js/cloud.js flushPartyOps) and
         clear the unconfirmed set — the outcome is known. */
      if (typeof mapIntents !== 'undefined') {
        mapIntents = (typeof drainSentIntents === 'function') ? drainSentIntents(mapIntents, sent) : mapIntents.filter(function (op) { return sent.indexOf(op) === -1; });
      }
      if (typeof resolveMapIntentsUnconfirmed === 'function') resolveMapIntentsUnconfirmed(sent);
      adoptMapDoc(j, j.rejected, { flushed: true });
      mapFlushWriteId = null;
      mapFlushOps = null;
      mapClearFlushFailures();
      mapNoteSaved();
      if (mapDirty) {
        if (mapFlushStreak < 2) {
          mapFlushStreak++;
          return flushMapOps(true);
        }
        scheduleMapRetry();
      }
      if (!mapDirty) setMapStatus(MAP_SHARED);
      startMapPoller();
      return true;
    }
    if (res.status === 409 && j && (j.error === "conflict" || j.error === "stale_client")) {
      /* A 409 proves THIS post did not land: resolve the ops it
         marked unconfirmed for the first time BEFORE the adopt,
         so the prune never considers them. Then adopt FIRST,
         then resolve the rest (review fix, 1 Dec 2026 — see
         js/cloud.js flushPartyOps). */
      if (typeof resolveMapIntentsUnconfirmed === 'function') resolveMapIntentsUnconfirmed(newlyUnconfirmedMap);
      adoptMapDoc(j);
      if (typeof resolveMapIntentsUnconfirmed === 'function') resolveMapIntentsUnconfirmed(sent);
      mapConflictAttempts++;
      if (mapConflictAttempts <= 3) return flushMapOps(true);
      mapConflict = true;
      mapClearFlushFailures();
      setMapStatus(MAP_CONFLICT);
      try { showToast("Map sync conflict", "—", "Your last map change could not be merged. Reload to see the latest map.", ""); } catch (e) {}
      return false;
    }
    if (res.status === 400) {
      /* A malformed batch (see js/cloud.js flushPartyOps): the
         outcome is known — it did NOT land — so clear the
         unconfirmed set. When the server names the failing op
         (failedOpIndex, an index into the sent batch), drop
         exactly that op by identity and re-flush the rest
         instead of stopping the store; without a valid index
         the old behaviour stands: surface it, do NOT schedule
         a retry, and the ops stay queued for a later edit. */
      if (typeof resolveMapIntentsUnconfirmed === 'function') resolveMapIntentsUnconfirmed(sent);
      /* A rejected batch is a definitive outcome, not a transient
         failure: the retrying counter restarts from here. */
      mapClearFlushFailures();
      var badMapIdx = (j && typeof j.failedOpIndex === 'number') ? j.failedOpIndex : -1;
      if (badMapIdx >= 0 && badMapIdx < sent.length) {
        var badMapOp = sent[badMapIdx];
        if (typeof mapIntents !== 'undefined') {
          mapIntents = mapIntents.filter(function (op) { return op !== badMapOp; });
        }
        try { console.warn('[sync] dropped rejected map op ' + (badMapOp.op || '?') + ': ' + (j.detail || j.error || 'bad_op')); } catch (e) {}
        try { showToast("Map change dropped", "—", "The cloud rejected one map change" + (j.detail ? " (" + j.detail + ")" : "") + " — it was dropped so the rest could save.", ""); } catch (e) {}
        mapConflictAttempts = 0;
        /* The 400 proves this batch never landed, so its id was
           never stamped — clearing it is safe, and required: the
           re-flush must take a fresh slice from the queue (which
           no longer holds the dropped op), not re-send the frozen
           batch that still contains it. */
        mapFlushWriteId = null;
        mapFlushOps = null;
        return flushMapOps(true);
      }
      /* The batch was rejected, so its id was never stamped: clear
         the frozen flush state, or the next flush would re-send
         the rejected batch under the same id. */
      mapFlushWriteId = null;
      mapFlushOps = null;
      setMapStatus("Map sync error — the server rejected the change" + (j && j.error ? " (" + j.error + ")" : ""));
      try { showToast("Map sync error", "—", "The cloud rejected the last map change" + (j && j.detail ? ": " + j.detail : "") + ". Nothing was saved.", ""); } catch (e) {}
      return false;
    }
    if (j && j.error === "blob_not_configured") {
      /* No store — or so one response claims: the POST never
         happened, so the ops did not land — clear the unconfirmed
         set (see flushPartyOps). The id was never stamped either,
         so the frozen flush state goes too. The verdict itself is
         only counted, not trusted: latch local-only mode only after
         consecutive confirmations (mapNoteNoStore); until then this
         is a transient failure and the retry runs. */
      if (typeof resolveMapIntentsUnconfirmed === 'function') resolveMapIntentsUnconfirmed(sent);
      mapFlushWriteId = null;
      mapFlushOps = null;
      if (!mapNoteNoStore()) mapNoteFlushFailure();
    } else {
      /* Any other error is a server answer, not a "no store"
         verdict: the streak is broken. */
      mapClearNoStoreStrikes();
      mapNoteFlushFailure();
    }
    return false;
  }).catch(function () {
    mapSaving = false;
    /* No verdict was received at all (network error / timeout), so
       the "no store" streak is broken too. */
    mapClearNoStoreStrikes();
    mapNoteFlushFailure();
    return false;
  });
}
function mapSaveNow() {
  return flushMapOps(false);
}
function queueMapSave() {
  clearTimeout(mapSyncTimer);
  mapSyncTimer = setTimeout(function () { flushMapOps(false); }, 800);
}
/* THE mutation commit: every map change (token drop, claim, grid
   change, image change) goes through here. It saves locally and
   queues the cloud save. Intent recording (roadmap item 2): the
   dirty flag is set by the record itself (markDirty, js/intents.js),
   not by mutating — a mutate with no recorded intent writes nothing.
   There is no rev bump any more: serverRev is the only ordering
   signal. */
function mapMutate() {
  mapFlushStreak = 0;
  saveMapLocal();
  queueMapSave();
  startMapPoller();
}
/* Apply a remote state stashed during an interaction, now that the
   interaction has ended. Returns true when a state was applied. */
function mapFlushPendingRemote() {
  if (!mapPendingRemote) return false;
  if (typeof mapInteractionActive === "function" && mapInteractionActive()) return false;
  var j = mapPendingRemote;
  mapPendingRemote = null;
  adoptMapDoc(j);
  return true;
}
/* Fetch map.json only when its {rev, writeId} moved (revs is the
   /api/versions answer; null means "fetch unconditionally", the
   fallback when versions is unreadable). */
function mapFetchIfMoved(revs) {
  /* A readable /api/versions answer proves the backend is up: any
     streak of "no store" verdicts is broken, even when this poll
     fetches nothing because the rev has not moved. */
  if (revs) mapClearNoStoreStrikes();
  if (!mapInitDone || mapCloudKnownAbsent) return Promise.resolve(false);
  /* Never poll while our own POST is in flight (see
     partyFetchIfMoved in js/cloud.js): the poll's adopt would
     prune the landed head of the queue and the 200 drain would
     delete intents recorded during the flight. */
  if (mapSaving) return Promise.resolve(false);
  /* A render deferred at adopt time (typing, or a drag/pan in
     progress) is marked pending — and the adopt already updated
     mapServerRev, so the rev check below early-returns on every
     later tick. The flush used to sit after that check, so a
     deferred render was never retried and the token stayed put on
     screen until some other change moved the rev (11 Dec 2026, live
     watcher: fetch fired, adopt landed, token never redrew). Flush
     first, on every tick that gets this far, so the render lands as
     soon as the interaction ends. */
  if (mapRenderPending) requestMapRender();
  if (revs) {
    var r = revs.map;
    if (r && r.rev === mapServerRev && (r.writeId || null) === (mapWriteId || null)) return Promise.resolve(false);
  }
  mapNoteDocFetch();
  return mapFetchTimeout("/api/map").then(function (r) { return r.json(); }).then(function (j) {
    if (!j || j.error) {
      if (j && j.error === "blob_not_configured") {
        /* Count the verdict, do not trust it: latch local-only
           mode only after consecutive confirmations; until then
           the poll keeps running and the status is the transient
           failure text. */
        if (!mapNoteNoStore()) setMapStatus(MAP_FAILED);
      } else {
        mapClearNoStoreStrikes();
        setMapStatus(MAP_FAILED);
      }
      return false;
    }
    /* The doc arrived: the store is reachable. (The non-empty path
       below resets again via adoptMapDoc; the empty-doc bootstrap
       needs this one.) */
    mapClearNoStoreStrikes();
    mapCloudConfigured = !!j.blobConfigured;
    if (!j.updatedAt && !(j.tokens || []).length && !j.name && !(j.map && j.map.image)) {
      /* No shared map yet: push this browser's, but only if this
         session mutated it — a stale localStorage map from an earlier
         session must not resurrect itself onto an empty server. */
      if (!mapAdopted) {
        mapAdopted = mapDocFrom(j);
        mapServerRev = mapAdopted.serverRev;
        mapWriteId = mapAdopted.writeId;
      }
      /* Bootstrap, gated like combat (see SYNC_PROTOCOL.md §2b):
         seed addToken intents for the local tokens ONLY when this
         session already mutated the map — mapDirty BEFORE the
         seed runs. Recording an intent calls markDirty, so the
         seed itself must not be what satisfies the guard: before
         this gate, a stale localStorage map resurrected itself
         onto an empty server from the poll path too. */
      var sessionMutatedMap = mapDirty;
      if (sessionMutatedMap) seedMapTokenIntents(mapAdopted);
      if (((map.tokens || []).length || map.name || (map.map && map.map.image)) && mapDirty) flushMapOps(false);
      else setMapStatus(MAP_SHARED);
      return true;
    }
    /* A drag, pan or calibration is in progress: do NOT rebuild the
       map under the user's pointer. Stash the remote state and apply
       it when the interaction ends (mapFlushPendingRemote); the
       interaction's own end handler applies its final position on top
       of the flushed state, so nothing is lost either way. */
    if (typeof mapInteractionActive === "function" && mapInteractionActive()) { mapPendingRemote = j; return true; }
    adoptMapDoc(j);
    if (mapDirty) flushMapOps(false);
    return true;
  }).catch(function () {
    /* No verdict was received (network error / timeout), so the
       "no store" streak is broken too. */
    mapClearNoStoreStrikes();
    setMapStatus(MAP_FAILED);
    return false;
  });
}
function mapPollNow() {
  if (!mapInitDone) return Promise.resolve(false);
  if (mapCloudKnownAbsent) return Promise.resolve(false);
  mapNoteVersionsPoll();
  return mapFetchTimeout("/api/versions").then(function (r) { return r.json(); }).then(function (v) {
    if (v && !v.error) return mapFetchIfMoved(v);
    return mapFetchIfMoved(null);
  }).catch(function () { return mapFetchIfMoved(null); });
}
function mapInit() {
  if (mapInitInFlight) return;
  /* A fresh init is a fresh check: clear the sticky "no store" flag —
     the fetch below will set it again immediately if the store really
     is absent. The strike counter is NOT reset here: the streak must
     survive across init retries, or "consecutive" would never be
     reached and a genuinely absent store would never latch. */
  mapCloudKnownAbsent = false;
  mapInitInFlight = true;
  mapNoteDocFetch();
  mapFetchJsonTimeout("/api/map").then(function (j) {
    mapInitInFlight = false;
    if (!j || j.error) {
      if (j && j.error === "blob_not_configured") {
        if (mapNoteNoStore()) {
          /* Confirmed absent (see mapNoteNoStore): the local map is
             authoritative, so tokens for the open map can be created
             now. Until the streak completes, initDone stays false
             and the sync tick retries the init — the gate stays
             closed, because the server state is unknown and creating
             tokens from a stale local copy could duplicate them. */
          mapInitDone = true;
          mapCloudConfigured = false;
          mapSyncTokensIfOpen();
        } else {
          /* Not yet confirmed: transient failure, initDone stays
             false, the sync tick retries the init. */
          setMapStatus(MAP_FAILED);
        }
      } else {
        /* Transient failure: initDone stays false, the sync tick
           retries the init. */
        mapClearNoStoreStrikes();
        setMapStatus(MAP_FAILED);
      }
      return;
    }
    /* The doc arrived: the store is reachable. (The non-empty path
       below resets again via adoptMapDoc; the empty-doc bootstrap
       needs this one.) */
    mapClearNoStoreStrikes();
    mapInitDone = true;
    mapCloudConfigured = !!j.blobConfigured;
    if (!j.updatedAt && !(j.tokens || []).length && !j.name && !(j.map && j.map.image)) {
      if (!mapAdopted) {
        mapAdopted = mapDocFrom(j);
        mapServerRev = mapAdopted.serverRev;
        mapWriteId = mapAdopted.writeId;
      }
      /* Bootstrap, gated like combat (see mapFetchIfMoved above):
         seed addToken intents for the local tokens ONLY when this
         session already mutated the map — mapDirty BEFORE the
         seed runs. A stale localStorage map must not resurrect
         itself onto an empty server. */
      var sessionMutatedMapInit = mapDirty;
      if (sessionMutatedMapInit) seedMapTokenIntents(mapAdopted);
      if (((map.tokens || []).length || map.name || (map.map && map.map.image)) && mapDirty) flushMapOps(false);
      else { setMapStatus(MAP_SHARED); startMapPoller(); }
      mapSyncTokensIfOpen();
      return;
    }
    /* Mutations since the fetch started — or made before the fetch
       started but in this session — are newer than the snapshot:
       adopt the server doc as the baseline and flush our ops on top
       of it. Otherwise the server is the truth for a fresh load. */
    adoptMapDoc(j);
    mapSyncTokensIfOpen();
    if (mapDirty) flushMapOps(false);
    else setMapStatus(MAP_SHARED);
    startMapPoller();
  }).catch(function () {
    mapInitInFlight = false;
    /* initDone stays false: the sync tick retries the init. No
       verdict was received (network error / timeout), so the
       "no store" streak is broken too. */
    mapClearNoStoreStrikes();
    setMapStatus(MAP_FAILED);
  });
}
function mapFlushBeacon() {
  if (!mapInitDone || mapCloudKnownAbsent || !mapDirty || !mapAdopted) return false;
  /* The beacon carries the same per-flush id (see js/cloud.js
     partyFlushBeacon): a later flush reuses the id and the server
     ring-hits instead of applying the ops twice. The op list is
     frozen with the id, and the ops stay queued (no drain): the
     next flush or poll adopt confirms them — draining here would
     treat a beacon the browser accepted but the network dropped
     as landed, and the intents would never be re-sent. */
  var sent = (mapFlushWriteId && mapFlushOps) ? mapFlushOps : ((typeof mapIntents !== 'undefined') ? mapIntents.slice(0) : []);
  if (!sent.length) return false;
  if (!mapFlushWriteId) {
    mapFlushWriteId = newWriteId();
    mapFlushOps = sent;
  } else if (!mapFlushOps) {
    mapFlushOps = sent;
  }
  return mapSendBeaconJson("/api/map", { baseRev: mapServerRev, ops: (typeof stripIntentMeta === 'function') ? stripIntentMeta(sent) : sent, writeId: mapFlushWriteId });
}
/* After a successful init, if the map view is already open (the user
   opened it while the first read was in flight), create the missing
   tokens now — openMap gates the same call on mapInitDone, so a stale
   local copy can never resurrect deleted tokens (sync review F5). */
function mapSyncTokensIfOpen() {
  try {
    if (typeof mapView !== "undefined" && mapView && typeof syncTokensWithParty === "function" &&
        typeof state !== "undefined" && state.characters) {
      if (syncTokensWithParty(map, state.characters)) { mapMutate(); requestMapRender(); }
    }
  } catch (e) {}
}
if (typeof window !== "undefined" && window.DND_SYNC && window.DND_SYNC.register) {
  window.DND_SYNC.register({
    name: "map", initDone: function () { return mapInitDone; }, init: mapInit,
    knownAbsent: function () { return mapCloudKnownAbsent; },
    /* The versions path reports the same verdict (js/cloud.js
       marks every store absent when /api/versions answers
       blob_not_configured): it counts towards the latch like any
       other verdict, it does not latch on its own. */
    markAbsent: function () { mapNoteNoStore(); },
    getRev: function () { return mapServerRev; }, getWriteId: function () { return mapWriteId; },
    fetchIfMoved: mapFetchIfMoved, flushBeacon: mapFlushBeacon
  });
}
/* No visibilitychange / focus handlers here: the shared poller in
   js/cloud.js owns those and ticks all four stores together
   (visibilitychange → tick + reschedule, focus → tick + reschedule).
   A map-only handler would double-tick the map store. */
window.DND_MAP_SYNC = {
  init: mapInit,
  pollNow: mapPollNow,
  saveNow: mapSaveNow,
  mutate: mapMutate,
  isCloud: function () { return mapCloudConfigured; },
  statusText: function () { return window.__mapSyncText; },
  getMap: function () { return map; },
  /* Called by js/intents.js when a map intent is recorded. */
  markDirty: function () { mapDirty = true; mapFlushStreak = 0; queueMapSave(); startMapPoller(); },
  /* Read-only introspection for the harness divergence guard
     (review fix 5): the last server doc adopted, cloned so a
     caller cannot mutate sync state. */
  debugAdopted: function () { return mapAdopted ? syncClone(mapAdopted) : null; }
};
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", function () { mapInit(); });
} else {
  mapInit();
}
