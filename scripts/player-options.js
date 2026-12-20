/**
 * Player options (Stage 4): a small window that shows a player character's owner what it can do right now, so
 * nobody has to re-read the sheet on their turn.
 *
 * - It opens by itself at the start of a player character's turn, on that player's screen and the GM's (each client
 *   decides for itself; nothing is sent between them). It can be opened any time from the token controls button or
 *   the hotkey (Ctrl+Alt+O).
 * - It never acts for the player. Clicking an attack uses it the way the sheet does: dnd5e's own dialog opens on the
 *   player's screen and the player rolls.
 * - It never shows an enemy's AC or HP: only names, and whether they're in reach or range.
 * - Reach, range and line of sight use the same rules as the NPCs (planner.js distanceBetween, snapshot.js canSee),
 *   so a player and the autopilot always agree on who can be hit from where.
 */
import { MODULE_ID, t, isRunnerGM } from "./constants.js";
import { listAttacks } from "./actions.js";
import { areEnemies, canSee, isDown } from "./snapshot.js";
import { distanceBetween } from "./planner.js";
import { readSelf, attackEdge, isModern, seesInvisible } from "./conditions.js";
import { buildPlan } from "./planner.js";
import { describeAttacks } from "./approval-card.js";
import { runPlayerTurn } from "./turns.js";
import { isEligible } from "./token-config.js";
import { KINDS, trackingOn, readEconomy, spend, adjustExtra, setPerTurn, perTurn } from "./economy.js";
import { describePause, hitsBack, targetFor, passReaction } from "./reactions.js";

const { ApplicationV2 } = foundry.applications.api;

/* -------------------------------------------- */
/*  Reading the character                        */
/* -------------------------------------------- */

/**
 * The combatant for a token, from any started combat on its scene. (TokenDocument#combatant only looks in
 * game.combat, the combat the combat tracker is showing, and a screen with no map, like Player Pilot's, isn't
 * showing one.) The active combat wins if there are several.
 * @param {TokenDocument} tokenDoc
 * @returns {Combatant|null}
 */
export function combatantOf(tokenDoc) {
  if ( !tokenDoc ) return null;
  const find = c => c.combatants.find(x => (x.tokenId === tokenDoc.id) && (!x.sceneId || (x.sceneId === tokenDoc.parent?.id)));
  const combats = game.combats.filter(c => c.started).sort((a, b) => Number(b.active) - Number(a.active));
  for ( const combat of combats ) {
    const combatant = find(combat);
    if ( combatant ) return combatant;
  }
  return null;
}

/** The started combat whose turn it is for a token right now (any scene's), or null. */
function currentCombatFor(tokenDoc) {
  return game.combats.find(c => c.started && (c.combatant?.tokenId === tokenDoc?.id)) ?? null;
}

/**
 * Movement this turn. Foundry 14 records every move a token makes during combat in TokenDocument#movementHistory, each
 * waypoint with the `cost` of getting there (difficult terrain and diagonals counted as on the map), and dnd5e clears
 * that history at the start of each combatant's turn. So what's been walked this turn is the sum of those costs.
 * @param {TokenDocument} tokenDoc
 * @returns {{speed: number, used: number, left: number, units: string, inCombat: boolean, other: string[]}}
 */
export function movementLeft(tokenDoc) {
  const movement = tokenDoc.actor?.system.attributes?.movement ?? {};
  const speed = Number(movement.walk) || 0;
  const inCombat = !!combatantOf(tokenDoc)?.combat?.started;
  const used = inCombat ? (tokenDoc.movementHistory ?? []).reduce((sum, w) => sum + (Number(w.cost) || 0), 0) : 0;
  // Other speeds it has (fly, swim, climb, burrow), shown as they are.
  const other = ["fly", "swim", "climb", "burrow"]
    .filter(k => Number(movement[k]) > 0)
    .map(k => `${game.i18n.localize(CONFIG.DND5E.movementTypes[k]?.label ?? CONFIG.DND5E.movementTypes[k] ?? k)} ${movement[k]}`);
  return { speed, used, left: Math.max(0, speed - used), units: movement.units ?? tokenDoc.parent?.grid.units ?? "ft",
    inCombat, other };
}

/**
 * Enemies this character's token can see, with how far away each is.
 * Enemies are tokens on the other side (hostile against friendly), not dead or down. "Can see" is the NPCs' rule:
 * not hidden by the GM, not invisible (unless it has truesight or blindsight), and no wall that blocks sight between
 * them. Distances are the 5e way on a square grid (spaces between the nearest squares each covers).
 *
 * Without the map: Player Pilot's "no canvas" mode (and any player whose screen hasn't drawn this scene) has the
 * scene's data but no tokens drawn, so Foundry's own sight test can't run. Then the walls are read straight from
 * the scene (seesWithoutCanvas); distances come from the token documents either way.
 * @param {TokenDocument} tokenDoc
 * @returns {{id: string, name: string, distance: number}[]}  Nearest first.
 */
export function visibleEnemies(tokenDoc) {
  const scene = tokenDoc.parent;
  const self = tokenDoc.object;
  const drawn = !!self && (scene === canvas?.scene);
  const snap = { grid: scene.grid, self: { tokenDoc } }; // What distanceBetween needs.
  const out = [];
  for ( const other of scene.tokens ) {
    if ( (other === tokenDoc) || !other.actor ) continue;
    if ( !areEnemies(tokenDoc, other) ) continue;
    if ( isDown(combatantOf(other) ?? { actor: other.actor, token: other }) ) continue;
    if ( drawn ? (!other.object || !canSee(self, other.object)) : !seesWithoutCanvas(tokenDoc, other) ) continue;
    out.push({ id: other.id, doc: other, name: other.name, distance: distanceBetween(snap, { x: tokenDoc.x, y: tokenDoc.y }, { tokenDoc: other }) });
  }
  return out.sort((a, b) => a.distance - b.distance);
}

/**
 * The NPCs' "can see" rule worked out from the scene's data alone, for screens with no map drawn.
 * Same rules as snapshot.js canSee: hidden tokens and invisible creatures (without truesight or blindsight) are
 * unseen, and so is anything behind a wall that blocks sight. Walls are read from the scene's Wall documents:
 * a normal sight wall (or a proximity/distance one) between the two centres blocks; an open door doesn't; a
 * "limited" wall only blocks with a second one behind it (as Foundry treats them). Wall directions and terrain
 * heights aren't checked here, so in an unusual map the player's list can be a little more generous than the GM's.
 * @param {TokenDocument} viewer
 * @param {TokenDocument} other
 */
export function seesWithoutCanvas(viewer, other) {
  if ( other.hidden ) return false;
  const senses = viewer.actor?.system.attributes?.senses?.ranges ?? viewer.actor?.system.attributes?.senses ?? {};
  const specialSight = (Number(senses.truesight) > 0) || (Number(senses.blindsight) > 0);
  if ( other.actor?.statuses.has("invisible") && !specialSight ) return false;
  const a = viewer.getCenterPoint();
  const b = other.getCenterPoint();
  const { NONE, LIMITED } = CONST.WALL_SENSE_TYPES;
  let limited = 0;
  for ( const wall of viewer.parent.walls ) {
    if ( wall.sight === NONE ) continue;
    if ( wall.door && (wall.ds === CONST.WALL_DOOR_STATES.OPEN) ) continue;
    const [x1, y1, x2, y2] = wall.c;
    if ( !foundry.utils.lineSegmentIntersects(a, b, { x: x1, y: y1 }, { x: x2, y: y2 }) ) continue;
    if ( (wall.sight === LIMITED) && (++limited < 2) ) continue;
    return false;
  }
  return true;
}

/* -------------------------------------------- */
/*  Conditions                                   */
/* -------------------------------------------- */

/**
 * What the character's conditions mean for this turn, using the same rules the NPCs follow (conditions.js).
 * dnd5e already sets speed to 0 for grappled, restrained, paralyzed, petrified and unconscious, and applies
 * poisoned's disadvantage and exhaustion itself; here we only explain them and grey out what can't be done.
 * @param {TokenDocument} tokenDoc
 * @param {object[]} enemies   From visibleEnemies.
 * @returns {{self: object, notes: string[], noActions: boolean, enemyAdjacent: boolean, charmers: Set<string>,
 *            concentratingOn: string|null}}
 */
export function conditionState(tokenDoc, enemies) {
  const actor = tokenDoc.actor;
  const scene = tokenDoc.parent;
  const self = readSelf(actor, scene);
  const modern = self.modern;
  const speed = Number(actor.system.attributes?.movement?.walk) || 0;
  const label = s => game.i18n.localize(CONFIG.statusEffects.find(e => e.id === s)?.name ?? s);
  // Names go into the window as HTML, so they're escaped.
  const names = docs => foundry.utils.escapeHTML(docs.map(d => d.name).join(", "));
  const notes = [];
  const note = (status, key, data={}) => notes.push(`<strong>${label(status)}</strong>: ${t(`NPCAUTOPILOT.Cond.${key}`, data)}`);

  if ( self.cantAct ) note(self.cantAct, "CantAct");
  if ( self.prone ) {
    const cost = speed / 2; // Exactly half (12.5 ft for a speed of 25), as the rule says.
    if ( speed > 0 ) note("prone", "Prone", { cost, units: tokenDoc.parent?.grid.units ?? "ft" });
    else note("prone", "ProneStuck");
  }
  if ( actor.statuses.has("grappled") ) {
    // 2024: disadvantage against everyone but the grappler. Toggled from the Token HUD there's no grappler on
    // record, so (like the NPCs) no disadvantage is counted and the note says the rule instead.
    const grappler = Array.isArray(self.grappledBy) && self.grappledBy.length ? names(self.grappledBy) : null;
    note("grappled", modern ? (grappler ? "Grappled2024" : "Grappled2024Unknown") : "Grappled2014", { names: grappler });
  }
  if ( self.restrained ) note("restrained", "Restrained");
  if ( self.blinded ) note("blinded", "Blinded");
  if ( actor.statuses.has("poisoned") ) note("poisoned", "Poisoned");
  if ( self.invisible ) note("invisible", "Invisible");
  if ( actor.statuses.has("deafened") ) note("deafened", "Deafened");

  // Frightened: disadvantage while a source is in sight; can't move closer to it.
  let fearInSight = false;
  if ( self.frightenedBy === null ) { note("frightened", "FrightenedUnknown"); fearInSight = true; }
  else if ( self.frightenedBy.length ) {
    fearInSight = self.frightenedBy.some(d => enemies.some(e => e.id === d.id));
    note("frightened", fearInSight ? "Frightened" : "FrightenedOutOfSight", { names: names(self.frightenedBy) });
  }
  // Charmed: can't attack the charmer (they drop out of the attack lists below).
  const charmers = new Set();
  if ( self.charmedBy === null ) note("charmed", "CharmedUnknown");
  else if ( self.charmedBy.length ) {
    for ( const d of self.charmedBy ) charmers.add(d.id);
    note("charmed", "Charmed", { names: names(self.charmedBy) });
  }
  // Exhaustion: dnd5e applies the numbers; we say what they are.
  const exhaustion = Number(actor.system.attributes?.exhaustion) || 0;
  if ( exhaustion ) notes.push(`<strong>${label("exhaustion")} ${exhaustion}</strong>: `
    + t(modern ? "NPCAUTOPILOT.Cond.Exhaustion2024" : "NPCAUTOPILOT.Cond.Exhaustion2014",
      { penalty: 2 * exhaustion, speed: 5 * exhaustion }));
  // Concentrating: a new concentration spell ends the current one.
  const effect = actor.concentration?.effects?.first?.() ?? [...(actor.concentration?.effects ?? [])][0];
  const concentratingOn = effect ? (fromUuidSync(effect.origin ?? "", { strict: false })?.name ?? effect.name) : null;
  if ( concentratingOn ) notes.push(t("NPCAUTOPILOT.Cond.Concentrating", { name: concentratingOn }));

  // A hostile creature within 5 ft that isn't incapacitated: ranged attacks have disadvantage (both rule sets).
  const enemyAdjacent = enemies.some(e => (e.distance <= 5) && !NO_ACT.some(c => e.doc.actor?.statuses.has(c)));
  return { self: { ...self, fearInSight, standing: false }, notes, noActions: !!self.cantAct, enemyAdjacent, charmers,
    concentratingOn };
}

/** Conditions that stop a creature making attacks of any kind (a ranged attacker beside one is fine). */
const NO_ACT = ["incapacitated", "paralyzed", "petrified", "stunned", "unconscious", "sleeping"];

/**
 * One enemy's name with the advantage or disadvantage the character would have attacking it now, as the NPCs work
 * it out: "Zombie 1 (advantage)", "Mage (disadvantage)". Advantage and disadvantage together cancel out.
 */
function nameWithEdge(cond, enemy, { ranged=false, longRange=false }={}) {
  const edge = attackEdge(cond.self, { id: enemy.id, actor: enemy.doc.actor, downed: false }, enemy.distance, {
    rangedDisadvantage: ranged && (longRange || cond.enemyAdjacent),
    fearInSight: cond.self.fearInSight,
    enemySeesInvisible: seesInvisible(enemy.doc.actor),
    ranged
  });
  if ( edge.autoCrit ) return t("NPCAUTOPILOT.Options.NameAutoCrit", { name: enemy.name });
  if ( edge.edge > 0 ) return t("NPCAUTOPILOT.Options.NameAdv", { name: enemy.name });
  if ( edge.edge < 0 ) return t("NPCAUTOPILOT.Options.NameDis", { name: enemy.name });
  return enemy.name;
}

/**
 * The character's attacks with an action, as a player reads them on the sheet, plus who they can hit right now.
 * @param {TokenDocument} tokenDoc
 * @returns {object[]} {itemId, activityId, name, img, toHit, damage, rangeText, inReach: string[], longRange: string[]}
 */
export function attackOptions(tokenDoc, enemies=visibleEnemies(tokenDoc), cond=conditionState(tokenDoc, enemies)) {
  const actor = tokenDoc.actor;
  const units = tokenDoc.parent?.grid.units ?? "ft";
  return listAttacks(actor).map(a => {
    const item = actor.items.get(a.itemId);
    const activity = item?.system.activities?.get(a.activityId);
    // dnd5e's own labels, as the sheet shows them: "+5", and "1d8 + 3" with the damage type.
    // dnd5e writes a penalty as "- 1"; show it as "-1".
    const toHit = (activity?.labels?.toHit ?? (a.toHit >= 0 ? `+${a.toHit}` : `${a.toHit}`)).replace(/^([+-])\s+/, "$1");
    const damage = (activity?.labels?.damage ?? []).map(d => {
      const type = CONFIG.DND5E.damageTypes[d.damageType]?.label ?? d.damageType ?? "";
      return `${d.formula}${type ? ` ${type.toLowerCase?.() ?? type}` : ""}`;
    }).join(" + ");
    // Reach and range, the way the sheet writes them.
    const parts = [];
    if ( a.type === "melee" ) parts.push(t("NPCAUTOPILOT.Options.Reach", { reach: a.reach, units }));
    if ( a.range ) {
      const r = a.long && (a.long > a.range) ? `${a.range}/${a.long}` : `${a.range}`;
      parts.push(t(a.thrown ? "NPCAUTOPILOT.Options.Thrown" : "NPCAUTOPILOT.Options.Range", { range: r, units }));
    }
    // Who it can hit from where the token stands now. Melee: within reach. Ranged or thrown: within normal range,
    // or out to long range with disadvantage. Each name says if the roll has advantage or disadvantage, and a
    // creature that charmed the character can't be attacked at all.
    const inReach = [];
    const longRange = [];
    for ( const e of enemies ) {
      if ( cond.charmers.has(e.id) ) continue;
      if ( (a.type === "melee") && (e.distance <= a.reach) ) inReach.push(nameWithEdge(cond, e));
      else if ( a.range && (e.distance <= a.range) ) inReach.push(nameWithEdge(cond, e, { ranged: true }));
      else if ( a.long && (e.distance <= a.long) ) longRange.push(nameWithEdge(cond, e, { ranged: true, longRange: true }));
    }
    return { itemId: a.itemId, activityId: a.activityId, name: a.name, img: item?.img, toHit, damage,
      rangeText: parts.join(t("NPCAUTOPILOT.Options.Or")), inReach, longRange };
  });
}

/* -------------------------------------------- */
/*  Spells, features and limited uses            */
/* -------------------------------------------- */

/** When in the turn something is used: dnd5e's activation types the window groups by. */
const TURN_PARTS = ["action", "bonus", "reaction"];

/**
 * The spell slots it has, as "1st 2/2, 2nd 1/3, Pact (3rd) 1/2". dnd5e keeps them in actor.system.spells:
 * spell1...spell9 and pact, each {value, max} (pact also its level).
 * @param {Actor5e} actor
 * @returns {{key: string, label: string, value: number, max: number}[]}
 */
export function spellSlots(actor) {
  const out = [];
  const slots = actor.system.spells ?? {};
  for ( let l = 1; l <= 9; l++ ) {
    const s = slots[`spell${l}`];
    if ( s?.max ) out.push({ key: `spell${l}`, level: l, label: ordinalLevel(l), value: s.value, max: s.max });
  }
  if ( slots.pact?.max ) out.push({ key: "pact", level: slots.pact.level,
    label: t("NPCAUTOPILOT.Options.Pact", { level: ordinalLevel(slots.pact.level) }), value: slots.pact.value, max: slots.pact.max });
  return out;
}

/** "1st", "2nd"... with dnd5e's own words. */
function ordinalLevel(level) {
  return CONFIG.DND5E.spellLevels[level] ?? `${level}`;
}

/**
 * Can it cast this spell right now, and with what? (dnd5e 6.1.1: item.system.method is how it's cast: "spell"
 * (prepared, using slots), "pact", "innate"/"atwill" (its own uses or none), "ritual"; item.system.prepared is
 * 0 not prepared, 1 prepared, 2 always prepared.)
 * @returns {{ok: boolean, how: string}}  `how` says what it spends ("cantrip", "slot", "2/3 a day"...).
 */
function castable(actor, item, slots) {
  const level = Number(item.system.level) || 0;
  const method = item.system.method ?? "spell";
  if ( method === "ritual" ) return { ok: false };
  if ( (method === "spell") && !(Number(item.system.prepared) > 0) && (level > 0) ) return { ok: false };
  if ( level === 0 ) return { ok: true, how: t("NPCAUTOPILOT.Options.Cantrip") };
  if ( ["innate", "atwill"].includes(method) ) {
    const uses = item.system.uses;
    if ( !uses?.max ) return { ok: true, how: t("NPCAUTOPILOT.Options.AtWill") };
    return { ok: uses.value > 0, how: usesText(uses) };
  }
  // Slots: any slot of its level or higher with one left (or a pact slot high enough).
  const free = slots.filter(s => (s.value > 0) && (s.level >= level));
  return { ok: free.length > 0, how: free.length ? t("NPCAUTOPILOT.Options.SlotFrom", { level })
    : t("NPCAUTOPILOT.Options.NoSlots") };
}

/** "1/1 per short rest", from an item's or activity's uses. */
function usesText(uses) {
  if ( !uses?.max ) return "";
  const period = uses.recovery?.[0]?.period;
  const label = period ? (CONFIG.DND5E.limitedUsePeriods[period]?.label ?? period) : "";
  return label ? t("NPCAUTOPILOT.Options.UsesPer", { value: uses.value, max: uses.max, period: label.toLowerCase() })
    : t("NPCAUTOPILOT.Options.Uses", { value: uses.value, max: uses.max });
}

/**
 * Who a spell can reach from here: enemies within its range (touch = 5 ft). Spells centred on the caster (a cone,
 * "Self") and spells with no set range list nobody.
 */
function spellTargets(activity, enemies, cond) {
  // Only for spells that hurt someone (an attack, a save, or damage): "In range" means nothing for Mage Armor.
  if ( !["attack", "save", "damage"].includes(activity.type) ) return null;
  const units = activity.range?.units ?? "";
  const reach = units === "touch" ? 5 : (Number(activity.range?.value) || 0);
  if ( !reach || (units === "self") ) return null;
  const inRange = enemies.filter(e => (e.distance <= reach) && !cond?.charmers.has(e.id));
  if ( (activity.type !== "attack") || !cond ) return inRange.map(e => e.name);
  const ranged = activity.attack?.type?.value === "ranged";
  return inRange.map(e => nameWithEdge(cond, e, { ranged }));
}

/**
 * What a spell or feature does, in a few words: "+5 to hit, 1d10 fire" or "DC 13 Dex save, 3d6 fire", plus its
 * range or area.
 */
function describeActivity(activity) {
  const bits = [];
  if ( activity.type === "attack" ) bits.push(`${activity.labels?.toHit ?? ""} ${t("NPCAUTOPILOT.Options.ToHit")}`);
  if ( activity.type === "save" ) {
    const ability = activity.save?.ability?.first?.() ?? [...(activity.save?.ability ?? [])][0];
    const name = (CONFIG.DND5E.abilities[ability]?.abbreviation ?? ability ?? "").toUpperCase();
    bits.push(t("NPCAUTOPILOT.Options.SaveDC", { dc: activity.save?.dc?.value ?? "?", ability: name }));
  }
  const damage = (activity.labels?.damage ?? []).map(d => {
    const type = CONFIG.DND5E.damageTypes[d.damageType]?.label ?? CONFIG.DND5E.healingTypes[d.damageType]?.label ?? "";
    return `${d.formula}${type ? ` ${type.toLowerCase()}` : ""}`;
  }).join(" + ");
  if ( damage ) bits.push(damage);
  const range = activity.labels?.range ?? "";
  const area = activity.labels?.target ?? "";
  // "Self, Self" (range and target both the caster) says it once.
  const where = [...new Set([range, area].filter(Boolean))].join(", ");
  return [bits.join(", "), where].filter(Boolean).join(" · ");
}

/** Gear the window lists (the rest of the inventory, like rope and rations, would only be clutter). */
const LISTED_CONSUMABLES = new Set(["potion", "scroll", "wand", "rod"]);

/**
 * Everything else it can use this turn, grouped by when: spells it can cast now, class and species features,
 * potions and scrolls. (Weapon attacks with an action are in attackOptions.)
 * @param {TokenDocument} tokenDoc
 * @param {object[]} enemies   From visibleEnemies.
 * @returns {{action: object[], bonus: object[], reaction: object[], other: object[], slots: object[]}}
 *   Each entry: {itemId, activityId, name, img, kind, level, detail, how, targets: string[]|null, usable, concentration}
 */
export function turnOptions(tokenDoc, enemies=visibleEnemies(tokenDoc), cond=conditionState(tokenDoc, enemies)) {
  const actor = tokenDoc.actor;
  const slots = spellSlots(actor);
  const groups = { action: [], bonus: [], reaction: [], other: [], slots };
  const attackKeys = new Set(listAttacks(actor).map(a => `${a.itemId}.${a.activityId}`));

  for ( const item of actor.items ) {
    const isSpell = item.type === "spell";
    const isFeature = item.type === "feat";
    const isGear = (item.type === "consumable") && LISTED_CONSUMABLES.has(item.system.type?.value);
    // Weapons' own attacks are already in the Attacks list; other weapon activities (rare) are left to the sheet.
    if ( !isSpell && !isFeature && !isGear ) continue;
    const cast = isSpell ? castable(actor, item, slots) : null;
    if ( isSpell && (cast.how === undefined) ) continue; // Not prepared, or a ritual-only spell: not castable now.

    // The first activity that happens in combat time (action, bonus action, reaction); features with only a
    // "special" activation (Arcane Recovery, Action Surge in some versions) go under Other with their uses.
    const activities = [...(item.system.activities ?? [])];
    let activity = activities.find(a => TURN_PARTS.includes(a.activation?.type));
    let when = activity?.activation.type;
    if ( !activity ) {
      if ( isSpell || !(item.system.uses?.max || activities.some(a => a.uses?.max)) ) continue;
      activity = activities.find(a => a.activation?.type === "special") ?? activities[0];
      if ( !activity ) continue;
      when = "other";
    }
    if ( attackKeys.has(`${item.id}.${activity.id}`) ) continue;

    const uses = activity.uses?.max ? activity.uses : item.system.uses;
    const spent = !!uses?.max && !(uses.value > 0);
    groups[when].push({
      itemId: item.id,
      activityId: activity.id,
      name: item.name,
      img: item.img,
      kind: isSpell ? "spell" : "feature",
      level: isSpell ? Number(item.system.level) || 0 : null,
      detail: describeActivity(activity),
      how: isSpell ? cast.how : usesText(uses),
      targets: isSpell ? spellTargets(activity, enemies, cond) : null,
      usable: isSpell ? cast.ok : !spent,
      concentration: isSpell && item.system.properties?.has("concentration"),
      // Concentration spells end the one it's concentrating on (if any).
      endsConcentration: isSpell && item.system.properties?.has("concentration") ? cond.concentratingOn : null
    });
  }
  // Spells by level, cantrips first; then features by name.
  for ( const list of [groups.action, groups.bonus, groups.reaction, groups.other] ) {
    list.sort((a, b) => (a.kind === b.kind ? 0 : (a.kind === "spell" ? -1 : 1)) || ((a.level ?? 0) - (b.level ?? 0))
      || a.name.localeCompare(b.name));
  }
  return groups;
}

/* -------------------------------------------- */
/*  Suggested turn (the NPC planner, for a PC)   */
/* -------------------------------------------- */

/**
 * Should this user see the suggested turn? World setting "playerPlan": "off" (default), "gm" (only the GM sees
 * it, for running a character for an absent player), or "all" (the character's player too).
 */
function showsPlan() {
  const setting = game.settings.get(MODULE_ID, "playerPlan");
  return (setting === "all") || ((setting === "gm") && game.user.isGM);
}

/**
 * The reasons the planner gives, in the second person. Reasons that would give away an enemy's HP or AC
 * ("it can likely finish X", "it can kill X") are left out, and so is the expected damage line (it quotes AC).
 */
const PC_WHY = {
  "NPCAUTOPILOT.Why.Nearest": "Nearest",
  "NPCAUTOPILOT.Why.BestDamage": "BestDamage",
  "NPCAUTOPILOT.Why.Concentrating": "Concentrating",
  "NPCAUTOPILOT.Why.Caster": "Caster",
  "NPCAUTOPILOT.Why.KeepRange": "KeepRange",
  "NPCAUTOPILOT.Why.Disengage": "Disengage",
  "NPCAUTOPILOT.Why.Provokes": "Provokes",
  "NPCAUTOPILOT.Why.Downed": "Downed",
  "NPCAUTOPILOT.Why.Flee": "Flee",
  "NPCAUTOPILOT.Why.AreaMany": "AreaMany",
  "NPCAUTOPILOT.Why.AreaOne": "AreaOne",
  "NPCAUTOPILOT.Why.AreaNoAllies": "AreaNoAllies",
  "NPCAUTOPILOT.Why.HealSelf": "HealSelf",
  "NPCAUTOPILOT.Why.HealAlly": "HealAlly",
  "NPCAUTOPILOT.Why.HealDowned": "HealDowned"
};

/**
 * The best turn the NPC planner can find for this character, from where it stands now with the movement it has
 * left (so it updates as the player moves). Only on its own turn, in combat, on the scene being viewed.
 * @param {TokenDocument} tokenDoc
 * @param {number} usedMovement   Feet already walked this turn.
 * @returns {object|null}  The plan (with `bonusHeal` when a bonus action that heals is worth taking: Second Wind,
 *                         Healing Word).
 */
export function suggestTurn(tokenDoc, usedMovement) {
  const combat = currentCombatFor(tokenDoc);
  if ( !combat || (tokenDoc.parent !== canvas?.scene) ) return null;
  let plan;
  try {
    plan = buildPlan(tokenDoc, combat, { usedMovement });
  } catch ( err ) {
    console.warn("NPC Autopilot | Couldn't plan the player character's turn.", err);
    return null;
  }
  // Bonus-action healing (Second Wind at half HP or below, Healing Word on a hurt ally) now comes from the planner
  // itself (planner.js addBonusHeal), the same as for NPCs.
  return plan;
}

/**
 * The suggested turn in words, for the window: "Move 15 ft, then 2× Longsword at Zombie 1." plus why.
 * @returns {{line: string, why: string}}
 */
function describeSuggestion(plan) {
  const esc = foundry.utils.escapeHTML;
  const units = plan.reasonData?.units ?? "ft";
  const safe = data => Object.fromEntries(Object.entries(data ?? {}).map(([k, v]) => [k, esc(String(v))]));
  let line;
  const before = [];
  if ( plan.standUp ) before.push(t("NPCAUTOPILOT.PCPlan.StandUp"));
  if ( plan.disengage ) before.push(t("NPCAUTOPILOT.PCPlan.Disengage", { feature: esc(plan.disengage.name) }));
  if ( plan.kind === "attack" ) {
    const attack = describeAttacks(plan);
    const edge = plan.attacks.some(a => a.edge === 1) ? ` (${t("NPCAUTOPILOT.Card.Advantage")})`
      : (plan.attacks.some(a => a.edge === -1) ? ` (${t("NPCAUTOPILOT.Card.Disadvantage")})` : "");
    const target = esc(plan.targetName);
    line = (plan.moveCost ? t("NPCAUTOPILOT.PCPlan.MoveAttack", { distance: plan.moveCost, units, target, attack })
      : t("NPCAUTOPILOT.PCPlan.Attack", { target, attack })) + edge;
  } else if ( plan.kind === "area" ) {
    const a = plan.area;
    const what = `<strong>${esc(a.name)}</strong>${a.shapeLabel ? ` (${esc(a.shapeLabel)})` : ""}`;
    const who = esc(a.caught.map(c => c.name).join(", "));
    line = plan.moveCost ? t("NPCAUTOPILOT.PCPlan.MoveArea", { distance: plan.moveCost, units, area: what, targets: who })
      : t("NPCAUTOPILOT.PCPlan.Area", { area: what, targets: who });
  } else if ( plan.kind === "heal" ) {
    const heal = `<strong>${esc(plan.heal.name)}</strong>`;
    const target = plan.healSelf ? t("NPCAUTOPILOT.PCPlan.Yourself") : esc(plan.targetName);
    line = plan.moveCost ? t("NPCAUTOPILOT.PCPlan.MoveHeal", { distance: plan.moveCost, units, heal, target })
      : t("NPCAUTOPILOT.PCPlan.Heal", { heal, target });
  } else if ( plan.kind === "flee" ) {
    const action = plan.fleeAction === "bonus" ? esc(plan.disengage?.name ?? "")
      : t(plan.fleeAction === "dash" ? "NPCAUTOPILOT.Card.DashAction" : "NPCAUTOPILOT.Card.DisengageAction");
    line = t("NPCAUTOPILOT.PCPlan.Flee", { action, distance: plan.moveCost, units });
  } else if ( plan.kind === "move" ) {
    line = t(plan.fleeAction === "dash" ? "NPCAUTOPILOT.PCPlan.DashTowards" : "NPCAUTOPILOT.PCPlan.MoveOnly",
      { distance: plan.moveCost, units, target: esc(plan.targetName) });
  } else {
    // Nothing it can usefully do: say why, in the second person where we have the words.
    const key = plan.reason?.replace("NPCAUTOPILOT.Reason.", "NPCAUTOPILOT.PCPlan.Reason.");
    line = (key && game.i18n.has(key)) ? t(key, safe(plan.reasonData)) : t("NPCAUTOPILOT.PCPlan.Nothing");
  }
  if ( before.length && (plan.kind !== "none") ) line = `${before.join(" ")} ${line}`;
  // "Bonus action: Second Wind." on yourself; "Bonus action: Healing Word on Zanna." on someone else.
  if ( plan.bonusHeal ) {
    const heal = `<strong>${esc(plan.bonusHeal.name)}</strong>`;
    line += " " + (plan.bonusHeal.self ? t("NPCAUTOPILOT.PCPlan.BonusHealSelf", { heal })
      : t("NPCAUTOPILOT.PCPlan.BonusHeal", { heal, target: esc(plan.bonusHeal.targetName) }));
  }

  const reasons = (plan.why ?? []).filter(w => PC_WHY[w.key]).map(w => t(`NPCAUTOPILOT.PCPlan.Why.${PC_WHY[w.key]}`, safe(w.data)));
  // Every reason it had gave away HP (it picked a target it can finish off): say the plain part instead.
  if ( !reasons.length && ["attack", "area"].includes(plan.kind) ) reasons.push(t("NPCAUTOPILOT.PCPlan.Why.Best", { target: esc(plan.targetName) }));
  if ( (plan.kind === "move") && plan.reasonData?.target ) reasons.push(t("NPCAUTOPILOT.PCPlan.Why.OutOfReach", safe(plan.reasonData)));
  return { line, why: reasons.length ? t("NPCAUTOPILOT.Card.Why", { reasons: reasons.join("; ") }) : "" };
}

/**
 * Screens without the map can't plan (the planner walks routes on the map). So the active GM's screen, which has
 * it, works out the suggested turn and puts it on the combatant as a flag; the player's window shows that. It's
 * refreshed as the character moves (main.js calls this with the window refreshes) and only written when it changes.
 */
export const shareSuggestion = foundry.utils.debounce(async () => {
  if ( !isRunnerGM() || (game.settings.get(MODULE_ID, "playerPlan") !== "all") ) return;
  // Any started combat on the scene on the GM's screen whose turn is a player character's.
  const combat = game.combats.find(c => c.started && (c.combatant?.token?.parent === canvas.scene)) ?? null;
  const combatant = combat?.combatant;
  const tokenDoc = combatant?.token;
  if ( !combat?.started || !tokenDoc?.actor?.hasPlayerOwner || (tokenDoc.parent !== canvas.scene) ) return;
  if ( isDown(combatant) ) return;
  const enemies = visibleEnemies(tokenDoc);
  if ( conditionState(tokenDoc, enemies).noActions ) return;
  const plan = suggestTurn(tokenDoc, movementLeft(tokenDoc).used);
  if ( !plan ) return;
  const shared = { ...describeSuggestion(plan), keys: [...suggestedKeys(plan)], round: combat.round, turn: combat.turn,
    x: tokenDoc.x, y: tokenDoc.y };
  const old = combatant.getFlag(MODULE_ID, "suggestion");
  if ( JSON.stringify(old) === JSON.stringify(shared) ) return;
  await combatant.setFlag(MODULE_ID, "suggestion", shared);
}, 400);

/** The suggestion the GM's screen shared, if it's for this turn and where the token stands now. */
function sharedSuggestion(tokenDoc) {
  const combat = currentCombatFor(tokenDoc);
  const shared = combat?.combatant?.getFlag(MODULE_ID, "suggestion");
  if ( !shared || !combat || (shared.round !== combat.round) || (shared.turn !== combat.turn) ) return null;
  if ( (shared.x !== tokenDoc.x) || (shared.y !== tokenDoc.y) ) return null; // It moved: the GM's update is on its way.
  return shared;
}

/** The items the suggestion uses, to mark them in the lists ("itemId.activityId"). */
function suggestedKeys(plan) {
  const keys = new Set();
  for ( const a of plan?.attacks ?? [] ) keys.add(`${a.itemId}.${a.activityId}`);
  if ( plan?.area ) keys.add(`${plan.area.itemId}.${plan.area.activityId}`);
  for ( const h of [plan?.heal, plan?.bonusHeal] ) {
    if ( !h ) continue;
    keys.add(`${h.itemId}.${h.activityId}`);
    if ( h.spell?.castActivityId ) keys.add(`${h.spell.castItemId}.${h.spell.castActivityId}`);
  }
  return keys;
}

/* -------------------------------------------- */
/*  Standard actions                             */
/* -------------------------------------------- */

/**
 * The actions anyone can take, for the world's rules version. Keys are dnd5e's CONFIG.DND5E.rules entries, which
 * point at the right rules page for the version (SRD 5.1 for 2014, the 2024 rules for 2024): the name links to it.
 * (Attack and casting a spell are the lists above, so they aren't repeated.)
 */
const STANDARD_2014 = ["dash", "disengage", "dodge", "help", "hide", "ready", "search", "useanobject"];
const STANDARD_2024 = ["dash", "disengage", "dodge", "help", "hide", "influence", "ready", "search", "study", "utilize"];

/** @returns {{key: string, uuid: string|null, name: string, text: string}[]} */
export function standardActions() {
  const modern = isModern();
  return (modern ? STANDARD_2024 : STANDARD_2014).map(key => ({
    key,
    uuid: CONFIG.DND5E.rules[key] ?? null,
    name: t(`NPCAUTOPILOT.Std.${key}.Name`),
    // A 2024 wording where the rule changed, else the one wording for both.
    text: (modern && game.i18n.has(`NPCAUTOPILOT.Std.${key}.Text2024`)) ? t(`NPCAUTOPILOT.Std.${key}.Text2024`)
      : t(`NPCAUTOPILOT.Std.${key}.Text`)
  }));
}

/* -------------------------------------------- */
/*  The window                                   */
/* -------------------------------------------- */

/**
 * The options window. One per client, showing one token at a time.
 * ApplicationV2 (Foundry 14): _prepareContext gathers the data, _renderHTML returns the content, _replaceHTML puts it
 * in the window. Buttons with data-action="use" call PlayerOptions.#onUse.
 */
export class PlayerOptions extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "npca-player-options",
    classes: ["npca-options"],
    window: { title: "NPCAUTOPILOT.Options.Title", icon: "fa-solid fa-list-check", resizable: true },
    position: { width: 380, height: "auto", top: 90, left: 110 },
    actions: { use: PlayerOptions.#onUse, pass: PlayerOptions.#onPass, runTurn: PlayerOptions.#onRunTurn, pip: PlayerOptions.#onPip,
      more: PlayerOptions.#onMore, less: PlayerOptions.#onLess }
  };

  /** The one window on this client. */
  static #instance = null;

  /** The token it shows. */
  tokenDoc = null;

  /** Opened by the turn starting (closed again when that turn ends), rather than by the player. */
  autoOpened = false;

  /**
   * Show the options for a token (opening the window, or switching it to this token).
   * @param {TokenDocument} tokenDoc
   * @param {object} [options]
   * @param {boolean} [options.auto]   Opened because its turn started.
   */
  static show(tokenDoc, { auto=false }={}) {
    const app = PlayerOptions.#instance ??= new PlayerOptions();
    // A window the player opened themselves stays "theirs" (it doesn't close when the turn ends).
    app.autoOpened = auto && (!app.rendered || app.autoOpened);
    app.tokenDoc = tokenDoc;
    app.render({ force: true });
    return app;
  }

  /** The window, if it's open on this client. */
  static get current() {
    const app = PlayerOptions.#instance;
    return app?.rendered ? app : null;
  }

  /** Redraw if open (something on the board changed), at most a few times a second. */
  static refresh = foundry.utils.debounce(() => {
    const app = PlayerOptions.current;
    if ( !app ) return;
    if ( !app.tokenDoc?.parent?.tokens.has(app.tokenDoc.id) ) return app.close();
    app.render();
  }, 150);

  /** @override */
  get title() {
    return this.tokenDoc ? t("NPCAUTOPILOT.Options.TitleFor", { name: this.tokenDoc.name }) : super.title;
  }

  /** @override */
  async _prepareContext() {
    const tokenDoc = this.tokenDoc;
    if ( !tokenDoc?.actor ) return { empty: true };
    const enemies = visibleEnemies(tokenDoc);
    const cond = conditionState(tokenDoc, enemies);
    const movement = movementLeft(tokenDoc);
    // The suggested turn: planned here if this screen has the map, else the one the GM's screen shared.
    const drawn = !!tokenDoc.object && (tokenDoc.parent === canvas?.scene);
    const plan = showsPlan() && !cond.noActions && drawn ? suggestTurn(tokenDoc, movement.used) : null;
    const shared = showsPlan() && !cond.noActions && !drawn ? sharedSuggestion(tokenDoc) : null;
    // "Run this turn": the GM, with the PC autopilot setting on, on this character's turn, and it can act.
    const combat = currentCombatFor(tokenDoc);
    const canRun = game.user.isGM && isEligible(tokenDoc) && !!combat && !cond.noActions && !isDown(combat.combatant);
    return {
      plan,
      shared,
      canRun,
      economy: economyFor(tokenDoc),
      pause: pauseFor(tokenDoc),
      suggested: shared ? new Set(shared.keys) : suggestedKeys(plan),
      canUse: tokenDoc.actor.isOwner,
      cond,
      movement,
      attacks: attackOptions(tokenDoc, enemies, cond),
      turn: turnOptions(tokenDoc, enemies, cond),
      standard: standardActions()
    };
  }

  /** @override */
  async _renderHTML(context) {
    const esc = foundry.utils.escapeHTML;
    if ( context.empty ) return `<p class="npca-none">${t("NPCAUTOPILOT.Options.NoToken")}</p>`;
    const m = context.movement;
    const move = m.inCombat
      ? t("NPCAUTOPILOT.Options.MovementLeft", { left: m.left, speed: m.speed, units: m.units })
      : t("NPCAUTOPILOT.Options.Speed", { speed: m.speed, units: m.units });
    const otherSpeeds = m.other.length ? ` <span class="npca-dim">(${esc(m.other.join(", "))})</span>` : "";
    // Incapacitated (or worse): nothing in the window can be used, only read.
    const canAct = context.canUse && !context.cond.noActions;
    const conditions = context.cond.notes.length
      ? `<ul class="npca-conditions">${context.cond.notes.map(n => `<li>${n}</li>`).join("")}</ul>` : "";

    const who = a => {
      if ( a.inReach.length ) return `<div class="npca-who npca-ok">${t("NPCAUTOPILOT.Options.CanHit", { names: esc(a.inReach.join(", ")) })}</div>`
        + (a.longRange.length ? `<div class="npca-who npca-warn">${t("NPCAUTOPILOT.Options.LongRange", { names: esc(a.longRange.join(", ")) })}</div>` : "");
      if ( a.longRange.length ) return `<div class="npca-who npca-warn">${t("NPCAUTOPILOT.Options.LongRange", { names: esc(a.longRange.join(", ")) })}</div>`;
      return `<div class="npca-who npca-dim">${t("NPCAUTOPILOT.Options.NobodyInReach")}</div>`;
    };
    const attacks = context.attacks.length ? context.attacks.map(a => `
      <li class="npca-option${context.suggested.has(`${a.itemId}.${a.activityId}`) ? " npca-suggested" : ""}">
        <button type="button" data-action="use" data-item-id="${a.itemId}" data-activity-id="${a.activityId}"
          ${canAct ? "" : "disabled"} data-tooltip="${t("NPCAUTOPILOT.Options.UseHint")}">
          <img src="${esc(a.img ?? "icons/svg/sword.svg")}" alt="">
          <span class="npca-name">${esc(a.name)}</span>
        </button>
        <div class="npca-stats">${esc(a.toHit)} ${t("NPCAUTOPILOT.Options.ToHit")}${a.damage ? `, ${esc(a.damage)}` : ""}${a.rangeText ? ` · ${esc(a.rangeText)}` : ""}</div>
        ${who(a)}
      </li>`).join("") : `<li class="npca-none">${t("NPCAUTOPILOT.Options.NoAttacks")}</li>`;

    // Spells, features, potions: one row each, greyed out when it can't be used now (no slot, no uses left).
    const row = o => {
      const conc = o.endsConcentration ? t("NPCAUTOPILOT.Options.EndsConcentration", { name: o.endsConcentration })
        : (o.concentration ? t("NPCAUTOPILOT.Options.Concentration") : "");
      const tags = [o.how, conc].filter(Boolean).join(" · ");
      const targets = (o.targets === null) ? ""
        : (o.targets.length ? `<div class="npca-who npca-ok">${t("NPCAUTOPILOT.Options.InRange", { names: esc(o.targets.join(", ")) })}</div>`
          : `<div class="npca-who npca-dim">${t("NPCAUTOPILOT.Options.NobodyInRange")}</div>`);
      return `
      <li class="npca-option${o.usable ? "" : " npca-spent"}${context.suggested.has(`${o.itemId}.${o.activityId}`) ? " npca-suggested" : ""}">
        <button type="button" data-action="use" data-item-id="${o.itemId}" data-activity-id="${o.activityId}"
          ${canAct && o.usable ? "" : "disabled"} data-tooltip="${t("NPCAUTOPILOT.Options.UseHint")}">
          <img src="${esc(o.img ?? "icons/svg/book.svg")}" alt="">
          <span class="npca-name">${esc(o.name)}</span>
          ${tags ? `<span class="npca-tag">${esc(tags)}</span>` : ""}
        </button>
        ${o.detail ? `<div class="npca-stats">${esc(o.detail)}</div>` : ""}
        ${targets}
      </li>`;
    };
    const section = (key, list) => list.length
      ? `<h3>${t(`NPCAUTOPILOT.Options.${key}`)}</h3><ul class="npca-list">${list.map(row).join("")}</ul>` : "";
    const turn = context.turn;
    const slots = turn.slots.length ? `<div class="npca-slots"><i class="fa-solid fa-wand-sparkles"></i> ${t("NPCAUTOPILOT.Options.Slots")}: `
      + turn.slots.map(s => `<span class="${s.value ? "" : "npca-dim"}">${esc(s.label)} ${s.value}/${s.max}</span>`).join(", ") + `</div>` : "";

    // Standard actions: the name links to the rules page (Foundry opens content links wherever they are).
    const standard = context.standard.map(a => `
      <li class="npca-std${canAct ? "" : " npca-spent"}">
        ${a.uuid ? `<a class="content-link" draggable="true" data-link data-uuid="${esc(a.uuid)}" data-type="JournalEntryPage"
          data-tooltip="${t("NPCAUTOPILOT.Options.RulesHint")}"><i class="fa-solid fa-book-section" inert></i>${esc(a.name)}</a>`
          : `<strong>${esc(a.name)}</strong>`}
        <span class="npca-std-text">${esc(a.text)}</span>
      </li>`).join("");

    // The suggested turn (if the setting shows it to this user).
    let suggestion = "";
    if ( context.plan || context.shared ) {
      const { line, why } = context.shared ?? describeSuggestion(context.plan);
      suggestion = `<div class="npca-suggestion"><div class="npca-suggestion-head"><i class="fa-solid fa-star"></i>
        ${t("NPCAUTOPILOT.PCPlan.Title")}</div><div>${line}</div>${why ? `<div class="npca-dim">${why}</div>` : ""}</div>`;
    }

    const run = context.canRun ? `<button type="button" class="npca-run" data-action="runTurn"
      data-tooltip="${t("NPCAUTOPILOT.PCPlan.RunHint")}"><i class="fa-solid fa-robot"></i> ${t("NPCAUTOPILOT.PCPlan.Run")}</button>` : "";

    return `
      ${pauseHTML(context.pause, context.canUse)}
      ${conditions}
      ${economyHTML(context.economy, context.canUse)}
      ${suggestion}
      ${run}
      <div class="npca-move"><i class="fa-solid fa-person-walking"></i> ${move}${otherSpeeds}</div>
      ${slots}
      <h3>${t("NPCAUTOPILOT.Options.Attacks")}</h3>
      <ul class="npca-list">${attacks}</ul>
      ${section("Actions", turn.action)}
      ${section("BonusActions", turn.bonus)}
      ${section("Reactions", turn.reaction)}
      ${section("Other", turn.other)}
      <h3>${t("NPCAUTOPILOT.Options.Standard")}</h3>
      <ul class="npca-list npca-std-list">${standard}</ul>`;
  }

  /** @override */
  _replaceHTML(result, content) {
    // The window scrolls when the list is long; keep the player's place when it refreshes (a token moves...).
    const top = content.scrollTop;
    content.innerHTML = result;
    content.scrollTop = top;
  }

  /** @override */
  _onRender(context, options) {
    super._onRender(context, options);
    // The "per turn" boxes: save as soon as one changes.
    for ( const input of this.element.querySelectorAll("input[data-per-turn]") ) {
      input.addEventListener("change", () => {
        const actor = this.tokenDoc?.actor;
        if ( actor?.isOwner ) setPerTurn(actor, { [input.dataset.perTurn]: Number(input.value) });
      });
    }
  }

  /**
   * Click on a pip: a full one is spent, an empty one is given back (fixing the count by hand).
   * @this {PlayerOptions}
   */
  static #onPip(event, target) {
    const combatant = combatantOf(this.tokenDoc);
    if ( combatant?.isOwner ) spend(combatant, target.dataset.kind, target.dataset.full === "true" ? 1 : -1);
  }

  /** + : one more of a kind this turn only (anything Action Surge and Haste don't cover). @this {PlayerOptions} */
  static #onMore(event, target) {
    const combatant = combatantOf(this.tokenDoc);
    if ( combatant?.isOwner ) adjustExtra(combatant, target.dataset.kind, 1);
  }

  /** − : one fewer this turn. @this {PlayerOptions} */
  static #onLess(event, target) {
    const combatant = combatantOf(this.tokenDoc);
    if ( combatant?.isOwner ) adjustExtra(combatant, target.dataset.kind, -1);
  }

  /**
   * Click on an option: use it exactly as the sheet would. dnd5e's usage dialog opens (if the activity has one) and
   * the player rolls; nothing is rolled for them.
   * @this {PlayerOptions}
   */
  static async #onRunTurn(event, target) {
    if ( !this.tokenDoc ) return;
    target.disabled = true;
    await runPlayerTurn(this.tokenDoc, movementLeft(this.tokenDoc).used);
  }

  /**
   * "Don't react" in the reaction box: tell the GM's screen this character won't react (reactions.js).
   * @this {PlayerOptions}
   */
  static async #onPass() {
    await passReaction(combatantOf(this.tokenDoc));
  }

  /**
   * Click on an option.
   * @this {PlayerOptions}
   */
  static async #onUse(event, target) {
    const actor = this.tokenDoc?.actor;
    if ( !actor?.isOwner ) return;
    const activity = actor.items.get(target.dataset.itemId)?.system.activities?.get(target.dataset.activityId);
    if ( !activity ) return;
    targetFor(target.dataset.targetId || null); // A reaction aimed at the attacker or caster: target it first.
    await activity.use({ event });
  }
}

/* -------------------------------------------- */
/*  Reaction pause                               */
/* -------------------------------------------- */

/**
 * A reaction pause waiting on this character (reactions.js keeps it on the combat while the GM's card waits).
 * @param {TokenDocument} tokenDoc
 * @returns {{info: object, entry: object}|null}
 */
function pauseFor(tokenDoc) {
  const combat = combatantOf(tokenDoc)?.combat;
  const pause = combat?.getFlag(MODULE_ID, "reactionPause");
  const entry = pause?.who?.find(w => w.tokenId === tokenDoc.id);
  return (pause?.info && entry) ? { info: pause.info, entry } : null;
}

/**
 * The box at the very top of the window while the GM waits on reactions: what happened, and this character's usable
 * reactions as buttons (the same "use" action as the rest of the window: dnd5e's dialog, the player rolls).
 */
function pauseHTML(pause, canUse) {
  if ( !pause ) return "";
  const esc = foundry.utils.escapeHTML;
  const { info, entry } = pause;
  const done = entry.used || entry.passed;
  const options = entry.used
    ? `<div class="npca-who npca-ok">${t("NPCAUTOPILOT.Pause.Used", { name: esc(entry.used) })}</div>`
    : entry.passed ? `<div class="npca-who npca-dim">${t("NPCAUTOPILOT.Pause.Passed")}</div>`
    : entry.options.map(o => `<button type="button" data-action="use" data-item-id="${o.itemId}"
        data-activity-id="${o.activityId}" data-target-id="${o.targetId ?? ""}" ${canUse ? "" : "disabled"}>${esc(o.name)}${hitsBack(info, o)}</button>`).join(" ")
      + ` <button type="button" class="npca-pass" data-action="pass" ${canUse ? "" : "disabled"}><i class="fa-solid fa-xmark"></i> ${t("NPCAUTOPILOT.Pause.Pass")}</button>`;
  return `<div class="npca-pause">
    <div class="npca-suggestion-head"><i class="fa-solid fa-hand"></i> ${t("NPCAUTOPILOT.Pause.PlayerTitle")}</div>
    <div>${describePause(info, { forPlayer: true })}</div>
    <div class="npca-pause-options">${options}</div>
    ${done ? "" : `<div class="npca-dim">${t("NPCAUTOPILOT.Pause.PlayerHint")}</div>`}
  </div>`;
}

/* -------------------------------------------- */
/*  Actions, bonus actions and reactions         */
/* -------------------------------------------- */

/**
 * What the character has left this turn, if the counting is on and it's in a started combat.
 * @param {TokenDocument} tokenDoc
 */
function economyFor(tokenDoc) {
  if ( !trackingOn() ) return null;
  const combatant = combatantOf(tokenDoc);
  if ( !combatant ) return null;
  return { ...readEconomy(combatant), perTurn: perTurn(tokenDoc.actor) };
}

/**
 * The pips at the top of the window: one per action, bonus action and reaction, full while it's still there. Clicking
 * a pip fixes the count by hand; + and − change this turn's total; "Per turn" sets the usual amounts.
 * @param {object|null} economy   From economyFor.
 * @param {boolean} canEdit       This user owns the character.
 */
function economyHTML(economy, canEdit) {
  if ( !economy ) return "";
  const icons = { action: "fa-solid fa-circle", bonus: "fa-solid fa-play", reaction: "fa-solid fa-rotate-left" };
  const dis = canEdit ? "" : "disabled";
  const rows = KINDS.map(kind => {
    const { max, used, left } = economy[kind];
    const pips = [];
    for ( let i = 0; i < Math.max(max, used); i++ ) {
      const full = i < left;
      const over = i >= max; // Used more than it had (fixed by hand, or a second reaction): shown in red.
      pips.push(`<button type="button" class="npca-pip${full ? " npca-full" : ""}${over ? " npca-over" : ""}"
        data-action="pip" data-kind="${kind}" data-full="${full}" ${dis}
        data-tooltip="${t(full ? "NPCAUTOPILOT.Economy.Spend" : "NPCAUTOPILOT.Economy.Restore")}"><i class="${icons[kind]}"></i></button>`);
    }
    const adjust = canEdit ? `<span class="npca-adjust">
        <button type="button" data-action="less" data-kind="${kind}" data-tooltip="${t("NPCAUTOPILOT.Economy.Less")}">−</button>
        <button type="button" data-action="more" data-kind="${kind}" data-tooltip="${t("NPCAUTOPILOT.Economy.More")}">+</button>
      </span>` : "";
    const note = (kind === "action") && economy.hasted ? ` <span class="npca-dim">(${t("NPCAUTOPILOT.Economy.Hasted")})</span>` : "";
    return `<div class="npca-econ-row npca-econ-${kind}"><span class="npca-econ-label">${t(`NPCAUTOPILOT.Economy.${kind}`)}${note}</span>
      <span class="npca-pips">${pips.join("") || `<span class="npca-dim">—</span>`}</span>${adjust}</div>`;
  }).join("");
  const attacks = economy.attacks > 0
    ? `<div class="npca-who npca-ok">${t("NPCAUTOPILOT.Economy.AttacksLeft", { count: economy.attacks })}</div>` : "";
  const per = canEdit ? `<details class="npca-per-turn"><summary>${t("NPCAUTOPILOT.Economy.PerTurn")}</summary>
      ${KINDS.map(kind => `<label>${t(`NPCAUTOPILOT.Economy.${kind}`)}
        <input type="number" min="0" max="9" step="1" value="${economy.perTurn[kind]}" data-per-turn="${kind}"></label>`).join("")}
    </details>` : "";
  return `<div class="npca-economy">${rows}${attacks}${per}</div>`;
}

/* -------------------------------------------- */
/*  When it opens                                */
/* -------------------------------------------- */

/**
 * Is this token a player character this user should see the options for? Its owner (a player, not the GM), or any
 * GM, for a creature a player owns.
 * @param {TokenDocument} tokenDoc
 */
function showsFor(tokenDoc) {
  const actor = tokenDoc?.actor;
  if ( !actor ) return false;
  // The GM: any player character, including one only the GM owns (a character run for a small party).
  if ( game.user.isGM ) return actor.hasPlayerOwner || (actor.type === "character");
  return actor.hasPlayerOwner && actor.testUserPermission(game.user, "OWNER");
}

/**
 * Hook: combatTurnChange(combat, prior, current), on every client. When a player character's turn starts, open the
 * options for its owner and the GM. When the turn moves on, a window the turn opened closes again.
 */
export function onTurnForOptions(combat) {
  if ( !game.settings.get(MODULE_ID, "playerOptions") ) return;
  const tokenDoc = combat.combatant?.token;
  const open = PlayerOptions.current;
  if ( open?.autoOpened && (open.tokenDoc !== tokenDoc) ) open.close();
  if ( !combat.started || !tokenDoc || !showsFor(tokenDoc) ) return;
  if ( isDown(combat.combatant) ) return; // At 0 HP: death saves, not options.
  PlayerOptions.show(tokenDoc, { auto: true });
}

/**
 * The button and the hotkey: open the window for the token you've selected, or your own character's token on this
 * scene, or (GM) whoever's turn it is; close it if it's already open.
 */
export function toggleOptions() {
  if ( PlayerOptions.current ) return PlayerOptions.current.close();
  const controlled = canvas.tokens?.controlled.map(t => t.document).find(showsFor);
  // Your own character's token: on the scene you're looking at, or (no map on this screen) the active scene.
  const scene = canvas?.scene ?? game.scenes.active;
  const character = game.user.character;
  const own = character ? scene?.tokens.find(d => d.actor === character || (d.actorLink && (d.actorId === character.id))) : null;
  const turn = (game.combat ?? game.combats.find(c => c.started && c.active))?.combatant?.token;
  const tokenDoc = controlled ?? own ?? (showsFor(turn) ? turn : null);
  if ( !tokenDoc ) return ui.notifications.info(t("NPCAUTOPILOT.Options.PickToken"));
  PlayerOptions.show(tokenDoc);
}
