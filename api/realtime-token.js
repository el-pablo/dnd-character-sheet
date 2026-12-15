/* Realtime token API for the D&D character sheet.
   GET /api/realtime-token -> { live, tokenRequest?, error?, message? }
   Mints short-lived Ably tokens for browsers (PR 3 of the database
   move: PLAN.md §2.4, §3 PR 3). The root key never reaches a
   browser: it stays server-side as the ABLY_API_KEY environment
   variable, and this route returns only a token request the Ably
   client exchanges for a token.
   Capability is deliberately narrow: subscribe to `store:*`, plus
   publish on `store:map` only (drag-glide, PR 4 — browsers publish
   their own token-move events straight to Ably, so the token must
   allow it). No publish on the other store channels, no other
   channels, no presence. Tokens live one hour; the Ably client
   re-requests a token before expiry via authCallback (the refresh
   path is part of PR 3, not an afterthought).
   Until the Ably key is set, this route reports live dragging as
   off ({live:false, error:'not_configured'}) and the sheet polls
   exactly as before. */
'use strict';
const lib = require('../lib/blob-store');

/* One hour, in ms. Ably's own default token TTL is also one hour;
   stating it keeps the refresh cadence visible here rather than
   implied by a library default. */
const TOKEN_TTL_MS = 3600000;

const TOKEN_CAPABILITY = {
  'store:*': ['subscribe'],
  'store:map': ['subscribe', 'publish']
};

module.exports = async (req, res) => {
  lib.corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });
  var key = process.env.ABLY_API_KEY;
  if (!key) {
    return res.status(200).json({
      live: false,
      error: 'not_configured',
      message: 'Live dragging is not set up yet — moves sync within a few seconds.'
    });
  }
  try {
    /* Lazy require: without a key the route never touches the Ably
       package, so a missing install degrades to the not_configured
       shape above instead of a 500. The promises variant: token
       creation is async, and the callback variant would need a
       wrapper for the same shape. */
    var Ably = require('ably/promises');
    var rest = new Ably.Rest(key);
    var tokenRequest = await rest.auth.createTokenRequest({
      capability: TOKEN_CAPABILITY,
      ttl: TOKEN_TTL_MS
    });
    return res.status(200).json({ live: true, tokenRequest: tokenRequest });
  } catch (e) {
    try { console.error('[ably] token mint failed: ' + String((e && e.message) || e).slice(0, 120)); } catch (e2) {}
    return res.status(200).json({
      live: false,
      error: 'token_failed',
      message: 'Live updates are temporarily unavailable — moves sync within a few seconds.'
    });
  }
};
