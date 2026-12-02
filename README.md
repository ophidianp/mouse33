# Mouse 33 (desktop app)

A small Windows settings app for the Mouse 33 (a G305 board in a printed frame). It replaces
G HUB for this mouse: no ads, no account, no telemetry, nothing loaded from the network.

**Download:** [Mouse 33 1.0.1 installer](https://github.com/ophidianp/mouse33/releases/tag/v1.0.1) (Windows 10/11, x64).
The installer isn't code-signed, so SmartScreen may ask you to confirm ("More info" → "Run anyway").
More about the mouse itself: https://ophidianp.github.io/mouse33/

- **DPI**: up to 5 levels (200–12000, step 50), a startup level and a DPI-shift level. Click a level to switch to it live; dragging a slider previews it live.
- **Report rate**: 125 / 250 / 500 / 1000 Hz, shown as Endurance, Efficient, Balanced and Performance.
- **Buttons**: left, right, wheel click and the board's DPI button. Each can be a mouse button, DPI cycle / up / down / shift, scroll left / right, a media key, a keystroke with modifiers, or disabled. The G305's back and forward slots are never shown or changed.
- **Battery**: % and voltage from 0x1001, on an AAA curve (lithium or alkaline; Auto picks lithium once it has seen more than 1.6 V). Shown in the app and in the tray tooltip.
- **Tray**: closing the window sends it to the tray (you can turn that off). Optional Start with Windows, which launches it as `Mouse 33.exe --tray`.
- **Onboard memory**: everything is written to the mouse's own memory, so it keeps working with the app closed and on any PC.
- **Restore factory**: copies the read-only factory profile back into the user slot.
- **Vector 33**: a flick drill that measures whether your flicks overshoot left vs right or up vs down, or drift at an angle, then evens that out by writing four values into [Raw Accel](https://github.com/a1xd/rawaccel) (a signed driver you install yourself) through Raw Accel's own writer. It never touches games or injects input; your Raw Accel settings are backed up before every change, and there's an Undo.
- **3D view**: the real model from the website. Drag to orbit; click a part to remap it. A part lights up and presses down when you press the real button, the wheel turns when you scroll, and *Look inside* scrubs the same explode animation as the site.

## Layout

```
hidpp/      HID++ 2.0 transport (lib.rs), profile layout + CRC (profile.rs), G305 operations (mouse.rs)
app/        Tauri 2 shell: commands, tray, autostart, prefs, backups (src/main.rs)
ui/         plain HTML/CSS/JS. api.js = Tauri invoke() or the mock backend; scene.js = three.js view;
            pcb.js = the G305 board, rebuilt from photos (layout in pcb-layout.js)
models/     mouse33.glb, the source model that vendor.mjs unpacks
tools/      vendor.mjs (copies three.js, fonts and the unpacked model into ui/), make_icon.mjs,
            pcb_photo.mjs (maps features picked off the board photos to mm -> ui/pcb-layout.js)
```

## Build

The project path is long, so build into a short target dir (otherwise you get LNK1104 from the 260-character path limit):

```powershell
npm install
npm run vendor
cd app
$env:CARGO_TARGET_DIR = 'C:\m33t'; cargo tauri build --no-bundle
```

The exe ends up at `C:\m33t\release\mouse33.exe`. `cargo test -p hidpp` runs the profile, CRC and battery-curve tests. Drop `--no-bundle` to also build the installer, which lands in `C:\m33t\release\bundle\nsis\`.

The vendored files (`ui/vendor`, `ui/fonts`, `ui/model`) are committed, so `npm install` and `npm run vendor` are only needed if you change three.js, the fonts or the model. `npm run vendor` does three things:

- Copies three.js r171 and the 4 addons the app uses into `ui/vendor`.
- Copies the three site fonts (Inter, Inter Tight, JetBrains Mono) into `ui/fonts`.
- Unpacks `models/mouse33.glb` (or `../models/mouse33.glb` in the full project) from Draco into a plain glTF, `.bin` and `.webp` in `ui/model`. Draco needs WASM and blob URLs, which the CSP blocks.

## Preview without the mouse

```powershell
npm run preview
```

Then open http://localhost:5191. Outside Tauri, `ui/api.js` swaps in a mock backend. Add `?mock=ghub`, `off`, `readonly`, `rom`, `host` or `lowbatt` to the URL to see those states. Press **D** to simulate the physical DPI button.

## Safety model

- **G HUB:** while any `lghub*.exe` process runs, the app does not open the receiver at all. It shows a "G HUB is open" screen until you quit G HUB.
- **Read-only fallback:** a profile is only editable if its CRC-16/CCITT is valid and its DPI and report rate values are plausible. Otherwise the app is read-only and says why.
- **Before every write:**
  - the profile sector is re-read and must still match what was loaded;
  - the new bytes must pass the same checks;
  - every sector about to change is copied to `%APPDATA%\Mouse33\backups`. That is the loaded profile, the target slot if it's different, and the directory if it will be rewritten.
- **During a write:** every sector is read back and compared. Sectors at 0x0100 and above (ROM) are never written. There are no firmware updates.
- **Left click:** a save that would leave no button on Left click is refused.
- **Factory profile:** if the mouse is on its factory profile, the first save copies it into the first user slot and enables that slot in the directory. A directory with a bad CRC stops the save.
