//! Dev-server ports: what a dev VM is listening on, mirrored to this
//! computer's `localhost` on the same port number.
//!
//! Dialling the guest's address is not enough. Most dev servers (Vite,
//! Next, Rails, …) listen on the guest's own loopback, and projects
//! hard-code `http://localhost:5173` in cookies, CORS and redirect URLs.
//! So each connection goes over vsock to a small guest agent that
//! connects from *inside* the VM, and the host side listens on the same
//! number.
//!
//! Two VMs often want the same number (two branches of one project). The
//! first gets `localhost:5173`; both answer at
//! `http://<vm>.appliance.localhost:5173`, because whichever VM holds a
//! port reads the address the browser asked for and hands the connection
//! to that VM. When the holder stops, another takes the port over.
//!
//! `http://<vm>.appliance.localhost` without a number is not handled here
//! but by the gateway (`gateway.rs`), as is announcing `.appliance.local`.
//!
//! Opt-in per VM (`VmSpec::forward_ports`): the guest decides which
//! ports exist, so a VM the user has not opted in never binds anything
//! here. Binds `127.0.0.1` only, never a privileged port, and never a
//! port something on this computer already answers on.

// Only macOS mirrors ports so far; the rules are tested everywhere.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// Most ports one VM may mirror; the guest controls the list.
const MAX_FORWARDS: usize = 64;
/// How far past a taken port to look for a free one.
const NEARBY: u16 = 100;
/// Polls a port may be missing before its listener goes, so a dev server
/// restarting does not lose its place.
const MISSED_POLLS: u8 = 5;

/// Where a browser finds Appliance itself: the two ways back from a sign-in
/// (`packages/credhelper/src/able.rs`), and its page
/// (`packages/shell/src/serve/ways.ts`). A browser keeps what a page stores by
/// its address, so no VM is ever there, also while nothing of Appliance is.
const APPLIANCE: std::ops::RangeInclusive<u16> = 43103..=43105;

/// What every VM's own address ends in. Browsers and curl send all of
/// `*.localhost` to this computer without any setup.
pub const DOMAIN: &str = ".appliance.localhost";
/// Also answered, by sending the browser to `DOMAIN`.
pub const LOCAL_DOMAIN: &str = ".appliance.local";
/// Longest request head read to find the address it asks for.
const MAX_HEAD: usize = 16 * 1024;

/// The VM's own address, when its name can be one.
pub fn hostname(vm: &str) -> Option<String> {
    is_label(vm).then(|| format!("{vm}{DOMAIN}"))
}

pub fn is_label(name: &str) -> bool {
    (1..=63).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !name.starts_with('-')
        && !name.ends_with('-')
}

/// What the first bytes of a connection say about where it should go.
#[derive(Debug, PartialEq, Eq)]
enum Asked {
    /// More bytes are needed to tell.
    Unknown,
    /// Plain `localhost`, or not HTTP at all.
    Nobody,
    Vm(String),
    /// Asked by its `.local` name; the address to go to instead.
    Elsewhere(String),
}

fn asked_for(head: &[u8]) -> Asked {
    // A request line starts with an upper-case method and a space.
    let method = head.iter().take_while(|b| b.is_ascii_uppercase()).count();
    if method > 10 || (method < head.len() && (method == 0 || head[method] != b' ')) {
        return Asked::Nobody;
    }
    let text = String::from_utf8_lossy(head);
    // Only whole lines: a name cut in half would be a different one.
    let mut lines = text.split_inclusive('\n').filter(|line| line.ends_with('\n'));
    let page = lines.next().and_then(|line| line.split_whitespace().nth(1)).filter(|page| page.starts_with('/')).unwrap_or("/");
    for line in &mut lines {
        let line = line.trim_end();
        if line.is_empty() {
            return Asked::Nobody;
        }
        let Some((key, value)) = line.split_once(':') else { continue };
        if key.eq_ignore_ascii_case("host") {
            let host = value.trim().to_ascii_lowercase();
            let (host, port) = match host.rsplit_once(':') {
                Some((name, port)) => (name, port.parse::<u16>().ok()),
                None => (host.as_str(), None),
            };
            if let Some(vm) = host.strip_suffix(LOCAL_DOMAIN).filter(|vm| is_label(vm)) {
                let port = port.map(|port| format!(":{port}")).unwrap_or_default();
                return Asked::Elsewhere(format!("http://{vm}{DOMAIN}{port}{page}"));
            }
            return match host.strip_suffix(DOMAIN) {
                Some(vm) if is_label(vm) => Asked::Vm(vm.to_string()),
                _ => Asked::Nobody,
            };
        }
    }
    if head.len() >= MAX_HEAD {
        Asked::Nobody
    } else {
        Asked::Unknown
    }
}

/// Guest ports that belong to the VM itself (k3s, the control plane, the
/// boot handoff), which would only be noise in a list of dev servers.
fn is_platform_port(port: u16) -> bool {
    matches!(port, 2379..=2382 | 6443 | 6444 | 10010 | 10248..=10259)
        || port == crate::guest::KUBECONFIG_PORT
        || port == crate::guest::BUILDKITD_GUEST_PORT
        || port == crate::guest::API_SERVER_GUEST_PORT
        || crate::spec::RESERVED_HOST_PORTS.contains(&port)
        || crate::spec::NODEPORT_FORWARD_RANGE.contains(&port)
}

/// One mirrored port: `localhost:<local>` here reaches `<guest>` there.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Forward {
    pub guest: u16,
    pub local: u16,
    /// Also at `<vm>.appliance.localhost:<guest>`: this VM or another
    /// one holds that port here.
    #[serde(default)]
    pub named: bool,
}

/// Dev-server ports in the text of `/proc/net/tcp` and `/proc/net/tcp6`.
pub fn parse_listeners(text: &str) -> BTreeSet<u16> {
    text.lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let (slot, local, _remote, state) =
                (fields.next()?, fields.next()?, fields.next()?, fields.next()?);
            // 0A is TCP_LISTEN.
            if !slot.ends_with(':') || state != "0A" {
                return None;
            }
            u16::from_str_radix(local.rsplit_once(':')?.1, 16).ok()
        })
        .filter(|port| *port >= 1024 && !is_platform_port(*port))
        .collect()
}

/// The port to use here for a guest port: the same number, else the next
/// one nothing is using.
fn pick_local(guest: u16, mut free: impl FnMut(u16) -> bool) -> Option<u16> {
    (guest..=guest.saturating_add(NEARBY)).find(|port| free(*port))
}

/// Try until it works, the error is not worth another go, or `patience`
/// runs out. Only for steps that have not sent anything yet.
pub fn keep_trying<T, E>(patience: Duration, again: impl Fn(&E) -> bool, mut attempt: impl FnMut() -> Result<T, E>) -> Result<T, E> {
    let started = Instant::now();
    let mut pause = Duration::from_millis(5);
    loop {
        match attempt() {
            Err(e) if again(&e) && started.elapsed() < patience => std::thread::sleep(pause),
            done => return done,
        }
        pause = (pause * 2).min(Duration::from_millis(100));
    }
}

/// How long a connection waits for a place, here and in the relay: one that
/// waited longer there would be for a caller that is gone.
pub const WAIT_FOR_SLOT: Duration = Duration::from_secs(30);

/// A fixed number of places; `take` waits for one to come free.
#[derive(Clone)]
pub struct Slots(Arc<(Mutex<usize>, Condvar)>);

/// One place, given back when dropped.
pub struct Slot(Slots);

impl Slots {
    pub fn new(most: usize) -> Self {
        Slots(Arc::new((Mutex::new(most), Condvar::new())))
    }

    pub fn take(&self, patience: Duration) -> Option<Slot> {
        let (free, freed) = &*self.0;
        let (mut free, waited) = freed.wait_timeout_while(free.lock().unwrap(), patience, |free| *free == 0).unwrap();
        if waited.timed_out() {
            return None;
        }
        *free -= 1;
        Some(Slot(self.clone()))
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let (free, freed) = &*(self.0).0;
        *free.lock().unwrap() += 1;
        freed.notify_one();
    }
}

/// Which guest ports to open and close after one poll. `missed` carries
/// how many polls each open port has been absent for.
fn reconcile(
    open: &BTreeSet<u16>,
    listening: &BTreeSet<u16>,
    missed: &mut BTreeMap<u16, u8>,
) -> (Vec<u16>, Vec<u16>) {
    missed.retain(|port, _| open.contains(port) && !listening.contains(port));
    let mut close = Vec::new();
    for port in open.difference(listening) {
        let polls = missed.entry(*port).or_insert(0);
        *polls += 1;
        if *polls >= MISSED_POLLS {
            close.push(*port);
            missed.remove(port);
        }
    }
    let room = MAX_FORWARDS.saturating_sub(open.len() - close.len());
    let start = listening.difference(open).copied().take(room).collect();
    (start, close)
}

/// The forwards a running VM has right now.
pub fn current(status_file: &Path) -> Vec<Forward> {
    std::fs::read_to_string(status_file)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn set_enabled(name: &str, enabled: bool) -> Result<()> {
    let Some(mut spec) = crate::store::load_spec(name)? else {
        bail!("VM '{name}' does not exist");
    };
    if enabled && !spec.dev {
        bail!("VM '{name}' is not a development VM — start it with `appliance vm dev up` first");
    }
    if spec.forward_ports != enabled {
        spec.forward_ports = enabled;
        crate::store::save_spec(&spec).context("save the VM's settings")?;
    }
    Ok(())
}

pub fn set_web_port(name: &str, port: u16) -> Result<()> {
    let Some(mut spec) = crate::store::load_spec(name)? else {
        bail!("VM '{name}' does not exist");
    };
    if spec.web_port != Some(port) {
        spec.web_port = Some(port);
        crate::store::save_spec(&spec).context("save the VM's settings")?;
    }
    Ok(())
}

/// The guest port to open when an address has no number: the one that was
/// chosen, or the only one there is.
pub fn web_port(chosen: Option<u16>, forwards: &[Forward]) -> Option<u16> {
    match (chosen, forwards) {
        (Some(port), _) => Some(port),
        (None, [only]) => Some(only.guest),
        _ => None,
    }
}

/// The VM's address without a port number, when it works right now.
/// Another program may have port 80 on this computer.
pub fn web_address(spec: &crate::spec::VmSpec, forwards: &[Forward]) -> Option<String> {
    let port = web_port(spec.web_port, forwards)?;
    if !forwards.iter().any(|forward| forward.guest == port) {
        return None;
    }
    let host = hostname(&spec.name)?;
    #[cfg(target_os = "macos")]
    if crate::gateway::is_running() {
        return Some(format!("http://{host}"));
    }
    let _ = host;
    None
}

#[cfg(target_os = "macos")]
pub use mirror::{forward, is_answered, spawn};

/// A VM's own process holds about eight files per open connection, and
/// one started from the Dock may hold 256 in all.
#[cfg(target_os = "macos")]
pub fn raise_file_limit() {
    const OPEN_MAX: u64 = 10240; // the most macOS accepts here
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) == 0 && limit.rlim_cur < OPEN_MAX {
            limit.rlim_cur = limit.rlim_max.min(OPEN_MAX);
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
        }
    }
}

#[cfg(target_os = "macos")]
mod mirror {
    use super::*;
    use crate::spec::VmPaths;
    use std::io::{ErrorKind, Read, Write};
    use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
    use std::os::fd::AsRawFd;
    use std::os::unix::net::UnixStream;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::mpsc::RecvTimeoutError;

    const POLL: Duration = Duration::from_secs(1);
    /// How long a browser may be silent after the VM's side is done. The guest's
    /// socat waits as long (`-t 30`).
    const LAST_WORDS: Duration = Duration::from_secs(30);

    struct Open {
        local: u16,
        named: bool,
        _server: Server,
    }

    /// A listener and the thread that accepts for it, until dropped.
    struct Server {
        running: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for Server {
        fn drop(&mut self) {
            self.running.store(false, Ordering::Release);
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    /// Mirror a VM's dev-server ports for as long as its host process
    /// lives. Re-reads the setting every poll, so turning it on or off
    /// needs no restart.
    pub fn spawn(name: String, agent: PathBuf, status_file: PathBuf) {
        let _ = std::fs::remove_file(&status_file);
        std::thread::spawn(move || {
            let mut open: BTreeMap<u16, Open> = BTreeMap::new();
            let mut missed = BTreeMap::new();
            loop {
                let before = forwards(&open);
                let enabled = matches!(crate::store::load_spec(&name), Ok(Some(spec)) if spec.forward_ports);
                if !enabled {
                    open.clear();
                } else if let Ok(listening) = listeners(&agent) {
                    let have = open.keys().copied().collect();
                    let (start, close) = reconcile(&have, &listening, &mut missed);
                    for port in close {
                        open.remove(&port);
                    }
                    for port in start {
                        if let Some(forward) = pick_local(port, is_free).and_then(|local| listen(port, local, &name, &agent)) {
                            open.insert(port, forward);
                        }
                    }
                    // The VM that held a port may have stopped since.
                    let elsewhere: Vec<u16> = open.iter().filter(|(guest, o)| o.local != **guest).map(|(guest, _)| *guest).collect();
                    let held = if elsewhere.is_empty() { BTreeSet::new() } else { held_by_others(&name) };
                    for port in elsewhere {
                        if held.contains(&port) {
                            open.entry(port).and_modify(|o| o.named = true);
                        } else if let Some(forward) = is_free(port).then(|| listen(port, port, &name, &agent)).flatten() {
                            open.insert(port, forward);
                        } else {
                            open.entry(port).and_modify(|o| o.named = false);
                        }
                    }
                }
                let now = forwards(&open);
                if now != before {
                    crate::bringup::hostlog(&format!("dev ports: {now:?}"));
                    write_status(&status_file, &now);
                }
                std::thread::sleep(POLL);
            }
        });
    }

    /// `127.0.0.1:<local>` here to `<guest>` at the VM's own address, for as
    /// long as its host process lives. `local` 0 takes any free port. Returns
    /// the port it listens on.
    ///
    /// Through the agent, because for a connection to the address itself
    /// macOS asks the person about the local network first.
    pub fn forward(local: u16, guest: u16, agent: PathBuf) -> Result<u16> {
        let listener = TcpListener::bind(("127.0.0.1", local)).with_context(|| format!("bind 127.0.0.1:{local}"))?;
        let port = listener.local_addr()?.port();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let agent = agent.clone();
                std::thread::spawn(move || {
                    let _ = dial(&agent, &format!("node {guest}")).and_then(|vm| Ok(splice(stream, vm)?));
                });
            }
        });
        Ok(port)
    }

    fn forwards(open: &BTreeMap<u16, Open>) -> Vec<Forward> {
        open.iter().map(|(guest, o)| Forward { guest: *guest, local: o.local, named: o.named }).collect()
    }

    /// Ports on this computer that other running VMs mirror to.
    fn held_by_others(name: &str) -> BTreeSet<u16> {
        let Ok(vms) = std::fs::read_dir(crate::store::vm_root()) else {
            return BTreeSet::new();
        };
        vms.flatten()
            .filter_map(|vm| vm.file_name().into_string().ok())
            .filter(|vm| vm != name && crate::store::read_live_pid(vm).is_some())
            .flat_map(|vm| current(&VmPaths::for_name(&vm).ports_status()))
            .map(|forward| forward.local)
            .collect()
    }

    fn write_status(file: &Path, forwards: &[Forward]) {
        if let Ok(text) = serde_json::to_string(forwards) {
            let _ = crate::fs_acl::write_secret_file(file, text.as_bytes());
        }
    }

    fn listeners(agent: &Path) -> Result<BTreeSet<u16>> {
        let mut stream = UnixStream::connect(agent)?;
        stream.set_read_timeout(Some(Duration::from_secs(5)))?;
        stream.write_all(b"list\n")?;
        let mut text = String::new();
        stream.read_to_string(&mut text)?;
        if !text.contains("local_address") {
            bail!("the VM's port agent is not answering");
        }
        Ok(parse_listeners(&text))
    }

    /// Nothing answers there and we can bind it. Binding alone is not
    /// proof: macOS lets 127.0.0.1 be bound under someone's wildcard
    /// listener, which would quietly take over their port.
    fn is_free(port: u16) -> bool {
        !APPLIANCE.contains(&port) && !is_answered(port) && TcpListener::bind(("127.0.0.1", port)).is_ok()
    }

    #[test]
    fn no_vm_gets_the_address_of_appliance() {
        // Whether or not something is there now.
        for port in [43103, 43104, 43105] {
            assert!(!is_free(port), "{port}");
        }
        // Nor does one whose own number just below is taken.
        let local = pick_local(43102, |port| port != 43102 && is_free(port)).unwrap();
        assert!(local > 43105, "{local}");
    }

    #[test]
    fn a_forward_goes_through_the_agent_and_passes_each_side_on() {
        let dir = std::env::temp_dir().join(format!("appliance-forward-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("a.sock");
        let agent = std::os::unix::net::UnixListener::bind(&sock).unwrap();
        let port = forward(0, 80, sock).unwrap();
        let guest = std::thread::spawn(move || {
            let (mut first, _) = agent.accept().unwrap();
            let mut asked = [0u8; 8];
            first.read_exact(&mut asked).unwrap();
            first.write_all(b"ok\nhello").unwrap();
            first.shutdown(Shutdown::Write).unwrap();
            let mut said = String::new();
            first.read_to_string(&mut said).unwrap();
            // The second one is turned away.
            let (mut second, _) = agent.accept().unwrap();
            second.write_all(b"no\n").unwrap();
            (String::from_utf8(asked.to_vec()).unwrap(), said)
        });
        let read = |stream: &mut TcpStream| {
            let mut text = String::new();
            let _ = stream.read_to_string(&mut text);
            text
        };
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client.write_all(b"GET").unwrap();
        client.shutdown(Shutdown::Write).unwrap();
        assert_eq!(read(&mut client), "hello");
        // What the agent says is never passed on as if the server said it.
        assert_eq!(read(&mut TcpStream::connect(("127.0.0.1", port)).unwrap()), "");
        assert_eq!(guest.join().unwrap(), ("node 80\n".to_string(), "GET".to_string()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A connection through `splice_until`, and both of its ends.
    #[cfg(test)]
    fn spliced(quiet: Duration) -> (TcpStream, UnixStream, std::sync::mpsc::Receiver<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (browser, (server, guest)) = (listener.accept().unwrap().0, UnixStream::pair().unwrap());
        client.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        server.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let (tx, ended) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = splice_until(browser, guest, quiet);
            let _ = tx.send(());
        });
        (client, server, ended)
    }

    #[test]
    fn a_side_that_is_done_sending_still_hears_the_other() {
        let (mut client, mut server, ended) = spliced(Duration::from_millis(600));
        let mut text = String::new();
        server.write_all(b"ready").unwrap();
        server.shutdown(Shutdown::Write).unwrap();
        client.read_to_string(&mut text).unwrap();
        assert_eq!(text, "ready");
        // Longer in all than the time for silence, which starts again each time.
        for _ in 0..5 {
            std::thread::sleep(Duration::from_millis(200));
            client.write_all(b"payload ").unwrap();
        }
        client.shutdown(Shutdown::Write).unwrap();
        text.clear();
        server.read_to_string(&mut text).unwrap();
        assert_eq!(text, "payload ".repeat(5));
        ended.recv_timeout(Duration::from_secs(10)).unwrap();

        let (mut client, mut server, ended) = spliced(Duration::from_millis(100));
        client.write_all(b"question").unwrap();
        client.shutdown(Shutdown::Write).unwrap();
        text.clear();
        server.read_to_string(&mut text).unwrap();
        // The time for silence is not for a server that thinks.
        std::thread::sleep(Duration::from_millis(500));
        server.write_all(b"answer").unwrap();
        drop(server);
        client.read_to_string(&mut text).unwrap();
        assert_eq!(text, "questionanswer");
        ended.recv_timeout(Duration::from_secs(10)).unwrap();
    }

    #[test]
    fn a_connection_ends_without_the_other_side() {
        // The VM's side is gone, and the browser neither sends nor hangs up.
        let (_client, server, ended) = spliced(Duration::from_millis(100));
        drop(server);
        ended.recv_timeout(Duration::from_secs(10)).unwrap();
        // The browser is gone, and the server goes on sending.
        let (client, mut server, ended) = spliced(Duration::from_secs(60));
        drop(client);
        while server.write_all(&[0; 1024]).is_ok() {}
        ended.recv_timeout(Duration::from_secs(10)).unwrap();
        // The browser resets, and the server is silent.
        let (client, _server, ended) = spliced(Duration::from_secs(60));
        let reset = libc::linger { l_onoff: 1, l_linger: 0 };
        let size = std::mem::size_of::<libc::linger>() as libc::socklen_t;
        unsafe { libc::setsockopt(client.as_raw_fd(), libc::SOL_SOCKET, libc::SO_LINGER, (&raw const reset).cast(), size) };
        drop(client);
        ended.recv_timeout(Duration::from_secs(10)).unwrap();
    }

    pub fn is_answered(port: u16) -> bool {
        let answers = |ip: std::net::IpAddr| {
            TcpStream::connect_timeout(&SocketAddr::new(ip, port), Duration::from_millis(200)).is_ok()
        };
        answers(std::net::Ipv4Addr::LOCALHOST.into()) || answers(std::net::Ipv6Addr::LOCALHOST.into())
    }

    fn listen(guest: u16, local: u16, name: &str, agent: &Path) -> Option<Open> {
        let listener = TcpListener::bind(("127.0.0.1", local)).ok()?;
        let (agent, name) = (agent.to_path_buf(), name.to_string());
        let server = serve(listener, move |stream| connect(stream, &name, &agent, guest, local))?;
        Some(Open { local, named: local == guest, _server: server })
    }

    fn serve(listener: TcpListener, handle: impl Fn(TcpStream) -> Result<()> + Send + Sync + 'static) -> Option<Server> {
        listener.set_nonblocking(true).ok()?;
        let running = Arc::new(AtomicBool::new(true));
        let (thread_running, handle) = (running.clone(), Arc::new(handle));
        let thread = std::thread::spawn(move || {
            while thread_running.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let handle = handle.clone();
                        std::thread::spawn(move || {
                            let _ = handle(stream);
                        });
                    }
                    // Woken by the next connection: macOS queues only 128,
                    // which a page can fill during a plain sleep.
                    Err(e) if e.kind() == ErrorKind::WouldBlock => {
                        let mut poll = libc::pollfd { fd: listener.as_raw_fd(), events: libc::POLLIN, revents: 0 };
                        unsafe { libc::poll(&mut poll, 1, 50) };
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(100)),
                }
            }
        });
        Some(Server { running, thread: Some(thread) })
    }

    /// Take one connection to the VM it asks for: this one, unless it is
    /// HTTP for another VM's address.
    fn connect(browser: TcpStream, name: &str, agent: &Path, guest: u16, local: u16) -> Result<()> {
        let (asked, own) = hear(&browser, agent, guest)?;
        let target = match asked {
            Asked::Elsewhere(address) => return redirect(browser, &address),
            Asked::Vm(vm) if vm != name => {
                // Only a VM whose ports are open here at all.
                let shared = matches!(crate::store::load_spec(&vm), Ok(Some(spec)) if spec.forward_ports);
                let dialled = shared.then(|| dial(&VmPaths::for_name(&vm).ports_sock(), &format!("tcp {local}")).ok()).flatten();
                match dialled {
                    Some(stream) => stream,
                    None => return refuse(browser, &vm, local),
                }
            }
            _ => match own {
                Some(stream) => stream,
                None => dial(agent, &format!("tcp {guest}"))?,
            },
        };
        splice(browser, target)?;
        Ok(())
    }

    /// Wait for a connection to say where it is going, without taking what
    /// it says. When it stays silent, the VM's side is dialled to see
    /// whether that one speaks first.
    fn hear(browser: &TcpStream, agent: &Path, guest: u16) -> Result<(Asked, Option<UnixStream>)> {
        browser.set_nonblocking(false)?;
        let mut own: Option<UnixStream> = None;
        let mut head = vec![0u8; MAX_HEAD];
        let mut seen = 0;
        let started = Instant::now();
        browser.set_read_timeout(Some(Duration::from_millis(50)))?;
        let asked = loop {
            match browser.peek(&mut head) {
                Ok(0) => bail!("it hung up"),
                Ok(n) => {
                    let asked = asked_for(&head[..n]);
                    if asked != Asked::Unknown || (n == seen && started.elapsed() > Duration::from_secs(10)) {
                        break asked;
                    }
                    // A peek returns at once while part of a head waits.
                    if n == seen {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    seen = n;
                }
                Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                    // Silence is either a browser connecting ahead of time,
                    // whose address is still to come, or a protocol where
                    // the server speaks first. The server tells which.
                    if own.is_none() && started.elapsed() > Duration::from_millis(200) {
                        own = Some(dial(agent, &format!("tcp {guest}"))?);
                    }
                    if own.as_ref().is_some_and(has_data) {
                        break Asked::Nobody;
                    }
                }
                Err(e) => return Err(e.into()),
            }
        };
        browser.set_read_timeout(None)?;
        Ok((asked, own))
    }

    /// Whether the VM's side has sent something (or hung up).
    fn has_data(stream: &UnixStream) -> bool {
        let mut poll = libc::pollfd { fd: stream.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        unsafe { libc::poll(&mut poll, 1, 0) > 0 }
    }

    fn redirect(mut browser: TcpStream, address: &str) -> Result<()> {
        answer(&mut browser, "307 Temporary Redirect", &format!("Location: {address}\r\nCache-Control: no-store\r\n"), "")
    }

    fn refuse(mut browser: TcpStream, vm: &str, port: u16) -> Result<()> {
        answer(&mut browser, "502 Bad Gateway", "", &format!("Nothing is running at {vm}{DOMAIN}:{port}.\n"))
    }

    fn answer(browser: &mut TcpStream, status: &str, headers: &str, body: &str) -> Result<()> {
        // Read what was sent first: closing on unread bytes resets the
        // connection, and the browser would never show the message.
        let mut sent = vec![0u8; MAX_HEAD];
        browser.set_read_timeout(Some(Duration::from_millis(200)))?;
        let _ = browser.read(&mut sent);
        // In one piece, not one packet for each part.
        let whole = format!(
            "HTTP/1.1 {status}\r\n{headers}Content-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        browser.write_all(whole.as_bytes())?;
        let _ = browser.shutdown(Shutdown::Write);
        Ok(())
    }

    /// Ask the agent for a guest port (`tcp <port>` or `node <port>`). It answers `ok` before any of the
    /// server's bytes, so a refusal never reaches the browser as data.
    fn dial(agent: &Path, request: &str) -> Result<UnixStream> {
        // macOS refuses when the socket's queue is full, as if nobody were there.
        let full = |e: &std::io::Error| e.kind() == ErrorKind::ConnectionRefused;
        let mut stream = keep_trying(Duration::from_secs(2), full, || UnixStream::connect(agent))?;
        // Long enough to wait for a place when a page opens very many.
        stream.set_read_timeout(Some(WAIT_FOR_SLOT))?;
        // In one write: the agent reads a line, and the rest is the server's.
        stream.write_all(format!("{request}\n").as_bytes())?;
        let mut answer = [0u8; 3];
        stream.read_exact(&mut answer)?;
        if &answer != b"ok\n" {
            bail!("the VM refused `{request}`");
        }
        stream.set_read_timeout(None)?;
        Ok(stream)
    }

    fn splice(browser: TcpStream, guest: UnixStream) -> std::io::Result<()> {
        splice_until(browser, guest, LAST_WORDS)
    }

    /// Both ways at once. A side that is done sending may still listen, so a
    /// clean end closes that one direction only; an error ends both. Once the
    /// VM's side is done, silence for `quiet` ends the rest: a browser that
    /// never hangs up must not keep its slot.
    fn splice_until(browser: TcpStream, guest: UnixStream, quiet: Duration) -> std::io::Result<()> {
        let _ = browser.set_nodelay(true);
        let hang_up = {
            let (browser, guest) = (browser.try_clone()?, guest.try_clone()?);
            Arc::new(move || {
                let _ = browser.shutdown(Shutdown::Both);
                let _ = guest.shutdown(Shutdown::Both);
            })
        };
        let (mut browser_in, mut guest_out) = (browser.try_clone()?, guest.try_clone()?);
        let moved = Arc::new(AtomicU64::new(0));
        let (sent, hang_up_too) = (moved.clone(), hang_up.clone());
        let (done, up) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            let _done = done;
            match copy(&mut browser_in, &mut guest_out, &sent) {
                Ok(()) => drop(guest_out.shutdown(Shutdown::Write)),
                Err(_) => hang_up_too(),
            }
        });
        let (mut guest_in, mut browser_out) = (guest, browser);
        if copy(&mut guest_in, &mut browser_out, &AtomicU64::new(0)).is_err() {
            hang_up();
            return Ok(());
        }
        let _ = browser_out.shutdown(Shutdown::Write);
        loop {
            let before = moved.load(Ordering::Relaxed);
            match up.recv_timeout(quiet) {
                Err(RecvTimeoutError::Timeout) if moved.load(Ordering::Relaxed) != before => {}
                Err(RecvTimeoutError::Timeout) => {
                    hang_up();
                    return Ok(());
                }
                _ => return Ok(()),
            }
        }
    }

    /// Until `from` ends. Counts what `to` has taken.
    fn copy(from: &mut impl Read, to: &mut impl Write, moved: &AtomicU64) -> std::io::Result<()> {
        let mut buffer = vec![0u8; 64 * 1024];
        loop {
            match from.read(&mut buffer) {
                Ok(0) => return Ok(()),
                Ok(count) => {
                    to.write_all(&buffer[..count])?;
                    moved.fetch_add(count as u64, Ordering::Relaxed);
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROC: &str = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1
   1: 00000000:1389 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1
   2: 0100007F:1435 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 3 1
   3: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4 1
   4: 00000000:192B 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5 1
  sl  local_address                         remote_address                        st tx_queue
   0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000
   1: 00000000000000000000000000000000:1389 00000000000000000000000000000000:0000 0A 00000000:00000000
";

    fn set(ports: &[u16]) -> BTreeSet<u16> {
        ports.iter().copied().collect()
    }

    #[test]
    fn lists_loopback_and_public_listeners_once_without_connections_or_platform_ports() {
        // 22 is privileged, 6443 is the VM's own, 5173's connection is not a listener.
        assert_eq!(parse_listeners(PROC), set(&[3000, 5001, 5173]));
        assert!(parse_listeners("garbage\n0: x y 0A\n").is_empty());
    }

    #[test]
    fn keeps_the_same_number_unless_it_is_taken() {
        assert_eq!(pick_local(5173, |_| true), Some(5173));
        assert_eq!(pick_local(5173, |p| p > 5174), Some(5175));
        assert_eq!(pick_local(65535, |_| false), None);
    }

    #[test]
    fn a_restarting_server_keeps_its_port_and_a_stopped_one_loses_it() {
        let open = set(&[5173]);
        let mut missed = BTreeMap::new();
        for _ in 0..MISSED_POLLS - 1 {
            assert_eq!(reconcile(&open, &set(&[]), &mut missed), (vec![], vec![]));
        }
        // Back in time: the count starts again.
        assert_eq!(reconcile(&open, &set(&[5173]), &mut missed), (vec![], vec![]));
        for _ in 0..MISSED_POLLS - 1 {
            assert_eq!(reconcile(&open, &set(&[]), &mut missed), (vec![], vec![]));
        }
        assert_eq!(reconcile(&open, &set(&[3000]), &mut missed), (vec![3000], vec![5173]));
    }

    #[test]
    fn a_connection_goes_to_the_vm_its_address_names() {
        let head = |host: &str| format!("GET / HTTP/1.1\r\nAccept: */*\r\nhOst: {host}\r\n\r\n");
        let vm = |name: &str| Asked::Vm(name.into());
        assert_eq!(asked_for(head("formsg.appliance.localhost:5173").as_bytes()), vm("formsg"));
        assert_eq!(asked_for(head("FormSG-Dash.appliance.localhost").as_bytes()), vm("formsg-dash"));
        // The name becomes a folder name, so nothing but a plain label.
        for host in ["localhost:5173", "../x.appliance.localhost", "a.b.appliance.localhost", ".appliance.localhost", "[::1]:5173"] {
            assert_eq!(asked_for(head(host).as_bytes()), Asked::Nobody, "{host}");
        }
        // Cut anywhere before the end of the line, it is not known yet.
        let whole = head("formsg.appliance.localhost:5173");
        let end = whole.find("5173\r\n").unwrap() + 6;
        for cut in 0..end {
            assert_eq!(asked_for(&whole.as_bytes()[..cut]), Asked::Unknown, "{cut}");
        }
        assert_eq!(asked_for(&whole.as_bytes()[..end]), vm("formsg"));
        // Not HTTP: TLS, a MongoDB message, and a request without a host.
        assert_eq!(asked_for(&[0x16, 0x03, 0x01]), Asked::Nobody);
        assert_eq!(asked_for(&[0x3f, 0, 0, 0]), Asked::Nobody);
        assert_eq!(asked_for(b"GET / HTTP/1.0\r\n\r\n"), Asked::Nobody);
        assert_eq!(asked_for(&vec![b'A'; MAX_HEAD]), Asked::Nobody);
        assert_eq!(hostname("formsg").as_deref(), Some("formsg.appliance.localhost"));
        assert_eq!(hostname("My VM"), None);
    }

    #[test]
    fn a_guest_cannot_take_every_port_here() {
        let many: BTreeSet<u16> = (20000..21000).collect();
        let (start, _) = reconcile(&set(&[]), &many, &mut BTreeMap::new());
        assert_eq!(start.len(), MAX_FORWARDS);
    }

    #[test]
    fn a_dot_local_name_sends_the_browser_to_the_same_page_at_localhost() {
        let go = |line: &str, host: &str| match asked_for(format!("{line}\r\nHost: {host}\r\n\r\n").as_bytes()) {
            Asked::Elsewhere(address) => address,
            other => panic!("{other:?}"),
        };
        assert_eq!(go("GET /a?b=c HTTP/1.1", "formsg.appliance.local"), "http://formsg.appliance.localhost/a?b=c");
        assert_eq!(go("GET / HTTP/1.1", "FormSG.appliance.local:5173"), "http://formsg.appliance.localhost:5173/");
        // Never to an address the request made up.
        assert_eq!(go("GET http://evil.test/ HTTP/1.1", "formsg.appliance.local"), "http://formsg.appliance.localhost/");
        for host in ["a.b.appliance.local", "formsg.appliance.local.evil.test", "appliance.local"] {
            let head = format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n");
            assert_eq!(asked_for(head.as_bytes()), Asked::Nobody, "{host}");
        }
    }

    #[test]
    fn the_web_port_is_the_chosen_one_or_the_only_one() {
        let on = |guest| Forward { guest, local: guest, named: true };
        assert_eq!(web_port(Some(5173), &[on(1080), on(5173)]), Some(5173));
        assert_eq!(web_port(None, &[on(3000)]), Some(3000));
        assert_eq!(web_port(None, &[on(1080), on(5173)]), None);
        assert_eq!(web_port(None, &[]), None);
    }

    #[test]
    fn a_taken_slot_frees_up_when_dropped() {
        let slots = Slots::new(2);
        let soon = Duration::from_millis(20);
        let (first, _second) = (slots.take(soon).unwrap(), slots.take(soon).unwrap());
        // With all of them held, nobody waits for ever.
        assert!(slots.take(soon).is_none());
        let (tx, rx) = std::sync::mpsc::channel();
        let waiting = slots.clone();
        std::thread::spawn(move || tx.send(waiting.take(Duration::from_secs(20)).is_some()));
        assert!(rx.recv_timeout(Duration::from_millis(50)).is_err());
        drop(first);
        assert_eq!(rx.recv_timeout(Duration::from_secs(10)), Ok(true));
    }

    #[test]
    fn keeps_trying_only_while_it_may_help() {
        let mut tries = 0;
        let mut busy_twice = || {
            tries += 1;
            if tries < 3 { Err("busy") } else { Ok(tries) }
        };
        assert_eq!(keep_trying(Duration::from_secs(5), |_| true, &mut busy_twice), Ok(3));
        let mut tries = 0;
        let mut gone = || -> Result<(), &str> {
            tries += 1;
            Err("gone")
        };
        assert_eq!(keep_trying(Duration::from_secs(5), |e| *e == "busy", &mut gone), Err("gone"));
        assert_eq!(keep_trying(Duration::ZERO, |_| true, &mut gone), Err("gone"));
        assert_eq!(tries, 2);
    }
}
