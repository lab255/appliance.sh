//! The release signing keyId a VM's guest trusts, kept with the VM.
//!
//! The CLI pins it (`up --release-key-id`, from `PINNED_RELEASE_TRUST`) and
//! the guest's seed gate refuses a signed api-server whose sidecar names any
//! other key. Only the CLI knows the pin, so a later plain `appliance-vm
//! start` (the desktop app, a menu-bar companion, a shell) used to boot the
//! guest with an empty pin, and a cluster VM's control plane was refused
//! ten minutes into bring-up.
//!
//! Now a supplied keyId is stored at `<vm>/release-key-id` (0600) and wins
//! over the stored one, so key rotation through `vm up` replaces it. A
//! start without one uses the stored keyId. Nothing here relaxes the guest
//! gate: with no keyId supplied or stored, a start that would hand the
//! guest signed evidence fails up front instead.

use anyhow::{bail, Context, Result};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::guest::validate_pinned_release_key_id;

const FILE: &str = "release-key-id";

pub(crate) fn path(vm_dir: &Path) -> PathBuf {
    vm_dir.join(FILE)
}

/// The keyId stored for a VM, if any. A file that exists but isn't a
/// well-formed pin, or that others can write, is an error rather than
/// "nothing stored", so a damaged pin is never silently replaced by an
/// empty one.
pub(crate) fn stored(vm_dir: &Path) -> Result<Option<String>> {
    let path = path(vm_dir);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("read {}", path.display())),
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&path)?.permissions().mode();
        if mode & 0o022 != 0 {
            bail!(
                "{} is writable by other users (mode {:o}); delete it and run `appliance vm up` to pin the release key again",
                path.display(),
                mode & 0o777
            );
        }
    }
    let key = text.strip_suffix('\n').unwrap_or(&text);
    if key.is_empty() || validate_pinned_release_key_id(key).is_err() {
        bail!(
            "{} does not hold a release keyId; delete it and run `appliance vm up` to pin the release key again",
            path.display()
        );
    }
    Ok(Some(key.to_string()))
}

/// Store `key` (non-empty, validated) for the VM, replacing any stored one.
/// Written to a sibling and renamed, so a reader never sees half a keyId.
pub(crate) fn store(vm_dir: &Path, key: &str) -> Result<()> {
    if key.is_empty() {
        bail!("refusing to store an empty release keyId");
    }
    validate_pinned_release_key_id(key)?;
    fs::create_dir_all(vm_dir)?;
    let path = path(vm_dir);
    let tmp = vm_dir.join(format!("{FILE}.tmp.{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let write = (|| -> Result<()> {
        let mut file = options
            .open(&tmp)
            .with_context(|| format!("create {}", tmp.display()))?;
        file.write_all(format!("{key}\n").as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp, &path).with_context(|| format!("write {}", path.display()))
    })();
    if write.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write
}

/// The keyId to boot with: `supplied` if non-empty, else the stored one,
/// else empty. `supplied` must already be validated. Stores nothing: that is
/// for after `check_start`, so that a start which is refused leaves the VM
/// with the keyId it had.
pub(crate) fn resolve(vm_dir: &Path, supplied: &str) -> Result<String> {
    if !supplied.is_empty() {
        return Ok(supplied.to_string());
    }
    Ok(stored(vm_dir)?.unwrap_or_default())
}

/// Keep a supplied keyId for later starts. Without one, what is stored stays.
pub(crate) fn keep(vm_dir: &Path, supplied: &str) -> Result<()> {
    if supplied.is_empty() {
        return Ok(());
    }
    store(vm_dir, supplied)
}

/// For the resident host process: the keyId its launcher passed in the
/// environment, else the stored one. `start` and `up` always pass the
/// resolved keyId; the fallback covers `appliance-vm run` typed by hand.
pub(crate) fn for_host_process(vm_dir: &Path) -> Result<String> {
    let supplied = crate::guest::pinned_release_key_id_from_env()?;
    if !supplied.is_empty() {
        return Ok(supplied);
    }
    Ok(stored(vm_dir)?.unwrap_or_default())
}

/// The keyId named by the signed api-server release staged for a VM's boot,
/// or None when the boot carries no signed release (no control plane,
/// unsigned dev assets, or evidence the guest will treat as poisoned).
pub(crate) fn staged_release_key_id(spec: &crate::spec::VmSpec) -> Option<String> {
    if !spec.cluster || spec.agent_only || spec.runtime {
        return None;
    }
    let assets = crate::guest::apiserver_assets()?;
    crate::guest::release_key_id(assets.release_evidence.as_ref()?)
}

/// Refuse a start the guest would refuse later: signed evidence is staged
/// but no keyId is known, or the known keyId isn't the one that signed it.
/// Only `appliance vm up` (the CLI's pinned trust) may supply a new one.
pub(crate) fn check_start(name: &str, key: &str, staged: Option<&str>) -> Result<()> {
    let Some(staged) = staged else { return Ok(()) };
    if key.is_empty() {
        bail!(
            "VM '{name}' has no pinned release key, so its guest would refuse the signed api-server. \
             Run `appliance vm up --name {name} --cluster` once to pin it; later starts reuse it"
        );
    }
    if key != staged {
        bail!(
            "VM '{name}' pins release key {key}, but the staged api-server is signed by {staged}, \
             so its guest would refuse it. Run `appliance vm up --name {name} --cluster` to restage and pin the current key"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY_A: &str =
        "ed25519:sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const KEY_B: &str =
        "ed25519:sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn vm_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "appliance-release-pin-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn nothing_stored_resolves_empty() {
        let dir = vm_dir("empty");
        assert_eq!(stored(&dir).unwrap(), None);
        assert_eq!(resolve(&dir, "").unwrap(), "");
        keep(&dir, "").unwrap();
        assert!(!path(&dir).exists(), "an empty keyId is never stored");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn supplied_key_is_stored_and_reused() {
        let dir = vm_dir("reuse");
        assert_eq!(resolve(&dir, KEY_A).unwrap(), KEY_A);
        assert!(!path(&dir).exists(), "only `keep` stores it");
        keep(&dir, KEY_A).unwrap();
        assert_eq!(
            fs::read_to_string(path(&dir)).unwrap(),
            format!("{KEY_A}\n")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(path(&dir)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        // A later start without a keyId boots with the stored one.
        assert_eq!(resolve(&dir, "").unwrap(), KEY_A);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn supplied_key_replaces_stored_one() {
        let dir = vm_dir("rotate");
        store(&dir, KEY_A).unwrap();
        assert_eq!(resolve(&dir, KEY_B).unwrap(), KEY_B);
        assert_eq!(stored(&dir).unwrap().as_deref(), Some(KEY_A));
        keep(&dir, KEY_B).unwrap();
        assert_eq!(stored(&dir).unwrap().as_deref(), Some(KEY_B));
        assert_eq!(resolve(&dir, "").unwrap(), KEY_B);
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(
            leftovers,
            vec![std::ffi::OsString::from(FILE)],
            "no temp file left behind"
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn malformed_stored_key_is_an_error_not_empty() {
        let dir = vm_dir("bad");
        for text in [
            "",
            "\n",
            "ed25519:sha256:abc\n",
            "rsa:sha256:00\n",
            &format!("{KEY_A}\n{KEY_B}\n"),
            &format!(" {KEY_A}\n"),
        ] {
            fs::write(path(&dir), text).unwrap();
            let err = stored(&dir).unwrap_err().to_string();
            assert!(err.contains("appliance vm up"), "{text:?}: {err}");
            assert!(
                resolve(&dir, "").is_err(),
                "{text:?} must not resolve to an empty pin"
            );
        }
        // An explicit keyId still wins and repairs it.
        assert_eq!(resolve(&dir, KEY_A).unwrap(), KEY_A);
        keep(&dir, KEY_A).unwrap();
        assert_eq!(stored(&dir).unwrap().as_deref(), Some(KEY_A));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn stored_key_without_trailing_newline_is_accepted() {
        let dir = vm_dir("nonl");
        fs::write(path(&dir), KEY_A).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path(&dir), fs::Permissions::from_mode(0o600)).unwrap();
        }
        assert_eq!(stored(&dir).unwrap().as_deref(), Some(KEY_A));
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn stored_key_writable_by_others_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = vm_dir("mode");
        store(&dir, KEY_A).unwrap();
        for mode in [0o620, 0o602, 0o666] {
            fs::set_permissions(path(&dir), fs::Permissions::from_mode(mode)).unwrap();
            assert!(stored(&dir).is_err(), "mode {mode:o}");
        }
        fs::set_permissions(path(&dir), fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(stored(&dir).unwrap().as_deref(), Some(KEY_A));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn invalid_or_empty_keys_are_never_stored() {
        let dir = vm_dir("store");
        assert!(store(&dir, "").is_err());
        assert!(store(&dir, "ed25519:sha256:xyz").is_err());
        assert!(!path(&dir).exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn start_is_refused_only_when_the_guest_would_refuse_it() {
        // Nothing signed staged: empty or any pin boots as before.
        check_start("vm", "", None).unwrap();
        check_start("vm", KEY_A, None).unwrap();
        // Signed release staged: the pin must be present and match.
        check_start("vm", KEY_A, Some(KEY_A)).unwrap();
        let missing = check_start("vm", "", Some(KEY_A)).unwrap_err().to_string();
        assert!(
            missing.contains("appliance vm up --name vm --cluster"),
            "{missing}"
        );
        let stale = check_start("vm", KEY_B, Some(KEY_A))
            .unwrap_err()
            .to_string();
        assert!(stale.contains(KEY_A) && stale.contains(KEY_B), "{stale}");
        assert!(
            stale.contains("appliance vm up --name vm --cluster"),
            "{stale}"
        );
    }
}
