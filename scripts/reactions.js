/**
 * Reaction pause (Stage 6): a chance for the players to react before an autopiloted attack or spell lands.
 * World setting "reactionPause": "off" (default), "attacks", or "all" (attacks and spells).
 *
 * WHEN IT PAUSES
 *   - An attack has hit (after the attack roll, before the damage roll): Shield, a parry, Uncanny Dodge.
 *   - With "all", also just before a spell is cast (before its slot is spent): Counterspell.
 *   Only for creatures the GM runs (not a player character on the autopilot), and only if some player character in
 *   the combat could react: not down, its reaction not used yet (when "Track actions" is on), and with at least one
 *   reaction on its sheet. Without that last check every hit would stop the table for nothing.
 *
 * THE CARD (GM only)
 *   Shows what happened ("Bite hits Randal: 24 vs AC 18") and each character's reactions, with buttons:
 *     Continue      nothing changed; the attack or spell goes ahead.
 *     Blocked       the attack misses (Shield raised the AC, a parry), or the spell is countered and not cast.
 *     Half damage   the hit lands for half (Uncanny Dodge and the like). Attacks only.
 *   The player uses their reaction from their own sheet as usual, and the GM presses the button that matches. If the
 *   turn ends or the GM takes over while the card waits, it goes out of date and the autopilot stops.
 */
import { MODULE_ID, CANNOT_ACT, t, wait } from "./constants.js";
import { trackingOn, readEconomy } from "./economy.js";

const CARD_FLAG = "reactionPause";

/** cardId -> resolve(choice), for cards still waiting on the GM. */
const waiting = new Map();

/**
 * Does the setting cover this kind of pause, for this creature?
 * @param {TurnState} state
 * @param {"hit"|"spell"} kind
 */
function covered(state, kind) {
  const setting = game.settings.get(MODULE_ID, "reactionPause");
  if ( (setting === "off") || ((kind === "spell") && (setting !== "all")) ) return false;
  return !isPC(state.actor); // A player character on the autopilot: its enemies are the GM's to react with.
}

/** A player character: owned by a player, or a character the GM runs (as the options window counts them). */
function isPC(actor) {
  return !!actor && (actor.hasPlayerOwner || (actor.type === "character"));
}

/**
 * The player characters in this combat that could react now, with the reactions on their sheets.
 * @param {TurnState} state
 * @returns {{name: string, options: string[]}[]}
 */
export function whoCanReact(state) {
  const combat = state.combat;
  if ( !combat ) return [];
  const out = [];
  for ( const combatant of combat.combatants ) {
    const actor = combatant.actor;
    if ( !actor || (actor === state.actor) || !isPC(actor) ) continue;
    if ( (Number(actor.system.attributes?.hp?.value) || 0) <= 0 ) continue;
    if ( CANNOT_ACT.some(s => actor.statuses.has(s)) ) continue;
    if ( trackingOn() && (readEconomy(combatant).reaction.left <= 0) ) continue;
    const options = actor.items
      .filter(i => [...(i.system.activities ?? [])].some(a => a.activation?.type === "reaction"))
      .map(i => i.name);
    if ( options.length ) out.push({ name: combatant.token?.name ?? actor.name, options });
  }
  return out;
}

/**
 * Pause if the setting says so and someone could react. Resolves with the GM's choice.
 * @param {TurnState} state
 * @param {object} info
 * @param {"hit"|"spell"} info.kind
 * @param {string} info.name           The attack or spell.
 * @param {string} [info.targetName]
 * @param {number} [info.total]        The attack roll.
 * @param {number} [info.ac]
 * @param {boolean} [info.critical]
 * @param {number} [info.level]        The spell's level (0 for a cantrip).
 * @returns {Promise<"continue"|"blocked"|"half"|"gone">}
 */
export async function pauseForReactions(state, info) {
  if ( !covered(state, info.kind) ) return "continue";
  const who = whoCanReact(state);
  if ( !who.length ) return "continue";

  const message = await ChatMessage.implementation.create({
    content: renderCard(state.tokenDoc, info, who, "pending"),
    speaker: ChatMessage.getSpeaker({ token: state.tokenDoc }),
    whisper: game.users.filter(u => u.isGM).map(u => u.id),
    flags: { [MODULE_ID]: { [CARD_FLAG]: { status: "pending", info, who } } }
  });
  const answer = new Promise(resolve => waiting.set(message.id, resolve));

  // Wait for a button, but let go if the turn ends or the GM takes over meanwhile.
  let choice = null;
  answer.then(c => choice = c);
  while ( !choice ) {
    if ( !state.live ) {
      waiting.delete(message.id);
      await setStatus(message, "gone");
      return "gone";
    }
    await wait(300);
  }
  return choice;
}

/* -------------------------------------------- */
/*  The card                                     */
/* -------------------------------------------- */

function renderCard(tokenDoc, info, who, status) {
  const esc = foundry.utils.escapeHTML;
  const what = (info.kind === "hit") && (info.total === null)
    ? t("NPCAUTOPILOT.Pause.HitAuto", { attack: esc(info.name), target: esc(info.targetName ?? "") })
    : info.kind === "hit"
    ? t(info.critical ? "NPCAUTOPILOT.Pause.HitCrit" : "NPCAUTOPILOT.Pause.Hit", { attack: esc(info.name),
      target: esc(info.targetName ?? ""), total: info.total ?? "—", ac: info.ac ?? "—" })
    : t(info.level ? "NPCAUTOPILOT.Pause.Spell" : "NPCAUTOPILOT.Pause.Cantrip", { spell: esc(info.name), level: info.level });
  const list = who.map(w => `<li><strong>${esc(w.name)}:</strong> ${esc(w.options.join(", "))}</li>`).join("");
  const button = (action, icon) => `<button type="button" data-npca-pause="${action}"><i class="fa-solid ${icon}"></i>
    ${t(`NPCAUTOPILOT.Pause.${action}`)}</button>`;
  const buttons = status === "pending" ? `
    <div class="npca-buttons">
      ${button("continue", "fa-play")}
      ${button("blocked", info.kind === "hit" ? "fa-shield" : "fa-ban")}
      ${info.kind === "hit" ? button("half", "fa-star-half-stroke") : ""}
    </div>` : `<div class="npca-status">${t(`NPCAUTOPILOT.Pause.Status.${status}`)}</div>`;
  return `
    <div class="npc-autopilot-card status-${status}">
      <header><i class="fa-solid fa-robot"></i> <strong>${esc(tokenDoc.name)}</strong>
        <span class="npca-dim">· ${t("NPCAUTOPILOT.Pause.Title")}</span></header>
      <p class="npca-plan">${what}</p>
      <p class="npca-why">${t("NPCAUTOPILOT.Pause.Who")}</p>
      <ul class="npca-pause-list">${list}</ul>
      <p class="npca-dim">${t(info.kind === "hit" ? "NPCAUTOPILOT.Pause.HintHit" : "NPCAUTOPILOT.Pause.HintSpell")}</p>
      ${buttons}
    </div>`;
}

/** Redraw a card with its new status (its buttons go). */
async function setStatus(message, status) {
  const card = message.getFlag(MODULE_ID, CARD_FLAG);
  const tokenDoc = game.scenes.get(message.speaker.scene)?.tokens.get(message.speaker.token)
    ?? { name: message.speaker.alias ?? "" };
  await message.update({
    content: renderCard(tokenDoc, card.info, card.who, status),
    [`flags.${MODULE_ID}.${CARD_FLAG}.status`]: status
  });
}

/**
 * Hook: renderChatMessageHTML(message, html). Wire up a pending card's buttons (GMs only).
 */
export function bindPauseButtons(message, html) {
  const card = message.getFlag(MODULE_ID, CARD_FLAG);
  if ( !card ) return;
  const root = html.querySelector(".npc-autopilot-card");
  if ( !root ) return;
  if ( !game.user.isGM || (card.status !== "pending") || !waiting.has(message.id) ) {
    // A card nobody is waiting on any more (the page was reloaded mid-pause) has nothing to answer.
    root.querySelectorAll(".npca-buttons").forEach(el => el.remove());
    return;
  }
  root.addEventListener("click", event => {
    const button = event.target.closest("button[data-npca-pause]");
    if ( !button ) return;
    event.preventDefault();
    root.querySelectorAll("button[data-npca-pause]").forEach(b => b.disabled = true);
    onPauseButton(message, button.dataset.npcaPause);
  });
}

/**
 * A button on the card: "continue", "blocked" or "half".
 * @param {ChatMessage} message
 * @param {string} choice
 */
export async function onPauseButton(message, choice) {
  const resolve = waiting.get(message.id);
  if ( !resolve ) return;
  waiting.delete(message.id);
  await setStatus(message, choice);
  resolve(choice);
}
