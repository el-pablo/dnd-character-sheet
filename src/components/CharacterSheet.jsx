// Character sheet shell — header (name/class/level/race), quick bar,
// init-prompt banner (every tab when pending), party HP strip (fight
// mode or combat active), tab bar, six tab panels, sheet toolbar
// (Back, Export, Foundry import). Spec §1.
//
// Sheet tab per character persists in localStorage dnd-sheet-tab-v1;
// section locks in dnd-section-locks-v1; quick-bar collapsed state in
// dnd-quickbar-v1 (default collapsed when window < 560px). All six
// panels stay mounted (one visible) so tab switches never scroll and
// autogrow textareas keep their state.

import React, { useEffect, useRef, useState } from 'react';
import { useEngine } from '../state/store.js';
import { navigate } from '../hooks/useHashRoute.js';
import { useModal } from './Modal.jsx';
import { ABILITIES, ABILITY_FULL } from '../lib/constants.js';
import { mod, fmtMod, profBonus } from '../lib/util.js';
import { lastRollText } from '../lib/dice.js';
import { STORAGE_KEYS, lsGet, lsSet } from '../lib/storage.js';
import { foundryParse, isFoundryActor } from '../lib/foundry.js';
import { shortRest, longRest, exportCharacter, hpChange, rollAbility } from '../actions/party.js';
import { rollInitiative, toggleFight } from '../actions/combat.js';
import {
  getTabFor, setTabFor, useSectionLocks, skillBonus,
  Field, CheckField, LockButton, fitTextareas,
} from './tabs/sheetHelpers.jsx';
import StatsTab from './tabs/StatsTab.jsx';
import CombatTab from './tabs/CombatTab.jsx';
import SpellsTab from './tabs/SpellsTab.jsx';
import InventoryTab from './tabs/InventoryTab.jsx';
import FeaturesTab from './tabs/FeaturesTab.jsx';
import LogTab from './tabs/LogTab.jsx';

const SHEET_TABS = [['stats', 'Stats'], ['combat', 'Combat'], ['spells', 'Spells'], ['inventory', 'Inventory'], ['features', 'Features'], ['log', 'Log']];

function readJsonFile(file, fn, onError) {
  const reader = new FileReader();
  reader.onload = () => {
    try { fn(JSON.parse(reader.result)); }
    catch (e) { onError("That file isn't valid JSON"); }
  };
  reader.onerror = () => onError("Couldn't read that file");
  reader.readAsText(file);
}

export default function CharacterSheet({ charId }) {
  const engine = useEngine();
  const { confirm } = useModal();
  const locks = useSectionLocks();
  const rootRef = useRef(null);
  const hpAmtRef = useRef(null);
  const fileFoundrySheetRef = useRef(null);

  const [tab, setTabState] = useState(() => getTabFor(charId));
  const [qbCollapsed, setQbCollapsed] = useState(() => {
    const s = lsGet(STORAGE_KEYS.quickbar);
    if (s !== null) return s === '1';
    return typeof window !== 'undefined' && window.innerWidth ? window.innerWidth < 560 : false;
  });

  const c = engine.activeChar(charId);

  useEffect(() => {
    document.title = c ? c.name + ' — DnD Character Sheet' : 'DnD Character Sheet';
  }, [c ? c.name : null]);

  // The newly visible tab may hold auto-growing textareas measured at
  // 0 height while hidden — re-measure them on tab switch.
  useEffect(() => {
    const t = setTimeout(() => { if (rootRef.current) fitTextareas(rootRef.current); }, 0);
    return () => clearTimeout(t);
  }, [tab]);

  if (!c) return null;

  const setTab = (t) => { setTabFor(charId, t); setTabState(t); };
  const setQb = (v) => { lsSet(STORAGE_KEYS.quickbar, v ? '1' : '0'); setQbCollapsed(v); };

  const pb = profBonus(c.level);
  const init = mod(c.abilities.dex) + (+c.initMisc || 0);
  const idLocked = locks.isLocked(c, 'identity');
  const fightMode = engine.fightMode;
  const bloodied = c.hp.current > 0 && c.hp.max > 0 && c.hp.current < c.hp.max / 2;
  const isDown = c.hp.current <= 0;
  const lastRoll = lastRollText(c, engine.sessionRollIds);
  const pendingMe = engine.combat.active && !engine.combat.entries.some((e) => e.charId === c.id);

  const hpAmt = () => Math.max(0, +(hpAmtRef.current ? hpAmtRef.current.value : 0) || 0);

  const onFight = () => {
    const turnedOn = toggleFight(engine);
    if (turnedOn) setTab('combat');
  };

  // Foundry replace-this-sheet flow (spec §7.3): parse, confirm, keep
  // the sheet's id so roster entry, tab, locks and sync identity
  // survive; whole-sheet replace intent (_replace:true).
  const onFoundryFile = (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    readJsonFile(f, (obj) => {
      if (!isFoundryActor(obj)) {
        engine.showToast('Not a Foundry actor', '—', 'Expected a Foundry VTT character export (.json)', '');
        return;
      }
      const target = engine.activeChar(charId);
      if (!target) return;
      confirm(
        'Replace this sheet with the Foundry import?',
        'The current contents of ' + target.name + "'s sheet will be replaced by " + (obj.name || 'the imported character') + '. Export first if you need a copy.',
        [
          { label: 'Cancel' },
          {
            label: 'Replace sheet', primary: true, fn: () => {
              const nc = foundryParse(obj);
              nc.id = target.id;
              engine.recordPartyIntent({ op: 'upsertCharacter', character: nc, _replace: true });
              const idx = engine.party.characters.findIndex((x) => x.id === charId);
              if (idx >= 0) engine.party.characters[idx] = nc;
              engine.saveParty();
              engine.showToast('Foundry import', nc.name, 'Abilities, skills, spells, inventory and more imported', '');
            },
          },
        ],
      );
    }, (msg) => engine.showToast('Import failed', '—', msg, ''));
  };

  // Switch character from the party HP strip: open their Combat tab
  // and scroll to top (tab switches alone never scroll).
  const openPartyHp = (otherId) => {
    setTabFor(otherId, 'combat');
    navigate('#/character/' + otherId);
    window.scrollTo(0, 0);
  };

  return (
    <div ref={rootRef}>
      <div className="sheet-head sheet-summary">
        <div className="toolbar-row" style={{ marginBottom: 10 }}>
          <button className="small" id="shBack" onClick={() => navigate('#/roster')}>← Party Roster</button>
          <LockButton locked={idLocked} onToggle={() => locks.toggleLock(charId, 'identity', idLocked)} />
          <span className="spacer" style={{ flex: 1 }} />
          <button className="small" id="shFoundry" onClick={() => fileFoundrySheetRef.current && fileFoundrySheetRef.current.click()}>
            ⬆ Import Foundry into this sheet
          </button>
          <button className="small" id="shExport" onClick={() => exportCharacter(engine, charId)}>⬇ Export this character (JSON)</button>
          <button className="small" id="shShort" onClick={() => shortRest(engine, charId, confirm)}>Short rest</button>
          <button className="small primary" id="shLong" onClick={() => longRest(engine, charId)}>Long rest</button>
          <button className="small" id="shInit" onClick={() => rollInitiative(engine, charId)}>⚔ Roll initiative</button>
          <button className="small" id="shFight" onClick={onFight}>{fightMode ? 'End combat' : '⚔ Fight mode'}</button>
        </div>
        <input type="file" ref={fileFoundrySheetRef} accept=".json,application/json" style={{ display: 'none' }} onChange={onFoundryFile} />
        {fightMode ? (
          <div className="fight-badge">
            ⚔ FIGHT MODE — {engine.combat.active && !engine.combat.started ? 'waiting for initiative' : 'Round ' + engine.combat.round}
          </div>
        ) : null}
        <div className="grid-head">
          <div><label>Character name</label><Field engine={engine} charId={charId} path="name" value={c.name} readOnly={idLocked} /></div>
          <div><label>Class</label><Field engine={engine} charId={charId} path="className" value={c.className} readOnly={idLocked} /></div>
          <div><label>Race / species</label><Field engine={engine} charId={charId} path="race" value={c.race} readOnly={idLocked} /></div>
          <div><label>Player</label><Field engine={engine} charId={charId} path="player" value={c.player} readOnly={idLocked} /></div>
          <div><label>Level</label><Field engine={engine} charId={charId} path="level" value={c.level} type="number" min="1" max="20" readOnly={idLocked} /></div>
          <div><label>Background</label><Field engine={engine} charId={charId} path="background" value={c.background} readOnly={idLocked} /></div>
          <div><label>Alignment</label><Field engine={engine} charId={charId} path="alignment" value={c.alignment} readOnly={idLocked} /></div>
          <div><label>XP</label><Field engine={engine} charId={charId} path="xp" value={c.xp} type="number" readOnly={idLocked} /></div>
        </div>
        <div className="ability-strip">
          {ABILITIES.map(([key, short]) => {
            const m = mod(c.abilities[key]);
            return (
              <div className="ability" key={key}>
                <div className="aname">{short}</div>
                <div className="amod" role="button" title={'Roll ' + ABILITY_FULL[key] + ' check'} onClick={() => rollAbility(engine, charId, key)}>
                  {fmtMod(m)}
                </div>
                <div className="small-txt muted">{c.abilities[key]}</div>
              </div>
            );
          })}
        </div>
        <div className="summary-stats">
          <div className="hp-box">
            <strong>HP</strong>
            <Field engine={engine} charId={charId} path="hp.current" value={c.hp.current} type="number" style={{ maxWidth: 70 }} ariaLabel="Current HP" />
            {' / '}
            <Field engine={engine} charId={charId} path="hp.max" value={c.hp.max} type="number" style={{ maxWidth: 70 }} ariaLabel="Max HP" />
            <span className="small-txt muted">
              Temp <Field engine={engine} charId={charId} path="hp.temp" value={c.hp.temp} type="number" style={{ maxWidth: 60 }} ariaLabel="Temp HP" />
            </span>
            <input type="number" ref={hpAmtRef} id="hpAmt" placeholder="Amount" min="0" style={{ maxWidth: 110 }} />
            <button id="hpDamage" onClick={() => hpChange(engine, charId, hpAmt(), false)}>Take damage</button>
            <button id="hpHeal" className="primary" onClick={() => hpChange(engine, charId, hpAmt(), true)}>Heal</button>
          </div>
          {isDown
            ? <span className="stat-pill bloodied-tag">Down — death saves</span>
            : bloodied ? <span className="stat-pill bloodied-tag">⚠ Bloodied</span> : null}
          <span className="stat-pill">AC {c.ac}</span>
          <span className="stat-pill">Speed {c.speed} ft</span>
          <span className="stat-pill">Initiative {fmtMod(init)}</span>
          <span className="stat-pill">Prof {fmtMod(pb)}</span>
          <span className="stat-pill">Passive Perc. {10 + skillBonus(c, 'prc')}</span>
          <span className="stat-pill">Hit dice {c.hitDice.total - c.hitDice.used}/{c.hitDice.total} (d{c.hitDice.die})</span>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, textTransform: 'none', letterSpacing: 0, fontSize: 14, color: 'var(--ink)', margin: 0, minHeight: 36 }}>
            <CheckField engine={engine} charId={charId} path="inspiration" checked={c.inspiration} style={{ width: 22, height: 22, minHeight: 22 }} />
            {' '}Inspiration
          </label>
        </div>
      </div>

      {pendingMe ? (
        <div className="init-prompt">
          <span>⚔ <strong>Combat has started — roll initiative!</strong></span>
          <button className="small primary" id="initRollNow" onClick={() => rollInitiative(engine, charId)}>
            Roll initiative (d20 {fmtMod(init)})
          </button>
          <span className="small-txt muted">Everyone rolls their own — the turn order forms once the whole party has rolled.</span>
        </div>
      ) : null}

      <div className="sheet-nav" id="sheetNav">
        <div className="quickbar" id="quickBar" hidden={qbCollapsed}>
          <strong>{c.name}</strong>
          <span className="small-txt muted">Lvl {c.level} {c.race} {c.className}</span>
          <button className="qb-pill" id="qbHp" title="Go to Combat tab" onClick={() => setTab('combat')}>
            HP {c.hp.current} / {c.hp.max}{c.hp.temp > 0 ? ' (+' + c.hp.temp + ')' : ''}
          </button>
          <span className="qb-pill">AC {c.ac}</span>
          <span className="qb-pill">Init {fmtMod(init)}</span>
          <span className="qb-pill">PB {fmtMod(pb)}</span>
          <span className="qb-pill" id="qbLastRoll">{lastRoll}</span>
          <button className="small" id="qbShort" onClick={() => shortRest(engine, charId, confirm)}>Short rest</button>
          <button className="small primary" id="qbLong" onClick={() => longRest(engine, charId)}>Long rest</button>
          <button className="small" id="qbInit" onClick={() => rollInitiative(engine, charId)}>Roll initiative</button>
          <button className="small" id="qbFight" onClick={onFight}>{fightMode ? 'End combat' : '⚔ Fight mode'}</button>
          <button className="small ghost" id="qbHide" aria-label="Hide summary bar" onClick={() => setQb(true)}>⌃ Hide</button>
        </div>
        <div className="quickbar quickbar-collapsed" id="quickBarCollapsed" hidden={!qbCollapsed}>
          <strong>{c.name}</strong>
          <span className="qb-pill">HP {c.hp.current} / {c.hp.max}</span>
          <span className="qb-pill">AC {c.ac}</span>
          <button className="small" id="qbShow" onClick={() => setQb(false)}>Show summary ⌄</button>
        </div>
        {(fightMode || engine.combat.active) ? (
          <div className="party-hp-strip" id="partyHpStrip">
            <span className="party-hp-label">Party HP</span>
            {engine.party.characters.map((ch) => {
              const chBloodied = ch.hp.current > 0 && ch.hp.max > 0 && ch.hp.current < ch.hp.max / 2;
              const chDown = ch.hp.current <= 0;
              const pct = ch.hp.max > 0 ? Math.max(0, Math.min(100, Math.round((ch.hp.current / ch.hp.max) * 100))) : 0;
              return (
                <button
                  key={ch.id}
                  className={'party-hp-line' + (ch.id === c.id ? ' party-hp-active' : '') + (chBloodied ? ' party-hp-bloodied' : '') + (chDown ? ' party-hp-down' : '')}
                  title={'Open ' + ch.name + ' — Combat tab'}
                  onClick={() => openPartyHp(ch.id)}
                >
                  <span className="ph-name">{ch.name}{ch.id === c.id ? <span className="ph-you"> ● You</span> : ''}</span>
                  <span className="ph-hp">{ch.hp.current} / {ch.hp.max}{ch.hp.temp > 0 ? ' (+' + ch.hp.temp + ' temp)' : ''}</span>
                  <span className="ph-bar"><span className={'ph-fill' + ((chBloodied || chDown) ? ' bloodied-fill' : '')} style={{ width: pct + '%' }} /></span>
                  {chDown ? <span className="ph-tag">Down</span> : chBloodied ? <span className="ph-tag">⚠ Bloodied</span> : null}
                </button>
              );
            })}
          </div>
        ) : null}
        <div className="sheet-tabs" role="tablist">
          {SHEET_TABS.map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key ? 'true' : 'false'}
              className={tab === key ? 'on' : ''}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="tab-panel" hidden={tab !== 'stats'}>
        <StatsTab engine={engine} c={c} locks={locks} />
      </div>
      <div className="tab-panel" hidden={tab !== 'combat'}>
        <CombatTab engine={engine} c={c} locks={locks} />
      </div>
      <div className="tab-panel" hidden={tab !== 'spells'}>
        <SpellsTab engine={engine} c={c} locks={locks} />
      </div>
      <div className="tab-panel" hidden={tab !== 'inventory'}>
        <InventoryTab engine={engine} c={c} />
      </div>
      <div className="tab-panel" hidden={tab !== 'features'}>
        <FeaturesTab engine={engine} c={c} locks={locks} />
      </div>
      <div className="tab-panel" hidden={tab !== 'log'}>
        <LogTab engine={engine} c={c} />
      </div>
    </div>
  );
}
