/* Anonymous unique-visitor counts for the D&D character sheet.
   GET  /api/visits -> { count, visitors: [{ id, firstSeen, lastSeen }], updatedAt, ... }
   POST /api/visits -> body { visitorId } upserts one visitor (firstSeen
                      set once, lastSeen refreshed); body { visitorId,
                      remove: true } deletes that visitor (test cleanup).
   Privacy-first by design: a visitor is just a random id the browser
   generated once and keeps in localStorage. It is not derived from
   anything personal — no IP, no user agent, no name, no character —
   and nothing about the request is logged server-side. The id shown
   in GET responses is truncated to its first 8 characters (display
   only; the count is the point). The list is capped at 500 entries;
   when full, the oldest firstSeen is dropped first. Visits before
   this endpoint shipped are unknowable — the count starts from zero
   at deploy time, there is no backfill.
   Store: the visits document lives behind the store adapter
   (lib/store.js, key 'visits') — Blob while DB_STORE is unset,
   the Postgres `stores` table when DB_STORE=postgres (PR 2 of the
   database move). The stored document carries a serverRev (the
   Postgres adapter's conditional write needs one, and the Blob
   adapter ignores it); GET responses never expose it. The write is
   the same conditional-update-with-one-retry loop the Blob path
   always had, now expressed through the adapter: a lost race
   re-reads and retries once; a second loss is swallowed (a dropped
   visitor increment is acceptable for analytics) and the count from
   the last read is returned.
   Blob plumbing (CORS, credential check, the web-stream reader, body
   parsing, error mapping) lives in lib/blob-store.js and is shared
   with api/party.js and api/combat.js. No token value is ever
   returned or logged. */
'use strict';
const lib = require('../lib/blob-store');
const store = require('../lib/store');

const MAX_BYTES = 64 * 1024;
const MAX_VISITORS = 500;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;

function sanitise(doc) {
  const list = (doc && Array.isArray(doc.visitors)) ? doc.visitors : [];
  const out = [];
  const seen = new Set();
  list.forEach(function (v) {
    if (!v || typeof v.id !== 'string' || !ID_RE.test(v.id)) return;
    if (seen.has(v.id)) return;
    seen.add(v.id);
    out.push({
      id: v.id,
      firstSeen: typeof v.firstSeen === 'string' ? v.firstSeen : null,
      lastSeen: typeof v.lastSeen === 'string' ? v.lastSeen : null
    });
  });
  return { visitors: out, updatedAt: (doc && doc.updatedAt) || null };
}

module.exports = async (req, res) => {
  lib.corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  const info = lib.blobInfo();

  try {
    if (req.method === 'GET') {
      const r = await store.getStore().readDoc('visits');
      const doc = sanitise(r ? r.doc : null);
      return res.status(200).json({
        count: doc.visitors.length,
        visitors: doc.visitors.map(function (v) {
          return { id: v.id.slice(0, 8), firstSeen: v.firstSeen, lastSeen: v.lastSeen };
        }),
        updatedAt: doc.updatedAt,
        blobConfigured: info.blobConfigured, diag: info.diag
      });
    }

    if (req.method === 'POST') {
      const raw = await lib.readBody(req, MAX_BYTES);
      let body;
      try { body = JSON.parse(raw || '{}'); } catch (e) {
        return res.status(400).json({ error: 'invalid_json' });
      }
      if (!body || typeof body.visitorId !== 'string' || !ID_RE.test(body.visitorId)) {
        return res.status(400).json({ error: 'expected { visitorId }' });
      }
      const now = new Date().toISOString();
      /* Upsert against the concurrency token of the read, like the
         ops stores: a lost race re-reads and retries once; a second
         loss is swallowed (a dropped visitor increment is
         acceptable for analytics) and the count from the last read
         is returned. Other failures still propagate as today. The
         adapter answers 'conflict' for a racing write (including a
         racing first write) and throws on a real failure, so the
         route needs no error-shape checks of its own. */
      var adapter = store.getStore();
      var payload = null;
      var saved = false;
      for (var attempt = 0; attempt < 2 && !saved; attempt++) {
        var r = await adapter.readDoc('visits');
        var doc = sanitise(r ? r.doc : null);
        if (body.remove === true) {
          doc.visitors = doc.visitors.filter(function (v) { return v.id !== body.visitorId; });
        } else {
          let entry = null;
          doc.visitors.forEach(function (v) { if (v.id === body.visitorId) entry = v; });
          if (!entry) {
            entry = { id: body.visitorId, firstSeen: now, lastSeen: now };
            doc.visitors.push(entry);
            // Cap: drop the oldest firstSeen first.
            if (doc.visitors.length > MAX_VISITORS) {
              doc.visitors.sort(function (a, b) { return String(a.firstSeen || '').localeCompare(String(b.firstSeen || '')); });
              doc.visitors = doc.visitors.slice(doc.visitors.length - MAX_VISITORS);
            }
          } else {
            entry.lastSeen = now;
          }
        }
        /* serverRev is the Postgres adapter's concurrency token: the
           conditional write compares the row's server_rev, and the
           stored document mirrors it (as the op stores do). The Blob
           adapter ignores it. A document written before PR 2 has
           none, so it starts at 1. */
        payload = {
          visitors: doc.visitors, updatedAt: now,
          serverRev: ((r && r.doc && +r.doc.serverRev) || 0) + 1
        };
        var w = await adapter.writeDoc('visits', payload, r ? r.etag : null);
        if (w.status === 'ok') saved = true;
        /* 'conflict' means another visitor landed first — loop and
           retry against the fresh read. */
      }
      return res.status(200).json({ ok: true, count: payload.visitors.length, removed: body.remove === true, updatedAt: now, blobConfigured: info.blobConfigured });
    }

    return res.status(405).json({ error: 'method_not_allowed' });
  } catch (e) {
    return lib.sendError(res, e, info, store.storeName());
  }
};
