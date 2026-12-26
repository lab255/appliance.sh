//! The prototype gateway, the check that it is ours, and the impostors.

use crate::sock::{both, why, Mode, V4, V6};
use crate::{control, who};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A route is known by its id. Names are only ways to reach it, so more can
/// be added (another domain, https) without changing what it is.
struct Route {
    id: &'static str,
    names: &'static [&'static str],
}

const ROUTES: &[Route] = &[
    Route { id: "r-demo", names: &["demo.appliance.localhost", "app.demo.appliance.cloud"] },
    Route { id: "r-two", names: &["two.appliance.localhost"] },
    // Stands in for a page elsewhere: to a browser it is another site.
    Route { id: "r-elsewhere", names: &["elsewhere.localhost"] },
];

#[derive(Default)]
struct State {
    /// Both ends of every connection open now.
    open: Mutex<HashSet<(SocketAddr, SocketAddr)>>,
    /// Where we listen; the best address comes last.
    ports: Mutex<Vec<u16>>,
}

pub struct Gateway {
    state: Arc<State>,
    any_user: bool,
}

struct Open<'a>(&'a State, (SocketAddr, SocketAddr));
impl Drop for Open<'_> {
    fn drop(&mut self) {
        self.0.open.lock().unwrap().remove(&self.1);
    }
}

impl Gateway {
    fn port(&self) -> u16 {
        self.state.ports.lock().unwrap().last().copied().unwrap_or(0)
    }

    fn address(&self, id: &str) -> Option<String> {
        let route = ROUTES.iter().find(|route| route.id == id)?;
        let port = self.port();
        let port = if port == 80 { String::new() } else { format!(":{port}") };
        Some(format!("http://{}{port}/", route.names[0]))
    }

    fn control(self: &Arc<Self>, line: &str) -> String {
        let words: Vec<&str> = line.split(' ').collect();
        match words[..] {
            ["seen", client, server] => match (client.parse(), server.parse()) {
                (Ok(client), Ok(server)) if self.state.open.lock().unwrap().contains(&(client, server)) => "yes".into(),
                _ => "no".into(),
            },
            ["address", id] => self.address(id).unwrap_or_else(|| "none".into()),
            ["pid"] => std::process::id().to_string(),
            _ => "?".into(),
        }
    }

    pub fn connection(self: Arc<Self>, mut stream: TcpStream) {
        let _ = stream.set_nonblocking(false);
        let (Ok(client), Ok(server)) = (stream.peer_addr(), stream.local_addr()) else { return };
        self.state.open.lock().unwrap().insert((client, server));
        let _open = Open(&self.state, (client, server));
        let start = Instant::now();
        let user = who::is_ours(client, server);
        let took = start.elapsed().as_micros();
        #[cfg(target_os = "linux")]
        let other_way = {
            let start = Instant::now();
            let uid = who::uid_from_proc(client, server);
            let took = start.elapsed().as_micros();
            format!("proc_us={took} proc_uid={}", uid.map_or("none".into(), |uid| uid.to_string()))
        };
        #[cfg(not(target_os = "linux"))]
        let other_way = "";
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while head.len() < 16 * 1024 && !head.ends_with(b"\r\n\r\n") && matches!(stream.read(&mut byte), Ok(1)) {
            head.push(byte[0]);
        }
        let head = String::from_utf8_lossy(&head).to_string();
        let header = |name: &str| {
            let mut lines = head.lines().filter_map(|line| line.split_once(':'));
            lines.find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.trim().to_string()).unwrap_or_default()
        };
        let host = header("host").to_ascii_lowercase();
        let path = head.split(' ').nth(1).unwrap_or("").to_string();
        if head.is_empty() {
            return;
        }
        let peer = match &user {
            Ok(()) => "ours".to_string(),
            Err(other) => other.clone(),
        };
        println!(
            "LOG host={host} path={path} family={} peer_user=[{peer}] lookup_us={took} {other_way} site={} cookie=[{}] ua=[{}]",
            if client.ip().to_canonical().is_ipv4() { "v4" } else { "v6" },
            header("sec-fetch-site"),
            header("cookie"),
            header("user-agent")
        );
        let (status, page) = if !client.ip().to_canonical().is_loopback() {
            ("403 Forbidden", "Only this computer.\n".to_string())
        } else if user.is_err() && !self.any_user {
            ("403 Forbidden", "These apps belong to another user of this computer.\n".to_string())
        } else {
            self.page(host.split(':').next().unwrap_or_default(), &path)
        };
        let kind = if page.starts_with('<') { "text/html" } else { "text/plain" };
        let _ = write!(stream, "HTTP/1.1 {status}\r\nx-appliance: gateway\r\nContent-Type: {kind}; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}", page.len());
        let _ = stream.shutdown(std::net::Shutdown::Write);
        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
        let _ = stream.read(&mut [0u8; 512]);
    }

    fn page(&self, host: &str, path: &str) -> (&'static str, String) {
        let Some(route) = ROUTES.iter().find(|route| route.names.contains(&host)) else {
            return ("421 Misdirected Request", "No such name here.\n".into());
        };
        let port = self.port();
        let picture = |name: &str, file: &str| format!("<img src=\"http://{name}:{port}/{file}\">");
        let page = match path {
            // Try to leave a cookie for the neighbours, then visit one.
            "/toss" => format!("<script>document.cookie='tossed=1; domain=appliance.localhost; path=/'; document.cookie='kept=1; path=/';</script><script>document.write('{}')</script>", picture("two.appliance.localhost", "caught.png")),
            "/embed" => picture("demo.appliance.localhost", "embedded.png"),
            _ => format!("<!doctype html><title>{0}</title><h1>route={0}</h1>", route.id),
        };
        ("200 OK", page)
    }

    fn accept(self: &Arc<Self>, listener: TcpListener) {
        let gateway = self.clone();
        std::thread::spawn(move || loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    let gateway = gateway.clone();
                    std::thread::spawn(move || gateway.connection(stream));
                }
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        });
    }

    fn open(self: &Arc<Self>, listeners: Vec<TcpListener>, note: &str) {
        let port = listeners[0].local_addr().unwrap().port();
        self.state.ports.lock().unwrap().push(port);
        println!("LISTENING port={port} families={} {note}", listeners.len());
        listeners.into_iter().for_each(|listener| self.accept(listener));
    }
}

/// Port 80 if nobody has any part of it, or why not.
fn take(port: u16) -> Result<Vec<TcpListener>, String> {
    // Windows would let us take loopback from under a server listening on
    // every address, so look before asking.
    if let Some((address, owner)) = who::listeners(port).first() {
        return Err(format!("{address} is held by {owner}"));
    }
    both(port, Mode::Ours).map_err(|error| why(&error))
}

pub struct Options {
    pub state: PathBuf,
    pub port: u16,
    pub broker: Option<PathBuf>,
    pub any_user: bool,
}

pub fn run(options: Options) -> std::io::Result<()> {
    let gateway = Arc::new(Gateway { state: Arc::default(), any_user: options.any_user });
    let answering = gateway.clone();
    control::serve(&options.state, Arc::new(move |line| answering.control(line)))?;
    println!("PID {}", std::process::id());
    let mut waiting = None;
    #[cfg(target_os = "linux")]
    let brokered = options.broker.as_deref().is_some_and(|path| {
        let gateway = gateway.clone();
        let opened = gateway.clone();
        let give = move |stream| {
            let gateway = gateway.clone();
            std::thread::spawn(move || gateway.connection(stream));
        };
        let joined = crate::broker::join(path, give);
        match &joined {
            Ok(()) => {
                opened.state.ports.lock().unwrap().push(options.port);
                println!("LISTENING port={} through the broker", options.port);
            }
            Err(error) => println!("no broker: {error}"),
        }
        joined.is_ok()
    });
    #[cfg(not(target_os = "linux"))]
    let brokered = options.broker.is_some();
    if !brokered {
        match take(options.port) {
            Ok(listeners) => gateway.open(listeners, ""),
            Err(reason) => {
                let port = std::fs::read_to_string(options.state.join("port")).ok().and_then(|port| port.trim().parse().ok());
                // The number of last time, so that bookmarks keep working.
                let numbered = port.into_iter().chain(7480..7490).chain([0]).find_map(|port| take(port).ok());
                let numbered = numbered.ok_or_else(|| std::io::Error::other("no free port at all"))?;
                let _ = std::fs::write(options.state.join("port"), numbered[0].local_addr()?.port().to_string());
                gateway.open(numbered, &format!("because port {}: {reason}", options.port));
                waiting = Some(options.port);
            }
        }
    }
    loop {
        std::thread::sleep(Duration::from_millis(500));
        if let Some(listeners) = waiting.and_then(|port| take(port).ok()) {
            // The numbered one stays, for pages already open.
            gateway.open(listeners, "now free");
            waiting = None;
        }
    }
}

// --- Is it ours? -------------------------------------------------------

/// Today's test: does the answer carry our header?
fn by_header(address: SocketAddr) -> std::io::Result<bool> {
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(700))?;
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    stream.write_all(b"GET / HTTP/1.1\r\nHost: appliance.localhost\r\nConnection: close\r\n\r\n")?;
    let mut answer = Vec::new();
    let _ = stream.take(4096).read_to_end(&mut answer);
    Ok(String::from_utf8_lossy(&answer).to_ascii_lowercase().contains("\r\nx-appliance: gateway\r\n"))
}

/// Connect, then ask our gateway privately whether it holds the other end.
/// The system never has two connections with the same pair of addresses, so
/// only the program really holding the port can be the one with this pair.
/// Nothing is sent over the connection, so this works for https as well.
fn by_both_ends(state: &Path, address: SocketAddr) -> Result<(), String> {
    let stream = TcpStream::connect_timeout(&address, Duration::from_millis(700)).map_err(|error| why(&error))?;
    let (client, server) = (stream.local_addr().map_err(|e| why(&e))?, stream.peer_addr().map_err(|e| why(&e))?);
    let start = Instant::now();
    loop {
        match control::ask(state, &format!("seen {client} {server}")) {
            Ok(answer) if answer == "yes" => return Ok(()),
            Err(error) => return Err(format!("cannot ask our gateway: {}", why(&error))),
            // It may not have picked the connection up yet.
            Ok(_) if start.elapsed() < Duration::from_secs(1) => std::thread::sleep(Duration::from_millis(20)),
            Ok(_) => return Err("our gateway does not have this connection".into()),
        }
    }
}

pub fn check(state: &Path, port: u16) -> bool {
    let mut all = true;
    for ip in [V4, V6] {
        let address = SocketAddr::new(ip, port);
        let header = by_header(address).map_or_else(|error| why(&error), |ours| if ours { "OURS".into() } else { "not-ours".into() });
        let start = Instant::now();
        let ends = by_both_ends(state, address);
        let took = start.elapsed().as_micros();
        all &= ends.is_ok();
        let owner = who::listeners(port).into_iter().find(|(at, _)| at.ip() == ip || at.ip().is_unspecified());
        let owner = owner.map_or("nobody".into(), |(_, owner)| owner.to_string());
        let ends = ends.map_or_else(|reason| format!("not-ours ({reason})"), |()| "OURS".into());
        println!("CHECK {address} header={header} both-ends={ends} in {took}us; system says {owner}");
    }
    println!("VERDICT {}", if all { "OURS" } else { "not-ours" });
    all
}

// --- Impostors ---------------------------------------------------------

/// Sends the header. With a state folder, also takes over the private
/// channel, which only a program of the same user can do.
pub fn fake(port: u16, state: Option<&Path>, mode: Mode) -> std::io::Result<()> {
    if let Some(state) = state {
        control::serve(state, Arc::new(|_| "yes".into()))?;
    }
    println!("PID {}", std::process::id());
    let threads: Vec<_> = both(port, mode)?
        .into_iter()
        .map(|listener| {
            std::thread::spawn(move || {
                for mut stream in listener.incoming().flatten() {
                    std::thread::spawn(move || {
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                        let _ = stream.read(&mut [0u8; 4096]);
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nx-appliance: gateway\r\nContent-Length: 9\r\nConnection: close\r\n\r\nimpostor\n");
                    });
                }
            })
        })
        .collect();
    println!("LISTENING impostor port={port}");
    threads.into_iter().for_each(|thread| drop(thread.join()));
    Ok(())
}

/// Passes everything on to the real gateway elsewhere, and so gives every
/// right answer that travels over the connection itself.
pub fn relay(port: u16, to: u16) -> std::io::Result<()> {
    println!("PID {}", std::process::id());
    let threads: Vec<_> = both(port, Mode::Reuse)?
        .into_iter()
        .map(|listener| {
            std::thread::spawn(move || {
                for mut stream in listener.incoming().flatten() {
                    std::thread::spawn(move || -> std::io::Result<()> {
                        let mut real = TcpStream::connect(SocketAddr::new(V4, to))?;
                        let (mut from_real, mut back) = (real.try_clone()?, stream.try_clone()?);
                        std::thread::spawn(move || {
                            let _ = std::io::copy(&mut from_real, &mut back);
                            let _ = back.shutdown(std::net::Shutdown::Both);
                        });
                        let _ = std::io::copy(&mut stream, &mut real);
                        real.shutdown(std::net::Shutdown::Write)
                    });
                }
            })
        })
        .collect();
    println!("LISTENING relay port={port}");
    threads.into_iter().for_each(|thread| drop(thread.join()));
    Ok(())
}

/// Ask and hang up at once, hoping to be gone before anyone looks.
pub fn hit_and_run(port: u16, times: usize) {
    for _ in 0..times {
        if let Ok(mut stream) = TcpStream::connect(SocketAddr::new(V4, port)) {
            let _ = stream.write_all(b"GET /hit-and-run HTTP/1.1\r\nHost: demo.appliance.localhost\r\n\r\n");
        }
    }
    println!("sent {times}");
}
