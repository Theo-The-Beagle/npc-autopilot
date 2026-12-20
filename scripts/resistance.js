/**
 * Legendary resistance (Stage 5): "If the dragon fails a saving throw, it can choose to succeed instead."
 *
 * dnd5e 6.1.1 already does the bookkeeping: an NPC's failed save card has a Resist button, and
 * NPCData#resistSave(message) spends one use (system.resources.legres) and marks the save message `resisted`,
 * which makes it count as a success. What it doesn't do is decide. With the world setting "Legendary resistance" on,
 * when a creature the autopilot plays (Confirm or Auto, on a scene where it's switched on) fails a save:
 *
 *   Auto:    it judges what failing would cost (judgeSave) and resists or not, and says so in chat.
 *   Confirm: a card (GMs only) gives its advice, with Resist / Accept the failure buttons.
 *   A save it can't read (rolled from the sheet, with no spell or feature behind it) always gets the card.
 *
 * The autopilot's own save waits (executor.js onSaveMessage) hold until this is decided, so a resisted save counts
 * as saved there too.
 */
import { MODULE_ID, MODES, FLAGS, t, isRunnerGM } from "./constants.js";
import { isEligible, getMode } from "./token-config.js";
import { averageOf } from "./actions.js";

/** Message flag holding a resistance card's state: {saveId, tokenId, status, advice}. */
const CARD_FLAG = "resist";

/** Decisions waiting on a card's button: card message id -> resolve(resisted: boolean). (This client only.) */
const waiting = new Map();

/**
 * Is this save one the autopilot should decide about? Only on the active GM's client.
 * @param {ChatMessage} message   A new chat message.
 * @returns {{actor: Actor5e, tokenDoc: TokenDocument, mode: string}|null}
 */
export function resistanceCandidate(message) {
  if ( !isRunnerGM() || (message.type !== "save") ) return null;
  if ( !game.settings.get(MODULE_ID, "legendaryResistance") ) return null;
  const system = message.system;
  if ( (system?.type === "death") || system?.resisted || !system?.canResist ) return null; // canResist: failed, uses left.
  const tokenDoc = message.getAssociatedToken?.() ?? null;
  const actor = message.getAssociatedActor?.() ?? tokenDoc?.actor;
  if ( !tokenDoc || !actor || !isEligible(tokenDoc) ) return null;
  if ( !tokenDoc.parent?.getFlag(MODULE_ID, FLAGS.SCENE_ENABLED) ) return null;
  const mode = getMode(tokenDoc);
  if ( mode === MODES.OFF ) return null;
  return { actor, tokenDoc, mode };
}

/**
 * Decide, and resist if that's the answer. Resolves once it's settled (straight away in Auto mode; when the GM
 * presses a button on the card otherwise).
 * @param {ChatMessage} message   The failed save.
 * @param {{actor: Actor5e, tokenDoc: TokenDocument, mode: string}} candidate
 * @returns {Promise<boolean>}    Whether it resisted (the save now counts as a success).
 */
export async function decideResistance(message, { actor, tokenDoc, mode }) {
  const advice = judgeSave(message, actor);
  if ( (mode === MODES.AUTO) && (advice.use !== null) ) {
    if ( advice.use ) return resist(message, tokenDoc, advice);
    return false;
  }
  // Confirm, or a save it can't read: ask.
  const card = await ChatMessage.implementation.create({
    content: renderCard(tokenDoc, actor, advice, "pending"),
    speaker: { alias: t("NPCAUTOPILOT.Title") },
    whisper: game.users.filter(u => u.isGM).map(u => u.id),
    flags: { [MODULE_ID]: { [CARD_FLAG]: { saveId: message.id, tokenId: tokenDoc.id, sceneId: tokenDoc.parent.id,
      status: "pending", advice } } }
  });
  return new Promise(resolve => waiting.set(card.id, resolve));
}

/**
 * What would failing this save cost it? The save message names the activity behind it (system.activity.uuid).
 *  - a concentration save: resist while it has two or more uses left (keeping a spell going is worth one);
 *  - an effect or condition (the activity applies effects, or does no damage: Hold Monster, Banishment): resist;
 *  - damage only: resist if failing would drop it to 0 HP and saving wouldn't, or, with two or more uses left, if
 *    saving spares it at least a quarter of its current HP. Otherwise keep the use for something worse.
 * @returns {{use: boolean|null, key: string, data: object}}   use null: can't tell (the GM decides).
 */
export function judgeSave(message, actor) {
  const left = Number(actor.system.resources?.legres?.value) || 0;
  const hp = Number(actor.system.attributes?.hp?.value) || 0;
  const system = message.system;
  if ( system.type === "concentration" ) {
    return left >= 2 ? { use: true, key: "NPCAUTOPILOT.Resist.WhyConcentration", data: {} }
      : { use: false, key: "NPCAUTOPILOT.Resist.WhyLastConcentration", data: {} };
  }
  const activity = system.activity?.uuid ? fromUuidSync(system.activity.uuid) : null;
  const source = activity?.item?.name ?? system.item?.name ?? "";
  if ( !activity ) return { use: null, key: "NPCAUTOPILOT.Resist.WhyUnknown", data: {} };

  const parts = activity.damage?.parts ?? [];
  if ( activity.effects?.length || !parts.length ) {
    return { use: true, key: "NPCAUTOPILOT.Resist.WhyEffect", data: { source } };
  }
  const full = (activity.labels?.damage ?? []).reduce((sum, d) => sum + averageOf(d.formula), 0)
    || parts.reduce((sum, p) => sum + averageOf(p.formula), 0);
  const onSave = activity.damage?.onSave ?? "half";
  const onSuccess = onSave === "full" ? full : (onSave === "half" ? full / 2 : 0);
  const spared = Math.round(full - onSuccess);
  const data = { source, spared, full: Math.round(full), hp };
  if ( !spared ) return { use: false, key: "NPCAUTOPILOT.Resist.WhyNoGain", data };
  if ( (full >= hp) && (onSuccess < hp) ) return { use: true, key: "NPCAUTOPILOT.Resist.WhyLethal", data };
  if ( (left >= 2) && (spared >= hp / 4) ) return { use: true, key: "NPCAUTOPILOT.Resist.WhyBig", data };
  return { use: false, key: left >= 2 ? "NPCAUTOPILOT.Resist.WhySmall" : "NPCAUTOPILOT.Resist.WhyLast", data };
}

/**
 * Spend a use and turn the save into a success (dnd5e's own NPCData#resistSave), then say so in chat.
 * @returns {Promise<boolean>}
 */
async function resist(message, tokenDoc, advice) {
  const actor = tokenDoc.actor;
  const fresh = game.messages.get(message.id) ?? message;
  if ( fresh.system?.resisted || !(Number(actor.system.resources?.legres?.value) > 0) ) return !!fresh.system?.resisted;
  await actor.system.resistSave(fresh);
  const left = Number(actor.system.resources.legres.value) || 0;
  const data = {
    content: `<p>${t("NPCAUTOPILOT.Resist.Used", { name: foundry.utils.escapeHTML(tokenDoc.name), left })}</p>`,
    speaker: ChatMessage.getSpeaker({ token: tokenDoc })
  };
  if ( tokenDoc.hidden ) data.whisper = game.users.filter(u => u.isGM).map(u => u.id);
  await ChatMessage.implementation.create(data);
  return true;
}

/* -------------------------------------------- */
/*  The card                                     */
/* -------------------------------------------- */

function renderCard(tokenDoc, actor, advice, status) {
  const esc = foundry.utils.escapeHTML;
  const safe = Object.fromEntries(Object.entries(advice.data ?? {}).map(([k, v]) => [k, esc(String(v))]));
  const left = Number(actor.system.resources?.legres?.value) || 0;
  const verdict = advice.use === null ? "" : t(advice.use ? "NPCAUTOPILOT.Resist.AdviceUse" : "NPCAUTOPILOT.Resist.AdviceKeep");
  const buttons = status === "pending" ? `
    <div class="npca-buttons">
      <button type="button" data-npca-resist="resist"><i class="fa-solid fa-dragon"></i> ${t("NPCAUTOPILOT.Resist.Resist")}</button>
      <button type="button" data-npca-resist="accept"><i class="fa-solid fa-xmark"></i> ${t("NPCAUTOPILOT.Resist.Accept")}</button>
    </div>` : `<div class="npca-status">${t(`NPCAUTOPILOT.Resist.Status.${status}`)}</div>`;
  return `
    <div class="npc-autopilot-card status-${status}">
      <header><i class="fa-solid fa-robot"></i> <strong>${esc(tokenDoc.name)}</strong>
        <span class="npca-dim">· ${t("NPCAUTOPILOT.Resist.Title", { left })}</span></header>
      <p class="npca-plan">${t("NPCAUTOPILOT.Resist.Failed")}</p>
      <p class="npca-why">${[verdict, t(advice.key, safe)].filter(Boolean).join(" ")}</p>
      ${buttons}
    </div>`;
}

/**
 * Hook: renderChatMessageHTML(message, html). Wire up a pending card's buttons (GMs only).
 */
export function bindResistButtons(message, html) {
  const card = message.getFlag(MODULE_ID, CARD_FLAG);
  if ( !card ) return;
  const root = html.querySelector(".npc-autopilot-card");
  if ( !root ) return;
  if ( !game.user.isGM || (card.status !== "pending") ) {
    root.querySelectorAll(".npca-buttons").forEach(el => el.remove());
    return;
  }
  root.addEventListener("click", event => {
    const button = event.target.closest("button[data-npca-resist]");
    if ( !button ) return;
    event.preventDefault();
    root.querySelectorAll("button[data-npca-resist]").forEach(b => b.disabled = true);
    onResistButton(message, button.dataset.npcaResist);
  });
}

/**
 * A button on the card: "resist" or "accept".
 * @param {ChatMessage} message   The card.
 * @param {string} action
 */
export async function onResistButton(message, action) {
  const card = message.getFlag(MODULE_ID, CARD_FLAG);
  if ( card?.status !== "pending" ) return;
  const save = game.messages.get(card.saveId);
  const tokenDoc = game.scenes.get(card.sceneId)?.tokens.get(card.tokenId);
  let resisted = false;
  let status = "accepted";
  if ( (action === "resist") && save && tokenDoc?.actor ) {
    resisted = await resist(save, tokenDoc, card.advice);
    status = resisted ? "resisted" : "gone";
  } else if ( !save || !tokenDoc ) status = "gone";
  const actor = tokenDoc?.actor;
  await message.update({
    content: actor ? renderCard(tokenDoc, actor, card.advice, status) : message.content,
    [`flags.${MODULE_ID}.${CARD_FLAG}.status`]: status
  });
  const resolve = waiting.get(message.id);
  waiting.delete(message.id);
  resolve?.(resisted);
}

/**
 * Hook: createChatMessage(message), for saves the autopilot isn't waiting on (a player's spell at the dragon).
 * executor.js onSaveMessage calls decideResistance itself for the saves it is waiting on.
 * @param {ChatMessage} message
 * @param {boolean} [handled]   True when onSaveMessage has taken it.
 */
export function onSaveForResistance(message, handled=false) {
  if ( handled ) return;
  const candidate = resistanceCandidate(message);
  if ( candidate ) decideResistance(message, candidate);
}
