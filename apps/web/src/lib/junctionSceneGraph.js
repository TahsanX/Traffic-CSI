/**
 * Three.js scene for the junction — framework-free so the React component
 * stays a thin wrapper and the scene itself can be reasoned about on its own.
 *
 * What this view is *for*: making `desired` versus `actual` signal state
 * visible at a glance. That distinction is the most important idea in the
 * system and it disappears when you render it as two columns in a table.
 *
 *   lamp colour  = actual_signals   (what the controller has confirmed)
 *   ring colour  = desired_signals  (what we have asked for)
 *   ring pulsing = the two disagree (a command is in flight, or we have lost
 *                  the controller and the junction has failed safe)
 *
 * Targets three.js r186.
 */

import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

/**
 * Compass names get their real bearings; anything else is spread evenly round
 * the circle. Junctions B–D may use names like DOCK_A or GATE_IN, so the scene
 * must not assume a four-way cross any more than the engine does.
 *
 * Screen convention: −Z is "up" (north), +X is right (east).
 */
const COMPASS = {
  NORTH: 0,
  NORTHEAST: Math.PI / 4,
  EAST: Math.PI / 2,
  SOUTHEAST: (3 * Math.PI) / 4,
  SOUTH: Math.PI,
  SOUTHWEST: (5 * Math.PI) / 4,
  WEST: (3 * Math.PI) / 2,
  NORTHWEST: (7 * Math.PI) / 4,
};

function layoutDirections(directions) {
  const known = directions.filter((d) => d in COMPASS);
  const unknown = directions.filter((d) => !(d in COMPASS));

  const layout = {};
  for (const d of known) layout[d] = COMPASS[d];

  // Spread the unnamed ones into the gaps rather than on top of the compass.
  unknown.forEach((d, i) => {
    layout[d] = ((i + 0.5) / Math.max(unknown.length, 1)) * Math.PI * 2;
  });

  for (const d of directions) {
    const a = layout[d];
    // Unit vector pointing outward from the junction centre.
    layout[d] = { angle: a, x: Math.sin(a), z: -Math.cos(a) };
  }
  return layout;
}

const SIGNAL_COLOR = {
  GREEN: 0x2ecc71,
  YELLOW: 0xf1c40f,
  RED: 0xe74c3c,
  UNKNOWN: 0x5b6472,
};

const VEHICLE_COLOR = {
  EMERGENCY: 0xff3b30,
  TRUCK: 0x4a90d9,
  FORKLIFT: 0xf5a623,
  EMPLOYEE_VEHICLE: 0x9b9b9b,
};

const ROAD_LENGTH = 9;
const ROAD_WIDTH = 2.6;
const LAMP_DISTANCE = 2.9;
const QUEUE_START = 4.2;
const QUEUE_SPACING = 1.05;
const MAX_QUEUE_BLOCKS = 14; // per direction; the HUD reports the true count

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------

export function createJunctionScene(container, { reducedMotion = false } = {}) {
  // --- renderer ------------------------------------------------------------
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  // Capping the pixel ratio bounds the fill rate on high-DPI laptops; at 3x a
  // full-width canvas costs nine times the fragments for no visible gain.
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(container.clientWidth, container.clientHeight, false);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  // PCFSoftShadowMap was deprecated in r182; PCFShadowMap is already soft.
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.domElement.style.display = 'block';
  renderer.domElement.setAttribute('aria-hidden', 'true');
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0d1117);
  scene.fog = new THREE.Fog(0x0d1117, 16, 34);

  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 120);
  camera.position.set(0, 15.5, 12.5);
  camera.lookAt(0, 0, 0);

  // --- lights --------------------------------------------------------------
  // DirectionalLight intensity is a plain multiplier (no inverse-square
  // falloff), unlike point and spot lights which are candela.
  const key = new THREE.DirectionalLight(0xffffff, 2.2);
  key.position.set(6, 14, 8);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.camera.left = -14;
  key.shadow.camera.right = 14;
  key.shadow.camera.top = 14;
  key.shadow.camera.bottom = -14;
  key.shadow.camera.far = 40;
  scene.add(key);
  scene.add(new THREE.AmbientLight(0xffffff, 0.55));
  scene.add(new THREE.HemisphereLight(0x8899bb, 0x15181f, 0.6));

  // --- shared resources (disposed on teardown) -----------------------------
  const disposables = [];
  const track = (x) => { disposables.push(x); return x; };

  const groundGeo = track(new THREE.PlaneGeometry(40, 40));
  const groundMat = track(new THREE.MeshStandardMaterial({ color: 0x161b22, roughness: 0.95 }));
  const ground = new THREE.Mesh(groundGeo, groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.05;
  ground.receiveShadow = true;
  scene.add(ground);

  const roadGeo = track(new THREE.PlaneGeometry(ROAD_WIDTH, ROAD_LENGTH));
  const roadMat = track(new THREE.MeshStandardMaterial({ color: 0x272d36, roughness: 0.9 }));
  const centreGeo = track(new THREE.CircleGeometry(ROAD_WIDTH * 0.95, 48));

  const lampGeo = track(new THREE.SphereGeometry(0.42, 24, 16));
  const poleGeo = track(new THREE.CylinderGeometry(0.07, 0.07, 1.5, 10));
  const poleMat = track(new THREE.MeshStandardMaterial({ color: 0x3a424d, roughness: 0.6 }));
  const ringGeo = track(new THREE.TorusGeometry(0.72, 0.075, 12, 40));
  const blockGeo = track(new THREE.BoxGeometry(0.62, 0.42, 0.78));

  const centre = new THREE.Mesh(centreGeo, roadMat);
  centre.rotation.x = -Math.PI / 2;
  centre.position.y = 0.01;
  centre.receiveShadow = true;
  scene.add(centre);

  // --- per-direction rig ---------------------------------------------------
  /** direction -> { lampMat, ringMat, queue: InstancedMesh, ... } */
  const rigs = new Map();
  const root = new THREE.Group();
  scene.add(root);

  function buildDirections(directions) {
    // Tear down the previous geometry when the junction changes — switching
    // from Junction A to a junction with different approaches must not leave
    // orphaned roads behind.
    for (const rig of rigs.values()) {
      root.remove(rig.group);
      rig.lampMat.dispose();
      rig.ringMat.dispose();
      rig.queueMat.dispose();
      rig.queue.dispose();
    }
    rigs.clear();

    const layout = layoutDirections(directions);

    for (const direction of directions) {
      const { angle, x, z } = layout[direction];
      const group = new THREE.Group();

      const road = new THREE.Mesh(roadGeo, roadMat);
      road.rotation.x = -Math.PI / 2;
      road.rotation.z = -angle;
      road.position.set(x * (ROAD_LENGTH / 2 + 0.6), 0.005, z * (ROAD_LENGTH / 2 + 0.6));
      road.receiveShadow = true;
      group.add(road);

      const pole = new THREE.Mesh(poleGeo, poleMat);
      pole.position.set(x * LAMP_DISTANCE, 0.75, z * LAMP_DISTANCE);
      pole.castShadow = true;
      group.add(pole);

      // Each lamp owns its material: colour is per-direction state.
      const lampMat = new THREE.MeshStandardMaterial({
        color: SIGNAL_COLOR.RED,
        emissive: SIGNAL_COLOR.RED,
        emissiveIntensity: 0.9,
        roughness: 0.35,
      });
      const lamp = new THREE.Mesh(lampGeo, lampMat);
      lamp.position.set(x * LAMP_DISTANCE, 1.62, z * LAMP_DISTANCE);
      lamp.castShadow = true;
      group.add(lamp);

      const ringMat = new THREE.MeshBasicMaterial({
        color: SIGNAL_COLOR.RED,
        transparent: true,
        opacity: 0.85,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.position.copy(lamp.position);
      ring.lookAt(camera.position);
      group.add(ring);

      // Queue blocks: one InstancedMesh per direction rather than N meshes, so
      // a long queue stays a single draw call.
      const queueMat = new THREE.MeshStandardMaterial({ color: VEHICLE_COLOR.FORKLIFT, roughness: 0.6 });
      const queue = new THREE.InstancedMesh(blockGeo, queueMat, MAX_QUEUE_BLOCKS);
      queue.castShadow = true;
      queue.count = 0;
      queue.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      queue.frustumCulled = false; // the whole scene is on screen; skip the stale-sphere problem entirely
      group.add(queue);

      root.add(group);
      rigs.set(direction, { group, lamp, lampMat, ring, ringMat, queue, queueMat, x, z });
    }
  }

  // --- state application ---------------------------------------------------
  const placement = new THREE.Object3D();
  const tmpColor = new THREE.Color();
  let diverged = false;
  let currentDirections = [];

  function applyState(state) {
    if (!state) return;

    const directions = state.config?.phases?.flatMap((p) => p.directions) ?? [];
    const changed =
      directions.length !== currentDirections.length ||
      directions.some((d, i) => d !== currentDirections[i]);

    if (changed) {
      buildDirections(directions);
      currentDirections = directions;
    }

    diverged = !!state.diverged;

    for (const [direction, rig] of rigs) {
      const actual = state.actualSignals?.[direction] ?? null;
      const desired = state.desiredSignals?.[direction] ?? null;

      // Lamp = what the hardware has confirmed. `null` is not "red": it is
      // "we do not know", which happens when a fail-safe command itself went
      // unanswered, and it must not look like a healthy stop.
      const actualColor = SIGNAL_COLOR[actual] ?? SIGNAL_COLOR.UNKNOWN;
      rig.lampMat.color.setHex(actualColor);
      rig.lampMat.emissive.setHex(actualColor);
      rig.lampMat.emissiveIntensity = actual === 'GREEN' ? 1.35 : actual == null ? 0.25 : 0.9;

      // Ring = what we asked for.
      rig.ringMat.color.setHex(SIGNAL_COLOR[desired] ?? SIGNAL_COLOR.UNKNOWN);
      rig.ringMat.opacity = desired === actual ? 0.3 : 0.95;

      // Queue blocks.
      const q = state.queues?.[direction];
      const vehicles = q?.vehicles ?? [];
      const n = Math.min(vehicles.length, MAX_QUEUE_BLOCKS);

      for (let i = 0; i < n; i++) {
        const dist = QUEUE_START + i * QUEUE_SPACING;
        placement.position.set(rig.x * dist, 0.22, rig.z * dist);
        placement.rotation.set(0, -Math.atan2(rig.x, -rig.z), 0);
        placement.updateMatrix();
        rig.queue.setMatrixAt(i, placement.matrix);
      }

      rig.queue.count = n;
      rig.queue.instanceMatrix.needsUpdate = true;

      // Colour the whole queue by its highest-priority vehicle: an ambulance
      // three back is the single most important thing on that approach.
      const top = vehicles.reduce(
        (best, v) =>
          (VEHICLE_COLOR[v.vehicleType] && (v.vehicleType === 'EMERGENCY' || !best)) ? v.vehicleType : best,
        vehicles[0]?.vehicleType ?? 'FORKLIFT',
      );
      tmpColor.setHex(VEHICLE_COLOR[top] ?? VEHICLE_COLOR.FORKLIFT);
      rig.queueMat.color.copy(tmpColor);
    }

    render();
  }

  // --- render loop ---------------------------------------------------------
  // Timer, not Clock: Clock was deprecated in r183. Connecting it to the
  // document freezes the delta while the tab is hidden, so a backgrounded
  // console does not accumulate a huge jump and flash on return.
  const timer = new THREE.Timer();
  timer.connect(document);

  let running = false;
  let needsRender = true;

  function render() {
    needsRender = true;
    // When the loop is parked (reduced motion, or off-screen) draw once so the
    // new state is still shown.
    if (!running) drawFrame();
  }

  function drawFrame() {
    timer.update();

    // The only continuous motion in the scene is the divergence pulse, and it
    // exists to carry information rather than decoration — so honouring
    // prefers-reduced-motion costs nothing but a steady ring.
    if (diverged && !reducedMotion) {
      const pulse = 0.55 + 0.45 * Math.sin(timer.getElapsed() * 6);
      for (const rig of rigs.values()) rig.ringMat.opacity = pulse;
      needsRender = true;
    }

    if (needsRender) {
      renderer.render(scene, camera);
      needsRender = false;
    }
  }

  function start() {
    if (running) return;
    running = true;
    // setAnimationLoop rather than requestAnimationFrame: it is what both
    // renderers document, and it is the only loop WebXR frames run through.
    renderer.setAnimationLoop(drawFrame);
  }

  function stop() {
    if (!running) return;
    running = false;
    renderer.setAnimationLoop(null);
  }

  // --- sizing --------------------------------------------------------------
  function resize() {
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (w === 0 || h === 0) return;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    for (const rig of rigs.values()) rig.ring.lookAt(camera.position);
    render();
  }

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);

  // --- teardown ------------------------------------------------------------
  function dispose() {
    stop();
    resizeObserver.disconnect();
    timer.dispose();

    for (const rig of rigs.values()) {
      rig.lampMat.dispose();
      rig.ringMat.dispose();
      rig.queueMat.dispose();
      rig.queue.dispose(); // InstancedMesh keeps per-object renderer buffers
    }
    rigs.clear();

    // Object-level dispose frees only per-object renderer state, never the
    // shared geometry or materials — those are tracked explicitly.
    for (const d of disposables) d.dispose();

    renderer.dispose();
    // Also release the WebGL context: dispose() alone leaves it alive, and
    // browsers cap how many live contexts a page may hold.
    renderer.forceContextLoss();
    renderer.domElement.remove();
  }

  resize();

  return { applyState, start, stop, resize, dispose, renderer };
}
