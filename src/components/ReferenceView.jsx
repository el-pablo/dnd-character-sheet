// Reference browser — the React equivalent of js/reference.js.
// Tabs: Spells, Classes, Races, Feats, Equipment, Conditions. Add/Set
// actions write to the chosen character (picker at the top; the
// choice persists in localStorage dnd-ref-char-v1). Homebrew items
// live alongside SRD items, marked Homebrew. Spell/feat full text is
// fetched live from dnd5eapi.co with honest fallbacks.
import React, { useState, useEffect } from 'react';
import { useEngine } from '../state/store.js';
import { navigate } from '../hooks/useHashRoute.js';
import { useModal } from './Modal.jsx';
import { SRD_DATA } from '../lib/srd.js';
import { getHomebrewList, addHomebrewItem, deleteHomebrewItem } from '../lib/constants.js';
import {
  addSpellToChar, setClass, setRace, addFeat, addGear, addWeapon,
  addArmour, applyCondition, fetchSpellDetail, fetchFeatDetail,
} from '../actions/reference.js';

const REF_TABS = ['spells', 'classes', 'races', 'feats', 'equipment', 'conditions'];
const REF_CHAR_KEY = 'dnd-ref-char-v1';

function loadRefChar() {
  try { return localStorage.getItem(REF_CHAR_KEY) || ''; } catch (e) { return ''; }
}

function filteredSpells(engine, refLevel, refQuery) {
  const ruleset = (engine.party && engine.party.ruleset) || '5e2014';
  let list = SRD_DATA.SPELLS_2014.slice();
  getHomebrewList('spells').forEach((sp) => { list.push([sp.name, sp.level || 0, 'homebrew:' + sp.id]); });
  if (ruleset === 'essentials') list = list.filter((s) => s[1] <= 3);
  if (refLevel !== 'all') list = list.filter((s) => s[1] === +refLevel);
  if (refQuery) {
    const q = refQuery.toLowerCase();
    list = list.filter((s) => s[0].toLowerCase().indexOf(q) >= 0);
  }
  return list;
}

function matchesQuery(refQuery) {
  const q = refQuery ? refQuery.toLowerCase() : '';
  if (!q) return true;
  for (let i = 0; i < arguments.length; i++) {
    if (String(arguments[i] == null ? '' : arguments[i]).toLowerCase().indexOf(q) >= 0) return true;
  }
  return false;
}

function SpellDetail({ index, name }) {
  const eng = useEngine();
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    setDetail(null);
    setError(false);
    if (String(index).indexOf('homebrew:') === 0) {
      const sp = getHomebrewList('spells').filter((x) => x.id === index.slice(9))[0];
      if (live) setDetail(sp ? { name: sp.name, level: sp.level, school: sp.school || '', desc: [sp.description || 'No description.'], homebrew: true } : null);
      return () => { live = false; };
    }
    fetchSpellDetail(eng, index)
      .then((d) => { if (live) setDetail(d); })
      .catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [index]);
  if (error) return <p className="muted small-txt">Could not load the SRD text (offline?). The spell is in the SRD list above; try again with a connection.</p>;
  if (!detail) return <p className="muted small-txt">Loading SRD text…</p>;
  return (
    <div className="panel mt">
      <h2>{detail.name}</h2>
      <p className="small-txt muted">
        {detail.level === 0 ? 'Cantrip' : 'Level ' + detail.level}
        {detail.school ? ' · ' + detail.school : ''}
        {detail.castingTime ? ' · ' + detail.castingTime : ''}
        {detail.range ? ' · ' + detail.range : ''}
        {detail.duration ? ' · ' + detail.duration : ''}
        {detail.homebrew ? ' · Homebrew' : ''}
      </p>
      {detail.desc.map((p, i) => <p key={i}>{p}</p>)}
      {detail.higherLevel && detail.higherLevel.length ? (
        <p className="small-txt"><strong>At higher levels:</strong> {detail.higherLevel.join(' ')}</p>
      ) : null}
      {detail.source ? <p className="small-txt muted">Source: {detail.source}.</p> : null}
    </div>
  );
}

function FeatDetail({ index, name }) {
  const eng = useEngine();
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let live = true;
    setDetail(null);
    setError(false);
    fetchFeatDetail(eng, index)
      .then((d) => { if (live) setDetail(d); })
      .catch(() => { if (live) setError(true); });
    return () => { live = false; };
  }, [index]);
  if (error) return <p className="muted small-txt">Could not load the SRD text (offline?).</p>;
  if (!detail) return <p className="muted small-txt">Loading SRD text…</p>;
  return (
    <div className="panel mt">
      <h2>{detail.name || name}</h2>
      {detail.desc.map((p, i) => <p key={i}>{p}</p>)}
      <p className="small-txt muted">Source: {detail.source}.</p>
    </div>
  );
}

function HomebrewForm({ edit, onDone }) {
  const { closeModal } = useModal();
  const existing = edit ? getHomebrewList(edit.type).filter((x) => x.id === edit.id)[0] : null;
  const [name, setName] = useState(existing ? existing.name : '');
  const [type, setType] = useState(existing ? existing.type : 'weapon');
  const [damage, setDamage] = useState(existing ? existing.damage || '' : '');
  const [damageType, setDamageType] = useState(existing ? existing.type || '' : '');
  const [kind, setKind] = useState(existing ? existing.kind || '' : '');
  const [props, setProps] = useState(existing ? existing.props || '' : '');
  const [ac, setAc] = useState(existing ? existing.ac || '' : '');
  const [weight, setWeight] = useState(existing && existing.weight !== undefined ? existing.weight : '');
  const [cost, setCost] = useState(existing ? existing.cost || '' : '');
  const [level, setLevel] = useState(existing && existing.level !== undefined ? existing.level : 0);
  const [school, setSchool] = useState(existing ? existing.school || '' : '');
  const [desc, setDesc] = useState(existing ? existing.description || '' : '');
  const save = () => {
    const n = name.trim();
    if (!n) return;
    const item = { id: edit ? edit.id : undefined, name: n };
    if (type === 'weapon') {
      item.kind = kind.trim() || 'Martial melee';
      item.damage = damage.trim() || '1d6';
      item.type = damageType.trim() || '';
      item.props = props.trim();
    } else if (type === 'armour') {
      item.kind = kind.trim() || 'Medium';
      item.ac = ac.trim() || '10 + Dex';
      item.stealth = '';
      item.str = '—';
    } else if (type === 'gear') {
      item.kind = 'Gear';
    } else if (type === 'spell') {
      item.level = Math.max(0, Math.min(9, +level || 0));
      item.school = school.trim();
      item.description = desc.trim();
    } else if (type === 'feat') {
      item.description = desc.trim();
    }
    if (type !== 'spell' && type !== 'feat') {
      item.weight = (weight === '' || weight === null) ? 0 : +weight;
      item.cost = cost.trim();
    }
    addHomebrewItem(type, item);
    closeModal();
    onDone();
  };
  return (
    <div>
      <h2 className="serif">{existing ? 'Edit homebrew item' : 'Add homebrew item'}</h2>
      <p className="small-txt muted" style={{ margin: '0 0 8px' }}>Only the name and type are required. It appears in Reference alongside the SRD items, marked Homebrew, and can be added to a character exactly like an SRD item.</p>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <div><label>Name *</label><input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Moonsteel Blade" /></div>
        <div><label>Type *</label>
          <select value={type} onChange={(e) => setType(e.target.value)}>
            {['weapon', 'armour', 'gear', 'spell', 'feat'].map((t) => <option key={t} value={t}>{t[0].toUpperCase() + t.slice(1)}</option>)}
          </select>
        </div>
        <div><label>Damage (weapons)</label><input value={damage} onChange={(e) => setDamage(e.target.value)} placeholder="e.g. 1d8" /></div>
        <div><label>Damage type</label><input value={damageType} onChange={(e) => setDamageType(e.target.value)} placeholder="e.g. Slashing" /></div>
        <div><label>Weapon kind</label><input value={kind} onChange={(e) => setKind(e.target.value)} placeholder="e.g. Martial melee" /></div>
        <div><label>Properties</label><input value={props} onChange={(e) => setProps(e.target.value)} placeholder="e.g. Finesse, light" /></div>
        <div><label>AC (armour, e.g. 14 + Dex (max 2))</label><input value={ac} onChange={(e) => setAc(e.target.value)} placeholder="e.g. 14 + Dex (max 2)" /></div>
        <div><label>Armour kind</label><input value={kind} onChange={(e) => setKind(e.target.value)} placeholder="Light / Medium / Heavy / Shield" /></div>
        <div><label>Weight (lb)</label><input type="number" min="0" step="0.1" value={weight} onChange={(e) => setWeight(e.target.value)} /></div>
        <div><label>Cost</label><input value={cost} onChange={(e) => setCost(e.target.value)} placeholder="e.g. 100 gp" /></div>
        <div><label>Spell level (0 = cantrip)</label><input type="number" min="0" max="9" value={level} onChange={(e) => setLevel(e.target.value)} /></div>
        <div><label>Spell school</label><input value={school} onChange={(e) => setSchool(e.target.value)} placeholder="e.g. Evocation" /></div>
      </div>
      <label className="mt">Description</label>
      <textarea value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="What it does…" />
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
        <button onClick={closeModal}>Cancel</button>
        <button className="primary" onClick={save}>{existing ? 'Save changes' : 'Add to Reference'}</button>
      </div>
    </div>
  );
}

export default function ReferenceView() {
  const eng = useEngine();
  const { openModal } = useModal();
  const [refTab, setRefTab] = useState('spells');
  const [refQuery, setRefQuery] = useState('');
  const [refLevel, setRefLevel] = useState('all');
  const [charId, setCharId] = useState(() => loadRefChar());
  const [detailSpell, setDetailSpell] = useState(null);
  const [detailFeat, setDetailFeat] = useState(null);
  const [hbTick, setHbTick] = useState(0);

  const ruleset = (eng.party && eng.party.ruleset) || '5e2014';
  const r = SRD_DATA.RULESETS[ruleset];
  const characters = eng.party.characters;
  const target = characters.find((c) => c.id === charId) || characters[0] || null;

  const pickChar = (id) => {
    setCharId(id);
    try { localStorage.setItem(REF_CHAR_KEY, id); } catch (e) {}
  };

  const changeTab = (t) => {
    setRefTab(t);
    // A search for "Fireball" must not follow you into Equipment and
    // show an empty catalogue — clear the query (and level filter)
    // whenever the tab changes.
    setRefQuery('');
    setRefLevel('all');
    setDetailSpell(null);
    setDetailFeat(null);
  };

  const requireChar = (what) => {
    if (!target) {
      eng.showToast('No character open', '—', 'Open a character sheet first, then add ' + what + ' to it', '');
      return null;
    }
    return target;
  };

  const openHbForm = (edit) => {
    openModal(<HomebrewForm edit={edit} onDone={() => { setHbTick((t) => t + 1); eng.notify(); }} />, { wide: true });
  };

  const hbDel = (type, id) => {
    const item = getHomebrewList(type).filter((x) => x.id === id)[0];
    if (!item) return;
    deleteHomebrewItem(type, id);
    setHbTick((t) => t + 1);
    eng.showToast('Homebrew deleted', item.name, 'Removed from Reference', '');
  };

  let body = null;
  if (refTab === 'spells') {
    const list = filteredSpells(eng, refLevel, refQuery);
    body = (
      <div>
        <p className="muted small-txt">{list.length} spells{ruleset === 'essentials' ? ' (Essentials: cantrips and levels 1–3 only)' : ' (SRD 5.1 list; tap a spell for school and full text from the SRD API)'}. Tap a spell for its full SRD description.</p>
        <table><thead><tr><th>Spell</th><th>Level</th><th /></tr></thead><tbody>
          {list.map((s) => {
            const isHb = String(s[2]).indexOf('homebrew:') === 0;
            return (
              <tr key={s[2]}>
                <td><a href="#" onClick={(e) => { e.preventDefault(); setDetailSpell({ index: s[2], name: s[0] }); }}>{s[0]}</a>{isHb ? <span className="small-txt" style={{ color: 'var(--accent)' }}> Homebrew</span> : ''}</td>
                <td>{s[1] === 0 ? 'Cantrip' : s[1]}</td>
                <td>
                  <button className="small" onClick={() => { const c = requireChar('the spell'); if (c) addSpellToChar(eng, c.id, s[0], s[1]); }}>+ Add to character</button>
                  {isHb ? <span> <button className="small" onClick={() => openHbForm({ type: 'spells', id: s[2].slice(9) })}>✎</button> <button className="small danger" onClick={() => hbDel('spells', s[2].slice(9))}>✕</button></span> : null}
                </td>
              </tr>
            );
          })}
        </tbody></table>
        {detailSpell ? <SpellDetail index={detailSpell.index} name={detailSpell.name} /> : null}
      </div>
    );
  } else if (refTab === 'classes') {
    const classes = SRD_DATA.CLASSES.filter((c) => {
      if (ruleset === 'essentials' && r.classes.indexOf(c.name) < 0) return false;
      const subs = (ruleset === 'essentials' && SRD_DATA.ESSENTIALS_SUBCLASSES[c.name]) ? SRD_DATA.ESSENTIALS_SUBCLASSES[c.name].join(', ') : c.subclass2014;
      return matchesQuery(refQuery, c.name, c.primary, c.saves.join(' '), subs);
    });
    body = (
      <div>
        <p className="muted small-txt">{classes.length} classes. Tap '+ Set as class' to set the class, hit die and saving throws on the open character.</p>
        <table><thead><tr><th>Class</th><th>Hit die</th><th>Primary ability</th><th>Saving throws</th><th>SRD subclass (2014)</th><th /></tr></thead><tbody>
          {classes.map((c) => {
            const subs = (ruleset === 'essentials' && SRD_DATA.ESSENTIALS_SUBCLASSES[c.name]) ? SRD_DATA.ESSENTIALS_SUBCLASSES[c.name].join(', ') : c.subclass2014;
            return (
              <tr key={c.name}>
                <td><strong>{c.name}</strong></td><td>d{c.hitDie}</td><td>{c.primary}</td><td>{c.saves.join(', ')}</td><td>{subs}</td>
                <td><button className="small" onClick={() => { const ch = requireChar('the class'); if (ch) setClass(eng, ch.id, c.name); }}>+ Set as class</button></td>
              </tr>
            );
          })}
          {!classes.length ? <tr><td colSpan="6" className="muted">No classes match '{refQuery}'.</td></tr> : null}
        </tbody></table>
        <p className="small-txt muted">Classes: SRD 5.1. Essentials shows only its 5 classes; the 2024 ruleset uses the same 12 classes, revised in the 2024 PHB / SRD 5.2.</p>
      </div>
    );
  } else if (refTab === 'races') {
    if (ruleset === '5e2024') {
      const species = SRD_DATA.SPECIES_2024.filter((sp) => matchesQuery(refQuery, sp.name, sp.trait));
      body = (
        <div>
          <p className="small-txt muted">2024 species (SRD 5.2, 9 species — Aasimar is in the 2024 Player's Handbook but not in the free SRD). No ability score increases from species in 2024; those come from your background. Tap '+ Set as species' to set it on the open character.</p>
          <table><thead><tr><th>Species</th><th>Speed</th><th>Key traits</th><th /></tr></thead><tbody>
            {species.map((sp) => (
              <tr key={sp.name}>
                <td><strong>{sp.name}</strong></td><td>{sp.speed} ft</td><td>{sp.trait}</td>
                <td><button className="small" onClick={() => { const ch = requireChar('the species'); if (ch) setRace(eng, ch.id, sp.name); }}>+ Set as species</button></td>
              </tr>
            ))}
            {!species.length ? <tr><td colSpan="4" className="muted">No species match '{refQuery}'.</td></tr> : null}
          </tbody></table>
        </div>
      );
    } else {
      const races = SRD_DATA.RACES_2014.filter((rc) => {
        if (ruleset === 'essentials' && r.races.indexOf(rc.name) < 0) return false;
        return matchesQuery(refQuery, rc.name, rc.asi, rc.subraces.join(' '), rc.trait);
      });
      body = (
        <div>
          <p className="muted small-txt">{races.length} races. Tap '+ Set as race' to set the race, speed and key trait on the open character.</p>
          <table><thead><tr><th>Race</th><th>Ability increases (2014)</th><th>Speed</th><th>Subraces</th><th>Key traits</th><th /></tr></thead><tbody>
            {races.map((rc) => (
              <tr key={rc.name}>
                <td><strong>{rc.name}</strong></td><td>{rc.asi}</td><td>{rc.speed} ft</td><td>{rc.subraces.join('; ') || '—'}</td><td>{rc.trait}</td>
                <td><button className="small" onClick={() => { const ch = requireChar('the race'); if (ch) setRace(eng, ch.id, rc.name); }}>+ Set as race</button></td>
              </tr>
            ))}
            {!races.length ? <tr><td colSpan="6" className="muted">No races match '{refQuery}'.</td></tr> : null}
          </tbody></table>
          <p className="small-txt muted">Races: SRD 5.1. Essentials shows only Dwarf, Elf, Halfling and Human.</p>
        </div>
      );
    }
  } else if (refTab === 'feats') {
    const feats = SRD_DATA.FEATS_SRD.filter((f) => matchesQuery(refQuery, f));
    const hbFeats = getHomebrewList('feats').filter((f) => matchesQuery(refQuery, f.name, f.description || ''));
    body = (
      <div>
        <p className="small-txt muted">SRD 5.1 feats. Tap a feat for its full SRD text from the SRD API; tap '+ Add' to add it to the open character's features.</p>
        {!feats.length ? <p className="muted">No feats match '{refQuery}'.</p> : null}
        {feats.map((f) => (
          <div key={f} className="panel mb" style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <button className="small" onClick={() => setDetailFeat({ index: f.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name: f })}>{f}</button>
            <button className="small" onClick={() => { const ch = requireChar('the feat'); if (ch) addFeat(eng, ch.id, f); }}>+ Add</button>
          </div>
        ))}
        {hbFeats.length ? <h3>Homebrew feats</h3> : null}
        {hbFeats.map((f) => (
          <div key={f.id} className="panel mb" style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <span><strong>{f.name}</strong> <span className="small-txt" style={{ color: 'var(--accent)' }}>Homebrew</span>{f.description ? <><br /><span className="small-txt muted">{f.description}</span></> : null}</span>
            <span>
              <button className="small" onClick={() => { const ch = requireChar('the feat'); if (ch) addFeat(eng, ch.id, f.name); }}>+ Add</button>{' '}
              <button className="small" onClick={() => openHbForm({ type: 'feats', id: f.id })}>✎</button>{' '}
              <button className="small danger" onClick={() => hbDel('feats', f.id)}>✕</button>
            </span>
          </div>
        ))}
        {detailFeat ? <FeatDetail index={detailFeat.index} name={detailFeat.name} /> : null}
      </div>
    );
  } else if (refTab === 'equipment') {
    const weapons = SRD_DATA.WEAPONS.filter((w) => matchesQuery(refQuery, w.name, w.kind, w.damage, w.type, w.props))
      .concat(getHomebrewList('weapons').filter((w) => matchesQuery(refQuery, w.name, w.kind, w.damage, w.type, w.props)));
    const armour = SRD_DATA.ARMOUR.filter((a) => matchesQuery(refQuery, a.name, a.kind, a.ac, a.stealth))
      .concat(getHomebrewList('armour').filter((a) => matchesQuery(refQuery, a.name, a.kind, a.ac, a.stealth)));
    const hbGear = getHomebrewList('gear').filter((g) => matchesQuery(refQuery, g.name, g.kind));
    body = (
      <div>
        <p className="muted small-txt">Tap '+ Add' to add a weapon to the open character's attacks and inventory, or armour to their inventory — armour sets your AC (Light/Medium add Dex, Heavy is flat, a shield adds +2).</p>
        <h3>Weapons — SRD 5.1</h3>
        <table><thead><tr><th>Weapon</th><th>Type</th><th>Damage</th><th>Damage type</th><th>Properties</th><th /></tr></thead><tbody>
          {weapons.map((w) => (
            <tr key={w.name}>
              <td>{w.name}{w.id ? <span className="small-txt" style={{ color: 'var(--accent)' }}> Homebrew</span> : ''}</td>
              <td>{w.kind}</td><td>{w.damage}</td><td>{w.type}</td><td>{w.props || '—'}</td>
              <td>
                <button className="small" onClick={() => { const ch = requireChar('the weapon'); if (ch) addWeapon(eng, ch.id, w.name); }}>+ Add</button>
                {w.id ? <span> <button className="small" onClick={() => openHbForm({ type: 'weapons', id: w.id })}>✎</button> <button className="small danger" onClick={() => hbDel('weapons', w.id)}>✕</button></span> : null}
              </td>
            </tr>
          ))}
          {!weapons.length ? <tr><td colSpan="6" className="muted">No weapons match '{refQuery}'.</td></tr> : null}
        </tbody></table>
        <h3>Armour — SRD 5.1</h3>
        <table><thead><tr><th>Armour</th><th>Type</th><th>AC</th><th>Stealth</th><th>Str req.</th><th /></tr></thead><tbody>
          {armour.map((a) => (
            <tr key={a.name}>
              <td>{a.name}{a.id ? <span className="small-txt" style={{ color: 'var(--accent)' }}> Homebrew</span> : ''}</td>
              <td>{a.kind}</td><td>{a.ac}</td><td>{a.stealth || '—'}</td><td>{a.str || '—'}</td>
              <td>
                <button className="small" onClick={() => { const ch = requireChar('the armour'); if (ch) addArmour(eng, ch.id, a.name); }}>+ Add</button>
                {a.id ? <span> <button className="small" onClick={() => openHbForm({ type: 'armour', id: a.id })}>✎</button> <button className="small danger" onClick={() => hbDel('armour', a.id)}>✕</button></span> : null}
              </td>
            </tr>
          ))}
          {!armour.length ? <tr><td colSpan="6" className="muted">No armour match '{refQuery}'.</td></tr> : null}
        </tbody></table>
        {hbGear.length ? (
          <div>
            <h3>Homebrew gear</h3>
            <table><thead><tr><th>Item</th><th>Kind</th><th>Cost</th><th>Weight</th><th /></tr></thead><tbody>
              {hbGear.map((g) => (
                <tr key={g.id}>
                  <td>{g.name} <span className="small-txt" style={{ color: 'var(--accent)' }}>Homebrew</span></td>
                  <td>{g.kind || 'Gear'}</td><td>{g.cost || ''}</td><td>{g.weight == null ? '—' : g.weight + ' lb'}</td>
                  <td>
                    <button className="small" onClick={() => { const ch = requireChar('the gear'); if (ch) addGear(eng, ch.id, g.name); }}>+ Add</button>{' '}
                    <button className="small" onClick={() => openHbForm({ type: 'gear', id: g.id })}>✎</button>{' '}
                    <button className="small danger" onClick={() => hbDel('gear', g.id)}>✕</button>
                  </td>
                </tr>
              ))}
            </tbody></table>
          </div>
        ) : null}
      </div>
    );
  } else if (refTab === 'conditions') {
    const conds = SRD_DATA.CONDITIONS.filter((c) => matchesQuery(refQuery, c.name, c.text));
    body = (
      <div>
        <p className="small-txt muted">Conditions: SRD 5.1 (the sheet's Conditions panel uses the same list). Tap '+ Apply' to add a condition to the open character; tap again to remove it.</p>
        {!conds.length ? <p className="muted">No conditions match '{refQuery}'.</p> : null}
        {conds.map((c) => {
          const applied = target && target.conditions.indexOf(c.name) >= 0;
          return (
            <div key={c.name} className="panel mb">
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <strong>{c.name}</strong>
                <button className={'small' + (applied ? ' primary' : '')} onClick={() => { const ch = requireChar('the condition'); if (ch) applyCondition(eng, ch.id, c.name); }}>
                  {applied ? '✓ Applied — tap to remove' : '+ Apply'}
                </button>
              </div>
              <p className="small-txt" style={{ margin: '4px 0 0' }}>{c.text}</p>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div>
      <button className="small" onClick={() => navigate('#/roster')}>← Back to party</button>{' '}
      <button className="small" onClick={() => navigate('#/roster')}>Party Roster</button>
      <h1 className="display" style={{ fontSize: 26, margin: '14px 0 4px' }}>Reference — {r.label}</h1>
      <p className="muted" style={{ margin: '0 0 6px' }}>Source: {r.source}. {r.note}</p>
      {target ? (
        <p className="small-txt" style={{ margin: '0 0 6px' }}>
          <strong>Adding to: {target.name}</strong> — tap + Add / + Set on anything below and it goes straight onto {target.name}'s sheet.{' '}
          <select value={target.id} onChange={(e) => pickChar(e.target.value)} style={{ width: 'auto' }}>
            {characters.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </p>
      ) : (
        <p className="small-txt muted" style={{ margin: '0 0 6px' }}>No character open — open a character first to add from Reference.</p>
      )}
      {ruleset === '5e2024' ? (
        <details className="panel">
          <summary>What changed in 2024 vs 2014?</summary>
          <ul>{SRD_DATA.DIFFS_2024.map((d, i) => <li key={i}>{d}</li>)}</ul>
          <p className="small-txt muted">Summary of the 2024 revision; full text is in SRD 5.2 / the 2024 Player's Handbook.</p>
        </details>
      ) : null}
      <div style={{ margin: '12px 0' }}>
        <button className="small primary" onClick={() => openHbForm(null)}>＋ Add homebrew item</button>{' '}
        <span className="small-txt muted">Custom weapons, armour, gear, spells and feats — saved in this browser and shared in party exports.</span>
      </div>
      <div className="toolbar-row" style={{ margin: '12px 0' }}>
        {REF_TABS.map((t) => (
          <button key={t} className={'small' + (refTab === t ? ' primary' : '')} onClick={() => changeTab(t)}>
            {t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
        <input placeholder="Search…" value={refQuery} onChange={(e) => { setRefQuery(e.target.value); setDetailSpell(null); setDetailFeat(null); }} style={{ maxWidth: 220 }} />
        {refTab === 'spells' ? (
          <select value={refLevel} onChange={(e) => setRefLevel(e.target.value)} style={{ width: 'auto' }}>
            <option value="all">All levels</option>
            {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((l) => (
              <option key={l} value={String(l)}>{l === 0 ? 'Cantrip' : 'Level ' + l}</option>
            ))}
          </select>
        ) : null}
      </div>
      <div>{body}</div>
    </div>
  );
}
