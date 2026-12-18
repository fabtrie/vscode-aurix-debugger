//! Which version of an ELF file the session uses: the one read when a session started or the one
//! programmed into the flash, never what a build has written to the file in between. Only that
//! version is kept in memory.

mod common;

use std::net::TcpStream;
use std::sync::{Arc, Weak};

use serde_json::{json, Value};

use aurix_core::image::{Image, Section};
use common::{build, is_build, loaded, server, tcl_path, Client};
use symbols::Symbols;

#[test]
fn symbols_are_those_of_the_flashed_program() {
    let h = server();
    let sh = tcf::session(h.clone());
    let port = tcf::listen(&sh, "127.0.0.1", 0).unwrap();
    let connect = || Client(TcpStream::connect(("127.0.0.1", port)).unwrap(), 0);
    let cores: Vec<String> = tcf::cores(&h).into_iter().filter(|c| c.tricore()).map(|c| c.id).collect();
    let dir = std::env::temp_dir().join(format!("aurix-flash-symbols-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let elf = dir.join("app.elf");
    let ort = dir.join("app.ort");
    build("O0", &elf);
    std::fs::write(&ort, "IMPLEMENTATION X { TASK { CTYPE \"int\" STATE, \"State\"; }, \"Tasks\"; };\nTASK T { STATE = \"1\"; };\n").unwrap();

    // A session starts: both cores use the file, loaded once.
    let mut vs = connect();
    vs.map(&cores[0], &elf);
    vs.map(&cores[1], &elf);
    let (n0, s0) = loaded(&sh, &cores[0]);
    assert!(is_build(&s0, "O0") && Arc::ptr_eq(&s0, &loaded(&sh, &cores[1]).1));
    let r = vs.command("AurixOS", "load", &[json!(tcl_path(&ort)), Value::Null]);
    assert_eq!(r[0], "", "{r:?}");
    let old: Weak<Symbols> = Arc::downgrade(&s0);
    drop(s0);

    // A build while it runs changes nothing, also not for a core mapped later or again.
    build("O2", &elf);
    vs.map(&cores[2], &elf);
    vs.map(&cores[0], &elf);
    for c in &cores[..3] {
        assert_eq!(loaded(&sh, c).0, n0);
    }
    // Not even without the file: the linker has deleted it, its output is not there yet.
    std::fs::remove_file(&elf).unwrap();
    vs.map(&cores[0], &elf);
    assert_eq!(loaded(&sh, &cores[0]).0, n0);
    build("O2", &elf);

    // Programming something else does not either.
    let hex = |name: &str, addr: u32| {
        let p = dir.join(name);
        std::fs::write(&p, Image::from_sections(vec![Section { addr, data: vec![0x55; 64] }]).to_ihex()).unwrap();
        tcl_path(&p)
    };
    vs.tcl(&format!("reset init; flash write_image erase {}", jim::quote(&hex("other.hex", 0x8010_0000))));
    assert_eq!(loaded(&sh, &cores[0]).0, n0);

    // Programming the build does, for every core, as soon as the command returns. Nothing of the
    // old version stays, and its symbol IDs do not name anything in the new one.
    vs.tcl(&format!("reset init; flash write_images erase {}", jim::quote(&tcl_path(&elf))));
    let (n1, s1) = loaded(&sh, &cores[0]);
    assert!(n1 != n0 && is_build(&s1, "O2"));
    assert!(cores[..3].iter().all(|c| loaded(&sh, c).0 == n1));
    assert!(sh.elf(n0).is_none());
    assert_eq!(old.strong_count(), 0, "the old version is still in memory");
    assert!(Arc::ptr_eq(&sh.orti.lock().unwrap().as_ref().unwrap().syms, &s1), "ORTI uses the new symbols");
    drop(s1);

    // The program as a HEX file: its ELF file is read then.
    build("O0", &elf);
    vs.tcl(&format!("reset init; flash write_image erase {}", jim::quote(&hex("app.hex", 0xA000_0100))));
    let (n2, s2) = loaded(&sh, &cores[0]);
    assert!(n2 != n1 && is_build(&s2, "O0"));
    drop(s2);

    // Another build, not programmed: the running session keeps its symbols, a new one reads it.
    build("O2", &elf);
    vs.map(&cores[0], &elf);
    assert_eq!(loaded(&sh, &cores[0]).0, n2);
    let mut vs2 = connect();
    vs2.map(&cores[0], &elf);
    assert!(is_build(&loaded(&sh, &cores[1]).1, "O2"));

    // A program whose symbols cannot be read: none, rather than those of the old one.
    std::fs::remove_file(&elf).unwrap();
    vs.tcl(&format!("reset init; flash write_image erase {}", jim::quote(&hex("app.hex", 0x8000_0100))));
    assert!(sh.symbols_for(&cores[0]).is_none());
    assert!(sh.orti.lock().unwrap().is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

/// What counts is what was programmed, not what the file holds when the programming is done.
#[test]
fn flashed_contents_win_over_the_file() {
    let dir = std::env::temp_dir().join(format!("aurix-flash-contents-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let elf = dir.join("app.elf");
    let mut store = tcf::SymbolStore::default();
    build("O0", &elf);
    store.assign("S0.D0.C0", std::slice::from_ref(&elf)).unwrap();
    build("O2", &elf);
    let (_, flashed) = aurix_core::image::ImageFile::new(&tcl_path(&elf)).read().unwrap();
    std::fs::write(&elf, b"half a link").unwrap();
    store.flashed(&[flashed]);
    assert!(is_build(&store.set("S0.D0.C0").unwrap().elfs[0].1, "O2"));
    let _ = std::fs::remove_dir_all(&dir);
}

/// However often a program is built and flashed: one version of it is in memory.
#[test]
fn memory_does_not_grow_with_the_builds() {
    let dir = std::env::temp_dir().join(format!("aurix-flash-often-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let elf = dir.join("app.elf");
    let mut store = tcf::SymbolStore::default();
    build("O0", &elf);
    for ctx in ["S0.D0.C0", "S0.D0.C1"] {
        store.assign(ctx, std::slice::from_ref(&elf)).unwrap();
    }
    store.set_run_cores(&elf, vec![1]);
    let mut versions = vec![Arc::downgrade(&store.set("S0.D0.C0").unwrap().elfs[0].1)];
    for i in 0..20 {
        build(["O2", "O0"][i % 2], &elf);
        let (_, flashed) = aurix_core::image::ImageFile::new(&tcl_path(&elf)).read().unwrap();
        store.flashed(&[flashed]);
        let (n, s) = store.set("S0.D0.C1").unwrap().elfs[0].clone();
        assert_eq!(store.run_cores(n), [1], "the cores that run it stay known");
        versions.push(Arc::downgrade(&s));
    }
    assert_eq!(versions.iter().filter(|v| v.strong_count() > 0).count(), 1);
    // A file no core uses any more is dropped as well.
    let other = dir.join("other.elf");
    build("O0", &other);
    for ctx in ["S0.D0.C0", "S0.D0.C1"] {
        store.assign(ctx, std::slice::from_ref(&other)).unwrap();
    }
    assert!(versions.iter().all(|v| v.strong_count() == 0));
    let _ = std::fs::remove_dir_all(&dir);
}
