/* Cloud sync for the Vercel-hosted sheet — ops protocol.
   See SYNC_PROTOCOL.md. The sheet's own save() still writes
   localStorage (offline cache). This wrapper also POSTs small typed
   ops to /api/party (Vercel Blob), debounced, and on load pulls the
   server copy first so every browser opening this link sees the same
   party. Clients never POST a whole document: ops are RECORDED at
   the moment the user acts (js/intents.js — a damage roll records
   adjustHp, a slot spend records updateCharacter, a delete records
   deleteCharacter) and the flush drains the recorded queue, in
   action order. The diff (js/sync-diff.js) survives only as the
   merge's fallback and for the bootstrap seed (see adoptPartyDoc
   and partyInit). The server applies the ops to its authoritative
   copy, bumps serverRev, and returns the new document, which the
   client adopts.
   A client that has not successfully read the server in this session
   may not write at all (init gate): this kills the 29 Nov 2026
   party-wipe vector, where a stale browser pushed its old copy over
   the live party, and the map init-race. */
(function () {
  var syncTimer = null;
  var partyFlushStreak = 0;

  /* ---- Sync stats (this-session counters for the More-menu readout) --
     versionsPolls counts /api/versions requests sent; fetches counts
     document GETs per store (init + poll); lastSavedAt is the time of
     the last successful flush (any store). All in-memory only: a reload
     resets them, and the UI says so. The Proof 5 live check reads
     these numbers instead of a DevTools Network tab (which the cloud
     browser cannot open). Map and rolls call the note* helpers through
     window.DND_SYNC (this file is an IIFE — they cannot see these
     locals directly). */
  var syncStats = { versionsPolls: 0, fetches: { party: 0, combat: 0, map: 0, rolls: 0 }, lastSavedAt: null };
  function noteVersionsPoll() { syncStats.versionsPolls++; renderSyncStatus(); }
  function noteDocFetch(store) { if (syncStats.fetches[store] !== undefined) { syncStats.fetches[store]++; renderSyncStatus(); } }
  function noteSaved() { syncStats.lastSavedAt = Date.now(); renderSyncStatus(); }

  function statusEl() { return document.getElementById('syncStatus'); }
  function setStatus(t) { var el = statusEl(); if (el) el.textContent = t; renderSyncStatus(); }
  var cloudConfigured = false;
  var SHARED_EXPLAINER = 'Shared cloud save — everyone opening this link sees the same party. Export JSON still works as a backup.';
  var LOCAL_EXPLAINER = 'Cloud save is not set up for this link yet, so characters are saved in this browser only. Export JSON as a backup.';
  function setExplainer() {
    var el = document.getElementById('cloudExplainer');
    if (el) el.textContent = cloudConfigured ? SHARED_EXPLAINER : LOCAL_EXPLAINER;
  }
  function fmtClock(ms) {
    try { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); } catch (e) { return ''; }
  }
  /* One worst-case save state across all stores, from the status
     texts the stores already publish: a conflict beats retrying,
     retrying beats saving, saving beats saved. */
  function computeSaveState() {
    var texts = [];
    try { var s = statusEl(); if (s) texts.push(s.textContent || ''); } catch (e) {}
    try { texts.push(window.__combatSyncText || ''); } catch (e) {}
    try { texts.push(window.__mapSyncText || ''); } catch (e) {}
    try { if (window.DND_ROLLS && window.DND_ROLLS.status) texts.push(window.DND_ROLLS.status()); } catch (e) {}
    var joined = texts.join(' | ');
    if (/conflict/i.test(joined)) return 'Sync conflict — reload to see the latest changes';
    if (/sync error/i.test(joined)) return 'Sync error — the server rejected the last change';
    if (/not saved|retrying/i.test(joined)) return 'Not saved to cloud — retrying';
    if (/saving/i.test(joined)) return 'Saving…';
    if (cloudConfigured) return 'Saved to cloud';
    return 'Saved locally in this browser';
  }
  /* The More-menu "Sync status" readout: versions polls, document
     fetches per store, last successful save, current save state.
     Counts are this browser session only (in-memory — a reload resets
     them). No-op when the panel is absent (old cached HTML, harness). */
  function renderSyncStatus() {
    var el = null;
    try { el = document.getElementById('syncStatusPanel'); } catch (e) {}
    if (!el) return;
    var f = syncStats.fetches;
    var last = syncStats.lastSavedAt ? fmtClock(syncStats.lastSavedAt) : '—';
    el.innerHTML = '<strong>Sync status</strong> <span class="small-txt muted">(this browser session only)</span><br>' +
      'Versions checks: <strong>' + syncStats.versionsPolls + '</strong> · ' +
      'Document fetches — party <strong>' + f.party + '</strong> · combat <strong>' + f.combat + '</strong> · map <strong>' + f.map + '</strong> · rolls <strong>' + f.rolls + '</strong><br>' +
      'Last saved to cloud: <strong>' + esc(last) + '</strong> · Save state: <strong>' + esc(computeSaveState()) + '</strong><br>' +
      'Live updates: <strong>' + esc(realtimeStatusText()) + '</strong>';
  }
  // "Not configured" is a normal state on staging (and on production
  // until the Blob store is connected) — it is not an error, so say so
  // calmly and never show the error code. A real cloud failure (a
  // configured store that rejects a save) still shows as a failure.
  function setLocalStatus() { setStatus('Saved locally in this browser'); setExplainer(); }
  function timeNow() {
    try { return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; }
  }

  // A fetch that gives up after `ms` instead of hanging forever: a
  // stalled POST must not leave `partyInFlight`/`combatInFlight`
  // stuck true, or every later save is silently dropped and sync dies.
  // The late response (if it ever arrives) is ignored — a retried POST
  // carries the same state. Plain Promise.race, no AbortController, so
  // it works in the test harness VM too.
  function fetchTimeout(url, opts, ms) {
    var timer = null;
    var raced = Promise.race([
      fetch(url, opts),
      new Promise(function (_, reject) {
        timer = setTimeout(function () { reject(new Error('fetch timeout')); }, ms || 10000);
      })
    ]);
    /* Clear the losing timer once the race settles: Promise.race
       never clears it, so every call left a 10s timer behind and the
       process stayed alive ~10s after the work was done (the suite's
       --local runs exited 10s after RESULT). The timer only exists to
       reject the race, so clearing it after settle changes nothing
       about the outcome; the same leak exists in real browsers, where
       it is harmless but sloppy. */
    raced.then(function () { if (timer) clearTimeout(timer); }, function () { if (timer) clearTimeout(timer); });
    return raced;
  }
  /* fetch + body read raced against one timeout: fetchTimeout races
     only fetch(), so a response whose headers arrive but whose body
     never does leaves the caller's .json() hanging — and an init
     hanging there keeps *InitInFlight true forever, so the init
     never retries and (before the PR #19 tick fix) the sync tick's
     pending gate never opened. The timeout matches fetchTimeout's
     10 s default; on timeout the caller's .catch resets its
     in-flight flag and the next tick retries. The losing timer is
     cleared on settle, like fetchTimeout's own. */
  function fetchJsonTimeout(url, opts, ms) {
    var timer = null;
    var raced = Promise.race([
      fetchTimeout(url, opts, ms || 10000).then(function (r) { return r.json(); }),
      new Promise(function (_, reject) {
        timer = setTimeout(function () { reject(new Error('fetch timeout')); }, ms || 10000);
      })
    ]);
    raced.then(function () { if (timer) clearTimeout(timer); }, function () { if (timer) clearTimeout(timer); });
    return raced;
  }
  function postJson(url, obj) {
    return fetchTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(obj)
    }).then(function (r) { return r.json().then(function (j) { return { status: r.status, j: j }; }); });
  }
  function sendBeaconJson(url, obj) {
    try {
      if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
        var blob = new Blob([JSON.stringify(obj)], { type: 'application/json' });
        return navigator.sendBeacon(url, blob);
      }
    } catch (e) {}
    return false;
  }

  // ---- Store registry + unified version-check tick -------------------
  // One poll tick serves every store (party, combat, map, rolls): it
  // reads /api/versions once and fetches only the documents whose
  // {rev, writeId} moved. Map and rolls register here from their own
  // modules; party and combat are native to this file. A store is
  // {name, initDone(), init(), knownAbsent(), getRev(), getWriteId(),
  // fetchIfMoved(revs), flushBeacon()}.
  var syncStores = [];
  function registerSyncStore(s) { syncStores.push(s); }

  var syncPollTimer = null;
  var syncPollDelay = 0;
  /* ---- Live transport (PR 3: Ably) -------------------------------------
     One shared realtime transport for the whole sheet, created lazily
     by createRealtime() (js/realtime.js — memoised, so the map reads
     the same instance's status for its label). connect() is called
     once, from wireRealtime() below; until it reports live the sheet
     polls exactly as before. The transport is owned here, not by the
     map: the hint handler below routes by store, so one socket serves
     party, combat, map and rolls. A browser with the map closed still
     receives map hints — but mapFetchIfMoved's own rev/writeId check
     makes that exactly what a poll tick would have done, so it costs
     nothing extra. */
  var realtimeTransport = null;
  var realtimeWired = false;
  function realtime() {
    if (!realtimeTransport) {
      try { realtimeTransport = (typeof createRealtime === 'function') ? createRealtime() : null; } catch (e) { realtimeTransport = null; }
    }
    return realtimeTransport;
  }
  function realtimeLive() {
    var t = realtime();
    try { return !!(t && t.status && t.status().live); } catch (e) { return false; }
  }
  /* The status line's live wording (PLAN.md §2.4): live means
     instant; down means the fast poll, and the interval named is the
     one actually in force. */
  function realtimeStatusText() {
    if (realtimeLive()) return 'Live — updates arrive instantly';
    var interval = syncPollInterval();
    return 'Live updates off — checking every ' + (interval === 4000 ? '4 seconds' : '15 seconds');
  }
  /* One hint from the live transport: {store, serverRev, writeId}.
     The store's own fetchIfMoved does the dedupe — a hint carrying
     this browser's own writeId, or a serverRev it already adopted,
     early-returns with no fetch — so the dispatcher only routes.
     Hidden tabs ignore hints entirely (no re-fetch); on becoming
     visible the visibilitychange handler ticks once, the existing
     path. A hint for an unknown store, or for a store that has not
     initialised, is dropped. */
  function handleRealtimeHint(data) {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!data || typeof data.store !== 'string') return;
    var rev = +data.serverRev;
    if (!isFinite(rev)) return;
    var store = null;
    for (var i = 0; i < syncStores.length; i++) {
      if (syncStores[i].name === data.store) { store = syncStores[i]; break; }
    }
    if (!store || !store.initDone() || store.knownAbsent()) return;
    /* A hint for an older rev than the adopted document is stale
       (a delayed delivery, or our own earlier write): it can never
       carry newer data, so drop it without a fetch. An equal rev
       still goes through fetchIfMoved, which compares writeIds. */
    try {
      var adopted = store.getRev();
      if (typeof adopted === 'number' && rev < adopted) return;
    } catch (e) {}
    var revs = {};
    revs[data.store] = { rev: rev, writeId: (data.writeId || null) };
    try { store.fetchIfMoved(revs); } catch (e) {}
  }
  /* Wire the transport once: hints route to the stores, and
     connection changes re-arm the poller at the interval in force.
     On reconnect the socket may have missed hints while down, so
     the client does one immediate versions check — the same
     catch-up a returning tab gets. connect() is fire-and-forget
     here: the poller keeps running until the connection callback
     says otherwise, so a slow or failed connect never blocks a tick. */
  function wireRealtime() {
    var t = realtime();
    if (!t || realtimeWired) return;
    realtimeWired = true;
    try {
      if (t.on) {
        t.on('updated', handleRealtimeHint);
        t.on('connection', function (state) {
          if (state && state.live) syncTickNow();
          scheduleSyncTick();
          renderSyncStatus();
        });
      }
      var p = t.connect ? t.connect() : null;
      if (p && typeof p.catch === 'function') p.catch(function () {});
    } catch (e) {}
  }
  function syncPollInterval() {
    /* While the live transport is connected the poll is only a
       60-second safety net (PLAN.md §2.4, decision E: fast polling
       resumes the moment the socket is down). */
    if (realtimeLive()) return 60000;
    var inFight = (typeof combat !== 'undefined' && combat.active) || (typeof fightMode !== 'undefined' && fightMode);
    var mapOpen = (typeof mapView !== 'undefined' && mapView);
    return (inFight || mapOpen) ? 4000 : 15000;
  }
  function scheduleSyncTick() {
    /* A hidden tab polls nothing — and the guard lives HERE, not
       only in startSyncPoller: the timer callback and the show/focus
       handlers call this directly after an async tick, so hiding
       mid-tick would otherwise re-arm the timer (a hidden tab
       polling indefinitely — review of PR #4, 1 Dec 2026). */
    if (typeof document !== 'undefined' && document.hidden) return;
    /* No store configured (e.g. the harness stub, or a link whose Blob
       store was never connected): do not spin the poller. */
    if (syncStores.length && syncStores.every(function (s) { return s.knownAbsent(); })) return;
    var want = syncPollInterval();
    if (syncPollTimer) {
      if (syncPollDelay === want) return;
      clearTimeout(syncPollTimer);
      syncPollTimer = null;
    }
    syncPollDelay = want;
    syncPollTimer = setTimeout(function () {
      syncPollTimer = null;
      syncTickNow().then(function () { scheduleSyncTick(); });
    }, want);
  }
  function startSyncPoller() {
    if (syncStores.length && syncStores.every(function (s) { return s.knownAbsent(); })) return;
    /* A hidden tab polls nothing: nobody is looking at it. The
       visibilitychange and focus handlers below tick immediately and
       resume the loop when the tab comes back, so a returning tab
       catches up at once. */
    if (typeof document !== 'undefined' && document.hidden) return;
    /* Start the live transport (once): until it reports live the
       poller runs exactly as before, so a failed connect changes
       nothing. */
    wireRealtime();
    scheduleSyncTick();
  }
  function stopSyncPoller() {
    if (syncPollTimer) { clearTimeout(syncPollTimer); syncPollTimer = null; syncPollDelay = 0; }
  }
  var syncTickInFlight = null;
  function syncTickNow() {
    /* Returning to a tab fires both visibilitychange and window
       focus, and each ticks — two /api/versions reads and two
       concurrent /api/party fetches, with the older response able
       to land second and drag partyServerRev backwards until the
       next tick (a flush in that window 409s and heals: churn,
       not loss). Share one in-flight tick instead — a second
       caller gets the same promise, and scheduleSyncTick is
       idempotent, so the loop is armed once (review of PR #4,
       1 Dec 2026). The shared promise resolves only once every
       store's fetchIfMoved has settled (syncTickNowRun waits for
       them below), so a second tick that starts after /api/versions
       returns but before the party GET lands still shares the
       in-flight tick instead of issuing a second GET (review
       6143093160, 2 Dec 2026). */
    if (syncTickInFlight) return syncTickInFlight;
    syncTickInFlight = syncTickNowRun().then(function (v) { syncTickInFlight = null; return v; }, function (e) { syncTickInFlight = null; throw e; });
    return syncTickInFlight;
  }
  function syncTickNowRun() {
    /* A deferred render (someone was typing when a remote state
       arrived) runs now that focus has moved. */
    if (typeof combatRenderPending !== 'undefined' && combatRenderPending && !isTyping()) {
      combatRenderPending = false;
      try { refreshCombat(); } catch (e) {}
    }
    /* Same for a deferred sheet render — but only while a sheet is
       still open: renderSheet() shows the sheet view, so flushing
       after the player navigated back to the roster would yank them
       out of it. flushSheetRender() drops the pending render in
       that case (and when the player opened a different character
       meanwhile); the roster already shows the adopted state. */
    if (typeof sheetRenderPending !== 'undefined' && sheetRenderPending && !isTyping()) {
      try { flushSheetRender(); } catch (e) {}
    }
    /* Inits first: a store that has not read the server yet may not
       be polled, and may not write — but one store's pending init
       must not block the others' polling. Each store's fetchIfMoved
       already no-ops until its own init completes, so kick the
       pending inits off and keep going to the versions poll: on the
       old code a single store stuck in init-pending (a stalled
       response body wedges its *InitInFlight true forever, PR #19)
       returned false here on every tick, so no store ever fetched
       and the map never updated. */
    var pending = syncStores.filter(function (s) { return !s.initDone() && !s.knownAbsent(); });
    pending.forEach(function (s) { try { s.init(); } catch (e) {} });
    if (syncStores.length && syncStores.every(function (s) { return s.knownAbsent(); })) {
      stopSyncPoller();
      return Promise.resolve(false);
    }
    /* Wait for every store's fetch to settle before the tick
       resolves: syncTickNow's in-flight guard is the only thing
       stopping a second tick from issuing a second concurrent
       GET /api/party while the first is still in flight (review
       6143093160, 2 Dec 2026). Each fetchIfMoved already swallows
       its own failures, but guard the call itself too, so a
       synchronous throw cannot reject the tick. */
    function fetchAllStores(revs) {
      return Promise.all(syncStores.map(function (s) {
        if (s.knownAbsent()) return false;
        try {
          var p = s.fetchIfMoved(revs);
          return (p && typeof p.catch === 'function') ? p.catch(function () { return false; }) : p;
        } catch (e) { return false; }
      }));
    }
    /* A stalled response BODY stops all polling: fetchTimeout races
       only fetch(), so a body that never arrives leaves
       syncTickInFlight set forever and every later tick returns the
       same pending promise. Race the whole store round against its
       own timeout (12 s in production) — on a timeout the tick
       resolves and the guard clears, so the next tick can run; the
       hung read is abandoned (a late adopt, if it ever lands, is
       guarded the same as any delayed response). The timeout is
       overridable via window.DND_SYNC._storeRoundTimeoutMs so the
       suite can pin the behaviour without waiting 12 s (review
       6145098172, 2 Dec 2026). */
    function storeRoundTimeoutMs() {
      try {
        if (typeof window !== 'undefined' && window.DND_SYNC && window.DND_SYNC._storeRoundTimeoutMs) return window.DND_SYNC._storeRoundTimeoutMs;
      } catch (e) {}
      return 12000;
    }
    function fetchAllStoresTimed(revs) {
      var timerId = null;
      var timeout = new Promise(function (resolve) {
        timerId = setTimeout(function () { resolve(false); }, storeRoundTimeoutMs());
      });
      return Promise.race([fetchAllStores(revs), timeout]).then(function (v) {
        if (timerId) clearTimeout(timerId);
        return v;
      });
    }
    noteVersionsPoll();
    return fetchTimeout('/api/versions').then(function (r) { return r.json(); }).then(function (v) {
      if (!v || v.error) {
        if (v && v.error === 'blob_not_configured') {
          /* One tick is one verdict: while a store is still
             initialising, its own init already delivered this
             tick's "no store" verdict — counting the versions
             answer too would double-count a single observation
             towards the latch (PR #19: the tick now polls
             versions even while a store is pending, so without
             this the map latched after two inits instead of
             three). The init retries keep counting; once nothing
             is pending the verdict lands here as before. */
          if (!pending.length) {
            syncStores.forEach(function (s) { if (s.markAbsent) s.markAbsent(); });
            stopSyncPoller();
          }
          return false;
        }
        /* Versions unreadable: fall back to fetching each document
           directly (safe, one tick). */
        return fetchAllStoresTimed(null).then(function () { return false; });
      }
      return fetchAllStoresTimed(v).then(function () { return true; });
    }).catch(function () {
      return fetchAllStoresTimed(null).then(function () { return false; });
    });
  }
  function flushAllBeacon() {
    syncStores.forEach(function (s) { try { if (s.flushBeacon) s.flushBeacon(); } catch (e) {} });
  }
  if (typeof window !== 'undefined') {
    window.DND_SYNC = {
      register: registerSyncStore,
      tickNow: syncTickNow,
      flushBeacon: flushAllBeacon,
      startPoller: startSyncPoller,
      stopPoller: stopSyncPoller,
      noteVersionsPoll: noteVersionsPoll,
      noteDocFetch: noteDocFetch,
      noteSaved: noteSaved,
      renderSyncStatus: renderSyncStatus,
      /* Called by js/intents.js when an intent is recorded: the store
         is dirty (so the beacon guard and the retry logic see the
         pending work) and the debounced flush is queued. */
      markPartyDirty: function () { partyPending = true; partyFlushStreak = 0; queueCloudSave(); },
      /* Flush a pending sheet render NOW (js/bindings.js calls this
         when the deferred input commits, so the stale sheet lives
         only until the edit lands, not until the next poll tick).
         clearSheetRenderPending is called by renderSheet() itself:
         a render by any other path already shows the latest state,
         so the pending flag (and its toast) must not fire again on
         the next tick. */
      flushSheetRender: function () { try { return flushSheetRender(); } catch (e) { return false; } },
      clearSheetRenderPending: function () { sheetRenderPending = false; sheetRenderPendingName = ''; sheetRenderPendingId = null; sheetRenderPendingSilent = false; },
      stats: function () {
        return {
          versionsPolls: syncStats.versionsPolls,
          fetches: { party: syncStats.fetches.party, combat: syncStats.fetches.combat, map: syncStats.fetches.map, rolls: syncStats.fetches.rolls },
          lastSavedAt: syncStats.lastSavedAt
        };
      },
      /* Live-transport seams (PR 3): the poll interval in force
         (60000 while the live transport is connected, 4000/15000
         otherwise), the hint entry point the transport calls (and
         the suite drives directly), and the status line's live
         wording. */
      pollInterval: syncPollInterval,
      receiveHint: handleRealtimeHint,
      realtimeStatus: realtimeStatusText
    };
  }

  // ---- Party sync ------------------------------------------------------
  // Per-store state: adopted (last server doc adopted), serverRev /
  // writeId (what was adopted), initDone (successfully read the server
  // in this session — the init gate), pending (local mutations since
  // the last successful flush), inFlight, conflict.
  var partyAdopted = null;
  var partyServerRev = 0;
  var partyWriteId = null;
  var partyInitDone = false;
  var partyInitInFlight = false;
  var partyKnownAbsent = false;
  var partyPending = false;
  var partyInFlight = false;
  var partyConflict = false;
  var partyConflictAttempts = 0;
  var partyRetryTimer = null;
  var partyRetryDelay = 2000;
  /* This flush's write id (SYNC_PROTOCOL.md §5): minted once per
     flush, sent in the POST, and KEPT across a lost response so the
     retry re-sends the SAME id — the server's ring then recognises
     the retry as a duplicate instead of a new write. Cleared when
     the flush resolves (200, or a 409 whose ring contains the id),
     when the op list empties, or when an adopt leaves nothing
     pending. A later flush always mints a fresh id. */
  var partyFlushWriteId = null;
  /* The op list the flush behind partyFlushWriteId carries (review
     6138270326 fix 1): FROZEN when the id is minted, re-sent verbatim
     by retries and the beacon. Recomputing the diff on a retry would
     fold edits made since the POST into the same id — and the server
     ring-hits that id (the first attempt already landed), so the
     merged op list never applies, and the snapshot merge then
     discards the meanwhile edit. Edits made after the mint wait for
     the id to resolve, then go under a fresh id. Cleared with the
     id. The server rejects an upsert for a tombstoned id, so a
     frozen op can never resurrect a character another browser
     deleted while the attempt was uncertain. */
  var partyFlushOps = null;
  /* The party as it stood when the flush behind partyFlushWriteId
     was minted (review 6136246335 fix 2, frozen by 6138270326 fix
     1): the state whose ops the POST carried. When the server doc's
     ring holds the id, the flush landed — and the doc may also hold
     writes other browsers made after mine, so a flushed adopt (keep
     local as-is) would silently revert them. Instead adoptPartyDoc
     merges against this snapshot: mergeParty(snapshot, serverDoc,
     local) keeps edits made since the POST and adopts the other
     writers' changes. Frozen when the id is minted — refreshing it
     on every attempt was itself a lost update (review 6138270326
     fix 1): the retry's snapshot was the post-edit state, so the
     ring-landed merge saw no local diff and the meanwhile edit
     vanished. It moves only by REBASE, never by refresh (review
     6140222628 fix 1): on a plain-merge adopt that keeps the flush
     id alive, adoptPartyDoc rebases it — mergeParty(baseline,
     serverDoc, snapshot) — so it keeps describing exactly the
     state the frozen ops produce against the newly adopted doc.
     The ruleset is rebased by the same rule (review 6141964384
     fix 1): snapshot == baseline means the frozen ops didn't
     change it, so it takes the server's; otherwise it keeps the
     snapshot's (my frozen change) — keeping the mint-time
     ruleset unconditionally let a ring-landed adopt read the
     other writer's later ruleset change as my own and revert it.
     Refreshing it to the post-adopt local state instead (the
     6138270326 refinement) folded edits made during the POST
     flight into the snapshot, so they vanished with "Saved to
     cloud" when the frozen retry ring-landed. On alreadyMine the
     snapshot is left alone, and a ring-landed adopt spends the id,
     so it never moves there either. Cleared with the id. */
  var partyFlushSnapshot = null;
  /* The party as loaded from localStorage, before any edit this
     session: the baseline a first adopt merges against when this
     session already made edits (the edit set is diff(baseline,
     local); the stale cache itself is never the baseline). */
  var partyLoadBaseline = null;
  try { partyLoadBaseline = { characters: syncClone(state.characters), ruleset: state.ruleset || '5e2014' }; } catch (e) {}

  function partyDocFrom(j) {
    return {
      characters: Array.isArray(j.characters) ? j.characters : [],
      deletedCharacters: Array.isArray(j.deletedCharacters) ? j.deletedCharacters : [],
      ruleset: j.ruleset || '5e2014'
    };
  }
  /* Adopt a server party document: merge it into local state with the
     3-way merge (local edits win for the characters they touch;
     everything else adopts the server; server tombstones drop the
     character locally). When this session made no edits, the merge is
     a wholesale adopt — the server is the truth for a fresh load.
     Two adopts must NOT run the merge, because the server document
     already contains this session's edits and a relative op rebased
     onto it would apply twice (adjustHp -7 onto a server HP that
     already includes the -7 lands -14): (a) the success path of
     flushPartyOps, where the response document is exactly the result
     of the ops just flushed — pass { flushed: true } and the local
     state is kept as-is, the new document only becoming the baseline
     (the queue then holds only intents recorded DURING the
     flush); (b) a redundant re-adopt of the document this browser
     already holds (a stale versions poll fetching my own last write)
     — detected by serverRev + writeId matching what is already
     adopted. In both cases server tombstones still drop the character
     locally: a delete always wins.
     A third case DOES merge, but against the POST-time snapshot,
     not the adopted baseline (review 6136246335 fixes 1+2): when
     partyFlushWriteId is set and the doc's writeIds ring holds it,
     the pending flush LANDED — whatever the response path was (a
     200, a 409, or a poll that arrived while the response was in
     flight). Merging against the old baseline would rebase my own
     delta onto a server HP that already includes it (the in-combat
     poll double-apply), and a flushed adopt would keep local state
     that lacks writes other browsers made after mine (silently
     reverting them). mergeParty(snapshot, serverDoc, local) does
     neither: the snapshot is the state whose ops the POST carried,
     so local edits relative to it are exactly the edits made since
     the POST. When the response document IS my flush's result
     (j.writeId === partyFlushWriteId) this merge reduces to the
     flushed adopt, server-generated drop entries included
     (mergePartyChar folds server-only dice entries in). */
  /* Reconcile the local HP with the adopted document after a flush
     success (roadmap item 2). A flushed intent's server effect can
     differ from its local effect — a heal at full HP is a local
     no-op but a real +n on the server after a rebase — so the local
     HP is stale until the flushed intents are folded in. For every
     character in both the adopted doc and the local state, the local
     HP becomes the adopted HP folded with the still-uncovered HP
     intents for that character (none, in the common case, so the
     local simply takes the server's HP). Without this the next merge
     misreads the gap as a deliberate local change and rebases it
     back, leaving the local HP stuck. Only HP needs this: every
     other field is set to the intent's value, which the server
     applies verbatim. Combat and map do not need it — their adopts
     always merge, which reconciles them. */
  function reconcilePartyHpAfterFlush(serverDoc) {
    if (typeof partyApplyHpDelta !== 'function') return;
    var adoptedById = {};
    (serverDoc.characters || []).forEach(function (c) { adoptedById[c.id] = c; });
    var remaining = (typeof partyIntents !== 'undefined') ? partyIntents : [];
    state.characters.forEach(function (lc) {
      var ac = adoptedById[lc.id];
      if (!ac || !ac.hp) return;
      var hp = syncClone(ac.hp);
      remaining.forEach(function (op) {
        if (!op || typeof op !== 'object') return;
        if (op.op === 'adjustHp' && op.id === lc.id && typeof op.delta === 'number') hp = partyApplyHpDelta(syncClone(hp), op.delta);
        else if (op.op === 'updateCharacter' && op.id === lc.id && op.fields && op.fields.hp) hp = syncClone(op.fields.hp);
      });
      lc.hp = hp;
    });
  }
  /* Ring-landed merge follow-up: the merge takes the POST-time
     snapshot as its baseline, and its dice-log rule drops baseline
     entries the server does not hold (the clear rule). On this path
     the baseline is MY snapshot, so an entry in the snapshot and
     still local but absent from the server is usually a local-only
     entry — a cast announcement, dropped at record time and never
     sent — which the merge would wipe from the local log. Restore
     exactly those: in the snapshot and still local, but in NEITHER
     the server doc NOR the last adopted doc. The adopted-doc check
     is what keeps a genuine clear working: entries another browser
     cleared were on the server when last adopted, so they are in
     the adopted doc and are NOT restored. */
  function restoreLocalOnlyDiceLog(mergedChars, localChars, snapshotDoc, serverDoc, adoptedDoc) {
    if (!mergedChars || !localChars) return mergedChars;
    var snapById = syncById(snapshotDoc && snapshotDoc.characters);
    var servById = syncById(serverDoc && serverDoc.characters);
    var adopById = syncById(adoptedDoc && adoptedDoc.characters);
    return mergedChars.map(function (mc) {
      var lc = null;
      localChars.forEach(function (c) { if (c.id === mc.id) lc = c; });
      var sc = snapById[mc.id], sv = servById[mc.id], ad = adopById[mc.id];
      if (!lc || !sc) return mc;
      var snapUids = {}, servUids = {}, adopUids = {}, mergedUids = {};
      (sc.diceLog || []).forEach(function (e) { if (e && e.uid) snapUids[e.uid] = true; });
      ((sv && sv.diceLog) || []).forEach(function (e) { if (e && e.uid) servUids[e.uid] = true; });
      ((ad && ad.diceLog) || []).forEach(function (e) { if (e && e.uid) adopUids[e.uid] = true; });
      (mc.diceLog || []).forEach(function (e) { if (e && e.uid) mergedUids[e.uid] = true; });
      var restore = [];
      (lc.diceLog || []).forEach(function (e) {
        if (e && e.uid && snapUids[e.uid] && !servUids[e.uid] && !adopUids[e.uid] && !mergedUids[e.uid]) restore.push(syncClone(e));
      });
      if (!restore.length) return mc;
      var out = syncClone(mc);
      out.diceLog = restore.concat(out.diceLog || []).slice(0, 60);
      return out;
    });
  }

  /* Did this adopt bring a change ANOTHER browser made to the open
     character? (Toast misfire, Paul 4 Dec 2026.) The re-render that
     follows an adopt must happen whenever the open character's object
     was replaced — the sheet has to re-bind — but the "Sheet
     refreshed / updated on another browser" toast must only fire for
     a genuine remote change. Two adopts replace the object without
     any remote change, and both toasted on every action:
       (a) the first adopt of a session replaces every character
           wholesale (ensureShape always builds a new object);
       (b) an own-write adopt replaces the open object whenever the
           local copy differs from the server's only by local-only
           dice-log entries — cast announcements (total "Cast" / "—",
           dropped at record time, never sent). The entries sit in
           the local log (cap 60), so every later flush adopts a doc
           that still lacks them, mergeParty takes the "adopt the
           server's value" branch, and the toast fires again — which
           is why it showed on essentially every action after a cast.
     `before` is the pre-merge local copy (cloned: the merge mutates
     the live object in place). The comparison ignores exactly the
     local-only class: entries this browser holds that the server
     lacks are remote ONLY when they could have been sent — a numeric
     total that is not still queued as an appendRoll intent. Entries
     the server holds that this browser had not seen are remote
     (another browser's roll, or a drop entry it caused). A server
     entry this browser holds with different content is remote too.
     The log is compared by entry identity, not array order: the
     merge restores local-only entries at the front, so order alone
     is not a change. */
  function partyAdoptRemoteChange(before, serverDoc) {
    if (!before || !before.id) return true;
    var serverChar = null;
    (serverDoc.characters || []).forEach(function (c) { if (c && c.id === before.id) serverChar = c; });
    if (!serverChar) return false;
    var i, f;
    for (i = 0; i < PARTY_UPDATE_FIELDS.length; i++) {
      f = PARTY_UPDATE_FIELDS[i];
      if (f === 'diceLog') continue;
      if (syncCanonicalJson(before[f]) !== syncCanonicalJson(serverChar[f])) return true;
    }
    function entryKey(e) {
      if (!e || typeof e !== 'object') return null;
      if (e.uid) return 'uid:' + e.uid;
      return 'legacy:' + String(e.label || '') + '|' + String(e.total) + '|' + String(e.detail || '');
    }
    var queuedUids = {};
    if (typeof partyIntents !== 'undefined') {
      partyIntents.forEach(function (op) {
        if (op && op.op === 'appendRoll' && op.id === before.id && op.entry && op.entry.uid) queuedUids[op.entry.uid] = true;
      });
    }
    var beforeByKey = {}, serverByKey = {};
    (before.diceLog || []).forEach(function (e) { var k = entryKey(e); if (k) beforeByKey[k] = e; });
    (serverChar.diceLog || []).forEach(function (e) { var k = entryKey(e); if (k) serverByKey[k] = e; });
    var k;
    for (k in serverByKey) {
      if (!beforeByKey[k]) return true;
      if (syncCanonicalJson(beforeByKey[k]) !== syncCanonicalJson(serverByKey[k])) return true;
    }
    for (k in beforeByKey) {
      if (!serverByKey[k]) {
        var be = beforeByKey[k];
        if (be && !isFinite(+be.total)) continue;
        if (be && be.uid && queuedUids[be.uid]) continue;
        return true;
      }
    }
    return false;
  }
  function adoptPartyDoc(j, rejected, opts) {
    var serverDoc = partyDocFrom(j);
    var activeBefore = state.activeId ? activeChar() : null;
    /* Clone: the merge below mutates the live object in place
       (mergePartyChar), so the reference alone cannot say what the
       open character looked like before this adopt. */
    var openBefore = activeBefore ? syncClone(activeBefore) : null;
    /* Rolls that arrived from another browser this session count as
       "this session" for the quick bar's Last roll pill (js/dice.js):
       note every diceLog entry identity this browser already had, so
       the entries that appear only after the merge can be marked.
       The FIRST adopt of a session is the baseline and marks nothing
       — its entries are the server's history, not rolls made while
       this browser was open (marking them would show a days-old roll
       as "Last roll", the bug this fixes). */
    var firstAdopt = !partyAdopted;
    var diceBefore = {};
    try {
      state.characters.forEach(function (ch) {
        (ch.diceLog || []).forEach(function (e) { diceBefore[diceEntryId(e)] = true; });
      });
    } catch (e) {}
    if (rejected && rejected.length) {
      var drop = {};
      rejected.forEach(function (r) { if (r.op === 'upsertCharacter' && r.id) drop[r.id] = true; });
      var droppedNames = [];
      state.characters.forEach(function (c) { if (drop[c.id]) droppedNames.push(c.name); });
      if (droppedNames.length) {
        state.characters = state.characters.filter(function (c) { return !drop[c.id]; });
        if (state.activeId && !activeChar()) state.activeId = null;
        showToast('Character removed', '—', droppedNames.join(', ') + ' was deleted on another browser, so it is gone here too.', '');
      }
    }
    /* Monotonic adopt (review 6138270326 fix 2): a doc older than
       the one already adopted must not move partyAdopted backwards.
       A delayed 200 can arrive after a poll already adopted a newer
       doc, and adopting the older doc would rebase the local delta
       onto a server HP that already includes another writer's, then
       double-apply it (adopted regresses to rev 2, local 32 diffed
       against 37 gives adjustHp -5, which 409s, rebases and lands
       at 27). The rejected handling above still runs: a stale
       response's rejected upserts are still dropped locally. Equal
       revs are not stale (the redundant re-adopt case), and the
       first adopt has no adopted rev to regress from. */
    if (partyAdopted && j.serverRev !== undefined && +j.serverRev < partyServerRev) return;
    var ringLanded = false;
    if (!partyAdopted && !partyPending) {
      /* Fresh load, no edits this session: server wins wholesale. */
      state.characters = serverDoc.characters.map(ensureShape);
      if (state.activeId && !activeChar()) state.activeId = null;
      if (serverDoc.ruleset) state.ruleset = serverDoc.ruleset;
      origSave();
    } else {
      var baseline = partyAdopted || partyLoadBaseline || { characters: [], deletedCharacters: [], ruleset: '5e2014' };
      /* A local absence stands as a delete ONLY when a
         deleteCharacter intent is pending for that id (roadmap
         item 2): a character disappearing from local state any
         other way must never delete on the server, and the merge
         restores it instead. The merge also takes the pending
         intents themselves, so a field a pending intent touches
         is preserved from local even when its value nets back
         to the baseline (A->B->A) — the diff alone would lose
         it to the server's intermediate value (seed 4243).
         Computed once here so both the ring-landed merge and the
         plain merge below take the same pending set. */
      var pendingDeletes = {};
      if (typeof partyIntents !== 'undefined') {
        partyIntents.forEach(function (op) { if (op.op === 'deleteCharacter' && op.id) pendingDeletes[op.id] = true; });
      }
      /* Ring-landed flush (review 6136246335 fixes 1+2): the pending
         flush's id is in the doc's ring, so the flush LANDED — on
         any response path, including a poll that arrived while the
         response was in flight. Merge against the POST-time
         snapshot (see the header comment), not the old baseline. */
      ringLanded = !!(partyFlushWriteId && partyFlushSnapshot &&
        Array.isArray(j.writeIds) && j.writeIds.indexOf(partyFlushWriteId) !== -1);
      var alreadyMine = !!(opts && opts.flushed) ||
        !!(partyAdopted && j.serverRev !== undefined && +j.serverRev === partyServerRev && (j.writeId || null) === (partyWriteId || null));
      if (ringLanded) {
        var preMergePartyChars = state.characters;
        state.characters = mergeParty(partyFlushSnapshot, serverDoc, state.characters, pendingDeletes, (typeof partyIntents !== 'undefined') ? partyIntents : undefined);
        state.characters = restoreLocalOnlyDiceLog(state.characters, preMergePartyChars, partyFlushSnapshot, serverDoc, partyAdopted);
      } else if (alreadyMine) {
        /* This document already contains my edits (see the header
           comment): no merge — keep the live local state, dropping
           only characters the server tombstoned. The queue then
           holds only intents recorded since this document. The local
           HP is reconciled with the adopted doc (see
           reconcilePartyHpAfterFlush): a flushed intent's server
           effect can differ from its local effect, and without the
           reconciliation the next merge would misread the gap as a
           deliberate local change. */
        var tombMine = serverDoc.deletedCharacters || [];
        if (tombMine.length) {
          state.characters = state.characters.filter(function (c) { return tombMine.indexOf(c.id) === -1; });
        }
        reconcilePartyHpAfterFlush(serverDoc);
        if (opts && opts.flushed) {
          /* The server can add dice-log entries of its own while
             applying my ops — adjustHp's "drops to 0 HP" entry, which
             the client cannot know the outcome of from stale HP.
             Keeping local state as-is left those entries out of the
             local log, and the next diff then saw "local empty,
             adopted non-empty" and emitted a clearDiceLog that
             deleted the very entry the server just wrote. Pull in
             server entries whose uid is in NEITHER the adopted doc
             (the baseline) NOR the local log: that is exactly the
             server-generated set. Entries in the adopted doc but
             missing locally are a clear this session made (possibly
             during the POST flight) — those are NOT pulled back, so
             a genuine clear still lands on the next flush. Uid'd
             entries only: legacy entries without a uid are never
             pulled in, for the same reason. */
          var adoptedLogUids = {};
          (partyAdopted && partyAdopted.characters || []).forEach(function (ac) {
            (ac.diceLog || []).forEach(function (e) { if (e && e.uid) adoptedLogUids[e.uid] = true; });
          });
          var serverById = syncById(serverDoc.characters);
          state.characters.forEach(function (ch) {
            var s = serverById[ch.id];
            if (!s) return;
            var lLog = Array.isArray(ch.diceLog) ? ch.diceLog : [];
            var seen = {};
            lLog.forEach(function (e) { if (e && e.uid) seen[e.uid] = true; });
            var missing = [];
            (Array.isArray(s.diceLog) ? s.diceLog : []).forEach(function (e) {
              if (e && e.uid && !seen[e.uid] && !adoptedLogUids[e.uid]) missing.push(syncClone(e));
            });
            if (missing.length) ch.diceLog = missing.concat(lLog).slice(0, 60);
          });
        }
      } else {
        /* Rebase the mint snapshot, not local (review 6140222628
           fix 1): the snapshot must describe the state the FROZEN
           ops produce, and the adopt just moved the server doc
           underneath it. Rebasing it — mergeParty(baseline,
           serverDoc, snapshot) — folds the other writer's delta
           into it while keeping exactly my frozen delta, so the
           ring-landed merge later still sees edits made since the
           POST as a local diff. Refreshing it to the post-adopt
           local state instead (the 6138270326 refinement) folded
           those edits INTO the snapshot, so they vanished with
           "Saved to cloud" when the frozen retry ring-landed. The
           ruleset is rebased by the same rule (review 6141964384
           fix 1): if the snapshot's ruleset equals the baseline's,
           the frozen ops didn't change it, so it takes the
           server's; otherwise it keeps the snapshot's (my frozen
           change). Keeping the mint-time ruleset unconditionally
           let a ring-landed adopt read the other writer's later
           ruleset change as my own and revert it. On
           alreadyMine the snapshot is left alone: the doc already
           contains my edits, so nothing moved underneath it. */
        if (partyFlushWriteId && partyFlushSnapshot) {
          partyFlushSnapshot = { characters: mergeParty(baseline, serverDoc, syncClone(partyFlushSnapshot.characters)), ruleset: ((partyFlushSnapshot.ruleset || '5e2014') === (baseline.ruleset || '5e2014') && serverDoc.ruleset) ? serverDoc.ruleset : partyFlushSnapshot.ruleset };
        }
        state.characters = mergeParty(baseline, serverDoc, state.characters, pendingDeletes, (typeof partyIntents !== 'undefined') ? partyIntents : undefined);
        /* Bootstrap (roadmap item 2): the first adopt of a session
           that already made edits merges instead of adopting
           wholesale, so a local-only character (e.g. from a stale
           cache, or added while init was in flight) would otherwise
           never reach the server — it has no recorded intent. Seed
           an upsert for each local character absent from the server
           doc, skipping any already queued. */
        if (firstAdopt && typeof recordPartyIntent === 'function') {
          var serverIds = {};
          serverDoc.characters.forEach(function (sc) { serverIds[sc.id] = true; });
          state.characters.forEach(function (lc) {
            if (serverIds[lc.id]) return;
            var queued = false;
            if (typeof partyIntents !== 'undefined') {
              partyIntents.forEach(function (op) { if (op.op === 'upsertCharacter' && op.character && op.character.id === lc.id) queued = true; });
            }
            if (!queued) recordPartyIntent({ op: 'upsertCharacter', character: lc });
          });
        }
      }
      /* Ruleset: adopt the server's unless this session changed it
         since the baseline it is measured against — the POST-time
         snapshot on the ring-landed path, the adopted doc otherwise —
         and a pending setRuleset intent counts as a change even when
         the local value nets back to the baseline (A->B->A, fuzzer
         seed 2028): the diff alone would take the server's
         intermediate value, the retry would land the baseline, and
         the flush-success adopt would keep the stale intermediate
         locally with an empty queue. (Sixth review, 6143187294;
         ring rebase, review 6141964384 fix 1.) */
      var rulesetBaseline = ringLanded ? partyFlushSnapshot : baseline;
      var pendingRuleset = false;
      if (typeof partyIntents !== 'undefined') {
        partyIntents.forEach(function (op) { if (op && op.op === 'setRuleset') pendingRuleset = true; });
      }
      if (!pendingRuleset && (state.ruleset || '5e2014') === (rulesetBaseline.ruleset || '5e2014') && serverDoc.ruleset) state.ruleset = serverDoc.ruleset;
      if (state.activeId && !activeChar()) state.activeId = null;
      origSave();
    }
    partyAdopted = syncClone(serverDoc);
    partyServerRev = +j.serverRev || 0;
    partyWriteId = j.writeId || null;
    /* Prune intents the adopted document already reflects — the
       lost-200 safety net (the flush drains on a 200, so this only
       fires when the response was lost after the ops landed). Then
       pending is simply "the queue is non-empty". */
    var prunedParty = (typeof prunePartyIntents === 'function') ? prunePartyIntents(partyAdopted) : [];
    /* Ring-landed adopt: the server's write-id ring contains this
       flush's id, so the frozen batch is provably on the server —
       drain it from the queue by identity, the same drain the 200
       handler does on a ring hit. adjustHp is never pruned by value
       (a delta cannot be verified from the doc alone), so without
       this a poll that adopts the landed doc leaves the delta
       queued, and the retry re-sends it under a fresh id (the
       ring-landed clearing below spends the old one) and
       double-applies it. The drained ops join the pruned list so
       the add-refresh below treats a landed create the same way. */
    if (ringLanded && partyFlushOps && partyFlushOps.length) {
      var landedPartyOps = partyFlushOps;
      if (typeof drainSentIntents === 'function') {
        partyIntents = drainSentIntents(partyIntents, landedPartyOps);
      } else {
        partyIntents = partyIntents.filter(function (op) { return landedPartyOps.indexOf(op) === -1; });
      }
      if (typeof resolvePartyIntentsUnconfirmed === 'function') resolvePartyIntentsUnconfirmed(landedPartyOps);
      landedPartyOps.forEach(function (op) { if (prunedParty.indexOf(op) === -1) prunedParty.push(op); });
    }
    /* Refresh a dropped ADD from the adopted doc. The merge above
       kept the live local object for a character absent from the
       baseline ("both sides added it"), and the prune's upsert
       check is existence-only for creates — so when another
       browser edited that character after our add landed (the
       lost-200 / 409 interleaving), the local copy is stale: the
       server holds a newer version, the queue is empty, and the
       divergence guard rightly flags the difference. Only dropped
       CREATES are refreshed: a dropped replace (tagged _replace
       at record time) was pruned by value, so the local copy
       already matches the adopted one on every compared field,
       and refreshing it would wipe local-only state the prune
       cannot see (a cast announcement in the dice log, which has
       no recorded intent). After refreshing, the still-queued
       intents for that character are folded onto the clone (the
       way reconcilePartyHpAfterFlush does for HP): a later local
       edit (e.g. notes typed after the add landed) is still
       queued and would otherwise be wiped from the UI by the
       refresh — and the flush-success adopt keeps live local
       state, so the stale value would then be treated as a
       deliberate local change and never converge back. */
    if (prunedParty.length) {
      var adoptedPartyChars = syncById(partyAdopted.characters);
      var refreshedParty = false;
      var remainingParty = (typeof partyIntents !== 'undefined') ? partyIntents : [];
      state.characters = state.characters.map(function (lc) {
        var wasAdd = false;
        prunedParty.forEach(function (op) { if (op.op === 'upsertCharacter' && !op._replace && op.character && op.character.id === lc.id) wasAdd = true; });
        if (!wasAdd) return lc;
        var sc = adoptedPartyChars[lc.id];
        if (!sc) return lc;
        refreshedParty = true;
        var clone = syncClone(sc);
        remainingParty.forEach(function (op) {
          if (!op || typeof op !== 'object') return;
          if (op.op === 'updateCharacter' && op.id === lc.id && op.fields) {
            Object.keys(op.fields).forEach(function (f) { clone[f] = syncClone(op.fields[f]); });
          } else if (op.op === 'adjustHp' && op.id === lc.id && typeof op.delta === 'number' && typeof partyApplyHpDelta === 'function') {
            clone.hp = partyApplyHpDelta(syncClone(clone.hp), op.delta);
          } else if (op.op === 'appendRoll' && op.id === lc.id && op.entry && op.entry.uid) {
            clone.diceLog = Array.isArray(clone.diceLog) ? clone.diceLog : [];
            var seen = false;
            clone.diceLog.forEach(function (e) { if (e && e.uid === op.entry.uid) seen = true; });
            if (!seen) clone.diceLog.unshift(syncClone(op.entry));
          } else if (op.op === 'upsertCharacter' && op.character && op.character.id === lc.id) {
            /* A later queued upsert (a replace, or a second add of
               the same id) is a whole-character set: it supersedes
               the refreshed clone, which was built from the
               adopted doc before this op was recorded. Later
               intents in the queue fold onto it in turn, in
               order. */
            clone = syncClone(op.character);
          } else if (op.op === 'clearDiceLog' && op.id === lc.id) {
            /* A later queued clear drops the whole log — including
               entries the adopted doc gained since the add landed.
               A later appendRoll folds back on top, in order. */
            clone.diceLog = [];
          }
        });
        return clone;
      });
      /* Persist the refresh: the merge branch above already saved
         localStorage, so without this a tab closed before the next
         save would reload the stale copy. */
      if (refreshedParty) { try { origSave(); } catch (e) {} }
    }
    partyPending = (typeof partyIntents !== 'undefined') ? partyIntents.length > 0 : false;
    /* Divergence guard (roadmap item 2 follow-up): after a
       flush-success adopt with an empty queue, the local state
       must match the adopted doc exactly — a local field change
       with no recorded intent would otherwise survive every
       merge and never be sent (the old diff would have sent
       it). Warn here; the harness asserts the same after every
       sync case. */
    if (opts && opts.flushed && partyIntents.length === 0 && typeof diffParty === 'function') {
      try {
        var divergence = diffParty(partyAdopted, state.characters, state.ruleset);
        /* A non-numeric appendRoll (a cast announcement: total
           "Cast" / "—") is local-only by design — the server
           rejects it and recordPartyIntent drops it — so it is
           not a divergence. Every other op here is a local change
           with no recorded intent. */
        var divergenceOps = (divergence && divergence.ops ? divergence.ops : []).filter(function (o) {
          return !(o.op === 'appendRoll' && o.entry && !isFinite(+o.entry.total));
        });
        if (divergenceOps.length) {
          try { console.warn('[sync] divergence after flush: local party state differs from the adopted doc with an empty intent queue — a local change has no recorded intent: ' + JSON.stringify(divergenceOps.map(function (o) { return o.op; }))); } catch (e) {}
        }
      } catch (e) {}
    }
    /* The pending flush id is only meaningful while ops are pending:
       once an adopt leaves nothing pending, the flush it belonged to
       is confirmed on the server (or superseded), so a later flush
       must mint a fresh id — reusing a stale one would ring-hit on
       the server and answer 200 without applying the new ops. The
       snapshot goes with the id: it describes the flush the id
       belonged to, and a stale snapshot would merge a later adopt
       against the wrong baseline. */
    if (!partyPending) { partyFlushWriteId = null; partyFlushOps = null; partyFlushSnapshot = null; }
    if (ringLanded) {
      /* The landed flush's id is spent even when edits made since
         the POST are still pending: the ops it carried are on the
         server, and the remaining ops are NEW edits, which must go
         under a fresh id — reusing this one would ring-hit and
         answer 200 without applying them. The save the poll (or the
         retry) just confirmed is reflected in the status when
         nothing is left pending. */
      partyFlushWriteId = null;
      partyFlushOps = null;
      partyFlushSnapshot = null;
      if (!partyPending) { noteSaved(); setStatus('Saved to cloud • ' + timeNow()); }
    }
    /* Mark diceLog entries that arrived with this adopt (a roll
       another browser made since this browser last saw the party) as
       this-session rolls — except on the first adopt (see above). */
    if (!firstAdopt) {
      try {
        if (typeof diceEntryId === 'function' && typeof sessionRollIds !== 'undefined') {
          state.characters.forEach(function (ch) {
            (ch.diceLog || []).forEach(function (e) {
              var id = diceEntryId(e);
              if (id && !diceBefore[id]) sessionRollIds[id] = true;
            });
          });
        }
      } catch (e) {}
    }
    /* The merge can replace the open sheet's character object with a
       fresh clone — only when the server genuinely changed that
       character (mergeParty preserves identity otherwise). The sheet's
       handlers close over the old object, so without a re-bind every
       later edit would mutate the detached copy and be silently lost
       (the flush diffs the new clones, finds nothing, and never
       posts). Re-render to re-bind — and say why, so a sheet that
       refreshes under the player is explained, not mysterious. */
    var activeAfter = state.activeId ? activeChar() : null;
    if (activeBefore && activeAfter && activeBefore !== activeAfter) {
      /* A remote edit must not yank the sheet out from under someone
         typing: the sheet's inputs only commit on change, and
         replacing the DOM mid-edit drops the uncommitted text without
         firing change. Defer the re-render — and the toast, which
         would otherwise claim a refresh that has not happened — until
         the deferred input commits (flushSheetRender, called from
         the bound change handlers) or the next poll tick, once focus
         has moved; the change handler then runs first and commits
         the text to the live object (js/bindings.js resolves the
         character — and each row — by id at event time). The same
         deferral as requestCombatRender, below. The re-render itself
         is not optional (the handlers close over the old object),
         but the toast is: it fires only when the adopt brought a
         change another browser made (partyAdoptRemoteChange). The
         first adopt of a session is never remote — the sheet just
         loaded — and neither is an adopt whose only difference from
         the local copy is local-only dice-log entries. */
      var remote = !firstAdopt && partyAdoptRemoteChange(openBefore, serverDoc);
      try { requestSheetRender(activeAfter.name, activeAfter.id, !remote); } catch (e) {}
    } else if (activeBefore && !activeAfter) {
      /* The open character was deleted on another browser. */
      try { renderRoster(); } catch (e) {}
    }
  }
  function schedulePartyRetry() {
    if (partyRetryTimer) return;
    var delay = partyRetryDelay;
    partyRetryDelay = Math.min(15000, partyRetryDelay * 2 + 1000);
    partyRetryTimer = setTimeout(function () {
      partyRetryTimer = null;
      if (partyPending) flushPartyOps(false);
    }, delay);
  }
  function flushPartyOps(chained) {
    if (!partyInitDone || partyKnownAbsent) return Promise.resolve(false);
    /* The init gate rests on a successful read, not the flag. */
    if (!partyAdopted) return Promise.resolve(false);
    if (partyInFlight) return Promise.resolve(false);
    if (!chained) partyFlushStreak = 0;
    /* Drain the recorded intents (roadmap item 2): slice the queue
       (intents recorded during the flush survive, appended after
       the slice) and POST them in action order. The diff is gone
       from this path — a local change with no recorded intent
       writes nothing. */
    var sent = (typeof partyIntents !== 'undefined') ? partyIntents.slice(0) : [];
    if (!sent.length) {
      partyPending = false;
      partyFlushWriteId = null;
      partyFlushOps = null;
      partyFlushSnapshot = null;
      setStatus('Saved to cloud • ' + timeNow());
      setExplainer();
      return Promise.resolve(true);
    }
    partyPending = true;
    partyInFlight = true;
    setStatus('Saving to cloud…');
    /* One id per flush, kept across retries: a lost response
       re-POSTs the same id, so the server recognises the retry as
       the same flush (ring hit) instead of a new write. The op list
       and snapshot are FROZEN when the id is minted (review
       6138270326 fix 1): a retry re-sends that exact body — it must
       not recompute the slice or refresh the snapshot, or edits made
       since the POST fold into the same id, the server ring-hits
       it, and the drain treats them as landed without them ever
       being posted. A genuine-409 retry is the same logical flush
       too: it re-sends the frozen ops against the fresh baseRev
       the adopt just set. */
    if (!partyFlushWriteId) {
      partyFlushWriteId = newWriteId();
      partyFlushOps = sent;
      partyFlushSnapshot = { characters: syncClone(state.characters), ruleset: state.ruleset || '5e2014' };
    } else if (partyFlushOps) {
      /* Retry of the same logical flush: re-send the frozen batch. */
      sent = partyFlushOps;
    } else {
      /* Defensive: an id with no frozen ops (no mint site leaves
         one behind). Freeze the current slice rather than
         re-sending a recomputed body on every retry. */
      partyFlushOps = sent;
    }
    /* The sent batch's outcome is unknown until the response
       arrives: mark it unconfirmed (js/intents.js) so a poll that
       adopts the landed write can prune it — and so the prune
       never drops an intent that was never sent. Capture first
       which ops THIS post marks unconfirmed for the first time: a
       409 proves this post did not land, so those ops are never
       prune candidates — only ops from an earlier lost batch
       (already unconfirmed, whose landing is genuinely uncertain)
       may be pruned by the adopt. */
    var newlyUnconfirmedParty = (typeof partyUnconfirmed !== 'undefined') ? sent.filter(function (op) { return partyUnconfirmed.indexOf(op) === -1; }) : [];
    if (typeof markPartyIntentsUnconfirmed === 'function') markPartyIntentsUnconfirmed(sent);
    return postJson('/api/party', { baseRev: partyServerRev, ops: (typeof stripIntentMeta === 'function') ? stripIntentMeta(sent) : sent, writeId: partyFlushWriteId }).then(function (res) {
      partyInFlight = false;
      var j = res.j;
      /* A 409 whose document ring contains this flush's write id
         means the flush already landed and its response was lost
         (review 6134129556 fix 1): treat it exactly like a 200.
         adoptPartyDoc sees the id in the ring and merges against
         the POST-time snapshot (review 6136246335 fix 2) instead
         of a flushed adopt, so writes other browsers made after
         mine are adopted rather than reverted. The server answers
         200 for the same case when it sees the id first, so this
         branch is the fallback for a 409 produced without the
         ring check. */
      var ringHit = res.status === 409 && j && j.error === 'conflict' &&
        partyFlushWriteId && Array.isArray(j.writeIds) && j.writeIds.indexOf(partyFlushWriteId) !== -1;
      if ((j && j.ok) || ringHit) {
        cloudConfigured = true;
        partyConflict = false;
        partyConflictAttempts = 0;
        partyRetryDelay = 2000;
        /* The ops just flushed landed: drain them BY IDENTITY
           (intents recorded during the flush stay queued — a
           count splice would delete them if a concurrent prune
           shortened the queue). The outcome is known, so they
           leave the unconfirmed set too. The response document
           already contains the ops just flushed: adoptPartyDoc
           merges it against the POST-time snapshot when the doc's
           ring holds this flush's id (review 6136246335 fix 2) —
           which, when the response IS this flush's result, reduces
           to the flushed adopt. A plain merge against the old
           baseline would rebase my own delta onto a server HP that
           already includes it. */
        if (typeof partyIntents !== 'undefined') {
          partyIntents = (typeof drainSentIntents === 'function') ? drainSentIntents(partyIntents, sent) : partyIntents.filter(function (op) { return sent.indexOf(op) === -1; });
        }
        if (typeof resolvePartyIntentsUnconfirmed === 'function') resolvePartyIntentsUnconfirmed(sent);
        /* The response document already contains the ops just flushed:
           adopt it as the new baseline WITHOUT merging (see
           adoptPartyDoc) — merging would rebase my own delta onto a
           server HP that already includes it. */
        adoptPartyDoc(j, j.rejected, { flushed: true });
        partyFlushWriteId = null;
        partyFlushOps = null;
        partyFlushSnapshot = null;
        noteSaved();
        if (partyPending) {
          if (partyFlushStreak < 2) {
            partyFlushStreak++;
            return flushPartyOps(true);
          }
          /* Still dirty after chained flushes with no new user edit:
             stop hammering and let the retry timer pick it up. */
          schedulePartyRetry();
        }
        if (!partyPending) setStatus('Saved to cloud • ' + timeNow());
        setExplainer();
        /* Catch-up: the poller skips fetches while a flush is in
           flight, so a response delayed long enough for another
           browser to land a newer doc leaves this client a rev
           behind once its own 200 arrives. Run one sync tick now
           so the newer doc is adopted promptly instead of waiting
           up to a full poll interval. The tick is one versions
           read plus a conditional GET per moved store — the party
           GET is skipped when the versions say the party has not
           moved since this flush's adopt (review 6153571900: the
           old partyFetchIfMoved(null) call fetched unconditionally,
           one extra party GET per out-of-combat save). syncTickNow
           shares a tick already in flight, and the tick's own
           in-flight guard and round timeout cover the round; a
           chained flush's own 200 catches up in turn. */
        try { syncTickNow(); } catch (e) {}
        return true;
      }
      if (res.status === 409 && j && (j.error === 'conflict' || j.error === 'stale_client')) {
        /* A 409 proves THIS post did not land: resolve the ops it
           marked unconfirmed for the first time BEFORE the adopt,
           so the prune never considers them. Then adopt (and
           prune) FIRST — the sent batch may still hold intents
           from an earlier POST whose response was lost, and only
           the adopt's prune drops those. The flush id is KEPT:
           the first POST never applied (a genuine conflict), so
           the id is not in the server's ring, and the retry is
           the same logical flush — reusing the id is what makes a
           lost response on the retry itself dedupe instead of
           double-applying. The retry re-sends the FROZEN ops
           against the fresh baseRev the adopt just set. */
        if (typeof resolvePartyIntentsUnconfirmed === 'function') resolvePartyIntentsUnconfirmed(newlyUnconfirmedParty);
        adoptPartyDoc(j);
        if (typeof resolvePartyIntentsUnconfirmed === 'function') resolvePartyIntentsUnconfirmed(sent);
        partyConflictAttempts++;
        if (partyConflictAttempts <= 3) return flushPartyOps(true);
        partyConflict = true;
        setStatus('Sync conflict — reload to see the latest changes');
        try { showToast('Sync conflict', '—', 'Your last change could not be merged. Reload to see the latest party.', ''); } catch (e) {}
        return false;
      }
      if (res.status === 400) {
        /* A malformed batch: the server rejected it wholesale
           (e.g. "party is full", or an op that slipped past
           record-time validation). The outcome is known — it did
           NOT land — so clear the unconfirmed set. When the
           server names the failing op (failedOpIndex, an index
           into the sent batch), drop exactly that op and re-flush
           the rest instead of stopping the store: the rejected op
           is the only thing wrong with the batch, and leaving it
           at the head of the queue would block every later edit.
           The drop is by identity on the sent batch — the queue
           may have grown while the POST was in flight, so a
           queue position would be stale. Without a valid index
           the old behaviour stands: surface it, do NOT schedule
           a retry (the same batch would 400 again forever), and
           the ops stay queued for a later user edit. */
        if (typeof resolvePartyIntentsUnconfirmed === 'function') resolvePartyIntentsUnconfirmed(sent);
        var badIdx = (j && typeof j.failedOpIndex === 'number') ? j.failedOpIndex : -1;
        if (badIdx >= 0 && badIdx < sent.length) {
          var badPartyOp = sent[badIdx];
          if (typeof partyIntents !== 'undefined') {
            partyIntents = partyIntents.filter(function (op) { return op !== badPartyOp; });
          }
          /* A refused upsert leaves a local-only character: the server
             never had it, so it looks saved but its later edits are
             silently rejected (not-found). Remove it locally the way
             adoptPartyDoc already handles rejected upserts — but only
             when the id is not in the adopted doc, so a replace of an
             existing character is never removed. (Fifth review,
             6141811208.) */
          if (badPartyOp.op === 'upsertCharacter' && badPartyOp.character && badPartyOp.character.id) {
            var refusedPartyId = badPartyOp.character.id;
            var adoptedHasPartyId = false;
            if (partyAdopted && Array.isArray(partyAdopted.characters)) {
              partyAdopted.characters.forEach(function (c) { if (c && c.id === refusedPartyId) adoptedHasPartyId = true; });
            }
            if (!adoptedHasPartyId) {
              /* The removal is state-only until it is persisted and
                 rendered: the add rendered the new character's
                 sheet, so without this the sheet keeps showing the
                 removed character (with activeId already nulled),
                 and localStorage still holds 51 characters until
                 the next save — a rename of the ghost sheet records
                 nothing while the status reads "Saved to cloud".
                 Persist always; re-render the roster when the
                 removed character was the open one, or when the
                 roster view is showing — the player may have tapped
                 back to the roster before the 400 returned, in
                 which case activeId is already null and the roster
                 keeps the stale card until the next render.
                 renderRoster() only switches to the roster view, so
                 it never pulls anyone off an open sheet.
                 (Sixth review, 6143187294; roster-showing case,
                 seventh review, 6144077110.) */
              var removedPartyWasActive = state.activeId === refusedPartyId;
              var rosterViewShowing = false;
              try { var rosterEl = document.getElementById('viewRoster'); rosterViewShowing = !!(rosterEl && rosterEl.style.display !== 'none'); } catch (e) {}
              state.characters = state.characters.filter(function (c) { return c.id !== refusedPartyId; });
              if (state.activeId && !activeChar()) state.activeId = null;
              try { origSave(); } catch (e) {}
              if (removedPartyWasActive || rosterViewShowing) { try { renderRoster(); } catch (e) {} }
            }
          }
          try { console.warn('[sync] dropped rejected party op ' + (badPartyOp.op || '?') + ': ' + (j.detail || j.error || 'bad_op')); } catch (e) {}
          try { showToast('Change dropped', '—', 'The cloud rejected one change' + (j.detail ? ' (' + j.detail + ')' : '') + ' — it was dropped so the rest could save.', ''); } catch (e) {}
          partyConflictAttempts = 0;
          /* The 400 proves this batch never landed, so its id was
             never stamped — clearing it is safe, and required: the
             re-flush must take a fresh slice from the queue (which
             no longer holds the dropped op), not re-send the frozen
             batch that still contains it. */
          partyFlushWriteId = null;
          partyFlushOps = null;
          partyFlushSnapshot = null;
          return flushPartyOps(true);
        }
        /* The batch was rejected, so its id was never stamped: clear
           the frozen flush state, or the next flush would re-send
           the rejected batch under the same id. */
        partyFlushWriteId = null;
        partyFlushOps = null;
        partyFlushSnapshot = null;
        setStatus('Sync error — the server rejected the change' + (j && j.error ? ' (' + j.error + ')' : ''));
        try { showToast('Sync error', '—', 'The cloud rejected the last change' + (j && j.detail ? ': ' + j.detail : '') + '. Nothing was saved.', ''); } catch (e) {}
        return false;
      }
      if (j && j.error === 'blob_not_configured') {
        /* No store: the POST never happened, so the ops did not
           land — the outcome is known, clear the unconfirmed
           set (they stay queued; the store being absent is
           sticky, so no flush will re-send them). The id was
           never stamped either, so the frozen flush state goes
           too. */
        if (typeof resolvePartyIntentsUnconfirmed === 'function') resolvePartyIntentsUnconfirmed(sent);
        partyFlushWriteId = null;
        partyFlushOps = null;
        partyFlushSnapshot = null;
        partyKnownAbsent = true;
        cloudConfigured = false;
        setLocalStatus();
        return false;
      }
      schedulePartyRetry();
      setStatus('Not saved to cloud — retrying');
      return false;
    }).catch(function () {
      partyInFlight = false;
      schedulePartyRetry();
      setStatus('Not saved to cloud — retrying');
      return false;
    });
  }
  function queueCloudSave() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () { flushPartyOps(false); }, 800);
  }

  // Wrap the sheet's own save() so every edit syncs to the cloud too.
  // Intent recording (roadmap item 2): the pending flag is set by the
  // record itself (markPartyDirty, js/intents.js), not by saving — a
  // save with no recorded intent writes nothing. This wrapper only
  // queues the flush, which drains whatever the queue holds.
  var origSave = save;
  save = function () {
    origSave();
    partyFlushStreak = 0;
    queueCloudSave();
  };

  function partyInit() {
    if (partyInitInFlight) return;
    partyInitInFlight = true;
    partyKnownAbsent = false;
    noteDocFetch('party');
    fetchJsonTimeout('/api/party').then(function (j) {
      partyInitInFlight = false;
      if (!j || j.error) {
        if (j && j.error === 'blob_not_configured') {
          partyInitDone = true;
          partyKnownAbsent = true;
          cloudConfigured = false;
          try { window.__partyLoadState = 'ready'; } catch (e) {}
          setLocalStatus();
          /* The first paint may have shown the loading state: the
             load has settled (local-only), so re-render to the real
             empty roster / sheet. */
          try { if (typeof routeRerenderCurrent === "function") routeRerenderCurrent(); else if (state.activeId && activeChar()) renderSheet(); else renderRoster(); } catch (e) {}
          return;
        }
        /* Transient failure: initDone stays false, the sync tick
           retries the init. */
        setStatus('Cloud unavailable (' + ((j && j.error) || 'offline') + ') — using this browser’s copy');
        return;
      }
      partyInitDone = true;
      try { window.__partyLoadState = 'ready'; } catch (e) {}
      cloudConfigured = !!j.blobConfigured;
      setExplainer();
      var serverChars = Array.isArray(j.characters) ? j.characters : [];
      var serverEmpty = !j.updatedAt && !serverChars.length;
      if (serverEmpty && state.characters.length > 0) {
        /* Server is empty but this browser has characters: adopt the
           empty doc as the baseline, then flush the local party up
           as explicit upsert intents — one per character (skip any
           already queued, e.g. a character added while init was in
           flight). */
        partyAdopted = { characters: [], deletedCharacters: [], ruleset: j.ruleset || '5e2014' };
        partyServerRev = +j.serverRev || 0;
        partyWriteId = j.writeId || null;
        if (typeof recordPartyIntent === 'function') {
          state.characters.forEach(function (c) {
            var queued = false;
            if (typeof partyIntents !== 'undefined') {
              partyIntents.forEach(function (op) { if (op.op === 'upsertCharacter' && op.character && op.character.id === c.id) queued = true; });
            }
            if (!queued) recordPartyIntent({ op: 'upsertCharacter', character: c });
          });
        }
        partyPending = (typeof partyIntents !== 'undefined') ? partyIntents.length > 0 : false;
        setStatus('Uploading this browser’s party to the cloud…');
        flushPartyOps(false);
        try { if (typeof routeRerenderCurrent === "function") routeRerenderCurrent(); else if (state.activeId && activeChar()) renderSheet(); else renderRoster(); } catch (e) {}
      } else if (serverChars.length > 0 || j.updatedAt) {
        adoptPartyDoc(j);
        setStatus('Shared party loaded • ' + serverChars.length + ' character' + (serverChars.length === 1 ? '' : 's'));
        try { if (typeof routeRerenderCurrent === "function") routeRerenderCurrent(); else if (state.activeId && activeChar()) renderSheet(); else renderRoster(); } catch (e) {}
        if (partyPending) flushPartyOps(false);
      } else {
        partyAdopted = { characters: [], deletedCharacters: [], ruleset: j.ruleset || '5e2014' };
        partyServerRev = +j.serverRev || 0;
        partyWriteId = j.writeId || null;
        if (cloudConfigured) setStatus('Shared party is empty — add a character or import from Foundry');
        else setStatus('No characters yet — add a character or import from Foundry');
        /* The first paint may have shown the loading state: the load
           has settled (empty shared party), so re-render to the real
           empty roster — without this the roster stays on "Loading
           your party…" forever for a genuinely empty party. */
        try { if (typeof routeRerenderCurrent === "function") routeRerenderCurrent(); else if (state.activeId && activeChar()) renderSheet(); else renderRoster(); } catch (e) {}
      }
      var pick = document.getElementById('rulesetPick');
      if (pick) pick.value = state.ruleset || '5e2014';
      startSyncPoller();
    }).catch(function () {
      partyInitInFlight = false;
      setStatus('Offline — using this browser’s copy');
    });
  }
  function partyFetchIfMoved(revs) {
    /* Character HP is shared state in and out of a fight: if another
       browser saved the party, pick it up. The {rev, writeId} check
       below means a fetch happens only on ticks where the party
       actually moved, so an idle tab reads nothing extra. (Before
       1 Dec 2026 the party was only polled during a fight, which left
       out-of-combat DM damage invisible on other browsers until a
       reload — the 60-90s lag seen in the 1 Dec live proof.) */
    if (!partyInitDone || partyKnownAbsent) return Promise.resolve(false);
    /* Never poll while our own POST is in flight: the poll's adopt
       would prune the landed head of the queue before the 200
       arrives. The next tick picks the write up. (Pinned by
       sync-intent-splice-after-prune.) */
    if (partyInFlight) return Promise.resolve(false);
    if (revs) {
      var r = revs.party;
      if (r && r.rev === partyServerRev && (r.writeId || null) === (partyWriteId || null)) return Promise.resolve(false);
    }
    noteDocFetch('party');
    return fetchTimeout('/api/party').then(function (r) { return r.json(); }).then(function (j) {
      if (!j || j.error) {
        if (j && j.error === 'blob_not_configured') { partyKnownAbsent = true; cloudConfigured = false; setLocalStatus(); }
        return false;
      }
      adoptPartyDoc(j);
      if (partyPending) flushPartyOps(false);
      try { requestCombatRender(); } catch (e) {}
      return true;
    }).catch(function () { return false; });
  }
  function partyFlushBeacon() {
    if (!partyInitDone || partyKnownAbsent || !partyPending || !partyAdopted) return false;
    /* The beacon carries the same per-flush id: if it lands, a later
       flush of the same still-pending ops reuses the id and the
       server ring-hits instead of applying them twice. The op list
       and snapshot are frozen with the id (review 6138270326 fix
       1): a visibilitychange beacon fired while a POST is in flight
       must re-send that exact body, not refresh the snapshot — the
       refresh was the same lost update as the retry path. The ops
       stay queued (no drain): the next flush or poll adopt
       confirms them — draining here would treat a beacon the
       browser accepted but the network dropped as landed, and the
       intents would never be re-sent. */
    var sent = (partyFlushWriteId && partyFlushOps) ? partyFlushOps : ((typeof partyIntents !== 'undefined') ? partyIntents.slice(0) : []);
    if (!sent.length) return false;
    if (!partyFlushWriteId) {
      partyFlushWriteId = newWriteId();
      partyFlushOps = sent;
      partyFlushSnapshot = { characters: syncClone(state.characters), ruleset: state.ruleset || '5e2014' };
    } else if (!partyFlushOps) {
      partyFlushOps = sent;
    }
    return sendBeaconJson('/api/party', { baseRev: partyServerRev, ops: (typeof stripIntentMeta === 'function') ? stripIntentMeta(sent) : sent, writeId: partyFlushWriteId });
  }
  registerSyncStore({
    name: 'party', initDone: function () { return partyInitDone; }, init: partyInit,
    knownAbsent: function () { return partyKnownAbsent; },
    markAbsent: function () { partyKnownAbsent = true; },
    getRev: function () { return partyServerRev; }, getWriteId: function () { return partyWriteId; },
    fetchIfMoved: partyFetchIfMoved, flushBeacon: partyFlushBeacon
  });

  // ---- Shared combat sync -------------------------------------------------
  // The fight-mode tracker (turn order, round, whose turn, foe entries)
  // lives in Blob as combat.json — a SEPARATE key from party.json, so a
  // character save and a turn advance can never overwrite each other.
  // Character HP is not duplicated here: it lives in the party, and the
  // tracker reads it from there. Foe HP lives here (foes are
  // encounter-only, never characters). While a fight is running, this
  // browser polls the shared combat state every 4s (and on tab focus)
  // and re-renders the tracker, HP strip and DM view from it. Local
  // storage stays the fallback when the cloud is unreachable (staging,
  // offline) — the UI says which it is.
  //
  // Ordering is by serverRev (server-assigned, §1 of
  // SYNC_PROTOCOL.md), not the old per-browser combat.rev. A stale
  // localStorage copy can hold a HIGHER client rev than the live
  // encounter and still lose: the init gate and the 3-way merge decide
  // from this session's mutations, never from a rev carried in from
  // localStorage (the 27 Nov 2026 bug).
  var combatSyncTimer = null;
  var combatInFlight = false;
  var combatCloudConfigured = false;
  var combatCloudKnownAbsent = false;
  var combatRenderPending = false;
  var combatInitDone = false;
  var combatInitInFlight = false;
  // Session-local: true only once this browser has mutated combat in
  // this session. The wrapped saveCombat below is the only thing that
  // sets it (plus the setFightMode wrapper) — never load or render.
  var combatPending = false;
  var combatAdopted = null;
  var combatServerRev = 0;
  var combatWriteId = null;
  var combatConflict = false;
  var combatConflictAttempts = 0;
  var combatRetryTimer = null;
  var combatRetryDelay = 2000;
  var combatFlushStreak = 0;
  /* This flush's write id (SYNC_PROTOCOL.md §5): one per flush,
     kept across retries so a lost response re-POSTs the same id.
     Cleared when the flush resolves, when the op list empties, or
     when an adopt leaves nothing pending. */
  var combatFlushWriteId = null;
  /* The op list the flush behind combatFlushWriteId carries: FROZEN
     when the id is minted, re-sent verbatim by retries and the
     beacon (see partyFlushOps in the party declarations above).
     Cleared with the id. */
  var combatFlushOps = null;
  var combatLoadBaseline = null;
  try {
    combatLoadBaseline = {
      combat: syncClone(combat),
      fightMode: (typeof fightMode !== 'undefined' && fightMode) || false
    };
  } catch (e) {}
  var COMBAT_SHARED = 'Shared combat — every browser in the party sees the same turn order.';
  var COMBAT_LOCAL = 'Combat is saved in this browser only — the cloud store is not set up for this link.';
  var COMBAT_FAILED = 'Combat cloud sync failed — using this browser’s copy. The tracker may be out of sync with the group.';
  var COMBAT_RETRYING = 'Combat not saved to cloud — retrying. Your changes are safe in this browser.';
  var COMBAT_CONFLICT = 'Combat sync conflict — reload to see the latest turn order.';
  window.__combatSyncText = COMBAT_LOCAL;
  function setCombatStatus(t) {
    window.__combatSyncText = t;
    try {
      document.querySelectorAll('.combat-sync-status').forEach(function (el) { el.textContent = t; });
    } catch (e) {}
    renderSyncStatus();
  }
  function combatSig(c, fm) {
    var entries = (c.entries || []).map(function (e) {
      return [e.id, e.charId, e.name, e.initiative, e.roll, e.dexMod, e.initBonus, e.manual,
        e.hp ? (e.hp.current + '/' + e.hp.max) : '', e.ac];
    });
    return JSON.stringify([!!c.active, !!c.started, c.round, c.current, !!fm, entries]);
  }
  // The server state's effective "order formed" (see combatEffectiveStarted
  // in the sheet): the stored flag, or a pre-flag combat.json where every
  // party character already has an entry. The same derivation is used on
  // both sides of every comparison, so a migrated state never looks
  // "different" and re-applies on every poll.
  function serverStarted(j) {
    if (typeof combatEffectiveStarted === 'function') return combatEffectiveStarted(j);
    return !!j.started;
  }
  function isTyping() {
    try {
      var ae = document.activeElement;
      if (!ae || !ae.tagName) return false;
      var tag = String(ae.tagName).toLowerCase();
      /* Only text entry counts as typing: a focused checkbox, radio
         or select must not defer a re-render — after ticking "Prep"
         or any [data-f] checkbox the player would otherwise watch
         stale HP (including remote damage) until focus lands
         somewhere other than an input. */
      if (tag === 'textarea') return true;
      if (tag !== 'input') return false;
      var t = String(ae.type || 'text').toLowerCase();
      return t !== 'checkbox' && t !== 'radio' && t !== 'button' && t !== 'submit' && t !== 'file' && t !== 'range' && t !== 'color' && t !== 'hidden';
    } catch (e) { return false; }
  }
  function requestCombatRender() {
    // Never yank the view out from under someone typing (e.g. a foe
    // name in the DM view): apply the state now, re-render on the next
    // poll tick once focus has moved.
    if (isTyping()) { combatRenderPending = true; return; }
    combatRenderPending = false;
    try { refreshCombat(); } catch (e) {}
  }
  var sheetRenderPending = false;
  var sheetRenderPendingName = '';
  var sheetRenderPendingId = null;
  /* Whether the pending render must stay silent (no "Sheet refreshed"
     toast when it flushes). A pending render stays silent only while
     every request behind it was silent: a later non-silent request
     (a genuine remote change arriving while a silent render waits
     for focus to move) flips it, so the eventual flush still says so. */
  var sheetRenderPendingSilent = false;
  function requestSheetRender(name, id, silent) {
    // Never yank the sheet out from under someone typing (e.g. notes
    // or backstory in a long-text field): the re-render replaces the
    // DOM, and an input removed mid-edit never fires change, so the
    // uncommitted text is dropped silently. Defer — with the toast,
    // which must not claim a refresh that has not happened — until
    // the deferred input commits (flushSheetRender, called from the
    // bound change handlers) or the next poll tick, once focus has
    // moved. Called with no name it flushes a pending render; the
    // stored name says whose sheet refreshed. The id is stored
    // alongside so a flush after the player opened a different
    // character drops the pending render instead of toasting the
    // previous character's name. `silent` (toast misfire, Paul
    // 4 Dec 2026) marks a refresh no other browser caused — the
    // first adopt of a session, or an own-write adopt whose only
    // difference is local-only dice-log entries: the sheet still
    // re-renders to re-bind, but says nothing.
    if (isTyping()) { sheetRenderPendingSilent = (sheetRenderPending ? sheetRenderPendingSilent : true) && !!silent; sheetRenderPending = true; if (name) sheetRenderPendingName = name; if (id) sheetRenderPendingId = id; return; }
    /* Not typing: render now. The flag must be set first —
       flushSheetRender() is the single render+toast path and it
       no-ops when nothing is pending. The silent flag ANDs with
       any pending request (the same rule as the typing path
       above): a plain overwrite here would silence a remote toast
       still pending from a deferred render (review of PR #10,
       4 Dec 2026 — the pending render stays silent only while
       EVERY request behind it was silent). */
    sheetRenderPendingSilent = (sheetRenderPending ? sheetRenderPendingSilent : true) && !!silent;
    sheetRenderPending = true;
    if (name) sheetRenderPendingName = name;
    if (id) sheetRenderPendingId = id;
    flushSheetRender();
  }
  function flushSheetRender() {
    // Flush a pending sheet render NOW, even if focus has moved to
    // another input: the newly focused field has no uncommitted text
    // yet, and waiting for the next tick would leave the stale sheet
    // (pre-adopt HP, pre-adopt array rows) writable for up to 15s,
    // which is how a typed HP number wipes another browser's damage.
    // Drops the pending render silently when no sheet is open or the
    // player opened a different character meanwhile. renderSheet()
    // replaces the sheet DOM, so a field focused while the render
    // was pending (e.g. tabbing from one field to the next — the
    // commit handler flushes while the next field is focused) loses
    // focus when the flush lands; restore it by data-f / data-id
    // (or data-i when the row has no id — the index fallback
    // rowById already uses) afterwards so the tab keeps working
    // (review of PR #4, 1 Dec 2026; data-i fix review 6143093160,
    // 2 Dec 2026). A field whose row was deleted meanwhile has no match
    // and is left unfocused, silently.
    if (!sheetRenderPending) return false;
    sheetRenderPending = false;
    var toastName = sheetRenderPendingName || 'This character';
    var pendingId = sheetRenderPendingId;
    var pendingSilent = sheetRenderPendingSilent;
    sheetRenderPendingName = '';
    sheetRenderPendingId = null;
    sheetRenderPendingSilent = false;
    if (!state.activeId || !activeChar()) return false;
    if (pendingId && state.activeId !== pendingId) return false;
    var focusSel = null;
    try {
      var ae = (typeof document !== 'undefined') ? document.activeElement : null;
      if (ae && ae.getAttribute) {
        var f = ae.getAttribute('data-f');
        var arr = ae.getAttribute('data-arr') || ae.getAttribute('data-arrbool');
        var arrAttr = ae.getAttribute('data-arr') ? 'data-arr' : 'data-arrbool';
        var kid = ae.getAttribute('data-id');
        var k = ae.getAttribute('data-k');
        var idx = ae.getAttribute('data-i');
        if (f) focusSel = "[data-f='" + f + "']";
        else if (arr) focusSel = '[' + arrAttr + "='" + arr + "'][data-k='" + k + "']" + (kid ? "[data-id='" + kid + "']" : (idx !== null && idx !== '' ? "[data-i='" + idx + "']" : ''));
      }
    } catch (e) {}
    try { renderSheet(); } catch (e) {}
    if (focusSel) {
      try {
        var fresh = document.querySelector(focusSel);
        if (fresh && fresh.focus) fresh.focus();
      } catch (e) {}
    }
    /* Silent when the refresh no other browser caused (see
       requestSheetRender): the sheet re-rendered to re-bind, but
       there is nothing to announce. */
    if (!pendingSilent) { try { showToast('Sheet refreshed', '—', toastName + ' was updated on another browser, so this sheet now shows the latest version.', ''); } catch (e) {} }
    return true;
  }
  function combatDocFrom(j) {
    return {
      active: !!j.active, started: serverStarted(j), round: j.round || 1, current: j.current || 0,
      entries: Array.isArray(j.entries) ? j.entries : [],
      fightMode: !!j.fightMode,
      deletedEntries: Array.isArray(j.deletedEntries) ? j.deletedEntries : []
    };
  }
  /* Adopt a server combat document with the 3-way merge (see
     adoptPartyDoc). When this session made no combat edits, the server
     is the truth for a fresh load. */
  function adoptCombatDoc(j, rejected, opts) {
    var serverDoc = combatDocFrom(j);
    if (rejected && rejected.length) {
      var drop = {};
      rejected.forEach(function (r) { if ((r.op === 'addEntry' || r.op === 'updateEntry') && r.id) drop[r.id] = true; });
      if (Object.keys(drop).length) {
        combat.entries = combat.entries.filter(function (e) { return !drop[e.id]; });
      }
    }
    /* Monotonic adopt (PR 3 review 6351589109 fix 1): a doc older
       than the one already adopted must not move combatAdopted
       backwards. Two hints in quick succession start two overlapping
       GETs, and the first answer can arrive last — adopting it would
       roll the tracker back to the older doc (a foe added by the
       second write vanishes from the screen, and with polling now at
       60 s the wrong state can sit there for up to a minute). The
       rejected handling above still runs: a stale response's rejected
       entries are still dropped locally. Equal revs are not stale
       (the redundant re-adopt case), and the first adopt has no
       adopted rev to regress from. */
    if (combatAdopted && j.serverRev !== undefined && +j.serverRev < combatServerRev) return;
    if (!combatAdopted && !combatPending) {
      combat.entries = serverDoc.entries.map(function (e) { return Object.assign({}, e); });
      combat.current = serverDoc.current;
      combat.round = serverDoc.round;
      combat.active = serverDoc.active;
      combat.started = serverDoc.started;
      combat.rev = +j.serverRev || 0;
      origSetFightModeSafe(serverDoc.fightMode);
      origSaveCombat();
    } else {
      var baseline = combatAdopted || (combatLoadBaseline ? combatLoadBaseline.combat : { active: false, started: false, round: 1, current: 0, entries: [] });
      var baselineFm = combatAdopted ? combatAdopted.fightMode : (combatLoadBaseline ? combatLoadBaseline.fightMode : false);
      var adoptedForMerge = Object.assign({}, baseline, { fightMode: baselineFm });
      /* Which entries / scalars this session touched is read from the
         pending intents (roadmap item 2), not from a diff — a local
         change with no recorded intent never stands against the
         server. */
      var pendingCombatIntents = (typeof combatIntents !== 'undefined') ? combatIntents.slice(0) : [];
      var merged = mergeCombat(adoptedForMerge, serverDoc, combat, fightMode, pendingCombatIntents);
      combat.entries = merged.combat.entries;
      combat.current = merged.combat.current;
      combat.round = merged.combat.round;
      combat.active = merged.combat.active;
      combat.started = merged.combat.started;
      combat.rev = +j.serverRev || 0;
      origSetFightModeSafe(merged.fightMode);
      origSaveCombat();
    }
    combatAdopted = syncClone(serverDoc);
    combatServerRev = +j.serverRev || 0;
    combatWriteId = j.writeId || null;
    /* Prune intents the adopted document already reflects — the
       lost-200 safety net — then pending is simply "the queue is
       non-empty". (Combat always merges — there is no flush-success
       alreadyMine shortcut as in adoptPartyDoc: the merge is a
       no-op when local == adopted, which is how combat avoids
       double-apply. The {flushed:true} flag is only for the
       divergence guard below.) */
    var prunedCombat = (typeof pruneCombatIntents === 'function') ? pruneCombatIntents(combatAdopted) : [];
    /* Refresh a dropped ADD from the adopted doc — the same
       staleness as the party upsert (see adoptPartyDoc): the merge
       kept the live local entry for a pending addEntry, and the
       prune's addEntry check is existence-only, so a concurrent
       edit to that entry after our add landed would otherwise
       leave a stale local copy with an empty queue. After
       refreshing, the still-queued intents for that entry are
       folded onto the clone (see adoptPartyDoc): a later local
       edit is still queued and would otherwise be wiped from the
       UI by the refresh and never converge back. */
    if (prunedCombat.length) {
      var adoptedCombatEntries = syncById(combatAdopted.entries);
      var refreshedCombat = false;
      var remainingCombat = (typeof combatIntents !== 'undefined') ? combatIntents : [];
      combat.entries = (combat.entries || []).map(function (le) {
        var wasAdd = false;
        prunedCombat.forEach(function (op) { if (op.op === 'addEntry' && op.entry && op.entry.id === le.id) wasAdd = true; });
        if (!wasAdd) return le;
        var se = adoptedCombatEntries[le.id];
        if (!se) return le;
        refreshedCombat = true;
        var clone = syncClone(se);
        remainingCombat.forEach(function (op) {
          if (!op || typeof op !== 'object') return;
          if (op.op === 'updateEntry' && op.id === le.id && op.fields) {
            Object.keys(op.fields).forEach(function (f) { clone[f] = syncClone(op.fields[f]); });
          }
        });
        return clone;
      });
      if (refreshedCombat) { try { origSaveCombat(); } catch (e) {} }
    }
    combatPending = (typeof combatIntents !== 'undefined') ? combatIntents.length > 0 : false;
    /* Divergence guard (see adoptPartyDoc): after a flush-success
       adopt with an empty queue, the local combat state must match
       the adopted doc exactly — a local change with no recorded
       intent would otherwise survive every merge and never be
       sent. */
    if (opts && opts.flushed && combatIntents.length === 0 && typeof diffCombat === 'function') {
      try {
        var combatDivergence = diffCombat(combatAdopted, combat, fightMode);
        if (combatDivergence && combatDivergence.ops && combatDivergence.ops.length) {
          try { console.warn('[sync] divergence after flush: local combat state differs from the adopted doc with an empty intent queue — a local change has no recorded intent: ' + JSON.stringify(combatDivergence.ops.map(function (o) { return o.op; }))); } catch (e) {}
        }
      } catch (e) {}
    }
    /* See partyFlushWriteId: the pending flush id dies with the
       pending ops, so a later flush mints a fresh one. */
    if (!combatPending) { combatFlushWriteId = null; combatFlushOps = null; }
    requestCombatRender();
  }
  function scheduleCombatRetry() {
    if (combatRetryTimer) return;
    var delay = combatRetryDelay;
    combatRetryDelay = Math.min(15000, combatRetryDelay * 2 + 1000);
    combatRetryTimer = setTimeout(function () {
      combatRetryTimer = null;
      if (combatPending) flushCombatOps(false);
    }, delay);
  }
  function flushCombatOps(chained) {
    if (typeof combat === 'undefined' || !origSaveCombat) return Promise.resolve(false);
    if (!combatInitDone || combatCloudKnownAbsent) return Promise.resolve(false);
    /* The init gate rests on a successful read, not the flag. */
    if (!combatAdopted) return Promise.resolve(false);
    if (combatInFlight) return Promise.resolve(false);
    if (!chained) combatFlushStreak = 0;
    /* Drain the recorded intents (roadmap item 2): slice the queue
       (intents recorded during the flush survive, appended after
       the slice) and POST them in action order. */
    var sent = (typeof combatIntents !== 'undefined') ? combatIntents.slice(0) : [];
    if (!sent.length) {
      combatPending = false;
      combatFlushWriteId = null;
      setCombatStatus(COMBAT_SHARED);
      return Promise.resolve(true);
    }
    combatPending = true;
    combatInFlight = true;
    setCombatStatus('Saving combat…');
    /* One id per flush, kept across retries (see flushPartyOps):
       a lost response re-POSTs the same id. The sent batch is
       FROZEN with the id: a retry re-sends that exact body — a
       fresh slice could include intents recorded during the
       flight, which the 200 drain would then treat as landed
       without them ever being posted. */
    if (!combatFlushWriteId) {
      combatFlushWriteId = newWriteId();
      combatFlushOps = sent;
    } else if (combatFlushOps) {
      sent = combatFlushOps;
    } else {
      combatFlushOps = sent;
    }
    /* Mark the sent batch unconfirmed (see flushPartyOps): a poll
       that adopts the landed write can prune it, and the prune
       never drops an intent that was never sent. Capture first
       which ops THIS post marks unconfirmed for the first time: a
       409 proves this post did not land, so those ops are never
       prune candidates. */
    var newlyUnconfirmedCombat = (typeof combatUnconfirmed !== 'undefined') ? sent.filter(function (op) { return combatUnconfirmed.indexOf(op) === -1; }) : [];
    if (typeof markCombatIntentsUnconfirmed === 'function') markCombatIntentsUnconfirmed(sent);
    return postJson('/api/combat', { baseRev: combatServerRev, ops: (typeof stripIntentMeta === 'function') ? stripIntentMeta(sent) : sent, writeId: combatFlushWriteId }).then(function (res) {
      combatInFlight = false;
      var j = res.j;
      /* A 409 whose document ring contains this flush's write id
         means the flush already landed and its response was lost:
         treat it like a 200 — adopt, do NOT merge and re-send.
         (Combat ops are absolute/idempotent, so the double-apply
         hole is party-only, but the wasted rebase-and-retry is the
         same; the ring closes it for every store.) */
      var ringHit = res.status === 409 && j && j.error === 'conflict' &&
        combatFlushWriteId && Array.isArray(j.writeIds) && j.writeIds.indexOf(combatFlushWriteId) !== -1;
      if ((j && j.ok) || ringHit) {
        combatCloudConfigured = true;
        combatConflict = false;
        combatConflictAttempts = 0;
        combatRetryDelay = 2000;
        /* Drain BY IDENTITY (see flushPartyOps) and clear the
           unconfirmed set — the outcome is known. */
        if (typeof combatIntents !== 'undefined') {
          combatIntents = (typeof drainSentIntents === 'function') ? drainSentIntents(combatIntents, sent) : combatIntents.filter(function (op) { return sent.indexOf(op) === -1; });
        }
        if (typeof resolveCombatIntentsUnconfirmed === 'function') resolveCombatIntentsUnconfirmed(sent);
        adoptCombatDoc(j, j.rejected, { flushed: true });
        combatFlushWriteId = null;
        combatFlushOps = null;
        noteSaved();
        if (combatPending) {
          if (combatFlushStreak < 2) {
            combatFlushStreak++;
            return flushCombatOps(true);
          }
          scheduleCombatRetry();
        }
        if (!combatPending) setCombatStatus(COMBAT_SHARED);
        startSyncPoller();
        return true;
      }
      if (res.status === 409 && j && (j.error === 'conflict' || j.error === 'stale_client')) {
        /* A 409 proves THIS post did not land: resolve the ops it
           marked unconfirmed for the first time BEFORE the adopt,
           so the prune never considers them. Then adopt FIRST,
           then resolve the rest (review fix, 1 Dec 2026 — see
           flushPartyOps). */
        if (typeof resolveCombatIntentsUnconfirmed === 'function') resolveCombatIntentsUnconfirmed(newlyUnconfirmedCombat);
        adoptCombatDoc(j);
        if (typeof resolveCombatIntentsUnconfirmed === 'function') resolveCombatIntentsUnconfirmed(sent);
        combatConflictAttempts++;
        if (combatConflictAttempts <= 3) return flushCombatOps(true);
        combatConflict = true;
        setCombatStatus(COMBAT_CONFLICT);
        try { showToast('Combat sync conflict', '—', 'Your last combat change could not be merged. Reload to see the latest turn order.', ''); } catch (e) {}
        return false;
      }
      if (res.status === 400) {
        /* A malformed batch (see flushPartyOps): the outcome is
           known — it did NOT land — so clear the unconfirmed
           set. When the server names the failing op
           (failedOpIndex, an index into the sent batch), drop
           exactly that op by identity and re-flush the rest
           instead of stopping the store; without a valid index
           the old behaviour stands: surface it, do NOT schedule
           a retry, and the ops stay queued for a later edit. */
        if (typeof resolveCombatIntentsUnconfirmed === 'function') resolveCombatIntentsUnconfirmed(sent);
        var badCombatIdx = (j && typeof j.failedOpIndex === 'number') ? j.failedOpIndex : -1;
        if (badCombatIdx >= 0 && badCombatIdx < sent.length) {
          var badCombatOp = sent[badCombatIdx];
          if (typeof combatIntents !== 'undefined') {
            combatIntents = combatIntents.filter(function (op) { return op !== badCombatOp; });
          }
          /* A refused addEntry leaves a local-only entry: the server
             never had it, so it looks saved but its later edits are
             silently rejected (not-found). Remove it locally — but
             only when the id is not in the adopted doc, so a replace
             of an existing entry is never removed. (Fifth review,
             6141811208; the party path does the same for a refused
             upsertCharacter.) */
          if (badCombatOp.op === 'addEntry' && badCombatOp.entry && badCombatOp.entry.id) {
            var refusedEntryId = badCombatOp.entry.id;
            var adoptedHasEntryId = false;
            if (combatAdopted && Array.isArray(combatAdopted.entries)) {
              combatAdopted.entries.forEach(function (e) { if (e && e.id === refusedEntryId) adoptedHasEntryId = true; });
            }
            if (!adoptedHasEntryId && typeof combat !== 'undefined' && Array.isArray(combat.entries)) {
              combat.entries = combat.entries.filter(function (e) { return e.id !== refusedEntryId; });
              /* Persist and re-render, the same ghost-view hole as
                 the party drop (sixth review, 6143187294): without
                 this the refused foe stays on screen and in
                 localStorage until the next combat save. The DM view
                 is where the foe was added, and requestCombatRender
                 re-renders whichever combat view is showing (DM
                 view, sheet, or roster) — deferring while the DM is
                 typing, as for any remote combat change. */
              try { origSaveCombat(); } catch (e) {}
              try { requestCombatRender(); } catch (e) {}
            }
          }
          try { console.warn('[sync] dropped rejected combat op ' + (badCombatOp.op || '?') + ': ' + (j.detail || j.error || 'bad_op')); } catch (e) {}
          try { showToast('Combat change dropped', '—', 'The cloud rejected one combat change' + (j.detail ? ' (' + j.detail + ')' : '') + ' — it was dropped so the rest could save.', ''); } catch (e) {}
          combatConflictAttempts = 0;
          /* The 400 proves this batch never landed, so its id was
             never stamped — clearing it is safe, and required: the
             re-flush must take a fresh slice from the queue (which
             no longer holds the dropped op), not re-send the frozen
             batch that still contains it. */
          combatFlushWriteId = null;
          combatFlushOps = null;
          return flushCombatOps(true);
        }
        /* The batch was rejected, so its id was never stamped: clear
           the frozen flush state, or the next flush would re-send
           the rejected batch under the same id. */
        combatFlushWriteId = null;
        combatFlushOps = null;
        setCombatStatus('Combat sync error — the server rejected the change' + (j && j.error ? ' (' + j.error + ')' : ''));
        try { showToast('Combat sync error', '—', 'The cloud rejected the last combat change' + (j && j.detail ? ': ' + j.detail : '') + '. Nothing was saved.', ''); } catch (e) {}
        return false;
      }
      if (j && j.error === 'blob_not_configured') {
        /* No store: the POST never happened, so the ops did not
           land — clear the unconfirmed set (see flushPartyOps).
           The id was never stamped either, so the frozen flush
           state goes too. */
        if (typeof resolveCombatIntentsUnconfirmed === 'function') resolveCombatIntentsUnconfirmed(sent);
        combatFlushWriteId = null;
        combatFlushOps = null;
        combatCloudKnownAbsent = true;
        combatCloudConfigured = false;
        setCombatStatus(COMBAT_LOCAL);
        stopSyncPoller();
      } else {
        scheduleCombatRetry();
        setCombatStatus(COMBAT_RETRYING);
      }
      return false;
    }).catch(function () {
      combatInFlight = false;
      scheduleCombatRetry();
      setCombatStatus(COMBAT_RETRYING);
      return false;
    });
  }
  function combatSaveNow() {
    return flushCombatOps(false);
  }
  function queueCombatSave() {
    clearTimeout(combatSyncTimer);
    combatSyncTimer = setTimeout(function () { flushCombatOps(false); }, 800);
  }
  function combatFetchIfMoved(revs) {
    if (typeof combat === 'undefined' || !origSaveCombat) return Promise.resolve(false);
    if (!combatInitDone || combatCloudKnownAbsent) return Promise.resolve(false);
    /* Never poll while our own POST is in flight (see
       partyFetchIfMoved): the poll's adopt would prune the landed
       head of the queue and the 200 drain would delete intents
       recorded during the flight. */
    if (combatInFlight) return Promise.resolve(false);
    if (revs) {
      var r = revs.combat;
      if (r && r.rev === combatServerRev && (r.writeId || null) === (combatWriteId || null)) return Promise.resolve(false);
    }
    noteDocFetch('combat');
    return fetchTimeout('/api/combat').then(function (r) { return r.json(); }).then(function (j) {
      if (!j || j.error) {
        if (j && j.error === 'blob_not_configured') {
          combatCloudKnownAbsent = true;
          combatCloudConfigured = false;
          setCombatStatus(COMBAT_LOCAL);
          stopSyncPoller();
        } else {
          setCombatStatus(COMBAT_FAILED);
        }
        return false;
      }
      combatCloudConfigured = !!j.blobConfigured;
      if (!j.updatedAt && !j.active && !(j.entries || []).length) {
        /* No shared combat yet: push this browser's, but only if this
           session mutated it — a stale localStorage combat from an
           earlier session must not resurrect itself onto an empty server. */
        if (!combatAdopted) {
          combatAdopted = { active: false, started: false, round: 1, current: 0, entries: [], fightMode: !!fightMode, deletedEntries: [] };
          combatServerRev = +j.serverRev || 0;
          combatWriteId = j.writeId || null;
        }
        if ((combat.active || (combat.entries || []).length) && combatPending) flushCombatOps(false);
        else setCombatStatus(COMBAT_SHARED);
        return true;
      }
      adoptCombatDoc(j);
      if (combatPending) flushCombatOps(false);
      return true;
    }).catch(function () {
      setCombatStatus(COMBAT_FAILED);
      return false;
    });
  }
  function combatInit() {
    if (typeof combat === 'undefined' || !origSaveCombat) { combatInitDone = true; setCombatStatus(COMBAT_LOCAL); return; }
    if (combatInitInFlight) return;
    // A fresh init is a fresh check: clear the sticky "no store" flag
    // (e.g. this load ran while offline, or the fetch is installed
    // after the first init in a test harness) — the fetch below will
    // set it again immediately if the store really is absent.
    combatCloudKnownAbsent = false;
    combatInitInFlight = true;
    noteDocFetch('combat');
    fetchJsonTimeout('/api/combat').then(function (j) {
      combatInitInFlight = false;
      if (!j || j.error) {
        // One-shot check only: do NOT set combatCloudKnownAbsent here
        // on a transient error — the sync tick retries the init. A
        // blob_not_configured answer does mean the store is absent.
        if (j && j.error === 'blob_not_configured') {
          combatInitDone = true;
          combatCloudKnownAbsent = true;
          combatCloudConfigured = false;
          setCombatStatus(COMBAT_LOCAL);
        } else {
          setCombatStatus(COMBAT_FAILED);
        }
        return;
      }
      combatInitDone = true;
      combatCloudConfigured = !!j.blobConfigured;
      if (!j.updatedAt && !j.active && !(j.entries || []).length) {
        // No shared combat yet: push only a this-session mutation (see
        // the poll path above); a stale local copy stays local.
        if (!combatAdopted) {
          combatAdopted = { active: false, started: false, round: 1, current: 0, entries: [], fightMode: !!fightMode, deletedEntries: [] };
          combatServerRev = +j.serverRev || 0;
          combatWriteId = j.writeId || null;
        }
        if ((combat.active || (combat.entries || []).length) && combatPending) flushCombatOps(false);
        else { setCombatStatus(COMBAT_SHARED); startSyncPoller(); }
        return;
      }
      /* Mutations made in this session (including while the fetch was
         in flight) are newer than the snapshot: adopt the server doc
         as the baseline and flush our ops on top of it. Otherwise
         the server is the truth for a fresh load. */
      adoptCombatDoc(j);
      if (combatPending) flushCombatOps(false);
      else setCombatStatus(COMBAT_SHARED);
      startSyncPoller();
    }).catch(function () {
      combatInitInFlight = false;
      setCombatStatus(COMBAT_FAILED);
    });
  }
  function combatFlushBeacon() {
    if (typeof combat === 'undefined' || !origSaveCombat) return false;
    if (!combatInitDone || combatCloudKnownAbsent || !combatPending || !combatAdopted) return false;
    /* The beacon carries the same per-flush id (see
       partyFlushBeacon): a later flush reuses the id and the server
       ring-hits instead of applying the ops twice. The ops stay
       queued (no drain): the next flush or poll adopt confirms
       them. */
    var sent = (combatFlushWriteId && combatFlushOps) ? combatFlushOps : ((typeof combatIntents !== 'undefined') ? combatIntents.slice(0) : []);
    if (!sent.length) return false;
    if (!combatFlushWriteId) {
      combatFlushWriteId = newWriteId();
      combatFlushOps = sent;
    } else if (!combatFlushOps) {
      combatFlushOps = sent;
    }
    return sendBeaconJson('/api/combat', { baseRev: combatServerRev, ops: (typeof stripIntentMeta === 'function') ? stripIntentMeta(sent) : sent, writeId: combatFlushWriteId });
  }
  registerSyncStore({
    name: 'combat', initDone: function () { return combatInitDone; }, init: combatInit,
    knownAbsent: function () { return combatCloudKnownAbsent; },
    markAbsent: function () { combatCloudKnownAbsent = true; },
    getRev: function () { return combatServerRev; }, getWriteId: function () { return combatWriteId; },
    fetchIfMoved: combatFetchIfMoved, flushBeacon: combatFlushBeacon
  });
  // Wrap the sheet's saveCombat so every tracker mutation — Start
  // combat, Next turn, End my turn, Re-roll, foe add/damage/heal,
  // End combat — syncs to the cloud too. applyCombatState's old rev
  // bump is gone: serverRev is the only ordering signal now, and a
  // remotely applied state never marks itself dirty (adoptCombatDoc
  // uses origSaveCombat directly). The poller is never stopped while
  // the sheet is open (it idles at 15s between fights): stopping it
  // when a fight ends would mean a browser that was open before the
  // next combat starts never learns about it.
  var origSaveCombat = null;
  var origSetFightMode = null;
  function origSetFightModeSafe(v) {
    if (origSetFightMode) origSetFightMode(v);
    else if (typeof setFightMode === 'function') setFightMode(v);
  }
  if (typeof combat !== 'undefined' && typeof saveCombat === 'function') {
    origSaveCombat = saveCombat;
    saveCombat = function () {
      // A combat mutation in this session: this browser's copy is
      // genuinely newer than the server's, so it may push over it.
      // adoptCombatDoc uses origSaveCombat directly, so a remotely
      // applied state never marks itself dirty. Intent recording
      // (roadmap item 2): the pending flag is set by the record
      // itself (markDirty, js/intents.js), not by saving — a save
      // with no recorded intent writes nothing.
      combatFlushStreak = 0;
      origSaveCombat();
      queueCombatSave();
      startSyncPoller();
    };
    /* A lone fight-mode flip (the sheet's Fight button) is a combat
       mutation too: without this it never reached the cloud, because
       nothing called saveCombat for it. */
    if (typeof setFightMode === 'function') {
      origSetFightMode = setFightMode;
      setFightMode = function (v) {
        origSetFightMode(v);
        /* Intent (roadmap item 2): a lone fight-mode flip is a combat
           mutation — record the setScalar at the moment the user
           flips it. (Adopts use origSetFightModeSafe, the unwrapped
           original, so a remotely applied fight mode never records.) */
        if (typeof recordCombatIntent === 'function') recordCombatIntent({ op: 'setScalar', key: 'fightMode', value: !!v });
        combatPending = true;
        combatFlushStreak = 0;
        queueCombatSave();
        startSyncPoller();
      };
    }
  }
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && typeof combat !== 'undefined') syncTickNow().then(function () { scheduleSyncTick(); });
      if (document.hidden) { stopSyncPoller(); flushAllBeacon(); }
    });
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', function () {
      if (typeof combat !== 'undefined') syncTickNow().then(function () { scheduleSyncTick(); });
    });
    window.addEventListener('beforeunload', function () { flushAllBeacon(); });
  }
  // ---- Anonymous unique-visitor logging ---------------------------------
  // Privacy-first: a visitor is just a random id this browser generated
  // once and keeps in localStorage (STORAGE_KEYS.visitor). It is NOT
  // derived from anything personal — no IP, no user agent, no name, no
  // character — and nothing about the request is logged server-side.
  // The id is generated with crypto.getRandomValues where available;
  // the fallback uses uid() + timestamp and deliberately never touches
  // Math.random (the seeded-dice harness replaces it, and a uid() must
  // never eat the next roll's randomness). The id is reported at most
  // once per browser per day (STORAGE_KEYS.visitorSent holds the UTC
  // date of the last successful report). Every call is fire-and-forget:
  // a failed visits call is swallowed silently and can never break the
  // sheet, show an error, or block party/combat sync.
  var VISITOR_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
  var lastCountFetch = 0;
  function visitorId() {
    var id = lsGet(STORAGE_KEYS.visitor);
    if (id && VISITOR_ID_RE.test(id)) return id;
    var hex = '';
    try {
      if (typeof crypto !== 'undefined' && crypto.getRandomValues && typeof Uint8Array !== 'undefined') {
        var bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        for (var i = 0; i < bytes.length; i++) hex += ('0' + bytes[i].toString(16)).slice(-2);
      }
    } catch (e) { hex = ''; }
    id = hex ? ('v-' + hex) : ('v-' + uid() + Date.now().toString(36));
    lsSet(STORAGE_KEYS.visitor, id);
    return id;
  }
  function todayStr() { try { return new Date().toISOString().slice(0, 10); } catch (e) { return ''; } }
  function setVisitorCountText(t) {
    var el = document.getElementById('visitorCount');
    if (el) el.textContent = t || '';
  }
  function refreshVisitorCount(force) {
    var now = Date.now();
    if (!force && now - lastCountFetch < 60000) return Promise.resolve(false);
    lastCountFetch = now;
    return fetchTimeout('/api/visits').then(function (r) { return r.json(); }).then(function (j) {
      if (!j || j.error || typeof j.count !== 'number') { setVisitorCountText(''); return false; }
      setVisitorCountText(j.count === 1 ? '1 person has opened this sheet' : j.count + ' people have opened this sheet');
      return true;
    }).catch(function () { setVisitorCountText(''); return false; });
  }
  function recordVisit() {
    var id;
    try { id = visitorId(); } catch (e) { return Promise.resolve(false); }
    if (lsGet(STORAGE_KEYS.visitorSent) === todayStr()) { refreshVisitorCount(); return Promise.resolve(false); }
    return fetchTimeout('/api/visits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visitorId: id })
    }).then(function (r) { return r.json(); }).then(function (j) {
      if (j && j.ok) { lsSet(STORAGE_KEYS.visitorSent, todayStr()); refreshVisitorCount(true); return true; }
      return false;
    }).catch(function () { return false; });
  }
  window.DND_VISITS = {
    id: visitorId,
    record: recordVisit,
    refresh: refreshVisitorCount
  };

  window.DND_COMBAT_SYNC = {
    saveNow: combatSaveNow,
    pollNow: syncTickNow,
    init: combatInit,
    stopPoller: stopSyncPoller,
    isCloud: function () { return combatCloudConfigured; },
    statusText: function () { return window.__combatSyncText; },
    /* Called by js/intents.js when a combat intent is recorded. */
    markDirty: function () { combatPending = true; combatFlushStreak = 0; queueCombatSave(); startSyncPoller(); },
    /* Read-only introspection for the harness divergence guard
       (review fix 5): the last server doc adopted, cloned so a
       caller cannot mutate sync state. */
    debugAdopted: function () { return combatAdopted ? syncClone(combatAdopted) : null; }
  };
  window.DND_CLOUD = {
    saveNow: function () { return flushPartyOps(false); },
    partyReady: function () { return partyInitDone; },
    /* Read-only introspection for the harness divergence guard
       (review fix 5): the last server doc adopted, cloned. */
    debugAdopted: function () { return partyAdopted ? syncClone(partyAdopted) : null; },
    init: function () {
      recordVisit();
      refreshVisitorCount(true);
      combatInit();
      partyInit();
      if (!state.ruleset) state.ruleset = '5e2014';
      setStatus('Loading party…');
      setExplainer();
    }
  };

  // Run after the main sheet script has rendered.
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { window.DND_CLOUD.init(); });
  } else {
    window.DND_CLOUD.init();
  }
})();
