/**
 * Reaction pause (Stage 6): a chance for the players to react before an autopiloted attack or spell lands.
 * World setting "reactionPause": "off" (default), "attacks", or "all" (attacks and spells).
 *
 * WHEN IT PAUSES
 *   - An attack has hit (after the attack roll, before the damage roll): Shield, a parry, Uncanny Dodge.
 *   - With "all", also just before a spell is cast (before its slot is spent): Counterspell.
 *   - After damage has landed: reactions to being damaged (Hellish Rebuke), for the characters who took it.
 *   Reactions that stop or soften the hit (Shield, Parry, Uncanny Dodge) are offered at the hit; reactions that hit
 *   back (Sentinel) are offered there too, marked "hits back": they don't stop the hit, so the GM presses Continue.
 *   Only for creatures the GM runs (not a player character on the autopilot), and only if some player character in
 *   the combat could react: not down, its reaction not used yet (when "Track actions" is on), and with a reaction on
 *   its sheet it could use on this very hit or spell (prepared, a slot or use left, in range; Shield only for the
 *   character who was hit). Without that every hit would stop the table for nothing.
 *
 * THE CARD (GM only)
 *   Shows what happened ("Bite hits Randal: 24 vs AC 18") and each character's reactions, with buttons:
 *     Continue      nothing changed; the attack or spell goes ahead.
 *     Blocked       the attack misses (Shield raised the AC, a parry), or the spell is countered and not cast.
 *     Half damage   the hit lands for half (Uncanny Dodge and the like). Attacks only.
 *   Each character's usable reactions are buttons too: pressing one uses it from that character's sheet (dnd5e's
 *   own dialog, the slot and the reaction spent). The same choice shows at the top of the player's options window, so
 *   the player can pick it themselves. Either way the card says who used what; the GM still presses the outcome. If
 *   the turn ends or the GM takes over while the card waits, it goes out of date and the autopilot stops.
 *
 * SHARING IT WITH THE PLAYERS
 *   The card is whispered to the GM, so the pause is also kept on the combat (flag `reactionPause`) while it waits:
 *   what happened (the attack and its roll, never the target's AC), who can react, and with what. The options window
 *   reads it from there (player-options.js), on every screen.
 */
import { MODULE_ID, CANNOT_ACT, t, wait } from "./constants.js";
import { trackingOn, readEconomy } from "./economy.js";
import { distanceBetween } from "./planner.js";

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
  if ( (setting === "off") || ((kind === "spell") && (setting !== "all")) ) return false; // "damaged": with attacks.
  return !isPC(state.actor); // A player character on the autopilot: its enemies are the GM's to react with.
}

/** A player character: owned by a player, or a character the GM runs (as the options window counts them). */
function isPC(actor) {
  return !!actor && (actor.hasPlayerOwner || (actor.type === "character"));
}

/**
 * The player characters in this combat that could react now, each with the reactions it could really use on this
 * hit or spell (see usableReactions).
 * @param {TurnState} state
 * @param {object} info   As pauseForReactions: kind, and targetId for a hit.
 * @returns {{name: string, actorUuid: string, tokenId: string, options: {itemId, activityId, name}[], used: string|null}[]}
 */
export function whoCanReact(state, info) {
  const combat = state.combat;
  if ( !combat ) return [];
  const out = [];
  for ( const combatant of combat.combatants ) {
    const actor = combatant.actor;
    if ( !actor || (actor === state.actor) || !isPC(actor) ) continue;
    if ( (Number(actor.system.attributes?.hp?.value) || 0) <= 0 ) continue;
    if ( CANNOT_ACT.some(s => actor.statuses.has(s)) ) continue;
    if ( trackingOn() && (readEconomy(combatant).reaction.left <= 0) ) continue;
    if ( (info.kind === "damaged") && !info.damagedIds?.includes(combatant.tokenId) ) continue; // Only who took it.
    const options = usableReactions(state, info, combatant);
    if ( options.length ) out.push({ name: combatant.token?.name ?? actor.name, actorUuid: actor.uuid,
      tokenId: combatant.tokenId, options, used: null });
  }
  return out;
}

/**
 * The reactions on a character's sheet it could use right now:
 *  - a spell must be prepared (for classes that prepare spells) and, above cantrip level, have a slot of its level
 *    or higher left (or a Pact Magic slot high enough);
 *  - anything with limited uses must have one left;
 *  - "Self" range (Shield, Uncanny Dodge, Parry) only helps the character who was hit, so it never shows before a
 *    spell, or for someone else's hit;
 *  - a range in feet (Counterspell 60 ft, Protection 5 ft, Touch counts as 5 ft) must reach the creature that was hit
 *    (for a hit) or the caster (before a spell);
 *  - it must answer this kind of moment: a reaction to a spell being cast (Counterspell) only before a spell, every
 *    other reaction only on a hit (see triggerOf); reactions to being damaged (Hellish Rebuke) only after damage lands;
 *  - Sentinel is its own case (sentinelAttacks).
 * @param {TurnState} state
 * @param {object} info
 * @param {Combatant} combatant   The character who might react.
 * @returns {{itemId: string, activityId: string, name: string}[]}
 */
function usableReactions(state, info, combatant) {
  const actor = combatant.actor;
  const me = combatant.token;
  const scene = state.tokenDoc.parent;
  const hitTarget = info.kind === "hit" ? scene.tokens.get(info.targetId) : null;
  // Range is measured to the creature that was hit (Protection: someone near you), or to the attacker or caster
  // (Counterspell, Hellish Rebuke).
  const anchor = info.kind === "hit" ? hitTarget : state.tokenDoc;
  const trigger = { hit: "hit", spell: "spell", damaged: "damage" }[info.kind];
  const found = [];
  for ( const item of actor.items ) {
    if ( isSentinel(item) ) continue; // Handled below: its reach is from the attacker, and its reaction is an attack.
    const activities = [...(item.system.activities ?? [])].filter(a => (a.activation?.type === "reaction")
      && (triggerOf(a, item) === trigger));
    if ( !activities.length || !hasUse(item) ) continue;
    if ( (item.type === "spell") && !spellReady(item, actor) ) continue;
    const isSelf = activity => {
      const range = activity.range ?? item.system.range ?? {};
      return (range.units === "self") || (activity.target?.affects?.type === "self");
    };
    const activity = activities.find(activity => {
      const range = activity.range ?? item.system.range ?? {};
      if ( isSelf(activity) ) return (info.kind === "hit") ? (!!hitTarget && (hitTarget.id === me?.id)) : (info.kind === "damaged");
      const feet = range.units === "touch" ? 5 : (range.units === "ft" ? Number(range.value) : NaN);
      if ( !Number.isFinite(feet) || !me || !anchor ) return true; // Unlimited, special, or no token: can't tell.
      if ( anchor.id === me.id ) return true;
      return distanceBetween({ grid: scene.grid, self: { tokenDoc: me } }, { x: me.x, y: me.y }, { tokenDoc: anchor }) <= feet;
    });
    if ( !activity ) continue;
    // Aimed at the attacker or caster unless it's "Self": the button targets that creature before using it.
    const self = isSelf(activity);
    found.push({ itemId: item.id, activityId: activity.id, name: item.name,
      role: (info.kind === "damaged") ? "retaliate" : "defend", targetId: self ? null : state.tokenDoc.id });
  }
  found.push(...sentinelAttacks(state, info, actor, me, hitTarget));
  return found;
}

/** The Sentinel feat (2014 or 2024), by its identifier or name. Not the "Sentinel Shield". */
function isSentinel(item) {
  return (item.type === "feat") && ((item.system.identifier === "sentinel") || /^sentinel\b/i.test(item.name));
}

/**
 * Sentinel: when a creature within 5 ft of the character attacks (2014) or hits (2024) someone else, the character
 * can use its reaction to make a melee weapon attack (an Opportunity Attack, 2024) against that creature. So on a hit
 * against anyone but this character, with the attacker within 5 ft, offer an attack with each equipped melee weapon.
 * Using one rolls the attack from the sheet; off its own turn it spends the character's reaction (economy.js).
 * @returns {{itemId, activityId, name}[]}
 */
function sentinelAttacks(state, info, actor, me, hitTarget) {
  if ( (info.kind !== "hit") || !me || !hitTarget || (hitTarget.id === me.id) ) return [];
  const feat = actor.items.find(isSentinel);
  if ( !feat ) return [];
  const scene = state.tokenDoc.parent;
  const near = distanceBetween({ grid: scene.grid, self: { tokenDoc: me } }, { x: me.x, y: me.y },
    { tokenDoc: state.tokenDoc }) <= 5;
  if ( !near ) return [];
  const out = [];
  for ( const item of actor.items ) {
    if ( (item.type !== "weapon") || (item.system.equipped === false) ) continue;
    const attack = [...(item.system.activities ?? [])].find(a => (a.type === "attack") && (a.attack?.type?.value !== "ranged"));
    if ( attack ) out.push({ itemId: item.id, activityId: attack.id, role: "retaliate", targetId: state.tokenDoc.id,
      name: t("NPCAUTOPILOT.Pause.Sentinel", { feat: feat.name, weapon: item.name }) });
  }
  return out;
}

/**
 * What a reaction answers, from the trigger dnd5e keeps in the activation's condition:
 *   "spell"   a spell being cast: Counterspell ("when you see a creature within 60 feet of you casting a spell");
 *   "damage"  being damaged: Hellish Rebuke ("in response to being damaged by a creature within 60 feet");
 *   "hit"     everything else: Shield ("when you are hit by an attack or targeted by the magic missile spell"),
 *             Uncanny Dodge, Parry, Protection.
 * With no condition written, only the name can tell.
 */
function triggerOf(activity, item) {
  const text = activity.activation?.condition ?? "";
  if ( text ) {
    if ( /\bcasting a spell\b|\bcasts a spell\b/i.test(text) ) return "spell";
    if ( /\bbeing damaged\b|\bdamaged by\b|\byou take damage\b|\btakes? damage from\b/i.test(text) ) return "damage";
    return "hit";
  }
  if ( /counterspell/i.test(item.name) ) return "spell";
  if ( /hellish rebuke/i.test(item.name) ) return "damage";
  return "hit";
}

/** Limited uses (a feature, an item): at least one left. No limit: always. */
function hasUse(item) {
  const uses = item.system.uses;
  if ( !uses?.max ) return true;
  return (Number(uses.value) || 0) > 0;
}

/**
 * Can this spell be cast now? Prepared (if its class prepares spells), and a slot left for a levelled spell.
 * dnd5e 6.1.1: system.method ("spell", "pact", "innate"...), system.prepared (0 not prepared, 1 prepared, 2 always),
 * system.canPrepare, actor.system.spells.spell1..9 and .pact ({value, level}).
 */
function spellReady(item, actor) {
  const sys = item.system;
  if ( sys.canPrepare && !sys.prepared ) return false;
  const level = Number(sys.level) || 0;
  if ( !level ) return true;
  if ( !CONFIG.DND5E.spellcasting?.[sys.method]?.slots ) return true; // Innate, at will, by item uses (checked above).
  const spells = actor.system.spells ?? {};
  const pact = spells.pact;
  if ( pact && (Number(pact.value) > 0) && (Number(pact.level) >= level) ) return true;
  for ( let n = level; n <= 9; n++ ) if ( Number(spells[`spell${n}`]?.value) > 0 ) return true;
  return false;
}

/**
 * Pause if the setting says so and someone could react. Resolves with the GM's choice.
 * @param {TurnState} state
 * @param {object} info
 * @param {"hit"|"spell"} info.kind
 * @param {string} info.name           The attack or spell.
 * @param {string} [info.targetName]
 * @param {string} [info.targetId]     The token that was hit.
 * @param {number} [info.total]        The attack roll.
 * @param {number} [info.ac]
 * @param {boolean} [info.critical]
 * @param {number} [info.level]        The spell's level (0 for a cantrip).
 * @returns {Promise<"continue"|"blocked"|"half"|"gone">}
 */
export async function pauseForReactions(state, info) {
  if ( !covered(state, info.kind) ) return "continue";
  const who = whoCanReact(state, info);
  if ( !who.length ) return "continue";

  info = { ...info, caster: state.tokenDoc.name };
  const message = await ChatMessage.implementation.create({
    content: renderCard(info, who, "pending"),
    speaker: ChatMessage.getSpeaker({ token: state.tokenDoc }),
    whisper: game.users.filter(u => u.isGM).map(u => u.id),
    flags: { [MODULE_ID]: { [CARD_FLAG]: { status: "pending", info, who, combatId: state.combat.id } } }
  });
  const answer = new Promise(resolve => waiting.set(message.id, resolve));
  await share(state.combat, message);

  // Wait for a button, but let go if the turn ends or the GM takes over meanwhile.
  let choice = null;
  answer.then(c => choice = c);
  try {
    while ( !choice ) {
      if ( !state.live ) {
        waiting.delete(message.id);
        await setStatus(message, "gone");
        return "gone";
      }
      await wait(300);
    }
    return choice;
  } finally {
    await state.combat.unsetFlag(MODULE_ID, CARD_FLAG).catch(() => {});
  }
}

/**
 * Put the waiting pause on the combat, for the players' options windows. Everything a player could see anyway:
 * the attack and its roll, the caster and the spell, who can react and with what; never the target's AC.
 */
function share(combat, message) {
  const card = message.getFlag(MODULE_ID, CARD_FLAG);
  const { ac, ...info } = card.info;
  return combat.setFlag(MODULE_ID, CARD_FLAG, { cardId: message.id, info, who: card.who });
}

/** The one-line description of the moment, on the card ("Bite hits Randal: 24 vs AC 18") or for a player (no AC). */
export function describePause(info, { forPlayer=false }={}) {
  const esc = foundry.utils.escapeHTML;
  if ( info.kind === "damaged" ) return t("NPCAUTOPILOT.Pause.Damaged", { attack: esc(info.name),
    targets: esc((info.damagedNames ?? []).join(", ")) });
  if ( info.kind === "spell" ) return t(info.level ? "NPCAUTOPILOT.Pause.Spell" : "NPCAUTOPILOT.Pause.Cantrip",
    { caster: esc(info.caster ?? ""), spell: esc(info.name), level: info.level });
  const data = { attack: esc(info.name), target: esc(info.targetName ?? ""), total: info.total, ac: info.ac };
  if ( (info.total === null) || (info.total === undefined) ) return t("NPCAUTOPILOT.Pause.HitAuto", data);
  if ( forPlayer ) return t(info.critical ? "NPCAUTOPILOT.Pause.HitCritPlayer" : "NPCAUTOPILOT.Pause.HitPlayer", data);
  return t(info.critical ? "NPCAUTOPILOT.Pause.HitCrit" : "NPCAUTOPILOT.Pause.Hit", data);
}

/* -------------------------------------------- */
/*  The card                                     */
/* -------------------------------------------- */

function renderCard(info, who, status) {
  const esc = foundry.utils.escapeHTML;
  const pending = status === "pending";
  const list = who.map((w, i) => {
    const options = w.used
      ? `<span class="npca-ok">${t("NPCAUTOPILOT.Pause.Used", { name: esc(w.used) })}</span>`
      : w.passed ? `<span class="npca-dim">${t("NPCAUTOPILOT.Pause.Passed")}</span>`
      : w.options.map((o, j) => pending
        ? `<button type="button" class="npca-react" data-npca-react="${i}.${j}"
            data-tooltip="${t("NPCAUTOPILOT.Pause.UseHint", { name: esc(w.name) })}">${esc(o.name)}${hitsBack(info, o)}</button>`
        : esc(o.name)).join(pending ? " " : ", ");
    return `<li><strong>${esc(w.name)}:</strong> ${options}</li>`;
  }).join("");
  const button = (action, icon) => `<button type="button" data-npca-pause="${action}"><i class="fa-solid ${icon}"></i>
    ${t(`NPCAUTOPILOT.Pause.${action}`)}</button>`;
  const buttons = pending ? `
    <div class="npca-buttons">
      ${button("continue", "fa-play")}
      ${info.kind === "damaged" ? "" : button("blocked", info.kind === "hit" ? "fa-shield" : "fa-ban")}
      ${info.kind === "hit" ? button("half", "fa-star-half-stroke") : ""}
    </div>` : `<div class="npca-status">${t(`NPCAUTOPILOT.Pause.Status.${status}`)}</div>`;
  return `
    <div class="npc-autopilot-card status-${status}">
      <header><i class="fa-solid fa-robot"></i> <strong>${esc(info.caster ?? "")}</strong>
        <span class="npca-dim">· ${t("NPCAUTOPILOT.Pause.Title")}</span></header>
      <p class="npca-plan">${describePause(info)}</p>
      <p class="npca-why">${t("NPCAUTOPILOT.Pause.Who")}</p>
      <ul class="npca-pause-list">${list}</ul>
      <p class="npca-dim">${t({ hit: "NPCAUTOPILOT.Pause.HintHit", spell: "NPCAUTOPILOT.Pause.HintSpell",
        damaged: "NPCAUTOPILOT.Pause.HintDamaged" }[info.kind])}</p>
      ${buttons}
    </div>`;
}

/** " (hits back)" after a reaction that doesn't stop the hit (Sentinel), at the hit. */
export function hitsBack(info, option) {
  return ((info.kind === "hit") && (option.role === "retaliate")) ? ` <span class="npca-dim">${t("NPCAUTOPILOT.Pause.HitsBack")}</span>` : "";
}

/**
 * Target the creature a reaction is aimed at (the attacker, or the caster), so its attack roll or save goes there.
 * Only possible on a screen showing that scene.
 * @param {string|null} tokenId
 */
export function targetFor(tokenId) {
  if ( !tokenId || !canvas?.ready ) return;
  canvas.tokens.get(tokenId)?.setTarget(true, { releaseOthers: true });
}

/** Redraw a card with its new status (its buttons go). */
async function setStatus(message, status) {
  const card = message.getFlag(MODULE_ID, CARD_FLAG);
  await message.update({
    content: renderCard(card.info, card.who, status),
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
    root.querySelectorAll(".npca-buttons, button.npca-react").forEach(el => el.remove());
    return;
  }
  root.addEventListener("click", event => {
    const react = event.target.closest("button[data-npca-react]");
    if ( react ) {
      event.preventDefault();
      const [i, j] = react.dataset.npcaReact.split(".").map(Number);
      useReaction(card.who[i], card.who[i]?.options[j], event);
      return;
    }
    const button = event.target.closest("button[data-npca-pause]");
    if ( !button ) return;
    event.preventDefault();
    root.querySelectorAll("button[data-npca-pause], button.npca-react").forEach(b => b.disabled = true);
    onPauseButton(message, button.dataset.npcaPause);
  });
}

/**
 * A reaction button on the card: use it from the character's sheet, the way the sheet would (dnd5e's dialog opens
 * for the GM; the slot and, with tracking on, the reaction are spent). The card marks it used when its chat card
 * appears (onUsageForPause).
 */
async function useReaction(entry, option, event) {
  const actor = entry && fromUuidSync(entry.actorUuid);
  const activity = actor?.items.get(option?.itemId)?.system.activities?.get(option.activityId);
  if ( !activity ) return;
  targetFor(option.targetId);
  await activity.use({ event });
}

/**
 * Hook: createChatMessage(message), on the active GM's screen. Someone used an ability: if it's one of the reactions a
 * waiting card lists (from the card, the options window or the sheet), mark that character as having used it, on
 * the card and for the players' windows.
 * @param {ChatMessage} message
 */
export async function onUsageForPause(message) {
  if ( !game.user.isActiveGM || (message.type !== "usage") || !waiting.size ) return;
  const activity = message.system?.activity?.uuid ? fromUuidSync(message.system.activity.uuid) : null;
  const actor = activity?.actor;
  if ( !actor ) return;
  for ( const cardId of waiting.keys() ) {
    const card = game.messages.get(cardId);
    const data = card?.getFlag(MODULE_ID, CARD_FLAG);
    const entry = data?.who.find(w => w.actorUuid === actor.uuid);
    if ( !entry || entry.used ) continue;
    const option = entry.options.find(o => o.itemId === activity.item.id);
    if ( !option ) continue;
    entry.used = option.name; // "Shield", or "Sentinel: attack with Longsword".
    await card.update({
      content: renderCard(data.info, data.who, "pending"),
      [`flags.${MODULE_ID}.${CARD_FLAG}.who`]: data.who
    });
    await game.combats.get(data.combatId)?.setFlag(MODULE_ID, CARD_FLAG, { who: data.who });
  }
}

/**
 * Hook: updateCombatant(combatant, changes), on the active GM's screen. A player pressed "Don't react" in their
 * options window, which puts the card's id on their own combatant (players may change their own combatant, not the
 * combat or the GM's card). Mark them as passing on the card; once everyone listed has passed, nobody is going to
 * react, so carry on as if the GM pressed Continue. If someone used a reaction, the GM still decides the outcome.
 * @param {Combatant} combatant
 * @param {object} changes
 */
export async function onPassForPause(combatant, changes) {
  if ( !game.user.isActiveGM ) return;
  const cardId = foundry.utils.getProperty(changes, `flags.${MODULE_ID}.reactionPass`);
  if ( !cardId || !waiting.has(cardId) ) return;
  const card = game.messages.get(cardId);
  const data = card?.getFlag(MODULE_ID, CARD_FLAG);
  const entry = data?.who.find(w => w.tokenId === combatant.tokenId);
  if ( !entry || entry.used || entry.passed ) return;
  entry.passed = true;
  if ( data.who.every(w => w.passed) ) return onPauseButton(card, "continue");
  await card.update({
    content: renderCard(data.info, data.who, "pending"),
    [`flags.${MODULE_ID}.${CARD_FLAG}.who`]: data.who
  });
  await game.combats.get(data.combatId)?.setFlag(MODULE_ID, CARD_FLAG, { who: data.who });
}

/**
 * "Don't react", from a player's options window: put the waiting card's id on their combatant (see onPassForPause).
 * @param {Combatant} combatant
 */
export async function passReaction(combatant) {
  const cardId = combatant?.combat?.getFlag(MODULE_ID, CARD_FLAG)?.cardId;
  if ( cardId && combatant.isOwner ) await combatant.setFlag(MODULE_ID, "reactionPass", cardId);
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
