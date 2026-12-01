//! Read-only probe: prints everything we can learn from the mouse.
use hidpp::{feature as f, *};

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02X}")).collect::<Vec<_>>().join(" ")
}

fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let api = hidapi::HidApi::new()?;
    for i in api.device_list().filter(|i| i.vendor_id() == LOGITECH_VID) {
        println!(
            "hid {:04X} if={} page={:04X} usage={:04X}",
            i.product_id(), i.interface_number(), i.usage_page(), i.usage()
        );
    }
    drop(api);

    let rx = Receiver::open()?;
    println!("receiver pid {:04X}", rx.pid);
    let mut d = Device::find(rx)?;
    println!("device index {}  protocol {:?}", d.index, d.ping()?);
    println!("name: {:?}", d.name().ok());
    for (i, id, flags, ver) in d.list_features()? {
        println!("  feat #{i:2} 0x{id:04X} flags={flags:02X} v{ver}");
    }

    if let Ok(r) = d.call(f::BATTERY_VOLTAGE, 0, &[]) {
        println!("battery voltage: {} mV flags={:02X}  raw {}", u16::from_be_bytes([r[0], r[1]]), r[2], hex(&r));
    }
    if let Ok(r) = d.call(f::UNIFIED_BATTERY, 1, &[]) {
        println!("unified battery: {}% raw {}", r[0], hex(&r));
    }
    if let Ok(r) = d.call(f::ADJUSTABLE_DPI, 0, &[]) {
        println!("dpi sensors: {}", r[0]);
        println!("dpi list: {}", hex(&d.call(f::ADJUSTABLE_DPI, 1, &[0])?));
        println!("dpi current: {}", hex(&d.call(f::ADJUSTABLE_DPI, 2, &[0])?));
    }
    if let Ok(r) = d.call(f::REPORT_RATE, 0, &[]) {
        println!("report rate list: {}", hex(&r));
        println!("report rate current: {}", hex(&d.call(f::REPORT_RATE, 1, &[])?));
    }
    if let Ok(r) = d.call(f::EXT_REPORT_RATE, 0, &[]) {
        println!("ext report rate list: {}", hex(&r));
    }
    if let Ok(desc) = d.call(f::ONBOARD_PROFILES, 0, &[]) {
        println!("onboard desc: {}", hex(&desc));
        println!("onboard mode: {}", hex(&d.call(f::ONBOARD_PROFILES, 2, &[])?));
        println!("current profile: {}", hex(&d.call(f::ONBOARD_PROFILES, 4, &[])?));
        println!("current dpi idx: {:?}", d.call(f::ONBOARD_PROFILES, 11, &[]).map(|r| hex(&r)));
        let sector_size = u16::from_be_bytes([desc[7], desc[8]]);
        let dump = |d: &mut Device, sector: u16| {
            println!("-- sector 0x{sector:04X}");
            let mut off = 0u16;
            while off < sector_size {
                let o = off.min(sector_size - 16);
                match d.call(f::ONBOARD_PROFILES, 5, &[(sector >> 8) as u8, sector as u8, (o >> 8) as u8, o as u8]) {
                    Ok(r) => println!("  {o:04X}: {}", hex(&r)),
                    Err(e) => { println!("  {o:04X}: {e}"); break; }
                }
                off += 16;
            }
        };
        dump(&mut d, 0x0000);
        dump(&mut d, 0x0001);
        dump(&mut d, 0x0100);
    }
    for id in [f::REPROG_CONTROLS] {
        if let Ok(r) = d.call(id, 0, &[]) {
            println!("reprog controls count {}", r[0]);
            for i in 0..r[0] {
                println!("  ctrl {i}: {}", hex(&d.call(id, 1, &[i])?));
            }
        }
    }
    Ok(())
}
