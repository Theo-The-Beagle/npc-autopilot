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
export function attackOptions(tokenDoc, enemies=visibleEnemies(tokenDoc)) {
  const actor = tokenDoc.actor;
  const units = tokenDoc.parent?.grid.units ?? "ft";
  return listAttacks(actor).map(a => {
    const item = actor.items.get(a.itemId);
    const activity = item?.system.activities?.get(a.activityId);
    // dnd5e's own labels, as the sheet shows them: "+5", and "1d8 + 3" with the damage type.
    // dnd5e writes a penalty as "- 1"; show it as "-1".
    const toHit = (activity?.labels?.toHit ?? (a.toHit >= 0 ? `+${a.toHit}` : `${a.toHit}`)).replace(/^([+-])\s+/, "$1");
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
/*  Spells, features and limited uses            */
/* -------------------------------------------- */

/** When in the turn something is used: dnd5e's activation types the window groups by. */
const TURN_PARTS = ["action", "bonus", "reaction"];

/**
 * The spell slots it has, as "1st 2/2, 2nd 1/3, Pact (3rd) 1/2". dnd5e keeps them in actor.system.spells:
 * spell1...spell9 and pact, each {value, max} (pact also its level).
 * @param {Actor5e} actor
 * @returns {{key: string, label: string, value: number, max: number}[]}
 */
export function spellSlots(actor) {
  const out = [];
  const slots = actor.system.spells ?? {};
  for ( let l = 1; l <= 9; l++ ) {
    const s = slots[`spell${l}`];
    if ( s?.max ) out.push({ key: `spell${l}`, level: l, label: ordinalLevel(l), value: s.value, max: s.max });
  }
  if ( slots.pact?.max ) out.push({ key: "pact", level: slots.pact.level,
    label: t("NPCAUTOPILOT.Options.Pact", { level: ordinalLevel(slots.pact.level) }), value: slots.pact.value, max: slots.pact.max });
  return out;
}

/** "1st", "2nd"... with dnd5e's own words. */
function ordinalLevel(level) {
  return CONFIG.DND5E.spellLevels[level] ?? `${level}`;
}

/**
 * Can it cast this spell right now, and with what? (dnd5e 6.1.1: item.system.method is how it's cast: "spell"
 * (prepared, using slots), "pact", "innate"/"atwill" (its own uses or none), "ritual"; item.system.prepared is
 * 0 not prepared, 1 prepared, 2 always prepared.)
 * @returns {{ok: boolean, how: string}}  `how` says what it spends ("cantrip", "slot", "2/3 a day"...).
 */
function castable(actor, item, slots) {
  const level = Number(item.system.level) || 0;
  const method = item.system.method ?? "spell";
  if ( method === "ritual" ) return { ok: false };
  if ( (method === "spell") && !(Number(item.system.prepared) > 0) && (level > 0) ) return { ok: false };
  if ( level === 0 ) return { ok: true, how: t("NPCAUTOPILOT.Options.Cantrip") };
  if ( ["innate", "atwill"].includes(method) ) {
    const uses = item.system.uses;
    if ( !uses?.max ) return { ok: true, how: t("NPCAUTOPILOT.Options.AtWill") };
    return { ok: uses.value > 0, how: usesText(uses) };
  }
  // Slots: any slot of its level or higher with one left (or a pact slot high enough).
  const free = slots.filter(s => (s.value > 0) && (s.level >= level));
  return { ok: free.length > 0, how: free.length ? t("NPCAUTOPILOT.Options.SlotFrom", { level })
    : t("NPCAUTOPILOT.Options.NoSlots") };
}

/** "1/1 per short rest", from an item's or activity's uses. */
function usesText(uses) {
  if ( !uses?.max ) return "";
  const period = uses.recovery?.[0]?.period;
  const label = period ? (CONFIG.DND5E.limitedUsePeriods[period]?.label ?? period) : "";
  return label ? t("NPCAUTOPILOT.Options.UsesPer", { value: uses.value, max: uses.max, period: label.toLowerCase() })
    : t("NPCAUTOPILOT.Options.Uses", { value: uses.value, max: uses.max });
}

/**
 * Who a spell can reach from here: enemies within its range (touch = 5 ft). Spells centred on the caster (a cone,
 * "Self") and spells with no set range list nobody.
 */
function spellTargets(activity, enemies) {
  // Only for spells that hurt someone (an attack, a save, or damage): "In range" means nothing for Mage Armor.
  if ( !["attack", "save", "damage"].includes(activity.type) ) return null;
  const units = activity.range?.units ?? "";
  const reach = units === "touch" ? 5 : (Number(activity.range?.value) || 0);
  if ( !reach || (units === "self") ) return null;
  return enemies.filter(e => e.distance <= reach).map(e => e.name);
}

/**
 * What a spell or feature does, in a few words: "+5 to hit, 1d10 fire" or "DC 13 Dex save, 3d6 fire", plus its
 * range or area.
 */
function describeActivity(activity) {
  const bits = [];
  if ( activity.type === "attack" ) bits.push(`${activity.labels?.toHit ?? ""} ${t("NPCAUTOPILOT.Options.ToHit")}`);
  if ( activity.type === "save" ) {
    const ability = activity.save?.ability?.first?.() ?? [...(activity.save?.ability ?? [])][0];
    const name = (CONFIG.DND5E.abilities[ability]?.abbreviation ?? ability ?? "").toUpperCase();
    bits.push(t("NPCAUTOPILOT.Options.SaveDC", { dc: activity.save?.dc?.value ?? "?", ability: name }));
  }
  const damage = (activity.labels?.damage ?? []).map(d => {
    const type = CONFIG.DND5E.damageTypes[d.damageType]?.label ?? CONFIG.DND5E.healingTypes[d.damageType]?.label ?? "";
    return `${d.formula}${type ? ` ${type.toLowerCase()}` : ""}`;
  }).join(" + ");
  if ( damage ) bits.push(damage);
  const range = activity.labels?.range ?? "";
  const area = activity.labels?.target ?? "";
  // "Self, Self" (range and target both the caster) says it once.
  const where = [...new Set([range, area].filter(Boolean))].join(", ");
  return [bits.join(", "), where].filter(Boolean).join(" · ");
}

/** Gear the window lists (the rest of the inventory, like rope and rations, would only be clutter). */
const LISTED_CONSUMABLES = new Set(["potion", "scroll", "wand", "rod"]);

/**
 * Everything else it can use this turn, grouped by when: spells it can cast now, class and species features,
 * potions and scrolls. (Weapon attacks with an action are in attackOptions.)
 * @param {TokenDocument} tokenDoc
 * @param {object[]} enemies   From visibleEnemies.
 * @returns {{action: object[], bonus: object[], reaction: object[], other: object[], slots: object[]}}
 *   Each entry: {itemId, activityId, name, img, kind, level, detail, how, targets: string[]|null, usable, concentration}
 */
export function turnOptions(tokenDoc, enemies=visibleEnemies(tokenDoc)) {
  const actor = tokenDoc.actor;
  const slots = spellSlots(actor);
  const groups = { action: [], bonus: [], reaction: [], other: [], slots };
  const attackKeys = new Set(listAttacks(actor).map(a => `${a.itemId}.${a.activityId}`));

  for ( const item of actor.items ) {
    const isSpell = item.type === "spell";
    const isFeature = item.type === "feat";
    const isGear = (item.type === "consumable") && LISTED_CONSUMABLES.has(item.system.type?.value);
    // Weapons' own attacks are already in the Attacks list; other weapon activities (rare) are left to the sheet.
    if ( !isSpell && !isFeature && !isGear ) continue;
    const cast = isSpell ? castable(actor, item, slots) : null;
    if ( isSpell && (cast.how === undefined) ) continue; // Not prepared, or a ritual-only spell: not castable now.

    // The first activity that happens in combat time (action, bonus action, reaction); features with only a
    // "special" activation (Arcane Recovery, Action Surge in some versions) go under Other with their uses.
    const activities = [...(item.system.activities ?? [])];
    let activity = activities.find(a => TURN_PARTS.includes(a.activation?.type));
    let when = activity?.activation.type;
    if ( !activity ) {
      if ( isSpell || !(item.system.uses?.max || activities.some(a => a.uses?.max)) ) continue;
      activity = activities.find(a => a.activation?.type === "special") ?? activities[0];
      if ( !activity ) continue;
      when = "other";
    }
    if ( attackKeys.has(`${item.id}.${activity.id}`) ) continue;

    const uses = activity.uses?.max ? activity.uses : item.system.uses;
    const spent = !!uses?.max && !(uses.value > 0);
    groups[when].push({
      itemId: item.id,
      activityId: activity.id,
      name: item.name,
      img: item.img,
      kind: isSpell ? "spell" : "feature",
      level: isSpell ? Number(item.system.level) || 0 : null,
      detail: describeActivity(activity),
      how: isSpell ? cast.how : usesText(uses),
      targets: isSpell ? spellTargets(activity, enemies) : null,
      usable: isSpell ? cast.ok : !spent,
      concentration: isSpell && item.system.properties?.has("concentration")
    });
  }
  // Spells by level, cantrips first; then features by name.
  for ( const list of [groups.action, groups.bonus, groups.reaction, groups.other] ) {
    list.sort((a, b) => (a.kind === b.kind ? 0 : (a.kind === "spell" ? -1 : 1)) || ((a.level ?? 0) - (b.level ?? 0))
      || a.name.localeCompare(b.name));
  }
  return groups;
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
    const enemies = visibleEnemies(tokenDoc);
    return {
      canUse: tokenDoc.actor.isOwner,
      movement: movementLeft(tokenDoc),
      attacks: attackOptions(tokenDoc, enemies),
      turn: turnOptions(tokenDoc, enemies)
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

    // Spells, features, potions: one row each, greyed out when it can't be used now (no slot, no uses left).
    const row = o => {
      const tags = [o.how, o.concentration ? t("NPCAUTOPILOT.Options.Concentration") : ""].filter(Boolean).join(" · ");
      const targets = (o.targets === null) ? ""
        : (o.targets.length ? `<div class="npca-who npca-ok">${t("NPCAUTOPILOT.Options.InRange", { names: esc(o.targets.join(", ")) })}</div>`
          : `<div class="npca-who npca-dim">${t("NPCAUTOPILOT.Options.NobodyInRange")}</div>`);
      return `
      <li class="npca-option${o.usable ? "" : " npca-spent"}">
        <button type="button" data-action="use" data-item-id="${o.itemId}" data-activity-id="${o.activityId}"
          ${context.canUse && o.usable ? "" : "disabled"} data-tooltip="${t("NPCAUTOPILOT.Options.UseHint")}">
          <img src="${esc(o.img ?? "icons/svg/book.svg")}" alt="">
          <span class="npca-name">${esc(o.name)}</span>
          ${tags ? `<span class="npca-tag">${esc(tags)}</span>` : ""}
        </button>
        ${o.detail ? `<div class="npca-stats">${esc(o.detail)}</div>` : ""}
        ${targets}
      </li>`;
    };
    const section = (key, list) => list.length
      ? `<h3>${t(`NPCAUTOPILOT.Options.${key}`)}</h3><ul class="npca-list">${list.map(row).join("")}</ul>` : "";
    const turn = context.turn;
    const slots = turn.slots.length ? `<div class="npca-slots"><i class="fa-solid fa-wand-sparkles"></i> ${t("NPCAUTOPILOT.Options.Slots")}: `
      + turn.slots.map(s => `<span class="${s.value ? "" : "npca-dim"}">${esc(s.label)} ${s.value}/${s.max}</span>`).join(", ") + `</div>` : "";

    return `
      <div class="npca-move"><i class="fa-solid fa-person-walking"></i> ${move}${otherSpeeds}</div>
      ${slots}
      <h3>${t("NPCAUTOPILOT.Options.Attacks")}</h3>
      <ul class="npca-list">${attacks}</ul>
      ${section("Actions", turn.action)}
      ${section("BonusActions", turn.bonus)}
      ${section("Reactions", turn.reaction)}
      ${section("Other", turn.other)}`;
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
