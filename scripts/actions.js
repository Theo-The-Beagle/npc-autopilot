/**
 * Actions: what an NPC can do with its action this turn, read from its dnd5e 6 items.
 *
 *  - listAttacks(actor)        every attack activity it can use as its action (melee, ranged, thrown)
 *  - listSpells(actor)         every spell it can cast right now that attacks, deals damage or forces a save for
 *                              damage on one creature, once per slot level it could use (upcasting), in the same
 *                              shape as an attack
 *  - listAreaFeatures(actor)   breath weapons and other area attacks that aren't spells (with uses or a recharge)
 *  - listSaveFeatures(actor)   features that make one creature save (Intellect Devourer's Devour Intellect and Steal
 *                              Body), with what a failure does and who they can be used on
 *  - listHeals(actor)          healing it can use as an action or bonus action (spells, potions, Second Wind)
 *  - readArea(activity)        an activity's area of effect (cone, sphere...) in feet, or null
 *  - saveFailChance(...)       the odds a creature fails a saving throw
 *  - parseMultiattack(actor)   its Multiattack feature turned into "slots" (which attacks, how many)
 *  - findBonusDisengage(actor) a bonus action that lets it Disengage (Nimble Escape, Cunning Action)
 *  - attackAt(...)             can a given attack hit a given enemy from a given square, and how well?
 *
 * WHY MULTIATTACK NEEDS READING
 * In dnd5e 6.1.1 a Multiattack is a feature with a single "utility" activity and no data about which attacks it
 * makes: that's only in its description. The SRD monsters link the attacks in the text, e.g.
 *   "makes two [[/item .mmRend0000000000]] attacks"
 *   "makes two attacks: one with its [[/item .X]]{beak} and one with its [[/item .Y]]{claws}"
 *   "makes three attacks, using [[/item .X]] or [[/item .Y]] in any combination"
 *   "makes two [[/item .X]]{melee} attacks or two [[/item .Y]]{ranged} attacks"
 * Imported monsters (Plutonium etc.) usually write plain names instead ("two greatsword attacks"), so we also match
 * the NPC's own attack names. Anything we can't read falls back to its best single attack, and says so on the card.
 */

/* -------------------------------------------- */
/*  Attacks                                      */
/* -------------------------------------------- */

/**
 * @typedef AttackOption
 * @property {string} key          "itemId.activityId", used to find it again.
 * @property {string} itemId
 * @property {string} activityId
 * @property {string} name         What the card calls it ("Longsword", or "Claws (Rake)" for a named activity).
 * @property {"melee"|"ranged"} type   dnd5e's attack type.
 * @property {number} reach        Melee reach in feet (0 for ranged weapons).
 * @property {number|null} range   Normal range for ranged or thrown attacks (feet), else null.
 * @property {number|null} long    Long range (feet); beyond normal range the attack has disadvantage.
 * @property {boolean} thrown      A melee weapon that can also be thrown (javelin, dagger, handaxe).
 * @property {number} toHit        Attack bonus.
 * @property {number} avgDamage    Average damage on a hit.
 * @property {number} quantity     How many of the weapon it carries (limits how many it can throw).
 * @property {boolean} needsAdvantage   A version of the attack for when the roll has advantage (2024 Goblins:
 *                                 "Attack with Advantage", which adds the extra damage). Only used then.
 */

/**
 * Every attack the NPC can make as its action (not bonus actions or reactions).
 * dnd5e 6: item.system.activities holds the activities; attack activities have type "attack" and
 * attack.type.value "melee" or "ranged". Ranges live on the weapon: item.system.range {value, long, reach}.
 * @param {Actor5e} actor
 * @param {object} [options]
 * @param {string} [options.activation]  "action" (its turn), or "legendary" (legendary actions: listLegendary).
 * @returns {AttackOption[]}
 */
export function listAttacks(actor, { activation="action" }={}) {
  const attacks = [];
  const usedAs = activationTest(activation);
  for ( const item of actor.items ) {
    if ( item.type === "spell" ) continue; // Spells (Fire Bolt...) come from listSpells, which checks slots and uses.
    // A weapon it has none of (all thrown, dropped, or used up) can't be used at all: not thrown, not swung.
    if ( (item.type === "weapon") && (Number(item.system.quantity ?? 1) <= 0) ) continue;
    for ( const activity of item.system.activities ?? [] ) {
      if ( activity.type !== "attack" ) continue;
      if ( !usedAs(activity) ) continue;
      if ( activity.canUse === false ) continue;
      const type = activity.attack?.type?.value === "ranged" ? "ranged" : "melee";
      const r = item.system.range ?? {};
      const modes = (item.system.attackModes ?? []).map(m => m.value);
      const thrown = (type === "melee") && modes.includes("thrown") && (Number(r.value) > 0);
      const reach = Number(r.reach) || Number(activity.range?.reach) || 5;
      // 2024 stat blocks: "Melee or Ranged Attack Roll ... reach 5 ft. or range 120 ft." (the Mage's Arcane Burst) is a
      // melee attack with a range too, used at range without being thrown.
      const rangeValue = Number(r.value) || Number(activity.range?.value) || 0;
      // (Not a thrown weapon: there the range is the throw.)
      const dual = (type === "melee") && !modes.includes("thrown") && (rangeValue > reach);
      const range = (type === "ranged") || thrown || dual ? rangeValue || null : null;
      attacks.push({
        key: `${item.id}.${activity.id}`,
        itemId: item.id,
        activityId: activity.id,
        name: (!activity.name || (activity.name === item.name)) ? item.name : `${item.name} (${activity.name})`,
        type,
        reach: type === "melee" ? reach : 0,
        range,
        long: range ? Math.max(range, Number(r.long) || 0) : null,
        thrown,
        dual,
        toHit: Math.round(averageOf(activity.labels?.toHit)),
        quantity: Number(item.system.quantity ?? 1),
        needsAdvantage: /\badvantage\b/i.test(activity.name ?? ""),
        avgDamage: (activity.labels?.damage ?? []).reduce((sum, d) => sum + averageOf(d.formula), 0)
      });
    }
  }
  return attacks;
}

/**
 * Can this attack be made against an enemy `distance` feet away, and if so how?
 * Rules used (same in 2014 and 2024): melee within reach; ranged or thrown up to long range, with disadvantage
 * beyond normal range, and with disadvantage if a hostile creature that isn't incapacitated is within 5 ft of the
 * attacker.
 * @param {AttackOption} attack
 * @param {number} distance          Distance to the target, edge to edge, in feet.
 * @param {object} context
 * @param {boolean} context.lineOfSight   Can it see the target from there (needed for ranged/thrown)?
 * @param {boolean} context.enemyAdjacent Is a hostile, able creature within 5 ft of the attacker there?
 * @param {"melee"|"ranged"|null} [context.only]  A Multiattack slot may demand one or the other.
 * @returns {{mode: string, disadvantage: boolean}|null}   mode: "melee", "ranged" or "thrown".
 */
export function attackMode(attack, distance, { lineOfSight=true, enemyAdjacent=false, only=null }={}) {
  if ( (attack.type === "melee") && (distance <= attack.reach) && (only !== "ranged") ) {
    return { mode: "melee", disadvantage: false };
  }
  if ( !attack.range || !lineOfSight || (only === "melee") ) return null;
  if ( distance > attack.long ) return null;
  return {
    mode: (attack.type === "ranged") || attack.dual ? "ranged" : "thrown",
    disadvantage: (distance > attack.range) || enemyAdjacent
  };
}

/* -------------------------------------------- */
/*  Spells                                       */
/* -------------------------------------------- */

/**
 * What a spell option adds to an AttackOption.
 * @typedef {object} SpellCast
 * @property {number} level          The level it's cast at (0 for a cantrip).
 * @property {number} baseLevel      The spell's own level.
 * @property {string|null} slot      The spell slot to spend ("spell3", "pact"), or null (cantrip, daily use, at will).
 * @property {number} scaling        Levels above its own (upcasting), for dnd5e's damage scaling.
 * @property {string|null} castItemId, castActivityId   2024 stat blocks: the "Spellcasting" cast activity to use.
 * @property {boolean} concentration
 * @property {number} cost           Roughly what spending this slot or daily use is "worth", in damage, so a caster
 *                                   doesn't burn its best slot on a small hit (0 for cantrips and at-will spells).
 */

/**
 * Lasting areas (Spirit Guardians, Moonbeam, Cloud of Daggers) are concentration spells whose damage comes later,
 * when a creature enters the area or starts (or ends) its turn there, for as long as concentration holds. Nothing
 * is rolled when they're cast, so they're worth their damage a round times this many rounds: more than one round,
 * but not many, since enemies walk out and concentration breaks.
 */
export const LASTING_ROUNDS = 1.5;

/**
 * Spells that let the caster leave chosen creatures out of the area (Spirit Guardians: "you can designate any
 * number of creatures you can see to be unaffected by it"), so allies standing in it don't matter.
 */
const CHOOSES_WHO = new Set(["spirit-guardians"]);

/** What a spell slot or daily use of that level costs when scoring (level 1: 1.2, 2: 4.8, 3: 10.8...). */
export function slotCost(level) {
  return level > 0 ? 1.2 * level * level : 0;
}

/**
 * Every spell the creature can cast right now that makes an attack roll (Fire Bolt) or simply deals damage
 * (Magic Missile) to one creature, as an action. Each comes back in the same shape as listAttacks' entries, so the
 * planner scores it the same way, plus `spell` (SpellCast) and, for damage spells, `autoHit`.
 *
 * Where the spells come from (dnd5e 6.1.1):
 *  - 2014 stat blocks and characters: spell items with a slot (system.method "spell" or "pact"), cantrips, or
 *    innate/at-will spells with their own uses (item.system.uses).
 *  - 2024 stat blocks: a "Spellcasting" feature whose "cast" activities each link a spell (activity.spell.uuid,
 *    cast at activity.spell.level) with their own uses per day. dnd5e keeps a hidden copy of each linked spell on the
 *    actor (flag dnd5e.cachedFor = the cast activity), which is what we read; casting goes through the cast activity.
 * Saves and areas come in the next steps (save spells, then templates).
 * @param {Actor5e} actor
 * @returns {AttackOption[]}
 */
export function listSpells(actor, { activation="action" }={}) {
  const out = [];
  const usedAs = activationTest(activation);
  // castLevels decides what each spell can be cast at. Already concentrating? Casting another concentration spell
  // would end the running one (dnd5e ends it without asking when it's cast with no dialog), and the running one is
  // usually still doing its job. So while it holds, only spells without concentration are offered.
  const casts = castActivities(actor);

  for ( const item of actor.items ) {
    if ( item.type !== "spell" ) continue;
    const cast = casts.get(item.id) ?? null;
    const baseLevel = Number(item.system.level) || 0;
    const needsConcentration = !!item.system.properties?.has("concentration");
    const levels = castLevels(actor, item, cast);
    if ( !levels?.length ) continue;

    for ( const activity of item.system.activities ?? [] ) {
      if ( !["attack", "damage", "save"].includes(activity.type) ) continue;
      if ( !usedAs(activity) ) continue;
      if ( !activity.damage?.parts?.length ) continue;
      // Area spells (Fireball, Cone of Cold) come back with `area` set; the planner places them (areas.js).
      const area = readArea(activity);
      if ( activity.target?.template?.type && (!area || (activity.type === "attack")) ) continue;
      // Concentration areas (Spirit Guardians, Moonbeam) hurt creatures on later turns, not when cast: "lasting".
      // The autopilot casts them and places the area; their damage is rolled from the spell's card when it happens.
      const lasting = !!area && needsConcentration;
      // Only spells aimed at a foe: not "willing creatures" or "self" (Dimension Door's damage is to the caster).
      if ( ["self", "willing", "ally"].includes(activity.target?.affects?.type) ) continue;
      // Spells whose damage only happens in special cases, which would look like a big sure hit here.
      if ( NOT_PLAIN_DAMAGE.has(item.system.identifier) ) continue;
      const units = activity.range?.units;
      const touch = ["touch", "self"].includes(units);
      const range = touch ? null : (Number(activity.range?.value) || null);
      // Areas count as ranged (a cone of cold isn't a melee attack, even though it starts at the caster).
      const type = activity.type === "attack"
        ? (activity.attack?.type?.value === "melee" ? "melee" : "ranged")
        : ((touch && !activity.target?.template?.type) ? "melee" : "ranged");
      // Save spells (Ray of Frost in 2024 is an attack; Sacred Flame, Toll the Dead, Blight are saves): which save,
      // the DC (dnd5e works it out from the caster: activity.save.dc.value), and what a success does ("half" or
      // "none" damage).
      const save = activity.type === "save" ? {
        ability: activity.save?.ability?.first?.() ?? [...(activity.save?.ability ?? [])][0] ?? "dex",
        dc: Number(activity.save?.dc?.value) || 10,
        onSave: activity.damage?.onSave === "half" ? "half" : "none"
      } : null;
      if ( save && !CONFIG.DND5E.abilities[save.ability] ) continue;
      if ( (type === "ranged") && !range && !area ) continue;

      for ( const { level, slot, daily } of levels ) {
        // Upcasting only through slots; a cached 2024 copy already has its fixed level built in.
        // A spell that doesn't get stronger with a higher slot is only offered at its lowest one.
        if ( slot && (level > baseLevel) && !activity.canScale ) continue;
        const scaling = slot ? Math.max(0, level - baseLevel) : 0;
        // dnd5e's damage labels already include cantrip scaling (Fire Bolt 2d10 for a 9th-level caster), so use
        // them at the spell's own level; for an upcast, DamageData#scaledFormula(levels above) adds the extra dice.
        const labels = activity.labels?.damage ?? [];
        let avg = scaling
          ? activity.damage.parts.reduce((sum, part) => sum + averageOf(part.scaledFormula?.(scaling) ?? part.formula), 0)
          : labels.reduce((sum, d) => sum + averageOf(d.formula), 0);
        if ( !avg ) avg = activity.damage.parts.reduce((sum, part) => sum + averageOf(part.formula), 0);
        // Magic Missile: dnd5e rolls one dart (1d4 + 1); the spell fires three, plus one per level above 1st.
        const darts = (item.system.identifier === "magic-missile") ? 3 + (level - baseLevel) : 1;
        out.push({
          key: `${item.id}.${activity.id}@${slot ?? level}`,
          itemId: item.id,
          activityId: activity.id,
          name: (level > baseLevel) && slot ? `${item.name} (${ordinal(level)} level)` : item.name,
          type,
          reach: type === "melee" ? 5 : 0,
          range,
          long: range,
          thrown: false,
          toHit: activity.type === "attack" ? Math.round(averageOf(activity.labels?.toHit)) : null,
          autoHit: activity.type === "damage",
          save,
          area,
          darts,
          quantity: 1,
          needsAdvantage: false,
          avgDamage: avg * darts,
          lasting,
          choosesWho: lasting && CHOOSES_WHO.has(item.system.identifier),
          spell: {
            level, baseLevel, slot, scaling,
            castItemId: cast?.item.id ?? null, castActivityId: cast?.id ?? null,
            concentration: needsConcentration,
            cost: (slot || daily) ? slotCost(level) : 0
          }
        });
      }
    }
  }
  return out;
}

/**
 * 2024 stat blocks cast through a feature's "cast" activities. Each links a spell, and dnd5e keeps a hidden copy of
 * that spell on the actor (CastActivity#cachedSpell). This maps each copy's item id to the cast activity that casts it.
 * @param {Actor5e} actor
 * @returns {Map<string, Activity>}
 */
function castActivities(actor) {
  const casts = new Map();
  for ( const item of actor.items ) {
    for ( const act of item.system.activities ?? [] ) {
      if ( act.type !== "cast" ) continue;
      const cached = act.cachedSpell;
      if ( cached ) casts.set(cached.id, act);
    }
  }
  return casts;
}

/**
 * Which levels a spell can be cast at right now, and what each spends. Shared by damage spells and healing spells.
 *  - a 2024 cast activity: its own fixed level, spending its uses per day (if it has any);
 *  - a cantrip: level 0, free;
 *  - innate or at-will spells: their own level, spending the spell's own uses (if it has any);
 *  - otherwise every slot level at or above the spell's with a slot left, plus pact slots.
 * Spells needing concentration are left out while the caster is already concentrating (casting one would end the
 * running spell). A player character's levelled spells cast with slots must be prepared (dnd5e: prepared 1, or 2 =
 * always); NPC stat blocks don't track preparing.
 * @param {Actor5e} actor
 * @param {Item5e} item          The spell.
 * @param {Activity|null} cast   Its 2024 cast activity, if it has one (castActivities).
 * @returns {{level: number, slot: string|null, daily?: boolean}[]|null}  null if it can't be cast at all.
 */
function castLevels(actor, item, cast) {
  if ( !cast && item.getFlag("dnd5e", "cachedFor") ) return null; // A cached copy whose cast activity is gone.
  const baseLevel = Number(item.system.level) || 0;
  const method = item.system.method ?? "spell";
  const concentrating = (actor.concentration?.effects?.size ?? 0) > 0;
  if ( item.system.properties?.has("concentration") && concentrating ) return null;
  if ( !cast && (actor.type === "character") && (method === "spell") && (baseLevel > 0)
    && !(Number(item.system.prepared) > 0) ) return null;

  const slots = actor.system.spells ?? {};
  const levels = [];
  if ( cast ) {
    if ( cast.canUse === false ) return null;
    if ( cast.uses?.max && !(cast.uses.value > 0) ) return null;
    levels.push({ level: Number(cast.spell?.level) || baseLevel, slot: null, daily: !!cast.uses?.max });
  } else if ( baseLevel === 0 ) levels.push({ level: 0, slot: null });
  else if ( ["innate", "atwill"].includes(method) ) {
    if ( item.system.uses?.max && !(item.system.uses.value > 0) ) return null;
    levels.push({ level: baseLevel, slot: null, daily: !!item.system.uses?.max });
  } else {
    for ( let l = baseLevel; l <= 9; l++ ) {
      if ( (method !== "pact") && (slots[`spell${l}`]?.value > 0) && (slots[`spell${l}`]?.max > 0) ) {
        levels.push({ level: l, slot: `spell${l}` });
      }
    }
    const pact = slots.pact;
    if ( (pact?.value > 0) && (pact.level >= baseLevel) ) levels.push({ level: pact.level, slot: "pact" });
  }
  return levels;
}

/* -------------------------------------------- */
/*  Healing                                      */
/* -------------------------------------------- */

/**
 * @typedef HealOption
 * @property {string} key           "itemId.activityId@slot", to find it again.
 * @property {string} itemId
 * @property {string} activityId
 * @property {string} name          "Cure Wounds", "Cure Wounds (2nd level)", "Potion of Healing", "Second Wind".
 * @property {"action"|"bonus"} activation
 * @property {number} range         How far away the creature it heals can be, in feet (touch = 5).
 * @property {boolean} selfOnly     Only heals the user (Second Wind, a "Self" feature).
 * @property {number} avgHeal       Average hit points restored.
 * @property {number} cost          What spending it is worth when scoring (a slot, a daily use, a potion).
 * @property {object|null} spell    As for damage spells: {level, baseLevel, slot, scaling, castItemId, castActivityId}.
 * @property {boolean} skipsUndead  Has no effect on undead or constructs (2014 Cure Wounds and Healing Word say so).
 */

/**
 * Everything the creature can use right now to restore hit points, as an action or a bonus action.
 * dnd5e 6.1.1: healing is a "heal" activity (HealActivity) whose `healing` field is the formula. dnd5e's own labels
 * already work out the numbers (labels.damage[0].formula: "1d8 + 3" for Cure Wounds with +3), so we average those.
 * Where it comes from:
 *  - spells, cast with a slot, per day or at will (castLevels, the same rules as damage spells), upcast if the
 *    healing gets bigger with the slot (Cure Wounds: +1d8 a level in 2014, +2d8 in 2024);
 *  - features with uses (Second Wind) and consumables (a Potion of Healing), while they have uses or are in stock.
 * Healing that needs a reaction, or takes a minute or more (Lay on Hands is an action; Prayer of Healing takes
 * 10 minutes), isn't offered in combat beyond action and bonus action.
 * @param {Actor5e} actor
 * @returns {HealOption[]}
 */
export function listHeals(actor) {
  const out = [];
  const casts = castActivities(actor);
  for ( const item of actor.items ) {
    const isSpell = item.type === "spell";
    const cast = isSpell ? (casts.get(item.id) ?? null) : null;
    // The 2014 healing spells say "This spell has no effect on undead or constructs" (the 2024 ones dropped it). The
    // item's own text decides, so a world mixing 2014 and 2024 spells gets each one right.
    const skipsUndead = /no effect on undead or constructs/i.test(item.system.description?.value ?? "");
    for ( const activity of item.system.activities ?? [] ) {
      if ( activity.type !== "heal" ) continue;
      const activation = activity.activation?.type;
      if ( !["action", "bonus"].includes(activation) ) continue;
      if ( !activity.healing?.formula ) continue;  // Healing with no roll (it only ends a condition).
      // How far: touch reaches the next square; "self" (or affecting only itself) means it can only heal itself.
      const units = activity.range?.units;
      const selfOnly = (units === "self") || (activity.target?.affects?.type === "self");
      const range = selfOnly ? 0 : (units === "touch" ? 5 : (Number(activity.range?.value) || 5));
      // Area healing (Mass Healing Word heals up to six) is weighed here as healing one creature: a fair floor.
      const base = averageOf(activity.labels?.damage?.[0]?.formula ?? activity.healing.formula);
      const common = { itemId: item.id, activityId: activity.id, activation, range, selfOnly };

      if ( isSpell ) {
        const levels = castLevels(actor, item, cast);
        if ( !levels?.length ) continue;
        const baseLevel = Number(item.system.level) || 0;
        for ( const { level, slot, daily } of levels ) {
          if ( slot && (level > baseLevel) && !activity.canScale ) continue;
          const scaling = slot ? Math.max(0, level - baseLevel) : 0;
          // Extra dice from a higher slot: DamageData#scaledFormula gives the upcast formula ("3d8 + @mod"); the
          // difference from the normal one is what the bigger slot adds.
          let extra = 0;
          if ( scaling && activity.healing.scaledFormula ) {
            const data = activity.getRollData?.() ?? {};
            const raw = f => averageOf(Roll.replaceFormulaData(f, data, { missing: "0" }));
            extra = raw(activity.healing.scaledFormula(scaling)) - raw(activity.healing.formula);
          }
          out.push({
            ...common,
            key: `${item.id}.${activity.id}@${slot ?? level}`,
            name: (level > baseLevel) && slot ? `${item.name} (${ordinal(level)} level)` : item.name,
            avgHeal: base + Math.max(0, extra),
            cost: (slot || daily) ? slotCost(level) : 0,
            skipsUndead,
            spell: { level, baseLevel, slot, scaling, castItemId: cast?.item.id ?? null, castActivityId: cast?.id ?? null }
          });
        }
        continue;
      }

      // Features and consumables: their uses (on the activity or the item), and a consumable has to be in stock.
      const uses = activity.uses?.max ? activity.uses : item.system.uses;
      if ( uses?.max && !(uses.value > 0) ) continue;
      if ( (item.type === "consumable") && !(Number(item.system.quantity) > 0) ) continue;
      out.push({
        ...common,
        key: `${item.id}.${activity.id}`,
        name: item.name,
        avgHeal: base,
        // A potion or a limited use is worth keeping for when it matters: about as much as a 1st-level slot.
        cost: ((item.type === "consumable") || uses?.max) ? slotCost(1) : 0,
        skipsUndead,
        spell: null
      });
    }
  }
  return out;
}

/**
 * The chance a creature fails a saving throw: d20 + its save bonus against the DC. Saves have no automatic
 * success or failure on a 20 or a 1 (both rule sets). Paralyzed, stunned, unconscious and petrified creatures (and
 * a character at 0 HP, who is unconscious) fail Strength and Dexterity saves automatically.
 * @param {Actor5e} actor        The creature making the save.
 * @param {string} ability       "dex", "wis"...
 * @param {number} dc
 * @param {object} [options]
 * @param {boolean} [options.downed]   A character at 0 HP.
 * @returns {number} 0..1
 */
export function saveFailChance(actor, ability, dc, { downed=false }={}) {
  const helpless = downed || ["paralyzed", "stunned", "unconscious", "petrified"].some(s => actor?.statuses?.has(s));
  if ( helpless && ["str", "dex"].includes(ability) ) return 1;
  const bonus = Number(actor?.system.abilities?.[ability]?.save?.value) || 0;
  // Fails on a d20 roll below DC - bonus: (DC - bonus - 1) of the 20 faces.
  return Math.clamp((dc - bonus - 1) / 20, 0, 1);
}

/**
 * An activity's area of effect, from dnd5e's target.template data, in feet:
 *   {shape: "circle"|"cone"|"line"|"rect"|"emanation", size, width, fromSelf, range, label}
 * `size` is the radius (circle, emanation), length (cone, line) or side (rect); `width` a line's width. `fromSelf`:
 * it starts at the creature (a breath weapon's cone, "Self (15-foot cube)"); otherwise it's placed at a point up to
 * `range` away (Fireball's sphere). Rings, walls and unknown shapes come back null (not placed by the autopilot).
 * @param {Activity} activity
 * @returns {object|null}
 */
export function readArea(activity) {
  const template = activity.target?.template;
  if ( !template?.type ) return null;
  // dnd5e maps its area types to template shapes: sphere/cylinder -> circle, cube/square -> rect, line -> ray,
  // radius -> emanation (around the creature). Walls and rings aren't placed.
  if ( template.type === "wall" ) return null;
  const shape = { circle: "circle", cone: "cone", ray: "line", rect: "rect", emanation: "emanation" }[
    CONFIG.DND5E.areaTargetTypes[template.type]?.template];
  if ( !shape ) return null;
  const toFeet = v => {
    const n = Number(v) || 0;
    if ( !n ) return 0;
    const units = template.units || "ft";
    if ( units === "ft" ) return n;
    return dnd5e.utils?.convertLength?.(n, units, { to: "ft", legacy: false })?.value ?? 0;
  };
  const size = toFeet(template.size);
  if ( !size ) return null;
  const units = activity.range?.units;
  const fromSelf = (shape === "emanation") || ["self", "", undefined, null].includes(units) || !Number(activity.range?.value);
  if ( (units === "touch") && !["cone", "line"].includes(shape) ) return null;
  return {
    shape, size,
    width: shape === "line" ? (toFeet(template.width) || 5) : 0,
    fromSelf,
    range: fromSelf ? 0 : Number(activity.range.value) || 0,
    label: template.label ?? ""
  };
}

/**
 * Breath weapons and other area attacks that aren't spells: a feature's "save" (or "damage") activity with an area,
 * used as an action, that has a use left. Recharge abilities (Recharge 5-6) keep their charge in the item's uses:
 * 1/1 when charged, 0/1 once used (dnd5e rolls the recharge; see "Roll recharge for the autopilot" in step 4).
 * Same shape as a spell option from listSpells (with `area` and `save`, no `spell`).
 * @param {Actor5e} actor
 * @returns {AttackOption[]}
 */
export function listAreaFeatures(actor, { activation="action" }={}) {
  const out = [];
  const usedAs = activationTest(activation);
  for ( const item of actor.items ) {
    if ( item.type === "spell" ) continue;
    const itemUses = item.system.uses;
    if ( itemUses?.max && !(itemUses.value > 0) ) continue; // Used up / not recharged.
    for ( const activity of item.system.activities ?? [] ) {
      if ( !["save", "damage"].includes(activity.type) ) continue;
      if ( !usedAs(activity) ) continue;
      if ( activity.canUse === false ) continue;
      if ( activity.uses?.max && !(activity.uses.value > 0) ) continue;
      if ( !activity.damage?.parts?.length ) continue;
      const area = readArea(activity) ?? aroundSelf(activity, item);
      if ( !area ) continue;
      const save = activity.type === "save" ? {
        ability: activity.save?.ability?.first?.() ?? [...(activity.save?.ability ?? [])][0] ?? "dex",
        dc: Number(activity.save?.dc?.value) || 10,
        onSave: activity.damage?.onSave === "half" ? "half" : "none"
      } : null;
      if ( save && !CONFIG.DND5E.abilities[save.ability] ) continue;
      const recharge = (itemUses?.recovery ?? []).some(r => r.period === "recharge");
      out.push({
        key: `${item.id}.${activity.id}`,
        itemId: item.id,
        activityId: activity.id,
        name: (!activity.name || (activity.name === item.name) || ["Cast", "Save"].includes(activity.name))
          ? item.name : `${item.name} (${activity.name})`,
        type: "ranged", reach: 0, range: area.range || null, long: area.range || null, thrown: false,
        toHit: null, autoHit: activity.type === "damage", save, area, darts: 1, quantity: 1, needsAdvantage: false,
        avgDamage: (activity.labels?.damage ?? []).reduce((sum, d) => sum + averageOf(d.formula), 0),
        recharge,
        // A limited-use feature (not a recharge) costs a little, so it isn't wasted on a scrap.
        feature: { cost: (itemUses?.max && !recharge) ? 2 : 0 }
      });
    }
  }
  return out;
}

/**
 * How much a condition from a failed save is worth when scoring, in points of damage (roughly: how much it takes the
 * target out of the fight until it ends). Conditions not listed count for nothing.
 */
const CONDITION_WORTH = { unconscious: 10, paralyzed: 10, petrified: 10, stunned: 8, incapacitated: 6, restrained: 3,
  blinded: 3, charmed: 3, frightened: 2, poisoned: 2, grappled: 1, prone: 1 };

/** dnd5e size keys by the word a stat block uses. */
const SIZE_WORDS = { tiny: "tiny", small: "sm", medium: "med", large: "lg", huge: "huge", gargantuan: "grg" };

/**
 * Features (not spells) that make ONE creature save, used as an action: the Intellect Devourer's Devour Intellect
 * (Int save, psychic damage, Stunned on a failure) and Steal Body (Int save, no damage; it takes over a helpless
 * target). Same shape as a save spell from listSpells (with `save`, no `spell` and no `area`), plus:
 *  - onFail {statuses, effectIds, worth, kills}  what a failure does: the conditions it gives (from the activity's
 *    effects, else the "Failure:" text), worth (CONDITION_WORTH, for scoring), and kills: the text says the target is
 *    possessed, has its brain consumed, dies or is killed (so a failure takes it out for good).
 *  - requires {statuses, maxHp, sizes, types}  who it can be used on, read from the targeting text: "one Small or
 *    Medium creature within 5 feet that has the Incapacitated condition, is a Humanoid or Beast, and has 10 Hit Points
 *    or fewer". Null when the text sets no limits.
 * Imported stat blocks (Plutonium) often leave the activity's range as "Self", so the reach comes from the text
 * ("within 5 feet"), else 5 ft. Saves that reach further than 10 ft count as ranged.
 * @param {Actor5e} actor
 * @returns {AttackOption[]}
 */
export function listSaveFeatures(actor, { activation="action" }={}) {
  const out = [];
  const usedAs = activationTest(activation);
  for ( const item of actor.items ) {
    if ( item.type === "spell" ) continue;
    const itemUses = item.system.uses;
    if ( itemUses?.max && !(itemUses.value > 0) ) continue;
    for ( const activity of item.system.activities ?? [] ) {
      if ( activity.type !== "save" ) continue;
      if ( !usedAs(activity) || (activity.canUse === false) ) continue;
      if ( activity.uses?.max && !(activity.uses.value > 0) ) continue;
      // Areas are listAreaFeatures' job.
      if ( activity.target?.template?.type || aroundSelf(activity, item) ) continue;
      if ( ["self", "willing", "ally"].includes(activity.target?.affects?.type) ) continue;
      if ( Number(activity.target?.affects?.count) > 1 ) continue;
      const save = {
        ability: activity.save?.ability?.first?.() ?? [...(activity.save?.ability ?? [])][0] ?? "dex",
        dc: Number(activity.save?.dc?.value) || 10,
        onSave: activity.damage?.onSave === "half" ? "half" : "none"
      };
      if ( !CONFIG.DND5E.abilities[save.ability] ) continue;

      const text = String(item.system.description?.value ?? "").replace(/&amp;/g, "&");
      const plain = text.replace(/&Reference\[condition=(\w+)[^\]]*\]/gi, "$1").replace(/@\w+\[([^|\]]+)[^\]]*\]/g, "$1")
        .replace(/\[\[[^\]]*\]\]/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      const [targeting, failure=""] = plain.split(/\bFailure:/i);
      const reachText = Number(targeting.match(/within (\d+) (?:feet|ft)/i)?.[1]) || 0;
      const reach = ((activity.range?.units === "ft") && Number(activity.range?.value)) || reachText || 5;
      const melee = reach <= 10;

      // What a failure does.
      const effectIds = [];
      const statuses = new Set();
      for ( const ref of activity.effects ?? [] ) {
        if ( ref.onSave ) continue; // Applies on a success too: not something the failure adds.
        const effect = item.effects.get(ref._id ?? ref.id);
        if ( !effect ) continue;
        effectIds.push(effect.id);
        for ( const st of effect.statuses ?? [] ) statuses.add(st);
      }
      if ( !effectIds.length ) {
        for ( const m of failure.matchAll(/\b(\w+) condition\b/gi) ) {
          const id = m[1].toLowerCase();
          if ( CONFIG.statusEffects.some(s => s.id === id) ) statuses.add(id);
        }
      }
      const kills = /\b(possesses|consumes its brain|dies|is killed|killing it)\b/i.test(failure);
      const worth = Math.max(0, ...[...statuses].map(st => CONDITION_WORTH[st] ?? 0));

      // Who it can be used on.
      const requires = {};
      const needs = [...targeting.matchAll(/has the (\w+) condition/gi)].map(m => m[1].toLowerCase());
      if ( needs.length ) requires.statuses = needs;
      const maxHp = Number(targeting.match(/(\d+) Hit Points or fewer/i)?.[1]);
      if ( maxHp ) requires.maxHp = maxHp;
      const sizes = targeting.match(/one ((?:(?:tiny|small|medium|large|huge|gargantuan)(?:,? or |, )?)+) creature/i)?.[1];
      if ( sizes ) requires.sizes = [...sizes.toLowerCase().matchAll(/tiny|small|medium|large|huge|gargantuan/g)].map(m => SIZE_WORDS[m[0]]);
      const types = targeting.match(/is an? ([A-Za-z]+(?:,? or (?:an? )?[A-Za-z]+|, (?:an? )?[A-Za-z]+)*)/i)?.[1];
      if ( types ) {
        const known = [...types.toLowerCase().matchAll(/[a-z]+/g)].map(m => m[0]).filter(w => CONFIG.DND5E.creatureTypes[w]);
        if ( known.length ) requires.types = known;
      }

      out.push({
        key: `${item.id}.${activity.id}`,
        itemId: item.id,
        activityId: activity.id,
        name: (!activity.name || (activity.name === item.name) || ["Save"].includes(activity.name))
          ? item.name : `${item.name} (${activity.name})`,
        type: melee ? "melee" : "ranged",
        reach: melee ? reach : 0,
        range: melee ? null : reach,
        long: melee ? null : reach,
        thrown: false,
        toHit: null, autoHit: false, save, area: null, darts: 1, quantity: 1, needsAdvantage: false,
        avgDamage: (activity.labels?.damage ?? []).reduce((sum, d) => sum + averageOf(d.formula), 0),
        noDamage: !activity.damage?.parts?.length,
        onFail: { statuses: [...statuses], effectIds, worth, kills },
        requires: foundry.utils.isEmpty(requires) ? null : requires,
        feature: { cost: itemUses?.max ? 2 : 0 }
      });
    }
  }
  return out;
}

/**
 * Can a save feature be used on this creature at all (listSaveFeatures' `requires`)? A character at 0 HP counts as
 * Incapacitated (it's unconscious). Characters without a creature type count as Humanoid.
 * @param {object|null} requires
 * @param {Actor5e} actor
 * @param {{downed?: boolean}} [options]
 * @returns {boolean}
 */
export function meetsRequirements(requires, actor, { downed=false }={}) {
  if ( !requires ) return true;
  if ( !actor ) return false;
  const hp = Number(actor.system.attributes?.hp?.value) || 0;
  if ( requires.maxHp && (hp > requires.maxHp) ) return false;
  if ( requires.sizes && !requires.sizes.includes(actor.system.traits?.size) ) return false;
  if ( requires.types ) {
    const type = actor.system.details?.type?.value || (actor.type === "character" ? "humanoid" : null);
    if ( !requires.types.includes(type) ) return false;
  }
  for ( const st of requires.statuses ?? [] ) {
    // Unconscious, stunned, paralyzed and petrified all include Incapacitated.
    const incap = ["incapacitated", "unconscious", "stunned", "paralyzed", "petrified"].some(s => actor.statuses?.has(s));
    if ( (st === "incapacitated") ? !(incap || downed) : !actor.statuses?.has(st) ) return false;
  }
  return true;
}

/**
 * Does an activity get used as this kind of action? "action" also takes activities with no activation set.
 * @param {string} activation   "action" or "legendary".
 * @returns {(activity: Activity) => boolean}
 */
function activationTest(activation) {
  if ( activation === "action" ) return activity => ["action", ""].includes(activity.activation?.type ?? "");
  return activity => activity.activation?.type === activation;
}

/**
 * A save that hits "each creature within 10 feet" of the creature, with no area set on the activity (the 2014
 * dragon's Wing Attack): treated as an emanation of the activity's range around it.
 * @returns {object|null}  Same shape as readArea's result.
 */
function aroundSelf(activity, item) {
  if ( activity.type !== "save" || activity.target?.template?.type ) return null;
  const size = Number(activity.range?.value) || 0;
  if ( !size || (activity.range?.units !== "ft") || activity.target?.affects?.count ) return null;
  if ( !/each creature within/i.test(item.system.description?.value ?? "") ) return null;
  return { shape: "emanation", size, width: 0, fromSelf: true, range: 0, label: "" };
}

/**
 * @typedef {object} LegendaryInfo
 * @property {string} itemId       The legendary action's feature (Tail Attack, Wing Attack, Fiery Rays, Pounce).
 * @property {string} activityId   Its activity: using it spends the legendary actions (dnd5e does that itself).
 * @property {string} name
 * @property {number} cost         Legendary actions it costs (activation.value).
 * @property {boolean} linked      It makes another of the creature's attacks (Tail Attack: "makes a tail attack"),
 *                                 so the feature is used first to spend the actions, then that attack is rolled.
 * @property {number} move         Share of its speed it may move first (Pounce: "moves up to half its Speed": 0.5).
 */

/**
 * The legendary actions a creature could take right now, as attack, spell and area options (the same shape as
 * listAttacks / listSpells / listAreaFeatures), each with a `legendary` entry (LegendaryInfo).
 *
 * dnd5e 6.1.1 keeps legendary actions in actor.system.resources.legact {max, spent, value}; each option is an
 * activity with activation.type "legendary" and activation.value its cost, and using it spends them. They come back
 * at the end of the creature's own turn (NPCData#recoverCombatUses, period "turnEnd").
 * Read three ways:
 *  - an attack, spell or area save that is itself the legendary action (Wing Attack; a 2024 dragon's Fiery Rays,
 *    which casts Scorching Ray: dnd5e's hidden copy of the spell carries the legendary activation);
 *  - a feature whose text links another attack, "makes a [[/item Tail]] attack" (2014 Tail Attack, 2024 Pounce);
 *  - anything else (Detect, Command) isn't used by the autopilot.
 * @param {Actor5e} actor
 * @param {object} [options]
 * @param {boolean} [options.anyCost]  Ignore what's left (re-checking a linked action that has already spent it).
 * @returns {AttackOption[]}
 */
export function listLegendary(actor, { anyCost=false }={}) {
  const left = anyCost ? Infinity : (Number(actor.system.resources?.legact?.value) || 0);
  if ( !left ) return [];
  const out = [];
  const costOf = activity => Math.max(1, Number(activity?.activation?.value) || 1);
  const usable = (item, activity) => (activity.canUse !== false)
    && !(activity.uses?.max && !(activity.uses.value > 0)) && !(item.system.uses?.max && !(item.system.uses.value > 0));

  // ---- The action itself attacks, casts or makes creatures save ----------------------------------------------------
  const direct = [...listAttacks(actor, { activation: "legendary" }), ...listSpells(actor, { activation: "legendary" }),
    ...listAreaFeatures(actor, { activation: "legendary" })];
  for ( const option of direct ) {
    // A cast spell: the cast activity is what's used (and what spends the actions).
    const itemId = option.spell?.castItemId ?? option.itemId;
    const activityId = option.spell?.castActivityId ?? option.activityId;
    const item = actor.items.get(itemId);
    const activity = item?.system.activities?.get(activityId);
    if ( !activity || !usable(item, activity) ) continue;
    const cost = costOf(activity);
    if ( cost > left ) continue;
    out.push({ ...option, key: `L:${option.key}`,
      legendary: { itemId, activityId, name: item.name, cost, linked: false, move: 0 } });
  }

  // ---- The action makes one of its other attacks ----------------------------------------------------------------
  const attacks = listAttacks(actor);
  for ( const item of actor.items ) {
    for ( const activity of item.system.activities ?? [] ) {
      if ( (activity.activation?.type !== "legendary") || !["utility", ""].includes(activity.type) ) continue;
      if ( !usable(item, activity) ) continue;
      const cost = costOf(activity);
      if ( cost > left ) continue;
      const text = item.system.description?.value ?? "";
      const linked = linkedItem(actor, text);
      if ( !linked ) continue;
      const move = /moves? up to half (?:its|their) speed/i.test(text.replace(/<[^>]+>/g, "")) ? 0.5 : 0;
      for ( const option of attacks.filter(a => a.itemId === linked.id) ) {
        out.push({ ...option, key: `L:${activity.id}:${option.key}`,
          legendary: { itemId: item.id, activityId: activity.id, name: item.name, cost, linked: true, move } });
      }
    }
  }
  return out;
}

/**
 * The item a legendary action's text links with dnd5e's item enricher: [[/item .3AymdEL9N4S8M06R]] (an id on the
 * same actor, after the dot) or [[/item Rend]] (a name or identifier).
 * @param {Actor5e} actor
 * @param {string} text   The feature's description (HTML).
 * @returns {Item5e|null}
 */
function linkedItem(actor, text) {
  const match = text.match(/\[\[\/item\s+([^\]]+?)\]\]/i);
  if ( !match ) return null;
  const ref = match[1].trim();
  if ( ref.startsWith(".") ) return actor.items.get(ref.slice(1)) ?? null;
  const lower = ref.toLowerCase();
  return actor.items.find(i => (i.system.identifier === lower) || (i.name.toLowerCase() === lower)) ?? null;
}

/** Spell identifiers whose damage roll isn't the spell's normal effect (Power Word Kill: only above 100 HP). */
const NOT_PLAIN_DAMAGE = new Set(["power-word-kill", "dimension-door"]);

/** "1st", "2nd", "3rd", "4th"... */
function ordinal(n) {
  const rules = new Intl.PluralRules(game.i18n.lang, { type: "ordinal" });
  const suffix = { one: "st", two: "nd", few: "rd", other: "th" }[rules.select(n)] ?? "th";
  return `${n}${suffix}`;
}

/**
 * Chance to hit: d20 + bonus >= AC, a natural 1 always misses and a natural 20 always hits (5%..95%).
 * edge: -1 (or true) disadvantage, both dice must hit: p squared; 1 advantage, either die: 1 - (1 - p) squared.
 */
export function hitChance(toHit, ac, edge=0) {
  const p = Math.clamp((21 - (ac - toHit)) / 20, 0.05, 0.95);
  if ( (edge === true) || (edge === -1) ) return p * p;
  if ( edge === 1 ) return 1 - ((1 - p) * (1 - p));
  return p;
}

/**
 * Average of a roll formula ("1d6 + 3" -> 6.5). Unknown or empty formulas count as 0.
 * Uses Foundry's Roll#evaluateSync({minimize|maximize}) so it understands any dice formula.
 */
export function averageOf(formula) {
  if ( !formula ) return 0;
  try {
    const clean = String(formula).replace(/^\s*\+/, "");
    const min = new Roll(clean).evaluateSync({ minimize: true, strict: false }).total;
    const max = new Roll(clean).evaluateSync({ maximize: true, strict: false }).total;
    return (min + max) / 2;
  } catch {
    return 0;
  }
}

/* -------------------------------------------- */
/*  Multiattack                                  */
/* -------------------------------------------- */

/**
 * @typedef MultiattackRoutine
 * One way of making a Multiattack.
 * @property {string} itemId       The Multiattack feature (used first, so the chat shows "uses Multiattack").
 * @property {string} activityId   Its utility activity, or null if it has none.
 * @property {{keys: string[], only: "melee"|"ranged"|null}[]} slots   One entry per attack: which attacks may fill
 *                                 it (AttackOption keys) and whether it must be melee or ranged.
 */

const NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  once: 1, twice: 2, thrice: 3 };

/**
 * Read the NPC's Multiattack (a feature whose name or identifier is "multiattack") into routines.
 * @param {Actor5e} actor
 * @param {AttackOption[]} attacks   From listAttacks(actor).
 * @returns {MultiattackRoutine[]}   Empty if it has no Multiattack or we couldn't read it.
 */
export function parseMultiattack(actor, attacks) {
  const feature = actor.items.find(i => (i.system.identifier === "multiattack") || /^multiattack\b/i.test(i.name));
  if ( !feature ) return [];
  const activity = [...(feature.system.activities ?? [])][0] ?? null;
  const routines = readMultiattackText(feature.system.description?.value ?? "", actor.items, attacks);
  return routines.map(slots => ({ itemId: feature.id, activityId: activity?.id ?? null, name: feature.name, slots }));
}

/**
 * The text-reading part of parseMultiattack, kept free of Foundry documents so it can be tested on its own.
 * @param {string} html                      The feature's description.
 * @param {Iterable<{id: string, name: string}>} items   All the NPC's items (to resolve links by id or name).
 * @param {AttackOption[]} attacks
 * @returns {{keys: string[], only: string|null}[][]}   A list of routines, each a list of slots.
 */
export function readMultiattackText(html, items, attacks) {
  const itemList = [...items];
  // item id -> the attack keys it provides (an item can have more than one attack activity).
  const keysFor = new Map();
  for ( const a of attacks ) keysFor.set(a.itemId, [...(keysFor.get(a.itemId) ?? []), a.key]);
  const byName = name => itemList.find(i => i.name.toLowerCase() === String(name).trim().toLowerCase());

  // ---- 1. Normalise the text: links become ⟦itemId⟧, numbers become digits ------------------------------------
  let s = String(html);
  const mark = id => (id ? ` ⟦${id}⟧ ` : " ");
  s = s.replace(/\[\[\s*\/item\s+\.?([^\]\s]+)\s*\]\](?:\{[^}]*\})?/gi, (m, ref) => {
    const item = itemList.find(i => i.id === ref) ?? byName(ref.replace(/^\./, ""));
    return mark(item?.id);
  });
  s = s.replace(/@UUID\[[^\]]*?Item\.([A-Za-z0-9]{16})\](?:\{([^}]*)\})?/g, (m, id, label) =>
    itemList.some(i => i.id === id) ? mark(id) : ` ${label ?? ""} `);
  s = s.replace(/@Item\[([^\]]+)\](?:\{([^}]*)\})?/g, (m, ref, label) => {
    const item = itemList.find(i => i.id === ref) ?? byName(ref);
    return item ? mark(item.id) : ` ${label ?? ref} `;
  });
  s = s.replace(/\[\[[^\]]*\]\](?:\{([^}]*)\})?/g, (m, label) => ` ${label ?? "it"} `); // [[lookup @name]] etc.
  s = s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
  // Lower-case the words but not the ⟦itemId⟧ markers (Foundry ids are case-sensitive).
  s = s.split(/(⟦\w+⟧)/).map((part, i) => (i % 2 ? part : part.toLowerCase())).join("");

  // Plain-text names of its attacks ("two greatsword attacks"), longest names first; plurals too.
  const named = [...new Set(attacks.map(a => a.itemId))]
    .map(id => itemList.find(i => i.id === id))
    .filter(Boolean)
    .sort((a, b) => b.name.length - a.name.length);
  for ( const item of named ) {
    const name = item.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(`(^|[^\\w⟦])${name}(?:e?s)?(?![\\w⟧])`, "g"), (m, pre) => `${pre}${mark(item.id)}`);
  }
  s = s.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|once|twice|thrice)\b/g, w => String(NUMBERS[w]));
  s = s.replace(/\s+/g, " ");

  // "a bite attack" -> "1 bite attack".
  s = s.replace(/\ban? (?=⟦)/g, "1 ");

  // Leave out what the autopilot doesn't play (yet): swaps ("can replace one attack with...", "in place of one
  // longsword attack") and conditions ("or 3 slam attacks if it used hasten", "if it has a shortsword drawn, it can
  // also..."). It plays the plain routine instead, which is always legal.
  s = s.replace(/,? or [^.]*?\bif\b[^.]*/g, "");
  s = s.split(/(?<=\.)\s+/).filter(x => !/\b(in place of|replaces?|instead of|if)\b/.test(x)).join(" ");

  // ---- 2. Read the patterns ------------------------------------------------------------------------------------
  // The SRD sometimes drops the verb ("the tyrannosaurus two attacks: ..."), so "makes" is optional throughout.
  const IDS = "((?:⟦\\w+⟧ ?(?:,|or|and)? ?)+)"; // One or more attacks: "⟦A⟧", "⟦A⟧ or ⟦B⟧", "⟦A⟧, ⟦B⟧ and ⟦C⟧".
  const idsIn = text => [...text.matchAll(/⟦(\w+)⟧/g)].map(m => m[1]).filter(id => keysFor.has(id));
  const slot = (ids, only=null) => ({ keys: ids.flatMap(id => keysFor.get(id) ?? []), only });
  const repeat = (n, make) => Array.from({ length: n }, make);
  const routines = [];
  const take = re => { // Find all matches, then blank them out so later patterns don't read them again.
    const found = [...s.matchAll(re)];
    s = s.replace(re, " | ");
    return found;
  };

  // A. "makes 3 attacks, using ⟦A⟧ or ⟦B⟧ in any combination" -> 3 slots, each A or B.
  for ( const m of take(/(?:makes )?(\d+) (?:(melee|ranged) )?attacks?,? (?:using|with) ([^.;|]*?) in any combination/g) ) {
    const ids = idsIn(m[3]);
    if ( ids.length ) routines.push(repeat(Number(m[1]), () => slot(ids, m[2] ?? null)));
  }

  // B. "makes 3 attacks: 1 with its ⟦A⟧ and 2 with its ⟦B⟧ or 3 with its ⟦C⟧"
  //    -> two routines, [A, B, B] or [C, C, C]. "1 with its ⟦B⟧ or ⟦C⟧" is one slot that either fills.
  for ( const m of take(/(?:makes )?(\d+) (?:(melee|ranged) )?attacks?\s*:([^.|]*)/g) ) {
    for ( const alternative of m[3].split(/,? or (?=\d+ )/) ) {
      const slots = [];
      for ( const part of alternative.matchAll(new RegExp(`(\\d+) (?:\\w+ )?(?:with|using) (?:its |his |her |their )?(?:\\w+ )?${IDS}`, "g")) ) {
        const ids = idsIn(part[2]);
        if ( ids.length ) slots.push(...repeat(Number(part[1]), () => slot(ids, m[2] ?? null)));
      }
      if ( slots.length ) routines.push(slots);
    }
  }

  // C. "makes 2 ranged attacks with its ⟦A⟧" -> A, A (ranged).
  for ( const m of take(new RegExp(`(?:makes )?(\\d+) (?:(melee|ranged) )?attacks? (?:with|using) (?:its |his |her |their )?${IDS}`, "g")) ) {
    const ids = idsIn(m[3]);
    if ( ids.length ) routines.push(repeat(Number(m[1]), () => slot(ids, m[2] ?? null)));
  }

  // D. "2 ⟦A⟧ attacks", "2 ⟦A⟧ or ⟦B⟧ attacks" (all A or all B), "2 ⟦A⟧ and ⟦B⟧ attacks" (mixed),
  //    "3 ⟦A⟧ attacks and 1 ⟦B⟧ attack" (one routine: A, A, A, B). "... or 2 ⟦B⟧ attacks" starts a new routine.
  const ONE = `\\d+ ${IDS.replace("(", "(?:")}(?:(?:melee|ranged) )?attacks?`;
  for ( const chain of take(new RegExp(`${ONE}(?:,? and ${ONE})*`, "g")) ) {
    const parts = [...chain[0].matchAll(new RegExp(`(\\d+) ${IDS}(?:(melee|ranged) )?attacks?`, "g"))]
      .map(p => ({ n: Number(p[1]), text: p[2], ids: idsIn(p[2]), only: p[3] ?? null }))
      .filter(p => p.ids.length);
    if ( !parts.length ) continue;
    if ( (parts.length === 1) && /\bor\b/.test(parts[0].text) ) {
      for ( const id of parts[0].ids ) routines.push(repeat(parts[0].n, () => slot([id], parts[0].only)));
    } else {
      routines.push(parts.flatMap(p => repeat(p.n, () => slot(p.ids, p.only))));
    }
  }

  // E. Nothing named: "makes 2 melee attacks" / "makes 2 attacks" -> any of its (melee) attacks.
  if ( !routines.length ) {
    for ( const m of take(/makes (\d+) (?:(melee|ranged) )?attacks?/g) ) {
      const fits = attacks.filter(a => !m[2] || (m[2] === "melee" ? a.type === "melee" : (a.type === "ranged" || a.thrown)));
      if ( fits.length ) routines.push(repeat(Number(m[1]), () => ({ keys: fits.map(a => a.key), only: m[2] ?? null })));
    }
  }

  // F. "it can also make 1 ⟦A⟧ attack" -> one more slot on every routine.
  for ( const m of take(new RegExp(`also (?:make|makes) (\\d+) ${IDS}attacks?`, "g")) ) {
    const ids = idsIn(m[2]);
    if ( ids.length ) for ( const r of routines ) r.push(...repeat(Number(m[1]), () => slot(ids)));
  }

  // G. "makes 1 ⟦Claw⟧ attack and uses ⟦Devour Intellect⟧" -> the used feature is one more slot on every routine
  //    (or a routine of its own if nothing else was read).
  for ( const m of take(new RegExp(`(?:and |then )?uses ${IDS}`, "g")) ) {
    const ids = idsIn(m[1]);
    if ( !ids.length ) continue;
    if ( routines.length ) for ( const r of routines ) r.push(slot(ids));
    else routines.push([slot(ids)]);
  }

  return routines.filter(r => r.length && r.every(sl => sl.keys.length));
}

/* -------------------------------------------- */
/*  Bonus-action Disengage                       */
/* -------------------------------------------- */

/**
 * A bonus action that includes Disengage (Goblin's Nimble Escape, a rogue's Cunning Action...), so it can walk
 * away from an enemy without provoking an opportunity attack.
 * @param {Actor5e} actor
 * @returns {{itemId: string, activityId: string, name: string}|null}
 */
/**
 * How many attacks a player character makes with the Attack action: dnd5e's class features "Extra Attack" (2),
 * "Two Extra Attacks" (3) and "Three Extra Attacks" (4) by their identifiers (2024), and the 2014 Fighter's
 * "Extra Attack (2)" / "(3)" by name. 1 if it has none.
 * @param {Actor5e} actor
 * @returns {number}
 */
export function attacksPerAction(actor) {
  let count = 1;
  for ( const item of actor.items ) {
    if ( item.type !== "feat" ) continue;
    const id = item.system.identifier ?? "";
    if ( id === "three-extra-attacks" ) count = Math.max(count, 4);
    else if ( id === "two-extra-attacks" ) count = Math.max(count, 3);
    else if ( (id === "extra-attack") || /^extra attack\b/i.test(item.name) ) {
      const n = Number(item.name.match(/\((\d)\)/)?.[1]); // "Extra Attack (2)": two extra attacks.
      count = Math.max(count, n ? n + 1 : 2);
    }
  }
  return count;
}

export function findBonusDisengage(actor) {
  for ( const item of actor.items ) {
    const activities = [...(item.system.activities ?? [])].filter(a => a.activation?.type === "bonus");
    if ( !activities.length ) continue;
    const text = `${item.name} ${item.system.description?.value ?? ""}`;
    if ( !/disengage/i.test(text) ) continue;
    // Prefer an activity actually called Disengage; else the utility one; else the first.
    const activity = activities.find(a => /disengage/i.test(a.name ?? ""))
      ?? activities.find(a => a.type === "utility") ?? activities[0];
    return { itemId: item.id, activityId: activity.id, name: item.name };
  }
  return null;
}
