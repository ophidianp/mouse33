//! Minimal HID++ 2.0 transport for Logitech LIGHTSPEED receivers.
//!
//! Only what Mouse 33 needs: open the receiver's long-report collection,
//! send a request to a paired device, and match the reply by feature,
//! function and software id (so traffic from other apps is ignored).

pub mod mouse;
pub mod profile;

use hidapi::{HidApi, HidDevice};
use std::collections::HashMap;
use std::fmt;
use std::time::{Duration, Instant};

pub const LOGITECH_VID: u16 = 0x046D;
const REPORT_LONG: u8 = 0x11;
const LONG_LEN: usize = 20;
/// Software id stamped on our requests (1..15). G HUB uses others.
const SW_ID: u8 = 0x0B;

/// Known receiver product ids. Mouse 33 only targets LIGHTSPEED receivers.
pub const RECEIVER_PIDS: &[u16] = &[0xC539, 0xC53A, 0xC53D, 0xC53F, 0xC541, 0xC545, 0xC547];

pub mod feature {
    pub const ROOT: u16 = 0x0000;
    pub const FEATURE_SET: u16 = 0x0001;
    pub const FIRMWARE: u16 = 0x0003;
    pub const DEVICE_NAME: u16 = 0x0005;
    pub const RESET: u16 = 0x0020;
    pub const BATTERY_VOLTAGE: u16 = 0x1001;
    pub const UNIFIED_BATTERY: u16 = 0x1004;
    pub const REPROG_CONTROLS: u16 = 0x1B04;
    pub const ADJUSTABLE_DPI: u16 = 0x2201;
    pub const REPORT_RATE: u16 = 0x8060;
    pub const EXT_REPORT_RATE: u16 = 0x8061;
    pub const ONBOARD_PROFILES: u16 = 0x8100;
}

#[derive(Debug)]
pub enum Error {
    Hid(String),
    NoReceiver,
    Timeout,
    /// HID++ 2.0 error code returned by the device.
    Device(u8),
    Unsupported(u16),
    Protocol(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Hid(e) => write!(f, "USB error: {e}"),
            Error::NoReceiver => write!(f, "LIGHTSPEED receiver not found"),
            Error::Timeout => write!(f, "mouse did not answer (asleep or off?)"),
            Error::Device(c) => write!(f, "mouse returned error {} ({})", c, err_name(*c)),
            Error::Unsupported(id) => write!(f, "mouse does not support feature 0x{id:04X}"),
            Error::Protocol(s) => write!(f, "{s}"),
        }
    }
}
impl std::error::Error for Error {}

impl From<hidapi::HidError> for Error {
    fn from(e: hidapi::HidError) -> Self {
        Error::Hid(e.to_string())
    }
}

pub fn err_name(code: u8) -> &'static str {
    match code {
        1 => "unknown",
        2 => "invalid argument",
        3 => "out of range",
        4 => "hardware error",
        5 => "logitech internal",
        6 => "invalid feature index",
        7 => "invalid function",
        8 => "busy",
        9 => "unsupported",
        _ => "?",
    }
}

pub type Result<T> = std::result::Result<T, Error>;

pub struct Receiver {
    dev: HidDevice,
    pub pid: u16,
}

impl Receiver {
    /// Open the HID++ long-report collection of the first LIGHTSPEED receiver.
    pub fn open() -> Result<Self> {
        let api = HidApi::new()?;
        for info in api.device_list() {
            if info.vendor_id() == LOGITECH_VID
                && RECEIVER_PIDS.contains(&info.product_id())
                && info.usage_page() == 0xFF00
                && info.usage() == 0x0002
            {
                let dev = info.open_device(&api)?;
                return Ok(Receiver { dev, pid: info.product_id() });
            }
        }
        Err(Error::NoReceiver)
    }

    /// Send one long request and wait for the matching reply.
    pub fn request(&self, dev_idx: u8, feat_idx: u8, func: u8, params: &[u8]) -> Result<[u8; 16]> {
        let mut buf = [0u8; LONG_LEN];
        buf[0] = REPORT_LONG;
        buf[1] = dev_idx;
        buf[2] = feat_idx;
        buf[3] = (func << 4) | SW_ID;
        let n = params.len().min(16);
        buf[4..4 + n].copy_from_slice(&params[..n]);

        // Drop anything stale so we don't mistake it for our answer.
        let mut junk = [0u8; 64];
        while matches!(self.dev.read_timeout(&mut junk, 0), Ok(k) if k > 0) {}

        self.dev.write(&buf)?;
        let deadline = Instant::now() + Duration::from_millis(1500);
        let mut rx = [0u8; 64];
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(Error::Timeout);
            }
            let k = self.dev.read_timeout(&mut rx, left.as_millis().max(1) as i32)?;
            if k < 7 || rx[1] != dev_idx {
                continue;
            }
            // HID++ 2.0 error: [11, dev, FF, feat, func|sw, code]
            if rx[2] == 0xFF && rx[3] == feat_idx && rx[4] == buf[3] {
                return Err(Error::Device(rx[5]));
            }
            // HID++ 1.0 style error on the long channel: [.., 8F, feat, func|sw, code]
            if rx[2] == 0x8F && rx[3] == feat_idx && rx[4] == buf[3] {
                return Err(Error::Device(rx[5]));
            }
            if rx[0] == REPORT_LONG && rx[2] == feat_idx && rx[3] == buf[3] {
                let mut out = [0u8; 16];
                out.copy_from_slice(&rx[4..20]);
                return Ok(out);
            }
        }
    }
}

/// A HID++ 2.0 device paired to the receiver (the mouse).
pub struct Device {
    pub rx: Receiver,
    pub index: u8,
    features: HashMap<u16, u8>,
}

impl Device {
    /// Find the first paired device that answers HID++ 2.0.
    pub fn find(rx: Receiver) -> Result<Self> {
        let mut last = Error::Timeout;
        for idx in 1..=6u8 {
            match rx.request(idx, 0, 1, &[0, 0, 0x5A]) {
                Ok(r) if r[2] == 0x5A && r[0] >= 2 => {
                    return Ok(Device { rx, index: idx, features: HashMap::new() });
                }
                Ok(_) => {}
                Err(e) => last = e,
            }
        }
        Err(last)
    }

    /// Protocol version (major, minor).
    pub fn ping(&self) -> Result<(u8, u8)> {
        let r = self.rx.request(self.index, 0, 1, &[0, 0, 0x5A])?;
        Ok((r[0], r[1]))
    }

    /// Resolve a feature id to its index (cached). Errors if unsupported.
    pub fn feature(&mut self, id: u16) -> Result<u8> {
        if let Some(&i) = self.features.get(&id) {
            return Ok(i);
        }
        let r = self.rx.request(self.index, 0, 0, &[(id >> 8) as u8, id as u8])?;
        if r[0] == 0 && id != feature::ROOT {
            return Err(Error::Unsupported(id));
        }
        self.features.insert(id, r[0]);
        Ok(r[0])
    }

    pub fn has(&mut self, id: u16) -> bool {
        self.feature(id).is_ok()
    }

    /// Call function `func` of feature `id`.
    pub fn call(&mut self, id: u16, func: u8, params: &[u8]) -> Result<[u8; 16]> {
        let idx = self.feature(id)?;
        self.rx.request(self.index, idx, func, params)
    }

    /// List all (index, feature id, flags, version).
    pub fn list_features(&mut self) -> Result<Vec<(u8, u16, u8, u8)>> {
        let count = self.call(feature::FEATURE_SET, 0, &[])?[0];
        let mut v = Vec::new();
        for i in 1..=count {
            let r = self.call(feature::FEATURE_SET, 1, &[i])?;
            let id = u16::from_be_bytes([r[0], r[1]]);
            self.features.insert(id, i);
            v.push((i, id, r[2], r[3]));
        }
        Ok(v)
    }

    pub fn name(&mut self) -> Result<String> {
        let len = self.call(feature::DEVICE_NAME, 0, &[])?[0] as usize;
        let mut s = Vec::new();
        while s.len() < len {
            let r = self.call(feature::DEVICE_NAME, 1, &[s.len() as u8])?;
            s.extend_from_slice(&r[..(len - s.len()).min(16)]);
        }
        Ok(String::from_utf8_lossy(&s).trim_end_matches('\0').to_string())
    }
}

/// CRC-16/CCITT-FALSE, as used by onboard profile sectors.
pub fn crc_ccitt(data: &[u8]) -> u16 {
    let mut crc: u16 = 0xFFFF;
    for &b in data {
        crc ^= (b as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 { (crc << 1) ^ 0x1021 } else { crc << 1 };
        }
    }
    crc
}
