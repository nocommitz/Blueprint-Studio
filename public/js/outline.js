// Blueline — smooth outlines for the grid model.
//
// The plan reader works on a 5 cm grid, so an angled wall comes out as a staircase of cells.
// This traces the outline of each kind of cell (wall, window, door…) and straightens it.
// Every boundary between two kinds of cell is straightened once, and both sides use the
// result, so neighbouring pieces (a wall and the window in it) still meet exactly.
// Pure JS: works in cell units (x = column, y = row).

/**
 * @param {number} cols
 * @param {number} rows
 * @param {Uint8Array} label  one small integer per cell (row-major); cells with different
 *                            labels are kept apart, 0 is "nothing"
 * @param {number} tol        how far (in cells) a straightened edge may stray from the cells
 */
export function outlines(cols, rows, label, tol = 1) {
  const VW = cols + 1;                                  // vertices per grid line
  const lab = (c, r) => (c < 0 || r < 0 || c >= cols || r >= rows ? 0 : label[r * cols + c]);
  // boundary edges: h(c, r) between cells (c, r-1) and (c, r); v(c, r) between (c-1, r) and (c, r)
  const hEdge = (c, r) => lab(c, r - 1) !== lab(c, r);
  const vEdge = (c, r) => lab(c - 1, r) !== lab(c, r);
  const pairH = (c, r) => pairKey(lab(c, r - 1), lab(c, r));
  const pairV = (c, r) => pairKey(lab(c - 1, r), lab(c, r));

  // the boundary edges at a vertex: [neighbour vertex, edge id, pair]
  // edge ids: 2*(r*VW+c) for h(c, r), 2*(r*VW+c)+1 for v(c, r)
  const around = (c, r) => {
    const out = [];
    if (c < cols && hEdge(c, r)) out.push([c + 1, r, 2 * (r * VW + c), pairH(c, r)]);
    if (c > 0 && hEdge(c - 1, r)) out.push([c - 1, r, 2 * (r * VW + c - 1), pairH(c - 1, r)]);
    if (r < rows && vEdge(c, r)) out.push([c, r + 1, 2 * (r * VW + c) + 1, pairV(c, r)]);
    if (r > 0 && vEdge(c, r - 1)) out.push([c, r - 1, 2 * ((r - 1) * VW + c) + 1, pairV(c, r - 1)]);
    return out;
  };

  // ---- 1. straighten: walk every boundary between two kinds once ------------------------
  // A vertex where the boundary branches or where the two kinds change is fixed; the runs in
  // between are simplified (Douglas–Peucker) and only the corners they need are kept.
  const keep = new Uint8Array(VW * (rows + 1));
  const done = new Uint8Array(2 * VW * (rows + 1));
  const isJunction = (c, r) => {
    const e = around(c, r);
    return e.length !== 2 || e[0][3] !== e[1][3];
  };
  const walk = (c0, r0, first) => {
    // follow a run from (c0, r0) along `first` until a junction (or back to the start)
    const pts = [[c0, r0]];
    let [c, r, id] = first;
    done[id] = 1;
    for (;;) {
      pts.push([c, r]);
      if (c === c0 && r === r0) break;
      if (isJunction(c, r)) break;
      const next = around(c, r).find(e => !done[e[2]]);
      if (!next) break;
      done[next[2]] = 1;
      [c, r] = next;
    }
    return pts;
  };
  const simplify = pts => {
    keep[pts[0][1] * VW + pts[0][0]] = 1;
    keep[pts[pts.length - 1][1] * VW + pts[pts.length - 1][0]] = 1;
    dp(pts, 0, pts.length - 1, tol, i => { keep[pts[i][1] * VW + pts[i][0]] = 1; });
  };
  const junctions = [];
  for (let r = 0; r <= rows; r++) for (let c = 0; c <= cols; c++) {
    const e = around(c, r);
    if (!e.length) continue;
    if (e.length !== 2 || e[0][3] !== e[1][3]) junctions.push([c, r]);
  }
  for (const [c, r] of junctions) {
    keep[r * VW + c] = 1;
    for (const e of around(c, r)) if (!done[e[2]]) simplify(walk(c, r, e));
  }
  // closed loops with no junction on them: anchor at two fixed, far-apart points
  for (let r = 0; r <= rows; r++) for (let c = 0; c <= cols; c++) {
    const e = around(c, r).find(x => !done[x[2]]);
    if (!e) continue;
    const loop = walk(c, r, e);           // (c, r) is the loop's first vertex in scan order
    loop.pop();                           // drop the repeated start
    let far = 0, best = -1;
    loop.forEach(([x, y], i) => { const d = (x - c) ** 2 + (y - r) ** 2; if (d > best) { best = d; far = i; } });
    simplify(loop.slice(0, far + 1));
    simplify([...loop.slice(far), loop[0]]);
  }

  // ---- 2. rings of any set of kinds, using only the kept vertices ------------------------
  /**
   * @param {(label:number)=>boolean} test  which labels make up the region
   * @returns {{outer:number[][], holes:number[][][]}[]}  polygons in cell units
   */
  function polygons(test) {
    const inR = (c, r) => test(lab(c, r));
    // directed boundary edges, region on the left (y down): start vertex -> [end vertex]
    const out = new Map();
    const add = (a, b) => { let l = out.get(a); if (!l) out.set(a, l = []); l.push(b); };
    for (let r = 0; r <= rows; r++) for (let c = 0; c <= cols; c++) {
      if (c < cols) {
        const up = inR(c, r - 1), dn = inR(c, r);
        if (up && !dn) add(r * VW + c, r * VW + c + 1);
        else if (!up && dn) add(r * VW + c + 1, r * VW + c);
      }
      if (r < rows) {
        const lf = inR(c - 1, r), rt = inR(c, r);
        if (rt && !lf) add(r * VW + c, (r + 1) * VW + c);
        else if (lf && !rt) add((r + 1) * VW + c, r * VW + c);
      }
    }
    const rings = [];
    const xy = v => [v % VW, (v / VW) | 0];
    for (const [start, list] of out) {
      while (list.length) {
        const ring = [start];
        let prev = start, cur = list.pop();
        let guard = 0;
        while (cur !== start && guard++ < 1e7) {
          ring.push(cur);
          const nexts = out.get(cur);
          if (!nexts || !nexts.length) break;
          let pick = 0;
          if (nexts.length > 1) {
            // two ways on (cells touching at a corner): turn left, so they stay apart
            const [px, py] = xy(prev), [cx, cy] = xy(cur);
            const dx = cx - px, dy = cy - py;
            const rank = v => { const [nx, ny] = xy(v); const ex = nx - cx, ey = ny - cy;
              return ex === dy && ey === -dx ? 0 : ex === dx && ey === dy ? 1 : 2; };
            pick = nexts.reduce((b, v, i) => (rank(v) < rank(nexts[b]) ? i : b), 0);
          }
          prev = cur;
          cur = nexts.splice(pick, 1)[0];
        }
        if (ring.length >= 4) rings.push(ring);
      }
    }
    // outer rings run one way round, holes the other
    const polys = [], holes = [];
    for (const ring of rings) {
      const full = ring.map(xy);
      const pts = ring.filter(v => keep[v]).map(xy);
      if (pts.length < 3) continue;
      const area = signedArea(full);
      if (area < 0) polys.push({ outer: pts, full, area: -area, holes: [], box: bbox(full) });
      else holes.push({ pts, full });
    }
    polys.sort((p, q) => p.area - q.area);
    for (const h of holes) {
      // a point just inside the hole: beside its first edge, on the right (the non-region side)
      const [ax, ay] = h.full[0], [bx, by] = h.full[1];
      const px = (ax + bx) / 2 - 0.5 * (by - ay), py = (ay + by) / 2 + 0.5 * (bx - ax);
      const owner = polys.find(p => px > p.box[0] && px < p.box[2] && py > p.box[1] && py < p.box[3] && pointIn(p.full, px, py));
      if (owner) owner.holes.push(h.pts);
    }
    return polys.map(p => ({ outer: p.outer, holes: p.holes }));
  }

  return { polygons };
}

function pairKey(a, b) { return a < b ? a * 256 + b : b * 256 + a; }

// Douglas–Peucker over pts[i..j] (endpoints kept by the caller)
function dp(pts, i, j, tol, mark) {
  if (j - i < 2) return;
  const [ax, ay] = pts[i], [bx, by] = pts[j];
  const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy);
  let best = -1, at = -1;
  for (let k = i + 1; k < j; k++) {
    const [px, py] = pts[k];
    const d = len ? Math.abs(dx * (py - ay) - dy * (px - ax)) / len : Math.hypot(px - ax, py - ay);
    if (d > best + 1e-9) { best = d; at = k; }
  }
  if (best > tol) {
    mark(at);
    dp(pts, i, at, tol, mark);
    dp(pts, at, j, tol, mark);
  }
}

function signedArea(p) {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const [x0, y0] = p[i], [x1, y1] = p[(i + 1) % p.length];
    a += x0 * y1 - x1 * y0;
  }
  return a / 2;
}

function bbox(p) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of p) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
  return [x0, y0, x1, y1];
}

function pointIn(p, x, y) {
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, yi] = p[i], [xj, yj] = p[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Principal axis of a set of cells: centre, unit direction along, length and depth (cells). */
export function axisOf(cells, cols) {
  let sx = 0, sy = 0;
  for (const k of cells) { sx += k % cols + 0.5; sy += ((k / cols) | 0) + 0.5; }
  const n = cells.length, mx = sx / n, my = sy / n;
  let xx = 0, xy = 0, yy = 0;
  for (const k of cells) {
    const dx = k % cols + 0.5 - mx, dy = ((k / cols) | 0) + 0.5 - my;
    xx += dx * dx; xy += dx * dy; yy += dy * dy;
  }
  const th = 0.5 * Math.atan2(2 * xy, xx - yy);
  const ux = Math.cos(th), uy = Math.sin(th);
  let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
  for (const k of cells) {
    const dx = k % cols + 0.5 - mx, dy = ((k / cols) | 0) + 0.5 - my;
    const a = dx * ux + dy * uy, b = -dx * uy + dy * ux;
    if (a < a0) a0 = a; if (a > a1) a1 = a; if (b < b0) b0 = b; if (b > b1) b1 = b;
  }
  // centre the extents (cells are 1 wide: add half a cell each side)
  const ca = (a0 + a1) / 2, cb = (b0 + b1) / 2;
  return { x: mx + ca * ux - cb * uy, y: my + ca * uy + cb * ux, ux, uy, length: a1 - a0 + 1, depth: b1 - b0 + 1 };
}
