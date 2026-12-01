#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Mouse 33 companion app: Tauri shell around the `hidpp` crate.
//!
//! Safety model (nothing here has been verified on a real mouse yet):
//! * While any lghub*.exe runs, the app does not open the receiver at all.
//! * A profile is only editable if its CRC is valid and its DPI/rate values are plausible.
//! * Before a write: the sector is re-read and must still match what we loaded, the new
//!   bytes must pass the same checks, and every sector about to change is backed up.
//! * Writes are read back and compared. Sectors >= 0x0100 (ROM) are never written.

mod rawaccel;

use hidpp::mouse::{Battery, Chemistry, LoadedProfile, Mouse, PhysButton, LITHIUM_MV};
use hidpp::profile::{Profile, Settings};
use serde::{Deserialize, Serialize};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, WindowEvent};

const NO_WINDOW: u32 = 0x0800_0000;
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
/// Launched with --tray (Start with Windows): stay in the tray until the user opens it.
static START_HIDDEN: AtomicBool = AtomicBool::new(false);

// ------------------------------------------------------------------ preferences

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
struct Prefs {
    close_to_tray: bool,
    battery: Chemistry,
    /// Auto mode saw > 1.6 V at some point, so this cell is lithium.
    seen_lithium: bool,
    /// Vector 33: the Raw Accel folder, once found or picked.
    rawaccel_dir: Option<String>,
    /// Vector 33: past calibrations (newest last), kept short.
    vector_log: Vec<serde_json::Value>,
}

impl Default for Prefs {
    fn default() -> Self {
        Prefs { close_to_tray: true, battery: Chemistry::Auto, seen_lithium: false, rawaccel_dir: None, vector_log: vec![] }
    }
}

fn data_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    base.join("Mouse33")
}

fn backups_dir() -> PathBuf {
    data_dir().join("backups")
}

fn load_prefs() -> Prefs {
    std::fs::read(data_dir().join("settings.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_prefs(p: &Prefs) {
    let _ = std::fs::create_dir_all(data_dir());
    if let Ok(j) = serde_json::to_vec_pretty(p) {
        let _ = std::fs::write(data_dir().join("settings.json"), j);
    }
}

// ------------------------------------------------------------------ state

struct Inner {
    mouse: Option<Mouse>,
    loaded: Option<LoadedProfile>,
    prefs: Prefs,
    ghub_cache: Option<(Instant, bool)>,
    battery: Option<Battery>,
}

struct AppState(Mutex<Inner>);

#[derive(Serialize)]
struct DpiRangeView {
    min: u16,
    max: u16,
    step: u16,
}

#[derive(Serialize)]
struct ProfileView {
    sector: u16,
    is_rom: bool,
    settings: Settings,
    /// Only the buttons Mouse 33 physically has.
    buttons: Vec<PhysButton>,
}

#[derive(Serialize, Default)]
struct StateView {
    connected: bool,
    error: Option<String>,
    ghub_running: bool,
    name: String,
    receiver: String,
    protocol: String,
    battery: Option<Battery>,
    /// 1 onboard, 2 host
    mode: Option<u8>,
    dpi_range: Option<DpiRangeView>,
    rates_ms: Vec<u8>,
    live_dpi: Option<u16>,
    active_index: Option<u8>,
    profile: Option<ProfileView>,
    read_only_reason: Option<String>,
    autostart: bool,
    close_to_tray: bool,
    battery_pref: Option<Chemistry>,
    backups: String,
}

fn quiet(cmd: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(cmd).args(args).creation_flags(NO_WINDOW).output().ok()?;
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Is any G HUB process (lghub.exe, lghub_agent.exe, lghub_updater.exe, ...) running?
fn ghub_running_now() -> bool {
    quiet("tasklist", &["/FO", "CSV", "/NH"])
        // lghub_updater.exe is a Windows service that stays up after G HUB is quit and
        // never talks to the mouse, so it doesn't count. Everything else lghub* does.
        .map(|s| {
            s.to_ascii_lowercase()
                .lines()
                .any(|l| l.starts_with("\"lghub") && !l.starts_with("\"lghub_updater"))
        })
        .unwrap_or(false)
}

impl Inner {
    /// Cached for a few seconds so frequent polls don't spawn tasklist every time.
    fn ghub(&mut self, fresh: bool) -> bool {
        match self.ghub_cache {
            Some((t, v)) if !fresh && t.elapsed() < Duration::from_secs(4) => v,
            _ => {
                let v = ghub_running_now();
                self.ghub_cache = Some((Instant::now(), v));
                v
            }
        }
    }

    /// Let go of the receiver completely (G HUB started, or the mouse went away).
    fn release(&mut self) {
        self.mouse = None;
        self.loaded = None;
    }
}

fn stamp() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn backup(name: &str, raw: &[u8]) -> Result<(), String> {
    let dir = backups_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("couldn't create the backups folder: {e}"))?;
    std::fs::write(dir.join(format!("{}-{name}.bin", stamp())), raw).map_err(|e| format!("couldn't save backup: {e}"))
}

fn autostart_enabled() -> bool {
    quiet("reg", &["query", RUN_KEY, "/v", "Mouse33"]).map(|s| s.contains("Mouse33")).unwrap_or(false)
}

fn read_battery(inner: &mut Inner) -> Option<Battery> {
    let (chem, seen) = (inner.prefs.battery, inner.prefs.seen_lithium);
    let b = inner.mouse.as_mut()?.battery(chem, seen)?;
    if chem == Chemistry::Auto && !seen && b.millivolts.is_some_and(|mv| mv >= LITHIUM_MV && mv < 2500) {
        inner.prefs.seen_lithium = true;
        save_prefs(&inner.prefs);
    }
    inner.battery = Some(b.clone());
    Some(b)
}

/// Connect if needed and (re)read everything the UI shows.
fn snapshot(inner: &mut Inner, reload_profile: bool) -> StateView {
    let mut v = StateView {
        ghub_running: inner.ghub(true),
        autostart: autostart_enabled(),
        close_to_tray: inner.prefs.close_to_tray,
        battery_pref: Some(inner.prefs.battery),
        backups: backups_dir().display().to_string(),
        ..Default::default()
    };
    if v.ghub_running {
        // Hands off: don't touch the receiver while G HUB owns it.
        inner.release();
        inner.battery = None;
        v.error = Some("G HUB is running".into());
        return v;
    }
    if inner.mouse.is_none() {
        match Mouse::connect() {
            Ok(m) => {
                inner.mouse = Some(m);
                inner.loaded = None;
            }
            Err(e) => {
                inner.battery = None;
                v.error = Some(e.to_string());
                return v;
            }
        }
    }

    // A cheap call first: if the mouse went away, reconnect next time.
    if let Err(e) = inner.mouse.as_mut().unwrap().dev.ping() {
        inner.release();
        inner.battery = None;
        v.error = Some(e.to_string());
        return v;
    }
    v.battery = read_battery(inner);

    let m = inner.mouse.as_mut().unwrap();
    v.connected = true;
    v.name = m.name.clone();
    v.receiver = format!("LIGHTSPEED {:04X}", m.receiver_pid);
    v.protocol = format!("HID++ {}.{}", m.protocol.0, m.protocol.1);
    v.mode = m.mode().ok();
    v.dpi_range = Some(DpiRangeView { min: m.range.min, max: m.range.max, step: m.range.step });
    v.rates_ms = m.rates_ms.clone();
    v.live_dpi = m.live_dpi().ok();
    v.active_index = m.active_dpi_index().ok();

    if reload_profile || inner.loaded.is_none() {
        inner.loaded = None;
        match m.load_profile() {
            Ok(Ok(l)) => inner.loaded = Some(l),
            Ok(Err(why)) => v.read_only_reason = Some(format!("Read-only: the saved profile doesn't pass the safety checks ({why}).")),
            Err(e) => v.read_only_reason = Some(format!("Read-only: couldn't read the onboard memory ({e}).")),
        }
    }
    if let Some(l) = &inner.loaded {
        v.profile = Some(ProfileView {
            sector: l.sector,
            is_rom: l.is_rom,
            settings: l.profile.settings(),
            buttons: l.buttons.clone(),
        });
    }
    v
}

fn tray_tip(b: Option<&Battery>, connected: bool) -> String {
    match (b, connected) {
        (Some(b), true) => match b.millivolts {
            Some(mv) => format!("Mouse 33 · {}% · {:.2} V", b.percent, mv as f32 / 1000.0),
            None => format!("Mouse 33 · {}%", b.percent),
        },
        (_, true) => "Mouse 33 · connected".into(),
        _ => "Mouse 33 · mouse not found".into(),
    }
}

fn update_tray(app: &AppHandle, v: &StateView) {
    if let Some(tray) = app.tray_by_id("main") {
        let tip = if v.ghub_running { "Mouse 33 · paused while G HUB runs".into() } else { tray_tip(v.battery.as_ref(), v.connected) };
        let _ = tray.set_tooltip(Some(tip));
    }
}

fn lock<'a>(state: &'a tauri::State<'_, AppState>) -> Result<std::sync::MutexGuard<'a, Inner>, String> {
    state.0.lock().map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ commands

#[tauri::command]
async fn get_state(app: AppHandle, state: tauri::State<'_, AppState>, reload: bool) -> Result<StateView, String> {
    let mut inner = lock(&state)?;
    let v = snapshot(&mut inner, reload);
    update_tray(&app, &v);
    Ok(v)
}

/// Every check that has to pass before a byte goes to the mouse.
fn write_profile(inner: &mut Inner, new_raw: impl FnOnce(&LoadedProfile, &Mouse) -> Result<Vec<u8>, String>) -> Result<(), String> {
    if inner.ghub(true) {
        inner.release();
        return Err("G HUB is running. Quit it first so it doesn't overwrite your settings.".into());
    }
    let loaded = inner.loaded.as_ref().ok_or("The profile isn't loaded (read-only mode).")?;
    let m = inner.mouse.as_mut().ok_or("Mouse not connected.")?;
    let buttons = loaded.profile.button_count;

    // 1. The sector must still hold exactly what we loaded and checked.
    let now = m.read_sector(loaded.sector).map_err(|e| format!("couldn't re-read the profile: {e}"))?;
    if now != loaded.profile.raw {
        return Err("The profile on the mouse changed since it was loaded (another app?). Reload and try again.".into());
    }

    // 2. The new bytes must pass the same checks as anything we read.
    let raw = new_raw(loaded, m)?;
    if raw.len() != loaded.profile.raw.len() {
        return Err("Internal error: new profile has the wrong size.".into());
    }
    Profile::parse(raw.clone(), buttons, &m.range).map_err(|e| format!("Not writing: the new profile fails the safety checks ({e})."))?;

    // 3. Back up everything that's about to change.
    let (target, dir) = m.plan_store(loaded).map_err(|e| format!("Not writing: {e}."))?;
    if target == 0 || target >= 0x0100 {
        return Err(format!("Not writing: sector 0x{target:04X} is read-only."));
    }
    backup(&format!("profile-{:04x}-loaded", loaded.sector), &loaded.profile.raw)?;
    if target != loaded.sector {
        let old = m.read_sector(target).map_err(|e| format!("couldn't read slot 0x{target:04X} for backup: {e}"))?;
        backup(&format!("profile-{target:04x}-before"), &old)?;
    }
    if let Some(d) = &dir {
        backup("directory-0000-before", &d.raw)?;
    }

    // 4. Write (each sector is read back and compared inside write_sector).
    m.store_profile(loaded, target, dir.as_ref(), raw).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn save(app: AppHandle, state: tauri::State<'_, AppState>, settings: Settings) -> Result<StateView, String> {
    let mut inner = lock(&state)?;
    let res = write_profile(&mut inner, |l, m| l.profile.apply(&settings, &m.range));
    if res.is_ok() {
        if let Some(m) = inner.mouse.as_mut() {
            let _ = m.set_active_dpi_index(settings.default_index);
        }
    }
    let v = snapshot(&mut inner, true);
    update_tray(&app, &v);
    res.map(|_| v)
}

#[tauri::command]
async fn restore_factory(state: tauri::State<'_, AppState>) -> Result<StateView, String> {
    let mut guard = lock(&state)?;
    let inner: &mut Inner = &mut guard;
    let res = (|| {
        let loaded = inner.loaded.as_ref().ok_or("The profile isn't loaded (read-only mode).")?;
        if loaded.is_rom {
            return Err("The mouse is already on its factory profile.".to_string());
        }
        let m = inner.mouse.as_mut().ok_or("Mouse not connected.")?;
        let (_, rom) = m.rom_profile().ok_or("Couldn't read the factory profile.")?;
        write_profile(&mut *inner, |_, _| Ok(rom))
    })();
    let v = snapshot(inner, true);
    res.map(|_| v)
}

#[derive(Serialize)]
struct Poll {
    active_index: Option<u8>,
    live_dpi: Option<u16>,
}

/// Cheap, frequent read so the UI can react to the physical DPI button.
#[tauri::command]
async fn poll(state: tauri::State<'_, AppState>) -> Result<Poll, String> {
    let mut inner = lock(&state)?;
    if inner.ghub(false) {
        inner.release();
        return Err("G HUB is running".into());
    }
    let m = inner.mouse.as_mut().ok_or("Mouse not connected.")?;
    let active_index = m.active_dpi_index().ok();
    let live_dpi = m.live_dpi().ok();
    if active_index.is_none() && live_dpi.is_none() {
        return Err("Mouse stopped answering.".into());
    }
    Ok(Poll { active_index, live_dpi })
}

/// Live sensor DPI while dragging a slider. Not saved; the onboard profile wins on reconnect.
#[tauri::command]
async fn preview_dpi(state: tauri::State<'_, AppState>, dpi: u16) -> Result<(), String> {
    let mut inner = lock(&state)?;
    if inner.ghub(false) {
        return Err("G HUB is running".into());
    }
    if let Some(m) = inner.mouse.as_mut() {
        let _ = m.set_live_dpi(dpi);
    }
    Ok(())
}

#[tauri::command]
async fn set_active_level(state: tauri::State<'_, AppState>, index: u8, dpi: u16) -> Result<(), String> {
    let mut inner = lock(&state)?;
    if inner.ghub(false) {
        return Err("G HUB is running".into());
    }
    let m = inner.mouse.as_mut().ok_or("Mouse not connected.")?;
    let a = m.set_active_dpi_index(index);
    let b = m.set_live_dpi(dpi);
    a.or(b).map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_autostart(enabled: bool) -> Result<bool, String> {
    if enabled {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let val = format!("\"{}\" --tray", exe.display());
        quiet("reg", &["add", RUN_KEY, "/v", "Mouse33", "/t", "REG_SZ", "/d", &val, "/f"]);
    } else {
        quiet("reg", &["delete", RUN_KEY, "/v", "Mouse33", "/f"]);
    }
    Ok(autostart_enabled())
}

#[derive(Deserialize)]
struct PrefsPatch {
    close_to_tray: Option<bool>,
    battery: Option<Chemistry>,
}

#[tauri::command]
async fn set_prefs(app: AppHandle, state: tauri::State<'_, AppState>, patch: PrefsPatch) -> Result<Option<Battery>, String> {
    let mut inner = lock(&state)?;
    if let Some(c) = patch.close_to_tray {
        inner.prefs.close_to_tray = c;
    }
    if let Some(b) = patch.battery {
        inner.prefs.battery = b;
        if b != Chemistry::Auto {
            inner.prefs.seen_lithium = false;
        }
    }
    save_prefs(&inner.prefs);
    let b = if inner.mouse.is_some() && !inner.ghub(false) { read_battery(&mut inner) } else { None };
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(tray_tip(b.as_ref(), inner.mouse.is_some())));
    }
    Ok(b)
}

#[tauri::command]
async fn open_backups() -> Result<(), String> {
    let d = backups_dir();
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Command::new("explorer").arg(d).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

// ------------------------------------------------------------------ Vector 33 (Raw Accel)

#[derive(Serialize)]
struct VectorState {
    rawaccel: Option<rawaccel::Found>,
    error: Option<String>,
    log: Vec<serde_json::Value>,
}

/// Find Raw Accel (the given folder, the remembered one, or the usual places) and read it.
#[tauri::command]
async fn rawaccel_find(state: tauri::State<'_, AppState>, dir: Option<String>) -> Result<VectorState, String> {
    let mut inner = lock(&state)?;
    let want = dir.or_else(|| inner.prefs.rawaccel_dir.clone());
    let res = rawaccel::locate(want.as_deref())
        .or_else(|e| if want.is_some() { rawaccel::locate(None).map_err(|_| e) } else { Err(e) })
        .and_then(|d| rawaccel::read(&d));
    let log = inner.prefs.vector_log.clone();
    match res {
        Ok(f) => {
            if inner.prefs.rawaccel_dir.as_deref() != Some(f.dir.as_str()) {
                inner.prefs.rawaccel_dir = Some(f.dir.clone());
                save_prefs(&inner.prefs);
            }
            Ok(VectorState { rawaccel: Some(f), error: None, log })
        }
        Err(e) => Ok(VectorState { rawaccel: None, error: Some(e), log }),
    }
}

/// Write the four direction values into Raw Accel (backed up first) and load them.
#[tauri::command]
async fn rawaccel_apply(state: tauri::State<'_, AppState>, values: rawaccel::Values) -> Result<VectorState, String> {
    let mut inner = lock(&state)?;
    let dir = rawaccel::locate(inner.prefs.rawaccel_dir.as_deref())?;
    rawaccel::write_values(&dir, &values, &backups_dir(), stamp())?;
    let f = rawaccel::read(&dir)?;
    inner.prefs.rawaccel_dir = Some(f.dir.clone());
    save_prefs(&inner.prefs);
    Ok(VectorState { rawaccel: Some(f), error: None, log: inner.prefs.vector_log.clone() })
}

#[tauri::command]
async fn vector_log_add(state: tauri::State<'_, AppState>, entry: serde_json::Value) -> Result<Vec<serde_json::Value>, String> {
    let mut inner = lock(&state)?;
    inner.prefs.vector_log.push(entry);
    let n = inner.prefs.vector_log.len();
    if n > 20 {
        inner.prefs.vector_log.drain(..n - 20);
    }
    save_prefs(&inner.prefs);
    Ok(inner.prefs.vector_log.clone())
}

/// Only ever opens Raw Accel's official releases page.
#[tauri::command]
async fn open_rawaccel_page() -> Result<(), String> {
    Command::new("explorer").arg("https://github.com/a1xd/rawaccel/releases/latest").spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Called by the page once it has painted: show the window now (unless started in the tray).
#[tauri::command]
async fn ready(app: AppHandle) {
    if !START_HIDDEN.swap(true, Ordering::SeqCst) {
        show(&app);
    }
}

#[tauri::command]
async fn quit(app: AppHandle) {
    app.exit(0);
}

// ------------------------------------------------------------------ app

fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn main() {
    let start_hidden = std::env::args().any(|a| a == "--tray");
    START_HIDDEN.store(start_hidden, Ordering::SeqCst);
    let inner = Inner { mouse: None, loaded: None, prefs: load_prefs(), ghub_cache: None, battery: None };
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance_shim())
        .manage(AppState(Mutex::new(inner)))
        .invoke_handler(tauri::generate_handler![
            get_state, save, restore_factory, poll, preview_dpi, set_active_level, set_autostart, set_prefs, open_backups, ready, quit,
            rawaccel_find, rawaccel_apply, vector_log_add, open_rawaccel_page
        ])
        .setup(move |app| {
            let open = MenuItem::with_id(app, "open", "Open Mouse 33", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().cloned().expect("icon"))
                .tooltip("Mouse 33")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "open" => show(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        show(tray.app_handle());
                    }
                })
                .build(app)?;

            // Keep the tray battery reading fresh even with the window closed.
            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_secs(3));
                if let Ok(mut inner) = handle.state::<AppState>().0.lock() {
                    let v = snapshot(&mut inner, false);
                    update_tray(&handle, &v);
                }
                std::thread::sleep(Duration::from_secs(117));
            });

            if !start_hidden {
                // The page calls `ready` once it has painted (no flash of an empty frame);
                // this is only a fallback in case that never happens.
                let h = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(3000));
                    if !START_HIDDEN.swap(true, Ordering::SeqCst) {
                        show(&h);
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|w, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                let to_tray = w.app_handle().state::<AppState>().0.lock().map(|i| i.prefs.close_to_tray).unwrap_or(true);
                if to_tray {
                    api.prevent_close();
                    let _ = w.hide();
                } else {
                    w.app_handle().exit(0);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("failed to start Mouse 33");
}

/// Second launches (e.g. clicking the shortcut while it sits in the tray) just show the window.
fn tauri_plugin_single_instance_shim() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_single_instance::init(|app, _args, _cwd| show(app))
}
