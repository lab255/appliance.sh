//! `appliance-vm shell` client.
//!
//! Unix: connects to a VM's per-VM Unix socket (served by the resident
//! host process, bridged to a guest vsock PTY), puts the local terminal
//! in raw mode, and relays bytes both ways — an interactive shell with
//! no SSH and no dependency on k3s. The guest agent reads one leading
//! `rows R cols C` line and applies it as the PTY size before exec'ing
//! the login shell, so the shell starts at the caller's terminal size.
//!
//! Interactive sessions use protocol v2 when the VM's relay serves
//! `shell-v2.sock` (only hosts whose guest agent understands it do): the
//! handshake also carries the host's TERM and a random session key, and on
//! every SIGWINCH the client opens a short side connection asking the agent
//! to resize that session's PTY. Against an older VM the socket is absent,
//! so the client sends the legacy line and simply doesn't forward resizes;
//! an older client never looks for the socket and keeps the legacy line.
//! One-shots, captured commands, session list/kill and the clock sync
//! always use the legacy line.
//!
//! Windows: the WSL2 backend's guest *is* a WSL distro, and `wsl.exe`
//! already provides a ConPTY-backed interactive channel into it — so
//! the client drives `wsl.exe -d <distro>` directly (no relay socket,
//! no raw-mode handling of our own). Sessions ride the same in-guest
//! tmux sockets the vsock agent uses, so semantics match.

use anyhow::{bail, Result};
use std::io::{Read, Write};
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

#[cfg(unix)]
use crate::spec::VmPaths;
#[cfg(unix)]
use anyhow::anyhow;
#[cfg(windows)]
use crate::{
    login_gate,
    wsl_script::{guest_script, Shell},
};
#[cfg(windows)]
use anyhow::Context;
#[cfg(unix)]
use std::fs::File;
#[cfg(unix)]
use std::net::Shutdown;
#[cfg(unix)]
use std::os::fd::{FromRawFd, RawFd};
#[cfg(unix)]
use std::os::unix::net::UnixStream;

/// Connect to a VM's shell socket, or a clear error when the relay isn't
/// up (VM down, or booted by a non-vsock engine).
#[cfg(unix)]
fn connect(name: &str) -> Result<UnixStream> {
    let sock = VmPaths::for_name(name).shell_sock();
    UnixStream::connect(&sock).map_err(|e| {
        anyhow!(
            "no shell channel for VM '{name}' ({e}).\n\
             Is it running? (appliance vm up) — the vsock shell needs a VM booted with this engine."
        )
    })
}

/// Connect for an interactive session: the v2 socket when this VM's relay
/// serves it (its guest agent speaks protocol v2), else the legacy one.
/// Returns whether v2 is in use.
#[cfg(unix)]
fn connect_session(name: &str) -> Result<(UnixStream, bool)> {
    match UnixStream::connect(VmPaths::for_name(name).shell_v2_sock()) {
        Ok(stream) => Ok((stream, true)),
        Err(_) => Ok((connect(name)?, false)),
    }
}

/// Connect to the VM's shell socket and run a shell. With `command`,
/// run it and exit; otherwise an interactive login shell. `root` lands a
/// root shell (the escape hatch) instead of dropping to the non-root
/// `appliance` user. `session` attaches to (or creates) a reattachable
/// tmux session `<id>` that survives this client disconnecting — an
/// interactive-only addition, so it's silently dropped when a one-shot
/// `command` is given (that path must stay the byte-for-byte sentinel
/// shell). Returns the process exit code to propagate.
#[cfg(unix)]
pub fn run_client(name: &str, command: Option<&str>, root: bool, session: Option<&str>) -> Result<i32> {
    // Protocol v2 (TERM + resizes) only for interactive sessions; a
    // one-shot keeps the legacy line so its sentinel path is unchanged.
    let (mut stream, v2) = if command.is_none() {
        connect_session(name)?
    } else {
        (connect(name)?, false)
    };

    // The agent applies this as the guest PTY size before the shell. A
    // trailing `root` token requests a root shell; the agent strips it
    // and skips the `su` drop to the appliance user. An optional `attach
    // <id>` verb (interactive only) routes to a reattachable tmux session
    // instead — never on the one-shot path, which keeps the pristine
    // sentinel shell.
    let (rows, cols) = term_size();
    let verb = match (command, session) {
        (None, Some(id)) => {
            validate_session_id(id)?;
            format!(" attach {id}")
        }
        _ => String::new(),
    };
    let legacy = size_line(rows, cols, root, &verb);
    let winch_key = if v2 { Some(new_session_key()?) } else { None };
    match &winch_key {
        Some(key) => {
            let term = std::env::var("TERM").ok();
            let line = v2_session_line(key, guest_term(term.as_deref()).as_deref(), &legacy);
            writeln!(stream, "{line}")?;
            spawn_resize_forwarder(name.to_string(), key.clone(), (rows, cols));
        }
        None => writeln!(stream, "{legacy}")?,
    }
    if let Some(cmd) = command {
        check_command_length(cmd)?;
        // The vsock relay is a raw byte pipe with no status channel, so
        // carry the command's exit code back in-band: run it, print a
        // sentinel holding `$?`, then drop the login shell. The client
        // parses the sentinel below to propagate the real exit code (a
        // bare `exit` would only ever surface the login shell's status,
        // which the relay then discards).
        // A marker line first, so the size line, `exit` and terminal codes the
        // login shell prints before it never land in the command's output.
        writeln!(
            stream,
            "printf '\\n%sSTART__\\n' {START_MARK}; {cmd}; printf '\\n{RC_MARK}%d__END__\\n' \"$?\"\nexit"
        )?;
    }

    let interactive = command.is_none() && is_tty(libc::STDIN_FILENO);
    let _raw = if interactive {
        Some(RawMode::enable()?)
    } else {
        None
    };

    // Own dup'd copies of stdin/stdout so the relay does unbuffered
    // read/write without ever closing the real std fds.
    let mut sock_to_out = stream.try_clone()?;
    let mut out = dup_file(libc::STDOUT_FILENO)?;
    let mut in_ = dup_file(libc::STDIN_FILENO)?;
    let mut in_to_sock = stream;

    // stdin -> guest, on a detached thread (it may block in read until
    // the process exits once the shell closes). One-shot: NEVER forward
    // stdin EOF as a half-close — the relay propagates it to the guest,
    // and socat's default post-EOF grace (0.5s) then kills the login
    // shell mid-command, so any one-shot slower than ~0.5s (an npm
    // install, a build) dies with a partial result. The `exit` line the
    // command write appended already ends the shell; the socket closes
    // when this process exits after the sentinel.
    let oneshot = command.is_some();
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut in_, &mut in_to_sock);
        if !oneshot {
            let _ = in_to_sock.shutdown(Shutdown::Write);
        }
    });

    // guest -> stdout, on this thread: it returns when the shell exits
    // and the socket closes, at which point the terminal is restored.
    if command.is_some() {
        // One-shot: stream output through, but intercept the exit-code
        // sentinel and propagate the command's real exit code.
        return Ok(pump_until_sentinel(&mut sock_to_out, &mut out, true));
    }
    let _ = std::io::copy(&mut sock_to_out, &mut out);
    Ok(0)
}

/// Run a one-shot command over the shell channel with the output
/// CAPTURED instead of streamed to stdout — for host-internal callers
/// (the bring-up credential mint) that need to parse what the guest
/// said. Same protocol as `run_client`'s one-shot path: handshake,
/// command + exit-code sentinel, half-close, drain. `root` keeps the
/// root shell (also the path that works before the appliance user is
/// fully provisioned). Returns the guest command's exit code and the
/// raw PTY output (echo included — callers delimit their payload).
#[cfg(unix)]
pub fn run_captured(name: &str, command: &str, root: bool) -> Result<(i32, String)> {
    check_command_length(command)?;
    capture(connect(name)?, command, root, None, usize::MAX)
}

/// Far more than anything read with a time limit has to say.
pub(crate) const MAX_ANSWER: usize = 1 << 20;

/// `run_captured`, but a command still running after `limit` is given up, and
/// so is an answer of `MAX_ANSWER` bytes.
#[cfg(unix)]
pub fn run_captured_within(name: &str, command: &str, root: bool, limit: Duration) -> Result<(i32, String)> {
    check_command_length(command)?;
    // `connect` itself does not wait: macOS refuses when the queue is full.
    let deadline = Instant::now() + limit;
    capture(connect(name)?, command, root, Some(deadline), MAX_ANSWER)
}

/// A socket that stops at a deadline, however often bytes arrive, and after
/// `room` bytes were read.
#[cfg(unix)]
struct Until {
    stream: UnixStream,
    deadline: Option<Instant>,
    room: usize,
}

#[cfg(unix)]
impl Until {
    fn is_over(&self) -> bool {
        self.deadline.is_some_and(|deadline| Instant::now() >= deadline)
    }

    /// For the next read or write.
    fn set_timeout(&self) -> std::io::Result<()> {
        if let Some(deadline) = self.deadline {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(std::io::ErrorKind::TimedOut.into());
            }
            // macOS refuses these once the other side has closed. Then nothing
            // waits, and what is left in the socket still counts.
            let _ = self.stream.set_read_timeout(Some(left));
            let _ = self.stream.set_write_timeout(Some(left));
        }
        Ok(())
    }
}

#[cfg(unix)]
impl Read for Until {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.set_timeout()?;
        let room = self.room.min(buf.len());
        let n = self.stream.read(&mut buf[..room])?;
        self.room -= n;
        Ok(n)
    }
}

#[cfg(unix)]
impl Write for Until {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.set_timeout()?;
        self.stream.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.stream.flush()
    }
}

#[cfg(unix)]
fn capture(
    stream: UnixStream,
    command: &str,
    root: bool,
    deadline: Option<Instant>,
    room: usize,
) -> Result<(i32, String)> {
    let mut stream = Until { stream, deadline, room };
    let size = format!("rows 24 cols 80{}", if root { " root" } else { "" });
    // In one write: `writeln!` sends its pieces one by one, and a guest that
    // answers after the first and closes would fail the next.
    let script = format!("{size}\n{command}; printf '\\n{RC_MARK}%d__END__\\n' \"$?\"\nexit\n");
    let sent = stream.write_all(script.as_bytes());
    if stream.is_over() {
        bail!("the guest command did not finish in time");
    }
    sent?;
    // Do NOT half-close here: the relay forwards it to the guest, and
    // socat's default post-EOF grace (0.5s) kills the login shell before
    // a slower command (npm install, builds) can finish. The `exit` line
    // above ends the shell once the command completes; drain to the
    // sentinel and let dropping the stream close the socket.
    let mut out: Vec<u8> = Vec::new();
    let code = pump_until_sentinel(&mut stream, &mut out, false);
    if stream.is_over() {
        bail!("the guest command did not finish in time");
    }
    if stream.room == 0 {
        bail!("the guest's answer is too long");
    }
    Ok((code, String::from_utf8_lossy(&out).to_string()))
}

/// The `wsl.exe` call behind `run_captured`, for a caller that waits itself.
#[cfg(windows)]
pub(crate) fn captured_command(name: &str, command: &str, root: bool) -> Result<std::process::Command> {
    let mut cmd = wsl_command(name, root)?;
    hide_console(&mut cmd);
    guest_script(cmd.args(["--cd", "~"]), Shell::Login, command);
    Ok(cmd)
}

/// One login as the normal user, the way `run_client` does it.
#[cfg(windows)]
pub(crate) fn try_login(name: &str, probe: &str, limit: std::time::Duration) -> Result<(), login_gate::Miss> {
    let mut cmd = captured_command(name, probe, false)
        .map_err(|error| login_gate::Miss::Said(format!("{error:#}")))?;
    let out = login_gate::output_within(&mut cmd, limit)?;
    let decode = crate::backend::wsl::decode_wsl;
    login_gate::judge(out.status.success(), &decode(&out.stdout), &decode(&out.stderr))
}

/// Windows: `wsl.exe` is the channel and propagates the exit code
/// natively, so capture is a plain piped `sh -lc`.
#[cfg(windows)]
pub fn run_captured(name: &str, command: &str, root: bool) -> Result<(i32, String)> {
    Ok(captured_output(captured_command(name, command, root)?.output().context("run wsl.exe")?))
}

/// `run_captured`, but a command still running after `limit` is ended, and an
/// answer of `MAX_ANSWER` bytes is refused.
#[cfg(windows)]
pub fn run_captured_within(name: &str, command: &str, root: bool, limit: Duration) -> Result<(i32, String)> {
    let mut cmd = captured_command(name, command, root)?;
    match login_gate::output_within(&mut cmd, limit) {
        Ok(out) => Ok(captured_output(out)),
        Err(login_gate::Miss::Said(reason)) => bail!("run wsl.exe: {reason}"),
        Err(login_gate::Miss::NoAnswer) => bail!("the guest command did not finish in time"),
    }
}

#[cfg(windows)]
fn captured_output(out: std::process::Output) -> (i32, String) {
    // Guest output is UTF-8, but when wsl.exe itself fails (distro
    // missing, WSL broken) its diagnostics are UTF-16LE — decode_wsl
    // sniffs per stream so those messages don't come back NUL-riddled.
    let mut text = crate::backend::wsl::decode_wsl(&out.stdout);
    text.push_str(&crate::backend::wsl::decode_wsl(&out.stderr));
    (out.status.code().unwrap_or(255), text)
}

/// A reattachable tmux session, as reported by `sessions list`.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub struct SessionInfo {
    /// The host-minted id (the in-guest `appliance-` prefix stripped).
    pub id: String,
    /// tmux `session_activity` (Unix epoch seconds), when parseable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_activity: Option<i64>,
}

/// The agent's `kill` verb echoes one of these so the host can report the
/// real outcome over the status-less byte pipe: `KILL_MARK` when `tmux
/// kill-session` actually removed a session (exit 0), the no-session
/// marker otherwise. Kept in sync with `guest.rs`'s SHELL_AGENT.
#[cfg(unix)]
const KILL_MARK: &str = "__APPLIANCE_VM_KILLED__";

/// List the VM's reattachable sessions. `root` enumerates the separate
/// root-owned `appliance-root` tmux socket — where `vm shell --root
/// --session <id>` lands — instead of the default non-root `appliance`
/// one; the two privilege levels never share a socket. A short-lived
/// connection: send the `[root] list` verb, read the agent's
/// `appliance-<id> <activity>` lines to EOF, parse them clean. No raw
/// mode, no sentinel — the connection closing is the whole protocol.
#[cfg(unix)]
pub fn list_sessions(name: &str, root: bool) -> Result<Vec<SessionInfo>> {
    let mut stream = connect(name)?;
    let (rows, cols) = term_size();
    // Grammar is `rows R cols C [root] [verb]`: the root token precedes the
    // verb, matching the agent's parse order (verb stripped first, then root).
    writeln!(stream, "rows {rows} cols {cols}{} list", if root { " root" } else { "" })?;
    stream.shutdown(Shutdown::Write)?;
    let mut out = String::new();
    stream.read_to_string(&mut out)?;
    Ok(parse_session_list(&out))
}

/// Kill one reattachable session by id. `root` targets the separate
/// root-owned `appliance-root` socket instead of the non-root `appliance`
/// one. Returns whether a session was actually killed: the agent runs
/// `tmux kill-session` and echoes a marker keyed on its exit status, so
/// killing a non-existent id reports honestly rather than a blanket
/// success.
#[cfg(unix)]
pub fn kill_session(name: &str, id: &str, root: bool) -> Result<bool> {
    validate_session_id(id)?;
    let mut stream = connect(name)?;
    let (rows, cols) = term_size();
    writeln!(stream, "rows {rows} cols {cols}{} kill {id}", if root { " root" } else { "" })?;
    stream.shutdown(Shutdown::Write)?;
    // Drain to EOF so the kill actually runs before we drop the socket, and
    // read back the agent's marker: `KILL_MARK` only when tmux removed a
    // real session (exit 0).
    let mut sink = Vec::new();
    stream.read_to_end(&mut sink)?;
    Ok(String::from_utf8_lossy(&sink).contains(KILL_MARK))
}

/// Parse the agent's `list` output — one `appliance-<id> <activity>` line
/// per session — into clean `SessionInfo`s. The PTY translates `\n` to
/// `\r\n`, so trim the carriage return; lines without the `appliance-`
/// prefix (a blank line, a stray banner) are dropped.
fn parse_session_list(raw: &str) -> Vec<SessionInfo> {
    raw.lines()
        .filter_map(|line| {
            let line = line.trim_end_matches('\r').trim();
            let (sess_name, activity) = match line.split_once(' ') {
                Some((n, a)) => (n, Some(a)),
                None => (line, None),
            };
            let id = sess_name.strip_prefix("appliance-")?;
            if id.is_empty() {
                return None;
            }
            Some(SessionInfo {
                id: id.to_string(),
                last_activity: activity.and_then(|s| s.trim().parse::<i64>().ok()),
            })
        })
        .collect()
}

/// The legacy handshake every agent understands: `rows R cols C`, then an
/// optional ` root` token and an optional verb (` attach <id>`, …).
#[cfg_attr(windows, allow(dead_code))]
fn size_line(rows: u16, cols: u16, root: bool, verb: &str) -> String {
    format!("rows {rows} cols {cols}{}{verb}", if root { " root" } else { "" })
}

/// The v2 session handshake: `v2 [term=<TERM>] winch=<key> <legacy line>`.
/// Only sent over `shell-v2.sock`, i.e. to an agent known to parse it.
#[cfg_attr(windows, allow(dead_code))]
fn v2_session_line(key: &str, term: Option<&str>, legacy: &str) -> String {
    let term = term.map(|t| format!(" term={t}")).unwrap_or_default();
    format!("v2{term} winch={key} {legacy}")
}

/// The v2 resize request for the session registered under `key`.
#[cfg_attr(windows, allow(dead_code))]
fn v2_resize_line(key: &str, rows: u16, cols: u16) -> String {
    format!("v2 resize={key} rows {rows} cols {cols}")
}

/// The host TERM to pass to the guest, if it is safe to put on the
/// handshake line: 1–64 characters of `[A-Za-z0-9._+-]` (every real
/// terminfo name fits). Anything else is dropped and the guest keeps its
/// default. The agent re-checks, and falls back to xterm-256color when it
/// has no terminfo entry for the name.
#[cfg_attr(windows, allow(dead_code))]
fn guest_term(term: Option<&str>) -> Option<String> {
    let term = term?;
    let safe = !term.is_empty()
        && term.len() <= 64
        && term
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-'));
    safe.then(|| term.to_string())
}

/// A random 128-bit session key (hex) naming this session to the agent's
/// resize verb. Only the client that opened the session knows it.
#[cfg(unix)]
fn new_session_key() -> Result<String> {
    use ring::rand::SecureRandom;
    let mut bytes = [0u8; 16];
    ring::rand::SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| anyhow!("could not generate a shell session key"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Write end of the SIGWINCH self-pipe; -1 until the forwarder is set up.
#[cfg(unix)]
static WINCH_PIPE: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);

#[cfg(unix)]
extern "C" fn on_sigwinch(_: libc::c_int) {
    let fd = WINCH_PIPE.load(std::sync::atomic::Ordering::Relaxed);
    if fd >= 0 {
        // write(2) is async-signal-safe; a full pipe already means "resized".
        unsafe { libc::write(fd, b"w".as_ptr().cast(), 1) };
    }
}

/// Forward local terminal resizes to the guest for the session registered
/// under `key`: SIGWINCH wakes a thread (self-pipe), which debounces a
/// window drag, reads the new size and sends a v2 resize over a short side
/// connection. Best-effort: a failure leaves the guest at its last size.
#[cfg(unix)]
fn spawn_resize_forwarder(name: String, key: String, initial: (u16, u16)) {
    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return;
    }
    for fd in fds {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
            libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
        }
    }
    WINCH_PIPE.store(fds[1], std::sync::atomic::Ordering::Relaxed);
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = on_sigwinch as extern "C" fn(libc::c_int) as usize;
        action.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut action.sa_mask);
        libc::sigaction(libc::SIGWINCH, &action, std::ptr::null_mut());
    }
    let read_fd = fds[0];
    std::thread::spawn(move || {
        let drain = || {
            let mut buf = [0u8; 64];
            while unsafe { libc::read(read_fd, buf.as_mut_ptr().cast(), buf.len()) } > 0 {}
        };
        let mut last = initial;
        // Check once shortly after start too: a resize between the
        // handshake and the agent registering the key would be dropped.
        let mut timeout_ms: libc::c_int = 1500;
        loop {
            let mut pfd = libc::pollfd {
                fd: read_fd,
                events: libc::POLLIN,
                revents: 0,
            };
            let ready = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
            if ready < 0 {
                if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                return;
            }
            if ready > 0 {
                drain();
                // Coalesce a window drag into one resize.
                std::thread::sleep(std::time::Duration::from_millis(50));
                drain();
            }
            timeout_ms = -1;
            let now = term_size();
            if now != last && send_resize(&name, &key, now).is_ok() {
                last = now;
            }
        }
    });
}

/// Ask the agent to resize the session registered under `key`, and wait
/// for it to finish so resizes apply in order.
#[cfg(unix)]
fn send_resize(name: &str, key: &str, (rows, cols): (u16, u16)) -> Result<()> {
    let mut stream = UnixStream::connect(VmPaths::for_name(name).shell_v2_sock())?;
    stream.set_read_timeout(Some(std::time::Duration::from_secs(5)))?;
    writeln!(stream, "{}", v2_resize_line(key, rows, cols))?;
    stream.shutdown(Shutdown::Write)?;
    let mut sink = Vec::new();
    let _ = stream.read_to_end(&mut sink);
    Ok(())
}

/// Session ids ride verbatim into the single-line handshake and the
/// in-guest `appliance-<id>` tmux session name. Restrict the charset so a
/// stray space (which would split the handshake) or newline (which would
/// inject a second line onto the agent's stdin) can never get through.
/// Host-minted ids — desktop tab uuids, CLI names — already satisfy this.
fn validate_session_id(id: &str) -> Result<()> {
    if id.is_empty() {
        bail!("session id must not be empty");
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        bail!("invalid session id '{id}': use only letters, digits, '-', '_', '.'");
    }
    Ok(())
}

/// The guest's terminal keeps 4096 bytes of a line and drops the rest, so a
/// longer command would be cut short and never finish. This leaves room for
/// the markers around it. A VM without bash stops sooner, at 2046.
#[cfg(unix)]
const MAX_COMMAND_BYTES: usize = 3900;

#[cfg(unix)]
fn check_command_length(command: &str) -> Result<()> {
    if command.len() > MAX_COMMAND_BYTES {
        bail!("the command is {} bytes; a VM shell takes at most {MAX_COMMAND_BYTES}", command.len());
    }
    Ok(())
}

/// Marker the one-shot command appends as `\n<RC_MARK><n>__END__\n`.
/// (Unix relay only — on Windows `wsl.exe` propagates the guest exit
/// code natively — but compiled everywhere so the parser tests run on
/// every platform.)
#[cfg_attr(windows, allow(dead_code))]
const RC_MARK: &str = "__APPLIANCE_VM_RC__";
#[cfg_attr(windows, allow(dead_code))]
const START_MARK: &str = "__APPLIANCE_VM_";

/// Stream guest output to `w`, watching for the exit-code sentinel. Lines
/// carrying the marker are withheld — both the echoed command line (which
/// keeps a literal `%d`, so it won't parse) and the real sentinel — and
/// the parsed code is returned. Streams line-by-line so long-running
/// commands (`logs -f`, builds) still show progress as it arrives.
///
/// This is the one-shot path only (`command.is_some()`). If the stream
/// hits EOF without ever yielding the sentinel, the shell died before the
/// command's exit code could be reported — e.g. the `su -l appliance`
/// drop failed — so return a non-zero code (255) rather than a silent
/// success-with-empty-output that would mask such breakage.
#[cfg_attr(windows, allow(dead_code))]
fn pump_until_sentinel(r: &mut impl Read, w: &mut impl Write, wait_for_start: bool) -> i32 {
    let mut buf: Vec<u8> = Vec::new();
    // What came before the start marker: shown only if it never arrives,
    // when it is the one clue to what went wrong.
    let mut preamble: Option<Vec<u8>> = wait_for_start.then(Vec::new);
    let mut chunk = [0u8; 4096];
    loop {
        let n = match r.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        buf.extend_from_slice(&chunk[..n]);
        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=pos).collect();
            let text = String::from_utf8_lossy(&line);
            if text.contains(RC_MARK) {
                if let Some(code) = parse_rc(&text) {
                    return code;
                }
                continue; // echoed command line — drop it
            }
            if let Some(held) = preamble.as_mut() {
                if text.trim_end() == format!("{START_MARK}START__") {
                    preamble = None;
                } else {
                    held.extend_from_slice(&line);
                }
                continue;
            }
            let _ = w.write_all(&line);
            let _ = w.flush();
        }
    }
    if let Some(held) = preamble {
        let _ = w.write_all(&held);
    }
    if !buf.is_empty() {
        let text = String::from_utf8_lossy(&buf);
        if let Some(code) = parse_rc(&text) {
            return code;
        }
        if !text.contains(RC_MARK) {
            let _ = w.write_all(&buf);
        }
    }
    // EOF without a sentinel: the shell never reported the command's exit
    // code (it died first). Surface failure, not silent success.
    255
}

/// Parse `<RC_MARK><digits>__END__` out of a line, if the code is present
/// and expanded (the echoed command keeps a literal `%d` and won't parse).
#[cfg_attr(windows, allow(dead_code))]
fn parse_rc(line: &str) -> Option<i32> {
    let start = line.find(RC_MARK)? + RC_MARK.len();
    let rest = &line[start..];
    let end = rest.find("__END__")?;
    rest[..end].trim().parse::<i32>().ok()
}

/// dup a std fd into an owned `File` (unbuffered, and closing it never
/// touches the original descriptor).
#[cfg(unix)]
fn dup_file(fd: RawFd) -> Result<File> {
    let dup = unsafe { libc::dup(fd) };
    if dup < 0 {
        bail!("dup fd {fd} failed");
    }
    Ok(unsafe { File::from_raw_fd(dup) })
}

#[cfg(unix)]
fn is_tty(fd: RawFd) -> bool {
    unsafe { libc::isatty(fd) == 1 }
}

/// The controlling terminal's size, or a sane 24x80 fallback when stdout
/// isn't a tty (piped/CI).
#[cfg(unix)]
fn term_size() -> (u16, u16) {
    let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut ws) };
    if rc == 0 && ws.ws_row > 0 && ws.ws_col > 0 {
        (ws.ws_row, ws.ws_col)
    } else {
        (24, 80)
    }
}

/// RAII raw-mode guard for the local terminal: restores the saved
/// termios on drop (clean exit, error, or panic).
#[cfg(unix)]
struct RawMode {
    fd: RawFd,
    orig: libc::termios,
}

#[cfg(unix)]
impl RawMode {
    fn enable() -> Result<Self> {
        let fd = libc::STDIN_FILENO;
        let mut orig: libc::termios = unsafe { std::mem::zeroed() };
        if unsafe { libc::tcgetattr(fd, &mut orig) } != 0 {
            bail!("tcgetattr failed — is stdin a terminal?");
        }
        let mut raw = orig;
        unsafe { libc::cfmakeraw(&mut raw) };
        if unsafe { libc::tcsetattr(fd, libc::TCSANOW, &raw) } != 0 {
            bail!("tcsetattr failed");
        }
        Ok(RawMode { fd, orig })
    }
}

#[cfg(unix)]
impl Drop for RawMode {
    fn drop(&mut self) {
        unsafe { libc::tcsetattr(self.fd, libc::TCSANOW, &self.orig) };
    }
}

/// Base `wsl.exe -d <distro> -u <user>` invocation for the named VM,
/// with the same "is it even running?" gate the Unix client gets from
/// its socket connect.
#[cfg(windows)]
fn wsl_command(name: &str, root: bool) -> Result<std::process::Command> {
    if crate::store::read_live_pid(name).is_none() {
        bail!(
            "no shell channel for VM '{name}' — is it running? (appliance vm up)"
        );
    }
    let distro = crate::backend::wsl::system_of(name)?.distro;
    let mut cmd = std::process::Command::new("wsl.exe");
    cmd.args(["-d", &distro, "-u", if root { "root" } else { "appliance" }]);
    Ok(cmd)
}

/// The tmux socket for a privilege level — matches the vsock agent's
/// `appliance` / `appliance-root` split so the two privilege levels
/// never cross-attach, whichever client created the session.
#[cfg(windows)]
fn tmux_socket(root: bool) -> &'static str {
    if root {
        "appliance-root"
    } else {
        "appliance"
    }
}

/// Windows client: `wsl.exe` IS the PTY channel (ConPTY + exit-code
/// propagation for free), so the shell runs the same in-guest shapes
/// the vsock agent would — a login shell as the `appliance` user, a
/// one-shot `sh -lc`, or an attach-or-create tmux session.
#[cfg(windows)]
pub fn run_client(name: &str, command: Option<&str>, root: bool, session: Option<&str>) -> Result<i32> {
    let mut cmd = wsl_command(name, root)?;
    match (command, session) {
        (Some(one_shot), _) => {
            // One-shot: session is interactive-only (dropped, like the
            // Unix client); wsl.exe returns the guest command's code.
            guest_script(cmd.args(["--cd", "~"]), Shell::Login, one_shot);
        }
        (None, Some(id)) => {
            validate_session_id(id)?;
            cmd.args([
                "--cd", "~", "--",
                "tmux", "-L", tmux_socket(root), "-f", "/etc/appliance/tmux.conf",
                "new-session", "-A", "-s",
            ]);
            cmd.arg(format!("appliance-{id}"));
        }
        (None, None) => {
            // Login shell: bash if the dev toolchain installed it, else sh.
            let login = "command -v bash >/dev/null 2>&1 && exec bash -l; exec sh -l";
            guest_script(cmd.args(["--cd", "~"]), Shell::Login, login);
        }
    }
    let status = cmd.status().context("run wsl.exe")?;
    Ok(status.code().unwrap_or(255))
}

/// Piped (non-interactive) wsl.exe call: never pop a console window —
/// the desktop calls these with no console of its own.
#[cfg(windows)]
fn hide_console(cmd: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

/// Windows session list: ask the in-guest tmux directly. A missing tmux
/// server (no sessions yet) exits non-zero — that is an empty list, not
/// an error; `parse_session_list` drops the noise either way.
#[cfg(windows)]
pub fn list_sessions(name: &str, root: bool) -> Result<Vec<SessionInfo>> {
    let mut cmd = wsl_command(name, root)?;
    hide_console(&mut cmd);
    cmd.args([
        "--",
        "tmux", "-L", tmux_socket(root), "-f", "/etc/appliance/tmux.conf",
        "list-sessions", "-F", "#{session_name} #{session_activity}",
    ]);
    let out = cmd.output().context("run wsl.exe")?;
    Ok(parse_session_list(&String::from_utf8_lossy(&out.stdout)))
}

/// Windows session kill: tmux's own exit status is the honest outcome
/// (`kill-session` exits non-zero when the id doesn't exist), so no
/// marker protocol is needed here.
#[cfg(windows)]
pub fn kill_session(name: &str, id: &str, root: bool) -> Result<bool> {
    validate_session_id(id)?;
    let mut cmd = wsl_command(name, root)?;
    hide_console(&mut cmd);
    cmd.args(["--", "tmux", "-L", tmux_socket(root), "kill-session", "-t"]);
    cmd.arg(format!("appliance-{id}"));
    let out = cmd.output().context("run wsl.exe")?;
    Ok(out.status.success())
}

// ---------------------------------------------------------------------
// Guest clock-set command. Platform-neutral (the guest is Linux under
// every backend): shared by the vz backend's resident clock-sync thread
// and the one-shot `appliance-vm sync-clock` subcommand.
// ---------------------------------------------------------------------

/// Build the busybox-compatible command that sets the guest clock to the
/// given Unix epoch seconds. Tries the epoch form first; on the busybox
/// builds where `date -s @EPOCH` isn't honoured, falls back to a
/// `-D`-typed formatted UTC string built from the same instant. Both are
/// UTC (`-u`) so the guest's timezone never enters into it.
pub fn clock_set_command(epoch_secs: u64) -> String {
    let formatted = format_utc(epoch_secs);
    format!(
        "date -u -s @{epoch_secs} 2>/dev/null \
         || date -u -D '%Y-%m-%d %H:%M:%S' -s '{formatted}' 2>/dev/null \
         || true"
    )
}

/// Parse the guest's reply to `date -u +%s` out of raw one-shot PTY
/// output (echo included): the last line that is purely ASCII digits.
/// The echoed command line contains `+%s` (non-digit) so it can never
/// match; shell banners/logout lines are skipped the same way. `None`
/// when no such line exists — callers must treat that as "clock state
/// unknown", i.e. failure, not success.
pub fn parse_epoch_output(raw: &str) -> Option<u64> {
    raw.lines().rev().find_map(|line| {
        let t = line.trim_end_matches('\r').trim();
        if t.is_empty() || !t.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        t.parse::<u64>().ok()
    })
}

/// Convert Unix epoch seconds to a `YYYY-MM-DD HH:MM:SS` UTC string, with
/// no dependency: a Howard Hinnant civil-from-days calculation for the
/// date plus plain modular arithmetic for the time of day.
fn format_utc(epoch_secs: u64) -> String {
    let days = (epoch_secs / 86_400) as i64;
    let secs_of_day = epoch_secs % 86_400;
    let (hour, min, sec) = (secs_of_day / 3600, (secs_of_day % 3600) / 60, secs_of_day % 60);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02} {hour:02}:{min:02}:{sec:02}")
}

/// Days since 1970-01-01 → (year, month, day), proleptic Gregorian.
/// Howard Hinnant's `civil_from_days` algorithm (public domain).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_chatter_before_the_command_never_reaches_its_output() {
        let run = |input: &[u8]| {
            let mut out = Vec::new();
            let code = pump_until_sentinel(&mut &*input, &mut out, true);
            (code, String::from_utf8(out).unwrap())
        };
        let echoed = "rows 24 cols 80\r\nprintf '\\n%sSTART__\\n' __APPLIANCE_VM_; ls; printf '\\n__APPLIANCE_VM_RC__%d__END__\\n' \"$?\"\r\nexit\r\n\x1b[?2004l\r\n";
        let ran = format!("{echoed}__APPLIANCE_VM_START__\r\nREADME.md\r\n\r\n__APPLIANCE_VM_RC__0__END__\r\n");
        assert_eq!(run(ran.as_bytes()), (0, "README.md\r\n\r\n".to_string()));
        // The shell died first: say what it said.
        let (code, said) = run(b"su: unknown user appliance\r\n");
        assert_eq!(code, 255);
        assert!(said.contains("unknown user"));
    }

    /// A guest that takes the command and answers with `parts`, then closes or
    /// keeps talking without ever finishing.
    #[cfg(unix)]
    fn guest(parts: &'static [&'static str], finishes: bool) -> UnixStream {
        let (host, mut guest) = UnixStream::pair().unwrap();
        std::thread::spawn(move || {
            let mut taken = [0u8; 1024];
            let _ = guest.read(&mut taken);
            for part in parts {
                let _ = guest.write_all(part.as_bytes());
            }
            while !finishes && guest.write_all(b"still busy\n").is_ok() {
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        host
    }

    #[cfg(unix)]
    #[test]
    fn a_command_that_never_finishes_is_given_up_at_the_deadline() {
        for parts in [&["first\n"][..], &[]] {
            let started = Instant::now();
            let deadline = started + Duration::from_millis(300);
            let error = capture(guest(parts, false), "cat", true, Some(deadline), MAX_ANSWER).unwrap_err();
            assert!(error.to_string().contains("did not finish in time"), "{error}");
            assert!(started.elapsed() < Duration::from_secs(5));
        }
        // One that says nothing at all.
        let (host, _guest) = UnixStream::pair().unwrap();
        let deadline = Instant::now() + Duration::from_millis(100);
        assert!(capture(host, "cat", true, Some(deadline), MAX_ANSWER).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_guest_that_takes_nothing_is_given_up_at_the_deadline() {
        let (mut host, _guest) = UnixStream::pair().unwrap();
        host.set_nonblocking(true).unwrap();
        while host.write(&[b'x'; 1024]).is_ok() {}
        while host.write(b"x").is_ok() {}
        host.set_nonblocking(false).unwrap();
        let started = Instant::now();
        let deadline = started + Duration::from_millis(300);
        let error = capture(host, "cat", true, Some(deadline), MAX_ANSWER).unwrap_err();
        assert!(error.to_string().contains("did not finish in time"), "{error}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn an_answer_that_is_too_long_is_refused() {
        // Many lines, and one that never ends.
        for part in ["0123456\n", "01234567"] {
            let (host, mut guest) = UnixStream::pair().unwrap();
            std::thread::spawn(move || while guest.write_all(part.as_bytes()).is_ok() {});
            let deadline = Instant::now() + Duration::from_secs(60);
            let error = capture(host, "cat", true, Some(deadline), 64 * 1024).unwrap_err();
            assert!(error.to_string().contains("too long"), "{error}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_answer_counts_although_the_guest_has_closed_since() {
        let host = guest(&["file\n", "__APPLIANCE_VM_RC__0__END__\n"], true);
        std::thread::sleep(Duration::from_millis(100));
        let deadline = Instant::now() + Duration::from_secs(20);
        assert_eq!(capture(host, "cat", true, Some(deadline), MAX_ANSWER).unwrap(), (0, "file\n".to_string()));
    }

    #[test]
    fn parses_expanded_exit_code() {
        assert_eq!(parse_rc("__APPLIANCE_VM_RC__0__END__\r\n"), Some(0));
        assert_eq!(parse_rc("__APPLIANCE_VM_RC__7__END__"), Some(7));
        assert_eq!(parse_rc("x __APPLIANCE_VM_RC__42__END__ y"), Some(42));
    }

    #[test]
    fn ignores_echoed_literal_marker() {
        // The echoed command keeps a literal `%d`, which must not parse.
        assert_eq!(parse_rc("printf '__APPLIANCE_VM_RC__%d__END__' \"$?\""), None);
        assert_eq!(parse_rc("plain output line"), None);
    }

    #[test]
    fn pump_returns_code_and_withholds_sentinel() {
        let input = b"hello\n__APPLIANCE_VM_RC__3__END__\nlogout\n";
        let mut out: Vec<u8> = Vec::new();
        let code = pump_until_sentinel(&mut &input[..], &mut out, false);
        assert_eq!(code, 3);
        // The sentinel line (and anything after it) is withheld.
        assert_eq!(out, b"hello\n");
    }

    #[test]
    fn pump_eof_without_sentinel_is_failure() {
        // A shell that dies before the sentinel prints (e.g. the `su -l`
        // drop failed) must surface as failure, not silent success — any
        // partial output is still flushed through.
        let input = b"partial output, no sentinel\n";
        let mut out: Vec<u8> = Vec::new();
        let code = pump_until_sentinel(&mut &input[..], &mut out, false);
        assert_eq!(code, 255);
        assert_eq!(out, b"partial output, no sentinel\n");

        // Empty stream (shell died immediately) is failure too.
        let mut out: Vec<u8> = Vec::new();
        let code = pump_until_sentinel(&mut &b""[..], &mut out, false);
        assert_eq!(code, 255);
        assert!(out.is_empty());
    }

    #[test]
    fn parses_session_list_stripping_prefix_and_cr() {
        // PTY output: `appliance-<id> <activity>\r\n` per session.
        let raw = "appliance-build 1700000000\r\nappliance-notes 1700000123\r\n";
        let got = parse_session_list(raw);
        assert_eq!(
            got,
            vec![
                SessionInfo { id: "build".into(), last_activity: Some(1_700_000_000) },
                SessionInfo { id: "notes".into(), last_activity: Some(1_700_000_123) },
            ]
        );
    }

    #[test]
    fn session_list_drops_noise_and_tolerates_missing_activity() {
        // Blank lines, a non-appliance banner, and a bare name (no
        // activity field) must not crash or leak — only real sessions
        // survive, with a missing activity left as None.
        let raw = "\nno server running on /tmp/tmux-1000/appliance\nappliance-solo\n\r\n";
        let got = parse_session_list(raw);
        assert_eq!(got, vec![SessionInfo { id: "solo".into(), last_activity: None }]);
        // Empty input → empty list.
        assert!(parse_session_list("").is_empty());
    }

    #[test]
    fn session_info_serializes_compactly() {
        // The desktop/CLI consume this as JSON; a missing activity is
        // omitted rather than serialized as null.
        let with = serde_json::to_string(&SessionInfo { id: "a".into(), last_activity: Some(42) }).unwrap();
        assert_eq!(with, r#"{"id":"a","last_activity":42}"#);
        let without = serde_json::to_string(&SessionInfo { id: "a".into(), last_activity: None }).unwrap();
        assert_eq!(without, r#"{"id":"a"}"#);
    }

    #[test]
    fn legacy_handshake_is_unchanged() {
        // Old agents parse exactly this grammar; v2 must never leak into it.
        assert_eq!(size_line(24, 80, false, ""), "rows 24 cols 80");
        assert_eq!(size_line(30, 100, true, ""), "rows 30 cols 100 root");
        assert_eq!(size_line(30, 100, false, " attach tab-1"), "rows 30 cols 100 attach tab-1");
        assert_eq!(size_line(30, 100, true, " attach t"), "rows 30 cols 100 root attach t");
    }

    #[test]
    fn v2_lines_prefix_tokens_before_the_legacy_grammar() {
        let legacy = size_line(30, 100, true, " attach tab-1");
        assert_eq!(
            v2_session_line("ab12", Some("xterm-256color"), &legacy),
            "v2 term=xterm-256color winch=ab12 rows 30 cols 100 root attach tab-1"
        );
        // No usable host TERM: the token is omitted and the guest keeps its default.
        assert_eq!(v2_session_line("ab12", None, "rows 24 cols 80"), "v2 winch=ab12 rows 24 cols 80");
        assert_eq!(v2_resize_line("ab12", 41, 123), "v2 resize=ab12 rows 41 cols 123");
    }

    #[test]
    fn host_term_is_passed_only_when_safe() {
        for ok in ["xterm-256color", "screen.xterm-256color", "xterm+256", "tmux_x", "vt102"] {
            assert_eq!(guest_term(Some(ok)).as_deref(), Some(ok), "{ok}");
        }
        // Anything that could split or extend the handshake line is dropped.
        let long = "x".repeat(65);
        for bad in ["", "xterm 256", "xterm\nrows 1", "a=b", "x;rm", "x/y", long.as_str()] {
            assert_eq!(guest_term(Some(bad)), None, "{bad:?}");
        }
        assert_eq!(guest_term(None), None);
    }

    #[cfg(unix)]
    #[test]
    fn session_keys_are_random_hex_the_agent_accepts() {
        let a = new_session_key().unwrap();
        let b = new_session_key().unwrap();
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn validates_session_ids() {
        // Safe ids: uuids, names, dotted/underscored.
        for ok in ["build", "tab-1", "a_b.c", "550e8400-e29b-41d4-a716-446655440000"] {
            assert!(validate_session_id(ok).is_ok(), "{ok} should be valid");
        }
        // Rejected: empty, and anything that could break the single-line
        // handshake (space, newline) or the tmux target (slash, colon).
        for bad in ["", "has space", "two\nlines", "a/b", "a:b", "semi;rm"] {
            assert!(validate_session_id(bad).is_err(), "{bad:?} should be rejected");
        }
    }

    #[test]
    fn formats_known_epochs_as_utc() {
        assert_eq!(format_utc(0), "1970-01-01 00:00:00");
        // 2009-02-13T23:31:30Z — the classic 1234567890 timestamp.
        assert_eq!(format_utc(1_234_567_890), "2009-02-13 23:31:30");
        // A leap day: 2020-02-29T12:00:00Z.
        assert_eq!(format_utc(1_582_977_600), "2020-02-29 12:00:00");
        // End-of-year boundary: 2023-12-31T23:59:59Z.
        assert_eq!(format_utc(1_704_067_199), "2023-12-31 23:59:59");
    }

    #[test]
    fn command_tries_epoch_then_formatted_fallback() {
        let cmd = clock_set_command(1_234_567_890);
        assert!(cmd.contains("date -u -s @1234567890 2>/dev/null"));
        assert!(cmd.contains("date -u -D '%Y-%m-%d %H:%M:%S' -s '2009-02-13 23:31:30' 2>/dev/null"));
        assert!(cmd.ends_with("|| true"));
    }

    #[test]
    fn parses_epoch_from_echoed_pty_output() {
        // Real one-shot shape: echoed command, the reply, a logout line —
        // with PTY \r\n endings throughout.
        let raw = "date -u +%s\r\n1234567890\r\nlogout\r\n";
        assert_eq!(parse_epoch_output(raw), Some(1_234_567_890));
        // Bare reply, no echo.
        assert_eq!(parse_epoch_output("42\n"), Some(42));
        // The LAST digit line wins (a banner containing digits+text is
        // skipped; an earlier stray number is superseded by the reply).
        assert_eq!(parse_epoch_output("999\nWelcome to VM 3\n1000\n"), Some(1000));
    }

    #[test]
    fn epoch_parse_fails_closed_without_a_digit_line() {
        // The read-back verifying a clock set must not fabricate success.
        assert_eq!(parse_epoch_output(""), None);
        assert_eq!(parse_epoch_output("date -u +%s\r\nsh: date: not found\r\n"), None);
        assert_eq!(parse_epoch_output("date: invalid option\n"), None);
    }
}
