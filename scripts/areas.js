/**
 * Areas of effect: where to aim a breath weapon's cone, where to drop a Fireball.
 *
 * The planner asks two things:
 *   bystanders(snap)                         everyone on the scene an area must not catch (allies, neutrals, downed
 *                                            characters unless "Attack downed characters" is on)
 *   bestAreaAt(snap, ctx, area, here, ...)   the best spot for one area spell or feature, cast from one space
 * and, for the few best choices only, verifyPlacement(...) checks the spot again with Foundry's own shape (the one
 * dnd5e draws) and walls, so the card never promises a creature the template won't really catch.
 *
 * How a creature counts as "in the area": the centre of any grid square it takes up lies inside the shape (the
 * usual way of reading areas on a grid, and what Foundry highlights). On gridless scenes, its centre.
 *
 * Positions here are canvas pixels; sizes from dnd5e are feet, converted with the grid (size / distance).
 * Shapes use Foundry 14's region shape data: rotation 0 points east (right), 90 south (down).
 *
 * The search is quick maths (circles, cone angles, line widths), run for every space the creature could move to.
 * It's exact for circles, lines and squares; Foundry's cone has a rounded end like ours.
 */
import { MODULE_ID } from "./constants.js";
import { areEnemies, isDowned, isDown } from "./snapshot.js";
import { saveFailChance, LASTING_ROUNDS } from "./actions.js";

/* -------------------------------------------- */
/*  Who's where                                  */
/* -------------------------------------------- */

/**
 * The points that stand for a creature's space: the centre of each grid square it covers (or its centre on a
 * gridless scene).
 * @param {TokenDocument} doc
 * @param {{x:number, y:number}} [position]   Top-left corner, if not where it stands now.
 * @returns {{x:number, y:number}[]}
 */
export function footprint(doc, position) {
  const grid = doc.parent.grid;
  if ( grid.isGridless ) return [doc.getCenterPoint(position ?? { x: doc.x, y: doc.y })];
  return doc.getOccupiedGridSpaceOffsets(position ?? { x: doc.x, y: doc.y }).map(o => grid.getCenterPoint(o));
}

/**
 * Everyone on the scene an area should leave out: the creature's allies and neutral creatures (any token that
 * isn't its enemy), and downed characters when "Attack downed characters" is off (damage at 0 HP is a failed death
 * save). The dead and defeated don't matter.
 * @param {object} snap   From takeSnapshot().
 * @returns {{tokenDoc: TokenDocument, id: string, name: string, points: object[], hp: number, downed: boolean}[]}
 */
export function bystanders(snap) {
  const self = snap.self.tokenDoc;
  const attackDowned = game.settings.get(MODULE_ID, "attackDowned");
  const out = [];
  for ( const doc of snap.scene.tokens ) {
    if ( (doc === self) || !doc.actor ) continue;
    const combatant = doc.combatant ?? { actor: doc.actor, token: doc, defeated: false };
    const hp = Number(doc.actor.system.attributes?.hp?.value) || 0;
    if ( areEnemies(self, doc) ) {
      // Enemies are only bystanders while downed (and the setting says leave them alone).
      if ( attackDowned || !isDowned(combatant) ) continue;
      out.push({ tokenDoc: doc, id: doc.id, name: doc.name, points: footprint(doc), hp, downed: true });
      continue;
    }
    if ( isDown(combatant) && !isDowned(combatant) ) continue; // Dead, defeated, or an NPC at 0 HP.
    out.push({ tokenDoc: doc, id: doc.id, name: doc.name, points: footprint(doc), hp, downed: isDowned(combatant) });
  }
  return out;
}

/* -------------------------------------------- */
/*  Shapes                                       */
/* -------------------------------------------- */

/** Feet to canvas pixels on this scene. */
function ftToPx(snap, ft) {
  return ft * (snap.grid.size / snap.grid.distance);
}

/**
 * Is a point inside a shape? `shape` is region shape data in pixels (as Foundry 14 stores it):
 *   circle {x, y, radius}; cone {x, y, radius, angle, rotation}; line {x, y, length, width, rotation};
 *   rectangle {x, y, width, height} (top-left corner, not rotated); emanation {box: {x0, y0, x1, y1}, radius}.
 */
export function insideShape(shape, p) {
  // A point exactly on the edge doesn't count (Foundry's testPoint says no), so ask for 1 px inside.
  const EPS = -1;
  switch ( shape.type ) {
    case "circle":
      return Math.hypot(p.x - shape.x, p.y - shape.y) <= shape.radius + EPS;
    case "cone": {
      const d = Math.hypot(p.x - shape.x, p.y - shape.y);
      if ( (d < 1) || (d > shape.radius + EPS) ) return false;
      const a = Math.toDegrees(Math.atan2(p.y - shape.y, p.x - shape.x));
      const diff = Math.abs(((a - shape.rotation + 540) % 360) - 180);
      return diff <= (shape.angle / 2) - 0.1;
    }
    case "line": {
      const r = Math.toRadians(shape.rotation);
      const dx = p.x - shape.x;
      const dy = p.y - shape.y;
      const along = (dx * Math.cos(r)) + (dy * Math.sin(r));
      const across = (-dx * Math.sin(r)) + (dy * Math.cos(r));
      return (along >= -EPS) && (along <= shape.length + EPS) && (Math.abs(across) <= (shape.width / 2) + EPS);
    }
    case "rectangle":
      return (p.x >= shape.x - EPS) && (p.x <= shape.x + shape.width + EPS)
        && (p.y >= shape.y - EPS) && (p.y <= shape.y + shape.height + EPS);
    case "emanation": {
      const { x0, y0, x1, y1 } = shape.box;
      const dx = Math.max(x0 - p.x, 0, p.x - x1);
      const dy = Math.max(y0 - p.y, 0, p.y - y1);
      return Math.hypot(dx, dy) <= shape.radius + EPS;
    }
  }
  return false;
}

/** The caster's space as a box, with it standing at `position` (top-left). */
function boxAt(doc, position) {
  const { width, height } = doc.getSize?.() ?? { width: doc.width * doc.parent.grid.size, height: doc.height * doc.parent.grid.size };
  return { x0: position.x, y0: position.y, x1: position.x + width, y1: position.y + height };
}

/** The point where a ray from the box's centre at `deg` degrees leaves the box (a cone or line starts there). */
function edgePoint(box, deg) {
  const cx = (box.x0 + box.x1) / 2;
  const cy = (box.y0 + box.y1) / 2;
  const r = Math.toRadians(deg);
  const hw = (box.x1 - box.x0) / 2;
  const hh = (box.y1 - box.y0) / 2;
  const c = Math.cos(r);
  const s = Math.sin(r);
  const t = Math.min(Math.abs(c) > 1e-9 ? hw / Math.abs(c) : Infinity, Math.abs(s) > 1e-9 ? hh / Math.abs(s) : Infinity);
  return { x: cx + (c * t), y: cy + (s * t) };
}

/**
 * Distance in feet for range, between two points, by the scene's diagonal rule (5e range to a point).
 */
function rangeFeet(snap, a, b) {
  const grid = snap.grid;
  if ( grid.isGridless || !grid.isSquare ) return Math.hypot(a.x - b.x, a.y - b.y) * grid.distance / grid.size;
  const dx = Math.round(Math.abs(a.x - b.x) / grid.size);
  const dy = Math.round(Math.abs(a.y - b.y) / grid.size);
  const long = Math.max(dx, dy);
  const short = Math.min(dx, dy);
  const D = CONST.GRID_DIAGONALS;
  let squares;
  switch ( grid.diagonals ) {
    case D.EXACT: squares = Math.hypot(dx, dy); break;
    case D.RECTILINEAR: squares = dx + dy; break;
    case D.ALTERNATING_1: squares = long + Math.floor(short / 2); break;
    case D.ALTERNATING_2: squares = long + Math.ceil(short / 2); break;
    case D.APPROXIMATE: squares = long + (short / 2); break;
    default: squares = long; // Equidistant (5e's default): every diagonal is one square.
  }
  return squares * grid.distance;
}

/* -------------------------------------------- */
/*  Scoring a spot                               */
/* -------------------------------------------- */

/**
 * What one area option does to everyone, before it's placed: for each enemy (and bystander), the share of the
 * damage it should take on average (full on a failed save, half or none on a success) and what that's worth.
 * @param {object} snap
 * @param {object} area      An option with `area` (from listSpells / listAreaFeatures).
 * @param {object} opts      {band, downedValue}
 */
export function prepareArea(snap, area, { band, downedValue }) {
  // Lasting areas (concentration): worth a round and a half of damage, but none of it lands this turn, so no
  // bonus for finishing anyone off.
  const rounds = area.lasting ? LASTING_ROUNDS : 1;
  const share = (actor, downed) => {
    if ( !area.save ) return { land: 1, share: 1, fail: 1 };
    const fail = saveFailChance(actor, area.save.ability, area.save.dc, { downed });
    const half = area.save.onSave === "half";
    return { land: half ? 1 : fail, share: fail + (half ? (1 - fail) * 0.5 : 0), fail };
  };
  const enemies = snap.enemies.map(e => {
    const s = share(e.actor, !!e.downed);
    const dmg = area.avgDamage * s.share;
    // Damage counts up to its HP (overkill isn't worth more); finishing it off is worth a bit extra. A downed
    // character (only a target with "Attack downed characters" on): a failed death save if any damage lands.
    const worth = e.downed ? downedValue * s.land
      : Math.min(dmg * rounds, Math.max(1, e.hp)) + (((band !== "low") && !area.lasting && (dmg >= e.hp)) ? 4 : 0);
    return { id: e.id, name: e.name, points: footprint(e.tokenDoc), worth, damage: Math.min(dmg, e.hp), fail: s.fail,
      enemy: e };
  });
  // Spirit Guardians and the like: the caster leaves its allies out, so they aren't bystanders.
  const others = area.choosesWho ? [] : bystanders(snap).map(b => {
    const s = share(b.tokenDoc.actor, b.downed);
    return { ...b, harm: b.downed ? downedValue * s.land : Math.min(area.avgDamage * s.share, Math.max(1, b.hp)) };
  });
  // Charmed: it can't target its charmer with anything harmful, so the charmer is a bystander here.
  for ( const e of enemies.filter(x => x.enemy.charmer) ) {
    others.push({ tokenDoc: e.enemy.tokenDoc, id: e.id, name: e.name, points: e.points, hp: e.enemy.hp, downed: false, harm: 999 });
  }
  enemies.splice(0, enemies.length, ...enemies.filter(x => !x.enemy.charmer));
  return { area, enemies, others };
}

/**
 * Score one placement: who it catches, what that's worth. Creatures with Int 6+ never catch a bystander (an
 * ally, a neutral creature, or itself); low-Int creatures only weigh the harm.
 * @returns {{value: number, expected: number, caught: object[], harmed: object[]}|null}  null if it's no good.
 */
function scorePlacement(prepared, shape, { band, selfPoints, required }) {
  let value = 0;
  let expected = 0;
  const caught = [];
  for ( const e of prepared.enemies ) {
    if ( !e.points.some(p => insideShape(shape, p)) ) continue;
    caught.push(e);
    value += e.worth;
    expected += e.damage;
  }
  if ( !caught.length ) return null;
  if ( required && !caught.some(e => e.id === required) ) return null;
  const harmed = [];
  for ( const b of prepared.others ) {
    if ( !b.points.some(p => insideShape(shape, p)) ) continue;
    if ( band !== "low" ) return null;
    harmed.push(b);
    value -= b.harm;
  }
  if ( selfPoints?.some(p => insideShape(shape, p)) ) {
    if ( band !== "low" ) return null;
    value -= prepared.area.avgDamage;
    harmed.push({ id: "self", name: "" });
  }
  return { value, expected, caught, harmed };
}

/* -------------------------------------------- */
/*  Where to put it                              */
/* -------------------------------------------- */

/**
 * Candidate spots for an area placed at a point (Fireball): the grid's corners and square centres around the
 * enemies, out to the area's radius, each scored once (who it catches doesn't depend on where the caster stands;
 * only range and whether it catches the caster itself do, which bestAreaAt checks per space). Best first.
 * @returns {{shape: object, value: number, expected: number, caught: object[], harmed: object[]}[]}
 */
export function pointCandidates(snap, prepared, { band, required=null }={}) {
  const area = prepared.area.area;
  const size = snap.grid.size;
  const pts = prepared.enemies.flatMap(e => e.points);
  if ( !pts.length ) return [];
  const reach = ftToPx(snap, area.size);
  const x0 = Math.min(...pts.map(p => p.x)) - reach;
  const x1 = Math.max(...pts.map(p => p.x)) + reach;
  const y0 = Math.min(...pts.map(p => p.y)) - reach;
  const y1 = Math.max(...pts.map(p => p.y)) + reach;
  // Half-square steps: corners and centres. Coarser on a very spread-out field, so it stays quick.
  let step = size / 2;
  while ( ((x1 - x0) / step) * ((y1 - y0) / step) > 2500 ) step *= 2;
  const out = [];
  const startX = Math.floor(x0 / (size / 2)) * (size / 2);
  const startY = Math.floor(y0 / (size / 2)) * (size / 2);
  const side = ftToPx(snap, area.size);
  for ( let x = startX; x <= x1; x += step ) for ( let y = startY; y <= y1; y += step ) {
    const origin = area.shape === "rect" ? { x: x - (side / 2), y: y - (side / 2) } : { x, y };
    const shape = makeShape(snap, area, { origin });
    const s = scorePlacement(prepared, shape, { band, selfPoints: null, required });
    if ( s ) out.push({ shape, point: { x, y }, ...s });
  }
  return out.sort((a, b) => b.value - a.value);
}

/** The shape data (pixels) for an area option aimed in a direction or placed at a point. */
function makeShape(snap, area, { origin, rotation, box }) {
  const px = ft => ftToPx(snap, ft);
  switch ( area.shape ) {
    case "circle": return { type: "circle", x: origin.x, y: origin.y, radius: px(area.size) };
    case "cone": return { type: "cone", x: origin.x, y: origin.y, radius: px(area.size),
      angle: CONFIG.MeasuredTemplate?.defaults?.angle ?? 53.13, rotation };
    case "line": return { type: "line", x: origin.x, y: origin.y, length: px(area.size), width: px(area.width || 5), rotation };
    case "rect": return { type: "rectangle", x: origin.x, y: origin.y, width: px(area.size), height: px(area.size) };
    case "emanation": return { type: "emanation", box, radius: px(area.size) };
  }
  return null;
}

/**
 * The best placement of one area option with the creature standing in a given space.
 * @param {object} snap
 * @param {object} prepared   From prepareArea().
 * @param {object} here       The space ({point}: top-left corner where it would stand).
 * @param {object} opts       {band, required (enemy id that must be caught), points (from pointCandidates)}
 * @returns {{shape: object, value: number, expected: number, caught: object[], harmed: object[]}|null}
 */
export function bestAreaAt(snap, prepared, here, { band, required=null, points=null }) {
  const doc = snap.self.tokenDoc;
  const area = prepared.area.area;
  const box = boxAt(doc, here.point);
  const centre = { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 };
  const selfPoints = footprint(doc, here.point);
  let best = null;
  const consider = (shape, self) => {
    const s = scorePlacement(prepared, shape, { band, selfPoints: self ? selfPoints : null, required });
    if ( s && (!best || (s.value > best.value)) ) best = { shape, ...s };
  };

  // Around itself (Spirit Guardians-like "radius" areas): one placement, never including itself.
  if ( area.shape === "emanation" ) {
    consider(makeShape(snap, area, { box }), false);
    return best;
  }

  if ( area.fromSelf ) {
    // Cones and lines start at the edge of its space; a "self" cube sits against one side of it. It's never
    // caught in its own breath. Directions: straight at each enemy square, between pairs of enemies, and a
    // little to each side (to sweep a second creature into a cone).
    const reach = ftToPx(snap, area.size) + Math.max(box.x1 - box.x0, box.y1 - box.y0);
    const targets = prepared.enemies.flatMap(e => e.points)
      .filter(p => Math.hypot(p.x - centre.x, p.y - centre.y) <= reach);
    if ( !targets.length ) return null;
    if ( area.shape === "rect" ) {
      const s = ftToPx(snap, area.size);
      const g = snap.grid.size;
      for ( let o = -s + g; o <= (box.y1 - box.y0) - g + 0.1; o += g ) {
        consider(makeShape(snap, area, { origin: { x: box.x1, y: box.y0 + o } }), false);       // east
        consider(makeShape(snap, area, { origin: { x: box.x0 - s, y: box.y0 + o } }), false);   // west
      }
      for ( let o = -s + g; o <= (box.x1 - box.x0) - g + 0.1; o += g ) {
        consider(makeShape(snap, area, { origin: { x: box.x0 + o, y: box.y1 } }), false);       // south
        consider(makeShape(snap, area, { origin: { x: box.x0 + o, y: box.y0 - s } }), false);   // north
      }
      return best;
    }
    const angles = new Set();
    const angleTo = p => Math.toDegrees(Math.atan2(p.y - centre.y, p.x - centre.x));
    const spread = area.shape === "cone" ? (CONFIG.MeasuredTemplate?.defaults?.angle ?? 53.13) / 2 : 0;
    for ( const p of targets ) {
      const a = angleTo(p);
      angles.add(Math.round(a));
      if ( spread ) { angles.add(Math.round(a + (spread * 0.8))); angles.add(Math.round(a - (spread * 0.8))); }
    }
    for ( let i = 0; i < targets.length; i++ ) for ( let j = i + 1; j < targets.length; j++ ) {
      const a = angleTo(targets[i]);
      const b = angleTo(targets[j]);
      const diff = ((b - a + 540) % 360) - 180;
      angles.add(Math.round(a + (diff / 2)));
    }
    for ( const deg of angles ) {
      const origin = edgePoint(box, deg);
      consider(makeShape(snap, area, { origin, rotation: deg }), false);
    }
    return best;
  }

  // Placed at a point within range (Fireball): the best scored spot it can reach from here that doesn't catch
  // itself (a low-Int creature takes the hit to itself into account instead).
  for ( const c of points ?? [] ) {
    if ( rangeFeet(snap, centre, c.point) > area.range ) continue;
    const onSelf = selfPoints.some(p => insideShape(c.shape, p));
    if ( !onSelf ) return c;
    if ( band === "low" ) {
      const value = c.value - prepared.area.avgDamage;
      if ( !best || (value > best.value) ) best = { ...c, value, harmed: [...c.harmed, { id: "self", name: "" }] };
    }
  }
  return best;
}

/* -------------------------------------------- */
/*  Checking with Foundry                         */
/* -------------------------------------------- */

/**
 * Turn our shape into the shape data dnd5e would store on the template Region (Foundry 14 shape data).
 * @param {object} shape   From bestAreaAt().
 * @param {TokenDocument} doc   The caster (for an emanation, which is drawn around its token).
 * @param {{x:number, y:number}} position  Where the caster will be standing.
 */
export function regionShapeData(shape, doc, position) {
  switch ( shape.type ) {
    case "circle": return { type: "circle", x: shape.x, y: shape.y, radius: shape.radius };
    case "cone": return { type: "cone", x: shape.x, y: shape.y, radius: shape.radius, angle: shape.angle, rotation: shape.rotation };
    case "line": return { type: "line", x: shape.x, y: shape.y, length: shape.length, width: shape.width, rotation: shape.rotation };
    case "rectangle": return { type: "rectangle", x: shape.x, y: shape.y, width: shape.width, height: shape.height, rotation: 0 };
    case "emanation": return { type: "emanation", radius: shape.radius,
      base: { type: "token", x: position.x, y: position.y, width: doc.width, height: doc.height, shape: doc.shape } };
  }
  return null;
}

/**
 * Check a placement the way it will really land: Foundry's own shape (ShapeData#testPoint, the shape dnd5e's
 * template draws), and walls. The template doesn't pass walls that block movement (dnd5e gives it a "move"
 * restriction), so a creature behind a wall from the area's origin isn't caught. A spell placed at a point
 * (Fireball) also needs a clear line from the caster to that point.
 * @returns {{caught: string[], harmed: string[], blocked: boolean}}  token ids caught / bystanders caught.
 */
export function verifyPlacement(snap, prepared, shape, position) {
  const doc = snap.self.tokenDoc;
  const data = regionShapeData(shape, doc, position);
  let test;
  try {
    const region = new CONFIG.Region.documentClass({ name: "npc-autopilot preview", shapes: [data] }, { parent: snap.scene });
    const s = region.shapes[0];
    test = p => s.testPoint({ x: p.x, y: p.y, elevation: doc.elevation ?? 0 });
  } catch ( err ) {
    console.warn("NPC Autopilot | Couldn't build the area's shape; using our own maths", err);
    test = p => insideShape(shape, p);
  }
  const origin = shape.type === "emanation" ? doc.getCenterPoint(position)
    : (shape.type === "rectangle" ? { x: shape.x + (shape.width / 2), y: shape.y + (shape.height / 2) } : { x: shape.x, y: shape.y });
  const backend = CONFIG.Canvas.polygonBackends?.move;
  const clear = p => !backend?.testCollision?.(origin, p, { type: "move", mode: "any" });
  const reaches = points => points.some(p => test(p) && clear(p));
  // Placed at a point: the caster has to be able to see that point.
  let blocked = false;
  if ( !prepared.area.area.fromSelf ) {
    const sight = CONFIG.Canvas.polygonBackends?.sight;
    blocked = !!sight?.testCollision?.(doc.getCenterPoint(position), origin, { type: "sight", mode: "any" });
  }
  const selfPoints = footprint(doc, position);
  return {
    caught: prepared.enemies.filter(e => reaches(e.points)).map(e => e.id),
    harmed: [...prepared.others.filter(b => reaches(b.points)).map(b => b.id),
      ...((!prepared.area.area.fromSelf && selfPoints.some(test)) ? ["self"] : [])],
    blocked
  };
}
