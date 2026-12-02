// Vector 33: a flick drill that measures directional bias (left vs right, up vs down,
// vertical vs horizontal, and angular drift) and evens it out through Raw Accel, a signed
// driver the user installs. Nothing here touches games or injects input: the result is four
// numbers in Raw Accel's own settings file, applied with Raw Accel's own writer.
//
// Pointer lock with unadjustedMovement reads the raw input stream, which already includes
// Raw Accel's current transform. So the drill measures what the game sees, and corrections
// multiply onto the current values.

const DIRS = 8;
const REPS = 4;            // full drill: 8 directions x 4 = 32 flicks
const CHECK_REPS = 2;      // re-check: 16 flicks
const SHRINK = 0.8;        // apply 80% of a measured bias (it's a noisy estimate)
const MAX_STEP = Math.log(1.33);
const MAX_ROT_STEP = 8;
const SURE = 2.5;          // a bias has to be this many standard errors from zero to count
const HAND_CM = 3.6;       // hand travel for an average-distance flick at 1x drill sensitivity
const SENS_STEPS = [1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 15];
const SENS_KEY = "m33-drillsens";
const getSens = () => {
  try { const v = parseFloat(localStorage.getItem(SENS_KEY)); if (SENS_STEPS.includes(v)) return v; } catch (e) {}
  return 4;
};
const setSens = (v) => { try { localStorage.setItem(SENS_KEY, String(v)); } catch (e) {} };

const SVGNS = "http://www.w3.org/2000/svg";
const deg = (r) => (r * 180) / Math.PI;
const rad = (d) => (d * Math.PI) / 180;
const mean = (a) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
const sd = (a) => { const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1)); };
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const trim = (a, f = 0.1) => { const s = [...a].sort((x, y) => x - y); const k = Math.floor(s.length * f); return s.slice(k, s.length - k || undefined); };
const r4 = (x) => Math.round(x * 10000) / 10000;

// ------------------------------------------------------------------ measurement

/**
 * Where the first, ballistic part of a flick ended. `samples` are cumulative positions
 * ({t, x, y}, in px from the start) from the moment the target appeared. The end is where
 * the hand stops (no movement events for 40 ms), slows below 12% of its peak speed, or
 * turns back. Later corrective movements don't count: they'd hide the bias.
 */
export function primaryEnd(samples, D) {
  const n = samples.length;
  if (n < 3) return null;
  const t0 = samples[0].t;
  const on = samples.findIndex((s) => Math.hypot(s.x, s.y) > 0.08 * D);
  if (on < 1) return null;
  const moved = samples.find((s) => Math.hypot(s.x, s.y) > 0.02 * D);
  const len = Math.hypot(samples[on].x, samples[on].y);
  const ux = samples[on].x / len, uy = samples[on].y / len;
  let peak = 0, vs = 0;
  const end = (i) => ({ x: samples[i].x, y: samples[i].y, rt: moved.t - t0, dur: samples[i].t - moved.t });
  for (let i = on + 1; i < n; i++) {
    const a = samples[i - 1], b = samples[i], dt = b.t - a.t;
    const far = Math.hypot(b.x, b.y) > 0.3 * D;
    if (dt > 40 && far) return end(i - 1);
    if (dt <= 0) continue;
    const vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt;
    vs = vs ? 0.5 * vs + 0.5 * Math.hypot(vx, vy) : Math.hypot(vx, vy);
    peak = Math.max(peak, vs);
    if (far && vx * ux + vy * uy < -0.08 * peak) return end(i - 1);
    if (far && vs < 0.12 * peak) return end(i);
  }
  return end(n - 1);
}

/** Turn one flick into a trial, or say why it doesn't count. */
export function scoreTrial(samples, tx, ty) {
  const D = Math.hypot(tx, ty);
  const e = primaryEnd(samples, D);
  if (!e) return { ok: false, why: "no flick" };
  const along = (e.x * tx + e.y * ty) / (D * D);
  const ang = Math.atan2(tx * e.y - ty * e.x, tx * e.x + ty * e.y); // + = clockwise on screen
  const t = { tx, ty, ex: e.x, ey: e.y, rt: e.rt, along, ang: deg(ang) };
  if (e.rt < 100) return { ...t, ok: false, why: "moved before the dot" };
  if (e.rt > 1500) return { ...t, ok: false, why: "too slow to start" };
  if (along < 0.4 || along > 1.8) return { ...t, ok: false, why: "way off" };
  if (Math.abs(t.ang) > 25) return { ...t, ok: false, why: "wrong direction" };
  return { ...t, ok: true };
}

// ------------------------------------------------------------------ the fit

/**
 * Takes the distance effect out. Dots come at 0.8-1.2x the usual distance, and hands tend to
 * flick a similar length every time: near dots get overshot, far ones fall short. That's the
 * same in every direction, but it adds a lot of spread, so it would hide real directional
 * gaps. Measure it (log reach vs log distance, within each direction so direction biases
 * don't leak in) and scale each flick back to what it would have been at the usual distance.
 */
export function levelDistance(trials) {
  const ok = trials.filter((t) => t.ok);
  if (ok.length < 8) return { trials, slope: 0 };
  const lD = (t) => Math.log(Math.hypot(t.tx, t.ty));
  const mid = mean(ok.map(lD));
  let sxy = 0, sxx = 0;
  for (let k = 0; k < DIRS; k++) {
    const v = ok.filter((t) => t.dir === k);
    if (v.length < 2) continue;
    const mx = mean(v.map(lD)), my = mean(v.map((t) => Math.log(t.along)));
    for (const t of v) { const x = lD(t) - mx; sxy += x * (Math.log(t.along) - my); sxx += x * x; }
  }
  const slope = sxx > 0 ? clamp(sxy / sxx, -1, 0.5) : 0;
  const out = trials.map((t) => {
    if (!t.ok) return t;
    const f = Math.exp(-slope * (lD(t) - mid));
    return { ...t, ex: t.ex * f, ey: t.ey * f, along: t.along * f };
  });
  return { trials: out, slope };
}


const SIDES = ["R", "L", "U", "D"];

/** Solve A x = b (small, symmetric). Returns null if singular. */
function solve(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-9) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}

/**
 * Log gain per side (R, L, U, D) with a covariance matrix. Each flick's log reach is modelled as
 * cos^2 * (its horizontal side) + sin^2 * (its vertical side). One refit drops flicks more than
 * 3 sigma off, so a fumbled flick can't drag a side around.
 */
function fitGains(ok) {
  const rows = ok.map((t) => {
    const D2 = t.tx * t.tx + t.ty * t.ty, w = [0, 0, 0, 0];
    w[t.tx < 0 ? 1 : 0] += (t.tx * t.tx) / D2;
    w[t.ty < 0 ? 2 : 3] += (t.ty * t.ty) / D2;
    return { w, y: Math.log(t.along) };
  });
  const run = (rs) => {
    const A = SIDES.map(() => [0, 0, 0, 0]), b = [0, 0, 0, 0];
    for (const { w, y } of rs) for (let i = 0; i < 4; i++) { b[i] += w[i] * y; for (let j = 0; j < 4; j++) A[i][j] += w[i] * w[j]; }
    for (let i = 0; i < 4; i++) A[i][i] += 1e-6; // keeps an unseen side solvable (it reads as even)
    const x = solve(A, b);
    if (!x) return null;
    const res = rs.map(({ w, y }) => y - w.reduce((s, wi, i) => s + wi * x[i], 0));
    const s2 = res.reduce((s, r) => s + r * r, 0) / Math.max(1, rs.length - 4);
    const inv = SIDES.map((_, j) => solve(A, SIDES.map((__, i) => (i === j ? 1 : 0))) || [0, 0, 0, 0]);
    return { x, res, s2, inv };
  };
  let fit = run(rows);
  if (fit && rows.length > 12) {
    const lim = 3 * Math.sqrt(fit.s2);
    const kept = rows.filter((_, i) => Math.abs(fit.res[i]) <= lim);
    if (kept.length >= rows.length * 0.8) fit = run(kept) || fit;
  }
  const out = { cov: {} };
  SIDES.forEach((k, i) => {
    const n = rows.filter((r) => r.w[i] > 0.4).length;
    const lg = fit ? fit.x[i] : 0;
    out[k] = { lg, g: Math.exp(lg), se: fit ? Math.sqrt(fit.s2 * fit.inv[i][i]) : 1, n };
    out.cov[k] = {};
    SIDES.forEach((k2, j) => (out.cov[k][k2] = fit ? fit.s2 * fit.inv[i][j] : (i === j ? 1 : 0)));
  });
  out.sigma = fit ? Math.sqrt(fit.s2) : null;
  return out;
}

/**
 * Directional gains and the Raw Accel values that even them out.
 * Right is the reference: left is matched to right, down to right, up to down. That way the
 * overall feel stays put and only the uneven directions move.
 * Normal mode: a difference under 2.5 standard errors (or under 3% / 0.75 degrees) is left alone.
 * Fine-tune mode (`fine`): every measured gap is applied, scaled by how sure it is
 * (weight = gap^2 / (gap^2 + SE^2)), so clear gaps get nearly the full fix and noisy ones a small
 * nudge. Repeating drill -> apply keeps tightening it.
 */
export function fitVector(rawTrials, cur, rotSign = 1, fine = false) {
  const lev = levelDistance(rawTrials);
  const trials = lev.trials;
  const ok = trials.filter((t) => t.ok);
  const out = { n: trials.length, used: ok.length, enough: ok.length >= 16, distSlope: lev.slope };
  const angs = trim(ok.map((t) => t.ang));
  out.theta = mean(angs);
  // spread from every flick, not the trimmed set (trimming would make the drift look surer than it is)
  const allAngs = ok.map((t) => t.ang);
  out.thetaSE = allAngs.length > 1 ? sd(allAngs) / Math.sqrt(allAngs.length) : 99;
  // Gains from how far each flick reached along the line to the dot. Splitting a diagonal flick
  // into x and y parts would turn every small angle error into a fake gain error, so instead:
  // reach = gx*cos^2 + gy*sin^2 (in logs), fitted by least squares for the four sides at once.
  const g = fitGains(ok);
  out.gains = g;
  out.fine = fine;
  const step = (a, b) => {
    const raw = g[a].lg - g[b].lg;
    const se = Math.sqrt(Math.max(0, g.cov[a][a] + g.cov[b][b] - 2 * g.cov[a][b]));
    const seen = out.enough && g[a].n >= 3 && g[b].n >= 3;
    const sure = seen && Math.abs(raw) > SURE * se && Math.abs(raw) > Math.log(1.03);
    let apply = 0, weight = 0;
    if (fine && seen) {
      weight = (raw * raw) / (raw * raw + se * se);
      if (Math.abs(raw * weight) > Math.log(1.005)) apply = clamp(raw * weight, -MAX_STEP, MAX_STEP);
    } else if (sure) { weight = SHRINK; apply = clamp(raw * SHRINK, -MAX_STEP, MAX_STEP); }
    return { raw, se, sure, weight, real: apply !== 0, apply };
  };
  const lr = step("R", "L"), yx = step("R", "D"), ud = step("D", "U");
  const th = out.theta, tse = out.thetaSE;
  const rotSure = out.enough && Math.abs(th) > SURE * tse && Math.abs(th) > 0.75;
  let rotW = 0, rotStep = 0;
  if (fine && out.enough) {
    rotW = (th * th) / (th * th + tse * tse);
    if (Math.abs(th * rotW) > 0.1) rotStep = clamp(-th * rotW, -MAX_ROT_STEP, MAX_ROT_STEP) * rotSign;
  } else if (rotSure) { rotW = SHRINK; rotStep = clamp(-th * SHRINK, -MAX_ROT_STEP, MAX_ROT_STEP) * rotSign; }
  const rotReal = rotStep !== 0;
  out.next = {
    yx: r4(clamp(cur.yx * Math.exp(yx.apply), 0.5, 2)),
    lr: r4(clamp(cur.lr * Math.exp(lr.apply), 0.5, 2)),
    ud: r4(clamp(cur.ud * Math.exp(ud.apply), 0.5, 2)),
    rot: Math.round(clamp(cur.rot + rotStep, -20, 20) * 100) / 100,
  };
  out.rotStep = rotStep;
  const pct = (x) => Math.round((Math.exp(Math.abs(x)) - 1) * 100);
  out.rows = [
    { id: "lr", name: "Left vs right", what: lr.raw < 0 ? `left flicks go ${pct(lr.raw)}% further than right` : `left flicks fall ${pct(lr.raw)}% short of right`, ...lr, cur: cur.lr, next: out.next.lr },
    { id: "ud", name: "Up vs down", what: ud.raw < 0 ? `up flicks go ${pct(ud.raw)}% further than down` : `up flicks fall ${pct(ud.raw)}% short of down`, ...ud, cur: cur.ud, next: out.next.ud },
    { id: "yx", name: "Vertical vs horizontal", what: yx.raw < 0 ? `vertical flicks go ${pct(yx.raw)}% further than horizontal` : `vertical flicks fall ${pct(yx.raw)}% short of horizontal`, ...yx, cur: cur.yx, next: out.next.yx },
    { id: "rot", name: "Angle drift", what: `flicks drift ${Math.abs(out.theta).toFixed(1)}° ${out.theta > 0 ? "clockwise" : "anticlockwise"}`, raw: out.theta, se: out.thetaSE, sure: rotSure, weight: rotW, real: rotReal, cur: cur.rot, next: out.next.rot, unit: "°" },
  ];
  out.changed = out.rows.some((r) => r.real);
  out.ingameY = r4(Math.exp(yx.apply)); // for games with a vertical multiplier
  return out;
}

/** How uneven the flicks are, for before/after comparisons: worst gap in %, drift in degrees. */
export function unevenness(fit) {
  const g = fit.gains;
  const gap = (a, b) => (g[a].n && g[b].n ? Math.abs(g[a].lg - g[b].lg) : 0);
  return { gap: Math.round((Math.exp(Math.max(gap("R", "L"), gap("D", "U"), gap("R", "D"))) - 1) * 100), drift: Math.abs(fit.theta) };
}

// ------------------------------------------------------------------ the drill

function planTrials(reps) {
  const list = [];
  for (let r = 0; r < reps; r++) for (let k = 0; k < DIRS; k++) list.push({ a: (k * 2 * Math.PI) / DIRS, f: 1 }); // one distance: hands learn it fast, so flicks vary less
  for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  return list;
}

/**
 * Runs the drill in a full-window overlay. Resolves with the scored trials, or null if the
 * user stops. `countsPerCm` maps raw counts to hand travel so distances feel the same at any DPI.
 */
export function runDrill({ reps = REPS, countsPerCm, title = "Flick drill" }) {
  return new Promise((resolve) => {
    const ov = document.createElement("div");
    ov.className = "vdrill";
    ov.innerHTML = `<canvas></canvas>
      <div class="vd-top"><span class="eyebrow"></span><b class="vd-count">0 / 0</b></div>
      <div class="vd-intro glass">
        <span class="eyebrow">Vector 33</span>
        <h2></h2>
        <p class="lede">A dot appears around the centre. Flick to it in one fast move, the way you would in a game, then click. Don't slow down to be precise; the first move is the part that's measured.</p>
        <p class="fine">Each flick starts from the centre. Press Esc to pause.</p>
        <div class="vd-sens">
          <span>Sensitivity</span>
          <button class="pill sm vd-sdown" type="button" aria-label="Lower sensitivity">−</button>
          <b class="vd-sval"></b>
          <button class="pill sm vd-sup" type="button" aria-label="Raise sensitivity">+</button>
          <span class="fine vd-shint"></span>
        </div>
        <div class="row"><button class="go vd-begin" type="button">Click to start</button><button class="pill sm vd-stop" type="button">Cancel</button></div>
      </div>`;
    document.body.appendChild(ov);
    ov.querySelector(".vd-intro h2").textContent = title;
    ov.querySelector(".vd-top .eyebrow").textContent = title;
    const cv = ov.querySelector("canvas"), ctx = cv.getContext("2d");
    const intro = ov.querySelector(".vd-intro"), count = ov.querySelector(".vd-count");
    const begin = ov.querySelector(".vd-begin");
    const plan = planTrials(reps);
    const trials = [];
    count.textContent = `0 / ${plan.length}`;
    let W = 0, H = 0, dpr = 1, D = 0, pxPerCount = 1, sens = getSens();
    let i = -1, state = "intro", tgt = null, pos = { x: 0, y: 0 }, samples = [], tShow = 0, waitT = 0, raf = 0, flash = null;

    const size = () => {
      dpr = devicePixelRatio || 1; W = innerWidth; H = innerHeight;
      cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + "px"; cv.style.height = H + "px";
      D = Math.min(W, H) * 0.32;
      pxPerCount = (D * sens) / (HAND_CM * countsPerCm);
    };
    size();

    // Drill sensitivity: only changes how far the crosshair moves per count. The measurement
    // compares where the flick stops against the dot, so it doesn't depend on this.
    const sval = ov.querySelector(".vd-sval"), shint = ov.querySelector(".vd-shint");
    const showSens = () => {
      sval.textContent = `${sens}×`;
      shint.textContent = `≈ ${(HAND_CM / sens).toFixed(1)} cm of hand travel per flick`;
    };
    const stepSens = (d) => (e) => {
      e.stopPropagation();
      const k = Math.max(0, Math.min(SENS_STEPS.length - 1, SENS_STEPS.indexOf(sens) + d));
      sens = SENS_STEPS[k]; setSens(sens); size(); showSens();
    };
    ov.querySelector(".vd-sdown").onclick = stepSens(-1);
    ov.querySelector(".vd-sup").onclick = stepSens(1);
    showSens();
    addEventListener("resize", size);

    const css = getComputedStyle(document.documentElement);
    const col = { blue: css.getPropertyValue("--blue").trim() || "#5872F2", ink: "#fff", mute: "rgba(255,255,255,.28)" };
    const draw = () => {
      raf = requestAnimationFrame(draw);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const cx = W / 2, cy = H / 2;
      ctx.strokeStyle = col.mute; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(cx, cy, D, 0, Math.PI * 2); ctx.setLineDash([3, 7]); ctx.stroke(); ctx.setLineDash([]);
      ctx.beginPath(); ctx.arc(cx, cy, 10, 0, Math.PI * 2); ctx.stroke();
      if (tgt && state === "live") {
        const p = 1 + 0.08 * Math.sin((performance.now() - tShow) / 90);
        ctx.fillStyle = col.blue;
        ctx.beginPath(); ctx.arc(cx + tgt.x, cy + tgt.y, 13 * p, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "#fff"; ctx.beginPath(); ctx.arc(cx + tgt.x, cy + tgt.y, 3, 0, Math.PI * 2); ctx.fill();
      }
      if (flash && performance.now() - flash.t < 380) {
        ctx.strokeStyle = flash.ok ? col.blue : "rgba(255,120,130,.8)"; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(cx + flash.x, cy + flash.y, 18, 0, Math.PI * 2); ctx.stroke();
      }
      if (state === "live" || state === "wait") {
        const x = cx + pos.x, y = cy + pos.y;
        ctx.strokeStyle = col.ink; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(x - 9, y); ctx.lineTo(x - 3, y); ctx.moveTo(x + 3, y); ctx.lineTo(x + 9, y);
        ctx.moveTo(x, y - 9); ctx.lineTo(x, y - 3); ctx.moveTo(x, y + 3); ctx.lineTo(x, y + 9); ctx.stroke();
      }
    };
    draw();

    const next = () => {
      i++;
      count.textContent = `${Math.min(i + 1, plan.length)} / ${plan.length}`;
      if (i >= plan.length) return finish(trials);
      state = "wait"; pos = { x: 0, y: 0 }; tgt = null;
      clearTimeout(waitT);
      waitT = setTimeout(() => {
        const p = plan[i];
        tgt = { x: Math.cos(p.a) * D * p.f, y: Math.sin(p.a) * D * p.f };
        pos = { x: 0, y: 0 };
        tShow = performance.now();
        samples = [{ t: tShow, x: 0, y: 0 }];
        state = "live";
      }, 380 + Math.random() * 420);
    };
    const onMove = (e) => {
      if (state !== "live" && state !== "wait") return;
      const evs = e.getCoalescedEvents?.().length ? e.getCoalescedEvents() : [e];
      for (const ev of evs) {
        pos.x += ev.movementX * pxPerCount; pos.y += ev.movementY * pxPerCount;
        if (state === "live") samples.push({ t: ev.timeStamp, x: pos.x, y: pos.y });
      }
    };
    const onDown = (e) => {
      if (e.button !== 0 || state !== "live") return;
      const t = scoreTrial(samples, tgt.x, tgt.y);
      trials.push({ ...t, dir: Math.round((Math.atan2(tgt.y, tgt.x) * DIRS) / (2 * Math.PI) + DIRS) % DIRS });
      flash = { x: pos.x, y: pos.y, ok: t.ok, t: performance.now() };
      if (!t.ok && plan.length - i < 40) plan.push(plan[i]); // redo that direction later
      next();
    };
    const lock = async () => {
      try { await cv.requestPointerLock({ unadjustedMovement: true }); }
      catch (e) { try { await cv.requestPointerLock(); } catch (e2) {} }
    };
    const onLock = () => {
      if (document.pointerLockElement === cv) {
        intro.hidden = true;
        if (state === "intro" || state === "paused") next();
      } else if (state === "live" || state === "wait") {
        state = "paused"; clearTimeout(waitT); i--; // that flick restarts
        intro.hidden = false;
        intro.querySelector("h2").textContent = "Paused";
        begin.textContent = "Click to continue";
      }
    };
    const cleanup = () => {
      cancelAnimationFrame(raf); clearTimeout(waitT);
      removeEventListener("resize", size);
      document.removeEventListener("pointerlockchange", onLock);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("mousedown", onDown);
      if (document.pointerLockElement) document.exitPointerLock();
      ov.classList.add("out");
      setTimeout(() => ov.remove(), 350);
    };
    const finish = (res) => { state = "done"; cleanup(); resolve(res); };
    document.addEventListener("pointerlockchange", onLock);
    document.addEventListener("pointermove", onMove);
    document.addEventListener("mousedown", onDown);
    begin.onclick = (e) => { e.stopPropagation(); lock(); };
    ov.querySelector(".vd-stop").onclick = () => finish(null);
    ov.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
    requestAnimationFrame(() => ov.classList.add("in"));
  });
}

// ------------------------------------------------------------------ the polar chart

/** Measured reach in 8 directions against the even circle, plus the drift arrow. */
export function polarChart(trials, theta) {
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("viewBox", "-110 -110 220 220");
  svg.classList.add("vpolar");
  const add = (tag, attrs, cls) => { const e = document.createElementNS(SVGNS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (cls) e.setAttribute("class", cls); svg.appendChild(e); return e; };
  const R = 62; // radius for a perfect flick
  for (const f of [0.75, 1.25]) add("circle", { r: R * f }, "vp-ring");
  add("circle", { r: R }, "vp-even");
  for (let k = 0; k < 8; k++) { const a = (k * Math.PI) / 4; add("line", { x1: 0, y1: 0, x2: Math.cos(a) * R * 1.4, y2: Math.sin(a) * R * 1.4 }, "vp-spoke"); }
  const lev = levelDistance(trials).trials;
  const per = Array.from({ length: 8 }, (_, k) => lev.filter((t) => t.ok && t.dir === k).map((t) => Math.log(t.along)));
  // Deviations drawn 3x so a 5% bias is visible; the angle drift 3x too. Each dot gets a bar for
  // its likely range (about 2 standard errors each way): a bar that crosses the dashed circle
  // means that direction could be even and the dot is off by chance.
  const at = (k, g) => { const a = (k * Math.PI) / 4 + rad((theta || 0) * 3); const r = R * clamp(1 + (g - 1) * 3, 0.45, 1.5); return [Math.cos(a) * r, Math.sin(a) * r]; };
  const pooledSD = (() => { const all = per.flatMap((v) => (v.length > 1 ? v.map((x) => x - mean(v)) : [])); return all.length > 2 ? Math.sqrt(mean(all.map((x) => x * x))) : 0.08; })();
  const stats = per.map((v) => ({ lg: v.length ? mean(v) : 0, se: v.length ? pooledSD / Math.sqrt(v.length) : 0, n: v.length }));
  stats.forEach((s, k) => {
    if (!s.n) return;
    const [x1, y1] = at(k, Math.exp(s.lg - 2 * s.se)), [x2, y2] = at(k, Math.exp(s.lg + 2 * s.se));
    const crosses = Math.abs(s.lg) < 2 * s.se;
    add("line", { x1: x1.toFixed(1), y1: y1.toFixed(1), x2: x2.toFixed(1), y2: y2.toFixed(1) }, crosses ? "vp-err" : "vp-err sure");
  });
  const pts = stats.map((s, k) => at(k, Math.exp(s.lg)));
  add("polygon", { points: pts.map((p) => p.map((x) => x.toFixed(1)).join(",")).join(" ") }, "vp-shape");
  pts.forEach(([x, y]) => add("circle", { cx: x.toFixed(1), cy: y.toFixed(1), r: 2.6 }, "vp-dot"));
  const lbl = [["Right", 100, 4, "start"], ["Down", 0, 104, "middle"], ["Left", -100, 4, "end"], ["Up", 0, -96, "middle"]];
  for (const [t, x, y, anchor] of lbl) { const e = add("text", { x, y, "text-anchor": anchor }, "vp-lbl"); e.textContent = t; }
  const cap = add("text", { x: 0, y: 122, "text-anchor": "middle" }, "vp-cap"); cap.textContent = "dashed = even · bars = likely range · 3×";
  return svg;
}

// ------------------------------------------------------------------ the section

/**
 * Wires the Vector 33 card. deps: invoke, toast, confirmBox, getDpi() (live DPI, or null).
 */
export function initVector({ invoke, toast, confirmBox, getDpi }) {
  const $ = (id) => document.getElementById(id);
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const btn = (cls, text, fn) => { const b = mk("button", cls, text); b.type = "button"; b.onclick = fn; return b; };
  let V = null;          // { rawaccel, error, log }
  let fit = null, trials = null, before = null; // last result; values before the last apply
  let trialsAt = null;   // Raw Accel values the trials were measured with
  const sameVals = (a, b) => ["yx", "lr", "ud", "rot"].every((k) => Math.abs(a[k] - b[k]) < 1e-6);
  let rotSign = 1;
  try { rotSign = Number(localStorage.getItem("m33-rotsign")) === -1 ? -1 : 1; } catch (e) {}
  // fine-tune: apply small gaps too, weighted by how sure they are (on unless turned off)
  let fine = true;
  try { fine = localStorage.getItem("m33-finetune") !== "0"; } catch (e) {}

  const cur = () => V?.rawaccel?.values ?? { yx: 1, lr: 1, ud: 1, rot: 0 };
  const countsPerCm = () => ((getDpi() || 1600) * (V?.rawaccel?.sens || 1)) / 2.54;

  async function find(dir) {
    try { V = await invoke("rawaccel_find", { dir: dir ?? null }); }
    catch (e) { V = { rawaccel: null, error: String(e), log: [] }; }
    renderLink();
    renderResult();
  }

  function renderLink() {
    const box = $("vLink");
    box.replaceChildren();
    $("vWarn").replaceChildren();
    $("vWarn").hidden = true;
    const ra = V?.rawaccel;
    if (ra) {
      box.className = "vlink ok";
      const t = mk("div", "vl-t");
      t.append(mk("b", null, `Raw Accel ${ra.version}`), mk("small", null, ra.dir));
      const vals = mk("div", "vl-vals");
      for (const [k, v] of [["L/R", ra.values.lr], ["U/D", ra.values.ud], ["Y/X", ra.values.yx], ["Rot", `${ra.values.rot}°`]]) {
        const d = mk("span"); d.append(mk("i", null, k), mk("b", null, String(v))); vals.append(d);
      }
      box.append(mk("i", "dot on"), t, vals);
      if (ra.accel && ra.accel !== "noaccel") {
        $("vWarn").hidden = false;
        $("vWarn").append(mk("b", null, "Acceleration is on in Raw Accel. "), document.createTextNode(`Its "${ra.accel}" curve changes sensitivity with flick speed, so these results are rougher.`));
      }
    } else {
      box.className = "vlink";
      const t = mk("div", "vl-t");
      t.append(mk("b", null, "Raw Accel not found"), mk("small", null, V?.error || "Looked in the usual folders"));
      const row = mk("div", "vl-act");
      const path = mk("input", "vl-path");
      path.placeholder = "Or paste its folder, like C:\\Tools\\RawAccel";
      path.onkeydown = (e) => e.key === "Enter" && find(path.value);
      row.append(
        btn("pill sm", "Get Raw Accel", () => invoke("open_rawaccel_page").catch(() => toast("Couldn't open the browser."))),
        path,
        btn("pill sm", "Find", () => find(path.value || null)),
      );
      box.append(mk("i", "dot"), t, row);
    }
    $("vStart").replaceChildren(document.createTextNode(fit ? "Run it again " : "Start the drill "), mk("span", "ar", "→"));
  }

  function renderResult() {
    const res = $("vRes");
    res.replaceChildren();
    res.hidden = !fit;
    if (!fit) return;
    const top = mk("div", "vr-top");
    top.append(polarChart(trials, fit.theta));
    const sum = mk("div", "vr-sum");
    const u = unevenness(fit);
    // the biggest gap and how far it could be off by chance (about 2 standard errors)
    const big = fit.rows.filter((r) => r.id !== "rot").reduce((a, b) => (Math.abs(b.raw) > Math.abs(a.raw) ? b : a));
    const pm = Math.round((Math.exp(2 * big.se) - 1) * 100);
    sum.append(mk("span", "k", "Biggest gap"), mk("b", "price", `${u.gap}%`), mk("small", null, `± ${pm}% by chance · ${u.drift.toFixed(1)}° drift · ${fit.used} of ${fit.n} flicks used`));
    const canAdd = trialsAt && sameVals(trialsAt, cur());
    if (!fit.enough) sum.append(mk("p", "note warn", "Not enough clean flicks to trust this. Run it again."));
    else if (!fit.changed && (u.gap >= 3 || Math.abs(fit.theta) >= 0.75)) {
      sum.append(mk("p", "note info", `No clear difference yet. With ${fit.used} flicks, a gap this size can come from normal flick-to-flick variation. Add more flicks to tell for sure.`));
    } else if (!fit.changed) sum.append(mk("p", "note info", "Your flicks look even. Nothing to change."));
    else if (fit.fine && fit.rows.some((r) => r.real && !r.sure)) {
      sum.append(mk("p", "note info", fit.used < 192
        ? "Fine-tune is on, so small gaps get fixed too, scaled by how sure each one is. At this many flicks a fix can still be a few % off. Add flicks first for a steadier one."
        : "Fine-tune is on, so small gaps get fixed too, scaled by how sure each one is. Apply, then run it again to keep tightening."));
    }
    if (canAdd && fit.used < (fit.fine ? 320 : 160)) {
      const more = btn("pill sm", `Add ${REPS * DIRS} more flicks `, () => drill(true));
      more.append(mk("span", "ar", "→"));
      sum.append(more);
    }
    top.append(sum);
    res.append(top);

    const tbl = mk("table", "specs vtable");
    const tb = mk("tbody");
    for (const r of fit.rows) {
      const tr = mk("tr");
      const name = mk("td");
      const small = Math.abs(r.raw) < (r.unit ? 0.3 : Math.log(1.02));
      const txt = r.real ? (r.sure ? r.what : `${r.what}. Not certain, so applied at ${Math.round(r.weight * 100)}%`) : small ? "even" : `${r.what}, but that could be chance`;
      name.append(mk("b", null, r.name), mk("small", null, txt));
      const val = mk("td");
      const f = (x) => (r.unit ? `${x}${r.unit}` : String(Math.round(x * 1000) / 1000));
      if (r.real && r.next !== r.cur) val.append(mk("span", "vt-old", f(r.cur)), mk("span", "vt-ar", "→"), mk("b", null, f(r.next)));
      else val.append(mk("span", "vt-same", f(r.cur)));
      tr.append(name, val);
      tb.append(tr);
    }
    tbl.append(tb);
    res.append(tbl);

    const act = mk("div", "vr-act");
    if (fit.changed && V?.rawaccel) {
      const ap = btn("pill sm blue", "Apply to Raw Accel ", () => apply(fit.next));
      ap.append(mk("span", "ar", "→"));
      act.append(ap);
    }
    act.append(btn("pill sm", "Copy values", () => {
      const v = fit.next;
      navigator.clipboard?.writeText(`Y/X ${v.yx}\nL/R ${v.lr}\nU/D ${v.ud}\nRotation ${v.rot}`).then(() => toast("Copied."), () => toast("Couldn't copy."));
    }));
    const ft = btn("pill sm", `Fine-tune: ${fine ? "on" : "off"}`, () => {
      fine = !fine;
      try { localStorage.setItem("m33-finetune", fine ? "1" : "0"); } catch (e) {}
      if (trials && trialsAt && sameVals(trialsAt, cur())) fit = fitVector(trials, cur(), rotSign, fine);
      renderResult();
    });
    ft.title = "On: small gaps are fixed too, scaled by how sure each one is. Off: only clear gaps are fixed.";
    act.append(ft);
    if (before) act.append(btn("pill sm", "Check it", recheck), btn("pill sm", "Undo", () => apply(before, true)));
    res.append(act);
    if (fit.changed && fit.rows.find((r) => r.id === "yx").real) {
      res.append(mk("p", "fine", `In a game without Raw Accel, its vertical sensitivity multiplier covers the vertical part: multiply it by ${fit.ingameY}.`));
    }
  }

  // `more` adds a round to the last one (only while Raw Accel still has the same values)
  async function drill(more = false) {
    const res = await runDrill({ countsPerCm: countsPerCm(), title: more ? "More flicks" : "Flick drill" });
    if (!res) return;
    trials = more && trials ? trials.concat(res) : res;
    trialsAt = { ...cur() };
    fit = fitVector(trials, cur(), rotSign, fine);
    before = null;
    renderLink();
    renderResult();
    const u = unevenness(fit);
    invoke("vector_log_add", { entry: { t: Date.now(), kind: "drill", used: fit.used, gap: u.gap, drift: r4(fit.theta), next: fit.next, cur: cur() } }).catch(() => {});
  }

  async function apply(values, isUndo = false) {
    const ra = V?.rawaccel;
    if (!ra) return;
    const ok = await confirmBox(
      isUndo ? "Put the old values back?" : "Apply to Raw Accel?",
      `Writes L/R ${values.lr}, U/D ${values.ud}, Y/X ${values.yx} and rotation ${values.rot}° to Raw Accel's settings.json, then loads them with Raw Accel's writer. The current file is backed up first. If the Raw Accel window is open, reopen it to see the new values.`,
      isUndo ? "Put back" : "Apply",
    );
    if (!ok) return;
    const prev = { ...ra.values };
    try {
      V = await invoke("rawaccel_apply", { values });
      before = isUndo ? null : prev;
      if (isUndo) fit = null;
      toast(isUndo ? "Old values are back." : "Applied. Run a quick check to see if it helped.");
      invoke("vector_log_add", { entry: { t: Date.now(), kind: isUndo ? "undo" : "apply", values, prev } }).catch(() => {});
      renderLink();
      renderResult();
    } catch (e) {
      toast(String(e));
    }
  }

  /** A short drill after applying. If the drift got worse in the same direction, the rotation
   *  went the wrong way, so flip it (and remember the sign for next time). */
  async function recheck() {
    if (!fit || !before) return;
    const res = await runDrill({ reps: CHECK_REPS, countsPerCm: countsPerCm(), title: "Quick check" });
    if (!res) return;
    const was = unevenness(fit), wasTheta = fit.theta;
    const now = fitVector(res, cur(), rotSign, fine);
    const after = unevenness(now);
    const rotChanged = Math.abs(cur().rot - before.rot) > 0.01;
    if (rotChanged && now.used >= 10 && Math.sign(now.theta) === Math.sign(wasTheta) && Math.abs(now.theta) > Math.abs(wasTheta) * 1.4) {
      rotSign = -rotSign;
      try { localStorage.setItem("m33-rotsign", String(rotSign)); } catch (e) {}
      const fixed = { ...cur(), rot: Math.round((before.rot - (cur().rot - before.rot)) * 100) / 100 };
      toast("The angle fix went the wrong way. Flipped it; run the check again.");
      try { V = await invoke("rawaccel_apply", { values: fixed }); } catch (e) { toast(String(e)); }
      renderLink();
      return;
    }
    trials = res;
    fit = now;
    trialsAt = { ...cur() };
    renderLink();
    renderResult();
    toast(`Gap ${was.gap}% → ${after.gap}%, drift ${was.drift.toFixed(1)}° → ${after.drift.toFixed(1)}°`);
    invoke("vector_log_add", { entry: { t: Date.now(), kind: "check", gap: after.gap, drift: r4(now.theta) } }).catch(() => {});
  }

  $("vStart").onclick = () => drill(false);
  find();
  return { refresh: () => find(), showDemo: (t) => { trials = t; trialsAt = { ...cur() }; fit = fitVector(t, cur(), rotSign, fine); renderLink(); renderResult(); } };
}
