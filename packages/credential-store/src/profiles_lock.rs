//! The locks around the shared profiles, `~/.appliance/profiles.json.lock`, and
//! around changes of the stored keys, `~/.appliance/credential-store.lock`.
//!
//! Keep the rule the same as in the CLI's `profiles-lock.ts`. The file has four
//! lines: the number of the process that holds the lock, the computer it runs
//! on, when it began, and a token. A lock is only taken from a process that is
//! certainly gone. Its age says nothing: a program can be slow, stopped, or on a
//! computer that slept. Whoever cannot be checked still has it: another
//! computer, or a file that does not say all of this, such as those of
//! Appliance 1.70 and earlier.

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};
#[cfg(windows)]
use windows_sys::Win32::Foundation::FILETIME;

const TEN_YEARS: Duration = Duration::from_secs(10 * 365 * 86_400);

#[derive(Debug)]
pub struct ProfilesLock {
    path: PathBuf,
    text: String,
}

impl ProfilesLock {
    /// Waits at most `timeout`, and then fails with [`ErrorKind::WouldBlock`].
    /// The folder of `path` must exist.
    pub fn acquire(path: &Path, timeout: Duration) -> io::Result<Self> {
        Self::acquire_by(path, timeout, |made, path| fs::hard_link(made, path))
    }

    fn acquire_by(
        path: &Path,
        timeout: Duration,
        link: impl Fn(&Path, &Path) -> io::Result<()>,
    ) -> io::Result<Self> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(lock) = Self::try_acquire(path, &link)? {
                remove_written(path);
                return Ok(lock);
            }
            if Instant::now() >= deadline {
                let process =
                    owner_of(path).map_or(String::new(), |o| format!(" (process {})", o.pid));
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                let message = format!(
                    "{name} is busy{process}; retry. If no Appliance process is running, remove {}.",
                    path.display()
                );
                return Err(io::Error::new(ErrorKind::WouldBlock, message));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    fn try_acquire(
        path: &Path,
        link: impl Fn(&Path, &Path) -> io::Result<()>,
    ) -> io::Result<Option<Self>> {
        let text = this_process();
        loop {
            // Whoever waits asks many times, and has nothing to write until it is gone.
            let created = if fs::symlink_metadata(path).is_ok() {
                Err(ErrorKind::AlreadyExists.into())
            } else {
                create(path, &text, &link)
            };
            match created {
                Ok(()) => {
                    let path = path.to_owned();
                    return Ok(Some(Self { path, text }));
                }
                // Also if it is not to be seen: only what was removed is tried again
                // without a pause, and without a look at the time.
                Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                    if !remove_leftover(path) {
                        return Ok(None);
                    }
                }
                // Windows refuses while the last lock is being deleted.
                Err(e) if cfg!(windows) && e.kind() == ErrorKind::PermissionDenied => {
                    return Ok(None)
                }
                Err(e) => return Err(e),
            }
        }
    }
}

impl Drop for ProfilesLock {
    fn drop(&mut self) {
        // A person can have deleted it, and another process made a new one.
        if fs::read_to_string(&self.path).is_ok_and(|text| text != self.text) {
            return;
        }
        let _ = fs::remove_file(&self.path);
    }
}

/// The lock is written under a name of its own first, and is there with all it
/// says from the start. A program that ended halfway would leave one that does not
/// say whose it was, which nobody may remove.
fn create(
    path: &Path,
    text: &str,
    link: impl Fn(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let token = text.lines().last().unwrap_or_default();
    // Another one each time. If the last could not be removed, it would look like a
    // lock that is there, and be tried again without a pause.
    let count = COUNT.fetch_add(1, Ordering::Relaxed);
    let mut made = OsString::from(path);
    made.push(format!(".{token}-{count}"));
    let made = PathBuf::from(made);
    write(&made, text)?;
    let linked = match link(&made, path) {
        // Not every drive has links. This too fails if there is a lock by now.
        Err(e) if e.kind() != ErrorKind::AlreadyExists => write(path, text),
        linked => linked,
    };
    // If that fails: it is no lock, and in nobody's way.
    let _ = fs::remove_file(&made);
    linked
}

fn write(path: &Path, text: &str) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    let written = file.write_all(text.as_bytes());
    // Up to 1.71 `credential-store.lock` counted as left over 30 seconds after its
    // time. Such a program cannot remove a file there, and the CLI would try
    // without a pause. No version looks at the time of the other locks.
    let _ = file.set_modified(SystemTime::now() + TEN_YEARS);
    drop(file);
    if written.is_err() {
        let _ = fs::remove_file(path);
    }
    written
}

/// Deletes what `create` wrote if its process ended before it could do that.
/// Nobody waits for such a file, so once for each process is enough.
fn remove_written(path: &Path) {
    static TIDIED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
    let mut tidied = TIDIED.lock().unwrap_or_else(|e| e.into_inner());
    if tidied.iter().any(|done| done == path) {
        return;
    }
    tidied.push(path.into());
    drop(tidied);
    let (Some(folder), Some(lock)) = (path.parent(), path.file_name().and_then(|n| n.to_str()))
    else {
        return;
    };
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let rest = name.to_str().and_then(|name| name.strip_prefix(lock));
        if rest.is_some_and(is_written_name) {
            remove_leftover_with(&entry.path(), &guard_of(path));
        }
    }
}

/// Whether `create` gives a file such a name first, here or in the CLI. This is
/// what follows the name of the lock.
fn is_written_name(mut rest: &str) -> bool {
    while let Some(shorter) = rest.strip_prefix(".r") {
        rest = shorter;
    }
    let Some(token) = rest.strip_prefix('.') else {
        return false;
    };
    let is_part =
        |part: &str| !part.is_empty() && part.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'));
    matches!(token.split('-').count(), 4 | 5) && token.split('-').all(is_part)
}

/// Deletes the lock of a process that is gone, and says whether it did.
///
/// Between the look at it and its deletion, another process could put its own
/// there. So only the holder of a second lock deletes the first, and looks again
/// once it has it. That one can be left over too, and is removed the same way.
fn remove_leftover(path: &Path) -> bool {
    remove_leftover_with(path, &guard_of(path))
}

fn guard_of(path: &Path) -> PathBuf {
    let mut guard = OsString::from(path);
    guard.push(".r");
    guard.into()
}

fn remove_leftover_with(path: &Path, guard: &Path) -> bool {
    if !is_leftover(path) {
        return false;
    }
    let link = |made: &Path, path: &Path| fs::hard_link(made, path);
    match ProfilesLock::try_acquire(guard, link) {
        Ok(Some(_guard)) => is_leftover(path) && fs::remove_file(path).is_ok(),
        _ => false,
    }
}

/// True only if the process that made it cannot be running any more.
fn is_leftover(path: &Path) -> bool {
    let Some(owner) = owner_of(path) else {
        return false;
    };
    if owner.computer.is_empty() || owner.computer != computer_id() {
        return false;
    }
    if !is_running(owner.pid) {
        return true;
    }
    // The number can belong to another process by now.
    let said = !owner.birth.is_empty();
    match said.then(|| birth_of(owner.pid)).flatten() {
        Some(present) => present != owner.birth,
        None => times_of(path, owner.pid).is_some_and(|times| times.is_from_before_restart()),
    }
}

/// When a lock was made, the computer was started, and the process that has the
/// number of its owner now began. In units of 100 nanoseconds.
struct Times {
    made: i64,
    started: i64,
    began: i64,
}

impl Times {
    /// True if the computer was restarted since, and another process has the number.
    ///
    /// Either time alone could be wrong: clocks are set, and a virtual machine that
    /// was paused finds that hours went by. So the process also has to be younger
    /// than its lock. Both must be by a minute.
    fn is_from_before_restart(&self) -> bool {
        const MINUTE: i64 = 60 * 10_000_000;
        let made = self.made.saturating_add(MINUTE);
        made < self.started && made < self.began
    }
}

/// Only known on Windows, where the locks of the CLI do not say when it began.
#[cfg(unix)]
fn times_of(_: &Path, _: u32) -> Option<Times> {
    None
}

#[cfg(windows)]
fn times_of(path: &Path, pid: u32) -> Option<Times> {
    use std::os::windows::io::AsRawHandle;
    use std::path::{Component, Prefix};
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandleEx, FILE_BASIC_INFO,
    };
    use windows_sys::Win32::System::SystemInformation::{GetSystemTimeAsFileTime, GetTickCount64};

    // In a shared folder it is the time of another computer.
    let whole = fs::canonicalize(path).ok()?;
    let Some(Component::Prefix(drive)) = whole.components().next() else {
        return None;
    };
    if !matches!(drive.kind(), Prefix::VerbatimDisk(_) | Prefix::Disk(_)) {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let mut info: FILE_BASIC_INFO = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<FILE_BASIC_INFO>() as u32;
    let into = (&mut info as *mut FILE_BASIC_INFO).cast();
    let handle = file.as_raw_handle();
    if unsafe { GetFileInformationByHandleEx(handle, FileBasicInfo, into, size) } == 0 {
        return None;
    }
    let mut now = FILETIME_ZERO;
    let ticks = unsafe {
        GetSystemTimeAsFileTime(&mut now);
        GetTickCount64()
    };
    Some(Times {
        // Not when it was written, which is years ahead.
        made: info.ChangeTime,
        started: number(now) - i64::try_from(ticks).ok()?.checked_mul(10_000)?,
        began: number(created(pid)?),
    })
}

struct Owner {
    pid: u32,
    computer: String,
    birth: String,
}

fn owner_of(path: &Path) -> Option<Owner> {
    let text = fs::read_to_string(path).ok()?;
    let lines: Vec<&str> = text.strip_suffix('\n')?.split('\n').collect();
    let [pid, computer, birth, token] = lines[..] else {
        return None;
    };
    // As the CLI reads it: no sign, and no zero in front.
    let pid = pid
        .starts_with(|c| matches!(c, '1'..='9'))
        .then(|| pid.parse().ok())??;
    (!token.is_empty()).then(|| Owner {
        pid,
        computer: computer.into(),
        birth: birth.into(),
    })
}

fn this_process() -> String {
    static BIRTH: OnceLock<String> = OnceLock::new();
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let pid = std::process::id();
    let birth = BIRTH.get_or_init(|| birth_of(pid).unwrap_or_default());
    let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH);
    let now = now.unwrap_or_default().as_nanos();
    let count = COUNT.fetch_add(1, Ordering::Relaxed);
    format!("{pid}\n{}\n{birth}\n{pid}-{now}-{count}\n", computer_id())
}

#[cfg(unix)]
fn is_running(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return true;
    };
    let found = unsafe { libc::kill(pid, 0) } == 0;
    // Any other error means that there is one, of another user for example.
    found || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

#[cfg(windows)]
fn is_running(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            // Any other error means that there is one, of another user for example.
            return io::Error::last_os_error().raw_os_error()
                != Some(ERROR_INVALID_PARAMETER as i32);
        }
        let mut code = 0;
        let known = GetExitCodeProcess(handle, &mut code) != 0;
        CloseHandle(handle);
        !known || code == STILL_ACTIVE as u32
    }
}

/// When a process began, if the system says it. Where the CLI knows it too, both
/// have to say the same: see `birthOf` in `process-identity.ts`.
#[cfg(target_os = "linux")]
fn birth_of(pid: u32) -> Option<String> {
    let stat = fs::read(format!("/proc/{pid}/stat")).ok()?;
    let stat = String::from_utf8_lossy(&stat);
    // After the name, which can hold anything, the 20th field is the start in ticks since boot.
    let start = stat.rsplit_once(')')?.1.split_whitespace().nth(19)?;
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    Some(format!("{}/{start}", boot.trim()))
}

#[cfg(target_os = "macos")]
fn birth_of(pid: u32) -> Option<String> {
    let output = std::process::Command::new("/bin/ps")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .env_clear()
        .envs([("LC_ALL", "C"), ("TZ", "UTC")])
        .output()
        .ok()?;
    let birth = String::from_utf8(output.stdout).ok()?;
    let birth = birth.trim();
    (output.status.success() && !birth.is_empty()).then(|| birth.into())
}

#[cfg(windows)]
fn birth_of(pid: u32) -> Option<String> {
    created(pid).map(|time| format!("{}/{}", time.dwHighDateTime, time.dwLowDateTime))
}

#[cfg(windows)]
const FILETIME_ZERO: FILETIME = FILETIME {
    dwLowDateTime: 0,
    dwHighDateTime: 0,
};

#[cfg(windows)]
fn number(time: FILETIME) -> i64 {
    i64::from(time.dwHighDateTime) << 32 | i64::from(time.dwLowDateTime)
}

#[cfg(windows)]
fn created(pid: u32) -> Option<FILETIME> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut times = [FILETIME_ZERO; 4];
        let [created, exited, kernel, user] = &mut times;
        let known = GetProcessTimes(handle, created, exited, kernel, user) != 0;
        CloseHandle(handle);
        known.then_some(*created)
    }
}

/// Where a process number means the same process: see `computerId` in
/// `process-identity.ts`. Empty if the system does not say.
fn computer_id() -> &'static str {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| read_computer_id().unwrap_or_default())
}

#[cfg(target_os = "linux")]
fn read_computer_id() -> Option<String> {
    let name = fs::read_to_string("/proc/sys/kernel/hostname").ok()?;
    let machine = fs::read_to_string("/etc/machine-id").ok()?;
    let machine = Some(machine.trim()).filter(|id| !id.is_empty())?;
    let processes = fs::read_link("/proc/self/ns/pid").ok()?;
    Some(format!("{} {machine} {}", name.trim(), processes.display()))
}

#[cfg(target_os = "macos")]
fn read_computer_id() -> Option<String> {
    // Not the name: a Mac can get another one from each network.
    let output = std::process::Command::new("/usr/sbin/ioreg")
        .args(["-rd1", "-c", "IOPlatformExpertDevice"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let id = text.split_once("\"IOPlatformUUID\" = \"")?.1;
    Some(id.split_once('"')?.0.into())
}

#[cfg(windows)]
fn read_computer_id() -> Option<String> {
    std::env::var("COMPUTERNAME").ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Child, Command, Stdio};
    use std::sync::atomic::AtomicUsize;

    struct Folder(PathBuf);
    impl Folder {
        fn new(name: &str) -> Self {
            let id = std::process::id();
            let root = std::env::temp_dir().join(format!("appliance-profiles-lock-{name}-{id}"));
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }
        fn lock(&self) -> PathBuf {
            self.0.join("profiles.json.lock")
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// Runs until its input is closed.
    fn sleeper() -> Child {
        let program = if cfg!(windows) { "more.com" } else { "cat" };
        let mut command = Command::new(program);
        command.stdin(Stdio::piped()).stdout(Stdio::null());
        command.spawn().unwrap()
    }

    fn ended_process() -> u32 {
        let mut child = sleeper();
        drop(child.stdin.take());
        child.wait().unwrap();
        child.id()
    }

    fn owner(pid: u32, computer: &str, birth: &str) -> String {
        format!("{pid}\n{computer}\n{birth}\ntoken\n")
    }

    /// Whether a lock that says this is taken. It is always from long ago.
    fn is_taken(name: &str, text: &str) -> bool {
        let folder = Folder::new(name);
        let path = folder.lock();
        fs::write(&path, text).unwrap();
        let file = OpenOptions::new().write(true).open(&path).unwrap();
        file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000))
            .unwrap();
        let taken = match ProfilesLock::acquire(&path, Duration::ZERO) {
            Ok(lock) => {
                assert_eq!(fs::read_to_string(&path).unwrap(), lock.text);
                true
            }
            Err(error) => {
                assert_eq!(error.kind(), ErrorKind::WouldBlock);
                assert_eq!(fs::read_to_string(&path).unwrap(), text);
                false
            }
        };
        let left = fs::read_dir(&folder.0).unwrap().count();
        assert_eq!(left, usize::from(!taken), "nothing else is left behind");
        taken
    }

    #[test]
    fn a_process_that_ended_loses_the_lock() {
        assert!(is_taken(
            "ended",
            &owner(ended_process(), computer_id(), "")
        ));
    }

    #[test]
    fn a_process_that_runs_keeps_the_lock_whatever_its_age() {
        let mut child = sleeper();
        let birth = birth_of(child.id()).unwrap();
        assert!(!is_taken("runs", &owner(child.id(), computer_id(), &birth)));
        // Not known when it began, as in what the CLI writes on Windows.
        assert!(!is_taken("runs-2", &owner(child.id(), computer_id(), "")));
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(is_taken(
            "runs-3",
            &owner(child.id(), computer_id(), &birth)
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_process_that_is_stopped_keeps_the_lock() {
        let mut child = sleeper();
        let birth = birth_of(child.id()).unwrap();
        unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGSTOP) };
        let taken = is_taken("stopped", &owner(child.id(), computer_id(), &birth));
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(!taken);
    }

    #[test]
    fn a_number_that_another_process_has_now_does_not_keep_the_lock() {
        let me = std::process::id();
        assert!(is_taken(
            "reused",
            &owner(me, computer_id(), "another time")
        ));
    }

    #[test]
    fn a_lock_that_cannot_be_checked_is_kept() {
        let ended = ended_process();
        let whole = owner(ended, computer_id(), "");
        for (name, text) in [
            ("empty", String::new()), // Appliance 1.70 and earlier
            ("part", whole[..whole.len() - 1].into()),
            ("lines", format!("{ended}\n{}\n", computer_id())),
            ("zero", owner(0, computer_id(), "")),
            ("plus", format!("+{}", owner(ended, computer_id(), ""))),
            (
                "zero-in-front",
                format!("0{}", owner(ended, computer_id(), "")),
            ),
            ("other-computer", owner(ended, "another computer", "")),
            ("no-computer", owner(ended, "", "")),
        ] {
            assert!(!is_taken(name, &text), "{name}");
        }
    }

    #[test]
    fn who_has_it_is_said() {
        let folder = Folder::new("message");
        let _lock = ProfilesLock::acquire(&folder.lock(), Duration::ZERO).unwrap();
        let error = ProfilesLock::acquire(&folder.lock(), Duration::ZERO).unwrap_err();
        let start = format!(
            "profiles.json.lock is busy (process {});",
            std::process::id()
        );
        assert!(error.to_string().starts_with(&start), "{error}");
    }

    #[test]
    fn a_lock_is_there_with_all_it_says_from_the_start() {
        let folder = Folder::new("whole");
        let path = folder.lock();
        let text = this_process();
        create(&path, &text, |made, path| {
            assert!(!path.exists());
            assert!(owner_of(made).is_some());
            let modified = fs::metadata(made)?.modified()?;
            assert!(
                modified.elapsed().is_err(),
                "it looks new to versions before"
            );
            fs::hard_link(made, path)
        })
        .unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 1);
        // Another one was faster.
        let error = create(&path, &this_process(), |made, path| {
            fs::hard_link(made, path)
        })
        .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 1);
    }

    #[test]
    fn what_a_try_left_behind_does_not_stop_the_next_one() {
        let folder = Folder::new("left-behind");
        let path = folder.lock();
        let text = this_process();
        let error = create(&path, &text, |made, _| {
            // This cannot be removed as a file can.
            fs::remove_file(made)?;
            fs::create_dir(made)?;
            Err(ErrorKind::AlreadyExists.into())
        })
        .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::AlreadyExists);
        assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 1, "it is there");
        create(&path, &text, |made, path| fs::hard_link(made, path)).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
    }

    /// As on Windows while another program has a lock open that was deleted.
    #[test]
    fn a_name_that_is_taken_by_a_file_that_is_not_shown_is_waited_for_and_not_for_ever() {
        let folder = Folder::new("not-shown");
        let path = folder.lock();
        let tries = AtomicUsize::new(0);
        let taken = |_: &Path, _: &Path| {
            assert!(
                tries.fetch_add(1, Ordering::SeqCst) < 100,
                "it does not pause"
            );
            Err(ErrorKind::AlreadyExists.into())
        };
        let began = Instant::now();
        let error = ProfilesLock::acquire_by(&path, Duration::from_millis(200), taken).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::WouldBlock);
        assert!(began.elapsed() >= Duration::from_millis(200));
        assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 0);
        // It is gone at the third try.
        tries.store(0, Ordering::SeqCst);
        let gone = |made: &Path, path: &Path| match tries.fetch_add(1, Ordering::SeqCst) {
            0 | 1 => Err(ErrorKind::AlreadyExists.into()),
            _ => fs::hard_link(made, path),
        };
        ProfilesLock::acquire_by(&path, Duration::from_secs(20), gone).unwrap();
        assert_eq!(tries.into_inner(), 3);
    }

    /// The same with a real one. What Windows says of it is not in our hands.
    #[cfg(windows)]
    #[test]
    fn a_deleted_lock_that_another_program_has_open_is_waited_for_and_not_for_ever() {
        use std::os::windows::fs::OpenOptionsExt as _;
        const DELETE: u32 = 0x0001_0000;
        const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;
        let folder = Folder::new("deleted-and-open");
        let path = folder.lock();
        fs::write(&path, this_process()).unwrap();
        let open = fs::File::open(&path).unwrap();
        drop(
            OpenOptions::new()
                .access_mode(DELETE)
                .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
                .open(&path)
                .unwrap(),
        );
        let (tell, told) = std::sync::mpsc::channel();
        let wanted = path.clone();
        std::thread::spawn(move || {
            tell.send(ProfilesLock::acquire(&wanted, Duration::from_millis(200)))
        });
        let first = told
            .recv_timeout(Duration::from_secs(20))
            .expect("it waits for ever");
        println!("while it is open: {first:?}");
        drop(first);
        drop(open);
        ProfilesLock::acquire(&path, Duration::from_secs(20)).unwrap();
    }

    #[test]
    fn a_drive_without_links_has_locks_too() {
        let folder = Folder::new("no-links");
        let path = folder.lock();
        let text = this_process();
        let refuse = |_: &Path, _: &Path| Err(ErrorKind::Unsupported.into());
        create(&path, &text, refuse).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        let error = create(&path, &this_process(), refuse).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 1);
    }

    #[test]
    fn only_one_removes_a_leftover_and_only_one_gets_the_lock() {
        let folder = Folder::new("many");
        let path = folder.lock();
        let guard = folder.0.join("profiles.json.lock.r");
        let left = owner(ended_process(), computer_id(), "");

        // While another process is at it.
        fs::write(&path, &left).unwrap();
        fs::write(&guard, this_process()).unwrap();
        assert!(ProfilesLock::acquire(&path, Duration::ZERO).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), left);

        // And after that one crashed.
        fs::write(&guard, &left).unwrap();
        let inside = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    for _ in 0..5 {
                        let lock = ProfilesLock::acquire(&path, Duration::from_secs(60)).unwrap();
                        assert_eq!(inside.fetch_add(1, Ordering::SeqCst), 0);
                        std::thread::sleep(Duration::from_millis(1));
                        inside.fetch_sub(1, Ordering::SeqCst);
                        // As if it crashed.
                        fs::write(&path, &left).unwrap();
                        drop(lock);
                    }
                });
            }
        });
        assert_eq!(fs::read_to_string(&path).unwrap(), left);
        assert!(!guard.exists());
    }

    /// The second look, once nobody else removes a leftover, is what this needs.
    /// The guard is a pipe here: whoever looks at it waits until this writes.
    #[cfg(unix)]
    #[test]
    fn a_lock_that_is_new_since_the_first_look_is_kept() {
        use std::io::Write as _;
        let folder = Folder::new("second-look");
        let path = folder.lock();
        let guard = folder.0.join("profiles.json.lock.r");
        let left = owner(ended_process(), computer_id(), "");
        fs::write(&path, &left).unwrap();
        assert!(Command::new("mkfifo")
            .arg(&guard)
            .status()
            .unwrap()
            .success());
        std::thread::scope(|scope| {
            let taker = scope.spawn(|| ProfilesLock::acquire(&path, Duration::ZERO));
            // It opens once the other one has looked at the lock, and reads the guard.
            let mut pipe = loop {
                use std::os::unix::fs::OpenOptionsExt as _;
                let mut options = OpenOptions::new();
                match options
                    .write(true)
                    .custom_flags(libc::O_NONBLOCK)
                    .open(&guard)
                {
                    Ok(pipe) => break pipe,
                    Err(_) => assert!(!taker.is_finished(), "it did not look at the guard"),
                }
                std::thread::sleep(Duration::from_millis(1));
            };
            let live = this_process();
            fs::write(&path, &live).unwrap();
            pipe.write_all(left.as_bytes()).unwrap();
            drop(pipe);
            // The guard is a leftover too, and is looked at twice in the same way.
            let second = folder.0.join("profiles.json.lock.r.r");
            while !second.exists() && !taker.is_finished() {
                std::thread::sleep(Duration::from_millis(1));
            }
            fs::write(&guard, &left).unwrap();
            assert!(taker.join().unwrap().is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), live);
        });
        assert_eq!(
            fs::read_dir(&folder.0).unwrap().count(),
            1,
            "it got the guard, and let go of it"
        );
    }

    #[test]
    fn what_a_program_wrote_before_it_ended_is_removed_and_nothing_else() {
        let folder = Folder::new("written");
        let left = owner(ended_process(), computer_id(), "");
        let uuid = "0b9c4d1e-0f7a-4c55-9d1b-6a1f0e2d3c4b";
        let gone = [
            format!("lock.{uuid}"),
            "lock.12-34-5-6".into(),
            format!("lock.r.r.{uuid}"),
        ];
        let other = [
            format!("lock.{uuid}.tmp"),
            format!("lock2.{uuid}"),
            "lock.old".into(),
            "lock.12-34".into(),
        ];
        for name in gone.iter().chain(&other) {
            fs::write(folder.0.join(name), &left).unwrap();
        }
        // One of a process that runs, and one that does not say whose it is.
        let runs = "lock.12-34-5-7";
        fs::write(folder.0.join(runs), this_process()).unwrap();
        let empty = "lock.12-34-5-8";
        fs::write(folder.0.join(empty), "").unwrap();

        let names = || -> Vec<String> {
            let all = fs::read_dir(&folder.0).unwrap().flatten();
            let mut names: Vec<_> = all.map(|e| e.file_name().into_string().unwrap()).collect();
            names.sort();
            names
        };
        let mut kept: Vec<String> = other.to_vec();
        kept.extend([runs.into(), empty.into()]);
        kept.sort();
        drop(ProfilesLock::acquire(&folder.0.join("lock"), Duration::ZERO).unwrap());
        assert_eq!(names(), kept);
    }

    #[test]
    fn only_a_restart_and_a_younger_process_show_that_a_lock_is_left_over() {
        const HOUR: i64 = 3600 * 10_000_000;
        let is = |made, started, began| {
            let times = Times {
                made,
                started,
                began,
            };
            times.is_from_before_restart()
        };
        assert!(is(HOUR, 2 * HOUR, 3 * HOUR));
        assert!(!is(3 * HOUR, HOUR, 2 * HOUR), "no restart since");
        // The clock was set ahead, or a virtual machine was paused.
        assert!(!is(3 * HOUR, 4 * HOUR, 2 * HOUR), "its process is older");
        // The clock was set back after the process began.
        assert!(!is(2 * HOUR, HOUR, 3 * HOUR), "no restart since");
        assert!(!is(HOUR, HOUR + 1, HOUR + 1), "too close to say");
    }

    #[cfg(windows)]
    #[test]
    fn windows_says_when_a_lock_was_made_and_the_computer_started() {
        let folder = Folder::new("times");
        let path = folder.lock();
        write(&path, &this_process()).unwrap();
        let mut now = FILETIME_ZERO;
        unsafe {
            windows_sys::Win32::System::SystemInformation::GetSystemTimeAsFileTime(&mut now);
        }
        let Times {
            made,
            started,
            began,
        } = times_of(&path, std::process::id()).unwrap();
        assert!(started < began && began < made, "{started} {began} {made}");
        assert!((number(now) - made).abs() < 60 * 10_000_000);
        assert!(times_of(
            Path::new(r"\\localhost\C$\Windows\win.ini"),
            std::process::id()
        )
        .is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_process_of_another_user_keeps_the_lock() {
        // The first process: a signal to it is refused, which is not the same as nobody there.
        assert!(!is_taken("other-user", &owner(1, computer_id(), "")));
    }

    #[test]
    fn a_lock_that_is_not_ours_any_more_stays() {
        let folder = Folder::new("release");
        let lock = ProfilesLock::acquire(&folder.lock(), Duration::ZERO).unwrap();
        fs::write(folder.lock(), "of another process").unwrap();
        drop(lock);
        assert!(folder.lock().exists());
    }

    /// If they differed, one would take the lock from the other while it runs.
    #[test]
    fn the_cli_says_the_same_of_a_process() {
        let me = std::process::id();
        let file = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../cli/src/utils/process-identity.ts"
        );
        let script = format!(
            "const {{ birthOf, computerId }} = await import(require('node:url').pathToFileURL({file:?}));
             process.stdout.write(`${{computerId() ?? ''}}\\n${{birthOf({me}) ?? ''}}`);"
        );
        let output = Command::new("node")
            .args(["--input-type=commonjs", "-e"])
            .arg(format!("(async () => {{ {script} }})()"))
            .output()
            .expect("needs Node");
        let said = String::from_utf8(output.stdout).unwrap();
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{error}");
        let (computer, birth) = said.split_once('\n').unwrap();
        assert_eq!(computer, computer_id());
        assert!(!computer.is_empty());
        if cfg!(windows) {
            assert_eq!(birth, "", "it does not know");
        } else {
            assert_eq!(Some(birth), birth_of(me).as_deref());
        }
    }
}
