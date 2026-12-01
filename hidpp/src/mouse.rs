//! High-level G305 operations on top of the HID++ transport.

use crate::profile::{crc_valid, seal, Binding, DpiRange, Profile};
use crate::{feature as f, Device, Error, Receiver, Result};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct Battery {
    pub percent: u8,
    pub millivolts: Option<u16>,
    pub charging: bool,
    /// Which discharge curve the percentage came from: "lithium", "alkaline", "li-ion" or "reported".
    pub curve: &'static str,
}

/// Which AAA chemistry to assume when turning cell voltage into a percentage.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Chemistry {
    /// Lithium if the cell has ever read above 1.6 V (alkaline never does), else alkaline.
    #[default]
    Auto,
    Lithium,
    Alkaline,
}

/// Above this a cell can only be lithium (Li-FeS2). Fresh alkaline sits at ~1.55-1.6 V.
pub const LITHIUM_MV: u16 = 1600;

#[derive(Debug, Clone, Copy)]
pub struct OnboardDesc {
    pub profile_format: u8,
    pub profile_count: u8,
    pub button_count: u8,
    pub sector_size: u16,
}

pub struct LoadedProfile {
    pub sector: u16,
    pub is_rom: bool,
    pub profile: Profile,
    pub buttons: Vec<PhysButton>,
}

pub struct Mouse {
    pub dev: Device,
    pub name: String,
    pub receiver_pid: u16,
    pub protocol: (u8, u8),
    pub desc: Option<OnboardDesc>,
    pub range: DpiRange,
    pub rates_ms: Vec<u8>,
}

/// AAA lithium (Li-FeS2, e.g. Energizer L92) under a light mouse load: millivolts -> percent.
/// Very flat for most of its life, then a steep knee near the end.
pub fn aaa_lithium_percent(mv: u16) -> u8 {
    const CURVE: &[(u16, u8)] = &[
        (1750, 100), (1650, 96), (1580, 88), (1530, 76), (1490, 62), (1450, 46),
        (1410, 32), (1360, 20), (1300, 11), (1220, 5), (1100, 1), (1000, 0),
    ];
    interp(mv, CURVE)
}

/// AAA alkaline under a light mouse load: millivolts -> percent. Close to linear.
pub fn aaa_alkaline_percent(mv: u16) -> u8 {
    const CURVE: &[(u16, u8)] = &[
        (1580, 100), (1500, 92), (1440, 82), (1380, 70), (1320, 57), (1270, 45),
        (1220, 34), (1170, 23), (1120, 14), (1070, 7), (1020, 3), (950, 0),
    ];
    interp(mv, CURVE)
}

/// Single Li-ion cell: millivolts -> percent (in case a rechargeable mouse is paired instead).
fn liion_percent(mv: u16) -> u8 {
    const CURVE: &[(u16, u8)] = &[
        (4150, 100), (4000, 85), (3900, 72), (3800, 55), (3700, 35),
        (3600, 15), (3500, 5), (3400, 0),
    ];
    interp(mv, CURVE)
}

fn interp(mv: u16, curve: &[(u16, u8)]) -> u8 {
    if mv >= curve[0].0 {
        return 100;
    }
    for w in curve.windows(2) {
        let ((v1, p1), (v0, p0)) = (w[0], w[1]);
        if mv >= v0 {
            let t = (mv - v0) as f32 / (v1 - v0) as f32;
            return (p0 as f32 + t * (p1 as f32 - p0 as f32)).round() as u8;
        }
    }
    0
}

/// A button Mouse 33 physically has, and which profile slot it lives in.
#[derive(Debug, Clone, Serialize)]
pub struct PhysButton {
    /// Index into the profile's button table.
    pub index: usize,
    /// Part id shared with the 3D view: "left", "right", "wheel", "dpi".
    pub part: &'static str,
    pub label: &'static str,
}

/// Mouse 33 keeps the G305 board but only exposes left, right, the wheel click and the
/// board's DPI button. The G305 side buttons (back/forward) have no pads on the frame, so
/// their slots are never offered and stay byte-for-byte as they are.
const MOUSE33_PARTS: &[(&str, &str, usize)] = &[
    ("left", "Left click", 0),
    ("right", "Right click", 1),
    ("wheel", "Wheel click", 2),
    ("dpi", "DPI button", 5),
];

fn part_for(b: &Binding) -> Option<&'static str> {
    Some(match b {
        Binding::Mouse { button: 1 } => "left",
        Binding::Mouse { button: 2 } => "right",
        Binding::Mouse { button: 3 } => "wheel",
        Binding::Special { code: 3..=7 } => "dpi",
        _ => return None,
    })
}

/// Find each physical button's slot, using what the factory profile binds to it
/// (falls back to the usual G305 slot order).
pub fn physical_buttons(rom: Option<&Profile>, count: usize) -> Vec<PhysButton> {
    MOUSE33_PARTS
        .iter()
        .filter_map(|&(part, label, fallback)| {
            let from_rom = rom.and_then(|p| (0..count.min(p.button_count)).find(|&i| part_for(&p.binding(i)) == Some(part)));
            let index = from_rom.unwrap_or(fallback);
            (index < count).then_some(PhysButton { index, part, label })
        })
        .collect()
}

pub struct Directory {
    pub raw: Vec<u8>,
    /// (sector, enabled) for each user profile.
    pub entries: Vec<(u16, bool)>,
}

impl Mouse {
    pub fn connect() -> Result<Mouse> {
        let rx = Receiver::open()?;
        let receiver_pid = rx.pid;
        let mut dev = Device::find(rx)?;
        let protocol = dev.ping()?;
        let name = dev.name().unwrap_or_else(|_| "Logitech mouse".into());

        let desc = dev.call(f::ONBOARD_PROFILES, 0, &[]).ok().map(|d| OnboardDesc {
            profile_format: d[1],
            profile_count: d[3],
            button_count: d[5],
            sector_size: u16::from_be_bytes([d[7], d[8]]),
        });

        let range = Self::read_dpi_range(&mut dev).unwrap_or(DpiRange { min: 200, max: 12000, step: 50 });
        let rates_ms = dev
            .call(f::REPORT_RATE, 0, &[])
            .map(|r| (0..8).filter(|i| r[0] & (1 << i) != 0).map(|i| i + 1).collect())
            .unwrap_or_else(|_| vec![1, 2, 4, 8]);

        Ok(Mouse { dev, name, receiver_pid, protocol, desc, range, rates_ms })
    }

    fn read_dpi_range(dev: &mut Device) -> Result<DpiRange> {
        let r = dev.call(f::ADJUSTABLE_DPI, 1, &[0])?;
        let mut vals = Vec::new();
        let mut step = 0;
        for c in r[1..15].chunks(2) {
            let v = u16::from_be_bytes([c[0], c[1]]);
            if v == 0 {
                break;
            }
            if v >> 13 == 0b111 {
                step = v & 0x1FFF;
            } else {
                vals.push(v);
            }
        }
        let (min, max) = (*vals.iter().min().ok_or(Error::Protocol("empty DPI list".into()))?, *vals.iter().max().unwrap());
        Ok(DpiRange { min, max, step: if step == 0 { 50 } else { step } })
    }

    /// Battery level. `seen_lithium` lets Auto remember a lithium cell after it sags below 1.6 V.
    pub fn battery(&mut self, chem: Chemistry, seen_lithium: bool) -> Option<Battery> {
        if let Ok(r) = self.dev.call(f::UNIFIED_BATTERY, 1, &[]) {
            return Some(Battery { percent: r[0].min(100), millivolts: None, charging: r[2] == 1 || r[2] == 2, curve: "reported" });
        }
        let r = self.dev.call(f::BATTERY_VOLTAGE, 0, &[]).ok()?;
        let mv = u16::from_be_bytes([r[0], r[1]]);
        let charging = r[2] & 0x80 != 0;
        if mv > 2500 {
            return Some(Battery { percent: liion_percent(mv), millivolts: Some(mv), charging, curve: "li-ion" });
        }
        let lithium = match chem {
            Chemistry::Lithium => true,
            Chemistry::Alkaline => false,
            Chemistry::Auto => seen_lithium || mv >= LITHIUM_MV,
        };
        let (percent, curve) = if lithium { (aaa_lithium_percent(mv), "lithium") } else { (aaa_alkaline_percent(mv), "alkaline") };
        Some(Battery { percent, millivolts: Some(mv), charging, curve })
    }

    pub fn live_dpi(&mut self) -> Result<u16> {
        let r = self.dev.call(f::ADJUSTABLE_DPI, 2, &[0])?;
        Ok(u16::from_be_bytes([r[1], r[2]]))
    }

    pub fn set_live_dpi(&mut self, dpi: u16) -> Result<()> {
        let [h, l] = self.range.snap(dpi).to_be_bytes();
        self.dev.call(f::ADJUSTABLE_DPI, 3, &[0, h, l]).map(|_| ())
    }

    /// 1 = onboard (profile in mouse memory), 2 = host (software controls it).
    pub fn mode(&mut self) -> Result<u8> {
        Ok(self.dev.call(f::ONBOARD_PROFILES, 2, &[])?[0])
    }

    pub fn set_mode(&mut self, mode: u8) -> Result<()> {
        self.dev.call(f::ONBOARD_PROFILES, 1, &[mode]).map(|_| ())
    }

    pub fn active_dpi_index(&mut self) -> Result<u8> {
        Ok(self.dev.call(f::ONBOARD_PROFILES, 11, &[])?[0])
    }

    pub fn set_active_dpi_index(&mut self, i: u8) -> Result<()> {
        self.dev.call(f::ONBOARD_PROFILES, 12, &[i]).map(|_| ())
    }

    fn desc(&self) -> Result<OnboardDesc> {
        self.desc.ok_or(Error::Unsupported(f::ONBOARD_PROFILES))
    }

    pub fn read_sector(&mut self, sector: u16) -> Result<Vec<u8>> {
        let size = self.desc()?.sector_size as usize;
        if size < 16 {
            return Err(Error::Protocol(format!("odd sector size {size}")));
        }
        let mut out = vec![0u8; size];
        let mut off = 0usize;
        while off < size {
            let o = off.min(size - 16);
            let [sh, sl] = sector.to_be_bytes();
            let [oh, ol] = (o as u16).to_be_bytes();
            let r = self.dev.call(f::ONBOARD_PROFILES, 5, &[sh, sl, oh, ol])?;
            out[o..o + 16].copy_from_slice(&r);
            off += 16;
        }
        Ok(out)
    }

    fn call_retry(&mut self, func: u8, params: &[u8]) -> Result<[u8; 16]> {
        let mut tries = 0;
        loop {
            match self.dev.call(f::ONBOARD_PROFILES, func, params) {
                Err(Error::Device(8)) if tries < 5 => {
                    tries += 1;
                    std::thread::sleep(std::time::Duration::from_millis(40));
                }
                other => return other,
            }
        }
    }

    /// Write a whole sector, then read it back to make sure it landed.
    pub fn write_sector(&mut self, sector: u16, data: &[u8]) -> Result<()> {
        let size = self.desc()?.sector_size as usize;
        if data.len() != size || sector >= 0x0100 {
            return Err(Error::Protocol("refusing to write: bad sector or size".into()));
        }
        let [sh, sl] = sector.to_be_bytes();
        let [zh, zl] = (size as u16).to_be_bytes();
        self.call_retry(6, &[sh, sl, 0, 0, zh, zl])?;
        for chunk in data.chunks(16) {
            let mut c = [0u8; 16];
            c[..chunk.len()].copy_from_slice(chunk);
            self.call_retry(7, &c)?;
        }
        self.call_retry(8, &[])?;
        let back = self.read_sector(sector)?;
        if back != data {
            return Err(Error::Protocol("write verify failed: mouse memory doesn't match".into()));
        }
        Ok(())
    }

    /// Profile directory (sector 0). `Ok(None)` = blank (never written).
    /// A directory with a bad checksum is an error: we won't build on it.
    pub fn directory(&mut self) -> Result<Option<Directory>> {
        let raw = self.read_sector(0x0000)?;
        if !crc_valid(&raw) {
            if raw.iter().all(|&b| b == 0xFF) || raw.iter().all(|&b| b == 0) {
                return Ok(None);
            }
            return Err(Error::Protocol("profile directory checksum doesn't match".into()));
        }
        let mut entries = Vec::new();
        for e in raw[..raw.len() - 2].chunks_exact(4) {
            let s = u16::from_be_bytes([e[0], e[1]]);
            if s == 0xFFFF {
                break;
            }
            entries.push((s, e[2] != 0));
        }
        Ok(if entries.is_empty() { None } else { Some(Directory { raw, entries }) })
    }

    pub fn current_profile_sector(&mut self) -> Result<u16> {
        let r = self.dev.call(f::ONBOARD_PROFILES, 4, &[])?;
        Ok(u16::from_be_bytes([r[0], r[1]]))
    }

    pub fn set_current_profile(&mut self, sector: u16) -> Result<()> {
        let [h, l] = sector.to_be_bytes();
        self.dev.call(f::ONBOARD_PROFILES, 3, &[h, l]).map(|_| ())
    }

    /// The factory (read-only) profile, if readable.
    pub fn rom_profile(&mut self) -> Option<(u16, Vec<u8>)> {
        for s in [0x0101u16, 0x0100] {
            if let Ok(raw) = self.read_sector(s) {
                if crc_valid(&raw) {
                    return Some((s, raw));
                }
            }
        }
        None
    }

    /// Find and validate the profile the mouse is using right now.
    pub fn load_profile(&mut self) -> Result<std::result::Result<LoadedProfile, String>> {
        let desc = self.desc()?;
        let buttons = (desc.button_count as usize).clamp(1, 16);

        let mut sector = self.current_profile_sector().unwrap_or(0);
        if sector == 0 || sector == 0xFFFF {
            sector = match self.directory() {
                Ok(Some(d)) => d.entries.iter().find(|e| e.1).map(|e| e.0).unwrap_or(0x0101),
                _ => 0x0101,
            };
        }
        let rom = self.rom_profile();
        let raw = match &rom {
            Some((s, r)) if *s == sector || sector >= 0x0100 => {
                sector = *s;
                r.clone()
            }
            _ => self.read_sector(sector)?,
        };

        let rom_parsed = rom.as_ref().and_then(|(_, r)| Profile::parse(r.clone(), buttons, &self.range).ok());
        let phys = physical_buttons(rom_parsed.as_ref(), buttons);

        Ok(Profile::parse(raw, buttons, &self.range).map(|profile| LoadedProfile {
            sector,
            is_rom: sector >= 0x0100,
            profile,
            buttons: phys,
        }))
    }

    /// Where a save will land. A user profile is rewritten in place. If the mouse is on its
    /// factory (ROM) profile, the first user slot from the directory is used and the
    /// directory is rewritten too (returned so it can be backed up first).
    pub fn plan_store(&mut self, loaded: &LoadedProfile) -> Result<(u16, Option<Directory>)> {
        if !loaded.is_rom {
            return Ok((loaded.sector, None));
        }
        let dir = self.directory()?;
        let target = dir
            .as_ref()
            .and_then(|d| d.entries.first().map(|e| e.0))
            .filter(|s| *s > 0 && *s < 0x0100)
            .unwrap_or(1);
        Ok((target, dir))
    }

    /// Write new profile bytes to `target` (from `plan_store`) and make the mouse use it.
    pub fn store_profile(&mut self, loaded: &LoadedProfile, target: u16, dir: Option<&Directory>, mut raw: Vec<u8>) -> Result<u16> {
        let desc = self.desc()?;
        if target == 0 || target >= 0x0100 {
            return Err(Error::Protocol(format!("refusing to write sector 0x{target:04X}")));
        }
        seal(&mut raw);
        self.write_sector(target, &raw)?;
        if loaded.is_rom {
            // Directory: our profile enabled, other slots left as they were.
            let mut d = vec![0xFFu8; desc.sector_size as usize];
            let entries: Vec<(u16, bool)> = match dir {
                Some(dir) => dir.entries.iter().map(|&(s, en)| (s, en || s == target)).collect(),
                None => (1..=desc.profile_count.max(1) as u16).map(|s| (s, s == target)).collect(),
            };
            if entries.len() * 4 + 4 > d.len() {
                return Err(Error::Protocol("profile directory too long".into()));
            }
            for (i, (s, en)) in entries.iter().enumerate() {
                let [h, l] = s.to_be_bytes();
                d[4 * i..4 * i + 4].copy_from_slice(&[h, l, *en as u8, 0]);
            }
            seal(&mut d);
            self.write_sector(0x0000, &d)?;
        }
        // Make the mouse use (and reload) the stored profile.
        let _ = self.set_mode(1);
        let _ = self.set_current_profile(target);
        Ok(target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aaa_curves() {
        assert_eq!(aaa_lithium_percent(1800), 100);
        assert_eq!(aaa_lithium_percent(900), 0);
        assert_eq!(aaa_alkaline_percent(1600), 100);
        assert_eq!(aaa_alkaline_percent(900), 0);
        // The same voltage reads fuller on alkaline: lithium sits higher all its life.
        assert!(aaa_alkaline_percent(1400) > aaa_lithium_percent(1400));
        for curve in [aaa_lithium_percent as fn(u16) -> u8, aaa_alkaline_percent] {
            let mut last = 0;
            for mv in (900..1800).step_by(10) {
                let p = curve(mv);
                assert!(p >= last, "curve not monotonic at {mv}");
                last = p;
            }
        }
    }

    #[test]
    fn physical_slots() {
        let b = physical_buttons(None, 6);
        let idx: Vec<_> = b.iter().map(|b| (b.part, b.index)).collect();
        assert_eq!(idx, vec![("left", 0), ("right", 1), ("wheel", 2), ("dpi", 5)]);
        // Never offers the G305 side buttons.
        assert!(b.iter().all(|b| b.index != 3 && b.index != 4));
    }
}
