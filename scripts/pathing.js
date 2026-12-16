/**
 * Pathing: how the NPC gets from where it stands to a space where it can hit each enemy.
 *
 * WHY THERE IS A SEARCH HERE AS WELL AS findMovementPath
 * In Foundry 14.370, Token#findMovementPath does not route around walls: it takes the waypoints you give it and cuts
 * the path short where it first hits a wall (dnd5e 6.1.1 adds "stop before a blocking creature"). So we:
 *   1. search the grid ourselves, spreading out from the NPC one space at a time, cheapest first, and asking
 *      Foundry at each step whether a wall is in the way (Token#checkCollision, the same test Foundry uses when
 *      you drag a token). One search finds the shortest route to every enemy at once;
 *   2. cut each route to the NPC's speed;
 *   3. hand it to Token#findMovementPath with constrainOptions.maxCost = speed, so Foundry has the final say on
 *      walls, difficult terrain and blocking creatures. Whatever it returns is what we actually move along.
 *
 * Limits, to keep big maps fast: the search stops at MAX_NODES spaces or at about six moves' distance. An enemy
 * further away than that gets a straight-line approach instead (step 3 only), ranked as at least that far away. Gridless scenes always get the
 * straight line, so there an NPC can still get stuck behind a wall.
 */

/** Most grid spaces one search may look at. */
const MAX_NODES = 3000;

/**
 * @typedef {object} Approach
 * @property {object[]} waypoints   Waypoints for TokenDocument#move (empty if the NPC doesn't need to move).
 * @property {number} moveCost      Cost of this turn's move, in scene units, as Foundry measures it.
 * @property {number} totalCost     Cost of the whole route to the target (may be more than one turn's move).
 * @property {boolean} arrives      True if the NPC ends this turn's move within reach of the target.
 * @property {{x:number,y:number}} end   Where the NPC's top-left corner ends up.
 */

/**
 * Work out how the NPC would approach each visible enemy.
 * @param {object} snap      The battlefield snapshot (snapshot.js).
 * @param {number} reach     The longest reach among the NPC's melee attacks, in scene units (usually feet).
 * @returns {Map<string, Approach>}   Keyed by the enemy's token id. Enemies it can't get to at all are left out.
 */
export function findApproaches(snap, reach) {
  const { self, grid, enemies } = snap;
  const results = new Map();
  if ( grid.isGridless ) {
    for ( const enemy of enemies ) results.set(enemy.id, straightApproach(snap, enemy, reach));
    return results;
  }

  const doc = self.tokenDoc;
  const key = o => `${o.i},${o.j}`;
  const start = grid.getOffset({ x: doc.x, y: doc.y });
  const startKey = key(start);
  // Don't search further than this (scene units). MAX_NODES is the real guard on speed, so this can be generous:
  // a route round a long wall is often several times the straight-line distance.
  const limit = Math.max(self.speed * 6, 240) + reach;

  // For each enemy: the grid spaces it covers, and (once found) the cheapest space to attack it from.
  const targets = enemies.map(enemy => ({ enemy, cells: enemy.tokenDoc.getOccupiedGridSpaceOffsets(), goal: null }));
  const inReachOf = (o, target) => cellsAt(doc, grid, o)
    .some(a => target.cells.some(b => cellDistance(grid, a, b) <= reach));

  // A space is "free to stop in" if no other creature stands in any space the NPC would cover.
  const freeToStop = o => cellsAt(doc, grid, o).every(c => !snap.occupied.has(key(c)));

  // A space can be walked through if no enemy of the NPC stands there (allies can be passed through, as in 5e).
  const passable = o => cellsAt(doc, grid, o).every(c => snap.occupied.get(key(c))?.friendly !== false);

  // The search (Dijkstra's algorithm): always expand the cheapest space found so far.
  const queue = new MinQueue();
  queue.push({ o: start, g: 0 });
  const came = new Map([[startKey, null]]); // Space -> the space we came from.
  const best = new Map([[startKey, 0]]);    // Space -> cheapest cost found to reach it.
  let explored = 0;
  let capped = false;  // True if the search was cut short, so "not found" may just mean "far away".
  let searched = 0;    // Cost of the last space expanded: every route not found costs at least this much.
  let remaining = targets.length;

  while ( queue.size && remaining ) {
    if ( explored >= MAX_NODES ) { capped = true; break; }
    const node = queue.pop();
    const k = key(node.o);
    if ( node.g > best.get(k) ) continue; // An older, more expensive copy of a space we've already done.
    explored++;
    searched = node.g;

    // Can it attack anyone from here? (It must be able to stop here, unless this is where it already stands.)
    if ( (k === startKey) || freeToStop(node.o) ) {
      for ( const target of targets ) {
        if ( !target.goal && inReachOf(node.o, target) ) {
          target.goal = node;
          remaining--;
        }
      }
    }

    for ( const next of grid.getAdjacentOffsets(node.o) ) {
      if ( !passable(next) ) continue;
      const g = node.g + stepCost(grid, node.o, next);
      if ( g > limit ) { capped = true; continue; }
      if ( g >= (best.get(key(next)) ?? Infinity) ) continue;
      if ( blockedByWall(self.token, doc, grid, node.o, next) ) continue;
      best.set(key(next), g);
      came.set(key(next), node.o);
      queue.push({ o: next, g });
    }
  }

  for ( const target of targets ) {
    if ( target.goal ) {
      // Walk back from the goal to get the route, start first.
      const route = [];
      for ( let o = target.goal.o; o; o = came.get(key(o)) ) route.unshift(o);

      // Cut the route to this turn's speed, then step back until the NPC would stop in a free space.
      let cut = 0;
      for ( let n = 1; n < route.length; n++ ) {
        if ( best.get(key(route[n])) > self.speed ) break;
        cut = n;
      }
      while ( (cut > 0) && !freeToStop(route[cut]) ) cut--;
      const points = route.slice(0, cut + 1).map(o => grid.getTopLeftPoint(o));
      const inReach = p => inReachOf(grid.getOffset(p), target);
      results.set(target.enemy.id, finishWithFoundry(snap, points, target.goal.g, inReach));
    }

    // Too far for the search: head straight for it and let Foundry stop it at walls. The real route is at least as
    // long as the search went (all of it if the queue ran dry, else the last space expanded), so report that rather
    // than the straight line: otherwise a far enemy behind a wall would look closer than one we found a route to.
    else if ( capped ) {
      const approach = straightApproach(snap, target.enemy, reach);
      approach.totalCost = Math.max(approach.totalCost, queue.size ? searched : limit);
      results.set(target.enemy.id, approach);
    }

    // Otherwise the search covered everywhere it can walk, and there's no way to this enemy.
  }
  return results;
}

/* -------------------------------------------- */
/*  Every space it could move to                 */
/* -------------------------------------------- */

/**
 * @typedef Space
 * @property {{x:number,y:number}} point   Top-left corner of the NPC if it ends its move here.
 * @property {number} cost                 Rough cost to get here (the search's estimate; Foundry measures the real one).
 * @property {() => Approach} route        Works out the actual route with Foundry (only called for the chosen space).
 */

/**
 * Every space the NPC could end its move in this turn, including where it stands now (always first).
 * Used for ranged attacks and keeping distance, where the best spot isn't simply "next to the target".
 * Same search as findApproaches (walls, enemies block, allies can be passed through), stopped at maxCost.
 * @param {object} snap
 * @param {number} [maxCost]   How far it may move: its speed, or double for a Dash.
 * @returns {Space[]}
 */
export function reachableSpaces(snap, maxCost=snap.self.speed) {
  const { self, grid } = snap;
  const doc = self.tokenDoc;
  const here = { x: doc.x, y: doc.y };
  const stay = { waypoints: [], moveCost: 0, totalCost: 0, arrives: true, end: here };
  const spaces = [{ point: here, cost: 0, route: () => stay }];
  if ( grid.isGridless || (maxCost <= 0) ) return spaces; // Gridless: Stage 2 only attacks from where it stands.

  const key = o => `${o.i},${o.j}`;
  const start = grid.getOffset(here);
  const freeToStop = o => cellsAt(doc, grid, o).every(c => !snap.occupied.has(key(c)));
  const passable = o => cellsAt(doc, grid, o).every(c => snap.occupied.get(key(c))?.friendly !== false);

  const queue = new MinQueue();
  queue.push({ o: start, g: 0 });
  const came = new Map([[key(start), null]]);
  const best = new Map([[key(start), 0]]);
  let explored = 0;
  while ( queue.size && (explored < MAX_NODES) ) {
    const node = queue.pop();
    const k = key(node.o);
    if ( node.g > best.get(k) ) continue;
    explored++;
    if ( (node.g > 0) && freeToStop(node.o) ) {
      const o = node.o;
      spaces.push({
        point: grid.getTopLeftPoint(o),
        cost: node.g,
        route: () => {
          const route = [];
          for ( let p = o; p; p = came.get(key(p)) ) route.unshift(p);
          return finishWithFoundry(snap, route.map(p => grid.getTopLeftPoint(p)), node.g, () => true, maxCost);
        }
      });
    }
    for ( const next of grid.getAdjacentOffsets(node.o) ) {
      if ( !passable(next) ) continue;
      const g = node.g + stepCost(grid, node.o, next);
      if ( (g > maxCost) || (g >= (best.get(key(next)) ?? Infinity)) ) continue;
      if ( blockedByWall(self.token, doc, grid, node.o, next) ) continue;
      best.set(key(next), g);
      came.set(key(next), node.o);
      queue.push({ o: next, g });
    }
  }
  return spaces;
}

/* -------------------------------------------- */
/*  Foundry's final say                          */
/* -------------------------------------------- */

/**
 * Pass a route through Token#findMovementPath so Foundry applies walls, terrain and its own speed limit.
 * @param {object} snap
 * @param {{x:number,y:number}[]} points   Top-left points, starting with the NPC's current position.
 * @param {number} totalCost                Cost of the full route to the target.
 * @param {(p: {x:number,y:number}) => boolean} inReach   "Could it attack the target with its corner at p?"
 * @param {number} [maxCost]                How far it may move (its speed; twice that when it Dashes).
 * @returns {Approach}
 */
function finishWithFoundry(snap, points, totalCost, inReach, maxCost=snap.self.speed) {
  const { self } = snap;
  const doc = self.tokenDoc;
  const here = { x: doc.x, y: doc.y };
  const stay = { waypoints: [], moveCost: 0, totalCost, arrives: inReach(here), end: here };

  // Drop points that carry straight on in the same direction: fewer waypoints, same route.
  const simplified = [];
  for ( let n = 0; n < points.length; n++ ) {
    const prev = simplified.at(-1);
    const next = points[n + 1];
    if ( prev && next && ((points[n].x - prev.x) * (next.y - points[n].y)
      === (points[n].y - prev.y) * (next.x - points[n].x)) ) continue;
    simplified.push(points[n]);
  }
  if ( (simplified.length < 2) || (maxCost <= 0) ) return stay;
  simplified[0] = here; // Start exactly where the token stands, even if it isn't perfectly snapped to the grid.

  // Foundry 14: Token#findMovementPath(waypoints, {constrainOptions}) returns a job whose `result` is the path.
  // The first waypoint is the current position. maxCost stops it at the NPC's speed, counting difficult terrain.
  const job = self.token.findMovementPath(simplified.map((p, n) => ({ ...p, explicit: n > 0 })), {
    constrainOptions: { maxCost }
  });
  const path = job.result ?? [];
  if ( path.length < 2 ) return stay;

  const moveCost = self.token.measureMovementPath(path).cost;
  const last = path.at(-1);
  const end = { x: last.x, y: last.y };
  return { waypoints: path.slice(1), moveCost, totalCost, arrives: inReach(end), end };
}

/* -------------------------------------------- */
/*  Straight-line approach                       */
/* -------------------------------------------- */

/**
 * Walk straight at the target and stop when within reach. Used on gridless scenes, and on grids for enemies
 * further away than the search goes.
 */
function straightApproach(snap, enemy, reach) {
  const { self, grid } = snap;
  const doc = self.tokenDoc;
  const pxPerUnit = grid.size / grid.distance;
  // Two 1x1 tokens side by side have centres one square apart, and that counts as 5 ft for reach;
  // bigger tokens add half their extra size. (Same rule as distanceBetween in planner.js.)
  const extra = d => ((Math.max(d.width, d.height) - 1) * grid.size) / 2;
  const reachPx = (reach * pxPerUnit) + extra(doc) + extra(enemy.tokenDoc);
  const from = self.token.center;
  const to = enemy.token.center;
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  const totalCost = Math.max(0, dist - reachPx) / pxPerUnit;

  // "In reach" test: on a grid, count squares like everywhere else; gridless, compare centre distances.
  const cells = enemy.tokenDoc.getOccupiedGridSpaceOffsets();
  const inReach = p => {
    if ( !grid.isGridless ) {
      return cellsAt(doc, grid, grid.getOffset(p)).some(a => cells.some(b => cellDistance(grid, a, b) <= reach));
    }
    const c = doc.getCenterPoint({ x: p.x, y: p.y });
    return Math.hypot(to.x - c.x, to.y - c.y) <= reachPx + 1;
  };

  if ( dist <= reachPx ) {
    const here = { x: doc.x, y: doc.y };
    return { waypoints: [], moveCost: 0, totalCost: 0, arrives: inReach(here), end: here };
  }
  const t = (dist - reachPx + 1) / dist;
  let dest = { x: doc.x + ((to.x - from.x) * t), y: doc.y + ((to.y - from.y) * t) };
  if ( !grid.isGridless ) dest = doc.getSnappedPosition(dest);
  return finishWithFoundry(snap, [{ x: doc.x, y: doc.y }, { x: dest.x, y: dest.y }], totalCost, inReach);
}

/* -------------------------------------------- */
/*  Grid helpers                                 */
/* -------------------------------------------- */

/**
 * The grid spaces the NPC would cover with its top-left corner in space `o`.
 * For ordinary 1x1 tokens that is just `o`; bigger tokens ask Foundry.
 */
function cellsAt(doc, grid, o) {
  if ( (doc.width <= 1) && (doc.height <= 1) ) return [o];
  const { x, y } = grid.getTopLeftPoint(o);
  return doc.getOccupiedGridSpaceOffsets({ x, y });
}

/**
 * Distance between two grid spaces for reach purposes. On square grids 5e counts every neighbouring space,
 * diagonals included, as 5 ft away, whatever the scene's diagonal rule says for movement; on hex grids we
 * ask Foundry.
 */
function cellDistance(grid, a, b) {
  if ( grid.isSquare ) return Math.max(Math.abs(a.i - b.i), Math.abs(a.j - b.j)) * grid.distance;
  return grid.measurePath([grid.getCenterPoint(a), grid.getCenterPoint(b)]).distance;
}

/**
 * Rough cost of one step for the search. Foundry measures the real cost (including terrain) at the end.
 */
function stepCost(grid, a, b) {
  const diagonal = grid.isSquare && (a.i !== b.i) && (a.j !== b.j);
  if ( !diagonal ) return grid.distance;
  const D = CONST.GRID_DIAGONALS;
  switch ( grid.diagonals ) {
    case D.EQUIDISTANT: return grid.distance;
    case D.EXACT: return grid.distance * Math.SQRT2;
    case D.RECTILINEAR: return grid.distance * 2;
    case D.ILLEGAL: return Infinity;
    default: return grid.distance * 1.5; // Alternating 5/10 and approximate rules average out at 1.5.
  }
}

/**
 * Would a wall stop the NPC stepping from space `a` to space `b`?
 * Uses Token#checkCollision(destination, {origin, type: "move", mode: "any"}) from Foundry 14, which wants the
 * token's movement origin (its centre) at each position.
 */
function blockedByWall(token, doc, grid, a, b) {
  const origin = doc.getMovementOrigin(grid.getTopLeftPoint(a));
  const destination = doc.getMovementOrigin(grid.getTopLeftPoint(b));
  return !!token.checkCollision(destination, { origin, type: "move", mode: "any" });
}

/**
 * A small priority queue (binary heap) ordered by cost `g`, so the search always takes the cheapest space next
 * without re-sorting everything each time.
 */
class MinQueue {
  #items = [];
  get size() { return this.#items.length; }

  push(item) {
    const a = this.#items;
    a.push(item);
    let n = a.length - 1;
    while ( n > 0 ) {
      const parent = (n - 1) >> 1;
      if ( a[parent].g <= a[n].g ) break;
      [a[parent], a[n]] = [a[n], a[parent]];
      n = parent;
    }
  }

  pop() {
    const a = this.#items;
    const top = a[0];
    const last = a.pop();
    if ( a.length ) {
      a[0] = last;
      let n = 0;
      for ( ;; ) {
        const l = (2 * n) + 1;
        const r = l + 1;
        let m = n;
        if ( (l < a.length) && (a[l].g < a[m].g) ) m = l;
        if ( (r < a.length) && (a[r].g < a[m].g) ) m = r;
        if ( m === n ) break;
        [a[m], a[n]] = [a[n], a[m]];
        n = m;
      }
    }
    return top;
  }
}
