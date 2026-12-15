/* ============ Local storage keys ============ */
/* Every localStorage key the sheet uses, in one place, with one get/set
   helper pair. All reads and writes go through lsGet / lsSet (or the
   JSON variants), so a new feature adds one key here instead of another
   scattered try/catch. Key names and stored shapes are unchanged, so
   existing browsers' local data keeps working. */
export const STORAGE_KEYS = {
  party: "dnd-standalone-party-v1",
  combat: "dnd-combat-tracker-v1",
  fight: "dnd-fight-mode-v1",
  homebrew: "dnd-homebrew-v1",
  sheetTab: "dnd-sheet-tab-v1",
  quickbar: "dnd-quickbar-v1",
  sectionLocks: "dnd-section-locks-v1",
  /* Anonymous visitor logging (no identities): visitor is a random id
     this browser generated once; visitorSent is the UTC date the id
     was last reported, so an always-open tab reports at most once
     a day. Neither key holds anything personal. */
  visitor: "dnd-visitor-id-v1",
  visitorSent: "dnd-visitor-sent-v1",
  /* Battle map (see js/map.js, js/map-render.js, js/map-sync.js):
     map is the local fallback copy of map.json; mapIdentity is this
     browser's chosen character; mapDm is the local "I am the DM"
     toggle; mapView is this browser's pan/zoom (never synced). */
  map: "dnd-map-v1",
  mapIdentity: "dnd-map-identity-v1",
  mapDm: "dnd-map-dm-v1",
  mapView: "dnd-map-view-v1"
};
/* Aliases kept so the rest of the code can keep using the old names. */
export const STORE_KEY = STORAGE_KEYS.party;
export const COMBAT_KEY = STORAGE_KEYS.combat;
export const FIGHT_KEY = STORAGE_KEYS.fight;
export const HOMEBREW_KEY = STORAGE_KEYS.homebrew;
export function lsGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
export function lsSet(key, value) { try { localStorage.setItem(key, value); } catch (e) {} }
export function lsGetJSON(key) { var raw = lsGet(key); if (!raw) return null; try { return JSON.parse(raw); } catch (e) { return null; } }
export function lsSetJSON(key, value) { lsSet(key, JSON.stringify(value)); }
