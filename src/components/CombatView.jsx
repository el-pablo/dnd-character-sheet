// DM Combat view — the React equivalent of renderDM() in
// js/combat.js. Reached from the Party Roster, never from inside a
// character sheet. Turn order, waiting list, Party HP, Add a foe,
// shared dice log (always visible here, with hide toggle).
import React, { useRef, useState } from 'react';
import { useEngine } from '../state/store.js';
import { navigate } from '../hooks/useHashRoute.js';
import {
  combatStart, combatEnd, combatNext, combatSetCurrent, combatReroll,
  combatDmRollInit, combatAddManual, combatRerollAll, combatRemoveEntry,
  combatFoeHp, dmPartyHp, foeHpState, combatEntryName, combatPending,
  combatWaiting, hpState, hpPct, isDown, isBloodied,
} from '../actions/combat.js';
import { fmtMod } from '../lib/util.js';
import { DmSharedLog } from './SharedLog.jsx';

function TurnRow({ e, i, eng, isDm }) {
  const combat = eng.combat;
  const nextIdx = (combat.current + 1) % combat.entries.length;
  const isCurrent = combat.started && i === combat.current;
  const isNext = combat.started && combat.entries.length > 1 && i === nextIdx;
  const state = foeHpState(e);
  return (
    <div>
      <div className={'turn-row' + (isCurrent ? ' turn-current' : '')}>
        <span className="tinit">{i + 1}.</span>
        <span className="tname">{combatEntryName(eng, e)}{e.manual ? <span className="small-txt muted"> (foe)</span> : ''}</span>
        {isCurrent ? <span className="turn-now">▶ Your turn</span>
          : isNext ? <span className="turn-next">You're up next</span> : null}
        <span className="tinit">Init {e.initiative} <span className="small-txt muted">(d20 {e.roll} {fmtMod(e.initBonus)})</span></span>
        {e.manual && e.hp ? (
          <span className="tinit">HP {e.hp.current} / {e.hp.max}{e.ac != null ? ' · AC ' + e.ac : ''}</span>
        ) : null}
        {state ? <span className="ph-tag">{state}</span> : null}
        {combat.started && i !== combat.current ? (
          <button className="small" title={'Make it ' + combatEntryName(eng, e) + "'s turn"} onClick={() => combatSetCurrent(eng, e.id)}>⏵ Turn</button>
        ) : null}
        <button className="small" onClick={() => combatReroll(eng, e.id)}>Re-roll</button>
        {e.manual ? (
          <button className="small danger" aria-label="Remove foe" onClick={() => combatRemoveEntry(eng, e.id)}>✕</button>
        ) : null}
      </div>
      {e.manual && e.hp ? <FoeHpRow e={e} eng={eng} /> : null}
    </div>
  );
}

function FoeHpRow({ e, eng }) {
  const amtRef = useRef(null);
  // Amount inputs are uncontrolled and read at click time (vanilla):
  // a re-render must not wipe a typed amount.
  return (
    <div className="dm-foe-hp">
      <input type="number" ref={amtRef} placeholder="Amount" min="0" aria-label={'Damage or healing amount for ' + e.name} />
      <button className="small" onClick={() => combatFoeHp(eng, e.id, amtRef.current ? amtRef.current.value : 0, false)}>Damage</button>
      <button className="small primary" onClick={() => combatFoeHp(eng, e.id, amtRef.current ? amtRef.current.value : 0, true)}>Heal</button>
    </div>
  );
}

function PartyHpRow({ ch, eng }) {
  const amtRef = useRef(null);
  const state = hpState(ch);
  const pct = hpPct(ch);
  return (
    <div className="dm-party-row">
      <button className="small" title={'Open ' + ch.name + ' — Combat tab'} onClick={() => navigate('#/character/' + ch.id)}> {ch.name}</button>
      <span className="dp-hp">{ch.hp.current} / {ch.hp.max}{ch.hp.temp > 0 ? ' (+' + ch.hp.temp + ' temp)' : ''}</span>
      <span className="hpbar"><span className={'hpfill' + (isBloodied(ch) || isDown(ch) ? ' bloodied-fill' : '')} style={{ width: pct + '%' }} /></span>
      {isDown(ch) ? <span className="ph-tag">Down</span> : isBloodied(ch) ? <span className="ph-tag">⚠ Bloodied</span> : null}
      <input type="number" ref={amtRef} placeholder="Amount" min="0" aria-label={'Damage or healing amount for ' + ch.name} />
      <button className="small" onClick={() => dmPartyHp(eng, ch.id, amtRef.current ? amtRef.current.value : 0, false)}>Damage</button>
      <button className="small primary" onClick={() => dmPartyHp(eng, ch.id, amtRef.current ? amtRef.current.value : 0, true)}>Heal</button>
    </div>
  );
}

function AddFoeForm({ eng }) {
  const [name, setName] = useState('');
  const [init, setInit] = useState('');
  const [hp, setHp] = useState('');
  const [ac, setAc] = useState('');
  const nameRef = useRef(null);
  const add = () => {
    const n = name.trim();
    if (!n) {
      if (nameRef.current) nameRef.current.focus();
      return;
    }
    combatAddManual(eng, n, init, { hpMax: hp, ac });
    // Inputs are NOT cleared after adding (vanilla has no reset).
  };
  return (
    <section className="panel">
      <h2>Add a foe</h2>
      <p className="small-txt muted">Only the name is required. Leave Initiative blank to roll a d20; leave HP max blank for 10.</p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input ref={nameRef} value={name} onChange={(e) => setName(e.target.value)} placeholder="Foe name — e.g. Goblin" style={{ flex: 2, minWidth: 140 }} />
        <input type="number" value={init} onChange={(e) => setInit(e.target.value)} placeholder="Initiative (blank = roll)" style={{ maxWidth: 170 }} aria-label="Initiative" />
        <input type="number" value={hp} onChange={(e) => setHp(e.target.value)} placeholder="HP max (blank = 10)" min="1" style={{ maxWidth: 150 }} aria-label="HP max" />
        <input type="number" value={ac} onChange={(e) => setAc(e.target.value)} placeholder="AC (optional)" min="0" style={{ maxWidth: 130 }} aria-label="Armour class" />
        <button className="small primary" onClick={add}>+ Add foe</button>
      </div>
    </section>
  );
}

export default function CombatView() {
  const eng = useEngine();
  const combat = eng.combat;
  const waiting = combatWaiting(eng);
  const pending = combat.active ? combatPending(eng) : [];
  const characters = eng.party.characters;

  return (
    <div>
      <h1 className="display" style={{ fontSize: 26, margin: '0 0 4px' }}>⚔ DM Combat</h1>
      <p className="muted">Foes live in this encounter only — never on a player's sheet. The turn order is shared with the whole party.</p>
      <p className="muted small-txt combat-sync-status">{eng.ui.combatStatus || eng.getSyncStatusText()}</p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
        <button className="small" onClick={() => navigate('#/roster')}>← Back to roster</button>
        {combat.active ? (
          <>
            {combat.started ? <button className="small primary" onClick={() => combatNext(eng)}>Next turn →</button> : null}
            <button className="small" onClick={() => combatRerollAll(eng)}>Re-roll all</button>
            <button className="small danger" onClick={() => combatEnd(eng)}>End combat</button>
          </>
        ) : (
          <button className="small primary" onClick={() => combatStart(eng)}>⚔ Start combat — players roll their own initiative</button>
        )}
      </div>
      {eng.fightMode ? (
        <div className="fight-badge">⚔ FIGHT MODE — {waiting ? 'waiting for initiative' : 'Round ' + combat.round}</div>
      ) : null}

      <section className="panel">
        <h2>⚔ Turn order{combat.active ? (waiting ? ' — waiting for initiative' : ' — Round ' + combat.round) : ''}</h2>
        {!combat.entries.length && !combat.active ? (
          <p className="muted small-txt">No combatants yet — start combat, then each player rolls… Add foes below.</p>
        ) : null}
        {!combat.entries.length && combat.active && !pending.length ? (
          <p className="muted small-txt">No combatants yet — add foes below.</p>
        ) : null}
        {combat.entries.length ? (
          <div className="turn-order">
            {combat.entries.map((e, i) => <TurnRow key={e.id} e={e} i={i} eng={eng} isDm />)}
          </div>
        ) : null}
        {pending.length ? (
          <div>
            <h3 className="mt">Waiting for initiative</h3>
            <p className="small-txt"><strong>Waiting on: {pending.map((c) => c.name).join(', ')}</strong></p>
            <p className="small-txt muted">
              {waiting
                ? 'The turn order forms once everyone has rolled. Each player rolls on their own sheet — or roll for them here if they are away.'
                : 'Joined mid-combat — roll to join the order.'}
            </p>
            {pending.map((ch) => (
              <div key={ch.id} className="turn-row">
                <span className="tname">{ch.name}</span>
                <span className="small-txt muted">hasn't rolled yet</span>
                <button className="small primary" onClick={() => combatDmRollInit(eng, ch.id)}>Roll initiative</button>
              </div>
            ))}
          </div>
        ) : null}
      </section>

      <section className="panel">
        <h2>Party HP</h2>
        {!characters.length ? (
          <p className="muted small-txt">No party characters yet — add one from the roster first.</p>
        ) : (
          characters.map((ch) => <PartyHpRow key={ch.id} ch={ch} eng={eng} />)
        )}
      </section>

      <AddFoeForm eng={eng} />
      <DmSharedLog />
    </div>
  );
}
