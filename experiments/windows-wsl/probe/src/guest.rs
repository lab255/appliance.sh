//! The side that runs inside the distro.

use crate::pattern::Pattern;
use crate::{copy, mux, tcp_halves, HalfWrite, Halves};
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Mutex;

/// Raw descriptors: std's stdout is line buffered.
#[cfg(unix)]
fn stdio() -> (std::fs::File, std::fs::File) {
    use std::os::fd::FromRawFd;
    unsafe { (std::fs::File::from_raw_fd(0), std::fs::File::from_raw_fd(1)) }
}
#[cfg(not(unix))]
fn stdio() -> (std::fs::File, std::fs::File) {
    panic!("guest commands run inside Linux");
}

fn dial(port: u16) -> io::Result<Halves> {
    tcp_halves(TcpStream::connect(("127.0.0.1", port))?)
}

/// Many streams on this process's stdin/stdout. Ends when stdin does, which is
/// how it notices that the host is gone.
pub fn agent() -> io::Result<()> {
    let (input, output) = stdio();
    mux::Mux::new(Box::new(output)).run(input, Some(dial));
    std::process::exit(0);
}

struct FileWrite(std::fs::File);
impl Write for FileWrite {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
impl HalfWrite for FileWrite {
    fn finish(self: Box<Self>) {}
    fn abort(self: Box<Self>) {}
}

/// One stream on this process's stdin/stdout.
pub fn pipe(port: u16) -> io::Result<()> {
    let target = dial(port)?;
    let (input, output) = stdio();
    crate::splice((Box::new(input), Box::new(FileWrite(output))), target);
    std::process::exit(0);
}

static HELD: AtomicI64 = AtomicI64::new(0);
static LAST: Mutex<String> = Mutex::new(String::new());

/// The program being reached. The first line of a connection picks a job.
pub fn server(port: u16) -> io::Result<()> {
    let listener = TcpListener::bind(("0.0.0.0", port))?;
    println!("listening");
    // Leave with the launcher, so a stopped test leaves nothing behind.
    std::thread::spawn(|| {
        let _ = io::copy(&mut io::stdin(), &mut io::sink());
        std::process::exit(0);
    });
    for stream in listener.incoming() {
        let stream = stream?;
        std::thread::spawn(move || {
            let _ = serve(stream);
        });
    }
    Ok(())
}

fn serve(mut stream: TcpStream) -> io::Result<()> {
    stream.set_nodelay(true)?;
    let mut line = Vec::new();
    let mut byte = [0u8];
    while stream.read(&mut byte)? == 1 && byte[0] != b'\n' {
        line.push(byte[0]);
    }
    let line = String::from_utf8_lossy(&line).into_owned();
    let mut words = line.split(' ');
    let job = words.next().unwrap_or_default();
    let mut number = || words.next().and_then(|w| w.parse::<u64>().ok()).unwrap_or(0);
    let mut buf = vec![0u8; 64 * 1024];
    match job {
        "echo" => {
            let mut writer = stream.try_clone()?;
            copy(&mut stream, &mut writer)?;
        }
        "send" => {
            let (mut left, seed) = (number(), number());
            let mut pattern = Pattern::new(seed);
            while left > 0 {
                let n = (left as usize).min(buf.len());
                pattern.fill(&mut buf[..n]);
                stream.write_all(&buf[..n])?;
                left -= n as u64;
            }
        }
        "sink" => {
            let report = drain(&mut stream, number());
            writeln!(stream, "{report}")?;
        }
        // Close our sending side first, then keep reading.
        "bye" => {
            let seed = number();
            stream.write_all(b"bye")?;
            stream.shutdown(std::net::Shutdown::Write)?;
            let report = drain(&mut stream, seed);
            *LAST.lock().unwrap() = report;
        }
        "last" => stream.write_all(LAST.lock().unwrap().as_bytes())?,
        "hold" => {
            HELD.fetch_add(1, Ordering::SeqCst);
            let _ = stream.write_all(b"h");
            while matches!(stream.read(&mut buf), Ok(n) if n > 0) {}
            HELD.fetch_sub(1, Ordering::SeqCst);
        }
        "flood" => {
            HELD.fetch_add(1, Ordering::SeqCst);
            while stream.write_all(&buf).is_ok() {}
            HELD.fetch_sub(1, Ordering::SeqCst);
        }
        "count" => {
            let text = format!("{} {}", HELD.load(Ordering::SeqCst), leftovers());
            stream.write_all(text.as_bytes())?;
        }
        other => eprintln!("server: unknown job {other:?}"),
    }
    Ok(())
}

fn drain(stream: &mut TcpStream, seed: u64) -> String {
    let (mut pattern, mut scratch, mut total, mut good) = (Pattern::new(seed), Vec::new(), 0u64, true);
    let mut buf = vec![0u8; 64 * 1024];
    let end = loop {
        match stream.read(&mut buf) {
            Ok(0) => break "eof",
            Ok(n) => {
                good &= pattern.matches(&buf[..n], &mut scratch);
                total += n as u64;
            }
            Err(_) => break "error",
        }
    };
    format!("{total} {} {end}", if good { "intact" } else { "CORRUPT" })
}

/// Guest processes that belong to a host-side launch.
fn leftovers() -> usize {
    let Ok(entries) = std::fs::read_dir("/proc") else { return 0 };
    entries
        .flatten()
        .filter_map(|e| std::fs::read(e.path().join("cmdline")).ok())
        .filter(|raw| {
            let args: Vec<&[u8]> = raw.split(|b| *b == 0).collect();
            matches!(args.get(1), Some(&b"agent" | &b"pipe" | &b"sleep"))
        })
        .count()
}
