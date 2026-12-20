/**
 * NPC Autopilot: start-up.
 *
 * This file only registers things with Foundry and connects hooks to the code that handles them:
 *   init  -> world settings, the hotkey
 *   hooks -> the toggle button in the token controls, the Token HUD robot, the approval card buttons,
 *            the combat turn hook, and the "GM stepped in" checks.
 */
import { MODULE_ID, MODES, FLAGS, t, isRunnerGM } from "./constants.js";
import { onRenderTokenHUD } from "./token-config.js";
import { bindCardButtons, updateCard, STATUS } from "./approval-card.js";
import { updateAreaPreview, clearAreaPreview } from "./area-preview.js";
import { PlayerOptions, onTurnForOptions, toggleOptions, shareSuggestion } from "./player-options.js";
import {
  isSceneOn, setSceneOn, stopOnScene, onCombatTurnChange, onCardAction, onMoveToken, onPreMoveToken, onPreUseActivity
} from "./turns.js";
import { runner, onPostRollConfiguration, onPauseGame, onSaveMessage, removeConcentrationAreas, onPreRollDamage } from "./executor.js";
import { bindResistButtons, onSaveForResistance } from "./resistance.js";
import { onPostUseActivity, onRollAttack } from "./economy.js";
import { bindPauseButtons, onUsageForPause, onPassForPause } from "./reactions.js";
import { AISettings, warmUp } from "./brain.js";
import { startPatrols, resetPatrols, onPreCreateToken } from "./patrols.js";
import { addLightTools, onPreCreateRegion, onCreateRegion, onDeleteRegion, onSpellMessage, onConcentrationEnds, onWorldTime } from "./light.js";

/* -------------------------------------------- */
/*  init: settings and hotkey                    */
/* -------------------------------------------- */

Hooks.once("init", () => {
  // World settings (Game Settings > Configure Settings > NPC Autopilot). GM-only to change.
  game.settings.register(MODULE_ID, "defaultMode", {
    name: "NPCAUTOPILOT.Settings.DefaultMode.Name",
    hint: "NPCAUTOPILOT.Settings.DefaultMode.Hint",
    scope: "world",
    config: true,
    type: String,
    choices: {
      [MODES.OFF]: "NPCAUTOPILOT.Mode.off",
      [MODES.CONFIRM]: "NPCAUTOPILOT.Mode.confirm",
      [MODES.AUTO]: "NPCAUTOPILOT.Mode.auto"
    },
    default: MODES.OFF
  });

  // Main GM login: which GM user's screen runs the autopilot when more than one GM is connected (constants.js
  // runnerGM). The list is the world's GM and Assistant GM users when the world loads; a new GM user shows after a
  // reload. "" = Foundry's active GM, as before.
  const gmChoices = { "": "NPCAUTOPILOT.Settings.MainGM.Any" };
  for ( const u of game.data.users ?? [] ) {
    if ( u.role >= CONST.USER_ROLES.ASSISTANT ) gmChoices[u._id] = u.name;
  }
  game.settings.register(MODULE_ID, "mainGM", {
    name: "NPCAUTOPILOT.Settings.MainGM.Name",
    hint: "NPCAUTOPILOT.Settings.MainGM.Hint",
    scope: "world",
    config: true,
    type: String,
    choices: gmChoices,
    default: ""
  });

  // Named characters (tokens linked to their actor, like Renaer) keep the same robot settings on every scene: saving
  // the dialog also writes them to the actor's prototype token and to its other placed tokens. On by default.
  game.settings.register(MODULE_ID, "shareLinked", {
    name: "NPCAUTOPILOT.Settings.ShareLinked.Name",
    hint: "NPCAUTOPILOT.Settings.ShareLinked.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, "stepDelay", {
    name: "NPCAUTOPILOT.Settings.StepDelay.Name",
    hint: "NPCAUTOPILOT.Settings.StepDelay.Hint",
    scope: "world",
    config: true,
    type: Number,
    range: { min: 0, max: 3000, step: 100 },
    default: 700
  });

  game.settings.register(MODULE_ID, "logCards", {
    name: "NPCAUTOPILOT.Settings.LogCards.Name",
    hint: "NPCAUTOPILOT.Settings.LogCards.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, "applyDamage", {
    name: "NPCAUTOPILOT.Settings.ApplyDamage.Name",
    hint: "NPCAUTOPILOT.Settings.ApplyDamage.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  // Rules as written, a creature at 0 HP can still be attacked: each hit is a failed death save (two on a critical
  // hit). Many tables would rather monsters leave downed characters alone, so it's off unless the GM turns it on.
  // House rule: every ranged attack against a prone creature has disadvantage, even from 5 ft (rules as written
  // give advantage within 5 ft). Used by the NPCs and the player options alike.
  game.settings.register(MODULE_ID, "proneRangedDisadvantage", {
    name: "NPCAUTOPILOT.Settings.ProneRanged.Name",
    hint: "NPCAUTOPILOT.Settings.ProneRanged.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  // Legendary resistance: when a creature the autopilot plays fails a save, it decides whether to succeed instead
  // (Auto), or a card asks the GM (Confirm). Off by default.
  game.settings.register(MODULE_ID, "legendaryResistance", {
    name: "NPCAUTOPILOT.Settings.LegendaryResistance.Name",
    hint: "NPCAUTOPILOT.Settings.LegendaryResistance.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  // Legendary actions: autopiloted creatures with them take one at the end of other creatures' turns. Off by default:
  // many GMs like to choose these themselves.
  game.settings.register(MODULE_ID, "legendaryActions", {
    name: "NPCAUTOPILOT.Settings.LegendaryActions.Name",
    hint: "NPCAUTOPILOT.Settings.LegendaryActions.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  // Action economy (Stage 6): count each creature's actions, bonus actions and reactions in combat. Off by default:
  // many tables already use another module for this.
  game.settings.register(MODULE_ID, "trackActions", {
    name: "NPCAUTOPILOT.Settings.TrackActions.Name",
    hint: "NPCAUTOPILOT.Settings.TrackActions.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
    onChange: () => PlayerOptions.refresh()
  });

  // Reaction pause (Stage 6): stop before an autopiloted hit or spell lands, so players can use Shield,
  // Counterspell and the like. Off by default.
  game.settings.register(MODULE_ID, "reactionPause", {
    name: "NPCAUTOPILOT.Settings.ReactionPause.Name",
    hint: "NPCAUTOPILOT.Settings.ReactionPause.Hint",
    scope: "world",
    config: true,
    type: String,
    choices: {
      off: "NPCAUTOPILOT.Settings.ReactionPause.Off",
      attacks: "NPCAUTOPILOT.Settings.ReactionPause.Attacks",
      all: "NPCAUTOPILOT.Settings.ReactionPause.All"
    },
    default: "off"
  });

  // AI brain (Stage 7): any server that speaks the OpenAI chat format (LiteLLM, OpenAI, OpenRouter, Ollama...).
  // The address, model and timeout are world settings, changed from a GM-only menu (brain.js AISettings). The key is
  // a "client" setting: it stays in the GM's own browser, so players never receive it with the world's settings.
  game.settings.registerMenu(MODULE_ID, "aiMenu", {
    name: "NPCAUTOPILOT.AI.MenuName",
    label: "NPCAUTOPILOT.AI.MenuLabel",
    hint: "NPCAUTOPILOT.AI.MenuHintShort",
    icon: "fa-solid fa-brain",
    type: AISettings,
    restricted: true
  });
  game.settings.register(MODULE_ID, "aiUrl", { scope: "world", config: false, type: String, default: "" });
  game.settings.register(MODULE_ID, "aiModel", { scope: "world", config: false, type: String, default: "" });
  game.settings.register(MODULE_ID, "aiTimeout", { scope: "world", config: false, type: Number, default: 10 });
  game.settings.register(MODULE_ID, "aiKey", { scope: "client", config: false, type: String, default: "" });
  // A Cloudflare Access service token for a server behind Cloudflare Access (brain.js, authHeaders). Browser only.
  game.settings.register(MODULE_ID, "aiAccessId", { scope: "client", config: false, type: String, default: "" });
  game.settings.register(MODULE_ID, "aiAccessSecret", { scope: "client", config: false, type: String, default: "" });
  // The creature says the AI's line out loud (an in-character chat message everyone sees). Off by default.
  game.settings.register(MODULE_ID, "aiSpeak", {
    name: "NPCAUTOPILOT.Settings.AISpeak.Name",
    hint: "NPCAUTOPILOT.Settings.AISpeak.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  // Patrols (patrols.js): out of combat, NPCs walk a route or wander, and react when they see a player character.
  // Off by default. The rest are tuning, with sensible defaults.
  const patrolSetting = (key, type, def, extra={}) => game.settings.register(MODULE_ID, key, {
    name: `NPCAUTOPILOT.Settings.${key}.Name`, hint: `NPCAUTOPILOT.Settings.${key}.Hint`,
    scope: "world", config: true, type, default: def, ...extra
  });
  patrolSetting("patrols", Boolean, false);
  patrolSetting("patrolInterval", Number, 2, { range: { min: 0.5, max: 10, step: 0.5 }, onChange: () => startPatrols() });
  patrolSetting("patrolStep", Number, 10, { range: { min: 5, max: 30, step: 5 } });
  patrolSetting("patrolWake", Number, 120, { range: { min: 30, max: 600, step: 10 } });
  patrolSetting("patrolSight", Number, 60, { range: { min: 10, max: 300, step: 5 } });
  patrolSetting("patrolJoin", Number, 60, { range: { min: 0, max: 300, step: 5 } });
  patrolSetting("patrolPause", Boolean, true);

  // Light (light.js). The zone buttons are always there for the GM; these decide what the module does with light.
  patrolSetting("lightRules", Boolean, true);
  patrolSetting("lightSpellsOn", Boolean, true);
  patrolSetting("lightSpells", String, "");

  // Morale: a creature that wants to flee but can't get away gives up instead of fighting on. Off by default: some
  // tables never want monsters to surrender.
  game.settings.register(MODULE_ID, "surrender", {
    name: "NPCAUTOPILOT.Settings.Surrender.Name",
    hint: "NPCAUTOPILOT.Settings.Surrender.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  game.settings.register(MODULE_ID, "attackDowned", {
    name: "NPCAUTOPILOT.Settings.AttackDowned.Name",
    hint: "NPCAUTOPILOT.Settings.AttackDowned.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  // Save spells aimed at a creature no player owns (an allied NPC, say): roll its save straight away. Off by
  // default: a character whose player isn't logged in has no player owner online, and the GM may want to roll
  // that save by hand (manual dice) for them. Players' saves are never rolled by the module either way.
  game.settings.register(MODULE_ID, "rollGMSaves", {
    name: "NPCAUTOPILOT.Settings.RollGMSaves.Name",
    hint: "NPCAUTOPILOT.Settings.RollGMSaves.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false
  });

  // Player options (Stage 4): the "what can I do" window at the start of a player character's turn.
  game.settings.register(MODULE_ID, "playerOptions", {
    name: "NPCAUTOPILOT.Settings.PlayerOptions.Name",
    hint: "NPCAUTOPILOT.Settings.PlayerOptions.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true,
    onChange: on => { if ( !on ) PlayerOptions.current?.close(); }
  });

  // Autopilot for player characters (GM opt-in, off by default): lets the GM set a PC's token to Confirm or Auto
  // like an NPC, and adds "Run this turn" to the player options window. For absent players and GM-run characters.
  game.settings.register(MODULE_ID, "pcAutopilot", {
    name: "NPCAUTOPILOT.Settings.PCAutopilot.Name",
    hint: "NPCAUTOPILOT.Settings.PCAutopilot.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: false,
    onChange: () => { PlayerOptions.refresh(); if ( canvas.tokens?.hud?.rendered ) canvas.tokens.hud.render(); }
  });

  // Player options: show the turn the NPC planner would take for the character (off, GM only, or everyone).
  game.settings.register(MODULE_ID, "playerPlan", {
    name: "NPCAUTOPILOT.Settings.PlayerPlan.Name",
    hint: "NPCAUTOPILOT.Settings.PlayerPlan.Hint",
    scope: "world",
    config: true,
    type: String,
    choices: {
      off: "NPCAUTOPILOT.Settings.PlayerPlan.Off",
      gm: "NPCAUTOPILOT.Settings.PlayerPlan.GM",
      all: "NPCAUTOPILOT.Settings.PlayerPlan.All"
    },
    default: "off",
    onChange: () => PlayerOptions.refresh()
  });

  // Roll recharge (Recharge 5-6) at the start of an autopiloted NPC's turn, when dnd5e's own Auto Recharge is off.
  game.settings.register(MODULE_ID, "rollRecharge", {
    name: "NPCAUTOPILOT.Settings.RollRecharge.Name",
    hint: "NPCAUTOPILOT.Settings.RollRecharge.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, "digitalDice", {
    name: "NPCAUTOPILOT.Settings.DigitalDice.Name",
    hint: "NPCAUTOPILOT.Settings.DigitalDice.Hint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  // Hotkey: Ctrl+Alt+N toggles the autopilot for the scene on screen. Rebindable in Configure Controls.
  // Keybindings must be registered during init (Foundry throws if you try later).
  game.keybindings.register(MODULE_ID, "toggle", {
    name: "NPCAUTOPILOT.Keybinding.Name",
    hint: "NPCAUTOPILOT.Keybinding.Hint",
    editable: [{ key: "KeyN", modifiers: ["Control", "Alt"] }],
    restricted: true, // GM only.
    onDown: () => {
      if ( canvas.scene ) setSceneOn(canvas.scene, !isSceneOn(canvas.scene));
      return true;
    }
  });
});

// Hotkey: Ctrl+Alt+O opens (or closes) the player options window. Everyone can use it.
Hooks.once("init", () => {
  game.keybindings.register(MODULE_ID, "playerOptions", {
    name: "NPCAUTOPILOT.Options.KeyName",
    hint: "NPCAUTOPILOT.Options.KeyHint",
    editable: [{ key: "KeyO", modifiers: ["Control", "Alt"] }],
    onDown: () => {
      if ( game.settings.get(MODULE_ID, "playerOptions") ) toggleOptions();
      return true;
    }
  });
});

Hooks.once("ready", () => {
  if ( game.system.id !== "dnd5e" ) ui.notifications.error(t("NPCAUTOPILOT.WrongSystem"));
});

/* -------------------------------------------- */
/*  On/off toggle in the left-hand token controls */
/* -------------------------------------------- */

/**
 * Hook: getSceneControlButtons(controls). In Foundry 14 `controls` is an object keyed by control name, and each
 * control's `tools` is an object keyed by tool name. A tool with `toggle: true` lights up while `active`.
 */
Hooks.on("getSceneControlButtons", addLightTools); // Bright / Dim / Darkness / Whole map, in the Lighting controls.
Hooks.on("getSceneControlButtons", controls => {
  const tokens = controls.tokens;
  if ( !tokens ) return;
  tokens.tools.npcAutopilot = {
    name: "npcAutopilot",
    order: Object.keys(tokens.tools).length,
    title: "NPCAUTOPILOT.Toggle.Title",
    icon: "fa-solid fa-robot",
    toggle: true,
    active: isSceneOn(canvas.scene),
    visible: game.user.isGM,
    onChange: (event, active) => {
      if ( active !== isSceneOn(canvas.scene) ) setSceneOn(canvas.scene, active);
    }
  };
  // Player options: a plain button (for players too) that opens or closes the window.
  if ( game.settings.get(MODULE_ID, "playerOptions") ) tokens.tools.npcaOptions = {
    name: "npcaOptions",
    order: Object.keys(tokens.tools).length,
    title: "NPCAUTOPILOT.Options.Button",
    icon: "fa-solid fa-list-check",
    button: true,
    onChange: () => toggleOptions()
  };
});

/**
 * When the scene flag changes (button, hotkey, or another GM), redraw the controls so the button shows the right
 * state, and if it was switched off, stop a turn in progress at once.
 */
Hooks.on("updateScene", (scene, changes) => {
  const flagPath = `flags.${MODULE_ID}.${FLAGS.SCENE_ENABLED}`;
  if ( !foundry.utils.hasProperty(changes, flagPath) ) return;
  if ( scene === canvas.scene ) ui.controls.render({ reset: true });
  if ( !isSceneOn(scene) && isRunnerGM() ) stopOnScene(scene);
});

/* -------------------------------------------- */
/*  Token HUD, approval cards                    */
/* -------------------------------------------- */

Hooks.on("renderTokenHUD", onRenderTokenHUD);

Hooks.on("renderChatMessageHTML", (message, html) => {
  bindCardButtons(message, html, onCardAction);
  updateAreaPreview(message); // Area plans: show the template on the canvas while the card waits.
  bindPauseButtons(message, html);  // Reaction pause: Continue / Blocked / Half damage.
  bindResistButtons(message, html); // Legendary resistance cards (resistance.js).
});
Hooks.on("canvasTearDown", clearAreaPreview); // Changing scene: the preview belongs to the old canvas.

/* -------------------------------------------- */
/*  Combat                                       */
/* -------------------------------------------- */

Hooks.on("combatTurnChange", onCombatTurnChange);
Hooks.on("combatTurnChange", onTurnForOptions); // Player options: every client decides for itself.
// Keep an open options window up to date: tokens moving (reach, range, movement left), the character's sheet
// changing (items, uses, HP), or the turn's movement history being cleared.
for ( const hook of ["createToken", "deleteToken", "updateActor", "createItem", "updateItem", "deleteItem",
  "updateCombat", "createActiveEffect", "deleteActiveEffect"] ) {
  Hooks.on(hook, () => { PlayerOptions.refresh(); shareSuggestion(); });
}
// A moving token: once now, and again when it has finished sliding into place (reach and sight are worked out from
// where the token is drawn, so a redraw part-way through the animation would be out of date).
Hooks.on("updateToken", tokenDoc => {
  PlayerOptions.refresh();
  tokenDoc.object?.movementAnimationPromise?.then(() => { PlayerOptions.refresh(); shareSuggestion(); });
});
// Screens without the map show the suggested turn the GM's screen shares (player-options.js shareSuggestion).
Hooks.on("combatTurnChange", () => shareSuggestion());
// Reaction pause (reactions.js): a player who could react gets their options window opened at the reaction.
Hooks.on("updateCombat", (combat, changes) => {
  const pause = foundry.utils.getProperty(changes, `flags.${MODULE_ID}.reactionPause`);
  if ( !pause?.cardId || game.user.isGM || !game.settings.get(MODULE_ID, "playerOptions") ) return;
  for ( const entry of pause.who ?? [] ) {
    const actor = fromUuidSync(entry.actorUuid);
    const tokenDoc = combat.combatants.find(c => c.tokenId === entry.tokenId)?.token;
    if ( actor?.isOwner && tokenDoc ) return PlayerOptions.show(tokenDoc, { auto: true });
  }
});
Hooks.on("updateCombatant", (combatant, changes) => {
  if ( foundry.utils.hasProperty(changes, `flags.${MODULE_ID}.suggestion`)
    || foundry.utils.hasProperty(changes, `flags.${MODULE_ID}.economy`) ) PlayerOptions.refresh();
});

// Combat ended or deleted: let go of the turn in progress.
Hooks.on("deleteCombat", combat => {
  if ( runner.state?.combatId === combat.id ) runner.state.stop("turn");
  // Any card still waiting on a button belongs to a combat that no longer exists: mark it out of date so its
  // buttons go away. Only the active GM writes, so two GMs don't both update the same messages.
  if ( !isRunnerGM() ) return;
  for ( const message of game.messages ) {
    const card = message.getFlag(MODULE_ID, FLAGS.CARD);
    if ( [STATUS.PENDING, STATUS.WAITING].includes(card?.status) && (card.plan?.combatId === combat.id) ) {
      updateCard(message.id, { status: STATUS.STALE });
    }
  }
});

// The GM stepping in during an NPC's turn.
Hooks.on("preMoveToken", onPreMoveToken); // The GM's attempt, even one Foundry turns down mid-move.
Hooks.on("moveToken", onMoveToken);
Hooks.on("pauseGame", onPauseGame);       // Pausing the game pauses an autopilot move under way.
Hooks.on("dnd5e.preUseActivity", onPreUseActivity);
Hooks.on("dnd5e.postUseActivity", onPostUseActivity); // Spend the action, bonus action or reaction it took.
Hooks.on("dnd5e.rollAttack", onRollAttack); // Weapon attacks are counted when rolled (pressing one and backing out is free).

// Save spells: the target's saving throw arriving in chat (from the spell card, a sheet, or a roll request).
// A legendary creature's failed save: use legendary resistance? (resistance.js; the saves the autopilot is waiting on
// are handled inside onSaveMessage.)
Hooks.on("createChatMessage", message => onSaveForResistance(message, onSaveMessage(message)));
Hooks.on("createChatMessage", onUsageForPause); // A reaction the pause card lists was used: mark it on the card.
Hooks.on("updateCombatant", onPassForPause); // A player pressed "Don't react" in their options window.
Hooks.on("combatStart", warmUp); // An AI-brain creature in the fight: load the model now (brain.js).
Hooks.once("ready", startPatrols); // The patrol clock (patrols.js). Only the active GM's ticks do anything.
Hooks.on("canvasReady", resetPatrols); // A new scene: forget where the old scene's patrols were heading.
Hooks.on("preCreateToken", onPreCreateToken); // A copied patrol starts un-alerted.
Hooks.on("preCreateRegion", onPreCreateRegion); // The GM drew a region after pressing a light button: a light zone.
Hooks.on("createRegion", onCreateRegion);       // A spell's area: Darkness, Daylight and the GM's light spells.
Hooks.on("deleteRegion", onDeleteRegion);       // ...and its light goes with it.
Hooks.on("createChatMessage", onSpellMessage);  // A light spell with no area (Light on an object).
Hooks.on("deleteActiveEffect", onConcentrationEnds); // Concentration ended: its spell's light or darkness goes.
Hooks.on("updateWorldTime", onWorldTime);       // Spell lights go out when their duration has passed.
Hooks.on("deleteActiveEffect", removeConcentrationAreas); // Concentration ends: its lasting areas go too.
Hooks.on("dnd5e.preRollDamageV2", onPreRollDamage);       // No second damage roll from other modules mid-use.

// "Roll NPC dice digitally": the autopilot's own rolls skip manual dice entry.
Hooks.on("dnd5e.postRollConfiguration", onPostRollConfiguration);
