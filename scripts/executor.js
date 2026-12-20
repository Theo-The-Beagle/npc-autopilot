/**
 * The executor: carries out a plan with normal Foundry movement and normal dnd5e chat cards.
 *
 * The flow for one attack is the same as a GM clicking through the item card by hand, minus the dialogs:
 *   1. TokenDocument#move(waypoints)                      walk the route (ruler shown, walls respected)
 *   2. activity.use({subsequentActions: false}, {configure: false})    post the item's usage card
 *   3. activity.rollAttack({}, {configure: false}, ...)   roll to hit against the targeted token's AC
 *   4. activity.rollDamage({isCritical}, {configure: false}, ...)      only on a hit
 *   5. actor.applyDamage(...)                             the same maths as dnd5e's own "Apply damage" button
 * Save spells skip 3: damage is rolled, then the autopilot waits for the target's saving throw (waitForSave) and
 * applies full, half or no damage. No Midi QOL, and a player's save is never rolled here: it's always theirs to
 * roll (from the spell's chat card, their sheet, or a roll request). Only creatures no player owns can have their
 * save rolled by the autopilot, and only with the "Roll saves for the GM's creatures" setting on.
 *
 * It also keeps track of the turn in progress (TurnState) so the GM can stop it at any moment:
 * the toggle/hotkey, moving the token by hand, or using one of its actions all stop the autopilot for that turn.
 */
import { MODULE_ID, FLAGS, t, wait, isRunnerGM } from "./constants.js";
import { resistanceCandidate, decideResistance } from "./resistance.js";
import { buildPlan, distanceBetween } from "./planner.js";
import { isDowned } from "./snapshot.js";
import { trackingOn, combatantForActor, spend } from "./economy.js";
import { pauseForReactions } from "./reactions.js";

/* -------------------------------------------- */
/*  The turn in progress                         */
/* -------------------------------------------- */

/** The one turn the autopilot is looking after right now (only ever one: it runs on the active GM's client). */
export const runner = { state: null };

export class TurnState {
  /**
   * @param {Combat} combat
   * @param {Combatant} combatant
   */
  constructor(combat, combatant) {
    this.combatId = combat.id;
    this.combatantId = combatant.id;
    this.round = combat.round;
    this.turn = combat.turn;
    this.tokenDoc = combatant.token;
    this.actor = combatant.actor;
    this.stopped = false;   // Set once anything stops this turn.
    this.stopReason = null; // "toggle", "moved", "used", "turn", "handback", "skip"
    this.moving = false;    // True while our own TokenDocument#move is running.
    this.ourMoves = new Set(); // Foundry movement ids of our own moves, so the GM's moves can be told apart.
    this.executing = false; // True while we're using the NPC's own activities (so we don't mistake them for the GM's).
    this.cardId = null;     // The approval/log card for this turn.
    this.pausedMove = false; // Set when pausing the game stopped our move part-way (see onPauseGame).
    this.using = false;     // While useQuietly is using an activity (see onPreRollDamage).
    this.saveWaits = new Map(); // While waiting for saving throws: token id -> what we're waiting for (waitForSaves).
    this.templates = [];    // Instantaneous templates placed this turn, removed when the turn ends (clearTemplates).
    this.onWaiting = null;  // Set by turns.js: called to show "waiting for the save" on the card.
    this.digitalSave = null; // Actor uuid whose save the autopilot is rolling itself (a GM-owned target).
  }

  /** The Combat document, looked up fresh each time. */
  get combat() {
    return game.combats.get(this.combatId) ?? null;
  }

  /** Is this still the NPC's turn, and has nothing stopped it? */
  get live() {
    const combat = this.combat;
    return !this.stopped && !!combat && (combat.combatant?.id === this.combatantId)
      && (combat.round === this.round) && (combat.turn === this.turn);
  }

  /**
   * Stop the autopilot for this turn. If the token is mid-move, it halts where it is.
   * @param {string} reason
   */
  stop(reason) {
    if ( this.stopped ) return;
    this.stopped = true;
    this.stopReason = reason;
    if ( this.moving ) this.tokenDoc.stopMovement(); // Only the user who started a move can stop it: that's us.
  }
}

/**
 * A legendary action, taken between other creatures' turns. `combatantId` is the legendary creature, and `round` and
 * `turn` are the turn that has just started (the moment it acts at). It stays live until the tracker moves on.
 * `resolve` (set by turns.js while a Confirm card waits) is called when the action is over or stopped.
 */
export class LegendaryState extends TurnState {
  constructor(combat, combatant) {
    super(combat, combatant);
    this.resolve = null;
  }

  get live() {
    const combat = this.combat;
    return !this.stopped && !!combat && (combat.round === this.round) && (combat.turn === this.turn);
  }

  stop(reason) {
    super.stop(reason);
    this.finish();
  }

  /** The legendary action is over (played, skipped or stopped): let the next turn start. */
  finish() {
    const resolve = this.resolve;
    this.resolve = null;
    resolve?.();
  }
}

/* -------------------------------------------- */
/*  Pausing                                      */
/* -------------------------------------------- */

/**
 * Wait while Foundry is paused (the GM's spacebar / pause button). Returns early if the turn is stopped meanwhile.
 * The autopilot calls this before every step, so pausing the game holds the NPC where it is and unpausing carries
 * on from the same step.
 * @param {TurnState} state
 */
export async function waitWhilePaused(state) {
  while ( game.paused && !state?.stopped ) await wait(250);
}

/**
 * The pause between steps (the "Step delay" setting), then wait out any game pause.
 * @param {TurnState} state
 * @param {number} [ms]
 */
export async function step(state, ms=game.settings.get(MODULE_ID, "stepDelay")) {
  await wait(ms);
  await waitWhilePaused(state);
}

/**
 * Hook: pauseGame(paused) (Foundry 14, client/game.mjs).
 * When the game pauses, Foundry itself stops every move the pausing client's user started
 * (Game#togglePause: `game.user.movingTokens.forEach(token => token.stopMovement())`), so our move ends at the
 * next square. We note that here, and executePlan walks the rest of the route once the game is unpaused.
 */
export function onPauseGame(paused) {
  const state = runner.state;
  if ( paused && state?.moving ) state.pausedMove = true;
}

/**
 * Split a route into one waypoint per grid square, so that when pausing the game stops the move (see onPauseGame)
 * the token stops on a square of its route rather than at the end of a long straight stretch. Square grids only (our routes
 * there are straight or diagonal steps); on hex and gridless scenes the route is left as it is.
 * @param {TokenDocument} tokenDoc
 * @param {object[]} waypoints   The planned waypoints (top-left x, y).
 * @returns {object[]}
 */
function everySquare(tokenDoc, waypoints) {
  const grid = tokenDoc.parent.grid;
  if ( grid.type !== CONST.GRID_TYPES.SQUARE ) return waypoints;
  const out = [];
  let from = { x: tokenDoc.x, y: tokenDoc.y };
  for ( const w of waypoints ) {
    const dx = w.x - from.x;
    const dy = w.y - from.y;
    const steps = Math.round(Math.max(Math.abs(dx), Math.abs(dy)) / grid.size);
    const straight = (dx === 0) || (dy === 0) || (Math.abs(dx) === Math.abs(dy));
    if ( (steps > 1) && straight ) {
      for ( let i = 1; i < steps; i++ ) {
        out.push({ ...w, x: Math.round(from.x + (dx * i / steps)), y: Math.round(from.y + (dy * i / steps)) });
      }
    }
    out.push(w);
    from = w;
  }
  return out;
}

/* -------------------------------------------- */
/*  Carrying out a plan                          */
/* -------------------------------------------- */

/**
 * Carry out a plan. Returns a short record of what happened, for the log card.
 *
 * Order of play:
 *   0. Disengage first if the plan says so (a bonus action such as Nimble Escape, or its action when fleeing),
 *      or announce a Dash.
 *   1. Move.
 *   2. Re-check from where it actually ended up (only from that spot: no second move).
 *   3. Use Multiattack (posts its card, so the table sees it), then each attack in turn. If the target drops
 *      part-way, the remaining attacks go to the best other enemy it can hit from where it stands.
 * @param {TurnState} state
 * @param {object} plan     From buildPlan().
 * @returns {Promise<object>}
 */
export async function executePlan(state, plan) {
  const result = await executeMain(state, plan);
  // ---- Last: a bonus action that heals (Healing Word, Second Wind), if the plan has one -----------------------------
  if ( plan.bonusHeal && state.live && !result.stopped ) {
    await step(state);
    if ( state.live ) {
      const targetDoc = state.tokenDoc.parent.tokens.get(plan.bonusHeal.targetId);
      const entry = await useHeal(state, plan.bonusHeal, targetDoc);
      result.heals = [...(result.heals ?? []), { ...entry, bonus: true }];
      if ( entry.stopped ) result.stopped = entry.stopped;
    }
  }
  return result;
}

/**
 * The plan's movement and its action (executePlan adds the bonus action afterwards).
 */
async function executeMain(state, plan) {
  const result = { moved: 0, attacks: [], heals: [], stoodUp: false, disengaged: null, fleeAction: null, stopped: null,
    note: null };
  const delay = game.settings.get(MODULE_ID, "stepDelay");
  const tokenDoc = state.tokenDoc;
  const combat = state.combat;
  const stopped = () => ({ ...result, stopped: state.stopReason ?? "turn" });

  await waitWhilePaused(state);
  if ( !state.live ) return stopped();

  // ---- It gives up (morale, cornered) ------------------------------------------------------------------------------
  // A chat line for the table, and a token flag: from now on it takes no turns and nobody's autopilot attacks it,
  // until the GM clears "Surrendered" in its robot dialog.
  if ( plan.kind === "surrender" ) {
    await tokenDoc.setFlag(MODULE_ID, FLAGS.SURRENDERED, true);
    await announce(tokenDoc, "NPCAUTOPILOT.Chat.Surrenders");
    result.surrendered = true;
    return result;
  }

  // ---- A legendary action that makes another attack (Tail Attack, Pounce): use the feature first --------------------
  // That posts its card and spends the legendary actions (dnd5e does it from the activation); then the attack itself
  // is rolled below like any other. (Attacks, spells and areas that are themselves the legendary action spend them
  // when they're used.)
  if ( plan.legendary?.linked ) {
    const activity = tokenDoc.actor.items.get(plan.legendary.itemId)?.system.activities?.get(plan.legendary.activityId);
    state.executing = true;
    try {
      if ( !activity || !(await activity.use({ subsequentActions: false }, { configure: false }, {})) ) {
        return { ...result, note: "NPCAUTOPILOT.Log.UseFailed" };
      }
    } finally {
      state.executing = false;
    }
    if ( !state.live ) return stopped();
    await step(state, delay);
  }

  // ---- 0. Stand up, Disengage / Dash ---------------------------------------------------------------------------
  // Prone: standing up costs half its speed (the planner already took that off) and ends the condition. Not as a
  // legendary action: it can only stand up on its own turn.
  if ( plan.standUp && !plan.legendary && tokenDoc.actor.statuses.has("prone") ) {
    await tokenDoc.actor.toggleStatusEffect("prone", { active: false });
    result.stoodUp = true;
    if ( !state.live ) return stopped();
    await step(state, delay);
  }
  if ( plan.disengage ) {
    // A bonus action that includes Disengage (Goblin's Nimble Escape, Cunning Action): use the real feature.
    const activity = tokenDoc.actor.items.get(plan.disengage.itemId)?.system.activities?.get(plan.disengage.activityId);
    state.executing = true;
    try {
      if ( activity && await activity.use({ subsequentActions: false }, { configure: false }, {}) ) {
        result.disengaged = plan.disengage.name;
      }
    } finally {
      state.executing = false;
    }
    if ( !state.live ) return stopped();
    await step(state, delay);
  }
  if ( ((plan.kind === "flee") && (plan.fleeAction !== "bonus")) || ((plan.kind === "move") && (plan.fleeAction === "dash")) ) {
    // Disengage and Dash are actions every creature has, with no item on the sheet: a short chat line says so.
    await announce(tokenDoc, plan.fleeAction === "dash" ? "NPCAUTOPILOT.Chat.Dash" : "NPCAUTOPILOT.Chat.Disengage");
    result.fleeAction = plan.fleeAction;
    // No item was used, so nothing else counts the action it took (economy.js).
    const combatant = trackingOn() && combatantForActor(tokenDoc.actor);
    if ( combatant ) await spend(combatant, "action");
    if ( !state.live ) return stopped();
    await step(state, delay);
  }

  // ---- 1. Move -------------------------------------------------------------------------------------------
  if ( plan.waypoints?.length ) {
    state.moving = true;
    try {
      // The extra option [MODULE_ID]: true travels with the update, so our moveToken hook can tell this move
      // apart from the GM dragging the token (see main.js). Every waypoint is a checkpoint, so pausing the game
      // stops the token at the next one (see onPauseGame) instead of letting it walk the whole route.
      let waypoints = everySquare(tokenDoc, plan.waypoints).map(w => ({ ...w, checkpoint: true }));
      while ( waypoints.length ) {
        state.pausedMove = false;
        await tokenDoc.move(waypoints, { [MODULE_ID]: true, showRuler: true });
        await tokenDoc.object?.movementAnimationPromise; // Let the animation finish before attacking.
        if ( !state.pausedMove ) break;
        // Pausing the game stopped it part-way. Wait for the unpause, then walk the rest of the route from the
        // square it stopped on.
        await waitWhilePaused(state);
        if ( !state.live ) break;
        const at = waypoints.findIndex(w => (w.x === tokenDoc.x) && (w.y === tokenDoc.y));
        waypoints = (at >= 0) ? waypoints.slice(at + 1) : waypoints;
      }
    } finally {
      state.moving = false;
    }
    result.moved = plan.moveCost;
    if ( !state.live ) return stopped();
    await step(state, delay);
  }
  if ( plan.kind === "area" ) return playArea(state, plan, result, delay);
  if ( plan.kind === "heal" ) {
    const targetDoc = tokenDoc.parent.tokens.get(plan.targetId);
    const entry = await useHeal(state, plan.heal, targetDoc);
    result.heals.push(entry);
    if ( entry.stopped ) result.stopped = entry.stopped;
    return result;
  }
  if ( plan.kind !== "attack" ) return result;

  // ---- 2. Re-check from where it actually ended up ----------------------------------------------------------
  // Terrain or a blocking creature may have stopped it short. Plan again against the same target, attacking only
  // from this spot, to see whether it can still attack and with what.
  // The same choice the card showed (Next option may have picked one that isn't the planner's first), and only
  // single-target attacks: an area spell can't take over half-way through.
  // Re-plans stay legendary for a legendary action (a linked one has already spent its actions: `replan`).
  const legendary = plan.legendary ? { replan: true } : null;
  let now = buildPlan(tokenDoc, combat, { targetId: plan.targetId, stayPut: true, choice: plan.choice, attacksOnly: true,
    legendary });
  if ( now.kind !== "attack" ) return { ...result, note: "NPCAUTOPILOT.Log.FellShort" };
  // The planned attack isn't possible from here (it was stopped short), so the re-check picked the best one that is:
  // say so on the log, rather than rolling a different weapon without a word.
  if ( now.choice !== plan.choice ) {
    result.switched = { planned: plan.attacks.map(a => a.name).join(", "), used: now.attacks.map(a => a.name).join(", "),
      target: now.targetName };
  }

  const previousTargets = Array.from(game.user.targets).map(t => t.id);
  state.executing = true;
  try {
    // ---- 3. Multiattack's own card, then each attack ----------------------------------------------------------
    if ( now.multiattack?.activityId ) {
      const ma = tokenDoc.actor.items.get(now.multiattack.itemId)?.system.activities?.get(now.multiattack.activityId);
      if ( ma ) await ma.use({ subsequentActions: false }, { configure: false }, {});
      if ( !state.live ) return stopped();
      await step(state, delay);
    }

    let targetId = now.targetId;
    for ( let n = 0; n < now.attacks.length; n++ ) {
      let attack = now.attacks[n];
      let targetDoc = tokenDoc.parent.tokens.get(targetId);

      // Target down (or gone)? Find the best enemy it can still hit from here, keeping the same weapon if it can.
      if ( !targetDoc?.actor || (Number(targetDoc.actor.system.attributes?.hp?.value) <= 0) ) {
        const next = buildPlan(tokenDoc, combat, { stayPut: true, attacksOnly: true, legendary });
        if ( next.kind !== "attack" ) break;
        targetId = next.targetId;
        targetDoc = tokenDoc.parent.tokens.get(targetId);
        attack = next.attacks.find(a => a.itemId === attack.itemId) ?? next.attacks[0];
      }
      if ( !targetDoc?.object ) { result.note = "NPCAUTOPILOT.Log.Missing"; break; }

      const entry = await makeAttack(state, attack, targetDoc, delay);
      result.attacks.push(entry);
      if ( entry.stopped || !state.live ) return stopped();
      if ( entry.note ) break;
      if ( n < now.attacks.length - 1 ) await step(state, delay);
    }
    return result;
  } finally {
    state.executing = false;
    canvas.tokens.setTargets(previousTargets, { mode: "replace" });
  }
}

/**
 * One attack, the way a GM would click through it: use the activity (item card), roll to hit, roll damage on a
 * hit, apply it.
 * @param {TurnState} state
 * @param {object} attack     From plan.attacks: {itemId, activityId, name, mode, disadvantage}.
 * @param {TokenDocument} targetDoc
 * @param {number} delay
 * @returns {Promise<object>} {name, targetName, total, ac, hit, critical, damage, applied, disadvantage, note}
 */
async function makeAttack(state, attack, targetDoc, delay) {
  const tokenDoc = state.tokenDoc;
  const entry = { name: attack.name, targetName: targetDoc.name, mode: attack.mode, disadvantage: !!attack.disadvantage,
    attacked: false, hit: false, critical: false, damage: 0, applied: false, note: null, stopped: null };
  const item = tokenDoc.actor.items.get(attack.itemId);
  const activity = item?.system.activities?.get(attack.activityId);
  if ( !activity ) return { ...entry, note: "NPCAUTOPILOT.Log.Missing" };

  // dnd5e reads the attacker's targets from game.user.targets (here: the GM's), and uses the target's AC as the
  // roll's target number when exactly one token is targeted. executePlan puts the GM's own targets back afterwards.
  targetDoc.object.setTarget(true, { releaseOthers: true });

  // ---- Use the activity: posts the normal item card, spends any uses ----------------------------------------
  // dnd5e 6.1.1: Activity#use(usage, dialog, message). subsequentActions: false stops it opening the attack roll on
  // its own, so we can roll without a dialog next. For a spell (listSpells):
  //  - spell.slot: the slot to spend ("spell3" casts it at 3rd level; dnd5e works out the upcast from that);
  //  - create.measuredTemplate: false: never ask anyone to place a template by hand;
  //  - 2024 stat blocks cast through their "Spellcasting" cast activity, which spends its uses per day and then
  //    uses dnd5e's cached copy of the spell (CastActivity#use), so that's the activity we use.
  const spell = attack.spell ?? null;
  const usageConfig = { subsequentActions: false };
  let useActivity = activity;
  if ( spell ) {
    usageConfig.create = { measuredTemplate: false };
    if ( spell.slot ) usageConfig.spell = { slot: spell.slot };
    if ( spell.castActivityId ) {
      useActivity = tokenDoc.actor.items.get(spell.castItemId)?.system.activities?.get(spell.castActivityId);
      if ( !useActivity ) return { ...entry, note: "NPCAUTOPILOT.Log.Missing" };
    }
  }
  // Reaction pause (reactions.js): a chance to Counterspell before the slot is spent.
  if ( spell ) {
    const choice = await pauseForReactions(state, { kind: "spell", name: attack.name, level: spellLevel(spell, item) });
    if ( choice === "gone" ) return { ...entry, stopped: state.stopReason ?? "turn" };
    if ( choice === "blocked" ) return { ...entry, countered: true };
  }
  const usage = await useQuietly(state, useActivity, usageConfig);
  if ( !usage ) return { ...entry, note: "NPCAUTOPILOT.Log.UseFailed" };
  if ( !state.live ) return { ...entry, stopped: state.stopReason ?? "turn" };
  await step(state, delay);

  // The rolls link back to the item card through system.origin, exactly as dnd5e does it itself. An upcast spell's
  // damage needs its scaling (levels above its own) passed again: dnd5e reads `scaling` from the roll config.
  const linked = { data: { system: { origin: usage.message?.id } } };
  const scaling = spell?.scaling || undefined;

  const ac = Number(targetDoc.actor?.system.attributes?.ac?.value) || 10;
  // A hit on a paralyzed or unconscious creature from within 5 ft is a critical hit (both rule sets). A character
  // at 0 HP is unconscious even if dnd5e shows no status.
  const downed = isDowned(targetDoc.combatant ?? { actor: targetDoc.actor });
  const helpless = downed || ["paralyzed", "unconscious"].some(st => targetDoc.actor?.statuses.has(st));
  const close = helpless && (distanceBetween({ grid: tokenDoc.parent.grid, self: { tokenDoc } },
    { x: tokenDoc.x, y: tokenDoc.y }, { tokenDoc: targetDoc }) <= 5);
  entry.ac = ac;

  // ---- Roll to hit ----------------------------------------------------------------------------------------------
  // Spells that just deal damage (Magic Missile) skip this: they always hit, and never crit. Save spells skip it
  // too: the target's saving throw decides instead (after the damage roll, below).
  let attackMode;
  if ( attack.autoHit ) {
    entry.attacked = true;
    entry.hit = true;
    entry.autoHit = true;
  } else if ( attack.save ) {
    entry.attacked = true;
    entry.hit = true; // Until the save says otherwise.
    entry.save = { ability: attack.save.ability, dc: attack.save.dc, onSave: attack.save.onSave };
  } else {
    // AttackActivity#rollAttack(config, dialog, message) -> D20Roll[]; configure: false skips the dialog.
    // attackMode: dnd5e remembers the last mode used per weapon, so we always say which: "thrown" for a thrown
    // javelin, otherwise the weapon's first non-thrown mode (so a javelin used in melee isn't thrown by mistake).
    // Disadvantage (long range, or an enemy next to the archer) goes in as a roll option: dnd5e doesn't work
    // these out itself.
    const modes = (item.system.attackModes ?? []).map(m => m.value).filter(Boolean);
    // A "melee or ranged" attack (2024 Arcane Burst) used at range takes dnd5e's "ranged" mode.
    attackMode = attack.mode === "thrown" ? "thrown"
      : ((attack.mode === "ranged") && modes.includes("ranged")) ? "ranged"
        : modes.find(m => !m.startsWith("thrown") && (m !== "ranged")) ?? modes.find(m => !m.startsWith("thrown"));
    const config = {};
    if ( attackMode ) config.attackMode = attackMode;
    if ( scaling ) config.scaling = scaling;
    // Only `true` values: dnd5e merges these over its own (poisoned...), so a `false` would wipe them out. With
    // both true the d20 rolls straight, as the rules say.
    const options = {};
    if ( attack.advantage ) options.advantage = true;
    if ( attack.disadvantage ) options.disadvantage = true;
    if ( attack.advantage || attack.disadvantage ) config.rolls = [{ options }];
    const attackRolls = await activity.rollAttack(config, { configure: false }, foundry.utils.deepClone(linked));
    const roll = attackRolls?.[0];
    if ( !roll ) return { ...entry, note: "NPCAUTOPILOT.Log.RollFailed" };
    entry.attacked = true;
    entry.hit = !roll.isFumble && (roll.isCritical || (roll.total >= ac));
    entry.critical = !!roll.isCritical || (entry.hit && close);
    entry.total = roll.total;
  }
  if ( !entry.hit ) return entry;
  if ( !state.live ) return { ...entry, stopped: state.stopReason ?? "turn" };

  // ---- Reaction pause (reactions.js): the hit is known, the damage isn't rolled yet ----------------------------
  // Not for save spells: there the target's own save decides. "Blocked" turns the hit into a miss (Shield, a
  // parry); "Half damage" halves what lands (Uncanny Dodge).
  let reactionMultiplier = 1;
  if ( !attack.save ) {
    const choice = await pauseForReactions(state, { kind: "hit", name: attack.name, targetName: targetDoc.name,
      targetId: targetDoc.id,
      total: entry.total ?? null, ac, critical: entry.critical });
    if ( choice === "gone" ) return { ...entry, hit: false, stopped: state.stopReason ?? "turn" };
    if ( choice === "blocked" ) return { ...entry, hit: false, blocked: true };
    if ( choice === "half" ) {
      reactionMultiplier = 0.5;
      entry.halved = true;
    }
    // A reaction used meanwhile may have targeted something else (Sentinel targets the attacker): the damage roll
    // belongs to this target again.
    targetDoc.object?.setTarget(true, { releaseOthers: true });
  }
  await step(state, delay);

  // ---- Save features with no damage (Steal Body): just the save, then what a failure does ------------------------
  if ( attack.save && attack.noDamage ) {
    entry.noDamage = true;
    const outcomes = await waitForSaves(state, [targetDoc], { ...entry.save, origin: usage.message?.id ?? null,
      activity: useActivity, attackName: attack.name });
    const outcome = outcomes.get(targetDoc.id) ?? null;
    recordSave(entry, outcome);
    if ( !outcome ) return { ...entry, hit: false, note: "NPCAUTOPILOT.Log.SaveNoAnswer",
      ...(state.live ? {} : { stopped: state.stopReason ?? "turn" }) };
    entry.hit = outcome.result === "failed";
    if ( entry.hit ) await applyFailEffects(state, attack, item, targetDoc, entry);
    return entry;
  }

  // ---- Roll damage (once per dart for Magic Missile), then apply it ----------------------------------------------
  // Activity#rollDamage(config, dialog, message) -> DamageRoll[]. isCritical uses your world's dnd5e critical
  // settings (Combat Configuration -> Critical Damage). Magic Missile's darts strike at the same moment, so each dart
  // is rolled (and shown) on its own, but their damage lands as one hit: one death-save failure at most, and the
  // total counts for massive damage.
  const darts = Math.max(1, attack.darts ?? 1);
  const rolled = [];
  let damageMessage = null;
  for ( let d = 0; d < darts; d++ ) {
    if ( d > 0 ) {
      if ( !state.live ) return { ...entry, stopped: state.stopReason ?? "turn" };
      await step(state, Math.round(delay / 2));
    }
    const config = { isCritical: entry.critical };
    if ( attackMode ) config.attackMode = attackMode;
    if ( scaling ) config.scaling = scaling;
    const rolls = await activity.rollDamage(config, { configure: false }, foundry.utils.deepClone(linked));
    if ( !rolls?.length ) break;
    rolled.push(...rolls);
    damageMessage ??= rolls[0].parent ?? null; // dnd5e sets roll.parent to the chat message it posts.
  }
  if ( !rolled.length ) return { ...entry, note: "NPCAUTOPILOT.Log.RollFailed" };
  if ( darts > 1 ) entry.darts = darts;

  // ---- Save spells: wait for the target's saving throw ---------------------------------------------------------
  // Full damage on a failed save; half (or none) on a success, as the spell says. The GM can also settle it from
  // the card without waiting. If the turn ends or the GM steps in first, no damage is applied by the autopilot.
  let multiplier = 1;
  if ( attack.save ) {
    const outcomes = await waitForSaves(state, [targetDoc], { ...entry.save, origin: usage.message?.id ?? null,
      activity: useActivity, attackName: attack.name });
    const outcome = outcomes.get(targetDoc.id) ?? null;
    recordSave(entry, outcome);
    if ( !outcome ) return { ...entry, hit: false, note: "NPCAUTOPILOT.Log.SaveNoAnswer",
      ...(state.live ? {} : { stopped: state.stopReason ?? "turn" }) };
    multiplier = saveMultiplier(entry.save, outcome);
    if ( !multiplier ) {
      entry.hit = false;
      entry.damage = 0;
      return entry;
    }
  }

  await applyRolledDamage(state, targetDoc, rolled, damageMessage, multiplier * reactionMultiplier, entry, downed);
  // A save feature's condition on a failure (Devour Intellect: Stunned).
  if ( attack.onFail && (entry.save?.outcome === "failed") ) await applyFailEffects(state, attack, item, targetDoc, entry);

  // ---- Reaction pause after the damage (reactions.js): Hellish Rebuke and the like --------------------------------
  if ( entry.applied && (entry.damage > 0) && state.live ) {
    const choice = await pauseForReactions(state, { kind: "damaged", name: attack.name, damagedIds: [targetDoc.id],
      damagedNames: [targetDoc.name] });
    if ( choice === "gone" ) return { ...entry, stopped: state.stopReason ?? "turn" };
  }
  return entry;
}

/**
 * The level a spell is cast at, for the reaction pause ("about to cast Fireball (3rd level)"): the slot it spends
 * ("spell3" -> 3), else the spell's own level.
 */
function spellLevel(spell, item) {
  const fromSlot = Number(String(spell?.slot ?? "").match(/(\d+)$/)?.[1]);
  return fromSlot || Number(item?.system.level) || 0;
}

/* -------------------------------------------- */
/*  Healing                                      */
/* -------------------------------------------- */

/**
 * Heal one creature, the way a GM would click through it: use the activity (posts its card, spends the slot, the
 * potion or the use), roll the healing, apply it.
 *  - HealActivity#rollDamage(config, dialog, message) rolls healing (dnd5e marks the message as a healing roll);
 *  - the rolls' type is "healing" (or "temphp"); Actor5e#applyDamage takes them as positive amounts and heals
 *    instead of hurting, exactly as dnd5e's own "Apply healing" button does (ChatMessage5e#applyChatCardDamage).
 * If the creature is out of reach after all (the route stopped short), it doesn't use anything.
 * @param {TurnState} state
 * @param {object} heal         plan.heal or plan.bonusHeal: {itemId, activityId, name, spell, range}.
 * @param {TokenDocument} targetDoc
 * @returns {Promise<object>}   {name, targetName, healed, applied, used, note, stopped}
 */
async function useHeal(state, heal, targetDoc) {
  const tokenDoc = state.tokenDoc;
  const entry = { name: heal.name, targetName: targetDoc?.name ?? "", healed: 0, applied: false, used: false,
    note: null, stopped: null };
  const item = tokenDoc.actor.items.get(heal.itemId);
  const activity = item?.system.activities?.get(heal.activityId);
  if ( !activity || !targetDoc?.actor ) return { ...entry, note: "NPCAUTOPILOT.Log.Missing" };
  if ( (targetDoc !== tokenDoc) && heal.range ) {
    const distance = distanceBetween({ grid: tokenDoc.parent.grid, self: { tokenDoc } }, { x: tokenDoc.x, y: tokenDoc.y },
      { tokenDoc: targetDoc });
    if ( distance > heal.range ) return { ...entry, note: "NPCAUTOPILOT.Log.HealOutOfReach" };
  }

  // Use it: the same options as an attack spell (makeAttack): the slot to spend, no template, and a 2024 stat block
  // casts through its cast activity.
  const spell = heal.spell ?? null;
  const usageConfig = { subsequentActions: false };
  let useActivity = activity;
  if ( spell ) {
    usageConfig.create = { measuredTemplate: false };
    if ( spell.slot ) usageConfig.spell = { slot: spell.slot };
    if ( spell.castActivityId ) {
      useActivity = tokenDoc.actor.items.get(spell.castItemId)?.system.activities?.get(spell.castActivityId);
      if ( !useActivity ) return { ...entry, note: "NPCAUTOPILOT.Log.Missing" };
    }
  }
  // Reaction pause (reactions.js): a healing spell can be countered too.
  if ( spell ) {
    const choice = await pauseForReactions(state, { kind: "spell", name: heal.name, level: spellLevel(spell, item) });
    if ( choice === "gone" ) return { ...entry, stopped: state.stopReason ?? "turn" };
    if ( choice === "blocked" ) return { ...entry, note: "NPCAUTOPILOT.Log.HealCountered" };
  }
  const previousTargets = Array.from(game.user.targets).map(t => t.id);
  state.executing = true;
  try {
    targetDoc.object?.setTarget(true, { releaseOthers: true });
    const usage = await useQuietly(state, useActivity, usageConfig);
    if ( !usage ) return { ...entry, note: "NPCAUTOPILOT.Log.UseFailed" };
    entry.used = true;
    if ( !state.live ) return { ...entry, stopped: state.stopReason ?? "turn" };
    await step(state);

    const linked = { data: { system: { origin: usage.message?.id } } };
    const config = spell?.scaling ? { scaling: spell.scaling } : {};
    const rolls = await activity.rollDamage(config, { configure: false }, linked);
    if ( !rolls?.length ) return { ...entry, note: "NPCAUTOPILOT.Log.RollFailed" };
    // Positive values: Actor5e#calculateDamage turns "healing" into negative damage itself (its invertHealing
    // option), and adds "temphp" as temporary hit points.
    const damages = dnd5e.dice.aggregateDamageRolls(rolls, { respectProperties: true }).map(r => ({
      value: Math.max(0, r.total),
      type: r.options.type,
      properties: new Set(r.options.properties ?? [])
    }));
    entry.healed = damages.filter(d => d.type in CONFIG.DND5E.healingTypes).reduce((sum, d) => sum + d.value, 0);
    if ( game.settings.get(MODULE_ID, "applyDamage") && state.live ) {
      // The log shows what it really restored: no creature goes above its maximum.
      const hp = () => Number(targetDoc.actor.system.attributes.hp.value) || 0;
      const before = hp();
      await targetDoc.actor.applyDamage(damages, { isDelta: true, originatingMessage: rolls[0].parent ?? null });
      entry.healed = Math.max(0, hp() - before) || entry.healed;
      entry.applied = true;
    }
    return entry;
  } finally {
    state.executing = false;
    canvas.tokens?.setTargets(previousTargets, { mode: "replace" });
  }
}

/**
 * What a failed save against a save feature does (listSaveFeatures' onFail): copy the activity's effects (Devour
 * Intellect's Stunned) onto the target, lasting 1 round ("until the end of its next turn"), the way dnd5e's "apply
 * effect" button would; a feature without effects but with a condition in its text gets that condition. Something
 * the autopilot can't do itself (Steal Body's possession) is left to the GM: the card says so (entry.special).
 * Only if "Apply damage on a hit" is on, like damage.
 * @param {TurnState} state
 * @param {object} attack        The plan's attack (with onFail).
 * @param {Item5e} item          The feature.
 * @param {TokenDocument} targetDoc
 * @param {object} entry         The log entry: gets `conditions` (names) and `special`.
 */
async function applyFailEffects(state, attack, item, targetDoc, entry) {
  const onFail = attack.onFail;
  if ( !onFail ) return;
  if ( onFail.kills ) entry.special = true;
  const actor = targetDoc.actor;
  if ( !actor || !game.settings.get(MODULE_ID, "applyDamage") ) return;
  const names = [];
  try {
    if ( onFail.effectIds?.length ) {
      const data = onFail.effectIds.map(id => item.effects.get(id)).filter(Boolean).map(effect => {
        const copy = effect.toObject();
        delete copy._id;
        copy.transfer = false;
        copy.origin = item.uuid;
        copy.duration = { ...(copy.duration ?? {}), value: 1, units: "rounds" };
        names.push(...(effect.statuses.size ? [...effect.statuses].map(statusName) : [effect.name]));
        return copy;
      });
      if ( data.length ) await actor.createEmbeddedDocuments("ActiveEffect", data);
    } else {
      for ( const st of onFail.statuses ?? [] ) {
        await actor.toggleStatusEffect(st, { active: true });
        names.push(statusName(st));
      }
    }
  } catch ( err ) {
    console.error(`${MODULE_ID} | couldn't apply ${attack.name}'s effect to ${targetDoc.name}`, err);
  }
  if ( names.length ) entry.conditions = [...new Set(names)];
}

/** A status id's display name ("stunned" -> "Stunned"). */
function statusName(id) {
  const label = CONFIG.statusEffects.find(s => s.id === id)?.name;
  return label ? game.i18n.localize(label) : id;
}

/** Put a save's outcome on a log entry. */
function recordSave(entry, outcome) {
  entry.save.outcome = outcome?.result ?? null;   // "failed", "saved" or null (no answer)
  entry.save.total = outcome?.total ?? null;      // the save's roll total, when there was a roll
  entry.save.by = outcome?.by ?? null;            // "roll" (a real save roll), "gm" (a card button), "rule" (automatic)
  entry.save.resisted = !!outcome?.resisted;      // a failed roll turned into a success by Legendary Resistance
}

/** Damage multiplier from a save: full on a failure, half or none on a success (as the spell or feature says). */
function saveMultiplier(save, outcome) {
  if ( outcome.result === "failed" ) return 1;
  return save.onSave === "half" ? 0.5 : 0;
}

/**
 * Apply rolled damage to one creature (if "Apply damage on a hit" is on), with the death-save rules for a character.
 * Same as dnd5e's ChatMessage5e#applyChatCardDamage: merge the rolls by damage type, then
 * Actor5e#applyDamage(damages, options) works out resistances, immunities and temp HP. Half damage (a successful
 * save) is a multiplier of 0.5, rounded down, as dnd5e's own "half" button does.
 * @param {TurnState} state
 * @param {TokenDocument} targetDoc
 * @param {DamageRoll[]} rolled
 * @param {ChatMessage|null} damageMessage
 * @param {number} multiplier
 * @param {object} entry       The log entry: damage, applied, death-save results are written here.
 * @param {boolean} downed     It was at 0 HP before this (a character making death saves).
 */
async function applyRolledDamage(state, targetDoc, rolled, damageMessage, multiplier, entry, downed) {
  // Positive values for every type: Actor5e#calculateDamage turns healing types into negative damage itself.
  const damages = dnd5e.dice.aggregateDamageRolls(rolled, { respectProperties: true }).map(r => ({
    value: Math.max(0, r.total),
    type: r.options.type,
    properties: new Set(r.options.properties ?? [])
  }));
  entry.damage = Math.floor(damages.filter(d => !(d.type in CONFIG.DND5E.healingTypes))
    .reduce((sum, d) => sum + d.value, 0) * multiplier);

  if ( game.settings.get(MODULE_ID, "applyDamage") && state.live ) {
    const actor = targetDoc.actor;
    const hpBefore = Number(actor.system.attributes.hp.value) || 0;
    const options = damageMessage?.system?.getDamageApplicationOptions?.({ multiplier }) ?? { multiplier };
    // Damage it will really take to its HP, after resistances, immunities and temp HP: Actor5e#calculateDamage,
    // the same sum applyDamage does (worked out first, on a copy, because applyDamage doesn't return it).
    const calc = actor.calculateDamage?.(damages.map(d => ({ ...d, properties: new Set(d.properties) })), { ...options });
    const taken = calc ? Math.max(0, calc.amount - Math.min(Number(actor.system.attributes.hp.temp) || 0, calc.amount)) : 0;
    await actor.applyDamage(damages, { ...options, isDelta: true, originatingMessage: damageMessage });
    entry.applied = true;
    if ( actor.type === "character" ) await deathSaveFailures(targetDoc, entry, { downed, hpBefore, taken });
  } else if ( downed ) entry.note2 = "NPCAUTOPILOT.Log.DeathSaveManual";
}

/* -------------------------------------------- */
/*  Using an activity without a second damage roll */
/* -------------------------------------------- */

/**
 * Use an activity (post its card, spend its slot or uses) for the autopilot's attack or spell, with no other
 * module rolling its damage on the side.
 *
 * Some modules roll damage as soon as an ability is used: Flash Rolls 5e rolls a save ability's damage (a breath
 * weapon, Sacred Flame) in dnd5e's postUseActivity hook, which opens dnd5e's Damage Roll dialog for the GM. The
 * autopilot rolls and applies that damage itself a moment later, so that roll would be a second one. While the use
 * is in progress, onPreRollDamage below cancels damage rolls for this creature (dnd5e.preRollDamageV2 returning
 * false stops a roll before its dialog). Only during the use itself: the autopilot's own damage roll comes after,
 * and a GM clicking a Damage button later is never blocked. The GM's Flash Rolls settings aren't touched.
 * @param {TurnState} state
 * @param {Activity} activity
 * @param {object} usageConfig
 * @returns {Promise<object|void>}  What activity.use returns.
 */
async function useQuietly(state, activity, usageConfig) {
  state.using = true;
  try {
    return await activity.use(usageConfig, { configure: false }, {});
  } finally {
    state.using = false;
  }
}

/**
 * Hook: dnd5e.preRollDamageV2(config, dialog, message). See useQuietly.
 * @returns {boolean|void}  false to cancel the roll.
 */
export function onPreRollDamage(config) {
  const state = runner.state;
  if ( !state?.using ) return;
  if ( config.subject?.actor !== state.tokenDoc.actor ) return;
  console.log("NPC Autopilot | Cancelled a second damage roll while using", config.subject?.item?.name);
  return false;
}

/* -------------------------------------------- */
/*  Recharge                                     */
/* -------------------------------------------- */

/**
 * Roll recharge for the creature's spent "Recharge 5-6" abilities (a dragon's breath), as at the start of its turn.
 *
 * dnd5e can do this itself (its "Auto Recharge" setting), but in many worlds it's off and the GM rolls by hand from
 * the sheet. When the autopilot plays the turn, nobody is at the sheet, so the module rolls it, if its own
 * "Roll recharge" setting is on, and only when dnd5e's setting is off (so it's never rolled twice). The roll is
 * dnd5e's own: UsesField#rollRecharge, the same as the sheet's recharge button (1d6 against the recharge number,
 * a chat message, and the use restored on a success).
 * @param {Actor5e} actor
 * @returns {Promise<string[]>}  Names of the abilities that came back.
 */
export async function rollRecharges(actor) {
  if ( !game.settings.get(MODULE_ID, "rollRecharge") ) return [];
  if ( (game.settings.get("dnd5e", "autoRecharge") ?? "no") !== "no" ) return []; // dnd5e does it already.
  const back = [];
  const isRecharge = uses => (uses?.recovery ?? []).some(r => r.period === "recharge") && (uses.spent > 0);
  // rollRecharge returns {rolls, updates} (or just the rolls, depending on the dnd5e version): did it come back?
  const succeeded = result => (Array.isArray(result) ? result : result?.rolls)?.[0]?.isSuccess === true;
  for ( const item of actor.items ) {
    if ( isRecharge(item.system.uses) ) {
      const result = await item.system.uses.rollRecharge({ apply: true });
      if ( succeeded(result) ) back.push(item.name);
    }
    // Some features recharge per activity rather than per item.
    for ( const activity of item.system.activities ?? [] ) {
      if ( !isRecharge(activity.uses) ) continue;
      const result = await activity.uses.rollRecharge({ apply: true });
      if ( succeeded(result) ) back.push(activity.name || item.name);
    }
  }
  return back;
}

/* -------------------------------------------- */
/*  Areas: Fireball, a breath weapon             */
/* -------------------------------------------- */

/**
 * Play an area plan, the way a GM would at the table:
 *   1. use the spell or feature (its chat card; spends the slot, the daily use or the breath weapon's charge),
 *   2. place its template where the planner chose (the same Region dnd5e makes when you place one by hand),
 *   3. roll damage once for everyone,
 *   4. each creature caught makes its own save (players roll theirs; see waitForSaves), and takes full or half.
 * @param {TurnState} state
 * @param {object} plan     With plan.area (planner.js finish()).
 * @param {object} result   The turn's result, filled in here.
 * @param {number} delay
 */
async function playArea(state, plan, result, delay) {
  const tokenDoc = state.tokenDoc;
  const combat = state.combat;
  const stopped = () => ({ ...result, stopped: state.stopReason ?? "turn" });

  // Re-check from where it actually ended up (terrain or a creature may have stopped it short): the same area,
  // aimed again from this spot.
  const now = buildPlan(tokenDoc, combat, { stayPut: true, choice: plan.choice, legendary: plan.legendary ? { replan: true } : null });
  if ( (now.kind !== "area") || (now.area.key !== plan.area.key) ) return { ...result, note: "NPCAUTOPILOT.Log.FellShort" };
  const area = now.area;

  const item = tokenDoc.actor.items.get(area.itemId);
  const activity = item?.system.activities?.get(area.activityId);
  if ( !activity ) return { ...result, note: "NPCAUTOPILOT.Log.Missing" };
  const targets = area.caught.map(c => tokenDoc.parent.tokens.get(c.id)).filter(Boolean);

  // Reaction pause (reactions.js): an area spell (Fireball) can be countered before it's cast. Breath weapons and
  // other features aren't spells, so they don't pause.
  if ( area.spell ) {
    const choice = await pauseForReactions(state, { kind: "spell", name: area.name, level: spellLevel(area.spell, item) });
    if ( choice === "gone" ) return stopped();
    if ( choice === "blocked" ) return { ...result, countered: area.name };
  }
  const previousTargets = Array.from(game.user.targets).map(t => t.id);
  state.executing = true;
  try {
    // dnd5e records the targeted tokens on the card (so a player's save button there rolls for their character).
    canvas.tokens.setTargets(targets.map(t => t.id), { mode: "replace" });

    // ---- 1. Use it ------------------------------------------------------------------------------------------------
    // create.measuredTemplate: false: we place the template ourselves (dnd5e would ask someone to click it down).
    const usageConfig = { subsequentActions: false, create: { measuredTemplate: false } };
    let useActivity = activity;
    if ( area.spell?.slot ) usageConfig.spell = { slot: area.spell.slot };
    if ( area.spell?.castActivityId ) {
      useActivity = tokenDoc.actor.items.get(area.spell.castItemId)?.system.activities?.get(area.spell.castActivityId);
      if ( !useActivity ) return { ...result, note: "NPCAUTOPILOT.Log.Missing" };
    }
    const usage = await useQuietly(state, useActivity, usageConfig);
    if ( !usage ) return { ...result, note: "NPCAUTOPILOT.Log.UseFailed" };
    if ( !state.live ) return stopped();

    // ---- 2. Place the template ------------------------------------------------------------------------------------
    // A lasting area belongs to the concentration the cast just started (dnd5e put its id on the usage message).
    const concentration = area.lasting ? (tokenDoc.actor.effects.get(usage.message?.system?.concentration)
      ?? usage.effects?.find(e => e.statuses?.has(CONFIG.specialStatusEffects.CONCENTRATING)) ?? null) : null;
    const region = await placeTemplate(state, activity, area, concentration);
    result.area = { name: area.name, regionId: region?.id ?? null, caught: area.caught.map(c => c.name),
      lasting: !!area.lasting };
    await step(state, delay);
    if ( !state.live ) return stopped();

    // ---- Lasting areas (Spirit Guardians, Moonbeam): nothing more to roll now ---------------------------------
    // Their damage comes when a creature enters the area or starts its turn there, and the GM rolls it from the
    // spell's chat card at that moment (the same as when a GM casts it by hand). The area goes when the
    // concentration ends (removeConcentrationAreas, below).
    if ( area.lasting ) return result;

    // ---- 3. Damage, once for everyone ---------------------------------------------------------------------------
    const linked = { data: { system: { origin: usage.message?.id } } };
    const config = {};
    if ( area.spell?.scaling ) config.scaling = area.spell.scaling;
    const rolled = await activity.rollDamage(config, { configure: false }, foundry.utils.deepClone(linked));
    if ( !rolled?.length ) return { ...result, note: "NPCAUTOPILOT.Log.RollFailed" };
    const damageMessage = rolled[0].parent ?? null;
    await step(state, delay);

    // ---- 4. Saves, then damage for each creature as its answer comes in -----------------------------------------
    const entries = new Map(targets.map(t => [t.id, {
      name: area.name, targetName: t.name, area: true, attacked: true, hit: true, damage: 0, applied: false,
      note: null, stopped: null, autoHit: !area.save,
      save: area.save ? { ability: area.save.ability, dc: area.save.dc, onSave: area.save.onSave } : null,
      downed: isDowned(t.combatant ?? { actor: t.actor })
    }]));
    const apply = async (doc, outcome) => {
      const entry = entries.get(doc.id);
      let multiplier = 1;
      if ( entry.save ) {
        recordSave(entry, outcome);
        if ( !outcome ) { entry.hit = false; entry.note = "NPCAUTOPILOT.Log.SaveNoAnswer"; return; }
        multiplier = saveMultiplier(entry.save, outcome);
        if ( !multiplier ) { entry.hit = false; return; }
      }
      await applyRolledDamage(state, doc, rolled, damageMessage, multiplier, entry, entry.downed);
    };
    if ( area.save ) {
      await waitForSaves(state, targets, { ...area.save, origin: usage.message?.id ?? null, activity,
        attackName: area.name }, apply);
    } else {
      for ( const t of targets ) await apply(t, null);
    }
    for ( const e of entries.values() ) { delete e.downed; result.attacks.push(e); }
    if ( !state.live ) return stopped();

    // ---- Reaction pause after the damage (reactions.js): Hellish Rebuke and the like, for everyone it hurt ------
    const hurt = targets.filter(t => entries.get(t.id)?.applied && (entries.get(t.id).damage > 0));
    if ( hurt.length ) {
      const choice = await pauseForReactions(state, { kind: "damaged", name: area.name, damagedIds: hurt.map(t => t.id),
        damagedNames: hurt.map(t => t.name) });
      if ( choice === "gone" ) return stopped();
    }
    return result;
  } finally {
    state.executing = false;
    canvas.tokens.setTargets(previousTargets, { mode: "replace" });
  }
}

/**
 * Create the template the way dnd5e does when someone places it by hand (TemplatePlacement.fromActivity in dnd5e
 * 6.1.1): a Region with the activity's flags, coloured for the user, that walls cut off ("move" restriction), and
 * dnd5e's hooks either side so other modules see it as a normal template. Instantaneous areas (a breath, Fireball)
 * are removed again when the autopilot ends the turn; lasting ones stay for the GM.
 * @returns {Promise<RegionDocument|null>}
 */
async function placeTemplate(state, activity, area, concentration=null) {
  const scene = state.tokenDoc.parent;
  const item = activity.item;
  const shapes = [foundry.utils.deepClone(area.region)];
  if ( shapes[0].type === "emanation" ) {
    // Drawn around the token where it stands now.
    const t = state.tokenDoc;
    Object.assign(shapes[0].base, { x: t.x, y: t.y, width: t.width, height: t.height, shape: t.shape });
  }
  const target = activity.target?.template ?? {};
  const data = {
    name: `${item.name} [${game.user.name}]`,
    color: game.user.color,
    shapes,
    restriction: { enabled: true, type: "move" },
    attachment: { token: (shapes[0].type === "emanation") && !target.stationary ? state.tokenDoc.id : undefined },
    visibility: CONST.REGION_VISIBILITY.ALWAYS,
    highlightMode: "coverage",
    flags: { dnd5e: {
      activity: activity.uuid,
      dimensions: { size: target.size, width: target.width, height: target.height, units: scene.grid.units },
      item: item.uuid,
      origin: activity.getUsageToken?.()?.uuid ?? state.tokenDoc.uuid,
      spellLevel: area.spell?.level ?? item.system.level ?? null
    }, [MODULE_ID]: { autopilot: true, concentration: concentration?.uuid ?? null } }
  };
  if ( canvas.level?.id ) data.levels = [canvas.level.id];
  // dnd5e.createMeasuredTemplate(activity, regionData): other modules may adjust the data, or stop it (false).
  if ( Hooks.call("dnd5e.createMeasuredTemplate", activity, [data]) === false ) return null;
  const [region] = await scene.createEmbeddedDocuments("Region", [data]);
  Hooks.callAll("dnd5e.postCreateMeasuredTemplate", activity, [region]);
  // Instantaneous (or no duration: a breath weapon): tidy it away at the end of the turn.
  const units = item.system.duration?.units;
  if ( region && (!units || (units === "inst")) ) state.templates.push(region.id);
  return region ?? null;
}

/**
 * Hook: deleteActiveEffect(effect). When a creature's concentration ends (dropped, broken by damage, or it cast
 * something else), remove the lasting areas the autopilot placed for it.
 * (dnd5e removes a concentration's "dependents" itself, but only effects and items on the same creature, not a
 * scene's regions; so each area remembers its concentration effect in its flags instead.)
 * @param {ActiveEffect} effect
 */
export async function removeConcentrationAreas(effect) {
  if ( !isRunnerGM() ) return;
  if ( !effect.statuses?.has(CONFIG.specialStatusEffects.CONCENTRATING) ) return;
  for ( const scene of game.scenes ) {
    const ids = scene.regions.filter(r => r.getFlag(MODULE_ID, "concentration") === effect.uuid).map(r => r.id);
    if ( ids.length ) await scene.deleteEmbeddedDocuments("Region", ids);
  }
}

/**
 * Remove the instantaneous templates the autopilot placed this turn (called when its turn ends).
 * @param {TurnState} state
 */
export async function clearTemplates(state) {
  const ids = (state?.templates ?? []).filter(id => state.tokenDoc.parent.regions.has(id));
  if ( state ) state.templates = [];
  if ( ids.length ) await state.tokenDoc.parent.deleteEmbeddedDocuments("Region", ids);
}

/* -------------------------------------------- */
/*  Waiting for saving throws                    */
/* -------------------------------------------- */

/**
 * Wait for each target of a save spell or area to make its saving throw, and say how each went.
 *
 * - A creature a player owns: the player rolls, however they like: the save button on the chat card, their
 *   character sheet, or a roll request from the GM (Flash Rolls and the like). The autopilot never rolls it for
 *   them; it watches chat for that creature's save of the right ability (onSaveMessage).
 * - A creature no player owns (the GM's own NPC): rolled straight away if "Roll saves for the GM's creatures" is on;
 *   otherwise the GM rolls it like any other save.
 * - A creature that fails automatically (paralyzed, stunned, unconscious or petrified, or a character at 0 HP,
 *   against a Strength or Dexterity save) isn't asked: it fails, by the rules.
 * - Either way the GM can settle any of them from the approval card ("Failed" / "Saved") without waiting.
 * Waiting holds the turn. A target with no answer by the time the turn moves on (or the GM takes over) gets null.
 * @param {TurnState} state
 * @param {TokenDocument[]} targetDocs
 * @param {object} info   {ability, dc, onSave, origin, activity, attackName}
 * @param {(doc: TokenDocument, outcome: object|null) => Promise<void>} [onSettled]  Called as each answer comes in
 *                                                                                    (one at a time, in order).
 * @returns {Promise<Map<string, {result: "failed"|"saved", total: number|null, by: string}|null>>}  By token id.
 */
export async function waitForSaves(state, targetDocs, info, onSettled) {
  const outcomes = new Map();
  let chain = Promise.resolve(); // onSettled calls run one after another, never at the same time.
  const mine = [];
  for ( const doc of targetDocs ) {
    if ( !doc.actor ) { outcomes.set(doc.id, null); continue; }
    const wait = { tokenId: doc.id, actorId: doc.actor.id, name: doc.name, ability: info.ability, dc: info.dc,
      since: Date.now(), resolve: null };
    wait.promise = new Promise(resolve => wait.resolve = resolve).then(outcome => {
      outcomes.set(doc.id, outcome);
      chain = chain.then(() => onSettled?.(doc, outcome)).catch(err => console.error("NPC Autopilot |", err));
      return outcome;
    });
    state.saveWaits.set(doc.id, wait);
    mine.push(wait);
  }
  const pending = () => mine.filter(w => state.saveWaits.get(w.tokenId) === w);
  const showWaiting = () => {
    const left = pending();
    if ( left.length && state.onWaiting ) return state.onWaiting({ targets: left.map(w => ({ id: w.tokenId, name: w.name })),
      ability: info.ability, dc: info.dc, onSave: info.onSave, attackName: info.attackName });
  };
  for ( const w of mine ) w.onSettle = () => { if ( pending().length ) showWaiting(); };

  // Ends the wait early if the turn moves on or is stopped (checked twice a second).
  const watchdog = setInterval(() => {
    if ( state.live ) return;
    for ( const w of pending() ) settleSave(state, null, w.tokenId);
  }, 500);

  try {
    const rollForGM = game.settings.get(MODULE_ID, "rollGMSaves");
    for ( const w of mine ) {
      const doc = targetDocs.find(d => d.id === w.tokenId);
      const actor = doc.actor;
      // Fails automatically: no roll to wait for.
      const helpless = isDowned(doc.combatant ?? { actor })
        || ["paralyzed", "stunned", "unconscious", "petrified"].some(st => actor.statuses.has(st));
      if ( helpless && ["str", "dex"].includes(info.ability) ) {
        settleSave(state, { result: "failed", total: null, by: "rule" }, w.tokenId);
        continue;
      }
      if ( actor.hasPlayerOwner || !rollForGM ) continue;
      // The GM's own creature, with the setting on: roll its save now, exactly as the card's save button would.
      // Actor5e#rollSavingThrow(config, dialog, message); system.origin links the roll to the card. It's the
      // autopilot's roll, so "Roll NPC dice digitally" covers it too (onPostRollConfiguration).
      const speaker = ChatMessage.getSpeaker({ actor, token: doc });
      const system = { ...(info.activity?.messageSources ?? {}) };
      if ( info.origin ) system.origin = info.origin;
      state.digitalSave = actor.uuid;
      let rolls;
      try {
        rolls = await actor.rollSavingThrow({ ability: info.ability, target: info.dc }, { configure: false },
          { data: { speaker, system } });
      } finally {
        state.digitalSave = null;
      }
      // onSaveMessage normally catches it; this is a fallback in case the message didn't go through.
      // (Not while a legendary resistance is being decided for it: that settles it.)
      const roll = rolls?.[0];
      if ( roll && !state.saveWaits.get(w.tokenId)?.deciding ) settleSave(state, { result: roll.total >= info.dc ? "saved" : "failed", total: roll.total, by: "roll" }, w.tokenId);
    }
    // Still waiting on someone (a player): say so on the card, with the GM's buttons.
    await showWaiting();
    await Promise.all(mine.map(w => w.promise));
    await chain;
    return outcomes;
  } finally {
    clearInterval(watchdog);
    for ( const w of mine ) if ( state.saveWaits.get(w.tokenId) === w ) state.saveWaits.delete(w.tokenId);
  }
}

/**
 * Settle one creature's save (or, with no token id, the first one still waiting). Only the first answer counts.
 * @param {TurnState} state
 * @param {{result: "failed"|"saved", total: number|null, by: string}|null} outcome
 * @param {string} [tokenId]
 * @returns {boolean} Whether there was a save waiting to settle.
 */
export function settleSave(state, outcome, tokenId=null) {
  const waits = state?.saveWaits;
  if ( !waits?.size ) return false;
  const wait = tokenId ? waits.get(tokenId) : waits.values().next().value;
  if ( !wait ) return false;
  waits.delete(wait.tokenId);
  wait.resolve(outcome);
  wait.onSettle?.();
  return true;
}

/**
 * Hook: createChatMessage(message). If the autopilot is waiting for saving throws, is this one of them?
 * A dnd5e 6.1.1 save message has type "save", system.ability (the ability rolled) and the speaker of the creature
 * that rolled. We match the creature (by token, or by actor for a linked character) and the ability; whether it
 * came from the chat card or anywhere else doesn't matter. Success is the roll's total against the DC.
 * A failed save by a legendary creature the autopilot plays waits for its legendary resistance to be decided
 * (resistance.js); a resisted save counts as saved.
 * @param {ChatMessage} message
 * @returns {boolean}  Whether it was a save the autopilot was waiting for.
 */
export function onSaveMessage(message) {
  if ( !isRunnerGM() ) return false;
  const state = runner.state;
  if ( !state?.saveWaits?.size || (message.type !== "save") ) return false;
  const roll = message.rolls?.[0];
  if ( !roll ) return false;
  const speaker = message.speaker ?? {};
  for ( const wait of state.saveWaits.values() ) {
    if ( message.system?.ability !== wait.ability ) continue;
    const same = (speaker.token === wait.tokenId)
      || ((speaker.actor === wait.actorId) && (!speaker.token || !!game.actors.get(wait.actorId)?.prototypeToken?.actorLink));
    if ( !same ) continue;
    if ( (message.timestamp ?? Date.now()) < wait.since - 1000 ) continue; // An old save, not this one.
    const failed = roll.total < wait.dc;
    const candidate = failed ? resistanceCandidate(message) : null;
    if ( candidate ) {
      wait.deciding = true;
      decideResistance(message, candidate).then(resisted => settleSave(state,
        { result: resisted ? "saved" : "failed", total: roll.total, by: "roll", resisted }, wait.tokenId));
      return true;
    }
    settleSave(state, { result: failed ? "failed" : "saved", total: roll.total, by: "roll" }, wait.tokenId);
    return true;
  }
  return false;
}

/**
 * Damage to a character at 0 HP (both rule sets): each hit is a failed death save, a critical hit two, and damage
 * of at least its HP maximum kills it outright. The same "massive damage" rule applies when a hit drops it to 0 HP
 * and the damage left over is at least its HP maximum. dnd5e doesn't do either itself, so the module does, the way
 * dnd5e records failed death saves (system.attributes.death.failure, up to 3). No save is rolled: the player still
 * rolls their own death saves on their turn.
 * @param {TokenDocument} targetDoc
 * @param {object} entry        The attack's log entry (gets `deathFailures` and `died`).
 * @param {object} info         {downed, hpBefore (HP before the hit), taken (damage that got past temp HP)}
 */
async function deathSaveFailures(targetDoc, entry, { downed, hpBefore, taken }) {
  const actor = targetDoc.actor;
  const hp = actor.system.attributes.hp;
  const death = actor.system.attributes.death;
  if ( !death || !(taken > 0) ) return;
  let failures = Number(death.failure) || 0;
  const massive = downed ? (taken >= hp.max) : ((hp.value <= 0) && ((taken - hpBefore) >= hp.max));
  if ( massive ) failures = 3;
  else if ( downed ) failures = Math.min(3, failures + (entry.critical ? 2 : 1));
  else return;
  entry.deathFailures = failures - (Number(death.failure) || 0);
  entry.died = failures >= 3;
  await actor.update({ "system.attributes.death.failure": failures });
  if ( entry.died ) await announce(targetDoc, massive ? "NPCAUTOPILOT.Chat.MassiveDamage" : "NPCAUTOPILOT.Chat.Died");
}

/**
 * A one-line chat message for actions with no item on the sheet ("Goblin 2 takes the Dash action.").
 * Whispered to GMs if the token is hidden, so a hidden NPC doesn't give itself away.
 */
async function announce(tokenDoc, key) {
  const data = {
    content: `<p>${t(key, { name: foundry.utils.escapeHTML(tokenDoc.name) })}</p>`,
    speaker: ChatMessage.getSpeaker({ token: tokenDoc })
  };
  if ( tokenDoc.hidden ) data.whisper = ChatMessage.getWhisperRecipients("GM").map(u => u.id);
  return ChatMessage.create(data);
}

/**
 * Hook: dnd5e.postRollConfiguration(rolls, config, dialog, message) (dnd5e 6.1.1).
 * Fires after dnd5e has built a roll (attack or damage) and just before it rolls the dice.
 *
 * World setting "Roll NPC dice digitally": if the GM uses manual dice entry, Foundry would ask them to type in every
 * die the autopilot rolls. Instead of switching their dice setting off and back on (which would stay off if anything
 * went wrong mid-turn), we tell just these rolls to roll digitally, using Roll#evaluate's own
 * `allowInteractive: false` option. The GM's dice setting is never changed, and every other roll (players', and the
 * GM's own) works exactly as before.
 */
export function onPostRollConfiguration(rolls, config) {
  const state = runner.state;
  if ( !state?.executing || !game.settings.get(MODULE_ID, "digitalDice") ) return;
  // Only this NPC's own rolls, and a save the autopilot is rolling for a GM-owned target (never a player's roll).
  // dnd5e 6.1.1: an actor's saving throw has config.subject = the actor; an activity's roll has the activity.
  const uuid = config?.subject?.actor?.uuid ?? config?.subject?.uuid;
  if ( (uuid !== state.actor?.uuid) && (!state.digitalSave || (uuid !== state.digitalSave)) ) return;
  for ( const roll of rolls ) {
    const evaluate = roll.evaluate;
    roll.evaluate = function(options={}) {
      return evaluate.call(this, { ...options, allowInteractive: false });
    };
  }
}

/**
 * End the NPC's turn, but only if the tracker is still on it (the GM may already have moved on).
 * @param {TurnState} state
 */
export async function endTurn(state) {
  // Pause first (and wait out any game pause), then check the tracker is still on this NPC: the GM may have moved
  // on, or gone back, while we waited.
  await step(state);
  // state.live: not stopped (toggle, takeover...) and still this NPC's turn.
  if ( state.live ) {
    await clearTemplates(state);
    await state.combat.nextTurn();
  }
}
