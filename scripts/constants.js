/**
 * Shared names used across the module, so every file spells them the same way.
 */

/** The module id from module.json. Also the namespace for settings, flags and keybindings. */
export const MODULE_ID = "npc-autopilot";

/** Per-token modes (stored as a token flag). */
export const MODES = {
  OFF: "off",         // The module does nothing; the GM plays the turn.
  CONFIRM: "confirm", // A GM-only card shows the plan; nothing happens until a button is pressed.
  AUTO: "auto"        // The plan runs straight away; a GM-only card logs what happened.
};

/**
 * Tactics profiles (stored as a token flag). Each one only changes the planner's weights (see PROFILES in
 * planner.js). "auto" (the default) picks Archer for creatures whose best attack is ranged, Brute otherwise.
 */
export const TACTICS = {
  AUTO: "auto",
  BRUTE: "brute",
  SKIRMISHER: "skirmisher",
  ARCHER: "archer",
  CASTER: "caster",
  GUARDIAN: "guardian",
  COWARD: "coward"
};

/** Names of the token flags this module writes: token.getFlag(MODULE_ID, FLAGS.MODE). */
export const FLAGS = {
  MODE: "mode",
  TACTICS: "tactics",
  SCENE_ENABLED: "enabled", // Scene flag: the on/off toggle in the token controls.
  CARD: "card",             // Chat message flag: marks our approval/log cards and holds their state.
  ACTED_ROUND: "actedRound", // Combatant flag: the round the autopilot last took this combatant's turn in.
  FIGHT_TO_DEATH: "fightToDeath", // Token flag: never flees or surrenders (the GM's choice in the robot dialog).
  SURRENDERED: "surrendered",     // Token flag: it gave up. It takes no turns, and nobody's autopilot attacks it.
  FLEE_AFTER: "fleeAfter"         // Token flag: it runs once this many of its side are down, whatever its HP (0 = off).
};

/**
 * Creature types that are mindless when their Intelligence is 5 or less: zombies, skeletons, golems, oozes, shambling
 * plants. They never flee or surrender.
 */
export const MINDLESS_TYPES = ["undead", "construct", "ooze", "plant"];

/** Statuses that mean the creature can't act, so the module leaves its turn to the GM. */
export const CANNOT_ACT = ["dead", "unconscious", "incapacitated", "paralyzed", "petrified", "stunned", "sleeping"];

/** Shorthand for localisation: t("NPCAUTOPILOT.Mode.Off") or t("...", {name: "Bob"}). */
export function t(key, data) {
  return data ? game.i18n.format(key, data) : game.i18n.localize(key);
}

/**
 * The GM whose screen runs the autopilot (NPC turns, patrols, reaction pauses, light). Normally Foundry's active GM,
 * but the world setting "Main GM login" can name one GM user: while that user is connected it always runs it, so a
 * second GM login left in a background tab (where the browser slows its timers right down) can't stall the turns.
 * If the chosen user isn't connected, Foundry's active GM takes over as before.
 * @returns {User|null}
 */
export function runnerGM() {
  let id = "";
  try { id = game.settings.get(MODULE_ID, "mainGM"); } catch ( err ) { /* Not registered yet (very early hooks). */ }
  const main = id ? game.users.get(id) : null;
  if ( main?.active && main.isGM ) return main;
  return game.users.activeGM;
}

/** Is this screen the one that runs the autopilot? Use instead of game.user.isActiveGM everywhere. */
export function isRunnerGM() {
  return !!game.user?.isGM && (runnerGM()?.id === game.user.id);
}

/** Wait a number of milliseconds (used for the pause between steps so the table can follow). */
export function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
