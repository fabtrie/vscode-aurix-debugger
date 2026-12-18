//! A simulated board that gets flashed, and a client of its session. Core events reach every
//! session of a process: a test file has one test that programs the flash.

#![allow(dead_code)]

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::mpsc::channel;
use std::sync::Arc;
use std::thread;

use serde_json::{json, Value};

use aurix_core::{Server, ServerHandle};
use symbols::Symbols;
use tcf::Shared;

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap()
}

pub fn tcl_path(p: &Path) -> String {
    p.to_string_lossy().trim_start_matches(r"\\?\").replace('\\', "/")
}

/// The simulated TC37x with the real board cfg, initialized, served on its own thread.
pub fn server() -> ServerHandle {
    let (tx, rx) = channel();
    thread::spawn(move || {
        let s = Server::new();
        s.cx().with(|c| {
            c.adapter_override = Some("sim".into());
        });
        aurix_core::cfgs::load_device(&s.cx(), "TC37x").unwrap();
        s.interp.eval_global(aurix_core::sim::SIM_BOARD_SETTINGS).unwrap();
        s.interp.eval_global(&format!("script {}", jim::quote(&tcl_path(&repo().join("tc37x_fs26_example.cfg"))))).unwrap();
        s.interp.eval_global("hsm ready_ms 0").unwrap();
        s.interp.eval_global("init").unwrap();
        tx.send(s.handle()).unwrap();
        s.run();
    });
    rx.recv().unwrap()
}

/// A TCF connection: a VS Code debug session.
pub struct Client(pub TcpStream, pub u32);

impl Client {
    pub fn command(&mut self, service: &str, command: &str, args: &[Value]) -> Vec<String> {
        self.1 += 1;
        let token = self.1.to_string();
        let mut msg = Vec::new();
        for f in ["C", &token, service, command].into_iter().map(str::to_string).chain(args.iter().map(Value::to_string)) {
            msg.extend_from_slice(f.as_bytes());
            msg.push(0);
        }
        msg.extend_from_slice(&[3, 1]);
        self.0.write_all(&msg).unwrap();
        loop {
            let mut m = Vec::new();
            while !m.ends_with(&[3, 1]) {
                let mut b = [0u8; 1];
                self.0.read_exact(&mut b).unwrap();
                m.push(b[0]);
            }
            let fields: Vec<String> = m[..m.len() - 2].split(|&b| b == 0).map(|f| String::from_utf8_lossy(f).into_owned()).collect();
            if fields[0] == "R" && fields[1] == token {
                return fields[2..].to_vec();
            }
        }
    }

    pub fn map(&mut self, core: &str, elf: &Path) {
        let r = self.command("MemoryMap", "set", &[json!(core), json!([{ "FileName": tcl_path(elf) }])]);
        assert_eq!(r[0], "", "{r:?}");
    }

    pub fn tcl(&mut self, cmd: &str) {
        let r = self.command("Tcl", "eval", &[json!(cmd)]);
        assert_eq!(r[0], "", "{cmd}: {r:?}");
    }
}

/// The two builds of the test program: the same addresses, other code and symbols.
pub fn built(opt: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../symbols/testdata/cpp_test_{opt}.elf"))
}

/// "Links" a build in place. The test ELF files differ in length, so also in their stamps.
pub fn build(opt: &str, to: &Path) {
    std::fs::write(to, std::fs::read(built(opt)).unwrap()).unwrap();
}

pub fn loaded(sh: &Shared, core: &str) -> (usize, Arc<Symbols>) {
    sh.symbols_for(core).expect("symbols").elfs[0].clone()
}

pub fn is_build(s: &Symbols, opt: &str) -> bool {
    s.elf == Symbols::load(&built(opt)).unwrap().elf
}
