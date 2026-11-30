/* Local two-browser proof of the 28 Nov 2026 map fixes, in REAL
   Chromium browsers against the local proof server (same bytes as
   staging, in-memory /api/map). This is the part the harness cannot
   prove: real pointer events, real rendering, real Image probing,
   and a poll re-render landing mid-drag.
   What it proves, in order:
    #12  a broken image URL gets a clear error, never a success toast;
         a good URL renders the image (natural size 1200x900)
    MAJOR tokens render ON their square with a (40,40) grid offset
    #1   a drag survives a poll re-render landing mid-drag (B mutates
         shared state + A polls mid-drag) and still snaps and saves
    #13  B VISIBLY sees A's token move on screen (element position
         changes after B's poll)
    #11  B (the second browser) CAN drag its own token (the live
         failure: four attempts, token never moved)
    own   B cannot drag A's token (refused with a toast)
    #2/#3 B switching characters releases the old claim
    #4   DM per-token delete removes one token; refresh brings it back
    #6   pan clamp (zoom 2, pan -5000 -> -1200,-900)
   Run: node tests/two-browser-proof.js  (server must be running:
   node tests/two-browser-proof-server.js, from ~/workspace/dnd-vercel)
   Exits non-zero on any failure. Nothing here touches staging. */
'use strict';
const { chromium } = require('/home/hatch/workspace/dnd-vercel/node_modules/playwright');

const BASE = 'http://127.0.0.1:8473';
/* Pasted image URLs must be https:// (the sheet requires it), so the
   proof pastes links to the server's self-signed https twin. */
const IMG_BASE = 'https://127.0.0.1:8474';
const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond, extra: extra || '' });
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ' — ' + (extra || '')));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function toastText(page) {
  try {
    const t = await page.locator('#toast').textContent({ timeout: 2000 });
    return (t || '').replace(/\s+/g, ' ').trim();
  } catch (e) { return ''; }
}
async function serverMap() {
  const res = await fetch(BASE + '/__mapjson');
  return res.json();
}
async function waitFor(fn, timeout, label) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { if (await fn()) return true; } catch (e) { /* retry */ }
    await sleep(200);
  }
  throw new Error('timed out waiting for: ' + label);
}

(async function main() {
  const browser = await chromium.launch();
  try {
    await fetch(BASE + '/__reset');

    // ---- Browser A: create the party through the sheet's own factory.
    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
    const pageA = await ctxA.newPage();
    await pageA.goto(BASE + '/', { waitUntil: 'load' });
    await pageA.waitForSelector('#btnMaps', { timeout: 10000 });
    const party = await pageA.evaluate(() => {
      let a = newCharacter('Proof A');
      a.level = 1; a.className = 'Fighter'; a.race = 'Human';
      a.hp = { current: 10, max: 10, temp: 0 }; a.ac = 10;
      let b = newCharacter('Proof B');
      b.level = 1; b.className = 'Fighter'; b.race = 'Human';
      b.hp = { current: 10, max: 10, temp: 0 }; b.ac = 10;
      a = ensureShape(a); b = ensureShape(b);
      state.characters = [a, b];
      state.activeId = a.id;
      save(); renderRoster();
      return { aId: a.id, bId: b.id, partyJson: localStorage.getItem('dnd-standalone-party-v1') };
    });
    check('A created Proof A + Proof B', !!party.aId && !!party.bId && !!party.partyJson, JSON.stringify(party).slice(0, 200));

    // ---- A opens the map, turns DM on.
    await pageA.click('#btnMaps');
    await pageA.waitForSelector('#mapDmToggle', { timeout: 5000 });
    await pageA.click('#mapDmToggle');
    await pageA.waitForSelector('#mapImageUrlInput', { timeout: 5000 });

    // ---- #12a: a broken image URL must error, never claim success.
    await pageA.fill('#mapImageUrlInput', IMG_BASE + '/does-not-exist.png');
    await pageA.click('#mapImageUrlBtn');
    await sleep(1200);
    let toast = await toastText(pageA);
    check('#12 broken image URL: clear error, no success toast',
      toast.indexOf("couldn't be loaded") !== -1 && toast.indexOf('Map image set') === -1, 'toast: ' + toast);
    let imgSet = await pageA.evaluate(() => !!(map.map.image && map.map.image.url));
    check('#12 broken image URL: no image stored', imgSet === false, 'map.image set');

    // ---- #12b: a good image URL renders (probe loads, 1200x900).
    await pageA.fill('#mapImageUrlInput', IMG_BASE + '/test-map.png');
    await pageA.click('#mapImageUrlBtn');
    await pageA.waitForFunction(() => {
      const img = document.getElementById('mapImg');
      return img && img.naturalWidth === 1200 && img.naturalHeight === 900;
    }, null, { timeout: 10000 });
    toast = await toastText(pageA);
    check('#12 good image URL: renders 1200x900 with success toast',
      toast.indexOf('Map image set') !== -1, 'toast: ' + toast);
    await pageA.locator('#mapCanvas').scrollIntoViewIfNeeded();
    await sleep(700); // let the view settle (no re-render loop)
    const imgBox = await pageA.locator('#mapImg').boundingBox();
    check('#12 image element is visible on the page', !!imgBox && imgBox.width > 100, JSON.stringify(imgBox));

    // ---- Grid offset (40,40) via the DM inputs; token must render on its square.
    await pageA.fill('#mapGridOffX', '40');
    await pageA.evaluate(() => document.getElementById('mapGridOffX').dispatchEvent(new Event('change')));
    await pageA.fill('#mapGridOffY', '40');
    await pageA.evaluate(() => document.getElementById('mapGridOffY').dispatchEvent(new Event('change')));
    await sleep(1200); // debounced save
    const grid = await pageA.evaluate(() => ({ ox: map.map.grid.offsetX, oy: map.map.grid.offsetY }));
    check('grid offset set to (40,40)', grid.ox === 40 && grid.oy === 40, JSON.stringify(grid));

    // Claim Proof A, then check its rendered position: token at (0,0)
    // with offset (40,40) must sit at canvas + (40,40).
    const chars = await pageA.evaluate(() => state.characters.map((c) => ({ id: c.id, name: c.name })));
    await pageA.selectOption('#mapIdentityPick', chars[0].id);
    await pageA.click('#mapClaimBtn');
    await sleep(1200);
    await pageA.locator('#mapCanvas').scrollIntoViewIfNeeded();
    const canvasBox = await pageA.locator('#mapCanvas').boundingBox();
    const tokABox = await pageA.locator('[data-maptoken]').first().boundingBox();
    const offX = tokABox.x - canvasBox.x, offY = tokABox.y - canvasBox.y;
    check('MAJOR token renders ON its square with offset (40,40)',
      Math.abs(offX - 40) < 3 && Math.abs(offY - 40) < 3,
      'token at canvas+(' + Math.round(offX) + ',' + Math.round(offY) + '), expected (40,40)');

    // ---- A drags Proof A to (5,5) with the real mouse.
    async function dragToken(page, tokenIndex, toImageX, toImageY) {
      const canvas = await page.locator('#mapCanvas').boundingBox();
      const tok = await page.locator('[data-maptoken]').nth(tokenIndex).boundingBox();
      const cx = tok.x + tok.width / 2, cy = tok.y + tok.height / 2;
      const tx = canvas.x + toImageX, ty = canvas.y + toImageY;
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(tx, ty, { steps: 12 });
      await page.mouse.up();
    }
    // Centre of square (5,5) in image px: 5*40+40+20 = 260.
    await dragToken(pageA, 0, 260, 260);
    await waitFor(async () => {
      const m = await serverMap();
      const t = (m.tokens || []).find((x) => x.name === 'Proof A');
      return t && t.x === 5 && t.y === 5;
    }, 8000, 'server to hold Proof A at (5,5)');
    const srv1 = await serverMap();
    const tokA1 = srv1.tokens.find((x) => x.name === 'Proof A');
    check('MAJOR drag to (5,5) stores (5,5) with the offset', tokA1 && tokA1.x === 5 && tokA1.y === 5,
      'server has ' + (tokA1 ? tokA1.x + ',' + tokA1.y : 'no token'));
    check('movedBy recorded on the drag', !!(tokA1 && tokA1.movedBy && tokA1.movedBy.visitorId),
      JSON.stringify(tokA1 && tokA1.movedBy));

    // ---- Browser B: same party, fresh visitor id. Opens the map.
    const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });
    const pageB = await ctxB.newPage();
    await pageB.addInitScript((partyJson) => {
      localStorage.setItem('dnd-standalone-party-v1', partyJson);
    }, party.partyJson);
    await pageB.goto(BASE + '/', { waitUntil: 'load' });
    await pageB.waitForSelector('#btnMaps', { timeout: 10000 });
    await pageB.click('#btnMaps');
    await pageB.waitForSelector('#mapCanvas', { timeout: 5000 });
    await pageB.locator('#mapCanvas').scrollIntoViewIfNeeded();
    const bSees = await pageB.evaluate(() => {
      const t = (map.tokens || []).find((x) => x.name === 'Proof A');
      return t ? { x: t.x, y: t.y } : null;
    });
    check('B sees Proof A at (5,5) on load', bSees && bSees.x === 5 && bSees.y === 5, JSON.stringify(bSees));
    const bTokBoxBefore = await pageB.locator('[data-maptoken]').first().boundingBox();

    // ---- #1 + #13: A drags to (7,2) SLOWLY while B mutates shared
    // state mid-drag and A polls mid-drag. The drag must survive.
    // Centre of (7,2): x 7*40+40+20=340, y 2*40+40+20=140.
    const canvasA = await pageA.locator('#mapCanvas').boundingBox();
    const tokA = await pageA.locator('[data-maptoken]').first().boundingBox();
    await pageA.mouse.move(tokA.x + tokA.width / 2, tokA.y + tokA.height / 2);
    await pageA.mouse.down();
    await pageA.mouse.move(canvasA.x + 300, canvasA.y + 140, { steps: 6 });
    await sleep(400);
    // B claims Proof B mid-drag (a shared-state change from another browser).
    await pageB.selectOption('#mapIdentityPick', chars[1].id);
    await pageB.click('#mapClaimBtn');
    await sleep(1200);
    // A polls mid-drag: the server state changed under the drag.
    await pageA.evaluate(() => mapPollNow());
    await sleep(300);
    // Finish the drag to (7,2) and release.
    await pageA.mouse.move(canvasA.x + 340, canvasA.y + 140, { steps: 6 });
    await pageA.mouse.up();
    await waitFor(async () => {
      const m = await serverMap();
      const t = (m.tokens || []).find((x) => x.name === 'Proof A');
      return t && t.x === 7 && t.y === 2;
    }, 8000, 'server to hold Proof A at (7,2) after the mid-drag poll');
    const srv2 = await serverMap();
    const tokA2 = srv2.tokens.find((x) => x.name === 'Proof A');
    const tokB2 = srv2.tokens.find((x) => x.name === 'Proof B');
    check('#1 drag survives a poll re-render mid-drag: Proof A lands on (7,2)',
      tokA2 && tokA2.x === 7 && tokA2.y === 2, 'server has ' + (tokA2 ? tokA2.x + ',' + tokA2.y : 'no token'));
    check("#1 B's mid-drag claim survived too (not clobbered by A's save)",
      !!(tokB2 && tokB2.ownerVisitorId), 'Proof B owner: ' + (tokB2 && tokB2.ownerVisitorId));

    // ---- #13: B VISIBLY sees A's token move (element position changes after B polls).
    await pageB.evaluate(() => mapPollNow());
    await pageB.waitForFunction((before) => {
      const el = document.querySelector('[data-maptoken]');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return Math.abs(r.x - before.x) + Math.abs(r.y - before.y) > 50;
    }, bTokBoxBefore, { timeout: 8000 });
    const bTokBoxAfter = await pageB.locator('[data-maptoken]').first().boundingBox();
    const movedPx = Math.abs(bTokBoxAfter.x - bTokBoxBefore.x) + Math.abs(bTokBoxAfter.y - bTokBoxBefore.y);
    check('#13 B visibly sees A\'s token move on screen',
      movedPx > 50, 'token moved ' + Math.round(movedPx) + 'px on B\'s screen');
    const bSees2 = await pageB.evaluate(() => {
      const t = (map.tokens || []).find((x) => x.name === 'Proof A');
      return t ? { x: t.x, y: t.y } : null;
    });
    check('#13 B state agrees: Proof A at (7,2)', bSees2 && bSees2.x === 7 && bSees2.y === 2, JSON.stringify(bSees2));

    // ---- B cannot drag A's token.
    await dragToken(pageB, 0, 500, 300);
    await sleep(1200);
    const bToast = await toastText(pageB);
    const srv3 = await serverMap();
    const tokA3 = srv3.tokens.find((x) => x.name === 'Proof A');
    check("B cannot drag A's token (refused, unmoved)",
      bToast.indexOf("Can't move that token") !== -1 && tokA3.x === 7 && tokA3.y === 2,
      'toast: ' + bToast + '; server: ' + tokA3.x + ',' + tokA3.y);

    // ---- #11: B CAN drag its own token (Proof B, index 1).
    // Proof B is at (2,0) (spawn position for the 2nd character).
    // Drag it to (4,3): centre x 4*40+40+20=220, y 3*40+40+20=180.
    await dragToken(pageB, 1, 220, 180);
    await waitFor(async () => {
      const m = await serverMap();
      const t = (m.tokens || []).find((x) => x.name === 'Proof B');
      return t && t.x === 4 && t.y === 3;
    }, 8000, 'server to hold Proof B at (4,3)');
    const srv4 = await serverMap();
    const tokB4 = srv4.tokens.find((x) => x.name === 'Proof B');
    check('#11 B drags its OWN token: Proof B lands on (4,3)',
      tokB4 && tokB4.x === 4 && tokB4.y === 3, 'server has ' + (tokB4 ? tokB4.x + ',' + tokB4.y : 'no token'));

    // ---- #3: B switches characters -> the old claim is released.
    await pageB.click('#mapUnclaimBtn');
    await sleep(1200);
    const srv5 = await serverMap();
    const tokB5 = srv5.tokens.find((x) => x.name === 'Proof B');
    check('#3 switching characters releases the old claim',
      tokB5 && tokB5.ownerVisitorId === null, 'owner: ' + (tokB5 && tokB5.ownerVisitorId));

    // ---- #4: A (DM) deletes Proof B's token; refresh brings it back.
    await pageA.evaluate(() => { renderMap(); });
    await sleep(500);
    const tokBId = (await serverMap()).tokens.find((x) => x.name === 'Proof B').id;
    await pageA.click('[data-map-del-token="' + tokBId + '"]');
    await pageA.waitForSelector('[data-mbtn="1"]', { timeout: 5000 });
    await pageA.click('[data-mbtn="1"]');
    await sleep(1500);
    const srv6 = await serverMap();
    check('#4 per-token delete removes only that token',
      srv6.tokens.length === 1 && srv6.tokens[0].name === 'Proof A' &&
      (srv6.deletedTokens || []).indexOf(chars[1].id) !== -1,
      'tokens: ' + srv6.tokens.map((t) => t.name).join(',') + '; deleted: ' + JSON.stringify(srv6.deletedTokens));
    await pageA.click('#mapRefreshTokens');
    await sleep(1500);
    const srv7 = await serverMap();
    check('#4 refresh tokens from party brings the deleted token back',
      srv7.tokens.length === 2 && srv7.tokens.some((t) => t.name === 'Proof B'),
      'tokens: ' + srv7.tokens.map((t) => t.name).join(','));

    // ---- #6: pan clamp at zoom 2 (expected bound from the real canvas size).
    const pan = await pageA.evaluate(() => {
      mapSetZoom(2);
      mapSaveViewState({ zoom: 2, panX: -5000, panY: -5000 });
      const v = mapViewState();
      const r = mapCanvasRect();
      return { panX: v.panX, panY: v.panY, cw: r.width, ch: r.height };
    });
    const expX = pan.cw - 2400, expY = pan.ch - 1800; // world 2400x1800 at zoom 2
    check('#6 pan clamped at zoom 2 (-5000 -> ' + expX + ',' + expY + ')',
      pan.panX === expX && pan.panY === expY, JSON.stringify(pan));

    const failed = results.filter((r) => !r.ok);
    console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed' +
      (failed.length ? (' — FAILURES: ' + failed.map((f) => f.name).join('; ')) : ' — ALL PASSED'));
    process.exit(failed.length ? 1 : 0);
  } catch (e) {
    console.error('PROOF ERROR', e);
    process.exit(1);
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error('PROOF ERROR', e); process.exit(1); });
