// Stats tab — ability scores, saving throws, senses, skills.
// Spec §6.2. Ability modifiers are clickable (roll a check); save /
// skill numbers are clickable (roll); proficiency dots toggle (saves)
// or cycle none → proficient → expertise (skills). Score inputs and
// proficiency dots are disabled/readonly when their section is locked;
// the rolls are gameplay and always work.

import React from 'react';
import { ABILITIES, ABILITY_FULL, SKILLS } from '../../lib/constants.js';
import { mod, fmtMod, profBonus } from '../../lib/util.js';
import { rollAbility, rollSave, rollSkill, toggleSaveProf, cycleSkillProf } from '../../actions/party.js';
import { Field, LockButton, skillBonus } from './sheetHelpers.jsx';

export default function StatsTab({ engine, c, locks }) {
  const charId = c.id;
  const pb = profBonus(c.level);
  const abLocked = locks.isLocked(c, 'abilities');
  const svLocked = locks.isLocked(c, 'saves');
  const skLocked = locks.isLocked(c, 'skills');

  return (
    <div className="stats-grid">
      <section className="panel stats-abilities">
        <h2>Ability scores <LockButton locked={abLocked} onToggle={() => locks.toggleLock(charId, 'abilities', abLocked)} /></h2>
        <p className="small-txt muted" style={{ margin: '0 0 8px' }}>Tap a modifier to roll a check.</p>
        <div className="abilities">
          {ABILITIES.map(([key, short]) => {
            const m = mod(c.abilities[key]);
            return (
              <div className="ability" key={key}>
                <div className="aname">{short}</div>
                <div className="amod" role="button" title={'Roll ' + ABILITY_FULL[key] + ' check'} onClick={() => rollAbility(engine, charId, key)}>
                  {fmtMod(m)}
                </div>
                <Field engine={engine} charId={charId} path={'abilities.' + key} value={c.abilities[key]} type="number" min="1" max="30" readOnly={abLocked} ariaLabel={ABILITY_FULL[key] + ' score'} />
              </div>
            );
          })}
        </div>
      </section>

      <div className="stats-lower">
        <div className="col-stack">
          <section className="panel">
            <h2>Saving throws <LockButton locked={svLocked} onToggle={() => locks.toggleLock(charId, 'saves', svLocked)} /></h2>
            <p className="small-txt muted" style={{ margin: '0 0 6px' }}>Tap ○ to toggle proficiency. Tap a number to roll.</p>
            {ABILITIES.map(([key]) => {
              const bonus = mod(c.abilities[key]) + (c.saveProf[key] ? pb : 0);
              return (
                <div className="save-line" key={key}>
                  <button
                    className={'prof-dot' + (c.saveProf[key] ? ' p1' : '')}
                    aria-label={'Toggle ' + ABILITY_FULL[key] + ' save proficiency'}
                    disabled={svLocked}
                    onClick={() => toggleSaveProf(engine, charId, key)}
                  >
                    {c.saveProf[key] ? '●' : '○'}
                  </button>
                  <span className="roll-num" role="button" onClick={() => rollSave(engine, charId, key)}>{fmtMod(bonus)}</span>
                  <span className="line-name">{ABILITY_FULL[key]}</span>
                </div>
              );
            })}
          </section>

          <section className="panel">
            <h2>Senses</h2>
            <div className="stat-row">
              <span className="stat-pill">Passive Perception {10 + skillBonus(c, 'prc')}</span>
              <span className="stat-pill">Passive Investigation {10 + skillBonus(c, 'inv')}</span>
              <span className="stat-pill">Passive Insight {10 + skillBonus(c, 'ins')}</span>
            </div>
            <p className="small-txt muted" style={{ margin: '8px 0 0' }}>Passives are 10 + the skill bonus, including proficiency / expertise.</p>
          </section>
        </div>

        <section className="panel">
          <h2>Skills <LockButton locked={skLocked} onToggle={() => locks.toggleLock(charId, 'skills', skLocked)} /></h2>
          <p className="small-txt muted" style={{ margin: '0 0 6px' }}>Tap ○ to cycle: none → proficient → expertise. Tap a number to roll.</p>
          <div className="skills-grid">
            {SKILLS.map(([key, name, ab]) => {
              const prof = c.skills[key] || 0;
              return (
                <div className="skill-line" key={key}>
                  <button
                    className={'prof-dot' + (prof === 1 ? ' p1' : prof === 2 ? ' p2' : '')}
                    aria-label={'Cycle ' + name + ' proficiency'}
                    disabled={skLocked}
                    onClick={() => cycleSkillProf(engine, charId, key)}
                  >
                    {prof === 2 ? '◆' : prof === 1 ? '●' : '○'}
                  </button>
                  <span className="roll-num" role="button" onClick={() => rollSkill(engine, charId, key)}>{fmtMod(skillBonus(c, key))}</span>
                  <span className="line-name">{name} <small>({ab.toUpperCase()})</small></span>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
