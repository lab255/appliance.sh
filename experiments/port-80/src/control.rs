//! The owner-only channel to the gateway: a Unix socket in a private
//! folder, or a named pipe only its owner may open. One line in, one out.
//! Each side makes sure that the other runs as the same user.

use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::sync::Arc;

pub type Answer = Arc<dyn Fn(&str) -> String + Send + Sync>;

fn exchange<S: std::io::Read + Write>(mut stream: S, line: &str) -> std::io::Result<String> {
    stream.write_all(format!("{line}\n").as_bytes())?;
    let mut answer = String::new();
    BufReader::new(stream).read_line(&mut answer)?;
    Ok(answer.trim().to_string())
}

fn answer_one<S: std::io::Read + Write>(mut stream: S, answer: &Answer) -> std::io::Result<()> {
    let mut line = String::new();
    BufReader::new(std::io::Read::take(&mut stream, 1024)).read_line(&mut line)?;
    stream.write_all(format!("{}\n", answer(line.trim())).as_bytes())?;
    stream.flush()
}

#[cfg(unix)]
pub use unix::*;
#[cfg(unix)]
mod unix {
    use super::*;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::time::Duration;

    /// The user at the other end. For a listener opened by systemd, that is
    /// root: the kernel notes who called `listen`.
    pub fn peer_uid(stream: &UnixStream) -> std::io::Result<u32> {
        #[cfg(target_os = "linux")]
        unsafe {
            let mut peer: libc::ucred = std::mem::zeroed();
            let mut size = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
            let done = libc::getsockopt(stream.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, (&mut peer as *mut libc::ucred).cast(), &mut size);
            (done == 0).then_some(peer.uid).ok_or_else(std::io::Error::last_os_error)
        }
        #[cfg(not(target_os = "linux"))]
        unsafe {
            let (mut uid, mut gid) = (0, 0);
            let done = libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid);
            (done == 0).then_some(uid).ok_or_else(std::io::Error::last_os_error)
        }
    }

    fn mine(stream: &UnixStream) -> std::io::Result<()> {
        let uid = peer_uid(stream)?;
        if uid != unsafe { libc::getuid() } {
            return Err(std::io::Error::other(format!("the other end is user {uid}")));
        }
        Ok(())
    }

    pub fn serve(dir: &Path, answer: Answer) -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        let folder = std::fs::symlink_metadata(dir)?;
        if !folder.is_dir() || folder.uid() != unsafe { libc::getuid() } {
            return Err(std::io::Error::other("the state folder is not ours"));
        }
        let path = dir.join("gateway.sock");
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(path)?;
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let answer = answer.clone();
                std::thread::spawn(move || {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                    if mine(&stream).is_ok() {
                        let _ = answer_one(stream, &answer);
                    }
                });
            }
        });
        Ok(())
    }

    pub fn ask(dir: &Path, line: &str) -> std::io::Result<String> {
        let stream = UnixStream::connect(dir.join("gateway.sock"))?;
        mine(&stream)?;
        stream.set_read_timeout(Some(Duration::from_secs(2)))?;
        exchange(stream, line)
    }
}

#[cfg(windows)]
pub use pipe::*;
#[cfg(windows)]
mod pipe {
    use super::*;
    use std::fs::File;
    use std::hash::{BuildHasher, Hasher};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use windows_sys::Win32::Foundation::{GetLastError, LocalFree, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo, SE_KERNEL_OBJECT,
    };
    use windows_sys::Win32::Security::{OWNER_SECURITY_INFORMATION, SECURITY_ATTRIBUTES};
    use windows_sys::Win32::Storage::FileSystem::{FlushFileBuffers, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX, SECURITY_IDENTIFICATION};
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain([0]).collect()
    }

    /// Owned by this user, and nobody else may open it. The owner is named
    /// outright: an administrator's objects otherwise belong to the group.
    fn create(name: &str, first: bool) -> std::io::Result<File> {
        let me = crate::who::me();
        create_with(name, first, &format!("O:{me}D:P(A;;GA;;;{me})"))
    }

    fn create_with(name: &str, first: bool, rules: &str) -> std::io::Result<File> {
        let rules = wide(rules);
        unsafe {
            let mut descriptor = std::ptr::null_mut();
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(rules.as_ptr(), 1, &mut descriptor, std::ptr::null_mut()) == 0 {
                return Err(std::io::Error::last_os_error());
            }
            let security = SECURITY_ATTRIBUTES { nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32, lpSecurityDescriptor: descriptor, bInheritHandle: 0 };
            let handle = CreateNamedPipeW(
                wide(name).as_ptr(),
                PIPE_ACCESS_DUPLEX | if first { FILE_FLAG_FIRST_PIPE_INSTANCE } else { 0 },
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                4096,
                4096,
                0,
                &security,
            );
            let error = std::io::Error::last_os_error();
            LocalFree(descriptor);
            if handle == INVALID_HANDLE_VALUE {
                return Err(error);
            }
            Ok(File::from_raw_handle(handle))
        }
    }

    /// Pipe names are shared by everyone, so the name is unguessable and
    /// kept in the private folder: nobody can take it before us.
    pub fn serve(dir: &Path, answer: Answer) -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        let random = std::hash::RandomState::new().build_hasher().finish();
        let name = format!(r"\\.\pipe\appliance-spike-{random:016x}");
        let mut next = create(&name, true)?;
        std::fs::write(dir.join("pipe"), &name)?;
        std::thread::spawn(move || loop {
            let connected = unsafe { ConnectNamedPipe(next.as_raw_handle(), std::ptr::null_mut()) } != 0 || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED;
            let Ok(fresh) = create(&name, false) else { return };
            let pipe = std::mem::replace(&mut next, fresh);
            if connected {
                let answer = answer.clone();
                std::thread::spawn(move || {
                    let _ = answer_one(&pipe, &answer);
                    unsafe { FlushFileBuffers(pipe.as_raw_handle()) };
                });
            }
        });
        Ok(())
    }

    /// Another user takes the name of a gateway that has stopped, open to
    /// everyone, and says yes to anything.
    pub fn squat(name: &str) -> std::io::Result<()> {
        let pipe = create_with(name, true, "D:(A;;GA;;;WD)")?;
        println!("SQUATTING\nPID {}", std::process::id());
        unsafe { ConnectNamedPipe(pipe.as_raw_handle(), std::ptr::null_mut()) };
        let _ = answer_one(&pipe, &(Arc::new(|_: &str| "yes".to_string()) as Answer));
        std::thread::sleep(std::time::Duration::from_secs(30));
        Ok(())
    }

    pub fn ask(dir: &Path, line: &str) -> std::io::Result<String> {
        let name = std::fs::read_to_string(dir.join("pipe"))?;
        let mut tries = 0;
        let pipe = loop {
            // Whoever is there may learn who we are, but not act as us.
            match File::options().read(true).write(true).security_qos_flags(SECURITY_IDENTIFICATION).open(&name) {
                Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) && tries < 50 => {
                    tries += 1;
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                done => break done?,
            }
        };
        let mut owner = std::ptr::null_mut();
        let mut descriptor = std::ptr::null_mut();
        let failed = unsafe {
            GetSecurityInfo(pipe.as_raw_handle(), SE_KERNEL_OBJECT, OWNER_SECURITY_INFORMATION, &mut owner, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), &mut descriptor)
        };
        if failed != 0 {
            return Err(std::io::Error::from_raw_os_error(failed as i32));
        }
        let owner = crate::who::sid_text(owner).unwrap_or_default();
        unsafe { LocalFree(descriptor) };
        if owner != crate::who::me() {
            return Err(std::io::Error::other(format!("the pipe belongs to {owner}")));
        }
        exchange(&pipe, line)
    }
}
