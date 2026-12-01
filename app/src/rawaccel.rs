//! Vector 33's link to Raw Accel (https://github.com/a1xd/rawaccel), a signed mouse driver the
//! user installs themselves. We never touch the driver directly: we edit four values in the
//! first profile of Raw Accel's own settings.json and run its own `writer.exe settings.json`,
//! exactly what its GUI does. The file is backed up before every change.

use serde::{Deserialize, Serialize};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

const NO_WINDOW: u32 = 0x0800_0000;

/// The settings Vector 33 changes, matched by a piece of their key so both the 1.7 names
/// ("L/R output DPI ratio ...") and older ones ("L/R sensitivity ratio ...") work.
const KEYS: [(&str, &str); 4] = [("yx", "Y/X"), ("lr", "L/R"), ("ud", "U/D"), ("rot", "Degrees of rotation")];

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Values {
    pub yx: f64,
    pub lr: f64,
    pub ud: f64,
    pub rot: f64,
}

#[derive(Serialize)]
pub struct Found {
    pub dir: String,
    pub version: String,
    pub profile: String,
    pub values: Values,
    /// The profile's accel mode. Anything but "noaccel" makes gains depend on flick speed.
    pub accel: String,
    pub sens: Option<f64>,
}

fn candidates() -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = ["C:\\Tools\\RawAccel", "C:\\RawAccel", "C:\\Program Files\\RawAccel", "C:\\Program Files (x86)\\RawAccel"]
        .iter()
        .map(PathBuf::from)
        .collect();
    if let Some(home) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
        for sub in ["Desktop", "Documents", "Downloads", "OneDrive\\Desktop", "OneDrive\\Documents"] {
            let base = home.join(sub);
            v.push(base.join("RawAccel"));
            // Unzipped releases are named like RawAccel_v1.7.0
            if let Ok(rd) = std::fs::read_dir(&base) {
                for e in rd.flatten() {
                    let n = e.file_name().to_string_lossy().to_ascii_lowercase();
                    if n.starts_with("rawaccel") && e.path().is_dir() {
                        v.push(e.path());
                        v.push(e.path().join("RawAccel"));
                    }
                }
            }
        }
    }
    v
}

fn is_install(d: &Path) -> bool {
    d.join("writer.exe").is_file()
}

/// Use the given folder if it is a Raw Accel install, else look in the usual places.
pub fn locate(dir: Option<&str>) -> Result<PathBuf, String> {
    if let Some(d) = dir.filter(|d| !d.trim().is_empty()) {
        let p = PathBuf::from(d.trim());
        let p = if p.is_file() { p.parent().map(Path::to_path_buf).unwrap_or(p) } else { p };
        return if is_install(&p) { Ok(p) } else { Err(format!("No writer.exe in {}", p.display())) };
    }
    candidates().into_iter().find(|d| is_install(d)).ok_or_else(|| "Raw Accel wasn't found".into())
}

fn first_profile(j: &serde_json::Value) -> Option<&serde_json::Map<String, serde_json::Value>> {
    j.get("profiles")?.as_array()?.first()?.as_object()
}

fn pick(p: &serde_json::Map<String, serde_json::Value>, needle: &str) -> Option<f64> {
    p.iter().find(|(k, _)| k.contains(needle)).and_then(|(_, v)| v.as_f64())
}

pub fn read(dir: &Path) -> Result<Found, String> {
    let path = dir.join("settings.json");
    let text = std::fs::read_to_string(&path)
        .map_err(|_| "Raw Accel has no settings.json yet. Open Raw Accel once and click Apply.".to_string())?;
    let j: serde_json::Value = serde_json::from_str(&text).map_err(|e| format!("settings.json isn't valid JSON: {e}"))?;
    let p = first_profile(&j).ok_or("settings.json has no profile")?;
    let mut missing = vec![];
    let mut get = |id: &str, needle: &str| {
        pick(p, needle).unwrap_or_else(|| {
            missing.push(id.to_string());
            if id == "rot" { 0.0 } else { 1.0 }
        })
    };
    let values = Values { yx: get("yx", KEYS[0].1), lr: get("lr", KEYS[1].1), ud: get("ud", KEYS[2].1), rot: get("rot", KEYS[3].1) };
    if !missing.is_empty() {
        return Err(format!("This Raw Accel version's settings.json is missing {}. Update Raw Accel.", missing.join(", ")));
    }
    let accel = p
        .iter()
        .find(|(k, _)| k.contains("horizontal accel parameters") || k.starts_with("Whole"))
        .and_then(|(_, v)| v.get("mode"))
        .and_then(|m| m.as_str())
        .unwrap_or("unknown")
        .to_string();
    let sens = pick(p, "Output DPI").map(|d| d / 1000.0).or_else(|| pick(p, "Sensitivity multiplier"));
    Ok(Found {
        dir: dir.display().to_string(),
        version: j.get("version").and_then(|v| v.as_str()).unwrap_or("?").to_string(),
        profile: p.get("name").and_then(|v| v.as_str()).unwrap_or("default").to_string(),
        values,
        accel,
        sens,
    })
}

/// Replace the number after the first key containing `needle`, searching from `from`.
/// Editing the text (not re-serialising) keeps Raw Accel's key order and comments intact.
fn replace_number(text: &str, from: usize, needle: &str, value: f64) -> Result<String, String> {
    let rel = text[from..].find(needle).ok_or_else(|| format!("couldn't find \"{needle}\""))?;
    let at = from + rel;
    let close = at + text[at..].find('"').ok_or("bad key")?;
    let colon = close + text[close..].find(':').ok_or("bad key")?;
    let mut s = colon + 1;
    let b = text.as_bytes();
    while s < b.len() && (b[s] == b' ' || b[s] == b'\t' || b[s] == b'\r' || b[s] == b'\n') {
        s += 1;
    }
    let mut e = s;
    while e < b.len() && matches!(b[e], b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E') {
        e += 1;
    }
    if e == s {
        return Err(format!("\"{needle}\" isn't a number"));
    }
    let num = if value.fract() == 0.0 { format!("{value:.1}") } else { format!("{}", (value * 10000.0).round() / 10000.0) };
    Ok(format!("{}{}{}", &text[..s], num, &text[e..]))
}

fn sane(v: &Values) -> Result<(), String> {
    let ok = |x: f64| x.is_finite() && (0.5..=2.0).contains(&x);
    if !(ok(v.yx) && ok(v.lr) && ok(v.ud)) || !v.rot.is_finite() || v.rot.abs() > 20.0 {
        return Err("Those values are outside the safe range (ratios 0.5 to 2, rotation within ±20°).".into());
    }
    Ok(())
}

pub fn write_values(dir: &Path, v: &Values, backups: &Path, stamp: u64) -> Result<String, String> {
    sane(v)?;
    let path = dir.join("settings.json");
    let text = std::fs::read_to_string(&path).map_err(|e| format!("couldn't read settings.json: {e}"))?;
    std::fs::create_dir_all(backups).map_err(|e| format!("couldn't create the backups folder: {e}"))?;
    std::fs::write(backups.join(format!("{stamp}-rawaccel-settings.json")), &text).map_err(|e| format!("couldn't back up settings.json: {e}"))?;

    let from = text.find("\"profiles\"").ok_or("settings.json has no profiles")?;
    let mut out = text.clone();
    for (id, needle) in KEYS {
        let x = match id { "yx" => v.yx, "lr" => v.lr, "ud" => v.ud, _ => v.rot };
        out = replace_number(&out, from, needle, x)?;
    }
    // Make sure the result parses and holds exactly what we meant before it replaces the file.
    let j: serde_json::Value = serde_json::from_str(&out).map_err(|e| format!("edit produced bad JSON: {e}"))?;
    let p = first_profile(&j).ok_or("edit lost the profile")?;
    let close = |a: Option<f64>, b: f64| a.map(|a| (a - b).abs() < 1e-3).unwrap_or(false);
    if !(close(pick(p, "Y/X"), v.yx) && close(pick(p, "L/R"), v.lr) && close(pick(p, "U/D"), v.ud) && close(pick(p, "Degrees of rotation"), v.rot)) {
        return Err("edit check failed; settings.json was not changed".into());
    }
    std::fs::write(&path, &out).map_err(|e| format!("couldn't write settings.json: {e}"))?;
    run_writer(dir)
}

/// Raw Accel's own tool: loads settings.json into the driver (takes about a second).
pub fn run_writer(dir: &Path) -> Result<String, String> {
    let out = Command::new(dir.join("writer.exe"))
        .arg("settings.json")
        .current_dir(dir)
        .creation_flags(NO_WINDOW)
        .output()
        .map_err(|e| format!("couldn't run writer.exe: {e}"))?;
    let msg = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)).trim().to_string();
    if out.status.success() {
        Ok(msg)
    } else {
        Err(if msg.is_empty() { format!("writer.exe failed ({})", out.status) } else { msg })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const SAMPLE: &str = "{\n \"version\": \"1.7.0\",\n \"profiles\": [\n  {\n   \"name\": \"default\",\n   \"Output DPI\": 1000.0,\n   \"Y/X output DPI ratio (vertical sens multiplier)\": 1.0,\n   \"L/R output DPI ratio (left sens multiplier)\": 1.0,\n   \"U/D output DPI ratio (up sens multiplier)\": 1.0,\n   \"Degrees of rotation\": 0.0,\n   \"Degrees of angle snapping\": 0.0\n  }\n ]\n}";

    #[test]
    fn edits_only_the_four_numbers() {
        let from = SAMPLE.find("\"profiles\"").unwrap();
        let mut t = SAMPLE.to_string();
        t = replace_number(&t, from, "Y/X", 1.0421).unwrap();
        t = replace_number(&t, from, "Degrees of rotation", -1.25).unwrap();
        assert!(t.contains("\"Y/X output DPI ratio (vertical sens multiplier)\": 1.0421,"));
        assert!(t.contains("\"Degrees of rotation\": -1.25,"));
        assert!(t.contains("\"Degrees of angle snapping\": 0.0"));
        assert!(t.contains("\"Output DPI\": 1000.0"));
        let _: serde_json::Value = serde_json::from_str(&t).unwrap();
    }

    #[test]
    fn refuses_wild_values() {
        assert!(sane(&Values { yx: 3.0, lr: 1.0, ud: 1.0, rot: 0.0 }).is_err());
        assert!(sane(&Values { yx: 1.0, lr: 1.0, ud: 1.0, rot: 30.0 }).is_err());
        assert!(sane(&Values { yx: 1.1, lr: 0.95, ud: 1.02, rot: -2.0 }).is_ok());
    }
}
