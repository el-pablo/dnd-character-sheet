/* Stale-browser combat test — a browser that opens the page with a
   HIGHER-rev combat in localStorage from a previous session must never
   wipe a live encounter off the shared cloud.
   Regression test for the 27 Nov 2026 bug: fight mode randomly
   disabling itself while Paul was showing the sheet to someone.
   Root cause: combat.rev is a per-browser counter persisted in
   localStorage, and the sync treated a higher rev as "newer" across
   browsers. A second browser whose localStorage held an old, ENDED
   combat (inactive, fightMode false) with a rev higher than the live
   encounter's would, on init (server rev < local rev -> push) or on a
   poll (same branch in reconcileCombat), POST its stale inactive state
   over the live combat. Every other browser then polled, saw the
   higher rev, applied it, and fight mode switched off "randomly".
   This test proves the fix three ways, against a fake cloud only —
   it never touches production (a real encounter may be running there):
   1. Init variant: browser B loads with stale localStorage (inactive,
      rev 99) while a live combat (active, fightMode true, rev 45) is
      on the server. The server must stay live, B must adopt it, and
      browser A (in the live fight) must still be in fight mode after
      polling.
   2. Poll variant: browser C loads the same stale state while offline
      (stub fetch, init never reconciles), then comes online and polls.
      Same assertions: the server must stay live.
   3. Legit offline push: browser D starts a combat while offline and
      then comes online against an EMPTY server. Its combat MUST still
      push — the fix must not break genuine offline-then-online pushes.
   Run: node tests/stale-combat-test.js [--target staging|custom]
   (custom needs SHEET_URL, e.g. a local static server, to test
   un-deployed source). Exits non-zero on any failure. */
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
if (target === 'production') throw new Error('refusing to run against production: a real encounter may be running there');
const BASE = BASES[target] || (target === 'custom' ? process.env.SHEET_URL : null);
if (!BASE) throw new Error('unknown target: ' + target);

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
  sheet.ctx.__testFetch = (url, opts) => Promise.resolve(handle(url, opts));
  sheet.runInCtx('fetch = __testFetch;');
}
function openDMView(s) {
  s.runInCtx('state.activeId=null; renderRoster();');
  s.clickById('btnDmCombat');
}
function combatState(sheet) {
  return sheet.runInCtx('({active: combat.active, started: combat.started, round: combat.round, current: combat.current, fightMode: fightMode, rev: combat.rev, entries: combat.entries.map(function(e){return {id:e.id,name:e.name,initiative:e.initiative,manual:e.manual};})})');
}

const ALDRIC = { name: 'Aldric', level: 5, race: 'Human', className: 'Fighter', abilities: { str: 16, dex: 14, con: 14, int: 10, wis: 12, cha: 8 }, hp: { current: 38, max: 38, temp: 0 } };
const BRYN = { name: 'Bryn', level: 5, race: 'Elf', className: 'Rogue', abilities: { str: 10, dex: 16, con: 12, int: 14, wis: 10, cha: 10 }, hp: { current: 30, max: 30, temp: 0 } };

// The live encounter on the server: Pam has rolled 20, the rest of the
// party is still waiting for initiative. Mirrors the real production
// shape (active, fightMode true, rev 45).
const LIVE_COMBAT = {
  active: true, started: false, round: 1, current: 0,
  entries: [{ id: 'e-pam', charId: 'c-pam', name: 'Pam Phlet', initiative: 20, roll: 18, dexMod: 2, initBonus: 2, manual: false }],
  fightMode: true, rev: 45,
};
// A browser that ENDED a combat in an earlier session: its localStorage
// holds an inactive combat with a rev HIGHER than the live one.
function staleSeed() {
  return {
    'dnd-combat-tracker-v1': JSON.stringify({ active: false, started: false, round: 1, current: 0, entries: [], rev: 99 }),
    'dnd-fight-mode-v1': '0',
  };
}
function assertLive(server, label) {
  if (!server || server.active !== true || server.fightMode !== true || server.rev !== 45) {
    throw new Error(label + ': server combat is no longer the live encounter: ' + JSON.stringify(server));
  }
  if (!server.entries || server.entries.length !== 1 || server.entries[0].name !== 'Pam Phlet' || server.entries[0].initiative !== 20) {
    throw new Error(label + ': server combat entries wrong: ' + JSON.stringify(server && server.entries));
  }
}

let fake = null;
let sheets = [];
function track(s) { sheets.push(s); return s; }

(async () => {
  const code = await harness.loadSheetCode(target);
  if (!code.source.startsWith('live')) throw new Error('sheet code was not fetched: ' + code.source);
  console.log('sheet code source:', code.source, '| target:', target);

  fake = makeFakeCloud();
  fake.handle('/api/combat', { method: 'POST', body: JSON.stringify(LIVE_COMBAT) });
  const router = (url, opts) => fake.handle(url, opts);
  console.log('fake cloud seeded with live combat: active, fightMode true, rev 45, Pam 20');

  // --- Browser A (in the live fight): adopts the shared combat ---
  const a = track(harness.createSheet(code));
  installFetch(a, router);
  a.runInCtx('window.DND_CLOUD.init()');
  await waitFor(() => { const s = combatState(a); return s.active && s.fightMode && s.rev === 45; }, 'A adopts the live combat', 10000);
  console.log('A adopted the live combat: active, fightMode true, rev 45');

  // --- 1. Init variant: B loads with stale localStorage ---
  const b = track(harness.createSheet(code, { seed: staleSeed() }));
  installFetch(b, router);
  b.runInCtx('window.DND_CLOUD.init()');
  await sleep(2000); // init fetch (600ms delay) + any push it triggers
  await b.runInCtx('window.DND_COMBAT_SYNC.pollNow()');
  await sleep(500);
  assertLive(fake.get('api/combat'), 'after B init');
  console.log('1. init variant: server still live after B loaded with stale rev-99 local state');
  const cb = combatState(b);
  if (!cb.active || !cb.fightMode || cb.rev !== 45 || cb.entries.length !== 1 || cb.entries[0].name !== 'Pam Phlet') {
    throw new Error('B did not adopt the live combat: ' + JSON.stringify(cb));
  }
  console.log('   B adopted the live combat instead of pushing its stale copy');
  await a.runInCtx('window.DND_COMBAT_SYNC.pollNow()');
  const ca = combatState(a);
  if (!ca.active || !a.runInCtx('fightMode')) throw new Error('A lost fight mode after B loaded: ' + JSON.stringify(ca));
  console.log('   A still in fight mode after polling');

  // --- 2. Poll variant: C loads the same stale state while offline, then polls ---
  const c = track(harness.createSheet(code, { seed: staleSeed() }));
  // C's load-time init ran against the stub fetch (offline): it never
  // reconciled. Let that init settle first — pollNow deliberately
  // refuses to run before init has finished (the late-init guard) —
  // then C comes online and polls.
  await sleep(500);
  installFetch(c, router);
  await c.runInCtx('window.DND_COMBAT_SYNC.pollNow()');
  await sleep(1000); // the 600ms combat GET + any push it triggers
  assertLive(fake.get('api/combat'), 'after C poll');
  console.log('2. poll variant: server still live after C polled with stale rev-99 local state');
  const cc = combatState(c);
  if (!cc.active || !cc.fightMode || cc.rev !== 45) throw new Error('C did not adopt the live combat: ' + JSON.stringify(cc));
  console.log('   C adopted the live combat instead of pushing its stale copy');

  // --- 3. Legit offline push: D starts a combat offline, then comes online ---
  const fake2 = makeFakeCloud(); // empty server: no combat yet
  const d = track(harness.createSheet(code));
  d.runInCtx('window.DND_CLOUD.init()'); // stub fetch: offline
  d.loadFixture(ALDRIC);
  d.loadFixture(BRYN);
  openDMView(d);
  d.clickById('dmStart');
  const cd0 = combatState(d);
  if (!cd0.active || cd0.started || !d.runInCtx('fightMode')) throw new Error('D combat did not start offline: ' + JSON.stringify(cd0));
  console.log('3. D started combat offline: active, waiting for initiative, fightMode true');
  await sleep(1200); // the debounced save attempt fires against the stub and fails
  installFetch(d, (url, opts) => fake2.handle(url, opts));
  d.runInCtx('window.DND_CLOUD.init()'); // coming online re-runs init
  await waitFor(() => { const s = fake2.get('api/combat'); return !!s && s.active === true && s.fightMode === true; }, 'D pushes its offline combat once online', 10000);
  const dServer = fake2.get('api/combat');
  if (dServer.rev < 1) throw new Error('D server combat has no rev: ' + JSON.stringify(dServer));
  console.log('   D pushed its genuine offline combat once online (rev ' + dServer.rev + ') — offline push still works');

  console.log('stale-combat-test: STALE BROWSER CANNOT WIPE A LIVE ENCOUNTER (' + target + ')');
  sheets.forEach((s) => { try { s.runInCtx('window.DND_COMBAT_SYNC.stopPoller()'); } catch (e) {} });
})()
  .catch((e) => { console.error('stale-combat-test FAILED:', e.message); process.exit(1); })
  .finally(() => {
    sheets.forEach((s) => { try { s.runInCtx('window.DND_COMBAT_SYNC.stopPoller()'); } catch (e) {} });
  });
