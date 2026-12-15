// Sync engine — ported from js/cloud.js (party + combat stores, tick),
// js/rolls.js (shared dice log) and js/map-sync.js (map store).
// The engine is framework-agnostic: it owns the documents, the intent
// queues, the flush/adopt/merge logic and the poll tick, and notifies
// React subscribers (a version counter) whenever anything changes.
// It does NO DOM work: no render calls, no deferred-render machinery,
// no "adoption orphans the open sheet" re-binding — React re-renders
// from the engine's current state, and event handlers read the engine
// at event time, so those vanilla bug classes do not exist here.
// Status text, sync stats and toasts live in this.ui for components
// to read.

import { fetchTimeout, fetchJsonTimeout, postJson, sendBeaconJson } from './api.js';
import {
  mergeParty, mergeCombat, mergeMap,
  diffParty, diffCombat, diffMap,
  syncClone, syncById,
  partyApplyHpDelta, mapTokenKey,
} from './sync-diff.js';
import {
  validatePartyIntent, validateCombatIntent, validateMapIntent,
  buildCharacterFieldIntent,
  prunePartyIntents, pruneCombatIntents, pruneMapIntents,
  stripIntentMeta, drainSentIntents,
} from './intents.js';
import { STORAGE_KEYS, lsGet, lsSet, lsGetJSON, lsSetJSON } from '../storage.js';
import { ensureShape } from '../characters.js';
import { uid, newWriteId } from '../util.js';
import {
  emptyMapState, ensureMapShape, syncTokensWithParty,
  tokenByCharId, tokenById,
} from '../mapLogic.js';

const COMBAT_LOCAL = 'Combat is saved in this browser only — the cloud store is not set up for this link.';
const COMBAT_SHARED = 'Shared combat — every browser in the party sees the same turn order.';
const COMBAT_FAILED = 'Combat cloud sync failed — using this browser’s copy. The tracker may be out of sync with the group.';
const COMBAT_RETRYING = 'Combat not saved to cloud — retrying. Your changes are safe in this browser.';
const COMBAT_CONFLICT = 'Combat sync conflict — reload to see the latest turn order.';
const MAP_LOCAL = 'Map is saved in this browser only — the cloud store is not set up for this link.';
const MAP_SHARED = 'Shared map — every browser in the party sees the same map.';
const MAP_FAILED = 'Map cloud sync failed — using this browser’s copy. The map may be out of sync with the group.';
const MAP_RETRYING = 'Map not saved to cloud — retrying. Your changes are safe in this browser.';
const MAP_CONFLICT = 'Map sync conflict — reload to see the latest map.';
const SHARED_EXPLAINER = 'Shared cloud save — everyone opening this link sees the same party. Export JSON still works as a backup.';
const LOCAL_EXPLAINER = 'Cloud save is not set up for this link yet, so characters are saved in this browser only. Export JSON as a backup.';
const MAP_NO_STORE_STRIKES = 3;
const VISITOR_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;

function emptyCombat() {
  return { active: false, started: false, round: 1, current: 0, entries: [], rev: 0 };
}

function fmtClock(ms) {
  try { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); } catch (e) { return ''; }
}

function timeNow() {
  try { return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; }
}

export class SyncEngine {
  constructor() {
    this.version = 0;
    this.listeners = new Set();

    // ---- Local state (persisted to localStorage) ----
    const savedParty = lsGetJSON(STORAGE_KEYS.party);
    this.party = { characters: [], ruleset: '5e2014' };
    if (savedParty && Array.isArray(savedParty.characters)) {
      this.party.characters = savedParty.characters.map(ensureShape);
      this.party.ruleset = savedParty.ruleset || '5e2014';
    }
    const savedCombat = lsGetJSON(STORAGE_KEYS.combat);
    this.combat = emptyCombat();
    if (savedCombat && typeof savedCombat === 'object') {
      this.combat = {
        active: !!savedCombat.active, started: !!savedCombat.started,
        round: savedCombat.round || 1, current: savedCombat.current || 0,
        entries: Array.isArray(savedCombat.entries) ? savedCombat.entries : [], rev: 0,
      };
    }
    this.fightMode = !!lsGetJSON(STORAGE_KEYS.fight);
    const savedMap = lsGetJSON(STORAGE_KEYS.map);
    this.map = savedMap && typeof savedMap === 'object' ? ensureMapShape(savedMap) : emptyMapState();
    this.rolls = { hidden: false, entries: [] };

    // ---- UI state (React reads this; the engine never touches the DOM) ----
    this.ui = {
      status: 'Loading party…',
      explainer: LOCAL_EXPLAINER,
      combatStatus: COMBAT_LOCAL,
      mapStatus: MAP_LOCAL,
      toast: null, // {label, total, detail, kind}
      partyLoadState: 'pending', // 'pending' | 'ready'
      visitorCount: '',
      mapClaimLost: null, // {charId, name, owner}
      mapOpen: false, // set by the MapView mount/unmount; drives the poll interval
    };
    this.syncStats = { versionsPolls: 0, fetches: { party: 0, combat: 0, map: 0, rolls: 0 }, lastSavedAt: null };
    this.sessionRollIds = {};

    // ---- Party store ----
    this.partyAdopted = null;
    this.partyServerRev = 0;
    this.partyWriteId = null;
    this.partyInitDone = false;
    this.partyInitInFlight = false;
    this.partyKnownAbsent = false;
    this.partyInFlight = false;
    this.partyConflict = false;
    this.partyConflictAttempts = 0;
    this.partyRetryTimer = null;
    this.partyRetryDelay = 2000;
    this.partyFlushWriteId = null;
    this.partyFlushOps = null;
    this.partyFlushSnapshot = null;
    this.partyFlushStreak = 0;
    this.partyIntents = [];
    this.partyUnconfirmed = [];
    this.partyLoadBaseline = { characters: syncClone(this.party.characters), ruleset: this.party.ruleset || '5e2014' };
    this.partySyncTimer = null;

    // ---- Combat store ----
    this.combatAdopted = null;
    this.combatServerRev = 0;
    this.combatWriteId = null;
    this.combatInitDone = false;
    this.combatInitInFlight = false;
    this.combatKnownAbsent = false;
    this.combatCloudConfigured = false;
    this.combatInFlight = false;
    this.combatConflict = false;
    this.combatConflictAttempts = 0;
    this.combatRetryTimer = null;
    this.combatRetryDelay = 2000;
    this.combatFlushWriteId = null;
    this.combatFlushOps = null;
    this.combatFlushStreak = 0;
    this.combatIntents = [];
    this.combatUnconfirmed = [];
    this.combatLoadBaseline = {
      combat: syncClone(this.combat),
      fightMode: this.fightMode,
    };
    this.combatSyncTimer = null;

    // ---- Map store ----
    this.mapAdopted = null;
    this.mapServerRev = 0;
    this.mapWriteId = null;
    this.mapInitDone = false;
    this.mapInitInFlight = false;
    this.mapKnownAbsent = false;
    this.mapCloudConfigured = false;
    this.mapSaving = false;
    this.mapDirty = false;
    this.mapConflict = false;
    this.mapConflictAttempts = 0;
    this.mapRetryTimer = null;
    this.mapRetryDelay = 2000;
    this.mapFlushWriteId = null;
    this.mapFlushOps = null;
    this.mapFlushStreak = 0;
    this.mapIntents = [];
    this.mapUnconfirmed = [];
    this.mapLoadBaseline = syncClone(this.map);
    this.mapSyncTimer = null;
    this.mapNoStoreStrikes = 0;
    this.mapFlushFailures = 0;
    this.mapForceClaims = {};

    // ---- Rolls store ----
    this.rollsAdopted = null;
    this.rollsServerRev = 0;
    this.rollsWriteId = null;
    this.rollsInitDone = false;
    this.rollsInitInFlight = false;
    this.rollsKnownAbsent = false;
    this.rollsPendingAppends = [];
    this.rollsInFlight = false;
    this.rollsRetryTimer = null;
    this.rollsRetryDelay = 2000;
    this.rollsFlushWriteId = null;
    this.rollsUidCounter = 0;
    this.rollsStatus = '';

    // ---- Tick / poller ----
    this.cloudConfigured = false;
    this.syncStores = [];
    this.syncPollTimer = null;
    this.syncPollDelay = 0;
    this.syncTickInFlight = null;
    this._storeRoundTimeoutMs = 12000;
    this._inited = false;

    this._boundVisibility = null;
    this._boundFocus = null;
    this._boundBeforeUnload = null;
  }

  // ---- Subscription (React) ----
  subscribe(listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getVersion() {
    return this.version;
  }

  notify() {
    this.version++;
    this.listeners.forEach((l) => { try { l(); } catch (e) { /* ignore */ } });
  }

  // ---- Toast (engine-level; the Toast component renders ui.toast) ----
  showToast(label, total, detail, kind) {
    this.ui.toast = { label: String(label || ''), total: String(total || ''), detail: String(detail || ''), kind: kind || '' };
    this.notify();
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => {
      this.ui.toast = null;
      this.notify();
    }, 3400);
  }

  // ---- Sync stats (More-menu readout) ----
  noteVersionsPoll() { this.syncStats.versionsPolls++; this.notify(); }
  noteDocFetch(store) { if (this.syncStats.fetches[store] !== undefined) { this.syncStats.fetches[store]++; this.notify(); } }
  noteSaved() { this.syncStats.lastSavedAt = Date.now(); this.notify(); }

  computeSaveState() {
    const texts = [
      this.ui.status || '',
      this.ui.combatStatus || '',
      this.ui.mapStatus || '',
      this.rollsStatus || '',
    ];
    const joined = texts.join(' | ');
    if (/conflict/i.test(joined)) return 'Sync conflict — reload to see the latest changes';
    if (/sync error/i.test(joined)) return 'Sync error — the server rejected the last change';
    if (/not saved|retrying/i.test(joined)) return 'Not saved to cloud — retrying';
    if (/saving/i.test(joined)) return 'Saving…';
    if (this.cloudConfigured) return 'Saved to cloud';
    return 'Saved locally in this browser';
  }

  getSyncStatusText() {
    const f = this.syncStats.fetches;
    const last = this.syncStats.lastSavedAt ? fmtClock(this.syncStats.lastSavedAt) : '—';
    return {
      versionsPolls: this.syncStats.versionsPolls,
      fetches: { party: f.party, combat: f.combat, map: f.map, rolls: f.rolls },
      lastSavedAt: last,
      saveState: this.computeSaveState(),
    };
  }

  setStatus(t) { this.ui.status = t; this.notify(); }
  setExplainer() { this.ui.explainer = this.cloudConfigured ? SHARED_EXPLAINER : LOCAL_EXPLAINER; this.notify(); }
  setLocalStatus() { this.setStatus('Saved locally in this browser'); this.setExplainer(); }
  setCombatStatus(t) { this.ui.combatStatus = t; this.notify(); }
  setMapStatus(t) { this.ui.mapStatus = t; this.notify(); }

  // ---- Local persistence ----
  persistPartyLocal() { lsSetJSON(STORAGE_KEYS.party, this.party); }
  persistCombatLocal() { lsSetJSON(STORAGE_KEYS.combat, this.combat); lsSetJSON(STORAGE_KEYS.fight, this.fightMode); }
  persistMapLocal() { lsSetJSON(STORAGE_KEYS.map, this.map); }

  // The sheet's save(): persist locally and queue the cloud flush.
  // Intent recording marks the store dirty; a save with no recorded
  // intent writes nothing to the cloud.
  saveParty() {
    this.persistPartyLocal();
    this.partyFlushStreak = 0;
    this.queuePartySave();
    this.notify();
  }

  saveCombat() {
    this.combatFlushStreak = 0;
    this.persistCombatLocal();
    this.queueCombatSave();
    this.startSyncPoller();
    this.notify();
  }

  mapMutate() {
    this.mapFlushStreak = 0;
    this.persistMapLocal();
    this.queueMapSave();
    this.startSyncPoller();
    this.notify();
  }

  // ---- Intent recording ----
  recordPartyIntent(op) {
    const clean = validatePartyIntent(op);
    if (!clean) return false;
    this.partyIntents.push(clean);
    this.markPartyDirty();
    return true;
  }

  recordCombatIntent(op) {
    const clean = validateCombatIntent(op);
    if (!clean) return false;
    this.combatIntents.push(clean);
    this.markCombatDirty();
    return true;
  }

  recordMapIntent(op) {
    const clean = validateMapIntent(op);
    if (!clean) return false;
    this.mapIntents.push(clean);
    this.markMapDirty();
    return true;
  }

  // Last recorded setScalar value for a key in the pending combat
  // intent queue, or undefined. recordCombatScalarChanges uses this
  // as the baseline: a plain before/after diff is blind to an
  // excursion that returns to the starting value (combat.js quirk 1).
  lastRecordedCombatScalar(key) {
    let found;
    this.combatIntents.forEach((op) => {
      if (op && op.op === 'setScalar' && op.key === key) found = op.value;
    });
    return found;
  }

  // Record an updateCharacter for the whitelisted fields that changed
  // between two snapshots of one character, taken synchronously around
  // a single user action. hp and diceLog excluded unless includeHp.
  recordCharacterFieldChanges(charId, before, after, includeHp) {
    const op = buildCharacterFieldIntent(charId, before, after, includeHp);
    if (!op) return false;
    return this.recordPartyIntent(op);
  }

  markPartyDirty() {
    this.partyFlushStreak = 0;
    this.queuePartySave();
  }

  markCombatDirty() {
    this.combatFlushStreak = 0;
    this.queueCombatSave();
    this.startSyncPoller();
  }

  markMapDirty() {
    this.mapDirty = true;
    this.mapFlushStreak = 0;
    this.queueMapSave();
    this.startSyncPoller();
  }

  queuePartySave() {
    clearTimeout(this.partySyncTimer);
    this.partySyncTimer = setTimeout(() => { this.flushPartyOps(false); }, 800);
  }

  queueCombatSave() {
    clearTimeout(this.combatSyncTimer);
    this.combatSyncTimer = setTimeout(() => { this.flushCombatOps(false); }, 800);
  }

  queueMapSave() {
    clearTimeout(this.mapSyncTimer);
    this.mapSyncTimer = setTimeout(() => { this.flushMapOps(false); }, 800);
  }

  // ---- Party helpers ----
  activeChar(id) {
    const target = id || this.activeId;
    if (!target) return null;
    return this.party.characters.find((c) => c.id === target) || null;
  }

  partyStillLoading() {
    return this.ui.partyLoadState === 'pending';
  }

  partyDocFrom(j) {
    return {
      characters: Array.isArray(j.characters) ? j.characters : [],
      deletedCharacters: Array.isArray(j.deletedCharacters) ? j.deletedCharacters : [],
      ruleset: j.ruleset || '5e2014',
    };
  }

  reconcilePartyHpAfterFlush(serverDoc) {
    const adoptedById = {};
    (serverDoc.characters || []).forEach((c) => { adoptedById[c.id] = c; });
    const remaining = this.partyIntents;
    this.party.characters.forEach((lc) => {
      const ac = adoptedById[lc.id];
      if (!ac || !ac.hp) return;
      let hp = syncClone(ac.hp);
      remaining.forEach((op) => {
        if (!op || typeof op !== 'object') return;
        if (op.op === 'adjustHp' && op.id === lc.id && typeof op.delta === 'number') hp = partyApplyHpDelta(syncClone(hp), op.delta);
        else if (op.op === 'updateCharacter' && op.id === lc.id && op.fields && op.fields.hp) hp = syncClone(op.fields.hp);
      });
      lc.hp = hp;
    });
  }

  restoreLocalOnlyDiceLog(mergedChars, localChars, snapshotDoc, serverDoc, adoptedDoc) {
    if (!mergedChars || !localChars) return mergedChars;
    const snapById = syncById(snapshotDoc && snapshotDoc.characters);
    const servById = syncById(serverDoc && serverDoc.characters);
    const adopById = syncById(adoptedDoc && adoptedDoc.characters);
    return mergedChars.map((mc) => {
      let lc = null;
      localChars.forEach((c) => { if (c.id === mc.id) lc = c; });
      const sc = snapById[mc.id], sv = servById[mc.id], ad = adopById[mc.id];
      if (!lc || !sc) return mc;
      const snapUids = {}, servUids = {}, adopUids = {}, mergedUids = {};
      (sc.diceLog || []).forEach((e) => { if (e && e.uid) snapUids[e.uid] = true; });
      ((sv && sv.diceLog) || []).forEach((e) => { if (e && e.uid) servUids[e.uid] = true; });
      ((ad && ad.diceLog) || []).forEach((e) => { if (e && e.uid) adopUids[e.uid] = true; });
      (mc.diceLog || []).forEach((e) => { if (e && e.uid) mergedUids[e.uid] = true; });
      const restore = [];
      (lc.diceLog || []).forEach((e) => {
        if (e && e.uid && snapUids[e.uid] && !servUids[e.uid] && !adopUids[e.uid] && !mergedUids[e.uid]) restore.push(syncClone(e));
      });
      if (!restore.length) return mc;
      const out = syncClone(mc);
      out.diceLog = restore.concat(out.diceLog || []).slice(0, 60);
      return out;
    });
  }

  adoptPartyDoc(j, rejected, opts) {
    const serverDoc = this.partyDocFrom(j);
    const firstAdopt = !this.partyAdopted;
    const diceBefore = {};
    try {
      this.party.characters.forEach((ch) => {
        (ch.diceLog || []).forEach((e) => { diceBefore[this.diceEntryId(e)] = true; });
      });
    } catch (e) { /* ignore */ }
    if (rejected && rejected.length) {
      const drop = {};
      rejected.forEach((r) => { if (r.op === 'upsertCharacter' && r.id) drop[r.id] = true; });
      const droppedNames = [];
      this.party.characters.forEach((c) => { if (drop[c.id]) droppedNames.push(c.name); });
      if (droppedNames.length) {
        this.party.characters = this.party.characters.filter((c) => !drop[c.id]);
        this.showToast('Character removed', '—', droppedNames.join(', ') + ' was deleted on another browser, so it is gone here too.', '');
      }
    }
    // Monotonic adopt: a doc older than the one already adopted must
    // not move partyAdopted backwards (a delayed 200 arriving after a
    // poll already adopted a newer doc).
    if (this.partyAdopted && j.serverRev !== undefined && +j.serverRev < this.partyServerRev) return;
    let ringLanded = false;
    if (!this.partyAdopted && this.partyIntents.length === 0) {
      // Fresh load, no edits this session: server wins wholesale.
      this.party.characters = serverDoc.characters.map(ensureShape);
      if (serverDoc.ruleset) this.party.ruleset = serverDoc.ruleset;
      this.persistPartyLocal();
    } else {
      const baseline = this.partyAdopted || this.partyLoadBaseline || { characters: [], deletedCharacters: [], ruleset: '5e2014' };
      const pendingDeletes = {};
      this.partyIntents.forEach((op) => { if (op.op === 'deleteCharacter' && op.id) pendingDeletes[op.id] = true; });
      ringLanded = !!(this.partyFlushWriteId && this.partyFlushSnapshot
        && Array.isArray(j.writeIds) && j.writeIds.indexOf(this.partyFlushWriteId) !== -1);
      const alreadyMine = !!(opts && opts.flushed)
        || !!(this.partyAdopted && j.serverRev !== undefined && +j.serverRev === this.partyServerRev && (j.writeId || null) === (this.partyWriteId || null));
      if (ringLanded) {
        const preMergePartyChars = this.party.characters;
        this.party.characters = mergeParty(this.partyFlushSnapshot, serverDoc, this.party.characters, pendingDeletes, this.partyIntents);
        this.party.characters = this.restoreLocalOnlyDiceLog(this.party.characters, preMergePartyChars, this.partyFlushSnapshot, serverDoc, this.partyAdopted);
      } else if (alreadyMine) {
        const tombMine = serverDoc.deletedCharacters || [];
        if (tombMine.length) {
          this.party.characters = this.party.characters.filter((c) => tombMine.indexOf(c.id) === -1);
        }
        this.reconcilePartyHpAfterFlush(serverDoc);
        if (opts && opts.flushed) {
          const adoptedLogUids = {};
          (this.partyAdopted && this.partyAdopted.characters || []).forEach((ac) => {
            (ac.diceLog || []).forEach((e) => { if (e && e.uid) adoptedLogUids[e.uid] = true; });
          });
          const serverById = syncById(serverDoc.characters);
          this.party.characters.forEach((ch) => {
            const s = serverById[ch.id];
            if (!s) return;
            const lLog = Array.isArray(ch.diceLog) ? ch.diceLog : [];
            const seen = {};
            lLog.forEach((e) => { if (e && e.uid) seen[e.uid] = true; });
            const missing = [];
            (Array.isArray(s.diceLog) ? s.diceLog : []).forEach((e) => {
              if (e && e.uid && !seen[e.uid] && !adoptedLogUids[e.uid]) missing.push(syncClone(e));
            });
            if (missing.length) ch.diceLog = missing.concat(lLog).slice(0, 60);
          });
        }
      } else {
        if (this.partyFlushWriteId && this.partyFlushSnapshot) {
          this.partyFlushSnapshot = {
            characters: mergeParty(baseline, serverDoc, syncClone(this.partyFlushSnapshot.characters)),
            ruleset: ((this.partyFlushSnapshot.ruleset || '5e2014') === (baseline.ruleset || '5e2014') && serverDoc.ruleset) ? serverDoc.ruleset : this.partyFlushSnapshot.ruleset,
          };
        }
        this.party.characters = mergeParty(baseline, serverDoc, this.party.characters, pendingDeletes, this.partyIntents);
        if (firstAdopt) {
          const serverIds = {};
          serverDoc.characters.forEach((sc) => { serverIds[sc.id] = true; });
          this.party.characters.forEach((lc) => {
            if (serverIds[lc.id]) return;
            let queued = false;
            this.partyIntents.forEach((op) => { if (op.op === 'upsertCharacter' && op.character && op.character.id === lc.id) queued = true; });
            if (!queued) this.recordPartyIntent({ op: 'upsertCharacter', character: lc });
          });
        }
      }
      const rulesetBaseline = ringLanded ? this.partyFlushSnapshot : baseline;
      let pendingRuleset = false;
      this.partyIntents.forEach((op) => { if (op && op.op === 'setRuleset') pendingRuleset = true; });
      if (!pendingRuleset && (this.party.ruleset || '5e2014') === (rulesetBaseline.ruleset || '5e2014') && serverDoc.ruleset) this.party.ruleset = serverDoc.ruleset;
      this.persistPartyLocal();
    }
    this.partyAdopted = syncClone(serverDoc);
    this.partyServerRev = +j.serverRev || 0;
    this.partyWriteId = j.writeId || null;
    const pruned = prunePartyIntents(this.partyIntents, this.partyUnconfirmed, this.partyAdopted);
    this.partyIntents = pruned.queue;
    this.partyUnconfirmed = pruned.unconfirmed;
    const prunedParty = pruned.dropped;
    if (ringLanded && this.partyFlushOps && this.partyFlushOps.length) {
      const landedPartyOps = this.partyFlushOps;
      this.partyIntents = drainSentIntents(this.partyIntents, landedPartyOps);
      this.partyUnconfirmed = this.partyUnconfirmed.filter((op) => landedPartyOps.indexOf(op) === -1);
      landedPartyOps.forEach((op) => { if (prunedParty.indexOf(op) === -1) prunedParty.push(op); });
    }
    if (prunedParty.length) {
      const adoptedPartyChars = syncById(this.partyAdopted.characters);
      let refreshedParty = false;
      const remainingParty = this.partyIntents;
      this.party.characters = this.party.characters.map((lc) => {
        let wasAdd = false;
        prunedParty.forEach((op) => { if (op.op === 'upsertCharacter' && !op._replace && op.character && op.character.id === lc.id) wasAdd = true; });
        if (!wasAdd) return lc;
        const sc = adoptedPartyChars[lc.id];
        if (!sc) return lc;
        refreshedParty = true;
        let clone = syncClone(sc);
        remainingParty.forEach((op) => {
          if (!op || typeof op !== 'object') return;
          if (op.op === 'updateCharacter' && op.id === lc.id && op.fields) {
            Object.keys(op.fields).forEach((f) => { clone[f] = syncClone(op.fields[f]); });
          } else if (op.op === 'adjustHp' && op.id === lc.id && typeof op.delta === 'number') {
            clone.hp = partyApplyHpDelta(syncClone(clone.hp), op.delta);
          } else if (op.op === 'appendRoll' && op.id === lc.id && op.entry && op.entry.uid) {
            clone.diceLog = Array.isArray(clone.diceLog) ? clone.diceLog : [];
            let seen = false;
            clone.diceLog.forEach((e) => { if (e && e.uid === op.entry.uid) seen = true; });
            if (!seen) clone.diceLog.unshift(syncClone(op.entry));
          } else if (op.op === 'upsertCharacter' && op.character && op.character.id === lc.id) {
            clone = syncClone(op.character);
          } else if (op.op === 'clearDiceLog' && op.id === lc.id) {
            clone.diceLog = [];
          }
        });
        return clone;
      });
      if (refreshedParty) { try { this.persistPartyLocal(); } catch (e) { /* ignore */ } }
    }
    if (opts && opts.flushed && this.partyIntents.length === 0) {
      try {
        const divergence = diffParty(this.partyAdopted, this.party.characters, this.party.ruleset);
        const divergenceOps = (divergence && divergence.ops ? divergence.ops : []).filter((o) => !(o.op === 'appendRoll' && o.entry && !isFinite(+o.entry.total)));
        if (divergenceOps.length) {
          try { console.warn('[sync] divergence after flush: local party state differs from the adopted doc with an empty intent queue — a local change has no recorded intent: ' + JSON.stringify(divergenceOps.map((o) => o.op))); } catch (e) { /* ignore */ }
        }
      } catch (e) { /* ignore */ }
    }
    if (this.partyIntents.length === 0) { this.partyFlushWriteId = null; this.partyFlushOps = null; this.partyFlushSnapshot = null; }
    if (ringLanded) {
      this.partyFlushWriteId = null;
      this.partyFlushOps = null;
      this.partyFlushSnapshot = null;
      if (this.partyIntents.length === 0) { this.noteSaved(); this.setStatus('Saved to cloud • ' + timeNow()); }
    }
    if (!firstAdopt) {
      try {
        this.party.characters.forEach((ch) => {
          (ch.diceLog || []).forEach((e) => {
            const id = this.diceEntryId(e);
            if (id && !diceBefore[id]) this.sessionRollIds[id] = true;
          });
        });
      } catch (e) { /* ignore */ }
    }
    this.notify();
  }

  diceEntryId(e) {
    if (!e) return '';
    if (e.uid) return 'uid:' + e.uid;
    return 'legacy:' + (e.t || '') + '|' + (e.label || '') + '|' + (e.total || '');
  }

  schedulePartyRetry() {
    if (this.partyRetryTimer) return;
    const delay = this.partyRetryDelay;
    this.partyRetryDelay = Math.min(15000, this.partyRetryDelay * 2 + 1000);
    this.partyRetryTimer = setTimeout(() => {
      this.partyRetryTimer = null;
      if (this.partyIntents.length) this.flushPartyOps(false);
    }, delay);
  }

  flushPartyOps(chained) {
    if (!this.partyInitDone || this.partyKnownAbsent) return Promise.resolve(false);
    if (!this.partyAdopted) return Promise.resolve(false);
    if (this.partyInFlight) return Promise.resolve(false);
    if (!chained) this.partyFlushStreak = 0;
    let sent = this.partyIntents.slice(0);
    if (!sent.length) {
      this.partyFlushWriteId = null;
      this.partyFlushOps = null;
      this.partyFlushSnapshot = null;
      this.setStatus('Saved to cloud • ' + timeNow());
      this.setExplainer();
      return Promise.resolve(true);
    }
    this.partyInFlight = true;
    this.setStatus('Saving to cloud…');
    if (!this.partyFlushWriteId) {
      this.partyFlushWriteId = newWriteId();
      this.partyFlushOps = sent;
      this.partyFlushSnapshot = { characters: syncClone(this.party.characters), ruleset: this.party.ruleset || '5e2014' };
    } else if (this.partyFlushOps) {
      sent = this.partyFlushOps;
    } else {
      this.partyFlushOps = sent;
    }
    const newlyUnconfirmedParty = sent.filter((op) => this.partyUnconfirmed.indexOf(op) === -1);
    sent.forEach((op) => { if (this.partyUnconfirmed.indexOf(op) === -1) this.partyUnconfirmed.push(op); });
    return postJson('/api/party', { baseRev: this.partyServerRev, ops: stripIntentMeta(sent), writeId: this.partyFlushWriteId }).then((res) => {
      this.partyInFlight = false;
      const j = res.j;
      const ringHit = res.status === 409 && j && j.error === 'conflict'
        && this.partyFlushWriteId && Array.isArray(j.writeIds) && j.writeIds.indexOf(this.partyFlushWriteId) !== -1;
      if ((j && j.ok) || ringHit) {
        this.cloudConfigured = true;
        this.partyConflict = false;
        this.partyConflictAttempts = 0;
        this.partyRetryDelay = 2000;
        this.partyIntents = drainSentIntents(this.partyIntents, sent);
        this.partyUnconfirmed = this.partyUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        this.adoptPartyDoc(j, j.rejected, { flushed: true });
        this.partyFlushWriteId = null;
        this.partyFlushOps = null;
        this.partyFlushSnapshot = null;
        this.noteSaved();
        if (this.partyIntents.length) {
          if (this.partyFlushStreak < 2) {
            this.partyFlushStreak++;
            return this.flushPartyOps(true);
          }
          this.schedulePartyRetry();
        }
        if (!this.partyIntents.length) this.setStatus('Saved to cloud • ' + timeNow());
        this.setExplainer();
        try { this.syncTickNow(); } catch (e) { /* ignore */ }
        return true;
      }
      if (res.status === 409 && j && (j.error === 'conflict' || j.error === 'stale_client')) {
        this.partyUnconfirmed = this.partyUnconfirmed.filter((op) => newlyUnconfirmedParty.indexOf(op) === -1);
        this.adoptPartyDoc(j);
        this.partyUnconfirmed = this.partyUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        this.partyConflictAttempts++;
        if (this.partyConflictAttempts <= 3) return this.flushPartyOps(true);
        this.partyConflict = true;
        this.setStatus('Sync conflict — reload to see the latest changes');
        try { this.showToast('Sync conflict', '—', 'Your last change could not be merged. Reload to see the latest party.', ''); } catch (e) { /* ignore */ }
        return false;
      }
      if (res.status === 400) {
        this.partyUnconfirmed = this.partyUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        const badIdx = (j && typeof j.failedOpIndex === 'number') ? j.failedOpIndex : -1;
        if (badIdx >= 0 && badIdx < sent.length) {
          const badPartyOp = sent[badIdx];
          this.partyIntents = this.partyIntents.filter((op) => op !== badPartyOp);
          if (badPartyOp.op === 'upsertCharacter' && badPartyOp.character && badPartyOp.character.id) {
            const refusedPartyId = badPartyOp.character.id;
            let adoptedHasPartyId = false;
            if (this.partyAdopted && Array.isArray(this.partyAdopted.characters)) {
              this.partyAdopted.characters.forEach((c) => { if (c && c.id === refusedPartyId) adoptedHasPartyId = true; });
            }
            if (!adoptedHasPartyId) {
              this.party.characters = this.party.characters.filter((c) => c.id !== refusedPartyId);
              try { this.persistPartyLocal(); } catch (e) { /* ignore */ }
              this.notify();
            }
          }
          try { console.warn('[sync] dropped rejected party op ' + (badPartyOp.op || '?') + ': ' + (j.detail || j.error || 'bad_op')); } catch (e) { /* ignore */ }
          try { this.showToast('Change dropped', '—', 'The cloud rejected one change' + (j.detail ? ' (' + j.detail + ')' : '') + ' — it was dropped so the rest could save.', ''); } catch (e) { /* ignore */ }
          this.partyConflictAttempts = 0;
          this.partyFlushWriteId = null;
          this.partyFlushOps = null;
          this.partyFlushSnapshot = null;
          return this.flushPartyOps(true);
        }
        this.partyFlushWriteId = null;
        this.partyFlushOps = null;
        this.partyFlushSnapshot = null;
        this.setStatus('Sync error — the server rejected the change' + (j && j.error ? ' (' + j.error + ')' : ''));
        try { this.showToast('Sync error', '—', 'The cloud rejected the last change' + (j && j.detail ? ': ' + j.detail : '') + '. Nothing was saved.', ''); } catch (e) { /* ignore */ }
        return false;
      }
      if (j && j.error === 'blob_not_configured') {
        this.partyUnconfirmed = this.partyUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        this.partyFlushWriteId = null;
        this.partyFlushOps = null;
        this.partyFlushSnapshot = null;
        this.partyKnownAbsent = true;
        this.cloudConfigured = false;
        this.setLocalStatus();
        return false;
      }
      this.schedulePartyRetry();
      this.setStatus('Not saved to cloud — retrying');
      return false;
    }).catch(() => {
      this.partyInFlight = false;
      this.schedulePartyRetry();
      this.setStatus('Not saved to cloud — retrying');
      return false;
    });
  }

  partyInit() {
    if (this.partyInitInFlight) return;
    this.partyInitInFlight = true;
    this.partyKnownAbsent = false;
    this.noteDocFetch('party');
    fetchJsonTimeout('/api/party').then((j) => {
      this.partyInitInFlight = false;
      if (!j || j.error) {
        if (j && j.error === 'blob_not_configured') {
          this.partyInitDone = true;
          this.partyKnownAbsent = true;
          this.cloudConfigured = false;
          this.ui.partyLoadState = 'ready';
          this.setLocalStatus();
          this.notify();
          return;
        }
        this.setStatus('Cloud unavailable (' + ((j && j.error) || 'offline') + ') — using this browser’s copy');
        return;
      }
      this.partyInitDone = true;
      this.ui.partyLoadState = 'ready';
      this.cloudConfigured = !!j.blobConfigured;
      this.setExplainer();
      const serverChars = Array.isArray(j.characters) ? j.characters : [];
      const serverEmpty = !j.updatedAt && !serverChars.length;
      if (serverEmpty && this.party.characters.length > 0) {
        this.partyAdopted = { characters: [], deletedCharacters: [], ruleset: j.ruleset || '5e2014' };
        this.partyServerRev = +j.serverRev || 0;
        this.partyWriteId = j.writeId || null;
        this.party.characters.forEach((c) => {
          let queued = false;
          this.partyIntents.forEach((op) => { if (op.op === 'upsertCharacter' && op.character && op.character.id === c.id) queued = true; });
          if (!queued) this.recordPartyIntent({ op: 'upsertCharacter', character: c });
        });
        this.setStatus('Uploading this browser’s party to the cloud…');
        this.flushPartyOps(false);
        this.notify();
      } else if (serverChars.length > 0 || j.updatedAt) {
        this.adoptPartyDoc(j);
        this.setStatus('Shared party loaded • ' + serverChars.length + ' character' + (serverChars.length === 1 ? '' : 's'));
        if (this.partyIntents.length) this.flushPartyOps(false);
      } else {
        this.partyAdopted = { characters: [], deletedCharacters: [], ruleset: j.ruleset || '5e2014' };
        this.partyServerRev = +j.serverRev || 0;
        this.partyWriteId = j.writeId || null;
        if (this.cloudConfigured) this.setStatus('Shared party is empty — add a character or import from Foundry');
        else this.setStatus('No characters yet — add a character or import from Foundry');
      }
      this.startSyncPoller();
      this.notify();
    }).catch(() => {
      this.partyInitInFlight = false;
      this.setStatus('Offline — using this browser’s copy');
    });
  }

  partyFetchIfMoved(revs) {
    if (!this.partyInitDone || this.partyKnownAbsent) return Promise.resolve(false);
    if (this.partyInFlight) return Promise.resolve(false);
    if (revs) {
      const r = revs.party;
      if (r && r.rev === this.partyServerRev && (r.writeId || null) === (this.partyWriteId || null)) return Promise.resolve(false);
    }
    this.noteDocFetch('party');
    return fetchTimeout('/api/party').then((r) => r.json()).then((j) => {
      if (!j || j.error) {
        if (j && j.error === 'blob_not_configured') { this.partyKnownAbsent = true; this.cloudConfigured = false; this.setLocalStatus(); }
        return false;
      }
      this.adoptPartyDoc(j);
      if (this.partyIntents.length) this.flushPartyOps(false);
      return true;
    }).catch(() => false);
  }

  partyFlushBeacon() {
    if (!this.partyInitDone || this.partyKnownAbsent || !this.partyIntents.length || !this.partyAdopted) return false;
    const sent = (this.partyFlushWriteId && this.partyFlushOps) ? this.partyFlushOps : this.partyIntents.slice(0);
    if (!sent.length) return false;
    if (!this.partyFlushWriteId) {
      this.partyFlushWriteId = newWriteId();
      this.partyFlushOps = sent;
      this.partyFlushSnapshot = { characters: syncClone(this.party.characters), ruleset: this.party.ruleset || '5e2014' };
    } else if (!this.partyFlushOps) {
      this.partyFlushOps = sent;
    }
    return sendBeaconJson('/api/party', { baseRev: this.partyServerRev, ops: stripIntentMeta(sent), writeId: this.partyFlushWriteId });
  }

  // ---- Combat store ----
  combatDocFrom(j) {
    return {
      active: !!j.active, started: !!j.started, round: j.round || 1, current: j.current || 0,
      entries: Array.isArray(j.entries) ? j.entries : [],
      fightMode: !!j.fightMode,
      deletedEntries: Array.isArray(j.deletedEntries) ? j.deletedEntries : [],
    };
  }

  adoptCombatDoc(j, rejected, opts) {
    const serverDoc = this.combatDocFrom(j);
    if (rejected && rejected.length) {
      const drop = {};
      rejected.forEach((r) => { if ((r.op === 'addEntry' || r.op === 'updateEntry') && r.id) drop[r.id] = true; });
      if (Object.keys(drop).length) {
        this.combat.entries = this.combat.entries.filter((e) => !drop[e.id]);
      }
    }
    if (!this.combatAdopted && this.combatIntents.length === 0) {
      this.combat.entries = serverDoc.entries.map((e) => Object.assign({}, e));
      this.combat.current = serverDoc.current;
      this.combat.round = serverDoc.round;
      this.combat.active = serverDoc.active;
      this.combat.started = serverDoc.started;
      this.combat.rev = +j.serverRev || 0;
      this.setFightModeLocal(serverDoc.fightMode);
      this.persistCombatLocal();
    } else {
      const baseline = this.combatAdopted || (this.combatLoadBaseline ? this.combatLoadBaseline.combat : { active: false, started: false, round: 1, current: 0, entries: [] });
      const baselineFm = this.combatAdopted ? this.combatAdopted.fightMode : (this.combatLoadBaseline ? this.combatLoadBaseline.fightMode : false);
      const adoptedForMerge = Object.assign({}, baseline, { fightMode: baselineFm });
      const pendingCombatIntents = this.combatIntents.slice(0);
      const merged = mergeCombat(adoptedForMerge, serverDoc, this.combat, this.fightMode, pendingCombatIntents);
      this.combat.entries = merged.combat.entries;
      this.combat.current = merged.combat.current;
      this.combat.round = merged.combat.round;
      this.combat.active = merged.combat.active;
      this.combat.started = merged.combat.started;
      this.combat.rev = +j.serverRev || 0;
      this.setFightModeLocal(merged.fightMode);
      this.persistCombatLocal();
    }
    this.combatAdopted = syncClone(serverDoc);
    this.combatServerRev = +j.serverRev || 0;
    this.combatWriteId = j.writeId || null;
    const pruned = pruneCombatIntents(this.combatIntents, this.combatUnconfirmed, this.combatAdopted);
    this.combatIntents = pruned.queue;
    this.combatUnconfirmed = pruned.unconfirmed;
    const prunedCombat = pruned.dropped;
    if (prunedCombat.length) {
      const adoptedCombatEntries = syncById(this.combatAdopted.entries);
      const remainingCombat = this.combatIntents;
      this.combat.entries = (this.combat.entries || []).map((le) => {
        let wasAdd = false;
        prunedCombat.forEach((op) => { if (op.op === 'addEntry' && op.entry && op.entry.id === le.id) wasAdd = true; });
        if (!wasAdd) return le;
        const se = adoptedCombatEntries[le.id];
        if (!se) return le;
        const clone = syncClone(se);
        remainingCombat.forEach((op) => {
          if (!op || typeof op !== 'object') return;
          if (op.op === 'updateEntry' && op.id === le.id && op.fields) {
            Object.keys(op.fields).forEach((f) => { clone[f] = syncClone(op.fields[f]); });
          }
        });
        return clone;
      });
      try { this.persistCombatLocal(); } catch (e) { /* ignore */ }
    }
    if (opts && opts.flushed && this.combatIntents.length === 0) {
      try {
        const combatDivergence = diffCombat(this.combatAdopted, this.combat, this.fightMode);
        if (combatDivergence && combatDivergence.ops && combatDivergence.ops.length) {
          try { console.warn('[sync] divergence after flush: local combat state differs from the adopted doc with an empty intent queue — a local change has no recorded intent: ' + JSON.stringify(combatDivergence.ops.map((o) => o.op))); } catch (e) { /* ignore */ }
        }
      } catch (e) { /* ignore */ }
    }
    if (this.combatIntents.length === 0) { this.combatFlushWriteId = null; this.combatFlushOps = null; }
    this.notify();
  }

  // Set fightMode without recording (adopts use this; user flips use setFightMode).
  setFightModeLocal(v) {
    this.fightMode = !!v;
  }

  // A lone fight-mode flip is a combat mutation: record the setScalar.
  setFightMode(v) {
    this.setFightModeLocal(v);
    this.recordCombatIntent({ op: 'setScalar', key: 'fightMode', value: !!v });
    this.persistCombatLocal();
    this.queueCombatSave();
    this.startSyncPoller();
    this.notify();
  }

  scheduleCombatRetry() {
    if (this.combatRetryTimer) return;
    const delay = this.combatRetryDelay;
    this.combatRetryDelay = Math.min(15000, this.combatRetryDelay * 2 + 1000);
    this.combatRetryTimer = setTimeout(() => {
      this.combatRetryTimer = null;
      if (this.combatIntents.length) this.flushCombatOps(false);
    }, delay);
  }

  flushCombatOps(chained) {
    if (!this.combatInitDone || this.combatKnownAbsent) return Promise.resolve(false);
    if (!this.combatAdopted) return Promise.resolve(false);
    if (this.combatInFlight) return Promise.resolve(false);
    if (!chained) this.combatFlushStreak = 0;
    let sent = this.combatIntents.slice(0);
    if (!sent.length) {
      this.combatFlushWriteId = null;
      this.setCombatStatus(COMBAT_SHARED);
      return Promise.resolve(true);
    }
    this.combatInFlight = true;
    this.setCombatStatus('Saving combat…');
    if (!this.combatFlushWriteId) {
      this.combatFlushWriteId = newWriteId();
      this.combatFlushOps = sent;
    } else if (this.combatFlushOps) {
      sent = this.combatFlushOps;
    } else {
      this.combatFlushOps = sent;
    }
    const newlyUnconfirmedCombat = sent.filter((op) => this.combatUnconfirmed.indexOf(op) === -1);
    sent.forEach((op) => { if (this.combatUnconfirmed.indexOf(op) === -1) this.combatUnconfirmed.push(op); });
    return postJson('/api/combat', { baseRev: this.combatServerRev, ops: stripIntentMeta(sent), writeId: this.combatFlushWriteId }).then((res) => {
      this.combatInFlight = false;
      const j = res.j;
      const ringHit = res.status === 409 && j && j.error === 'conflict'
        && this.combatFlushWriteId && Array.isArray(j.writeIds) && j.writeIds.indexOf(this.combatFlushWriteId) !== -1;
      if ((j && j.ok) || ringHit) {
        this.combatCloudConfigured = true;
        this.combatConflict = false;
        this.combatConflictAttempts = 0;
        this.combatRetryDelay = 2000;
        this.combatIntents = drainSentIntents(this.combatIntents, sent);
        this.combatUnconfirmed = this.combatUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        this.adoptCombatDoc(j, j.rejected, { flushed: true });
        this.combatFlushWriteId = null;
        this.combatFlushOps = null;
        this.noteSaved();
        if (this.combatIntents.length) {
          if (this.combatFlushStreak < 2) {
            this.combatFlushStreak++;
            return this.flushCombatOps(true);
          }
          this.scheduleCombatRetry();
        }
        if (!this.combatIntents.length) this.setCombatStatus(COMBAT_SHARED);
        this.startSyncPoller();
        return true;
      }
      if (res.status === 409 && j && (j.error === 'conflict' || j.error === 'stale_client')) {
        this.combatUnconfirmed = this.combatUnconfirmed.filter((op) => newlyUnconfirmedCombat.indexOf(op) === -1);
        this.adoptCombatDoc(j);
        this.combatUnconfirmed = this.combatUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        this.combatConflictAttempts++;
        if (this.combatConflictAttempts <= 3) return this.flushCombatOps(true);
        this.combatConflict = true;
        this.setCombatStatus(COMBAT_CONFLICT);
        try { this.showToast('Combat sync conflict', '—', 'Your last combat change could not be merged. Reload to see the latest turn order.', ''); } catch (e) { /* ignore */ }
        return false;
      }
      if (res.status === 400) {
        this.combatUnconfirmed = this.combatUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        const badCombatIdx = (j && typeof j.failedOpIndex === 'number') ? j.failedOpIndex : -1;
        if (badCombatIdx >= 0 && badCombatIdx < sent.length) {
          const badCombatOp = sent[badCombatIdx];
          this.combatIntents = this.combatIntents.filter((op) => op !== badCombatOp);
          if (badCombatOp.op === 'addEntry' && badCombatOp.entry && badCombatOp.entry.id) {
            const refusedEntryId = badCombatOp.entry.id;
            let adoptedHasEntryId = false;
            if (this.combatAdopted && Array.isArray(this.combatAdopted.entries)) {
              this.combatAdopted.entries.forEach((e) => { if (e && e.id === refusedEntryId) adoptedHasEntryId = true; });
            }
            if (!adoptedHasEntryId && Array.isArray(this.combat.entries)) {
              this.combat.entries = this.combat.entries.filter((e) => e.id !== refusedEntryId);
              try { this.persistCombatLocal(); } catch (e) { /* ignore */ }
              this.notify();
            }
          }
          try { console.warn('[sync] dropped rejected combat op ' + (badCombatOp.op || '?') + ': ' + (j.detail || j.error || 'bad_op')); } catch (e) { /* ignore */ }
          try { this.showToast('Combat change dropped', '—', 'The cloud rejected one combat change' + (j.detail ? ' (' + j.detail + ')' : '') + ' — it was dropped so the rest could save.', ''); } catch (e) { /* ignore */ }
          this.combatConflictAttempts = 0;
          this.combatFlushWriteId = null;
          this.combatFlushOps = null;
          return this.flushCombatOps(true);
        }
        this.combatFlushWriteId = null;
        this.combatFlushOps = null;
        this.setCombatStatus('Combat sync error — the server rejected the change' + (j && j.error ? ' (' + j.error + ')' : ''));
        try { this.showToast('Combat sync error', '—', 'The cloud rejected the last combat change' + (j && j.detail ? ': ' + j.detail : '') + '. Nothing was saved.', ''); } catch (e) { /* ignore */ }
        return false;
      }
      if (j && j.error === 'blob_not_configured') {
        this.combatUnconfirmed = this.combatUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        this.combatFlushWriteId = null;
        this.combatFlushOps = null;
        this.combatKnownAbsent = true;
        this.combatCloudConfigured = false;
        this.setCombatStatus(COMBAT_LOCAL);
        this.stopSyncPoller();
      } else {
        this.scheduleCombatRetry();
        this.setCombatStatus(COMBAT_RETRYING);
      }
      return false;
    }).catch(() => {
      this.combatInFlight = false;
      this.scheduleCombatRetry();
      this.setCombatStatus(COMBAT_RETRYING);
      return false;
    });
  }

  combatInit() {
    if (this.combatInitInFlight) return;
    this.combatKnownAbsent = false;
    this.combatInitInFlight = true;
    this.noteDocFetch('combat');
    fetchJsonTimeout('/api/combat').then((j) => {
      this.combatInitInFlight = false;
      if (!j || j.error) {
        if (j && j.error === 'blob_not_configured') {
          this.combatInitDone = true;
          this.combatKnownAbsent = true;
          this.combatCloudConfigured = false;
          this.setCombatStatus(COMBAT_LOCAL);
        } else {
          this.setCombatStatus(COMBAT_FAILED);
        }
        return;
      }
      this.combatInitDone = true;
      this.combatCloudConfigured = !!j.blobConfigured;
      if (!j.updatedAt && !j.active && !(j.entries || []).length) {
        if (!this.combatAdopted) {
          this.combatAdopted = { active: false, started: false, round: 1, current: 0, entries: [], fightMode: !!this.fightMode, deletedEntries: [] };
          this.combatServerRev = +j.serverRev || 0;
          this.combatWriteId = j.writeId || null;
        }
        if ((this.combat.active || (this.combat.entries || []).length) && this.combatIntents.length) this.flushCombatOps(false);
        else { this.setCombatStatus(COMBAT_SHARED); this.startSyncPoller(); }
        return;
      }
      this.adoptCombatDoc(j);
      if (this.combatIntents.length) this.flushCombatOps(false);
      else this.setCombatStatus(COMBAT_SHARED);
      this.startSyncPoller();
    }).catch(() => {
      this.combatInitInFlight = false;
      this.setCombatStatus(COMBAT_FAILED);
    });
  }

  combatFetchIfMoved(revs) {
    if (!this.combatInitDone || this.combatKnownAbsent) return Promise.resolve(false);
    if (this.combatInFlight) return Promise.resolve(false);
    if (revs) {
      const r = revs.combat;
      if (r && r.rev === this.combatServerRev && (r.writeId || null) === (this.combatWriteId || null)) return Promise.resolve(false);
    }
    this.noteDocFetch('combat');
    return fetchTimeout('/api/combat').then((r) => r.json()).then((j) => {
      if (!j || j.error) {
        if (j && j.error === 'blob_not_configured') {
          this.combatKnownAbsent = true;
          this.combatCloudConfigured = false;
          this.setCombatStatus(COMBAT_LOCAL);
          this.stopSyncPoller();
        } else {
          this.setCombatStatus(COMBAT_FAILED);
        }
        return false;
      }
      this.combatCloudConfigured = !!j.blobConfigured;
      if (!j.updatedAt && !j.active && !(j.entries || []).length) {
        if (!this.combatAdopted) {
          this.combatAdopted = { active: false, started: false, round: 1, current: 0, entries: [], fightMode: !!this.fightMode, deletedEntries: [] };
          this.combatServerRev = +j.serverRev || 0;
          this.combatWriteId = j.writeId || null;
        }
        if ((this.combat.active || (this.combat.entries || []).length) && this.combatIntents.length) this.flushCombatOps(false);
        else this.setCombatStatus(COMBAT_SHARED);
        return true;
      }
      this.adoptCombatDoc(j);
      if (this.combatIntents.length) this.flushCombatOps(false);
      return true;
    }).catch(() => {
      this.setCombatStatus(COMBAT_FAILED);
      return false;
    });
  }

  combatFlushBeacon() {
    if (!this.combatInitDone || this.combatKnownAbsent || !this.combatIntents.length || !this.combatAdopted) return false;
    const sent = (this.combatFlushWriteId && this.combatFlushOps) ? this.combatFlushOps : this.combatIntents.slice(0);
    if (!sent.length) return false;
    if (!this.combatFlushWriteId) {
      this.combatFlushWriteId = newWriteId();
      this.combatFlushOps = sent;
    } else if (!this.combatFlushOps) {
      this.combatFlushOps = sent;
    }
    return sendBeaconJson('/api/combat', { baseRev: this.combatServerRev, ops: stripIntentMeta(sent), writeId: this.combatFlushWriteId });
  }

  // ---- Map store ----
  mapDocFrom(j) {
    const clean = ensureMapShape(j);
    clean.serverRev = Math.max(0, +j.serverRev || 0);
    clean.writeId = j.writeId || null;
    clean.rev = clean.serverRev;
    clean.updatedAt = j.updatedAt || null;
    return clean;
  }

  seedMapTokenIntents(serverDoc) {
    const serverIds = {};
    (serverDoc.tokens || []).forEach((st) => { serverIds[st.id] = true; });
    const tomb = serverDoc.deletedTokens || [];
    (this.map.tokens || []).forEach((t) => {
      if (serverIds[t.id]) return;
      if (t.kind === 'character' && t.charId && tomb.indexOf(t.charId) !== -1) return;
      let queued = false;
      this.mapIntents.forEach((op) => { if (op.op === 'addToken' && op.token && op.token.id === t.id) queued = true; });
      if (!queued) this.recordMapIntent({ op: 'addToken', token: mapTokenKey(t) });
    });
  }

  mapNoteNoStore() {
    this.mapNoStoreStrikes++;
    if (this.mapNoStoreStrikes < MAP_NO_STORE_STRIKES) return false;
    this.mapKnownAbsent = true;
    this.mapCloudConfigured = false;
    this.setMapStatus(MAP_LOCAL);
    return true;
  }

  mapClearNoStoreStrikes() { this.mapNoStoreStrikes = 0; }

  mapNoteFlushFailure() {
    this.mapFlushFailures++;
    this.scheduleMapRetry();
    this.setMapStatus(this.mapFlushFailures < 2 ? 'Saving map…' : MAP_RETRYING);
  }

  mapClearFlushFailures() { this.mapFlushFailures = 0; }

  // Re-derive this browser's map identity from the adopted server
  // state: if the character I play is now owned by another browser,
  // flag the lost claim (toast once per loss; MapView shows the
  // Re-claim banner). If the claim comes back, clear the flag.
  mapCheckIdentity() {
    const ident = this.mapIdentity();
    if (!ident || !ident.charId) { this.ui.mapClaimLost = null; return; }
    const t = tokenByCharId(this.map, ident.charId);
    if (!t) { this.ui.mapClaimLost = null; return; }
    const mine = this.mapVisitorId();
    if (t.ownerVisitorId && mine && t.ownerVisitorId !== mine) {
      if (!this.ui.mapClaimLost || this.ui.mapClaimLost.charId !== ident.charId || this.ui.mapClaimLost.owner !== t.ownerVisitorId) {
        this.ui.mapClaimLost = { charId: ident.charId, name: ident.name || t.name, owner: t.ownerVisitorId };
        try { this.showToast(ident.name || t.name, '—', 'is now played on another browser — Re-claim it from the character picker', ''); } catch (e) { /* ignore */ }
      }
      return;
    }
    this.ui.mapClaimLost = null;
  }

  // This browser's chosen map identity (character), from localStorage.
  mapIdentity() {
    try {
      const raw = lsGetJSON(STORAGE_KEYS.mapIdentity);
      if (raw && typeof raw === 'object') return raw;
    } catch (e) { /* ignore */ }
    return null;
  }

  setMapIdentity(ident) {
    lsSetJSON(STORAGE_KEYS.mapIdentity, ident);
    this.notify();
  }

  mapVisitorId() {
    return this.visitorId();
  }

  isMapDm() {
    try {
      const v = lsGetJSON(STORAGE_KEYS.mapDm);
      if (typeof v === 'boolean') return v;
    } catch (e) { /* ignore */ }
    return false;
  }

  setMapDmLocal(v) {
    lsSetJSON(STORAGE_KEYS.mapDm, !!v);
    this.notify();
  }

  adoptMapDoc(j, rejected, opts) {
    this.mapClearNoStoreStrikes();
    const serverDoc = this.mapDocFrom(j);
    const firstAdopt = !this.mapAdopted;
    if (rejected && rejected.length) {
      rejected.forEach((r) => {
        const tid = r.id;
        if (!tid) return;
        let st = null;
        (serverDoc.tokens || []).forEach((x) => { if (x.id === tid) st = x; });
        if (st) {
          const lt = tokenById(this.map, tid);
          if (lt) lt.ownerVisitorId = st.ownerVisitorId;
          if (r.op === 'claimToken') {
            try { this.showToast('Already claimed', '—', 'Another browser holds that character — your claim did not stick.', ''); } catch (e) { /* ignore */ }
          }
        } else {
          this.map.tokens = (this.map.tokens || []).filter((t) => t.id !== tid);
        }
      });
    }
    if (!this.mapAdopted && !this.mapDirty) {
      this.map = serverDoc;
    } else {
      const baseline = this.mapAdopted || this.mapLoadBaseline || emptyMapState();
      const pendingMapIntents = this.mapIntents.slice(0);
      this.map = mergeMap(baseline, serverDoc, this.map, pendingMapIntents);
      if (firstAdopt) this.seedMapTokenIntents(serverDoc);
    }
    this.map.rev = serverDoc.serverRev;
    this.map.serverRev = serverDoc.serverRev;
    this.map.writeId = serverDoc.writeId;
    this.mapAdopted = syncClone(serverDoc);
    this.mapServerRev = serverDoc.serverRev;
    this.mapWriteId = serverDoc.writeId;
    const pruned = pruneMapIntents(this.mapIntents, this.mapUnconfirmed, this.mapAdopted);
    this.mapIntents = pruned.queue;
    this.mapUnconfirmed = pruned.unconfirmed;
    const prunedMap = pruned.dropped;
    if (prunedMap.length) {
      const adoptedMapTokens = syncById(this.mapAdopted.tokens);
      const remainingMap = this.mapIntents;
      this.map.tokens = (this.map.tokens || []).map((lt) => {
        let wasAdd = false;
        prunedMap.forEach((op) => { if (op.op === 'addToken' && op.token && op.token.id === lt.id) wasAdd = true; });
        if (!wasAdd) return lt;
        const st = adoptedMapTokens[lt.id];
        if (!st) return lt;
        const clone = syncClone(st);
        remainingMap.forEach((op) => {
          if (!op || typeof op !== 'object') return;
          if (op.op === 'updateToken' && op.tokenId === lt.id && op.fields) {
            Object.keys(op.fields).forEach((f) => { clone[f] = syncClone(op.fields[f]); });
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
    this.mapDirty = this.mapIntents.length > 0;
    if (opts && opts.flushed && this.mapIntents.length === 0) {
      try {
        const mapDivergence = diffMap(this.mapAdopted, this.map);
        if (mapDivergence && mapDivergence.ops && mapDivergence.ops.length) {
          try { console.warn('[sync] divergence after flush: local map differs from the adopted doc with an empty intent queue — a local change has no recorded intent: ' + JSON.stringify(mapDivergence.ops.map((o) => o.op))); } catch (e) { /* ignore */ }
        }
      } catch (e) { /* ignore */ }
    }
    if (!this.mapDirty) { this.mapFlushWriteId = null; this.mapFlushOps = null; }
    this.persistMapLocal();
    this.setMapStatus(MAP_SHARED);
    this.startSyncPoller();
    this.mapCheckIdentity();
    this.notify();
  }

  scheduleMapRetry() {
    if (this.mapRetryTimer) return;
    const delay = this.mapRetryDelay;
    this.mapRetryDelay = Math.min(15000, this.mapRetryDelay * 2 + 1000);
    this.mapRetryTimer = setTimeout(() => {
      this.mapRetryTimer = null;
      if (this.mapDirty) this.flushMapOps(false);
    }, delay);
  }

  flushMapOps(chained) {
    if (this.mapKnownAbsent) return Promise.resolve(false);
    if (!this.mapInitDone) return Promise.resolve(false);
    if (!this.mapAdopted) return Promise.resolve(false);
    if (this.mapSaving) return Promise.resolve(false);
    if (!chained) this.mapFlushStreak = 0;
    let sent = this.mapIntents.slice(0);
    if (!sent.length) {
      this.mapDirty = false;
      this.mapFlushWriteId = null;
      this.mapClearFlushFailures();
      this.setMapStatus(MAP_SHARED);
      return Promise.resolve(true);
    }
    this.mapDirty = true;
    this.mapSaving = true;
    this.setMapStatus('Saving map…');
    if (!this.mapFlushWriteId) {
      this.mapFlushWriteId = newWriteId();
      this.mapFlushOps = sent;
    } else if (this.mapFlushOps) {
      sent = this.mapFlushOps;
    } else {
      this.mapFlushOps = sent;
    }
    const newlyUnconfirmedMap = sent.filter((op) => this.mapUnconfirmed.indexOf(op) === -1);
    sent.forEach((op) => { if (this.mapUnconfirmed.indexOf(op) === -1) this.mapUnconfirmed.push(op); });
    return postJson('/api/map', { baseRev: this.mapServerRev, ops: stripIntentMeta(sent), writeId: this.mapFlushWriteId }).then((res) => {
      this.mapSaving = false;
      const j = res.j;
      const ringHit = res.status === 409 && j && j.error === 'conflict'
        && this.mapFlushWriteId && Array.isArray(j.writeIds) && j.writeIds.indexOf(this.mapFlushWriteId) !== -1;
      if ((j && j.ok) || ringHit) {
        this.mapCloudConfigured = true;
        this.mapConflict = false;
        this.mapConflictAttempts = 0;
        this.mapRetryDelay = 2000;
        this.mapForceClaims = {};
        this.mapIntents = drainSentIntents(this.mapIntents, sent);
        this.mapUnconfirmed = this.mapUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        this.adoptMapDoc(j, j.rejected, { flushed: true });
        this.mapFlushWriteId = null;
        this.mapFlushOps = null;
        this.mapClearFlushFailures();
        this.noteSaved();
        if (this.mapDirty) {
          if (this.mapFlushStreak < 2) {
            this.mapFlushStreak++;
            return this.flushMapOps(true);
          }
          this.scheduleMapRetry();
        }
        if (!this.mapDirty) this.setMapStatus(MAP_SHARED);
        this.startSyncPoller();
        return true;
      }
      if (res.status === 409 && j && (j.error === 'conflict' || j.error === 'stale_client')) {
        this.mapUnconfirmed = this.mapUnconfirmed.filter((op) => newlyUnconfirmedMap.indexOf(op) === -1);
        this.adoptMapDoc(j);
        this.mapUnconfirmed = this.mapUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        this.mapConflictAttempts++;
        if (this.mapConflictAttempts <= 3) return this.flushMapOps(true);
        this.mapConflict = true;
        this.mapClearFlushFailures();
        this.setMapStatus(MAP_CONFLICT);
        try { this.showToast('Map sync conflict', '—', 'Your last map change could not be merged. Reload to see the latest map.', ''); } catch (e) { /* ignore */ }
        return false;
      }
      if (res.status === 400) {
        this.mapUnconfirmed = this.mapUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        this.mapClearFlushFailures();
        const badMapIdx = (j && typeof j.failedOpIndex === 'number') ? j.failedOpIndex : -1;
        if (badMapIdx >= 0 && badMapIdx < sent.length) {
          const badMapOp = sent[badMapIdx];
          this.mapIntents = this.mapIntents.filter((op) => op !== badMapOp);
          try { console.warn('[sync] dropped rejected map op ' + (badMapOp.op || '?') + ': ' + (j.detail || j.error || 'bad_op')); } catch (e) { /* ignore */ }
          try { this.showToast('Map change dropped', '—', 'The cloud rejected one map change' + (j.detail ? ' (' + j.detail + ')' : '') + ' — it was dropped so the rest could save.', ''); } catch (e) { /* ignore */ }
          this.mapConflictAttempts = 0;
          this.mapFlushWriteId = null;
          this.mapFlushOps = null;
          return this.flushMapOps(true);
        }
        this.mapFlushWriteId = null;
        this.mapFlushOps = null;
        this.setMapStatus('Map sync error — the server rejected the change' + (j && j.error ? ' (' + j.error + ')' : ''));
        try { this.showToast('Map sync error', '—', 'The cloud rejected the last map change' + (j && j.detail ? ': ' + j.detail : '') + '. Nothing was saved.', ''); } catch (e) { /* ignore */ }
        return false;
      }
      if (j && j.error === 'blob_not_configured') {
        this.mapUnconfirmed = this.mapUnconfirmed.filter((op) => sent.indexOf(op) === -1);
        this.mapFlushWriteId = null;
        this.mapFlushOps = null;
        if (!this.mapNoteNoStore()) this.mapNoteFlushFailure();
      } else {
        this.mapClearNoStoreStrikes();
        this.mapNoteFlushFailure();
      }
      return false;
    }).catch(() => {
      this.mapSaving = false;
      this.mapClearNoStoreStrikes();
      this.mapNoteFlushFailure();
      return false;
    });
  }

  mapFetchIfMoved(revs) {
    if (revs) this.mapClearNoStoreStrikes();
    if (!this.mapInitDone || this.mapKnownAbsent) return Promise.resolve(false);
    if (this.mapSaving) return Promise.resolve(false);
    if (revs) {
      const r = revs.map;
      if (r && r.rev === this.mapServerRev && (r.writeId || null) === (this.mapWriteId || null)) return Promise.resolve(false);
    }
    this.noteDocFetch('map');
    return fetchTimeout('/api/map').then((r) => r.json()).then((j) => {
      if (!j || j.error) {
        if (j && j.error === 'blob_not_configured') {
          if (!this.mapNoteNoStore()) this.setMapStatus(MAP_FAILED);
        } else {
          this.mapClearNoStoreStrikes();
          this.setMapStatus(MAP_FAILED);
        }
        return false;
      }
      this.mapClearNoStoreStrikes();
      this.mapCloudConfigured = !!j.blobConfigured;
      if (!j.updatedAt && !(j.tokens || []).length && !j.name && !(j.map && j.map.image)) {
        if (!this.mapAdopted) {
          this.mapAdopted = this.mapDocFrom(j);
          this.mapServerRev = this.mapAdopted.serverRev;
          this.mapWriteId = this.mapAdopted.writeId;
        }
        const sessionMutatedMap = this.mapDirty;
        if (sessionMutatedMap) this.seedMapTokenIntents(this.mapAdopted);
        if (((this.map.tokens || []).length || this.map.name || (this.map.map && this.map.map.image)) && this.mapDirty) this.flushMapOps(false);
        else this.setMapStatus(MAP_SHARED);
        return true;
      }
      // In React the drag state lives in a component ref, not the DOM:
      // a remote adopt mid-drag cannot detach the dragged token, so
      // there is no mapPendingRemote stash — the adopt lands and the
      // MapView keeps rendering the dragged token from its drag ref
      // until release records the final position.
      this.adoptMapDoc(j);
      if (this.mapDirty) this.flushMapOps(false);
      return true;
    }).catch(() => {
      this.mapClearNoStoreStrikes();
      this.setMapStatus(MAP_FAILED);
      return false;
    });
  }

  mapPollNow() {
    if (!this.mapInitDone) return Promise.resolve(false);
    if (this.mapKnownAbsent) return Promise.resolve(false);
    this.noteVersionsPoll();
    return fetchTimeout('/api/versions').then((r) => r.json()).then((v) => {
      if (v && !v.error) return this.mapFetchIfMoved(v);
      return this.mapFetchIfMoved(null);
    }).catch(() => this.mapFetchIfMoved(null));
  }

  mapInit() {
    if (this.mapInitInFlight) return;
    this.mapKnownAbsent = false;
    this.mapInitInFlight = true;
    this.noteDocFetch('map');
    fetchJsonTimeout('/api/map').then((j) => {
      this.mapInitInFlight = false;
      if (!j || j.error) {
        if (j && j.error === 'blob_not_configured') {
          if (this.mapNoteNoStore()) {
            this.mapInitDone = true;
            this.mapCloudConfigured = false;
            this.mapSyncTokensIfOpen();
          } else {
            this.setMapStatus(MAP_FAILED);
          }
        } else {
          this.mapClearNoStoreStrikes();
          this.setMapStatus(MAP_FAILED);
        }
        return;
      }
      this.mapClearNoStoreStrikes();
      this.mapInitDone = true;
      this.mapCloudConfigured = !!j.blobConfigured;
      if (!j.updatedAt && !(j.tokens || []).length && !j.name && !(j.map && j.map.image)) {
        if (!this.mapAdopted) {
          this.mapAdopted = this.mapDocFrom(j);
          this.mapServerRev = this.mapAdopted.serverRev;
          this.mapWriteId = this.mapAdopted.writeId;
        }
        const sessionMutatedMapInit = this.mapDirty;
        if (sessionMutatedMapInit) this.seedMapTokenIntents(this.mapAdopted);
        if (((this.map.tokens || []).length || this.map.name || (this.map.map && this.map.map.image)) && this.mapDirty) this.flushMapOps(false);
        else { this.setMapStatus(MAP_SHARED); this.startSyncPoller(); }
        this.mapSyncTokensIfOpen();
        return;
      }
      this.adoptMapDoc(j);
      this.mapSyncTokensIfOpen();
      if (this.mapDirty) this.flushMapOps(false);
      else this.setMapStatus(MAP_SHARED);
      this.startSyncPoller();
    }).catch(() => {
      this.mapInitInFlight = false;
      this.mapClearNoStoreStrikes();
      this.setMapStatus(MAP_FAILED);
    });
  }

  mapFlushBeacon() {
    if (!this.mapInitDone || this.mapKnownAbsent || !this.mapDirty || !this.mapAdopted) return false;
    const sent = (this.mapFlushWriteId && this.mapFlushOps) ? this.mapFlushOps : this.mapIntents.slice(0);
    if (!sent.length) return false;
    if (!this.mapFlushWriteId) {
      this.mapFlushWriteId = newWriteId();
      this.mapFlushOps = sent;
    } else if (!this.mapFlushOps) {
      this.mapFlushOps = sent;
    }
    return sendBeaconJson('/api/map', { baseRev: this.mapServerRev, ops: stripIntentMeta(sent), writeId: this.mapFlushWriteId });
  }

  // After a successful init, if the map view is already open, create
  // the missing tokens now. Gated on mapInitDone (vanilla openMap
  // parity): a stale localStorage map must never create tokens
  // before the first server read.
  mapSyncTokensIfOpen() {
    try {
      if (!this.mapInitDone) return;
      if (this.ui.mapOpen && this.party.characters) {
        if (syncTokensWithParty(this.map, this.party.characters, (op) => this.recordMapIntent(op))) {
          this.mapMutate();
        }
      }
    } catch (e) { /* ignore */ }
  }

  setMapOpen(open) {
    this.ui.mapOpen = !!open;
    if (open) this.mapSyncTokensIfOpen();
    this.notify();
  }

  // ---- Rolls store (shared dice log) ----
  rollsDoc() {
    return this.rollsAdopted || { hidden: false, entries: [] };
  }

  rollsIsHidden() { return !!(this.rollsAdopted && this.rollsAdopted.hidden); }

  adoptRollsDoc(j) {
    this.rollsAdopted = {
      hidden: !!j.hidden,
      entries: Array.isArray(j.entries) ? j.entries : [],
    };
    this.rollsServerRev = Math.max(0, +j.serverRev || 0);
    this.rollsWriteId = j.writeId || null;
    this.rollsStatus = '';
    this.notify();
  }

  scheduleRollsRetry() {
    if (this.rollsRetryTimer) return;
    const delay = this.rollsRetryDelay;
    this.rollsRetryDelay = Math.min(15000, this.rollsRetryDelay * 2 + 1000);
    this.rollsRetryTimer = setTimeout(() => {
      this.rollsRetryTimer = null;
      this.flushRollsQueue(0);
    }, delay);
  }

  flushRollsQueue(attempts) {
    if (!this.rollsInitDone || this.rollsKnownAbsent || this.rollsInFlight) return Promise.resolve(false);
    if (!this.rollsPendingAppends.length) { this.rollsFlushWriteId = null; return Promise.resolve(true); }
    const batch = this.rollsPendingAppends.slice();
    this.rollsInFlight = true;
    this.rollsStatus = 'Saving…';
    this.notify();
    if (!this.rollsFlushWriteId) this.rollsFlushWriteId = newWriteId();
    return postJson('/api/rolls', {
      baseRev: this.rollsServerRev,
      writeId: this.rollsFlushWriteId,
      ops: batch.map((e) => ({ op: 'append', entry: e })),
    }).then((res) => {
      this.rollsInFlight = false;
      const j = res.j;
      const ringHit = res.status === 409 && j && j.error === 'conflict'
        && this.rollsFlushWriteId && Array.isArray(j.writeIds) && j.writeIds.indexOf(this.rollsFlushWriteId) !== -1;
      if ((j && j.ok) || ringHit) {
        this.adoptRollsDoc(j);
        const held = {};
        (j.entries || []).forEach((x) => { if (x.uid) held[x.uid] = true; });
        this.rollsPendingAppends = this.rollsPendingAppends.filter((e) => !held[e.uid]);
        this.rollsFlushWriteId = null;
        this.rollsRetryDelay = 2000;
        this.noteSaved();
        if (this.rollsPendingAppends.length) this.scheduleRollsRetry();
        return true;
      }
      if (res.status === 409 && j && (j.error === 'conflict' || j.error === 'stale_client')) {
        this.adoptRollsDoc(j);
        if ((attempts || 0) < 2) return this.flushRollsQueue((attempts || 0) + 1);
        this.scheduleRollsRetry();
        return false;
      }
      if (res.status === 400) {
        const badRollsIdx = (j && typeof j.failedOpIndex === 'number') ? j.failedOpIndex : -1;
        if (badRollsIdx >= 0 && badRollsIdx < batch.length) {
          const badRoll = batch[badRollsIdx];
          this.rollsPendingAppends = this.rollsPendingAppends.filter((e) => e !== badRoll);
          try { console.warn('[sync] dropped rejected shared-roll entry: ' + (j.detail || j.error || 'bad_op')); } catch (e) { /* ignore */ }
          return this.flushRollsQueue(0);
        }
        this.rollsStatus = 'Not saved — retrying';
        this.scheduleRollsRetry();
        this.notify();
        return false;
      }
      if (j && j.error === 'blob_not_configured') {
        this.rollsKnownAbsent = true;
        this.rollsPendingAppends = [];
        this.rollsStatus = '';
        this.notify();
        return false;
      }
      this.rollsStatus = 'Not saved — retrying';
      this.scheduleRollsRetry();
      this.notify();
      return false;
    }).catch(() => {
      this.rollsInFlight = false;
      this.rollsStatus = 'Not saved — retrying';
      this.scheduleRollsRetry();
      this.notify();
      return false;
    });
  }

  rollsNewUid() {
    this.rollsUidCounter++;
    return 'r-' + (this.visitorId() || 'anon') + '-' + Date.now().toString(36) + '-' + this.rollsUidCounter;
  }

  appendSharedRoll(entry) {
    if (!entry) return;
    const e = {
      uid: this.rollsNewUid(),
      visitorId: this.visitorId(),
      charName: String(entry.charName || ''),
      label: String(entry.label || ''),
      total: entry.total,
      detail: String(entry.detail || ''),
      kind: entry.kind || '',
      at: new Date().toISOString(),
    };
    if (this.rollsKnownAbsent) return;
    this.rollsPendingAppends.push(e);
    if (this.rollsInitDone) this.flushRollsQueue(0);
  }

  setRollsHidden(hidden, attempts, writeId) {
    if (!this.rollsInitDone || this.rollsKnownAbsent) return Promise.resolve(false);
    if (!writeId) writeId = newWriteId();
    return postJson('/api/rolls', {
      baseRev: this.rollsServerRev,
      writeId,
      ops: [{ op: 'setHidden', hidden: !!hidden }],
    }).then((res) => {
      const j = res.j;
      const ringHit = res.status === 409 && j && j.error === 'conflict'
        && Array.isArray(j.writeIds) && j.writeIds.indexOf(writeId) !== -1;
      if ((j && j.ok) || ringHit) { this.adoptRollsDoc(j); this.noteSaved(); return true; }
      if (res.status === 409 && j && (j.error === 'conflict' || j.error === 'stale_client')) {
        this.adoptRollsDoc(j);
        if ((attempts || 0) < 2) return this.setRollsHidden(hidden, (attempts || 0) + 1, writeId);
        return false;
      }
      if (j && j.error === 'blob_not_configured') { this.rollsKnownAbsent = true; return false; }
      return false;
    }).catch(() => false);
  }

  rollsFetchIfMoved(revs) {
    if (!this.rollsInitDone || this.rollsKnownAbsent) return Promise.resolve(false);
    if (revs) {
      const r = revs.rolls;
      if (r && r.rev === this.rollsServerRev && (r.writeId || null) === (this.rollsWriteId || null)) return Promise.resolve(false);
    }
    this.noteDocFetch('rolls');
    return fetchTimeout('/api/rolls').then((r) => r.json()).then((j) => {
      if (!j || j.error) {
        if (j && j.error === 'blob_not_configured') { this.rollsKnownAbsent = true; this.notify(); }
        return false;
      }
      this.adoptRollsDoc(j);
      if (this.rollsPendingAppends.length) this.flushRollsQueue(0);
      return true;
    }).catch(() => false);
  }

  rollsInit() {
    if (this.rollsInitInFlight) return;
    this.rollsInitInFlight = true;
    this.rollsKnownAbsent = false;
    this.noteDocFetch('rolls');
    fetchJsonTimeout('/api/rolls').then((j) => {
      this.rollsInitInFlight = false;
      if (!j || j.error) {
        if (j && j.error === 'blob_not_configured') {
          this.rollsInitDone = true;
          this.rollsKnownAbsent = true;
          this.notify();
        }
        return;
      }
      this.rollsInitDone = true;
      this.adoptRollsDoc(j);
      if (this.rollsPendingAppends.length) this.flushRollsQueue(0);
    }).catch(() => {
      this.rollsInitInFlight = false;
    });
  }

  rollsFlushBeacon() {
    if (!this.rollsInitDone || this.rollsKnownAbsent || !this.rollsPendingAppends.length || !this.rollsAdopted) return false;
    try {
      if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
        if (!this.rollsFlushWriteId) this.rollsFlushWriteId = newWriteId();
        const blob = new Blob([JSON.stringify({
          baseRev: this.rollsServerRev,
          writeId: this.rollsFlushWriteId,
          ops: this.rollsPendingAppends.map((e) => ({ op: 'append', entry: e })),
        })], { type: 'application/json' });
        return navigator.sendBeacon('/api/rolls', blob);
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  // ---- Dice log (personal) + shared roll funnel ----
  logRoll(c, label, total, detail, kind) {
    // Every entry gets a stable uid (never Math.random, so a uid never
    // eats the next roll's seeded die).
    const entryUid = 'l-' + Date.now().toString(36) + '-' + (++this._logRollCounter);
    const entry = {
      uid: entryUid,
      t: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      label, total, detail, kind: kind || '',
    };
    c.diceLog.unshift(entry);
    this.recordPartyIntent({ op: 'appendRoll', id: c.id, entry });
    this.sessionRollIds['uid:' + entryUid] = true;
    if (c.diceLog.length > 60) c.diceLog.length = 60;
    this.showToast(label, total, detail, kind);
    try { this.appendSharedRoll({ charName: c.name, label, total, detail, kind }); } catch (e) { /* ignore */ }
    this.saveParty();
  }

  // ---- Tick / poller ----
  syncPollInterval() {
    const inFight = this.combat.active || this.fightMode;
    const mapOpen = this.ui.mapOpen;
    return (inFight || mapOpen) ? 4000 : 15000;
  }

  scheduleSyncTick() {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (this.syncStores.length && this.syncStores.every((s) => s.knownAbsent())) return;
    const want = this.syncPollInterval();
    if (this.syncPollTimer) {
      if (this.syncPollDelay === want) return;
      clearTimeout(this.syncPollTimer);
      this.syncPollTimer = null;
    }
    this.syncPollDelay = want;
    this.syncPollTimer = setTimeout(() => {
      this.syncPollTimer = null;
      this.syncTickNow().then(() => { this.scheduleSyncTick(); });
    }, want);
  }

  startSyncPoller() {
    if (this.syncStores.length && this.syncStores.every((s) => s.knownAbsent())) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    this.scheduleSyncTick();
  }

  stopSyncPoller() {
    if (this.syncPollTimer) { clearTimeout(this.syncPollTimer); this.syncPollTimer = null; this.syncPollDelay = 0; }
  }

  syncTickNow() {
    if (this.syncTickInFlight) return this.syncTickInFlight;
    this.syncTickInFlight = this.syncTickNowRun().then(
      (v) => { this.syncTickInFlight = null; return v; },
      (e) => { this.syncTickInFlight = null; throw e; },
    );
    return this.syncTickInFlight;
  }

  syncTickNowRun() {
    const pending = this.syncStores.filter((s) => !s.initDone() && !s.knownAbsent());
    pending.forEach((s) => { try { s.init(); } catch (e) { /* ignore */ } });
    if (this.syncStores.length && this.syncStores.every((s) => s.knownAbsent())) {
      this.stopSyncPoller();
      return Promise.resolve(false);
    }
    const fetchAllStores = (revs) => Promise.all(this.syncStores.map((s) => {
      if (s.knownAbsent()) return false;
      try {
        const p = s.fetchIfMoved(revs);
        return (p && typeof p.catch === 'function') ? p.catch(() => false) : p;
      } catch (e) { return false; }
    }));
    const fetchAllStoresTimed = (revs) => {
      let timerId = null;
      const timeout = new Promise((resolve) => {
        timerId = setTimeout(() => { resolve(false); }, this._storeRoundTimeoutMs);
      });
      return Promise.race([fetchAllStores(revs), timeout]).then((v) => {
        if (timerId) clearTimeout(timerId);
        return v;
      });
    };
    this.noteVersionsPoll();
    return fetchTimeout('/api/versions').then((r) => r.json()).then((v) => {
      if (!v || v.error) {
        if (v && v.error === 'blob_not_configured') {
          if (!pending.length) {
            this.syncStores.forEach((s) => { if (s.markAbsent) s.markAbsent(); });
            this.stopSyncPoller();
          }
          return false;
        }
        return fetchAllStoresTimed(null).then(() => false);
      }
      return fetchAllStoresTimed(v).then(() => true);
    }).catch(() => fetchAllStoresTimed(null).then(() => false));
  }

  flushAllBeacon() {
    this.syncStores.forEach((s) => { try { if (s.flushBeacon) s.flushBeacon(); } catch (e) { /* ignore */ } });
  }

  registerSyncStores() {
    this.syncStores = [
      {
        name: 'party', initDone: () => this.partyInitDone, init: () => this.partyInit(),
        knownAbsent: () => this.partyKnownAbsent,
        markAbsent: () => { this.partyKnownAbsent = true; },
        getRev: () => this.partyServerRev, getWriteId: () => this.partyWriteId,
        fetchIfMoved: (revs) => this.partyFetchIfMoved(revs), flushBeacon: () => this.partyFlushBeacon(),
      },
      {
        name: 'combat', initDone: () => this.combatInitDone, init: () => this.combatInit(),
        knownAbsent: () => this.combatKnownAbsent,
        markAbsent: () => { this.combatKnownAbsent = true; },
        getRev: () => this.combatServerRev, getWriteId: () => this.combatWriteId,
        fetchIfMoved: (revs) => this.combatFetchIfMoved(revs), flushBeacon: () => this.combatFlushBeacon(),
      },
      {
        name: 'map', initDone: () => this.mapInitDone, init: () => this.mapInit(),
        knownAbsent: () => this.mapKnownAbsent,
        markAbsent: () => { this.mapNoteNoStore(); },
        getRev: () => this.mapServerRev, getWriteId: () => this.mapWriteId,
        fetchIfMoved: (revs) => this.mapFetchIfMoved(revs), flushBeacon: () => this.mapFlushBeacon(),
      },
      {
        name: 'rolls', initDone: () => this.rollsInitDone, init: () => this.rollsInit(),
        knownAbsent: () => this.rollsKnownAbsent,
        markAbsent: () => { this.rollsKnownAbsent = true; },
        getRev: () => this.rollsServerRev, getWriteId: () => this.rollsWriteId,
        fetchIfMoved: (revs) => this.rollsFetchIfMoved(revs), flushBeacon: () => this.rollsFlushBeacon(),
      },
    ];
  }

  // ---- Visits (anonymous unique-visitor logging) ----
  visitorId() {
    let id = lsGet(STORAGE_KEYS.visitor);
    if (id && VISITOR_ID_RE.test(id)) return id;
    let hex = '';
    try {
      if (typeof crypto !== 'undefined' && crypto.getRandomValues && typeof Uint8Array !== 'undefined') {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        for (let i = 0; i < bytes.length; i++) hex += ('0' + bytes[i].toString(16)).slice(-2);
      }
    } catch (e) { hex = ''; }
    id = hex ? ('v-' + hex) : ('v-' + uid() + Date.now().toString(36));
    lsSet(STORAGE_KEYS.visitor, id);
    return id;
  }

  todayStr() { try { return new Date().toISOString().slice(0, 10); } catch (e) { return ''; } }

  setVisitorCountText(t) {
    this.ui.visitorCount = t || '';
    this.notify();
  }

  refreshVisitorCount(force) {
    const now = Date.now();
    if (!force && now - this._lastCountFetch < 60000) return Promise.resolve(false);
    this._lastCountFetch = now;
    return fetchTimeout('/api/visits').then((r) => r.json()).then((j) => {
      if (!j || j.error || typeof j.count !== 'number') { this.setVisitorCountText(''); return false; }
      this.setVisitorCountText(j.count === 1 ? '1 person has opened this sheet' : j.count + ' people have opened this sheet');
      return true;
    }).catch(() => { this.setVisitorCountText(''); return false; });
  }

  recordVisit() {
    let id;
    try { id = this.visitorId(); } catch (e) { return Promise.resolve(false); }
    if (lsGet(STORAGE_KEYS.visitorSent) === this.todayStr()) { this.refreshVisitorCount(); return Promise.resolve(false); }
    return fetchTimeout('/api/visits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visitorId: id }),
    }).then((r) => r.json()).then((j) => {
      if (j && j.ok) { lsSet(STORAGE_KEYS.visitorSent, this.todayStr()); this.refreshVisitorCount(true); return true; }
      return false;
    }).catch(() => false);
  }

  // ---- Lifecycle ----
  init() {
    if (this._inited) return;
    this._inited = true;
    this._logRollCounter = 0;
    this._lastCountFetch = 0;
    this.registerSyncStores();
    if (typeof document !== 'undefined' && document.addEventListener) {
      this._boundVisibility = () => {
        if (!document.hidden) this.syncTickNow().then(() => { this.scheduleSyncTick(); });
        if (document.hidden) { this.stopSyncPoller(); this.flushAllBeacon(); }
      };
      document.addEventListener('visibilitychange', this._boundVisibility);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this._boundFocus = () => { this.syncTickNow().then(() => { this.scheduleSyncTick(); }); };
      window.addEventListener('focus', this._boundFocus);
      this._boundBeforeUnload = () => { this.flushAllBeacon(); };
      window.addEventListener('beforeunload', this._boundBeforeUnload);
    }
    this.recordVisit();
    this.refreshVisitorCount(true);
    this.combatInit();
    this.partyInit();
    this.rollsInit();
    this.mapInit();
    if (!this.party.ruleset) this.party.ruleset = '5e2014';
    this.setStatus('Loading party…');
    this.setExplainer();
  }

  destroy() {
    this.stopSyncPoller();
    [this.partySyncTimer, this.combatSyncTimer, this.mapSyncTimer, this.partyRetryTimer, this.combatRetryTimer, this.mapRetryTimer, this.rollsRetryTimer].forEach((t) => { if (t) clearTimeout(t); });
    if (typeof document !== 'undefined' && this._boundVisibility) document.removeEventListener('visibilitychange', this._boundVisibility);
    if (typeof window !== 'undefined' && this._boundFocus) window.removeEventListener('focus', this._boundFocus);
    if (typeof window !== 'undefined' && this._boundBeforeUnload) window.removeEventListener('beforeunload', this._boundBeforeUnload);
    this.listeners.clear();
  }
}
