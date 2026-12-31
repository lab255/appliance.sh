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
    let pid = parse_pid(&fs::read_to_string(paths.pidfile()).ok()?)?;
    if pid_alive(pid) {
        Some(pid)
    } else {
        None
    }
}

/// The number of one process that can host a VM. Anything else is damage.
fn parse_pid(said: &str) -> Option<i32> {
    said.trim().parse().ok().filter(|pid| *pid > 1)
}

/// Whether there is a pidfile that does not tell which process it is of.
pub fn is_pidfile_damaged(name: &str) -> bool {
    match fs::read(VmPaths::for_name(name).pidfile()) {
        Ok(said) => std::str::from_utf8(&said).ok().and_then(parse_pid).is_none(),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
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

/// Whether a live process is the one that hosts this VM. After a crash another
/// one can have its number. `None` if that is not certain.
#[cfg(unix)]
pub fn is_host(name: &str, pid: i32) -> Option<bool> {
    match arguments(pid) {
        Some(args) => hosts(&args, name, std::env::current_exe().ok().as_deref()),
        None if pid_alive(pid) => None,
        None => Some(false),
    }
}

/// An engine can have another file name, and `cargo run two` is none, so an
/// unknown program is left open. So is what this version does not understand.
#[cfg_attr(windows, allow(dead_code))]
fn hosts(args: &[String], name: &str, this: Option<&std::path::Path>) -> Option<bool> {
    use clap::Parser;
    let program = std::path::Path::new(args.first()?);
    let engine = Some(program) == this || program.file_name().is_some_and(|file| file == "appliance-vm");
    match crate::Cli::try_parse_from(args) {
        Ok(crate::Cli { command: crate::Cmd::Run { name: vm } }) if is_same_vm(&vm, name) => engine.then_some(true),
        Ok(_) => Some(false),
        Err(_) => {
            let mut given = args.iter().skip(1).take(if engine { usize::MAX } else { 1 });
            if given.any(|arg| arg == "run") { None } else { Some(false) }
        }
    }
}

/// Where `Shop` and `shop` are one folder, as on most Macs, they are one VM.
fn is_same_vm(one: &str, other: &str) -> bool {
    #[cfg(unix)]
    let folder = |name: &str| {
        use std::os::unix::fs::MetadataExt;
        fs::metadata(VmPaths::for_name(name).dir).ok().map(|its| (its.dev(), its.ino()))
    };
    #[cfg(not(unix))]
    let folder = |_: &str| None::<()>;
    one == other || folder(one).is_some_and(|its| folder(other) == Some(its))
}

/// What a process was started with, one by one.
#[cfg(target_os = "macos")]
fn arguments(pid: i32) -> Option<Vec<String>> {
    let mut what = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut size = 0;
    let mut ask = |to: *mut libc::c_void, size: &mut usize| unsafe {
        libc::sysctl(what.as_mut_ptr(), what.len() as libc::c_uint, to, size, std::ptr::null_mut(), 0) == 0
    };
    if !ask(std::ptr::null_mut(), &mut size) {
        return None;
    }
    let mut bytes = vec![0u8; size];
    if !ask(bytes.as_mut_ptr().cast(), &mut size) {
        return None;
    }
    bytes.truncate(size);
    parse_procargs(&bytes)
}

/// How many there are, the path of the program, some zeros, and then each with
/// a zero behind it. The environment follows.
#[cfg(any(target_os = "macos", test))]
fn parse_procargs(bytes: &[u8]) -> Option<Vec<String>> {
    let (count, rest) = bytes.split_first_chunk::<4>()?;
    let count = usize::try_from(i32::from_ne_bytes(*count)).ok()?;
    let rest = &rest[rest.iter().position(|byte| *byte == 0)?..];
    let rest = &rest[rest.iter().position(|byte| *byte != 0)?..];
    let args: Vec<_> = rest.split(|byte| *byte == 0).take(count).map(|arg| String::from_utf8_lossy(arg).into_owned()).collect();
    (args.len() == count).then_some(args)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn arguments(pid: i32) -> Option<Vec<String>> {
    let bytes = fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let whole = bytes.strip_suffix(&[0])?;
    Some(whole.split(|byte| *byte == 0).map(|arg| String::from_utf8_lossy(arg).into_owned()).collect())
}

/// Windows does not tell what another process was started with. But whoever
/// wrote the pidfile was there before it, and a later process was not.
#[cfg(windows)]
pub fn is_host(name: &str, pid: i32) -> Option<bool> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    /// From 1601, where Windows begins to count, to 1970.
    const SECONDS_TO_1970: u64 = 11_644_473_600;
    let written = fs::metadata(VmPaths::for_name(name).pidfile()).ok()?.modified().ok()?;
    let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
    let ok = unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, u32::try_from(pid).ok()?);
        if handle.is_null() {
            return None;
        }
        let ok = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user);
        CloseHandle(handle);
        ok
    };
    if ok == 0 {
        return None;
    }
    // In steps of 100 ns.
    let created = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    let created = std::time::Duration::from_nanos(created.saturating_mul(100));
    let written = written.duration_since(std::time::UNIX_EPOCH).ok()? + std::time::Duration::from_secs(SECONDS_TO_1970);
    Some(began_before(created, written))
}

/// Whoever wrote a file was there before it. But the time of a file is less exact
/// than that of a process, by up to two seconds on some file systems.
#[cfg(any(windows, test))]
fn began_before(began: std::time::Duration, written: std::time::Duration) -> bool {
    began <= written + std::time::Duration::from_secs(2)
}

/// The pidfile of a process that is gone, and whose number another one has. Not
/// while a process hosts the VM, as the file can be of that one by now.
pub fn forget_pid(name: &str, pid: i32) -> Result<()> {
    let pidfile = VmPaths::for_name(name).pidfile();
    let (lock, path) = host_lock(name)?;
    let is_free = try_exclusive(&lock, &path)?;
    let said = fs::read_to_string(&pidfile).with_context(|| format!("read {}", pidfile.display()))?;
    if !is_free || said.trim() != pid.to_string() {
        anyhow::bail!("another command has started the VM '{name}' just now, so nothing was done. Try again in a moment.");
    }
    fs::remove_file(&pidfile).with_context(|| format!("remove {}, which is of a process that has ended", pidfile.display()))
}

/// Said of a live process that may be the host, but calls itself something else.
pub fn not_known(name: &str, pid: i32, so: &str) -> String {
    format!(
        "It is not known whether process {pid} runs the VM '{name}', so {so}.\n\
         Next: if it does, end that process. If it is another program, delete {}. Then run this command again.",
        VmPaths::for_name(name).pidfile().display()
    )
}

fn write_pidfile(name: &str) -> Result<()> {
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

/// For a command that starts a VM: from before it reads the settings, to when
/// the others can see that the VM runs. Two at once would start it twice.
pub fn starting(name: &str) -> Result<Held> {
    let (file, path) = lock_at(vm_root().join(".locks").join("starting").join(format!("{name}.lock")))?;
    let deadline = std::time::Instant::now() + PATIENCE * 20;
    let mut ours = false;
    loop {
        ours = ours || try_exclusive(&file, &path)?;
        // Whoever began the last start can be gone, while its host is still on
        // the way there.
        if ours && (read_live_pid(name).is_some() || !has_host(name)?) {
            return Ok(Held(file));
        }
        if std::time::Instant::now() >= deadline {
            anyhow::bail!("another command is starting the VM '{name}', so nothing was done. Try again in a moment.");
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

/// Whoever has the VM's own lock: the process that hosts it, or for a moment a
/// command that removes something. The rule for the files that tell of a VM's
/// process, which are its pidfile, what says that it is ready or failed, and the
/// request to stop it:
///
/// - Only a `Host` removes them or writes the pidfile.
/// - It does so only when it has just looked that no live process hosts the VM,
///   not even one that takes no lock. Its own pidfile it removes at its end.
/// - Wherever that is not certain, it is refused.
///
/// An engine before 1.74 takes no lock and does not look again. So it can still
/// come just between a look and what follows it. And while it, or this one,
/// prepares a start, neither sees the other: the one that shows itself last then
/// has its number in the pidfile. If that is this one, it is refused. If not, macOS
/// does not give the other one the disks while they are in use.
#[derive(Debug)]
pub struct Host {
    name: String,
    _lock: Held,
}

/// For the process that hosts a VM, from its beginning to its end. A second one
/// would use the same disks, whoever started it.
pub fn host(name: &str) -> Result<Host> {
    let (file, path) = host_lock(name)?;
    let deadline = std::time::Instant::now() + PATIENCE * 20;
    // The last one can still be ending.
    while !try_exclusive(&file, &path)? {
        if let Some(pid) = read_live_pid(name) {
            anyhow::bail!("the VM '{name}' is already running (pid {pid})");
        }
        if std::time::Instant::now() >= deadline {
            anyhow::bail!("another process is starting the VM '{name}'. Try again in a moment.");
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    refuse_another_host(name)?;
    Ok(Host { name: name.to_string(), _lock: Held(file) })
}

impl Host {
    /// Lets the others see that the VM runs. From here on `stop` finds this
    /// process, and what it writes is for this one.
    pub fn show(&self) -> Result<()> {
        // One without a lock can have come in the meantime.
        refuse_another_host(&self.name)?;
        let _ = fs::remove_file(VmPaths::for_name(&self.name).stop_request());
        write_pidfile(&self.name)
    }

    /// What an earlier start left must not count for the next: neither its
    /// number, nor that it was ready, in either mode, nor that it failed.
    pub fn forget_last_start(&self) -> Result<()> {
        refuse_another_host(&self.name)?;
        let paths = VmPaths::for_name(&self.name);
        for file in [paths.pidfile(), paths.kubeconfig(), paths.agent_ready(), paths.core_ready(), paths.guest_ip()] {
            let _ = fs::remove_file(file);
        }
        crate::bringup::clear(&paths.dir);
        Ok(())
    }
}

/// The number in the pidfile. `None` if there is no file, or a damaged one, but
/// not if it can't be read.
fn noted_pid(name: &str) -> Result<Option<i32>> {
    use std::io::ErrorKind::{InvalidData, NotFound};
    let pidfile = VmPaths::for_name(name).pidfile();
    let mut more = 10;
    loop {
        let said = fs::read_to_string(&pidfile);
        if let Some(pid) = said.as_ref().ok().and_then(|said| parse_pid(said)) {
            return Ok(Some(pid));
        }
        match said {
            Err(error) if error.kind() == NotFound => return Ok(None),
            // Each engine empties the file and writes it at once, or does not go
            // on. So after this wait no host has left it like that.
            Ok(_) if more == 0 => return Ok(None),
            Err(error) if more == 0 && error.kind() == InvalidData => return Ok(None),
            Err(error) if more == 0 => {
                return Err(error).with_context(|| format!("read {}, which says whether the VM '{name}' runs", pidfile.display()))
            }
            _ => more -= 1,
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

/// An engine before 1.74 takes no lock, so only its pidfile tells of it.
pub fn refuse_another_host(name: &str) -> Result<()> {
    let Some(pid) = noted_pid(name)?.filter(|pid| u32::try_from(*pid) != Ok(std::process::id()) && pid_alive(*pid)) else {
        return Ok(());
    };
    match is_host(name, pid) {
        Some(true) => anyhow::bail!("the VM '{name}' is already running (pid {pid})"),
        // It crashed, and something else has its number by now.
        Some(false) => Ok(()),
        None => anyhow::bail!("{}", not_known(name, pid, "it was not started")),
    }
}

/// Until the process that was started for it is its host, which others see even
/// if this command ends. Also ends when that one has ended, or after a minute.
pub fn wait_for_host(name: &str, child: &mut std::process::Child) -> Result<()> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    while std::time::Instant::now() < deadline && matches!(child.try_wait(), Ok(None)) && !has_host(name)? {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    Ok(())
}

fn has_host(name: &str) -> Result<bool> {
    let (file, path) = host_lock(name)?;
    match file.try_lock_shared() {
        Ok(()) => Ok(false),
        Err(fs::TryLockError::WouldBlock) => Ok(true),
        Err(fs::TryLockError::Error(error)) => Err(error).with_context(|| format!("lock {}", path.display())),
    }
}

fn host_lock(name: &str) -> Result<(fs::File, PathBuf)> {
    lock_at(vm_root().join(".locks").join("host").join(format!("{name}.lock")))
}

fn try_exclusive(file: &fs::File, path: &std::path::Path) -> Result<bool> {
    match file.try_lock() {
        Ok(()) => Ok(true),
        Err(fs::TryLockError::WouldBlock) => Ok(false),
        Err(fs::TryLockError::Error(error)) => Err(error).with_context(|| format!("lock {}", path.display())),
    }
}

fn lock_file(name: &str) -> Result<(fs::File, PathBuf)> {
    // Not in the VM's folder, which a delete removes.
    lock_at(vm_root().join(".locks").join(format!("{name}.lock")))
}

fn lock_at(path: PathBuf) -> Result<(fs::File, PathBuf)> {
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

/// Processes for tests in the place of a host and of any other program.
#[cfg(test)]
pub mod stand_in {
    use super::{fs, VmPaths};
    use std::process::{Child, Command, Stdio};

    /// Looks like an engine from before the locks, with its pidfile.
    #[cfg(unix)]
    pub fn host(name: &str, arg0: &str) -> Child {
        use std::os::unix::process::CommandExt;
        let folder = VmPaths::for_name(name).dir;
        fs::create_dir_all(&folder).unwrap();
        // `bash run <name>` runs this and waits for a line.
        fs::write(folder.join("run"), "read line\n").unwrap();
        let mut command = Command::new("/bin/bash");
        command.arg0(arg0).args(["run", name]).current_dir(&folder).stdin(Stdio::piped());
        let child = command.spawn().unwrap();
        wait_for_words(&child, arg0);
        fs::write(VmPaths::for_name(name).pidfile(), child.id().to_string()).unwrap();
        child
    }

    /// Windows tells only that it was there before the pidfile.
    #[cfg(windows)]
    pub fn host(name: &str, _: &str) -> Child {
        fs::create_dir_all(VmPaths::for_name(name).dir).unwrap();
        let child = other();
        fs::write(VmPaths::for_name(name).pidfile(), child.id().to_string()).unwrap();
        child
    }

    /// Another program, which runs for a while.
    pub fn other() -> Child {
        let mut command = if cfg!(windows) { Command::new("ping") } else { Command::new("sleep") };
        command.args(if cfg!(windows) { &["-n", "60", "127.0.0.1"][..] } else { &["60"] });
        let child = command.stdout(Stdio::null()).spawn().unwrap();
        #[cfg(unix)]
        wait_for_words(&child, "sleep");
        child
    }

    /// Linux says that a program has started before it has its own words.
    #[cfg(unix)]
    fn wait_for_words(child: &Child, arg0: &str) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while super::arguments(child.id() as i32).is_none_or(|args| args[0] != arg0) {
            assert!(std::time::Instant::now() < deadline, "it did not start");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    /// The pidfile of a host that crashed yesterday, and had this number.
    pub fn leave_pidfile(name: &str, pid: u32) {
        let paths = VmPaths::for_name(name);
        fs::create_dir_all(&paths.dir).unwrap();
        fs::write(paths.pidfile(), pid.to_string()).unwrap();
        let yesterday = std::time::SystemTime::now() - std::time::Duration::from_secs(86_400);
        fs::File::options().write(true).open(paths.pidfile()).unwrap().set_modified(yesterday).unwrap();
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

    #[test]
    fn a_vm_is_hosted_by_what_was_started_for_it() {
        let hosts = |args: &[&str]| {
            let args: Vec<_> = args.iter().map(|arg| arg.to_string()).collect();
            hosts(&args, "two", Some("/opt/bin/my-engine".as_ref()))
        };
        assert_eq!(hosts(&["/a folder/appliance-vm", "run", "two"]), Some(true));
        assert_eq!(hosts(&["/opt/bin/my-engine", "run", "two"]), Some(true));
        // The usual VM needs no name.
        assert_eq!(hosts(&["/opt/bin/appliance-vm", "run"]), Some(false));
        let usual = |args: &[&str]| {
            let args: Vec<_> = args.iter().map(|arg| arg.to_string()).collect();
            super::hosts(&args, crate::DEFAULT_VM, None)
        };
        assert_eq!(usual(&["/opt/bin/appliance-vm", "run"]), Some(true));
        assert_eq!(usual(&["/opt/bin/appliance-vm", "run", "two"]), Some(false));
        assert_eq!(usual(&["/opt/bin/their-engine", "run"]), None);
        assert_eq!(hosts(&["/opt/bin/appliance-vm", "run", "--", "two"]), Some(true));
        // Of a later version.
        assert_eq!(hosts(&["/opt/bin/appliance-vm", "run", "--new", "two"]), None);
        assert_eq!(hosts(&["/opt/bin/their-engine", "run", "--new", "two"]), None);
        assert_eq!(hosts(&[]), None);
        // Another engine, or none.
        assert_eq!(hosts(&["/opt/bin/their-engine", "run", "two"]), None);
        assert_eq!(hosts(&["cargo", "run", "two"]), None);
        for args in [
            &["/opt/bin/appliance-vm", "shell", "other", "--", "npm", "run", "two"][..],
            &["/opt/bin/appliance-vm", "shell", "other", "--", "npm run two"],
            &["/opt/bin/appliance-vm", "run", "two-b"],
            &["/opt/bin/appliance-vm run", "two"],
            &["/opt/bin/appliance-vm", "console", "two"],
            &["/opt/bin/my-engine", "some_test"],
            &["node", "/usr/bin/npm", "run", "two"],
        ] {
            assert_eq!(hosts(args), Some(false), "{args:?}");
        }
    }

    #[test]
    fn arguments_are_read_one_by_one() {
        let mut bytes = 3i32.to_ne_bytes().to_vec();
        bytes.extend(b"/opt/bin/appliance-vm\0\0\0\0appliance-vm\0run\0a b\0HOME=/x\0");
        assert_eq!(parse_procargs(&bytes).unwrap(), ["appliance-vm", "run", "a b"]);
        assert_eq!(parse_procargs(&bytes[..3]), None);
    }

    /// Real processes with the names of an engine.
    #[cfg(unix)]
    #[test]
    fn a_running_host_is_told_from_others() {
        use std::os::unix::process::CommandExt;
        let folder = std::env::temp_dir().join(format!("appliance-hosts-{}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        // `bash run two` runs this and waits for a line.
        fs::write(folder.join("run"), "read line\n").unwrap();
        fs::write(folder.join("shell"), "read line\n").unwrap();
        let ask = |arg0: &str, args: &[&str]| {
            let mut command = std::process::Command::new("/bin/bash");
            command.arg0(arg0).args(args).current_dir(&folder).stdin(std::process::Stdio::piped());
            let mut child = command.spawn().unwrap();
            // Linux has none yet when it says that the program has started.
            while arguments(child.id() as i32).is_none() {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            let said = is_host("two", child.id() as i32);
            child.kill().unwrap();
            child.wait().unwrap();
            (said, is_host("two", child.id() as i32))
        };
        assert_eq!(ask("/opt/bin/appliance-vm", &["run", "two"]), (Some(true), Some(false)));
        assert_eq!(ask("/opt/bin/my-engine", &["run", "two"]).0, None);
        assert_eq!(ask("/opt/bin/appliance-vm", &["shell", "other", "--", "npm", "run", "two"]).0, Some(false));
        fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn one_command_at_a_time_starts_a_vm() {
        let first = starting("begun").unwrap();
        // Not the other lock.
        hold("begun", Hold::Alone).unwrap();
        let second = std::thread::spawn(|| starting("begun").map(drop));
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(!second.is_finished());
        drop(first);
        second.join().unwrap().unwrap();
        assert!(crate::store::list_specs().iter().all(|spec| spec.name != "starting"));
    }

    /// The command that started it is gone, and nothing tells yet that it runs.
    #[test]
    fn a_host_on_its_way_is_waited_for() {
        let name = "on-its-way";
        let host_of = host(name).unwrap();
        let next = std::thread::spawn(move || starting(name).map(drop));
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(!next.is_finished());
        // From here on the others see it.
        write_pidfile(name).unwrap();
        next.join().unwrap().unwrap();
        // No second one, whoever starts it.
        assert!(host(name).unwrap_err().to_string().contains("already running"));
        clear_pidfile(name);
        // Or it ends without having started the VM.
        let next = std::thread::spawn(move || (starting(name).map(drop), host(name).map(drop)));
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(!next.is_finished());
        drop(host_of);
        let (start, host_of) = next.join().unwrap();
        start.unwrap();
        host_of.unwrap();
        fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    #[test]
    fn a_later_process_with_the_same_number_hosts_no_vm() {
        let name = "recycled";
        write_pidfile(name).unwrap();
        let own = std::process::id() as i32;
        // On Windows whoever was there first; elsewhere it is known that this one runs tests.
        assert_eq!(is_host(name, own), Some(cfg!(windows)));
        let old = fs::File::options().write(true).open(VmPaths::for_name(name).pidfile()).unwrap();
        old.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(86_400)).unwrap();
        drop(old);
        assert_eq!(is_host(name, own), Some(false));
        assert!(forget_pid(name, own + 1).unwrap_err().to_string().contains("just now"));
        assert_eq!(read_live_pid(name), Some(own));
        // Another one is about to write its own.
        let next = host_lock(name).unwrap().0;
        next.lock().unwrap();
        assert!(forget_pid(name, own).unwrap_err().to_string().contains("just now"));
        assert_eq!(read_live_pid(name), Some(own));
        drop(next);
        forget_pid(name, own).unwrap();
        assert_eq!(read_live_pid(name), None);
        assert!(forget_pid(name, own).is_err());
        fs::remove_dir_all(VmPaths::for_name(name).dir).unwrap();
    }

    /// Asks for no process: only what the file says counts here.
    #[test]
    fn a_pidfile_tells_of_one_process_or_is_damaged() {
        assert_eq!(parse_pid("4321\n"), Some(4321));
        for damaged in ["", "12x", "1", "0", "-1", "-4321", "99999999999"] {
            assert_eq!(parse_pid(damaged), None, "{damaged:?}");
        }
        let name = "damaged";
        let paths = VmPaths::for_name(name);
        assert!(!is_pidfile_damaged(name));
        fs::create_dir_all(&paths.dir).unwrap();
        for (said, is_damaged) in [(&b"4321"[..], false), (b"", true), (b"12x", true), (b"\xff\xfe", true)] {
            fs::write(paths.pidfile(), said).unwrap();
            assert_eq!(is_pidfile_damaged(name), is_damaged);
        }
        fs::remove_dir_all(&paths.dir).unwrap();
    }

    #[test]
    fn whoever_wrote_a_file_was_there_before_it() {
        let at = std::time::Duration::from_millis;
        let answers = [9_000, 10_000, 10_015, 12_000, 12_001].map(|began| began_before(at(began), at(10_000)));
        assert_eq!(answers, [true, true, true, true, false]);
    }

    /// It could be the only thing that tells of an engine without locks.
    #[test]
    fn a_pidfile_that_cannot_be_read_stops_a_start() {
        let name = "unreadable";
        let pidfile = VmPaths::for_name(name).pidfile();
        let mut old = stand_in::host(name, "/opt/bin/appliance-vm");
        #[cfg(unix)]
        let mode = |mode| fs::set_permissions(&pidfile, std::os::unix::fs::PermissionsExt::from_mode(mode)).unwrap();
        #[cfg(unix)]
        mode(0o000);
        #[cfg(windows)]
        let alone = std::os::windows::fs::OpenOptionsExt::share_mode(fs::File::options().read(true), 0).open(&pidfile).unwrap();
        // An administrator reads it anyway.
        if fs::read(&pidfile).is_err() {
            let error = host(name).unwrap_err().to_string();
            assert!(error.contains("which says whether the VM 'unreadable' runs"), "{error}");
        }
        #[cfg(unix)]
        mode(0o600);
        #[cfg(windows)]
        drop(alone);
        assert_eq!(read_live_pid(name), Some(old.id() as i32));
        old.kill().unwrap();
        old.wait().unwrap();
        // One that a crash has damaged is of no host.
        for damaged in [&b""[..], b"12x", b"\xff\xfe", b"0", b"-1"] {
            fs::write(&pidfile, damaged).unwrap();
            assert_eq!(read_live_pid(name), None);
            host(name).unwrap().show().unwrap();
        }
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
