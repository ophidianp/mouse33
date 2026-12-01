// Backend bridge. Inside the app this is Tauri's invoke(); in a plain browser it's a
// mock mouse so the UI can be previewed without hardware.
//
// Mock states, via the URL:  ?mock=ghub | off | readonly | rom | host | lowbatt

const tauri = window.__TAURI__;
export const inApp = !!tauri?.core;

export const invoke = inApp ? tauri.core.invoke : mockInvoke;

export const win = {
  minimize: () => tauri?.window?.getCurrentWindow().minimize(),
  close: () => tauri?.window?.getCurrentWindow().close(),
  toggleMaximize: () => tauri?.window?.getCurrentWindow().toggleMaximize(),
};

// ------------------------------------------------------------------ mock
const clone = (o) => JSON.parse(JSON.stringify(o));
const mode = new URLSearchParams(location.search).get("mock") || "";

const FACTORY = {
  report_rate_ms: 1,
  dpi_levels: [400, 800, 1600, 3200, 6400],
  default_index: 2,
  shift_index: 0,
  buttons: [
    { kind: "mouse", button: 1 }, { kind: "mouse", button: 2 }, { kind: "mouse", button: 3 },
    { kind: "mouse", button: 4 }, { kind: "mouse", button: 5 }, { kind: "special", code: 5 },
  ],
};

function mockState() {
  const mv = mode === "lowbatt" ? 1205 : 1512;
  const lith = { 1205: 4, 1512: 70 }[mv];
  return {
    connected: !["ghub", "off"].includes(mode),
    error: mode === "ghub" ? "G HUB is running" : mode === "off" ? "LIGHTSPEED receiver not found" : null,
    ghub_running: mode === "ghub",
    name: "G305",
    receiver: "LIGHTSPEED C53F",
    protocol: "HID++ 4.2",
    battery: { percent: lith, millivolts: mv, charging: false, curve: "lithium" },
    mode: mode === "host" ? 2 : 1,
    dpi_range: { min: 200, max: 12000, step: 50 },
    rates_ms: [1, 2, 4, 8],
    live_dpi: 1600,
    active_index: 2,
    profile: mode === "readonly" ? null : {
      sector: mode === "rom" ? 0x0101 : 1,
      is_rom: mode === "rom",
      settings: clone({ ...FACTORY, dpi_levels: [800, 1600, 3200], default_index: 1, report_rate_ms: 1 }),
      buttons: [
        { index: 0, part: "left", label: "Left click" },
        { index: 1, part: "right", label: "Right click" },
        { index: 2, part: "wheel", label: "Wheel click" },
        { index: 5, part: "dpi", label: "DPI button" },
      ],
    },
    read_only_reason: mode === "readonly" ? "Read-only: the saved profile doesn't pass the safety checks (profile checksum doesn't match)." : null,
    autostart: false,
    close_to_tray: true,
    battery_pref: "auto",
    backups: "%APPDATA%\\Mouse33\\backups",
  };
}

let M = null;
function mockInvoke(cmd, args = {}) {
  M ??= mockState();
  const wait = (v, ms = 90) => new Promise((r) => setTimeout(() => r(v === undefined ? null : clone(v)), ms));
  const fail = (e, ms = 90) => new Promise((_, r) => setTimeout(() => r(e), ms));
  if (cmd.startsWith("rawaccel_") || cmd === "vector_log_add" || cmd === "open_rawaccel_page") return mockVector(cmd, args, wait, fail);
  if (!M.connected && !["get_state", "set_autostart", "set_prefs", "open_backups", "ready", "quit"].includes(cmd)) return fail("Mouse not connected.");
  switch (cmd) {
    case "get_state": return wait(M);
    case "save": {
      if (M.read_only_reason) return fail(M.read_only_reason);
      M.profile.settings = clone(args.settings);
      if (M.profile.is_rom) { M.profile.is_rom = false; M.profile.sector = 1; }
      M.mode = 1;
      M.active_index = args.settings.default_index;
      M.live_dpi = args.settings.dpi_levels[M.active_index];
      return wait(M, 650);
    }
    case "restore_factory":
      M.profile.settings = clone(FACTORY);
      M.active_index = FACTORY.default_index;
      M.live_dpi = FACTORY.dpi_levels[M.active_index];
      return wait(M, 600);
    case "poll": return wait({ active_index: M.active_index, live_dpi: M.live_dpi }, 15);
    case "set_active_level": M.active_index = args.index; M.live_dpi = args.dpi; return wait(null, 15);
    case "preview_dpi": M.live_dpi = args.dpi; return wait(null, 8);
    case "set_autostart": M.autostart = args.enabled; return wait(M.autostart);
    case "set_prefs": {
      if (args.patch.close_to_tray != null) M.close_to_tray = args.patch.close_to_tray;
      if (args.patch.battery) {
        M.battery_pref = args.patch.battery;
        const mv = M.battery.millivolts;
        const alk = args.patch.battery === "alkaline";
        M.battery = { ...M.battery, curve: alk ? "alkaline" : "lithium", percent: alk ? { 1205: 31, 1512: 93 }[mv] : { 1205: 4, 1512: 70 }[mv] };
      }
      return wait(M.battery);
    }
    default: return wait(null);
  }
}

// Vector 33 mock: a Raw Accel install (or none, with ?mock=noraw).
const RA = { dir: "C:\\Tools\\RawAccel", version: "1.7.0", profile: "default", values: { yx: 1, lr: 1, ud: 1, rot: 0 }, accel: "noaccel", sens: 1 };
const vlog = [];
function mockVector(cmd, args, wait, fail) {
  const none = new URLSearchParams(location.search).get("mock") === "noraw";
  switch (cmd) {
    case "rawaccel_find":
      if (none && !args.dir) return wait({ rawaccel: null, error: "Raw Accel wasn't found", log: vlog });
      return wait({ rawaccel: RA, error: null, log: vlog });
    case "rawaccel_apply": {
      const v = args.values;
      if (![v.yx, v.lr, v.ud].every((x) => x >= 0.5 && x <= 2) || Math.abs(v.rot) > 20) return fail("Those values are outside the safe range.");
      RA.values = { ...v };
      return wait({ rawaccel: RA, error: null, log: vlog }, 500);
    }
    case "vector_log_add": vlog.push(args.entry); return wait(vlog);
    default: return wait(null);
  }
}

// Mock-only helper: simulate pressing the physical DPI button (press "D" in the preview).
export function mockCycleDpi() {
  if (inApp || !M?.profile) return;
  const n = M.profile.settings.dpi_levels.length;
  M.active_index = (M.active_index + 1) % n;
  M.live_dpi = M.profile.settings.dpi_levels[M.active_index];
}
