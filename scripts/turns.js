/**
 * The turn controller: ties the pieces together.
 *
 *   combat tracker moves to an NPC  ->  onCombatTurnChange  ->  buildPlan
 *       Confirm: post the approval card and wait   (onCardAction handles the buttons)
 *       Auto:    executePlan, post a log card, end the turn
 *
 *   any turn ends  ->  each legendary creature on Confirm/Auto may take one legendary action (runLegendaries), and
 *   only then does the next turn start.
 *
 * Everything here runs only on one GM's client (isRunnerGM(): the "Main GM login" if connected, else the active GM),
 * so with two GMs logged in, or a
 * GM and a Claude session, the turn is only ever played once.
 */
import { chooseWithAI, speak } from "./brain.js";
import { MODULE_ID, MODES, FLAGS, t, wait, isRunnerGM } from "./constants.js";
import { getMode, isEligible } from "./token-config.js";
import { isDown } from "./snapshot.js";
import { buildPlan } from "./planner.js";
import { runner, TurnState, LegendaryState, executePlan, endTurn, waitWhilePaused, settleSave, clearTemplates,
  rollRecharges } from "./executor.js";
import { postCard, updateCard, STATUS } from "./approval-card.js";

/* -------------------------------------------- */
/*  The on/off toggle (per scene)                */
/* -------------------------------------------- */

/** Is the autopilot switched on for this scene? (Off unless the GM turns it on.) */
export function isSceneOn(scene) {
  return !!scene?.getFlag(MODULE_ID, FLAGS.SCENE_ENABLED);
}

/** Switch the autopilot on or off for a scene. Turning it off stops a turn in progress at once (see main.js). */
export async function setSceneOn(scene, on) {
  if ( !scene || !game.user.isGM ) return;
  await scene.setFlag(MODULE_ID, FLAGS.SCENE_ENABLED, !!on);
  ui.notifications.info(t(on ? "NPCAUTOPILOT.Toggle.On" : "NPCAUTOPILOT.Toggle.Off", { scene: scene.name }));
}

/* -------------------------------------------- */
/*  Turn start                                   */
/* -------------------------------------------- */

/**
 * Hook: combatTurnChange(combat, prior, current). Foundry 14 calls it on every client after the turn changes;
 * `prior` and `current` are {round, turn, combatantId, tokenId}.
 */
export async function onCombatTurnChange(combat, prior, current) {
  if ( !isRunnerGM() ) return;

  // Whatever the autopilot was doing for the previous turn stops now.
  const old = runner.state;
  if ( old && !old.live ) await clearTemplates(old); // Its instantaneous templates (a breath's cone) go now.
  if ( old && !old.stopped && !old.live ) {
    old.stop("turn");
    if ( old.cardId && (game.messages.get(old.cardId)?.getFlag(MODULE_ID, FLAGS.CARD)?.status === STATUS.PENDING) ) {
      await updateCard(old.cardId, { status: STATUS.STALE });
    }
  }

  if ( !combat.started || !current?.combatantId ) return;
  const combatant = combat.combatants.get(current.combatantId);
  if ( !combatant ) return;

  // Already handling exactly this turn? (The hook can fire more than once.)
  const st = runner.state;
  if ( st && !(st instanceof LegendaryState) && (st.combatId === combat.id) && (st.combatantId === combatant.id)
    && (st.round === combat.round) && (st.turn === combat.turn) ) return;

  try {
    // Legendary actions first, at the end of the turn that just finished. While they're being played, a repeat of
    // this hook for the same turn does nothing; once they're done, the new turn starts as usual.
    const key = `${combat.id}|${combat.round}|${combat.turn}`;
    if ( runner.legendary?.key === key ) {
      if ( runner.legendary.busy ) return;
    } else if ( movedOn(prior, current) && game.settings.get(MODULE_ID, "legendaryActions") ) {
      const mine = runner.legendary = { key, busy: true };
      try {
        await runLegendaries(combat, prior.combatantId);
      } finally {
        mine.busy = false; // This run's mark only (a newer turn may already have its own).
      }
      // The GM moved the tracker on meanwhile: that newer turn has its own hook call.
      if ( (combat.round !== current.round) || (combat.turn !== current.turn) ) return;
    }
    await startTurn(combat, combatant, prior, current);
  } catch ( err ) {
    console.error("NPC Autopilot | Turn failed", err);
    ui.notifications.error(t("NPCAUTOPILOT.Error", { name: combatant.name }));
    runner.state?.stop("turn");
  }
}

/**
 * Decide whether the autopilot plays this combatant, and start it.
 */
async function startTurn(combat, combatant, prior=null, current=null) {
  const tokenDoc = combatant.token;
  if ( !tokenDoc || !isEligible(tokenDoc) ) return;        // Not an NPC, or a player owns it.
  if ( !isSceneOn(tokenDoc.parent) ) return;               // Toggle is off for this scene.
  const mode = getMode(tokenDoc);
  if ( mode === MODES.OFF ) return;
  if ( isDown(combatant) ) return;                         // Defeated or at 0 HP.
  // Stunned, asleep etc. are handled by the planner: it posts a card saying why and hands the turn to the GM.

  // Already had its turn this round? Going back a turn in the tracker (or back a whole round) lands on NPCs that
  // have already acted; replaying them would give them a second turn. So each combatant remembers the round the
  // autopilot last took it in, and while the GM is stepping backwards the autopilot leaves it alone. The GM can
  // still play it. Moving forward is always a real turn, even after a rewind (back to round 1 to replay the fight).
  const acted = combatant.getFlag(MODULE_ID, FLAGS.ACTED_ROUND);
  if ( Number.isFinite(acted) && (acted >= combat.round) && wentBack(prior, current) ) return;

  const state = new TurnState(combat, combatant);
  runner.state = state; // Set before the flag write below, so a repeat of the hook sees this turn as handled.
  await combatant.setFlag(MODULE_ID, FLAGS.ACTED_ROUND, combat.round);

  // A short pause so start-of-turn effects from dnd5e and other modules (Combat Booster etc.) settle first.
  await wait(300);
  await waitWhilePaused(state); // Game paused: hold the turn until it's unpaused.
  if ( !state.live ) return;

  // Start of its turn: roll recharge for a spent breath weapon (and the like) before planning, so the plan knows
  // whether it's back. (Once per turn: the "acted this round" flag above stops a second roll.)
  // `executing` so "Roll NPC dice digitally" covers this roll too (onPostRollConfiguration in executor.js): with
  // the world's dice set to manual entry, the recharge die would otherwise wait for the GM to type it in.
  state.executing = true;
  try {
    await rollRecharges(tokenDoc.actor);
  } finally {
    state.executing = false;
  }
  if ( !state.live ) return;

  // The planner's plan; for a token set to Brain "AI", the language model picks one of the planner's options instead
  // (brain.js; falls back to this plan if the model can't be used).
  let plan = buildPlan(tokenDoc, combat);
  plan = await chooseWithAI(tokenDoc, combat, plan, { live: () => state.live });
  if ( !state.live ) return;

  if ( mode === MODES.CONFIRM ) {
    const message = await postCard(plan, { status: STATUS.PENDING, mode });
    state.cardId = message?.id;
    return; // Now we wait for a button (onCardAction).
  }

  // ---- Auto mode ----
  await runAndLog(state, plan, mode, null);
}

/* -------------------------------------------- */
/*  Legendary actions                            */
/* -------------------------------------------- */

/**
 * Did the tracker move forward to a new turn (not back, and not the start of the combat)?
 * @param {{round: number, turn: number, combatantId: string}} prior
 * @param {{round: number, turn: number}} current
 */
/** Did the tracker go backwards (the GM pressed Previous Turn or Previous Round)? */
function wentBack(prior, current) {
  if ( !prior?.combatantId || !current ) return false;
  return (current.round < prior.round) || ((current.round === prior.round) && (current.turn < prior.turn));
}

function movedOn(prior, current) {
  if ( !prior?.combatantId || !current ) return false;
  return (current.round > prior.round) || ((current.round === prior.round) && (current.turn > prior.turn));
}

/**
 * A turn has just ended: each legendary creature on Confirm or Auto (not the one whose turn it was) may take one
 * legendary action, in initiative order. "Only one legendary action option can be used at a time and only at the end
 * of another creature's turn" (2014; the 2024 rules say "immediately after another creature's turn").
 * Confirm: a card waits for Play it / Not now, and the next turn waits for it. Auto: it plays and logs.
 * @param {Combat} combat
 * @param {string} endedId   The combatant whose turn just ended.
 */
async function runLegendaries(combat, endedId) {
  const order = combat.turns;
  const { round, turn } = combat;
  const sameTurn = () => (combat.round === round) && (combat.turn === turn);
  try {
    for ( const combatant of order ) {
      await legendaryFor(combat, combatant, endedId, order);
      if ( !sameTurn() ) return; // The GM moved the tracker on: the rest have missed this chance.
    }
  } finally {
    if ( runner.state instanceof LegendaryState ) runner.state = null;
  }
}

/** One creature's chance at a legendary action (see runLegendaries). */
async function legendaryFor(combat, combatant, endedId, order) {
  const tokenDoc = combatant.token;
  if ( (combatant.id === endedId) || !tokenDoc?.actor || !isEligible(tokenDoc) ) return;
  if ( !isSceneOn(tokenDoc.parent) || isDown(combatant) ) return;
  const mode = getMode(tokenDoc);
  if ( mode === MODES.OFF ) return;
  const left = Number(tokenDoc.actor.system.resources?.legact?.value) || 0;
  if ( !left ) return;

  // How many more turns end before its own: with at least as many chances as actions left, it weighs each
  // option per action spent; otherwise it takes the best it can now.
  const index = order.findIndex(c => c.id === combatant.id);
  const chances = (index - combat.turn + order.length) % order.length;
  const state = new LegendaryState(combat, combatant);
  runner.state = state;
  await wait(300); // Let the end-of-turn updates (dnd5e, other modules) settle first.
  await waitWhilePaused(state);
  if ( !state.live ) return;

  const plan = buildPlan(tokenDoc, combat, { legendary: { spread: chances >= left } });
  if ( plan.kind === "none" ) return; // Nothing worth doing now: no card, it waits for a better moment.

  if ( mode === MODES.CONFIRM ) {
    const done = new Promise(resolve => state.resolve = resolve);
    const message = await postCard(plan, { status: STATUS.PENDING, mode });
    state.cardId = message?.id;
    await done; // Until Play it / Not now (onLegendaryAction), or the tracker moves on (state.stop).
  } else {
    await runAndLog(state, plan, mode, null);
  }
  await clearTemplates(state); // An instant area (Wing Attack) is gone once it's resolved.
}

/**
 * A button on a legendary action's card: Play it, Next option, Change target, or Not now.
 */
async function onLegendaryAction(message, action, targetId, card) {
  const { plan } = card;
  const combat = game.combats.get(plan.combatId);
  const state = runner.state;
  // Still waiting for this one? (Not if the tracker moved on, or the page was reloaded.)
  if ( !combat || !(state instanceof LegendaryState) || (state.combatantId !== plan.combatantId) || !state.live
    || (state.round !== plan.round) || (state.turn !== plan.turn) ) {
    await updateCard(message.id, { status: STATUS.STALE });
    return;
  }
  state.cardId = message.id;
  const tokenDoc = state.tokenDoc;
  try {
    switch ( action ) {
      case "play": {
        const fresh = buildPlan(tokenDoc, combat, { legendary: {}, targetId: plan.gmChoice ? plan.targetId : undefined,
          gmChoice: plan.gmChoice, choice: plan.choice, rank: plan.rank });
        if ( fresh.kind === "none" ) await updateCard(message.id, { plan: fresh, status: STATUS.NOTHING });
        else await runAndLog(state, fresh, card.mode, message.id);
        state.finish();
        break;
      }
      case "next":
      case "target": {
        const fresh = action === "next"
          ? buildPlan(tokenDoc, combat, { legendary: {}, targetId: plan.gmChoice ? plan.targetId : undefined,
            gmChoice: plan.gmChoice, rank: (plan.rank ?? 0) + 1 })
          : buildPlan(tokenDoc, combat, { legendary: {}, targetId, gmChoice: true });
        await updateCard(message.id, { plan: fresh, status: STATUS.PENDING });
        break;
      }
      default:
        // "Not now" (and anything else): no legendary action this time.
        await updateCard(message.id, { status: STATUS.SKIPPED });
        state.stop("skip");
    }
  } catch ( err ) {
    console.error("NPC Autopilot | Legendary action failed", err);
    ui.notifications.error(t("NPCAUTOPILOT.Error", { name: tokenDoc.name }));
    await updateCard(message.id, { status: STATUS.HANDBACK });
    state.stop("handback");
  }
}

/**
 * "Run this turn" in the player options window (GM only): play a player character's turn now, from where it
 * stands and with the movement it has left, exactly as an NPC in Auto mode: it moves, rolls its attacks, waits for
 * saves (the targets' owners roll them), posts a log card and ends the turn.
 * Only with the "Autopilot for player characters" setting on, on that character's own turn, never at 0 HP.
 * @param {TokenDocument} tokenDoc
 * @param {number} usedMovement   Feet it has already walked this turn.
 */
export async function runPlayerTurn(tokenDoc, usedMovement=0) {
  if ( !isRunnerGM() ) return ui.notifications.warn(t("NPCAUTOPILOT.Card.ActiveGMOnly"));
  // The combat where it's this token's turn (not just the one the tracker is showing).
  const combat = game.combats.find(c => c.started && (c.combatant?.tokenId === tokenDoc.id));
  const combatant = combat?.combatant;
  if ( !combat || !combatant || !isEligible(tokenDoc) ) return;
  if ( isDown(combatant) ) return;

  // A card already waiting for this turn (the token is set to Confirm) is replaced by this run.
  const old = runner.state;
  if ( old && !old.stopped ) {
    old.stop("handback");
    const card = old.cardId && game.messages.get(old.cardId)?.getFlag(MODULE_ID, FLAGS.CARD);
    if ( card?.status === STATUS.PENDING ) await updateCard(old.cardId, { status: STATUS.STALE });
  }
  const state = new TurnState(combat, combatant);
  runner.state = state;
  await combatant.setFlag(MODULE_ID, FLAGS.ACTED_ROUND, combat.round);
  try {
    await waitWhilePaused(state);
    if ( !state.live ) return;
    await runAndLog(state, buildPlan(tokenDoc, combat, { usedMovement }), MODES.AUTO, null);
  } catch ( err ) {
    console.error("NPC Autopilot | Turn failed", err);
    ui.notifications.error(t("NPCAUTOPILOT.Error", { name: combatant.name }));
    state.stop("turn");
  }
}

/**
 * Carry out a plan, log it on a card (new or existing), and end the turn if it ran to completion.
 * @param {TurnState} state
 * @param {object} plan
 * @param {string} mode
 * @param {string|null} cardId   Existing card to update (Confirm mode), or null to post a log card (Auto mode).
 */
async function runAndLog(state, plan, mode, cardId) {
  // Nothing to do. If there's simply no-one to fight, end the turn; otherwise leave it with the GM.
  if ( plan.kind === "none" ) {
    const endIt = ["NPCAUTOPILOT.Reason.NoEnemies", "NPCAUTOPILOT.Reason.AllDown", "NPCAUTOPILOT.Reason.NoRoute",
      "NPCAUTOPILOT.Reason.OutOfReach", "NPCAUTOPILOT.Reason.Surrendered"].includes(plan.reason);
    if ( cardId ) await updateCard(cardId, { plan, status: endIt ? STATUS.NOTHING : STATUS.HANDBACK });
    else if ( game.settings.get(MODULE_ID, "logCards") || !endIt ) {
      await postCard(plan, { status: endIt ? STATUS.NOTHING : STATUS.HANDBACK, mode });
    }
    if ( endIt ) await endTurn(state);
    return;
  }

  if ( cardId ) await updateCard(cardId, { plan, status: STATUS.RUNNING });
  await speak(state.tokenDoc, plan); // The AI's line, if it gave one and "Creatures speak their AI lines" is on.
  // A save spell waiting on the target's saving throw: say so on the card, with the GM's "Failed" / "Saved"
  // buttons. In Auto mode there's no card yet, so post one now (the result is written onto it afterwards).
  // Two saves can start waiting at the same moment (an area catching two characters): the second waits for the
  // first one's card to exist and updates it, rather than posting a second card.
  let posting = null;
  state.onWaiting = async waiting => {
    if ( posting ) await posting;
    if ( cardId ) return updateCard(cardId, { plan, status: STATUS.WAITING, waiting });
    posting = postCard(plan, { status: STATUS.WAITING, mode, waiting });
    const message = await posting;
    cardId = state.cardId = message?.id ?? null;
  };
  const result = await executePlan(state, plan);
  state.onWaiting = null;

  if ( cardId ) await updateCard(cardId, { plan, status: STATUS.DONE, result });
  else if ( game.settings.get(MODULE_ID, "logCards") || result.stopped ) {
    const message = await postCard(plan, { status: STATUS.DONE, mode, result });
    state.cardId = message?.id;
  }

  // End the turn only if the autopilot finished it. If the GM stepped in, the turn is theirs. (A legendary action
  // happens between turns: there's no turn of its own to end.)
  if ( !plan.legendary && !result.stopped && !state.stopped ) await endTurn(state);
}

/* -------------------------------------------- */
/*  Card buttons                                 */
/* -------------------------------------------- */

/**
 * Called when a GM presses a button on an approval card.
 * @param {ChatMessage} message
 * @param {"play"|"next"|"target"|"handback"|"skip"} action
 * @param {string} [targetId]   For "target": the enemy the GM picked.
 */
export async function onCardAction(message, action, targetId) {
  if ( !isRunnerGM() ) {
    ui.notifications.warn(t("NPCAUTOPILOT.Card.ActiveGMOnly"));
    return;
  }
  const card = message.getFlag(MODULE_ID, FLAGS.CARD);
  const { plan } = card;
  if ( plan.legendary && !["savefailed", "savesaved"].includes(action) ) return onLegendaryAction(message, action, targetId, card);
  const combat = game.combats.get(plan.combatId);

  // Settling a save from the card ("Failed: full damage" / "Saved"): hand the answer to the waiting turn.
  if ( ["savefailed", "savesaved"].includes(action) ) {
    const settled = settleSave(runner.state, { result: action === "savefailed" ? "failed" : "saved", total: null, by: "gm" },
      targetId ?? null);
    // Nobody waiting (the page was reloaded mid-wait, say): the turn is the GM's to finish.
    if ( !settled ) await updateCard(message.id, { status: STATUS.HANDBACK });
    return;
  }

  // Is this still that NPC's turn?
  const current = combat && (combat.combatant?.id === plan.combatantId) && (combat.round === plan.round)
    && (combat.turn === plan.turn);
  if ( !current ) {
    await updateCard(message.id, { status: STATUS.STALE });
    return;
  }

  // Find (or, after a page reload, rebuild) the turn state for this card.
  let state = runner.state;
  if ( !state || (state.combatantId !== plan.combatantId) || (state.round !== plan.round) || (state.turn !== plan.turn) ) {
    state = new TurnState(combat, combat.combatant);
    runner.state = state;
  }
  state.cardId = message.id;
  if ( state.stopped ) {
    const status = ["moved", "used"].includes(state.stopReason) ? STATUS.TAKEN_OVER : STATUS.STOPPED;
    await updateCard(message.id, { status });
    return;
  }

  const tokenDoc = state.tokenDoc;
  try {
    switch ( action ) {
      case "play": {
        // Plan again from the board as it is now, picking the same choice the card shows if it's still possible.
        // A plan the AI chose keeps its reason and line, and its target if it was "head for that one".
        const fresh = buildPlan(tokenDoc, combat, { targetId: (plan.gmChoice || plan.aiTarget) ? plan.targetId : undefined,
          gmChoice: plan.gmChoice, choice: plan.choice, rank: plan.rank, skipFlee: !!plan.ai && (plan.choice !== "flee"),
          forceFlee: !!plan.ai && (plan.choice === "flee") });
        if ( plan.ai && (fresh.choice === plan.choice) ) Object.assign(fresh, { ai: plan.ai, aiTarget: plan.aiTarget });
        await runAndLog(state, fresh, card.mode, message.id);
        break;
      }
      case "next": {
        // Show the next-best plan on the same card ("Next option"); wraps round to the best again.
        const fresh = buildPlan(tokenDoc, combat, { targetId: plan.gmChoice ? plan.targetId : undefined,
          gmChoice: plan.gmChoice, ...(plan.choice === "flee" ? { rank: 0, skipFlee: true } : { rank: (plan.rank ?? 0) + 1 }) });
        await updateCard(message.id, { plan: fresh, status: STATUS.PENDING });
        break;
      }
      case "target": {
        // Re-plan against the GM's choice and show it on the same card; nothing happens until Play it.
        const fresh = buildPlan(tokenDoc, combat, { targetId, gmChoice: true });
        await updateCard(message.id, { plan: fresh, status: STATUS.PENDING });
        break;
      }
      case "handback":
        state.stop("handback");
        await updateCard(message.id, { status: STATUS.HANDBACK });
        break;
      case "skip":
        // Nothing is running for a waiting card, so end the turn first (endTurn only moves the tracker on while
        // the turn is still live), then mark this turn stopped.
        await updateCard(message.id, { status: STATUS.SKIPPED });
        await endTurn(state);
        state.stop("skip");
        break;
    }
  } catch ( err ) {
    console.error("NPC Autopilot | Card action failed", err);
    ui.notifications.error(t("NPCAUTOPILOT.Error", { name: tokenDoc.name }));
    await updateCard(message.id, { status: STATUS.HANDBACK });
  }
}

/* -------------------------------------------- */
/*  The GM stepping in                           */
/* -------------------------------------------- */

/**
 * Hook: moveToken(document, movement, operation, user) (Foundry 14).
 * If the token is moved during its turn by anything other than the autopilot, the GM has taken over.
 */
export function onMoveToken(tokenDoc, movement, operation, user) {
  const state = runner.state;
  if ( !state || state.stopped || (tokenDoc.id !== state.tokenDoc.id) ) return;
  if ( isOurMove(state, movement, operation) ) return;
  takeOver(state, "moved");
}

/**
 * Hook: preMoveToken(document, movement, operation) (Foundry 14), fired on the client that starts a move.
 * If the GM grabs the token while our own move is still on its way to the server, Foundry turns the GM's move
 * down and moveToken never fires for it, so we watch for the attempt here too. Never returns false: we don't
 * block the GM's move, we just get out of the way.
 */
export function onPreMoveToken(tokenDoc, movement, operation) {
  const state = runner.state;
  if ( !state || state.stopped || (tokenDoc.id !== state.tokenDoc.id) ) return;
  if ( isOurMove(state, movement, operation) ) return;
  takeOver(state, "moved");
}

/**
 * Is this move one of ours? Ours carry our marker in their options; Foundry 14 also gives each move an id, and a
 * later stage of the same move (after a pause, say) lists the earlier ids in movement.chain. We can't go by user:
 * the autopilot runs on the GM's own client, so the GM dragging the token comes from the same user as our move.
 */
function isOurMove(state, movement, operation) {
  if ( operation?.[MODULE_ID] ) {
    if ( movement?.id ) state.ourMoves.add(movement.id);
    return true;
  }
  return !!movement?.id && (state.ourMoves.has(movement.id) || !!movement.chain?.some(id => state.ourMoves.has(id)));
}

/**
 * Hook: dnd5e.preUseActivity(activity, usageConfig, dialogConfig, messageConfig) (dnd5e 6.1.1).
 * If one of the NPC's activities is used during its turn and it wasn't us, the GM has taken over.
 */
export function onPreUseActivity(activity) {
  const state = runner.state;
  if ( !state || state.stopped || state.executing ) return;
  if ( activity.actor?.uuid !== state.actor?.uuid ) return;
  takeOver(state, "used");
}

function takeOver(state, reason) {
  if ( !state.live ) return;
  state.stop(reason);
  ui.notifications.info(t("NPCAUTOPILOT.TakenOver", { name: state.tokenDoc.name }));
  const card = state.cardId && game.messages.get(state.cardId)?.getFlag(MODULE_ID, FLAGS.CARD);
  if ( card?.status === STATUS.PENDING ) updateCard(state.cardId, { status: STATUS.TAKEN_OVER });
}

/**
 * The toggle was switched off for a scene: stop a turn in progress there straight away.
 * @param {Scene} scene
 */
export function stopOnScene(scene) {
  const state = runner.state;
  if ( !state || state.stopped || (state.tokenDoc.parent !== scene) ) return;
  state.stop("toggle");
  const card = state.cardId && game.messages.get(state.cardId)?.getFlag(MODULE_ID, FLAGS.CARD);
  if ( card?.status === STATUS.PENDING ) updateCard(state.cardId, { status: STATUS.STOPPED });
}
