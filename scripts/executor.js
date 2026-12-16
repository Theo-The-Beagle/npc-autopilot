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
import { MODULE_ID, t, wait } from "./constants.js";
import { buildPlan, distanceBetween } from "./planner.js";
import { isDowned } from "./snapshot.js";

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
    this.saveWait = null;   // While waiting for a target's saving throw: what we're waiting for (see waitForSave).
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
  const result = { moved: 0, attacks: [], stoodUp: false, disengaged: null, fleeAction: null, stopped: null, note: null };
  const delay = game.settings.get(MODULE_ID, "stepDelay");
  const tokenDoc = state.tokenDoc;
  const combat = state.combat;
  const stopped = () => ({ ...result, stopped: state.stopReason ?? "turn" });

  await waitWhilePaused(state);
  if ( !state.live ) return stopped();

  // ---- 0. Stand up, Disengage / Dash ---------------------------------------------------------------------------
  // Prone: standing up costs half its speed (the planner already took that off) and ends the condition.
  if ( plan.standUp && tokenDoc.actor.statuses.has("prone") ) {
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
  if ( (plan.kind === "flee") && (plan.fleeAction !== "bonus") ) {
    // Disengage and Dash are actions every creature has, with no item on the sheet: a short chat line says so.
    await announce(tokenDoc, plan.fleeAction === "dash" ? "NPCAUTOPILOT.Chat.Dash" : "NPCAUTOPILOT.Chat.Disengage");
    result.fleeAction = plan.fleeAction;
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
  if ( plan.kind !== "attack" ) return result;

  // ---- 2. Re-check from where it actually ended up ----------------------------------------------------------
  // Terrain or a blocking creature may have stopped it short. Plan again against the same target, attacking only
  // from this spot, to see whether it can still attack and with what.
  let now = buildPlan(tokenDoc, combat, { targetId: plan.targetId, stayPut: true });
  if ( now.kind !== "attack" ) return { ...result, note: "NPCAUTOPILOT.Log.FellShort" };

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
        const next = buildPlan(tokenDoc, combat, { stayPut: true });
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
  const usage = await useActivity.use(usageConfig, { configure: false }, {});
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
  await step(state, delay);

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
    const outcome = await waitForSave(state, targetDoc, { ...entry.save, origin: usage.message?.id ?? null,
      activity: useActivity, attackName: attack.name, entry });
    entry.save.outcome = outcome?.result ?? null;   // "failed", "saved" or null (no answer)
    entry.save.total = outcome?.total ?? null;      // the save's roll total, when there was a roll
    entry.save.by = outcome?.by ?? null;            // "roll" (a real save roll) or "gm" (a card button)
    if ( !outcome ) return { ...entry, hit: false, note: "NPCAUTOPILOT.Log.SaveNoAnswer",
      ...(state.live ? {} : { stopped: state.stopReason ?? "turn" }) };
    multiplier = outcome.result === "failed" ? 1 : (entry.save.onSave === "half" ? 0.5 : 0);
    if ( !multiplier ) {
      entry.hit = false;
      entry.damage = 0;
      return entry;
    }
  }

  // ---- Apply damage ---------------------------------------------------------------------------------------------
  // Same as dnd5e's ChatMessage5e#applyChatCardDamage: merge the rolls by damage type, then
  // Actor5e#applyDamage(damages, options) works out resistances, immunities and temp HP.
  const damages = dnd5e.dice.aggregateDamageRolls(rolled, { respectProperties: true }).map(r => ({
    value: Math.max(0, r.total) * (r.options.type in CONFIG.DND5E.healingTypes ? -1 : 1),
    type: r.options.type,
    properties: new Set(r.options.properties ?? [])
  }));
  // Half damage is rounded down (dnd5e's own "half" button does the same, with a multiplier of 0.5).
  entry.damage = Math.floor(damages.reduce((sum, d) => sum + Math.max(0, d.value), 0) * multiplier);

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
  return entry;
}

/* -------------------------------------------- */
/*  Waiting for a saving throw                   */
/* -------------------------------------------- */

/**
 * Wait for the target of a save spell to roll its saving throw, and say how it went.
 *
 * - A creature a player owns: the player rolls, however they like: the "Dexterity save" button on the spell's chat
 *   card, their character sheet, or a roll request from the GM (Flash Rolls and the like). The autopilot never
 *   rolls it for them; it just watches chat for that creature's save of the right ability (onSaveMessage).
 * - A creature no player owns (the GM's own NPC): rolled straight away if the "Roll saves for the GM's creatures"
 *   setting is on; otherwise the GM rolls it like any other save.
 * - Either way the GM can settle it from the approval card ("Failed" / "Saved") without waiting.
 * Waiting holds the turn: nothing else happens until there's an answer. It gives up (null) if the turn moves on or
 * the GM takes over.
 * @param {TurnState} state
 * @param {TokenDocument} targetDoc
 * @param {object} info   {ability, dc, onSave, origin, activity, attackName, entry}
 * @returns {Promise<{result: "failed"|"saved", total: number|null, by: "roll"|"gm"}|null>}
 */
export async function waitForSave(state, targetDoc, info) {
  const actor = targetDoc.actor;
  if ( !actor ) return null;
  const wait = { tokenId: targetDoc.id, actorId: actor.id, ability: info.ability, dc: info.dc, since: Date.now(),
    resolve: null };
  const promise = new Promise(resolve => wait.resolve = resolve);
  state.saveWait = wait;

  // Ends the wait early if the turn moves on or is stopped (checked twice a second).
  const watchdog = setInterval(() => { if ( !state.live ) settleSave(state, null); }, 500);

  try {
    if ( !actor.hasPlayerOwner && game.settings.get(MODULE_ID, "rollGMSaves") ) {
      // The GM's own creature: roll its save now, exactly as the spell card's save button would.
      // Actor5e#rollSavingThrow(config, dialog, message); system.origin links the roll to the spell's card.
      const speaker = ChatMessage.getSpeaker({ actor, token: targetDoc });
      const system = { ...(info.activity?.messageSources ?? {}) };
      if ( info.origin ) system.origin = info.origin;
      // It's the autopilot's roll, so "Roll NPC dice digitally" covers it too (onPostRollConfiguration).
      state.digitalSave = actor.uuid;
      let rolls;
      try {
        rolls = await actor.rollSavingThrow({ ability: info.ability, target: info.dc }, { configure: false },
          { data: { speaker, system } });
      } finally {
        state.digitalSave = null;
      }
      // onSaveMessage normally catches it; this is a fallback in case the message didn't go through.
      const roll = rolls?.[0];
      if ( roll && state.saveWait === wait ) settleSave(state, { result: roll.total >= info.dc ? "saved" : "failed",
        total: roll.total, by: "roll" });
    } else if ( state.onWaiting ) {
      // Show "waiting for Bob's Dexterity save" (with the GM's buttons) on the approval card.
      await state.onWaiting({ target: targetDoc.name, ability: info.ability, dc: info.dc, onSave: info.onSave,
        attackName: info.attackName });
    }
    return await promise;
  } finally {
    clearInterval(watchdog);
    if ( state.saveWait === wait ) state.saveWait = null;
  }
}

/**
 * Finish the wait with an answer (or null for none). Safe to call more than once: only the first answer counts.
 * @param {TurnState} state
 * @param {{result: "failed"|"saved", total: number|null, by: "roll"|"gm"}|null} outcome
 */
export function settleSave(state, outcome) {
  const wait = state?.saveWait;
  if ( !wait ) return false;
  state.saveWait = null;
  wait.resolve(outcome);
  return true;
}

/**
 * Hook: createChatMessage(message). If the autopilot is waiting for a saving throw, is this it?
 * A dnd5e 6.1.1 save message has type "save", system.ability (the ability rolled) and the speaker of the creature
 * that rolled. We match the creature (by token, or by actor for a linked character) and the ability; whether it
 * came from the spell card or anywhere else doesn't matter. Success is the roll's total against the spell's DC.
 * @param {ChatMessage} message
 */
export function onSaveMessage(message) {
  if ( !game.user.isActiveGM ) return;
  const state = runner.state;
  const wait = state?.saveWait;
  if ( !wait || (message.type !== "save") ) return;
  if ( message.system?.ability !== wait.ability ) return;
  const speaker = message.speaker ?? {};
  const same = (speaker.token === wait.tokenId) || (!speaker.token && (speaker.actor === wait.actorId))
    || ((speaker.actor === wait.actorId) && (game.actors.get(wait.actorId)?.prototypeToken?.actorLink));
  if ( !same ) return;
  if ( (message.timestamp ?? Date.now()) < wait.since - 1000 ) return; // An old save, not this one.
  const roll = message.rolls?.[0];
  if ( !roll ) return;
  settleSave(state, { result: roll.total >= wait.dc ? "saved" : "failed", total: roll.total, by: "roll" });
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
  if ( state.live ) await state.combat.nextTurn();
}
