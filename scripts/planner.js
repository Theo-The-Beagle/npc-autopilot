/**
 * The planner: decides what the NPC does this turn.
 *
 * HOW IT CHOOSES (Stage 2)
 * It tries every space it could end its move in, every enemy it can see and every way it has of attacking
 * (its Multiattack routines, or one attack), and gives each combination a score:
 *
 *   score = expected damage            (chance to hit x average damage, for every attack it makes)
 *         + target bonuses             (finishing a target off; weak targets for Int 6+; casters and
 *                                        concentrating enemies for Int 12+)
 *         - opportunity-attack risk    (damage it expects to take for walking out of an enemy's reach)
 *         - exposure                   (ending its turn where enemies can hit it, for profiles that keep away)
 *
 * The highest score is the plan. The second-highest distinct plan (another target or another way of attacking)
 * is what the card's "Next option" button shows.
 *
 * INTELLIGENCE BANDS (the creature's Int score)
 *   1-5   goes for the nearest enemy, fills each attack with its best attack and hardly cares about opportunity
 *         attacks. Animals still run when badly hurt; mindless creatures never do (see MORALE).
 *   6-11  goes for the weakest enemy it can hit, uses Multiattack properly, avoids opportunity attacks
 *         (Disengage with a bonus action if it has one), and pulls back when badly hurt.
 *   12+   as 6-11, plus it focuses spellcasters and enemies holding concentration.
 *
 * HEALING (Stage 5)
 * Healing it can use as its action (Cure Wounds, a potion) is scored next to the attacks: the hit points it would
 * restore, counted only up to what's missing and worth more the closer the creature is to dropping, less what it
 * spends (a slot, a potion). Healing that takes a bonus action (Healing Word, Second Wind) is added on top of
 * whatever the turn is, when someone is at half HP or below. Int 1-5 creatures only ever heal themselves.
 *
 * MORALE (Stage 5)
 * It pulls back when it's badly hurt (below its tactics profile's threshold), or when half or more of its own side is
 * down and it's at half HP or below (group morale, NPCs only). Animals and other dim creatures run too; mindless ones
 * (undead, constructs, oozes and plants with Int 5 or less) and tokens set to "Fights to the death" never do. If it
 * can't get away from the enemies, an NPC with Int 6+ surrenders instead (world setting "Surrender when cornered",
 * off by default); otherwise it runs as far as it can, as before. A creature that surrendered takes no more turns.
 *
 * LEGENDARY ACTIONS (Stage 5)
 * buildPlan with `legendary` plans one legendary action instead of a turn: only its legendary options (actions.js
 * listLegendary), only what it can afford, from where it stands (or after moving up to half its speed, for Pounce),
 * no healing, no fleeing and no walking towards anyone if nothing is in reach. When it will get plenty more chances
 * before its own turn, an option is scored per legendary action it costs, so it doesn't spend two on Wing Attack
 * when two tail attacks would do more.
 *
 * TACTICS PROFILES only change the weights (see PROFILES below); they never add special rules.
 *
 * The plan is a plain object (no live documents), so it can be stored on the approval card.
 */
import { TACTICS, MODULE_ID, FLAGS } from "./constants.js";
import { takeSnapshot, canSeeFrom } from "./snapshot.js";
import { findApproaches, reachableSpaces } from "./pathing.js";
import { getTactics } from "./token-config.js";
import { listAttacks, listSpells, listAreaFeatures, listSaveFeatures, meetsRequirements, listHeals, listLegendary, parseMultiattack, findBonusDisengage, attackMode, hitChance,
  saveFailChance, attacksPerAction } from "./actions.js";
import { prepareArea, pointCandidates, bestAreaAt, verifyPlacement, regionShapeData } from "./areas.js";
import { attackEdge, seesInvisible } from "./conditions.js";
import { trackingOn, combatantForActor, readEconomy } from "./economy.js";

/**
 * Weights for each tactics profile.
 *   ranged     Multiplier on the value of ranged attacks (an archer would rather shoot than stab for the same damage).
 *   keepAway   How much it dislikes ending its turn where enemies can hit it (0 = doesn't care).
 *   oaFear     How much it weighs damage from opportunity attacks it would provoke (1 = at face value).
 *   flee       Retreats when its HP falls to this fraction of its maximum (Int 6+ only; 0 = never).
 *   weak       How much it prefers hurt enemies (Int 6+).
 *   allies     Bonus for ending next to an ally (Guardian).
 */
const PROFILES = {
  [TACTICS.BRUTE]:      { ranged: 0.8, keepAway: 0,   oaFear: 0.5, flee: 0.15, weak: 1,   allies: 0 },
  [TACTICS.SKIRMISHER]: { ranged: 1.0, keepAway: 0.4, oaFear: 1.5, flee: 0.25, weak: 1.5, allies: 0 },
  [TACTICS.ARCHER]:     { ranged: 1.3, keepAway: 1.0, oaFear: 1.2, flee: 0.25, weak: 1,   allies: 0 },
  [TACTICS.CASTER]:     { ranged: 1.2, keepAway: 1.0, oaFear: 1.5, flee: 0.3,  weak: 1,   allies: 0 },
  [TACTICS.GUARDIAN]:   { ranged: 0.9, keepAway: 0,   oaFear: 1.0, flee: 0,    weak: 0.5, allies: 1 },
  [TACTICS.COWARD]:     { ranged: 1.2, keepAway: 1.5, oaFear: 2.0, flee: 0.5,  weak: 1,   allies: 0 }
};

/** Int bands, from the creature's Intelligence score. */
export function intBand(int) {
  if ( int <= 5 ) return "low";
  if ( int <= 11 ) return "mid";
  return "high";
}

/**
 * Build a plan for a token's turn.
 * @param {TokenDocument} tokenDoc
 * @param {Combat} combat
 * @param {object} [options]
 * @param {string} [options.targetId]   Only consider this target (Change target, or replaying a card's plan).
 * @param {boolean} [options.gmChoice]  True if the GM picked that target, so the card says so.
 * @param {number} [options.rank]       0 = the best plan, 1 = the next best ("Next option"), and so on.
 * @param {boolean} [options.stayPut]   Only consider attacking from where it stands (the re-check after moving).
 * @param {string} [options.choice]     Pick this choice again if it's still possible (Play it replays the card).
 * @param {boolean} [options.skipFlee]  Don't consider retreating (Next option on a retreat card).
 * @returns {object}                    The plan (see makePlan for its fields).
 */
export function buildPlan(tokenDoc, combat, { targetId, gmChoice=false, rank=0, stayPut=false, choice=null, skipFlee=false,
  attacksOnly=false, usedMovement=0, legendary=null, forceFlee=false }={}) {
  const plan = {
    tokenId: tokenDoc.id,
    sceneId: tokenDoc.parent.id,
    combatId: combat.id,
    combatantId: combat.combatant?.id,
    round: combat.round,
    turn: combat.turn,
    name: tokenDoc.name,
    tactics: getTactics(tokenDoc),
    kind: "none",        // "attack" (maybe after moving), "move" (can't hit anyone this turn), "flee" or "none".
    reason: "",          // For "none"/"move": a localisation key + data explaining why.
    reasonData: {},
    why: [],             // For attacks and fleeing: short reasons, each {key, data}, joined on the card.
    notes: [],           // Things the GM should know (e.g. "couldn't read its Multiattack").
    options: [],         // Every enemy it could go for, for the Change target buttons.
    rank: 0,
    hasNext: false,
    choice: null         // Id of the option chosen ("<enemy id>|<attacks>"), so Play it can replay exactly that.
  };

  // It surrendered on an earlier turn: it does nothing until the GM clears that in the robot dialog.
  if ( tokenDoc.getFlag(MODULE_ID, FLAGS.SURRENDERED) ) return { ...plan, reason: "NPCAUTOPILOT.Reason.Surrendered" };

  const snap = takeSnapshot(tokenDoc, combat, { usedMovement });
  if ( !snap ) return { ...plan, reason: "NPCAUTOPILOT.Reason.NotViewed" };

  const actor = tokenDoc.actor;

  // ---- Conditions that take the turn out of the autopilot's hands (conditions.js) ------------------------------
  const cond = snap.self.conditions;
  if ( cond.cantAct ) {
    const label = CONFIG.statusEffects.find(e => e.id === cond.cantAct)?.name ?? cond.cantAct;
    return { ...plan, reason: "NPCAUTOPILOT.Reason.CantAct", reasonData: { condition: game.i18n.localize(label) } };
  }
  if ( cond.charmedBy === null ) return { ...plan, reason: "NPCAUTOPILOT.Reason.CharmedUnknown" };
  if ( cond.frightenedBy === null ) plan.notes.push("NPCAUTOPILOT.Note.FrightenedUnknown");

  // Weapons and natural attacks, spells it can cast right now (one entry per slot level it could use), and area
  // features like a breath weapon. Areas (Fireball, a cone of fire) are placed separately from the rest.
  // A legendary action: only its legendary options, and the plan belongs to that creature, not the current turn.
  if ( legendary ) {
    plan.legendary = { pending: true };
    plan.combatantId = combat.combatants.find(c => c.tokenId === tokenDoc.id)?.id ?? null;
  }
  const everything = legendary ? listLegendary(actor, { anyCost: !!legendary.replan })
    : [...listAttacks(actor), ...listSpells(actor), ...listAreaFeatures(actor), ...listSaveFeatures(actor)];
  // Healing (actions.js listHeals): none while re-checking an attack mid-turn, nor as a legendary action.
  const heals = (attacksOnly || legendary) ? [] : listHeals(actor);
  if ( !everything.length && !heals.length ) {
    return { ...plan, reason: legendary ? "NPCAUTOPILOT.Reason.NoLegendary" : "NPCAUTOPILOT.Reason.NoAttacks" };
  }
  const attacks = everything.filter(a => !a.area);
  // attacksOnly: re-checking a single-target plan mid-turn (executor), which mustn't turn into an area spell.
  const areas = attacksOnly ? [] : everything.filter(a => a.area);
  if ( !snap.enemies.length ) {
    return { ...plan, reason: snap.enemiesDown ? "NPCAUTOPILOT.Reason.AllDown" : "NPCAUTOPILOT.Reason.NoEnemies" };
  }

  const ctx = makeContext(snap, attacks, plan, { legendary: !!legendary });
  plan.int = snap.self.int;
  plan.band = ctx.band;
  // Every finished plan gets the chance of a bonus-action heal on top (addBonusHeal).
  const done = (p, choiceMade) => addBonusHeal(finish(p, choiceMade, snap, ctx), snap, ctx, heals);

  // Routes to every enemy (by the path it would really walk), for "nearest" and for the Change target list.
  const approaches = findApproaches(snap, ctx.closeReach);
  plan.options = snap.enemies
    .filter(e => approaches.has(e.id) || ctx.canShoot)
    .map(e => {
      const a = approaches.get(e.id);
      return { id: e.id, name: e.name, distance: Math.round(a?.totalCost ?? straightDistance(snap, snap.self.tokenDoc, e)),
        arrives: true };
    })
    .sort((a, b) => a.distance - b.distance);
  if ( !plan.options.length ) return { ...plan, reason: "NPCAUTOPILOT.Reason.NoRoute" };
  ctx.nearestId = plan.options[0].id;

  // ---- Morale: badly hurt, or its side is losing? Pull back, or give up if it's cornered --------------------------
  // "Next option" on that card (skipFlee) shows what it would do if it stood and fought.
  if ( !legendary && !skipFlee && !targetId && !stayPut && ((choice === "flee") || (!choice && (rank === 0))) ) {
    // forceFlee (the AI brain, brain.js): pulling back is offered as an option whenever the creature could flee at
    // all (not mindless, not "Fights to the death"), even if the morale rules wouldn't choose it themselves.
    const chosen = forceFlee && (choice === "flee") && !snap.self.mindless && !snap.self.fearless;
    const why = fleeReason(snap, ctx) ?? (chosen ? { key: "NPCAUTOPILOT.Why.FleeChoice", data: {} } : null);
    const flee = why ? planFlee(snap, ctx, why) : null;
    if ( flee ) return done({ ...plan, choice: "flee", hasNext: true }, flee);
  }

  // ---- Score every (space, target, way of attacking) --------------------------------------------------------------
  // A legendary action moves only if the option says so (Pounce: half its speed); otherwise it stays put.
  const legendaryMove = o => Math.floor((snap.self.speed * (o.legendary?.move ?? 0)) / 5) * 5;
  const maxMove = legendary ? Math.max(0, ...everything.map(legendaryMove)) : snap.self.speed;
  let spaces = (stayPut || !maxMove) ? reachableSpaces(snap, 0) : reachableSpaces(snap, maxMove);
  // Frightened: it can't end any closer to the source of its fear than it starts.
  if ( cond.frightenedBy?.length ) {
    const start = { x: tokenDoc.x, y: tokenDoc.y };
    spaces = spaces.filter(sp => cond.frightenedBy.every(src =>
      distanceBetween(snap, sp.point, { tokenDoc: src }) >= distanceBetween(snap, start, { tokenDoc: src })));
  }
  let targets = snap.enemies.filter(e => !e.charmer); // Charmed: never attacks its charmer.
  if ( targetId ) targets = targets.filter(e => e.id === targetId);
  else if ( ctx.band === "low" ) targets = targets.filter(e => e.id === ctx.nearestId); // Dumb: nearest only.

  // Areas: each option's effect on every enemy and bystander, and (for spells placed at a point) the spots worth
  // trying, worked out once. A low-Int creature aims at the nearest enemy; the GM's choice must be caught.
  const areaPrep = areas.map(a => {
    const prepared = prepareArea(snap, a, { band: ctx.band, downedValue: DOWNED_FAILURE });
    return { option: a, prepared };
  });
  const required = targetId ?? ((ctx.band === "low") ? ctx.nearestId : null);
  for ( const a of areaPrep ) {
    a.points = a.option.area.fromSelf ? null : pointCandidates(snap, a.prepared, { band: ctx.band, required });
  }

  // Healing as its action: not when the GM picked a target to attack (Change target).
  const actionHeals = targetId ? [] : heals.filter(h => h.activation === "action");

  const candidates = [];
  const spaceInfos = [];
  for ( const space of spaces ) {
    const here = spaceInfo(snap, ctx, space);
    spaceInfos.push(here);
    for ( const enemy of targets ) {
      const best = bestRoutineAt(snap, ctx, here, enemy);
      if ( !best ) continue;
      candidates.push(scoreCandidate(snap, ctx, here, enemy, best));
    }
    for ( const a of areaPrep ) {
      const placed = bestAreaAt(snap, a.prepared, here, { band: ctx.band, required, points: a.points });
      if ( placed ) candidates.push(scoreArea(snap, ctx, here, a, placed));
    }
    for ( const h of actionHeals ) {
      const healed = bestHealAt(snap, ctx, here, h);
      if ( healed ) candidates.push(healed);
    }
  }

  // Legendary: drop moves an option doesn't allow, and, with plenty of chances left before its own turn, score each
  // option per legendary action it costs.
  if ( legendary ) {
    const optionOf = c => c.area ? c.area.option : c.best.chosen[0].attack;
    for ( let i = candidates.length - 1; i >= 0; i-- ) {
      const c = candidates[i];
      if ( c.here.space.cost > legendaryMove(optionOf(c)) ) candidates.splice(i, 1);
      else if ( legendary.spread ) c.score /= optionOf(c).legendary.cost;
    }
  }

  // Keep the best space for each distinct choice (target + way of attacking, or which area), then rank them. Areas
  // are checked again with Foundry's own shape and walls before one is offered (verifyArea).
  const keyOf = c => c.area ? `area|${c.area.option.key}` : c.heal ? `heal|${c.heal.key}|${c.who.id}`
    : `${c.enemy.id}|${c.best.label}`;
  const distinct = new Map();
  for ( const c of candidates ) {
    const id = keyOf(c);
    if ( c.area ) {
      const list = distinct.get(id) ?? [];
      list.push(c);
      distinct.set(id, list);
    } else if ( !distinct.has(id) || (c.score > distinct.get(id).score) ) distinct.set(id, c);
  }
  for ( const [id, value] of distinct ) {
    if ( !Array.isArray(value) ) continue;
    const ok = verifyArea(snap, ctx, value);
    if ( ok ) distinct.set(id, ok);
    else distinct.delete(id);
  }
  const ranked = [...distinct.values()].sort((a, b) => b.score - a.score);
  // Foundry has the last word on movement (walls, terrain, creatures in the way). If it won't let the route reach the
  // space an option was scored from, that option can't happen: drop it rather than "attack" from too far away.
  // (Only the top few are checked: each check asks Foundry for a path.)
  const reaches = c => {
    if ( !c.here.space.cost ) return true;
    const end = c.here.space.route().end;
    return (end.x === c.here.point.x) && (end.y === c.here.point.y);
  };
  for ( let i = 0; i < Math.min(ranked.length, 8); ) {
    if ( reaches(ranked[i]) ) i++;
    else ranked.splice(i, 1);
  }
  // For checking the planner's choices (the console, tests): the top choices and their scores.
  plan.ranking = ranked.slice(0, 6).map(c => ({ choice: keyOf(c), name: c.area ? c.area.option.name
    : c.heal ? `${c.heal.name} → ${c.who.name}`
    : `${c.enemy.name}: ${c.best.chosen.map(x => x.attack.name).join(", ")}`, score: Math.round(c.score * 10) / 10,
    detail: c.area ? { value: c.placed.value, caught: c.placed.caught.map(e => `${e.name} ${Math.round(e.worth)}`),
      at: c.here.point, lost: c.lost, ...c.parts } : c.heal ? { worth: c.worth, at: c.here.point }
      : { value: c.best.value, at: c.here.point } }));

  if ( ranked.length ) {
    let index = choice ? ranked.findIndex(c => keyOf(c) === choice) : -1;
    if ( index < 0 ) index = rank % ranked.length;
    const pick = ranked[index];
    plan.rank = index;
    plan.hasNext = ranked.length > 1;
    plan.choice = keyOf(pick);
    if ( legendary ) {
      const { itemId, activityId, name, cost, linked } = (pick.area ? pick.area.option : pick.best.chosen[0].attack).legendary;
      plan.legendary = { itemId, activityId, name, cost, linked };
    }
    if ( pick.area ) return done(plan, areaPlan(snap, ctx, pick, { gmChoice: !!gmChoice && !!targetId }));
    if ( pick.heal ) return done(plan, healPlan(pick));
    return done(plan, attackPlan(snap, ctx, pick, { gmChoice: !!gmChoice && (pick.enemy.id === targetId) }));
  }

  // ---- Nobody to hit this turn: move towards a target -------------------------------------------------------------
  // (A legendary action doesn't walk anywhere: it waits for a better moment.)
  if ( legendary ) return { ...plan, reason: "NPCAUTOPILOT.Reason.NoLegendary" };
  if ( stayPut ) return { ...plan, reason: "NPCAUTOPILOT.Reason.FellShort" };
  return done(plan, movePlan(snap, ctx, approaches, targetId, gmChoice, actionLeft(actor)));
}

/**
 * Has it still got its action this turn? (Only known when "Track actions" is on; otherwise assume it has: the
 * autopilot plans at the start of a turn.)
 */
function actionLeft(actor) {
  const combatant = trackingOn() && combatantForActor(actor);
  return combatant ? (readEconomy(combatant).action.left > 0) : true;
}

/* -------------------------------------------- */
/*  Setting up                                   */
/* -------------------------------------------- */

/**
 * Everything about the NPC that doesn't change from space to space.
 */
function makeContext(snap, attacks, plan, { legendary=false }={}) {
  const actor = snap.self.actor;
  const profile = PROFILES[plan.tactics] ?? PROFILES[TACTICS.BRUTE];
  const band = intBand(snap.self.int);

  // Ways of attacking: each Multiattack routine, and every single attack on its own (always allowed). A legendary
  // action is one attack: no Multiattack.
  const routines = legendary ? [] : parseMultiattack(actor, attacks);
  const hasMultiattack = actor.items.some(i => (i.system.identifier === "multiattack") || /^multiattack\b/i.test(i.name));
  if ( !legendary && hasMultiattack && !routines.length ) plan.notes.push("NPCAUTOPILOT.Note.MultiattackUnread");
  const byKey = new Map(attacks.map(a => [a.key, a]));
  // Player characters (and anything with Extra Attack): the Attack action is that many attacks, each with any
  // weapon (spells don't count: casting is the Magic action).
  const extra = (routines.length || legendary) ? 1 : attacksPerAction(actor);
  const weapons = attacks.filter(a => !a.spell && !a.save && !a.autoHit);
  const ways = [
    ...routines.map(r => ({ multiattack: { itemId: r.itemId, activityId: r.activityId, name: r.name },
      slots: r.slots.map(sl => ({ attacks: sl.keys.map(k => byKey.get(k)).filter(Boolean), only: sl.only })) })),
    ...((extra > 1) && weapons.length ? [{ multiattack: null, extraAttack: extra,
      slots: Array.from({ length: extra }, () => ({ attacks: weapons, only: null })) }] : []),
    ...attacks.map(a => ({ multiattack: null, slots: [{ attacks: [a], only: null }] }))
  ];

  return {
    profile, band, attacks, ways,
    disengage: findBonusDisengage(actor),
    // The reach used to find routes "to" an enemy: its longest melee reach, or 5 ft for a creature with only
    // ranged attacks (used when it has to walk towards someone it can't shoot yet).
    closeReach: Math.max(5, ...attacks.filter(a => a.type === "melee").map(a => a.reach)),
    canShoot: attacks.some(a => a.range),
    longestRange: Math.max(0, ...attacks.map(a => a.range ?? 0))
  };
}

/**
 * Facts about one space: who could hit the NPC there, whether it's next to an enemy (disadvantage on ranged
 * attacks), and the opportunity attacks it would provoke getting there.
 */
function spaceInfo(snap, ctx, space) {
  const doc = snap.self.tokenDoc;
  const here = { x: doc.x, y: doc.y };
  const atStart = space.cost === 0;
  const info = { space, point: space.point, oaRisk: 0, provokers: [], threatenedBy: 0, reachableBy: 0, nearAlly: false };

  for ( const e of snap.enemies ) {
    if ( !e.able ) continue;
    const dEnd = distanceBetween(snap, space.point, e);
    // Leaving an enemy's reach provokes an opportunity attack (walking around inside its reach doesn't).
    if ( !atStart && (distanceBetween(snap, here, e) <= e.reach) && (dEnd > e.reach) ) {
      info.provokers.push(e);
      info.oaRisk += hitChance(e.melee.toHit, snap.self.ac) * e.melee.avgDamage;
    }
    if ( dEnd <= e.reach ) info.threatenedBy++;                       // It can hit us right where we stand.
    else if ( dEnd <= e.speed + e.reach ) info.reachableBy++;         // It can walk up and hit us next turn.
    if ( dEnd <= 5 ) info.enemyAdjacent = true;                        // Ranged attacks at disadvantage.
  }
  info.nearAlly = snap.allies.some(a => !a.downed && (distanceBetween(snap, space.point, a) <= 5));
  // Frightened by a creature it can see from here: its attacks have disadvantage.
  const fear = snap.self.conditions.frightenedBy;
  if ( fear?.length ) {
    const centre = doc.getCenterPoint(space.point);
    info.fearInSight = fear.some(src => src.object && canSeeFrom(snap.self.token, centre, src.object));
  }
  return info;
}

/* -------------------------------------------- */
/*  Attacks from a space                         */
/* -------------------------------------------- */

/**
 * The best way of attacking `enemy` from this space: for each way (a Multiattack routine or one attack),
 * fill each slot with the attack that does the most expected damage from here.
 * @returns {{label: string, multiattack: object|null, attacks: object[], expected: number}|null}
 */
function bestRoutineAt(snap, ctx, here, enemy) {
  const distance = distanceBetween(snap, here.point, enemy);
  let los; // Line of sight from this space, worked out only if a ranged attack needs it.
  // Walls only: an enemy it can't see in the dark is still attacked, at disadvantage (enemy.unseen).
  const sight = () => los ??= canSeeFrom(snap.self.token, snap.self.tokenDoc.getCenterPoint(here.point), enemy.token,
    { ignoreLight: true });

  let best = null;
  for ( const way of ctx.ways ) {
    const chosen = [];
    const thrown = new Map(); // item id -> how many it has thrown so far this turn (can't throw more than it has).
    let expected = 0;
    for ( const slot of way.slots ) {
      let pick = null;
      for ( const a of slot.attacks ) {
        // Save features that only work on some creatures (Steal Body: helpless, 10 HP or fewer, a Humanoid or Beast).
        if ( a.requires && !meetsRequirements(a.requires, enemy.actor, { downed: !!enemy.downed }) ) continue;
        const needsSight = !((a.type === "melee") && (distance <= a.reach));
        const canThrow = (thrown.get(a.itemId) ?? 0) < a.quantity;
        const mode = attackMode(a, distance, { lineOfSight: needsSight ? sight() : true,
          enemyAdjacent: !!here.enemyAdjacent, only: (a.thrown && !canThrow) ? "melee" : slot.only });
        if ( !mode ) continue;
        // Advantage and disadvantage from range, both creatures' conditions, and the target dodging.
        const edge = attackEdge(snap.self.conditions, enemy, distance, { rangedDisadvantage: mode.disadvantage,
          fearInSight: !!here.fearInSight, enemySeesInvisible: seesInvisible(enemy.actor), ranged: mode.mode !== "melee" });
        if ( a.needsAdvantage && (edge.edge !== 1) ) continue; // Its extra damage only counts with advantage.
        // Spells that just deal damage (Magic Missile) always hit, and save spells don't roll to hit, so advantage
        // and disadvantage on attack rolls don't matter to either.
        if ( a.autoHit || a.save ) {
          mode.disadvantage = false;
          edge.edge = 0;
          edge.ours = { advantage: false, disadvantage: false };
          edge.autoCrit = false;
        }
        // Save spells: the target's own save bonus against the DC. `chance` is the chance any damage lands (always,
        // for half damage on a save), and `share` how much of the full damage to expect on average.
        let chance = a.autoHit ? 1 : hitChance(a.toHit, enemy.ac, edge.edge);
        let share = 1;
        let failChance = null;
        if ( a.save ) {
          failChance = saveFailChance(enemy.actor, a.save.ability, a.save.dc, { downed: !!enemy.downed });
          const half = a.save.onSave === "half";
          chance = half ? 1 : failChance;
          share = chance ? (failChance + (half ? (1 - failChance) * 0.5 : 0)) / chance : 0;
        }
        // Against a downed character what counts is failed death saves: one per hit, two on a critical.
        const crit = a.save ? 0 : (edge.autoCrit ? 1 : 0.05 * (edge.edge === 1 ? 2 : 1));
        // A spell's damage counts only up to the target's HP: overkill doesn't justify spending a bigger slot.
        const landed = a.avgDamage * share;
        const damageWorth = a.spell ? Math.min(landed, Math.max(1, enemy.hp)) : landed;
        let worth = enemy.downed ? DOWNED_FAILURE * (1 + Math.min(crit, chance) / Math.max(chance, 0.01)) : damageWorth;
        // What a failed save does besides damage (save features): a condition such as Stunned counts for its worth,
        // and one that takes the target out for good (Steal Body) for the target's HP plus a big bonus. Only on a
        // failure, so scaled by failChance against `chance` (the chance any damage lands).
        if ( a.onFail && (failChance !== null) ) {
          const ratio = failChance / Math.max(chance, 0.01);
          if ( a.onFail.kills ) worth = Math.max(worth, 0) + ratio * (Math.max(1, enemy.hp) + 20);
          else if ( !enemy.downed ) worth += ratio * a.onFail.worth;
        }
        const value = chance * worth * (mode.mode === "melee" ? 1 : ctx.profile.ranged);
        if ( !pick || (value > pick.value) ) pick = { attack: a, mode, edge, chance, failChance, value, damage: chance * landed,
          failures: enemy.downed ? chance * (1 + (Math.min(crit, chance) / Math.max(chance, 0.01))) : 0 };
      }
      if ( pick ) {
        chosen.push(pick);
        expected += pick.damage;
        if ( pick.mode.mode === "thrown" ) thrown.set(pick.attack.itemId, (thrown.get(pick.attack.itemId) ?? 0) + 1);
      }
    }
    if ( !chosen.length ) continue;
    // Spending a spell slot or a daily use costs something, so a caster saves its big slots for when they count
    // (a bigger slot wins only when the extra damage is worth it, e.g. to finish someone off).
    let value = chosen.reduce((s, c) => s + c.value - (c.attack.spell?.cost ?? c.attack.feature?.cost ?? 0), 0);
    // Damage past the target's HP is mostly wasted: it counts for a quarter (leftover attacks of a Multiattack can
    // still switch to someone else once it drops). Spells already count only up to its HP.
    if ( !enemy.downed && !chosen.some(c => c.attack.spell) ) value -= Math.max(0, expected - enemy.hp) * 0.75;
    // Compare with the bonus for finishing the target included (scoreCandidate adds it), so the way that can drop
    // it this turn wins over one that does a bit more damage on paper but leaves it standing.
    const finishes = (ctx.band !== "low") && !enemy.downed && (expected >= enemy.hp);
    const rank = value + (finishes ? 4 : 0);
    if ( !best || (rank > best.rank) ) {
      best = { way, chosen, expected, value, rank,
        label: way.multiattack ? `ma:${way.slots.length}:${chosen.map(c => c.attack.key).join(",")}` : chosen[0].attack.key };
    }
  }
  return best;
}

/** What one failed death save on a downed character is worth, in points of damage, when scoring. */
const DOWNED_FAILURE = 3;

/**
 * Turn (space, target, attacks) into a score.
 */
function scoreCandidate(snap, ctx, here, enemy, best) {
  const { profile, band } = ctx;
  const why = [];
  let score = best.value; // Already less the cost of any spell slot or daily use spent (bestRoutineAt).

  // A downed character: say so, and (Int 6+) value killing it, which no healing can undo.
  if ( enemy.downed ) {
    const failures = best.chosen.reduce((s, c) => s + c.failures, 0);
    why.push({ key: "NPCAUTOPILOT.Why.Downed", data: { target: enemy.name } });
    if ( (band !== "low") && (enemy.failures + failures >= 3) ) {
      score += 4;
      why.push({ key: "NPCAUTOPILOT.Why.Kill", data: { target: enemy.name } });
    }
  }
  // Finishing a target off is worth more than the damage alone (one less enemy acting).
  else if ( (band !== "low") && (best.expected >= enemy.hp) ) {
    score += 4;
    why.push({ key: "NPCAUTOPILOT.Why.Finish", data: { target: enemy.name } });
  }
  // Weak targets (Int 6+): the lower its HP compared with the other enemies, the better.
  if ( (band !== "low") && !enemy.downed ) {
    const maxHp = Math.max(...snap.enemies.map(e => e.hp), 1);
    score += profile.weak * 3 * (1 - (enemy.hp / maxHp));
  }
  // Casters and concentration (Int 12+).
  if ( band === "high" ) {
    if ( enemy.concentrating ) { score += 4; why.push({ key: "NPCAUTOPILOT.Why.Concentrating", data: { target: enemy.name } }); }
    else if ( enemy.caster ) { score += 2; why.push({ key: "NPCAUTOPILOT.Why.Caster", data: { target: enemy.name } }); }
  }

  const position = positionTerms(ctx, here);
  score += position.delta;
  return { here, enemy, best, score, why, disengage: position.disengage };
}

/**
 * The parts of a score that come from where it ends up rather than what it attacks.
 * @returns {{delta: number, disengage: object|null}}
 */
function positionTerms(ctx, here) {
  const { profile, band } = ctx;
  let delta = 0;
  // Opportunity attacks: with a bonus-action Disengage (Nimble Escape...) it walks away freely.
  // Low Int creatures barely think about them.
  let disengage = null;
  if ( here.oaRisk > 0 ) {
    if ( ctx.disengage && (band !== "low") ) disengage = ctx.disengage;
    else delta -= here.oaRisk * profile.oaFear * (band === "low" ? 0.3 : 1);
  }

  // Exposure: profiles that keep away don't want to end where enemies can hit them (Int 6+ think about it).
  if ( (band !== "low") && profile.keepAway ) {
    delta -= profile.keepAway * ((here.threatenedBy * 3) + here.reachableBy);
  }
  if ( profile.allies && here.nearAlly ) delta += profile.allies;

  // Tie-break: don't wander without reason.
  delta -= here.space.cost * 0.01;
  return { delta, disengage };
}

/* -------------------------------------------- */
/*  Areas                                        */
/* -------------------------------------------- */

/**
 * Score an area placed from one space: the damage it should do to everyone caught (less any harm to bystanders,
 * for low-Int creatures that don't care), less what it costs (a spell slot), plus where it ends up.
 */
function scoreArea(snap, ctx, here, a, placed) {
  const cost = a.option.spell?.cost ?? a.option.feature?.cost ?? 0;
  const position = positionTerms(ctx, here);
  // A spell placed at a range is weighed like any ranged attack for its tactics; a breath weapon isn't.
  const weight = a.option.area.fromSelf ? 1 : ctx.profile.ranged;
  const score = (placed.value * weight) - cost + position.delta;
  return { here, area: a, placed, score, disengage: position.disengage, parts: { weight, cost, delta: position.delta } };
}

/**
 * Of an area option's placements (one per space), take the best that still holds up when checked with Foundry's
 * own template shape and the walls (verifyPlacement). Only the few best are checked, best first.
 * @returns {object|null}  The candidate, with `verified` set, or null if none hold up.
 */
function verifyArea(snap, ctx, list) {
  list.sort((x, y) => y.score - x.score);
  const tried = new Set();
  for ( const c of list ) {
    if ( tried.size >= 6 ) break;
    const key = `${c.here.point.x},${c.here.point.y}|${JSON.stringify(c.placed.shape)}`;
    if ( tried.has(key) ) continue;
    tried.add(key);
    const check = verifyPlacement(snap, c.area.prepared, c.placed.shape, c.here.point);
    if ( check.blocked ) continue;
    if ( (ctx.band !== "low") && check.harmed.length ) continue;
    const caught = c.placed.caught.filter(e => check.caught.includes(e.id));
    if ( !caught.length ) continue;
    // Our maths and Foundry's disagree on someone at the very edge: go with Foundry's (who it really catches).
    const lost = c.placed.caught.length - caught.length;
    const value = caught.reduce((s, e) => s + e.worth, 0);
    const expected = caught.reduce((s, e) => s + e.damage, 0);
    const weight = c.area.option.area.fromSelf ? 1 : ctx.profile.ranged;
    const score = c.score - ((c.placed.value - value) * weight);
    return { ...c, placed: { ...c.placed, caught, value, expected }, score, verified: true, lost };
  }
  return null;
}

/** The plan for an area: where it stands, the shape, who it should catch, and why. */
function areaPlan(snap, ctx, pick, { gmChoice }) {
  const { here, area, placed, disengage } = pick;
  const why = [];
  if ( gmChoice ) why.push({ key: "NPCAUTOPILOT.Why.GMChoice", data: {} });
  why.push({ key: placed.caught.length > 1 ? "NPCAUTOPILOT.Why.AreaMany" : "NPCAUTOPILOT.Why.AreaOne",
    data: { count: placed.caught.length, names: placed.caught.map(e => e.name).join(", ") } });
  if ( ctx.band !== "low" ) why.push({ key: "NPCAUTOPILOT.Why.AreaNoAllies", data: {} });
  if ( disengage ) why.push({ key: "NPCAUTOPILOT.Why.Disengage", data: { feature: disengage.name } });
  else if ( here.provokers.length ) {
    why.push({ key: "NPCAUTOPILOT.Why.Provokes", data: { names: here.provokers.map(e => e.name).join(", ") } });
  }
  return { kind: "area", space: here.space, area, placed, why, disengage };
}

/* -------------------------------------------- */
/*  Healing                                      */
/* -------------------------------------------- */

/**
 * Who it could heal: itself, and (Int 6+, healing that reaches others) its allies, including allied characters at
 * 0 HP who are making death saves. Each comes with what healing them is worth (healWorth).
 */
function healTargets(snap, ctx, heal) {
  const self = snap.self;
  const out = [{ id: self.tokenDoc.id, name: self.name, tokenDoc: self.tokenDoc, hp: self.hp, hpMax: self.hpMax,
    downed: false, self: true, type: self.actor.system.details?.type?.value ?? null }];
  if ( !heal.selfOnly && (ctx.band !== "low") ) out.push(...snap.allies);
  // 2014 Cure Wounds and Healing Word have no effect on undead or constructs.
  return heal.skipsUndead ? out.filter(w => !["undead", "construct"].includes(w.type)) : out;
}

/**
 * What restoring `amount` hit points to a creature is worth, in the same points as damage when scoring.
 *  - only the hit points it's missing count (healing a scratch is mostly wasted);
 *  - at half HP or below each point counts 1.5 times, at a quarter or below twice: it's about to drop;
 *  - an ally at 0 HP getting back up is worth a lot more than the hit points (it acts again);
 *  - above three quarters, it isn't worth healing unless a full heal's worth is missing.
 * @returns {number}  0 if it isn't worth it.
 */
function healWorth(who, amount) {
  if ( !who.hpMax ) return 0;
  if ( who.downed ) return 8 + Math.min(amount, who.hpMax);
  const missing = who.hpMax - who.hp;
  if ( missing <= 0 ) return 0;
  const share = who.hp / who.hpMax;
  if ( (share > 0.75) && (missing < amount) ) return 0;
  const urgency = share <= 0.25 ? 2 : (share <= 0.5 ? 1.5 : 1);
  return Math.min(amount, missing) * urgency;
}

/**
 * The best creature to heal with `heal` from this space (within its range: touch is the next square), scored like an
 * attack: what the healing is worth, less what it spends, plus where it ends up.
 * @returns {object|null}  A candidate {here, heal, who, worth, score, disengage}, or null.
 */
function bestHealAt(snap, ctx, here, heal) {
  let best = null;
  for ( const who of healTargets(snap, ctx, heal) ) {
    if ( !who.self && (distanceBetween(snap, here.point, who) > heal.range) ) continue;
    const worth = healWorth(who, heal.avgHeal);
    if ( worth <= 0 ) continue;
    const position = positionTerms(ctx, here);
    const score = worth - heal.cost + position.delta;
    if ( !best || (score > best.score) ) best = { here, heal, who, worth: Math.round(worth * 10) / 10, score,
      disengage: position.disengage };
  }
  return best;
}

/** The "why" for healing someone. */
function healWhy(who) {
  if ( who.self ) return { key: "NPCAUTOPILOT.Why.HealSelf", data: { hp: who.hp, max: who.hpMax } };
  if ( who.downed ) return { key: "NPCAUTOPILOT.Why.HealDowned", data: { target: who.name } };
  return { key: "NPCAUTOPILOT.Why.HealAlly", data: { target: who.name, hp: who.hp, max: who.hpMax } };
}

/** The plan for healing as its action. */
function healPlan(pick) {
  const { here, heal, who, disengage } = pick;
  const why = [healWhy(who)];
  if ( disengage ) why.push({ key: "NPCAUTOPILOT.Why.Disengage", data: { feature: disengage.name } });
  else if ( here.provokers.length ) {
    why.push({ key: "NPCAUTOPILOT.Why.Provokes", data: { names: here.provokers.map(e => e.name).join(", ") } });
  }
  return { kind: "heal", space: here.space, heal, who, why, disengage };
}

/**
 * A bonus action that heals (Healing Word, Second Wind, a 2024 potion), added to a finished plan when it's worth it:
 * someone it can reach from where it ends up is at half HP or below (or an ally is at 0 HP). Not when its bonus
 * action is already spent (a bonus-action Disengage), and not a spell with a slot if its action already casts one
 * (2014: a bonus-action spell leaves only a cantrip for the action; 2024: one spell slot a turn).
 * @returns {object} The plan, with `bonusHeal` set (or null).
 */
function addBonusHeal(plan, snap, ctx, heals) {
  plan.bonusHeal = null;
  if ( !plan || !["attack", "area", "move", "flee", "heal"].includes(plan.kind) ) return plan;
  if ( plan.disengage || (plan.fleeAction === "bonus") ) return plan;
  const mainSpell = [...(plan.attacks ?? []).map(a => a.spell), plan.area?.spell, plan.heal?.spell]
    .some(sp => sp && (sp.level > 0));
  const end = plan.end ?? plan.waypoints?.at(-1) ?? { x: snap.self.tokenDoc.x, y: snap.self.tokenDoc.y };
  let best = null;
  for ( const h of heals ) {
    if ( h.activation !== "bonus" ) continue;
    if ( h.spell && mainSpell ) continue;
    for ( const who of healTargets(snap, ctx, h) ) {
      if ( !who.self && (distanceBetween(snap, end, who) > h.range) ) continue;
      // The action already heals this creature: count that first.
      const hp = who.hp + ((plan.kind === "heal") && (plan.targetId === who.id) ? plan.expectedHeal : 0);
      const after = { ...who, hp, downed: who.downed && (hp <= 0) };
      if ( !after.downed && (after.hp > after.hpMax / 2) ) continue;
      const value = healWorth(after, h.avgHeal) - h.cost;
      if ( (value > 1) && (!best || (value > best.value)) ) best = { h, who: after, value };
    }
  }
  if ( !best ) return plan;
  const { h, who } = best;
  plan.bonusHeal = { itemId: h.itemId, activityId: h.activityId, name: h.name, spell: h.spell, range: h.range,
    avgHeal: Math.round(h.avgHeal * 10) / 10, targetId: who.id, targetName: who.name, self: !!who.self };
  plan.why = [...(plan.why ?? []), healWhy(who)];
  return plan;
}

/* -------------------------------------------- */
/*  Fleeing                                      */
/* -------------------------------------------- */

/**
 * Should it pull back this turn, and why? Only while an enemy could reach it next turn. Never for mindless creatures
 * or a token set to "Fights to the death".
 *  - Badly hurt: HP at or below its tactics profile's threshold (Brute 15%, Archer 25%, Coward 50%; Guardian never).
 *  - Group morale (NPCs only): half or more of its side in this fight is down or has surrendered, there were at least
 *    three of them, and it's at half HP or below.
 *  - Flee count (the GM's "Runs when this many of its side are down" in the robot dialog): at least that many of its
 *    side are down or have surrendered. This one ignores its HP and doesn't wait for an enemy to be in reach: the
 *    group is routed, so it leaves the fight.
 * @returns {{key: string, data: object}|null}  The reason, for the card; null to stand and fight.
 */
function fleeReason(snap, ctx) {
  const { self, side } = snap;
  if ( self.mindless || self.fearless || !self.hpMax ) return null;
  if ( self.fleeAfter && (side.down >= self.fleeAfter) ) {
    return { key: "NPCAUTOPILOT.Why.FleeCount", data: { down: side.down, total: side.total } };
  }
  const here = { x: self.tokenDoc.x, y: self.tokenDoc.y };
  if ( !snap.enemies.some(e => e.able && (distanceBetween(snap, here, e) <= e.speed + e.reach)) ) return null;
  const share = self.hp / self.hpMax;
  if ( ctx.profile.flee && (share <= ctx.profile.flee) ) {
    return { key: "NPCAUTOPILOT.Why.Flee", data: { hp: self.hp, max: self.hpMax } };
  }
  if ( self.npc && (side.total >= 3) && (side.down * 2 >= side.total) && (share <= 0.5) ) {
    return { key: "NPCAUTOPILOT.Why.FleeMorale", data: { down: side.down, total: side.total, hp: self.hp, max: self.hpMax } };
  }
  return null;
}

/**
 * Move as far from the enemies as it can. If an enemy is next to it, it Disengages first (bonus action if it has
 * one, else its action); otherwise it Dashes (double move).
 * Cornered (nowhere it can reach is out of every enemy's reach next turn): an NPC with Int 6+ surrenders instead, if
 * the world setting "Surrender when cornered" is on. Otherwise it still gets as far away as it can.
 * @param {object} why   The reason from fleeReason.
 * @returns {object|null}  A "flee" or "surrender" choice, or null if it can't move at all (it fights on).
 */
function planFlee(snap, ctx, why) {
  const { self } = snap;
  const here = { x: self.tokenDoc.x, y: self.tokenDoc.y };
  const threatened = snap.enemies.some(e => e.able && (distanceBetween(snap, here, e) <= e.reach));
  const action = threatened ? (ctx.disengage ? "bonus" : "disengage") : "dash";
  const spaces = reachableSpaces(snap, action === "dash" ? self.speed * 2 : self.speed);
  let best = null;
  for ( const space of spaces ) {
    const nearest = Math.min(...snap.enemies.filter(e => !e.downed).map(e => distanceBetween(snap, space.point, e) - e.speed - e.reach));
    if ( !best || (nearest > best.nearest) ) best = { space, nearest };
  }
  // `nearest` > 0: no enemy can reach that spot next turn (its speed plus its reach).
  const escapes = !!best && (best.space.cost > 0) && (best.nearest > 0);
  if ( !escapes && self.npc && (ctx.band !== "low") && game.settings.get(MODULE_ID, "surrender") ) {
    return { kind: "surrender", why: [why, { key: "NPCAUTOPILOT.Why.Cornered", data: {} }] };
  }
  if ( !best || (best.space.cost === 0) ) return null;
  return { kind: "flee", space: best.space, action, disengage: action === "bonus" ? ctx.disengage : null, why: [why] };
}

/* -------------------------------------------- */
/*  Turning a choice into a plan                 */
/* -------------------------------------------- */

function attackPlan(snap, ctx, pick, { gmChoice }) {
  const { here, enemy, best, why, disengage } = pick;
  const reasons = [...why];
  if ( gmChoice ) reasons.unshift({ key: "NPCAUTOPILOT.Why.GMChoice", data: {} });
  else if ( ctx.band === "low" ) reasons.unshift({ key: "NPCAUTOPILOT.Why.Nearest", data: { target: enemy.name } });
  else if ( !reasons.length ) reasons.unshift({ key: "NPCAUTOPILOT.Why.BestDamage", data: { target: enemy.name } });
  if ( best.chosen.some(c => c.mode.mode !== "melee") && here.space.cost && !here.threatenedBy ) {
    reasons.push({ key: "NPCAUTOPILOT.Why.KeepRange", data: {} });
  }
  if ( disengage ) reasons.push({ key: "NPCAUTOPILOT.Why.Disengage", data: { feature: disengage.name } });
  else if ( here.provokers.length ) {
    reasons.push({ key: "NPCAUTOPILOT.Why.Provokes", data: { names: here.provokers.map(e => e.name).join(", ") } });
  }
  return { kind: "attack", space: here.space, enemy, best, why: reasons, disengage };
}

function movePlan(snap, ctx, approaches, targetId, gmChoice, canDash=true) {
  // Head for the GM's target, or the nearest enemy. A creature that can only shoot heads for the nearest point
  // in range instead of walking up to it.
  let enemy = snap.enemies.find(e => e.id === (targetId ?? null)) ?? null;
  let approach = enemy ? approaches.get(enemy.id) : null;
  if ( !enemy ) {
    const standing = snap.enemies.filter(e => !e.downed);
    for ( const e of (standing.length ? standing : snap.enemies) ) {
      const a = approaches.get(e.id);
      if ( a && (!approach || (a.totalCost < approach.totalCost)) ) { enemy = e; approach = a; }
    }
  }
  // How close it means to get: into range for a creature that fights from a distance (only ranged attacks, or tactics
  // that keep away: caster, archer, skirmisher, coward), else into melee reach. It stops at normal range, where its
  // attacks have no disadvantage.
  const shooter = ctx.canShoot && (!ctx.attacks.some(a => a.type === "melee") || (ctx.profile.keepAway > 0));
  const reach = shooter ? ctx.longestRange : ctx.closeReach;
  if ( enemy && shooter ) approach = findApproaches(snap, reach).get(enemy.id) ?? approach;
  if ( !enemy || !approach ) return { kind: "none", reason: "NPCAUTOPILOT.Reason.NoRoute" };
  // Nobody to attack this turn, even after a normal move and even at long range (with disadvantage): those plans are
  // made before this point and win. So its action is free: Dash (move its speed again) to get there sooner. Not when
  // a normal move already gets it into range, and not if Dashing gets it no further (walls, a crowd in the way).
  let dash = false;
  if ( canDash && snap.self.dashExtra && !approach.arrives ) {
    const far = findApproaches(snap, reach, snap.self.speed + snap.self.dashExtra).get(enemy.id);
    if ( far && (far.moveCost > approach.moveCost) ) { approach = far; dash = true; }
  }
  // Frightened: no walking up to anyone if it would end closer to the source of its fear.
  const fear = snap.self.conditions.frightenedBy;
  if ( fear?.length ) {
    const start = { x: snap.self.tokenDoc.x, y: snap.self.tokenDoc.y };
    const closer = fear.some(src => distanceBetween(snap, approach.end, { tokenDoc: src })
      < distanceBetween(snap, start, { tokenDoc: src }));
    if ( closer ) { approach = { ...approach, waypoints: [], moveCost: 0, end: start }; dash = false; }
  }
  return {
    kind: approach.waypoints.length ? "move" : "none", enemy, approach, dash,
    reason: (gmChoice && targetId) ? "NPCAUTOPILOT.Reason.GMChoiceOutOfReach" : "NPCAUTOPILOT.Reason.OutOfReach"
  };
}

/**
 * Fill in the plan object from a choice. Only here do we ask Foundry for the actual route.
 */
function finish(plan, choice, snap, ctx) {
  const units = snap.grid.units || "ft";
  if ( choice.kind === "none" && !choice.enemy ) return { ...plan, reason: choice.reason };
  // Giving up: no move, no attack. The executor marks the token and says so in chat.
  if ( choice.kind === "surrender" ) {
    return Object.assign(plan, { kind: "surrender", why: choice.why, waypoints: [], moveCost: 0, reasonData: { units } });
  }

  if ( choice.kind === "move" || (choice.kind === "none") ) {
    const { enemy, approach } = choice;
    return Object.assign(plan, {
      standUp: !!snap.self.conditions.standing,
      kind: choice.kind, targetId: enemy.id, targetName: enemy.name, targetAC: enemy.ac,
      waypoints: approach.waypoints, moveCost: Math.round(approach.moveCost), totalCost: Math.round(approach.totalCost),
      fleeAction: choice.dash ? "dash" : null, // Dashing towards it: the executor announces the Dash and spends the action.
      gmChoice: choice.reason === "NPCAUTOPILOT.Reason.GMChoiceOutOfReach",
      reason: choice.reason, reasonData: { target: enemy.name, distance: Math.round(approach.totalCost), units }
    });
  }

  const route = choice.space.route();
  plan.standUp = !!snap.self.conditions.standing; // Prone: stand up before moving (half its speed).
  Object.assign(plan, {
    kind: choice.kind,
    waypoints: route.waypoints,
    moveCost: Math.round(route.moveCost),
    why: choice.why,
    disengage: choice.disengage ?? null,   // {itemId, activityId, name}: a bonus action used before moving.
    reasonData: { units }
  });
  // Foundry may stop the route short (difficult terrain, a creature in the way). The executor re-checks from
  // wherever it actually ends up, so the plan stays honest.
  plan.end = route.end;

  if ( choice.kind === "flee" ) {
    plan.fleeAction = choice.action; // "bonus" (Disengage as a bonus action), "disengage" (its action) or "dash".
    return plan;
  }

  if ( choice.kind === "area" ) {
    const { area, placed } = choice;
    const o = area.option;
    const position = { x: route.end?.x ?? choice.space.point.x, y: route.end?.y ?? choice.space.point.y };
    Object.assign(plan, {
      targetId: placed.caught[0]?.id ?? null,
      targetName: placed.caught.map(e => e.name).join(", "),
      gmChoice: choice.why.some(w => w.key === "NPCAUTOPILOT.Why.GMChoice"),
      area: {
        itemId: o.itemId, activityId: o.activityId, name: o.name, key: o.key,
        spell: o.spell ?? null, recharge: !!o.recharge, save: o.save ?? null, autoHit: !!o.autoHit,
        lasting: !!o.lasting, // A concentration area: placed now, its damage rolled later (see executor playArea).
        shapeLabel: o.area.label, shape: o.area.shape,
        // Foundry 14 region shape data, exactly as it will be placed (see areas.js regionShapeData).
        region: regionShapeData(placed.shape, snap.self.tokenDoc, choice.space.point),
        standAt: position,
        avgDamage: Math.round(o.avgDamage * 10) / 10,
        caught: placed.caught.map(e => ({ id: e.id, name: e.name, fail: e.fail === undefined ? null : Math.round(e.fail * 100) }))
      },
      expected: Math.round(placed.expected * 10) / 10,
      totalCost: plan.moveCost
    });
    return plan;
  }

  if ( choice.kind === "heal" ) {
    const { heal, who } = choice;
    Object.assign(plan, {
      targetId: who.id, targetName: who.name, healSelf: !!who.self,
      heal: { itemId: heal.itemId, activityId: heal.activityId, name: heal.name, spell: heal.spell, range: heal.range,
        avgHeal: Math.round(heal.avgHeal * 10) / 10 },
      // What it should really restore: no more than the hit points missing.
      expectedHeal: Math.round(Math.min(heal.avgHeal, who.downed ? who.hpMax : who.hpMax - who.hp) * 10) / 10,
      totalCost: plan.moveCost
    });
    return plan;
  }

  const { enemy, best } = choice;
  Object.assign(plan, {
    targetId: enemy.id, targetName: enemy.name, targetAC: enemy.ac,
    gmChoice: choice.why.some(w => w.key === "NPCAUTOPILOT.Why.GMChoice"),
    multiattack: best.way.multiattack,   // {itemId, activityId, name} or null for a single attack.
    extraAttack: best.way.extraAttack ?? null, // Extra Attack: how many attacks the Attack action gives.
    attacks: best.chosen.map(c => ({
      itemId: c.attack.itemId, activityId: c.attack.activityId, name: c.attack.name,
      mode: c.mode.mode,
      // Only what dnd5e won't add itself goes into the roll (conditions.js); `edge` is the net result shown.
      advantage: c.edge.ours.advantage, disadvantage: c.edge.ours.disadvantage, edge: c.edge.edge,
      toHit: c.attack.toHit, chance: Math.round(c.chance * 100), avgDamage: Math.round(c.attack.avgDamage * 10) / 10,
      autoHit: !!c.attack.autoHit, darts: c.attack.darts ?? 1, spell: c.attack.spell ?? null,
      save: c.attack.save ?? null, failChance: c.failChance === null ? null : Math.round(c.failChance * 100),
      // Save features (listSaveFeatures): what a failure does, and no damage roll for one that deals none.
      onFail: c.attack.onFail ?? null, noDamage: !!c.attack.noDamage
    })),
    expected: Math.round(best.expected * 10) / 10,
    totalCost: plan.moveCost
  });
  return plan;
}

/* -------------------------------------------- */
/*  Distances                                    */
/* -------------------------------------------- */

/**
 * Distance for reach and range between the NPC (with its top-left corner at `position`) and another creature.
 * Square grids: count grid spaces, diagonals included, between the nearest spaces each covers (the 5e way).
 * Other grids: Foundry's measured distance between centres, less the tokens' sizes.
 * @param {object} snap
 * @param {{x:number, y:number}} position
 * @param {{tokenDoc: TokenDocument, token?: Token}} other
 */
export function distanceBetween(snap, position, other) {
  const { grid, self } = snap;
  if ( grid.isSquare ) {
    const mine = self.tokenDoc.getOccupiedGridSpaceOffsets({ x: position.x, y: position.y });
    const theirs = other.tokenDoc.getOccupiedGridSpaceOffsets();
    let min = Infinity;
    for ( const a of mine ) for ( const b of theirs ) {
      min = Math.min(min, Math.max(Math.abs(a.i - b.i), Math.abs(a.j - b.j)) * grid.distance);
    }
    return min;
  }
  const from = self.tokenDoc.getCenterPoint({ x: position.x, y: position.y });
  const to = other.tokenDoc.getCenterPoint();
  const centres = grid.measurePath([from, to]).distance;
  const size = d => (Math.max(d.width, d.height) - 1) * grid.distance / 2;
  return Math.max(0, centres - size(self.tokenDoc) - size(other.tokenDoc));
}

/** As the crow flies, for enemies there's no walking route to (a ranged attacker may still shoot them). */
function straightDistance(snap, doc, enemy) {
  return distanceBetween(snap, { x: doc.x, y: doc.y }, enemy);
}

