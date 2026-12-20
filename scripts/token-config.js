/**
 * Per-token settings: the robot button on the Token HUD and the small dialog it opens.
 *
 * Settings live as flags on the TokenDocument (not the Actor), so two goblins from the same stat block can play
 * differently, and copying a configured token copies its settings. Named characters are the exception: when a token
 * is linked to its actor (and "Linked tokens share robot settings" is on), saving also copies the character settings
 * to the actor's prototype token and its other tokens, so the next token placed, on any scene, starts with them.
 */
import { MODULE_ID, MODES, TACTICS, FLAGS, t } from "./constants.js";
import { BRAIN_FLAGS, BRAINS, getBrain, getPersonality } from "./brain.js";
import { PATROL_FLAGS, PATROL_KINDS, ON_SPOT, getPatrol, routeDrawings } from "./patrols.js";
import { listAttacks, listSpells } from "./actions.js";

/* -------------------------------------------- */
/*  Reading the settings                        */
/* -------------------------------------------- */

/**
 * Can the autopilot ever run this token? NPCs that no player owns; and player characters too, but only when the GM
 * has switched on "Autopilot for player characters" (off by default), and then only once the GM sets that token to
 * Confirm or Auto, or presses "Run this turn" in the player options window.
 * @param {TokenDocument} tokenDoc
 * @returns {boolean}
 */
export function isEligible(tokenDoc) {
  const actor = tokenDoc?.actor;
  if ( !actor ) return false;
  if ( isPlayerCharacter(actor) ) return !!game.settings.get(MODULE_ID, "pcAutopilot");
  return actor.type === "npc";
}

/** A player character: a character actor, or anything a player owns (a sidekick, a familiar). */
export function isPlayerCharacter(actor) {
  return (actor?.type === "character") || !!actor?.hasPlayerOwner;
}

/**
 * The token's effective mode. A token that was never configured falls back to the world setting
 * "Default mode for hostile tokens" if it is hostile, and to Off otherwise.
 * @param {TokenDocument} tokenDoc
 * @returns {"off"|"confirm"|"auto"}
 */
export function getMode(tokenDoc) {
  if ( !isEligible(tokenDoc) ) return MODES.OFF;
  const stored = tokenDoc.getFlag(MODULE_ID, FLAGS.MODE);
  if ( stored ) return stored;
  if ( isPlayerCharacter(tokenDoc.actor) ) return MODES.OFF; // Never by default: only if the GM sets it.
  const hostile = tokenDoc.disposition === CONST.TOKEN_DISPOSITIONS.HOSTILE;
  return hostile ? game.settings.get(MODULE_ID, "defaultMode") : MODES.OFF;
}

/**
 * The token's tactics profile, with "auto" worked out (see guessTactics).
 * @param {TokenDocument} tokenDoc
 * @returns {string}
 */
export function getTactics(tokenDoc) {
  const setting = getTacticsSetting(tokenDoc);
  return setting === TACTICS.AUTO ? guessTactics(tokenDoc.actor) : setting;
}

/**
 * What the GM picked in the dialog: a profile, or "auto" (the default).
 * @param {TokenDocument} tokenDoc
 * @returns {string}
 */
export function getTacticsSetting(tokenDoc) {
  return tokenDoc.getFlag(MODULE_ID, FLAGS.TACTICS) ?? TACTICS.AUTO;
}

/**
 * Automatic profile: if its best ranged attack or spell hits at least as hard as its best melee one, Caster for a
 * spellcaster (Mage, Priest) or Archer otherwise (Scouts, Goblins with shortbows); else Brute. Thrown weapons count
 * as melee here: a javelin-thrower is a brawler.
 * @param {Actor5e} actor
 * @returns {string}
 */
function guessTactics(actor) {
  if ( !actor ) return TACTICS.BRUTE;
  const attacks = [...listAttacks(actor), ...listSpells(actor)];
  const best = type => Math.max(0, ...attacks.filter(a => a.type === type).map(a => a.avgDamage));
  // "Melee or ranged" attacks (2024 Arcane Burst) count as ranged too.
  const ranged = Math.max(best("ranged"), ...attacks.filter(a => a.dual).map(a => a.avgDamage));
  if ( !(ranged > 0) || (ranged < best("melee")) ) return TACTICS.BRUTE;
  // A spellcaster: it has spells, or (2024 stat blocks) a feature that casts them.
  const caster = actor.items.some(i => (i.type === "spell")
    || (i.system.activities ?? []).some(a => a.type === "cast"));
  return caster ? TACTICS.CASTER : TACTICS.ARCHER;
}

/* -------------------------------------------- */
/*  Token HUD button                            */
/* -------------------------------------------- */

/**
 * Hook: renderTokenHUD(app, element, context, options).
 * In Foundry 14 the Token HUD is an ApplicationV2; `element` is a plain HTMLElement and the
 * left-hand column of buttons is `.col.left` (see templates/hud/token-hud.hbs in the Foundry install).
 * @param {foundry.applications.hud.TokenHUD} app
 * @param {HTMLElement} element
 */
export function onRenderTokenHUD(app, element) {
  if ( !game.user.isGM ) return;
  const tokenDoc = app.document;
  if ( !isEligible(tokenDoc) ) return;

  const mode = getMode(tokenDoc);
  const button = document.createElement("button");
  button.type = "button";
  button.classList.add("control-icon", "npc-autopilot-hud", `mode-${mode}`);
  if ( mode !== MODES.OFF ) button.classList.add("active");
  const label = `${t("NPCAUTOPILOT.Title")}: ${t(`NPCAUTOPILOT.Mode.${mode}`)}`;
  button.dataset.tooltip = label;
  button.setAttribute("aria-label", label);
  button.innerHTML = `<i class="fa-solid fa-robot" inert></i>`;
  button.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    openTokenSettings(tokenDoc);
  });

  element.querySelector(".col.left")?.append(button);
}

/* -------------------------------------------- */
/*  Settings dialog                             */
/* -------------------------------------------- */

/**
 * Open the Mode / Tactics dialog for a token. If several eligible tokens are selected and this token is one of
 * them, the choice is applied to all of them (handy for setting up a pack of zombies in one go).
 * @param {TokenDocument} tokenDoc
 */
export async function openTokenSettings(tokenDoc) {
  const mode = getMode(tokenDoc);
  const tactics = getTacticsSetting(tokenDoc);

  // Build the two <select> boxes.
  const option = (value, current, label) =>
    `<option value="${value}" ${value === current ? "selected" : ""}>${label}</option>`;
  const modeOptions = Object.values(MODES).map(m => option(m, mode, t(`NPCAUTOPILOT.Mode.${m}`))).join("");
  const tacticOptions = Object.values(TACTICS).map(p => option(p, tactics, t(`NPCAUTOPILOT.Tactics.${p}`))).join("");

  const selected = canvas.tokens.controlled.map(tk => tk.document).filter(isEligible);
  const targets = selected.includes(tokenDoc) ? selected : [tokenDoc];
  const appliesTo = targets.length > 1
    ? `<p class="hint">${t("NPCAUTOPILOT.Dialog.AppliesToMany", { count: targets.length })}</p>` : "";

  // Morale (NPCs only; player characters never flee or surrender on their own): "Fights to the death", and
  // "Surrendered", which the autopilot ticks when it gives up and the GM can clear (or tick by hand).
  const check = (name, flag) => `<input type="checkbox" name="${name}" ${tokenDoc.getFlag(MODULE_ID, flag) ? "checked" : ""}>`;
  const morale = isPlayerCharacter(tokenDoc.actor) ? "" : `
    <div class="form-group">
      <label>${t("NPCAUTOPILOT.Dialog.FightToDeath")}</label>
      ${check("fightToDeath", FLAGS.FIGHT_TO_DEATH)}
    </div>
    <div class="form-group">
      <label>${t("NPCAUTOPILOT.Dialog.FleeAfter")}</label>
      <input type="number" name="fleeAfter" min="0" max="99" step="1" value="${Math.max(0, Number(tokenDoc.getFlag(MODULE_ID, FLAGS.FLEE_AFTER)) || 0)}">
    </div>
    <div class="form-group">
      <label>${t("NPCAUTOPILOT.Dialog.Surrendered")}</label>
      ${check("surrendered", FLAGS.SURRENDERED)}
    </div>
    <p class="hint">${t("NPCAUTOPILOT.Dialog.MoraleHint")}</p>`;

  // The AI brain (brain.js; NPCs only): Rules or AI, and the GM's personality note for the AI.
  const brain = getBrain(tokenDoc);
  const brainBox = isPlayerCharacter(tokenDoc.actor) ? "" : `
    <div class="form-group">
      <label>${t("NPCAUTOPILOT.Dialog.Brain")}</label>
      <select name="brain">${Object.values(BRAINS).map(b => option(b, brain, t(`NPCAUTOPILOT.Brain.${b}`))).join("")}</select>
    </div>
    <div class="form-group stacked">
      <label>${t("NPCAUTOPILOT.Dialog.Personality")}</label>
      <textarea name="personality" rows="2" placeholder="${t("NPCAUTOPILOT.Dialog.PersonalityPlaceholder")}">${foundry.utils.escapeHTML(getPersonality(tokenDoc))}</textarea>
    </div>
    <p class="hint">${t("NPCAUTOPILOT.Dialog.BrainHint")}</p>`;

  // Patrols (patrols.js; NPCs only): what it does out of combat, and what happens when it sees a player character.
  const patrol = getPatrol(tokenDoc);
  const routes = routeDrawings(tokenDoc.parent);
  const route = tokenDoc.getFlag(MODULE_ID, PATROL_FLAGS.ROUTE);
  const onSpot = tokenDoc.getFlag(MODULE_ID, PATROL_FLAGS.ON_SPOT) ?? ON_SPOT.ALARM;
  const kindLabel = { none: "PatrolNone", route: "PatrolRoute", wander: "PatrolWander" };
  const patrolBox = isPlayerCharacter(tokenDoc.actor) ? "" : `
    <div class="form-group">
      <label>${t("NPCAUTOPILOT.Dialog.Patrol")}</label>
      <select name="patrol">${Object.values(PATROL_KINDS).map(k => option(k, patrol, t(`NPCAUTOPILOT.Dialog.${kindLabel[k]}`))).join("")}</select>
    </div>
    <div class="form-group">
      <label>${t("NPCAUTOPILOT.Dialog.Route")}</label>
      ${routes.length
        ? `<select name="patrolRoute">${routes.map(r => option(r.id, route ?? routes[0].id, foundry.utils.escapeHTML(r.label))).join("")}</select>`
        : `<span class="hint">${t("NPCAUTOPILOT.Dialog.NoRoutes")}</span>`}
    </div>
    <div class="form-group">
      <label>${t("NPCAUTOPILOT.Dialog.Radius")}</label>
      <input type="number" name="patrolRadius" min="5" step="5" value="${Number(tokenDoc.getFlag(MODULE_ID, PATROL_FLAGS.RADIUS)) || 30}">
    </div>
    <div class="form-group">
      <label>${t("NPCAUTOPILOT.Dialog.OnSpot")}</label>
      <select name="patrolOnSpot">
        ${option(ON_SPOT.ALARM, onSpot, t("NPCAUTOPILOT.Dialog.OnSpotAlarm"))}
        ${option(ON_SPOT.COMBAT, onSpot, t("NPCAUTOPILOT.Dialog.OnSpotCombat"))}
      </select>
    </div>
    <div class="form-group">
      <label>${t("NPCAUTOPILOT.Dialog.Alerted")}</label>
      ${check("patrolAlerted", PATROL_FLAGS.ALERTED)}
    </div>
    <p class="hint">${t("NPCAUTOPILOT.Dialog.PatrolHint")}</p>`;

  const content = `
    <div class="form-group">
      <label>${t("NPCAUTOPILOT.Dialog.Mode")}</label>
      <select name="mode">${modeOptions}</select>
    </div>
    <p class="hint">${t("NPCAUTOPILOT.Dialog.ModeHint")}</p>
    ${isPlayerCharacter(tokenDoc.actor) ? `<p class="hint">${t("NPCAUTOPILOT.Dialog.PCHint")}</p>` : ""}
    <div class="form-group">
      <label>${t("NPCAUTOPILOT.Dialog.Tactics")}</label>
      <select name="tactics">${tacticOptions}</select>
    </div>
    <p class="hint">${t("NPCAUTOPILOT.Dialog.TacticsHint")}</p>
    ${morale}
    ${brainBox}
    ${patrolBox}
    ${appliesTo}`;

  // DialogV2.input resolves to the form's values, or null if the dialog was closed.
  const data = await foundry.applications.api.DialogV2.input({
    window: { title: `${t("NPCAUTOPILOT.Title")}: ${tokenDoc.name}`, icon: "fa-solid fa-robot" },
    // The dialog is taller than a small window (or the desktop app's browser pane): the class lets the CSS cap its
    // height and scroll its contents, and it opens near the top so the Save button can always be reached.
    classes: ["npca-robot-dialog"],
    position: { top: 20 },
    content,
    ok: { label: t("NPCAUTOPILOT.Dialog.Save"), icon: "fa-solid fa-floppy-disk" }
  });
  if ( !data ) return;

  // One update per token; flags are written under flags["npc-autopilot"].
  const updates = targets.map(doc => {
    const update = {
      _id: doc.id,
      [`flags.${MODULE_ID}.${FLAGS.MODE}`]: data.mode,
      [`flags.${MODULE_ID}.${FLAGS.TACTICS}`]: data.tactics
    };
    if ( morale && !isPlayerCharacter(doc.actor) ) {
      update[`flags.${MODULE_ID}.${FLAGS.FIGHT_TO_DEATH}`] = !!data.fightToDeath;
      update[`flags.${MODULE_ID}.${FLAGS.SURRENDERED}`] = !!data.surrendered;
      update[`flags.${MODULE_ID}.${FLAGS.FLEE_AFTER}`] = Math.max(0, Math.floor(Number(data.fleeAfter) || 0));
    }
    // Brain and Personality describe one character, so with several tokens selected they only go to tokens of the
    // same actor as the one whose robot was clicked (a pack of goblins from one stat block still shares them; Floon
    // and Renaer selected alongside Nihiloor don't get the mind flayer's personality).
    if ( brainBox && !isPlayerCharacter(doc.actor) && (doc.actorId === tokenDoc.actorId) ) {
      update[`flags.${MODULE_ID}.${BRAIN_FLAGS.BRAIN}`] = data.brain;
      update[`flags.${MODULE_ID}.${BRAIN_FLAGS.PERSONALITY}`] = String(data.personality ?? "").trim();
    }
    if ( patrolBox && !isPlayerCharacter(doc.actor) ) {
      update[`flags.${MODULE_ID}.${PATROL_FLAGS.PATROL}`] = data.patrol;
      if ( data.patrolRoute ) update[`flags.${MODULE_ID}.${PATROL_FLAGS.ROUTE}`] = data.patrolRoute;
      update[`flags.${MODULE_ID}.${PATROL_FLAGS.RADIUS}`] = Math.max(5, Number(data.patrolRadius) || 30);
      update[`flags.${MODULE_ID}.${PATROL_FLAGS.ON_SPOT}`] = data.patrolOnSpot;
      update[`flags.${MODULE_ID}.${PATROL_FLAGS.ALERTED}`] = !!data.patrolAlerted;
    }
    return update;
  });
  await tokenDoc.parent.updateEmbeddedDocuments("Token", updates);
  // Only the clicked character's settings travel to its prototype and other scenes: another named character who was
  // merely selected keeps this change on this token alone.
  if ( game.settings.get(MODULE_ID, "shareLinked") ) {
    const same = targets.map((doc, i) => [doc, updates[i]]).filter(([doc]) => doc.actorId === tokenDoc.actorId);
    await shareWithLinkedTokens(same.map(([doc]) => doc), same.map(([, u]) => u));
  }
  if ( canvas.tokens.hud?.rendered ) canvas.tokens.hud.render(); // Refresh so the robot shows its new state.
}

/**
 * The settings that belong to the character rather than to one token on one map. Patrol settings point at a drawing
 * on one scene, and Surrendered is about one fight, so those stay per token.
 */
const SHARED_FLAGS = [FLAGS.MODE, FLAGS.TACTICS, FLAGS.FIGHT_TO_DEATH, FLAGS.FLEE_AFTER, BRAIN_FLAGS.BRAIN,
  BRAIN_FLAGS.PERSONALITY];

/**
 * For each saved token that is linked to its actor (a named character like Renaer Neverember): copy its character
 * settings to the actor's prototype token, so a token placed later (after deleting this one, or on another scene)
 * starts with them, and to the actor's other linked tokens already placed on any scene.
 * @param {TokenDocument[]} docs    The tokens the dialog saved.
 * @param {object[]} updates        The update for each of them, same order (dotted "flags.npc-autopilot.x" keys).
 */
async function shareWithLinkedTokens(docs, updates) {
  const done = new Set(); // One pass per actor, even if two of its tokens were selected.
  for ( const [i, doc] of docs.entries() ) {
    const actor = doc.actorLink ? doc.actor : null;
    if ( !actor || done.has(actor.id) ) continue;
    done.add(actor.id);

    // Only the shared settings this save actually wrote (a player character's dialog has no Brain box, for example).
    const flags = {};
    for ( const key of SHARED_FLAGS ) {
      const path = `flags.${MODULE_ID}.${key}`;
      if ( path in updates[i] ) flags[path] = updates[i][path];
    }
    if ( foundry.utils.isEmpty(flags) ) continue;

    // The prototype token: "prototypeToken.flags.npc-autopilot.mode" and so on.
    const proto = Object.fromEntries(Object.entries(flags).map(([k, v]) => [`prototypeToken.${k}`, v]));
    await actor.update(proto);

    // Its other linked tokens, on every scene (scenes not being viewed included).
    for ( const scene of game.scenes ) {
      const others = scene.tokens.filter(t => t.actorLink && (t.actorId === actor.id) && (t !== doc));
      if ( others.length ) await scene.updateEmbeddedDocuments("Token", others.map(t => ({ _id: t.id, ...flags })));
    }
  }
}
