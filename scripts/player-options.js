/**
 * Player options (Stage 4): a small window that shows a player character's owner what it can do right now, so
 * nobody has to re-read the sheet on their turn.
 *
 * - It opens by itself at the start of a player character's turn, on that player's screen and the GM's (each client
 *   decides for itself; nothing is sent between them). It can be opened any time from the token controls button or
 *   the hotkey (Ctrl+Alt+O).
 * - It never acts for the player. Clicking an attack uses it the way the sheet does: dnd5e's own dialog opens on the
 *   player's screen and the player rolls.
 * - It never shows an enemy's AC or HP: only names, and whether they're in reach or range.
 * - Reach, range and line of sight use the same rules as the NPCs (planner.js distanceBetween, snapshot.js canSee),
 *   so a player and the autopilot always agree on who can be hit from where.
 */
import { MODULE_ID, t } from "./constants.js";
import { listAttacks } from "./actions.js";
import { areEnemies, canSee, isDown } from "./snapshot.js";
import { distanceBetween } from "./planner.js";

const { ApplicationV2 } = foundry.applications.api;

/* -------------------------------------------- */
/*  Reading the character                        */
/* -------------------------------------------- */

/**
 * Movement this turn. Foundry 14 records every move a token makes during combat in TokenDocument#movementHistory, each
 * waypoint with the `cost` of getting there (difficult terrain and diagonals counted as on the map), and dnd5e clears
 * that history at the start of each combatant's turn. So what's been walked this turn is the sum of those costs.
 * @param {TokenDocument} tokenDoc
 * @returns {{speed: number, used: number, left: number, units: string, inCombat: boolean, other: string[]}}
 */
export function movementLeft(tokenDoc) {
  const movement = tokenDoc.actor?.system.attributes?.movement ?? {};
  const speed = Number(movement.walk) || 0;
  const inCombat = !!tokenDoc.combatant?.combat?.started;
  const used = inCombat ? (tokenDoc.movementHistory ?? []).reduce((sum, w) => sum + (Number(w.cost) || 0), 0) : 0;
  // Other speeds it has (fly, swim, climb, burrow), shown as they are.
  const other = ["fly", "swim", "climb", "burrow"]
    .filter(k => Number(movement[k]) > 0)
    .map(k => `${game.i18n.localize(CONFIG.DND5E.movementTypes[k]?.label ?? CONFIG.DND5E.movementTypes[k] ?? k)} ${movement[k]}`);
  return { speed, used, left: Math.max(0, speed - used), units: movement.units ?? tokenDoc.parent?.grid.units ?? "ft",
    inCombat, other };
}

/**
 * Enemies this character's token can see, with how far away each is.
 * Enemies are tokens on the other side (hostile against friendly), not dead or down. "Can see" is the NPCs' rule:
 * not hidden by the GM, not invisible (unless it has truesight or blindsight), and no wall that blocks sight between
 * them. Distances are the 5e way on a square grid (spaces between the nearest squares each covers).
 * @param {TokenDocument} tokenDoc
 * @returns {{id: string, name: string, distance: number}[]}  Nearest first.
 */
export function visibleEnemies(tokenDoc) {
  const scene = tokenDoc.parent;
  const self = tokenDoc.object;
  if ( !self ) return [];
  const snap = { grid: scene.grid, self: { tokenDoc } }; // What distanceBetween needs.
  const out = [];
  for ( const other of scene.tokens ) {
    if ( (other === tokenDoc) || !other.actor || !other.object ) continue;
    if ( !areEnemies(tokenDoc, other) ) continue;
    if ( isDown(other.combatant ?? { actor: other.actor, token: other }) ) continue;
    if ( !canSee(self, other.object) ) continue;
    out.push({ id: other.id, name: other.name, distance: distanceBetween(snap, { x: tokenDoc.x, y: tokenDoc.y }, { tokenDoc: other }) });
  }
  return out.sort((a, b) => a.distance - b.distance);
}

/**
 * The character's attacks with an action, as a player reads them on the sheet, plus who they can hit right now.
 * @param {TokenDocument} tokenDoc
 * @returns {object[]} {itemId, activityId, name, img, toHit, damage, rangeText, inReach: string[], longRange: string[]}
 */
export function attackOptions(tokenDoc) {
  const actor = tokenDoc.actor;
  const enemies = visibleEnemies(tokenDoc);
  const units = tokenDoc.parent?.grid.units ?? "ft";
  return listAttacks(actor).map(a => {
    const item = actor.items.get(a.itemId);
    const activity = item?.system.activities?.get(a.activityId);
    // dnd5e's own labels, as the sheet shows them: "+5", and "1d8 + 3" with the damage type.
    const toHit = activity?.labels?.toHit ?? (a.toHit >= 0 ? `+${a.toHit}` : `${a.toHit}`);
    const damage = (activity?.labels?.damage ?? []).map(d => {
      const type = CONFIG.DND5E.damageTypes[d.damageType]?.label ?? d.damageType ?? "";
      return `${d.formula}${type ? ` ${type.toLowerCase?.() ?? type}` : ""}`;
    }).join(" + ");
    // Reach and range, the way the sheet writes them.
    const parts = [];
    if ( a.type === "melee" ) parts.push(t("NPCAUTOPILOT.Options.Reach", { reach: a.reach, units }));
    if ( a.range ) {
      const r = a.long && (a.long > a.range) ? `${a.range}/${a.long}` : `${a.range}`;
      parts.push(t(a.thrown ? "NPCAUTOPILOT.Options.Thrown" : "NPCAUTOPILOT.Options.Range", { range: r, units }));
    }
    // Who it can hit from where the token stands now. Melee: within reach. Ranged or thrown: within normal range,
    // or out to long range with disadvantage.
    const inReach = [];
    const longRange = [];
    for ( const e of enemies ) {
      if ( (a.type === "melee") && (e.distance <= a.reach) ) inReach.push(e.name);
      else if ( a.range && (e.distance <= a.range) ) inReach.push(e.name);
      else if ( a.long && (e.distance <= a.long) ) longRange.push(e.name);
    }
    return { itemId: a.itemId, activityId: a.activityId, name: a.name, img: item?.img, toHit, damage,
      rangeText: parts.join(t("NPCAUTOPILOT.Options.Or")), inReach, longRange };
  });
}

/* -------------------------------------------- */
/*  The window                                   */
/* -------------------------------------------- */

/**
 * The options window. One per client, showing one token at a time.
 * ApplicationV2 (Foundry 14): _prepareContext gathers the data, _renderHTML returns the content, _replaceHTML puts it
 * in the window. Buttons with data-action="use" call PlayerOptions.#onUse.
 */
export class PlayerOptions extends ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "npca-player-options",
    classes: ["npca-options"],
    window: { title: "NPCAUTOPILOT.Options.Title", icon: "fa-solid fa-list-check", resizable: true },
    position: { width: 380, height: "auto", top: 90, left: 110 },
    actions: { use: PlayerOptions.#onUse }
  };

  /** The one window on this client. */
  static #instance = null;

  /** The token it shows. */
  tokenDoc = null;

  /** Opened by the turn starting (closed again when that turn ends), rather than by the player. */
  autoOpened = false;

  /**
   * Show the options for a token (opening the window, or switching it to this token).
   * @param {TokenDocument} tokenDoc
   * @param {object} [options]
   * @param {boolean} [options.auto]   Opened because its turn started.
   */
  static show(tokenDoc, { auto=false }={}) {
    const app = PlayerOptions.#instance ??= new PlayerOptions();
    // A window the player opened themselves stays "theirs" (it doesn't close when the turn ends).
    app.autoOpened = auto && (!app.rendered || app.autoOpened);
    app.tokenDoc = tokenDoc;
    app.render({ force: true });
    return app;
  }

  /** The window, if it's open on this client. */
  static get current() {
    const app = PlayerOptions.#instance;
    return app?.rendered ? app : null;
  }

  /** Redraw if open (something on the board changed), at most a few times a second. */
  static refresh = foundry.utils.debounce(() => {
    const app = PlayerOptions.current;
    if ( !app ) return;
    if ( !app.tokenDoc?.parent?.tokens.has(app.tokenDoc.id) ) return app.close();
    app.render();
  }, 150);

  /** @override */
  get title() {
    return this.tokenDoc ? t("NPCAUTOPILOT.Options.TitleFor", { name: this.tokenDoc.name }) : super.title;
  }

  /** @override */
  async _prepareContext() {
    const tokenDoc = this.tokenDoc;
    if ( !tokenDoc?.actor ) return { empty: true };
    return {
      canUse: tokenDoc.actor.isOwner,
      movement: movementLeft(tokenDoc),
      attacks: attackOptions(tokenDoc)
    };
  }

  /** @override */
  async _renderHTML(context) {
    const esc = foundry.utils.escapeHTML;
    if ( context.empty ) return `<p class="npca-none">${t("NPCAUTOPILOT.Options.NoToken")}</p>`;
    const m = context.movement;
    const move = m.inCombat
      ? t("NPCAUTOPILOT.Options.MovementLeft", { left: m.left, speed: m.speed, units: m.units })
      : t("NPCAUTOPILOT.Options.Speed", { speed: m.speed, units: m.units });
    const otherSpeeds = m.other.length ? ` <span class="npca-dim">(${esc(m.other.join(", "))})</span>` : "";

    const who = a => {
      if ( a.inReach.length ) return `<div class="npca-who npca-ok">${t("NPCAUTOPILOT.Options.CanHit", { names: esc(a.inReach.join(", ")) })}</div>`
        + (a.longRange.length ? `<div class="npca-who npca-warn">${t("NPCAUTOPILOT.Options.LongRange", { names: esc(a.longRange.join(", ")) })}</div>` : "");
      if ( a.longRange.length ) return `<div class="npca-who npca-warn">${t("NPCAUTOPILOT.Options.LongRange", { names: esc(a.longRange.join(", ")) })}</div>`;
      return `<div class="npca-who npca-dim">${t("NPCAUTOPILOT.Options.NobodyInReach")}</div>`;
    };
    const attacks = context.attacks.length ? context.attacks.map(a => `
      <li class="npca-option">
        <button type="button" data-action="use" data-item-id="${a.itemId}" data-activity-id="${a.activityId}"
          ${context.canUse ? "" : "disabled"} data-tooltip="${t("NPCAUTOPILOT.Options.UseHint")}">
          <img src="${esc(a.img ?? "icons/svg/sword.svg")}" alt="">
          <span class="npca-name">${esc(a.name)}</span>
        </button>
        <div class="npca-stats">${esc(a.toHit)} ${t("NPCAUTOPILOT.Options.ToHit")}${a.damage ? `, ${esc(a.damage)}` : ""}${a.rangeText ? ` · ${esc(a.rangeText)}` : ""}</div>
        ${who(a)}
      </li>`).join("") : `<li class="npca-none">${t("NPCAUTOPILOT.Options.NoAttacks")}</li>`;

    return `
      <div class="npca-move"><i class="fa-solid fa-person-walking"></i> ${move}${otherSpeeds}</div>
      <h3>${t("NPCAUTOPILOT.Options.Attacks")}</h3>
      <ul class="npca-list">${attacks}</ul>`;
  }

  /** @override */
  _replaceHTML(result, content) {
    content.innerHTML = result;
  }

  /**
   * Click on an option: use it exactly as the sheet would. dnd5e's usage dialog opens (if the activity has one) and
   * the player rolls; nothing is rolled for them.
   * @this {PlayerOptions}
   */
  static async #onUse(event, target) {
    const actor = this.tokenDoc?.actor;
    if ( !actor?.isOwner ) return;
    const activity = actor.items.get(target.dataset.itemId)?.system.activities?.get(target.dataset.activityId);
    if ( activity ) await activity.use({ event });
  }
}

/* -------------------------------------------- */
/*  When it opens                                */
/* -------------------------------------------- */

/**
 * Is this token a player character this user should see the options for? Its owner (a player, not the GM), or any
 * GM, for a creature a player owns.
 * @param {TokenDocument} tokenDoc
 */
function showsFor(tokenDoc) {
  const actor = tokenDoc?.actor;
  if ( !actor?.hasPlayerOwner ) return false;
  return game.user.isGM || actor.testUserPermission(game.user, "OWNER");
}

/**
 * Hook: combatTurnChange(combat, prior, current), on every client. When a player character's turn starts, open the
 * options for its owner and the GM. When the turn moves on, a window the turn opened closes again.
 */
export function onTurnForOptions(combat) {
  if ( !game.settings.get(MODULE_ID, "playerOptions") ) return;
  const tokenDoc = combat.combatant?.token;
  const open = PlayerOptions.current;
  if ( open?.autoOpened && (open.tokenDoc !== tokenDoc) ) open.close();
  if ( !combat.started || !tokenDoc || !showsFor(tokenDoc) ) return;
  if ( isDown(combat.combatant) ) return; // At 0 HP: death saves, not options.
  PlayerOptions.show(tokenDoc, { auto: true });
}

/**
 * The button and the hotkey: open the window for the token you've selected, or your own character's token on this
 * scene, or (GM) whoever's turn it is; close it if it's already open.
 */
export function toggleOptions() {
  if ( PlayerOptions.current ) return PlayerOptions.current.close();
  const controlled = canvas.tokens?.controlled.map(t => t.document).find(showsFor);
  const own = game.user.character?.getActiveTokens(false, true).find(d => d.parent === canvas.scene);
  const turn = game.combat?.combatant?.token;
  const tokenDoc = controlled ?? own ?? (showsFor(turn) ? turn : null);
  if ( !tokenDoc ) return ui.notifications.info(t("NPCAUTOPILOT.Options.PickToken"));
  PlayerOptions.show(tokenDoc);
}
