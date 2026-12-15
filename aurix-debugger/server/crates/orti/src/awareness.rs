//! The ORTI file a session has loaded, and every attribute planned against the symbols.
//!
//! Planning is the expensive half - each attribute is parsed as a C expression and evaluated
//! against DWARF - so it happens once, when the file is loaded. It needs the symbols only: the
//! target is read when somebody looks at a value.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use symbols::expr::Target;
use symbols::Symbols;

use crate::resolve::{plan, value, Attribute, EnumTable};

/// One object instance with its attributes planned.
pub struct PlannedObject {
    pub type_name: String,
    pub name: String,
    pub attrs: Vec<Attribute>,
}

/// The loaded ORTI file and everything derived from it.
pub struct Awareness {
    pub file: PathBuf,
    pub orti: crate::OrtiFile,
    pub objects: Vec<PlannedObject>,
    /// The ELF set the attribute expressions were resolved against.
    pub syms: Arc<Symbols>,
    /// Attributes that could not be planned, as `TYPE name.ATTR: reason`.
    pub errors: Vec<String>,
}

impl Awareness {
    /// Parses an ORTI file and plans every attribute against `syms`.
    ///
    /// The target is not read, so it can be running, halted or without power.
    pub fn load(path: &Path, syms: Arc<Symbols>) -> Result<Awareness, String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let file = crate::parse(&text).map_err(|e| format!("{}:{e}", path.display()))?;

        let mut objects = Vec::with_capacity(file.objects.len());
        let mut errors = Vec::new();
        let mut tables: HashMap<(&str, &str), Arc<EnumTable>> = HashMap::new();
        for obj in &file.objects {
            let Some(decl) = file.decl(&obj.type_name) else {
                errors.push(format!("{} {}: no declaration for this object type", obj.type_name, obj.name));
                continue;
            };
            let mut attrs = Vec::with_capacity(obj.attrs.len());
            for a in &obj.attrs {
                let Some(d) = decl.attr(&a.name) else {
                    errors.push(format!("{} {}.{}: not declared", obj.type_name, obj.name, a.name));
                    continue;
                };
                let enums = tables.entry((&decl.name, &d.name)).or_insert_with(|| Arc::new(EnumTable::new(&syms, d)));
                let planned = plan(&syms, d, enums, a.index, &a.value);
                if let Some(e) = &planned.error {
                    errors.push(format!("{} {}.{}: {e}", obj.type_name, obj.name, a.name));
                }
                attrs.push(planned);
            }
            objects.push(PlannedObject { type_name: obj.type_name.clone(), name: obj.name.clone(), attrs });
        }
        Ok(Awareness { file: path.to_path_buf(), orti: file, objects, syms, errors })
    }

    pub fn objects_of<'a>(&'a self, type_name: &'a str) -> impl Iterator<Item = &'a PlannedObject> {
        self.objects.iter().filter(move |o| o.type_name == type_name)
    }

    /// Reads one attribute from the target; an attribute that could not be planned says why.
    pub fn read(&self, attr: &Attribute, target: &mut dyn Target) -> Result<Vec<u8>, String> {
        match &attr.error {
            Some(e) => Err(e.clone()),
            None => value(&self.syms, target, attr),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A file names every spinlock in the enumerators of each spinlock's attribute: with a table
    /// per object, 1766 of them took 16 s to load and 400 MB to keep.
    #[test]
    fn objects_of_one_type_share_the_enumerator_tables() {
        let lock = |n: u32| format!("LOCK L{n} {{ NEXT = \"L{n}_Dyn\"; TYPE = \"prose\"; }};");
        let text = format!(
            r#"IMPLEMENTATION X {{ LOCK {{
                 ENUM "void *" [ "L1" : L1 = "&L1_Cfg", "L2" : L2 = "&L2_Cfg", "none" = "0x0" ] NEXT, "Next";
                 STRING TYPE, "Type";
               }}, "Locks"; }};
               {} {}"#,
            lock(1),
            lock(2)
        );
        let path = std::env::temp_dir().join(format!("aurix-orti-share-{}.ort", std::process::id()));
        std::fs::write(&path, text).unwrap();
        let globals = [("L1_Cfg", 0x8000_0000), ("L2_Cfg", 0x8000_0010), ("L1_Dyn", 0x7000_0000), ("L2_Dyn", 0x7000_0010)];
        let syms = Symbols::from_tables(Path::new("t"), vec![], globals.map(|(n, a)| (n.to_string(), a)).to_vec(), vec![], vec![]);
        let aw = Awareness::load(&path, Arc::new(syms)).unwrap();
        let _ = std::fs::remove_file(&path);

        assert!(aw.errors.is_empty(), "{:?}", aw.errors);
        let next: Vec<&Attribute> = aw.objects.iter().map(|o| &o.attrs[0]).collect();
        assert_eq!(next.len(), 2);
        assert!(Arc::ptr_eq(&next[0].enums, &next[1].enums));
        let shown = next[1].show(&0x8000_0010u32.to_le_bytes());
        assert_eq!((shown.text.as_str(), shown.link.as_deref()), ("L2", Some("L2")));
        assert_eq!(next[0].show(&[0; 4]).text, "none");
        // Another attribute of the same objects has its own (here: empty) table.
        assert!(aw.objects[0].attrs[1].enums.names.is_empty());
    }
}
