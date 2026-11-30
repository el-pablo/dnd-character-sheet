"use strict";
/* ============ Realtime transport — one interface, two implementations ====
   The map code never talks to a realtime service directly: it talks to
   this interface (connect / publish / on / status), so the transport
   can be swapped without touching the map.
   This build ships with the POLL transport only (Paul's decision,
   28 Nov 2026: poll-only first, Ably live dragging added later).
   PollTransport.publish is a no-op — moves reach other browsers on
   their next 4-second poll of /api/map, and the Maps view says so
   honestly ("Live dragging off — moves sync within a few seconds").
   AblyTransport is the shape the live transport will take: it asks
   /api/realtime-token.js for a short-lived token (the Ably root key
   never reaches a browser) and subscribes to the party's map channel.
   It is NOT wired up in this build — there is no Ably key yet, and
   createRealtime() returns the poll transport until there is one.
   Faster polling was explicitly rejected as fake-live: the poll rate
   stays 4 seconds, exactly like combat. */
function PollTransport() {
  return {
    kind: "poll",
    connect: function () { return Promise.resolve(false); },
    publish: function () { /* no live channel: the poll carries it */ },
    on: function () { /* no live events arrive on the poll transport */ },
    status: function () { return { live: false, label: "Live dragging off — moves sync within a few seconds." }; }
  };
}
/* The Ably transport, for later: subscribes to one channel per party
   (dnd-party-map) and carries TYPED events — token-move, token-drop,
   map-updated today; fog-reveal, ping, turn-advanced, template-added
   reserved. Live events are HINTS, never truth: a token-move moves
   the rendered token on screen and nothing else; the snapped position
   in map.json (written on release) is authoritative. This function
   exists so the shape is settled; it is not called while there is no
   Ably key, and it degrades to the poll transport if the token route
   reports live dragging as off. */
function AblyTransport() {
  var handlers = {};
  var connected = false;
  return {
    kind: "ably",
    connect: function () {
      return fetch("/api/realtime-token").then(function (r) { return r.json(); }).then(function (j) {
        connected = !!(j && j.live);
        return connected;
      }).catch(function () { connected = false; return false; });
    },
    publish: function (type, data) {
      if (!connected) return;
      /* Wired up when the Ably key exists: ably.channels.get("dnd-party-map").publish(type, data). */
    },
    on: function (type, fn) {
      (handlers[type] = handlers[type] || []).push(fn);
    },
    status: function () {
      return connected
        ? { live: true, label: "Live — dragging is shared instantly." }
        : { live: false, label: "Live dragging off — moves sync within a few seconds." };
    }
  };
}
/* The transport the map uses. Today this is always the poll transport:
   no Ably key exists, so live dragging is off by design. When the key
   is set, this becomes: try the Ably transport, fall back to poll. */
function createRealtime() {
  return PollTransport();
}
