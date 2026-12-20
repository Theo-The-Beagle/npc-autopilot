/**
 * NPC Autopilot — patrols (Stage 8).
 *
 * Out of combat, an NPC can walk a route the GM drew, or wander near where it was placed. When it sees a player
 * character it stops and either raises the alarm or sets up a combat (the GM's choice per token).
 *
 * How it stays fast on big maps:
 *   - Only the active GM's browser runs patrols, and only on the scene that GM is looking at.
 *   - A patrol is "awake" only when a player character's token is within the wake distance (default 120 ft).
 *     The rest are skipped without any work beyond one distance check.
 *   - Every awake patrol moves in ONE Scene#moveTokens call per tick (Foundry 14: moveTokens(instructions, options),
 *     instructions keyed by token id, each {waypoints: [...]}).
 *   - Nothing moves during a combat on that scene or while the game is paused.
 * Patrols never use the AI brain: rules only.
 *
 * Where things are kept:
 *   - Token flags (set in the robot dialog, token-config.js): patrol ("none" | "route" | "wander"), patrolRoute (a
 *     Drawing id on the same scene), patrolRadius (feet), patrolOnSpot ("alarm" | "combat"), patrolAlerted (it has
 *     spotted someone and stopped; the GM clears it in the robot dialog). Copies of a token copy these, so a group
 *     placed by copy-paste shares its route.
 *   - Where it is along the route, and where a wanderer is heading: in memory only (no database writes while
 *     patrolling). After a reload a route patrol carries on from the route point nearest to it.
 */

import { MODULE_ID, t, CANNOT_ACT, isRunnerGM } from "./constants.js";
import { canSeeFrom } from "./snapshot.js";
import { isPlayerCharacter } from "./token-config.js";
import { isSceneOn } from "./turns.js";

export const PATROL_FLAGS = {
  PATROL: "patrol",
  ROUTE: "patrolRoute",
  RADIUS: "patrolRadius",
  ON_SPOT: "patrolOnSpot",
  ALERTED: "patrolAlerted"
};
export const PATROL_KINDS = { NONE: "none", ROUTE: "route", WANDER: "wander" };
export const ON_SPOT = { ALARM: "alarm", COMBAT: "combat" };

/** In-memory state per token id: {index, dir} along a route, or {home, target, rest} for a wanderer. */
const memory = new Map();
let timer = null;
let busy = false;

/* -------------------------------------------- */
/*  Start and stop                               */
/* -------------------------------------------- */

/**
 * Start (or restart) the patrol clock. Called on ready and whenever the "seconds between steps" setting changes.
 * Every client runs the clock, but each tick returns at once unless this is the active GM.
 */
export function startPatrols() {
  if ( timer ) clearInterval(timer);
  const seconds = Math.max(0.5, Number(game.settings.get(MODULE_ID, "patrolInterval")) || 2);
  timer = setInterval(() => tick().catch(err => console.error("NPC Autopilot | Patrol step failed", err)), seconds * 1000);
}

/** Changing scene: forget where everyone was heading (the new scene has its own tokens). */
export function resetPatrols() {
  memory.clear();
}

/**
 * Hook: preCreateToken. A copy of a patrol that had already spotted someone starts un-alerted, so a group placed by
 * copy-paste all patrol. (Copies keep the route and the spotting choice on purpose. A wanderer's home is where it
 * stands when it first wakes, so a copy wanders round its own spot.)
 */
export function onPreCreateToken(tokenDoc, data) {
  if ( foundry.utils.getProperty(data, `flags.${MODULE_ID}.${PATROL_FLAGS.ALERTED}`) ) {
    tokenDoc.updateSource({ [`flags.${MODULE_ID}.${PATROL_FLAGS.ALERTED}`]: false });
  }
}

/* -------------------------------------------- */
/*  Reading the token                            */
/* -------------------------------------------- */

/** What kind of patrol this token is ("none" if it isn't one). */
export function getPatrol(tokenDoc) {
  return tokenDoc.getFlag(MODULE_ID, PATROL_FLAGS.PATROL) ?? PATROL_KINDS.NONE;
}

/** The polygon drawings on a scene that can be used as routes, with a label for the robot dialog. */
export function routeDrawings(scene) {
  return scene.drawings.contents
    .filter(d => (d.shape.type === "p") && ((d.shape.points?.length ?? 0) >= 4))
    .map((d, n) => ({ id: d.id, label: d.text?.trim() || t("NPCAUTOPILOT.Patrol.RouteN", { n: n + 1 }) }));
}

/**
 * The route's points in scene pixels. A polygon drawing keeps its points as a flat list [x0, y0, x1, y1, ...]
 * relative to the drawing's x and y (Foundry 14 ShapeData). A rotated drawing is read as if unrotated.
 * @returns {{x:number, y:number}[]}
 */
function routePoints(drawing) {
  const p = drawing.shape.points ?? [];
  const out = [];
  for ( let i = 0; i + 1 < p.length; i += 2 ) out.push({ x: drawing.x + p[i], y: drawing.y + p[i + 1] });
  // A closed shape repeats its first point at the end: drop the repeat, and remember it loops.
  const first = out[0], last = out.at(-1);
  const closed = (out.length > 2) && (Math.hypot(first.x - last.x, first.y - last.y) < drawing.parent.grid.size);
  if ( closed ) out.pop();
  return { points: out, closed };
}

/** Centre of a token, in scene pixels, from its document (works for scenes that aren't drawn too). */
function centre(doc) {
  const g = doc.parent.grid;
  return { x: doc.x + ((doc.width * g.size) / 2), y: doc.y + ((doc.height * g.size) / 2) };
}

/** Pixels to scene units (feet). */
function toFeet(scene, px) {
  return (px / scene.grid.size) * scene.grid.distance;
}

/** Can this creature walk about at all? (Not dead, unconscious, restrained and so on, and not at 0 HP.) */
function canWalk(doc) {
  const actor = doc.actor;
  if ( !actor ) return false;
  if ( CANNOT_ACT.some(s => actor.statuses.has(s)) || ["grappled", "restrained"].some(s => actor.statuses.has(s)) ) return false;
  const hp = actor.system.attributes?.hp;
  return !hp || (Number(hp.value) > 0) || !Number(hp.max);
}

/* -------------------------------------------- */
/*  One tick                                     */
/* -------------------------------------------- */

/**
 * Every few seconds (the "seconds between steps" setting): wake the patrols near the party, check what each can see,
 * and move the rest one step.
 */
export async function tick() {
  if ( busy || !isRunnerGM() || !game.ready || game.paused ) return;
  if ( !game.settings.get(MODULE_ID, "patrols") ) return;
  const scene = canvas.ready ? canvas.scene : null;
  if ( !scene || !isSceneOn(scene) ) return;
  // Never during a combat on this scene (one that has started; a combat being set up doesn't count). Foundry 14 combats
  // are often not linked to a scene (combat.scene is null), so look at where the combatants stand.
  if ( game.combats.some(c => c.started && c.combatants.some(x => x.sceneId === scene.id)) ) return;

  const patrols = scene.tokens.filter(d => (getPatrol(d) !== PATROL_KINDS.NONE) && !d.getFlag(MODULE_ID, PATROL_FLAGS.ALERTED)
    && !d.inCombat && !isPlayerCharacter(d.actor));
  if ( !patrols.length ) return;
  const party = scene.tokens.filter(d => isPlayerCharacter(d.actor) && !d.hidden && canWalk(d));
  if ( !party.length ) return;

  busy = true;
  try {
    const wake = Number(game.settings.get(MODULE_ID, "patrolWake")) || 120;
    const instructions = {};
    const spotted = [];
    for ( const doc of patrols ) {
      if ( !canWalk(doc) ) continue;
      const here = centre(doc);
      const near = party.filter(pc => toFeet(scene, Math.hypot(centre(pc).x - here.x, centre(pc).y - here.y)) <= wake);
      if ( !near.length ) continue; // Asleep: nobody from the party is close.

      const seen = whoItSees(doc, near);
      if ( seen.length ) {
        spotted.push({ doc, seen });
        continue;
      }
      const waypoints = nextStep(doc);
      if ( waypoints?.length ) instructions[doc.id] = { waypoints };
    }

    if ( Object.keys(instructions).length ) {
      // One call for every patrol that moves. The flag tells our own moveToken hooks this isn't the GM dragging.
      // If Foundry turns the batch down (one token's move is invalid), move them one by one so the rest still go.
      try {
        await scene.moveTokens(instructions, { [MODULE_ID]: true, showRuler: false });
      } catch ( err ) {
        for ( const [id, instruction] of Object.entries(instructions) ) {
          await scene.moveTokens({ [id]: instruction }, { [MODULE_ID]: true, showRuler: false }).catch(() => {});
        }
      }
    }
    for ( const s of spotted ) await raise(scene, s.doc, s.seen);
  } finally {
    busy = false;
  }
}

/**
 * The party members this patrol can see right now: within its sight range (the token's own vision range if the GM
 * set one, else the "patrol sight" setting), with no wall blocking sight, and not invisible to it (snapshot.js
 * canSeeFrom: the same test the combat autopilot uses).
 */
function whoItSees(doc, near) {
  const viewer = doc.object;
  if ( !viewer ) return [];
  const own = doc.sight?.enabled ? Number(doc.sight.range) : 0;
  const range = own > 0 ? own : (Number(game.settings.get(MODULE_ID, "patrolSight")) || 60);
  const here = centre(doc);
  return near.filter(pc => {
    const c = centre(pc);
    if ( toFeet(doc.parent, Math.hypot(c.x - here.x, c.y - here.y)) > range ) return false;
    return pc.object && canSeeFrom(viewer, viewer.center, pc.object);
  });
}

/* -------------------------------------------- */
/*  Moving                                       */
/* -------------------------------------------- */

/**
 * This tick's waypoints for one patrol: up to "feet per step" along its route, or towards its wander target.
 * @returns {{x:number, y:number}[]|null}   Top-left positions for TokenDocument movement, or null to stay put.
 */
function nextStep(doc) {
  const scene = doc.parent;
  const stepPx = ((Number(game.settings.get(MODULE_ID, "patrolStep")) || 10) / scene.grid.distance) * scene.grid.size;
  const kind = getPatrol(doc);
  let path = null;
  if ( kind === PATROL_KINDS.ROUTE ) path = routeStep(doc, stepPx);
  else if ( kind === PATROL_KINDS.WANDER ) path = wanderStep(doc, stepPx);
  if ( !path?.length ) return null;

  // Centre points to snapped top-left positions, dropping repeats and the square it already stands on.
  const half = { x: (doc.width * scene.grid.size) / 2, y: (doc.height * scene.grid.size) / 2 };
  const waypoints = [];
  let last = { x: doc.x, y: doc.y };
  for ( const p of path ) {
    const snapped = doc.getSnappedPosition({ x: p.x - half.x, y: p.y - half.y });
    if ( (snapped.x === last.x) && (snapped.y === last.y) ) continue;
    waypoints.push({ x: snapped.x, y: snapped.y });
    last = snapped;
  }
  if ( !waypoints.length ) return null;
  // Don't end on top of another creature: wait a tick instead (they'll have moved on, or it waits politely).
  const end = waypoints.at(-1);
  if ( scene.tokens.some(o => (o.id !== doc.id) && (o.x === end.x) && (o.y === end.y)) ) return null;
  return waypoints;
}

/**
 * Walk along the route: from where it stands, towards the next route point, round the corner and on, until this
 * step's distance is used up. An open route is walked to the end and back; a closed one goes round and round.
 * A wall in the way (move-blocking) stops it at the wall and it heads for the next point instead.
 */
function routeStep(doc, stepPx) {
  const drawing = doc.parent.drawings.get(doc.getFlag(MODULE_ID, PATROL_FLAGS.ROUTE));
  if ( !drawing ) return null;
  const { points, closed } = routePoints(drawing);
  if ( points.length < 2 ) return null;

  let state = memory.get(doc.id);
  if ( !state || (state.route !== drawing.id) ) {
    // Start at the nearest route point.
    const here = centre(doc);
    let best = 0;
    points.forEach((p, i) => { if ( Math.hypot(p.x - here.x, p.y - here.y) < Math.hypot(points[best].x - here.x, points[best].y - here.y) ) best = i; });
    state = { route: drawing.id, index: best, dir: 1 };
    memory.set(doc.id, state);
  }

  const advance = () => {
    if ( closed ) state.index = (state.index + 1) % points.length;
    else {
      if ( ((state.index + state.dir) >= points.length) || ((state.index + state.dir) < 0) ) state.dir *= -1;
      state.index += state.dir;
    }
  };

  const path = [];
  let pos = centre(doc);
  let left = stepPx;
  for ( let guard = 0; (left > 1) && (guard < points.length + 2); guard++ ) {
    const goal = points[state.index];
    const d = Math.hypot(goal.x - pos.x, goal.y - pos.y);
    if ( d < 1 ) { advance(); continue; }
    const go = Math.min(d, left);
    const to = { x: pos.x + (((goal.x - pos.x) * go) / d), y: pos.y + (((goal.y - pos.y) * go) / d) };
    if ( blocked(doc, pos, to) ) { advance(); break; }
    path.push(to);
    left -= go;
    pos = to;
    if ( go >= d ) advance();
  }
  return path;
}

/**
 * Wander: pick a spot within the radius of its home (where it stood when it first woke), walk there over a few ticks,
 * stand a moment, pick another. Spots behind walls are skipped.
 */
function wanderStep(doc, stepPx) {
  const scene = doc.parent;
  let state = memory.get(doc.id);
  if ( !state?.home ) {
    state = { home: centre(doc), target: null, rest: 0 };
    memory.set(doc.id, state);
  }
  if ( state.rest > 0 ) { state.rest--; return null; }
  const here = centre(doc);
  if ( !state.target || (Math.hypot(state.target.x - here.x, state.target.y - here.y) < scene.grid.size / 2) ) {
    if ( state.target ) {
      state.target = null;
      state.rest = Math.floor(Math.random() * 3); // Stand a moment before heading off again.
      return null;
    }
    const radius = ((Number(doc.getFlag(MODULE_ID, PATROL_FLAGS.RADIUS)) || 30) / scene.grid.distance) * scene.grid.size;
    const rect = scene.dimensions.sceneRect;
    for ( let tries = 0; tries < 8; tries++ ) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * radius;
      const p = { x: state.home.x + (Math.cos(a) * r), y: state.home.y + (Math.sin(a) * r) };
      if ( !rect.contains(p.x, p.y) || blocked(doc, here, p) ) continue;
      state.target = p;
      break;
    }
    if ( !state.target ) return null;
  }
  const d = Math.hypot(state.target.x - here.x, state.target.y - here.y);
  const go = Math.min(d, stepPx);
  return [{ x: here.x + (((state.target.x - here.x) * go) / d), y: here.y + (((state.target.y - here.y) * go) / d) }];
}

/**
 * Is there a movement-blocking wall between two points? Foundry 14's move backend, with the token's own level
 * (the same call snapshot.js uses for sight).
 */
function blocked(doc, from, to) {
  try {
    const level = doc.parent.levels?.get(doc._source.level);
    if ( !level ) return false;
    return !!CONFIG.Canvas.polygonBackends.move.testCollision(
      { x: from.x, y: from.y, elevation: doc.elevation }, { x: to.x, y: to.y, elevation: doc.elevation },
      { type: "move", mode: "any", level });
  } catch ( err ) {
    return false;
  }
}

/* -------------------------------------------- */
/*  Spotted someone                              */
/* -------------------------------------------- */

/**
 * A patrol saw a player character. It stops (patrolAlerted, cleared by the GM in the robot dialog) and:
 *   - "alarm": a message to the GM, and a ping on the map where it stands;
 *   - "combat": a combat is set up with it, the other patrols and hostile creatures near it, and the party members
 *     near it. NPC initiative is rolled; the players roll their own, then the GM begins the combat.
 * Either way the game pauses if "Pause when a patrol spots someone" is on.
 */
async function raise(scene, doc, seen) {
  await doc.setFlag(MODULE_ID, PATROL_FLAGS.ALERTED, true);
  memory.delete(doc.id);
  const names = seen.map(pc => pc.name).join(", ");
  const onSpot = doc.getFlag(MODULE_ID, PATROL_FLAGS.ON_SPOT) ?? ON_SPOT.ALARM;
  const here = centre(doc);
  canvas.ping(here, { pull: true });

  let line;
  if ( onSpot === ON_SPOT.COMBAT ) line = await setUpCombat(scene, doc, seen);
  else line = t("NPCAUTOPILOT.Patrol.Alarm", { name: doc.name, names });

  await ChatMessage.create({
    content: `<div class="npc-autopilot-patrol"><strong>${foundry.utils.escapeHTML(t("NPCAUTOPILOT.Patrol.Spotted", { name: doc.name, names }))}</strong><br>${line}</div>`,
    speaker: ChatMessage.getSpeaker({ token: doc }),
    whisper: ChatMessage.getWhisperRecipients("GM").map(u => u.id)
  });
  if ( game.settings.get(MODULE_ID, "patrolPause") && !game.paused ) game.togglePause(true, { broadcast: true });
}

/**
 * Set up (not start) a combat on this scene: the spotter; every other awake patrol and hostile creature within the
 * "join distance" of it (they hear the fight); every party member within the wake distance. Initiative is rolled for
 * the patrol's side only, so players roll their own. A combat already being set up here is added to.
 * @returns {Promise<string>}  The chat line saying who's in it.
 */
async function setUpCombat(scene, doc, seen) {
  const join = Number(game.settings.get(MODULE_ID, "patrolJoin")) || 60;
  const wake = Number(game.settings.get(MODULE_ID, "patrolWake")) || 120;
  const here = centre(doc);
  const within = (o, ft) => toFeet(scene, Math.hypot(centre(o).x - here.x, centre(o).y - here.y)) <= ft;
  const hostile = CONST.TOKEN_DISPOSITIONS.HOSTILE;
  const foes = scene.tokens.filter(o => (o.id === doc.id) || (!isPlayerCharacter(o.actor) && canWalk(o)
    && ((getPatrol(o) !== PATROL_KINDS.NONE) || (o.disposition === hostile)) && within(o, join)));
  const party = scene.tokens.filter(o => isPlayerCharacter(o.actor) && !o.hidden
    && (seen.includes(o) || within(o, wake)));
  // Everyone it brings in stops patrolling too.
  for ( const o of foes ) if ( (o.id !== doc.id) && (getPatrol(o) !== PATROL_KINDS.NONE) ) {
    await o.setFlag(MODULE_ID, PATROL_FLAGS.ALERTED, true);
    memory.delete(o.id);
  }

  let combat = game.combats.find(c => !c.started && ((c.scene?.id === scene.id)
    || (!c.scene && c.combatants.some(x => x.sceneId === scene.id))));
  if ( !combat ) combat = await Combat.create({ scene: scene.id, active: true });
  else if ( !combat.active ) await combat.activate();
  await TokenDocument.implementation.createCombatants([...foes, ...party], { combat });
  // Initiative for the patrol's side only. (Combat#rollNPC would also roll for a player character that no player
  // owns: those are rolled by whoever plays them, like every player character.)
  const ids = combat.combatants.filter(c => foes.some(f => f.id === c.tokenId) && (c.initiative === null)).map(c => c.id);
  if ( ids.length ) await combat.rollInitiative(ids);
  return t("NPCAUTOPILOT.Patrol.Combat", {
    foes: foes.map(o => o.name).join(", "),
    party: party.map(o => o.name).join(", ")
  });
}
