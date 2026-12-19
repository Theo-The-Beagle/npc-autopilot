/**
 * NPC Autopilot — light zones and light spells.
 *
 * Three parts:
 *   1. Painting light: buttons in Foundry's Lighting controls. "Bright", "Dim" and "Darkness" switch to the Region
 *      rectangle tool; the next region the GM draws becomes a light zone (a Region with Foundry's own "Adjust darkness
 *      level" behaviour, set to override). "Whole map" sets the scene's own light. Foundry draws the result for
 *      everyone, so players see it too.
 *   2. Reading light: lightAt(point) says whether a spot is in bright light, dim light, darkness or magical darkness,
 *      and canSeeInLight() applies the 5e rules (darkvision sees in darkness as if dim; only blindsight, truesight or
 *      Devil's Sight see in magical darkness). The sight check in snapshot.js uses it (setting "Light affects what
 *      creatures see"), so patrols and the combat autopilot both respect it.
 *   3. Spells: when Darkness, Daylight, Light, or a spell from the GM's own list is cast, the GM's browser adds the
 *      light or darkness: on the spell's area if it placed one, else on the targeted token, else on the caster. It goes
 *      when the area is removed, when concentration ends, or when its duration has passed in game time. Daylight
 *      dispels overlapping Darkness of 3rd level or lower. (Setting "Spells change the light".)
 *
 * Foundry 14 pieces used (checked against 14.370): RegionBehavior type "adjustDarknessLevel" {mode 0 = override,
 * modifier 0..1}; scene.environment {darknessLevel, globalLight {enabled, bright, darkness {min, max}}};
 * AmbientLight config {bright, dim, negative (a darkness source)}; canvas.effects.getDarknessLevel(point),
 * canvas.effects.lightSources / darknessSources (each with .shape.contains(x, y), which respects walls).
 */

import { MODULE_ID, t } from "./constants.js";

export const LIGHT = { BRIGHT: "bright", DIM: "dim", DARK: "dark", MAGIC: "magicDark" };

/** The darkness level each kind of zone is painted with. Below 0.3 counts as bright, below 0.8 as dim. */
const ZONE_DARKNESS = { bright: 0, dim: 0.55, dark: 1 };
const ZONE_COLOUR = { bright: "#ffe680", dim: "#8a7a4a", dark: "#20202a" };

/** The zone the GM picked a button for; the next region the GM draws becomes it. */
let pendingZone = null;

/* -------------------------------------------- */
/*  1. Painting light                            */
/* -------------------------------------------- */

/**
 * Hook: getSceneControlButtons. Adds the four light buttons to the Lighting controls (GM only).
 * In Foundry 14 `controls` is keyed by control name, and each control's `tools` by tool name.
 */
export function addLightTools(controls) {
  const lighting = controls.lighting;
  if ( !lighting || !game.user.isGM ) return;
  const add = (name, icon, onChange) => {
    lighting.tools[name] = { name, order: Object.keys(lighting.tools).length, title: `NPCAUTOPILOT.Light.Tool.${name}`,
      icon, button: true, visible: true, onChange };
  };
  const paint = kind => () => {
    pendingZone = kind;
    ui.notifications.info(t("NPCAUTOPILOT.Light.DrawNow", { kind: t(`NPCAUTOPILOT.Light.Kind.${kind}`) }));
    ui.controls.activate({ control: "regions", tool: "rectangle" });
  };
  add("npcaZoneBright", "fa-solid fa-sun", paint("bright"));
  add("npcaZoneDim", "fa-solid fa-cloud-sun", paint("dim"));
  add("npcaZoneDark", "fa-solid fa-moon", paint("dark"));
  add("npcaLightBase", "fa-solid fa-map", () => openBaseLight(canvas.scene));
}

/**
 * Hook: preCreateRegion. The GM pressed a light button and has now drawn a region: make it a light zone.
 * (A spell's area, which dnd5e flags, is never taken for a zone.)
 */
export function onPreCreateRegion(region, data, options, userId) {
  if ( !pendingZone || (userId !== game.user.id) || data.flags?.dnd5e ) return;
  const kind = pendingZone;
  pendingZone = null;
  region.updateSource({
    name: t("NPCAUTOPILOT.Light.ZoneName", { kind: t(`NPCAUTOPILOT.Light.Kind.${kind}`) }),
    color: ZONE_COLOUR[kind],
    visibility: CONST.REGION_VISIBILITY.LAYER, // Only shown while the GM has the Regions layer open.
    behaviors: [{ type: "adjustDarknessLevel", name: t(`NPCAUTOPILOT.Light.Kind.${kind}`),
      system: { mode: 0, modifier: ZONE_DARKNESS[kind] } }],
    [`flags.${MODULE_ID}.lightZone`]: kind
  });
  prepareScene(region.parent);
}

/**
 * Make the scene's global light work with zones: on, counted as bright light, and only where the darkness level is
 * 0.75 or lower. Then a dim zone (0.55) is lit but darker, and a dark zone (1) isn't lit at all: only light sources
 * and darkvision show it. Done once per scene, the first time a zone or the whole-map light is set.
 */
async function prepareScene(scene) {
  if ( scene.getFlag(MODULE_ID, "lightReady") ) return;
  await scene.update({
    "environment.globalLight.enabled": true,
    "environment.globalLight.bright": true,
    "environment.globalLight.darkness.min": 0,
    "environment.globalLight.darkness.max": 0.75,
    [`flags.${MODULE_ID}.lightReady`]: true
  });
}

/** The "Whole map" button: the light everywhere that has no zone, and a way to remove every zone. */
async function openBaseLight(scene) {
  if ( !scene ) return;
  // The Scene States module (id "scene-states") can give each level of a scene its own darkness. With it active on a
  // scene with several levels, the GM can set the level being viewed instead of the whole scene.
  const states = game.modules.get("scene-states");
  const api = states?.active ? states.api : null;
  const level = canvas.level ?? null;
  const perLevel = !!(api?.setLevelDarkness && level && (scene.levels?.size > 1));
  const own = perLevel ? api.getLevelDarkness(scene, level.id) : null;
  const now = (own ?? Number(scene.environment.darknessLevel)) || 0;
  const current = now < 0.3 ? "bright" : (now < 0.8 ? "dim" : "dark");
  const option = k => `<option value="${k}" ${k === current ? "selected" : ""}>${t(`NPCAUTOPILOT.Light.Kind.${k}`)}</option>`;
  const onLevel = r => !r.levels?.size || r.levels.has(level?.id);
  const zones = scene.regions.filter(r => r.getFlag(MODULE_ID, "lightZone"));
  const where = perLevel ? `
      <div class="form-group"><label>${t("NPCAUTOPILOT.Light.Where")}</label>
        <select name="where">
          <option value="level" selected>${t("NPCAUTOPILOT.Light.WhereLevel", { level: level.name })}</option>
          <option value="scene">${t("NPCAUTOPILOT.Light.WhereScene")}</option>
        </select></div>
      <p class="hint">${t("NPCAUTOPILOT.Light.WhereHint")}</p>` : "";
  const data = await foundry.applications.api.DialogV2.input({
    window: { title: t("NPCAUTOPILOT.Light.BaseTitle"), icon: "fa-solid fa-map" },
    content: `${where}
      <div class="form-group"><label>${t("NPCAUTOPILOT.Light.Base")}</label>
        <select name="base">${["bright", "dim", "dark"].map(option).join("")}</select></div>
      <p class="hint">${t("NPCAUTOPILOT.Light.BaseHint")}</p>
      ${zones.length ? `<div class="form-group"><label>${t("NPCAUTOPILOT.Light.Clear", { count: zones.length })}</label>
        <input type="checkbox" name="clear"></div>` : ""}`,
    ok: { label: t("NPCAUTOPILOT.Dialog.Save"), icon: "fa-solid fa-floppy-disk" }
  });
  if ( !data ) return;
  await prepareScene(scene);
  const thisLevel = perLevel && (data.where !== "scene");
  if ( thisLevel ) await api.setLevelDarkness(scene, level.id, ZONE_DARKNESS[data.base]);
  else await scene.update({ "environment.darknessLevel": ZONE_DARKNESS[data.base] });
  // Removing zones: on this level only when setting this level, else all of them.
  const gone = data.clear ? zones.filter(r => !thisLevel || onLevel(r)) : [];
  if ( gone.length ) await scene.deleteEmbeddedDocuments("Region", gone.map(r => r.id));
}

/**
 * A new zone wins where it overlaps older ones. Foundry 14 sorts darkness regions brightest-first wherever they
 * overlap (IlluminationEffects#invalidateDarknessLevelContainer), so a Darkness zone painted inside a Bright one would
 * otherwise stay bright. So the new zone's shapes are cut out of every older zone on the same level, as holes.
 * (Moving or resizing a zone afterwards doesn't move the holes it made; paint it again instead.)
 */
async function cutOlderZones(region) {
  const scene = region.parent;
  const levels = new Set(region.levels ?? []);
  const sameLevel = r => !levels.size || !r.levels?.size || [...r.levels].some(id => levels.has(id));
  const holes = region.shapes.filter(s => !s.hole).map(s => ({ ...s.toObject(), hole: true }));
  const updates = scene.regions
    .filter(r => (r.id !== region.id) && r.getFlag(MODULE_ID, "lightZone") && sameLevel(r))
    .map(r => ({ _id: r.id, shapes: [...r.shapes.map(s => s.toObject()), ...holes] }));
  if ( updates.length && holes.length ) await scene.updateEmbeddedDocuments("Region", updates);
}

/* -------------------------------------------- */
/*  2. Reading light                             */
/* -------------------------------------------- */

/** Is the "Light affects what creatures see" setting on? */
export function lightRulesOn() {
  return !!game.settings.get(MODULE_ID, "lightRules");
}

/**
 * How lit a point on the viewed scene is.
 *   - Magical darkness (a Darkness spell: a darkness source) wins over everything.
 *   - Otherwise the brightest of: the map or zone (from its darkness level: below 0.3 bright, below 0.8 dim), and any
 *     light source whose light reaches the point past the walls (inside its bright radius: bright; else dim).
 * @param {{x:number, y:number}} point
 * @returns {"bright"|"dim"|"dark"|"magicDark"}
 */
export function lightAt(point) {
  const effects = canvas.effects;
  if ( !effects ) return LIGHT.BRIGHT;
  for ( const src of effects.darknessSources ?? [] ) {
    if ( src.active && src.shape?.contains(point.x, point.y) ) return LIGHT.MAGIC;
  }
  // At the creature's own elevation, so darkness set for an upper level (a Region with an elevation range) counts.
  const darkness = effects.getDarknessLevel({ x: point.x, y: point.y, elevation: Number(point.elevation) || 0 });
  let level = darkness < 0.3 ? LIGHT.BRIGHT : (darkness < 0.8 ? LIGHT.DIM : LIGHT.DARK);
  if ( level === LIGHT.BRIGHT ) return level;
  const GlobalLight = foundry.canvas.sources.GlobalLightSource;
  for ( const src of effects.lightSources ?? [] ) {
    if ( (GlobalLight && (src instanceof GlobalLight)) || !src.active || !src.shape?.contains(point.x, point.y) ) continue;
    const bright = Number(src.data.bright) || 0;
    if ( Math.hypot(point.x - src.data.x, point.y - src.data.y) <= bright ) return LIGHT.BRIGHT;
    level = LIGHT.DIM;
  }
  return level;
}

/**
 * The viewer's special senses, in feet: darkvision, blindsight, truesight, and Devil's Sight (the warlock invocation,
 * found by name or identifier; it sees in magical darkness out to 120 ft).
 */
function senses(actor) {
  const s = actor?.system.attributes?.senses?.ranges ?? actor?.system.attributes?.senses ?? {};
  // Found as "Devil's Sight" or "Eldritch Invocations: Devil's Sight" (identifier eldritch-invocations-devils-sight).
  const devil = actor?.items.some(i => (i.type === "feat")
    && (/(^|-)devils-sight$/.test(i.system.identifier ?? "") || /(^|:\s*)devil.?s sight$/i.test(i.name))) ? 120 : 0;
  return { darkvision: Number(s.darkvision) || 0, blindsight: Number(s.blindsight) || 0,
    truesight: Number(s.truesight) || 0, devil };
}

/**
 * Can a creature see something standing in this light, this far away? (5e: bright and dim light are visible;
 * darkness only with darkvision (or blindsight, truesight) in range; magical darkness only with blindsight,
 * truesight or Devil's Sight in range. Dim light's disadvantage on Perception isn't counted here.)
 * The viewer standing in magical darkness itself is blinded too, unless one of those senses reaches.
 * @param {Actor} actor
 * @param {number} feet          How far away the other creature is.
 * @param {string} there         lightAt() of the other creature.
 * @param {string} [here]        lightAt() of the viewer.
 */
export function canSeeInLight(actor, feet, there, here=LIGHT.BRIGHT) {
  const s = senses(actor);
  const magicSight = Math.max(s.blindsight, s.truesight, s.devil);
  if ( (here === LIGHT.MAGIC) && (magicSight < feet) ) return false;
  if ( there === LIGHT.MAGIC ) return magicSight >= feet;
  if ( there === LIGHT.DARK ) return Math.max(s.darkvision, s.blindsight, s.truesight, s.devil) >= feet;
  return true;
}

/* -------------------------------------------- */
/*  3. Spells                                    */
/* -------------------------------------------- */

/**
 * The spells that change light. Built in: Darkness, Daylight, Light (both rule sets use the same identifiers).
 * The GM can add more in the setting "Light spells", as "Name: bright 20, dim 20; Other: darkness 10" (dim is the
 * extra dim ring beyond the bright light).
 * @returns {Map<string, {bright:number, dim:number, darkness:number, dispels?:boolean}>}  Keyed by identifier.
 */
function spellTable() {
  const table = new Map([
    ["darkness", { bright: 0, dim: 0, darkness: 15 }],
    ["daylight", { bright: 60, dim: 60, darkness: 0, dispels: true }],
    ["light", { bright: 20, dim: 20, darkness: 0 }]
  ]);
  const text = String(game.settings.get(MODULE_ID, "lightSpells") ?? "");
  for ( const entry of text.split(/[;\n]/) ) {
    const [name, spec] = entry.split(":");
    if ( !name?.trim() || !spec ) continue;
    const get = word => Number(spec.match(new RegExp(`${word}\\s*(\\d+)`, "i"))?.[1]) || 0;
    table.set(name.trim().slugify({ strict: true }), { bright: get("bright"), dim: get("dim"), darkness: get("dark(?:ness)?") });
  }
  return table;
}

/** The light a spell item makes, or null. Matched by identifier, then by name. */
function spellLight(item) {
  if ( (item?.type !== "spell") || !game.settings.get(MODULE_ID, "lightSpellsOn") ) return null;
  const table = spellTable();
  return table.get(item.system.identifier) ?? table.get(item.name.slugify({ strict: true })) ?? null;
}

/** Seconds of game time a spell lasts (0 = until removed by hand). */
function durationSeconds(item) {
  const d = item.system.duration ?? {};
  const per = { round: 6, minute: 60, hour: 3600, day: 86400 }[d.units] ?? 0;
  return (Number(d.value) || 0) * per;
}

/**
 * Hook: createRegion. A spell's area was placed (dnd5e flags it with the item): if the spell changes light, put the
 * light or darkness at the area's centre. Active GM only, so it happens once.
 */
export async function onCreateRegion(region) {
  if ( !game.user.isActiveGM ) return;
  if ( region.getFlag(MODULE_ID, "lightZone") ) return cutOlderZones(region);
  const uuid = region.getFlag("dnd5e", "item");
  if ( !uuid ) return;
  const item = await fromUuid(uuid);
  const light = spellLight(item);
  if ( !light ) return;
  const shape = region.shapes?.[0] ?? {};
  const centre = (shape.x !== undefined) ? { x: shape.x, y: shape.y } : region.object?.bounds?.center;
  if ( !centre ) return;
  // The spell's own radius when the GM's entry gave none (a darkness spell: its area is the darkness).
  const size = Number(region.getFlag("dnd5e", "dimensions")?.size) || 0;
  await placeLight(region.parent, centre, light, item, {
    region: region.id, spellLevel: Number(region.getFlag("dnd5e", "spellLevel")) || item.system.level || 0, size
  });
}

/**
 * Hook: createChatMessage. A spell was cast with no area (Light on an object): put the light on the targeted token,
 * or on the caster. Active GM only (players can't change tokens they don't own).
 */
export async function onSpellMessage(message) {
  if ( !game.user.isActiveGM ) return;
  if ( message.getFlag("dnd5e", "messageType") !== "usage" ) return;
  const item = await fromUuid(message.getFlag("dnd5e", "item.uuid") ?? "");
  const light = spellLight(item);
  if ( !light ) return;
  const activity = item.system.activities?.find(a => a.target?.template?.type);
  if ( activity ) return; // It has an area: onCreateRegion handles it when the area is placed.
  const targetUuid = message.getFlag("dnd5e", "targets")?.[0]?.uuid;
  const target = targetUuid ? await fromUuid(targetUuid) : null;
  const tokenDoc = (target?.documentName === "Token") ? target
    : (target?.getActiveTokens?.(false, true)?.[0]
      ?? (message.speaker?.token ? game.scenes.get(message.speaker.scene)?.tokens.get(message.speaker.token) : null));
  if ( !tokenDoc || light.darkness ) return; // Darkness with no area: nothing sensible to place.
  await lightToken(tokenDoc, light, item);
}

/**
 * An AmbientLight for a spell: positive (bright + dim ring) or a darkness source (Foundry's "negative" light). Daylight
 * removes overlapping darkness from spells of 3rd level or lower.
 */
async function placeLight(scene, centre, light, item, { region=null, spellLevel=0, size=0 }={}) {
  const seconds = durationSeconds(item);
  const flags = { [MODULE_ID]: { spellLight: true, region, item: item.uuid, actor: item.actor?.uuid ?? null,
    level: spellLevel, expires: seconds ? game.time.worldTime + seconds : null,
    concentration: !!item.system.duration?.concentration } };
  const dark = light.darkness ? (light.darkness || size) : 0;
  const config = dark
    ? { negative: true, bright: dark, dim: dark, color: null, luminosity: 0.5 }
    : { bright: light.bright, dim: light.bright + light.dim, color: "#ffd9a0", alpha: 0.3, luminosity: 0.5 };
  const [doc] = await scene.createEmbeddedDocuments("AmbientLight", [{ x: centre.x, y: centre.y, config, walls: true, flags }]);
  if ( light.dispels ) await dispelDarkness(scene, centre, light.bright + light.dim);
  return doc;
}

/** Daylight: remove spell darkness (3rd level or lower) that overlaps it, and that darkness's area. */
async function dispelDarkness(scene, centre, radiusFt) {
  const px = ft => (ft / scene.grid.distance) * scene.grid.size;
  const gone = scene.lights.filter(l => l.getFlag(MODULE_ID, "spellLight") && l.config.negative
    && ((Number(l.getFlag(MODULE_ID, "level")) || 0) <= 3)
    && (Math.hypot(l.x - centre.x, l.y - centre.y) < px(radiusFt) + px(l.config.dim)));
  if ( !gone.length ) return;
  const regions = gone.map(l => l.getFlag(MODULE_ID, "region")).filter(id => id && scene.regions.has(id));
  await scene.deleteEmbeddedDocuments("AmbientLight", gone.map(l => l.id));
  if ( regions.length ) await scene.deleteEmbeddedDocuments("Region", regions);
}

/** Light on a token (the Light spell on an object or creature): its own light, with the old one kept to put back. */
async function lightToken(tokenDoc, light, item) {
  const seconds = durationSeconds(item);
  const previous = tokenDoc.getFlag(MODULE_ID, "lightBefore") ?? tokenDoc.light.toObject();
  await tokenDoc.update({
    light: { bright: light.bright, dim: light.bright + light.dim, color: "#ffd9a0", alpha: 0.3 },
    [`flags.${MODULE_ID}.lightBefore`]: previous,
    [`flags.${MODULE_ID}.lightExpires`]: seconds ? game.time.worldTime + seconds : null,
    [`flags.${MODULE_ID}.lightItem`]: item.uuid
  });
}

/** Put a token's own light back as it was before a spell lit it. */
async function unlightToken(tokenDoc) {
  const before = tokenDoc.getFlag(MODULE_ID, "lightBefore");
  if ( !before ) return;
  await tokenDoc.update({ light: before, [`flags.${MODULE_ID}.-=lightBefore`]: null,
    [`flags.${MODULE_ID}.-=lightExpires`]: null, [`flags.${MODULE_ID}.-=lightItem`]: null });
}

/** Hook: deleteRegion. A spell's area was removed: its light or darkness goes too. */
export async function onDeleteRegion(region) {
  if ( !game.user.isActiveGM ) return;
  const ids = region.parent.lights.filter(l => l.getFlag(MODULE_ID, "region") === region.id).map(l => l.id);
  if ( ids.length ) await region.parent.deleteEmbeddedDocuments("AmbientLight", ids);
}

/**
 * Hook: deleteActiveEffect. Concentration ended: the light or darkness from that caster's concentration spell goes.
 * dnd5e's concentration effect carries the spell's uuid as its origin, or in flags.dnd5e.item.
 */
export async function onConcentrationEnds(effect) {
  if ( !game.user.isActiveGM || !effect.statuses?.has(CONFIG.specialStatusEffects.CONCENTRATING) ) return;
  const itemUuid = effect.origin ?? effect.getFlag("dnd5e", "item")?.uuid;
  for ( const scene of game.scenes ) {
    const ids = scene.lights.filter(l => l.getFlag(MODULE_ID, "concentration")
      && ((l.getFlag(MODULE_ID, "item") === itemUuid) || (l.getFlag(MODULE_ID, "actor") === effect.parent?.uuid))).map(l => l.id);
    if ( ids.length ) await scene.deleteEmbeddedDocuments("AmbientLight", ids);
  }
}

/** Hook: updateWorldTime. Spell lights whose duration has passed go out (combat rounds move game time on too). */
export async function onWorldTime(worldTime) {
  if ( !game.user.isActiveGM ) return;
  for ( const scene of game.scenes ) {
    const lights = scene.lights.filter(l => { const e = l.getFlag(MODULE_ID, "expires"); return e && (e <= worldTime); });
    if ( lights.length ) await scene.deleteEmbeddedDocuments("AmbientLight", lights.map(l => l.id));
    for ( const tok of scene.tokens ) {
      const e = tok.getFlag(MODULE_ID, "lightExpires");
      if ( e && (e <= worldTime) ) await unlightToken(tok);
    }
  }
}
