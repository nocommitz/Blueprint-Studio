// Blueline — floor plan reader.
// Turns a raster image of a floor plan (plus any text found on it) into a grid model
// the 3D viewer can build from. Runs in the browser and in Node (pure JS, no deps).
//
// Grid codes:  W wall · G window · D door gap (gets a lintel) · f floor · w wet floor
//              o outdoor (patio/balcony) · L counter or low wall (stands on its own in a room)
//              . nothing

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
  // opts.paperPpm: pixels per metre from the PDF page size and drawing scale (e.g. 1:100)
  // (plans labelled with room sizes keep the original reading)
  // opts.vector: walls and windows already read from the PDF's own lines (vectorWalls.js)
  const labelled = texts.filter(t => DIMS_RE.test(t.str)).length >= 2;
  const vec = opts.paperPpm && opts.vector ? opts.vector : null;
  const pre = ((!labelled || vec) && opts.paperPpm) || null;
  let thick, ink = null;
  if (pre) {
    const solidInk = open(dark, W, H, Math.max(1, Math.min(3, Math.round(0.03 * pre))));
    // CAD hairlines render faint: any grey ink counts as a line here
    ink = new Uint8Array(N);
    for (let i = 0; i < N; i++) ink[i] = Math.max(d[i * ch], d[i * ch + 1], d[i * ch + 2]) < 238 ? 1 : 0;
    if (vec) {
      thick = new Uint8Array(N);
      for (let i = 0; i < N; i++) { thick[i] = vec.walls[i] | solidInk[i]; if (vec.glass[i] && !thick[i]) blue[i] = 1; }
    } else {
      // CAD plans draw walls as two thin lines: fill the space between them
      const lw = wallsFromLines(ink, W, H, pre);
      // hatched walls (any angle): close the hatching up into solid ink
      const r = Math.max(1, Math.round(0.04 * pre));
      // (closing also turns words into blobs: keep only long blobs joined to a wall found above)
      const hatch = open(close(ink, W, H, r), W, H, r + 1);
      keepJoined(hatch, lw.fill, W, H, 0.8 * pre);
      for (let i = 0; i < N; i++) { if (lw.glaz[i]) blue[i] = 1; lw.fill[i] |= solidInk[i] | hatch[i]; }
      thick = lw.fill;
    }
  } else thick = open(dark, W, H, 3);

  // ---- 2. find the building: largest blob of wall + window ink -------------
  // (a sheet with several drawings: walls broken by doors are joined across gaps of
  // about a metre, and the drawing with the most wall wins)
  const B = pre ? Math.max(4, Math.round(0.2 * pre)) : 4, bw = Math.ceil(W / B), bh = Math.ceil(H / B);
  const blk = new Uint8Array(bw * bh);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (thick[i] || blue[i]) blk[((y / B) | 0) * bw + ((x / B) | 0)] = 1;
  }
  const comp = pre ? mostWall(blk, bw, bh, 10) : largestComponent(blk, bw, bh);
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
  if (!ppm && pre) { ppm = pre; warnings.push(`No room sizes found: scale taken from the drawing (1:${opts.drawingScale || 100}).`); }
  if (opts.widthM) ppm = (bb.x1 - bb.x0) / opts.widthM;
  if (!ppm) throw new Error('Could not work out the scale. Enter the overall building width.');

  // ---- 4. grid ------------------------------------------------------------
  const cp = ppm * CELL;                         // pixels per cell
  const margin = 3 / CELL;                       // 3 m around the building
  const gx0 = bb.x0 - margin * cp, gy0 = bb.y0 - margin * cp;
  const cols = Math.ceil((bb.x1 - bb.x0) / cp + 2 * margin);
  const rows = Math.ceil((bb.y1 - bb.y0) / cp + 2 * margin);
  const g = new Uint8Array(cols * rows);          // char codes
  const C = { '.': 46, W: 87, G: 71, D: 68, f: 102, w: 119, o: 111, L: 76 };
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

  // CAD walls come out a little ragged: close hairline breaks (up to 15 cm) along each wall
  // and shave off one-cell spurs, so walls read as straight runs
  if (ink) {
    const wl = k => g[k] === C.W;
    for (let pass = 0; pass < 2; pass++) for (const horiz of [true, false]) {
      const nLines = horiz ? rows : cols, len = horiz ? cols : rows;
      const at = horiz ? (l, u) => l * cols + u : (l, u) => u * cols + l;
      for (let l = 0; l < nLines; l++) for (let u = 0; u < len; u++) {
        if (!wl(at(l, u))) continue;
        let e = u + 1; while (e < len && g[at(l, e)] !== C.W && g[at(l, e)] !== C.G && e - u <= 4) e++;
        if (e < len && e - u > 1 && e - u <= 4 && wl(at(l, e))) for (let v = u + 1; v < e; v++) g[at(l, v)] = C.W;
      }
    }
    for (let pass = 0; pass < 2; pass++) for (let r = 1; r < rows - 1; r++) for (let c = 1; c < cols - 1; c++) {
      const k = r * cols + c;
      if (g[k] !== C.W) continue;
      const n = [k - 1, k + 1, k - cols, k + cols].filter(j => g[j] === C.W || g[j] === C.G).length;
      if (n <= 1) g[k] = C['.'];
    }
  }

  // Walls read from a PDF's lines: which side of the building each cell is on, roughly, before
  // doors are known. Only the main run of walls counts (a title or a symbol drawn near the
  // building must not close off a pocket of "inside"), and gaps up to 2 m count as closed.
  let preOut = null;
  if (vec) {
    // small loose boxes (stools, bollards, symbols) would pass for the jambs of a door
    filterComponents(g, cols, rows, C.W, cells => cells.length * CELL * CELL >= 0.15 || cells.some(k => touches(g, cols, rows, k, [C.G])));
    // (the building may be in a few big pieces: every piece with a few square metres of wall)
    const main = new Uint8Array(cols * rows), pieces = [];
    filterComponents(g.map(v => (v === C.W || v === C.G ? 1 : 0)), cols, rows, 1, cells => { pieces.push(cells); return true; });
    const big = Math.max(...pieces.map(p => p.length), 0);
    for (const p of pieces) if (p.length >= Math.max(2 / (CELL * CELL), 0.05 * big)) for (const k of p) main[k] = 1;
    preOut = floodOut(main, cols, rows, Math.round(1.0 / CELL));
  }

  // ---- 5. door gaps: short breaks in a straight wall -----------------------
  // On CAD sheets a break can also be a stretch of wall the line finder missed: there
  // the drawing's wall lines carry on across the break, so it becomes wall again.
  // Only breaks with no lines across them are doors.
  // (walls read from the PDF's lines are reliable enough to take double doors, up to 1.9 m)
  // (a door is only as deep as its wall: a longer stretch of gaps is a narrow room or a passage)
  const maxGap = Math.round((vec ? 1.9 : 1.1) / CELL), minArm = Math.round(0.3 / CELL), maxDepth = Math.round(0.5 / CELL);
  const maxFix = ink ? Math.round(4 / CELL) : 0;
  const isWall = k => g[k] === C.W || g[k] === C.G;
  const gaps = [];
  for (const horiz of [true, false]) {        // horiz: gaps in horizontal walls (scan rows)
    const nLines = horiz ? rows : cols, len = horiz ? cols : rows;
    const at = horiz ? (l, u) => l * cols + u : (l, u) => u * cols + l;
    for (let l = 0; l < nLines; l++) {
      let u = 0;
      while (u < len) {
        if (!isWall(at(l, u))) { u++; continue; }
        let e = u; while (e < len && isWall(at(l, e))) e++;      // wall run [u,e)
        let s = e; while (s < len && !isWall(at(l, s))) s++;     // gap [e,s)
        if (s < len && s - e >= 2 && s - e <= Math.max(maxGap, maxFix) && e - u >= minArm) {
          let e2 = s; while (e2 < len && isWall(at(l, e2))) e2++;
          if (e2 - s >= minArm) gaps.push({ horiz, l, e, s, at });
        }
        u = e;
      }
    }
  }
  // does a drawn line run right across this gap (within this row/column of cells)?
  const lined = gp => {
    const a0 = Math.floor((gp.horiz ? gx0 : gy0) + gp.e * cp), a1 = Math.floor((gp.horiz ? gx0 : gy0) + gp.s * cp);
    const b0 = Math.floor((gp.horiz ? gy0 : gx0) + gp.l * cp), b1 = Math.floor((gp.horiz ? gy0 : gx0) + (gp.l + 1) * cp);
    let hit = 0;
    for (let a = a0; a < a1; a++) for (let b = b0; b < b1; b++) {
      const x = gp.horiz ? a : b, y = gp.horiz ? b : a;
      if (x >= 0 && y >= 0 && x < W && y < H && ink[y * W + x]) { hit++; break; }
    }
    return a1 > a0 && hit / (a1 - a0) >= 0.9;
  };
  // a break with the outside on both sides is not a door (it lies between the building and
  // something else drawn beside it)
  const outsideBand = band => {
    const ls = band.map(b => b.l), l0 = Math.min(...ls) - 1, l1 = Math.max(...ls) + 1;
    for (const b of band) for (let u = b.e; u < b.s; u++)
      for (const l of [l0, l1]) {
        if (l < 0 || l >= (b.horiz ? rows : cols)) continue;
        const k = b.at(l, u);
        if (!preOut[k] && g[k] !== C.W && g[k] !== C.G) return false;
      }
    return true;
  };
  // the same break seen on neighbouring rows (across the wall's thickness) is one break
  const byLine = new Map(), keyOf = (h, l) => (h ? 'h' : 'v') + l;
  for (const gp of gaps) { const k = keyOf(gp.horiz, gp.l); if (!byLine.has(k)) byLine.set(k, []); byLine.get(k).push(gp); }
  const done = new Set(), doorCells = [];
  for (const gp of gaps) {
    if (done.has(gp)) continue;
    const band = [gp]; done.add(gp);
    for (let h = 0; h < band.length; h++) for (const dl of [-1, 1])
      for (const o of byLine.get(keyOf(band[h].horiz, band[h].l + dl)) || [])
        if (!done.has(o) && Math.abs(o.e - band[h].e) <= 2 && Math.abs(o.s - band[h].s) <= 2) { done.add(o); band.push(o); }
    const span = Math.max(...band.map(b => b.s - b.e));
    // (walls read from the PDF's lines miss nothing that long: there a lined break is a door
    // drawn shut, unless it's just the width of a wall joining side-on)
    if (ink && (!vec || span <= maxDepth) && band.filter(lined).length >= 2) {
      for (const b of band) for (let u = b.e; u < b.s; u++) g[b.at(b.l, u)] = C.W;
    } else if (span <= maxGap && (!vec || (band.length >= 2 && band.length <= maxDepth && !outsideBand(band)))) {
      for (const b of band) for (let u = b.e; u < b.s; u++) doorCells.push(b.at(b.l, u));
    }
  }
  // a real door gap is only as thick as the wall: drop fills that are part of wide areas
  for (const k of doorCells) if (g[k] !== C.o && g[k] !== C.W) g[k] = C.D;

  // ---- 6. inside vs outside (flood from the edge, walls + doors block) -----
  const outside = new Uint8Array(cols * rows);
  // CAD sheets often leave the outline open (wide openings, walls drawn faintly):
  // keep the outside flood about a metre away from walls, so gaps up to ~2 m count as closed
  const sealR = pre ? Math.round(1.0 / CELL) : 0;
  let seal = null;
  if (sealR) {
    const wl = new Uint8Array(cols * rows);
    for (let k = 0; k < g.length; k++) wl[k] = g[k] === C.W || g[k] === C.G || g[k] === C.D ? 1 : 0;
    seal = dilate(wl, cols, rows, sealR);
  }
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
      if (outside[n] || g[n] === C.W || g[n] === C.G || g[n] === C.D || (seal && seal[n])) continue;
      outside[n] = 1; q.push(n);
    }
  }
  if (seal) {
    // grow the outside back up to the walls it was kept away from
    const grown = dilate(outside, cols, rows, sealR);
    for (let k = 0; k < g.length; k++) outside[k] = grown[k] && !(g[k] === C.W || g[k] === C.G || g[k] === C.D) ? 1 : 0;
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
  // the seal can also close off a pocket outside the walls (in the corner where a bay meets
  // a wall): "floor" that faces the open air along much of its edge, with no wall between, is outside
  if (seal) {
    const seen = new Uint8Array(cols * rows);
    for (let s0 = 0; s0 < g.length; s0++) {
      if (seen[s0] || (g[s0] !== C.f && g[s0] !== C.w)) continue;
      const q = [s0];
      let open = 0, closed = 0;
      seen[s0] = 1;
      for (let h = 0; h < q.length; h++) {
        const k = q[h], c = k % cols;
        for (const n of [c > 0 ? k - 1 : -1, c < cols - 1 ? k + 1 : -1, k - cols, k + cols]) {
          if (n < 0 || n >= g.length) { open++; continue; }
          if (g[n] === C.f || g[n] === C.w) { if (!seen[n]) { seen[n] = 1; q.push(n); } }
          else if (outside[n]) open++;
          else closed++;
        }
      }
      if (open > 0.3 * (open + closed)) for (const k of q) { g[k] = C['.']; outside[k] = 1; }
    }
  }
  // walls and windows with no floor beside them are bits of other drawings or loose marks (CAD path)
  if (ink) for (const code of [C.W, C.G])
    filterComponents(g, cols, rows, code, cells => cells.some(k => near(g, cols, rows, k, [C.f, C.w, C.D], 2)));
  // windows that face no outside air: glazed screens become wall, bits of furniture floor
  // (CAD picture path; windows read from the PDF's lines are trusted: glass partitions are real)
  if (ink && !vec) filterComponents(g, cols, rows, C.G, cells => {
    if (cells.some(k => near(outside, cols, rows, k, [1], 3))) return true;
    const toWall = cells.some(k => touches(g, cols, rows, k, [C.W]));
    for (const k of cells) g[k] = toWall ? C.W : C.f;
    return true;
  });
  // Symbols and lettering drawn beside the building (a north arrow, a title) can close up into
  // little "buildings" of their own: keep only pieces of wall near the building's main walls,
  // and only floor that some wall still encloses (walls read from a PDF's lines)
  if (vec) {
    const isS = v => v === C.W || v === C.G || v === C.D;
    const pieces = [];
    filterComponents(g.map(v => (isS(v) ? 1 : 0)), cols, rows, 1, cells => { pieces.push(cells); return true; });
    const big = Math.max(0, ...pieces.map(p => p.length));
    const main = new Uint8Array(cols * rows);
    for (const p of pieces) if (p.length >= Math.max(2 / (CELL * CELL), 0.05 * big)) for (const k of p) main[k] = 1;
    const nearMain = dilate(main, cols, rows, Math.round(0.6 / CELL));
    for (const p of pieces) if (!p.some(k => nearMain[k])) for (const k of p) g[k] = C['.'];
    for (const code of [C.f, C.w])
      filterComponents(g, cols, rows, code, cells => cells.some(k => near(g, cols, rows, k, [C.W, C.G, C.D], 2)));
  }
  // lone specks of "wall" (bold label text, symbols) that touch no other wall
  // (inside the house they become floor again)
  const specks = [];
  filterComponents(g, cols, rows, C.W, cells => {
    const keep = cells.length >= (ink ? 80 : 40) || cells.some(k => touches(g, cols, rows, k, [C.G, C.D]));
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

  // The walls of a building join up into one network. A piece standing on its own inside a
  // room (a bar counter, a kitchen island, a half-height wall) is drawn like a wall but isn't
  // one: it is built to counter height instead (CAD path).
  if (ink) {
    const isS = k => g[k] === C.W || g[k] === C.G || g[k] === C.D;
    const lab = new Int32Array(cols * rows).fill(-1), comps = [];
    for (let s0 = 0; s0 < g.length; s0++) {
      if (!isS(s0) || lab[s0] >= 0) continue;
      const id = comps.length, q = [s0];
      let open = false;
      lab[s0] = id;
      for (let h = 0; h < q.length; h++) {
        const k = q[h], c = k % cols, r = (k / cols) | 0;
        for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {   // joined across hairline breaks
          const nc = c + dc, nr = r + dr;
          if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
          const n = nr * cols + nc;
          if (outside[n] && dr * dr + dc * dc <= 2) open = true;
          if (isS(n) && lab[n] < 0) { lab[n] = id; q.push(n); }
        }
      }
      comps.push({ cells: q, open });
    }
    const main = comps.reduce((m, c) => (!m || c.cells.length > m.cells.length ? c : m), null);
    for (const c of comps) {
      if (c === main || c.open || c.cells.length > main.cells.length * 0.2) continue;
      // counters are deep (60 cm or so); a wall or glass screen that only lost its ends is thin
      const mine = new Set(c.cells);
      let edge = 0;
      for (const k of c.cells) for (const n of [k - 1, k + 1, k - cols, k + cols]) if (!mine.has(n)) edge++;
      if (2 * c.cells.length / edge * CELL < 0.28) continue;
      for (const k of c.cells) g[k] = C.L;
    }
  }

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
    // where the grid sits on the input image (pixels): lets the caller keep a copy of the drawing
    crop: { x: gx0, y: gy0, w: cols * cp, h: rows * cp },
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
// Walls drawn as two parallel thin lines (CAD style). Scans across the image (rows,
// columns and both 45° diagonals) for a pair of thin lines one wall-thickness apart and
// fills between them; a fill only counts if it runs on along the wall for at least
// minLen (text and symbols are shorter). Lines between the two faces mean a window.
function wallsFromLines(ink, W, H, ppm) {
  const fill = new Uint8Array(W * H), glaz = new Uint8Array(W * H);
  // a 1px diagonal line can slip between the pixels of a diagonal scan: thicken ink by one
  const ink2 = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) ink2[i] = ink[i] | (i % W ? ink[i - 1] : 0) | (i >= W ? ink[i - W] : 0);
  const buf = new Int32Array(W + H);
  const DIRS = [[[1, 0], [0, 1]], [[0, 1], [1, 0]], [[1, 1], [1, -1]], [[1, -1], [1, 1]]];
  for (const [[dx, dy], [px, py]] of DIRS) {
    const f = dx && dy ? Math.SQRT2 : 1;                       // pixel step length
    const m = f > 1 ? ink2 : ink;
    const t0 = Math.max(3, Math.round(0.08 * ppm / f)), t1 = Math.round(0.36 * ppm / f);
    const lt = Math.max(2, Math.round(0.12 * ppm / f));      // thickest "thin" line (bold pens too)
    const minLen = Math.round(0.35 * ppm / f);
    const fA = new Uint8Array(W * H), gA = new Uint8Array(W * H);
    // ink that is part of a long line running along the wall (glass, not hatching)
    const along = new Uint8Array(W * H), alongMin = Math.round(0.3 * ppm / f);
    forEachLine(W, H, px, py, buf, len => {
      for (let u = 0; u < len; u++) {
        if (!m[buf[u]]) continue;
        let e = u; while (e < len && m[buf[e]]) e++;
        if (e - u >= alongMin) for (let q = u; q < e; q++) along[buf[q]] = 1;
        u = e;
      }
    });
    const isLong = k => { for (let u = runs[2 * k]; u < runs[2 * k + 1]; u++) if (along[buf[u]]) return true; return false; };
    const runs = [];
    forEachLine(W, H, dx, dy, buf, len => {
      runs.length = 0;
      for (let u = 0; u < len; u++) {
        if (!m[buf[u]]) continue;
        let e = u; while (e < len && m[buf[e]]) e++;
        runs.push(u, e); u = e;
      }
      const R = runs.length / 2;
      const thin = k => runs[2 * k + 1] - runs[2 * k] <= lt;
      const gap = k => runs[2 * k + 2] - runs[2 * k + 1];          // gap after run k
      const ok = k => k >= 0 && k < R - 1 && gap(k) >= t0 && gap(k) <= t1;
      for (let k = 0; k < R - 1; k++) {
        if (!thin(k)) continue;
        // the farthest thin line still one wall-thickness away = the other face
        let best = -1;
        for (let j = k + 1; j < R; j++) {
          const inner = runs[2 * j] - runs[2 * k + 1];
          if (inner > t1 || !thin(j)) break;
          if (inner >= t0) best = j;
        }
        if (best < 0) continue;
        let j = best;
        // both faces of a wall are long lines running along it (text strokes are short)
        if (!isLong(k) || !isLong(j)) continue;
        if (j === k + 1) {
          // evenly repeating gaps are stairs, hatching or tables, not a wall
          const g = gap(k), same = q => ok(q) && Math.abs(gap(q) - g) <= g * 0.3;
          if (same(k - 1) || same(k + 1)) continue;
        }
        // lines between the faces: a window (frame + glass), else just a wall
        const a = runs[2 * k], b = runs[2 * j + 1];
        // (glass lines run along the wall; hatching lines cross it)
        let nLong = 0, nShort = 0;
        for (let q = k + 1; q < j; q++) isLong(q) ? nLong++ : nShort++;
        let win = nLong >= 1 && nShort <= 1 && (j - k >= 3 ||
          Math.abs(((runs[2 * k + 2] + runs[2 * k + 3]) / 2 - a) / (b - a) - 0.5) < 0.18);
        if (nShort >= 2) j = best;   // hatched wall: fill face to face
        // an extra line near one face (skirting, dimension): use the inner pair
        if (!win && nShort < 2 && j - k >= 2 && runs[2 * (k + 1)] - runs[2 * k + 1] >= t0) j = k + 1;
        const dst = win ? gA : fA, end = win ? b : runs[2 * j + 1];
        for (let u = a; u < end; u++) dst[buf[u]] = 1;
        k = j - 1;
      }
    });
    // keep only fills that run on along the wall
    for (const [src, dst] of [[fA, fill], [gA, glaz]])
      forEachLine(W, H, px, py, buf, len => {
        for (let u = 0; u < len; u++) {
          if (!src[buf[u]]) continue;
          let e = u; while (e < len && src[buf[e]]) e++;
          if (e - u >= minLen) for (let q = u; q < e; q++) dst[buf[q]] = 1;
          u = e;
        }
      });
  }
  for (let i = 0; i < W * H; i++) if (glaz[i] && fill[i]) glaz[i] = 0;
  return { fill, glaz };
}
// every straight line of pixels across the image in direction (dx, dy) with dx >= 0:
// writes the pixel indices into buf and calls cb(length)
function forEachLine(W, H, dx, dy, buf, cb) {
  const starts = [];
  if (dx === 0) for (let x = 0; x < W; x++) starts.push(x, 0);
  else {
    for (let y = 0; y < H; y++) starts.push(0, y);
    if (dy > 0) for (let x = 1; x < W; x++) starts.push(x, 0);
    if (dy < 0) for (let x = 1; x < W; x++) starts.push(x, H - 1);
  }
  for (let s = 0; s < starts.length; s += 2) {
    let x = starts[s], y = starts[s + 1], n = 0;
    while (x < W && y >= 0 && y < H) { buf[n++] = y * W + x; x += dx; y += dy; }
    cb(n);
  }
}
// clears blobs of m that don't touch `base` or are shorter than minSpan px (bounding-box diagonal)
function keepJoined(m, base, W, H, minSpan) {
  const seen = new Uint8Array(W * H);
  for (let s0 = 0; s0 < W * H; s0++) {
    if (!m[s0] || seen[s0]) continue;
    const q = [s0]; seen[s0] = 1;
    let x0 = W, y0 = H, x1 = 0, y1 = 0, joined = false;
    for (let h = 0; h < q.length; h++) {
      const k = q[h], x = k % W, y = (k / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const n = ny * W + nx;
        if (base[n]) joined = true;
        if (m[n] && !seen[n]) { seen[n] = 1; q.push(n); }
      }
    }
    if (!joined || Math.hypot(x1 - x0, y1 - y0) < minSpan) for (const k of q) m[k] = 0;
  }
}
// Cells outside a building: flood in from the edge, kept `seal` cells away from the walls
// (so gaps up to 2·seal count as closed), then grown back up to the walls.
function floodOut(walls, cols, rows, seal) {
  const block = dilate(walls, cols, rows, seal), out = new Uint8Array(cols * rows), q = [];
  for (let c = 0; c < cols; c++) q.push(c, (rows - 1) * cols + c);
  for (let r = 0; r < rows; r++) q.push(r * cols, r * cols + cols - 1);
  for (const k of q) out[k] = block[k] ? 0 : 1;
  for (let h = 0; h < q.length; h++) {
    const k = q[h];
    if (!out[k]) continue;
    const c = k % cols;
    for (const n of [c > 0 ? k - 1 : -1, c < cols - 1 ? k + 1 : -1, k - cols, k + cols]) {
      if (n < 0 || n >= out.length || out[n] || block[n]) continue;
      out[n] = 1; q.push(n);
    }
  }
  const grown = dilate(out, cols, rows, seal);
  for (let k = 0; k < out.length; k++) out[k] = grown[k] && !walls[k] ? 1 : 0;
  return out;
}
// square dilation by r cells
function dilate(m, W, H, r) {
  const I = integral(m, W, H), out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const x0 = Math.max(0, x - r), y0 = Math.max(0, y - r), x1 = Math.min(W, x + r + 1), y1 = Math.min(H, y + r + 1);
    if (boxSum(I, W, x0, y0, x1, y1) > 0) out[y * W + x] = 1;
  }
  return out;
}
// morphological closing: fills gaps narrower than 2r+1 px
function close(m, W, H, r) {
  const inv = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) inv[i] = m[i] ? 0 : 1;
  const o = open(inv, W, H, r);
  for (let i = 0; i < W * H; i++) o[i] = o[i] ? 0 : 1;
  return o;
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
// the group of wall blocks with the most wall, joining blocks up to `gap` blocks apart
function mostWall(blk, W, H, gap) {
  const lab = new Int32Array(W * H).fill(-1);
  let best = null;
  for (let s = 0; s < W * H; s++) {
    if (!blk[s] || lab[s] >= 0) continue;
    const q = [s]; lab[s] = s;
    let x0 = W, y0 = H, x1 = 0, y1 = 0;
    for (let h = 0; h < q.length; h++) {
      const k = q[h], x = k % W, y = (k / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -gap; dy <= gap; dy++) for (let dx = -gap; dx <= gap; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const n = ny * W + nx;
        if (blk[n] && lab[n] < 0) { lab[n] = s; q.push(n); }
      }
    }
    if (!best || q.length > best.size) best = { size: q.length, x0, y0, x1, y1 };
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
