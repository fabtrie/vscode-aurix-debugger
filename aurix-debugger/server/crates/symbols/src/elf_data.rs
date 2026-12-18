//! What the debugger uses of an ELF file, copied out of it. The file is read when a session starts
//! and when it is flashed, and at no other time: a later build must not mix into what is known of
//! the program on the chip. It is not kept open or mapped either, as a mapping keeps a linker from
//! overwriting it (Windows: ERROR_USER_MAPPED_FILE).

use std::fs::File;
use std::path::Path;
use std::sync::Arc;

use gimli::{LittleEndian, SectionId};
use memmap2::Mmap;
use object::read::elf::ProgramHeader;
use object::{Object, ObjectSection, ObjectSymbol, SectionFlags};

use crate::{err, R};

/// The debug sections the symbol code uses. Code that reads another one has to add it here: gimli
/// takes a section that is not copied for an empty one, without an error (the test
/// `copied_sections_are_enough` compares with all sections). Left out on purpose: the macro
/// information (.debug_macinfo, .debug_macro), over 80 % of a GHS application's ELF file.
pub(crate) const SECTIONS: &[SectionId] = &[
    SectionId::DebugAbbrev,
    SectionId::DebugAddr,
    SectionId::DebugInfo,
    SectionId::DebugLine,
    SectionId::DebugLineStr,
    SectionId::DebugLoc,
    SectionId::DebugLocLists,
    SectionId::DebugRanges,
    SectionId::DebugRngLists,
    SectionId::DebugStr,
    SectionId::DebugStrOffsets,
];

/// A load segment with data in the file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Segment {
    /// The address the program uses it at.
    pub vaddr: u32,
    /// The address it is programmed to.
    pub paddr: u32,
    pub data: Arc<[u8]>,
}

/// A name with an address range: a section or an entry of the symbol table.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Named {
    pub name: Box<str>,
    pub addr: u32,
    pub size: u32,
}

/// What is used of an ELF file besides its debug information.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ElfData {
    pub segments: Vec<Segment>,
    /// The allocated writable sections (not empty).
    pub writable: Vec<Named>,
    /// The symbol table, in the order of the file.
    pub symbols: Vec<Named>,
}

impl ElfData {
    /// Where the file is programmed to, as `start..end`: the physical addresses, or the virtual
    /// ones when the file has no physical ones.
    pub fn programmed(&self) -> impl Iterator<Item = std::ops::Range<u64>> + '_ {
        let physical = self.segments.iter().any(|s| s.paddr != 0);
        self.segments.iter().map(move |s| {
            let start = if physical { s.paddr } else { s.vaddr } as u64;
            start..start + s.data.len() as u64
        })
    }
}

/// Calls `f` with the contents of a file, which is mapped only meanwhile: what `f` does not touch
/// is not even read from the disk.
pub(crate) fn with_file<T>(path: &Path, f: impl FnOnce(&[u8]) -> Result<T, String>) -> Result<T, String> {
    let file = File::open(path).map_err(err("cannot open ELF"))?;
    let map = unsafe { Mmap::map(&file) }.map_err(err("cannot map ELF"))?;
    f(&map)
}

/// The debug information of a symbol source that is no ELF file: none.
pub(crate) fn no_dwarf() -> gimli::Dwarf<R> {
    let empty = R::new([].into(), LittleEndian);
    gimli::Dwarf::load(|_| Ok::<R, gimli::Error>(empty.clone())).expect("empty sections")
}

/// Copies the debug sections `wanted` selects, and the [`ElfData`].
pub(crate) fn read(elf: &[u8], wanted: impl Fn(SectionId) -> bool) -> Result<(gimli::Dwarf<R>, ElfData), String> {
    let obj = object::File::parse(elf).map_err(err("invalid ELF"))?;
    if !obj.is_little_endian() {
        return Err("big-endian ELF files are not supported".into());
    }
    let dwarf = gimli::Dwarf::load(|id| -> Result<R, gimli::Error> {
        let bytes = Some(id)
            .filter(|&id| wanted(id))
            .and_then(|id| obj.section_by_name(id.name()))
            .and_then(|s| s.data().ok())
            .unwrap_or(&[]);
        Ok(R::new(bytes.into(), LittleEndian))
    })
    .map_err(err("DWARF"))?;

    let mut data = ElfData::default();
    if let object::File::Elf32(f) = &obj {
        let endian = f.endian();
        for p in f.elf_program_headers() {
            if p.p_type(endian) != object::elf::PT_LOAD {
                continue;
            }
            match p.data(endian, elf) {
                Ok(d) if !d.is_empty() => {
                    data.segments.push(Segment { vaddr: p.p_vaddr(endian), paddr: p.p_paddr(endian), data: d.into() })
                }
                _ => {}
            }
        }
    }
    for s in obj.sections() {
        let SectionFlags::Elf { sh_flags, .. } = s.flags() else { continue };
        // SHF_WRITE | SHF_ALLOC
        if sh_flags.0 & 0x3 == 0x3 && s.size() != 0 {
            data.writable.push(Named { name: s.name().unwrap_or("?").into(), addr: s.address() as u32, size: s.size() as u32 });
        }
    }
    for s in obj.symbols() {
        if let Ok(name) = s.name() {
            data.symbols.push(Named { name: name.into(), addr: s.address() as u32, size: s.size() as u32 });
        }
    }
    Ok((dwarf, data))
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::types::TypeId;
    use crate::Symbols;

    fn test_elfs() -> Vec<PathBuf> {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata");
        let mut elfs = vec![dir.join("cpp_test_O0.elf"), dir.join("cpp_test_O2.elf")];
        // A large application, as built by the GHS compiler (DWARF 2).
        elfs.extend(crate::tests::test_elf());
        elfs
    }

    /// All that can be asked of the symbols, as text: functions with their locals and where these
    /// live at several PCs, globals, types with members and enumerators, and the line table.
    fn everything(s: &Symbols) -> Vec<String> {
        let mut out = Vec::new();
        for u in &s.units {
            out.push(format!("unit {} {} {}", u.name, u.comp_dir, u.cpp));
        }
        let regs = |r: u16| Some(0xd000_0000 + r as u32 * 0x100);
        let mut mem = |a: u32, n: usize| Some(a.to_le_bytes().iter().copied().cycle().take(n).collect::<Vec<u8>>());
        // Every instruction of the small test files, a few per function of an application.
        let pcs = if s.functions.len() > 1000 { 3 } else { usize::MAX };
        for f in &s.functions {
            out.push(format!("{f:?}"));
            for pc in (f.low..f.high).step_by(((f.high - f.low) as usize / pcs).max(2)) {
                out.push(format!("{pc:x} {:?} {:?}", s.line_at(pc), s.frame_base(pc, &regs, &mut mem)));
                for l in s.locals_at(pc) {
                    let loc = s.var_location(l.var, pc, &regs, &mut mem);
                    out.push(format!("{l:?} {:?} {loc:?}", s.type_info(&l.ty)));
                }
            }
        }
        for (i, g) in s.globals.iter().enumerate() {
            out.push(format!("{g:?} {:?}", s.type_info(&s.global_type(i))));
        }
        out.extend(s.member_paths().iter().map(|m| format!("{m:?}")));
        let mut types: Vec<_> = s.types_by_name.iter().collect();
        types.sort_by_key(|t| t.0);
        for (name, dies) in types {
            for &d in dies {
                let t = TypeId::Die(d);
                out.push(format!("{name} {:?} {:?} {:?}", s.type_info(&t), s.members(&t), s.enumerators(&t)));
            }
        }
        out.extend(s.rows.iter().map(|r| format!("{r:?} {}", s.file_name(r.file))));
        out
    }

    /// The symbols are the same as with every section of the file.
    #[test]
    fn copied_sections_are_enough() {
        for elf in test_elfs() {
            let all = everything(&with_file(&elf, |b| Symbols::with_sections(&elf, b, |_| true)).unwrap());
            let copied = everything(&Symbols::load(&elf).unwrap());
            assert!(all.len() > 100, "{}: only {} entries", elf.display(), all.len());
            assert_eq!(all.len(), copied.len(), "{}", elf.display());
            for (a, c) in all.iter().zip(&copied) {
                assert_eq!(a, c, "{}", elf.display());
            }
        }
    }

    /// The comparison above notices a missing section, for each one the test ELF files have. Only
    /// .debug_rnglists makes no difference there: no lexical block of them has split ranges.
    #[test]
    fn missing_section_is_noticed() {
        let (mut noticed, mut unnoticed) = (Vec::new(), Vec::new());
        for elf in &test_elfs()[..2] {
            let data = std::fs::read(elf).unwrap();
            let obj = object::File::parse(&*data).unwrap();
            let all = everything(&Symbols::load(elf).unwrap());
            for &id in SECTIONS.iter().filter(|id| obj.section_by_name(id.name()).is_some()) {
                let without = Symbols::with_sections(elf, &data, |x| x != id && SECTIONS.contains(&x));
                let differs = without.map_or(true, |s| everything(&s) != all);
                if differs { &mut noticed } else { &mut unnoticed }.push(id);
            }
        }
        assert!(unnoticed.iter().all(|&id| id == SectionId::DebugRngLists), "{unnoticed:?}");
        for id in [SectionId::DebugAbbrev, SectionId::DebugInfo, SectionId::DebugLine, SectionId::DebugLocLists, SectionId::DebugStr] {
            assert!(noticed.contains(&id), "{} is not in the test ELF files", id.name());
        }
    }

    /// A linker overwrites its output in place: that works while the symbols are loaded, and does
    /// not change them.
    #[test]
    fn loaded_elf_can_be_overwritten() {
        let path = std::env::temp_dir().join(format!("aurix-elf-overwrite-{}.elf", std::process::id()));
        std::fs::copy(&test_elfs()[1], &path).unwrap();
        let s = Symbols::load(&path).unwrap();
        let before = everything(&s);
        let written = File::create(&path).and_then(|_| std::fs::write(&path, vec![0xff; 20_000]));
        let after = everything(&s);
        let _ = std::fs::remove_file(&path);
        written.expect("overwrite the loaded ELF");
        assert!(before == after, "the symbols changed with the file");
    }
}
