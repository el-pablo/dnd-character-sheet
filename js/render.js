"use strict";
/* ============ Modal ============ */
function showModal(html){$("modalBox").innerHTML=html;$("modalBg").className="modal-bg open";}
function closeModal(){$("modalBg").className="modal-bg";$("modalBox").className="modal";if(typeof spellDetailFor!=="undefined")spellDetailFor=null;if(typeof featureDetailFor!=="undefined")featureDetailFor=null;}
$("modalBg").addEventListener("click",function(e){if(e.target===$("modalBg"))closeModal();});
/* Escape closes an open modal (spell details, confirmations) — the
   same key already closes the More menu (see bindSheet). */
document.addEventListener("keydown",function(e){if(e.key==="Escape"&&$("modalBg").className.indexOf("open")>=0)closeModal();});
function confirmModal(title,body,buttons){
  var h="<h2 class='serif'>"+esc(title)+"</h2><p class='small-txt'>"+body+"</p><div style='display:flex;gap:8px;flex-wrap:wrap;margin-top:14px'>";
  buttons.forEach(function(b,i){h+="<button data-mbtn='"+i+"' class='"+(b.primary?"primary":"")+"'>"+esc(b.label)+"</button>";});
  h+="</div>"; showModal(h);
  $("modalBox").querySelectorAll("[data-mbtn]").forEach(function(el){
    el.addEventListener("click",function(){closeModal();var b=buttons[+el.getAttribute("data-mbtn")];if(b&&b.fn)b.fn();});
  });
}

/* ============ Derived stats ============ */
function skillBonus(c,key){
  var s=null; for(var i=0;i<SKILLS.length;i++)if(SKILLS[i][0]===key)s=SKILLS[i];
  var pb=profBonus(c.level); var prof=c.skills[key]||0;
  return mod(c.abilities[s[2]])+prof*pb;
}
function totalWeight(c){var t=0;c.inventory.forEach(function(i){t+=(+i.qty||0)*(+i.weight||0);});return Math.round(t*10)/10;}
function carryCap(c){return (+c.abilities.str||10)*15;}

/* ============ Roster render ============ */
/* True while the first party read from the cloud has not settled yet
   (window.__partyLoadState, set in index.html, flipped to 'ready' by
   js/cloud.js on the first successful read — or when the link has no
   store at all). While it is true, an empty local roster means "not
   loaded yet", not "no party": the roster shows a loading state
   instead of "No heroes yet", so a first paint never claims the party
   is empty when it exists on the server (29 Nov 2026 live proof: both
   browsers flashed the empty roster on first load). A stale local
   cache still renders as-is and is corrected by the adopt a moment
   later — only the empty case waits. */
function partyStillLoading() {
  try {
    if (typeof window !== 'undefined' && window.__partyLoadState) return window.__partyLoadState === 'pending';
    if (window.DND_CLOUD && window.DND_CLOUD.partyReady) return !window.DND_CLOUD.partyReady();
  } catch (e) {}
  return false;
}
function renderRoster(){
  /* Default tab title on the roster view (see renderSheet). */
  document.title="DnD Character Sheet";
  // Keep the unique-visitor count fresh when the roster renders
  // (throttled to one fetch a minute inside refreshVisitorCount).
  try { if (window.DND_VISITS) window.DND_VISITS.refresh(); } catch (e) {}
  applyFightMode();
  dmView=false;
  $("viewSheet").style.display="none"; $("viewDM").style.display="none"; $("viewRoster").style.display="";
  var el=$("viewRoster");
  if(!state.characters.length){
    if (partyStillLoading()) {
      el.innerHTML="<div class='empty'><h2 class='display'>Loading your party…</h2>"+
      "<p class='muted'>Pulling the shared party from the cloud — this usually takes a second. If it stays here, the cloud copy isn't reachable; check the sync status in the More menu.</p></div>"+
      "<section class='panel' id='sharedDiceLog'>"+(typeof sharedLogHtml==="function"?sharedLogHtml():"")+"</section>";
      return;
    }
    el.innerHTML="<div class='empty'><h2 class='display'>No heroes yet</h2>"+
    "<p class='muted'>Start a character from scratch, import a Foundry VTT export, or import a party / character JSON file someone sent you.</p>"+
    "<div style='display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:14px'>"+
    "<button class='primary' id='emptyAdd'>+ New character</button>"+
    "<button id='emptyExample'>✦ Load example character — Corvum, Tiefling Warlock 5</button>"+
    "<button id='emptyFoundry'>⬆ Import Foundry character</button>"+
    "<button id='emptyParty'>⬆ Import party file</button>"+
    "<button id='emptyDmCombat'>⚔ DM Combat</button></div>"+
    "<p class='small-txt muted mt'>In Foundry: Actors sidebar → right-click your character → Export Data gives you the .json to import.</p></div>"+
    "<section class='panel' id='sharedDiceLog'>"+(typeof sharedLogHtml==="function"?sharedLogHtml():"")+"</section>";
    $("emptyAdd").onclick=function(){addCharacter();};
    $("emptyExample").onclick=function(){loadExampleCharacter();};
    $("emptyFoundry").onclick=function(){$("fileFoundry").click();};
    $("emptyParty").onclick=function(){$("fileParty").click();};
    $("emptyDmCombat").onclick=function(){openDM();};
    return;
  }
  var h="<h1 class='display' style='font-size:26px;margin:0 0 4px'>Party Roster</h1><p class='muted' style='margin:0 0 14px'>"+state.characters.length+" character"+(state.characters.length===1?"":"s")+" · tap a card to open the full sheet</p>"+
  "<div style='display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px'><button class='primary' id='btnDmCombat'>⚔ DM Combat — run an encounter</button><span class='small-txt muted'>Foes live in the encounter only, never on a player's sheet.</span></div><div class='roster-grid'>";
  state.characters.forEach(function(c){
    var pb=profBonus(c.level);
    var hpPct=c.hp.max>0?Math.max(0,Math.min(100,Math.round(c.hp.current/c.hp.max*100))):0;
    h+="<div class='hero-card' data-open='"+c.id+"' role='button' tabindex='0' aria-label='Open "+esc(c.name)+"'>"+
      "<h3 class='serif'>"+esc(c.name)+"</h3><div class='hero-meta'>Level "+c.level+" "+esc(c.race)+" "+esc(c.className)+(c.player?" · played by "+esc(c.player):"")+"</div>"+
      "<div class='hpbar'><div class='hpfill' style='width:"+hpPct+"%'></div></div>"+
      "<div class='stat-row'><span class='stat-pill'>HP "+c.hp.current+" / "+c.hp.max+(c.hp.temp>0?" (+"+c.hp.temp+" temp)":"")+"</span>"+
      "<span class='stat-pill'>AC "+c.ac+"</span><span class='stat-pill'>Prof "+fmtMod(pb)+"</span>"+
      "<span class='stat-pill'>Passive Perc. "+(10+skillBonus(c,"prc"))+"</span></div>"+
      (c.conditions.length?"<div class='cond-tags'>"+c.conditions.map(function(x){return "<span class='cond-tag'>"+esc(x)+"</span>";}).join("")+"</div>":"")+
      "<div class='card-actions'>"+
      "<button class='small primary' data-open='"+c.id+"'>Open sheet</button>"+
      "<button class='small' data-export='"+c.id+"'>⬇ Export JSON</button>"+
      "<button class='small' data-dup='"+c.id+"'>Duplicate</button>"+
      "<button class='small danger' data-del='"+c.id+"'>Delete</button></div></div>";
  });
  h+="</div>";
  /* Shared party dice log (js/rolls.js): refreshed in place on poll. */
  h+="<section class='panel' id='sharedDiceLog'>"+(typeof sharedLogHtml==="function"?sharedLogHtml():"")+"</section>";
  el.innerHTML=h;
  $("btnDmCombat").onclick=function(){openDM();};
  el.querySelectorAll("[data-open]").forEach(function(n){n.addEventListener("click",function(e){e.stopPropagation();openSheet(n.getAttribute("data-open"));});});
  el.querySelectorAll("[data-export]").forEach(function(n){n.addEventListener("click",function(e){e.stopPropagation();exportCharacter(n.getAttribute("data-export"));});});
  el.querySelectorAll("[data-dup]").forEach(function(n){n.addEventListener("click",function(e){e.stopPropagation();duplicateCharacter(n.getAttribute("data-dup"));});});
  el.querySelectorAll("[data-del]").forEach(function(n){n.addEventListener("click",function(e){e.stopPropagation();deleteCharacter(n.getAttribute("data-del"));});});
}
function openSheet(id){state.activeId=id;save();renderSheet();window.scrollTo(0,0);}
function addCharacter(){var c=newCharacter();sectionLocks[c.id]={identity:false,abilities:false,saves:false,skills:false,spellAbility:false,attacks:false,combat:false,features:false,proficiencies:false,notes:false,spells:false,limitedFeatures:false,story:false};saveSectionLocks();state.characters.push(c);state.activeId=c.id;/* Intent (roadmap item 2): a new character is an explicit upsert. */if(typeof recordPartyIntent==='function')recordPartyIntent({op:'upsertCharacter',character:c});save();renderSheet();window.scrollTo(0,0);}
function duplicateCharacter(id){
  for(var i=0;i<state.characters.length;i++)if(state.characters[i].id===id){
    var copy=JSON.parse(JSON.stringify(state.characters[i]));copy.id=uid();copy.name=copy.name+" (copy)";copy.diceLog=[];
    state.characters.push(copy);
    /* Intent: a duplicate is a new character — an explicit upsert. */
    if(typeof recordPartyIntent==='function')recordPartyIntent({op:'upsertCharacter',character:copy});
    save();renderRoster();return;
  }
}
function deleteCharacter(id){
  var c=null;state.characters.forEach(function(x){if(x.id===id)c=x;}); if(!c)return;
  confirmModal("Delete "+c.name+"?","This removes the character from this browser. Export the JSON first if you want to keep a copy.",[
    {label:"Cancel"},
    {label:"Delete character",primary:true,fn:function(){
      /* Intent (roadmap item 2): a delete is EXPLICIT — only this
         action sends deleteCharacter. A character disappearing from
         local state any other way must never delete on the server. */
      if(typeof recordPartyIntent==='function')recordPartyIntent({op:'deleteCharacter',id:id});
      state.characters=state.characters.filter(function(x){return x.id!==id;});if(state.activeId===id)state.activeId=null;save();renderRoster();
    }}
  ]);
}
function exportCharacter(id){
  var c=null;state.characters.forEach(function(x){if(x.id===id)c=x;}); if(!c)return;
  download(slugName(c.name)+".character.json",JSON.stringify({type:"dnd-standalone-character",version:1,character:c,homebrew:homebrew},null,2));
}

/* ============ Sheet render ============ */
function field(label,path,val,type,extra){
  return "<div><label>"+label+"</label><input data-f='"+path+"' type='"+(type||"text")+"' value='"+esc(val)+"' "+(extra||"")+"></div>";
}
function numField(label,path,val,extra){return field(label,path,val,"number",extra);}
function getPath(o,p){var parts=p.split(".");var cur=o;for(var i=0;i<parts.length;i++)cur=cur[parts[i]];return cur;}
function setPath(o,p,v){var parts=p.split(".");var cur=o;for(var i=0;i<parts.length-1;i++)cur=cur[parts[i]];cur[parts[parts.length-1]]=v;}

/* ============ Sheet tabs + per-section edit locking ============ */
var SHEET_TABS=[["stats","Stats"],["combat","Combat"],["spells","Spells"],["inventory","Inventory"],["features","Features"],["log","Log"]];
var sheetTabByChar={};
var _st=lsGetJSON(STORAGE_KEYS.sheetTab);if(_st)sheetTabByChar=_st;
function getSheetTab(c){return (c&&sheetTabByChar[c.id])||"stats";}
function setSheetTab(c,tab){
  if(c)sheetTabByChar[c.id]=tab;
  lsSetJSON(STORAGE_KEYS.sheetTab,sheetTabByChar);
  document.querySelectorAll("[data-tabbtn]").forEach(function(b){
    var on=b.getAttribute("data-tabbtn")===tab;
    b.classList.toggle("on",on);b.setAttribute("aria-selected",on?"true":"false");
  });
  document.querySelectorAll("[data-tabpanel]").forEach(function(p){p.hidden=p.getAttribute("data-tabpanel")!==tab;});
  /* Do NOT scroll on a tab switch. The nav (.sheet-nav) is already
     position:sticky, so the summary bar and tab bar stay put, and the
     panels swap in place below them. The old code scrolled the page so
     the nav sat 70px from the top of the viewport on every tab click —
     about a 443px jump when the user was reading further down the
     sheet. The viewport stays exactly where it is now; if the new tab
     is shorter than the old scroll position, the browser clamps to the
     bottom of the page on its own. */
  /* The newly visible tab may hold auto-growing textareas that were
     measured at 0 height while hidden — re-measure them now. */
  fitTextareas();
}
/* Quick summary bar (sticky, under the toolbar) can be collapsed to save
   phone height; the tab bar itself always stays visible. */
var qbCollapsedStored=null;
qbCollapsedStored=lsGet(STORAGE_KEYS.quickbar);
function quickbarCollapsed(){
  if(qbCollapsedStored!==null)return qbCollapsedStored==="1";
  return (typeof window!=="undefined"&&window.innerWidth)?window.innerWidth<560:false;
}
function setQuickbarCollapsed(v){
  qbCollapsedStored=v?"1":"0";
  lsSet(STORAGE_KEYS.quickbar,qbCollapsedStored);
  var q=$("quickBar"),qc=$("quickBarCollapsed");
  if(q)q.hidden=v; if(qc)qc.hidden=!v;
}
/* Per-section edit locking. Locked = read-only display + an Edit button
   for that section only. Gameplay controls (HP, slots, Cast, conditions,
   attacks as actions, rests, dice) are never locked. Reference add/set
   actions write directly to the character and ignore locks — the add
   itself is the edit. A section starts unlocked when it is empty, or for
   a brand-new character (addCharacter seeds all sections unlocked). */
var sectionLocks={};
var _sl=lsGetJSON(STORAGE_KEYS.sectionLocks);if(_sl)sectionLocks=_sl;
function saveSectionLocks(){lsSetJSON(STORAGE_KEYS.sectionLocks,sectionLocks);}
function sectionEmpty(c,section){
  if(section==="features")return !(c.features||"").trim();
  if(section==="proficiencies")return !(c.proficiencies||"").trim();
  if(section==="notes")return !(c.notes||"").trim();
  if(section==="spells")return !c.spells.length;
  if(section==="limitedFeatures")return !(c.limitedFeatures&&c.limitedFeatures.length);
  if(section==="story")return !["appearance","traits","ideals","bonds","flaws"].some(function(k){return (c.story&&c.story[k]||"").trim();});
  if(section==="attacks")return !c.attacks.length;
  return false;
}
function isLocked(c,section){
  var m=sectionLocks[c.id];
  if(m&&m[section]!==undefined)return !!m[section];
  return !sectionEmpty(c,section);
}
function toggleLock(c,section,btn){
  var m=sectionLocks[c.id]||(sectionLocks[c.id]={});
  /* Flip the state the user sees, not the recomputed one: the button
     label ("✎ Edit" = locked, "✓ Done" = editing) is the source of
     truth. isLocked() derives "locked" from non-emptiness when there
     is no explicit entry, so after typing into a section that started
     empty it already returns true while the button still says Done —
     flipping the computed value would leave the section unlocked and
     Done would appear dead. */
  var currentlyLocked=btn?btn.textContent.indexOf("Edit")>=0:isLocked(c,section);
  m[section]=!currentlyLocked;
  saveSectionLocks();
  renderSheet();
}
function lockBtn(c,section){
  var locked=isLocked(c,section);
  return "<button class='small lock-btn' data-locktoggle='"+section+"' style='float:right'>"+(locked?"✎ Edit":"✓ Done")+"</button>";
}

/* ---- Long text fields (story details, notes, features, proficiencies) ----
   Paul: the old textareas were "just endless scrolling" — a fixed 90px
   box with the page scrolling around it, so you could never see what was
   in a field at a glance. Now, when a section is locked (the normal
   reading state), each field is a collapsed preview: the first ~3 lines,
   a character/word count, and a per-field Show more / Show less toggle
   (only shown when the text is actually longer than the preview).
   Empty fields are a single placeholder line and take up no space.
   When the section is unlocked for editing, the field is an
   auto-growing textarea (capped at 420px, then it scrolls internally).
   The preview text is truncated in the DOM, not just visually clamped,
   so a collapsed field genuinely hides the rest of the text. */
var longtextExpanded={}; /* key: charId + "|" + field key, e.g. "notes" */
function longtextFmtNum(n){return String(n).replace(/\B(?=(\d{3})+(?!\d))/g,",");}
function longtextCountText(text){
  var t=String(text||"");
  var words=t.trim()?t.trim().split(/\s+/).length:0;
  return longtextFmtNum(t.length)+" characters · "+longtextFmtNum(words)+" words";
}
/* First ~3 lines (or ~240 chars) of the text, plus whether more exists. */
function longtextPreviewOf(text){
  var t=String(text||"");
  var lines=t.split("\n"), out=[], chars=0, i;
  for(i=0;i<lines.length&&out.length<3;i++){
    var line=lines[i];
    if(chars+line.length>240&&out.length>0){
      out.push(line.slice(0,Math.max(0,240-chars)));
      chars=240; break;
    }
    out.push(line); chars+=line.length+1;
  }
  var preview=out.join("\n");
  return {text:preview, truncated:preview.length<t.length};
}
/* One long-text field. key is the data-f path ("notes", "features",
   "story.appearance", ...). lockHtml is the section's Edit/Done button
   ("" when the button lives on the panel heading instead). */
function longTextField(c,key,label,value,locked,placeholder,lockHtml){
  var text=String(value==null?"":value);
  var h="<div class='longtext-block'><label>"+label+(lockHtml||"")+"</label>";
  if(locked){
    if(!text.trim()){
      h+="<div class='longtext-empty muted small-txt'>No "+label.toLowerCase()+" written yet</div>";
    }else{
      var expanded=!!longtextExpanded[c.id+"|"+key];
      var pv=longtextPreviewOf(text);
      var showAll=expanded||!pv.truncated;
      h+="<div class='longtext-preview"+(showAll?"":" clamped")+"'"+(pv.truncated?" data-longtext-toggle='"+key+"' title='Tap to expand'":"")+">"+esc(showAll?text:pv.text)+"</div>";
      h+="<div class='longtext-meta small-txt muted'><span class='longtext-count'>"+longtextCountText(text)+"</span>";
      if(pv.truncated)h+="<button class='small' data-longtext-toggle='"+key+"'>"+(expanded?"Show less":"Show more")+"</button>";
      h+="</div>";
    }
  }else{
    h+="<textarea class='autogrow' data-f='"+key+"' placeholder='"+esc(placeholder)+"' rows='3'>"+esc(text)+"</textarea>";
    h+="<div class='longtext-meta small-txt muted'><span class='longtext-count' data-longtext-count='"+key+"'>"+longtextCountText(text)+"</span></div>";
  }
  return h+"</div>";
}
/* Grow a textarea to fit its content, capped at 420px (the CSS
   max-height); beyond that it scrolls internally. Runs on load, on
   import, on tab switch and as you type (see bindSheet). No layout
   engine (the test harness) has no scrollHeight, so estimate from the
   wrapped line count there instead. */
function fitTextarea(ta){
  if(!ta)return;
  var maxH=420;
  var sh=ta.scrollHeight||0;
  if(sh>0){
    ta.style.height="auto";
    ta.style.height=Math.min(sh,maxH)+"px";
    ta.style.overflowY=sh>maxH?"auto":"hidden";
  }else{
    var lines=String(ta.value||"").split("\n"), est=0;
    lines.forEach(function(l){est+=Math.max(1,Math.ceil(l.length/90));});
    var h=Math.max(90,Math.min(maxH,est*22+18));
    ta.style.height=h+"px";
    ta.style.overflowY=(est*22+18)>maxH?"auto":"hidden";
  }
}
function fitTextareas(){
  document.querySelectorAll("textarea.autogrow").forEach(function(ta){fitTextarea(ta);});
}

/* Party HP strip (fight mode only): one line per character in the
   party roster, in roster order, with the active character in place
   and marked — not duplicated elsewhere. The strip is the whole
   party at a glance: the quick bar's HP pill stays the active
   character's own quick link to the Combat tab. Each line shows
   current/max HP, temp HP, a mini HP bar, and the same combat states
   as the Combat tab's HP bar (Bloodied strictly under half HP, Down
   at 0 HP). Manual foes have no character and no HP, so they are
   not in the strip. Tapping a line switches to that character and
   opens their Combat tab (see bindSheet). */
function partyHpStripHtml(active){
  var rows=state.characters.map(function(ch){
    var bloodied=ch.hp.current>0&&ch.hp.max>0&&ch.hp.current<ch.hp.max/2;
    var isDown=ch.hp.current<=0;
    var pct=ch.hp.max>0?Math.max(0,Math.min(100,Math.round(ch.hp.current/ch.hp.max*100))):0;
    return "<button class='party-hp-line"+(ch.id===active.id?" party-hp-active":"")+(bloodied?" party-hp-bloodied":"")+(isDown?" party-hp-down":"")+"' data-partyhp='"+ch.id+"' title='Open "+esc(ch.name)+" — Combat tab'>"+
      "<span class='ph-name'>"+esc(ch.name)+(ch.id===active.id?" <span class='ph-you'>● You</span>":"")+"</span>"+
      "<span class='ph-hp'>"+ch.hp.current+" / "+ch.hp.max+(ch.hp.temp>0?" (+"+ch.hp.temp+" temp)":"")+"</span>"+
      "<span class='ph-bar'><span class='ph-fill"+((bloodied||isDown)?" bloodied-fill":"")+"' style='width:"+pct+"%'></span></span>"+
      (isDown?"<span class='ph-tag'>Down</span>":bloodied?"<span class='ph-tag'>⚠ Bloodied</span>":"")+"</button>";
  }).join("");
  return "<div class='party-hp-strip' id='partyHpStrip'><span class='party-hp-label'>Party HP</span>"+rows+"</div>";
}

/* ============ Inventory picker ============ */
/* Items the picker can offer, from the SRD data for the active ruleset.
   Weapons and armour come from the SRD tables (cost added in
   data/srd.js); adventuring gear and tools come from SRD_DATA.GEAR.
   The 2014 / 2024 / Essentials rulesets share these SRD equipment
   tables in this app, so the list is the same — the picker labels
   which ruleset's SRD it is showing. */
var itemPickerCat="all", itemPickerQ="";
function itemPickerSourceLabel(){
  var rs=(typeof state!=="undefined"&&state.ruleset)||"5e2014";
  if(rs==="5e2024")return "SRD 5.2 · D&D 5e 2024";
  if(rs==="essentials")return "Essentials Kit · SRD 5.1 gear";
  return "SRD 5.1 · D&D 5e 2014";
}
function itemPickerItems(cat,q){
  var D=window.SRD_DATA; if(!D)return [];
  var out=[];
  (D.WEAPONS||[]).forEach(function(w){out.push({name:w.name,cat:"weapons",detail:w.kind+" · "+w.damage+" "+w.type+(w.props?", "+w.props:""),cost:w.cost||"",weight:w.weight});});
  (D.ARMOUR||[]).forEach(function(a){out.push({name:a.name,cat:"armour",detail:a.kind+" armour · AC "+a.ac+(a.stealth?", "+a.stealth:""),cost:a.cost||"",weight:a.weight});});
  (D.GEAR||[]).forEach(function(g){out.push({name:g.name,cat:(g.kind==="Tools"?"tools":"gear"),detail:g.kind,cost:g.cost||"",weight:(g.weight==null?null:g.weight)});});
  /* Homebrew items, marked as such, alongside the SRD list. */
  getHomebrewList("weapons").forEach(function(w){out.push({name:w.name,cat:"weapons",detail:(w.kind||"Weapon")+" · "+(w.damage||"")+" "+(w.type||"")+" (Homebrew)",cost:w.cost||"",weight:w.weight,homebrew:true});});
  getHomebrewList("armour").forEach(function(a){out.push({name:a.name,cat:"armour",detail:(a.kind||"Armour")+" · AC "+(a.ac||"")+" (Homebrew)",cost:a.cost||"",weight:a.weight,homebrew:true});});
  getHomebrewList("gear").forEach(function(g){out.push({name:g.name,cat:"gear",detail:"Homebrew gear",cost:g.cost||"",weight:(g.weight==null?null:g.weight),homebrew:true});});
  if(cat&&cat!=="all")out=out.filter(function(it){return it.cat===cat;});
  if(q){var needle=String(q).toLowerCase();out=out.filter(function(it){return it.name.toLowerCase().indexOf(needle)>=0||it.detail.toLowerCase().indexOf(needle)>=0;});}
  return out;
}
function fmtPickerWeight(w){return (w==null||w==="")?"—":(w+" lb");}
function addInventoryItem(c,item){
  var before=(typeof syncClone==='function')?syncClone(c):null;
  c.inventory.push({id:uid(),name:item.name,qty:1,weight:(item.weight==null?0:+item.weight)});
  var acNote="";
  /* Armour picked here sets AC exactly as a Reference armour add does
     (Light/Medium add Dex, Heavy is flat, Shield +2) — see applyArmourAC. */
  if(item.cat==="armour"&&typeof applyArmourAC==="function"){
    var ar=null; (window.SRD_DATA.ARMOUR||[]).forEach(function(x){if(x.name===item.name)ar=x;});
    if(!ar) ar=findHomebrew("armour",item.name);
    if(ar){ applyArmourAC(c,ar); acNote=" · AC "+c.ac; }
  }
  save(); renderSheet();
  /* Intent: the inventory add — and the AC change when armour is
     added — are exactly the changed fields, taken after renderSheet
     so its recomputes are captured. */
  if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
  showToast("Added to inventory",item.name,((item.weight==null?0:+item.weight)+" lb"+(item.cost?" · "+item.cost:"")+acNote),"");
}
function renderItemPickerList(c){
  var list=$("itemPickerList"); if(!list)return;
  var items=itemPickerItems(itemPickerCat,itemPickerQ);
  if(!items.length){list.innerHTML="<p class='muted small-txt' style='margin:0'>No items match — try a different search, or add a custom item below.</p>";return;}
  list.innerHTML=items.map(function(it,i){
    return "<div class='picker-row'><div class='pname'>"+esc(it.name)+(it.homebrew?" <span class='small-txt' style='color:var(--accent)'>Homebrew</span>":"")+"<small>"+esc(it.detail)+"</small></div>"+
    "<span class='pmeta'><b>"+esc(it.cost||"")+"</b> · "+fmtPickerWeight(it.weight)+"</span>"+
    "<button class='small primary' data-pick='"+i+"'>+ Add</button></div>";
  }).join("");
  /* Re-bind the + Add buttons after every list render (the list is
     rebuilt on each search keystroke / category tap). */
  list.querySelectorAll("[data-pick]").forEach(function(btn){
    btn.addEventListener("click",function(){
      var it=items[+btn.getAttribute("data-pick")]; if(!it)return;
      addInventoryItem(c,it);
      /* Picker stays open so several items can be added in a row. */
      renderItemPickerList(c);
    });
  });
}
function openItemPicker(c){
  itemPickerCat="all"; itemPickerQ="";
  var cats=[["all","All"],["weapons","Weapons"],["armour","Armour"],["gear","Adventuring gear"],["tools","Tools"]];
  var h="<h2 class='serif'>Add to inventory</h2>"+
  "<p class='small-txt muted' style='margin:0 0 4px'>Common items from "+esc(itemPickerSourceLabel())+". Tap + Add — the item lands in your inventory with its weight pre-filled. The picker stays open so you can add several.</p>"+
  "<input id='itemPickerSearch' type='search' placeholder='Search items… e.g. rope, lantern' aria-label='Search items' style='width:100%;min-height:44px'>"+
  "<div class='picker-cats' id='itemPickerCats'>"+cats.map(function(ct){return "<button class='"+(ct[0]==="all"?"on":"")+"' data-pickcat='"+ct[0]+"'>"+ct[1]+"</button>";}).join("")+"</div>"+
  "<div class='picker-list' id='itemPickerList'></div>"+
  "<h3 class='mt'>Custom item</h3><p class='small-txt muted' style='margin:0 0 6px'>Not in the list? Add your own.</p>"+
  "<div style='display:flex;gap:8px;flex-wrap:wrap'><input id='itemPickerCustomName' placeholder='Item name' style='flex:2;min-width:140px;min-height:44px'><input id='itemPickerCustomQty' type='number' min='1' value='1' placeholder='Qty' style='max-width:70px;min-height:44px' aria-label='Quantity'><input id='itemPickerCustomWeight' type='number' min='0' step='0.1' placeholder='Weight (lb)' style='max-width:110px;min-height:44px' aria-label='Weight in lb'><button class='primary' id='itemPickerCustomAdd'>+ Add custom</button></div>"+
  "<div style='display:flex;justify-content:flex-end;margin-top:14px'><button id='itemPickerClose'>Done</button></div>";
  $("modalBox").className="modal wide";
  showModal(h);
  renderItemPickerList(c);
  $("itemPickerSearch").addEventListener("input",function(){itemPickerQ=this.value;renderItemPickerList(c);});
  $("itemPickerCats").querySelectorAll("[data-pickcat]").forEach(function(btn){
    btn.addEventListener("click",function(){
      itemPickerCat=btn.getAttribute("data-pickcat");
      $("itemPickerCats").querySelectorAll("[data-pickcat]").forEach(function(b){b.className=(b===btn?"on":"");});
      renderItemPickerList(c);
    });
  });
  $("itemPickerCustomAdd").addEventListener("click",function(){
    var name=$("itemPickerCustomName").value.trim();
    if(!name){$("itemPickerCustomName").focus();return;}
    var qty=Math.max(1,+$("itemPickerCustomQty").value||1);
    var w=Math.max(0,+$("itemPickerCustomWeight").value||0);
    var before=(typeof syncClone==='function')?syncClone(c):null;
    c.inventory.push({id:uid(),name:name,qty:qty,weight:w});
    save(); renderSheet();
    if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
    showToast("Added to inventory",name,w+" lb","");
    $("itemPickerCustomName").value="";$("itemPickerCustomQty").value="1";$("itemPickerCustomWeight").value="";
  });
  $("itemPickerClose").addEventListener("click",function(){closeModal();});
}

