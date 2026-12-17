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
 * @param {number} [budget]  How far it may move this turn: its speed, or more when it Dashes (planner.js movePlan).
 * @returns {Map<string, Approach>}   Keyed by the enemy's token id. Enemies it can't get to at all are left out.
 */
export function findApproaches(snap, reach, budget=snap.self.speed) {
  const { self, grid, enemies } = snap;
  const results = new Map();
  if ( grid.isGridless ) {
    for ( const enemy of enemies ) results.set(enemy.id, straightApproach(snap, enemy, reach, budget));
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
  // Each entry has `g`, the real cost so far, and `w`, the order it's taken in: g plus a tiny extra for every
  // diagonal step (see tieBreak), so of two equally short routes it keeps the one with fewer diagonals.
  const queue = new MinQueue();
  queue.push({ o: start, g: 0, w: 0 });
  const came = new Map([[startKey, null]]); // Space -> the space we came from.
  const best = new Map([[startKey, 0]]);    // Space -> best `w` found to reach it.
  let explored = 0;
  let capped = false;  // True if the search was cut short, so "not found" may just mean "far away".
  let searched = 0;    // Cost of the last space expanded: every route not found costs at least this much.
  let remaining = targets.length;

  while ( queue.size && remaining ) {
    if ( explored >= MAX_NODES ) { capped = true; break; }
    const node = queue.pop();
    const k = key(node.o);
    if ( node.w > best.get(k) ) continue; // An older, more expensive copy of a space we've already done.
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
      const w = node.w + stepCost(grid, node.o, next) + tieBreak(grid, node.o, next);
      if ( w >= (best.get(key(next)) ?? Infinity) ) continue;
      if ( blockedByWall(self.token, doc, grid, node.o, next) ) continue;
      best.set(key(next), w);
      came.set(key(next), node.o);
      queue.push({ o: next, g, w });
    }
  }

  for ( const target of targets ) {
    if ( target.goal ) {
      // Walk back from the goal to get the route, start first.
      let route = [];
      for ( let o = target.goal.o; o; o = came.get(key(o)) ) route.unshift(o);

      // Cut the route to this turn's speed, then step back until the NPC would stop in a free space. This is done
      // square by square, before straightening: a straightened route can be one long stretch, and cutting that by
      // its corners would leave nothing at all when the stretch is longer than the speed (the NPC stood still).
      let cut = 0;
      for ( let n = 1; n < route.length; n++ ) {
        if ( routeCost(grid, route, n) > budget ) break;
        cut = n;
      }
      while ( (cut > 0) && !freeToStop(route[cut]) ) cut--;
      route = straighten(grid, route.slice(0, cut + 1),
        (a, b) => passable(b) && !blockedByWall(self.token, doc, grid, a, b));
      const points = route.map(o => grid.getTopLeftPoint(o));
      const inReach = p => inReachOf(grid.getOffset(p), target);
      results.set(target.enemy.id, finishWithFoundry(snap, points, target.goal.g, inReach, budget));
    }

    // Too far for the search: head straight for it and let Foundry stop it at walls. The real route is at least as
    // long as the search went (all of it if the queue ran dry, else the last space expanded), so report that rather
    // than the straight line: otherwise a far enemy behind a wall would look closer than one we found a route to.
    else if ( capped ) {
      const approach = straightApproach(snap, target.enemy, reach, budget);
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
  queue.push({ o: start, g: 0, w: 0 }); // g: real cost; w: order taken in (g + the diagonal tie-break).
  const came = new Map([[key(start), null]]);
  const best = new Map([[key(start), 0]]);
  const canStep = (a, b) => passable(b) && !blockedByWall(self.token, doc, grid, a, b);
  let explored = 0;
  while ( queue.size && (explored < MAX_NODES) ) {
    const node = queue.pop();
    const k = key(node.o);
    if ( node.w > best.get(k) ) continue;
    explored++;
    if ( (node.g > 0) && freeToStop(node.o) ) {
      const o = node.o;
      spaces.push({
        point: grid.getTopLeftPoint(o),
        cost: node.g,
        route: () => {
          let route = [];
          for ( let p = o; p; p = came.get(key(p)) ) route.unshift(p);
          route = straighten(grid, route, canStep);
          return finishWithFoundry(snap, route.map(p => grid.getTopLeftPoint(p)), node.g, () => true, maxCost);
        }
      });
    }
    for ( const next of grid.getAdjacentOffsets(node.o) ) {
      if ( !passable(next) ) continue;
      const g = node.g + stepCost(grid, node.o, next);
      const w = node.w + stepCost(grid, node.o, next) + tieBreak(grid, node.o, next);
      if ( (g > maxCost) || (w >= (best.get(key(next)) ?? Infinity)) ) continue;
      if ( blockedByWall(self.token, doc, grid, node.o, next) ) continue;
      best.set(key(next), w);
      came.set(key(next), node.o);
      queue.push({ o: next, g, w });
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

  // Foundry 14: Token#findMovementPath(waypoints) returns a job whose `result` is the path; the first waypoint is
  // the current position. `action`: "fly" for a creature that flies faster than it walks (snapshot.js), so Foundry
  // and dnd5e measure and show it as flying.
  // No maxCost here: given one, Foundry refuses the whole route when its end costs more than that, rather than
  // stopping part-way. That happens whenever the real cost is higher than our estimate: difficult terrain, or a
  // large creature crossing another creature's space (dnd5e makes that difficult terrain).
  const job = self.token.findMovementPath(simplified.map((p, n) => ({ ...p, explicit: n > 0, action: self.moveAction })));
  const path = within(snap, job.result ?? [], maxCost);
  if ( path.length < 2 ) return stay;

  const moveCost = self.token.measureMovementPath(path).cost;
  const last = path.at(-1);
  const end = { x: last.x, y: last.y };
  return { waypoints: path.slice(1), moveCost, totalCost, arrives: inReach(end), end };
}

/**
 * The longest start of a path that Foundry says costs no more than maxCost and ends where the NPC can stop (no other
 * creature in the spaces it would cover). On square grids the path is first broken into single squares, so it can
 * stop part-way along a straight stretch.
 * @param {object} snap
 * @param {object[]} path    Foundry's path, the current position first.
 * @param {number} maxCost
 * @returns {object[]}
 */
function within(snap, path, maxCost) {
  if ( path.length < 2 ) return path;
  const { self, grid } = snap;
  const doc = self.tokenDoc;
  const steps = [path[0]];
  for ( let n = 1; n < path.length; n++ ) {
    const from = path[n - 1];
    const to = path[n];
    const count = grid.isSquare ? Math.round(Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y)) / grid.size) : 1;
    const straight = (to.x === from.x) || (to.y === from.y) || (Math.abs(to.x - from.x) === Math.abs(to.y - from.y));
    if ( (count > 1) && straight ) {
      for ( let i = 1; i < count; i++ ) steps.push({ ...to, x: Math.round(from.x + ((to.x - from.x) * i / count)),
        y: Math.round(from.y + ((to.y - from.y) * i / count)) });
    }
    steps.push(to);
  }
  const free = p => grid.isGridless || cellsAt(doc, grid, grid.getOffset(p)).every(c => !snap.occupied.has(`${c.i},${c.j}`));
  for ( let n = steps.length - 1; n > 0; n-- ) {
    if ( !free(steps[n]) ) continue;
    const part = steps.slice(0, n + 1);
    if ( self.token.measureMovementPath(part).cost <= maxCost ) return part;
  }
  return [path[0]];
}

/* -------------------------------------------- */
/*  Straight-line approach                       */
/* -------------------------------------------- */

/**
 * Walk straight at the target and stop when within reach. Used on gridless scenes, and on grids for enemies
 * further away than the search goes.
 */
function straightApproach(snap, enemy, reach, budget=snap.self.speed) {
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
  return finishWithFoundry(snap, [{ x: doc.x, y: doc.y }, { x: dest.x, y: dest.y }], totalCost, inReach, budget);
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
 * A tiny extra cost for a diagonal step, used only to choose between routes that cost exactly the same (with
 * 5e's "every diagonal is 5 ft" rule there are often many). It is far smaller than any real difference in cost,
 * so a diagonal that saves movement still wins; it only stops pointless wobbles like up-right then down-right
 * instead of right, right.
 */
function tieBreak(grid, a, b) {
  return (grid.isSquare && (a.i !== b.i) && (a.j !== b.j)) ? 0.001 : 0;
}

/**
 * Real cost of the first `n` steps of a route.
 */
function routeCost(grid, route, n) {
  let total = 0;
  for ( let k = 1; k <= n; k++ ) total += stepCost(grid, route[k - 1], route[k]);
  return total;
}

/**
 * Tidy a route that zigzags between two neighbouring directions (right, up-right, right, up-right...) into one
 * stretch of each (up-right, up-right, right, right), so the NPC walks like a person would. On a square grid the
 * cost of a route depends only on how many straight and diagonal steps it has (the alternating 5/10 rule counts
 * diagonals along the whole route), so reordering never changes what it costs. Each tidied stretch is checked for
 * walls and enemies step by step; if neither order is clear, that stretch is left as it was.
 * @param {BaseGrid} grid
 * @param {{i:number,j:number}[]} route   Grid spaces, start first.
 * @param {(a: object, b: object) => boolean} canStep   Can the NPC step from space a to the next space b?
 * @returns {{i:number,j:number}[]}
 */
function straighten(grid, route, canStep) {
  if ( !grid.isSquare || (route.length < 3) ) return route;
  const steps = [];
  for ( let n = 1; n < route.length; n++ ) {
    steps.push({ di: route[n].i - route[n - 1].i, dj: route[n].j - route[n - 1].j });
  }
  const same = (a, b) => (a.di === b.di) && (a.dj === b.dj);
  const isDiag = v => (v.di !== 0) && (v.dj !== 0);
  // Two directions are neighbours if one is straight, the other diagonal, and they share the straight one's axis.
  const neighbours = (s, d) => !isDiag(s) && isDiag(d) && ((s.di === 0) ? (s.dj === d.dj) : (s.di === d.di));

  const out = [route[0]];
  let n = 0;
  while ( n < steps.length ) {
    // The longest run from step n that uses at most two directions, a straight one and its diagonal neighbour.
    const first = steps[n];
    let other = null;
    let end = n + 1;
    while ( end < steps.length ) {
      const v = steps[end];
      if ( same(v, first) || (other && same(v, other)) ) { end++; continue; }
      if ( !other && (neighbours(first, v) || neighbours(v, first)) ) { other = v; end++; continue; }
      break;
    }
    let run = steps.slice(n, end);
    if ( other ) {
      const diag = isDiag(first) ? first : other;
      const straight = isDiag(first) ? other : first;
      const nd = run.filter(v => same(v, diag)).length;
      const ns = run.length - nd;
      const orders = [
        [...Array(nd).fill(diag), ...Array(ns).fill(straight)],
        [...Array(ns).fill(straight), ...Array(nd).fill(diag)]
      ];
      for ( const order of orders ) {
        let at = out.at(-1);
        const cells = [];
        let ok = true;
        for ( const v of order ) {
          const next = { i: at.i + v.di, j: at.j + v.dj };
          if ( !canStep(at, next) ) { ok = false; break; }
          cells.push(next);
          at = next;
        }
        if ( ok ) { run = order; break; }
      }
    }
    for ( const v of run ) {
      const at = out.at(-1);
      out.push({ i: at.i + v.di, j: at.j + v.dj });
    }
    n = end;
  }
  return out;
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
 * A small priority queue (binary heap) ordered by `w` (cost plus tie-break), so the search always takes the cheapest space next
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
      if ( a[parent].w <= a[n].w ) break;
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
        if ( (l < a.length) && (a[l].w < a[m].w) ) m = l;
        if ( (r < a.length) && (a[r].w < a[m].w) ) m = r;
        if ( m === n ) break;
        [a[m], a[n]] = [a[n], a[m]];
        n = m;
      }
    }
    return top;
  }
}
