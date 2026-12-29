use crate::{CredentialStore, Presence, ProfilesLock, StoreError, StoreKey};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE};
#[cfg(windows)]
use windows_sys::Win32::Security::Authorization::{
    ConvertSecurityDescriptorToStringSecurityDescriptorW,
    ConvertStringSecurityDescriptorToSecurityDescriptorW, GetNamedSecurityInfoW,
    SetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
};
#[cfg(windows)]
use windows_sys::Win32::Security::{
    GetSecurityDescriptorDacl, GetTokenInformation, IsValidSid, TokenUser,
    DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
    PSECURITY_DESCRIPTOR, PSID, TOKEN_QUERY, TOKEN_USER,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);
const MAX_FOLDER_ATTEMPTS: u64 = 100;

#[cfg(windows)]
struct OwnedHandle(HANDLE);

#[cfg(windows)]
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
struct LocalSecurityDescriptor(PSECURITY_DESCRIPTOR);

#[cfg(windows)]
impl Drop for LocalSecurityDescriptor {
    fn drop(&mut self) {
        unsafe {
            let _ = windows_sys::Win32::Foundation::LocalFree(self.0);
        }
    }
}

/// The aligned token buffer owns the memory referenced by `sid`.
#[cfg(windows)]
struct CurrentUserSid {
    _buffer: Vec<usize>,
    sid: PSID,
}

#[cfg(windows)]
fn current_user_sid() -> Result<CurrentUserSid, StoreError> {
    let mut token = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(map_io_error(std::io::Error::last_os_error()));
    }
    let token = OwnedHandle(token);
    let mut needed = 0;
    unsafe {
        GetTokenInformation(token.0, TokenUser, std::ptr::null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        return Err(map_io_error(std::io::Error::last_os_error()));
    }
    // usize storage gives TOKEN_USER its required pointer alignment.
    let words = (needed as usize).div_ceil(std::mem::size_of::<usize>());
    let mut buffer = vec![0_usize; words];
    if unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(map_io_error(std::io::Error::last_os_error()));
    }
    let sid = unsafe { (*(buffer.as_ptr().cast::<TOKEN_USER>())).User.Sid };
    if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
        return Err(StoreError::Internal(
            "current process token has an invalid user SID".to_owned(),
        ));
    }
    Ok(CurrentUserSid {
        _buffer: buffer,
        sid,
    })
}

#[derive(Debug, Clone)]
pub struct AclFileStore {
    root: PathBuf,
    vm_dir: Option<PathBuf>,
}

impl AclFileStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            vm_dir: None,
        }
    }

    pub fn for_vm_dir(dir: impl Into<PathBuf>) -> Self {
        let dir = dir.into();
        let root = dir.parent().unwrap_or(&dir).to_path_buf();
        Self {
            root,
            vm_dir: Some(dir),
        }
    }

    fn path(&self, key: &StoreKey) -> Result<PathBuf, StoreError> {
        match key {
            StoreKey::Cluster(profile) => Ok(self
                .root
                .join("cluster")
                .join(format!("{}-cred", profile.as_str()))),
            StoreKey::Agent(provider) => Ok(self
                .root
                .join("agent")
                .join(format!("{}-cred", provider.as_str()))),
            StoreKey::EntitlementKey => Ok(self.root.join("device-entitlement-key.json")),
            StoreKey::EntitlementAnchor => Ok(self.root.join("device-entitlement-anchor.json")),
            StoreKey::VmBroker { name, file } => Ok(self
                .vm_dir
                .clone()
                .unwrap_or_else(|| self.root.join(name.as_str()))
                .join(file.file_name())),
        }
    }

    fn prepare_parent(&self, path: &Path) -> Result<(), StoreError> {
        let parent = path
            .parent()
            .ok_or_else(|| StoreError::Internal("credential path has no parent".to_owned()))?;
        fs::create_dir_all(parent).map_err(map_io_error)?;
        restrict_to_current_user(&self.root)?;
        restrict_to_current_user(parent)?;
        Ok(())
    }
}

impl CredentialStore for AclFileStore {
    fn get(&self, key: &StoreKey) -> Result<Option<Vec<u8>>, StoreError> {
        let path = self.path(key)?;
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
                return Err(StoreError::Malformed(format!(
                    "{} is not a regular file",
                    path.display()
                )));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(map_io_error(error)),
        }
        fs::read(path).map(Some).map_err(map_io_error)
    }

    fn put(&self, key: &StoreKey, value: &[u8]) -> Result<(), StoreError> {
        let path = self.path(key)?;
        self.prepare_parent(&path)?;
        write_secret_file(&path, value)
    }

    fn delete(&self, key: &StoreKey) -> Result<(), StoreError> {
        let path = self.path(key)?;
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(map_io_error(error)),
        }
    }

    fn probe(&self, key: &StoreKey) -> Result<Presence, StoreError> {
        let path = self.path(key)?;
        match fs::symlink_metadata(path) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => Err(
                StoreError::Malformed("credential path is not a regular file".to_owned()),
            ),
            Ok(_) => Ok(Presence::Present),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Presence::Missing),
            Err(error) => Err(map_io_error(error)),
        }
    }
}

/// Put `value` in `path`, through a new file that is empty until only the
/// current user (and on Windows SYSTEM and Administrators) can open it. On any
/// error `path` stays as it was.
///
/// On Windows the rights are set and checked. On macOS and Linux the file has
/// mode 0600 from the start; an access list that it inherits from a folder is
/// not looked at.
pub fn write_secret_file(path: &Path, value: &[u8]) -> Result<(), StoreError> {
    write_secret_file_with(path, value, verify_restricted, |folder| {
        fs::remove_dir_all(folder)
    })
}

fn write_secret_file_with(
    path: &Path,
    value: &[u8],
    verify: impl Fn(&Path) -> Result<(), StoreError>,
    remove: impl Fn(&Path) -> std::io::Result<()>,
) -> Result<(), StoreError> {
    let folder = new_private_folder(path)?;
    let result = (|| {
        let (mut output, temp) = new_private_file(&folder, verify)?;
        output.write_all(value).map_err(map_io_error)?;
        output.sync_all().map_err(map_io_error)?;
        drop(output);
        // The file keeps its rights when it moves.
        atomic_replace(&temp, path)
    })();
    // Never an error: `path` may be in place already, and if not, the first
    // error is the one that counts.
    if let Err(error) = remove(&folder) {
        eprintln!("warn: could not remove {}: {error}", folder.display());
    }
    result
}

/// A new folder next to `path`. A crash can leave one behind, and the system can
/// use its process id again: that folder stays, and the next number is tried.
fn new_private_folder(path: &Path) -> Result<PathBuf, StoreError> {
    let name = path
        .file_name()
        .ok_or_else(|| StoreError::Internal("secret path has no file name".to_owned()))?;
    let mut attempts = 0;
    loop {
        let sequence = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let mut temporary = name.to_os_string();
        temporary.push(format!(".tmp.{}.{sequence}", std::process::id()));
        let folder = path.with_file_name(temporary);
        attempts += 1;
        match create_private_folder(&folder) {
            Ok(()) => return Ok(folder),
            Err(error)
                if error.kind() == std::io::ErrorKind::AlreadyExists
                    && attempts < MAX_FOLDER_ATTEMPTS => {}
            Err(error) => return Err(map_io_error(error)),
        }
    }
}

#[cfg(unix)]
fn create_private_folder(folder: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().mode(0o700).create(folder)
}

#[cfg(not(unix))]
fn create_private_folder(folder: &Path) -> std::io::Result<()> {
    fs::create_dir(folder)
}

/// An empty file that nobody else could open at any time. Windows checks the
/// rights when a file is opened, so a program that opened it before it was
/// restricted could read it later: the folder is restricted first.
fn new_private_file(
    folder: &Path,
    verify: impl Fn(&Path) -> Result<(), StoreError>,
) -> Result<(File, PathBuf), StoreError> {
    restrict_to_current_user(folder)?;
    verify(folder)?;
    let path = folder.join("new");
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(&path).map_err(map_io_error)?;
    restrict_to_current_user(&path)?;
    verify(&path)?;
    Ok((file, path))
}

#[cfg(not(windows))]
fn atomic_replace(source: &Path, destination: &Path) -> Result<(), StoreError> {
    fs::rename(source, destination).map_err(map_io_error)
}

#[cfg(windows)]
fn atomic_replace(source: &Path, destination: &Path) -> Result<(), StoreError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let wide_source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let wide_destination: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let moved = unsafe {
        MoveFileExW(
            wide_source.as_ptr(),
            wide_destination.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if moved == 0 {
        // Refused while another program reads the old file. This is not.
        fs::rename(source, destination).map_err(map_io_error)
    } else {
        Ok(())
    }
}

fn map_io_error(error: std::io::Error) -> StoreError {
    if error.kind() == std::io::ErrorKind::PermissionDenied {
        StoreError::Denied(error.to_string())
    } else {
        StoreError::Internal(error.to_string())
    }
}

/// The lock around changes of the stored keys, for which the CLI does the same.
/// `folder` is `~/.appliance`.
pub fn lock_credential_store(folder: &Path, timeout: Duration) -> Result<ProfilesLock, StoreError> {
    fs::create_dir_all(folder).map_err(map_io_error)?;
    make_private(folder)?;
    ProfilesLock::acquire(&folder.join("credential-store.lock"), timeout).map_err(|error| {
        match error.kind() {
            std::io::ErrorKind::WouldBlock => StoreError::Denied(error.to_string()),
            _ => map_io_error(error),
        }
    })
}

/// Another user could put a lock there first, and stop every program with it.
fn make_private(folder: &Path) -> Result<(), StoreError> {
    // On Windows a change goes through all that is in the folder.
    if cfg!(windows) && verify_restricted(folder).is_ok() {
        return Ok(());
    }
    restrict_to_current_user(folder)?;
    verify_restricted(folder)
}

#[cfg(unix)]
pub fn restrict_to_current_user(path: &Path) -> Result<(), StoreError> {
    use std::os::unix::fs::PermissionsExt;

    let mode = if path.is_dir() { 0o700 } else { 0o600 };
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(map_io_error)
}

/// Apply a protected DACL containing exactly the current user, SYSTEM, and
/// Administrators, and make the current user the object's owner.
#[cfg(windows)]
pub fn restrict_to_current_user(path: &Path) -> Result<(), StoreError> {
    use std::os::windows::ffi::OsStrExt;

    let current_user = current_user_sid()?;
    let owned_descriptor = protected_descriptor(path, &current_user)?;
    let descriptor = owned_descriptor.0;
    let mut dacl_present = 0;
    let mut dacl_defaulted = 0;
    let mut dacl = std::ptr::null_mut();
    if unsafe {
        GetSecurityDescriptorDacl(
            descriptor,
            &mut dacl_present,
            &mut dacl,
            &mut dacl_defaulted,
        )
    } == 0
        || dacl_present == 0
        || dacl.is_null()
    {
        return Err(path_error(
            "read protected DACL for",
            path,
            std::io::Error::last_os_error(),
        ));
    }

    let wide_path: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let status = unsafe {
        SetNamedSecurityInfoW(
            wide_path.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION
                | DACL_SECURITY_INFORMATION
                | PROTECTED_DACL_SECURITY_INFORMATION,
            current_user.sid,
            std::ptr::null_mut(),
            dacl,
            std::ptr::null_mut(),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(path_error(
            "restrict",
            path,
            std::io::Error::from_raw_os_error(status as i32),
        ));
    }
    Ok(())
}

/// The protected DACL that `restrict_to_current_user` applies.
#[cfg(windows)]
fn protected_descriptor(
    path: &Path,
    current_user: &CurrentUserSid,
) -> Result<LocalSecurityDescriptor, StoreError> {
    use std::os::windows::ffi::OsStrExt;

    let inheritance = if path.is_dir() { "OICI" } else { "" };
    // These are the same three principals accepted by the VM credential
    // integrity verifier. SYSTEM and Administrators retain access because
    // either can take ownership regardless of an object's DACL.
    let sddl = format!(
        "D:P(A;{inheritance};FA;;;{})(A;{inheritance};FA;;;SY)(A;{inheritance};FA;;;BA)",
        sid_to_string(current_user.sid)?
    );
    let wide_sddl: Vec<u16> = std::ffi::OsStr::new(&sddl)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide_sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut descriptor,
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(path_error(
            "build protected DACL for",
            path,
            std::io::Error::last_os_error(),
        ));
    }
    Ok(LocalSecurityDescriptor(descriptor))
}

/// Read the DACL back: a file system can accept rights that it does not keep.
#[cfg(windows)]
fn verify_restricted(path: &Path) -> Result<(), StoreError> {
    use std::os::windows::ffi::OsStrExt;

    let wide_path: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    let status = unsafe {
        GetNamedSecurityInfoW(
            wide_path.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut descriptor,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(path_error(
            "read the rights of",
            path,
            std::io::Error::from_raw_os_error(status as i32),
        ));
    }
    let actual = dacl_to_string(&LocalSecurityDescriptor(descriptor))?;
    let expected = dacl_to_string(&protected_descriptor(path, &current_user_sid()?)?)?;
    if is_same_protected_dacl(&actual, &expected) {
        return Ok(());
    }
    Err(StoreError::Denied(format!(
        "cannot restrict {}: its rights are {actual}",
        path.display()
    )))
}

/// Only the mode is promised here, and `restrict_to_current_user` sets it.
#[cfg(not(windows))]
fn verify_restricted(_path: &Path) -> Result<(), StoreError> {
    Ok(())
}

/// Protected, and with exactly the expected entries in any order: the same
/// rule as `isOwnerOnlyDacl` in the CLI. Windows can add flags to the P.
#[cfg(any(windows, test))]
fn is_same_protected_dacl(actual: &str, expected: &str) -> bool {
    let entries = |dacl: &str| {
        let start = dacl.find('(')?;
        let mut entries: Vec<_> = dacl[start..]
            .split_inclusive(')')
            .map(str::to_owned)
            .collect();
        entries.sort();
        Some(entries)
    };
    actual.starts_with("D:P") && entries(actual).is_some() && entries(actual) == entries(expected)
}

#[cfg(windows)]
fn dacl_to_string(descriptor: &LocalSecurityDescriptor) -> Result<String, StoreError> {
    let mut raw = std::ptr::null_mut();
    if unsafe {
        ConvertSecurityDescriptorToStringSecurityDescriptorW(
            descriptor.0,
            SDDL_REVISION_1,
            DACL_SECURITY_INFORMATION,
            &mut raw,
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(map_io_error(std::io::Error::last_os_error()));
    }
    take_wide_string(raw)
}

#[cfg(windows)]
fn sid_to_string(sid: PSID) -> Result<String, StoreError> {
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;

    let mut raw = std::ptr::null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut raw) } == 0 {
        return Err(map_io_error(std::io::Error::last_os_error()));
    }
    take_wide_string(raw)
}

/// Copy a string that Windows allocated, and free it.
#[cfg(windows)]
fn take_wide_string(raw: *mut u16) -> Result<String, StoreError> {
    let result = {
        let mut len = 0;
        while unsafe { *raw.add(len) } != 0 {
            len += 1;
        }
        String::from_utf16(unsafe { std::slice::from_raw_parts(raw, len) }).map_err(|error| {
            StoreError::Internal(format!("Windows returned invalid UTF-16: {error}"))
        })
    };
    unsafe {
        let _ = windows_sys::Win32::Foundation::LocalFree(raw.cast());
    }
    result
}

#[cfg(windows)]
fn path_error(action: &str, path: &Path, error: std::io::Error) -> StoreError {
    let message = format!("{action} {}: {error}", path.display());
    if error.kind() == std::io::ErrorKind::PermissionDenied {
        StoreError::Denied(message)
    } else {
        StoreError::Internal(message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::VmBrokerFile;

    fn test_root(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "appliance-credential-store-{name}-{}-{}",
            std::process::id(),
            TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ))
    }

    #[test]
    fn round_trip_probe_and_delete() {
        let root = test_root("roundtrip");
        let store = AclFileStore::new(&root);
        let key = StoreKey::vm_broker("primary", VmBrokerFile::Secrets).unwrap();
        let value = b"\x00raw\r\nsecret\xff";

        assert_eq!(store.probe(&key).unwrap(), Presence::Missing);
        assert_eq!(store.get(&key).unwrap(), None);
        store.put(&key, value).unwrap();
        assert_eq!(store.probe(&key).unwrap(), Presence::Present);
        assert_eq!(store.get(&key).unwrap().as_deref(), Some(value.as_slice()));
        store.put(&key, b"replacement").unwrap();
        assert_eq!(
            store.get(&key).unwrap().as_deref(),
            Some(b"replacement".as_slice())
        );
        store.delete(&key).unwrap();
        assert_eq!(store.probe(&key).unwrap(), Presence::Missing);
        store.delete(&key).unwrap();

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_write_keeps_the_old_content_and_leaves_no_secret() {
        let root = test_root("failed-write");
        // A file cannot replace a folder on any system.
        let target = root.join("target");
        fs::create_dir_all(target.join("old")).unwrap();
        assert!(write_secret_file(&target, b"secret").is_err());
        assert!(target.join("old").is_dir());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_clean_up_is_not_reported_as_a_failed_write() {
        let root = test_root("clean-up");
        fs::create_dir_all(root.join("folder/old")).unwrap();
        let remove = |_: &Path| Err(std::io::Error::other("clean-up failed"));

        write_secret_file_with(&root.join("file"), b"secret", verify_restricted, remove).unwrap();
        assert_eq!(fs::read(root.join("file")).unwrap(), b"secret");

        let error =
            write_secret_file_with(&root.join("folder"), b"secret", verify_restricted, remove)
                .unwrap_err();
        assert!(!error.to_string().contains("clean-up"), "{error}");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn folders_left_by_a_crash_do_not_stop_a_write() {
        // Other tests use numbers too, so more are taken than the next one.
        for (left, saved) in [
            (MAX_FOLDER_ATTEMPTS / 2, true),
            (MAX_FOLDER_ATTEMPTS * 3, false),
        ] {
            let root = test_root("left-folders");
            fs::create_dir_all(&root).unwrap();
            let target = root.join("target");
            fs::write(&target, b"old").unwrap();
            let next = TEMP_SEQUENCE.load(Ordering::Relaxed);
            let folders: Vec<_> = (next..next + left)
                .map(|number| root.join(format!("target.tmp.{}.{number}", std::process::id())))
                .collect();
            for folder in &folders {
                fs::create_dir(folder).unwrap();
                fs::write(folder.join("new"), b"left").unwrap();
            }

            assert_eq!(write_secret_file(&target, b"new").is_ok(), saved);
            let expected: &[u8] = if saved { b"new" } else { b"old" };
            assert_eq!(fs::read(&target).unwrap(), expected);
            for folder in &folders {
                assert_eq!(fs::read(folder.join("new")).unwrap(), b"left");
            }
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn a_reader_does_not_stop_a_write() {
        let root = test_root("reader");
        fs::create_dir_all(&root).unwrap();
        let target = root.join("target");
        fs::write(&target, b"old").unwrap();
        let reader = File::open(&target).unwrap();
        write_secret_file(&target, b"new").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        drop(reader);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_rights_check_writes_nothing() {
        let root = test_root("failed-check");
        fs::create_dir_all(&root).unwrap();
        let target = root.join("target");
        fs::write(&target, b"old").unwrap();
        for refuse_folder in [true, false] {
            let verify = |path: &Path| {
                if path.is_dir() != refuse_folder {
                    return Ok(());
                }
                assert!(refuse_folder || fs::metadata(path).unwrap().len() == 0);
                Err(StoreError::Denied("refused".to_owned()))
            };
            let remove = |folder: &Path| fs::remove_dir_all(folder);
            let error = write_secret_file_with(&target, b"secret", verify, remove).unwrap_err();
            assert!(matches!(error, StoreError::Denied(message) if message == "refused"));
            assert_eq!(fs::read(&target).unwrap(), b"old");
            assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rights_check_accepts_any_order_and_nothing_else() {
        let expected = "D:P(A;;FA;;;S-1-5-21-1-2-3-1001)(A;;FA;;;SY)(A;;FA;;;BA)";
        for accepted in [
            expected,
            "D:PAI(A;;FA;;;S-1-5-21-1-2-3-1001)(A;;FA;;;SY)(A;;FA;;;BA)",
            "D:PAI(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;S-1-5-21-1-2-3-1001)",
        ] {
            assert!(is_same_protected_dacl(accepted, expected), "{accepted}");
        }
        for refused in [
            "D:P",
            "D:NO_ACCESS_CONTROL",
            "D:AI(A;;FA;;;S-1-5-21-1-2-3-1001)(A;;FA;;;SY)(A;;FA;;;BA)",
            "D:P(A;;FA;;;S-1-5-21-1-2-3-1001)(A;;FA;;;SY)",
            "D:P(A;;FA;;;S-1-5-21-1-2-3-1002)(A;;FA;;;SY)(A;;FA;;;BA)",
            "D:P(A;;FA;;;S-1-5-21-1-2-3-1001)(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;WD)",
            "D:P(A;;FA;;;S-1-5-21-1-2-3-1001)(A;;FA;;;SY)(A;;FA;;;SY)(A;;FA;;;BA)",
            "D:P(A;;FA;;;S-1-5-21-1-2-3-1001)(A;;FR;;;SY)(A;;FA;;;BA)",
            "D:P(D;;FA;;;S-1-5-21-1-2-3-1001)(A;;FA;;;SY)(A;;FA;;;BA)",
            "D:P(A;ID;FA;;;S-1-5-21-1-2-3-1001)(A;;FA;;;SY)(A;;FA;;;BA)",
        ] {
            assert!(!is_same_protected_dacl(refused, expected), "{refused}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn temporary_folder_is_private_from_the_start() {
        use std::os::unix::fs::PermissionsExt;

        let folder = test_root("private-folder");
        create_private_folder(&folder).unwrap();
        let mode = fs::metadata(&folder).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
        fs::remove_dir(folder).unwrap();
    }

    #[test]
    fn new_file_is_empty_and_private_before_it_gets_the_secret() {
        let root = test_root("private-file");
        fs::create_dir_all(&root).unwrap();
        #[cfg(windows)]
        icacls(&root, &["/grant", "*S-1-1-0:(OI)(CI)(R)"]);
        let folder = root.join("folder");
        fs::create_dir(&folder).unwrap();
        let (file, path) = new_private_file(&folder, verify_restricted).unwrap();
        assert_eq!(file.metadata().unwrap().len(), 0);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
            assert_eq!((mode(&folder), mode(&path)), (0o700, 0o600));
        }
        #[cfg(windows)]
        {
            drop(file);
            verify_restricted(&folder).unwrap();
            assert_windows_acl(&path);
            // The CLI's icacls stores the same entries in another order.
            let whoami = std::process::Command::new("whoami").output().unwrap();
            let user = String::from_utf8_lossy(&whoami.stdout).trim().to_owned();
            icacls(&path, &["/reset"]);
            let grants = [
                format!("{user}:F"),
                "*S-1-5-18:F".into(),
                "*S-1-5-32-544:F".into(),
            ];
            let mut args = vec!["/inheritance:r", "/grant:r"];
            args.extend(grants.iter().map(String::as_str));
            icacls(&path, &args);
            verify_restricted(&path).unwrap();
            // The check notices one more reader, and a file that inherits.
            icacls(&path, &["/grant", "*S-1-1-0:(R)"]);
            assert!(matches!(
                verify_restricted(&path),
                Err(StoreError::Denied(_))
            ));
            let inherits = root.join("inherits");
            fs::write(&inherits, b"").unwrap();
            assert!(matches!(
                verify_restricted(&inherits),
                Err(StoreError::Denied(_))
            ));

            let target = root.join("target");
            write_secret_file(&target, b"secret").unwrap();
            assert_windows_acl(&target);
            verify_restricted(&target).unwrap();
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    fn icacls(path: &Path, args: &[&str]) {
        use std::os::windows::process::CommandExt;
        let output = std::process::Command::new("icacls")
            .arg(path)
            .args(args)
            .creation_flags(0x0800_0000)
            .output()
            .unwrap();
        assert!(output.status.success());
    }

    #[test]
    fn credential_lock_of_a_program_that_runs_is_kept_whatever_its_age() {
        let root = test_root("lock-age");
        let path = root.join("credential-store.lock");
        let held = lock_credential_store(&root, Duration::ZERO).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        let file = OpenOptions::new().write(true).open(&path).unwrap();
        file.set_modified(std::time::UNIX_EPOCH).unwrap();
        drop(file);
        let error = lock_credential_store(&root, Duration::ZERO).unwrap_err();
        assert!(
            matches!(error, StoreError::Denied(message) if message.contains("credential-store.lock"))
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        drop(held);
        lock_credential_store(&root, Duration::ZERO).unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    /// Up to 1.70 it was a folder, which does not say who made it, and one that
    /// was older than 30 seconds was removed.
    #[test]
    fn credential_lock_and_earlier_versions_leave_each_other_alone() {
        let root = test_root("lock-versions");
        let path = root.join("credential-store.lock");
        fs::create_dir_all(&path).unwrap();
        let error = lock_credential_store(&root, Duration::ZERO).unwrap_err();
        assert!(
            matches!(error, StoreError::Denied(message) if message.contains("credential-store.lock"))
        );
        assert!(path.is_dir());
        fs::remove_dir(&path).unwrap();

        let held = lock_credential_store(&root, Duration::ZERO).unwrap();
        assert!(fs::create_dir(&path).is_err());
        assert!(fs::remove_dir(&path).is_err());
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        assert!(modified.elapsed().is_err(), "it looks new to them");
        drop(held);
        assert!(!path.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn credential_lock_is_made_in_a_folder_that_is_private() {
        let root = test_root("lock-folder");
        fs::create_dir(&root).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o777)).unwrap();
        }
        #[cfg(windows)]
        assert!(verify_restricted(&root).is_err());
        let _held = lock_credential_store(&root, Duration::ZERO).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&root).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        verify_restricted(&root).unwrap();
        drop(_held);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn uses_owner_only_directory_and_file_modes() {
        use std::os::unix::fs::PermissionsExt;

        let root = test_root("modes");
        let store = AclFileStore::new(&root);
        let key = StoreKey::vm_broker("primary", VmBrokerFile::Credentials).unwrap();
        store.put(&key, b"secret").unwrap();

        let directory = root.join("primary");
        let file = directory.join(VmBrokerFile::Credentials.file_name());
        assert_eq!(
            fs::metadata(directory).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    #[test]
    fn linux_file_backend_supports_cluster_and_agent_credentials() {
        use std::os::unix::fs::PermissionsExt;

        let root = test_root("linux-desktop");
        let store = AclFileStore::new(&root);
        let cluster = StoreKey::cluster("dev%20profile").unwrap();
        let agent = StoreKey::agent("anthropic").unwrap();

        store.put(&cluster, b"cluster secret").unwrap();
        store.put(&agent, b"agent secret").unwrap();
        assert_eq!(
            store.get(&cluster).unwrap().as_deref(),
            Some(b"cluster secret".as_slice())
        );
        assert_eq!(
            store.get(&agent).unwrap().as_deref(),
            Some(b"agent secret".as_slice())
        );
        for file in [
            root.join("cluster/dev%20profile-cred"),
            root.join("agent/anthropic-cred"),
        ] {
            assert_eq!(
                fs::metadata(file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    fn assert_windows_acl(path: &Path) {
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::Foundation::{LocalFree, ERROR_SUCCESS, HANDLE};
        use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SE_FILE_OBJECT};
        use windows_sys::Win32::Security::{
            EqualSid, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
        };

        let output = std::process::Command::new("icacls")
            .arg(path)
            .creation_flags(0x0800_0000)
            .output()
            .unwrap();
        assert!(output.status.success());
        let listing = String::from_utf8_lossy(&output.stdout);
        let path_text = path.to_string_lossy();
        let actual: std::collections::BTreeSet<_> = listing
            .lines()
            .filter_map(|line| line.rsplit_once(":(").map(|(principal, _)| principal))
            .map(|principal| {
                principal
                    .trim_start()
                    .strip_prefix(path_text.as_ref())
                    .unwrap_or(principal.trim_start())
                    .trim()
                    .to_ascii_lowercase()
            })
            .collect();
        let current_principal = String::from_utf8_lossy(
            &std::process::Command::new("whoami")
                .creation_flags(0x0800_0000)
                .output()
                .unwrap()
                .stdout,
        )
        .trim()
        .to_ascii_lowercase();
        let expected = std::collections::BTreeSet::from([
            current_principal,
            "nt authority\\system".to_owned(),
            "builtin\\administrators".to_owned(),
        ]);
        assert_eq!(actual, expected, "unexpected ACL listing:\n{listing}");

        let file = OpenOptions::new().read(true).open(path).unwrap();
        let mut owner: PSID = std::ptr::null_mut();
        let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        let status = unsafe {
            GetSecurityInfo(
                file.as_raw_handle() as HANDLE,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION,
                &mut owner,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut descriptor,
            )
        };
        assert_eq!(status, ERROR_SUCCESS, "GetSecurityInfo failed: {status}");
        assert!(
            !descriptor.is_null(),
            "GetSecurityInfo returned no descriptor"
        );
        let current_user = current_user_sid().unwrap();
        assert!(
            !owner.is_null() && unsafe { EqualSid(owner, current_user.sid) } != 0,
            "credential file owner is not the current user SID"
        );
        unsafe {
            let _ = LocalFree(descriptor.cast());
        }
    }

    #[cfg(windows)]
    #[test]
    fn resets_windows_acl_to_current_user() {
        let root = test_root("acl");
        let store = AclFileStore::new(&root);
        let key = StoreKey::vm_broker("primary", VmBrokerFile::Secrets).unwrap();
        store.put(&key, b"secret").unwrap();
        let path = root.join("primary").join(VmBrokerFile::Secrets.file_name());

        assert_windows_acl(&path);
        fs::remove_dir_all(root).unwrap();
    }
}

/// Refuse foreign-owned or redirected paths before tightening a native account ACL.
#[cfg(windows)]
pub fn secure_owned_account_path(path: &Path) -> Result<(), StoreError> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Security::EqualSid;
    let metadata = fs::symlink_metadata(path).map_err(map_io_error)?;
    if metadata.file_attributes() & 0x400 != 0 {
        return Err(StoreError::Internal(
            "account path is a reparse point".into(),
        ));
    }
    let current = current_user_sid()?;
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut owner = std::ptr::null_mut();
    let mut descriptor = std::ptr::null_mut();
    let result = unsafe {
        GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut descriptor,
        )
    };
    if result != ERROR_SUCCESS {
        return Err(map_io_error(std::io::Error::from_raw_os_error(
            result as i32,
        )));
    }
    let _descriptor = LocalSecurityDescriptor(descriptor);
    if owner.is_null() || unsafe { EqualSid(owner, current.sid) } == 0 {
        return Err(StoreError::Internal(
            "account path is not owned by the current user".into(),
        ));
    }
    restrict_to_current_user(path)
}
