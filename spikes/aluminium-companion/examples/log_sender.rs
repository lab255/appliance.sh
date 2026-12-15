//! `LogSender` probe, Aluminium only (no companion code): what a log shows
//! of text sent before its view mounts, after it is destroyed, and after
//! the same handle is mounted again. Read the result through AX.
//!
//! - `cargo run --example log_sender`: a worker sends `n=<i>` every 10 ms
//!   from the start. The view mounts at 1 s, goes at 3 s, returns at 4 s.
//! - `… -- held [KiB]`: that much (2048) is sent before the mount; 1 MiB is
//!   the hold limit. `NO_WRAP=0` wraps long lines; `MOUNT_NOW=1` mounts
//!   with the window instead of at 1 s; `MORE=1` keeps sending afterwards.
//! - `… -- flood`: 400,000 lines from 4 threads into a 5,000-line view,
//!   printing the longest gap between 16 ms UI ticks, idle and flooded.

use aluminium::prelude::*;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

fn main() -> Result<(), aluminium::AluError> {
    let mode = std::env::args().nth(1).unwrap_or_default();
    App::new()
        .window(Window::new("LogSender probe", move || ui(&mode)).size(700.0, 400.0))
        .run()
}

fn ui(mode: &str) -> View {
    let log = LogHandle::new();
    let sender = log.sender();
    let mounted = signal(mode == "flood" || std::env::var_os("MOUNT_NOW").is_some());
    let sent = Arc::new(AtomicU64::new(0));
    let cap = if mode == "flood" { 5000 } else { 0 };
    let t0 = Instant::now();

    match mode {
        "held" => {
            let s = sender.clone();
            let kib = std::env::args().nth(2).and_then(|k| k.parse().ok()).unwrap_or(2048);
            std::thread::spawn(move || {
                let (mut i, mut bytes) = (0u64, 0);
                while bytes < kib * 1024 {
                    let line = format!("n={i} {}", "x".repeat(80));
                    bytes += line.len() + 1;
                    s.append_line(line);
                    i += 1;
                }
                println!("[probe] held: sent n=0..={} ({bytes} bytes) before the mount", i - 1);
            })
            .join()
            .unwrap();
            if std::env::var_os("MORE").is_some() {
                let s = sender.clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(Duration::from_millis(200));
                    s.append_line("more");
                });
            }
        }
        "flood" => {
            for t in 0..4 {
                let s = sender.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(1));
                    let start = Instant::now();
                    for i in 0..100_000 {
                        s.append_line(format!("t={t} n={i} some build output"));
                    }
                    println!("[probe] flood: thread {t} sent in {:?}", start.elapsed());
                });
            }
        }
        _ => {
            let (s, sent) = (sender.clone(), sent.clone());
            std::thread::spawn(move || loop {
                let i = sent.fetch_add(1, Ordering::SeqCst);
                s.append_line(format!("n={i}"));
                std::thread::sleep(Duration::from_millis(10));
            });
        }
    }

    let (mut tick, mut last) = (0u32, Instant::now());
    let (mut idle, mut worst) = (Duration::ZERO, Duration::ZERO);
    let flood = mode == "flood";
    let remount = mode.is_empty();
    interval(16, move || {
        let at = t0.elapsed().as_millis();
        match at {
            0..400 => {}
            400..1000 => idle = idle.max(last.elapsed()),
            _ => worst = worst.max(last.elapsed()),
        }
        last = Instant::now();
        let step = match at {
            _ if flood => (at >= 6000) as u32,
            0..1000 => 0,
            1000..3000 => 1,
            3000..4000 if remount => 2,
            _ if remount => 3,
            _ => 1,
        };
        if step == tick {
            return;
        }
        tick = step;
        if flood {
            return println!("[probe] flood: longest UI gap {worst:?} (idle {idle:?})");
        }
        println!(
            "[probe] {at} ms: {}, next n={}, is_alive before: {}",
            if step == 2 { "unmount" } else { "mount" },
            sent.load(Ordering::SeqCst),
            sender.is_alive()
        );
        mounted.set(step != 2);
    })
    .detach();

    show(
        move || mounted.get(),
        move || {
            LogView::new(&log)
                .max_lines(cap)
                .wrap(std::env::var_os("NO_WRAP").is_some_and(|v| v == "0"))
                .width_percent(100.0)
                .into()
        },
    )
}
