//! Onboard profile sector layout (HID++ feature 0x8100, profile formats 1-5).
//!
//! Layout of a 256-byte profile sector (offsets in bytes):
//!   0      report rate, in ms (1 = 1000 Hz, 8 = 125 Hz)
//!   1      default DPI slot
//!   2      DPI-shift slot
//!   3..13  five DPI values, u16 (little-endian on known devices)
//!   13..16 profile colour
//!   16     power mode
//!   17     angle snapping
//!   28..32 power-save / power-off timeouts
//!   32..96 16 button bindings, 4 bytes each
//!   96..160 16 G-shift bindings
//!   160..208 name (UCS-2)
//!   last 2 CRC-16/CCITT, big-endian
//!
//! Every write keeps the bytes we don't understand exactly as they were.

use crate::crc_ccitt;
use serde::{Deserialize, Serialize};

pub const OFF_RATE: usize = 0;
pub const OFF_DEFAULT_DPI: usize = 1;
pub const OFF_SHIFT_DPI: usize = 2;
pub const OFF_DPI: usize = 3;
pub const OFF_BUTTONS: usize = 32;
pub const DPI_SLOTS: usize = 5;
pub const MAX_BUTTONS: usize = 16;

/// What a button does. Serialized for the UI.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Binding {
    /// Mouse button 1..=16 (1 left, 2 right, 3 middle, 4 back, 5 forward).
    Mouse { button: u8 },
    /// Keyboard key: HID usage + modifier bits (1 ctrl, 2 shift, 4 alt, 8 win).
    Key { mods: u8, key: u8 },
    /// Consumer-control usage (media keys).
    Consumer { code: u16 },
    /// Mouse function: 1/2 tilt, 3 DPI up, 4 DPI down, 5 DPI cycle, 7 DPI shift...
    Special { code: u8 },
    Disabled,
    /// Anything else (macros written by G HUB etc). Kept byte-for-byte.
    Raw { bytes: [u8; 4] },
}

impl Binding {
    pub fn decode(b: [u8; 4]) -> Binding {
        match b[0] {
            0x80 => match b[1] {
                0x01 => {
                    let mask = u16::from_be_bytes([b[2], b[3]]);
                    if mask.count_ones() == 1 {
                        Binding::Mouse { button: mask.trailing_zeros() as u8 + 1 }
                    } else {
                        Binding::Raw { bytes: b }
                    }
                }
                0x02 => Binding::Key { mods: b[2], key: b[3] },
                0x03 => Binding::Consumer { code: u16::from_be_bytes([b[2], b[3]]) },
                _ => Binding::Raw { bytes: b },
            },
            0x90 => Binding::Special { code: b[1] },
            0xFF => Binding::Disabled,
            _ => Binding::Raw { bytes: b },
        }
    }

    pub fn encode(&self) -> [u8; 4] {
        match *self {
            Binding::Mouse { button } => {
                let m = 1u16 << (button.clamp(1, 16) - 1);
                let [h, l] = m.to_be_bytes();
                [0x80, 0x01, h, l]
            }
            Binding::Key { mods, key } => [0x80, 0x02, mods, key],
            Binding::Consumer { code } => {
                let [h, l] = code.to_be_bytes();
                [0x80, 0x03, h, l]
            }
            Binding::Special { code } => [0x90, code, 0x00, 0x00],
            Binding::Disabled => [0xFF, 0xFF, 0xFF, 0xFF],
            Binding::Raw { bytes } => bytes,
        }
    }
}

/// The parts of a profile Mouse 33 edits.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    pub report_rate_ms: u8,
    /// 1..=5 active DPI levels, in order.
    pub dpi_levels: Vec<u16>,
    pub default_index: u8,
    pub shift_index: u8,
    pub buttons: Vec<Binding>,
}

/// A raw profile sector plus how to read it.
#[derive(Debug, Clone)]
pub struct Profile {
    pub raw: Vec<u8>,
    pub dpi_le: bool,
    pub button_count: usize,
}

#[derive(Debug, Clone)]
pub struct DpiRange {
    pub min: u16,
    pub max: u16,
    pub step: u16,
}

impl DpiRange {
    pub fn ok(&self, v: u16) -> bool {
        v >= self.min && v <= self.max && (self.step == 0 || (v - self.min) % self.step == 0 || v % self.step == 0)
    }
    pub fn snap(&self, v: u16) -> u16 {
        let v = v.clamp(self.min, self.max);
        if self.step == 0 {
            return v;
        }
        let s = self.step as u32;
        let snapped = ((v as u32 + s / 2) / s) * s;
        (snapped as u16).clamp(self.min, self.max)
    }
}

pub fn crc_valid(raw: &[u8]) -> bool {
    let n = raw.len();
    n >= 4 && crc_ccitt(&raw[..n - 2]) == u16::from_be_bytes([raw[n - 2], raw[n - 1]])
}

pub fn seal(raw: &mut [u8]) {
    let n = raw.len();
    let [h, l] = crc_ccitt(&raw[..n - 2]).to_be_bytes();
    raw[n - 2] = h;
    raw[n - 1] = l;
}

fn dpi_slot(raw: &[u8], i: usize, le: bool) -> u16 {
    let b = [raw[OFF_DPI + 2 * i], raw[OFF_DPI + 2 * i + 1]];
    if le { u16::from_le_bytes(b) } else { u16::from_be_bytes(b) }
}

fn empty(v: u16) -> bool {
    v == 0 || v == 0xFFFF
}

impl Profile {
    /// Validate and wrap a sector. Returns a reason if it doesn't look like
    /// a profile we can safely edit.
    pub fn parse(raw: Vec<u8>, button_count: usize, range: &DpiRange) -> Result<Profile, String> {
        if raw.len() < 160 {
            return Err(format!("profile sector too small ({} bytes)", raw.len()));
        }
        if !crc_valid(&raw) {
            return Err("profile checksum doesn't match".into());
        }
        let plausible = |le: bool| {
            let vals: Vec<u16> = (0..DPI_SLOTS).map(|i| dpi_slot(&raw, i, le)).collect();
            vals.iter().any(|v| !empty(*v)) && vals.iter().all(|v| empty(*v) || range.ok(*v))
        };
        let dpi_le = match (plausible(true), plausible(false)) {
            (true, _) => true,
            (false, true) => false,
            _ => return Err("DPI values in the profile don't look valid".into()),
        };
        let rate = raw[OFF_RATE];
        if !(1..=8).contains(&rate) {
            return Err(format!("unexpected report rate byte {rate}"));
        }
        Ok(Profile { raw, dpi_le, button_count: button_count.clamp(1, MAX_BUTTONS) })
    }

    pub fn binding(&self, i: usize) -> Binding {
        let o = OFF_BUTTONS + 4 * i;
        Binding::decode([self.raw[o], self.raw[o + 1], self.raw[o + 2], self.raw[o + 3]])
    }

    pub fn settings(&self) -> Settings {
        let mut levels = Vec::new();
        let mut map = [0u8; DPI_SLOTS]; // slot -> compacted index
        for i in 0..DPI_SLOTS {
            let v = dpi_slot(&self.raw, i, self.dpi_le);
            map[i] = levels.len() as u8;
            if !empty(v) {
                levels.push(v);
            }
        }
        let n = levels.len().max(1) as u8;
        let idx = |slot: u8| map.get(slot as usize).copied().unwrap_or(0).min(n - 1);
        Settings {
            report_rate_ms: self.raw[OFF_RATE],
            default_index: idx(self.raw[OFF_DEFAULT_DPI]),
            shift_index: idx(self.raw[OFF_SHIFT_DPI]),
            dpi_levels: levels,
            buttons: (0..self.button_count).map(|i| self.binding(i)).collect(),
        }
    }

    /// Produce new sector bytes with `s` applied. Untouched bytes are kept.
    pub fn apply(&self, s: &Settings, range: &DpiRange) -> Result<Vec<u8>, String> {
        if s.dpi_levels.is_empty() || s.dpi_levels.len() > DPI_SLOTS {
            return Err("need 1 to 5 DPI levels".into());
        }
        if ![1u8, 2, 4, 8].contains(&s.report_rate_ms) {
            return Err("report rate must be 125, 250, 500 or 1000 Hz".into());
        }
        let mut raw = self.raw.clone();
        raw[OFF_RATE] = s.report_rate_ms;
        let n = s.dpi_levels.len() as u8;
        raw[OFF_DEFAULT_DPI] = s.default_index.min(n - 1);
        raw[OFF_SHIFT_DPI] = s.shift_index.min(n - 1);
        for i in 0..DPI_SLOTS {
            let v = s.dpi_levels.get(i).map(|v| range.snap(*v)).unwrap_or(0);
            let b = if self.dpi_le { v.to_le_bytes() } else { v.to_be_bytes() };
            raw[OFF_DPI + 2 * i] = b[0];
            raw[OFF_DPI + 2 * i + 1] = b[1];
        }
        for (i, b) in s.buttons.iter().enumerate().take(self.button_count) {
            let o = OFF_BUTTONS + 4 * i;
            raw[o..o + 4].copy_from_slice(&b.encode());
        }
        seal(&mut raw);
        Ok(raw)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn range() -> DpiRange {
        DpiRange { min: 200, max: 12000, step: 50 }
    }

    fn sample() -> Vec<u8> {
        let mut raw = vec![0xFFu8; 256];
        raw[0] = 1;
        raw[1] = 1;
        raw[2] = 0;
        for (i, d) in [400u16, 800, 1600, 3200, 6400].iter().enumerate() {
            raw[3 + 2 * i..5 + 2 * i].copy_from_slice(&d.to_le_bytes());
        }
        let btn = [[0x80, 1, 0, 1], [0x80, 1, 0, 2], [0x80, 1, 0, 4], [0x80, 1, 0, 8], [0x80, 1, 0, 0x10], [0x90, 5, 0, 0]];
        for (i, b) in btn.iter().enumerate() {
            raw[32 + 4 * i..36 + 4 * i].copy_from_slice(b);
        }
        seal(&mut raw);
        raw
    }

    #[test]
    fn crc_known_vector() {
        assert_eq!(crc_ccitt(b"123456789"), 0x29B1);
    }

    #[test]
    fn roundtrip() {
        let p = Profile::parse(sample(), 6, &range()).unwrap();
        assert!(p.dpi_le);
        let s = p.settings();
        assert_eq!(s.dpi_levels, vec![400, 800, 1600, 3200, 6400]);
        assert_eq!(s.default_index, 1);
        assert_eq!(s.buttons[0], Binding::Mouse { button: 1 });
        assert_eq!(s.buttons[4], Binding::Mouse { button: 5 });
        assert_eq!(s.buttons[5], Binding::Special { code: 5 });
        // Unchanged settings must reproduce the exact bytes.
        assert_eq!(p.apply(&s, &range()).unwrap(), p.raw);
    }

    #[test]
    fn edit() {
        let p = Profile::parse(sample(), 6, &range()).unwrap();
        let mut s = p.settings();
        s.dpi_levels = vec![1234, 2500];
        s.default_index = 1;
        s.report_rate_ms = 8;
        s.buttons[3] = Binding::Key { mods: 1, key: 0x06 };
        let raw = p.apply(&s, &range()).unwrap();
        assert!(crc_valid(&raw));
        let q = Profile::parse(raw, 6, &range()).unwrap().settings();
        assert_eq!(q.dpi_levels, vec![1250, 2500]); // snapped to step 50
        assert_eq!(q.report_rate_ms, 8);
        assert_eq!(q.default_index, 1);
        assert_eq!(q.buttons[3], Binding::Key { mods: 1, key: 0x06 });
    }

    #[test]
    fn rejects_bad_crc() {
        let mut raw = sample();
        raw[5] ^= 1;
        assert!(Profile::parse(raw, 6, &range()).is_err());
    }
}
