//! Linux: a very small program, installed once, that systemd gives port 80.
//! It asks the kernel which user opened each connection and hands the open
//! connection to that user's gateway. It reads nothing from it, so names,
//! HTTP and TLS are not its business.

use crate::control::peer_uid;
use crate::who;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

type Users = Arc<Mutex<HashMap<u32, UnixStream>>>;

fn family(fd: RawFd) -> i32 {
    unsafe {
        let mut address: libc::sockaddr_storage = std::mem::zeroed();
        let mut size = std::mem::size_of_val(&address) as libc::socklen_t;
        libc::getsockname(fd, (&mut address as *mut libc::sockaddr_storage).cast(), &mut size);
        address.ss_family as i32
    }
}

pub fn run() {
    let count: i32 = std::env::var("LISTEN_FDS").ok().and_then(|count| count.parse().ok()).expect("started by systemd");
    let users = Users::default();
    let threads: Vec<_> = (3..3 + count)
        .map(|fd| {
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) };
            let owned = unsafe { OwnedFd::from_raw_fd(fd) };
            let users = users.clone();
            if family(fd) == libc::AF_UNIX {
                std::thread::spawn(move || register(UnixListener::from(owned), users))
            } else {
                std::thread::spawn(move || hand_out(TcpListener::from(owned), users))
            }
        })
        .collect();
    threads.into_iter().for_each(|thread| drop(thread.join()));
}

fn register(listener: UnixListener, users: Users) {
    for stream in listener.incoming().flatten() {
        if let Ok(uid) = peer_uid(&stream) {
            println!("user {uid} joined");
            users.lock().unwrap().insert(uid, stream);
        }
    }
}

fn hand_out(listener: TcpListener, users: Users) {
    let waiting = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming().flatten() {
        let (Ok(client), Ok(server)) = (stream.peer_addr(), stream.local_addr()) else { continue };
        let uid = who::uid_of_client(client, server).filter(|_| client.ip().to_canonical().is_loopback());
        let Some(uid) = uid else {
            println!("refused: no user for {client}");
            continue;
        };
        if waiting.fetch_add(1, Ordering::Relaxed) > 256 {
            waiting.fetch_sub(1, Ordering::Relaxed);
            continue;
        }
        let (users, waiting) = (users.clone(), waiting.clone());
        std::thread::spawn(move || {
            deliver(stream, uid, &users);
            waiting.fetch_sub(1, Ordering::Relaxed);
        });
    }
}

fn deliver(mut stream: TcpStream, uid: u32, users: &Users) {
    let start = Instant::now();
    // A gateway that is just starting, or that has yet to come back after
    // this program was updated, gets a moment.
    while start.elapsed() < Duration::from_secs(1) {
        let mut all = users.lock().unwrap();
        match all.get(&uid).map(|to| send(to, stream.as_raw_fd())) {
            Some(Ok(())) => return,
            Some(Err(_)) => drop(all.remove(&uid)),
            None => {}
        }
        drop(all);
        std::thread::sleep(Duration::from_millis(20));
    }
    println!("user {uid} has no gateway");
    let text = "Appliance is not running for this user.\n";
    let _ = write!(stream, "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}", text.len());
    let _ = stream.shutdown(std::net::Shutdown::Write);
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.read(&mut [0u8; 4096]);
}

#[repr(C, align(8))]
struct Space([u8; 64]);

fn send(to: &UnixStream, fd: RawFd) -> std::io::Result<()> {
    unsafe {
        let mut space = Space([0; 64]);
        let mut byte = [1u8];
        let mut part = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: 1 };
        let mut message: libc::msghdr = std::mem::zeroed();
        message.msg_iov = &mut part;
        message.msg_iovlen = 1;
        message.msg_control = space.0.as_mut_ptr().cast();
        message.msg_controllen = libc::CMSG_SPACE(4) as _;
        let extra = libc::CMSG_FIRSTHDR(&message);
        (*extra).cmsg_level = libc::SOL_SOCKET;
        (*extra).cmsg_type = libc::SCM_RIGHTS;
        (*extra).cmsg_len = libc::CMSG_LEN(4) as _;
        libc::CMSG_DATA(extra).cast::<RawFd>().write_unaligned(fd);
        // Never wait for a stuck gateway: others are being served too.
        let sent = libc::sendmsg(to.as_raw_fd(), &message, libc::MSG_DONTWAIT | libc::MSG_NOSIGNAL);
        (sent == 1).then_some(()).ok_or_else(std::io::Error::last_os_error)
    }
}

fn receive(from: &UnixStream) -> std::io::Result<TcpStream> {
    unsafe {
        let mut space = Space([0; 64]);
        let mut byte = [0u8];
        let mut part = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: 1 };
        let mut message: libc::msghdr = std::mem::zeroed();
        message.msg_iov = &mut part;
        message.msg_iovlen = 1;
        message.msg_control = space.0.as_mut_ptr().cast();
        message.msg_controllen = libc::CMSG_SPACE(4) as _;
        let got = libc::recvmsg(from.as_raw_fd(), &mut message, libc::MSG_CMSG_CLOEXEC);
        let extra = libc::CMSG_FIRSTHDR(&message);
        if got != 1 || extra.is_null() || (*extra).cmsg_type != libc::SCM_RIGHTS {
            return Err(std::io::Error::other("the broker hung up"));
        }
        let fd = libc::CMSG_DATA(extra).cast::<RawFd>().read_unaligned();
        Ok(OwnedFd::from_raw_fd(fd).into())
    }
}

fn connect(path: &Path) -> std::io::Result<UnixStream> {
    let stream = UnixStream::connect(path)?;
    // The socket was opened by systemd itself, or it is not the broker's.
    match peer_uid(&stream)? {
        0 => Ok(stream),
        uid => Err(std::io::Error::other(format!("not the system's broker but user {uid}'s"))),
    }
}

/// The gateway's side: receive this user's connections, for good.
pub fn join(path: &Path, give: impl Fn(TcpStream) + Send + 'static) -> std::io::Result<()> {
    let mut stream = connect(path)?;
    let path = path.to_path_buf();
    std::thread::spawn(move || loop {
        while let Ok(connection) = receive(&stream) {
            give(connection);
        }
        println!("broker gone, joining again");
        stream = loop {
            match connect(&path) {
                Ok(stream) => break stream,
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        };
    });
    Ok(())
}
