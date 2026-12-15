// Map action + MapView tests. Actions run against a real
// SyncEngine with fetch stubbed to fail (so flushes retry locally
// and never touch the network); the engine is never init()ed, so no
// pollers or listeners start. MapView uses the real engine singleton
// (seeded directly; no init()).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { SyncEngine } from '../lib/sync/engine.js';
import { engine as singleton } from '../state/store.js';
import { ModalProvider } from '../components/Modal.jsx';
import MapView from '../components/MapView.jsx';
import { emptyMapState, tokenByCharId } from '../lib/mapLogic.js';
import { STORAGE_KEYS, lsSet } from '../lib/storage.js';
import { newCharacter } from '../lib/characters.js';
import {
  moveToken, claimCharacter, takeOverCharacter, unclaimCharacter,
  releaseTokenClaim, deleteTokenById, syncMapTokens, refreshTokens,
  setMapName, setGridField, toggleGrid, calibrateGrid, toggleDm,
  setAura, clearAura, deleteMap, setMapImageUrl,
} from '../actions/map.js';

function seedCharacters(eng) {
  const a = newCharacter('Alice');
  a.id = 'c-alice';
  const b = newCharacter('Bob');
  b.id = 'c-bob';
  eng.party.characters = [a, b];
}

// Pretend to be a different browser: a fresh visitor id.
function switchVisitor(id) {
  lsSet(STORAGE_KEYS.visitor, id || ('v-' + 'b'.repeat(32)));
}

describe('map actions (real engine, stubbed fetch)', () => {
  let eng;
  beforeEach(() => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    localStorage.clear();
    eng = new SyncEngine();
    seedCharacters(eng);
    eng.mapInitDone = true;
    syncMapTokens(eng);
    // Clear the seed addToken intents for clean per-test assertions.
    eng.mapIntents = [];
    eng.mapDirty = false;
  });

  afterEach(() => {
    eng.destroy();
    vi.unstubAllGlobals();
  });

  it('syncMapTokens records addToken in the canonical key form (no display hp/ac)', () => {
    const fresh = new SyncEngine();
    fresh.map = emptyMapState();
    fresh.mapIntents = [];
    seedCharacters(fresh);
    syncMapTokens(fresh);
    const op = fresh.mapIntents.find((o) => o.op === 'addToken');
    expect(op).toBeTruthy();
    expect(op.token.charId).toBe('c-alice');
    expect(op.token.hp).toBeUndefined();
    expect(op.token.ac).toBeUndefined();
    expect(op.token.conditions).toBeUndefined();
    fresh.destroy();
  });

  it('moveToken snaps, clamps to the map, and records movedBy', () => {
    expect(claimCharacter(eng, 'c-alice').ok).toBe(true);
    eng.mapIntents = [];
    const t = tokenByCharId(eng.map, 'c-alice');
    expect(moveToken(eng, t.id, 3.6, 2.4, 1200, 900)).toBe(true);
    expect(t.x).toBe(4);
    expect(t.y).toBe(2);
    const op = eng.mapIntents.find((o) => o.op === 'moveToken');
    expect(op).toMatchObject({ tokenId: t.id, x: 4, y: 2 });
    expect(op.movedBy.visitorId).toBe(eng.mapVisitorId());
    // Off the map entirely: the footprint stays on it (30 cols, 22 rows).
    expect(moveToken(eng, t.id, 100, 100, 1200, 900)).toBe(true);
    expect(t.x).toBe(29);
    expect(t.y).toBe(21);
  });

  it('moveToken refuses a token owned by another browser', () => {
    claimCharacter(eng, 'c-alice');
    const t = tokenByCharId(eng.map, 'c-alice');
    const before = { x: t.x, y: t.y };
    switchVisitor();
    expect(moveToken(eng, t.id, 5, 5, 1200, 900)).toBe(false);
    expect({ x: t.x, y: t.y }).toEqual(before);
    expect(eng.mapIntents.filter((o) => o.op === 'moveToken')).toHaveLength(0);
  });

  it('claiming is first-wins, one character per browser, take-over is forced', () => {
    expect(claimCharacter(eng, 'c-alice').ok).toBe(true);
    expect(claimCharacter(eng, 'c-bob').ok).toBe(true);
    // Claiming Bob released Alice.
    expect(tokenByCharId(eng.map, 'c-alice').ownerVisitorId).toBeNull();
    expect(tokenByCharId(eng.map, 'c-bob').ownerVisitorId).toBe(eng.mapVisitorId());
    expect(eng.mapIntents.filter((o) => o.op === 'releaseClaim')).toHaveLength(1);
    // Another browser cannot claim Bob ordinarily…
    switchVisitor();
    expect(claimCharacter(eng, 'c-bob')).toMatchObject({ ok: false, reason: 'claimed' });
    // …but a deliberate take-over can, with force:true.
    eng.mapIntents = [];
    expect(takeOverCharacter(eng, 'c-bob')).toBe(true);
    const op = eng.mapIntents.find((o) => o.op === 'claimToken');
    expect(op).toMatchObject({ tokenId: tokenByCharId(eng.map, 'c-bob').id, force: true });
    expect(tokenByCharId(eng.map, 'c-bob').ownerVisitorId).toBe(eng.mapVisitorId());
  });

  it('unclaim releases only my own claim and clears the identity', () => {
    claimCharacter(eng, 'c-alice');
    unclaimCharacter(eng);
    expect(tokenByCharId(eng.map, 'c-alice').ownerVisitorId).toBeNull();
    expect(eng.mapIdentity()).toBeNull();
    expect(eng.mapIntents.filter((o) => o.op === 'releaseClaim')).toHaveLength(1);
    // Unclaiming again records nothing.
    eng.mapIntents = [];
    unclaimCharacter(eng);
    expect(eng.mapIntents).toHaveLength(0);
  });

  it('releaseTokenClaim / deleteTokenById record and mutate', () => {
    claimCharacter(eng, 'c-alice');
    const t = tokenByCharId(eng.map, 'c-alice');
    eng.mapIntents = [];
    expect(releaseTokenClaim(eng, t.id)).toBe(true);
    expect(t.ownerVisitorId).toBeNull();
    expect(eng.mapIntents).toEqual([{ op: 'releaseClaim', tokenId: t.id, ownerVisitorId: eng.mapVisitorId() }]);
    // Releasing an unowned token records nothing but still returns true.
    eng.mapIntents = [];
    expect(releaseTokenClaim(eng, t.id)).toBe(true);
    expect(eng.mapIntents).toHaveLength(0);
    expect(deleteTokenById(eng, t.id)).toBe(true);
    expect(tokenByCharId(eng.map, 'c-alice')).toBeNull();
    expect(eng.map.deletedTokens).toEqual(['c-alice']);
    expect(eng.mapIntents).toEqual([{ op: 'deleteToken', tokenId: t.id }]);
  });

  it('refreshTokens clears the tombstone BEFORE the re-add in the same batch', () => {
    const t = tokenByCharId(eng.map, 'c-alice');
    deleteTokenById(eng, t.id);
    eng.mapIntents = [];
    refreshTokens(eng);
    expect(tokenByCharId(eng.map, 'c-alice')).not.toBeNull();
    expect(eng.map.deletedTokens).toEqual([]);
    const ops = eng.mapIntents.map((o) => o.op);
    expect(ops[0]).toBe('clearDeletedTokens');
    expect(ops).toContain('addToken');
    expect(ops.indexOf('clearDeletedTokens')).toBeLessThan(ops.indexOf('addToken'));
  });

  it('setAura sanitises like the server and records first', () => {
    const t = tokenByCharId(eng.map, 'c-alice');
    expect(setAura(eng, t.id, { name: 'Aura of Protection', radius: 10 })).toBe(true);
    expect(t.aura).toEqual({ name: 'Aura of Protection', radius: 10, enabled: true });
    // Radius clamps to 120; a non-numeric radius keeps the current one.
    expect(setAura(eng, t.id, { radius: 200 })).toBe(true);
    expect(t.aura.radius).toBe(120);
    expect(setAura(eng, t.id, { radius: NaN })).toBe(true);
    expect(t.aura.radius).toBe(120);
    const op = eng.mapIntents.filter((o) => o.op === 'updateToken').pop();
    expect(op.fields.aura).toEqual({ name: 'Aura of Protection', radius: 120, enabled: true });
    expect(clearAura(eng, t.id)).toBe(true);
    expect(t.aura).toBeNull();
    expect(eng.mapIntents[eng.mapIntents.length - 1]).toEqual(
      { op: 'updateToken', tokenId: t.id, fields: { aura: null } },
    );
  });

  it('calibrateGrid rejects a too-short drag and applies a real one', () => {
    expect(calibrateGrid(eng, null, 10)).toEqual({ ok: false });
    expect(calibrateGrid(eng, { x0: 100, y0: 100, x1: 102, y1: 100 }, 10)).toEqual({ ok: false });
    expect(eng.map.map.grid.sizePx).toBe(40);
    const res = calibrateGrid(eng, { x0: 100, y0: 80, x1: 500, y1: 80 }, 10);
    expect(res).toEqual({ ok: true, sizePx: 40 });
    expect(eng.map.map.grid).toMatchObject({ sizePx: 40, offsetX: 100, offsetY: 80 });
    expect(eng.mapIntents.filter((o) => o.op === 'setGrid')).toHaveLength(1);
  });

  it('toggleDm records setDm once on, nothing on off', () => {
    toggleDm(eng, true);
    expect(eng.isMapDm()).toBe(true);
    expect(eng.mapIntents.filter((o) => o.op === 'setDm')).toHaveLength(1);
    // Turning it on again with the same visitor records nothing new.
    toggleDm(eng, true);
    expect(eng.mapIntents.filter((o) => o.op === 'setDm')).toHaveLength(1);
    toggleDm(eng, false);
    expect(eng.isMapDm()).toBe(false);
    expect(eng.mapIntents.filter((o) => o.op === 'setDm')).toHaveLength(1);
  });

  it('setGridField clamps to the input range; setMapName slices to 120', () => {
    expect(setGridField(eng, 'sizePx', 999)).toBe(true);
    expect(eng.map.map.grid.sizePx).toBe(400);
    expect(setGridField(eng, 'offsetX', 5000)).toBe(true);
    expect(eng.map.map.grid.offsetX).toBe(2000);
    expect(setGridField(eng, 'sizePx', 400)).toBe(false); // unchanged: no intent
    expect(setMapName(eng, 'x'.repeat(200))).toBe(true);
    expect(eng.map.name).toHaveLength(120);
  });

  it('toggleGrid flips visible and records the whole grid', () => {
    expect(toggleGrid(eng)).toBe(false);
    expect(eng.map.map.grid.visible).toBe(false);
    expect(eng.mapIntents[0]).toMatchObject({ op: 'setGrid' });
  });

  it('deleteMap records the old map away, then replaces it with an empty one', () => {
    const ids = eng.map.tokens.map((t) => t.id);
    deleteMap(eng);
    expect(eng.map.tokens).toHaveLength(0);
    expect(eng.map.map.image).toBeNull();
    expect(eng.map.name).toBe('');
    const ops = eng.mapIntents.map((o) => o.op);
    expect(ops.slice(0, 2)).toEqual(['deleteToken', 'deleteToken']);
    expect(eng.mapIntents.filter((o) => o.op === 'deleteToken').map((o) => o.tokenId).sort()).toEqual(ids.sort());
    expect(ops).toContain('setImage');
    expect(ops).toContain('setGrid');
    expect(ops).toContain('setName');
    expect(ops).toContain('setDm');
  });

  it('setMapImageUrl rejects non-https and non-image links without recording', async () => {
    await expect(setMapImageUrl(eng, 'http://example.com/map.jpg')).resolves.toBe(false);
    await expect(setMapImageUrl(eng, 'https://example.com/page.html')).resolves.toBe(false);
    await expect(setMapImageUrl(eng, 'not a url')).resolves.toBe(false);
    expect(eng.mapIntents).toHaveLength(0);
    expect(eng.map.map.image).toBeNull();
  });
});

describe('MapView (singleton engine, no init)', () => {
  function seedSingleton() {
    localStorage.clear();
    singleton.map = emptyMapState();
    singleton.mapIntents = [];
    singleton.mapAdopted = null;
    singleton.mapInitDone = true;
    singleton.mapServerRev = 0;
    singleton.mapWriteId = null;
    singleton.mapDirty = false;
    singleton.mapKnownAbsent = false;
    singleton.setMapDmLocal(false);
    singleton.setMapIdentity(null);
    seedCharacters(singleton);
    singleton.ui.partyLoadState = 'ready';
    singleton.notify();
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    seedSingleton();
  });

  afterEach(() => {
    singleton.destroy();
    vi.unstubAllGlobals();
  });

  it('renders the empty state and the identity panel with no image', () => {
    render(<ModalProvider><MapView /></ModalProvider>);
    expect(screen.getByText('🗺 Battle Map')).toBeInTheDocument();
    expect(screen.getByText('No map yet')).toBeInTheDocument();
    expect(screen.getByText("The DM hasn't put a map up yet — ask them to upload one.")).toBeInTheDocument();
    expect(screen.getByText('Which character are you?')).toBeInTheDocument();
    expect(screen.getByText('I am this character')).toBeInTheDocument();
  });

  it('renders the canvas and one token per character once an image is set', () => {
    singleton.map.map.image = { url: 'https://example.com/map.jpg', blobKey: null, width: 800, height: 600, bytes: 0, format: 'jpg' };
    render(<ModalProvider><MapView /></ModalProvider>);
    expect(document.querySelector('.map-canvas')).not.toBeNull();
    expect(document.querySelector('.map-world')).not.toBeNull();
    expect(document.querySelectorAll('.map-token')).toHaveLength(2);
    expect(document.querySelector('.map-grid')).not.toBeNull();
  });

  it('DM toggle reveals the setup panel; ruler toggle flips its label', () => {
    render(<ModalProvider><MapView /></ModalProvider>);
    fireEvent.click(screen.getByText('I am the DM'));
    expect(screen.getByText('Map setup')).toBeInTheDocument();
    expect(screen.getByText('Token claims')).toBeInTheDocument();
    expect(screen.getByText('Calibrate grid')).toBeInTheDocument();
    fireEvent.click(screen.getByText('📏 Ruler'));
    expect(screen.getByText('📏 Ruler: on — tap two points')).toBeInTheDocument();
    fireEvent.click(screen.getByText('🚶 Move distance'));
    expect(screen.getByText('🚶 Move: on')).toBeInTheDocument();
  });

  it('claiming from the picker claims the token and shows the playing line', () => {
    render(<ModalProvider><MapView /></ModalProvider>);
    const pick = document.querySelector('select');
    fireEvent.change(pick, { target: { value: 'c-alice' } });
    fireEvent.click(screen.getByText('I am this character'));
    expect(tokenByCharId(singleton.map, 'c-alice').ownerVisitorId).toBe(singleton.mapVisitorId());
    expect(screen.getByText(/You are playing/)).toBeInTheDocument();
    expect(screen.getByText('Play a different character')).toBeInTheDocument();
  });
});
