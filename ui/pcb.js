// The G305 main board, rebuilt from photos of the real one (layout: pcb-layout.js, made by
// tools/pcb_photo.mjs). Both faces are painted onto canvases (solder mask, copper, vias,
// silkscreen, pads) and the parts are real geometry on top of that.
//
// Model space, millimetres: +X nose, +Y up, +Z right-hand side. The board sits at y 6.0..7.6.

import * as THREE from "./vendor/three.module.min.js";
import { mergeGeometries } from "./vendor/addons/utils/BufferGeometryUtils.js";
import L from "./pcb-layout.js";

const Y0 = L.bottom, Y1 = L.bottom + L.thickness;
// drop repeated points (the arcs share their end points with the straight edges)
L.outline = L.outline.filter((p, i, a) => { const q = a[(i + a.length - 1) % a.length]; return Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.02; });
const PX = 26; // texture pixels per millimetre
const FONT = '"JetBrains Mono", ui-monospace, monospace';

// ------------------------------------------------------------------ colours / finishes
// [css colour, roughness, metalness, bump height 0..1]
const F = {
  mask: ["#3a3c3e", 0.5, 0, 0.3],
  pour: ["#3f4244", 0.48, 0, 0.42],
  trace: ["#474a4d", 0.44, 0, 0.55],
  via: ["#1d1e20", 0.6, 0, 0.18],
  silk: ["#e8e8e2", 0.72, 0, 0.75],
  gold: ["#e0b765", 0.26, 1, 0.5],
  tin: ["#cfd1d2", 0.3, 1, 0.55],
  copper: ["#cf8256", 0.34, 1, 0.5],
  ring: ["#d5772c", 0.42, 0.35, 0.5],
  dark: ["#262729", 0.8, 0, 0.3],
  black: ["#0e0e10", 0.7, 0, 0.1],
};

// deterministic noise, so the board looks the same every launch
let seed = 305;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

// ------------------------------------------------------------------ bounds
const xs = L.outline.map((p) => p[0]), zs = L.outline.map((p) => p[1]);
const BX0 = Math.min(...xs) - 0.4, BX1 = Math.max(...xs) + 0.4;
const BZ0 = Math.min(...zs) - 0.4, BZ1 = Math.max(...zs) + 0.4;

const cx = (b) => (b[0] + b[2]) / 2, cz = (b) => (b[1] + b[3]) / 2;
const dx = (b) => b[2] - b[0], dz = (b) => b[3] - b[1];

// ------------------------------------------------------------------ painter
// One side of the board: three canvases painted together (colour, roughness/metalness, bump).
class Side {
  constructor(top) {
    this.top = top;
    this.w = Math.ceil((BZ1 - BZ0) * PX);
    this.h = Math.ceil((BX1 - BX0) * PX);
    this.c = [0, 1, 2].map(() => Object.assign(document.createElement("canvas"), { width: this.w, height: this.h }));
    this.g = this.c.map((c) => c.getContext("2d"));
  }
  // model (x, z) -> canvas pixels, as seen from that side with the nose up
  px(x, z) { return [(this.top ? z - BZ0 : BZ1 - z) * PX, (BX1 - x) * PX]; }
  // draw in model coordinates
  model(g) { if (this.top) g.setTransform(0, -PX, PX, 0, -PX * BZ0, PX * BX1); else g.setTransform(0, -PX, -PX, 0, PX * BZ1, PX * BX1); }
  styles(f) {
    const [col, r, m, h] = f;
    const v = (n) => Math.round(Math.max(0, Math.min(1, n)) * 255);
    return [col, `rgb(0,${v(r)},${v(m)})`, `rgb(${v(h)},${v(h)},${v(h)})`];
  }
  fill(f, path) {
    const st = this.styles(f);
    this.g.forEach((g, i) => { g.save(); this.model(g); g.fillStyle = st[i]; g.fill(path, "evenodd"); g.restore(); });
  }
  stroke(f, path, w) {
    const st = this.styles(f);
    this.g.forEach((g, i) => { g.save(); this.model(g); g.strokeStyle = st[i]; g.lineWidth = w; g.lineCap = "round"; g.lineJoin = "round"; g.stroke(path); g.restore(); });
  }
  rect(f, b) { const p = new Path2D(); p.rect(b[0], b[1], b[2] - b[0], b[3] - b[1]); this.fill(f, p); }
  box(f, b, w = 0.12) { const p = new Path2D(); p.rect(b[0], b[1], b[2] - b[0], b[3] - b[1]); this.stroke(f, p, w); }
  circle(f, x, z, r) { const p = new Path2D(); p.arc(x, z, r, 0, Math.PI * 2); this.fill(f, p); }
  ringStroke(f, x, z, r, w) { const p = new Path2D(); p.arc(x, z, r, 0, Math.PI * 2); this.stroke(f, p, w); }
  // upright text (as read from this side, nose up); rot in degrees, counter-clockwise
  text(f, s, x, z, h, rot = 0, align = "center") {
    const st = this.styles(f);
    const [u, v] = this.px(x, z);
    this.g.forEach((g, i) => {
      g.save();
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.translate(u, v);
      g.rotate((-rot * Math.PI) / 180);
      g.font = `600 ${h * PX * 1.32}px ${FONT}`;
      g.textAlign = align; g.textBaseline = "middle";
      g.fillStyle = st[i];
      g.fillText(s, 0, 0);
      g.restore();
    });
  }
  textures() {
    const [col, mr, bump] = this.c.map((c) => {
      const t = new THREE.CanvasTexture(c);
      t.anisotropy = 8;
      return t;
    });
    col.colorSpace = THREE.SRGBColorSpace;
    return { col, mr, bump };
  }
}

const outlinePath = () => {
  const p = new Path2D();
  L.outline.forEach(([x, z], i) => (i ? p.lineTo(x, z) : p.moveTo(x, z)));
  p.closePath();
  return p;
};

// keep-out boxes: vias and procedural traces stay clear of parts, pads and holes
function keepouts(top) {
  const k = [];
  const add = (b, m = 0.5) => k.push([b[0] - m, b[1] - m, b[2] + m, b[3] + m]);
  for (const p of top ? L.topParts : L.bottomParts) add(p.box, 0.35);
  for (const h of L.holes) add([h.at[0] - h.r, h.at[1] - h.r, h.at[0] + h.r, h.at[1] + h.r], 0.8);
  for (const h of L.plated) add([h.at[0] - h.ring, h.at[1] - h.ring, h.at[0] + h.ring, h.at[1] + h.ring], 0.4);
  add(bboxOf(L.wheelWindow), 0.8);
  add(L.sensor.ring, top ? -99 : 0.5);
  if (top) { add(L.topMarks.sw6, 0); for (const l of L.topLabels) add([l.at[0] - l.h * 0.6, l.at[1] - l.t.length * l.h * 0.4, l.at[0] + l.h * 0.6, l.at[1] + l.t.length * l.h * 0.4], 0.1); }
  else { for (const j of L.joints) add([j.at[0] - j.r, j.at[1] - j.r, j.at[0] + j.r, j.at[1] + j.r], 0.5); for (const s of L.screwHeads) add([s[0] - 2, s[1] - 2, s[0] + 2, s[1] + 2], 0); add(L.zeroZero, 0.3); for (const b of L.bottomSilkBoxes) add(b, 0.1); }
  return k;
}
function bboxOf(pts) {
  const x = pts.map((p) => p[0]), z = pts.map((p) => p[1]);
  return [Math.min(...x), Math.min(...z), Math.max(...x), Math.max(...z)];
}
const inside = (b, x, z) => x > b[0] && x < b[2] && z > b[1] && z < b[3];

// point-in-outline with an inset margin (sampled)
function onBoard(x, z, margin) {
  let c = false;
  const o = L.outline;
  for (let i = 0, j = o.length - 1; i < o.length; j = i++) {
    const [xi, zi] = o[i], [xj, zj] = o[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) c = !c;
  }
  if (!c) return false;
  for (let i = 0, j = o.length - 1; i < o.length; j = i++) {
    const [ax, az] = o[j], [bx, bz] = o[i];
    const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (z - az) * (bz - az)) / ((bx - ax) ** 2 + (bz - az) ** 2 || 1)));
    if (Math.hypot(x - (ax + t * (bx - ax)), z - (az + t * (bz - az))) < margin) return false;
  }
  return true;
}

// footprint pads for a part, drawn under it
function partPads(S, p) {
  const b = p.box, x = cx(b), z = cz(b);
  const along = p.rot === 90 ? "x" : dx(b) > dz(b) ? "x" : "z"; // long axis
  const pad = (px, pz, w, d) => S.rect(F.tin, [px - w / 2, pz - d / 2, px + w / 2, pz + d / 2]);
  const two = (len, w, d) => {
    if (along === "x") { pad(x - len / 2, z, w, d); pad(x + len / 2, z, w, d); }
    else { pad(x, z - len / 2, d, w); pad(x, z + len / 2, d, w); }
  };
  switch (p.kind) {
    case "r0402": case "c0402": two(0.95, 0.55, 0.62); break;
    case "c0805": two(1.9, 0.95, 1.35); break;
    case "ind": two(Math.max(dx(b), dz(b)) * 0.78, 1.2, Math.min(dx(b), dz(b)) * 0.85); break;
    case "ant": two(Math.max(dx(b), dz(b)) * 0.8, 0.8, Math.min(dx(b), dz(b)) * 1.05); break;
    case "sot23": case "sot236": {
      const n = p.kind === "sot23" ? [2, 1] : [3, 3];
      const long = along === "x" ? "z" : "x"; // legs come out across the long axis... of the body
      // body long axis is the box's long side; legs exit on the two long sides
      const L0 = Math.max(dx(b), dz(b)), W0 = Math.min(dx(b), dz(b));
      const lx = along === "x"; // body long along x -> legs exit at +-z
      for (let side = 0; side < 2; side++) {
        const cnt = n[side];
        for (let i = 0; i < cnt; i++) {
          const t = cnt === 1 ? 0 : (i / (cnt - 1) - 0.5) * Math.min(L0 * 0.7, 1.9);
          const off = (side ? 1 : -1) * (W0 / 2 + 0.25);
          if (lx) pad(x + t, z + off, 0.55, 0.75); else pad(x + off, z + t, 0.75, 0.55);
        }
      }
      void long;
      break;
    }
    case "qfn": {
      const s = Math.min(dx(b), dz(b)) * 0.92, n = 10;
      for (let i = 0; i < n; i++) {
        const t = (i / (n - 1) - 0.5) * s * 0.78;
        pad(x - s / 2, z + t, 0.7, 0.28); pad(x + s / 2, z + t, 0.7, 0.28);
        pad(x + t, z - s / 2, 0.28, 0.7); pad(x + t, z + s / 2, 0.28, 0.7);
      }
      break;
    }
    case "xtal": { const w = dx(b), d = dz(b); for (const sx of [-1, 1]) for (const sz of [-1, 1]) pad(x + sx * w * 0.3, z + sz * d * 0.3, w * 0.35, d * 0.32); break; }
    case "sw7": { for (const sz of [-1, 1]) for (const sx of [-1, 1]) pad(x + sx * dx(b) * 0.38, z + sz * dz(b) * 0.47, 1.0, 0.9); for (const t of [-1, 0, 1]) pad(x - dx(b) * 0.45, z + t * 1.7, 0.7, 0.9); break; }
    case "jst4": { for (let i = 0; i < 4; i++) pad(b[2] - 0.6 - i * 1.0 - 0.9, b[3] + 0.5, 0.6, 1.4); pad(b[0] - 0.4, cz(b), 1.4, 1.0); pad(b[2] + 0.4, cz(b), 1.4, 1.0); break; }
    case "jst2": case "jstside": break;
    case "led": two(0.9, 0.5, 0.7); break;
  }
}

// a few hand-routed looking traces: 45-degree doglegs from part pads toward a via
function traces(S, top, ko) {
  const tries = top ? 220 : 300;
  const parts = (top ? L.topParts : L.bottomParts).filter((p) => !["hero", "foam", "jst2", "jstside"].includes(p.kind));
  const segFree = (x0, z0, x1, z1) => {
    const n = Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 0.4) + 1;
    for (let i = 1; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n, z = z0 + ((z1 - z0) * i) / n;
      if (!onBoard(x, z, 0.7)) return false;
      for (const b of ko) if (inside(b, x, z)) return false;
    }
    return true;
  };
  const vias = [];
  for (let t = 0; t < tries; t++) {
    const p = parts[Math.floor(rnd() * parts.length)];
    const b = p.box;
    // start just outside the part's footprint
    const sideK = Math.floor(rnd() * 4);
    let x = sideK < 2 ? (sideK ? b[2] + 0.45 : b[0] - 0.45) : cx(b) + (rnd() - 0.5) * dx(b) * 0.6;
    let z = sideK >= 2 ? (sideK === 3 ? b[3] + 0.45 : b[1] - 0.45) : cz(b) + (rnd() - 0.5) * dz(b) * 0.6;
    const path = new Path2D();
    path.moveTo(x, z);
    let ok = true, legs = 1 + Math.floor(rnd() * 3);
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [0.7071, 0.7071], [-0.7071, 0.7071], [0.7071, -0.7071], [-0.7071, -0.7071]];
    let d = dirs[sideK];
    for (let l = 0; l < legs && ok; l++) {
      const len = 1.2 + rnd() * (top ? 6 : 9);
      const nx = x + d[0] * len, nz = z + d[1] * len;
      if (!segFree(x, z, nx, nz)) { ok = l > 0; break; }
      path.lineTo(nx, nz); x = nx; z = nz;
      // turn by 45 degrees
      const i = dirs.indexOf(d);
      const turn = [[4, 6], [5, 7], [4, 5], [6, 7], [0, 2], [1, 2], [0, 3], [1, 3]][i];
      d = dirs[turn[Math.floor(rnd() * 2)]];
    }
    if (!ok) continue;
    S.stroke(F.trace, path, top ? 0.16 : 0.2);
    vias.push([x, z]);
  }
  // long buses: a few parallel runs, like the ones fanning out of the sensor
  const buses = top
    ? [[[4.5, 7.2], [-3.5, 7.2], [-6.5, 10.2], [-6.5, 12.5]], [[26.5, 10.5], [26.5, 13.8], [20.5, 19.8]]]
    : [[[4.2, -1.5], [0.8, -4.9], [0.8, -9.6]], [[3.8, 5.6], [-1.8, 11.2], [-9.2, 11.2]], [[25.6, -7.6], [17.5, -7.6], [13.9, -11.2]]];
  for (const pts of buses) {
    for (let k = 0; k < (top ? 3 : 6); k++) {
      const off = k * 0.38;
      const p = new Path2D();
      pts.forEach(([x, z], i) => (i ? p.lineTo(x - off * 0.7, z + off * 0.7) : p.moveTo(x - off * 0.7, z + off * 0.7)));
      S.stroke(F.trace, p, 0.15);
    }
  }
  return vias;
}

function paintSide(top) {
  const S = new Side(top);
  // background: off-board stays transparent black (never seen: the geometry is cut to the outline)
  const ol = outlinePath();
  S.fill(F.mask, ol);
  const ko = keepouts(top);
  // mottled pour: big soft blobs a touch lighter than bare mask
  for (let i = 0; i < 26; i++) {
    const x = BX0 + rnd() * (BX1 - BX0), z = BZ0 + rnd() * (BZ1 - BZ0), r = 3 + rnd() * 7;
    const p = new Path2D(); p.arc(x, z, r, 0, Math.PI * 2);
    S.g.forEach((g, k) => { g.save(); S.model(g); g.clip(ol); g.globalAlpha = 0.35; g.fillStyle = S.styles(F.pour)[k]; g.fill(p); g.restore(); });
  }

  const vias = traces(S, top, ko);

  // stitching vias over the whole board (much denser on the bottom, as in the photo)
  const step = top ? 2.1 : 2.3, rv = top ? 0.13 : 0.24;
  for (let x = BX0 + 1; x < BX1; x += step) for (let z = BZ0 + 1; z < BZ1; z += step) {
    if (rnd() < (top ? 0.45 : 0.18)) continue;
    const vx = x + (rnd() - 0.5) * step * 0.8, vz = z + (rnd() - 0.5) * step * 0.8;
    if (!onBoard(vx, vz, 0.8) || ko.some((b) => inside(b, vx, vz))) continue;
    S.circle(F.via, vx, vz, rv);
  }
  for (const [x, z] of vias) if (onBoard(x, z, 0.6)) { S.circle(F.trace, x, z, 0.3); S.circle(F.via, x, z, 0.14); }

  // pads under parts
  for (const p of top ? L.topParts : L.bottomParts) partPads(S, p);

  // plated holes: tin ring both sides
  for (const h of L.plated) { S.circle(F.tin, h.at[0], h.at[1], h.ring); S.circle(h.green ? ["#1f5f35", 0.5, 0, 0] : F.black, h.at[0], h.at[1], h.r); }
  return S;
}

function paintTop() {
  const S = paintSide(true);
  const T = L.topMarks;
  // SW6 (DPI button) footprint
  S.box(F.silk, T.sw6, 0.14);
  { // the real board has SW6 removed: scraped mask with copper showing through
    const r = T.sw6Scrape;
    for (let i = 0; i < 70; i++) {
      const x = r[0] + rnd() * dx(r), z = r[1] + rnd() * dz(r), p = new Path2D();
      p.ellipse(x, z, 0.12 + rnd() * 0.35, 0.08 + rnd() * 0.22, rnd() * Math.PI, 0, Math.PI * 2);
      S.fill(F.copper, p);
    }
  }
  for (const p of L.topPads) {
    const f = F[p.kind];
    if (p.box) S.rect(f, p.box); else S.circle(f, p.at[0], p.at[1], p.r);
  }
  // HERO module pads, gold, peeking out around the module
  const hb = L.topParts.find((p) => p.kind === "hero").box;
  const gpad = (x, z, w, d) => S.rect(F.gold, [x - w / 2, z - d / 2, x + w / 2, z + d / 2]);
  for (let i = 0; i < 6; i++) gpad(hb[2] + 0.1, hb[1] + dz(hb) * (0.25 + i * 0.105), 1.6, 0.72);
  for (const [n, a, b2] of [[4, 0.3, 0.6], [4, 0.66, 0.95]]) for (let i = 0; i < n; i++) gpad(hb[0] + dx(hb) * (a + ((b2 - a) * i) / (n - 1)), hb[1] - 0.05, 0.72, 1.5);
  for (const [n, a, b2] of [[7, 0.5, 0.95], [4, 0.08, 0.32]]) for (let i = 0; i < n; i++) gpad(hb[0] + dx(hb) * (a + ((b2 - a) * i) / (n - 1)), hb[3] + 0.05, 0.72, 1.5);

  // silk: rings around the frame-screw holes and the screw notch, the U round the rear slot
  for (const h of L.holes) if (h.topRing) S.ringStroke(F.silk, h.at[0], h.at[1], h.topRing, 0.42);
  {
    const p = new Path2D(); const [x, z] = T.notchRing.at;
    p.arc(x, z - 0.4, 2.6, -Math.PI / 2 - 0.15, Math.PI / 2 + 0.15, false); S.stroke(F.silk, p, 0.5);
  }
  {
    const [x, z] = T.slot.at; const p = new Path2D();
    p.moveTo(L.outline.find((q) => q[0] < -26)[0] + 0.3, z - 2.45); p.lineTo(x, z - 2.45);
    p.arc(x, z, 2.45, -Math.PI / 2, Math.PI / 2, false); p.lineTo(-26.7, z + 2.45);
    S.stroke(F.silk, p, 0.62);
  }
  { const p = new Path2D(); T.leftBracket.forEach(([x, z], i) => (i ? p.lineTo(x, z) : p.moveTo(x, z))); S.stroke(F.silk, p, 0.16); }
  // part outlines (courtyards) for the small parts, like the photo
  for (const p of L.topParts) {
    if (["r0402", "c0402"].includes(p.kind)) S.box(F.silk, [p.box[0] - 0.1, p.box[1] - 0.1, p.box[2] + 0.1, p.box[3] + 0.1], 0.1);
    if (["c0805", "sot236", "ind"].includes(p.kind)) S.box(F.silk, [p.box[0] - 0.25, p.box[1] - 0.25, p.box[2] + 0.25, p.box[3] + 0.25], 0.12);
  }
  // J1 marker triangle
  { const [x, z] = T.triangleJ1; const p = new Path2D(); p.moveTo(x + 0.45, z - 0.45); p.lineTo(x + 0.45, z + 0.45); p.lineTo(x - 0.25, z); p.closePath(); S.fill(F.silk, p); }
  // APEX + UL marks
  S.ringStroke(F.silk, T.apex.at[0], T.apex.at[1], T.apex.r, 0.12);
  S.text(F.silk, "APEX", T.apex.at[0], T.apex.at[1], T.apex.r * 0.55);
  for (let i = 0; i < 3; i++) { const p = new Path2D(); p.moveTo(T.apex.at[0] + 0.6 - i * 0.35, T.apex.at[1] + 1.6); p.lineTo(T.apex.at[0] + 0.6 - i * 0.35, T.apex.at[1] + 3.0); S.stroke(F.silk, p, 0.12); }
  // Logitech G: a thick arc open at the upper right, with the inner bar and its drop
  {
    const [x, z] = T.logo.at, R = T.logo.size * 0.36, w = T.logo.size * 0.2;
    // viewer angle phi (0 = right, CCW) maps to canvas angle 90 - phi on this face
    const th = (phi) => ((90 - phi) * Math.PI) / 180;
    const p = new Path2D();
    p.arc(x, z, R, th(55), th(300), true);
    S.stroke(F.silk, p, w);
    const q = new Path2D();
    q.rect(x - w / 2, z, w, R + w / 2); // bar from the centre to the right
    q.rect(x - R - w / 2, z + R - w / 2, R + w / 2, w); // and down the right side
    S.fill(F.silk, q);
  }
  S.circle(F.silk, T.dot.at[0], T.dot.at[1], T.dot.r);
  for (const l of L.topLabels) S.text(F.silk, l.t, l.at[0], l.at[1], l.h, l.rot, /^(210|Rev|M-R|E318|K219)/.test(l.t) ? "left" : "center");
  return S;
}

function paintBottom() {
  const S = paintSide(false);
  // sensor window: orange copper ring round the hole
  { const p = new Path2D(); const r = L.sensor.ring, h = L.sensor.hole;
    p.rect(r[0], r[1], dx(r), dz(r)); p.rect(h[0], h[1], dx(h), dz(h)); S.fill(F.ring, p); }
  for (const b of L.darkPads) S.rect(F.dark, b);
  for (const b of L.squarePads) S.rect(F.tin, b);
  for (const b of L.bottomSilkBoxes) S.box(F.silk, b, 0.11);
  for (const p of L.bottomParts) if (["r0402", "c0402", "sot23"].includes(p.kind)) S.box(F.silk, [p.box[0] - 0.12, p.box[1] - 0.12, p.box[2] + 0.12, p.box[3] + 0.12], 0.09);
  // "00" box
  S.rect(F.silk, L.zeroZero);
  S.text(F.mask, "00", cx(L.zeroZero), cz(L.zeroZero), dx(L.zeroZero) * 0.62);
  for (const l of L.bottomLabels) S.text(F.silk, l.t, l.at[0], l.at[1], l.h, l.rot);
  // the board's antenna edge: a thin silk rail just inside the nose (visible in the photo)
  { const p = new Path2D(); const o = L.outline; p.moveTo(o[0][0] - 1.2, o[0][1] - 0.6); p.lineTo(o[1][0] - 1.2, o[1][1] + 0.6); S.stroke(F.trace, p, 0.25); }
  return S;
}

// ------------------------------------------------------------------ geometry helpers
const mat = (o) => new THREE.MeshStandardMaterial(o);
const M = {
  edge: mat({ color: 0x34322d, roughness: 0.75 }),
  body: mat({ color: 0x141517, roughness: 0.55 }),
  gloss: mat({ color: 0x101113, roughness: 0.32 }),
  tin: mat({ color: 0xd0d2d3, roughness: 0.3, metalness: 1 }),
  cap: mat({ color: 0xa88f6c, roughness: 0.6 }),
  ind: mat({ color: 0x2c2d30, roughness: 0.72 }),
  cream: mat({ color: 0xede5d1, roughness: 0.62 }),
  white: mat({ color: 0xf3f3f0, roughness: 0.5 }),
  blue: mat({ color: 0x2d63c8, roughness: 0.4 }),
  can: mat({ color: 0xd8d9da, roughness: 0.22, metalness: 1 }),
  ceramic: mat({ color: 0xe9e3d6, roughness: 0.7 }),
  foam: mat({ color: 0x111112, roughness: 0.96 }),
  red: mat({ color: 0xc8231d, roughness: 0.5 }),
  wire: mat({ color: 0x18181a, roughness: 0.5 }),
  hole: mat({ color: 0x0c0c0d, roughness: 0.9 }),
};

class Bucket {
  constructor() { this.m = new Map(); }
  add(material, geo) { if (!this.m.has(material)) this.m.set(material, []); this.m.get(material).push(geo.index ? geo.toNonIndexed() : geo); }
  // axis-aligned box: x0..x1, y0..y1, z0..z1
  box(material, x0, y0, z0, x1, y1, z1) {
    const g = new THREE.BoxGeometry(Math.abs(x1 - x0), Math.abs(y1 - y0), Math.abs(z1 - z0));
    g.translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    this.add(material, g);
  }
  cyl(material, x, y0, z, r, y1, seg = 24) {
    const g = new THREE.CylinderGeometry(r, r, Math.abs(y1 - y0), seg);
    g.translate(x, (y0 + y1) / 2, z);
    this.add(material, g);
  }
  dome(material, x, y, z, r, h, down) {
    const g = new THREE.SphereGeometry(1, 20, 8, 0, Math.PI * 2, 0, Math.PI / 2);
    g.scale(r, h, r);
    if (down) g.rotateX(Math.PI);
    g.translate(x, y, z);
    this.add(material, g);
  }
  meshes() {
    const out = [];
    for (const [material, geos] of this.m) {
      const mesh = new THREE.Mesh(mergeGeometries(geos), material);
      out.push(mesh);
    }
    return out;
  }
}

// a part on either face: base = board face y, dir = +1 (top) or -1 (bottom)
function addPart(B, p, top) {
  const b = p.box, x = cx(b), z = cz(b);
  const base = top ? Y1 : Y0, s = top ? 1 : -1;
  const Y = (h) => base + s * h;
  const box = (m, x0, z0, x1, z1, h0, h1) => B.box(m, x0, Y(h0), z0, x1, Y(h1), z1);
  const alongX = p.rot === 90 || dx(b) > dz(b);
  // two-terminal chip: body + end caps, centred, standard size
  const chip = (len, wid, h, bodyMat) => {
    const e = Math.min(0.22, len * 0.22);
    if (alongX) {
      box(bodyMat, x - len / 2 + e, z - wid / 2, x + len / 2 - e, z + wid / 2, 0, h);
      box(M.tin, x - len / 2, z - wid / 2, x - len / 2 + e, z + wid / 2, 0, h);
      box(M.tin, x + len / 2 - e, z - wid / 2, x + len / 2, z + wid / 2, 0, h);
    } else {
      box(bodyMat, x - wid / 2, z - len / 2 + e, x + wid / 2, z + len / 2 - e, 0, h);
      box(M.tin, x - wid / 2, z - len / 2, x + wid / 2, z - len / 2 + e, 0, h);
      box(M.tin, x - wid / 2, z + len / 2 - e, x + wid / 2, z + len / 2, 0, h);
    }
  };
  switch (p.kind) {
    case "r0402": chip(1.0, 0.5, 0.33, p.kind2 === "diode" ? M.gloss : M.body); break;
    case "c0402": chip(1.0, 0.5, 0.45, M.cap); break;
    case "c0805": chip(2.0, 1.25, 0.75, M.cap); break;
    case "led": chip(0.9, 0.55, 0.4, M.white); break;
    case "ant": {
      const len = Math.max(dx(b), dz(b)) * 0.92, wid = Math.min(dx(b), dz(b)) * 0.95;
      chip(len, wid, 1.0, M.blue); break;
    }
    case "ind": {
      const w = dx(b) * 0.86, d = dz(b) * 0.86, h = top ? 1.0 : 1.2;
      box(M.ind, x - w / 2, z - d / 2, x + w / 2, z + d / 2, 0, h);
      const t = 0.5;
      if (dz(b) >= dx(b) * 0.7) { box(M.tin, x - w / 2 - 0.05, z - d / 2 - 0.05, x - w / 2 + 0.05 + t * 0.2, z + d / 2 + 0.05, 0, h * 0.6); }
      // terminals on the ends along z
      box(M.tin, x - w * 0.4, z - d / 2 - 0.12, x + w * 0.4, z - d / 2 + 0.35, 0, h * 0.55);
      box(M.tin, x - w * 0.4, z + d / 2 - 0.35, x + w * 0.4, z + d / 2 + 0.12, 0, h * 0.55);
      break;
    }
    case "sot23": case "sot236": {
      const L0 = Math.min(2.9, Math.max(dx(b), dz(b)) * 0.95), W0 = Math.min(1.6, Math.min(dx(b), dz(b)) * 0.95);
      const lx = alongX;
      if (lx) box(M.body, x - L0 / 2, z - W0 / 2, x + L0 / 2, z + W0 / 2, 0.1, 1.0);
      else box(M.body, x - W0 / 2, z - L0 / 2, x + W0 / 2, z + L0 / 2, 0.1, 1.0);
      const n = p.kind === "sot23" ? [2, 1] : [3, 3];
      for (let side = 0; side < 2; side++) for (let i = 0; i < n[side]; i++) {
        const t = n[side] === 1 ? 0 : (i / (n[side] - 1) - 0.5) * Math.min(L0 * 0.7, 1.9);
        const o0 = (side ? 1 : -1) * (W0 / 2), o1 = (side ? 1 : -1) * (W0 / 2 + 0.5);
        if (lx) box(M.tin, x + t - 0.2, z + Math.min(o0, o1), x + t + 0.2, z + Math.max(o0, o1), 0, 0.35);
        else box(M.tin, x + Math.min(o0, o1), z + t - 0.2, x + Math.max(o0, o1), z + t + 0.2, 0, 0.35);
      }
      break;
    }
    case "qfn": {
      const sx = dx(b) * 0.9, sz = dz(b) * 0.9;
      box(M.gloss, x - sx / 2, z - sz / 2, x + sx / 2, z + sz / 2, 0, 0.85);
      B.cyl(M.body, x + sx * 0.36, Y(0.86), z - sz * 0.36, 0.28, Y(0.84));
      break;
    }
    case "xtal": {
      box(M.ceramic, b[0], b[1], b[2], b[3], 0, 0.3);
      box(M.can, b[0] + 0.15, b[1] + 0.15, b[2] - 0.15, b[3] - 0.15, 0.3, 0.75);
      break;
    }
    case "sw7": {
      // slide switch: metal body, black knob sticking out toward the nose
      const bx0 = b[0] + dx(b) * 0.1, bx1 = b[2] - dx(b) * 0.25;
      box(M.can, bx0, b[1] + 0.5, bx1, b[3] - 0.5, 0, 1.4);
      box(M.body, b[2] - dx(b) * 0.25, z - 0.9, b[2] + 0.2, z + 0.1, 0.35, 1.25);
      for (const sz of [-1, 1]) box(M.tin, bx0 + 0.3, z + sz * (dz(b) / 2 - 0.6) - 0.45, bx0 + 1.2, z + sz * (dz(b) / 2 - 0.6) + 0.45, 0, 0.5);
      break;
    }
    case "jst4": {
      // JST SH side-entry, wire opening toward -Z (the board edge)
      box(M.cream, b[0], b[1], b[2], b[3], 0, 3.0);
      box(M.hole, b[0] + 0.5, b[1] - 0.02, b[2] - 0.5, b[1] + 0.4, 0.5, 2.5);
      for (let i = 0; i < 4; i++) { const px = b[0] + 0.9 + i * ((dx(b) - 1.8) / 3); box(M.tin, px - 0.15, b[3], px + 0.15, b[3] + 0.9, 0, 0.25); }
      break;
    }
    case "jst2": {
      box(M.cream, b[0] + 0.6, b[1] + 0.8, b[2], b[3] - 0.8, 0, 4.2);
      box(M.hole, b[0] + 1.2, b[1] + 1.6, b[2] - 1.4, cz(b) - 0.15, 3.8, 4.25);
      box(M.hole, b[0] + 1.2, cz(b) + 0.15, b[2] - 1.4, b[3] - 1.6, 3.8, 4.25);
      // the battery leads plugged into it
      B.cyl(M.red, cx(b) - 0.3, Y(4.2), cz(b) - 0.9, 0.42, Y(7.4), 10);
      B.cyl(M.wire, cx(b) - 0.3, Y(4.2), cz(b) + 0.9, 0.42, Y(7.4), 10);
      break;
    }
    case "jstside": box(M.cream, b[0] + 0.2, b[1] + 0.1, b[2] - 0.2, b[3], 0, 2.4); break;
    case "foam": {
      const w = p.window, h = 0.75;
      box(M.foam, b[0], b[1], b[2], w[1], 0, h);
      box(M.foam, b[0], w[3], b[2], b[3], 0, h);
      box(M.foam, b[0], w[1], w[0], w[3], 0, h);
      box(M.foam, w[2], w[1], b[2], w[3], 0, h);
      break;
    }
    case "hero": break; // built separately (textured)
  }
}

// ------------------------------------------------------------------ HERO module
function heroModule(b) {
  const W = dz(b), H = dx(b), S = 60; // px per mm for its own little texture
  const c = Object.assign(document.createElement("canvas"), { width: Math.ceil(W * S), height: Math.ceil(H * S) });
  const g = c.getContext("2d");
  const u = (zz) => (zz - b[1]) * S, v = (xx) => (b[2] - xx) * S;
  g.fillStyle = "#141416"; g.fillRect(0, 0, c.width, c.height);
  // white label with a data matrix
  const lx0 = u(b[1] + W * 0.12), lx1 = u(b[1] + W * 0.86), ly0 = v(b[2] - H * 0.27), ly1 = v(b[2] - H * 0.77);
  g.fillStyle = "#ecebe6";
  g.beginPath(); g.roundRect(lx0, ly0, lx1 - lx0, ly1 - ly0, 0.6 * S); g.fill();
  const qs = (ly1 - ly0) * 0.8, q0x = lx0 + (lx1 - lx0) * 0.32, q0y = ly0 + (ly1 - ly0) * 0.1, n = 18, cell = qs / n;
  g.fillStyle = "#111";
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const edge = i === n - 1 || j === 0 ? true : (i === 0 || j === n - 1) ? (i + j) % 2 === 0 : rnd() < 0.5;
    if (edge) g.fillRect(q0x + j * cell, q0y + i * cell, cell + 0.5, cell + 0.5);
  }
  g.save(); g.translate(lx0 + (lx1 - lx0) * 0.16, (ly0 + ly1) / 2); g.rotate(-Math.PI / 2);
  g.font = `600 ${0.95 * S}px ${FONT}`; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText("EA1529", 0, 0); g.restore();
  // print on the module
  g.fillStyle = "#d9d9d4"; g.textAlign = "center"; g.textBaseline = "middle";
  g.font = `600 ${0.9 * S}px ${FONT}`; g.fillText("2524", u(b[1] + W * 0.55), v(b[2] - H * 0.12));
  g.fillText("C09  027", u(b[1] + W * 0.58), v(b[2] - H * 0.19));
  g.font = `700 ${1.5 * S}px ${FONT}`; g.fillText("HERO", u(b[1] + W * 0.5), v(b[2] - H * 0.255));
  g.font = `600 ${1.05 * S}px ${FONT}`; g.fillText("210-002660", u(b[1] + W * 0.5), v(b[2] - H * 0.92));
  g.font = `600 ${0.8 * S}px ${FONT}`; g.fillText("A", u(b[1] + W * 0.25), v(b[2] - H * 0.84)); g.fillText("C", u(b[1] + W * 0.77), v(b[2] - H * 0.84));
  g.save(); g.translate(u(b[1] + W * 0.13), v(b[2] - H * 0.84)); g.rotate(-Math.PI / 2); g.font = `600 ${0.7 * S}px ${FONT}`; g.fillText("E243", 0, 0); g.restore();
  // pin-1 dimple
  g.fillStyle = "#050506"; g.beginPath(); g.arc(u(b[1] + W * 0.2), v(b[2] - H * 0.15), 0.45 * S, 0, Math.PI * 2); g.fill();
  // the little LED on the module (green die in a white package)
  g.fillStyle = "#e9e6dc"; g.fillRect(u(b[1] + W * 0.36), v(b[2] - H * 0.8), (W * 0.3) * S, (H * 0.11) * S);
  g.fillStyle = "#3ecf6a"; g.fillRect(u(b[1] + W * 0.46), v(b[2] - H * 0.83), (W * 0.1) * S, (H * 0.05) * S);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  const top = mat({ color: 0xffffff, map: t, roughness: 0.42 });
  const geo = new THREE.BoxGeometry(H, 0.85, W);
  // the box's +Y face uv runs u along +x and v along -z: rotate the face uvs to our canvas layout
  const uv = geo.attributes.uv, pos = geo.attributes.position, nor = geo.attributes.normal;
  for (let i = 0; i < uv.count; i++) {
    if (nor.getY(i) > 0.5) uv.setXY(i, (pos.getZ(i) + W / 2) / W, (pos.getX(i) + H / 2) / H);
  }
  const mesh = new THREE.Mesh(geo, [M.body, M.body, top, M.body, M.body, M.body]);
  mesh.position.set(cx(b), Y1 + 0.425, cz(b));
  return mesh;
}

// ------------------------------------------------------------------ the board
export function buildBoard({ screwMaterial } = {}) {
  const group = new THREE.Group();
  group.name = "G305_board";

  // substrate with every real cut-out
  const shape = new THREE.Shape(L.outline.map(([x, z]) => new THREE.Vector2(x, -z)));
  const hole = (pts) => shape.holes.push(new THREE.Path(pts.map(([x, z]) => new THREE.Vector2(x, -z))));
  hole([...L.wheelWindow].reverse());
  { const h = L.sensor.hole; hole([[h[0], h[1]], [h[2], h[1]], [h[2], h[3]], [h[0], h[3]]].reverse()); }
  const circ = (x, z, r, n = 28) => { const p = new THREE.Path(); p.absarc(x, -z, r, 0, Math.PI * 2, true); shape.holes.push(p); };
  for (const h of L.holes) circ(h.at[0], h.at[1], h.r);
  for (const h of L.plated) circ(h.at[0], h.at[1], h.r, 16);

  const edgeGeo = new THREE.ExtrudeGeometry(shape, { depth: L.thickness, bevelEnabled: false, curveSegments: 24 });
  edgeGeo.rotateX(-Math.PI / 2); // shape (x, -z) -> model (x, z); extrudes up
  edgeGeo.translate(0, Y0, 0);
  // keep only the side walls from the extrusion; the faces get their own textured meshes
  const sides = new THREE.Mesh(edgeGeo, [new THREE.MeshBasicMaterial({ visible: false }), M.edge]);
  group.add(sides);

  const faceGeo = (y, top) => {
    const g = new THREE.ShapeGeometry(shape, 24);
    g.rotateX(-Math.PI / 2);
    if (!top) { g.scale(1, 1, 1); }
    g.translate(0, y, 0);
    const pos = g.attributes.position, uv = g.attributes.uv;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), z = pos.getZ(i);
      uv.setXY(i, top ? (z - BZ0) / (BZ1 - BZ0) : (BZ1 - z) / (BZ1 - BZ0), (x - BX0) / (BX1 - BX0));
    }
    if (!top) { // flip winding so the bottom face points down
      const idx = g.index.array;
      for (let i = 0; i < idx.length; i += 3) { const t = idx[i + 1]; idx[i + 1] = idx[i + 2]; idx[i + 2] = t; }
      for (let i = 0; i < pos.count; i++) g.attributes.normal.setY(i, -1);
    }
    return g;
  };
  for (const top of [true, false]) {
    const S = top ? paintTop() : paintBottom();
    const t = S.textures();
    const m = mat({ map: t.col, roughnessMap: t.mr, metalnessMap: t.mr, roughness: 1, metalness: 1, bumpMap: t.bump, bumpScale: 0.035 });
    const face = new THREE.Mesh(faceGeo(top ? Y1 : Y0, top), m);
    face.name = top ? "pcb_top" : "pcb_bottom";
    group.add(face);
  }

  // parts
  const B = new Bucket();
  for (const p of L.topParts) addPart(B, p, true);
  for (const p of L.bottomParts) addPart(B, p, false);

  // THT solder joints, screw heads, the white wheel-yoke clip, the lens
  for (const j of L.joints) B.dome(j.clear ? M.can : M.tin, j.at[0], Y0, j.at[1], j.r, j.clear ? 0.7 : 0.5, true);
  const heads = new Bucket();
  for (const [x, z] of L.screwHeads) {
    heads.cyl(screwMaterial || M.body, x, Y0, z, 1.65, Y0 - 0.9, 28);
    heads.box(M.hole, x - 1.05, Y0 - 0.94, z - 0.2, x + 1.05, Y0 - 0.6, z + 0.2);
    heads.box(M.hole, x - 0.2, Y0 - 0.94, z - 1.05, x + 0.2, Y0 - 0.6, z + 1.05);
  }
  const yc = L.yokeClip;
  for (const k of ["bar", "top", "bottom"]) { const b = yc[k]; B.box(M.white, b[0], Y0, b[1], b[2], Y0 - 0.9, b[3]); }

  for (const mesh of [...B.meshes(), ...heads.meshes()]) group.add(mesh);

  // sensor lens: clear moulded plastic in the window. A transmission material shows only
  // black here (nothing bright behind it), so it is a frosted see-through tint instead.
  const lens = new THREE.Group();
  const lm = new THREE.MeshPhysicalMaterial({ color: 0xc9d2d8, roughness: 0.12, metalness: 0, transparent: true, opacity: 0.42, clearcoat: 1, clearcoatRoughness: 0.05, depthWrite: false });
  const lmSolid = new THREE.MeshPhysicalMaterial({ color: 0xaab4bb, roughness: 0.2, transparent: true, opacity: 0.75, clearcoat: 1 });
  const lb = L.sensor.lens;
  const plate = new THREE.Mesh(new THREE.BoxGeometry(dx(lb), 1.0, dz(lb)), lm);
  plate.position.set(cx(lb), Y0 + 0.15, cz(lb));
  lens.add(plate);
  // the rim moulding and the light guide down the middle
  const rim = new Bucket();
  const rw = 0.55;
  rim.box(lmSolid, lb[0], Y0 - 0.45, lb[1], lb[2], Y0 + 0.3, lb[1] + rw);
  rim.box(lmSolid, lb[0], Y0 - 0.45, lb[3] - rw, lb[2], Y0 + 0.3, lb[3]);
  rim.box(lmSolid, lb[0], Y0 - 0.45, lb[1], lb[0] + rw, Y0 + 0.3, lb[3]);
  rim.box(lmSolid, lb[2] - rw, Y0 - 0.45, lb[1], lb[2], Y0 + 0.3, lb[3]);
  rim.box(lmSolid, cx(lb) + dx(lb) * 0.08, Y0 - 0.25, cz(lb) - dz(lb) * 0.28, lb[2] - 1.6, Y0 + 0.2, cz(lb) + dz(lb) * 0.28);
  for (const m of rim.meshes()) lens.add(m);
  for (const [x, z] of L.topMarks.lensDomes) {
    const d = new THREE.Mesh(new THREE.SphereGeometry(1.55, 28, 12, 0, Math.PI * 2, 0, Math.PI / 2), lmSolid);
    d.scale.set(1, 0.5, 1); d.rotation.x = Math.PI; d.position.set(x, Y0 - 0.35, z);
    lens.add(d);
  }
  group.add(lens);

  const hero = heroModule(L.topParts.find((p) => p.kind === "hero").box);
  hero.name = "hero_module";
  group.add(hero);

  // the status LED (LD3) peeks through the window in the foam pad
  const led = L.topParts.find((p) => p.kind === "led").box;
  const ledMat = mat({ color: 0xbfc8ff, roughness: 0.25, emissive: new THREE.Color("#7f95ff"), emissiveIntensity: 0 });
  const ledMesh = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.45, 0.9), ledMat);
  ledMesh.position.set(cx(led), Y1 + 0.32, cz(led));
  group.add(ledMesh);

  return { group, ledMat, dpi: L.topMarks.dpi, top: Y1 };
}
