/**
 * The battlefield snapshot: everything the planner needs to know about the NPC and the creatures around it,
 * read once at the start of its turn.
 *
 * It reads: the NPC (speed, AC, HP, position), the enemies it can see (AC, HP, speed, reach, how hard they hit,
 * whether they cast spells or are concentrating), its allies (where they stand) and which grid spaces are occupied
 * (so it doesn't try to end its move on top of someone).
 */
import { CANNOT_ACT, MODULE_ID, FLAGS, MINDLESS_TYPES } from "./constants.js";
import { listAttacks } from "./actions.js";
import { readSelf } from "./conditions.js";
import { lightRulesOn, lightAt, canSeeInLight } from "./light.js";

/** Statuses that stop a creature moving at all. */
const NO_MOVEMENT = ["grappled", "restrained", ...CANNOT_ACT];

/**
 * Build the snapshot for a token's turn.
 * @param {TokenDocument} tokenDoc   The NPC whose turn it is.
 * @param {Combat} combat            The combat it is in (only combatants count as enemies).
 * @returns {object|null}            Null if the token isn't on the scene the GM is looking at.
 */
export function takeSnapshot(tokenDoc, combat, { usedMovement=0 }={}) {
  // Pathing and line-of-sight need the token's canvas object, which only exists on the viewed scene.
  const token = tokenDoc.object;
  if ( !token || (tokenDoc.parent !== canvas.scene) ) return null;

  const actor = tokenDoc.actor;
  const grid = tokenDoc.parent.grid;

  // Speed in scene units (normally feet). dnd5e stores it at system.attributes.movement.walk, .fly and so on.
  // A creature that flies faster than it walks (a dragon: walk 40, fly 80) flies, unless it's prone (a prone
  // flyer has fallen and must stand up first).
  const movement = actor.system.attributes?.movement ?? {};
  const walk = Number(movement.walk) || 0;
  const fly = Number(movement.fly) || 0;
  const moveAction = ((fly > walk) && !actor.statuses.has("prone")) ? "fly" : "walk";
  let speed = (moveAction === "fly") ? fly : walk;
  if ( NO_MOVEMENT.some(s => actor.statuses.has(s)) ) speed = 0;

  // Conditions (conditions.js). Prone: standing up costs half its speed, rounded down (both rule sets); at speed 0
  // it can't stand. Frightened by something we can't place: it stays where it is (it mustn't move closer to the
  // source, and we can't tell which way that is), and the card tells the GM.
  // What the Dash action adds: its speed again (before standing up and before what it has already walked), or
  // nothing if it can't move at all.
  const dashExtra = speed;
  const conditions = readSelf(actor, tokenDoc.parent);
  conditions.standing = conditions.prone && (speed > 0);
  if ( conditions.standing ) speed -= Math.floor(speed / 2);
  if ( conditions.frightenedBy === null ) speed = 0;
  // A player character planning part-way through its turn: only the movement it has left.
  speed = Math.max(0, speed - usedMovement);

  const hp = actor.system.attributes?.hp ?? {};
  const int = Number(actor.system.abilities?.int?.value ?? 10);
  const type = actor.system.details?.type?.value ?? null;
  const self = { tokenDoc, token, actor, speed, moveAction, name: tokenDoc.name, conditions,
    dashExtra: ((speed > 0) || (usedMovement > 0)) && (conditions.frightenedBy !== null) ? dashExtra : 0,
    ac: Number(actor.system.attributes?.ac?.value) || 10,
    hp: Number(hp.value) || 0, hpMax: Number(hp.max) || 0,
    int,
    // Morale (planner.js): mindless creatures and ones the GM set to "Fights to the death" never flee or surrender.
    mindless: (int <= 5) && MINDLESS_TYPES.includes(type),
    fearless: !!tokenDoc.getFlag(MODULE_ID, FLAGS.FIGHT_TO_DEATH),
    // The GM's "Runs when this many of its side are down" from the robot dialog (0 = only the usual morale rules).
    fleeAfter: Math.max(0, Math.floor(Number(tokenDoc.getFlag(MODULE_ID, FLAGS.FLEE_AFTER)) || 0)),
    npc: actor.type === "npc" && !actor.hasPlayerOwner };

  // Everyone else in this combat who is on the same scene and still standing.
  const enemies = [];
  const allies = [];
  const occupied = new Map(); // "i,j" -> {friendly: boolean} for every grid space another creature stands in.
  let enemiesDown = 0;        // Enemies in this fight who are down (so the card can say why there's nothing to do).
  // Its own side in this fight, itself included, and how many of them are down or have surrendered (group morale).
  const side = { total: 1, down: 0 };
  const attackDowned = game.settings.get(MODULE_ID, "attackDowned");
  for ( const combatant of combat.combatants ) {
    const other = combatant.token;
    if ( !other || (other === tokenDoc) || (other.parent !== tokenDoc.parent) || !other.actor ) continue;
    // Down: out of the fight, unless the "Attack downed characters" setting is on and it's a character still
    // making death saves (then it stays a target, marked `downed`).
    const downed = attackDowned && isDowned(combatant);
    const surrendered = !!other.getFlag(MODULE_ID, FLAGS.SURRENDERED);
    if ( areAllies(tokenDoc, other) ) {
      side.total++;
      if ( isDown(combatant) || surrendered ) side.down++;
    }
    if ( isDown(combatant) && !downed ) {
      if ( areEnemies(tokenDoc, other) ) enemiesDown++;
      // An ally at 0 HP who is still making death saves (a player character, when a friendly NPC is autopiloted):
      // healing gets them back up, so the healer wants to know where they are.
      else if ( areAllies(tokenDoc, other) && isDowned(combatant) ) allies.push(allyEntry(other, true));
      continue;
    }

    const friendly = !areEnemies(tokenDoc, other);
    for ( const o of other.getOccupiedGridSpaceOffsets() ) occupied.set(`${o.i},${o.j}`, { friendly });
    // A creature that surrendered still stands there, but it's out of the fight: not a target, not an ally to heal.
    if ( surrendered ) {
      if ( !friendly ) enemiesDown++;
      continue;
    }

    if ( friendly ) {
      if ( areAllies(tokenDoc, other) ) allies.push(allyEntry(other, false));
      continue;
    }
    // Only what the NPC can actually see. A blinded creature still knows where (non-hidden, visible) enemies
    // are by sound, so walls don't hide them from it; it attacks at disadvantage (conditions.js).
    if ( !other.object ) continue;
    // In the dark (light.js), a creature that can't see an enemy still knows where it is unless it hid, like being
    // blinded: it fights it at disadvantage ("unseen", conditions.attackEdge).
    let unseen = false;
    if ( conditions.blinded ? (other.hidden || other.actor.statuses.has("invisible")) : !canSee(token, other.object) ) {
      if ( conditions.blinded || other.hidden || !canSeeFrom(token, token.center, other.object, { ignoreLight: true }) ) continue;
      unseen = true;
    }
    // And the other way: it can't see us because of the light (we stand in darkness beyond its darkvision, or in
    // magical darkness), though nothing else hides us: we attack it with advantage (conditions.attackEdge).
    const cantSeeUs = !conditions.invisible && canSeeFrom(other.object, other.object.center, token, { ignoreLight: true })
      && !canSeeFrom(other.object, other.object.center, token);

    const a = other.actor;
    // How dangerous it is up close: its best melee attack (used for opportunity-attack risk), its reach, and
    // its speed (can it get to us next turn?).
    const melee = listAttacks(a).filter(x => x.type === "melee");
    const best = melee.reduce((b, x) => (x.avgDamage > (b?.avgDamage ?? -1) ? x : b), null);
    enemies.push({
      unseen,
      cantSeeUs,
      tokenDoc: other,
      token: other.object,
      actor: a,
      id: other.id,
      name: other.name,
      ac: Number(a.system.attributes?.ac?.value) || 10,
      hp: Number(a.system.attributes?.hp?.value) || 0,
      hpMax: Number(a.system.attributes?.hp?.max) || 0,
      // How far it could come at us next turn: walking, or flying if that's faster.
      speed: Math.max(Number(a.system.attributes?.movement?.walk) || 0, Number(a.system.attributes?.movement?.fly) || 0) || 30,
      reach: Math.max(5, ...melee.map(x => x.reach)),
      melee: best ? { toHit: best.toHit, avgDamage: best.avgDamage } : { toHit: 2, avgDamage: 2 }, // Unarmed strike.
      // Can it act at all? (A stunned or downed PC can't make opportunity attacks or chase.)
      able: !downed && !CANNOT_ACT.some(st => a.statuses.has(st)),
      // At 0 HP and making death saves: unconscious by the rules (even if no status is shown), and each hit
      // is a failed death save. `failures` is how many it has already.
      downed,
      failures: downed ? (Number(a.system.attributes.death?.failure) || 0) : 0,
      concentrating: a.statuses.has("concentrating"),
      charmer: !!conditions.charmedBy?.some(t => t.id === other.id), // Charmed by this one: can't attack it.
      caster: isCaster(a)
    });
  }

  // Creatures on the scene that aren't in this fight (a pack of zombies nobody has rolled initiative for) still stand
  // in the way: Foundry won't let a token walk through a living hostile one, and nobody can stop in their square.
  // The dead don't block (Foundry lets tokens move onto them).
  const inCombat = new Set(combat.combatants.map(c => c.tokenId));
  for ( const other of tokenDoc.parent.tokens ) {
    if ( (other === tokenDoc) || inCombat.has(other.id) || !other.actor ) continue;
    const hp = other.actor.system.attributes?.hp;
    if ( (hp && (hp.value <= 0)) || other.actor.statuses.has("dead") ) continue;
    const friendly = !areEnemies(tokenDoc, other);
    for ( const o of other.getOccupiedGridSpaceOffsets() ) {
      const k = `${o.i},${o.j}`;
      if ( !occupied.has(k) ) occupied.set(k, { friendly });
    }
  }

  return { self, enemies, allies, enemiesDown, side, occupied, grid, scene: tokenDoc.parent, combat };
}

/* -------------------------------------------- */
/*  Helpers                                     */
/* -------------------------------------------- */

/**
 * Is a combatant out of the fight? (Marked defeated, 0 HP, or dead. Unconscious above 0 HP, e.g. from Sleep,
 * is not: it can still be attacked.)
 * @param {Combatant} combatant
 * @returns {boolean}
 */
/**
 * An ally, as the planner sees it: where it is, and how hurt (for healing). `downed`: at 0 HP, making death saves.
 * Allies that are down stay out of everything else (they don't block squares or count for Guardian).
 */
function allyEntry(other, downed) {
  const hp = other.actor.system.attributes?.hp ?? {};
  return { tokenDoc: other, id: other.id, name: other.name, actor: other.actor, downed,
    hp: Number(hp.value) || 0, hpMax: Number(hp.max) || 0, type: other.actor.system.details?.type?.value ?? null };
}

export function isDown(combatant) {
  const actor = combatant.actor;
  if ( combatant.isDefeated || !actor ) return true;
  const hp = actor.system.attributes?.hp;
  if ( hp && (hp.value <= 0) ) return true;
  return actor.statuses.has("dead");
}

/**
 * Is this a character at 0 HP who is still making death saves (not dead, not marked defeated)? Only player
 * characters make death saves; monsters at 0 HP are dead.
 * @param {Combatant} combatant
 * @returns {boolean}
 */
export function isDowned(combatant) {
  const actor = combatant.actor;
  if ( !actor || (actor.type !== "character") || combatant.isDefeated || actor.statuses.has("dead") ) return false;
  const hp = Number(actor.system.attributes?.hp?.value);
  return (hp <= 0) && ((Number(actor.system.attributes?.death?.failure) || 0) < 3);
}

/**
 * Does this creature cast spells? (Spellcasting levels from classes or an NPC's spell level, or any
 * levelled spell on its sheet.)
 */
function isCaster(actor) {
  const sc = actor.system.attributes?.spell ?? actor.system.attributes?.spellcasting;
  if ( Number(actor.system.details?.spellLevel) > 0 ) return true;
  if ( sc && (typeof sc === "object") && Number(sc.level) > 0 ) return true;
  if ( Object.values(actor.spellcastingClasses ?? {}).length ) return true;
  return actor.items.some(i => (i.type === "spell") && (Number(i.system.level) > 0));
}

/** Same side (both hostile, or both friendly)? */
export function areAllies(a, b) {
  const D = CONST.TOKEN_DISPOSITIONS;
  const side = d => (((d.disposition === D.HOSTILE) || (d.disposition === D.SECRET)) ? -1
    : (d.disposition === D.FRIENDLY ? 1 : 0));
  return (side(a) !== 0) && (side(a) === side(b));
}

/**
 * Are two tokens on opposite sides? Hostile (and secret) tokens fight friendly ones. Neutral tokens fight nobody.
 * @param {TokenDocument} a
 * @param {TokenDocument} b
 * @returns {boolean}
 */
export function areEnemies(a, b) {
  const side = doc => {
    const D = CONST.TOKEN_DISPOSITIONS;
    if ( (doc.disposition === D.HOSTILE) || (doc.disposition === D.SECRET) ) return -1;
    if ( doc.disposition === D.FRIENDLY ) return 1;
    return 0;
  };
  return (side(a) * side(b)) === -1;
}

/**
 * Can the NPC see the other token? Stage 1 rules: hidden tokens and invisible creatures are unseen (unless the NPC
 * has blindsight or truesight), and a wall that blocks sight between the two centres hides it.
 * This tests the walls directly rather than the GM's own view, so it works even if the GM can see everything.
 * @param {Token} viewer
 * @param {Token} other
 * @returns {boolean}
 */
export function canSee(viewer, other) {
  return canSeeFrom(viewer, viewer.center, other);
}

/**
 * Could the NPC see the other token if it stood with its centre at `from`? (Used to check line of sight for
 * ranged attacks from spaces it might move to.)
 * @param {Token} viewer
 * @param {{x: number, y: number}} from
 * @param {Token} other
 * @param {object} [options]
 * @param {boolean} [options.ignoreLight]  Only walls, hiding and invisibility: not the light.
 * @returns {boolean}
 */
export function canSeeFrom(viewer, from, other, { ignoreLight=false }={}) {
  if ( other.document.hidden ) return false;
  const senses = viewer.actor?.system.attributes?.senses?.ranges ?? viewer.actor?.system.attributes?.senses ?? {};
  const specialSight = (Number(senses.truesight) > 0) || (Number(senses.blindsight) > 0);
  if ( other.actor?.statuses.has("invisible") && !specialSight ) return false;

  try {
    // Same approach as Token#checkCollision in Foundry 14, but with the "sight" wall type.
    const scene = viewer.document.parent;
    const level = scene.levels.get(viewer.document._source.level);
    if ( !level ) return true; // Foundry treats "no level" as "nothing collides".
    const origin = { x: from.x, y: from.y, elevation: viewer.document.elevation };
    const destination = { ...other.center, elevation: other.document.elevation };
    const blocked = CONFIG.Canvas.polygonBackends.sight.testCollision(origin, destination,
      { type: "sight", mode: "any", level });
    if ( blocked ) return false;
    // Light (light.js, setting "Light affects what creatures see"): darkness needs darkvision in range, magical
    // darkness needs blindsight, truesight or Devil's Sight. Only on the scene being viewed (the light is drawn there).
    if ( !ignoreLight && lightRulesOn() && (scene === canvas.scene) ) {
      // Grid distance, as the game measures it (a straight line is a little longer on diagonals).
      const feet = canvas.grid.measurePath([from, destination]).distance;
      return canSeeInLight(viewer.actor, feet, lightAt(destination), lightAt(origin));
    }
    return true;
  } catch ( err ) {
    console.warn("NPC Autopilot | Line-of-sight test failed; treating the target as visible.", err);
    return true;
  }
}
