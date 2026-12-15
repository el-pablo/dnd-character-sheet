"use strict";
/* ============ Realtime transport — one interface, two implementations ====
   The sheet never talks to a realtime service directly: it talks to
   this interface (connect / publish / on / status), so the transport
   can be swapped without touching the sheet or the map.
   PollTransport is the fallback: no live channel, the poll tick
   carries every change, and the sync panel says so honestly.
   AblyTransport (PR 3 of the database move) is live when the Ably
   key is set: it asks /api/realtime-token.js for a short-lived token
   (the Ably root key never reaches a browser) and subscribes to one
   channel per store — store:party, store:combat, store:map,
   store:rolls — for the `updated` hint event only. Hints are
   HINTS, never truth: a hint carries {store, serverRev, writeId}
   and nothing else; the client re-fetches the document through the
   existing API routes, exactly as a poll tick does when a rev
   moved, and skips the re-fetch when the hint carries its own
   writeId or a serverRev it already has (PLAN.md §2.4).
   createRealtime() returns ONE shared transport per page load
   (memoised): cloud.js owns the connection and the hint routing,
   and the map reads the same instance's status for its label, so
   the sheet never opens two sockets.
   Token refresh: the Ably client re-requests a token before expiry
   via authCallback, which fetches /api/realtime-token again — the
   refresh path is part of PR 3, not an afterthought. If the token
   route ever reports live:false again (key removed), the next
   refresh fails, the connection drops to 'failed', and the sheet
   falls back to polling. */
var REALTIME_STORES = ['party', 'combat', 'map', 'rolls'];
var REALTIME_CHANNEL_PREFIX = 'store:';
var REALTIME_HINT_EVENT = 'updated';
function PollTransport() {
  return {
    kind: "poll",
    connect: function () { return Promise.resolve(false); },
    publish: function () { /* no live channel: the poll carries it */ },
    on: function () { /* no live events arrive on the poll transport */ },
    status: function () { return { live: false, label: "Live updates off — moves sync within a few seconds." }; }
  };
}
function AblyTransport() {
  var handlers = {};
  var connHandlers = [];
  var client = null;
  var connected = false;
  var connectPromise = null;
  var connectSettled = false;
  /* The token request fetched before the client is created: the
     first authCallback uses it, so connect() costs one token fetch
     instead of two (the client asks for a token immediately on
     creation). Later refreshes fetch fresh. */
  var firstTokenRequest = null;
  /* Back/forward-cache restore (PR 3 review 6351589109 fix 2, and
     6353791327): Ably v1 closes its connection on beforeunload, so
     a page restored from the bfcache has a closed client. The
     pageshow listener is registered once, when the client is
     created, and reconnects on a persisted restore; the 'connected'
     handler above then marks the transport live again and does the
     one immediate versions check. Reconnecting alone is not
     enough: when Ably v1 closes a connection it moves every
     channel to 'detached', and client.connect() does NOT re-attach
     them, so the handler also attaches each store channel. attach()
     is safe to call while the connection is still coming up — the
     channel attaches once it is established. */
  var pageshowWired = false;
  function wirePageshow() {
    if (pageshowWired) return;
    pageshowWired = true;
    try {
      if (typeof window !== 'undefined' && window.addEventListener) {
        window.addEventListener('pageshow', function (e) {
          if (e && e.persisted && client) {
            try { client.connect(); } catch (err) {}
            REALTIME_STORES.forEach(function (store) {
              try {
                var ch = client.channels.get(REALTIME_CHANNEL_PREFIX + store);
                var p = ch.attach();
                if (p && typeof p.catch === 'function') p.catch(function () {});
              } catch (err) {}
            });
          }
        });
      }
    } catch (e) {}
  }
  function emit(type, data) {
    var list = handlers[type] || [];
    for (var i = 0; i < list.length; i++) {
      try { list[i](data); } catch (e) {}
    }
  }
  function setConnected(v) {
    if (connected === v) return;
    connected = v;
    for (var i = 0; i < connHandlers.length; i++) {
      try { connHandlers[i]({ live: connected }); } catch (e) {}
    }
  }
  function fetchToken() {
    return fetch("/api/realtime-token").then(function (r) { return r.json(); }).then(function (j) {
      if (!j || !j.live || !j.tokenRequest) throw new Error("realtime not live");
      return j.tokenRequest;
    });
  }
  function authCallback(tokenParams, callback) {
    if (firstTokenRequest) {
      var tr = firstTokenRequest;
      firstTokenRequest = null;
      callback(null, tr);
      return;
    }
    fetchToken().then(function (t) { callback(null, t); }, function (e) { callback(e); });
  }
  return {
    kind: "ably",
    connect: function () {
      if (connectPromise) return connectPromise;
      /* No Ably client library (CDN blocked or offline), or no live
         token: stay on the poll transport. The token fetch is the
         only network this costs, and it happens once per page load. */
      if (typeof Ably === "undefined" || !Ably || !Ably.Realtime) {
        connectPromise = Promise.resolve(false);
        return connectPromise;
      }
      connectPromise = fetchToken().then(function (tokenRequest) {
        firstTokenRequest = tokenRequest;
        try {
          client = new Ably.Realtime({ authCallback: authCallback });
        } catch (e) {
          return false;
        }
        /* Subscribe once, up front: the client attaches on connect
           and re-attaches automatically on reconnect, so no
           re-subscribe is needed on the 'connected' event. */
        REALTIME_STORES.forEach(function (store) {
          try {
            client.channels.get(REALTIME_CHANNEL_PREFIX + store).subscribe(REALTIME_HINT_EVENT, function (msg) {
              emit("updated", msg && msg.data);
            });
          } catch (e) {}
        });
        return new Promise(function (resolve) {
          client.connection.on("connected", function () {
            setConnected(true);
            if (!connectSettled) { connectSettled = true; resolve(true); }
          });
          client.connection.on("disconnected", function () { setConnected(false); });
          client.connection.on("failed", function () {
            setConnected(false);
            if (!connectSettled) { connectSettled = true; resolve(false); }
          });
          /* 'closed' and 'suspended' are not 'disconnected': Ably v1
             closes its connection on beforeunload and emits
             closing/closed instead, so without these a page restored
             from the back/forward cache would keep saying "Live" and
             polling every 60 s with no hints arriving. */
          client.connection.on("closed", function () { setConnected(false); });
          client.connection.on("suspended", function () { setConnected(false); });
          wirePageshow();
        });
      }, function () { return false; });
      return connectPromise;
    },
    /* Publish to the map channel only (the token carries publish on
       store:map and nothing else). Unused in PR 3 — drag-glide (PR 4)
       publishes token-move events this way; the interface is ready
       for it. A publish while disconnected is dropped, never queued:
       the release still saves through the API, so nothing is lost. */
    publish: function (type, data) {
      if (!connected || !client) return;
      try { client.channels.get(REALTIME_CHANNEL_PREFIX + "map").publish(type, data); } catch (e) {}
    },
    /* on('updated', fn) — hint messages {store, serverRev, writeId}.
       on('connection', fn) — connection state changes {live}. */
    on: function (type, fn) {
      if (type === "connection") { connHandlers.push(fn); return; }
      (handlers[type] = handlers[type] || []).push(fn);
    },
    status: function () {
      return connected
        ? { live: true, label: "Live — updates arrive instantly." }
        : { live: false, label: "Live updates off — moves sync within a few seconds." };
    }
  };
}
/* The transport the sheet uses: one shared instance per page load.
   Ably when the client library loaded, poll otherwise. connect()
   (called once by cloud.js) decides whether the Ably transport
   actually goes live — without a key the token route says so and
   the sheet stays on polling. */
var _sharedRealtime = null;
function createRealtime() {
  if (_sharedRealtime) return _sharedRealtime;
  _sharedRealtime = (typeof Ably !== "undefined" && Ably && Ably.Realtime) ? AblyTransport() : PollTransport();
  return _sharedRealtime;
}
