// Inventory tab — coin purse, carrying line, inventory rows, add
// item via the SRD item picker (wide modal, stays open so several
// items can be added in a row) + custom item. Inventory is always
// editable — never locked. Spec §6.3.
//
// NOTE: there is no addInventoryItem action in actions/party.js
// (addItem only pushes the row, with no armour-AC handling), so the
// picker add is implemented here following vanilla addInventoryItem
// in js/render.js: push the row, applyArmourAC for armour exactly as
// a Reference armour add does, record the field changes, save, toast.
// See the report for the action gap.

import React, { useState } from 'react';
import { syncClone } from '../../lib/sync/sync-diff.js';
import { uid } from '../../lib/util.js';
import { SRD_DATA } from '../../lib/srd.js';
import { getHomebrewList, findHomebrew } from '../../lib/constants.js';
import { applyArmourAC } from '../../lib/characters.js';
import { deleteItem } from '../../actions/party.js';
import { Field, RowField, totalWeight, carryCap } from './sheetHelpers.jsx';
import { useModal } from '../Modal.jsx';

function itemPickerSourceLabel(engine) {
  const rs = (engine && engine.party && engine.party.ruleset) || '5e2014';
  if (rs === '5e2024') return 'SRD 5.2 · D&D 5e 2024';
  if (rs === 'essentials') return 'Essentials Kit · SRD 5.1 gear';
  return 'SRD 5.1 · D&D 5e 2014';
}

function itemPickerItems(cat, q) {
  const D = SRD_DATA;
  if (!D) return [];
  const out = [];
  (D.WEAPONS || []).forEach((w) => out.push({
    name: w.name, cat: 'weapons',
    detail: w.kind + ' · ' + w.damage + ' ' + w.type + (w.props ? ', ' + w.props : ''),
    cost: w.cost || '', weight: w.weight,
  }));
  (D.ARMOUR || []).forEach((a) => out.push({
    name: a.name, cat: 'armour',
    detail: a.kind + ' armour · AC ' + a.ac + (a.stealth ? ', ' + a.stealth : ''),
    cost: a.cost || '', weight: a.weight,
  }));
  (D.GEAR || []).forEach((g) => out.push({
    name: g.name, cat: (g.kind === 'Tools' ? 'tools' : 'gear'),
    detail: g.kind, cost: g.cost || '', weight: (g.weight == null ? null : g.weight),
  }));
  getHomebrewList('weapons').forEach((w) => out.push({
    name: w.name, cat: 'weapons',
    detail: (w.kind || 'Weapon') + ' · ' + (w.damage || '') + ' ' + (w.type || '') + ' (Homebrew)',
    cost: w.cost || '', weight: w.weight, homebrew: true,
  }));
  getHomebrewList('armour').forEach((a) => out.push({
    name: a.name, cat: 'armour',
    detail: (a.kind || 'Armour') + ' · AC ' + (a.ac || '') + ' (Homebrew)',
    cost: a.cost || '', weight: a.weight, homebrew: true,
  }));
  getHomebrewList('gear').forEach((g) => out.push({
    name: g.name, cat: 'gear', detail: 'Homebrew gear',
    cost: g.cost || '', weight: (g.weight == null ? null : g.weight), homebrew: true,
  }));
  let list = out;
  if (cat && cat !== 'all') list = list.filter((it) => it.cat === cat);
  if (q) {
    const needle = String(q).toLowerCase();
    list = list.filter((it) => it.name.toLowerCase().indexOf(needle) >= 0 || it.detail.toLowerCase().indexOf(needle) >= 0);
  }
  return list;
}

function fmtPickerWeight(w) { return (w == null || w === '') ? '—' : (w + ' lb'); }

function ItemPicker({ engine, charId, modal }) {
  const [cat, setCat] = useState('all');
  const [q, setQ] = useState('');
  const [customName, setCustomName] = useState('');
  const [customQty, setCustomQty] = useState(1);
  const [customWeight, setCustomWeight] = useState('');
  const customNameRef = React.useRef(null);

  const addInventoryItem = (item) => {
    const c = engine.activeChar(charId);
    if (!c) return;
    const before = syncClone(c);
    c.inventory.push({ id: uid(), name: item.name, qty: 1, weight: (item.weight == null ? 0 : +item.weight) });
    let acNote = '';
    if (item.cat === 'armour') {
      const ar = (SRD_DATA.ARMOUR || []).find((x) => x.name === item.name) || findHomebrew('armour', item.name);
      if (ar) { applyArmourAC(c, ar); acNote = ' · AC ' + c.ac; }
    }
    engine.recordCharacterFieldChanges(c.id, before, c, false);
    engine.saveParty();
    engine.showToast('Added to inventory', item.name, ((item.weight == null ? 0 : +item.weight) + ' lb' + (item.cost ? ' · ' + item.cost : '') + acNote), '');
  };

  const addCustom = () => {
    const name = String(customName || '').trim();
    if (!name) { if (customNameRef.current) customNameRef.current.focus(); return; }
    const qty = Math.max(1, +customQty || 1);
    const w = Math.max(0, +customWeight || 0);
    const c = engine.activeChar(charId);
    if (!c) return;
    const before = syncClone(c);
    c.inventory.push({ id: uid(), name, qty, weight: w });
    engine.recordCharacterFieldChanges(c.id, before, c, false);
    engine.saveParty();
    engine.showToast('Added to inventory', name, w + ' lb', '');
    setCustomName('');
    setCustomQty(1);
    setCustomWeight('');
  };

  const cats = [['all', 'All'], ['weapons', 'Weapons'], ['armour', 'Armour'], ['gear', 'Adventuring gear'], ['tools', 'Tools']];
  const items = itemPickerItems(cat, q);

  return (
    <div>
      <h2 className="serif">Add to inventory</h2>
      <p className="small-txt muted" style={{ margin: '0 0 4px' }}>
        Common items from {itemPickerSourceLabel(engine)}. Tap + Add — the item lands in your inventory with its weight pre-filled. The picker stays open so you can add several.
      </p>
      <input
        id="itemPickerSearch"
        type="search"
        placeholder="Search items… e.g. rope, lantern"
        aria-label="Search items"
        style={{ width: '100%', minHeight: 44 }}
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="picker-cats" id="itemPickerCats">
        {cats.map(([key, label]) => (
          <button key={key} className={cat === key ? 'on' : ''} onClick={() => setCat(key)}>{label}</button>
        ))}
      </div>
      <div className="picker-list" id="itemPickerList">
        {!items.length ? (
          <p className="muted small-txt" style={{ margin: 0 }}>No items match — try a different search, or add a custom item below.</p>
        ) : items.map((it, i) => (
          <div className="picker-row" key={it.name + i}>
            <div className="pname">
              {it.name}
              {it.homebrew ? <span className="small-txt" style={{ color: 'var(--accent)' }}> Homebrew</span> : null}
              <small>{it.detail}</small>
            </div>
            <span className="pmeta"><b>{it.cost || ''}</b> · {fmtPickerWeight(it.weight)}</span>
            <button className="small primary" onClick={() => addInventoryItem(it)}>+ Add</button>
          </div>
        ))}
      </div>
      <h3 className="mt">Custom item</h3>
      <p className="small-txt muted" style={{ margin: '0 0 6px' }}>Not in the list? Add your own.</p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input
          id="itemPickerCustomName"
          ref={customNameRef}
          placeholder="Item name"
          style={{ flex: 2, minWidth: 140, minHeight: 44 }}
          value={customName}
          onChange={(e) => setCustomName(e.target.value)}
        />
        <input
          id="itemPickerCustomQty"
          type="number"
          min="1"
          value={customQty}
          placeholder="Qty"
          style={{ maxWidth: 70, minHeight: 44 }}
          aria-label="Quantity"
          onChange={(e) => setCustomQty(e.target.value)}
        />
        <input
          id="itemPickerCustomWeight"
          type="number"
          min="0"
          step="0.1"
          value={customWeight}
          placeholder="Weight (lb)"
          style={{ maxWidth: 110, minHeight: 44 }}
          aria-label="Weight in lb"
          onChange={(e) => setCustomWeight(e.target.value)}
        />
        <button className="primary" id="itemPickerCustomAdd" onClick={addCustom}>+ Add custom</button>
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 14 }}>
        <button id="itemPickerClose" onClick={() => modal.closeModal()}>Done</button>
      </div>
    </div>
  );
}

export default function InventoryTab({ engine, c }) {
  const charId = c.id;
  const modal = useModal();
  const tw = totalWeight(c);
  const cap = carryCap(c);

  return (
    <section className="panel">
      <h2>Inventory &amp; coin purse</h2>
      <h3>Coin purse</h3>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 8 }}>
        <div><label>PP</label><Field engine={engine} charId={charId} path="coins.pp" value={c.coins.pp} type="number" /></div>
        <div><label>GP</label><Field engine={engine} charId={charId} path="coins.gp" value={c.coins.gp} type="number" /></div>
        <div><label>EP</label><Field engine={engine} charId={charId} path="coins.ep" value={c.coins.ep} type="number" /></div>
        <div><label>SP</label><Field engine={engine} charId={charId} path="coins.sp" value={c.coins.sp} type="number" /></div>
        <div><label>CP</label><Field engine={engine} charId={charId} path="coins.cp" value={c.coins.cp} type="number" /></div>
      </div>
      <p className={'small-txt ' + (tw > cap ? '' : 'muted')} style={tw > cap ? { color: 'var(--bad)', fontWeight: 700 } : undefined}>
        Carrying {tw} lb of {cap} lb capacity (STR × 15){tw > cap ? ' — encumbered!' : ''}
      </p>
      {c.inventory.length ? (
        <table>
          <thead><tr><th>Item</th><th>Qty</th><th>Weight (lb)</th><th></th></tr></thead>
          <tbody>
            {c.inventory.map((it, i) => (
              <tr key={it.id || i}>
                <td><RowField engine={engine} charId={charId} arr="inventory" row={it} idx={i} fieldKey="name" /></td>
                <td><RowField engine={engine} charId={charId} arr="inventory" row={it} idx={i} fieldKey="qty" type="number" min="0" style={{ maxWidth: 70 }} /></td>
                <td><RowField engine={engine} charId={charId} arr="inventory" row={it} idx={i} fieldKey="weight" type="number" min="0" step="0.1" style={{ maxWidth: 80 }} /></td>
                <td><button className="small danger" aria-label="Delete item" onClick={() => deleteItem(engine, charId, it.id)}>✕</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted small-txt">Inventory is empty.</p>
      )}
      <button className="small mt" id="addItem" onClick={() => modal.openModal(<ItemPicker engine={engine} charId={charId} modal={modal} />, { wide: true })}>
        + Add item
      </button>
      <span className="small-txt muted" style={{ marginLeft: 8 }}>Browse SRD weapons, armour &amp; gear, or add a custom item.</span>
    </section>
  );
}
