// harness.js — loads the sheet in a sandboxed VM with a minimal DOM.
//
// The sheet is fetched live from the target URL (production by default,
// staging with --target staging) — or read from the local tree with
// --target local (run.js --local), which skips the fetch entirely and
// asserts the code really came from the local tree. An explicit live
// target that cannot be fetched fails hard instead of silently testing
// the local tree: a network blip must never present a local run as a
// live one. The live target URLs come from the environment (see
// TARGETS below), never from a hardcoded URL: this repo is public and
// the sheet has no auth, so an environment URL in the tree is
// effectively publishing access to it. Every <script src="..."> in the
// page, in document order
// (data/srd.js, the js/* modules, js/cloud.js, js/reference.js), plus
// any inline <script> blocks, is run in a Node vm context against a
// small, purpose-built DOM implementation below.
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

/* The fake cloud applies ops with the REAL server code (review
   6149655849 item 2, completed for rolls in review 6153947611
   minor 2): api/party.js, api/combat.js, api/map.js and api/rolls.js
   export their applyOp(doc, op). Requiring the routes only defines
   functions — no Blob call happens at load time. */
const partyApi = require(path.join(LOCAL_DIR, 'api', 'party'));
const combatApi = require(path.join(LOCAL_DIR, 'api', 'combat'));
const mapApi = require(path.join(LOCAL_DIR, 'api', 'map'));
const rollsApi = require(path.join(LOCAL_DIR, 'api', 'rolls'));

// Live targets come from the environment, never from a hardcoded URL:
// this repo is public and the sheet has no auth, so an environment URL
// in the tree is effectively publishing access to it. Set
// DND_STAGING_URL / DND_PROD_URL in the shell before any live-target
// run. A missing variable fails loudly on first access — a live test
// must never silently fall back to a wrong URL or to the local tree.
// Local mode (--target local) never touches TARGETS at all.
function envTarget(name) {
  var url = process.env[name];
  if (!url) throw new Error(name + ' is not set — live test targets come from the environment (DND_STAGING_URL / DND_PROD_URL), never from a hardcoded URL');
  return url;
}
const TARGETS = {
  get production() { return envTarget('DND_PROD_URL'); },
  get staging() { return envTarget('DND_STAGING_URL'); },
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
  // Browsers report tagName upper-cased ('INPUT', 'TEXTAREA'); the
  // sheet's isTyping() lower-cases it. Text nodes have none.
  get tagName() {
    if (this.tag === '#text') return undefined;
    return this.tag.toUpperCase();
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
  // Focus moves document.activeElement, as in a browser (the sheet's
  // isTyping() reads it to defer re-renders while the player types).
  // The focused node is stored on the document root, which focus()
  // reaches by walking up the parent chain; a detached node's focus
  // lands on itself and is harmless. blur() clears it, and a real
  // browser fires change on blur — the harness dispatches change
  // explicitly instead (see the sync typing case).
  focus() {
    var n = this;
    while (n.parent) n = n.parent;
    n._activeElement = this;
  }
  blur() {
    var n = this;
    while (n.parent) n = n.parent;
    if (n._activeElement === this) n._activeElement = null;
  }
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
    this._root._activeElement = null;
  }
  // The focused element (null when nothing is focused). Stored on
  // the root node so Node.focus() can reach it without a back-pointer
  // to the Document.
  get activeElement() { return this._root._activeElement || null; }
  set activeElement(v) { this._root._activeElement = v || null; }
  // Dispatch an event on the document itself (visibilitychange, used
  // by the hidden-pause case to exercise the real wiring instead of
  // calling the poller by hand).
  dispatch(type, event) {
    var ev = event || { type: type, target: this, stopPropagation: function () {}, preventDefault: function () {} };
    ev.currentTarget = this;
    (this._listeners[type] || []).slice().forEach(function (fn) { fn.call(this, ev); }, this);
    return ev;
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

// The local tree, read straight from disk — no fetch at all. This is
// what --target local / run.js --local uses, so CI can assert the suite
// really tested the checked-out code instead of relying on an
// unreachable URL plus a silent fallback.
function loadLocalSheetCode() {
  var htmlLocal = fs.readFileSync(path.join(LOCAL_DIR, 'index.html'), 'utf8');
  var tagsLocal = scriptTags(htmlLocal);
  if (!tagsLocal.length) throw new Error('no <script> tags found in local index.html');
  var scriptsLocal = tagsLocal.filter(function (tag) {
    /* External scripts (the Ably CDN tag, PR 3) are not in the local
       tree: the harness models window.Ably through the opts.preamble
       fake instead, and without it the sheet falls back to polling
       exactly as a browser that failed to load the CDN would. */
    return !(tag.src && /^https?:\/\//.test(tag.src));
  }).map(function (tag) {
    if (tag.src) return { name: tag.src, code: fs.readFileSync(path.join(LOCAL_DIR, tag.src), 'utf8') };
    return { name: 'inline', code: tag.inline };
  });
  return {
    scripts: scriptsLocal,
    bodyHtml: bodyHtmlOf(htmlLocal),
    source: 'local',
    base: null,
  };
}

async function loadSheetCode(target) {
  // Explicit local mode: skip the fetch entirely.
  if (target === 'local') return loadLocalSheetCode();
  var base = TARGETS[target];
  if (!base) throw new Error('unknown target ' + target + ' (use production|staging|local)');
  // An explicit live target that cannot be fetched fails hard (the
  // caller exits 2). There used to be a catch-all fallback to the local
  // tree here; it silently presented a local run as a live one when a
  // live target hit a network blip, so it was removed. Use --target
  // local when the local tree is what you mean to test.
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
}

/* The shipped stylesheet, for cases that pin the read-mode treatment
   (the fake DOM has no layout engine, so a CSS rule can only be
   asserted by its text, not by a computed style). Local: read from
   disk. Live: fetch css/style.css from the deployment under test —
   index.html links it as css/style.css, so the same relative URL
   works on every target. A failure throws, like loadSheetCode. */
async function loadSheetCss(target) {
  if (target === 'local') return fs.readFileSync(path.join(LOCAL_DIR, 'css', 'style.css'), 'utf8');
  var base = TARGETS[target];
  if (!base) throw new Error('unknown target ' + target);
  var got = await getText(new URL('css/style.css', base).toString());
  return got.text;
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

  // Minimal location + window hashchange support (routing, PR #17):
  // the sheet reads location.hash and listens for hashchange. The
  // stub fires the registered hashchange listeners synchronously
  // when the hash actually changes — a real browser fires the event
  // after the assignment — and stays silent when the value is
  // unchanged. opts.initialHash seeds the hash a case opens with,
  // so a cold load at #/map can be tested for real.
  var hashListeners = [];
  /* pageshow listeners (PR 3 review 6351589109 fix 2): the Ably
     transport reconnects on a persisted pageshow (back/forward-cache
     restore). Recorded like hashchange; a scenario fires them with
     window.__firePageshow(persisted). */
  var pageshowListeners = [];
  var currentHash = (opts && typeof opts.initialHash === 'string') ? opts.initialHash : '';
  var locationStub = { href: 'http://localhost/' };
  Object.defineProperty(locationStub, 'hash', {
    get: function () { return currentHash; },
    set: function (v) {
      var nv = String(v == null ? '' : v);
      if (nv === currentHash) return;
      currentHash = nv;
      hashListeners.slice().forEach(function (fn) { try { fn({ type: 'hashchange' }); } catch (e) {} });
    },
    configurable: true, enumerable: true,
  });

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
    location: locationStub,
    // window.addEventListener: only hashchange and pageshow are
    // recorded (routing, PR #17; bfcache restore, PR 3 review
    // 6351589109) — bindMapWindow's pointer listeners register here
    // too and simply never fire in the harness, as before.
    addEventListener: function (t, fn) {
      if (t === 'hashchange' && typeof fn === 'function') hashListeners.push(fn);
      if (t === 'pageshow' && typeof fn === 'function') pageshowListeners.push(fn);
    },
    __firePageshow: function (persisted) {
      pageshowListeners.slice().forEach(function (fn) { try { fn({ type: 'pageshow', persisted: !!persisted }); } catch (e) {} });
    },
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

  /* opts.preamble: extra source evaluated in the context BEFORE the
     sheet scripts (PR 3: the fake Ably client — a scenario installs
     it so the sheet's AblyTransport can connect without a real
     Ably account; without it window.Ably is undefined and the
     sheet stays on the poll transport, as in every other case). */
  if (opts && opts.preamble) vm.runInContext(opts.preamble, ctx);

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
  var calls = { versions: 0, party: 0, combat: 0, map: 0, rolls: 0, realtimeToken: 0 };
  var posts = { party: 0, combat: 0, map: 0, rolls: 0 };
  /* Realtime token route (PR 3): off by default — the sheet then
     stays on the poll transport, exactly like a deployment with no
     Ably key. A scenario enables it with setRealtimeLive(true) and
     the route answers {live:true} with a canned token request, so
     the sheet's AblyTransport can connect against the fake Ably
     client (see the FAKE_ABLY preamble in run.js). */
  var realtimeLiveFlag = false;
  function setRealtimeLive(v) { realtimeLiveFlag = !!v; }
  /* Test-only fault injection (sync-protocol cases). One-shot delays
     and a failing store, consumed by the next matching request:
     - delayNextPost(name, ms): the POST is validated and applied
       when it LANDS, not when it starts, so a write that lands first
       wins the baseRev race (R2b) — the delayed writer must 409 and
       rebase, never silently overwrite.
     - delayNextGet(name, ms): the document is READ when the delay
       expires, not when the GET started, so a write that lands while
       the GET is in flight is visible in the response (R4 init-race).
     - delayNextGetResponse(name, ms): the document is READ at once
       but the response only resolves after ms — a slow first GET
       whose answer lands after a second, newer GET already adopted
       (PR 3 review 6351589109: the stale-adopt regression).
     - delayNextPostResponse(name, ms): the POST is validated and
       applied IMMEDIATELY, but the 200 response only resolves
       after ms — the write landed and the client has not heard
       back yet, so a poll in the gap adopts it (the lost-200 /
       slow-response interleaving: prune + identity drain). The
       response is snapshotted at apply time (jsonResp stringifies
       at creation), so a later write cannot leak into it.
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
       treat it as a flushed adopt instead of merging and re-sending.
     - stallNextGetBody(name): the GET resolves (headers arrive) but
       the body never does — the response's .json() is a promise that
       never settles, so a client that only times out fetch() hangs
       on the body read (the stalled-body polling stall, review
       6145098172). One-shot: consumed by the next GET to that store.
     - applyThenFailPost(name, on): the POST is validated and
       applied (the write LANDS, rev +1), but the response is lost
       — the returned promise rejects, as if the connection dropped
       after the server committed. The client's .catch schedules
       the retry, which must then 409 and adopt (pruning the
       landed intents) instead of re-sending them (the lost-200 /
       409-ordering interleaving). One-shot: consumed by the next
       POST to that store.
     - failNextGets(name, count, status, error): the next `count`
       GETs to that store answer with the given status and error
       instead of the document (default 503 blob_not_configured)
       — a cold backend misreporting, or a genuinely absent store.
       The client's init / poll must treat one such verdict as
       transient and retry, and latch local-only only after
       consecutive confirmations (PR #18). */
  var postDelays = {};
  var postResponseDelays = {};
  var getDelays = {};
  var getResponseDelays = {};
  var stallBodies = {};
  var failPosts = {};
  var failGets = {};
  var loseNextResponses = {};
  var delayNextResponses = {};
  var forceNextConflicts = {};
  var applyThenFailPosts = {};
  function delayNextPost(name, ms) { postDelays[name] = ms; }
  function delayNextPostResponse(name, ms) { postResponseDelays[name] = ms; }
  function delayNextGet(name, ms) { getDelays[name] = ms; }
  function delayNextGetResponse(name, ms) { getResponseDelays[name] = ms; }
  function stallNextGetBody(name) { stallBodies[name] = true; }
  function setFailPost(name, on) { if (on) failPosts[name] = true; else delete failPosts[name]; }
  function failNextGets(name, count, status, error) {
    failGets[name] = { count: count, status: status || 503, error: error || 'blob_not_configured' };
  }
  function loseNextPostResponse(name) { loseNextResponses[name] = true; }
  function delayNextResponse(name, ms) { delayNextResponses[name] = ms; }
  function forceConflictNextPost(name) { forceNextConflicts[name] = true; }
  function applyThenFailPost(name, on) { if (on) applyThenFailPosts[name] = true; else delete applyThenFailPosts[name]; }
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
  /* Apply one op to a stored doc. Returns 'applied' or
     'rejected:<reason>'; throws {status, code} for a malformed op. */
  function applyOp(name, doc, op) {
    if (!op || typeof op !== 'object' || !op.op) {
      var e0 = new Error('malformed op'); e0.status = 400; e0.code = 'bad_op'; throw e0;
    }
    /* The real server op-application functions (review 6149655849
       item 2): the fake cloud is not a second implementation of the
       op semantics — temp absorption, drop entries, uid dedupe,
       whitelists, sanitising and 400 validation are all the shipped
       code now. The op is deep-cloned first: the real server only
       ever sees ops over JSON, never the client's live objects, and
       the real upsertCharacter stores its character by reference —
       without the clone the divergence guard's snapshot would alias
       live sheet state. */
    if (name === 'party') return partyApi.applyOp(doc, JSON.parse(JSON.stringify(op)));
    if (name === 'combat') return combatApi.applyOp(doc, JSON.parse(JSON.stringify(op)));
    if (name === 'map') return mapApi.applyOp(doc, JSON.parse(JSON.stringify(op)));
    if (name === 'rolls') return rollsApi.applyOp(doc, JSON.parse(JSON.stringify(op)));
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
    if (path === '/api/realtime-token' && method === 'GET') {
      calls.realtimeToken++;
      if (realtimeLiveFlag) {
        return jsonResp(200, {
          live: true,
          tokenRequest: {
            keyName: 'fake-app.fake-key', nonce: 'fake-nonce-1',
            timestamp: Date.now(), ttl: 3600000,
            capability: '{"store:*":["subscribe"],"store:map":["subscribe","publish"]}',
            mac: 'fake-mac'
          }
        });
      }
      return jsonResp(200, { live: false, error: 'not_configured', message: 'Live dragging is not set up yet.' });
    }
    var m = path.match(/^\/api\/(party|combat|map|rolls)$/);
    if (m) {
      var name = m[1];
      if (method === 'GET') {
        calls[name]++;
        var fg = failGets[name];
        if (fg && fg.count > 0) {
          fg.count--;
          return jsonResp(fg.status, { error: fg.error, blobConfigured: false, diag: { hasStoreId: false, hasOidc: false, hasRwToken: false } });
        }
        var gd = getDelays[name];
        if (gd) {
          delete getDelays[name];
          return new Promise(function (resolve) {
            setTimeout(function () { resolve(jsonResp(200, getDoc(name))); }, gd);
          });
        }
        /* delayNextGetResponse: the document is READ now but the
           response only resolves after ms — a slow first GET whose
           answer lands after a second, newer GET already adopted
           (PR 3 review 6351589109: the stale-adopt regression). The
           adopt must refuse the older serverRev, not the read. */
        var gdr = getResponseDelays[name];
        if (gdr) {
          delete getResponseDelays[name];
          var resp = jsonResp(200, getDoc(name));
          return new Promise(function (resolve) {
            setTimeout(function () { resolve(resp); }, gdr);
          });
        }
        if (stallBodies[name]) {
          delete stallBodies[name];
          return Promise.resolve({
            ok: true, status: 200,
            json: function () { return new Promise(function () {}); },
            text: function () { return new Promise(function () {}); },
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
        var prd = postResponseDelays[name];
        if (prd) delete postResponseDelays[name];
        var atf = applyThenFailPosts[name];
        if (atf) delete applyThenFailPosts[name];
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
              if (e && e.status) return jsonResp(e.status, { error: e.code || 'bad_op', detail: String(e.message || ''), failedOpIndex: i });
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
        if (atf) {
          /* Apply, then fail the response: the write lands and
             commits (processPost runs for its side effects and its
             response is discarded), but the client never hears
             back — the promise rejects as if the connection
             dropped after the commit, so the client's .catch
             schedules the retry. */
          processPost();
          return Promise.reject(new Error('fake lost response'));
        }
        if (pd) {
          return new Promise(function (resolve) {
            setTimeout(function () { resolve(processPost()); }, pd);
          });
        }
        if (prd) {
          /* Response-only delay: the write lands NOW (processPost
             applies and commits, and the response is snapshotted),
             but the client only hears back after the delay — the
             gap in which a poll adopts the landed write. */
          var resp = processPost();
          return new Promise(function (resolve) {
            setTimeout(function () { resolve(resp); }, prd);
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
  /* applyOp is exposed for the runCase divergence guard: it folds
     the intents recorded during an action onto a snapshot of the
     local state, with the server's semantics (temp absorption,
     death-save clear on heal, uid dedupe) — the same function the
     fake cloud's POST path applies. */
  return { store: store, fetch: fakeFetch, calls: calls, posts: posts, applyOp: applyOp, setRealtimeLive: setRealtimeLive, delayNextPost: delayNextPost, delayNextPostResponse: delayNextPostResponse, delayNextGet: delayNextGet, delayNextGetResponse: delayNextGetResponse, stallNextGetBody: stallNextGetBody, setFailPost: setFailPost, failNextGets: failNextGets, loseNextPostResponse: loseNextPostResponse, delayNextResponse: delayNextResponse, forceConflictNextPost: forceConflictNextPost, applyThenFailPost: applyThenFailPost };
}

module.exports = { loadSheetCode: loadSheetCode, loadSheetCss: loadSheetCss, createSheet: createSheet, createFakeCloud: createFakeCloud, TARGETS: TARGETS };
