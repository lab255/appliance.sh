//! `appliance-vm upgrade`: gives a VM a second system with a newer Alpine, and
//! changes to it. The parts without Windows are in `wsl_upgrade.rs`.

use super::*;
use crate::wsl_system::{self, System, Systems};
use crate::wsl_upgrade as plan;
use std::io::{BufRead as _, BufReader, IsTerminal as _};
use std::process::Child;

pub enum Action {
    Upgrade { without: Vec<String> },
    Back,
    DeleteOld,
}

struct Vm {
    name: String,
    dir: PathBuf,
    /// The one in use.
    system: System,
    /// Others that are finished.
    others: Vec<System>,
}

pub fn run(name: &str, action: Action, yes: bool) -> Result<()> {
    WslBackend.availability()?;
    // Until the end: nobody starts, changes or deletes the VM meanwhile.
    let (_held, spec) = plan::open(name)?;
    let dir = VmPaths::for_name(name).dir;
    let listed = distros()?;
    let Systems { in_use, others } = wsl_system::look(&dir, name, &listed)?;
    // Without the file that names the one in use, the command itself says which.
    let system = match (in_use, &action) {
        (Some(system), _) => system,
        (None, Action::Back) => return change(&dir, name, &wsl_system::own(&dir, name), &listed, yes),
        (None, Action::Upgrade { .. }) => {
            let newest = others.last().filter(|system| **system != wsl_system::own(&dir, name));
            let newest = newest.context("the VM has no system with a newer Alpine")?;
            return change(&dir, name, newest, &listed, yes);
        }
        (None, Action::DeleteOld) => return wsl_system::in_use(&dir, name).map(drop),
    };
    // Cut off right after the change: it is finished. As long as this file is
    // there, the system would be taken for one that nobody needs.
    if system.unfinished().exists() {
        std::fs::remove_file(system.unfinished())
            .with_context(|| format!("remove {}, which an upgrade has left", system.unfinished().display()))?;
    }
    let vm = Vm { name: name.to_string(), dir, system, others };
    let is_own = vm.system == wsl_system::own(&vm.dir, name);
    match action {
        Action::Back if is_own => {
            bail!("the VM '{name}' uses the system that it was made with, so there is nothing to go back to")
        }
        Action::Back => change(&vm.dir, name, &wsl_system::own(&vm.dir, name), &listed, yes),
        Action::DeleteOld => vm.delete_old(yes),
        Action::Upgrade { without } => {
            wsl_system::is_whole(&vm.dir, name, &vm.system, &listed)?;
            match vm.others.last() {
                // It has been upgraded, and then went back.
                Some(newest) if is_own => change(&vm.dir, name, newest, &listed, yes),
                _ => vm.upgrade(&spec, &without, yes),
            }
        }
    }
}

/// All that WSL has, by their names.
fn distros() -> Result<Vec<String>> {
    let out = wsl_cmd().args(["--list", "--quiet"]).output().context("wsl --list")?;
    let text = combined_output(&out);
    // Without any system it fails, too, but then there is no VM to upgrade.
    if !out.status.success() {
        bail!("WSL did not say which systems it has: {}", text.trim());
    }
    Ok(text.lines().map(|line| line.trim().to_string()).filter(|line| !line.is_empty()).collect())
}

/// Runs it as root and gives its output. Of a failure it says only the last
/// line of the errors, without control characters.
fn inside(system: &System, script: &str, what: &str) -> Result<String> {
    let out = root_script(&system.distro, script)
        .stdin(Stdio::null())
        .output()
        .with_context(|| what.to_string())?;
    if !out.status.success() {
        let errors = decode_wsl(&out.stderr);
        let last = errors.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("it gave no reason");
        bail!("{what}: {}", plan::shown(last));
    }
    Ok(decode_wsl(&out.stdout))
}

fn size_of(system: &System) -> u64 {
    std::fs::metadata(system.disk()).map_or(0, |file| file.len())
}

fn free_space(dir: &Path) -> Result<u64> {
    use std::os::windows::ffi::OsStrExt as _;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let folder: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0u64;
    // SAFETY: `folder` ends in a NUL and outlives the call, which writes only to `free`.
    let done = unsafe { GetDiskFreeSpaceExW(folder.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) };
    if done == 0 {
        return Err(std::io::Error::last_os_error()).context("ask for the free space");
    }
    Ok(free)
}

/// `always` is for what can be lost: --yes is no answer to that.
fn agree(yes: bool, always: bool) -> Result<()> {
    if yes && !always {
        return Ok(());
    }
    if !std::io::stdin().is_terminal() {
        bail!(
            "nothing was changed: nobody can be asked here. {}",
            if always { "This is asked also with --yes, so run it in a terminal." } else { "With --yes it goes on without a question." }
        );
    }
    eprint!("\nType yes to go on: ");
    let mut answer = String::new();
    std::io::stdin().read_line(&mut answer)?;
    if answer.trim() != "yes" {
        bail!("nothing was changed");
    }
    Ok(())
}

/// Ends a system and takes it out of WSL, with its disk.
fn remove(system: &System) -> Result<()> {
    let _ = wsl_cmd().args(["--terminate", &system.distro]).output();
    if distros()?.contains(&system.distro) {
        let out = wsl_cmd().args(["--unregister", &system.distro]).output().context("wsl --unregister")?;
        if !out.status.success() {
            bail!("could not remove the WSL system '{}': {}", system.distro, combined_output(&out).trim());
        }
    }
    // An import that was cut off can leave its disk behind.
    match std::fs::remove_file(system.disk()) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return Err(error).with_context(|| format!("remove {}", system.disk().display()));
        }
        _ => {}
    }
    let _ = std::fs::remove_dir(&system.folder);
    Ok(())
}

/// The day of the last change, which the data of the system that is not in use is from.
fn data_from(dir: &Path) -> String {
    wsl_system::changed_at(dir).map_or("an unknown day".into(), plan::day)
}

fn change(dir: &Path, name: &str, to: &System, listed: &[String], yes: bool) -> Result<()> {
    wsl_system::is_whole(dir, name, to, listed)?;
    let used = wsl_system::was_used_since(dir, to);
    eprintln!(
        "The VM '{name}' changes to its other system, '{}'. That has the data from {}{}: what was done since then in the \
         one in use now stays there, and is not copied. No system is deleted.",
        to.distro,
        data_from(dir),
        if used { ", and what was done in it after that" } else { "" }
    );
    agree(yes, false)?;
    wsl_system::choose(dir, to)?;
    eprintln!("The VM '{name}' uses '{}' now, from its next start.", to.distro);
    if let Some(other) = wsl_system::known(dir, name).iter().find(|other| *other != to && other.has_disk()) {
        eprintln!("To change again: {}", wsl_system::to_use(dir, name, other));
    }
    Ok(())
}

impl Vm {
    fn delete_old(&self, yes: bool) -> Result<()> {
        let name = &self.name;
        let starts = |system: &System| {
            let answer = inside(system, "[ -f /etc/alpine-release ] && [ -d /persist ] || { echo 'it has no data' >&2; exit 3; }", "look at it");
            let _ = wsl_cmd().args(["--terminate", &system.distro]).output();
            answer.map(drop)
        };
        let ask = |other: &System| {
            eprintln!(
                "This deletes the system '{}' that the VM '{name}' does not use, with its data from {} ({:.1} GB). \
                 The system in use stays.",
                other.distro,
                data_from(&self.dir),
                size_of(other) as f64 / 1e9
            );
            let used = wsl_system::used_since(&self.dir, name, other);
            if let Some(used) = &used {
                eprintln!("\n{used}");
            }
            agree(yes, used.is_some())
        };
        let gone = wsl_system::delete_unused(&self.dir, name, distros, starts, ask, remove)?;
        eprintln!("Deleted '{}'.", gone.distro);
        Ok(())
    }

    fn upgrade(&self, spec: &VmSpec, without: &[String], yes: bool) -> Result<()> {
        let name = &self.name;
        let release = &crate::alpine::CURRENT;
        let new = wsl_system::upgraded(&self.dir, name, &release.branch[1..]);
        let ended = |system: &System| {
            let _ = wsl_cmd().args(["--terminate", &system.distro]).output();
        };
        let found = inside(&self.system, plan::LOOK, "look at the VM");
        ended(&self.system);
        let found = plan::found(&found?)?;
        match crate::alpine::release_of(&found.release) {
            Some(has) if has == release => {
                eprintln!("The VM '{name}' has Alpine {} already. Nothing to do.", found.release);
                return Ok(());
            }
            Some(_) => {}
            None => bail!("this version of Appliance does not know Alpine {}, so nothing was changed", plan::shown(&found.release)),
        }
        if !self.others.is_empty() {
            bail!("the VM '{name}' has two systems already. Delete the old one first: appliance vm upgrade --name {name} --delete-old");
        }
        let has = crate::alpine::release_of(&found.release).context("the release")?;
        let added = plan::added(&found.packages, spec, has);
        let added = if added.is_empty() {
            Default::default()
        } else {
            plan::sort(added, spec, release, &crate::images::Packages::of(release)?)
        };
        let again = plan::agreed(added, without)?;
        let size = size_of(&self.system);
        // What an attempt before this one has left is removed first.
        let free = free_space(&self.dir)? + size_of(&new);
        plan::enough_space(plan::needed(size), free)?;
        eprintln!("{}", plan::before(name, &found, &again, without, size, free));
        agree(yes, false)?;

        let rootfs = ensure_rootfs()?;
        if let Ok(id) = std::fs::read_to_string(new.unfinished()) {
            // Usually gone by itself. Then this does nothing.
            if let Ok(place) = plan::meeting_place(id.trim()) {
                inside(&self.system, &plan::unshare(&place), "close the old system's files")?;
            }
            remove(&new)?;
        } else if new.folder.exists() || distros()?.contains(&new.distro) {
            bail!("'{}' is there, but not from an upgrade that was cut off, so it was not touched: {}", new.distro, new.folder.display());
        }
        let id = random_id()?;
        std::fs::write(new.unfinished(), &id)?;
        let made = self.make(spec, &new, &rootfs, &plan::meeting_place(&id)?, &again);
        ended(&self.system);
        ended(&new);
        if let Err(error) = made {
            return Err(match remove(&new).and_then(|()| Ok(std::fs::remove_file(new.unfinished())?)) {
                Ok(()) => error.context(format!("the VM '{name}' was not upgraded, and is as it was before")),
                Err(left) => error.context(format!(
                    "the VM '{name}' was not upgraded, and is as it was before. The unfinished system '{}' could not be \
                     removed ({left:#}); the next upgrade does that",
                    new.distro
                )),
            });
        }
        wsl_system::choose(&self.dir, &new)?;
        // From here on the VM is upgraded, whatever else fails.
        if let Err(error) = std::fs::remove_file(new.unfinished()) {
            eprintln!("Warning: {} could not be removed ({error}). Remove it yourself.", new.unfinished().display());
        }
        eprintln!("{}", plan::after(name, size, &data_from(&self.dir)));
        Ok(())
    }

    /// All that is done before the VM changes. The system in use is only read.
    fn make(&self, spec: &VmSpec, new: &System, rootfs: &Path, place: &str, packages: &[String]) -> Result<()> {
        eprintln!("Making the new system");
        import(new, rootfs)?;
        push_wsl_conf(&new.distro)?;
        terminate_distro(&new.distro)?;

        eprintln!("Copying your data");
        let shared = Shared::start(&self.system, place)?;
        for line in inside(new, &plan::copy(place), "copy the data")?.lines() {
            eprintln!("  {}", plan::shown(line));
        }
        shared.end()?;
        terminate_distro(&self.system.distro)?;

        if !packages.is_empty() {
            eprintln!("Installing the packages that you added");
            inside(new, &plan::install(packages)?, "install the packages")?;
        }
        // The next command starts the system as a VM.
        terminate_distro(&new.distro)?;

        eprintln!("Starting the new system once, to check it");
        // Without `--runtime`, which would write the settings: they say so already.
        let checked = self.engine(new, &["up", &self.name, "--timeout", "600"]).and_then(|()| {
            inside(new, &plan::check(spec.docker, spec.runtime), "check the new system").map(drop)
        });
        let stopped = self.engine(new, &["stop", &self.name]);
        checked.and(stopped)
    }

    /// This program again, for the new system instead of the one in use.
    fn engine(&self, new: &System, args: &[&str]) -> Result<()> {
        use std::os::windows::process::CommandExt as _;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let status = Command::new(std::env::current_exe()?)
            .args(args)
            .env(wsl_system::TRIED, &new.distro)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .with_context(|| format!("run `{}` for the new system", args[0]))?;
        if !status.success() {
            bail!("the new system did not {}", if args[0] == "up" { "start" } else { "stop" });
        }
        Ok(())
    }
}

fn random_id() -> Result<String> {
    use ring::rand::{SecureRandom as _, SystemRandom};
    let mut bytes = [0u8; 16];
    SystemRandom::new().fill(&mut bytes).map_err(|_| anyhow::anyhow!("the system gave no random number"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// The old system, that shows its files to the new one until this ends. It ends
/// with this program, too: then its input is closed.
struct Shared(Child);

impl Shared {
    fn start(system: &System, place: &str) -> Result<Self> {
        let mut child = root_script(&system.distro, &plan::share(place))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .context("open the old system's files")?;
        let mut line = String::new();
        BufReader::new(child.stdout.take().expect("piped stdout")).read_line(&mut line)?;
        let shared = Self(child);
        if line.trim() != "READY" {
            return shared.end().and_then(|()| bail!("the old system's files could not be opened"));
        }
        Ok(shared)
    }

    fn end(mut self) -> Result<()> {
        drop(self.0.stdin.take());
        let status = self.0.wait()?;
        if !status.success() {
            let mut errors = Vec::new();
            if let Some(mut stderr) = self.0.stderr.take() {
                stderr.read_to_end(&mut errors)?;
            }
            bail!("the old system's files could not be read: {}", plan::shown(decode_wsl(&errors).trim()));
        }
        Ok(())
    }
}

impl Drop for Shared {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        let _ = self.0.wait();
    }
}
