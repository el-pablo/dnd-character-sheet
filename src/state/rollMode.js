// Roll mode (Advantage / Disadvantage / Normal) — per-roll UI state.
// Advantage / disadvantage is decided by the circumstances of one
// roll, never a persistent state: the toggle is consumed by the d20
// roll that uses it and then resets to Normal. A tiny external store
// so dice actions can consume it without prop drilling, and the
// toolbar can subscribe to it.
import { useSyncExternalStore } from 'react';

let mode = 'normal';
const listeners = new Set();

function emit() { listeners.forEach((l) => l()); }

export function getRollMode() { return mode; }

export function setRollMode(m) {
  if (m !== 'normal' && m !== 'adv' && m !== 'dis') return;
  if (mode === m) return;
  mode = m;
  emit();
}

// Read the current mode and reset to Normal (the d20 roll consumed it).
export function consumeRollMode() {
  const m = mode;
  if (m !== 'normal') { mode = 'normal'; emit(); }
  return m;
}

export function subscribeRollMode(fn) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function useRollMode() {
  return useSyncExternalStore(subscribeRollMode, getRollMode);
}
