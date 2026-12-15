// Battle map — pure logic (no DOM, no network). Ported from js/map.js.
// Positions are stored in GRID SQUARES, not pixels, so changing the
// grid calibration moves the grid under the tokens instead of moving
// the tokens. A token's x/y may be fractional mid-drag and is snapped
// to whole squares on release.
// Reserved slots (fog / combat / templates / pings) exist in the shape
// from day one — carried through untouched, never used by this build.
//
// Intent recording: the original called the global recordMapIntent.
// Here every function that records takes an explicit `record` callback
// (the engine's recordMapIntent, or null to skip recording).

import { uid } from './util.js';

export const MAP_MAX_COORD = 200;
export const MAP_TOKEN_COLORS = ['#2e7d32', '#1565c0', '#8a2323', '#7b5e00', '#5e35b1', '#00695c', '#ad1457', '#37474f'];

export function emptyMapState() {
  return {
    version: 1, rev: 0, updatedAt: null, name: '',
    map: {
      image: null,
      grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true },
    },
    tokens: [],
    deletedTokens: [],
    ruler: null,
    dm: { visitorId: null, claimedAt: null },
    fog: { enabled: false, revealed: [] },
    combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false },
    templates: [],
    pings: [],
  };
}

export function tokenBounds(mapState, worldW, worldH) {
  const g = (mapState.map && mapState.map.grid) || {};
  const sizePx = g.sizePx || 40;
  const img = mapState.map && mapState.map.image;
  const w = worldW || (img && img.width) || 0;
  const h = worldH || (img && img.height) || 0;
  if (!w || !h) return { cols: MAP_MAX_COORD + 1, rows: MAP_MAX_COORD + 1 };
  return { cols: Math.max(1, Math.floor(w / sizePx)), rows: Math.max(1, Math.floor(h / sizePx)) };
}

export function clampTokenPos(x, y, size, mapState, worldW, worldH) {
  const b = tokenBounds(mapState, worldW, worldH);
  const s = Math.max(1, Math.min(4, Math.floor(+size || 1) || 1));
  return {
    x: Math.max(0, Math.min(Math.max(0, b.cols - s), Math.round(x))),
    y: Math.max(0, Math.min(Math.max(0, b.rows - s), Math.round(y))),
  };
}

export function sanitizeFogRevealed(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  list.slice(0, 100).forEach((r) => {
    if (!r || typeof r !== 'object' || !r.id) return;
    if (r.shape !== 'rect' && r.shape !== 'polygon') return;
    if (!Array.isArray(r.points)) return;
    const pts = r.points.slice(0, 64).map((p) => {
      if (!Array.isArray(p) || p.length < 2) return null;
      const x = +p[0], y = +p[1];
      if (!isFinite(x) || !isFinite(y)) return null;
      return [Math.max(0, Math.min(MAP_MAX_COORD, x)), Math.max(0, Math.min(MAP_MAX_COORD, y))];
    }).filter((p) => p !== null);
    if (r.shape === 'polygon' && pts.length < 3) return;
    if (r.shape === 'rect' && pts.length < 2) return;
    out.push({ id: String(r.id).slice(0, 80), shape: r.shape, points: pts });
  });
  return out;
}

export function sanitizeTemplates(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  list.slice(0, 50).forEach((t) => {
    if (!t || typeof t !== 'object' || !t.id) return;
    if (t.kind !== 'circle' && t.kind !== 'cone' && t.kind !== 'line') return;
    if (!t.origin || typeof t.origin !== 'object') return;
    const ox = +t.origin.x, oy = +t.origin.y;
    if (!isFinite(ox) || !isFinite(oy)) return;
    const size = +t.size;
    if (!isFinite(size) || size < 1 || size > 60) return;
    let rot = +t.rotation || 0;
    if (!isFinite(rot)) rot = 0;
    out.push({
      id: String(t.id).slice(0, 80), kind: t.kind,
      origin: { x: Math.max(0, Math.min(MAP_MAX_COORD, ox)), y: Math.max(0, Math.min(MAP_MAX_COORD, oy)) },
      size, rotation: Math.max(0, Math.min(360, rot)),
      color: String(t.color || '').slice(0, 32),
      by: t.by ? String(t.by).slice(0, 80) : null,
    });
  });
  return out;
}

export function sanitizePings(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  list.slice(0, 50).forEach((p) => {
    if (!p || typeof p !== 'object' || !p.id) return;
    const x = +p.x, y = +p.y;
    if (!isFinite(x) || !isFinite(y)) return;
    out.push({
      id: String(p.id).slice(0, 80),
      x: Math.max(0, Math.min(MAP_MAX_COORD, x)), y: Math.max(0, Math.min(MAP_MAX_COORD, y)),
      by: p.by ? String(p.by).slice(0, 80) : null,
      at: p.at ? String(p.at).slice(0, 64) : null,
      expiresAt: p.expiresAt ? String(p.expiresAt).slice(0, 64) : null,
    });
  });
  return out;
}

export function sanitizeMovedBy(m) {
  if (!m || typeof m !== 'object') return null;
  if (!m.visitorId && !m.at) return null;
  return {
    visitorId: m.visitorId ? String(m.visitorId).slice(0, 80) : null,
    at: m.at ? String(m.at).slice(0, 64) : null,
  };
}

// Mirrors the server's sanitizeAura (api/map.js) exactly, so a token
// shaped here and a token read back from the server compare equal.
export function sanitizeAura(a) {
  if (!a || typeof a !== 'object') return null;
  const radius = +a.radius;
  if (!isFinite(radius)) return null;
  return {
    name: String(a.name || '').slice(0, 80),
    radius: Math.max(5, Math.min(120, Math.round(radius))),
    enabled: !!a.enabled,
  };
}

export function ensureMapShape(m) {
  const d = emptyMapState();
  if (!m || typeof m !== 'object') return d;
  const out = d;
  out.rev = Math.max(0, +m.rev || 0);
  out.updatedAt = m.updatedAt || null;
  out.name = String(m.name || '').slice(0, 120);
  if (m.map && typeof m.map === 'object') {
    if (m.map.image && typeof m.map.image === 'object' && m.map.image.url) {
      out.map.image = {
        url: String(m.map.image.url),
        blobKey: m.map.image.blobKey ? String(m.map.image.blobKey) : null,
        width: Math.max(0, +m.map.image.width || 0),
        height: Math.max(0, +m.map.image.height || 0),
        bytes: Math.max(0, +m.map.image.bytes || 0),
        format: String(m.map.image.format || ''),
      };
    }
    if (m.map.grid && typeof m.map.grid === 'object') {
      const g = m.map.grid;
      out.map.grid = {
        sizePx: Math.max(5, Math.min(400, +g.sizePx || 40)),
        offsetX: Math.max(-2000, Math.min(2000, +g.offsetX || 0)),
        offsetY: Math.max(-2000, Math.min(2000, +g.offsetY || 0)),
        feetPerSquare: Math.max(1, Math.min(100, +g.feetPerSquare || 5)),
        visible: g.visible !== false,
      };
    }
  }
  if (Array.isArray(m.tokens)) {
    out.tokens = m.tokens.filter((t) => t && t.id && t.name).slice(0, 50).map((t) => {
      const size = Math.max(1, Math.min(4, Math.floor(+t.size || 1) || 1));
      const clamped = clampTokenPos(t.x, t.y, size, out, 0, 0);
      return {
        id: String(t.id), kind: t.kind === 'foe' ? 'foe' : 'character',
        charId: t.charId ? String(t.charId) : null, foeId: t.foeId ? String(t.foeId) : null,
        name: String(t.name),
        x: clamped.x,
        y: clamped.y,
        size,
        color: String(t.color || '#6b5f52'),
        initials: String(t.initials || '').slice(0, 3),
        ownerVisitorId: t.ownerVisitorId ? String(t.ownerVisitorId) : null,
        movedBy: sanitizeMovedBy(t.movedBy),
        hp: (t.hp && typeof t.hp === 'object') ? {
          current: Math.max(0, +t.hp.current || 0), max: Math.max(0, +t.hp.max || 0), temp: Math.max(0, +t.hp.temp || 0),
        } : { current: 0, max: 0, temp: 0 },
        ac: (t.ac === null || t.ac === undefined || t.ac === '') ? null : Math.max(0, +t.ac || 0),
        conditions: Array.isArray(t.conditions) ? t.conditions.slice(0, 20).map(String) : [],
        visible: t.visible !== false,
        aura: sanitizeAura(t.aura),
      };
    });
  }
  if (Array.isArray(m.deletedTokens)) {
    out.deletedTokens = m.deletedTokens.filter((c) => c).slice(0, 50).map(String);
  }
  if (m.fog && typeof m.fog === 'object') out.fog = { enabled: !!m.fog.enabled, revealed: sanitizeFogRevealed(m.fog.revealed) };
  if (m.combat && typeof m.combat === 'object') out.combat = {
    linked: !!m.combat.linked, encounterId: m.combat.encounterId ? String(m.combat.encounterId) : null,
    turnTokenId: m.combat.turnTokenId ? String(m.combat.turnTokenId) : null, showHpBars: !!m.combat.showHpBars,
  };
  if (Array.isArray(m.templates)) out.templates = sanitizeTemplates(m.templates);
  if (Array.isArray(m.pings)) out.pings = sanitizePings(m.pings);
  if (m.dm && typeof m.dm === 'object') out.dm = { visitorId: m.dm.visitorId ? String(m.dm.visitorId) : null, claimedAt: m.dm.claimedAt ? String(m.dm.claimedAt) : null };
  return out;
}

export function pxToSquares(px, py, grid) {
  return { x: (px - (grid.offsetX || 0)) / (grid.sizePx || 40), y: (py - (grid.offsetY || 0)) / (grid.sizePx || 40) };
}

export function squaresToPx(sx, sy, grid) {
  return { x: sx * (grid.sizePx || 40) + (grid.offsetX || 0), y: sy * (grid.sizePx || 40) + (grid.offsetY || 0) };
}

export function snapSquare(x, y) {
  return {
    x: Math.max(0, Math.min(MAP_MAX_COORD, Math.round(x))),
    y: Math.max(0, Math.min(MAP_MAX_COORD, Math.round(y))),
  };
}

export function calibrateFromDrag(x0, y0, x1, y1, squares) {
  const n = Math.max(1, +squares || 1);
  const dx = x1 - x0, dy = y1 - y0;
  const dist = Math.sqrt(dx * dx + dy * dy);
  if (dist < 5) return null;
  const sizePx = Math.abs(dx) >= Math.abs(dy) ? Math.abs(dx) / n : Math.abs(dy) / n;
  if (sizePx < 5 || sizePx > 400) return null;
  return { sizePx: Math.round(sizePx * 10) / 10, offsetX: Math.round(x0), offsetY: Math.round(y0) };
}

export function mapImageCheck(file) {
  if (!file) return { ok: false, error: 'No file chosen' };
  const type = String(file.type || '');
  const name = String(file.name || '');
  const okType = type === 'image/jpeg' || type === 'image/png' || type === 'image/webp'
    || /\.(jpe?g|png|webp)$/i.test(name);
  if (!okType) return { ok: false, error: 'That is not a JPG, PNG or WebP image' };
  if ((+file.size || 0) > 8 * 1024 * 1024) return { ok: false, error: 'That image is over 8 MB — shrink it first, or paste an image URL instead' };
  return { ok: true };
}

export function rulerFeet(from, to, grid) {
  const dx = (to.x - from.x), dy = (to.y - from.y);
  const squares = Math.sqrt(dx * dx + dy * dy);
  const feet = squares * (grid.feetPerSquare || 5);
  return Math.round(feet / 5) * 5;
}

export function tokenInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function tokenForCharacter(c, index) {
  return {
    id: 'tok-' + uid(), kind: 'character', charId: c.id, foeId: null,
    name: c.name, x: (index % 8) * 2, y: Math.floor(index / 8) * 2, size: 1,
    color: MAP_TOKEN_COLORS[index % MAP_TOKEN_COLORS.length],
    initials: tokenInitials(c.name),
    ownerVisitorId: null,
    movedBy: null,
    hp: { current: c.hp.current, max: c.hp.max, temp: c.hp.temp || 0 },
    ac: c.ac, conditions: (c.conditions || []).slice(), visible: true,
    aura: null,
  };
}

export function tokenByCharId(map, charId) {
  let found = null;
  (map.tokens || []).forEach((t) => { if (t.charId === charId) found = t; });
  return found;
}

export function tokenById(map, id) {
  let found = null;
  (map.tokens || []).forEach((t) => { if (t.id === id) found = t; });
  return found;
}

export function syncTokensWithParty(map, characters, record) {
  let changed = false;
  const ids = {};
  (characters || []).forEach((c) => { ids[c.id] = true; });
  if (Array.isArray(map.deletedTokens) && map.deletedTokens.length) {
    const kept = map.deletedTokens.filter((id) => ids[id]);
    if (kept.length !== map.deletedTokens.length) { map.deletedTokens = kept; changed = true; }
  }
  (characters || []).forEach((c, i) => {
    if ((map.deletedTokens || []).indexOf(c.id) !== -1) return;
    if (!tokenByCharId(map, c.id)) {
      const nt = tokenForCharacter(c, i);
      map.tokens.push(nt);
      if (typeof record === 'function') record({ op: 'addToken', token: nt });
      changed = true;
    }
  });
  return changed;
}

export function deleteToken(map, tokenId, record) {
  const t = tokenById(map, tokenId);
  if (!t) return false;
  map.tokens = (map.tokens || []).filter((x) => x.id !== tokenId);
  if (t.kind === 'character' && t.charId) {
    if (!Array.isArray(map.deletedTokens)) map.deletedTokens = [];
    if (map.deletedTokens.indexOf(t.charId) === -1) map.deletedTokens.push(t.charId);
  }
  if (typeof record === 'function') record({ op: 'deleteToken', tokenId });
  return true;
}

export function isTokenUnlinked(map, token, characters) {
  if (token.kind !== 'character' || !token.charId) return false;
  let found = false;
  (characters || []).forEach((c) => { if (c.id === token.charId) found = true; });
  return !found;
}

export function refreshTokenCopies(map, characters, record) {
  const byId = {};
  (characters || []).forEach((c) => { byId[c.id] = c; });
  (map.tokens || []).forEach((t) => {
    const c = t.charId ? byId[t.charId] : null;
    if (!c) return;
    t.hp = { current: c.hp.current, max: c.hp.max, temp: c.hp.temp || 0 };
    t.ac = c.ac;
    t.conditions = (c.conditions || []).slice();
    if (t.name !== c.name) {
      t.name = c.name;
      if (typeof record === 'function') record({ op: 'updateToken', tokenId: t.id, fields: { name: c.name } });
    }
  });
}

export function canDragToken(map, token, visitorId, isDm, characters) {
  if (!token) return false;
  if (isDm) return true;
  if (isTokenUnlinked(map, token, characters)) return false;
  if (!visitorId) return false;
  return token.ownerVisitorId === visitorId;
}

export function claimToken(map, charId, visitorId, record) {
  const t = tokenByCharId(map, charId);
  if (!t) return { ok: false, reason: 'no-token' };
  if (t.ownerVisitorId && t.ownerVisitorId !== visitorId) return { ok: false, reason: 'claimed', owner: t.ownerVisitorId };
  t.ownerVisitorId = visitorId;
  if (typeof record === 'function') record({ op: 'claimToken', tokenId: t.id, ownerVisitorId: visitorId });
  return { ok: true };
}

export function releaseToken(map, tokenId, record) {
  const t = tokenById(map, tokenId);
  if (!t) return false;
  const wasOwner = t.ownerVisitorId;
  t.ownerVisitorId = null;
  if (typeof record === 'function' && wasOwner) record({ op: 'releaseClaim', tokenId, ownerVisitorId: wasOwner });
  return true;
}

export function tokensOwnedBy(map, visitorId) {
  if (!visitorId) return [];
  return (map.tokens || []).filter((t) => t.ownerVisitorId === visitorId);
}

export function releaseTokensOwnedBy(map, visitorId, exceptCharId, record) {
  let released = 0;
  (map.tokens || []).forEach((t) => {
    if (t.ownerVisitorId === visitorId && t.charId !== exceptCharId) {
      t.ownerVisitorId = null; released++;
      if (typeof record === 'function') record({ op: 'releaseClaim', tokenId: t.id, ownerVisitorId: visitorId });
    }
  });
  return released;
}

export function mapSig(m) {
  const toks = (m.tokens || []).map((t) => [
    t.id, t.charId, t.name, t.x, t.y, t.size, t.ownerVisitorId,
    t.hp ? (t.hp.current + '/' + t.hp.max) : '', t.ac,
  ]);
  const img = m.map && m.map.image ? m.map.image.url : null;
  const g = (m.map && m.map.grid) || {};
  return JSON.stringify([m.name, img, g.sizePx, g.offsetX, g.offsetY, g.feetPerSquare, !!g.visible, toks, m.rev]);
}
