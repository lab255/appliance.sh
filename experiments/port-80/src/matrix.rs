//! Two listeners on one port, in both orders: who ends up answering?

use crate::sock::{ask, both, listen, network_address, why, Mode, Tagged, V4, V6};
use std::collections::BTreeSet;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener};

fn rival(port: u16, place: &str, mode: Mode) -> std::io::Result<TcpListener> {
    let (ip, dual) = match place {
        "0.0.0.0" => (Ipv4Addr::UNSPECIFIED.into(), false),
        "[::] both" => (Ipv6Addr::UNSPECIFIED.into(), true),
        "127.0.0.1" => (V4, false),
        _ => (V6, false),
    };
    listen(SocketAddr::new(ip, port), mode, dual)
}

fn answers(ip: std::net::IpAddr, port: u16, times: usize) -> String {
    let mut all = BTreeSet::from([ask(SocketAddr::new(ip, port))]);
    // Nobody there will not change; two on one port may take turns.
    if !all.contains("-") {
        all.extend((1..times).map(|_| ask(SocketAddr::new(ip, port))));
    }
    all.into_iter().collect::<Vec<_>>().join("+")
}

/// Every pairing within one user. Prints a table and one RESULT line per
/// group of rows.
pub fn run(port: u16, who: &str) {
    let lan = network_address();
    let third = if cfg!(windows) { Mode::Exclusive } else { Mode::ReusePort };
    println!("| our options | first | rival at | rival options | we hold it | rival holds it | 127.0.0.1 | ::1 | network address |");
    println!("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for ours_mode in [Mode::Ours, Mode::Plain] {
        for ours_first in [true, false] {
            let (mut cases, mut stolen, mut exposed, mut displaced, mut held) = (0, vec![], 0, vec![], 0);
            for place in ["0.0.0.0", "[::] both", "127.0.0.1", "[::1]"] {
                for rival_mode in [Mode::Plain, Mode::Reuse, third] {
                    let (ours, theirs);
                    if ours_first {
                        ours = both(port, ours_mode);
                        theirs = rival(port, place, rival_mode);
                    } else {
                        theirs = rival(port, place, rival_mode);
                        ours = both(port, ours_mode);
                    }
                    let state = |result: Result<(), String>| result.map_or_else(|error| error, |()| "yes".into());
                    let (we, they) = (state(ours.as_ref().map(|_| ()).map_err(why)), state(theirs.as_ref().map(|_| ()).map_err(why)));
                    let rival_was_in = theirs.is_ok();
                    let mut open: Vec<Tagged> = Vec::new();
                    open.extend(ours.into_iter().flatten().map(|listener| Tagged::start(listener, "ours")));
                    open.extend(theirs.into_iter().map(|listener| Tagged::start(listener, "rival")));
                    let (v4, v6) = (answers(V4, port, 5), answers(V6, port, 5));
                    let net = lan.map_or("?".into(), |ip| answers(ip, port, 1));
                    drop(open);
                    println!("| {ours_mode:?} | {} | {place} | {rival_mode:?} | {we} | {they} | {v4} | {v6} | {net} |", if ours_first { "ours" } else { "rival" });
                    cases += 1;
                    let case = format!("{place} {rival_mode:?}");
                    if we == "yes" {
                        held += 1;
                        if v4 != "ours" || v6 != "ours" {
                            stolen.push(case.clone());
                        }
                        if !ours_first && rival_was_in {
                            displaced.push(case);
                        }
                    }
                    if net.contains("ours") {
                        exposed += 1;
                    }
                }
            }
            let order = if ours_first { "gateway first" } else { "rival first" };
            let options = if ours_mode == Mode::Ours { "gateway's options" } else { "no options set" };
            let verdict = match (stolen.is_empty() && exposed == 0, ours_mode) {
                (_, Mode::Plain) => "INFO",
                (true, _) => "PASS",
                (false, _) => "FAIL",
            };
            println!(
                "RESULT|{verdict}|exclusive|{who}, {order}, {options}: nobody else answers on loopback while the gateway holds the port|{cases} pairings, held in {held}; others answered in {}: [{}]; reachable by network address in {exposed}; a listener that was there first lost loopback in: [{}]",
                stolen.len(),
                stolen.join(", "),
                displaced.join(", ")
            );
        }
    }
}

/// Bound but not listening yet, with a rival squeezing in between.
pub fn race(port: u16) {
    let address = SocketAddr::new(V4, port);
    let ours = crate::sock::bind(address, Mode::Ours, false);
    let theirs = listen(address, Mode::Reuse, false);
    let listening = ours.as_ref().map(|socket| socket.listen(16));
    let text = |ok: bool| if ok { "accepted" } else { "refused" };
    let (rival, us) = (theirs.is_ok(), matches!(listening, Ok(Ok(()))));
    let verdict = if rival && us { "FAIL" } else { "PASS" };
    println!("RESULT|{verdict}|exclusive|a rival listening between our bind and our listen: never both|rival {}, our listen {}", text(rival), text(us));
}

/// Stop with connections still open and take the port again at once.
pub fn restart(port: u16) {
    use std::io::{Read, Write};
    // A port each: the first one leaves old connections behind.
    for (mode, port) in [(Mode::Ours, port), (Mode::Plain, port + 1)] {
        let listener = match listen(SocketAddr::new(V4, port), mode, false) {
            Ok(listener) => listener,
            Err(error) => {
                println!("RESULT|FAIL|restart|{mode:?}: first start|{}", why(&error));
                continue;
            }
        };
        let mut client = std::net::TcpStream::connect(SocketAddr::new(V4, port)).unwrap();
        let (mut served, _) = listener.accept().unwrap();
        served.write_all(b"hello").unwrap();
        client.read_exact(&mut [0u8; 5]).unwrap();
        drop(served);
        drop(listener);
        let again = listen(SocketAddr::new(V4, port), mode, false);
        let verdict = match (&again, mode) {
            (Ok(_), _) => "PASS",
            (_, Mode::Ours) => "FAIL",
            _ => "INFO",
        };
        let options = if mode == Mode::Ours { "gateway's options" } else { "no options set" };
        println!("RESULT|{verdict}|restart|{options}: take the port again at once while a browser is still connected|{}", again.map_or_else(|error| why(&error), |_| "taken again".into()));
        drop(client);
    }
}
