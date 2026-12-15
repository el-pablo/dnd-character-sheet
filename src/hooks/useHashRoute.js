// Hash routing — mirrors js/routes.js. Routes:
//   #/roster            Party roster
//   #/character/<id>    Character sheet
//   #/dm                DM Combat view
//   #/map               Map
//   #/ref               Reference browser
// Unknown hashes fall back to the roster. Navigation sets
// location.hash, which fires hashchange and updates the route.
import { useState, useEffect, useCallback } from 'react';

export function parseHash(hash) {
  const h = (hash || '').replace(/^#/, '');
  const parts = h.split('/').filter(Boolean);
  if (parts.length === 0) return { view: 'roster', id: null };
  const [view, id] = parts;
  if (view === 'character' && id) return { view: 'character', id };
  if (view === 'dm') return { view: 'dm', id: null };
  if (view === 'map') return { view: 'map', id: null };
  if (view === 'ref') return { view: 'ref', id: null };
  return { view: 'roster', id: null };
}

export function useHashRoute() {
  const [route, setRoute] = useState(() => parseHash(window.location.hash));
  useEffect(() => {
    const onHash = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return route;
}

export function navigate(hash) {
  if (window.location.hash === hash) {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return;
  }
  window.location.hash = hash;
}

export function useNavigate() {
  return useCallback((hash) => navigate(hash), []);
}
