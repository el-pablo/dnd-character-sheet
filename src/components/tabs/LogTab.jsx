// Log tab — personal dice log (logHtml equivalent) + dice buttons.
// Spec §6.1. This is the PERSONAL log (c.diceLog, max 60, synced via
// appendRoll intents except non-numeric totals); the shared party log
// lives on the roster, not here.

import React from 'react';
import { rollDieButton, clearLog } from '../../actions/party.js';

export default function LogTab({ engine, c }) {
  const charId = c.id;
  return (
    <section className="panel">
      <h2>Dice log</h2>
      <div className="dice-row mb">
        {[4, 6, 8, 10, 12, 20, 100].map((d) => (
          <button key={d} onClick={() => rollDieButton(engine, charId, d)}>d{d}</button>
        ))}
      </div>
      <div className="log" id="diceLog">
        {!c.diceLog.length ? (
          <p className="muted small-txt" style={{ margin: 0 }}>No rolls yet. Tap any modifier, skill, save or attack to roll.</p>
        ) : c.diceLog.map((l, i) => (
          <div key={l.uid || i} className={'log-item ' + (l.kind || '')}>
            <span className="lt">{l.total}</span> · {l.label}<br />
            <span className="muted">{l.detail} · {l.t}</span>
          </div>
        ))}
      </div>
      {c.diceLog.length ? (
        <button className="small mt" id="clearLog" onClick={() => clearLog(engine, charId)}>Clear log</button>
      ) : null}
    </section>
  );
}
