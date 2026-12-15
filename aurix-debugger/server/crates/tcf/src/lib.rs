//! TCF frontend: serves the VS Code aurix-tcf extension on top of the
//! protocol-neutral core ([`aurix_core::ServerHandle`]).
//!
//! Wire format: messages are `\0`-separated fields ending with `\x03\x01`.
//! Arguments and results are JSON; binary data is base64 in JSON strings.

mod breakpoints;
mod channel;
mod contexts;
mod disassembly;
mod expressions;
mod forwarder;
pub mod live;
mod osaware;
mod profile;
mod queue;
pub mod search;
mod stack;
mod stepping;
mod symstore;
pub mod trace;
pub mod reverse;
pub mod trace_insns;
pub mod trace_calls;
pub mod trace_history;
mod wire;

use std::collections::HashMap;
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::{Map, Value};

use aurix_core::unwind::Frame;
use aurix_core::{log_info, log_warn, ServerHandle};

use breakpoints::{BpTable, Resolver};
use channel::Writer;
use expressions::ExprTable;
pub use expressions::{evaluate_global, evaluate_in_frame, frame_locals, home_core, split_core, symbol_ref, Assigned, CoreSel, FrameLocal, GlobalError, GlobalValue};
pub use stack::{frames as stack_frames, MAX_FRAMES};
pub use symstore::{elf_id, CodeLocation, Elf, SymbolSet, SymbolStore};

pub use breakpoints::{access_bits, Bp, Instance, Kind};
pub use contexts::{core_id, cores, owning_core, CoreInfo, CONTAINER};

/// Owner of the breakpoints set through the REST/MCP API by a client that did not name itself
/// (TCF channel IDs start at 1). They stay armed when a TCF client disconnects. A named API
/// client gets its own owner ([`Shared::api_owner`]).
pub const API_OWNER: u64 = 0;

/// Session changes for frontends other than TCF (REST/MCP).
#[derive(Clone, Debug)]
pub enum SessionEvent {
    /// Breakpoint IDs added, changed or removed by any client.
    Breakpoints { added: Vec<String>, changed: Vec<String>, removed: Vec<String> },
}

/// Services announced in `Locator.Hello`.
pub const SERVICES: &[&str] = &[
    "Locator",
    "AurixOS",
    "AurixTrace",
    "AurixReverse",
    "ContextQuery",
    "RunControl",
    "Memory",
    "Registers",
    "Breakpoints",
    "StackTrace",
    "LineNumbers",
    "Symbols",
    "Expressions",
    "Disassembly",
    "MemoryMap",
    "ContextReset",
    "Tcl",
    "AurixTarget",
];

/// The `AurixTarget` health JSON: `{state, text, vrefMv?}`, or null when the probe cannot tell.
pub fn health_json(h: Option<aurix_core::adapter::LinkHealth>) -> serde_json::Value {
    match h {
        None => serde_json::Value::Null,
        Some(h) => {
            let mut v = serde_json::json!({ "state": h.state(), "text": h.text() });
            if let Some(mv) = h.vref_mv() {
                v["vrefMv"] = mv.into();
            }
            v
        }
    }
}

/// State shared by all TCF connections.
pub struct Shared {
    pub handle: ServerHandle,
    pub channels: Mutex<HashMap<u64, Writer>>,
    pub bps: Mutex<BpTable>,
    /// MemoryMap.set per context: the ELF files to load symbols from.
    pub memory_maps: Mutex<HashMap<String, serde_json::Value>>,
    pub symbols: Mutex<SymbolStore>,
    /// Unwound call stacks per target, valid until the target runs again.
    pub stacks: Mutex<HashMap<usize, Vec<Frame>>>,
    /// Targets doing a source-level step, with their cancel flag.
    pub stepping: Mutex<HashMap<usize, Arc<AtomicBool>>>,
    /// The last [`Event::Marker`] the forwarder processed, and the last one sent.
    pub marker_seen: AtomicU64,
    pub marker_sent: AtomicU64,
    pub exprs: Mutex<ExprTable>,
    /// The loaded ORTI file with its attributes planned, shared by every frontend. Handed out as
    /// an `Arc` so reading a large object table does not hold the lock while it talks to the core.
    pub orti: Mutex<Option<Arc<orti::Awareness>>>,
    /// Loads of an ORTI file started, and the one `orti` is from ([`Shared::store_orti`]).
    orti_started: AtomicU64,
    orti_stored: AtomicU64,
    /// The running task profiler, while one is started.
    pub profile: Mutex<Option<Arc<profile::Profile>>>,
    /// The last program recording, decoded with its register replay.
    pub trace: Mutex<Option<Arc<trace_insns::ProgramTrace>>>,
    /// Reverse debugging: the decoded recordings of the actions, by checkpoint ID (with the
    /// recording's stop time).
    pub reverse_cache: Mutex<HashMap<u64, (std::time::SystemTime, Arc<trace_insns::ProgramTrace>)>>,
    /// The code image of the last symbol set it was asked for ([`trace::Image::of`]).
    pub(crate) code_image: Mutex<Option<(Arc<symstore::SymbolSet>, Arc<trace::Image>)>>,
    /// The instruction trace of the whole reverse debugging history, while it is current.
    pub trace_history: Mutex<Option<Arc<trace_history::HistoryView>>>,
    /// The trace replay the debugger shows instead of the halted core, while one is active.
    pub replay: Mutex<Option<trace_insns::ReplayView>>,
    /// The live sets of every connection (`AurixTarget.setLiveSet`).
    pub live: Mutex<live::LiveSets>,
    /// Receivers of [`SessionEvent`]s (bounded: a receiver that does not keep up misses events).
    listeners: Mutex<Vec<SyncSender<SessionEvent>>>,
    /// Breakpoint owners of the named API clients (`X-Aurix-Client`).
    api_clients: Mutex<HashMap<String, u64>>,
    next_id: AtomicU64,
}

impl Shared {
    pub fn broadcast(&self, msg: &[u8]) {
        let chans: Vec<Writer> = self.channels.lock().unwrap().values().cloned().collect();
        for w in chans {
            w.send(msg);
        }
    }

    /// The start of a load of an ORTI file, for [`Self::store_orti`].
    pub fn orti_ticket(&self) -> u64 {
        self.orti_started.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Makes `aw` the session's OS awareness. Loads run beside each other (a thread each), so one
    /// that finishes after a load started later is refused: the last file asked for stays.
    pub fn store_orti(&self, ticket: u64, aw: orti::Awareness) -> Result<(), String> {
        let mut slot = self.orti.lock().unwrap();
        if self.orti_stored.load(Ordering::Relaxed) > ticket {
            return Err(format!("{}: another ORTI file was loaded meanwhile", aw.file.display()));
        }
        self.orti_stored.store(ticket, Ordering::Relaxed);
        *slot = Some(Arc::new(aw));
        Ok(())
    }

    pub fn subscribe(&self) -> Receiver<SessionEvent> {
        let (tx, rx) = sync_channel(256);
        self.listeners.lock().unwrap().push(tx);
        rx
    }

    fn notify(&self, ev: SessionEvent) {
        self.listeners.lock().unwrap().retain(|l| !matches!(l.try_send(ev.clone()), Err(TrySendError::Disconnected(_))));
    }

    fn announce(&self, added: &[Map<String, Value>], changed: &[Map<String, Value>], statuses: &[(String, Value)]) {
        if !added.is_empty() {
            self.broadcast(&wire::event("Breakpoints", "contextAdded", &[json(added)]));
        }
        if !changed.is_empty() {
            self.broadcast(&wire::event("Breakpoints", "contextChanged", &[json(changed)]));
        }
        for (id, st) in statuses {
            self.broadcast(&wire::event("Breakpoints", "status", &[json(id), st.to_string()]));
        }
        let ids = |l: &[Map<String, Value>]| l.iter().filter_map(|p| p.get("ID").and_then(Value::as_str).map(str::to_string)).collect::<Vec<_>>();
        if !statuses.is_empty() {
            self.notify(SessionEvent::Breakpoints { added: ids(added), changed: ids(changed), removed: vec![] });
        }
    }

    fn announce_removed(&self, removed: &[String]) {
        if !removed.is_empty() {
            self.broadcast(&wire::event("Breakpoints", "contextRemoved", &[json(removed)]));
            self.notify(SessionEvent::Breakpoints { added: vec![], changed: vec![], removed: removed.to_vec() });
        }
    }

    /// Adds or changes breakpoints of `owner` (TCF properties). With `replace_all`
    /// (`Breakpoints.set`), the other breakpoints of `owner` are removed.
    pub fn apply_breakpoints(&self, list: Vec<Map<String, Value>>, replace_all: bool, owner: u64) -> Result<(), String> {
        let mut added = Vec::new();
        let mut changed = Vec::new();
        let mut statuses = Vec::new();
        let removed: Vec<String>;
        let syms = |ctx: &str| self.symbols_for(ctx);
        let data = |c: &CoreInfo, text: &str| expressions::watch_range(self, c, text);
        let r = Resolver { syms: &syms, data: &data };
        {
            let mut t = self.bps.lock().unwrap();
            let new_ids: Vec<String> = list.iter().filter_map(|p| p.get("ID").and_then(Value::as_str).map(str::to_string)).collect();
            // Only the client's own breakpoints: another client's (or the API's) stay.
            removed = if replace_all {
                t.bps.iter().filter(|(id, b)| b.owner == owner && !new_ids.contains(id)).map(|(id, _)| id.clone()).collect()
            } else {
                vec![]
            };
            for id in &removed {
                t.remove(&self.handle, id);
            }
            for props in list {
                let unchanged = props
                    .get("ID")
                    .and_then(Value::as_str)
                    .and_then(|id| t.bps.get(id))
                    .is_some_and(|old| old.props == props);
                if unchanged {
                    continue;
                }
                // A change (e.g. enable) keeps the breakpoint with the client that created it.
                let own = props.get("ID").and_then(Value::as_str).and_then(|id| t.bps.get(id)).map_or(owner, |b| b.owner);
                let (id, existed) = t.insert(&self.handle, props, own, &r)?;
                let bp = &t.bps[&id];
                if bp.planted() || !bp.enabled() {
                    if existed {
                        changed.push(bp.props.clone());
                    } else {
                        added.push(bp.props.clone());
                    }
                }
                statuses.push((id.clone(), t.status(&id)));
            }
        }
        self.announce_removed(&removed);
        self.announce(&added, &changed, &statuses);
        Ok(())
    }

    /// Removes breakpoints by ID. Returns the IDs that existed.
    pub fn remove_breakpoints(&self, ids: Vec<String>) -> Vec<String> {
        let removed: Vec<String> = {
            let mut t = self.bps.lock().unwrap();
            ids.into_iter().filter(|id| t.remove(&self.handle, id)).collect()
        };
        self.announce_removed(&removed);
        removed
    }

    /// Removes the breakpoints of a closed channel or an ended API client: they must not stay
    /// armed. Returns their IDs.
    fn remove_owned(&self, owner: u64) -> Vec<String> {
        live::clear_owner(self, owner);
        let removed: Vec<String> = {
            let mut table = self.bps.lock().unwrap();
            let ids = table.owned_by(owner);
            for bid in &ids {
                table.remove(&self.handle, bid);
            }
            ids
        };
        self.announce_removed(&removed);
        removed
    }

    /// The breakpoint owner of the API client `client`, created on first use.
    pub fn api_owner(&self, client: &str) -> u64 {
        let mut m = self.api_clients.lock().unwrap();
        *m.entry(client.to_string()).or_insert_with(|| self.next_id.fetch_add(1, Ordering::Relaxed))
    }

    /// The API client an owner belongs to, if it is one.
    pub fn api_client_name(&self, owner: u64) -> Option<String> {
        self.api_clients.lock().unwrap().iter().find(|(_, o)| **o == owner).map(|(n, _)| n.clone())
    }

    /// Whether `owner` is the API: an anonymous or a named API client (not a TCF channel).
    pub fn is_api_owner(&self, owner: u64) -> bool {
        owner == API_OWNER || self.api_clients.lock().unwrap().values().any(|o| *o == owner)
    }

    /// Ends the API client `client`: removes its breakpoints and watchpoints. Returns their IDs.
    pub fn end_api_client(&self, client: &str) -> Vec<String> {
        let owner = self.api_clients.lock().unwrap().remove(client);
        owner.map(|o| self.remove_owned(o)).unwrap_or_default()
    }

    /// Re-plants the breakpoints that depend on symbols after symbol files changed.
    pub fn reresolve_breakpoints(&self) {
        let mut added = Vec::new();
        let mut statuses = Vec::new();
        {
            let syms = |ctx: &str| self.symbols_for(ctx);
            let data = |c: &CoreInfo, text: &str| expressions::watch_range(self, c, text);
            let mut t = self.bps.lock().unwrap();
            for id in t.reresolve(&self.handle, &Resolver { syms: &syms, data: &data }) {
                if t.bps[&id].planted() {
                    added.push(t.bps[&id].props.clone());
                }
                statuses.push((id.clone(), t.status(&id)));
            }
        }
        self.announce(&added, &[], &statuses);
    }

    /// All breakpoints by ID.
    pub fn breakpoints(&self) -> Vec<(String, Bp)> {
        self.bps.lock().unwrap().bps.iter().map(|(id, b)| (id.clone(), b.clone())).collect()
    }

    /// The core watchpoints the session's data breakpoints planted, as (target, watchpoint ID);
    /// any other one was set on the core directly (Tcl `wp`).
    pub fn session_watchpoints(&self) -> Vec<(usize, u32)> {
        self.bps.lock().unwrap().core_watchpoints()
    }

    /// The breakpoint `id` with its TCF status (`Instances`, `Error`).
    pub fn breakpoint(&self, id: &str) -> Option<(Bp, Value)> {
        let t = self.bps.lock().unwrap();
        t.bps.get(id).map(|b| (b.clone(), t.status(id)))
    }

    /// A new breakpoint ID for [`API_OWNER`] breakpoints.
    pub fn next_api_breakpoint_id(&self) -> String {
        format!("api-{}", self.next_id.fetch_add(1, Ordering::Relaxed))
    }

    /// Cancels a source-level step of `target`. Returns false if none runs.
    pub fn cancel_step(&self, target: usize) -> bool {
        match self.stepping.lock().unwrap().get(&target) {
            Some(cancel) => {
                cancel.store(true, Ordering::Relaxed);
                true
            }
            None => false,
        }
    }

    /// Symbol set of the core a context ID belongs to (frames, registers, ...). The chip
    /// context or an empty ID use the first core with symbols.
    pub fn symbols_for(&self, ctx: &str) -> Option<Arc<SymbolSet>> {
        let store = self.symbols.lock().unwrap();
        match contexts::owning_core(ctx) {
            Some(core) => store.set(&core),
            None => {
                let mut ctxs = store.contexts();
                ctxs.sort_by_key(|c| contexts::owning_core(c).and_then(|c| c.rsplit_once(".C").and_then(|(_, n)| n.parse::<u32>().ok())));
                ctxs.iter().find_map(|c| store.set(c))
            }
        }
    }

    /// Source file and line of `addr` on the core of context `ctx`, if its symbols are loaded.
    pub fn source_line(&self, ctx: &str, addr: u32) -> Option<(String, u32)> {
        self.symbols_for(ctx)?.line_at(addr).map(|li| (li.file, li.line))
    }

    /// A loaded ELF by its number (symbol IDs `E<n>/...`).
    pub fn elf(&self, n: usize) -> Option<Arc<symbols::Symbols>> {
        self.symbols.lock().unwrap().elf(n)
    }

    pub fn is_stepping(&self, target: usize) -> bool {
        self.stepping.lock().unwrap().contains_key(&target)
    }

    /// Waits until the forwarder has processed every core event emitted so far (at most
    /// `timeout`). The forwarder needs the core thread for each event, so during a step it falls
    /// behind; a step waits for it before it ends, or the events of its instruction steps would be
    /// forwarded once it no longer counts as stepping.
    pub fn flush_events(&self, timeout: std::time::Duration) {
        let n = self.marker_sent.fetch_add(1, Ordering::SeqCst) + 1;
        aurix_core::events::emit(aurix_core::Event::Marker(n));
        let t0 = std::time::Instant::now();
        while self.marker_seen.load(Ordering::SeqCst) < n && t0.elapsed() < timeout {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }

    pub fn any_stepping(&self) -> bool {
        !self.stepping.lock().unwrap().is_empty()
    }

    pub fn invalidate_stack(&self, target: usize) {
        self.stacks.lock().unwrap().remove(&target);
    }
}

fn json<T: serde::Serialize + ?Sized>(v: &T) -> String {
    serde_json::to_string(v).unwrap()
}

/// The debug session state shared by the TCF connections and the other frontends
/// (breakpoints, symbols, source-level stepping).
pub fn session(handle: ServerHandle) -> Arc<Shared> {
    Arc::new(Shared {
        handle,
        channels: Mutex::new(HashMap::new()),
        bps: Mutex::new(BpTable::default()),
        memory_maps: Mutex::new(HashMap::new()),
        symbols: Mutex::new(SymbolStore::default()),
        stacks: Mutex::new(HashMap::new()),
        stepping: Mutex::new(HashMap::new()),
        marker_seen: AtomicU64::new(0),
        marker_sent: AtomicU64::new(0),
        exprs: Mutex::new(ExprTable::default()),
        orti: Mutex::new(None),
        orti_started: AtomicU64::new(0),
        orti_stored: AtomicU64::new(0),
        profile: Mutex::new(None),
        trace: Mutex::new(None),
        reverse_cache: Mutex::new(HashMap::new()),
        trace_history: Mutex::new(None),
        code_image: Mutex::new(None),
        replay: Mutex::new(None),
        live: Mutex::new(live::LiveSets::default()),
        listeners: Mutex::new(Vec::new()),
        api_clients: Mutex::new(HashMap::new()),
        next_id: AtomicU64::new(1),
    })
}

/// Starts the TCF listener with a new session. Returns the bound port.
pub fn start(handle: ServerHandle, bind: &str, port: u16) -> std::io::Result<u16> {
    listen(&session(handle), bind, port)
}

/// Starts the TCF listener on `shared` (once per session). Returns the bound port.
pub fn listen(shared: &Arc<Shared>, bind: &str, port: u16) -> std::io::Result<u16> {
    let listener = TcpListener::bind((aurix_core::telnet::bind_address(bind), port))?;
    let actual = listener.local_addr()?.port();
    let shared = shared.clone();
    forwarder::start(shared.clone());
    thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(s) => {
                    let id = shared.next_id.fetch_add(1, Ordering::Relaxed);
                    let sh = shared.clone();
                    thread::spawn(move || {
                        let peer = s.peer_addr().map(|a| a.to_string()).unwrap_or_default();
                        log_info!("TCF: client {peer} connected");
                        channel::run(sh, id, s);
                        log_info!("TCF: client {peer} disconnected");
                    });
                }
                Err(e) => log_warn!("TCF: accept failed: {e}"),
            }
        }
    });
    Ok(actual)
}
