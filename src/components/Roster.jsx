// Party roster — the React equivalent of renderRoster() in
// js/render.js. Cards in roster order; tap a card (or Open sheet) to
// open the sheet; Export / Duplicate / Delete per card. Empty state
// shows the loading gate while the party is still loading (never "No
// heroes yet" for a party that exists on the server), then the
// no-heroes actions. The shared dice log sits below.
import React from 'react';
import { useEngine } from '../state/store.js';
import { navigate } from '../hooks/useHashRoute.js';
import { useModal } from './Modal.jsx';
import { addCharacter, duplicateCharacter, deleteCharacter, exportCharacter, loadExampleCharacter } from '../actions/party.js';
import { profBonus, fmtMod, mod } from '../lib/util.js';
import { SharedLog } from './SharedLog.jsx';

function skillBonus(c, key) {
  // Passive perception etc: ability mod + proficiency (x2 expertise).
  const SKILL_ABIL = { prc: 'wis' };
  const ab = SKILL_ABIL[key] || 'wis';
  const prof = c.skills[key] || 0;
  return mod(c.abilities[ab]) + prof * profBonus(c.level);
}

function HeroCard({ c }) {
  const eng = useEngine();
  const { confirm } = useModal();
  const pb = profBonus(c.level);
  const hpPct = c.hp.max > 0 ? Math.max(0, Math.min(100, Math.round((c.hp.current / c.hp.max) * 100))) : 0;
  const open = () => {
    navigate('#/character/' + c.id);
    window.scrollTo(0, 0);
  };
  return (
    <div className="hero-card" role="button" tabIndex="0" aria-label={'Open ' + c.name} onClick={open} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }}>
      <h3 className="serif">{c.name}</h3>
      <div className="hero-meta">Level {c.level} {c.race} {c.className}{c.player ? ' · played by ' + c.player : ''}</div>
      <div className="hpbar"><div className="hpfill" style={{ width: hpPct + '%' }} /></div>
      <div className="stat-row">
        <span className="stat-pill">HP {c.hp.current} / {c.hp.max}{c.hp.temp > 0 ? ' (+' + c.hp.temp + ' temp)' : ''}</span>
        <span className="stat-pill">AC {c.ac}</span>
        <span className="stat-pill">Prof {fmtMod(pb)}</span>
        <span className="stat-pill">Passive Perc. {10 + skillBonus(c, 'prc')}</span>
      </div>
      {c.conditions.length ? (
        <div className="cond-tags">
          {c.conditions.map((x) => <span key={x} className="cond-tag">{x}</span>)}
        </div>
      ) : null}
      <div className="card-actions">
        <button className="small primary" onClick={(e) => { e.stopPropagation(); open(); }}>Open sheet</button>
        <button className="small" onClick={(e) => { e.stopPropagation(); exportCharacter(eng, c.id); }}>⬇ Export JSON</button>
        <button className="small" onClick={(e) => { e.stopPropagation(); duplicateCharacter(eng, c.id); }}>Duplicate</button>
        <button className="small danger" onClick={(e) => { e.stopPropagation(); deleteCharacter(eng, c.id, confirm); }}>Delete</button>
      </div>
    </div>
  );
}

export default function Roster() {
  const eng = useEngine();
  const { confirm } = useModal();
  const characters = eng.party.characters;

  if (!characters.length) {
    if (eng.partyStillLoading()) {
      return (
        <div>
          <div className="empty">
            <h2 className="display">Loading your party…</h2>
            <p className="muted">Pulling the shared party from the cloud — this usually takes a second. If it stays here, the cloud copy isn't reachable; check the sync status in the More menu.</p>
          </div>
          <SharedLog />
        </div>
      );
    }
    return (
      <div>
        <div className="empty">
          <h2 className="display">No heroes yet</h2>
          <p className="muted">Start a character from scratch, import a Foundry VTT export, or import a party / character JSON file someone sent you.</p>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap', marginTop: 14 }}>
            <button className="primary" onClick={() => { const c = addCharacter(eng); navigate('#/character/' + c.id); window.scrollTo(0, 0); }}>+ New character</button>
            <button onClick={() => { const c = loadExampleCharacter(eng); if (c) { navigate('#/character/' + c.id); window.scrollTo(0, 0); } }}>✦ Load example character — Corvum, Tiefling Warlock 5</button>
            <button onClick={() => navigate('#/dm')}>⚔ DM Combat</button>
          </div>
          <p className="small-txt muted mt">In Foundry: Actors sidebar → right-click your character → Export Data gives you the .json to import.</p>
        </div>
        <SharedLog />
      </div>
    );
  }

  return (
    <div>
      <h1 className="display" style={{ fontSize: 26, margin: '0 0 4px' }}>Party Roster</h1>
      <p className="muted" style={{ margin: '0 0 14px' }}>{characters.length} character{characters.length === 1 ? '' : 's'} · tap a card to open the full sheet</p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
        <button className="primary" onClick={() => navigate('#/dm')}>⚔ DM Combat — run an encounter</button>
        <span className="small-txt muted">Foes live in the encounter only, never on a player's sheet.</span>
      </div>
      <div className="roster-grid">
        {characters.map((c) => <HeroCard key={c.id} c={c} />)}
      </div>
      <SharedLog />
    </div>
  );
}
