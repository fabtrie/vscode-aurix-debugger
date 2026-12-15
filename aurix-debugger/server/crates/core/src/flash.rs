//! Flash banks (`flash bank`) and the AURIX TC3xx PFLASH/DFLASH driver (`tc3x_eflash`,
//! also accepted as `aurix_eflash`).
//!
//! `write_image` programs through the RAM flash loader on CPU0 ([`crate::flash_loader`]) when
//! it starts, otherwise it runs the DMU command sequences over the debug interface
//! ([`Driver`]). Either way it works per logical sector (PFLASH 16 KB, DFLASH 4 KB, or 2 KB in
//! complement sensing mode):
//! - an erased sector is programmed directly; erased state is checked with the DMU
//!   "verify erased" command, because reading erased PFLASH causes ECC bus errors,
//! - a sector whose image pages already hold the image data is skipped,
//! - any other sector is erased and programmed.
//!
//! In complement sensing mode neither the erase check nor a read is conclusive (UM 6.5.2.2.3, "Verify
//! Erased Logical Sector Range"; 6.3.3.2), so with `erase` such sectors are always erased and programmed.
//!
//! All cores are halted first: they execute from the flash being changed.

use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

use tas::Batch;

use crate::adapter::{check, Io};
use crate::error::{other, usage, Error, Result};
use crate::flash_loader::Loader;
use crate::image::{Image, Section};
use crate::target::TargetState;
use crate::ucb::{HF_PROCONDF, HF_PROCONUSR, HF_PROTECT, PRODISD, SP_PROCONHSMCFG};
use crate::{log_info, log_warn, ops, Cx};

#[derive(Clone, Debug, Default)]
pub struct FlashBank {
    pub name: String,
    pub driver: String,
    pub base: u32,
    pub size: u32,
    pub chip_width: u32,
    pub bus_width: u32,
    pub target: String,
    pub extra: Vec<String>,
}

pub const DRIVERS: &[&str] = &["tc3x_eflash", "aurix_eflash"];

const SCU_CHIPID: u32 = 0xF003_6140;
pub(crate) const CMD: u32 = 0xAF00_0000;
pub(crate) const KEY: u32 = CMD + 0x5554;
pub(crate) const LOAD_PAGE: u32 = CMD + 0x55F0;
pub(crate) const SEQ_ADDR: u32 = CMD + 0xAA50;
pub(crate) const SEQ_COUNT: u32 = CMD + 0xAA58;
pub(crate) const SEQ_CMD: u32 = CMD + 0xAAA8;
pub(crate) const DMU_HF_STATUS: u32 = 0xF804_0010;
pub(crate) const DMU_HF_ERRSR: u32 = 0xF804_0034;

pub(crate) const KEY_CLEAR_STATUS: u32 = 0xFA;
pub(crate) const KEY_RESET_TO_READ: u32 = 0xF0;
const KEY_PAGE_MODE_PFLASH: u32 = 0x50;
pub(crate) const KEY_PAGE_MODE_DFLASH: u32 = 0x5D;

/// DF1 read mode (`HF_PROCONUSR` is DF0's); MODE in bits 1:0, not 0 = complement sensing.
const SF_PROCONUSR: u32 = 0xF806_0074;

pub(crate) const ERR_OPER: u32 = 1 << 0;
pub(crate) const ERR_SQER: u32 = 1 << 1;
pub(crate) const ERR_PROER: u32 = 1 << 2;
pub(crate) const ERR_PVER: u32 = 1 << 3;
pub(crate) const ERR_EVER: u32 = 1 << 4;
pub(crate) const ERR_MASK: u32 = 0x7F;

pub const SECTOR_SIZE: u32 = 16 * 1024;
/// Page of the PFLASH and of the DFLASH, the units of programming.
const PF_PAGE: usize = 32;
const DF_PAGE: usize = 8;
/// Pages per Write Burst: 8 of the PFLASH (256 bytes), 4 of the DFLASH (32 bytes).
const PF_BURST_PAGES: usize = 8;
const DF_BURST_PAGES: usize = 4;
/// Logical sectors per erase command (512 KB).
const MAX_ERASE_SECTORS: u32 = 32;
const ERASE_TIMEOUT: Duration = Duration::from_secs(10);
const PROGRAM_TIMEOUT: Duration = Duration::from_secs(2);
/// Status reads after a program command before the result is read. A 256-byte burst was seen
/// to end within 3 reads (TC377, miniWiggler at 5 MHz); if not, the result is polled.
const PROGRAM_SETTLE_READS: usize = 3;
/// Bytes of a programmed page that the image does not define.
const PAD: u8 = 0;
/// Largest block compared per read in verify_image.
const VERIFY_CHUNK: usize = 0x10000;

/// A PFLASH or DFLASH bank of the device.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pflash {
    pub base: u32,
    pub size: u32,
    /// Physical sector size; erase commands cannot cross it.
    pub phys_sector: u32,
    /// Busy bit of the bank in DMU_HF_STATUS.
    pub busy_bit: u32,
    /// Logical sector size (the erase unit).
    pub sector_size: u32,
    /// Logical sectors one erase command may cover.
    pub max_erase_sectors: u32,
    pub dflash: bool,
    /// DFLASH in complement sensing mode: half the addresses, 2 KB logical sectors.
    pub complement: bool,
}

impl Pflash {
    pub(crate) fn page_size(&self) -> usize {
        if self.dflash { DF_PAGE } else { PF_PAGE }
    }

    fn burst_size(&self) -> usize {
        if self.dflash { DF_PAGE * DF_BURST_PAGES } else { PF_PAGE * PF_BURST_PAGES }
    }

    /// The bank as complement sensing mode addresses it (UM tables 134 and 138).
    fn in_complement_mode(self) -> Pflash {
        Pflash { size: self.size / 2, phys_sector: self.phys_sector / 2, sector_size: self.sector_size / 2, complement: true, ..self }
    }
}

const MB: u32 = 1024 * 1024;

const fn pf(base: u32, size: u32, busy_bit: u32) -> Pflash {
    Pflash { base, size, phys_sector: MB, busy_bit, sector_size: SECTOR_SIZE, max_erase_sectors: MAX_ERASE_SECTORS, dflash: false, complement: false }
}

/// DFLASH0 (EEPROM emulation, NVM data) of all TC3xx variants: 4 KB logical sectors, up to 256 KB
/// per erase command, at most 1 MB (the `flash bank` size sets the actual size).
const DF0: Pflash = Pflash {
    base: 0xAF00_0000,
    size: MB,
    phys_sector: MB,
    busy_bit: 0,
    sector_size: 4 * 1024,
    max_erase_sectors: 64,
    dflash: true,
    complement: false,
};
/// DFLASH1 (HSM data) of all TC3xx variants: 128 KB, 4 KB logical sectors. The debugger can only
/// change it if it is not HSM-exclusive ([`check_writable`]).
const DF1: Pflash = Pflash { base: 0xAFC0_0000, size: 128 * 1024, phys_sector: 128 * 1024, busy_bit: 1, ..DF0 };

const TC36X: &[Pflash] = &[pf(0x8000_0000, 2 * MB, 2), pf(0x8030_0000, 2 * MB, 3)];
const TC37X: &[Pflash] = &[pf(0x8000_0000, 3 * MB, 2), pf(0x8030_0000, 3 * MB, 3)];
const TC38X: &[Pflash] = &[pf(0x8000_0000, 3 * MB, 2), pf(0x8030_0000, 3 * MB, 3), pf(0x8060_0000, 3 * MB, 4), pf(0x8090_0000, MB, 5)];
const TC39X: &[Pflash] = &[
    pf(0x8000_0000, 3 * MB, 2),
    pf(0x8030_0000, 3 * MB, 3),
    pf(0x8060_0000, 3 * MB, 4),
    pf(0x8090_0000, 3 * MB, 5),
    pf(0x80C0_0000, 3 * MB, 6),
    pf(0x80F0_0000, MB, 7),
];
const TC3EX: &[Pflash] = &[pf(0x8000_0000, 3 * MB, 2), pf(0x8030_0000, 3 * MB, 3), pf(0x8060_0000, 3 * MB, 4), pf(0x8090_0000, 3 * MB, 5)];

/// PFLASH banks per TC3xx variant (SCU_CHIPID.CHID), as in OpenOCD's `aurix_eflash`.
pub(crate) fn pflash_banks(variant: u32) -> &'static [Pflash] {
    match variant {
        0x6 => TC36X,
        0x7 => TC37X,
        0x8 => TC38X,
        0x9 => TC39X,
        0xE => TC3EX,
        _ => &[],
    }
}

/// PFLASH bank spacing of the TC3xx: PFn starts at 0x80000000 + n * 3 MB (smaller banks leave a gap).
const PF_STRIDE: u32 = 3 * MB;
/// Most PFLASH banks of a TC3xx (TC39x: PF0..PF5).
const MAX_PF_BANKS: u32 = 6;

/// PFn of the common TC3xx scheme, for variants without a table entry: base 0x80000000 + n * 3 MB,
/// up to 3 MB, busy bit 2 + n in DMU_HF_STATUS, 1 MB physical sectors.
fn generic_pflash(base: u32) -> Option<Pflash> {
    let off = base & 0x0FFF_FFFF;
    let n = off / PF_STRIDE;
    (is_flash_address(base) && off % PF_STRIDE == 0 && n < MAX_PF_BANKS).then(|| pf(0x8000_0000 + n * PF_STRIDE, PF_STRIDE, 2 + n))
}

/// The PFLASH bank of variant `variant` that holds `addr` (cached or non-cached address), from the
/// table or the common scheme. Used to erase-check single sectors without reading them.
pub fn pflash_at(variant: u32, addr: u32) -> Option<Pflash> {
    if !is_flash_address(addr) {
        return None;
    }
    let off = addr & 0x0FFF_FFFF;
    let inside = |p: &Pflash| off >= (p.base & 0x0FFF_FFFF) && off < (p.base & 0x0FFF_FFFF) + p.size;
    let table = pflash_banks(variant);
    if table.is_empty() {
        generic_pflash(0x8000_0000 + off / PF_STRIDE * PF_STRIDE).filter(inside)
    } else {
        table.iter().copied().find(inside)
    }
}

/// Layout of the bank at `base` with `size` on TC3xx variant `variant`, and whether it comes from the
/// generic scheme instead of the variant's table. A bank may be smaller than its table entry (devices
/// with less flash than the largest of their family); DFLASH0/1 are the same on all variants, their
/// size depends on the device (256 KB DFLASH0 on the TC377 board, up to 1 MB is accepted).
fn bank_layout(variant: u32, base: u32, size: u32) -> Option<(Pflash, bool)> {
    let table = pflash_banks(variant);
    let generic = table.is_empty();
    let fits = |p: &Pflash| p.base & 0x0FFF_FFFF == base & 0x0FFF_FFFF && size > 0 && size <= p.size && size % p.sector_size == 0;
    let found = if generic { generic_pflash(base).filter(fits) } else { table.iter().copied().find(fits) };
    let (p, generic) = match found {
        Some(p) => (p, generic),
        None => ([DF0, DF1].into_iter().find(fits)?, false),
    };
    Some((Pflash { base, size, ..p }, generic))
}

/// Non-cached address (segment 0xA) of a flash address.
pub(crate) fn seg_a(addr: u32) -> u32 {
    (addr & 0x0FFF_FFFF) | 0xA000_0000
}

fn is_flash_address(addr: u32) -> bool {
    matches!(addr >> 28, 0x8 | 0xA)
}

pub(crate) fn err_text(e: u32) -> String {
    const NAMES: &[(u32, &str)] = &[
        (ERR_OPER, "operation error"),
        (ERR_SQER, "command sequence error"),
        (ERR_PROER, "protection error"),
        (ERR_PVER, "program verify error"),
        (ERR_EVER, "erase verify error"),
        (1 << 5, "SRI bus address ECC error"),
        (1 << 6, "original error"),
    ];
    NAMES.iter().filter(|(b, _)| e & b != 0).map(|(_, n)| *n).collect::<Vec<_>>().join(", ")
}

/// SCU_CHIPID. Halted right after a reset, 2-3 % of the single reads on the peripheral bus (SCU, STM,
/// CBS) fail, none of the DMU or the flash (TC375, 2026-12-15): retried.
fn read_chipid(io: &mut Io) -> Result<u32> {
    const RETRIES: usize = 4;
    for _ in 0..RETRIES {
        if let Ok(v) = io.read32(SCU_CHIPID) {
            return Ok(v);
        }
    }
    io.read32(SCU_CHIPID)
}

/// Identifies the PFLASH or DFLASH bank a `flash bank` definition refers to.
pub fn probe(io: &mut Io, bank: &FlashBank) -> Result<Pflash> {
    if !DRIVERS.contains(&bank.driver.as_str()) {
        return Err(usage(format!("flash driver '{}' not supported", bank.driver)));
    }
    let chipid = read_chipid(io)?;
    if chipid & 0xC0 != 0x80 {
        return Err(other(format!("SCU_CHIPID 0x{chipid:08x} is not an AURIX TC3xx device")));
    }
    let variant = (chipid >> 12) & 0xF;
    let (layout, generic) = bank_layout(variant, bank.base, bank.size).ok_or_else(|| {
        other(format!(
            "{}: no TC3{variant:X}x PFLASH or DFLASH bank at 0x{:08x} with size 0x{:x} (UCB banks are not supported)",
            bank.name, bank.base, bank.size
        ))
    })?;
    if generic {
        log_warn!(
            "{}: TC3{variant:X}x is not in the PFLASH table, using the common TC3xx layout (PF{} at 0x{:08x}, busy bit {})",
            bank.name,
            layout.busy_bit - 2,
            layout.base,
            layout.busy_bit
        );
    }
    if layout.dflash {
        let mode = io.read32(if layout.busy_bit == DF0.busy_bit { HF_PROCONUSR } else { SF_PROCONUSR })? & 3;
        if mode != 0 {
            return Ok(layout.in_complement_mode());
        }
    }
    Ok(layout)
}

/// An error if the installed protection keeps the debugger from erasing and programming a DFLASH
/// bank (UM 6.5.4.2.2). PFLASH protection is per sector and reported by the DMU.
fn check_writable(io: &mut Io, name: &str, layout: &Pflash) -> Result<()> {
    if !layout.dflash {
        return Ok(());
    }
    if layout.busy_bit == DF0.busy_bit {
        let v = io.read32_many(&[HF_PROCONDF, HF_PROTECT])?;
        if v[0] & (1 << 31 | 1) != 0 && v[1] & (1 << PRODISD) == 0 {
            return Err(other(format!(
                "{name}: DFLASH0 is write protected by UCB_DFLASH; `ucb password DFLASH <PW0> .. <PW7>` and `ucb unlock DFLASH` disable that until the next reset"
            )));
        }
    } else if io.read32(SP_PROCONHSMCFG)? & (1 << 2) != 0 {
        return Err(other(format!("{name}: DFLASH1 is HSM-exclusive (PROCONHSMCFG.HSMDX), only the HSM can change it")));
    }
    Ok(())
}

/// Logical sectors from `addr` that one erase (or erase check) command of `bank` may cover: at most
/// `max_erase_sectors`, not across a physical sector.
pub(crate) fn erase_chunk(bank: &Pflash, addr: u32, remaining: u32) -> u32 {
    let off = (addr & 0x0FFF_FFFF) - (bank.base & 0x0FFF_FFFF);
    let to_phys = (bank.phys_sector - off % bank.phys_sector) / bank.sector_size;
    remaining.min(bank.max_erase_sectors).min(to_phys.max(1))
}

/// DMU command sequences on one PFLASH or DFLASH bank.
pub struct Driver<'a, 'b> {
    io: &'a mut Io<'b>,
    pub bank: Pflash,
}

impl<'a, 'b> Driver<'a, 'b> {
    pub fn new(io: &'a mut Io<'b>, bank: Pflash) -> Self {
        Driver { io, bank }
    }

    fn status(&mut self) -> Result<(u32, u32)> {
        let v = self.io.read32_many(&[DMU_HF_STATUS, DMU_HF_ERRSR])?;
        Ok((v[0], v[1]))
    }

    fn key(&mut self, k: u32) -> Result<()> {
        self.io.write32(KEY, k)
    }

    fn begin(&mut self) -> Result<()> {
        let (st, _) = self.status()?;
        if st & (1 << self.bank.busy_bit) != 0 {
            return Err(other("flash is busy with another operation"));
        }
        self.key(KEY_CLEAR_STATUS)
    }

    /// Waits for the end of the running operation; returns its error flags.
    fn wait(&mut self, timeout: Duration) -> Result<u32> {
        let t0 = Instant::now();
        loop {
            let (st, err) = self.status()?;
            if st & (1 << self.bank.busy_bit) == 0 {
                return Ok(err & ERR_MASK);
            }
            if t0.elapsed() > timeout {
                let _ = self.key(KEY_RESET_TO_READ);
                return Err(Error::Timeout("flash operation timed out".into()));
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    fn fail(&mut self, what: String, err: u32) -> Error {
        let _ = self.key(if err & (ERR_SQER | ERR_PROER) != 0 { KEY_RESET_TO_READ } else { KEY_CLEAR_STATUS });
        other(format!("flash {what} failed: {}", err_text(err)))
    }

    fn sequence(&mut self, addr: u32, count: u32, cmd: u32) -> Result<()> {
        self.io.write32_seq(&[(SEQ_ADDR, seg_a(addr)), (SEQ_COUNT, count), (SEQ_CMD, 0x80), (SEQ_CMD, cmd)])
    }

    /// Sectors from `addr` that one command may cover.
    fn chunk(&self, addr: u32, remaining: u32) -> u32 {
        erase_chunk(&self.bank, addr, remaining)
    }

    /// Erases `sectors` logical sectors from `addr`.
    pub fn erase(&mut self, mut addr: u32, mut sectors: u32) -> Result<()> {
        self.begin()?;
        while sectors > 0 {
            let n = self.chunk(addr, sectors);
            self.sequence(addr, n, 0x50)?;
            let err = self.wait(ERASE_TIMEOUT)?;
            if err != 0 {
                return Err(self.fail(format!("erase at 0x{addr:08x}"), err));
            }
            addr += n * self.bank.sector_size;
            sectors -= n;
        }
        Ok(())
    }

    /// Whether all sectors in the range are erased (DMU "verify erased"; no flash read).
    pub fn is_erased(&mut self, mut addr: u32, mut sectors: u32) -> Result<bool> {
        self.begin()?;
        while sectors > 0 {
            let n = self.chunk(addr, sectors);
            self.sequence(addr, n, 0x5F)?;
            let err = self.wait(ERASE_TIMEOUT)?;
            if err & !ERR_EVER != 0 {
                return Err(self.fail(format!("erase check at 0x{addr:08x}"), err));
            }
            if err & ERR_EVER != 0 {
                self.key(KEY_CLEAR_STATUS)?;
                return Ok(false);
            }
            addr += n * self.bank.sector_size;
            sectors -= n;
        }
        Ok(true)
    }

    /// Programs erased flash with page-aligned `data` (a multiple of the page size). Each command is
    /// one TAS transaction that also reads the result, so polling is only needed if the flash is
    /// still busy by then. Every TAS operation costs 0.1..0.2 ms at 5 MHz, so fewer operations
    /// is what makes programming faster.
    pub fn program(&mut self, addr: u32, data: &[u8]) -> Result<()> {
        let (page, burst) = (self.bank.page_size(), self.bank.burst_size());
        if addr as usize % page != 0 || data.len() % page != 0 {
            return Err(usage("flash program: data is not page aligned"));
        }
        self.begin()?;
        let mut off = 0usize;
        while off < data.len() {
            let a = addr + off as u32;
            // A burst must start on a burst boundary of the flash, not of the run (SQER otherwise).
            let n = if a as usize % burst == 0 && data.len() - off >= burst { burst } else { page };
            let mut b = Batch::new();
            b.write32(KEY as u64, if self.bank.dflash { KEY_PAGE_MODE_DFLASH } else { KEY_PAGE_MODE_PFLASH });
            // One block write per 8 bytes loads both assembly registers (0x55F0, 0x55F4).
            for w in data[off..off + n].chunks(8) {
                b.write(LOAD_PAGE as u64, w);
            }
            b.write32(SEQ_ADDR as u64, seg_a(a));
            b.write32(SEQ_COUNT as u64, 0);
            b.write32(SEQ_CMD as u64, 0xA0);
            b.write32(SEQ_CMD as u64, if n == burst { 0xA6 } else { 0xAA });
            for _ in 0..PROGRAM_SETTLE_READS {
                b.read32(DMU_HF_STATUS as u64);
            }
            b.read32(DMU_HF_STATUS as u64);
            b.read32(DMU_HF_ERRSR as u64);
            let res = self.io.batch(&b)?;
            for r in &res {
                check(r, a as u64, true)?;
            }
            let (st, err) = (res[res.len() - 2].u32(), res[res.len() - 1].u32() & ERR_MASK);
            let err = if st & (1 << self.bank.busy_bit) != 0 { self.wait(PROGRAM_TIMEOUT)? } else { err };
            if err != 0 {
                return Err(self.fail(format!("program at 0x{a:08x}"), err));
            }
            off += n;
        }
        Ok(())
    }
}

// --- Image operations ------------------------------------------------------------------------

/// Flash bank by index or name.
pub fn find_bank(cx: &Cx, spec: &str) -> Result<FlashBank> {
    cx.with(|c| {
        spec.parse::<usize>()
            .ok()
            .and_then(|i| c.flash_banks.get(i))
            .or_else(|| c.flash_banks.iter().find(|b| b.name == spec))
            .cloned()
            .ok_or_else(|| usage(format!("flash bank '{spec}' not found")))
    })
}

/// Halts all examined cores. Right after a halting reset the released HSM runs, and accesses fail
/// now and then while it does (a lost halt request, a failed status read): retried.
pub fn halt_all(cx: &Cx) -> Result<()> {
    let mut retries = 2;
    loop {
        match halt_all_once(cx) {
            Err(e) if retries > 0 => {
                retries -= 1;
                crate::log_debug!("halting all cores: {e}, retrying");
                std::thread::sleep(Duration::from_millis(10));
            }
            r => return r,
        }
    }
}

fn halt_all_once(cx: &Cx) -> Result<()> {
    let n = cx.with(|c| c.targets.len());
    let examined = |t: usize| cx.with(|c| c.targets[t].core.examined());
    for t in 0..n {
        if examined(t) && ops::state(cx, t).0 != TargetState::Halted {
            ops::halt(cx, t)?;
        }
    }
    for t in 0..n {
        if examined(t) {
            ops::wait_state(cx, t, TargetState::Halted, 2000)?;
        }
    }
    Ok(())
}

pub fn probe_bank(cx: &Cx, bank: &FlashBank) -> Result<Pflash> {
    cx.with(|c| probe(&mut c.io()?, bank))
}

/// Flash pages of `N` bytes by address.
type Pages<const N: usize> = BTreeMap<u32, [u8; N]>;

/// Pages of the image inside `[lo, hi)`, undefined bytes padded.
fn image_pages<const N: usize>(img: &Image, lo: u32, hi: u64) -> Pages<N> {
    let mut pages = BTreeMap::new();
    for s in &img.sections {
        let start = (s.addr as u64).max(lo as u64);
        let end = s.end().min(hi);
        let mut a = start;
        while a < end {
            let page = a as u32 & !(N as u32 - 1);
            let n = ((page as u64 + N as u64).min(end) - a) as usize;
            let (to, from) = ((a - page as u64) as usize, (a - s.addr as u64) as usize);
            pages.entry(page).or_insert([PAD; N])[to..to + n].copy_from_slice(&s.data[from..from + n]);
            a += n as u64;
        }
    }
    pages
}

/// Runs of consecutive pages inside one sector of `size` bytes as (address, bytes).
fn sector_runs<const N: usize>(pages: &Pages<N>, sector: u32, size: u32) -> Vec<(u32, Vec<u8>)> {
    let mut runs: Vec<(u32, Vec<u8>)> = Vec::new();
    for (&page, data) in pages.range(sector..sector.saturating_add(size)) {
        match runs.last_mut() {
            Some((a, d)) if *a + d.len() as u32 == page => d.extend_from_slice(data),
            _ => runs.push((page, data.to_vec())),
        }
    }
    runs
}

#[derive(Debug, Default, Clone)]
pub struct WriteStats {
    pub sectors: usize,
    pub unchanged: usize,
    pub erased: usize,
    pub bytes: usize,
    /// Bytes of UCB data in the image that were not written.
    pub ucb_skipped: usize,
    /// Bytes of image data outside the flash banks that were not written (see [`skip_unbanked`]).
    pub unbanked_skipped: usize,
    pub elapsed: Duration,
    /// The sectors that were programmed as (address, size).
    pub programmed: Vec<(u32, u32)>,
    /// Programmed by the RAM flash loader ([`crate::flash_loader`]) rather than over the debug
    /// interface.
    pub loader: bool,
}

impl std::fmt::Display for WriteStats {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} sectors: {} unchanged, {} programmed ({} erased first), {} bytes written in {:.1}s",
            self.sectors,
            self.unchanged,
            self.sectors - self.unchanged,
            self.erased,
            self.bytes,
            self.elapsed.as_secs_f64()
        )?;
        if self.loader {
            write!(f, " (RAM loader)")?;
        }
        if self.ucb_skipped > 0 {
            write!(f, ", {} bytes of UCB data skipped", self.ucb_skipped)?;
        }
        if self.unbanked_skipped > 0 {
            write!(f, ", {} bytes outside the flash banks skipped", self.unbanked_skipped)?;
        }
        Ok(())
    }
}

/// TC3xx UCB area (0xAF400000, 24 KB).
const UCB_START: u32 = 0xAF40_0000;
const UCB_END: u64 = 0xAF40_6000;

/// The image without its UCB data, and the number of bytes removed. `flash write_image` never
/// writes UCBs: a wrong UCB can lock the device permanently, so they go through `ucb review` and
/// `ucb write` with their checks and a confirmation (VS Code does that right after flashing).
/// Without `unlock` the UCB data is skipped with a warning, so a post-build HEX with UCB records
/// still flashes; with `unlock` it is an error pointing there.
pub fn skip_ucbs(img: &Image, unlock: bool, what: &str) -> Result<(Image, usize)> {
    let (rest, n) = img.without(UCB_START, UCB_END);
    if n > 0 {
        if unlock {
            return Err(other(format!("image has {n} bytes of UCB data (0x{UCB_START:08x}..0x{UCB_END:08x}): UCBs are written with `ucb review <files>` and `ucb write`")));
        }
        log_warn!("{what}: skipping {n} bytes of UCB data (0x{UCB_START:08x}..0x{UCB_END:08x}); UCBs are written with `ucb review <files>` and `ucb write` (VS Code: \"ucbWrite\")");
    }
    Ok((rest, n))
}

/// Distance from a cached PFLASH address (segment 0x8) to its non-cached alias (segment 0xA).
const NON_CACHED: u32 = 0x2000_0000;

/// The image with its data at the non-cached PFLASH addresses (segment 0xA) moved to the cached
/// ones (segment 0x8), wherever a flash bank covers the cached address: the same physical flash,
/// and the cfg's banks only cover the cached addresses. iLLD linker scripts put the startup code
/// there (e.g. `LCF_STARTPTR_NC_CPU0 = 0xA0000000`). Data in segment 0xA without a bank at its
/// cached address (DFLASH and UCBs at 0xAF000000 and up) stays where it is. The same bytes at
/// both addresses are fine; different bytes are an error, since the flash can only hold one.
pub fn fold_non_cached(img: &Image, banks: &[FlashBank]) -> Result<Image> {
    let mut img = img.clone();
    for b in banks.iter().filter(|b| b.base >> 28 == 0x8) {
        let lo = b.base | NON_CACHED;
        let hi = lo as u64 + b.size as u64;
        if !img.touches(lo, hi) {
            continue;
        }
        let (rest, _) = img.without(lo, hi);
        let moved = Image::from_sections(
            img.within(lo, hi).sections.into_iter().map(|s| Section { addr: s.addr - NON_CACHED, data: s.data }).collect(),
        );
        for s in moved.sections.iter().filter(|s| rest.touches(s.addr, s.end())) {
            for (i, &want) in s.data.iter().enumerate() {
                let a = s.addr + i as u32;
                if let Some(have) = rest.byte_at(a).filter(|&have| have != want) {
                    return Err(other(format!(
                        "image has different data at 0x{:08x} (0x{want:02x}) and at its cached address 0x{a:08x} (0x{have:02x}), the same flash",
                        a | NON_CACHED
                    )));
                }
            }
        }
        img = rest.overlay(&moved).0;
    }
    Ok(img)
}

/// [`fold_non_cached`] with the session's flash banks.
pub fn fold_non_cached_cx(cx: &Cx, img: &Image) -> Result<Image> {
    let banks = cx.with(|c| c.flash_banks.clone());
    fold_non_cached(img, &banks)
}

/// The image split at the flash banks: its data inside some bank, and its data outside all of them.
pub fn split_by_banks(img: &Image, banks: &[FlashBank]) -> (Image, Image) {
    let range = |b: &FlashBank| (b.base, b.base as u64 + b.size as u64);
    let inside = banks.iter().flat_map(|b| img.within(range(b).0, range(b).1).sections).collect();
    let outside = banks.iter().fold(img.clone(), |rest, b| rest.without(range(b).0, range(b).1).0);
    (Image::from_sections(inside), outside)
}

/// The image without its data outside the flash banks, and the number of bytes removed.
/// Post-build files can hold data no flash bank covers, e.g. initialized data linked to RAM
/// (shared LMU sections): it cannot be flashed, so it is skipped with a warning instead of failing
/// the whole write. An image with no data in any bank is still an error: that is a missing
/// offset or flash bank rather than some stray data.
pub fn skip_unbanked(cx: &Cx, img: &Image, what: &str) -> Result<(Image, usize)> {
    let banks = cx.with(|c| c.flash_banks.clone());
    let (inside, outside) = split_by_banks(img, &banks);
    let Some(first) = outside.sections.first() else { return Ok((inside, 0)) };
    if inside.sections.is_empty() {
        return Err(other(format!("no flash bank for image data at 0x{:08x} ({} bytes)", first.addr, first.data.len())));
    }
    const SHOWN: usize = 4;
    let mut spans: Vec<String> = outside.sections.iter().take(SHOWN).map(|s| format!("0x{:08x}..0x{:08x}", s.addr, s.end())).collect();
    if outside.sections.len() > SHOWN {
        spans.push(format!("{} more", outside.sections.len() - SHOWN));
    }
    let n = outside.size();
    log_warn!("{what}: skipping {n} bytes outside the flash banks ({})", spans.join(", "));
    Ok((inside, n))
}

/// What a flash write programs of the image (its data inside the flash banks, non-cached PFLASH
/// data at its cached address, see [`fold_non_cached`]), for verifying it. Unchanged without flash
/// banks (a probe that programs from its own download list).
pub fn flash_part(cx: &Cx, img: &Image) -> Result<Image> {
    let banks = cx.with(|c| c.flash_banks.clone());
    if banks.is_empty() {
        return Ok(img.clone());
    }
    Ok(split_by_banks(&fold_non_cached(img, &banks)?, &banks).0)
}

/// Programs the image into the flash banks (`flash write_image`): erased sectors are
/// programmed, other touched sectors are erased first (an error without `erase`).
pub fn write_image(cx: &Cx, img: &Image, erase: bool) -> Result<WriteStats> {
    write_image_with(cx, img, erase, false, false)
}

/// Like [`write_image`]; with `incremental`, programmed sectors whose image pages already
/// hold the image data are skipped. That reads the image pages, which is only safe when
/// they are programmed: reading erased PFLASH raises an ECC error that the application's
/// SMU configuration may turn into a reset (seen on the TC377 board). `unlock`: see [`skip_ucbs`].
pub fn write_image_with(cx: &Cx, img: &Image, erase: bool, incremental: bool, unlock: bool) -> Result<WriteStats> {
    cx.with(|c| crate::reverse::clear(c, "flash programmed"));
    let (img, ucb_skipped) = skip_ucbs(img, unlock, "flash write_image")?;
    let img = fold_non_cached_cx(cx, &img)?;
    // A section may span adjacent banks (merged images, e.g. pfls0 into pfls1): the loop below
    // writes each bank's part of the image.
    let (img, unbanked_skipped) = skip_unbanked(cx, &img, "flash write_image")?;
    let img = &img;
    let banks = cx.with(|c| c.flash_banks.clone());
    halt_all(cx)?;
    let t0 = Instant::now();
    let mut stats = WriteStats { ucb_skipped, unbanked_skipped, ..Default::default() };
    let mut loader = None;
    let r = write_banks(cx, img, &banks, Mode { erase, incremental }, &mut loader, &mut stats);
    // The loader is stopped in every case: CPU0 runs it.
    let stopped = loader.map(|l| l.stop(cx));
    match (r, stopped) {
        (Err(e), Some(Err(s))) => {
            log_warn!("flash loader: stopping it failed: {s}");
            return Err(e);
        }
        (Err(e), _) => return Err(e),
        (Ok(()), Some(Err(s))) => return Err(s),
        _ => {}
    }
    stats.elapsed = t0.elapsed();
    Ok(stats)
}

#[derive(Clone, Copy)]
struct Mode {
    erase: bool,
    incremental: bool,
}

/// The banks' part of `img`: through the RAM flash loader if `flash loader` is on and it starts
/// (once, at the first bank written; left in `loader` for the caller to stop), else through the
/// DMU directly. All banks are checked before the first one is changed.
fn write_banks(cx: &Cx, img: &Image, banks: &[FlashBank], mode: Mode, loader: &mut Option<Loader>, stats: &mut WriteStats) -> Result<()> {
    let mut parts = Vec::new();
    for bank in banks {
        let hi = bank.base as u64 + bank.size as u64;
        if !img.touches(bank.base, hi) {
            continue;
        }
        let layout = probe_bank(cx, bank)?;
        cx.with(|c| check_writable(&mut c.io()?, &bank.name, &layout))?;
        let end = bank.base as u64 + layout.size as u64;
        if layout.complement && img.touches(end as u32, hi) {
            return Err(other(format!(
                "{}: image data at or above 0x{end:08x}, but in complement sensing mode the bank has only {} KB",
                bank.name,
                layout.size / 1024
            )));
        }
        parts.push((bank, layout, end));
    }
    let mut tried = !cx.with(|c| c.flash_loader);
    for (bank, layout, hi) in parts {
        if !tried {
            tried = true;
            *loader = Loader::start(cx)?;
            stats.loader = loader.is_some();
        }
        if layout.dflash {
            write_pages(cx, bank, layout, &image_pages::<DF_PAGE>(img, bank.base, hi), mode, loader, stats)?;
        } else {
            write_pages(cx, bank, layout, &image_pages::<PF_PAGE>(img, bank.base, hi), mode, loader, stats)?;
        }
    }
    Ok(())
}

/// Writes the image's pages of one bank, through the loader if there is one.
fn write_pages<const N: usize>(
    cx: &Cx,
    bank: &FlashBank,
    layout: Pflash,
    pages: &Pages<N>,
    mode: Mode,
    loader: &mut Option<Loader>,
    stats: &mut WriteStats,
) -> Result<()> {
    let sectors: BTreeSet<u32> = pages.keys().map(|p| p - (p - bank.base) % layout.sector_size).collect();
    log_info!("{}: checking {} sectors for {} bytes of image data", bank.name, sectors.len(), pages.len() * N);
    match loader {
        Some(l) => write_bank_loader(cx, l, bank, &layout, pages, &sectors, mode, stats),
        None => write_bank_dmu(cx, bank, layout, pages, &sectors, mode, stats),
    }
}

fn progress(bank: &FlashBank, i: usize, n: usize) {
    if (i + 1).is_multiple_of(16) || i + 1 == n {
        log_info!("{}: {}/{} sectors done", bank.name, i + 1, n);
    }
}

/// Whether the image pages of `sector` already hold the image data. Only for programmed sectors:
/// reading erased PFLASH raises ECC errors (see [`write_image_with`]).
fn sector_unchanged<const N: usize>(io: &mut Io, pages: &Pages<N>, sector: u32, size: u32) -> bool {
    sector_runs(pages, sector, size).iter().all(|(a, d)| io.read(seg_a(*a), d.len()).is_ok_and(|r| r == *d))
}

/// In complement sensing mode an erase check or a read may take a programmed sector for erased or
/// unchanged (see the module): erased without asking where the caller allows it.
fn always_erase(layout: &Pflash, mode: Mode) -> bool {
    layout.complement && mode.erase
}

/// One sector at a time over the debug interface: erase check, erase if needed, program.
fn write_bank_dmu<const N: usize>(
    cx: &Cx,
    bank: &FlashBank,
    layout: Pflash,
    pages: &Pages<N>,
    sectors: &BTreeSet<u32>,
    mode: Mode,
    stats: &mut WriteStats,
) -> Result<()> {
    let size = layout.sector_size;
    let always_erase = always_erase(&layout, mode);
    for (i, &sector) in sectors.iter().enumerate() {
        let runs = sector_runs(pages, sector, size);
        let (unchanged, erased, bytes) = cx.with(|c| -> Result<(bool, bool, usize)> {
            let mut io = c.io()?;
            let mut f = Driver::new(&mut io, layout);
            let blank = !always_erase && f.is_erased(sector, 1)?;
            if !blank {
                if mode.incremental && !layout.complement && sector_unchanged(f.io, pages, sector, size) {
                    return Ok((true, false, 0));
                }
                if !mode.erase {
                    return Err(other(format!("sector 0x{sector:08x} is not erased (use 'flash write_image erase')")));
                }
                f.erase(sector, 1)?;
            }
            let mut bytes = 0;
            for (a, d) in &runs {
                f.program(*a, d)?;
                bytes += d.len();
            }
            Ok((false, !blank, bytes))
        })?;
        stats.sectors += 1;
        stats.unchanged += unchanged as usize;
        stats.erased += erased as usize;
        stats.bytes += bytes;
        if !unchanged {
            stats.programmed.push((sector, size));
        }
        progress(bank, i, sectors.len());
    }
    Ok(())
}

/// Runs of consecutive sectors in `sectors` as (first, count).
fn sector_ranges(sectors: &BTreeSet<u32>, size: u32) -> Vec<(u32, u32)> {
    let mut out: Vec<(u32, u32)> = Vec::new();
    for &s in sectors {
        match out.last_mut() {
            Some((first, n)) if *first + *n * size == s => *n += 1,
            _ => out.push((s, 1)),
        }
    }
    out
}

/// The programmed `sectors` whose image pages already hold the image data, compared by the
/// loader's checksums ([`Loader::checksum_runs`]) instead of reading the flash back.
fn checksums_unchanged<const N: usize>(
    cx: &Cx,
    l: &mut Loader,
    layout: &Pflash,
    pages: &Pages<N>,
    sectors: &[u32],
) -> Result<BTreeSet<u32>> {
    // (sector, run address, run bytes, the image's sums) for every image run of the sectors.
    let mut runs = Vec::new();
    for &sector in sectors {
        for (a, d) in sector_runs(pages, sector, layout.sector_size) {
            runs.push((sector, a, d.len() as u32, crate::flash_loader::checksum(&d)));
        }
    }
    let mut changed = BTreeSet::new();
    for group in runs.chunks(l.max_runs()) {
        let list: Vec<(u32, u32)> = group.iter().map(|r| (r.1, r.2)).collect();
        for (r, got) in group.iter().zip(l.checksum_runs(cx, layout, &list)?) {
            if got != r.3 {
                changed.insert(r.0);
            }
        }
    }
    Ok(sectors.iter().copied().filter(|s| !changed.contains(s)).collect())
}

/// Through the RAM flash loader: one blank check per run of sectors, erases of up to 512 KB per
/// command, then the data in slots of 8 KB, while the loader works on the previous one. DFLASH is
/// compared by reading it: erased it reads as zero without an ECC error (UM 6.3.3.2), and it is small.
#[allow(clippy::too_many_arguments)]
fn write_bank_loader<const N: usize>(
    cx: &Cx,
    l: &mut Loader,
    bank: &FlashBank,
    layout: &Pflash,
    pages: &Pages<N>,
    sectors: &BTreeSet<u32>,
    mode: Mode,
    stats: &mut WriteStats,
) -> Result<()> {
    let size = layout.sector_size;
    let mut blank = BTreeSet::new();
    let to_check = if always_erase(layout, mode) { BTreeSet::new() } else { sectors.clone() };
    for (first, n) in sector_ranges(&to_check, size) {
        for (i, b) in l.blank_check(cx, layout, first, n)?.into_iter().enumerate() {
            if b {
                blank.insert(first + i as u32 * size);
            }
        }
    }
    let programmed: Vec<u32> = sectors.difference(&blank).copied().collect();
    let unchanged = match (mode.incremental && !layout.complement, l.checksums() && !layout.dflash) {
        (false, _) => BTreeSet::new(),
        (true, true) => checksums_unchanged(cx, l, layout, pages, &programmed)?,
        (true, false) => {
            let mut same = BTreeSet::new();
            for &sector in &programmed {
                if cx.with(|c| c.io().map(|mut io| sector_unchanged(&mut io, pages, sector, size)))? {
                    same.insert(sector);
                }
            }
            same
        }
    };
    let mut to_erase = BTreeSet::new();
    for &sector in programmed.iter().filter(|s| !unchanged.contains(s)) {
        if !mode.erase {
            return Err(other(format!("sector 0x{sector:08x} is not erased (use 'flash write_image erase')")));
        }
        to_erase.insert(sector);
    }
    for (first, n) in sector_ranges(&to_erase, size) {
        let (mut addr, mut left) = (first, n);
        while left > 0 {
            let k = erase_chunk(layout, addr, left);
            l.erase(cx, layout, addr, k)?;
            addr += k * size;
            left -= k;
        }
    }
    for (i, &sector) in sectors.iter().enumerate() {
        stats.sectors += 1;
        if unchanged.contains(&sector) {
            stats.unchanged += 1;
        } else {
            for (a, d) in sector_runs(pages, sector, size) {
                // Split at slot-size boundaries of the flash (multiples of 256 bytes), so the bursts stay aligned.
                let mut off = 0;
                while off < d.len() {
                    let addr = a + off as u32;
                    let slot = l.slot_data();
                    let n = (slot - addr as usize % slot).min(d.len() - off);
                    l.program(cx, layout, addr, &d[off..off + n])?;
                    off += n;
                }
                stats.bytes += d.len();
            }
            stats.erased += to_erase.contains(&sector) as usize;
            stats.programmed.push((sector, size));
        }
        progress(bank, i, sectors.len());
    }
    l.drain(cx)
}

/// Compares the image with target memory (`verify_image`). Returns the number
/// of bytes compared, or the first difference as an error. UCB data is not compared,
/// since write_image does not write it.
pub fn verify_image(cx: &Cx, img: &Image) -> Result<usize> {
    let (img, _) = skip_ucbs(img, false, "verify_image")?;
    let img = &img;
    let mut total = 0;
    let mut diffs = 0usize;
    let mut first: Option<(u32, u8, u8)> = None;
    for s in &img.sections {
        for (k, chunk) in s.data.chunks(VERIFY_CHUNK).enumerate() {
            let addr = s.addr + (k * VERIFY_CHUNK) as u32;
            let read_at = if is_flash_address(addr) { seg_a(addr) } else { addr };
            let got = ops::read_memory(cx, read_at, chunk.len())
                .map_err(|e| other(format!("verify failed: cannot read 0x{addr:08x} ({} bytes): {e}", chunk.len())))?;
            for (i, (want, have)) in chunk.iter().zip(&got).enumerate() {
                if want != have {
                    diffs += 1;
                    first.get_or_insert((addr + i as u32, *want, *have));
                }
            }
            total += chunk.len();
        }
    }
    match first {
        None => Ok(total),
        Some((a, want, have)) => Err(other(format!(
            "verify failed: {diffs} of {total} bytes differ, first at 0x{a:08x} (image 0x{want:02x}, target 0x{have:02x})"
        ))),
    }
}

/// Sector erase check of a whole bank: (sector address, erased).
pub fn erase_check(cx: &Cx, bank: &FlashBank) -> Result<Vec<(u32, bool)>> {
    halt_all(cx)?;
    let layout = probe_bank(cx, bank)?;
    cx.with(|c| {
        let mut io = c.io()?;
        let mut f = Driver::new(&mut io, layout);
        let n = layout.size / layout.sector_size;
        (0..n).map(|i| bank.base + i * layout.sector_size).map(|a| f.is_erased(a, 1).map(|e| (a, e))).collect()
    })
}

/// Erases sectors `first..=last` of a bank.
pub fn erase_sectors(cx: &Cx, bank: &FlashBank, first: u32, last: u32) -> Result<()> {
    cx.with(|c| crate::reverse::clear(c, "flash erased"));
    halt_all(cx)?;
    let layout = probe_bank(cx, bank)?;
    let count = layout.size / layout.sector_size;
    if first > last || last >= count {
        return Err(usage(format!("invalid sector range {first}..{last} (bank has {count} sectors)")));
    }
    cx.with(|c| {
        let mut io = c.io()?;
        check_writable(&mut io, &bank.name, &layout)?;
        Driver::new(&mut io, layout).erase(bank.base + first * layout.sector_size, last - first + 1)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image::Section;

    #[test]
    fn pages_and_runs() {
        let img = Image::from_sections(vec![
            Section { addr: 0x8012_0404, data: vec![1; 40] },
            Section { addr: 0x8012_4000, data: vec![2; 3] },
        ]);
        let pages = image_pages::<PF_PAGE>(&img, 0x8000_0000, 0x8030_0000);
        assert_eq!(pages.keys().copied().collect::<Vec<_>>(), vec![0x8012_0400, 0x8012_0420, 0x8012_4000]);
        assert_eq!(&pages[&0x8012_0400][..6], &[PAD, PAD, PAD, PAD, 1, 1]);
        let runs = sector_runs(&pages, 0x8012_0000, SECTOR_SIZE);
        assert_eq!(runs.len(), 1);
        assert_eq!((runs[0].0, runs[0].1.len()), (0x8012_0400, 64));
        assert_eq!(sector_runs(&pages, 0x8012_4000, SECTOR_SIZE)[0].1[..4], [2, 2, 2, PAD]);
        // DFLASH pages are 8 bytes: what the image does not define next to them stays erased.
        let img = Image::from_sections(vec![Section { addr: 0xAF00_0FFC, data: vec![3; 8] }]);
        let pages = image_pages::<DF_PAGE>(&img, 0xAF00_0000, 0xAF04_0000);
        assert_eq!(sector_runs(&pages, 0xAF00_0000, 4096), vec![(0xAF00_0FF8, vec![PAD, PAD, PAD, PAD, 3, 3, 3, 3])]);
        assert_eq!(sector_runs(&pages, 0xAF00_1000, 4096), vec![(0xAF00_1000, vec![3, 3, 3, 3, PAD, PAD, PAD, PAD])]);
    }

    #[test]
    fn split_by_banks_keeps_what_the_banks_cover() {
        let bank = |name: &str, base, size| FlashBank { name: name.into(), base, size, ..Default::default() };
        let banks = [bank("pfls0", 0x8000_0000, 0x30_0000), bank("pfls1", 0x8030_0000, 0x30_0000)];
        // bm.hex of bmw_sfs-25: Dlog data linked to the non-cached LMU next to PFLASH data, and a
        // section across the pfls0/pfls1 boundary.
        let img = Image::from_sections(vec![
            Section { addr: 0x8000_0000, data: vec![1; 16] },
            Section { addr: 0x802F_FFF8, data: vec![2; 16] },
            Section { addr: 0xB004_0000, data: vec![0; 10] },
            Section { addr: 0xB004_0030, data: vec![0; 0x12c] },
        ]);
        let (inside, outside) = split_by_banks(&img, &banks);
        assert_eq!(inside.sections.iter().map(|s| (s.addr, s.data.len())).collect::<Vec<_>>(), vec![(0x8000_0000, 16), (0x802F_FFF8, 16)]);
        assert_eq!(outside.sections.iter().map(|s| (s.addr, s.data.len())).collect::<Vec<_>>(), vec![(0xB004_0000, 10), (0xB004_0030, 0x12c)]);
        // A bank boundary inside a section keeps the bytes on both sides.
        let (inside, _) = split_by_banks(&img, &banks[..1]);
        assert_eq!(inside.sections[1].data.len(), 8);
    }

    #[test]
    fn non_cached_pflash_data_goes_to_the_cached_bank() {
        let bank = |name: &str, base, size| FlashBank { name: name.into(), base, size, ..Default::default() };
        let banks = [bank("pfls0", 0x8000_0000, 0x30_0000), bank("pfls1", 0x8030_0000, 0x30_0000), bank("dfls0", 0xAF00_0000, 0x4_0000)];
        let spans = |img: &Image| img.sections.iter().map(|s| (s.addr, s.data.clone())).collect::<Vec<_>>();
        // iLLD startup code at the non-cached starts of CPU0 and CPU1/2, next to cached code, DFLASH
        // and RAM data.
        let img = Image::from_sections(vec![
            Section { addr: 0xA000_0000, data: vec![1; 32] },
            Section { addr: 0x8000_0020, data: vec![2; 8] },
            Section { addr: 0xA030_0200, data: vec![3; 56] },
            Section { addr: 0xAF00_0000, data: vec![4; 8] },
            Section { addr: 0xB004_0000, data: vec![5; 4] },
        ]);
        let folded = fold_non_cached(&img, &banks).unwrap();
        assert_eq!(
            spans(&folded),
            vec![
                (0x8000_0000, [vec![1; 32], vec![2; 8]].concat()),
                (0x8030_0200, vec![3; 56]),
                (0xAF00_0000, vec![4; 8]),
                (0xB004_0000, vec![5; 4]),
            ]
        );
        // Folding again changes nothing.
        assert_eq!(fold_non_cached(&folded, &banks).unwrap(), folded);
        // Without a bank at the cached address the data stays (and is skipped as unbanked later).
        assert!(spans(&fold_non_cached(&img, &banks[1..]).unwrap()).contains(&(0xA000_0000, vec![1; 32])));
        // The same bytes at both addresses are written once; different bytes are an error.
        let both = Image::from_sections(vec![Section { addr: 0x8000_0000, data: vec![1; 40] }, Section { addr: 0xA000_0000, data: vec![1; 32] }]);
        assert_eq!(spans(&fold_non_cached(&both, &banks).unwrap()), vec![(0x8000_0000, vec![1; 40])]);
        let clash = Image::from_sections(vec![Section { addr: 0x8000_0010, data: vec![9; 4] }, Section { addr: 0xA000_0000, data: vec![1; 32] }]);
        let e = fold_non_cached(&clash, &banks).unwrap_err().to_string();
        assert!(e.contains("0xa0000010") && e.contains("0x80000010"), "{e}");
    }

    #[test]
    fn layout_and_chunks() {
        let b = pflash_banks(7)[1];
        assert_eq!((b.base, b.busy_bit), (0x8030_0000, 3));
        let mut sim = crate::sim::SimAdapter::new();
        let mut io = Io::new(&mut sim);
        let d = Driver::new(&mut io, b);
        // 1 MB physical sectors: at most 32 logical sectors, never across 0x80400000.
        assert_eq!(d.chunk(0x8030_0000, 100), 32);
        assert_eq!(d.chunk(0x803F_C000, 100), 1);
        assert_eq!(seg_a(0x8012_0400), 0xA012_0400);
        // DFLASH0: 4 KB sectors, at most 64 per command.
        let df = Driver::new(d.io, DF0);
        assert_eq!((df.chunk(0xAF00_0000, 300), df.chunk(0xAF0F_F000, 300)), (64, 1));
        // In complement sensing mode: 2 KB sectors, half the addresses.
        let dc = Driver::new(df.io, DF1.in_complement_mode());
        assert_eq!((dc.bank.size, dc.bank.sector_size, dc.chunk(0xAFC0_F800, 300)), (64 * 1024, 2048, 1));
        assert_eq!(err_text(ERR_PROER | ERR_PVER), "protection error, program verify error");
    }

    #[test]
    fn bank_layouts() {
        let busy = |v, base, size| bank_layout(v, base, size).map(|(p, g)| (p.busy_bit, p.dflash, g));
        // Table variants: full or smaller banks, also through the non-cached segment.
        assert_eq!(busy(0x7, 0x8030_0000, 3 * MB), Some((3, false, false)));
        assert_eq!(busy(0x7, 0xA000_0000, 2 * MB), Some((2, false, false)));
        assert_eq!(busy(0x9, 0x80F0_0000, MB), Some((7, false, false)));
        assert_eq!(busy(0x8, 0x80C0_0000, MB), None);
        assert_eq!(busy(0x6, 0x8000_0000, 3 * MB), None);
        assert_eq!(busy(0x7, 0x8000_0000, 3 * MB + SECTOR_SIZE), None);
        // Variants without a table entry use the common scheme.
        assert_eq!(busy(0x3, 0x8000_0000, 2 * MB), Some((2, false, true)));
        assert_eq!(busy(0x5, 0x8030_0000, 2 * MB), Some((3, false, true)));
        assert_eq!(busy(0x5, 0x8010_0000, MB), None);
        assert_eq!(busy(0x5, 0x8120_0000, MB), None);
        // DFLASH on every variant.
        assert_eq!(busy(0x7, 0xAF00_0000, 0x4_0000), Some((0, true, false)));
        assert_eq!(busy(0x3, 0xAFC0_0000, 0x2_0000), Some((1, true, false)));
        assert_eq!(busy(0x3, 0xAFC0_0000, 0x4_0000), None);
        let (p, _) = bank_layout(0x7, 0xA030_0000, MB).unwrap();
        assert_eq!((p.base, p.size, p.sector_size, p.phys_sector), (0xA030_0000, MB, SECTOR_SIZE, MB));
    }
}
