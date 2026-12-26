//! Throwaway probe for one question: can `http://<name>.appliance.localhost`
//! be safe and dependable on Windows and Linux? Not product code.

#[cfg(target_os = "linux")]
mod broker;
mod control;
mod matrix;
mod serve;
mod sock;
mod who;

use sock::{Mode, Tagged};
use std::net::{SocketAddr, ToSocketAddrs};
use std::path::PathBuf;
use std::time::Duration;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let option = |name: &str| args.iter().position(|arg| arg == name).and_then(|at| args.get(at + 1)).cloned();
    let number = |name: &str, otherwise: u16| option(name).map_or(otherwise, |value| value.parse().expect("a number"));
    let word = |at: usize| args.get(at).cloned().unwrap_or_default();
    let state = option("--state").map(PathBuf::from);
    let port = number("--port", 80);
    let end = |done: std::io::Result<()>| {
        if let Err(error) = done {
            println!("REFUSED {}", sock::why(&error));
            std::process::exit(1);
        }
    };
    match word(0).as_str() {
        "bind" => {
            let mut fine = true;
            for ip in [sock::V4, sock::V6] {
                let address = SocketAddr::new(ip, port);
                let bound = sock::listen(address, Mode::Ours, false);
                fine &= bound.is_ok();
                println!("bind {address}: {}", bound.map_or_else(|error| sock::why(&error), |_| "ok".into()));
            }
            std::process::exit(i32::from(!fine));
        }
        // hold <address> <options> <tag> [--dual] [--secs n]
        "hold" => {
            let address = SocketAddr::new(word(1).parse().expect("an address"), port);
            match sock::listen(address, Mode::parse(&word(2)), args.iter().any(|arg| arg == "--dual")) {
                Ok(listener) => {
                    let _open = Tagged::start(listener, &word(3));
                    println!("HOLDING {address} as {}\nPID {}", word(3), std::process::id());
                    std::thread::sleep(Duration::from_secs(number("--secs", 60).into()));
                }
                Err(error) => end(Err(error)),
            }
        }
        "ask" => println!("{}", sock::ask(SocketAddr::new(word(1).parse().expect("an address"), port))),
        "network-address" => println!("{}", sock::network_address().map_or("none".into(), |ip| ip.to_string())),
        "matrix" => matrix::run(port, &word(1)),
        "race" => matrix::race(port),
        "restart" => matrix::restart(port),
        "resolve" => match (word(1).as_str(), port).to_socket_addrs() {
            Ok(all) => println!("{}", all.map(|address| address.ip().to_string()).collect::<Vec<_>>().join(" ")),
            Err(error) => println!("does not resolve: {error}"),
        },
        "listeners" => who::listeners(port).iter().for_each(|(address, owner)| println!("{address} {owner}")),
        "serve" => end(serve::run(serve::Options {
            state: state.expect("--state"),
            port,
            broker: option("--broker").map(PathBuf::from),
            any_user: args.iter().any(|arg| arg == "--any-user"),
        })),
        "check" => std::process::exit(i32::from(!serve::check(&state.expect("--state"), port))),
        "control" => match control::ask(&state.expect("--state"), &args[args.len() - 1]) {
            Ok(answer) => println!("{answer}"),
            Err(error) => println!("REFUSED {}", sock::why(&error)),
        },
        "fake" => end(serve::fake(port, state.as_deref(), Mode::parse(&option("--mode").unwrap_or("reuse".into())))),
        "relay" => end(serve::relay(port, number("--to", 7480))),
        "hit-and-run" => serve::hit_and_run(port, 200),
        #[cfg(windows)]
        "reserve" => {
            let held = sock::reserve(port);
            if held.is_ok() {
                println!("HOLDING a reservation of {port}");
                std::thread::sleep(Duration::from_secs(number("--secs", 60).into()));
            }
            end(held.map(|_| ()))
        }
        #[cfg(windows)]
        "squat" => end(control::squat(&word(1))),
        #[cfg(target_os = "linux")]
        "broker" => broker::run(),
        other => panic!("unknown command {other:?}"),
    }
}
