// Combat tab — turn-order tracker (player variant), down box,
// attacks & weapons, combat numbers (big stats, HP, hit dice & death
// saves, conditions). Spec §5.
//
// Player-variant tracker: party re-roll only (foe Re-roll hidden),
// foe HP shown as text with no AC and no foe controls, no jump /
// delete. Turn controls: End my turn only on the sheet of the
// character whose turn it is, Re-roll all, End combat. Death saves
// render in exactly one place: the down box when fightMode && 0 HP,
// otherwise the Combat numbers panel.

import React, { useRef } from 'react';
import { CONDITIONS } from '../../lib/constants.js';
import { mod, fmtMod } from '../../lib/util.js';
import { hpChange, addAttack, deleteAttack, rollAttack, rollDamage, toggleCondition } from '../../actions/party.js';
import {
  rollInitiative, combatStart, combatEnd, combatNext, combatRollAll, combatReroll,
  combatPending, combatWaiting, combatEntryName, foeHpState, isDown, isBloodied, hpPct,
} from '../../actions/combat.js';
import { Field, SelectField, RowField, LockButton, DeathSaves } from './sheetHelpers.jsx';

export default function CombatTab({ engine, c, locks }) {
  const charId = c.id;
  const combat = engine.combat;
  const fightMode = engine.fightMode;
  const inCombat = fightMode || combat.active;
  const down = isDown(c);
  const bloodied = isBloodied(c);
  const downBox = fightMode && down;
  const cbLocked = locks.isLocked(c, 'combat');
  const atLocked = locks.isLocked(c, 'attacks');
  const init = mod(c.abilities.dex) + (+c.initMisc || 0);
  const hpAmtRef = useRef(null);

  const hpAmt = () => Math.max(0, +(hpAmtRef.current ? hpAmtRef.current.value : 0) || 0);

  // ---- Turn-order tracker (player variant) ----
  let trackerHtml = null;
  if (inCombat) {
    const trWaiting = combatWaiting(engine);
    const trPend = combat.active ? combatPending(engine) : [];
    const myEntry = (combat.entries || []).find((e) => e.charId === c.id) || null;
    const myTurn = combat.started && combat.entries.length
      && combat.current < combat.entries.length
      && combat.entries[combat.current].charId === c.id;
    const curName = combat.started && combat.entries.length ? combatEntryName(engine, combat.entries[combat.current]) : '';
    trackerHtml = (
      <section className="panel">
        <h2>⚔ Turn order{combat.active ? (trWaiting ? ' — waiting for initiative' : ' — Round ' + combat.round) : ''}</h2>
        {trWaiting ? (
          <p className="small-txt" style={{ margin: '0 0 8px' }}>
            <strong>Combat has started — roll initiative!</strong> Everyone rolls their own (d20 + Dex mod). The turn order forms once the whole party has rolled.
          </p>
        ) : null}
        {!combat.entries.length && !trPend.length ? (
          <p className="muted small-txt">No combatants yet — tap Re-roll all to roll initiative for the party.</p>
        ) : (
          <div>
            {combat.entries.length ? (
              <div className="turn-order">
                {combat.entries.map((e, i) => {
                  const nextIdx = (combat.current + 1) % combat.entries.length;
                  const st = foeHpState(e);
                  return (
                    <div key={e.id} className={'turn-row' + (combat.started && i === combat.current ? ' turn-current' : '')}>
                      <span className="tinit">{i + 1}.</span>
                      <span className="tname">
                        {combatEntryName(engine, e)}
                        {e.manual ? <span className="small-txt muted"> (foe)</span> : null}
                      </span>
                      {combat.started && i === combat.current
                        ? <span className="turn-now">▶ Your turn</span>
                        : (combat.started && combat.entries.length > 1 && i === nextIdx
                          ? <span className="turn-next">You&apos;re up next</span> : null)}
                      <span className="tinit">
                        Init {e.initiative} <span className="small-txt muted">(d20 {e.roll} {fmtMod(e.initBonus)})</span>
                      </span>
                      {e.manual && e.hp ? (
                        <span>
                          <span className="tinit">HP {e.hp.current} / {e.hp.max}</span>
                          {st ? <span className="ph-tag">{st}</span> : null}
                        </span>
                      ) : null}
                      {e.manual ? null : (
                        <button className="small" onClick={() => combatReroll(engine, e.id)}>Re-roll</button>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : null}
            {trPend.length ? (
              <div>
                <p className="small-txt mt" style={{ marginBottom: 6 }}>
                  <strong>Waiting on: {trPend.map((p) => p.name).join(', ')}</strong>
                </p>
                {!myEntry ? (
                  <button className="small primary" id="combatRollInit" onClick={() => rollInitiative(engine, charId)}>
                    ⚔ Roll initiative (d20 {fmtMod(init)})
                  </button>
                ) : (
                  <p className="small-txt muted" style={{ margin: 0 }}>
                    You rolled {myEntry.initiative} — waiting on {trPend.map((p) => p.name).join(', ')}.
                  </p>
                )}
              </div>
            ) : null}
          </div>
        )}
        <div className="mt" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {myTurn ? <button className="small primary" id="combatEndTurn" onClick={() => combatNext(engine)}>End my turn</button> : null}
          <button className="small" id="combatRollAll" onClick={() => combatRollAll(engine)}>Re-roll all</button>
          <button className="small danger" id="combatEnd" onClick={() => combatEnd(engine)}>End combat</button>
        </div>
        <p className="small-txt muted mt">
          {trWaiting
            ? "No one's turn yet — the order forms once everyone has rolled."
            : myTurn
              ? 'Your turn — ending it advances to the next combatant.'
              : "It's " + curName + "'s turn."}
        </p>
        <p className="small-txt muted combat-sync-status">{engine.ui.combatStatus}</p>
        <p className="small-txt muted">Foes are added by the DM in the DM Combat view (Party Roster → ⚔ DM Combat).</p>
      </section>
    );
  } else {
    trackerHtml = (
      <section className="panel">
        <h2>⚔ Start combat</h2>
        <p className="small-txt muted" style={{ margin: '0 0 8px' }}>
          Not in combat yet. Start combat to open the encounter — every player then rolls their own initiative, and the turn order forms once the whole party has rolled.
        </p>
        <button className="small primary" id="combatStart" onClick={() => combatStart(engine)}>
          ⚔ Start combat — players roll their own initiative
        </button>
      </section>
    );
  }

  const pct = hpPct(c);
  const hpBarLabel = down ? 'Down — 0 HP' : bloodied ? '⚠ Bloodied — ' + c.hp.current + ' / ' + c.hp.max + ' HP' : c.hp.current + ' / ' + c.hp.max + ' HP';

  return (
    <div>
      {trackerHtml}

      {downBox ? (
        <section className="panel down-box">
          <h2>⚠ {c.name} is down</h2>
          <p className="small-txt" style={{ margin: '0 0 8px' }}>
            At 0 HP — roll death saves. Three successes and you stabilise; three failures and you die. A natural 20 brings you back up with 1 HP.
          </p>
          <DeathSaves engine={engine} charId={charId} c={c} />
        </section>
      ) : null}

      <section className="panel">
        <h2>Attacks &amp; weapons <LockButton locked={atLocked} onToggle={() => locks.toggleLock(charId, 'attacks', atLocked)} /></h2>
        <p className="small-txt muted" style={{ margin: '0 0 8px' }}>Tap Attack to roll, Damage for damage.</p>
        {c.attacks.length ? (
          <table>
            <thead><tr><th>Name</th><th>Atk bonus</th><th>Damage</th><th>Type</th><th></th></tr></thead>
            <tbody>
              {c.attacks.map((a, i) => (
                <tr key={a.id || i}>
                  <td><RowField engine={engine} charId={charId} arr="attacks" row={a} idx={i} fieldKey="name" readOnly={atLocked} /></td>
                  <td><RowField engine={engine} charId={charId} arr="attacks" row={a} idx={i} fieldKey="bonus" type="number" style={{ maxWidth: 76 }} readOnly={atLocked} /></td>
                  <td><RowField engine={engine} charId={charId} arr="attacks" row={a} idx={i} fieldKey="damage" style={{ maxWidth: 110 }} readOnly={atLocked} /></td>
                  <td><RowField engine={engine} charId={charId} arr="attacks" row={a} idx={i} fieldKey="damageType" style={{ maxWidth: 100 }} readOnly={atLocked} /></td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <button className="small primary" onClick={() => rollAttack(engine, charId, a.id)}>Attack</button>{' '}
                    <button className="small" onClick={() => rollDamage(engine, charId, a.id, false)}>Damage</button>{' '}
                    <button className="small" onClick={() => rollDamage(engine, charId, a.id, true)}>Crit damage</button>
                    {atLocked ? null : (
                      <span> <button className="small danger" aria-label="Delete attack" onClick={() => deleteAttack(engine, charId, a.id)}>✕</button></span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="muted small-txt">No attacks yet — add a weapon below, or import from Foundry.</p>
        )}
        {atLocked ? null : <button className="small mt" id="addAttack" onClick={() => addAttack(engine, charId)}>+ Add attack</button>}
      </section>

      <section className="panel">
        <h2>Combat <LockButton locked={cbLocked} onToggle={() => locks.toggleLock(charId, 'combat', cbLocked)} /></h2>
        <div className="big-stats mb">
          <div className="big-stat"><div className="v">{c.ac}</div><div className="k">Armour Class</div></div>
          <div className="big-stat">
            <div className="v" role="button" style={{ cursor: 'pointer' }} onClick={() => rollInitiative(engine, charId)}>{fmtMod(init)}</div>
            <div className="k">Initiative — tap to roll</div>
          </div>
          <div className="big-stat"><div className="v">{c.speed}</div><div className="k">Speed (ft)</div></div>
        </div>
        <div className="three">
          <div><label>Armour Class</label><Field engine={engine} charId={charId} path="ac" value={c.ac} type="number" readOnly={cbLocked} /></div>
          <div><label>Speed (ft)</label><Field engine={engine} charId={charId} path="speed" value={c.speed} type="number" readOnly={cbLocked} /></div>
          <div><label>Initiative misc.</label><Field engine={engine} charId={charId} path="initMisc" value={c.initMisc} type="number" readOnly={cbLocked} /></div>
        </div>
        <h3>Hit points</h3>
        <div className="hpbar hpbar-big"><div className={'hpfill' + ((bloodied || down) ? ' bloodied-fill' : '')} style={{ width: pct + '%' }} /></div>
        <div className="small-txt" style={{ margin: '0 0 8px' }}>{hpBarLabel}</div>
        <div className="hp-grid">
          <div><label>Current HP</label><Field engine={engine} charId={charId} path="hp.current" value={c.hp.current} type="number" /></div>
          <div><label>Max HP</label><Field engine={engine} charId={charId} path="hp.max" value={c.hp.max} type="number" /></div>
          <div><label>Temp HP</label><Field engine={engine} charId={charId} path="hp.temp" value={c.hp.temp} type="number" /></div>
        </div>
        <div className="hp-actions">
          <input type="number" ref={hpAmtRef} id="hpAmtC" placeholder="Amount" min="0" />
          <button id="hpDamageC" onClick={() => hpChange(engine, charId, hpAmt(), false)}>Take damage</button>
          <button id="hpHealC" className="primary" onClick={() => hpChange(engine, charId, hpAmt(), true)}>Heal</button>
        </div>
        <h3>Hit dice &amp; death saves</h3>
        <div className="three">
          <div>
            <label>Hit die</label>
            <SelectField engine={engine} charId={charId} path="hitDice.die" value={c.hitDice.die} disabled={cbLocked}>
              {[6, 8, 10, 12].map((d) => <option key={d} value={d}>d{d}</option>)}
            </SelectField>
          </div>
          <div><label>Hit dice total</label><Field engine={engine} charId={charId} path="hitDice.total" value={c.hitDice.total} type="number" readOnly={cbLocked} /></div>
          <div><label>Hit dice used</label><Field engine={engine} charId={charId} path="hitDice.used" value={c.hitDice.used} type="number" /></div>
        </div>
        {downBox ? null : <DeathSaves engine={engine} charId={charId} c={c} />}
        <h3>Conditions</h3>
        <div className="cond-grid">
          {CONDITIONS.map((x) => (
            <button
              key={x}
              className={'small cond-btn' + ((c.conditions || []).indexOf(x) >= 0 ? ' on' : '')}
              onClick={() => toggleCondition(engine, charId, x)}
            >
              {x}
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
