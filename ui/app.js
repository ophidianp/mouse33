import { invoke, inApp, win, mockCycleDpi } from "./api.js";
import { initVector } from "./vector.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const clone = (o) => JSON.parse(JSON.stringify(o));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ------------------------------------------------------------------ bindings
const ACTIONS = [
  ["Mouse", [["mouse:1", "Left click"], ["mouse:2", "Right click"], ["mouse:3", "Middle click"], ["mouse:4", "Back"], ["mouse:5", "Forward"]]],
  ["DPI", [["special:5", "Cycle DPI"], ["special:3", "DPI up"], ["special:4", "DPI down"], ["special:7", "DPI shift (hold)"], ["special:6", "Startup DPI"]]],
  ["Scroll", [["special:1", "Scroll left"], ["special:2", "Scroll right"]]],
  ["Media", [["consumer:205", "Play / pause"], ["consumer:181", "Next track"], ["consumer:182", "Previous track"], ["consumer:233", "Volume up"], ["consumer:234", "Volume down"], ["consumer:226", "Mute"]]],
  ["Keyboard", [["key:capture", "Keystroke…"]]],
  ["Off", [["disabled", "Disabled"]]],
];

// HID keyboard usages by KeyboardEvent.code
const HID = {};
"ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").forEach((c, i) => (HID["Key" + c] = 0x04 + i));
"1234567890".split("").forEach((c, i) => (HID["Digit" + c] = 0x1e + i));
Object.assign(HID, {
  Enter: 0x28, Escape: 0x29, Backspace: 0x2a, Tab: 0x2b, Space: 0x2c, Minus: 0x2d, Equal: 0x2e, BracketLeft: 0x2f,
  BracketRight: 0x30, Backslash: 0x31, Semicolon: 0x33, Quote: 0x34, Backquote: 0x35, Comma: 0x36, Period: 0x37,
  Slash: 0x38, CapsLock: 0x39, PrintScreen: 0x46, ScrollLock: 0x47, Pause: 0x48, Insert: 0x49, Home: 0x4a,
  PageUp: 0x4b, Delete: 0x4c, End: 0x4d, PageDown: 0x4e, ArrowRight: 0x4f, ArrowLeft: 0x50, ArrowDown: 0x51,
  ArrowUp: 0x52, NumLock: 0x53, NumpadDivide: 0x54, NumpadMultiply: 0x55, NumpadSubtract: 0x56, NumpadAdd: 0x57,
  NumpadEnter: 0x58, Numpad1: 0x59, Numpad2: 0x5a, Numpad3: 0x5b, Numpad4: 0x5c, Numpad5: 0x5d, Numpad6: 0x5e,
  Numpad7: 0x5f, Numpad8: 0x60, Numpad9: 0x61, Numpad0: 0x62, NumpadDecimal: 0x63, ContextMenu: 0x65,
});
for (let i = 1; i <= 12; i++) HID["F" + i] = 0x39 + i;
for (let i = 13; i <= 24; i++) HID["F" + i] = 0x68 + i - 13;
const HID_NAME = {};
for (const [code, u] of Object.entries(HID)) HID_NAME[u] = code.replace(/^Key|^Digit/, "").replace(/^Numpad/, "Num ");
Object.assign(HID_NAME, { 0x4f: "→", 0x50: "←", 0x51: "↓", 0x52: "↑", 0x2c: "Space", 0x29: "Esc" });
const MODS = [[1, "Ctrl"], [2, "Shift"], [4, "Alt"], [8, "Win"]];
const MOD_BIT = { ControlLeft: 1, ControlRight: 1, ShiftLeft: 2, ShiftRight: 2, AltLeft: 4, AltRight: 4, MetaLeft: 8, MetaRight: 8 };
const keyName = (b) => [...MODS.filter(([m]) => b.mods & m).map(([, n]) => n), b.key ? HID_NAME[b.key] ?? `Key ${b.key}` : null].filter(Boolean).join(" + ") || "—";

const bindingValue = (b) => ({ mouse: `mouse:${b.button}`, special: `special:${b.code}`, consumer: `consumer:${b.code}`, key: "key", disabled: "disabled" })[b.kind] ?? "raw";
const valueBinding = (v) => {
  const [k, a] = v.split(":");
  if (k === "mouse") return { kind: "mouse", button: +a };
  if (k === "special") return { kind: "special", code: +a };
  if (k === "consumer") return { kind: "consumer", code: +a };
  return { kind: "disabled" };
};
function describe(b) {
  if (!b) return "—";
  if (b.kind === "key") return keyName(b);
  if (b.kind === "raw") return "Custom (kept as it is)";
  for (const [, opts] of ACTIONS) for (const [v, n] of opts) if (v === bindingValue(b)) return n;
  return "—";
}

// ------------------------------------------------------------------ state
let S = null;           // last state from the backend
let draft = null;       // editable copy of S.profile.settings
let tab = "home";
let selLevel = -1;
let selPart = null;     // "left" | "right" | "wheel" | "dpi"
let capture = null;     // part waiting for a keystroke
let liveIndex = null;
let busy = false;
let scene = null;

const dirty = () => !!(S?.profile && draft && !same(draft, S.profile.settings));
const canWrite = () => !!(S?.connected && S.profile && !S.read_only_reason && !S.ghub_running);
const btnByPart = (p) => S?.profile?.buttons.find((b) => b.part === p);

// ------------------------------------------------------------------ helpers
let toastT;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("on");
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove("on"), 1900);
}
function confirmBox(title, body, yes = "OK", danger = false) {
  return new Promise((res) => {
    $("mTitle").textContent = title;
    $("mBody").textContent = body;
    $("mYes").textContent = yes;
    $("mYes").classList.toggle("danger", danger);
    $("mNo").hidden = yes === null;
    $("modal").hidden = false;
    $("mYes").focus();
    const done = (v) => { $("modal").hidden = true; res(v); };
    $("mYes").onclick = () => done(true);
    $("mNo").onclick = () => done(false);
    $("modal").onkeydown = (e) => e.key === "Escape" && done(false);
  });
}
const alertBox = (title, body) => confirmBox(title, body, "OK").then(() => {});
const cap1 = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

// ------------------------------------------------------------------ theme
const isDark = () => document.documentElement.dataset.theme ? document.documentElement.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
$("theme").onclick = () => {
  const next = isDark() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("m33-theme", next); } catch (e) {}
  scene?.setTheme(isDark());
};
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => scene?.setTheme(isDark()));

// ------------------------------------------------------------------ window
$("wMin").onclick = () => win.minimize();
$("wClose").onclick = () => win.close();
$("wClose").title = "Close";

// ------------------------------------------------------------------ sections (one scrolling page)
// The page scrolls over the 3D view: home, then DPI, buttons, power, device, credits. Each
// section moves the camera, and the model slides left to make room for the card on the right.
const SECTIONS = ["home", "dpi", "buttons", "vector", "power", "device", "credits"];
const secEl = (name) => document.querySelector(`.sec[data-view="${name}"]`);
function goTo(name) {
  const e = secEl(name);
  if (e) scrollToY(e.offsetTop);
}
document.querySelectorAll("#nav button").forEach((b) => (b.onclick = () => goTo(b.dataset.tab)));
document.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => goTo(b.dataset.go)));
$("hGo").onclick = () => goTo("dpi");
$("cue").onclick = () => goTo("dpi");

// Camera for each section: [view, zoom (orbit radius factor), card on the right?]
const SECTION_CAM = {
  home: ["home", 1.05, false],
  dpi: ["sDpi", 1.22, true],
  buttons: ["home", 1.22, true],
  vector: ["sVector", 1.3, true],
  power: ["sPower", 1.45, true],
  device: ["sBottom", 1.22, true],
  credits: ["home", 1.25, false],
};
function stageFor(name) {
  const [view, zoom, card] = SECTION_CAM[name];
  // lift the model clear of the bottom-left dock (and the home card)
  let shift = 0, lift = Math.min(60, innerHeight * 0.06) * (name === "credits" ? 0 : 1);
  if (card) {
    const c = secEl(name)?.querySelector(".card");
    if (c) shift = innerWidth / 2 - c.getBoundingClientRect().left / 2;
  }
  return { view, zoom, shift, lift };
}
function setTab(name) {
  if (name === tab) return;
  tab = name;
  document.querySelectorAll("#nav button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  if (name !== "buttons" && selPart) { selPart = null; capture = null; scene?.select(null, false); renderButtons(); }
  document.body.classList.toggle("dim", name === "credits");
  const st = stageFor(name);
  scene?.setStage({ ...st, autoRotate: name === "credits" });
  if (!(name === "buttons" && selPart)) scene?.setView(st.view);
}
// which section is in charge: the last one whose top is above 45% of the window
const scroller = $("views");
let spyT = 0;
scroller.addEventListener("scroll", () => {
  if (spyT) return;
  spyT = requestAnimationFrame(() => {
    spyT = 0;
    let cur = "home";
    for (const n of SECTIONS) if (secEl(n).getBoundingClientRect().top <= innerHeight * 0.45) cur = n;
    setTab(cur);
    $("cue").style.opacity = scroller.scrollTop > 40 ? 0 : 1;
  });
}, { passive: true });
// reveal cards as they come in
const io = new IntersectionObserver((es) => es.forEach((e) => e.target.classList.toggle("in", e.isIntersecting)), { root: scroller, threshold: 0.12 });
document.querySelectorAll(".sec").forEach((s) => io.observe(s));
addEventListener("resize", () => { const st = stageFor(tab); scene?.setStage({ ...st, autoRotate: tab === "credits" }); });
// ---- eased scrolling
// The browser's own wheel scrolling steps in jumps (and the page ignores the pointer over the
// model, so half the wheel events wouldn't scroll it at all). Every wheel turn moves a target
// instead, and the page glides toward it each frame. Short of a section edge, it settles there.
const SCROLL_EASE = 11;   // higher = catches up faster
const WHEEL_GAIN = 1.25;  // px of travel per px of wheel delta
let sTarget = 0, sPos = 0, sRaf = 0, sLast = 0, snapT = 0;
const maxScroll = () => scroller.scrollHeight - scroller.clientHeight;
const clampY = (y) => Math.max(0, Math.min(maxScroll(), y));
function scrollToY(y) { sTarget = clampY(y); kickScroll(); }
function kickScroll() {
  if (sRaf) return;
  sLast = performance.now();
  sRaf = requestAnimationFrame(stepScroll);
}
function stepScroll(now) {
  const dt = Math.min(0.05, Math.max(0.001, (now - sLast) / 1000));
  sLast = now;
  const prev = sPos;
  sPos += (sTarget - sPos) * (1 - Math.exp(-dt * SCROLL_EASE));
  if (Math.abs(sTarget - sPos) < 0.4) sPos = sTarget;
  scroller.scrollTop = sPos;
  motionBlur((sPos - prev) / dt);
  if (sPos !== sTarget) sRaf = requestAnimationFrame(stepScroll);
  else { sRaf = 0; motionBlur(0); }
}
// Section edges the page settles on: every top, and the bottom of any section taller than the window.
function settle() {
  const h = scroller.clientHeight, stops = [];
  for (const n of SECTIONS) {
    const e = secEl(n);
    stops.push(e.offsetTop);
    if (e.offsetHeight > h + 2) stops.push(e.offsetTop + e.offsetHeight - h);
  }
  let best = null;
  for (const y of stops) if (best == null || Math.abs(y - sTarget) < Math.abs(best - sTarget)) best = y;
  if (best != null && Math.abs(best - sTarget) < h * 0.22) scrollToY(best);
}
const modalOpen = () => !$("modal").hidden || !!document.querySelector(".vdrill");
window.addEventListener("wheel", (e) => {
  if (modalOpen() || e.ctrlKey) return;
  e.preventDefault();
  const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? scroller.clientHeight : 1;
  if (!sRaf) sTarget = sPos = scroller.scrollTop;
  scrollToY(sTarget + e.deltaY * unit * WHEEL_GAIN);
  clearTimeout(snapT);
  snapT = setTimeout(settle, 170);
}, { passive: false });
// keep in step with scrolls that don't come from here (focus moving into view, scrollIntoView)
scroller.addEventListener("scroll", () => { if (!sRaf) sTarget = sPos = scroller.scrollTop; }, { passive: true });
window.addEventListener("keydown", (e) => {
  if (capture || modalOpen() || e.target.closest("input, select, textarea")) return;
  const h = scroller.clientHeight;
  const go = { PageDown: h * 0.9, PageUp: -h * 0.9, ArrowDown: 120, ArrowUp: -120, " ": e.shiftKey ? -h * 0.9 : h * 0.9 }[e.key];
  if (e.key === "Home") { e.preventDefault(); scrollToY(0); return; }
  if (e.key === "End") { e.preventDefault(); scrollToY(maxScroll()); return; }
  if (go == null || e.target.closest("button")) return;
  e.preventDefault();
  scrollToY(sTarget + go);
  clearTimeout(snapT);
  snapT = setTimeout(settle, 170);
});

// ---- motion blur: the cards smear a little along the scroll while it moves fast
const blurNode = document.getElementById("mbBlur");
let blurOn = false;
function motionBlur(velocity) {
  const amt = Math.min(2.4, Math.abs(velocity) / 1100); // px of vertical blur
  const on = amt > 0.15;
  if (on) blurNode.setAttribute("stdDeviation", `0 ${amt.toFixed(2)}`);
  if (on !== blurOn) { blurOn = on; document.body.classList.toggle("moving", on); }
}

// ------------------------------------------------------------------ 3D
const PART_LABEL = { left: "Left click", right: "Right click", wheel: "Wheel", dpi: "DPI button" };
const lblEls = {};
const layerEls = [];
async function initScene() {
  let MouseScene;
  try {
    ({ MouseScene } = await import("./scene.js"));
    const probe = document.createElement("canvas").getContext("webgl2");
    if (!probe) throw new Error("no webgl2");
  } catch (e) {
    console.error(e);
    $("nogl").hidden = false;
    return;
  }
  scene = new MouseScene($("gl"), {
    onPick: (part) => {
      if (!part) return;
      if (!btnByPart(part)) return;
      if (tab !== "buttons") goTo("buttons");
      selectPart(part === selPart ? null : part);
    },
    onHover: () => {},
  });
  for (const p of Object.keys(PART_LABEL)) {
    const l = el("div", "lbl");
    $("lbls").append(l);
    lblEls[p] = l;
  }
  scene.layerNames.forEach((n) => { const l = el("div", "lbl layer", n); $("lbls").append(l); layerEls.push(l); });
  scene.onFrame = placeLabels;
  if (!inApp) window.m33 = scene; // browser preview only: handy for poking at the scene
  scene.setTheme(isDark());
  try {
    await scene.load("model/mouse33.gltf");
    scene.setStage({ ...stageFor(tab), autoRotate: tab === "credits" });
  } catch (e) {
    console.error(e);
    $("nogl").textContent = "Couldn't load the 3D model.";
    $("nogl").hidden = false;
  }
}
function placeLabels() {
  if (!scene) return;
  const st = scene.state;
  const ex = st.explode;
  for (const [p, l] of Object.entries(lblEls)) {
    const b = btnByPart(p);
    const show = b && (st.hovered === p || st.selected === p) && ex < 0.5;
    const pos = show ? scene.anchor(p) : null;
    l.classList.toggle("on", !!pos);
    if (pos) {
      l.style.transform = `translate(${pos.x}px, ${pos.y}px) translate(-50%, -140%)`;
      const txt = `${PART_LABEL[p]}`, action = draft ? describe(draft.buttons[b.index]) : "";
      if (l.dataset.t !== txt + action) {
        l.dataset.t = txt + action;
        l.textContent = txt;
        const a = el("b", null, action);
        l.append(a);
      }
    }
  }
  layerEls.forEach((l, i) => {
    const on = ex > 0.55;
    const pos = on ? scene.layerAnchor(i) : null;
    l.classList.toggle("on", !!pos);
    if (pos) l.style.transform = `translate(${pos.x}px, ${pos.y}px) translate(-50%, -150%)`;
  });
}

// explode controls
let exploded = false;
function setExplode(on) {
  exploded = on;
  $("inside").classList.toggle("on", on);
  $("inside").querySelector("span").textContent = on ? "Put it back" : "Look inside";
  $("explode").value = on ? 1000 : 0;
  paintRange($("explode"));
  scene?.setExplode(on ? 1 : 0);
}
$("inside").onclick = () => setExplode(!exploded);
$("explode").oninput = (e) => {
  const t = e.target.value / 1000;
  exploded = t > 0.5;
  $("inside").classList.toggle("on", exploded);
  $("inside").querySelector("span").textContent = exploded ? "Put it back" : "Look inside";
  paintRange(e.target);
  scene?.setExplode(t);
};
$("resetView").onclick = () => { setExplode(false); scene?.setView("home"); };
function paintRange(r) {
  const p = ((r.value - r.min) / (r.max - r.min)) * 100;
  r.style.setProperty("--p", p + "%");
}
paintRange($("explode"));
setTimeout(() => $("hint").classList.add("off"), 9000);

// ------------------------------------------------------------------ physical mouse feedback
const DOM_PART = { 0: "left", 1: "wheel", 2: "right" };
function physicalPress(part, down) {
  if (!part) return;
  scene?.press(part, down);
  if (down) {
    const row = document.querySelector(`#btns li[data-part="${part}"]`);
    if (row) { row.classList.remove("flash"); void row.offsetWidth; row.classList.add("flash"); }
  }
}
window.addEventListener("mousedown", (e) => {
  physicalPress(DOM_PART[e.button], true);
  if (e.button === 1) e.preventDefault(); // no autoscroll
}, true);
window.addEventListener("mouseup", (e) => physicalPress(DOM_PART[e.button], false), true);
window.addEventListener("blur", () => Object.values(DOM_PART).forEach((p) => scene?.press(p, false)));
window.addEventListener("contextmenu", (e) => { if (!e.target.closest("input")) e.preventDefault(); });
window.addEventListener("wheel", (e) => scene?.spin(e.deltaY), { passive: true });

// ------------------------------------------------------------------ render
function render() {
  renderStatus();
  renderLive();
  renderDpi();
  renderButtons();
  renderPower();
  renderDevice();
  renderSavebar();
}

function renderStatus() {
  const d = $("dev");
  const ok = S?.connected;
  d.className = "dev " + (!S ? "" : S.ghub_running ? "warn" : ok ? "ok" : "bad");
  $("devText").textContent = !S ? "Looking for your mouse" : S.ghub_running ? "Paused while G HUB runs" : ok ? `Mouse 33 · ${S.name || "G305"} board` : "Mouse not found";
  const b = ok ? S.battery : null;
  $("batt").hidden = !b;
  if (b) {
    $("battFill").style.width = Math.max(2, b.percent) * 0.165 + "px";
    $("batt").classList.toggle("low", b.percent <= 15);
    $("battPct").textContent = b.percent + "%";
    $("batt").title = b.millivolts ? `${(b.millivolts / 1000).toFixed(2)} V · ${b.curve} AAA curve` : "";
  }

  renderHero();

  // gate: G HUB / no mouse (it takes over the home card)
  const gate = $("gate");
  if (S && (S.ghub_running || !S.connected)) {
    gate.hidden = false;
    $("heroMain").hidden = true;
    if (S.ghub_running) {
      $("gateEyebrow").textContent = "Paused";
      $("gateTitle").textContent = "G HUB is open.";
      $("gateBody").textContent = "Mouse 33 won't touch the mouse while G HUB is running, so the two can't fight over it. Quit G HUB from its tray icon (right-click, Quit), then check again.";
    } else {
      $("gateEyebrow").textContent = "Not connected";
      $("gateTitle").textContent = "Mouse not found.";
      $("gateBody").textContent = `Plug in the LIGHTSPEED receiver and move the mouse to wake it.${S.error ? ` (${cap1(S.error)}.)` : ""}`;
    }
  } else { gate.hidden = true; $("heroMain").hidden = false; }
  $("views").classList.toggle("locked", !!S && (S.ghub_running || !S.connected));

  // banner
  let msg = null, cls = "note";
  if (S?.connected && S.read_only_reason) { msg = S.read_only_reason + " Nothing will be written."; cls = "note warn"; }
  else if (S?.connected && S.mode === 2) { msg = "<b>Host mode.</b> Another app left the mouse ignoring its onboard memory. Saving switches it back."; cls = "note info"; }
  else if (S?.profile?.is_rom) { msg = "<b>Factory profile.</b> Your first save copies it into a user slot with your changes. Restore brings it back."; cls = "note info"; }
  const ban = $("banner");
  ban.hidden = !msg;
  ban.className = cls;
  if (msg) { ban.textContent = ""; ban.insertAdjacentHTML("afterbegin", msg.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c]).replace(/&lt;(\/?)b&gt;/g, "<$1b>")); }
}

// the home card: name, battery, report rate, levels
function renderHero() {
  const ok = S?.connected;
  $("hName").textContent = ok ? `Mouse 33` : "Mouse 33";
  $("hSub").textContent = !S ? "Looking for your mouse" : S.ghub_running ? "Paused while G HUB runs" : ok ? `${S.name || "G305"} board · ${S.receiver || "LIGHTSPEED"}` : "Mouse not found";
  $("hDot").className = "dot " + (!S ? "" : S.ghub_running ? "warn" : ok ? "ok" : "bad");
  const b = ok ? S.battery : null;
  $("hBatt").textContent = b ? b.percent + "%" : "—";
  $("hVolt").textContent = b?.millivolts ? `${(b.millivolts / 1000).toFixed(2)} V · AAA` : "1 × AAA";
  const ms = draft?.report_rate_ms;
  $("hRate").textContent = ms && RATES[ms] ? RATES[ms][0] : "—";
  $("hHz").textContent = ms ? `${1000 / ms} Hz` : " ";
  const lv = draft?.dpi_levels ?? [];
  $("hLevels").textContent = lv.length ? String(lv.length) : "—";
  $("hRange").textContent = lv.length ? `${Math.min(...lv)}–${Math.max(...lv)} DPI` : " ";
}

function renderLive() {
  const lv = draft?.dpi_levels ?? [];
  const idx = liveIndex ?? draft?.default_index ?? 0;
  const dpi = S?.connected ? (S.live_dpi ?? lv[idx]) : null;
  const node = $("liveDpi");
  const txt = dpi ? String(dpi) : "—";
  if (node.textContent !== txt) { node.textContent = txt; node.classList.remove("bump"); void node.offsetWidth; node.classList.add("bump"); }
  const pips = $("pips");
  pips.textContent = "";
  lv.forEach((_, i) => { const p = el("i"); p.classList.toggle("on", i === idx); pips.append(p); });
}

// ---- DPI
function chipsFor(i) {
  const chips = el("div", "chips");
  if (i === draft.default_index) chips.append(el("span", "chip", "Startup"));
  if (i === draft.shift_index) chips.append(el("span", "chip dim", "DPI shift"));
  if (i === liveIndex) chips.append(el("span", "chip dim", "Active"));
  return chips;
}
/** Typing in a level's DPI box: don't rebuild the list under the cursor. */
const editingLevel = () => { const a = document.activeElement; return !!a && a.tagName === "INPUT" && a.type !== "checkbox" && $("views").contains(a); };
/** Update the live marker and tags in place, without rebuilding (keeps focus). */
function markLevels() {
  if (!draft) return;
  [...$("levels").children].forEach((li, i) => {
    li.classList.toggle("cur", i === liveIndex);
    li.querySelector(".chips")?.replaceWith(chipsFor(i));
  });
}
function renderDpi() {
  if (editingLevel()) { markLevels(); return; }
  const box = $("levels");
  box.textContent = "";
  if (!draft) { $("addLevel").hidden = true; return; }
  const lv = draft.dpi_levels, r = S.dpi_range;
  if (selLevel >= lv.length) selLevel = lv.length - 1;
  lv.forEach((v, i) => {
    const li = el("li");
    li.classList.toggle("sel", i === selLevel);
    li.classList.toggle("cur", i === liveIndex);
    const t = el("div", "t");
    const nm = el("div", "nm");
    nm.append(el("span", null, `Level ${i + 1}`));
    nm.append(chipsFor(i));
    const right = el("div", "lvl-right");
    const n = el("b", "num", String(v));
    n.append(el("small", null, "DPI"));
    right.append(n, el("i", "livetag"));
    t.append(nm, right);
    t.onclick = () => { selLevel = selLevel === i && liveIndex === i ? -1 : i; useLevel(i); renderDpi(); };

    const x = el("div", "x"), inner = el("div");
    const ed = el("div", "ed");
    const sl = el("input"); sl.type = "range"; sl.min = r.min; sl.max = r.max; sl.step = r.step; sl.value = v;
    const nb = el("label", "numbox");
    const inp = el("input"); inp.type = "number"; inp.min = r.min; inp.max = r.max; inp.step = r.step; inp.value = v;
    nb.append(inp, el("span", null, "DPI"));
    ed.append(sl, nb);
    const scale = el("div", "scale"); scale.append(el("span", null, r.min), el("span", null, r.max));
    const acts = el("div", "row");
    const mk = (txt, on, fn, dis, cls = "pill sm") => { const b = el("button", cls, txt); b.type = "button"; b.disabled = dis; b.onclick = fn; acts.append(b); return b; };
    mk("Startup level", false, () => { draft.default_index = i; renderDpi(); renderSavebar(); }, i === draft.default_index);
    mk("Use for DPI shift", false, () => { draft.shift_index = i; renderDpi(); renderSavebar(); }, i === draft.shift_index);
    mk("Remove", false, () => removeLevel(i), lv.length <= 1, "pill sm danger");
    inner.append(ed, scale, acts);
    x.append(inner);
    li.append(t, x);
    box.append(li);
    paintRange(sl);

    const set = (val, preview) => {
      val = Math.max(r.min, Math.min(r.max, Math.round(val / r.step) * r.step));
      draft.dpi_levels[i] = val;
      sl.value = val; inp.value = val; paintRange(sl);
      n.firstChild.textContent = String(val);
      if (preview) previewDpi(i, val);
      renderSavebar();
    };
    sl.oninput = () => set(+sl.value, true);
    // Apply what's typed after a short pause (or on Enter / leaving the box).
    let typeT;
    const commit = () => { clearTimeout(typeT); if (inp.value !== "" && +inp.value !== draft.dpi_levels[i]) set(+inp.value, true); };
    inp.oninput = () => { clearTimeout(typeT); typeT = setTimeout(() => { if (+inp.value >= r.min) commit(); }, 700); };
    inp.onchange = commit;
    inp.onfocus = () => inp.select();
    inp.onblur = () => { commit(); inp.value = draft.dpi_levels[i]; };
    inp.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") inp.blur(); };
  });
  $("addLevel").hidden = lv.length >= 5;
}
$("addLevel").onclick = () => {
  const lv = draft.dpi_levels;
  if (lv.length >= 5) return;
  const r = S.dpi_range;
  const last = Math.max(...lv);
  lv.push(Math.min(r.max, Math.round((last * 2) / r.step) * r.step));
  selLevel = lv.length - 1;
  renderDpi(); renderLive(); renderSavebar();
};
function removeLevel(i) {
  const lv = draft.dpi_levels;
  if (lv.length <= 1) return;
  lv.splice(i, 1);
  const fix = (k) => (k === i ? 0 : k > i ? k - 1 : k);
  draft.default_index = Math.min(fix(draft.default_index), lv.length - 1);
  draft.shift_index = Math.min(fix(draft.shift_index), lv.length - 1);
  if (liveIndex != null) liveIndex = Math.min(fix(liveIndex), lv.length - 1);
  selLevel = -1;
  renderDpi(); renderLive(); renderSavebar();
}
async function useLevel(i) {
  if (!S?.connected || S.ghub_running) return;
  try {
    await invoke("set_active_level", { index: i, dpi: draft.dpi_levels[i] });
    liveIndex = i;
    S.live_dpi = draft.dpi_levels[i];
    scene?.ledPulse();
    renderLive(); markLevels();
  } catch (e) { toast(cap1(String(e))); }
}
let previewT = 0, previewQ = null;
function previewDpi(i, v) {
  if (!S?.connected || S.ghub_running) return;
  // Only the sensor DPI changes here; the mouse's active level stays what it reports,
  // so the poll doesn't mistake a preview for a press of the DPI button.
  S.live_dpi = v;
  renderLive();
  const send = () => { previewT = performance.now(); invoke("preview_dpi", { dpi: previewQ }).catch(() => {}); previewQ = null; };
  previewQ = v;
  if (performance.now() - previewT > 50) send();
  else setTimeout(() => previewQ != null && send(), 55);
}

// ---- buttons
function renderButtons() {
  const box = $("btns");
  box.textContent = "";
  if (!draft) return;
  const orig = S.profile.settings.buttons;
  for (const pb of S.profile.buttons) {
    const b = draft.buttons[pb.index];
    const li = el("li");
    li.dataset.part = pb.part;
    li.classList.toggle("sel", selPart === pb.part);
    const t = el("div", "t");
    const nm = el("div", "nm");
    const title = el("span", null, pb.label);
    if (!same(b, orig[pb.index])) title.append(el("i", "chg"));
    nm.append(title);
    t.append(nm, el("small", null, capture === pb.part ? "Press a key…" : describe(b)));
    t.onclick = () => selectPart(selPart === pb.part ? null : pb.part);

    const x = el("div", "x"), inner = el("div");
    const cur = bindingValue(b);
    for (const [group, opts] of ACTIONS) {
      const g = el("div", "grp");
      g.append(el("span", null, group));
      const chips = el("div", "row");
      for (const [v, n] of opts) {
        const o = el("button", "opt", n);
        o.type = "button";
        if (v === "key:capture") {
          o.textContent = capture === pb.part ? "Press a key combo… (Esc cancels)" : b.kind === "key" ? keyName(b) : "Record a keystroke";
          o.classList.toggle("on", b.kind === "key" && capture !== pb.part);
          o.classList.toggle("capture", capture === pb.part);
          o.onclick = () => { capture = capture === pb.part ? null : pb.part; heldMods = 0; renderButtons(); };
        } else {
          o.classList.toggle("on", v === cur);
          o.onclick = () => { capture = null; draft.buttons[pb.index] = valueBinding(v); renderButtons(); renderSavebar(); };
        }
        chips.append(o);
      }
      g.append(chips);
      inner.append(g);
    }
    if (b.kind === "raw") inner.prepend(el("p", "fine", "This button has a custom action (a macro from another app). Mouse 33 keeps it exactly as it is unless you pick something else."));
    const rs = el("div", "row");
    const reset = el("button", "pill sm", "Reset to default");
    reset.type = "button";
    reset.onclick = () => { capture = null; draft.buttons[pb.index] = defaultFor(pb.part); renderButtons(); renderSavebar(); };
    rs.append(reset);
    inner.append(rs);
    x.append(inner);
    li.append(t, x);
    box.append(li);
  }
}
const defaultFor = (part) => ({ left: { kind: "mouse", button: 1 }, right: { kind: "mouse", button: 2 }, wheel: { kind: "mouse", button: 3 }, dpi: { kind: "special", code: 5 } })[part];
function selectPart(part) {
  selPart = part;
  capture = null;
  scene?.select(part, !!part);
  if (!part && tab === "buttons") scene?.setView("home");
  renderButtons();
  if (part) document.querySelector(`#btns li[data-part="${part}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

// keystroke capture
let heldMods = 0;
window.addEventListener("keydown", (e) => {
  if (!capture) {
    if (!inApp && (e.key === "d" || e.key === "D") && !e.target.closest("input")) mockCycleDpi();
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  if (e.code === "Escape" && !heldMods) { capture = null; renderButtons(); return; }
  if (MOD_BIT[e.code]) { heldMods |= MOD_BIT[e.code]; return; }
  const key = HID[e.code];
  if (!key) { toast("That key can't be assigned"); return; }
  finishCapture({ kind: "key", mods: heldMods, key });
}, true);
window.addEventListener("keyup", (e) => {
  if (!capture) { heldMods = 0; return; }
  e.preventDefault();
  // A lone modifier (e.g. just Ctrl) is a valid binding too.
  if (MOD_BIT[e.code] && heldMods && !(heldMods & ~MOD_BIT[e.code])) finishCapture({ kind: "key", mods: heldMods, key: 0 });
  heldMods &= ~(MOD_BIT[e.code] ?? 0);
}, true);
function finishCapture(b) {
  const pb = btnByPart(capture);
  if (pb) draft.buttons[pb.index] = b;
  capture = null;
  heldMods = 0;
  renderButtons(); renderSavebar();
}

// ---- power
const RATES = {
  8: ["Endurance", "Longest battery. Fine for desktop work, a little floaty in fast games.", 100],
  4: ["Efficient", "Good for everyday use and most games.", 78],
  2: ["Balanced", "Close to full responsiveness for noticeably longer battery.", 58],
  1: ["Performance", "Fastest response, shortest battery. Logitech rates a G305 at about 250 h on an AA here; one AAA holds roughly 40% of that.", 34],
};
function renderPower() {
  const box = $("rates");
  box.textContent = "";
  if (draft) {
    for (const ms of [8, 4, 2, 1].filter((m) => !S.rates_ms?.length || S.rates_ms.includes(m))) {
      const [name, txt, bar] = RATES[ms];
      const b = el("button", "rate");
      b.type = "button";
      b.classList.toggle("on", draft.report_rate_ms === ms);
      b.append(el("span", "hz", `${1000 / ms} Hz`), el("span", "t", name), el("p", null, txt));
      const br = el("div", "bar"), bi = el("i");
      bi.style.width = bar + "%";
      br.append(bi);
      b.append(br);
      b.onclick = () => { draft.report_rate_ms = ms; renderPower(); renderSavebar(); };
      box.append(b);
    }
  }
  const bt = S?.connected ? S.battery : null;
  $("bPct").textContent = bt ? bt.percent + "%" : "—";
  $("bVolt").textContent = bt?.millivolts ? (bt.millivolts / 1000).toFixed(2) + " V" : "—";
  $("bCurve").textContent = bt ? `1 × AAA · ${bt.curve} curve` : "1 × AAA";
  $("bBar").style.width = (bt?.percent ?? 0) + "%";
  $("bBar").parentElement.classList.toggle("low", !!bt && bt.percent <= 15);
  const pref = S?.battery_pref ?? "auto";
  document.querySelectorAll("#chem button").forEach((b) => { b.classList.toggle("on", b.dataset.v === pref); b.setAttribute("aria-checked", b.dataset.v === pref); });
}
document.querySelectorAll("#chem button").forEach((b) => (b.onclick = async () => {
  try {
    const bat = await invoke("set_prefs", { patch: { battery: b.dataset.v } });
    S.battery_pref = b.dataset.v;
    if (bat) S.battery = bat;
    renderPower(); renderStatus();
  } catch (e) { toast(String(e)); }
}));

// ---- device
function renderDevice() {
  const c = S?.connected;
  $("dName").textContent = c ? `${S.name || "G305"} (Mouse 33)` : "—";
  $("dRx").textContent = c ? S.receiver : "—";
  $("dProto").textContent = c ? S.protocol : "—";
  $("dMode").textContent = !c ? "—" : S.mode === 1 ? "Onboard memory" : S.mode === 2 ? "Host (software)" : "—";
  const p = S?.profile;
  $("dProfile").textContent = p ? (p.is_rom ? `Factory (ROM 0x${p.sector.toString(16).padStart(4, "0")})` : `User slot ${p.sector}`) : c ? "Read-only" : "—";
  $("dRange").textContent = c && S.dpi_range ? `${S.dpi_range.min}–${S.dpi_range.max}, step ${S.dpi_range.step}` : "—";
  $("autostart").checked = !!S?.autostart;
  $("closeTray").checked = S?.close_to_tray ?? true;
  $("factory").disabled = !canWrite() || !p || p.is_rom || busy;
  $("wClose").setAttribute("aria-label", S?.close_to_tray === false ? "Quit" : "Close to tray");
  $("wClose").title = S?.close_to_tray === false ? "Quit" : "Close to tray";
}
$("autostart").onchange = async (e) => {
  try { S.autostart = await invoke("set_autostart", { enabled: e.target.checked }); } catch (err) { toast(String(err)); }
  renderDevice();
};
$("closeTray").onchange = async (e) => {
  try { await invoke("set_prefs", { patch: { close_to_tray: e.target.checked } }); S.close_to_tray = e.target.checked; } catch (err) { toast(String(err)); }
  renderDevice();
};
$("openBackups").onclick = () => invoke("open_backups").catch((e) => toast(String(e)));
$("quit").onclick = () => invoke("quit");

// ---- save bar
function renderSavebar() {
  renderHero();
  const d = dirty();
  const bar = $("savebar");
  bar.classList.toggle("on", d || busy);
  bar.classList.toggle("busy", busy);
  $("save").disabled = busy || !canWrite();
  $("discard").disabled = busy;
  $("saveMsg").textContent = busy ? "Writing to the mouse…" : canWrite() ? "Unsaved changes" : S?.ghub_running ? "Quit G HUB to save" : "Read-only right now";
}

// ------------------------------------------------------------------ actions
$("discard").onclick = async () => {
  draft = clone(S.profile.settings);
  capture = null;
  // Undo any live preview so the sensor matches what's saved.
  const i = Math.min(liveIndex ?? draft.default_index, draft.dpi_levels.length - 1);
  if (S.connected) { try { await invoke("set_active_level", { index: i, dpi: draft.dpi_levels[i] }); liveIndex = i; S.live_dpi = draft.dpi_levels[i]; } catch (e) {} }
  render();
};

function sanityProblems(s) {
  const lefts = S.profile.buttons.filter((b) => same(s.buttons[b.index], { kind: "mouse", button: 1 }));
  if (!lefts.length) return "No button is set to Left click. You'd lose left click on every PC until you fix it, so Mouse 33 won't save that. Set one of the buttons back to Left click first.";
  return null;
}

$("save").onclick = async () => {
  if (!canWrite() || busy || !dirty()) return;
  const problem = sanityProblems(draft);
  if (problem) { await alertBox("Can't save this", problem); return; }
  if (S.profile.is_rom && !(await confirmBox("Save to the mouse?", "The mouse is on its factory profile. Mouse 33 will copy it into user slot 1 with your changes and back up whatever was there first. You can restore the factory profile any time.", "Save"))) return;
  busy = true; renderSavebar(); renderDevice();
  try {
    S = await invoke("save", { settings: draft });
    draft = clone(S.profile.settings);
    liveIndex = S.active_index ?? liveIndex;
    toast("Saved to the mouse");
    scene?.ledPulse();
  } catch (e) {
    await alertBox("Couldn't save", `${cap1(String(e))}\n\nIf the write didn't finish, the mouse kept its old profile. A backup of it is in the backups folder.`);
    await refresh(true);
  }
  busy = false;
  render();
};
$("factory").onclick = async () => {
  if (!(await confirmBox("Restore the factory profile?", "This replaces your DPI levels, report rate and buttons with the mouse's factory settings. Your current profile is backed up first.", "Restore", true))) return;
  busy = true; renderSavebar(); renderDevice();
  try {
    S = await invoke("restore_factory");
    draft = clone(S.profile.settings);
    liveIndex = S.active_index ?? liveIndex;
    toast("Factory profile restored");
  } catch (e) { await alertBox("Couldn't restore", cap1(String(e))); await refresh(true); }
  busy = false;
  render();
};
$("gateRetry").onclick = () => refresh(true);

// ------------------------------------------------------------------ data flow
async function refresh(reload = false) {
  try {
    const next = await invoke("get_state", { reload });
    const keep = dirty() && next.profile && S?.profile && same(next.profile.settings, S.profile.settings);
    S = next;
    if (!S.profile) draft = null;
    else if (!keep) draft = clone(S.profile.settings);
    liveIndex = S.active_index ?? liveIndex;
  } catch (e) {
    S = { connected: false, error: String(e) };
    draft = null;
  }
  render();
}

let polling = false;
async function poll() {
  if (polling || document.hidden || busy) return;
  if (!S?.connected) return;
  polling = true;
  try {
    const p = await invoke("poll");
    if (p.active_index != null && p.active_index !== liveIndex) {
      // The physical DPI button was pressed.
      liveIndex = p.active_index;
      S.live_dpi = p.live_dpi ?? draft?.dpi_levels[liveIndex];
      scene?.flash("dpi");
      scene?.ledPulse();
      toast(`DPI ${S.live_dpi}`);
      renderLive(); markLevels();
    } else if (p.live_dpi && p.live_dpi !== S.live_dpi && previewQ == null) {
      S.live_dpi = p.live_dpi;
      renderLive();
    }
  } catch (_) {
    await refresh();
  }
  polling = false;
}

async function boot() {
  const sceneP = initScene();
  await refresh(true);
  await Promise.race([sceneP, new Promise((r) => setTimeout(r, 4000))]);
  document.documentElement.classList.add("pre-done");
  setTimeout(() => document.documentElement.classList.remove("preload"), 700);
  invoke("ready").catch(() => {});
  window.__vector = initVector({ invoke, toast, confirmBox, getDpi: () => S?.live_dpi || null });
  setInterval(poll, 900);
  // Slow refresh: battery, G HUB coming and going, mouse waking up.
  setInterval(() => !document.hidden && !busy && refresh(), 15000);
  setInterval(() => !document.hidden && !busy && S && !S.connected && refresh(), 3000);
  document.addEventListener("visibilitychange", () => !document.hidden && !busy && refresh());
}
boot();
