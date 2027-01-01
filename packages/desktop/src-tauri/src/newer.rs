//! Whether there is a newer Appliance to download, for the app inside a package.
//! It has no updater, so it only says so, and opens the download page.
//!
//! The new desktop does the same, in packages/shell/src/newer.ts: it asks the same
//! address, and keeps the answer in the same file. Only one of the two is open at a
//! time, and together they ask once a day, and when a person wants to know now.

use crate::start;
use crate::switch::main_window;
use std::collections::BTreeMap;
use std::ffi::{CStr, CString};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The only two addresses there are. What the first one answers never adds one.
const VERSION: &str = "https://www.appliance.sh/desktop/version.json";
const DOWNLOAD: &str = "https://www.appliance.sh/download";

const FILE: &CStr = c"shell-version.json";
const LARGEST: u64 = 1024;
const HOUR: Duration = Duration::from_secs(60 * 60);
const DAY: u64 = 24 * 60 * 60 * 1000;

/// Three plain numbers, so that 1.10.0 is newer than 1.9.0. Nothing else is a version.
fn numbers(text: &str) -> Option<[u32; 3]> {
    let number = |part: &str| {
        let plain = part.bytes().all(|byte| byte.is_ascii_digit());
        let short = (1..=6).contains(&part.len()) && (part == "0" || !part.starts_with('0'));
        (plain && short).then(|| part.parse().ok())?
    };
    let mut parts = text.split('.');
    let all = [
        number(parts.next()?)?,
        number(parts.next()?)?,
        number(parts.next()?)?,
    ];
    parts.next().is_none().then_some(all)
}

fn is_newer(one: &str, than: &str) -> bool {
    matches!((numbers(one), numbers(than)), (Some(one), Some(than)) if one > than)
}

fn quoted(text: &str) -> Option<&str> {
    let version = text.strip_prefix('"')?.strip_suffix('"')?;
    numbers(version).map(|_| version)
}

/// The version in an answer of the website. A further field makes it count for nothing.
fn version_in(answer: &str) -> Option<&str> {
    let field = answer.trim_ascii().strip_prefix('{')?.strip_suffix('}')?;
    let value = field.trim_ascii().strip_prefix("\"version\"")?;
    quoted(value.trim_ascii_start().strip_prefix(':')?.trim_ascii())
}

#[derive(Clone, Debug, PartialEq)]
struct Known {
    /// In milliseconds.
    looked_at: u64,
    newest: Option<String>,
}

/// What was written down, if it is just as the two desktops write it.
fn known_in(text: &str) -> Option<Known> {
    let text = text.strip_prefix("{\"version\":1,\"lookedAt\":")?;
    let (at, newest) = text.strip_suffix("}\n")?.split_once(",\"newest\":")?;
    let plain = (1..=15).contains(&at.len()) && at.bytes().all(|byte| byte.is_ascii_digit());
    Some(Known {
        looked_at: plain.then(|| at.parse().ok())??,
        newest: match newest {
            "null" => None,
            version => Some(quoted(version)?.into()),
        },
    })
}

/// Which of the two counts: `other`, unless its look began before that of `one`. So a slow
/// answer never takes the place of a later one, but a later one that is lower does. A time
/// that is still to come is from a clock that was wrong.
fn is_later(one: &Known, other: &Known, now: u64) -> bool {
    let began = |is: &Known| (is.looked_at <= now).then_some(is.looked_at);
    began(one) <= began(other)
}

/// What was written down, or nothing: also if it was not by the two desktops. An error if
/// it can't be read, as nobody knows then.
fn read(home: &Path) -> io::Result<Option<Known>> {
    let nothing = |error: &io::Error| {
        let no_file = [libc::ENOENT, libc::ENOTDIR, libc::ELOOP];
        error
            .raw_os_error()
            .is_some_and(|code| no_file.contains(&code))
    };
    let folder = match start::folder(home) {
        Err(error) if nothing(&error) => return Ok(None),
        folder => folder?,
    };
    let file = match start::own_file(&folder, FILE, libc::O_RDONLY) {
        // Without a code of the system it is there, and is not a file of this user.
        Err(error) if nothing(&error) || error.raw_os_error().is_none() => return Ok(None),
        file => file?,
    };
    let mut text = Vec::new();
    file.take(LARGEST + 1).read_to_end(&mut text)?;
    let text = String::from_utf8(text).unwrap_or_default();
    Ok(known_in(&text).filter(|_| text.len() as u64 <= LARGEST))
}

/// What this app knows, for as long as it runs. Only tests have more than one home.
static MINE: Mutex<BTreeMap<PathBuf, Known>> = Mutex::new(BTreeMap::new());

fn all_mine() -> MutexGuard<'static, BTreeMap<PathBuf, Known>> {
    MINE.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What is known now that the file says this: that, or what this app knows of a later look.
fn learn(home: &Path, file: Option<Known>, now: u64) -> Option<Known> {
    let mut all = all_mine();
    if let Some(file) = file {
        if all.get(home).is_none_or(|mine| is_later(mine, &file, now)) {
            all.insert(home.into(), file);
        }
    }
    all.get(home).cloned()
}

/// Always a new file, which then takes the name.
fn write(home: &Path, known: &Known) -> io::Result<()> {
    let folder = start::folder(home)?;
    let fd = folder.as_raw_fd();
    let made = format!("{}.{}", FILE.to_string_lossy(), std::process::id());
    let made = CString::new(made)?;
    unsafe { libc::unlinkat(fd, made.as_ptr(), 0) };
    let flags = libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL;
    let mut file = start::open(fd, &made, flags)?;
    let newest = serde_json::to_string(&known.newest)?;
    let looked_at = known.looked_at;
    let written = writeln!(
        file,
        "{{\"version\":1,\"lookedAt\":{looked_at},\"newest\":{newest}}}"
    )
    .and_then(|()| file.sync_all())
    .and_then(
        |()| match unsafe { libc::renameat(fd, made.as_ptr(), fd, FILE.as_ptr()) } {
            0 => Ok(()),
            _ => Err(io::Error::last_os_error()),
        },
    );
    if written.is_err() {
        unsafe { libc::unlinkat(fd, made.as_ptr(), 0) };
    }
    written
}

/// One request, which says no more than our own version. Another address is not followed.
fn ask(address: &str, own: &str) -> Option<String> {
    let client = reqwest::blocking::Client::builder()
        .user_agent(format!("Appliance/{own}"))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;
    let answer = client.get(address).send().ok()?;
    if answer.status() != reqwest::StatusCode::OK {
        return None;
    }
    let mut text = String::new();
    answer
        .take(LARGEST + 1)
        .read_to_string(&mut text)
        .ok()
        .filter(|length| *length as u64 <= LARGEST)?;
    version_in(&text).map(String::from)
}

/// One look at a time in this app.
static LOOKING: Mutex<()> = Mutex::new(());

/// Looks, unless that was done in the last 24 hours, or now if a person `asked` for it. For
/// the look of the day the time is written down before, so that a failure or a restart does
/// not make it look again, and where it can't be, it does not look. One of a person that
/// fails leaves nothing behind.
///
/// Returns whether there was an answer.
fn look(
    home: &Path,
    now: impl Fn() -> u64,
    asked: bool,
    ask: impl FnOnce() -> Option<String>,
) -> bool {
    let _one = LOOKING.lock().unwrap_or_else(PoisonError::into_inner);
    let looked_at = now();
    let before = read(home).and_then(|file| {
        // A time that is still to come is from a clock that was wrong.
        let since = file
            .as_ref()
            .and_then(|file| looked_at.checked_sub(file.looked_at));
        let newest = learn(home, file, looked_at).and_then(|known| known.newest);
        if asked {
            return Ok(true);
        }
        if since.is_some_and(|since| since < DAY) {
            return Ok(false);
        }
        write(home, &Known { looked_at, newest }).map(|()| true)
    });
    if !before.unwrap_or(asked) {
        return false;
    }
    let Some(newest) = ask() else {
        return false;
    };
    let found = Known {
        looked_at,
        newest: Some(newest),
    };
    // Right before it is written, as the new desktop may have found something. That goes for
    // the file and for here.
    let file = read(home);
    let can_write = file.is_ok();
    let known = learn(home, file.ok().flatten(), now());
    if known.is_none_or(|known| is_later(&known, &found, now())) {
        all_mine().insert(home.into(), found.clone());
        if can_write {
            // Where that fails, this app knows it.
            let _ = write(home, &found);
        }
    }
    true
}

fn now() -> u64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |since| since.as_millis() as u64)
}

/// For as long as the app is open. A computer that sleeps is late by an hour at most.
/// Nothing is said of a look that failed: it looks again tomorrow.
pub fn look_each_day(own: String) {
    std::thread::spawn(move || loop {
        if let Ok(home) = start::home() {
            look(&home, now, false, || ask(VERSION, &own));
        }
        std::thread::sleep(HOUR);
    });
}

/// What can't be read takes nothing away that is known.
fn newer_than(own: &str, home: &Path) -> Option<String> {
    let known = learn(home, read(home).ok().flatten(), now())?;
    known.newest.filter(|newest| is_newer(newest, own))
}

fn own<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) -> String {
    use tauri::Manager;
    window.package_info().version.to_string()
}

/// The version that can be downloaded, if it is newer than this one.
#[tauri::command]
pub fn newer_version<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
) -> Result<Option<String>, String> {
    main_window(&window)?;
    let home = start::home().map_err(|error| error.to_string())?;
    Ok(newer_than(&own(&window), &home))
}

/// It waits for the website, so it has a thread of its own: those that answer the window may
/// not be held up. Without an answer it is an error, as nobody knows then.
async fn look_now(
    home: PathBuf,
    own: String,
    ask: impl FnOnce() -> Option<String> + Send + 'static,
) -> Result<Option<String>, String> {
    let looked = tauri::async_runtime::spawn_blocking(move || {
        look(&home, now, true, ask).then(|| newer_than(&own, &home))
    });
    let looked = looked.await.map_err(|error| error.to_string())?;
    looked.ok_or("there was no answer".into())
}

/// A person wants to know now. Says what `newer_version` says then.
#[tauri::command]
pub async fn look_for_newer<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
) -> Result<Option<String>, String> {
    main_window(&window)?;
    let home = start::home().map_err(|error| error.to_string())?;
    let own = own(&window);
    let says = own.clone();
    look_now(home, own, move || ask(VERSION, &says)).await
}

/// In the person's browser. The window does not wait for it.
#[tauri::command(async)]
pub fn open_download_page<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
) -> Result<(), String> {
    main_window(&window)?;
    let opened = std::process::Command::new("/usr/bin/open")
        .arg(DOWNLOAD)
        .status()
        .map_err(|error| error.to_string())?;
    opened
        .success()
        .then_some(())
        .ok_or("the browser did not open".into())
}

#[cfg(test)]
#[path = "newer_tests.rs"]
mod tests;
