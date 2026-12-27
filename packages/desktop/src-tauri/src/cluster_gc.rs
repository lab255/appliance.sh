//! VM existence comes from the engine registry, never a network probe or PID.
use std::{fs, io, path::Path};

use crate::{MICROVM_NAME, SHARED_PROFILES_DIR};
use std::collections::{BTreeMap, HashSet};

/// The VM that a login with this id would be of.
pub fn vm_name(id: &str) -> Option<&str> {
    if id == "local" || id == "microvm" {
        Some(MICROVM_NAME)
    } else {
        id.strip_prefix("microvm-")
    }
}

#[derive(Default)]
pub struct GcDecisions {
    pub gone: HashSet<String>,
    pub unavailable: HashSet<String>,
}

/// Which of these logins, each with the name of its VM, have lost that VM.
pub fn classify_profiles(home: &Path, vms: &BTreeMap<String, String>) -> GcDecisions {
    let mut decisions = GcDecisions::default();
    for (id, name) in vms {
        match is_gone(home, name) {
            Ok(true) => {
                decisions.gone.insert(id.clone());
            }
            Ok(false) => {}
            Err(error) => {
                eprintln!("warn: cannot check VM for cluster {id}: {error}; keeping record without credentials");
                decisions.unavailable.insert(id.clone());
            }
        }
    }
    decisions
}

/// Windows may report a missing path for a non-directory ancestor or a
/// broken reparse point. Only a successful listing that lacks an entry proves
/// absence; a present but unstatable entry (or an unreadable parent) is unknown.
fn confirm_missing(path: &Path, stat_error: io::Error) -> io::Result<()> {
    let mut candidate = path;
    loop {
        let Some(parent) = candidate.parent().filter(|p| *p != candidate) else {
            return Err(stat_error);
        };
        let Some(name) = candidate.file_name() else {
            return Err(stat_error);
        };
        let name = name.to_string_lossy().to_lowercase();
        let stem = name.split('.').next().unwrap_or_default();
        let device = matches!(stem, "con" | "prn" | "aux" | "nul")
            || ["com", "lpt"].iter().any(|prefix| {
                stem.strip_prefix(prefix).is_some_and(|suffix| {
                    matches!(
                        suffix,
                        "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                    )
                })
            });
        if name
            .chars()
            .any(|c| c.is_control() || "<>:\"|?*".contains(c))
            || name.ends_with(['.', ' '])
            || device
        {
            return Err(stat_error);
        }
        let entries = match fs::read_dir(parent) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                candidate = parent;
                continue;
            }
            Err(error) => return Err(error),
        };
        for entry in entries {
            if entry?.file_name().to_string_lossy().to_lowercase() == name {
                return Err(stat_error);
            }
        }
        return Ok(());
    }
}

pub fn is_gone(home: &Path, name: &str) -> io::Result<bool> {
    if name.is_empty() || name.contains(['/', '\\']) || name == "." || name == ".." {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid VM name",
        ));
    }
    // The engine migrates vmm -> vm on first use. Preserve either registry.
    for root in ["vm", "vmm"] {
        let spec = home
            .join(SHARED_PROFILES_DIR)
            .join(root)
            .join(name)
            .join("vm.json");
        match fs::metadata(&spec) {
            Ok(_) => return Ok(false),
            Err(e) if e.kind() == io::ErrorKind::NotFound => confirm_missing(&spec, e)?,
            Err(e) => return Err(e), // Unknown existence: withhold credentials, don't delete.
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gc_ambiguous_not_found_requires_directory_evidence() {
        let home = std::env::temp_dir().join(format!("gc-ambiguous-{}", std::process::id()));
        let vm = home.join(SHARED_PROFILES_DIR).join("vm").join("test");
        fs::create_dir_all(&vm).unwrap();
        let spec = vm.join("vm.json");
        fs::write(&spec, "{}").unwrap();
        assert!(confirm_missing(&spec, io::ErrorKind::NotFound.into()).is_err());
        fs::remove_file(&spec).unwrap();
        assert!(confirm_missing(&spec, io::ErrorKind::NotFound.into()).is_ok());
        fs::remove_dir(&vm).unwrap();
        fs::write(&vm, "not a directory").unwrap();
        assert!(confirm_missing(&spec, io::ErrorKind::NotFound.into()).is_err());
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn gc_invalid_windows_path_is_unknown_not_gone() {
        let home = std::env::temp_dir().join(format!("gc-invalid-{}", std::process::id()));
        for name in [
            "bad:name",
            "bad?name",
            "trailing.",
            "trailing ",
            "NUL",
            "COM1",
        ] {
            assert!(is_gone(&home, name).is_err());
        }
    }

    #[test]
    fn gc_missing_vm_but_not_remote_cluster() {
        let home = std::env::temp_dir().join(format!("gc-absent-{}", std::process::id()));
        assert!(is_gone(&home, "test").unwrap());
        assert_eq!(vm_name("local"), Some(MICROVM_NAME));
        assert_eq!(vm_name("microvm"), Some(MICROVM_NAME));
        assert_eq!(vm_name("microvm-test"), Some("test"));
        assert_eq!(vm_name("cloud"), None);
    }

    #[test]
    fn gc_registry_error_does_not_hide_remote_clusters() {
        let home = std::env::temp_dir().join(format!("gc-partial-{}", std::process::id()));
        let profiles = BTreeMap::from([
            ("microvm-invalid/name".into(), "invalid/name".into()),
            ("microvm-gone".into(), "gone".into()),
        ]);
        let decisions = classify_profiles(&home, &profiles);
        assert_eq!(decisions.gone, HashSet::from(["microvm-gone".into()]));
        assert_eq!(
            decisions.unavailable,
            HashSet::from(["microvm-invalid/name".into()])
        );
    }

    #[test]
    fn gc_keeps_stopped_and_legacy_vms() {
        let home = std::env::temp_dir().join(format!("gc-present-{}", std::process::id()));
        for root in ["vm", "vmm"] {
            let dir = home.join(SHARED_PROFILES_DIR).join(root).join("test");
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("vm.json"), "{}").unwrap();
            assert!(!is_gone(&home, "test").unwrap());
            fs::remove_dir_all(home.join(SHARED_PROFILES_DIR).join(root)).unwrap();
        }
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn gc_unknown_registry_is_error_not_deletion() {
        assert!(is_gone(Path::new("/unused"), "../other").is_err());
        let home = std::env::temp_dir().join(format!("gc-error-{}", std::process::id()));
        fs::create_dir_all(home.join(SHARED_PROFILES_DIR)).unwrap();
        fs::write(home.join(SHARED_PROFILES_DIR).join("vm"), "not a directory").unwrap();
        assert!(is_gone(&home, "test").is_err());
        fs::remove_dir_all(home).unwrap();
    }
}
