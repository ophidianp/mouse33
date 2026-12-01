// Turns features picked off the two G305 board photos into model millimetres and writes
// ui/pcb-layout.js, which ui/pcb.js builds the board from.   node tools/pcb_photo.mjs
//
// Each photo is calibrated with a homography fitted to the five frame screws, whose model
// positions come from the printed frame (CAD). Model space: +X nose, +Z right-hand side.
//
// Pixel coordinates:
//   top photo (component side, nose up):   full-resolution pixels of the 1884x4080 shot
//   bottom photo (sensor side, nose up):   pixels of the crop at (340,1170) of the 1884x4080 shot
// Crops used while picking: F/M/R = top photo crops at y 540 / 1400 / 2250 (x offset 220);
// B = the bottom crop itself.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ------------------------------------------------------------------ calibration
const SCREWS = [[36.6, -8.1], [36.6, 6.9], [10.3, 10.9], [16.6, -12.3], [-24.9, -0.6]];
const TOP_PX = [[685, 1350], [1090, 1375], [1190, 2100], [555, 1920], [865, 3050]];
const BOT_PX = [[650, 560], [345, 565], [265, 1105], [735, 960], [512, 1840]];

function homography(src, dst) {
  // DLT with h33 = 1, least squares over all points
  const A = [], b = [];
  src.forEach(([u, v], i) => {
    const [x, y] = dst[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y);
  });
  const n = 8, M = Array.from({ length: n }, () => new Array(n + 1).fill(0));
  for (let r = 0; r < A.length; r++) for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) M[i][j] += A[r][i] * A[r][j];
    M[i][n] += A[r][i] * b[r];
  }
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let j = c; j <= n; j++) M[r][j] -= f * M[c][j]; }
  }
  const h = M.map((row, i) => row[n] / row[i]);
  return ([u, v]) => { const w = h[6] * u + h[7] * v + 1; return [(h[0] * u + h[1] * v + h[2]) / w, (h[3] * u + h[4] * v + h[5]) / w]; };
}
const Htop = homography(TOP_PX, SCREWS);
const Hbot = homography(BOT_PX, SCREWS);
const crop = { F: [220, 540], M: [220, 1400], R: [220, 2250], B: [0, 0] };
const toMM = (c, [u, v]) => {
  const [ox, oy] = crop[c];
  return (c === "B" ? Hbot : Htop)([u + ox, v + oy]);
};
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const pt = (c, p) => toMM(c, p).map(r2);
const scale = (c, p) => { const a = toMM(c, p), b = toMM(c, [p[0] + 10, p[1]]), d = toMM(c, [p[0], p[1] + 10]); return (Math.hypot(a[0] - b[0], a[1] - b[1]) + Math.hypot(a[0] - d[0], a[1] - d[1])) / 20; };
const rad = (c, p, r) => r2(r * scale(c, p));
const rect = (c, [u0, v0, u1, v1]) => {
  const q = [[u0, v0], [u1, v0], [u1, v1], [u0, v1]].map((p) => toMM(c, p));
  const xs = q.map((p) => p[0]), zs = q.map((p) => p[1]);
  return [r2(Math.min(...xs)), r2(Math.min(...zs)), r2(Math.max(...xs)), r2(Math.max(...zs))];
};
// residuals, so a bad pick shows up
for (const [name, H, P] of [["top", Htop, TOP_PX], ["bottom", Hbot, BOT_PX]]) {
  const e = P.map((p, i) => Math.hypot(H(p)[0] - SCREWS[i][0], H(p)[1] - SCREWS[i][1]));
  console.log(`${name} photo fit: max error ${Math.max(...e).toFixed(2)} mm`);
}

// ------------------------------------------------------------------ outline
// Mostly the bottom photo (clearest edges). {mm} points are settled by hand where the photos
// disagree: the nose corners (a thumb hides the left one in the bottom shot; the top shot
// agrees with the bottom one on the right, so both chamfers get that slope) and the rear edge,
// which is straight on the board but leans in both photos from perspective.
const REAR = -27.0;
const outlinePx = [
  { mm: [62.3, 6.8] }, { mm: [62.3, -7.4] }, { mm: [54.4, -21.7] },
  [910, 615], [752, 640], [750, 925],
  "notch", [750, 995], { mm: [REAR, -11.9] },
  "slot",
  { mm: [REAR, 15.2] }, [75, 1680], [150, 1670], [198, 1630], [205, 1580], [190, 1530], [130, 1495], [25, 1492],
  [25, 590], [58, 580], [58, 195],
];
const outline = [];
for (const p of outlinePx) {
  if (p.mm) { outline.push(p.mm); continue; }
  if (p === "notch") {
    // screw notch on the left edge: half circle around the screw
    // (going rearward along the left edge, so the arc runs from the front side to the back)
    const c = [16.6, -12.3], r = 1.75, edge = pt("B", [750, 960])[1];
    const cz = Math.min(edge, c[1] - 0.15);
    outline.push([r2(c[0] + r), r2(edge)]);
    for (let i = 0; i <= 12; i++) { const a = Math.PI * (i / 12); outline.push([r2(c[0] + r * Math.cos(a)), r2(cz + r * Math.sin(a))]); }
    outline.push([r2(c[0] - r), r2(edge)]);
    continue;
  }
  if (p === "slot") {
    // rear screw slot: straight sides, round end centred on the screw
    const c = [-24.9, -0.6], r = 1.35, rear = REAR;
    outline.push([r2(rear), r2(c[1] - r)]);
    for (let i = 0; i <= 12; i++) { const a = -Math.PI / 2 + Math.PI * (i / 12); outline.push([r2(c[0] + r * Math.cos(a)), r2(c[1] + r * Math.sin(a))]); }
    outline.push([r2(rear), r2(c[1] + r)]);
    continue;
  }
  outline.push(pt("B", p));
}

// ------------------------------------------------------------------ features
// h: hole [x, z, r];  ring: silk ring radius;  pad kinds: gold, tin, copper
const holes = [
  { at: pt("B", [275, 205]), r: rad("B", [275, 205], 38) },
  { at: pt("B", [630, 195]), r: rad("B", [630, 195], 18), ring: 0.35 },
  { at: pt("B", [712, 180]), r: rad("B", [712, 180], 38) },
  { at: [36.6, -8.1], r: 1.15 },
  { at: [36.6, 6.9], r: 1.15, topRing: 2.2 },
  { at: [10.3, 10.9], r: 1.15, topRing: 2.3 },
  { at: pt("B", [295, 1710]), r: rad("B", [295, 1710], 30) },
];
const plated = [ // plated through holes: copper ring around a drill
  { at: pt("B", [355, 700]), r: 0.42, ring: 0.78 },
  { at: pt("B", [855, 290]), r: 0.55, ring: 0.95, green: true },
  { at: pt("B", [855, 390]), r: 0.55, ring: 0.95, green: true },
  { at: pt("B", [855, 490]), r: 0.55, ring: 0.95, green: true },
];
const joints = [ // THT solder joints on the bottom (switch and encoder pins)
  ...[320, 420, 520].map((v) => ({ at: pt("B", [145, v]), r: 0.95 })),
  ...[320, 370, 420].map((v) => ({ at: pt("B", [665, v]), r: 0.8 })),
  { at: pt("B", [712, 278]), r: 1.4, clear: true },
  { at: pt("B", [708, 465]), r: 1.6, clear: true },
  { at: pt("B", [222, 385]), r: 0.85 },
  { at: pt("B", [330, 380]), r: 0.85 },
  { at: pt("B", [455, 700]), r: 1.15 },
];
const screwHeads = [[150, 250], [140, 580], [848, 222], [850, 560]].map((p) => pt("B", p));

// wheel window + the slot the white wheel-yoke clip sits in
const wheelWindow = [[435, 190], [582, 190], [582, 252], [625, 255], [625, 580], [412, 580], [412, 214]].map((p) => pt("B", p));
const yokeClip = { bar: rect("B", [362, 268, 410, 520]), top: rect("B", [300, 268, 410, 300]), bottom: rect("B", [300, 462, 405, 500]) };

// sensor window on the bottom: copper ring, black gap, lens
const sensor = { ring: rect("B", [385, 800, 612, 1220]), hole: rect("B", [398, 813, 599, 1207]), lens: rect("B", [400, 822, 590, 1182]) };

// parts. kind: r0402 c0402 c0805 sot23 sot236 qfn ind chip ant xtal jst sw7 led
const P = (kind, c, r, extra = {}) => ({ kind, box: rect(c, r), ...extra });
const bottomParts = [
  P("ant", "B", [450, 45, 540, 80]),
  P("c0402", "B", [350, 60, 372, 75]), P("c0402", "B", [400, 60, 422, 75]),
  P("r0402", "B", [350, 92, 372, 107]), P("r0402", "B", [400, 92, 422, 107]),
  P("sot23", "B", [215, 435, 270, 465]),
  P("sot23", "B", [540, 595, 615, 615]),
  P("sot23", "B", [652, 610, 690, 680], { rot: 90 }),
  P("sot23", "B", [712, 610, 742, 680], { rot: 90 }),
  P("r0402", "B", [275, 630, 300, 645]), P("r0402", "B", [275, 655, 300, 670]),
  P("c0402", "B", [110, 662, 140, 677]), P("c0402", "B", [150, 662, 180, 677]),
  P("c0402", "B", [110, 680, 140, 695]), P("c0402", "B", [150, 680, 180, 695]),
  P("r0402", "B", [205, 672, 235, 690]), P("c0402", "B", [240, 668, 262, 690], { rot: 90 }),
  P("qfn", "B", [150, 710, 290, 850]),
  P("c0402", "B", [95, 840, 140, 855]), P("c0402", "B", [150, 858, 180, 878]), P("c0402", "B", [180, 858, 210, 878]),
  P("c0402", "B", [255, 858, 275, 880], { rot: 90 }), P("c0402", "B", [278, 858, 298, 880], { rot: 90 }),
  P("ind", "B", [80, 895, 140, 925]),
  P("c0402", "B", [182, 920, 212, 934]), P("r0402", "B", [182, 941, 212, 955]), P("r0402", "B", [182, 962, 212, 976]),
  // resistor / cap block below the screw
  ...[110, 140, 175, 205, 235, 265].map((u) => P("c0402", "B", [u - 10, 1134, u + 10, 1146])),
  ...[[105, 130], [130, 155], [165, 190], [190, 215], [230, 255], [255, 280]].map(([a, b]) => P("r0402", "B", [a + 3, 1162, b - 3, 1196], { rot: 90 })),
  ...[120, 145, 180, 205, 240, 265].map((u) => P("c0402", "B", [u - 9, 1203, u + 9, 1217])),
  ...[[110, 150], [170, 210], [235, 275]].map(([a, b]) => P("r0402", "B", [a, 1258, b, 1282])),
  ...[1185, 1215, 1245, 1275].flatMap((v) => [310, 338, 366].map((u) => P(v % 60 === 45 ? "r0402" : "c0402", "B", [u - 10, v - 7, u + 10, v + 7]))),
  P("c0402", "B", [300, 1405, 345, 1425]),
  P("sot23", "B", [440, 1575, 520, 1620]),
  P("r0402", "B", [450, 1630, 490, 1650]),
  P("sw7", "B", [430, 1705, 600, 1790]),
];
const bottomLabels = [
  ["ANT2", "B", [495, 108], 22], ["L32", "B", [330, 140], 18], ["L33", "B", [382, 140], 18],
  ["U9", "B", [258, 418], 20], ["U8", "B", [600, 578], 20], ["U6", "B", [640, 655], 20, 90], ["U3", "B", [722, 708], 20],
  ["H13", "B", [232, 637], 18], ["R31", "B", [322, 638], 18], ["R32", "B", [322, 662], 18],
  ["C16", "B", [128, 702], 16], ["C15", "B", [168, 702], 16], ["U5", "B", [128, 782], 20],
  ["C22", "B", [116, 830], 18], ["L4", "B", [86, 872], 18], ["L5", "B", [108, 942], 20],
  ["C23", "B", [236, 928], 16], ["R33", "B", [236, 949], 16], ["R34", "B", [236, 970], 16],
  ["R28", "B", [130, 1310], 18], ["R31", "B", [190, 1310], 18], ["R34", "B", [255, 1310], 18],
  ["PS2", "B", [322, 1180], 16], ["R52", "B", [362, 1180], 16],
  ["C24", "B", [320, 1442], 18], ["U11", "B", [476, 1566], 18], ["R44", "B", [424, 1641], 18], ["SW7", "B", [578, 1690], 20],
];
const bottomSilkBoxes = [
  rect("B", [305, 115, 422, 150]),
  rect("B", [98, 1155, 160, 1205]), rect("B", [160, 1155, 222, 1205]), rect("B", [225, 1155, 287, 1205]),
  rect("B", [102, 1250, 158, 1290]), rect("B", [162, 1250, 218, 1290]), rect("B", [227, 1250, 283, 1290]),
  rect("B", [296, 1170, 392, 1298]),
  rect("B", [140, 700, 300, 860]),
];
const zeroZero = rect("B", [205, 1785, 320, 1865]);
const darkPads = [rect("B", [440, 95, 530, 160])]; // matte keep-out by the antenna
const squarePads = [rect("B", [540, 675, 585, 720])];

const topParts = [
  P("hero", "M", [500, 285, 830, 800]),
  P("foam", "M", [305, 175, 545, 415], { window: rect("M", [380, 235, 470, 345]) }),
  P("led", "M", [425, 293, 458, 333]),
  P("xtal", "M", [1205, 190, 1275, 235]),
  P("c0402", "M", [1268, 140, 1300, 163]), P("c0402", "M", [1168, 198, 1190, 232], { rot: 90 }),
  P("sot236", "M", [1060, 560, 1160, 640]),
  P("jstside", "M", [1210, 550, 1290, 720]),
  P("c0402", "M", [868, 370, 898, 395]), P("c0402", "M", [902, 370, 932, 395]),
  P("r0402", "M", [868, 465, 892, 495], { rot: 90 }), P("r0402", "M", [872, 540, 892, 562]),
  P("c0402", "M", [440, 470, 466, 490]), P("c0402", "M", [440, 500, 466, 520]),
  P("r0402", "M", [445, 527, 470, 545]), P("r0402", "M", [445, 556, 470, 576]), P("c0402", "M", [445, 582, 470, 600]),
  P("r0402", "M", [400, 630, 428, 660], { rot: 90 }), P("c0402", "M", [432, 630, 460, 660], { rot: 90 }),
  P("r0402", "R", [320, 110, 355, 215], { rot: 90, kind2: "diode" }), P("r0402", "R", [375, 110, 410, 215], { rot: 90, kind2: "diode" }),
  P("jst4", "R", [300, 290, 410, 460]),
  P("r0402", "R", [455, 415, 480, 460], { rot: 90 }), P("r0402", "R", [495, 445, 530, 465]), P("r0402", "R", [535, 445, 580, 465]),
  P("c0805", "R", [375, 480, 455, 515]), P("c0805", "R", [375, 540, 455, 580]),
  P("sot236", "R", [470, 480, 590, 560]),
  P("ind", "R", [460, 575, 600, 665]),
  P("c0805", "R", [780, 435, 860, 480]), P("c0805", "R", [780, 500, 860, 540]),
  P("r0402", "R", [865, 375, 890, 425], { rot: 90 }), P("r0402", "R", [900, 380, 955, 410]),
  P("sot236", "R", [900, 415, 1000, 505]),
  P("ind", "R", [880, 525, 1020, 610]),
  P("r0402", "R", [840, 145, 875, 200], { rot: 90 }), P("r0402", "R", [840, 205, 875, 255], { rot: 90 }),
  // J1 (battery plug): the top shot's rear end is magnified by perspective, so it is sized to a
  // JST PH 2-pin (6 x 5.2 mm) at the photo's centre, overhanging the rear edge a little as on the board.
  { kind: "jst2", box: [REAR - 0.8, 8.2, REAR + 4.4, 14.0] },
];
const topPads = [ // [kind, x0,z0,x1,z1 | round]
  ...[[550, 125, 610, 195]].map((r) => ({ kind: "copper", box: rect("M", r) })),
  { kind: "tin", at: pt("M", [585, 160]), r: rad("M", [585, 160], 15) },
  { kind: "tin", at: pt("M", [715, 155]), r: rad("M", [715, 155], 18) },
  { kind: "tin", box: rect("R", [780, 660, 850, 720]) }, { kind: "tin", box: rect("R", [1030, 670, 1095, 730]) },
  ...[[975, 860], [1050, 860]].map((p) => ({ kind: "tin", at: pt("F", p), r: 0.42 })),
  ...[[965, 455], [965, 525], [1040, 460], [1040, 500], [1215, 395], [1215, 440]].map((p) => ({ kind: "tin", at: pt("M", p), r: 0.42 })),
  ...[[460, 550], [460, 630], [380, 705]].map((p) => ({ kind: "copper", at: pt("F", p), r: 0.62 })),
];
const topLabels = [
  ["SW6", "M", [755, 48], 26], ["U2", "M", [862, 285], 26], ["LD3", "M", [412, 250], 18], ["C33", "M", [408, 318], 16, -90],
  ["C28", "M", [880, 330], 18, -90], ["C29", "M", [905, 330], 18, -90], ["C3", "M", [950, 382], 20, -90],
  ["R54", "M", [905, 480], 18, -90], ["TP18", "M", [990, 428], 22], ["TP17", "M", [990, 555], 22], ["TP16", "M", [1085, 455], 22],
  ["TP6", "M", [1080, 500], 22], ["TP19", "M", [1215, 370], 22], ["TP21", "M", [1215, 440], 22], ["U16", "M", [1090, 540], 22],
  ["XT1", "M", [1185, 172], 20], ["C13", "M", [1300, 135], 18], ["C14", "M", [1140, 290], 18, -90], ["TP11", "F", [990, 822], 24],
  ["C30", "M", [430, 520], 20, -90], ["C31", "M", [425, 690], 22], ["R57", "M", [425, 715], 22], ["R58", "M", [425, 740], 22],
  ["C5", "M", [425, 765], 22], ["C4", "M", [425, 790], 22],
  ["U14", "R", [338, 240], 24, -90], ["U15", "R", [388, 240], 24, -90], ["J2", "R", [465, 322], 26, -90],
  ["R1", "R", [470, 398], 22, -90], ["R2", "R", [512, 428], 22], ["R3", "R", [560, 428], 22],
  ["C2", "R", [410, 466], 24], ["C1", "R", [402, 602], 24], ["U1", "R", [606, 500], 24], ["L1", "R", [622, 622], 26],
  ["C7", "R", [752, 460], 24], ["C6", "R", [752, 522], 24], ["R4", "R", [878, 362], 22, -90], ["R5", "R", [930, 364], 22],
  ["U4", "R", [1002, 410], 24], ["L2", "R", [985, 628], 26], ["TP1", "R", [815, 645], 24], ["TP2", "R", [1062, 655], 24],
  ["J1", "R", [992, 745], 24], ["R7", "R", [822, 168], 22, -90], ["R8", "R", [852, 272], 22, -90],
  ["210-00269/", "R", [470, 725], 40], ["Rev 002", "R", [430, 780], 40], ["M-R0071", "R", [430, 840], 40],
  ["6.1", "R", [968, 78], 26], ["88V0", "R", [1170, 75], 24], ["94V-0", "R", [1172, 100], 24], ["2534", "R", [1240, 42], 26],
  ["E318699", "R", [1082, 130], 26], ["K219A-011A", "R", [1112, 166], 26],
];
const topMarks = {
  sw6: rect("M", [540, 65, 915, 260]),
  sw6Scrape: rect("M", [615, 95, 870, 240]),
  apex: { at: pt("R", [1065, 60]), r: rad("R", [1065, 60], 35) },
  logo: { at: pt("R", [1160, 272]), size: rad("R", [1160, 272], 132) },
  slot: { at: [-24.9, -0.6] },
  notchRing: { at: [16.6, -12.3] },
  leftBracket: [pt("M", [330, 600]), pt("M", [330, 822]), pt("M", [470, 822])],
  dot: { at: pt("R", [860, 562]), r: 0.18 },
  dpi: pt("M", [650, 158]), // SW6, the DPI button: centred between its pads
  lensDomes: [pt("B", [490, 1005]), pt("B", [492, 868])],
  triangleJ1: [REAR + 4.9, 11.1], // just in front of J1
};

const layout = {
  thickness: 1.6, bottom: 6.0,
  outline, wheelWindow, yokeClip, sensor, holes, plated, joints, screwHeads,
  bottomParts, bottomLabels: bottomLabels.map(([t, c, p, h, rot]) => ({ t, at: pt(c, p), h: r2(h * scale(c, p) * 0.72), rot: rot || 0 })),
  bottomSilkBoxes, zeroZero, darkPads, squarePads,
  topParts, topPads, topMarks,
  topLabels: topLabels.map(([t, c, p, h, rot]) => ({ t, at: pt(c, p), h: r2(h * scale(c, p) * 0.72), rot: rot || 0 })),
};
const out = path.join(root, "ui", "pcb-layout.js");
fs.writeFileSync(out, "// Generated by tools/pcb_photo.mjs from the board photos. Millimetres, model space.\nexport default " + JSON.stringify(layout) + ";\n");
const xs = outline.map((p) => p[0]), zs = outline.map((p) => p[1]);
console.log("outline x", r1(Math.min(...xs)), r1(Math.max(...xs)), "z", r1(Math.min(...zs)), r1(Math.max(...zs)));
console.log("wrote", path.relative(root, out), fs.statSync(out).size, "bytes");
// cross-check the two photos on features both show
const both = [["hole by encoder", pt("F", [390, 285]), pt("B", [712, 180])], ["hole right front", pt("F", [990, 310]), pt("B", [275, 205])],
  ["red hole rear", pt("R", [915, 660]), pt("B", [295, 1710])], ["sensor centre", pt("M", [665, 542]), pt("B", [495, 1010])]];
for (const [n, a, b] of both) console.log(n.padEnd(18), "top", a, "bottom", b);
