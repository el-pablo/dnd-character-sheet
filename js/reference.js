/* Ruleset picker + SRD / Essentials reference browser.
   Data comes from window.SRD_DATA (data/srd.js). Spell schools and full
   descriptions are fetched live from the D&D 5e SRD API (dnd5eapi.co),
   2014 or 2024 endpoint depending on the ruleset. Foundry import is
   unaffected by the ruleset: it parses the Foundry export as-is. */
(function () {
  var D = window.SRD_DATA;
  var refTab = 'spells';
  var refQuery = '';
  var refLevel = 'all';
  var spellDetailCache = {};

  function ruleset() { return (state && state.ruleset) || '5e2014'; }
  function rs() { return D.RULESETS[ruleset()]; }
  function apiBase() { return ruleset() === '5e2024' ? 'https://www.dnd5eapi.co/api/2024' : 'https://www.dnd5eapi.co/api/2014'; }

  function filteredSpells() {
    var list = D.SPELLS_2014.slice();
    hb('spells').forEach(function (sp) { list.push([sp.name, sp.level || 0, 'homebrew:' + sp.id]); });
    if (ruleset() === 'essentials') list = list.filter(function (s) { return s[1] <= 3; });
    if (refLevel !== 'all') list = list.filter(function (s) { return s[1] === +refLevel; });
    if (refQuery) {
      var q = refQuery.toLowerCase();
      list = list.filter(function (s) { return s[0].toLowerCase().indexOf(q) >= 0; });
    }
    return list;
  }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  function hb(type) { return (typeof getHomebrewList === 'function') ? getHomebrewList(type) : []; }
  function hbByName(type, name) { return hb(type).filter(function (x) { return x.name === name; })[0] || null; }

  function matchesQuery() {
    var q = refQuery ? refQuery.toLowerCase() : '';
    if (!q) return true;
    for (var i = 0; i < arguments.length; i++) {
      if (String(arguments[i] == null ? '' : arguments[i]).toLowerCase().indexOf(q) >= 0) return true;
    }
    return false;
  }

  // Returns the open character, or toasts (same pattern as spells) and returns null.
  function requireChar(what) {
    var c = activeChar();
    if (!c) { showToast('No character open', '—', 'Open a character sheet first, then add ' + what + ' to it', ''); }
    return c;
  }

  /* Record exactly the fields a Reference action changed (roadmap
     item 2). Reference handlers do not re-render, so the three
     recomputes that renderSheet() normally runs are applied here
     first — cheap and idempotent — so a derived change (auto
     attacks from a race ASI, auto AC from armour, inventory
     weights) is captured with the action that caused it. */
  function recordRefChange(c, before) {
    if (!before) return;
    try { if (typeof fixInventoryWeights === 'function') fixInventoryWeights(c); } catch (e) {}
    try { if (typeof recalcAutoAttacks === 'function') recalcAutoAttacks(c); } catch (e) {}
    try { if (typeof recomputeAutoAC === 'function') recomputeAutoAC(c); } catch (e) {}
    if (typeof recordCharacterFieldChanges === 'function') recordCharacterFieldChanges(c.id, before, c, false);
  }

  // Append one line to the character's Features & traits, without duplicates.
  function addFeatureLine(c, line) {
    var lines = (c.features || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    if (lines.indexOf(line) >= 0) return false;
    lines.push(line);
    c.features = lines.join('\n');
    return true;
  }

  // Replace the auto-added class/race line in Features, instead of
  // appending a new one every time the class/race changes. The old line
  // (tracked on c.autoFeatures) is removed; anything the player typed
  // by hand in Features is left alone.
  function ensureAutoFeatures(c) {
    if (!c.autoFeatures) c.autoFeatures = { classLine: '', raceLine: '' };
    return c.autoFeatures;
  }
  function setAutoFeatureLine(c, which, line) {
    var af = ensureAutoFeatures(c);
    var lines = (c.features || '').split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    var old = af[which];
    if (old) {
      // Match the old auto line exactly, or as a prefix: if the player
      // typed a note straight onto the end of it with no separator
      // ("ChampionMy handwritten note", as the QA re-test found),
      // keep their text as its own line instead of gluing it to the
      // old class/race forever.
      var kept = [];
      lines.forEach(function (s) {
        if (s === old) return;
        if (s.indexOf(old) === 0) {
          var rest = s.slice(old.length).trim();
          if (rest) kept.push(rest);
          return;
        }
        kept.push(s);
      });
      lines = kept;
    }
    if (line && lines.indexOf(line) < 0) lines.push(line);
    af[which] = line || '';
    c.features = lines.join('\n');
  }

  // Parse an SRD 2014 race ASI string ("+2 Str, +1 Cha", "+1 to all
  // scores") into {str:2, cha:1, ...}. "Half-Elf: +2 Cha, +1 to two
  // others" cannot be resolved without the player choosing the two
  // others, so only the fixed +2 Cha is applied here.
  var ASI_ABBR = { Str: 'str', Dex: 'dex', Con: 'con', Int: 'int', Wis: 'wis', Cha: 'cha' };
  function parseASI(asi) {
    var out = {};
    if (!asi) return out;
    if (/to all scores/i.test(asi)) {
      ['str', 'dex', 'con', 'int', 'wis', 'cha'].forEach(function (k) { out[k] = 1; });
      return out;
    }
    var re = /\+(\d+)\s*(Str|Dex|Con|Int|Wis|Cha)/g, m;
    while ((m = re.exec(asi))) out[ASI_ABBR[m[2]]] = (out[ASI_ABBR[m[2]]] || 0) + (+m[1]);
    return out;
  }
  function applyRaceASI(c, asiMap) {
    // A hand-made or imported character may lack an abilities object;
    // default it rather than crashing on c.abilities[k].
    if (!c.abilities) c.abilities = { str: 10, dex: 10, con: 10, int: 10, wis: 10, cha: 10 };
    var old = c.appliedRaceASI || {};
    Object.keys(old).forEach(function (k) {
      c.abilities[k] = Math.max(1, Math.min(30, (+c.abilities[k] || 10) - old[k]));
    });
    var applied = {};
    Object.keys(asiMap).forEach(function (k) {
      c.abilities[k] = Math.max(1, Math.min(30, (+c.abilities[k] || 10) + asiMap[k]));
      applied[k] = asiMap[k];
    });
    c.appliedRaceASI = applied;
    return applied;
  }
  function describeASI(map) {
    var names = { str: 'Str', dex: 'Dex', con: 'Con', int: 'Int', wis: 'Wis', cha: 'Cha' };
    return Object.keys(map).map(function (k) { return '+' + map[k] + ' ' + names[k]; }).join(', ') || 'no fixed ASI';
  }

  function saveMap() { return { Strength: 'str', Dexterity: 'dex', Constitution: 'con', Intelligence: 'int', Wisdom: 'wis', Charisma: 'cha' }; }

  function showView(which) {
    ['viewRoster', 'viewSheet', 'viewRef'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.style.display = (id === which) ? '' : 'none';
    });
  }

  function openReference(tab) {
    if (tab) refTab = tab;
    showView('viewRef');
    renderReference();
    /* Routing (PR #17): the Reference view has a URL too. Guarded —
       routes.js loads after this file, so the name resolves at click
       time, not at load time. */
    if (typeof routeSetHash === "function") routeSetHash("#/ref");
    window.scrollTo(0, 0);
  }

  function renderReference() {
    var el = document.getElementById('viewRef');
    if (!el) return;
    var r = rs();
    var h = "<button class='small' id='refBack'>← Back to party</button> " +
      "<button class='small' id='refRoster'>Party Roster</button>" +
      "<h1 class='display' style='font-size:26px;margin:14px 0 4px'>Reference — " + esc(r.label) + "</h1>" +
      "<p class='muted' style='margin:0 0 6px'>Source: " + esc(r.source) + ". " + esc(r.note) + "</p>";
    var ac = activeChar();
    h += ac
      ? "<p class='small-txt' style='margin:0 0 6px'><strong>Adding to: " + esc(ac.name) + "</strong> — tap + Add / + Set on anything below and it goes straight onto " + esc(ac.name) + "'s sheet.</p>"
      : "<p class='small-txt muted' style='margin:0 0 6px'>No character open — open a character first to add from Reference.</p>";
    if (ruleset() === '5e2024') {
      h += "<details class='panel'><summary>What changed in 2024 vs 2014?</summary><ul>" +
        D.DIFFS_2024.map(function (d) { return '<li>' + esc(d) + '</li>'; }).join('') +
        "</ul><p class='small-txt muted'>Summary of the 2024 revision; full text is in SRD 5.2 / the 2024 Player's Handbook.</p></details>";
    }
    h += "<div style='margin:12px 0'><button class='small primary' id='refAddHomebrew'>＋ Add homebrew item</button> <span class='small-txt muted'>Custom weapons, armour, gear, spells and feats — saved in this browser and shared in party exports.</span></div>" +
      "<div class='toolbar-row' style='margin:12px 0'>" +
      ['spells', 'classes', 'races', 'feats', 'equipment', 'conditions'].map(function (t) {
        return "<button class='small " + (refTab === t ? 'primary' : '') + "' data-reftab='" + t + "'>" + t[0].toUpperCase() + t.slice(1) + "</button>";
      }).join('') +
      "<input id='refSearch' placeholder='Search…' value='" + esc(refQuery) + "' style='max-width:220px'>" +
      (refTab === 'spells' ? "<select id='refLevel' style='width:auto'><option value='all'>All levels</option>" + [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(function (l) { return "<option value='" + l + "'" + (refLevel === String(l) ? ' selected' : '') + ">" + (l === 0 ? 'Cantrip' : 'Level ' + l) + "</option>"; }).join('') + "</select>" : '') +
      "</div><div id='refBody'>" + refBody() + "</div>";
    el.innerHTML = h;
    bindReference(el);
  }

  function refBody() {
    var r = rs();
    if (refTab === 'spells') {
      var list = filteredSpells();
      var h = "<p class='muted small-txt'>" + list.length + " spells" +
        (ruleset() === 'essentials' ? ' (Essentials: cantrips and levels 1–3 only)' : ' (SRD 5.1 list; tap a spell for school and full text from the SRD API)') +
        ". Tap a spell for its full SRD description.</p><table><thead><tr><th>Spell</th><th>Level</th><th></th></tr></thead><tbody>";
      list.forEach(function (s) {
        var isHb = String(s[2]).indexOf('homebrew:') === 0;
        h += "<tr><td><a href='#' data-spell='" + esc(s[2]) + "'>" + esc(s[0]) + "</a>" + (isHb ? " <span class='small-txt' style='color:var(--accent)'>Homebrew</span>" : "") + "</td><td>" + (s[1] === 0 ? 'Cantrip' : s[1]) + "</td>" +
          "<td><button class='small' data-addspell='" + esc(s[2]) + "' data-spellname='" + esc(s[0]) + "' data-spelllevel='" + s[1] + "'>+ Add to character</button>" +
          (isHb ? " <button class='small' data-hbedit='spells' data-hbid='" + esc(s[2].slice(9)) + "'>✎</button> <button class='small danger' data-hbdel='spells' data-hbid='" + esc(s[2].slice(9)) + "'>✕</button>" : "") + "</td></tr>";
      });
      return h + "</tbody></table><div id='spellDetail' class='mt'></div>";
    }
    if (refTab === 'classes') {
      var classes = D.CLASSES.filter(function (c) {
        if (ruleset() === 'essentials' && r.classes.indexOf(c.name) < 0) return false;
        var subs = (ruleset() === 'essentials' && D.ESSENTIALS_SUBCLASSES[c.name]) ? D.ESSENTIALS_SUBCLASSES[c.name].join(', ') : c.subclass2014;
        return matchesQuery(c.name, c.primary, c.saves.join(' '), subs);
      });
      var h2 = "<p class='muted small-txt'>" + classes.length + " classes. Tap '+ Set as class' to set the class, hit die and saving throws on the open character.</p><table><thead><tr><th>Class</th><th>Hit die</th><th>Primary ability</th><th>Saving throws</th><th>SRD subclass (2014)</th><th></th></tr></thead><tbody>";
      classes.forEach(function (c) {
        var subs = (ruleset() === 'essentials' && D.ESSENTIALS_SUBCLASSES[c.name]) ? D.ESSENTIALS_SUBCLASSES[c.name].join(', ') : c.subclass2014;
        h2 += "<tr><td><strong>" + esc(c.name) + "</strong></td><td>d" + c.hitDie + "</td><td>" + esc(c.primary) + "</td><td>" + esc(c.saves.join(', ')) + "</td><td>" + esc(subs) + "</td>" +
          "<td><button class='small' data-setclass='" + esc(c.name) + "'>+ Set as class</button></td></tr>";
      });
      if (!classes.length) h2 += "<tr><td colspan='6' class='muted'>No classes match '" + esc(refQuery) + "'.</td></tr>";
      return h2 + "</tbody></table><p class='small-txt muted'>Classes: SRD 5.1. Essentials shows only its 5 classes; the 2024 ruleset uses the same 12 classes, revised in the 2024 PHB / SRD 5.2.</p>";
    }
    if (refTab === 'races') {
      if (ruleset() === '5e2024') {
        var species = D.SPECIES_2024.filter(function (sp) { return matchesQuery(sp.name, sp.trait); });
        var h3 = "<p class='small-txt muted'>2024 species (SRD 5.2, 9 species — Aasimar is in the 2024 Player's Handbook but not in the free SRD). No ability score increases from species in 2024; those come from your background. Tap '+ Set as species' to set it on the open character.</p><table><thead><tr><th>Species</th><th>Speed</th><th>Key traits</th><th></th></tr></thead><tbody>";
        species.forEach(function (sp) { h3 += "<tr><td><strong>" + esc(sp.name) + "</strong></td><td>" + sp.speed + " ft</td><td>" + esc(sp.trait) + "</td><td><button class='small' data-setrace='" + esc(sp.name) + "'>+ Set as species</button></td></tr>"; });
        if (!species.length) h3 += "<tr><td colspan='4' class='muted'>No species match '" + esc(refQuery) + "'.</td></tr>";
        return h3 + "</tbody></table>";
      }
      var races = D.RACES_2014.filter(function (rc) {
        if (ruleset() === 'essentials' && r.races.indexOf(rc.name) < 0) return false;
        return matchesQuery(rc.name, rc.asi, rc.subraces.join(' '), rc.trait);
      });
      var h4 = "<p class='muted small-txt'>" + races.length + " races. Tap '+ Set as race' to set the race, speed and key trait on the open character.</p><table><thead><tr><th>Race</th><th>Ability increases (2014)</th><th>Speed</th><th>Subraces</th><th>Key traits</th><th></th></tr></thead><tbody>";
      races.forEach(function (rc) {
        h4 += "<tr><td><strong>" + esc(rc.name) + "</strong></td><td>" + esc(rc.asi) + "</td><td>" + rc.speed + " ft</td><td>" + esc(rc.subraces.join('; ') || '—') + "</td><td>" + esc(rc.trait) + "</td><td><button class='small' data-setrace='" + esc(rc.name) + "'>+ Set as race</button></td></tr>";
      });
      if (!races.length) h4 += "<tr><td colspan='6' class='muted'>No races match '" + esc(refQuery) + "'.</td></tr>";
      return h4 + "</tbody></table><p class='small-txt muted'>Races: SRD 5.1. Essentials shows only Dwarf, Elf, Halfling and Human.</p>";
    }
    if (refTab === 'feats') {
      var feats = D.FEATS_SRD.filter(function (f) { return matchesQuery(f); });
      var fh = "<p class='small-txt muted'>SRD 5.1 feats. Tap a feat for its full SRD text from the SRD API; tap '+ Add' to add it to the open character's features.</p>";
      if (!feats.length) fh += "<p class='muted'>No feats match '" + esc(refQuery) + "'.</p>";
      fh += feats.map(function (f) {
        return "<div class='panel mb' style='display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap'><button class='small' data-feat='" + esc(f.toLowerCase().replace(/[^a-z0-9]+/g, '-')) + "'>" + esc(f) + "</button><button class='small' data-addfeat='" + esc(f) + "'>+ Add</button></div>";
      }).join('');
      var hbFeats = hb('feats').filter(function (f) { return matchesQuery(f.name, f.description || ''); });
      if (hbFeats.length) {
        fh += "<h3>Homebrew feats</h3>" + hbFeats.map(function (f) {
          return "<div class='panel mb' style='display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap'><span><strong>" + esc(f.name) + "</strong> <span class='small-txt' style='color:var(--accent)'>Homebrew</span>" + (f.description ? "<br><span class='small-txt muted'>" + esc(f.description) + "</span>" : "") + "</span><span><button class='small' data-addfeat='" + esc(f.name) + "'>+ Add</button> <button class='small' data-hbedit='feats' data-hbid='" + esc(f.id) + "'>✎</button> <button class='small danger' data-hbdel='feats' data-hbid='" + esc(f.id) + "'>✕</button></span></div>";
        }).join('');
      }
      return fh + "<div id='spellDetail' class='mt'></div>";
    }
    if (refTab === 'equipment') {
      var weapons = D.WEAPONS.filter(function (w) { return matchesQuery(w.name, w.kind, w.damage, w.type, w.props); })
        .concat(hb('weapons').filter(function (w) { return matchesQuery(w.name, w.kind, w.damage, w.type, w.props); }));
      var armour = D.ARMOUR.filter(function (a) { return matchesQuery(a.name, a.kind, a.ac, a.stealth); })
        .concat(hb('armour').filter(function (a) { return matchesQuery(a.name, a.kind, a.ac, a.stealth); }));
      var hbGear = hb('gear').filter(function (g) { return matchesQuery(g.name, g.kind); });
      var hw = "<p class='muted small-txt'>Tap '+ Add' to add a weapon to the open character's attacks and inventory, or armour to their inventory — armour sets your AC (Light/Medium add Dex, Heavy is flat, a shield adds +2).</p><h3>Weapons — SRD 5.1</h3><table><thead><tr><th>Weapon</th><th>Type</th><th>Damage</th><th>Damage type</th><th>Properties</th><th></th></tr></thead><tbody>";
      weapons.forEach(function (w) { var isHb = !!w.id; hw += "<tr><td>" + esc(w.name) + (isHb ? " <span class='small-txt' style='color:var(--accent)'>Homebrew</span>" : "") + "</td><td>" + esc(w.kind) + "</td><td>" + esc(w.damage) + "</td><td>" + esc(w.type) + "</td><td>" + esc(w.props || '—') + "</td><td><button class='small' data-addweapon='" + esc(w.name) + "'>+ Add</button>" + (isHb ? " <button class='small' data-hbedit='weapons' data-hbid='" + esc(w.id) + "'>✎</button> <button class='small danger' data-hbdel='weapons' data-hbid='" + esc(w.id) + "'>✕</button>" : "") + "</td></tr>"; });
      if (!weapons.length) hw += "<tr><td colspan='6' class='muted'>No weapons match '" + esc(refQuery) + "'.</td></tr>";
      hw += "</tbody></table><h3>Armour — SRD 5.1</h3><table><thead><tr><th>Armour</th><th>Type</th><th>AC</th><th>Stealth</th><th>Str req.</th><th></th></tr></thead><tbody>";
      armour.forEach(function (a) { var isHb = !!a.id; hw += "<tr><td>" + esc(a.name) + (isHb ? " <span class='small-txt' style='color:var(--accent)'>Homebrew</span>" : "") + "</td><td>" + esc(a.kind) + "</td><td>" + esc(a.ac) + "</td><td>" + esc(a.stealth || '—') + "</td><td>" + esc(a.str || '—') + "</td><td><button class='small' data-addarmour='" + esc(a.name) + "'>+ Add</button>" + (isHb ? " <button class='small' data-hbedit='armour' data-hbid='" + esc(a.id) + "'>✎</button> <button class='small danger' data-hbdel='armour' data-hbid='" + esc(a.id) + "'>✕</button>" : "") + "</td></tr>"; });
      if (hbGear.length) {
        hw += "</tbody></table><h3>Homebrew gear</h3><table><thead><tr><th>Item</th><th>Kind</th><th>Cost</th><th>Weight</th><th></th></tr></thead><tbody>";
        hbGear.forEach(function (g) { hw += "<tr><td>" + esc(g.name) + " <span class='small-txt' style='color:var(--accent)'>Homebrew</span></td><td>" + esc(g.kind || 'Gear') + "</td><td>" + esc(g.cost || '') + "</td><td>" + (g.weight == null ? '—' : g.weight + ' lb') + "</td><td><button class='small' data-addgear='" + esc(g.name) + "'>+ Add</button> <button class='small' data-hbedit='gear' data-hbid='" + esc(g.id) + "'>✎</button> <button class='small danger' data-hbdel='gear' data-hbid='" + esc(g.id) + "'>✕</button></td></tr>"; });
      }
      if (!armour.length) hw += "<tr><td colspan='6' class='muted'>No armour matches '" + esc(refQuery) + "'.</td></tr>";
      return hw + "</tbody></table>";
    }
    if (refTab === 'conditions') {
      var conds = D.CONDITIONS.filter(function (c) { return matchesQuery(c.name, c.text); });
      var ac2 = activeChar();
      var hc = "<p class='small-txt muted'>Conditions: SRD 5.1 (the sheet's Conditions panel uses the same list). Tap '+ Apply' to add a condition to the open character; tap again to remove it.</p>";
      if (!conds.length) hc += "<p class='muted'>No conditions match '" + esc(refQuery) + "'.</p>";
      conds.forEach(function (c) {
        var applied = ac2 && ac2.conditions.indexOf(c.name) >= 0;
        hc += "<div class='panel mb'><div style='display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap'><strong>" + esc(c.name) + "</strong><button class='small" + (applied ? ' primary' : '') + "' data-applycond='" + esc(c.name) + "'>" + (applied ? '✓ Applied — tap to remove' : '+ Apply') + "</button></div><p class='small-txt' style='margin:4px 0 0'>" + esc(c.text) + "</p></div>";
      });
      return hc;
    }
    if (refTab === 'sidekicks') {
      return "<p>Sidekicks (Essentials Kit): Expert, Spellcaster and Warrior NPCs that level up alongside the party.</p>";
    }
    return '';
  }

  function bindReference(el) {
    var back = document.getElementById('refBack');
    if (back) back.onclick = function () { showView('viewRoster'); renderRoster(); };
    var rr = document.getElementById('refRoster');
    if (rr) rr.onclick = function () { showView('viewRoster'); renderRoster(); };
    el.querySelectorAll('[data-reftab]').forEach(function (b) {
      b.addEventListener('click', function () {
        refTab = b.getAttribute('data-reftab');
        // A search for "Fireball" must not follow you into Equipment and
        // show an empty catalogue — clear the query (and level filter)
        // whenever the tab changes.
        refQuery = '';
        refLevel = 'all';
        renderReference();
      });
    });
    var hbBtn = document.getElementById('refAddHomebrew');
    if (hbBtn) hbBtn.onclick = function () { openHomebrewForm(null); };
    var s = document.getElementById('refSearch');
    if (s) s.addEventListener('input', function () { refQuery = s.value; var b = document.getElementById('refBody'); if (b) b.innerHTML = refBody(); bindReferenceBody(); });
    var lv = document.getElementById('refLevel');
    if (lv) lv.addEventListener('change', function () { refLevel = lv.value; renderReference(); });
    bindReferenceBody();
  }

  function bindReferenceBody() {
    document.querySelectorAll('[data-spell]').forEach(function (a) {
      a.addEventListener('click', function (e) { e.preventDefault(); showSpellDetail(a.getAttribute('data-spell')); });
    });
    document.querySelectorAll('[data-addspell]').forEach(function (b) {
      b.addEventListener('click', function () {
        var c = activeChar();
        if (!c) { showToast('No character open', '—', 'Open a character sheet first, then add the spell to it', ''); return; }
        var before=(typeof syncClone==='function')?syncClone(c):null;
        c.spells.push({ id: 'sp' + Date.now().toString(36), name: b.getAttribute('data-spellname'), level: +b.getAttribute('data-spelllevel'), prepared: false, notes: '' });
        recordRefChange(c, before);
        save(); showToast('Spell added', b.getAttribute('data-spellname'), 'Added to ' + c.name + "'s spell list", '');
      });
    });
    document.querySelectorAll('[data-feat]').forEach(function (b) {
      b.addEventListener('click', function () { showFeatDetail(b.getAttribute('data-feat'), b.textContent); });
    });
    document.querySelectorAll('[data-setclass]').forEach(function (b) {
      b.addEventListener('click', function () {
        var c = requireChar('the class');
        if (!c) return;
        var cls = D.CLASSES.filter(function (x) { return x.name === b.getAttribute('data-setclass'); })[0];
        if (!cls) return;
        var before=(typeof syncClone==='function')?syncClone(c):null;
        c.className = cls.name;
        c.hitDice.die = cls.hitDie;
        var map = saveMap();
        Object.keys(c.saveProf).forEach(function (k) { c.saveProf[k] = false; });
        cls.saves.forEach(function (s) { if (map[s]) c.saveProf[map[s]] = true; });
        var subs = (ruleset() === 'essentials' && D.ESSENTIALS_SUBCLASSES[cls.name]) ? D.ESSENTIALS_SUBCLASSES[cls.name].join(', ') : cls.subclass2014;
        // Replace the previous class line, don't append: switching
        // Barbarian -> Fighter must not leave Berserker in Features.
        setAutoFeatureLine(c, 'classLine', 'Subclass (' + cls.name + '): ' + subs);
        recordRefChange(c, before);
        save();
        showToast('Class set: ' + cls.name, '', 'Hit die d' + cls.hitDie + ', saves: ' + cls.saves.join(', ') + ' — set on ' + c.name, '');
      });
    });
    document.querySelectorAll('[data-setrace]').forEach(function (b) {
      b.addEventListener('click', function () {
        var c = requireChar('the race');
        if (!c) return;
        var before=(typeof syncClone==='function')?syncClone(c):null;
        var name = b.getAttribute('data-setrace');
        var rc = (ruleset() === '5e2024'
          ? D.SPECIES_2024.filter(function (x) { return x.name === name; })[0]
          : D.RACES_2014.filter(function (x) { return x.name === name; })[0]);
        if (!rc) return;
        c.race = rc.name;
        c.speed = rc.speed;
        // Replace the previous race line, don't append.
        setAutoFeatureLine(c, 'raceLine', rc.name + ': ' + rc.trait);
        var detail;
        if (ruleset() === '5e2024') {
          // 2024 species give no ASI; revert any 2014 race ASI still applied.
          applyRaceASI(c, {});
          detail = 'Speed ' + rc.speed + ' ft — no ability score increases from species in 2024; those come from your background';
        } else {
          // 2014: apply the race ASI, reverting the previous race's ASI
          // first so Dwarf -> Human does not stack.
          var applied = applyRaceASI(c, parseASI(rc.asi));
          detail = 'Speed ' + rc.speed + ' ft, ASI ' + describeASI(applied) + ' applied — set on ' + c.name;
          if (rc.name === 'Half-Elf') detail += ' (pick your other two +1s on the sheet)';
          if (rc.subraces && rc.subraces.length) detail += ' — base race ASI only, subrace not chosen';
        }
        recordRefChange(c, before);
        save();
        showToast('Race set: ' + rc.name, '', detail, '');
      });
    });
    document.querySelectorAll('[data-addfeat]').forEach(function (b) {
      b.addEventListener('click', function () {
        var c = requireChar('the feat');
        if (!c) return;
        var name = b.getAttribute('data-addfeat');
        var hbF = hbByName('feats', name);
        var line = 'Feat: ' + name + (hbF && hbF.description ? ' — ' + hbF.description : '');
        var before=(typeof syncClone==='function')?syncClone(c):null;
        if (!addFeatureLine(c, line)) { showToast('Feat already added: ' + name, '', name + ' is already on ' + c.name + "'s sheet", ''); return; }
        recordRefChange(c, before);
        save();
        showToast('Feat added: ' + name, '', 'Added to ' + c.name + "'s features", '');
      });
    });
    document.querySelectorAll('[data-addgear]').forEach(function (b) {
      b.addEventListener('click', function () {
        var c = requireChar('the gear');
        if (!c) return;
        var g = hbByName('gear', b.getAttribute('data-addgear'));
        if (!g) return;
        var before=(typeof syncClone==='function')?syncClone(c):null;
        c.inventory.push({ id: uid(), name: g.name, qty: 1, weight: (g.weight == null ? 0 : +g.weight) });
        recordRefChange(c, before);
        save();
        showToast('Gear added: ' + g.name, '', 'Added to ' + c.name + "'s inventory", '');
      });
    });
    document.querySelectorAll('[data-hbedit]').forEach(function (b) {
      b.addEventListener('click', function () { openHomebrewForm({ type: b.getAttribute('data-hbedit'), id: b.getAttribute('data-hbid') }); });
    });
    document.querySelectorAll('[data-hbdel]').forEach(function (b) {
      b.addEventListener('click', function () {
        var type = b.getAttribute('data-hbdel'), id = b.getAttribute('data-hbid');
        var item = hb(type).filter(function (x) { return x.id === id; })[0];
        if (!item) return;
        if (typeof deleteHomebrewItem === 'function') deleteHomebrewItem(type, id);
        renderReference();
        showToast('Homebrew deleted', item.name, 'Removed from Reference', '');
      });
    });
    document.querySelectorAll('[data-addweapon]').forEach(function (b) {
      b.addEventListener('click', function () {
        var c = requireChar('the weapon');
        if (!c) return;
        var w = D.WEAPONS.filter(function (x) { return x.name === b.getAttribute('data-addweapon'); })[0] || hbByName('weapons', b.getAttribute('data-addweapon'));
        if (!w) return;
        var before=(typeof syncClone==='function')?syncClone(c):null;
        // Attack bonus = proficiency (by level) + the weapon's ability
        // modifier (Str melee, Dex ranged, higher of the two for finesse).
        // autoBonus means the sheet recomputes it when level/abilities
        // change; a hand-edited bonus is never overwritten.
        var atkBonus = (typeof attackBonusFor === 'function') ? attackBonusFor(c, w) : 0;
        var atkAbility = (typeof weaponAbilityKey === 'function') ? weaponAbilityKey(c, w) : 'str';
        // Damage carries the weapon's ability modifier (Str melee, Dex
        // ranged, higher of the two for finesse) — the SRD damage is bare
        // dice ("1d8"), so a Str 16 fighter's Longsword stores "1d8+3".
        // Flat damage ("1" — Blowgun) and no damage ("—" — Net) are left
        // alone; a 0 modifier stays bare ("1d8", not "1d8+0").
        var dmgStr = w.damage;
        var dp = (typeof parseDice === 'function') ? parseDice(w.damage) : null;
        if (dp && dp.count > 0 && dp.bonus === 0) {
          var dmgMod = (typeof mod === 'function') ? mod(c.abilities[atkAbility]) : 0;
          if (dmgMod) dmgStr = w.damage + ((typeof fmtMod === 'function') ? fmtMod(dmgMod) : (dmgMod >= 0 ? '+' + dmgMod : '' + dmgMod));
        }
        var existing = null;
        c.attacks.forEach(function (a) { if (a.name === w.name) existing = a; });
        if (existing) {
          existing.bonus = atkBonus; existing.ability = atkAbility; existing.autoBonus = true;
          existing.damage = dmgStr; existing.damageType = w.type;
        } else {
          c.attacks.push({ id: uid(), name: w.name, bonus: atkBonus, ability: atkAbility, autoBonus: true, damage: dmgStr, damageType: w.type, notes: '' });
        }
        if (!c.inventory.some(function (i) { return i.name === w.name; })) c.inventory.push({ id: uid(), name: w.name, qty: 1, weight: (w.weight !== undefined ? w.weight : 0) });
        recordRefChange(c, before);
        save();
        showToast('Weapon added: ' + w.name, '', dmgStr + ' ' + w.type + ', attack ' + (atkBonus >= 0 ? '+' : '') + atkBonus + ' — added to ' + c.name + "'s attacks and inventory", '');
      });
    });
    document.querySelectorAll('[data-addarmour]').forEach(function (b) {
      b.addEventListener('click', function () {
        var c = requireChar('the armour');
        if (!c) return;
        var a = D.ARMOUR.filter(function (x) { return x.name === b.getAttribute('data-addarmour'); })[0] || hbByName('armour', b.getAttribute('data-addarmour'));
        if (!a) return;
        var before=(typeof syncClone==='function')?syncClone(c):null;
        if (!c.inventory.some(function (i) { return i.name === a.name; })) c.inventory.push({ id: uid(), name: a.name, qty: 1, weight: (a.weight !== undefined ? a.weight : 0) });
        /* AC from the armour (Light: base + full Dex; Medium: base +
           Dex capped at +2; Heavy: flat; Shield: +2 on top). The AC is
           tracked as auto-set, so a later Dex change recomputes it —
           unless the player edits AC by hand, which clears the tracking. */
        var detail;
        if (typeof applyArmourAC === 'function') { detail = applyArmourAC(c, a); }
        else if (/^\d+$/.test(a.ac)) { c.ac = parseInt(a.ac, 10); detail = 'AC set to ' + a.ac + ' on ' + c.name; }
        else if (a.ac === '+2') { c.ac = (+c.ac || 10) + 2; detail = 'AC increased by 2 to ' + c.ac + ' on ' + c.name; }
        else { detail = 'AC is "' + a.ac + '" — set your AC manually on ' + c.name; }
        recordRefChange(c, before);
        save();
        showToast('Armour added: ' + a.name, '', detail, '');
      });
    });
    document.querySelectorAll('[data-applycond]').forEach(function (b) {
      b.addEventListener('click', function () {
        var c = requireChar('the condition');
        if (!c) return;
        var name = b.getAttribute('data-applycond');
        var i = c.conditions.indexOf(name);
        var applied;
        var before=(typeof syncClone==='function')?syncClone(c):null;
        if (i >= 0) { c.conditions.splice(i, 1); applied = false; } else { c.conditions.push(name); applied = true; }
        recordRefChange(c, before);
        save();
        renderReference();
        showToast(applied ? 'Condition applied: ' + name : 'Condition removed: ' + name, '', applied ? name + ' added to ' + c.name : name + ' removed from ' + c.name, '');
      });
    });
  }

  /* ---- Homebrew items ----
     Create/edit a custom Reference item. Only name + type are required;
     everything else is optional with sensible defaults. Saved via
     addHomebrewItem() into dnd-homebrew-v1 (never into the SRD data). */
  function homebrewFormHtml(edit) {
    var it = edit ? hb(edit.type).filter(function (x) { return x.id === edit.id; })[0] : null;
    var v = function (k) { return it ? (it[k] === undefined ? '' : it[k]) : ''; };
    var type = it ? it.type : 'weapon';
    return "<h2 class='serif'>" + (it ? 'Edit homebrew item' : 'Add homebrew item') + "</h2>" +
      "<p class='small-txt muted' style='margin:0 0 8px'>Only the name and type are required. It appears in Reference alongside the SRD items, marked Homebrew, and can be added to a character exactly like an SRD item.</p>" +
      "<div style='display:grid;grid-template-columns:1fr 1fr;gap:8px'>" +
      "<div><label>Name *</label><input id='hbName' value='" + esc(v('name')) + "' placeholder='e.g. Moonsteel Blade'></div>" +
      "<div><label>Type *</label><select id='hbType'>" +
      ['weapon', 'armour', 'gear', 'spell', 'feat'].map(function (t) { return "<option value='" + t + "'" + (type === t ? ' selected' : '') + ">" + t[0].toUpperCase() + t.slice(1) + "</option>"; }).join('') +
      "</select></div>" +
      "<div><label>Damage (weapons)</label><input id='hbDamage' value='" + esc(v('damage')) + "' placeholder='e.g. 1d8'></div>" +
      "<div><label>Damage type</label><input id='hbDamageType' value='" + esc(v('type')) + "' placeholder='e.g. Slashing'></div>" +
      "<div><label>Weapon kind</label><input id='hbKind' value='" + esc(v('kind') || 'Martial melee') + "' placeholder='e.g. Martial melee'></div>" +
      "<div><label>Properties</label><input id='hbProps' value='" + esc(v('props')) + "' placeholder='e.g. Finesse, light'></div>" +
      "<div><label>AC (armour, e.g. 14 + Dex (max 2))</label><input id='hbAc' value='" + esc(v('ac')) + "' placeholder='e.g. 14 + Dex (max 2)'></div>" +
      "<div><label>Armour kind</label><input id='hbArmourKind' value='" + esc(v('kind') || 'Medium') + "' placeholder='Light / Medium / Heavy / Shield'></div>" +
      "<div><label>Weight (lb)</label><input id='hbWeight' type='number' min='0' step='0.1' value='" + esc(v('weight') === '' ? '' : v('weight')) + "'></div>" +
      "<div><label>Cost</label><input id='hbCost' value='" + esc(v('cost')) + "' placeholder='e.g. 100 gp'></div>" +
      "<div><label>Spell level (0 = cantrip)</label><input id='hbLevel' type='number' min='0' max='9' value='" + esc(v('level') === '' ? '0' : v('level')) + "'></div>" +
      "<div><label>Spell school</label><input id='hbSchool' value='" + esc(v('school')) + "' placeholder='e.g. Evocation'></div>" +
      "</div>" +
      "<label class='mt'>Description</label><textarea id='hbDesc' placeholder='What it does…'>" + esc(v('description')) + "</textarea>" +
      "<div style='display:flex;gap:8px;justify-content:flex-end;margin-top:14px'><button id='hbCancel'>Cancel</button><button class='primary' id='hbSave'>" + (it ? 'Save changes' : 'Add to Reference') + "</button></div>";
  }
  function openHomebrewForm(edit) {
    var box = document.getElementById('modalBox');
    if (!box) return;
    box.className = 'modal wide';
    showModal(homebrewFormHtml(edit));
    document.getElementById('hbCancel').onclick = function () { closeModal(); };
    document.getElementById('hbSave').onclick = function () {
      var name = document.getElementById('hbName').value.trim();
      var type = document.getElementById('hbType').value;
      if (!name) { document.getElementById('hbName').focus(); return; }
      var item = { id: edit ? edit.id : undefined, name: name };
      if (type === 'weapon') {
        item.kind = document.getElementById('hbKind').value.trim() || 'Martial melee';
        item.damage = document.getElementById('hbDamage').value.trim() || '1d6';
        item.type = document.getElementById('hbDamageType').value.trim() || '';
        item.props = document.getElementById('hbProps').value.trim();
      } else if (type === 'armour') {
        item.kind = document.getElementById('hbArmourKind').value.trim() || 'Medium';
        item.ac = document.getElementById('hbAc').value.trim() || '10 + Dex';
        item.stealth = '';
        item.str = '—';
      } else if (type === 'gear') {
        item.kind = 'Gear';
      } else if (type === 'spell') {
        item.level = Math.max(0, Math.min(9, +document.getElementById('hbLevel').value || 0));
        item.school = document.getElementById('hbSchool').value.trim();
        item.description = document.getElementById('hbDesc').value.trim();
      } else if (type === 'feat') {
        item.description = document.getElementById('hbDesc').value.trim();
      }
      if (type !== 'spell' && type !== 'feat') {
        var w = document.getElementById('hbWeight').value;
        item.weight = (w === '' || w === null) ? 0 : +w;
        item.cost = document.getElementById('hbCost').value.trim();
      }
      if (typeof addHomebrewItem === 'function') addHomebrewItem(type, item);
      closeModal();
      renderReference();
      showToast('Homebrew added', name, 'Saved to Reference (' + type + ')', '');
    };
  }

  function showSpellDetail(index) {
    var box = document.getElementById('spellDetail');
    if (!box) return;
    if (String(index).indexOf('homebrew:') === 0) {
      var sp = hb('spells').filter(function (x) { return x.id === index.slice(9); })[0];
      box.innerHTML = sp
        ? "<div class='panel mt'><h2>" + esc(sp.name) + "</h2><p class='small-txt muted'>" + (sp.level === 0 ? 'Cantrip' : 'Level ' + sp.level) + ' · ' + esc(sp.school || '') + " · Homebrew</p><p>" + esc(sp.description || 'No description.') + "</p></div>"
        : "<p class='muted small-txt'>Homebrew spell not found.</p>";
      return;
    }
    if (spellDetailCache[index]) { box.innerHTML = spellDetailCache[index]; return; }
    box.innerHTML = "<p class='muted small-txt'>Loading SRD text…</p>";
    fetch(apiBase() + '/spells/' + index).then(function (r) { return r.json(); }).then(function (sp) {
      var html = "<div class='panel mt'><h2>" + esc(sp.name) + "</h2><p class='small-txt muted'>" +
        (sp.level === 0 ? 'Cantrip' : 'Level ' + sp.level) + ' · ' + esc(sp.school ? sp.school.name : '') +
        (sp.casting_time ? ' · ' + esc(sp.casting_time) : '') + (sp.range ? ' · ' + esc(sp.range) : '') +
        (sp.duration ? ' · ' + esc(sp.duration) : '') + "</p>" +
        (sp.desc ? sp.desc.map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('') : '<p class="muted">No description in the SRD entry.</p>') +
        (sp.higher_level && sp.higher_level.length ? '<p class="small-txt"><strong>At higher levels:</strong> ' + esc(sp.higher_level.join(' ')) + '</p>' : '') +
        "<p class='small-txt muted'>Source: SRD via dnd5eapi.co (" + (ruleset() === '5e2024' ? '2024' : '2014') + ").</p></div>";
      spellDetailCache[index] = html;
      box.innerHTML = html;
    }).catch(function () {
      box.innerHTML = "<p class='muted small-txt'>Could not load the SRD text (offline?). The spell is in the SRD list above; try again with a connection.</p>";
    });
  }

  function showFeatDetail(index, name) {
    var box = document.getElementById('spellDetail');
    if (!box) return;
    box.innerHTML = "<p class='muted small-txt'>Loading SRD text…</p>";
    fetch(apiBase() + '/feats/' + index).then(function (r) { return r.json(); }).then(function (f) {
      box.innerHTML = "<div class='panel mt'><h2>" + esc(f.name || name) + "</h2>" +
        (f.desc ? f.desc.map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('') : '<p class="muted">No description in the SRD entry.</p>') +
        "<p class='small-txt muted'>Source: SRD via dnd5eapi.co.</p></div>";
    }).catch(function () {
      box.innerHTML = "<p class='muted small-txt'>Could not load the SRD text (offline?).</p>";
    });
  }

  // Ruleset picker + Reference button (wired once the toolbar exists).
  function wireToolbar() {
    var pick = document.getElementById('rulesetPick');
    if (pick) {
      pick.value = ruleset();
      pick.addEventListener('change', function () {
        state.ruleset = pick.value;
        /* Intent: the ruleset change is an explicit setRuleset. */
        if (typeof recordPartyIntent === 'function') recordPartyIntent({ op: 'setRuleset', ruleset: pick.value });
        save();
        updateDatalists();
        if (document.getElementById('viewRef').style.display !== 'none') renderReference();
        showToast('Ruleset: ' + rs().label, '—', rs().note, '');
      });
    }
    var rb = document.getElementById('btnReference');
    if (rb) rb.addEventListener('click', function () { openReference('spells'); });
  }

  // Class / race suggestion lists, filtered by the active ruleset.
  function updateDatalists() {
    var r = rs();
    var dc = document.getElementById('dlClass'), dr = document.getElementById('dlRace');
    if (dc) dc.innerHTML = r.classes.map(function (c) { return '<option value="' + esc(c) + '">'; }).join('');
    if (dr) dr.innerHTML = r.races.map(function (x) { return '<option value="' + esc(x) + '">'; }).join('');
    document.querySelectorAll('input[data-f="className"]').forEach(function (i) { i.setAttribute('list', 'dlClass'); });
    document.querySelectorAll('input[data-f="race"]').forEach(function (i) { i.setAttribute('list', 'dlRace'); });
  }

  // Hook into sheet rendering so datalists apply whenever a sheet opens.
  var origRenderSheet = renderSheet;
  renderSheet = function () {
    origRenderSheet();
    updateDatalists();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { wireToolbar(); updateDatalists(); });
  } else {
    wireToolbar(); updateDatalists();
  }
  window.DND_REF = { open: openReference, ruleset: ruleset };
})();
