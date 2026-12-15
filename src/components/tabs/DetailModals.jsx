// Spell + feature detail modals — the React equivalent of
// openSpellDetail / openFeatureDetail in js/combat.js:1077–1200.
// Both are wide modals opened through useModal().openModal; closing
// returns to the tab exactly where the user was (modal, not inline
// expansion).
//
// Spell detail: homebrew first (stored description), then the SRD
// via dnd5eapi.co (cached by API index, staleness-guarded by
// spellDetailFor), with honest fallbacks — a spell with no SRD match
// says so instead of inventing text. Feature detail: the description
// stored on the feature itself, editable in the popup when the
// limited-features section is unlocked.

import React, { useState, useEffect, useRef } from 'react';
import { syncClone } from '../../lib/sync/sync-diff.js';
import { SRD_DATA } from '../../lib/srd.js';
import { findHomebrew } from '../../lib/constants.js';

const spellDetailCache = {};
let spellDetailFor = null;

function apiBaseFor(engine) {
  return engine && engine.party && engine.party.ruleset === '5e2024'
    ? 'https://www.dnd5eapi.co/api/2024'
    : 'https://www.dnd5eapi.co/api/2014';
}

function srdSpellIndexFor(name) {
  const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s*\(.*\)\s*$/, '');
  const n = norm(name);
  const list = (SRD_DATA && SRD_DATA.SPELLS_2014) || [];
  for (let i = 0; i < list.length; i++) if (norm(list[i][0]) === n) return i;
  return null;
}

function SpellDetailContent({ engine, sp }) {
  const [detail, setDetail] = useState(null); // null = loading
  const [failed, setFailed] = useState(false);
  const me = sp.id || sp.name;

  useEffect(() => {
    // Homebrew first: a homebrew spell carries its own description.
    const hb = findHomebrew('spells', sp.name);
    if (hb) {
      setDetail({
        facts: (+sp.level === 0 ? 'Cantrip' : 'Level ' + sp.level) + ' · Homebrew' + (hb.school ? ' · ' + hb.school : ''),
        bodyHtml: null,
        bodyText: hb.description || 'No description.',
        source: 'Homebrew spell',
      });
      return;
    }
    const idx = srdSpellIndexFor(sp.name);
    if (idx === null) {
      setDetail({
        facts: null,
        bodyHtml: null,
        bodyText: "No full description available — this spell isn't in the SRD spell list, so only the short notes above are stored for it.",
        source: null,
      });
      return;
    }
    const apiIdx = SRD_DATA.SPELLS_2014[idx][2];
    if (spellDetailCache[apiIdx]) {
      setDetail(spellDetailCache[apiIdx]);
      return;
    }
    setDetail(null);
    setFailed(false);
    fetch(apiBaseFor(engine) + '/spells/' + apiIdx)
      .then((r) => r.json())
      .then((d) => {
        const facts = [];
        if (d.casting_time) facts.push('Casting time: ' + d.casting_time);
        if (d.range) facts.push('Range: ' + d.range);
        if (d.components && d.components.length) facts.push('Components: ' + d.components.join(', ') + (d.material ? ' (' + d.material + ')' : ''));
        if (d.duration) facts.push('Duration: ' + d.duration);
        if (d.school && d.school.name) facts.push('School: ' + d.school.name);
        const paras = (d.desc || []).slice();
        if (d.higher_level && d.higher_level.length) paras.push('At higher levels: ' + d.higher_level.join(' '));
        const next = {
          facts: facts.length ? facts.join(' · ') : null,
          bodyHtml: null,
          bodyParas: paras.length ? paras : ['No description in the SRD entry.'],
          source: 'SRD via dnd5eapi.co',
        };
        spellDetailCache[apiIdx] = next;
        if (spellDetailFor === me) setDetail(next);
      })
      .catch(() => {
        if (spellDetailFor === me) setFailed(true);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sp.id, sp.name]);

  return (
    <div>
      <h2 className="serif" style={{ marginTop: 0 }}>{sp.name}</h2>
      <p className="small-txt muted">{+sp.level === 0 ? 'Cantrip' : 'Level ' + sp.level}</p>
      {detail === null && !failed ? (
        <p>Loading full description…</p>
      ) : failed ? (
        <p>Couldn't load the full description — check your connection and try again.</p>
      ) : (
        <div>
          {detail.facts ? <p className="small-txt">{detail.facts}</p> : null}
          {detail.bodyParas ? detail.bodyParas.map((p, i) => <p key={i}>{p}</p>) : null}
          {detail.bodyText ? <p>{detail.bodyText}</p> : null}
          {detail.source ? <p className="small-txt muted">{detail.source}</p> : null}
        </div>
      )}
      {sp.notes ? (
        <p className="small-txt"><strong>Your notes:</strong> {sp.notes}</p>
      ) : null}
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 14 }}>
        <button id="spellDetailClose">Close</button>
      </div>
    </div>
  );
}

// openSpellDetail(engine, modal, sp) — modal is the useModal() value.
// The Close button is wired by the Modal provider's ✕ button and by
// the button below; both just close (the provider renders its own ✕,
// so the in-content Close button closes via the same context — it is
// given an onClick by the caller through modal.closeModal).
export function openSpellDetail(engine, modal, sp) {
  if (!sp) return;
  spellDetailFor = sp.id || sp.name;
  modal.openModal(
    <SpellDetailCloser modal={modal}>
      <SpellDetailContent engine={engine} sp={sp} />
    </SpellDetailCloser>,
    { wide: true }
  );
}

// The modal content needs a way to close itself: wrap the detail
// content so its Close button calls modal.closeModal().
function SpellDetailCloser({ modal, children }) {
  return (
    <div onClick={(e) => {
      if (e.target && e.target.id === 'spellDetailClose') { spellDetailFor = null; modal.closeModal(); }
    }}>
      {children}
    </div>
  );
}

function FeatureDetailContent({ engine, modal, charId, feature, locked }) {
  const taRef = useRef(null);
  const left = Math.max(0, (+feature.max || 0) - (+feature.used || 0));
  const recharge = feature.recharge === 'short' ? 'Short rest' : feature.recharge === 'long' ? 'Long rest' : 'No recharge';
  const desc = String(feature.description || '').trim();

  const saveDescription = () => {
    const cc = engine.activeChar(charId);
    if (!cc) { modal.closeModal(); return; }
    const ff = (cc.limitedFeatures || []).find((x) => x.id === feature.id);
    if (!ff) { modal.closeModal(); return; }
    const before = syncClone(cc);
    ff.description = taRef.current ? String(taRef.current.value || '') : '';
    modal.closeModal();
    engine.recordCharacterFieldChanges(cc.id, before, cc, false);
    engine.saveParty();
  };

  return (
    <div>
      <h2 className="serif" style={{ marginTop: 0 }}>{feature.name}</h2>
      <p className="small-txt muted">{left} / {(+feature.max || 0)} uses left · {recharge}</p>
      {desc
        ? desc.split(/\n+/).map((p, i) => <p key={i}>{p}</p>)
        : <p>No description stored for this feature yet.</p>}
      {!locked ? (
        <div>
          <label className="small-txt" htmlFor="featureDetailText" style={{ display: 'block', marginTop: 12 }}>Description</label>
          <textarea
            id="featureDetailText"
            ref={taRef}
            rows="5"
            style={{ width: '100%', boxSizing: 'border-box' }}
            placeholder="Write the full description of this feature…"
            defaultValue={feature.description || ''}
          />
        </div>
      ) : null}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
        {!locked ? <button id="featureDetailSave" className="primary" onClick={saveDescription}>Save description</button> : null}
        <button id="featureDetailClose" onClick={() => modal.closeModal()}>Close</button>
      </div>
    </div>
  );
}

export function openFeatureDetail(engine, modal, charId, feature, locked) {
  if (!feature) return;
  modal.openModal(
    <FeatureDetailContent engine={engine} modal={modal} charId={charId} feature={feature} locked={!!locked} />,
    { wide: true }
  );
}
