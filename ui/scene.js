// The real Mouse 33 model (same glTF as the website renders), interactive.
//
// Model space is millimetres: +X is the nose, +Y up, +Z the right-hand side.
// Groups G_Frame / G_Controls / G_Board / G_Power / G_Skates carry the "take it apart"
// animation baked into the file; we scrub it instead of playing it.

import * as THREE from "./vendor/three.module.min.js";
import { GLTFLoader } from "./vendor/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "./vendor/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "./vendor/addons/environments/RoomEnvironment.js";
import { mergeGeometries } from "./vendor/addons/utils/BufferGeometryUtils.js";
import { buildBoard } from "./pcb.js";

export const PARTS = ["left", "right", "wheel", "dpi"];

// Where each part's label sits, in its parent group's space.
const ANCHORS = {
  left: [53, 25.5, -14],
  right: [53, 25.5, 14],
  wheel: [50, 28.5, 0],
  dpi: [33.9, 9.7, 0],
};
const DPI_AT = [33.9, 7.6, 0];
// Camera direction (from the model centre) that shows each part best.
const VIEWS = {
  home: [0.95, 0.72, -0.95],
  left: [0.9, 0.95, -0.85],
  right: [0.9, 0.95, 0.85],
  wheel: [1.15, 0.9, -0.25],
  dpi: [-0.25, 1.35, -0.45],
  // page sections
  sDpi: [0.85, 0.85, 1.0],
  sPower: [0.2, 1.5, -0.55],
  sBottom: [0.55, -1.0, -0.95],
  sVector: [-1.05, 0.95, 0.35], // from behind the hand, like aiming
};
const LAYERS = [
  ["G_Frame", "Printed frame"],
  ["G_Controls", "Switches and wheel"],
  ["G_Power", "AAA power"],
  ["G_Board", "G305 main board"],
];
// [x, z, angle (deg, 0 = pointing at the nose), length, width] in mm, on the frame's underside.
const SKATES = [
  [48.7, 15.0, 0, 12.5, 4.2],     // front left, under the left click
  [48.2, -16.1, 0, 12.5, 4.2],    // front right, under the right click
  [9.0, 25.0, 0, 12.5, 4.2],      // left side rail, under the thumb
  [14.15, -14.8, -134.3, 10.5, 4.2], // the diagonal arm on the right
  [-24.75, -0.5, 0, 4.4, 4.4],    // the dot at the back
];
const WHEEL_MESHES =["wheel_tire_knurled", "wheel_hub", "wheel_gear", "wheel_axle"];
const WHEEL_PIVOT = new THREE.Vector3(50, 17.6, 0);
const GLOW = new THREE.Color("#5872F2");

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const damp = (a, b, k, dt) => a + (b - a) * (1 - Math.exp(-k * dt));

export class MouseScene {
  constructor(canvas, { onPick, onHover } = {}) {
    this.canvas = canvas;
    this.onPick = onPick || (() => {});
    this.onHover = onHover || (() => {});
    this.state = {
      glow: { left: 0, right: 0, wheel: 0, dpi: 0 },
      press: { left: 0, right: 0, wheel: 0, dpi: 0 },
      held: { left: false, right: false, wheel: false, dpi: false },
      flash: { left: 0, right: 0, wheel: 0, dpi: 0 },
      selected: null,
      hovered: null,
      explode: 0,
      explodeTarget: 0,
      wheelAngle: 0,
      wheelVel: 0,
      led: 0,
    };
    this.awakeUntil = 0;
    this.labels = {};
    // page layout: shift of the image in px (positive = model moves left / up) and zoom
    this.stage = { shift: 0, shiftTarget: 0, lift: 0, liftTarget: 0, zoom: 1.05, zoomTarget: 1.05 };

    const r = (this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: "high-performance" }));
    r.setPixelRatio(Math.min(devicePixelRatio, 2));
    r.outputColorSpace = THREE.SRGBColorSpace;
    r.toneMapping = THREE.NeutralToneMapping;
    r.toneMappingExposure = 1.05;
    r.setClearColor(0x000000, 0);

    this.scene = new THREE.Scene();
    const pm = new THREE.PMREMGenerator(r);
    this.scene.environment = pm.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.9;
    const key = new THREE.DirectionalLight(0xffffff, 1.4);
    key.position.set(60, 140, -40);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xbfcaff, 0.6);
    rim.position.set(-120, 40, 90);
    this.scene.add(rim);

    this.camera = new THREE.PerspectiveCamera(28, 1, 1, 2000);
    this.controls = new OrbitControls(this.camera, canvas);
    Object.assign(this.controls, {
      enableDamping: true, dampingFactor: 0.08, enablePan: false, enableZoom: false,
      rotateSpeed: 0.75, minPolarAngle: 0.12, maxPolarAngle: Math.PI - 0.2,
    });
    this.controls.addEventListener("start", () => { this.tween = null; canvas.classList.add("grab"); this.wake(); });
    this.controls.addEventListener("end", () => canvas.classList.remove("grab"));
    this.controls.addEventListener("change", () => this.wake(400));

    this.ray = new THREE.Raycaster();
    this.ptr = new THREE.Vector2();
    this.down = null;
    canvas.addEventListener("pointerdown", (e) => (this.down = { x: e.clientX, y: e.clientY }));
    canvas.addEventListener("pointerup", (e) => {
      if (this.down && Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y) < 5 && e.button === 0) {
        const p = this.pick(e);
        this.onPick(p);
      }
      this.down = null;
    });
    canvas.addEventListener("pointermove", (e) => {
      if (e.buttons) return;
      this.lastMove = e;
      this.wake(100);
    });
    canvas.addEventListener("pointerleave", () => { this.lastMove = null; this.setHover(null); });

    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    this.clock = new THREE.Clock();
    this.loop = this.loop.bind(this);
  }

  async load(url) {
    // The board's silkscreen is drawn with the mono font, so make sure it has loaded.
    const [gltf] = await Promise.all([
      new GLTFLoader().loadAsync(url),
      document.fonts?.load('600 24px "JetBrains Mono"').catch(() => {}),
    ]);
    const root = (this.model = gltf.scene);
    const byName = (n) => root.getObjectByName(n);

    // Explode tracks: evaluate the baked translation tracks at any time.
    this.tracks = [];
    this.duration = 0;
    for (const clip of gltf.animations) {
      this.duration = Math.max(this.duration, clip.duration);
      for (const tr of clip.tracks) {
        const [node, prop] = tr.name.split(".");
        const obj = byName(node);
        if (obj && prop === "position") this.tracks.push({ obj, it: tr.createInterpolant() });
      }
    }

    // Front shell: both click pads are one mesh. A small shader patch lets each pad
    // dip when pressed and glow when hovered/selected, split at the centre line.
    this.padU = { uPress: { value: new THREE.Vector2() }, uGlow: { value: new THREE.Vector2() }, uGlowCol: { value: GLOW.clone() } };
    const front = byName("shell_front");
    front.traverse((o) => {
      if (!o.isMesh) return;
      o.material = o.material.clone();
      o.material.onBeforeCompile = (sh) => {
        Object.assign(sh.uniforms, this.padU);
        sh.vertexShader = "uniform vec2 uPress;\nvarying vec3 vM33;\n" + sh.vertexShader.replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
          vM33 = position;
          float m33side = position.z < 0.0 ? uPress.x : uPress.y;
          // Each pad is a flexure anchored at the nose: the finger rest at the back goes
          // down and the arm in front of it stretches, the nose itself stays put.
          float m33lever = clamp((63.5 - position.x) / 27.5, 0.0, 1.0);
          float m33pad = smoothstep(0.4, 2.4, abs(position.z)) * smoothstep(10.0, 18.0, position.y);
          transformed.y -= m33side * m33lever * m33pad * 1.6;`
        );
        sh.fragmentShader = "uniform vec2 uGlow;\nuniform vec3 uGlowCol;\nvarying vec3 vM33;\n" + sh.fragmentShader.replace(
          "#include <emissivemap_fragment>",
          `#include <emissivemap_fragment>
          float m33L = uGlow.x * (1.0 - smoothstep(-2.4, -0.4, vM33.z));
          float m33R = uGlow.y * smoothstep(0.4, 2.4, vM33.z);
          float m33pad = smoothstep(34.0, 40.0, vM33.x) * smoothstep(11.0, 19.0, vM33.y);
          totalEmissiveRadiance += uGlowCol * (m33L + m33R) * m33pad;`
        );
      };
      o.userData.part = "pads";
    });

    // Skates: the G305's stock set, 4 long ovals and 1 round dot, where they sit on the frame.
    const skates = byName("skates");
    if (skates) {
      const parts = SKATES.map(([x, z, angle, len, wid]) => {
        const r = wid / 2, h = Math.max(0, len / 2 - r);
        const s = new THREE.Shape();
        s.moveTo(-h, -r);
        s.lineTo(h, -r);
        s.absarc(h, 0, r, -Math.PI / 2, Math.PI / 2, false);
        s.lineTo(-h, r);
        s.absarc(-h, 0, r, Math.PI / 2, (3 * Math.PI) / 2, false);
        const geo = new THREE.ExtrudeGeometry(s, { depth: 0.3, bevelEnabled: true, bevelThickness: 0.15, bevelSize: 0.15, bevelSegments: 3, curveSegments: 20 });
        geo.rotateX(Math.PI / 2); // shape x -> model x, shape y -> model z, thickness -> y
        geo.translate(0, 0.45, 0); // underside at y = 0, like the stock skates
        geo.rotateY((-angle * Math.PI) / 180);
        geo.translate(x, 0, z);
        return geo.toNonIndexed();
      });
      skates.geometry.dispose();
      skates.geometry = mergeGeometries(parts);
    }

    // Wheel: re-parent into a pivot on the axle so it can roll.
    const controls = byName("G_Controls");
    this.wheel = new THREE.Group();
    this.wheel.position.copy(WHEEL_PIVOT);
    controls.add(this.wheel);
    this.wheelMats = [];
    for (const n of WHEEL_MESHES) {
      const m = byName(n);
      if (!m) continue;
      this.wheel.attach(m);
      m.traverse((o) => {
        if (!o.isMesh) return;
        o.material = o.material.clone();
        o.material.emissive = GLOW.clone();
        o.material.emissiveIntensity = 0;
        this.wheelMats.push(o.material);
        o.userData.part = "wheel";
      });
    }

    // Main board: swap the export's simplified board for the one rebuilt from photos of the
    // real G305 board (pcb.js). The frame screws stay; everything else on the board is replaced.
    const board = byName("G_Board");
    const screwMaterial = byName("screws")?.material;
    for (const o of [...board.children]) if (o.name !== "screws") board.remove(o);
    const pcb = buildBoard({ screwMaterial });
    board.add(pcb.group);
    this.ledMat = pcb.ledMat;

    // DPI button: on the real board SW6 sits under the battery tray, so the Mouse 33 has it
    // wired out; it is shown as a small tact switch between the tray and the wheel.
    this.dpi = new THREE.Group();
    this.dpi.position.set(...DPI_AT);
    const base = new THREE.Mesh(new THREE.BoxGeometry(3.4, 1.4, 3.4), new THREE.MeshStandardMaterial({ color: 0x1a1b1f, roughness: 0.5, metalness: 0.4 }));
    base.position.y = 0.7;
    const capMat = new THREE.MeshStandardMaterial({ color: 0xe9e9ec, roughness: 0.45, emissive: GLOW.clone(), emissiveIntensity: 0 });
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(1.15, 1.15, 0.9, 28), capMat);
    cap.position.y = 1.85;
    this.dpi.add(base, cap);
    this.dpi.traverse((o) => (o.userData.part = "dpi"));
    this.dpiCap = cap;
    this.dpiMat = capMat;
    board.add(this.dpi);

    // Anything under the pads (switch boards) picks as the pad above it.
    for (const n of ["button_pcb", "button_pcb_gold", "switch_body", "switch_plunger", "switch_pins"]) {
      byName(n)?.traverse((o) => (o.userData.part = "pads"));
    }
    for (const n of ["encoder", "encoder_shell", "wheel_yokes", "Detail_Encoder"]) {
      byName(n)?.traverse((o) => (o.userData.part = "wheel"));
    }

    // Centre the assembled model on the orbit target.
    this.setExplodeNow(0);
    root.updateMatrixWorld(true);
    const box0 = new THREE.Box3().setFromObject(root);
    this.center = box0.getCenter(new THREE.Vector3());
    this.size = box0.getSize(new THREE.Vector3());
    // ...and know how far down the exploded view reaches, for the ground shadow.
    this.setExplodeNow(1);
    root.updateMatrixWorld(true);
    const box1 = new THREE.Box3().setFromObject(root);
    this.layerAnchors = LAYERS.map(([g]) => {
      const b = new THREE.Box3().setFromObject(byName(g));
      return new THREE.Vector3((b.min.x + b.max.x) / 2, b.max.y, (b.min.z + b.max.z) / 2);
    });
    this.groundY = [box0.min.y, box1.min.y];
    // Exploded view: where it centres and how much further back the camera must sit.
    this.explodeShift = box1.getCenter(new THREE.Vector3()).sub(box0.getCenter(new THREE.Vector3()));
    this.explodeScale = box1.getBoundingSphere(new THREE.Sphere()).radius / box0.getBoundingSphere(new THREE.Sphere()).radius;
    this.setExplodeNow(0);

    this.pivot = new THREE.Group();
    this.pivot.add(root);
    root.position.sub(this.center);
    this.scene.add(this.pivot);

    // Soft contact shadow.
    const c = document.createElement("canvas");
    c.width = c.height = 128;
    const g = c.getContext("2d");
    const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grd.addColorStop(0, "rgba(0,0,0,0.55)");
    grd.addColorStop(0.55, "rgba(0,0,0,0.18)");
    grd.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = grd;
    g.fillRect(0, 0, 128, 128);
    this.shadowMat = new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false, opacity: 0.5 });
    this.shadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), this.shadowMat);
    this.shadow.rotation.x = -Math.PI / 2;
    this.shadow.scale.set(this.size.x * 1.35, this.size.z * 1.5, 1);
    this.shadow.renderOrder = -1;
    this.scene.add(this.shadow);

    this.dist = Math.max(this.size.x, this.size.z) * 2.4;
    this.setView("home", false);
    this.resize();
    this.wake(1500);
  }

  // ------------------------------------------------------------------ public API
  setTheme(dark) {
    if (this.shadowMat) this.shadowMat.opacity = dark ? 0.75 : 0.42;
    this.scene.environmentIntensity = dark ? 0.8 : 0.95;
    this.wake(200);
  }
  select(part, focus = true) {
    this.state.selected = part;
    if (focus && part) this.setView(part, true);
    this.wake(1200);
  }
  setHover(part) {
    if (part === this.state.hovered) return;
    this.state.hovered = part;
    this.canvas.classList.toggle("over", !!part);
    this.onHover(part);
    this.wake(600);
  }
  /** A physical button is held (true) or released (false). */
  press(part, down) {
    if (!(part in this.state.held)) return;
    this.state.held[part] = down;
    if (down) this.state.flash[part] = 1;
    this.wake(900);
  }
  flash(part) {
    if (!(part in this.state.flash)) return;
    this.state.flash[part] = 1;
    this.state.press[part] = Math.max(this.state.press[part], 1);
    this.wake(1000);
  }
  ledPulse() {
    this.state.led = 1;
    this.wake(1400);
  }
  spin(deltaY) {
    // Scroll down rolls the top of the wheel toward you.
    this.state.wheelVel += Math.sign(deltaY) * Math.min(Math.abs(deltaY), 240) * 0.0009 * 60;
    this.wake(1500);
  }
  setExplode(t) {
    this.state.explodeTarget = Math.max(0, Math.min(1, t));
    this.wake(1800);
  }
  setExplodeNow(t) {
    const time = Math.max(0, Math.min(this.duration, t * this.duration));
    for (const { obj, it } of this.tracks) obj.position.fromArray(it.evaluate(time));
  }
  /** Page layout: slide the model sideways to make room for a card, zoom, slow spin. */
  setStage({ shift = 0, lift = 0, zoom = 1, autoRotate = false } = {}) {
    this.stage.shiftTarget = shift;
    this.stage.liftTarget = lift;
    this.stage.zoomTarget = zoom;
    this.controls.autoRotate = autoRotate;
    this.controls.autoRotateSpeed = 0.5;
    this.wake(1600);
  }
  /** Orbit radius and target for the current explode amount. */
  frame() {
    const e = ease(this.state.explode);
    return {
      radius: this.dist * this.stage.zoom * (1 + (this.explodeScale - 1) * 0.85 * e),
      target: this.explodeShift.clone().multiplyScalar(e),
    };
  }
  setView(name, animate = true) {
    const { radius, target } = this.frame();
    const d = new THREE.Vector3(...(VIEWS[name] || VIEWS.home)).normalize().multiplyScalar(radius);
    if (!animate) {
      this.controls.target.copy(target);
      this.camera.position.copy(target).add(d);
      this.controls.update();
      return;
    }
    // Spherical interpolation around the target, so it orbits rather than cuts through.
    this.tween = { from: this.camera.position.clone().sub(this.controls.target), to: d, t: 0 };
    this.wake(1400);
  }
  /** Screen position of a part's label anchor (CSS px inside the canvas), or null. */
  anchor(part) {
    if (!this.model) return null;
    const parent = part === "wheel" ? this.wheel.parent : part === "dpi" ? this.dpi.parent : this.model.getObjectByName("shell_front").parent;
    return this.project(parent.localToWorld(new THREE.Vector3(...ANCHORS[part])));
  }
  layerAnchor(i) {
    if (!this.model) return null;
    return this.project(this.model.localToWorld(this.layerAnchors[i].clone()));
  }
  get layerNames() { return LAYERS.map((l) => l[1]); }

  // ------------------------------------------------------------------ internals
  project(v) {
    v.project(this.camera);
    if (v.z > 1) return null;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    return { x: (v.x * 0.5 + 0.5) * w, y: (-v.y * 0.5 + 0.5) * h };
  }
  pick(e) {
    if (!this.model) return null;
    const r = this.canvas.getBoundingClientRect();
    this.ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(this.ptr, this.camera);
    const hits = this.ray.intersectObject(this.pivot, true);
    if (!hits.length) return null;
    // The frame is an open skeleton: a click often lands in a gap and hits something just
    // behind a strut. Take the nearest part within a few millimetres of the first surface.
    const reach = hits[0].distance + 9;
    for (const hit of hits) {
      if (hit.distance > reach) break;
      let o = hit.object, part = null;
      while (o && !part) { part = o.userData.part; o = o.parent; }
      if (!part) continue;
      if (part === "pads") {
        const local = hit.object.worldToLocal(hit.point.clone());
        if (Math.abs(local.z) < 0.8) continue;
        return local.z < 0 ? "left" : "right";
      }
      return part;
    }
    return null;
  }
  wake(ms = 300) {
    this.awakeUntil = Math.max(this.awakeUntil, performance.now() + ms);
    if (!this.running) {
      this.running = true;
      this.clock.getDelta();
      requestAnimationFrame(this.loop);
    }
  }
  resize() {
    const p = this.canvas.parentElement;
    const w = p.clientWidth, h = p.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // Keep the whole mouse in frame on narrow stages.
    this.camera.fov = w / h < 1.15 ? 34 : 28;
    this.applyShift();
    this.wake(100);
  }
  applyShift() {
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (!w || !h) return;
    if (Math.abs(this.stage.shift) > 0.01 || Math.abs(this.stage.lift) > 0.01) this.camera.setViewOffset(w, h, this.stage.shift, this.stage.lift, w, h);
    else this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
  }
  loop() {
    const now = performance.now();
    const dt = Math.min(this.clock.getDelta(), 0.05);
    const s = this.state;
    let busy = false;

    if (this.lastMove) { this.setHover(this.pick(this.lastMove)); this.lastMove = null; }

    if (this.tween) {
      const tw = this.tween;
      tw.t = Math.min(1, tw.t + dt / 0.9);
      const k = ease(tw.t);
      const a = new THREE.Spherical().setFromVector3(tw.from), b = new THREE.Spherical().setFromVector3(tw.to);
      let dth = b.theta - a.theta;
      if (dth > Math.PI) dth -= 2 * Math.PI;
      if (dth < -Math.PI) dth += 2 * Math.PI;
      this.camera.position.setFromSpherical(new THREE.Spherical(a.radius + (b.radius - a.radius) * k, a.phi + (b.phi - a.phi) * k, a.theta + dth * k)).add(this.controls.target);
      if (tw.t >= 1) this.tween = null;
      busy = true;
    }
    this.controls.update();

    // glow / press / flash
    for (const p of PARTS) {
      const want = (s.selected === p ? 0.55 : 0) + (s.hovered === p ? 0.4 : 0) + s.flash[p] * 0.9;
      s.glow[p] = damp(s.glow[p], Math.min(want, 1.4), 14, dt);
      const pr = s.held[p] ? 1 : 0;
      s.press[p] = damp(s.press[p], pr, pr ? 40 : 12, dt);
      s.flash[p] = Math.max(0, s.flash[p] - dt * 1.6);
      if (Math.abs(s.glow[p] - want) > 0.004 || s.press[p] > 0.004 || s.flash[p] > 0) busy = true;
    }
    if (this.padU) {
      this.padU.uPress.value.set(s.press.left, s.press.right);
      this.padU.uGlow.value.set(s.glow.left * 1.6, s.glow.right * 1.6);
      for (const m of this.wheelMats) m.emissiveIntensity = s.glow.wheel * 1.6;
      this.dpiMat.emissiveIntensity = s.glow.dpi * 2.2;
      this.dpiCap.position.y = 1.85 - s.press.dpi * 0.35;
      this.wheel.position.y = WHEEL_PIVOT.y - s.press.wheel * 0.6;
    }
    if (this.ledMat) {
      s.led = Math.max(0, s.led - dt * 0.8);
      this.ledMat.emissiveIntensity = s.led * 6;
      if (s.led > 0) busy = true;
    }

    // wheel roll with friction
    if (Math.abs(s.wheelVel) > 0.0005) {
      s.wheelAngle += s.wheelVel * dt * 10;
      s.wheelVel *= Math.exp(-dt * 7);
      this.wheel && (this.wheel.rotation.z = s.wheelAngle);
      busy = true;
    }

    // page layout: slide and zoom toward the section's framing
    const stg = this.stage;
    if (Math.abs(stg.shift - stg.shiftTarget) > 0.3 || Math.abs(stg.lift - stg.liftTarget) > 0.3 || Math.abs(stg.zoom - stg.zoomTarget) > 0.0005) {
      stg.shift = damp(stg.shift, stg.shiftTarget, 7, dt);
      stg.lift = damp(stg.lift, stg.liftTarget, 7, dt);
      if (Math.abs(stg.lift - stg.liftTarget) <= 0.3) stg.lift = stg.liftTarget;
      stg.zoom = damp(stg.zoom, stg.zoomTarget, 7, dt);
      if (Math.abs(stg.shift - stg.shiftTarget) <= 0.3) stg.shift = stg.shiftTarget;
      if (Math.abs(stg.zoom - stg.zoomTarget) <= 0.0005) stg.zoom = stg.zoomTarget;
      this.applyShift();
      if (!this.tween && this.tracks) {
        const { radius } = this.frame();
        this.camera.position.sub(this.controls.target).setLength(radius).add(this.controls.target);
      }
      busy = true;
    }
    if (this.controls.autoRotate) busy = true;

    // explode
    if (this.tracks && Math.abs(s.explode - s.explodeTarget) > 0.0005) {
      s.explode = damp(s.explode, s.explodeTarget, 6, dt);
      if (Math.abs(s.explode - s.explodeTarget) < 0.0006) s.explode = s.explodeTarget;
      this.setExplodeNow(ease(s.explode));
      // Pull the camera back / re-centre so the parts stay in frame.
      if (!this.tween) {
        const { radius, target } = this.frame();
        const off = this.camera.position.clone().sub(this.controls.target).setLength(radius);
        this.controls.target.copy(target);
        this.camera.position.copy(target).add(off);
      }
      busy = true;
    }
    if (this.shadow) {
      const e = ease(s.explode);
      this.shadow.position.y = this.groundY[0] + (this.groundY[1] - this.groundY[0]) * e - this.center.y - 0.3;
      this.shadow.position.x = 0;
      // Fade the floor shadow when looking from underneath.
      this.shadow.visible = this.camera.position.y > this.shadow.position.y + 4;
    }

    this.renderer.render(this.scene, this.camera);
    this.onFrame?.();

    if (busy || now < this.awakeUntil) requestAnimationFrame(this.loop);
    else this.running = false;
  }
}
