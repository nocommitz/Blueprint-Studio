// Blueline — 3D viewer. Builds a house from parsed floor models (see planParser.js).
//
// Two kinds of view:
//   'outside'      the whole house with roof
//   floor index    one floor on its own, walls cut at waist height so the layout reads like the plan
//
// Floors show the architect's own drawing (when the upload kept a copy), with each room
// tinted its own soft colour, so a floor reads like a coloured plan. Walls, windows and slabs
// follow straightened outlines of the plan (outline.js), so angled walls come out straight.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { outlines, axisOf } from './outline.js';

const CEILING = 2.7, SLAB = 0.2, LEVEL = CEILING + SLAB;
const SILL = 0.9, HEAD = 2.1, RAIL = 1.0, CUT = 1.2, COUNTER = 0.9, PARAPET = 0.35;

const BG = '#eef1f5', GROUND = '#e3e8df';
const COLOR = {
  wall: 0xf2eee8, cap: 0x2d323a, slab: 0xcfc9bf, roof: 0x858d97, coping: 0xd9d3ca,
  pave: 0xd9d0c2, stair: 0xb38b5d, glassCap: 0x3d8bfd, frame: 0x3a3f46,
  door: 0x8a6446, worktop: 0x8d8780, counter: 0xe6e0d6,
};
// soft room colours: neighbouring rooms get different ones
const TINTS = ['#f5e4c3', '#d9ead2', '#d6e5f3', '#f3dbdb', '#e4ddf0', '#f6edd2', '#d2ebe6', '#eedfcf'];
const WET = '#cfe4f2', DOOR = '#e6d9c3', SMALL = '#ebe6dd';

export function createViewer(container) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(BG);

  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 3000);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.NeutralToneMapping;
  container.appendChild(renderer.domElement);
  const maxTex = Math.min(4096, renderer.capabilities.maxTextureSize);
  const aniso = renderer.capabilities.getMaxAnisotropy();

  const labelRenderer = new CSS2DRenderer();
  Object.assign(labelRenderer.domElement.style, { position: 'absolute', top: '0', left: '0', pointerEvents: 'none' });
  container.appendChild(labelRenderer.domElement);
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.47;

  // soft light from all round (a neutral studio), a sun for depth and shadow
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.3;
  scene.add(new THREE.HemisphereLight(0xffffff, 0xcfd4c8, 0.95));
  const fill = new THREE.DirectionalLight(0xe6eef9, 0.35);
  fill.position.set(1, 0.8, -1);
  scene.add(fill);
  const sun = new THREE.DirectionalLight(0xfff2e0, 2.9);
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  sun.shadow.bias = -0.0003;
  sun.shadow.normalBias = 0.02;
  sun.shadow.radius = 3;
  scene.add(sun, sun.target);

  // ground: fades into the background; a shadow catcher on top takes the house's shadow
  const groundMat = new THREE.MeshBasicMaterial({ toneMapped: false });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), groundMat);
  ground.rotation.x = -Math.PI / 2; ground.position.y = -SLAB - 0.02;
  const shadowCatcher = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.22 }));
  shadowCatcher.rotation.x = -Math.PI / 2; shadowCatcher.position.y = -SLAB - 0.01; shadowCatcher.receiveShadow = true;
  scene.add(ground, shadowCatcher);

  const std = (opts = {}) => new THREE.MeshStandardMaterial({ roughness: 0.88, ...opts });
  const M = {
    solid: std({ vertexColors: true }),       // walls, roof, frames, stairs: colour per face
    // slabs sit a hair behind walls where they overlap, so wall/slab joins show no cracks
    slab: std({ vertexColors: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 2 }),
    glass: new THREE.MeshStandardMaterial({ color: 0x9cc8e0, transparent: true, opacity: 0.32, roughness: 0.04, metalness: 0.2, depthWrite: false, envMapIntensity: 1.4 }),
  };

  const house = new THREE.Group();
  scene.add(house);
  let floors = [], labels = [], plans = [], span = 12, loadId = 0;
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

  // camera moves between views glide instead of jumping
  let glide = null;
  renderer.setAnimationLoop(now => {
    if (glide) {
      const t = Math.min(1, (now - glide.t0) / 650), k = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      camera.position.lerpVectors(glide.p0, glide.p1, k);
      controls.target.lerpVectors(glide.q0, glide.q1, k);
      if (t === 1) glide = null;
    }
    controls.update();
    renderer.render(scene, camera);
    labelRenderer.render(scene, camera);
  });

  function clear() {
    house.traverse(o => {
      if (o.geometry) o.geometry.dispose();
      if (o.material?.map) { o.material.map.dispose(); o.material.dispose(); }
      if (o.element) o.element.remove();
    });
    house.clear();
    labels = [];
  }

  /** list: [{ name, model, planUrl? }] ordered bottom → top */
  function load(list) {
    floors = list.filter(f => f.model);
    plans = floors.map(() => null);
    state.view = 'outside';
    build();
    frame(false);
    // the drawings arrive after the model: add them to the floors when they load
    const id = ++loadId;
    floors.forEach((f, i) => {
      if (!f.planUrl) return;
      const img = new Image();
      img.src = f.planUrl;
      img.decode().then(() => { if (id === loadId) { plans[i] = img; build(); } }, () => {});
    });
  }

  function build() {
    clear();
    if (!floors.length) return;
    const single = state.view !== 'outside';
    const wallTop = single && !state.fullWalls ? CUT : CEILING;
    const show = single ? [state.view] : floors.map((_, i) => i);
    const solid = new Batch(), slabs = new Batch(), glass = new Batch();
    const J = 0.012;   // walls reach this far into the slabs above and below: no hairline gaps

    for (const i of show) {
      const m = floors[i].model, G = shapesOf(m);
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
      const wTop = single ? wallTop : wallTop + J;
      const Y = y => baseY + y;

      // the slab under the whole building, then the floor itself: one sheet with the drawing on it
      slabs.prism(hole ? withHole(G.foot, hole) : G.foot, Y(-SLAB), Y(0), COLOR.slab);
      house.add(floorSheet(m, plans[i], baseY, inHole));

      // walls in three bands: up to the sills (walls and the wall under each window), up to
      // the window heads (walls alone), and above (walls, and lintels over windows and doors).
      // Only faces that can be seen are made: none hide inside a wall to show through its edges.
      const top = single ? COLOR.cap : COLOR.wall;
      solid.prism(G.sill, Y(-J), Y(Math.min(SILL, wTop)), COLOR.wall, COLOR.wall, { top: false, bottom: false });
      solid.prism(G.win, Y(SILL), Y(SILL), COLOR.wall, COLOR.wall, { sides: false, bottom: false });     // window sills
      if (wTop > HEAD) {
        solid.prism(G.wall, Y(SILL), Y(HEAD), COLOR.wall, COLOR.wall, { top: false, bottom: false });
        solid.prism(G.openings, Y(HEAD), Y(HEAD), COLOR.wall, COLOR.wall, { sides: false, top: false });  // lintel soffits
        solid.prism(G.head, Y(HEAD), Y(wTop), top, COLOR.wall, { bottom: false });
      } else {
        solid.prism(G.wall, Y(SILL), Y(wTop), top, COLOR.wall, { bottom: false });
        solid.prism(G.win, Y(wTop - 0.01), Y(wTop), COLOR.glassCap);   // windows blue, like the plan
      }
      // windows get a framed pane; outside doors a door
      for (const w of G.windows) windowUnit(w, Y(SILL), Y(Math.min(HEAD, wallTop)), solid, glass);
      if (!single) for (const d of G.doors) if (d.outside) doorLeaves(d, Y(0), Y(HEAD - 0.01), solid);
      // counters and low walls standing in a room
      solid.prism(G.counter, Y(0), Y(COUNTER), COLOR.worktop, COLOR.counter, { bottom: false });

      // terraces: paving at ground level, a slab with a glass rail upstairs
      if (i === 0) slabs.prism(G.out, Y(-SLAB), Y(-0.06), COLOR.pave);
      else {
        slabs.prism(G.out, Y(-SLAB), Y(0), COLOR.slab);
        const edge = (c, r) => [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dc, dr]) => at(c + dc, r + dr) === '.');
        for (const R of mergeRects(m.cols, m.rows, (c, r) => at(c, r) === 'o' && edge(c, r)))
          glass.box((R.c1 - R.c0) * cell, RAIL, (R.r1 - R.r0) * cell, (cx(R.c0) + cx(R.c1)) / 2, Y(RAIL / 2), (cz(R.r0) + cz(R.r1)) / 2);
      }

      const up = above ? (m.stairs.find(s => s.dir !== 'down') || above.stairs.find(s => s.dir !== 'up')) : null;
      if (up) buildStairs(up, above, baseY, single ? wallTop : LEVEL, solid);

      if (single) for (const room of m.rooms) {
        const div = document.createElement('div');
        div.className = 'bp-label';
        div.append(Object.assign(document.createElement('b'), { textContent: room.name }));
        if (room.dims) div.append(Object.assign(document.createElement('span'), { textContent: room.dims }));
        const o = new CSS2DObject(div);
        o.position.set(room.x, baseY + 0.1, room.z);
        house.add(o); labels.push(o);
      }
    }

    if (!single) {
      // flat roof over the top floor, edged with a parapet
      const top = floors[floors.length - 1].model, ry = floors.length * LEVEL;
      const R = roofShapes(top);
      // (one face from the ceiling to the top of the parapet all round; the roof inside it)
      solid.prism(R.foot, ry - SLAB, ry, COLOR.wall, COLOR.wall, { top: false });
      solid.prism(R.rim, ry, ry + PARAPET, COLOR.coping, COLOR.wall, { bottom: false });
      solid.prism(R.inner, ry, ry, COLOR.roof, COLOR.roof, { sides: false, bottom: false });
    }

    for (const [batch, mat] of [[solid, M.solid], [slabs, M.slab]]) {
      const mesh = batch.mesh(mat);
      if (mesh) { mesh.castShadow = mesh.receiveShadow = true; house.add(mesh); }
    }
    const g = glass.mesh(M.glass);
    if (g) house.add(g);

    const base = floors[0].model;
    house.position.set(-base.widthM / 2, 0, -base.depthM / 2);
    span = Math.max(base.widthM, base.depthM, 6);
    placeSunAndGround();
    applyLabels();
  }

  // A window: frame round the opening, a mullion every 1.2 m or so, and the glass.
  function windowUnit(w, y0, y1, solid, glass) {
    const h = y1 - y0;
    if (h <= 0.05 || w.length < 0.25) return;
    const F = 0.05, D = Math.min(0.07, w.depth * 0.6), L = w.length;
    const at = (along, y, wd, ht, dp, col) => solid.obox(wd, ht, dp, w.x + w.ux * along, y, w.z + w.uz * along, w.rot, col);
    at(0, y0 + F / 2, L, F, D, COLOR.frame);                                   // bottom rail
    if (y1 >= HEAD - 0.001 + y0 - SILL) at(0, y1 - F / 2, L, F, D, COLOR.frame); // head
    for (const s of [-1, 1]) at(s * (L / 2 - F / 2), y0 + h / 2, F, h, D, COLOR.frame);
    const n = Math.max(0, Math.floor(L / 1.2));
    for (let k = 1; k <= n; k++) at(-L / 2 + (k * L) / (n + 1), y0 + h / 2, F * 0.8, h, D * 0.8, COLOR.frame);
    glass.obox(L - 2 * F, h, 0.02, w.x, y0 + h / 2, w.z, w.rot);
  }

  // An outside door: one leaf, or two for a wide opening.
  function doorLeaves(d, y0, y1, solid) {
    const n = d.length > 1.3 ? 2 : 1, gap = 0.01, leaf = (d.length - (n - 1) * gap) / n, h = y1 - y0;
    for (let k = 0; k < n; k++) {
      const along = -d.length / 2 + leaf / 2 + k * (leaf + gap);
      solid.obox(leaf, h, 0.05, d.x + d.ux * along, y0 + h / 2, d.z + d.uz * along, d.rot, COLOR.door);
    }
  }

  // The floor of one level: room colours, the drawing multiplied over them, cut to the floor cells.
  function floorSheet(m, plan, baseY, inHole) {
    const { cols, rows, cell } = m;
    const rooms = roomColours(m), foot = footprint(m), gap = [233, 228, 220];
    const tint = document.createElement('canvas');
    tint.width = cols; tint.height = rows;
    const tc = tint.getContext('2d'), img = tc.createImageData(cols, rows);
    // the sheet runs on under the walls (so it meets them however they were straightened),
    // but stops two cells short of the outside, so it never shows past an outside wall
    const out = (c, r) => c < 0 || r < 0 || c >= cols || r >= rows || !foot[r * cols + c] || m.grid[r][c] === 'o';
    const nearOut = (c, r) => { for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) if (out(c + dc, r + dr)) return true; return false; };
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const k = r * cols + c;
      if (out(c, r) || inHole(c, r)) continue;
      let col = rooms[k];
      if (!col) {
        if (nearOut(c, r)) continue;
        col = gap;
      }
      img.data[4 * k] = col[0]; img.data[4 * k + 1] = col[1]; img.data[4 * k + 2] = col[2]; img.data[4 * k + 3] = 255;
    }
    tc.putImageData(img, 0, 0);

    // texture size: the drawing's own size, or 6 px per cell without one
    let w = plan ? plan.naturalWidth : cols * 6, h = plan ? plan.naturalHeight : rows * 6;
    const k = Math.min(1, maxTex / Math.max(w, h));
    w = Math.round(w * k); h = Math.round(h * k);
    const outC = document.createElement('canvas');
    outC.width = w; outC.height = h;
    const o = outC.getContext('2d');
    o.imageSmoothingEnabled = false;
    o.drawImage(tint, 0, 0, w, h);
    if (plan) {
      o.imageSmoothingEnabled = true;
      o.globalCompositeOperation = 'multiply';
      o.drawImage(plan, 0, 0, w, h);
      o.drawImage(plan, 0, 0, w, h);                         // twice: CAD hairlines are faint
      o.globalCompositeOperation = 'destination-in';       // keep the drawing only on the floor
      o.imageSmoothingEnabled = false;
      o.drawImage(tint, 0, 0, w, h);
    }
    const tex = new THREE.CanvasTexture(outC);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = aniso;
    const sheet = new THREE.Mesh(
      new THREE.PlaneGeometry(cols * cell, rows * cell),
      new THREE.MeshStandardMaterial({ map: tex, alphaTest: 0.5, roughness: 0.95, envMapIntensity: 0.5 }));
    sheet.rotation.x = -Math.PI / 2;
    sheet.position.set(m.origin.x + cols * cell / 2, baseY + 0.012, m.origin.z + rows * cell / 2);
    sheet.receiveShadow = true;
    return sheet;
  }

  // sun and shadow box sized to the building; ground sized to match
  function placeSunAndGround() {
    const c = new THREE.Vector3(0, 0, 0), r = span * 0.75 + 2;
    // the sun shines on the sides the camera sees, from 40° to one side of it, low enough to
    // light one side more than the other
    const v = state.view === 'outside' ? outsideDir() : floorDir(), hl = Math.hypot(v.x, v.z), a = 0.7;
    const sx = (v.x * Math.cos(a) - v.z * Math.sin(a)) / hl, sz = (v.x * Math.sin(a) + v.z * Math.cos(a)) / hl;
    sun.position.set(c.x + sx * span * 0.9, span * 0.75 + 8, c.z + sz * span * 0.9);
    sun.target.position.copy(c);
    Object.assign(sun.shadow.camera, { left: -r, right: r, top: r, bottom: -r, near: 0.5, far: span * 4 + 40 });
    sun.shadow.camera.updateProjectionMatrix();
    const size = Math.max(80, span * 5);
    if (ground.userData.size !== size) {
      ground.userData.size = size;
      groundMat.map?.dispose();
      groundMat.map = groundTexture(size, span);
      groundMat.needsUpdate = true;
      ground.scale.set(size, size, 1); shadowCatcher.scale.set(size, size, 1);
    }
  }

  // stairs rise toward the end that opens onto the floor above; cut at `maxH` in floor view
  function buildStairs(s, above, baseY, maxH, batch) {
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
      if (along) batch.box(width, h, run, mid, baseY + h / 2, p, COLOR.stair);
      else batch.box(run, h, width, p, baseY + h / 2, mid, COLOR.stair);
    }
  }

  function sampleFloor(m, x, z) {
    const c = Math.floor((x - m.origin.x) / m.cell), r = Math.floor((z - m.origin.z) / m.cell);
    let n = 0;
    for (let dr = -3; dr <= 3; dr++) for (let dc = -3; dc <= 3; dc++) if ('fw'.includes(m.grid[r + dr]?.[c + dc] ?? '.')) n++;
    return n;
  }

  function applyLabels() {
    for (const l of labels) { l.visible = state.labels; l.element.style.display = state.labels ? '' : 'none'; }
  }

  // Which way the camera looks down on one floor (across the short side)
  function floorDir() {
    const base = floors[0].model, dir = new THREE.Vector3(-0.15, 1.45, 1);
    if (base.depthM > base.widthM * 1.15) dir.set(dir.z, dir.y, -dir.x);
    return dir.normalize();
  }

  // Which way the camera looks at the house from outside: across the short side (so a long
  // building fills a wide window), from the side with the most windows and doors.
  function outsideDir() {
    const base = floors[0].model, w = base.widthM, d = base.depthM;
    const dir = new THREE.Vector3(-0.75, 0.62, 1);
    if (d > w * 1.15) dir.set(dir.z, dir.y, -dir.x);
    const score = (dx, dz) => floors.reduce((sum, f) => sum + [...shapesOf(f.model).windows, ...shapesOf(f.model).doors]
      .filter(u => u.outside).reduce((a, u) => {
        let nx = -u.uz, nz = u.ux;
        if (nx * (u.x - w / 2) + nz * (u.z - d / 2) < 0) { nx = -nx; nz = -nz; }
        return a + u.length * Math.max(0, nx * dx + nz * dz);
      }, 0), 0);
    let best = null;
    for (const [sx, sz] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) {
      const v = new THREE.Vector3(dir.x * sx, dir.y, dir.z * sz), len = Math.hypot(v.x, v.z);
      const sc = score(v.x / len, v.z / len);
      if (!best || sc > best.sc + 0.5) best = { v, sc };
    }
    return best.v.normalize();
  }

  // Fit what is on show into the window, seen from a fixed direction.
  function frame(animate = true) {
    const base = floors[0]?.model;
    if (!base) return;
    const single = state.view !== 'outside';
    const w = base.widthM, d = base.depthM;
    const h = single ? (state.fullWalls ? CEILING : CUT) : floors.length * LEVEL;
    const dir = single ? floorDir() : outsideDir();
    const target = new THREE.Vector3(0, h * (single ? 0.15 : 0.4), 0);
    const corners = [];
    for (const x of [-w / 2, w / 2]) for (const y of [-SLAB, h]) for (const z of [-d / 2, d / 2]) corners.push(new THREE.Vector3(x, y, z));
    // closest distance at which every corner is on screen (top kept clear for the toolbar)
    const cam = camera.clone(), v = new THREE.Vector3();
    const fits = dist => {
      cam.position.copy(target).addScaledVector(dir, dist);
      cam.lookAt(target); cam.updateMatrixWorld();
      return corners.every(p => { v.copy(p).project(cam); return v.z < 1 && Math.abs(v.x) < 0.9 && v.y > -0.88 && v.y < 0.74; });
    };
    let lo = 1, hi = 4000;
    for (let it = 0; it < 40; it++) { const mid = (lo + hi) / 2; if (fits(mid)) hi = mid; else lo = mid; }
    const pos = target.clone().addScaledVector(dir, hi);
    controls.maxDistance = hi * 3;
    controls.minDistance = Math.max(1.5, span * 0.04);
    if (animate) glide = { t0: performance.now(), p0: camera.position.clone(), p1: pos, q0: controls.target.clone(), q1: target };
    else { glide = null; camera.position.copy(pos); controls.target.copy(target); }
    controls.update();
  }

  return {
    load,
    floorNames: () => floors.map(f => f.name),
    /** 'outside' or a floor index */
    setView(v) { state.view = v; build(); frame(); },
    setFullWalls(v) { state.fullWalls = v; if (state.view !== 'outside') build(); },
    setLabels(v) { state.labels = v; applyLabels(); },
    resetCamera: () => frame(),
  };
}

// Pieces collected into one mesh (one draw call). Each piece gets a colour for the faces
// that point up and one for the rest, so wall tops can be dark like the lines on a plan.
class Batch {
  constructor() { this.parts = []; }
  add(g, top, side = top) {
    if (g.attributes.uv) g.deleteAttribute('uv');
    const n = g.attributes.normal, col = new Float32Array(n.count * 3), a = new THREE.Color(top), b = new THREE.Color(side);
    for (let i = 0; i < n.count; i++) (n.getY(i) > 0.5 ? a : b).toArray(col, i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.clearGroups();
    this.parts.push(g);
  }
  box(w, h, d, x, y, z, top = 0xffffff, side = top) { this.obox(w, h, d, x, y, z, 0, top, side); }
  // a box turned `rot` radians about the vertical
  obox(w, h, d, x, y, z, rot, top = 0xffffff, side = top) {
    if (w <= 0 || h <= 0 || d <= 0) return;
    const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
    if (rot) g.rotateY(rot);
    g.translate(x, y, z);
    this.add(g, top, side);
  }
  // polygons (in plan: [x, z] rings, region on the left going round) built up from y0 to y1:
  // their sides, and their top and bottom unless told not to
  prism(polys, y0, y1, top, side = top, { sides = true, top: up = true, bottom = true } = {}) {
    if (!polys?.length || y1 < y0) return;
    const pos = [], nor = [];
    const tri = (a, b, c, n) => {
      // wind each triangle to face along n
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      const f = (uy * vz - uz * vy) * n[0] + (uz * vx - ux * vz) * n[1] + (ux * vy - uy * vx) * n[2];
      for (const p of f >= 0 ? [a, b, c] : [a, c, b]) { pos.push(p[0], p[1], p[2]); nor.push(n[0], n[1], n[2]); }
    };
    for (const poly of polys) {
      const rings = [poly.outer, ...poly.holes];
      if (sides && y1 > y0) for (const ring of rings) for (let i = 0; i < ring.length; i++) {
        const [px, pz] = ring[i], [qx, qz] = ring[(i + 1) % ring.length];
        const len = Math.hypot(qx - px, qz - pz);
        if (len < 1e-6) continue;
        const n = [-(qz - pz) / len, 0, (qx - px) / len];          // outward: right of the way round
        tri([px, y0, pz], [qx, y0, qz], [qx, y1, qz], n);
        tri([px, y0, pz], [qx, y1, qz], [px, y1, pz], n);
      }
      if (up || bottom) {
        const V = r => r.map(([x, z]) => new THREE.Vector2(x, z));
        const flat = rings.flat();
        for (const [a, b, c] of THREE.ShapeUtils.triangulateShape(V(poly.outer), poly.holes.map(V))) {
          if (up) tri([flat[a][0], y1, flat[a][1]], [flat[b][0], y1, flat[b][1]], [flat[c][0], y1, flat[c][1]], [0, 1, 0]);
          if (bottom) tri([flat[a][0], y0, flat[a][1]], [flat[b][0], y0, flat[b][1]], [flat[c][0], y0, flat[c][1]], [0, -1, 0]);
        }
      }
    }
    if (!pos.length) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    this.add(g, top, side);
  }
  mesh(mat) {
    if (!this.parts.length) return null;
    const g = mergeGeometries(this.parts);
    for (const p of this.parts) p.dispose();
    return new THREE.Mesh(g, mat);
  }
}

// the floor with the stair opening (a box in plan) cut out of whichever polygon holds it
function withHole(polys, b) {
  const x = (b.x0 + b.x1) / 2, z = (b.z0 + b.z1) / 2;
  return polys.map(p => {
    if (!inPoly(p.outer, x, z) || p.holes.some(h => inPoly(h, x, z))) return p;
    return { outer: p.outer, holes: [...p.holes, [[b.x0, b.z0], [b.x1, b.z0], [b.x1, b.z1], [b.x0, b.z1]]] };
  });
}
function inPoly(pts, x, y) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[j];
    if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

// ---- outlines of one floor, straightened, ready to build up -------------------------------
// (worked out once per floor model and kept)
const shapeCache = new WeakMap();
const L = { out: 0, inside: 1, W: 2, G: 3, D: 4, L: 5, o: 6 };
function shapesOf(m) {
  if (shapeCache.has(m)) return shapeCache.get(m);
  const { cols, rows, grid, cell } = m;
  const foot = footprint(m), lab = new Uint8Array(cols * rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const ch = grid[r][c], k = r * cols + c;
    lab[k] = ch === 'W' ? L.W : ch === 'G' ? L.G : ch === 'D' ? L.D : ch === 'L' ? L.L : ch === 'o' ? L.o : foot[k] ? L.inside : L.out;
  }
  const net = outlines(cols, rows, lab, 1);
  const P = test => toWorld(net.polygons(test), m);
  const G = {
    foot: P(l => l >= L.inside && l <= L.L),
    wall: P(l => l === L.W),
    sill: P(l => l === L.W || l === L.G),
    head: P(l => l === L.W || l === L.G || l === L.D),
    win: P(l => l === L.G),
    openings: P(l => l === L.G || l === L.D),
    counter: P(l => l === L.L),
    out: P(l => l === L.o),
    windows: [], doors: [],
  };
  // each window and door on its own: which way it runs, how long it is
  const seen = new Uint8Array(cols * rows);
  for (let s = 0; s < lab.length; s++) {
    const t = lab[s];
    if (seen[s] || (t !== L.G && t !== L.D)) continue;
    const q = [s];
    seen[s] = 1;
    let outside = false;
    for (let h = 0; h < q.length; h++) {
      const k = q[h], c = k % cols;
      for (const n of [c > 0 ? k - 1 : -1, c < cols - 1 ? k + 1 : -1, k - cols, k + cols]) {
        if (n < 0 || n >= lab.length) continue;
        if (lab[n] === L.out || lab[n] === L.o) outside = true;
        if (!seen[n] && lab[n] === t) { seen[n] = 1; q.push(n); }
      }
    }
    if (q.length < 4) continue;
    const a = axisOf(q, cols);
    // a window bent round a corner (or a misread counter) gets no straight pane
    if (t === L.G && (a.depth * cell > 0.6 || q.length < 0.7 * a.length * a.depth)) continue;
    const unit = {
      x: m.origin.x + a.x * cell, z: m.origin.z + a.y * cell, ux: a.ux, uz: a.uy,
      rot: Math.atan2(-a.uy, a.ux), length: a.length * cell, depth: a.depth * cell, outside,
    };
    (t === L.G ? G.windows : G.doors).push(unit);
  }
  shapeCache.set(m, G);
  return G;
}

// The roof of the top floor: the whole footprint, and a rim 25 cm wide round its edge.
const roofCache = new WeakMap();
function roofShapes(m) {
  if (roofCache.has(m)) return roofCache.get(m);
  const { cols, rows, grid, cell } = m;
  const foot = footprint(m), inside = new Uint8Array(cols * rows);
  for (let k = 0; k < inside.length; k++) inside[k] = foot[k] && grid[(k / cols) | 0][k % cols] !== 'o' ? 1 : 0;
  const t = Math.round(0.25 / cell), lab = new Uint8Array(cols * rows);
  const isIn = (c, r) => c >= 0 && r >= 0 && c < cols && r < rows && inside[r * cols + c];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    if (!isIn(c, r)) continue;
    lab[r * cols + c] = isIn(c - t, r) && isIn(c + t, r) && isIn(c, r - t) && isIn(c, r + t) ? 1 : 2;
  }
  const net = outlines(cols, rows, lab, 1);
  const R = { foot: toWorld(net.polygons(l => l >= 1), m), rim: toWorld(net.polygons(l => l === 2), m), inner: toWorld(net.polygons(l => l === 1), m) };
  roofCache.set(m, R);
  return R;
}

// polygons from cell units to metres in plan: [x, z]
function toWorld(polys, m) {
  const P = ([x, y]) => [m.origin.x + x * m.cell, m.origin.z + y * m.cell];
  return polys.map(p => ({ outer: p.outer.map(P), holes: p.holes.filter(h => h.length >= 3).map(h => h.map(P)) }));
}

// The building's footprint: 1 for every cell the outside can't reach (walls, floors and any
// gaps between them), 0 outside. Outdoor terraces ('o') count as outside.
const footCache = new WeakMap();
function footprint(m) {
  if (footCache.has(m)) return footCache.get(m);
  const { cols, rows, grid } = m, N = cols * rows;
  const open = k => !'WGDLfw'.includes(grid[(k / cols) | 0][k % cols]);
  const out = new Uint8Array(N).fill(1), q = [];
  for (let c = 0; c < cols; c++) q.push(c, (rows - 1) * cols + c);
  for (let r = 0; r < rows; r++) q.push(r * cols, r * cols + cols - 1);
  for (const k of q) out[k] = 0;
  for (let h = 0; h < q.length; h++) {
    const k = q[h], c = k % cols;
    for (const n of [c > 0 ? k - 1 : -1, c < cols - 1 ? k + 1 : -1, k - cols, k + cols]) {
      if (n < 0 || n >= N || !out[n] || !open(n)) continue;
      out[n] = 0; q.push(n);
    }
  }
  footCache.set(m, out);
  return out;
}

// Rooms: floor areas closed off by walls and doors. Returns an [r,g,b] per floor cell
// (null elsewhere); neighbouring rooms get different tints, wet rooms are blue.
const roomCache = new WeakMap();
function roomColours(m) {
  if (roomCache.has(m)) return roomCache.get(m);
  const { cols, rows, grid } = m, N = cols * rows;
  const at = k => grid[(k / cols) | 0][k % cols];
  const lab = new Int32Array(N).fill(-1), rooms = [];
  for (let s = 0; s < N; s++) {
    if (lab[s] >= 0 || !'fw'.includes(at(s))) continue;
    const q = [s], id = rooms.length;
    lab[s] = id;
    let wet = 0;
    for (let h = 0; h < q.length; h++) {
      const k = q[h], c = k % cols;
      if (at(k) === 'w') wet++;
      for (const n of [c > 0 ? k - 1 : -1, c < cols - 1 ? k + 1 : -1, k - cols, k + cols]) {
        if (n < 0 || n >= N || lab[n] >= 0 || !'fw'.includes(at(n))) continue;
        lab[n] = id; q.push(n);
      }
    }
    rooms.push({ size: q.length, wet: wet > q.length / 2, near: new Set() });
  }
  // rooms facing each other across a wall or door (within 0.6 m) are neighbours
  const reach = Math.round(0.6 / m.cell);
  for (let k = 0; k < N; k++) {
    if (!'WGD'.includes(at(k))) continue;
    const c = k % cols, r = (k / cols) | 0;
    for (const [dc, dr] of [[1, 0], [0, 1]]) {
      let a = -1, b = -1;
      for (let s = 1; s <= reach && a < 0; s++) { const cc = c - dc * s, rr = r - dr * s; if (cc >= 0 && rr >= 0) a = lab[rr * cols + cc]; }
      for (let s = 1; s <= reach && b < 0; s++) { const cc = c + dc * s, rr = r + dr * s; if (cc < cols && rr < rows) b = lab[rr * cols + cc]; }
      if (a >= 0 && b >= 0 && a !== b) { rooms[a].near.add(b); rooms[b].near.add(a); }
    }
  }
  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const minSize = Math.round(0.8 / (m.cell * m.cell));                // under 0.8 m²: a cupboard or a gap
  const order = rooms.map((_, i) => i).sort((p, q) => rooms[q].size - rooms[p].size);
  for (const i of order) {
    const R = rooms[i];
    if (R.wet) { R.col = rgb(WET); continue; }
    if (R.size < minSize) { R.col = rgb(SMALL); continue; }
    const used = new Set([...R.near].map(j => rooms[j].tint));
    R.tint = TINTS.findIndex((_, t) => !used.has(t));
    if (R.tint < 0) R.tint = i % TINTS.length;
    R.col = rgb(TINTS[R.tint]);
  }
  const out = new Array(N).fill(null), door = rgb(DOOR);
  for (let k = 0; k < N; k++) out[k] = lab[k] >= 0 ? rooms[lab[k]].col : at(k) === 'D' ? door : null;
  roomCache.set(m, out);
  return out;
}

// Ground texture: GROUND around the house, fading out to the background colour.
function groundTexture(size, span) {
  const S = 512, c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  const fade = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  const inner = Math.min(0.7, (span * 0.8) / size);
  fade.addColorStop(0, GROUND); fade.addColorStop(inner, GROUND); fade.addColorStop(1, BG);
  g.fillStyle = fade; g.fillRect(0, 0, S, S);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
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
