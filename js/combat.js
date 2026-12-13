"use strict";
/* ============ DM combat view ============
   The DM's own screen for running an encounter, reached from the
   Party Roster — never from inside a character sheet. Foes are
   encounter-only entries in the combat tracker (combat.entries);
   they are never characters, so they never appear in the roster,
   never land in the party JSON, and vanish when combat ends.
   dmView is in-memory only (not persisted): a reload lands on the
   roster, and the DM re-opens it. The tracker itself is shared:
   it lives in Blob as combat.json (see js/cloud.js), so every
   browser in the party sees the same turn order. */
var dmView=false;
function openDM(){dmView=true;state.activeId=null;save();renderDM();}
function exitDM(){dmView=false;renderRoster();}
/* Re-render whichever combat surface is showing: the DM view, the
   active character's sheet, or the roster. Combat actions call this
   instead of renderSheet() so they never yank the DM out of the
   DM view (or a player out of their sheet). */
function refreshCombat(){
  if(dmView){renderDM();return;}
  if(activeChar()){renderSheet();return;}
  renderRoster();
}

/* ============ Fight mode + initiative tracker (experiment) ============
   The tracker is shared: it lives in Blob as combat.json (a separate
   key from party.json, so a character save and a turn advance can
   never overwrite each other) and syncs through js/cloud.js — every
   browser in the party polls it while a fight is running. Local
   storage is the fallback when the cloud is unreachable (staging,
   offline), and the tracker says which it is. Entering fight mode
   never changes HP, slots, feature uses, conditions or the dice log. */
var COMBAT_KEY="dnd-combat-tracker-v1";
var FIGHT_KEY="dnd-fight-mode-v1";
/* combat = {entries:[{id,charId,name,initiative,roll,dexMod,initBonus,manual}],
   current: index of whose turn it is, round, active,
   started: the turn order has formed (every party character rolled) —
   false while combat is waiting for initiative rolls. }
   Starting combat never rolls for anyone: the DM opens the encounter
   and every player rolls their own initiative, on their own sheet,
   prompted by the banner. The order forms the moment the last player
   has rolled. A character added mid-combat has no entry yet, so they
   get the prompt too and slot into the live order when they roll. */
var combat={entries:[],current:0,round:1,active:false,started:false};
var _cp=lsGetJSON(COMBAT_KEY);if(_cp&&Array.isArray(_cp.entries))combat=_cp;
/* ---- Intent recording (roadmap item 2) ----
   Combat writes are recorded at the moment the user acts, as
   addEntry / updateEntry / removeEntry / setScalar intents
   (js/intents.js), so the flush sends them instead of inferring
   them from a diff of adopted -> local state. */
/* Record a setScalar intent for each combat scalar that changed
   between the snapshot (taken before the action) and now. */
function recordCombatScalarChanges(before){
  if(typeof recordCombatIntent!=='function')return;
  /* Compare against the last RECORDED value for each scalar, not
     just `before`: a mid-action intent may already have moved the
     scalar, and the final value must be recorded whenever it differs
     from that. A plain before/after diff is blind to an excursion
     that returns to the starting value — Re-roll all resets current
     to 0, which the outer snapshot already had, so the diff recorded
     nothing for current while a combatSetEntry mid-action had
     recorded setScalar{current:3}: the server would end at 3 and
     the sheet at 0 (caught by the runCase divergence guard,
     dm-reroll-all). The queue's last setScalar for a key is the
     value the server will hold before this intent, so it is the
     right baseline; with no queued setScalar the baseline is
     `before`, as before. */
  var lastRecorded={};
  if(typeof combatIntents!=='undefined'){
    combatIntents.forEach(function(op){
      if(op&&op.op==='setScalar'&&op.key)lastRecorded[op.key]=op.value;
    });
  }
  ['active','started','round','current'].forEach(function(k){
    var baseline=(k in lastRecorded)?lastRecorded[k]:before[k];
    if(combat[k]!==baseline)recordCombatIntent({op:'setScalar',key:k,value:combat[k]});
  });
}
/* The canonical entry form for an addEntry intent (js/sync-diff.js);
   falls back to a clone of the entry if the helper is unavailable. */
function combatEntryForServer(e){
  if(typeof combatEntryKey==='function')return combatEntryKey(e);
  return (typeof syncClone==='function')?syncClone(e):e;
}
function combatScalarSnapshot(){
  return {active:combat.active,started:combat.started,round:combat.round,current:combat.current};
}
function saveCombat(){lsSetJSON(COMBAT_KEY,combat);}
var fightMode=false;
fightMode=lsGet(FIGHT_KEY)==="1";
function applyFightMode(){if(document.body&&document.body.classList)document.body.classList.toggle("fight-mode",fightMode);}
function setFightMode(v){
  fightMode=!!v;
  lsSet(FIGHT_KEY,fightMode?"1":"0");
  applyFightMode();
}
function initBonusOf(c){return mod(c.abilities.dex)+(+c.initMisc||0);}
/* Initiative breakdown parts: Dex modifier, plus any misc bonus the
   player entered (shown as "Misc" only when nonzero). */
function initParts(c){
  var parts=[{label:"Dex",value:mod(c.abilities.dex)}];
  if(+c.initMisc)parts.push({label:"Misc",value:+c.initMisc});
  return parts;
}
function combatSortEntries(){
  /* Highest initiative first. Ties: higher Dex modifier wins, then the
     higher d20 roll. Still tied: roster order (stable sort). */
  combat.entries.sort(function(a,b){
    if(b.initiative!==a.initiative)return b.initiative-a.initiative;
    if(b.dexMod!==a.dexMod)return b.dexMod-a.dexMod;
    if(b.roll!==a.roll)return b.roll-a.roll;
    return 0;
  });
}
/* Who still has to roll initiative? Every party character without a
   tracker entry. Derived from the party, so a character added
   mid-combat (or a player opening the sheet after combat started)
   gets the prompt too. */
function combatPendingFor(entries){
  var pending=[];
  (state.characters||[]).forEach(function(ch){
    var has=false;
    (entries||[]).forEach(function(e){if(e.charId===ch.id)has=true;});
    if(!has)pending.push(ch);
  });
  return pending;
}
function combatPending(){return combatPendingFor(combat.entries);}
function combatWaiting(){return combat.active&&!combat.started;}
/* The turn order forms the moment the last pending character rolls:
   round 1, first turn is the highest initiative. */
function combatCheckStart(){
  if(combat.active&&!combat.started&&!combatPending().length){combat.started=true;combat.current=0;return true;}
  return false;
}
/* Effective "order formed" for a shared combat state: the stored
   flag, or — for a combat.json written before the flag existed —
   every party character already having an entry (the old code rolled
   the whole party at Start, so an old live encounter always satisfies
   this). Used by the cloud sync so an old shared state is never
   misread as "waiting for initiative". */
function combatEffectiveStarted(s){
  if(!s||!s.active)return false;
  if(s.started)return true;
  return combatPendingFor(s.entries).length===0;
}
function combatSetEntry(c,total,roll){
  /* If the order is already live (a character joining mid-combat),
     keep the turn on whoever had it — the new entry slots in around
     them instead of jumping the turn to the top of the order. While
     the order is still forming, the turn is nobody's yet (current 0). */
  var currentId=null;
  if(combat.started&&combat.entries.length&&combat.current<combat.entries.length)currentId=combat.entries[combat.current].id;
  var scalarsBefore=combatScalarSnapshot();
  var startedBefore=combat.started;
  var ex=null;
  combat.entries.forEach(function(e){if(e.charId===c.id)ex=e;});
  var wasNew=!ex;
  var beforeEntry=(ex&&(typeof syncClone==='function'))?syncClone(ex):null;
  if(!ex){ex={id:uid(),charId:c.id,name:c.name,initiative:0,roll:0,dexMod:0,initBonus:0,manual:false};combat.entries.push(ex);}
  ex.name=c.name; ex.initiative=total; ex.roll=roll;
  ex.dexMod=mod(c.abilities.dex); ex.initBonus=initBonusOf(c);
  combatSortEntries();
  if(currentId){combat.entries.forEach(function(e,i){if(e.id===currentId)combat.current=i;});}
  combatCheckStart();
  /* Intent: a new entry is an addEntry; a re-roll is an updateEntry
     with exactly the fields that changed. The started flip (the
     order forming) and a current shift from the re-sort are scalar
     intents, recorded after the entry intent. */
  if(typeof recordCombatIntent==='function'){
    if(wasNew)recordCombatIntent({op:'addEntry',entry:combatEntryForServer(ex)});
    else if(beforeEntry){
      var fields={};
      ['name','initiative','roll','dexMod','initBonus'].forEach(function(k){if(beforeEntry[k]!==ex[k])fields[k]=ex[k];});
      if(Object.keys(fields).length)recordCombatIntent({op:'updateEntry',id:ex.id,fields:fields});
    }
    if(!startedBefore&&combat.started)recordCombatIntent({op:'setScalar',key:'started',value:true});
    if(combat.current!==scalarsBefore.current)recordCombatIntent({op:'setScalar',key:'current',value:combat.current});
  }
  saveCombat();
}
/* Roll one character's own initiative — the prompt button, the
   summary-bar button and the Initiative tile all land here. A
   character who has already rolled cannot roll again this way: the
   sanctioned re-roll is the tracker's Re-roll (or the DM's Re-roll
   all). Outside combat the roll just records the result in the
   tracker, as before, and fight mode is not entered. */
function rollInitiative(c,byDM){
  if(combat.active){
    var has=false; combat.entries.forEach(function(e){if(e.charId===c.id)has=true;});
    if(has){showToast("Initiative","—",c.name+" has already rolled — use Re-roll to roll again","");return false;}
  }
  var r=rollD20(); var kept=r.kept!==null?r.kept:r.rolls[0];
  var parts=initParts(c); var total=kept+partsSum(parts);
  var kind=kept===20?"crit":kept===1?"fumble":"";
  var detail=d20Detail(r,parts)+(byDM?" (rolled by the DM)":"");
  combatSetEntry(c,total,kept);
  logRoll(c,"Initiative",total,detail,kind); save();
  if(byDM)refreshCombat();
  else if(fightMode)renderSheet(); else renderSheetLogOnly();
  return true;
}
/* DM override: roll initiative for a character who is away or not
   rolling, from the DM view. A waiting character only — the guard in
   rollInitiative blocks re-rolling someone who already rolled. */
function combatDmRollInit(charId){
  var ch=null;
  state.characters.forEach(function(x){if(x.id===charId)ch=x;});
  if(!ch)return;
  rollInitiative(ch,true);
}
/* Re-roll initiative for the whole party, in roster order, one plain
   d20 each (the roll-mode Advantage/Disadvantage toggle is for a
   single roll, not a party-wide roll). Each character's roll is
   logged in their own dice log, exactly as if they had rolled it
   themselves. This is the "Re-roll all" path — Start combat no longer
   rolls for anyone (see combatStart). */
function combatRollAll(){
  /* Roll every die first, then create the entries: combatSetEntry calls
     uid(), which draws on Math.random, and a uid() between two rolls
     would eat the next roll's randomness. */
  var scalarsBefore=combatScalarSnapshot();
  var rolls=[];
  state.characters.forEach(function(ch){rolls.push({ch:ch,roll:rollDie(20)});});
  rolls.forEach(function(r){
    var parts=initParts(r.ch); var total=r.roll+partsSum(parts);
    combatSetEntry(r.ch,total,r.roll);
    logRoll(r.ch,"Initiative",total,d20Detail({rolls:[r.roll],kept:null},parts),r.roll===20?"crit":r.roll===1?"fumble":"");
  });
  combat.current=0; combat.round=1; combat.active=true; combat.started=true;
  /* Intent: the entry intents were recorded by combatSetEntry; the
     scalars are recorded here, once, with their final values. (A
     started:true recorded by the last combatSetEntry and one here is
     the same value in the same batch — harmless.) */
  recordCombatScalarChanges(scalarsBefore);
  saveCombat(); save();
}
/* Start combat: the DM opens the encounter — round 1, waiting for
   initiative. Nobody's initiative is rolled here: every player rolls
   their own, on their own sheet, prompted by the banner; the turn
   order forms (first turn = highest initiative) the moment the last
   player has rolled. Foes added before the start keep their entries. */
function combatStart(){
  var scalarsBefore=combatScalarSnapshot();
  var removed=combat.entries.filter(function(e){return !e.manual;});
  combat.entries=combat.entries.filter(function(e){return e.manual;});
  combat.current=0; combat.round=1; combat.active=true; combat.started=false;
  combatCheckStart();
  /* Intent: each removed party entry is an explicit removeEntry;
     the scalars are recorded with their final values (after
     combatCheckStart, which may form the order immediately when
     nobody is left to roll). setFightMode (below) records the
     fightMode scalar itself. */
  if(typeof recordCombatIntent==='function')removed.forEach(function(e){recordCombatIntent({op:'removeEntry',id:e.id});});
  recordCombatScalarChanges(scalarsBefore);
  saveCombat();
  setFightMode(true);
  if(dmView){refreshCombat();return;}
  var c=activeChar(); if(c)setSheetTab(c,"combat");
  renderSheet();
}
function combatEnd(){
  var scalarsBefore=combatScalarSnapshot();
  var removed=combat.entries.slice();
  setFightMode(false);
  combat.entries=[]; combat.current=0; combat.round=1; combat.active=false; combat.started=false;
  /* Intent: each entry is an explicit removeEntry; the scalars are
     recorded with their final values. The fightMode scalar was
     recorded by setFightMode above. */
  if(typeof recordCombatIntent==='function')removed.forEach(function(e){recordCombatIntent({op:'removeEntry',id:e.id});});
  recordCombatScalarChanges(scalarsBefore);
  saveCombat(); refreshCombat();
}
function combatNext(){
  if(!combat.entries.length||!combat.started)return;
  var scalarsBefore=combatScalarSnapshot();
  combat.current++;
  if(combat.current>=combat.entries.length){combat.current=0;combat.round++;}
  recordCombatScalarChanges(scalarsBefore);
  saveCombat(); refreshCombat();
}
/* DM only: jump straight to any combatant in the order (e.g. to let
   someone act out of order, or to move a foe along). This is a jump,
   not an advance — it does not change the round, and it never skips
   the death-save step or clears anything. The advance itself
   (combatNext) is the one path both the DM's Next turn and a player's
   End my turn use. */
function combatSetCurrent(entryId){
  var idx=-1;
  combat.entries.forEach(function(e,i){if(e.id===entryId)idx=i;});
  if(idx<0)return;
  var scalarsBefore=combatScalarSnapshot();
  combat.current=idx;
  recordCombatScalarChanges(scalarsBefore);
  saveCombat(); refreshCombat();
}
function combatReroll(entryId){
  var ex=null;
  combat.entries.forEach(function(e){if(e.id===entryId)ex=e;});
  if(!ex)return;
  var scalarsBefore=combatScalarSnapshot();
  var beforeEntry=(typeof syncClone==='function')?syncClone(ex):null;
  var roll=rollDie(20);
  if(ex.manual){ex.roll=roll;ex.initiative=roll;}
  else{
    var ch=null;
    state.characters.forEach(function(x){if(x.id===ex.charId)ch=x;});
    if(!ch)return;
    var parts=initParts(ch); var total=roll+partsSum(parts);
    ex.roll=roll; ex.initiative=total; ex.dexMod=mod(ch.abilities.dex); ex.initBonus=initBonusOf(ch);
    logRoll(ch,"Initiative",total,d20Detail({rolls:[roll],kept:null},parts)+" (re-roll)",roll===20?"crit":roll===1?"fumble":"");
  }
  /* Re-rolling one combatant's initiative must not move the turn:
     keep the turn on whoever had it before the re-sort. */
  var currentId=combat.entries.length&&combat.current<combat.entries.length?combat.entries[combat.current].id:null;
  combatSortEntries();
  combat.current=0;
  combat.entries.forEach(function(e,i){if(e.id===currentId)combat.current=i;});
  /* Intent: the re-roll is an updateEntry with exactly the fields
     that changed (roll / initiative, plus Dex / init bonus for a
     party member); a current shift from the re-sort is a scalar
     intent. The roll itself was logged by logRoll (appendRoll, on
     the party store). */
  if(typeof recordCombatIntent==='function'&&beforeEntry){
    var fields={};
    ['roll','initiative','dexMod','initBonus'].forEach(function(k){if(beforeEntry[k]!==ex[k])fields[k]=ex[k];});
    if(Object.keys(fields).length)recordCombatIntent({op:'updateEntry',id:ex.id,fields:fields});
  }
  recordCombatScalarChanges(scalarsBefore);
  saveCombat(); save(); refreshCombat();
}
/* A foe is an encounter-only tracker entry, not a character: it has
   HP and (optionally) AC, but no sheet, no dice log, no roster card
   and no place in the party JSON. Initiative left blank rolls a d20;
   HP max left blank defaults to 10 (current = max). */
function combatAddManual(name,init,opts){
  if(!name)return;
  opts=opts||{};
  var roll=(init===null||init===undefined||init==="")?rollDie(20):Math.max(0,+init||0);
  var hpMax=(opts.hpMax===null||opts.hpMax===undefined||opts.hpMax==="")?10:Math.max(1,+opts.hpMax||10);
  var hpCur=(opts.hpCur===null||opts.hpCur===undefined||opts.hpCur==="")?hpMax:Math.max(0,Math.min(hpMax,+opts.hpCur||0));
  var scalarsBefore=combatScalarSnapshot();
  var entry={id:uid(),charId:null,name:name,initiative:roll,roll:roll,dexMod:0,initBonus:0,manual:true,
    hp:{current:hpCur,max:hpMax},ac:(opts.ac===null||opts.ac===undefined||opts.ac==="")?null:+opts.ac};
  combat.entries.push(entry);
  combatSortEntries(); combatCheckStart();
  /* Intent: a foe is an explicit addEntry; the started flip (the
     order forming) and any current shift from the sort are scalar
     intents. */
  if(typeof recordCombatIntent==='function')recordCombatIntent({op:'addEntry',entry:combatEntryForServer(entry)});
  recordCombatScalarChanges(scalarsBefore);
  saveCombat(); refreshCombat();
}
/* Re-roll initiative for everyone in the encounter — the party AND
   the foes (a foe just rolls a plain d20). The player sheet's
   "Re-roll all" keeps the old behaviour (party only, foes untouched),
   because foes are read-only there. */
function combatRerollAll(){
  var scalarsBefore=combatScalarSnapshot();
  var rolls=[];
  state.characters.forEach(function(ch){rolls.push({ch:ch,roll:rollDie(20)});});
  var foeRolls=[];
  combat.entries.forEach(function(e){if(e.manual)foeRolls.push({e:e,roll:rollDie(20),before:(typeof syncClone==='function')?syncClone(e):null});});
  rolls.forEach(function(r){
    var parts=initParts(r.ch); var total=r.roll+partsSum(parts);
    combatSetEntry(r.ch,total,r.roll);
    logRoll(r.ch,"Initiative",total,d20Detail({rolls:[r.roll],kept:null},parts),r.roll===20?"crit":r.roll===1?"fumble":"");
  });
  foeRolls.forEach(function(fr){
    fr.e.roll=fr.roll; fr.e.initiative=fr.roll;
    /* Intent: a foe's re-roll is an updateEntry with exactly the
       fields that changed — only when the roll actually changed. */
    if(typeof recordCombatIntent==='function'&&fr.before){
      var fields={};
      ['roll','initiative'].forEach(function(k){if(fr.before[k]!==fr.e[k])fields[k]=fr.e[k];});
      if(Object.keys(fields).length)recordCombatIntent({op:'updateEntry',id:fr.e.id,fields:fields});
    }
  });
  combatSortEntries();
  combat.current=0; combat.round=1; combat.active=true; combat.started=true;
  /* Intent: the party entry intents were recorded by combatSetEntry
     and the foe intents above; the scalars are recorded here, once,
     with their final values. */
  recordCombatScalarChanges(scalarsBefore);
  saveCombat(); save(); refreshCombat();
}
function combatRemoveEntry(entryId){
  var scalarsBefore=combatScalarSnapshot();
  var had=false;
  combat.entries=combat.entries.filter(function(e){if(e.id===entryId){had=true;return false;}return true;});
  if(!had)return;
  if(combat.current>=combat.entries.length)combat.current=Math.max(0,combat.entries.length-1);
  /* Intent: removing an entry is explicit; a current shift from the
     removal is a scalar intent. */
  if(typeof recordCombatIntent==='function')recordCombatIntent({op:'removeEntry',id:entryId});
  recordCombatScalarChanges(scalarsBefore);
  saveCombat(); refreshCombat();
}
/* Damage / heal a foe, from the DM view. Foes have no dice log, so
   dropping one to 0 HP just shows Down — nothing is logged. */
function combatFoeHp(entryId,amt,heal){
  var ex=null;
  combat.entries.forEach(function(e){if(e.id===entryId)ex=e;});
  if(!ex||!ex.manual||!ex.hp)return;
  amt=Math.max(0,+amt||0); if(!amt)return;
  var beforeHp=ex.hp.current;
  if(heal)ex.hp.current=Math.min(ex.hp.max,ex.hp.current+amt);
  else ex.hp.current=Math.max(0,ex.hp.current-amt);
  /* Intent: a foe's HP is a SET (there is no adjustHp for foes), so
     record it only when it actually changed — a heal at full HP
     records nothing, and so cannot clobber a concurrent damage. */
  if(typeof recordCombatIntent==='function'&&ex.hp.current!==beforeHp)
    recordCombatIntent({op:'updateEntry',id:ex.id,fields:{hp:{current:ex.hp.current,max:ex.hp.max}}});
  saveCombat(); refreshCombat();
}
/* Damage / heal a party member, from the DM view. Same rules as the
   sheet's Take damage / Heal: temp HP absorbs first, and dropping to
   0 HP is logged in that character's own dice log. */
function dmPartyHp(charId,amt,heal){
  var c=null;
  state.characters.forEach(function(x){if(x.id===charId)c=x;});
  if(!c)return;
  amt=Math.max(0,+amt||0); if(!amt)return;
  var before=c.hp.current;
  if(heal){c.hp.current=Math.min(c.hp.max,c.hp.current+amt);if(c.hp.current>0)c.deathSaves={succ:0,fail:0};}
  else{var temp=c.hp.temp||0;var absorbed=Math.min(temp,amt);c.hp.temp=temp-absorbed;c.hp.current=Math.max(0,c.hp.current-(amt-absorbed));}
  if(!heal&&before>0&&c.hp.current===0)logRoll(c,c.name+" drops to 0 HP",0,"Unconscious — death saves begin","");
  /* Intent (roadmap item 2): the delta is the ACTION amount, not
     the local HP change — a heal at full HP still records +amt, so
     a concurrent damage on another browser does not lose it. The
     drop entry (logged above) precedes the hp op, which is what
     the server's drop-entry guard expects. */
  if(typeof recordPartyIntent==='function')recordPartyIntent({op:'adjustHp',id:c.id,delta:heal?amt:-amt});
  save(); refreshCombat();
}
/* Foe combat state, shared by the player tracker and the DM view:
   strictly under half HP is Bloodied, 0 HP is Down. */
function foeHpState(e){
  if(!e||!e.hp)return "";
  if(e.hp.current<=0)return "Down";
  if(e.hp.max>0&&e.hp.current<e.hp.max/2)return "⚠ Bloodied";
  return "";
}
function combatEntryName(e){
  if(e.charId){
    var ch=null;
    state.characters.forEach(function(x){if(x.id===e.charId)ch=x;});
    if(ch)return ch.name;
  }
  return e.name;
}
/* ---- DM combat view ----
   The DM's screen for running an encounter. Reached from the Party
   Roster ("⚔ DM Combat"), never from inside a character sheet, so
   players never see a foe form on their own sheet. The tracker is
   shared with the whole party (Blob combat.json, see js/cloud.js):
   when the DM advances a turn or adds a foe here, every player's
   sheet shows it within a few seconds. */
function renderDM(){
  applyFightMode();
  var el=$("viewDM"); if(!el)return;
  $("viewRoster").style.display="none"; $("viewSheet").style.display="none"; el.style.display="";
  var h="<h1 class='display' style='font-size:26px;margin:0 0 4px'>⚔ DM Combat</h1>"+
  "<p class='muted' style='margin:0 0 14px'>Run the encounter from here. Foes live in this encounter only — they never join the party roster, never appear in a party file, and disappear when combat ends. The turn order is shared with the whole party: when you advance a turn or add a foe here, every player's sheet shows it within a few seconds.</p>"+
  "<p class='muted small-txt combat-sync-status' style='margin:0 0 14px'>"+(window.__combatSyncText||'Combat is saved in this browser only — the cloud store is not set up for this link.')+"</p>"+
  "<div style='display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:14px'>"+
  "<button class='small' id='dmBack'>← Back to roster</button>"+
  (combat.active?
    (combat.started?"<button class='small primary' id='dmNext'>Next turn →</button>":"")+
    "<button class='small' id='dmRollAll'>Re-roll all</button><button class='small danger' id='dmEnd'>End combat</button>":
    "<button class='small primary' id='dmStart'>⚔ Start combat — players roll their own initiative</button>")+
  "</div>"+
  (fightMode?"<div class='fight-badge'>⚔ FIGHT MODE — "+(combat.active&&!combat.started?"waiting for initiative":"Round "+combat.round)+"</div>":"");
  /* Turn order: the DM sees (and re-rolls) everyone; foes carry HP
     and damage/heal controls right in their row. While combat is
     waiting for initiative there is no turn yet — no "Your turn"
     marker, no jump buttons, no Next turn — just the rolls so far
     and the list of who still has to roll, each with a Roll button
     for a player who is away or not rolling. */
  var dmWaiting=combatWaiting();
  var dmPend=combat.active?combatPending():[];
  h+="<section class='panel'><h2>⚔ Turn order"+(combat.active?(dmWaiting?" — waiting for initiative":" — Round "+combat.round):"")+"</h2>";
  if(!combat.entries.length&&!combat.active){
    h+="<p class='muted small-txt'>No combatants yet — start combat, then each player rolls their own initiative on their sheet. Add foes below.</p>";
  }else{
    if(!combat.entries.length&&combat.active&&!dmPend.length){
      h+="<p class='muted small-txt'>No combatants yet — add foes below.</p>";
    }
    if(combat.entries.length){
      h+="<div class='turn-order'>";
      combat.entries.forEach(function(e,i){
        var nextIdx=(combat.current+1)%combat.entries.length;
        var st=foeHpState(e);
        h+="<div class='turn-row"+(combat.started&&i===combat.current?" turn-current":"")+"'>"+
          "<span class='tinit'>"+(i+1)+".</span><span class='tname'>"+esc(combatEntryName(e))+(e.manual?" <span class='small-txt muted'>(foe)</span>":"")+"</span>"+
          (combat.started&&i===combat.current?"<span class='turn-now'>▶ Your turn</span>":(combat.started&&combat.entries.length>1&&i===nextIdx?"<span class='turn-next'>You're up next</span>":""))+
          "<span class='tinit'>Init "+e.initiative+" <span class='small-txt muted'>(d20 "+e.roll+" "+fmtMod(e.initBonus)+")</span></span>"+
          (e.manual&&e.hp?"<span class='tinit'>HP "+e.hp.current+" / "+e.hp.max+(e.ac!==null&&e.ac!==undefined?" · AC "+e.ac:"")+"</span>"+(st?"<span class='ph-tag'>"+st+"</span>":""):"")+
          (combat.started&&i!==combat.current?"<button class='small' data-dmset-turn='"+e.id+"' title='Make it "+esc(combatEntryName(e))+"'s turn'>⏵ Turn</button>":"")+
          "<button class='small' data-combat-reroll='"+e.id+"'>Re-roll</button>"+
          (e.manual?"<button class='small danger' data-dmfoe-del='"+e.id+"' aria-label='Remove foe'>✕</button>":"")+"</div>";
        if(e.manual&&e.hp){
          h+="<div class='dm-foe-hp'><input type='number' id='dmFoeAmt-"+e.id+"' placeholder='Amount' min='0' aria-label='Damage or healing amount for "+esc(e.name)+"'>"+
          "<button class='small' data-dmfoe-dmg='"+e.id+"'>Damage</button><button class='small primary' data-dmfoe-heal='"+e.id+"'>Heal</button></div>";
        }
      });
      h+="</div>";
    }
    if(dmPend.length){
      h+="<h3 class='mt'>Waiting for initiative</h3><p class='small-txt' style='margin:0 0 8px'><strong>Waiting on: "+dmPend.map(function(p){return esc(p.name);}).join(", ")+"</strong></p><p class='small-txt muted' style='margin:0 0 8px'>"+(dmWaiting?"The turn order forms once everyone has rolled. Each player rolls on their own sheet — or roll for them here if they are away.":"Joined mid-combat — roll to join the order.")+"</p>";
      dmPend.forEach(function(ch){
        h+="<div class='turn-row'><span class='tname'>"+esc(ch.name)+"</span><span class='small-txt muted'>hasn't rolled yet</span><button class='small primary' data-dm-roll-init='"+ch.id+"'>Roll initiative</button></div>";
      });
    }
  }
  h+="</section>";
  /* Party HP: the whole party at a glance, with damage/heal controls
     so the DM never has to open a player's sheet mid-fight. Tapping
     a name opens that character's sheet (Combat tab). */
  h+="<section class='panel'><h2>Party HP</h2>";
  if(!state.characters.length){
    h+="<p class='muted small-txt'>No party characters yet — add one from the roster first.</p>";
  }else{
    state.characters.forEach(function(ch){
      var bloodied=ch.hp.current>0&&ch.hp.max>0&&ch.hp.current<ch.hp.max/2;
      var isDown=ch.hp.current<=0;
      var pct=ch.hp.max>0?Math.max(0,Math.min(100,Math.round(ch.hp.current/ch.hp.max*100))):0;
      h+="<div class='dm-party-row'>"+
        "<button class='small' data-partyhp='"+ch.id+"' title='Open "+esc(ch.name)+" — Combat tab'>"+esc(ch.name)+"</button>"+
        "<span class='dp-hp'>"+ch.hp.current+" / "+ch.hp.max+(ch.hp.temp>0?" (+"+ch.hp.temp+" temp)":"")+"</span>"+
        "<span class='hpbar'><span class='hpfill"+((bloodied||isDown)?" bloodied-fill":"")+"' style='width:"+pct+"%'></span></span>"+
        (isDown?"<span class='ph-tag'>Down</span>":bloodied?"<span class='ph-tag'>⚠ Bloodied</span>":"")+
        "<input type='number' id='dmPartyAmt-"+ch.id+"' placeholder='Amount' min='0' aria-label='Damage or healing amount for "+esc(ch.name)+"'>"+
        "<button class='small' data-dmparty-dmg='"+ch.id+"'>Damage</button>"+
        "<button class='small primary' data-dmparty-heal='"+ch.id+"'>Heal</button></div>";
    });
  }
  h+="</section>";
  /* Add a foe: name is the only required field. Initiative blank
     rolls a d20; HP max blank defaults to 10. */
  h+="<section class='panel'><h2>Add a foe</h2>"+
  "<p class='small-txt muted' style='margin:0 0 8px'>Only the name is required. Leave Initiative blank to roll a d20; leave HP max blank for 10.</p>"+
  "<div style='display:flex;gap:8px;flex-wrap:wrap;align-items:center'>"+
  "<input id='dmFoeName' placeholder='Foe name — e.g. Goblin' style='flex:2;min-width:140px'>"+
  "<input id='dmFoeInit' type='number' placeholder='Initiative (blank = roll)' style='max-width:170px' aria-label='Initiative'>"+
  "<input id='dmFoeHp' type='number' placeholder='HP max (blank = 10)' min='1' style='max-width:150px' aria-label='HP max'>"+
  "<input id='dmFoeAc' type='number' placeholder='AC (optional)' min='0' style='max-width:130px' aria-label='Armour class'>"+
  "<button class='small primary' id='dmFoeAdd'>+ Add foe</button></div></section>";
  /* Shared party dice log (js/rolls.js): the DM always sees it here,
     even when hidden from the roster, plus the hide toggle. */
  h+="<section class='panel' id='dmSharedDiceLog'>"+(typeof dmSharedLogHtml==="function"?dmSharedLogHtml():"")+"</section>";
  el.innerHTML=h;
  function dmOn(attr,fn){el.querySelectorAll("["+attr+"]").forEach(function(n){n.addEventListener("click",function(){fn(n);});});}
  var b=$("dmBack"); if(b)b.onclick=function(){exitDM();};
  var rh=$("dmRollsHideBtn"); if(rh)rh.onclick=function(){ if(typeof setRollsHidden==="function"&&typeof rollsIsHidden==="function") setRollsHidden(!rollsIsHidden()); };
  var ds=$("dmStart"); if(ds)ds.onclick=function(){combatStart();};
  var dn=$("dmNext"); if(dn)dn.onclick=function(){combatNext();};
  var dra=$("dmRollAll"); if(dra)dra.onclick=function(){combatRerollAll();};
  var de=$("dmEnd"); if(de)de.onclick=function(){combatEnd();};
  var dfa=$("dmFoeAdd"); if(dfa)dfa.onclick=function(){
    var nEl=$("dmFoeName"), iEl=$("dmFoeInit"), hEl=$("dmFoeHp"), aEl=$("dmFoeAc");
    var nm=nEl?String(nEl.value||"").trim():"";
    if(!nm){if(nEl)nEl.focus();return;}
    combatAddManual(nm,iEl?iEl.value:"",{hpMax:hEl?hEl.value:"",ac:aEl?aEl.value:""});
  };
  dmOn("data-combat-reroll",function(n){combatReroll(n.getAttribute("data-combat-reroll"));});
  dmOn("data-dm-roll-init",function(n){combatDmRollInit(n.getAttribute("data-dm-roll-init"));});
  dmOn("data-dmset-turn",function(n){combatSetCurrent(n.getAttribute("data-dmset-turn"));});
  dmOn("data-dmfoe-del",function(n){combatRemoveEntry(n.getAttribute("data-dmfoe-del"));});
  dmOn("data-dmfoe-dmg",function(n){var id=n.getAttribute("data-dmfoe-dmg");var aEl=$("dmFoeAmt-"+id);combatFoeHp(id,aEl?aEl.value:0,false);});
  dmOn("data-dmfoe-heal",function(n){var id=n.getAttribute("data-dmfoe-heal");var aEl=$("dmFoeAmt-"+id);combatFoeHp(id,aEl?aEl.value:0,true);});
  dmOn("data-dmparty-dmg",function(n){var id=n.getAttribute("data-dmparty-dmg");var aEl=$("dmPartyAmt-"+id);dmPartyHp(id,aEl?aEl.value:0,false);});
  dmOn("data-dmparty-heal",function(n){var id=n.getAttribute("data-dmparty-heal");var aEl=$("dmPartyAmt-"+id);dmPartyHp(id,aEl?aEl.value:0,true);});
  dmOn("data-partyhp",function(n){
    var id=n.getAttribute("data-partyhp");
    var ch=null; state.characters.forEach(function(x){if(x.id===id)ch=x;});
    if(!ch)return;
    dmView=false; state.activeId=ch.id; save(); setSheetTab(ch,"combat"); renderSheet(); window.scrollTo(0,0);
  });
}

/* Prepared-only spells filter (issue #25, 11 Dec 2026, DM request):
   per-browser view state, like the map ruler — it is NOT stored on
   the character, NOT synced, and changes no data or rev. Off by
   default; when on, the Spells tab shows cantrips plus leveled
   spells with Prep ticked, and hides unprepared leveled spells. */
var spellsPreparedOnly=false;

function renderSheet(){
  /* A render by any path already shows the latest state, so a
     pending deferred render (and its toast) must not fire again on
     the next tick — clear the flag first. (The flag lives in
     js/cloud.js; guard for the sync module being absent.) */
  try { if(window.DND_SYNC&&window.DND_SYNC.clearSheetRenderPending)window.DND_SYNC.clearSheetRenderPending(); } catch (e) {}
  applyFightMode();
  dmView=false;
  $("viewDM").style.display="none";
  var c=activeChar(); if(!c){document.title="DnD Character Sheet";renderRoster();return;}
  /* Browser tab shows the character name (4 Dec 2026, Paul) — the
     roster view resets it to the default (see renderRoster). */
  document.title=c.name+" — DnD Character Sheet";
  fixInventoryWeights(c);
  recalcAutoAttacks(c);
  recomputeAutoAC(c);
  $("viewRoster").style.display="none"; $("viewSheet").style.display="";
  var pb=profBonus(c.level);
  var init=mod(c.abilities.dex)+(+c.initMisc||0);
  var tab=getSheetTab(c);
  var qbHide=quickbarCollapsed();
  var h="";
  /* ---- Compact summary header (D&D Beyond style): identity, ability
     strip, HP + key numbers. Scrolls away; the sticky quick bar below
     keeps name / HP / AC / Init / rests visible while playing. ---- */
  var idLocked=isLocked(c,"identity");
  h+="<div class='sheet-head sheet-summary'><div class='toolbar-row' style='margin-bottom:10px'>"+
    "<button class='small' id='shBack'>← Party Roster</button>"+lockBtn(c,"identity")+"<span class='spacer' style='flex:1'></span>"+
    "<button class='small' id='shFoundry'>⬆ Import Foundry into this sheet</button>"+
    "<button class='small' id='shExport'>⬇ Export this character (JSON)</button>"+
    "<button class='small' id='shShort'>Short rest</button>"+
    "<button class='small primary' id='shLong'>Long rest</button>"+
    "<button class='small' id='shInit'>⚔ Roll initiative</button>"+
    "<button class='small' id='shFight'>"+(fightMode?"End combat":"⚔ Fight mode")+"</button></div>"+
    (fightMode?"<div class='fight-badge'>⚔ FIGHT MODE — "+(combat.active&&!combat.started?"waiting for initiative":"Round "+combat.round)+"</div>":"")+
    /* One shared 4-column grid for both identity rows (4 Dec 2026,
       Paul — layout fix: two separate grids sized their columns
       per-row, so row 2 staggered left of row 1 with dead gaps.
       One grid keeps every row-2 value under its row-1 column. */
    "<div class='grid-head'>"+
    field("Character name","name",c.name,"text",idLocked?"readonly":"")+field("Class","className",c.className,"text",idLocked?"readonly":"")+field("Race / species","race",c.race,"text",idLocked?"readonly":"")+field("Player","player",c.player,"text",idLocked?"readonly":"")+
    numField("Level","level",c.level,"min='1' max='20'"+(idLocked?" readonly":""))+field("Background","background",c.background,"text",idLocked?"readonly":"")+field("Alignment","alignment",c.alignment,"text",idLocked?"readonly":"")+numField("XP","xp",c.xp,idLocked?" readonly":"")+
    "</div>"+
    "<div class='ability-strip'>";
  ABILITIES.forEach(function(pair){
    var m=mod(c.abilities[pair[0]]);
    h+="<div class='ability'><div class='aname'>"+pair[1]+"</div><div class='amod' data-roll-ability='"+pair[0]+"' role='button' title='Roll "+ABILITY_FULL[pair[0]]+" check'>"+fmtMod(m)+"</div><div class='small-txt muted'>"+c.abilities[pair[0]]+"</div></div>";
  });
  /* Bloodied: strictly under half HP (exactly half is not bloodied).
     At 0 HP the character is down, not bloodied. */
  var bloodied=c.hp.current>0&&c.hp.max>0&&c.hp.current<c.hp.max/2;
  var isDown=c.hp.current<=0;
  h+="</div>"+
    "<div class='summary-stats'><div class='hp-box'><strong>HP</strong>"+
    "<input type='number' data-f='hp.current' value='"+c.hp.current+"' style='max-width:70px' aria-label='Current HP'> / "+
    "<input type='number' data-f='hp.max' value='"+c.hp.max+"' style='max-width:70px' aria-label='Max HP'>"+
    "<span class='small-txt muted'>Temp <input type='number' data-f='hp.temp' value='"+c.hp.temp+"' style='max-width:60px' aria-label='Temp HP'></span>"+
    "<input type='number' id='hpAmt' placeholder='Amount' min='0' style='max-width:110px'>"+
    "<button id='hpDamage'>Take damage</button><button id='hpHeal' class='primary'>Heal</button></div>"+
    (isDown?"<span class='stat-pill bloodied-tag'>Down — death saves</span>":bloodied?"<span class='stat-pill bloodied-tag'>⚠ Bloodied</span>":"")+
    "<span class='stat-pill'>AC "+c.ac+"</span><span class='stat-pill'>Speed "+c.speed+" ft</span>"+
    "<span class='stat-pill'>Initiative "+fmtMod(init)+"</span><span class='stat-pill'>Prof "+fmtMod(pb)+"</span>"+
    "<span class='stat-pill'>Passive Perc. "+(10+skillBonus(c,"prc"))+"</span>"+
    "<span class='stat-pill'>Hit dice "+(c.hitDice.total-c.hitDice.used)+"/"+c.hitDice.total+" (d"+c.hitDice.die+")</span>"+
    "<label style='display:flex;align-items:center;gap:8px;text-transform:none;letter-spacing:0;font-size:14px;color:var(--ink);margin:0;min-height:36px'><input type='checkbox' data-f='inspiration' "+(c.inspiration?"checked":"")+" style='width:22px;height:22px;min-height:22px'> Inspiration</label></div></div>";
  /* Initiative prompt: while combat is waiting for this character's
     roll, a banner sits on their sheet — on every tab, not just
     Combat — with a Roll initiative button. Rolling here rolls only
     this character's initiative. */
  var pendingMe=combat.active&&!combat.entries.some(function(e){return e.charId===c.id;});
  if(pendingMe){
    h+="<div class='init-prompt'><span>⚔ <strong>Combat has started — roll initiative!</strong></span>"+
      "<button class='small primary' id='initRollNow'>Roll initiative (d20 "+fmtMod(init)+")</button>"+
      "<span class='small-txt muted'>Everyone rolls their own — the turn order forms once the whole party has rolled.</span></div>";
  }
  /* ---- Sticky nav: quick bar + tab bar ---- */
  var lastRoll=lastRollText(c);
  h+="<div class='sheet-nav' id='sheetNav'>"+
    "<div class='quickbar' id='quickBar'"+(qbHide?" hidden":"")+">"+
    "<strong>"+esc(c.name)+"</strong><span class='small-txt muted'>Lvl "+c.level+" "+esc(c.race)+" "+esc(c.className)+"</span>"+
    "<button class='qb-pill' id='qbHp' title='Go to Combat tab'>HP "+c.hp.current+" / "+c.hp.max+(c.hp.temp>0?" (+"+c.hp.temp+")":"")+"</button>"+
    "<span class='qb-pill'>AC "+c.ac+"</span><span class='qb-pill'>Init "+fmtMod(init)+"</span><span class='qb-pill'>PB "+fmtMod(pb)+"</span>"+
    "<span class='qb-pill' id='qbLastRoll'>"+esc(lastRoll)+"</span>"+
    "<button class='small' id='qbShort'>Short rest</button><button class='small primary' id='qbLong'>Long rest</button>"+
    "<button class='small' id='qbInit'>Roll initiative</button>"+
    "<button class='small' id='qbFight'>"+(fightMode?"End combat":"⚔ Fight mode")+"</button>"+
    "<button class='small ghost' id='qbHide' aria-label='Hide summary bar'>⌃ Hide</button></div>"+
    "<div class='quickbar quickbar-collapsed' id='quickBarCollapsed'"+(qbHide?"":" hidden")+">"+
    "<strong>"+esc(c.name)+"</strong><span class='qb-pill'>HP "+c.hp.current+" / "+c.hp.max+"</span><span class='qb-pill'>AC "+c.ac+"</span>"+
    "<button class='small' id='qbShow'>Show summary ⌄</button></div>"+
    ((fightMode||combat.active)?partyHpStripHtml(c):"")+
    "<div class='sheet-tabs' role='tablist'>"+
    SHEET_TABS.map(function(t){return "<button role='tab' data-tabbtn='"+t[0]+"' aria-selected='"+(tab===t[0]?"true":"false")+"' class='"+(tab===t[0]?"on":"")+"'>"+t[1]+"</button>";}).join("")+
    "</div></div>";
  /* ---- Tab panels: one visible at a time ---- */
  var abLocked=isLocked(c,"abilities"), svLocked=isLocked(c,"saves"), skLocked=isLocked(c,"skills");
  /* Stats tab layout: ability scores run full-width as a 6-up strip,
     then saving throws + senses sit in the left column beside the
     skills (which flow in two columns). The old layout was a 340px
     left column holding abilities + all 18 skills, with only Senses
     in the right column — one long column down the left. */
  var statsHtml="<div class='stats-grid'>";
  /* Abilities, full width */
  statsHtml+="<section class='panel stats-abilities'><h2>Ability scores "+lockBtn(c,"abilities")+"</h2><p class='small-txt muted' style='margin:0 0 8px'>Tap a modifier to roll a check.</p><div class='abilities'>";
  ABILITIES.forEach(function(pair){
    var m=mod(c.abilities[pair[0]]);
    statsHtml+="<div class='ability'><div class='aname'>"+pair[1]+"</div><div class='amod' data-roll-ability='"+pair[0]+"' role='button' title='Roll "+ABILITY_FULL[pair[0]]+" check'>"+fmtMod(m)+"</div><input type='number' data-f='abilities."+pair[0]+"' value='"+c.abilities[pair[0]]+"' min='1' max='30' aria-label='"+ABILITY_FULL[pair[0]]+" score'"+(abLocked?" readonly":"")+"></div>";
  });
  statsHtml+="</div></section>";
  /* Below the strip: saves + senses on the left, skills on the right */
  statsHtml+="<div class='stats-lower'><div class='col-stack'>";
  statsHtml+="<section class='panel'><h2>Saving throws "+lockBtn(c,"saves")+"</h2><p class='small-txt muted' style='margin:0 0 6px'>Tap ○ to toggle proficiency. Tap a number to roll.</p>";
  ABILITIES.forEach(function(pair){
    var bonus=mod(c.abilities[pair[0]])+(c.saveProf[pair[0]]?pb:0);
    statsHtml+="<div class='save-line'><button class='prof-dot "+(c.saveProf[pair[0]]?"p1":"")+"' data-saveprof='"+pair[0]+"' aria-label='Toggle "+ABILITY_FULL[pair[0]]+" save proficiency'"+(svLocked?" disabled":"")+">"+(c.saveProf[pair[0]]?"●":"○")+"</button>"+
    "<span class='roll-num' data-roll-save='"+pair[0]+"' role='button'>"+fmtMod(bonus)+"</span><span class='line-name'>"+ABILITY_FULL[pair[0]]+"</span></div>";
  });
  statsHtml+="</section>";
  /* Senses */
  statsHtml+="<section class='panel'><h2>Senses</h2><div class='stat-row'>"+
    "<span class='stat-pill'>Passive Perception "+(10+skillBonus(c,"prc"))+"</span>"+
    "<span class='stat-pill'>Passive Investigation "+(10+skillBonus(c,"inv"))+"</span>"+
    "<span class='stat-pill'>Passive Insight "+(10+skillBonus(c,"ins"))+"</span></div>"+
    "<p class='small-txt muted' style='margin:8px 0 0'>Passives are 10 + the skill bonus, including proficiency / expertise.</p></section>";
  statsHtml+="</div>";
  /* Skills, two columns so 18 skills take 9 rows instead of 18 */
  statsHtml+="<section class='panel'><h2>Skills "+lockBtn(c,"skills")+"</h2><p class='small-txt muted' style='margin:0 0 6px'>Tap ○ to cycle: none → proficient → expertise. Tap a number to roll.</p><div class='skills-grid'>";
  SKILLS.forEach(function(s){
    var prof=c.skills[s[0]]||0;
    statsHtml+="<div class='skill-line'><button class='prof-dot "+(prof===1?"p1":prof===2?"p2":"")+"' data-skillprof='"+s[0]+"' aria-label='Cycle "+s[1]+" proficiency'"+(skLocked?" disabled":"")+">"+(prof===2?"◆":prof===1?"●":"○")+"</button>"+
    "<span class='roll-num' data-roll-skill='"+s[0]+"' role='button'>"+fmtMod(skillBonus(c,s[0]))+"</span><span class='line-name'>"+s[1]+" <small>("+s[2].toUpperCase()+")</small></span></div>";
  });
  statsHtml+="</div></section></div></div>";
  /* ---- Combat ---- */
  var cbLocked=isLocked(c,"combat"), atLocked=isLocked(c,"attacks");
  /* Death saves, rendered in exactly one place: in fight mode at 0 HP
     they move to a prominent box at the top of the Combat tab; otherwise
     they sit in their usual spot in the Combat numbers panel. */
  var dsBlock="<div class='mt'><div class='small-txt muted'>Death save successes</div><div class='pips' id='dsSucc'>"+[0,1,2].map(function(i){return "<button class='pip "+(c.deathSaves.succ>i?"on-s":"")+"' data-ds='succ' data-dsi='"+i+"'>✓</button>";}).join("")+"</div>"+
    "<div class='small-txt muted mt'>Death save failures</div><div class='pips'>"+[0,1,2].map(function(i){return "<button class='pip "+(c.deathSaves.fail>i?"on-f":"")+"' data-ds='fail' data-dsi='"+i+"'>✕</button>";}).join("")+
    "<button class='small' id='rollDeath' style='margin-left:8px'>Roll death save</button></div>";
  var downBox=fightMode&&isDown;
  var downHtml=downBox?"<section class='panel down-box'><h2>⚠ "+esc(c.name)+" is down</h2><p class='small-txt' style='margin:0 0 8px'>At 0 HP — roll death saves. Three successes and you stabilise; three failures and you die. A natural 20 brings you back up with 1 HP.</p>"+dsBlock+"</section>":"";
  /* Turn-order tracker: in fight mode, or while combat is running (a
     remote browser can have combat.active before fight mode has
     flipped on locally). Outside combat the Combat tab offers a
     Start combat button instead. Combat starts waiting for
     initiative: every player rolls their own, and the order forms
     once the whole party has rolled — until then there is no turn
     yet, so no "Your turn" marker and no End my turn. */
  /* Turn-order tracker: read-only for foes on a player sheet. Foes
     are added (and removed, damaged and healed) by the DM in the DM
     Combat view (Party Roster → ⚔ DM Combat) — there is no foe form
     here, and a foe's Re-roll button is hidden too. Players see the
     order, whose turn it is, and each foe's HP. */
  var trackerHtml="";
  var inCombat=fightMode||combat.active;
  if(inCombat){
    var trWaiting=combatWaiting();
    var trPend=combat.active?combatPending():[];
    var myEntry=null;
    combat.entries.forEach(function(e){if(e.charId===c.id)myEntry=e;});
    trackerHtml="<section class='panel'><h2>⚔ Turn order"+(combat.active?(trWaiting?" — waiting for initiative":" — Round "+combat.round):"")+"</h2>";
    if(trWaiting){
      trackerHtml+="<p class='small-txt' style='margin:0 0 8px'><strong>Combat has started — roll initiative!</strong> Everyone rolls their own (d20 + Dex mod). The turn order forms once the whole party has rolled.</p>";
    }
    if(!combat.entries.length&&!trPend.length){
      trackerHtml+="<p class='muted small-txt'>No combatants yet — tap Re-roll all to roll initiative for the party.</p>";
    }else{
      if(combat.entries.length){
        trackerHtml+="<div class='turn-order'>";
        combat.entries.forEach(function(e,i){
          var nextIdx=(combat.current+1)%combat.entries.length;
          var st=foeHpState(e);
          trackerHtml+="<div class='turn-row"+(combat.started&&i===combat.current?" turn-current":"")+"'>"+
            "<span class='tinit'>"+(i+1)+".</span><span class='tname'>"+esc(combatEntryName(e))+(e.manual?" <span class='small-txt muted'>(foe)</span>":"")+"</span>"+
            (combat.started&&i===combat.current?"<span class='turn-now'>▶ Your turn</span>":(combat.started&&combat.entries.length>1&&i===nextIdx?"<span class='turn-next'>You're up next</span>":""))+
            "<span class='tinit'>Init "+e.initiative+" <span class='small-txt muted'>(d20 "+e.roll+" "+fmtMod(e.initBonus)+")</span></span>"+
            (e.manual&&e.hp?"<span class='tinit'>HP "+e.hp.current+" / "+e.hp.max+"</span>"+(st?"<span class='ph-tag'>"+st+"</span>":""):"")+
            (e.manual?"":"<button class='small' data-combat-reroll='"+e.id+"'>Re-roll</button>")+"</div>";
        });
        trackerHtml+="</div>";
      }
      if(trPend.length){
        trackerHtml+="<p class='small-txt mt' style='margin-bottom:6px'><strong>Waiting on: "+trPend.map(function(p){return esc(p.name);}).join(", ")+"</strong></p>";
        if(!myEntry){
          trackerHtml+="<button class='small primary' id='combatRollInit'>⚔ Roll initiative (d20 "+fmtMod(init)+")</button>";
        }else{
          trackerHtml+="<p class='small-txt muted' style='margin:0'>You rolled "+myEntry.initiative+" — waiting on "+trPend.map(function(p){return esc(p.name);}).join(", ")+".</p>";
        }
      }
    }
    /* Turn control (player side): only the character whose turn it is
       gets an "End my turn" button, on their own sheet. Anyone else's
       sheet shows whose turn it is and no advance control — a player
       can never end someone else's turn or advance the tracker from
       another character's sheet. Ending your turn and the DM's Next
       turn are the same advance (combatNext): one step, wrap, round++.
       A Down character can still end their turn — it never skips the
       death-save step or clears conditions. The tracker is shared
       with the whole party (Blob combat.json), so ending your turn
       here moves it on every browser. */
    var myTurn=combat.started&&combat.entries.length&&combat.current<combat.entries.length&&combat.entries[combat.current].charId===c.id;
    var curName=combat.started&&combat.entries.length?combatEntryName(combat.entries[combat.current]):"";
    trackerHtml+="<div class='mt' style='display:flex;gap:8px;flex-wrap:wrap;align-items:center'>"+
      (myTurn?"<button class='small primary' id='combatEndTurn'>End my turn</button>":"")+
      "<button class='small' id='combatRollAll'>Re-roll all</button>"+
      "<button class='small danger' id='combatEnd'>End combat</button></div>"+
      "<p class='small-txt muted mt'>"+(trWaiting?"No one's turn yet — the order forms once everyone has rolled.":(myTurn?"Your turn — ending it advances to the next combatant.":"It's "+esc(curName)+"'s turn."))+"</p>"+
      "<p class='small-txt muted combat-sync-status'>"+(window.__combatSyncText||'Combat is saved in this browser only — the cloud store is not set up for this link.')+"</p>"+
      "<p class='small-txt muted'>Foes are added by the DM in the DM Combat view (Party Roster → ⚔ DM Combat).</p></section>";
  }else{
    trackerHtml="<section class='panel'><h2>⚔ Start combat</h2><p class='small-txt muted' style='margin:0 0 8px'>Not in combat yet. Start combat to open the encounter — every player then rolls their own initiative, and the turn order forms once the whole party has rolled.</p>"+
      "<button class='small primary' id='combatStart'>⚔ Start combat — players roll their own initiative</button></section>";
  }
  var hpPct=c.hp.max>0?Math.max(0,Math.min(100,Math.round(c.hp.current/c.hp.max*100))):0;
  var hpBarLabel=isDown?"Down — 0 HP":bloodied?"⚠ Bloodied — "+c.hp.current+" / "+c.hp.max+" HP":c.hp.current+" / "+c.hp.max+" HP";
  var hpBarHtml="<div class='hpbar hpbar-big'><div class='hpfill"+((bloodied||isDown)?" bloodied-fill":"")+"' style='width:"+hpPct+"%'></div></div><div class='small-txt' style='margin:0 0 8px'>"+hpBarLabel+"</div>";
  /* Attacks & weapons come FIRST on the Combat tab — they are the most
     common combat action and must not sit below HP / hit dice /
     conditions. The Combat numbers panel follows them. */
  var combatPanelHtml="<section class='panel'><h2>Combat "+lockBtn(c,"combat")+"</h2><div class='big-stats mb'>"+
    "<div class='big-stat'><div class='v'>"+c.ac+"</div><div class='k'>Armour Class</div></div>"+
    "<div class='big-stat'><div class='v' data-roll-init role='button' style='cursor:pointer'>"+fmtMod(init)+"</div><div class='k'>Initiative — tap to roll</div></div>"+
    "<div class='big-stat'><div class='v'>"+c.speed+"</div><div class='k'>Speed (ft)</div></div></div>"+
    "<div class='three'>"+numField("Armour Class","ac",c.ac,cbLocked?" readonly":"")+numField("Speed (ft)","speed",c.speed,cbLocked?" readonly":"")+numField("Initiative misc.","initMisc",c.initMisc,cbLocked?" readonly":"")+"</div>"+
    "<h3>Hit points</h3>"+hpBarHtml+"<div class='hp-grid'>"+numField("Current HP","hp.current",c.hp.current)+numField("Max HP","hp.max",c.hp.max)+numField("Temp HP","hp.temp",c.hp.temp)+"</div>"+
    "<div class='hp-actions'><input type='number' id='hpAmtC' placeholder='Amount' min='0'><button id='hpDamageC'>Take damage</button><button id='hpHealC' class='primary'>Heal</button></div>"+
    "<h3>Hit dice &amp; death saves</h3><div class='three'>"+
    "<div><label>Hit die</label><select data-f='hitDice.die'"+(cbLocked?" disabled":"")+">"+[6,8,10,12].map(function(d){return "<option value='"+d+"' "+(+c.hitDice.die===d?"selected":"")+">d"+d+"</option>";}).join("")+"</select></div>"+
    numField("Hit dice total","hitDice.total",c.hitDice.total,cbLocked?" readonly":"")+numField("Hit dice used","hitDice.used",c.hitDice.used)+"</div>"+
    (downBox?"":dsBlock)+"</div>"+
    "<h3>Conditions</h3><div class='cond-grid'>"+CONDITIONS.map(function(x){return "<button class='small cond-btn "+(c.conditions.indexOf(x)>=0?"on":"")+"' data-cond='"+esc(x)+"'>"+esc(x)+"</button>";}).join("")+"</div></section>";
  var attacksHtml="<section class='panel'><h2>Attacks &amp; weapons "+lockBtn(c,"attacks")+"</h2><p class='small-txt muted' style='margin:0 0 8px'>Tap Attack to roll, Damage for damage.</p>";
  if(c.attacks.length){
    attacksHtml+="<table><thead><tr><th>Name</th><th>Atk bonus</th><th>Damage</th><th>Type</th><th></th></tr></thead><tbody>";
    c.attacks.forEach(function(a,i){
      attacksHtml+="<tr><td><input data-arr='attacks' data-i='"+i+"' data-id='"+esc(a.id||"")+"' data-k='name' value='"+esc(a.name)+"'"+(atLocked?" readonly":"")+"></td>"+
      "<td><input type='number' data-arr='attacks' data-i='"+i+"' data-id='"+esc(a.id||"")+"' data-k='bonus' value='"+a.bonus+"' style='max-width:76px'"+(atLocked?" readonly":"")+"></td>"+
      "<td><input data-arr='attacks' data-i='"+i+"' data-id='"+esc(a.id||"")+"' data-k='damage' value='"+esc(a.damage)+"' style='max-width:110px'"+(atLocked?" readonly":"")+"></td>"+
      "<td><input data-arr='attacks' data-i='"+i+"' data-id='"+esc(a.id||"")+"' data-k='damageType' value='"+esc(a.damageType||"")+"' style='max-width:100px'"+(atLocked?" readonly":"")+"></td>"+
      "<td style='white-space:nowrap'><button class='small primary' data-atk='"+i+"' data-id='"+esc(a.id||"")+"'>Attack</button> <button class='small' data-dmg='"+i+"' data-id='"+esc(a.id||"")+"'>Damage</button> <button class='small' data-critdmg='"+i+"' data-id='"+esc(a.id||"")+"'>Crit damage</button>"+(atLocked?"":" <button class='small danger' data-delatk='"+i+"' data-id='"+esc(a.id||"")+"' aria-label='Delete attack'>✕</button>")+"</td></tr>";
    });
    attacksHtml+="</tbody></table>";
  } else attacksHtml+="<p class='muted small-txt'>No attacks yet — add a weapon below, or import from Foundry.</p>";
  attacksHtml+=(atLocked?"":"<button class='small mt' id='addAttack'>+ Add attack</button>")+"</section>";
  var combatHtml=trackerHtml+downHtml+attacksHtml+combatPanelHtml;
  /* ---- Spells ---- */
  var spAbLocked=isLocked(c,"spellAbility"), spLocked=isLocked(c,"spells");
  /* Spellcasting FIRST (4 Dec 2026, Paul): the DC/attack line sits
     at the top of the Spells tab, above the spell list — this
     reverses the 27 Nov layout, where the list came first because
     casting was the common action. The top Spell slots section is
     GONE (4 Dec 2026 layout fix): the slots live in each level
     group's header now, so the block above the list was redundant.
     The +/− max-slot adjusters moved into the group headers too,
     edit mode only. The list with Cast follows below. */
  var spellsHtml="<section class='panel'><h2>Spells "+lockBtn(c,"spells")+"</h2>";
  /* The spellAbility Edit button lives in the Spellcasting heading
     (4 Dec 2026, Paul — layout fix: inside the ability label it
     floated right into the gap between the two columns, detached
     from both fields). The .two has no bottom margin: the first
     spell-group head follows tight (see .two + .spell-group-head). */
  spellsHtml+="<h3>Spellcasting "+lockBtn(c,"spellAbility")+"</h3>"+
  "<div class='two'><div><label>Spellcasting ability</label><select data-f='spellcastingAbility'"+(spAbLocked?" disabled":"")+">"+ABILITIES.map(function(p){return "<option value='"+p[0]+"' "+(c.spellcastingAbility===p[0]?"selected":"")+">"+ABILITY_FULL[p[0]]+"</option>";}).join("")+"</select></div>"+
  "<div><label>Spell save DC / attack</label><input value='DC "+(8+profBonus(c.level)+mod(c.abilities[c.spellcastingAbility]))+" · attack "+fmtMod(profBonus(c.level)+mod(c.abilities[c.spellcastingAbility]))+"' readonly></div></div>"+
  /* Prepared-only filter (issue #25): a per-browser toggle above the
     list, always visible on the Spells tab so it can never strand
     itself — if it only rendered with the groups, filtering to an
     empty list would hide the way back. */
  "<div class='spell-filter-row'><label class='spell-filter' title='Show only prepared spells and cantrips'><input type='checkbox' id='spellPreparedOnly'"+(spellsPreparedOnly?" checked":"")+"> <span>Prepared only</span></label></div>";
  if(c.spells.length){
    /* Grouped by level, in level order, only levels present. Each
       section is headed with the level and the slots remaining at
       that level — cantrips have no slots, so no slot line. Rows are
       compact: name, small level input (still editable), prepared
       tick, cast-at-level, Cast inline, Details, delete. Indices
       stay global (into c.spells), so Cast / delete / edit handlers
       keep working unchanged. Cantrips show no level or Prep field
       while the section is locked (4 Dec 2026, Paul — a cantrip has
       no level to set and is always prepared); when the section is
       unlocked for editing they reappear, so a cantrip can still be
       re-levelled into a leveled spell. */
    var byLevel={};
    c.spells.forEach(function(sp,i){var lv=Math.max(0,Math.min(9,+sp.level||0));(byLevel[lv]=byLevel[lv]||[]).push({sp:sp,i:i});});
    /* Prepared-only filter (issue #25): when on, a level shows only
       its cantrips and its prepared leveled spells; a level with
       nothing visible after filtering renders no group at all. */
    var anySpellVisible=false;
    Object.keys(byLevel).map(Number).sort(function(a,b){return a-b;}).forEach(function(lv){
      var rows=byLevel[lv];
      if(spellsPreparedOnly)rows=rows.filter(function(row){return +row.sp.level===0||!!row.sp.prepared;});
      if(!rows.length)return;
      anySpellVisible=true;
      var slot2=c.spellSlots[lv];
      var head=lv===0?"Cantrips":"Level "+lv;
      if(lv!==0)head+=slot2&&slot2.max>0?" — "+(slot2.max-slot2.used)+" of "+slot2.max+" slots left":" — no slots";
      /* Per-level slot checkboxes in the header (4 Dec 2026, Paul —
         D&D Beyond: the slots for a level sit with that level's
         spells, not only in the top section). The same data-slot
         pips and the same toggle-one handler as the top section,
         so the two stay in sync; marked data-slot-hdr so tests can
         tell them apart. Cantrips have no slots, so none. The h3
         keeps its text clean — the pips sit beside it in the
         header row. */
      var headPips="";
      if(lv!==0&&slot2&&slot2.max>0){
        headPips="<span class='slot-pips'>";
        for(var s3=0;s3<slot2.max;s3++)headPips+="<button class='slot-pip "+(s3<slot2.used?"used":"")+"' data-slot='"+lv+"' data-sloti='"+s3+"' data-slot-hdr='1'>"+(s3<slot2.used?"✕":"◆")+"</button>";
        headPips+="</span>";
      }
      /* Max-slot adjusters (+/− slot) live in the header too, but
         only when the section is unlocked for editing — in play mode
         the header shows just the pips. They used to sit in the top
         slots section, removed 4 Dec 2026; without them a level
         that has no slots yet could never gain any. */
      if(lv!==0&&!spLocked){
        headPips+="<span style='margin-left:auto;display:flex;gap:5px'><button class='small' data-slotadj='"+lv+"|1'>+ slot</button><button class='small' data-slotadj='"+lv+"|-1'>− slot</button></span>";
      }
      spellsHtml+="<div class='spell-group-head'><h3 class='spell-group-h'>"+head+"</h3>"+headPips+"</div><div class='spell-group'>";
      rows.forEach(function(row){
        var sp=row.sp,i=row.i;
        var isCantrip=+sp.level===0;
        var showLevelPrep=!isCantrip||!spLocked;
        /* Cast-at-level (4 Dec 2026, Paul — upcasting): a leveled
           spell can be cast at its own level or higher, spending a
           slot of the chosen level. The select is a gameplay
           control, never locked; cantrips have no slots, so none.
           Slot cap (4 Dec 2026, Paul): only offer levels the
           character actually has slots for — up to the highest level
           with spellSlots[L].max > 0. A spell with no slots at its
           level falls back to its own level alone, so the select is
           never empty. The Cast handler and castSpell still clamp to
           [spell level, 9] and toast when no slot of the chosen level
           exists; the cap is a UI narrowing, not a rules change. The
           dropdown re-renders from character state, so adding slots
           (level-up, + slot adjuster) raises the cap on the next
           render. */
        var castLvlHtml="";
        if(!isCantrip){
          var hiSlot=0;
          for(var sl=1;sl<=9;sl++)if(c.spellSlots&&c.spellSlots[sl]&&+c.spellSlots[sl].max>0)hiSlot=sl;
          var capLvl=Math.max(+sp.level,hiSlot);
          if(capLvl>9)capLvl=9;
          castLvlHtml="<select class='spell-castlvl' data-castlevel='"+i+"' data-id='"+esc(sp.id||"")+"' aria-label='Cast at level' title='Cast at level'>";
          for(var cl=+sp.level;cl<=capLvl;cl++)castLvlHtml+="<option value='"+cl+"'"+(cl===+sp.level?" selected":"")+">Lvl "+cl+"</option>";
          castLvlHtml+="</select>";
        }
        /* Each spell is one .spell-item: a single compact row, and
           the hairline divider sits right under the row. The
           per-spell notes snippet line is gone (issue #24, 11 Dec
           2026, DM request) — the notes stay stored on the spell
           and are still shown in the Details popup ("Your notes"). */
        spellsHtml+="<div class='spell-item'><div class='spell-row"+(isCantrip?" cantrip":"")+"'>"+
        "<input data-arr='spells' data-i='"+i+"' data-id='"+esc(sp.id||"")+"' data-k='name' value='"+esc(sp.name)+"' class='spell-name'"+(spLocked?" readonly":"")+">"+
        (showLevelPrep?"<input type='number' min='0' max='9' data-arr='spells' data-i='"+i+"' data-id='"+esc(sp.id||"")+"' data-k='level' value='"+sp.level+"' class='spell-lvl' aria-label='Spell level'"+(spLocked?" readonly":"")+">":"")+
        (showLevelPrep?"<label class='spell-prep' title='Prepared'><input type='checkbox' data-arrbool='spells' data-i='"+i+"' data-id='"+esc(sp.id||"")+"' data-k='prepared' "+(sp.prepared?"checked":"")+"> <span>Prep</span></label>":"")+
        castLvlHtml+
        "<button class='small primary' data-cast='"+i+"' data-id='"+esc(sp.id||"")+"'>Cast</button>"+
        "<button class='small' data-spelldetails='"+i+"' data-id='"+esc(sp.id||"")+"' aria-label='Full description of "+esc(sp.name)+"' title='Full description'>Details</button>"+
        (spLocked?"":" <button class='small danger' data-delspell='"+i+"' data-id='"+esc(sp.id||"")+"' aria-label='Delete spell'>✕</button>")+
        "</div></div>";
      });
      spellsHtml+="</div>";
    });
    if(spellsPreparedOnly&&!anySpellVisible)spellsHtml+="<p class='muted small-txt'>No prepared spells — untick Prepared only to see the full list.</p>";
  } else spellsHtml+="<p class='muted small-txt'>No spells yet — add one below, or import from Foundry.</p>";
  spellsHtml+=(spLocked?"":"<button class='small mt' id='addSpell'>+ Add spell</button>");
  spellsHtml+="</section>";
  /* ---- Inventory (always editable — gameplay) ---- */
  var tw=totalWeight(c),cap=carryCap(c);
  /* Coin purse FIRST (4 Dec 2026, Paul): the purse sits at the top
     of the Inventory tab, above the carrying line and the item list. */
  var invHtml="<section class='panel'><h2>Inventory &amp; coin purse</h2>"+
  "<h3>Coin purse</h3><div style='display:grid;grid-template-columns:repeat(5,1fr);gap:8px'>"+
  numField("PP","coins.pp",c.coins.pp)+numField("GP","coins.gp",c.coins.gp)+numField("EP","coins.ep",c.coins.ep)+numField("SP","coins.sp",c.coins.sp)+numField("CP","coins.cp",c.coins.cp)+"</div>"+
  "<p class='small-txt "+(tw>cap?"":"muted")+"' style='"+(tw>cap?"color:var(--bad);font-weight:700":"")+"'>Carrying "+tw+" lb of "+cap+" lb capacity (STR × 15)"+(tw>cap?" — encumbered!":"")+"</p>";
  if(c.inventory.length){
    invHtml+="<table><thead><tr><th>Item</th><th>Qty</th><th>Weight (lb)</th><th></th></tr></thead><tbody>";
    c.inventory.forEach(function(it,i){
      invHtml+="<tr><td><input data-arr='inventory' data-i='"+i+"' data-id='"+esc(it.id||"")+"' data-k='name' value='"+esc(it.name)+"'></td>"+
      "<td><input type='number' min='0' data-arr='inventory' data-i='"+i+"' data-id='"+esc(it.id||"")+"' data-k='qty' value='"+it.qty+"' style='max-width:70px'></td>"+
      "<td><input type='number' min='0' step='0.1' data-arr='inventory' data-i='"+i+"' data-id='"+esc(it.id||"")+"' data-k='weight' value='"+it.weight+"' style='max-width:80px'></td>"+
      "<td><button class='small danger' data-delitem='"+i+"' data-id='"+esc(it.id||"")+"' aria-label='Delete item'>✕</button></td></tr>";
    });
    invHtml+="</tbody></table>";
  } else invHtml+="<p class='muted small-txt'>Inventory is empty.</p>";
  invHtml+="<button class='small mt' id='addItem'>+ Add item</button><span class='small-txt muted' style='margin-left:8px'>Browse SRD weapons, armour &amp; gear, or add a custom item.</span></section>";
  /* ---- Features (locked by default, one Edit per subsection) ---- */
  var ftLocked=isLocked(c,"features"), pfLocked=isLocked(c,"proficiencies"), ntLocked=isLocked(c,"notes");
  var lfLocked=isLocked(c,"limitedFeatures"), stLocked=isLocked(c,"story");
  /* Limited-use features (Rage, Bladesong, ...): tracked uses, not just
     free text. Use buttons are gameplay and always work, even locked;
     adding / deleting entries needs the section unlocked. */
  var lfHtml="<section class='panel'><h2>Limited-use features "+lockBtn(c,"limitedFeatures")+"</h2>"+
  "<p class='small-txt muted' style='margin:0 0 8px'>Uses of features like Rage and Bladesong. Tap Use to spend one; rests restore them automatically (short rest: short-rest features, long rest: all).</p>";
  if(c.limitedFeatures&&c.limitedFeatures.length){
    lfHtml+="<table><thead><tr><th>Feature</th><th>Uses left</th><th>Recharge</th><th></th></tr></thead><tbody>";
    c.limitedFeatures.forEach(function(f,i){
      var left=Math.max(0,(+f.max||0)-(+f.used||0));
      /* Edit remaining uses (issue #21, 13 Dec 2026): with the section
         unlocked the Uses-left cell is a number input, so a pool like
         Lay on Hands can be set to the right value without tapping
         Use / +1 back. Locked, it stays plain text — gameplay buttons
         still work as before. */
      var usesCell=lfLocked?left+" / "+(+f.max||0):"<input type='number' data-featureusesleft='"+i+"' data-id='"+esc(f.id||"")+"' value='"+left+"' min='0' max='"+(+f.max||0)+"' style='max-width:64px' aria-label='Uses left for "+esc(f.name)+"'> / "+(+f.max||0);
      lfHtml+="<tr><td><strong>"+esc(f.name)+"</strong></td><td>"+usesCell+"</td><td>"+esc(f.recharge==="short"?"Short rest":f.recharge==="long"?"Long rest":"—")+"</td>"+
      "<td style='white-space:nowrap'><button class='small' data-featuredetails='"+i+"' data-id='"+esc(f.id||"")+"' aria-label='Full description of "+esc(f.name)+"' title='Full description'>Details</button> <button class='small primary' data-featureuse='"+i+"' data-id='"+esc(f.id||"")+"'"+(left<=0?" disabled":"")+">Use</button> <button class='small' data-featurerestore='"+i+"' data-id='"+esc(f.id||"")+"'"+((+f.used||0)<=0?" disabled":"")+">+1 back</button>"+(lfLocked?"":" <button class='small danger' data-featuredel='"+i+"' data-id='"+esc(f.id||"")+"' aria-label='Delete feature'>✕</button>")+"</td></tr>";
    });
    lfHtml+="</tbody></table>";
  } else lfHtml+="<p class='muted small-txt'>No limited-use features tracked yet — add Rage, Bladesong or your own below.</p>";
  if(!lfLocked){
    lfHtml+="<div class='mt' style='display:flex;gap:8px;flex-wrap:wrap;align-items:center'><select id='featurePreset' style='min-width:180px'>"+
    FEATURE_PRESETS.map(function(pr){return "<option value='"+esc(pr.name)+"'>"+esc(pr.name)+" ("+(pr.recharge==="short"?"short rest":"long rest")+")</option>";}).join("")+
    "</select><button class='small primary' id='featurePresetAdd'>+ Add feature</button></div>"+
    "<div class='mt' style='display:flex;gap:8px;flex-wrap:wrap;align-items:center'><input id='featureManualName' placeholder='Custom feature name' style='flex:2;min-width:140px'><input id='featureManualMax' type='number' min='1' value='1' placeholder='Uses' style='max-width:80px' aria-label='Max uses'><select id='featureManualRecharge' style='max-width:140px'><option value='short'>Short rest</option><option value='long' selected>Long rest</option><option value='none'>No recharge</option></select><button class='small' id='featureManualAdd'>+ Add custom</button></div>";
  }
  lfHtml+="</section>";
  /* Character story details — collapsed preview when locked,
     auto-growing textarea when editing (see longTextField). */
  var storyFields=[["appearance","Appearance"],["traits","Personality traits"],["ideals","Ideals"],["bonds","Bonds"],["flaws","Flaws"]];
  var stHtml="<section class='panel'><h2>Character "+lockBtn(c,"story")+"</h2>";
  storyFields.forEach(function(sf){
    stHtml+=longTextField(c,"story."+sf[0],sf[1],c.story?c.story[sf[0]]:"",stLocked,sf[1]+"…","");
  });
  stHtml+="</section>";
  var featHtml=lfHtml+stHtml+"<section class='panel'><h2>Features, proficiencies &amp; notes</h2>"+
  longTextField(c,"features","Features &amp; traits",c.features,ftLocked,"Class features, racial traits, feats…",lockBtn(c,"features"))+
  longTextField(c,"proficiencies","Proficiencies &amp; languages",c.proficiencies,pfLocked,"Armour, weapons, tools, languages…",lockBtn(c,"proficiencies"))+
  longTextField(c,"notes","Notes",c.notes,ntLocked,"Backstory, session notes, quests…",lockBtn(c,"notes"))+"</section>";
  /* ---- Dice log ---- */
  var logHtmlPanel="<section class='panel'><h2>Dice log</h2><div class='dice-row mb'>"+[4,6,8,10,12,20,100].map(function(d){return "<button data-die='"+d+"'>d"+d+"</button>";}).join("")+"</div><div class='log' id='diceLog'>"+logHtml(c)+"</div>"+
  (c.diceLog.length?"<button class='small mt' id='clearLog'>Clear log</button>":"")+"</section>";
  var panels={stats:statsHtml,combat:combatHtml,spells:spellsHtml,inventory:invHtml,features:featHtml,log:logHtmlPanel};
  SHEET_TABS.forEach(function(t){
    h+="<div class='tab-panel' data-tabpanel='"+t[0]+"'"+(tab===t[0]?"":" hidden")+">"+panels[t[0]]+"</div>";
  });
  $("viewSheet").innerHTML=h;
  bindSheet(c);
}

/* ---- Spell details popup (4 Dec 2026, Paul) ---- */
/* Full spell descriptions open as a modal popup, not inline
   expansion: tap Details on a spell row, read the full text plus
   the spell's key facts, close and you are back on the Spells tab
   exactly where you were. The sheet itself stores only a name,
   level, prepared flag and short notes per spell — the full text
   comes from the SRD via dnd5eapi.co (same source the Reference
   tab uses), matched by name against the local SRD list. Homebrew
   spells show the description stored in the homebrew list. A spell
   with no match in either place shows its notes and says so
   honestly rather than inventing text — about a quarter of the six
   characters' spells are non-SRD (Xanathar's / Tasha's / PHB spells
   outside the SRD, item-granted copies with "(...)" suffixes, or
   homebrew), so the popup's fallback path is a normal case, not an
   error. Suffixes are stripped for the SRD match, so "Augury
   (Dendrar's Circlet)" still finds Augury. */
var spellDetailCache={};
var spellDetailFor=null;
function srdSpellIndexFor(name){
  if(!window.SRD_DATA||!window.SRD_DATA.SPELLS_2014) return null;
  var norm=function(s){return String(s||"").trim().toLowerCase().replace(/\s*\(.*\)\s*$/,"");};
  var n=norm(name);
  var list=window.SRD_DATA.SPELLS_2014;
  for(var i=0;i<list.length;i++) if(norm(list[i][0])===n) return i;
  return null;
}
function spellDetailHtml(c,sp,detail){
  /* detail: {title, facts, bodyHtml, source} or null while loading. */
  var h="<h2 class='serif' style='margin-top:0'>"+esc(sp.name)+"</h2>";
  h+="<p class='small-txt muted'>"+(+sp.level===0?"Cantrip":"Level "+sp.level)+"</p>";
  if(!detail){
    h+="<p>Loading full description…</p>";
  } else {
    if(detail.facts) h+="<p class='small-txt'>"+detail.facts+"</p>";
    h+=detail.bodyHtml;
    if(detail.source) h+="<p class='small-txt muted'>"+esc(detail.source)+"</p>";
  }
  if(sp.notes) h+="<p class='small-txt'><strong>Your notes:</strong> "+esc(sp.notes)+"</p>";
  h+="<div style='display:flex;justify-content:flex-end;margin-top:14px'><button id='spellDetailClose'>Close</button></div>";
  return h;
}
function showSpellDetailModal(c,sp,detail){
  $("modalBox").className="modal wide";
  showModal(spellDetailHtml(c,sp,detail));
  var b=$("spellDetailClose");
  if(b) b.onclick=function(){closeModal();};
}
function openSpellDetail(c,sp){
  if(!c||!sp) return;
  spellDetailFor=sp.id||sp.name;
  /* Homebrew first: a homebrew spell carries its own description. */
  var hb=null;
  try{ if(typeof hbByName==="function") hb=hbByName("spells",sp.name); }catch(e){}
  if(hb){
    showSpellDetailModal(c,sp,{
      facts:(+sp.level===0?"Cantrip":"Level "+sp.level)+" · Homebrew"+(hb.school?" · "+esc(hb.school):""),
      bodyHtml:"<p>"+esc(hb.description||"No description.")+"</p>",
      source:"Homebrew spell"
    });
    return;
  }
  var idx=srdSpellIndexFor(sp.name);
  if(idx===null){
    showSpellDetailModal(c,sp,{
      facts:null,
      bodyHtml:"<p>No full description available — this spell isn't in the SRD spell list, so only the short notes above are stored for it.</p>",
      source:null
    });
    return;
  }
  var apiIdx=window.SRD_DATA.SPELLS_2014[idx][2];
  if(spellDetailCache[apiIdx]){
    showSpellDetailModal(c,sp,spellDetailCache[apiIdx]);
    return;
  }
  /* Loading state first; the fetch fills it in if the popup is
     still open on this spell. */
  showSpellDetailModal(c,sp,null);
  var base="https://www.dnd5eapi.co/api/2014";
  try{ if(typeof apiBase==="function") base=apiBase(); }catch(e){}
  var me=sp.id||sp.name;
  fetch(base+"/spells/"+apiIdx).then(function(r){return r.json();}).then(function(d){
    var facts=[];
    if(d.casting_time) facts.push("Casting time: "+esc(d.casting_time));
    if(d.range) facts.push("Range: "+esc(d.range));
    if(d.components&&d.components.length) facts.push("Components: "+esc(d.components.join(", "))+(d.material?" ("+esc(d.material)+")":""));
    if(d.duration) facts.push("Duration: "+esc(d.duration));
    if(d.school&&d.school.name) facts.push("School: "+esc(d.school.name));
    var body=(d.desc?d.desc.map(function(p){return "<p>"+esc(p)+"</p>";}).join(""):"<p class='muted'>No description in the SRD entry.</p>");
    if(d.higher_level&&d.higher_level.length) body+="<p><strong>At higher levels:</strong> "+esc(d.higher_level.join(" "))+"</p>";
    var detail={facts:facts.length?facts.join(" · "):null,bodyHtml:body,source:"SRD via dnd5eapi.co"};
    spellDetailCache[apiIdx]=detail;
    if(spellDetailFor===me&&$("modalBg").className.indexOf("open")>=0) showSpellDetailModal(c,sp,detail);
  }).catch(function(){
    if(spellDetailFor===me&&$("modalBg").className.indexOf("open")>=0) showSpellDetailModal(c,sp,{
      facts:null,
      bodyHtml:"<p>Couldn't load the full description — check your connection and try again.</p>",
      source:null
    });
  });
}

function logHtml(c){
  if(!c.diceLog.length)return "<p class='muted small-txt' style='margin:0'>No rolls yet. Tap any modifier, skill, save or attack to roll.</p>";
  return c.diceLog.map(function(l){
    return "<div class='log-item "+l.kind+"'><span class='lt'>"+esc(l.total)+"</span> · "+esc(l.label)+"<br><span class='muted'>"+esc(l.detail)+" · "+esc(l.t)+"</span></div>";
  }).join("");
}

/* ---- Feature details popup (issue #22, 13 Dec 2026) ---- */
/* Tap Details on a limited-use feature (Rage, Bladesong, Lay on
   Hands, ...) to read its full description, like the spell-details
   popup (4 Dec 2026): same wide modal, same Close, back on the
   Features tab exactly where you were. Unlike spells there is no
   SRD API for feature text, so the popup shows the description
   stored on the feature itself — limitedFeatures entries carry a
   description field (see js/characters.js), filled by Foundry
   import from the feat's description. A feature with none stored
   says so honestly instead of inventing text, and when the
   limited-features section is unlocked the popup lets the player
   write the description there and then — the six live characters'
   entries predate the field, so without the edit path the popup
   would be an empty state for every one of them. Saving follows
   the usual feature-edit path (syncClone before, save, re-render,
   recordCharacterFieldChanges), so it syncs like any other edit:
   limitedFeatures is already in PARTY_UPDATE_FIELDS. */
var featureDetailFor=null;
function featureDetailHtml(c,f,locked){
  var left=Math.max(0,(+f.max||0)-(+f.used||0));
  var recharge=f.recharge==="short"?"Short rest":f.recharge==="long"?"Long rest":"No recharge";
  var h="<h2 class='serif' style='margin-top:0'>"+esc(f.name)+"</h2>";
  h+="<p class='small-txt muted'>"+left+" / "+(+f.max||0)+" uses left · "+esc(recharge)+"</p>";
  var desc=String(f.description||"").trim();
  if(desc){
    h+=desc.split(/\n+/).map(function(p){return "<p>"+esc(p)+"</p>";}).join("");
  } else {
    h+="<p>No description stored for this feature yet.</p>";
  }
  if(!locked){
    h+="<label class='small-txt' for='featureDetailText' style='display:block;margin-top:12px'>Description</label>"+
    "<textarea id='featureDetailText' rows='5' style='width:100%;box-sizing:border-box' placeholder='Write the full description of this feature…'>"+esc(f.description||"")+"</textarea>";
  }
  h+="<div style='display:flex;justify-content:flex-end;gap:8px;margin-top:14px'>"+(!locked?"<button id='featureDetailSave' class='primary'>Save description</button>":"")+"<button id='featureDetailClose'>Close</button></div>";
  return h;
}
function showFeatureDetailModal(c,f){
  var locked=isLocked(c,"limitedFeatures");
  $("modalBox").className="modal wide";
  showModal(featureDetailHtml(c,f,locked));
  var b=$("featureDetailClose");
  if(b) b.onclick=function(){closeModal();};
  var s=$("featureDetailSave");
  if(s) s.onclick=function(){
    var ta=$("featureDetailText");
    var cc=liveChar(c); if(!cc){closeModal();return;}
    var ff=null;
    cc.limitedFeatures.forEach(function(x){if(x.id===f.id)ff=x;});
    if(!ff){closeModal();return;}
    var before=(typeof syncClone==='function')?syncClone(cc):null;
    ff.description=ta?String(ta.value||""):"";
    save(); closeModal(); renderSheet();
    if(before&&typeof recordCharacterFieldChanges==='function')recordCharacterFieldChanges(cc.id,before,cc,false);
  };
}
function openFeatureDetail(c,f){
  if(!c||!f) return;
  featureDetailFor=f.id||f.name;
  showFeatureDetailModal(c,f);
}
function renderSheetLogOnly(){var c=activeChar();var el=$("diceLog");if(c&&el)el.innerHTML=logHtml(c);var q=$("qbLastRoll");if(c&&q)q.textContent=lastRollText(c);}

