// Map actions — the React equivalent of the action sites in
// js/map.js + js/map-render.js. Every function takes the engine
// first and mirrors the vanilla intent recording exactly (see
// specs/map.md §2.7): the intent is recorded FIRST, and when the
// record is dropped the local mutation is NOT applied, so the sheet
// never shows state the cloud does not hold. Ruler / move-distance
// toggles are local UI state and live in MapView, not here.
//
// The engine owns the map doc, the intent queue, the flush and the
// adopt/merge; these actions only mutate the doc through mapLogic
// and call engine.mapMutate() (local persist + queued flush).

import { postJson } from '../lib/sync/api.js';
import { mapTokenKey } from '../lib/sync/sync-diff.js';
import {
  emptyMapState,
  tokenByCharId,
  tokenById,
  syncTokensWithParty,
  deleteToken,
  refreshTokenCopies,
  canDragToken,
  claimToken,
  releaseToken,
  releaseTokensOwnedBy,
  snapSquare,
  clampTokenPos,
  calibrateFromDrag,
  mapImageCheck,
  sanitizeAura,
} from '../lib/mapLogic.js';

// Record a map intent through the engine. For addToken, record the
// canonical mapTokenKey form, exactly as vanilla did
// (js/map.js: `mapTokenKey(nt)` with a raw fallback).
function record(engine, op) {
  if (op && op.op === 'addToken' && op.token) {
    return engine.recordMapIntent({ op: 'addToken', token: mapTokenKey(op.token) });
  }
  return engine.recordMapIntent(op);
}

// ---- Tokens: move / claim / release / delete ----------------------

// Drag release: snap to a whole square, clamp the footprint onto
// the map, record who moved it, and save. The movedBy is carried in
// the intent, never re-read from the token at flush time. Returns
// false when the token does not exist or this browser may not move
// it (the component checks first; this is the backstop).
export function moveToken(engine, tokenId, x, y, worldW, worldH) {
  const t = tokenById(engine.map, tokenId);
  if (!t) return false;
  if (!canDragToken(engine.map, t, engine.mapVisitorId(), engine.isMapDm(), engine.party.characters)) return false;
  const snapped = snapSquare(x, y);
  const clamped = clampTokenPos(snapped.x, snapped.y, t.size, engine.map, worldW, worldH);
  t.x = clamped.x;
  t.y = clamped.y;
  t.movedBy = { visitorId: engine.mapVisitorId(), at: new Date().toISOString() };
  engine.recordMapIntent({ op: 'moveToken', tokenId: t.id, x: t.x, y: t.y, movedBy: t.movedBy });
  engine.mapMutate();
  return true;
}

// Claim the character's token from the picker. First claim wins.
// On success, releases any other token this browser held (DM
// excepted — one character per browser) and stores the identity.
// Returns {ok:true} or {ok:false, reason:'claimed'|'no-token'}.
export function claimCharacter(engine, charId) {
  const vid = engine.mapVisitorId();
  if (!vid) return { ok: false, reason: 'no-visitor' };
  const res = claimToken(engine.map, charId, vid, (op) => record(engine, op));
  if (!res.ok) return res;
  const ch = engine.activeChar(charId);
  if (!engine.isMapDm()) releaseTokensOwnedBy(engine.map, vid, charId, (op) => record(engine, op));
  engine.setMapIdentity({ charId, name: ch ? ch.name : '', chosenAt: new Date().toISOString() });
  engine.mapMutate();
  engine.showToast('You are ' + (ch ? ch.name : charId), '—', 'Drag their token to move it', '');
  return { ok: true };
}

// Deliberate take-over from another browser: the claim op carries
// force:true, so an ordinary first claim can never steal a claim on
// rebase. Mirrors vanilla mapTakeover: the intent is recorded and
// the local mutation follows unconditionally.
export function takeOverCharacter(engine, charId) {
  const t = tokenByCharId(engine.map, charId);
  if (!t) return false;
  const vid = engine.mapVisitorId();
  if (!vid) return false;
  engine.recordMapIntent({ op: 'claimToken', tokenId: t.id, ownerVisitorId: vid, force: true });
  t.ownerVisitorId = vid;
  if (!engine.isMapDm()) releaseTokensOwnedBy(engine.map, vid, charId, (op) => record(engine, op));
  const ch = engine.activeChar(charId);
  engine.setMapIdentity({ charId, name: ch ? ch.name : t.name, chosenAt: new Date().toISOString() });
  engine.mapMutate();
  engine.showToast('You are ' + (ch ? ch.name : t.name), '—', 'Drag their token to move it', '');
  return true;
}

// "Play a different character": release the old claim (only if this
// browser owns it), then clear the stored identity.
export function unclaimCharacter(engine) {
  const ident = engine.mapIdentity();
  if (ident && ident.charId) {
    const t = tokenByCharId(engine.map, ident.charId);
    if (t && t.ownerVisitorId === engine.mapVisitorId()) {
      engine.recordMapIntent({ op: 'releaseClaim', tokenId: t.id, ownerVisitorId: engine.mapVisitorId() });
      t.ownerVisitorId = null;
      engine.mapMutate();
    }
  }
  engine.setMapIdentity(null);
}

// DM claims panel: release any claim. Returns false when there is
// no such token; true otherwise (even when it was already unowned,
// in which case nothing is recorded — the server requires a
// non-empty owner).
export function releaseTokenClaim(engine, tokenId) {
  if (!releaseToken(engine.map, tokenId, (op) => record(engine, op))) return false;
  engine.mapMutate();
  return true;
}

// DM per-token delete (confirm handled by the component). The
// charId is tombstoned in deletedTokens so the token does not come
// back on the next open; "Refresh tokens from party" is the undo.
export function deleteTokenById(engine, tokenId) {
  if (!deleteToken(engine.map, tokenId, (op) => record(engine, op))) return false;
  engine.mapMutate();
  return true;
}

// Create the missing tokens for the party (open-map / party-load
// path). Gated on mapInitDone by the caller — before the first
// successful server read this browser does not know which tokens
// already exist. Returns true when a token was created.
export function syncMapTokens(engine) {
  const changed = syncTokensWithParty(engine.map, engine.party.characters, (op) => record(engine, op));
  if (changed) engine.mapMutate();
  return changed;
}

// Refresh the display-only hp/ac/conditions copies from the party,
// and record an updateToken {name} once per rename. The party is
// the only place these are edited; the map never writes them back.
export function refreshTokenCopiesFor(engine) {
  refreshTokenCopies(engine.map, engine.party.characters, (op) => record(engine, op));
}

// DM "Refresh tokens from party": clearing deletedTokens brings back
// any token a player deliberately deleted. The clearDeletedTokens
// intent is recorded BEFORE the token creations — the server rejects
// an addToken for a tombstoned charId, so the clear must precede the
// adds in the batch.
export function refreshTokens(engine) {
  const hadDeleted = (engine.map.deletedTokens || []).length;
  if (hadDeleted) engine.recordMapIntent({ op: 'clearDeletedTokens' });
  engine.map.deletedTokens = [];
  const changed = syncTokensWithParty(engine.map, engine.party.characters, (op) => record(engine, op));
  refreshTokenCopies(engine.map, engine.party.characters, (op) => record(engine, op));
  if (changed || hadDeleted) engine.mapMutate();
  engine.showToast('Tokens refreshed', '—', 'Every party character has a token now', '');
  return changed || hadDeleted;
}

// ---- Map name / grid ------------------------------------------------

export function setMapName(engine, name) {
  const next = String(name || '').slice(0, 120);
  if (next === engine.map.name) return false;
  engine.map.name = next;
  engine.recordMapIntent({ op: 'setName', name: next });
  engine.mapMutate();
  return true;
}

const GRID_FIELD_SPECS = {
  sizePx: { min: 5, max: 400, fallback: 40 },
  offsetX: { min: -2000, max: 2000, fallback: 0 },
  offsetY: { min: -2000, max: 2000, fallback: 0 },
  feetPerSquare: { min: 1, max: 100, fallback: 5 },
};

// One grid number edited (DM setup panel): clamp to its range,
// assign, record the whole grid, save. Returns false for an unknown
// field or an unchanged value.
export function setGridField(engine, field, value) {
  const spec = GRID_FIELD_SPECS[field];
  if (!spec) return false;
  const v = Math.max(spec.min, Math.min(spec.max, +value || spec.fallback));
  if (engine.map.map.grid[field] === v) return false;
  engine.map.map.grid[field] = v;
  engine.recordMapIntent({ op: 'setGrid', grid: engine.map.map.grid });
  engine.mapMutate();
  return true;
}

// Grid toggle: records the whole grid, not just `visible`.
export function toggleGrid(engine) {
  engine.map.map.grid.visible = !engine.map.map.grid.visible;
  engine.recordMapIntent({ op: 'setGrid', grid: engine.map.map.grid });
  engine.mapMutate();
  return engine.map.map.grid.visible;
}

// Grid calibrated by drag (DM). The offset snaps to the drag start,
// so the grid lines up on the point the DM started dragging from.
// Returns {ok:true, sizePx} or {ok:false} when the drag was too
// short to measure.
export function calibrateGrid(engine, drag, squares) {
  if (!drag) return { ok: false };
  const cal = calibrateFromDrag(drag.x0, drag.y0, drag.x1, drag.y1, squares);
  if (!cal) return { ok: false };
  engine.map.map.grid.sizePx = cal.sizePx;
  engine.map.map.grid.offsetX = cal.offsetX;
  engine.map.map.grid.offsetY = cal.offsetY;
  engine.recordMapIntent({ op: 'setGrid', grid: engine.map.map.grid });
  engine.mapMutate();
  return { ok: true, sizePx: cal.sizePx };
}

// ---- DM toggle / identity -------------------------------------------

// "I am the DM" is a local toggle, not a server role. Turning it ON
// also writes the shared map.dm (a soft record of who last acted as
// DM) and records setDm — but only when the stored DM differs.
// Turning it OFF touches localStorage only and records nothing.
export function toggleDm(engine, on) {
  engine.setMapDmLocal(!!on);
  if (on) {
    const v = engine.mapVisitorId();
    if (v && (!engine.map.dm || engine.map.dm.visitorId !== v)) {
      engine.map.dm = { visitorId: v, claimedAt: new Date().toISOString() };
      engine.recordMapIntent({ op: 'setDm', dm: engine.map.dm });
      engine.mapMutate();
    }
  }
  return !!on;
}

export function setMapIdentity(engine, charId, name) {
  if (!charId) {
    engine.setMapIdentity(null);
    return;
  }
  engine.setMapIdentity({ charId, name: name || '', chosenAt: new Date().toISOString() });
}

// ---- Auras (issue #23, synced, one per token) ------------------------

// Set (or create) a token's aura. The value is sanitised exactly
// the way the server sanitises it, so the local token and the
// adopted server doc agree and the updateToken intent prunes
// cleanly. Record FIRST: a dropped intent leaves the token
// untouched. A non-numeric radius keeps the current radius.
// Returns false when the token does not exist or the intent was
// dropped.
export function setAura(engine, tokenId, partial) {
  const t = tokenById(engine.map, tokenId);
  if (!t) return false;
  const cur = t.aura || { name: '', radius: 10, enabled: true };
  let r = (partial && partial.radius !== undefined) ? +partial.radius : cur.radius;
  if (!isFinite(r)) r = cur.radius;
  const next = sanitizeAura({
    name: (partial && partial.name !== undefined) ? partial.name : cur.name || '',
    radius: r,
    enabled: (partial && partial.enabled !== undefined) ? !!partial.enabled : !!cur.enabled,
  });
  if (!engine.recordMapIntent({ op: 'updateToken', tokenId, fields: { aura: next } })) return false;
  t.aura = next;
  engine.mapMutate();
  return true;
}

// Remove a token's aura. Record first; a dropped intent leaves the
// token untouched.
export function clearAura(engine, tokenId) {
  const t = tokenById(engine.map, tokenId);
  if (!t || !t.aura) return false;
  if (!engine.recordMapIntent({ op: 'updateToken', tokenId, fields: { aura: null } })) return false;
  t.aura = null;
  engine.mapMutate();
  return true;
}

// ---- Delete map (DM) --------------------------------------------------

// Recorded from the OLD map, before it is replaced — a deleteToken
// per token, then the image / grid / name / DM clears, in the same
// order the diff would have produced them.
export function deleteMap(engine) {
  const oldMap = engine.map;
  const oldKey = oldMap.map.image && oldMap.map.image.blobKey;
  if (oldKey) deleteMapImageBlob(oldKey);
  const fresh = emptyMapState();
  (oldMap.tokens || []).forEach((tok) => {
    engine.recordMapIntent({ op: 'deleteToken', tokenId: tok.id });
  });
  engine.recordMapIntent({ op: 'setImage', image: null });
  engine.recordMapIntent({ op: 'setGrid', grid: fresh.map.grid });
  engine.recordMapIntent({ op: 'setName', name: '' });
  engine.recordMapIntent({ op: 'setDm', dm: fresh.dm });
  if ((oldMap.deletedTokens || []).length) engine.recordMapIntent({ op: 'clearDeletedTokens' });
  engine.map = fresh;
  engine.mapMutate();
}

// ---- Map image: upload / paste URL ------------------------------------

// Delete an uploaded blob (fire-and-forget; errors swallowed — a
// failed delete must never block the map change).
export function deleteMapImageBlob(blobKey) {
  if (!blobKey) return Promise.resolve();
  return postJson('/api/map-image', { action: 'delete', blobKey }).catch(() => {});
}

function uploadDataUrl(dataUrl, width, height) {
  return postJson('/api/map-image', { action: 'upload', dataUrl, width, height }).then((res) => res.j);
}

// Downscale in the browser when the image is bigger than the
// recommended size (3000 px long edge) or the data URL is large:
// a 12 MB phone photo becomes a ~2 MB map instead of an error.
// Any failure falls through with the original data URL.
function maybeDownscale(dataUrl, width, height) {
  const big = width > 3000 || height > 3000 || dataUrl.length > 2600000;
  if (!big || typeof document === 'undefined' || typeof Image === 'undefined') {
    return Promise.resolve([dataUrl, width, height]);
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, 3000 / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement('canvas');
        if (!canvas || typeof canvas.getContext !== 'function') { resolve([dataUrl, width, height]); return; }
        canvas.width = Math.round(img.naturalWidth * scale);
        canvas.height = Math.round(img.naturalHeight * scale);
        const ctx = canvas.getContext('2d');
        if (!ctx) { resolve([dataUrl, width, height]); return; }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve([canvas.toDataURL('image/jpeg', 0.85), canvas.width, canvas.height]);
      } catch (e) {
        resolve([dataUrl, width, height]);
      }
    };
    img.onerror = () => resolve([dataUrl, width, height]);
    img.src = dataUrl;
  });
}

// Finish an upload: POST the data URL, then record setImage FIRST —
// a dropped intent deletes the just-uploaded blob (so it does not
// leave an orphan) and makes no local change. The old blob is
// deleted only after the new image is recorded and set, so a failed
// upload never orphans the old image.
function finishUpload(engine, dataUrl, width, height) {
  const oldKey = engine.map.map.image && engine.map.map.image.blobKey;
  return uploadDataUrl(dataUrl, width, height).then((j) => {
    if (!j || !j.ok) {
      engine.showToast('Map image', '—', (j && (j.detail || j.error)) || 'Upload failed', '');
      return { ok: false };
    }
    const img = {
      url: j.url, blobKey: j.blobKey,
      width: j.width || width, height: j.height || height,
      bytes: j.bytes || 0, format: j.format || '',
    };
    if (!engine.recordMapIntent({ op: 'setImage', image: img })) {
      if (j.blobKey) deleteMapImageBlob(j.blobKey);
      engine.showToast('Map image', '—', "Upload saved but the map couldn't be updated — try again", '');
      return { ok: false };
    }
    if (oldKey) deleteMapImageBlob(oldKey);
    engine.map.map.image = img;
    engine.mapMutate();
    engine.showToast('Map image uploaded', '—', 'The whole party can see it now', '');
    return { ok: true, width: img.width, height: img.height };
  }).catch(() => {
    engine.showToast('Map image', '—', 'Upload failed — check your connection and try again', '');
    return { ok: false };
  });
}

// Upload a map image file (DM). Client pre-check is mapImageCheck
// (type + 8 MB); the server re-validates from the magic bytes.
// Returns a Promise resolving to {ok:true, width, height} or
// {ok:false}.
export function uploadMapImage(engine, file) {
  const check = mapImageCheck(file);
  if (!check.ok) {
    engine.showToast('Map image', '—', check.error, '');
    return Promise.resolve({ ok: false });
  }
  if (typeof FileReader === 'undefined') {
    engine.showToast('Map image', '—', 'This browser cannot read the file — paste an image URL instead', '');
    return Promise.resolve({ ok: false });
  }
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result;
      if (typeof Image === 'undefined') {
        finishUpload(engine, dataUrl, 0, 0).then(resolve);
        return;
      }
      const probe = new Image();
      probe.onload = () => {
        maybeDownscale(dataUrl, probe.naturalWidth, probe.naturalHeight).then(([out, w, h]) => {
          finishUpload(engine, out, w, h).then(resolve);
        });
      };
      probe.onerror = () => { finishUpload(engine, dataUrl, 0, 0).then(resolve); };
      probe.src = dataUrl;
    };
    reader.onerror = () => {
      engine.showToast('Map image', '—', "Couldn't read that file", '');
      resolve({ ok: false });
    };
    reader.readAsDataURL(file);
  });
}

// Paste an image URL (DM). Two guards: a link that plainly is not
// an image (.html, .pdf, …) is rejected before probing, and the link
// is PROBED in this browser before the party is told it is set — a
// 404 earns an error, never a false success toast. Returns a Promise
// resolving to true when the image was set.
export function setMapImageUrl(engine, url) {
  const trimmed = String(url || '').trim();
  if (!/^https:\/\//.test(trimmed)) {
    engine.showToast('Image URL', '—', 'Paste a full https:// image link', '');
    return Promise.resolve(false);
  }
  const path = trimmed.split(/[?#]/)[0];
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  const knownExts = ['jpg', 'jpeg', 'png', 'webp', 'gif'];
  if (path.lastIndexOf('.') > path.lastIndexOf('/') && knownExts.indexOf(ext) === -1) {
    engine.showToast('Image URL', '—', "That link doesn't look like a direct image link — it ends in ." + ext + '. Paste a JPG, PNG or WebP link.', '');
    return Promise.resolve(false);
  }
  const set = (width, height) => {
    const oldKey = engine.map.map.image && engine.map.map.image.blobKey;
    const img = { url: trimmed, blobKey: null, width: width || 0, height: height || 0, bytes: 0, format: '' };
    if (!engine.recordMapIntent({ op: 'setImage', image: img })) {
      engine.showToast('Image URL', '—', "That link isn't a usable image URL — check for spaces, and use a full https:// link.", '');
      return false;
    }
    if (oldKey) deleteMapImageBlob(oldKey);
    engine.map.map.image = img;
    engine.mapMutate();
    engine.showToast('Map image set', '—', 'The whole party can see it now', '');
    return true;
  };
  if (typeof Image !== 'undefined') {
    return new Promise((resolve) => {
      const probe = new Image();
      probe.onload = () => resolve(set(probe.naturalWidth, probe.naturalHeight));
      probe.onerror = () => {
        engine.showToast('Image URL', '—', "That link couldn't be loaded as an image — check it is a direct image link (JPG, PNG or WebP) and the site allows it to be embedded", '');
        resolve(false);
      };
      probe.src = trimmed;
    });
  }
  return Promise.resolve(set(0, 0));
}
