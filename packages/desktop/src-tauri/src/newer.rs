//! Whether there is a newer Appliance to download, for the app inside a package.
//! It has no updater, so it only says so, and opens the download page.
//!
//! The new desktop does the same, in packages/shell/src/newer.ts: it asks the same
//! address, and keeps the answer in the same file. Only one of the two is open at a
//! time, and together they ask once a day.

use crate::start;
use crate::switch::main_window;
use std::ffi::{CStr, CString};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::path::Path;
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

fn read(home: &Path) -> Option<Known> {
    let file = start::own_file(&start::folder(home).ok()?, FILE, libc::O_RDONLY).ok()?;
    let mut text = String::new();
    file.take(LARGEST + 1).read_to_string(&mut text).ok()?;
    known_in(&text).filter(|_| text.len() as u64 <= LARGEST)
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

/// Looks, unless that was done in the last 24 hours. The time is written down
/// before, so that a failure or a restart does not make it look again. Where it
/// can't be written down, it does not look at all.
fn look(home: &Path, now: u64, ask: impl FnOnce() -> Option<String>) -> io::Result<()> {
    let known = read(home);
    // A time that is still to come is from a clock that was wrong.
    let since = known
        .as_ref()
        .and_then(|known| now.checked_sub(known.looked_at));
    if since.is_some_and(|since| since < DAY) {
        return Ok(());
    }
    let mut known = Known {
        looked_at: now,
        newest: known.and_then(|known| known.newest),
    };
    write(home, &known)?;
    if let Some(newest) = ask() {
        known.newest = Some(newest);
        write(home, &known)?;
    }
    Ok(())
}

/// For as long as the app is open. A computer that sleeps is late by an hour at most.
/// Nothing is said of a look that failed: it looks again tomorrow.
pub fn look_each_day(own: String) {
    std::thread::spawn(move || loop {
        let now = SystemTime::now().duration_since(UNIX_EPOCH);
        if let (Ok(home), Ok(now)) = (start::home(), now) {
            let _ = look(&home, now.as_millis() as u64, || ask(VERSION, &own));
        }
        std::thread::sleep(HOUR);
    });
}

fn newer_than(own: &str, home: &Path) -> Option<String> {
    read(home)?.newest.filter(|newest| is_newer(newest, own))
}

/// The version that can be downloaded, if it is newer than this one.
#[tauri::command]
pub fn newer_version<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
) -> Result<Option<String>, String> {
    use tauri::Manager;
    main_window(&window)?;
    let own = window.package_info().version.to_string();
    Ok(start::home().ok().and_then(|home| newer_than(&own, &home)))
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
