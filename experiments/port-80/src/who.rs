//! Asking the system who is at an end of a connection, and who listens.

use std::net::SocketAddr;

#[derive(Debug, Clone)]
pub struct Owner {
    pub user: Option<String>,
    pub pid: Option<u32>,
    pub program: Option<String>,
}

impl std::fmt::Display for Owner {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let show = |value: Option<String>| value.unwrap_or_else(|| "?".into());
        write!(f, "user={} pid={} program={}", show(self.user.clone()), show(self.pid.map(|pid| pid.to_string())), show(self.program.clone()))
    }
}

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn plain(address: SocketAddr) -> SocketAddr {
    SocketAddr::new(address.ip().to_canonical(), address.port())
}

pub use system::*;

/// Whether the program that opened this connection runs as our user.
/// Anything unclear is a no.
pub fn is_ours(client: SocketAddr, server: SocketAddr) -> Result<(), String> {
    match (user_of_client(client, server), me()) {
        (Some(them), us) if them == us => Ok(()),
        (Some(them), _) => Err(format!("other user {them}")),
        (None, _) => Err("unknown".into()),
    }
}

#[cfg(target_os = "linux")]
mod system {
    use super::{plain, Owner};
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};

    struct Row {
        local: SocketAddr,
        remote: SocketAddr,
        listening: bool,
        uid: u32,
        inode: u64,
    }

    fn address(text: &str) -> Option<SocketAddr> {
        let (ip, port) = text.split_once(':')?;
        let port = u16::from_str_radix(port, 16).ok()?;
        let words: Option<Vec<[u8; 4]>> = (0..ip.len() / 8).map(|i| u32::from_str_radix(&ip[i * 8..i * 8 + 8], 16).ok().map(u32::to_ne_bytes)).collect();
        let bytes = words?.concat();
        let ip = match <[u8; 16]>::try_from(&bytes[..]) {
            Ok(v6) => Ipv6Addr::from(v6).into(),
            Err(_) => Ipv4Addr::from(<[u8; 4]>::try_from(&bytes[..]).ok()?).into(),
        };
        Some(SocketAddr::new(ip, port))
    }

    fn rows() -> Vec<Row> {
        let mut rows = Vec::new();
        for file in ["/proc/net/tcp", "/proc/net/tcp6"] {
            let text = std::fs::read_to_string(file).unwrap_or_default();
            rows.extend(text.lines().skip(1).filter_map(|line| {
                let field: Vec<&str> = line.split_whitespace().collect();
                Some(Row {
                    local: address(field.get(1)?)?,
                    remote: address(field.get(2)?)?,
                    listening: *field.get(3)? == "0A",
                    uid: field.get(7)?.parse().ok()?,
                    inode: field.get(9)?.parse().ok()?,
                })
            }));
        }
        rows
    }

    pub fn me() -> String {
        unsafe { libc::getuid() }.to_string()
    }

    /// Ask the kernel about this one connection (sock_diag), rather than
    /// read the list of all of them.
    pub fn uid_of_client(client: SocketAddr, server: SocketAddr) -> Option<u32> {
        match one(plain(client), plain(server)) {
            Ok(found) => found,
            Err(error) => {
                println!("sock_diag: {error}, reading /proc instead");
                uid_from_proc(client, server)
            }
        }
    }

    fn one(client: SocketAddr, server: SocketAddr) -> std::io::Result<Option<u32>> {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
        const SOCK_DIAG_BY_FAMILY: u16 = 20;
        // nlmsghdr (16) + inet_diag_req_v2 (56)
        let mut ask = Vec::with_capacity(72);
        ask.extend(72u32.to_ne_bytes());
        ask.extend(SOCK_DIAG_BY_FAMILY.to_ne_bytes());
        ask.extend((libc::NLM_F_REQUEST as u16).to_ne_bytes());
        ask.extend([0; 8]);
        ask.extend([if client.is_ipv4() { libc::AF_INET } else { libc::AF_INET6 } as u8, libc::IPPROTO_TCP as u8, 0, 0]);
        ask.extend(u32::MAX.to_ne_bytes());
        ask.extend(client.port().to_be_bytes());
        ask.extend(server.port().to_be_bytes());
        for address in [client, server] {
            let mut bytes = [0u8; 16];
            match address.ip() {
                std::net::IpAddr::V4(ip) => bytes[..4].copy_from_slice(&ip.octets()),
                std::net::IpAddr::V6(ip) => bytes = ip.octets(),
            }
            ask.extend(bytes);
        }
        ask.extend([0; 4]);
        ask.extend([0xff; 8]);
        let mut answer = [0u8; 1024];
        let got = unsafe {
            let fd = libc::socket(libc::AF_NETLINK, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, libc::NETLINK_SOCK_DIAG);
            if fd < 0 {
                return Err(std::io::Error::last_os_error());
            }
            let socket = OwnedFd::from_raw_fd(fd);
            if libc::send(socket.as_raw_fd(), ask.as_ptr().cast(), ask.len(), 0) != ask.len() as isize {
                return Err(std::io::Error::last_os_error());
            }
            libc::recv(socket.as_raw_fd(), answer.as_mut_ptr().cast(), answer.len(), 0)
        };
        let word = |at: usize| u32::from_ne_bytes(answer[at..at + 4].try_into().unwrap());
        let kind = u16::from_ne_bytes(answer[4..6].try_into().unwrap());
        if got >= 20 && i32::from(kind) == libc::NLMSG_ERROR {
            let error = std::io::Error::from_raw_os_error(-(word(16) as i32));
            return if error.kind() == std::io::ErrorKind::NotFound { Ok(None) } else { Err(error) };
        }
        if got < 88 || kind != SOCK_DIAG_BY_FAMILY {
            return Err(std::io::Error::other("an answer of an unknown kind"));
        }
        // inet_diag_msg: 4 + id (48), expires, rqueue, wqueue, uid, inode.
        // No inode: its program has already closed it, and the uid is empty.
        let (uid, inode) = (word(16 + 64), word(16 + 68));
        Ok((inode != 0).then_some(uid))
    }

    pub fn uid_from_proc(client: SocketAddr, server: SocketAddr) -> Option<u32> {
        let (client, server) = (plain(client), plain(server));
        rows()
            .into_iter()
            .find(|row| plain(row.local) == client && plain(row.remote) == server)
            // A socket its program has already closed is shown as root's.
            .filter(|row| row.inode != 0)
            .map(|row| row.uid)
    }

    pub fn user_of_client(client: SocketAddr, server: SocketAddr) -> Option<String> {
        uid_of_client(client, server).map(|uid| uid.to_string())
    }

    pub fn listeners(port: u16) -> Vec<(SocketAddr, Owner)> {
        rows()
            .into_iter()
            .filter(|row| row.listening && row.local.port() == port)
            .map(|row| {
                let pid = holder(row.inode);
                let program = pid.and_then(|pid| std::fs::read_link(format!("/proc/{pid}/exe")).ok()).map(|path| path.display().to_string());
                (row.local, Owner { user: Some(row.uid.to_string()), pid, program })
            })
            .collect()
    }

    /// Only finds processes this user may look into.
    fn holder(inode: u64) -> Option<u32> {
        let wanted = format!("socket:[{inode}]");
        std::fs::read_dir("/proc").ok()?.flatten().find_map(|entry| {
            let pid: u32 = entry.file_name().to_str()?.parse().ok()?;
            let mut open = std::fs::read_dir(entry.path().join("fd")).ok()?.flatten();
            open.any(|fd| std::fs::read_link(fd.path()).is_ok_and(|to| to.to_str() == Some(&wanted))).then_some(pid)
        })
    }
}

#[cfg(windows)]
mod system {
    use super::{plain, Owner};
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, MIB_TCP_STATE_LISTEN, TCP_TABLE_OWNER_PID_ALL,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};

    struct Row {
        local: SocketAddr,
        remote: SocketAddr,
        listening: bool,
        pid: u32,
    }

    /// The table for one family, as raw rows after its leading count.
    fn table<T: Copy>(family: u32) -> Vec<T> {
        let mut size = 64 * 1024u32;
        for _ in 0..8 {
            // u64s, so that the rows are aligned well enough to copy out.
            let mut buffer = vec![0u64; size as usize / 8 + 1];
            size = (buffer.len() * 8) as u32;
            let failed = unsafe { GetExtendedTcpTable(buffer.as_mut_ptr().cast(), &mut size, 0, family, TCP_TABLE_OWNER_PID_ALL, 0) };
            if failed == 0 {
                let start = buffer.as_ptr().cast::<u8>();
                let count = unsafe { start.cast::<u32>().read() } as usize;
                return (0..count).map(|i| unsafe { start.add(4 + i * std::mem::size_of::<T>()).cast::<T>().read_unaligned() }).collect();
            }
        }
        Vec::new()
    }

    fn rows() -> Vec<Row> {
        let port = |raw: u32| u16::from_be(raw as u16);
        let v4 = |ip: u32, raw| SocketAddr::new(Ipv4Addr::from(ip.to_ne_bytes()).into(), port(raw));
        let v6 = |ip: [u8; 16], raw| SocketAddr::new(Ipv6Addr::from(ip).into(), port(raw));
        let listen = MIB_TCP_STATE_LISTEN as u32;
        let mut rows: Vec<Row> = table::<MIB_TCPROW_OWNER_PID>(AF_INET as u32)
            .into_iter()
            .map(|row| Row {
                local: v4(row.dwLocalAddr, row.dwLocalPort),
                remote: v4(row.dwRemoteAddr, row.dwRemotePort),
                listening: row.dwState == listen,
                pid: row.dwOwningPid,
            })
            .collect();
        rows.extend(table::<MIB_TCP6ROW_OWNER_PID>(AF_INET6 as u32).into_iter().map(|row| Row {
            local: v6(row.ucLocalAddr, row.dwLocalPort),
            remote: v6(row.ucRemoteAddr, row.dwRemotePort),
            listening: row.dwState == listen,
            pid: row.dwOwningPid,
        }));
        rows
    }

    struct Handle(HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    pub fn sid_text(sid: *mut core::ffi::c_void) -> Option<String> {
        let mut text = std::ptr::null_mut();
        if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
            return None;
        }
        let length = (0..).take_while(|i| unsafe { *text.add(*i) } != 0).count();
        let sid = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, length) });
        unsafe { LocalFree(text.cast()) };
        Some(sid)
    }

    fn user_of(process: HANDLE) -> Option<String> {
        let mut token = std::ptr::null_mut();
        if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
            return None;
        }
        let token = Handle(token);
        let mut buffer = [0u64; 32];
        let mut size = std::mem::size_of_val(&buffer) as u32;
        let read = unsafe { GetTokenInformation(token.0, TokenUser, buffer.as_mut_ptr().cast(), size, &mut size) };
        (read != 0).then(|| unsafe { (*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid }).and_then(sid_text)
    }

    pub fn me() -> String {
        user_of(unsafe { GetCurrentProcess() }).unwrap_or_default()
    }

    fn user_of_pid(pid: u32) -> Option<String> {
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        (!process.is_null()).then_some(Handle(process)).and_then(|process| user_of(process.0))
    }

    pub fn user_of_client(client: SocketAddr, server: SocketAddr) -> Option<String> {
        let (client, server) = (plain(client), plain(server));
        let find = || rows().into_iter().find(|row| plain(row.local) == client && plain(row.remote) == server).map(|row| row.pid).filter(|pid| *pid != 0);
        let pid = find()?;
        let user = user_of_pid(pid)?;
        // Still the same one, so the number was not handed to a new process
        // between the two questions.
        (find() == Some(pid)).then_some(user)
    }

    pub fn listeners(port: u16) -> Vec<(SocketAddr, Owner)> {
        rows()
            .into_iter()
            .filter(|row| row.listening && row.local.port() == port)
            .map(|row| (row.local, Owner { user: user_of_pid(row.pid), pid: Some(row.pid), program: program(row.pid) }))
            .collect()
    }

    /// Works for every process, whoever runs it.
    fn program(pid: u32) -> Option<String> {
        if pid == 4 {
            return Some("System (HTTP.sys)".into());
        }
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snapshot == INVALID_HANDLE_VALUE {
            return None;
        }
        let snapshot = Handle(snapshot);
        let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = unsafe { Process32FirstW(snapshot.0, &mut entry) };
        while more != 0 {
            if entry.th32ProcessID == pid {
                let length = entry.szExeFile.iter().position(|unit| *unit == 0).unwrap_or(0);
                return Some(String::from_utf16_lossy(&entry.szExeFile[..length]));
            }
            more = unsafe { Process32NextW(snapshot.0, &mut entry) };
        }
        None
    }
}

/// Enough to compile and try the portable parts on a Mac.
#[cfg(not(any(target_os = "linux", windows)))]
mod system {
    use super::Owner;
    use std::net::SocketAddr;
    pub fn me() -> String {
        unsafe { libc::getuid() }.to_string()
    }
    pub fn user_of_client(_: SocketAddr, _: SocketAddr) -> Option<String> {
        Some(me())
    }
    pub fn listeners(_: u16) -> Vec<(SocketAddr, Owner)> {
        Vec::new()
    }
}
