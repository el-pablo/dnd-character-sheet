"use strict";
/* ============ Shared dice log ============
   See SYNC_PROTOCOL.md §6. Every d20 / damage roll is appended to the
   shared log (rolls.json) as well as the rolling character's personal
   dice log, so the whole party can see everyone's rolls. The log is
   append-only: one POST per batch of rolls, ops-shaped
   ({baseRev, ops:[{op:"append", entry}]}); the server assigns seq,
   dedupes by uid, and caps the log at the last 50 entries. The DM
   hide flag is a scalar op in the same store (setHidden). The hide is
   UI-level enforcement only — the DM is a local toggle, not a login —
   and the UI says so honestly.
   Polling rides the unified version-check tick in js/cloud.js (no new
   poll loop): rolls.json is fetched only when its {rev, writeId}
   moved. The personal per-character dice log is unchanged.
   Roll uids deliberately never use uid() / Math.random: the seeded-
   dice harness replaces Math.random, and a uid() between two rolls
   would eat the next roll's randomness (the same reason the visitor
   id avoids it). */
var rollsAdopted = null;
var rollsServerRev = 0;
var rollsWriteId = null;
var rollsInitDone = false;
var rollsInitInFlight = false;
var rollsKnownAbsent = false;
var rollsPendingAppends = [];
var rollsInFlight = false;
var rollsRetryTimer = null;
var rollsRetryDelay = 2000;
/* This flush's write id (SYNC_PROTOCOL.md §5): one per flush, kept
   across retries so a lost response re-POSTs the same id. Cleared
   when the flush resolves or the queue empties. Appends are also
   uid-deduped server-side, so a double-send is harmless either way;
   the ring still saves the wasted rebase-and-retry. */
var rollsFlushWriteId = null;
var rollsUidCounter = 0;
var rollsStatus = "";
function rollsFetchTimeout(url, opts, ms) {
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
/* fetch + body read raced against one timeout: rollsFetchTimeout
   races only fetch(), so a response whose headers arrive but whose
   body never does leaves the caller's .json() hanging — and an init
   hanging there keeps rollsInitInFlight true forever, so the init
   never retries (PR #19). The timeout matches rollsFetchTimeout's
   10 s default; on timeout the caller's .catch resets its in-flight
   flag and the next tick retries. The losing timer is cleared on
   settle, like rollsFetchTimeout's own. */
function rollsFetchJsonTimeout(url, ms) {
  var timer = null;
  var raced = Promise.race([
    rollsFetchTimeout(url, null, ms || 10000).then(function (r) { return r.json(); }),
    new Promise(function (_, reject) {
      timer = setTimeout(function () { reject(new Error("fetch timeout")); }, ms || 10000);
    })
  ]);
  raced.then(function () { if (timer) clearTimeout(timer); }, function () { if (timer) clearTimeout(timer); });
  return raced;
}
function rollsPostJson(url, obj) {
  return rollsFetchTimeout(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(obj)
  }).then(function (r) { return r.json().then(function (j) { return { status: r.status, j: j }; }); });
}
function rollsVisitorId() {
  try { if (window.DND_VISITS && window.DND_VISITS.id) return window.DND_VISITS.id(); } catch (e) {}
  try { return lsGet(STORAGE_KEYS.visitor); } catch (e) { return null; }
}
function rollsNewUid() {
  rollsUidCounter++;
  return "r-" + (rollsVisitorId() || "anon") + "-" + Date.now().toString(36) + "-" + rollsUidCounter;
}
/* The log as currently adopted (null until the first successful read). */
function rollsDoc() {
  return rollsAdopted || { hidden: false, entries: [] };
}
function rollsIsHidden() { return !!(rollsAdopted && rollsAdopted.hidden); }
function adoptRollsDoc(j) {
  /* Monotonic adopt (PR 3 review 6351589109 fix 1): a doc older than
     the one already adopted must not move the shared log backwards.
     Two hints in quick succession start two overlapping GETs, and the
     first answer can arrive last — adopting it would drop the newest
     roll from the log, and with polling now at 60 s the wrong state
     can sit there for up to a minute. Equal revs are not stale, and
     the first adopt has no adopted rev to regress from. */
  if (rollsAdopted && j.serverRev !== undefined && +j.serverRev < rollsServerRev) return;
  rollsAdopted = {
    hidden: !!j.hidden,
    entries: Array.isArray(j.entries) ? j.entries : []
  };
  rollsServerRev = Math.max(0, +j.serverRev || 0);
  rollsWriteId = j.writeId || null;
  rollsStatus = "";
  refreshSharedLogPanel();
}
function scheduleRollsRetry() {
  if (rollsRetryTimer) return;
  var delay = rollsRetryDelay;
  rollsRetryDelay = Math.min(15000, rollsRetryDelay * 2 + 1000);
  rollsRetryTimer = setTimeout(function () {
    rollsRetryTimer = null;
    flushRollsQueue(0);
  }, delay);
}
/* Send every queued append in one POST. A 409 (someone else wrote
   first) adopts the fresh log and retries once — an append never
   conflicts semantically, so the rebase is just a new baseRev. */
function flushRollsQueue(attempts) {
  if (!rollsInitDone || rollsKnownAbsent || rollsInFlight) return Promise.resolve(false);
  if (!rollsPendingAppends.length) { rollsFlushWriteId = null; return Promise.resolve(true); }
  var batch = rollsPendingAppends.slice();
  rollsInFlight = true;
  rollsStatus = "Saving…";
  refreshSharedLogPanel();
  if (!rollsFlushWriteId) rollsFlushWriteId = newWriteId();
  return rollsPostJson("/api/rolls", {
    baseRev: rollsServerRev,
    writeId: rollsFlushWriteId,
    ops: batch.map(function (e) { return { op: "append", entry: e }; })
  }).then(function (res) {
    rollsInFlight = false;
    var j = res.j;
    /* A 409 whose document ring contains this flush's write id
       means the flush already landed and its response was lost:
       treat it like a 200 — the entries are in the doc, so the
       uid-drop below clears the queue. */
    var ringHit = res.status === 409 && j && j.error === "conflict" &&
      rollsFlushWriteId && Array.isArray(j.writeIds) && j.writeIds.indexOf(rollsFlushWriteId) !== -1;
    if ((j && j.ok) || ringHit) {
      adoptRollsDoc(j);
      /* Drop every queued entry the server now holds (applied or
         duplicate-deduped) — what is left is genuinely unsent. */
      var held = {};
      (j.entries || []).forEach(function (x) { if (x.uid) held[x.uid] = true; });
      rollsPendingAppends = rollsPendingAppends.filter(function (e) { return !held[e.uid]; });
      /* The flush's id is spent whether or not more rolls queued
         while it was in flight: those are NEW appends, which must
         go under a fresh id — reusing this one would ring-hit and
         answer 200 without applying them (review 6136620670 fix 1).
         The other three stores clear unconditionally after a 200;
         rolls now does the same. */
      rollsFlushWriteId = null;
      rollsRetryDelay = 2000;
      rollsNoteSaved();
      if (rollsPendingAppends.length) scheduleRollsRetry();
      return true;
    }
    if (res.status === 409 && j && (j.error === "conflict" || j.error === "stale_client")) {
      adoptRollsDoc(j);
      if ((attempts || 0) < 2) return flushRollsQueue((attempts || 0) + 1);
      scheduleRollsRetry();
      return false;
    }
    if (res.status === 400) {
      /* A malformed batch: the server rejected it wholesale and
         nothing in it landed (e.g. a cantrip entry whose total
         is not a number — sanitizeEntry rejects it). When the
         server names the failing op (failedOpIndex, an index
         into the sent batch), drop exactly that entry by identity
         and re-flush the rest instead of retrying the same batch
         forever. Without a valid index the batch stays queued
         for the retry timer. The entry stays in the personal log
         (js/dice.js) — only the shared copy is dropped — so no
         toast: the shared log is best-effort. */
      var badRollsIdx = (j && typeof j.failedOpIndex === 'number') ? j.failedOpIndex : -1;
      if (badRollsIdx >= 0 && badRollsIdx < batch.length) {
        var badRoll = batch[badRollsIdx];
        rollsPendingAppends = rollsPendingAppends.filter(function (e) { return e !== badRoll; });
        try { console.warn('[sync] dropped rejected shared-roll entry: ' + (j.detail || j.error || 'bad_op')); } catch (e) {}
        return flushRollsQueue(0);
      }
      rollsStatus = "Not saved — retrying";
      scheduleRollsRetry();
      refreshSharedLogPanel();
      return false;
    }
    if (j && j.error === "blob_not_configured") {
      rollsKnownAbsent = true;
      rollsPendingAppends = [];
      rollsStatus = "";
      refreshSharedLogPanel();
      return false;
    }
    rollsStatus = "Not saved — retrying";
    scheduleRollsRetry();
    refreshSharedLogPanel();
    return false;
  }).catch(function () {
    rollsInFlight = false;
    rollsStatus = "Not saved — retrying";
    scheduleRollsRetry();
    refreshSharedLogPanel();
    return false;
  });
}
/* Called from logRoll (js/dice.js) for every roll. Fire-and-forget:
   the personal log and the toast never wait on it. */
function appendSharedRoll(entry) {
  if (!entry) return;
  var e = {
    uid: rollsNewUid(),
    visitorId: rollsVisitorId(),
    charName: String(entry.charName || ""),
    label: String(entry.label || ""),
    total: entry.total,
    detail: String(entry.detail || ""),
    kind: entry.kind || "",
    at: new Date().toISOString()
  };
  if (rollsKnownAbsent) return; /* no store: the personal log is the record */
  rollsPendingAppends.push(e);
  if (rollsInitDone) flushRollsQueue(0);
}
/* The DM hide toggle (DM Combat view). Immediate POST, no debounce;
   a 409 refetches and retries once. The write id is threaded through
   the recursion so the retry re-sends the same id (SYNC_PROTOCOL
   §5); a fresh toggle mints a fresh one. */
function setRollsHidden(hidden, attempts, writeId) {
  if (!rollsInitDone || rollsKnownAbsent) return Promise.resolve(false);
  if (!writeId) writeId = newWriteId();
  return rollsPostJson("/api/rolls", {
    baseRev: rollsServerRev,
    writeId: writeId,
    ops: [{ op: "setHidden", hidden: !!hidden }]
  }).then(function (res) {
    var j = res.j;
    var ringHit = res.status === 409 && j && j.error === "conflict" &&
      Array.isArray(j.writeIds) && j.writeIds.indexOf(writeId) !== -1;
    if ((j && j.ok) || ringHit) { adoptRollsDoc(j); rollsNoteSaved(); return true; }
    if (res.status === 409 && j && (j.error === "conflict" || j.error === "stale_client")) {
      adoptRollsDoc(j);
      if ((attempts || 0) < 2) return setRollsHidden(hidden, (attempts || 0) + 1, writeId);
      return false;
    }
    if (j && j.error === "blob_not_configured") { rollsKnownAbsent = true; return false; }
    return false;
  }).catch(function () { return false; });
}
/* ---- Rendering ------------------------------------------------------ */
function sharedLogEntryHtml(e) {
  /* Never render "Invalid Date": an entry whose `at` is not a valid
     date (a numeric-string timestamp from an old test entry, a
     hand-made log) shows with no timestamp at all. The server now
     coerces `at` to ISO on append, so new entries are always valid. */
  var t = "";
  try {
    if (e.at) {
      var d = new Date(e.at);
      if (d && !isNaN(d.getTime())) t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }
  } catch (err) { t = ""; }
  return "<div class='log-row'><span class='small-txt muted'>" + esc(t) + "</span> " +
    "<strong>" + esc(e.charName || "—") + "</strong> " + esc(e.label || "") +
    " — <strong>" + esc(e.total) + "</strong>" +
    (e.detail ? " <span class='small-txt muted'>" + esc(e.detail) + "</span>" : "") + "</div>";
}
/* The roster panel. When the log is hidden, non-DM browsers see the
   honest note instead of the entries. */
function sharedLogHtml() {
  var doc = rollsDoc();
  var h = "<h2>Party dice log</h2>";
  if (!rollsInitDone) {
    if (rollsKnownAbsent) return h + "<p class='small-txt muted'>The shared dice log isn't set up for this link yet — rolls are only in each character's own log.</p>";
    return h + "<p class='small-txt muted'>Loading the shared dice log…</p>";
  }
  if (doc.hidden) {
    return h + "<p class='small-txt muted'>Hidden by the DM — rolls are still logged, but only the DM can see them here. (The DM hide is a toggle on the DM's browser, not a login.)</p>" +
      (rollsStatus ? "<p class='small-txt muted'>" + esc(rollsStatus) + "</p>" : "");
  }
  if (!doc.entries.length) {
    return h + "<p class='small-txt muted'>No rolls yet — the next roll anyone makes shows up here.</p>";
  }
  var rows = doc.entries.slice(-10).reverse().map(sharedLogEntryHtml).join("");
  return h + "<div class='dice-log'>" + rows + "</div>" +
    (rollsStatus ? "<p class='small-txt muted'>" + esc(rollsStatus) + "</p>" : "");
}
/* The DM Combat view section: the DM always sees the log (even when
   hidden from the roster) plus the hide toggle. */
function dmSharedLogHtml() {
  var doc = rollsDoc();
  var h = "<h2>Party dice log</h2>" +
    "<p class='small-txt muted' style='margin:0 0 8px'>Everyone's rolls, newest first." +
    (doc.hidden ? " <strong>Hidden from the roster right now.</strong>" : " Shown on the roster.") +
    " Hiding is a toggle on this browser, not a login — anyone opening this DM view can show it again.</p>" +
    "<div style='margin:0 0 8px'><button class='small' id='dmRollsHideBtn'>" +
    (doc.hidden ? "Show party dice log" : "Hide party dice log") + "</button></div>";
  if (!rollsInitDone) {
    if (rollsKnownAbsent) return h + "<p class='small-txt muted'>The shared dice log isn't set up for this link yet.</p>";
    return h + "<p class='small-txt muted'>Loading the shared dice log…</p>";
  }
  if (!doc.entries.length) return h + "<p class='small-txt muted'>No rolls yet.</p>";
  return h + "<div class='dice-log'>" + doc.entries.slice().reverse().map(sharedLogEntryHtml).join("") + "</div>" +
    (rollsStatus ? "<p class='small-txt muted'>" + esc(rollsStatus) + "</p>" : "");
}
/* In-place refresh of whichever log panel is currently rendered (the
   roster re-renders whole on navigation; a poll must not rebuild the
   page under the user, so it only swaps the panel contents). */
function refreshSharedLogPanel() {
  try {
    var el = document.getElementById("sharedDiceLog");
    if (el) el.innerHTML = sharedLogHtml();
    var dm = document.getElementById("dmSharedDiceLog");
    if (dm) {
      dm.innerHTML = dmSharedLogHtml();
      var b = document.getElementById("dmRollsHideBtn");
      if (b) b.onclick = function () { setRollsHidden(!rollsIsHidden()); };
    }
  } catch (e) {}
  try { if (window.DND_SYNC && window.DND_SYNC.renderSyncStatus) window.DND_SYNC.renderSyncStatus(); } catch (e) {}
}
/* Sync-stats hooks (js/cloud.js owns the counters). */
function rollsNoteDocFetch() { try { if (window.DND_SYNC && window.DND_SYNC.noteDocFetch) window.DND_SYNC.noteDocFetch("rolls"); } catch (e) {} }
function rollsNoteSaved() { try { if (window.DND_SYNC && window.DND_SYNC.noteSaved) window.DND_SYNC.noteSaved(); } catch (e) {} }
function rollsFetchIfMoved(revs) {
  if (!rollsInitDone || rollsKnownAbsent) return Promise.resolve(false);
  if (revs) {
    var r = revs.rolls;
    if (r && r.rev === rollsServerRev && (r.writeId || null) === (rollsWriteId || null)) return Promise.resolve(false);
  }
  rollsNoteDocFetch();
  return rollsFetchTimeout("/api/rolls").then(function (r) { return r.json(); }).then(function (j) {
    if (!j || j.error) {
      if (j && j.error === "blob_not_configured") { rollsKnownAbsent = true; refreshSharedLogPanel(); }
      return false;
    }
    adoptRollsDoc(j);
    if (rollsPendingAppends.length) flushRollsQueue(0);
    return true;
  }).catch(function () { return false; });
}
function rollsInit() {
  if (rollsInitInFlight) return;
  rollsInitInFlight = true;
  rollsKnownAbsent = false;
  rollsNoteDocFetch();
  rollsFetchJsonTimeout("/api/rolls").then(function (j) {
    rollsInitInFlight = false;
    if (!j || j.error) {
      if (j && j.error === "blob_not_configured") {
        rollsInitDone = true;
        rollsKnownAbsent = true;
        refreshSharedLogPanel();
      }
      return;
    }
    rollsInitDone = true;
    adoptRollsDoc(j);
    if (rollsPendingAppends.length) flushRollsQueue(0);
  }).catch(function () {
    rollsInitInFlight = false;
    /* initDone stays false: the sync tick retries the init. */
  });
}
function rollsFlushBeacon() {
  if (!rollsInitDone || rollsKnownAbsent || !rollsPendingAppends.length || !rollsAdopted) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.sendBeacon) {
      if (!rollsFlushWriteId) rollsFlushWriteId = newWriteId();
      var blob = new Blob([JSON.stringify({
        baseRev: rollsServerRev,
        writeId: rollsFlushWriteId,
        ops: rollsPendingAppends.map(function (e) { return { op: "append", entry: e }; })
      })], { type: "application/json" });
      return navigator.sendBeacon("/api/rolls", blob);
    }
  } catch (e) {}
  return false;
}
if (typeof window !== "undefined" && window.DND_SYNC && window.DND_SYNC.register) {
  window.DND_SYNC.register({
    name: "rolls", initDone: function () { return rollsInitDone; }, init: rollsInit,
    knownAbsent: function () { return rollsKnownAbsent; },
    markAbsent: function () { rollsKnownAbsent = true; },
    getRev: function () { return rollsServerRev; }, getWriteId: function () { return rollsWriteId; },
    fetchIfMoved: rollsFetchIfMoved, flushBeacon: rollsFlushBeacon
  });
}
window.DND_ROLLS = {
  append: appendSharedRoll,
  setHidden: setRollsHidden,
  isHidden: rollsIsHidden,
  /* Current rolls save state for the sync-status readout
     ("" = nothing pending, "Saving…" / "Not saved — retrying"). */
  status: function () { return rollsStatus || ""; },
  entries: function () { return rollsDoc().entries; },
  init: rollsInit,
  pollNow: function () { return rollsFetchIfMoved(null); }
};
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", function () { rollsInit(); });
} else {
  rollsInit();
}
