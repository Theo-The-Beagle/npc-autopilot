/**
 * NPC Autopilot: the optional AI brain (Stage 7).
 *
 * For a creature whose token is set to Brain "AI", the turn is chosen by a language model instead of by the
 * planner's scores. It never invents a move: the planner first works out every option the creature really has
 * (each target and way of attacking, an area spell, a heal, pulling back, which enemy to walk towards), the same list
 * behind the card's "Next option", and the model picks one of those by its id. So whatever it picks is legal: the
 * planner builds that option exactly as it would have built it itself.
 *
 * The model gets what the creature knows: its own name, type, HP, Intelligence, tactics and the GM's personality note,
 * the enemies it can see (how hurt they look, how far, casting or concentrating, down), its allies, and the options.
 * It answers with JSON: {"choice": "<id>", "why": "<short reason>", "say": "<optional line of speech>"}.
 *
 * If anything goes wrong (no server set up, no answer before the timeout, an answer that isn't one of the options),
 * the planner's own choice is used, and the card says so. The game never waits on the model for longer than the
 * timeout.
 *
 * Any server that speaks the OpenAI chat format works: LiteLLM, OpenAI, OpenRouter, Ollama, LM Studio. The GM sets the
 * address and model in the module settings (a GM-only menu). The API key is kept in the GM's own browser (a "client"
 * setting), so it is never stored in the world where players could read it.
 */

import { MODULE_ID, t, isRunnerGM } from "./constants.js";
import { buildPlan, distanceBetween } from "./planner.js";
import { takeSnapshot } from "./snapshot.js";
import { getTactics } from "./token-config.js";

/** Token flags for the brain (the robot dialog). */
export const BRAIN_FLAGS = { BRAIN: "brain", PERSONALITY: "personality" };
export const BRAINS = { RULES: "rules", AI: "ai" };

/** The token's brain: "rules" (the default) or "ai". */
export function getBrain(tokenDoc) {
  return tokenDoc.getFlag(MODULE_ID, BRAIN_FLAGS.BRAIN) === BRAINS.AI ? BRAINS.AI : BRAINS.RULES;
}

/** The GM's personality note for this token ("" if none). */
export function getPersonality(tokenDoc) {
  return String(tokenDoc.getFlag(MODULE_ID, BRAIN_FLAGS.PERSONALITY) ?? "").trim();
}

/** Is a server set up? (Address and model; some servers need no key.) */
export function aiReady() {
  return !!(game.settings.get(MODULE_ID, "aiUrl") && game.settings.get(MODULE_ID, "aiModel"));
}

/* -------------------------------------------- */
/*  Choosing a turn                              */
/* -------------------------------------------- */

/**
 * Let the model choose this turn's plan. Returns the plan to play: the model's choice, built by the planner, or the
 * planner's own plan (with a note saying why) if the model couldn't be used.
 * @param {TokenDocument} tokenDoc
 * @param {Combat} combat
 * @param {object} plan          The planner's own plan for this turn (buildPlan, rank 0).
 * @param {object} [options]
 * @param {() => boolean} [options.live]   False once the turn has ended or the GM took over: the answer is dropped.
 * @returns {Promise<object>}
 */
export async function chooseWithAI(tokenDoc, combat, plan, { live=() => true }={}) {
  if ( getBrain(tokenDoc) !== BRAINS.AI ) return plan;
  if ( !aiReady() ) return noted(plan, "NPCAUTOPILOT.AI.NotSetUp");

  const choices = listChoices(tokenDoc, combat, plan);
  if ( !choices.length ) return plan; // Nothing to decide (stunned, nobody to fight...): the planner's card says why.

  let answer;
  try {
    answer = await ask(buildMessages(tokenDoc, combat, choices));
  } catch(err) {
    console.warn(`${MODULE_ID} | AI brain: ${err.message}`);
    return noted(plan, err.name === "AbortError" ? "NPCAUTOPILOT.AI.TimedOut" : "NPCAUTOPILOT.AI.Failed");
  }
  if ( !live() ) return plan;

  // The legality check: the answer must name one of the options we offered (by its number).
  const picked = choices[Number(String(answer?.choice ?? "").match(/\d+/)?.[0]) - 1];
  if ( !picked ) {
    console.warn(`${MODULE_ID} | AI brain: "${answer?.choice}" is not one of the options`, answer);
    return noted(plan, "NPCAUTOPILOT.AI.NotAnOption");
  }

  // Build exactly that option with the planner. If it comes back different (the battlefield changed while we
  // waited), play the planner's own plan instead.
  const chosen = picked.build();
  if ( !chosen || !picked.matches(chosen) ) return noted(plan, "NPCAUTOPILOT.AI.NotAnOption");
  chosen.ai = { why: clip(answer.why, 160), say: clip(answer.say, 200), model: game.settings.get(MODULE_ID, "aiModel") };
  return chosen;
}

/** The planner's plan, with a note on the card (the AI couldn't be used this turn). */
function noted(plan, key) {
  return { ...plan, notes: [...(plan.notes ?? []), key], aiFailed: key };
}

/** Trim the model's text to a sensible length, on one line. */
function clip(text, max) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Every option the creature has this turn, each with an id for the model, a description, and how to build it.
 *   - the planner's ranked options (each target and way of attacking, area spells, heals), best first;
 *   - "flee": pulling back (or giving up), when the planner's morale check says it's an option;
 *   - "towards|<id>": with nobody in reach, which enemy to head for.
 * @returns {{id: string, text: string, build: () => object, matches: (p: object) => boolean}[]}
 */
function listChoices(tokenDoc, combat, plan) {
  const choices = [];
  let fleeChoice = null;
  let ranked = plan;
  if ( ["flee", "surrender"].includes(plan.kind) ) {
    choices.push({ id: "flee", text: t(plan.kind === "surrender" ? "NPCAUTOPILOT.AI.Surrender" : "NPCAUTOPILOT.AI.Flee"),
      build: () => plan, matches: p => p === plan });
    ranked = buildPlan(tokenDoc, combat, { skipFlee: true }); // What it would do if it stood and fought.
  }
  for ( const r of ranked.ranking ?? [] ) {
    choices.push({ id: r.choice, text: r.name, score: r.score,
      build: () => buildPlan(tokenDoc, combat, { choice: r.choice, skipFlee: true }),
      matches: p => p.choice === r.choice });
  }
  // Pulling back, even when the morale rules wouldn't: a cowardly personality may want it. Listed last (it's never
  // what the rules would pick), and only when it makes sense: some enemy could get to it and attack next turn, and the
  // retreat takes it a real distance (at least half its speed). Otherwise a model offered it picks it for no reason and
  // wastes its turn, Dashing 5 ft. (Not offered to mindless creatures or ones set to "Fights to the death": buildPlan
  // returns no flee plan for them.)
  if ( !choices.some(c => c.id === "flee") && underThreat(tokenDoc, combat) ) {
    const flee = buildPlan(tokenDoc, combat, { choice: "flee", forceFlee: true });
    const speed = takeSnapshot(tokenDoc, combat)?.self.speed ?? 0;
    if ( (flee.kind === "flee") && (flee.moveCost >= speed / 2) && (flee.moveCost > 0) ) {
      const units = canvas.scene?.grid.units || "ft";
      fleeChoice = { id: "flee", text: t("NPCAUTOPILOT.AI.PullBack", { distance: flee.moveCost, units }),
        build: () => flee, matches: p => p === flee };
    }
  }
  if ( !(ranked.ranking?.length) && (ranked.kind === "move" || ranked.kind === "none") ) {
    for ( const o of (ranked.options ?? []).slice(0, 6) ) {
      choices.push({ id: `towards|${o.id}`, text: t("NPCAUTOPILOT.AI.Towards", { name: o.name }),
        build: () => ({ ...buildPlan(tokenDoc, combat, { targetId: o.id, skipFlee: true }), aiTarget: true }),
        matches: p => p.targetId === o.id });
    }
  }
  if ( fleeChoice ) choices.push(fleeChoice);
  return choices;
}

/**
 * Could an enemy get to this creature and attack it in melee on its next turn (its speed plus its reach)? The same
 * test the morale rules use before they let anything flee.
 */
function underThreat(tokenDoc, combat) {
  const snap = takeSnapshot(tokenDoc, combat);
  if ( !snap ) return false;
  const here = { x: tokenDoc.x, y: tokenDoc.y };
  return snap.enemies.some(e => e.able && (distanceBetween(snap, here, e) <= e.speed + e.reach));
}

/* -------------------------------------------- */
/*  The prompt                                   */
/* -------------------------------------------- */

/** How hurt a creature looks, in words (the model doesn't get exact HP for enemies). */
function looks(hp, max, downed) {
  if ( downed || hp <= 0 ) return "down (unconscious, dying)";
  const f = max ? hp / max : 1;
  return f >= 1 ? "unhurt" : f > 0.5 ? "hurt" : f > 0.25 ? "badly hurt" : "nearly dead";
}

/**
 * The chat messages for the model: a fixed system message (the rules of the game it's playing), and the creature's
 * situation and options.
 */
function buildMessages(tokenDoc, combat, choices) {
  const snap = takeSnapshot(tokenDoc, combat);
  const self = snap.self;
  const actor = tokenDoc.actor;
  const units = snap.grid.units || "ft";
  const here = { x: tokenDoc.x, y: tokenDoc.y };
  const dist = other => Math.round(distanceBetween(snap, here, other));
  const type = actor.system.details?.type?.value ?? "creature";
  const personality = getPersonality(tokenDoc);

  const lines = [
    `You are ${self.name}, a ${type} (Intelligence ${self.int}, fights as a ${getTactics(tokenDoc)}).`,
    personality ? `Personality: ${personality}` : null,
    `Your health: ${self.hp}/${self.hpMax} HP${self.conditions.prone ? ", prone" : ""}.`,
    "",
    "Enemies you can see:",
    ...snap.enemies.map(e => `- ${e.name}: ${looks(e.hp, e.hpMax, e.downed)}, ${dist(e)} ${units} away`
      + `${e.caster ? ", casts spells" : ""}${e.concentrating ? ", concentrating on a spell" : ""}`),
    snap.allies.length ? "Your allies:" : null,
    ...snap.allies.map(a => `- ${a.name}: ${looks(Number(a.actor.system.attributes?.hp?.value) || 0,
      Number(a.actor.system.attributes?.hp?.max) || 0, a.downed)}`),
    "",
    "Your options this turn (choose exactly one by its number; the first is what a careful tactician would do):",
    ...choices.map((c, n) => `${n + 1}. ${c.text}`)
  ].filter(l => l !== null);

  const system = [
    "You choose one turn for a creature in a Dungeons & Dragons 5e fight, playing it in character.",
    "Pick exactly one of the numbered options. Stay true to the creature's nature and personality: a cowardly",
    "creature may run, a proud one may go for the strongest foe, a cunning one for the weakest or a spellcaster.",
    "Only pull back if it is in real danger or its nature is to run: pulling back means no attack this turn.",
    "The line it says must fit the option you chose (an attack line for an attack, never talk of healing when",
    "it attacks).",
    `Write "why" and the line in ${language()}.`,
    "Reply with JSON only, no other text:",
    '{"choice": <option number>, "why": "<reason in under 15 words>", "say": "<a short line it shouts or says as it does the chosen option, in character>"}'
  ].join(" ");
  return [{ role: "system", content: system }, { role: "user", content: lines.join("\n") }];
}

/**
 * The game's language in English words ("English", "French"...), for the prompt: small models sometimes drift into
 * another language (Qwen into Chinese) unless told which one to use.
 */
function language() {
  const code = game.i18n.lang || "en";
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || "English";
  } catch(err) {
    return "English";
  }
}

/* -------------------------------------------- */
/*  The call                                     */
/* -------------------------------------------- */

/**
 * The chat completions address: the setting as typed, with "/chat/completions" added (and "/v1" before it if the
 * GM gave just the server's address).
 */
export function endpoint() {
  let url = String(game.settings.get(MODULE_ID, "aiUrl") ?? "").trim().replace(/\/+$/, "");
  if ( !/\/chat\/completions$/.test(url) ) url = /\/v\d+$/.test(url) ? `${url}/chat/completions` : `${url}/v1/chat/completions`;
  return url;
}

/**
 * Ask the model. Resolves to the parsed JSON answer; throws on a network error, a bad status, the timeout
 * (AbortError) or an answer with no JSON in it.
 * @param {{role: string, content: string}[]} messages
 */
/**
 * The sign-in header for the AI server, from this browser's saved settings:
 * - a Cloudflare Access service token (client ID and secret), for a server behind Cloudflare Access. It is sent in
 *   the Authorization header as {"cf-access-client-id": ..., "cf-access-client-secret": ...}; the Access application
 *   must be told to read service tokens from that header (README, "Locking the server with Cloudflare Access").
 *   Authorization is used, not Cloudflare's usual CF-Access-Client-Id/Secret pair, because browsers only send extra
 *   headers the server agrees to, and servers such as Ollama agree to Authorization but not to Cloudflare's names.
 * - otherwise an API key, as "Bearer <key>" (OpenAI, OpenRouter, LiteLLM).
 * @returns {object}
 */
function authHeaders() {
  const id = game.settings.get(MODULE_ID, "aiAccessId");
  const secret = game.settings.get(MODULE_ID, "aiAccessSecret");
  if ( id && secret ) return { Authorization: JSON.stringify({ "cf-access-client-id": id, "cf-access-client-secret": secret }) };
  const key = game.settings.get(MODULE_ID, "aiKey");
  return key ? { Authorization: `Bearer ${key}` } : {};
}

export async function ask(messages) {
  const headers = authHeaders();
  const seconds = Number(game.settings.get(MODULE_ID, "aiTimeout")) || 10;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), seconds * 1000);
  // max_tokens leaves room for "thinking" models (DeepSeek R1, Qwen 3), which reason out loud before answering.
  // response_format asks for strict JSON (Ollama, OpenAI, OpenRouter and LiteLLM support it); a server that
  // refuses it (HTTP 400) is asked again without it.
  const send = strict => fetch(endpoint(), {
    method: "POST",
    signal: controller.signal,
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ model: game.settings.get(MODULE_ID, "aiModel"), messages, temperature: 0.7, max_tokens: 1500,
      ...(strict ? { response_format: { type: "json_object" } } : {}) })
  });
  try {
    let response = await send(true);
    if ( response.status === 400 ) response = await send(false);
    if ( !response.ok ) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const data = await response.json();
    return readAnswer(data?.choices?.[0]?.message?.content);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The {choice, why, say} in a model's reply. A thinking model's reasoning comes first, in <think>...</think>: dropped
 * (it can contain braces of its own). Models sometimes wrap the JSON in ```json fences or add a sentence, so the
 * {...} is taken from the reply; and small models sometimes break the JSON (a quote mark inside the line it says),
 * so if it won't parse, the three fields are read out of it one by one.
 * @param {string} content
 * @returns {{choice: *, why: string, say: string}}
 */
export function readAnswer(content) {
  const text = String(content ?? "").replace(/<think>[\s\S]*?<\/think>/gi, "");
  const match = text.match(/\{[\s\S]*\}/);
  if ( !match ) throw new Error(`no JSON in the reply: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(match[0]);
  } catch(err) {
    const choice = match[0].match(/"choice"\s*:\s*"?(\d+)/)?.[1];
    if ( !choice ) throw new Error(`unreadable reply: ${match[0].slice(0, 200)}`);
    const field = name => match[0].match(new RegExp(`"${name}"\\s*:\\s*"([\\s\\S]*?)"\\s*(?:,\\s*"\\w+"\\s*:|\\}\\s*$)`))?.[1] ?? "";
    return { choice: Number(choice), why: field("why"), say: field("say") };
  }
}

/**
 * Settings menu "Test the connection": a tiny request; resolves to the model's reply or throws.
 */
export async function testConnection() {
  return ask([{ role: "system", content: 'Reply with JSON only: {"choice": 1, "why": "", "say": ""}' },
    { role: "user", content: "Test." }]);
}

/**
 * Hook: combatStart. If any creature in the fight thinks with the AI, send the server a tiny request now, so a local
 * model (Ollama) is loaded before the first AI turn instead of during it (loading can take half a minute). The answer
 * is ignored; nothing waits for it. Active GM only.
 * @param {Combat} combat
 */
export function warmUp(combat) {
  if ( !isRunnerGM() || !aiReady() ) return;
  if ( !combat.combatants.some(c => c.token && (getBrain(c.token) === BRAINS.AI)) ) return;
  testConnection().catch(() => {});
}

/* -------------------------------------------- */
/*  Speech                                       */
/* -------------------------------------------- */

/**
 * The creature's line, if the model gave one and "Creatures speak their AI lines" is on: an in-character chat message
 * from the token (with Foundry's speech bubble), seen by everyone.
 * @param {TokenDocument} tokenDoc
 * @param {object} plan
 */
export async function speak(tokenDoc, plan) {
  const line = plan?.ai?.say;
  if ( !line || !game.settings.get(MODULE_ID, "aiSpeak") ) return;
  await ChatMessage.implementation.create({
    content: foundry.utils.escapeHTML(line),
    speaker: ChatMessage.getSpeaker({ token: tokenDoc }),
    style: CONST.CHAT_MESSAGE_STYLES.IC
  }, { chatBubble: true });
}

/* -------------------------------------------- */
/*  Settings menu                                */
/* -------------------------------------------- */

/**
 * The GM-only "AI brain" settings window: address, model, key (kept in this browser only), timeout, and a Test
 * button.
 */
export class AISettings extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "npca-ai-settings",
    tag: "form",
    window: { title: "NPCAUTOPILOT.AI.MenuTitle", icon: "fa-solid fa-brain" },
    position: { width: 520 },
    form: { handler: AISettings.#onSubmit, closeOnSubmit: true },
    actions: { test: AISettings.#onTest }
  };

  /** The form, built here rather than from a template file. The key field is never filled in: it only shows
   *  whether a key is saved in this browser. */
  async _renderHTML() {
    const esc = foundry.utils.escapeHTML;
    const hasKey = !!game.settings.get(MODULE_ID, "aiKey");
    const hasSecret = !!game.settings.get(MODULE_ID, "aiAccessSecret");
    return `
      <p class="hint">${t("NPCAUTOPILOT.AI.MenuHint")}</p>
      <div class="form-group">
        <label>${t("NPCAUTOPILOT.AI.Url")}</label>
        <input type="text" name="url" value="${esc(game.settings.get(MODULE_ID, "aiUrl"))}" placeholder="https://litellm.example.com">
      </div>
      <p class="hint">${t("NPCAUTOPILOT.AI.UrlHint")}</p>
      <div class="form-group">
        <label>${t("NPCAUTOPILOT.AI.Model")}</label>
        <input type="text" name="model" value="${esc(game.settings.get(MODULE_ID, "aiModel"))}" placeholder="gpt-4o-mini">
      </div>
      <div class="form-group">
        <label>${t("NPCAUTOPILOT.AI.Key")}</label>
        <input type="password" name="key" value="" autocomplete="off"
          placeholder="${t(hasKey ? "NPCAUTOPILOT.AI.KeySaved" : "NPCAUTOPILOT.AI.KeyNone")}">
      </div>
      ${hasKey ? `<div class="form-group"><label>${t("NPCAUTOPILOT.AI.ClearKey")}</label><input type="checkbox" name="clearKey"></div>` : ""}
      <p class="hint">${t("NPCAUTOPILOT.AI.KeyHint")}</p>
      <div class="form-group">
        <label>${t("NPCAUTOPILOT.AI.AccessId")}</label>
        <input type="text" name="accessId" value="${esc(game.settings.get(MODULE_ID, "aiAccessId"))}" autocomplete="off">
      </div>
      <div class="form-group">
        <label>${t("NPCAUTOPILOT.AI.AccessSecret")}</label>
        <input type="password" name="accessSecret" value="" autocomplete="off"
          placeholder="${t(hasSecret ? "NPCAUTOPILOT.AI.KeySaved" : "NPCAUTOPILOT.AI.AccessNone")}">
      </div>
      ${hasSecret ? `<div class="form-group"><label>${t("NPCAUTOPILOT.AI.ClearAccess")}</label><input type="checkbox" name="clearAccess"></div>` : ""}
      <p class="hint">${t("NPCAUTOPILOT.AI.AccessHint")}</p>
      <div class="form-group">
        <label>${t("NPCAUTOPILOT.AI.Timeout")}</label>
        <input type="number" name="timeout" min="2" max="60" step="1" value="${Number(game.settings.get(MODULE_ID, "aiTimeout")) || 10}">
      </div>
      <footer class="form-footer">
        <button type="button" data-action="test"><i class="fa-solid fa-plug"></i> ${t("NPCAUTOPILOT.AI.Test")}</button>
        <button type="submit"><i class="fa-solid fa-floppy-disk"></i> ${t("NPCAUTOPILOT.Dialog.Save")}</button>
      </footer>`;
  }

  _replaceHTML(result, content) {
    content.innerHTML = result;
  }

  /** Save: the address, model and timeout for the world; the key (if one was typed) in this browser only. */
  static async #onSubmit(event, form, formData) {
    const data = formData.object;
    await game.settings.set(MODULE_ID, "aiUrl", String(data.url ?? "").trim());
    await game.settings.set(MODULE_ID, "aiModel", String(data.model ?? "").trim());
    await game.settings.set(MODULE_ID, "aiTimeout", Math.max(2, Number(data.timeout) || 10));
    if ( data.clearKey ) await game.settings.set(MODULE_ID, "aiKey", "");
    else if ( data.key ) await game.settings.set(MODULE_ID, "aiKey", String(data.key).trim());
    // The Cloudflare Access service token: also this browser only.
    if ( data.clearAccess ) {
      await game.settings.set(MODULE_ID, "aiAccessId", "");
      await game.settings.set(MODULE_ID, "aiAccessSecret", "");
    } else {
      await game.settings.set(MODULE_ID, "aiAccessId", String(data.accessId ?? "").trim());
      if ( data.accessSecret ) await game.settings.set(MODULE_ID, "aiAccessSecret", String(data.accessSecret).trim());
    }
  }

  /** Test: save what's in the form first, then send a tiny request and say what came back. */
  static async #onTest(event, target) {
    const data = new foundry.applications.ux.FormDataExtended(this.element).object;
    await AISettings.#onSubmit.call(this, event, this.element, { object: data });
    target.disabled = true;
    try {
      await testConnection();
      ui.notifications.info(t("NPCAUTOPILOT.AI.TestOK", { model: game.settings.get(MODULE_ID, "aiModel") }));
    } catch(err) {
      ui.notifications.error(t("NPCAUTOPILOT.AI.TestFailed", { error: err.name === "AbortError" ? t("NPCAUTOPILOT.AI.TimedOut") : err.message }));
    } finally {
      target.disabled = false;
      this.render();
    }
  }
}
