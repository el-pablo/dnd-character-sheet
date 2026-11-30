/* Realtime token API for the D&D character sheet.
   GET /api/realtime-token -> { live, error?, message }
   This is the stub for the live-dragging transport (Ably). Live
   dragging is NOT set up yet (Paul's decision, 28 Nov 2026: poll-only
   first, Ably added later). Until a free Ably account exists and its
   API key is stored as the ABLY_API_KEY environment variable, this
   route reports live dragging as off and the Maps view says so
   honestly ("Live dragging off — moves sync within a few seconds").
   When the key is set, this route will mint short-lived Ably tokens
   for browsers (the root key never reaches a browser) and the
   realtime transport in js/realtime.js will switch from the poll
   transport to the Ably transport with no other code change. */
'use strict';
const lib = require('../lib/blob-store');

module.exports = async (req, res) => {
  lib.corsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });
  return res.status(200).json({
    live: false,
    error: 'not_configured',
    message: 'Live dragging is not set up yet — moves sync within a few seconds.'
  });
};
