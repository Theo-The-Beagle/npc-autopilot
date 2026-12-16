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
 * Tactics profiles (stored as a token flag).
 * Stage 1 only plays melee, so every profile currently picks the nearest enemy it can reach and hits it with its
 * best single melee attack. Stage 2 gives each profile its own weights (see planner.js).
 */
export const TACTICS = {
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
  ACTED_ROUND: "actedRound" // Combatant flag: the round the autopilot last took this combatant's turn in.
};

/** Statuses that mean the creature can't act, so the module leaves its turn to the GM. */
export const CANNOT_ACT = ["dead", "unconscious", "incapacitated", "paralyzed", "petrified", "stunned", "sleeping"];

/** Shorthand for localisation: t("NPCAUTOPILOT.Mode.Off") or t("...", {name: "Bob"}). */
export function t(key, data) {
  return data ? game.i18n.format(key, data) : game.i18n.localize(key);
}

/** Wait a number of milliseconds (used for the pause between steps so the table can follow). */
export function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
