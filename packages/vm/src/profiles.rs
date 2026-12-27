//! Minimal writer for the shared credential store at
//! `~/.appliance/profiles.json`.
//!
//! The store is owned by the CLI (packages/cli/src/utils/profile-store.ts)
//! and also read/written by the desktop. The engine only needs one
//! operation — upsert the credential profile(s) a VM owns after minting
//! its first api key at bring-up — but it must be a *faithful* citizen
//! of the existing protocol:
//!
//! * cross-process lock via an O_EXCL `profiles.json.lock`: without it nothing
//!   is written;
//! * atomic temp+rename writes, file mode 0600;
//! * the legacy `credentials.json` mirror of the active profile;
//! * never dropping fields it doesn't understand;
//! * never replacing or removing a login to another server, nor replacing a
//!   file it can't read;
//! * never making a login for a stored key that is of no profile.
//!
//! The unknown fields are why this module edits `serde_json::Value` trees
//! instead of typed structs: the CLI and desktop both attach metadata
//! (`stateBackendUrl`, `lastBootstrapInput`, `name`, …) that a typed
//! round-trip here would silently strip from entries we don't touch.

use std::path::PathBuf;
use std::time::Duration;

/// How long to wait for the lock to save a key, on a thread of its own. The
/// same as LOCK_TIMEOUT_MS in profiles-lock.ts.
const SAVE_TIMEOUT: Duration = Duration::from_secs(20);
/// And to remove the logins of a deleted VM, while a person waits.
const REMOVE_TIMEOUT: Duration = Duration::from_secs(2);

fn appliance_dir() -> Option<PathBuf> {
    Some(crate::store::user_home()?.join(".appliance"))
}

/// The credential upsert `mint_profile` persists.
pub struct ProfileCredentials {
    pub api_url: String,
    pub key_id: String,
    pub secret: String,
}

/// The profile ids a VM's credentials live under. The default VM owns
/// the CLI-canonical `local` profile plus the legacy `microvm` id the
/// desktop's cluster registry reads; other VMs get `microvm-<name>`.
/// First entry is the primary. Mirrors profileForVm +
/// persistVmCredentials in packages/cli/src/utils/microvm-up.ts.
pub fn vm_profile_ids(vm_name: &str) -> Vec<String> {
    if vm_name == crate::spec::DEFAULT_VM_NAME {
        vec!["local".to_string(), "microvm".to_string()]
    } else {
        vec![format!("microvm-{vm_name}")]
    }
}

/// Upsert `credentials` under each profile of a VM, preserving any
/// existing entry's `createdAt` and every field this writer doesn't
/// know about. `activeProfile` is only claimed when none is set — the
/// engine mint is a bring-up safety net, not a user-facing "switch to
/// this cluster" action (the CLI's `vm up` keeps that behavior).
///
/// Returns `Err` when a login to another server would be replaced, or one that
/// is not as it was `seen` before the key was made, and for read or write
/// failures.
pub fn upsert_vm_credentials(
    vm_name: &str,
    credentials: &ProfileCredentials,
    seen: &serde_json::Value,
) -> Result<(), String> {
    match appliance_dir() {
        Some(dir) => upsert_vm_credentials_in(
            &dir,
            vm_name,
            &vm_ports(),
            credentials,
            seen,
            has_stored_key,
            SAVE_TIMEOUT,
        ),
        None => Err("there is no home folder to save a key in".to_string()),
    }
}

fn upsert_vm_credentials_in(
    dir: &std::path::Path,
    vm_name: &str,
    ports: &[(String, u16)],
    credentials: &ProfileCredentials,
    seen: &serde_json::Value,
    has_stored_key: impl Fn(&str) -> Result<bool, String>,
    timeout: Duration,
) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;

    let _lock = ProfilesLock::acquire(dir, timeout)?;

    let path = dir.join("profiles.json");
    let mut file = read_profiles(dir)?;
    // Under the lock too: a login can be saved while the key is made.
    check_logins(&file, vm_name, ports, has_stored_key)?;
    // A try before this one can have saved it, and failed after that.
    if logins_of(&file, vm_name) != *seen && !has_new_key(&file, vm_name, credentials) {
        return Err(format!(
            "the saved login of the VM '{vm_name}' was changed meanwhile, so it was not replaced"
        ));
    }
    let replaces_old_login = is_old_login_in_profiles(dir, &file);
    let profile_names = vm_profile_ids(vm_name);
    let root = file.as_object_mut().expect("checked when it was read");

    let now = now_iso8601();
    let profiles = root
        .get_mut("profiles")
        .and_then(|p| p.as_object_mut())
        .expect("checked when it was read");
    for name in &profile_names {
        let created_at = profiles
            .get(name)
            .and_then(|e| e.get("createdAt"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| now.clone());
        let entry = profiles
            .entry(name.clone())
            .or_insert_with(|| serde_json::json!({}));
        let entry = entry.as_object_mut().expect("checked when it was read");
        entry.insert("apiUrl".into(), credentials.api_url.clone().into());
        entry.insert("keyId".into(), credentials.key_id.clone().into());
        entry.insert("secret".into(), credentials.secret.clone().into());
        entry.insert("createdAt".into(), created_at.into());
        // `managed` is informational ("desktop" | "cli"); the engine
        // writes the same entries the CLI's `vm up` would have.
        entry
            .entry("managed".to_string())
            .or_insert_with(|| "cli".into());
    }

    // Claim the active slot only when nothing else holds it, so a
    // fresh install's first VM becomes usable without stealing a
    // user's selected profile on later boots.
    let active_is_unset = root
        .get("activeProfile")
        .map(|v| v.is_null())
        .unwrap_or(true);
    if active_is_unset {
        if let Some(first) = profile_names.first() {
            root.insert("activeProfile".into(), first.clone().into());
        }
    }

    // Mirror the active profile to the legacy credentials.json, exactly
    // as the CLI's writeProfiles does, so a pre-multi-profile reader
    // keeps working after the engine's write.
    atomic_write_json(&path, &file)?;
    if replaces_old_login {
        mirror_to_credentials_file(dir, &file)?;
    }
    if !has_new_key(&read_profiles(dir)?, vm_name, credentials) {
        return Err(format!(
            "the login of the VM '{vm_name}' does not have the new key after it was saved"
        ));
    }
    Ok(())
}

/// Every VM on this computer, with the host port of its api-server.
fn vm_ports() -> Vec<(String, u16)> {
    vm_ports_in(&crate::store::vm_root())
}

/// Only the port is read, as in the CLI and the desktop: a VM of another version
/// has its port too.
fn vm_ports_in(root: &std::path::Path) -> Vec<(String, u16)> {
    let vms = std::fs::read_dir(root).into_iter().flatten().flatten();
    vms.filter_map(|vm| {
        let spec = read_json(&vm.path().join("vm.json")).ok()??;
        let port = u16::try_from(spec.get("hostPort")?.as_u64()?).ok()?;
        Some((vm.file_name().to_string_lossy().into_owned(), port))
    })
    .collect()
}

/// Whether a saved login is this VM's own. A login with the name that a VM's
/// would have can belong to any server: `appliance login` takes every name.
/// Only its address says whose it is. It can have a port that the VM had
/// before, but not one that another VM has: when two VMs have it, it is not
/// known whose it is. Mirrors isOwnLogin in packages/cli/src/utils/vm-login.ts.
fn is_own_login(saved: &str, vm_name: &str, ports: &[(String, u16)]) -> bool {
    let Ok(saved) = url::Url::parse(saved) else {
        return false;
    };
    let port = saved.port().unwrap_or(80);
    if !url::Url::parse(&api_url(port)).is_ok_and(|own| own == saved) {
        return false;
    }
    vms_at_port(port, ports).iter().all(|name| *name == vm_name)
}

fn vms_at_port(port: u16, ports: &[(String, u16)]) -> Vec<&str> {
    ports
        .iter()
        .filter(|(_, p)| *p == port)
        .map(|(name, _)| name.as_str())
        .collect()
}

fn names_of_vms(vms: &[&str]) -> String {
    format!("the VMs '{}'", vms.join("' and '"))
}

/// It is an error when a key of a VM could not be saved now. Its server is asked
/// for one only after this, because it gives the first one out once. Returns what
/// is saved for the VM now, to compare before the save. Mirrors
/// checkLoginsCanBeSaved in packages/cli/src/utils/profile-store.ts.
pub fn check_vm_login_can_be_saved(vm_name: &str) -> Result<serde_json::Value, String> {
    match appliance_dir() {
        Some(dir) => {
            check_can_be_saved_in(&dir, vm_name, &vm_ports(), has_stored_key, SAVE_TIMEOUT)
        }
        None => Err("there is no home folder to save a key in".to_string()),
    }
}

fn check_can_be_saved_in(
    dir: &std::path::Path,
    vm_name: &str,
    ports: &[(String, u16)],
    has_stored_key: impl Fn(&str) -> Result<bool, String>,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let _lock = ProfilesLock::acquire(dir, timeout)?;
    let file = read_profiles(dir)?;
    check_logins(&file, vm_name, ports, has_stored_key)?;
    let mut names = vec!["profiles.json"];
    // Only the copy of the active login is changed there.
    let active = file["activeProfile"].as_str();
    if active.is_none_or(|active| vm_profile_ids(vm_name).iter().any(|id| id == active)) {
        names.push("credentials.json");
    }
    for name in names {
        let path = dir.join(name);
        match std::fs::read(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err(format!("read {}: {e}", path.display()));
            }
            _ => {}
        }
        // Not a file that is only read-only for its owner: a new one can take its
        // place. macOS has a flag against that, and on Windows read-only is one.
        match std::fs::OpenOptions::new().write(true).open(&path) {
            Err(e)
                if e.kind() == std::io::ErrorKind::PermissionDenied
                    && (cfg!(windows) || e.raw_os_error() == Some(1)) =>
            {
                return Err(format!("write {}: {e}", path.display()));
            }
            _ => {}
        }
    }
    let test = new_secret_file(dir, "profiles.json.test", b"test")?;
    std::fs::remove_file(&test).map_err(|e| format!("remove {}: {e}", test.display()))?;
    Ok(logins_of(&file, vm_name))
}

/// Refuse to save a key of a VM while that would replace a login to another
/// server, or a stored key that no profile has, or while another VM has the
/// same port. Mirrors checkVmLogins in packages/cli/src/utils/vm-login.ts.
fn check_logins(
    file: &serde_json::Value,
    vm_name: &str,
    ports: &[(String, u16)],
    has_stored_key: impl Fn(&str) -> Result<bool, String>,
) -> Result<(), String> {
    if let Some((_, port)) = ports.iter().find(|(name, _)| name == vm_name) {
        let vms = vms_at_port(*port, ports);
        if vms.len() > 1 {
            return Err(format!("{} have the same port {port}", names_of_vms(&vms)));
        }
    }
    for name in vm_profile_ids(vm_name) {
        let entry = file.get("profiles").and_then(|p| p.get(&name));
        if entry.is_none() && has_stored_key(&name)? {
            return Err(format!(
                "the credential store has a key named '{name}', but no profile says which server it is for. \
                 If you do not need that key, remove it with `appliance profile remove {name}`"
            ));
        }
        if entry.is_some_and(|entry| !is_own_login(saved_address(entry), vm_name, ports)) {
            return Err(format!(
                "the profile '{name}' is a login to another server, and it is kept"
            ));
        }
    }
    Ok(())
}

/// Whether the credential store has a key under the name of a profile. Only on
/// Windows is it the place for the keys of all of them.
#[cfg(windows)]
fn has_stored_key(profile: &str) -> Result<bool, String> {
    use appliance_credential_store::{encode_identifier, CredentialStore, KeyringStore, StoreKey};
    let stored =
        StoreKey::cluster(encode_identifier(profile)).and_then(|key| KeyringStore::new().get(&key));
    stored
        .map(|key| key.is_some())
        .map_err(|e| format!("read the stored key of '{profile}': {e}"))
}

#[cfg(not(windows))]
fn has_stored_key(_profile: &str) -> Result<bool, String> {
    Ok(false)
}

/// Read the profiles, or start an empty set when there are none yet. A file
/// that can't be read, or is not as it should be, is an error: a write would
/// lose its logins.
fn read_profiles(dir: &std::path::Path) -> Result<serde_json::Value, String> {
    let path = dir.join("profiles.json");
    if let Some(file) = read_json(&path)? {
        return if has_profiles(&file) {
            Ok(file)
        } else {
            Err(format!("{} is damaged", path.display()))
        };
    }
    let mut file = serde_json::json!({ "version": 1, "activeProfile": null, "profiles": {} });
    // A login from before there were profiles becomes the `default` one, as in
    // readProfiles in profile-store.ts.
    if let Some(old) = read_json(&dir.join("credentials.json"))? {
        let has = |field: &str| old[field].as_str().is_some_and(|v| !v.is_empty());
        if has("apiUrl") && has("keyId") && has("secret") {
            file["activeProfile"] = "default".into();
            file["profiles"]["default"] = serde_json::json!({
                "apiUrl": old["apiUrl"],
                "keyId": old["keyId"],
                "secret": old["secret"],
                "managed": "cli",
            });
        }
    }
    Ok(file)
}

fn has_profiles(file: &serde_json::Value) -> bool {
    let is_text = |value: Option<&serde_json::Value>| value.is_none_or(|v| v.is_string());
    let is_profile = |entry: &serde_json::Value| {
        entry.is_object()
            && ["apiUrl", "keyId", "secret", "managed"]
                .iter()
                .all(|field| is_text(entry.get(field)))
    };
    let active = file.get("activeProfile").filter(|v| !v.is_null());
    let profiles = file.get("profiles").and_then(|p| p.as_object());
    is_text(active) && profiles.is_some_and(|profiles| profiles.values().all(is_profile))
}

/// The address of the api-server of the VM at `host_port`.
pub fn api_url(host_port: u16) -> String {
    format!("http://api.appliance.localhost:{host_port}")
}

/// An address to show: only its origin, because a password or a key can be in
/// the rest. Mirrors shownAddress in packages/cli/src/utils/vm-login.ts.
fn shown_address(saved: &str) -> String {
    match url::Url::parse(saved) {
        Ok(url) if url.has_host() => {
            let rest = url.path() != "/" || url.query().is_some() || url.fragment().is_some();
            let origin = url.origin().ascii_serialization();
            origin + if rest { " with a path" } else { "" }
        }
        _ => "an address that is missing or damaged".to_string(),
    }
}

/// What to add to an address whose port two VMs have.
fn shared_port(saved: &str, ports: &[(String, u16)]) -> String {
    let port = url::Url::parse(saved)
        .ok()
        .and_then(|url| url.port_or_known_default());
    let vms = port
        .map(|port| vms_at_port(port, ports))
        .unwrap_or_default();
    if vms.len() < 2 {
        String::new()
    } else {
        format!(", the port of {}", names_of_vms(&vms))
    }
}

fn saved_address(entry: &serde_json::Value) -> &str {
    entry["apiUrl"].as_str().unwrap_or("")
}

fn read_json(path: &std::path::Path) -> Result<Option<serde_json::Value>, String> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("read {}: {e}", path.display())),
    };
    let parsed = serde_json::from_str(&raw);
    parsed.map(Some).map_err(|e| format!("parse {}: {e}", path.display()))
}

/// Whether nothing is lost when credentials.json is replaced: it has no login,
/// or one of these profiles has the same. An old version of the CLI saves only
/// there. Mirrors isOldLoginInProfiles in profile-store.ts.
fn is_old_login_in_profiles(dir: &std::path::Path, file: &serde_json::Value) -> bool {
    let old = match read_json(&dir.join("credentials.json")) {
        Ok(Some(old)) => old,
        Ok(None) => return true,
        Err(_) => return false,
    };
    if !old.is_object() {
        return false;
    }
    if old["secret"].as_str().unwrap_or("").is_empty() {
        return true;
    }
    let is_same = |entry: &serde_json::Value| {
        ["apiUrl", "keyId", "secret"].iter().all(|field| entry[*field] == old[*field])
    };
    file["profiles"].as_object().is_some_and(|profiles| profiles.values().any(is_same))
}

/// Put a new key in a file of its own that only this user can read, before
/// anything else is done with it. None when no folder takes it. Mirrors keepKey
/// in packages/cli/src/utils/new-key.ts.
pub fn keep_key(key: &ProfileCredentials) -> Option<PathBuf> {
    let home = crate::store::user_home();
    let folders = [appliance_dir(), home, Some(std::env::temp_dir())];
    keep_key_in(folders.into_iter().flatten(), key)
}

fn keep_key_in(
    mut folders: impl Iterator<Item = PathBuf>,
    key: &ProfileCredentials,
) -> Option<PathBuf> {
    let value = serde_json::json!({
        "type": "appliance-unsaved-key", "version": 1,
        "apiUrl": key.api_url, "keyId": key.key_id, "secret": key.secret,
    });
    let value = format!("{value:#}");
    folders.find_map(|folder| new_secret_file(&folder, "unsaved-key", value.as_bytes()).ok())
}

/// Write a new file `<name>-<number>.json`. It is there with all its content or
/// not at all, and never takes the place of another.
fn new_secret_file(folder: &std::path::Path, name: &str, value: &[u8]) -> Result<PathBuf, String> {
    static COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let count = COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    let time = now.map(|time| time.as_nanos()).unwrap_or(0);
    let complete = folder.join(format!("{name}.{}-{time}-{count}.new", std::process::id()));
    crate::fs_acl::write_secret_file(&complete, value).map_err(|e| format!("{e:#}"))?;
    let mut number = 1;
    let result = loop {
        let file = folder.join(format!("{name}-{number}.json"));
        match std::fs::hard_link(&complete, &file) {
            Ok(()) => break Ok(file),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => number += 1,
            Err(e) => break Err(format!("write {}: {e}", file.display())),
        }
    };
    let _ = std::fs::remove_file(complete);
    result
}

/// How to save a key that is in a file. Never the key itself. `seen` is what was
/// saved for the VM when the key was asked for: another login that is there now
/// is not to be replaced.
pub fn how_to_save(
    key: &ProfileCredentials,
    file: Option<&std::path::Path>,
    vm_name: &str,
    seen: &serde_json::Value,
) -> String {
    let profiles = appliance_dir().and_then(|dir| read_profiles(&dir).ok());
    how_to_save_with(profiles.as_ref(), key, file, vm_name, seen)
}

fn how_to_save_with(
    profiles: Option<&serde_json::Value>,
    key: &ProfileCredentials,
    file: Option<&std::path::Path>,
    vm_name: &str,
    seen: &serde_json::Value,
) -> String {
    let (id, address) = (&key.key_id, &key.api_url);
    let Some(file) = file else {
        return format!(
            "The new key {id} for {address} could not be kept in a file either: it is lost, so \
             remove it on the server."
        );
    };
    let own = vm_profile_ids(vm_name).remove(0);
    let mut name = own.clone();
    if let Some(profiles) = profiles.filter(|profiles| logins_of(profiles, vm_name) != *seen) {
        let mut number = 2;
        while !profiles["profiles"][&name].is_null() {
            name = format!("{own}-{number}");
            number += 1;
        }
    }
    let file_name = file.display().to_string();
    format!(
        "The new key {id} for {address} is in {file_name}. To save it, run: appliance login \
         --profile {} --key-file {}\nThat also deletes the file, when the login worked.",
        argument(&name),
        argument(&file_name)
    )
}

/// For a command that a person copies.
fn argument(value: &str) -> String {
    let is_plain = |c: char| {
        c.is_ascii_alphanumeric() || "_./:-".contains(c) || (cfg!(windows) && "\\~".contains(c))
    };
    if value.chars().all(is_plain) {
        value.to_string()
    } else if cfg!(windows) {
        format!("\"{value}\"")
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

/// What is saved for the profiles of a VM, to compare.
fn logins_of(file: &serde_json::Value, vm_name: &str) -> serde_json::Value {
    let ids = vm_profile_ids(vm_name);
    ids.iter().map(|id| file["profiles"][id].clone()).collect()
}

fn has_new_key(file: &serde_json::Value, vm_name: &str, key: &ProfileCredentials) -> bool {
    vm_profile_ids(vm_name).iter().all(|id| {
        let entry = &file["profiles"][id];
        entry["apiUrl"] == key.api_url.as_str()
            && entry["keyId"] == key.key_id.as_str()
            && entry["secret"] == key.secret.as_str()
    })
}

/// What happened to a login with the name of a deleted VM.
#[derive(Debug, PartialEq)]
pub enum DeletedVmLogin {
    Removed { profile: String },
    Kept { profile: String, reason: String },
}

impl std::fmt::Display for DeletedVmLogin {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Self::Removed { profile } => write!(f, "removed credential profile '{profile}'"),
            Self::Kept { profile, reason } => {
                write!(f, "kept credential profile '{profile}': {reason}")
            }
        }
    }
}

/// A login with the name of a VM, as it was before the VM was deleted.
pub struct VmLogin {
    profile: String,
    entry: serde_json::Value,
    /// When it is not a login to this VM: where it goes.
    other: Option<String>,
}

/// The logins that have the name of a VM, and whether they are its own. Read
/// this before the VM is deleted: it still has its port then.
pub fn vm_logins(vm_name: &str) -> Result<Vec<VmLogin>, String> {
    match appliance_dir() {
        Some(dir) => vm_logins_in(&dir, vm_name, &vm_ports()),
        None => Ok(Vec::new()),
    }
}

fn vm_logins_in(
    dir: &std::path::Path,
    vm_name: &str,
    ports: &[(String, u16)],
) -> Result<Vec<VmLogin>, String> {
    let file = match read_json(&dir.join("profiles.json"))? {
        Some(_) => read_profiles(dir)?,
        None => return Ok(Vec::new()),
    };
    let mut logins = Vec::new();
    for profile in vm_profile_ids(vm_name) {
        if let Some(entry) = file["profiles"].get(&profile) {
            let saved = saved_address(entry);
            let is_own = is_own_login(saved, vm_name, ports);
            let other = (!is_own).then(|| shown_address(saved) + &shared_port(saved, ports));
            logins.push(VmLogin {
                profile,
                entry: entry.clone(),
                other,
            });
        }
    }
    Ok(logins)
}

/// Remove the logins of a deleted VM — the engine-side counterpart of
/// the CLI's removeVmLogins (profile-store.ts), so `appliance-vm delete`
/// leaves no orphan clusters behind in the CLI and desktop. A login to
/// another server stays, and one that was changed since. Same protocol as
/// the upsert: lock, edit the raw tree (never dropping unknown fields),
/// atomic write, legacy credentials.json mirror.
pub fn remove_vm_logins(before: Vec<VmLogin>) -> Result<Vec<DeletedVmLogin>, String> {
    match appliance_dir() {
        Some(dir) => remove_vm_logins_in(&dir, before),
        None => Ok(Vec::new()),
    }
}

fn remove_vm_logins_in(
    dir: &std::path::Path,
    before: Vec<VmLogin>,
) -> Result<Vec<DeletedVmLogin>, String> {
    if before.is_empty() {
        return Ok(Vec::new());
    }
    let path = dir.join("profiles.json");
    // Lock BEFORE the read: this is a read-modify-write, and reading
    // outside the lock could drop a concurrent writer's update.
    let _lock = ProfilesLock::acquire(dir, REMOVE_TIMEOUT)?;
    let mut file = read_profiles(dir)?;
    let replaces_old_login = is_old_login_in_profiles(dir, &file);
    let mut logins = Vec::new();
    let mut is_changed = false;
    for VmLogin {
        profile,
        entry,
        other,
    } in before
    {
        let Some(now) = file["profiles"].get(&profile) else {
            continue;
        };
        let reason = match other {
            Some(address) => format!("it is a login to {address}"),
            None if *now != entry => "it has just been changed".to_string(),
            None => {
                is_changed |= remove_profile_from_tree(&mut file, &profile);
                logins.push(DeletedVmLogin::Removed { profile });
                continue;
            }
        };
        logins.push(DeletedVmLogin::Kept { profile, reason });
    }
    if !is_changed {
        return Ok(logins);
    }
    atomic_write_json(&path, &file)?;
    if replaces_old_login {
        mirror_to_credentials_file(dir, &file)?;
    }
    Ok(logins)
}

/// Pure tree edit for `remove_vm_logins`: drop the entry and, when it was
/// the active profile, fall back to the first remaining profile (or
/// null when the store is now empty) — the activeProfile rule of
/// removeProfile in profile-store.ts. ("First" here is serde_json's
/// sorted key order rather than JS insertion order; both are arbitrary
/// fallbacks, not a contract.) Returns whether the profile existed.
fn remove_profile_from_tree(file: &mut serde_json::Value, profile_name: &str) -> bool {
    let Some(profiles) = file.get_mut("profiles").and_then(|p| p.as_object_mut()) else {
        return false;
    };
    if profiles.remove(profile_name).is_none() {
        return false;
    }
    let next_active = profiles.keys().next().cloned();
    let was_active = file
        .get("activeProfile")
        .and_then(|v| v.as_str())
        .is_some_and(|active| active == profile_name);
    if was_active {
        if let Some(root) = file.as_object_mut() {
            root.insert(
                "activeProfile".into(),
                next_active.map(Into::into).unwrap_or(serde_json::Value::Null),
            );
        }
    }
    true
}

/// Give credentials.json the active login, or none when no profile is active, so
/// that a downgraded CLI doesn't keep using stale creds. The file has more than
/// that login, for example the account sign-in, and that stays.
fn mirror_to_credentials_file(
    dir: &std::path::Path,
    file: &serde_json::Value,
) -> Result<(), String> {
    let path = dir.join("credentials.json");
    let mut saved = match read_json(&path)? {
        None => serde_json::Map::new(),
        Some(serde_json::Value::Object(saved)) => saved,
        Some(_) => return Err(format!("{} is damaged", path.display())),
    };
    let login = legacy_mirror_of(file);
    for field in ["apiUrl", "keyId", "secret"] {
        match &login {
            Some(login) => saved.insert(field.into(), login[field].clone()),
            None => saved.remove(field),
        };
    }
    if !saved.is_empty() {
        return atomic_write_json(&path, &serde_json::Value::Object(saved));
    }
    match std::fs::remove_file(&path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("remove {}: {e}", path.display()))
        }
        _ => Ok(()),
    }
}

/// The legacy credentials.json payload mirroring the active profile,
/// or None when no active profile exists (the mirror must be cleared).
/// Matches writeProfiles in profile-store.ts.
fn legacy_mirror_of(file: &serde_json::Value) -> Option<serde_json::Value> {
    let active = file.get("activeProfile")?.as_str()?;
    let entry = file.get("profiles")?.get(active)?.as_object()?;
    Some(serde_json::json!({
        "apiUrl": entry.get("apiUrl").cloned().unwrap_or_default(),
        "keyId": entry.get("keyId").cloned().unwrap_or_default(),
        "secret": entry.get("secret").cloned().unwrap_or_default(),
    }))
}

/// Read a profile's stored key id, if the entry exists and carries one.
/// Used by the bring-up mint to decide whether the host already holds a
/// credential for this VM.
pub fn profile_key_id(profile_name: &str) -> Option<String> {
    let path = appliance_dir()?.join("profiles.json");
    let raw = std::fs::read_to_string(path).ok()?;
    let file: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let key_id = file
        .get("profiles")?
        .get(profile_name)?
        .get("keyId")?
        .as_str()?
        .to_string();
    if key_id.is_empty() {
        None
    } else {
        Some(key_id)
    }
}

fn atomic_write_json(path: &std::path::Path, value: &serde_json::Value) -> Result<(), String> {
    let raw = serde_json::to_string_pretty(value).map_err(|e| format!("serialize: {e}"))?;
    // The files have secrets: nobody else can open them at any time.
    appliance_credential_store::write_secret_file(path, raw.as_bytes())
        .map_err(|e| format!("write {}: {e}", path.display()))
}

/// RFC 3339 UTC timestamp without a chrono dependency — seconds
/// precision is plenty for an informational createdAt.
fn now_iso8601() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    epoch_to_iso8601(secs)
}

/// Civil-from-days (Howard Hinnant) conversion, mirroring the approach
/// the vz clock-sync already uses — no dependency for one timestamp.
fn epoch_to_iso8601(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mth = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mth <= 2 { y + 1 } else { y };
    format!("{y:04}-{mth:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

/// Cross-process lock via an O_EXCL lockfile, as withProfilesLock in
/// packages/cli/src/utils/profiles-lock.ts: nothing is written without it, and
/// it is never taken from another program, which can still be at work.
#[derive(Debug)]
struct ProfilesLock {
    path: PathBuf,
}

impl ProfilesLock {
    fn acquire(dir: &std::path::Path, timeout: Duration) -> Result<Self, String> {
        let path = dir.join("profiles.json.lock");
        let deadline = std::time::Instant::now() + timeout;
        loop {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(_) => return Ok(Self { path }),
                // Windows says the second while the last lock is being deleted.
                Err(e)
                    if e.kind() == std::io::ErrorKind::AlreadyExists
                        || (cfg!(windows) && e.kind() == std::io::ErrorKind::PermissionDenied) =>
                {
                    if std::time::Instant::now() >= deadline {
                        return Err(format!(
                            "the saved logins are busy, so nothing was changed. If no Appliance process is running, remove {}",
                            path.display()
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(e) => return Err(format!("lock {}: {e}", path.display())),
            }
        }
    }
}

impl Drop for ProfilesLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_vm_owns_local_and_legacy_microvm_profiles() {
        assert_eq!(vm_profile_ids("appliance"), vec!["local", "microvm"]);
        assert_eq!(vm_profile_ids("claude"), vec!["microvm-claude"]);
    }

    /// Writes both files, then checks the one called `name`.
    fn assert_written_privately(name: &str) {
        use std::io::Read as _;

        let dir = std::env::temp_dir().join(format!("appliance-vm-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        // The temporary name that the file used to have is easy to guess.
        let guessed = dir.join(format!("{name}.tmp"));
        std::fs::write(&guessed, "").unwrap();
        let mut watcher = std::fs::File::open(&guessed).unwrap();
        let credentials = ProfileCredentials {
            api_url: "http://api.appliance.localhost:8081".into(),
            key_id: "key".into(),
            secret: "s3cret".into(),
        };
        let save = || {
            upsert_vm_credentials_in(
                &dir,
                "appliance",
                &[],
                &credentials,
                &saved_now(&dir),
                |_| Ok(false),
                Duration::ZERO,
            )
        };
        save().unwrap();

        let mut seen = String::new();
        watcher.read_to_string(&mut seen).unwrap();
        assert_eq!(seen, "", "another program could read the secret");
        let path = dir.join(name);
        assert!(std::fs::read_to_string(&path).unwrap().contains("s3cret"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        #[cfg(windows)]
        {
            let output = std::process::Command::new("icacls").arg(&path).output();
            let listing = String::from_utf8_lossy(&output.unwrap().stdout).into_owned();
            // Three accounts with their own entry, and none that is inherited.
            assert_eq!(listing.matches(":(F)").count(), 3, "{listing}");
            assert!(!listing.contains("(I)"), "{listing}");
        }

        // A file cannot replace a folder: the write fails, and leaves nothing.
        // A credentials.json that can't be read is not written at all.
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir_all(path.join("old")).unwrap();
        let saved = save();
        assert_eq!(saved.is_err(), name == "profiles.json");
        assert!(path.join("old").is_dir());
        drop(watcher);
        std::fs::remove_file(&guessed).unwrap();
        for entry in std::fs::read_dir(&dir).unwrap() {
            let left = entry.unwrap().file_name().into_string().unwrap();
            assert!(
                ["profiles.json", "credentials.json"].contains(&left.as_str()),
                "{left}"
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn profiles_are_written_privately() {
        assert_written_privately("profiles.json");
    }

    #[test]
    fn legacy_credentials_are_written_privately() {
        assert_written_privately("credentials.json");
    }

    fn store(active: Option<&str>, names: &[&str]) -> serde_json::Value {
        let mut profiles = serde_json::Map::new();
        for name in names {
            profiles.insert(
                name.to_string(),
                serde_json::json!({
                    "apiUrl": format!("http://api.appliance.localhost:8081/{name}"),
                    "keyId": format!("key-{name}"),
                    "secret": format!("s3cret-{name}"),
                    // A field this writer doesn't know about must survive.
                    "stateBackendUrl": "s3://state",
                }),
            );
        }
        serde_json::json!({
            "version": 1,
            "activeProfile": active,
            "profiles": profiles,
        })
    }

    #[test]
    fn removing_a_missing_profile_is_a_no_op() {
        let mut file = store(Some("local"), &["local"]);
        let before = file.clone();
        assert!(!remove_profile_from_tree(&mut file, "microvm-ghost"));
        assert_eq!(file, before, "a miss must not rewrite anything");
    }

    #[test]
    fn removing_an_inactive_profile_keeps_the_active_slot() {
        let mut file = store(Some("local"), &["local", "microvm-x"]);
        assert!(remove_profile_from_tree(&mut file, "microvm-x"));
        assert_eq!(file["activeProfile"], "local");
        assert!(file["profiles"].get("microvm-x").is_none());
        // Untouched entries keep their unknown fields.
        assert_eq!(file["profiles"]["local"]["stateBackendUrl"], "s3://state");
    }

    #[test]
    fn removing_the_active_profile_falls_back_to_a_remaining_one() {
        let mut file = store(Some("local"), &["local", "prod"]);
        assert!(remove_profile_from_tree(&mut file, "local"));
        assert_eq!(file["activeProfile"], "prod");
        // The legacy mirror follows the new active profile.
        let legacy = legacy_mirror_of(&file).expect("an active profile mirrors");
        assert_eq!(legacy["keyId"], "key-prod");
        assert_eq!(legacy["secret"], "s3cret-prod");
    }

    #[test]
    fn removing_the_last_profile_clears_active_and_the_mirror() {
        let mut file = store(Some("local"), &["local"]);
        assert!(remove_profile_from_tree(&mut file, "local"));
        assert!(file["activeProfile"].is_null());
        // No active profile → the caller must delete credentials.json.
        assert!(legacy_mirror_of(&file).is_none());
    }

    #[test]
    fn an_address_belongs_to_the_vm_that_the_shared_examples_say() {
        let raw = include_str!("../testdata/vm-logins.json");
        let examples: serde_json::Value = serde_json::from_str(raw).unwrap();
        let ports = examples["ports"].as_object().unwrap().iter();
        let ports: Vec<(String, u16)> =
            ports.map(|(name, port)| (name.clone(), port.as_u64().unwrap() as u16)).collect();
        for login in examples["logins"].as_array().unwrap() {
            let url = login["apiUrl"].as_str().unwrap();
            let names = examples["names"].as_array().unwrap().iter();
            let of = names.filter(|name| is_own_login(url, name.as_str().unwrap(), &ports));
            assert_eq!(serde_json::Value::from_iter(of.cloned()), login["of"], "{url}");
        }
    }

    /// Runs `action` in a folder with these two files, and gives its result and
    /// what the files have then.
    fn with_files<T>(
        name: &str,
        files: [Option<&str>; 2],
        action: impl FnOnce(&std::path::Path) -> T,
    ) -> (T, [Option<String>; 2]) {
        let dir = std::env::temp_dir().join(format!("appliance-vm-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let paths = [dir.join("profiles.json"), dir.join("credentials.json")];
        for (path, content) in paths.iter().zip(files) {
            if let Some(content) = content {
                std::fs::write(path, content).unwrap();
            }
        }
        let result = action(&dir);
        let after = paths.map(|path| std::fs::read_to_string(path).ok());
        std::fs::remove_dir_all(dir).unwrap();
        (result, after)
    }

    fn login(url: &str) -> serde_json::Value {
        serde_json::json!({ "apiUrl": url, "keyId": "k", "secret": "s", "name": "Mine" })
    }

    /// Deletes a VM: its logins are read before that, and removed after.
    fn delete_logins(
        dir: &std::path::Path,
        vm_name: &str,
        ports: &[(String, u16)],
    ) -> Result<Vec<DeletedVmLogin>, String> {
        remove_vm_logins_in(dir, vm_logins_in(dir, vm_name, ports)?)
    }

    fn saved_now(dir: &std::path::Path) -> serde_json::Value {
        read_profiles(dir).map_or(serde_json::Value::Null, |file| {
            logins_of(&file, "appliance")
        })
    }

    /// Saves a key for the default VM.
    fn save_key(name: &str, files: [Option<&str>; 2]) -> (Result<(), String>, [Option<String>; 2]) {
        let ports = [("appliance".to_string(), 8081), ("dev".to_string(), 8082)];
        let new = ProfileCredentials {
            api_url: api_url(8081),
            key_id: "new-key".into(),
            secret: "new-secret".into(),
        };
        with_files(name, files, |dir| {
            upsert_vm_credentials_in(
                dir,
                "appliance",
                &ports,
                &new,
                &saved_now(dir),
                |_| Ok(false),
                Duration::ZERO,
            )
        })
    }

    /// The check before a server is asked for a key of the default VM.
    fn check(
        name: &str,
        files: [Option<&str>; 2],
        before: impl Fn(&std::path::Path),
    ) -> Result<(), String> {
        let ports = [("appliance".to_string(), 8081)];
        let (result, after) = with_files(name, files, |dir| {
            before(dir);
            check_can_be_saved_in(dir, "appliance", &ports, |_| Ok(false), Duration::ZERO)
        });
        let result = result.map(|_| ());
        assert_eq!(after, files.map(|file| file.map(String::from)), "{name}");
        result
    }

    #[test]
    fn a_key_is_asked_for_only_when_it_can_be_saved() {
        let good = serde_json::json!({ "profiles": { "mine": login("https://api.example.com") } });
        let good = good.to_string();
        check("can-save", [Some(&good), None], |_| {}).unwrap();
        check("can-save-first", [None, None], |_| {}).unwrap();
        for (name, damaged) in [
            ("cut-off", r#"{"profiles":{"#),
            ("damaged-entry", r#"{"profiles":{"bad":{"apiUrl":7}}}"#),
        ] {
            check(name, [Some(damaged), None], |_| {}).unwrap_err();
        }
        let busy = check("busy", [Some(&good), None], |dir| {
            std::fs::write(dir.join("profiles.json.lock"), "").unwrap()
        });
        assert!(busy.unwrap_err().contains("busy"));
    }

    #[cfg(unix)]
    #[test]
    fn no_key_is_asked_for_when_the_folder_is_not_writable() {
        use std::os::unix::fs::PermissionsExt;
        let rights = |dir: &std::path::Path, mode| {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode)).unwrap()
        };
        let (result, _) = with_files("not-writable", [Some("{}"), None], |dir| {
            rights(dir, 0o500);
            let result =
                check_can_be_saved_in(dir, "appliance", &[], |_| Ok(false), Duration::ZERO);
            rights(dir, 0o700);
            result
        });
        assert!(result.unwrap_err().contains("profiles.json"));
    }

    fn new_key() -> ProfileCredentials {
        ProfileCredentials {
            api_url: api_url(8081),
            key_id: "new-key".into(),
            secret: "new-secret".into(),
        }
    }

    #[test]
    fn a_new_key_is_kept_in_a_new_private_file() {
        let key = new_key();
        with_files("kept-key", [None, None], |dir| {
            let first = dir.join("unsaved-key-1.json");
            std::fs::write(&first, "an earlier key").unwrap();
            let folders = [dir.join("missing"), dir.to_path_buf()];
            let kept = keep_key_in(folders.into_iter(), &key).unwrap();
            assert_eq!(kept, dir.join("unsaved-key-2.json"));
            assert_eq!(std::fs::read_to_string(first).unwrap(), "an earlier key");
            assert_eq!(std::fs::read_dir(dir).unwrap().count(), 2);
            let content = read_json(&kept).unwrap().unwrap();
            let expected = serde_json::json!({
                "type": "appliance-unsaved-key", "version": 1,
                "apiUrl": api_url(8081), "keyId": "new-key", "secret": "new-secret",
            });
            assert_eq!(content, expected);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&kept).unwrap().permissions().mode();
                assert_eq!(mode & 0o777, 0o600);
            }
            assert_eq!(keep_key_in([dir.join("missing")].into_iter(), &key), None);
        });
    }

    #[test]
    fn the_command_to_save_a_kept_key_replaces_no_other_login() {
        let key = new_key();
        let text = |now: serde_json::Value, seen: serde_json::Value, file: Option<&str>| {
            let profiles = serde_json::json!({ "profiles": now });
            let seen = logins_of(&serde_json::json!({ "profiles": seen }), "dev");
            let file = file.map(std::path::Path::new);
            let text = how_to_save_with(Some(&profiles), &key, file, "dev", &seen);
            assert!(
                text.contains("new-key") && !text.contains("new-secret"),
                "{text}"
            );
            assert!(text.contains(&api_url(8081)), "{text}");
            text
        };
        let (none, mine) = (
            serde_json::json!({}),
            serde_json::json!({ "microvm-dev": login("a") }),
        );
        let same = text(mine.clone(), mine.clone(), Some("/a/k.json"));
        assert!(same.contains("appliance login --profile microvm-dev --key-file /a/k.json\n"));
        let changed = text(mine, none.clone(), Some("/a b/k.json"));
        assert!(
            changed.contains("--profile microvm-dev-2 --key-file"),
            "{changed}"
        );
        #[cfg(unix)]
        assert!(changed.contains("--key-file '/a b/k.json'"), "{changed}");
        assert!(text(none.clone(), none, None).contains("lost"));
    }

    #[test]
    fn a_login_that_was_changed_meanwhile_is_not_replaced() {
        let own = |key: &str| {
            let mut own = login(&api_url(8081));
            own["keyId"] = key.into();
            serde_json::json!({ "profiles": { "local": own } }).to_string()
        };
        let ports = [("appliance".to_string(), 8081)];
        let mut seen = serde_json::Value::Null;
        let path = "profiles.json";
        let (result, after) = with_files("meanwhile", [Some(&own("old")), None], |dir| {
            seen = check_can_be_saved_in(dir, "appliance", &ports, |_| Ok(false), Duration::ZERO)?;
            std::fs::write(dir.join(path), own("theirs")).unwrap();
            let save = || {
                let none = |_: &str| Ok(false);
                upsert_vm_credentials_in(
                    dir,
                    "appliance",
                    &ports,
                    &new_key(),
                    &seen,
                    none,
                    Duration::ZERO,
                )
            };
            let refused = save().unwrap_err();
            assert_eq!(
                std::fs::read_to_string(dir.join(path)).unwrap(),
                own("theirs")
            );
            // It is saved over the one that was seen, and once more after a try
            // that failed halfway.
            std::fs::write(dir.join(path), own("old")).unwrap();
            save()?;
            save()?;
            Ok::<_, String>(refused)
        });
        assert!(result.unwrap().contains("changed meanwhile"));
        assert!(after[0].as_ref().unwrap().contains("new-secret"));
    }

    /// Only the copy of the active login is in credentials.json.
    #[test]
    fn an_unreadable_credentials_file_matters_only_for_the_active_login() {
        for (active, is_ok) in [("other", true), ("local", false)] {
            let file = serde_json::json!({ "activeProfile": active, "profiles": {
                "other": login("https://api.example.com"), "local": login(&api_url(8081)),
            } });
            let dir = std::env::temp_dir().join(format!("appliance-vm-old-{}", std::process::id()));
            std::fs::create_dir_all(dir.join("credentials.json")).unwrap();
            std::fs::write(dir.join("profiles.json"), file.to_string()).unwrap();
            let ports = [("appliance".to_string(), 8081)];
            let none = |_: &str| Ok(false);
            let seen = check_can_be_saved_in(&dir, "appliance", &ports, none, Duration::ZERO);
            assert_eq!(seen.is_ok(), is_ok, "{seen:?}");
            if let Ok(seen) = seen {
                let zero = Duration::ZERO;
                upsert_vm_credentials_in(&dir, "appliance", &ports, &new_key(), &seen, none, zero)
                    .unwrap();
            }
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn a_login_to_another_server_is_never_replaced() {
        for (name, url) in [
            ("local", "https://api.example.com"),
            ("microvm", "https://api.example.com"),
            ("local", "http://api.appliance.localhost:8082"),
        ] {
            let mut file = store(Some("prod"), &["prod"]);
            file["profiles"][name] = login(url);
            let before = file.to_string();
            let (saved, after) = save_key("other-login", [Some(&before), Some("{}")]);
            assert!(saved.unwrap_err().contains(&format!("'{name}'")));
            assert_eq!(after, [Some(before), Some("{}".into())]);
        }
    }

    #[test]
    fn a_file_of_another_form_is_not_replaced() {
        let entry = login("https://team.example");
        for file in [
            serde_json::json!({}),
            serde_json::json!([]),
            serde_json::json!({ "profiles": [entry] }),
            serde_json::json!({ "profiles": { "prod": [entry] } }),
            serde_json::json!({ "profiles": { "prod": { "apiUrl": { "url": "x" } } } }),
            serde_json::json!({ "profiles": { "prod": { "secret": 7 } } }),
            serde_json::json!({ "profiles": {}, "activeProfile": ["prod"] }),
        ] {
            let file = file.to_string();
            let (saved, after) = save_key("other-form", [Some(&file), None]);
            assert!(saved.unwrap_err().ends_with("is damaged"), "{file}");
            assert_eq!(after, [Some(file.clone()), None]);
            let remove = |dir: &std::path::Path| delete_logins(dir, "appliance", &[]);
            let (removed, after) = with_files("remove-other-form", [Some(&file), None], remove);
            assert!(removed.is_err(), "{file}");
            assert_eq!(after, [Some(file), None]);
        }
    }

    #[test]
    fn nothing_is_written_while_another_program_has_the_lock() {
        let mut file = store(Some("local"), &["prod"]);
        file["profiles"]["local"] = login(&api_url(8081));
        let file = file.to_string();
        let new = ProfileCredentials {
            api_url: api_url(8081),
            key_id: "n".into(),
            secret: "s".into(),
        };
        let ((saved, removed), after) = with_files("locked", [Some(&file), None], |dir| {
            let lock = dir.join("profiles.json.lock");
            let held = std::fs::File::create(&lock).unwrap();
            // Whatever its age: only the program itself knows if it is still at work.
            held.set_modified(std::time::SystemTime::now() - Duration::from_secs(3600))
                .unwrap();
            let save = upsert_vm_credentials_in(
                dir,
                "appliance",
                &[],
                &new,
                &saved_now(dir),
                |_| Ok(false),
                Duration::ZERO,
            );
            let removed = delete_logins(dir, "appliance", &[]);
            assert!(lock.exists());
            (save, removed)
        });
        assert!(saved.unwrap_err().contains("busy"));
        assert!(removed.unwrap_err().contains("busy"));
        assert_eq!(after, [Some(file), None]);
    }

    #[test]
    fn a_stored_key_that_no_profile_has_is_kept() {
        let file = store(None, &["local"]);
        let new = ProfileCredentials {
            api_url: api_url(8081),
            key_id: "n".into(),
            secret: "s".into(),
        };
        let mut own = file.clone();
        own["profiles"]["local"] = login(&api_url(8081));
        let save = |stored: Result<bool, String>| {
            let has_stored_key = |name: &str| {
                assert_eq!(name, "microvm", "the other one has a profile");
                stored.clone()
            };
            let save = |dir: &std::path::Path| {
                upsert_vm_credentials_in(
                    dir,
                    "appliance",
                    &[],
                    &new,
                    &saved_now(dir),
                    has_stored_key,
                    Duration::ZERO,
                )
            };
            let (saved, [after, _]) =
                with_files("stored-key", [Some(&own.to_string()), None], save);
            assert_eq!(saved.is_ok(), after != Some(own.to_string()));
            saved
        };
        assert!(save(Ok(true)).unwrap_err().contains("'microvm'"));
        assert_eq!(save(Err("denied".into())), Err("denied".into()));
        save(Ok(false)).unwrap();
    }

    #[test]
    fn a_vm_counts_when_only_its_port_can_be_read() {
        let root = std::env::temp_dir().join(format!("appliance-vm-ports-{}", std::process::id()));
        for (name, spec) in [("dev", r#"{"hostPort":8082,"cpus":"many"}"#), ("bad", "{"), ("none", "{}")] {
            std::fs::create_dir_all(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("vm.json"), spec).unwrap();
        }
        assert_eq!(vm_ports_in(&root), [("dev".to_string(), 8082)]);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn two_vms_with_one_port_get_no_key() {
        let ports = [("appliance".to_string(), 8081), ("twin".to_string(), 8081)];
        let new = ProfileCredentials {
            api_url: api_url(8081),
            key_id: "n".into(),
            secret: "s".into(),
        };
        let mut file = store(None, &[]);
        file["profiles"]["local"] = login(&api_url(8081));
        let file = file.to_string();
        let ((saved, removed), after) = with_files("twins", [Some(&file), None], |dir| {
            let saved = upsert_vm_credentials_in(
                dir,
                "appliance",
                &ports,
                &new,
                &saved_now(dir),
                |_| Ok(false),
                Duration::ZERO,
            );
            (saved, delete_logins(dir, "appliance", &ports))
        });
        assert_eq!(
            saved,
            Err("the VMs 'appliance' and 'twin' have the same port 8081".into())
        );
        let kept = removed.unwrap()[0].to_string();
        assert!(
            kept.ends_with("8081, the port of the VMs 'appliance' and 'twin'"),
            "{kept}"
        );
        assert_eq!(after, [Some(file), None]);
    }

    #[test]
    fn a_stale_login_of_this_vm_is_replaced() {
        let mut file = store(None, &[]);
        file["profiles"]["local"] = login(&api_url(8090));
        let (saved, [profiles, _]) = save_key("stale-login", [Some(&file.to_string()), None]);
        saved.unwrap();
        let after: serde_json::Value = serde_json::from_str(&profiles.unwrap()).unwrap();
        assert_eq!(after["profiles"]["local"]["apiUrl"], api_url(8081));
        assert_eq!(after["profiles"]["local"]["keyId"], "new-key");
        assert_eq!(after["profiles"]["local"]["name"], "Mine");
    }

    #[test]
    fn a_damaged_file_is_not_replaced() {
        let half = Some(r#"{"version":1,"profiles":{"prod":{"apiUrl":"https://api.exam"#);
        for files in [[half, None], [None, half]] {
            let (saved, after) = save_key("damaged-file", files);
            assert!(saved.unwrap_err().starts_with("parse "));
            assert_eq!(after, files.map(|content| content.map(String::from)));
        }
    }

    #[test]
    fn a_login_from_before_profiles_is_kept() {
        let old = login("https://api.example.com").to_string();
        let (saved, after) = save_key("old-login", [None, Some(&old)]);
        saved.unwrap();
        let [profiles, credentials] =
            after.map(|raw| serde_json::from_str::<serde_json::Value>(&raw.unwrap()).unwrap());
        assert_eq!(profiles["activeProfile"], "default");
        assert_eq!(profiles["profiles"]["default"]["keyId"], "k");
        assert_eq!(profiles["profiles"]["local"]["keyId"], "new-key");
        assert_eq!(credentials["keyId"], "k");

        // Also when there are profiles, and none of them has it.
        let file = store(None, &[]).to_string();
        let (saved, [_, credentials]) = save_key("old-login-only", [Some(&file), Some(&old)]);
        saved.unwrap();
        assert_eq!(credentials, Some(old));
    }

    #[test]
    fn deleting_a_vm_removes_only_its_own_logins() {
        let ports = [("appliance".to_string(), 8081), ("dev".to_string(), 8082)];
        let kept = |saved: &str, shown: &str| {
            let mut file = store(Some("local"), &["prod"]);
            file["profiles"]["local"] = login(saved);
            // With the port that the VM had before.
            file["profiles"]["microvm"] = login(&api_url(8090));
            let files = [Some(&*file.to_string()), None];
            let (logins, [after, _]) = with_files("delete", files, |dir| {
                delete_logins(dir, "appliance", &ports)
            });
            let expected = [
                DeletedVmLogin::Kept {
                    profile: "local".into(),
                    reason: format!("it is a login to {shown}"),
                },
                DeletedVmLogin::Removed {
                    profile: "microvm".into(),
                },
            ];
            assert_eq!(logins.unwrap(), expected);
            file["profiles"].as_object_mut().unwrap().remove("microvm");
            let after: serde_json::Value = serde_json::from_str(&after.unwrap()).unwrap();
            assert_eq!(after, file);
        };
        kept(
            "https://me:pw@example.com/key?a=b",
            "https://example.com with a path",
        );
        kept("https://example.com:8443", "https://example.com:8443");
        kept(&api_url(8082), "http://api.appliance.localhost:8082");
        kept("nothing", "an address that is missing or damaged");
    }

    #[test]
    fn the_account_sign_in_next_to_the_login_stays() {
        let account = serde_json::json!({ "able": { "refreshToken": "r" } });
        let mut file = store(None, &[]);
        let raw = account.to_string();
        let (saved, [_, after]) =
            save_key("account-save", [Some(&file.to_string()), Some(&raw)]);
        saved.unwrap();
        let after: serde_json::Value = serde_json::from_str(&after.unwrap()).unwrap();
        assert_eq!((&after["able"], &after["keyId"]), (&account["able"], &"new-key".into()));

        file = store(Some("local"), &[]);
        file["profiles"]["local"] = login(&api_url(8081));
        let mut own = login(&api_url(8081));
        own["able"] = account["able"].clone();
        own.as_object_mut().unwrap().remove("name");
        let files = [Some(&*file.to_string()), Some(&*own.to_string())];
        let (removed, [_, after]) =
            with_files("account-delete", files, |dir| delete_logins(dir, "appliance", &[]));
        assert_eq!(removed.unwrap().len(), 1);
        let after: serde_json::Value = serde_json::from_str(&after.unwrap()).unwrap();
        assert_eq!(after, account);
    }

    #[test]
    fn deleting_a_vm_leaves_a_login_that_was_changed_meanwhile() {
        let ports = [("appliance".to_string(), 8081)];
        let mut file = store(None, &[]);
        file["profiles"]["local"] = login(&api_url(8081));
        let mut changed = file.clone();
        changed["profiles"]["local"]["secret"] = "newer".into();
        // One that was made since is not known to be of the deleted VM.
        changed["profiles"]["microvm"] = login(&api_url(8081));
        let (removed, after) =
            with_files("delete-changed", [Some(&file.to_string()), None], |dir| {
                let before = vm_logins_in(dir, "appliance", &ports).unwrap();
                std::fs::write(dir.join("profiles.json"), changed.to_string()).unwrap();
                remove_vm_logins_in(dir, before)
            });
        let reason = "it has just been changed".into();
        assert_eq!(
            removed.unwrap(),
            [DeletedVmLogin::Kept {
                profile: "local".into(),
                reason
            }]
        );
        assert_eq!(after, [Some(changed.to_string()), None]);
    }

    #[test]
    fn deleting_a_vm_leaves_what_it_cannot_read() {
        let half = Some(r#"{"version":1,"profiles":{"prod":{"apiUrl":"https://api.exam"#);
        let remove = |dir: &std::path::Path| delete_logins(dir, "appliance", &[]);
        let (logins, after) = with_files("delete-damaged", [half, None], remove);
        assert!(logins.unwrap_err().starts_with("parse "));
        assert_eq!(after, [half.map(String::from), None]);

        // A login that only credentials.json has.
        let mut file = store(Some("local"), &[]);
        file["profiles"]["local"] = login(&api_url(8081));
        let old = login("https://api.example.com").to_string();
        let files = [Some(&*file.to_string()), Some(&*old)];
        let (logins, [_, credentials]) = with_files("delete-old", files, remove);
        assert_eq!(logins.unwrap(), [DeletedVmLogin::Removed { profile: "local".into() }]);
        assert_eq!(credentials, Some(old));

        // And its own, which is a copy of the profile.
        let mut own = login(&api_url(8081));
        own.as_object_mut().unwrap().remove("name");
        let own = own.to_string();
        let files = [Some(&*file.to_string()), Some(&*own)];
        let (_, [_, credentials]) = with_files("delete-own", files, remove);
        assert_eq!(credentials, None);

        // It is no copy when the profile has another secret, or none here.
        for secret in ["another", ""] {
            file["profiles"]["local"]["secret"] = secret.into();
            let files = [Some(&*file.to_string()), Some(&*own)];
            let (_, [_, credentials]) = with_files("delete-other-secret", files, remove);
            assert_eq!(credentials.as_ref(), Some(&own));
        }
    }

    #[test]
    fn epoch_converts_to_civil_utc() {
        assert_eq!(epoch_to_iso8601(0), "1970-01-01T00:00:00Z");
        // 2026-07-13T00:00:00Z
        assert_eq!(epoch_to_iso8601(1_783_900_800), "2026-07-13T00:00:00Z");
        // Leap-day: 2024-02-29T00:00:00Z is epoch 1709164800; +44696s.
        assert_eq!(epoch_to_iso8601(1_709_209_496), "2024-02-29T12:24:56Z");
    }
}
