"use strict";
/* ============ Sheet bindings ============ */
/* The handlers below close over the character object rendered at open
   time, but a remote adopt can swap that object for a fresh clone
   (see adoptPartyDoc in js/cloud.js — mergeParty preserves identity
   only for characters the server did not change). A handler that
   fires after such a swap must write to the LIVE object, or the text
   lands in a detached copy and is silently lost: the deferred
   re-render runs only once the deferred input commits, so the old
   input is still in the DOM when its change fires. Resolve by id at
   event time; fall back to the closed-over object when it is no
   longer in the party (e.g. it was just deleted on another browser).
   Rows are resolved the same way: every row already has an id
   (uid() at every push site — except spells added from Reference,
   which get 'sp' + Date.now().toString(36) in js/reference.js —
   rendered as data-id by js/combat.js),
   so a handler looks the row up by id in the live array instead of
   trusting its render-time index — a remote delete or reorder would
   otherwise send the edit to the wrong row, or throw when the row
   is past the end. A row with no id (created before ids existed)
   falls back to its index; a row whose id is gone was deleted on
   another browser, and the edit is dropped — with a toast for
   [data-arr] / [data-arrbool] and [data-atk], silently for the
   other click handlers. */
function liveChar(c){
  if(!c||!c.id)return c;
  if(typeof state!=="undefined"&&state.characters){
    for(var i=0;i<state.characters.length;i++)if(state.characters[i].id===c.id)return state.characters[i];
  }
  return c;
}
function rowById(arr,id,idx){
  if(!arr)return null;
  if(id){
    for(var i=0;i<arr.length;i++)if(arr[i]&&arr[i].id===id)return arr[i];
    return null;
  }
  return arr[idx]||null;
}
/* Flush a deferred sheet render now that the deferred input has
   committed (see flushSheetRender in js/cloud.js): the change
   handler is the commit point, so the stale sheet lives only until
   the edit lands, not until the next poll tick. No-ops when nothing
   is pending. */
function flushSheetRenderIfPending(){
  try { if(window.DND_SYNC&&window.DND_SYNC.flushSheetRender)window.DND_SYNC.flushSheetRender(); } catch(e) {}
}
function bindSheet(c){
  var root=$("viewSheet");
  root.querySelectorAll("[data-f]").forEach(function(inp){
    inp.addEventListener("change",function(){
      c=liveChar(c);
      var path=inp.getAttribute("data-f");
      var val=inp.type==="checkbox"?inp.checked:(inp.type==="number"?+inp.value||0:inp.value);
      if(path==="level")val=Math.max(1,Math.min(20,+val||1));
      var before=(typeof syncClone==='function')?syncClone(c):null;
      setPath(c,path,val);
      /* A hand-edited AC is the player's own number: stop recomputing
         it from armour when Dex changes. Adding armour again later
         re-establishes the auto tracking. */
      if(path==="ac") c.autoAC={armour:"",shield:false};
      save();
      if(["level","name","className","race"].indexOf(path)>=0||path.indexOf("abilities.")===0||path==="hitDice.die"||path.indexOf("hp.")===0)renderSheet();
      /* Intent (roadmap item 2): record updateCharacter with exactly
         the changed fields, AFTER renderSheet() so the recomputes it
         runs (auto attacks, auto AC, inventory weights) are captured.
         A typed-in HP number is a whole-hp SET, never an adjustHp. */
      if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,path.indexOf("hp.")===0);
      /* HP edits (including typing a number straight into the Current /
         Max / Temp HP fields) re-render, so the party HP strip in fight
         mode updates live without a reload or a tab switch. The change
         event fires on blur/Enter, not on every keystroke, so typing
         is not interrupted by the re-render. */
      flushSheetRenderIfPending();
    });
  });
  root.querySelectorAll("[data-arr]").forEach(function(inp){
    inp.addEventListener("change",function(){
      c=liveChar(c);
      var before=(typeof syncClone==='function')?syncClone(c):null;
      var arr=c[inp.getAttribute("data-arr")];
      var item=rowById(arr,inp.getAttribute("data-id"),+inp.getAttribute("data-i"));
      if(!item){
        /* The row was removed on another browser while this input
           was focused: the edit has nowhere to go. Drop it with a
           toast; the flush below re-renders the sheet without it. */
        try{showToast("Row removed","—","That row was removed on another browser, so this edit was dropped.","");}catch(e){}
        flushSheetRenderIfPending();
        return;
      }
      item[inp.getAttribute("data-k")]=inp.type==="number"?+inp.value||0:inp.value;
      /* A hand-edited attack bonus is the player's own number: stop
         auto-recalculating it from proficiency + ability. */
      if(inp.getAttribute("data-arr")==="attacks"&&inp.getAttribute("data-k")==="bonus") item.autoBonus=false;
      save();
      if(inp.getAttribute("data-arr")==="inventory")renderSheet();
      if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
      flushSheetRenderIfPending();
    });
  });
  root.querySelectorAll("[data-arrbool]").forEach(function(inp){
    inp.addEventListener("change",function(){
      c=liveChar(c);
      var before=(typeof syncClone==='function')?syncClone(c):null;
      var arr=c[inp.getAttribute("data-arrbool")];
      var item=rowById(arr,inp.getAttribute("data-id"),+inp.getAttribute("data-i"));
      if(!item){
        try{showToast("Row removed","—","That row was removed on another browser, so this edit was dropped.","");}catch(e){}
        flushSheetRenderIfPending();
        return;
      }
      item[inp.getAttribute("data-k")]=inp.checked; save();
      if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
      flushSheetRenderIfPending();
    });
  });
  function on(sel,fn){root.querySelectorAll(sel).forEach(function(n){n.addEventListener("click",function(){fn(n);});});}
  on("[data-roll-ability]",function(n){c=liveChar(c);var k=n.getAttribute("data-roll-ability");rollCheck(c,ABILITY_FULL[k]+" check",[{label:ABIL_SHORT[k],value:mod(c.abilities[k])}]);});
  on("[data-roll-save]",function(n){c=liveChar(c);var k=n.getAttribute("data-roll-save");var parts=[{label:ABIL_SHORT[k],value:mod(c.abilities[k])}];if(c.saveProf[k])parts.push({label:"Proficiency",value:profBonus(c.level)});rollCheck(c,ABILITY_FULL[k]+" save",parts);});
  on("[data-roll-skill]",function(n){c=liveChar(c);var k=n.getAttribute("data-roll-skill");var nm=k,ab="str";SKILLS.forEach(function(s){if(s[0]===k){nm=s[1];ab=s[2];}});var parts=[{label:ABIL_SHORT[ab],value:mod(c.abilities[ab])}];var prof=c.skills[k]||0;if(prof===1)parts.push({label:"Proficiency",value:profBonus(c.level)});else if(prof===2)parts.push({label:"Expertise",value:2*profBonus(c.level)});rollCheck(c,nm,parts);});
  on("[data-saveprof]",function(n){c=liveChar(c);var before=(typeof syncClone==='function')?syncClone(c):null;var k=n.getAttribute("data-saveprof");c.saveProf[k]=!c.saveProf[k];save();renderSheet();if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);});
  on("[data-skillprof]",function(n){c=liveChar(c);var before=(typeof syncClone==='function')?syncClone(c):null;var k=n.getAttribute("data-skillprof");c.skills[k]=((c.skills[k]||0)+1)%3;save();renderSheet();if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);});
  on("[data-die]",function(n){c=liveChar(c);var d=+n.getAttribute("data-die");var r=rollDie(d);var kind=d===20&&r===20?"crit":d===20&&r===1?"fumble":"";logRoll(c,"d"+d+" roll",r,"Rolled "+r+" on a d"+d,kind);save();renderSheetLogOnly();});
  on("[data-cond]",function(n){c=liveChar(c);var before=(typeof syncClone==='function')?syncClone(c):null;var x=n.getAttribute("data-cond");var i=c.conditions.indexOf(x);if(i>=0)c.conditions.splice(i,1);else c.conditions.push(x);save();renderSheet();if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);});
  on("[data-ds]",function(n){
    c=liveChar(c);
    var kind=n.getAttribute("data-ds"),idx=+n.getAttribute("data-dsi");
    var before=(typeof syncClone==='function')?syncClone(c):null;
    c.deathSaves[kind]=(c.deathSaves[kind]===idx+1)?idx:idx+1; save(); renderSheet();
    if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
  });
  on("[data-slot]",function(n){
    c=liveChar(c);
    var lvl=+n.getAttribute("data-slot"),idx=+n.getAttribute("data-sloti");
    var before=(typeof syncClone==='function')?syncClone(c):null;
    /* One tap toggles exactly one slot (D&D Beyond semantics: each
       pip is one slot). A used pip recovers one; an available pip
       spends one. The old set-to-idx logic recovered every spent
       slot from the tapped pip onward (tap the first ✕ with two
       spent and both came back — live on staging, 4 Dec 2026) and
       spent up to the tapped pip. Clamp to the live max: a pip
       rendered before a remote max change could otherwise push
       used past max. */
    var used=+c.spellSlots[lvl].used||0, max=+c.spellSlots[lvl].max||0;
    c.spellSlots[lvl].used=(idx<used)?Math.max(0,used-1):Math.min(max,used+1); save(); renderSheet();
    if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
  });
  on("[data-slotadj]",function(n){c=liveChar(c);var before=(typeof syncClone==='function')?syncClone(c):null;var p=n.getAttribute("data-slotadj").split("|");var lvl=+p[0];c.spellSlots[lvl].max=Math.max(0,Math.min(12,c.spellSlots[lvl].max+(+p[1])));if(c.spellSlots[lvl].used>c.spellSlots[lvl].max)c.spellSlots[lvl].used=c.spellSlots[lvl].max;save();renderSheet();if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);});
  on("[data-featureuse]",function(n){
    c=liveChar(c);
    var f=rowById(c.limitedFeatures,n.getAttribute("data-id"),+n.getAttribute("data-featureuse")); if(!f)return;
    var left=Math.max(0,(+f.max||0)-(+f.used||0));
    if(left<=0){showToast(f.name,"No uses left","All "+(+f.max||0)+" uses spent — rest to recover","");return;}
    var before=(typeof syncClone==='function')?syncClone(c):null;
    f.used=(+f.used||0)+1; save();
    showToast(f.name+" used",(Math.max(0,(+f.max||0)-f.used))+" / "+(+f.max||0)+" left","Used 1 of "+(+f.max||0)+" ("+(f.recharge==="short"?"short rest":f.recharge==="long"?"long rest":"no recharge")+")","");
    renderSheet();
    if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
  });
  on("[data-featurerestore]",function(n){
    c=liveChar(c);
    var f=rowById(c.limitedFeatures,n.getAttribute("data-id"),+n.getAttribute("data-featurerestore")); if(!f)return;
    if((+f.used||0)<=0)return;
    var before=(typeof syncClone==='function')?syncClone(c):null;
    f.used=(+f.used||0)-1; save(); renderSheet();
    if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
  });
  /* Edit remaining uses (issue #21, 13 Dec 2026): the Uses-left input
     only renders with the section unlocked. The change event fires on
     blur/Enter, not on every keystroke, so typing is not interrupted
     by the re-render. Empty or non-numeric input re-renders without
     changing anything; out-of-range input clamps to 0..max. */
  root.querySelectorAll("[data-featureusesleft]").forEach(function(inp){
    inp.addEventListener("change",function(){
      c=liveChar(c);
      var f=rowById(c.limitedFeatures,inp.getAttribute("data-id"),+inp.getAttribute("data-featureusesleft")); if(!f)return;
      var raw=String(inp.value==null?"":inp.value).trim();
      if(raw===""){renderSheet();return;}
      var typed=Math.floor(+raw);
      if(isNaN(typed)){renderSheet();return;}
      var max=+f.max||0;
      var left=Math.max(0,Math.min(max,typed));
      var before=(typeof syncClone==='function')?syncClone(c):null;
      f.used=max-left; save(); renderSheet();
      if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
      flushSheetRenderIfPending();
    });
  });
  on("[data-featuredel]",function(n){c=liveChar(c);var before=(typeof syncClone==='function')?syncClone(c):null;var f=rowById(c.limitedFeatures,n.getAttribute("data-id"),+n.getAttribute("data-featuredel"));if(!f)return;c.limitedFeatures.splice(c.limitedFeatures.indexOf(f),1);save();renderSheet();if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);});
  var fpAdd=$("featurePresetAdd"); if(fpAdd)fpAdd.onclick=function(){
    c=liveChar(c);
    var sel=$("featurePreset"); if(!sel)return;
    var pr=null; FEATURE_PRESETS.forEach(function(p){if(p.name===sel.value)pr=p;});
    if(!pr)return;
    var before=(typeof syncClone==='function')?syncClone(c):null;
    var f=addLimitedFeature(c,pr.name,presetMaxFor(pr,c),pr.recharge);
    save(); renderSheet();
    if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
    showToast("Feature added",f.name,f.max+" uses, "+(f.recharge==="short"?"short rest":"long rest")+" recharge","");
  };
  var fmAdd=$("featureManualAdd"); if(fmAdd)fmAdd.onclick=function(){
    c=liveChar(c);
    var nameEl=$("featureManualName"); var name=nameEl?String(nameEl.value||"").trim():"";
    if(!name){if(nameEl)nameEl.focus();return;}
    var mx=Math.max(1,+$("featureManualMax").value||1);
    var rc=$("featureManualRecharge")?$("featureManualRecharge").value:"long";
    var before=(typeof syncClone==='function')?syncClone(c):null;
    addLimitedFeature(c,name,mx,rc); save(); renderSheet();
    if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
    showToast("Feature added",name,mx+" uses, "+(rc==="short"?"short rest":rc==="long"?"long rest":"no recharge")+"","");
  };
  /* Rows are resolved by id (see rowById above): a remote delete or
     reorder between render and click must not roll, cast or delete
     the wrong row. A missing row was deleted on another browser —
     drop the click with a toast. */
  on("[data-atk]",function(n){c=liveChar(c);var a=rowById(c.attacks,n.getAttribute("data-id"),+n.getAttribute("data-atk"));if(!a){try{showToast("Attack removed","—","That attack was removed on another browser.","");}catch(e){}return;}rollCheck(c,a.name+" attack",attackParts(c,a));});
  on("[data-dmg]",function(n){c=liveChar(c);var a=rowById(c.attacks,n.getAttribute("data-id"),+n.getAttribute("data-dmg"));if(!a)return;rollDamage(c,a,false);});
  on("[data-critdmg]",function(n){c=liveChar(c);var a=rowById(c.attacks,n.getAttribute("data-id"),+n.getAttribute("data-critdmg"));if(!a)return;rollDamage(c,a,true);});
  on("[data-delatk]",function(n){c=liveChar(c);var before=(typeof syncClone==='function')?syncClone(c):null;var a=rowById(c.attacks,n.getAttribute("data-id"),+n.getAttribute("data-delatk"));if(!a)return;c.attacks.splice(c.attacks.indexOf(a),1);save();renderSheet();if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);});
  /* The cast-at-level select sits beside each leveled spell's Cast
     button (upcasting, 4 Dec 2026); the cast spends a slot of the
     CHOSEN level. The select is found by spell id, not index, so a
     remote reorder between render and click cannot pick the wrong
     row's level. A missing / stale select (or a cantrip, which has
     none) falls back to the spell's own level. */
  on("[data-cast]",function(n){c=liveChar(c);var sp=rowById(c.spells,n.getAttribute("data-id"),+n.getAttribute("data-cast"));if(!sp)return;var idx=c.spells.indexOf(sp);var lvl=+sp.level;var sel=document.querySelector("[data-castlevel][data-id='"+sp.id+"']");if(sel){var v=+sel.value;if(v>=+sp.level&&v<=9)lvl=v;}castSpell(c,idx,lvl);});
  /* Spell details popup (4 Dec 2026). */
  on("[data-spelldetails]",function(n){c=liveChar(c);var sp=rowById(c.spells,n.getAttribute("data-id"),+n.getAttribute("data-spelldetails"));if(!sp)return;openSpellDetail(c,sp);});
  /* Feature details popup (issue #22, 13 Dec 2026). */
  on("[data-featuredetails]",function(n){c=liveChar(c);var f=rowById(c.limitedFeatures,n.getAttribute("data-id"),+n.getAttribute("data-featuredetails"));if(!f)return;openFeatureDetail(c,f);});
  on("[data-delspell]",function(n){c=liveChar(c);var before=(typeof syncClone==='function')?syncClone(c):null;var sp=rowById(c.spells,n.getAttribute("data-id"),+n.getAttribute("data-delspell"));if(!sp)return;c.spells.splice(c.spells.indexOf(sp),1);save();renderSheet();if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);});
  on("[data-delitem]",function(n){c=liveChar(c);var before=(typeof syncClone==='function')?syncClone(c):null;var it=rowById(c.inventory,n.getAttribute("data-id"),+n.getAttribute("data-delitem"));if(!it)return;c.inventory.splice(c.inventory.indexOf(it),1);save();renderSheet();if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);});
  var initEl=root.querySelector("[data-roll-init]"); if(initEl)initEl.addEventListener("click",function(){rollInitiative(liveChar(c));});
  /* Fight mode + initiative tracker. shFight / qbFight only flip the
     theme (and open Combat); rolling the party's initiative is the
     Start combat button's job, so flipping the theme never re-rolls
     anything. */
  var shI=$("shInit"); if(shI)shI.onclick=function(){rollInitiative(liveChar(c));};
  var qbI=$("qbInit"); if(qbI)qbI.onclick=function(){rollInitiative(liveChar(c));};
  function toggleFight(){
    if(fightMode){combatEnd();return;}
    setFightMode(true);
    setSheetTab(c,"combat"); renderSheet();
  }
  var shF=$("shFight"); if(shF)shF.onclick=function(){toggleFight();};
  var qbF=$("qbFight"); if(qbF)qbF.onclick=function(){toggleFight();};
  var cs=$("combatStart"); if(cs)cs.onclick=function(){combatStart();};
  var irn=$("initRollNow"); if(irn)irn.onclick=function(){rollInitiative(liveChar(c));};
  var cri=$("combatRollInit"); if(cri)cri.onclick=function(){rollInitiative(liveChar(c));};
  var ce=$("combatEnd"); if(ce)ce.onclick=function(){combatEnd();};
  var cet=$("combatEndTurn"); if(cet)cet.onclick=function(){combatNext();};
  var cra=$("combatRollAll"); if(cra)cra.onclick=function(){combatRollAll();renderSheet();};
  /* No foe form on a player sheet any more: foes are added only in
     the DM Combat view (see renderDM / combatAddManual). */
  on("[data-combat-reroll]",function(n){combatReroll(n.getAttribute("data-combat-reroll"));});
  $("shBack").onclick=function(){state.activeId=null;save();renderRoster();};
  $("shExport").onclick=function(){exportCharacter(c.id);};
  $("shFoundry").onclick=function(){$("fileFoundrySheet").click();};
  function hpChange(amtEl,heal){
    /* Resolve the live character first: the HP shown on screen may
       be stale (a remote adopt deferred while the player was
       typing), and an adjustHp delta applied to a detached copy
       would be lost — or, worse, the flush would carry the stale
       local HP as the new value. */
    c=liveChar(c);
    var amt=Math.max(0,+(amtEl.value)||0); if(!amt)return;
    var before=c.hp.current;
    if(heal){ c.hp.current=Math.min(c.hp.max,c.hp.current+amt); if(c.hp.current>0)c.deathSaves={succ:0,fail:0}; }
    else { var temp=c.hp.temp||0; var absorbed=Math.min(temp,amt); c.hp.temp=temp-absorbed; c.hp.current=Math.max(0,c.hp.current-(amt-absorbed)); }
    /* Dropping to 0 HP is a moment: log it, so the dice log (and the
       death-save box in fight mode) tell the story. */
    if(!heal&&before>0&&c.hp.current===0)logRoll(c,c.name+" drops to 0 HP",0,"Unconscious — death saves begin","");
    /* Intent (roadmap item 2): the delta is the ACTION amount, not
       the local HP change — a heal at full HP still records +amt, so
       a concurrent damage on another browser does not lose it. The
       drop entry (logged above) precedes the hp op, which is what
       the server's drop-entry guard expects. A heal from 0 clears
       the death saves on the server via adjustHp itself. */
    if(typeof recordPartyIntent==='function')recordPartyIntent({op:'adjustHp',id:c.id,delta:heal?amt:-amt});
    save(); renderSheet();
  }
  $("hpDamage").onclick=function(){hpChange($("hpAmt"),false);};
  $("hpHeal").onclick=function(){hpChange($("hpAmt"),true);};
  var hdC=$("hpDamageC"); if(hdC)hdC.onclick=function(){hpChange($("hpAmtC"),false);};
  var hhC=$("hpHealC"); if(hhC)hhC.onclick=function(){hpChange($("hpAmtC"),true);};
  $("rollDeath").onclick=function(){
    c=liveChar(c);
    var before=(typeof syncClone==='function')?syncClone(c):null;
    var r=rollDie(20);
    if(r===20){c.hp.current=1;c.deathSaves={succ:0,fail:0};logRoll(c,"Death save",r,"Natural 20 — back up with 1 HP!","crit");}
    else if(r===1){c.deathSaves.fail=Math.min(3,c.deathSaves.fail+2);logRoll(c,"Death save",r,"Natural 1 — two failures","fumble");}
    else if(r>=10){c.deathSaves.succ=Math.min(3,c.deathSaves.succ+1);logRoll(c,"Death save",r,"Success ("+c.deathSaves.succ+"/3)","");}
    else{c.deathSaves.fail=Math.min(3,c.deathSaves.fail+1);logRoll(c,"Death save",r,"Failure ("+c.deathSaves.fail+"/3)","");}
    /* Intent: the roll itself is logged by logRoll (appendRoll). A
       natural 20 is a heal back to 1 HP — an adjustHp(+1); the
       server clears the death saves. Any other result only moves
       the death-save pips, recorded as exactly the changed fields. */
    if(r===20){if(typeof recordPartyIntent==='function')recordPartyIntent({op:'adjustHp',id:c.id,delta:1});}
    else if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
    save(); renderSheet();
  };
  $("shShort").onclick=function(){shortRest(liveChar(c));};
  $("shLong").onclick=function(){longRest(liveChar(c));};
  var aa=$("addAttack"); if(aa)aa.onclick=function(){c=liveChar(c);var before=(typeof syncClone==='function')?syncClone(c):null;c.attacks.push({id:uid(),name:"New weapon",bonus:0,damage:"1d6",damageType:"",notes:""});save();renderSheet();if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);};
  var as=$("addSpell"); if(as)as.onclick=function(){c=liveChar(c);var before=(typeof syncClone==='function')?syncClone(c):null;c.spells.push({id:uid(),name:"New spell",level:1,prepared:false,notes:""});save();renderSheet();if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);};
  /* Prepared-only spells filter (issue #25): a per-browser view
     toggle — flipping it only re-renders the sheet, it never saves
     or records anything, so no intent and no rev. */
  var spf=$("spellPreparedOnly"); if(spf)spf.addEventListener("change",function(){spellsPreparedOnly=spf.checked;renderSheet();});
  $("addItem").onclick=function(){openItemPicker(liveChar(c));};
  var cl=$("clearLog"); if(cl)cl.onclick=function(){c=liveChar(c);c.diceLog=[];if(typeof recordPartyIntent==='function')recordPartyIntent({op:'clearDiceLog',id:c.id});save();renderSheet();};
  on("[data-tabbtn]",function(n){setSheetTab(c,n.getAttribute("data-tabbtn"));});
  on("[data-locktoggle]",function(n){toggleLock(liveChar(c),n.getAttribute("data-locktoggle"),n);});
  /* Long text preview toggle: per-field Show more / Show less. The
     expanded state lives in longtextExpanded and survives re-renders;
     renderSheet() does not scroll, so toggling never moves the page. */
  on("[data-longtext-toggle]",function(n){
    var k=n.getAttribute("data-longtext-toggle");
    longtextExpanded[c.id+"|"+k]=!longtextExpanded[c.id+"|"+k];
    renderSheet();
  });
  /* Auto-grow textareas: re-measure as you type, and keep the
     character/word count under the field live. Saving still happens
     on change, exactly as before. */
  root.querySelectorAll("textarea.autogrow").forEach(function(ta){
    ta.addEventListener("input",function(){
      fitTextarea(ta);
      var cnt=root.querySelector("[data-longtext-count='"+ta.getAttribute("data-f")+"']");
      if(cnt)cnt.textContent=longtextCountText(ta.value);
    });
  });
  fitTextareas();
  var qbH=$("qbHide"); if(qbH)qbH.onclick=function(){setQuickbarCollapsed(true);};
  var qbS=$("qbShow"); if(qbS)qbS.onclick=function(){setQuickbarCollapsed(false);};
  var qbHp=$("qbHp"); if(qbHp)qbHp.onclick=function(){setSheetTab(liveChar(c),"combat");};
  /* Party HP strip (fight mode only): tapping a line switches to that
     character and opens their Combat tab. Switching characters is
     navigation to a new view, so scrolling to the top is intended
     here (unlike a tab switch, which must never scroll). */
  on("[data-partyhp]",function(n){
    var id=n.getAttribute("data-partyhp");
    var ch=null; state.characters.forEach(function(x){if(x.id===id)ch=x;});
    if(!ch)return;
    state.activeId=ch.id; save(); setSheetTab(ch,"combat"); renderSheet(); window.scrollTo(0,0);
  });
  var qbSh=$("qbShort"); if(qbSh)qbSh.onclick=function(){shortRest(c);};
  var qbLo=$("qbLong"); if(qbLo)qbLo.onclick=function(){longRest(c);};
}
function rollDamage(c,a,crit){
  var p=parseDice(a.damage);
  if(!p){showToast(a.name+" damage","—","Couldn't parse damage \""+a.damage+"\" — use e.g. 1d8+3","");return;}
  /* Safety net: a bare damage string ("1d8") carries no ability modifier.
     Weapon damage in 5e is dice + the ability modifier used for the
     attack, so a legacy / hand-entered weapon attack rolls 1d8+mod, not
     just 1d8. Never double-add: only when the string has no explicit
     modifier, and only for attacks with dice (a flat "1" stays 1).
     Spell attacks (cantrips etc.) are not weapons: their damage does not
     add an ability modifier, so the net only applies to attacks that are
     SRD weapons by name, using the same ability the attack bonus uses. */
  if(p.bonus===0 && p.count>0 && window.SRD_DATA){
    var ws=window.SRD_DATA.WEAPONS||[];
    for(var wi=0;wi<ws.length;wi++){
      if(ws[wi].name===a.name){
        var dmgAbility=a.ability||weaponAbilityKey(c,ws[wi]);
        if(dmgAbility && c.abilities && c.abilities[dmgAbility]!==undefined) p.bonus=mod(c.abilities[dmgAbility]);
        break;
      }
    }
  }
  var count=crit?p.count*2:p.count;
  var rolls=[],total=p.bonus;
  for(var i=0;i<count;i++){var r=rollDie(p.sides);rolls.push(r);total+=r;}
  var detail=damageDetail(p,rolls,damageParts(c,a,p.bonus),total,crit,a.damageType);
  logRoll(c,a.name+(crit?" crit damage":" damage"),total,detail,crit?"crit":""); save(); renderSheetLogOnly();
}
/* Attack with crit handling: wrap rollCheck for attacks */
function castSpell(c,i,castLevel){
  var sp=c.spells[i]; if(!sp)return;
  if(+sp.level===0){logRoll(c,sp.name+" (cantrip)","—","Cast — no slot needed","");save();renderSheetLogOnly();return;}
  /* Upcasting (4 Dec 2026): cast at the chosen level, spending a
     slot of that level. Clamped to the spell's own level at the low
     end and 9 at the high end; a caller passing nothing casts at
     the spell's level, as before. */
  var lvl=+castLevel||+sp.level;
  if(lvl<+sp.level)lvl=+sp.level; if(lvl>9)lvl=9;
  var slot=c.spellSlots[lvl];
  if(!slot||slot.max===0||slot.used>=slot.max){
    showToast(sp.name,"No slot","No level "+lvl+" spell slots available — long rest to recover","");return;
  }
  var beforeCast=(typeof syncClone==='function')?syncClone(c):null;
  slot.used++;
  /* Intent: the slot spend is recorded before the cast is logged,
     so the flush sends [updateCharacter {spellSlots}, appendRoll]
     in action order. */
  if(beforeCast&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,beforeCast,c,false);
  logRoll(c,sp.name,"Cast",(lvl>+sp.level?"Cast at level "+lvl+" — ":"")+"Spent a level "+lvl+" slot ("+(slot.max-slot.used)+" left)","");
  save(); renderSheet();
}
/* Pact Magic (5e 2014): a Warlock regains all expended pact slots on a
   short rest. Other classes regain slots only on a long rest. */
function isWarlock(c){return /warlock/i.test(String(c.className||""));}
function restorePactSlots(c){for(var i=1;i<=9;i++)if(c.spellSlots[i])c.spellSlots[i].used=0;}
function pactSlotsUsed(c){var n=0;for(var i=1;i<=9;i++)if(c.spellSlots[i])n+=+c.spellSlots[i].used||0;return n;}
/* ---- Limited-use features (Rage, Bladesong, ...) ---- */
var FEATURE_PRESETS=[
 {name:"Rage",recharge:"long",maxFor:function(c){var l=+c.level||1;return l>=17?6:l>=12?5:l>=6?4:l>=3?3:2;}},
 {name:"Bladesong",recharge:"long",maxFor:function(c){return Math.max(1,profBonus(c.level));}},
 {name:"Bardic Inspiration",recharge:"long",maxFor:function(c){return Math.max(1,mod(c.abilities.cha));}},
 {name:"Channel Divinity",recharge:"short",maxFor:function(c){var l=+c.level||1;return l>=18?3:l>=6?2:1;}},
 {name:"Wild Shape",recharge:"short",maxFor:function(c){return 2;}},
 {name:"Action Surge",recharge:"short",maxFor:function(c){return (+c.level||1)>=17?2:1;}},
 {name:"Second Wind",recharge:"short",maxFor:function(c){return 1;}},
 {name:"Ki points",recharge:"short",maxFor:function(c){return Math.max(1,+c.level||1);}},
 {name:"Sorcery points",recharge:"long",maxFor:function(c){return Math.max(1,+c.level||1);}},
 {name:"Lay on Hands",recharge:"long",maxFor:function(c){return Math.max(0,(+c.level||1)*5);}}
];
function presetMaxFor(preset,c){return preset.maxFor?+preset.maxFor(c)||0:0;}
function addLimitedFeature(c,name,max,recharge,description){
  if(!c.limitedFeatures)c.limitedFeatures=[];
  var ex=null;c.limitedFeatures.forEach(function(f){if(f.name===name)ex=f;});
  /* A re-import fills an empty description from the feat, but never
     overwrites one the player wrote (issue #22). */
  if(ex){ex.max=Math.max(0,+max||0);ex.recharge=recharge||"long";if(!ex.description&&description)ex.description=description;return ex;}
  var f={id:uid(),name:name,max:Math.max(0,+max||0),used:0,recharge:recharge||"long",description:description||""};
  c.limitedFeatures.push(f); return f;
}
/* A short rest restores short-rest features; a long rest restores both
   short- and long-rest features. "none" never auto-restores. */
function restoreFeatureUses(c,kind){
  if(!c.limitedFeatures)return;
  c.limitedFeatures.forEach(function(f){
    if(f.recharge===kind||kind==="long")f.used=0;
  });
}
function shortRest(c){
  var avail=c.hitDice.total-c.hitDice.used;
  var before=(typeof syncClone==='function')?syncClone(c):null;
  if(c.hp.current>=c.hp.max){
    var hadShort=false;
    if(c.limitedFeatures)c.limitedFeatures.forEach(function(f){if(f.recharge==="short"&&f.used>0)hadShort=true;});
    restoreFeatureUses(c,"short");
    if(isWarlock(c)&&pactSlotsUsed(c)>0){
      restorePactSlots(c);
      logRoll(c,"Short rest","Pact slots recovered","Already at full HP — Pact Magic slots recovered on a short rest"+(hadShort?" — short-rest features recovered":""),"");
      if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);
      save(); renderSheet(); return;
    }
    if(hadShort){logRoll(c,"Short rest","Short-rest features recovered","Already at full HP — short-rest features recovered","");if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,false);save();renderSheet();return;}
    showToast("Short rest","—","Already at full HP","");return;
  }
  if(avail<=0){showToast("Short rest","—","No hit dice left to spend","");return;}
  confirmModal("Short rest","Spend one hit die (d"+c.hitDice.die+" + CON "+fmtMod(mod(c.abilities.con))+") to recover HP? You have "+avail+" hit dice left.",[
    {label:"Not now"},
    {label:"Spend a hit die",primary:true,fn:function(){
      /* The callback runs later, after the user confirms: take its
         own snapshot here, at the moment the action happens. */
      var beforeRest=(typeof syncClone==='function')?syncClone(c):null;
      var r=rollDie(+c.hitDice.die); var heal=Math.max(0,r+mod(c.abilities.con));
      c.hitDice.used++; var before=c.hp.current; c.hp.current=Math.min(c.hp.max,c.hp.current+heal);
      var pactNote="";
      var hadShortUsed=c.limitedFeatures&&c.limitedFeatures.some(function(f){return f.recharge==="short"&&(+f.used||0)>0;});
      restoreFeatureUses(c,"short");
      if(isWarlock(c)&&pactSlotsUsed(c)>0){restorePactSlots(c);pactNote=" — pact slots recovered";}
      if(hadShortUsed)pactNote+=" — short-rest features recovered";
      logRoll(c,"Short rest — hit die",c.hp.current-before,"Rolled "+r+" + CON "+fmtMod(mod(c.abilities.con))+" → healed "+(c.hp.current-before)+" HP"+pactNote,"");
      /* Intent: the heal is the ROLLED amount (the server caps it at
         max — a rebase between record and flush must not lose the
         heal). The hit-die / slot / feature changes are exactly the
         changed fields; hp is not in the field set. */
      if(typeof recordPartyIntent==='function')recordPartyIntent({op:'adjustHp',id:c.id,delta:heal});
      if(beforeRest&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,beforeRest,c,false);
      save(); renderSheet();
    }}
  ]);
}
function longRest(c){
  var before=(typeof syncClone==='function')?syncClone(c):null;
  c.hp.current=c.hp.max; c.hp.temp=0; c.deathSaves={succ:0,fail:0};
  for(var i=1;i<=9;i++)c.spellSlots[i].used=0;
  restoreFeatureUses(c,"long");
  var regain=Math.max(1,Math.floor(c.hitDice.total/2));
  c.hitDice.used=Math.max(0,c.hitDice.used-regain);
  if(c.conditions.indexOf("Exhaustion")>=0){/* exhaustion drops by 1 level — tracked as a single tag, leave note in log */}
  logRoll(c,"Long rest","Full HP","HP restored, spell slots recovered, regained "+regain+" hit dice","");
  /* Intent: a long rest is a whole-hp SET (hp back to max) plus the
     slot / hit-die / feature / death-save changes — one
     updateCharacter with exactly the changed fields, hp included. */
  if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(c.id,before,c,true);
  save(); renderSheet();
}

/* ============ File import handling ============ */
function readJsonFile(file,fn){
  var reader=new FileReader();
  reader.onload=function(){try{fn(JSON.parse(reader.result));}catch(e){showToast("Import failed","—","That file isn't valid JSON","");}};
  reader.onerror=function(){showToast("Import failed","—","Couldn't read that file","");};
  reader.readAsText(file);
}
function importCharacters(list,sourceLabel){
  if(!list.length){showToast("Import","—","No characters found in that file","");return;}
  confirmModal("Import "+list.length+" character"+(list.length===1?"":"s")+"?","From "+sourceLabel+". Add them to this party, or replace the whole roster?",[
    {label:"Cancel"},
    {label:"Replace party",fn:function(){
      /* Intent (roadmap item 2): a replace is explicit — a
         deleteCharacter for each old character NOT in the new list
         (an id in both gets only the upsert, never a
         delete-then-upsert, which the server would reject as
         tombstoned), and an upsertCharacter for each new character. */
      if(typeof recordPartyIntent==='function'){
        var newIds={}; list.forEach(function(nc){newIds[nc.id]=true;});
        var oldIds={}; state.characters.forEach(function(oc){oldIds[oc.id]=true;});
        state.characters.forEach(function(oc){if(!newIds[oc.id])recordPartyIntent({op:'deleteCharacter',id:oc.id});});
        /* An upsert whose id was already in the roster is a whole-
           sheet REPLACE (pruned by value, not by existence); a new
           id is a create. The call site tags it — record time
           cannot tell them apart (see js/intents.js). */
        list.forEach(function(nc){recordPartyIntent({op:'upsertCharacter',character:nc,_replace:!!oldIds[nc.id]});});
      }
      state.characters=list;state.activeId=null;save();renderRoster();showToast("Party replaced",list.length+" character(s)","Imported from "+sourceLabel,"");
    }},
    {label:"Add to party",primary:true,fn:function(){
      /* Tag a replace when the imported id is already in the
         roster (the push below runs after the record loop, so the
         check sees the pre-import roster); a new id is a create. */
      if(typeof recordPartyIntent==='function')list.forEach(function(nc){var exists=false;state.characters.forEach(function(oc){if(oc.id===nc.id)exists=true;});recordPartyIntent({op:'upsertCharacter',character:nc,_replace:exists});});
      list.forEach(function(c){state.characters.push(c);});save();renderRoster();showToast("Imported",list.length+" character(s) added","From "+sourceLabel,"");
    }}
  ]);
}
$("fileFoundry").addEventListener("change",function(){
  var f=this.files[0]; this.value=""; if(!f)return;
  readJsonFile(f,function(obj){
    if(isFoundryActor(obj)){var c=foundryParse(obj);importCharacters([c],"Foundry export: "+f.name);}
    else showToast("Not a Foundry actor","—","Expected a Foundry VTT character export (.json)","");
  });
});
$("fileFoundrySheet").addEventListener("change",function(){
  var f=this.files[0]; this.value=""; if(!f)return;
  var target=activeChar(); if(!target)return;
  readJsonFile(f,function(obj){
    if(!isFoundryActor(obj)){showToast("Not a Foundry actor","—","Expected a Foundry VTT character export (.json)","");return;}
    confirmModal("Replace this sheet with the Foundry import?","The current contents of "+target.name+"'s sheet will be replaced by "+(obj.name||"the imported character")+". Export first if you need a copy.",[
      {label:"Cancel"},
      {label:"Replace sheet",primary:true,fn:function(){
        var c=foundryParse(obj); c.id=target.id;
        for(var i=0;i<state.characters.length;i++)if(state.characters[i].id===target.id)state.characters[i]=c;
        /* Intent: a whole-sheet replace is the genuine upsert case — the
           full new character object goes to the server. Tagged as a
           replace (pruned by value, not by existence). */
        if(typeof recordPartyIntent==='function')recordPartyIntent({op:'upsertCharacter',character:c,_replace:true});
        save(); renderSheet(); showToast("Foundry import",c.name,"Abilities, skills, spells, inventory and more imported","");
      }}
    ]);
  });
});
$("fileParty").addEventListener("change",function(){
  var f=this.files[0]; this.value=""; if(!f)return;
  readJsonFile(f,function(obj){
    if(obj&&obj.type==="dnd-standalone-character"&&obj.character){if(obj.homebrew)mergeHomebrew(obj.homebrew);importCharacters([ensureShape(obj.character)],f.name);return;}
    if(obj&&obj.type==="dnd-standalone-party"&&Array.isArray(obj.characters)){if(obj.homebrew)mergeHomebrew(obj.homebrew);importCharacters(obj.characters.map(ensureShape),f.name);return;}
    if(obj&&Array.isArray(obj.characters)){importCharacters(obj.characters.map(ensureShape),f.name);return;}
    if(isFoundryActor(obj)){importCharacters([foundryParse(obj)],"Foundry export: "+f.name);return;}
    if(obj&&obj.abilities&&obj.name){importCharacters([ensureShape(obj)],f.name);return;}
    showToast("Import failed","—","Couldn't find a character or party in that file","");
  });
});

/* ============ Toolbar ============ */
$("btnRoster").onclick=function(){state.activeId=null;save();renderRoster();};
/* Maps button: openMap is defined in js/map-render.js, which loads
   after this file — the reference inside the closure resolves at
   click time, so this is safe. */
$("btnMaps").onclick=function(){closeMore();openMap();};
$("fileMapImage").addEventListener("change",function(){
  var f=this.files[0]; this.value=""; if(!f)return;
  handleMapImageFile(f);
});
$("btnAddTop").onclick=function(){addCharacter();};
$("btnExportParty").onclick=function(){
  if(!state.characters.length){showToast("Nothing to export","—","Add a character first","");return;}
  download("dnd-party.json",JSON.stringify({type:"dnd-standalone-party",version:1,exported:new Date().toISOString(),characters:state.characters,homebrew:homebrew},null,2));
};
$("btnImportParty").onclick=function(){closeMore();$("fileParty").click();};
$("btnImportFoundryTop").onclick=function(){closeMore();$("fileFoundry").click();};
$("btnExample").onclick=function(){closeMore();loadExampleCharacter();};
/* More menu: import/export, ruleset and sync status, closed by default. */
var moreMenu=$("moreMenu"), moreBtn=$("btnMore");
function closeMore(){if(moreMenu&&moreMenu.hidden===false){moreMenu.hidden=true;moreBtn.setAttribute("aria-expanded","false");moreBtn.textContent="More ▾";}}
function toggleMore(){var open=moreMenu.hidden;moreMenu.hidden=!open;moreBtn.setAttribute("aria-expanded",String(open));moreBtn.textContent=open?"More ▴":"More ▾";if(open){try{if(window.DND_SYNC&&window.DND_SYNC.renderSyncStatus)window.DND_SYNC.renderSyncStatus();}catch(e){}}}
if(moreBtn)moreBtn.addEventListener("click",function(e){e.stopPropagation();toggleMore();});
if(moreMenu){
  moreMenu.addEventListener("click",function(e){e.stopPropagation();});
  var exportBtn=$("btnExportParty");
  if(exportBtn)exportBtn.addEventListener("click",function(){closeMore();});
  var refBtn=$("btnReference");
  if(refBtn)refBtn.addEventListener("click",function(){closeMore();});
  var pick=$("rulesetPick");
  if(pick)pick.addEventListener("change",function(){closeMore();});
  document.addEventListener("click",function(e){if(moreMenu.hidden===false&&!moreMenu.contains(e.target)&&e.target!==moreBtn)closeMore();});
  document.addEventListener("keydown",function(e){if(e.key==="Escape")closeMore();});
}
document.querySelectorAll(".rollmode button").forEach(function(b){
  b.addEventListener("click",function(){
    rollMode=b.getAttribute("data-mode");
    document.querySelectorAll(".rollmode button").forEach(function(x){x.className=x===b?"on":"";});
  });
});

/* ============ Init ============ */
if(state.activeId&&activeChar())renderSheet();else renderRoster();
