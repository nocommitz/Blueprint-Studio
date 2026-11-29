// Blueline — walls read straight from a CAD PDF's own lines.
//
// CAD drawings draw a wall as two parallel lines one wall-thickness apart, often with
// hatching between them, and a window as a few lines running along the wall between the
// two faces. Reading those lines from the PDF (instead of from a picture of the page)
// finds walls at any angle and puts them exactly where they were drawn.
// Pure JS: runs in the browser and in Node.

/**
 * Every stroked line of a PDF page, in the pixels of the render viewport.
 * @param opList  page.getOperatorList() (pdf.js 4.x)
 * @param OPS     pdfjs.OPS
 * @param transform  viewport.transform
 * @returns {{ lines: number[][], fills: number[][][] }}  lines [x0,y0,x1,y1]; fills: polygons [[x,y]...]
 */
export function pageLines(opList, OPS, transform) {
  const lines = [], fills = [];
  const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
  const STROKE = new Set([OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
  const FILL = new Set([OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
  let ctm = transform.slice(), last = [0, 0];
  const stack = [];
  const { fnArray, argsArray } = opList;
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i], a = argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = mul(ctm, a);
    else if (fn === OPS.paintFormXObjectBegin) { stack.push(ctm); if (Array.isArray(a?.[0]) && a[0].length === 6) ctm = mul(ctm, a[0]); }
    else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
    else if (fn === OPS.constructPath) {
      // what the path is for: the painting op after it (clip paths are skipped)
      let k = i + 1;
      while (k < fnArray.length && fnArray[k] === OPS.constructPath) k++;
      const paint = fnArray[k];
      const stroke = STROKE.has(paint), fill = FILL.has(paint);
      const [ops, args] = a;
      const P = (x, y) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]];
      const subs = [];
      let cur = null, j = 0;
      const start = p => { cur = [p]; subs.push(cur); };
      for (const o of ops) {
        if (o === OPS.moveTo) { start(P(args[j], args[j + 1])); j += 2; }
        else if (o === OPS.lineTo) { if (!cur) start(P(...last)); cur.push(P(args[j], args[j + 1])); last = [args[j], args[j + 1]]; j += 2; }
        else if (o === OPS.rectangle) {
          const [x, y, w, h] = [args[j], args[j + 1], args[j + 2], args[j + 3]];
          subs.push([P(x, y), P(x + w, y), P(x + w, y + h), P(x, y + h), P(x, y)]); cur = null; j += 4;
        } else if (o === OPS.curveTo || o === OPS.curveTo2 || o === OPS.curveTo3) {
          // flatten the curve into a few straight pieces
          const n = o === OPS.curveTo ? 6 : 4;
          const c = args.slice(j, j + n);
          const p0 = cur ? null : last;
          if (!cur) start(P(...p0));
          const [ax, ay] = invert(ctm, cur[cur.length - 1]);
          let c1, c2, e;
          if (o === OPS.curveTo) { c1 = [c[0], c[1]]; c2 = [c[2], c[3]]; e = [c[4], c[5]]; }
          else if (o === OPS.curveTo2) { c1 = [ax, ay]; c2 = [c[0], c[1]]; e = [c[2], c[3]]; }
          else { c1 = [c[0], c[1]]; c2 = [c[2], c[3]]; e = [c[2], c[3]]; }
          for (let s = 1; s <= 8; s++) {
            const t = s / 8, u = 1 - t;
            const x = u * u * u * ax + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t * t * t * e[0];
            const y = u * u * u * ay + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t * t * t * e[1];
            cur.push(P(x, y));
          }
          last = e; j += n;
        } else if (o === OPS.closePath) { if (cur && cur.length > 1) cur.push(cur[0]); }
      }
      if (cur) last = invert(ctm, cur[cur.length - 1]);
      for (const s of subs) {
        if (stroke) for (let q = 1; q < s.length; q++) lines.push([s[q - 1][0], s[q - 1][1], s[q][0], s[q][1]]);
        if (fill && s.length >= 3) fills.push(s);
      }
    }
  }
  return { lines, fills };
}

function invert(m, [x, y]) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return [x, y];
  const dx = x - m[4], dy = y - m[5];
  return [(m[3] * dx - m[2] * dy) / det, (-m[1] * dx + m[0] * dy) / det];
}

const DEG = Math.PI / 180;

/**
 * Walls and windows from the page's lines.
 * @param lines  [x0,y0,x1,y1] in image pixels
 * @param ppm    image pixels per metre (from the paper size and drawing scale)
 * @returns {{ walls: number[][][], glass: number[][][] }}  quads [[x,y] x4] in image pixels
 */
export function findWalls(lines, ppm, debug = null) {
  const t0 = 0.07 * ppm, t1 = 0.42 * ppm;            // wall thickness range
  const minFace = 0.3 * ppm, minShort = 0.12 * ppm;   // shortest wall face (short ones must be boxed in)
  const L = mergeCollinear(lines, ppm);
  // dashed lines (hidden beams, roof lines) and hatching are not wall faces
  markDashed(L, ppm);
  markHatch(L, ppm);

  // spatial index of every line, for "what is drawn inside this strip?"
  const G = 0.5 * ppm;
  const index = new Map();
  L.forEach((l, id) => {
    const gx0 = Math.floor(Math.min(l.x0, l.x1) / G), gx1 = Math.floor(Math.max(l.x0, l.x1) / G);
    const gy0 = Math.floor(Math.min(l.y0, l.y1) / G), gy1 = Math.floor(Math.max(l.y0, l.y1) / G);
    if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 4000) return;
    for (let gy = gy0; gy <= gy1; gy++) for (let gx = gx0; gx <= gx1; gx++) {
      const key = gy * 100000 + gx;
      let a = index.get(key); if (!a) index.set(key, a = []);
      a.push(id);
    }
  });
  const stamp = new Int32Array(L.length).fill(-1);
  let query = 0;
  const near = (x0, y0, x1, y1) => {
    const out = [];
    query++;
    for (let gy = Math.floor(y0 / G); gy <= Math.floor(y1 / G); gy++)
      for (let gx = Math.floor(x0 / G); gx <= Math.floor(x1 / G); gx++)
        for (const id of index.get(gy * 100000 + gx) || []) if (stamp[id] !== query) { stamp[id] = query; out.push(id); }
    return out;
  };

  // candidate faces, by angle (1° bins), each bin sorted by offset
  const faces = L.filter(l => l.len >= minShort && !l.dashed && !l.hatch);
  const bins = Array.from({ length: 182 }, () => []);
  for (const f of faces) bins[Math.round(f.th / DEG) + 1].push(f);
  for (const b of bins) b.sort((p, q) => p.rho - q.rho);

  const walls = [], glass = [], runs = [];
  const pairs = [];
  for (const a of faces) {
    const bin = Math.round(a.th / DEG) + 1;
    for (let bi = Math.max(0, bin - 1); bi <= Math.min(181, bin + 1); bi++) {
      for (const b of bins[bi]) {
        if (b === a || Math.abs(b.th - a.th) > 1.2 * DEG) continue;
        // b on a's +normal side, one wall-thickness away
        const mx = (b.x0 + b.x1) / 2, my = (b.y0 + b.y1) / 2;
        const s = a.nx * mx + a.ny * my - a.rho;
        if (s < t0 || s > t1) continue;
        const ub0 = a.ux * b.x0 + a.uy * b.y0, ub1 = a.ux * b.x1 + a.uy * b.y1;
        const u0 = Math.max(a.u0, Math.min(ub0, ub1)), u1 = Math.min(a.u1, Math.max(ub0, ub1));
        const ov = u1 - u0;
        if (ov < minShort) continue;
        if (ov < minFace || a.len < minFace || b.len < minFace) {
          // short faces (piers between openings): only when both lines are short and boxed in at both ends
          if (Math.abs(a.len - b.len) > 0.25 * s + 2 || ov < Math.min(a.len, b.len) * 0.8) continue;
          pairs.push({ a, b, s, u0, u1, short: true });
        } else pairs.push({ a, b, s, u0, u1, short: false });
      }
    }
  }

  for (const p of pairs) {
    const { a, b, s } = p;
    // extend over a corner: when one face runs on past the other by about a wall thickness
    let u0 = p.u0, u1 = p.u1;
    const ub = [a.ux * b.x0 + a.uy * b.y0, a.ux * b.x1 + a.uy * b.y1].sort((x, y) => x - y);
    const lo = Math.min(a.u0, ub[0]), hi = Math.max(a.u1, ub[1]);
    if (u0 - lo <= 1.3 * s + 2) u0 = lo;
    if (hi - u1 <= 1.3 * s + 2) u1 = hi;

    // everything drawn inside the strip between the faces
    const P = (u, v) => [a.ux * u + a.nx * (a.rho + v), a.uy * u + a.ny * (a.rho + v)];
    const corners = [P(u0, 0), P(u1, 0), P(u0, s), P(u1, s)];
    const xs = corners.map(c => c[0]), ys = corners.map(c => c[1]);
    const inner = [], stubs = [], caps = [], rungs = [];
    const echo = new Set();   // lines the same distance again beyond a face: -1 = one before a, 2 = one after b...
    for (const id of near(Math.min(...xs) - s, Math.min(...ys) - s, Math.max(...xs) + s, Math.max(...ys) + s)) {
      const l = L[id];
      if (l === a || l === b) continue;
      // the line in the strip's own frame: u along the wall, v across (0 = face a, s = face b)
      const pu0 = a.ux * l.x0 + a.uy * l.y0, pv0 = a.nx * l.x0 + a.ny * l.y0 - a.rho;
      const pu1 = a.ux * l.x1 + a.uy * l.y1, pv1 = a.nx * l.x1 + a.ny * l.y1 - a.rho;
      const par = Math.abs(angDiff(l.th, a.th)) < 2.5 * DEG;
      if (par) {
        if (l.dashed || l.hatch) continue;   // hidden or demolished work, hatching
        const v = (pv0 + pv1) / 2;
        const lu0 = Math.max(u0, Math.min(pu0, pu1)), lu1 = Math.min(u1, Math.max(pu0, pu1));
        if (lu1 - lu0 <= 0) continue;
        if (v > 0.12 * s && v < 0.88 * s) {
          // lines along the wall: glass when long, loose marks (text) when short
          if (lu1 - lu0 >= 0.3 * ppm || lu1 - lu0 >= 0.8 * (u1 - u0)) inner.push({ v: v / s, u0: lu0, u1: lu1 });
        } else if ((lu1 - lu0) > 0.5 * (p.u1 - p.u0) && l.len >= 0.5 * Math.min(a.len, b.len))
          for (const m of [-2, -1, 2, 3]) if (Math.abs(v - m * s) < 0.25 * s) echo.add(m);
        continue;
      }
      // a crossing line: clip it to the strip
      const c = clipToStrip(pu0, pv0, pu1, pv1, u0 - 1, u1 + 1, s);
      if (!c) continue;
      const [cu0, cv0, cu1, cv1] = c;
      const span = Math.abs(cv1 - cv0);
      if (span >= 0.8 * s) {
        // runs right across: a jamb or wall end where it meets the ends, hatching otherwise
        const um = (cu0 + cu1) / 2;
        if (um - p.u0 < 0.1 * s + 2 || p.u1 - um < 0.1 * s + 2 || Math.abs(angDiff(l.th, a.th)) > 80 * DEG) caps.push(um);
        // a rung: a line from face to face that stops at both (the bar of an H, the slant of
        // an N), as opposed to a dimension or grid line that runs on through the wall
        const vIn = Math.min(pv0, pv1), vOut = Math.max(pv0, pv1);
        if (vIn > -0.15 * s - 1 && vOut < 1.15 * s + 1 && um - u0 > 0.15 * ppm && u1 - um > 0.15 * ppm) rungs.push(um);
      } else {
        // a long line that ends inside the strip, away from both faces: furniture or a
        // dimension line, not a wall (text strokes are short and don't count: text is often
        // written across a wall)
        if (l.len >= 0.2 * ppm) for (const [eu, ev] of [[pu0, pv0], [pu1, pv1]])
          if (ev > 0.18 * s && ev < 0.82 * s && eu > u0 && eu < u1) stubs.push(eu);
      }
    }
    // evenly spaced lines on and on (stair treads, hatching, slatted tables) are not a wall;
    // one extra line beside a wall (a sill, a skirting, an older face) is common
    const has = m => echo.has(m);
    if ((has(-1) && has(2)) || (has(-1) && has(-2)) || (has(2) && has(3))) { debug?.push({ p, why: 'repeat' }); continue; }
    // one to three rungs part-way along: the strokes of a big letter (hatching has many)
    if (rungs.length >= 1 && rungs.length <= 3 && u1 - u0 < 1.5 * ppm) { debug?.push({ p, why: 'letter' }); continue; }
    if (p.short) {
      // a pier: a small solid box, closed at both ends
      const capped = e => caps.some(u => Math.abs(u - e) < 0.15 * s + 2);
      if (!capped(p.u0) || !capped(p.u1) || inner.length || echo.size) { debug?.push({ p, why: 'short' }); continue; }
    }
    // split the strip where lines inside it start and end; each piece is wall or window
    const cuts = new Set([u0, u1]);
    for (const q of inner) { cuts.add(q.u0); cuts.add(q.u1); }
    const us = [...cuts].filter(u => u >= u0 && u <= u1).sort((x, y) => x - y);
    let run = null;
    const flush = () => {
      if (!run) return;
      runs.push({ kind: run.kind, s, a, u0: run.u0, u1: run.u1, quad: [P(run.u0, 0), P(run.u1, 0), P(run.u1, s), P(run.u0, s)] });
      debug?.push({ p, run: run.kind, ru: [run.u0, run.u1], inner: inner.map(q => q.v.toFixed(2) + '@' + q.u0.toFixed(0) + '-' + q.u1.toFixed(0)).join(' ') });
      run = null;
    };
    for (let k = 1; k < us.length; k++) {
      const q0 = us[k - 1], q1 = us[k], len = q1 - q0;
      if (len <= 0.5) continue;
      const lines = inner.filter(q => q.u0 <= q0 + 0.2 * len && q.u1 >= q1 - 0.2 * len);
      const nStub = stubs.filter(u => u >= q0 && u <= q1).length;
      let kind = 'W';
      if (lines.length >= 2 || (lines.length === 1 && Math.abs(lines[0].v - 0.5) < 0.2)) kind = 'G';
      // a long stretch with lines along it is a cavity wall, not a window
      if (kind === 'G' && len > 4.5 * ppm) kind = 'W';
      // full of loose ends: text or a dimension line, not a wall
      if (nStub > 2 + len / (0.25 * ppm)) kind = null;
      if (!kind) { flush(); continue; }
      if (run && run.kind === kind && Math.abs(run.u1 - q0) < 1) run.u1 = q1;
      else { flush(); run = { kind, u0: q0, u1: q1 }; }
    }
    flush();
    debug?.push({ p, inner: inner.length, stubs: stubs.length, caps: caps.length });
  }

  // A strip that lies inside a thicker one belongs to it: the lines of a window frame pair up
  // among themselves, and so does hatching inside a wall. The thicker strip decides.
  const R = 0.6 * ppm, cellsOf = new Map();
  runs.forEach((r, id) => {
    const xs = r.quad.map(q => q[0]), ys = r.quad.map(q => q[1]);
    for (let gy = Math.floor(Math.min(...ys) / R); gy <= Math.floor(Math.max(...ys) / R); gy++)
      for (let gx = Math.floor(Math.min(...xs) / R); gx <= Math.floor(Math.max(...xs) / R); gx++) {
        const key = gy * 100000 + gx;
        let a = cellsOf.get(key); if (!a) cellsOf.set(key, a = []);
        a.push(id);
      }
  });
  const inStrip = (o, x, y) => {
    const u = o.a.ux * x + o.a.uy * y, v = o.a.nx * x + o.a.ny * y - o.a.rho;
    return u >= o.u0 - 0.5 && u <= o.u1 + 0.5 && v >= -0.5 && v <= o.s + 0.5;
  };
  for (const r of runs) {
    const P = (fu, fv) => [r.a.ux * (r.u0 + fu * (r.u1 - r.u0)) + r.a.nx * (r.a.rho + fv * r.s),
      r.a.uy * (r.u0 + fu * (r.u1 - r.u0)) + r.a.ny * (r.a.rho + fv * r.s)];
    const pts = [];
    for (const fu of [0.15, 0.5, 0.85]) for (const fv of [0.25, 0.5, 0.75]) pts.push(P(fu, fv));
    const others = new Set();
    for (const [x, y] of pts) for (const id of cellsOf.get(Math.floor(y / R) * 100000 + Math.floor(x / R)) || []) others.add(runs[id]);
    for (const o of others) {
      if (o === r || o.s <= r.s + 0.5) continue;
      if (pts.filter(([x, y]) => inStrip(o, x, y)).length >= 6) { r.inside = true; break; }
    }
  }
  for (const r of runs) if (!r.inside) (r.kind === 'G' ? glass : walls).push(r.quad);

  // Where a wall meets another side-on (a T), the face it joins is broken for the width of the
  // joining wall while the far face runs on: bridge such short breaks.
  const byFace = new Map();
  for (const r of runs) {
    if (r.inside || r.kind !== 'W') continue;
    const key = r.a.id + ':' + Math.round(r.s);
    let a = byFace.get(key); if (!a) byFace.set(key, a = []);
    a.push(r);
  }
  for (const list of byFace.values()) {
    list.sort((p, q) => p.u0 - q.u0);
    for (let k = 1; k < list.length; k++) {
      const p = list[k - 1], q = list[k], gap = q.u0 - p.u1;
      if (gap <= 0 || gap > 0.45 * ppm || Math.abs(p.s - q.s) > 1.5) continue;
      const a = p.a, P = (u, v) => [a.ux * u + a.nx * (a.rho + v), a.uy * u + a.ny * (a.rho + v)];
      if (a.u0 <= p.u1 && a.u1 >= q.u0) walls.push([P(p.u1, 0), P(q.u0, 0), P(q.u0, p.s), P(p.u1, p.s)]);
    }
  }
  return { walls, glass };
}

function angDiff(p, q) {
  let d = p - q;
  while (d > Math.PI / 2) d -= Math.PI;
  while (d < -Math.PI / 2) d += Math.PI;
  return d;
}

// clip a segment (strip frame) to u in [ua, ub], v in [0, s]
function clipToStrip(u0, v0, u1, v1, ua, ub, s) {
  let t0 = 0, t1 = 1;
  const du = u1 - u0, dv = v1 - v0;
  for (const [p, q] of [[-du, u0 - ua], [du, ub - u0], [-dv, v0], [dv, s - v0]]) {
    if (p === 0) { if (q < 0) return null; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; }
    else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  return [u0 + t0 * du, v0 + t0 * dv, u0 + t1 * du, v0 + t1 * dv];
}

// Lines in a direction frame: th in [-0.5°, 179.5°), unit u along, n across, rho offset, u0 < u1.
// Pieces of one line (CAD splits lines where others cross them) are joined into one.
function mergeCollinear(raw, ppm) {
  const segs = [];
  for (const [x0, y0, x1, y1] of raw) {
    const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy);
    if (len < 0.5) continue;
    let th = Math.atan2(dy, dx);
    if (th < -0.5 * DEG) th += Math.PI;
    if (th >= Math.PI - 0.5 * DEG) th -= Math.PI;
    segs.push({ x0, y0, x1, y1, th });
  }
  segs.sort((p, q) => p.th - q.th);
  const out = [];
  const tolA = 0.35 * DEG, tolR = 0.9, gapU = 1.5;
  let i = 0;
  while (i < segs.length) {
    // a run of near-equal angles
    let j = i + 1;
    while (j < segs.length && segs[j].th - segs[j - 1].th < tolA && segs[j].th - segs[i].th < 3 * tolA) j++;
    const grp = segs.slice(i, j);
    const th = grp.reduce((s, g) => s + g.th, 0) / grp.length;
    const ux = Math.cos(th), uy = Math.sin(th), nx = -uy, ny = ux;
    for (const g of grp) {
      g.rho = nx * g.x0 + ny * g.y0;
      const a = ux * g.x0 + uy * g.y0, b = ux * g.x1 + uy * g.y1;
      g.u0 = Math.min(a, b); g.u1 = Math.max(a, b);
    }
    grp.sort((p, q) => p.rho - q.rho);
    let k = 0;
    while (k < grp.length) {
      let m = k + 1;
      while (m < grp.length && grp[m].rho - grp[m - 1].rho < tolR) m++;
      const line = grp.slice(k, m).sort((p, q) => p.u0 - q.u0);
      const rho = line.reduce((s, g) => s + g.rho, 0) / line.length;
      let cur = null;
      for (const g of line) {
        if (cur && g.u0 <= cur.u1 + gapU) cur.u1 = Math.max(cur.u1, g.u1);
        else { if (cur) out.push(cur); cur = { th, ux, uy, nx, ny, rho, u0: g.u0, u1: g.u1 }; }
      }
      if (cur) out.push(cur);
      k = m;
    }
    i = j;
  }
  out.forEach((l, id) => { l.id = id; });
  for (const l of out) {
    l.len = l.u1 - l.u0;
    l.x0 = l.ux * l.u0 + l.nx * l.rho; l.y0 = l.uy * l.u0 + l.ny * l.rho;
    l.x1 = l.ux * l.u1 + l.nx * l.rho; l.y1 = l.uy * l.u1 + l.ny * l.rho;
  }
  return out;
}

// A dashed line is a row of short pieces on one line with regular breaks.
function markDashed(L, ppm) {
  const byLine = new Map();
  for (const l of L) {
    const key = Math.round(l.th / (0.35 * DEG)) + ':' + Math.round(l.rho / 0.9);
    let a = byLine.get(key); if (!a) byLine.set(key, a = []);
    a.push(l);
  }
  const maxGap = 0.25 * ppm, maxDash = 1.2 * ppm;
  for (const a of byLine.values()) {
    if (a.length < 3) continue;
    a.sort((p, q) => p.u0 - q.u0);
    let run = [a[0]];
    const end = () => { if (run.length >= 3) for (const l of run) l.dashed = true; };
    for (let k = 1; k < a.length; k++) {
      const gap = a[k].u0 - a[k - 1].u1;
      if (gap > 0 && gap <= maxGap && a[k].len <= maxDash && a[k - 1].len <= maxDash) run.push(a[k]);
      else { end(); run = [a[k]]; }
    }
    end();
  }
}

// Hatching: six or more parallel lines in a row, closely and evenly spaced.
function markHatch(L, ppm) {
  const maxPitch = 0.1 * ppm;
  const byAngle = [...L].sort((p, q) => p.th - q.th);
  let i = 0;
  while (i < byAngle.length) {
    let j = i + 1;
    while (j < byAngle.length && byAngle[j].th - byAngle[i].th < 0.6 * DEG) j++;
    const grp = byAngle.slice(i, j).sort((p, q) => p.rho - q.rho);
    i = j;
    if (grp.length < 6) continue;
    // chains: each line's nearest overlapping neighbour on the far side
    const next = new Array(grp.length).fill(-1);
    for (let k = 0; k < grp.length; k++) {
      const a = grp[k];
      for (let m = k + 1; m < grp.length && grp[m].rho - a.rho <= maxPitch; m++) {
        const b = grp[m];
        if (b.rho - a.rho < 0.4) continue;
        const ov = Math.min(a.u1, b.u1) - Math.max(a.u0, b.u0);
        if (ov >= 0.3 * Math.min(a.len, b.len)) { next[k] = m; break; }
      }
    }
    const seen = new Uint8Array(grp.length);
    for (let k = 0; k < grp.length; k++) {
      if (seen[k]) continue;
      const chain = [k];
      seen[k] = 1;
      while (next[chain[chain.length - 1]] >= 0) {
        const n = next[chain[chain.length - 1]];
        const p1 = grp[n].rho - grp[chain[chain.length - 1]].rho;
        if (chain.length >= 2) {
          const p0 = grp[chain[chain.length - 1]].rho - grp[chain[chain.length - 2]].rho;
          if (Math.abs(p1 - p0) > 0.35 * Math.max(p0, p1)) break;   // the spacing changed: end of the run
        }
        if (seen[n]) break;
        chain.push(n); seen[n] = 1;
      }
      if (chain.length >= 6) for (const c of chain) grp[c].hatch = true;
    }
  }
}

/** Fill polygons into a W×H mask (even-odd scanline fill). */
export function rasterize(polys, W, H, mask = new Uint8Array(W * H)) {
  for (const poly of polys) {
    const ys = poly.map(p => p[1]);
    const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(H - 1, Math.ceil(Math.max(...ys)));
    for (let y = y0; y <= y1; y++) {
      const yc = y + 0.5, xs = [];
      for (let k = 0; k < poly.length; k++) {
        const [ax, ay] = poly[k], [bx, by] = poly[(k + 1) % poly.length];
        if ((ay <= yc && by > yc) || (by <= yc && ay > yc)) xs.push(ax + (yc - ay) / (by - ay) * (bx - ax));
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xa = Math.max(0, Math.round(xs[k])), xb = Math.min(W - 1, Math.round(xs[k + 1]) - 1);
        for (let x = xa; x <= xb; x++) mask[y * W + x] = 1;
      }
    }
  }
  return mask;
}
