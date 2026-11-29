// Blueline — floor plan reader.
// Turns a raster image of a floor plan (plus any text found on it) into a grid model
// the 3D viewer can build from. Runs in the browser and in Node (pure JS, no deps).
//
// Grid codes:  W wall · G window · D door gap (gets a lintel) · f floor · w wet floor
//              o outdoor (patio/balcony) · . nothing

export const CELL = 0.05; // metres per grid cell

const DIMS_RE = /(\d+(?:[.,]\d+)?)\s*[×xX*]\s*(\d+(?:[.,]\d+)?)\s*m\b/;

/**
 * @param {{width:number,height:number,data:Uint8ClampedArray|Uint8Array,channels?:number}} img
 * @param {{str:string,x:number,y:number,w?:number}[]} texts  centre positions in image pixels
 * @param {{widthM?:number}} opts  widthM = overall building width, used if no room sizes are found
 */
export function parsePlan(img, texts = [], opts = {}) {
  const { width: W, height: H } = img;
  const ch = img.channels || Math.round(img.data.length / (W * H));
  const d = img.data;
  const N = W * H;
  const warnings = [];

  // ---- 1. classify pixels -------------------------------------------------
  const dark = new Uint8Array(N), blue = new Uint8Array(N), wet = new Uint8Array(N), outd = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const r = d[i * ch], g = d[i * ch + 1], b = d[i * ch + 2];
    const mx = Math.max(r, g, b);
    if (mx < 110) dark[i] = 1;
    else if (b > 180 && b - r > 70) blue[i] = 1;
    else if (r > 200 && g - r >= 5 && b - r >= 5) wet[i] = 1;
    else if (r > 200 && r < 248 && r - b >= 7 && r >= g) outd[i] = 1;
  }

  // thick ink = walls (text, hatching and stair treads are thin and drop out)
  const thick = open(dark, W, H, 3);

  // ---- 2. find the building: largest blob of wall + window ink -------------
  const B = 4, bw = Math.ceil(W / B), bh = Math.ceil(H / B);
  const blk = new Uint8Array(bw * bh);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (thick[i] || blue[i]) blk[((y / B) | 0) * bw + ((x / B) | 0)] = 1;
  }
  const comp = largestComponent(blk, bw, bh);
  if (!comp) throw new Error('No walls found on this plan.');
  const bb = { x0: comp.x0 * B, y0: comp.y0 * B, x1: (comp.x1 + 1) * B, y1: (comp.y1 + 1) * B };

  // ---- 3. scale (pixels per metre) from room size labels -------------------
  let ppm = null;
  const ratios = [];
  const solid = new Uint8Array(N);   // walls and windows both bound a room
  for (let i = 0; i < N; i++) solid[i] = thick[i] | blue[i];
  for (const t of texts) {
    const m = DIMS_RE.exec(t.str);
    if (!m || !inside(t, bb)) continue;
    const a = parseFloat(m[1].replace(',', '.')), b = parseFloat(m[2].replace(',', '.'));
    const cx = Math.round(t.x), cy = Math.round(t.y);
    // start each ray at the edge of the label so its own letters don't count as walls
    const sx = Math.round((t.w || 0) / 2) + 2, sy = Math.round((t.h || 0) / 2) + 2;
    const L = ray(solid, W, H, cx, cy, -1, 0, sx), R = ray(solid, W, H, cx, cy, 1, 0, sx);
    const U = ray(solid, W, H, cx, cy, 0, -1, sy), D = ray(solid, W, H, cx, cy, 0, 1, sy);
    // (a ray that starts on bold text stops at once: ignore those)
    if (L != null && R != null && R - L > 20) ratios.push((R - L) / a);
    if (U != null && D != null && D - U > 20) ratios.push((D - U) / b);
  }
  if (ratios.length >= 2) ppm = consensus(ratios);
  if (opts.widthM) ppm = (bb.x1 - bb.x0) / opts.widthM;
  if (!ppm) throw new Error('Could not work out the scale. Enter the overall building width.');

  // ---- 4. grid ------------------------------------------------------------
  const cp = ppm * CELL;                         // pixels per cell
  const margin = 3 / CELL;                       // 3 m around the building
  const gx0 = bb.x0 - margin * cp, gy0 = bb.y0 - margin * cp;
  const cols = Math.ceil((bb.x1 - bb.x0) / cp + 2 * margin);
  const rows = Math.ceil((bb.y1 - bb.y0) / cp + 2 * margin);
  const g = new Uint8Array(cols * rows);          // char codes
  const C = { '.': 46, W: 87, G: 71, D: 68, f: 102, w: 119, o: 111 };
  g.fill(C['.']);

  const inBB = (c, r) => {
    const px = gx0 + (c + 0.5) * cp, py = gy0 + (r + 0.5) * cp;
    return px >= bb.x0 - cp && px <= bb.x1 + cp && py >= bb.y0 - cp && py <= bb.y1 + cp;
  };

  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const px0 = Math.floor(gx0 + c * cp), py0 = Math.floor(gy0 + r * cp);
    const px1 = Math.floor(gx0 + (c + 1) * cp), py1 = Math.floor(gy0 + (r + 1) * cp);
    let n = 0, sT = 0, sB = 0, sO = 0;
    for (let y = Math.max(0, py0); y < Math.min(H, py1); y++)
      for (let x = Math.max(0, px0); x < Math.min(W, px1); x++) {
        const i = y * W + x; n++;
        sT += thick[i]; sB += blue[i]; sO += outd[i];
      }
    if (!n) continue;
    const k = r * cols + c;
    if (inBB(c, r) && sB / n >= 0.25) g[k] = C.G;
    else if (inBB(c, r) && sT / n >= 0.4) g[k] = C.W;
    else if (sO / n >= 0.5) g[k] = C.o;
  }

  // ---- 5. door gaps: short breaks in a straight wall -----------------------
  const maxGap = Math.round(1.1 / CELL), minArm = Math.round(0.3 / CELL);
  const isWall = k => g[k] === C.W || g[k] === C.G;
  const doorCells = [];
  // along rows (gaps in horizontal walls)
  for (let r = 0; r < rows; r++) {
    let c = 0;
    while (c < cols) {
      if (!isWall(r * cols + c)) { c++; continue; }
      let e = c; while (e < cols && isWall(r * cols + e)) e++;      // wall run [c,e)
      let s = e; while (s < cols && !isWall(r * cols + s)) s++;     // gap [e,s)
      if (s < cols && s - e <= maxGap && s - e >= 2 && e - c >= minArm) {
        let e2 = s; while (e2 < cols && isWall(r * cols + e2)) e2++;
        if (e2 - s >= minArm) for (let x = e; x < s; x++) doorCells.push(r * cols + x);
      }
      c = e === c ? c + 1 : e;
    }
  }
  // along columns (gaps in vertical walls)
  for (let c = 0; c < cols; c++) {
    let r = 0;
    while (r < rows) {
      if (!isWall(r * cols + c)) { r++; continue; }
      let e = r; while (e < rows && isWall(e * cols + c)) e++;
      let s = e; while (s < rows && !isWall(s * cols + c)) s++;
      if (s < rows && s - e <= maxGap && s - e >= 2 && e - r >= minArm) {
        let e2 = s; while (e2 < rows && isWall(e2 * cols + c)) e2++;
        if (e2 - s >= minArm) for (let y = e; y < s; y++) doorCells.push(y * cols + c);
      }
      r = e === r ? r + 1 : e;
    }
  }
  // a real door gap is only as thick as the wall: drop fills that are part of wide areas
  for (const k of doorCells) if (g[k] !== C.o) g[k] = C.D;

  // ---- 6. inside vs outside (flood from the edge, walls + doors block) -----
  const outside = new Uint8Array(cols * rows);
  const q = [];
  for (let c = 0; c < cols; c++) { q.push(c, (rows - 1) * cols + c); }
  for (let r = 0; r < rows; r++) { q.push(r * cols, r * cols + cols - 1); }
  for (const k of q) outside[k] = 1;
  for (let h = 0; h < q.length; h++) {
    const k = q[h], c = k % cols, r = (k / cols) | 0;
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nc = c + dc, nr = r + dr;
      if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
      const n = nr * cols + nc;
      if (outside[n] || g[n] === C.W || g[n] === C.G || g[n] === C.D) continue;
      outside[n] = 1; q.push(n);
    }
  }
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const k = r * cols + c;
    if (outside[k] || g[k] === C.W || g[k] === C.G || g[k] === C.D) continue;
    // floor: wet if the plan shades it as a wet area
    const px0 = Math.floor(gx0 + c * cp), py0 = Math.floor(gy0 + r * cp);
    let n = 0, sw = 0;
    for (let y = py0; y < py0 + cp && y < H; y++) for (let x = px0; x < px0 + cp && x < W; x++) { n++; sw += wet[y * W + x]; }
    g[k] = n && sw / n >= 0.4 ? C.w : C.f;
  }
  // lone specks of "wall" (bold label text, symbols) that touch no other wall
  // (inside the house they become floor again)
  const specks = [];
  filterComponents(g, cols, rows, C.W, cells => {
    const keep = cells.length >= 40 || cells.some(k => touches(g, cols, rows, k, [C.G, C.D]));
    if (!keep && cells.some(k => touches(g, cols, rows, k, [C.f, C.w]))) specks.push(...cells);
    return keep;
  });
  for (const k of specks) g[k] = C.f;
  // text inside wet rooms leaves dry specks: fill them in
  for (let pass = 0; pass < 3; pass++) for (let r = 1; r < rows - 1; r++) for (let c = 1; c < cols - 1; c++) {
    const k = r * cols + c;
    if (g[k] !== C.f) continue;
    let n = 0;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) if (g[k + dr * cols + dc] === C.w) n++;
    if (n >= 4) g[k] = C.w;
  }
  // door gaps that ended up outside (e.g. dashed patio edges) are not doors
  filterComponents(g, cols, rows, C.D, cells => cells.some(k => touches(g, cols, rows, k, [C.f, C.w])));

  // keep only outdoor areas that touch the building
  filterComponents(g, cols, rows, C.o, comp2 => comp2.some(k => near(g, cols, rows, k, [C.W, C.G, C.D], 6)));
  // outdoor areas are drawn with dashed edges: square each one off to its bounding box
  {
    const seen = new Uint8Array(cols * rows);
    for (let s = 0; s < g.length; s++) {
      if (g[s] !== C.o || seen[s]) continue;
      const qq = [s]; seen[s] = 1;
      let c0 = cols, r0 = rows, c1 = 0, r1 = 0;
      for (let h = 0; h < qq.length; h++) {
        const k = qq[h], c = k % cols, r = (k / cols) | 0;
        c0 = Math.min(c0, c); c1 = Math.max(c1, c); r0 = Math.min(r0, r); r1 = Math.max(r1, r);
        for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nc = c + dc, nr = r + dr;
          if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
          const n = nr * cols + nc;
          if (g[n] === C.o && !seen[n]) { seen[n] = 1; qq.push(n); }
        }
      }
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
        const k = r * cols + c;
        if (g[k] === C['.']) { g[k] = C.o; seen[k] = 1; }
      }
    }
  }

  // ---- 7. convert helpers: pixels → metres (origin = building top-left) ----
  const toM = (px, py) => ({ x: (px - bb.x0) / ppm, z: (py - bb.y0) / ppm });

  // ---- 8. rooms & stairs from the text ------------------------------------
  const rooms = [], stairs = [];
  const inner = texts.filter(t => inside(t, bb) && t.str.trim());
  for (const t of inner) {
    if (DIMS_RE.test(t.str) || /^[\d.,\s]+(m|mm)?\b/.test(t.str)) continue;   // sizes, not names
    if (/stair/i.test(t.str)) {
      const s = findStairs(dark, thick, W, H, t, ppm);
      if (s) {
        const a = toM(s.x0, s.y0), b = toM(s.x1, s.y1);
        stairs.push({ x0: a.x, z0: a.z, x1: b.x, z1: b.z, axis: s.axis,
          dir: /↓|down/i.test(t.str) ? 'down' : /↑|up/i.test(t.str) ? 'up' : null });
      } else warnings.push('Found a stairs label but could not find the stair treads.');
      continue;
    }
    // dims text just below the name?
    const dim = inner.find(u => DIMS_RE.test(u.str) && Math.abs(u.x - t.x) < 2 * ppm && u.y > t.y && u.y - t.y < 0.6 * ppm);
    const p = toM(t.x, t.y);
    rooms.push({ name: t.str.trim(), dims: dim ? DIMS_RE.exec(dim.str)[0] : null, x: p.x, z: p.z });
  }
  if (!texts.length) warnings.push('No text found on this plan, so rooms are not labelled.');

  const gridRows = [];
  for (let r = 0; r < rows; r++) gridRows.push(String.fromCharCode(...g.subarray(r * cols, (r + 1) * cols)));

  return {
    version: 1,
    cell: CELL,
    ppm,
    widthM: (bb.x1 - bb.x0) / ppm,
    depthM: (bb.y1 - bb.y0) / ppm,
    origin: { x: -margin * CELL, z: -margin * CELL },   // grid top-left, metres
    cols, rows, grid: gridRows,
    rooms, stairs, warnings,
  };
}

// ---------------------------------------------------------------- helpers
function inside(t, bb) { return t.x > bb.x0 && t.x < bb.x1 && t.y > bb.y0 && t.y < bb.y1; }
function median(a) { const s = [...a].sort((p, q) => p - q); return s[s.length >> 1]; }
// the value most measurements agree on (within 6%); rays that slip through a doorway
// come out too big, so ties go to the smaller value
function consensus(a) {
  let best = null;
  for (const v of a) {
    const group = a.filter(u => Math.abs(u - v) <= v * 0.06);
    if (!best || group.length > best.length || (group.length === best.length && v < best.v)) best = Object.assign(group, { v });
  }
  return median(best);
}

function integral(m, W, H) {
  const I = new Int32Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) { row += m[y * W + x]; I[(y + 1) * (W + 1) + x + 1] = I[y * (W + 1) + x + 1] + row; }
  }
  return I;
}
function boxSum(I, W, x0, y0, x1, y1) { // inclusive-exclusive
  const w = W + 1;
  return I[y1 * w + x1] - I[y0 * w + x1] - I[y1 * w + x0] + I[y0 * w + x0];
}
// morphological opening with a (2r+1)² square: removes ink thinner than 2r+1 px
function open(m, W, H, r) {
  const I = integral(m, W, H), full = (2 * r + 1) ** 2;
  const er = new Uint8Array(W * H);
  for (let y = r; y < H - r; y++) for (let x = r; x < W - r; x++)
    if (boxSum(I, W, x - r, y - r, x + r + 1, y + r + 1) === full) er[y * W + x] = 1;
  const I2 = integral(er, W, H), out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const x0 = Math.max(0, x - r), y0 = Math.max(0, y - r), x1 = Math.min(W, x + r + 1), y1 = Math.min(H, y + r + 1);
    if (boxSum(I2, W, x0, y0, x1, y1) > 0) out[y * W + x] = 1;
  }
  return out;
}
function ray(m, W, H, x, y, dx, dy, from = 0) {
  for (let s = from; ; s++) {
    const px = x + dx * s, py = y + dy * s;
    if (px < 0 || py < 0 || px >= W || py >= H) return null;
    if (m[py * W + px]) return dx ? px : py;
  }
}
function largestComponent(m, W, H) {
  const seen = new Uint8Array(W * H), comps = [];
  for (let s = 0; s < W * H; s++) {
    if (!m[s] || seen[s]) continue;
    const q = [s]; seen[s] = 1;
    let x0 = W, y0 = H, x1 = 0, y1 = 0;
    for (let h = 0; h < q.length; h++) {
      const k = q[h], x = k % W, y = (k / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const n = ny * W + nx;
        if (m[n] && !seen[n]) { seen[n] = 1; q.push(n); }
      }
    }
    comps.push({ size: q.length, x0, y0, x1, y1 });
  }
  if (!comps.length) return null;
  comps.sort((a, b) => b.size - a.size);
  // door openings can cut the walls into separate pieces: merge big pieces that
  // mostly sit over the main one (not side tables, legends or other drawings)
  const main = comps[0], best = { ...main };
  const area = c => (c.x1 - c.x0 + 1) * (c.y1 - c.y0 + 1);
  for (const c of comps.slice(1)) {
    if (c.size < main.size * 0.25) break;
    const ix = Math.min(c.x1, main.x1) - Math.max(c.x0, main.x0) + 1;
    const iy = Math.min(c.y1, main.y1) - Math.max(c.y0, main.y0) + 1;
    if (ix <= 0 || iy <= 0 || (ix * iy) / area(c) < 0.5) continue;
    best.x0 = Math.min(best.x0, c.x0); best.y0 = Math.min(best.y0, c.y0);
    best.x1 = Math.max(best.x1, c.x1); best.y1 = Math.max(best.y1, c.y1);
  }
  return best;
}
function touches(g, cols, rows, k, codes) {
  const c = k % cols, r = (k / cols) | 0;
  for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const nc = c + dc, nr = r + dr;
    if (nc >= 0 && nr >= 0 && nc < cols && nr < rows && codes.includes(g[nr * cols + nc])) return true;
  }
  return false;
}
function near(g, cols, rows, k, codes, rad) {
  const c = k % cols, r = (k / cols) | 0;
  for (let dr = -rad; dr <= rad; dr++) for (let dc = -rad; dc <= rad; dc++) {
    const nc = c + dc, nr = r + dr;
    if (nc >= 0 && nr >= 0 && nc < cols && nr < rows && codes.includes(g[nr * cols + nc])) return true;
  }
  return false;
}
function filterComponents(g, cols, rows, code, keep) {
  const seen = new Uint8Array(cols * rows);
  for (let s = 0; s < g.length; s++) {
    if (g[s] !== code || seen[s]) continue;
    const q = [s]; seen[s] = 1;
    for (let h = 0; h < q.length; h++) {
      const k = q[h], c = k % cols, r = (k / cols) | 0;
      for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nc = c + dc, nr = r + dr;
        if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
        const n = nr * cols + nc;
        if (g[n] === code && !seen[n]) { seen[n] = 1; q.push(n); }
      }
    }
    if (!keep(q)) for (const k of q) g[k] = 46;
  }
}
// Stair treads: a run of evenly spaced thin parallel lines around the label.
function findStairs(dark, thick, W, H, t, ppm) {
  const reach = Math.round(4 * ppm), minLen = 0.6 * ppm, maxThick = 0.06 * ppm;
  const best = [];
  for (const axis of ['z', 'x']) {
    // scan lines perpendicular to the walking direction
    const lines = [];
    let cur = null;
    const n = axis === 'z' ? H : W;
    const from = Math.max(0, Math.round((axis === 'z' ? t.y : t.x) - reach));
    const to = Math.min(n - 1, Math.round((axis === 'z' ? t.y : t.x) + reach));
    for (let s = from; s <= to; s++) {
      // longest thin-ink run through the label's cross position on this scan line
      const c = Math.round(axis === 'z' ? t.x : t.y);
      const at = (u) => axis === 'z' ? s * W + u : u * W + s;
      const lim = axis === 'z' ? W : H;
      let a = null, b = null;
      // search a little either side of the label for a run
      for (const off of [0, -0.4 * ppm, 0.4 * ppm, -0.8 * ppm, 0.8 * ppm]) {
        const u0 = Math.round(c + off);
        if (u0 < 0 || u0 >= lim || !dark[at(u0)] || thick[at(u0)]) continue;
        let l = u0; while (l > 0 && dark[at(l - 1)]) l--;
        let r = u0; while (r < lim - 1 && dark[at(r + 1)]) r++;
        if (r - l >= minLen) { a = l; b = r; break; }
      }
      if (a != null) {
        if (cur && s - cur.end <= 1) { cur.end = s; cur.a = Math.min(cur.a, a); cur.b = Math.max(cur.b, b); }
        else { cur = { start: s, end: s, a, b }; lines.push(cur); }
      }
    }
    const thin = lines.filter(l => l.end - l.start + 1 <= maxThick);
    if (thin.length < 4) continue;
    // keep the longest evenly spaced run of lines
    const mids = thin.map(l => (l.start + l.end) / 2);
    const gaps = mids.slice(1).map((m, i) => m - mids[i]);
    const step = median(gaps);
    let run = [thin[0]], bestRun = [];
    for (let i = 1; i < thin.length; i++) {
      const k = Math.round(gaps[i - 1] / step);   // allow a tread or two hidden behind the label
      if (k >= 1 && k <= 3 && Math.abs(gaps[i - 1] - k * step) < step * 0.35) run.push(thin[i]);
      else { if (run.length > bestRun.length) bestRun = run; run = [thin[i]]; }
    }
    if (run.length > bestRun.length) bestRun = run;
    if (bestRun.length < 4) continue;
    const a = median(bestRun.map(l => l.a)), b = median(bestRun.map(l => l.b));
    const s0 = bestRun[0].start - step / 2, s1 = bestRun[bestRun.length - 1].end + step / 2;
    best.push(axis === 'z'
      ? { axis, n: bestRun.length, x0: a, x1: b, y0: s0, y1: s1 }
      : { axis, n: bestRun.length, x0: s0, x1: s1, y0: a, y1: b });
  }
  best.sort((p, q) => q.n - p.n);
  return best[0] || null;
}
