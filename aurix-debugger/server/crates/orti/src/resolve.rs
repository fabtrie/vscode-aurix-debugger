//! Turning ORTI attributes into values a panel can show.
//!
//! An ORTI attribute is a C expression, but the expressions fall into three very different
//! classes and it matters which one you have:
//!
//! * **Constant.** `vs_SMP_NUMCPU = "2"`, `STACK = "&OsCfg_Stack_OsCore0_Kernel"`,
//!   `SIZE = "sizeof(OsCfg_Stack_OsCore0_Error_Dyn)"`. Resolved once when the file is loaded and
//!   never read from the target again.
//! * **Direct.** `RUNNINGTASK[0] = "OsCfg_Trace_OsCore0_Dyn.CurrentTask"`. A single lvalue at a
//!   fixed address, so it becomes exactly one DAQ point and the sampled bytes *are* the value.
//!   Most live attributes are this, which is why a whole task table costs so few bus accesses.
//! * **Computed.** `STATE = "…OsState == 2 ? ( … ? 0 : …State ) : 0xFF"`. There is no single
//!   address to sample, and which addresses it needs depends on the values it finds. Each refresh
//!   evaluates the expression against the target.
//!
//! Planning reads nothing from the target. An expression that wants a read is computed, whatever
//! the read would have returned, so loading a file costs no bus access and gives the same plans
//! with the board off, the OS down or the application running. The price: a mistake behind the
//! first read (`a == 2 ? misspelled : 0`) shows up when the value is read, not at load.

use std::sync::Arc;

use crate::{AttrDecl, AttrKind, EnumValue};
use symbols::expr::{Eval, Expr, Place, SymbolRef, Target};
use symbols::Symbols;

/// Hex for a value too wide to be a number.
fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// How an attribute's value is produced.
#[derive(Clone, Debug, PartialEq)]
pub enum Plan {
    /// A `STRING` attribute: literal prose, never evaluated. `ACTION = "SET_EVENT task ev"`.
    Text(String),
    /// Needs no target access. The bytes are the value, little endian.
    Const(Vec<u8>),
    /// A single lvalue at a fixed address: one DAQ point.
    Direct { addr: u32, size: u32, bits: Option<(u32, u32)> },
    /// Evaluated against the target on every refresh.
    Computed,
}

impl Plan {
    /// Whether the value can change while the target runs.
    pub fn is_live(&self) -> bool {
        matches!(self, Plan::Direct { .. } | Plan::Computed)
    }
}

/// One planned attribute of one object.
#[derive(Clone, Debug)]
pub struct Attribute {
    pub name: String,
    /// The logical core, for an attribute declared `NAME[]`.
    pub index: Option<u32>,
    pub plan: Plan,
    /// Kept for [`Plan::Computed`], which is evaluated each refresh.
    pub expr: Option<Expr>,
    /// The enumerators of the declaration, shared by every object that has the attribute.
    pub enums: Arc<EnumTable>,
    /// Why the attribute could not be planned. It is still listed, so a panel can show the
    /// reason in the cell instead of dropping the row.
    pub error: Option<String>,
}

/// The enumerators of one declared attribute, with every value reduced to the integer the target
/// will hold.
///
/// Belongs to the declaration, not to the object: a file with 1800 spinlocks declares one
/// `vs_LOCKED` list that names all of them, so a table per object is millions of evaluations.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct EnumTable {
    /// Display names by ordinal, taken from the **ORTI declaration**, not from DWARF. This is
    /// what turns a task's stored priority ordinal back into "420".
    pub names: Vec<(i64, String)>,
    /// The object an enumerator points at, by ordinal, for follow-the-link.
    pub links: Vec<(i64, String)>,
}

impl EnumTable {
    /// Most enumerators are ordinals, but the interesting ones are addresses:
    /// `"IdleTask_OsCore0" = "&OsCfg_Trace_IdleTask_OsCore0"`. Without evaluating those,
    /// `RUNNINGTASK` shows a bare pointer instead of the name of the task that is running. They
    /// need symbols but no target - taking an address reads nothing - so an enumerator that does
    /// want a read is dropped rather than given a value that was true once.
    pub fn new(syms: &Symbols, decl: &AttrDecl) -> EnumTable {
        let mut table = EnumTable::default();
        let types = |n: &str| Eval::<NoTarget>::resolve_type(syms, n);
        for e in &decl.enums {
            let v = match &e.value {
                EnumValue::Const(v) => *v,
                EnumValue::Expr(x) => match parse_int(x).or_else(|| const_value(syms, x, &types)) {
                    Some(v) => v,
                    None => continue,
                },
            };
            table.names.push((v, e.name.clone()));
            if let Some(l) = &e.link {
                table.links.push((v, l.clone()));
            }
        }
        table
    }
}

impl Attribute {
    fn failed(decl: &AttrDecl, index: Option<u32>, enums: &Arc<EnumTable>, error: String) -> Attribute {
        Attribute {
            name: decl.name.clone(),
            index,
            plan: Plan::Const(Vec::new()),
            expr: None,
            enums: enums.clone(),
            error: Some(error),
        }
    }

    /// The display text for a value, from the ORTI enumerator list.
    pub fn enum_name(&self, v: i64) -> Option<&str> {
        self.enums.names.iter().find(|(k, _)| *k == v).map(|(_, n)| n.as_str())
    }

    /// Raw bytes turned into something a panel can put in a cell.
    pub fn show(&self, bytes: &[u8]) -> Shown {
        let plain = |text: String| Shown { text, number: None, link: None };
        if let Plan::Text(s) = &self.plan {
            return plain(s.clone());
        }
        if bytes.is_empty() {
            return plain(String::new());
        }
        if bytes.len() > 8 {
            return plain(hex(bytes));
        }
        let mut raw = 0u64;
        for (i, &b) in bytes.iter().enumerate() {
            raw |= (b as u64) << (8 * i);
        }
        let v = raw as i64;
        Shown {
            text: self.enum_name(v).map_or_else(|| v.to_string(), str::to_string),
            number: Some(v),
            link: self.enums.links.iter().find(|(k, _)| *k == v).map(|(_, l)| l.clone()),
        }
    }

}

/// A value as a panel should render it.
#[derive(Clone, Debug, PartialEq)]
pub struct Shown {
    /// Always renderable: an enumerator name, a number, or literal text.
    pub text: String,
    /// The raw integer behind `text`, when there is one.
    pub number: Option<i64>,
    /// The object this value points at, when the matching enumerator names one. This is what
    /// makes a task's stack, or a spinlock's owner, clickable.
    pub link: Option<String>,
}

/// A target that reaches nothing. Used to name the type parameter when calling an associated
/// function of [`Eval`] that does not need a target, and as a stand-in where reads are a bug.
pub struct NoTarget;

impl Target for NoTarget {
    fn pc(&self) -> Option<u32> {
        None
    }
    fn reg(&self, _: u16) -> Option<u32> {
        None
    }
    fn read(&mut self, addr: u32, _: usize) -> Result<Vec<u8>, String> {
        Err(format!("0x{addr:08x} is not readable here"))
    }
    fn symbol(&mut self, _: &str) -> Option<SymbolRef> {
        None
    }
}

/// The target an expression is planned with: it refuses the first read, which ends the
/// evaluation, and remembers that there was one.
#[derive(Default)]
struct Probe {
    wanted_read: bool,
}

impl Target for Probe {
    fn pc(&self) -> Option<u32> {
        None
    }
    fn reg(&self, _: u16) -> Option<u32> {
        None
    }
    fn read(&mut self, _: u32, _: usize) -> Result<Vec<u8>, String> {
        self.wanted_read = true;
        Err("needs the target".into())
    }
    fn symbol(&mut self, _: &str) -> Option<SymbolRef> {
        None
    }
}

/// Evaluates an enumerator expression that needs no target access, such as `&OsCfg_Trace_Idle`
/// or `~((Os_Hal_AddressType)0)`.
fn const_value(syms: &Symbols, text: &str, types: &dyn Fn(&str) -> Option<symbols::types::TypeId>) -> Option<i64> {
    let e = symbols::expr::parse(text, types).ok()?;
    let mut t = NoTarget;
    let mut ev = Eval::new(syms, &mut t);
    let v = ev.eval(&e).ok()?;
    let b = ev.load(&v).ok()?;
    let mut raw = 0u64;
    for (i, &x) in b.iter().take(8).enumerate() {
        raw |= (x as u64) << (8 * i);
    }
    Some(raw as i64)
}

/// An integer literal as ORTI writes them in quotes: `"2"`, `"0x02"`, `"0xFF"`.
fn parse_int(s: &str) -> Option<i64> {
    let s = s.trim();
    let (neg, s) = match s.strip_prefix('-') {
        Some(r) => (true, r.trim()),
        None => (false, s),
    };
    let v = match s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        Some(h) => i64::from_str_radix(h, 16).ok().or_else(|| u64::from_str_radix(h, 16).ok().map(|v| v as i64))?,
        None => s.parse::<i64>().ok()?,
    };
    Some(if neg { -v } else { v })
}

/// Plans one attribute.
///
/// The target is not read: see [the module](self).
///
/// `enums` is the [`EnumTable`] of `decl`, made once and shared by every attribute planned from it.
pub fn plan(syms: &Symbols, decl: &AttrDecl, enums: &Arc<EnumTable>, index: Option<u32>, raw: &str) -> Attribute {
    if decl.kind == AttrKind::String {
        return Attribute {
            name: decl.name.clone(),
            index,
            plan: Plan::Text(raw.to_string()),
            expr: None,
            enums: enums.clone(),
            error: None,
        };
    }

    let types = |n: &str| Eval::<NoTarget>::resolve_type(syms, n);
    let expr = match symbols::expr::parse(raw, &types) {
        Ok(e) => e,
        Err(e) => return Attribute::failed(decl, index, enums, format!("{e} in `{raw}`")),
    };

    let mut probe = Probe::default();
    let plan = match Eval::new(syms, &mut probe).eval(&expr) {
        _ if probe.wanted_read => Plan::Computed,
        Err(e) => return Attribute::failed(decl, index, enums, format!("{e} in `{raw}`")),
        Ok(value) => match (&value.place, &value.bytes) {
            // An lvalue reached without reading anything is a fixed address: one point.
            (Place::Memory(a), _) => Plan::Direct { addr: *a, size: syms.type_info(&value.ty).size.max(1), bits: None },
            (Place::Bits { addr, storage, shift, bits }, _) => {
                Plan::Direct { addr: *addr, size: (*storage).max(1), bits: Some((*shift, *bits)) }
            }
            // A computed value that needed no reads is constant for the life of the program.
            (Place::None, Some(b)) => Plan::Const(b.clone()),
            (Place::None, None) => return Attribute::failed(decl, index, enums, format!("`{raw}` produced no value")),
            (Place::Register(_), _) => {
                return Attribute::failed(decl, index, enums, format!("`{raw}` is a register value, which has no address to sample"))
            }
        },
    };

    Attribute { name: decl.name.clone(), index, plan, expr: Some(expr), enums: enums.clone(), error: None }
}

/// Reads one planned attribute from the target.
///
/// `Text` and `Const` never touch it, which on a real file is nearly half of every table.
pub fn value(syms: &Symbols, target: &mut dyn Target, attr: &Attribute) -> Result<Vec<u8>, String> {
    match &attr.plan {
        Plan::Text(s) => Ok(s.as_bytes().to_vec()),
        Plan::Const(b) => Ok(b.clone()),
        Plan::Direct { addr, size, bits } => {
            let raw = target.read(*addr, *size as usize)?;
            let Some((shift, n)) = bits else { return Ok(raw) };
            let mut w = 0u64;
            for (i, &b) in raw.iter().take(8).enumerate() {
                w |= (b as u64) << (8 * i);
            }
            let mask = if *n >= 64 { u64::MAX } else { (1u64 << n) - 1 };
            let field = (w >> (*shift).min(63)) & mask;
            Ok(field.to_le_bytes()[..(*size as usize).min(8)].to_vec())
        }
        Plan::Computed => {
            let expr = attr.expr.as_ref().ok_or("no expression to evaluate")?;
            let mut ev = Eval::new(syms, target);
            let v = ev.eval(expr)?;
            ev.load(&v)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Memory made of blocks, counting the reads; reads outside the blocks fail.
    #[derive(Default)]
    struct Mem {
        blocks: Vec<(u32, Vec<u8>)>,
        /// Addresses outside the blocks read as zero.
        zeros: bool,
        reads: u32,
    }

    impl Mem {
        fn with(blocks: &[(u32, &[u8])]) -> Mem {
            Mem { blocks: blocks.iter().map(|(a, b)| (*a, b.to_vec())).collect(), ..Mem::default() }
        }
    }

    impl Target for Mem {
        fn pc(&self) -> Option<u32> {
            None
        }
        fn reg(&self, _: u16) -> Option<u32> {
            None
        }
        fn read(&mut self, addr: u32, len: usize) -> Result<Vec<u8>, String> {
            self.reads += 1;
            let hit = self.blocks.iter().find_map(|(a, b)| b.get(addr.checked_sub(*a)? as usize..)?.get(..len));
            match hit {
                Some(b) => Ok(b.to_vec()),
                None if self.zeros => Ok(vec![0; len]),
                None => Err(format!("no memory at 0x{addr:08x}")),
            }
        }
        fn symbol(&mut self, _: &str) -> Option<SymbolRef> {
            None
        }
    }

    /// One attribute with a table of its own.
    fn plan(syms: &Symbols, decl: &AttrDecl, index: Option<u32>, raw: &str) -> Attribute {
        super::plan(syms, decl, &Arc::new(EnumTable::new(syms, decl)), index, raw)
    }

    fn fixtures() -> Option<(Symbols, crate::OrtiFile)> {
        let (Ok(elf), Ok(ort)) = (std::env::var("AURIX_TEST_ELF"), std::env::var("AURIX_TEST_ORTI")) else {
            eprintln!("AURIX_TEST_ELF / AURIX_TEST_ORTI not set, skipping");
            return None;
        };
        if !std::path::Path::new(&elf).exists() || !std::path::Path::new(&ort).exists() {
            eprintln!("test ELF or ORTI file not found, skipping");
            return None;
        }
        let syms = Symbols::load(std::path::Path::new(&elf)).unwrap();
        let f = crate::parse(&std::fs::read_to_string(&ort).unwrap()).unwrap();
        Some((syms, f))
    }

    /// The first task of the file: every MICROSAR task has STATE, STACK and PRIORITY.
    fn first_task(f: &crate::OrtiFile) -> &crate::Object {
        f.objects_of("TASK").next().expect("a TASK object")
    }

    /// Every attribute of the real file plans against the real ELF, and lands in the class it
    /// should. This is the seam between the ORTI grammar, DWARF and the sampler.
    #[test]
    fn plans_every_attribute_of_the_real_file() {
        let Some((syms, f)) = fixtures() else { return };

        let (mut text, mut konst, mut direct, mut computed) = (0, 0, 0, 0);
        let mut failures = Vec::new();
        let none = Arc::new(EnumTable::default());
        for obj in &f.objects {
            let Some(decl) = f.decl(&obj.type_name) else { continue };
            for a in &obj.attrs {
                let Some(d) = decl.attr(&a.name) else { continue };
                let p = super::plan(&syms, d, &none, a.index, &a.value);
                if let Some(e) = &p.error {
                    failures.push(format!("{} {} . {}: {e}", obj.type_name, obj.name, a.name));
                    continue;
                }
                match p.plan {
                    Plan::Text(_) => text += 1,
                    Plan::Const(_) => konst += 1,
                    Plan::Direct { .. } => direct += 1,
                    Plan::Computed => computed += 1,
                }
            }
        }
        assert!(failures.is_empty(), "{} attributes did not plan:
{}", failures.len(), failures.join("
"));
        eprintln!("planned: {direct} direct, {computed} computed, {konst} const, {text} text");
        // The split is the whole point: most live values are a single address, and only the
        // ternary-guarded ones have to be re-evaluated.
        assert!(direct > 100, "expected many single-address attributes, got {direct}");
        assert!(computed > 100, "expected many computed attributes, got {computed}");
        assert!(konst > 100 && text > 100, "const {konst}, text {text}");

        // The per-core OS attributes the SMP extension adds are all plain addresses, so the
        // sidebar costs one point each.
        let os = f.os().unwrap();
        let os_decl = f.decl("OS").unwrap();
        for name in ["RUNNINGTASK", "RUNNINGTASKPRIORITY", "RUNNINGISR2", "SERVICETRACE", "LASTERROR"] {
            for core in 0..f.core_count() {
                let raw = os.attr_at(name, core).unwrap();
                let p = plan(&syms, os_decl.attr(name).unwrap(), Some(core), raw);
                assert!(matches!(p.plan, Plan::Direct { .. }), "OS.{name}[{core}] is {:?}", p.plan);
            }
        }
        // ...but CURRENTAPPMODE is guarded by a ternary on OsState, so it is computed.
        let m = plan(&syms, os_decl.attr("CURRENTAPPMODE").unwrap(), Some(0), os.attr_at("CURRENTAPPMODE", 0).unwrap());
        assert!(matches!(m.plan, Plan::Computed), "{:?}", m.plan);

        let task_decl = f.decl("TASK").unwrap();
        let task = first_task(&f);
        let state = plan(&syms, task_decl.attr("STATE").unwrap(), None, task.attr("STATE").unwrap());
        assert!(matches!(state.plan, Plan::Computed), "{:?}", state.plan);
        // `STACK = "&OsCfg_Stack_..."` is an address constant: no sampling, ever.
        let stack = plan(&syms, task_decl.attr("STACK").unwrap(), None, task.attr("STACK").unwrap());
        assert!(matches!(stack.plan, Plan::Const(_)), "{:?}", stack.plan);
        assert!(!stack.plan.is_live());
        // ...and so is `SIZE = "sizeof(OsCfg_Stack_..._Dyn)"`.
        let st = f.objects_of("STACK").find(|o| o.attr("SIZE").is_some_and(|s| s.contains("sizeof"))).unwrap();
        let size = plan(&syms, f.decl("STACK").unwrap().attr("SIZE").unwrap(), None, st.attr("SIZE").unwrap());
        match &size.plan {
            Plan::Const(b) => assert!(b.iter().any(|&x| x != 0), "sizeof should not be zero: {b:?}"),
            other => panic!("{other:?}"),
        }
        // Prose never reaches the evaluator.
        let dir_decl = f.decl("STACK").unwrap().attr("STACKDIRECTION").unwrap();
        assert!(matches!(plan(&syms, dir_decl, None, "DOWN").plan, Plan::Text(_)));
    }


    /// The enumerators of `RUNNINGTASK` are addresses, not ordinals, so naming the running task
    /// means evaluating `&OsCfg_Trace_<task>` for every one of them against DWARF. Without that
    /// the panel can only show a bare pointer.
    #[test]
    fn the_running_task_is_named_from_its_trace_address() {
        let Some((syms, f)) = fixtures() else { return };
        let os = f.os().unwrap();
        let decl = f.decl("OS").unwrap().attr("RUNNINGTASK").unwrap();
        let attr = plan(&syms, decl, Some(0), os.attr_at("RUNNINGTASK", 0).unwrap());

        // Every task in the file got an address, and they are real ones.
        assert!(attr.enums.names.len() > 30, "{} enumerators resolved", attr.enums.names.len());
        let task = first_task(&f);
        let (addr, _) = *attr.enums.names.iter().find(|(_, n)| *n == task.name).unwrap();
        assert!(addr > 0x8000_0000 || (0x7000_0000..0x7800_0000).contains(&(addr as u64)), "0x{addr:x} is not a plausible address");
        // INVALID_TASK is the null pointer the OS writes when no task is running.
        assert_eq!(attr.enum_name(0), Some("INVALID_TASK"));

        let Plan::Direct { addr: at, size, .. } = attr.plan else { panic!("{:?}", attr.plan) };
        let mut mem = Mem::with(&[(at, &(addr as u32).to_le_bytes()[..size as usize])]);
        let shown = attr.show(&value(&syms, &mut mem, &attr).unwrap());
        assert_eq!(shown.text, task.name);
        assert_eq!(shown.number, Some(addr));

        // A task's stack enumerator carries a link, which is what makes the cell clickable.
        let sd = f.decl("TASK").unwrap().attr("STACK").unwrap();
        let sa = plan(&syms, sd, None, task.attr("STACK").unwrap());
        let Plan::Const(bytes) = &sa.plan else { panic!("{:?}", sa.plan) };
        let shown = sa.show(bytes);
        assert!(shown.text.starts_with("OsCfg_Stack_"), "{shown:?}");
        assert_eq!(shown.link.as_deref(), Some(shown.text.as_str()));
    }

    /// A one-shot read goes straight to the target and skips the attributes that cannot change.
    #[test]
    fn a_live_read_only_touches_what_can_change() {
        let Some((syms, f)) = fixtures() else { return };
        let task = first_task(&f);
        let decl = f.decl("TASK").unwrap();

        let mut mem = Mem { zeros: true, ..Mem::default() };
        for a in &task.attrs {
            let Some(d) = decl.attr(&a.name) else { continue };
            let attr = plan(&syms, d, a.index, &a.value);
            value(&syms, &mut mem, &attr).unwrap();
        }
        // The constants and the prose cost nothing.
        let n = task.attrs.len() as u32;
        assert!(mem.reads > 0 && mem.reads < n, "{} reads for {n} attributes", mem.reads);
    }

    /// Sample bytes in, displayed value out - through the ORTI enumerator table rather than DWARF.
    #[test]
    fn a_sampled_priority_reads_back_as_its_orti_name() {
        let Some((syms, f)) = fixtures() else { return };
        let task = first_task(&f);
        let decl = f.decl("TASK").unwrap().attr("PRIORITY").unwrap();
        let attr = plan(&syms, decl, None, task.attr("PRIORITY").unwrap());

        let Plan::Direct { addr, size, .. } = attr.plan else { panic!("{:?}", attr.plan) };

        // The field holds an ordinal, shown as the priority the file's enumerator list gives it.
        let fits = |n: i64| n >= 0 && (size >= 8 || n < 1i64 << (8 * size));
        let (ordinal, name) = attr.enums.names.iter().rev().find(|(n, _)| *n != 0 && fits(*n)).cloned().expect("a priority enumerator");
        let mut mem = Mem::with(&[(addr, &ordinal.to_le_bytes()[..size as usize])]);
        let bytes = value(&syms, &mut mem, &attr).unwrap();
        assert_eq!(attr.show(&bytes).text, name);

        // An ordinal nobody declared stays a number.
        let unused = (1..).find(|n| fits(*n) && attr.enums.names.iter().all(|(o, _)| o != n)).unwrap();
        let mut mem = Mem::with(&[(addr, &unused.to_le_bytes()[..size as usize])]);
        let bytes = value(&syms, &mut mem, &attr).unwrap();
        assert_eq!(attr.show(&bytes).text, unused.to_string());
    }

    /// The class of an attribute comes from its expression alone, so a load reads nothing; the
    /// branch of a conditional one is picked each time it is read.
    #[test]
    fn plans_without_a_target_and_evaluates_on_read() {
        let globals = [("OsState", 0x7000_0000), ("State", 0x7000_0010), ("Ptr", 0x7000_0020)];
        let syms = Symbols::from_tables(std::path::Path::new("t"), vec![], globals.map(|(n, a)| (n.to_string(), a)).to_vec(), vec![], vec![]);
        let decl = AttrDecl { name: "A".into(), desc: String::new(), kind: AttrKind::CType, ctype: None, indexed: false, totrace: false, enums: vec![] };
        let p = |raw: &str| plan(&syms, &decl, None, raw);

        assert_eq!(p("State").plan, Plan::Direct { addr: 0x7000_0010, size: 4, bits: None });
        assert_eq!(p("&State").plan, Plan::Const(0x7000_0010u32.to_le_bytes().to_vec()));
        assert_eq!(p("1 ? 7 : State").plan, Plan::Const(7u32.to_le_bytes().to_vec()));
        for raw in ["OsState == 2 ? State : 0xFF", "State * 10 / 10", "OsState && State"] {
            let a = p(raw);
            assert_eq!((a.plan, a.error), (Plan::Computed, None), "{raw}");
        }
        // A name that is wrong before the first read is reported at load ...
        assert!(p("nosuch == 2 ? State : 0").error.unwrap().contains("nosuch"));

        let state = p("OsState == 2 ? State : 0xFF");
        let mut mem = Mem::with(&[(0x7000_0000, &[0; 4]), (0x7000_0010, &[5, 0, 0, 0])]);
        assert_eq!((value(&syms, &mut mem, &state).unwrap()[0], mem.reads), (0xFF, 1), "the core is down");
        mem.blocks[0].1[0] = 2;
        assert_eq!((value(&syms, &mut mem, &state).unwrap()[0], mem.reads), (5, 3), "the core is up");
        // ... one behind it when the value is read, like memory that cannot be read.
        let late = p("OsState == 2 ? nosuch : 0");
        assert_eq!(late.error, None);
        assert!(value(&syms, &mut mem, &late).unwrap_err().contains("nosuch"));
        assert!(value(&syms, &mut Mem::default(), &state).unwrap_err().contains("no memory"));
    }

    /// The same on a real file: STATE follows OsState and the running task.
    #[test]
    fn a_task_state_is_evaluated_against_the_target() {
        let Some((syms, f)) = fixtures() else { return };
        let task = first_task(&f);
        let attr = plan(&syms, f.decl("TASK").unwrap().attr("STATE").unwrap(), None, task.attr("STATE").unwrap());
        let mut mem = Mem { zeros: true, ..Mem::default() };
        assert_eq!(attr.show(&value(&syms, &mut mem, &attr).unwrap()).text, "UNKNOWN", "OsState 0: the core is down");
        assert_eq!(mem.reads, 1);
    }

    #[test]
    fn quoted_integer_literals_are_recognised() {
        assert_eq!(parse_int("2"), Some(2));
        assert_eq!(parse_int(" 0x02 "), Some(2));
        assert_eq!(parse_int("0xFF"), Some(255));
        assert_eq!(parse_int("-1"), Some(-1));
        assert_eq!(parse_int("&OsCfg_Trace_Idle"), None);
        assert_eq!(parse_int(""), None);
    }

    #[test]
    fn values_are_shown_through_the_orti_enumerators() {
        let a = Attribute {
            name: "PRIORITY".into(),
            index: None,
            plan: Plan::Direct { addr: 0, size: 4, bits: None },
            expr: None,
            // The inverse map a MICROSAR priority enum really is.
            enums: Arc::new(EnumTable { names: vec![(0, "700".into()), (27, "4294967295".into())], links: Vec::new() }),
            error: None,
        };
        assert_eq!(a.show(&[0, 0, 0, 0]), Shown { text: "700".into(), number: Some(0), link: None });
        assert_eq!(a.show(&27u32.to_le_bytes()).text, "4294967295");
        // No enumerator matches: a number, not an invented name.
        assert_eq!(a.show(&5u32.to_le_bytes()).text, "5");
        // Nothing read at all: an empty cell, not a zero.
        assert_eq!(a.show(&[]), Shown { text: String::new(), number: None, link: None });

        let text = Attribute {
            name: "ACTION".into(),
            index: None,
            plan: Plan::Text("SET_EVENT Task_B Ev_B".into()),
            expr: None,
            enums: Arc::default(),
            error: None,
        };
        assert_eq!(text.show(b"ignored").text, "SET_EVENT Task_B Ev_B");
    }
}
