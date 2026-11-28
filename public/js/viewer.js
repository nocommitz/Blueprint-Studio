// Blueline — 3D viewer. Builds a house from parsed floor models (see planParser.js).
//
// Two kinds of view:
//   'outside'      the whole house with roof
//   floor index    one floor on its own, walls cut at waist height so the layout reads like the plan
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

const CEILING = 2.7, SLAB = 0.2, LEVEL = CEILING + SLAB;
const SILL = 0.9, HEAD = 2.1, RAIL = 1.0, CUT = 1.2;

export function createViewer(container) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf3f5f8);

  const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 500);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(devicePixelRatio);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  container.appendChild(renderer.domElement);

  const labelRenderer = new CSS2DRenderer();
  Object.assign(labelRenderer.domElement.style, { position: 'absolute', top: '0', left: '0', pointerEvents: 'none' });
  container.appendChild(labelRenderer.domElement);
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.48;
  controls.minDistance = 4;
  controls.maxDistance = 80;

  // soft, even light so interiors are not lost in shadow
  scene.add(new THREE.HemisphereLight(0xffffff, 0xb8c2b0, 2.2));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(-8, 30, 14);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.radius = 4;
  sun.shadow.bias = -0.0005;
  Object.assign(sun.shadow.camera, { left: -18, right: 18, top: 18, bottom: -18, near: 1, far: 80 });
  scene.add(sun);

  const ground = new THREE.Mesh(new THREE.CircleGeometry(30, 64), new THREE.MeshStandardMaterial({ color: 0xdfe6d8 }));
  ground.rotation.x = -Math.PI / 2; ground.position.y = -SLAB - 0.01; ground.receiveShadow = true;
  scene.add(ground);
  const grid = new THREE.GridHelper(60, 60, 0xcfd6c8, 0xd6ddd0);
  grid.position.y = -SLAB;
  scene.add(grid);

  const std = (color, extra = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.9, ...extra });
  const M = {
    wall: std(0xf7f5f1),
    cap: std(0x2b2f36),               // wall tops, dark like the lines on a plan
    slab: std(0xe2ded6),
    wood: std(0xd9b98c),
    tile: std(0xbfd6ea),
    pave: std(0xcfc6b8),
    stair: std(0xa07d55),
    roof: std(0x5b6169),
    glass: new THREE.MeshStandardMaterial({ color: 0x5fa8ff, transparent: true, opacity: 0.4, roughness: 0.05, depthWrite: false }),
    glassCap: std(0x3d8bfd),          // window tops in cut view, blue like the plan
  };
  const wallMats = [M.wall, M.wall, M.cap, M.wall, M.wall, M.wall];     // BoxGeometry face order: +x −x +y −y +z −z
  const windowMats = [M.glass, M.glass, M.glassCap, M.glass, M.glass, M.glass];

  const house = new THREE.Group();
  scene.add(house);
  let floors = [], labels = [];
  const state = { view: 'outside', fullWalls: false, labels: true };

  // The canvas is sized by CSS (100% of the container) and never pushes the layout,
  // so resizing can't feed back into itself.
  Object.assign(renderer.domElement.style, { display: 'block', position: 'absolute', inset: '0', width: '100%', height: '100%' });
  let lastW = 0, lastH = 0;
  function resize() {
    const w = Math.floor(container.clientWidth), h = Math.floor(container.clientHeight) || 400;
    if (w === lastW && h === lastH) return;
    lastW = w; lastH = h;
    camera.aspect = w / h; camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    labelRenderer.setSize(w, h);
  }
  new ResizeObserver(() => requestAnimationFrame(resize)).observe(container);
  resize();

  renderer.setAnimationLoop(() => {
    controls.update();
    renderer.render(scene, camera);
    labelRenderer.render(scene, camera);
  });

  function clear() {
    house.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.element) o.element.remove(); });
    house.clear();
    labels = [];
  }

  /** list: [{ name, model }] ordered bottom → top */
  function load(list) {
    floors = list.filter(f => f.model);
    state.view = 'outside';
    build();
    frame();
  }

  function build() {
    clear();
    if (!floors.length) return;
    const single = state.view !== 'outside';
    const wallTop = single && !state.fullWalls ? CUT : CEILING;
    const show = single ? [state.view] : floors.map((_, i) => i);

    for (const i of show) {
      const g = new THREE.Group();
      const m = floors[i].model;
      const baseY = single ? 0 : i * LEVEL;
      const below = floors[i - 1]?.model, above = floors[i + 1]?.model;

      const hole = i > 0 ? (m.stairs.find(s => s.dir !== 'up') || below?.stairs.find(s => s.dir !== 'down')) : null;
      const cell = m.cell;
      const at = (c, r) => m.grid[r]?.[c] ?? '.';
      const cx = c => m.origin.x + c * cell, cz = r => m.origin.z + r * cell;
      const inHole = (c, r) => {
        if (!hole) return false;
        const x = cx(c) + cell / 2, z = cz(r) + cell / 2;
        return x > hole.x0 && x < hole.x1 && z > hole.z0 && z < hole.z1;
      };
      const rects = test => mergeRects(m.cols, m.rows, (c, r) => test(at(c, r), c, r));
      const boxR = (R, y0, y1, mat) => box(
        (R.c1 - R.c0) * cell, y1 - y0, (R.r1 - R.r0) * cell, mat,
        (cx(R.c0) + cx(R.c1)) / 2, baseY + (y0 + y1) / 2, (cz(R.r0) + cz(R.r1)) / 2, g);

      for (const R of rects((t, c, r) => 'WGDfw'.includes(t) && !inHole(c, r))) boxR(R, -SLAB, 0, M.slab);
      for (const R of rects((t, c, r) => t === 'f' && !inHole(c, r))) boxR(R, 0, 0.02, M.wood);
      for (const R of rects((t, c, r) => t === 'w' && !inHole(c, r))) boxR(R, 0, 0.02, M.tile);
      for (const R of rects((t, c, r) => t === 'D' && !inHole(c, r))) boxR(R, 0, 0.02, M.wood);

      for (const R of rects(t => t === 'W')) boxR(R, 0, wallTop, wallMats);
      for (const R of rects(t => t === 'G')) {
        boxR(R, 0, SILL, M.wall);
        boxR(R, SILL, Math.min(HEAD, wallTop), wallTop <= HEAD ? windowMats : M.glass);
        if (wallTop > HEAD) boxR(R, HEAD, wallTop, wallMats);
      }
      if (wallTop > HEAD) for (const R of rects(t => t === 'D')) boxR(R, HEAD, wallTop, wallMats);

      if (i === 0) for (const R of rects(t => t === 'o')) boxR(R, -SLAB, -0.06, M.pave);
      else {
        for (const R of rects(t => t === 'o')) boxR(R, -SLAB, 0, M.slab);
        const edge = (c, r) => [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dc, dr]) => at(c + dc, r + dr) === '.');
        for (const R of rects((t, c, r) => t === 'o' && edge(c, r))) boxR(R, 0, RAIL, M.glass);
      }

      const up = above ? (m.stairs.find(s => s.dir !== 'down') || above.stairs.find(s => s.dir !== 'up')) : null;
      if (up) buildStairs(up, above, baseY, single ? wallTop : LEVEL, g);

      if (single) for (const room of m.rooms) {
        const div = document.createElement('div');
        div.className = 'bp-label';
        div.append(Object.assign(document.createElement('b'), { textContent: room.name }));
        if (room.dims) div.append(Object.assign(document.createElement('span'), { textContent: room.dims }));
        const o = new CSS2DObject(div);
        o.position.set(room.x, baseY + 0.1, room.z);
        g.add(o); labels.push(o);
      }
      house.add(g);
    }

    if (!single) {
      const top = floors[floors.length - 1].model, ry = floors.length * LEVEL;
      for (const R of mergeRects(top.cols, top.rows, (c, r) => 'WGDfw'.includes(top.grid[r][c])))
        box((R.c1 - R.c0) * top.cell, SLAB, (R.r1 - R.r0) * top.cell, M.roof,
          top.origin.x + (R.c0 + R.c1) / 2 * top.cell, ry - SLAB / 2, top.origin.z + (R.r0 + R.r1) / 2 * top.cell, house);
    }

    const base = floors[0].model;
    house.position.set(-base.widthM / 2, 0, -base.depthM / 2);
    applyLabels();
  }

  // stairs rise toward the end that opens onto the floor above; cut at `maxH` in floor view
  function buildStairs(s, above, baseY, maxH, parent) {
    const along = s.axis === 'z';
    const lo = along ? s.z0 : s.x0, hi = along ? s.z1 : s.x1;
    const score = p => sampleFloor(above, along ? (s.x0 + s.x1) / 2 : p, along ? p : (s.z0 + s.z1) / 2);
    const topAtLo = score(lo - 0.25) >= score(hi + 0.25);
    const n = Math.max(8, Math.round(LEVEL / 0.18));
    const rise = LEVEL / n, run = (hi - lo) / n;
    const width = (along ? s.x1 - s.x0 : s.z1 - s.z0) - 0.1;
    const mid = along ? (s.x0 + s.x1) / 2 : (s.z0 + s.z1) / 2;
    for (let k = 0; k < n; k++) {
      const h = Math.min(rise * (k + 1), maxH);
      const p = topAtLo ? hi - run * (k + 0.5) : lo + run * (k + 0.5);
      if (along) box(width, h, run, M.stair, mid, baseY + h / 2, p, parent);
      else box(run, h, width, M.stair, p, baseY + h / 2, mid, parent);
    }
  }

  function sampleFloor(m, x, z) {
    const c = Math.floor((x - m.origin.x) / m.cell), r = Math.floor((z - m.origin.z) / m.cell);
    let n = 0;
    for (let dr = -3; dr <= 3; dr++) for (let dc = -3; dc <= 3; dc++) if ('fw'.includes(m.grid[r + dr]?.[c + dc] ?? '.')) n++;
    return n;
  }

  function box(w, h, d, mat, x, y, z, parent) {
    if (w <= 0 || h <= 0 || d <= 0) return;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.position.set(x, y, z);
    const glass = mat === M.glass;
    mesh.castShadow = !glass;
    mesh.receiveShadow = !glass;
    parent.add(mesh);
  }

  function applyLabels() {
    for (const l of labels) { l.visible = state.labels; l.element.style.display = state.labels ? '' : 'none'; }
  }

  function frame() {
    const base = floors[0]?.model;
    const size = base ? Math.max(base.widthM, base.depthM) : 12;
    if (state.view === 'outside') {
      const h = floors.length * LEVEL;
      camera.position.set(-size * 1.1, h + size * 0.6, size * 1.3);
      controls.target.set(0, h / 2.5, 0);
    } else {
      camera.position.set(-size * 0.25, size * 1.25, size * 0.95);   // high, angled look-down
      controls.target.set(0, 0, 0.3);
    }
    controls.update();
  }

  return {
    load,
    floorNames: () => floors.map(f => f.name),
    /** 'outside' or a floor index */
    setView(v) { state.view = v; build(); frame(); },
    setFullWalls(v) { state.fullWalls = v; if (state.view !== 'outside') build(); },
    setLabels(v) { state.labels = v; applyLabels(); },
    resetCamera: frame,
  };
}

// Greedy merge of grid cells into rectangles: [{c0, r0, c1, r1}] (c1/r1 exclusive)
function mergeRects(cols, rows, test) {
  const used = new Uint8Array(cols * rows), out = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    if (used[r * cols + c] || !test(c, r)) continue;
    let c1 = c; while (c1 < cols && !used[r * cols + c1] && test(c1, r)) c1++;
    let r1 = r + 1;
    outer: while (r1 < rows) {
      for (let x = c; x < c1; x++) if (used[r1 * cols + x] || !test(x, r1)) break outer;
      r1++;
    }
    for (let y = r; y < r1; y++) for (let x = c; x < c1; x++) used[y * cols + x] = 1;
    out.push({ c0: c, r0: r, c1, r1 });
  }
  return out;
}
