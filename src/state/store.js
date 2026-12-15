// React binding for the sync engine.
//
// The engine is a mutable, identity-preserving store (by design — the
// 3-way merge relies on object identity). React subscribes to it via
// useSyncExternalStore on a version counter and reads the engine's
// current state during render. There is no stale-closure problem:
// event handlers read from the engine at event time, not from a
// render closure — which is exactly the bug class (the "adoption
// orphans the open sheet" re-bind problem) that React removes here.

import { useSyncExternalStore } from 'react';
import { SyncEngine } from '../lib/sync/engine.js';

// Singleton engine for the app. Created once; the App mounts it.
export const engine = new SyncEngine();

// Re-render the calling component whenever the engine notifies.
export function useSyncVersion() {
  return useSyncExternalStore(
    (listener) => engine.subscribe(listener),
    () => engine.getVersion(),
  );
}

// Convenience: subscribe and return the engine itself, so components
// can read engine.party / engine.combat / engine.map / engine.rolls
// during render after calling this hook.
export function useEngine() {
  useSyncVersion();
  return engine;
}
