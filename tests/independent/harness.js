// harness.js — loads the LIVE sheet in a sandboxed VM with a minimal DOM.
//
// The sheet is fetched live from the target URL (production by default,
// staging with --target staging). Every <script src="..."> in the page,
// in document order (data/srd.js, the js/* modules, js/cloud.js,
// js/reference.js), plus any inline <script> blocks, is run in a Node vm
// context against a small, purpose-built DOM implementation below.
// Nothing from the sheet's own code is imported into the test logic: the
// harness only provides browser-shaped objects (document, localStorage,
// fetch, Math.random) and drives the sheet through its own rendered
// buttons and inputs, reading results back from the sheet's own toast
// and dice log.
//
// Deterministic dice: Math.random inside the VM is replaced with a
// function that returns values from a queue set per case. seedDice()
// takes [{sides, face}] and returns a random value that makes
// 1 + floor(rand * sides) === face. The queue is reset immediately
// before the roll action, so uid() calls during setup cannot eat dice.

'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const LOCAL_DIR = path.resolve(__dirname, '..', '..');
const TARGETS = {
  production: 'https://dnd-character-sheet-paulgthomas01-6586.vercel.app/',
  staging: 'https://dnd-character-sheet-staging-paulgthomas01-6586.vercel.app/',
};
// SHEET_URL (set by run.js) points the suite at a custom deployment.
if (process.env.SHEET_URL) TARGETS.custom = process.env.SHEET_URL;

// ---------------------------------------------------------------------------
// Minimal DOM
// ---------------------------------------------------------------------------
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

function decodeEntities(s) {
  return String(s).replace(/&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);/g, function (m, e) {
    if (ENTITIES[m]) return ENTITIES[m];
    if (e[0] === '#') {
      var n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return isNaN(n) ? m : String.fromCharCode(n);
    }
    return m;
  });
}

function parseAttrs(str) {
  var attrs = {};
  var re = /([A-Za-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  var m;
  while ((m = re.exec(str)) !== null) {
    attrs[m[1]] = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
  }
  return attrs;
}

// Parse an HTML fragment into child nodes of `parent`.
function parseFragment(html, parent) {
  var stack = [parent];
  var i = 0;
  function top() { return stack[stack.length - 1]; }
  while (i < html.length) {
    var lt = html.indexOf('<', i);
    if (lt === -1) {
      var tail = html.slice(i);
      if (tail) top().children.push(new Node('#text', {}, top(), tail));
      break;
    }
    if (lt > i) {
      var text = html.slice(i, lt);
      if (text) top().children.push(new Node('#text', {}, top(), text));
    }
    // Comment
    if (html.startsWith('<!--', lt)) {
      var end = html.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    var gt = html.indexOf('>', lt);
    if (gt === -1) break;
    var tagContent = html.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!tagContent || tagContent[0] === '!' || tagContent[0] === '?') continue;
    if (tagContent[0] === '/') {
      var closeName = tagContent.slice(1).trim().split(/\s+/)[0].toLowerCase();
      while (stack.length > 1) {
        var popped = stack.pop();
        if (popped.tag === closeName) break;
      }
      continue;
    }
    var selfClosing = tagContent.endsWith('/');
    if (selfClosing) tagContent = tagContent.slice(0, -1).trim();
    var spaceIdx = tagContent.search(/\s/);
    var tagName = (spaceIdx === -1 ? tagContent : tagContent.slice(0, spaceIdx)).toLowerCase();
    var attrs = spaceIdx === -1 ? {} : parseAttrs(tagContent.slice(spaceIdx + 1));
    var node = new Node(tagName, attrs, top());
    top().children.push(node);
    if (tagName === 'script' || tagName === 'style') {
      var close = html.indexOf('</' + tagName, i);
      var raw = close === -1 ? html.slice(i) : html.slice(i, close);
      if (raw) node.children.push(new Node('#text', {}, node, raw));
      i = close === -1 ? html.length : html.indexOf('>', close) + 1;
      continue;
    }
    if (!VOID.has(tagName) && !selfClosing) stack.push(node);
  }
}

function serialize(node) {
  if (node.tag === '#text') return node.text;
  var attrs = Object.keys(node.attrs).map(function (k) {
    return node.attrs[k] === '' ? ' ' + k : ' ' + k + '="' + String(node.attrs[k]).replace(/&/g, '&amp;').replace(/"/g, '&quot;') + '"';
  }).join('');
  if (VOID.has(node.tag)) return '<' + node.tag + attrs + '>';
  return '<' + node.tag + attrs + '>' + node.children.map(serialize).join('') + '</' + node.tag + '>';
}

// Match one compound selector part: tag, #id, .class, [attr], [attr="v"].
function matchesPart(node, part) {
  if (!node || node.tag === '#text') return false;
  var m;
  var tag = null;
  var rest = part;
  m = rest.match(/^([a-zA-Z][\w-]*)/);
  if (m) { tag = m[1].toLowerCase(); rest = rest.slice(m[0].length); }
  if (tag && node.tag !== tag) return false;
  while (rest.length) {
    if (rest[0] === '#') {
      m = rest.match(/^#([\w-]+)/);
      if (!m || node.attrs.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '.') {
      m = rest.match(/^\.([\w-]+)/);
      var cls = (' ' + (node.attrs.class || '') + ' ').indexOf(' ' + m[1] + ' ') >= 0;
      if (!m || !cls) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      var close = rest.indexOf(']');
      if (close === -1) return false;
      var inner = rest.slice(1, close);
      var eq = inner.match(/^([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/);
      if (!eq) return false;
      var val = node.attrs[eq[1]];
      if (val === undefined) return false;
      if (eq[2] !== undefined || eq[3] !== undefined || eq[4] !== undefined) {
        var want = eq[2] !== undefined ? eq[2] : (eq[3] !== undefined ? eq[3] : eq[4]);
        if (val !== want) return false;
      }
      rest = rest.slice(close + 1);
    } else {
      return false;
    }
  }
  return true;
}

// Selector: one or more compound parts separated by spaces (descendant).
function matchesSelector(node, selector) {
  var parts = selector.trim().split(/\s+/);
  var cur = node;
  for (var p = parts.length - 1; p >= 0; p--) {
    var found = false;
    var n = cur;
    while (n) {
      if (matchesPart(n, parts[p])) { found = true; cur = n.parent; break; }
      n = n.parent;
    }
    if (!found) return false;
  }
  return true;
}

class Node {
  constructor(tag, attrs, parent, text) {
    this.tag = tag;
    this.attrs = attrs || {};
    this.parent = parent || null;
    this.children = [];
    this.listeners = {};
    this.text = text || '';
    this.style = {};
    this._value = undefined;
    this._checked = undefined;
    // NOTE: a textarea's value follows its text children until it is
    // explicitly set (see the value getter). Do NOT initialise _value
    // here, or the rendered text would be lost.
    if (tag === 'input' || tag === 'select') {
      if (this.attrs.value !== undefined) this._value = this.attrs.value;
      if (this.attrs.checked !== undefined) this._checked = true;
    }
    if (tag === 'option' && this.attrs.selected !== undefined) this._selected = true;
  }
  get type() {
    if (this.tag === 'select') return 'select-one';
    if (this.tag === 'textarea') return 'textarea';
    return this.attrs.type || 'text';
  }
  get id() { return this.attrs.id || ''; }
  set id(v) { this.attrs.id = v; }
  get className() { return this.attrs.class || ''; }
  set className(v) { this.attrs.class = v; }
  get hidden() { return this.attrs.hidden !== undefined; }
  set hidden(v) { if (v) this.attrs.hidden = ''; else delete this.attrs.hidden; }
  get disabled() { return this.attrs.disabled !== undefined; }
  set disabled(v) { if (v) this.attrs.disabled = ''; else delete this.attrs.disabled; }
  get value() {
    if (this.tag === 'select') {
      var sel = this.children.find(function (c) { return c._selected; });
      if (sel) return sel.attrs.value !== undefined ? sel.attrs.value : sel.textContent.trim();
      var first = this.children.find(function (c) { return c.tag === 'option'; });
      return first ? (first.attrs.value !== undefined ? first.attrs.value : first.textContent.trim()) : '';
    }
    if (this._value !== undefined) return this._value;
    // A textarea with no explicitly-set value shows its text children
    // (the rendered content, e.g. the Features text).
    if (this.tag === 'textarea') return this.children.map(function (c) { return c.textContent; }).join('');
    return this.attrs.value !== undefined ? this.attrs.value : '';
  }
  set value(v) {
    if (this.tag === 'select') {
      // A real select selects the matching option (and unselects
      // the rest); the getter reads _selected, so mirror that here —
      // otherwise `pick.value = '5e2024'` silently would not take
      // and a change handler would read the old value back.
      var found = false;
      this.children.forEach(function (c) {
        if (c.tag !== 'option') return;
        var match = (c.attrs.value !== undefined ? c.attrs.value : c.textContent.trim()) === String(v);
        c._selected = match;
        if (match) found = true;
      });
      if (!found) this._value = String(v);
      return;
    }
    this._value = String(v);
  }
  get checked() {
    if (this._checked !== undefined) return this._checked;
    return this.attrs.checked !== undefined;
  }
  set checked(v) { this._checked = !!v; }
  get textContent() {
    if (this.tag === '#text') return decodeEntities(this.text);
    // Inputs show their value on screen (the spell DC display, HP
    // fields, textarea contents), so their text includes the value.
    if (this.tag === 'input' || this.tag === 'textarea') return this.value;
    if (this.tag === 'select') {
      var sel = this.children.find(function (c) { return c._selected; });
      return sel ? sel.textContent : '';
    }
    return this.children.map(function (c) { return c.textContent; }).join('');
  }
  set textContent(v) {
    this.children = [new Node('#text', {}, this, String(v))];
  }
  get innerHTML() { return this.children.map(serialize).join(''); }
  set innerHTML(v) {
    this.children = [];
    parseFragment(String(v), this);
    // Textarea value follows its text content.
    if (this.tag === 'textarea') this._value = this.textContent;
  }
  get classList() {
    var self = this;
    function classes() { return (self.attrs.class || '').split(/\s+/).filter(Boolean); }
    function write(list) { self.attrs.class = list.join(' '); }
    return {
      add: function (c) { var l = classes(); if (l.indexOf(c) === -1) { l.push(c); write(l); } },
      remove: function (c) { write(classes().filter(function (x) { return x !== c; })); },
      toggle: function (c, force) {
        var l = classes(); var has = l.indexOf(c) >= 0;
        var want = force === undefined ? !has : !!force;
        if (want && !has) l.push(c);
        if (!want && has) l = l.filter(function (x) { return x !== c; });
        write(l); return want;
      },
      contains: function (c) { return classes().indexOf(c) >= 0; },
    };
  }
  getAttribute(n) { return this.attrs[n] === undefined ? null : this.attrs[n]; }
  setAttribute(n, v) { this.attrs[n] = String(v); }
  removeAttribute(n) { delete this.attrs[n]; }
  hasAttribute(n) { return this.attrs[n] !== undefined; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
  removeEventListener(t, fn) {
    if (!this.listeners[t]) return;
    this.listeners[t] = this.listeners[t].filter(function (f) { return f !== fn; });
  }
  dispatch(type, event) {
    var ev = event || { type: type, target: this, stopPropagation: function () {}, preventDefault: function () {} };
    ev.currentTarget = this;
    (this.listeners[type] || []).slice().forEach(function (fn) { fn.call(this, ev); }, this);
    // The sheet assigns many handlers as el.onclick = fn / el.onchange =
    // fn (not addEventListener). Honour those too, as a browser would.
    var prop = type === 'click' ? this.onclick : type === 'change' ? this.onchange : type === 'input' ? this.oninput : null;
    if (typeof prop === 'function') prop.call(this, ev);
    return ev;
  }
  click() { this.dispatch('click'); }
  focus() {}
  contains(other) {
    var n = other;
    while (n) { if (n === this) return true; n = n.parent; }
    return false;
  }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  querySelectorAll(selector) {
    var out = [];
    (function walk(node) {
      node.children.forEach(function (c) {
        if (c.tag !== '#text' && matchesSelector(c, selector)) out.push(c);
        walk(c);
      });
    })(this);
    return out;
  }
  querySelector(selector) {
    var all = this.querySelectorAll(selector);
    return all.length ? all[0] : null;
  }
}

class Document {
  constructor() {
    this._root = new Node('html', {}, null);
    this._body = new Node('body', {}, this._root);
    this._root.children.push(this._body);
    this.body = this._body;
    this.documentElement = this._root;
    this.readyState = 'complete';
    this._listeners = {};
  }
  getElementById(id) {
    var found = null;
    (function walk(node) {
      if (found) return;
      if (node.tag !== '#text' && node.attrs.id === id) { found = node; return; }
      node.children.forEach(walk);
    })(this._root);
    return found;
  }
  querySelectorAll(selector) { return this._root.querySelectorAll(selector); }
  querySelector(selector) { return this._root.querySelector(selector); }
  createElement(tag) { return new Node(tag.toLowerCase(), {}, null); }
  addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); }
}

// ---------------------------------------------------------------------------
// Sheet loading
// ---------------------------------------------------------------------------
async function fetchText(url) {
  var res = await fetch(url, { headers: { 'User-Agent': 'dnd-independent-tests/1.0' } });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' fetching ' + url);
  return await res.text();
}

// Some sandboxes block Node's fetch but allow curl. Try fetch first,
// then curl, so a live run is still possible there.
const { execFileSync } = require('child_process');
function fetchViaCurl(url) {
  var out = execFileSync('curl', ['-sS', '--max-time', '20', '-w', '\n%{http_code}', url],
    { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
  var idx = out.lastIndexOf('\n');
  var code = parseInt(out.slice(idx + 1).trim(), 10);
  if (code !== 200) throw new Error('HTTP ' + code + ' fetching ' + url);
  return out.slice(0, idx);
}
async function getText(url) {
  try {
    return { text: await fetchText(url), via: 'fetch' };
  } catch (e) {
    return { text: fetchViaCurl(url), via: 'curl' };
  }
}

// Collect the sheet's scripts in document order: every
// <script src="..."> plus any inline <script> blocks. This is what a
// browser does — the harness runs exactly the same files, in the same
// order — so a refactor that moves code between files is invisible here.
function scriptTags(html) {
  var out = [];
  var re = /<script(?:\s+src="([^"]+)")?[^>]*>([\s\S]*?)<\/script>/gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    if (m[1]) out.push({ src: m[1], inline: null });
    else if (m[2] && m[2].trim()) out.push({ src: null, inline: m[2] });
  }
  return out;
}

function bodyHtmlOf(html) {
  var bodyMatch = html.match(/<body>([\s\S]*?)<\/body>/i);
  return bodyMatch ? bodyMatch[1].replace(/<script[\s\S]*?<\/script>/g, '') : '';
}

async function loadSheetCode(target) {
  var base = TARGETS[target];
  if (!base) throw new Error('unknown target ' + target + ' (use production|staging)');
  try {
    var got = await getText(base);
    var html = got.text;
    var scripts = [];
    var tags = scriptTags(html);
    for (var i = 0; i < tags.length; i++) {
      if (tags[i].src) scripts.push({ name: tags[i].src, code: (await getText(new URL(tags[i].src, base).toString())).text });
      else scripts.push({ name: 'inline', code: tags[i].inline });
    }
    if (!scripts.length) throw new Error('no <script> tags found in live HTML');
    return { scripts: scripts, bodyHtml: bodyHtmlOf(html), source: 'live (via ' + got.via + ')', base: base };
  } catch (e) {
    // Offline fallback: the local copy of the same source tree. Marked in
    // the report so a run is never silently presented as live.
    var htmlLocal = fs.readFileSync(path.join(LOCAL_DIR, 'index.html'), 'utf8');
    var tagsLocal = scriptTags(htmlLocal);
    if (!tagsLocal.length) throw e;
    var scriptsLocal = tagsLocal.map(function (tag) {
      if (tag.src) return { name: tag.src, code: fs.readFileSync(path.join(LOCAL_DIR, tag.src), 'utf8') };
      return { name: 'inline', code: tag.inline };
    });
    return {
      scripts: scriptsLocal,
      bodyHtml: bodyHtmlOf(htmlLocal),
      source: 'local-fallback (' + e.message + ')',
      base: base,
    };
  }
}

// Create a fresh VM context with the sheet loaded. Returns the driver.
// opts.seed: {key: value} pairs pre-loaded into this sheet's
// localStorage BEFORE the scripts run — for testing a browser that
// opens the page with stale local state from a previous session.
function createSheet(code, opts) {
  var store = new Map();
  if (opts && opts.seed) Object.keys(opts.seed).forEach(function (k) { store.set(k, String(opts.seed[k])); });
  var doc = new Document();
  parseFragment(code.bodyHtml, doc.body);

  // The fetch the sheet sees. Default: the blob_not_configured stub
  // (the sheet falls back to localStorage, as it does on a link with
  // no store). With opts.fakeCloud, /api/map is served from a shared
  // in-memory store instead, so two sheets can prove cross-browser
  // map sync without touching any live API. Everything else still
  // gets the stub — the fake cloud is map-only by design.
  var sheetFetch = (opts && opts.fakeCloud) ? opts.fakeCloud.fetch : function () {
    return Promise.resolve({
      ok: false, status: 404,
      json: function () {
        return Promise.resolve({ error: 'blob_not_configured', blobConfigured: false, diag: { hasStoreId: false, hasOidc: false, hasRwToken: false } });
      },
      text: function () { return Promise.resolve(''); },
    });
  };

  // navigator.sendBeacon: the sheet's beforeunload flush
  // (window.DND_SYNC.flushBeacon) sends one beacon per store with
  // pending ops. Route it through the same fetch the sheet sees, so
  // a beacon counts as a POST against the fake cloud (or 404s
  // against the stub, as in a browser with no store). The body is a
  // Blob (parts array) or a string.
  function sheetSendBeacon(url, body) {
    var b = '';
    if (typeof body === 'string') b = body;
    else if (body && Array.isArray(body.parts)) b = body.parts.map(function (p) { return String(p); }).join('');
    else if (body) b = String(body);
    try { sheetFetch(url, { method: 'POST', body: b }); } catch (e) {}
    return true;
  }

  var sandbox = {
    console: console,
    setTimeout: setTimeout, clearTimeout: clearTimeout,
    setInterval: setInterval, clearInterval: clearInterval,
    // Each sheet gets its OWN Math object (inheriting the real one):
    // the preamble below replaces Math.random with the seeded-dice
    // queue, and assigning it on the shared Math would make every
    // sheet instance draw from whichever context ran the preamble
    // last — a two-browser test would then roll the wrong dice.
    Date: Date, JSON: JSON, Math: Object.create(Math), Object: Object, Array: Array,
    String: String, Number: Number, Boolean: Boolean, RegExp: RegExp,
    Promise: Promise, Error: Error, isNaN: isNaN, parseInt: parseInt,
    parseFloat: parseFloat, encodeURIComponent: encodeURIComponent,
    document: doc,
    localStorage: {
      getItem: function (k) { return store.has(k) ? store.get(k) : null; },
      setItem: function (k, v) { store.set(k, String(v)); },
      removeItem: function (k) { store.delete(k); },
    },
    fetch: sheetFetch,
    navigator: { sendBeacon: sheetSendBeacon },
    Blob: function (parts) { this.parts = parts; },
    URL: { createObjectURL: function () { return 'blob:stub'; }, revokeObjectURL: function () {} },
    FileReader: function () { this.readAsText = function () {}; },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  var ctx = vm.createContext(sandbox);

  // Deterministic dice: Math.random draws from a per-case queue.
  vm.runInContext(
    'var __diceQueue = [];\n' +
    'Math.random = function () { return __diceQueue.length ? __diceQueue.shift() : 0.5; };\n' +
    'globalThis.__seedDice = function (faces) { __diceQueue = faces.map(function (f) { return (f.face - 0.5) / f.sides; }); };\n' +
    'window.scrollTo = function () {};\n' +
    'window.innerWidth = 1280;\n',
    ctx
  );

  vm.runInContext(code.scripts.map(function (s) { return s.code; }).join('\n') +
    '\n;globalThis.__test = { addCharacter: addCharacter, newCharacter: newCharacter, ensureShape: ensureShape, ' +
    'get state() { return state; }, activeChar: function () { return activeChar(); }, ' +
    'save: save, renderRoster: renderRoster, renderSheet: renderSheet, renderDM: renderDM, openDM: openDM, setSheetTab: setSheetTab, ' +
    'loadExampleCharacter: loadExampleCharacter, profBonus: profBonus, mod: mod, skillBonus: skillBonus, ' +
    'totalWeight: totalWeight, carryCap: carryCap };',
    ctx, { filename: 'sheet.js' });

  var T = sandbox.__test;
  var R = sandbox.DND_REF;

  function seedDice(faces) {
    vm.runInContext('__seedDice(' + JSON.stringify(faces || []) + ')', ctx);
  }
  function runInCtx(src) { return vm.runInContext(src, ctx); }

  // Build a fixture character through the sheet's own factory, then
  // render it. `spec` uses the sheet's own character shape.
  function loadFixture(spec) {
    var c = T.newCharacter(spec.name || 'Test Hero');
    if (spec.level) c.level = spec.level;
    if (spec.race) c.race = spec.race;
    if (spec.className) c.className = spec.className;
    if (spec.abilities) Object.keys(spec.abilities).forEach(function (k) { c.abilities[k] = spec.abilities[k]; });
    if (spec.saveProf) Object.keys(spec.saveProf).forEach(function (k) { c.saveProf[k] = spec.saveProf[k]; });
    if (spec.skills) Object.keys(spec.skills).forEach(function (k) { c.skills[k] = spec.skills[k]; });
    if (spec.hp) Object.assign(c.hp, spec.hp);
    if (spec.ac !== undefined) c.ac = spec.ac;
    if (spec.speed !== undefined) c.speed = spec.speed;
    if (spec.initMisc !== undefined) c.initMisc = spec.initMisc;
    if (spec.hitDice) Object.assign(c.hitDice, spec.hitDice);
    if (spec.deathSaves) Object.assign(c.deathSaves, spec.deathSaves);
    if (spec.conditions) c.conditions = spec.conditions.slice();
    if (spec.inspiration !== undefined) c.inspiration = spec.inspiration;
    if (spec.attacks) c.attacks = spec.attacks.map(function (a) { var x = Object.assign({}, a); if (x.autoBonus === undefined) x.autoBonus = false; if (!x.id) x.id = 'atk-' + x.name.replace(/\W+/g, '-').toLowerCase(); return x; });
    if (spec.spells) c.spells = spec.spells.map(function (s, i) { var x = Object.assign({}, s); if (!x.id) x.id = 'sp-' + i; return x; });
    if (spec.spellSlots) Object.keys(spec.spellSlots).forEach(function (lvl) { c.spellSlots[lvl] = Object.assign({}, spec.spellSlots[lvl]); });
    if (spec.spellcastingAbility) c.spellcastingAbility = spec.spellcastingAbility;
    if (spec.inventory) c.inventory = spec.inventory.map(function (it, i) { var x = Object.assign({}, it); if (!x.id) x.id = 'inv-' + i; return x; });
    if (spec.coins) Object.assign(c.coins, spec.coins);
    if (spec.features !== undefined) c.features = spec.features;
    if (spec.proficiencies !== undefined) c.proficiencies = spec.proficiencies;
    if (spec.notes !== undefined) c.notes = spec.notes;
    c = T.ensureShape(c);
    // ensureShape merges into a fresh template, and the template's
    // appliedRaceASI is {} — so a fixture's {con: 2} would be silently
    // dropped by the merge (it only copies keys the template has).
    // Re-apply both maps AFTER ensureShape.
    if (spec.autoFeatures) Object.assign(c.autoFeatures, spec.autoFeatures);
    if (spec.appliedRaceASI) Object.assign(c.appliedRaceASI, spec.appliedRaceASI);
    // Same re-apply-after-ensureShape rule: limited-use features and the
    // story fields live on the character and must survive the merge.
    if (spec.limitedFeatures) c.limitedFeatures = spec.limitedFeatures.map(function (f) { return Object.assign({}, f); });
    if (spec.story) Object.assign(c.story, spec.story);
    // A pre-seeded personal dice log (entries from a previous session,
    // with no uid — the way the example character Corvum ships): the
    // "Last roll" pill must ignore these until someone rolls here.
    if (spec.diceLog) c.diceLog = spec.diceLog.map(function (e) { return Object.assign({}, e); });
    T.state.characters.push(c);
    T.state.activeId = c.id;
    T.save();
    T.renderSheet();
    return c;
  }

  function setRollMode(mode) {
    var btns = doc.querySelectorAll('.rollmode button');
    var btn = btns.find(function (b) { return b.getAttribute('data-mode') === mode; });
    if (!btn) throw new Error('roll mode button not found: ' + mode);
    btn.click();
  }
  function clickData(attr, value, root) {
    var scope = root || doc;
    var els = scope.querySelectorAll('[' + attr + ']');
    var el = els.find(function (e) { return e.getAttribute(attr) === String(value); });
    if (!el) throw new Error('button not found: [' + attr + '="' + value + '"]');
    el.click();
    return el;
  }
  function clickFirst(attr, root) {
    var scope = root || doc;
    var els = scope.querySelectorAll('[' + attr + ']');
    if (!els.length) throw new Error('no element found: [' + attr + ']');
    els[0].click();
    return els[0];
  }
  function clickById(id) {
    var el = doc.getElementById(id);
    if (!el) throw new Error('element not found: #' + id);
    el.click();
    return el;
  }
  function setInputValue(id, value) {
    var el = doc.getElementById(id);
    if (!el) throw new Error('input not found: #' + id);
    el.value = String(value);
    return el;
  }
  function switchTab(tab) {
    clickData('data-tabbtn', tab);
  }
  function getChar() { return T.activeChar(); }
  function getToast() {
    var t = doc.getElementById('toast');
    return t ? t.textContent.replace(/\s+/g, ' ').trim() : '';
  }
  function getLastLog() {
    var c = getChar();
    return c && c.diceLog && c.diceLog.length ? c.diceLog[0] : null;
  }
  function sheetText() {
    var el = doc.getElementById('viewSheet');
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
  }
  function rosterText() {
    var el = doc.getElementById('viewRoster');
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
  }
  function dmText() {
    var el = doc.getElementById('viewDM');
    return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
  }

  return {
    ctx: ctx, doc: doc, T: T, R: R,
    seedDice: seedDice, runInCtx: runInCtx,
    loadFixture: loadFixture, setRollMode: setRollMode,
    clickData: clickData, clickFirst: clickFirst, clickById: clickById,
    setInputValue: setInputValue, switchTab: switchTab,
    getChar: getChar, getToast: getToast, getLastLog: getLastLog,
    sheetText: sheetText, rosterText: rosterText, dmText: dmText,
  };
}

// ---- Fake cloud: a full in-memory stand-in for the ops APIs --------
// Models /api/party, /api/combat, /api/map, /api/rolls and
// /api/versions exactly as SYNC_PROTOCOL.md specifies, so two sheets
// can prove cross-browser sync without touching any live API:
// serverRev (server-assigned, +1 per accepted write), writeId (fresh
// per accepted write — the concurrent-write tiebreaker), 409 on a
// baseRev mismatch (with the current document), 409 stale_client for
// a whole-document POST, tombstones for deletes, first-claim-wins
// for tokens, uid dedupe for roll appends.
// ETags (SYNC_PROTOCOL.md §5): every stored document carries an ETag,
// fresh per accepted write, tracked alongside the store (never inside
// the document JSON — the client never sees it). A POST captures its
// read (document + ETag) when it ARRIVES, then commits through a
// conditional put after any delay: ifMatch the captured ETag, or a
// create-only put when the store was empty at arrival. A stale ETag
// (another writer landed in between) or an already-created key is a
// 409 conflict with the current document — the same decision the
// real server's Blob ifMatch / allowOverwrite:false put makes.
// A doc seeded directly into the store (cloudSeed) gets its ETag
// lazily on first access, so a seeded doc is never mistaken for a
// first write. Deep copies both ways, so the two sheets in a
// two-browser case can only meet through this store, never through a
// shared object reference. Nothing here replicates the server's
// sanitising — that is the api/*.js routes' job, tested at the API
// level.
// The store is inspectable (fc.store.map etc.) so a case can assert
// what the "server" holds independently of what either browser thinks.
// fc.calls counts GETs per document (versions reads included, under
// `versions`) so a case can assert the version-check rule: an
// unchanged rev means NO document fetch.
function emptyMapPayload() {
  return {
    version: 1, rev: 0, serverRev: 0, writeId: null, updatedAt: null, name: '',
    map: { image: null, grid: { sizePx: 40, offsetX: 0, offsetY: 0, feetPerSquare: 5, visible: true } },
    tokens: [], deletedTokens: [], ruler: null,
    dm: { visitorId: null, claimedAt: null },
    fog: { enabled: false, revealed: [] },
    combat: { linked: false, encounterId: null, turnTokenId: null, showHpBars: false },
    templates: [], pings: [],
    blobConfigured: true,
  };
}
function emptyPartyPayload() {
  return {
    serverRev: 0, writeId: null, rev: 0, updatedAt: null,
    characters: [], deletedCharacters: [], ruleset: '5e2014',
    blobConfigured: true,
  };
}
function emptyCombatPayload() {
  return {
    serverRev: 0, writeId: null, rev: 0, updatedAt: null,
    active: false, started: false, round: 1, current: 0,
    entries: [], fightMode: false, deletedEntries: [],
    blobConfigured: true,
  };
}
function emptyRollsPayload() {
  return {
    serverRev: 0, writeId: null, updatedAt: null,
    hidden: false, entries: [],
    blobConfigured: true,
  };
}
function fakeWriteCounter() {
  fakeWriteCounter.n = (fakeWriteCounter.n || 0) + 1;
  return 'w-fake-' + fakeWriteCounter.n;
}
/* Server-generated uids for the 0 HP drop entries adjustHp appends
   (SYNC_PROTOCOL §2): the client cannot know the outcome from stale
   HP, so the op produces the log entry — same shape as logRoll in
   js/dice.js, newest-first, capped at 60. */
function fakeLogCounter() {
  fakeLogCounter.n = (fakeLogCounter.n || 0) + 1;
  return 'l-fake-' + fakeLogCounter.n;
}
/* The updateCharacter field whitelist, mirroring api/party.js: the
   top-level fields the sheet mutates independently. hp is a set (a
   whole-object replacement, e.g. a max change or a long rest); hp
   changes from damage/healing go through adjustHp instead. diceLog
   is never in the whitelist: new entries go through appendRoll, a
   full clear through clearDiceLog. */
var PARTY_UPDATE_FIELDS = ['name', 'level', 'race', 'className', 'background', 'alignment', 'player', 'xp', 'speed', 'ac', 'abilities', 'saveProf', 'skills', 'initMisc', 'hitDice', 'deathSaves', 'conditions', 'inspiration', 'attacks', 'spells', 'spellSlots', 'spellcastingAbility', 'inventory', 'coins', 'features', 'proficiencies', 'notes', 'story', 'limitedFeatures', 'autoFeatures', 'appliedRaceASI', 'autoAC', 'hp'];
/* Relative HP change, mirroring dmPartyHp (js/combat.js) and
   api/party.js: temp HP absorbs first, current floors at 0, healing
   caps at max and clears death saves when current goes above 0. */
function fakeAdjustHp(ch, delta) {
  if (!ch.hp || typeof ch.hp !== 'object') ch.hp = { current: 0, max: 1, temp: 0 };
  var before = Math.max(0, +ch.hp.current || 0);
  var max = Math.max(1, +ch.hp.max || 1);
  var temp = Math.max(0, +ch.hp.temp || 0);
  if (delta > 0) {
    ch.hp.current = Math.min(max, before + delta);
    if (ch.hp.current > 0) ch.deathSaves = { succ: 0, fail: 0 };
  } else {
    var amt = -delta;
    var absorbed = Math.min(temp, amt);
    ch.hp.temp = temp - absorbed;
    ch.hp.current = Math.max(0, before - (amt - absorbed));
    if (before > 0 && ch.hp.current === 0) {
      if (!Array.isArray(ch.diceLog)) ch.diceLog = [];
      /* The dealing browser logged the drop locally and its appendRoll
         lands before this op in the same batch — a newest entry that
         already is the drop means the entry exists; do not add a
         second one. (Same rule as api/party.js.) */
      var newest = ch.diceLog[0];
      if (!newest || newest.label !== ch.name + ' drops to 0 HP' || +newest.total !== 0) {
        ch.diceLog.unshift({ uid: fakeLogCounter(), t: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), label: ch.name + ' drops to 0 HP', total: 0, detail: 'Unconscious — death saves begin', kind: '' });
        if (ch.diceLog.length > 60) ch.diceLog.length = 60;
      }
    }
  }
  ch.hp.max = max;
}
function createFakeCloud() {
  var store = { party: null, combat: null, map: null, rolls: null };
  /* ETags, one per store (null = no document stored yet). Assigned
     lazily: a doc seeded directly into the store gets its ETag on
     first access, so seeding never looks like a first write. */
  var etags = { party: null, combat: null, map: null, rolls: null };
  var etagCounter = 0;
  function nextEtag() { etagCounter++; return 'etag-' + etagCounter; }
  function etagOf(name) {
    if (!store[name]) return null;
    if (!etags[name]) etags[name] = nextEtag();
    return etags[name];
  }
  var calls = { versions: 0, party: 0, combat: 0, map: 0, rolls: 0 };
  var posts = { party: 0, combat: 0, map: 0, rolls: 0 };
  /* Test-only fault injection (sync-protocol cases). One-shot delays
     and a failing store, consumed by the next matching request:
     - delayNextPost(name, ms): the POST is validated and applied
       when it LANDS, not when it starts, so a write that lands first
       wins the baseRev race (R2b) — the delayed writer must 409 and
       rebase, never silently overwrite.
     - delayNextGet(name, ms): the document is READ when the delay
       expires, not when the GET started, so a write that lands while
       the GET is in flight is visible in the response (R4 init-race).
     - setFailPost(name, on): POSTs to that store answer 500 with
       nothing applied, until cleared — the client's retry loop must
       pick the op up once the store recovers (R6).
     - loseNextPostResponse(name): the next POST is applied exactly
       as normal, then its response is LOST (the promise rejects) —
       the client's retry must re-POST the same write id and the
       server must ring-hit it (review 6134129556 fix 1).
     - delayNextResponse(name, ms): the next POST is applied exactly
       as normal, then its response is RESOLVED after ms — the
       write lands at once but the browser does not learn it for
       ms, so a poll in the meantime can adopt a newer doc first
       (review 6138270326 fix 2). Unlike delayNextPost, the
       application is not deferred: the baseRev race is already
       decided when the POST lands.
     - forceConflictNextPost(name): the next POST is applied exactly
       as normal, then answered 409 with the live doc — the client's
       409 handler must see its own write id in the doc's ring and
       treat it as a flushed adopt instead of merging and re-sending. */
  var postDelays = {};
  var getDelays = {};
  var failPosts = {};
  var loseNextResponses = {};
  var delayNextResponses = {};
  var forceNextConflicts = {};
  function delayNextPost(name, ms) { postDelays[name] = ms; }
  function delayNextGet(name, ms) { getDelays[name] = ms; }
  function setFailPost(name, on) { if (on) failPosts[name] = true; else delete failPosts[name]; }
  function loseNextPostResponse(name) { loseNextResponses[name] = true; }
  function delayNextResponse(name, ms) { delayNextResponses[name] = ms; }
  function forceConflictNextPost(name) { forceNextConflicts[name] = true; }
  function emptyFor(name) {
    if (name === 'party') return emptyPartyPayload();
    if (name === 'combat') return emptyCombatPayload();
    if (name === 'rolls') return emptyRollsPayload();
    return emptyMapPayload();
  }
  /* A doc seeded directly into the store (cloudSeed) may carry the old
     `rev` field and no serverRev: normalise it in place on first
     access, the way the real server's first accepted write would. */
  function normStored(name) {
    var doc = store[name];
    if (!doc || typeof doc !== 'object') return null;
    if (doc.serverRev === undefined || doc.serverRev === null) {
      doc.serverRev = Math.max(0, +doc.rev || 0);
    }
    if (doc.writeId === undefined) doc.writeId = null;
    if (!Array.isArray(doc.writeIds)) doc.writeIds = [];
    doc.rev = doc.serverRev;
    return doc;
  }
  function getDoc(name) {
    var doc = normStored(name);
    if (!doc) return JSON.parse(JSON.stringify(emptyFor(name)));
    return JSON.parse(JSON.stringify(doc));
  }
  function versionsObj() {
    var out = {};
    ['party', 'combat', 'map', 'rolls'].forEach(function (name) {
      var doc = normStored(name);
      out[name] = doc
        ? { rev: doc.serverRev, writeId: doc.writeId || null }
        : { rev: 0, writeId: null };
    });
    return out;
  }
  function clampCoord(v) {
    var n = Math.round(+v || 0);
    return Math.max(0, Math.min(200, n));
  }
  /* Apply one op to a stored doc. Returns 'applied' or
     'rejected:<reason>'; throws {status, code} for a malformed op. */
  function applyOp(name, doc, op) {
    if (!op || typeof op !== 'object' || !op.op) {
      var e0 = new Error('malformed op'); e0.status = 400; e0.code = 'bad_op'; throw e0;
    }
    if (name === 'party') {
      if (op.op === 'adjustHp') {
        var ach = null;
        doc.characters.forEach(function (x) { if (x && x.id === op.id) ach = x; });
        if (!ach) return 'rejected:not-found';
        if (typeof op.delta !== 'number' || !isFinite(op.delta) || Math.floor(op.delta) !== op.delta || op.delta === 0) {
          var eA = new Error('adjustHp needs a non-zero integer delta'); eA.status = 400; eA.code = 'bad_op'; throw eA;
        }
        fakeAdjustHp(ach, op.delta);
        return 'applied';
      }
      if (op.op === 'appendRoll') {
        var rch = null;
        doc.characters.forEach(function (x) { if (x && x.id === op.id) rch = x; });
        if (!rch) return 'rejected:not-found';
        var rent = op.entry;
        if (!rent || typeof rent !== 'object' || !rent.uid || typeof rent.uid !== 'string' || !isFinite(+rent.total)) {
          var eR = new Error('appendRoll needs a valid entry with a uid'); eR.status = 400; eR.code = 'bad_op'; throw eR;
        }
        if (!Array.isArray(rch.diceLog)) rch.diceLog = [];
        var rseen = false;
        rch.diceLog.forEach(function (x) { if (x && x.uid === rent.uid) rseen = true; });
        if (rseen) return 'rejected:duplicate';
        rch.diceLog.unshift({
          uid: String(rent.uid).slice(0, 80),
          t: typeof rent.t === 'string' ? rent.t : '',
          label: String(rent.label || '').slice(0, 200),
          total: +rent.total,
          detail: String(rent.detail || '').slice(0, 500),
          kind: (rent.kind === 'crit' || rent.kind === 'fumble') ? rent.kind : ''
        });
        if (rch.diceLog.length > 60) rch.diceLog.length = 60;
        return 'applied';
      }
      if (op.op === 'updateCharacter') {
        var uch = null;
        doc.characters.forEach(function (x) { if (x && x.id === op.id) uch = x; });
        if (!uch) return 'rejected:not-found';
        if (!op.fields || typeof op.fields !== 'object' || !Object.keys(op.fields).length) {
          var eU = new Error('updateCharacter needs non-empty fields'); eU.status = 400; eU.code = 'bad_op'; throw eU;
        }
        var badField = null;
        Object.keys(op.fields).forEach(function (f) { if (PARTY_UPDATE_FIELDS.indexOf(f) === -1) badField = f; });
        if (badField) {
          var eU2 = new Error('updateCharacter field not whitelisted: ' + badField); eU2.status = 400; eU2.code = 'bad_op'; throw eU2;
        }
        Object.keys(op.fields).forEach(function (f) {
          if (f === 'hp' && op.fields.hp && typeof op.fields.hp === 'object') {
            var nhp = {
              current: Math.max(0, +op.fields.hp.current || 0),
              max: Math.max(1, +op.fields.hp.max || 1),
              temp: Math.max(0, +op.fields.hp.temp || 0)
            };
            nhp.current = Math.min(nhp.max, nhp.current);
            uch.hp = nhp;
          } else if (f === 'deathSaves' && op.fields.deathSaves && typeof op.fields.deathSaves === 'object') {
            uch.deathSaves = {
              succ: Math.max(0, Math.min(3, Math.floor(+op.fields.deathSaves.succ || 0))),
              fail: Math.max(0, Math.min(3, Math.floor(+op.fields.deathSaves.fail || 0)))
            };
          } else {
            uch[f] = JSON.parse(JSON.stringify(op.fields[f]));
          }
        });
        return 'applied';
      }
      if (op.op === 'clearDiceLog') {
        var cch = null;
        doc.characters.forEach(function (x) { if (x && x.id === op.id) cch = x; });
        if (!cch) return 'rejected:not-found';
        if (!Array.isArray(cch.diceLog)) cch.diceLog = [];
        if (!op.uids && !op.legacy) {
          /* Old client (no seen-set on the op): the previous
             whole-log clear. Mirrors api/party.js. */
          cch.diceLog = [];
          return 'applied';
        }
        /* Scoped clear, mirroring api/party.js: only entries this
           client had seen — uids in op.uids, legacy entries matching
           one in op.legacy by label/total/time/detail/kind. */
        var fUids = {};
        (Array.isArray(op.uids) ? op.uids : []).forEach(function (u) { if (typeof u === 'string') fUids[u] = true; });
        var fLegacy = {};
        (Array.isArray(op.legacy) ? op.legacy : []).forEach(function (e) {
          if (e && typeof e === 'object') fLegacy[[e.label || '', e.total || 0, e.t || '', e.detail || '', e.kind || ''].join('|')] = true;
        });
        cch.diceLog = cch.diceLog.filter(function (e) {
          if (!e) return false;
          if (e.uid) return !fUids[e.uid];
          return !fLegacy[[e.label || '', e.total || 0, e.t || '', e.detail || '', e.kind || ''].join('|')];
        });
        return 'applied';
      }
      if (op.op === 'upsertCharacter') {
        var c = op.character;
        if (!c || typeof c !== 'object' || !c.id) { var e1 = new Error('bad upsert'); e1.status = 400; e1.code = 'bad_op'; throw e1; }
        if ((doc.deletedCharacters || []).indexOf(c.id) !== -1) return 'rejected:tombstoned';
        var fi = -1;
        doc.characters.forEach(function (x, i) { if (x && x.id === c.id) fi = i; });
        if (fi === -1) doc.characters.push(JSON.parse(JSON.stringify(c)));
        else doc.characters[fi] = JSON.parse(JSON.stringify(c));
        return 'applied';
      }
      if (op.op === 'deleteCharacter') {
        var id = String(op.id || '');
        if (!id) { var e2 = new Error('bad delete'); e2.status = 400; e2.code = 'bad_op'; throw e2; }
        doc.characters = doc.characters.filter(function (x) { return x && x.id !== id; });
        if ((doc.deletedCharacters || []).indexOf(id) === -1) doc.deletedCharacters.push(id);
        return 'applied';
      }
      if (op.op === 'setRuleset') { doc.ruleset = op.ruleset; return 'applied'; }
    }
    if (name === 'combat') {
      if (op.op === 'setScalar') {
        if (op.key === 'active' || op.key === 'started' || op.key === 'fightMode') doc[op.key] = !!op.value;
        else if (op.key === 'round') doc.round = Math.max(1, Math.floor(+op.value || 1));
        else if (op.key === 'current') doc.current = Math.max(0, Math.floor(+op.value || 0));
        else { var e3 = new Error('unknown scalar'); e3.status = 400; e3.code = 'bad_op'; throw e3; }
        return 'applied';
      }
      if (op.op === 'addEntry') {
        var en = op.entry;
        if (!en || typeof en !== 'object' || !en.id) { var e4 = new Error('bad entry'); e4.status = 400; e4.code = 'bad_op'; throw e4; }
        if ((doc.deletedEntries || []).indexOf(en.id) !== -1) return 'rejected:tombstoned';
        var ei = -1;
        doc.entries.forEach(function (x, i) { if (x.id === en.id) ei = i; });
        if (ei === -1) doc.entries.push(JSON.parse(JSON.stringify(en)));
        else doc.entries[ei] = JSON.parse(JSON.stringify(en));
        return 'applied';
      }
      if (op.op === 'updateEntry') {
        var ui = -1;
        doc.entries.forEach(function (x, i) { if (x.id === op.id) ui = i; });
        if (ui === -1) return 'rejected:not-found';
        Object.keys(op.fields || {}).forEach(function (k) { doc.entries[ui][k] = JSON.parse(JSON.stringify(op.fields[k])); });
        return 'applied';
      }
      if (op.op === 'removeEntry') {
        var rid = String(op.id || '');
        doc.entries = doc.entries.filter(function (x) { return x.id !== rid; });
        if ((doc.deletedEntries || []).indexOf(rid) === -1) doc.deletedEntries.push(rid);
        return 'applied';
      }
    }
    if (name === 'map') {
      var toks = doc.tokens || [];
      function tokById(tid) { var f = null; toks.forEach(function (t) { if (t.id === tid) f = t; }); return f; }
      if (op.op === 'moveToken') {
        var mt = tokById(op.tokenId);
        if (!mt) return 'rejected:not-found';
        mt.x = clampCoord(op.x); mt.y = clampCoord(op.y);
        if (op.movedBy) mt.movedBy = JSON.parse(JSON.stringify(op.movedBy));
        return 'applied';
      }
      if (op.op === 'claimToken') {
        var ct = tokById(op.tokenId);
        if (!ct) return 'rejected:not-found';
        if (ct.ownerVisitorId && ct.ownerVisitorId !== op.ownerVisitorId && !op.force) return 'rejected:claimed';
        ct.ownerVisitorId = op.ownerVisitorId;
        return 'applied';
      }
      if (op.op === 'releaseClaim') {
        var rt = tokById(op.tokenId);
        if (!rt) return 'rejected:not-found';
        if (rt.ownerVisitorId && rt.ownerVisitorId !== op.ownerVisitorId) return 'rejected:not-owner';
        rt.ownerVisitorId = null;
        return 'applied';
      }
      if (op.op === 'setGrid') { doc.map.grid = JSON.parse(JSON.stringify(op.grid)); return 'applied'; }
      if (op.op === 'setImage') { doc.map.image = op.image ? JSON.parse(JSON.stringify(op.image)) : null; return 'applied'; }
      if (op.op === 'setName') { doc.name = String(op.name || ''); return 'applied'; }
      if (op.op === 'setDm') { doc.dm = JSON.parse(JSON.stringify(op.dm)); return 'applied'; }
      if (op.op === 'addToken') {
        var nt = op.token;
        if (!nt || typeof nt !== 'object' || !nt.id) { var e5 = new Error('bad token'); e5.status = 400; e5.code = 'bad_op'; throw e5; }
        if (nt.charId && (doc.deletedTokens || []).indexOf(nt.charId) !== -1) return 'rejected:tombstoned';
        var ni = -1;
        toks.forEach(function (x, i) { if (x.id === nt.id) ni = i; });
        if (ni === -1) toks.push(JSON.parse(JSON.stringify(nt)));
        else toks[ni] = JSON.parse(JSON.stringify(nt));
        doc.tokens = toks;
        return 'applied';
      }
      if (op.op === 'deleteToken') {
        var dt = tokById(op.tokenId);
        if (!dt) return 'rejected:not-found';
        doc.tokens = toks.filter(function (x) { return x.id !== op.tokenId; });
        if (dt.kind === 'character' && dt.charId && (doc.deletedTokens || []).indexOf(dt.charId) === -1) doc.deletedTokens.push(dt.charId);
        return 'applied';
      }
      if (op.op === 'clearDeletedTokens') { doc.deletedTokens = []; return 'applied'; }
      if (op.op === 'updateToken') {
        var ut = tokById(op.tokenId);
        if (!ut) return 'rejected:not-found';
        Object.keys(op.fields || {}).forEach(function (k) {
          if (k === 'x' || k === 'y' || k === 'ownerVisitorId') return;
          ut[k] = JSON.parse(JSON.stringify(op.fields[k]));
        });
        return 'applied';
      }
    }
    if (name === 'rolls') {
      if (op.op === 'append') {
        var re = op.entry;
        if (!re || typeof re !== 'object' || !re.uid) { var e6 = new Error('bad roll entry'); e6.status = 400; e6.code = 'bad_op'; throw e6; }
        var seen = false;
        doc.entries.forEach(function (x) { if (x.uid === re.uid) seen = true; });
        if (seen) return 'rejected:duplicate';
        var maxSeq = 0;
        doc.entries.forEach(function (x) { if (+x.seq > maxSeq) maxSeq = +x.seq; });
        var copy = JSON.parse(JSON.stringify(re));
        copy.seq = maxSeq + 1;
        doc.entries.push(copy);
        if (doc.entries.length > 50) doc.entries = doc.entries.slice(doc.entries.length - 50);
        return 'applied';
      }
      if (op.op === 'setHidden') { doc.hidden = !!op.hidden; return 'applied'; }
    }
    var e7 = new Error('unknown op: ' + String(op.op)); e7.status = 400; e7.code = 'bad_op'; throw e7;
  }
  function jsonResp(status, payload) {
    var text = JSON.stringify(payload);
    return Promise.resolve({
      ok: status >= 200 && status < 300, status: status,
      json: function () { return Promise.resolve(JSON.parse(text)); },
      text: function () { return Promise.resolve(text); },
    });
  }
  function fakeFetch(url, opts) {
    var path = String(url || '').split('?')[0];
    var method = (opts && opts.method) || 'GET';
    if (path === '/api/versions' && method === 'GET') {
      calls.versions++;
      return jsonResp(200, Object.assign(versionsObj(), { blobConfigured: true }));
    }
    var m = path.match(/^\/api\/(party|combat|map|rolls)$/);
    if (m) {
      var name = m[1];
      if (method === 'GET') {
        calls[name]++;
        var gd = getDelays[name];
        if (gd) {
          delete getDelays[name];
          return new Promise(function (resolve) {
            setTimeout(function () { resolve(jsonResp(200, getDoc(name))); }, gd);
          });
        }
        return jsonResp(200, getDoc(name));
      }
      if (method === 'POST') {
        posts[name]++;
        if (failPosts[name]) return jsonResp(500, { error: 'fake_server_error' });
        var bodyText = (opts && opts.body) || '{}';
        var pd = postDelays[name];
        if (pd) delete postDelays[name];
        /* The read happens when the POST ARRIVES, like the real
           server reading at request time: the document and its ETag
           are captured now, and the conditional commit below runs
           when the POST is processed (immediately, or when a
           one-shot delay expires). A writer whose delay spans
           another writer's landing put therefore commits against a
           stale ETag and 409s — it does not silently overwrite. */
        var readDoc = getDoc(name);
        var readEtag = etagOf(name);
        function conflictResp() {
          var live = getDoc(name);
          live.ok = false; live.error = 'conflict';
          return jsonResp(409, live);
        }
        var parsed;
        function processPost() {
          try { parsed = JSON.parse(bodyText); } catch (e) {
            return jsonResp(400, { error: 'invalid_json' });
          }
          if (!Array.isArray(parsed.ops)) {
            /* Whole-document POST from an old client: fail closed. */
            var stale = getDoc(name);
            stale.ok = false; stale.error = 'stale_client';
            return jsonResp(409, stale);
          }
          /* Write-id validation, mirroring lib/ops-store.js
             parseOpsBody: a present-but-invalid id is a 400. */
          if (parsed.writeId !== undefined && parsed.writeId !== null &&
              (typeof parsed.writeId !== 'string' || parsed.writeId.length < 1 ||
               parsed.writeId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(parsed.writeId))) {
            return jsonResp(400, { error: 'bad_write_id' });
          }
          /* Duplicate flush? The POST's write id is already in the
             stored doc's ring: this batch landed on an earlier
             attempt and its response was lost. Answer 200 with the
             current doc and apply nothing twice — checked before
             baseRev, because the retry's baseRev is stale by design. */
          if (parsed.writeId && Array.isArray(readDoc.writeIds) &&
              readDoc.writeIds.indexOf(parsed.writeId) !== -1) {
            var dup = getDoc(name);
            dup.ok = true; dup.applied = []; dup.rejected = []; dup.duplicate = true;
            return jsonResp(200, dup);
          }
          if (parsed.baseRev !== readDoc.serverRev) {
            return conflictResp();
          }
          var applied = [], rejected = [];
          for (var i = 0; i < parsed.ops.length; i++) {
            var r;
            try { r = applyOp(name, readDoc, parsed.ops[i]); } catch (e) {
              if (e && e.status) return jsonResp(e.status, { error: e.code || 'bad_op', detail: String(e.message || '') });
              throw e;
            }
            if (r === 'applied') applied.push(parsed.ops[i].op);
            else {
              var rej = { op: parsed.ops[i].op, reason: String(r).replace('rejected:', '') };
              var rid = parsed.ops[i].id || parsed.ops[i].tokenId ||
                (parsed.ops[i].character && parsed.ops[i].character.id) ||
                (parsed.ops[i].entry && (parsed.ops[i].entry.id || parsed.ops[i].entry.uid)) ||
                (parsed.ops[i].token && parsed.ops[i].token.id);
              if (rid) rej.id = rid;
              rejected.push(rej);
            }
          }
          if (applied.length) {
            /* Conditional commit (the ifMatch / allowOverwrite:false
               put): the captured ETag must still be current, or —
               for a first write — the key must still be absent.
               Anything else is a lost race: 409 with the live doc,
               and the applied ops are discarded with the copy. */
            if (readEtag === null) {
              if (etagOf(name) !== null) return conflictResp();
            } else if (etagOf(name) !== readEtag) {
              return conflictResp();
            }
            readDoc.serverRev = readDoc.serverRev + 1;
            /* The flush's own write id is stamped (validated above)
               or a fake one is minted; the ring keeps the last 10. */
            var stampedId = (parsed.writeId && typeof parsed.writeId === 'string') ? parsed.writeId : fakeWriteCounter();
            readDoc.writeId = stampedId;
            readDoc.writeIds = [stampedId].concat(Array.isArray(readDoc.writeIds) ? readDoc.writeIds : []).slice(0, 10);
            readDoc.rev = readDoc.serverRev;
            readDoc.updatedAt = new Date().toISOString();
            store[name] = readDoc;
            etags[name] = nextEtag();
          }
          var out = getDoc(name);
          out.ok = true; out.applied = applied; out.rejected = rejected;
          return jsonResp(200, out);
        }
        /* Fault injection for the lost-response tests (review
           6134129556 fix 1): the POST is applied exactly as normal,
           then the response is lost (lose) or replaced by a 409
           carrying the live doc (forceConflict). The client must
           recover via the write-id ring, not by re-applying. */
        if (loseNextResponses[name]) {
          delete loseNextResponses[name];
          processPost();
          return Promise.reject(new Error('fake lost response'));
        }
        if (forceNextConflicts[name]) {
          delete forceNextConflicts[name];
          processPost();
          return conflictResp();
        }
        /* Delayed response (review 6138270326 fix 2): the POST is
           applied NOW, but the response resolves after the delay —
           so a poll in the meantime can adopt a newer doc first. */
        if (delayNextResponses[name]) {
          var rd = delayNextResponses[name];
          delete delayNextResponses[name];
          var resp = processPost();
          return new Promise(function (resolve) { setTimeout(function () { resolve(resp); }, rd); });
        }
        if (pd) {
          return new Promise(function (resolve) {
            setTimeout(function () { resolve(processPost()); }, pd);
          });
        }
        return processPost();
      }
    }
    return Promise.resolve({
      ok: false, status: 404,
      json: function () {
        return Promise.resolve({ error: 'blob_not_configured', blobConfigured: false, diag: { hasStoreId: false, hasOidc: false, hasRwToken: false } });
      },
      text: function () { return Promise.resolve(''); },
    });
  }
  return { store: store, fetch: fakeFetch, calls: calls, posts: posts, delayNextPost: delayNextPost, delayNextGet: delayNextGet, setFailPost: setFailPost, loseNextPostResponse: loseNextPostResponse, delayNextResponse: delayNextResponse, forceConflictNextPost: forceConflictNextPost };
}

module.exports = { loadSheetCode: loadSheetCode, createSheet: createSheet, createFakeCloud: createFakeCloud, TARGETS: TARGETS };
