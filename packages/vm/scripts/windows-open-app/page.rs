//! The app that windows-open-app.mjs opens. Every address answers with three
//! words: its version, when it was started, and the line it keeps on its
//! volume. `/write/<line>` changes that line.
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use std::{env, fs, process};

const LINE: &str = "/data/line";

extern "C" {
    fn signal(number: i32, handler: extern "C" fn(i32)) -> usize;
}

extern "C" fn end(_: i32) {
    process::exit(0);
}

fn main() {
    // The first process of a container gets no signal that it does not ask for.
    unsafe { signal(15, end) };
    let version = env::args().nth(1).expect("a version");
    let started = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    for stream in TcpListener::bind("0.0.0.0:8080").unwrap().incoming().flatten() {
        // Who only tries whether the port is open says nothing, and hangs up.
        if let Err(error) = answer(stream, &version, started) {
            eprintln!("{error}");
        }
    }
}

fn answer(mut stream: TcpStream, version: &str, started: u128) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    let mut request = [0; 1024];
    let length = stream.read(&mut request)?;
    let request = String::from_utf8_lossy(&request[..length]);
    let Some(path) = request.split(' ').nth(1) else { return Ok(()) };
    if let Some(line) = path.strip_prefix("/write/") {
        fs::write(LINE, line)?;
    }
    let body = format!("{version} {started} {}", fs::read_to_string(LINE).unwrap_or_default());
    let length = body.len();
    write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}")
}
