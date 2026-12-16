/**
 * Action economy (Stage 6): how many actions, bonus actions and reactions each creature in a combat has left this
 * turn. World setting "trackActions", off by default.
 *
 * WHERE IT LIVES
 *   - On the combatant, flag `economy`: what has been used since the creature's own turn last started.
 *       { round, used: {action, bonus, reaction}, extra: {action, bonus, reaction}, attacks }
 *     `round` stamps when that count began. Nothing ever has to reset it: when its turn comes round again the stamp
 *     no longer matches (lastTurnStart below), so the count reads as fresh. That works on every screen at once,
 *     including Player Pilot screens with no map, and nobody has to write anything at the turn change.
 *   - On the actor, flag `perTurn`: how many of each the character gets ({action: 1, bonus: 1, reaction: 1} unless
 *     changed), so it follows the character from one combat to the next.
 *
 * WHAT SPENDS WHAT (onPostUseActivity, on the screen of whoever used it, so only one screen writes)
 *   - An activity with activation "bonus" spends a bonus action; "reaction" spends a reaction.
 *   - "action" on the creature's own turn spends an action. Off its turn it spends its reaction instead: that's an
 *     opportunity attack or a readied action.
 *   - The Attack action covers several attacks. The first weapon attack spends the action and leaves the rest of the
 *     attacks open (Extra Attack: one more; Multiattack: the number of attacks it lists); the next weapon attacks use
 *     those up before another action is spent. Spells are not weapon attacks, even ones with an attack roll.
 *   - Legendary actions, lair actions and anything with no activation cost spend nothing. Neither does a legendary
 *     action the autopilot plays through an ordinary attack (the dragon's Tail).
 *   - Action Surge adds an action this turn; a Haste effect adds one every turn while it lasts.
 */
import { MODULE_ID } from "./constants.js";
import { attacksPerAction, listAttacks, parseMultiattack } from "./actions.js";
import { runner, LegendaryState } from "./executor.js";

export const KINDS = ["action", "bonus", "reaction"];
const FLAG = "economy";
const PER_TURN = "perTurn";

/** Is the counting switched on for this world? */
export function trackingOn() {
  return game.settings.get(MODULE_ID, "trackActions");
}

/* -------------------------------------------- */
/*  Reading                                      */
/* -------------------------------------------- */

/**
 * The round in which this combatant's own turn last started (0 if it hasn't had one yet this combat). A count stamped
 * with any other round is out of date.
 * @param {Combatant} combatant
 * @returns {number}
 */
export function lastTurnStart(combatant) {
  const combat = combatant.combat;
  if ( !combat?.started ) return 0;
  const index = combat.turns.findIndex(c => c.id === combatant.id);
  if ( index < 0 ) return 0;
  // Its place in the order is at or before the current turn: its turn has come this round. Otherwise last round's.
  return (index <= combat.turn) ? combat.round : combat.round - 1;
}

/** How many of each the creature gets per turn (actor flag, default 1 each). */
export function perTurn(actor) {
  const set = actor?.getFlag(MODULE_ID, PER_TURN) ?? {};
  return Object.fromEntries(KINDS.map(k => [k, Number.isFinite(set[k]) ? set[k] : 1]));
}

/** Is the creature under Haste? (Neither dnd5e version flags the extra action, so go by the effect's name.) */
export function isHasted(actor) {
  return !!actor?.appliedEffects?.some(e => /^hast(e|ed|ened)\b/i.test(e.name ?? ""));
}

/**
 * The combatant's count as it stands now: stored, or a fresh one if its turn has started since.
 * @param {Combatant} combatant
 * @returns {{round: number, used: object, extra: object, attacks: number}}
 */
function current(combatant) {
  const stored = combatant.getFlag(MODULE_ID, FLAG);
  const round = lastTurnStart(combatant);
  if ( stored && (stored.round === round) ) return foundry.utils.deepClone(stored);
  const zero = () => Object.fromEntries(KINDS.map(k => [k, 0]));
  return { round, used: zero(), extra: zero(), attacks: 0 };
}

/**
 * What the creature has left this turn, for the pips in the options window and for the reaction pause.
 * @param {Combatant} combatant
 * @returns {{action: {max, used, left}, bonus: {max, used, left}, reaction: {max, used, left}, attacks: number,
 *            hasted: boolean, onTurn: boolean}}
 */
export function readEconomy(combatant) {
  const state = current(combatant);
  const base = perTurn(combatant.actor);
  const hasted = isHasted(combatant.actor);
  const out = { attacks: state.attacks, hasted, onTurn: combatant.combat?.combatant?.id === combatant.id };
  for ( const kind of KINDS ) {
    const max = Math.max(0, base[kind] + state.extra[kind] + ((kind === "action") && hasted ? 1 : 0));
    out[kind] = { max, used: state.used[kind], left: Math.max(0, max - state.used[kind]) };
  }
  return out;
}

/* -------------------------------------------- */
/*  Writing                                      */
/* -------------------------------------------- */

// One write at a time per combatant on this screen: Multiattack and its first attack arrive a moment apart, and the
// second must see what the first wrote.
const queues = new Map();

/**
 * Change a combatant's count. `change(state)` edits the state in place.
 * @param {Combatant} combatant
 * @param {(state: object) => void} change
 * @returns {Promise<void>}
 */
export function changeEconomy(combatant, change) {
  const previous = queues.get(combatant.uuid) ?? Promise.resolve();
  const next = previous.then(async () => {
    const state = current(combatant);
    change(state);
    for ( const kind of KINDS ) state.used[kind] = Math.max(0, state.used[kind]);
    state.attacks = Math.max(0, state.attacks);
    await combatant.setFlag(MODULE_ID, FLAG, state);
  }).catch(err => console.error(`${MODULE_ID} | couldn't update the action count`, err));
  queues.set(combatant.uuid, next);
  return next;
}

/** Spend one of a kind (or give one back with `amount: -1`). */
export function spend(combatant, kind, amount=1) {
  return changeEconomy(combatant, state => {
    state.used[kind] += amount;
    if ( kind === "action" ) state.attacks = 0; // Another action closes the Attack action.
  });
}

/** One more (or fewer) of a kind for this turn only: the + and − buttons. */
export function adjustExtra(combatant, kind, amount) {
  return changeEconomy(combatant, state => { state.extra[kind] += amount; });
}

/** Set how many of each the character gets per turn (the "per turn" boxes). */
export function setPerTurn(actor, values) {
  const next = { ...perTurn(actor) };
  for ( const kind of KINDS ) if ( Number.isFinite(values[kind]) ) next[kind] = Math.max(0, Math.min(9, values[kind]));
  return actor.setFlag(MODULE_ID, PER_TURN, next);
}

/* -------------------------------------------- */
/*  Spending automatically                       */
/* -------------------------------------------- */

/**
 * The combatant for an actor in any started combat (the active combat first). Matching by uuid works for linked
 * actors and for the token's own copy of an unlinked one alike, and needs no map.
 * @param {Actor5e} actor
 * @returns {Combatant|null}
 */
export function combatantForActor(actor) {
  if ( !actor ) return null;
  const combats = game.combats.filter(c => c.started).sort((a, b) => Number(b.active) - Number(a.active));
  for ( const combat of combats ) {
    const found = combat.combatants.find(c => c.actor?.uuid === actor.uuid);
    if ( found ) return found;
  }
  return null;
}

/** Is this a weapon attack (part of the Attack action), not a spell attack? */
function isWeaponAttack(activity) {
  return (activity.type === "attack") && (activity.item?.type !== "spell");
}

/** Is this the Multiattack feature? (The same test as parseMultiattack in actions.js.) */
function isMultiattack(item) {
  return (item?.system.identifier === "multiattack") || /^multiattack\b/i.test(item?.name ?? "");
}

/** How many attacks a creature's Multiattack makes: the longest routine we can read, or 2 if we can't read it. */
function multiattackCount(actor) {
  const routines = parseMultiattack(actor, listAttacks(actor));
  const longest = Math.max(0, ...routines.map(r => r.slots.length));
  return longest || 2;
}

/**
 * Hook: dnd5e.postUseActivity(activity, usageConfig, results) (dnd5e 6.1.1), after an activity has been used and its
 * card posted. Fires only on the screen of whoever used it.
 * @param {Activity} activity
 */
export function onPostUseActivity(activity) {
  if ( !trackingOn() ) return;
  const actor = activity.actor;
  if ( !actor ) return;
  // The autopilot playing this creature's legendary action: legendary actions have their own count (dnd5e's).
  if ( (runner.state instanceof LegendaryState) && (runner.state.actor?.uuid === actor.uuid) ) return;
  const combatant = combatantForActor(actor);
  if ( !combatant?.isOwner ) return;
  const onTurn = combatant.combat.combatant?.id === combatant.id;

  // Action Surge: one more action this turn (its own activation is "special", so it spends nothing).
  if ( onTurn && (activity.item?.system.identifier === "action-surge") ) return adjustExtra(combatant, "action", 1);

  const type = activity.activation?.type;
  if ( type === "reaction" ) return spend(combatant, "reaction");
  if ( type === "bonus" ) return spend(combatant, "bonus");
  if ( type !== "action" ) return;
  if ( !onTurn ) return spend(combatant, "reaction"); // Opportunity attack or readied action.

  return changeEconomy(combatant, state => {
    // A weapon attack while the Attack action still has attacks left: use one of those.
    if ( isWeaponAttack(activity) && (state.attacks > 0) ) {
      state.attacks -= 1;
      return;
    }
    state.used.action += 1;
    if ( isMultiattack(activity.item) ) state.attacks = multiattackCount(actor);
    else if ( isWeaponAttack(activity) ) state.attacks = attacksPerAction(actor) - 1;
    else state.attacks = 0;
  });
}
