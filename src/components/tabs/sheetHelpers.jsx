// Shared sheet helpers — the React equivalent of the field / lock /
// long-text helpers in js/render.js and the derived-stat helpers in
// js/render.js + js/characters.js. Used by CharacterSheet and all six
// tab panels. Nothing here touches the cloud: field commits go through
// the party actions (setField / setRowField / setRowBool), exactly as
// the vanilla [data-f] / [data-arr] change handlers did.
//
// Commit-on-blur: vanilla committed on the DOM `change` event (blur /
// Enter), never per keystroke, so typing was never interrupted by a
// re-render. React's onChange fires per keystroke, so these inputs are
// UNCONTROLLED (defaultValue) and commit on blur (Enter blurs). The
// key includes the committed value, so an external change (remote
// adopt, rest, Reference add) remounts the input with the new value;
// local typing never changes the key, so focus is never lost mid-edit.

import React, { useState, useEffect, useRef } from 'react';
import { STORAGE_KEYS, lsGetJSON, lsSetJSON } from '../../lib/storage.js';
import { SKILLS } from '../../lib/constants.js';
import { mod, profBonus } from '../../lib/util.js';
import { setField, setRowField, setRowBool, setDeathSave, rollDeathSave } from '../../actions/party.js';

// ---- Derived stats (compute on render, never store) ----

export function skillBonus(c, key) {
  let ab = 'wis';
  SKILLS.forEach((s) => { if (s[0] === key) ab = s[2]; });
  return mod(c.abilities[ab]) + (c.skills[key] || 0) * profBonus(c.level);
}

export function totalWeight(c) {
  let t = 0;
  (c.inventory || []).forEach((it) => { t += (+it.qty || 0) * (+it.weight || 0); });
  return Math.round(t * 10) / 10;
}

export function carryCap(c) { return (+c.abilities.str || 10) * 15; }

// ---- Sheet tab persistence (dnd-sheet-tab-v1) ----

export function getTabFor(charId) {
  const m = lsGetJSON(STORAGE_KEYS.sheetTab) || {};
  return m[charId] || 'stats';
}

export function setTabFor(charId, tab) {
  const m = lsGetJSON(STORAGE_KEYS.sheetTab) || {};
  if (charId) m[charId] = tab;
  lsSetJSON(STORAGE_KEYS.sheetTab, m);
}

// ---- Per-section edit locking (dnd-section-locks-v1) ----
// Locked = read-only display + an Edit button for that section only.
// Gameplay controls are never locked. A section starts unlocked when
// empty (or for a brand-new character, seeded by addCharacter in
// vanilla); every other section defaults to locked when no explicit
// entry exists. The toggle flips the state the BUTTON label shows,
// not the derived isLocked() — see spec §1.3.

const SECTIONS = ['identity', 'abilities', 'saves', 'skills', 'spellAbility', 'attacks', 'combat', 'features', 'proficiencies', 'notes', 'spells', 'limitedFeatures', 'story'];
export { SECTIONS };

let locksCache = null;
function loadLocks() {
  if (locksCache) return locksCache;
  locksCache = lsGetJSON(STORAGE_KEYS.sectionLocks) || {};
  return locksCache;
}
function saveLocks() { lsSetJSON(STORAGE_KEYS.sectionLocks, locksCache); }

export function sectionEmpty(c, section) {
  if (section === 'features') return !(c.features || '').trim();
  if (section === 'proficiencies') return !(c.proficiencies || '').trim();
  if (section === 'notes') return !(c.notes || '').trim();
  if (section === 'spells') return !c.spells.length;
  if (section === 'limitedFeatures') return !(c.limitedFeatures && c.limitedFeatures.length);
  if (section === 'story') return !['appearance', 'traits', 'ideals', 'bonds', 'flaws'].some((k) => (c.story && c.story[k] || '').trim());
  if (section === 'attacks') return !c.attacks.length;
  return false;
}

export function isLockedValue(c, section) {
  const m = loadLocks()[c.id];
  if (m && m[section] !== undefined) return !!m[section];
  return !sectionEmpty(c, section);
}

export function useSectionLocks() {
  const [, setTick] = useState(0);
  const isLocked = (c, section) => isLockedValue(c, section);
  // labelShowsEdit: true when the button reads "✎ Edit" (i.e. the
  // section is currently shown as locked). Flipping that — not the
  // derived isLocked() — is what makes Done work on a section that
  // started empty and gained text while editing.
  const toggleLock = (charId, section, labelShowsEdit) => {
    const all = loadLocks();
    const m = all[charId] || (all[charId] = {});
    m[section] = !labelShowsEdit;
    saveLocks();
    setTick((t) => t + 1);
  };
  return { isLocked, toggleLock };
}

export function LockButton({ locked, onToggle }) {
  return (
    <button className="small lock-btn" style={{ float: 'right' }} onClick={onToggle}>
      {locked ? '✎ Edit' : '✓ Done'}
    </button>
  );
}

// ---- Commit-on-blur inputs ----

// A [data-f] field: dot path on the character (abilities.str, hp.current,
// coins.gp, story.appearance, ...). Numbers commit as +value || 0.
export function Field({ engine, charId, path, value, type, disabled, readOnly, min, max, step, style, ariaLabel, className, placeholder }) {
  const commit = (e) => {
    const raw = e.target.value;
    const v = type === 'number' ? (+raw || 0) : raw;
    if (String(v) !== String(value)) setField(engine, charId, path, v);
  };
  return (
    <input
      type={type || 'text'}
      className={className}
      defaultValue={value}
      key={charId + '|' + path + '|' + String(value)}
      disabled={disabled}
      readOnly={readOnly}
      min={min}
      max={max}
      step={step}
      style={style}
      aria-label={ariaLabel}
      placeholder={placeholder}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }}
    />
  );
}

// A [data-f] checkbox (inspiration).
export function CheckField({ engine, charId, path, checked, style, ariaLabel }) {
  return (
    <input
      type="checkbox"
      checked={!!checked}
      style={style}
      aria-label={ariaLabel}
      onChange={(e) => setField(engine, charId, path, e.target.checked)}
    />
  );
}

// A [data-f] select (spellcasting ability, hit die). Selects commit on
// change in vanilla too.
export function SelectField({ engine, charId, path, value, disabled, children, ariaLabel, style }) {
  return (
    <select
      value={value}
      disabled={disabled}
      aria-label={ariaLabel}
      style={style}
      onChange={(e) => setField(engine, charId, path, path === 'hitDice.die' ? +e.target.value : e.target.value)}
    >
      {children}
    </select>
  );
}

// A [data-arr] row input (attacks / spells / inventory). Rows are
// resolved by id; a row deleted on another browser drops the edit
// with a toast — that lives in setRowField.
export function RowField({ engine, charId, arr, row, idx, fieldKey, type, readOnly, min, max, step, style, ariaLabel, className }) {
  const value = row[fieldKey];
  const commit = (e) => {
    const raw = e.target.value;
    const v = type === 'number' ? (+raw || 0) : raw;
    if (String(v) !== String(value)) setRowField(engine, charId, arr, row.id, idx, fieldKey, v);
  };
  return (
    <input
      type={type || 'text'}
      className={className}
      defaultValue={value}
      key={row.id || (arr + idx + fieldKey) + '|' + String(value)}
      readOnly={readOnly}
      min={min}
      max={max}
      step={step}
      style={style}
      aria-label={ariaLabel}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }}
    />
  );
}

// A [data-arrbool] row checkbox (spell prepared).
export function RowCheck({ engine, charId, arr, row, idx, fieldKey, ariaLabel }) {
  return (
    <input
      type="checkbox"
      checked={!!row[fieldKey]}
      aria-label={ariaLabel}
      onChange={(e) => setRowBool(engine, charId, arr, row.id, idx, fieldKey, e.target.checked)}
    />
  );
}

// ---- Long-text fields (spec §1.4) ----

function fmtNum(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

export function longtextCountText(text) {
  const t = String(text || '');
  const words = t.trim() ? t.trim().split(/\s+/).length : 0;
  return fmtNum(t.length) + ' characters · ' + fmtNum(words) + ' words';
}

function longtextPreviewOf(text) {
  const t = String(text || '');
  const lines = t.split('\n');
  const out = [];
  let chars = 0;
  for (let i = 0; i < lines.length && out.length < 3; i++) {
    const line = lines[i];
    if (chars + line.length > 240 && out.length > 0) {
      out.push(line.slice(0, Math.max(0, 240 - chars)));
      chars = 240;
      break;
    }
    out.push(line);
    chars += line.length + 1;
  }
  const preview = out.join('\n');
  return { text: preview, truncated: preview.length < t.length };
}

// Expanded state is local view state, keyed charId|fieldKey, session
// only — it survives re-renders and is never synced.
const longtextExpanded = {};
export function isLongtextExpanded(charId, key) { return !!longtextExpanded[charId + '|' + key]; }
export function toggleLongtextExpanded(charId, key) {
  const k = charId + '|' + key;
  longtextExpanded[k] = !longtextExpanded[k];
}

// Grow a textarea to fit its content, capped at 420px (then internal
// scroll). No-scrollHeight fallback estimates from wrapped lines.
export function fitTextarea(ta) {
  if (!ta) return;
  const maxH = 420;
  const sh = ta.scrollHeight || 0;
  if (sh > 0) {
    ta.style.height = 'auto';
    ta.style.height = Math.min(sh, maxH) + 'px';
    ta.style.overflowY = sh > maxH ? 'auto' : 'hidden';
  } else {
    const lines = String(ta.value || '').split('\n');
    let est = 0;
    lines.forEach((l) => { est += Math.max(1, Math.ceil(l.length / 90)); });
    const h = Math.max(90, Math.min(maxH, est * 22 + 18));
    ta.style.height = h + 'px';
    ta.style.overflowY = (est * 22 + 18) > maxH ? 'auto' : 'hidden';
  }
}

export function fitTextareas(root) {
  const scope = root || (typeof document !== 'undefined' ? document : null);
  if (!scope) return;
  scope.querySelectorAll('textarea.autogrow').forEach((ta) => fitTextarea(ta));
}

// One long-text field. key is the data-f path ("notes", "features",
// "story.appearance", ...). lockNode is the section's Edit/Done button
// (null when the button lives on the panel heading instead).
export function LongTextField({ engine, charId, fieldKey, label, value, locked, placeholder, lockNode }) {
  const [, setTick] = useState(0);
  const [count, setCount] = useState(() => longtextCountText(value));
  const taRef = useRef(null);
  const text = String(value == null ? '' : value);

  useEffect(() => { setCount(longtextCountText(text)); }, [text]);
  useEffect(() => { if (taRef.current) fitTextarea(taRef.current); });

  if (locked) {
    if (!text.trim()) {
      return (
        <div className="longtext-block">
          <label>{label}{lockNode}</label>
          <div className="longtext-empty muted small-txt">No {label.toLowerCase()} written yet</div>
        </div>
      );
    }
    const expanded = isLongtextExpanded(charId, fieldKey);
    const pv = longtextPreviewOf(text);
    const showAll = expanded || !pv.truncated;
    const toggle = () => { toggleLongtextExpanded(charId, fieldKey); setTick((t) => t + 1); };
    return (
      <div className="longtext-block">
        <label>{label}{lockNode}</label>
        <div
          className={'longtext-preview' + (showAll ? '' : ' clamped')}
          {...(pv.truncated ? { onClick: toggle, title: 'Tap to expand' } : {})}
        >
          {showAll ? text : pv.text}
        </div>
        <div className="longtext-meta small-txt muted">
          <span className="longtext-count">{count}</span>
          {pv.truncated ? (
            <button className="small" onClick={toggle}>{expanded ? 'Show less' : 'Show more'}</button>
          ) : null}
        </div>
      </div>
    );
  }

  const commit = (e) => {
    if (e.target.value !== text) setField(engine, charId, fieldKey, e.target.value);
  };
  return (
    <div className="longtext-block">
      <label>{label}{lockNode}</label>
      <textarea
        ref={taRef}
        className="autogrow"
        defaultValue={text}
        key={charId + '|' + fieldKey + '|' + text}
        placeholder={placeholder}
        rows="3"
        onBlur={commit}
        onInput={(e) => { setCount(longtextCountText(e.target.value)); fitTextarea(e.target); }}
      />
      <div className="longtext-meta small-txt muted">
        <span className="longtext-count">{count}</span>
      </div>
    </div>
  );
}

// ---- Death saves (rendered in exactly one place — spec §5.3) ----

export function DeathSaves({ engine, charId, c }) {
  return (
    <div className="mt">
      <div className="small-txt muted">Death save successes</div>
      <div className="pips" id="dsSucc">
        {[0, 1, 2].map((i) => (
          <button
            key={'s' + i}
            className={'pip' + (c.deathSaves.succ > i ? ' on-s' : '')}
            onClick={() => setDeathSave(engine, charId, 'succ', i)}
          >
            ✓
          </button>
        ))}
      </div>
      <div className="small-txt muted mt">Death save failures</div>
      <div className="pips">
        {[0, 1, 2].map((i) => (
          <button
            key={'f' + i}
            className={'pip' + (c.deathSaves.fail > i ? ' on-f' : '')}
            onClick={() => setDeathSave(engine, charId, 'fail', i)}
          >
            ✕
          </button>
        ))}
        <button className="small" id="rollDeath" style={{ marginLeft: 8 }} onClick={() => rollDeathSave(engine, charId)}>
          Roll death save
        </button>
      </div>
    </div>
  );
}
