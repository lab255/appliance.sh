//! Throwaway experiment, not product code.
//!
//! Compares three ways for a Windows program to reach a TCP port inside a
//! WSL2 distro:
//!
//!   tcp   dial the guest's NAT address (what the engine does today)
//!   proc  one `wsl.exe` per stream, bytes on its stdin/stdout
//!   mux   one long-lived `wsl.exe`, many streams framed on its stdin/stdout
//!
//! The same source is built twice: for Windows (host side: `bench`, `forward`,
//! `holder`) and for Linux (guest side: `server`, `agent`, `pipe`).

mod bench;
mod guest;
mod mux;
mod pattern;

use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;

/// A write half that can be closed while the read half stays open.
pub trait HalfWrite: Write + Send {
    fn finish(self: Box<Self>);
    /// Give up on the whole stream, unblocking its read half too.
    fn abort(self: Box<Self>);
}
pub type Halves = (Box<dyn Read + Send>, Box<dyn HalfWrite>);

struct TcpWrite(TcpStream);
impl Write for TcpWrite {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
impl HalfWrite for TcpWrite {
    fn finish(self: Box<Self>) {
        let _ = self.0.shutdown(Shutdown::Write);
    }
    fn abort(self: Box<Self>) {
        let _ = self.0.shutdown(Shutdown::Both);
    }
}

/// Reads a child's stdout; the child goes away with it.
struct ChildRead(Child, std::process::ChildStdout);
impl Read for ChildRead {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.1.read(buf)
    }
}
impl Drop for ChildRead {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
struct ChildWrite(std::process::ChildStdin);
impl Write for ChildWrite {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}
impl HalfWrite for ChildWrite {
    fn finish(self: Box<Self>) {}
    fn abort(self: Box<Self>) {}
}

/// The command prefix that runs this program inside the guest.
#[derive(Clone)]
pub struct Launcher(pub Vec<String>);
impl Launcher {
    pub fn command(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(&self.0[0]);
        cmd.args(&self.0[1..]).args(args);
        no_window(&mut cmd);
        cmd
    }
    pub fn spawn(&self, args: &[&str]) -> io::Result<Child> {
        self.command(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
    }
}

/// Same flag the engine uses for its background `wsl.exe` calls.
pub fn no_window(_cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        _cmd.creation_flags(0x0800_0000);
    }
}

#[derive(Clone)]
pub enum Transport {
    Tcp(String),
    Proc(Launcher),
    Mux(Arc<mux::Mux>),
}
impl Transport {
    pub fn name(&self) -> &'static str {
        match self {
            Transport::Tcp(_) => "tcp",
            Transport::Proc(_) => "proc",
            Transport::Mux(_) => "mux",
        }
    }
    pub fn open(&self, port: u16) -> io::Result<Halves> {
        match self {
            Transport::Tcp(ip) => {
                let stream = TcpStream::connect((ip.as_str(), port))?;
                stream.set_nodelay(true)?;
                Ok((Box::new(stream.try_clone()?), Box::new(TcpWrite(stream))))
            }
            Transport::Proc(launcher) => {
                let mut child = launcher.spawn(&["pipe", &port.to_string()])?;
                let stdin = child.stdin.take().unwrap();
                let stdout = child.stdout.take().unwrap();
                Ok((Box::new(ChildRead(child, stdout)), Box::new(ChildWrite(stdin))))
            }
            Transport::Mux(mux) => mux.open(port),
        }
    }
}

/// Start the guest agent and speak frames over its stdin/stdout.
pub fn start_mux(launcher: &Launcher) -> io::Result<(Arc<mux::Mux>, Child)> {
    let mut child = launcher.spawn(&["agent"])?;
    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let mux = mux::Mux::new(Box::new(stdin));
    let reader = mux.clone();
    std::thread::spawn(move || reader.run(stdout, None));
    Ok((mux, child))
}

/// Copy both directions until each side has finished, keeping half-closes.
pub fn splice(a: Halves, b: Halves) {
    let (mut ar, mut aw) = a;
    let (mut br, mut bw) = b;
    let up = std::thread::spawn(move || {
        match copy(&mut ar, &mut bw) {
            Ok(_) => bw.finish(),
            Err(_) => bw.abort(),
        }
    });
    match copy(&mut br, &mut aw) {
        Ok(_) => aw.finish(),
        Err(_) => aw.abort(),
    }
    let _ = up.join();
}

pub fn copy(r: &mut dyn Read, w: &mut dyn Write) -> io::Result<u64> {
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0;
    loop {
        let n = r.read(&mut buf)?;
        if n == 0 {
            return Ok(total);
        }
        w.write_all(&buf[..n])?;
        w.flush()?;
        total += n as u64;
    }
}

pub fn tcp_halves(stream: TcpStream) -> io::Result<Halves> {
    stream.set_nodelay(true)?;
    Ok((Box::new(stream.try_clone()?), Box::new(TcpWrite(stream))))
}

/// `--key value` options, then `--` and the launcher.
pub struct Opts {
    pairs: Vec<(String, String)>,
    pub launcher: Launcher,
}
impl Opts {
    fn parse(args: &[String]) -> Self {
        let split = args.iter().position(|a| a == "--").unwrap_or(args.len());
        let pairs = args[..split]
            .chunks(2)
            .map(|p| (p[0].trim_start_matches("--").to_string(), p.get(1).cloned().unwrap_or_default()))
            .collect();
        Opts { pairs, launcher: Launcher(args.get(split + 1..).unwrap_or_default().to_vec()) }
    }
    pub fn get(&self, key: &str) -> Option<&str> {
        self.pairs.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }
    pub fn port(&self, key: &str) -> u16 {
        self.get(key).and_then(|v| v.parse().ok()).unwrap_or_else(|| panic!("--{key} <port> is required"))
    }
}

fn main() -> io::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let rest = args.get(1..).unwrap_or_default();
    match args.first().map(String::as_str) {
        Some("server") => guest::server(rest[0].parse().expect("port")),
        Some("agent") => guest::agent(),
        Some("pipe") => guest::pipe(rest[0].parse().expect("port")),
        // A guest command that never looks at its stdin.
        Some("sleep") => {
            std::thread::sleep(std::time::Duration::from_secs(rest[0].parse().expect("seconds")));
            Ok(())
        }
        Some("bench") => bench::run(&Opts::parse(rest)),
        Some("holder") => bench::holder(&Opts::parse(rest)),
        Some("forward") => forward(&Opts::parse(rest)),
        _ => {
            eprintln!("usage: wslprobe server|agent|pipe|sleep|bench|holder|forward ...");
            std::process::exit(2);
        }
    }
}

/// A local port whose connections go to a port inside the guest.
fn forward(opts: &Opts) -> io::Result<()> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", opts.port("listen")))?;
    let to = opts.port("to");
    let transport = match opts.get("mode") {
        Some("tcp") => Transport::Tcp(opts.get("guest-ip").expect("--guest-ip").to_string()),
        Some("proc") => Transport::Proc(opts.launcher.clone()),
        _ => Transport::Mux(start_mux(&opts.launcher)?.0),
    };
    println!("ready");
    for stream in listener.incoming() {
        let (stream, transport) = (stream?, transport.clone());
        std::thread::spawn(move || match transport.open(to) {
            Ok(guest) => {
                if let Ok(local) = tcp_halves(stream) {
                    splice(local, guest);
                }
            }
            Err(e) => eprintln!("open: {e}"),
        });
    }
    Ok(())
}
