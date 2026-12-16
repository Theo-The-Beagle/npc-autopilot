/**
 * The planner: decides what the NPC does this turn.
 *
 * Stage 1 rule (melee mooks): go for the nearest enemy it can see, measured by the path it would actually walk
 * (not as the crow flies), and hit it with whichever single melee attack does the most expected damage
 * (chance to hit x average damage). If no enemy can be reached this turn, walk towards the nearest one.
 *
 * The result is a plain object (a "plan") with no live documents in it, so it can be stored on the approval card
 * and shown to the GM before anything happens.
 */
import { takeSnapshot } from "./snapshot.js";
import { findApproaches } from "./pathing.js";
import { getTactics } from "./token-config.js";

/**
 * Build a plan for a token's turn.
 * @param {TokenDocument} tokenDoc
 * @param {Combat} combat
 * @param {object} [options]
 * @param {string} [options.targetId]   Force this target (Change target, or replaying a card's plan on Play it).
 * @param {boolean} [options.gmChoice]  True if the GM picked that target, so the card says so.
 * @returns {object}                    The plan (see the bottom of this function for its fields).
 */
export function buildPlan(tokenDoc, combat, { targetId, gmChoice=false }={}) {
  const plan = {
    tokenId: tokenDoc.id,
    sceneId: tokenDoc.parent.id,
    combatId: combat.id,
    combatantId: combat.combatant?.id,
    round: combat.round,
    turn: combat.turn,
    name: tokenDoc.name,
    tactics: getTactics(tokenDoc),
    kind: "none",        // "attack" (maybe after moving), "move" (can't reach anyone this turn) or "none".
    reason: "",          // Localisation key + data explaining the choice.
    reasonData: {},
    options: []          // Every enemy it could go for, for the Change target buttons.
  };

  const snap = takeSnapshot(tokenDoc, combat);
  if ( !snap ) return { ...plan, reason: "NPCAUTOPILOT.Reason.NotViewed" };

  const attacks = listMeleeAttacks(tokenDoc.actor);
  if ( !attacks.length ) return { ...plan, reason: "NPCAUTOPILOT.Reason.NoMelee" };
  if ( !snap.enemies.length ) return { ...plan, reason: "NPCAUTOPILOT.Reason.NoEnemies" };

  // Work out a route to every visible enemy (one search for all of them), using the longest reach the NPC has.
  const maxReach = Math.max(...attacks.map(a => a.reach));
  const approaches = findApproaches(snap, maxReach);
  const candidates = [];
  for ( const enemy of snap.enemies ) {
    const approach = approaches.get(enemy.id);
    if ( approach ) candidates.push({ enemy, approach });
  }
  plan.options = candidates
    .map(c => ({ id: c.enemy.id, name: c.enemy.name, distance: Math.round(c.approach.totalCost),
      arrives: c.approach.arrives }))
    .sort((a, b) => a.distance - b.distance);
  if ( !candidates.length ) return { ...plan, reason: "NPCAUTOPILOT.Reason.NoRoute" };

  // Pick the target: the GM's choice if given, else reachable-this-turn first, then nearest by path,
  // then the one it would hurt most.
  for ( const c of candidates ) c.best = bestAttackAt(snap, attacks, c.enemy, c.approach.end);
  let chosen;
  if ( targetId ) chosen = candidates.find(c => c.enemy.id === targetId);
  if ( !chosen ) {
    candidates.sort((a, b) => (Number(b.approach.arrives && !!b.best) - Number(a.approach.arrives && !!a.best))
      || (a.approach.totalCost - b.approach.totalCost)
      || ((b.best?.expected ?? 0) - (a.best?.expected ?? 0)));
    chosen = candidates[0];
  }

  const { enemy, approach, best } = chosen;
  Object.assign(plan, {
    gmChoice: !!gmChoice && (enemy.id === targetId), // Kept on the plan so Play it can pass it on.
    targetId: enemy.id,
    targetName: enemy.name,
    targetAC: enemy.ac,
    waypoints: approach.waypoints,
    moveCost: Math.round(approach.moveCost),
    totalCost: Math.round(approach.totalCost)
  });

  if ( approach.arrives && best ) {
    Object.assign(plan, {
      kind: "attack",
      itemId: best.activity.item.id,   // The executor finds the activity again with
      activityId: best.activity.id,    // actor.items.get(itemId).system.activities.get(activityId).
      activityName: best.activity.item.name === best.activity.name || !best.activity.name
        ? best.activity.item.name : `${best.activity.item.name} (${best.activity.name})`,
      toHit: best.toHit,
      chance: Math.round(best.chance * 100),
      avgDamage: Math.round(best.avgDamage)
    });
    plan.reason = plan.gmChoice ? "NPCAUTOPILOT.Reason.GMChoice" : "NPCAUTOPILOT.Reason.Nearest";
  } else {
    plan.kind = approach.waypoints.length ? "move" : "none";
    plan.reason = plan.gmChoice ? "NPCAUTOPILOT.Reason.GMChoiceOutOfReach" : "NPCAUTOPILOT.Reason.OutOfReach";
  }
  plan.reasonData = { target: enemy.name, distance: plan.totalCost, units: snap.grid.units || "ft" };
  return plan;
}

/* -------------------------------------------- */
/*  Attacks                                      */
/* -------------------------------------------- */

/**
 * Every melee attack activity the NPC can use as its action.
 * dnd5e 6: items hold activities in item.system.activities; attack activities have type "attack" and
 * attack.type.value "melee" or "ranged".
 * Multiattack is a separate feature with no attack activity of its own, so Stage 1 ignores it (Stage 2).
 * @param {Actor5e} actor
 * @returns {{activity: object, reach: number, toHit: number, avgDamage: number}[]}
 */
export function listMeleeAttacks(actor) {
  const attacks = [];
  for ( const item of actor.items ) {
    for ( const activity of item.system.activities ?? [] ) {
      if ( activity.type !== "attack" ) continue;
      if ( activity.attack?.type?.value !== "melee" ) continue;
      if ( !["action", ""].includes(activity.activation?.type ?? "") ) continue; // Not bonus actions, reactions etc.
      if ( activity.canUse === false ) continue;
      attacks.push({
        activity,
        reach: Number(item.system.range?.reach) || Number(activity.range?.reach) || 5,
        toHit: Math.round(averageOf(activity.labels?.toHit)),
        avgDamage: (activity.labels?.damage ?? []).reduce((sum, d) => sum + averageOf(d.formula), 0)
      });
    }
  }
  return attacks;
}

/**
 * The best attack to use against an enemy from a given position, or null if none reaches.
 * @returns {{activity: object, toHit: number, chance: number, avgDamage: number, expected: number}|null}
 */
function bestAttackAt(snap, attacks, enemy, position) {
  const distance = distanceBetween(snap, position, enemy);
  let best = null;
  for ( const a of attacks ) {
    if ( distance > a.reach ) continue;
    const chance = hitChance(a.toHit, enemy.ac);
    const expected = chance * a.avgDamage;
    if ( !best || (expected > best.expected) ) best = { ...a, chance, expected };
  }
  return best;
}

/**
 * Chance to hit: roll d20 + bonus, hit on total >= AC. A natural 1 always misses and a natural 20 always hits,
 * so the chance is clamped between 5% and 95%.
 */
export function hitChance(toHit, ac) {
  return Math.clamp((21 - (ac - toHit)) / 20, 0.05, 0.95);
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

/**
 * Distance for reach purposes between the NPC (with its top-left corner at `position`) and an enemy.
 * Square grids: count grid spaces, diagonals included, between the nearest spaces each covers (the 5e way).
 * Other grids: Foundry's measured distance between centres, less the tokens' sizes.
 */
export function distanceBetween(snap, position, enemy) {
  const { grid, self } = snap;
  if ( grid.isSquare ) {
    const mine = self.tokenDoc.getOccupiedGridSpaceOffsets({ x: position.x, y: position.y });
    const theirs = enemy.tokenDoc.getOccupiedGridSpaceOffsets();
    let min = Infinity;
    for ( const a of mine ) for ( const b of theirs ) {
      min = Math.min(min, Math.max(Math.abs(a.i - b.i), Math.abs(a.j - b.j)) * grid.distance);
    }
    return min;
  }
  const from = self.tokenDoc.getCenterPoint({ x: position.x, y: position.y });
  const to = enemy.token.center;
  const centres = grid.measurePath([from, to]).distance;
  const size = d => (Math.max(d.width, d.height) - 1) * grid.distance / 2;
  return Math.max(0, centres - size(self.tokenDoc) - size(enemy.tokenDoc));
}
