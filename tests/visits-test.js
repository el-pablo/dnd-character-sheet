/* Anonymous unique-visitor logging test.
   Proves the visits feature end to end against a fake cloud only —
   it never touches production (and refuses --target production):
   1. A fresh browser gets a random anonymous id (no personal data),
      and the count goes to 1.
   2. The same browser reloaded keeps the same id; the count stays 1.
   3. A second, fresh browser gets a different id; the count goes to 2.
   4. A repeat visit from the same browser on the same day sends no
      second POST (once-a-day rate limit) and the count stays 2.
   5. A visit on a new day re-reports the same id but the count still
      stays 2 (upsert, not a new visitor).
   6. The count shows in the More menu ("2 people have opened this
      sheet").
   7. A failed visits POST (offline / no Blob store) never breaks the
      sheet: it loads, renders the roster, and shows no count.
   Run: node tests/visits-test.js [--target staging|custom]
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
if (target === 'production') throw new Error('refusing to run against production: visits are real data there');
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

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
const VISITOR_KEY = 'dnd-visitor-id-v1';
const SENT_KEY = 'dnd-visitor-sent-v1';

// --- Fake cloud: in-memory stand-in for Blob, shared between instances ---
function makeFakeCloud() {
  const store = new Map(); // api/party, api/combat raw JSON
  const visitors = new Map(); // id -> {id, firstSeen, lastSeen}
  let postCount = 0;
  function resp(status, json) {
    return { ok: status >= 200 && status < 300, status, json: async () => json, text: async () => JSON.stringify(json) };
  }
  function handle(url, opts) {
    const u = new URL(url, 'http://fake/');
    const key = u.pathname.replace(/^\//, '');
    const method = (opts && opts.method) || 'GET';
    if (key === 'api/visits') {
      if (method === 'GET') {
        const list = Array.from(visitors.values()).map(function (v) {
          return { id: v.id.slice(0, 8), firstSeen: v.firstSeen, lastSeen: v.lastSeen };
        });
        return resp(200, { count: list.length, visitors: list, updatedAt: new Date().toISOString(), blobConfigured: true, diag: {} });
      }
      if (method === 'POST') {
        const body = JSON.parse(opts.body);
        if (!body || typeof body.visitorId !== 'string' || !ID_RE.test(body.visitorId)) {
          return resp(400, { error: 'expected { visitorId }' });
        }
        postCount++;
        const now = new Date().toISOString();
        if (body.remove === true) {
          visitors.delete(body.visitorId);
        } else if (!visitors.has(body.visitorId)) {
          visitors.set(body.visitorId, { id: body.visitorId, firstSeen: now, lastSeen: now });
        } else {
          visitors.get(body.visitorId).lastSeen = now;
        }
        return resp(200, { ok: true, count: visitors.size, updatedAt: now });
      }
      return resp(405, { error: 'method_not_allowed' });
    }
    if (method === 'GET') {
      const rec = store.get(key);
      const body = rec ? JSON.parse(rec) : (key === 'api/combat'
        ? { active: false, round: 1, current: 0, entries: [], fightMode: false, started: false, rev: 0, updatedAt: null, blobConfigured: true, diag: {} }
        : { characters: [], ruleset: '5e2014', updatedAt: null, blobConfigured: true, diag: {} });
      return resp(200, body);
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
  return {
    handle,
    visits: () => ({ count: visitors.size, ids: Array.from(visitors.keys()) }),
    postCount: () => postCount,
  };
}

function installFetch(sheet, handle) {
  sheet.ctx.__testFetch = (url, opts) => Promise.resolve(handle(url, opts));
  sheet.runInCtx('fetch = __testFetch;');
}
function visitorIdOf(sheet) { return sheet.runInCtx('window.DND_VISITS.id()'); }
function visitorCountText(sheet) {
  return sheet.runInCtx("document.getElementById('visitorCount') ? document.getElementById('visitorCount').textContent : ''");
}
function yesterdayStr() {
  var d = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

let fake = null;
let sheets = [];
function track(s) { sheets.push(s); return s; }

(async () => {
  const code = await harness.loadSheetCode(target);
  if (!code.source.startsWith('live')) throw new Error('sheet code was not fetched: ' + code.source);
  console.log('sheet code source:', code.source, '| target:', target);

  fake = makeFakeCloud();
  const router = (url, opts) => fake.handle(url, opts);

  // --- 1. Fresh browser A: gets an id, count goes to 1 ---
  const a = track(harness.createSheet(code));
  installFetch(a, router);
  a.runInCtx('window.DND_CLOUD.init()');
  await waitFor(() => fake.visits().count === 1, 'A recorded as first visitor', 10000);
  const idA = visitorIdOf(a);
  if (!ID_RE.test(idA)) throw new Error('A got no valid visitor id: ' + JSON.stringify(idA));
  if (fake.postCount() !== 1) throw new Error('expected exactly 1 visits POST, got ' + fake.postCount());
  console.log('1. fresh browser A got id ' + idA.slice(0, 8) + '…, count 1');

  // --- 2. Same browser reloaded: same id, count stays 1 ---
  const a2 = track(harness.createSheet(code, { seed: { [VISITOR_KEY]: idA } }));
  installFetch(a2, router);
  a2.runInCtx('window.DND_CLOUD.init()');
  await sleep(800);
  if (visitorIdOf(a2) !== idA) throw new Error('reloaded browser changed its visitor id: ' + visitorIdOf(a2));
  if (fake.visits().count !== 1) throw new Error('reload incremented the count: ' + fake.visits().count);
  console.log('2. reloaded browser kept id ' + idA.slice(0, 8) + '…, count still 1');

  // --- 3. Second fresh browser B: different id, count goes to 2 ---
  const b = track(harness.createSheet(code));
  installFetch(b, router);
  b.runInCtx('window.DND_CLOUD.init()');
  await waitFor(() => fake.visits().count === 2, 'B recorded as second visitor', 10000);
  const idB = visitorIdOf(b);
  if (!ID_RE.test(idB) || idB === idA) throw new Error('B did not get its own id: ' + JSON.stringify(idB));
  console.log('3. fresh browser B got id ' + idB.slice(0, 8) + '…, count 2');

  // --- 4. Repeat visit same day: no second POST, count stays 2 ---
  const postsBefore = fake.postCount();
  await a.runInCtx('window.DND_VISITS.record()');
  await sleep(800);
  if (fake.postCount() !== postsBefore) throw new Error('same-day repeat visit posted again: ' + fake.postCount() + ' vs ' + postsBefore);
  if (fake.visits().count !== 2) throw new Error('repeat visit changed the count: ' + fake.visits().count);
  console.log('4. same-day repeat visit from A sent no second POST, count still 2');

  // --- 5. New day: same id re-reports, count stays 2 (upsert) ---
  const a3 = track(harness.createSheet(code, { seed: { [VISITOR_KEY]: idA, [SENT_KEY]: yesterdayStr() } }));
  installFetch(a3, router);
  a3.runInCtx('window.DND_CLOUD.init()');
  await waitFor(() => fake.postCount() === postsBefore + 1, 'new-day visit re-reported', 10000);
  if (fake.visits().count !== 2) throw new Error('new-day re-report incremented the count: ' + fake.visits().count);
  console.log('5. new-day visit re-reported the same id, count still 2');

  // --- 6. Count shows in the More menu ---
  await b.runInCtx('window.DND_VISITS.refresh(true)');
  await waitFor(() => visitorCountText(b) === '2 people have opened this sheet', 'count text on B', 10000);
  console.log('6. More menu shows "2 people have opened this sheet"');

  // --- 7. Failed visits POST never breaks the sheet ---
  const e = track(harness.createSheet(code)); // stub fetch only: offline / no store
  e.runInCtx('window.DND_CLOUD.init()');
  await sleep(800);
  e.runInCtx('renderRoster()');
  const rosterText = e.runInCtx("document.getElementById('viewRoster') ? document.getElementById('viewRoster').textContent : ''");
  if (!/No heroes yet/.test(rosterText)) throw new Error('sheet did not render the roster with a failing visits endpoint: ' + JSON.stringify(rosterText.slice(0, 120)));
  if (visitorCountText(e) !== '') throw new Error('count shown despite failed visits fetch: ' + JSON.stringify(visitorCountText(e)));
  console.log('7. offline browser still loads and renders the roster, no count shown');

  // --- 8. Remove path (test cleanup contract) ---
  fake.handle('/api/visits', { method: 'POST', body: JSON.stringify({ visitorId: idB, remove: true }) });
  if (fake.visits().count !== 1) throw new Error('remove did not drop B: ' + fake.visits().count);
  console.log('8. remove path drops a visitor (count back to 1)');

  console.log('visits-test: ANONYMOUS UNIQUE VISITORS WORK (' + target + ')');
  sheets.forEach((s) => { try { s.runInCtx('window.DND_COMBAT_SYNC.stopPoller()'); } catch (e2) {} });
  process.exit(0);
})()
  .catch((e) => { console.error('visits-test FAILED:', e.message); process.exit(1); })
  .finally(() => {
    sheets.forEach((s) => { try { s.runInCtx('window.DND_COMBAT_SYNC.stopPoller()'); } catch (e2) {} });
  });
