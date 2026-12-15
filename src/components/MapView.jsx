// Battle map — the React equivalent of js/map-render.js (DOM +
// pointer handling) over the map store in the sync engine
// (js/map-sync.js) and the pure logic in lib/mapLogic.js
// (js/map.js).
//
// What React changes: renderMap()'s innerHTML rebuild + re-wire by
// id becomes JSX + onClick/onChange handlers; the token/ruler/grid
// are declarative functions of the engine doc, the party and local
// view toggles. What it does not change: positions are stored in
// grid squares, intents are recorded first (see actions/map.js),
// the poll transport is the only sync (no live dragging), and the
// ruler / move-distance rings are local only, never synced.
//
// Drag state lives in a component ref, NOT in the engine and NOT in
// React state: a poll adopt mid-drag replaces the token object, but
// the dragged token keeps rendering from the drag ref's live
// position, and the release re-looks the token up by id and records
// the snapped moveToken on top of the newest shared state. Pan/zoom
// are applied imperatively to the world element (a state update per
// pointermove would re-render the whole tree).
//
// Deliberate deviations from vanilla (spec §7.6): a calibration
// pointerup does NOT re-render (vanilla rebuilt the whole view
// twice per calibration pointerup, and kept a zero-length drag with
// no visual feedback). The drag still survives in its ref until
// Apply / Cancel / toggle, exactly as vanilla kept it — but a poll
// adopt is no longer stashed behind it: the React engine has no
// mapPendingRemote, the adopt lands and the calibration drag is
// unaffected, so there is nothing to flush when calibration ends.
//
// Fog / combat / templates / pings are reserved shapes only: the
// engine preserves them through adopt/save, nothing renders them
// (spec §9.5). There is no live-transport status line: the React
// app has no realtime module (Ably live dragging was never built),
// so only the map sync status line renders.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { engine, useEngine } from '../state/store.js';
import { useModal } from './Modal.jsx';
import { navigate } from '../hooks/useHashRoute.js';
import { STORAGE_KEYS, lsGetJSON, lsSetJSON } from '../lib/storage.js';
import {
  tokenByCharId,
  tokenById,
  isTokenUnlinked,
  canDragToken,
  pxToSquares,
  squaresToPx,
  snapSquare,
  rulerFeet,
} from '../lib/mapLogic.js';
import * as mapActions from '../actions/map.js';

// ---- Pan/zoom view state (per browser, localStorage, never synced) ----

// Clamp a view so the map can never be lost off-screen: while the
// world is bigger than the canvas, the pan may range from (canvas -
// world) to 0; while it is smaller, the world is centred. Applied
// both on save and on read, so a stale stored view is corrected.
function clampView(v, rect, world) {
  const z = v.zoom || 1;
  const w = world.w * z, h = world.h * z;
  const cw = (rect && rect.width) || world.w;
  const ch = (rect && rect.height) || world.h;
  const out = { zoom: z, panX: +v.panX || 0, panY: +v.panY || 0 };
  if (w >= cw) out.panX = Math.max(cw - w, Math.min(0, out.panX));
  else out.panX = (cw - w) / 2;
  if (h >= ch) out.panY = Math.max(ch - h, Math.min(0, out.panY));
  else out.panY = (ch - h) / 2;
  return out;
}

function readViewState() {
  const v = lsGetJSON(STORAGE_KEYS.mapView);
  const out = (v && typeof v === 'object')
    ? { zoom: Math.max(0.4, Math.min(3, +v.zoom || 1)), panX: +v.panX || 0, panY: +v.panY || 0 }
    : { zoom: 1, panX: 0, panY: 0 };
  return clampView(out, null, { w: 1200, h: 900 });
}

// ---- A text/number input that commits on blur (or Enter), like the
// vanilla `change` handlers: typing is never interrupted by a poll
// re-render, and a remote value only overwrites the draft while the
// input is not focused.
function MapField({ label, value, type, min, max, step, style, placeholder, onCommit }) {
  const [draft, setDraft] = useState(String(value ?? ''));
  const inputRef = useRef(null);
  useEffect(() => {
    if (typeof document !== 'undefined' && document.activeElement !== inputRef.current) {
      setDraft(String(value ?? ''));
    }
  }, [value]);
  const commit = () => {
    const v = inputRef.current ? inputRef.current.value : draft;
    onCommit(v);
  };
  return (
    <label className="small-txt">{label}{' '}
      <input
        ref={inputRef}
        type={type || 'text'}
        value={draft}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        style={style}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      />
    </label>
  );
}

// ---- One token's aura editor (DM only, in the Token claims panel) ----
function AuraRow({ t }) {
  const a = t.aura || null;
  const auraName = a ? a.name : '';
  const auraRadius = a ? a.radius : 10;
  const [nameDraft, setNameDraft] = useState(auraName);
  const [radiusDraft, setRadiusDraft] = useState(String(auraRadius));
  const nameRef = useRef(null);
  const radiusRef = useRef(null);
  useEffect(() => {
    if (typeof document !== 'undefined' && document.activeElement !== nameRef.current) setNameDraft(auraName);
  }, [auraName]);
  useEffect(() => {
    if (typeof document !== 'undefined' && document.activeElement !== radiusRef.current) setRadiusDraft(String(auraRadius));
  }, [auraRadius]);
  const commitName = () => {
    const v = nameRef.current ? nameRef.current.value : nameDraft;
    // A dropped intent leaves the token untouched; reset the draft
    // to the stored value so the input does not lie.
    if (!mapActions.setAura(engine, t.id, { name: String(v || '') })) setNameDraft(auraName);
  };
  const commitRadius = () => {
    const raw = radiusRef.current ? radiusRef.current.value : radiusDraft;
    // An emptied radius input leaves the stored radius alone (the
    // input re-renders with it); a non-number does the same via the
    // isFinite guard in setAura.
    if (String(raw || '').trim() === '') { setRadiusDraft(String(auraRadius)); return; }
    if (!mapActions.setAura(engine, t.id, { radius: +raw })) setRadiusDraft(String(auraRadius));
  };
  return (
    <div className="map-aura-row">
      <span className="small-txt">Aura</span>
      <input
        ref={nameRef}
        value={nameDraft}
        placeholder="e.g. Aura of Protection"
        style={{ flex: 2, minWidth: 140 }}
        onChange={(e) => setNameDraft(e.target.value)}
        onBlur={commitName}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      />
      <label className="small-txt">
        <input
          ref={radiusRef}
          type="number"
          min="5"
          max="120"
          step="5"
          value={radiusDraft}
          style={{ maxWidth: 64 }}
          onChange={(e) => setRadiusDraft(e.target.value)}
          onBlur={commitRadius}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
        /> ft
      </label>
      <label className="small-txt">
        <input
          type="checkbox"
          checked={!!(a && a.enabled)}
          onChange={(e) => { mapActions.setAura(engine, t.id, { enabled: !!e.target.checked }); }}
        /> Show
      </label>
      {a ? <button className="small" onClick={() => mapActions.clearAura(engine, t.id)}>✕ Remove</button> : null}
    </div>
  );
}

// ---- One token on the map ----
function MapToken({ t, map, characters, isDm, vid, moveRingOn, dragRef, setTokenEl, onTokenPointerDown, onTokenPointerMove, onTokenPointerUp, onTokenPointerCancel }) {
  const g = map.map.grid;
  const px = g.sizePx || 40;
  // Mid-drag, the position comes from the drag ref, not the engine
  // doc: an adopt landing mid-drag must not yank the token.
  const drag = dragRef.current;
  const pos = drag && drag.tokenId === t.id ? { x: drag.liveX, y: drag.liveY } : { x: t.x, y: t.y };
  const p = squaresToPx(pos.x, pos.y, g);
  const sizePx = Math.max(1, t.size || 1) * px;
  const unlinked = isTokenUnlinked(map, t, characters);
  const mine = !unlinked && vid && t.ownerVisitorId === vid;
  const locked = !canDragToken(map, t, vid, isDm, characters);
  const ch = t.charId ? characters.find((c) => c.id === t.charId) || null : null;
  // Display HP/AC come from the live party, not the token's stored
  // copies (the party is the only place they are edited); the stored
  // copies are the fallback for unlinked tokens.
  const hp = ch ? ch.hp : t.hp;
  const ac = ch ? ch.ac : t.ac;
  const title = t.name + (unlinked ? ' — unlinked (character not in the party)' : '') +
    (hp && hp.max ? ' · HP ' + hp.current + '/' + hp.max : '') +
    (ac !== null && ac !== undefined ? ' · AC ' + ac : '') +
    (t.aura && t.aura.enabled ? ' · Aura' + (t.aura.name ? ': ' + t.aura.name : '') + ' (' + t.aura.radius + ' ft)' : '') +
    (t.movedBy && t.movedBy.visitorId ? ' · last moved by ' + (t.movedBy.visitorId === vid ? 'you' : 'another browser') : '') +
    (locked ? ' · locked — ' + (unlinked ? 'only the DM can move it' : 'played on another browser') : mine ? ' · your token' : '');
  let auraRing = null;
  if (t.aura && t.aura.enabled && t.aura.radius > 0) {
    const rPx = (t.aura.radius / (g.feetPerSquare || 5)) * px;
    const d = Math.round(rPx * 2);
    auraRing = <div className="map-aura-ring" style={{ width: d, height: d, borderColor: t.color }} />;
  }
  // Move-distance ring (issue #26): only your own tokens, from the
  // linked character's speed. Local only, like the ruler. Dashed
  // blue, so it never reads as an aura (solid, token colour).
  let moveRing = null;
  if (moveRingOn && mine) {
    const sp = ch ? +ch.speed : 0;
    if (isFinite(sp) && sp > 0) {
      const mPx = (sp / (g.feetPerSquare || 5)) * px;
      const md = Math.round(mPx * 2);
      moveRing = <div className="map-move-ring" style={{ width: md, height: md, borderColor: '#1976d2' }} />;
    }
  }
  return (
    <div
      ref={setTokenEl(t.id)}
      className={'map-token' + (locked ? ' locked' : '') + (mine ? ' mine' : '') + (unlinked ? ' unlinked' : '')}
      data-maptoken={t.id}
      style={{ left: p.x, top: p.y, width: sizePx, height: sizePx, background: t.color }}
      title={title}
      onPointerDown={(e) => onTokenPointerDown(e, t)}
      onPointerMove={(e) => onTokenPointerMove(e, t)}
      onPointerUp={(e) => onTokenPointerUp(e, t)}
      onPointerCancel={(e) => onTokenPointerCancel(e, t)}
    >
      {auraRing}
      {moveRing}
      <span className="map-token-initials">{t.initials || '?'}</span>
      {unlinked ? <span className="map-token-tag">unlinked</span> : locked ? <span className="map-token-tag">🔒</span> : null}
    </div>
  );
}

export default function MapView() {
  const eng = useEngine();
  const { confirm } = useModal();
  const map = eng.map;
  const characters = eng.party.characters || [];
  const isDm = eng.isMapDm();
  const vid = eng.mapVisitorId();
  const ident = eng.mapIdentity();
  const grid = map.map.grid;
  const img = map.map.image;

  // Local view toggles — local only, never synced, never persisted.
  const [rulerOn, setRulerOn] = useState(false);
  const [rulerFrom, setRulerFrom] = useState(null);
  const [rulerTo, setRulerTo] = useState(null);
  const [moveRingOn, setMoveRingOn] = useState(false);
  const [calibrating, setCalibrating] = useState(false);
  const [calSquares, setCalSquares] = useState('10');
  const [zoomPct, setZoomPct] = useState(() => Math.round(readViewState().zoom * 100));

  // World size: the image's stored dimensions when known, else the
  // size the <img> actually loaded at, else the 1200x900 fallback.
  const imgDims = img && img.width && img.height ? { w: img.width, h: img.height } : null;
  const [loadedSize, setLoadedSize] = useState(null);
  const worldSize = imgDims || loadedSize || { w: 1200, h: 900 };
  const imgUrl = img ? img.url : null;

  // Identity picker selection (local draft until claimed).
  const identityCharId = ident ? ident.charId : null;
  const [pickedId, setPickedId] = useState(() => identityCharId || '');
  useEffect(() => { setPickedId(identityCharId || ''); }, [identityCharId]);

  // Imperative refs: drag / pan / calibration state, element handles,
  // the view-state mirror, and the once-per-URL broken-image guard.
  const canvasRef = useRef(null);
  const worldRef = useRef(null);
  const fileInputRef = useRef(null);
  const imageUrlRef = useRef(null);
  const tokenElsRef = useRef(new Map());
  const dragRef = useRef(null);
  const panRef = useRef(null);
  const calDragRef = useRef(null);
  const failedUrlRef = useRef(null);
  const viewRef = useRef(readViewState());
  const worldSizeRef = useRef(worldSize);

  useEffect(() => { worldSizeRef.current = worldSize; }, [worldSize]);
  useEffect(() => { setLoadedSize(null); }, [imgUrl]);

  const setTokenEl = useCallback((id) => (el) => {
    if (el) tokenElsRef.current.set(id, el);
    else tokenElsRef.current.delete(id);
  }, []);

  // ---- Coordinate conversion (one conversion for tokens, ruler and
  // drops alike, through the grid) ----
  const canvasRect = () => {
    const c = canvasRef.current;
    if (c && typeof c.getBoundingClientRect === 'function') {
      try {
        const r = c.getBoundingClientRect();
        if (r && typeof r.left === 'number') return r;
      } catch (e) { /* ignore */ }
    }
    return { left: 0, top: 0, width: worldSizeRef.current.w, height: worldSizeRef.current.h };
  };
  const saveViewState = (v) => {
    const clamped = clampView(v, canvasRect(), worldSizeRef.current);
    viewRef.current = clamped;
    lsSetJSON(STORAGE_KEYS.mapView, clamped);
  };
  const applyTransform = () => {
    const w = worldRef.current;
    if (!w) return;
    const v = viewRef.current;
    w.style.transform = 'translate(' + v.panX + 'px,' + v.panY + 'px) scale(' + v.zoom + ')';
  };
  const eventToImagePx = useCallback((e) => {
    const r = canvasRect();
    const v = viewRef.current;
    return { x: (e.clientX - r.left - v.panX) / v.zoom, y: (e.clientY - r.top - v.panY) / v.zoom };
  }, []);
  const eventToSquares = useCallback((e) => {
    const p = eventToImagePx(e);
    return pxToSquares(p.x, p.y, engine.map.map.grid);
  }, [eventToImagePx]);

  // ---- Token dragging (ref state; the window handlers are the safety
  // net for the moment a re-render detaches the element under the
  // pointer, or the pointer leaves the canvas mid-drag) ----
  const dragMove = useCallback((e) => {
    const drag = dragRef.current;
    if (!drag) return;
    const t = tokenById(engine.map, drag.tokenId);
    if (!t) return;
    const sq = eventToSquares(e);
    const nx = sq.x - drag.grabDX, ny = sq.y - drag.grabDY;
    if (Math.abs(nx - t.x) > 0.05 || Math.abs(ny - t.y) > 0.05) drag.moved = true;
    // Fractional, this screen only — nothing syncs until release.
    t.x = nx; t.y = ny;
    drag.liveX = nx; drag.liveY = ny;
    const el = tokenElsRef.current.get(t.id);
    if (el) {
      const p = squaresToPx(nx, ny, engine.map.map.grid);
      el.style.left = p.x + 'px';
      el.style.top = p.y + 'px';
    }
  }, [eventToSquares]);

  const dragEnd = useCallback(() => {
    const drag = dragRef.current;
    if (!drag) return;
    const tokenId = drag.tokenId;
    const wasMoved = drag.moved;
    const t = tokenById(engine.map, tokenId);
    const finalPos = t ? snapSquare(t.x, t.y) : null;
    dragRef.current = null;
    if (t && wasMoved && finalPos) {
      // Re-looked up by id in the current map, so a remote adopt
      // that landed mid-drag is the base the snapped position lands
      // on top of — nothing is lost.
      mapActions.moveToken(engine, tokenId, finalPos.x, finalPos.y, worldSizeRef.current.w, worldSizeRef.current.h);
    } else if (t && !wasMoved && t.charId) {
      // A click (no drag) opens that character's sheet.
      navigate('#/character/' + t.charId);
    }
    engine.notify();
  }, []);

  const dragCancel = useCallback(() => {
    const drag = dragRef.current;
    if (!drag) return;
    const t = tokenById(engine.map, drag.tokenId);
    dragRef.current = null;
    // Snapped in place locally but NOT saved — the next poll adopts
    // the shared state.
    if (t) {
      const s = snapSquare(t.x, t.y);
      t.x = s.x; t.y = s.y;
    }
    engine.notify();
  }, []);

  const panMove = useCallback((e) => {
    const pan = panRef.current;
    if (!pan) return;
    const dx = e.clientX - pan.startX, dy = e.clientY - pan.startY;
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) pan.moved = true;
    saveViewState({ ...viewRef.current, panX: pan.panX + dx, panY: pan.panY + dy });
    applyTransform();
  }, []);

  // Window-level pointer handlers (bound once): the safety net for
  // drags whose element was detached by a re-render. Both paths call
  // the same functions, so double-handling is idempotent — the move
  // recomputes the same position, and the release clears the drag
  // before the second handler sees it.
  useEffect(() => {
    const onMove = (e) => {
      if (dragRef.current) { dragMove(e); return; }
      if (calDragRef.current) {
        const p = eventToImagePx(e);
        calDragRef.current.x1 = p.x;
        calDragRef.current.y1 = p.y;
        return;
      }
      if (panRef.current) panMove(e);
    };
    const onUp = () => {
      if (dragRef.current) { dragEnd(); return; }
      // Keep the calibration drag: the DM reads the squares and taps
      // Apply. No re-render here (see the header note).
      if (calDragRef.current) return;
      panRef.current = null;
    };
    const onCancel = () => {
      if (dragRef.current) { dragCancel(); return; }
      calDragRef.current = null;
      panRef.current = null;
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  }, [dragMove, dragEnd, dragCancel, panMove, eventToImagePx]);

  // Map open drives the 4 s poll interval; closing it returns to idle.
  useEffect(() => {
    engine.setMapOpen(true);
    return () => engine.setMapOpen(false);
  }, []);

  // Keep tokens in step with the party (late party load, renames,
  // characters added mid-session). Gated on mapInitDone, like
  // vanilla openMap: before the first successful server read this
  // browser does not know which tokens already exist. mapInit covers
  // the same ground via mapSyncTokensIfOpen when it lands.
  useEffect(() => {
    if (!engine.mapInitDone) return;
    mapActions.syncMapTokens(engine);
    mapActions.refreshTokenCopiesFor(engine);
  }, [characters]);

  // Re-clamp + re-apply the transform once the canvas exists and
  // whenever the world size changes.
  useEffect(() => {
    saveViewState({ ...viewRef.current });
    applyTransform();
  }, [worldSize.w, worldSize.h]);

  // ---- Zoom ----
  const setZoom = (z) => {
    const v = { ...viewRef.current, zoom: Math.max(0.4, Math.min(3, z)) };
    saveViewState(v);
    applyTransform();
    setZoomPct(Math.round(v.zoom * 100));
  };
  const resetView = () => {
    saveViewState({ zoom: 1, panX: 0, panY: 0 });
    applyTransform();
    setZoomPct(100);
  };

  // ---- Token pointer handlers (element fast path) ----
  const onTokenPointerDown = (e, t) => {
    e.preventDefault();
    if (!canDragToken(map, t, vid, isDm, characters)) {
      const why = isTokenUnlinked(map, t, characters)
        ? t.name + ' is unlinked — only the DM can move it'
        : t.name + "'s token is played on another browser — only they (or the DM) can move it";
      eng.showToast("Can't move that token", '—', why, '');
      return;
    }
    const sq = eventToSquares(e);
    // The grab offset keeps the token from jumping so its top-left
    // snaps to the pointer.
    dragRef.current = {
      tokenId: t.id, startX: t.x, startY: t.y,
      grabDX: sq.x - t.x, grabDY: sq.y - t.y, moved: false,
      liveX: t.x, liveY: t.y,
    };
    if (e.currentTarget.setPointerCapture && e.pointerId !== undefined) {
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    }
  };
  const onTokenPointerMove = (e, t) => {
    if (!dragRef.current || dragRef.current.tokenId !== t.id) return;
    dragMove(e);
  };
  const onTokenPointerUp = (e, t) => {
    if (!dragRef.current || dragRef.current.tokenId !== t.id) return;
    dragEnd();
  };
  const onTokenPointerCancel = (e, t) => {
    if (!dragRef.current || dragRef.current.tokenId !== t.id) return;
    dragCancel();
  };

  // ---- Canvas background: ruler taps, calibration drags, panning ----
  const onCanvasPointerDown = (e) => {
    if (e.target && e.target.closest && e.target.closest('[data-maptoken]')) return;
    if (rulerOn) {
      const sq = eventToSquares(e);
      const snapped = snapSquare(sq.x, sq.y);
      if (!rulerFrom || (rulerFrom && rulerTo)) { setRulerFrom(snapped); setRulerTo(null); }
      else setRulerTo(snapped);
      return;
    }
    if (calibrating) {
      const p = eventToImagePx(e);
      calDragRef.current = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
      return;
    }
    const v = viewRef.current;
    panRef.current = { startX: e.clientX, startY: e.clientY, panX: v.panX, panY: v.panY, moved: false };
  };
  const onCanvasPointerMove = (e) => {
    if (calDragRef.current) {
      const p = eventToImagePx(e);
      calDragRef.current.x1 = p.x;
      calDragRef.current.y1 = p.y;
      return;
    }
    if (panRef.current) panMove(e);
  };
  const onCanvasPointerUp = () => {
    if (calDragRef.current) return; // keep the drag; Apply reads it
    panRef.current = null;
  };
  const onCanvasPointerCancel = () => {
    calDragRef.current = null;
    panRef.current = null;
  };

  // ---- Identity / claims ----
  // The claim this browser holds, derived from the SERVER token
  // owner on every render (never from stored state alone — the 29
  // Nov 2026 live proof). engine.ui.mapClaimLost is only the
  // one-time toast trigger in the engine.
  const myToken = identityCharId ? tokenByCharId(map, identityCharId) : null;
  const lostClaim = (myToken && myToken.ownerVisitorId && myToken.ownerVisitorId !== vid)
    ? { charId: identityCharId, name: (ident && ident.name) || myToken.name || '', owner: myToken.ownerVisitorId }
    : null;

  const handleClaim = (force, charIdOverride) => {
    const charId = charIdOverride || pickedId;
    if (!charId) { eng.showToast('Which character are you?', '—', 'Pick a character first', ''); return; }
    const ch = characters.find((c) => c.id === charId);
    if (!ch) return;
    if (!vid) { eng.showToast('Which character are you?', '—', 'This browser has no visitor id yet — reload and try again', ''); return; }
    const res = mapActions.claimCharacter(eng, charId);
    if (res.ok) return;
    if (res.reason === 'claimed' && !force) {
      confirm('Take over ' + ch.name + '?', 'This character is played on another browser. The other browser may just have cleared its storage. Take it over on this browser?', [
        { label: 'Cancel' },
        { label: 'Take over', primary: true, fn: () => mapActions.takeOverCharacter(eng, charId) },
      ]);
      return;
    }
    if (res.reason === 'claimed' && force) { mapActions.takeOverCharacter(eng, charId); return; }
    if (res.reason === 'no-token') eng.showToast('No token yet', '—', 'Ask the DM to refresh the tokens from the party', '');
  };

  const onDeleteToken = (t) => {
    confirm("Delete " + t.name + "'s token?", 'The token is removed from the map for the whole party. It will not come back when the map reopens — use Refresh tokens from party to bring it back.', [
      { label: 'Cancel' },
      { label: 'Delete token', primary: true, fn: () => mapActions.deleteTokenById(eng, t.id) },
    ]);
  };

  const onDeleteMap = () => {
    confirm('Delete this map?', 'The map image, grid and all token positions will be cleared for the whole party. This cannot be undone.', [
      { label: 'Cancel' },
      { label: 'Delete map', primary: true, fn: () => mapActions.deleteMap(eng) },
    ]);
  };

  const applyCalibration = () => {
    const n = Math.max(1, +calSquares || 10);
    if (!calDragRef.current) { eng.showToast('Calibrate grid', '—', 'Drag across the map first, then apply', ''); return; }
    const res = mapActions.calibrateGrid(eng, calDragRef.current, n);
    if (!res.ok) { eng.showToast('Calibrate grid', '—', 'That drag was too short to measure — drag across several squares', ''); return; }
    calDragRef.current = null;
    setCalibrating(false);
    eng.showToast('Grid calibrated', res.sizePx + ' px per square', 'Tokens stay on their squares — the grid moved under them', '');
  };

  const onUploadFile = (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    mapActions.uploadMapImage(eng, f);
  };

  // ---- Ruler SVG (declarative; endpoints snap to whole squares) ----
  let rulerSvg = null;
  if (rulerOn && rulerFrom && rulerTo) {
    const a = squaresToPx(rulerFrom.x, rulerFrom.y, grid);
    const b = squaresToPx(rulerTo.x, rulerTo.y, grid);
    const feet = rulerFeet(rulerFrom, rulerTo, grid);
    const midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
    rulerSvg = (
      <>
        <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="map-ruler-line" />
        <circle cx={a.x} cy={a.y} r="5" className="map-ruler-dot" />
        <circle cx={b.x} cy={b.y} r="5" className="map-ruler-dot" />
        <text x={midX} y={midY - 8} className="map-ruler-label">{feet} ft</text>
      </>
    );
  }

  return (
    <div>
      <h1 className="display" style={{ fontSize: 26, margin: '0 0 4px' }}>🗺 Battle Map{map.name ? ' — ' + map.name : ''}</h1>
      <p className="muted" style={{ margin: '0 0 6px' }}>{isDm ? 'DM view — you can move any token, upload the map and calibrate the grid.' : 'Player view — you can move your own token and measure with the ruler.'}</p>
      <p className="muted small-txt map-sync-status" style={{ margin: '0 0 4px' }}>{eng.ui.mapStatus || ''}</p>
      <p className="muted small-txt" style={{ margin: '0 0 14px' }}>Token ownership is enforced in this browser only — there are no accounts. Anyone with this link could move any token from their browser&apos;s developer tools, so this is a table agreement, not security.</p>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
        <button className="small" onClick={() => navigate('#/roster')}>← Back to roster</button>
        <button className="small" onClick={() => { setRulerOn((v) => !v); setRulerFrom(null); setRulerTo(null); }}>{rulerOn ? '📏 Ruler: on — tap two points' : '📏 Ruler'}</button>
        <button className="small" onClick={() => setMoveRingOn((v) => !v)}>{moveRingOn ? '🚶 Move: on' : '🚶 Move distance'}</button>
        <button className="small" aria-label="Zoom out" onClick={() => setZoom(viewRef.current.zoom / 1.25)}>−</button>
        <span className="small-txt">{zoomPct}%</span>
        <button className="small" aria-label="Zoom in" onClick={() => setZoom(viewRef.current.zoom * 1.25)}>+</button>
        <button className="small" onClick={resetView}>Reset view</button>
        <button className="small" onClick={() => mapActions.toggleGrid(eng)}>{grid.visible ? 'Grid: on' : 'Grid: off'}</button>
        <button className="small" onClick={() => mapActions.toggleDm(eng, !isDm)}>{isDm ? '★ I am the DM (on)' : 'I am the DM'}</button>
        {isDm ? (
          <>
            <button className="small" onClick={() => { setCalibrating((v) => !v); calDragRef.current = null; }}>Calibrate grid</button>
            <button className="small" onClick={() => mapActions.refreshTokens(eng)}>Refresh tokens from party</button>
            <button className="small danger" onClick={onDeleteMap}>Delete map</button>
          </>
        ) : null}
      </div>

      <div className="panel" style={{ marginBottom: 12 }}>
        <h2 style={{ margin: '0 0 6px' }}>Which character are you?</h2>
        <p className="small-txt muted" style={{ margin: '0 0 8px' }}>Pick your character and you can drag their token. First claim wins — if someone else already claimed them on another browser, you can take over, or ask the DM to release the claim.</p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <select value={pickedId} onChange={(e) => setPickedId(e.target.value)} style={{ flex: 2, minWidth: 160 }}>
            <option value="">— Choose a character —</option>
            {characters.map((c) => {
              const t = tokenByCharId(map, c.id);
              const claimed = t && t.ownerVisitorId && t.ownerVisitorId !== vid;
              return <option key={c.id} value={c.id}>{c.name}{claimed ? ' (played on another browser)' : ''}</option>;
            })}
          </select>
          <button className="small primary" onClick={() => handleClaim(false)}>I am this character</button>
          {identityCharId ? <button className="small" onClick={() => mapActions.unclaimCharacter(eng)}>Play a different character</button> : null}
        </div>
        {identityCharId ? (lostClaim
          ? <p className="small-txt" style={{ margin: '8px 0 0' }}>You picked <strong>{(ident && ident.name) || ''}</strong>, but they are now played on another browser — Re-claim them below.</p>
          : <p className="small-txt" style={{ margin: '8px 0 0' }}>You are playing <strong>{(ident && ident.name) || ''}</strong> on this browser.</p>) : null}
      </div>

      {lostClaim ? (
        <div className="panel" style={{ marginBottom: 12 }}>
          <p className="small-txt" style={{ margin: '0 0 8px' }}><strong>{lostClaim.name}</strong> is now played on another browser — your claim was taken over there.</p>
          <button className="small primary" onClick={() => { setPickedId(lostClaim.charId); handleClaim(true, lostClaim.charId); }}>Re-claim {lostClaim.name}</button>
        </div>
      ) : null}

      {isDm ? (
        <div className="panel" style={{ marginBottom: 12 }}>
          <h2 style={{ margin: '0 0 6px' }}>Map setup</h2>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <MapField label="Map name" value={map.name || ''} placeholder="e.g. Tavern Brawl" style={{ minWidth: 160 }} onCommit={(v) => mapActions.setMapName(eng, v)} />
            <MapField label="Grid size (px)" type="number" value={grid.sizePx} min="5" max="400" style={{ maxWidth: 90 }} onCommit={(v) => mapActions.setGridField(eng, 'sizePx', v)} />
            <MapField label="Offset X" type="number" value={grid.offsetX} min="-2000" max="2000" style={{ maxWidth: 90 }} onCommit={(v) => mapActions.setGridField(eng, 'offsetX', v)} />
            <MapField label="Offset Y" type="number" value={grid.offsetY} min="-2000" max="2000" style={{ maxWidth: 90 }} onCommit={(v) => mapActions.setGridField(eng, 'offsetY', v)} />
            <MapField label="Feet / square" type="number" value={grid.feetPerSquare} min="1" max="100" style={{ maxWidth: 80 }} onCommit={(v) => mapActions.setGridField(eng, 'feetPerSquare', v)} />
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
            <button className="small" onClick={() => { if (fileInputRef.current) fileInputRef.current.click(); }}>⬆ Upload map image</button>
            <input ref={fileInputRef} type="file" accept="image/jpeg,image/png,image/webp" style={{ display: 'none' }} onChange={onUploadFile} />
            <input ref={imageUrlRef} placeholder="Or paste an image URL — https://…" style={{ flex: 2, minWidth: 200 }} />
            <button className="small" onClick={() => { const v = imageUrlRef.current ? imageUrlRef.current.value : ''; mapActions.setMapImageUrl(eng, v); }}>Use image URL</button>
          </div>
          <p className="small-txt muted" style={{ margin: '8px 0 0' }}>Uploaded images are stored privately and served through this site (anyone with the link can view the image; nobody can list them). Max 8 MB, JPG / PNG / WebP — bigger images are shrunk in your browser first. A Foundry scene image works: export it from Foundry and upload it here.</p>
          {calibrating ? (
            <div className="map-calibrate-box">
              <p className="small-txt" style={{ margin: '0 0 8px' }}><strong>Calibrating:</strong> drag across a known run of squares on the map (e.g. from one grid intersection across 10 squares), then tell me how many squares that was.</p>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <label className="small-txt">Squares crossed{' '}
                  <input type="number" value={calSquares} onChange={(e) => setCalSquares(e.target.value)} min="1" max="100" style={{ maxWidth: 80 }} />
                </label>
                <button className="small primary" onClick={applyCalibration}>Apply calibration</button>
                <button className="small" onClick={() => { setCalibrating(false); calDragRef.current = null; }}>Cancel</button>
              </div>
            </div>
          ) : null}
          <h3 className="mt">Token claims</h3>
          {!map.tokens.length ? (
            <p className="small-txt muted">No tokens yet — open the map with a party and tokens are created automatically.</p>
          ) : (
            <div className="map-claims">
              {map.tokens.map((t) => {
                const owner = t.ownerVisitorId
                  ? (t.ownerVisitorId === vid ? 'you (this browser)' : 'another browser (' + String(t.ownerVisitorId).slice(0, 12) + '…)')
                  : 'unclaimed';
                const moved = t.movedBy && t.movedBy.visitorId
                  ? <span className="small-txt muted"> last moved by {t.movedBy.visitorId === vid ? 'you' : 'another browser'}</span>
                  : null;
                return (
                  <div key={t.id}>
                    <div className="map-claim-row">
                      <span><strong>{t.name}</strong> <span className="small-txt muted">{owner}</span>{moved}</span>
                      <span style={{ display: 'flex', gap: 8 }}>
                        {t.ownerVisitorId ? <button className="small" onClick={() => mapActions.releaseTokenClaim(eng, t.id)}>Release claim</button> : null}
                        <button className="small" onClick={() => onDeleteToken(t)}>Delete token</button>
                      </span>
                    </div>
                    <AuraRow t={t} />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {!img ? (
        <div className="empty">
          <h2 className="display">No map yet</h2>
          <p className="muted">{isDm ? 'Upload a map image, or paste an image URL, to get started. A Foundry scene image works well.' : "The DM hasn't put a map up yet — ask them to upload one."}</p>
        </div>
      ) : (
        <>
          <div
            className="map-canvas"
            id="mapCanvas"
            ref={canvasRef}
            style={{ height: 'min(68vh,640px)' }}
            onPointerDown={onCanvasPointerDown}
            onPointerMove={onCanvasPointerMove}
            onPointerUp={onCanvasPointerUp}
            onPointerCancel={onCanvasPointerCancel}
          >
            <div className="map-world" id="mapWorld" ref={worldRef} style={{ width: worldSize.w, height: worldSize.h }}>
              <img
                className="map-img"
                id="mapImg"
                src={img.url}
                alt="Battle map"
                draggable={false}
                onLoad={(e) => {
                  failedUrlRef.current = null;
                  const iw = e.currentTarget.naturalWidth, ih = e.currentTarget.naturalHeight;
                  // Only re-render when the world size actually
                  // changed: without the guard this loops forever
                  // (new img → cached load → render again).
                  if (iw && ih && (worldSizeRef.current.w !== iw || worldSizeRef.current.h !== ih)) {
                    setLoadedSize({ w: iw, h: ih });
                  }
                }}
                onError={() => {
                  const u = (engine.map.map.image && engine.map.map.image.url) || '';
                  if (u && u !== failedUrlRef.current) {
                    failedUrlRef.current = u;
                    eng.showToast('Map image', '—', "That map image couldn't be displayed — the link may be broken or the file isn't an image. Ask the DM to upload a new one.", '');
                  }
                }}
              />
              {grid.visible ? (
                <div
                  className="map-grid"
                  style={{
                    width: worldSize.w, height: worldSize.h,
                    backgroundSize: grid.sizePx + 'px ' + grid.sizePx + 'px',
                    backgroundPosition: grid.offsetX + 'px ' + grid.offsetY + 'px',
                  }}
                />
              ) : null}
              <svg className="map-ruler-svg" id="mapRulerSvg" width={worldSize.w} height={worldSize.h}>{rulerSvg}</svg>
              {map.tokens.map((t) => (
                <MapToken
                  key={t.id}
                  t={t}
                  map={map}
                  characters={characters}
                  isDm={isDm}
                  vid={vid}
                  moveRingOn={moveRingOn}
                  dragRef={dragRef}
                  setTokenEl={setTokenEl}
                  onTokenPointerDown={onTokenPointerDown}
                  onTokenPointerMove={onTokenPointerMove}
                  onTokenPointerUp={onTokenPointerUp}
                  onTokenPointerCancel={onTokenPointerCancel}
                />
              ))}
            </div>
          </div>
          <p className="small-txt muted" style={{ margin: '8px 0 0' }}>
            Drag your token to move it (it snaps to a square when you let go). Drag empty map to pan.{' '}
            {rulerOn ? 'Ruler is on: tap two points to measure. The ruler is local only — only you see it. ' : ''}
            {moveRingOn ? 'Move distance is on: each of your tokens shows how far its character can move. Local only — only you see the rings.' : ''}
          </p>
        </>
      )}
    </div>
  );
}
