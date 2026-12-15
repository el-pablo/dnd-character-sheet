// Shared party dice log — the React equivalent of sharedLogHtml /
// dmSharedLogHtml in js/rolls.js. The roster panel; the DM view
// always sees the log (even when hidden from the roster) plus the
// hide toggle.
import React from 'react';
import { useEngine } from '../state/store.js';

function entryTime(e) {
  try {
    if (e && e.t) return new Date(e.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch (err) {}
  return '';
}

function SharedLogEntry({ e }) {
  return (
    <div className="log-row">
      <span className="small-txt muted">{entryTime(e)}</span>{' '}
      <strong>{e.charName || '—'}</strong> {e.label || ''} — <strong>{e.total}</strong>
      {e.detail ? <span className="small-txt muted"> {e.detail}</span> : ''}
    </div>
  );
}

export function SharedLog() {
  const eng = useEngine();
  const doc = eng.rolls;
  if (!eng.rollsInitDone) {
    if (eng.rollsKnownAbsent) {
      return (
        <section className="panel" id="sharedDiceLog">
          <h2>Party dice log</h2>
          <p className="small-txt muted">The shared dice log isn't set up for this link yet — rolls are only in each character's own log.</p>
        </section>
      );
    }
    return (
      <section className="panel" id="sharedDiceLog">
        <h2>Party dice log</h2>
        <p className="small-txt muted">Loading the shared dice log…</p>
      </section>
    );
  }
  if (doc.hidden) {
    return (
      <section className="panel" id="sharedDiceLog">
        <h2>Party dice log</h2>
        <p className="small-txt muted">Hidden by the DM — rolls are still logged, but only the DM can see them here. (The DM hide is a toggle on the DM's browser, not a login.)</p>
        {eng.rollsStatus ? <p className="small-txt muted">{eng.rollsStatus}</p> : null}
      </section>
    );
  }
  if (!doc.entries.length) {
    return (
      <section className="panel" id="sharedDiceLog">
        <h2>Party dice log</h2>
        <p className="small-txt muted">No rolls yet — the next roll anyone makes shows up here.</p>
      </section>
    );
  }
  const rows = doc.entries.slice(-10).reverse();
  return (
    <section className="panel" id="sharedDiceLog">
      <h2>Party dice log</h2>
      <div className="dice-log">
        {rows.map((e, i) => <SharedLogEntry key={e.uid || i} e={e} />)}
      </div>
      {eng.rollsStatus ? <p className="small-txt muted">{eng.rollsStatus}</p> : null}
    </section>
  );
}

export function DmSharedLog() {
  const eng = useEngine();
  const doc = eng.rolls;
  const hidden = eng.rollsIsHidden();
  let body;
  if (!eng.rollsInitDone) {
    body = eng.rollsKnownAbsent
      ? <p className="small-txt muted">The shared dice log isn't set up for this link yet.</p>
      : <p className="small-txt muted">Loading the shared dice log…</p>;
  } else if (!doc.entries.length) {
    body = <p className="small-txt muted">No rolls yet.</p>;
  } else {
    body = (
      <div className="dice-log">
        {doc.entries.slice().reverse().map((e, i) => <SharedLogEntry key={e.uid || i} e={e} />)}
      </div>
    );
  }
  return (
    <section className="panel" id="dmSharedDiceLog">
      <h2>Party dice log</h2>
      <p className="small-txt muted" style={{ margin: '0 0 8px' }}>
        Everyone's rolls, newest first.
        {hidden ? <strong> Hidden from the roster right now.</strong> : ' Shown on the roster.'}
        {' '}Hiding is a toggle on this browser, not a login — anyone opening this DM view can show it again.
      </p>
      <div style={{ margin: '0 0 8px' }}>
        <button className="small" onClick={() => eng.setRollsHidden(!hidden)}>
          {hidden ? 'Show party dice log' : 'Hide party dice log'}
        </button>
      </div>
      {body}
      {eng.rollsStatus ? <p className="small-txt muted">{eng.rollsStatus}</p> : null}
    </section>
  );
}
