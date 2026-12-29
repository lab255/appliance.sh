//! Which WSL system a VM on Windows uses.
//!
//! A VM is made with the system `appliance-vm-<name>`. An upgrade to a newer
//! Alpine makes a second one beside it, `appliance-system-<name>-<release>`,
//! and a file in the VM's folder names the one in use. Every name comes from
//! here, and is made from the name of the VM: the file only chooses.
//!
//! The beginnings differ on purpose. A VM may be called `x-3.23`, so
//! `appliance-vm-x-3.23` could be the system of another VM.

use anyhow::{bail, Context, Result};
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};

/// The releases of Alpine that a VM can have been upgraded to.
pub const UPGRADED: &[&str] = &["3.23"];

/// The file in the VM's folder that names the system in use. None: its own.
const CHOICE: &str = "wsl-system";

/// For a start that only tries the new system. The upgrade gives it to the
/// engines that it starts, and to nothing else.
pub const TRIED: &str = "APPLIANCE_VM_TRIED_SYSTEM";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct System {
    pub distro: String,
    /// Where WSL keeps its disk.
    pub folder: PathBuf,
}

impl System {
    pub fn disk(&self) -> PathBuf {
        self.folder.join("ext4.vhdx")
    }

    /// There as long as the upgrade that makes this system has not ended well.
    pub fn unfinished(&self) -> PathBuf {
        self.folder.with_extension("unfinished")
    }

    /// Whether its disk file is where it belongs. Only a clear yes counts.
    pub fn has_disk(&self) -> bool {
        self.disk().metadata().is_ok_and(|file| file.is_file() && file.len() > 0)
    }

    /// Whether it can have data of a person. Only a clear no counts.
    fn can_have_data(&self) -> bool {
        can_be_there(&self.disk()) && !can_be_there(&self.unfinished())
    }
}

/// Not being able to look is no "no".
fn can_be_there(path: &Path) -> bool {
    !matches!(path.metadata(), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
}

/// The one that the VM was made with.
pub fn own(dir: &Path, vm: &str) -> System {
    System {
        distro: format!("appliance-vm-{vm}"),
        folder: dir.join("wsl"),
    }
}

/// The one that an upgrade to this release makes.
pub fn upgraded(dir: &Path, vm: &str, release: &str) -> System {
    System {
        distro: format!("appliance-system-{vm}-{release}"),
        folder: dir.join(format!("wsl-{}", release.replace('.', "_"))),
    }
}

/// All that a VM can have.
pub fn known(dir: &Path, vm: &str) -> Vec<System> {
    std::iter::once(own(dir, vm))
        .chain(UPGRADED.iter().map(|release| upgraded(dir, vm, release)))
        .collect()
}

/// The known system with exactly this name.
fn named(dir: &Path, vm: &str, name: &[u8]) -> Option<System> {
    known(dir, vm).into_iter().find(|system| system.distro.as_bytes() == name)
}

/// The system that the file names. `None` if there is no file.
pub fn chosen(dir: &Path, vm: &str) -> Result<Option<System>> {
    let path = dir.join(CHOICE);
    let file = match std::fs::File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("open {}", path.display())),
    };
    let mut text = Vec::new();
    file.take(4096)
        .read_to_end(&mut text)
        .with_context(|| format!("read {}", path.display()))?;
    match named(dir, vm, text.strip_suffix(b"\n").unwrap_or(&text)) {
        Some(system) => Ok(Some(system)),
        None => bail!(
            "{} does not name a system of the VM '{vm}', so nothing was started or changed. It can have one of these: {}",
            path.display(),
            known(dir, vm).iter().map(|system| system.distro.as_str()).collect::<Vec<_>>().join(", ")
        ),
    }
}

/// The system that the VM uses: the one that the file names, or else its own.
/// Fails without the file if the VM has a second system. One of them has the
/// newer data then, and only a person can say which.
pub fn in_use(dir: &Path, vm: &str) -> Result<System> {
    if let Some(system) = chosen(dir, vm)? {
        return Ok(system);
    }
    if !known(dir, vm).iter().skip(1).any(System::can_have_data) {
        return Ok(own(dir, vm));
    }
    bail!(
        "the VM '{vm}' has two systems, but the file that says which one it uses is missing, so nothing was started \
         or changed: {}. To use the one with the newer Alpine: appliance vm upgrade --name {vm}. To use the one \
         from before: appliance vm upgrade --name {vm} --back",
        dir.join(CHOICE).display()
    )
}

/// The systems that a VM has, for `appliance vm upgrade`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Systems {
    /// `None`: nobody knows, see `in_use`.
    pub in_use: Option<System>,
    /// All others that are finished, and that WSL lists or that have a disk.
    pub others: Vec<System>,
}

pub fn look(dir: &Path, vm: &str, listed: &[String]) -> Result<Systems> {
    let chosen = chosen(dir, vm)?;
    let in_use = if chosen.is_some() { chosen } else { in_use(dir, vm).ok() };
    let others = known(dir, vm)
        .into_iter()
        .filter(|system| in_use.as_ref() != Some(system) && !can_be_there(&system.unfinished()))
        .filter(|system| listed.contains(&system.distro) || can_be_there(&system.disk()))
        .collect();
    Ok(Systems { in_use, others })
}

/// Fails if WSL does not have the system any more, or its disk file is gone.
/// WSL still lists a system without its disk.
pub fn is_whole(dir: &Path, vm: &str, system: &System, listed: &[String]) -> Result<()> {
    if !listed.contains(&system.distro) || !system.has_disk() {
        bail!("{}", missing(dir, vm, system));
    }
    Ok(())
}

/// Deletes the system that the VM does not use. The one in use has to be there
/// with its disk and has to start, or else this could be the last copy.
pub fn delete_unused(
    dir: &Path,
    vm: &str,
    listed: impl Fn() -> Result<Vec<String>>,
    starts: impl FnOnce(&System) -> Result<()>,
    agree: impl FnOnce(&System) -> Result<()>,
    delete: impl FnOnce(&System) -> Result<()>,
) -> Result<System> {
    let look = || -> Result<(System, System)> {
        let listed = listed()?;
        let Systems { in_use: Some(in_use), others } = look(dir, vm, &listed)? else {
            in_use(dir, vm)?;
            bail!("nobody can say which system the VM '{vm}' uses, so nothing was deleted");
        };
        let [other] = others.as_slice() else {
            bail!("the VM '{vm}' has only the system that it uses, so nothing was deleted");
        };
        is_whole(dir, vm, &in_use, &listed).context("nothing was deleted")?;
        Ok((in_use, other.clone()))
    };
    let before = look()?;
    starts(&before.0).context("the system in use does not start, so nothing was deleted")?;
    agree(&before.1)?;
    // An answer can take hours.
    if look()? != before {
        bail!("the systems of the VM '{vm}' have changed meanwhile, so nothing was deleted");
    }
    delete(&before.1)?;
    Ok(before.1)
}

/// The system that is tried, if this program was started for that.
pub fn tried(dir: &Path, vm: &str) -> Result<Option<System>> {
    let Some(name) = std::env::var_os(TRIED) else {
        return Ok(None);
    };
    named(dir, vm, name.as_encoded_bytes())
        .map(Some)
        .with_context(|| format!("{TRIED} does not name a system of the VM '{vm}'"))
}

/// From now on the VM uses this system. One rename, so that there is no moment
/// without an answer.
pub fn choose(dir: &Path, system: &System) -> Result<()> {
    let path = dir.join(CHOICE);
    let new = dir.join(format!("{CHOICE}.new"));
    let mut file = std::fs::File::create(&new).with_context(|| format!("create {}", new.display()))?;
    writeln!(file, "{}", system.distro)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&new, &path).with_context(|| format!("write {}", path.display()))
}

/// When the VM last changed to another system: the others have its data as it
/// was then.
pub fn changed_at(dir: &Path) -> Option<std::time::SystemTime> {
    std::fs::metadata(dir.join(CHOICE)).ok()?.modified().ok()
}

/// Whether somebody used a system after the VM had changed to another one, for
/// example with an older Appliance. What was done there is only there.
/// WSL can write to a disk file for a moment after a system has ended.
pub fn was_used_since(dir: &Path, system: &System) -> bool {
    const ENDING: std::time::Duration = std::time::Duration::from_secs(5 * 60);
    let used = system.disk().metadata().and_then(|file| file.modified()).ok();
    match (changed_at(dir), used) {
        (Some(changed), Some(used)) => used.duration_since(changed).is_ok_and(|since| since > ENDING),
        _ => false,
    }
}

/// What to say of such a system, or `None`.
pub fn used_since(dir: &Path, vm: &str, system: &System) -> Option<String> {
    was_used_since(dir, system).then(|| {
        format!(
            "'{}' was used after the VM had changed to its other system on {}. What was done there is only there. \
             To use it: {}",
            system.distro,
            changed_at(dir).map_or("an unknown day".into(), crate::wsl_upgrade::day),
            to_use(dir, vm, system)
        )
    })
}

/// The command that changes the VM to this one of its systems.
pub fn to_use(dir: &Path, vm: &str, system: &System) -> String {
    let back = if *system == own(dir, vm) { " --back" } else { "" };
    format!("appliance vm upgrade --name {vm}{back}")
}

/// Whether a VM without this system has to get an empty one: only a new VM.
/// Not one that was upgraded, and not one with another finished system.
pub fn may_make(dir: &Path, vm: &str, system: &System) -> Result<bool> {
    Ok(*system == own(dir, vm)
        && chosen(dir, vm)?.is_none()
        && !known(dir, vm).iter().skip(1).any(System::can_have_data))
}

/// What to say when WSL does not know a system, or its disk file is not there.
pub fn missing(dir: &Path, vm: &str, system: &System) -> String {
    let System { distro, .. } = system;
    let disk = system.disk();
    if system.has_disk() {
        return format!(
            "WSL does not have the system '{distro}' of the VM '{vm}', so nothing was started or made. Its disk file is \
             there. To give it back to WSL: wsl --import-in-place {distro} \"{}\"",
            disk.display()
        );
    }
    let mut text = format!(
        "The disk file of the system '{distro}' of the VM '{vm}' is missing, so nothing was started or made: {}",
        disk.display()
    );
    if let Some(other) = known(dir, vm).iter().find(|other| *other != system && other.can_have_data()) {
        text += &format!(". To use the other system, with other data: {}", to_use(dir, vm, other));
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("appliance-wsl-system-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn only_the_two_names_of_the_vm_are_taken() {
        let dir = folder("names");
        assert_eq!(chosen(&dir, "a").unwrap(), None);
        let new = upgraded(&dir, "a", "3.23");
        assert_eq!(new.distro, "appliance-system-a-3.23");
        for system in [own(&dir, "a"), new] {
            for end in ["", "\n"] {
                std::fs::write(dir.join(CHOICE), format!("{}{end}", system.distro)).unwrap();
                assert_eq!(chosen(&dir, "a").unwrap(), Some(system.clone()));
            }
            choose(&dir, &system).unwrap();
            assert_eq!(chosen(&dir, "a").unwrap(), Some(system));
        }
        for wrong in [
            "",
            "\n",
            "appliance-vm-a\n\n",
            "appliance-vm-a\r\n",
            " appliance-vm-a",
            "appliance-vm-a appliance-system-a-3.23",
            "appliance-vm-b",
            "appliance-system-b-3.23",
            "appliance-system-a-3.24",
            "appliance-vm-a-3.23",
            "APPLIANCE-VM-A",
            "Ubuntu",
            "--shutdown",
            "appliance-vm-a\0",
        ] {
            std::fs::write(dir.join(CHOICE), wrong).unwrap();
            let error = chosen(&dir, "a").unwrap_err().to_string();
            assert!(error.contains("does not name a system"), "{wrong:?}: {error}");
            assert!(may_make(&dir, "a", &own(&dir, "a")).is_err(), "{wrong:?}");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn no_two_vms_share_a_name_or_a_folder() {
        let dir = Path::new("/vm");
        let mut names: Vec<_> = ["a", "a-3.23", "system-a-3.23", "a-3.23-3.23"]
            .iter()
            .flat_map(|vm| known(&dir.join(vm), vm))
            .flat_map(|system| [system.distro.clone(), system.folder.display().to_string(), system.unfinished().display().to_string()])
            .collect();
        let all = names.len();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), all);
        assert!(UPGRADED.contains(&&crate::alpine::CURRENT.branch[1..]));
    }

    #[test]
    fn only_a_new_vm_gets_an_empty_system() {
        let dir = folder("empty");
        let (old, new) = (own(&dir, "a"), upgraded(&dir, "a", "3.23"));
        assert!(may_make(&dir, "a", &old).unwrap());
        assert!(!may_make(&dir, "a", &new).unwrap());
        // An upgrade that was cut off does not count, a finished one does.
        std::fs::create_dir_all(&new.folder).unwrap();
        std::fs::write(new.unfinished(), "").unwrap();
        std::fs::write(new.disk(), "").unwrap();
        assert!(may_make(&dir, "a", &old).unwrap());
        assert_eq!(in_use(&dir, "a").unwrap(), old);
        std::fs::remove_file(new.unfinished()).unwrap();
        assert!(!may_make(&dir, "a", &old).unwrap());
        std::fs::remove_file(new.disk()).unwrap();
        choose(&dir, &old).unwrap();
        assert!(!may_make(&dir, "a", &old).unwrap());

        assert!(missing(&dir, "a", &new).starts_with("The disk file of the system"));
        assert!(!missing(&dir, "a", &new).contains("--back"));
        std::fs::create_dir_all(&old.folder).unwrap();
        std::fs::write(old.disk(), "old").unwrap();
        assert!(missing(&dir, "a", &new).contains("--name a --back"));
        assert!(missing(&dir, "a", &old).contains("wsl --import-in-place appliance-vm-a "));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Two finished systems, and the VM uses the new one.
    fn upgraded_vm(name: &str) -> (PathBuf, System, System, Vec<String>) {
        let dir = folder(name);
        let (old, new) = (own(&dir, "a"), upgraded(&dir, "a", "3.23"));
        for system in [&old, &new] {
            std::fs::create_dir_all(&system.folder).unwrap();
            std::fs::write(system.disk(), "data").unwrap();
        }
        choose(&dir, &new).unwrap();
        let listed = vec!["Ubuntu".to_string(), old.distro.clone(), new.distro.clone()];
        (dir, old, new, listed)
    }

    /// Runs the delete with the given answers, and gives what it deleted.
    fn deleted(
        dir: &Path,
        listed: impl Fn() -> Result<Vec<String>>,
        starts: impl FnOnce(&System) -> Result<()>,
        agree: impl FnOnce(&System) -> Result<()>,
    ) -> (Option<System>, String) {
        let gone = std::cell::RefCell::new(None);
        let result = delete_unused(dir, "a", listed, starts, agree, |system| {
            *gone.borrow_mut() = Some(system.clone());
            Ok(())
        });
        (gone.into_inner(), result.err().map(|error| format!("{error:#}")).unwrap_or_default())
    }

    #[test]
    fn the_last_copy_is_never_deleted() {
        let (dir, old, new, listed) = upgraded_vm("last-copy");
        let all = || Ok(listed.clone());
        let yes = |_: &System| Ok(());
        assert_eq!(deleted(&dir, all, yes, yes), (Some(old.clone()), String::new()));

        // WSL lists both, but the disk of the one in use is gone, or empty.
        std::fs::remove_file(new.disk()).unwrap();
        let (gone, error) = deleted(&dir, all, yes, yes);
        assert_eq!(gone, None);
        assert!(error.contains("nothing was deleted") && error.contains("--name a --back"), "{error}");
        std::fs::write(new.disk(), "").unwrap();
        assert_eq!(deleted(&dir, all, yes, yes).0, None);
        std::fs::write(new.disk(), "data").unwrap();

        // It goes while the person thinks about the answer.
        let (gone, error) = deleted(&dir, all, yes, |_| Ok(std::fs::remove_file(new.disk())?));
        assert_eq!(gone, None);
        assert!(error.contains("nothing was deleted"), "{error}");
        std::fs::write(new.disk(), "data").unwrap();

        // Or WSL no longer has it, before or after the question.
        let without_new = || Ok(vec![old.distro.clone()]);
        assert_eq!(deleted(&dir, without_new, yes, yes).0, None);
        let asked = std::cell::Cell::new(false);
        let later = || if asked.get() { without_new() } else { all() };
        let agree = |_: &System| {
            asked.set(true);
            Ok(())
        };
        assert_eq!(deleted(&dir, later, yes, agree).0, None);

        // It is there, but does not start. Or the answer is no, or WSL gives none.
        assert_eq!(deleted(&dir, all, |_| bail!("no"), yes).0, None);
        assert_eq!(deleted(&dir, all, yes, |_| bail!("no")).0, None);
        assert_eq!(deleted(&dir, || bail!("no"), yes, yes).0, None);

        // Nobody knows which one is in use.
        std::fs::remove_file(dir.join(CHOICE)).unwrap();
        let (gone, error) = deleted(&dir, all, yes, yes);
        assert_eq!(gone, None);
        assert!(error.contains("file that says which one it uses is missing"), "{error}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_lost_choice_is_not_guessed() {
        let (dir, old, new, listed) = upgraded_vm("lost-choice");
        assert_eq!(in_use(&dir, "a").unwrap(), new);
        std::fs::remove_file(dir.join(CHOICE)).unwrap();
        let error = in_use(&dir, "a").unwrap_err().to_string();
        assert!(error.contains("--name a.") && error.contains("--name a --back"), "{error}");
        assert_eq!(look(&dir, "a", &listed).unwrap(), Systems { in_use: None, others: vec![old.clone(), new.clone()] });
        assert!(!may_make(&dir, "a", &old).unwrap());
        // Also with only the new one left. A VM that never had it is as always.
        std::fs::remove_file(old.disk()).unwrap();
        assert!(in_use(&dir, "a").is_err());
        std::fs::remove_file(new.disk()).unwrap();
        assert_eq!(in_use(&dir, "a").unwrap(), old);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn it_tells_when_the_other_system_was_used_later() {
        let (dir, old, new, _) = upgraded_vm("used");
        assert_eq!(used_since(&dir, "a", &old), None);
        let set = |path: &Path, minutes: u64| {
            let time = std::time::SystemTime::now() - std::time::Duration::from_secs(60 * minutes);
            std::fs::File::options().write(true).open(path).unwrap().set_modified(time).unwrap();
        };
        // WSL ends a system a moment after the change.
        set(&dir.join(CHOICE), 4);
        assert_eq!(used_since(&dir, "a", &old), None);
        set(&dir.join(CHOICE), 60);
        let text = used_since(&dir, "a", &old).unwrap();
        assert!(text.contains("only there") && text.ends_with("appliance vm upgrade --name a --back"), "{text}");
        // The other way round, after going back.
        choose(&dir, &old).unwrap();
        set(&dir.join(CHOICE), 60);
        assert!(used_since(&dir, "a", &new).unwrap().ends_with("appliance vm upgrade --name a"));
        set(&new.disk(), 120);
        assert_eq!(used_since(&dir, "a", &new), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Every other part of the engine asks here for the name.
    #[test]
    fn no_other_code_makes_the_name_of_a_system() {
        fn look(dir: &Path, found: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    look(&path, found);
                } else if path.extension().is_some_and(|end| end == "rs") && !path.ends_with("wsl_system.rs") {
                    let text = std::fs::read_to_string(&path).unwrap();
                    for name in ["\"appliance-vm-{", "\"appliance-system-"] {
                        // A temporary folder of a test is no system.
                        let lines = text.lines().filter(|line| line.contains(name) && !line.contains("temp_dir()"));
                        found.extend(lines.map(|line| format!("{}: {line}", path.display())));
                    }
                }
            }
        }
        let mut found = Vec::new();
        look(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src"), &mut found);
        found.retain(|line| !line.contains("creds.rs"));
        assert!(found.is_empty(), "{found:#?}");
    }
}
