/* Local two-browser proof server for the D&D map fixes.
   Serves ~/workspace/dnd-vercel statically on 127.0.0.1:8473 and
   implements /api/map as an in-memory store (the sheet's client does
   its own ensureMapShape sanitisation; the live server's sanitisation
   is proven separately by tests/map-api-test.js against staging).
   All other /api/* routes answer 404 blob_not_configured, exactly
   like the harness fake cloud — the sheet falls back to localStorage
   for party/combat. Nothing here touches staging or production.
   Run: node tests/two-browser-proof-server.js (from ~/workspace/dnd-vercel)
   Then: node tests/two-browser-proof.js */
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const ROOT = '/home/hatch/workspace/dnd-vercel';
const HERE = __dirname;
const PORT = 8473;
const HTTPS_PORT = 8474;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.md': 'text/plain' };

let mapStore = null; // in-memory map.json

function emptyMapPayload() {
  return { version: 1, rev: 0, updatedAt: null, name: '',
    map: { image: null, grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true } },
    tokens: [], deletedTokens: [], ruler: null, dm: { visitorId: null, claimedAt: null },
    fog: { enabled: false, revealed: [] },
    combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false },
    templates: [], pings: [] };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;
  if (pathname === '/api/map') {
    if (req.method === 'GET') {
      const payload = mapStore ? JSON.parse(JSON.stringify(mapStore)) : emptyMapPayload();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Object.assign(payload, { blobConfigured: true })));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(body || '{}'); } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_json' }));
          return;
        }
        parsed.updatedAt = new Date().toISOString();
        mapStore = parsed;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, rev: parsed.rev, updatedAt: parsed.updatedAt, blobConfigured: true }));
      });
      return;
    }
    res.writeHead(405); res.end(); return;
  }
  if (pathname === '/__mapjson') {
    // Test-only read of the raw in-memory store (no sheet route).
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(mapStore || emptyMapPayload()));
    return;
  }
  if (pathname === '/__reset') {
    mapStore = null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (pathname.startsWith('/api/')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'blob_not_configured', blobConfigured: false, diag: { hasStoreId: false, hasOidc: false, hasRwToken: false } }));
    return;
  }
  let file = pathname === '/' ? '/index.html' : pathname;
  if (file === '/test-map.png') {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    fs.createReadStream(path.join(HERE, 'test-map.png')).pipe(res);
    return;
  }
  const full = path.join(ROOT, decodeURIComponent(file));
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => console.log('proof server on http://127.0.0.1:' + PORT));
/* HTTPS twin (self-signed, 127.0.0.1): the sheet only accepts https://
   pasted image URLs, so the proof pastes https://127.0.0.1:8474/…
   links. Playwright runs with ignoreHTTPSErrors for this. */
https.createServer(
  { key: fs.readFileSync(path.join(HERE, 'proof-key.pem')), cert: fs.readFileSync(path.join(HERE, 'proof-cert.pem')) },
  server.listeners('request')[0]
).listen(HTTPS_PORT, '127.0.0.1', () => console.log('proof server (https) on https://127.0.0.1:' + HTTPS_PORT));
