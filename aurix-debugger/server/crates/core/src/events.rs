//! Events broadcast from the core thread to frontends.

use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::image::FlashedFile;
use crate::target::DebugReason;

#[derive(Clone, Debug)]
pub enum Event {
    Halted { target: usize, name: String, reason: DebugReason, pc: Option<u32>, trigger: Option<usize> },
    Resumed { target: usize, name: String },
    /// A device reset was noticed (external or requested).
    ResetDetected,
    /// `reset` command finished.
    ResetDone,
    Examined { target: usize, name: String },
    /// A target has not been accessible for [`crate::target::UNREACHABLE_TIME`] (e.g. target not
    /// powered); it is accessible again with the next `Examined`.
    Unreachable { target: usize },
    /// What the probe reports about the target connection changed (`None`: it cannot tell).
    Health { health: Option<crate::adapter::LinkHealth> },
    /// The probe has been gone for longer than `probe_lost_timeout`: frontends end their sessions.
    ProbeLost { why: String },
    /// Memory written by a frontend (REST/MCP) the other frontends do not know about;
    /// `target` is the core whose view of memory was used.
    MemoryChanged { target: Option<usize>, addr: u32, len: u32 },
    /// A core register written by a frontend (REST/MCP) the other frontends do not know about.
    RegisterChanged { target: usize, name: String },
    /// Reverse debugging wrote an earlier state back into the halted `target` (registers and
    /// memory changed; the core stands at `pc`).
    Restored { target: usize, name: String, pc: Option<u32> },
    /// The files were programmed into the flash: what is known of the program on the chip (its
    /// symbols) is to be replaced.
    Flashed { files: Arc<Vec<FlashedFile>> },
    Log { text: String },
    /// Carries no news: a frontend sends it through the event stream to learn when everything
    /// emitted before it has been processed (see `tcf::Shared::flush_events`).
    Marker(u64),
    Shutdown,
}

static FLASHED: AtomicU64 = AtomicU64::new(0);

/// The number of [`Event::Flashed`] so far: shows whether a command has programmed the flash.
pub fn flashed_count() -> u64 {
    FLASHED.load(Ordering::SeqCst)
}

pub fn emit_flashed(files: Vec<FlashedFile>) {
    emit(Event::Flashed { files: Arc::new(files) });
    FLASHED.fetch_add(1, Ordering::SeqCst);
}

static SUBSCRIBERS: Mutex<Vec<Sender<Event>>> = Mutex::new(Vec::new());

pub fn subscribe() -> Receiver<Event> {
    let (tx, rx) = channel();
    SUBSCRIBERS.lock().unwrap().push(tx);
    rx
}

pub fn emit(ev: Event) {
    let mut subs = SUBSCRIBERS.lock().unwrap();
    subs.retain(|s| s.send(ev.clone()).is_ok());
}
