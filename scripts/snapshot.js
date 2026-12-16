/**
 * The battlefield snapshot: everything the planner needs to know about the NPC and the creatures around it,
 * read once at the start of its turn.
 *
 * Stage 1 reads: the NPC (speed, position), the enemies it can see (AC, HP, where they stand) and which grid
 * spaces are occupied (so it doesn't try to end its move on top of someone).
 */
import { CANNOT_ACT } from "./constants.js";

/** Statuses that stop a creature moving at all. */
const NO_MOVEMENT = ["grappled", "restrained", ...CANNOT_ACT];

/**
 * Build the snapshot for a token's turn.
 * @param {TokenDocument} tokenDoc   The NPC whose turn it is.
 * @param {Combat} combat            The combat it is in (only combatants count as enemies).
 * @returns {object|null}            Null if the token isn't on the scene the GM is looking at.
 */
export function takeSnapshot(tokenDoc, combat) {
  // Pathing and line-of-sight need the token's canvas object, which only exists on the viewed scene.
  const token = tokenDoc.object;
  if ( !token || (tokenDoc.parent !== canvas.scene) ) return null;

  const actor = tokenDoc.actor;
  const grid = tokenDoc.parent.grid;

  // Walking speed in scene units (normally feet). dnd5e stores it at system.attributes.movement.walk.
  let speed = Number(actor.system.attributes?.movement?.walk) || 0;
  if ( NO_MOVEMENT.some(s => actor.statuses.has(s)) ) speed = 0;

  const self = { tokenDoc, token, actor, speed, name: tokenDoc.name };

  // Everyone else in this combat who is on the same scene and still standing.
  const enemies = [];
  const occupied = new Map(); // "i,j" -> {friendly: boolean} for every grid space another creature stands in.
  for ( const combatant of combat.combatants ) {
    const other = combatant.token;
    if ( !other || (other === tokenDoc) || (other.parent !== tokenDoc.parent) || !other.actor ) continue;
    if ( isDown(combatant) ) continue;

    const friendly = !areEnemies(tokenDoc, other);
    for ( const o of other.getOccupiedGridSpaceOffsets() ) occupied.set(`${o.i},${o.j}`, { friendly });

    if ( friendly ) continue;
    if ( !other.object || !canSee(token, other.object) ) continue; // Only what the NPC can actually see.

    enemies.push({
      tokenDoc: other,
      token: other.object,
      actor: other.actor,
      id: other.id,
      name: other.name,
      ac: Number(other.actor.system.attributes?.ac?.value) || 10,
      hp: Number(other.actor.system.attributes?.hp?.value) || 0,
      hpMax: Number(other.actor.system.attributes?.hp?.max) || 0
    });
  }

  return { self, enemies, occupied, grid, scene: tokenDoc.parent, combat };
}

/* -------------------------------------------- */
/*  Helpers                                     */
/* -------------------------------------------- */

/**
 * Is a combatant out of the fight? (Marked defeated, 0 HP, or dead/unconscious.)
 * @param {Combatant} combatant
 * @returns {boolean}
 */
export function isDown(combatant) {
  const actor = combatant.actor;
  if ( combatant.isDefeated || !actor ) return true;
  const hp = actor.system.attributes?.hp;
  if ( hp && (hp.value <= 0) ) return true;
  return actor.statuses.has("dead") || actor.statuses.has("unconscious");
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
  if ( other.document.hidden ) return false;
  const senses = viewer.actor?.system.attributes?.senses?.ranges ?? viewer.actor?.system.attributes?.senses ?? {};
  const specialSight = (Number(senses.truesight) > 0) || (Number(senses.blindsight) > 0);
  if ( other.actor?.statuses.has("invisible") && !specialSight ) return false;

  try {
    // Same approach as Token#checkCollision in Foundry 14, but with the "sight" wall type.
    const scene = viewer.document.parent;
    const level = scene.levels.get(viewer.document._source.level);
    if ( !level ) return true; // Foundry treats "no level" as "nothing collides".
    const origin = { ...viewer.center, elevation: viewer.document.elevation };
    const destination = { ...other.center, elevation: other.document.elevation };
    const blocked = CONFIG.Canvas.polygonBackends.sight.testCollision(origin, destination,
      { type: "sight", mode: "any", level });
    return !blocked;
  } catch ( err ) {
    console.warn("NPC Autopilot | Line-of-sight test failed; treating the target as visible.", err);
    return true;
  }
}
