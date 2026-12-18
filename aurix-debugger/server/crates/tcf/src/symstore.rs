//! Loaded symbol files (MemoryMap.set): each context has an ordered set of ELF
//! files (application, bootmanager, FBL, ...), the first one being the primary.
//!
//! ELF files are numbered in load order for the whole process: symbol IDs name
//! their ELF (`E<n>/...`), so they are valid whichever context they came from, until a newer
//! version of the file replaces it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use aurix_core::image::{FileStamp, FlashedFile};
use aurix_core::{log_info, log_warn};
use symbols::{Function, LineInfo, Symbols};

/// An ELF of a symbol set: its global number and symbols.
pub type Elf = (usize, Arc<Symbols>);

/// The ELF files of a context, primary first.
#[derive(Default)]
pub struct SymbolSet {
    pub elfs: Vec<Elf>,
}

impl SymbolSet {
    pub fn primary(&self) -> Option<&Elf> {
        self.elfs.first()
    }

    /// The ELF with code (a function or line entry) at `addr`.
    pub fn for_addr(&self, addr: u32) -> Option<&Elf> {
        self.elfs
            .iter()
            .find(|(_, s)| s.function_at(addr).is_some())
            .or_else(|| self.elfs.iter().find(|(_, s)| s.line_at(addr).is_some()))
    }

    /// ELF files in lookup order for a scope: the ELF of `pc` first, then the others.
    pub fn ordered(&self, pc: Option<u32>) -> Vec<Elf> {
        let first = pc.and_then(|pc| self.for_addr(pc)).map(|e| e.0);
        let mut out: Vec<Elf> = self.elfs.iter().filter(|e| Some(e.0) == first).cloned().collect();
        out.extend(self.elfs.iter().filter(|e| Some(e.0) != first).cloned());
        out
    }

    pub fn function_at(&self, addr: u32) -> Option<&Function> {
        self.elfs.iter().find_map(|(_, s)| s.function_at(addr))
    }

    /// Function at `addr` as (ELF number, function index).
    pub fn function_index_at(&self, addr: u32) -> Option<(usize, usize)> {
        self.elfs.iter().find_map(|(n, s)| s.function_index_at(addr).map(|i| (*n, i)))
    }

    pub fn line_at(&self, addr: u32) -> Option<LineInfo> {
        match self.for_addr(addr) {
            Some((_, s)) => s.line_at(addr),
            None => None,
        }
    }

    /// Where the code at `addr` is: its function, the offset from the function's start, and its
    /// source line. A caller frame's PC is a return address, which may already lie past the end
    /// of the calling function or line; with `return_address` the call before it is looked up,
    /// as the VS Code call stack does. The offset is from `addr` itself.
    pub fn code_location(&self, addr: u32, return_address: bool) -> CodeLocation {
        let look = if return_address { addr.wrapping_sub(1) } else { addr };
        let f = self.function_at(look);
        let line = self.line_at(look);
        CodeLocation {
            function: f.map(|f| f.name.clone()),
            // Cortex-M (Thumb) functions have bit 0 set in their DWARF start address.
            function_offset: f.map(|f| addr.wrapping_sub(f.low & !1)),
            file: line.as_ref().map(|l| l.file.clone()),
            line: line.as_ref().map(|l| l.line),
            column: line.as_ref().map(|l| l.column).filter(|&c| c != 0),
        }
    }

    /// The global or static variable `addr` lies in, as its name and the offset into it. Only a
    /// variable whose type has a size can contain an address past its start. Addresses are as
    /// linked: a variable in core-local RAM linked at its `0xD000_0000` alias is found by that.
    pub fn variable_at(&self, addr: u32) -> Option<(String, u32)> {
        let mut best: Option<(&Arc<Symbols>, usize)> = None;
        for (_, s) in &self.elfs {
            for (i, g) in s.globals.iter().enumerate() {
                if g.addr <= addr && g.addr != 0 && best.is_none_or(|(b, j)| b.globals[j].addr < g.addr) {
                    best = Some((s, i));
                }
            }
        }
        let (s, i) = best?;
        let g = &s.globals[i];
        let off = addr - g.addr;
        let size = s.type_info(&s.global_type(i)).size;
        (off == 0 || off < size).then(|| (g.name.clone(), off))
    }
}

/// A code address in the source (see [`SymbolSet::code_location`]). Empty where the symbols do
/// not describe the address.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CodeLocation {
    pub function: Option<String>,
    pub function_offset: Option<u32>,
    pub file: Option<String>,
    pub line: Option<u32>,
    pub column: Option<u32>,
}

impl CodeLocation {
    pub fn is_empty(&self) -> bool {
        self.function.is_none() && self.file.is_none()
    }
}

impl SymbolSet {

    /// Line entries overlapping `start..end`, from every file. A disassembly window often starts
    /// in data or a gap (MCS `.var` areas between the tasks), so asking only the file that owns
    /// `start` would leave the whole window without source. The owner of `start` comes first, so
    /// its entry wins where two files describe the same address.
    pub fn lines_in_range(&self, start: u32, end: u32) -> Vec<LineInfo> {
        self.ordered(Some(start)).iter().flat_map(|(_, s)| s.lines_in_range(start, end)).collect()
    }

    /// Addresses for a source line in all ELF files: the nearest line with code
    /// at or after `line` over all files, and its addresses.
    pub fn resolve_line(&self, file: &str, line: u32) -> Result<(u32, Vec<u32>), String> {
        let mut first_err = None;
        let mut best: Option<(u32, Vec<u32>)> = None;
        for (_, s) in &self.elfs {
            match s.resolve_line(file, line) {
                Ok((l, addrs)) => match &mut best {
                    Some((bl, ba)) if *bl == l => ba.extend(addrs),
                    Some((bl, _)) if *bl < l => {}
                    _ => best = Some((l, addrs)),
                },
                Err(e) => {
                    first_err.get_or_insert(e);
                }
            }
        }
        match best {
            Some((l, mut addrs)) => {
                addrs.sort_unstable();
                addrs.dedup();
                Ok((l, addrs))
            }
            None => Err(first_err.unwrap_or_else(|| "No symbols loaded".into())),
        }
    }

    /// Address for a location expression (a number or a function name), primary ELF first.
    pub fn resolve_location(&self, loc: &str) -> Option<u32> {
        self.elfs.iter().find_map(|(_, s)| s.resolve_location(loc))
    }

    /// Addresses for a location expression: a number, or all functions of that name (C++
    /// overloads) in the first ELF that has any.
    pub fn resolve_locations(&self, loc: &str) -> Vec<u32> {
        self.elfs.iter().map(|(_, s)| s.resolve_locations(loc)).find(|a| !a.is_empty()).unwrap_or_default()
    }
}

/// A loaded symbol file.
struct Loaded {
    n: usize,
    /// Of the file when it was read.
    stamp: Option<FileStamp>,
    syms: Arc<Symbols>,
}

/// The symbol files of the session: one version of each, the program on the chip.
///
/// A file is read when a session starts ([`Self::refresh`]) and when the flash is programmed
/// ([`Self::flashed`]), not in between: what a build has written since does not match the chip.
/// The new version replaces the old one for all cores, and a file no core uses is dropped, so
/// the memory does not grow with the builds.
#[derive(Default)]
pub struct SymbolStore {
    files: HashMap<PathBuf, Loaded>,
    /// The number the next loaded file gets. Numbers are not used again: a symbol ID of a
    /// replaced version is invalid, instead of naming something else in the new one.
    next: usize,
    /// Counts the versions loaded and dropped.
    changes: usize,
    sets: HashMap<String, Arc<SymbolSet>>,
    /// TriCore core IDs that run an ELF (`symbolFiles` entry `path@N`), by ELF number: their
    /// core-local memory holds the ELF's variables linked to the local DSPR/PSPR alias.
    run_cores: HashMap<usize, Vec<u32>>,
}

/// The same for all spellings of a path. The file need not exist: a build may have deleted it.
pub(crate) fn file_key(path: &Path) -> PathBuf {
    let p = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    if cfg!(windows) {
        PathBuf::from(p.to_string_lossy().trim_start_matches(r"\\?\").to_lowercase())
    } else {
        p
    }
}

/// PFLASH addresses at their cached address: an image may have them at either.
fn cached(r: std::ops::Range<u64>) -> std::ops::Range<u64> {
    if r.start >> 28 == 0xA {
        r.start - 0x2000_0000..r.end - 0x2000_0000
    } else {
        r
    }
}

/// Whether programming `flashed` may have replaced the program `syms` describes. Symbol files
/// without code of their own (assembler sources, `.cdb`) can belong to any program.
fn replaced_by(syms: &Symbols, flashed: &[FlashedFile]) -> bool {
    let Some(elf) = &syms.elf else { return true };
    elf.programmed().map(cached).any(|a| {
        flashed.iter().flat_map(|f| f.ranges.iter().cloned().map(cached)).any(|b| a.start < b.end && b.start < a.end)
    })
}

fn parse(path: &Path) -> Result<Symbols, String> {
    // GTM MCS programs have no debug information: the source itself is assembled.
    let ext = |x: &str| path.extension().is_some_and(|e| e.eq_ignore_ascii_case(x));
    if ext("asm") {
        let t0 = std::time::Instant::now();
        let mut s = symbols::mcs_asm::assemble(path, &[])?.symbols(path);
        s.load_time = t0.elapsed();
        Ok(s)
    } else if ext("cdb") {
        // SDCC debug file of the standby controller (SCR).
        symbols::cdb::load(path)
    } else {
        Symbols::load(path)
    }
}

impl SymbolStore {
    pub fn elf(&self, n: usize) -> Option<Arc<Symbols>> {
        self.files.values().find(|f| f.n == n).map(|f| f.syms.clone())
    }

    pub fn set(&self, ctx: &str) -> Option<Arc<SymbolSet>> {
        self.sets.get(ctx).cloned()
    }

    /// The loaded version of the file `path`.
    pub fn file(&self, path: &Path) -> Option<Arc<Symbols>> {
        self.files.get(&file_key(path)).map(|f| f.syms.clone())
    }

    /// Whether `syms` is the version of its file that is loaded.
    pub fn is_current(&self, syms: &Arc<Symbols>) -> bool {
        self.files.values().any(|f| Arc::ptr_eq(&f.syms, syms))
    }

    /// Changes whenever a file is loaded, replaced or dropped.
    pub fn changes(&self) -> usize {
        self.changes
    }

    /// The TriCore core IDs that run ELF `n`, first the one whose core-local memory is meant on
    /// the other cores (empty: not configured).
    pub fn run_cores(&self, n: usize) -> &[u32] {
        self.run_cores.get(&n).map_or(&[], Vec::as_slice)
    }

    /// Sets the cores that run the loaded ELF `path` (see [`Self::run_cores`]).
    pub fn set_run_cores(&mut self, path: &Path, cores: Vec<u32>) {
        let Some(n) = self.files.get(&file_key(path)).map(|f| f.n) else { return };
        if cores.is_empty() {
            self.run_cores.remove(&n);
        } else {
            self.run_cores.insert(n, cores);
        }
    }

    /// Contexts with a symbol set.
    pub fn contexts(&self) -> Vec<String> {
        self.sets.keys().cloned().collect()
    }

    /// Makes the files the symbol set of `ctx`. One that is loaded already is not read again.
    pub fn assign(&mut self, ctx: &str, paths: &[PathBuf]) -> Result<Arc<SymbolSet>, String> {
        let r = self.build_set(paths).map(Arc::new);
        if let Ok(set) = &r {
            self.sets.insert(ctx.to_string(), set.clone());
        }
        self.drop_unused();
        r
    }

    fn build_set(&mut self, paths: &[PathBuf]) -> Result<SymbolSet, String> {
        let mut set = SymbolSet::default();
        for p in paths {
            let key = file_key(p);
            if !self.files.contains_key(&key) {
                self.read(key.clone(), p)?;
            }
            let f = &self.files[&key];
            if !set.elfs.iter().any(|e| e.0 == f.n) {
                set.elfs.push((f.n, f.syms.clone()));
            }
        }
        Ok(set)
    }

    /// A session starts with these files: the loaded ones are read again if they have changed.
    pub fn refresh(&mut self, paths: &[PathBuf]) -> Result<(), String> {
        for p in paths {
            let key = file_key(p);
            if self.files.get(&key).is_some_and(|f| f.stamp != FileStamp::of(p)) {
                self.read(key, p)?;
            }
        }
        Ok(())
    }

    /// The flash was programmed with these files: brings the symbols of the programs in it up to
    /// date. Those of an ELF file that was programmed itself come from the contents programmed.
    /// Symbols that cannot be read are dropped: the old ones do not match the chip any more.
    pub fn flashed(&mut self, flashed: &[FlashedFile]) {
        let loaded: Vec<(PathBuf, Option<FileStamp>, Arc<Symbols>)> =
            self.files.iter().map(|(k, f)| (k.clone(), f.stamp, f.syms.clone())).collect();
        for (key, stamp, old) in loaded {
            let path = old.path.clone();
            let itself = flashed.iter().rev().find_map(|f| Some((f.stamp, f.elf.as_ref()?)).filter(|_| file_key(&f.path) == key));
            let r = match itself {
                Some((now, _)) if now.is_some() && now == stamp => continue,
                Some((now, elf)) => Symbols::from_elf(&path, elf).map(|s| self.put(key.clone(), now, s)),
                None if replaced_by(&old, flashed) && FileStamp::of(&path) != stamp => self.read(key.clone(), &path),
                None => continue,
            };
            if let Err(e) = r {
                log_warn!("Symbols: {} dropped, they do not match the flashed program: {e}", path.display());
                self.changes += 1;
                if let Some(f) = self.files.remove(&key) {
                    self.replace(f.n, None);
                }
            }
        }
        self.drop_unused();
    }

    fn read(&mut self, key: PathBuf, path: &Path) -> Result<(), String> {
        // Before the contents: a change while they are read shows as another stamp later.
        let stamp = FileStamp::of(path);
        let syms = parse(path)?;
        self.put(key, stamp, syms);
        Ok(())
    }

    /// Adds a file, in place of its earlier version.
    fn put(&mut self, key: PathBuf, stamp: Option<FileStamp>, s: Symbols) {
        log_info!(
            "Symbols: loaded {} in {:.1}s ({} functions, {} globals, {} source files)",
            s.path.display(),
            s.load_time.as_secs_f64(),
            s.functions.len(),
            s.globals.len(),
            s.file_count()
        );
        let (n, syms) = (self.next, Arc::new(s));
        self.next += 1;
        self.changes += 1;
        if let Some(old) = self.files.insert(key, Loaded { n, stamp, syms: syms.clone() }) {
            self.replace(old.n, Some((n, syms)));
        }
    }

    /// Puts `new` in the place of ELF `old` in the sets of all cores, or takes it out.
    fn replace(&mut self, old: usize, new: Option<Elf>) {
        for set in self.sets.values_mut() {
            if set.elfs.iter().any(|e| e.0 == old) {
                let elfs = set.elfs.iter().filter_map(|e| if e.0 == old { new.clone() } else { Some(e.clone()) });
                *set = Arc::new(SymbolSet { elfs: elfs.collect() });
            }
        }
        self.sets.retain(|_, s| !s.elfs.is_empty());
        if let (Some(cores), Some((n, _))) = (self.run_cores.remove(&old), new) {
            self.run_cores.insert(n, cores);
        }
    }

    fn drop_unused(&mut self) {
        let (sets, before) = (&self.sets, self.files.len());
        self.files.retain(|_, f| sets.values().any(|s| s.elfs.iter().any(|e| e.0 == f.n)));
        if self.files.len() != before {
            self.changes += 1;
        }
        let files = &self.files;
        self.run_cores.retain(|n, _| files.values().any(|f| f.n == *n));
    }
}

/// Symbol ID of `id` in ELF `n`.
pub fn elf_id(n: usize, id: &str) -> String {
    format!("E{n}/{id}")
}

/// Splits `E<n>/<id>` into (n, id).
pub fn split_elf_id(id: &str) -> Option<(usize, &str)> {
    let (n, rest) = id.strip_prefix('E')?.split_once('/')?;
    Some((n.parse().ok()?, rest))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        assert_eq!(elf_id(2, "GV:12"), "E2/GV:12");
        assert_eq!(split_elf_id("E2/GV:12"), Some((2, "GV:12")));
        assert_eq!(split_elf_id("E10/LV:21.3803@S0.D0.C0.F2"), Some((10, "LV:21.3803@S0.D0.C0.F2")));
        assert_eq!(split_elf_id("GV:12"), None);
        assert_eq!(split_elf_id("EX/GV:1"), None);
    }

    /// `symbolFiles` `path@N`: the cores are kept per loaded file, and an empty list clears them.
    #[test]
    fn run_cores_by_file() {
        let dir = std::env::temp_dir().join(format!("aurix-runcores-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b) = (dir.join("a.asm"), dir.join("b.asm"));
        std::fs::write(&a, "start:\n  jmp start\n").unwrap();
        std::fs::write(&b, "start:\n  jmp start\n").unwrap();
        let mut store = SymbolStore::default();
        store.assign("S0.D0.C0", &[a.clone(), b.clone()]).unwrap();
        store.set_run_cores(&b, vec![1, 2]);
        store.set_run_cores(&dir.join("unknown.asm"), vec![3]);
        assert_eq!(store.run_cores(0), &[] as &[u32]);
        assert_eq!(store.run_cores(1), &[1, 2]);
        store.set_run_cores(&b, Vec::new());
        assert!(store.run_cores(1).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A disassembly window that starts in data (an MCS `.var`) still gets the source lines of the
    /// code in it: asking only the file that owns the window start used to return nothing at all.
    #[test]
    fn lines_in_range_from_data() {
        let dir = std::env::temp_dir().join(format!("aurix-symstore-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("t.asm");
        std::fs::write(&src, ".org 0x10\nvar1: .var 7\n.org 0x20\nstart:\n  movl R0, 1\n  jmp start\n").unwrap();
        let prog = symbols::mcs_asm::assemble(&src, &[]).unwrap();
        let set = SymbolSet { elfs: vec![(0, Arc::new(prog.symbols(&src)))] };

        assert!(set.for_addr(0x10).is_none(), "0x10 is data, owned by no code");
        let lines: Vec<(u32, u32)> = set.lines_in_range(0x10, 0x28).iter().map(|l| (l.start, l.line)).collect();
        assert_eq!(lines, vec![(0x20, 5), (0x24, 6)]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Application plus bootmanager (AURIX_TEST_APP_ELF, AURIX_TEST_BM_ELF): addresses map to
    /// their ELF, lines resolve in both.
    #[test]
    fn real_elf_set() {
        let (Some(app), Some(bm)) = (std::env::var_os("AURIX_TEST_APP_ELF"), std::env::var_os("AURIX_TEST_BM_ELF")) else {
            eprintln!("AURIX_TEST_APP_ELF / AURIX_TEST_BM_ELF not set, skipping");
            return;
        };
        let (app, bm) = (PathBuf::from(app), PathBuf::from(bm));
        if !app.exists() || !bm.exists() {
            eprintln!("test ELF files not found, skipping");
            return;
        }
        let mut store = SymbolStore::default();
        let set = store.assign("S0.D0.C0", &[app.clone(), bm.clone()]).unwrap();
        assert_eq!(set.elfs.iter().map(|e| e.0).collect::<Vec<_>>(), vec![0, 1]);
        // Same files for another core: loaded once.
        let set1 = store.assign("S0.D0.C1", &[app, bm]).unwrap();
        assert_eq!(set1.elfs.iter().map(|e| e.0).collect::<Vec<_>>(), vec![0, 1]);
        assert!(store.elf(2).is_none());

        let (app_s, bm_s) = (&set.elfs[0].1, &set.elfs[1].1);
        let f = bm_s
            .functions
            .iter()
            .find(|f| app_s.function_at(f.low).is_none() && bm_s.line_at(f.low).is_some())
            .expect("a bootmanager function outside the application");
        assert_eq!(set.for_addr(f.low).map(|e| e.0), Some(1));
        assert_eq!(set.ordered(Some(f.low)).first().map(|e| e.0), Some(1));
        assert_eq!(set.ordered(None).first().map(|e| e.0), Some(0));
        assert_eq!(set.function_at(f.low).map(|x| x.name.as_str()), Some(f.name.as_str()));
        assert_eq!(set.function_index_at(f.low).map(|x| x.0), Some(1));
        let li = set.line_at(f.low).expect("bootmanager line");
        let (line, addrs) = set.resolve_line(&li.file, li.line).unwrap();
        assert_eq!(line, li.line);
        assert!(addrs.iter().any(|a| f.contains(*a)), "{addrs:08x?}");
        assert!(set.resolve_line("no_such_file_anywhere.c", 1).is_err());
    }
}
