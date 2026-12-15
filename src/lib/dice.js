// Dice — pure roll maths, ported from js/dice.js.
// Every d20 / damage roll is built from named parts [{label, value}],
// so the toast and the dice log show WHERE each bonus came from.
// logRoll / showToast / rollCheck live on the engine / in actions:
// they record intents and touch UI state, so they are not pure.

import { mod, profBonus } from './util.js';
import { SRD_DATA } from './srd.js';

export const ABIL_SHORT = { str: 'Str', dex: 'Dex', con: 'Con', int: 'Int', wis: 'Wis', cha: 'Cha' };

export function partsSum(parts) {
  let t = 0;
  (parts || []).forEach((p) => { t += +p.value || 0; });
  return t;
}

export function fmtParts(parts) {
  let out = '';
  (parts || []).forEach((p) => {
    if (!p || !p.value) return;
    out += ' ' + (p.value > 0 ? '+' : '-') + ' ' + Math.abs(p.value) + ' ' + p.label;
  });
  return out;
}

export function d20Detail(r, parts) {
  const kept = r.kept !== null ? r.kept : r.rolls[0];
  return 'd20 ' + r.rolls.join(', ') + (r.kept !== null ? ' → kept ' + kept : '') + fmtParts(parts) + ' = ' + (kept + partsSum(parts));
}

export function attackAbilityKey(c, a) {
  if (a.ability) return a.ability;
  const ws = SRD_DATA.WEAPONS || [];
  for (let i = 0; i < ws.length; i++) {
    if (ws[i].name === a.name) return weaponAbilityKey(c, ws[i]);
  }
  return null;
}

export function weaponAbilityKey(c, w) {
  const kind = String((w && w.kind) || '');
  const props = String((w && w.props) || '');
  if (kind.indexOf('ranged') >= 0) return 'dex';
  if (props.indexOf('Finesse') >= 0) return mod(c.abilities.dex) >= mod(c.abilities.str) ? 'dex' : 'str';
  return 'str';
}

export function attackParts(c, a) {
  const bonus = +a.bonus || 0;
  const abKey = attackAbilityKey(c, a);
  if (!abKey) return bonus ? [{ label: 'Attack bonus', value: bonus }] : [];
  const abMod = mod(c.abilities[abKey]);
  const pb = profBonus(c.level);
  let prof = null;
  if (a.autoBonus) prof = pb;
  else if (a.prof === true) prof = pb;
  else if (a.prof === false) prof = 0;
  else if ((a.notes || '').indexOf('not proficient') >= 0) prof = 0;
  const magic = +a.magic || 0;
  if (prof === null) {
    const rem = bonus - abMod - magic;
    if (rem === pb) prof = pb;
    else if (rem === 0) prof = 0;
    else return bonus ? [{ label: 'Attack bonus', value: bonus }] : [];
  }
  const parts = [{ label: ABIL_SHORT[abKey], value: abMod }];
  if (prof) parts.push({ label: 'Proficiency', value: prof });
  if (magic) parts.push({ label: 'Magic weapon', value: magic });
  const other = bonus - abMod - (prof || 0) - magic;
  if (other) parts.push({ label: 'Other', value: other });
  return parts;
}

export function damageParts(c, a, bonus) {
  if (!bonus) return [];
  const abKey = attackAbilityKey(c, a);
  if (!abKey) return [{ label: 'Damage bonus', value: bonus }];
  const abMod = mod(c.abilities[abKey]);
  const magic = +a.magic || 0;
  const parts = [{ label: ABIL_SHORT[abKey], value: abMod }];
  if (magic) parts.push({ label: 'Magic weapon', value: magic });
  const other = bonus - abMod - magic;
  if (other) parts.push({ label: 'Other', value: other });
  return parts;
}

export function damageDetail(p, rolls, parts, total, crit, damageType) {
  if (!p.count) return total + (damageType ? ' ' + damageType : '');
  const diceLabel = (crit ? p.count * 2 : p.count) + 'd' + p.sides;
  let s = diceLabel + ': ' + rolls.join(' + ') + fmtParts(parts) + ' = ' + total;
  if (crit) s = 'CRITICAL — dice doubled. ' + s;
  if (damageType) s += ' ' + damageType;
  return s;
}

export function rollDie(sides) { return 1 + Math.floor(Math.random() * sides); }

// Advantage / disadvantage is per-roll in 5e — decided by the
// circumstances of that one roll, never a persistent state. The
// roll-mode toggle is consumed by the d20 roll that uses it and then
// resets to Normal. `mode` is 'normal' | 'adv' | 'dis'.
export function rollD20(mode) {
  if (mode === 'normal') return { rolls: [rollDie(20)], kept: null };
  const a = rollDie(20), b = rollDie(20);
  return { rolls: [a, b], kept: mode === 'adv' ? Math.max(a, b) : Math.min(a, b) };
}

export function parseDice(expr) {
  const s = String(expr || '').replace(/\s+/g, '');
  const m = s.match(/^(\d*)d(\d+)([+-]\d+)?$/i);
  if (m) return { count: parseInt(m[1] || '1', 10), sides: parseInt(m[2], 10), bonus: parseInt(m[3] || '0', 10) };
  const n = parseInt(s, 10);
  if (!isNaN(n)) return { count: 0, sides: 0, bonus: n };
  return null;
}

export function rollDiceExpr(expr) {
  const p = parseDice(expr);
  if (!p) return null;
  const rolls = [];
  let total = p.bonus;
  for (let i = 0; i < p.count; i++) { const r = rollDie(p.sides); rolls.push(r); total += r; }
  return { rolls, total, parsed: p };
}

export function diceEntryId(e) {
  if (!e) return '';
  if (e.uid) return 'uid:' + e.uid;
  return 'legacy:' + (e.t || '') + '|' + (e.label || '') + '|' + (e.total || '');
}

// "Last roll" is this session only: it only shows rolls made in this
// browser session, by anyone. sessionRollIds holds the identity of
// every roll entry seen arriving in this session.
export function lastRollText(c, sessionRollIds) {
  if (!c || !c.diceLog || !c.diceLog.length) return 'No rolls yet';
  const head = c.diceLog[0];
  if (!sessionRollIds[diceEntryId(head)]) return 'No rolls yet';
  return 'Last roll: ' + head.total + ' · ' + head.label;
}
