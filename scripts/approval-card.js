/**
 * The approval card: a chat message whispered to the GMs only (players never receive it).
 *
 * In Confirm mode it shows the plan and waits for a button:
 *   Play it · Change target · I'll play this turn · Skip turn
 * In Auto mode the same card is posted afterwards as a log of what happened.
 *
 * The card keeps its state in a message flag (flags["npc-autopilot"].card) so it survives a page reload, and its
 * buttons are wired up each time Foundry draws the message (the renderChatMessageHTML hook).
 */
import { MODULE_ID, FLAGS, t } from "./constants.js";

/** Card statuses. Only "pending" cards have working buttons. */
export const STATUS = {
  PENDING: "pending",     // Waiting for the GM (Confirm mode).
  RUNNING: "running",     // Being carried out.
  DONE: "done",           // Carried out; the result is shown.
  HANDBACK: "handback",   // "I'll play this turn".
  SKIPPED: "skipped",     // "Skip turn".
  TAKEN_OVER: "takenover",// The GM moved the token or used one of its actions.
  STOPPED: "stopped",     // The on/off toggle was turned off mid-turn.
  STALE: "stale",         // The combat moved on before anyone pressed a button.
  NOTHING: "nothing"      // There was nothing for the autopilot to do.
};

/* -------------------------------------------- */
/*  Creating and updating cards                  */
/* -------------------------------------------- */

/**
 * Post a new card for a turn.
 * @param {object} plan                  From buildPlan().
 * @param {object} [options]
 * @param {string} [options.status]      One of STATUS.
 * @param {string} [options.mode]        "confirm" or "auto" (shown in the header).
 * @param {object} [options.result]      From executePlan(), for log cards.
 * @returns {Promise<ChatMessage>}
 */
export async function postCard(plan, { status=STATUS.PENDING, mode="confirm", result=null }={}) {
  const card = { plan, status, mode, result };
  return ChatMessage.implementation.create({
    content: renderCard(card),
    speaker: { alias: t("NPCAUTOPILOT.Title") },
    whisper: game.users.filter(u => u.isGM).map(u => u.id), // GMs only.
    flags: { [MODULE_ID]: { [FLAGS.CARD]: card } }
  });
}

/**
 * Change an existing card (new plan, new status and/or a result).
 * @param {string} messageId
 * @param {object} changes   Any of {plan, status, result}.
 */
export async function updateCard(messageId, changes) {
  const message = game.messages.get(messageId);
  const card = message?.getFlag(MODULE_ID, FLAGS.CARD);
  if ( !card ) return;
  const next = { ...card, ...changes };
  // `-=` style replacement isn't needed: we write the whole card object back.
  await message.update({ content: renderCard(next), [`flags.${MODULE_ID}.${FLAGS.CARD}`]: next });
}

/* -------------------------------------------- */
/*  Wiring up the buttons                        */
/* -------------------------------------------- */

/**
 * Hook: renderChatMessageHTML(message, html, data). In Foundry 14 `html` is an HTMLElement.
 * @param {ChatMessage} message
 * @param {HTMLElement} html
 * @param {(message: ChatMessage, action: string, targetId?: string) => void} onAction   Called on a button press.
 */
export function bindCardButtons(message, html, onAction) {
  const card = message.getFlag(MODULE_ID, FLAGS.CARD);
  if ( !card ) return;
  const root = html.querySelector(".npc-autopilot-card");
  if ( !root ) return;

  // Buttons only work for GMs on a card that is still waiting.
  if ( !game.user.isGM || (card.status !== STATUS.PENDING) ) {
    root.querySelectorAll(".npca-buttons, .npca-targets").forEach(el => el.remove());
    return;
  }

  root.addEventListener("click", event => {
    const button = event.target.closest("button[data-npca]");
    if ( !button ) return;
    event.preventDefault();
    const action = button.dataset.npca;

    // "Change target" only opens the list of targets on this screen; picking one is the real action.
    if ( action === "retarget" ) {
      root.querySelector(".npca-targets")?.classList.toggle("hidden");
      return;
    }
    root.querySelectorAll("button[data-npca]").forEach(b => b.disabled = true); // No double clicks.
    onAction(message, action, button.dataset.targetId);
  });
}

/* -------------------------------------------- */
/*  Drawing the card                             */
/* -------------------------------------------- */

/**
 * Build the card's HTML from its state.
 * @param {{plan: object, status: string, mode: string, result: object|null}} card
 * @returns {string}
 */
export function renderCard({ plan, status, mode, result }) {
  const esc = foundry.utils.escapeHTML;
  const units = plan.reasonData?.units ?? "ft";
  const lines = [];

  // The plan in one line: "Move 25 ft to Bobley, then Claw."
  if ( plan.kind === "attack" ) {
    lines.push(plan.moveCost
      ? t("NPCAUTOPILOT.Card.MoveAttack", { distance: plan.moveCost, units, target: esc(plan.targetName),
        attack: esc(plan.activityName) })
      : t("NPCAUTOPILOT.Card.Attack", { target: esc(plan.targetName), attack: esc(plan.activityName) }));
  } else if ( plan.kind === "move" ) {
    lines.push(t("NPCAUTOPILOT.Card.MoveOnly", { distance: plan.moveCost, units, target: esc(plan.targetName) }));
  } else {
    lines.push(t("NPCAUTOPILOT.Card.Nothing"));
  }

  // Why, in a few words, and the expected result.
  const safeData = Object.fromEntries(Object.entries(plan.reasonData ?? {}).map(([k, v]) => [k, esc(String(v))]));
  const why = plan.reason ? t(plan.reason, safeData) : "";
  const expect = plan.kind === "attack"
    ? t("NPCAUTOPILOT.Card.Expect", { toHit: plan.toHit >= 0 ? `+${plan.toHit}` : plan.toHit, ac: plan.targetAC,
      chance: plan.chance, damage: plan.avgDamage })
    : "";

  const buttons = `
    <div class="npca-buttons">
      <button type="button" data-npca="play"><i class="fa-solid fa-play"></i> ${t("NPCAUTOPILOT.Card.Play")}</button>
      <button type="button" data-npca="retarget" ${plan.options?.length ? "" : "disabled"}>
        <i class="fa-solid fa-crosshairs"></i> ${t("NPCAUTOPILOT.Card.ChangeTarget")}</button>
      <button type="button" data-npca="handback"><i class="fa-solid fa-hand"></i> ${t("NPCAUTOPILOT.Card.HandBack")}</button>
      <button type="button" data-npca="skip"><i class="fa-solid fa-forward"></i> ${t("NPCAUTOPILOT.Card.Skip")}</button>
    </div>`;

  const targets = `
    <div class="npca-targets hidden">
      ${(plan.options ?? []).map(o => `
        <button type="button" data-npca="target" data-target-id="${o.id}" ${o.id === plan.targetId ? "disabled" : ""}>
          ${esc(o.name)} <span class="npca-dim">${o.distance} ${units}${o.arrives ? "" : ` · ${t("NPCAUTOPILOT.Card.TooFar")}`}</span>
        </button>`).join("")}
    </div>`;

  const statusLine = status === STATUS.PENDING ? "" : `<p class="npca-status">${describeStatus(status, result, plan)}</p>`;

  return `
    <div class="npc-autopilot-card status-${status}">
      <header><i class="fa-solid fa-robot"></i> <strong>${esc(plan.name)}</strong>
        <span class="npca-dim">· ${t(`NPCAUTOPILOT.Mode.${mode}`)} · ${t(`NPCAUTOPILOT.Tactics.${plan.tactics}`)}</span></header>
      <p class="npca-plan">${lines.join(" ")}</p>
      ${why ? `<p class="npca-why">${why}</p>` : ""}
      ${expect ? `<p class="npca-expect">${expect}</p>` : ""}
      ${status === STATUS.PENDING ? buttons + targets : ""}
      ${statusLine}
    </div>`;
}

/**
 * The line at the bottom of a card once it's no longer waiting.
 */
function describeStatus(status, result, plan) {
  const units = plan.reasonData?.units ?? "ft";
  switch ( status ) {
    case STATUS.RUNNING: return `<i class="fa-solid fa-spinner fa-spin"></i> ${t("NPCAUTOPILOT.Status.Running")}`;
    case STATUS.DONE: return describeResult(result, plan, units);
    default: return t(`NPCAUTOPILOT.Status.${status}`);
  }
}

/**
 * "Moved 25 ft. Claw: 17 vs AC 16, hit for 7 damage (applied)."
 */
function describeResult(result, plan, units) {
  if ( !result ) return t("NPCAUTOPILOT.Status.done");
  const parts = [];
  if ( result.moved ) parts.push(t("NPCAUTOPILOT.Log.Moved", { distance: result.moved, units }));
  if ( result.attacked ) {
    const outcome = !result.hit ? t("NPCAUTOPILOT.Log.Miss")
      : t(result.applied ? "NPCAUTOPILOT.Log.HitApplied" : "NPCAUTOPILOT.Log.Hit", { damage: result.damage });
    parts.push(t("NPCAUTOPILOT.Log.Attack", { attack: foundry.utils.escapeHTML(plan.activityName ?? ""),
      total: result.attackTotal, ac: result.ac, outcome: (result.critical ? `${t("NPCAUTOPILOT.Log.Crit")} ` : "") + outcome }));
  }
  if ( result.note ) parts.push(t(result.note));
  if ( result.stopped ) parts.push(t(`NPCAUTOPILOT.Status.${result.stopped === "moved" || result.stopped === "used"
    ? STATUS.TAKEN_OVER : STATUS.STOPPED}`));
  return parts.join(" ") || t("NPCAUTOPILOT.Status.done");
}
