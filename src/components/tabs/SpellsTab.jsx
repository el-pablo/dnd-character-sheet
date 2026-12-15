// Spells tab — compact spell rows (issue #24), prepared-only filter
// (issue #25, per-browser toggle, right-aligned compact), cast at
// level + Cast (upcasting spends the chosen level's slot), slot pips
// (one tap toggles exactly one slot) + slot max +/- in the group
// headers, spell details popup (issue #22 style modal). Spec §3.

import React, { useState } from 'react';
import { ABILITIES, ABILITY_FULL } from '../../lib/constants.js';
import { mod, fmtMod, profBonus } from '../../lib/util.js';
import { addSpell, deleteSpell, toggleSlot, adjustSlotMax, castSpell } from '../../actions/party.js';
import { RowField, RowCheck, SelectField, LockButton } from './sheetHelpers.jsx';
import { openSpellDetail } from './DetailModals.jsx';
import { useModal } from '../Modal.jsx';

export default function SpellsTab({ engine, c, locks }) {
  const charId = c.id;
  const modal = useModal();
  const spAbLocked = locks.isLocked(c, 'spellAbility');
  const spLocked = locks.isLocked(c, 'spells');
  // Prepared-only is per-browser view state (vanilla: a module global,
  // not stored on the character, not synced, no intent, no rev).
  const [preparedOnly, setPreparedOnly] = useState(false);
  // Cast-at-level choice per spell id (local view state).
  const [castLevels, setCastLevels] = useState({});

  const pb = profBonus(c.level);
  const spellMod = mod(c.abilities[c.spellcastingAbility]);
  const dc = 8 + pb + spellMod;
  const atk = fmtMod(pb + spellMod);

  // Group by level (clamped 0–9), levels ascending, only levels
  // present. Indices stay global (into c.spells) so handlers work.
  const byLevel = {};
  c.spells.forEach((sp, i) => {
    const lv = Math.max(0, Math.min(9, +sp.level || 0));
    (byLevel[lv] = byLevel[lv] || []).push({ sp, i });
  });

  let anyVisible = false;
  const groups = Object.keys(byLevel).map(Number).sort((a, b) => a - b).map((lv) => {
    let rows = byLevel[lv];
    if (preparedOnly) rows = rows.filter((row) => +row.sp.level === 0 || !!row.sp.prepared);
    if (!rows.length) return null;
    anyVisible = true;
    const slot = c.spellSlots[lv];
    let head = lv === 0 ? 'Cantrips' : 'Level ' + lv;
    if (lv !== 0) head += slot && slot.max > 0 ? ' — ' + (slot.max - slot.used) + ' of ' + slot.max + ' slots left' : ' — no slots';
    return { lv, rows, slot, head };
  }).filter(Boolean);

  return (
    <section className="panel">
      <h2>Spells <LockButton locked={spLocked} onToggle={() => locks.toggleLock(charId, 'spells', spLocked)} /></h2>
      <h3>Spellcasting <LockButton locked={spAbLocked} onToggle={() => locks.toggleLock(charId, 'spellAbility', spAbLocked)} /></h3>
      <div className="two">
        <div>
          <label>Spellcasting ability</label>
          <SelectField engine={engine} charId={charId} path="spellcastingAbility" value={c.spellcastingAbility} disabled={spAbLocked}>
            {ABILITIES.map(([k]) => <option key={k} value={k}>{ABILITY_FULL[k]}</option>)}
          </SelectField>
        </div>
        <div>
          <label>Spell save DC / attack</label>
          <input value={'DC ' + dc + ' · attack ' + atk} readOnly />
        </div>
      </div>

      <div className="spell-filter-row">
        <label className="spell-filter" title="Show only prepared spells and cantrips">
          <input type="checkbox" id="spellPreparedOnly" checked={preparedOnly} onChange={(e) => setPreparedOnly(e.target.checked)} />
          {' '}<span>Prepared only</span>
        </label>
      </div>

      {c.spells.length ? (
        <div>
          {groups.map(({ lv, rows, slot, head }) => (
            <div key={lv}>
              <div className="spell-group-head">
                <h3 className="spell-group-h">{head}</h3>
                {lv !== 0 && slot && slot.max > 0 ? (
                  <span className="slot-pips">
                    {Array.from({ length: slot.max }, (_, s) => (
                      <button
                        key={s}
                        className={'slot-pip' + (s < slot.used ? ' used' : '')}
                        data-slot-hdr="1"
                        onClick={() => toggleSlot(engine, charId, lv, s)}
                      >
                        {s < slot.used ? '✕' : '◆'}
                      </button>
                    ))}
                  </span>
                ) : null}
                {lv !== 0 && !spLocked ? (
                  <span style={{ marginLeft: 'auto', display: 'flex', gap: 5 }}>
                    <button className="small" onClick={() => adjustSlotMax(engine, charId, lv, 1)}>+ slot</button>
                    <button className="small" onClick={() => adjustSlotMax(engine, charId, lv, -1)}>− slot</button>
                  </span>
                ) : null}
              </div>
              <div className="spell-group">
                {rows.map(({ sp, i }) => {
                  const isCantrip = +sp.level === 0;
                  const showLevelPrep = !isCantrip || !spLocked;
                  // Cast-at-level: from the spell's own level up to the
                  // highest level with slots, capped at 9; a spell with
                  // no slots at its level offers its own level alone.
                  let castLvlHtml = null;
                  if (!isCantrip) {
                    let hiSlot = 0;
                    for (let sl = 1; sl <= 9; sl++) {
                      if (c.spellSlots && c.spellSlots[sl] && +c.spellSlots[sl].max > 0) hiSlot = sl;
                    }
                    let capLvl = Math.max(+sp.level, hiSlot);
                    if (capLvl > 9) capLvl = 9;
                    const stored = castLevels[sp.id];
                    const selVal = stored != null && stored >= +sp.level && stored <= capLvl ? stored : +sp.level;
                    const opts = [];
                    for (let cl = +sp.level; cl <= capLvl; cl++) opts.push(cl);
                    castLvlHtml = (
                      <select
                        className="spell-castlvl"
                        aria-label="Cast at level"
                        title="Cast at level"
                        value={selVal}
                        onChange={(e) => setCastLevels((prev) => ({ ...prev, [sp.id]: +e.target.value }))}
                      >
                        {opts.map((cl) => <option key={cl} value={cl}>Lvl {cl}</option>)}
                      </select>
                    );
                  }
                  return (
                    <div className="spell-item" key={sp.id || i}>
                      <div className={'spell-row' + (isCantrip ? ' cantrip' : '')}>
                        <RowField engine={engine} charId={charId} arr="spells" row={sp} idx={i} fieldKey="name" className="spell-name" readOnly={spLocked} />
                        {showLevelPrep ? (
                          <RowField engine={engine} charId={charId} arr="spells" row={sp} idx={i} fieldKey="level" type="number" className="spell-lvl" ariaLabel="Spell level" readOnly={spLocked} />
                        ) : null}
                        {showLevelPrep ? (
                          <label className="spell-prep" title="Prepared">
                            <RowCheck engine={engine} charId={charId} arr="spells" row={sp} idx={i} fieldKey="prepared" />
                            {' '}<span>Prep</span>
                          </label>
                        ) : null}
                        {castLvlHtml}
                        <button
                          className="small primary"
                          onClick={() => castSpell(engine, charId, sp.id, castLevels[sp.id] != null ? castLevels[sp.id] : +sp.level)}
                        >
                          Cast
                        </button>
                        <button
                          className="small"
                          aria-label={'Full description of ' + sp.name}
                          title="Full description"
                          onClick={() => openSpellDetail(engine, modal, sp)}
                        >
                          Details
                        </button>
                        {spLocked ? null : (
                          <span> <button className="small danger" aria-label="Delete spell" onClick={() => deleteSpell(engine, charId, sp.id)}>✕</button></span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          {preparedOnly && !anyVisible ? (
            <p className="muted small-txt">No prepared spells — untick Prepared only to see the full list.</p>
          ) : null}
        </div>
      ) : (
        <p className="muted small-txt">No spells yet — add one below, or import from Foundry.</p>
      )}
      {spLocked ? null : <button className="small mt" id="addSpell" onClick={() => addSpell(engine, charId)}>+ Add spell</button>}
    </section>
  );
}
