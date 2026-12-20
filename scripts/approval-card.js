/**
 * The approval card: a chat message whispered to the GMs only (players never receive it).
 *
 * In Confirm mode it shows the plan and waits for a button:
 *   Play it · Next option · Change target · I'll play this turn · Skip turn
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
  WAITING: "waiting",     // A save spell is waiting for the target's saving throw.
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
export async function postCard(plan, { status=STATUS.PENDING, mode="confirm", result=null, waiting=null }={}) {
  const card = { plan, status, mode, result, waiting };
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
 * @param {object} changes   Any of {plan, status, result, waiting}.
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

  // Buttons only work for GMs on a card that is still waiting (for a button, or for a saving throw).
  if ( !game.user.isGM || ![STATUS.PENDING, STATUS.WAITING].includes(card.status) ) {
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
export function renderCard({ plan, status, mode, result, waiting=null }) {
  const esc = foundry.utils.escapeHTML;
  const units = plan.reasonData?.units ?? "ft";

  // ---- The plan in one line: "Nimble Escape to Disengage, then move 25 ft, then Multiattack: 2× Scimitar at Bob."
  let line;
  if ( plan.kind === "attack" ) {
    const attack = describeAttacks(plan);
    const target = esc(plan.targetName);
    line = plan.moveCost
      ? t("NPCAUTOPILOT.Card.MoveAttack", { distance: plan.moveCost, units, target, attack })
      : t("NPCAUTOPILOT.Card.Attack", { target, attack });
    if ( plan.disengage ) line = t("NPCAUTOPILOT.Card.DisengageFirst", { feature: esc(plan.disengage.name) }) + " " + line;
    if ( plan.standUp ) line = t("NPCAUTOPILOT.Card.StandUp") + " " + line;
  } else if ( plan.kind === "area" ) {
    // "Move 10 ft, then Fire Breath (30 ft cone) at Randal and Zanna."
    const a = plan.area;
    const what = `<strong>${esc(a.name)}</strong>${a.shapeLabel ? ` (${esc(a.shapeLabel)})` : ""}`;
    const who = esc(a.caught.map(c => c.name).join(", "));
    line = plan.moveCost
      ? t("NPCAUTOPILOT.Card.MoveArea", { distance: plan.moveCost, units, area: what, targets: who })
      : t("NPCAUTOPILOT.Card.Area", { area: what, targets: who });
    if ( plan.disengage ) line = t("NPCAUTOPILOT.Card.DisengageFirst", { feature: esc(plan.disengage.name) }) + " " + line;
    if ( plan.standUp ) line = t("NPCAUTOPILOT.Card.StandUp") + " " + line;
  } else if ( plan.kind === "heal" ) {
    // "Move 10 ft, then Cure Wounds on Cultist." / "Potion of Healing on itself."
    const heal = `<strong>${esc(plan.heal.name)}</strong>`;
    const target = plan.healSelf ? t("NPCAUTOPILOT.Card.Itself") : esc(plan.targetName);
    line = plan.moveCost ? t("NPCAUTOPILOT.Card.MoveHeal", { distance: plan.moveCost, units, heal, target })
      : t("NPCAUTOPILOT.Card.Heal", { heal, target });
    if ( plan.disengage ) line = t("NPCAUTOPILOT.Card.DisengageFirst", { feature: esc(plan.disengage.name) }) + " " + line;
    if ( plan.standUp ) line = t("NPCAUTOPILOT.Card.StandUp") + " " + line;
  } else if ( plan.kind === "flee" ) {
    const action = plan.fleeAction === "bonus" ? esc(plan.disengage?.name ?? "")
      : t(plan.fleeAction === "dash" ? "NPCAUTOPILOT.Card.DashAction" : "NPCAUTOPILOT.Card.DisengageAction");
    line = t("NPCAUTOPILOT.Card.Flee", { action, distance: plan.moveCost, units });
  } else if ( plan.kind === "move" ) {
    line = t(plan.fleeAction === "dash" ? "NPCAUTOPILOT.Card.DashTowards" : "NPCAUTOPILOT.Card.MoveOnly",
      { distance: plan.moveCost, units, target: esc(plan.targetName) });
  } else if ( plan.kind === "surrender" ) {
    line = t("NPCAUTOPILOT.Card.Surrender");
  } else {
    line = t("NPCAUTOPILOT.Card.Nothing");
  }
  // A legendary action: "Legendary action (Wing Attack, costs 2): …"
  if ( plan.legendary?.name ) line = t("NPCAUTOPILOT.Card.Legendary", { name: esc(plan.legendary.name),
    cost: plan.legendary.cost }) + " " + line;
  // A bonus action that heals, on top: "…, then Healing Word on Cultist (bonus action)."
  if ( plan.bonusHeal ) line += " " + t("NPCAUTOPILOT.Card.BonusHeal", { heal: `<strong>${esc(plan.bonusHeal.name)}</strong>`,
    target: plan.bonusHeal.self ? t("NPCAUTOPILOT.Card.Itself") : esc(plan.bonusHeal.targetName) });

  // ---- Why, in a few words -------------------------------------------------------------------------------------
  const safe = data => Object.fromEntries(Object.entries(data ?? {}).map(([k, v]) => [k, esc(String(v))]));
  let why = "";
  if ( plan.why?.length ) why = t("NPCAUTOPILOT.Card.Why", { reasons: plan.why.map(w => t(w.key, safe(w.data))).join("; ") });
  else if ( plan.reason ) why = t(plan.reason, safe(plan.reasonData));
  // Chosen by the AI brain (brain.js): its reason, and the line the creature says, if any.
  if ( plan.ai ) {
    why = `<span class="npca-ai"><i class="fa-solid fa-brain"></i> ${t("NPCAUTOPILOT.AI.Chose", { model: esc(plan.ai.model) })}`
      + `${plan.ai.why ? ` ${esc(plan.ai.why)}` : ""}${plan.ai.say ? ` <em>“${esc(plan.ai.say)}”</em>` : ""}</span>`
      + (why ? `<br><span class="npca-dim">${why}</span>` : "");
  }

  // ---- The expected result: "Expect about 7 damage. Longbow +4 vs AC 15: 50%, 50%." -------------------------------
  let expect = "";
  if ( plan.kind === "attack" ) {
    const odds = plan.attacks.map(a => `${a.chance}%${a.edge === 1 ? ` (${t("NPCAUTOPILOT.Card.Advantage")})`
      : (a.edge === -1 ? ` (${t("NPCAUTOPILOT.Card.Disadvantage")})` : "")}`);
    const first = plan.attacks[0];
    // Magic Missile and the like always hit: no odds to show, just the damage (and how many darts). Save spells:
    // the chance the target fails its save.
    expect = first.save
      ? t(first.save.onSave === "half" ? "NPCAUTOPILOT.Card.ExpectSaveHalf" : "NPCAUTOPILOT.Card.ExpectSave",
        { damage: plan.expected, ability: abilityName(first.save.ability), dc: first.save.dc, fail: first.failChance })
      : first.autoHit
      ? t("NPCAUTOPILOT.Card.ExpectAutoHit", { damage: plan.expected, darts: first.darts ?? 1 })
      : t("NPCAUTOPILOT.Card.Expect", { damage: plan.expected,
        toHit: first.toHit >= 0 ? `+${first.toHit}` : first.toHit, ac: plan.targetAC, odds: odds.join(", ") });
    // Spending a slot or a daily use: say which, so the GM sees what it costs.
    const spent = plan.attacks.map(a => a.spell).find(sp => sp && (sp.slot || sp.cost));
    if ( spent ) expect += " " + (spent.slot === "pact" ? t("NPCAUTOPILOT.Card.UsesPact")
      : spent.slot ? t("NPCAUTOPILOT.Card.UsesSlot", { level: spent.level }) : t("NPCAUTOPILOT.Card.UsesDaily"));
  }
  if ( (plan.kind === "area") && plan.area.lasting ) {
    // A concentration area: no damage now; the GM rolls it from the spell's card as creatures enter or start there.
    const a = plan.area;
    expect = t("NPCAUTOPILOT.Card.ExpectLasting", { damage: plan.expected,
      save: a.save ? t("NPCAUTOPILOT.Card.LastingSave", { ability: abilityName(a.save.ability), dc: a.save.dc }) : "" });
    if ( a.spell?.slot ) expect += " " + (a.spell.slot === "pact" ? t("NPCAUTOPILOT.Card.UsesPact")
      : t("NPCAUTOPILOT.Card.UsesSlot", { level: a.spell.level }));
    else if ( a.spell?.cost ) expect += " " + t("NPCAUTOPILOT.Card.UsesDaily");
  } else if ( plan.kind === "area" ) {
    const a = plan.area;
    const odds = a.caught.map(c => (c.fail === null ? esc(c.name) : `${esc(c.name)} ${c.fail}%`)).join(", ");
    expect = a.save
      ? t(a.save.onSave === "half" ? "NPCAUTOPILOT.Card.ExpectAreaHalf" : "NPCAUTOPILOT.Card.ExpectArea",
        { damage: plan.expected, ability: abilityName(a.save.ability), dc: a.save.dc, odds })
      : t("NPCAUTOPILOT.Card.ExpectAreaNoSave", { damage: plan.expected });
    if ( a.spell?.slot ) expect += " " + (a.spell.slot === "pact" ? t("NPCAUTOPILOT.Card.UsesPact")
      : t("NPCAUTOPILOT.Card.UsesSlot", { level: a.spell.level }));
    else if ( a.spell?.cost ) expect += " " + t("NPCAUTOPILOT.Card.UsesDaily");
    if ( a.recharge ) expect += " " + t("NPCAUTOPILOT.Card.UsesRecharge");
  }
  // Healing: about how much, and what it spends.
  const spentLabel = sp => !sp ? "" : sp.slot === "pact" ? t("NPCAUTOPILOT.Card.UsesPact")
    : sp.slot ? t("NPCAUTOPILOT.Card.UsesSlot", { level: sp.level }) : (sp.cost ? t("NPCAUTOPILOT.Card.UsesDaily") : "");
  if ( plan.kind === "heal" ) {
    expect = [t("NPCAUTOPILOT.Card.ExpectHeal", { heal: plan.expectedHeal, average: plan.heal.avgHeal }),
      spentLabel(plan.heal.spell)].filter(Boolean).join(" ");
  }
  if ( plan.bonusHeal ) {
    expect = [expect, t("NPCAUTOPILOT.Card.ExpectBonusHeal", { name: esc(plan.bonusHeal.name), average: plan.bonusHeal.avgHeal }),
      spentLabel(plan.bonusHeal.spell)].filter(Boolean).join(" ");
  }
  const notes = (plan.notes ?? []).map(n => `<p class="npca-note">${t(n)}</p>`).join("");

  const buttons = `
    <div class="npca-buttons">
      <button type="button" data-npca="play"><i class="fa-solid fa-play"></i> ${t("NPCAUTOPILOT.Card.Play")}</button>
      <button type="button" data-npca="next" ${plan.hasNext ? "" : "disabled"}>
        <i class="fa-solid fa-shuffle"></i> ${t("NPCAUTOPILOT.Card.Next")}</button>
      <button type="button" data-npca="retarget" ${plan.options?.length ? "" : "disabled"}>
        <i class="fa-solid fa-crosshairs"></i> ${t("NPCAUTOPILOT.Card.ChangeTarget")}</button>
      ${plan.legendary ? "" : `<button type="button" data-npca="handback"><i class="fa-solid fa-hand"></i> ${t("NPCAUTOPILOT.Card.HandBack")}</button>`}
      <button type="button" data-npca="skip"><i class="fa-solid fa-forward"></i> ${t(plan.legendary ? "NPCAUTOPILOT.Card.NotNow" : "NPCAUTOPILOT.Card.Skip")}</button>
    </div>`;

  const targets = `
    <div class="npca-targets hidden">
      ${(plan.options ?? []).map(o => `
        <button type="button" data-npca="target" data-target-id="${o.id}" ${o.id === plan.targetId ? "disabled" : ""}>
          ${esc(o.name)} <span class="npca-dim">${o.distance} ${units}</span>
        </button>`).join("")}
    </div>`;

  // Waiting for saving throws: who and what, plus the GM's buttons to settle each one without waiting.
  const waitingFor = waiting?.targets ?? (waiting?.target ? [{ id: "", name: waiting.target }] : []);
  const saveButtons = (status === STATUS.WAITING) && waitingFor.length ? waitingFor.map(w => `
    <div class="npca-buttons npca-save${waitingFor.length > 1 ? " npca-save-multi" : ""}">
      ${waitingFor.length > 1 ? `<span class="npca-save-name">${esc(w.name)}</span>` : ""}
      <button type="button" data-npca="savefailed" data-target-id="${w.id}"><i class="fa-solid fa-xmark"></i>
        ${t("NPCAUTOPILOT.Card.SaveFailed")}</button>
      <button type="button" data-npca="savesaved" data-target-id="${w.id}"><i class="fa-solid fa-shield"></i> ${t(waiting.onSave === "half"
        ? "NPCAUTOPILOT.Card.SaveSavedHalf" : "NPCAUTOPILOT.Card.SaveSavedNone")}</button>
    </div>`).join("") : "";
  const statusLine = status === STATUS.PENDING ? ""
    : (status === STATUS.WAITING) && waitingFor.length
      ? `<div class="npca-status"><i class="fa-solid fa-hourglass-half"></i> ${t(waitingFor.length > 1
        ? "NPCAUTOPILOT.Status.WaitingSaves" : "NPCAUTOPILOT.Status.WaitingSave",
        { target: esc(waitingFor.map(w => w.name).join(", ")), ability: abilityName(waiting.ability), dc: waiting.dc })}</div>`
      : `<div class="npca-status">${describeStatus(status, result, plan)}</div>`;
  const band = plan.band ? ` · ${t("NPCAUTOPILOT.Card.Int", { int: plan.int })}` : "";

  return `
    <div class="npc-autopilot-card status-${status}">
      <header><i class="fa-solid fa-robot"></i> <strong>${esc(plan.name)}</strong>
        <span class="npca-dim">· ${t(`NPCAUTOPILOT.Mode.${mode}`)} · ${t(`NPCAUTOPILOT.Tactics.${plan.tactics}`)}${band}</span></header>
      <p class="npca-plan">${line}</p>
      ${why ? `<p class="npca-why">${why}</p>` : ""}
      ${expect ? `<p class="npca-expect">${expect}</p>` : ""}
      ${notes}
      ${status === STATUS.PENDING ? buttons + targets : ""}
      ${statusLine}
      ${saveButtons}
    </div>`;
}

/** "Dexterity" for "dex" (dnd5e's own ability names, in the world's language). */
function abilityName(ability) {
  return CONFIG.DND5E.abilities[ability]?.label ?? ability;
}

/**
 * "Multiattack: 2× Scimitar, Dagger" or just "Longbow".
 */
export function describeAttacks(plan) {
  const esc = foundry.utils.escapeHTML;
  const groups = [];
  for ( const a of plan.attacks ?? [] ) {
    const label = a.mode === "thrown" ? t("NPCAUTOPILOT.Card.Thrown", { name: a.name }) : a.name;
    const last = groups.at(-1);
    if ( last?.label === label ) last.n++;
    else groups.push({ label, n: 1 });
  }
  const list = groups.map(g => `${g.n > 1 ? `${g.n}× ` : ""}<strong>${esc(g.label)}</strong>`).join(", ");
  return plan.multiattack ? `<strong>${esc(plan.multiattack.name)}</strong>: ${list}` : list;
}

/**
 * The line at the bottom of a card once it's no longer waiting.
 */
function describeStatus(status, result, plan) {
  const units = plan.reasonData?.units ?? "ft";
  switch ( status ) {
    case STATUS.RUNNING: return `<i class="fa-solid fa-spinner fa-spin"></i> ${t("NPCAUTOPILOT.Status.Running")}`;
    case STATUS.DONE: return describeResult(result, plan, units);
    case STATUS.SKIPPED: return t(plan.legendary ? "NPCAUTOPILOT.Status.LegendarySkipped" : "NPCAUTOPILOT.Status.skipped");
    case STATUS.STALE: return t(plan.legendary ? "NPCAUTOPILOT.Status.LegendaryStale" : "NPCAUTOPILOT.Status.stale");
    default: return t(`NPCAUTOPILOT.Status.${status}`);
  }
}

/**
 * "Moved 25 ft. Scimitar → Bob: 17 vs AC 16, hit for 7 damage (applied). Dagger → Bob: 9 vs AC 16, miss."
 */
function describeResult(result, plan, units) {
  if ( !result ) return t("NPCAUTOPILOT.Status.done");
  const esc = foundry.utils.escapeHTML;
  const parts = [];
  if ( result.stoodUp ) parts.push(t("NPCAUTOPILOT.Log.StoodUp"));
  if ( result.disengaged ) parts.push(t("NPCAUTOPILOT.Log.Disengaged", { feature: esc(result.disengaged) }));
  if ( result.fleeAction ) parts.push(t(result.fleeAction === "dash" ? "NPCAUTOPILOT.Log.Dashed" : "NPCAUTOPILOT.Log.DisengagedAction"));
  if ( result.moved ) parts.push(t("NPCAUTOPILOT.Log.Moved", { distance: result.moved, units }));
  if ( result.surrendered ) parts.push(t("NPCAUTOPILOT.Log.Surrendered"));
  if ( result.switched ) parts.push(t("NPCAUTOPILOT.Log.Switched", { planned: esc(result.switched.planned),
    used: esc(result.switched.used), target: esc(result.switched.target ?? "") }));
  if ( result.area?.lasting ) parts.push(t("NPCAUTOPILOT.Log.Lasting", { area: `<strong>${esc(result.area.name)}</strong>` }));
  if ( result.countered ) parts.push(t("NPCAUTOPILOT.Log.Countered", { spell: esc(result.countered) }));
  for ( const a of result.attacks ?? [] ) {
    if ( a.countered ) { parts.push(t("NPCAUTOPILOT.Log.Countered", { spell: esc(a.name) })); continue; }
    if ( !a.attacked ) continue;
    const outcome = (!a.hit ? t(a.blocked ? "NPCAUTOPILOT.Log.Blocked" : "NPCAUTOPILOT.Log.Miss")
      : t(a.applied ? "NPCAUTOPILOT.Log.HitApplied" : "NPCAUTOPILOT.Log.Hit", { damage: a.damage }))
      + (a.halved ? t("NPCAUTOPILOT.Log.Halved") : "");
    if ( a.save ) {
      // "Sacred Flame → Bob: Dexterity save 12 vs DC 13, failed: 9 damage (applied)."
      const how = a.save.by === "gm" ? t("NPCAUTOPILOT.Log.SaveByGM") : a.save.by === "rule" ? t("NPCAUTOPILOT.Log.SaveAuto")
        : (a.save.total !== null ? t("NPCAUTOPILOT.Log.SaveRoll", { total: a.save.total, dc: a.save.dc }) : "")
        + (a.save.resisted ? t("NPCAUTOPILOT.Log.SaveResisted") : "");
      const outcomeKey = !a.save.outcome ? null
        : a.save.outcome === "failed" ? (a.noDamage ? "NPCAUTOPILOT.Log.SaveFailedPlain" : "NPCAUTOPILOT.Log.SaveFailed")
        : (a.damage ? "NPCAUTOPILOT.Log.SaveHalf" : "NPCAUTOPILOT.Log.SaveNone");
      if ( outcomeKey ) parts.push(t("NPCAUTOPILOT.Log.Save", { attack: esc(a.name), target: esc(a.targetName ?? ""),
        ability: abilityName(a.save.ability), how, outcome: t(outcomeKey, { damage: a.damage })
          + (a.applied ? ` ${t("NPCAUTOPILOT.Log.Applied")}` : "") }));
      // A save feature's extra effect on a failure (Devour Intellect: Stunned), or one the GM resolves (Steal Body).
      if ( a.conditions?.length ) parts.push(t("NPCAUTOPILOT.Log.Conditions", { target: esc(a.targetName ?? ""),
        conditions: a.conditions.map(esc).join(", ") }));
      if ( a.special ) parts.push(t("NPCAUTOPILOT.Log.Special", { attack: esc(a.name), target: esc(a.targetName ?? "") }));
    } else if ( a.autoHit ) {
      parts.push(t("NPCAUTOPILOT.Log.AutoHit", { attack: esc(a.name), target: esc(a.targetName ?? ""), outcome,
        darts: a.darts ? t("NPCAUTOPILOT.Log.Darts", { count: a.darts }) : "" }));
    } else {
      parts.push(t("NPCAUTOPILOT.Log.Attack", { attack: esc(a.name), target: esc(a.targetName ?? ""), total: a.total, ac: a.ac,
        outcome: (a.critical ? `${t("NPCAUTOPILOT.Log.Crit")} ` : "") + outcome }));
    }
    // A downed character: failed death saves added (or, with "Apply damage" off, a reminder to add them).
    if ( a.died ) parts.push(t("NPCAUTOPILOT.Log.Died", { target: esc(a.targetName ?? "") }));
    else if ( a.deathFailures ) parts.push(t("NPCAUTOPILOT.Log.DeathFailures", { target: esc(a.targetName ?? ""), count: a.deathFailures }));
    else if ( a.hit && a.note2 ) parts.push(t(a.note2, { target: esc(a.targetName ?? "") }));
  }
  // Healing: "Cure Wounds → Cultist: 8 HP (applied)."
  for ( const h of result.heals ?? [] ) {
    if ( h.note ) { parts.push(t(h.note, { name: esc(h.name), target: esc(h.targetName ?? "") })); continue; }
    if ( !h.used ) continue;
    parts.push(t(h.applied ? "NPCAUTOPILOT.Log.HealApplied" : "NPCAUTOPILOT.Log.Healed",
      { name: esc(h.name), target: esc(h.targetName ?? ""), heal: h.healed }));
  }
  for ( const note of new Set((result.attacks ?? []).map(a => a.note).filter(Boolean)) ) parts.push(t(note));
  if ( result.note ) parts.push(t(result.note));
  if ( result.stopped ) parts.push(t(`NPCAUTOPILOT.Status.${result.stopped === "moved" || result.stopped === "used"
    ? STATUS.TAKEN_OVER : STATUS.STOPPED}`));
  return parts.map(p => `<div>${p}</div>`).join("") || t("NPCAUTOPILOT.Status.done");
}
