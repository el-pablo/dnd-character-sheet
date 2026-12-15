// Foundry VTT import — ES module port of js/foundry.js. Behaviour
// identical; dependencies imported instead of global.
import { newCharacter } from './characters.js';
import { ABILITIES, SKILLS, CONDITIONS } from './constants.js';
import { mod, profBonus, fmtMod, uid } from './util.js';
import { addLimitedFeature } from '../actions/party.js';

/* ============ Foundry VTT import ============ */
/* Resolve a Foundry roll formula to a plain dice string the sheet can
   store and roll. @mod -> the relevant ability modifier, @prof /
   @attributes.prof -> proficiency bonus, @abilities.<key>.mod -> that
   ability's modifier, @details.level / @item.level -> character level,
   @scale.* -> 0 (cantrip/class scaling has no single flat value; the
   caller notes it so nothing is silently lost). Any other @token is
   replaced with 0 so a raw "@..." never survives into a stored string. */
export function foundryResolveFormula(str,c,abKey){
  var s=String(str||""); var scaled=false;
  s=s.replace(/@abilities\.([a-z]{3})\.mod/gi,function(m,k){return String(mod(c.abilities[k.toLowerCase()]||10));});
  s=s.replace(/@mod/g,String(mod(c.abilities[abKey]||10)));
  s=s.replace(/@attributes\.prof/g,String(profBonus(c.level)));
  s=s.replace(/@prof/g,String(profBonus(c.level)));
  s=s.replace(/@details\.level/g,String(c.level));
  s=s.replace(/@item\.level/g,String(c.level));
  s=s.replace(/@scale(\.[A-Za-z0-9_.\-]+)?/g,function(){scaled=true;return "0";});
  s=s.replace(/@[A-Za-z0-9_.]+/g,"0");
  /* dnd5e 4.x damage formulas carry the type in brackets ("1d8[slashing]
     + @mod"): strip them — the type is already captured separately from
     damage.base.types, and the brackets break dice parsing. */
  s=s.replace(/\[[^\]]*\]/g,"");
  /* Foundry bonus strings are sloppy ("+ + 2", "+-4"): collapse doubled
     signs so the result parses as plain arithmetic. */
  s=s.replace(/\s+/g,"").replace(/\+\+/g,"+").replace(/\+-/g,"-").replace(/-\+/g,"-");
  return {expr:s,scaled:scaled};
}
export function foundryNum(v){
  if(v===undefined||v===null||v==="")return null;
  var n=parseInt(String(v),10); return isNaN(n)?null:n;
}
/* One Foundry spell-slot entry: {value, max, override}. The override is
   the effective max when present (dnd5e 3.x/4.x). used = max - value;
   a missing value means the slots are full. A plain number is a max. */
export function foundrySlot(slot){
  if(slot===undefined||slot===null)return null;
  if(typeof slot==="number")return {max:slot,used:0};
  var mx=(slot.override!==undefined&&slot.override!==null)?+slot.override:(+slot.max||0);
  var val=(slot.value!==undefined&&slot.value!==null)?+slot.value:mx;
  if(isNaN(mx))mx=0; if(isNaN(val))val=mx;
  return {max:mx,used:Math.max(0,mx-val)};
}
/* Resolve a feat's uses.max to a number of uses, or null when there is
   no usable max. The max is often a formula, not a plain number:
   "3", "@prof", "@abilities.cha.mod", "1 + @abilities.cha.mod". Uses
   the same @-token resolution as damage formulas; the resolved result
   must be plain arithmetic (numbers and + / - only, summed by signed
   terms — never eval) or it is not a count. */
export function foundryUsesMax(raw,c){
  if(raw===undefined||raw===null||raw==="")return null;
  var r=foundryResolveFormula(String(raw),c,c.spellcastingAbility);
  var s=r.expr;
  if(!/^[+\d\s-]+$/.test(s))return null;
  var terms=s.match(/[+-]?\d+/g)||[];
  var total=0; terms.forEach(function(t){total+=parseInt(t,10)||0;});
  return total>0?total:null;
}
/* Map a feat's uses.recovery period to the sheet's recharge:
   "sr" short rest, "lr" / "day" / "dawn" long rest, anything else
   (or no recovery at all) no recharge. */
export function foundryRecharge(uses){
  var rec=uses&&uses.recovery;
  var p=Array.isArray(rec)&&rec.length?String(rec[0].period||"").toLowerCase():"";
  if(p==="sr")return "short";
  if(p==="lr"||p==="day"||p==="dawn")return "long";
  return "none";
}
/* The attack activity of a dnd5e 4.x weapon (system.activities), or null
   for the 3.x shape, which keeps damage on system.damage.parts. */
export function foundryWeaponActivity(isys){
  var acts=isys.activities;
  if(!acts||typeof acts!=="object")return null;
  var keys=Object.keys(acts),i,a;
  for(i=0;i<keys.length;i++){a=acts[keys[i]];if(a&&a.type==="attack")return a;}
  for(i=0;i<keys.length;i++){a=acts[keys[i]];if(a&&a.damage&&a.damage.parts)return a;}
  return null;
}
/* Damage parts as [[formula, type], ...] from either the 4.x activity
   shape or the 3.x system.damage.parts shape. */
export function foundryDamageParts(isys){
  /* dnd5e 4.x (DDB importer): damage lives on system.damage.base.custom
     when custom.enabled, e.g. "1d8[slashing] + @mod + 1" with the type in
     [brackets] and base.types holding the type. system.damage.parts does
     not exist in this shape. */
  var d=isys.damage;
  if(d&&d.base&&d.base.custom&&d.base.custom.enabled&&d.base.custom.formula){
    var t=(d.base.types&&d.base.types[0])||"";
    return [[String(d.base.custom.formula),String(t)]];
  }
  var act=foundryWeaponActivity(isys);
  if(act&&act.damage&&act.damage.parts){
    return act.damage.parts.map(function(p){
      if(Array.isArray(p))return [String(p[0]||""),String(p[1]||"")];
      return [String(p.formula||""),String((p.types&&p.types[0])||p.type||"")];
    });
  }
  if(isys.damage&&isys.damage.parts){
    return isys.damage.parts.map(function(p){
      if(Array.isArray(p))return [String(p[0]||""),String(p[1]||"")];
      return [String(p.formula||""),String((p.types&&p.types[0])||p.type||"")];
    });
  }
  return [];
}
/* The canonical magic bonus (dnd5e: system.magicalBonus, added to attack
   AND damage rolls; see the Enchantment docs). system.attackBonus is a
   separate, attack-only bonus and must never be added to damage. */
export function foundryMagicBonus(isys){
  var mb=foundryNum(isys.magicalBonus);
  if(mb===null)mb=foundryNum(isys.magicBonus);
  if(mb===null&&isys.attack)mb=foundryNum(isys.attack.magicalBonus);
  return mb||0;
}
/* PHB spell-slot progression by class level (rows 1..20, entries are
   the max slots for spell levels 1..9; missing entries are 0). Used when
   a dnd5e 4.x export stores only {value, override} per slot level. */
export const SPELL_SLOT_TABLES={
 full:[[2],[3],[4,2],[4,3],[4,3,2],[4,3,3],[4,3,3,1],[4,3,3,2],[4,3,3,3,1],[4,3,3,3,2],[4,3,3,3,2,1],[4,3,3,3,2,1],[4,3,3,3,2,1,1],[4,3,3,3,2,1,1],[4,3,3,3,2,1,1,1],[4,3,3,3,2,1,1,1],[4,3,3,3,2,1,1,1,1],[4,3,3,3,3,1,1,1,1],[4,3,3,3,3,2,1,1,1],[4,3,3,3,3,2,2,1,1]],
 half:[[0],[2],[3],[3],[4,2],[4,2],[4,3],[4,3],[4,3,2],[4,3,2],[4,3,3],[4,3,3],[4,3,3,1],[4,3,3,1],[4,3,3,2],[4,3,3,2],[4,3,3,3,1],[4,3,3,3,1],[4,3,3,3,2],[4,3,3,3,2]],
 third:[[0],[0],[2],[3],[3],[3],[4,2],[4,2],[4,2],[4,3],[4,3],[4,3],[4,3,2],[4,3,2],[4,3,2],[4,3,3],[4,3,3],[4,3,3],[4,3,3,1],[4,3,3,1]]
};
/* Hit die by class name (dnd5e 4.x exports leave system.hitDice null). */
export const CLASS_HIT_DIE={barbarian:12,fighter:10,paladin:10,ranger:10,bard:8,cleric:8,druid:8,monk:8,rogue:8,warlock:8,artificer:8,sorcerer:6,wizard:6};
/* Collapse a resolved Foundry formula ("1d8+4+1", "1d6+3-4", "1+5") into
   one dice list + one flat number. parseDice only handles a single
   trailing +N, so multi-term formulas must go through here first.
   Returns {dice:[{count,sides}], flat, text} with text like "1d8+5",
   "1d6-1", "2d6+1d4+3" or "6" for a flat-only formula. */
export function foundryNormaliseDamage(expr){
  var s=String(expr||"").replace(/\s+/g,"");
  var terms=s.match(/[+-]?[^+-]+/g)||[];
  var dice=[],flat=0;
  terms.forEach(function(t){
    var m=t.match(/^([+-]?)(\d*)d(\d+)$/i);
    if(m){dice.push({count:parseInt(m[2]||"1",10),sides:parseInt(m[3],10)});}
    else{var n=parseInt(t,10);if(!isNaN(n))flat+=n;}
  });
  var text=dice.map(function(d){return d.count+"d"+d.sides;}).join("+");
  if(flat)text+=(text?(flat>0?"+":""):"")+flat;
  if(!text)text="";
  return {dice:dice,flat:flat,text:text};
}
/* Versatile damage as a display string: 4.x custom formula, 3.x string,
   or the number/denomination pair. "" when the weapon has none. */
export function foundryVersatileDisplay(isys,c,abKey){
  var d=isys.damage; if(!d||!d.versatile)return "";
  var v=d.versatile;
  if(typeof v==="string"&&v){
    var r=foundryResolveFormula(v,c,abKey);
    var n=foundryNormaliseDamage(r.expr);
    return n.text||r.expr;
  }
  if(v.custom&&v.custom.enabled&&v.custom.formula){
    var r2=foundryResolveFormula(v.custom.formula,c,abKey);
    var n2=foundryNormaliseDamage(r2.expr);
    return n2.text||r2.expr;
  }
  if(v.number&&v.denomination)return v.number+"d"+v.denomination+(v.bonus?fmtMod(+v.bonus||0):"");
  return "";
}
export function foundryParse(actor){
  var sys=actor.system||actor.data||{};
  var c=newCharacter(actor.name||"Imported Hero");
  var ab=sys.abilities||{};
  ABILITIES.forEach(function(pair){
    var a=ab[pair[0]]; if(!a)return;
    var v=(typeof a==="object")?(a.value!==undefined?a.value:a.score):a;
    if(v!==undefined&&v!==null)c.abilities[pair[0]]=+v||10;
    if(typeof a==="object"){
      if(a.proficient!==undefined)c.saveProf[pair[0]]=+a.proficient>0;
      else if(a.saveProf!==undefined)c.saveProf[pair[0]]=!!a.saveProf;
      else if(a.prof!==undefined)c.saveProf[pair[0]]=+a.prof>0;
    }
  });
  var sk=sys.skills||{};
  SKILLS.forEach(function(s){
    var v=sk[s[0]]; if(v===undefined)return;
    var val=(typeof v==="object")?(v.value!==undefined?v.value:v.prof):v;
    c.skills[s[0]]=Math.max(0,Math.min(2,+val||0));
  });
  var at=sys.attributes||{};
  if(at.hp){c.hp.current=+at.hp.value||0;c.hp.max=+at.hp.max||c.hp.current;c.hp.temp=+at.hp.temp||0;}
  var acFromFoundry=false;
  /* dnd5e 4.x ac: {flat, calc, formula}. flat is null for most of these
     exports, so a flat-only read gives AC 10. Use, in order: Mage Armour
     (calc "mage" = 13 + Dex), an explicit flat number, a plain arithmetic
     formula ("20", "14", "+16", "15+2" — numbers and + only, evaluated by
     summing signed terms, never eval), then ac.value. Anything else falls
     through to the worn-armour calculation below. */
  if(at.ac){
    var acCalc=String(at.ac.calc||"").toLowerCase();
    if(acCalc==="mage"){c.ac=13+mod(c.abilities.dex);acFromFoundry=true;}
    else if(typeof at.ac.flat==="number"){c.ac=at.ac.flat;acFromFoundry=true;}
    else if(typeof at.ac.formula==="string"&&at.ac.formula&&/^[+\d\s]+$/.test(at.ac.formula)){
      var acSum=0;var acTerms=at.ac.formula.match(/[+-]?\d+/g)||[];
      acTerms.forEach(function(t){acSum+=parseInt(t,10)||0;});
      c.ac=acSum;acFromFoundry=true;
    }
    else if(typeof at.ac.value==="number"){c.ac=at.ac.value;acFromFoundry=true;}
  }
  var mv=at.movement||at.move; if(mv&&(mv.walk!==undefined))c.speed=+mv.walk||30;
  if(at.init){
    if(at.init.bonus!==undefined)c.initMisc=+at.init.bonus||0;
    else if(at.init.mod!==undefined)c.initMisc=+at.init.mod||0;
  }
  if(at.inspiration)c.inspiration=!!at.inspiration;
  var det=sys.details||{};
  if(det.alignment)c.alignment=String(det.alignment);
  if(det.background)c.background=String(det.background);
  if(det.xp&&(det.xp.value!==undefined))c.xp=+det.xp.value||0;
  else if(det.xp!==undefined&&typeof det.xp!=="object")c.xp=+det.xp||0;
  var items=Array.isArray(actor.items)?actor.items:[];
  /* ---- Pass 1: classes, race, background, subclass — level FIRST,
     so every proficiency bonus and @prof below is computed at the real
     level instead of the level-1 default. ---- */
  var classLevels=0,classNames=[],featureTexts=[],classSpellAbility="";
  var classProgression="",classHitAdv=null,classHitDie=0;
  var hitDiceUsed=0,firstDie=null;
  var subclassNames=[];
  items.forEach(function(it){
    var isys=it.system||it.data||{};
    if(it.type==="class"){
      var lv=(isys.levels!==undefined)?+isys.levels||1:1; classLevels+=lv;
      classNames.push(it.name+(lv>1?" "+lv:""));
      if(isys.hitDice){var d=parseInt(String(isys.hitDice).replace(/[^0-9]/g,""),10)||0;if(d&&firstDie===null)firstDie=d;}
      if(isys.hitDiceUsed!==undefined)hitDiceUsed+=+isys.hitDiceUsed||0;
      if(isys.spellcasting&&isys.spellcasting.ability)classSpellAbility=String(isys.spellcasting.ability).toLowerCase();
      if(isys.spellcasting&&isys.spellcasting.progression&&!classProgression)classProgression=String(isys.spellcasting.progression).toLowerCase();
      if(!classHitDie){var hd=CLASS_HIT_DIE[String(it.name||"").toLowerCase()];if(hd)classHitDie=hd;}
      if(isys.advancement){isys.advancement.forEach(function(a){if(a&&a.type==="HitPoints"&&a.value)classHitAdv=a.value;});}
      if(isys.subclass)subclassNames.push(it.name+": "+isys.subclass);
    }else if(it.type==="race"||it.type==="species"){c.race=it.name;}
    else if(it.type==="background"){c.background=it.name;}
    else if(it.type==="subclass"){subclassNames.push(it.name);}
  });
  if(classLevels>0){c.level=classLevels;c.hitDice.total=classLevels;}
  else if(det.level!==undefined&&+det.level>0){c.level=+det.level;c.hitDice.total=+det.level;}
  if(firstDie)c.hitDice.die=firstDie;
  else if(classHitDie)c.hitDice.die=classHitDie;
  c.hitDice.used=hitDiceUsed;
  /* HP max: dnd5e 4.x exports leave attributes.hp.max null. Derive it
     from the class HitPoints advancement (level 1 "max", later "avg" or a
     rolled number) + Con mod per level + hp.bonuses.overall. */
  if(at.hp&&(at.hp.max===null||at.hp.max===undefined||+at.hp.max===0)&&c.level>0){
    var hdDie=c.hitDice.die||10,conMod=mod(c.abilities.con),hpTotal=0,lv2;
    var hpOverall=0;
    if(at.hp.bonuses&&at.hp.bonuses.overall!==undefined&&at.hp.bonuses.overall!=="")hpOverall=+at.hp.bonuses.overall||0;
    var hpPerLevel=0;
    if(at.hp.bonuses&&at.hp.bonuses.level!==undefined&&at.hp.bonuses.level!=="")hpPerLevel=+at.hp.bonuses.level||0;
    for(lv2=1;lv2<=c.level;lv2++){
      var hv=classHitAdv?classHitAdv[String(lv2)]:undefined,roll;
      if(hv==="max")roll=hdDie;
      else if(hv==="avg")roll=Math.floor(hdDie/2)+1;
      else if(hv!==undefined&&hv!==null&&hv!==""&&!isNaN(+hv))roll=+hv;
      else roll=lv2===1?hdDie:Math.floor(hdDie/2)+1;
      hpTotal+=roll+conMod+hpPerLevel;
    }
    c.hp.max=hpTotal+hpOverall;
  }
  if(hitDiceUsed===0&&at.hd&&at.hd.max!==undefined)c.hitDice.used=Math.max(0,(+at.hd.max||0)-(+at.hd.value||0));
  if(classNames.length)c.className=classNames.join(" / ");
  subclassNames.forEach(function(s){featureTexts.push("Subclass: "+s);});
  /* ---- Spellcasting ability: attributes.spellcasting ("cha"), else the
     class item's spellcasting.ability, else the class default. The sheet
     derives spell DC / attack from this, so it must be set here. ---- */
  var sca=at.spellcasting,scaKey="";
  if(typeof sca==="string")scaKey=sca.toLowerCase();
  else if(sca&&typeof sca==="object"&&sca.ability)scaKey=String(sca.ability).toLowerCase();
  if(!scaKey)scaKey=classSpellAbility;
  if(!scaKey){
    var cn=(c.className||"").toLowerCase();
    if(/wizard|artificer/.test(cn))scaKey="int";
    else if(/cleric|druid|ranger/.test(cn))scaKey="wis";
    else if(/bard|sorcerer|warlock|paladin/.test(cn))scaKey="cha";
  }
  if(scaKey&&c.abilities[scaKey]!==undefined)c.spellcastingAbility=scaKey;
  /* ---- Spell slots: spell1..9 with .override as effective max, and
     Warlock pact slots (level/value/max/override). used = max - value. ---- */
  var sp=sys.spells||{};
  for(var i=1;i<=9;i++){
    var slotObj=sp["spell"+i]||sys["spell"+i];
    if(!slotObj)continue;
    /* 4.x: {value, override} only — value is REMAINING slots, max is not
       stored. Derive max from the spellcasting progression table
       (full/half/third by class level); override is the effective max
       when present. 3.x slots carry .max and go through foundrySlot. */
    if(slotObj.max!==undefined&&slotObj.max!==null){
      var slot=foundrySlot(slotObj);
      if(slot){c.spellSlots[i].max=slot.max;c.spellSlots[i].used=slot.used;}
      continue;
    }
    var derivedMax=0;
    if(slotObj.override!==undefined&&slotObj.override!==null)derivedMax=+slotObj.override||0;
    else if(classProgression&&classProgression!=="none"){
      var table=SPELL_SLOT_TABLES[classProgression];
      if(table&&table[c.level-1])derivedMax=+(table[c.level-1][i-1]||0);
    }
    var remaining=(slotObj.value!==undefined&&slotObj.value!==null)?+slotObj.value||0:derivedMax;
    c.spellSlots[i].max=derivedMax;
    c.spellSlots[i].used=Math.max(0,derivedMax-remaining);
  }
  var pact=sp.pact||sys.pact;
  if(pact){
    var pl=foundryNum(pact.level);
    if(pl!==null&&pl>=1&&pl<=9){
      var ps=foundrySlot(pact);
      if(ps&&ps.max>0){c.spellSlots[pl].max=ps.max;c.spellSlots[pl].used=ps.used;}
    }
  }
  var cur=sys.currency||{};
  ["pp","gp","ep","sp","cp"].forEach(function(k){if(cur[k]!==undefined)c.coins[k]=(typeof cur[k]==="object")?+cur[k].value||0:+cur[k]||0;});
  /* ---- Pass 2: weapons, spells, features, equipment ---- */
  var bonuses=sys.bonuses||{};
  function globalBonus(kind){
    var b=bonuses[kind]; if(!b)return 0;
    var atk=b.attack!==undefined?b.attack:b;
    if(typeof atk==="object")return 0;
    var r=foundryResolveFormula(String(atk),c,"str");
    var n=foundryNum(r.expr); return n===null?0:n;
  }
  function globalDamage(kind){
    var b=bonuses[kind]; if(!b||b.damage===undefined)return 0;
    var r=foundryResolveFormula(String(b.damage),c,"str");
    var n=foundryNum(r.expr); return n===null?0:n;
  }
  var armourACSet=false;
  items.forEach(function(it){
    var isys=it.system||it.data||{};
    var qty=(isys.quantity!==undefined)?+isys.quantity||1:1;
    var weight=(isys.weight!==undefined)?(typeof isys.weight==="object"?+isys.weight.value||0:+isys.weight||0):0;
    var desc="";
    if(isys.description&&(isys.description.value||typeof isys.description==="string"))desc=String(isys.description.value||isys.description).replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
    if(it.type==="class"||it.type==="race"||it.type==="species"||it.type==="background"||it.type==="subclass"){
      return; /* handled in pass 1 */
    }else if(it.type==="weapon"){
      var act=foundryWeaponActivity(isys);
      var props=isys.properties||{};
      var propList=Array.isArray(props)?props:(typeof props==="object"?Object.keys(props).filter(function(k){return props[k];}):[]);
      var isFinesse=propList.indexOf("fin")>=0;
      var actionType=isys.actionType||(act&&act.attack&&act.attack.type&&act.attack.type.value)||"";
      var wType=isys.type&&isys.type.value?String(isys.type.value):"";
      var isRanged=/rwak/i.test(actionType)||/R$/.test(wType)||/ranged/i.test(actionType);
      var rawAb=(act&&act.attack&&act.attack.ability)||isys.ability||"";
      var abKey="";
      if(rawAb&&c.abilities[String(rawAb).toLowerCase()]!==undefined)abKey=String(rawAb).toLowerCase();
      else if(/msak|rsak/i.test(actionType))abKey=c.spellcastingAbility;
      else if(isRanged)abKey="dex";
      else if(isFinesse)abKey=mod(c.abilities.dex)>=mod(c.abilities.str)?"dex":"str";
      else abKey="str";
      var proficient=isys.proficient===undefined?true:!!isys.proficient;
      var atkBonusStr=(isys.attackBonus!==undefined&&isys.attackBonus!==null&&isys.attackBonus!=="")?String(isys.attackBonus):((act&&act.attack&&act.attack.bonus!==undefined&&act.attack.bonus!==null&&act.attack.bonus!=="")?String(act.attack.bonus):"");
      var atkBonus=foundryNum(foundryResolveFormula(atkBonusStr,c,abKey).expr)||0;
      var magic=foundryMagicBonus(isys);
      var gAtk=globalBonus(isRanged?"rwak":"mwak");
      var totalBonus=mod(c.abilities[abKey])+(proficient?profBonus(c.level):0)+atkBonus+magic+gAtk;
      /* Damage: first part carries the ability modifier and the magic
         bonus; extra parts are riders and are preserved in the notes so
         nothing is lost. A flat bonus already baked into the formula
         (beyond the ability modifier) is taken as the magic bonus, so a
         +1 weapon whose formula already says "1d8 + @mod + 1" is not
         given the +1 twice. system.damage.bonus is a separate flat
         bonus and is added. */
      var parts=foundryDamageParts(isys);
      var dmgExpr="",dmgType="",extraNotes=[];
      if(parts.length&&parts[0]){
        var first=foundryResolveFormula(parts[0][0],c,abKey);
        dmgType=String(parts[0][1]||"");
        var abMod=mod(c.abilities[abKey]);
        /* Collapse the resolved formula ("1d8+4+1", "1d6+3-4") into one
           dice group + one flat number; parseDice only handles a single
           trailing +N. hasMod: the formula already carries the ability
           modifier, so do not add it again (a bare "1d6" still gets it). */
        var norm=foundryNormaliseDamage(first.expr);
        var hasMod=/@mod|@abilities/i.test(parts[0][0]);
        var flat=norm.flat;
        if(norm.dice.length&&!hasMod)flat+=abMod;
        /* Magic bonus: add it only when the formula's flat (excluding the
           ability modifier) does not already contain it — a +1 weapon
           whose formula says "1d8 + @mod + 1" already has it, while
           Rune's Shortsword +1 ("1d6 + @mod", magicalBonus 1) does not. */
        var baseFlat=hasMod?norm.flat-abMod:norm.flat;
        if(magic&&baseFlat<magic)flat+=magic;
        var dmgBonus=foundryNum(isys.damage&&isys.damage.bonus);
        if(dmgBonus)flat+=dmgBonus;
        var gDmg=globalDamage(isRanged?"rwak":"mwak");
        if(gDmg)flat+=gDmg;
        if(norm.dice.length){
          dmgExpr=norm.dice.map(function(d){return d.count+"d"+d.sides;}).join("+")+(flat?fmtMod(flat):"");
        }else{
          dmgExpr=String(flat);
        }
        if(first.scaled)extraNotes.push("scaling not applied");
        for(var pi=1;pi<parts.length;pi++){
          var ep=foundryResolveFormula(parts[pi][0],c,abKey);
          var epNorm=foundryNormaliseDamage(ep.expr);
          extraNotes.push("+ "+(epNorm.text||ep.expr)+(parts[pi][1]?" "+parts[pi][1]:""));
          if(ep.scaled)extraNotes.push("scaling not applied");
        }
      }
      var versTxt=foundryVersatileDisplay(isys,c,abKey);
      if(!dmgExpr&&versTxt)dmgExpr=versTxt;
      if(versTxt&&parts.length)extraNotes.push("Versatile ("+versTxt+")");
      var notes=desc.slice(0,140);
      if(!proficient)extraNotes.unshift("not proficient");
      if(extraNotes.length)notes=(notes?notes+" | ":"")+extraNotes.join(", ");
      c.attacks.push({id:uid(),name:it.name,ability:abKey,autoBonus:false,bonus:totalBonus,damage:dmgExpr||"1d6",damageType:dmgType,notes:notes,magic:magic,prof:proficient});
      c.inventory.push({id:uid(),name:it.name,qty:qty,weight:weight});
    }else if(it.type==="spell"){
      var lvl=(isys.level!==undefined)?+isys.level||0:0;
      var prep=!!(isys.preparation&&isys.preparation.prepared)||isys.prepared===true;
      if(isys.preparation&&(isys.preparation.mode==="always"||isys.preparation.mode==="atwill"))prep=true;
      c.spells.push({id:uid(),name:it.name,level:lvl,prepared:prep,notes:desc.slice(0,160)});
    }else if(it.type==="feat"||it.type==="feature"){
      featureTexts.push(it.name+(desc?": "+desc.slice(0,220):""));
      /* Limited-use features: a feat whose system.uses.max resolves to a
         number > 0 becomes a tracked entry (Luck points, Rage, Bladesong,
         Bardic Inspiration, ...), with its spent count and recharge.
         Only feats — consumables, equipment and spells also carry
         uses.max (Potion of Healing, Pearl of Power, Charm Person 1/lr)
         and are not features. A feat with no uses.max (e.g. "Lucky" —
         the points live on a separate "Luck points" feat) stays free
         text only. addLimitedFeature dedupes by name, so a repeated
         feat in the export cannot create a second entry. */
      var uUses=isys.uses||{};
      var uMax=foundryUsesMax(uUses.max,c);
      if(uMax!==null){
        var lf=addLimitedFeature(c,it.name,uMax,foundryRecharge(uUses),desc);
        lf.used=Math.max(0,Math.min(uMax,+uUses.spent||0));
      }
    }else if(it.type==="equipment"||it.type==="armor"){
      c.inventory.push({id:uid(),name:it.name,qty:qty,weight:weight});
      /* Armour: Foundry's attributes.ac is authoritative when present
         (it already includes armour, shield and magic). Only compute AC
         from the worn armour when Foundry gave no AC at all. */
      if(isys.armor&&isys.armor.value!==undefined&&isys.equipped!==false&&!acFromFoundry&&!armourACSet){
        var aType=String(isys.armor.type||"");
        var aBase=+isys.armor.value||10;
        var aMagic=foundryNum(isys.armor.magicalBonus)||0;
        if(aType==="shield"){c.ac=10+mod(c.abilities.dex)+2+aMagic;}
        else{
          var aAdd=0;
          if(aType==="light")aAdd=mod(c.abilities.dex);
          else if(aType==="medium")aAdd=Math.min(mod(c.abilities.dex),2);
          c.ac=aBase+aAdd+aMagic;
        }
        armourACSet=true;
      }
    }else{
      c.inventory.push({id:uid(),name:it.name,qty:qty,weight:weight});
    }
  });
  if(featureTexts.length)c.features=featureTexts.join("\n");
  if(det.biography&&(det.biography.value||typeof det.biography==="string"))c.notes=String(det.biography.value||det.biography).replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
  /* Character story details: appearance / trait / ideal / bond / flaw.
     Foundry stores these as plain strings (or {value}) on details. */
  function foundryStoryText(v){
    if(v===undefined||v===null)return "";
    if(Array.isArray(v))return v.map(foundryStoryText).filter(Boolean).join("\n\n");
    if(typeof v==="object")return foundryStoryText(v.value);
    /* Strip HTML but keep the line structure: block tags become line
       breaks, and the plain-text newlines Foundry stores (e.g. the
       line-per-fact appearance lists and the seasonal trait/flaw
       blocks) are preserved. Collapsing all whitespace to spaces here
       used to turn a multi-paragraph appearance into one run-on line. */
    var s=String(v).replace(/<br\s*\/?>/gi,"\n").replace(/<\/p>/gi,"\n\n").replace(/<\/h[1-6]>/gi,"\n\n").replace(/<\/li>/gi,"\n").replace(/<[^>]*>/g,"");
    s=s.replace(/&nbsp;/g," ");
    return s.split("\n").map(function(line){return line.replace(/[ \t]+/g," ").trim();}).join("\n").replace(/\n{3,}/g,"\n\n").trim();
  }
  c.story={
    appearance:foundryStoryText(det.appearance),
    traits:foundryStoryText(det.trait),
    ideals:foundryStoryText(det.ideal),
    bonds:foundryStoryText(det.bond),
    flaws:foundryStoryText(det.flaw)
  };
  /* Conditions from actor effects (statuses) and exhaustion. */
  var effects=Array.isArray(actor.effects)?actor.effects:[];
  effects.forEach(function(ef){
    var sts=ef.statuses||ef.statusIds||(ef.flags&&ef.flags.core&&ef.flags.core.statusId?[ef.flags.core.statusId]:null);
    if(Array.isArray(sts))sts.forEach(function(s){
      var n=String(s).toLowerCase();
      CONDITIONS.forEach(function(cn){if(cn.toLowerCase()===n&&c.conditions.indexOf(cn)<0)c.conditions.push(cn);});
    });
  });
  if(at.exhaustion&&+at.exhaustion>0&&c.conditions.indexOf("Exhaustion")<0)c.conditions.push("Exhaustion");
  /* traits / proficiencies text */
  var tr=sys.traits||{};
  var profBits=[];
  ["armorProf","weaponProf","toolProf","languages"].forEach(function(k){
    var t=tr[k]; if(!t)return;
    var vals=t.value||t.values; if(Array.isArray(vals)&&vals.length)profBits.push(k.replace("Prof","")+": "+vals.join(", "));
    if(t.custom)profBits.push(String(t.custom));
  });
  if(profBits.length)c.proficiencies=profBits.join("\n");
  c.diceLog=[]; return c;
}

export function isFoundryActor(obj){return obj&&(obj.system||obj.data)&&(obj.type==="character"||obj.items!==undefined||(obj.system&&obj.system.abilities));}

