//! Host side: runs every test against every transport and writes a Markdown
//! table. A test that hangs is a failure, never a stuck run.

use crate::pattern::Pattern;
use crate::{start_mux, Halves, Launcher, Opts, Transport};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Barrier, Mutex};
use std::time::{Duration, Instant};

const MIB: u64 = 1024 * 1024;
/// Failed in the first run on both Windows versions: a property of `wsl.exe`,
/// reported as such and not counted, so that a red job means something new.
const LIMITS: [(&str, &str); 2] = [
    ("proc", "half-close: guest finishes first, we keep sending"),
    ("proc", "host program killed, guest command ignores stdin"),
];
type Outcome = Result<String, String>;

struct Report {
    file: Mutex<Option<std::fs::File>>,
    failures: std::sync::atomic::AtomicUsize,
}
impl Report {
    fn line(&self, text: &str) {
        println!("{text}");
        if let Some(file) = &mut *self.file.lock().unwrap() {
            let _ = writeln!(file, "{text}");
        }
    }

    /// `measure`: a number with no right answer, so never called a pass.
    fn run(&self, mode: &str, name: &str, seconds: u64, measure: bool, test: impl FnOnce() -> Outcome + Send + 'static) {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(test));
            let _ = tx.send(result.unwrap_or_else(|_| Err("test program panicked".into())));
        });
        let outcome = rx
            .recv_timeout(Duration::from_secs(seconds))
            .unwrap_or_else(|_| Err(format!("no result after {seconds} s")));
        let (status, detail) = match outcome {
            Ok(detail) if measure => ("measured", detail),
            Ok(detail) => ("pass", detail),
            Err(detail) if LIMITS.contains(&(mode, name)) => ("**no** (known limit)", detail),
            Err(detail) => {
                self.failures.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                ("**FAIL**", detail)
            }
        };
        self.line(&format!("| {mode} | {name} | {status} | {detail} |"));
    }
}

fn text(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn start(t: &Transport, port: u16, job: &str) -> io::Result<Halves> {
    let (r, mut w) = t.open(port)?;
    writeln!(w, "{job}")?;
    w.flush()?;
    Ok((r, w))
}

fn ask(t: &Transport, port: u16, job: &str) -> Result<String, String> {
    let (mut r, w) = start(t, port, job).map_err(text)?;
    let mut out = String::new();
    r.read_to_string(&mut out).map_err(text)?;
    drop(w);
    Ok(out)
}

fn percentiles(mut times: Vec<Duration>) -> String {
    times.sort();
    let at = |p: usize| times[(times.len() - 1) * p / 100].as_secs_f64() * 1000.0;
    format!("median {:.2} ms, 95% {:.2} ms, worst {:.2} ms (n={})", at(50), at(95), at(100), times.len())
}

fn download(t: &Transport, port: u16, bytes: u64) -> Result<Duration, String> {
    let begun = Instant::now();
    let (mut r, _w) = start(t, port, &format!("send {bytes} 7")).map_err(text)?;
    let (mut pattern, mut scratch, mut total) = (Pattern::new(7), Vec::new(), 0u64);
    let mut buf = vec![0u8; 64 * 1024];
    // Stops at the last byte, not at end of file: one `wsl.exe` per stream
    // passes no end of file on while the guest process still runs. That has a
    // test of its own.
    while total < bytes {
        let n = r.read(&mut buf).map_err(text)?;
        if n == 0 {
            break;
        }
        if !pattern.matches(&buf[..n], &mut scratch) {
            return Err(format!("corrupt near byte {total}"));
        }
        total += n as u64;
    }
    if total != bytes {
        return Err(format!("got {total} of {bytes} bytes"));
    }
    Ok(begun.elapsed())
}

fn upload(t: &Transport, port: u16, bytes: u64) -> Result<Duration, String> {
    let begun = Instant::now();
    let (mut r, mut w) = start(t, port, "sink 9").map_err(text)?;
    let mut pattern = Pattern::new(9);
    let mut buf = vec![0u8; 64 * 1024];
    let mut left = bytes;
    while left > 0 {
        let n = (left as usize).min(buf.len());
        pattern.fill(&mut buf[..n]);
        w.write_all(&buf[..n]).map_err(text)?;
        left -= n as u64;
    }
    // The guest answers only after it sees our end of file.
    w.finish();
    let mut report = String::new();
    r.read_to_string(&mut report).map_err(text)?;
    if report.trim() != format!("{bytes} intact eof") {
        return Err(format!("guest reported: {}", report.trim()));
    }
    Ok(begun.elapsed())
}

/// Send `payload`, get it back, compare, with both directions open.
fn echo(t: &Transport, port: u16, payload: Vec<u8>) -> Result<(), String> {
    let (mut r, mut w) = start(t, port, "echo").map_err(text)?;
    let sent = Arc::new(payload);
    let copy = sent.clone();
    let writer = std::thread::spawn(move || {
        let result = w.write_all(&copy);
        w.finish();
        result
    });
    let mut back = Vec::new();
    r.read_to_end(&mut back).map_err(text)?;
    writer.join().unwrap().map_err(text)?;
    if back != *sent {
        let at = back.iter().zip(sent.iter()).position(|(a, b)| a != b);
        return Err(format!("sent {} bytes, got {}, first difference at {at:?}", sent.len(), back.len()));
    }
    Ok(())
}

fn rate(runs: Vec<Duration>, bytes: u64) -> String {
    let mut mbs: Vec<f64> = runs.iter().map(|d| bytes as f64 / 1e6 / d.as_secs_f64()).collect();
    mbs.sort_by(f64::total_cmp);
    format!("median {:.0} MB/s ({:.0} to {:.0}, {} runs of {} MiB)", mbs[mbs.len() / 2], mbs[0], mbs[mbs.len() - 1], mbs.len(), bytes / MIB)
}

/// Run `n` at the same moment; returns the slowest.
fn together(n: usize, job: impl Fn(usize) -> Result<(), String> + Send + Sync + 'static) -> Result<Duration, String> {
    let (job, gate) = (Arc::new(job), Arc::new(Barrier::new(n + 1)));
    let threads: Vec<_> = (0..n)
        .map(|i| {
            let (job, gate) = (job.clone(), gate.clone());
            std::thread::spawn(move || {
                gate.wait();
                job(i)
            })
        })
        .collect();
    gate.wait();
    let begun = Instant::now();
    let errors: Vec<String> = threads.into_iter().filter_map(|t| t.join().unwrap().err()).collect();
    match errors.first() {
        None => Ok(begun.elapsed()),
        Some(first) => Err(format!("{} of {n} failed; first: {first}", errors.len())),
    }
}

fn pings(t: &Transport, port: u16, n: usize) -> Result<Vec<Duration>, String> {
    let (mut r, mut w) = start(t, port, "echo").map_err(text)?;
    let mut buf = [0u8; 64];
    let mut times = Vec::new();
    for i in 0..=n {
        let begun = Instant::now();
        w.write_all(&buf).and_then(|_| w.flush()).map_err(text)?;
        r.read_exact(&mut buf).map_err(text)?;
        // The first one includes opening the stream.
        if i > 0 {
            times.push(begun.elapsed());
        }
    }
    Ok(times)
}

fn wsl_processes() -> String {
    if !cfg!(windows) {
        return "not measured here".into();
    }
    let mut parts = Vec::new();
    for image in ["wsl.exe", "wslhost.exe", "wslrelay.exe"] {
        let mut cmd = Command::new("tasklist");
        cmd.args(["/FI", &format!("IMAGENAME eq {image}"), "/FO", "CSV", "/NH"]);
        let out = cmd.output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        let kib: Vec<u64> = out
            .lines()
            .filter(|l| l.contains(image))
            .filter_map(|l| l.trim_end_matches('"').rsplit('"').next())
            .map(|m| m.chars().filter(char::is_ascii_digit).collect::<String>().parse().unwrap_or(0))
            .collect();
        parts.push(format!("{} {image} using {} MiB", kib.len(), kib.iter().sum::<u64>() / 1024));
    }
    parts.join(", ")
}

fn suite(report: &Arc<Report>, t: &Transport, port: u16) {
    let mode = t.name();
    let many = if mode == "proc" { 30 } else { 300 };
    macro_rules! run {
        ($name:expr, $secs:expr, $measure:expr, |$t:ident| $body:expr) => {{
            let $t = t.clone();
            report.run(mode, $name, $secs, $measure, move || $body);
        }};
    }

    run!("open a stream and get the first byte back", 120, true, |t| {
        let mut times = Vec::new();
        for _ in 0..many {
            let begun = Instant::now();
            let (mut r, mut w) = start(&t, port, "echo").map_err(text)?;
            w.write_all(b"x").and_then(|_| w.flush()).map_err(text)?;
            r.read_exact(&mut [0u8]).map_err(text)?;
            times.push(begun.elapsed());
        }
        Ok(percentiles(times))
    });
    run!("64-byte round trip on an open stream", 60, true, |t| Ok(percentiles(pings(&t, port, 1000)?)));
    run!("the same round trip during a large download", 120, true, |t| {
        let (stop, stopped) = mpsc::channel::<()>();
        let bulk = t.clone();
        let (mut r, _w) = start(&bulk, port, "flood").map_err(text)?;
        let flood = std::thread::spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            while stopped.try_recv().is_err() && matches!(r.read(&mut buf), Ok(n) if n > 0) {}
        });
        std::thread::sleep(Duration::from_millis(300));
        let times = pings(&t, port, 300);
        let _ = stop.send(());
        let _ = flood.join();
        Ok(percentiles(times?))
    });
    run!("download, 1 stream, checked", 180, true, |t| {
        Ok(rate((0..5).map(|_| download(&t, port, 128 * MIB)).collect::<Result<_, _>>()?, 128 * MIB))
    });
    run!("upload, 1 stream, checked", 180, true, |t| {
        Ok(rate((0..5).map(|_| upload(&t, port, 128 * MIB)).collect::<Result<_, _>>()?, 128 * MIB))
    });
    run!("download, 8 streams at once, checked", 180, true, |t| {
        let took = together(8, move |_| download(&t, port, 32 * MIB).map(drop))?;
        Ok(format!("{:.0} MB/s in total", 256.0 * MIB as f64 / 1e6 / took.as_secs_f64()))
    });
    run!("50 streams at once, 1 MiB echoed on each", 120, false, |t| {
        let took = together(50, move |i| {
            let mut payload = vec![0u8; MIB as usize];
            Pattern::new(i as u64).fill(&mut payload);
            echo(&t, port, payload)
        })?;
        Ok(format!("all correct in {:.2} s", took.as_secs_f64()))
    });
    run!("50 streams held open: Windows processes", 120, true, |t| {
        let mut held = Vec::new();
        for _ in 0..50 {
            let (mut r, w) = start(&t, port, "hold").map_err(text)?;
            r.read_exact(&mut [0u8]).map_err(text)?;
            held.push((r, w));
        }
        Ok(wsl_processes())
    });
    run!("one stream nobody reads does not stall 20 others", 60, false, |t| {
        let (r, _w) = start(&t, port, "flood").map_err(text)?;
        std::thread::sleep(Duration::from_millis(500));
        let took = together(20, move |i| {
            let mut payload = vec![0u8; MIB as usize];
            Pattern::new(i as u64).fill(&mut payload);
            echo(&t, port, payload)
        })?;
        drop(r);
        Ok(format!("20 MiB echoed in {:.2} s", took.as_secs_f64()))
    });
    run!("500 short streams, 20 at a time", 240, false, |t| {
        let begun = Instant::now();
        for _ in 0..25 {
            let t = t.clone();
            together(20, move |i| echo(&t, port, vec![i as u8; 2000]))?;
        }
        Ok(format!("{:.2} s", begun.elapsed().as_secs_f64()))
    });

    let all: Vec<u8> = (0..=255u8).cycle().take(256 * 512).collect();
    let mut random = vec![0u8; 16 * MIB as usize];
    Pattern::new(42).fill(&mut random);
    for (name, payload) in [
        ("every byte value", all),
        ("only NUL", vec![0; 200_000]),
        ("only CR", vec![b'\r'; 200_000]),
        ("only LF", vec![b'\n'; 200_000]),
        ("CR LF pairs", b"\r\n".repeat(100_000)),
        ("Ctrl-Z, Ctrl-D, Ctrl-C", b"\x1a\x04\x03".repeat(70_000)),
        ("UTF-16 text with BOM", b"\xff\xfeh\0i\0\r\0\n\0".repeat(20_000)),
        ("broken UTF-8", b"\xc3\x28\xf0\x28\x8c\xbc\xed\xa0\x80".repeat(20_000)),
        ("one byte", vec![0]),
        ("16 MiB random", random),
    ] {
        run!(&format!("binary safety: {name}"), 60, false, |t| echo(&t, port, payload).map(|_| "identical both ways".into()));
    }

    run!("half-close: we finish first, guest still answers", 30, false, |t| {
        upload(&t, port, 3 * MIB).map(|_| "guest saw end of file, then replied".into())
    });
    run!("half-close: guest finishes first, we keep sending", 30, false, |t| {
        let (mut r, mut w) = start(&t, port, "bye 5").map_err(text)?;
        let mut bye = String::new();
        r.read_to_string(&mut bye).map_err(text)?;
        if bye != "bye" {
            return Err(format!("expected bye, got {bye:?}"));
        }
        let mut payload = vec![0u8; 2 * MIB as usize];
        Pattern::new(5).fill(&mut payload);
        w.write_all(&payload).map_err(text)?;
        w.finish();
        std::thread::sleep(Duration::from_millis(700));
        let last = ask(&t, port, "last")?;
        let want = format!("{} intact eof", 2 * MIB);
        if last == want { Ok("we saw its end of file and it got the rest".into()) } else { Err(format!("guest reported {last:?}")) }
    });
    run!("a port with no listener is refused", 30, false, |t| {
        let begun = Instant::now();
        match t.open(9).and_then(|(mut r, _w)| r.read(&mut [0u8])) {
            Ok(0) | Err(_) => Ok(format!("ended after {:.0} ms", begun.elapsed().as_secs_f64() * 1000.0)),
            Ok(n) => Err(format!("read {n} bytes from nothing")),
        }
    });
}

const IDLE: Duration = Duration::from_secs(75);

/// Runs beside the other tests, on a connection of its own so that it is
/// really idle.
fn idle(t: Transport, port: u16) -> std::thread::JoinHandle<Outcome> {
    std::thread::spawn(move || {
        let (mut r, mut w) = start(&t, port, "echo").map_err(text)?;
        std::thread::sleep(IDLE);
        w.write_all(b"still").and_then(|_| w.flush()).map_err(text)?;
        let mut back = [0u8; 5];
        r.read_exact(&mut back).map_err(text)?;
        if &back == b"still" { Ok("yes".into()) } else { Err(format!("{back:?}")) }
    })
}

pub fn run(opts: &Opts) -> io::Result<()> {
    let port = opts.port("port");
    let report = Arc::new(Report {
        file: Mutex::new(opts.get("out").map(std::fs::File::create).transpose()?),
        failures: Default::default(),
    });
    let mut server = opts.launcher.spawn(&["server", &port.to_string()])?;
    let mut line = String::new();
    BufReader::new(server.stdout.take().unwrap()).read_line(&mut line)?;
    assert_eq!(line.trim(), "listening", "the guest server did not start");

    report.line("| Way in | Test | Result | Detail |");
    report.line("| --- | --- | --- | --- |");
    // On its own, so that prove.ps1 can check the distro just before it.
    if let Some(distro) = opts.get("terminate") {
        terminated(&report, port, &opts.launcher, distro);
        finish(&report, server);
    }
    let (watch, _watch_child) = start_mux(&opts.launcher)?;
    let watch = Transport::Mux(watch);

    let (idle_mux, _idle_child) = start_mux(&opts.launcher)?;
    let mut idlers = vec![
        ("proc", idle(Transport::Proc(opts.launcher.clone()), port)),
        ("mux", idle(Transport::Mux(idle_mux), port)),
    ];
    if let Some(ip) = opts.get("guest-ip") {
        idlers.push(("tcp", idle(Transport::Tcp(ip.to_string()), port)));
        suite(&report, &Transport::Tcp(ip.to_string()), port);
    }
    suite(&report, &Transport::Proc(opts.launcher.clone()), port);
    let (mux, mut mux_child) = start_mux(&opts.launcher)?;
    suite(&report, &Transport::Mux(mux), port);
    let _ = mux_child.kill();

    {
        let launcher = opts.launcher.clone();
        report.run("mux", "start the one long-lived process", 60, true, move || {
            let mut times = Vec::new();
            for _ in 0..10 {
                let begun = Instant::now();
                let (mux, mut child) = start_mux(&launcher).map_err(text)?;
                echo(&Transport::Mux(mux), port, vec![1])?;
                times.push(begun.elapsed());
                let _ = child.kill();
                let _ = child.wait();
            }
            Ok(percentiles(times))
        });
    }

    for (mode, idler) in idlers {
        report.run(mode, "a stream idle for 75 s still works", 100, false, move || idler.join().unwrap());
    }
    kills(&report, &watch, port, &opts.launcher);
    finish(&report, server)
}

fn finish(report: &Report, mut server: std::process::Child) -> ! {
    let _ = server.kill();
    let failures = report.failures.load(std::sync::atomic::Ordering::SeqCst);
    println!("{failures} failed");
    std::process::exit(if failures == 0 { 0 } else { 1 });
}

/// `(held connections, leftover processes)` as the guest sees them.
fn count(watch: &Transport, port: u16) -> Result<(i64, i64), String> {
    let text = ask(watch, port, "count")?;
    let mut n = text.split(' ').map(|w| w.parse::<i64>().unwrap_or(-1));
    Ok((n.next().unwrap_or(-1), n.next().unwrap_or(-1)))
}

fn alive(pid: u32) -> bool {
    if cfg!(windows) {
        let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"]).output();
        out.is_ok_and(|o| String::from_utf8_lossy(&o.stdout).contains(&format!("\"{pid}\"")))
    } else {
        Command::new("kill").args(["-0", &pid.to_string()]).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
    }
}

struct Held {
    child: std::process::Child,
    lines: mpsc::Receiver<String>,
    pid: u32,
}

/// Start a second copy of this program that holds a stream open.
fn hold(launcher: &Launcher, port: u16, mode: &str, what: &str) -> Result<Held, String> {
    let mut child = Command::new(std::env::current_exe().map_err(text)?)
        .args(["holder", "--port", &port.to_string(), "--mode", mode, "--what", what, "--"])
        .args(&launcher.0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(text)?;
    let out = child.stdout.take().unwrap();
    let (tx, lines) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            let _ = tx.send(line);
        }
    });
    let ready = lines.recv_timeout(Duration::from_secs(30)).map_err(|_| "the holder never became ready")?;
    let pid = ready.trim_start_matches("ready ").parse().map_err(|_| ready.clone())?;
    Ok(Held { child, lines, pid })
}

fn kills(report: &Arc<Report>, watch: &Transport, port: u16, launcher: &Launcher) {
    for (mode, what, victim, name) in [
        ("mux", "hold", "host", "host program killed, stream idle"),
        ("mux", "flood", "host", "host program killed during a download"),
        ("proc", "hold", "host", "host program killed, stream idle"),
        ("proc", "flood", "host", "host program killed during a download"),
        ("mux", "hold", "wsl", "only wsl.exe killed"),
        ("proc", "hold", "wsl", "only wsl.exe killed"),
        ("proc", "sleep", "host", "host program killed, guest command ignores stdin"),
    ] {
        let (watch, launcher) = (watch.clone(), launcher.clone());
        report.run(mode, name, 90, false, move || {
            let before = count(&watch, port)?;
            let mut held = hold(&launcher, port, mode, what)?;
            std::thread::sleep(Duration::from_millis(500));
            let during = count(&watch, port)?;
            if cfg!(target_os = "linux") || cfg!(windows) {
                let expected = before.0 + i64::from(what != "sleep");
                if during.0 != expected || during.1 <= before.1 {
                    return Err(format!("the test is not set up: before {before:?}, during {during:?}"));
                }
            }
            let begun = Instant::now();
            if victim == "host" {
                held.child.kill().map_err(text)?;
                let _ = held.child.wait();
            } else {
                let mut cmd = if cfg!(windows) { Command::new("taskkill") } else { Command::new("kill") };
                if cfg!(windows) { cmd.args(["/F", "/PID", &held.pid.to_string()]) } else { cmd.args(["-9", &held.pid.to_string()]) };
                cmd.stdout(Stdio::null()).status().map_err(text)?;
            }
            let result = loop {
                let now = count(&watch, port)?;
                if now == before {
                    break Ok(format!("guest side clean after {:.0} ms", begun.elapsed().as_secs_f64() * 1000.0));
                }
                if begun.elapsed() > Duration::from_secs(20) {
                    break Err(format!("after 20 s the guest still has {} open connections and {} processes too many", now.0 - before.0, now.1 - before.1));
                }
                std::thread::sleep(Duration::from_millis(50));
            };
            let note = if victim == "host" {
                format!("wsl.exe {}", if alive(held.pid) { "STILL RUNNING" } else { "gone" })
            } else {
                match held.lines.recv_timeout(Duration::from_secs(5)) {
                    Ok(line) => format!("host program told: {line}"),
                    Err(_) => "host program NOT told within 5 s".into(),
                }
            };
            let _ = held.child.kill();
            result.map(|r| format!("{r}; {note}")).map_err(|r| format!("{r}; {note}"))
        });
    }
}

fn terminated(report: &Arc<Report>, port: u16, launcher: &Launcher, distro: &str) {
    let (launcher, distro) = (launcher.clone(), distro.to_string());
    report.run("mux", "distro terminated under an open stream", 60, false, move || {
        let mut held = hold(&launcher, port, "mux", "hold")?;
        let begun = Instant::now();
        Command::new("wsl.exe").args(["--terminate", &distro]).stdout(Stdio::null()).status().map_err(text)?;
        let line = held.lines.recv_timeout(Duration::from_secs(20)).map_err(|_| "host program not told within 20 s")?;
        let _ = held.child.kill();
        Ok(format!("host program told ({line}) after {:.0} ms", begun.elapsed().as_secs_f64() * 1000.0))
    });
}

/// Holds one stream open until killed; prints what it notices.
pub fn holder(opts: &Opts) -> io::Result<()> {
    let port = opts.port("port");
    let what = opts.get("what").unwrap_or("hold");
    if what == "sleep" {
        let mut child = opts.launcher.spawn(&["sleep", "31557"])?;
        println!("ready {}", child.id());
        child.wait()?;
        return Ok(());
    }
    let (transport, pid);
    let mut _keep = None;
    if opts.get("mode") == Some("mux") {
        let (mux, child) = start_mux(&opts.launcher)?;
        (transport, pid) = (Transport::Mux(mux), child.id());
        _keep = Some(child);
        let (mut r, _w) = start(&transport, port, what)?;
        watch_stream(&mut r, pid);
    } else {
        // Opened by hand: the process id is needed.
        let mut child = opts.launcher.spawn(&["pipe", &port.to_string()])?;
        pid = child.id();
        let mut w = child.stdin.take().unwrap();
        let mut r = child.stdout.take().unwrap();
        writeln!(w, "{what}")?;
        w.flush()?;
        watch_stream(&mut r, pid);
    }
    Ok(())
}

fn watch_stream(r: &mut dyn Read, pid: u32) {
    let mut buf = vec![0u8; 64 * 1024];
    let mut first = true;
    loop {
        match r.read(&mut buf) {
            Ok(0) => break println!("end of file"),
            Ok(_) if first => {
                first = false;
                println!("ready {pid}");
            }
            Ok(_) => {}
            Err(e) => break println!("error {:?}", e.kind()),
        }
    }
    let _ = io::stdout().flush();
    std::thread::sleep(Duration::from_secs(600));
}
