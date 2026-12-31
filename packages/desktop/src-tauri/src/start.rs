//! Whether this Mac app may start. Only one desktop app of Appliance is open at
//! a time, and the one that opens has the lock `~/.appliance/desktop.lock` until
//! it ends. The app inside a package (the feature `inside`) gets the lock from
//! the program that starts it, and starts in no other way.
//!
//! This comes before anything else, so it asks the system who and where it is,
//! and not the environment.

use std::ffi::{CStr, CString, OsStr};
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

const LOCK: &CStr = c"desktop.lock";

/// The user's home folder, from the user database.
pub fn home() -> io::Result<PathBuf> {
    let mut buffer = vec![0; 16 * 1024];
    let mut user: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found = std::ptr::null_mut();
    let failed = unsafe {
        libc::getpwuid_r(
            libc::getuid(),
            &mut user,
            buffer.as_mut_ptr(),
            buffer.len(),
            &mut found,
        )
    };
    if failed != 0 {
        return Err(io::Error::from_raw_os_error(failed));
    }
    if found.is_null() || user.pw_dir.is_null() {
        return Err(io::ErrorKind::NotFound.into());
    }
    let home = unsafe { CStr::from_ptr(user.pw_dir) };
    Ok(OsStr::from_bytes(home.to_bytes()).into())
}

/// The program that runs as this process, with all links resolved.
#[cfg(any(feature = "inside", test))]
fn program(pid: libc::pid_t) -> io::Result<PathBuf> {
    let mut path = vec![0u8; 4 * libc::PATH_MAX as usize];
    let length = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    if length <= 0 {
        return Err(io::Error::last_os_error());
    }
    path.truncate(length as usize);
    PathBuf::from(std::ffi::OsString::from_vec(path)).canonicalize()
}

/// Opens without following a link in the last place, and never waits for a pipe.
pub fn open(folder: RawFd, name: &CStr, flags: libc::c_int) -> io::Result<File> {
    let flags = flags | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
    match unsafe { libc::openat(folder, name.as_ptr(), flags, 0o600) } {
        -1 => Err(io::Error::last_os_error()),
        fd => Ok(unsafe { File::from_raw_fd(fd) }),
    }
}

fn refused(why: &str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, why)
}

/// `~/.appliance`, or where a link of that name leads. Nobody else may change what is in it.
pub fn folder(home: &Path) -> io::Result<File> {
    let path = home.join(".appliance").canonicalize()?;
    let path = CString::new(path.into_os_string().into_vec())?;
    let folder = open(libc::AT_FDCWD, &path, libc::O_RDONLY | libc::O_DIRECTORY)?;
    let about = folder.metadata()?;
    if about.uid() != unsafe { libc::getuid() } {
        return Err(refused("the folder belongs to another user"));
    }
    if about.mode() & 0o022 != 0 {
        return Err(refused("other users may change the folder"));
    }
    Ok(folder)
}

pub fn own_file(folder: &File, name: &CStr, flags: libc::c_int) -> io::Result<File> {
    let file = open(folder.as_raw_fd(), name, flags)?;
    let about = file.metadata()?;
    if !about.is_file() || about.uid() != unsafe { libc::getuid() } {
        return Err(refused("not an ordinary file of this user"));
    }
    Ok(file)
}

/// Takes the lock without waiting. It is free again when nothing has the file open.
fn lock(file: &File) -> io::Result<()> {
    match unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

/// Keeps the lock until this process ends. No program that it starts gets it.
fn keep(lock: File) {
    std::mem::forget(lock);
}

/// The app inside a package: the program of the package starts it, and hands it the lock.
#[cfg(any(feature = "inside", test))]
#[cfg_attr(not(feature = "inside"), allow(dead_code))]
mod inside {
    use super::*;
    use std::ffi::OsString;
    use std::io::Read;

    /// Where the package has this app, and where it has the program that starts it.
    const OWN: &str = "/Contents/Helpers/Appliance.app/Contents/MacOS/appliance-desktop";
    const STARTER: &str = "Contents/MacOS/appliance-desktop";
    /// check-inside.mjs looks for this in the program.
    const ONLY_INSIDE: &str = "This app starts only as part of its package";
    /// The descriptor with the lock.
    const HANDED: RawFd = 3;

    #[derive(Debug, PartialEq)]
    pub enum Stop {
        /// Open the package instead: it starts what the user chose.
        OpenPackage(PathBuf),
        /// The package started this app, which the user did not choose.
        NotChosen,
        End(String),
    }

    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Choice {
        version: u8,
        desktop: String,
    }

    pub fn check() {
        let allowed = home()
            .map_err(|error| Stop::End(error.to_string()))
            .and_then(|home| {
                let lock = may_start(&home, HANDED, needs_no_choice(version()))?;
                Ok((home, lock))
            });
        match allowed {
            Ok((home, lock)) => {
                keep(lock);
                clear_environment(&home);
            }
            Err(stop) => {
                eprintln!("{ONLY_INSIDE}: {stop:?}");
                if let Stop::OpenPackage(package) = &stop {
                    // An absolute path, so it is never taken for an option.
                    let _ = std::process::Command::new("/usr/bin/open")
                        .arg(package)
                        .env_clear()
                        .status();
                }
                std::process::exit(status(&stop));
            }
        }
    }

    /// The program that starts this app takes 83 as: do not start it again.
    pub fn status(stop: &Stop) -> i32 {
        match stop {
            Stop::NotChosen => 83,
            Stop::OpenPackage(_) | Stop::End(_) => 1,
        }
    }

    /// Without the file, this does nothing, and `handed_lock` says so.
    pub fn close_in_programs(fd: RawFd) {
        unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
    }

    /// The package around this app, if the app is where a package has it.
    pub fn package(own: &Path) -> Option<PathBuf> {
        let package = own.as_os_str().as_bytes().strip_suffix(OWN.as_bytes())?;
        let package = Path::new(OsStr::from_bytes(package));
        (package.is_absolute() && package.extension() == Some(OsStr::new("app")))
            .then(|| package.to_owned())
    }

    fn own_package() -> Result<PathBuf, String> {
        let own = program(unsafe { libc::getpid() }).map_err(|error| error.to_string())?;
        package(&own).ok_or("it is not in one".into())
    }

    /// A parent that has just ended is the system's first program by now.
    fn started_by(package: &Path) -> bool {
        program(unsafe { libc::getppid() }).is_ok_and(|parent| parent == package.join(STARTER))
    }

    /// Tells the program that started this app that the user wants the other one.
    pub fn ask_starter() -> Result<(), String> {
        if !started_by(&own_package()?) {
            return Err("the package did not start this app".into());
        }
        // Asked for again: if it has ended by now, this reaches the system's first
        // program, which does not take it.
        match unsafe { libc::kill(libc::getppid(), libc::SIGUSR2) } {
            0 => Ok(()),
            _ => Err(io::Error::last_os_error().to_string()),
        }
    }

    pub fn other_desktop_runs_here() -> bool {
        !needs_no_choice(version())
    }

    pub fn may_start(home: &Path, handed: RawFd, any_choice: bool) -> Result<File, Stop> {
        // Before anything can start a program.
        close_in_programs(handed);
        let end = |error: io::Error| Stop::End(error.to_string());
        let package = own_package().map_err(Stop::End)?;
        let open_package = || Stop::OpenPackage(package.clone());

        if !started_by(&package) {
            return Err(open_package());
        }
        if !any_choice && !folder(home).is_ok_and(|folder| is_chosen(&folder)) {
            return Err(Stop::NotChosen);
        }
        handed_lock(&folder(home).map_err(end)?, handed).map_err(end)
    }

    /// Whether the user chose this app. A file with anything unknown in it says nothing.
    pub fn is_chosen(folder: &File) -> bool {
        const MOST: u64 = 4096;
        let read = || -> io::Result<Choice> {
            let file = own_file(folder, c"desktop-choice.json", libc::O_RDONLY)?;
            let mut text = Vec::new();
            file.take(MOST + 1).read_to_end(&mut text)?;
            if text.len() as u64 > MOST {
                return Err(refused("too long"));
            }
            // Read as well otherwise: an array of the values, and words written with escapes.
            if !text.trim_ascii_start().starts_with(b"{") || text.contains(&b'\\') {
                return Err(refused("written in another way"));
            }
            Ok(serde_json::from_slice(&text)?)
        };
        read().is_ok_and(|choice| choice.version == 1 && choice.desktop == "classic")
    }

    /// Any program can hand over any file, so this looks whether it is the lock.
    pub fn handed_lock(folder: &File, handed: RawFd) -> io::Result<File> {
        let mut named: libc::stat = unsafe { std::mem::zeroed() };
        let mut given: libc::stat = unsafe { std::mem::zeroed() };
        let flags = libc::AT_SYMLINK_NOFOLLOW;
        if unsafe { libc::fstatat(folder.as_raw_fd(), LOCK.as_ptr(), &mut named, flags) } == -1
            || unsafe { libc::fstat(handed, &mut given) } == -1
        {
            return Err(io::Error::last_os_error());
        }
        if named.st_mode & libc::S_IFMT != libc::S_IFREG
            || named.st_uid != unsafe { libc::getuid() }
            || (named.st_dev, named.st_ino) != (given.st_dev, given.st_ino)
        {
            return Err(refused("the file it got is not the lock"));
        }
        let file = unsafe { File::from_raw_fd(handed) };
        lock(&file)?;
        Ok(file)
    }

    /// Before macOS 13.5 this is the only desktop app of the package.
    pub fn needs_no_choice(version: Option<(u32, u32)>) -> bool {
        version.is_some_and(|version| version < (13, 5))
    }

    pub fn version() -> Option<(u32, u32)> {
        let mut text = [0u8; 32];
        let mut length = text.len();
        let failed = unsafe {
            libc::sysctlbyname(
                c"kern.osproductversion".as_ptr(),
                text.as_mut_ptr().cast(),
                &mut length,
                std::ptr::null_mut(),
                0,
            )
        };
        let text = CStr::from_bytes_until_nul(&text).ok()?.to_str().ok()?;
        let mut parts = text.split('.').map(|part| part.parse().ok());
        (failed == 0).then_some(())?;
        Some((parts.next()??, parts.next().unwrap_or(Some(0))?))
    }

    /// Leaves only what the app and the programs that it starts need.
    pub fn clear_environment(home: &Path) {
        const NAMES: [&str; 7] = [
            "USER",
            "LOGNAME",
            "SHELL",
            "TMPDIR",
            "LANG",
            "SSH_AUTH_SOCK",
            "__CF_USER_TEXT_ENCODING",
        ];
        let known = |name: &OsStr| {
            NAMES.iter().any(|known| name == *known) || name.as_bytes().starts_with(b"LC_")
        };
        let kept: Vec<_> = std::env::vars_os()
            .filter(|(name, _)| known(name))
            .collect();
        let mut path =
            OsString::from("/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin:");
        path.push(home.join(".local/bin"));
        // Safety: nothing else runs yet. A new list, and not one name after the
        // other, as an entry may be there twice or have no proper name.
        unsafe {
            *libc::_NSGetEnviron() = Box::leak(Box::new([std::ptr::null_mut()])).as_mut_ptr();
            for (name, value) in kept {
                std::env::set_var(name, value);
            }
            std::env::set_var("HOME", home);
            std::env::set_var("PATH", path);
        }
    }
}

/// The app by itself: it takes the lock, or says why it does not start.
#[cfg(any(not(feature = "inside"), test))]
#[cfg_attr(feature = "inside", allow(dead_code))]
mod alone {
    use super::*;
    use std::time::{Duration, Instant};

    pub fn check() {
        // A build from the source may run beside the installed app.
        if cfg!(debug_assertions) {
            return;
        }
        // After an update the old app starts the new one, and ends right after that.
        let started_by_app = unsafe { libc::getppid() } != 1;
        let patience = Duration::from_secs(if started_by_app { 5 } else { 0 });
        match home().and_then(|home| take_lock(&home, patience)) {
            Ok(lock) => keep(lock),
            Err(error) if cannot_be_made(&error) => {
                eprintln!("warn: starting without ~/.appliance/desktop.lock: {error}");
            }
            Err(error) => {
                super::window::refuse(error);
                std::process::exit(1);
            }
        }
    }

    /// The computer has no place for the lock, so nobody can have it.
    pub fn cannot_be_made(error: &io::Error) -> bool {
        matches!(
            error.raw_os_error(),
            Some(libc::ENOSPC | libc::EDQUOT | libc::EROFS)
        )
    }

    /// The error is `WouldBlock` when another desktop app of Appliance is open.
    pub fn take_lock(home: &Path, patience: Duration) -> io::Result<File> {
        use std::os::unix::fs::DirBuilderExt;
        let mut new_folder = std::fs::DirBuilder::new();
        match new_folder.mode(0o700).create(home.join(".appliance")) {
            Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
            _ => {}
        }
        let file = own_file(&folder(home)?, LOCK, libc::O_RDONLY | libc::O_CREAT)?;
        let asked = Instant::now();
        loop {
            match lock(&file) {
                Err(error)
                    if error.kind() == io::ErrorKind::WouldBlock && asked.elapsed() < patience =>
                {
                    std::thread::sleep(Duration::from_millis(50));
                }
                result => return result.map(|()| file),
            }
        }
    }
}

/// What the user sees when the app does not start.
#[cfg(any(not(feature = "inside"), test))]
#[cfg_attr(feature = "inside", allow(dead_code))]
mod window {
    use super::*;
    use objc2::rc::Retained;
    use objc2::{sel, MainThreadMarker};
    use objc2_app_kit::{
        NSAlert, NSApplication, NSApplicationActivationOptions, NSApplicationActivationPolicy,
        NSRunningApplication, NSWorkspace,
    };
    use objc2_foundation::{NSObjectProtocol, NSString};

    pub fn refuse(error: io::Error) {
        let Some(main) = MainThreadMarker::new() else {
            return;
        };
        let already = error.kind() == io::ErrorKind::WouldBlock;
        let app = NSApplication::sharedApplication(main);
        let alert = NSAlert::new(main);
        let (title, text) = if already {
            (
                "Appliance is already open",
                "Only one of Appliance and Appliance Classic can be open at a time.".to_string(),
            )
        } else {
            (
                "Appliance can’t open",
                format!(
                    "It can’t use the file desktop.lock in the folder .appliance of your home \
                     folder. Both must belong to you, and only you may change them.\n\n{error}"
                ),
            )
        };
        alert.setMessageText(&NSString::from_str(title));
        alert.setInformativeText(&NSString::from_str(&text));
        #[allow(deprecated)]
        app.activateIgnoringOtherApps(true);
        alert.runModal();
        if let Some(open) = already.then(open_app).flatten() {
            // From macOS 14 on, the app in front has to let another one there.
            if app.respondsToSelector(sel!(yieldActivationToApplication:)) {
                app.yieldActivationToApplication(&open);
            }
            open.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows);
        }
    }

    /// The app that has the lock: found by its process, as more than one app on
    /// this computer can have the same identifier.
    fn open_app() -> Option<Retained<NSRunningApplication>> {
        let lock = home().ok()?.join(".appliance/desktop.lock");
        let lock = lock.symlink_metadata().ok()?;
        NSWorkspace::sharedWorkspace()
            .runningApplications()
            .iter()
            .filter(|app| {
                let id = app.bundleIdentifier().map(|id| id.to_string());
                matches!(
                    id.as_deref(),
                    Some("sh.appliance.desktop" | "sh.appliance.app")
                ) && has_open(app.processIdentifier(), lock.dev(), lock.ino())
            })
            // Its starter has the lock too, but no window.
            .max_by_key(|app| app.activationPolicy() == NSApplicationActivationPolicy::Regular)
    }

    #[repr(C)]
    struct OpenFile {
        flags: u32,
        status: u32,
        offset: i64,
        kind: i32,
        guard: u32,
        file: libc::vnode_info,
    }

    /// Whether this process has this file open.
    pub fn has_open(pid: libc::pid_t, dev: u64, ino: u64) -> bool {
        const ONE: usize = std::mem::size_of::<libc::proc_fdinfo>();
        const FILE_OF_DESCRIPTOR: libc::c_int = 1;
        let list = |buffer: *mut libc::c_void, size: usize| unsafe {
            libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, buffer, size as libc::c_int)
        };
        // With room for some that are opened in between.
        let most = list(std::ptr::null_mut(), 0).max(0) as usize / ONE + 32;
        let mut all: Vec<libc::proc_fdinfo> = Vec::with_capacity(most);
        let length = list(all.as_mut_ptr().cast(), most * ONE).max(0) as usize / ONE;
        unsafe { all.set_len(length.min(most)) };
        all.iter()
            .filter(|one| one.proc_fdtype == libc::PROX_FDTYPE_VNODE as u32)
            .any(|one| {
                let mut about: OpenFile = unsafe { std::mem::zeroed() };
                let size = std::mem::size_of::<OpenFile>() as libc::c_int;
                let got = unsafe {
                    libc::proc_pidfdinfo(
                        pid,
                        one.proc_fd,
                        FILE_OF_DESCRIPTOR,
                        (&raw mut about).cast(),
                        size,
                    )
                };
                let stat = &about.file.vi_stat;
                got == size && u64::from(stat.vst_dev) == dev && stat.vst_ino == ino
            })
    }
}

#[cfg(feature = "inside")]
pub use inside::check;
#[cfg(any(feature = "inside", test))]
pub use inside::{ask_starter, other_desktop_runs_here};

#[cfg(not(feature = "inside"))]
pub use alone::check;

#[cfg(test)]
#[path = "start_tests.rs"]
mod tests;
