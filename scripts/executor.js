/**
 * The executor: carries out a plan with normal Foundry movement and normal dnd5e chat cards.
 *
 * The flow for one attack is the same as a GM clicking through the item card by hand, minus the dialogs:
 *   1. TokenDocument#move(waypoints)                      walk the route (ruler shown, walls respected)
 *   2. activity.use({subsequentActions: false}, {configure: false})    post the item's usage card
 *   3. activity.rollAttack({}, {configure: false}, ...)   roll to hit against the targeted token's AC
 *   4. activity.rollDamage({isCritical}, {configure: false}, ...)      only on a hit
 *   5. actor.applyDamage(...)                             the same maths as dnd5e's own "Apply damage" button
 * No Midi QOL, and no saving throws are ever rolled here: a player's save is always theirs to roll.
 *
 * It also keeps track of the turn in progress (TurnState) so the GM can stop it at any moment:
 * the toggle/hotkey, moving the token by hand, or using one of its actions all stop the autopilot for that turn.
 */
import { MODULE_ID, wait } from "./constants.js";
import { buildPlan } from "./planner.js";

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
    this.resumeMove = null; // While Foundry is paused mid-move: the callback that lets the move carry on.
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
 * Pausing doesn't stop a GM's token from moving, so a move already under way is paused by hand:
 * TokenDocument#pauseMovement() stops it at its next checkpoint (every waypoint of our moves is one) and returns a
 * callback that resumes it. Only the user who started a move can pause it, which is us (the active GM).
 */
export function onPauseGame(paused) {
  const state = runner.state;
  if ( !state ) return;
  if ( paused && state.moving && !state.resumeMove ) {
    try {
      state.resumeMove = state.tokenDoc.pauseMovement() ?? null; // Null if it's already on its last stretch.
    } catch ( err ) {
      console.warn("NPC Autopilot | Couldn't pause the movement.", err);
    }
  } else if ( !paused && state.resumeMove ) {
    const resume = state.resumeMove;
    state.resumeMove = null;
    if ( !state.stopped ) resume();
  }
}

/* -------------------------------------------- */
/*  Carrying out a plan                          */
/* -------------------------------------------- */

/**
 * Carry out a plan. Returns a short record of what happened, for the log card.
 * @param {TurnState} state
 * @param {object} plan     From buildPlan().
 * @returns {Promise<object>}
 */
export async function executePlan(state, plan) {
  const result = { moved: 0, attacked: false, hit: false, critical: false, damage: 0, stopped: null, note: null };
  const delay = game.settings.get(MODULE_ID, "stepDelay");
  const tokenDoc = state.tokenDoc;
  const combat = state.combat;

  // ---- 1. Move -------------------------------------------------------------------------------------------
  await waitWhilePaused(state);
  if ( !state.live ) return { ...result, stopped: state.stopReason ?? "turn" };
  if ( plan.waypoints?.length ) {
    state.moving = true;
    try {
      // The extra option [MODULE_ID]: true travels with the update, so our moveToken hook can tell this move
      // apart from the GM dragging the token (see main.js). Every waypoint is a checkpoint, so pausing the game
      // stops the token at the next one (see onPauseGame) instead of letting it walk the whole route.
      const waypoints = plan.waypoints.map(w => ({ ...w, checkpoint: true }));
      await tokenDoc.move(waypoints, { [MODULE_ID]: true, showRuler: true });
      await tokenDoc.object?.movementAnimationPromise; // Let the animation finish before attacking.
    } finally {
      state.moving = false;
    }
    result.moved = plan.moveCost;
    if ( !state.live ) return { ...result, stopped: state.stopReason ?? "turn" };
    await step(state, delay);
  }
  if ( plan.kind !== "attack" ) return result;

  // ---- Re-check from where it actually ended up ----------------------------------------------------------
  // Terrain or a blocking creature may have stopped it short. Planning again against the same target from the
  // new position tells us whether it can still attack, and with what.
  const now = buildPlan(tokenDoc, combat, { targetId: plan.targetId });
  if ( (now.kind !== "attack") || now.waypoints?.length ) {
    return { ...result, note: "NPCAUTOPILOT.Log.FellShort" };
  }

  const item = tokenDoc.actor.items.get(now.itemId);
  const activity = item?.system.activities?.get(now.activityId);
  const targetDoc = tokenDoc.parent.tokens.get(now.targetId);
  if ( !activity || !targetDoc?.object ) return { ...result, note: "NPCAUTOPILOT.Log.Missing" };

  // ---- Target the victim -----------------------------------------------------------------------------------
  // dnd5e reads the attacker's targets from game.user.targets (here: the GM's), and uses the target's AC as the
  // roll's target number when exactly one token is targeted. We put the GM's own targets back afterwards.
  const previousTargets = Array.from(game.user.targets).map(t => t.id);
  targetDoc.object.setTarget(true, { releaseOthers: true });

  state.executing = true;
  try {
    // ---- 2. Use the activity: posts the normal item card, spends any uses --------------------------------
    // dnd5e 6.1.1: Activity#use(usage, dialog, message). subsequentActions: false stops it opening the attack
    // roll on its own, so we can roll without a dialog in the next step.
    const usage = await activity.use({ subsequentActions: false }, { configure: false }, {});
    if ( !usage ) return { ...result, note: "NPCAUTOPILOT.Log.UseFailed" };
    if ( !state.live ) return { ...result, stopped: state.stopReason ?? "turn" };
    await step(state, delay);

    // The rolls link back to the item card through system.origin, exactly as dnd5e does it itself.
    const linked = { data: { system: { origin: usage.message?.id } } };

    // ---- 3. Roll to hit -------------------------------------------------------------------------------------
    // AttackActivity#rollAttack(config, dialog, message) -> D20Roll[]. configure: false skips the roll dialog.
    // With core dice set to manual entry, the "Roll NPC dice digitally" setting decides whether the GM is asked
    // to type the dice in (see onPostRollConfiguration below).
    const attackRolls = await activity.rollAttack({}, { configure: false }, foundry.utils.deepClone(linked));
    const roll = attackRolls?.[0];
    if ( !roll ) return { ...result, note: "NPCAUTOPILOT.Log.RollFailed" };
    result.attacked = true;

    const ac = Number(targetDoc.actor?.system.attributes?.ac?.value) || 10;
    result.critical = !!roll.isCritical;
    result.hit = !roll.isFumble && (roll.isCritical || (roll.total >= ac));
    result.attackTotal = roll.total;
    result.ac = ac;
    if ( !result.hit || !state.live ) return { ...result, stopped: state.live ? null : (state.stopReason ?? "turn") };
    await step(state, delay);

    // ---- 4. Roll damage -------------------------------------------------------------------------------------
    // Activity#rollDamage(config, dialog, message) -> DamageRoll[]. isCritical doubles the dice the dnd5e way
    // (your world's critical settings, e.g. max dice on crits, still apply).
    const damageRolls = await activity.rollDamage({ isCritical: result.critical }, { configure: false },
      foundry.utils.deepClone(linked));
    if ( !damageRolls?.length ) return { ...result, note: "NPCAUTOPILOT.Log.RollFailed" };
    const damageMessage = damageRolls[0].parent ?? null; // dnd5e sets roll.parent to the chat message it posts.

    // ---- 5. Apply damage -----------------------------------------------------------------------------------
    // Same as dnd5e's ChatMessage5e#applyChatCardDamage: merge the rolls by damage type, then
    // Actor5e#applyDamage(damages, options) works out resistances, immunities and temp HP.
    const damages = dnd5e.dice.aggregateDamageRolls(damageRolls, { respectProperties: true }).map(r => ({
      value: Math.max(0, r.total) * (r.options.type in CONFIG.DND5E.healingTypes ? -1 : 1),
      type: r.options.type,
      properties: new Set(r.options.properties ?? [])
    }));
    result.damage = damages.reduce((sum, d) => sum + Math.max(0, d.value), 0);

    if ( game.settings.get(MODULE_ID, "applyDamage") && state.live ) {
      const options = damageMessage?.system?.getDamageApplicationOptions?.({ multiplier: 1 }) ?? { multiplier: 1 };
      await targetDoc.actor.applyDamage(damages, { ...options, isDelta: true, originatingMessage: damageMessage });
      result.applied = true;
    }
    return result;
  } finally {
    state.executing = false;
    canvas.tokens.setTargets(previousTargets, { mode: "replace" });
  }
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
  if ( config?.subject?.actor?.uuid !== state.actor?.uuid ) return; // Only this NPC's own rolls.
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
  if ( state.live ) await state.combat.nextTurn();
}
