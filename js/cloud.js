/* Cloud sync for the Vercel-hosted sheet — ops protocol.
   See SYNC_PROTOCOL.md. The sheet's own save() still writes
   localStorage (offline cache). This wrapper also POSTs small typed
   ops to /api/party (Vercel Blob), debounced, and on load pulls the
   server copy first so every browser opening this link sees the same
   party. Clients never POST a whole document: at flush time the local
   state is diffed against the last-adopted server state
   (js/sync-diff.js) and only the resulting ops are sent. The server
   applies them to its authoritative copy, bumps serverRev, and
   returns the new document, which the client adopts.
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
      'Last saved to cloud: <strong>' + esc(last) + '</strong> · Save state: <strong>' + esc(computeSaveState()) + '</strong>';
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
    return Promise.race([
      fetch(url, opts),
      new Promise(function (_, reject) {
        setTimeout(function () { reject(new Error('fetch timeout')); }, ms || 10000);
      })
    ]);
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
  function syncPollInterval() {
    var inFight = (typeof combat !== 'undefined' && combat.active) || (typeof fightMode !== 'undefined' && fightMode);
    var mapOpen = (typeof mapView !== 'undefined' && mapView);
    return (inFight || mapOpen) ? 4000 : 15000;
  }
  function scheduleSyncTick() {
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
    scheduleSyncTick();
  }
  function stopSyncPoller() {
    if (syncPollTimer) { clearTimeout(syncPollTimer); syncPollTimer = null; syncPollDelay = 0; }
  }
  function syncTickNow() {
    /* A deferred render (someone was typing when a remote state
       arrived) runs now that focus has moved. */
    if (typeof combatRenderPending !== 'undefined' && combatRenderPending && !isTyping()) {
      combatRenderPending = false;
      try { refreshCombat(); } catch (e) {}
    }
    /* Inits first: a store that has not read the server yet may not
       be polled, and may not write. */
    var pending = syncStores.filter(function (s) { return !s.initDone() && !s.knownAbsent(); });
    if (pending.length) {
      pending.forEach(function (s) { try { s.init(); } catch (e) {} });
      return Promise.resolve(false);
    }
    if (syncStores.length && syncStores.every(function (s) { return s.knownAbsent(); })) {
      stopSyncPoller();
      return Promise.resolve(false);
    }
    noteVersionsPoll();
    return fetchTimeout('/api/versions').then(function (r) { return r.json(); }).then(function (v) {
      if (!v || v.error) {
        if (v && v.error === 'blob_not_configured') {
          syncStores.forEach(function (s) { if (s.markAbsent) s.markAbsent(); });
          stopSyncPoller();
          return false;
        }
        /* Versions unreadable: fall back to fetching each document
           directly (safe, one tick). */
        syncStores.forEach(function (s) { if (!s.knownAbsent()) s.fetchIfMoved(null); });
        return false;
      }
      syncStores.forEach(function (s) { if (!s.knownAbsent()) s.fetchIfMoved(v); });
      return true;
    }).catch(function () {
      syncStores.forEach(function (s) { if (!s.knownAbsent()) s.fetchIfMoved(null); });
      return false;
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
      stats: function () {
        return {
          versionsPolls: syncStats.versionsPolls,
          fetches: { party: syncStats.fetches.party, combat: syncStats.fetches.combat, map: syncStats.fetches.map, rolls: syncStats.fetches.rolls },
          lastSavedAt: syncStats.lastSavedAt
        };
      }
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
     for the re-diff (which then holds only edits made DURING the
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
  function adoptPartyDoc(j, rejected, opts) {
    var serverDoc = partyDocFrom(j);
    var activeBefore = state.activeId ? activeChar() : null;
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
        state.characters = mergeParty(partyFlushSnapshot, serverDoc, state.characters);
      } else if (alreadyMine) {
        /* This document already contains my edits (see the header
           comment): no merge — keep the live local state, dropping
           only characters the server tombstoned. The re-diff below
           then holds only edits made since this document. */
        var tombMine = serverDoc.deletedCharacters || [];
        if (tombMine.length) {
          state.characters = state.characters.filter(function (c) { return tombMine.indexOf(c.id) === -1; });
        }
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
        state.characters = mergeParty(baseline, serverDoc, state.characters);
      }
      /* Ruleset: adopt the server's unless this session changed it
         since the baseline it is measured against — the POST-time
         snapshot on the ring-landed path, the adopted doc otherwise. */
      var rulesetBaseline = ringLanded ? partyFlushSnapshot : baseline;
      if ((state.ruleset || '5e2014') === (rulesetBaseline.ruleset || '5e2014') && serverDoc.ruleset) state.ruleset = serverDoc.ruleset;
      if (state.activeId && !activeChar()) state.activeId = null;
      origSave();
    }
    partyAdopted = syncClone(serverDoc);
    partyServerRev = +j.serverRev || 0;
    partyWriteId = j.writeId || null;
    var d = diffParty(partyAdopted, state.characters, state.ruleset);
    partyPending = d.ops.length > 0;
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
      try { renderSheet(); } catch (e) {}
      try { showToast('Sheet refreshed', '—', activeAfter.name + ' was updated on another browser, so this sheet now shows the latest version.', ''); } catch (e) {}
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
    var d = diffParty(partyAdopted, state.characters, state.ruleset);
    /* Characters the server tombstoned: drop them locally now (the
       merge normally does this on adopt; this covers a tombstone the
       client already knew about but still holds). */
    if (d.removals.length) {
      var rem = {};
      d.removals.forEach(function (id) { rem[id] = true; });
      state.characters = state.characters.filter(function (c) { return !rem[c.id]; });
      if (state.activeId && !activeChar()) state.activeId = null;
      origSave();
      d = diffParty(partyAdopted, state.characters, state.ruleset);
    }
    if (!d.ops.length) {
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
       not recompute the diff or refresh the snapshot, or edits made
       since the POST fold into the same id, the server ring-hits
       it, and the snapshot merge discards them. A genuine-409 retry
       is the same logical flush too: it re-sends the frozen ops
       against the fresh baseRev the adopt just set. */
    if (!partyFlushWriteId) {
      partyFlushWriteId = newWriteId();
      partyFlushOps = d.ops;
      partyFlushSnapshot = { characters: syncClone(state.characters), ruleset: state.ruleset || '5e2014' };
    } else if (!partyFlushOps) {
      /* Defensive: an id with no frozen ops (no mint site leaves
         one behind). Freeze the current diff rather than re-sending
         a recomputed body on every retry. */
      partyFlushOps = d.ops;
    }
    return postJson('/api/party', { baseRev: partyServerRev, ops: partyFlushOps, writeId: partyFlushWriteId }).then(function (res) {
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
        /* The response document already contains the ops just flushed.
           adoptPartyDoc merges it against the POST-time snapshot
           when the doc's ring holds this flush's id (review
           6136246335 fix 2) — which, when the response IS this
           flush's result, reduces to the flushed adopt: the merge
           keeps the local state, the new document only becoming the
           baseline for the re-diff (which then holds only edits
           made DURING the flush). A plain merge against the old
           baseline would rebase my own delta onto a server HP that
           already includes it. */
        adoptPartyDoc(j, j.rejected, { flushed: true });
        partyFlushWriteId = null;
        partyFlushOps = null;
        partyFlushSnapshot = null;
        noteSaved();
        if (partyPending) {
          var d2 = diffParty(partyAdopted, state.characters, state.ruleset);
          if (d2.ops.length) {
            if (partyFlushStreak < 2) {
              partyFlushStreak++;
              return flushPartyOps(true);
            }
            /* Still dirty after chained flushes with no new user edit:
               stop hammering and let the retry timer pick it up. */
            schedulePartyRetry();
          }
        }
        if (!partyPending) setStatus('Saved to cloud • ' + timeNow());
        setExplainer();
        return true;
      }
      if (res.status === 409 && j && (j.error === 'conflict' || j.error === 'stale_client')) {
        /* Someone else wrote first: adopt their document, rebase our
           pending ops onto it (the diff recomputes against the fresh
           copy), and retry — bounded, then surface it. The flush id
           is KEPT: the first POST never applied (a genuine conflict),
           so the id is not in the server's ring, and the retry is
           the same logical flush — reusing the id is what makes a
           lost response on the retry itself dedupe instead of
           double-applying. */
        adoptPartyDoc(j);
        partyConflictAttempts++;
        if (partyConflictAttempts <= 3) return flushPartyOps(true);
        partyConflict = true;
        setStatus('Sync conflict — reload to see the latest changes');
        try { showToast('Sync conflict', '—', 'Your last change could not be merged. Reload to see the latest party.', ''); } catch (e) {}
        return false;
      }
      if (j && j.error === 'blob_not_configured') {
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
  var origSave = save;
  save = function () {
    origSave();
    partyPending = true;
    partyFlushStreak = 0;
    queueCloudSave();
  };

  function partyInit() {
    if (partyInitInFlight) return;
    partyInitInFlight = true;
    partyKnownAbsent = false;
    noteDocFetch('party');
    fetchTimeout('/api/party').then(function (r) { return r.json(); }).then(function (j) {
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
          try { if (state.activeId && activeChar()) renderSheet(); else renderRoster(); } catch (e) {}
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
           as ops. */
        partyAdopted = { characters: [], deletedCharacters: [], ruleset: j.ruleset || '5e2014' };
        partyServerRev = +j.serverRev || 0;
        partyWriteId = j.writeId || null;
        partyPending = true;
        setStatus('Uploading this browser’s party to the cloud…');
        flushPartyOps(false);
        if (state.activeId && activeChar()) renderSheet(); else renderRoster();
      } else if (serverChars.length > 0 || j.updatedAt) {
        adoptPartyDoc(j);
        setStatus('Shared party loaded • ' + serverChars.length + ' character' + (serverChars.length === 1 ? '' : 's'));
        if (state.activeId && activeChar()) renderSheet(); else renderRoster();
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
        try { if (state.activeId && activeChar()) renderSheet(); else renderRoster(); } catch (e) {}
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
    /* While a fight is running, character HP is shared state too: if
       another browser saved the party, pick it up so the HP strip
       shows live HP. Outside a fight the party is not polled. */
    if (!partyInitDone || partyKnownAbsent) return Promise.resolve(false);
    if (!(combat.active || fightMode)) return Promise.resolve(false);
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
    var d = diffParty(partyAdopted, state.characters, state.ruleset);
    if (!d.ops.length) return false;
    /* The beacon carries the same per-flush id: if it lands, a later
       flush of the same still-pending ops reuses the id and the
       server ring-hits instead of applying them twice. The op list
       and snapshot are frozen with the id (review 6138270326 fix
       1): a visibilitychange beacon fired while a POST is in flight
       must re-send that exact body, not refresh the snapshot — the
       refresh was the same lost update as the retry path. */
    if (!partyFlushWriteId) {
      partyFlushWriteId = newWriteId();
      partyFlushOps = d.ops;
      partyFlushSnapshot = { characters: syncClone(state.characters), ruleset: state.ruleset || '5e2014' };
    } else if (!partyFlushOps) {
      partyFlushOps = d.ops;
    }
    return sendBeaconJson('/api/party', { baseRev: partyServerRev, ops: partyFlushOps, writeId: partyFlushWriteId });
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
      return tag === 'input' || tag === 'textarea' || tag === 'select';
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
  function adoptCombatDoc(j, rejected) {
    var serverDoc = combatDocFrom(j);
    if (rejected && rejected.length) {
      var drop = {};
      rejected.forEach(function (r) { if ((r.op === 'addEntry' || r.op === 'updateEntry') && r.id) drop[r.id] = true; });
      if (Object.keys(drop).length) {
        combat.entries = combat.entries.filter(function (e) { return !drop[e.id]; });
      }
    }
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
      var merged = mergeCombat(adoptedForMerge, serverDoc, combat, fightMode);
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
    var d = diffCombat(combatAdopted, combat, fightMode);
    combatPending = d.ops.length > 0;
    /* See partyFlushWriteId: the pending flush id dies with the
       pending ops, so a later flush mints a fresh one. */
    if (!combatPending) combatFlushWriteId = null;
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
    var d = diffCombat(combatAdopted, combat, fightMode);
    if (d.removals.length) {
      var rem = {};
      d.removals.forEach(function (id) { rem[id] = true; });
      combat.entries = combat.entries.filter(function (e) { return !rem[e.id]; });
      origSaveCombat();
      d = diffCombat(combatAdopted, combat, fightMode);
    }
    if (!d.ops.length) {
      combatPending = false;
      combatFlushWriteId = null;
      setCombatStatus(COMBAT_SHARED);
      return Promise.resolve(true);
    }
    combatPending = true;
    combatInFlight = true;
    setCombatStatus('Saving combat…');
    if (!combatFlushWriteId) combatFlushWriteId = newWriteId();
    return postJson('/api/combat', { baseRev: combatServerRev, ops: d.ops, writeId: combatFlushWriteId }).then(function (res) {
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
        adoptCombatDoc(j, j.rejected);
        combatFlushWriteId = null;
        noteSaved();
        if (combatPending) {
          var d2 = diffCombat(combatAdopted, combat, fightMode);
          if (d2.ops.length) {
            if (combatFlushStreak < 2) {
              combatFlushStreak++;
              return flushCombatOps(true);
            }
            scheduleCombatRetry();
          }
        }
        if (!combatPending) setCombatStatus(COMBAT_SHARED);
        startSyncPoller();
        return true;
      }
      if (res.status === 409 && j && (j.error === 'conflict' || j.error === 'stale_client')) {
        adoptCombatDoc(j);
        combatConflictAttempts++;
        if (combatConflictAttempts <= 3) return flushCombatOps(true);
        combatConflict = true;
        setCombatStatus(COMBAT_CONFLICT);
        try { showToast('Combat sync conflict', '—', 'Your last combat change could not be merged. Reload to see the latest turn order.', ''); } catch (e) {}
        return false;
      }
      if (j && j.error === 'blob_not_configured') {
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
    fetchTimeout('/api/combat').then(function (r) { return r.json(); }).then(function (j) {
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
    var d = diffCombat(combatAdopted, combat, fightMode);
    if (!d.ops.length) return false;
    if (!combatFlushWriteId) combatFlushWriteId = newWriteId();
    return sendBeaconJson('/api/combat', { baseRev: combatServerRev, ops: d.ops, writeId: combatFlushWriteId });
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
      // applied state never marks itself dirty.
      combatPending = true;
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
        combatPending = true;
        combatFlushStreak = 0;
        queueCombatSave();
        startSyncPoller();
      };
    }
  }
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && typeof combat !== 'undefined') syncTickNow();
      if (document.hidden) flushAllBeacon();
    });
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', function () {
      if (typeof combat !== 'undefined') syncTickNow();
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
    statusText: function () { return window.__combatSyncText; }
  };
  window.DND_CLOUD = {
    saveNow: function () { return flushPartyOps(false); },
    partyReady: function () { return partyInitDone; },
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
