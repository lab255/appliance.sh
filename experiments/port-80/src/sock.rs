//! Listening sockets with the options under test.

use socket2::{Domain, Protocol, Socket, Type};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub const V4: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
pub const V6: IpAddr = IpAddr::V6(Ipv6Addr::LOCALHOST);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    /// What `TcpListener`-like code gets with no options set.
    Plain,
    Reuse,
    /// Linux: SO_REUSEPORT. Windows has no such thing (treated as Reuse).
    ReusePort,
    /// Windows: SO_EXCLUSIVEADDRUSE. Elsewhere the default already is.
    Exclusive,
    /// What the gateway would use on this system.
    Ours,
}

impl Mode {
    pub fn parse(text: &str) -> Mode {
        match text {
            "reuse" => Mode::Reuse,
            "reuseport" => Mode::ReusePort,
            "exclusive" => Mode::Exclusive,
            "ours" => Mode::Ours,
            _ => Mode::Plain,
        }
    }
}

/// `dual`: an IPv6 wildcard that also takes IPv4.
pub fn bind(address: SocketAddr, mode: Mode, dual: bool) -> std::io::Result<Socket> {
    let socket = Socket::new(Domain::for_address(address), Type::STREAM, Some(Protocol::TCP))?;
    if address.is_ipv6() {
        socket.set_only_v6(!dual)?;
    }
    match mode {
        Mode::Plain => {}
        Mode::Reuse => socket.set_reuse_address(true)?,
        #[cfg(unix)]
        Mode::ReusePort => {
            socket.set_reuse_address(true)?;
            socket.set_reuse_port(true)?;
        }
        #[cfg(windows)]
        Mode::ReusePort => socket.set_reuse_address(true)?,
        // Unix: SO_REUSEADDR lets a restart ignore old connections, and a
        // second listener is refused all the same.
        #[cfg(unix)]
        Mode::Exclusive | Mode::Ours => socket.set_reuse_address(true)?,
        #[cfg(windows)]
        Mode::Exclusive | Mode::Ours => exclusive(&socket)?,
    }
    socket.bind(&address.into())?;
    Ok(socket)
}

#[cfg(windows)]
fn exclusive(socket: &Socket) -> std::io::Result<()> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::{setsockopt, SOL_SOCKET, SO_EXCLUSIVEADDRUSE};
    let on = 1i32.to_ne_bytes();
    let done = unsafe { setsockopt(socket.as_raw_socket() as usize, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, on.as_ptr(), 4) };
    (done == 0).then_some(()).ok_or_else(std::io::Error::last_os_error)
}

/// Set a port aside for as long as the socket lives, as Windows' own
/// virtual networks do with whole ranges.
#[cfg(windows)]
pub fn reserve(port: u16) -> std::io::Result<Socket> {
    use std::os::windows::io::AsRawSocket;
    use windows_sys::Win32::Networking::WinSock::WSAIoctl;
    const SIO_ACQUIRE_PORT_RESERVATION: u32 = 0x9800_0064;
    let socket = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP))?;
    let range = [port.to_be(), 1u16];
    let (mut answer, mut size) = ([0u64; 2], 0u32);
    let done = unsafe {
        WSAIoctl(
            socket.as_raw_socket() as usize,
            SIO_ACQUIRE_PORT_RESERVATION,
            range.as_ptr().cast(),
            4,
            answer.as_mut_ptr().cast(),
            16,
            &mut size,
            std::ptr::null_mut(),
            None,
        )
    };
    (done == 0).then_some(socket).ok_or_else(std::io::Error::last_os_error)
}

pub fn listen(address: SocketAddr, mode: Mode, dual: bool) -> std::io::Result<TcpListener> {
    let socket = bind(address, mode, dual)?;
    socket.listen(1024)?;
    Ok(socket.into())
}

/// No such address here, as on a computer with IPv6 turned off.
pub fn is_absent(error: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    error.kind() == ErrorKind::AddrNotAvailable || matches!(error.raw_os_error(), Some(97 | 10047 | 10049))
}

/// Both loopback addresses, or neither: whoever has the other one would
/// get part of the browsers' traffic.
pub fn both(port: u16, mode: Mode) -> std::io::Result<Vec<TcpListener>> {
    let first = listen(SocketAddr::new(V4, port), mode, false)?;
    let port = first.local_addr()?.port();
    match listen(SocketAddr::new(V6, port), mode, false) {
        Ok(second) => Ok(vec![first, second]),
        Err(error) if is_absent(&error) => Ok(vec![first]),
        Err(error) => Err(error),
    }
}

/// A listener that says its name to whoever connects, until dropped.
pub struct Tagged(Arc<AtomicBool>, Option<std::thread::JoinHandle<()>>);

impl Tagged {
    pub fn start(listener: TcpListener, tag: &str) -> Tagged {
        let stop = Arc::new(AtomicBool::new(false));
        let (seen, tag) = (stop.clone(), format!("{tag}\n"));
        listener.set_nonblocking(true).unwrap();
        let thread = std::thread::spawn(move || {
            while !seen.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let tag = tag.clone();
                        std::thread::spawn(move || {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                            let _ = stream.write_all(tag.as_bytes());
                            // The caller closes first, so no old connection
                            // of ours is left on the port.
                            let _ = stream.read(&mut [0u8; 64]);
                        });
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(3)),
                }
            }
        });
        Tagged(stop, Some(thread))
    }
}

impl Drop for Tagged {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
        let _ = self.1.take().unwrap().join();
    }
}

/// Who answers there: its tag, or `-` for nobody.
pub fn ask(address: SocketAddr) -> String {
    let answer = || -> std::io::Result<String> {
        let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(300))?;
        stream.set_read_timeout(Some(Duration::from_millis(1000)))?;
        let mut line = Vec::new();
        let mut byte = [0u8; 1];
        while line.len() < 200 && stream.read(&mut byte)? == 1 && byte[0] != b'\n' {
            line.push(byte[0]);
        }
        Ok(String::from_utf8_lossy(&line).trim().to_string())
    };
    match answer() {
        Ok(text) if text.is_empty() => "(silent)".into(),
        Ok(text) => text,
        Err(_) => "-".into(),
    }
}

/// This computer's address on its network. Nothing is sent.
pub fn network_address() -> Option<IpAddr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    socket.local_addr().ok().map(|address| address.ip()).filter(|ip| !ip.is_loopback())
}

pub fn why(error: &std::io::Error) -> String {
    match error.raw_os_error() {
        Some(code) => format!("error {code} ({:?})", error.kind()),
        None => format!("{error}"),
    }
}
