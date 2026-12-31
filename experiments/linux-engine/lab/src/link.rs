//! The host side of the guest's only network card.
//!
//!   engine <-> [this process: count, optionally drop] <-> product netstack
//!
//! The engine inherits exactly one datagram socket as fd 3 (or, with
//! `--vhost-user`, connects to a vhost-user-net device served here). Every
//! raw Ethernet frame therefore passes through this unprivileged process.

use anyhow::{bail, Context, Result};
use std::os::fd::RawFd;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::Arc;
use std::time::Duration;

#[derive(Default)]
struct Counters {
    out_frames: AtomicU64,
    out_bytes: AtomicU64,
    in_frames: AtomicU64,
    in_bytes: AtomicU64,
    arp: AtomicU64,
    tcp: AtomicU64,
    udp: AtomicU64,
    ipv6: AtomicU64,
    other: AtomicU64,
    dropped: AtomicU64,
}

impl Counters {
    fn json(&self) -> serde_json::Value {
        let g = |a: &AtomicU64| a.load(Relaxed);
        serde_json::json!({
            "guestToHostFrames": g(&self.out_frames), "guestToHostBytes": g(&self.out_bytes),
            "hostToGuestFrames": g(&self.in_frames), "hostToGuestBytes": g(&self.in_bytes),
            "arp": g(&self.arp), "tcp": g(&self.tcp), "udp": g(&self.udp),
            "ipv6": g(&self.ipv6), "other": g(&self.other), "droppedWhileCut": g(&self.dropped),
        })
    }
    fn classify(&self, f: &[u8]) {
        let kind = match (f.get(12), f.get(13), f.get(23)) {
            (Some(8), Some(6), _) => &self.arp,
            (Some(8), Some(0), Some(6)) => &self.tcp,
            (Some(8), Some(0), Some(17)) => &self.udp,
            (Some(0x86), Some(0xdd), _) => &self.ipv6,
            _ => &self.other,
        };
        kind.fetch_add(1, Relaxed);
    }
}

fn cloexec(fd: RawFd) {
    unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
}

fn pump(from: RawFd, to: RawFd, cut: Arc<AtomicBool>, seen: impl Fn(&[u8], bool) + Send + 'static) {
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 65600];
        loop {
            let n = unsafe { libc::recv(from, buf.as_mut_ptr().cast(), buf.len(), 0) };
            if n <= 0 {
                let e = std::io::Error::last_os_error();
                if n < 0 && matches!(e.raw_os_error(), Some(libc::EINTR)) {
                    continue;
                }
                std::thread::sleep(Duration::from_millis(5));
                continue;
            }
            let frame = &buf[..n as usize];
            let dropped = cut.load(Relaxed);
            seen(frame, dropped);
            if !dropped {
                unsafe { libc::send(to, frame.as_ptr().cast(), frame.len(), 0) };
            }
        }
    });
}

pub fn run(args: &[String]) -> Result<()> {
    let split = args.iter().position(|a| a == "--").context("missing --")?;
    let (opts, command) = (&args[..split], &args[split + 1..]);
    let name = opts.first().context("vm name")?;
    let opt = |key: &str| opts.iter().position(|a| a == key).and_then(|i| opts.get(i + 1)).cloned();
    let mac = opt("--mac").context("--mac")?;
    let stats = PathBuf::from(opt("--stats").context("--stats")?);
    let cut_file = PathBuf::from(opt("--cut").context("--cut")?);
    let pid_file = opt("--pid").context("--pid")?;

    // Two of the product's own links, joined by the counting pumps.
    let (stack_end, stack_peer) = crate::netstack::make_link()?;
    let (guest_peer, engine_end) = crate::netstack::make_link()?;
    for fd in [stack_end, stack_peer, guest_peer, engine_end] {
        cloexec(fd);
    }
    // make_link leaves its first end non-blocking; the pumps want to block.
    unsafe { libc::fcntl(guest_peer, libc::F_SETFL, 0) };

    let _netstack = crate::netstack::start(stack_end, crate::netstack::LinkConfig::for_guest_mac(name, &mac));

    let counters = Arc::new(Counters::default());
    let cut = Arc::new(AtomicBool::new(false));
    let c = counters.clone();
    pump(guest_peer, stack_peer, cut.clone(), move |f, dropped| {
        c.out_frames.fetch_add(1, Relaxed);
        c.out_bytes.fetch_add(f.len() as u64, Relaxed);
        c.classify(f);
        if dropped {
            c.dropped.fetch_add(1, Relaxed);
        }
    });
    let c = counters.clone();
    pump(stack_peer, guest_peer, cut.clone(), move |f, _| {
        c.in_frames.fetch_add(1, Relaxed);
        c.in_bytes.fetch_add(f.len() as u64, Relaxed);
    });
    let c = counters.clone();
    let stats_file = stats.clone();
    std::thread::spawn(move || loop {
        cut.store(cut_file.exists(), Relaxed);
        let _ = std::fs::write(&stats_file, c.json().to_string());
        std::thread::sleep(Duration::from_millis(50));
    });

    let mut child = std::process::Command::new(&command[0]);
    child.args(&command[1..]);
    if let Some(socket) = opt("--vhost-user") {
        #[cfg(target_os = "linux")]
        crate::vunet::serve(PathBuf::from(socket), engine_end)?;
        #[cfg(not(target_os = "linux"))]
        bail!("vhost-user is Linux only: {socket}");
    } else {
        unsafe {
            child.pre_exec(move || {
                // dup2 onto itself would keep CLOEXEC; go through a spare fd.
                let spare = libc::fcntl(engine_end, libc::F_DUPFD, 10);
                if spare < 0 || libc::dup2(spare, 3) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                libc::close(spare);
                Ok(())
            });
        }
    }
    let mut child = child.spawn().with_context(|| format!("spawn {}", command[0]))?;
    std::fs::write(pid_file, child.id().to_string())?;
    let status = child.wait()?;
    let _ = std::fs::write(&stats, counters.json().to_string());
    std::process::exit(status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0)));
}
