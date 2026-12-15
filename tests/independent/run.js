// run.js — independent test runner for the D&D character sheet.
//
// Usage: node run.js [--target production|staging|local] [--local]
//   --target staging (default): fetch the live staging sheet.
//   --target production: fetch the live production sheet instead.
//   --target local, or --local, or SHEET_SOURCE=local: read the sheet
//     from the checked-out local tree, skipping the fetch entirely.
//     The runner asserts the code really came from the local tree and
//     exits 2 otherwise — this is the mode CI uses, so a run can never
//     silently test the wrong code. An explicit live target that cannot
//     be fetched fails hard (exit 2) instead of falling back to local.
//   --only <substring>: run only the cases whose id contains it
//     (e.g. --only sync-field, for iterating on one area; the report
//     then covers only those cases, and says so).
//   SHEET_URL env var: fetch from a custom URL instead of a named target
//   (e.g. a preview deployment). The URL must end with a slash.
//   (--local wins over SHEET_URL: if you mean the local tree, say so.)
//
// For every case in cases.js the runner:
//   1. Creates a FRESH sandboxed copy of the live sheet (fresh VM, fresh
//      localStorage) — cases cannot leak state into each other.
//   2. Builds the case fixture through the sheet's own character factory.
//   3. Performs the case action through the sheet's own UI (clicking the
//      same buttons a player clicks, setting the same inputs).
//   4. Reads the result from the sheet's own output: the dice log, the
//      toast, the character state, and the rendered sheet text.
//   5. Compares it with the hand-written expected values in cases.js.
//   6. Cross-checks the hand-written expected total against rules.js
//      (the independent engine). If engine and case disagree, the case
//      is a SUITE-ERROR — a bug in the test suite, never silently fixed
//      by changing the expected value to match the sheet.
//
// A case PASSES only if the UI shows the expected roll and result.
// Gaps (gap: true) are things the sheet does not support at all: they
// are recorded as GAP, not as failures. Sheet bugs are recorded as FAIL
// with expected vs actual, and are never hidden.
//
// Exit code: 0 if every non-gap case passes (and the suite is
// self-consistent), 1 otherwise, 2 if the sheet could not be loaded at
// all (including an explicit live target that cannot be fetched, or a
// --local run whose code did not come from the local tree). Writes
// REPORT.md and results.json.

'use strict';
const fs = require('fs');
const path = require('path');
const rules = require('./rules.js');
const { CASES } = require('./cases.js');
const harness = require('./harness.js');
const convergence = require('./convergence.js');

const OUT_DIR = __dirname;
const args = process.argv.slice(2);
let target = 'staging';
let onlyFilter = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--target' && args[i + 1]) target = args[i + 1];
  if (args[i].startsWith('--target=')) target = args[i].slice('--target='.length);
  if (args[i] === '--only' && args[i + 1]) onlyFilter = args[i + 1];
  if (args[i].startsWith('--only=')) onlyFilter = args[i].slice('--only='.length);
  if (args[i] === '--local') target = 'local';
}
// Explicit local mode wins over everything else: --local, --target
// local, or SHEET_SOURCE=local. Otherwise SHEET_URL points at a custom
// (live) deployment.
if (target !== 'local' && process.env.SHEET_SOURCE === 'local') target = 'local';
if (target !== 'local' && process.env.SHEET_URL) target = 'custom';

function getPath(obj, p) {
  var cur = obj;
  var parts = p.split('.');
  for (var i = 0; i < parts.length; i++) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}

function fmt(v) {
  if (v === undefined) return 'undefined';
  return JSON.stringify(v);
}

// ---- Independent-engine cross-checks --------------------------------------
// Returns a string describing a mismatch between the case's hand-written
// expected values and what rules.js predicts, or null if they agree.
function engineCheck(c) {
  var e = c.expected || {};
  var a = c.action;
  var faces = (c.dice || []).map(function (d) { return d.face; });
  if (a.type === 'roll-ability' || a.type === 'roll-save' || a.type === 'roll-skill' || a.type === 'roll-initiative' || a.type === 'roll-initiative-btn' || a.type === 'attack') {
    if (c.bonus === undefined || e.total === undefined || typeof e.total !== 'number') return null;
    var mode = a.mode || 'normal';
    var pred = rules.d20Roll(faces, c.bonus, mode);
    if (pred.total !== e.total) return 'rules.js predicts total ' + pred.total + ' but the case expects ' + e.total;
    if ((e.kind || '') !== (pred.isCrit ? 'crit' : pred.isFumble ? 'fumble' : '')) {
      return 'rules.js predicts kind ' + (pred.isCrit ? 'crit' : pred.isFumble ? 'fumble' : '(none)') + ' but the case expects ' + (e.kind || '(none)');
    }
    return null;
  }
  if (a.type === 'damage') {
    if (!c.expr || e.total === undefined) return null;
    var crit = !!a.crit;
    var p = rules.parseDice(c.expr);
    if (!p) return 'rules.js cannot parse damage expression ' + c.expr;
    if (faces.length !== (crit ? p.count * 2 : p.count)) {
      return 'case supplies ' + faces.length + ' damage dice but ' + c.expr + (crit ? ' crit' : '') + ' needs ' + (crit ? p.count * 2 : p.count);
    }
    var predD = rules.damageRoll(c.expr, faces, crit);
    if (predD.total !== e.total) return 'rules.js predicts damage ' + predD.total + ' but the case expects ' + e.total;
    return null;
  }
  if (a.type === 'hp-damage' || a.type === 'hp-heal') {
    var before = c.fixture.hp || { current: 0, max: 0, temp: 0 };
    var after = a.type === 'hp-damage' ? rules.applyDamage(before, a.amount) : rules.applyHeal(before, a.amount);
    if (e.state) {
      if (e.state['hp.current'] !== undefined && e.state['hp.current'] !== after.current) {
        return 'rules.js predicts hp.current ' + after.current + ' but the case expects ' + e.state['hp.current'];
      }
      if (e.state['hp.temp'] !== undefined && e.state['hp.temp'] !== after.temp) {
        return 'rules.js predicts hp.temp ' + after.temp + ' but the case expects ' + e.state['hp.temp'];
      }
    }
    return null;
  }
  if (a.type === 'death-save') {
    var ds = rules.deathSave(faces[0], c.fixture.deathSaves || { succ: 0, fail: 0 });
    if (e.state) {
      if (e.state['deathSaves.succ'] !== undefined && e.state['deathSaves.succ'] !== ds.succ) {
        return 'rules.js predicts deathSaves.succ ' + ds.succ + ' but the case expects ' + e.state['deathSaves.succ'];
      }
      if (e.state['deathSaves.fail'] !== undefined && e.state['deathSaves.fail'] !== ds.fail) {
        return 'rules.js predicts deathSaves.fail ' + ds.fail + ' but the case expects ' + e.state['deathSaves.fail'];
      }
      if (e.state['hp.current'] !== undefined && ds.hp !== null && e.state['hp.current'] !== ds.hp) {
        return 'rules.js predicts hp.current ' + ds.hp + ' but the case expects ' + e.state['hp.current'];
      }
    }
    return null;
  }
  if (a.type === 'short-rest') {
    if (!faces.length) return null;
    var hp0 = c.fixture.hp || { current: 0, max: 0 };
    var heal = rules.shortRestHeal(faces[0], (c.fixture.abilities || {}).con || 10, hp0.current, hp0.max);
    if (e.total !== undefined && typeof e.total === 'number' && e.total !== heal.healed) {
      return 'rules.js predicts short-rest heal ' + heal.healed + ' but the case expects ' + e.total;
    }
    return null;
  }
  if (a.type === 'long-rest') {
    var lr = rules.longRest({
      hp: c.fixture.hp || { current: 0, max: 0 },
      hitDice: c.fixture.hitDice || { total: 1, used: 0 },
    });
    if (e.state) {
      if (e.state['hitDice.used'] !== undefined && e.state['hitDice.used'] !== lr.hitDiceUsed) {
        return 'rules.js predicts hitDice.used ' + lr.hitDiceUsed + ' but the case expects ' + e.state['hitDice.used'];
      }
      if (e.state['hp.current'] !== undefined && e.state['hp.current'] !== lr.hp.current) {
        return 'rules.js predicts hp.current ' + lr.hp.current + ' but the case expects ' + e.state['hp.current'];
      }
    }
    return null;
  }
  return null;
}

// Set a <select>'s value by marking the matching <option> selected
// (the minimal DOM's select value getter reads the selected option).
function setSelectValue(s, id, value) {
  var sel = s.doc.getElementById(id);
  if (!sel) throw new Error('select not found: #' + id);
  var done = false;
  sel.children.forEach(function (opt) {
    if (opt.tag !== 'option') return;
    var v = opt.attrs.value !== undefined ? opt.attrs.value : opt.textContent.trim();
    opt._selected = (v === String(value));
    if (opt._selected) done = true;
  });
  if (!done) throw new Error('no option "' + value + '" in #' + id);
}

// Fill and submit the homebrew form (the Reference "+ Add homebrew item"
// flow). `item` carries the form fields; only name + type are required.
function doHomebrewCreate(s, item) {
  s.R.open('equipment');
  s.clickById('refAddHomebrew');
  s.setInputValue('hbName', item.name);
  setSelectValue(s, 'hbType', item.type);
  if (item.damage !== undefined) s.setInputValue('hbDamage', item.damage);
  if (item.damageType !== undefined) s.setInputValue('hbDamageType', item.damageType);
  if (item.kind !== undefined) s.setInputValue('hbKind', item.kind);
  if (item.props !== undefined) s.setInputValue('hbProps', item.props);
  if (item.ac !== undefined) s.setInputValue('hbAc', item.ac);
  if (item.armourKind !== undefined) s.setInputValue('hbArmourKind', item.armourKind);
  if (item.weight !== undefined) s.setInputValue('hbWeight', item.weight);
  if (item.cost !== undefined) s.setInputValue('hbCost', item.cost);
  if (item.level !== undefined) s.setInputValue('hbLevel', item.level);
  if (item.school !== undefined) s.setInputValue('hbSchool', item.school);
  if (item.description !== undefined) s.setInputValue('hbDesc', item.description);
  s.clickById('hbSave');
}

// Run the same import path the file picker takes: foundryParse, offer
// Add/Replace, add to the party, then open the card.
function importActor(s, actor) {
  s.runInCtx('globalThis.__imported = foundryParse(' + JSON.stringify(actor) + ')');
  s.runInCtx('importCharacters([globalThis.__imported], "Foundry export")');
  var im = s.doc.getElementById('modalBox');
  var ibtns = im ? im.querySelectorAll('[data-mbtn]') : [];
  var addBtn = ibtns.find(function (b) { return b.getAttribute('data-mbtn') === '2'; });
  if (!addBtn) throw new Error('import confirm modal has no "Add to party" button');
  addBtn.click();
  var importedId = s.T.state.characters[s.T.state.characters.length - 1].id;
  s.clickData('data-open', importedId);
}

// ---- DM combat view helpers ------------------------------------------------
// The DM view is reached from the Party Roster, never from inside a
// character sheet. Fixtures load straight onto a sheet, so go back to
// the roster first (renderRoster re-renders it), then tap DM Combat.
function openDMView(s) {
  s.runInCtx('state.activeId=null; renderRoster();');
  s.clickById('btnDmCombat');
}
function foeEntryId(s, name) {
  var entries = s.runInCtx('combat.entries');
  var found = null;
  entries.forEach(function (e) { if (e.name === name && e.manual) found = e; });
  if (!found) throw new Error('foe entry not found: ' + name);
  return found.id;
}
function partyCharId(s, name) {
  var found = null;
  s.T.state.characters.forEach(function (ch) { if (ch.name === name) found = ch; });
  if (!found) throw new Error('party character not found: ' + name);
  return found.id;
}

// Start combat, then every party character rolls their own initiative
// in roster order, through the sheet's own prompt button — exactly as
// players would at the table. Dice are seeded once before Start (the
// caller does seed()), so the rolls consume the seeded dice in roster
// order, the same order the old party-wide roll used. Leaves the
// harness where it started: back on the DM view if it started there,
// else on the last character's sheet.
function rollPartyInitiative(s) {
  var wasDM = s.runInCtx('dmView');
  s.T.state.characters.forEach(function (ch) {
    var rolled = s.runInCtx('combat.entries').some(function (e) { return e.charId === ch.id; });
    if (rolled) return;
    // Open the character's sheet: from the DM view or a sheet, the
    // Party HP strip / panel switches to that character's Combat tab;
    // from the roster, the character card does.
    if (s.runInCtx('dmView') || s.runInCtx('typeof activeChar === "function" && !!activeChar()')) s.clickData('data-partyhp', ch.id);
    else s.clickData('data-open', ch.id);
    s.clickById('initRollNow');
  });
  if (wasDM) openDMView(s);
}

// ---- Map helpers -----------------------------------------------------------
// The Maps view is driven through its own UI, exactly as a player
// would: open it from the roster, turn the DM toggle on, paste an
// image URL, claim a character, drag tokens with pointer events,
// measure with the ruler. Pointer events are the only drag path —
// there is no mouse-only handler — so a touch drag (pointerType
// 'touch') exercises the same code a tablet uses.
function sleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }

async function waitFor(fn, timeoutMs, label) {
  var start = Date.now();
  for (;;) {
    var v = null;
    try { v = fn(); } catch (e) { v = null; }
    if (v) return v;
    if (Date.now() - start > (timeoutMs || 5000)) throw new Error('timed out waiting for: ' + (label || 'condition'));
    await sleep(50);
  }
}

// mapInit runs at sheet load and fetches /api/map; with the fake cloud
// it resolves on a microtask, with the stub fetch it resolves to
// blob_not_configured. Either way, wait until it has finished before
// a case acts, or the init reconciliation could race the action.
// PR #18 (10 Dec 2026): one blob_not_configured verdict no longer
// finishes the init — it stays unfinished until the sync tick retries
// it (the real browser's tick does that in 4s with the map open, 15s
// otherwise), and the harness runs no timer loop of its own, so a
// bare wait would time out on the stub. Drive one tick per wait cycle
// while the init is unfinished: the tick's pending-init branch calls
// init() and returns early, so no versions round runs and no extra
// verdict is counted — each pumped tick is exactly one more init
// attempt, and after three consecutive verdicts the init latches and
// this wait passes.
async function waitMapInit(s) {
  var start = Date.now();
  for (;;) {
    var done = null;
    try { done = s.runInCtx('mapInitDone') === true; } catch (e) { done = null; }
    if (done) return;
    if (Date.now() - start > 5000) throw new Error('timed out waiting for: mapInitDone');
    try { await s.runInCtx('window.DND_SYNC.tickNow()'); } catch (e) {}
    await sleep(50);
  }
}

function dispatchPointer(el, type, x, y, pointerType) {
  el.dispatch(type, {
    type: type, target: el, clientX: x, clientY: y,
    pointerId: 1, pointerType: pointerType || 'mouse',
    preventDefault: function () {}, stopPropagation: function () {},
  });
}

// The minimal DOM has no layout, so the canvas has no real rect: stub
// it to a 1200x900 map at the origin, the way the smoke test does.
function stubCanvasRect(s) {
  // Null-safe: with no map image there is no canvas element at all
  // (the "No map yet" empty state), so there is nothing to stub.
  s.runInCtx('var _c = document.getElementById("mapCanvas"); if (_c) _c.getBoundingClientRect = function(){ return {left:0, top:0, width:1200, height:900}; };');
}

// Token elements: the harness's querySelectorAll also returns
// descendants of a matching node, so filter to the elements that
// actually carry the attribute (same quirk as the party-HP check).
function mapTokenEls(s) {
  return s.doc.querySelectorAll('[data-maptoken]').filter(function (n) { return n.getAttribute('data-maptoken') !== null; });
}

function mapText(s) {
  var el = s.doc.getElementById('viewMap');
  return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
}

// Stash case-computed values where the expected checker can read them:
// globalThis.__mapCase, merged with the live `map` object (the case
// values win when a path exists in both).
function setMapCase(s, obj) {
  s.runInCtx('globalThis.__mapCase = ' + JSON.stringify(obj || {}));
}

// Routing cases (PR #17) stash several values across the case (the
// cold-load capture in runCase, then the action): merge into
// __mapCase instead of overwriting it.
function setRouteCase(s, obj) {
  var cur = {};
  try { cur = s.runInCtx('globalThis.__mapCase || {}') || {}; } catch (e) { cur = {}; }
  Object.keys(obj || {}).forEach(function (k) { cur[k] = obj[k]; });
  setMapCase(s, cur);
}

// Open the Maps view from the roster. opts: {dm, imageUrl, claimIndex,
// viewport, noWait}. claimIndex picks the party character at that
// roster index in the "Which character are you?" picker.
// The sheet gates token creation on map init completing (the F5 fix):
// opening the map before the first server read would create tokens
// from a stale local copy, resurrecting deleted tokens and duplicating
// the server's. Wait for init first — every caller runs inside an
// async doAction, so awaiting is free. The R4 init-race case passes
// noWait to open deliberately early.
async function openMapFor(s, opts) {
  opts = opts || {};
  if (!opts.noWait) await waitMapInit(s);
  if (opts.viewport) s.runInCtx('window.innerWidth = ' + (+opts.viewport) + ';');
  s.runInCtx('state.activeId=null; renderRoster();');
  s.clickById('btnMaps');
  if (opts.dm) s.clickById('mapDmToggle');
  if (opts.imageUrl) {
    s.setInputValue('mapImageUrlInput', opts.imageUrl);
    s.clickById('mapImageUrlBtn');
  }
  stubCanvasRect(s);
  if (opts.claimIndex !== undefined) {
    var ch = s.T.state.characters[opts.claimIndex];
    if (!ch) throw new Error('no party character at index ' + opts.claimIndex);
    setSelectValue(s, 'mapIdentityPick', ch.id);
    s.clickById('mapClaimBtn');
  }
}

function mapDragToken(s, index, fromX, fromY, toX, toY, pointerType) {
  var tok = mapTokenEls(s)[index];
  if (!tok) throw new Error('no map token at index ' + index);
  dispatchPointer(tok, 'pointerdown', fromX, fromY, pointerType);
  dispatchPointer(tok, 'pointermove', toX, toY, pointerType);
  dispatchPointer(tok, 'pointerup', toX, toY, pointerType);
}

// Set a token's aura through the DM claims-panel editor, the way a
// DM would: name, radius, then the Show checkbox. Each change
// re-renders the panel, so the inputs are re-queried every time.
// Throws when the editor is absent, so a case using it fails on a
// tree without the aura UI.
function mapSetAuraUI(s, index, name, radius, on) {
  var names = s.doc.querySelectorAll('[data-map-aura-name]');
  if (!names[index]) throw new Error('mapSetAuraUI: no aura name input at index ' + index);
  names[index].value = name;
  names[index].dispatch('change');
  var radii = s.doc.querySelectorAll('[data-map-aura-radius]');
  if (!radii[index]) throw new Error('mapSetAuraUI: no aura radius input at index ' + index);
  radii[index].value = String(radius);
  radii[index].dispatch('change');
  var boxes = s.doc.querySelectorAll('[data-map-aura-on]');
  if (!boxes[index]) throw new Error('mapSetAuraUI: no aura Show checkbox at index ' + index);
  boxes[index].checked = !!on;
  boxes[index].dispatch('change');
}

// A ruler tap on the canvas (the ruler measures between two taps).
function mapTap(s, x, y, pointerType) {
  var canvas = s.doc.getElementById('mapCanvas');
  if (!canvas) throw new Error('no map canvas (is an image set?)');
  dispatchPointer(canvas, 'pointerdown', x, y, pointerType);
}

function mapRulerFeet(s) {
  var svg = s.doc.getElementById('mapRulerSvg');
  var txt = svg ? svg.textContent.replace(/\s+/g, ' ').trim() : '';
  var m = txt.match(/(\d+)\s*ft/);
  return m ? parseInt(m[1], 10) : null;
}

// Stop every timer a case's sheet started, so the VM's rescheduling
// timeouts do not keep the runner's process alive after the case
// finishes. Two families:
// - the map poller/sync timers a fake-cloud case started;
// - the unified sync poller: every sheet arms it at store-init (a 15s
//   setTimeout chain while idle), and without this the process stayed
//   alive ~10s after RESULT: ALL PASSING waiting for the last sheets'
//   timers to fire. Stopping here, after the assertions have been read,
//   cannot affect a case: the init .then() that arms the poller has long
//   since run by then, and no case reads anything after this point.
function stopSheetTimers(s) {
  try {
    s.runInCtx('try { if (window.DND_SYNC) window.DND_SYNC.stopPoller(); } catch (e) {} try { stopMapPoller(); } catch (e) {} try { if (typeof mapSyncTimer !== "undefined" && mapSyncTimer) clearTimeout(mapSyncTimer); } catch (e) {} try { if (typeof mapPollTimer !== "undefined" && mapPollTimer) clearTimeout(mapPollTimer); } catch (e) {}');
  } catch (e) { /* the sheet is gone; nothing to stop */ }
}

// ---- UI actions ------------------------------------------------------------
// Performs c.action through the sheet's own UI. Returns nothing; the
// caller reads the sheet's output afterwards.
async function doAction(s, c, ctx) {
  var a = c.action;
  var mode = a.mode || 'normal';
  function seed() { s.seedDice(c.dice || []); }
  switch (a.type) {
    case 'roll-ability':
      // Handled in runCase via doRollAbility (it must click the button
      // for the right ability, not just the first one on the page).
      throw new Error('roll-ability must go through doRollAbility');
    case 'roll-save':
      if (mode !== 'normal') s.setRollMode(mode);
      seed();
      s.clickData('data-roll-save', a.key);
      break;
    case 'roll-skill':
      if (mode !== 'normal') s.setRollMode(mode);
      seed();
      s.clickData('data-roll-skill', a.key);
      break;
    case 'roll-initiative':
      if (mode !== 'normal') s.setRollMode(mode);
      seed();
      s.clickFirst('data-roll-init');
      break;
    case 'roll-initiative-btn':
      // The summary-bar "Roll initiative" button (same roll, and it
      // records the result in the combat tracker).
      if (mode !== 'normal') s.setRollMode(mode);
      seed();
      s.clickById('shInit');
      break;
    case 'fight-toggle': {
      var ft = a.times || 1;
      for (var fti = 0; fti < ft; fti++) s.clickById('shFight');
      break;
    }
    case 'combat-start':
      s.switchTab('combat');
      seed();
      s.clickById('combatStart');
      rollPartyInitiative(s);
      break;
    case 'combat-start-wait':
      // Start combat and stop: nobody has rolled yet. The tracker is
      // in the waiting state — no turn order, prompt on every sheet.
      s.switchTab('combat');
      s.clickById('combatStart');
      break;
    case 'combat-roll-own': {
      // Start combat, then roll initiative for the active character
      // only, through the prompt button. The rest of the party is
      // still waiting.
      if (!s.runInCtx('combat.active')) {
        s.switchTab('combat');
        seed();
        s.clickById('combatStart');
      }
      s.clickById('initRollNow');
      break;
    }
    case 'combat-add-character': {
      // Start combat (seeded party rolls, order forms), then add a
      // brand-new character to the party mid-combat through the
      // roster's + New character button: they have no initiative yet,
      // so they get the prompt and join the waiting list while the
      // fight carries on around them.
      if (!s.runInCtx('combat.active')) {
        s.switchTab('combat');
        seed();
        s.clickById('combatStart');
        rollPartyInitiative(s);
      }
      s.runInCtx('state.activeId=null; renderRoster();');
      s.clickById('btnAddTop');
      break;
    }
    case 'combat-end':
      s.clickById('combatEnd');
      break;
    case 'combat-roll-all':
      seed();
      s.clickById('combatRollAll');
      break;
    case 'combat-next': {
      // Advance the turn. The player sheet only offers "End my turn"
      // when it is the active character's turn; otherwise the advance
      // happens in the DM view (Next turn). Same advance either way.
      if (!s.runInCtx('combat.active')) {
        s.switchTab('combat');
        seed();
        s.clickById('combatStart');
        rollPartyInitiative(s);
      }
      var actId = s.T.state.activeId;
      var nt = a.times || 1;
      for (var nti = 0; nti < nt; nti++) {
        if (s.runInCtx('dmView')) s.clickById('dmNext');
        else {
          var endBtn = s.doc.getElementById('combatEndTurn');
          if (endBtn) endBtn.click();
          else { openDMView(s); s.clickById('dmNext'); }
        }
      }
      // Back to the active character's sheet so display checks read it.
      if (s.runInCtx('dmView')) s.clickData('data-partyhp', actId);
      break;
    }
    case 'end-my-turn': {
      // Start combat first if it is not running (seeded party rolls),
      // then tap "End my turn" on the active character's own sheet.
      if (!s.runInCtx('combat.active')) {
        s.switchTab('combat');
        seed();
        s.clickById('combatStart');
        rollPartyInitiative(s);
      }
      // Rolling the party leaves the harness on the last character's
      // sheet; End my turn belongs to whoever's turn it is.
      s.clickData('data-partyhp', s.runInCtx('combat.entries[combat.current].charId'));
      s.clickById('combatEndTurn');
      break;
    }
    case 'not-my-turn': {
      // Start combat (seeded party rolls), then switch to another
      // character via the party HP strip: it is not their turn, so
      // their sheet must show no End turn control.
      if (!s.runInCtx('combat.active')) {
        s.switchTab('combat');
        seed();
        s.clickById('combatStart');
        rollPartyInitiative(s);
      }
      s.clickData('data-partyhp', partyCharId(s, a.name));
      break;
    }
    case 'down-end-turn': {
      // Start combat (seeded party rolls), drop the active character
      // to 0 HP, then end their turn: ending a turn while Down must
      // still work.
      if (!s.runInCtx('combat.active')) {
        s.switchTab('combat');
        seed();
        s.clickById('combatStart');
        rollPartyInitiative(s);
      }
      // Rolling the party leaves the harness on the last character's
      // sheet; the damage and the End my turn belong to whoever's
      // turn it is.
      s.clickData('data-partyhp', s.runInCtx('combat.entries[combat.current].charId'));
      s.switchTab('combat');
      s.setInputValue('hpAmtC', 44);
      s.clickById('hpDamageC');
      s.clickById('combatEndTurn');
      break;
    }
    case 'foe-turn-no-end': {
      // Start combat (seeded party rolls), add a foe in the DM view,
      // advance once so it is the foe's turn, then open the Fighter's
      // sheet: no End turn control for a foe's turn.
      if (!s.runInCtx('combat.active')) {
        s.switchTab('combat');
        seed();
        s.clickById('combatStart');
        rollPartyInitiative(s);
      }
      var fid = partyCharId(s, a.character || 'Test Fighter');
      openDMView(s);
      s.setInputValue('dmFoeName', a.foe.name);
      s.setInputValue('dmFoeInit', a.foe.initiative);
      if (a.foe.hpMax !== undefined) s.setInputValue('dmFoeHp', a.foe.hpMax);
      s.clickById('dmFoeAdd');
      s.clickById('dmNext');
      s.clickData('data-partyhp', fid);
      break;
    }
    case 'dm-jump-turn': {
      // Open the DM view, start combat first if it is not running
      // (seeded party rolls), then jump straight to a combatant.
      openDMView(s);
      if (!s.runInCtx('combat.active')) {
        seed();
        s.clickById('dmStart');
        rollPartyInitiative(s);
      }
      var entries = s.runInCtx('combat.entries');
      var target = null;
      entries.forEach(function (e) { if (e.name === a.name) target = e; });
      if (!target) throw new Error('combat entry not found: ' + a.name);
      s.clickData('data-dmset-turn', target.id);
      break;
    }
    case 'combat-reroll': {
      if (!s.runInCtx('combat.active')) {
        s.switchTab('combat');
        seed();
        s.clickById('combatStart');
        rollPartyInitiative(s);
      }
      var entries = s.runInCtx('combat.entries');
      var target = null;
      entries.forEach(function (e) { if (e.name === a.name) target = e; });
      if (!target) throw new Error('combat entry not found: ' + a.name);
      s.clickData('data-combat-reroll', target.id);
      break;
    }
    case 'combat-add-manual': {
      // Foes are added only in the DM Combat view now (the player
      // sheet has no foe form any more). Same dice contract as before:
      // the seeded dice are the party's initiative rolls, in roster
      // order, consumed by Start combat.
      openDMView(s);
      if (!s.runInCtx('combat.active')) {
        seed();
        s.clickById('dmStart');
        rollPartyInitiative(s);
      }
      s.setInputValue('dmFoeName', a.name);
      s.setInputValue('dmFoeInit', a.initiative);
      if (a.hpMax !== undefined) s.setInputValue('dmFoeHp', a.hpMax);
      if (a.ac !== undefined) s.setInputValue('dmFoeAc', a.ac);
      s.clickById('dmFoeAdd');
      break;
    }
    case 'dm-open': {
      openDMView(s);
      break;
    }
    case 'dm-add-foe': {
      // Open the DM view, start combat first if it is not running
      // (seeded dice are the party's initiative rolls), then add the
      // foe through the DM form. A blank initiative rolls a d20 for
      // the foe, consuming the next seeded die.
      openDMView(s);
      if (!s.runInCtx('combat.active')) {
        seed();
        s.clickById('dmStart');
        rollPartyInitiative(s);
      }
      s.setInputValue('dmFoeName', a.name);
      s.setInputValue('dmFoeInit', a.initiative === undefined || a.initiative === null ? '' : a.initiative);
      if (a.hpMax !== undefined) s.setInputValue('dmFoeHp', a.hpMax);
      if (a.ac !== undefined) s.setInputValue('dmFoeAc', a.ac);
      s.clickById('dmFoeAdd');
      break;
    }
    case 'dm-roll-for-waiting': {
      // The DM starts combat, then rolls initiative for one waiting
      // character from the DM view (the override for a player who is
      // away or not rolling). The roll consumes the next seeded die.
      openDMView(s);
      if (!s.runInCtx('combat.active')) {
        seed();
        s.clickById('dmStart');
      }
      s.clickData('data-dm-roll-init', partyCharId(s, a.name));
      break;
    }
    case 'dm-foe-damage':
    case 'dm-foe-heal': {
      // Start combat (seeded party rolls), add the foe, then damage
      // or heal it in the DM view.
      openDMView(s);
      seed();
      if (!s.runInCtx('combat.active')) { s.clickById('dmStart'); rollPartyInitiative(s); }
      s.setInputValue('dmFoeName', a.name);
      s.setInputValue('dmFoeInit', a.initiative);
      if (a.hpMax !== undefined) s.setInputValue('dmFoeHp', a.hpMax);
      s.clickById('dmFoeAdd');
      var foeId = foeEntryId(s, a.name);
      s.setInputValue('dmFoeAmt-' + foeId, a.amount);
      s.clickData(a.type === 'dm-foe-damage' ? 'data-dmfoe-dmg' : 'data-dmfoe-heal', foeId);
      break;
    }
    case 'dm-party-damage': {
      // Start combat (seeded party rolls), then damage a party member
      // from the DM view's Party HP panel. End on that character's
      // sheet, so state checks read the damaged character.
      openDMView(s);
      seed();
      if (!s.runInCtx('combat.active')) { s.clickById('dmStart'); rollPartyInitiative(s); }
      var chId = partyCharId(s, a.name);
      s.setInputValue('dmPartyAmt-' + chId, a.amount);
      s.clickData('data-dmparty-dmg', chId);
      s.clickData('data-partyhp', chId);
      break;
    }
    case 'dm-next': {
      openDMView(s);
      if (!s.runInCtx('combat.active')) {
        seed();
        s.clickById('dmStart');
        rollPartyInitiative(s);
      }
      var nt = a.times || 1;
      for (var nti = 0; nti < nt; nti++) s.clickById('dmNext');
      break;
    }
    case 'dm-reroll-all': {
      // Seed once: the first dice are the party's Start-combat rolls,
      // the rest are the Re-roll-all rolls (party in roster order,
      // then one plain d20 per foe).
      openDMView(s);
      seed();
      if (!s.runInCtx('combat.active')) { s.clickById('dmStart'); rollPartyInitiative(s); }
      if (a.foe) {
        s.setInputValue('dmFoeName', a.foe.name);
        s.setInputValue('dmFoeInit', a.foe.initiative);
        if (a.foe.hpMax !== undefined) s.setInputValue('dmFoeHp', a.foe.hpMax);
        s.clickById('dmFoeAdd');
      }
      s.clickById('dmRollAll');
      break;
    }
    case 'dm-end': {
      openDMView(s);
      seed();
      if (!s.runInCtx('combat.active')) { s.clickById('dmStart'); rollPartyInitiative(s); }
      if (a.foe) {
        s.setInputValue('dmFoeName', a.foe.name);
        s.setInputValue('dmFoeInit', a.foe.initiative);
        if (a.foe.hpMax !== undefined) s.setInputValue('dmFoeHp', a.foe.hpMax);
        s.clickById('dmFoeAdd');
      }
      s.clickById('dmEnd');
      break;
    }
    case 'dm-back': {
      openDMView(s);
      if (a.foe) {
        if (!s.runInCtx('combat.active')) {
          seed();
          s.clickById('dmStart');
          rollPartyInitiative(s);
        }
        s.setInputValue('dmFoeName', a.foe.name);
        s.setInputValue('dmFoeInit', a.foe.initiative);
        if (a.foe.hpMax !== undefined) s.setInputValue('dmFoeHp', a.foe.hpMax);
        s.clickById('dmFoeAdd');
      }
      s.clickById('dmBack');
      break;
    }
    case 'dm-open-sheet': {
      // In the DM view, tap a party member's name: their sheet opens.
      openDMView(s);
      var openId = partyCharId(s, a.name);
      s.clickData('data-partyhp', openId);
      break;
    }
    case 'dm-player-readonly': {
      // Add a foe in the DM view, then open a player's sheet: the
      // player-side tracker must show the foe with no Re-roll button.
      openDMView(s);
      if (!s.runInCtx('combat.active')) {
        seed();
        s.clickById('dmStart');
        rollPartyInitiative(s);
      }
      s.setInputValue('dmFoeName', a.name);
      s.setInputValue('dmFoeInit', a.initiative);
      if (a.hpMax !== undefined) s.setInputValue('dmFoeHp', a.hpMax);
      s.clickById('dmFoeAdd');
      s.clickData('data-partyhp', partyCharId(s, a.character || 'Test Fighter'));
      break;
    }
    case 'party-hp-damage': {
      // Enter fight mode, then Take damage on the Combat tab: the
      // party HP strip must update live, without a reload or tab switch.
      s.clickById('shFight');
      s.switchTab('combat');
      s.setInputValue('hpAmtC', a.amount);
      s.clickById('hpDamageC');
      break;
    }
    case 'party-hp-edit': {
      // Enter fight mode, then type a number straight into the Current
      // HP field in the summary header and commit it (change event):
      // the strip must update live.
      s.clickById('shFight');
      var hpInputs = s.doc.querySelectorAll("[data-f='hp.current']");
      if (!hpInputs.length) throw new Error('HP current input not found');
      hpInputs[0].value = String(a.value);
      hpInputs[0].dispatch('change');
      break;
    }
    case 'party-hp-switch': {
      // Enter fight mode, then tap one character's line in the party
      // HP strip: it must switch to that character (Combat tab).
      s.clickById('shFight');
      var target = null;
      s.T.state.characters.forEach(function (ch) { if (ch.name === a.name) target = ch; });
      if (!target) throw new Error('party character not found: ' + a.name);
      s.clickData('data-partyhp', target.id);
      break;
    }
    case 'fight-long-rest':
      // Enter fight mode, then take a long rest: rests must still work
      // in fight mode, and fight mode must survive the rest.
      s.clickById('shFight');
      s.clickById('shLong');
      break;
    case 'fight-zero-hp':
      // Enter fight mode, then take lethal damage: the death-save box
      // must move to the top of the Combat tab.
      s.clickById('shFight');
      s.switchTab('combat');
      s.setInputValue('hpAmtC', 44);
      s.clickById('hpDamageC');
      break;
    case 'fight-attack': {
      // Start combat (seeded party initiative rolls), then roll the
      // active character's attack: attacks must still work in fight mode.
      if (!s.runInCtx('combat.active')) {
        s.switchTab('combat');
        seed();
        s.clickById('combatStart');
        rollPartyInitiative(s);
      }
      // Rolling the party leaves the harness on the last character's
      // sheet; the attack belongs to the fixture (first) character.
      s.clickData('data-partyhp', s.T.state.characters[0].id);
      s.switchTab('combat');
      if (mode !== 'normal') s.setRollMode(mode);
      s.clickData('data-atk', String(a.index || 0));
      break;
    }
    case 'attack':
      s.switchTab('combat');
      if (mode !== 'normal') s.setRollMode(mode);
      seed();
      s.clickData('data-atk', String(a.index));
      break;
    case 'damage':
      s.switchTab('combat');
      seed();
      s.clickData(a.crit ? 'data-critdmg' : 'data-dmg', String(a.index));
      break;
    case 'cast':
      s.switchTab('spells');
      if (a.level !== undefined) {
        // Upcast: pick the level in the cast-at-level select beside
        // this spell's Cast button before clicking it.
        var sels = s.doc.querySelectorAll('[data-castlevel]');
        var sel = sels.find(function (x) { return x.getAttribute('data-castlevel') === String(a.index); });
        if (!sel) throw new Error('cast: no cast-level select for spell index ' + a.index);
        var done = false;
        sel.children.forEach(function (opt) {
          if (opt.tag !== 'option') return;
          var v = opt.attrs.value !== undefined ? opt.attrs.value : opt.textContent.trim();
          opt._selected = (v === String(a.level));
          if (opt._selected) done = true;
        });
        if (!done) throw new Error('cast: no level ' + a.level + ' option for spell index ' + a.index);
      }
      s.clickData('data-cast', String(a.index));
      break;
    case 'spell-details':
      s.switchTab('spells');
      s.clickData('data-spelldetails', String(a.index));
      break;
    case 'spell-details-close': {
      var closeBtn = s.doc.getElementById('spellDetailClose');
      if (!closeBtn) throw new Error('spell-details-close: no Close button in the open modal');
      closeBtn.click();
      break;
    }
    case 'spell-details-cycle':
      // Open a spell's details popup, then close it: the sheet must
      // come back exactly as it was.
      s.switchTab('spells');
      s.clickData('data-spelldetails', String(a.index));
      var cycleClose = s.doc.getElementById('spellDetailClose');
      if (!cycleClose) throw new Error('spell-details-cycle: no Close button in the open modal');
      cycleClose.click();
      break;
    case 'feature-details':
      // Feature details popup (issue #22): switch to the Features tab
      // and tap Details on a limited-use feature. Throws on a tree
      // without the button, so the case fails on pristine main.
      s.switchTab('features');
      s.clickData('data-featuredetails', String(a.index));
      break;
    case 'feature-details-cycle':
      // Open a feature's details popup, then close it: the sheet must
      // come back exactly as it was.
      s.switchTab('features');
      s.clickData('data-featuredetails', String(a.index));
      var featCycleClose = s.doc.getElementById('featureDetailClose');
      if (!featCycleClose) throw new Error('feature-details-cycle: no Close button in the open modal');
      featCycleClose.click();
      break;
    case 'feature-details-save': {
      // Feature details popup, unlocked (issue #22): unlock the
      // limited-features section if it is locked, open the popup,
      // type a description and save it — the stored description
      // must update and the modal must close.
      s.switchTab('features');
      var featLockBtns = s.doc.querySelectorAll('[data-locktoggle]');
      var featLb = featLockBtns.find(function (b) { return b.getAttribute('data-locktoggle') === 'limitedFeatures'; });
      if (!featLb) throw new Error('lock button not found: limitedFeatures');
      if (featLb.textContent.indexOf('Edit') >= 0) featLb.click();
      s.clickData('data-featuredetails', String(a.index));
      var featTa = s.doc.getElementById('featureDetailText');
      if (!featTa) throw new Error('feature-details-save: no description textarea in the open modal');
      featTa.value = a.value;
      var featSave = s.doc.getElementById('featureDetailSave');
      if (!featSave) throw new Error('feature-details-save: no Save button in the open modal');
      featSave.click();
      break;
    }
    case 'feature-uses-edit': {
      // Edit remaining uses (issue #21): unlock the limited-features
      // section, type a number into the Uses-left input and commit —
      // the stored used count must update (used = max - typed left).
      // Throws on a tree without the input, so the case fails on
      // pristine main.
      s.switchTab('features');
      var usesLockBtns = s.doc.querySelectorAll('[data-locktoggle]');
      var usesLb = usesLockBtns.find(function (b) { return b.getAttribute('data-locktoggle') === 'limitedFeatures'; });
      if (!usesLb) throw new Error('lock button not found: limitedFeatures');
      if (usesLb.textContent.indexOf('Edit') >= 0) usesLb.click();
      var usesInp = s.doc.querySelector("[data-featureusesleft='" + a.index + "']");
      if (!usesInp) throw new Error('feature-uses-edit: no Uses-left input for feature index ' + a.index);
      usesInp.value = a.value;
      usesInp.dispatch('change');
      break;
    }
    case 'feature-uses-edit-locked': {
      // Locked section (issue #21): no Uses-left input is rendered —
      // the cell stays plain text. Throws if an input is present.
      s.switchTab('features');
      var lockedInp = s.doc.querySelector("[data-featureusesleft='" + a.index + "']");
      if (lockedInp) throw new Error('feature-uses-edit-locked: Uses-left input rendered while locked');
      break;
    }
    case 'spell-prepared-filter': {
      // Prepared-only filter (issue #25): switch to the Spells tab,
      // tick (or untick) the filter checkbox the way a player would,
      // and fire change — the sheet re-renders with only prepared
      // spells + cantrips (or the full list when off). Throws on a
      // tree without the toggle, so the case fails on pristine main.
      s.switchTab('spells');
      var flt = s.doc.getElementById('spellPreparedOnly');
      if (!flt) throw new Error('spell-prepared-filter: no Prepared only toggle');
      flt.checked = !!a.on;
      flt.dispatch('change');
      break;
    }
    case 'slot-toggle':
      // Handled in runCase: slot pips share data-slot per level, so the
      // pip must be picked by data-slot AND data-sloti.
      throw new Error('slot-toggle must go through the runCase handler');
    case 'slot-adj': {
      // Add/remove a max slot at a level through the group-header
      // adjuster (4 Dec 2026, slot cap): unlock the Spells section
      // first — the adjusters only show unlocked — then tap the +/−
      // button for the level. The sheet re-renders, so a later read
      // sees the new slot cap.
      s.switchTab('spells');
      var adjLockBtns = s.doc.querySelectorAll('[data-locktoggle]');
      var adjLock = adjLockBtns.find(function (b) { return b.getAttribute('data-locktoggle') === 'spells'; });
      if (!adjLock) throw new Error('slot-adj: spells lock button not found');
      if (adjLock.textContent.indexOf('Edit') !== -1) adjLock.click();
      var adjBtn = s.doc.querySelectorAll('[data-slotadj]').find(function (b) { return b.getAttribute('data-slotadj') === a.level + '|' + a.delta; });
      if (!adjBtn) throw new Error('slot-adj: no adjuster ' + a.level + '|' + a.delta);
      adjBtn.click();
      break;
    }
    case 'hp-damage':
    case 'hp-heal': {
      s.switchTab('combat');
      var btnId = a.type === 'hp-damage' ? 'hpDamageC' : 'hpHealC';
      s.setInputValue('hpAmtC', a.amount);
      s.clickById(btnId);
      break;
    }
    case 'death-save':
      s.switchTab('combat');
      seed();
      s.clickById('rollDeath');
      break;
    case 'short-rest':
      s.clickById('shShort');
      // If a confirm modal opened, seed the hit die and confirm it.
      var modal = s.doc.getElementById('modalBox');
      var confirmBtns = modal ? modal.querySelectorAll('[data-mbtn]') : [];
      if (confirmBtns.length) {
        seed();
        var btn = confirmBtns.find(function (b) { return b.getAttribute('data-mbtn') === '1'; });
        if (btn) btn.click();
      }
      break;
    case 'long-rest':
      s.clickById('shLong');
      break;
    case 'back-to-roster':
      s.clickById('shBack');
      break;
    case 'display':
      if (a.tab) s.switchTab(a.tab);
      break;
    case 'unlock-section': {
      // Open a section for editing the way a player would: tap its
      // Edit button. The section re-renders unlocked (borders back).
      // Throws if the section is not locked — the button would say
      // Done, and clicking it would lock instead of unlock.
      if (a.tab) s.switchTab(a.tab);
      var unlockBtns = s.doc.querySelectorAll('[data-locktoggle]');
      var unlockBtn = unlockBtns.find(function (b) { return b.getAttribute('data-locktoggle') === a.section; });
      if (!unlockBtn) throw new Error('lock button not found: ' + a.section);
      if (unlockBtn.textContent.indexOf('Edit') === -1) throw new Error('section ' + a.section + ' is not locked (button says ' + unlockBtn.textContent.trim() + ')');
      unlockBtn.click();
      break;
    }
    case 'skill-prof-cycle': {
      // Skills are locked by default once set; tap Edit first, as a
      // player would, then cycle the proficiency dot.
      var lockBtns = s.doc.querySelectorAll('[data-locktoggle]');
      var skillsLock = lockBtns.find(function (b) { return b.getAttribute('data-locktoggle') === 'skills'; });
      if (skillsLock) skillsLock.click();
      for (var i = 0; i < a.times; i++) s.clickData('data-skillprof', a.key);
      break;
    }
    case 'reference-add-weapon':
      s.R.open('equipment');
      s.clickData('data-addweapon', a.name);
      break;
    case 'reference-add-armour':
      s.R.open('equipment');
      s.clickData('data-addarmour', a.name);
      break;
    case 'reference-add-armour-twice':
      s.R.open('equipment');
      s.clickData('data-addarmour', a.first);
      s.R.open('equipment');
      s.clickData('data-addarmour', a.second);
      break;
    case 'manual-ac-dex': {
      // Leather sets AC 13 (auto-tracked); the player then hand-edits
      // AC to 99; raising Dex 14 -> 18 must NOT recompute it back.
      // Unlock each section first, as a player would (Edit button).
      s.R.open('equipment');
      s.clickData('data-addarmour', 'Leather');
      s.switchTab('combat');
      var lockBtns = s.doc.querySelectorAll('[data-locktoggle]');
      var combatLock = lockBtns.find(function (b) { return b.getAttribute('data-locktoggle') === 'combat'; });
      if (combatLock) combatLock.click();
      var acInput = s.doc.querySelectorAll("[data-f='ac']")[0];
      if (!acInput) throw new Error('AC input not found');
      acInput.value = '99';
      acInput.dispatch('change');
      s.switchTab('stats');
      var abLock = s.doc.querySelectorAll('[data-locktoggle]').find(function (b) { return b.getAttribute('data-locktoggle') === 'abilities'; });
      if (abLock) abLock.click();
      var dexInput = s.doc.querySelectorAll("[data-f='abilities.dex']")[0];
      if (!dexInput) throw new Error('Dex input not found');
      dexInput.value = '18';
      dexInput.dispatch('change');
      break;
    }
    case 'reference-set-class':
      s.R.open('classes');
      s.clickData('data-setclass', a.name);
      break;
    case 'reference-set-class-twice':
      s.R.open('classes');
      s.clickData('data-setclass', a.first);
      s.R.open('classes');
      s.clickData('data-setclass', a.second);
      break;
    case 'reference-set-race':
      s.R.open('races');
      s.clickData('data-setrace', a.name);
      break;
    case 'foundry-import':
      importActor(s, a.actor);
      break;
    case 'foundry-file': {
      // A real Foundry export on disk (tests/independent/fixtures/),
      // imported through the same path as the file picker.
      var actor = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', a.file), 'utf8'));
      importActor(s, actor);
      break;
    }
    case 'feature-use':
      s.switchTab('features');
      s.clickData('data-featureuse', String(a.index));
      break;
    case 'feature-restore':
      s.switchTab('features');
      s.clickData('data-featurerestore', String(a.index));
      break;
    case 'feature-use-restore-use': {
      // Paul's bug (4 Dec 2026): Use, then +1 back, then Use again —
      // the second Use must spend a use. Each click re-queries the
      // button: the sheet re-renders after every click, so the
      // handler must find the fresh button, not a stale node.
      s.switchTab('features');
      s.clickData('data-featureuse', String(a.index));
      s.clickData('data-featurerestore', String(a.index));
      s.clickData('data-featureuse', String(a.index));
      break;
    }
    case 'feature-add-preset':
      s.switchTab('features');
      setSelectValue(s, 'featurePreset', a.preset);
      s.clickById('featurePresetAdd');
      break;
    case 'feature-add-manual':
      s.switchTab('features');
      s.setInputValue('featureManualName', a.name);
      s.setInputValue('featureManualMax', a.max);
      setSelectValue(s, 'featureManualRecharge', a.recharge);
      s.clickById('featureManualAdd');
      break;
    case 'story-edit': {
      // Type into the Character (story) textareas on the Features tab,
      // the way a player would; the change handler saves each field.
      s.switchTab('features');
      Object.keys(a.fields).forEach(function (key) {
        var ta = s.doc.querySelector("[data-f='story." + key + "']");
        if (!ta) throw new Error('story textarea not found: story.' + key);
        ta.value = a.fields[key];
        ta.dispatch('change');
      });
      break;
    }
    case 'longtext-toggle': {
      // Tap a collapsed field's Show more / Show less toggle (the
      // preview div and the button both carry the attribute; the first
      // match is the preview).
      s.switchTab('features');
      var times = a.times || 1;
      for (var ti = 0; ti < times; ti++) s.clickData('data-longtext-toggle', a.field);
      break;
    }
    case 'longtext-edit': {
      // Edit one long-text field the way a player would: unlock its
      // section if locked, type the value, then tap Done to lock it
      // again — the collapsed preview must then show the new text.
      s.switchTab('features');
      var section = a.field.indexOf('story.') === 0 ? 'story' : a.field;
      var lockBtns = s.doc.querySelectorAll('[data-locktoggle]');
      var lb = lockBtns.find(function (b) { return b.getAttribute('data-locktoggle') === section; });
      if (!lb) throw new Error('lock button not found: ' + section);
      if (lb.textContent.indexOf('Edit') >= 0) lb.click();
      var ta = s.doc.querySelectorAll("[data-f='" + a.field + "']")[0];
      if (!ta) throw new Error('long text textarea not found: ' + a.field);
      ta.value = a.value;
      ta.dispatch('input');
      ta.dispatch('change');
      lb.click();
      break;
    }
    case 'longtext-autogrow': {
      // Type into an unlocked long-text textarea and measure it: the
      // auto-grow must have stretched it well past the 90px minimum.
      s.switchTab('features');
      var section2 = a.field.indexOf('story.') === 0 ? 'story' : a.field;
      var lockBtns2 = s.doc.querySelectorAll('[data-locktoggle]');
      var lb2 = lockBtns2.find(function (b) { return b.getAttribute('data-locktoggle') === section2; });
      if (!lb2) throw new Error('lock button not found: ' + section2);
      if (lb2.textContent.indexOf('Edit') >= 0) lb2.click();
      var ta2 = s.doc.querySelectorAll("[data-f='" + a.field + "']")[0];
      if (!ta2) throw new Error('long text textarea not found: ' + a.field);
      ta2.value = a.value;
      ta2.dispatch('input');
      break;
    }
    case 'homebrew-create':
      doHomebrewCreate(s, a.item);
      break;
    case 'homebrew-weapon-flow':
      doHomebrewCreate(s, a.item);
      s.R.open('equipment');
      s.clickData('data-addweapon', a.item.name);
      break;
    case 'homebrew-gear-flow':
      doHomebrewCreate(s, a.item);
      s.R.open('equipment');
      s.clickData('data-addgear', a.item.name);
      break;
    case 'homebrew-spell-flow': {
      doHomebrewCreate(s, a.item);
      s.R.open('spells');
      var spellBtns = s.doc.querySelectorAll('[data-addspell]');
      var spellBtn = spellBtns.find(function (b) { return b.getAttribute('data-spellname') === a.item.name; });
      if (!spellBtn) throw new Error('homebrew spell not in Reference: ' + a.item.name);
      spellBtn.click();
      var spells = s.getChar().spells;
      var idx = -1;
      spells.forEach(function (sp, i) { if (sp.name === a.item.name) idx = i; });
      if (idx < 0) throw new Error('homebrew spell not on the character: ' + a.item.name);
      // Back to the sheet: setSheetTab only unhides panels, it does not
      // re-render, so the Spells panel is stale until renderSheet runs
      // (the "Back to party" step in the real UI).
      s.T.renderSheet();
      s.switchTab('spells');
      s.clickData('data-cast', String(idx));
      break;
    }
    case 'tab-switch': {
      // Count any window.scrollTo calls while switching tabs: a tab
      // switch must swap panels in place and never scroll the page.
      s.runInCtx('globalThis.__scrolled = 0; window.scrollTo = function () { globalThis.__scrolled++; };');
      (a.tabs || []).forEach(function (t) { s.switchTab(t); });
      break;
    }
    case 'picker-add': {
      s.switchTab('inventory');
      s.clickById('addItem');
      var search = s.doc.getElementById('itemPickerSearch');
      if (!search) throw new Error('picker search input not found');
      search.value = a.search;
      search.dispatch('input');
      var pickBtns = s.doc.querySelectorAll('[data-pick]');
      var found = null;
      pickBtns.forEach(function (b) {
        var row = b.parent;
        if (row && row.textContent.indexOf(a.name) >= 0 && !found) found = b;
      });
      if (!found) throw new Error('picker item not found: ' + a.name);
      found.click();
      break;
    }
    case 'map-ruler': {
      // DM + image, ruler on, tap two points. The ruler label is in
      // the SVG text inside the map view.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', viewport: a.viewport });
      s.clickById('mapRulerToggle');
      mapTap(s, a.from[0], a.from[1], a.pointerType);
      mapTap(s, a.to[0], a.to[1], a.pointerType);
      setMapCase(s, { rulerFeet: mapRulerFeet(s) });
      break;
    }
    case 'map-ruler-zoom': {
      // Same two squares at zoom 1 and zoom 2 must read the same feet:
      // the ruler measures in squares, not screen pixels.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      s.clickById('mapRulerToggle');
      mapTap(s, 10, 10);
      mapTap(s, 130, 170);
      var feet1 = mapRulerFeet(s);
      s.runInCtx('mapSetZoom(2)');
      s.clickById('mapRulerToggle');
      s.clickById('mapRulerToggle');
      mapTap(s, 10, 10);
      mapTap(s, 250, 330);
      var feet2 = mapRulerFeet(s);
      setMapCase(s, { feetZoom1: feet1, feetZoom2: feet2 });
      break;
    }
    case 'map-drag-token': {
      // Claim the token's character (unless the case says otherwise),
      // then drag the token with pointer events. a.from/a.to are
      // client coordinates on the stubbed 1200x900 canvas.
      await openMapFor(s, { dm: a.dm !== false, imageUrl: 'https://example.com/maps/tavern.jpg', viewport: a.viewport, claimIndex: a.claim === false ? undefined : (a.index || 0) });
      mapDragToken(s, a.index || 0, a.from[0], a.from[1], a.to[0], a.to[1], a.pointerType);
      break;
    }
    case 'map-drag-token-large': {
      // A size-2 token: set the size (there is no size control in the
      // UI in this build — size comes from the creature), re-render,
      // then drag it. It must snap to whole squares and render 2x2
      // (80px at the 40px grid).
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      s.runInCtx('map.tokens[0].size = 2; if (typeof recordMapIntent === "function") recordMapIntent({op: "updateToken", tokenId: map.tokens[0].id, fields: {size: 2}}); renderMap();');
      stubCanvasRect(s);
      mapDragToken(s, 0, 20, 20, 110, 25);
      var tokEl = mapTokenEls(s)[0];
      // The harness exposes the raw style attribute, not a parsed
      // style object: read the rendered width/height from it.
      var tokStyle = tokEl ? (tokEl.getAttribute('style') || '') : '';
      setMapCase(s, { tokenIs80: /width:80px/.test(tokStyle) && /height:80px/.test(tokStyle) });
      break;
    }
    case 'map-calibrate': {
      // Claim and drag a token, then calibrate by dragging across the
      // map: 200px for 10 squares -> 20px/square. The token must stay
      // on its square — the grid moves under the tokens.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      mapDragToken(s, 0, 20, 20, 100, 20);
      s.clickById('mapCalibrate');
      var canvas = s.doc.getElementById('mapCanvas');
      dispatchPointer(canvas, 'pointerdown', a.drag[0], a.drag[1]);
      dispatchPointer(canvas, 'pointermove', a.drag[2], a.drag[3]);
      dispatchPointer(canvas, 'pointerup', a.drag[2], a.drag[3]);
      s.setInputValue('mapCalSquares', a.squares);
      s.clickById('mapCalApply');
      break;
    }
    case 'map-ownership-other': {
      // A claims the token; a different browser (different visitor
      // id, DM off) tries to drag it and must be refused.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      s.clickById('mapDmToggle');
      s.runInCtx('localStorage.setItem("dnd-visitor-id-v1", "v-other-browser-12345678");');
      mapDragToken(s, 0, 20, 20, 300, 20);
      break;
    }
    case 'map-ownership-dm': {
      // The DM (toggle on, no claim) drags an unclaimed token.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      mapDragToken(s, 1, 100, 20, 180, 100);
      break;
    }
    case 'map-takeover': {
      // A claims the Fighter; B (another visitor id) chooses the
      // Fighter and takes over through the confirm modal; A then
      // cannot drag it any more.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      var visitorA = s.runInCtx('mapVisitorId()');
      s.runInCtx('localStorage.setItem("dnd-visitor-id-v1", "v-browser-b-00000002");');
      var fighterId = s.T.state.characters[0].id;
      setSelectValue(s, 'mapIdentityPick', fighterId);
      s.clickById('mapClaimBtn');
      // The claim is held by A, so a "Take over?" modal opens; the
      // Take over button is data-mbtn 1 (Cancel is 0).
      s.clickData('data-mbtn', '1');
      var ownerAfter = s.runInCtx('map.tokens[0].ownerVisitorId');
      s.runInCtx('localStorage.setItem("dnd-visitor-id-v1", "' + visitorA + '");');
      s.clickById('mapDmToggle'); // DM off, so only ownership applies
      mapDragToken(s, 0, 20, 20, 300, 20);
      setMapCase(s, { ownerAfterTakeover: ownerAfter, visitorA: visitorA });
      break;
    }
    case 'map-roundtrip': {
      // One browser, fake cloud: drag a token, wait out the 800ms
      // debounced save, and read back what the "server" holds. The
      // cloud must have the new position with rev incremented; a poll
      // afterwards must leave the sheet agreeing with the cloud.
      // openMapFor waits for map init (the F5 gate) before opening.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      mapDragToken(s, 0, 20, 20, 100, 20);
      await waitFor(function () {
        var m = ctx.fakeCloud.store.map;
        return m && m.tokens && m.tokens[0] && m.tokens[0].x === 2 ? true : null;
      }, 5000, 'fake cloud to hold the dragged token');
      await s.runInCtx('mapPollNow()');
      var cloud = ctx.fakeCloud.store.map;
      var sheet = s.runInCtx('map');
      setMapCase(s, {
        cloudRev: cloud.rev, cloudX: cloud.tokens[0].x, cloudY: cloud.tokens[0].y,
        sheetX: sheet.tokens[0].x, sheetY: sheet.tokens[0].y,
      });
      break;
    }
    case 'map-stale-check': {
      // The fake cloud already holds the live map (seeded by the case)
      // and this browser's localStorage holds a stale higher-rev map
      // (seeded by the case). On load the browser must adopt the live
      // map, not push its stale copy over it.
      await waitMapInit(s);
      var live = ctx.fakeCloud.store.map;
      var sheetMap = s.runInCtx('map');
      setMapCase(s, {
        sheetX: sheetMap.tokens[0].x, sheetY: sheetMap.tokens[0].y, sheetRev: sheetMap.rev,
        cloudRev: live.rev, cloudX: live.tokens[0].x, cloudY: live.tokens[0].y,
        mapDirty: s.runInCtx('mapDirty'),
      });
      break;
    }
    case 'map-image-check': {
      // The client pre-check in handleMapImageFile: a bad file is
      // refused with a toast before anything is uploaded.
      s.runInCtx('handleMapImageFile(' + JSON.stringify(a.file) + ')');
      break;
    }
    case 'map-unlinked': {
      // Remove the Warlock from the party after their token exists:
      // the token stays, marked unlinked, draggable only by the DM.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      s.runInCtx('var __wl = null; state.characters.forEach(function(c){ if (c.name === "Test Warlock") __wl = c; }); state.characters = state.characters.filter(function(c){ return c.name !== "Test Warlock"; }); if (__wl && typeof recordPartyIntent === "function") recordPartyIntent({op: "deleteCharacter", id: __wl.id}); save(); renderMap();');
      stubCanvasRect(s);
      s.clickById('mapDmToggle'); // DM off
      mapDragToken(s, 1, 100, 20, 180, 100);
      break;
    }
    case 'map-live-hint': {
      // The transport in this build is poll-only: no live channel
      // exists, so no live event can arrive. Recorded as a GAP.
      setMapCase(s, {
        transportKind: s.runInCtx('createRealtime().kind'),
        live: s.runInCtx('createRealtime().status().live'),
      });
      break;
    }
    case 'map-tablet-layout': {
      // Tablet viewport (820px): the map view renders whole — canvas,
      // both tokens, toolbar — and the ruler works there.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', viewport: 820 });
      var toks = mapTokenEls(s).length;
      s.clickById('mapRulerToggle');
      mapTap(s, 10, 10, 'touch');
      mapTap(s, 130, 170, 'touch');
      setMapCase(s, { tokenCount: toks, rulerFeet: mapRulerFeet(s) });
      break;
    }
    case 'map-offset-render': {
      // Grid offset (40,40): a token on (2,1) must render at left
      // 120px / top 80px — the offset bug rendered it at 80px / 40px,
      // a full square off its square.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      mapDragToken(s, 0, 20, 20, 100, 60);
      s.runInCtx('map.map.grid.offsetX = 40; map.map.grid.offsetY = 40; if (typeof recordMapIntent === "function") recordMapIntent({op: "setGrid", grid: map.map.grid}); renderMap();');
      stubCanvasRect(s);
      var tokEl = mapTokenEls(s)[0];
      var tokStyle = tokEl ? (tokEl.getAttribute('style') || '') : '';
      setMapCase(s, { tokenAt120x80: /left:120px/.test(tokStyle) && /top:80px/.test(tokStyle) });
      break;
    }
    case 'map-offset-drop': {
      // Grid offset (40,40): dragging the token from its rendered
      // centre (60,60) to the centre of (5,5) must store (5,5) — the
      // offset bug stored (6,6).
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      s.runInCtx('map.map.grid.offsetX = 40; map.map.grid.offsetY = 40; if (typeof recordMapIntent === "function") recordMapIntent({op: "setGrid", grid: map.map.grid}); renderMap();');
      stubCanvasRect(s);
      mapDragToken(s, 0, 60, 60, 260, 260);
      break;
    }
    case 'map-drag-rerender': {
      // A re-render mid-drag (what a poll does when shared state
      // changes) must not kill the drag: pointerdown, rebuild the
      // map DOM, then move and release on the new element — the token
      // still lands on (2,0).
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      var tok = mapTokenEls(s)[0];
      dispatchPointer(tok, 'pointerdown', 20, 20);
      s.runInCtx('renderMap();');
      stubCanvasRect(s);
      var tok2 = mapTokenEls(s)[0];
      dispatchPointer(tok2, 'pointermove', 100, 20);
      dispatchPointer(tok2, 'pointerup', 100, 20);
      break;
    }
    case 'map-claim-second': {
      // Claiming a second character releases the first: one character
      // per browser. (DM off, so the DM exception does not apply. No
      // image is pasted — the claim panel renders without one, and
      // openMapFor only stubs the canvas when an image is set.)
      await openMapFor(s, { dm: false, claimIndex: 0 });
      var warlockId = s.T.state.characters[1].id;
      setSelectValue(s, 'mapIdentityPick', warlockId);
      s.clickById('mapClaimBtn');
      break;
    }
    case 'map-claim-unclaim': {
      // "Play a different character" releases the old claim.
      await openMapFor(s, { dm: false, claimIndex: 0 });
      s.clickById('mapUnclaimBtn');
      break;
    }
    case 'map-claim-dm-two': {
      // The DM exception: with the DM toggle on, claiming a second
      // character keeps both claims.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      var warlockId2 = s.T.state.characters[1].id;
      setSelectValue(s, 'mapIdentityPick', warlockId2);
      s.clickById('mapClaimBtn');
      break;
    }
    case 'map-token-delete': {
      // Per-token delete: the DM deletes the Warlock's token; it stays
      // deleted across a map reopen, and "Refresh tokens from party"
      // brings it back.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      var tokId = s.runInCtx('map.tokens[1].id');
      s.clickData('data-map-del-token', tokId);
      s.clickData('data-mbtn', '1'); // Delete token in the confirm modal
      var afterDelete = s.runInCtx('map.tokens.length');
      s.runInCtx('exitMap(); openMap();');
      stubCanvasRect(s);
      var afterReopen = s.runInCtx('map.tokens.length');
      s.clickById('mapRefreshTokens');
      var afterRefresh = s.runInCtx('map.tokens.length');
      setMapCase(s, { afterDelete: afterDelete, afterReopen: afterReopen, afterRefresh: afterRefresh });
      break;
    }
    case 'map-edge-clamp': {
      // A size-4 token dragged to the far edge must be clamped onto
      // the map (1200x900 at 40px = 30x22 squares, so max (26,18)),
      // not vanish beyond it.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      s.runInCtx('map.tokens[0].size = 4; if (typeof recordMapIntent === "function") recordMapIntent({op: "updateToken", tokenId: map.tokens[0].id, fields: {size: 4}}); renderMap();');
      stubCanvasRect(s);
      mapDragToken(s, 0, 80, 80, 1150, 850);
      break;
    }
    case 'map-pan-clamp': {
      // Pan is clamped: at zoom 2 on a 1200x900 canvas the pan may
      // range to (-1200,-900), never to -5000.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      s.runInCtx('mapSetZoom(2); mapSaveViewState({zoom: 2, panX: -5000, panY: -5000});');
      var v = s.runInCtx('mapViewState()');
      setMapCase(s, { panX: v.panX, panY: v.panY });
      break;
    }
    case 'map-image-url': {
      // Pasting a link that plainly is not an image (.html) is
      // rejected with a clear error and the existing map image is
      // left untouched — the bad link never overwrites it.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      s.setInputValue('mapImageUrlInput', 'https://example.com/page.html');
      s.clickById('mapImageUrlBtn');
      break;
    }
    case 'map-image-url-space': {
      // Pasting an image URL with a space is rejected at record time
      // in mapSetImageUrl — the toast is shown, the local image (url
      // and blobKey) is unchanged, the old blob is kept, and nothing
      // is queued. The old image carries a blobKey (an uploaded map),
      // set through a recorded setImage so the divergence guard can
      // fold it; the record-time check was added in round 4, so this
      // pins the behaviour rather than fixing a new bug.
      await openMapFor(s, { dm: true });
      s.runInCtx('(function(){ var img = {url: "https://example.com/maps/tavern.jpg", blobKey: "bk-old-123", width: 1200, height: 900, bytes: 0, format: ""}; if (typeof recordMapIntent === "function") recordMapIntent({op: "setImage", image: img}); map.map.image = img; renderMap(); return "ok"; })()');
      await s.runInCtx('window.DND_MAP_SYNC.saveNow()');
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after setting the old image');
      var queueBefore = s.runInCtx('mapIntents.length');
      /* Spy on mapDeleteImageBlob (sixth review, 6143187294): the
         record-time rejection must return before the old blob is
         deleted — "the old blob is kept" only holds if the delete
         is never called. */
      s.runInCtx('(function(){ globalThis.__deleteBlobCalls = 0; var __origDelete = mapDeleteImageBlob; mapDeleteImageBlob = function (k) { globalThis.__deleteBlobCalls++; return __origDelete(k); }; return "ok"; })()');
      s.setInputValue('mapImageUrlInput', 'https://example.com/my map.png');
      s.clickById('mapImageUrlBtn');
      var queueAfter = s.runInCtx('mapIntents.length');
      setMapCase(s, { queueBefore: queueBefore, queueAfter: queueAfter, deleteBlobCalls: s.runInCtx('globalThis.__deleteBlobCalls') });
      break;
    }
    case 'map-image-url-space-flush': {
      // A setImage that slips past record-time validation (injected
      // straight into the queue) reaches the server and 400s; the
      // client drops it and re-flushes the valid setName behind it.
      // The setName goes through the map-name input, the way a DM
      // renames the map.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after setting the image');
      s.runInCtx('(function(){ mapIntents.push({op: "setImage", image: {url: "https://example.com/my map.png", blobKey: null, width: 0, height: 0, bytes: 0, format: ""}}); return "ok"; })()');
      s.setInputValue('mapNameInput', 'Tavern Map');
      s.runInCtx('(function(){ var nm = document.getElementById("mapNameInput"); if (nm) nm.dispatch("change"); return "ok"; })()');
      await s.runInCtx('window.DND_MAP_SYNC.saveNow()');
      await waitFor(function () {
        var m = ctx.fakeCloud && ctx.fakeCloud.store.map;
        return m && m.map && m.map.image && m.map.image.url === 'https://example.com/maps/tavern.jpg' && m.name === 'Tavern Map' ? true : null;
      }, 8000, 'server map to hold the tavern image and the new name after the 400 drop');
      await sleep(300);
      var serverMap = ctx.fakeCloud && ctx.fakeCloud.store.map;
      setMapCase(s, {
        serverImageUrl: serverMap && serverMap.map && serverMap.map.image ? serverMap.map.image.url : null,
        serverName: serverMap ? serverMap.name : null,
        queueAfter: s.runInCtx('mapIntents.length'),
      });
      break;
    }
    case 'map-image-proxy-url-flush': {
      // A setImage with the PR #14 proxy URL must record, flush and
      // land on the server. On 9 Dec 2026 the record-time validator
      // dropped it (a relative URL matches neither the Blob-URL nor
      // the https pattern), so the upload only ever showed in the
      // uploader's browser while the server kept the old image.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after setting the image');
      s.runInCtx('(function(){ var img = {url: "/api/map-image?key=maps%2Fabcdefgh12345678.png", blobKey: "maps/abcdefgh12345678.png", width: 800, height: 600, bytes: 100, format: "png"}; if (typeof recordMapIntent === "function") recordMapIntent({op: "setImage", image: img}); map.map.image = img; renderMap(); return "ok"; })()');
      await s.runInCtx('window.DND_MAP_SYNC.saveNow()');
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after the proxy setImage');
      await sleep(300);
      var serverMap = ctx.fakeCloud && ctx.fakeCloud.store.map;
      setMapCase(s, {
        serverImageUrl: serverMap && serverMap.map && serverMap.map.image ? serverMap.map.image.url : null,
        queueAfter: s.runInCtx('mapIntents.length'),
      });
      break;
    }
    case 'map-image-proxy-url-server': {
      // Server isolation (PR #3 fifth-review pattern): a setImage
      // with a proxy URL injected straight into the queue, past
      // record-time validation, must be accepted by the server's
      // sanitizeImage. A setName rides behind it so the queue
      // drains either way; on main the server 400s the setImage
      // and the image stays the tavern one.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after setting the image');
      s.runInCtx('(function(){ mapIntents.push({op: "setImage", image: {url: "/api/map-image?key=maps%2Fabcdefgh12345678.png", blobKey: "maps/abcdefgh12345678.png", width: 800, height: 600, bytes: 100, format: "png"}}); return "ok"; })()');
      s.setInputValue('mapNameInput', 'Tavern Map');
      s.runInCtx('(function(){ var nm = document.getElementById("mapNameInput"); if (nm) nm.dispatch("change"); return "ok"; })()');
      await s.runInCtx('window.DND_MAP_SYNC.saveNow()');
      await waitFor(function () {
        var m = ctx.fakeCloud && ctx.fakeCloud.store.map;
        return m && m.name === 'Tavern Map' ? true : null;
      }, 8000, 'server map to hold the new name');
      await sleep(300);
      var serverMap2 = ctx.fakeCloud && ctx.fakeCloud.store.map;
      setMapCase(s, {
        serverImageUrl: serverMap2 && serverMap2.map && serverMap2.map.image ? serverMap2.map.image.url : null,
        serverName: serverMap2 ? serverMap2.name : null,
        queueAfter: s.runInCtx('mapIntents.length'),
      });
      break;
    }
    case 'map-image-upload-drop-guard': {
      // mapFinishUpload must check the recordMapIntent return
      // value: when the upload returns a URL the validator drops,
      // the local image must stay untouched, nothing must be
      // queued, and the success toast must not appear. The upload
      // is stubbed (the fake cloud has no /api/map-image), so the
      // stubbed URL is a junk proxy-like key the validator rejects.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after setting the image');
      var queueBefore = s.runInCtx('mapIntents.length');
      s.runInCtx('(function(){ window.__deletedKeys = []; var origDelete = mapDeleteImageBlob; mapDeleteImageBlob = function (k) { window.__deletedKeys.push(k); return origDelete(k); }; return "ok"; })()');
      s.runInCtx('(function(){ mapUploadDataUrl = function () { return Promise.resolve({ ok: true, url: "/api/map-image?key=party", blobKey: "party", width: 800, height: 600, bytes: 100, format: "png" }); }; return "ok"; })()');
      s.runInCtx('mapFinishUpload("data:image/png;base64,AAAA", 800, 600);');
      await sleep(500);
      var queueAfter = s.runInCtx('mapIntents.length');
      var deletedKeys = s.runInCtx('(window.__deletedKeys || []).join(",")');
      setMapCase(s, { queueBefore: queueBefore, queueAfter: queueAfter, deletedKeys: deletedKeys });
      break;
    }
    case 'map-upload-button-in-setup': {
      // PR #16 (9 Dec 2026): the Upload button moved from the top
      // toolbar into the Map setup panel, next to the paste-URL
      // field — Paul could not find it in the toolbar. In DM view
      // the button must sit in the same flex row as the URL input,
      // clicking it must open the hidden file input, and the setup
      // note must carry the corrected private-storage wording. In
      // player view neither the button nor the setup panel exists.
      await openMapFor(s, { dm: true });
      var uploadRow = s.runInCtx('(function(){ var up = document.getElementById("mapUpload"); var url = document.getElementById("mapImageUrlInput"); if (!up || !url) return "missing"; return up.parent && up.parent.contains(url) ? "same-row" : "elsewhere"; })()');
      var noteFixed = mapText(s).indexOf('stored privately') !== -1;
      s.runInCtx('(function(){ window.__fileInputClicked = false; var f = document.getElementById("fileMapImage"); f.click = function () { window.__fileInputClicked = true; }; return "ok"; })()');
      s.clickById('mapUpload');
      var fileInputClicked = s.runInCtx('window.__fileInputClicked');
      // Back to player view: the DM toggle is always rendered.
      s.clickById('mapDmToggle');
      var playerUpload = s.runInCtx('!!document.getElementById("mapUpload")');
      var playerUrlInput = s.runInCtx('!!document.getElementById("mapImageUrlInput")');
      setMapCase(s, { uploadRow: uploadRow, noteFixed: noteFixed, fileInputClicked: fileInputClicked, playerUpload: playerUpload, playerUrlInput: playerUrlInput });
      break;
    }
    case 'map-token-aura-add': {
      // Token aura (issue #23): the DM names an aura and a radius
      // in the Token claims panel; the token carries the aura, the
      // map renders a ring in the token's colour sized by the grid
      // calibration (10 ft at 5 ft/square and 40 px/square is a
      // 160 px ring), and the aura lands on the fake cloud's server
      // doc after the flush. Throws on a tree without the aura
      // editor, so the case fails on pristine main.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after opening the map');
      mapSetAuraUI(s, 0, 'Aura of Protection', 10, true);
      await s.runInCtx('window.DND_MAP_SYNC.saveNow()');
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after setting the aura');
      await sleep(300);
      var rings = s.doc.querySelectorAll('.map-aura-ring');
      var serverMap = ctx.fakeCloud && ctx.fakeCloud.store.map;
      var serverTok = serverMap && serverMap.tokens && serverMap.tokens[0];
      setMapCase(s, {
        auraName: s.runInCtx('map.tokens[0].aura && map.tokens[0].aura.name'),
        auraRadius: s.runInCtx('map.tokens[0].aura && map.tokens[0].aura.radius'),
        auraEnabled: s.runInCtx('map.tokens[0].aura && map.tokens[0].aura.enabled'),
        ringCount: rings.length,
        ringStyle: rings.length ? rings[0].getAttribute('style') : null,
        serverAuraName: serverTok && serverTok.aura && serverTok.aura.name,
        serverAuraRadius: serverTok && serverTok.aura && serverTok.aura.radius,
        serverAuraEnabled: serverTok && serverTok.aura && serverTok.aura.enabled,
      });
      break;
    }
    case 'map-token-aura-toggle-off': {
      // Token aura (issue #23): unticking Show hides the ring but
      // keeps the aura on the token (name and radius stored, enabled
      // false) — locally and on the server after the flush.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after opening the map');
      mapSetAuraUI(s, 0, 'Aura of Protection', 10, true);
      var onBox = s.doc.querySelectorAll('[data-map-aura-on]')[0];
      if (!onBox) throw new Error('map-token-aura-toggle-off: no aura Show checkbox');
      onBox.checked = false;
      onBox.dispatch('change');
      await s.runInCtx('window.DND_MAP_SYNC.saveNow()');
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after toggling the aura off');
      await sleep(300);
      var ringsOff = s.doc.querySelectorAll('.map-aura-ring');
      var serverMapOff = ctx.fakeCloud && ctx.fakeCloud.store.map;
      var serverTokOff = serverMapOff && serverMapOff.tokens && serverMapOff.tokens[0];
      setMapCase(s, {
        auraName: s.runInCtx('map.tokens[0].aura && map.tokens[0].aura.name'),
        auraRadius: s.runInCtx('map.tokens[0].aura && map.tokens[0].aura.radius'),
        auraEnabled: s.runInCtx('map.tokens[0].aura && map.tokens[0].aura.enabled'),
        ringCount: ringsOff.length,
        serverAuraEnabled: serverTokOff && serverTokOff.aura && serverTokOff.aura.enabled,
        serverAuraRadius: serverTokOff && serverTokOff.aura && serverTokOff.aura.radius,
      });
      break;
    }
    case 'map-token-aura-remove': {
      // Token aura (issue #23): Remove clears the aura entirely —
      // no ring, aura null locally and on the server after the
      // flush.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after opening the map');
      mapSetAuraUI(s, 0, 'Aura of Protection', 10, true);
      var tokId = s.runInCtx('map.tokens[0].id');
      s.clickData('data-map-aura-clear', tokId);
      await s.runInCtx('window.DND_MAP_SYNC.saveNow()');
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after removing the aura');
      await sleep(300);
      var ringsGone = s.doc.querySelectorAll('.map-aura-ring');
      var serverMapGone = ctx.fakeCloud && ctx.fakeCloud.store.map;
      var serverTokGone = serverMapGone && serverMapGone.tokens && serverMapGone.tokens[0];
      setMapCase(s, {
        aura: s.runInCtx('map.tokens[0].aura'),
        ringCount: ringsGone.length,
        serverAura: serverTokGone ? serverTokGone.aura : undefined,
      });
      break;
    }
    case 'map-token-aura-diff': {
      // Token aura (issue #23): the merge fallback must catch an
      // aura change too — a local aura set with no recorded intent
      // still diffs to an updateToken carrying the aura. On pristine
      // main the aura is in neither the token key nor the diff
      // field list, so the diff is empty.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      var opsJson = s.runInCtx('(function(){ var adopted = JSON.parse(JSON.stringify(map)); var local = JSON.parse(JSON.stringify(map)); local.tokens[0].aura = {name: "Aura of Protection", radius: 10, enabled: true}; return JSON.stringify(diffMap(adopted, local).ops); })()');
      var parsed = JSON.parse(opsJson);
      var auraOp = null;
      parsed.forEach(function (o) { if (o.op === 'updateToken' && o.fields && o.fields.aura) auraOp = o; });
      setMapCase(s, {
        diffAuraOp: !!auraOp,
        diffAuraRadius: auraOp ? auraOp.fields.aura.radius : null,
        diffAuraName: auraOp ? auraOp.fields.aura.name : null,
        diffOpCount: parsed.length,
      });
      break;
    }
    case 'map-move-distance': {
      // Move distance (issue #26): a toolbar toggle shows a ring
      // around your own character token for how far your character
      // can move — the radius comes from the linked character's
      // speed (30 ft at 5 ft/square and 40 px/square is a 480 px
      // ring), reusing the aura ring's shape in dashed blue so it
      // never reads as an aura. Only your own tokens get a ring
      // (DM feedback, 14 Dec 2026), so the action claims the
      // Fighter first; the other token gets none. Local only, like
      // the ruler: the toggle records no intent and writes nothing
      // to the shared map. Throws on a tree without the toggle, so
      // the case fails on pristine main.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after opening the map');
      var ringsOff = s.doc.querySelectorAll('.map-move-ring');
      var intentsBefore = s.runInCtx('mapIntents.length');
      s.clickById('mapMoveToggle');
      await sleep(300);
      var rings = s.doc.querySelectorAll('.map-move-ring');
      var intentsAfter = s.runInCtx('mapIntents.length');
      var styles = [];
      for (var i = 0; i < rings.length; i++) styles.push(rings[i].getAttribute('style'));
      /* Review fix (PR #37, 14 Dec 2026): the footer hint must say
         "your tokens", not "each token" — only your own tokens show
         rings, so the old wording read too broadly. Capture the hint
         while the toggle is on; it is gone again once toggled off. */
      var hintOn = mapText(s);
      s.clickById('mapMoveToggle');
      await sleep(300);
      var ringsBackOff = s.doc.querySelectorAll('.map-move-ring');
      setMapCase(s, {
        ringCountOff: ringsOff.length,
        ringCount: rings.length,
        ringStyles: styles.join('|'),
        intentsBefore: intentsBefore,
        intentsAfter: intentsAfter,
        ringCountBackOff: ringsBackOff.length,
        hintSaysYourTokens: hintOn.indexOf('your tokens') !== -1,
        hintSaysEachToken: hintOn.indexOf('each token shows') !== -1,
      });
      break;
    }
    case 'map-move-distance-own-only': {
      // DM feedback (issue #26, 14 Dec 2026): the move-distance
      // ring must show only for the characters that belong to the
      // viewing player, not for other players' characters. This
      // browser claims the Fighter; the Warlock belongs to another
      // browser. That ownership is recorded as a claimToken intent
      // for the other visitor — the state the server adopts after
      // that browser claims it — because the divergence guard folds
      // recorded intents, so the ownership must arrive through one,
      // not a bare assignment (a bare assignment fails the guard:
      // the fold holds owner null while local holds the other
      // visitor). Toggle on: exactly one ring, on the Fighter.
      // Toggle off: none. Local only: the toggle itself records no
      // intent. On pristine main the toggle exists but the ring
      // shows on both tokens, so ringCount 2 fails the case.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      var fighterId = s.T.state.characters[0].id;
      var warlockId = s.T.state.characters[1].id;
      var warlockTokId = s.runInCtx("(map.tokens || []).filter(function (t) { return t.charId === '" + warlockId + "'; })[0].id;");
      s.runInCtx("if (typeof recordMapIntent === 'function') recordMapIntent({ op: 'claimToken', tokenId: '" + warlockTokId + "', ownerVisitorId: 'v-other-browser-12345678' });");
      s.runInCtx("map.tokens.forEach(function (t) { if (t.charId === '" + warlockId + "') t.ownerVisitorId = 'v-other-browser-12345678'; }); renderMap();");
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after opening the map');
      var ringsOff = s.doc.querySelectorAll('.map-move-ring');
      var intentsBefore = s.runInCtx('mapIntents.length');
      s.clickById('mapMoveToggle');
      await sleep(300);
      var rings = s.doc.querySelectorAll('.map-move-ring');
      var intentsAfter = s.runInCtx('mapIntents.length');
      var ringCharIds = [];
      for (var i = 0; i < rings.length; i++) {
        /* The fake DOM has no parentElement — the Node's parent is
           `.parent`; the ring is a child of its token element. */
        var tokId = rings[i].parent.getAttribute('data-maptoken');
        var ch = s.runInCtx("var _t = (map.tokens || []).filter(function (t) { return t.id === '" + tokId + "'; })[0]; _t ? _t.charId : null;");
        ringCharIds.push(ch);
      }
      s.clickById('mapMoveToggle');
      await sleep(300);
      var ringsBackOff = s.doc.querySelectorAll('.map-move-ring');
      setMapCase(s, {
        ringCountOff: ringsOff.length,
        ringCount: rings.length,
        ringOnMine: ringCharIds.length === 1 && ringCharIds[0] === fighterId,
        ringOnOther: ringCharIds.indexOf(warlockId) !== -1,
        intentsBefore: intentsBefore,
        intentsAfter: intentsAfter,
        ringCountBackOff: ringsBackOff.length,
      });
      break;
    }
    case 'map-nostore-init-recovers': {
      // PR #18 (10 Dec 2026): the cloud already holds a map (seeded)
      // and this browser's FIRST /api/map GET was primed
      // (failMapGets: 1) to answer blob_not_configured — the cold
      // window Paul's watcher loaded in. One verdict is transient:
      // the tick retries the init and the browser adopts the server
      // doc. On main the first verdict latches local-only, so the
      // tick never retries and the token is never seen. (The
      // intermediate strike-1 state — still retrying, not latched —
      // is pinned by map-nostore-latches-after-three; the fixture
      // load's party-save catch-up tick can heal the init before an
      // action reads it, so this case asserts the recovery, not the
      // intermediate state.)
      await s.runInCtx('window.DND_SYNC.tickNow()');
      await waitMapInit(s);
      var sheetMap = s.runInCtx('map');
      var tok = (sheetMap.tokens || [])[0] || {};
      setMapCase(s, {
        sheetX: tok.x, sheetY: tok.y, sheetRev: sheetMap.rev,
        knownAbsent: s.runInCtx('mapCloudKnownAbsent'),
        status: s.runInCtx('window.__mapSyncText'),
      });
      break;
    }
    case 'map-nostore-latches-after-three': {
      // PR #18 (10 Dec 2026): no store at all (the harness stub
      // answers blob_not_configured for every request). The latch
      // needs THREE consecutive verdicts: after one failure the tab
      // is still retrying (not local-only), after two it is still
      // retrying, after three it latches — and only then is the
      // local map authoritative, with the party's tokens creatable
      // when the map opens. On main the first verdict latches at
      // once, so the after-one / after-two assertions fail there.
      await waitFor(function () { return s.runInCtx('mapInitInFlight') === false ? true : null; }, 5000, 'first map init to settle');
      var afterOne = {
        knownAbsent: s.runInCtx('mapCloudKnownAbsent'),
        initDone: s.runInCtx('mapInitDone'),
        status: s.runInCtx('window.__mapSyncText'),
      };
      await s.runInCtx('window.DND_SYNC.tickNow()');
      await waitFor(function () { return s.runInCtx('mapInitInFlight') === false ? true : null; }, 5000, 'second map init to settle');
      var afterTwo = {
        knownAbsent: s.runInCtx('mapCloudKnownAbsent'),
        initDone: s.runInCtx('mapInitDone'),
      };
      await s.runInCtx('window.DND_SYNC.tickNow()');
      await waitMapInit(s);
      var afterThree = {
        knownAbsent: s.runInCtx('mapCloudKnownAbsent'),
        initDone: s.runInCtx('mapInitDone'),
        status: s.runInCtx('window.__mapSyncText'),
      };
      // Latched: the local map is authoritative — opening the map
      // creates the party's tokens, and the view says so.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
      var latchedMap = s.runInCtx('map');
      setMapCase(s, {
        afterOneKnownAbsent: afterOne.knownAbsent,
        afterOneInitDone: afterOne.initDone,
        afterOneStatus: afterOne.status,
        afterTwoKnownAbsent: afterTwo.knownAbsent,
        afterTwoInitDone: afterTwo.initDone,
        afterThreeKnownAbsent: afterThree.knownAbsent,
        afterThreeInitDone: afterThree.initDone,
        afterThreeStatus: afterThree.status,
        tokenCount: (latchedMap.tokens || []).length,
      });
      break;
    }
    case 'map-retrying-message-honest': {
      // PR #18 (10 Dec 2026): the first save of a map change must
      // read as "Saving map…", not as a failure — the cold-backend
      // first attempt usually lands on retry seconds later. Only
      // when a retry ALSO fails does the retrying text appear; once
      // the store recovers, the save lands and the status clears.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      await waitFor(function () { return s.runInCtx('mapIntents.length') === 0 ? true : null; }, 8000, 'map queue did not drain after setting the image');
      var postsBefore = ctx.fakeCloud.posts.map;
      ctx.fakeCloud.setFailPost('map', true);
      mapDragToken(s, 0, 20, 20, 100, 20);
      await waitFor(function () { return ctx.fakeCloud.posts.map >= postsBefore + 1 ? true : null; }, 8000, 'first map flush to reach the server');
      await sleep(200);
      var statusAfterFirst = s.runInCtx('window.__mapSyncText');
      await waitFor(function () { return ctx.fakeCloud.posts.map >= postsBefore + 2 ? true : null; }, 8000, 'retry map flush to reach the server');
      await sleep(200);
      var statusAfterSecond = s.runInCtx('window.__mapSyncText');
      ctx.fakeCloud.setFailPost('map', false);
      await waitFor(function () { return s.runInCtx('window.__mapSyncText') === 'Shared map — every browser in the party sees the same map.' ? true : null; }, 15000, 'map status to clear to Shared after the store recovers');
      var serverMap = ctx.fakeCloud.store.map;
      setMapCase(s, {
        statusAfterFirst: statusAfterFirst,
        statusAfterSecond: statusAfterSecond,
        statusAfterRecovery: s.runInCtx('window.__mapSyncText'),
        serverX: serverMap && serverMap.tokens && serverMap.tokens[0] ? serverMap.tokens[0].x : null,
      });
      break;
    }
    case 'map-claim-taken-over': {
      // Footer claim vs map claim (29 Nov live proof): the identity
      // panel and Re-claim banner are derived from the LIVE server
      // token owner on every render, not the picker choice. A claims
      // the Fighter; B force-takes the token over on the server; A's
      // next poll must show the taken-over panel, never "You are
      // playing X". Re-claim from the banner hands it back to A; a
      // second takeover shows the banner again; a release puts the
      // panel back to "You are playing X" with no banner.
      await openMapFor(s, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
      var fcT = ctx.fakeCloud;
      await waitFor(function () {
        var m = fcT.store.map;
        return m && m.tokens && m.tokens[0] && m.tokens[0].ownerVisitorId === 'v-browser-a-00000001' ? true : null;
      }, 8000, 'fake cloud to hold A\'s claim');
      var tokIdT = fcT.store.map.tokens[0].id;
      async function takeoverByB() {
        await fcT.fetch('/api/map', { method: 'POST', body: JSON.stringify({ baseRev: fcT.store.map.serverRev, ops: [{ op: 'claimToken', tokenId: tokIdT, ownerVisitorId: 'v-browser-b-00000002', force: true }] }) });
        await s.runInCtx('mapPollNow()');
        await waitFor(function () {
          var t = (s.runInCtx('map').tokens || [])[0] || {};
          return t.ownerVisitorId === 'v-browser-b-00000002' ? true : null;
        }, 5000, 'sheet to adopt B as the token owner');
      }
      await takeoverByB();
      var phaseA = mapText(s);
      // Re-claim from the banner: ownership returns to A.
      s.clickById('mapReclaimBtn');
      await waitFor(function () {
        var m = fcT.store.map;
        return m && m.tokens && m.tokens[0] && m.tokens[0].ownerVisitorId === 'v-browser-a-00000001' ? true : null;
      }, 8000, 'fake cloud to hold A\'s re-claim');
      var phaseB = mapText(s);
      // B takes over again, then releases: the panel must follow the
      // live owner both times.
      await takeoverByB();
      var phaseC = mapText(s);
      await fcT.fetch('/api/map', { method: 'POST', body: JSON.stringify({ baseRev: fcT.store.map.serverRev, ops: [{ op: 'releaseClaim', tokenId: tokIdT, ownerVisitorId: 'v-browser-b-00000002' }] }) });
      await s.runInCtx('mapPollNow()');
      await waitFor(function () {
        var t = (s.runInCtx('map').tokens || [])[0] || {};
        return !t.ownerVisitorId ? true : null;
      }, 5000, 'sheet to adopt the release');
      var phaseD = mapText(s);
      setMapCase(s, {
        phaseA_banner: phaseA.indexOf('now played on another browser') !== -1,
        phaseA_playing: phaseA.indexOf('You are playing Test Fighter') !== -1,
        phaseB_banner: phaseB.indexOf('now played on another browser') !== -1,
        phaseB_playing: phaseB.indexOf('You are playing Test Fighter') !== -1,
        phaseC_banner: phaseC.indexOf('now played on another browser') !== -1,
        phaseC_playing: phaseC.indexOf('You are playing Test Fighter') !== -1,
        phaseD_banner: phaseD.indexOf('now played on another browser') !== -1,
        phaseD_playing: phaseD.indexOf('You are playing Test Fighter') !== -1,
      });
      break;
    }
    case 'route-parse': {
      // routeParse is a pure function: every hash maps to a route.
      // On main the function does not exist, so the sentinel
      // 'MISSING' is stashed and the expected JSON mismatches.
      var parsed = s.runInCtx('(function(){ if (typeof routeParse !== "function") return "MISSING"; var out = {}; out.roster = routeParse("#/roster").view; out.character = routeParse("#/character/abc").view; out.charId = routeParse("#/character/abc").id; out.dm = routeParse("#/dm").view; out.map = routeParse("#/map").view; out.ref = routeParse("#/ref").view; out.empty = routeParse("").view; out.bogus = routeParse("#/bogus").view; out.charEmpty = routeParse("#/character/").view; out.encoded = routeParse("#/character/a%20b").id; return JSON.stringify(out); })()');
      setRouteCase(s, { parse: parsed });
      break;
    }
    case 'route-nav-updates-hash': {
      // Every navigation updates the hash: the sheet opened by the
      // fixture, then Maps, back to the roster, DM combat, back.
      // On main the hash never moves ('' throughout), so every
      // comparison fails. Wait for the party init first, so the
      // hashchange steps below run against settled state.
      await waitFor(function () { return s.runInCtx('window.__partyLoadState') === 'ready' ? true : null; }, 5000, 'party init to settle');
      var fighterId = s.T.state.characters[0].id;
      setRouteCase(s, { sheetHashOk: s.runInCtx('location.hash') === '#/character/' + fighterId });
      await openMapFor(s, {});
      setRouteCase(s, { mapHashOk: s.runInCtx('location.hash') === '#/map' });
      s.clickById('mapBack');
      setRouteCase(s, { rosterHashOk: s.runInCtx('location.hash') === '#/roster' });
      s.clickById('btnDmCombat');
      setRouteCase(s, { dmHashOk: s.runInCtx('location.hash') === '#/dm' });
      s.clickById('dmBack');
      setRouteCase(s, { rosterHashOk2: s.runInCtx('location.hash') === '#/roster' });
      break;
    }
    case 'route-hashchange-applies': {
      // Back/forward: setting the hash must drive the view. On main
      // nothing listens for hashchange, so no view ever changes.
      // Wait for the party init first: the bogus-id step must run
      // against settled state, or the pending-load path leaves the
      // hash alone and the reset assertion fails on the fix.
      await waitFor(function () { return s.runInCtx('window.__partyLoadState') === 'ready' ? true : null; }, 5000, 'party init to settle');
      var warlockId = s.T.state.characters[1].id;
      s.runInCtx("location.hash = '#/dm';");
      setRouteCase(s, { dmShown: s.runInCtx("document.getElementById('viewDM').style.display") !== 'none' });
      s.runInCtx("location.hash = '#/map';");
      setRouteCase(s, { mapShown: s.runInCtx("document.getElementById('viewMap').style.display") !== 'none' });
      s.runInCtx("location.hash = '#/ref';");
      setRouteCase(s, {
        refShown: s.runInCtx("document.getElementById('viewRef').style.display") === '',
        rosterHiddenAfterRef: s.runInCtx("document.getElementById('viewRoster').style.display") === 'none',
      });
      s.runInCtx("location.hash = '#/character/" + warlockId + "';");
      setRouteCase(s, {
        sheetShowsWarlock: s.sheetText().indexOf('Test Warlock') !== -1,
        sheetHashOk: s.runInCtx('location.hash') === '#/character/' + warlockId,
        refHiddenAfterCharacter: s.runInCtx("document.getElementById('viewRef').style.display") === 'none',
      });
      s.runInCtx("location.hash = '#/bogus';");
      setRouteCase(s, { rosterAfterBogus: s.runInCtx("document.getElementById('viewRoster').style.display") !== 'none' });
      s.runInCtx("location.hash = '#/character/nope';");
      setRouteCase(s, {
        rosterAfterBadId: s.runInCtx("document.getElementById('viewRoster').style.display") !== 'none',
        hashResetToRoster: s.runInCtx('location.hash') === '#/roster',
      });
      break;
    }
    case 'route-ref-tab-preserved': {
      // Opening the Reference Equipment tab must not flip back to
      // the Spells tab: openReference's own routeSetHash fires a
      // hashchange, and the apply used to re-open the reference with
      // the default 'spells' tab, wiping the equipment buttons (18
      // ref-* cases failed on this). The apply must leave the tab
      // alone, and the hash must still read #/ref.
      s.R.open('equipment');
      var weaponBtns = s.doc.querySelectorAll('[data-addweapon]');
      setRouteCase(s, {
        refHashOk: s.runInCtx('location.hash') === '#/ref',
        equipmentButtonsPresent: weaponBtns.length > 0,
      });
      break;
    }
    case 'route-reload-map': {
      // Cold load at #/map is captured before the fixture in
      // runCase; here the fixture's sheet must have moved the hash
      // in step (renderSheet's wrapper), as any navigation does.
      var fighterId2 = s.T.state.characters[0].id;
      setRouteCase(s, { hashAfterFixtureOk: s.runInCtx('location.hash') === '#/character/' + fighterId2 });
      break;
    }
    case 'route-reload-character': {
      // Cold load at #/character/route-hero-1 is captured before the
      // fixture in runCase; the seeded character must still be
      // reachable by its URL after the fixture loads.
      s.runInCtx("location.hash = '#/character/route-hero-1';");
      setRouteCase(s, {
        seededActive: s.runInCtx('state.activeId') === 'route-hero-1',
        seededSheetShown: s.runInCtx("document.getElementById('viewSheet').style.display") !== 'none',
      });
      break;
    }
    case 'rolls-bad-date': {
      // "Invalid Date" in the shared dice log: the fake cloud holds
      // entries whose `at` is a numeric string and an unparseable
      // string (stored verbatim — the fake cloud does no coercion).
      // The roster's shared log must still render both rolls and
      // never show "Invalid Date". The server-side coercion is
      // verified separately, by curl against live staging.
      await waitFor(function () { return s.runInCtx('rollsInitDone') === true; }, 5000, 'rollsInitDone');
      await sleep(100);
      s.runInCtx('state.activeId=null; renderRoster();');
      break;
    }
    case 'load-example': {
      // Load the example character (Corvum, Tiefling Warlock 5) from
      // the roster's button, the way a player does. His sheet opens
      // with his pre-seeded personal dice log.
      s.runInCtx('loadExampleCharacter();');
      break;
    }
    default:
      throw new Error('unknown action type: ' + a.type);
  }
}

// roll-ability needs the button for the right ability: the header strip
// and the Stats tab both render one per ability, so clickData-style
// selection by attribute value is needed. Handle it here instead of
// clickFirst: re-implemented in runCase via a wrapper.
function doRollAbility(s, c) {
  var a = c.action;
  if ((a.mode || 'normal') !== 'normal') s.setRollMode(a.mode);
  s.seedDice(c.dice || []);
  s.clickData('data-roll-ability', a.key);
}

// ---- Two-browser map case ------------------------------------------------
// A and B are two separate sheet instances sharing one fake cloud (the
// "server"). A moves a token; B must see it after a poll; B must not
// be able to drag A's token. The sheet's own visitor ids are seeded
// distinct per browser, the way two real browsers would have them.
async function runTwoBrowserCase(code, c) {
  var result = { id: c.id, group: c.group, name: c.name, status: 'PASS', failures: [], actual: {} };
  function fail(msg) { result.failures.push(msg); }
  var fc = harness.createFakeCloud();
  var sheetA, sheetB;
  try {
    sheetA = harness.createSheet(code, { fakeCloud: fc, seed: { 'dnd-visitor-id-v1': 'v-browser-a-00000001' } });
    var aFighter = sheetA.loadFixture(c.fixture);
    if (c.party) c.party.forEach(function (p) { sheetA.loadFixture(p); });
    sheetA.T.state.activeId = aFighter.id;
    sheetA.T.renderSheet();

    // A: open the map, claim the Fighter, drag the token to (2,0).
    await waitMapInit(sheetA);
    await openMapFor(sheetA, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
    mapDragToken(sheetA, 0, 20, 20, 100, 20);
    await waitFor(function () {
      var m = fc.store.map;
      return m && m.tokens && m.tokens[0] && m.tokens[0].x === 2 ? true : null;
    }, 5000, 'fake cloud to hold A\'s dragged token');

    // B loads AFTER A's save is on the server, so B's init adopts it.
    sheetB = harness.createSheet(code, { fakeCloud: fc, seed: { 'dnd-visitor-id-v1': 'v-browser-b-00000002' } });
    var bFighter = sheetB.loadFixture(c.fixture);
    if (c.party) c.party.forEach(function (p) { sheetB.loadFixture(p); });
    sheetB.T.state.activeId = bFighter.id;
    sheetB.T.renderSheet();
    await waitMapInit(sheetB);
    await openMapFor(sheetB, { imageUrl: undefined });
    // B's map already has A's tokens (adopted at init); opening the
    // map creates none, so B pushes nothing.
    var bTok0 = sheetB.runInCtx('map').tokens[0] || {};
    if (bTok0.x !== 2 || bTok0.y !== 0) fail('B did not see A\'s move on load: B has token at ' + bTok0.x + ',' + bTok0.y + ', expected 2,0');

    // A drags the same token again, to (4,2); B must see it after a poll.
    mapDragToken(sheetA, 0, 100, 20, 180, 100);
    await waitFor(function () {
      var m = fc.store.map;
      return m && m.tokens && m.tokens[0] && m.tokens[0].x === 4 && m.tokens[0].y === 2 ? true : null;
    }, 5000, 'fake cloud to hold A\'s second drag');
    await sheetB.runInCtx('mapPollNow()');
    var bTok0b = sheetB.runInCtx('map').tokens[0] || {};
    if (bTok0b.x !== 4 || bTok0b.y !== 2) fail('B did not see A\'s second move after a poll: B has token at ' + bTok0b.x + ',' + bTok0b.y + ', expected 4,2');

    // B tries to drag A's token and must be refused.
    stubCanvasRect(sheetB);
    mapDragToken(sheetB, 0, 180, 100, 300, 100);
    var bTok0c = sheetB.runInCtx('map').tokens[0] || {};
    if (bTok0c.x !== 4 || bTok0c.y !== 2) fail('B moved A\'s token: token now at ' + bTok0c.x + ',' + bTok0c.y + ', expected 4,2');
    var bToast = sheetB.getToast();
    if (bToast.indexOf("Can't move that token") === -1) fail('B refusal toast: expected "Can\'t move that token", toast showed ' + JSON.stringify(bToast));

    var cloud = fc.store.map;
    result.actual = {
      bTokenAfterPoll: [bTok0b.x, bTok0b.y],
      cloudToken: cloud && cloud.tokens && cloud.tokens[0] ? [cloud.tokens[0].x, cloud.tokens[0].y] : null,
      cloudRev: cloud ? cloud.rev : null,
      bToast: bToast,
    };
    var e = c.expected || {};
    if (e.mapState) {
      setMapCase(sheetB, {
        cloudX: cloud.tokens[0].x, cloudY: cloud.tokens[0].y, cloudRev: cloud.rev,
      });
      checkMapState(sheetB, e.mapState, result, fail);
    }
    // Divergence guard (review fix 5): see runSyncCase.
    await assertNoUncoveredChanges([sheetA, sheetB].filter(function (s) { return !!s; }), fc, fail);
  } catch (err) {
    result.status = 'ERROR';
    result.failures.push('ERROR performing action: ' + err.message);
    return result;
  } finally {
    if (sheetA) stopSheetTimers(sheetA);
    if (sheetB) stopSheetTimers(sheetB);
  }
  if (result.failures.length) result.status = 'FAIL';
  return result;
}

// ---- Sync-protocol cases -------------------------------------------------
// Two-browser scenarios against the harness fake cloud (ops protocol:
// serverRev/writeId, 409 + rebase, tombstones, first-claim-wins, uid
// dedupe). Each scenario gets its own fresh fake cloud and fresh sheet
// instances; assertions read the server store (fc.store) and each
// browser's adopted state independently, never one browser's word for
// the other's. Expected values live in cases.js as expected.syncState
// and are checked against ctx.actual with getPath, like the map
// cases. Scenarios drive the sheet through its own UI (buttons,
// drags, rolls) wherever a UI path exists; the direct fc.fetch calls
// in the rejection cases are the server contract itself (a claim
// refused without force, a tombstoned re-upsert, a duplicate roll
// uid) — no UI path sends those ops, by design.

function syncSheet(ctx, key, visitorId) {
  var s = harness.createSheet(ctx.code, { fakeCloud: ctx.fc, seed: visitorId ? { 'dnd-visitor-id-v1': visitorId } : undefined, preamble: ctx.fakeAblyPreamble });
  ctx.sheets[key] = s;
  return s;
}

function stopAllSyncTimers(ctx) {
  Object.keys(ctx.sheets).forEach(function (k) { stopSheetTimers(ctx.sheets[k]); });
}

function syncStatus(s) {
  var el = s.doc.getElementById('syncStatus');
  return el ? el.textContent : '';
}

// First browser: load the case fixtures, wait for the party to land
// on the server. A joining browser then adopts the same characters
// (same ids) from the server — the way a second real browser joins.
async function syncFirstBrowser(ctx, key, visitorId) {
  var s = syncSheet(ctx, key, visitorId);
  var c = ctx.c;
  var first = s.loadFixture(c.fixture);
  if (c.party) c.party.forEach(function (p) { s.loadFixture(p); });
  s.T.state.activeId = first.id;
  s.T.renderSheet();
  var want = 1 + (c.party ? c.party.length : 0);
  await waitFor(function () {
    var p = ctx.fc.store.party;
    return p && p.characters.length === want ? true : null;
  }, 8000, 'server party to hold ' + want + ' characters');
  return s;
}

async function syncJoinBrowser(ctx, key, visitorId) {
  var s = syncSheet(ctx, key, visitorId);
  var want = 1 + (ctx.c.party ? ctx.c.party.length : 0);
  await waitFor(function () {
    return s.T.state.characters.length === want ? true : null;
  }, 8000, 'joining browser to adopt ' + want + ' characters');
  return s;
}

// Open a character's sheet from the roster, the way a player does.
// This matters: bindSheet closes over the character object rendered
// at open time. The merge preserves object identity for unchanged
// characters and re-renders the sheet when the open character is
// genuinely replaced (see adoptPartyDoc), so a sheet opened before an
// adoption stays bound — but opening fresh is still the honest way to
// simulate a player opening the character.
function syncOpenSheet(s, name) {
  var id = syncCharByName(s, name).id;
  s.runInCtx('state.activeId=null; renderRoster();');
  s.clickData('data-open', id);
}

// Roll an ability check on the sheet's active character (seeded die).
// Fighter str 16 (+3): face 14 totals 17; dex 14 (+2): face 12 totals 14.
function syncRollAbility(s, key, face) {
  s.seedDice([{ sides: 20, face: face }]);
  s.clickData('data-roll-ability', key);
}

function syncCharByName(s, name) {
  var found = null;
  s.T.state.characters.forEach(function (ch) { if (ch.name === name) found = ch; });
  if (!found) throw new Error('party character not found: ' + name);
  return found;
}

function syncServerChars(ctx, name) {
  var p = ctx.fc.store.party;
  if (!p) return null;
  var found = null;
  p.characters.forEach(function (ch) { if (ch.name === name) found = ch; });
  return found;
}

// Change the ruleset through the More-menu picker, the way a player
// does: set the select value and fire its 'change' handlers, so both
// the reference.js handler (state.ruleset + save) and the bindings.js
// handler (close the menu) run. The harness's minimal DOM has no
// dispatchEvent/createEvent, so pick.dispatch('change') is its
// equivalent (the same method el.click() uses).
function syncSetRuleset(s, ruleset) {
  s.runInCtx("(function () { var pick = document.getElementById('rulesetPick'); if (!pick) throw new Error('no rulesetPick'); pick.value = '" + ruleset + "'; pick.dispatch('change'); })()");
}

// Damage a party member from the DM view's Party HP panel, through
// the sheet's own UI. No combat needs to be running: the panel is
// part of renderDM unconditionally.
function syncDmDamage(s, name, amount) {
  openDMView(s);
  var id = partyCharId(s, name);
  s.setInputValue('dmPartyAmt-' + id, amount);
  s.clickData('data-dmparty-dmg', id);
}

// Toggle one condition on a character's Combat tab, through the
// sheet's own UI.
function syncToggleCondition(s, name, cond) {
  syncOpenSheet(s, name);
  s.switchTab('combat');
  s.clickData('data-cond', cond);
}

// R1 — party wipe (SYNC_DESIGN F1): B loads the party (2 chars), A
// joins and adds a third, B edits without polling since. B's flush
// must 409, rebase onto A's character, and retry — not wipe it.
async function syncR1(ctx) {
  var fc = ctx.fc;
  var b = await syncFirstBrowser(ctx, 'B', 'v-browser-b-00000002');
  var a = await syncJoinBrowser(ctx, 'A', 'v-browser-a-00000001');
  // A adds a third character through the roster's + New button.
  a.runInCtx('state.activeId=null; renderRoster();');
  a.clickById('btnAddTop');
  await waitFor(function () {
    var p = fc.store.party;
    return p && p.characters.length === 3 ? true : null;
  }, 8000, 'server party to hold A\'s new character');
  // B rolls on the Fighter it already had (no poll since A's add).
  // Open the sheet fresh first, so the roll lands on the current
  // character object (see syncOpenSheet).
  syncOpenSheet(b, 'Test Fighter');
  syncRollAbility(b, 'str', 15);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length >= 1 && fc.store.party.characters.length === 3 ? true : null;
  }, 8000, 'server party to hold 3 characters with B\'s roll');
  var server = fc.store.party;
  ctx.actual = {
    serverCharCount: server.characters.length,
    serverRev: server.serverRev,
    serverNames: server.characters.map(function (ch) { return ch.name; }).sort().join(','),
    fighterRolls: (syncServerChars(ctx, 'Test Fighter').diceLog || []).length,
    bCharCount: b.T.state.characters.length,
  };
}

// R2 — mover clobbers claim (SYNC_DESIGN F2): A claims the Fighter,
// B joins after the claim landed and moves the Warlock as DM. B's
// flush must not drop A's claim.
async function syncR2(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  await openMapFor(a, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].ownerVisitorId === 'v-browser-a-00000001' ? true : null;
  }, 8000, 'server map to hold A\'s claim');
  var b = syncSheet(ctx, 'B', 'v-browser-b-00000002');
  await waitFor(function () {
    var m = b.runInCtx('map');
    return m && m.tokens && m.tokens.length === 2 ? true : null;
  }, 8000, 'B to adopt A\'s tokens');
  // B has no party of its own, so it adopts A's map and drags the
  // Warlock as DM. (The image URL is already the adopted one, so
  // setting it again is a no-op diff — tokens only render with an
  // image set.)
  await openMapFor(b, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
  mapDragToken(b, 1, 100, 20, 180, 100);
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[1] && m.tokens[1].x === 4 && m.tokens[1].y === 2 ? true : null;
  }, 8000, 'server map to hold B\'s move');
  var server = fc.store.map;
  ctx.actual = {
    serverRev: server.serverRev,
    fighterOwner: server.tokens[0].ownerVisitorId,
    warlockX: server.tokens[1].x, warlockY: server.tokens[1].y,
    bFighterOwner: (b.runInCtx('map').tokens[0] || {}).ownerVisitorId,
  };
}

// R2b — in-flight POST overtaken (SYNC_DESIGN F3): A's move POST is
// held in flight; B's move lands first. A's POST must 409 on landing
// and rebase — the newer write survives and A's move still lands.
async function syncR2b(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  await openMapFor(a, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].ownerVisitorId === 'v-browser-a-00000001' ? true : null;
  }, 8000, 'server map to hold A\'s claim');
  var b = syncSheet(ctx, 'B', 'v-browser-b-00000002');
  await waitFor(function () {
    var m = b.runInCtx('map');
    return m && m.tokens && m.tokens.length === 2 ? true : null;
  }, 8000, 'B to adopt A\'s tokens');
  var postsBefore = fc.posts.map;
  fc.delayNextPost('map', 1500);
  mapDragToken(a, 0, 20, 20, 100, 20); // A moves the Fighter to (2,0)
  await waitFor(function () { return fc.posts.map > postsBefore ? true : null; }, 5000, 'A\'s POST to start');
  // B moves the Warlock while A's POST is still in flight.
  await openMapFor(b, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
  mapDragToken(b, 1, 100, 20, 180, 100);
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].x === 2 && m.tokens[1].x === 4 && m.tokens[1].y === 2 ? true : null;
  }, 10000, 'server map to hold both moves');
  var server = fc.store.map;
  ctx.actual = {
    serverRev: server.serverRev,
    fighterX: server.tokens[0].x, fighterY: server.tokens[0].y,
    warlockX: server.tokens[1].x, warlockY: server.tokens[1].y,
    fighterOwner: server.tokens[0].ownerVisitorId,
  };
}

// R3 — debounce-window loss (SYNC_DESIGN F4): two moves inside one
// 800ms debounce, then a remote write lands and A polls it in before
// its own flush. The second move must survive, and so must the
// remote move.
async function syncR3(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  await openMapFor(a, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].ownerVisitorId === 'v-browser-a-00000001' ? true : null;
  }, 8000, 'server map to hold A\'s claim');
  mapDragToken(a, 0, 20, 20, 100, 20);  // (2,0)
  mapDragToken(a, 0, 100, 20, 140, 20); // (3,0) — same debounce window
  // A remote write lands on the server (another browser moved the
  // Warlock to (5,5)); A polls it in before its own flush fires.
  var m0 = fc.store.map;
  var remote = JSON.parse(JSON.stringify(m0));
  remote.tokens[1].x = 5; remote.tokens[1].y = 5;
  remote.serverRev = m0.serverRev + 1; remote.rev = remote.serverRev;
  remote.writeId = 'w-remote-r3';
  remote.updatedAt = new Date().toISOString();
  fc.store.map = remote;
  await a.runInCtx('mapPollNow()');
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].x === 3 && m.tokens[1].x === 5 && m.tokens[1].y === 5 ? true : null;
  }, 8000, 'server map to hold A\'s second move and the remote move');
  var server = fc.store.map;
  ctx.actual = {
    serverRev: server.serverRev,
    fighterX: server.tokens[0].x, fighterY: server.tokens[0].y,
    warlockX: server.tokens[1].x, warlockY: server.tokens[1].y,
  };
}

// R4 — map init-race (SYNC_DESIGN F5): the map is opened before the
// init GET finishes, against a server that has a deleted (tombstoned)
// Warlock token and a Fighter token owned by someone else. No
// resurrection, no duplicate Fighter token, no write at all.
async function syncR4(ctx) {
  var fc = ctx.fc;
  fc.delayNextGet('map', 800);
  var a = syncSheet(ctx, 'A', 'v-browser-a-00000001');
  var fighter = a.loadFixture(ctx.c.fixture);
  if (ctx.c.party) ctx.c.party.forEach(function (p) { a.loadFixture(p); });
  a.T.state.activeId = fighter.id;
  a.T.renderSheet();
  var warlock = syncCharByName(a, 'Test Warlock');
  // Seed the server while the GET is in flight: the delayed GET reads
  // the store at resolve time, so this doc is what init adopts.
  fc.store.map = {
    version: 1, rev: 1, serverRev: 1, writeId: 'w-seed-r4', updatedAt: new Date().toISOString(), name: 'Live Map',
    map: { image: null, grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true } },
    tokens: [{ id: 'tok-live-fighter', kind: 'character', charId: fighter.id, foeId: null, name: 'Test Fighter', x: 2, y: 2, size: 1, color: '#2e7d32', initials: 'TF', ownerVisitorId: 'v-browser-other-00000009', movedBy: null, hp: { current: 44, max: 44, temp: 0 }, ac: 16, conditions: [], visible: true }],
    deletedTokens: [warlock.id], ruler: null,
    dm: { visitorId: null, claimedAt: null },
    fog: { enabled: false, revealed: [] },
    combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false },
    templates: [], pings: [], blobConfigured: true,
  };
  // Open the map BEFORE init completes: the F5 gate must create no
  // tokens from the stale local copy. (No image: assertions read the
  // map data, not the canvas. No DM toggle either: mapSetDm mutates
  // the shared map, and this case asserts no write happened at all.)
  await openMapFor(a, { noWait: true });
  await waitFor(function () { return a.runInCtx('mapInitDone') === true; }, 5000, 'map init to complete');
  await sleep(1500); // let any post-init flush settle
  var sheetMap = a.runInCtx('map');
  var server = fc.store.map;
  ctx.actual = {
    sheetTokenCount: sheetMap.tokens.length,
    sheetTokenIsFighter: sheetMap.tokens.length === 1 && sheetMap.tokens[0].charId === fighter.id,
    sheetFighterX: (sheetMap.tokens[0] || {}).x, sheetFighterY: (sheetMap.tokens[0] || {}).y,
    sheetFighterOwner: (sheetMap.tokens[0] || {}).ownerVisitorId,
    sheetHasWarlock: sheetMap.tokens.some(function (t) { return t.charId === warlock.id; }),
    serverTokenCount: server.tokens.length,
    serverDeletedHasWarlock: (server.deletedTokens || []).indexOf(warlock.id) !== -1,
    mapPosts: fc.posts.map,
  };
}

// R5 — two legitimate combat writers (SYNC_DESIGN F6): A starts
// combat and adds a foe; B polls, then rolls initiative for the
// Fighter. Both entries survive in the server combat doc.
async function syncR5(ctx) {
  var fc = ctx.fc;
  var b = await syncFirstBrowser(ctx, 'B', 'v-browser-b-00000002');
  var a = await syncJoinBrowser(ctx, 'A', 'v-browser-a-00000001');
  openDMView(a);
  a.clickById('dmStart');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.active ? true : null;
  }, 8000, 'server combat to start');
  a.setInputValue('dmFoeName', 'Goblin');
  a.setInputValue('dmFoeInit', '12');
  a.setInputValue('dmFoeHp', '30');
  a.clickById('dmFoeAdd');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.entries && cb.entries.some(function (e) { return e.name === 'Goblin'; }) ? true : null;
  }, 8000, 'server combat to hold the Goblin');
  // B polls the live combat, then rolls initiative for the Fighter.
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () {
    return b.runInCtx('combat.active') === true &&
      b.runInCtx('combat.entries').some(function (e) { return e.name === 'Goblin'; }) ? true : null;
  }, 8000, 'B to adopt the live combat');
  var fighterId = syncCharByName(b, 'Test Fighter').id;
  b.runInCtx('state.activeId = "' + fighterId + '"; renderSheet();');
  b.switchTab('combat');
  b.seedDice([{ sides: 20, face: 14 }]);
  b.clickById('initRollNow');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.entries && cb.entries.some(function (e) { return e.charId === fighterId; }) ? true : null;
  }, 8000, 'server combat to hold the Fighter\'s initiative');
  // A polls and converges too.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () {
    return a.runInCtx('combat.entries').some(function (e) { return e.charId === fighterId; }) ? true : null;
  }, 8000, 'A to see the Fighter\'s initiative');
  var server = fc.store.combat;
  ctx.actual = {
    serverRev: server.serverRev,
    serverEntries: server.entries.map(function (e) { return e.name; }).sort().join(','),
    aEntries: a.runInCtx('combat.entries').map(function (e) { return e.name; }).sort().join(','),
    bEntries: b.runInCtx('combat.entries').map(function (e) { return e.name; }).sort().join(','),
  };
}

// R6 — offline-then-online (SYNC_DESIGN F8/I6): mutations made while
// the party store 500s must queue, show "Not saved to cloud —
// retrying", and land once the store is back.
async function syncR6(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var postsBefore = fc.posts.party;
  fc.setFailPost('party', true);
  // Open the sheet fresh first, so the rolls land on the current
  // character object (see syncOpenSheet).
  syncOpenSheet(a, 'Test Fighter');
  syncRollAbility(a, 'str', 15);
  await waitFor(function () {
    return syncStatus(a).indexOf('Not saved to cloud') !== -1 ? true : null;
  }, 8000, 'sheet to show the retrying state');
  // A second mutation while still offline: it must queue too.
  syncRollAbility(a, 'dex', 12);
  await waitFor(function () {
    return fc.posts.party >= postsBefore + 2 ? true : null;
  }, 8000, 'both failed flushes to be attempted');
  await sleep(300);
  var rollsBefore = (syncServerChars(ctx, 'Test Fighter').diceLog || []).length;
  // The store recovers: the retry loop must land both mutations.
  fc.setFailPost('party', false);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 2 ? true : null;
  }, 10000, 'server party to hold both queued rolls');
  await waitFor(function () {
    return syncStatus(a).indexOf('Saved to cloud') !== -1 ? true : null;
  }, 5000, 'status to show saved');
  ctx.actual = {
    rollsBeforeRecovery: rollsBefore,
    serverRolls: (syncServerChars(ctx, 'Test Fighter').diceLog || []).length,
    statusSaved: syncStatus(a).indexOf('Saved to cloud') !== -1,
  };
}

// R7 — tab closed mid-write (SYNC_DESIGN F9): a mutation made inside
// the 800ms debounce, flushed at once via window.DND_SYNC
// .flushBeacon() (the beforeunload path), must reach the server.
async function syncR7(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var postsBefore = fc.posts.party;
  // Open the sheet fresh first, so the roll lands on the current
  // character object (see syncOpenSheet).
  syncOpenSheet(a, 'Test Fighter');
  syncRollAbility(a, 'str', 15);
  // "Close the tab" now, well before the debounce fires.
  a.runInCtx('window.DND_SYNC.flushBeacon()');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 1 ? true : null;
  }, 5000, 'server party to hold the beaconed roll');
  ctx.actual = {
    beaconPosts: fc.posts.party - postsBefore,
    serverRolls: (syncServerChars(ctx, 'Test Fighter').diceLog || []).length,
    serverRev: fc.store.party.serverRev,
  };
}

// Version-check polling (SYNC_PROTOCOL §4): with revs unchanged, a
// tick reads /api/versions and fetches NO document; when one doc's
// rev moves, ONLY that doc is fetched.
async function syncVersionPoll(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  // Drive ticks by hand: stop the poller so no background tick moves
  // the counts under the assertions.
  a.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(100);
  var base = { versions: fc.calls.versions, party: fc.calls.party, combat: fc.calls.combat, map: fc.calls.map, rolls: fc.calls.rolls };
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () { return fc.calls.versions > base.versions ? true : null; }, 5000, 'versions to be read');
  await sleep(100);
  var afterTick1 = { versions: fc.calls.versions, party: fc.calls.party, combat: fc.calls.combat, map: fc.calls.map, rolls: fc.calls.rolls };
  // Only the map moves on the server now (a Fighter token appears).
  var fighter = syncCharByName(a, 'Test Fighter');
  fc.store.map = {
    version: 1, rev: 1, serverRev: 1, writeId: 'w-ver-1', updatedAt: new Date().toISOString(), name: '',
    map: { image: null, grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true } },
    tokens: [{ id: 'tok-ver-fighter', kind: 'character', charId: fighter.id, foeId: null, name: 'Test Fighter', x: 2, y: 2, size: 1, color: '#2e7d32', initials: 'TF', ownerVisitorId: null, movedBy: null, hp: { current: 44, max: 44, temp: 0 }, ac: 16, conditions: [], visible: true }],
    deletedTokens: [], ruler: null,
    dm: { visitorId: null, claimedAt: null },
    fog: { enabled: false, revealed: [] },
    combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false },
    templates: [], pings: [], blobConfigured: true,
  };
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () { return fc.calls.map > afterTick1.map ? true : null; }, 5000, 'map to be fetched');
  await sleep(100);
  var afterTick2 = { versions: fc.calls.versions, party: fc.calls.party, combat: fc.calls.combat, map: fc.calls.map, rolls: fc.calls.rolls };
  ctx.actual = {
    tick1Versions: afterTick1.versions - base.versions,
    tick1Party: afterTick1.party - base.party,
    tick1Combat: afterTick1.combat - base.combat,
    tick1Map: afterTick1.map - base.map,
    tick1Rolls: afterTick1.rolls - base.rolls,
    tick2Versions: afterTick2.versions - afterTick1.versions,
    tick2Party: afterTick2.party - afterTick1.party,
    tick2Combat: afterTick2.combat - afterTick1.combat,
    tick2Map: afterTick2.map - afterTick1.map,
    tick2Rolls: afterTick2.rolls - afterTick1.rolls,
    adoptedTokens: (a.runInCtx('map').tokens || []).length,
  };
}

// Diff round-trips: a map write and a roll append are adopted exactly
// as the server returns them (serverRev + writeId match).
async function syncDiffRoundtrip(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  await openMapFor(a, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
  mapDragToken(a, 0, 20, 20, 100, 20);
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].x === 2 ? true : null;
  }, 8000, 'server map to hold the drag');
  var serverMap = fc.store.map;
  // Open the sheet fresh first, so the roll lands on the current
  // character object (see syncOpenSheet).
  syncOpenSheet(a, 'Test Fighter');
  syncRollAbility(a, 'str', 14);
  await waitFor(function () {
    var r = fc.store.rolls;
    return r && r.entries && r.entries.length === 1 ? true : null;
  }, 8000, 'server rolls to hold the roll');
  // The server applied the append synchronously; the client's adopt
  // runs on the response microtasks, so wait for the client to hold
  // the same rev + writeId before reading them.
  await waitFor(function () {
    var r = fc.store.rolls;
    return r && a.runInCtx('rollsServerRev') === r.serverRev && a.runInCtx('rollsWriteId') === r.writeId ? true : null;
  }, 5000, 'client to adopt the roll');
  var serverRolls = fc.store.rolls;
  ctx.actual = {
    serverMapRev: serverMap.serverRev,
    mapRevMatch: a.runInCtx('mapServerRev') === serverMap.serverRev,
    mapWriteIdMatch: a.runInCtx('mapWriteId') === serverMap.writeId,
    serverRollsRev: serverRolls.serverRev,
    rollsRevMatch: a.runInCtx('rollsServerRev') === serverRolls.serverRev,
    rollsWriteIdMatch: a.runInCtx('rollsWriteId') === serverRolls.writeId,
    rollsEntries: serverRolls.entries.length,
    rollsChar: (serverRolls.entries[0] || {}).charName,
    rollsTotal: (serverRolls.entries[0] || {}).total,
  };
}

// Delete vs. edit (SYNC_DESIGN §10.11): B deletes the Warlock while
// A still holds it; A's edit of the deleted character must 409,
// adopt the tombstone, and drop the Warlock — never re-upsert it. A
// direct re-upsert of the tombstoned id is then rejected.
async function syncDeleteTombstone(ctx) {
  var fc = ctx.fc;
  var b = await syncFirstBrowser(ctx, 'B', 'v-browser-b-00000002');
  var a = await syncJoinBrowser(ctx, 'A', 'v-browser-a-00000001');
  var warlockId = syncCharByName(b, 'Test Warlock').id;
  var warlockObj = JSON.parse(JSON.stringify(syncCharByName(b, 'Test Warlock')));
  b.runInCtx('state.activeId=null; renderRoster();');
  b.clickData('data-del', warlockId);
  b.clickData('data-mbtn', '1'); // "Delete character" in the confirm modal
  await waitFor(function () {
    var p = fc.store.party;
    return p && p.characters.length === 1 && (p.deletedCharacters || []).indexOf(warlockId) !== -1 ? true : null;
  }, 8000, 'server party to tombstone the Warlock');
  // A still holds the Warlock locally and rolls on it.
  a.runInCtx('state.activeId = "' + warlockId + '"; renderSheet();');
  syncRollAbility(a, 'str', 15);
  await waitFor(function () {
    return a.T.state.characters.length === 1 ? true : null;
  }, 8000, 'A to drop the deleted Warlock');
  await sleep(300);
  var baseRev = fc.store.party.serverRev;
  var res = await fc.fetch('/api/party', { method: 'POST', body: JSON.stringify({ baseRev: baseRev, ops: [{ op: 'upsertCharacter', character: warlockObj }] }) });
  var j = await res.json();
  ctx.actual = {
    serverCharCount: fc.store.party.characters.length,
    serverHasWarlock: fc.store.party.characters.some(function (ch) { return ch.id === warlockId; }),
    aCharCount: a.T.state.characters.length,
    reupsertOk: j.ok === true,
    reupsertRejected: (j.rejected || []).some(function (r) { return r.reason === 'tombstoned'; }),
    reupsertServerRev: fc.store.party.serverRev,
  };
}

// Map claim, first-claim-wins (SYNC_PROTOCOL §2): a claim by B on a
// token A holds is rejected ("claimed") unless force is set — the
// Take-over path.
async function syncClaimRejected(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  await openMapFor(a, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].ownerVisitorId === 'v-browser-a-00000001' ? true : null;
  }, 8000, 'server map to hold A\'s claim');
  var tokenId = fc.store.map.tokens[0].id;
  var res1 = await fc.fetch('/api/map', { method: 'POST', body: JSON.stringify({ baseRev: fc.store.map.serverRev, ops: [{ op: 'claimToken', tokenId: tokenId, ownerVisitorId: 'v-browser-b-00000002' }] }) });
  var j1 = await res1.json();
  var plainOwner = fc.store.map.tokens[0].ownerVisitorId;
  var plainRev = fc.store.map.serverRev;
  var res2 = await fc.fetch('/api/map', { method: 'POST', body: JSON.stringify({ baseRev: fc.store.map.serverRev, ops: [{ op: 'claimToken', tokenId: tokenId, ownerVisitorId: 'v-browser-b-00000002', force: true }] }) });
  var j2 = await res2.json();
  ctx.actual = {
    plainRejected: (j1.rejected || []).some(function (r) { return r.reason === 'claimed'; }),
    plainOwner: plainOwner,
    plainRev: plainRev,
    forceApplied: (j2.applied || []).indexOf('claimToken') !== -1,
    forceOwner: fc.store.map.tokens[0].ownerVisitorId,
    forceRev: fc.store.map.serverRev,
  };
}

// Rolls — shared dice log (SYNC_PROTOCOL §6): A rolls, the roll lands
// in the server log and in B's roster panel after a poll; the DM
// hides the log and B's roster hides it while the DM view still
// shows it.
async function syncRollsShared(ctx) {
  var fc = ctx.fc;
  var b = await syncFirstBrowser(ctx, 'B', 'v-browser-b-00000002');
  var a = await syncJoinBrowser(ctx, 'A', 'v-browser-a-00000001');
  var fighterId = syncCharByName(a, 'Test Fighter').id;
  a.runInCtx('state.activeId = "' + fighterId + '"; renderSheet();');
  a.seedDice([{ sides: 20, face: 14 }]);
  a.clickData('data-roll-ability', 'str'); // "Strength check", 14 + 3 = 17
  await waitFor(function () {
    var r = fc.store.rolls;
    return r && r.entries && r.entries.length === 1 ? true : null;
  }, 8000, 'server rolls to hold A\'s roll');
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () {
    return b.runInCtx('window.DND_ROLLS.entries().length') === 1 ? true : null;
  }, 8000, 'B to adopt the shared roll');
  b.runInCtx('state.activeId=null; renderRoster();');
  var bRoster = b.rosterText();
  // The DM hides the log from the DM view.
  openDMView(a);
  a.clickById('dmRollsHideBtn');
  await waitFor(function () {
    return fc.store.rolls && fc.store.rolls.hidden === true ? true : null;
  }, 8000, 'server rolls to be hidden');
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () {
    return b.runInCtx('window.DND_ROLLS.isHidden()') === true ? true : null;
  }, 8000, 'B to adopt the hidden flag');
  b.runInCtx('state.activeId=null; renderRoster();');
  var bRosterHidden = b.rosterText();
  var aDm = a.dmText();
  ctx.actual = {
    serverRolls: fc.store.rolls.entries.length,
    serverRollChar: (fc.store.rolls.entries[0] || {}).charName,
    serverRollTotal: (fc.store.rolls.entries[0] || {}).total,
    bSawRoll: bRoster.indexOf('Strength check') !== -1,
    bHiddenNote: bRosterHidden.indexOf('Hidden by the DM') !== -1,
    bHiddenHidesRoll: bRosterHidden.indexOf('Strength check') === -1,
    dmStillSeesRoll: aDm.indexOf('Strength check') !== -1,
    dmToggleShows: aDm.indexOf('Show party dice log') !== -1,
  };
}

// Rolls — uid dedupe (SYNC_PROTOCOL §2): the same roll uid appended
// twice lands once.
async function syncRollsDedupe(ctx) {
  var fc = ctx.fc;
  await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var entry = { uid: 'u-dedupe-1', visitorId: 'v-browser-a-00000001', charName: 'Test Fighter', label: 'Strength check', total: 17, detail: 'd20 14 + 3', kind: '', at: new Date().toISOString() };
  var baseRev0 = fc.store.rolls ? fc.store.rolls.serverRev : 0;
  var res1 = await fc.fetch('/api/rolls', { method: 'POST', body: JSON.stringify({ baseRev: baseRev0, ops: [{ op: 'append', entry: entry }] }) });
  var j1 = await res1.json();
  var rev1 = fc.store.rolls.serverRev;
  var res2 = await fc.fetch('/api/rolls', { method: 'POST', body: JSON.stringify({ baseRev: rev1, ops: [{ op: 'append', entry: entry }] }) });
  var j2 = await res2.json();
  ctx.actual = {
    firstApplied: (j1.applied || []).indexOf('append') !== -1,
    firstRev: rev1,
    entriesAfterFirst: fc.store.rolls.entries.length,
    secondRejected: (j2.rejected || []).some(function (r) { return r.reason === 'duplicate'; }),
    entriesAfterSecond: fc.store.rolls.entries.length,
    secondRev: fc.store.rolls.serverRev,
  };
}

// Orphaned bindings after adoption (regression for the 29 Nov orphan
// bug): a roll, its flush, and the flush's own adopt used to replace
// state.characters with clones, orphaning the open sheet — the next
// roll mutated the detached object, the flush diffed the new clones,
// found nothing, and the roll was silently lost (toast shown, log
// unchanged). The merge now preserves object identity for unchanged
// characters, so the second roll must land with no re-open in between.
async function syncOrphanAfterAdopt(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  syncOpenSheet(a, 'Test Fighter');
  syncRollAbility(a, 'str', 15);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 1 ? true : null;
  }, 8000, 'server party to hold roll 1');
  await sleep(300); // let the flush's adopt settle
  // Roll 2, no re-render and no re-open in between.
  syncRollAbility(a, 'dex', 12);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 2 ? true : null;
  }, 8000, 'server party to hold roll 2');
  ctx.actual = {
    serverRolls: (syncServerChars(ctx, 'Test Fighter').diceLog || []).length,
    localRolls: (syncCharByName(a, 'Test Fighter').diceLog || []).length,
    serverRev: fc.store.party.serverRev,
  };
}

// Feature Use / +1 back / Use at human pace (Paul's bug, 4 Dec 2026):
// the second Use must spend a use. Unlike the UI case (which only
// drives the local handlers), this runs the real flush + adopt
// between clicks: each click's flush lands on the fake-cloud server
// before the next click, so a merge/prune/drain fault in that
// sequence shows up in the server state, not just the local one.
async function syncFeatureUseRestoreUse(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  syncOpenSheet(a, 'Test Fighter');
  a.switchTab('features');
  a.clickData('data-featureuse', '0');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.limitedFeatures && f.limitedFeatures[0] && f.limitedFeatures[0].used === 1 ? true : null;
  }, 8000, 'server Rage to reach 1 used after the first Use');
  a.clickData('data-featurerestore', '0');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.limitedFeatures && f.limitedFeatures[0] && f.limitedFeatures[0].used === 0 ? true : null;
  }, 8000, 'server Rage to return to 0 used after +1 back');
  await sleep(300); // let the restore's adopt settle
  a.clickData('data-featureuse', '0');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.limitedFeatures && f.limitedFeatures[0] && f.limitedFeatures[0].used === 1 ? true : null;
  }, 8000, 'server Rage to reach 1 used after the second Use');
  await sleep(300); // let the second Use's adopt settle
  var serverF = syncServerChars(ctx, 'Test Fighter');
  var localF = syncCharByName(a, 'Test Fighter');
  ctx.actual = {
    serverUsed: serverF.limitedFeatures[0].used,
    localUsed: localF.limitedFeatures[0].used,
    serverRev: fc.store.party.serverRev,
  };
}

// Rapid-click variant of the same bug: all three clicks land inside
// one 800ms debounce window, so one batch [Use, Restore, Use] is
// flushed and adopted together. The human-pace scenario above covers
// separate flushes; this covers the single-batch path.
async function syncFeatureUseRestoreUseRapid(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  syncOpenSheet(a, 'Test Fighter');
  a.switchTab('features');
  a.clickData('data-featureuse', '0');
  a.clickData('data-featurerestore', '0');
  a.clickData('data-featureuse', '0');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.limitedFeatures && f.limitedFeatures[0] && f.limitedFeatures[0].used === 1 ? true : null;
  }, 8000, 'server Rage to reach 1 used after the rapid Use/Restore/Use');
  await sleep(300); // let the batch's adopt settle
  var serverF = syncServerChars(ctx, 'Test Fighter');
  var localF = syncCharByName(a, 'Test Fighter');
  ctx.actual = {
    serverUsed: serverF.limitedFeatures[0].used,
    localUsed: localF.limitedFeatures[0].used,
    serverRev: fc.store.party.serverRev,
  };
}

// Feature-details backfill regression (review of PR #33, 13 Dec 2026):
// the old ensureShape backfill gave pre-existing limitedFeatures
// entries description:"", so the local character differed from the raw
// server doc and mergePartyChar treated limitedFeatures as locally
// changed — another browser's Use never arrived. The server doc here
// is the live shape (entries predate the description field), seeded
// raw: a seeder browser writes the fixture, the doc is rewritten
// without descriptions, then a fresh browser joins — its first adopt
// keeps the raw doc as the baseline while ensureShape shapes the
// local copy. A remote Use (old-code writer, still no description)
// must then arrive locally.
// Feature-details backfill regression (review of PR #33, 13 Dec 2026),
// the review's own repro at the merge level: adopted is the raw server
// doc (entries predate the description field), the server holds
// another browser's Use (used:1, still no description), and the local
// copy went through the real ensureShape. On the pre-fix tree
// ensureShape backfills description:"", so mergeParty treats
// limitedFeatures as locally changed and keeps used:0 (and diffParty
// emits a spurious updateCharacter). On the fixed tree ensureShape
// adds nothing, the remote Use arrives, and no update is emitted.
//
// NOTE: this is deliberately a function-level case, not a two-browser
// one. In a live two-browser run the first adopt shapes the fetched
// doc's entries in place (ensureShape shares the limitedFeatures
// array with the server doc), which contaminates the adopted baseline
// to match local and masks the divergence -- so a two-browser case
// passes on both trees. The divergence the review found is real at
// the merge level, and this case pins it there.
async function syncFeatureUseRemoteArrivesNoDescription(ctx) {
  var F = convergence.loadSyncDiff(ctx.code);
  var s = syncSheet(ctx, 'A', 'v-browser-a-00000001');
  // A complete character from the sheet's own factory, so ensureShape
  // is a no-op on it except for the description backfill under test:
  // the adopted/server docs hold the raw entry (no description), the
  // server has another browser's Use (used:1, still no description).
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  var base = s.T.newCharacter('Test Fighter');
  base.id = 'c-fighter'; base.level = 3;
  base.hp = { current: 44, max: 44, temp: 0 };
  base.limitedFeatures = [{ id: 'lf-rage', name: 'Rage', max: 3, used: 0, recharge: 'long' }];
  var adopted = { characters: [clone(base)], deletedCharacters: [], ruleset: '5e2014' };
  var serverChar = clone(base); serverChar.limitedFeatures[0].used = 1;
  var server = { characters: [serverChar], deletedCharacters: [], ruleset: '5e2014' };
  // The local copy through the REAL ensureShape from the tree under test.
  var localChar = s.T.ensureShape(clone(base));
  // Diff first: mergeParty mutates the local character in place.
  var diff = F.diffParty(adopted, [localChar], '5e2014');
  var merged = F.mergeParty(adopted, server, [localChar], {}, []);
  var spurious = diff.ops.some(function (o) {
    return o.op === 'updateCharacter' && o.fields && ('limitedFeatures' in o.fields);
  });
  ctx.actual = {
    mergedUsed: merged[0].limitedFeatures[0].used,
    spuriousUpdate: spurious,
  };
}

// Re-bind on a genuine remote edit: B rolls on the Fighter A is
// viewing. A's next poll adopts the changed character, which replaces
// the open sheet's object — adoptPartyDoc must re-render (re-bind) and
// say so, and A's next roll must land on the fresh bindings. (The
// fight starts first, so the party poll is live; A opens the sheet
// while the fight runs, the way a player would.)
async function syncRebindRemoteEdit(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  // A fight makes the party poll live, so A's tick fetches B's edit.
  openDMView(a);
  a.clickById('dmStart');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.active ? true : null;
  }, 8000, 'server combat to start');
  // A opens the Fighter's sheet while the fight runs.
  syncOpenSheet(a, 'Test Fighter');
  // B edits the Fighter A is viewing.
  syncOpenSheet(b, 'Test Fighter');
  syncRollAbility(b, 'str', 15);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 1 ? true : null;
  }, 8000, 'server party to hold B\'s roll');
  // A polls, adopts the changed Fighter, and must re-bind its sheet.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () {
    var f = syncCharByName(a, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 1 ? true : null;
  }, 8000, 'A to adopt B\'s roll');
  var refreshedToast = (a.getToast() || '').indexOf('updated on another browser') !== -1;
  // A's next roll, no re-open in between: it must land.
  syncRollAbility(a, 'dex', 12);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 2 ? true : null;
  }, 8000, 'server party to hold A\'s roll after the re-bind');
  ctx.actual = {
    serverRolls: (syncServerChars(ctx, 'Test Fighter').diceLog || []).length,
    aLocalRolls: (syncCharByName(a, 'Test Fighter').diceLog || []).length,
    serverRev: fc.store.party.serverRev,
    refreshedToast: refreshedToast,
  };
}

// Toast misfire (Paul, 4 Dec 2026): single browser A does an OWN
// HP edit on the open Fighter. The flush adopt must not toast and must
// keep the open character object. The probe also reports the first
// JSON difference between the local and server copies, so a failure
// names the mechanism (key order, server normalisation, log entry).
// Toast visibility is measured by the toast element's class ('toast
// show' = visible), NOT its text: getToast() reads textContent, which
// keeps the last toast's text long after it auto-hides (3.4s).
function firstJsonDiffKey(local, server) {
  var lj = JSON.stringify(local), sj = JSON.stringify(server);
  if (lj === sj) return 'same';
  var lk = Object.keys(local), sk = Object.keys(server);
  if (lk.join(',') !== sk.join(',')) {
    var sameSet = lk.length === sk.length && lk.every(function (k) { return sk.indexOf(k) !== -1; });
    if (sameSet) return 'ORDER-ONLY top-level';
  }
  for (var i = 0; i < lk.length; i++) {
    if (JSON.stringify(local[lk[i]]) !== JSON.stringify(server[lk[i]])) return lk[i];
  }
  return 'ORDER-ONLY nested?';
}
function toastVisible(s) {
  // A VISIBLE "Sheet refreshed" toast: the element's class ('toast
  // show') AND its text. Text alone is not enough — getToast() keeps
  // the last toast's text after it auto-hides, and the text alone
  // cannot tell a refresh toast from a roll toast (logRoll toasts
  // every roll/cast, e.g. 'Eldritch Blast (cantrip)', for 3.4s).
  try {
    var cls = s.runInCtx("document.getElementById('toast').className") || '';
    if (cls.indexOf('show') === -1) return false;
    return (s.getToast() || '').indexOf('Sheet refreshed') === 0;
  } catch (e) { return null; }
}
/* Reorder an object the way Postgres jsonb stores it: keys sorted
   by length, then bytewise, recursively. The fake cloud preserves
   whatever key order the stored doc has (its reads are JSON
   round-trips of the stored object), so reordering the stored doc
   in place makes the browsers adopt a Postgres-shaped doc — the
   only way to exercise the key-order class in the suite, because
   pg-mem does NOT reorder keys. Used by the toast key-order cases
   below. Returns the reordered value (objects are rebuilt; arrays
   keep their order). */
function reorderKeysJsonb(value) {
  if (Array.isArray(value)) return value.map(reorderKeysJsonb);
  if (value && typeof value === 'object') {
    var out = {};
    Object.keys(value).sort(function (a, b) {
      return (a.length - b.length) || (a < b ? -1 : a > b ? 1 : 0);
    }).forEach(function (k) { out[k] = reorderKeysJsonb(value[k]); });
    return out;
  }
  return value;
}
function reorderStoredPartyJsonb(ctx) {
  var p = ctx.fc.store.party;
  if (!p) return;
  var reordered = reorderKeysJsonb(p);
  Object.keys(p).forEach(function (k) { delete p[k]; });
  Object.keys(reordered).forEach(function (k) { p[k] = reordered[k]; });
}
async function syncToastNoRefreshOnOwnWrites(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(4000);
  var visibleBefore = toastVisible(a);
  var textBefore = a.getToast();
  a.runInCtx('window.__probeBefore = activeChar();');
  syncOpenSheet(a, 'Test Fighter');
  a.switchTab('combat');
  a.setInputValue('hpAmtC', 5);
  a.clickById('hpDamageC');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 39 ? true : null;
  }, 8000, 'server party to hold A\'s damage (Fighter 39 HP)');
  await sleep(500);
  var localF = syncCharByName(a, 'Test Fighter');
  var serverF = syncServerChars(ctx, 'Test Fighter');
  var ownHpActual = {
    visibleBefore: visibleBefore,
    textBeforeHasRefresh: (textBefore || '').indexOf('Sheet refreshed') === 0,
    visibleAfterOwnEdit: toastVisible(a),
    textAfterHasRefresh: (a.getToast() || '').indexOf('Sheet refreshed') === 0,
    identityKept: a.runInCtx('window.__probeBefore === activeChar()'),
    diffKey: firstJsonDiffKey(localF, serverF),
    aHp: (localF.hp || {}).current,
    serverHp: (serverF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
  // Phase 2 (cast): the Warlock casts a cantrip (local-only "—" entry)
  // and a levelled spell (slot spend -> flush). The cast announcements
  // never reach the server, so the local Warlock differs from the
  // server copy by its diceLog alone — does the flush adopt replace
  // the open character and toast?
  await sleep(4000);
  a.runInCtx('window.__probeWarlock = null;');
  syncOpenSheet(a, 'Test Warlock');
  a.runInCtx('window.__probeWarlock = activeChar();');
  a.switchTab('spells');
  a.clickData('data-cast', '0'); // Eldritch Blast (cantrip)
  a.clickData('data-cast', '2'); // Hunger of Hadar (level 3, slot spend)
  try {
    await waitFor(function () {
      var w = syncServerChars(ctx, 'Test Warlock');
      return w && w.spellSlots && w.spellSlots['3'] && w.spellSlots['3'].used === 2 ? true : null;
    }, 8000, 'server Warlock to hold the slot spend');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(500);
  var localW = syncCharByName(a, 'Test Warlock');
  var serverW = syncServerChars(ctx, 'Test Warlock');
  ctx.actual = ownHpActual;
  ctx.actual.visibleAfterCast = toastVisible(a);
  ctx.actual.identityKeptWarlock = a.runInCtx('window.__probeWarlock === activeChar()');
  ctx.actual.warlockDiffKey = firstJsonDiffKey(localW, serverW);
  ctx.actual.aLocalLog = (localW.diceLog || []).length;
  ctx.actual.serverLog = (serverW.diceLog || []).length;
  ctx.actual.serverSlots3Used = ((serverW.spellSlots || {})['3'] || {}).used;
  ctx.actual.serverRev = fc.store.party ? fc.store.party.serverRev : null;
  // Phase 3 (persistence): the cast announcements stay in the local
  // log, so does a LATER own HP edit on the Warlock also toast? The
  // log is poisoned until the entries age out (cap 60) — if so, the
  // toast fires on essentially every action after a cast.
  await sleep(4000);
  a.runInCtx('window.__probeWarlock2 = activeChar();');
  a.switchTab('combat');
  a.setInputValue('hpAmtC', 5);
  a.clickById('hpDamageC');
  await waitFor(function () {
    var p = fc.store.party;
    return p && p.serverRev === 4 ? true : null;
  }, 8000, 'server party to reach rev 4 after the post-cast damage');
  await sleep(500);
  ctx.actual.visibleAfterPostCastHp = toastVisible(a);
  ctx.actual.identityKeptWarlock2 = a.runInCtx('window.__probeWarlock2 === activeChar()');
  ctx.actual.warlockTemp = ((syncCharByName(a, 'Test Warlock').hp) || {}).temp;
  ctx.actual.serverRev = fc.store.party ? fc.store.party.serverRev : null;
}

// Toast key-order regression (Postgres jsonb, 6 Dec 2026): the stored
// party doc's keys are reordered the way Postgres jsonb stores them
// (by length, then bytewise), so the server doc is value-identical
// to the local copy but stringifies differently. A single browser's
// OWN first damage edit must not toast and must keep the open
// character object. Fails on the pre-fix tree: the flush-response
// adopt sees local (code order) vs server (jsonb order) as different,
// replaces the open character with a server clone, and toasts
// (visibleAfterOwnEdit true, identityKept false). The diffKey names
// the mechanism: on the fix it reads 'ORDER-ONLY top-level' (the
// local was NOT replaced, so it still differs from the server by
// key order alone); on the pre-fix tree it reads 'same' (the adopt
// already replaced the local with the server clone).
async function syncToastKeyorderOwnWrite(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  reorderStoredPartyJsonb(ctx);
  a.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(4000);
  var visibleBefore = toastVisible(a);
  var textBefore = a.getToast();
  a.runInCtx('window.__probeBefore = activeChar();');
  syncOpenSheet(a, 'Test Fighter');
  a.switchTab('combat');
  a.setInputValue('hpAmtC', 5);
  a.clickById('hpDamageC');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 39 ? true : null;
  }, 8000, 'server party to hold A\'s damage (Fighter 39 HP)');
  await sleep(500);
  var localF = syncCharByName(a, 'Test Fighter');
  var serverF = syncServerChars(ctx, 'Test Fighter');
  ctx.actual = {
    visibleBefore: visibleBefore,
    textBeforeHasRefresh: (textBefore || '').indexOf('Sheet refreshed') === 0,
    visibleAfterOwnEdit: toastVisible(a),
    textAfterHasRefresh: (a.getToast() || '').indexOf('Sheet refreshed') === 0,
    identityKept: a.runInCtx('window.__probeBefore === activeChar()'),
    diffKey: firstJsonDiffKey(localF, serverF),
    aHp: (localF.hp || {}).current,
    serverHp: (serverF.hp || {}).current,
  };
}

// Toast key-order regression, watcher half (Postgres jsonb, 6 Dec
// 2026): B watches the Fighter while A damages it, on a server doc
// whose keys are reordered the way Postgres jsonb stores them. B's
// poll adopt MUST toast (a genuine remote change) and MUST replace
// B's open character object. Fails on the pre-fix tree: the merge
// takes the in-place branch (adopted jsonb order vs local code
// order makes syncSame false), the object is never replaced, and
// the toast path is never entered (toastWasVisible false,
// identityReplaced false) — even though the HP change itself is
// adopted. The toast shows for 3.4s, so visibility is sampled
// every 100ms around the adopt; the toast text (which persists in
// the DOM) is asserted as well.
async function syncToastKeyorderWatcherRemote(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  // Reorder BEFORE B joins: B's first adopt must receive the
  // Postgres-shaped doc, so B's snapshot (partyAdopted) is jsonb
  // order while B's local copy is code order (ensureShape) — the
  // real-world precondition for the bug. (Reordering after B loads
  // leaves B's snapshot in code order, and B toasts even on the
  // pre-fix tree, so the case would not discriminate.)
  reorderStoredPartyJsonb(ctx);
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(1000);
  b.runInCtx('window.__probeBeforeB = null;');
  syncOpenSheet(b, 'Test Fighter');
  b.runInCtx('window.__probeBeforeB = activeChar();');
  syncOpenSheet(a, 'Test Fighter');
  a.switchTab('combat');
  a.setInputValue('hpAmtC', 5);
  a.clickById('hpDamageC');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 39 ? true : null;
  }, 8000, 'server party to hold A\'s damage (Fighter 39 HP)');
  var toastWasVisible = toastVisible(b);
  b.runInCtx('window.DND_SYNC.tickNow()');
  var bHp = null;
  var deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (toastVisible(b)) toastWasVisible = true;
    var bf = syncCharByName(b, 'Test Fighter');
    bHp = bf && bf.hp ? bf.hp.current : null;
    if (bHp === 39) break;
    await sleep(100);
  }
  if (toastVisible(b)) toastWasVisible = true;
  var localB = syncCharByName(b, 'Test Fighter');
  var serverF = syncServerChars(ctx, 'Test Fighter');
  ctx.actual = {
    toastWasVisible: toastWasVisible,
    toastTextHasRefresh: (b.getToast() || '').indexOf('Sheet refreshed') === 0,
    identityReplaced: b.runInCtx('window.__probeBeforeB !== activeChar()'),
    bHp: (localB.hp || {}).current,
    serverHp: (serverF.hp || {}).current,
    diffKey: firstJsonDiffKey(localB, serverF),
  };
}

// Toast misfire follow-up (review of PR #10, 4 Dec 2026): the
// not-typing path of requestSheetRender used to OVERWRITE the
// pending silent flag with the new request's flag, so a silent
// render request arriving while a genuine remote toast was still
// pending from a deferred render swallowed the remote toast. The
// flag must AND across requests: a pending render stays silent
// only while EVERY request behind it was silent. Drive it end to
// end: A types in Notes while B damages the open Warlock (remote
// adopt deferred), A blurs WITHOUT committing (no change event, so
// no flush), then A casts a cantrip (local-only log entry, no
// flush) and rolls a d20 (numeric entry, flushes) — the flush
// adopt is silent (local differs from the server only by the
// cantrip entry) but must not silence the pending remote toast.
// Tab switches only toggle panels, and the cast/roll only call
// renderSheetLogOnly, so nothing clears the pending render on
// the way. FAILS on the pre-fix tree: the silent flush renders
// without toasting (toastShowsRefresh false).
async function syncToastRemoteSurvivesSilentRender(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // A opens the Warlock and focuses the Notes textarea, typing an
  // uncommitted value (no change event yet — exactly like a player
  // mid-sentence). The Warlock's notes start empty, so the section
  // is unlocked and the textarea is rendered. Wait out the load
  // toast first (3.4s auto-hide): opening the sheet toasts on the
  // pre-fix tree (first-adopt misfire), and the case must measure
  // only what its own adopts do — same 4s settle as the toast
  // case above.
  syncOpenSheet(a, 'Test Warlock');
  await sleep(4000);
  var visibleBefore = toastVisible(a);
  var notes = a.doc.querySelectorAll("[data-f='notes']");
  if (!notes.length) throw new Error('notes textarea not found');
  var ta = notes[0];
  var typed = 'Sworn to the road, whatever the cost.';
  ta.value = typed;
  ta.focus();
  // B (DM) deals 7 damage (temp 5 absorbs 5, HP 32 -> 30); A ticks
  // while still typing.
  syncDmDamage(b, 'Test Warlock', 7);
  await waitFor(function () {
    var w = syncServerChars(ctx, 'Test Warlock');
    return w && w.hp && w.hp.current === 30 ? true : null;
  }, 8000, 'server party to hold B\'s damage (Warlock 30 HP)');
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(100);
  // The tick must NOT have re-rendered: the same textarea node is
  // still in the DOM, still focused, still holding the text — and
  // the remote toast is pending, not shown.
  var deferred = a.doc.querySelectorAll("[data-f='notes']")[0] === ta
    && a.runInCtx('document.activeElement && document.activeElement.tagName === "TEXTAREA"')
    && ta.value === typed;
  // Blur WITHOUT committing: a real browser fires change on blur
  // only if the value changed, and the harness dispatches change
  // explicitly — so a bare blur moves focus (no longer typing)
  // without flushing the deferred render.
  ta.blur();
  await sleep(100);
  // Cast a cantrip: a local-only log entry ("—", never sent), no
  // flush, no re-render (renderSheetLogOnly only). Then roll a d20:
  // a numeric entry, so the flush fires 800ms later and its adopt
  // is silent — local differs from the server only by the cantrip
  // entry. Tab switches only toggle panels, they never re-render.
  a.switchTab('spells');
  a.clickData('data-cast', '0'); // Eldritch Blast (cantrip)
  a.switchTab('log');
  a.seedDice([{ sides: 20, face: 14 }]);
  a.clickData('data-die', '20');
  await waitFor(function () {
    var w = syncServerChars(ctx, 'Test Warlock');
    return w && w.diceLog && w.diceLog.length === 1 ? true : null;
  }, 8000, 'server Warlock log to hold the d20 roll');
  await sleep(500);
  var localW = syncCharByName(a, 'Test Warlock');
  var serverW = syncServerChars(ctx, 'Test Warlock');
  ctx.actual = {
    deferred: deferred,
    visibleBefore: visibleBefore,
    toastShowsRefresh: toastVisible(a),
    serverHp: (serverW.hp || {}).current,
    aHp: (localW.hp || {}).current,
    serverLog: (serverW.diceLog || []).length,
    aLocalLog: (localW.diceLog || []).length,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Sync-status readout (More menu, 30 Nov 2026): window.DND_SYNC.stats()
// must agree with the fake cloud's own counters across a tick that
// reads versions only and a tick that fetches one changed document,
// and the More-menu panel must render those same numbers.
async function syncStatusReadout(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  // Drive ticks by hand: stop the poller so no background tick moves
  // the counts under the assertions.
  a.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(100);
  var baseStats = a.runInCtx('window.DND_SYNC.stats()');
  var base = { versions: fc.calls.versions, party: fc.calls.party, combat: fc.calls.combat, map: fc.calls.map, rolls: fc.calls.rolls };
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () { return fc.calls.versions > base.versions ? true : null; }, 5000, 'versions to be read');
  await sleep(100);
  var afterTick1Stats = a.runInCtx('window.DND_SYNC.stats()');
  var afterTick1 = { versions: fc.calls.versions, party: fc.calls.party, combat: fc.calls.combat, map: fc.calls.map, rolls: fc.calls.rolls };
  // Only the map moves on the server now (a Fighter token appears).
  var fighter = syncCharByName(a, 'Test Fighter');
  fc.store.map = {
    version: 1, rev: 1, serverRev: 1, writeId: 'w-stat-1', updatedAt: new Date().toISOString(), name: '',
    map: { image: null, grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true } },
    tokens: [{ id: 'tok-stat-fighter', kind: 'character', charId: fighter.id, foeId: null, name: 'Test Fighter', x: 2, y: 2, size: 1, color: '#2e7d32', initials: 'TF', ownerVisitorId: null, movedBy: null, hp: { current: 44, max: 44, temp: 0 }, ac: 16, conditions: [], visible: true }],
    deletedTokens: [], ruler: null,
    dm: { visitorId: null, claimedAt: null },
    fog: { enabled: false, revealed: [] },
    combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false },
    templates: [], pings: [], blobConfigured: true,
  };
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () { return fc.calls.map > afterTick1.map ? true : null; }, 5000, 'map to be fetched');
  await sleep(100);
  var afterTick2Stats = a.runInCtx('window.DND_SYNC.stats()');
  var afterTick2 = { versions: fc.calls.versions, party: fc.calls.party, combat: fc.calls.combat, map: fc.calls.map, rolls: fc.calls.rolls };
  // The More menu renders the readout from the same counters.
  a.clickById('btnMore');
  var panelEl = a.doc.getElementById('syncStatusPanel');
  var panel = panelEl ? panelEl.textContent.replace(/\s+/g, ' ').trim() : '';
  ctx.actual = {
    tick1VersionsStats: afterTick1Stats.versionsPolls - baseStats.versionsPolls,
    tick1VersionsCalls: afterTick1.versions - base.versions,
    tick1PartyStats: afterTick1Stats.fetches.party - baseStats.fetches.party,
    tick1PartyCalls: afterTick1.party - base.party,
    tick1CombatStats: afterTick1Stats.fetches.combat - baseStats.fetches.combat,
    tick1CombatCalls: afterTick1.combat - base.combat,
    tick1MapStats: afterTick1Stats.fetches.map - baseStats.fetches.map,
    tick1MapCalls: afterTick1.map - base.map,
    tick1RollsStats: afterTick1Stats.fetches.rolls - baseStats.fetches.rolls,
    tick1RollsCalls: afterTick1.rolls - base.rolls,
    tick2VersionsStats: afterTick2Stats.versionsPolls - afterTick1Stats.versionsPolls,
    tick2VersionsCalls: afterTick2.versions - afterTick1.versions,
    tick2MapStats: afterTick2Stats.fetches.map - afterTick1Stats.fetches.map,
    tick2MapCalls: afterTick2.map - afterTick1.map,
    tick2PartyStats: afterTick2Stats.fetches.party - afterTick1Stats.fetches.party,
    tick2PartyCalls: afterTick2.party - afterTick1.party,
    lastSavedAtSet: typeof afterTick2Stats.lastSavedAt === 'number' && afterTick2Stats.lastSavedAt > 0,
    panelShowsVersions: panel.indexOf('Versions checks: ' + afterTick2Stats.versionsPolls) !== -1,
    panelShowsParty: panel.indexOf('party ' + afterTick2Stats.fetches.party) !== -1,
    panelShowsMap: panel.indexOf('map ' + afterTick2Stats.fetches.map) !== -1,
    panelShowsSaveState: panel.indexOf('Save state:') !== -1,
    panelShowsSessionOnly: panel.indexOf('this browser session only') !== -1,
    adoptedTokens: (a.runInCtx('map').tokens || []).length,
  };
}

// Fake Ably client (PR 3: the live transport, tests/independent).
// Installed as a createSheet preamble (see harness.js opts.preamble)
// so it exists BEFORE the sheet scripts evaluate and createRealtime()
// memoises the AblyTransport. It models only what js/realtime.js
// touches: Ably.Realtime with an authCallback option, connection.on
// ('connected'/'disconnected'/'failed'), channels.get(name).subscribe
// (event, fn) and .publish. Connecting is async, like the real
// client: it calls the sheet's authCallback (which fetches
// /api/realtime-token from the fake cloud), then emits 'connected'
// on success. A publish is never echoed back to the same client.
// Test controls: __fakeAblyEmit(channel, event, data) delivers a
// hint to the sheet's subscribers; __fakeAblySetConnected(false)
// drops the socket and (true) restores it.
var FAKE_ABLY_SRC = `(function () {
  /* Channel state (PR 3 review 6353791327): the real Ably client
     tracks per-channel state — a channel is 'initialized' until
     subscribe() implicitly attaches it, and a connection 'closed'
     moves every channel to 'detached', where it receives nothing
     until an explicit attach(). The fake models that state so a
     pageshow restore that reconnects without re-attaching is
     caught here, not only in a live browser. */
  function FakeChannel(name) { this.name = name; this.subs = {}; this.state = 'initialized'; }
  FakeChannel.prototype.subscribe = function (event, fn) {
    (this.subs[event] = this.subs[event] || []).push(fn);
    this.state = 'attached';
  };
  FakeChannel.prototype.attach = function () { this.state = 'attached'; };
  FakeChannel.prototype.publish = function (type, data) {};
  function FakeRealtime(opts) {
    var self = this;
    this.opts = opts || {};
    this._channels = {};
    this.connection = {
      _handlers: {},
      on: function (ev, fn) { (this._handlers[ev] = this._handlers[ev] || []).push(fn); },
      _emit: function (ev) {
        /* Ably v1 closes move every channel to 'detached' (PR 3
           review 6353791327): client.connect() does NOT re-attach
           them. 'disconnected' is transient and leaves channels
           attached (the client re-attaches on reconnect). */
        if (ev === 'closed') {
          Object.keys(self._channels).forEach(function (name) { self._channels[name].state = 'detached'; });
        }
        (this._handlers[ev] || []).slice().forEach(function (fn) { try { fn(); } catch (e) {} });
      }
    };
    this.channels = { get: function (name) { if (!self._channels[name]) self._channels[name] = new FakeChannel(name); return self._channels[name]; } };
    /* Reconnect (PR 3 review 6351589109 fix 2): the sheet calls
       client.connect() on a persisted pageshow, and the client
       re-emits 'connected' asynchronously, like the real one. */
    this.connect = function () {
      setTimeout(function () { self.connection._emit('connected'); }, 0);
    };
    window.__fakeAbly = this;
    setTimeout(function () {
      if (self.opts && typeof self.opts.authCallback === 'function') {
        try {
          self.opts.authCallback({}, function (err, tokenRequest) {
            if (err) { self.connection._emit('failed'); return; }
            self.connection._emit('connected');
          });
        } catch (e) { self.connection._emit('failed'); }
      } else {
        self.connection._emit('connected');
      }
    }, 0);
  }
  window.Ably = { Realtime: FakeRealtime };
  window.__fakeAblyEmit = function (channel, event, data) {
    var c = window.__fakeAbly;
    if (!c) return;
    var ch = c._channels[channel];
    if (!ch) return;
    /* A detached channel receives nothing (PR 3 review 6353791327):
       after an Ably v1 close, hints are lost until attach(). */
    if (ch.state !== 'attached') return;
    (ch.subs[event] || []).slice().forEach(function (fn) { try { fn({ data: data }); } catch (e) {} });
  };
  window.__fakeAblySetConnected = function (live) {
    var c = window.__fakeAbly;
    if (!c) return;
    c.connection._emit(live ? 'connected' : 'disconnected');
  };
  /* Emit a connection-state event (PR 3 review 6351589109 fix 2):
     __fakeAblyEmitConnection('closed') / ('suspended') drops the
     transport to the poll fallback, like a bfcache restore does. */
  window.__fakeAblyEmitConnection = function (event) {
    var c = window.__fakeAbly;
    if (!c) return;
    c.connection._emit(event);
  };
})();`;

function enableFakeAbly(ctx) {
  ctx.fakeAblyPreamble = FAKE_ABLY_SRC;
  ctx.fc.setRealtimeLive(true);
}

function waitForRealtimeLive(s) {
  return waitFor(function () {
    return s.runInCtx('window.DND_SYNC.pollInterval()') === 60000 ? true : null;
  }, 8000, 'realtime transport to go live (pollInterval 60000)');
}

/* The hint the server would publish for a store's current doc. */
function hintFor(ctx, store) {
  var doc = ctx.fc.store[store];
  return { store: store, serverRev: doc ? doc.serverRev : 0, writeId: doc ? doc.writeId : null };
}

function emitHint(s, hint) {
  s.runInCtx('window.__fakeAblyEmit(' + JSON.stringify('store:' + hint.store) + ', "updated", ' + JSON.stringify(hint) + ')');
}

/* A damage on A reaches B through an Ably hint, with no versions
   poll and exactly one party fetch on B. */
async function syncHintDeliversParty(ctx) {
  var fc = ctx.fc;
  enableFakeAbly(ctx);
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  await waitForRealtimeLive(b);
  await sleep(200);
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(100);
  syncDmDamage(a, 'Test Fighter', 23);
  await waitFor(function () { return (fc.store.party && fc.store.party.characters[0].hp.current === 21) ? true : null; }, 8000, 'server party to show the damage');
  /* Base AFTER A's flush: a successful flush fires its own
     syncTickNow (one versions poll), which is the pre-existing
     post-flush catch-up, not the hint. */
  var base = { versions: fc.calls.versions, party: fc.calls.party };
  emitHint(b, hintFor(ctx, 'party'));
  await waitFor(function () { return syncCharByName(b, 'Test Fighter').hp.current === 21 ? true : null; }, 5000, 'B to adopt the damage from the hint');
  await sleep(100);
  ctx.actual = {
    bHp: syncCharByName(b, 'Test Fighter').hp.current,
    versionsDelta: fc.calls.versions - base.versions,
    partyFetchDelta: fc.calls.party - base.party
  };
}

/* A hint carrying B's own rev/writeId (and one carrying an older
   rev) must not fetch: the hint is already adopted. */
async function syncHintDedupeOwnWrite(ctx) {
  var fc = ctx.fc;
  enableFakeAbly(ctx);
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  await waitForRealtimeLive(b);
  await sleep(200);
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(100);
  syncDmDamage(b, 'Test Fighter', 10);
  await waitFor(function () { return syncCharByName(b, 'Test Fighter').hp.current === 34 ? true : null; }, 8000, 'B to adopt its own damage');
  await sleep(100);
  var baseParty = fc.calls.party;
  emitHint(b, hintFor(ctx, 'party'));
  await sleep(200);
  var stale = hintFor(ctx, 'party');
  stale.serverRev = stale.serverRev - 1;
  emitHint(b, stale);
  await sleep(200);
  ctx.actual = {
    partyFetchDelta: fc.calls.party - baseParty,
    bHp: syncCharByName(b, 'Test Fighter').hp.current
  };
}

/* A hidden tab ignores hints, and on becoming visible does exactly
   one versions check, which then fetches the damage. */
async function syncHintHiddenIgnored(ctx) {
  var fc = ctx.fc;
  enableFakeAbly(ctx);
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  await waitForRealtimeLive(b);
  await sleep(200);
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(100);
  syncDmDamage(a, 'Test Fighter', 23);
  await waitFor(function () { return (fc.store.party && fc.store.party.characters[0].hp.current === 21) ? true : null; }, 8000, 'server party to show the damage');
  /* Base AFTER A's flush (see sync-hint-delivers-party: the flush's
     own catch-up tick is a versions poll). */
  var base = { versions: fc.calls.versions, party: fc.calls.party };
  b.runInCtx('document.hidden = true; document.dispatch("visibilitychange");');
  emitHint(b, hintFor(ctx, 'party'));
  await sleep(300);
  var hiddenPartyFetches = fc.calls.party - base.party;
  var hiddenHp = syncCharByName(b, 'Test Fighter').hp.current;
  b.runInCtx('document.hidden = false; document.dispatch("visibilitychange");');
  await waitFor(function () { return syncCharByName(b, 'Test Fighter').hp.current === 21 ? true : null; }, 5000, 'B to adopt the damage after becoming visible');
  await sleep(100);
  ctx.actual = {
    hiddenPartyFetches: hiddenPartyFetches,
    hiddenHp: hiddenHp,
    versionsDelta: fc.calls.versions - base.versions,
    partyFetchDelta: fc.calls.party - base.party,
    bHp: syncCharByName(b, 'Test Fighter').hp.current
  };
}

/* While the socket is live the poll interval is the 60 s safety
   net and the status line says so; dropping the socket falls back
   to 15 s idle, and reconnecting does one immediate versions
   check and restores the 60 s net. */
async function syncPollInterval60sLive(ctx) {
  var fc = ctx.fc;
  enableFakeAbly(ctx);
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  await waitForRealtimeLive(a);
  await sleep(200);
  a.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(100);
  var liveInterval = a.runInCtx('window.DND_SYNC.pollInterval()');
  var liveStatus = a.runInCtx('window.DND_SYNC.realtimeStatus()');
  var panelEl = a.doc.getElementById('syncStatusPanel');
  var livePanel = panelEl ? panelEl.textContent.replace(/\s+/g, ' ').trim() : '';
  var baseVersions = fc.calls.versions;
  a.runInCtx('window.__fakeAblySetConnected(false)');
  await sleep(200);
  var downInterval = a.runInCtx('window.DND_SYNC.pollInterval()');
  var downStatus = a.runInCtx('window.DND_SYNC.realtimeStatus()');
  a.runInCtx('window.__fakeAblySetConnected(true)');
  await waitFor(function () { return fc.calls.versions > baseVersions ? true : null; }, 5000, 'reconnect versions check');
  await sleep(100);
  ctx.actual = {
    liveInterval: liveInterval,
    liveStatus: liveStatus,
    livePanelHasLive: livePanel.indexOf('Live — updates arrive instantly') !== -1,
    downInterval: downInterval,
    downStatus: downStatus,
    reconnectVersionsDelta: fc.calls.versions - baseVersions,
    reconnectInterval: a.runInCtx('window.DND_SYNC.pollInterval()')
  };
}

/* Stale-adopt dance (PR 3 review 6351589109 fix 1), one store:
   seed rev 1 and adopt it, then a rev-2 hint whose GET response is
   delayed 400 ms, then a rev-3 hint that adopts at once, then the
   delayed rev-2 answer lands and must be refused — the adopted
   state stays at rev 3. seed(rev, writeId) writes the store doc;
   read(sheet) returns {count, rev} for the adopted state. */
async function staleHintDance(ctx, store, seed, read) {
  var fc = ctx.fc;
  enableFakeAbly(ctx);
  seed(1, 'w-stale-1');
  var b = await syncFirstBrowser(ctx, 'B', 'v-browser-b-00000002');
  await waitFor(function () { var s = read(b); return s.count === 1 && s.rev === 1 ? true : null; }, 8000, store + ' to adopt the seeded rev 1');
  await waitForRealtimeLive(b);
  await sleep(200);
  b.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(100);
  seed(2, 'w-stale-2');
  fc.delayNextGetResponse(store, 400);
  emitHint(b, hintFor(ctx, store));
  seed(3, 'w-stale-3');
  emitHint(b, hintFor(ctx, store));
  await waitFor(function () { var s = read(b); return s.count === 3 && s.rev === 3 ? true : null; }, 5000, store + ' to adopt rev 3');
  await sleep(600);
  return read(b);
}

function combatDocWithFoes(rev, writeId, count) {
  var entries = [];
  for (var i = 0; i < count; i++) {
    entries.push({ id: 'c-foe-' + (i + 1), charId: null, name: 'Foe ' + (i + 1), initiative: 50 - i, roll: 50 - i, dexMod: 0, initBonus: 0, manual: true, hp: { current: 10, max: 10 }, ac: null });
  }
  return { serverRev: rev, writeId: writeId, rev: rev, updatedAt: '2026-12-02T00:00:00.000Z', active: true, started: true, round: 1, current: 0, entries: entries, fightMode: true, deletedEntries: [], blobConfigured: true };
}

function mapDocWithTokens(rev, writeId, count) {
  var tokens = [];
  for (var i = 0; i < count; i++) {
    tokens.push({ id: 'tok-stale-' + (i + 1), kind: 'foe', charId: null, foeId: 'foe-' + (i + 1), name: 'Foe ' + (i + 1), x: 2 + i, y: 2, size: 1, color: '#8b0000', initials: 'F' + (i + 1), ownerVisitorId: null, movedBy: null, hp: { current: 10, max: 10, temp: 0 }, ac: 12, conditions: [], visible: true });
  }
  return { version: 1, rev: rev, serverRev: rev, writeId: writeId, updatedAt: '2026-12-02T00:00:00.000Z', name: '', map: { image: null, grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true } }, tokens: tokens, deletedTokens: [], ruler: null, dm: { visitorId: null, claimedAt: null }, fog: { enabled: false, revealed: [] }, combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false }, templates: [], pings: [], blobConfigured: true };
}

function rollsDocWithEntries(rev, writeId, count) {
  var entries = [];
  for (var i = 0; i < count; i++) {
    entries.push({ seq: i + 1, uid: 'u-stale-' + (i + 1), visitorId: 'v-x', charName: 'Test Fighter', label: 'Strength check', total: 17, detail: 'd20 14 + 3', kind: '', at: '1764451200000' });
  }
  return { serverRev: rev, writeId: writeId, updatedAt: '2026-12-02T00:00:00.000Z', hidden: false, entries: entries, blobConfigured: true };
}

/* A delayed rev-2 combat answer must not roll the tracker back to
   [Foe1, Foe2] after rev 3 adopted [Foe1, Foe2, Foe3]. */
async function syncHintStaleCombatNoRegress(ctx) {
  var fc = ctx.fc;
  var after = await staleHintDance(ctx, 'combat',
    function (rev, writeId) { fc.store.combat = combatDocWithFoes(rev, writeId, rev); },
    function (s) { return { count: s.runInCtx('combat.entries.length'), rev: s.runInCtx('combat.rev') }; });
  ctx.actual = { foeCount: after.count, combatRev: after.rev };
}

/* Same, for the map: the delayed rev-2 answer must not drop the
   third token. */
async function syncHintStaleMapNoRegress(ctx) {
  var fc = ctx.fc;
  var after = await staleHintDance(ctx, 'map',
    function (rev, writeId) { fc.store.map = mapDocWithTokens(rev, writeId, rev); },
    function (s) { var m = s.runInCtx('map'); return { count: m.tokens.length, rev: m.serverRev }; });
  ctx.actual = { tokenCount: after.count, mapRev: after.rev };
}

/* Same, for the shared dice log: the delayed rev-2 answer must not
   drop the newest roll. */
async function syncHintStaleRollsNoRegress(ctx) {
  var fc = ctx.fc;
  var after = await staleHintDance(ctx, 'rolls',
    function (rev, writeId) { fc.store.rolls = rollsDocWithEntries(rev, writeId, rev); },
    function (s) { return { count: s.runInCtx('rollsAdopted').entries.length, rev: s.runInCtx('rollsServerRev') }; });
  ctx.actual = { entryCount: after.count, rollsRev: after.rev };
}

/* A closed socket must not count as live (PR 3 review 6351589109
   fix 2): Ably v1 closes the connection on beforeunload, so a page
   restored from the back/forward cache would otherwise keep saying
   "Live" and polling every 60 s with no hints arriving. A persisted
   pageshow reconnects, and 'suspended' drops the transport too. */
async function syncSocketClosedNotLive(ctx) {
  enableFakeAbly(ctx);
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  await waitForRealtimeLive(a);
  await sleep(200);
  a.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(100);
  var liveInterval = a.runInCtx('window.DND_SYNC.pollInterval()');
  a.runInCtx('window.__fakeAblyEmitConnection("closed")');
  await sleep(200);
  var closedInterval = a.runInCtx('window.DND_SYNC.pollInterval()');
  var closedStatus = a.runInCtx('window.DND_SYNC.realtimeStatus()');
  a.runInCtx('window.__firePageshow(true)');
  await waitFor(function () { return a.runInCtx('window.DND_SYNC.pollInterval()') === 60000 ? true : null; }, 5000, 'transport to go live again after pageshow');
  await sleep(100);
  var afterPageshowInterval = a.runInCtx('window.DND_SYNC.pollInterval()');
  a.runInCtx('window.__fakeAblyEmitConnection("suspended")');
  await sleep(200);
  var suspendedInterval = a.runInCtx('window.DND_SYNC.pollInterval()');
  ctx.actual = {
    liveInterval: liveInterval,
    closedInterval: closedInterval,
    closedStatus: closedStatus,
    afterPageshowInterval: afterPageshowInterval,
    suspendedInterval: suspendedInterval
  };
}

/* A pageshow restore must re-attach the channels (PR 3 review
   6353791327): Ably v1 closes move every channel to 'detached',
   and client.connect() does NOT re-attach them, so without the
   fix the socket is connected, the sheet says "Live" and polls
   every 60 s, but no hint arrives until reload. The fake client
   models channel state, so this fails on the pre-fix code (all
   four channels stay detached and the party hint never lands)
   and passes once the pageshow handler attaches each channel. */
async function syncPageshowReattachChannels(ctx) {
  var fc = ctx.fc;
  enableFakeAbly(ctx);
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  await waitForRealtimeLive(b);
  await sleep(200);
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  await sleep(100);
  b.runInCtx('window.__fakeAblyEmitConnection("closed")');
  await sleep(200);
  b.runInCtx('window.__firePageshow(true)');
  await waitFor(function () { return b.runInCtx('window.DND_SYNC.pollInterval()') === 60000 ? true : null; }, 5000, 'transport to go live again after pageshow');
  await sleep(100);
  var states = {};
  ['party', 'combat', 'map', 'rolls'].forEach(function (store) {
    states[store] = b.runInCtx('window.__fakeAbly._channels["store:' + store + '"].state');
  });
  /* A damages the Fighter; the hint to B must now arrive. */
  syncDmDamage(a, 'Test Fighter', 23);
  await waitFor(function () { return (fc.store.party && fc.store.party.characters[0].hp.current === 21) ? true : null; }, 8000, 'server party to show the damage');
  emitHint(b, hintFor(ctx, 'party'));
  await waitFor(function () { return syncCharByName(b, 'Test Fighter').hp.current === 21 ? true : null; }, 5000, 'B to adopt the damage from the hint after pageshow restore');
  await sleep(100);
  ctx.actual = {
    partyAttached: states.party === 'attached',
    combatAttached: states.combat === 'attached',
    mapAttached: states.map === 'attached',
    rollsAttached: states.rolls === 'attached',
    bHp: syncCharByName(b, 'Test Fighter').hp.current
  };
}

// First-load empty roster (30 Nov 2026): the scripts eval synchronously,
// so the first paint happens before any fetch resolves. While the first
// party read is pending the roster must say "Loading your party…",
// never "No heroes yet" for a party that exists on the server. These
// two scenarios create the sheet with NO fixture, so the roster really
// is empty, and read it synchronously first (before any microtask runs
// the fetch callbacks), then again once the load settles.
async function syncRosterLoadingLocal(ctx) {
  // No store at all (the stub fetch answers blob_not_configured): the
  // loading state must clear to the real empty roster.
  var s = harness.createSheet(ctx.code, {});
  ctx.sheets.local = s;
  var immediate = s.rosterText();
  var stateNow = s.runInCtx('window.__partyLoadState');
  await waitFor(function () { return s.runInCtx('window.__partyLoadState') === 'ready' ? true : null; }, 5000, 'party load state to settle');
  await sleep(100);
  var after = s.rosterText();
  s.runInCtx('window.DND_SYNC.stopPoller()');
  ctx.actual = {
    immediateLoading: immediate.indexOf('Loading your party') !== -1,
    immediateNoHeroes: immediate.indexOf('No heroes yet') === -1,
    immediatePending: stateNow === 'pending',
    afterNoHeroes: after.indexOf('No heroes yet') !== -1,
    afterLoading: after.indexOf('Loading your party') === -1,
    afterReady: s.runInCtx('window.__partyLoadState') === 'ready',
  };
}

async function syncRosterLoadingEmptyCloud(ctx) {
  // A reachable store holding an empty party: the loading state must
  // still clear to "No heroes yet" once the read settles.
  var s = harness.createSheet(ctx.code, { fakeCloud: ctx.fc });
  ctx.sheets.cloud = s;
  var immediate = s.rosterText();
  var stateNow = s.runInCtx('window.__partyLoadState');
  await waitFor(function () { return s.runInCtx('window.__partyLoadState') === 'ready' ? true : null; }, 5000, 'party load state to settle');
  await sleep(300);
  var after = s.rosterText();
  s.runInCtx('window.DND_SYNC.stopPoller()');
  ctx.actual = {
    immediateLoading: immediate.indexOf('Loading your party') !== -1,
    immediateNoHeroes: immediate.indexOf('No heroes yet') === -1,
    immediatePending: stateNow === 'pending',
    afterNoHeroes: after.indexOf('No heroes yet') !== -1,
    afterLoading: after.indexOf('Loading your party') === -1,
    afterReady: s.runInCtx('window.__partyLoadState') === 'ready',
  };
}

// "Last roll" is this-session only (30 Nov 2026): B joins AFTER A
// rolled, so B's first adopt is the baseline and marks nothing — B's
// sheet must say "No rolls yet". Then A rolls again while a fight is
// running (so the party poll is live), B polls, and the adopt after
// the first marks the new entry — B's sheet must now show it.
async function syncLastRollAdopt(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  syncOpenSheet(a, 'Test Fighter');
  syncRollAbility(a, 'str', 15); // 15 + 3 = 18
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 1 ? true : null;
  }, 8000, 'server party to hold A\'s first roll');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  syncOpenSheet(b, 'Test Fighter');
  var bJoinSheet = b.sheetText();
  var bJoinNoRolls = bJoinSheet.indexOf('No rolls yet') !== -1;
  var bJoinShowsLast = bJoinSheet.indexOf('Last roll:') !== -1;
  // A fight makes the party poll live, so B's tick fetches A's edit.
  openDMView(a);
  a.clickById('dmStart');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.active ? true : null;
  }, 8000, 'server combat to start');
  syncOpenSheet(a, 'Test Fighter');
  syncRollAbility(a, 'dex', 12); // 12 + 2 = 14
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 2 ? true : null;
  }, 8000, 'server party to hold A\'s second roll');
  // B's tick fetches combat first (rev moved), then the party on the
  // next tick — tick twice so the party fetch is not skipped.
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(200);
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () {
    var f = syncCharByName(b, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 2 ? true : null;
  }, 8000, 'B to adopt A\'s second roll');
  await sleep(100);
  var bAfterSheet = b.sheetText();
  ctx.actual = {
    bJoinNoRolls: bJoinNoRolls,
    bJoinShowsLast: bJoinShowsLast,
    bAfterShowsLast: bAfterSheet.indexOf('Last roll: 14') !== -1,
    bAfterShowsDex: bAfterSheet.indexOf('Dexterity check') !== -1,
    bLocalRolls: (syncCharByName(b, 'Test Fighter').diceLog || []).length,
    serverRolls: (syncServerChars(ctx, 'Test Fighter').diceLog || []).length,
  };
}

// Field-level party sync (30 Nov 2026): the DM-damage-vs-roll
// lost-update regression and the three new party ops. The two
// UI-driven cases drive both browsers through the sheet's own UI;
// the op-level cases POST the ops directly, the way
// sync-rolls-dedupe and sync-claim-rejected do — no UI path sends
// those ops, by design.
async function syncFieldDmDamageVsRoll(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // A (DM) deals 7 damage to the Fighter (44 -> 37) and saves.
  syncDmDamage(a, 'Test Fighter', 7);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 37 ? true : null;
  }, 8000, 'server party to hold the DM damage (Fighter 37 HP)');
  // B has not polled since: B rolls on the Fighter. Hold B's party
  // POST in flight so the 409/rebase path is exercised: B's save is
  // rejected, B adopts A's version, merges field by field, retries.
  fc.delayNextPost('party', 1500);
  syncOpenSheet(b, 'Test Fighter');
  syncRollAbility(b, 'str', 15); // 15 + 3 = 18
  // On the old code this never settles (the retry upserts B's whole
  // local copy, hp back to 44, and the damage is gone), so record the
  // actual state instead of timing out: the comparison below fails
  // with the numbers, which is the regression evidence.
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.hp && f.hp.current === 37 && f.diceLog && f.diceLog.length === 1 ? true : null;
    }, 10000, 'server party to hold the damage AND the roll');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var bF = syncCharByName(b, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current, serverTemp: (serverF.hp || {}).temp,
    serverRolls: ((serverF.diceLog) || []).length,
    serverRollTotal: (((serverF.diceLog) || [])[0] || {}).total,
    bHp: (bF.hp || {}).current, bRolls: ((bF.diceLog) || []).length,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Two concurrent adjustHp (-7 and -7) both count.
async function syncFieldConcurrentAdjustHp(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  syncDmDamage(a, 'Test Fighter', 7);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 37 ? true : null;
  }, 8000, 'server party to hold the first -7 (Fighter 37 HP)');
  // B deals 7 of its own from the same stale baseline (44): B's POST
  // 409s, B rebases its -7 delta onto the server's 37, retries.
  fc.delayNextPost('party', 1500);
  syncDmDamage(b, 'Test Fighter', 7);
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.hp && f.hp.current === 30 ? true : null;
    }, 10000, 'server party to hold both -7 damages (Fighter 30 HP)');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var bF = syncCharByName(b, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current, serverTemp: (serverF.hp || {}).temp,
    bHp: (bF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// appendRoll dedupe (op-level, mirrors sync-rolls-dedupe).
async function syncFieldAppendRollDedupe(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var fighterId = syncCharByName(a, 'Test Fighter').id;
  var entry = { uid: 'u-field-dedupe-1', t: '08:41', label: 'Strength check', total: 18, detail: 'd20 15 + 3', kind: '' };
  var res1 = await fc.fetch('/api/party', { method: 'POST', body: JSON.stringify({ baseRev: fc.store.party.serverRev, ops: [{ op: 'appendRoll', id: fighterId, entry: entry }] }) });
  var j1 = await res1.json();
  var rev1 = fc.store.party.serverRev;
  var res2 = await fc.fetch('/api/party', { method: 'POST', body: JSON.stringify({ baseRev: rev1, ops: [{ op: 'appendRoll', id: fighterId, entry: entry }] }) });
  var j2 = await res2.json();
  ctx.actual = {
    firstApplied: (j1.applied || []).indexOf('appendRoll') !== -1,
    firstRev: rev1,
    entriesAfterFirst: (syncServerChars(ctx, 'Test Fighter').diceLog || []).length,
    secondRejected: (j2.rejected || []).some(function (r) { return r.reason === 'duplicate'; }),
    entriesAfterSecond: (syncServerChars(ctx, 'Test Fighter').diceLog || []).length,
    secondRev: fc.store.party.serverRev,
  };
}

// updateCharacter same-field clash: last-write-wins per field.
async function syncFieldUpdateCharacterClash(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  syncToggleCondition(a, 'Test Fighter', 'Poisoned');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.conditions && f.conditions.indexOf('Poisoned') !== -1 ? true : null;
  }, 8000, 'server party to hold Poisoned');
  // B sets Prone from the same stale baseline: B's POST 409s, B
  // rebases (its conditions change wins for that field), retries.
  syncToggleCondition(b, 'Test Fighter', 'Prone');
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.conditions && f.conditions.length === 1 && f.conditions[0] === 'Prone' ? true : null;
    }, 10000, 'server party to hold Prone (last write wins)');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var bF = syncCharByName(b, 'Test Fighter') || {};
  ctx.actual = {
    serverConditions: (serverF.conditions || []).join(','),
    bConditions: (bF.conditions || []).join(','),
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// ifMatch CAS (op-level): two writers, same baseRev, exactly one 409.
async function syncFieldIfmatchCas(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var fighterId = syncCharByName(a, 'Test Fighter').id;
  var baseRev = fc.store.party.serverRev;
  // A's POST is held in flight; B's lands first. A's must 409 on
  // landing, not silently overwrite B.
  fc.delayNextPost('party', 150);
  var pA = fc.fetch('/api/party', { method: 'POST', body: JSON.stringify({ baseRev: baseRev, ops: [{ op: 'adjustHp', id: fighterId, delta: -7 }] }) });
  var pB = fc.fetch('/api/party', { method: 'POST', body: JSON.stringify({ baseRev: baseRev, ops: [{ op: 'adjustHp', id: fighterId, delta: -7 }] }) });
  var res = await Promise.all([pA, pB]);
  var statuses = [res[0].status, res[1].status].sort().join(',');
  var f = syncServerChars(ctx, 'Test Fighter');
  ctx.actual = {
    statuses: statuses,
    serverRev: fc.store.party.serverRev,
    serverHp: (f.hp || {}).current,
  };
}

// Racing first writes: two writers POST baseRev 0 against an EMPTY
// party store. A's create-only put is held in flight; B's lands
// first and creates the key. A's put must then 409 as a conflict
// (not 500, and not a silent overwrite) — the server re-reads after
// the already-exists failure to tell the race from a real failure.
async function syncFieldFirstWriteRace(ctx) {
  var fc = ctx.fc;
  var firstA = { id: 'ch-first-a', name: 'First A', level: 5, race: 'Human', className: 'Fighter', hp: { current: 44, max: 44, temp: 0 }, ac: 16, deathSaves: { succ: 0, fail: 0 }, conditions: [], inspiration: false, diceLog: [] };
  var firstB = { id: 'ch-first-b', name: 'First B', level: 5, race: 'Tiefling', className: 'Warlock', hp: { current: 32, max: 38, temp: 5 }, ac: 12, deathSaves: { succ: 0, fail: 0 }, conditions: [], inspiration: false, diceLog: [] };
  fc.delayNextPost('party', 150);
  var pA = fc.fetch('/api/party', { method: 'POST', body: JSON.stringify({ baseRev: 0, ops: [{ op: 'upsertCharacter', character: firstA }] }) });
  var pB = fc.fetch('/api/party', { method: 'POST', body: JSON.stringify({ baseRev: 0, ops: [{ op: 'upsertCharacter', character: firstB }] }) });
  var res = await Promise.all([pA, pB]);
  var statuses = [res[0].status, res[1].status].sort().join(',');
  var doc = fc.store.party;
  ctx.actual = {
    statuses: statuses,
    serverRev: doc ? doc.serverRev : 0,
    characters: doc ? doc.characters.length : 0,
  };
}


// Review 6131907752 fix 1a — a server-generated "drops to 0 HP"
// entry must survive the browser that caused it. A deals lethal
// damage from a stale baseline: its flush 409s, A rebases, retries,
// and the server adds the drop entry to the response. The flushed
// adopt must pull that entry into the local log, or the next diff
// emits clearDiceLog and deletes it from the server.
async function syncFieldDropEntrySurvivesFlushedAdopt(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // B deals 41 non-lethal damage (44 -> 3). No drop entry: the
  // Fighter's log stays empty on both sides.
  syncDmDamage(b, 'Test Fighter', 41);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 3 ? true : null;
  }, 8000, 'server party to hold the first damage (Fighter 3 HP)');
  // A deals 5 from the stale 44 baseline (local 39): A's POST
  // 409s, A rebases -5 onto the server's 3, retries with
  // adjustHp -3, and the server takes the Fighter to 0 and adds
  // the drop entry. On the old code A's flushed adopt dropped the
  // entry, and the chained flush then sent clearDiceLog and deleted
  // it from the server (rev 4, log empty).
  fc.delayNextPost('party', 1500);
  syncDmDamage(a, 'Test Fighter', 5);
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.hp && f.hp.current === 0 && f.diceLog && f.diceLog.length === 1 ? true : null;
    }, 10000, 'server party to hold the drop entry (Fighter 0 HP, 1 log entry)');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(500);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current,
    serverRolls: ((serverF.diceLog) || []).length,
    serverRollLabel: (((serverF.diceLog) || [])[0] || {}).label,
    aHp: (aF.hp || {}).current,
    aRolls: ((aF.diceLog) || []).length,
    aRollLabel: (((aF.diceLog) || [])[0] || {}).label,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Review 6134129556 fix 1a — a flush that lands but whose response
// is lost must NOT double-apply on retry. A deals 7 (44 -> 37); the
// flush POST lands on the server, then its response is lost (the
// promise rejects). The retry re-POSTs the SAME write id with the
// stale baseRev: the server must ring-hit and answer 200 with the
// current doc. On the old code the retry 409s, the client merges its
// -7 delta onto the server's 37 and re-sends it — server ends at 30
// (rev 3, 3 POSTs) instead of 37 (rev 2, 2 POSTs).
async function syncFieldWriteidLostResponseRetry(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  var postsBefore = fc.posts.party;
  // Arm the fault BEFORE the damage: the next party POST is the
  // debounced flush, and it must be the one that loses its response.
  fc.loseNextPostResponse('party');
  syncDmDamage(a, 'Test Fighter', 7);
  try {
    await waitFor(function () {
      return fc.posts.party >= postsBefore + 2 ? true : null;
    }, 10000, 'the lost flush and its retry to both be attempted');
  } catch (e) { /* fall through to the actuals below */ }
  await waitFor(function () {
    return syncStatus(a).indexOf('Saved to cloud') !== -1 ? true : null;
  }, 5000, 'status to show saved after the retry');
  await sleep(500);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current,
    aHp: (aF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    partyPosts: fc.posts.party - postsBefore,
  };
}

// Review 6134129556 fix 1b — a 409 whose document ring contains the
// pending flush's write id is a flushed adopt, not a conflict. B
// deals 7 from a current baseline (44 -> 37); the server applies the
// flush, then answers 409 with the live doc instead of 200. The
// client's 409 handler must see its own id in the ring and adopt as
// flushed, with no retry. On the old code the 409 merges the -7
// delta onto the server's 37 and re-sends it — server ends at 30
// (rev 3, 2 POSTs) instead of 37 (rev 2, 1 POST).
async function syncFieldWriteid409RingIsFlushed(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  var postsBefore = fc.posts.party;
  // Arm the fault BEFORE the damage: the next party POST is B's
  // debounced flush, and it must be the one answered 409.
  fc.forceConflictNextPost('party');
  syncDmDamage(b, 'Test Fighter', 7);
  try {
    await waitFor(function () {
      return fc.posts.party >= postsBefore + 1 ? true : null;
    }, 10000, 'the flush to be attempted');
  } catch (e) { /* fall through to the actuals below */ }
  await waitFor(function () {
    return syncStatus(b).indexOf('Saved to cloud') !== -1 ? true : null;
  }, 5000, 'status to show saved after the ring-hit adopt');
  await sleep(500);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var bF = syncCharByName(b, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current,
    bHp: (bF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    partyPosts: fc.posts.party - postsBefore,
  };
}

// Review 6134129556 fix 1c — a genuine loser (a write id that is NOT
// in the ring, against a doc another writer has moved) still 409s.
// Two writers POST the same baseRev with different write ids:
// exactly one 200s, the other 409s, and only the winner's -7 lands.
// (A guard test: it passes on the old code too — its value is
// pinning the boundary so the ring cannot over-match and swallow a
// real conflict. It fails if the server ever answers 200-duplicate
// for an id it never stamped.)
async function syncFieldWriteidGenuineLoser409s(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var fighterId = syncCharByName(a, 'Test Fighter').id;
  var baseRev = fc.store.party.serverRev;
  var pA = fc.fetch('/api/party', { method: 'POST', body: JSON.stringify({ baseRev: baseRev, writeId: 'w-genuine-a', ops: [{ op: 'adjustHp', id: fighterId, delta: -7 }] }) });
  var pB = fc.fetch('/api/party', { method: 'POST', body: JSON.stringify({ baseRev: baseRev, writeId: 'w-genuine-b', ops: [{ op: 'adjustHp', id: fighterId, delta: -7 }] }) });
  var res = await Promise.all([pA, pB]);
  var statuses = [res[0].status, res[1].status].sort().join(',');
  var f = syncServerChars(ctx, 'Test Fighter');
  ctx.actual = {
    statuses: statuses,
    serverRev: fc.store.party.serverRev,
    serverHp: (f.hp || {}).current,
  };
}

// Review 6136246335 fix 1 — a poll that lands in the lost-response
// retry window must NOT double-apply. A deals 7 (44 -> 37); the
// flush POST lands on the server, then its response is lost. In
// combat the poller runs every 4s and has no pending-id gate, so a
// tick before the 2s retry fetches the doc that already contains
// the -7. On the old code the poll merges the -7 delta onto the
// server's 37 (local 30), the retry ring-hits and keeps 30, and the
// re-diff sends adjustHp -7 again — server ends at 30 (rev 3, 3
// POSTs) instead of 37 (rev 2, 1 POST). The poller is stopped and
// the tick is driven by hand so the timing is deterministic.
async function syncFieldWriteidPollDoubleApply(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  // Fight mode, so the poller fetches the party on a tick.
  a.runInCtx('setFightMode(true)');
  var postsBefore = fc.posts.party;
  // Arm the fault BEFORE the damage: the next party POST is the
  // debounced flush, and it must be the one that loses its response.
  fc.loseNextPostResponse('party');
  syncDmDamage(a, 'Test Fighter', 7);
  try {
    await waitFor(function () {
      return fc.posts.party >= postsBefore + 1 ? true : null;
    }, 10000, 'the lost flush to be attempted');
  } catch (e) { /* fall through to the actuals below */ }
  // One poll tick before the 2s retry fires: the versions poll sees
  // the moved rev and partyFetchIfMoved adopts the landed doc.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () {
    return syncStatus(a).indexOf('Saved to cloud') !== -1 ? true : null;
  }, 8000, 'status to show saved after the poll adopt');
  await sleep(500);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current,
    aHp: (aF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    partyPosts: fc.posts.party - postsBefore,
  };
}

// Review 6136246335 fix 2 — a ring hit can revert another browser's
// write. A deals 7 (44 -> 37); the flush POST lands on the server,
// then its response is lost. B deals 5 from the same baseline:
// B's flush 409s (genuine conflict), rebases onto A's 37 and
// retries, landing at 32 (rev 3). A's retry then re-POSTs the SAME
// write id: the server ring-hits and answers 200 with the doc at
// 32. On the old code the flushed adopt keeps A at 37 and the
// re-diff sends adjustHp +5 — server ends at 37 (rev 4, 5 POSTs),
// B's damage gone with no warning. The fix merges against the
// POST-time snapshot, so A adopts 32 and sends nothing more.
async function syncFieldWriteidRingHitKeepsOtherWriter(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  var postsBefore = fc.posts.party;
  fc.loseNextPostResponse('party');
  syncDmDamage(a, 'Test Fighter', 7);
  try {
    await waitFor(function () {
      return fc.posts.party >= postsBefore + 1 ? true : null;
    }, 10000, 'A\'s lost flush to be attempted');
  } catch (e) { /* fall through to the actuals below */ }
  // B deals 5 before A's 2s retry fires: B's flush 409s on the
  // moved rev, rebases and retries onto 32.
  syncDmDamage(b, 'Test Fighter', 5);
  try {
    await waitFor(function () {
      return fc.store.party && fc.store.party.serverRev >= 3 ? true : null;
    }, 10000, 'B\'s rebased write to land at rev 3');
  } catch (e) { /* fall through to the actuals below */ }
  await waitFor(function () {
    return syncStatus(a).indexOf('Saved to cloud') !== -1 ? true : null;
  }, 8000, 'status to show saved after A\'s retry ring-hits');
  await sleep(500);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  var bF = syncCharByName(b, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current,
    aHp: (aF.hp || {}).current,
    bHp: (bF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    partyPosts: fc.posts.party - postsBefore,
  };
}

// Review 6136620670 fix 1 — a roll made while a rolls POST is in
// flight must still land. Flush X carries [r1]; r2 is rolled while X
// is in flight (1s response delay). The 200 drops r1, so r2 is still
// queued: on the old code the flush id is only cleared when the queue
// empties, so the retry re-sends r2 under the same id X, the server
// ring-hits it with 200 and applies nothing, and r2 re-POSTs every
// 2s until the id falls out of the ring. The fix clears the id
// unconditionally after a 200, so the retry mints a fresh id and r2
// lands: the server ends with both rolls at rev 2 after exactly
// 2 POSTs, and nothing is left pending.
async function syncFieldWriteidRollsMidflight(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  // Wait for the rolls init to settle first: the timing is the whole
  // point, and a roll made before init completes would queue without
  // starting a POST, so r2 could land in the same flush as r1 and
  // the case would pass on the old code too.
  await waitFor(function () { return a.runInCtx('rollsInitDone') === true; }, 8000, 'rolls init to complete');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  var postsBefore = fc.posts.rolls;
  // Arm the delay BEFORE the first roll: the next rolls POST is the
  // flush carrying r1, and its application lands 1s later.
  fc.delayNextPost('rolls', 1000);
  syncOpenSheet(a, 'Test Fighter');
  syncRollAbility(a, 'str', 14); // Strength check, 14 + 3 = 17
  await sleep(200); // r1's POST is in flight; roll r2 mid-flight
  syncRollAbility(a, 'dex', 12); // Dexterity check, 12 + 2 = 14
  try {
    await waitFor(function () {
      var r = fc.store.rolls;
      return r && r.entries && r.entries.length === 2 ? true : null;
    }, 8000, 'server rolls to hold both rolls');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(500);
  var entries = (fc.store.rolls && fc.store.rolls.entries) || [];
  ctx.actual = {
    serverRolls: entries.length,
    serverTotals: entries.map(function (e) { return e.total; }).join(','),
    serverRev: fc.store.rolls ? fc.store.rolls.serverRev : null,
    rollsPosts: fc.posts.rolls - postsBefore,
    pending: a.runInCtx('rollsPendingAppends.length'),
  };
}

// Review 6138270326 fix 1 — an edit made between a lost attempt and
// its retry must NOT be silently lost. A deals 7 (44 -> 37); the
// flush lands but its response is lost. A then deals 3 more (local
// 34): the debounced flush (or the 2s retry) re-POSTs id X. On the
// old code the retry recomputes the diff (adjustHp -10) and
// refreshes the snapshot to S2 (34); the server ring-hits X (the -7
// already landed) and answers duplicate 200 with the doc at 37, and
// the ring-landed merge against S2 sees no local diff — server ends
// at 37, A at 37, the -3 gone with "Saved to cloud". The fix freezes
// the op list and snapshot when the id is minted: the retry re-sends
// [-7] against S1 (37), the merge keeps the -3, and the chained
// flush lands it under a fresh id — server ends at 34 (rev 3,
// 3 POSTs). The poller is stopped so no background tick moves
// anything under the assertions.
async function syncFieldWriteidFrozenAttempt(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  var postsBefore = fc.posts.party;
  // Arm the fault BEFORE the damage: the next party POST is the
  // debounced flush, and it must be the one that loses its response.
  fc.loseNextPostResponse('party');
  syncDmDamage(a, 'Test Fighter', 7);
  try {
    await waitFor(function () {
      return fc.posts.party >= postsBefore + 1 ? true : null;
    }, 10000, 'the lost flush to be attempted');
  } catch (e) { /* fall through to the actuals below */ }
  // The meanwhile edit: local 34, still inside the lost attempt's
  // retry window. Its debounced flush is the retry.
  syncDmDamage(a, 'Test Fighter', 3);
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.hp && f.hp.current === 34 ? true : null;
    }, 10000, 'server to hold the meanwhile edit at 34');
  } catch (e) { /* fall through to the actuals below */ }
  await waitFor(function () {
    return syncStatus(a).indexOf('Saved to cloud') !== -1 ? true : null;
  }, 5000, 'status to show saved after the retry');
  await sleep(500);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current,
    aHp: (aF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    partyPosts: fc.posts.party - postsBefore,
  };
}

// Review 6138270326 fix 2 — a poll that adopts a newer doc before my
// own delayed 200 must NOT double-apply the other writer's delta. A
// deals 7; the POST lands at rev 2 but its response is delayed 4s.
// B deals 5 and lands at rev 3 (32). A's combat poll fetches rev 3
// and ring-lands correctly (A goes to 32, id cleared). A's own 200
// then arrives carrying the rev 2 doc (37). On the old code the id
// is gone, so it takes the flushed/alreadyMine path: partyAdopted
// regresses to rev 2, local 32 diffed against 37 gives adjustHp -5,
// that 409s, rebases and lands — server ends at 27 (rev 4, 5 POSTs),
// B's damage applied twice. The fix makes the adopt monotonic: a
// doc older than the adopted rev is ignored (rejected handling
// aside), so the delayed 200 changes nothing — server stays at 32
// (rev 3, 3 POSTs). The poller is stopped and the tick is driven by
// hand so the timing is deterministic.
async function syncFieldWriteidMonotonicAdopt(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // Fight mode, so A's poll fetches the party on a tick.
  a.runInCtx('setFightMode(true)');
  var postsBefore = fc.posts.party;
  // Arm the delay BEFORE the damage: A's POST applies at once but
  // its response resolves 4s later.
  fc.delayNextResponse('party', 4000);
  syncDmDamage(a, 'Test Fighter', 7);
  try {
    await waitFor(function () {
      return fc.posts.party >= postsBefore + 1 ? true : null;
    }, 10000, "A's delayed flush to be attempted");
  } catch (e) { /* fall through to the actuals below */ }
  // B deals 5 while A's response is still in flight: B's flush 409s
  // on the moved rev, rebases and retries onto 32.
  syncDmDamage(b, 'Test Fighter', 5);
  try {
    await waitFor(function () {
      return fc.store.party && fc.store.party.serverRev >= 3 ? true : null;
    }, 10000, "B's rebased write to land at rev 3");
  } catch (e) { /* fall through to the actuals below */ }
  // One poll tick: A adopts the rev 3 doc before its own delayed
  // 200 arrives.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () {
    return syncStatus(a).indexOf('Saved to cloud') !== -1 ? true : null;
  }, 8000, 'status to show saved after the poll adopt');
  // Wait out the 4s response delay (from A's POST) plus the old
  // code's chained re-flush, so the actuals settle either way.
  await sleep(5000);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  var bF = syncCharByName(b, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current,
    aHp: (aF.hp || {}).current,
    bHp: (bF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    partyPosts: fc.posts.party - postsBefore,
  };
}

// Review 6140222628 fix 1 — an edit made during an in-flight POST
// that then rebases must NOT be silently lost. B lands -5 (44 -> 39)
// first, so A's POST has a stale baseRev and 409s; its response is
// delayed 4s, and A deals 3 during the flight (local 34). The 409
// adopt merges local to 29. On the old code the snapshot was
// refreshed to the post-adopt local state (29), so the frozen [-7]
// retry landed at 32 and the ring-landed merge against 29 saw no
// local diff — server 32, A 32, rev 3, 2 POSTs, the -3 gone with
// "Saved to cloud". The fix rebases the mint snapshot instead (32),
// so the ring-landed merge keeps the -3 and the chained flush lands
// it under a fresh id — server ends at 29 (rev 4, 3 POSTs).
async function syncFieldWriteidRebaseMintSnapshot409(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // B lands -5 first, so A's POST has a stale baseRev and 409s.
  syncDmDamage(b, 'Test Fighter', 5);
  try {
    await waitFor(function () {
      return fc.store.party && fc.store.party.serverRev >= 2 ? true : null;
    }, 10000, "B's write to land at rev 2");
  } catch (e) { /* fall through to the actuals below */ }
  var postsBefore = fc.posts.party;
  // Arm the delay BEFORE A's damage: A's POST is the next party
  // POST, and its 409 response resolves 4s later.
  fc.delayNextResponse('party', 4000);
  syncDmDamage(a, 'Test Fighter', 7);
  try {
    await waitFor(function () {
      return fc.posts.party >= postsBefore + 1 ? true : null;
    }, 10000, "A's 409-bound flush to be attempted");
  } catch (e) { /* fall through to the actuals below */ }
  // The meanwhile edit: local 34, made while the 409 response is
  // still in flight. Its debounced flush finds a POST in flight
  // and waits.
  syncDmDamage(a, 'Test Fighter', 3);
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.hp && f.hp.current === 29 ? true : null;
    }, 12000, 'server to hold the meanwhile edit at 29');
  } catch (e) { /* fall through to the actuals below */ }
  await waitFor(function () {
    return syncStatus(a).indexOf('Saved to cloud') !== -1 ? true : null;
  }, 5000, 'status to show saved after the retry and chained flush');
  await sleep(500);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  var bF = syncCharByName(b, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current,
    aHp: (aF.hp || {}).current,
    bHp: (bF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    partyPosts: fc.posts.party - postsBefore,
  };
}

// Review 6140222628 fix 1, poll path — the same lost update through
// a poll adopt instead of a genuine 409. A's POST is in flight with
// its application delayed 4s; B lands -5, A deals 3, and a fight-mode
// tickNow() adopts B's doc before A's POST applies. On the old code
// the poll adopt refreshed the snapshot to the post-adopt local
// state (29), so when A's delayed POST then 409s and the frozen [-7]
// retry lands at 32, the ring-landed merge saw no local diff —
// server 32, A 32, rev 3, 3 POSTs. The fix rebases the mint snapshot
// on the poll adopt (32), so the -3 survives the retry and the
// chained flush lands it — server ends at 29 (rev 4, 4 POSTs).
async function syncFieldWriteidRebaseMintSnapshotPoll(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // Fight mode, so A's poll fetches the party on a tick.
  a.runInCtx('setFightMode(true)');
  var postsBefore = fc.posts.party;
  // Arm the delay BEFORE A's damage: A's POST is the next party
  // POST, and its application lands 4s later.
  fc.delayNextPost('party', 4000);
  syncDmDamage(a, 'Test Fighter', 7);
  try {
    await waitFor(function () {
      return fc.posts.party >= postsBefore + 1 ? true : null;
    }, 10000, "A's delayed flush to be attempted");
  } catch (e) { /* fall through to the actuals below */ }
  // B lands -5 while A's POST is still in flight: A's POST has not
  // applied yet, so the server is still at rev 1 and B lands
  // cleanly at rev 2.
  syncDmDamage(b, 'Test Fighter', 5);
  try {
    await waitFor(function () {
      return fc.store.party && fc.store.party.serverRev >= 2 ? true : null;
    }, 10000, "B's write to land at rev 2");
  } catch (e) { /* fall through to the actuals below */ }
  // The meanwhile edit: local 34.
  syncDmDamage(a, 'Test Fighter', 3);
  // One poll tick: A adopts B's rev 2 doc before A's own POST
  // applies.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.hp && f.hp.current === 29 ? true : null;
    }, 12000, 'server to hold the meanwhile edit at 29');
  } catch (e) { /* fall through to the actuals below */ }
  await waitFor(function () {
    return syncStatus(a).indexOf('Saved to cloud') !== -1 ? true : null;
  }, 5000, 'status to show saved after the retry and chained flush');
  await sleep(500);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  var bF = syncCharByName(b, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current,
    aHp: (aF.hp || {}).current,
    bHp: (bF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    partyPosts: fc.posts.party - postsBefore,
  };
}

// Review 6141964384 fix 1 — the rebased snapshot kept the mint-time
// ruleset, so a ring-landed adopt could revert another browser's
// ruleset change. A deals 7 (POST application delayed 4s), B sets
// 5e2024 (rev 2), A's fight-mode tickNow() takes a plain merge, so
// local becomes 5e2024 while the snapshot stays 5e2014 on the old
// code. A's POST 409s and its retry lands rev 3 (response delayed
// 8s), B sets 5e2014 (rev 4), A's tickNow() ring-lands rev 4. On
// the old code the ring-landed adopt reads local 5e2024 != snapshot
// 5e2014 as "this session changed the ruleset", keeps local, and
// diffParty emits setRuleset — server ends 5e2024, rev 5. With the
// fix the plain-merge adopt rebases the snapshot's ruleset to
// 5e2024, so local == snapshot and B's 5e2014 stands — server ends
// 5e2014, rev 4. HP is 37 in both.
async function syncFieldWriteidRebaseMintSnapshotRuleset(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // Fight mode, so A's poll fetches the party on a tick.
  a.runInCtx('setFightMode(true)');
  var postsBefore = fc.posts.party;
  // Arm the delay BEFORE A's damage: A's POST is the next party
  // POST, and its application lands 4s later.
  fc.delayNextPost('party', 4000);
  syncDmDamage(a, 'Test Fighter', 7);
  try {
    await waitFor(function () {
      return fc.posts.party >= postsBefore + 1 ? true : null;
    }, 10000, "A's delayed flush to be attempted");
  } catch (e) { /* fall through to the actuals below */ }
  // B sets 5e2024 while A's POST is still in flight: B lands
  // cleanly at rev 2 (the 800ms save debounce, then the POST).
  syncSetRuleset(b, '5e2024');
  try {
    await waitFor(function () {
      var p = fc.store.party;
      return p && p.serverRev >= 2 && p.ruleset === '5e2024' ? true : null;
    }, 10000, "B's ruleset change to land at rev 2");
  } catch (e) { /* fall through to the actuals below */ }
  // One poll tick: A adopts B's rev 2 doc (plain merge) before A's
  // own POST applies — local becomes 5e2024.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  // Arm the response delay for A's retry: the next party POST is
  // the retry, and its response resolves 8s after it lands — so
  // the ring-landing tick below happens while the flush id is
  // still alive.
  fc.delayNextResponse('party', 8000);
  try {
    await waitFor(function () {
      return fc.store.party && fc.store.party.serverRev >= 3 ? true : null;
    }, 12000, "A's retry to land at rev 3");
  } catch (e) { /* fall through to the actuals below */ }
  // B sets 5e2014 back: B's POST 409s against rev 3, rebases and
  // retries, landing rev 4.
  syncSetRuleset(b, '5e2014');
  try {
    await waitFor(function () {
      var p = fc.store.party;
      return p && p.serverRev >= 4 && p.ruleset === '5e2014' ? true : null;
    }, 12000, "B's ruleset change to land at rev 4");
  } catch (e) { /* fall through to the actuals below */ }
  // The ring-landing tick: A adopts rev 4 while its retry's
  // response is still delayed.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () {
    return syncStatus(a).indexOf('Saved to cloud') !== -1 ? true : null;
  }, 8000, 'status to show saved after the ring-landed adopt');
  await sleep(500);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  var bF = syncCharByName(b, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current,
    aHp: (aF.hp || {}).current,
    bHp: (bF.hp || {}).current,
    serverRuleset: fc.store.party ? fc.store.party.ruleset : null,
    aRuleset: a.T.state.ruleset,
    bRuleset: b.T.state.ruleset,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    partyPosts: fc.posts.party - postsBefore,
  };
}

// Review 6131907752 minor (c) — newCharacter() keys must be a subset
// of the PARTY_UPDATE_FIELDS whitelist plus id and diceLog, so a
// field the sheet carries but the sync whitelist omits cannot
// silently never sync.
async function syncWhitelistNewcharacter(ctx) {
  var s = syncSheet(ctx, 'whitelist');
  // The sheet's store inits fetch the (empty) fake cloud and, on
  // completion, call startSyncPoller — so the poller must be stopped
  // AFTER init settles, not synchronously after createSheet: an
  // immediate stop is re-armed by the init .then() and the 15s poll
  // timer then keeps the runner's process alive forever (vm timers
  // do not show up in the host's active-handles list, which made
  // this look like a hang with no handles at all).
  await sleep(500);
  s.runInCtx('window.DND_SYNC.stopPoller()');
  var extra = s.runInCtx("(function () { var allowed = PARTY_UPDATE_FIELDS.concat(['id', 'diceLog']); return Object.keys(newCharacter('Whitelist Probe')).filter(function (k) { return allowed.indexOf(k) === -1; }); })()");
  ctx.actual = { extraKeys: extra.join(','), extraCount: extra.length };
}



// Intent recording (roadmap item 2): heal at full HP vs concurrent
// DM damage. A heals the Fighter +5 at full HP (44/44): the local HP
// does not move, so the old diff inference produces no op and the
// heal is lost when B's damage lands first. The intent model records
// adjustHp(+5) and the heal survives the rebase: server ends at 42.
// FAILS on the old inference code (server stays 37).
async function syncIntentHealFullHpVsDamage(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // A heals +5 at full HP. Hold A's party POST in flight so B's
  // damage lands first and A's save 409s, rebases and retries.
  fc.delayNextPost('party', 1500);
  syncOpenSheet(a, 'Test Fighter');
  a.switchTab('combat');
  a.setInputValue('hpAmtC', 5);
  a.clickById('hpHealC');
  // B (DM) deals 7 damage to the Fighter and saves first.
  syncDmDamage(b, 'Test Fighter', 7);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 37 ? true : null;
  }, 8000, 'server party to hold the DM damage (Fighter 37 HP)');
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.hp && f.hp.current === 42 ? true : null;
    }, 10000, 'server party to hold the damage AND the heal (Fighter 42 HP)');
  } catch (e) { /* fall through to the actuals below */ }
  // B does not adopt the healed HP here: both pollers are stopped for
  // this case, so B's local HP stays 37. (Before 1 Dec 2026 the party
  // was only polled during a fight, which would also have left B at
  // 37; that gate is gone — see sync-party-polled-out-of-fight.) The
  // heal surviving is a server fact (42) and A's local fact (aHp 42,
  // via the post-flush reconciliation).
  await sleep(300);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  var bF = syncCharByName(b, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current, serverTemp: (serverF.hp || {}).temp,
    aHp: (aF.hp || {}).current, bHp: (bF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Intent recording (roadmap item 2): delete is explicit. A removes
// the Warlock from local state directly — NO delete action, so no
// deleteCharacter intent is recorded. The flush must not delete it
// on the server. B rolls (bumps the party rev), then A rolls, so A's
// flush 409s and the merge restores the Warlock locally (no pending
// delete intent) before the retry lands. FAILS on the old inference
// code (the diff deletes the Warlock from the server).
async function syncIntentDeleteExplicit(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // A removes the Warlock from local state with NO delete action.
  var warlockId = syncCharByName(a, 'Test Warlock').id;
  a.runInCtx('state.characters = state.characters.filter(function (c) { return c.id !== "' + warlockId + '"; }); save(); window.DND_CLOUD.saveNow();');
  await sleep(1200);
  // B rolls on the Fighter (bumps the party rev).
  syncOpenSheet(b, 'Test Fighter');
  syncRollAbility(b, 'str', 14); // 14 + 3 = 17
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 1 ? true : null;
  }, 8000, 'server party to hold B\'s roll');
  // A rolls on the Fighter: A's flush 409s, the merge restores the
  // Warlock locally (no pending delete intent), the retry lands.
  syncOpenSheet(a, 'Test Fighter');
  syncRollAbility(a, 'str', 12); // 12 + 3 = 15
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.diceLog && f.diceLog.length === 2 ? true : null;
    }, 10000, 'server party to hold both rolls');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverChars = (fc.store.party && fc.store.party.characters) || [];
  ctx.actual = {
    serverCharCount: serverChars.length,
    serverHasWarlock: serverChars.some(function (ch) { return ch.id === warlockId; }),
    aCharCount: a.T.state.characters.length,
    aHasWarlock: a.T.state.characters.some(function (ch) { return ch.id === warlockId; }),
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    serverRolls: ((syncServerChars(ctx, 'Test Fighter') || {}).diceLog || []).length,
  };
}

// Intent recording (roadmap item 2): rest / slot spend vs concurrent
// damage. A spends the Warlock's level-3 slot (used 1 -> 2) while B
// damages the Warlock -7 (temp 5 absorbs, current 32 -> 30, temp 0).
// The slot spend is a field intent, the damage an hp intent: both
// must survive. Passes on the old inference too — a regression guard
// for the intent change, not a case that fails on old code.
async function syncIntentSlotSpendVsDamage(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // A spends the Warlock's level-3 slot (pip index 1: used 1 -> 2).
  // Hold A's party POST in flight so B's damage lands first.
  fc.delayNextPost('party', 1500);
  syncOpenSheet(a, 'Test Warlock');
  a.switchTab('spells');
  var pips = a.doc.querySelectorAll('[data-slot]');
  var pip = pips.find(function (p) {
    return p.getAttribute('data-slot') === '3' && p.getAttribute('data-sloti') === '1';
  });
  if (!pip) throw new Error('slot pip not found: level 3 index 1');
  pip.click();
  // B (DM) deals 7 damage to the Warlock (temp absorbs 5, 32 -> 30).
  syncDmDamage(b, 'Test Warlock', 7);
  await waitFor(function () {
    var w = syncServerChars(ctx, 'Test Warlock');
    return w && w.hp && w.hp.current === 30 && w.hp.temp === 0 ? true : null;
  }, 8000, 'server party to hold the DM damage (Warlock 30 HP, temp 0)');
  try {
    await waitFor(function () {
      var w = syncServerChars(ctx, 'Test Warlock');
      return w && w.spellSlots && w.spellSlots['3'] && w.spellSlots['3'].used === 2 ? true : null;
    }, 10000, 'server party to hold the slot spend (level 3 used 2)');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverW = syncServerChars(ctx, 'Test Warlock') || {};
  var aW = syncCharByName(a, 'Test Warlock') || {};
  var bW = syncCharByName(b, 'Test Warlock') || {};
  ctx.actual = {
    serverSlots3Used: ((serverW.spellSlots || {})['3'] || {}).used,
    serverHp: (serverW.hp || {}).current, serverTemp: (serverW.hp || {}).temp,
    aHp: (aW.hp || {}).current, aSlots3Used: ((aW.spellSlots || {})['3'] || {}).used,
    bHp: (bW.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Polling (1 Dec 2026): B damages the Fighter with no encounter
// running; A's next tick picks it up without a reload. FAILS on the
// old code (partyFetchIfMoved returned early outside a fight, so A
// stayed at 44 until a reload).
async function syncPartyPolledOutOfFight(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  syncDmDamage(b, 'Test Fighter', 7);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 37 ? true : null;
  }, 8000, 'server party to hold B\'s damage (Fighter 37 HP)');
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () {
    var f = syncCharByName(a, 'Test Fighter');
    return f && f.hp && f.hp.current === 37 ? true : null;
  }, 8000, 'A to adopt B\'s damage outside combat');
  await sleep(100);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  ctx.actual = {
    serverHp: (serverF.hp || {}).current,
    aHp: (aF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Typing survives a remote edit (review of PR #4, 1 Dec 2026): A has
// the Fighter's Notes textarea focused with an uncommitted value when
// B deals 7 damage out of combat. A's tick must NOT re-render the
// sheet under the typing — the render is deferred until focus moves
// — the blur must commit the text to the LIVE character object
// (bindings resolve by id), and the flush + next poll must carry the
// text to the server and back. FAILS on the old code: the tick
// re-renders while typing, so the textarea node is replaced before
// change fires (deferred is false); the text only comes back a poll
// later via the server, so the sheet shows the stale value in
// between.
async function syncTypingSurvivesRemoteEdit(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // A opens the Fighter and focuses the Notes textarea, typing an
  // uncommitted value (no change event yet — exactly like a player
  // mid-sentence). The Fighter's notes start empty, so the section
  // is unlocked and the textarea is rendered.
  syncOpenSheet(a, 'Test Fighter');
  var notes = a.doc.querySelectorAll("[data-f='notes']");
  if (!notes.length) throw new Error('notes textarea not found');
  var ta = notes[0];
  var typed = 'Born in the north, sworn to the road.';
  ta.value = typed;
  ta.focus();
  // B (DM) deals 7 damage out of combat; A ticks while still typing.
  syncDmDamage(b, 'Test Fighter', 7);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 37 ? true : null;
  }, 8000, 'server party to hold B\'s damage (Fighter 37 HP)');
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(100);
  // The tick must NOT have re-rendered: the same textarea node is
  // still in the DOM, still focused, still holding the text.
  var stillThere = a.doc.querySelectorAll("[data-f='notes']")[0] === ta;
  var stillFocused = a.runInCtx('document.activeElement && document.activeElement.tagName === "TEXTAREA"');
  var stillTyped = ta.value === typed;
  // Blur commits the text: a real browser fires change on blur; the
  // harness dispatches it explicitly. The handler must write to the
  // live object (resolved by id), not the detached pre-adopt clone.
  // The change handler also flushes the deferred render at once (it
  // is the commit point), so the sheet shows the typed text with the
  // damage adopted without waiting for the next tick.
  ta.blur();
  ta.dispatch('change');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.notes === typed ? true : null;
  }, 10000, 'server party to hold A\'s typed notes');
  // The next tick flushes the deferred render and adopts the server
  // doc: the sheet must show the typed text with the damage adopted.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(100);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  // Once the notes are non-empty the section locks (isLocked derives
  // locked from non-emptiness), so the re-rendered sheet shows them
  // as a collapsed preview, not a textarea — assert on the sheet
  // text, not on a textarea value.
  ctx.actual = {
    deferred: stillThere && stillFocused && stillTyped,
    serverNotes: serverF.notes || '',
    aNotes: aF.notes || '',
    serverHp: (serverF.hp || {}).current,
    aHp: (aF.hp || {}).current,
    sheetShowsNotes: a.sheetText().indexOf(typed) !== -1,
    toastShowsRefresh: a.getToast().indexOf('Sheet refreshed') === 0,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Polling pauses while the tab is hidden (1 Dec 2026): with a fight
// running the tick interval is 4s, so a hidden tab that kept polling
// would show a versions poll within 5s. A hides through the real
// visibilitychange wiring — the handler must stop the poller — so
// versionsPolls stays flat for 5s; showing again through
// visibilitychange ticks immediately and resumes the loop. FAILS on
// the old code (the 4s timer fires while hidden, so versionsPolls
// rises). The old version of this case called stopPoller/startPoller
// by hand, so it tested only the guard in scheduleSyncTick, never
// the handlers themselves.
async function syncPollerPausesWhenHidden(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  openDMView(a);
  a.clickById('dmStart');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.active ? true : null;
  }, 8000, 'server combat to start');
  // No stopPoller() by hand here: the 4s timer is armed while the
  // fight runs, and the case must prove the visibilitychange handler
  // itself stops it — with stopPoller() called first the case passes
  // on the pre-PR cloud.js too (review of PR #4, 1 Dec 2026).
  var base = a.runInCtx('window.DND_SYNC.stats()').versionsPolls;
  a.runInCtx('document.hidden = true; document.dispatch("visibilitychange");');
  await sleep(5000);
  var hiddenPolls = a.runInCtx('window.DND_SYNC.stats()').versionsPolls - base;
  a.runInCtx('document.hidden = false; document.dispatch("visibilitychange");');
  await waitFor(function () {
    return a.runInCtx('window.DND_SYNC.stats()').versionsPolls > base ? true : null;
  }, 8000, 'polling to resume once visible');
  var resumed = a.runInCtx('window.DND_SYNC.stats()').versionsPolls > base;
  // Let the show handler's syncTickNow().then(scheduleSyncTick) land
  // before stopping the poller, or the reschedule can arm a 4s timer
  // after cleanup and the process never exits on a --only run.
  await sleep(200);
  a.runInCtx('window.DND_SYNC.stopPoller(); document.hidden = false;');
  ctx.actual = { hiddenPolls: hiddenPolls, resumed: resumed };
}

// Show-then-hide (review of PR #4, 1 Dec 2026): the show handler's
// syncTickNow().then(scheduleSyncTick) is still in flight when the
// tab hides again (a quick alt-tab). stopSyncPoller() finds no timer
// to clear, so without the hidden guard in scheduleSyncTick the
// .then re-arms the timer and the hidden tab polls on every
// interval. Hide, then show and hide again inside one task so the
// .then cannot land between them, and assert versionsPolls stays
// flat for 9 s (two 4 s intervals). FAILS on the old code
// (versionsPolls rises by 2 in 9 s).
async function syncPollerShowThenHide(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  openDMView(a);
  a.clickById('dmStart');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.active ? true : null;
  }, 8000, 'server combat to start');
  // No stopPoller() by hand here either: the 4s timer is armed while
  // the fight runs, and the case must prove the guard in
  // scheduleSyncTick itself stops the re-arm.
  a.runInCtx('document.hidden = true; document.dispatch("visibilitychange");');
  await sleep(100);
  // One task: the show tick starts (its versions poll is counted
  // synchronously) but its .then(scheduleSyncTick) cannot run
  // before the second hide lands.
  a.runInCtx('document.hidden = false; document.dispatch("visibilitychange"); document.hidden = true; document.dispatch("visibilitychange");');
  await sleep(100);
  var base = a.runInCtx('window.DND_SYNC.stats()').versionsPolls;
  await sleep(9000);
  var hiddenPolls = a.runInCtx('window.DND_SYNC.stats()').versionsPolls - base;
  a.runInCtx('document.hidden = false; document.dispatch("visibilitychange");');
  await waitFor(function () {
    return a.runInCtx('window.DND_SYNC.stats()').versionsPolls > base ? true : null;
  }, 8000, 'polling to resume once visible');
  var resumed = a.runInCtx('window.DND_SYNC.stats()').versionsPolls > base;
  // Let the show handler's syncTickNow().then(scheduleSyncTick) land
  // before stopping the poller, or the reschedule can arm a 4s timer
  // after cleanup and the process never exits on a --only run.
  await sleep(200);
  a.runInCtx('window.DND_SYNC.stopPoller(); document.hidden = false;');
  ctx.actual = { hiddenPolls: hiddenPolls, resumed: resumed };
}

// Focus survives a deferred sheet render (review of PR #4, 1 Dec
// 2026): A is typing in Notes when B's damage arrives, so the
// render is deferred; A tabs to the Features textarea and the Notes
// change commits, flushing the render while Features is focused.
// The flush must restore focus to the Features textarea in the
// re-rendered sheet, not drop it onto the detached node. FAILS on
// the old code (activeElement is still the detached Features node,
// so it is not the freshly rendered textarea).
async function syncFocusRestoredAfterSheetRefresh(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // A opens the Fighter and focuses the Notes textarea, typing an
  // uncommitted value (no change event yet — exactly like a player
  // mid-sentence). Notes and Features both start empty, so both
  // sections are unlocked and both textareas are rendered.
  syncOpenSheet(a, 'Test Fighter');
  var notes = a.doc.querySelectorAll("[data-f='notes']");
  if (!notes.length) throw new Error('notes textarea not found');
  var features = a.doc.querySelectorAll("[data-f='features']");
  if (!features.length) throw new Error('features textarea not found');
  var ta = notes[0];
  var typed = 'Born in the north, sworn to the road.';
  ta.value = typed;
  ta.focus();
  // B (DM) deals 7 damage out of combat; A ticks while still typing.
  syncDmDamage(b, 'Test Fighter', 7);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 37 ? true : null;
  }, 8000, 'server party to hold B\'s damage (Fighter 37 HP)');
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(100);
  // The tick must NOT have re-rendered: the same textarea node is
  // still in the DOM, still focused, still holding the text.
  var deferred = a.doc.querySelectorAll("[data-f='notes']")[0] === ta;
  // Tab to Features, then commit Notes: the change handler flushes
  // the deferred render while Features is focused. (A real browser
  // fires change on blur after focus has already moved to the next
  // field, so focus Features first, then blur + change Notes.)
  var feat = features[0];
  feat.focus();
  ta.blur();
  ta.dispatch('change');
  await sleep(100);
  // activeElement must be the freshly rendered Features textarea,
  // not the detached pre-render node (which still carries the same
  // data-f, so the identity check is what catches the old code).
  var focusedFeatures = a.runInCtx('document.activeElement && document.activeElement.tagName === "TEXTAREA" && document.activeElement === document.querySelector("[data-f=\'features\']")');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.notes === typed ? true : null;
  }, 10000, 'server party to hold A\'s typed notes');
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  ctx.actual = {
    deferred: deferred,
    focusedFeatures: !!focusedFeatures,
    serverNotes: serverF.notes || '',
    serverHp: (serverF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// In-flight guard covers the party fetch (review 6143093160, 2 Dec
// 2026): syncTickNowRun used to resolve when /api/versions returned,
// so a second tick starting after versions returned but before the
// party GET landed issued a second concurrent GET /api/party. With
// the party GET delayed 2 s, fire two ticks 200 ms apart: the second
// must share the in-flight tick, so exactly one versions poll and
// one party fetch happen. FAILS on the old code (versions +2,
// party fetches +2).
async function syncTickWaitsForPartyFetch(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // B deals 7 damage out of combat, so A's next tick must fetch party.
  syncDmDamage(b, 'Test Fighter', 7);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 37 ? true : null;
  }, 8000, 'server party to hold B\'s damage (Fighter 37 HP)');
  var baseStats = a.runInCtx('window.DND_SYNC.stats()');
  var baseVersions = baseStats.versionsPolls;
  var baseParty = baseStats.fetches.party;
  // Delay the party GET so it is still in flight when the second
  // tick starts. runInCtx returns the evaluated value without
  // awaiting it, so the first tick floats while the test sleeps.
  fc.delayNextGet('party', 2000);
  a.runInCtx('window.__tick1 = window.DND_SYNC.tickNow(); "started"');
  await sleep(200);
  a.runInCtx('window.__tick2 = window.DND_SYNC.tickNow(); "started"');
  await sleep(2500);
  // Let both tick promises settle before reading state.
  await a.runInCtx('Promise.all([window.__tick1, window.__tick2]).then(function () { return "settled"; })');
  var stats = a.runInCtx('window.DND_SYNC.stats()');
  var aF = syncCharByName(a, 'Test Fighter') || {};
  ctx.actual = {
    versionsDelta: stats.versionsPolls - baseVersions,
    partyFetches: stats.fetches.party - baseParty,
    aHp: (aF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Pending init must not block the other stores' polling (PR #19):
// the sync tick's pending gate returned false whenever ANY store
// had not finished init, so one store stuck in init-pending — here
// the rolls GET's body stalls, wedging rollsInitInFlight true
// forever — stopped every store fetching on every tick, and the map
// never updated even though the watcher was visible and the server
// had the move. With the gate fixed, the tick kicks the pending
// init off and still polls versions and fetches the ready stores,
// so A adopts B's token move on the first tick. FAILS on the old
// code (versions +0, map fetches +0, Warlock still at (2,0)).
async function syncTickPendingInitBlocksMap(ctx) {
  var fc = ctx.fc;
  // Stall the body of the next rolls GET: headers arrive, .json()
  // never resolves. The rolls init at load consumes it, so rolls is
  // wedged in init-pending for the whole case.
  fc.stallNextGetBody('rolls');
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  // Drive one tick so the wedge is in force however the load-time
  // init raced, then prove it: the roster's dice-log panel still
  // says "Loading…" (rollsInitDone is false). Captured now, before
  // the 10 s init timeout could heal it on the fixed code.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  a.runInCtx('state.activeId=null; renderRoster(); "ok"');
  var rollsLoading = false;
  try {
    var logEl = a.doc.getElementById('sharedDiceLog');
    rollsLoading = !!logEl && logEl.textContent.indexOf('Loading the shared dice log') !== -1;
  } catch (e) { rollsLoading = false; }
  await openMapFor(a, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].ownerVisitorId === 'v-browser-a-00000001' ? true : null;
  }, 8000, 'server map to hold A\'s claim');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  // B joins, adopts the map, and moves the Warlock as DM.
  var b = syncSheet(ctx, 'B', 'v-browser-b-00000002');
  await waitFor(function () {
    var m = b.runInCtx('map');
    return m && m.tokens && m.tokens.length === 2 ? true : null;
  }, 8000, 'B to adopt A\'s tokens');
  await openMapFor(b, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg' });
  mapDragToken(b, 1, 100, 20, 180, 100);
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[1] && m.tokens[1].x === 4 && m.tokens[1].y === 2 ? true : null;
  }, 8000, 'server map to hold B\'s move');
  var baseStats = a.runInCtx('window.DND_SYNC.stats()');
  // One manual tick: on the old code it returns false at the pending
  // gate (no versions poll, no map fetch); on the fixed code it
  // polls versions and fetches the moved map.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(300);
  var stats = a.runInCtx('window.DND_SYNC.stats()');
  var aMap = a.runInCtx('map');
  var aWarlock = (aMap && aMap.tokens && aMap.tokens[1]) || {};
  ctx.actual = {
    rollsLoading: rollsLoading,
    versionsDelta: stats.versionsPolls - baseStats.versionsPolls,
    mapFetches: stats.fetches.map - baseStats.fetches.map,
    warlockX: aWarlock.x,
    warlockY: aWarlock.y,
  };
}

// Map watcher, live render (11 Dec 2026): a watcher on the Battle
// Map must SEE a remote token move on screen after a real unified
// tick. The suite only ever asserted the in-memory map —
// map-two-browser polls via mapPollNow() and sync-version-poll
// asserts adopted tokens — so a render that never fires passes the
// suite while a real watcher sees nothing move. B opens the map as
// a plain watcher (not DM), A drags the token to (4,2), B ticks
// once through window.DND_SYNC.tickNow(): B's in-memory token AND
// its rendered token element must both move.
async function syncMapWatcherLiveRender(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  await openMapFor(a, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
  mapDragToken(a, 0, 20, 20, 100, 20);
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].x === 2 ? true : null;
  }, 5000, 'fake cloud to hold A\'s dragged token');
  // B joins as a plain watcher (not DM) and opens the map: it adopts
  // A's token at (2,0) at init. Stop B's poller so no background
  // tick adopts the second move before the measured manual tick.
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  await openMapFor(b, { imageUrl: undefined });
  b.runInCtx('window.DND_SYNC.stopPoller()');
  var bMemBefore = b.runInCtx('map').tokens[0] || {};
  var bDomBefore = domTokenPos(b);
  // A drags the same token again, to (4,2); it lands on the server.
  mapDragToken(a, 0, 100, 20, 180, 100);
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].x === 4 && m.tokens[0].y === 2 ? true : null;
  }, 5000, 'fake cloud to hold A\'s second drag');
  var baseStats = b.runInCtx('window.DND_SYNC.stats()');
  // One manual tick through the real unified tick — the live watcher
  // path, not mapPollNow().
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(300);
  var stats = b.runInCtx('window.DND_SYNC.stats()');
  var bMemAfter = b.runInCtx('map').tokens[0] || {};
  var bDomAfter = domTokenPos(b);
  ctx.actual = {
    bMemBeforeX: bMemBefore.x,
    bMemBeforeY: bMemBefore.y,
    bDomBeforeLeft: bDomBefore ? bDomBefore[0] : null,
    bDomBeforeTop: bDomBefore ? bDomBefore[1] : null,
    mapFetches: stats.fetches.map - baseStats.fetches.map,
    bMemAfterX: bMemAfter.x,
    bMemAfterY: bMemAfter.y,
    bDomAfterLeft: bDomAfter ? bDomAfter[0] : null,
    bDomAfterTop: bDomAfter ? bDomAfter[1] : null,
    bServerRev: b.runInCtx('mapServerRev'),
  };
}

// A render deferred at adopt time must flush on the next tick (PR
// #20): the live watcher's sync panel proved the map fetch fired and
// the adopt landed (map fetches 1→2, then stopped — the adopt updated
// mapServerRev, so later ticks early-return on rev equality), yet the
// token never redrew. The flush in mapFetchIfMoved sat AFTER the
// rev-equal early return, so no later tick ever flushed a render
// deferred at adopt time. FAILS on the old code (the rendered token
// stays at (2,0) after the second tick, even though the in-memory
// token moved and the input is long blurred).
async function syncMapDeferredRenderFlushes(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  await openMapFor(a, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
  mapDragToken(a, 0, 20, 20, 100, 20);
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].x === 2 ? true : null;
  }, 5000, 'fake cloud to hold A\'s dragged token');
  // B joins as a plain watcher (not DM) and opens the map: it adopts
  // A's token at (2,0) at init. Stop B's poller so no background
  // tick adopts the second move before the measured manual ticks.
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  await openMapFor(b, { imageUrl: undefined });
  b.runInCtx('window.DND_SYNC.stopPoller()');
  var bDomBefore = domTokenPos(b);
  // B is typing in the map identity picker (a <select>, so
  // mapIsTyping() is true) when the remote move lands.
  var identPick = b.doc.getElementById('mapIdentityPick');
  if (!identPick) throw new Error('mapIdentityPick not found');
  identPick.focus();
  var typing = b.runInCtx('document.activeElement && document.activeElement.tagName === "SELECT"');
  // A drags the same token again, to (4,2); it lands on the server.
  mapDragToken(a, 0, 100, 20, 180, 100);
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].x === 4 && m.tokens[0].y === 2 ? true : null;
  }, 5000, 'fake cloud to hold A\'s second drag');
  var baseStats = b.runInCtx('window.DND_SYNC.stats()');
  // One manual tick while still typing: fetches, adopts, defers.
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(300);
  var deferred = b.runInCtx('mapRenderPending');
  var bDomDeferred = domTokenPos(b);
  var bMemAfter = b.runInCtx('map').tokens[0] || {};
  // Typing ends; the next tick must flush the pending render even
  // though the rev has not moved since the adopt (no second fetch).
  identPick.blur();
  var stats2 = b.runInCtx('window.DND_SYNC.stats()');
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(300);
  var stats = b.runInCtx('window.DND_SYNC.stats()');
  var bDomAfter = domTokenPos(b);
  ctx.actual = {
    typing: !!typing,
    deferred: !!deferred,
    bDomBeforeLeft: bDomBefore ? bDomBefore[0] : null,
    bDomBeforeTop: bDomBefore ? bDomBefore[1] : null,
    mapFetches: stats.fetches.map - baseStats.fetches.map,
    mapFetchesSecondTick: stats.fetches.map - stats2.fetches.map,
    bMemAfterX: bMemAfter.x,
    bMemAfterY: bMemAfter.y,
    bDomDeferredLeft: bDomDeferred ? bDomDeferred[0] : null,
    bDomDeferredTop: bDomDeferred ? bDomDeferred[1] : null,
    bDomAfterLeft: bDomAfter ? bDomAfter[0] : null,
    bDomAfterTop: bDomAfter ? bDomAfter[1] : null,
    bServerRev: b.runInCtx('mapServerRev'),
  };
}

// Read a token element's rendered position (left/top in px) from the
// DOM — the thing a watcher actually sees, as opposed to the
// in-memory map object. Returns [left, top] or null when no token
// element is rendered.
function domTokenPos(s) {
  var els = mapTokenEls(s);
  if (!els.length) return null;
  var style = els[0].getAttribute('style') || '';
  var mL = style.match(/left:(-?\d+)px/);
  var mT = style.match(/top:(-?\d+)px/);
  return [mL ? +mL[1] : null, mT ? +mT[1] : null];
}

// A stalled init body must time out and retry (PR #19): rollsInit
// raced only fetch(), so a rolls GET whose body never arrives left
// rollsInitInFlight true forever and the dice log sat on "Loading…"
// for the whole session. With the init fetch+body raced against the
// 10 s timeout, the first init rejects, the flag clears, and the
// next tick retries the init against the healthy server — the log
// loads. FAILS on the old code (still "Loading…" after the timeout
// and a tick).
async function syncTickStalledRollsInitRecovers(ctx) {
  var fc = ctx.fc;
  fc.stallNextGetBody('rolls');
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  // Prove the wedge is in force at the start (panel still loading).
  var rollsLoading = false;
  try {
    a.runInCtx('state.activeId=null; renderRoster(); "ok"');
    var logEl = a.doc.getElementById('sharedDiceLog');
    rollsLoading = !!logEl && logEl.textContent.indexOf('Loading the shared dice log') !== -1;
  } catch (e) { rollsLoading = false; }
  // Wait out the 10 s init timeout, then tick: the tick retries the
  // init (fresh GET, the stall was one-shot) and the log loads.
  await sleep(12000);
  await a.runInCtx('window.DND_SYNC.tickNow()');
  var recovered = false;
  try {
    await waitFor(function () {
      try {
        a.runInCtx('state.activeId=null; renderRoster(); "ok"');
        var el = a.doc.getElementById('sharedDiceLog');
        return el && el.textContent.indexOf('No rolls yet') !== -1 ? true : null;
      } catch (e) { return null; }
    }, 3000, 'rolls init to recover and the dice log to load');
    recovered = true;
  } catch (e) { /* fall through: recovered stays false */ }
  ctx.actual = {
    rollsLoading: rollsLoading,
    rollsRecovered: recovered,
  };
}

// Post-200 catch-up must not fetch the party unconditionally
// (review 6153571900, 2 Dec 2026): with the fight gate gone, the
// old partyFetchIfMoved(null) catch-up ran after every flush, so
// each out-of-combat save cost a POST plus a full GET /api/party.
// The catch-up is now one syncTickNow() — a versions read, and a
// party GET only if the versions say the party moved since the
// flush's adopt. B makes 3 DM-damage edits with both pollers
// stopped; the versions counter must rise by exactly 3 (one
// catch-up tick per flush) and the party-fetch counter must not
// move at all. FAILS on the old code (party fetches +3).
async function syncFlushCatchupNoExtraPartyFetch(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  var baseStats = b.runInCtx('window.DND_SYNC.stats()');
  var baseVersions = baseStats.versionsPolls;
  var baseParty = baseStats.fetches.party;
  // Three DM-damage edits, waiting for each flush to land before
  // the next so they do not coalesce into one debounce window.
  var wantHp = [37, 30, 23];
  for (var i = 0; i < 3; i++) {
    syncDmDamage(b, 'Test Fighter', 7);
    await waitFor((function (hp) {
      return function () {
        var f = syncServerChars(ctx, 'Test Fighter');
        return f && f.hp && f.hp.current === hp ? true : null;
      };
    })(wantHp[i]), 8000, 'server party to hold damage ' + (i + 1) + ' (Fighter ' + wantHp[i] + ' HP)');
  }
  // Wait for all three catch-up ticks to have started (the versions
  // counter rises when the tick starts), then let the rounds settle
  // so any party GET they issue has been counted before reading.
  // On the old code there is no catch-up tick at all, so this
  // waitFor times out — fall through and let the numbers fail it
  // (versions +0, party fetches +3), the way
  // sync-field-dm-damage-vs-roll falls through to its actuals.
  try {
    await waitFor(function () {
      var s = b.runInCtx('window.DND_SYNC.stats()');
      return s.versionsPolls >= baseVersions + 3 ? true : null;
    }, 8000, 'B\'s three catch-up ticks to run');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(500);
  var stats = b.runInCtx('window.DND_SYNC.stats()');
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  ctx.actual = {
    versionsDelta: stats.versionsPolls - baseVersions,
    partyFetches: stats.fetches.party - baseParty,
    serverHp: (serverF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Stalled response body must not stop polling (review 6145098172,
// 2 Dec 2026): fetchTimeout races only fetch(), so a party GET whose
// body never arrives leaves syncTickInFlight set forever and every
// later tick returns the same pending promise. With the store round
// raced against its own timeout, the first tick resolves (the guard
// clears) and a second tick fetches party afresh and adopts the
// damage. The timeout is shortened to 400 ms through the
// DND_SYNC._storeRoundTimeoutMs seam so the case does not wait the
// production 12 s; the stall is one-shot, so the second tick's GET
// is normal. The tick promises are deliberately NOT awaited: on the
// old code the first tick never resolves, so awaiting it would hang
// the case instead of failing it on the numbers. FAILS on the old
// code (versions +1, party fetches +1, A still at 44 HP — the second
// tick shares the hung first tick).
async function syncTickStalledBodyResumes(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // B deals 7 damage out of combat, so A's next tick must fetch party.
  syncDmDamage(b, 'Test Fighter', 7);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 37 ? true : null;
  }, 8000, 'server party to hold B\'s damage (Fighter 37 HP)');
  var baseStats = a.runInCtx('window.DND_SYNC.stats()');
  var baseVersions = baseStats.versionsPolls;
  var baseParty = baseStats.fetches.party;
  // Shorten the store-round timeout for this case only (fresh
  // browsers per case, so no restore is needed).
  a.runInCtx('window.DND_SYNC._storeRoundTimeoutMs = 400; "armed"');
  // Stall the body of the next party GET: headers arrive, .json()
  // never resolves. runInCtx returns without awaiting, so the first
  // tick floats while the test sleeps past the 400 ms timeout.
  fc.stallNextGetBody('party');
  a.runInCtx('window.__tick1 = window.DND_SYNC.tickNow(); "started"');
  await sleep(1000);
  // The first tick must have resolved by now (timeout fired) — fire
  // a second tick, which must start a fresh round, not share the hung
  // first one.
  a.runInCtx('window.__tick2 = window.DND_SYNC.tickNow(); "started"');
  await sleep(1500);
  var stats = a.runInCtx('window.DND_SYNC.stats()');
  var aF = syncCharByName(a, 'Test Fighter') || {};
  ctx.actual = {
    versionsDelta: stats.versionsPolls - baseVersions,
    partyFetches: stats.fetches.party - baseParty,
    aHp: (aF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Focus restores to the right id-less row (review 6143093160, 2 Dec
// 2026): when a row has no id, flushSheetRender built the selector
// as [data-arr='x'][data-k='y'] with no data-i, so querySelector
// focused the FIRST row of the array, not the row the player was
// on. The harness mints ids for fixture rows, so the case strips
// them — and flushes the strip to the server first, so local still
// equals the adopted baseline. Without that, the merge takes the
// in-place path, never calls requestSheetRender, the deferred
// render is never pending and the case passes vacuously on the
// stale sheet. Uses the attacks array: the inventory change
// handler re-renders the sheet itself before the flush runs, which
// clears the pending flag, so an inventory row can never reach the
// focus restore through the commit path. FAILS on the old code
// (activeElement is row 0, Longsword).
async function syncFocusRestoredIdlessRow(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // Strip the harness-minted attack ids (atk-longsword etc.) so the
  // rows render with data-id="" like legacy rows, and record the
  // strip as an updateCharacter intent so it flushes to the server:
  // A's flush-success adopt then makes the baseline id-less too.
  syncOpenSheet(a, 'Test Fighter');
  a.switchTab('combat');
  a.runInCtx('(function(){ var ch = null; state.characters.forEach(function(c){ if (c.name === "Test Fighter") ch = c; }); var before = JSON.parse(JSON.stringify(ch)); ch.attacks.forEach(function(it){ delete it.id; }); recordCharacterFieldChanges(ch.id, before, ch, false); save(); })()');
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.attacks && f.attacks.length === 3 && f.attacks[0] && f.attacks[0].id === undefined ? true : null;
  }, 10000, 'server party to hold A\'s id-less attacks');
  // Let the flush-success adopt settle so partyAdopted (the merge
  // baseline) is the id-less doc too, then re-render: the strip did
  // not re-render the open sheet by itself.
  await sleep(500);
  a.T.renderSheet();
  var inputs = a.doc.querySelectorAll("[data-arr='attacks'][data-k='name']");
  if (inputs.length !== 3) throw new Error('expected 3 attack name inputs, found ' + inputs.length);
  var ids = inputs.map(function (el) { return el.getAttribute('data-id'); });
  if (ids.join(',') !== ',,') throw new Error('expected id-less rows, got ids: ' + ids.join(','));
  var row1 = inputs[1];
  row1.value = 'Rapier';
  row1.focus();
  // B (DM) deals 7 damage out of combat; A ticks while still typing.
  syncDmDamage(b, 'Test Fighter', 7);
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.hp && f.hp.current === 37 ? true : null;
  }, 8000, 'server party to hold B\'s damage (Fighter 37 HP)');
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(100);
  // The tick must NOT have re-rendered: the same input node is
  // still in the DOM, still focused, still holding the text.
  var deferred = a.doc.querySelectorAll("[data-arr='attacks'][data-k='name']")[1] === row1;
  // Focus row 2 (Dagger), then commit row 1: the change handler
  // flushes the deferred render while row 2 is focused, and the
  // flush must restore focus to the freshly rendered row-2 input —
  // not row 0, which the old selector (no data-i) matches first.
  // The toast proves the flush actually ran: without it the case
  // would pass vacuously on the stale (never re-rendered) sheet.
  var row2 = a.doc.querySelectorAll("[data-arr='attacks'][data-k='name']")[2];
  row2.focus();
  row1.blur();
  row1.dispatch('change');
  await sleep(100);
  // Compare inside the ctx (as the Features focus case does): the
  // element runInCtx returns is not identical to the Node-side
  // querySelectorAll node, so the identity check must run there.
  var focusedRow2 = a.runInCtx('document.activeElement && document.activeElement.tagName === "INPUT" && document.activeElement === document.querySelectorAll("[data-arr=\'attacks\'][data-k=\'name\']")[2]');
  var focusedValue = a.runInCtx('document.activeElement && document.activeElement.value !== undefined ? document.activeElement.value : ""');
  var toastShowsRefresh = a.getToast().indexOf('Sheet refreshed') === 0;
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.attacks && f.attacks.length === 3 && f.attacks[1] && f.attacks[1].name === 'Rapier' ? true : null;
  }, 10000, 'server party to hold A\'s rename (Shortsword -> Rapier)');
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  ctx.actual = {
    deferred: deferred,
    focusedRow2: focusedRow2,
    focusedValue: focusedValue,
    toastShowsRefresh: toastShowsRefresh,
    serverAttacks: ((serverF.attacks || []).map(function (it) { return it.name; })).join(','),
    serverHp: (serverF.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Stale index (reviews of PR #4, 1 Dec 2026): A edits inventory row
// 1's name (Torch) while B deletes row 0 (Rope). A's sheet still
// shows the pre-delete rows, and the change must resolve the row by
// id (item-b), not by its render-time index — on the old code the
// rename lands on Rations, which slid into row 1 after B's delete,
// and the server ends [Torch, Lantern]. FAILS on the old code.
async function syncStaleIndexRowById(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // A opens the Fighter's inventory tab and focuses row 1's name
  // input (Torch), typing an uncommitted value.
  syncOpenSheet(a, 'Test Fighter');
  a.switchTab('inventory');
  var inputs = a.doc.querySelectorAll("[data-arr='inventory'][data-k='name']");
  if (inputs.length !== 3) throw new Error('expected 3 inventory name inputs, found ' + inputs.length);
  var row1 = inputs[1];
  // No data-id assertion here: on the pre-fix tree the rows carry no
  // data-id at all, and the case must FAIL on the wrong rename
  // (server 'Torch,Lantern'), not ERROR on the missing attribute.
  row1.value = 'Lantern';
  row1.focus();
  // B deletes row 0 (Rope) on its own browser; A ticks while still
  // typing, so the render is deferred and the stale input stays.
  syncOpenSheet(b, 'Test Fighter');
  b.switchTab('inventory');
  var delBtns = b.doc.querySelectorAll('[data-delitem]');
  if (delBtns.length !== 3) throw new Error('B expected 3 delete buttons, found ' + delBtns.length);
  delBtns[0].click();
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.inventory && f.inventory.length === 2 ? true : null;
  }, 8000, 'server party to hold B\'s delete (2 items)');
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(100);
  // The tick must NOT have re-rendered: the same input node is
  // still in the DOM, still focused, still holding 'Lantern'.
  var stillThere = a.doc.querySelectorAll("[data-arr='inventory'][data-k='name']")[1] === row1;
  var stillFocused = a.runInCtx('document.activeElement && document.activeElement.tagName === "INPUT"');
  var stillTyped = row1.value === 'Lantern';
  // Blur commits the text: the handler must resolve Torch by id,
  // not by the render-time index 1 (which now points at Rations).
  row1.blur();
  row1.dispatch('change');
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.inventory && f.inventory.length === 2 && f.inventory[0] && f.inventory[0].name === 'Lantern' ? true : null;
    }, 10000, 'server party to hold A\'s rename (Lantern first)');
  } catch (e) { /* fall through to the actuals below */ }
  // The next tick flushes the deferred render: the sheet must show
  // Lantern then Rations.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(100);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  ctx.actual = {
    deferred: stillThere && stillFocused && stillTyped,
    serverInventory: (serverF.inventory || []).map(function (it) { return it.name; }).join(','),
    aInventory: (aF.inventory || []).map(function (it) { return it.name; }).join(','),
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

// Prune must never drop a never-sent intent (review fix 1): A
// toggles the Fighter's Prone condition on then off inside one
// debounce window, so the queue holds [on, off] and the adopted
// doc still has conditions []. B's roll moves the party rev, so
// A's flush 409s and the adopt prunes — on the old code the prune
// drops the "off" (it matches the doc) and the retry sends only
// the "on", leaving the server Prone. FAILS on the old code
// (server conditions ['Prone']); the fix keeps both intents and
// the server ends [].
async function syncIntentPruneUnsentAba(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // B rolls (bumps the party rev) so A's flush will 409.
  syncOpenSheet(b, 'Test Fighter');
  syncRollAbility(b, 'str', 14); // 14 + 3 = 17
  await waitFor(function () {
    var f = syncServerChars(ctx, 'Test Fighter');
    return f && f.diceLog && f.diceLog.length === 1 ? true : null;
  }, 8000, 'server party to hold B\'s roll');
  var revAfterRoll = fc.store.party.serverRev;
  // A toggles Prone on then off, synchronously — both intents land
  // in the queue inside one 800ms debounce window.
  syncToggleCondition(a, 'Test Fighter', 'Prone');
  syncToggleCondition(a, 'Test Fighter', 'Prone');
  // A's flush 409s on the stale baseRev, adopts (prunes), retries.
  // Wait for the retry to land (rev +1), on either behaviour.
  try {
    await waitFor(function () {
      return fc.store.party && fc.store.party.serverRev === revAfterRoll + 1 ? true : null;
    }, 10000, 'server party to hold A\'s retry (rev +1)');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aF = syncCharByName(a, 'Test Fighter') || {};
  ctx.actual = {
    serverConditions: (serverF.conditions || []).join(','),
    aConditions: (aF.conditions || []).join(','),
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    serverRolls: (serverF.diceLog || []).length,
  };
}

// Same shape on the map (review fix 1): A drags the Fighter token
// to (5,5) then back to (0,0) inside one debounce window, so the
// queue holds [move (5,5), move (0,0)] and the adopted doc still
// has the token at (0,0). A remote write lands and A polls it in
// before its own flush — on the old code the poll's adopt prunes
// the "back" move (it matches the doc) and the flush sends only
// (5,5). FAILS on the old code (server Fighter (5,5)); the fix
// keeps both moves and the server ends (0,0).
async function syncIntentPruneUnsentMap(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  await openMapFor(a, { dm: true, imageUrl: 'https://example.com/maps/tavern.jpg', claimIndex: 0 });
  await waitFor(function () {
    var m = fc.store.map;
    return m && m.tokens && m.tokens[0] && m.tokens[0].ownerVisitorId === 'v-browser-a-00000001' ? true : null;
  }, 8000, 'server map to hold A\'s claim');
  // A drags the Fighter to (5,5) then back to (0,0), synchronously.
  mapDragToken(a, 0, 20, 20, 220, 220); // (0,0) -> (5,5)
  mapDragToken(a, 0, 220, 220, 20, 20); // (5,5) -> (0,0)
  // A remote write lands on the server (another browser moved the
  // Warlock to (5,5)); A polls it in before its own flush fires.
  var m0 = fc.store.map;
  var remote = JSON.parse(JSON.stringify(m0));
  remote.tokens[1].x = 5; remote.tokens[1].y = 5;
  remote.serverRev = m0.serverRev + 1; remote.rev = remote.serverRev;
  remote.writeId = 'w-remote-prune-map';
  remote.updatedAt = new Date().toISOString();
  fc.store.map = remote;
  await a.runInCtx('mapPollNow()');
  // A's flush sends the queue (pruned on old code, whole on new).
  try {
    await waitFor(function () {
      var m = fc.store.map;
      return m && m.serverRev === remote.serverRev + 1 ? true : null;
    }, 10000, 'server map to hold A\'s flush (rev +1)');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var server = fc.store.map;
  ctx.actual = {
    serverRev: server.serverRev,
    fighterX: server.tokens[0].x, fighterY: server.tokens[0].y,
    warlockX: server.tokens[1].x, warlockY: server.tokens[1].y,
  };
}

// Count-based drain after a concurrent prune deletes unsent intents
// (review fix 2): A's roll + slot spend POST lands on the server
// but its 200 is delayed; while it is in flight A deals 7 damage
// and toggles Prone, then polls. On the old code the poll adopts
// the landed write, prunes the sent head, and the 200's
// splice(0, 2) deletes the damage and the toggle. FAILS on the old
// code (server HP 32, conditions []); the fix skips the poll while
// in flight and drains by identity, so both land (server HP 30,
// temp 0, conditions ['Prone']).
async function syncIntentSpliceAfterPrune(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // A fight must be running for the party to be polled at all
  // (partyFetchIfMoved returns early outside a fight).
  openDMView(a);
  a.clickById('dmStart');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.active ? true : null;
  }, 8000, 'server combat to start');
  // A's roll + slot spend POST lands at once but the 200 is held
  // back 1500ms, so the write is on the server while the response
  // is still in flight.
  fc.delayNextPostResponse('party', 1500);
  syncOpenSheet(a, 'Test Warlock');
  syncRollAbility(a, 'str', 14); // 14 + 0 = 14
  a.switchTab('spells');
  var pips = a.doc.querySelectorAll('[data-slot]');
  var pip = pips.find(function (p) {
    return p.getAttribute('data-slot') === '3' && p.getAttribute('data-sloti') === '1';
  });
  if (!pip) throw new Error('slot pip not found: level 3 index 1');
  pip.click();
  // Wait for the POST to land on the server (roll in the log) while
  // the 200 is still held back.
  await waitFor(function () {
    var w = syncServerChars(ctx, 'Test Warlock');
    return w && w.diceLog && w.diceLog.length === 1 ? true : null;
  }, 8000, 'server party to hold A\'s roll (POST landed, 200 pending)');
  // While the response is in flight: A deals 7 damage (temp 5
  // absorbs, 32 -> 30, temp 0) and toggles Prone — both queue
  // behind the sent batch.
  syncDmDamage(a, 'Test Warlock', 7);
  syncToggleCondition(a, 'Test Warlock', 'Prone');
  // A polls now: the versions check fires (its own write moved the
  // rev) while the POST response has not arrived.
  await a.runInCtx('window.DND_SYNC.tickNow()');
  await sleep(300); // let the poll's adopt finish before the 200 lands
  // The 200 arrives, the drain runs, and the queued damage +
  // toggle flush chained. Wait for the damage to land (on old
  // code it never does — fall through to the actuals).
  try {
    await waitFor(function () {
      var w = syncServerChars(ctx, 'Test Warlock');
      return w && w.hp && w.hp.current === 30 && w.hp.temp === 0 ? true : null;
    }, 10000, 'server party to hold the damage (Warlock 30 HP, temp 0)');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverW = syncServerChars(ctx, 'Test Warlock') || {};
  var aW = syncCharByName(a, 'Test Warlock') || {};
  ctx.actual = {
    serverHp: (serverW.hp || {}).current, serverTemp: (serverW.hp || {}).temp,
    serverConditions: (serverW.conditions || []).join(','),
    serverRolls: (serverW.diceLog || []).length,
    serverSlots3Used: ((serverW.spellSlots || {})['3'] || {}).used,
    aHp: (aW.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
  };
}

/* 409-handler ordering (PR #3 second review, 1 Dec 2026): a lost
   200 must not re-send every landed intent. A records two intents
   in one flush batch (a condition toggle = updateCharacter, and a
   new character = upsertCharacter); the POST lands but the response
   is lost (applyThenFailPost), so A's .catch schedules the retry
   ~2s later. Meanwhile B adopts the batch and deals 7 damage to
   the new character — the concurrent edit the retry must not
   clobber. The retry fires with the stale baseRev and gets a 409:
   the handler must ADOPT (and prune) FIRST, so both landed intents
   are dropped, and only then resolve. On the unfixed code the
   handler resolves before the adopt, the prune has nothing to work
   with, and the retry re-sends the upsert — New Hero is back to
   10 HP at rev 4 instead of 3 at rev 3. */
async function syncIntent409Lost200(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  /* A fight must be running for the party to be polled at all
     (partyFetchIfMoved returns early outside a fight — the PR #4
     out-of-combat polling is stacked above this branch). A starts
     it; B adopts the combat doc so B can poll the party too. */
  openDMView(a);
  a.clickById('dmStart');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.active ? true : null;
  }, 8000, 'server combat to start');
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () { return b.runInCtx('combat.active') ? true : null; }, 8000, 'B did not adopt the fight');
  /* Two intents in one flush batch: the toggle's save() queues the
     flush, the add's save() resets the same 800ms timer. */
  syncToggleCondition(a, 'Test Fighter', 'Prone');
  a.runInCtx('state.activeId=null; renderRoster();');
  a.clickById('btnAddTop');
  /* Arm the fault before the 800ms debounce fires: the POST lands
     but its response is lost. */
  fc.applyThenFailPost('party', true);
  await waitFor(function () { var p = fc.store.party; return p && p.serverRev === 2 ? true : null; }, 8000, 'A lost-200 batch did not land (rev 2)');
  /* B adopts the batch, then deals 7 damage to New Hero (10 -> 3)
     — the concurrent edit the retry must not clobber. */
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () { return b.T.state.characters.length === 3 ? true : null; }, 8000, 'B did not adopt the new character');
  syncDmDamage(b, 'New Hero', 7);
  await b.runInCtx('window.DND_CLOUD.saveNow()');
  await waitFor(function () { var p = fc.store.party; return p && p.serverRev === 3 ? true : null; }, 8000, 'B damage did not land (rev 3)');
  /* A's retry fires with the stale baseRev, gets a 409, adopts
     (pruning both landed intents) and resolves; the queue empties. */
  await waitFor(function () { return a.runInCtx('partyIntents.length') === 0 ? true : null; }, 10000, 'A queue did not drain after the 409 retry');
  /* The 409 adopt refreshes the dropped ADD from the adopted doc,
     so A's LOCAL New Hero must match the server (3 HP, not the
     pre-adopt 10): the refresh is what fixes the stale local copy,
     and asserting it here covers the refresh. */
  var serverHero = syncServerChars(ctx, 'New Hero') || {};
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  var aHero = syncCharByName(a, 'New Hero') || {};
  ctx.actual = {
    serverHeroHp: (serverHero.hp || {}).current,
    serverHeroTemp: (serverHero.hp || {}).temp,
    serverConditions: (serverF.conditions || []).join(','),
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    aHeroHp: (aHero.hp || {}).current,
  };
}

/* 409 drops a whole-sheet replace (PR #3 third review, 1 Dec 2026):
   B rolls (moves the rev), then A replaces the Fighter in place
   with a Foundry import (same id, name and level changed) and
   flushes with a stale baseRev, so the POST 409s. The prune must
   NOT drop the replace as "already reflected" — the id existed
   before the op was recorded, so existence proves nothing — and
   the pruned-add refresh must not overwrite the local copy with
   the server's. FAILS on the unfixed code (the import vanishes
   from both sides: server "Test Fighter:5", local "Test Fighter:5",
   queue 0). */
async function syncIntent409ReplaceSheet(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  // B rolls on the WARLOCK (bumps the party rev) so A's flush will
  // 409. Deliberately not on the Fighter: a whole-sheet replace
  // overwrites the target's dice log, so a roll on the Fighter
  // would be wiped by the replace and the divergence guard would
  // (rightly) flag B's local roll as uncovered.
  syncOpenSheet(b, 'Test Warlock');
  syncRollAbility(b, 'cha', 14); // 14 + 4 = 18
  await waitFor(function () {
    var w = syncServerChars(ctx, 'Test Warlock');
    return w && w.diceLog && w.diceLog.length === 1 ? true : null;
  }, 8000, 'server party to hold B\'s roll');
  var revAfterRoll = fc.store.party.serverRev;
  // A replaces the Fighter in place with a Foundry import: same id,
  // new name and level. This is what the "Replace sheet" handler
  // does (bindings.js: replace the object in state.characters,
  // record the upsert tagged _replace, save, re-render) minus the
  // file read and confirm modal, which the harness cannot drive.
  syncOpenSheet(a, 'Test Fighter');
  a.runInCtx('(function () { var chars = state.characters; var i = -1; for (var k = 0; k < chars.length; k++) if (chars[k].name === "Test Fighter") i = k; if (i === -1) throw new Error("Fighter not found"); var c = JSON.parse(JSON.stringify(chars[i])); c.name = "Imported Fighter"; c.level = 9; chars[i] = c; recordPartyIntent({ op: "upsertCharacter", character: c, _replace: true }); save(); renderSheet(); })()');
  // A's flush 409s on the stale baseRev, adopts, retries with the
  // fresh baseRev. Wait for the retry to land (rev +1).
  try {
    await waitFor(function () {
      return fc.store.party && fc.store.party.serverRev === revAfterRoll + 1 ? true : null;
    }, 10000, 'server party to hold A\'s replace (rev +1)');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverF = syncServerChars(ctx, 'Test Fighter') || syncServerChars(ctx, 'Imported Fighter') || {};
  var aF = null;
  try { aF = syncCharByName(a, 'Imported Fighter'); } catch (e) { try { aF = syncCharByName(a, 'Test Fighter'); } catch (e2) { aF = {}; } }
  ctx.actual = {
    serverName: serverF.name,
    serverLevel: serverF.level,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    aName: aF.name,
    aLevel: aF.level,
    aQueue: a.runInCtx('partyIntents.length'),
  };
}

/* Non-numeric appendRoll blocks the queue (PR #3 third review, 1 Dec
   2026): A casts a cantrip (total "—") then a levelled spell (total
   "Cast"). The server rejects both totals with a 400 for the whole
   batch, and the flush treats a 400 as transient — so on the unfixed
   code the slot spend never lands and the queue stays blocked until
   reload. The fix drops the non-numeric appendRoll at record time,
   so only the slot spend (updateCharacter) is sent and it lands.
   FAILS on the unfixed code (server slots stay 1, rev stays 1,
   queue stays non-empty). The cast announcements stay in the LOCAL
   log on both versions — only the sync intent is dropped. */
async function syncIntentSpellCastBlocksQueue(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  syncOpenSheet(a, 'Test Warlock');
  a.switchTab('spells');
  a.clickData('data-cast', '0'); // Eldritch Blast (cantrip): total "—"
  a.clickData('data-cast', '2'); // Hunger of Hadar (level 3): total "Cast"
  // The slot spend lands on the fixed code (one flush, ~800ms
  // debounce + POST). On the unfixed code the batch 400s and the
  // retry loop re-400s, so the spend never lands — wait long
  // enough to tell the two apart, then read the actuals.
  try {
    await waitFor(function () {
      var w = syncServerChars(ctx, 'Test Warlock');
      return w && w.spellSlots && w.spellSlots['3'] && w.spellSlots['3'].used === 2 ? true : null;
    }, 6000, 'server Warlock to hold the slot spend');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverW = syncServerChars(ctx, 'Test Warlock') || {};
  var aW = syncCharByName(a, 'Test Warlock') || {};
  ctx.actual = {
    serverSlots3Used: ((serverW.spellSlots || {})['3'] || {}).used,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    aQueue: a.runInCtx('partyIntents.length'),
    aLocalLog: (aW.diceLog || []).length,
    serverLog: (serverW.diceLog || []).length,
  };
}

// Edit a character's notes through the sheet's own UI: open the
// sheet, unlock the notes section, type into the textarea, fire
// change (blur) — the [data-f] handler records the updateCharacter
// intent and saves.
function syncEditNotes(s, name, text) {
  syncOpenSheet(s, name);
  var lockBtns = s.doc.querySelectorAll('[data-locktoggle]');
  var lockBtn = lockBtns.find(function (e) { return e.getAttribute('data-locktoggle') === 'notes'; });
  if (lockBtn && /Edit/.test(lockBtn.textContent || '')) lockBtn.click();
  var tas = s.doc.querySelectorAll('[data-f]');
  var ta = tas.find(function (e) { return e.getAttribute('data-f') === 'notes'; });
  if (!ta) throw new Error('notes textarea not found for ' + name);
  ta.value = text;
  ta.dispatch('change');
}

/* Pruned-add refresh discards a later queued edit (PR #3 third
   review, 1 Dec 2026): after the lost 200, A edits New Hero's
   notes, then B writes, and A's flush 409s. The refresh replaces
   A's local New Hero with the adopted copy — wiping the notes edit
   from the UI — and the flush-success adopt then keeps the stale
   local value, so the sheet never converges back. The fix folds the
   still-queued intents onto the refreshed clone. FAILS on the
   unfixed code (A's local notes stay "" while the server holds
   "A typed this"). */
async function syncIntent409RefreshKeepsLaterEdit(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  /* A fight must be running for the party to be polled at all
     (partyFetchIfMoved returns early outside a fight). */
  openDMView(a);
  a.clickById('dmStart');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.active ? true : null;
  }, 8000, 'server combat to start');
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () { return b.runInCtx('combat.active') ? true : null; }, 8000, 'B did not adopt the fight');
  /* Two intents in one flush batch: the toggle's save() queues the
     flush, the add's save() resets the same 800ms timer. */
  syncToggleCondition(a, 'Test Fighter', 'Prone');
  a.runInCtx('state.activeId=null; renderRoster();');
  a.clickById('btnAddTop');
  /* Arm the fault before the 800ms debounce fires: the POST lands
     but its response is lost. */
  fc.applyThenFailPost('party', true);
  await waitFor(function () { var p = fc.store.party; return p && p.serverRev === 2 ? true : null; }, 8000, 'A lost-200 batch did not land (rev 2)');
  /* A edits New Hero's notes BEFORE the ~2s retry fires: the edit
     is still queued when the 409 adopt refreshes the dropped add. */
  syncEditNotes(a, 'New Hero', 'A typed this');
  /* B adopts the batch, then deals 7 damage to New Hero (10 -> 3). */
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () { return b.T.state.characters.length === 3 ? true : null; }, 8000, 'B did not adopt the new character');
  syncDmDamage(b, 'New Hero', 7);
  await b.runInCtx('window.DND_CLOUD.saveNow()');
  await waitFor(function () { var p = fc.store.party; return p && p.serverRev === 3 ? true : null; }, 8000, 'B damage did not land (rev 3)');
  /* A's retry fires with the stale baseRev, gets a 409, adopts
     (pruning both landed intents, refreshing the dropped add) and
     resolves; the chained retry sends the notes edit. */
  await waitFor(function () { return a.runInCtx('partyIntents.length') === 0 ? true : null; }, 10000, 'A queue did not drain after the 409 retry');
  await waitFor(function () { var p = fc.store.party; return p && p.serverRev === 4 ? true : null; }, 10000, 'A notes edit did not land (rev 4)');
  await sleep(300);
  var serverHero = syncServerChars(ctx, 'New Hero') || {};
  var aHero = syncCharByName(a, 'New Hero') || {};
  ctx.actual = {
    serverNotes: serverHero.notes || '',
    aNotes: aHero.notes || '',
    serverHeroHp: (serverHero.hp || {}).current,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    aQueue: a.runInCtx('partyIntents.length'),
  };
}

/* 400 drop-and-reflush (PR #3 fourth review, 1 Dec 2026): the roster
   is full at 50, so a batch [notes edit (valid), add 51st character
   (upsert, invalid)] 400s with failedOpIndex 1. The fix drops only
   the upsert and re-flushes the notes edit; a later edit must still
   flow. The refused character is deleted locally afterwards, so the
   sheet has no uncovered local change (the dropped upsert leaves
   "New Hero" local-only, which the divergence guard would flag).
   FAILS on the old code (the queue stays blocked: the notes never
   land, rev stays 1, queue stays 2). */
async function syncIntent400DropAndReflush(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  /* Two intents in one flush batch: the notes edit's save() queues
     the flush, the add's save() resets the same 800ms timer. */
  syncEditNotes(a, 'Test Fighter', 'Full roster notes');
  a.runInCtx('state.activeId=null; renderRoster();');
  a.clickById('btnAddTop'); // "New Hero", the 51st character
  /* The batch 400s (failedOpIndex 1); the fixed client drops the
     upsert and re-flushes the notes edit. On the old code the queue
     stays blocked — wait long enough to tell the two apart. */
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.notes === 'Full roster notes' ? true : null;
    }, 8000, 'server Fighter to hold the notes edit after the 400 drop');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  /* The fix persists the removal and re-renders (sixth review,
     6143187294): the sheet must no longer show the removed
     character and localStorage must hold 50, not 51. Capture both
     HERE — the later edit below re-opens a sheet and re-saves, so
     a read at the end would prove nothing. */
  var dropSheetHidden = a.runInCtx("document.getElementById('viewSheet').style.display") === 'none';
  var dropRosterVisible = a.runInCtx("document.getElementById('viewRoster').style.display") !== 'none';
  var dropStoredRoster = a.runInCtx("(function(){ try { var s = JSON.parse(localStorage.getItem('dnd-standalone-party-v1') || 'null'); return s && s.characters ? s.characters.length : null; } catch (e) { return null; } })()");
  /* A later edit must still flow: the queue is not stuck. */
  syncEditNotes(a, 'Test Fighter', 'After the drop');
  try {
    await waitFor(function () {
      var f = syncServerChars(ctx, 'Test Fighter');
      return f && f.notes === 'After the drop' ? true : null;
    }, 8000, 'server Fighter to hold the later notes edit');
  } catch (e) { /* fall through to the actuals below */ }
  /* The fix removes the refused character locally on the drop (fifth
     review, 6141811208) — no manual delete: the sheet must have no
     uncovered local change, and the server rev must not move for a
     delete the server never needed. */
  await sleep(300);
  var serverF = syncServerChars(ctx, 'Test Fighter') || {};
  ctx.actual = {
    serverNotes: serverF.notes || '',
    serverRoster: fc.store.party ? fc.store.party.characters.length : null,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    aQueue: a.runInCtx('partyIntents.length'),
    aRoster: a.runInCtx('state.characters.length'),
    aSheetHidden: dropSheetHidden,
    aRosterVisible: dropRosterVisible,
    aStoredRoster: dropStoredRoster,
  };
}

// 400 DROP PARTY ADD-ONLY (PR #3 seventh review, 6144077110): the
// roster is full at 50, so A adds a 51st character and nothing else
// — the batch [upsert] 400s with failedOpIndex 0. The fix drops the
// upsert and removes the refused character locally, persists it and
// re-renders: the server stays at 50 characters, rev 1, the queue
// drains, 50 characters locally and in localStorage, and the sheet
// no longer shows New Hero. FAILS on the 4a4b1b0 client (the removal
// is state-only: localStorage still holds 51 characters and the sheet
// still shows New Hero) — it pins the round-6 persist+re-render, not
// the round-7 condition: it PASSES on the 4f2945d client, where round
// 6 already fixed the sheet-open path. The existing add+notes case
// does NOT cover this: the notes edit makes the re-flush adopt and
// origSave(), so its aStoredRoster assertion passes on the old
// client too.
async function syncIntent400DropPartyAddOnly(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  /* The add is the ONLY op in the batch: after the 400 drop the
     queue is empty, so no re-flush and no adopt ever saves — the
     removal must persist and re-render in the drop itself. */
  a.runInCtx('state.activeId=null; renderRoster();');
  a.clickById('btnAddTop'); // "New Hero", the 51st character
  /* The batch 400s (failedOpIndex 0); the fixed client drops the
     upsert. Wait for the queue to drain, then read the view and
     localStorage — on the old code both still show the character. */
  try {
    await waitFor(function () { return a.runInCtx('partyIntents.length') === 0 ? true : null; }, 8000, 'A party queue did not drain after the 400 drop');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverP = fc.store.party || {};
  ctx.actual = {
    serverRoster: (serverP.characters || []).length,
    serverRev: serverP.serverRev,
    aQueue: a.runInCtx('partyIntents.length'),
    aRoster: a.runInCtx('state.characters.length'),
    aStoredRoster: a.runInCtx("(function(){ try { var s = JSON.parse(localStorage.getItem('dnd-standalone-party-v1') || 'null'); return s && s.characters ? s.characters.length : null; } catch (e) { return null; } })()"),
    aSheetHidden: a.runInCtx("document.getElementById('viewSheet').style.display") === 'none',
    aRosterVisible: a.runInCtx("document.getElementById('viewRoster').style.display") !== 'none',
  };
}

// 400 DROP PARTY ADD-ONLY, BACK TO ROSTER (PR #3 seventh review,
// 6144077110): the same add-only drop, but the player taps back to
// the roster before the 400 returns — activeId is then null, so the
// removed character was NOT the open one and the old code never
// re-renders: the roster keeps showing the removed card until the
// next render. The fix re-renders when the roster view is showing
// too (renderRoster() only switches to the roster view, so it never
// pulls anyone off an open sheet). FAILS on the 4f2945d client as
// well as 4a4b1b0 (the ghost card stays on the roster; on 4a4b1b0
// localStorage still holds 51 too, but on 4f2945d the round-6 unconditional
// origSave() already persists 50, so only the ghost-card assertion fails
// there) — this is the case that pins the round-7 condition itself.
async function syncIntent400DropPartyAddOnlyRoster(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  a.runInCtx('state.activeId=null; renderRoster();');
  a.clickById('btnAddTop'); // "New Hero", the 51st character
  /* Tap back to the roster before the 400 returns: the sheet's
     shBack nulls activeId, saves (resetting the 800ms flush timer)
     and renders the roster with all 51 cards. The batch is still
     just [upsert] — the tap back records no intent. */
  a.clickById('shBack');
  /* The batch 400s (failedOpIndex 0); the fixed client drops the
     upsert and re-renders the roster because it is showing. Wait
     for the queue to drain, then read the roster text and
     localStorage — on the old code the ghost card stays. */
  try {
    await waitFor(function () { return a.runInCtx('partyIntents.length') === 0 ? true : null; }, 8000, 'A party queue did not drain after the 400 drop');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverP = fc.store.party || {};
  ctx.actual = {
    serverRoster: (serverP.characters || []).length,
    serverRev: serverP.serverRev,
    aQueue: a.runInCtx('partyIntents.length'),
    aRoster: a.runInCtx('state.characters.length'),
    aStoredRoster: a.runInCtx("(function(){ try { var s = JSON.parse(localStorage.getItem('dnd-standalone-party-v1') || 'null'); return s && s.characters ? s.characters.length : null; } catch (e) { return null; } })()"),
    aRosterShowsNewHero: a.rosterText().indexOf('New Hero') !== -1,
  };
}

/* Toggle a character's inspiration checkbox through the sheet's own
   UI: open the sheet, switch to the combat tab, flip the checkbox
   and fire change — the [data-f] handler records the
   updateCharacter intent. Mirrors syncEditNotes' direct-DOM
   pattern (set the value, dispatch change). */
function syncToggleInspiration(s, name) {
  syncOpenSheet(s, name);
  s.switchTab('combat');
  var cbs = s.doc.querySelectorAll('[data-f]');
  var cb = cbs.find(function (e) { return e.getAttribute('data-f') === 'inspiration'; });
  if (!cb) throw new Error('inspiration checkbox not found for ' + name);
  cb.checked = !cb.checked;
  cb.dispatch('change');
}

// Toggle one death-save success pip on a character's Combat tab,
// through the sheet's own UI. Pip 0 toggles succ 0 -> 1, and 1 -> 0
// when clicked again (js/bindings.js [data-ds] handler).
function syncToggleDeathSave(s, name) {
  syncOpenSheet(s, name);
  s.switchTab('combat');
  var pips = s.doc.querySelectorAll('[data-ds]');
  var pip = pips.find(function (e) { return e.getAttribute('data-ds') === 'succ' && e.getAttribute('data-dsi') === '0'; });
  if (!pip) throw new Error('death-save success pip not found for ' + name);
  pip.click();
}

/* 409 A->B->A field (PR #3 fourth review, 1 Dec 2026; fuzzer seed
   4243): A sets the Warlock inspiration on and flushes (server
   true, rev 2). B, still on the old baseline, toggles inspiration
   on then off inside one debounce window, so the queue holds [on,
   off] and B's local value nets back to false. B's flush 409s and
   the merge must preserve the touched field from local — the server
   and B both end with inspiration false at rev 3, queue empty.
   FAILS on the old code (the merge takes the server's intermediate
   true, the retry lands false on the server, and B's local stays
   true with an empty queue). */
async function syncIntent409AbaField(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  /* A fight must be running for the party to be polled at all
     (partyFetchIfMoved returns early outside a fight — the PR #4
     out-of-combat polling is stacked above this branch). A starts
     it; B adopts the combat doc so B can poll the party too. */
  openDMView(a);
  a.clickById('dmStart');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.active ? true : null;
  }, 8000, 'server combat to start');
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () { return b.runInCtx('combat.active') ? true : null; }, 8000, 'B did not adopt the fight');
  /* A sets the Warlock inspiration on and flushes (server true,
     rev 2). B never polls it (poller stopped), so B's baseline is
     still false. */
  syncToggleInspiration(a, 'Test Warlock');
  await a.runInCtx('window.DND_CLOUD.saveNow()');
  await waitFor(function () {
    var w = syncServerChars(ctx, 'Test Warlock');
    return w && w.inspiration === true ? true : null;
  }, 8000, 'server Warlock to hold inspiration true');
  /* B toggles inspiration on then off inside one debounce window:
     the queue holds [on, off] and B's local value nets back to
     false. B's flush 409s (baseRev 1 vs server 2). */
  syncToggleInspiration(b, 'Test Warlock');
  syncToggleInspiration(b, 'Test Warlock');
  await b.runInCtx('window.DND_CLOUD.saveNow()');
  /* The 409 adopt + retry happen inside saveNow. On the fixed code
     the merge preserves the touched field (local stays false) and
     the retry lands false; on the old code the merge takes the
     server's intermediate true and B's local stays true. */
  try {
    await waitFor(function () { return b.runInCtx('partyIntents.length') === 0 ? true : null; }, 10000, 'B queue did not drain after the 409 retry');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  /* A polls the result, so all three sides must agree. */
  await a.runInCtx('window.DND_SYNC.tickNow()');
  try {
    await waitFor(function () {
      var w = syncCharByName(a, 'Test Warlock');
      return w && w.inspiration === false ? true : null;
    }, 8000, 'A did not adopt inspiration false');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverW = syncServerChars(ctx, 'Test Warlock') || {};
  var bW = syncCharByName(b, 'Test Warlock') || {};
  var aW = syncCharByName(a, 'Test Warlock') || {};
  ctx.actual = {
    serverInspiration: !!serverW.inspiration,
    bInspiration: !!bW.inspiration,
    aInspiration: !!aW.inspiration,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    bQueue: b.runInCtx('partyIntents.length'),
  };
}

// 409 A->B->A DEATH SAVES (PR #3 fifth review, 6141811208): the
// deathSaves twin of sync-intent-409-aba-field. A sets the Warlock
// death-save successes to 1 and flushes (server succ 1, rev 2). B,
// still on the old baseline, toggles the success pip on then off
// inside one debounce window, so the queue holds [succ 1, succ 0]
// and B's local value nets back to 0. B's flush 409s and the merge
// must preserve the touched deathSaves from local — the server and B
// both end with succ 0 at rev 3, queue empty. FAILS on the old code
// (deathSaves is excluded from the touched-field preservation, so the
// merge takes the server's intermediate 1 and B's local stays 1 with
// an empty queue).
async function syncIntent409AbaDeathsaves(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  /* A fight must be running for the party to be polled at all
     (partyFetchIfMoved returns early outside a fight — the PR #4
     out-of-combat polling is stacked above this branch). A starts
     it; B adopts the combat doc so B can poll the party too. */
  openDMView(a);
  a.clickById('dmStart');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.active ? true : null;
  }, 8000, 'server combat to start');
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () { return b.runInCtx('combat.active') ? true : null; }, 8000, 'B did not adopt the fight');
  /* A sets the Warlock death-save successes to 1 and flushes (server
     succ 1, rev 2). B never polls it (poller stopped), so B's baseline
     is still succ 0. */
  syncToggleDeathSave(a, 'Test Warlock');
  await a.runInCtx('window.DND_CLOUD.saveNow()');
  await waitFor(function () {
    var w = syncServerChars(ctx, 'Test Warlock');
    return w && w.deathSaves && w.deathSaves.succ === 1 ? true : null;
  }, 8000, 'server Warlock to hold death-save succ 1');
  /* B toggles the success pip on then off inside one debounce window:
     the queue holds [succ 1, succ 0] and B's local value nets back to
     0. B's flush 409s (baseRev 1 vs server 2). */
  syncToggleDeathSave(b, 'Test Warlock');
  syncToggleDeathSave(b, 'Test Warlock');
  await b.runInCtx('window.DND_CLOUD.saveNow()');
  /* The 409 adopt + retry happen inside saveNow. On the fixed code
     the merge preserves the touched deathSaves (local stays 0) and
     the retry lands 0; on the old code the merge takes the server's
     intermediate 1 and B's local stays 1. */
  try {
    await waitFor(function () { return b.runInCtx('partyIntents.length') === 0 ? true : null; }, 10000, 'B queue did not drain after the 409 retry');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  /* A polls the result, so all three sides must agree. */
  await a.runInCtx('window.DND_SYNC.tickNow()');
  try {
    await waitFor(function () {
      var w = syncCharByName(a, 'Test Warlock');
      return w && w.deathSaves && w.deathSaves.succ === 0 ? true : null;
    }, 8000, 'A did not adopt death-save succ 0');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverW2 = syncServerChars(ctx, 'Test Warlock') || {};
  var bW2 = syncCharByName(b, 'Test Warlock') || {};
  var aW2 = syncCharByName(a, 'Test Warlock') || {};
  ctx.actual = {
    serverSucc: (serverW2.deathSaves || {}).succ,
    bSucc: (bW2.deathSaves || {}).succ,
    aSucc: (aW2.deathSaves || {}).succ,
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    bQueue: b.runInCtx('partyIntents.length'),
  };
}

/* Change the ruleset through the toolbar picker, the way a player
   does: set the picker's value and fire change — the wireToolbar
   handler records the setRuleset intent and saves. (The harness's
   select setter moves the selection, like a real browser.) */
function syncSetRuleset(s, value) {
  s.setInputValue('rulesetPick', value);
  s.runInCtx("(function(){ var p = document.getElementById('rulesetPick'); if (p) p.dispatch('change'); return 'ok'; })()");
}

// 409 A->B->A RULESET (PR #3 sixth review, 6143187294; fuzzer seed
// 2028): A sets the ruleset to 5e2024 and flushes (server 5e2024,
// rev 2). B, still on the old baseline, flips the picker to 5e2024
// and back to 5e2014 inside one debounce window, so the queue holds
// [setRuleset 5e2024, setRuleset 5e2014] and B's local value nets
// back to 5e2014. B's flush 409s and the adopt must NOT take the
// server's intermediate 5e2024 while a setRuleset intent is pending
// — the server and B both end with ruleset 5e2014 at rev 3, queue
// empty. NOTE: this pins the guard rather than catching a live-client
// regression — the real client's flush-success adopt re-runs the
// ruleset line against the pre-flush baseline, so the sequence
// converges even without the guard (verified: the case PASSES on the
// pristine branch tree). The failing evidence is fuzzer seed 2028:
// the fuzzer's flush-success reconcile passes the adopted doc as
// both old and new, so it cannot self-heal the same way, and B ends
// with the intermediate ruleset against a server holding the
// baseline.
async function syncIntent409AbaRuleset(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  var b = await syncJoinBrowser(ctx, 'B', 'v-browser-b-00000002');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  b.runInCtx('window.DND_SYNC.stopPoller()');
  /* A fight must be running for the party to be polled at all
     (partyFetchIfMoved returns early outside a fight — the PR #4
     out-of-combat polling is stacked above this branch). A starts
     it; B adopts the combat doc so B can poll the party too. */
  openDMView(a);
  a.clickById('dmStart');
  await waitFor(function () {
    var cb = fc.store.combat;
    return cb && cb.active ? true : null;
  }, 8000, 'server combat to start');
  await b.runInCtx('window.DND_SYNC.tickNow()');
  await waitFor(function () { return b.runInCtx('combat.active') ? true : null; }, 8000, 'B did not adopt the fight');
  /* A sets the ruleset to 5e2024 and flushes (server 5e2024, rev 2).
     B never polls it (poller stopped), so B's baseline is still
     5e2014. */
  syncSetRuleset(a, '5e2024');
  await a.runInCtx('window.DND_CLOUD.saveNow()');
  await waitFor(function () {
    var p = fc.store.party;
    return p && p.ruleset === '5e2024' ? true : null;
  }, 8000, 'server party to hold ruleset 5e2024');
  /* B flips the picker to 5e2024 and back to 5e2014 inside one
     debounce window: the queue holds [setRuleset 5e2024, setRuleset
     5e2014] and B's local value nets back to 5e2014. B's flush 409s
     (baseRev 1 vs server 2). */
  syncSetRuleset(b, '5e2024');
  syncSetRuleset(b, '5e2014');
  await b.runInCtx('window.DND_CLOUD.saveNow()');
  /* The 409 adopt + retry happen inside saveNow. On the fixed code
     the pending-setRuleset guard keeps B's local 5e2014 and the
     retry lands 5e2014; on the old code the adopt takes the server's
     intermediate 5e2024 and B's local stays 5e2024. */
  try {
    await waitFor(function () { return b.runInCtx('partyIntents.length') === 0 ? true : null; }, 10000, 'B queue did not drain after the 409 retry');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  /* A polls the result, so all three sides must agree. */
  await a.runInCtx('window.DND_SYNC.tickNow()');
  try {
    await waitFor(function () { return a.runInCtx('state.ruleset') === '5e2014' ? true : null; }, 8000, 'A did not adopt ruleset 5e2014');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  ctx.actual = {
    serverRuleset: fc.store.party ? fc.store.party.ruleset : null,
    bRuleset: b.runInCtx('state.ruleset'),
    aRuleset: a.runInCtx('state.ruleset'),
    serverRev: fc.store.party ? fc.store.party.serverRev : null,
    bQueue: b.runInCtx('partyIntents.length'),
  };
}

// 400 DROP COMBAT (PR #3 fifth review, 6141811208): the combat
// tracker is full at 50 entries, so A's batch [add 51st foe
// (invalid), damage an existing foe (valid)] 400s with
// failedOpIndex 0. The fix drops only the addEntry and re-flushes
// the valid edit, and removes the refused foe locally: the server
// ends with 50 entries, the damaged foe at 7 HP, rev 2, and an empty
// queue with 50 entries locally. FAILS on the old code (the fake
// cloud has no MAX_ENTRIES mirror, so the 51st foe lands: 51 entries).
async function syncIntent400DropCombat(ctx) {
  var fc = ctx.fc;
  /* Seed the fake cloud's combat doc with a full tracker: 50 foes,
     initiatives 50 down to 1, 10 HP each. The browser adopts it on load. */
  var entries = [];
  for (var i = 0; i < 50; i++) {
    entries.push({ id: 'c-foe-' + (i + 1), charId: null, name: 'Foe ' + (i + 1), initiative: 50 - i, roll: 50 - i, dexMod: 0, initBonus: 0, manual: true, hp: { current: 10, max: 10 }, ac: null });
  }
  fc.store.combat = { serverRev: 1, writeId: 'w-seed-combat', rev: 1, updatedAt: '2026-12-02T00:00:00.000Z', active: true, started: true, round: 1, current: 0, entries: entries, fightMode: true, deletedEntries: [], blobConfigured: true };
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  await waitFor(function () { return a.runInCtx('combat.entries.length') === 50 ? true : null; }, 8000, 'A did not adopt the 50 seeded foes');
  /* Two intents in one flush batch: the add's saveCombat queues the
     flush, the damage's saveCombat resets the same 800ms timer. */
  openDMView(a);
  a.setInputValue('dmFoeName', 'Foe 51');
  a.setInputValue('dmFoeInit', '1');
  a.setInputValue('dmFoeHp', '10');
  a.clickById('dmFoeAdd'); // the 51st foe
  var firstFoeId = a.runInCtx('combat.entries[0].id');
  a.setInputValue('dmFoeAmt-' + firstFoeId, 3);
  a.clickData('data-dmfoe-dmg', firstFoeId);
  /* The batch 400s (failedOpIndex 0); the fixed client drops the
     addEntry and re-flushes the damage. On the old code the 51st foe
     lands — wait long enough to tell the two apart. */
  try {
    await waitFor(function () {
      var cb = fc.store.combat;
      var foe = null;
      (cb.entries || []).forEach(function (e) { if (e.id === firstFoeId) foe = e; });
      return foe && foe.hp && foe.hp.current === 7 && cb.entries.length === 50 ? true : null;
    }, 8000, 'server combat to hold 50 entries with the first foe at 7 HP after the 400 drop');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverCb = fc.store.combat || {};
  var serverFoe = null;
  (serverCb.entries || []).forEach(function (e) { if (e.id === firstFoeId) serverFoe = e; });
  ctx.actual = {
    serverEntries: (serverCb.entries || []).length,
    serverFoeHp: serverFoe && serverFoe.hp ? serverFoe.hp.current : null,
    serverRev: serverCb.serverRev,
    aQueue: a.runInCtx('combatIntents.length'),
    aEntries: a.runInCtx('combat.entries.length'),
  };
}

// 400 DROP COMBAT ADD-ONLY (PR #3 sixth review, 6143187294): the
// combat tracker is full at 50 entries, so A adds a 51st foe and
// nothing else — the batch [addEntry] 400s with failedOpIndex 0.
// The fix drops the addEntry and removes the refused foe locally,
// persists it and re-renders the DM view: the server stays at 50
// entries, rev 1, the queue drains, 50 entries locally and in
// localStorage, and the DM view no longer shows Foe 51. FAILS on
// the old code (the removal is state-only: localStorage still holds
// 51 entries and the DM view still shows Foe 51). The existing
// add+damage case does NOT cover this: with a valid edit behind it
// the re-flushed damage gets a 200 and the combat adopt merges the
// local-only foe away, so the removal block never matters there.
async function syncIntent400DropCombatAddOnly(ctx) {
  var fc = ctx.fc;
  /* Seed the fake cloud's combat doc with a full tracker: 50 foes,
     initiatives 50 down to 1, 10 HP each. The browser adopts it on load. */
  var entries = [];
  for (var i = 0; i < 50; i++) {
    entries.push({ id: 'c-foe-' + (i + 1), charId: null, name: 'Foe ' + (i + 1), initiative: 50 - i, roll: 50 - i, dexMod: 0, initBonus: 0, manual: true, hp: { current: 10, max: 10 }, ac: null });
  }
  fc.store.combat = { serverRev: 1, writeId: 'w-seed-combat', rev: 1, updatedAt: '2026-12-02T00:00:00.000Z', active: true, started: true, round: 1, current: 0, entries: entries, fightMode: true, deletedEntries: [], blobConfigured: true };
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  await waitFor(function () { return a.runInCtx('combat.entries.length') === 50 ? true : null; }, 8000, 'A did not adopt the 50 seeded foes');
  /* The add is the ONLY op in the batch: after the 400 drop the
     queue is empty, so no re-flush and no adopt ever re-renders —
     the removal must persist and re-render in the drop itself. */
  openDMView(a);
  a.setInputValue('dmFoeName', 'Foe 51');
  a.setInputValue('dmFoeInit', '1');
  a.setInputValue('dmFoeHp', '10');
  a.clickById('dmFoeAdd'); // the 51st foe
  /* The batch 400s (failedOpIndex 0); the fixed client drops the
     addEntry. Wait for the queue to drain, then read the view and
     localStorage — on the old code both still show the foe. */
  try {
    await waitFor(function () { return a.runInCtx('combatIntents.length') === 0 ? true : null; }, 8000, 'A combat queue did not drain after the 400 drop');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverCb = fc.store.combat || {};
  ctx.actual = {
    serverEntries: (serverCb.entries || []).length,
    serverRev: serverCb.serverRev,
    aQueue: a.runInCtx('combatIntents.length'),
    aEntries: a.runInCtx('combat.entries.length'),
    aStoredEntries: a.runInCtx("(function(){ try { var s = JSON.parse(localStorage.getItem('dnd-combat-tracker-v1') || 'null'); return s && s.entries ? s.entries.length : null; } catch (e) { return null; } })()"),
    aDmShowsFoe51: a.dmText().indexOf('Foe 51') !== -1,
  };
}

// 400 DROP ROLLS (PR #3 fifth review, 6141811208): a rolls batch
// [cantrip-style entry with a non-numeric total (invalid), a valid
// Strength check (total 17)] 400s with failedOpIndex 0. The fix drops
// only the bad entry and re-flushes the valid one, so the server holds
// 1 entry (the valid roll) and the queue drains. FAILS on the old
// code (the fake cloud has no non-numeric-total mirror, so both
// entries land: 2 entries). The two entries are queued directly and
// flushed once: appendSharedRoll flushes immediately per entry, so two
// UI rolls would never share a batch.
async function syncIntent400DropRolls(ctx) {
  var fc = ctx.fc;
  var a = await syncFirstBrowser(ctx, 'A', 'v-browser-a-00000001');
  a.runInCtx('window.DND_SYNC.stopPoller()');
  await waitFor(function () { return a.runInCtx('rollsInitDone') === true ? true : null; }, 8000, 'A rolls init did not complete');
  a.runInCtx('(function(){ var bad = {uid: rollsNewUid(), visitorId: rollsVisitorId(), charName: "Test Fighter", label: "Cast", total: "—", detail: "", kind: "", at: new Date().toISOString()}; var good = {uid: rollsNewUid(), visitorId: rollsVisitorId(), charName: "Test Fighter", label: "Strength check", total: 17, detail: "d20 14 + 3", kind: "", at: new Date().toISOString()}; rollsPendingAppends.push(bad); rollsPendingAppends.push(good); flushRollsQueue(0); return "ok"; })()');
  /* The batch 400s (failedOpIndex 0); the fixed client drops the bad
     entry and re-flushes the valid one. On the old code both land. */
  try {
    await waitFor(function () {
      var r = fc.store.rolls;
      return r && r.entries && r.entries.length === 1 && r.entries[0].total === 17 ? true : null;
    }, 8000, 'server rolls to hold only the valid entry after the 400 drop');
  } catch (e) { /* fall through to the actuals below */ }
  await sleep(300);
  var serverR = fc.store.rolls || {};
  ctx.actual = {
    serverRolls: (serverR.entries || []).length,
    serverRollTotal: (serverR.entries[0] || {}).total,
    aQueue: a.runInCtx('rollsPendingAppends.length'),
  };
}

// Convergence fuzz (roadmap item 1, 30 Nov 2026): three simulated
// browsers make random edits with random timings against the fake
// cloud, then all must converge with no edit lost. Runs three seeded
// runs (20261130, 7, 99 — deterministic) plus the deterministic
// DM-damage-vs-roll mini-scenario in both models; the old model must
// lose the damage, or the demonstration is broken. See
// tests/independent/convergence.js for the assertions and the seam
// where intent recording (roadmap item 2) will plug in.
async function syncConvergenceFuzz(ctx) {
  var result = await convergence.runConvergence({ code: ctx.code });
  ctx.actual.runs = result.stats.runs;
  ctx.actual.failures = result.failures.length;
  ctx.actual.oldModelLostDamage = result.oldModelLostDamage;
  ctx.actual.setOverwrites = result.stats.setOverwrites || 0;
  if (!result.pass) {
    ctx.fail('convergence fuzz failed (seed ' + result.seed + '): ' + JSON.stringify(result.failures.slice(0, 3)));
  }
}

var SYNC_SCENARIOS = {
  'sync-r1': syncR1,
  'sync-r2': syncR2,
  'sync-r2b': syncR2b,
  'sync-r3': syncR3,
  'sync-r4': syncR4,
  'sync-r5': syncR5,
  'sync-r6': syncR6,
  'sync-r7': syncR7,
  'sync-version-poll': syncVersionPoll,
  'sync-diff-roundtrip': syncDiffRoundtrip,
  'sync-delete-tombstone': syncDeleteTombstone,
  'sync-claim-rejected': syncClaimRejected,
  'sync-rolls-shared': syncRollsShared,
  'sync-rolls-dedupe': syncRollsDedupe,
  'sync-orphan-after-adopt': syncOrphanAfterAdopt,
  'sync-feature-use-restore-use': syncFeatureUseRestoreUse,
  'sync-feature-use-restore-use-rapid': syncFeatureUseRestoreUseRapid,
  'sync-feature-use-remote-arrives-no-description': syncFeatureUseRemoteArrivesNoDescription,
  'sync-rebind-remote-edit': syncRebindRemoteEdit,
  'sync-toast-no-refresh-on-own-writes': syncToastNoRefreshOnOwnWrites,
  'sync-toast-keyorder-own-write': syncToastKeyorderOwnWrite,
  'sync-toast-keyorder-watcher-remote': syncToastKeyorderWatcherRemote,
  'sync-toast-remote-survives-silent-render': syncToastRemoteSurvivesSilentRender,
  'sync-status-readout': syncStatusReadout,
  'sync-hint-delivers-party': syncHintDeliversParty,
  'sync-hint-dedupe-own-write': syncHintDedupeOwnWrite,
  'sync-hint-hidden-ignored': syncHintHiddenIgnored,
  'sync-poll-interval-60s-live': syncPollInterval60sLive,
  'sync-hint-stale-combat-no-regress': syncHintStaleCombatNoRegress,
  'sync-hint-stale-map-no-regress': syncHintStaleMapNoRegress,
  'sync-hint-stale-rolls-no-regress': syncHintStaleRollsNoRegress,
  'sync-socket-closed-not-live': syncSocketClosedNotLive,
  'sync-pageshow-reattach-channels': syncPageshowReattachChannels,
  'sync-roster-loading-local': syncRosterLoadingLocal,
  'sync-roster-loading-empty-cloud': syncRosterLoadingEmptyCloud,
  'sync-last-roll-adopt': syncLastRollAdopt,
  'sync-field-dm-damage-vs-roll': syncFieldDmDamageVsRoll,
  'sync-field-concurrent-adjusthp': syncFieldConcurrentAdjustHp,
  'sync-field-appendroll-dedupe': syncFieldAppendRollDedupe,
  'sync-field-updatecharacter-clash': syncFieldUpdateCharacterClash,
  'sync-field-ifmatch-cas': syncFieldIfmatchCas,
  'sync-field-first-write-race': syncFieldFirstWriteRace,
  'sync-field-drop-entry-survives-flushed-adopt': syncFieldDropEntrySurvivesFlushedAdopt,
  'sync-field-writeid-lost-response-retry': syncFieldWriteidLostResponseRetry,
  'sync-field-writeid-409-ring-is-flushed': syncFieldWriteid409RingIsFlushed,
  'sync-field-writeid-genuine-loser-409s': syncFieldWriteidGenuineLoser409s,
  'sync-field-writeid-poll-double-apply': syncFieldWriteidPollDoubleApply,
  'sync-field-writeid-ring-hit-keeps-other-writer': syncFieldWriteidRingHitKeepsOtherWriter,
  'sync-field-writeid-rolls-midflight': syncFieldWriteidRollsMidflight,
  'sync-field-writeid-frozen-attempt': syncFieldWriteidFrozenAttempt,
  'sync-field-writeid-monotonic-adopt': syncFieldWriteidMonotonicAdopt,
  'sync-field-writeid-rebase-mint-snapshot-409': syncFieldWriteidRebaseMintSnapshot409,
  'sync-field-writeid-rebase-mint-snapshot-poll': syncFieldWriteidRebaseMintSnapshotPoll,
  'sync-field-writeid-rebase-mint-snapshot-ruleset': syncFieldWriteidRebaseMintSnapshotRuleset,
  'sync-whitelist-newcharacter': syncWhitelistNewcharacter,
  'sync-intent-heal-full-hp-vs-damage': syncIntentHealFullHpVsDamage,
  'sync-intent-delete-explicit': syncIntentDeleteExplicit,
  'sync-intent-slot-spend-vs-damage': syncIntentSlotSpendVsDamage,
  'sync-party-polled-out-of-fight': syncPartyPolledOutOfFight,
  'sync-poller-pauses-when-hidden': syncPollerPausesWhenHidden,
  'sync-poller-show-then-hide': syncPollerShowThenHide,
  'sync-focus-restored-after-sheet-refresh': syncFocusRestoredAfterSheetRefresh,
  'sync-tick-waits-for-party-fetch': syncTickWaitsForPartyFetch,
  'sync-tick-stalled-body-resumes': syncTickStalledBodyResumes,
  'sync-tick-pending-init-blocks-map': syncTickPendingInitBlocksMap,
  'sync-map-watcher-live-render': syncMapWatcherLiveRender,
  'sync-map-deferred-render-flushes': syncMapDeferredRenderFlushes,
  'sync-tick-stalled-rolls-init-recovers': syncTickStalledRollsInitRecovers,
  'sync-flush-catchup-no-extra-party-fetch': syncFlushCatchupNoExtraPartyFetch,
  'sync-focus-restored-idless-row': syncFocusRestoredIdlessRow,
  'sync-typing-survives-remote-edit': syncTypingSurvivesRemoteEdit,
  'sync-stale-index-row-by-id': syncStaleIndexRowById,
  'sync-intent-prune-unsent-aba': syncIntentPruneUnsentAba,
  'sync-intent-prune-unsent-map': syncIntentPruneUnsentMap,
  'sync-intent-splice-after-prune': syncIntentSpliceAfterPrune,
  'sync-intent-409-lost-200': syncIntent409Lost200,
  'sync-intent-409-replace-sheet': syncIntent409ReplaceSheet,
  'sync-intent-spell-cast-blocks-queue': syncIntentSpellCastBlocksQueue,
  'sync-intent-409-refresh-keeps-later-edit': syncIntent409RefreshKeepsLaterEdit,
  'sync-intent-400-drop-and-reflush': syncIntent400DropAndReflush,
  'sync-intent-400-drop-party-add-only': syncIntent400DropPartyAddOnly,
  'sync-intent-400-drop-party-add-only-roster': syncIntent400DropPartyAddOnlyRoster,
  'sync-intent-400-drop-combat': syncIntent400DropCombat,
  'sync-intent-400-drop-combat-add-only': syncIntent400DropCombatAddOnly,
  'sync-intent-400-drop-rolls': syncIntent400DropRolls,
  'sync-intent-409-aba-field': syncIntent409AbaField,
  'sync-intent-409-aba-deathsaves': syncIntent409AbaDeathsaves,
  'sync-intent-409-aba-ruleset': syncIntent409AbaRuleset,
  'sync-convergence-fuzz': syncConvergenceFuzz,
};

// Divergence guard (review fix 5): after every sync case, check
// that a sheet with an empty intent queue has no uncovered local
// changes — diff(adopted, local) must be empty for party/combat/
// map. A local change with no recorded intent survives every merge
// and is never sent (the old diff would have sent it), so any
// uncovered op here is a missed action site. The client logs the
// same check (console.warn) on every flush-success adopt with an
// empty queue. The adopted doc (not the server doc) is the
// baseline: a sheet that legitimately has not polled yet (the
// party is not polled outside a fight) may lag the server, and
// that lag is not a divergence.
async function assertNoUncoveredChanges(sheets, fc, fail) {
  if (!sheets || !sheets.length) return;
  // Settle first: flush each sheet's queues (a debounced flush may
  // not have fired yet) and poll once more, so every sheet's
  // adopted doc is current and its queue is empty. Queues that
  // stay non-empty are skipped below — the guard only applies
  // after a flush-success adopt with an empty queue.
  for (var round = 1; round <= 6; round++) {
    var quiet = true;
    for (var i = 0; i < sheets.length; i++) {
      var s = sheets[i];
      try { await s.runInCtx('window.DND_CLOUD.saveNow()'); } catch (e) {}
      try { await s.runInCtx('window.DND_COMBAT_SYNC.saveNow()'); } catch (e) {}
      try { await s.runInCtx('window.DND_MAP_SYNC.saveNow()'); } catch (e) {}
      /* A tick that never settles (e.g. a stalled response body on
         a client without the store-round timeout) must not hang the
         guard: the runner would exit silently with no summary and
         no results.json, because the hung promise holds no timer
         for the event loop. Race it against a timeout and move on —
         the case's own assertions are what fail it. */
      try { await Promise.race([s.runInCtx('window.DND_SYNC.tickNow()'), sleep(5000).then(function () { return 'tick-timeout'; })]); } catch (e) {}
      var q = null;
      try { q = s.runInCtx('JSON.stringify({p: partyIntents.length, c: combatIntents.length, m: mapIntents.length})'); } catch (e) {}
      if (q) {
        var ql = JSON.parse(q);
        if (ql.p || ql.c || ql.m) quiet = false;
      }
    }
    if (quiet) break;
    await sleep(200);
  }
  await sleep(300); // let the last tick's fetches land
  for (var j = 0; j < sheets.length; j++) {
    var sh = sheets[j];
    var q2 = null;
    try { q2 = sh.runInCtx('JSON.stringify({p: partyIntents.length, c: combatIntents.length, m: mapIntents.length})'); } catch (e) {}
    if (!q2) continue;
    var ql2 = JSON.parse(q2);
    checkOneUncovered(sh, 'party', ql2.p, fail);
    checkOneUncovered(sh, 'combat', ql2.c, fail);
    checkOneUncovered(sh, 'map', ql2.m, fail);
  }
  function checkOneUncovered(s, store, qLen, failFn) {
    if (qLen) return; // queue non-empty: the guard does not apply
    var serverDoc = fc.store[store];
    if (!serverDoc) return; // no server doc: nothing to compare against
    // Two steps, both in the sheet context. (1) Uncovered ops: the
    // local changes beyond the adopted doc. (2) Each uncovered op
    // is only a divergence when its effect is NOT on the server:
    // a beaconed op (sync-r7) is on the server but not yet adopted,
    // because a beacon never adopts its response — that is a stale
    // adopted doc, not a missed action site. The prune's reflected
    // helpers answer step (2) (adjustHp is a value, not a delta, so
    // it is reflected when the server HP equals the local HP).
    var serverJson = JSON.stringify(serverDoc);
    var expr;
    if (store === 'party') {
      s.runInCtx('globalThis.__guardServer = ' + serverJson + ';');
      expr = '(function () { var adopted = window.DND_CLOUD.debugAdopted(); var server = globalThis.__guardServer; if (!adopted || !server) return "[]"; var ops = diffParty(adopted, state.characters, state.ruleset).ops; var bad = ops.filter(function (op) { if (op.op === "appendRoll" && !isFinite(+((op.entry || {}).total))) return false; if (op.op === "adjustHp") { var sc = null, lc = null; (server.characters || []).forEach(function (c) { if (c.id === op.id) sc = c; }); state.characters.forEach(function (c) { if (c.id === op.id) lc = c; }); return !(sc && lc && syncSame(sc.hp, lc.hp)); } return !partyIntentReflected(op, syncById(server.characters), server.deletedCharacters || [], server.ruleset || "5e2014"); }); return JSON.stringify(bad.map(function (o) { return o.op + ":" + (o.id || (o.character && o.character.id) || ""); })); })()';
    } else if (store === 'combat') {
      s.runInCtx('globalThis.__guardServer = ' + serverJson + ';');
      expr = '(function () { var adopted = window.DND_COMBAT_SYNC.debugAdopted(); var server = globalThis.__guardServer; if (!adopted || !server) return "[]"; var ops = diffCombat(adopted, combat, fightMode).ops; var bad = ops.filter(function (op) { return !combatIntentReflected(op, server, syncById(server.entries), server.deletedEntries || []); }); return JSON.stringify(bad.map(function (o) { return o.op + ":" + (o.id || (o.entry && o.entry.id) || o.key || ""); })); })()';
    } else {
      s.runInCtx('globalThis.__guardServer = ' + serverJson + ';');
      expr = '(function () { var adopted = window.DND_MAP_SYNC.debugAdopted(); var server = globalThis.__guardServer; if (!adopted || !server) return "[]"; var ops = diffMap(adopted, map).ops; var bad = ops.filter(function (op) { return !mapIntentReflected(op, server, syncById(server.tokens), server.deletedTokens || []); }); return JSON.stringify(bad.map(function (o) { return o.op + ":" + (o.tokenId || (o.token && o.token.id) || ""); })); })()';
    }
    var badJson = null;
    try { badJson = s.runInCtx(expr); } catch (e) {
      // A guard that cannot run must be loud, not silently skipped.
      failFn('divergence guard (' + store + '): guard could not run: ' + e.message);
      return;
    }
    var bad = badJson ? JSON.parse(badJson) : [];
    if (bad.length) {
      failFn('divergence guard (' + store + '): local state differs from the adopted doc with an empty intent queue, and the change is not on the server — uncovered ops: ' + JSON.stringify(bad));
    }
  }
}

async function runSyncCase(code, c) {
  var result = { id: c.id, group: c.group, name: c.name, status: 'PASS', failures: [], actual: {} };
  function fail(msg) { result.failures.push(msg); }
  var fc = harness.createFakeCloud();
  var ctx = { code: code, fc: fc, sheets: {}, actual: {}, fail: fail, c: c };
  try {
    var scenario = SYNC_SCENARIOS[c.action.type];
    if (!scenario) throw new Error('unknown sync scenario: ' + c.action.type);
    await scenario(ctx);
    // Divergence guard (review fix 5): every case asserts its
    // sheets have no uncovered local changes (see
    // assertNoUncoveredChanges). It runs after the scenario's own
    // actuals are captured, so it cannot change them.
    await assertNoUncoveredChanges(Object.keys(ctx.sheets).map(function (k) { return ctx.sheets[k]; }), fc, fail);
    if (c.expected && c.expected.syncState) {
      result.actual.syncState = {};
      Object.keys(c.expected.syncState).forEach(function (p) {
        var actual = getPath(ctx.actual, p);
        result.actual.syncState[p] = actual;
        if (actual !== c.expected.syncState[p]) fail('sync state ' + p + ': expected ' + fmt(c.expected.syncState[p]) + ', got ' + fmt(actual));
      });
    }
  } catch (err) {
    result.status = 'ERROR';
    result.failures.push('ERROR performing action: ' + err.message);
  } finally {
    stopAllSyncTimers(ctx);
  }
  if (result.failures.length && result.status === 'PASS') result.status = 'FAIL';
  return result;
}

// Map expectations: e.mapState paths read from globalThis.__mapCase
// (values the action stashed) falling back to the live `map` object;
// e.mapDisplay / e.mapDisplayAbsent read the Maps view text.
function checkMapState(s, wanted, result, fail) {
  var mc = {};
  try { mc = s.runInCtx('globalThis.__mapCase || {}') || {}; } catch (e) { mc = {}; }
  var mm = {};
  try { mm = s.runInCtx('map') || {}; } catch (e) { mm = {}; }
  result.actual.mapState = result.actual.mapState || {};
  Object.keys(wanted).forEach(function (p) {
    var actual = getPath(mc, p);
    if (actual === undefined) actual = getPath(mm, p);
    result.actual.mapState[p] = actual;
    if (actual !== wanted[p]) fail('map state ' + p + ': expected ' + fmt(wanted[p]) + ', map has ' + fmt(actual));
  });
}

function checkMapExpectations(s, e, result, fail) {
  if (e.mapState) checkMapState(s, e.mapState, result, fail);
  if (e.mapDisplay || e.mapDisplayAbsent) {
    var text = mapText(s);
    (e.mapDisplay || []).forEach(function (sub) {
      if (text.indexOf(sub) === -1) fail('map display: expected the Maps view to show ' + fmt(sub) + ' (view text: ' + fmt(text.slice(0, 400)) + '…)');
    });
    (e.mapDisplayAbsent || []).forEach(function (sub) {
      if (text.indexOf(sub) !== -1) fail('map display: expected the Maps view NOT to show ' + fmt(sub));
    });
  }
}

// ---- runCase divergence guard (PR #3 second review) ----------------
// assertNoUncoveredChanges only runs for sync cases. This guard runs
// in runCase (the ~230 UI cases), where the action sites actually
// are: snapshot the state after the fixture loads, clear the queues,
// record every intent the action records (a wrapper, so a flush
// draining the queue mid-action loses nothing), then fold the
// recorded intents onto the snapshot with the fake cloud's applyOp
// (the server's semantics: temp absorption, death-save clear on
// heal, uid dedupe) and compare with the live state over the update
// fields. A local change the fold does not reproduce is an action
// site that never recorded its intent. A guard that cannot run
// fails loudly — never silently skipped.
function guardSame(a, b) {
  if (a === b) return true;
  /* null and undefined both mean "no value" in this codebase (the
     server form writes null where the local object has no property
     — a combat entry's ac, a token's ownerVisitorId) — they compare
     equal here, and a null/undefined-valued key is the same as an
     absent key. */
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (!guardSame(a[i], b[i])) return false;
    return true;
  }
  var ka = Object.keys(a).filter(function (k) { return a[k] !== null && a[k] !== undefined; });
  var kb = Object.keys(b).filter(function (k) { return b[k] !== null && b[k] !== undefined; });
  if (ka.length !== kb.length) return false;
  for (var i = 0; i < ka.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(b, ka[i])) return false;
    if (!guardSame(a[ka[i]], b[ka[i]])) return false;
  }
  return true;
}

function installRunCaseGuard(s) {
  /* Snapshot + wrapper + clear, all in the sheet context. Throws
     when any step fails — the caller records that as a failure, so
     a guard that cannot run is loud. The wrapper records an intent
     only when the original accepts it (returns true); a dropped
     (malformed) op never touched local state, so the fold must not
     see it either. */
  var lines = [
    '(function () {',
    '  if (typeof recordPartyIntent !== "function") throw new Error("recordPartyIntent not available");',
    '  if (typeof recordCombatIntent !== "function") throw new Error("recordCombatIntent not available");',
    '  if (typeof recordMapIntent !== "function") throw new Error("recordMapIntent not available");',
    '  if (typeof state === "undefined" || !state || !Array.isArray(state.characters)) throw new Error("state.characters not available");',
    '  if (typeof combat === "undefined" || !combat) throw new Error("combat not available");',
    '  var snapMap = { tokens: [], map: { grid: {}, image: null }, name: "", dm: { visitorId: null, claimedAt: null }, deletedTokens: [] };',
    '  if (typeof map !== "undefined" && map) {',
    '    snapMap = { tokens: map.tokens || [], map: { grid: (map.map && map.map.grid) || {}, image: (map.map && map.map.image) || null }, name: map.name || "", dm: map.dm || { visitorId: null, claimedAt: null }, deletedTokens: map.deletedTokens || [] };',
    '  }',
    '  globalThis.__guardSnapshot = JSON.parse(JSON.stringify({',
    '    party: { characters: state.characters, deletedCharacters: [], ruleset: state.ruleset || "5e2014" },',
    '    combat: { entries: combat.entries || [], deletedEntries: [], active: !!combat.active, started: !!combat.started, fightMode: (typeof fightMode !== "undefined") ? !!fightMode : false, round: combat.round || 1, current: combat.current || 0 },',
    '    map: snapMap',
    '  }));',
    '  globalThis.__guardRecorded = { party: [], combat: [], map: [] };',
    '  var __origP = recordPartyIntent, __origC = recordCombatIntent, __origM = recordMapIntent;',
    '  function __guardPush(list, op) { try { list.push(JSON.parse(JSON.stringify(op))); } catch (e) { list.push(op); } }',
    '  recordPartyIntent = function (op) { var ok = __origP(op); if (ok) __guardPush(globalThis.__guardRecorded.party, op); return ok; };',
    '  recordCombatIntent = function (op) { var ok = __origC(op); if (ok) __guardPush(globalThis.__guardRecorded.combat, op); return ok; };',
    '  recordMapIntent = function (op) { var ok = __origM(op); if (ok) __guardPush(globalThis.__guardRecorded.map, op); return ok; };',
    '  if (typeof partyIntents !== "undefined") partyIntents.length = 0;',
    '  if (typeof combatIntents !== "undefined") combatIntents.length = 0;',
    '  if (typeof mapIntents !== "undefined") mapIntents.length = 0;',
    '  return "ok";',
    '})()'
  ];
  var r = s.runInCtx(lines.join('\n'));
  if (r !== 'ok') throw new Error('guard install did not return ok');
}

function runCaseGuardCheck(s, fc, fail) {
  /* Fold the recorded intents onto the snapshot and compare with
     the live state. Uses the case's fake cloud when it has one, else
     a throwaway (the fold never touches the network). */
  var foldCloud = fc || harness.createFakeCloud();
  var snapJson, recJson;
  try {
    snapJson = s.runInCtx('JSON.stringify(globalThis.__guardSnapshot || null)');
    recJson = s.runInCtx('JSON.stringify(globalThis.__guardRecorded || null)');
  } catch (e) {
    fail('divergence guard (runCase): guard could not run: ' + e.message);
    return;
  }
  if (!snapJson || snapJson === 'null' || !recJson || recJson === 'null') {
    fail('divergence guard (runCase): guard could not run: no snapshot/recorded state');
    return;
  }
  var snap = JSON.parse(snapJson);
  var rec = JSON.parse(recJson);
  /* Field lists from the sheet itself (js/sync-diff.js for party,
     js/intents.js for combat/map) — the same lists the server
     whitelists. */
  var partyFields, combatFields, mapFields;
  try {
    partyFields = JSON.parse(s.runInCtx('JSON.stringify(PARTY_UPDATE_FIELDS)'));
    combatFields = JSON.parse(s.runInCtx('JSON.stringify(COMBAT_UPDATE_FIELDS)'));
    mapFields = JSON.parse(s.runInCtx('JSON.stringify(MAP_UPDATE_FIELDS)'));
  } catch (e) {
    fail('divergence guard (runCase): guard could not run: ' + e.message);
    return;
  }
  /* The adopted docs, for the two places an adopt (not an intent)
     moves local state: (1) a fold op for an entity the snapshot
     lacks may have arrived via an adopt mid-action — seed it from
     the adopted doc and retry; (2) a local value that matches the
     adopted doc is adopted state, not an uncovered local change
     (e.g. map-stale-no-overwrite adopts the live map). */
  var adopted = { party: null, combat: null, map: null };
  try { adopted.party = JSON.parse(s.runInCtx('JSON.stringify(window.DND_CLOUD.debugAdopted())')); } catch (e) {}
  try { adopted.combat = JSON.parse(s.runInCtx('JSON.stringify(window.DND_COMBAT_SYNC.debugAdopted())')); } catch (e) {}
  try { adopted.map = JSON.parse(s.runInCtx('JSON.stringify(window.DND_MAP_SYNC.debugAdopted())')); } catch (e) {}
  var problems = [];
  /* --- fold --- */
  var foldedParty = JSON.parse(JSON.stringify(snap.party));
  var foldedCombat = JSON.parse(JSON.stringify(snap.combat));
  var foldedMap = JSON.parse(JSON.stringify(snap.map));
  function foldOne(store, folded, ops) {
    ops.forEach(function (op) {
      /* appendRoll / clearDiceLog only touch diceLog, which the
         comparison excludes — skip them in the fold. (They are
         still recorded and still flushed; the fold just has nothing
         to predict from them. Skipping also avoids the fold
         throwing on a non-numeric roll total — a cast announcement
         logs total "—", which the client now drops at record time:
         the entry stays in the local log and never syncs, by
         design, pending the separate product decision on cast
         announcements.) */
      if (op.op === 'appendRoll' || op.op === 'clearDiceLog') return;
      var res;
      try { res = foldCloud.applyOp(store, folded, op); } catch (e) { problems.push(store + ': intent ' + (op.op || '?') + ' threw in the fold: ' + e.message); return; }
      if (typeof res === 'string' && res.indexOf('rejected') === 0) {
        /* Not on the snapshot — but it may have arrived via an
           adopt mid-action (the map opens onto a seeded server
           doc). Seed it from the adopted doc and retry once. */
        var seeded = guardSeedFromAdopted(store, folded, adopted[store], op);
        if (seeded) {
          try { res = foldCloud.applyOp(store, folded, op); } catch (e) { problems.push(store + ': intent ' + (op.op || '?') + ' threw in the fold after seeding: ' + e.message); return; }
        }
        if (typeof res === 'string' && res.indexOf('rejected') === 0) problems.push(store + ': intent ' + (op.op || '?') + ' for ' + guardOpTarget(op) + ' was rejected by the fold (' + res + ') — the snapshot has no such entity, so the action site did not record its add');
      }
    });
  }
  foldOne('party', foldedParty, rec.party);
  foldOne('combat', foldedCombat, rec.combat);
  foldOne('map', foldedMap, rec.map);
  /* --- compare against the live state --- */
  var liveJson;
  try {
    liveJson = s.runInCtx('JSON.stringify({ party: { characters: state.characters, ruleset: state.ruleset || "5e2014" }, combat: { entries: combat.entries || [], active: !!combat.active, started: !!combat.started, fightMode: (typeof fightMode !== "undefined") ? !!fightMode : false, round: combat.round || 1, current: combat.current || 0 }, map: (typeof map !== "undefined" && map) ? map : null })');
  } catch (e) {
    fail('divergence guard (runCase): guard could not run: ' + e.message);
    return;
  }
  var live = JSON.parse(liveJson);
  /* Store-level adopted short-circuit: when the whole live store
     equals the adopted doc over the compared fields, the local
     state is fully adopted (e.g. map-stale-no-overwrite adopts the
     live map wholesale) — there is no uncovered local change in
     that store, so skip its entity-level compare. The check is
     strict (no deathSaves exception): a store that differs from
     the adopted doc only by the server-clear still runs the
     entity-level compare, which applies the rule. */
  function storeEqualsAdopted(store, liveStore, fields) {
    if (!adopted[store]) return false;
    var tmp = [];
    if (store === 'party') guardCompareParty(adopted[store], liveStore, adopted[store], fields, [], tmp);
    else if (store === 'combat') guardCompareCombat(adopted[store], liveStore, adopted[store], fields, tmp);
    else guardCompareMap(adopted[store], liveStore, adopted[store], fields, tmp);
    return tmp.length === 0;
  }
  if (!storeEqualsAdopted('party', live.party, partyFields)) guardCompareParty(foldedParty, live.party, adopted.party, partyFields, rec.party, problems);
  if (!storeEqualsAdopted('combat', live.combat, combatFields)) guardCompareCombat(foldedCombat, live.combat, adopted.combat, combatFields, problems);
  if (!storeEqualsAdopted('map', live.map, mapFields)) guardCompareMap(foldedMap, live.map, adopted.map, mapFields, problems);
  problems.forEach(function (p) { fail('divergence guard (runCase): ' + p); });
}

function guardOpTarget(op) {
  return op.id || (op.character && op.character.id) || (op.entry && op.entry.id) || op.tokenId || (op.token && op.token.id) || op.key || '?';
}

/* Seed a fold entity from the adopted doc (see runCaseGuardCheck):
   the op targets an entity the snapshot lacks but the adopted doc
   has — it arrived via an adopt mid-action. Returns true when it
   seeded something. */
function guardSeedFromAdopted(store, folded, adoptedDoc, op) {
  if (!adoptedDoc) return false;
  if (store === 'party') {
    var pid = op.id || (op.character && op.character.id);
    if (!pid) return false;
    var pc = null;
    (adoptedDoc.characters || []).forEach(function (c) { if (c.id === pid) pc = c; });
    if (!pc) return false;
    folded.characters.push(JSON.parse(JSON.stringify(pc)));
    return true;
  }
  if (store === 'combat') {
    var eid = op.id || (op.entry && op.entry.id);
    if (!eid) return false;
    var en = null;
    (adoptedDoc.entries || []).forEach(function (e) { if (e.id === eid) en = e; });
    if (!en) return false;
    folded.entries.push(JSON.parse(JSON.stringify(en)));
    return true;
  }
  if (store === 'map') {
    var tid = op.tokenId || (op.token && op.token.id);
    if (!tid) return false;
    var tk = null;
    (adoptedDoc.tokens || []).forEach(function (t) { if (t.id === tid) tk = t; });
    if (!tk) return false;
    folded.tokens.push(JSON.parse(JSON.stringify(tk)));
    return true;
  }
  return false;
}

function guardCompareParty(folded, liveParty, adoptedDoc, partyFields, recParty, problems) {
  var foldedById = {};
  (folded.characters || []).forEach(function (c) { foldedById[c.id] = c; });
  var localById = {};
  (liveParty.characters || []).forEach(function (c) { localById[c.id] = c; });
  var adoptedById = {};
  if (adoptedDoc) (adoptedDoc.characters || []).forEach(function (c) { adoptedById[c.id] = c; });
  var allIds = {};
  Object.keys(foldedById).forEach(function (id) { allIds[id] = true; });
  Object.keys(localById).forEach(function (id) { allIds[id] = true; });
  Object.keys(allIds).forEach(function (id) {
    var f = foldedById[id], l = localById[id];
    if (!f) {
      if (adoptedById[id] && guardSame(adoptedById[id], l)) return; /* adopted, not local */
      problems.push('party: character ' + (l.name || id) + ' is in local state but not in the folded snapshot — an add with no recorded upsertCharacter');
      return;
    }
    if (!l) {
      /* In the folded snapshot but not in local state: a delete
         with no recorded deleteCharacter. (An adopt never removes
         a fixture character — the party merge keeps local-only
         characters — so this cannot be an adopt.) */
      problems.push('party: character ' + (f.name || id) + ' is in the folded snapshot but not in local state — a delete with no recorded deleteCharacter');
      return;
    }
    partyFields.forEach(function (field) {
      if (field === 'diceLog') return; /* shared log, not covered here */
      if (guardSame(f[field], l[field])) return;
      if (field === 'deathSaves') {
        /* Documented divergence (2): the server clears death saves
           when a heal lifts HP above 0; the sheet does not clear
           them locally. Ignore only when the fold cleared them and
           the action healed this character. */
        var foldedCleared = f.deathSaves && f.deathSaves.succ === 0 && f.deathSaves.fail === 0;
        var healed = false;
        recParty.forEach(function (op) { if (op.op === 'adjustHp' && op.id === id && typeof op.delta === 'number' && op.delta > 0) healed = true; });
        if (foldedCleared && healed) return;
      }
      if (adoptedById[id] && guardSame(adoptedById[id][field], l[field])) return; /* adopted value */
      problems.push('party: ' + (l.name || id) + ' field ' + field + ' differs — folded ' + JSON.stringify(f[field]) + ', local ' + JSON.stringify(l[field]));
    });
  });
  if (!guardSame(folded.ruleset || '5e2014', liveParty.ruleset || '5e2014')) {
    if (!adoptedDoc || !guardSame(adoptedDoc.ruleset || '5e2014', liveParty.ruleset || '5e2014')) problems.push('party: ruleset differs — folded ' + folded.ruleset + ', local ' + liveParty.ruleset);
  }
}

function guardCompareCombat(folded, liveCombat, adoptedDoc, combatFields, problems) {
  var scalars = [['active', folded.active, liveCombat.active], ['started', folded.started, liveCombat.started], ['fightMode', folded.fightMode, liveCombat.fightMode], ['round', folded.round, liveCombat.round], ['current', folded.current, liveCombat.current]];
  scalars.forEach(function (sc) {
    if (sc[1] === sc[2]) return;
    if (adoptedDoc && adoptedDoc[sc[0]] === sc[2]) return; /* adopted value */
    problems.push('combat: scalar ' + sc[0] + ' differs — folded ' + JSON.stringify(sc[1]) + ', local ' + JSON.stringify(sc[2]));
  });
  var foldedById = {};
  (folded.entries || []).forEach(function (e) { foldedById[e.id] = e; });
  var localById = {};
  (liveCombat.entries || []).forEach(function (e) { localById[e.id] = e; });
  var adoptedById = {};
  if (adoptedDoc) (adoptedDoc.entries || []).forEach(function (e) { adoptedById[e.id] = e; });
  var allIds = {};
  Object.keys(foldedById).forEach(function (id) { allIds[id] = true; });
  Object.keys(localById).forEach(function (id) { allIds[id] = true; });
  Object.keys(allIds).forEach(function (id) {
    var f = foldedById[id], l = localById[id];
    if (!f) {
      if (adoptedById[id] && guardSame(adoptedById[id], l)) return; /* adopted, not local */
      problems.push('combat: entry ' + (l.name || id) + ' is in local state but not in the folded snapshot — an add with no recorded addEntry');
      return;
    }
    if (!l) {
      problems.push('combat: entry ' + (f.name || id) + ' is in the folded snapshot but not in local state — a remove with no recorded removeEntry');
      return;
    }
    combatFields.forEach(function (field) {
      if (guardSame(f[field], l[field])) return;
      if (adoptedById[id] && guardSame(adoptedById[id][field], l[field])) return; /* adopted value */
      problems.push('combat: entry ' + (l.name || id) + ' field ' + field + ' differs — folded ' + JSON.stringify(f[field]) + ', local ' + JSON.stringify(l[field]));
    });
  });
}

function guardCompareMap(folded, liveMap, adoptedDoc, mapFields, problems) {
  if (!liveMap) return; /* map never opened: nothing to compare */
  var foldedById = {};
  (folded.tokens || []).forEach(function (t) { foldedById[t.id] = t; });
  var localById = {};
  (liveMap.tokens || []).forEach(function (t) { localById[t.id] = t; });
  var adoptedById = {};
  if (adoptedDoc) (adoptedDoc.tokens || []).forEach(function (t) { adoptedById[t.id] = t; });
  var allIds = {};
  Object.keys(foldedById).forEach(function (id) { allIds[id] = true; });
  Object.keys(localById).forEach(function (id) { allIds[id] = true; });
  Object.keys(allIds).forEach(function (id) {
    var f = foldedById[id], l = localById[id];
    if (!f) {
      if (adoptedById[id] && guardSame(adoptedById[id], l)) return; /* adopted, not local */
      problems.push('map: token ' + (l.name || id) + ' is in local state but not in the folded snapshot — an add with no recorded addToken');
      return;
    }
    if (!l) {
      problems.push('map: token ' + (f.name || id) + ' is in the folded snapshot but not in local state — a delete with no recorded deleteToken');
      return;
    }
    if (f.x !== l.x || f.y !== l.y) {
      if (!(adoptedById[id] && adoptedById[id].x === l.x && adoptedById[id].y === l.y)) problems.push('map: token ' + (l.name || id) + ' position differs — folded (' + f.x + ',' + f.y + '), local (' + l.x + ',' + l.y + ')');
    }
    if ((f.ownerVisitorId || null) !== (l.ownerVisitorId || null)) {
      if (!(adoptedById[id] && (adoptedById[id].ownerVisitorId || null) === (l.ownerVisitorId || null))) problems.push('map: token ' + (l.name || id) + ' owner differs — folded ' + JSON.stringify(f.ownerVisitorId) + ', local ' + JSON.stringify(l.ownerVisitorId));
    }
    /* movedBy is part of the token's comparable form (mapTokenKey):
       a drag records it in the moveToken op, so the fold carries it. */
    if (!guardSame(f.movedBy || null, l.movedBy || null)) {
      if (!(adoptedById[id] && guardSame(adoptedById[id].movedBy || null, l.movedBy || null))) problems.push('map: token ' + (l.name || id) + ' movedBy differs — folded ' + JSON.stringify(f.movedBy) + ', local ' + JSON.stringify(l.movedBy));
    }
    /* HP / AC / conditions on a CHARACTER token are display copies
       refreshed from the party on render (refreshTokenCopies) —
       never synced, never in the mapTokenKey form of an addToken —
       so they are not map mutations and are not compared here (the
       party guard covers the underlying character). On a foe token
       they are real map state (set via updateToken) and are
       compared. */
    var isCharToken = (l.kind || 'character') === 'character';
    mapFields.forEach(function (field) {
      if ((field === 'hp' || field === 'ac' || field === 'conditions') && isCharToken) return;
      if (guardSame(f[field], l[field])) return;
      if (adoptedById[id] && guardSame(adoptedById[id][field], l[field])) return; /* adopted value */
      problems.push('map: token ' + (l.name || id) + ' field ' + field + ' differs — folded ' + JSON.stringify(f[field]) + ', local ' + JSON.stringify(l[field]));
    });
  });
  var liveGrid = (liveMap.map && liveMap.map.grid) || {};
  var liveImage = (liveMap.map && liveMap.map.image) || null;
  if (!guardSame(folded.map.grid, liveGrid)) {
    if (!(adoptedDoc && adoptedDoc.map && guardSame(adoptedDoc.map.grid, liveGrid))) problems.push('map: grid differs — folded ' + JSON.stringify(folded.map.grid) + ', local ' + JSON.stringify(liveGrid));
  }
  if (!guardSame(folded.map.image, liveImage)) {
    if (!(adoptedDoc && adoptedDoc.map && guardSame(adoptedDoc.map.image, liveImage))) problems.push('map: image differs — folded ' + JSON.stringify(folded.map.image) + ', local ' + JSON.stringify(liveImage));
  }
  if ((folded.name || '') !== (liveMap.name || '')) {
    if (!(adoptedDoc && (adoptedDoc.name || '') === (liveMap.name || ''))) problems.push('map: name differs — folded ' + JSON.stringify(folded.name) + ', local ' + JSON.stringify(liveMap.name));
  }
  if (!guardSame(folded.dm, liveMap.dm || null)) {
    if (!(adoptedDoc && guardSame(adoptedDoc.dm, liveMap.dm || null))) problems.push('map: dm differs — folded ' + JSON.stringify(folded.dm) + ', local ' + JSON.stringify(liveMap.dm));
  }
  var fd = (folded.deletedTokens || []).slice().sort();
  var ld = (liveMap.deletedTokens || []).slice().sort();
  if (!guardSame(fd, ld)) {
    var ad = adoptedDoc ? (adoptedDoc.deletedTokens || []).slice().sort() : [];
    if (!guardSame(ad, ld)) problems.push('map: deletedTokens differ — folded ' + JSON.stringify(fd) + ', local ' + JSON.stringify(ld));
  }
}

// ---- One case --------------------------------------------------------------
async function runCase(code, c) {
  var result = { id: c.id, group: c.group, name: c.name, status: 'PASS', failures: [], actual: {} };
  // 0. Suite self-consistency: does rules.js agree with the case?
  var suiteErr = engineCheck(c);
  if (suiteErr) {
    result.status = 'SUITE-ERROR';
    result.failures.push('SUITE-ERROR: ' + suiteErr);
    return result;
  }
  // Two-browser map cases run their own flow (two sheets, one cloud).
  if (c.twoBrowser) return runTwoBrowserCase(code, c);
  // Sync-protocol cases run their own multi-browser flow (runSyncCase).
  if (c.sync) return runSyncCase(code, c);
  var fc = null;
  if (c.fakeCloud || c.cloudSeed || c.cloudSeedRolls) {
    fc = harness.createFakeCloud();
    if (c.cloudSeed) fc.store.map = JSON.parse(JSON.stringify(c.cloudSeed));
    /* failMapGets: the next N GETs to /api/map answer 503
       blob_not_configured instead of the document (PR #18) — the
       load-time init must treat one such verdict as transient and
       retry, and latch local-only only after consecutive
       confirmations. Primed here, before the sheet loads, so the
       very first init GET can be the failing one. */
    if (c.failMapGets) fc.failNextGets('map', c.failMapGets, 503, 'blob_not_configured');
    // A rolls document the fake cloud already holds (seeded before the
    // sheet loads, so the rolls init adopts it): the fake cloud stores
    // entries verbatim — it does NOT coerce `at` or implement
    // removeEntry (that is the live server's job, verified by curl
    // against staging) — so a seeded numeric-string `at` exercises the
    // client's defensive rendering, not the server.
    if (c.cloudSeedRolls) fc.store.rolls = JSON.parse(JSON.stringify(c.cloudSeedRolls));
  }
  var s;
  try {
    var sheetOpts = fc ? { fakeCloud: fc, seed: c.seed } : (c.seed ? { seed: c.seed } : {});
    if (c.initialHash) sheetOpts.initialHash = c.initialHash;
    s = harness.createSheet(code, sheetOpts);
  } catch (e) {
    result.status = 'ERROR';
    result.failures.push('ERROR loading sheet: ' + e.message);
    return result;
  }
  // Routing cold-load cases (PR #17): the route apply runs during
  // script eval, before the fixture loads — and the party cloud-init
  // lands a moment later and re-renders. Capture which view the
  // sheet opened on AFTER letting the init settle, before the
  // fixture navigates away: on the fix the map/sheet is still
  // showing; on main the init yanked it (or it never opened).
  if (c.initialHash) {
    await sleep(250);
    setRouteCase(s, {
      coldHash: s.runInCtx('location.hash'),
      coldMapShown: s.runInCtx("document.getElementById('viewMap').style.display") !== 'none',
      coldMapTitle: mapText(s).indexOf('Battle Map') !== -1,
      coldSheetShown: s.runInCtx("document.getElementById('viewSheet').style.display") !== 'none',
      coldSheetShowsFighter: s.sheetText().indexOf('Test Fighter') !== -1,
      coldRosterShown: s.runInCtx("document.getElementById('viewRoster').style.display") !== 'none',
      coldDmShown: s.runInCtx("document.getElementById('viewDM').style.display") !== 'none',
    });
  }
  var beforeLogLen = 0;
  try {
    var char = s.loadFixture(c.fixture);
    // Multi-character cases (the turn tracker): load the rest of the
    // party, then put the active character back on the first one.
    if (c.party) {
      c.party.forEach(function (p) { s.loadFixture(p); });
      s.T.state.activeId = char.id;
      s.T.renderSheet();
    }
    beforeLogLen = (char.diceLog || []).length;
    /* Divergence guard (PR #3 second review): snapshot the state
       after the fixture loads, clear the queues, and record every
       intent the action records — see installRunCaseGuard. A guard
       that cannot be installed fails the case loudly. */
    var guardInstalled = false;
    try { installRunCaseGuard(s); guardInstalled = true; } catch (e) { result.failures.push('divergence guard (runCase): guard could not run: ' + e.message); }
    // Reference actions re-render the sheet for display checks.
    if (c.action.type === 'roll-ability') doRollAbility(s, c);
    else if (c.action.type === 'slot-toggle') {
      // Slot pips share data-slot per level; pick by data-sloti.
      // Per-level group headers carry their own pips too (4 Dec 2026,
      // D&D Beyond refinement), marked data-slot-hdr: where 'header'
      // taps the header pip, the default taps the top-section pip.
      s.switchTab('spells');
      var pips = s.doc.querySelectorAll('[data-slot]');
      var pip = pips.find(function (p) {
        if (p.getAttribute('data-slot') !== String(c.action.level) ||
          p.getAttribute('data-sloti') !== String(c.action.index)) return false;
        if (c.action.where === 'header') return p.getAttribute('data-slot-hdr') === '1';
        return p.getAttribute('data-slot-hdr') !== '1';
      });
      if (!pip) throw new Error('slot pip not found: level ' + c.action.level + ' index ' + c.action.index + (c.action.where ? ' (' + c.action.where + ')' : ''));
      pip.click();
    } else await doAction(s, c, { fakeCloud: fc });
    if (c.action.type && c.action.type.indexOf('reference-') === 0) s.T.renderSheet();
  } catch (e) {
    stopSheetTimers(s);
    result.status = 'ERROR';
    result.failures.push('ERROR performing action: ' + e.message);
    return result;
  }

  if (c.gap) {
    // The sheet does not support this; record what it actually does and
    // mark GAP, never a failure.
    var gc = s.getChar();
    result.status = 'GAP';
    result.actual = { note: 'sheet does not support this calculation', state: {} };
    if (c.expected && c.expected.state) {
      Object.keys(c.expected.state).forEach(function (p) {
        result.actual.state[p] = getPath(gc, p);
      });
    }
    try { result.actual.map = s.runInCtx('globalThis.__mapCase || {}'); } catch (e) { /* no map state */ }
    result.failures.push('GAP: ' + (c.gapNote || 'sheet does not compute this (recorded, not a failure)'));
    stopSheetTimers(s);
    return result;
  }

  var e = c.expected || {};
  var ch = s.getChar();
  var log = s.getLastLog();
  var toast = s.getToast();
  var text = s.sheetText();
  var dmText = s.dmText ? s.dmText() : '';
  var rosterText = s.rosterText ? s.rosterText() : '';

  function fail(msg) { result.failures.push(msg); }

  if (e.total !== undefined) {
    var actualTotal = log ? log.total : undefined;
    result.actual.total = actualTotal;
    if (actualTotal !== e.total) fail('roll total: expected ' + fmt(e.total) + ', sheet showed ' + fmt(actualTotal));
  }
  if (e.label !== undefined) {
    var actualLabel = log ? log.label : undefined;
    result.actual.label = actualLabel;
    if (!actualLabel || actualLabel.indexOf(e.label) === -1) fail('roll label: expected to contain ' + fmt(e.label) + ', sheet showed ' + fmt(actualLabel));
  }
  if (e.detail) {
    var actualDetail = log ? log.detail : undefined;
    result.actual.detail = actualDetail;
    e.detail.forEach(function (sub) {
      if (!actualDetail || actualDetail.indexOf(sub) === -1) fail('roll detail: expected to contain ' + fmt(sub) + ', sheet showed ' + fmt(actualDetail));
    });
  }
  if (e.kind !== undefined) {
    var actualKind = log ? log.kind : undefined;
    result.actual.kind = actualKind;
    if (actualKind !== e.kind) fail('roll kind: expected ' + fmt(e.kind) + ', sheet showed ' + fmt(actualKind));
  }
  if (e.toast) {
    result.actual.toast = toast;
    e.toast.forEach(function (sub) {
      if (toast.indexOf(sub) === -1) fail('toast: expected to contain ' + fmt(sub) + ', toast showed ' + fmt(toast));
    });
  }
  if (e.state) {
    result.actual.state = {};
    Object.keys(e.state).forEach(function (p) {
      var actual = getPath(ch, p);
      result.actual.state[p] = actual;
      if (actual !== e.state[p]) fail('state ' + p + ': expected ' + fmt(e.state[p]) + ', sheet has ' + fmt(actual));
    });
  }
  if (e.display) {
    e.display.forEach(function (sub) {
      if (text.indexOf(sub) === -1) fail('display: expected sheet to show ' + fmt(sub) + ' (sheet text: ' + fmt(text.slice(0, 400)) + '…)');
    });
  }
  if (e.displayAbsent) {
    e.displayAbsent.forEach(function (sub) {
      if (text.indexOf(sub) !== -1) fail('display: expected sheet NOT to show ' + fmt(sub));
    });
  }
  if (e.dmDisplay) {
    e.dmDisplay.forEach(function (sub) {
      if (dmText.indexOf(sub) === -1) fail('DM view: expected to show ' + fmt(sub) + ' (DM text: ' + fmt(dmText.slice(0, 400)) + '…)');
    });
  }
  if (e.dmDisplayAbsent) {
    e.dmDisplayAbsent.forEach(function (sub) {
      if (dmText.indexOf(sub) !== -1) fail('DM view: expected NOT to show ' + fmt(sub));
    });
  }
  if (e.rosterDisplay) {
    e.rosterDisplay.forEach(function (sub) {
      if (rosterText.indexOf(sub) === -1) fail('roster: expected to show ' + fmt(sub));
    });
  }
  if (e.rosterDisplayAbsent) {
    e.rosterDisplayAbsent.forEach(function (sub) {
      if (rosterText.indexOf(sub) !== -1) fail('roster: expected NOT to show ' + fmt(sub));
    });
  }
  if (e.rosterCount !== undefined) {
    var rc = s.T.state.characters.length;
    result.actual.rosterCount = rc;
    if (rc !== e.rosterCount) fail('roster: expected ' + e.rosterCount + ' characters, roster has ' + rc);
  }
  if (e.storedAbsent) {
    var storedParty = s.runInCtx('localStorage.getItem("dnd-standalone-party-v1")') || '';
    e.storedAbsent.forEach(function (sub) {
      if (storedParty.indexOf(sub) !== -1) fail('stored party: expected localStorage NOT to contain ' + fmt(sub) + ' — a foe leaked into the party file');
    });
  }
  if (e.foeRerollAbsent) {
    // A foe's entry in the player-side tracker must have no Re-roll
    // button: players can see foes, not re-roll them. Scope the
    // check to the player sheet (viewSheet) — the DM view
    // legitimately has a Re-roll button for every entry, foes included.
    var cbEntries = s.runInCtx('combat.entries');
    var manualIds = {};
    cbEntries.forEach(function (en) { if (en.manual) manualIds[en.id] = true; });
    var sheetEl = s.doc.getElementById('viewSheet');
    var rerollBtns = sheetEl ? sheetEl.querySelectorAll('[data-combat-reroll]') : [];
    rerollBtns.forEach(function (b) {
      if (manualIds[b.getAttribute('data-combat-reroll')]) fail('player tracker: foe entry has a Re-roll button (data-combat-reroll=' + b.getAttribute('data-combat-reroll') + ')');
    });
  }
  if (e.panelOrder) {
    var panels = s.doc.querySelectorAll('[data-tabpanel="' + e.panelOrder.panel + '"]');
    var panelText = panels.length ? panels[0].textContent.replace(/\s+/g, ' ') : '';
    e.panelOrder.pairs.forEach(function (pair) {
      var i1 = panelText.indexOf(pair[0]), i2 = panelText.indexOf(pair[1]);
      if (i1 === -1) fail('panel order: ' + fmt(pair[0]) + ' not found in the ' + e.panelOrder.panel + ' panel');
      else if (i2 === -1) fail('panel order: ' + fmt(pair[1]) + ' not found in the ' + e.panelOrder.panel + ' panel');
      else if (i1 >= i2) fail('panel order: expected ' + fmt(pair[0]) + ' before ' + fmt(pair[1]) + ' in the ' + e.panelOrder.panel + ' panel');
    });
  }
  if (e.docTitle !== undefined) {
    var title = s.runInCtx('document.title');
    result.actual.docTitle = title;
    if (title !== e.docTitle) fail('tab title: expected ' + fmt(e.docTitle) + ', found ' + fmt(title));
  }
  if (e.domAbsent) {
    e.domAbsent.forEach(function (sel) {
      var nodes = s.doc.querySelectorAll(sel);
      if (nodes.length) fail('DOM: expected no element matching ' + fmt(sel) + ', found ' + nodes.length);
    });
  }
  if (e.domPresent) {
    e.domPresent.forEach(function (sel) {
      var nodes = s.doc.querySelectorAll(sel);
      if (!nodes.length) fail('DOM: expected an element matching ' + fmt(sel) + ', found none');
    });
  }
  if (e.cssContains) {
    // The fake DOM has no layout engine, so a stylesheet rule can
    // only be pinned by its text. code.css is the shipped
    // css/style.css from the tree under test (local disk or the live
    // deployment), loaded in main().
    e.cssContains.forEach(function (sub) {
      if (!code.css || code.css.indexOf(sub) === -1) fail('stylesheet: expected css/style.css to contain ' + fmt(sub));
    });
  }
  if (e.readonlyInputs) {
    // An input's value can contain spaces, which the fake DOM's
    // selector engine cannot express (it splits selectors on
    // whitespace) — so a readonly input is pinned by its value here
    // instead of by a domPresent selector.
    var roInputs = s.doc.querySelectorAll('input[readonly]');
    e.readonlyInputs.forEach(function (v) {
      var found = roInputs.some(function (n) { return n.attrs.value === v; });
      if (!found) fail('DOM: expected a readonly input with value ' + fmt(v) + ', found none');
    });
  }
  if (e.modalDisplay) {
    var modalBox = s.doc.getElementById('modalBox');
    var modalText = modalBox ? modalBox.textContent.replace(/\s+/g, ' ') : '';
    e.modalDisplay.forEach(function (sub) {
      if (modalText.indexOf(sub) === -1) fail('modal: expected to show ' + fmt(sub));
    });
  }
  if (e.modalDisplayAbsent) {
    var modalBox2 = s.doc.getElementById('modalBox');
    var modalText2 = modalBox2 ? modalBox2.textContent.replace(/\s+/g, ' ') : '';
    e.modalDisplayAbsent.forEach(function (sub) {
      if (modalText2.indexOf(sub) !== -1) fail('modal: expected NOT to show ' + fmt(sub));
    });
  }
  if (e.modalOpen !== undefined) {
    var bg = s.doc.getElementById('modalBg');
    var open = bg ? bg.className.indexOf('open') >= 0 : false;
    result.actual.modalOpen = open;
    if (open !== e.modalOpen) fail('modal: expected open=' + e.modalOpen + ', found ' + open);
  }
  if (e.castLevelOptions) {
    // The cast-at-level select beside a spell's Cast button: its
    // option values, in order, must match exactly (slot cap, 4 Dec
    // 2026). Accepts one {index, options} or an array of them.
    var clSpecs = Array.isArray(e.castLevelOptions) ? e.castLevelOptions : [e.castLevelOptions];
    clSpecs.forEach(function (spec) {
      var clSels = s.doc.querySelectorAll('[data-castlevel]');
      var clSel = clSels.find(function (x) { return x.getAttribute('data-castlevel') === String(spec.index); });
      if (!clSel) { fail('cast-level options: no cast-level select for spell index ' + spec.index); return; }
      var actualOpts = clSel.children.filter(function (o) { return o.tag === 'option'; }).map(function (o) { return o.attrs.value !== undefined ? String(o.attrs.value) : o.textContent.trim(); });
      result.actual.castLevelOptions = actualOpts;
      if (JSON.stringify(actualOpts) !== JSON.stringify(spec.options.map(String))) fail('cast-level options for spell index ' + spec.index + ': expected [' + spec.options.join(', ') + '], found [' + actualOpts.join(', ') + ']');
    });
  }
  if (e.spellGroups) {
    // Spells grouped by level: the .spell-group-h headers, in order,
    // must match exactly — including the unused-slot count in each
    // header, and no slot line on Cantrips.
    var headers = s.doc.querySelectorAll('.spell-group-h');
    var actualGroups = headers.map(function (h) { return h.textContent.replace(/\s+/g, ' ').trim(); });
    result.actual.spellGroups = actualGroups;
    if (actualGroups.length !== e.spellGroups.length) {
      fail('spell groups: expected ' + e.spellGroups.length + ' level sections (' + e.spellGroups.join(' | ') + '), found ' + actualGroups.length + ' (' + actualGroups.join(' | ') + ')');
    } else {
      e.spellGroups.forEach(function (g, i) {
        if (actualGroups[i] !== g) fail('spell group ' + i + ': expected ' + fmt(g) + ', found ' + fmt(actualGroups[i]));
      });
    }
  }
  if (e.scrollCalls !== undefined) {
    var calls = s.runInCtx('globalThis.__scrolled || 0');
    result.actual.scrollCalls = calls;
    if (calls !== e.scrollCalls) fail('scroll: expected ' + e.scrollCalls + ' window.scrollTo calls on tab switch, got ' + calls);
  }
  if (e.stored) {
    var storedParty = s.runInCtx('localStorage.getItem("dnd-standalone-party-v1")') || '';
    result.actual.storedParty = storedParty.slice(0, 200);
    e.stored.forEach(function (sub) {
      if (storedParty.indexOf(sub) === -1) fail('stored party: expected localStorage to contain ' + fmt(sub));
    });
  }
  if (e.storedHomebrew) {
    var storedHb = s.runInCtx('localStorage.getItem("dnd-homebrew-v1")') || '';
    result.actual.storedHomebrew = storedHb.slice(0, 200);
    e.storedHomebrew.forEach(function (sub) {
      if (storedHb.indexOf(sub) === -1) fail('stored homebrew: expected localStorage to contain ' + fmt(sub));
    });
  }
  if (e.textareaHeight) {
    // Auto-grow: the editing textarea's inline height must have grown
    // past the 90px minimum for long content.
    var taH = s.doc.querySelectorAll("[data-f='" + e.textareaHeight.field + "']")[0];
    if (!taH) fail('textareaHeight: textarea not found: ' + e.textareaHeight.field);
    else {
      var hPx = parseInt((taH.style && taH.style.height) || '0', 10) || 0;
      result.actual.textareaHeight = hPx;
      if (hPx < e.textareaHeight.minPx) fail('textareaHeight: expected ' + e.textareaHeight.field + ' at least ' + e.textareaHeight.minPx + 'px tall, got ' + hPx + 'px');
    }
  }
  if (e.logLengthDelta !== undefined) {
    var afterLen = (ch.diceLog || []).length;
    var delta = afterLen - beforeLogLen;
    result.actual.logLengthDelta = delta;
    if (delta !== e.logLengthDelta) fail('dice log: expected ' + e.logLengthDelta + ' new entr' + (e.logLengthDelta === 1 ? 'y' : 'ies') + ', got ' + delta);
  }
  if (e.combat) {
    // The turn tracker state (per-browser, localStorage-backed): active,
    // round, current turn index, and the ordered entries.
    var cb = s.runInCtx('combat');
    result.actual.combat = JSON.parse(JSON.stringify(cb));
    if (e.combat.active !== undefined && cb.active !== e.combat.active) fail('combat active: expected ' + fmt(e.combat.active) + ', tracker has ' + fmt(cb.active));
    if (e.combat.started !== undefined && cb.started !== e.combat.started) fail('combat started: expected ' + fmt(e.combat.started) + ', tracker has ' + fmt(cb.started));
    if (e.combat.waiting !== undefined) {
      // Who still has to roll: party characters with no tracker entry.
      var pendNames = s.T.state.characters.filter(function (ch) { return !cb.entries.some(function (en) { return en.charId === ch.id; }); }).map(function (ch) { return ch.name; });
      result.actual.waiting = pendNames;
      if (JSON.stringify(pendNames) !== JSON.stringify(e.combat.waiting)) fail('combat waiting: expected ' + fmt(e.combat.waiting) + ', tracker has ' + fmt(pendNames));
    }
    if (e.combat.round !== undefined && cb.round !== e.combat.round) fail('combat round: expected ' + fmt(e.combat.round) + ', tracker has ' + fmt(cb.round));
    if (e.combat.current !== undefined && cb.current !== e.combat.current) fail('combat current turn: expected ' + fmt(e.combat.current) + ', tracker has ' + fmt(cb.current));
    if (e.combat.entries) {
      if (cb.entries.length !== e.combat.entries.length) fail('combat entries: expected ' + e.combat.entries.length + ' entries, tracker has ' + cb.entries.length);
      else e.combat.entries.forEach(function (exp, i) {
        var act = cb.entries[i];
        if (exp.name !== undefined && act.name !== exp.name) fail('combat entry ' + i + ' name: expected ' + fmt(exp.name) + ', tracker has ' + fmt(act.name));
        if (exp.initiative !== undefined && act.initiative !== exp.initiative) fail('combat entry ' + i + ' initiative: expected ' + fmt(exp.initiative) + ', tracker has ' + fmt(act.initiative));
        if (exp.roll !== undefined && act.roll !== exp.roll) fail('combat entry ' + i + ' roll: expected ' + fmt(exp.roll) + ', tracker has ' + fmt(act.roll));
        if (exp.manual !== undefined && !!act.manual !== !!exp.manual) fail('combat entry ' + i + ' manual: expected ' + fmt(exp.manual) + ', tracker has ' + fmt(act.manual));
        if (exp.hp !== undefined) {
          var ah = act.hp || {};
          if (ah.current !== exp.hp.current || ah.max !== exp.hp.max) fail('combat entry ' + i + ' HP: expected ' + exp.hp.current + '/' + exp.hp.max + ', tracker has ' + ah.current + '/' + ah.max);
        }
        if (exp.ac !== undefined && act.ac !== exp.ac) fail('combat entry ' + i + ' AC: expected ' + fmt(exp.ac) + ', tracker has ' + fmt(act.ac));
      });
    }
  }
  if (e.rollMode !== undefined) {
    // The roll-mode toggle in the toolbar: which button carries .on.
    // A d20 roll consumes the mode and resets it to Normal (see
    // rollD20 in the sheet); damage rolls must not touch it.
    var onBtn = s.doc.querySelectorAll('.rollmode button').find(function (b) { return (b.className || '').split(/\s+/).indexOf('on') >= 0; });
    var mode = onBtn ? onBtn.getAttribute('data-mode') : null;
    result.actual.rollMode = mode;
    if (mode !== e.rollMode) fail('roll mode: expected the toggle on ' + fmt(e.rollMode) + ', toggle shows ' + fmt(mode));
  }
  if (e.partyHp) {
    // The party HP strip (fight mode only): one [data-partyhp] row per
    // character in the party roster, in roster order. Each entry checks
    // the row's text (name, "cur / max", temp) and its state classes.
    // NOTE: the harness's selector matching also returns descendants
    // of a matching node (an ancestor counts as a match), so filter to
    // the buttons that actually carry the attribute.
    var rows = s.doc.querySelectorAll('[data-partyhp]').filter(function (r) { return r.getAttribute('data-partyhp') !== null; });
    result.actual.partyHp = rows.map(function (r) { return r.textContent.replace(/\s+/g, ' ').trim(); });
    if (rows.length !== e.partyHp.length) {
      fail('party HP strip: expected ' + e.partyHp.length + ' lines, strip has ' + rows.length);
    } else e.partyHp.forEach(function (exp, i) {
      var row = rows[i];
      var txt = row.textContent.replace(/\s+/g, ' ').trim();
      if (exp.name !== undefined && txt.indexOf(exp.name) === -1) fail('party HP line ' + i + ': expected name ' + fmt(exp.name) + ', line shows ' + fmt(txt));
      if (exp.hp !== undefined && txt.indexOf(exp.hp) === -1) fail('party HP line ' + i + ' (' + (exp.name || '?') + '): expected HP ' + fmt(exp.hp) + ', line shows ' + fmt(txt));
      if (exp.temp !== undefined) {
        if (exp.temp > 0 && txt.indexOf('(+' + exp.temp + ' temp)') === -1) fail('party HP line ' + i + ' (' + (exp.name || '?') + '): expected temp ' + fmt(exp.temp) + ', line shows ' + fmt(txt));
        if (exp.temp <= 0 && txt.indexOf('temp') !== -1) fail('party HP line ' + i + ' (' + (exp.name || '?') + '): expected no temp HP, line shows ' + fmt(txt));
      }
      if (exp.bloodied !== undefined && row.classList.contains('party-hp-bloodied') !== !!exp.bloodied) fail('party HP line ' + i + ' (' + (exp.name || '?') + '): expected bloodied ' + fmt(exp.bloodied) + ', line shows ' + fmt(txt));
      if (exp.down !== undefined && row.classList.contains('party-hp-down') !== !!exp.down) fail('party HP line ' + i + ' (' + (exp.name || '?') + '): expected down ' + fmt(exp.down) + ', line shows ' + fmt(txt));
      if (exp.active !== undefined && row.classList.contains('party-hp-active') !== !!exp.active) fail('party HP line ' + i + ' (' + (exp.name || '?') + '): expected active ' + fmt(exp.active) + ', line shows ' + fmt(txt));
    });
  }
  if (e.bodyClass) {
    if (!s.doc.body.classList.contains(e.bodyClass)) fail('body class: expected <body> to have class ' + fmt(e.bodyClass));
  }
  if (e.bodyClassAbsent) {
    if (s.doc.body.classList.contains(e.bodyClassAbsent)) fail('body class: expected <body> NOT to have class ' + fmt(e.bodyClassAbsent));
  }
  checkMapExpectations(s, e, result, fail);
  /* Divergence guard (PR #3 second review): fold the recorded
     intents onto the post-fixture snapshot and compare with the
     live state. Skipped for gap cases and action-ERROR cases
     (both return early above), and when the guard could not be
     installed (already recorded as a failure). */
  if (guardInstalled) {
    try { runCaseGuardCheck(s, fc, fail); } catch (e) { fail('divergence guard (runCase): guard could not run: ' + e.message); }
  }

  stopSheetTimers(s);
  if (result.failures.length) result.status = 'FAIL';
  return result;
}

// ---- Main ------------------------------------------------------------------
async function main() {
  console.log('Independent D&D character sheet test suite');
  console.log('Target: ' + target + ' (' + (target === 'local' ? 'local tree, no fetch' : harness.TARGETS[target]) + ')');
  var code;
  try {
    code = await harness.loadSheetCode(target);
  } catch (e) {
    console.error('FATAL: could not load the sheet: ' + e.message);
    process.exit(2);
  }
  // Local mode asserts its own premise: the code must really have come
  // from the local tree. loadSheetCode('local') never fetches, so this
  // can only fail if the loader changes under us — but CI's whole point
  // is testing this code, so check it rather than assume it.
  if (target === 'local' && code.source !== 'local') {
    console.error('FATAL: --local run did not load the local tree (source: ' + code.source + ')');
    process.exit(2);
  }
  console.log('Sheet source: ' + code.source);
  // The stylesheet, for cases that pin the read-mode CSS rules (see
  // e.cssContains below). Same failure mode as the code load: if it
  // cannot be read, the run cannot say anything, so fail hard.
  try {
    code.css = await harness.loadSheetCss(target);
  } catch (e) {
    console.error('FATAL: could not load the stylesheet: ' + e.message);
    process.exit(2);
  }
  var runCases = onlyFilter ? CASES.filter(function (c) { return c.id.indexOf(onlyFilter) !== -1; }) : CASES;
  if (onlyFilter) console.log('Only: cases whose id contains "' + onlyFilter + '" (' + runCases.length + ' of ' + CASES.length + ')');
  console.log('Cases: ' + runCases.length + '\n');

  var results = [];
  for (var i = 0; i < runCases.length; i++) results.push(await runCase(code, runCases[i]));

  var groups = {};
  results.forEach(function (r) { (groups[r.group] = groups[r.group] || []).push(r); });

  var pass = 0, fail = 0, gap = 0, err = 0, suiteErr = 0;
  Object.keys(groups).forEach(function (g) {
    console.log('## ' + g);
    groups[g].forEach(function (r) {
      var mark = { PASS: 'PASS', FAIL: 'FAIL', GAP: 'GAP ', ERROR: 'ERR ', 'SUITE-ERROR': 'SUITE-ERR' }[r.status];
      console.log('  [' + mark + '] ' + r.id + ' — ' + r.name);
      r.failures.forEach(function (f) { console.log('         ' + f); });
      if (r.status === 'PASS') pass++;
      else if (r.status === 'FAIL') fail++;
      else if (r.status === 'GAP') gap++;
      else if (r.status === 'SUITE-ERROR') suiteErr++;
      else err++;
    });
  });

  var total = results.length;
  console.log('\nSummary: ' + pass + ' passed, ' + fail + ' failed, ' + gap + ' gaps, ' +
    err + ' errors, ' + suiteErr + ' suite-errors, out of ' + total + ' cases.');

  var fails = results.filter(function (r) { return r.status === 'FAIL' || r.status === 'ERROR' || r.status === 'SUITE-ERROR'; });
  var gaps = results.filter(function (r) { return r.status === 'GAP'; });

  var report = [];
  report.push('# Independent test suite — report');
  report.push('');
  report.push('Target: ' + target + ' (' + (target === 'local' ? 'local tree, no fetch' : harness.TARGETS[target]) + ')');
  report.push('Sheet source: ' + code.source);
  report.push('Run at: ' + new Date().toISOString());
  report.push('Cases: ' + total + ' — ' + pass + ' passed, ' + fail + ' failed, ' + gap + ' gaps, ' + err + ' errors, ' + suiteErr + ' suite-errors.');
  if (onlyFilter) report.push('Filtered run: only cases whose id contains "' + onlyFilter + '" (' + total + ' of ' + CASES.length + ' cases in the suite).');
  report.push('');
  report.push('How it works: each case builds a fixture through the sheet\'s own character factory, performs the action through the sheet\'s own UI buttons/inputs with seeded dice, and reads the result from the sheet\'s own dice log, toast, character state and rendered text. Expected values are hand-written in cases.js and cross-checked against rules.js, an independent re-implementation of the SRD 5.1 rules. A case passes only if the UI shows the expected roll and result.');
  report.push('');
  if (fails.length) {
    report.push('## FAILURES (' + fails.length + ') — the sheet gets these wrong');
    report.push('');
    fails.forEach(function (r) {
      report.push('### ' + r.id + ' — ' + r.name);
      report.push('Status: ' + r.status);
      r.failures.forEach(function (f) { report.push('- ' + f); });
      report.push('Actual: ' + JSON.stringify(r.actual));
      report.push('');
    });
  } else {
    report.push('## Failures: none.');
    report.push('');
  }
  if (gaps.length) {
    report.push('## GAPS (' + gaps.length + ') — calculations the sheet does not support at all');
    report.push('');
    gaps.forEach(function (r) {
      report.push('### ' + r.id + ' — ' + r.name);
      r.failures.forEach(function (f) { report.push('- ' + f); });
      report.push('Actual state: ' + JSON.stringify(r.actual.state || r.actual));
      report.push('');
    });
  } else {
    report.push('## Gaps: none recorded.');
    report.push('');
  }
  report.push('## Per-case results');
  report.push('');
  report.push('| Case | Group | Status | Notes |');
  report.push('|---|---|---|---|');
  results.forEach(function (r) {
    report.push('| ' + r.id + ' | ' + r.group + ' | ' + r.status + ' | ' + r.failures.join('; ').replace(/\|/g, '/') + ' |');
  });
  report.push('');
  fs.writeFileSync(path.join(OUT_DIR, 'REPORT.md'), report.join('\n'));
  fs.writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify({
    target: target, source: code.source, runAt: new Date().toISOString(),
    summary: { total: total, passed: pass, failed: fail, gaps: gap, errors: err, suiteErrors: suiteErr },
    results: results,
  }, null, 2));
  console.log('\nReport written to tests/independent/REPORT.md and results.json');

  if (fail || err || suiteErr) {
    console.log('RESULT: FAILING — see failures above.');
    process.exitCode = 1;
  } else {
    console.log('RESULT: ALL PASSING (' + gap + ' known gaps recorded).');
  }
}

main().catch(function (e) {
  console.error('FATAL: ' + (e && e.stack || e));
  process.exit(2);
});
