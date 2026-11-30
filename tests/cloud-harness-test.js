/* Cloud end-to-end proof through the sheet's own client code.
   Loads the LIVE production sheet in the independent suite's VM harness,
   but with a REAL fetch to the production /api/party (the harness normally
   stubs fetch to blob_not_configured). Steps:
   1. Fresh sheet instance A: init() -> "Shared party is empty", create a
      character via the sheet's own addCharacter(), wait for the debounced
      cloud save, verify the character is on the server via the API.
   2. Fresh sheet instance B (empty localStorage, new VM): init() must
      load the character from the cloud — "Shared party loaded • 1
      character" and the name in the roster. The only way it can appear
      is a working cloud read through cloud.js.
   3. Cleanup: POST an empty party, verify GET [].
   Run: node tests/cloud-harness-test.js
   Exits non-zero on any failure. */
'use strict';
const harness = require('./independent/harness');

const BASE = 'https://dnd-character-sheet-paulgthomas01-6586.vercel.app/';
const API = BASE + 'api/party';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiGet() {
  const r = await fetch(API);
  return { status: r.status, json: await r.json() };
}
async function apiPost(chars) {
  const r = await fetch(API, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ characters: chars, ruleset: '5e2014' })
  });
  return { status: r.status, json: await r.json() };
}

// Bridge Node's real fetch (proxy-aware) into the VM, resolving the
// sheet's relative '/api/party' URLs against the production base.
function installRealFetch(sheet) {
  sheet.ctx.__nodeFetch = (url, opts) => fetch(new URL(url, BASE).toString(), opts);
  sheet.runInCtx('fetch = __nodeFetch;');
}
function syncStatus(sheet) {
  const el = sheet.doc.getElementById('syncStatus');
  return el ? el.textContent.trim() : '';
}
async function waitFor(sheet, pred, label, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 15000);
  for (;;) {
    if (pred()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for: ' + label + ' (status now: ' + syncStatus(sheet) + ')');
    await sleep(200);
  }
}

(async () => {
  const code = await harness.loadSheetCode('production');
  if (!code.source.startsWith('live')) throw new Error('sheet code was not fetched live: ' + code.source);
  console.log('sheet code source:', code.source);

  // --- Instance A: create a character, it must reach the cloud ---
  const a = harness.createSheet(code);
  installRealFetch(a);
  a.runInCtx('window.DND_CLOUD.init()');
  await waitFor(a, () => /Shared party is empty/.test(syncStatus(a)), 'A empty-cloud status');
  console.log('A initial status:', syncStatus(a));

  a.T.addCharacter();
  const nameA = a.T.activeChar().name;
  console.log('A created character:', nameA);
  await waitFor(a, () => /Saved to cloud/.test(syncStatus(a)), 'A cloud save');
  console.log('A status after create:', syncStatus(a));
  const onServer = await apiGet();
  if (onServer.json.characters.length !== 1 || onServer.json.characters[0].name !== nameA) {
    throw new Error('API does not hold the character A created: ' + JSON.stringify(onServer.json));
  }
  console.log('API holds the character A created:', onServer.json.characters[0].name);

  // --- Instance B: fresh browser, must load the character from the cloud ---
  const b = harness.createSheet(code);
  installRealFetch(b);
  b.runInCtx('window.DND_CLOUD.init()');
  await waitFor(b, () => /Shared party loaded/.test(syncStatus(b)), 'B cloud load');
  console.log('B status after load:', syncStatus(b));
  if (!b.rosterText().includes(nameA)) throw new Error('B roster does not show the cloud character');
  const namesB = b.T.state.characters.map((c) => c.name);
  console.log('B characters after cloud load:', namesB);
  if (!namesB.includes(nameA)) throw new Error('B state lacks the cloud character');

  console.log('cloud-harness-test: CLOUD READ/WRITE PROVEN through the sheet\'s own code');
})()
  .catch((e) => { console.error('cloud-harness-test FAILED:', e.message); process.exit(1); })
  .finally(async () => {
    const cleaned = await apiPost([]);
    const final = await apiGet();
    console.log('cleanup: POST empty ->', cleaned.status, JSON.stringify(cleaned.json), '| final GET characters:', JSON.stringify(final.json.characters));
    if (final.json.characters.length !== 0) { console.error('cleanup left characters behind'); process.exitCode = 1; }
  });
