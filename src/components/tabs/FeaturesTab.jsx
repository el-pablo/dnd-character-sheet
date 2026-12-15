// Features tab — limited-use features (Use / +1 back / uses-left
// edit / details popup / preset + manual add), Character story, and
// Features / proficiencies / notes long-text fields. Spec §4.

import React, { useState } from 'react';
import { FEATURE_PRESETS, addFeaturePreset, addFeatureManual, useFeature, restoreFeature, deleteFeature, setFeatureUsesLeft } from '../../actions/party.js';
import { LockButton, LongTextField } from './sheetHelpers.jsx';
import { openFeatureDetail } from './DetailModals.jsx';
import { useModal } from '../Modal.jsx';

export default function FeaturesTab({ engine, c, locks }) {
  const charId = c.id;
  const modal = useModal();
  const lfLocked = locks.isLocked(c, 'limitedFeatures');
  const stLocked = locks.isLocked(c, 'story');
  const ftLocked = locks.isLocked(c, 'features');
  const pfLocked = locks.isLocked(c, 'proficiencies');
  const ntLocked = locks.isLocked(c, 'notes');

  const [presetName, setPresetName] = useState(FEATURE_PRESETS[0].name);
  const [manualName, setManualName] = useState('');
  const [manualMax, setManualMax] = useState(1);
  const [manualRecharge, setManualRecharge] = useState('long');
  const manualNameRef = React.useRef(null);

  const storyFields = [
    ['appearance', 'Appearance'],
    ['traits', 'Personality traits'],
    ['ideals', 'Ideals'],
    ['bonds', 'Bonds'],
    ['flaws', 'Flaws'],
  ];

  return (
    <div>
      <section className="panel">
        <h2>Limited-use features <LockButton locked={lfLocked} onToggle={() => locks.toggleLock(charId, 'limitedFeatures', lfLocked)} /></h2>
        <p className="small-txt muted" style={{ margin: '0 0 8px' }}>
          Uses of features like Rage and Bladesong. Tap Use to spend one; rests restore them automatically (short rest: short-rest features, long rest: all).
        </p>
        {c.limitedFeatures && c.limitedFeatures.length ? (
          <table>
            <thead><tr><th>Feature</th><th>Uses left</th><th>Recharge</th><th></th></tr></thead>
            <tbody>
              {c.limitedFeatures.map((f, i) => {
                const left = Math.max(0, (+f.max || 0) - (+f.used || 0));
                // Uses-left input (issue #21): only rendered when the
                // section is unlocked. Empty / non-numeric input changes
                // nothing — reset the box to the stored value.
                const usesCell = lfLocked
                  ? left + ' / ' + (+f.max || 0)
                  : (
                    <span>
                      <input
                        type="number"
                        defaultValue={left}
                        key={f.id + '|' + left}
                        min="0"
                        max={+f.max || 0}
                        style={{ maxWidth: 64 }}
                        aria-label={'Uses left for ' + f.name}
                        onBlur={(e) => {
                          const raw = e.target.value;
                          const trimmed = String(raw == null ? '' : raw).trim();
                          if (trimmed === '' || isNaN(Math.floor(+trimmed))) { e.target.value = String(left); return; }
                          setFeatureUsesLeft(engine, charId, f.id, raw);
                        }}
                        onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }}
                      />
                      {' / ' + (+f.max || 0)}
                    </span>
                  );
                return (
                  <tr key={f.id || i}>
                    <td><strong>{f.name}</strong></td>
                    <td>{usesCell}</td>
                    <td>{f.recharge === 'short' ? 'Short rest' : f.recharge === 'long' ? 'Long rest' : '—'}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <button className="small" aria-label={'Full description of ' + f.name} title="Full description" onClick={() => openFeatureDetail(engine, modal, charId, f, lfLocked)}>Details</button>{' '}
                      <button className="small primary" disabled={left <= 0} onClick={() => useFeature(engine, charId, f.id)}>Use</button>{' '}
                      <button className="small" disabled={(+f.used || 0) <= 0} onClick={() => restoreFeature(engine, charId, f.id)}>+1 back</button>
                      {lfLocked ? null : (
                        <span> <button className="small danger" aria-label="Delete feature" onClick={() => deleteFeature(engine, charId, f.id)}>✕</button></span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <p className="muted small-txt">No limited-use features tracked yet — add Rage, Bladesong or your own below.</p>
        )}
        {!lfLocked ? (
          <div>
            <div className="mt" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <select id="featurePreset" style={{ minWidth: 180 }} value={presetName} onChange={(e) => setPresetName(e.target.value)}>
                {FEATURE_PRESETS.map((pr) => (
                  <option key={pr.name} value={pr.name}>{pr.name} ({pr.recharge === 'short' ? 'short rest' : 'long rest'})</option>
                ))}
              </select>
              <button className="small primary" id="featurePresetAdd" onClick={() => addFeaturePreset(engine, charId, presetName)}>+ Add feature</button>
            </div>
            <div className="mt" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                id="featureManualName"
                ref={manualNameRef}
                placeholder="Custom feature name"
                style={{ flex: 2, minWidth: 140 }}
                value={manualName}
                onChange={(e) => setManualName(e.target.value)}
              />
              <input
                id="featureManualMax"
                type="number"
                min="1"
                value={manualMax}
                placeholder="Uses"
                style={{ maxWidth: 80 }}
                aria-label="Max uses"
                onChange={(e) => setManualMax(e.target.value)}
              />
              <select id="featureManualRecharge" style={{ maxWidth: 140 }} value={manualRecharge} onChange={(e) => setManualRecharge(e.target.value)}>
                <option value="short">Short rest</option>
                <option value="long">Long rest</option>
                <option value="none">No recharge</option>
              </select>
              <button
                className="small"
                id="featureManualAdd"
                onClick={() => {
                  const name = String(manualName || '').trim();
                  if (!name) { if (manualNameRef.current) manualNameRef.current.focus(); return; }
                  addFeatureManual(engine, charId, name, Math.max(1, +manualMax || 1), manualRecharge);
                  setManualName('');
                  setManualMax(1);
                }}
              >
                + Add custom
              </button>
            </div>
          </div>
        ) : null}
      </section>

      <section className="panel">
        <h2>Character <LockButton locked={stLocked} onToggle={() => locks.toggleLock(charId, 'story', stLocked)} /></h2>
        {storyFields.map(([key, label]) => (
          <LongTextField
            key={key}
            engine={engine}
            charId={charId}
            fieldKey={'story.' + key}
            label={label}
            value={c.story ? c.story[key] : ''}
            locked={stLocked}
            placeholder={label + '…'}
            lockNode={null}
          />
        ))}
      </section>

      <section className="panel">
        <h2>Features, proficiencies &amp; notes</h2>
        <LongTextField
          engine={engine}
          charId={charId}
          fieldKey="features"
          label="Features &amp; traits"
          value={c.features}
          locked={ftLocked}
          placeholder="Class features, racial traits, feats…"
          lockNode={<LockButton locked={ftLocked} onToggle={() => locks.toggleLock(charId, 'features', ftLocked)} />}
        />
        <LongTextField
          engine={engine}
          charId={charId}
          fieldKey="proficiencies"
          label="Proficiencies &amp; languages"
          value={c.proficiencies}
          locked={pfLocked}
          placeholder="Armour, weapons, tools, languages…"
          lockNode={<LockButton locked={pfLocked} onToggle={() => locks.toggleLock(charId, 'proficiencies', pfLocked)} />}
        />
        <LongTextField
          engine={engine}
          charId={charId}
          fieldKey="notes"
          label="Notes"
          value={c.notes}
          locked={ntLocked}
          placeholder="Backstory, session notes, quests…"
          lockNode={<LockButton locked={ntLocked} onToggle={() => locks.toggleLock(charId, 'notes', ntLocked)} />}
        />
      </section>
    </div>
  );
}
