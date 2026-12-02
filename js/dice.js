"use strict";
/* ============ Dice ============ */
/* ---- Roll breakdowns ----
   Every d20 / damage roll is built from named parts [{label, value}],
   so the toast and the dice log show WHERE each bonus came from, e.g.
   "d20 14 + 5 Cha + 3 Proficiency + 1 Magic weapon = 23". A part is
   never invented: parts come only from bonuses the code actually
   applied. Zero-valued parts are omitted (a +0 adds nothing). */
var ABIL_SHORT={str:"Str",dex:"Dex",con:"Con",int:"Int",wis:"Wis",cha:"Cha"};
function partsSum(parts){var t=0;(parts||[]).forEach(function(p){t+=+p.value||0;});return t;}
/* " + 3 Str + 3 Proficiency" — zero parts skipped, negatives as " - 1 Wis". */
function fmtParts(parts){
  var out="";
  (parts||[]).forEach(function(p){
    if(!p||!p.value)return;
    out+=" "+(p.value>0?"+":"-")+" "+Math.abs(p.value)+" "+p.label;
  });
  return out;
}
/* "d20 12 + 3 Str + 3 Proficiency = 18"
   "d20 7, 18 → kept 18 + 3 Str + 3 Proficiency = 24" */
function d20Detail(r,parts){
  var kept=r.kept!==null?r.kept:r.rolls[0];
  return "d20 "+r.rolls.join(", ")+(r.kept!==null?" → kept "+kept:"")+fmtParts(parts)+" = "+(kept+partsSum(parts));
}
/* Which ability drives this weapon? a.ability if set (Foundry imports
   and Reference weapons carry it); otherwise the SRD weapon's ability
   (finesse picks the better of Str/Dex, ranged uses Dex). */
function attackAbilityKey(c,a){
  if(a.ability)return a.ability;
  if(window.SRD_DATA){
    var ws=window.SRD_DATA.WEAPONS||[];
    for(var i=0;i<ws.length;i++)if(ws[i].name===a.name)return weaponAbilityKey(c,ws[i]);
  }
  return null;
}
/* Decompose a weapon's attack bonus into named parts.
   - ability part when the driving ability is known
   - "Proficiency" when proficient (autoBonus weapons, a stored prof
     flag, or the bonus minus the ability mod exactly equalling the
     proficiency bonus)
   - "Magic weapon" when a magic bonus is stored (new Foundry imports)
   - "Other" for any remainder that is real but unattributed
   If the numbers do not decompose cleanly (e.g. a hand-entered bonus
   that matches neither ability + proficiency nor ability alone), the
   whole bonus is shown as one honest opaque part — "Attack bonus -1" —
   rather than inventing a split that does not add up. */
function attackParts(c,a){
  var bonus=+a.bonus||0;
  var abKey=attackAbilityKey(c,a);
  if(!abKey)return bonus?[{label:"Attack bonus",value:bonus}]:[];
  var abMod=mod(c.abilities[abKey]);
  var pb=profBonus(c.level);
  var prof=null; /* null = not yet known */
  if(a.autoBonus)prof=pb;
  else if(a.prof===true)prof=pb;
  else if(a.prof===false)prof=0;
  else if((a.notes||"").indexOf("not proficient")>=0)prof=0;
  var magic=+a.magic||0;
  if(prof===null){
    var rem=bonus-abMod-magic;
    if(rem===pb)prof=pb;
    else if(rem===0)prof=0;
    else return bonus?[{label:"Attack bonus",value:bonus}]:[];
  }
  var parts=[{label:ABIL_SHORT[abKey],value:abMod}];
  if(prof)parts.push({label:"Proficiency",value:prof});
  if(magic)parts.push({label:"Magic weapon",value:magic});
  var other=bonus-abMod-(prof||0)-magic;
  if(other)parts.push({label:"Other",value:other});
  return parts;
}
/* Decompose a weapon's damage flat bonus. The flat bonus on a weapon's
   damage is the ability modifier plus any magic bonus (plus, for a
   hand-entered string, whatever is left over, shown as "Other"). */
function damageParts(c,a,bonus){
  if(!bonus)return[];
  var abKey=attackAbilityKey(c,a);
  if(!abKey)return[{label:"Damage bonus",value:bonus}];
  var abMod=mod(c.abilities[abKey]);
  var magic=+a.magic||0;
  var parts=[{label:ABIL_SHORT[abKey],value:abMod}];
  if(magic)parts.push({label:"Magic weapon",value:magic});
  var other=bonus-abMod-magic;
  if(other)parts.push({label:"Other",value:other});
  return parts;
}
/* "1d8: 5 + 3 Str = 8 Slashing"
   "CRITICAL — dice doubled. 2d8: 5 + 3 + 3 Str = 11 Slashing"
   Flat damage (no dice, e.g. Pam's "Net, +1" damage "6"): just "6". */
function damageDetail(p,rolls,parts,total,crit,damageType){
  if(!p.count)return total+(damageType?" "+damageType:"");
  var diceLabel=(crit?p.count*2:p.count)+"d"+p.sides;
  var s=diceLabel+": "+rolls.join(" + ")+fmtParts(parts)+" = "+total;
  if(crit)s="CRITICAL — dice doubled. "+s;
  if(damageType)s+=" "+damageType;
  return s;
}
function rollDie(sides){return 1+Math.floor(Math.random()*sides);}
/* ---- "Last roll" is this session only ----
   The quick bar's "Last roll" pill used to read diceLog[0] — the
   character's whole persisted log — so it showed a roll from a
   previous session (29 Nov 2026 live proof: "Last roll: 7 ·
   Initiative" on a sheet nobody had touched in this session). Now it
   only shows rolls made in this browser session, by anyone: a local
   roll (logRoll marks it below), or a roll another browser made that
   arrived through sync (js/cloud.js marks entries that appear in an
   adopt after the first one — the first adopt is the baseline and
   marks nothing). sessionRollIds holds the identity of every roll
   entry seen arriving in this session; a reload empties it, so the
   pill reads "No rolls yet" until someone rolls. */
var sessionRollIds = {};
var sessionRollCounter = 0;
function diceEntryId(e) {
  if (!e) return '';
  if (e.uid) return 'uid:' + e.uid;
  return 'legacy:' + (e.t || '') + '|' + (e.label || '') + '|' + (e.total || '');
}
function lastRollText(c) {
  if (!c || !c.diceLog || !c.diceLog.length) return 'No rolls yet';
  var head = c.diceLog[0];
  if (!sessionRollIds[diceEntryId(head)]) return 'No rolls yet';
  return 'Last roll: ' + head.total + ' · ' + head.label;
}
/* Advantage / disadvantage is per-roll in 5e — decided by the
   circumstances of that one roll, never a persistent state. So the
   roll-mode toggle is consumed by the d20 roll that uses it and then
   resets to Normal: leaving Advantage on would silently roll every
   later check with advantage. Every d20 path goes through rollD20
   (ability / save / skill checks, attacks, initiative); damage rolls
   use rollDiceExpr / rollDie instead, so rolling damage neither uses
   nor resets the toggle. */
function rollD20(){
  var out;
  if(rollMode==="normal")out={rolls:[rollDie(20)],kept:null};
  else{var a=rollDie(20),b=rollDie(20);out={rolls:[a,b],kept:rollMode==="adv"?Math.max(a,b):Math.min(a,b)};}
  resetRollMode();
  return out;
}
function resetRollMode(){
  rollMode="normal";
  try{
    document.querySelectorAll(".rollmode button").forEach(function(x){
      x.className=x.getAttribute("data-mode")==="normal"?"on":"";
    });
  }catch(e){}
}
function parseDice(expr){
  // returns {count,sides,bonus} for "2d6+3", "1d8", "d6-1", or plain number
  var s=String(expr||"").replace(/\s+/g,"");
  var m=s.match(/^(\d*)d(\d+)([+-]\d+)?$/i);
  if(m)return{count:parseInt(m[1]||"1",10),sides:parseInt(m[2],10),bonus:parseInt(m[3]||"0",10)};
  var n=parseInt(s,10); if(!isNaN(n))return{count:0,sides:0,bonus:n};
  return null;
}
function rollDiceExpr(expr){
  var p=parseDice(expr); if(!p)return null;
  var rolls=[],total=p.bonus;
  for(var i=0;i<p.count;i++){var r=rollDie(p.sides);rolls.push(r);total+=r;}
  return{rolls:rolls,total:total,parsed:p};
}
function logRoll(c,label,total,detail,kind){
  /* Every entry gets a stable uid (Date.now + a per-session counter —
     never Math.random, so a uid never eats the next roll's seeded
     die): the uid is what identifies a roll across sync, and what the
     Last roll pill uses to tell a this-session roll from an old one. */
  sessionRollCounter++;
  var entryUid = 'l-' + Date.now().toString(36) + '-' + sessionRollCounter;
  var entry = {uid: entryUid, t:new Date().toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}),label:label,total:total,detail:detail,kind:kind||""};
  c.diceLog.unshift(entry);
  /* The entry is the dice-log write for this roll: record the
     appendRoll intent at the moment the roll is made (roadmap
     item 2), so the flush sends it instead of inferring it from a
     log diff. Every roll path goes through here (rollCheck,
     rollDamage, castSpell, rollDeath, short/long rest, dmPartyHp
     and hpChange drops, rollInitiative) — and no other path calls
     this function, so the record is action-only. */
  if (typeof recordPartyIntent === 'function') recordPartyIntent({ op: 'appendRoll', id: c.id, entry: entry });
  sessionRollIds['uid:' + entryUid] = true;
  if(c.diceLog.length>60)c.diceLog.length=60;
  showToast(label,total,detail,kind);
  /* Shared party log (js/rolls.js, ops sync): the personal log above
     is untouched, and this never blocks on the network. */
  try { if (typeof appendSharedRoll === "function") appendSharedRoll({charName: c.name, label: label, total: total, detail: detail, kind: kind}); } catch (e) {}
}
function showToast(label,total,detail,kind){
  var t=$("toast");
  t.innerHTML="<div class='small-txt'>"+esc(label)+(kind==="crit"?" — CRITICAL!":kind==="fumble"?" — Fumble":"")+"</div><div class='tt'>"+esc(total)+"</div><div class='small-txt'>"+esc(detail||"")+"</div>";
  t.className="toast show"+(kind?" "+kind:"");
  clearTimeout(showToast._h); showToast._h=setTimeout(function(){t.className="toast";},3400);
}
function rollCheck(c,label,parts){
  var r=rollD20(); var kept=r.kept!==null?r.kept:r.rolls[0];
  var total=kept+partsSum(parts);
  var kind=kept===20?"crit":kept===1?"fumble":"";
  logRoll(c,label,total,d20Detail(r,parts),kind); save(); renderSheetLogOnly();
}

