// Fetch helpers with timeouts, ported from js/cloud.js / js/rolls.js /
// js/map-sync.js (the three copies are identical in behaviour).
// A fetch that gives up after `ms` instead of hanging forever: a stalled
// POST must not leave an inFlight flag stuck true, or every later save
// is silently dropped and sync dies. Plain Promise.race, no
// AbortController. The losing timer is cleared on settle: Promise.race
// never clears it, so every call left a 10s timer behind.

export function fetchTimeout(url, opts, ms) {
  let timer = null;
  const raced = Promise.race([
    fetch(url, opts),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('fetch timeout')), ms || 10000);
    }),
  ]);
  raced.then(
    () => { if (timer) clearTimeout(timer); },
    () => { if (timer) clearTimeout(timer); },
  );
  return raced;
}

// fetch + body read raced against one timeout: fetchTimeout races only
// fetch(), so a response whose headers arrive but whose body never does
// leaves the caller's .json() hanging — and an init hanging there keeps
// its InitInFlight true forever, so the init never retries (PR #19).
export function fetchJsonTimeout(url, opts, ms) {
  let timer = null;
  const raced = Promise.race([
    fetchTimeout(url, opts, ms || 10000).then((r) => r.json()),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('fetch timeout')), ms || 10000);
    }),
  ]);
  raced.then(
    () => { if (timer) clearTimeout(timer); },
    () => { if (timer) clearTimeout(timer); },
  );
  return raced;
}

export function postJson(url, obj) {
  return fetchTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(obj),
  }).then((r) => r.json().then((j) => ({ status: r.status, j })));
}

export function sendBeaconJson(url, obj) {
  try {
    if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
      const blob = new Blob([JSON.stringify(obj)], { type: 'application/json' });
      return navigator.sendBeacon(url, blob);
    }
  } catch (e) { /* ignore */ }
  return false;
}
