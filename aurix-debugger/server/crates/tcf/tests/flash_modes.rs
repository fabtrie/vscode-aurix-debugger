//! The modes that keep addresses of the program, after another one was flashed.

mod common;

use std::net::TcpStream;
use std::path::Path;

use serde_json::{json, Value};

use aurix_core::image::{Image, Section};
use common::{build, built, server, tcl_path, Client};
use symbols::Symbols;

/// Reverse debugging and the automatic trace start anew for the flashed program: with its RAM
/// and its function addresses, or not at all.
#[test]
fn reverse_and_automatic_trace_are_set_up_for_the_flashed_program() {
    let h = server();
    let sh = tcf::session(h.clone());
    let port = tcf::listen(&sh, "127.0.0.1", 0).unwrap();
    let mut vs = Client(TcpStream::connect(("127.0.0.1", port)).unwrap(), 0);
    let core = tcf::cores(&h).into_iter().find(|c| c.idx == 0).unwrap().id;
    let dir = std::env::temp_dir().join(format!("aurix-flash-modes-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let elf = dir.join("app.elf");
    let flash = |vs: &mut Client, file: &Path| vs.tcl(&format!("reset init; flash write_images erase {}", jim::quote(&tcl_path(file))));
    let (o0, o2) = (Symbols::load(&built("O0")).unwrap(), Symbols::load(&built("O2")).unwrap());
    let regions = || h.call(|cx| cx.with(|c| c.reverse.cfg.as_ref().map(|r| r.regions.iter().map(|r| (r.start, r.len)).collect::<Vec<_>>()))).unwrap();
    let auto = || h.call(|cx| cx.with(|c| (c.mcds.auto.clone(), c.mcds.auto_steps))).unwrap();

    // What the mode saves for each build, switched on afresh.
    let mut saved = Vec::new();
    for opt in ["O2", "O0"] {
        build(opt, &elf);
        flash(&mut vs, &elf);
        vs.map(&core, &elf);
        tcf::reverse::enable_cmd(&sh, &json!({ "Context": core })).unwrap();
        saved.push(regions().unwrap());
        tcf::reverse::disable_cmd(&sh).unwrap();
    }
    assert_ne!(saved[0], saved[1], "the builds differ in their RAM");

    // Reverse debugging, on for O0: the history goes, the regions become those of O2.
    tcf::reverse::enable_cmd(&sh, &json!({ "Context": core, "History": 7 })).unwrap();
    vs.tcl("step");
    assert_eq!(tcf::reverse::status_cmd(&sh).unwrap()["Checkpoints"], 1);
    build("O2", &elf);
    flash(&mut vs, &elf);
    let st = tcf::reverse::status_cmd(&sh).unwrap();
    assert_eq!((&st["Enabled"], &st["Checkpoints"], &st["History"]), (&json!(true), &json!(0), &json!(7)), "{st}");
    assert_eq!(regions().as_ref(), Some(&saved[0]));
    // Switched off it stays off.
    tcf::reverse::disable_cmd(&sh).unwrap();
    flash(&mut vs, &elf);
    assert!(regions().is_none());

    // The automatic trace of a function: at its address in the new program.
    let address = |s: &Symbols, name: &str| s.functions_named(name).first().map(|f| (f.low, f.high - f.low));
    let of = |f: &symbols::Function| (f.name.clone(), address(&o2, &f.name));
    let moved = o0.functions.iter().map(of).find(|(n, a)| a.is_some() && *a != address(&o0, n)).expect("a function that moved").0;
    let gone = o0.functions.iter().map(of).find(|(_, a)| a.is_none()).expect("a function that O2 has not").0;
    let filter = || match auto().0.map(|c| c.kind) {
        Some(mcds::Kind::Program { filter: Some(r), .. }) => Some((r.start, r.len)),
        _ => None,
    };
    let trace = |ranges: Value| tcf::trace::auto_cmd(&sh, &json!({ "Config": { "Kind": "program", "Ranges": [ranges], "Stop": "halt" }, "Steps": true })).unwrap();
    build("O0", &elf);
    flash(&mut vs, &elf);
    trace(json!({ "Function": moved }));
    assert_eq!(filter(), address(&o0, &moved));
    build("O2", &elf);
    flash(&mut vs, &elf);
    assert_eq!((filter(), auto().1), (address(&o2, &moved), true));
    // A range given by address is the user's.
    trace(json!({ "Start": 0x8000_0100u32, "Len": 64 }));
    flash(&mut vs, &elf);
    assert_eq!(filter(), Some((0x8000_0100, 64)));
    // A function the new program has not: off, rather than tracing something else.
    build("O0", &elf);
    flash(&mut vs, &elf);
    trace(json!({ "Function": gone }));
    build("O2", &elf);
    flash(&mut vs, &elf);
    assert_eq!(auto(), (None, false));
    // One set from Tcl after one of the session's is not touched.
    trace(json!({ "Function": moved }));
    vs.tcl("mcds auto -program -stop halt");
    let set = auto();
    flash(&mut vs, &elf);
    assert!(set.0.is_some() && auto() == set);
    vs.tcl("mcds auto off");

    // Without the new program's symbols its RAM is not known: reverse debugging is off.
    tcf::reverse::enable_cmd(&sh, &json!({ "Context": core })).unwrap();
    let hex = dir.join("app.hex");
    std::fs::write(&hex, Image::from_sections(vec![Section { addr: 0x8000_0100, data: vec![0x55; 64] }]).to_ihex()).unwrap();
    std::fs::remove_file(&elf).unwrap();
    flash(&mut vs, &hex);
    assert!(regions().is_none());
    let _ = std::fs::remove_dir_all(&dir);
}
