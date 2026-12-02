"use strict";
/* ============ Helpers ============ */
/* uid() must be unique even when several ids are minted in the same
   millisecond (e.g. two characters created in one import): a
   per-session counter on top of the timestamp does that. It deliberately
   does NOT draw on Math.random: a uid() between two dice rolls must
   never eat the next roll's randomness (that broke the party-wide
   initiative roll — the first uid() swallowed the next character's
   seeded die). */
var __uidCounter=0;
function uid(){__uidCounter++;return "c"+Date.now().toString(36)+__uidCounter.toString(36);}
/* newWriteId(): one id per sync flush, sent in the POST body so the
   server can tell a retry of a landed flush from a new write
   (SYNC_PROTOCOL.md §5). Same shape as the server's generator
   (lib/ops-store.js newWriteId): 'w-' + timestamp + 12 hex chars,
   well inside the server's 1–64 char, [A-Za-z0-9_-] validation.
   Unlike uid() it DOES use Math.random: a flush id is minted at
   most once per flush, never between dice rolls, so it cannot eat
   a roll's randomness. */
function newWriteId(){var s='';var chars='0123456789abcdef';for(var i=0;i<12;i++)s+=chars[Math.floor(Math.random()*16)];return 'w-'+Date.now().toString(36)+s;}
function esc(s){return String(s==null?"":s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];});}
function mod(score){return Math.floor(((+score||10)-10)/2);}
function fmtMod(m){return (m>=0?"+":"")+m;}
function profBonus(level){return Math.floor(((+level||1)-1)/4)+2;}
function $(id){return document.getElementById(id);}
function download(name,text){
  var blob=new Blob([text],{type:"application/json"});
  var a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download=name;
  document.body.appendChild(a);a.click();setTimeout(function(){URL.revokeObjectURL(a.href);a.remove();},400);
}
function slugName(n){return (n||"character").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"")||"character";}

/* Example character, embedded (not fetched at runtime) so the
   "Load example character" button works offline. Corvum, Tiefling
   Warlock 5, fully filled in. Loaded via loadExampleCharacter(),
   which gives him a fresh id and runs him through ensureShape. */
var EXAMPLE_CHARACTER = {"abilities":{"cha":18,"con":14,"dex":12,"int":14,"str":10,"wis":8},"ac":12,"alignment":"Chaotic Neutral","appliedRaceASI":{"cha":2,"int":1},"attacks":[{"ability":"dex","autoBonus":false,"bonus":4,"damage":"1d4+1","damageType":"Piercing","id":"atk-dagger","name":"Dagger","notes":"Finesse, Light, Thrown (20/60)"},{"ability":"cha","autoBonus":false,"bonus":7,"damage":"1d10+4","damageType":"Force","id":"atk-eldritch","name":"Eldritch Blast","notes":"Cantrip, 120 ft, two beams at level 5"},{"ability":"cha","autoBonus":false,"bonus":7,"damage":"1d8","damageType":"Necrotic","id":"atk-chill","name":"Chill Touch","notes":"Cantrip, 120 ft, stops healing"},{"ability":"str","autoBonus":false,"bonus":3,"damage":"1","damageType":"Bludgeoning","id":"atk-unarmed","name":"Unarmed Strike","notes":"Melee attack"}],"autoFeatures":{"classLine":"Subclass (Warlock): The Fiend","raceLine":"Tiefling: Darkvision 60 ft, Hellish Resistance, Infernal Legacy"},"background":"Charlatan","className":"Warlock","coins":{"cp":8,"ep":0,"gp":47,"pp":0,"sp":12},"conditions":[],"deathSaves":{"fail":0,"succ":0},"diceLog":[{"detail":"d20 12 + 4 Cha + 3 Proficiency = 19","kind":"","label":"Eldritch Blast attack","t":"08:41","total":19},{"detail":"d20 17 + 4 Cha = 21","kind":"","label":"Charisma check","t":"08:40","total":21},{"detail":"d20 12 - 1 Wis + 3 Proficiency = 14","kind":"","label":"Wisdom saving throw","t":"08:39","total":14}],"features":"Subclass (Warlock): The Fiend\nTiefling: Darkvision 60 ft, Hellish Resistance, Infernal Legacy\nFeat: Eldritch Adept\nDark One's Blessing: When you reduce a hostile creature to 0 hit points, you gain temporary hit points equal to your Charisma modifier + your warlock level\nPact of the Tome: Book of Shadows with 3 cantrips","hitDice":{"die":8,"total":5,"used":1},"hp":{"current":32,"max":38,"temp":5},"id":"example-corvum","initMisc":0,"inspiration":true,"inventory":[{"id":"inv-dagger","name":"Dagger","qty":1,"weight":1},{"id":"inv-leather","name":"Leather armour","qty":1,"weight":10},{"id":"inv-pouch","name":"Component pouch","qty":1,"weight":2},{"id":"inv-pack","name":"Explorer's Pack","qty":1,"weight":0},{"id":"inv-potion","name":"Potion of Healing","qty":2,"weight":1},{"id":"inv-rope","name":"Rope, hempen (50 ft)","qty":1,"weight":10},{"id":"inv-torch","name":"Torch","qty":5,"weight":1},{"id":"inv-book","name":"Book of Shadows","qty":1,"weight":3}],"level":5,"name":"Corvum","notes":"Corvum made a pact with a fiend to save his village. He owes a debt, and the fiend collects in favours, not gold.\nHe keeps a list of everyone who has wronged him in the back of his Book of Shadows.","player":"Example","story":{"appearance":"Tall, gaunt tiefling with curled black horns, ember-red eyes and a soot-stained travelling coat; a raven feather tucked behind one horn.","traits":"Keeps a list of everyone who has wronged him. Speaks softly, then smiles when the pact does the talking.","ideals":"Freedom — no one should be owned, not by a fiend and not by a lord.","bonds":"His village, saved at a price he is still paying; the fiend who holds the debt.","flaws":"He cannot resist a bargain, even a bad one, if it is offered in the right words."},"limitedFeatures":[],"proficiencies":"Armour: Light armour\nWeapons: Simple weapons\nTools: Thieves' tools\nLanguages: Common, Infernal, Elvish","race":"Tiefling","saveProf":{"cha":true,"con":false,"dex":false,"int":false,"str":false,"wis":true},"skills":{"acr":0,"ani":0,"arc":1,"ath":0,"dec":1,"his":1,"ins":0,"inv":1,"itm":1,"med":0,"nat":0,"per":0,"prc":0,"rel":0,"slt":0,"ste":0,"sur":0},"speed":30,"spellSlots":{"1":{"max":0,"used":0},"2":{"max":0,"used":0},"3":{"max":2,"used":1},"4":{"max":0,"used":0},"5":{"max":0,"used":0},"6":{"max":0,"used":0},"7":{"max":0,"used":0},"8":{"max":0,"used":0},"9":{"max":0,"used":0}},"spellcastingAbility":"cha","spells":[{"id":"sp-eldritch","level":0,"name":"Eldritch Blast","notes":"Cantrip, 120 ft, 1d10+4 force","prepared":true},{"id":"sp-chill","level":0,"name":"Chill Touch","notes":"Cantrip, 120 ft, 1d8 necrotic","prepared":true},{"id":"sp-magehand","level":0,"name":"Mage Hand","notes":"Cantrip","prepared":true},{"id":"sp-minor","level":0,"name":"Minor Illusion","notes":"Cantrip","prepared":true},{"id":"sp-hex","level":1,"name":"Hex","notes":"1st level, concentration, +1d6 necrotic","prepared":true},{"id":"sp-witchbolt","level":1,"name":"Witch Bolt","notes":"1st level, 30 ft, 1d12 lightning","prepared":true},{"id":"sp-armour","level":1,"name":"Armor of Agathys","notes":"1st level, 5 temp HP, 5 cold damage to attackers","prepared":true},{"id":"sp-misty","level":2,"name":"Misty Step","notes":"2nd level, bonus action teleport 30 ft","prepared":true},{"id":"sp-darkness","level":2,"name":"Darkness","notes":"2nd level, concentration, magical darkness 15 ft","prepared":true},{"id":"sp-hunger","level":3,"name":"Hunger of Hadar","notes":"3rd level, concentration, 2d6 cold + 2d6 acid","prepared":true},{"id":"sp-counterspell","level":3,"name":"Counterspell","notes":"3rd level, reaction, interrupt a spell","prepared":false}],"xp":6500};

function loadExampleCharacter(){
  var existing=null; state.characters.forEach(function(x){if(x.name==="Corvum")existing=x;});
  if(existing){state.activeId=existing.id;save();renderSheet();window.scrollTo(0,0);showToast("Corvum is already in your party","--","Opening his sheet","");return;}
  var c=ensureShape(JSON.parse(JSON.stringify(EXAMPLE_CHARACTER)));
  c.id=uid();
  state.characters.push(c); state.activeId=c.id;
  /* Intent: loading the example character is an explicit upsert. */
  if(typeof recordPartyIntent==='function')recordPartyIntent({op:'upsertCharacter',character:c});
  save(); renderSheet(); window.scrollTo(0,0);
  showToast("Example character loaded","Corvum","Tiefling Warlock 5 -- HP 32/38, AC 12","");
}

