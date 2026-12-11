/* Shared combat end-to-end test — two browsers, one encounter.
   Drives the LIVE sheet in the independent suite's VM harness through
   its own UI, with seeded dice. Browser A (DM) starts combat, advances
   a turn and adds a foe; browser B (fresh VM, clean localStorage) must
   see the same round, turn holder and foe. Then B ends combat and A
   must see it end. Also checks the party and the combat state never
   clobber each other (separate Blob keys).
   Modes:
   --target staging (default): both /api/combat and /api/party are an
     in-memory fake cloud shared between the two instances. Staging has
     no Blob store, so the fake stands in for Blob and the test proves
     the client sync logic end to end through the sheet's own code.
   --target production: /api/combat goes to the REAL production API,
     /api/party goes to the fake — the group's party.json is NEVER
     touched. Aborts if a real encounter is already running, and
     restores the pre-existing combat state afterwards.
   Run: node tests/shared-combat-test.js [--target staging|production]
   Exits non-zero on any failure. */
'use strict';
const harness = require('./independent/harness');

// Live targets come from the environment, never from a hardcoded URL:
// this repo is public and the sheet has no auth, so an environment URL
// in the tree is effectively publishing access to it. Set
// DND_STAGING_URL / DND_PROD_URL in the shell before running. A missing
// variable fails loudly on first access.
function envTarget(name) {
  var url = process.env[name];
  if (!url) throw new Error(name + ' is not set — live test targets come from the environment (DND_STAGING_URL / DND_PROD_URL), never from a hardcoded URL');
  return url;
}
const BASES = {
  get staging() { return envTarget('DND_STAGING_URL'); },
  get production() { return envTarget('DND_PROD_URL'); },
};
const args = process.argv.slice(2);
let target = 'staging';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--target' && args[i + 1]) target = args[i + 1];
  if (args[i].startsWith('--target=')) target = args[i].slice('--target='.length);
}
const BASE = BASES[target];
if (!BASE) throw new Error('unknown target: ' + target);

// Hoisted for the .finally cleanup, which runs outside the IIFE below:
// the fake cloud, the sheet instances and the pre-existing combat
// snapshot must be reachable there even if the test fails midway.
let fake = null;
let sheetA = null;
let sheetB = null;
let preExisting = null;

// The harness's fetch has no timeout: a stalled fetch (this VM's egress
// proxy stalls intermittently) would hang loadSheetCode forever instead
// of falling back to curl. Cap every fetch at 15s so a stall fails fast.
const _realFetch = global.fetch;
global.fetch = (url, opts) => _realFetch(url, Object.assign({}, opts || {}, { signal: AbortSignal.timeout(15000) }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, label, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 10000);
  for (;;) {
    let ok = false;
    try { ok = await pred(); } catch (e) { /* keep waiting */ }
    if (ok) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for: ' + label);
    await sleep(200);
  }
}

// --- Fake cloud: in-memory stand-in for Blob, shared between instances ---
function makeFakeCloud() {
  const store = new Map();
  function handle(url, opts) {
    const u = new URL(url, 'http://fake/');
    const key = u.pathname.replace(/^\//, '');
    const method = (opts && opts.method) || 'GET';
    if (method === 'GET') {
      const rec = store.get(key);
      const body = rec ? JSON.parse(rec) : (key === 'api/combat'
        ? { active: false, round: 1, current: 0, entries: [], fightMode: false, started: false, rev: 0, updatedAt: null, blobConfigured: true, diag: {} }
        : { characters: [], ruleset: '5e2014', updatedAt: null, blobConfigured: true, diag: {} });
      const result = resp(200, body);
      // The real network takes ~100-500ms, and the sheet can start
      // combat in that window — the late-init race (init fetch resolving
      // after local mutations) must be exercised, not masked by an
      // instant fake. Delay combat GETs 600ms so the init fetch is
      // still in flight when the test starts combat.
      if (key === 'api/combat') return new Promise((res) => setTimeout(() => res(result), 600));
      return result;
    }
    if (method === 'POST') {
      const body = JSON.parse(opts.body);
      const updatedAt = new Date().toISOString();
      const stored = key === 'api/combat'
        ? { active: !!body.active, round: body.round || 1, current: body.current || 0, entries: body.entries || [], fightMode: !!body.fightMode, started: !!body.started, rev: body.rev || 0, updatedAt }
        : { characters: body.characters || [], ruleset: body.ruleset || '5e2014', updatedAt };
      store.set(key, JSON.stringify(stored));
      return resp(200, { ok: true, rev: stored.rev, updatedAt });
    }
    return resp(405, { error: 'method_not_allowed' });
  }
  function resp(status, json) {
    return { ok: status >= 200 && status < 300, status, json: async () => json, text: async () => JSON.stringify(json) };
  }
  return {
    handle,
    get: (key) => { const v = store.get(key); return v ? JSON.parse(v) : null; },
  };
}

function installFetch(sheet, handle) {
  // The sheet calls fetch(...).then(...), so the fake must return a
  // promise of a response, like the real fetch does.
  sheet.ctx.__testFetch = (url, opts) => Promise.resolve(handle(url, opts));
  sheet.runInCtx('fetch = __testFetch;');
}
function openDMView(s) {
  s.runInCtx('state.activeId=null; renderRoster();');
  s.clickById('btnDmCombat');
}
function combatState(sheet) {
  return sheet.runInCtx('({active: combat.active, started: combat.started, round: combat.round, current: combat.current, fightMode: fightMode, rev: combat.rev, entries: combat.entries.map(function(e){return {id:e.id,name:e.name,initiative:e.initiative,manual:e.manual,hp:e.hp?{current:e.hp.current,max:e.hp.max}:null};})})');
}
function pendingNames(sheet) {
  return sheet.runInCtx('combatPending().map(function(c){return c.name;})');
}
function currentName(sheet) {
  const c = combatState(sheet);
  const e = c.entries[c.current];
  return e ? e.name : null;
}
function syncStatus(sheet) {
  const el = sheet.doc.getElementById('syncStatus');
  return el ? el.textContent.trim() : '';
}

const ALDRIC = { name: 'Aldric', level: 5, race: 'Human', className: 'Fighter', abilities: { str: 16, dex: 14, con: 14, int: 10, wis: 12, cha: 8 }, hp: { current: 38, max: 38, temp: 0 } };
const BRYN = { name: 'Bryn', level: 5, race: 'Elf', className: 'Rogue', abilities: { str: 10, dex: 16, con: 12, int: 14, wis: 10, cha: 10 }, hp: { current: 30, max: 30, temp: 0 } };

async function realCombatGet() {
  const r = await fetch(BASE + 'api/combat');
  return r.json();
}
async function realCombatPost(state) {
  const r = await fetch(BASE + 'api/combat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state),
  });
  return r.json();
}

(async () => {
  const code = await harness.loadSheetCode(target);
  if (!code.source.startsWith('live')) throw new Error('sheet code was not fetched live: ' + code.source);
  console.log('sheet code source:', code.source, '| target:', target);

  fake = makeFakeCloud();
  // Sheet instances, hoisted so the cleanup in .finally can stop their
  // pollers even if the test fails midway (a live 4s interval would
  // otherwise keep Node alive forever and the run would never exit).
  sheetA = null;
  sheetB = null;
  // Production: /api/combat is real, /api/party is fake (the group's
  // party.json is never touched). Abort rather than clobber a live
  // encounter, and remember the pre-existing state to restore.
  async function combatGet() {
    return target === 'production' ? realCombatGet() : (fake.get('api/combat') || { active: false, round: 1, current: 0, entries: [], fightMode: false, rev: 0, updatedAt: null });
  }
  function router(url, opts) {
    const u = new URL(url, 'http://fake/');
    if (target === 'production' && u.pathname.indexOf('api/combat') >= 0) {
      return fetch(new URL(url, BASE).toString(), opts);
    }
    return fake.handle(url, opts);
  }
  if (target === 'production') {
    preExisting = await realCombatGet();
    console.log('pre-existing production combat:', JSON.stringify(preExisting));
    if (preExisting.active) throw new Error('a real encounter is already running on production — aborting rather than clobbering it');
  }

  // --- Browser A (DM): start combat — nobody has rolled yet ---
  const a = harness.createSheet(code);
  sheetA = a;
  installFetch(a, router);
  a.runInCtx('window.DND_CLOUD.init()');
  await waitFor(() => /Shared party is empty/.test(syncStatus(a)), 'A shared-party status', 10000);
  console.log('A initial status:', syncStatus(a));

  a.loadFixture(ALDRIC);
  a.loadFixture(BRYN);
  openDMView(a);
  a.clickById('dmStart');
  let ca = combatState(a);
  if (!ca.active || ca.started || ca.entries.length !== 0) {
    throw new Error('A combat did not start in the waiting state: ' + JSON.stringify(ca));
  }
  if (pendingNames(a).join(',') !== 'Aldric,Bryn') throw new Error('A waiting list wrong: ' + JSON.stringify(pendingNames(a)));
  if (a.dmText().indexOf('Waiting on: Aldric, Bryn') < 0) throw new Error('A DM view does not show the waiting list');
  console.log('A started combat: waiting for initiative (Aldric, Bryn)');

  // --- Browser B (fresh, clean localStorage): sees the waiting prompt ---
  const b = harness.createSheet(code);
  sheetB = b;
  installFetch(b, router);
  b.runInCtx('window.DND_CLOUD.init()');
  // B loaded while A's debounced save was still in flight, so B's
  // init may have seen no combat yet — poll in the loop (the sheet's
  // own idle poller would get there within 15s on its own).
  await waitFor(async () => {
    await b.runInCtx('window.DND_COMBAT_SYNC.pollNow()');
    const cb = combatState(b);
    return cb.active && !cb.started && pendingNames(b).join(',') === 'Aldric,Bryn';
  }, 'B sees the waiting combat', 20000);
  console.log('B sees the waiting combat: active, not started, waiting on Aldric, Bryn');
  // B's party arrives through the shared-party poll (A's debounced
  // save may still be in flight when B loads) — wait for it before
  // opening Aldric's sheet.
  await waitFor(async () => {
    await b.runInCtx('window.DND_COMBAT_SYNC.pollNow()');
    return b.T.state.characters.length === 2;
  }, 'B party loads (Aldric, Bryn)', 15000);
  console.log('B party loaded:', b.T.state.characters.map((c) => c.name).join(', '));
  // B is Aldric's browser: open Aldric's sheet — the prompt is there —
  // and roll his own initiative.
  b.clickData('data-open', b.T.state.characters[0].id);
  // The prompt banner (button #initRollNow) is the per-character
  // prompt — the Combat tab tracker also carries the same wording
  // while anyone is still waiting, so check the banner, not the text.
  if (!b.runInCtx("!!document.querySelector('#initRollNow')")) {
    throw new Error('B sheet does not show the initiative prompt');
  }
  b.seedDice([{ sides: 20, face: 15 }]); // Aldric 15+2=17
  b.clickById('initRollNow');
  let cbB = combatState(b);
  if (cbB.entries.length !== 1 || cbB.entries[0].name !== 'Aldric' || cbB.entries[0].initiative !== 17) {
    throw new Error('B Aldric roll did not land: ' + JSON.stringify(cbB));
  }
  if (b.runInCtx("!!document.querySelector('#initRollNow')")) throw new Error('B prompt did not clear after Aldric rolled');
  console.log('B (Aldric) rolled his own initiative: 17; prompt cleared on his sheet');

  // A picks Aldric's roll up once B's debounced save has landed.
  await waitFor(async () => {
    const sv = await combatGet();
    return sv.entries && sv.entries.length === 1 && sv.entries[0].name === 'Aldric' && sv.entries[0].initiative === 17;
  }, 'server combat shows Aldric 17', 20000);
  await a.runInCtx('window.DND_COMBAT_SYNC.pollNow()');
  ca = combatState(a);
  if (ca.entries.length !== 1 || ca.entries[0].name !== 'Aldric' || ca.entries[0].initiative !== 17) {
    throw new Error('A did not see Aldric roll: ' + JSON.stringify(ca));
  }
  if (pendingNames(a).join(',') !== 'Bryn') throw new Error('A waiting list wrong after Aldric rolled: ' + JSON.stringify(pendingNames(a)));
  console.log('A sees Aldric 17 via the poll; still waiting on Bryn');
  a.clickData('data-partyhp', a.T.state.characters[1].id);
  a.seedDice([{ sides: 20, face: 8 }]); // Bryn 8+3=11
  a.clickById('initRollNow');
  ca = combatState(a);
  if (!ca.started || ca.current !== 0 || ca.entries.length !== 2) {
    throw new Error('order did not form once everyone rolled: ' + JSON.stringify(ca));
  }
  if (ca.entries[0].name !== 'Aldric' || ca.entries[0].initiative !== 17) throw new Error('Aldric initiative wrong: ' + JSON.stringify(ca.entries[0]));
  if (ca.entries[1].name !== 'Bryn' || ca.entries[1].initiative !== 11) throw new Error('Bryn initiative wrong: ' + JSON.stringify(ca.entries[1]));
  console.log('A (Bryn) rolled 11: order formed, Aldric 17, Bryn 11, turn = Aldric');

  // The debounced cloud save must land: the server copy shows the order.
  await waitFor(async () => {
    const s = await combatGet();
    return s.active && s.started && s.entries && s.entries.length === 2;
  }, 'server combat shows the formed order', 20000);

  openDMView(a);
  a.clickById('dmNext');
  ca = combatState(a);
  if (ca.current !== 1 || currentName(a) !== 'Bryn') throw new Error('A Next turn did not move to Bryn: ' + JSON.stringify(ca));
  console.log('A advanced the turn: now Bryn');

  a.setInputValue('dmFoeName', 'Goblin');
  a.setInputValue('dmFoeInit', '12');
  a.setInputValue('dmFoeHp', '7');
  a.setInputValue('dmFoeAc', '15');
  a.clickById('dmFoeAdd');
  ca = combatState(a);
  if (ca.entries.length !== 3) throw new Error('foe was not added: ' + JSON.stringify(ca));
  const goblinA = ca.entries.find((e) => e.name === 'Goblin');
  if (!goblinA || !goblinA.manual || !goblinA.hp || goblinA.hp.current !== 7 || goblinA.hp.max !== 7) {
    throw new Error('Goblin entry wrong: ' + JSON.stringify(goblinA));
  }
  console.log('A added foe Goblin (init 12, HP 7/7); turn holder is now:', currentName(a));

  // The debounced cloud save must land: the server copy shows the foe.
  await waitFor(async () => {
    const s = await combatGet();
    return s.entries && s.entries.length === 3 && s.entries.some((e) => e.name === 'Goblin');
  }, 'server combat shows the foe', 20000);
  const serverAfterStart = await combatGet();
  console.log('server combat after A:', JSON.stringify(serverAfterStart.entries.map((e) => e.name + ' ' + e.initiative)) + ' round ' + serverAfterStart.round + ' current ' + serverAfterStart.current);

  // Party and combat must not clobber each other (separate keys).
  // The party save is debounced 800ms, and the combat save can land
  // first now (the late-init adopt+push path), so wait for it.
  await waitFor(() => {
    const p = fake.get('api/party');
    return p && p.characters.length === 2;
  }, 'fake party holds both characters', 5000);
  const partyNow = fake.get('api/party');
  if (partyNow.characters.map((c) => c.name).join(',') !== 'Aldric,Bryn') throw new Error('party names wrong: ' + JSON.stringify(partyNow.characters));
  console.log('party intact after combat saves:', partyNow.characters.map((c) => c.name).join(', '));

  // --- Browser B must see the same combat (foe included) ---
  await waitFor(() => {
    const cb = combatState(b);
    return cb.active && cb.entries.length === 3 && currentName(b) === currentName(a);
  }, 'B sees the same combat as A', 10000);
  const cb = combatState(b);
  console.log('B combat after load:', JSON.stringify(cb));
  if (cb.round !== 1) throw new Error('B round wrong: ' + cb.round);
  if (!cb.entries.some((e) => e.name === 'Goblin' && e.hp && e.hp.current === 7)) throw new Error('B does not see the Goblin at 7 HP');
  const bStatus = b.runInCtx('window.DND_COMBAT_SYNC.statusText()');
  if (bStatus.indexOf('Shared combat') !== 0) throw new Error('B combat status is not "Shared combat": ' + bStatus);
  console.log('B status:', bStatus);
  // B renders the shared tracker: open the DM view and check the text.
  openDMView(b);
  if (b.dmText().indexOf('Goblin') < 0) throw new Error('B DM view does not show the Goblin');
  if (b.dmText().indexOf('Bryn') < 0) throw new Error('B DM view does not show Bryn');
  // B's party (from the fake party cloud) and HP strip are there too.
  b.clickData('data-open', b.T.state.characters[0].id);
  if (b.sheetText().indexOf('Party HP') < 0) throw new Error('B sheet does not show the Party HP strip');
  if (b.sheetText().indexOf('Aldric') < 0 || b.sheetText().indexOf('Bryn') < 0) throw new Error('B sheet HP strip is missing a party member');
  console.log('B renders the shared tracker and the Party HP strip');

  // --- A advances again; B must pick it up through the 4s poll, unaided ---
  openDMView(a);
  a.clickById('dmNext'); // current 2 -> Bryn (order Aldric 17, Goblin 12, Bryn 11)
  await waitFor(async () => {
    const s = await combatGet();
    return s.current === 2;
  }, 'server combat shows the second advance', 20000);
  console.log('A advanced again: turn = Bryn (server confirms)');
  await waitFor(() => currentName(b) === 'Bryn' && combatState(b).current === 2, 'B picks up the advance via polling', 15000);
  console.log('B picked up the advance via the poll: turn = Bryn');

  // --- B ends combat; A must see it end ---
  openDMView(b);
  b.clickById('dmEnd');
  await waitFor(async () => {
    const s = await combatGet();
    return s.active === false;
  }, 'server combat ends', 20000);
  console.log('B ended combat; server confirms inactive');
  await a.runInCtx('window.DND_COMBAT_SYNC.pollNow()');
  ca = combatState(a);
  if (ca.active) throw new Error('A still thinks combat is active after B ended it: ' + JSON.stringify(ca));
  if (a.runInCtx('fightMode')) throw new Error('A is still in fight mode after B ended combat');
  console.log('A sees combat ended (pollNow): active false, fight mode off');

  console.log('shared-combat-test: TWO-BROWSER SHARED COMBAT PROVEN (' + target + ')');
  // Stop both pollers so the process can exit (the 4s interval would
  // otherwise keep Node alive forever after the test finishes).
  a.runInCtx('window.DND_COMBAT_SYNC.stopPoller()');
  b.runInCtx('window.DND_COMBAT_SYNC.stopPoller()');
})()
  .catch((e) => { console.error('shared-combat-test FAILED:', e.message); process.exit(1); })
  .finally(async () => {
    // Cleanup: restore the pre-existing combat state (production) or
    // clear it (staging fake). The party is fake-only in both modes,
    // so clearing it never touches the group's real party.
    try {
      if (sheetA) sheetA.runInCtx('window.DND_COMBAT_SYNC.stopPoller()');
      if (sheetB) sheetB.runInCtx('window.DND_COMBAT_SYNC.stopPoller()');
    } catch (e) { /* instances may not exist yet */ }
    try {
      if (target === 'production') {
        // Restore the pre-existing combat state with a rev above
        // anything the test wrote, so a browser still holding the
        // test's rev cannot push its stale copy back up on its next poll.
        const cur = await realCombatGet();
        const restore = preExisting
          ? { active: !!preExisting.active, round: preExisting.round || 1, current: preExisting.current || 0, entries: preExisting.entries || [], fightMode: !!preExisting.fightMode, started: !!preExisting.started, rev: Math.max(preExisting.rev || 0, cur.rev || 0) + 1 }
          : { active: false, round: 1, current: 0, entries: [], fightMode: false, started: false, rev: (cur.rev || 0) + 1 };
        await realCombatPost(restore);
        const final = await realCombatGet();
        console.log('cleanup: production combat restored to active=' + final.active + ', entries=' + (final.entries || []).length);
      } else {
        fake.handle('/api/combat', { method: 'POST', body: JSON.stringify({ active: false, round: 1, current: 0, entries: [], fightMode: false, started: false, rev: 0 }) });
        const final = fake.get('api/combat');
        console.log('cleanup: staging fake combat cleared, active=' + final.active);
      }
      fake.handle('/api/party', { method: 'POST', body: JSON.stringify({ characters: [], ruleset: '5e2014' }) });
    } catch (e) {
      console.error('cleanup failed:', e.message);
      process.exitCode = 1;
    }
  });
