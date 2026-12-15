// App shell — the React equivalent of index.html's toolbar + the
// view containers + toast + modal. Routes via the hash hook; the
// engine is initialised once on mount. File inputs (party / Foundry /
// map image) are hidden inputs triggered from the More menu, exactly
// as in vanilla; the party/foundry file handling mirrors
// js/bindings.js (fileParty / fileFoundry handlers).
import React, { useEffect, useRef, useState } from 'react';
import { engine, useEngine } from '../state/store.js';
import { useHashRoute, navigate } from '../hooks/useHashRoute.js';
import { useRollMode, setRollMode } from '../state/rollMode.js';
import { ModalProvider, useModal } from './Modal.jsx';
import { addCharacter, exportParty, loadExampleCharacter, setRuleset, importCharacters } from '../actions/party.js';
import { ensureShape, newCharacter } from '../lib/characters.js';
import { mergeHomebrew } from '../lib/constants.js';
import { foundryParse, isFoundryActor } from '../lib/foundry.js';
import Roster from './Roster.jsx';
import CharacterSheet from './CharacterSheet.jsx';
import CombatView from './CombatView.jsx';
import MapView from './MapView.jsx';
import ReferenceView from './ReferenceView.jsx';

function readJsonFile(file, fn, onError) {
  const reader = new FileReader();
  reader.onload = () => {
    try { fn(JSON.parse(reader.result)); }
    catch (e) { onError('That file isn\'t valid JSON'); }
  };
  reader.onerror = () => onError('Couldn\'t read that file');
  reader.readAsText(file);
}

function Toast() {
  const eng = useEngine();
  const t = eng.ui.toast;
  if (!t) return <div className="toast" role="status" />;
  const kind = t.kind ? ' ' + t.kind : '';
  return (
    <div className={'toast show' + kind} role="status">
      <div className="small-txt">{t.label}{t.kind === 'crit' ? ' — CRITICAL!' : t.kind === 'fumble' ? ' — Fumble' : ''}</div>
      <div className="tt">{t.total}</div>
      <div className="small-txt">{t.detail || ''}</div>
    </div>
  );
}

function Toolbar() {
  const eng = useEngine();
  const { confirm } = useModal();
  const rollMode = useRollMode();
  const [moreOpen, setMoreOpen] = useState(false);
  const filePartyRef = useRef(null);
  const fileFoundryRef = useRef(null);

  const closeMore = () => setMoreOpen(false);

  const onPartyFile = (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    readJsonFile(f, (obj) => {
      if (obj && obj.type === 'dnd-standalone-character' && obj.character) {
        if (obj.homebrew) mergeHomebrew(obj.homebrew);
        importCharacters(eng, [ensureShape(obj.character)], f.name, confirm);
        return;
      }
      if (obj && obj.type === 'dnd-standalone-party' && Array.isArray(obj.characters)) {
        if (obj.homebrew) mergeHomebrew(obj.homebrew);
        importCharacters(eng, obj.characters.map(ensureShape), f.name, confirm);
        return;
      }
      if (obj && Array.isArray(obj.characters)) {
        importCharacters(eng, obj.characters.map(ensureShape), f.name, confirm);
        return;
      }
      if (isFoundryActor(obj)) {
        importCharacters(eng, [foundryParse(obj)], 'Foundry export: ' + f.name, confirm);
        return;
      }
      if (obj && obj.abilities && obj.name) {
        importCharacters(eng, [ensureShape(obj)], f.name, confirm);
        return;
      }
      eng.showToast('Import failed', '—', "Couldn't find a character or party in that file", '');
    }, (msg) => eng.showToast('Import failed', '—', msg, ''));
  };

  const onFoundryFile = (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    readJsonFile(f, (obj) => {
      if (isFoundryActor(obj)) {
        importCharacters(eng, [foundryParse(obj)], 'Foundry export: ' + f.name, confirm);
      } else {
        eng.showToast('Not a Foundry actor', '—', 'Expected a Foundry VTT character export (.json)', '');
      }
    }, (msg) => eng.showToast('Import failed', '—', msg, ''));
  };

  const onNewCharacter = () => {
    const c = addCharacter(eng);
    navigate('#/character/' + c.id);
    window.scrollTo(0, 0);
  };

  const onExample = () => {
    closeMore();
    const c = loadExampleCharacter(eng);
    if (c) {
      navigate('#/character/' + c.id);
      window.scrollTo(0, 0);
    }
  };

  const statusText = eng.getSyncStatusText();
  const stats = eng.syncStats;

  return (
    <div className="toolbar">
      <div className="toolbar-row">
        <button className="primary" onClick={() => navigate('#/roster')}>
          <span className="lbl-full">⚔ Party Roster</span><span className="lbl-short">⚔ Roster</span>
        </button>
        <button onClick={() => navigate('#/map')}>
          <span className="lbl-full">🗺 Maps</span><span className="lbl-short">🗺 Maps</span>
        </button>
        <button onClick={onNewCharacter}>
          <span className="lbl-full">+ New character</span><span className="lbl-short">+ New</span>
        </button>
        <span className="spacer" />
        <div className="rollmode" role="group" aria-label="Roll mode">
          <button data-mode="normal" className={rollMode === 'normal' ? 'on' : ''} onClick={() => setRollMode('normal')}>
            <span className="lbl-full">Normal</span><span className="lbl-short">Norm</span>
          </button>
          <button data-mode="adv" className={rollMode === 'adv' ? 'on' : ''} onClick={() => setRollMode('adv')}>
            <span className="lbl-full">Advantage</span><span className="lbl-short">Adv</span>
          </button>
          <button data-mode="dis" className={rollMode === 'dis' ? 'on' : ''} onClick={() => setRollMode('dis')}>
            <span className="lbl-full">Disadvantage</span><span className="lbl-short">Dis</span>
          </button>
        </div>
        <button
          aria-expanded={moreOpen ? 'true' : 'false'}
          aria-controls="moreMenu"
          onClick={() => setMoreOpen((v) => !v)}
        >
          More {moreOpen ? '▴' : '▾'}
        </button>
      </div>
      <div className="more-menu" id="moreMenu" hidden={!moreOpen}>
        <div className="more-title">Import &amp; Export</div>
        <div className="more-row">
          <button className="small" onClick={() => { closeMore(); fileFoundryRef.current && fileFoundryRef.current.click(); }}>⬆ Import Foundry character</button>
          <button className="small" onClick={() => { closeMore(); filePartyRef.current && filePartyRef.current.click(); }}>⬆ Import party / character file</button>
          <button className="small" onClick={() => { closeMore(); exportParty(eng); }}>⬇ Export whole party (JSON)</button>
          <button className="small" onClick={onExample}>✦ Load example character — Corvum</button>
        </div>
        <div className="more-row">
          <label className="small-txt muted" htmlFor="rulesetPick" style={{ margin: 0 }}>Ruleset</label>
          <select
            id="rulesetPick"
            value={eng.party.ruleset || '5e2014'}
            onChange={(e) => { closeMore(); setRuleset(eng, e.target.value); }}
          >
            <option value="5e2014">5e 2014 (SRD 5.1)</option>
            <option value="5e2024">5e 2024 (SRD 5.2)</option>
            <option value="essentials">Essentials Kit</option>
          </select>
          <button className="small" onClick={() => { closeMore(); navigate('#/ref'); }}>📖 Reference</button>
        </div>
        <div className="small-txt muted">
          <span>{eng.ui.status || statusText}</span><br />
          <span>{eng.ui.explainer}</span> Foundry import works the same whatever ruleset is picked.<br />
          <span>{eng.ui.visitorCount ? eng.ui.visitorCount : ''}</span>
        </div>
        <div className="small-txt muted" style={{ marginTop: 6 }}>
          Versions checks: {stats.versionsPolls} · Document fetches — party {stats.fetches.party} · combat {stats.fetches.combat} · map {stats.fetches.map} · rolls {stats.fetches.rolls}
        </div>
      </div>
      <input type="file" ref={filePartyRef} accept=".json,application/json" style={{ display: 'none' }} onChange={onPartyFile} />
      <input type="file" ref={fileFoundryRef} accept=".json,application/json" style={{ display: 'none' }} onChange={onFoundryFile} />
    </div>
  );
}

function AppInner() {
  const eng = useEngine();
  const route = useHashRoute();

  useEffect(() => {
    engine.init();
    return () => engine.destroy();
  }, []);

  // Fight-mode class on body (engine.setFightMode also toggles it;
  // this keeps it in sync after an adopt applies it remotely).
  useEffect(() => {
    if (typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('fight-mode', !!eng.fightMode);
    }
  }, [eng.fightMode, eng.version]);

  let view = null;
  if (route.view === 'character') {
    const c = eng.activeChar(route.id);
    if (c) view = <CharacterSheet key={route.id} charId={route.id} />;
    else view = <Roster />;
  } else if (route.view === 'dm') {
    view = <CombatView />;
  } else if (route.view === 'map') {
    view = <MapView />;
  } else if (route.view === 'ref') {
    view = <ReferenceView />;
  } else {
    view = <Roster />;
  }

  return (
    <div className="wrap">
      <Toolbar />
      <main>{view}</main>
      <Toast />
    </div>
  );
}

export default function App() {
  return (
    <ModalProvider>
      <AppInner />
    </ModalProvider>
  );
}
