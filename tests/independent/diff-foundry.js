// diff-foundry.js — verify foundryParse against the DM's six real
// Foundry dnd5e 4.x exports, field by field, with ground truth computed
// independently from the raw JSON (not from the parser's own helpers).
//
// Usage: node tests/independent/diff-foundry.js
// Exits 0 only if every field matches for all six characters.
// Fixtures live in tests/independent/fixtures/fvtt-*.json (copies of the
// DM's exports, 27 Nov 2026).
'use strict';
const fs = require('fs');
const path = require('path');
const harness = require('./harness.js');

const FIX_DIR = path.join(__dirname, 'fixtures');
const LOCAL_DIR = path.resolve(__dirname, '..', '..');

function loadLocalCode() {
  const html = fs.readFileSync(path.join(LOCAL_DIR, 'index.html'), 'utf8');
  // Same rule as the harness: every <script src="..."> in document order,
  // plus any inline <script> blocks, read from the local source tree.
  const scripts = [];
  const re = /<script(?:\s+src="([^"]+)")?[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[1]) scripts.push({ name: m[1], code: fs.readFileSync(path.join(LOCAL_DIR, m[1]), 'utf8') });
    else if (m[2] && m[2].trim()) scripts.push({ name: 'inline', code: m[2] });
  }
  if (!scripts.length) throw new Error('no <script> tags found in local index.html');
  const body = html.match(/<body>([\s\S]*?)<\/body>/i);
  return {
    scripts,
    bodyHtml: body ? body[1].replace(/<script[\s\S]*?<\/script>/g, '') : '',
    source: 'local',
  };
}

// ---- Independent ground-truth helpers (re-implemented here) ----
function mod(score) { return Math.floor((score - 10) / 2); }
function pb(level) { return 2 + Math.floor((level - 1) / 4); }
function fmtMod(n) { return n >= 0 ? '+' + n : '' + n; }

const SLOT_TABLES = {
  full: [[2], [3], [4, 2], [4, 3], [4, 3, 2], [4, 3, 3], [4, 3, 3, 1], [4, 3, 3, 2], [4, 3, 3, 3, 1], [4, 3, 3, 3, 2], [4, 3, 3, 3, 2, 1], [4, 3, 3, 3, 2, 1], [4, 3, 3, 3, 2, 1, 1], [4, 3, 3, 3, 2, 1, 1], [4, 3, 3, 3, 2, 1, 1, 1], [4, 3, 3, 3, 2, 1, 1, 1], [4, 3, 3, 3, 2, 1, 1, 1, 1], [4, 3, 3, 3, 3, 1, 1, 1, 1], [4, 3, 3, 3, 3, 2, 1, 1, 1], [4, 3, 3, 3, 3, 2, 2, 1, 1]],
  half: [[0], [2], [3], [3], [4, 2], [4, 2], [4, 3], [4, 3], [4, 3, 2], [4, 3, 2], [4, 3, 3], [4, 3, 3], [4, 3, 3, 1], [4, 3, 3, 1], [4, 3, 3, 2], [4, 3, 3, 2], [4, 3, 3, 3, 1], [4, 3, 3, 3, 1], [4, 3, 3, 3, 2], [4, 3, 3, 3, 2]],
  third: [[0], [0], [2], [3], [3], [3], [4, 2], [4, 2], [4, 2], [4, 3], [4, 3], [4, 3], [4, 3, 2], [4, 3, 2], [4, 3, 2], [4, 3, 3], [4, 3, 3], [4, 3, 3], [4, 3, 3, 1], [4, 3, 3, 1]],
};
const HIT_DIE = { barbarian: 12, fighter: 10, paladin: 10, ranger: 10, bard: 8, cleric: 8, druid: 8, monk: 8, rogue: 8, warlock: 8, artificer: 8, sorcerer: 6, wizard: 6 };

// Ground truth for story text, derived from the raw export: HTML tags
// are stripped (block tags become line breaks) and the plain-text
// newlines Foundry stores are PRESERVED — a multi-line appearance must
// stay multi-line. (An earlier version of both this helper and the
// parser collapsed all whitespace to spaces, so the diff passed while
// the display lost every line break.)
function storyText(v) {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v.map(storyText).filter(Boolean).join('\n\n');
  if (typeof v === 'object') return storyText(v.value);
  var s = String(v).replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<\/h[1-6]>/gi, '\n\n').replace(/<\/li>/gi, '\n').replace(/<[^>]*>/g, '');
  s = s.replace(/&nbsp;/g, ' ');
  return s.split('\n').map(function (line) { return line.replace(/[ \t]+/g, ' ').trim(); }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Resolve a custom damage formula the way Foundry would, independently.
function resolveFormula(formula, abMod, prof) {
  let s = String(formula || '');
  s = s.replace(/@abilities\.([a-z]{3})\.mod/gi, (m, k) => String(mod(ABILITIES[k.toLowerCase()] || 10)));
  s = s.replace(/@mod/g, String(abMod));
  s = s.replace(/@prof/g, String(prof));
  s = s.replace(/@attributes\.prof/g, String(prof));
  s = s.replace(/@scale(\.[A-Za-z0-9_.\-]+)?/g, '0');
  s = s.replace(/@[A-Za-z0-9_.]+/g, '0');
  s = s.replace(/\[[^\]]*\]/g, ''); // [type] brackets
  s = s.replace(/\s+/g, '').replace(/\+\+/g, '+').replace(/\+-/g, '-').replace(/-\+/g, '-');
  return s;
}
let ABILITIES = {};
function normaliseDamage(expr) {
  const terms = String(expr).match(/[+-]?[^+-]+/g) || [];
  const dice = [];
  let flat = 0;
  terms.forEach((t) => {
    const m = t.match(/^([+-]?)(\d*)d(\d+)$/i);
    if (m) dice.push({ count: parseInt(m[2] || '1', 10), sides: parseInt(m[3], 10) });
    else { const n = parseInt(t, 10); if (!isNaN(n)) flat += n; }
  });
  let text = dice.map((d) => d.count + 'd' + d.sides).join('+');
  if (flat) text += (text ? (flat > 0 ? '+' : '') : '') + flat;
  return { dice, flat, text };
}
function parseBonus(str) {
  if (str === undefined || str === null || str === '') return 0;
  const s = String(str).replace(/\s+/g, '').replace(/\+\+/g, '+').replace(/\+-/g, '-');
  if (/^[+-]?\d+$/.test(s)) return parseInt(s, 10);
  return 0;
}

function expectedFor(actor) {
  const sys = actor.system || {};
  const items = actor.items || [];
  ABILITIES = {};
  Object.keys(sys.abilities || {}).forEach((k) => {
    const a = sys.abilities[k];
    ABILITIES[k] = typeof a === 'object' ? (a.value !== undefined ? a.value : a.score) : a;
  });
  const classes = items.filter((i) => i.type === 'class');
  const level = classes.reduce((n, i) => n + (+((i.system || {}).levels || 1)), 0);
  const cls = classes[0] || {};
  const clsSys = cls.system || {};
  const prog = (clsSys.spellcasting || {}).progression || 'none';
  const die = HIT_DIE[(cls.name || '').toLowerCase()] || 10;
  const conMod = mod(ABILITIES.con || 10);
  const race = (items.find((i) => i.type === 'race' || i.type === 'species') || {}).name || '';

  // HP max from advancement
  let hpAdv = null;
  (clsSys.advancement || []).forEach((a) => { if (a && a.type === 'HitPoints' && a.value) hpAdv = a.value; });
  let hpMax = null;
  if (sys.attributes && sys.attributes.hp && (sys.attributes.hp.max === null || sys.attributes.hp.max === undefined)) {
    let total = 0;
    for (let lv = 1; lv <= level; lv++) {
      const v = hpAdv ? hpAdv[String(lv)] : undefined;
      let roll;
      if (v === 'max') roll = die;
      else if (v === 'avg') roll = Math.floor(die / 2) + 1;
      else if (v !== undefined && v !== null && v !== '' && !isNaN(+v)) roll = +v;
      else roll = lv === 1 ? die : Math.floor(die / 2) + 1;
      total += roll + conMod;
    }
    const overall = sys.attributes.hp.bonuses && sys.attributes.hp.bonuses.overall !== '' ? +sys.attributes.hp.bonuses.overall || 0 : 0;
    hpMax = total + overall;
  } else if (sys.attributes && sys.attributes.hp) {
    hpMax = +sys.attributes.hp.max || 0;
  }

  // AC
  let ac = null;
  const acObj = (sys.attributes || {}).ac || {};
  if (String(acObj.calc || '').toLowerCase() === 'mage') ac = 13 + mod(ABILITIES.dex || 10);
  else if (typeof acObj.flat === 'number') ac = acObj.flat;
  else if (typeof acObj.formula === 'string' && acObj.formula && /^[+\d\s]+$/.test(acObj.formula)) {
    ac = (acObj.formula.match(/[+-]?\d+/g) || []).reduce((n, t) => n + (parseInt(t, 10) || 0), 0);
  } else if (typeof acObj.value === 'number') ac = acObj.value;

  // Spell slots
  const slots = {};
  const sp = sys.spells || {};
  for (let i = 1; i <= 9; i++) {
    const slot = sp['spell' + i];
    if (!slot) { slots[i] = { max: 0, used: 0 }; continue; }
    let max = 0;
    if (slot.max !== undefined && slot.max !== null) max = +slot.max || 0;
    else if (slot.override !== undefined && slot.override !== null) max = +slot.override || 0;
    else if (prog !== 'none' && SLOT_TABLES[prog] && SLOT_TABLES[prog][level - 1]) max = +(SLOT_TABLES[prog][level - 1][i - 1] || 0);
    const remaining = slot.value !== undefined && slot.value !== null ? +slot.value || 0 : max;
    slots[i] = { max, used: Math.max(0, max - remaining) };
  }

  // Weapons
  const bonuses = sys.bonuses || {};
  function globalAtk(kind) {
    const b = bonuses[kind];
    if (!b) return 0;
    return parseBonus(b.attack !== undefined ? b.attack : b);
  }
  function globalDmg(kind) {
    const b = bonuses[kind];
    if (!b || b.damage === undefined) return 0;
    return parseBonus(b.damage);
  }
  const weapons = [];
  items.filter((i) => i.type === 'weapon').forEach((it) => {
    const isys = it.system || {};
    const acts = isys.activities || {};
    let act = null;
    Object.keys(acts).forEach((k) => { if (!act && acts[k] && acts[k].type === 'attack') act = acts[k]; });
    const props = Array.isArray(isys.properties) ? isys.properties : [];
    const isFinesse = props.indexOf('fin') >= 0;
    const atkType = (act && act.attack && act.attack.type && act.attack.type.value) || '';
    const isRanged = /ranged/i.test(atkType);
    let abKey = '';
    const rawAb = (act && act.attack && act.attack.ability) || '';
    if (rawAb && ABILITIES[rawAb.toLowerCase()] !== undefined) abKey = rawAb.toLowerCase();
    else if (isRanged) abKey = 'dex';
    else if (isFinesse) abKey = mod(ABILITIES.dex || 10) >= mod(ABILITIES.str || 10) ? 'dex' : 'str';
    else abKey = 'str';
    const abMod = mod(ABILITIES[abKey] || 10);
    const proficient = isys.proficient === undefined ? true : !!isys.proficient;
    const atkBonus = parseBonus(isys.attackBonus) + parseBonus(act && act.attack ? act.attack.bonus : '');
    const magic = (isys.magicalBonus !== undefined && isys.magicalBonus !== null) ? +isys.magicalBonus || 0 : 0;
    const bonus = abMod + (proficient ? pb(level) : 0) + atkBonus + magic + globalAtk(isRanged ? 'rwak' : 'mwak');
    // Damage from custom base formula
    let formula = '', dmgType = '';
    const dmg = isys.damage || {};
    if (dmg.base && dmg.base.custom && dmg.base.custom.enabled && dmg.base.custom.formula) {
      formula = dmg.base.custom.formula;
      dmgType = (dmg.base.types && dmg.base.types[0]) || '';
    }
    let damage = '', versatile = '';
    if (formula) {
      const hasMod = /@mod|@abilities/i.test(formula);
      const resolved = resolveFormula(formula, abMod, pb(level));
      const norm = normaliseDamage(resolved);
      let flat = norm.flat;
      if (norm.dice.length && !hasMod) flat += abMod;
      const baseFlat = hasMod ? norm.flat - abMod : norm.flat;
      if (magic && baseFlat < magic) flat += magic;
      if (dmg.bonus !== undefined && dmg.bonus !== '' && dmg.bonus !== null) flat += +dmg.bonus || 0;
      flat += globalDmg(isRanged ? 'rwak' : 'mwak');
      damage = norm.dice.length
        ? norm.dice.map((d) => d.count + 'd' + d.sides).join('+') + (flat ? fmtMod(flat) : '')
        : String(flat);
    }
    if (dmg.versatile && dmg.versatile.custom && dmg.versatile.custom.enabled && dmg.versatile.custom.formula) {
      const vr = normaliseDamage(resolveFormula(dmg.versatile.custom.formula, abMod, pb(level)));
      versatile = vr.text;
    }
    weapons.push({ name: it.name, ability: abKey, bonus, damage, damageType: dmgType, versatile, proficient });
  });

  // Limited-use features: feat items only, with a usable uses.max.
  // Formula resolution mirrors the sheet's (independent re-implementation
  // here): @abilities.<k>.mod -> ability modifier, @prof -> PB,
  // @details.level / @item.level -> level, @mod -> spellcasting ability
  // modifier, @scale / anything else @token -> 0; the result must be
  // plain arithmetic or it is not a count. Consumables, equipment and
  // spells also carry uses.max and are NOT features.
  const scaKey = (typeof sys.attributes.spellcasting === 'string' && sys.attributes.spellcasting)
    ? sys.attributes.spellcasting.toLowerCase()
    : (prog === 'full' || prog === 'half' || prog === 'third' || prog === 'pact')
      ? (((clsSys.spellcasting || {}).ability) || (/wizard|artificer/.test((cls.name || '').toLowerCase()) ? 'int' : /cleric|druid|ranger/.test((cls.name || '').toLowerCase()) ? 'wis' : 'cha'))
      : 'int';
  const limitedFeatures = [];
  items.filter((i) => i.type === 'feat' || i.type === 'feature').forEach((it) => {
    const u = (it.system || {}).uses || {};
    if (u.max === undefined || u.max === null || u.max === '') return;
    let s = String(u.max);
    s = s.replace(/@abilities\.([a-z]{3})\.mod/gi, (m, k) => String(mod(ABILITIES[k.toLowerCase()] || 10)));
    s = s.replace(/@mod/g, String(mod(ABILITIES[scaKey] || 10)));
    s = s.replace(/@attributes\.prof/g, String(pb(level)));
    s = s.replace(/@prof/g, String(pb(level)));
    s = s.replace(/@details\.level/g, String(level));
    s = s.replace(/@item\.level/g, String(level));
    s = s.replace(/@scale(\.[A-Za-z0-9_.\-]+)?/g, '0');
    s = s.replace(/@[A-Za-z0-9_.]+/g, '0');
    s = s.replace(/\s+/g, '').replace(/\+\+/g, '+').replace(/\+-/g, '-').replace(/-\+/g, '-');
    if (!/^[+\d-]+$/.test(s)) return;
    const total = (s.match(/[+-]?\d+/g) || []).reduce((n, t) => n + (parseInt(t, 10) || 0), 0);
    if (total <= 0) return;
    const period = (Array.isArray(u.recovery) && u.recovery.length) ? String(u.recovery[0].period || '').toLowerCase() : '';
    const recharge = period === 'sr' ? 'short' : (period === 'lr' || period === 'day' || period === 'dawn') ? 'long' : 'none';
    const entry = { name: it.name, max: total, used: Math.max(0, Math.min(total, +u.spent || 0)), recharge };
    const ex = limitedFeatures.find((f) => f.name === it.name);
    if (ex) { ex.max = entry.max; ex.used = entry.used; ex.recharge = entry.recharge; }
    else limitedFeatures.push(entry);
  });

  // Spells multiset (name + level)
  const spells = items.filter((i) => i.type === 'spell').map((i) => ({
    name: i.name, level: +(((i.system || {}).level) || 0),
  }));
  // Inventory multiset (everything except class/race/background/subclass/feat/spell)
  const inv = items.filter((i) => ['class', 'race', 'species', 'background', 'subclass', 'feat', 'feature', 'spell'].indexOf(i.type) < 0)
    .map((i) => i.name);
  const det = sys.details || {};
  const conditions = [];
  (actor.effects || []).forEach((ef) => {
    (ef.statuses || []).forEach((s) => { if (conditions.indexOf(s) < 0) conditions.push(s); });
  });
  return {
    name: actor.name,
    className: classes.map((c) => c.name + ((+((c.system || {}).levels || 1)) > 1 ? ' ' + ((c.system || {}).levels) : '')).join(' / '),
    level, race, die,
    abilities: Object.assign({}, ABILITIES),
    saveProf: Object.keys(sys.abilities || {}).reduce((o, k) => { o[k] = +(sys.abilities[k].proficient || 0) > 0; return o; }, {}),
    skills: Object.keys(sys.skills || {}).reduce((o, k) => { o[k] = +((sys.skills[k] || {}).value || 0); return o; }, {}),
    hp: { current: +((sys.attributes.hp || {}).value || 0), max: hpMax, temp: +((sys.attributes.hp || {}).temp || 0) },
    ac, speed: +((((sys.attributes || {}).movement || {}).walk) || 30),
    // Spellcasting ability: attributes.spellcasting when set; a
    // non-caster keeps the sheet's newCharacter default ("int").
    spellcastingAbility: scaKey,
    slots, weapons, spells, inventory: inv, conditions, limitedFeatures,
    story: {
      appearance: storyText(det.appearance), traits: storyText(det.trait),
      ideals: storyText(det.ideal), bonds: storyText(det.bond), flaws: storyText(det.flaw),
    },
    coins: Object.keys(sys.currency || {}).reduce((o, k) => { o[k] = +(sys.currency[k] || 0); return o; }, {}),
  };
}

function multiset(arr, key) {
  const m = {};
  arr.forEach((x) => { const k = key ? key(x) : x; m[k] = (m[k] || 0) + 1; });
  return m;
}
function diffMultiset(label, exp, act, key, diffs) {
  const em = multiset(exp, key), am = multiset(act, key);
  const keys = new Set([...Object.keys(em), ...Object.keys(am)]);
  keys.forEach((k) => {
    if ((em[k] || 0) !== (am[k] || 0)) diffs.push(label + ' ' + k + ': expected x' + (em[k] || 0) + ', got x' + (am[k] || 0));
  });
}

function main() {
  const code = loadLocalCode();
  const files = fs.readdirSync(FIX_DIR).filter((f) => f.startsWith('fvtt-Actor-') && f.endsWith('.json')).sort();
  if (!files.length) { console.error('No fixtures in ' + FIX_DIR); process.exit(2); }
  let totalDiffs = 0;
  files.forEach((file) => {
    const actor = JSON.parse(fs.readFileSync(path.join(FIX_DIR, file), 'utf8'));
    const exp = expectedFor(actor);
    const s = harness.createSheet(code);
    s.runInCtx('globalThis.__parsed = foundryParse(' + JSON.stringify(actor) + ')');
    const got = s.runInCtx('globalThis.__parsed');
    const diffs = [];
    function eq(label, a, b) { if (a !== b) diffs.push(label + ': expected ' + JSON.stringify(a) + ', got ' + JSON.stringify(b)); }
    eq('name', exp.name, got.name);
    eq('className', exp.className, got.className);
    eq('level', exp.level, got.level);
    eq('race', exp.race, got.race);
    Object.keys(exp.abilities).forEach((k) => eq('abilities.' + k, exp.abilities[k], got.abilities[k]));
    Object.keys(exp.saveProf).forEach((k) => eq('saveProf.' + k, exp.saveProf[k], !!got.saveProf[k]));
    Object.keys(exp.skills).forEach((k) => eq('skills.' + k, exp.skills[k], got.skills[k]));
    eq('hp.current', exp.hp.current, got.hp.current);
    eq('hp.max', exp.hp.max, got.hp.max);
    eq('hp.temp', exp.hp.temp, got.hp.temp);
    eq('ac', exp.ac, got.ac);
    eq('speed', exp.speed, got.speed);
    eq('spellcastingAbility', exp.spellcastingAbility, got.spellcastingAbility);
    eq('hitDice.die', exp.die, got.hitDice.die);
    eq('hitDice.total', exp.level, got.hitDice.total);
    eq('hitDice.used', 0, got.hitDice.used);
    for (let i = 1; i <= 9; i++) {
      eq('spellSlots.' + i + '.max', exp.slots[i].max, got.spellSlots[i].max);
      eq('spellSlots.' + i + '.used', exp.slots[i].used, got.spellSlots[i].used);
    }
    // Weapons: match by name in order (duplicates keep order)
    eq('weapon count', exp.weapons.length, got.attacks.length);
    exp.weapons.forEach((w, i) => {
      const g = got.attacks[i] || {};
      eq('weapon[' + i + '] name', w.name, g.name);
      eq('weapon[' + i + '] ' + w.name + ' ability', w.ability, g.ability);
      eq('weapon[' + i + '] ' + w.name + ' bonus', w.bonus, g.bonus);
      eq('weapon[' + i + '] ' + w.name + ' damage', w.damage, g.damage);
      eq('weapon[' + i + '] ' + w.name + ' damageType', w.damageType, g.damageType);
      if (w.versatile) {
        if (!String(g.notes || '').includes('Versatile (' + w.versatile + ')')) {
          diffs.push('weapon[' + i + '] ' + w.name + ' versatile note: expected "Versatile (' + w.versatile + ')" in notes, got ' + JSON.stringify(g.notes));
        }
      }
    });
    diffMultiset('spell', exp.spells, got.spells, (x) => x.name + ' (L' + x.level + ')', diffs);
    diffMultiset('inventory', exp.inventory, got.inventory, (x) => (typeof x === 'string' ? x : x.name), diffs);
    // Limited-use features: feat items only, in export order; nothing
    // from consumables, equipment or spells may appear here.
    eq('limitedFeatures count', exp.limitedFeatures.length, (got.limitedFeatures || []).length);
    exp.limitedFeatures.forEach((f, i) => {
      const g = (got.limitedFeatures || [])[i] || {};
      eq('limitedFeatures[' + i + '] name', f.name, g.name);
      eq('limitedFeatures[' + i + '] ' + f.name + ' max', f.max, g.max);
      eq('limitedFeatures[' + i + '] ' + f.name + ' used', f.used, g.used);
      eq('limitedFeatures[' + i + '] ' + f.name + ' recharge', f.recharge, g.recharge);
    });
    Object.keys(exp.story).forEach((k) => eq('story.' + k, exp.story[k], (got.story || {})[k]));
    Object.keys(exp.coins).forEach((k) => eq('coins.' + k, exp.coins[k], got.coins[k]));
    // Conditions: only those the sheet recognises (CONDITIONS list)
    console.log('\n=== ' + exp.name + ' (' + exp.className + ', level ' + exp.level + ') ===');
    console.log('HP ' + got.hp.current + '/' + got.hp.max + ' (temp ' + got.hp.temp + ')  AC ' + got.ac +
      '  speed ' + got.speed + '  slots ' + [1, 2, 3, 4, 5].map((i) => got.spellSlots[i].max + '/' + got.spellSlots[i].used).join(' ') +
      '  weapons ' + got.attacks.length + '  spells ' + got.spells.length + '  inventory ' + got.inventory.length);
    console.log('  Limited-use: ' + ((got.limitedFeatures || []).map((f) => f.name + ' ' + (f.max - f.used) + '/' + f.max + ' ' + f.recharge).join(', ') || 'none'));
    if (diffs.length) {
      totalDiffs += diffs.length;
      diffs.forEach((d) => console.log('  DIFF: ' + d));
    } else {
      console.log('  No diffs — every field matches.');
    }
  });
  console.log('\nTotal diffs: ' + totalDiffs + ' across ' + files.length + ' characters.');
  process.exit(totalDiffs ? 1 : 0);
}
main();
