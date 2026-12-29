use crate::spec::{VmPaths, VmSpec};
use anyhow::{Context, Result};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

fn parse_spec_for_backend(raw: &str, backend: &str) -> serde_json::Result<(VmSpec, bool)> {
    let mut spec: VmSpec = serde_json::from_str(raw)?;
    let normalised = spec.normalise_net_link_for_backend(backend);
    Ok((spec, normalised))
}

/// Root for all VM state: VM definitions, disks, cached guest images.
/// Sits under the same `~/.appliance` umbrella as credentials and the
/// helper-managed binaries so `rm -rf ~/.appliance` remains the one
/// true uninstall.
pub fn vm_root() -> PathBuf {
    // Falling through to "." would scatter VM state into whatever
    // directory the process happened to start in.
    let home = user_home().unwrap_or_else(|| PathBuf::from("."));
    let root = home.join(".appliance").join("vm");
    migrate_legacy_root(&home.join(".appliance").join("vmm"), &root);
    root
}

/// The user's home directory: HOME first (every Unix shell, and Git Bash
/// on Windows), then USERPROFILE (PowerShell and the desktop don't set
/// HOME on Windows). Every `~/.appliance` path goes through here.
///
/// Unit tests get a private per-process directory instead, so `cargo test`
/// never writes VM state, egress journals or profiles into the real
/// `~/.appliance`, and no test has to mutate HOME (racy across threads).
pub fn user_home() -> Option<PathBuf> {
    #[cfg(test)]
    {
        Some(test_home())
    }
    #[cfg(not(test))]
    {
        std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
    }
}

/// The home `user_home` returns under `cargo test`.
///
/// The directory is shared by every test in the process, so no single test
/// can remove it. Instead an exit hook removes it when the test harness exits
/// (libtest calls `process::exit` after the run, whether tests passed,
/// failed or panicked), so a full run leaves no temp directory behind.
#[cfg(test)]
pub fn test_home() -> PathBuf {
    static CLEANUP: std::sync::Once = std::sync::Once::new();
    CLEANUP.call_once(|| {
        extern "C" fn remove_test_home() {
            let _ = fs::remove_dir_all(test_home_path());
        }
        // SAFETY: registers a plain `extern "C"` function with no captured
        // state; `atexit` is available on every target this crate builds for.
        unsafe {
            libc::atexit(remove_test_home);
        }
    });
    test_home_path()
}

#[cfg(test)]
fn test_home_path() -> PathBuf {
    std::env::temp_dir().join(format!("appliance-vm-test-home-{}", std::process::id()))
}

/// Canonicalize as much of `path` as currently exists, then append any
/// missing tail. State paths are needed before their directories are created
/// during validation and bootstrap rendering, especially on fresh hosts.
pub fn canonicalize_with_missing_tail(path: &Path) -> PathBuf {
    let mut existing = path;
    let mut tail = Vec::new();
    loop {
        if let Ok(mut canonical) = std::fs::canonicalize(existing) {
            for component in tail.iter().rev() {
                canonical.push(component);
            }
            return canonical;
        }
        let Some(name) = existing.file_name() else {
            return path.to_path_buf();
        };
        tail.push(name.to_os_string());
        let Some(parent) = existing.parent() else {
            return path.to_path_buf();
        };
        existing = parent;
    }
}

/// One-time move of pre-rename state (`~/.appliance/vmm`, binary then
/// called appliance-vmm) into the current root, so existing VMs keep
/// working across the rename. No-op once the new root exists.
fn migrate_legacy_root(legacy: &std::path::Path, root: &std::path::Path) {
    if root.exists() || !legacy.exists() {
        return;
    }
    if fs::rename(legacy, root).is_err() {
        return;
    }
    // Pidfiles were named vmm.pid; carry them over so a VM that was
    // running through the rename is still seen (and stoppable).
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let old_pid = entry.path().join("vmm.pid");
            if old_pid.exists() {
                let _ = fs::rename(&old_pid, entry.path().join("vm.pid"));
            }
        }
    }
}

pub fn save_spec(spec: &VmSpec) -> Result<()> {
    let mut spec = spec.clone();
    spec.normalise_net_link_for_backend(crate::backend::platform_backend_name());
    let paths = VmPaths::for_name(&spec.name);
    fs::create_dir_all(&paths.dir).with_context(|| format!("create {}", paths.dir.display()))?;
    crate::fs_acl::restrict_to_current_user(&paths.dir)?;
    let json = serde_json::to_string_pretty(&spec)?;
    fs::write(paths.spec(), json).with_context(|| format!("write {}", paths.spec().display()))?;
    crate::fs_acl::restrict_to_current_user(&paths.spec())?;
    Ok(())
}

pub fn load_spec(name: &str) -> Result<Option<VmSpec>> {
    let paths = VmPaths::for_name(name);
    let path = paths.spec();
    load_spec_path(&path, crate::backend::platform_backend_name())
}

pub(crate) fn load_spec_path(path: &Path, backend: &str) -> Result<Option<VmSpec>> {
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("open {}", path.display())),
    };
    crate::creds::verify_config_integrity(path, &file)
        .with_context(|| format!("verify {}", path.display()))?;
    let mut raw = String::new();
    file.read_to_string(&mut raw)
        .with_context(|| format!("read {}", path.display()))?;
    let (spec, _) = parse_spec_for_backend(&raw, backend)
        .with_context(|| format!("parse {}", path.display()))?;
    Ok(Some(spec))
}

pub fn delete_vm_dir(name: &str) -> Result<()> {
    let paths = VmPaths::for_name(name);
    if paths.dir.exists() {
        fs::remove_dir_all(&paths.dir)
            .with_context(|| format!("remove {}", paths.dir.display()))?;
    }
    Ok(())
}

/// All defined VMs (one per `~/.appliance/vm/<name>/vm.json`). Used to
/// list VMs and to allocate non-colliding ports for a new one.
/// Skips the shared `images` dir and any unparseable specs.
pub fn list_specs() -> Vec<VmSpec> {
    let mut specs = Vec::new();
    let Ok(entries) = fs::read_dir(vm_root()) else {
        return specs;
    };
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        let spec_path = entry.path().join("vm.json");
        if let Ok(raw) = fs::read_to_string(&spec_path) {
            if let Ok((spec, _)) =
                parse_spec_for_backend(&raw, crate::backend::platform_backend_name())
            {
                specs.push(spec);
            }
        }
    }
    specs.sort_by(|a, b| a.name.cmp(&b.name));
    specs
}

/// Create the sparse raw data disk if it doesn't exist yet. Sparse so a
/// 10 GiB disk costs nothing until the guest writes to it.
///
/// No-op on Windows: the WSL2 backend's distro owns its own persistent
/// VHDX, so a raw data disk would be 10 GiB of NTFS allocation nothing
/// ever reads.
pub fn ensure_disk(spec: &VmSpec) -> Result<PathBuf> {
    let paths = VmPaths::for_name(&spec.name);
    let disk = paths.disk();
    if cfg!(windows) {
        return Ok(disk);
    }
    if !disk.exists() {
        fs::create_dir_all(&paths.dir)?;
        let file = fs::File::create(&disk).with_context(|| format!("create {}", disk.display()))?;
        file.set_len(spec.disk_gib * 1024 * 1024 * 1024)
            .context("size data disk")?;
    }
    Ok(disk)
}

/// Create the sparse VZ disk exclusively mounted at
/// `/var/lib/appliance-control-plane`. WSL keeps that directory in its VHDX.
pub fn ensure_control_plane_disk(spec: &VmSpec) -> Result<PathBuf> {
    // Keep current + previous + one candidate, plus extraction/headroom. The
    // signed checksum sidecar is the sizing authority when a release is
    // staged; the one-GiB floor keeps the initial filesystem practical.
    let control_plane_disk_bytes = control_plane_disk_bytes();
    let paths = VmPaths::for_name(&spec.name);
    let disk = paths.control_plane_disk();
    if cfg!(windows) {
        return Ok(disk);
    }
    if !disk.exists() {
        fs::create_dir_all(&paths.dir)?;
        let file = fs::File::create(&disk)
            .with_context(|| format!("create {}", disk.display()))?;
        file.set_len(control_plane_disk_bytes)
            .context("size control-plane disk")?;
        crate::fs_acl::restrict_to_current_user(&disk)?;
    } else if fs::metadata(&disk)?.len() < control_plane_disk_bytes {
        fs::OpenOptions::new()
            .write(true)
            .open(&disk)?
            .set_len(control_plane_disk_bytes)?;
    }
    Ok(disk)
}

fn control_plane_disk_bytes() -> u64 {
    const MIB: u64 = 1024 * 1024;
    const MINIMUM: u64 = 1024 * MIB;
    const HEADROOM: u64 = 256 * MIB;
    let signed_artifact_bytes = crate::guest::apiserver_assets()
        .and_then(|assets| assets.release_evidence)
        .and_then(|evidence| fs::read_to_string(evidence.checksums).ok())
        .map(|checksums| {
            checksums
                .lines()
                .filter_map(|line| line.split_whitespace().nth(2)?.parse::<u64>().ok())
                .fold(0_u64, u64::saturating_add)
        })
        .unwrap_or(0);
    control_plane_disk_bytes_for(signed_artifact_bytes, MINIMUM, HEADROOM, MIB)
}

fn control_plane_disk_bytes_for(
    signed_artifact_bytes: u64,
    minimum: u64,
    headroom: u64,
    alignment: u64,
) -> u64 {
    let required = signed_artifact_bytes.saturating_mul(3).saturating_add(headroom);
    let rounded = required.saturating_add(alignment - 1) / alignment * alignment;
    rounded.max(minimum)
}

/// Read a pidfile and check whether that process is still alive.
pub fn read_live_pid(name: &str) -> Option<i32> {
    let paths = VmPaths::for_name(name);
    let raw = fs::read_to_string(paths.pidfile()).ok()?;
    let pid: i32 = raw.trim().parse().ok()?;
    if pid_alive(pid) {
        Some(pid)
    } else {
        None
    }
}

/// Probe liveness without touching the process.
#[cfg(unix)]
fn pid_alive(pid: i32) -> bool {
    // kill(pid, 0) probes liveness without sending a signal.
    unsafe { libc::kill(pid, 0) == 0 }
}

/// Windows stand-in for `kill(pid, 0)`: open the process for status
/// query and check it hasn't exited. A pid we can't open at all is
/// treated as dead — the host process is ours, so an access-denied
/// answer means the pid was recycled by something privileged.
#[cfg(windows)]
fn pid_alive(pid: i32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    if pid <= 0 {
        return false;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid as u32);
        if handle.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == STILL_ACTIVE as u32
    }
}

pub fn write_pidfile(name: &str) -> Result<()> {
    let paths = VmPaths::for_name(name);
    fs::create_dir_all(&paths.dir)?;
    fs::write(paths.pidfile(), std::process::id().to_string())?;
    Ok(())
}

/// Not the pidfile of another process, which has taken the VM over.
pub fn clear_pidfile(name: &str) {
    let pidfile = VmPaths::for_name(name).pidfile();
    if fs::read_to_string(&pidfile).is_ok_and(|pid| pid.trim() == std::process::id().to_string()) {
        let _ = fs::remove_file(pidfile);
    }
}

/// Keeps others from upgrading or deleting a VM, or all others away from it,
/// until it is dropped or this program ends.
#[derive(Debug)]
pub struct Held(#[allow(dead_code)] fs::File);

#[derive(Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum Hold {
    /// To upgrade or delete the VM.
    Alone,
    /// To start or change it, or to use the system that it has.
    Shared,
}

/// How long a command waits for another one to end, before it refuses.
const PATIENCE: std::time::Duration = std::time::Duration::from_millis(if cfg!(test) { 300 } else { 3000 });

/// For every command that writes a VM's settings or files. It takes this before
/// it writes the first one, and keeps it until it has written the last.
///
/// Only Windows VMs are upgraded, so elsewhere there is nothing to wait for.
pub fn keep(name: &str) -> Result<Option<Held>> {
    if !cfg!(any(windows, test)) {
        return Ok(None);
    }
    #[cfg(any(windows, test))]
    if std::env::var_os(crate::wsl_system::TRIED).is_some() {
        // Started by an upgrade, which holds the VM alone.
        if !is_held_alone(name)? {
            anyhow::bail!("the upgrade of the VM '{name}' has ended, so its new system is not tried any more");
        }
        return Ok(None);
    }
    hold(name, Hold::Shared).map(Some)
}

/// Whether an upgrade or a delete of the VM goes on right now.
#[cfg(any(windows, test))]
pub fn is_held_alone(name: &str) -> Result<bool> {
    let (file, path) = lock_file(name)?;
    match file.try_lock_shared() {
        Ok(()) => Ok(false),
        Err(fs::TryLockError::WouldBlock) => Ok(true),
        Err(fs::TryLockError::Error(error)) => Err(error).with_context(|| format!("lock {}", path.display())),
    }
}

fn lock_file(name: &str) -> Result<(fs::File, PathBuf)> {
    // Not in the VM's folder, which a delete removes.
    let path = vm_root().join(".locks").join(format!("{name}.lock"));
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder).with_context(|| format!("create {}", folder.display()))?;
    }
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .with_context(|| format!("open {}", path.display()))?;
    Ok((file, path))
}

/// Waits a moment for others, and then refuses.
pub fn hold(name: &str, how: Hold) -> Result<Held> {
    let (file, path) = lock_file(name)?;
    let deadline = std::time::Instant::now() + PATIENCE;
    loop {
        let result = match how {
            Hold::Alone => file.try_lock(),
            Hold::Shared => file.try_lock_shared(),
        };
        match result {
            Ok(()) => return Ok(Held(file)),
            Err(fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(fs::TryLockError::WouldBlock) => anyhow::bail!(
                "{}so nothing was done. Try again when that has ended.",
                match how {
                    Hold::Shared => format!("the VM '{name}' is being upgraded or deleted, "),
                    Hold::Alone => format!("another command uses the VM '{name}', or it is being upgraded or deleted, "),
                }
            ),
            Err(fs::TryLockError::Error(error)) => return Err(error).with_context(|| format!("lock {}", path.display())),
        }
    }
}

/// Keeps the VM until its host process has taken it over: the others see then
/// that it runs. Also ends when that process has ended, or after a minute. It
/// takes the lock itself, and reads the settings only then.
pub fn hand_over(held: Option<Held>, name: &str, child: &mut std::process::Child) {
    if held.is_none() {
        return;
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while std::time::Instant::now() < deadline
        && read_live_pid(name) != i32::try_from(child.id()).ok()
        && matches!(child.try_wait(), Ok(None))
    {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_vm_that_is_upgraded_is_not_used_by_others() {
        let shared = [hold("held", Hold::Shared).unwrap(), hold("held", Hold::Shared).unwrap()];
        assert!(hold("held", Hold::Alone).is_err());
        drop(shared);
        let alone = hold("held", Hold::Alone).unwrap();
        for how in [Hold::Alone, Hold::Shared] {
            let error = hold("held", how).err().unwrap().to_string();
            assert!(error.contains("being upgraded or deleted, so nothing was done"), "{error}");
        }
        hold("held.not", Hold::Alone).unwrap();
        drop(alone);
        hold("held", Hold::Alone).unwrap();
        // It is not taken for a VM.
        assert!(list_specs().iter().all(|spec| spec.name != ".locks"));
    }

    /// An upgrade can start only when others see that the VM runs.
    #[cfg(unix)]
    #[test]
    fn a_start_keeps_the_vm_until_its_process_has_taken_it_over() {
        let name = "handed-over";
        let sleeper = || std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let start = |mut child: std::process::Child| {
            let held = keep(name).unwrap();
            assert!(held.is_some());
            std::thread::spawn(move || {
                hand_over(held, name, &mut child);
                child
            })
        };
        let child = sleeper();
        let pid = child.id();
        let start_of = start(child);
        assert!(hold(name, Hold::Alone).is_err());
        fs::create_dir_all(VmPaths::for_name(name).dir).unwrap();
        fs::write(VmPaths::for_name(name).pidfile(), pid.to_string()).unwrap();
        let mut child = start_of.join().unwrap();
        hold(name, Hold::Alone).unwrap();
        // Not the pidfile of this process.
        clear_pidfile(name);
        assert_eq!(read_live_pid(name), Some(pid as i32));
        child.kill().unwrap();
        child.wait().unwrap();
        // One that ends without having started the VM.
        start(child).join().unwrap();
        hold(name, Hold::Alone).unwrap();
        fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    /// `cargo test` must never write to the real `~/.appliance`.
    #[test]
    fn tests_use_a_private_home() {
        let home = user_home().unwrap();
        assert!(home.starts_with(std::env::temp_dir()), "{}", home.display());
        assert!(vm_root().starts_with(&home));
        if let Some(real) = std::env::var_os("HOME") {
            assert!(!vm_root().starts_with(real), "vm_root escaped to the real HOME");
        }
    }
    use crate::spec::NetLink;

    #[test]
    fn canonicalize_preserves_a_missing_state_tail() {
        let existing = std::env::temp_dir().join(format!(
            "appliance-canonicalize-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&existing).unwrap();
        let missing = existing.join(".appliance").join("vm");

        let resolved = canonicalize_with_missing_tail(&missing);

        assert_eq!(
            resolved,
            std::fs::canonicalize(&existing)
                .unwrap()
                .join(".appliance")
                .join("vm")
        );
        std::fs::remove_dir_all(existing).unwrap();
    }

    #[test]
    fn control_plane_disk_keeps_three_signed_releases_and_headroom() {
        let mib = 1024 * 1024;
        assert_eq!(control_plane_disk_bytes_for(100 * mib, 1024 * mib, 256 * mib, mib), 1024 * mib);
        assert_eq!(control_plane_disk_bytes_for(400 * mib, 1024 * mib, 256 * mib, mib), 1456 * mib);
    }

    #[test]
    fn loading_a_persisted_wsl_netstack_spec_normalises_to_nat() {
        let mut persisted = VmSpec::defaults("legacy-wsl");
        persisted.net_link = NetLink::Netstack;
        let raw = serde_json::to_string(&persisted).unwrap();

        let (loaded, normalised) = parse_spec_for_backend(&raw, "wsl").unwrap();
        assert!(normalised);
        assert_eq!(loaded.net_link, NetLink::Nat);
    }

    #[cfg(unix)]
    #[test]
    fn spec_load_verifies_the_open_handle_before_reading() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "appliance-spec-integrity-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("vm.json");
        std::fs::write(
            &path,
            serde_json::to_vec(&VmSpec::defaults("safe")).unwrap(),
        )
        .unwrap();
        crate::fs_acl::restrict_to_current_user(&dir).unwrap();
        crate::fs_acl::restrict_to_current_user(&path).unwrap();
        assert_eq!(load_spec_path(&path, "vz").unwrap().unwrap().name, "safe");

        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(load_spec_path(&path, "vz").is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
