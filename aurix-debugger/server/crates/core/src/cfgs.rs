//! The cfg scripts that are part of the server (`aurix-debugger/cfg/`), compiled in.
//!
//! [`load_device`] sets a session up for a device (`--device TC38x`) before any cfg of the board
//! runs: the device's file (`tc38x.cfg`: JTAG IDs, cores, flash), then `tc3xx_ocds.cfg`, which creates
//! the targets and flash banks from it. Policies like `fs26_sbc.cfg` are loaded by name (`script`).

use std::path::Path;

use jim::CmdResult;

use crate::{commands, Cx};

/// The devices: name as in the launch configuration, file name, text.
const DEVICES: &[(&str, &str, &str)] = &[
    ("TC33x", "tc33x.cfg", include_str!("../../../../cfg/tc33x.cfg")),
    ("TC33xEXT", "tc33xext.cfg", include_str!("../../../../cfg/tc33xext.cfg")),
    ("TC35x", "tc35x.cfg", include_str!("../../../../cfg/tc35x.cfg")),
    ("TC36x", "tc36x.cfg", include_str!("../../../../cfg/tc36x.cfg")),
    ("TC37x", "tc37x.cfg", include_str!("../../../../cfg/tc37x.cfg")),
    ("TC37xEXT", "tc37xext.cfg", include_str!("../../../../cfg/tc37xext.cfg")),
    ("TC38x", "tc38x.cfg", include_str!("../../../../cfg/tc38x.cfg")),
    ("TC39x", "tc39x.cfg", include_str!("../../../../cfg/tc39x.cfg")),
];

const OCDS: &str = "tc3xx_ocds.cfg";
const OCDS_TEXT: &str = include_str!("../../../../cfg/tc3xx_ocds.cfg");

/// Scripts a cfg may load by name (`script fs26_sbc.cfg`, `set tc3xx_sbc fs26`).
const POLICIES: &[(&str, &str)] = &[("fs26_sbc.cfg", include_str!("../../../../cfg/fs26_sbc.cfg"))];

/// Probe driver and DAP clock unless a cfg or the launch configuration chooses others.
const DEFAULT_DRIVER: &str = "tas_client";
const DEFAULT_SPEED_KHZ: u32 = 5000;

/// The device names [`load_device`] takes.
pub fn device_names() -> Vec<&'static str> {
    DEVICES.iter().map(|d| d.0).collect()
}

/// Selects the default probe driver (`--adapter` overrides it as any `adapter driver`) and DAP clock.
/// First, because scripts ask for the driver while they load.
pub fn set_defaults(cx: &Cx) -> Result<(), String> {
    if cx.with(|c| c.adapter_name.is_none()) {
        commands::select_driver(cx, DEFAULT_DRIVER)?;
    }
    cx.with(|c| {
        c.adapter_settings.speed_khz.get_or_insert(DEFAULT_SPEED_KHZ);
    });
    Ok(())
}

/// Sets the session up for `device` (case-insensitive): targets, flash banks, TL1 sync.
pub fn load_device(cx: &Cx, device: &str) -> Result<(), String> {
    let Some((_, file, text)) = DEVICES.iter().find(|d| d.0.eq_ignore_ascii_case(device.trim())) else {
        return Err(format!("unknown device '{device}', the server supports: {}", device_names().join(", ")));
    };
    set_defaults(cx)?;
    eval(cx, file, text)?;
    eval(cx, OCDS, OCDS_TEXT).map(|_| ())
}

/// Runs the policy script `name` if the server brings it (by its plain file name).
pub fn run_policy(cx: &Cx, name: &str) -> Option<CmdResult> {
    POLICIES.iter().find(|p| p.0 == name).map(|(file, text)| eval(cx, file, text))
}

/// With LF line ends whatever the checkout has: Tcl does this for a file, but a `\` before CRLF in a
/// text continues no line.
fn eval(cx: &Cx, file: &str, text: &str) -> CmdResult {
    cx.interp.eval_source(file, &text.replace("\r\n", "\n"))
}

/// Why `script`/`find` must not load `name`. A copy of `tc3xx_ocds.cfg` from before it was part of the
/// server would replace the procs of the loaded one, and the safety-SBC policy would silently not run.
pub fn refused(name: &str) -> Option<String> {
    (file_name(name) == OCDS).then(|| format!("{OCDS} is part of the server and already loaded for the device: remove this line ({name})"))
}

/// What to do instead, for a script of OpenOCD that is not there.
pub fn missing_hint(name: &str) -> &'static str {
    let dir = name.split(['/', '\\']).next().unwrap_or("");
    if matches!(dir, "board" | "target" | "interface") || DEVICES.iter().any(|d| d.1 == file_name(name)) {
        " (OpenOCD's scripts are not part of the server: the device setting, e.g. \"device\": \"TC38x\", sets the chip up)"
    } else {
        ""
    }
}

fn file_name(name: &str) -> &str {
    Path::new(name).file_name().and_then(|n| n.to_str()).unwrap_or(name)
}
