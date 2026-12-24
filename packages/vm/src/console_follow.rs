//! `appliance-vm console -f`: follow a VM's serial log across reboots.
//!
//! The host truncates `console.log` in place at every boot (and a tool
//! may replace it), the guest writes arbitrary bytes, and the reader may
//! be a pipe rather than a terminal. So the follower:
//!
//! - starts again from the top when the log shrinks below what it has
//!   read, or when the path names a different file than the one it holds;
//! - decodes UTF-8 itself, carrying an incomplete trailing character over
//!   to the next read instead of failing, and replacing genuinely invalid
//!   bytes with U+FFFD (like `String::from_utf8_lossy`): a serial console
//!   is not guaranteed to be clean UTF-8, and one bad byte must not end
//!   the stream;
//! - flushes after every write, so a last line without a newline (a
//!   `login:` prompt) reaches a pipe as soon as it is read. Rust's stdout
//!   is line-buffered whatever it is connected to.
//!
//! Known limit: a truncation is noticed only if, at the next poll, the new
//! log is still shorter than what was read from the old one. A new boot
//! writes far less in one poll interval than a finished boot's log holds.

use anyhow::{Context, Result};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

pub(crate) struct ConsoleFollower {
    path: PathBuf,
    file: File,
    /// Bytes read from `file` so far.
    pos: u64,
    /// The start of a UTF-8 character whose remaining bytes are not
    /// written yet (at most 3 bytes).
    pending: Vec<u8>,
}

impl ConsoleFollower {
    pub(crate) fn open(path: &Path) -> Result<Self> {
        let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
        Ok(Self {
            path: path.to_path_buf(),
            file,
            pos: 0,
            pending: Vec::new(),
        })
    }

    /// Everything written since the last call, decoded. Empty when nothing
    /// new is complete yet.
    pub(crate) fn poll(&mut self) -> Result<String> {
        if self.restarted()? {
            self.pos = 0;
            self.pending.clear();
        }
        let mut bytes = std::mem::take(&mut self.pending);
        let read = self.file.read_to_end(&mut bytes)?;
        self.pos += read as u64;
        let (text, rest) = decode(&bytes);
        self.pending = rest.to_vec();
        Ok(text)
    }

    /// Whether the log was truncated below what was read, or replaced.
    /// Reopens or rewinds `file` so the next read starts at the top.
    fn restarted(&mut self) -> Result<bool> {
        let Ok(on_disk) = std::fs::metadata(&self.path) else {
            // Gone for now (being replaced): keep the old handle.
            return Ok(false);
        };
        if !same_file(&self.file.metadata()?, &on_disk) {
            self.file = File::open(&self.path)?;
            return Ok(true);
        }
        if on_disk.len() < self.pos {
            self.file.seek(SeekFrom::Start(0))?;
            return Ok(true);
        }
        Ok(false)
    }
}

#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (a.dev(), a.ino()) == (b.dev(), b.ino())
}

#[cfg(not(unix))]
fn same_file(_: &std::fs::Metadata, _: &std::fs::Metadata) -> bool {
    // No stable file identity in std on Windows; truncation is still
    // caught by the size check.
    true
}

/// Split `bytes` into decoded text and the incomplete character at its
/// end, if any. Invalid sequences become U+FFFD.
fn decode(bytes: &[u8]) -> (String, &[u8]) {
    let mut text = String::with_capacity(bytes.len());
    let mut rest = bytes;
    loop {
        match std::str::from_utf8(rest) {
            Ok(valid) => {
                text.push_str(valid);
                return (text, &[]);
            }
            Err(e) => {
                let (valid, after) = rest.split_at(e.valid_up_to());
                // Safe: `valid_up_to` bytes are valid UTF-8.
                text.push_str(std::str::from_utf8(valid).unwrap_or_default());
                match e.error_len() {
                    Some(bad) => {
                        text.push(char::REPLACEMENT_CHARACTER);
                        rest = &after[bad..];
                    }
                    None => return (text, after),
                }
            }
        }
    }
}

/// Write `text` and flush, so partial lines aren't held in a buffer.
pub(crate) fn emit(out: &mut impl Write, text: &str) -> std::io::Result<()> {
    if text.is_empty() {
        return Ok(());
    }
    out.write_all(text.as_bytes())?;
    out.flush()
}

/// Print the log, then (with `follow`) keep printing what is added.
pub(crate) fn run(path: &Path, follow: bool) -> Result<()> {
    let mut follower = ConsoleFollower::open(path)?;
    let mut out = std::io::stdout().lock();
    emit(&mut out, &follower.poll()?)?;
    if !follow {
        return Ok(());
    }
    loop {
        std::thread::sleep(std::time::Duration::from_millis(500));
        emit(&mut out, &follower.poll()?)?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn log(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("appliance-console-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.join("console.log")
    }

    fn append(path: &Path, bytes: &[u8]) {
        fs::OpenOptions::new()
            .append(true)
            .create(true)
            .open(path)
            .unwrap()
            .write_all(bytes)
            .unwrap();
    }

    #[test]
    fn follows_appended_output() {
        let path = log("append");
        fs::write(&path, "boot 1\n").unwrap();
        let mut f = ConsoleFollower::open(&path).unwrap();
        assert_eq!(f.poll().unwrap(), "boot 1\n");
        assert_eq!(f.poll().unwrap(), "");
        append(&path, b"more\n");
        assert_eq!(f.poll().unwrap(), "more\n");
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    /// V-3: the next boot truncates the log in place (as the vz and WSL
    /// backends do); the follower must show the new boot from its start.
    #[test]
    fn a_truncated_log_is_followed_from_the_top() {
        let path = log("truncate");
        fs::write(&path, "old boot, a long line of serial output\n".repeat(50)).unwrap();
        let mut f = ConsoleFollower::open(&path).unwrap();
        assert!(f.poll().unwrap().starts_with("old boot"));
        fs::write(&path, b"").unwrap(); // what the backend does at boot
        append(&path, b"new boot\nlogin: ");
        assert_eq!(f.poll().unwrap(), "new boot\nlogin: ");
        append(&path, b"root\n");
        assert_eq!(f.poll().unwrap(), "root\n");
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    /// V-3: a log replaced by another file (rename over it) is reopened,
    /// even when the new one is already longer than what was read.
    #[cfg(unix)]
    #[test]
    fn a_replaced_log_is_reopened() {
        let path = log("replace");
        fs::write(&path, "old\n").unwrap();
        let mut f = ConsoleFollower::open(&path).unwrap();
        assert_eq!(f.poll().unwrap(), "old\n");
        let next = path.with_extension("new");
        fs::write(&next, "a replacement that is longer than the old log\n").unwrap();
        fs::rename(&next, &path).unwrap();
        assert_eq!(
            f.poll().unwrap(),
            "a replacement that is longer than the old log\n"
        );
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    /// V-4: a poll that ends inside a multi-byte character used to end
    /// `console -f` with "stream did not contain valid UTF-8".
    #[test]
    fn a_character_split_across_reads_is_carried_over() {
        let path = log("split");
        let text = "é → ✓ 🙂\n";
        let bytes = text.as_bytes();
        fs::write(&path, b"").unwrap();
        let mut f = ConsoleFollower::open(&path).unwrap();
        let mut seen = String::new();
        for byte in bytes {
            append(&path, &[*byte]);
            seen.push_str(&f.poll().unwrap());
        }
        assert_eq!(seen, text);
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn invalid_bytes_become_replacement_characters_and_the_stream_goes_on() {
        let path = log("invalid");
        fs::write(&path, b"ok \xff\xfe bad\n").unwrap();
        let mut f = ConsoleFollower::open(&path).unwrap();
        assert_eq!(f.poll().unwrap(), "ok \u{FFFD}\u{FFFD} bad\n");
        append(&path, b"still here\n");
        assert_eq!(f.poll().unwrap(), "still here\n");
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn decode_keeps_only_an_incomplete_tail() {
        assert_eq!(decode(b"ab\xe2\x9c"), ("ab".to_string(), &b"\xe2\x9c"[..]));
        // An invalid lead byte followed by text is not held back.
        assert_eq!(decode(b"a\xe2b"), ("a\u{FFFD}b".to_string(), &b""[..]));
    }

    /// V-7: `emit` flushes, so `login: ` with no newline reaches a pipe.
    #[test]
    fn a_partial_line_is_flushed() {
        struct Recorder {
            written: Vec<u8>,
            flushed: Vec<u8>,
        }
        impl Write for Recorder {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                self.written.extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                self.flushed = self.written.clone();
                Ok(())
            }
        }
        let mut out = std::io::LineWriter::new(Recorder {
            written: Vec::new(),
            flushed: Vec::new(),
        });
        emit(&mut out, "Welcome\nlogin: ").unwrap();
        assert_eq!(out.get_ref().flushed, b"Welcome\nlogin: ");
    }
}
